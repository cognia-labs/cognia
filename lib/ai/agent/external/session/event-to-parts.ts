/**
 * Pure mapper that turns a stream of `ExternalAgentEvent`s into the
 * `UIMessage.parts[]` shape used by the chat renderer. Decoupling the
 * adapter from the manager keeps the rendering layer testable without
 * spinning up an ACP subprocess.
 *
 * The function is stateless: each invocation takes the *current* parts
 * array plus a new event, and returns the next array. The chat hook
 * accumulates this into a single assistant `UIMessage`.
 *
 * Supported tracks (one part per channel):
 *   - text          ← `message_delta { type:"text" }`
 *   - reasoning     ← `thinking` + `message_delta { type:"thinking" }`
 *   - tool-<name>   ← `tool_use_start` / `tool_use_end`
 *   - tool result   ← `tool_result` patched into the matching tool part
 *   - artifact      ← tool_use with name `artifact_create` / `artifact_update`
 *
 * Events the function does NOT route into parts (permission_request,
 * plan_update, commands_update, …) are returned unchanged so the caller
 * can route them through dedicated UI channels (e.g. the existing
 * pendingApprovals store).
 */

import type { UIMessage } from "ai"
import type {
  AcpContentBlock,
  ExternalAgentAsyncQuestion,
  ExternalAgentAsyncQuestionsEvent,
  ExternalAgentContentBlockDeltaEvent,
  ExternalAgentContentBlockStartEvent,
  ExternalAgentEvent,
  ExternalAgentArtifactUpdateEvent,
  ExternalAgentCommentaryDeltaEvent,
  ExternalAgentPermissionResponseEvent,
  ExternalAgentHookFireEvent,
  ExternalAgentMessageDeltaEvent,
  ExternalAgentThinkingEvent,
  ExternalAgentToolCallUpdateEvent,
  ExternalAgentToolResultEvent,
  ExternalAgentToolUseEndEvent,
  ExternalAgentToolUseStartEvent,
} from "@cognia/plugin-contract/types/agent/external-agent"
import { artifactPartFromToolResult } from "@/lib/artifacts/tool-part"
import type { McpResultBlock } from "@/lib/chat/parts-extensions"

type Part = UIMessage["parts"][number]

interface MutablePart {
  type: string
  text?: string
  state?: string
  toolCallId?: string
  input?: unknown
  output?: unknown
  errorText?: string
  [key: string]: unknown
}

export interface ExternalAgentPartsOptions {
  /**
   * Render `async_questions` events as an interactive inline card. Opt-in via
   * `AppSettings.inlineQuestions` — when absent/false the same event degrades
   * to a plain text part so the agent's question is never swallowed.
   */
  inlineQuestions?: boolean
  /**
   * Chat-session id the parts belong to (the event's own `sessionId` is the
   * agent's native session, not this one). Stamped onto the card's data so an
   * answer can be sent back even when the message renders in a pane that is
   * not the focused session.
   */
  sessionId?: string
  /**
   * Chat-side registry key for an `async_questions` event whose `requestId`
   * backs a pending server request (`chat-decision-bridge`'s
   * `registerExternalQuestionTarget` already ran). Stamped as
   * `data.requestId`; the card resolves it via `resolveExternalQuestion`
   * instead of sending a user message.
   */
  questionRequestId?: string
}

/**
 * Apply a single event to `parts` and return the next array. Pure; never
 * mutates the input. When the event has no parts-side effect, the input
 * reference is returned so callers can cheaply detect "no change".
 */
export function applyExternalAgentEventToParts(
  parts: readonly Part[],
  event: ExternalAgentEvent,
  options?: ExternalAgentPartsOptions
): Part[] {
  switch (event.type) {
    case "artifact_update":
      return applyArtifactSnapshot(parts, event)
    case "content_block_start":
    case "content_block_delta":
      return applyContentBlock(
        parts,
        event as ExternalAgentContentBlockStartEvent | ExternalAgentContentBlockDeltaEvent
      )
    case "message_delta":
      return applyMessageDelta(parts, event as ExternalAgentMessageDeltaEvent)
    case "thinking":
      return applyThinking(parts, event as ExternalAgentThinkingEvent)
    case "commentary_delta":
      return applyCommentaryDelta(parts, event as ExternalAgentCommentaryDeltaEvent)
    case "async_questions":
      return applyAsyncQuestions(parts, event as ExternalAgentAsyncQuestionsEvent, options)
    case "tool_use_start":
      return applyToolUseStart(parts, event as ExternalAgentToolUseStartEvent)
    case "tool_call_update":
      return applyToolCallUpdate(parts, event as ExternalAgentToolCallUpdateEvent)
    case "tool_use_end":
      return applyToolUseEnd(parts, event as ExternalAgentToolUseEndEvent)
    case "tool_result":
      return applyToolResult(parts, event as ExternalAgentToolResultEvent)
    case "hook_fire":
      return applyHookFire(parts, event as ExternalAgentHookFireEvent)
    case "permission_response":
      return applyPermissionResponse(parts, event as ExternalAgentPermissionResponseEvent)
    default:
      return parts as Part[]
  }
}

/** Whether a reply gives its reader something: text, or a rendered file. */
export function hasVisibleReply(parts: readonly Part[]): boolean {
  return parts.some((part) => {
    const { type, text } = part as MutablePart
    return type === "file" || (type === "text" && Boolean(text))
  })
}

/** The reply's parts, with the agent's final answer where its events showed nothing to read. */
export function withFinalAnswer(parts: readonly Part[], finalAnswer: string): Part[] {
  if (hasVisibleReply(parts)) return parts as Part[]
  return [...parts, { type: "text", text: finalAnswer, state: "done" } as Part]
}

function partFromAcpContentBlock(
  block: AcpContentBlock,
  meta: { externalArtifactId?: string; name?: string; complete?: boolean } = {}
): Part {
  const identity = meta.externalArtifactId ? { externalArtifactId: meta.externalArtifactId } : {}
  if (block.type === "text") {
    return {
      ...identity,
      type: "text",
      text: block.text,
      state: meta.complete === false ? "streaming" : "done",
    } as Part
  }
  if (block.type === "resource") {
    const resource = block.resource
    const mediaType = resource.mimeType ?? "application/octet-stream"
    return {
      ...identity,
      type: "file",
      filename: resource.uri.split(/[/:]/).pop() || meta.name || "file",
      mediaType,
      url:
        "blob" in resource
          ? `data:${mediaType};base64,${resource.blob}`
          : `data:${mediaType};charset=utf-8,${encodeURIComponent(resource.text)}`,
    } as Part
  }
  if (block.type === "resource_link") {
    // Provider resource identifiers may be opaque URIs, not browser links.
    // Keep those visible without handing executable schemes to a file view.
    if (!/^https?:\/\//i.test(block.uri)) {
      return {
        ...identity,
        type: "text",
        text: `${block.name} (${block.uri})`,
        state: "done",
      } as Part
    }
    return {
      ...identity,
      type: "file",
      filename: block.name,
      mediaType: block.mimeType ?? "application/octet-stream",
      url: block.uri,
    } as Part
  }
  return {
    ...identity,
    type: "file",
    filename: meta.name ?? block.type,
    mediaType: block.mimeType,
    url: `data:${block.mimeType};base64,${block.data}`,
  } as Part
}

function applyContentBlock(
  parts: readonly Part[],
  event: ExternalAgentContentBlockStartEvent | ExternalAgentContentBlockDeltaEvent
): Part[] {
  // Never project echoed user blocks into the assistant reply.
  if (event.role === "user") return parts as Part[]
  const block = event.block
  if (!block || typeof block !== "object") return parts as Part[]
  if (event.channel === "thought") {
    return block.type === "text"
      ? appendToOrCreateLast(parts, "reasoning", block.text)
      : (parts as Part[])
  }
  if (block.type === "text") {
    return appendToOrCreateLast(parts, "text", block.text)
  }
  return [...parts, partFromAcpContentBlock(block)]
}

function applyArtifactSnapshot(
  parts: readonly Part[],
  event: ExternalAgentArtifactUpdateEvent
): Part[] {
  const belongs = (part: Part) => (part as MutablePart).externalArtifactId === event.artifactId
  const first = parts.findIndex(belongs)
  const next = event.blocks.map((block): Part =>
    partFromAcpContentBlock(block, {
      externalArtifactId: event.artifactId,
      name: event.name,
      complete: event.complete,
    })
  )
  if (first < 0) return [...parts, ...next]
  return [...parts.slice(0, first), ...next, ...parts.slice(first).filter((part) => !belongs(part))]
}

// Project a consequential hook fire into an inline `hook-notice` part, sitting
// where it fired among the turn's other parts (e.g. right where a blocked tool
// would have been). Renders via MessageRenderer's `hook-notice` part case,
// reusing the same row UI as the built-in agent's hook notices.
function applyHookFire(parts: readonly Part[], event: ExternalAgentHookFireEvent): Part[] {
  const part: MutablePart = {
    type: "hook-notice",
    event: event.event,
    toolName: event.toolName,
    outcome: event.outcome,
    block: event.block,
    additionalContext: event.additionalContext,
    warnings: event.warnings ?? [],
    ...(event.enforcement ? { enforcement: event.enforcement } : {}),
  }
  return [...parts, part as unknown as Part]
}

/**
 * Convenience helper for tests / callers with a full event stream — applies
 * events in order and returns the final parts array.
 */
export function buildPartsFromExternalAgentEvents(
  events: readonly ExternalAgentEvent[],
  options?: ExternalAgentPartsOptions
): Part[] {
  let parts: Part[] = []
  for (const event of events) {
    parts = applyExternalAgentEventToParts(parts, event, options)
  }
  return parts
}

// ---- per-event helpers ---------------------------------------------------

function applyMessageDelta(parts: readonly Part[], event: ExternalAgentMessageDeltaEvent): Part[] {
  // The user's own words, echoed: they are the message above, not the reply.
  if (event.role === "user") return parts as Part[]
  if (!event.delta || typeof event.delta.text !== "string") return parts as Part[]
  if (event.delta.type === "thinking") {
    return appendToOrCreateLast(parts, "reasoning", event.delta.text)
  }
  return appendToOrCreateLast(parts, "text", event.delta.text)
}

function applyThinking(parts: readonly Part[], event: ExternalAgentThinkingEvent): Part[] {
  if (typeof event.thinking !== "string") return parts as Part[]
  return appendToOrCreateLast(parts, "reasoning", event.thinking)
}

function applyCommentaryDelta(
  parts: readonly Part[],
  event: ExternalAgentCommentaryDeltaEvent
): Part[] {
  const messageId = event.messageId
  let index = -1
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i] as MutablePart
    const data = part.data as Record<string, unknown> | undefined
    if (
      part.type === "data-commentary" &&
      (messageId === undefined || data?.messageId === messageId)
    ) {
      index = i
      break
    }
  }

  if (index < 0 && !event.text) return parts as Part[]
  const previous =
    index >= 0
      ? (((parts[index] as MutablePart).data as Record<string, unknown> | undefined) ?? {})
      : {}
  const next: MutablePart = {
    type: "data-commentary",
    data: {
      ...previous,
      ...(messageId ? { messageId } : {}),
      text: `${typeof previous.text === "string" ? previous.text : ""}${event.text}`,
      state: event.done ? "done" : "streaming",
      ...(event.source ? { source: event.source } : {}),
    },
  }
  if (index < 0) return [...parts, next as unknown as Part]
  return replacePart(parts, index, next as unknown as Part)
}

/**
 * Non-blocking questions (Codex `delivery: "async"` agent messages). With the
 * `inlineQuestions` opt-in the event becomes a `data-async-questions` card the
 * user answers later with an ordinary chat turn — no waiter is resolved and
 * the turn keeps running. Without it the same payload degrades to text, which
 * is also what an agent emitting `delivery:"async"` with no questions means.
 */
function applyAsyncQuestions(
  parts: readonly Part[],
  event: ExternalAgentAsyncQuestionsEvent,
  options?: ExternalAgentPartsOptions
): Part[] {
  const questions = (event.questions ?? []).filter(
    (q): q is ExternalAgentAsyncQuestion =>
      typeof q?.title === "string" && q.title.trim().length > 0
  )
  if (options?.inlineQuestions !== true || questions.length === 0) {
    let text = event.text ?? asyncQuestionsText(questions)
    // A synthesized question list is a new block, not a continuation of the
    // prose a preceding text part holds — keep the merge readable.
    if (!event.text && text && (parts[parts.length - 1] as MutablePart)?.type === "text") {
      text = `\n\n${text}`
    }
    return text ? appendToOrCreateLast(parts, "text", text) : (parts as Part[])
  }
  const part: MutablePart = {
    type: "data-async-questions",
    data: {
      ...(event.messageId ? { itemId: event.messageId } : {}),
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      // `requestId` (chat-side registry key) is only stamped when a delivery
      // target was actually registered — its presence is what switches the
      // card from "answer with a user message" to "resolve the pending RPC".
      // `responseRequestId` keeps the raw wire id so a later
      // `permission_response` can find and close this part.
      ...(options.questionRequestId
        ? { requestId: options.questionRequestId, responseRequestId: event.requestId }
        : {}),
      ...(event.text ? { text: event.text } : {}),
      questions,
      // `answers` is the card's record of what was already sent back — it
      // persists with the part so a transcript reload doesn't re-offer a
      // question that was answered before the restart.
      answers: {},
    },
  }
  return [...parts, part as unknown as Part]
}

/**
 * A pending `requestUserInput` waiter settled — locally answered, resolved
 * elsewhere (`serverRequest/resolved`), auto-resolved, or torn down. Mark the
 * matching card closed so it stops offering answers that can no longer
 * arrive. Matches on the raw wire requestId, which is what the adapter echoes
 * back in `response.requestId`.
 */
function applyPermissionResponse(
  parts: readonly Part[],
  event: ExternalAgentPermissionResponseEvent
): Part[] {
  const responseRequestId = event.response?.requestId
  if (!responseRequestId) return parts as Part[]
  const index = parts.findIndex((p) => {
    const data = (p as MutablePart).data as Record<string, unknown> | undefined
    return (
      (p as MutablePart).type === "data-async-questions" &&
      data?.responseRequestId === responseRequestId
    )
  })
  if (index < 0) return parts as Part[]
  const part = parts[index] as MutablePart
  const data = (part.data as Record<string, unknown>) ?? {}
  if (data.closed === true) return parts as Part[]
  const next: MutablePart = { ...part, data: { ...data, closed: true } }
  return replacePart(parts, index, next as unknown as Part)
}

/** Plain-text rendering of the question list for the opt-out path. */
function asyncQuestionsText(questions: readonly { title: string; options?: string[] }[]): string {
  const lines = questions.map((q) => {
    const opts = q.options?.length ? ` (${q.options.join(" / ")})` : ""
    return `- ${q.title}${opts}`
  })
  return lines.join("\n")
}

function appendToOrCreateLast(
  parts: readonly Part[],
  type: "text" | "reasoning",
  text: string
): Part[] {
  if (!text) return parts as Part[]
  const last = parts[parts.length - 1] as MutablePart | undefined
  if (last && last.type === type && !last.externalArtifactId) {
    const merged: MutablePart = {
      ...last,
      text: `${last.text ?? ""}${text}`,
      state: "done",
    }
    return replacePart(parts, parts.length - 1, merged as unknown as Part)
  }
  const fresh: MutablePart = { type, text, state: "done" }
  return [...parts, fresh as unknown as Part]
}

function applyToolUseStart(parts: readonly Part[], event: ExternalAgentToolUseStartEvent): Part[] {
  const existingIndex = findToolIndexByCallId(parts, event.toolUseId)
  if (existingIndex >= 0) {
    const current = parts[existingIndex] as MutablePart
    const previousMetadata = (current.toolMetadata as Record<string, unknown> | undefined) ?? {}
    const toolMetadata = { ...previousMetadata, ...(event.toolMetadata ?? {}) }
    const updated: MutablePart = {
      ...current,
      ...(event.title ? { title: event.title } : {}),
      ...(event.rawInput ? { input: event.rawInput } : {}),
      ...(Object.keys(toolMetadata).length > 0 ? { toolMetadata } : {}),
    }
    return replacePart(parts, existingIndex, updated as unknown as Part)
  }

  // No artifact part here: a tool_use is seen before the call runs, so the id
  // in it is the model's guess rather than the one the host wrote. The part is
  // emitted from the result in `applyToolResult`.
  const fresh: MutablePart = {
    type: `tool-${event.toolName}`,
    toolCallId: event.toolUseId,
    state: "input-available",
    input: event.rawInput ?? {},
    ...(event.title ? { title: event.title } : {}),
    ...(event.toolMetadata ? { toolMetadata: event.toolMetadata } : {}),
  }
  return [...parts, fresh as unknown as Part]
}

function applyToolCallUpdate(
  parts: readonly Part[],
  event: ExternalAgentToolCallUpdateEvent
): Part[] {
  const idx = findToolIndexByCallId(parts, event.toolCallId)
  if (idx < 0) return parts as Part[]
  const cur = parts[idx] as MutablePart
  const previousMetadata = (cur.toolMetadata as Record<string, unknown> | undefined) ?? {}
  const toolMetadata = {
    ...previousMetadata,
    ...(event.toolMetadata ?? {}),
    ...(event.kind ? { kind: event.kind } : {}),
    ...(event.locations ? { locations: event.locations } : {}),
  }
  const updated: MutablePart = {
    ...cur,
    ...(event.title ? { title: event.title } : {}),
    ...(event.rawInput ? { input: event.rawInput } : {}),
    ...(Object.keys(toolMetadata).length > 0 ? { toolMetadata } : {}),
  }
  return replacePart(parts, idx, updated as unknown as Part)
}

function applyToolUseEnd(parts: readonly Part[], event: ExternalAgentToolUseEndEvent): Part[] {
  const idx = findToolIndexByCallId(parts, event.toolUseId)
  if (idx < 0) return parts as Part[]
  const cur = parts[idx] as MutablePart
  const updated: MutablePart = {
    ...cur,
    input: event.input ?? cur.input,
  }
  return replacePart(parts, idx, updated as unknown as Part)
}

function applyToolResult(parts: readonly Part[], event: ExternalAgentToolResultEvent): Part[] {
  const idx = findToolIndexByCallId(parts, event.toolUseId)
  if (idx < 0) return parts as Part[]
  const cur = parts[idx] as MutablePart
  const previousMetadata = (cur.toolMetadata as Record<string, unknown> | undefined) ?? {}
  const toolMetadata = {
    ...previousMetadata,
    ...(event.toolMetadata ?? {}),
    ...(event.kind ? { kind: event.kind } : {}),
    ...(event.locations ? { locations: event.locations } : {}),
  }
  // A successful artifact/canvas tool replaces its tool card with the artifact
  // card — this is the first point where the host-written id is known.
  const artifactPart = event.isError
    ? null
    : artifactPartFromToolResult(
        // The result event carries no tool name; the part it is patching does.
        typeof cur.type === "string" ? cur.type.replace(/^tool-/, "") : "",
        event.result,
        { toolCallId: event.toolUseId }
      )
  if (artifactPart) {
    return replacePart(parts, idx, artifactPart as unknown as Part)
  }

  const mcpContent = event.isError ? undefined : extractExternalMcpContentBlocks(event.result)
  const updated: MutablePart = {
    ...cur,
    state: event.isError ? "output-error" : "output-available",
    ...(event.title ? { title: event.title } : {}),
    ...(Object.keys(toolMetadata).length > 0 ? { toolMetadata } : {}),
    ...(event.rawInput ? { input: event.rawInput } : {}),
    output: event.result,
    ...(mcpContent ? { mcpContent } : {}),
    errorText: event.isError ? errorTextOf(event.result) : cur.errorText,
  }
  return replacePart(parts, idx, updated as unknown as Part)
}

/**
 * Extract rich MCP content blocks (image / audio / resource / resource_link)
 * from external-agent tool results (ACP `{ content: [{ type: "content", content }] }`,
 * Codex `mcpToolCall` `{ content: [...] }`, Codex `dynamicToolCall` `{ contentItems }`,
 * or bare content arrays) so `McpToolBodyOrContent` renders rich cards.
 * Pure-text arrays stay on the flat `output` path, matching `sdk-message-adapter.ts`.
 */
function normalizeExternalMcpBlock(raw: unknown): McpResultBlock | null {
  if (!raw || typeof raw !== "object") return null
  const record = raw as Record<string, unknown>
  // ACP wraps tool content blocks inside `{ type: "content", content: <AcpContentBlock> }`.
  if (record.type === "content" && record.content && typeof record.content === "object") {
    return normalizeExternalMcpBlock(record.content)
  }
  // Codex dynamicToolCall uses `inputText` / `inputImage` items.
  if (record.type === "inputText" && typeof record.text === "string") {
    return { type: "text", text: record.text }
  }
  if (record.type === "inputImage" && typeof record.imageUrl === "string") {
    const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(record.imageUrl)
    if (match) return { type: "image", mimeType: match[1], data: match[2] }
    return { type: "resource_link", uri: record.imageUrl, name: "image", mimeType: "image/png" }
  }
  if (record.type === "text") {
    return typeof record.text === "string" ? (record as unknown as McpResultBlock) : null
  }
  if (record.type === "image" || record.type === "audio") {
    const hasFlatData = typeof record.data === "string" && record.data.trim().length > 0
    const source =
      record.source && typeof record.source === "object"
        ? (record.source as Record<string, unknown>)
        : null
    const hasSourceData = typeof source?.data === "string" && source.data.trim().length > 0
    return hasFlatData || hasSourceData ? (record as unknown as McpResultBlock) : null
  }
  if (record.type === "resource") {
    const resource =
      record.resource && typeof record.resource === "object"
        ? (record.resource as Record<string, unknown>)
        : null
    if (
      !resource ||
      (typeof resource.uri !== "string" &&
        typeof resource.text !== "string" &&
        typeof resource.blob !== "string")
    ) {
      return null
    }
    return record as unknown as McpResultBlock
  }
  if (record.type === "resource_link") {
    return typeof record.uri === "string" && record.uri.trim().length > 0
      ? (record as unknown as McpResultBlock)
      : null
  }
  return null
}

function extractExternalMcpContentBlocks(result: unknown): McpResultBlock[] | undefined {
  let rawList: unknown[] | undefined
  if (Array.isArray(result)) {
    rawList = result
  } else if (result && typeof result === "object") {
    const rec = result as Record<string, unknown>
    if (Array.isArray(rec.content)) rawList = rec.content
    else if (Array.isArray(rec.contentItems)) rawList = rec.contentItems
  }
  if (!rawList || rawList.length === 0) return undefined
  const blocks = rawList
    .map(normalizeExternalMcpBlock)
    .filter((block): block is McpResultBlock => block !== null)
  if (blocks.length === 0) return undefined
  return blocks.some((block) => block.type !== "text") ? blocks : undefined
}

/**
 * `parts` with the one at `index` replaced. Runs for every event of a turn, so
 * it copies the array once: a turn can hold thousands of tool calls.
 */
function replacePart(parts: readonly Part[], index: number, part: Part): Part[] {
  const next = parts.slice()
  next[index] = part
  return next
}

function findToolIndexByCallId(parts: readonly Part[], toolUseId: string): number {
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i] as MutablePart
    if (p.toolCallId === toolUseId) return i
  }
  return -1
}

function errorTextOf(result: string | Record<string, unknown>): string {
  if (typeof result === "string") return result
  try {
    return JSON.stringify(result)
  } catch {
    return String(result)
  }
}

// ---- artifact detection --------------------------------------------------
