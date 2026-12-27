// Translate Vercel AI SDK stream events into the SDKMessage shapes that
// `lib/chat/sdk-message-adapter.ts` (`applySdkEvent`) consumes. This is the renderer-side
// TypeScript port of `sidecar/dispatch/event-adapter.mjs`: the standalone
// (BYOK) mobile chat engine runs `streamText` in the webview and feeds its
// `fullStream` events through this mapper, so every downstream consumer — the
// chat store, message renderer, usage accounting — stays unchanged because the
// emitted wire shape is identical to the sidecar's.
//
// The only substantive change vs the `.mjs` is the id source: `node:crypto`
// `randomUUID` → the WebCrypto `crypto.randomUUID` available in the webview.
// Keep this file behaviourally in lockstep with `event-adapter.mjs`.
//
// Vercel AI SDK `result.fullStream` events we care about (subset):
//   { type: "text-delta", text|textDelta|delta: string }
//   { type: "reasoning" | "reasoning-delta", text|textDelta|delta: string }
//   { type: "file", file: GeneratedFile }
//   { type: "tool-input-start"|"tool-input-delta"|"tool-input-end", id, ... }
//   { type: "tool-call", toolCallId, toolName, args|input }
//   { type: "tool-result", toolCallId, output|result }
//   { type: "tool-error", toolCallId, error }
//   { type: "source" | "source-url" | "source-document", url?, title?, ... }
//   { type: "finish", usage|totalUsage: { promptTokens, completionTokens, inputTokens, ... } }
//
// SDKMessage shapes we emit (mirrors @anthropic-ai/claude-agent-sdk):
//   { type: "system", subtype: "init", session_id, ... }   — emitted once at start
//   { type: "assistant", message: { id, content: BetaContentBlock[] }, session_id, uuid }
//   { type: "user", message: { content: [{ type: "tool_result", ... }] }, ... }
//   { type: "result", subtype, session_id, usage, total_cost_usd, duration_ms, num_turns }

import type { SDKMessage } from "@cognia/agent-config-types"
import { formatErrorValue } from "@/lib/error/serialize-error"
import { normalizeUsageBlock } from "./usage-normalize"

const randomUUID = (): string => globalThis.crypto.randomUUID()

/** Loose shape of an AI SDK fullStream part — every field optional/version-tolerant. */
interface AiSdkStreamPart {
  type?: string
  id?: string
  messageId?: string
  messageMetadata?: unknown
  approvalId?: string
  signature?: string
  text?: string
  textDelta?: string
  delta?: string
  toolCallId?: string
  toolName?: string
  toolCall?: {
    toolCallId?: string
    toolName?: string
    args?: unknown
    input?: unknown
    providerExecuted?: boolean
    providerMetadata?: Record<string, Record<string, unknown>>
    toolMetadata?: Record<string, unknown>
    dynamic?: boolean
    title?: string
    invalid?: boolean
    error?: unknown
  }
  inputTextDelta?: string
  args?: unknown
  input?: unknown
  providerExecuted?: boolean
  providerMetadata?: Record<string, Record<string, unknown>>
  toolMetadata?: Record<string, unknown>
  dynamic?: boolean
  title?: string
  invalid?: boolean
  output?: unknown
  result?: unknown
  errorText?: string
  isError?: boolean
  error?: unknown
  file?: { base64?: unknown; mediaType?: unknown }
  data?: string
  mediaType?: string
  url?: string
  filename?: string
  sourceType?: string
  usage?: AiSdkUsage
  totalUsage?: AiSdkUsage
  finishReason?: string
}

type ProviderMetadata = Record<string, Record<string, unknown>>

function isRawAnalysis(event: AiSdkStreamPart): boolean {
  return event.providerMetadata?.cognia?.reasoningSource === "raw-analysis"
}

/** Usage surfaced by AI SDK v4/v6 (and openai-compatible providers). */
interface AiSdkUsage {
  promptTokens?: number
  completionTokens?: number
  inputTokens?: number
  input_tokens?: number
  outputTokens?: number
  output_tokens?: number
  contextInputTokens?: number
  cacheCreationInputTokens?: number
  cacheReadInputTokens?: number
  cachedInputTokens?: number
  inputTokenDetails?: {
    noCacheTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
  }
  prompt_cache_hit_tokens?: number
  promptCacheHitTokens?: number
  reasoningTokens?: number
  reasoning_tokens?: number
  outputTokenDetails?: {
    textTokens?: number
    reasoningTokens?: number
  }
}

type Citation =
  | { type: "url_citation"; url?: string; title?: string }
  | { type: "document"; document_title: string; title: string }

interface ToolUseBlock {
  type: "tool_use"
  id: string
  name: string
  input: unknown
  state?: "input-streaming" | "approval-requested"
  approval?: { id: string; signature?: string }
  providerExecuted?: boolean
  providerMetadata?: Record<string, Record<string, unknown>>
  toolMetadata?: Record<string, unknown>
  dynamic?: boolean
  title?: string
  invalid?: boolean
  error?: unknown
}

interface GeneratedFileBlock {
  type: "file"
  source?: { type: "base64"; media_type: string; data: string }
  url?: string
  media_type?: string
  filename?: string
}

export interface SdkEventMapperContext {
  sessionId: string
  sdkSessionId: string
  model?: string
  provider: string
  startedAt?: number
  maxSteps?: number
  toolNameAliases?: ReadonlyMap<string, string>
}

export interface SdkEventMapper {
  /** Reset per-turn accumulator state; call at the head of every turn/leg. */
  reset(): void
  /** Update the model tagged on subsequent assistant snapshots. */
  setModel(model: string): void
  /** Host progress rendered through the existing commentary part, outside answer text. */
  setCommentary(text: string): SDKMessage[]
  /** Translate one AI SDK fullStream event into zero or more SDKMessages. */
  handle(event: unknown): SDKMessage[]
  /** Emit the canonical full `assistant` snapshot sealing the streamed deltas. */
  sealAssistant(): SDKMessage[]
  /** Emit the trailing `result` SDKMessage once the stream completes (or is stopped). */
  finish(info?: SdkResultInfo): SDKMessage[]
}

/** The provider and model that actually answered a routed turn. */
export interface ServedRoute {
  providerId: string
  modelId: string
  /** The engine asked other deployments first: how many times it moved on, and what for. */
  fallback?: { attempts: number; reason: string }
}

export interface SdkResultInfo {
  totalCostUsd?: number
  usage?: AiSdkUsage
  /** Reader errors and empty stops can occur without an SDK error finish. */
  failed?: boolean
  /**
   * Set when the stream did not end on its own: a Stop is `aborted_streaming`,
   * which `classifyTurnResult` reads as unfinished, never as a finished answer.
   */
  terminalReason?: string
  /** Who served the turn, when the caller routed it (`servedRouteOfResult`). */
  servedBy?: ServedRoute
}

/**
 * Result-frame field naming the provider and model that served the turn. A
 * Cognia extension of the SDK frame: the turn's `SendOptions` name the
 * PREFERRED provider, and a routed engine that fell back to another candidate
 * would otherwise have its usage, cost and provider health booked against the
 * one that failed.
 */
export const SERVED_ROUTE_RESULT_FIELD = "served_by"

/** The served route a `result` frame names, or `undefined`. */
export function servedRouteOfResult(result: unknown): ServedRoute | undefined {
  if (!result || typeof result !== "object") return undefined
  const served = (result as Record<string, unknown>)[SERVED_ROUTE_RESULT_FIELD]
  if (!served || typeof served !== "object") return undefined
  const {
    provider_id: providerId,
    model_id: modelId,
    fallback_attempts: attempts,
    fallback_reason: reason,
  } = served as Record<string, unknown>
  if (typeof providerId !== "string" || !providerId) return undefined
  if (typeof modelId !== "string" || !modelId) return undefined
  return {
    providerId,
    modelId,
    ...(typeof attempts === "number" && attempts > 0 && typeof reason === "string"
      ? { fallback: { attempts, reason } }
      : {}),
  }
}

/**
 * Shape a tool-result payload for the renderer's `tool_result` content block.
 *
 * Text/plugin results stay a plain string. MCP envelopes with any non-text
 * block retain their content array for the renderer's image/audio/resource
 * extractors, matching the sidecar's events-payload.ts.
 */
export function shapeToolResultContent(payload: unknown): string | unknown[] {
  if (
    payload &&
    typeof payload === "object" &&
    Array.isArray((payload as { content?: unknown }).content) &&
    (payload as { content: Array<{ type?: string }> }).content.some(
      (b) => b && typeof b.type === "string" && b.type !== "text"
    )
  ) {
    return (payload as { content: unknown[] }).content
  }
  return typeof payload === "string" ? payload : JSON.stringify(payload)
}

function isMergeableMetadataObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof RegExp)
  )
}

function mergeMessageMetadata(base: unknown, overrides: unknown): unknown {
  if (overrides == null) return base
  if (!isMergeableMetadataObject(base) || !isMergeableMetadataObject(overrides)) return overrides

  const result: Record<string, unknown> = { ...base }
  for (const key of Object.keys(overrides)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue

    const overrideValue = overrides[key]
    if (overrideValue === undefined) continue

    const baseValue = base[key]
    result[key] =
      isMergeableMetadataObject(baseValue) && isMergeableMetadataObject(overrideValue)
        ? mergeMessageMetadata(baseValue, overrideValue)
        : overrideValue
  }
  return result
}

/**
 * Build a stateful translator. Call `.handle(event)` for each AI SDK fullStream
 * event; it returns zero or more SDKMessages to emit. Call `.finish(info?)` once
 * the upstream stream completes to produce the trailing result message.
 *
 * State machine: accumulate text-delta / reasoning chunks into a single assistant
 * content block and emit a fresh `assistant` snapshot every time the block
 * boundary changes (text → reasoning → tool_use). Each emitted snapshot carries
 * the same `id` until the boundary changes, so the renderer's id-keyed dedup
 * replaces the in-progress version with the final one.
 */
export function createSdkEventMapper(ctx: SdkEventMapperContext): SdkEventMapper {
  const startedAt = ctx.startedAt ?? Date.now()
  let messageId = randomUUID()
  let activeBlockKind: "text" | "reasoning" | "tool_use" | null = null
  let textBuf = ""
  let reasoningBuf = ""
  let commentaryBuf = ""
  let textProviderMetadata: ProviderMetadata | undefined
  let reasoningProviderMetadata: ProviderMetadata | undefined
  let messageMetadata: unknown
  const completedToolUses: ToolUseBlock[] = []
  const streamedToolInputs = new Map<string, { text: string; name: string; input: unknown }>()
  // Provider citations (web-search / url / document) accumulated from AI SDK
  // `source*` parts and projected onto the assistant text block in the Anthropic
  // `citations` shape, so the renderer's existing `extractAnthropicCitations`
  // pipeline surfaces them with no downstream change.
  const sourceCitations: Citation[] = []
  const sourceKeys = new Set<string>()
  let initEmitted = false
  let lastUsage: AiSdkUsage | null = null
  let completedUsage: AiSdkUsage | undefined
  let lastContextTokens: number | undefined
  let lastContextInputTokens: number | undefined
  // The messageId a `stream_event` `message_start` was already emitted for — the
  // delta path seeds the renderer's in-progress preview once per assistant
  // message. Reset whenever `messageId` rotates.
  let streamStartId: string | null = null
  let startedSteps = 0
  let finishedSteps = 0
  let stepHadToolCalls = false
  let lastStepFinishReason: string | undefined
  let lastFinishReason: string | undefined
  // Canonical assistant replacement currently rebuilds tool parts. Reapply
  // their results after each snapshot so sealing cannot reopen a finished call.
  const toolResults = new Map<string, SDKMessage>()

  function stopReason(): "max_tokens" | "refusal" | null {
    if (lastFinishReason === "length") return "max_tokens"
    if (lastFinishReason === "content-filter") return "refusal"
    return null
  }

  function clearMessageContent(): void {
    activeBlockKind = null
    textBuf = ""
    reasoningBuf = ""
    commentaryBuf = ""
    textProviderMetadata = undefined
    reasoningProviderMetadata = undefined
    completedToolUses.length = 0
    streamedToolInputs.clear()
    sourceCitations.length = 0
    sourceKeys.clear()
    toolResults.clear()
  }

  function assistantSnapshots(): SDKMessage[] {
    return [buildAssistantSnapshot(), ...toolResults.values()]
  }

  function splitAfterTools(out: SDKMessage[]): void {
    if (activeBlockKind !== "tool_use") return
    out.push(...assistantSnapshots())
    clearMessageContent()
    messageId = randomUUID()
    streamStartId = null
    messageMetadata = undefined
    lastFinishReason = undefined
  }

  function toolResult(
    id: string | undefined,
    content: string | unknown[],
    isError: boolean
  ): SDKMessage {
    const result = buildToolResultMessage(id, content, isError)
    if (id) toolResults.set(id, result)
    return result
  }

  function sourceToCitation(event: AiSdkStreamPart): Citation | null {
    const isUrl =
      event.type === "source-url" || (event.type === "source" && event.sourceType === "url")
    const isDoc =
      event.type === "source-document" ||
      (event.type === "source" && event.sourceType === "document")
    const title =
      typeof event.title === "string" && event.title
        ? event.title
        : typeof event.filename === "string" && event.filename
          ? event.filename
          : undefined
    if (isUrl || (!isDoc && typeof event.url === "string")) {
      const url = typeof event.url === "string" ? event.url : undefined
      if (!url && !title) return null
      return { type: "url_citation", url, title: title ?? url }
    }
    if (isDoc) {
      if (!title) return null
      return { type: "document", document_title: title, title }
    }
    return null
  }

  function emitInitIfNeeded(out: SDKMessage[]): void {
    if (initEmitted) return
    initEmitted = true
    out.push({
      type: "system",
      subtype: "init",
      session_id: ctx.sdkSessionId,
      cwd: undefined,
      tools: [],
      mcp_servers: [],
      model: ctx.model,
      permissionMode: "default",
      apiKeySource: "user",
    } as unknown as SDKMessage)
  }

  function buildToolResultMessage(
    toolCallId: string | undefined,
    content: string | unknown[],
    isError: boolean
  ): SDKMessage {
    return {
      type: "user",
      session_id: ctx.sdkSessionId,
      uuid: randomUUID(),
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: toolCallId ?? "",
            content,
            is_error: isError,
          },
        ],
      },
    } as unknown as SDKMessage
  }

  function generatedFileToBlock(event: AiSdkStreamPart): GeneratedFileBlock | null {
    if (typeof event.url === "string" && event.url && typeof event.mediaType === "string") {
      return { type: "file", url: event.url, media_type: event.mediaType }
    }
    const base64 =
      typeof event.file?.base64 === "string"
        ? event.file.base64
        : typeof event.data === "string"
          ? event.data
          : undefined
    const mediaType =
      typeof event.file?.mediaType === "string"
        ? event.file.mediaType
        : typeof event.mediaType === "string"
          ? event.mediaType
          : undefined
    if (!base64 || !mediaType) return null
    return {
      type: "file",
      source: { type: "base64", media_type: mediaType, data: base64 },
      ...(typeof event.filename === "string" && event.filename ? { filename: event.filename } : {}),
    }
  }

  function getToolCallId(event: AiSdkStreamPart): string | undefined {
    return typeof event.toolCallId === "string"
      ? event.toolCallId
      : typeof event.id === "string"
        ? event.id
        : typeof event.toolCall?.toolCallId === "string"
          ? event.toolCall.toolCallId
          : undefined
  }

  function getToolName(event: AiSdkStreamPart, fallback = "unknown"): string {
    const name =
      typeof event.toolName === "string"
        ? event.toolName
        : typeof event.toolCall?.toolName === "string"
          ? event.toolCall.toolName
          : fallback
    return ctx.toolNameAliases?.get(name) ?? name
  }

  function getToolInput(event: AiSdkStreamPart, fallback: unknown = {}): unknown {
    return event.args ?? event.input ?? event.toolCall?.args ?? event.toolCall?.input ?? fallback
  }

  function getToolMetadata(event: AiSdkStreamPart): Partial<ToolUseBlock> {
    const metadata: Partial<ToolUseBlock> = {}
    const toolCall = event.toolCall
    const providerExecuted =
      typeof event.providerExecuted === "boolean"
        ? event.providerExecuted
        : typeof toolCall?.providerExecuted === "boolean"
          ? toolCall.providerExecuted
          : undefined
    if (typeof providerExecuted === "boolean") metadata.providerExecuted = providerExecuted
    const providerMetadata =
      event.providerMetadata && typeof event.providerMetadata === "object"
        ? event.providerMetadata
        : toolCall?.providerMetadata && typeof toolCall.providerMetadata === "object"
          ? toolCall.providerMetadata
          : undefined
    if (providerMetadata) {
      metadata.providerMetadata = providerMetadata
    }
    const toolMetadata =
      event.toolMetadata && typeof event.toolMetadata === "object"
        ? event.toolMetadata
        : toolCall?.toolMetadata && typeof toolCall.toolMetadata === "object"
          ? toolCall.toolMetadata
          : undefined
    if (toolMetadata) {
      metadata.toolMetadata = toolMetadata
    }
    const dynamic =
      typeof event.dynamic === "boolean"
        ? event.dynamic
        : typeof toolCall?.dynamic === "boolean"
          ? toolCall.dynamic
          : undefined
    if (typeof dynamic === "boolean") metadata.dynamic = dynamic
    const title = typeof event.title === "string" ? event.title : toolCall?.title
    if (typeof title === "string") metadata.title = title
    const invalid =
      typeof event.invalid === "boolean"
        ? event.invalid
        : typeof toolCall?.invalid === "boolean"
          ? toolCall.invalid
          : undefined
    if (typeof invalid === "boolean") metadata.invalid = invalid
    if ("error" in event && event.error !== undefined) metadata.error = event.error
    else if (toolCall && "error" in toolCall && toolCall.error !== undefined) {
      metadata.error = toolCall.error
    }
    return metadata
  }

  function getProviderMetadata(event: AiSdkStreamPart): ProviderMetadata | undefined {
    return event.providerMetadata && typeof event.providerMetadata === "object"
      ? event.providerMetadata
      : undefined
  }

  function tryParseToolInput(text: string): unknown | undefined {
    if (!text.trim()) return undefined
    try {
      return JSON.parse(text) as unknown
    } catch {
      return undefined
    }
  }

  function upsertToolUse(block: ToolUseBlock): void {
    const idx = completedToolUses.findIndex((tu) => tu.id === block.id)
    if (idx >= 0) {
      completedToolUses[idx] = block
    } else {
      completedToolUses.push(block)
    }
  }

  /**
   * A tool result closes its tool_use: drop any lingering transient state
   * ("input-streaming" / "approval-requested") so later assistant snapshots
   * don't clobber the renderer's view back to an in-flight look.
   */
  function finalizeToolUseState(id: string | undefined): void {
    if (!id) return
    const tu = completedToolUses.find((t) => t.id === id)
    if (tu && tu.state) delete tu.state
  }

  function updateMessageMetadata(metadata: unknown): void {
    messageMetadata = mergeMessageMetadata(messageMetadata, metadata)
  }

  // --- Incremental stream frames --------------------------------------------
  // Text / reasoning deltas emit `stream_event` partial-message frames (the same
  // shape the Anthropic `includePartialMessages` path uses) rather than a full
  // assistant snapshot per delta. The renderer's `applyStreamEvent` seeds an
  // in-progress assistant message on `message_start` and grows it per
  // `content_block_delta`; a later full `assistant` snapshot (block boundary or
  // `sealAssistant()`) replaces it by id. O(n²) → O(n). Kept behaviourally in
  // lockstep with `sidecar/dispatch/event-adapter.mjs`.
  function streamEnvelope(streamEvent: Record<string, unknown>): SDKMessage {
    return {
      type: "stream_event",
      session_id: ctx.sdkSessionId,
      uuid: randomUUID(),
      parent_tool_use_id: null,
      event: streamEvent,
    } as unknown as SDKMessage
  }

  function emitStreamStartIfNeeded(out: SDKMessage[]): void {
    if (streamStartId === messageId) return
    streamStartId = messageId
    out.push(streamEnvelope({ type: "message_start", message: { id: messageId } }))
  }

  function streamDelta(kind: "text_delta" | "thinking_delta", chunk: string): SDKMessage {
    return streamEnvelope({
      type: "content_block_delta",
      delta:
        kind === "thinking_delta"
          ? { type: "thinking_delta", thinking: chunk }
          : { type: "text_delta", text: chunk },
    })
  }

  function buildAssistantSnapshot(): SDKMessage {
    const content: Array<Record<string, unknown>> = []
    if (commentaryBuf) content.push({ type: "data-commentary", data: { text: commentaryBuf } })
    // Emit a text block when there is text OR accumulated citations to carry.
    if (textBuf || sourceCitations.length) {
      const textBlock: Record<string, unknown> = { type: "text", text: textBuf }
      if (textProviderMetadata) textBlock.providerMetadata = textProviderMetadata
      if (sourceCitations.length) textBlock.citations = sourceCitations.slice()
      content.push(textBlock)
    }
    if (reasoningBuf) {
      const thinkingBlock: Record<string, unknown> = { type: "thinking", thinking: reasoningBuf }
      if (reasoningProviderMetadata) thinkingBlock.providerMetadata = reasoningProviderMetadata
      content.push(thinkingBlock)
    }
    for (const tu of completedToolUses) content.push(tu as unknown as Record<string, unknown>)
    return {
      type: "assistant",
      session_id: ctx.sdkSessionId,
      uuid: randomUUID(),
      parent_tool_use_id: null,
      message: {
        id: messageId,
        type: "message",
        role: "assistant",
        model: ctx.model,
        content,
        stop_reason: stopReason(),
        stop_sequence: null,
        ...(messageMetadata !== undefined ? { metadata: messageMetadata } : {}),
      },
    } as unknown as SDKMessage
  }

  return {
    /**
     * Clear per-turn accumulator state so the next turn starts clean. The mapper
     * may be created once per session; its content buffers are turn-scoped.
     * Without this reset, turn N+1's first `text-delta` appends to turn N's still
     * populated `textBuf`, so the assistant snapshot re-emits the previous turn's
     * reply prepended to the new one — the "duplicate output" regression. A fresh
     * `messageId` keeps the renderer's id-keyed dedup from merging the new turn
     * into the old message. `initEmitted` is intentionally NOT reset.
     */
    reset(): void {
      clearMessageContent()
      messageId = randomUUID()
      messageMetadata = undefined
      lastUsage = null
      completedUsage = undefined
      lastContextTokens = undefined
      streamStartId = null
      startedSteps = 0
      finishedSteps = 0
      stepHadToolCalls = false
      lastStepFinishReason = undefined
      lastFinishReason = undefined
    },

    setModel(nextModel: string): void {
      if (typeof nextModel === "string" && nextModel) ctx.model = nextModel
    },
    setCommentary(text: string): SDKMessage[] {
      commentaryBuf = text
      const out: SDKMessage[] = []
      emitInitIfNeeded(out)
      emitStreamStartIfNeeded(out)
      out.push(...assistantSnapshots())
      return out
    },

    /**
     * Emit the canonical full `assistant` snapshot sealing the `stream_event`
     * deltas streamed since the last boundary. The caller invokes this after the
     * `fullStream` drains (and after any post-loop text append) so the final
     * assistant message reaches the renderer as a replace-by-id canonical.
     * Returns `[]` when nothing is buffered. Lockstep with `event-adapter.mjs`.
     */
    sealAssistant(): SDKMessage[] {
      if (
        !textBuf &&
        !reasoningBuf &&
        !commentaryBuf &&
        completedToolUses.length === 0 &&
        sourceCitations.length === 0
      ) {
        return []
      }
      return assistantSnapshots()
    },

    handle(rawEvent: unknown): SDKMessage[] {
      const event = (rawEvent ?? {}) as AiSdkStreamPart
      const out: SDKMessage[] = []
      emitInitIfNeeded(out)

      switch (event.type) {
        case "start": {
          if (typeof event.messageId === "string" && event.messageId) {
            messageId = event.messageId
            streamStartId = null
          }
          updateMessageMetadata(event.messageMetadata)
          return out
        }
        case "message-metadata": {
          updateMessageMetadata(event.messageMetadata)
          return out
        }
        case "text-start": {
          textProviderMetadata = getProviderMetadata(event) ?? textProviderMetadata
          return out
        }
        case "text-delta": {
          splitAfterTools(out)
          activeBlockKind = "text"
          // v6 high-level fullStream uses `text`; v4 used `textDelta`; the
          // low-level model stream uses `delta`. Accept all three.
          const chunk = event.text ?? event.textDelta ?? event.delta ?? ""
          textBuf += chunk
          textProviderMetadata = getProviderMetadata(event) ?? textProviderMetadata
          emitStreamStartIfNeeded(out)
          if (chunk) out.push(streamDelta("text_delta", chunk))
          return out
        }
        case "text-end": {
          textProviderMetadata = getProviderMetadata(event) ?? textProviderMetadata
          return out
        }
        case "reasoning-start": {
          if (isRawAnalysis(event)) return out
          reasoningProviderMetadata = getProviderMetadata(event) ?? reasoningProviderMetadata
          return out
        }
        case "reasoning":
        case "reasoning-delta": {
          // Raw chain-of-thought is provider-internal state. Provenance-aware
          // middleware marks it before this persistence/rendering boundary.
          if (isRawAnalysis(event)) return out
          splitAfterTools(out)
          activeBlockKind = "reasoning"
          const chunk = event.text ?? event.textDelta ?? event.delta ?? ""
          reasoningBuf += chunk
          reasoningProviderMetadata = getProviderMetadata(event) ?? reasoningProviderMetadata
          emitStreamStartIfNeeded(out)
          if (chunk) out.push(streamDelta("thinking_delta", chunk))
          return out
        }
        case "reasoning-end": {
          if (isRawAnalysis(event)) return out
          reasoningProviderMetadata = getProviderMetadata(event) ?? reasoningProviderMetadata
          return out
        }
        case "start-step": {
          startedSteps += 1
          stepHadToolCalls = false
          emitStreamStartIfNeeded(out)
          out.push(streamEnvelope({ type: "step_start" }))
          return out
        }
        case "finish-step": {
          finishedSteps += 1
          lastStepFinishReason = event.finishReason ?? (stepHadToolCalls ? "tool-calls" : undefined)
          // A later reader failure or abort can reject totalUsage. Retain
          // completed calls, keeping the window separate from billable totals.
          if (event.usage) {
            const step = normalizeUsageBlock(event.usage)
            const previous = completedUsage
            completedUsage = {
              inputTokens: (previous?.inputTokens ?? 0) + step.input_tokens,
              outputTokens: (previous?.outputTokens ?? 0) + step.output_tokens,
              cacheReadInputTokens:
                (previous?.cacheReadInputTokens ?? 0) + step.cache_read_input_tokens,
              cacheCreationInputTokens:
                (previous?.cacheCreationInputTokens ?? 0) + step.cache_creation_input_tokens,
              reasoningTokens: (previous?.reasoningTokens ?? 0) + step.reasoning_tokens,
            }
            const hasStepInput =
              event.usage.inputTokens !== undefined ||
              event.usage.promptTokens !== undefined ||
              event.usage.input_tokens !== undefined
            if (hasStepInput) {
              const stepInputTotal =
                step.input_tokens + step.cache_read_input_tokens + step.cache_creation_input_tokens
              lastContextInputTokens = stepInputTotal
              lastContextTokens = stepInputTotal + step.output_tokens
            } else {
              // Avoid carrying an earlier step's window figure onto a later step
              // that reported no input count.
              lastContextInputTokens = undefined
              lastContextTokens = undefined
            }
          }
          out.push(streamEnvelope({ type: "step_finish" }))
          return out
        }
        case "tool-input-start": {
          activeBlockKind = "tool_use"
          const id = getToolCallId(event) ?? randomUUID()
          const name = getToolName(event)
          streamedToolInputs.set(id, { text: "", name, input: {} })
          upsertToolUse({
            type: "tool_use",
            id,
            name,
            input: {},
            state: "input-streaming",
            ...getToolMetadata(event),
          })
          out.push(...assistantSnapshots())
          return out
        }
        case "tool-input-delta": {
          activeBlockKind = "tool_use"
          const id = getToolCallId(event)
          if (!id) return out
          const prior = streamedToolInputs.get(id) ?? { text: "", name: "unknown", input: {} }
          // O(1) accumulation only — no whole-buffer re-parse and no full
          // assistant snapshot per chunk (mirrors the event-adapter.mjs O(n²)
          // fix; mid-stream parses virtually never succeed, so the per-delta
          // snapshots all carried `input: {}`). Parsed once at tool-input-end.
          prior.text += event.delta ?? event.inputTextDelta ?? ""
          streamedToolInputs.set(id, prior)
          return out
        }
        case "tool-input-end": {
          const id = getToolCallId(event)
          const prior = id ? streamedToolInputs.get(id) : undefined
          if (!id || !prior) return out
          const parsed = tryParseToolInput(prior.text)
          if (parsed !== undefined) prior.input = parsed
          // Input streaming is over — no `state` here, or the block would
          // stay stuck on "input-streaming" (and later snapshots would keep
          // re-asserting it) when the provider never follows up with a
          // tool-call / tool-input-available finalizer.
          upsertToolUse({
            type: "tool_use",
            id,
            name: prior.name,
            input: prior.input ?? {},
            ...getToolMetadata(event),
          })
          out.push(...assistantSnapshots())
          return out
        }
        case "tool-input-available": {
          stepHadToolCalls = true
          activeBlockKind = "tool_use"
          const id = getToolCallId(event) ?? randomUUID()
          upsertToolUse({
            type: "tool_use",
            id,
            name: getToolName(event),
            input: getToolInput(event),
            ...getToolMetadata(event),
          })
          streamedToolInputs.delete(id)
          out.push(...assistantSnapshots())
          return out
        }
        case "tool-input-error": {
          const message =
            typeof event.errorText === "string" && event.errorText
              ? event.errorText
              : "tool input error"
          out.push(toolResult(getToolCallId(event), message, true))
          return out
        }
        case "tool-call": {
          stepHadToolCalls = true
          activeBlockKind = "tool_use"
          const id = getToolCallId(event) ?? randomUUID()
          const prior = streamedToolInputs.get(id)
          upsertToolUse({
            type: "tool_use",
            id,
            name: getToolName(event, prior?.name ?? "unknown"),
            input: getToolInput(event, prior?.input ?? {}),
            ...getToolMetadata(event),
          })
          streamedToolInputs.delete(id)
          out.push(...assistantSnapshots())
          return out
        }
        case "tool-approval-request": {
          activeBlockKind = "tool_use"
          const id = getToolCallId(event) ?? randomUUID()
          const prior = completedToolUses.find((tu) => tu.id === id) ?? streamedToolInputs.get(id)
          const approval =
            typeof event.approvalId === "string" && event.approvalId
              ? {
                  id: event.approvalId,
                  ...(typeof event.signature === "string" && event.signature
                    ? { signature: event.signature }
                    : {}),
                }
              : undefined
          upsertToolUse({
            type: "tool_use",
            id,
            name: getToolName(event, prior?.name ?? "unknown"),
            input: getToolInput(event, prior?.input ?? {}),
            state: "approval-requested",
            ...getToolMetadata(event),
            ...(approval ? { approval } : {}),
          })
          streamedToolInputs.delete(id)
          out.push(...assistantSnapshots())
          return out
        }
        case "tool-result": {
          // Tool results arrive as a synthetic user message with `tool_result`
          // blocks. v6 carries the payload in `output`; v4 used `result`.
          const payload = event.output ?? event.result
          const shaped = shapeToolResultContent(payload)
          finalizeToolUseState(getToolCallId(event))
          out.push(toolResult(getToolCallId(event), shaped, Boolean(event.isError)))
          return out
        }
        case "tool-error": {
          const msg = formatErrorValue(event.error, "tool error")
          finalizeToolUseState(getToolCallId(event))
          out.push(toolResult(getToolCallId(event), msg, true))
          return out
        }
        case "tool-output-available": {
          const payload = event.output ?? event.result
          finalizeToolUseState(getToolCallId(event))
          out.push(toolResult(getToolCallId(event), shapeToolResultContent(payload), false))
          return out
        }
        case "tool-output-error": {
          const message =
            typeof event.errorText === "string" && event.errorText
              ? event.errorText
              : "tool output error"
          finalizeToolUseState(getToolCallId(event))
          out.push(toolResult(getToolCallId(event), message, true))
          return out
        }
        case "tool-output-denied": {
          const name = getToolName(event, "tool")
          finalizeToolUseState(getToolCallId(event))
          out.push(toolResult(getToolCallId(event), `${name} output denied`, true))
          return out
        }
        case "file": {
          // Generated files are emitted as their own one-shot assistant message
          // (fresh id, never re-emitted) instead of being accumulated into every
          // subsequent snapshot — N files previously cost O(N²) base64 bytes,
          // one full re-embed per file/tool/source event. Lockstep with
          // `sidecar/dispatch/event-adapter.mjs`.
          const block = generatedFileToBlock(event)
          if (block) {
            out.push({
              type: "assistant",
              session_id: ctx.sdkSessionId,
              uuid: randomUUID(),
              parent_tool_use_id: null,
              message: {
                id: randomUUID(),
                type: "message",
                role: "assistant",
                model: ctx.model,
                content: [block],
                stop_reason: null,
                stop_sequence: null,
              },
            } as unknown as SDKMessage)
          }
          return out
        }
        case "source":
        case "source-url":
        case "source-document": {
          const cit = sourceToCitation(event)
          if (cit) {
            const key = (cit.type === "url_citation" ? cit.url : cit.title) || cit.title
            if (key && !sourceKeys.has(key)) {
              sourceKeys.add(key)
              sourceCitations.push(cit)
            }
          }
          out.push(...assistantSnapshots())
          return out
        }
        case "finish": {
          lastUsage = event.totalUsage ?? event.usage ?? lastUsage
          lastFinishReason = event.finishReason ?? lastFinishReason
          updateMessageMetadata(event.messageMetadata)
          // Don't emit `result` here — the caller invokes `.finish()` after the
          // loop exits cleanly.
          return out
        }
        case "reasoning-file":
          // AI SDK 7 split files referenced inside a model's reasoning trace out
          // of `file` into their own part type. DELIBERATELY DROPPED: raw
          // chain-of-thought artifacts are never rendered or persisted, matching
          // both the sidecar event-adapter and this mapper's `reasoning`
          // handling. Handled explicitly rather than falling through to
          // `default` so the drop is a decision, not an oversight.
          return out
        case "error":
        default:
          return out
      }
    },

    finish(info?: SdkResultInfo): SDKMessage[] {
      const out: SDKMessage[] = []
      emitInitIfNeeded(out)
      const usage = info?.usage ?? lastUsage ?? completedUsage
      const steps = Math.max(startedSteps, finishedSteps, 1)
      // A stopped stream ends on its terminal reason alone: whatever finish
      // reason the last step left behind says nothing about a turn the caller
      // cut short.
      const stopped = Boolean(info?.terminalReason)
      const budgetExhausted =
        !stopped &&
        ctx.maxSteps !== undefined &&
        steps >= ctx.maxSteps &&
        (lastStepFinishReason ?? lastFinishReason) === "tool-calls"
      // A length or content-filter stop is a definitive provider answer: like
      // the sidecar mapper it stays a success and carries `stop_reason`. Only
      // an exhausted step budget or an abnormal end (error/other/unknown after
      // committed output) is reported as a failed turn.
      const incomplete =
        info?.failed === true ||
        budgetExhausted ||
        (!stopped &&
          lastFinishReason !== undefined &&
          !["stop", "tool-calls", "length", "content-filter"].includes(lastFinishReason))
      const result = {
        type: "result",
        subtype: budgetExhausted
          ? "error_max_turns"
          : incomplete
            ? "error_during_execution"
            : "success",
        session_id: ctx.sdkSessionId,
        is_error: incomplete,
        stop_reason: stopReason(),
        ...(lastFinishReason ? { finish_reason: lastFinishReason } : {}),
        ...(info?.terminalReason ? { terminal_reason: info.terminalReason } : {}),
        ...(info?.servedBy
          ? {
              [SERVED_ROUTE_RESULT_FIELD]: {
                provider_id: info.servedBy.providerId,
                model_id: info.servedBy.modelId,
                ...(info.servedBy.fallback
                  ? {
                      fallback_attempts: info.servedBy.fallback.attempts,
                      fallback_reason: info.servedBy.fallback.reason,
                    }
                  : {}),
              },
            }
          : {}),
        duration_ms: Date.now() - startedAt,
        duration_api_ms: Date.now() - startedAt,
        num_turns: steps,
        total_cost_usd: info?.totalCostUsd ?? 0,
        // Shared with the sidecar's `usage-normalize.ts` mirror (pinned by
        // `usage-normalize.parity.test.ts`) so both dispatch paths surface the
        // same fields — including the cache-TTL split and server-tool counters.
        usage: normalizeUsageBlock({
          ...usage,
          ...(lastContextInputTokens !== undefined
            ? { contextInputTokens: lastContextInputTokens }
            : {}),
          contextTokens: lastContextTokens,
        }),
      }
      out.push(result as unknown as SDKMessage)
      return out
    },
  }
}
