/**
 * Codex CLI session history reader (ADR-0217).
 *
 * On disk: `<codexHome>/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`. Each
 * line is a `RolloutLine` = `{ timestamp, type, payload }` with `type` ∈
 * session_meta | response_item | event_msg | turn_context | compacted. The
 * conversation is rebuilt from `response_item` payloads:
 *
 *   message (role + content[input_text|output_text]) → text
 *   reasoning (summary/text)                          → reasoning
 *   function_call (name, arguments, call_id)          → tool (input)
 *   function_call_output (call_id, output)            → tool result
 *   custom_tool_call[_output]                         → tool + result
 *   ghost_snapshot                                    → bounded diagnostic
 *
 * Pure functions over file content: the host discovers the files, reads them
 * and maps the result into its own rows. This module loads no process,
 * transport or app-server code.
 */

import type {
  CanonicalHistoryEvent,
  CanonicalInterAgentMessage,
  CanonicalRecordedEvent,
  CanonicalSessionGoal,
  CanonicalSessionLifecycle,
  CanonicalSessionPlan,
  CanonicalSessionRelationKind,
  CanonicalSessionTask,
  SessionLossEntry,
} from "@cognia/agent-contracts/canonical-session"
import type {
  HistoryDetectVerdict,
  HistoryFormatInfo,
  HistoryMessage,
  HistoryPart,
  HistoryPickedFile,
  HistoryReaderHost,
  HistorySessionSummary,
  HistoryToolPart,
  HistoryUsage,
  ParsedHistorySession,
} from "@cognia/agent-contracts/history"
import {
  boundedDiagnostic,
  deriveTitle,
  historyFile,
  historyReasoning,
  historyText,
  historyTool,
  importedSessionId,
  stringifyToolResult,
} from "@cognia/agent-runtime-kit/history"
import { CODEX_SESSION_SOURCE_ID } from "./manifest"

/** The rollout format version this reader was last verified against. */
export const CODEX_HISTORY_FORMAT: HistoryFormatInfo = Object.freeze({
  sourceId: CODEX_SESSION_SOURCE_ID,
  verifiedVersion: "0.178.0",
  verifiedAt: "2026-12-19",
  acceptedExtensions: Object.freeze([".jsonl", ".jsonl.zst"]),
})

const FALLBACK_TITLE = "Codex session"

interface RolloutLine {
  timestamp?: string
  ordinal?: number
  type?: string
  payload?: Record<string, unknown>
}

function tsToMs(ts: string | undefined, fallback: number): number {
  if (!ts) return fallback
  const n = Date.parse(ts)
  return Number.isNaN(n) ? fallback : n
}

/** Codex token accounting block (fields best-effort; names vary by version). */
interface CodexTokenUsage {
  input_tokens?: number
  cached_input_tokens?: number
  output_tokens?: number
  reasoning_output_tokens?: number
  total_tokens?: number
}

/** Cumulative token totals threaded across the rollout to derive per-turn deltas. */
interface CumulativeTokens {
  input: number
  output: number
  cacheRead: number
}

function numOf(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0
}

function toUsage(u: CodexTokenUsage): HistoryUsage {
  return {
    inputTokens: numOf(u.input_tokens),
    outputTokens: numOf(u.output_tokens),
    cacheReadInputTokens: numOf(u.cached_input_tokens),
    ...(u.reasoning_output_tokens ? { reasoningTokens: numOf(u.reasoning_output_tokens) } : {}),
  }
}

/**
 * Resolve one `token_count` event to per-turn usage. Prefers the event's own
 * `last_token_usage`; otherwise derives the turn's delta from the running
 * `total_token_usage`. Returns `null` (and leaves `prev` untouched) when the
 * event carries no usable counts. Mutates `prev` to the new cumulative totals.
 */
function codexTurnUsage(
  info: Record<string, unknown>,
  prev: CumulativeTokens
): HistoryUsage | null {
  const last = info.last_token_usage as CodexTokenUsage | undefined
  const total = info.total_token_usage as CodexTokenUsage | undefined
  const lastUsage =
    last && (last.input_tokens || last.output_tokens || last.cached_input_tokens)
      ? toUsage(last)
      : null
  if (total) {
    const input = numOf(total.input_tokens)
    const output = numOf(total.output_tokens)
    const cacheRead = numOf(total.cached_input_tokens)
    const delta: HistoryUsage = {
      inputTokens: Math.max(0, input - prev.input),
      outputTokens: Math.max(0, output - prev.output),
      cacheReadInputTokens: Math.max(0, cacheRead - prev.cacheRead),
    }
    prev.input = input
    prev.output = output
    prev.cacheRead = cacheRead
    if (lastUsage) return lastUsage
    if (!delta.inputTokens && !delta.outputTokens && !delta.cacheReadInputTokens) return null
    return delta
  }
  return lastUsage
}

function asString(v: unknown): string {
  return typeof v === "string" ? v : ""
}

/** Extract the concatenated text from a Codex message payload's content array. */
function messageText(payload: Record<string, unknown>): string {
  const content = payload.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const out: string[] = []
  for (const block of content) {
    if (block && typeof block === "object") {
      const b = block as Record<string, unknown>
      if (typeof b.text === "string") out.push(b.text)
    }
  }
  return out.join("\n")
}

function messageParts(payload: Record<string, unknown>): HistoryPart[] {
  const content = payload.content
  if (typeof content === "string") return content ? [historyText(content)] : []
  if (!Array.isArray(content)) return []
  const parts: HistoryPart[] = []
  for (const block of content) {
    if (!block || typeof block !== "object") continue
    const value = block as Record<string, unknown>
    if (typeof value.text === "string" && value.text) parts.push(historyText(value.text))
    const url = asString(value.image_url) || asString(value.audio_url)
    if (url) {
      parts.push(
        historyFile({
          mediaType: asString(value.type) === "input_audio" ? "audio/*" : "image/*",
          url,
        })
      )
    }
  }
  return parts
}

/** Extract reasoning text (summary or text arrays / plain string). */
function reasoningText(payload: Record<string, unknown>): string {
  for (const key of ["summary_text", "summary", "content", "raw_content", "text"]) {
    const v = payload[key]
    if (typeof v === "string" && v) return v
    if (Array.isArray(v)) {
      const texts = v
        .map((b) => {
          if (typeof b === "string") return b
          return b && typeof b === "object" ? asString((b as Record<string, unknown>).text) : ""
        })
        .filter(Boolean)
      if (texts.length) return texts.join("\n")
    }
  }
  return ""
}

function normalizeTurnItemKind(raw: unknown): string {
  return asString(raw).replace(/_/g, "").toLowerCase()
}

function turnItemUserParts(content: unknown): { text: string; parts: HistoryPart[] } {
  if (typeof content === "string") {
    return content ? { text: content, parts: [historyText(content)] } : { text: "", parts: [] }
  }
  if (!Array.isArray(content)) return { text: "", parts: [] }
  const texts: string[] = []
  const parts: HistoryPart[] = []
  for (const block of content) {
    if (typeof block === "string") {
      if (block) {
        texts.push(block)
        parts.push(historyText(block))
      }
      continue
    }
    if (!block || typeof block !== "object") continue
    const value = block as Record<string, unknown>
    if (typeof value.text === "string" && value.text) {
      texts.push(value.text)
      parts.push(historyText(value.text))
    }
    const imageObj =
      value.image && typeof value.image === "object"
        ? (value.image as Record<string, unknown>)
        : undefined
    const audioObj =
      value.audio && typeof value.audio === "object"
        ? (value.audio as Record<string, unknown>)
        : undefined
    const imageUrl =
      asString(value.image_url) || asString(imageObj?.image_url) || asString(value.path)
    const audioUrl = asString(value.audio_url) || asString(audioObj?.audio_url)
    const blockType = normalizeTurnItemKind(value.type)
    if (audioUrl) {
      parts.push(historyFile({ mediaType: "audio/*", url: audioUrl }))
    } else if (
      imageUrl &&
      (blockType === "image" ||
        blockType === "localimage" ||
        blockType === "inputimage" ||
        Boolean(value.image_url) ||
        Boolean(imageObj?.image_url))
    ) {
      parts.push(historyFile({ mediaType: "image/*", url: imageUrl }))
    }
  }
  return { text: texts.join("\n"), parts }
}

function turnItemAgentParts(item: Record<string, unknown>): { text: string; parts: HistoryPart[] } {
  if (typeof item.text === "string" && item.text) {
    return { text: item.text, parts: [historyText(item.text)] }
  }
  const content = item.content
  if (typeof content === "string") {
    return content ? { text: content, parts: [historyText(content)] } : { text: "", parts: [] }
  }
  if (!Array.isArray(content)) return { text: "", parts: [] }
  const texts: string[] = []
  const parts: HistoryPart[] = []
  for (const block of content) {
    if (typeof block === "string") {
      if (block) {
        texts.push(block)
        parts.push(historyText(block))
      }
      continue
    }
    if (!block || typeof block !== "object") continue
    const value = block as Record<string, unknown>
    if (typeof value.text === "string" && value.text) {
      texts.push(value.text)
      parts.push(historyText(value.text))
    }
  }
  return { text: texts.join("\n"), parts }
}

function nestedString(value: unknown, key: string): string {
  if (!value || typeof value !== "object") return ""
  const record = value as Record<string, unknown>
  if (typeof record[key] === "string") return record[key]
  for (const child of Object.values(record)) {
    const found = nestedString(child, key)
    if (found) return found
  }
  return ""
}

function lifecycleStatus(value: unknown): CanonicalSessionLifecycle["status"] {
  const status = asString(value).toLowerCase()
  if (status === "completed" || status === "complete" || status === "done") return "completed"
  if (status === "failed" || status === "error") return "failed"
  if (status === "cancelled" || status === "canceled") return "cancelled"
  if (status === "interrupted") return "interrupted"
  if (status === "waiting") return "waiting"
  if (status === "pending") return "pending"
  return "running"
}

function eventText(payload: Record<string, unknown>): string {
  return asString(payload.message) || asString(payload.detail) || asString(payload.reason)
}

function parseMaybeJson(v: unknown): unknown {
  if (typeof v !== "string") return v ?? {}
  try {
    return JSON.parse(v)
  } catch {
    return v
  }
}

function extractOutput(output: unknown): unknown {
  if (typeof output === "string") return parseMaybeJson(output)
  if (output && typeof output === "object") {
    const o = output as Record<string, unknown>
    if (typeof o.output === "string") return o.output
    if (typeof o.content === "string") return o.content
  }
  return output ?? ""
}

/**
 * Whether a Codex tool result signals failure. Codex records exec results as
 * `{ output, metadata: { exit_code } }` and other tools as `{ success, error }`;
 * a JSON-string output is unwrapped first. Non-error results fall through.
 */
function isCodexToolError(output: unknown): boolean {
  if (typeof output === "string") {
    try {
      return isCodexToolError(JSON.parse(output))
    } catch {
      return false
    }
  }
  if (!output || typeof output !== "object") return false
  const o = output as Record<string, unknown>
  if (o.success === false) return true
  if (typeof o.error === "string" && o.error) return true
  if (typeof o.exit_code === "number" && o.exit_code !== 0) return true
  const md = o.metadata as Record<string, unknown> | undefined
  if (md && typeof md.exit_code === "number" && md.exit_code !== 0) return true
  return false
}

function parseRolloutLine(line: string): RolloutLine | null {
  try {
    return JSON.parse(line) as RolloutLine
  } catch {
    return null
  }
}

interface CodexSessionMetaState {
  sessionId: string
  cwd?: string
  sourceVersion?: string
  relationKind?: CanonicalSessionRelationKind
  parentNativeSessionId?: string
  historyMode?: string
  historyBaseEndOrdinal?: number
  historyBaseRef?: string
  forkedFromOrdinalExclusive?: number
  subagentHistoryStartOrdinal?: number
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined
}

/** The session-meta facts both the parser and the summary read. */
function readSessionMeta(payload: Record<string, unknown>, into: CodexSessionMetaState): void {
  into.sessionId = asString(payload.id) || asString(payload.session_id) || into.sessionId
  into.cwd = asString(payload.cwd) || into.cwd
  into.sourceVersion = asString(payload.cli_version) || into.sourceVersion
  const historyMode = asString(payload.history_mode)
  if (historyMode) into.historyMode = historyMode
  const historyBase =
    payload.history_base && typeof payload.history_base === "object"
      ? (payload.history_base as Record<string, unknown>)
      : undefined
  if (historyBase) {
    const endOrdinal = nonNegativeInt(historyBase.end_ordinal_exclusive)
    if (endOrdinal !== undefined) into.historyBaseEndOrdinal = endOrdinal
    const ref =
      asString(historyBase.thread_id) ||
      asString(historyBase.rollout_id) ||
      asString(historyBase.rollout_path)
    if (ref) into.historyBaseRef = ref
  }
  const forkedOrdinal = nonNegativeInt(payload.forked_from_ordinal_exclusive)
  if (forkedOrdinal !== undefined) into.forkedFromOrdinalExclusive = forkedOrdinal
  const subagentStart = nonNegativeInt(payload.subagent_history_start_ordinal)
  if (subagentStart !== undefined) into.subagentHistoryStartOrdinal = subagentStart

  const forkedFrom = asString(payload.forked_from_id)
  const parent =
    asString(payload.parent_thread_id) || nestedString(payload.source, "parent_thread_id")
  if (forkedFrom) {
    into.relationKind = "fork"
    into.parentNativeSessionId = forkedFrom
  } else if (parent) {
    into.relationKind = "subagent"
    into.parentNativeSessionId = parent
  } else if (historyBase) {
    const baseThread = asString(historyBase.thread_id)
    if (baseThread && baseThread !== into.sessionId) {
      into.relationKind = "fork"
      into.parentNativeSessionId = baseThread
    }
  }
}

interface CodexRolloutReducer {
  processLine(line: string, lineIndex: number): void
  finish(): ParsedHistorySession
}

function createCodexRolloutReducer(locator: string, host: HistoryReaderHost): CodexRolloutReducer {
  const messages: HistoryMessage[] = []
  const toolIndex = new Map<string, { m: number; p: number }>()
  const itemMessageIndex = new Map<string, number>()
  const meta: CodexSessionMetaState = { sessionId: "" }
  let model: string | undefined
  let firstUserText = ""
  let createdAt = 0
  let updatedAt = 0
  let lifecycle: CanonicalSessionLifecycle | undefined
  let expectedOrdinal: number | undefined
  let recordedHistoryBaseLoss = false
  const plans: CanonicalSessionPlan[] = []
  const goals: CanonicalSessionGoal[] = []
  const tasks: CanonicalSessionTask[] = []
  const history: CanonicalHistoryEvent[] = []
  const interAgentMessages: CanonicalInterAgentMessage[] = []
  const recordedEvents: CanonicalRecordedEvent[] = []
  const losses: SessionLossEntry[] = []
  let eventSequence = 0
  // Codex emits token accounting as a standalone `event_msg` after each turn,
  // so it is attached to the turn's last-seen assistant message.
  let lastAssistantIndex = -1
  let currentTurnId = ""
  const assistantTurns = new Map<string, number[]>()
  const modelsByTurn = new Map<string, string>()
  const responseUsage = new Map<
    string,
    {
      turnId: string
      responseId: string
      at: string | undefined
      ms: number
      usage: HistoryUsage
      model: string | undefined
    }
  >()
  const prevTotal: CumulativeTokens = { input: 0, output: 0, cacheRead: 0 }
  const diagnostic = (value: unknown) => boundedDiagnostic(value, host)
  const push = (message: HistoryMessage, itemId?: string) => {
    if (itemId) {
      const existingIndex = itemMessageIndex.get(itemId)
      if (existingIndex !== undefined) {
        messages[existingIndex] = { ...messages[existingIndex], ...message }
        if (message.role === "assistant") lastAssistantIndex = existingIndex
        return existingIndex
      }
    }
    messages.push(message)
    const index = messages.length - 1
    if (itemId) itemMessageIndex.set(itemId, index)
    if (message.role === "assistant") {
      lastAssistantIndex = index
      const indices = assistantTurns.get(currentTurnId) ?? []
      indices.push(lastAssistantIndex)
      assistantTurns.set(currentTurnId, indices)
    }
    return index
  }
  const pushTool = (part: HistoryToolPart, createdAtMs: number, itemId?: string) =>
    push({ role: "assistant", parts: [part], createdAt: createdAtMs }, itemId)

  const handleCompletedTurnItem = (
    item: Record<string, unknown>,
    recTimestamp: string | undefined,
    ms: number
  ): void => {
    const kind = normalizeTurnItemKind(item.type)
    const itemId = asString(item.id) || undefined

    if (kind === "usermessage") {
      const { text, parts } = turnItemUserParts(item.content)
      if (parts.length === 0) return
      if (!firstUserText && text) firstUserText = text
      push({ role: "user", parts, createdAt: ms }, itemId)
      return
    }
    if (kind === "agentmessage") {
      const { text, parts } = turnItemAgentParts(item)
      if (parts.length === 0) return
      const phase = asString(item.phase)
      const commentary =
        phase === "commentary"
          ? ({
              type: "commentary",
              text,
              ...(itemId ? { messageId: itemId } : {}),
              source: "codex",
            } satisfies HistoryPart)
          : undefined
      push(
        {
          role: "assistant",
          parts: commentary ? [commentary] : parts,
          createdAt: ms,
          ...(phase ? { annotations: { codexMessage: { phase } } } : {}),
        },
        itemId
      )
      return
    }
    if (kind === "reasoning") {
      const text = reasoningText(item)
      if (!text) return
      push({ role: "assistant", parts: [historyReasoning(text)], createdAt: ms }, itemId)
      return
    }
    if (kind === "commandexecution") {
      const callId = itemId || `command-${messages.length}`
      const status = asString(item.status) || "completed"
      const exitCode = typeof item.exit_code === "number" ? item.exit_code : undefined
      const output = asString(item.aggregated_output)
      const failed =
        status === "failed" || status === "declined" || (exitCode !== undefined && exitCode !== 0)
      const resultPayload = {
        ...(output ? { output } : {}),
        ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
        status,
      }
      const index = pushTool(
        historyTool({
          name: "command_execution",
          toolCallId: callId,
          input: {
            ...(Array.isArray(item.command) ? { command: item.command } : {}),
            ...(item.cwd !== undefined ? { cwd: item.cwd } : {}),
            ...(item.source !== undefined ? { source: item.source } : {}),
          },
          result: failed
            ? { ok: false, errorText: output || JSON.stringify(resultPayload) }
            : { ok: true, output: output || resultPayload },
          status,
        }),
        ms,
        itemId
      )
      toolIndex.set(callId, { m: index, p: 0 })
      return
    }
    if (kind === "mcptoolcall") {
      const callId = itemId || `mcp-${messages.length}`
      const server = asString(item.server)
      const tool = asString(item.tool) || "mcp_tool"
      const name = server ? `${server}.${tool}` : tool
      const status = asString(item.status) || "completed"
      const errorObj =
        item.error && typeof item.error === "object"
          ? (item.error as Record<string, unknown>)
          : undefined
      const resultObj =
        item.result && typeof item.result === "object"
          ? (item.result as Record<string, unknown>)
          : undefined
      const failed = status === "failed" || Boolean(errorObj) || resultObj?.is_error === true
      const index = pushTool(
        historyTool({
          name,
          toolCallId: callId,
          input: parseMaybeJson(item.arguments),
          ...(item.result !== undefined || errorObj
            ? {
                result: failed
                  ? {
                      ok: false,
                      errorText:
                        asString(errorObj?.message) ||
                        stringifyToolResult(item.error ?? item.result),
                    }
                  : { ok: true, output: item.result },
              }
            : {}),
          status,
        }),
        ms,
        itemId
      )
      toolIndex.set(callId, { m: index, p: 0 })
      return
    }
    if (kind === "dynamictoolcall") {
      const callId = itemId || `dynamic-tool-${messages.length}`
      const namespace = asString(item.namespace)
      const tool = asString(item.tool) || "dynamic_tool"
      const name = namespace ? `${namespace}.${tool}` : tool
      const status = asString(item.status) || "completed"
      const failed = status === "failed" || item.success === false || Boolean(asString(item.error))
      const index = pushTool(
        historyTool({
          name,
          toolCallId: callId,
          input: parseMaybeJson(item.arguments),
          ...(item.content_items !== undefined ||
          item.error !== undefined ||
          item.success !== undefined
            ? {
                result: failed
                  ? {
                      ok: false,
                      errorText:
                        asString(item.error) || stringifyToolResult(item.content_items ?? status),
                    }
                  : { ok: true, output: item.content_items ?? { status } },
              }
            : {}),
          status,
        }),
        ms,
        itemId
      )
      toolIndex.set(callId, { m: index, p: 0 })
      return
    }
    if (kind === "filechange") {
      const callId = itemId || `file-change-${messages.length}`
      const status = asString(item.status) || "completed"
      const failed = status === "failed" || status === "declined"
      const output = {
        ...(asString(item.stdout) ? { stdout: asString(item.stdout) } : {}),
        ...(asString(item.stderr) ? { stderr: asString(item.stderr) } : {}),
        status,
      }
      const index = pushTool(
        historyTool({
          name: "file_change",
          toolCallId: callId,
          input: item.changes && typeof item.changes === "object" ? { changes: item.changes } : {},
          result: failed
            ? { ok: false, errorText: asString(item.stderr) || JSON.stringify(output) }
            : { ok: true, output },
          status,
        }),
        ms,
        itemId
      )
      toolIndex.set(callId, { m: index, p: 0 })
      return
    }
    if (kind === "websearch") {
      const callId = itemId || `web-${messages.length}`
      pushTool(
        historyTool({
          name: "web_search",
          toolCallId: callId,
          input: {
            query: asString(item.query),
            ...(item.action !== undefined ? { action: item.action } : {}),
          },
          result: { ok: true, output: item.results ?? { status: "completed" } },
          status: "completed",
        }),
        ms,
        itemId
      )
      return
    }
    if (kind === "imagegeneration") {
      const callId = itemId || `image-${messages.length}`
      const result = asString(item.result)
      const fileId = asString(item.file_id) || asString(item.fileId)
      const savedPath = asString(item.saved_path) || asString(item.savedPath)
      const status = asString(item.status) || "completed"
      const output = {
        ...(result ? { base64: result } : {}),
        ...(savedPath ? { saved_path: savedPath } : {}),
        ...(fileId ? { file_id: fileId } : {}),
        status,
      }
      pushTool(
        historyTool({
          name: "image_generation",
          toolCallId: callId,
          input: {
            revisedPrompt:
              asString(item.revised_prompt) || asString(item.revisedPrompt) || undefined,
          },
          result:
            status === "failed"
              ? { ok: false, errorText: stringifyToolResult(output) }
              : { ok: true, output },
          status,
        }),
        ms,
        itemId
      )
      return
    }
    if (kind === "sleep") {
      const durationMs = numOf(item.duration_ms ?? item.durationMs)
      const callId = itemId || `sleep-${messages.length}`
      pushTool(
        historyTool({
          name: "sleep",
          toolCallId: callId,
          input: { durationMs },
          result: { ok: true, output: { durationMs } },
          status: "completed",
        }),
        ms,
        itemId
      )
      return
    }
    if (kind === "imageview") {
      const callId = itemId || `image-view-${messages.length}`
      pushTool(
        historyTool({
          name: "image_view",
          toolCallId: callId,
          input: { path: item.path },
          result: { ok: true, output: { path: item.path } },
          status: "completed",
        }),
        ms,
        itemId
      )
      return
    }
    if (kind === "plan") {
      const text = asString(item.text)
      if (!text) return
      plans.push({
        planId: itemId || `plan-${plans.length + 1}`,
        status: "completed",
        steps: text
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean),
        updatedAt: recTimestamp,
      })
      push({ role: "assistant", parts: [historyText(text)], createdAt: ms }, itemId)
      return
    }
    if (kind === "contextcompaction") {
      const note = "Context compacted"
      push({ role: "system", parts: [historyText(note)], createdAt: ms }, itemId)
      history.push({
        historyId: itemId || `compaction-${history.length + 1}`,
        kind: "compaction",
        at: recTimestamp,
        summary: note,
      })
      return
    }
    if (kind === "collabagenttoolcall") {
      const callId = itemId || `collab-${tasks.length + 1}`
      const receivers = Array.isArray(item.receiver_thread_ids)
        ? item.receiver_thread_ids.map(asString).filter(Boolean)
        : []
      const firstChild = receivers[0]
      const task: CanonicalSessionTask = {
        taskId: callId,
        description: asString(item.prompt) || undefined,
        status: lifecycleStatus(item.status),
        toolCallId: callId,
        ...(firstChild
          ? {
              childCanonicalSessionId: `canon:${CODEX_SESSION_SOURCE_ID}:${importedSessionId(
                CODEX_SESSION_SOURCE_ID,
                firstChild
              )}`,
            }
          : {}),
        endedAt: recTimestamp,
      }
      const existingTask = tasks.findIndex((candidate) => candidate.taskId === callId)
      if (existingTask >= 0) tasks[existingTask] = task
      else tasks.push(task)
      pushTool(
        historyTool({
          name: `collab_${asString(item.tool) || "agent"}`,
          toolCallId: callId,
          input: {
            ...(asString(item.prompt) ? { prompt: asString(item.prompt) } : {}),
            ...(receivers.length > 0 ? { receiver_thread_ids: receivers } : {}),
          },
          result:
            asString(item.status) === "failed"
              ? { ok: false, errorText: stringifyToolResult(item.agents_states ?? item.status) }
              : { ok: true, output: item.agents_states ?? { status: item.status } },
          status: asString(item.status) || "completed",
        }),
        ms,
        itemId
      )
      return
    }
    if (kind === "functioncalloutput") {
      const callId = itemId || `fn-output-${messages.length}`
      const loc = toolIndex.get(callId)
      const output = extractOutput(item.output)
      if (loc) {
        const part = messages[loc.m]?.parts[loc.p]
        if (part?.type === "tool") {
          messages[loc.m].parts[loc.p] = {
            ...part,
            result: isCodexToolError(item.output)
              ? {
                  ok: false,
                  errorText: typeof output === "string" ? output : JSON.stringify(output),
                }
              : { ok: true, output },
          }
          return
        }
      }
      pushTool(
        historyTool({
          name: asString(item.name) || "tool",
          toolCallId: callId,
          input: {},
          result: isCodexToolError(item.output)
            ? { ok: false, errorText: typeof output === "string" ? output : JSON.stringify(output) }
            : { ok: true, output },
          status: "completed",
        }),
        ms,
        itemId
      )
      return
    }
    if (kind === "hookprompt") {
      const fragments = Array.isArray(item.fragments) ? item.fragments : []
      const text = fragments
        .map((fragment) =>
          fragment && typeof fragment === "object"
            ? asString((fragment as Record<string, unknown>).text)
            : ""
        )
        .filter(Boolean)
        .join("\n")
      if (text) push({ role: "system", parts: [historyText(text)], createdAt: ms }, itemId)
      return
    }
    if (kind === "subagentactivity") {
      const activityKind = asString(item.kind).toLowerCase()
      const phase =
        activityKind.includes("end") ||
        activityKind.includes("complete") ||
        activityKind.includes("close")
          ? "ended"
          : "started"
      recordedEvents.push({
        eventId: `codex-event-${eventSequence}`,
        sequence: eventSequence++,
        at: recTimestamp,
        event: {
          kind: "subagent",
          phase,
          runtimeBinding: asString(item.agent_thread_id) || undefined,
        },
      })
      return
    }
    if (kind === "enteredreviewmode" || kind === "exitedreviewmode") {
      const hint =
        asString(item.user_facing_hint) ||
        (kind === "enteredreviewmode" ? "Entered review mode" : "Exited review mode")
      push({ role: "system", parts: [historyText(hint)], createdAt: ms }, itemId)
      return
    }
    recordedEvents.push({
      eventId: `codex-event-${eventSequence}`,
      sequence: eventSequence++,
      at: recTimestamp,
      event: {
        kind: "diagnostic",
        runtime: "codex",
        payload: {
          type: `item_completed.${asString(item.type) || "unknown"}`,
          summary: diagnostic(item),
        },
      },
    })
    losses.push({
      path: `event_msg.item_completed.${asString(item.type) || "unknown"}`,
      kind: "approximated",
      detail: "Unknown Codex TurnItem retained as a bounded redacted diagnostic.",
    })
  }

  const processLine = (line: string, lineIndex: number): void => {
    const trimmed = line.trim()
    if (!trimmed) return
    let rec: RolloutLine
    try {
      rec = JSON.parse(trimmed) as RolloutLine
    } catch {
      losses.push({
        path: `jsonl[${lineIndex}]`,
        kind: "dropped",
        detail: "Unparseable rollout record.",
      })
      return
    }
    const ms = tsToMs(rec.timestamp, updatedAt || Date.now())
    if (!createdAt) createdAt = ms
    updatedAt = Math.max(updatedAt, ms)
    const payload = rec.payload ?? {}

    if (rec.type === "session_meta") {
      readSessionMeta(payload, meta)
      model = asString(payload.model) || asString(payload.model_provider) || model
      if (
        meta.historyBaseEndOrdinal !== undefined &&
        meta.historyBaseEndOrdinal > 0 &&
        expectedOrdinal === undefined
      ) {
        expectedOrdinal = meta.historyBaseEndOrdinal
      }
      if (
        meta.historyBaseEndOrdinal !== undefined &&
        meta.historyBaseEndOrdinal > 0 &&
        !recordedHistoryBaseLoss
      ) {
        recordedHistoryBaseLoss = true
        losses.push({
          path: "session_meta.history_base",
          kind: "summarized",
          detail: `Paginated rollout inherits ordinals 0..${meta.historyBaseEndOrdinal} from ancestor ${meta.historyBaseRef ?? "rollout"}.`,
        })
      }
      return
    }

    const ordinal = nonNegativeInt(rec.ordinal)
    if (ordinal !== undefined) {
      if (expectedOrdinal !== undefined && ordinal < expectedOrdinal) {
        return
      }
      if (
        meta.subagentHistoryStartOrdinal !== undefined &&
        ordinal < meta.subagentHistoryStartOrdinal
      ) {
        expectedOrdinal = ordinal + 1
        return
      }
      if (expectedOrdinal !== undefined && ordinal > expectedOrdinal) {
        losses.push({
          path: `rollout.ordinal_gap[${expectedOrdinal}..${ordinal})`,
          kind: "dropped",
          detail: `Missing paginated rollout ordinal range ${expectedOrdinal}..${ordinal}.`,
        })
      }
      expectedOrdinal = ordinal + 1
    }

    if (rec.type === "turn_context") {
      const turnId = asString(payload.turn_id) || currentTurnId
      if (turnId !== currentTurnId) lastAssistantIndex = -1
      currentTurnId = turnId
      model = asString(payload.model) || model
      if (model) modelsByTurn.set(currentTurnId, model)
      return
    }
    if (rec.type === "token_usage_record") {
      const threadId = asString(payload.thread_id)
      if (threadId && meta.sessionId && threadId !== meta.sessionId) return
      const turnId = asString(payload.turn_id) || currentTurnId
      const responseId = asString(payload.response_id)
      if (!responseId || !payload.usage || typeof payload.usage !== "object") return
      const key = JSON.stringify([turnId, responseId])
      const previous = responseUsage.get(key)
      if (!previous || ms >= previous.ms) {
        responseUsage.set(key, {
          turnId,
          responseId,
          at: rec.timestamp,
          ms,
          usage: toUsage(payload.usage as CodexTokenUsage),
          model,
        })
      }
      return
    }
    if (rec.type === "event_msg") {
      const eventType = asString(payload.type)
      if (eventType === "item_started") return
      if (eventType === "item_completed") {
        const itemTurnId = asString(payload.turn_id)
        if (itemTurnId) currentTurnId = itemTurnId
        if (payload.item && typeof payload.item === "object") {
          handleCompletedTurnItem(payload.item as Record<string, unknown>, rec.timestamp, ms)
        }
        return
      }
      if (eventType === "token_count") {
        const info = (
          payload.info && typeof payload.info === "object" ? payload.info : payload
        ) as Record<string, unknown>
        const usage = codexTurnUsage(info, prevTotal)
        if (usage && lastAssistantIndex >= 0) {
          messages[lastAssistantIndex] = {
            ...messages[lastAssistantIndex],
            usage,
            ...(model ? { usageModel: model } : {}),
          }
        }
        recordedEvents.push({
          eventId: `codex-event-${eventSequence}`,
          sequence: eventSequence++,
          at: rec.timestamp,
          event: { kind: "usage", usage: diagnostic(info) as Record<string, unknown> },
        })
        return
      }
      if (eventType === "turn_started" || eventType === "task_started") {
        currentTurnId = asString(payload.turn_id) || currentTurnId
        lastAssistantIndex = -1
        lifecycle = { status: "running", startedAt: rec.timestamp, updatedAt: rec.timestamp }
        recordedEvents.push({
          eventId: `codex-event-${eventSequence}`,
          sequence: eventSequence++,
          turnId: asString(payload.turn_id) || undefined,
          at: rec.timestamp,
          event: { kind: "lifecycle", phase: "started" },
        })
        return
      }
      if (eventType === "turn_complete" || eventType === "task_complete") {
        const error = payload.error
        lifecycle = {
          status: error ? "failed" : "completed",
          startedAt: lifecycle?.startedAt,
          updatedAt: rec.timestamp,
          endedAt: rec.timestamp,
          ...(error ? { error: JSON.stringify(diagnostic(error)) } : {}),
        }
        recordedEvents.push({
          eventId: `codex-event-${eventSequence}`,
          sequence: eventSequence++,
          turnId: asString(payload.turn_id) || undefined,
          at: rec.timestamp,
          event: error
            ? { kind: "failure", code: "turn_complete", message: lifecycle.error ?? "Turn failed" }
            : { kind: "lifecycle", phase: "ended" },
        })
        return
      }
      if (eventType === "turn_aborted") {
        lifecycle = {
          status: "interrupted",
          startedAt: lifecycle?.startedAt,
          updatedAt: rec.timestamp,
          endedAt: rec.timestamp,
          error: eventText(payload) || "interrupted",
        }
        recordedEvents.push({
          eventId: `codex-event-${eventSequence}`,
          sequence: eventSequence++,
          turnId: asString(payload.turn_id) || undefined,
          at: rec.timestamp,
          event: { kind: "lifecycle", phase: "interrupted", detail: lifecycle.error },
        })
        return
      }
      if (eventType === "plan_update") {
        const entries = Array.isArray(payload.plan) ? payload.plan : []
        plans.splice(0, plans.length, {
          planId: asString(payload.plan_id) || `plan-${plans.length + 1}`,
          title: asString(payload.explanation) || undefined,
          status: entries.every(
            (entry) =>
              entry &&
              typeof entry === "object" &&
              asString((entry as Record<string, unknown>).status) === "completed"
          )
            ? "completed"
            : "active",
          steps: entries
            .map((entry) =>
              entry && typeof entry === "object"
                ? asString((entry as Record<string, unknown>).step)
                : ""
            )
            .filter(Boolean),
          updatedAt: rec.timestamp,
        })
        return
      }
      if (eventType === "goal_update") {
        const description =
          asString(payload.description) || asString(payload.goal) || asString(payload.objective)
        if (description) {
          const status = lifecycleStatus(payload.status)
          goals.splice(0, goals.length, {
            goalId: asString(payload.goal_id) || "goal-1",
            description,
            status:
              status === "completed"
                ? "completed"
                : status === "cancelled"
                  ? "cancelled"
                  : status === "failed"
                    ? "blocked"
                    : "active",
            updatedAt: rec.timestamp,
          })
        }
        return
      }
      if (eventType === "context_compacted") {
        history.push({
          historyId: `compaction-${history.length + 1}`,
          kind: "compaction",
          at: rec.timestamp,
        })
        recordedEvents.push({
          eventId: `codex-event-${eventSequence}`,
          sequence: eventSequence++,
          at: rec.timestamp,
          event: { kind: "compact", trigger: "auto" },
        })
        return
      }
      if (eventType === "thread_rolled_back") {
        history.push({
          historyId: `rollback-${history.length + 1}`,
          kind: "rollback",
          at: rec.timestamp,
          summary: `${numOf(payload.num_turns)} turn(s) removed`,
        })
        return
      }
      if (eventType === "thread_reverted") {
        const beforeTurnId = asString(payload.before_turn_id) || asString(payload.beforeTurnId)
        history.push({
          historyId: `revert-${history.length + 1}`,
          kind: "rollback",
          at: rec.timestamp,
          summary: beforeTurnId
            ? `Reverted history before turn ${beforeTurnId}`
            : "Thread history reverted",
        })
        return
      }
      if (eventType === "thread_settings_applied") {
        model = asString(payload.model) || model
        if (model) modelsByTurn.set(currentTurnId, model)
        return
      }
      if (eventType === "collab_agent_spawn_begin" || eventType === "collab_agent_spawn_end") {
        const taskId = asString(payload.call_id) || `collab-${tasks.length + 1}`
        const existing = tasks.findIndex((task) => task.taskId === taskId)
        const task: CanonicalSessionTask = {
          taskId,
          description: asString(payload.prompt) || undefined,
          status:
            eventType === "collab_agent_spawn_begin" ? "running" : lifecycleStatus(payload.status),
          toolCallId: taskId,
          childCanonicalSessionId: asString(payload.new_thread_id)
            ? `canon:${CODEX_SESSION_SOURCE_ID}:${importedSessionId(
                CODEX_SESSION_SOURCE_ID,
                asString(payload.new_thread_id)
              )}`
            : undefined,
          startedAt: existing >= 0 ? tasks[existing].startedAt : rec.timestamp,
          endedAt:
            eventType === "collab_agent_spawn_end" && lifecycleStatus(payload.status) !== "running"
              ? rec.timestamp
              : undefined,
        }
        if (existing >= 0) tasks[existing] = task
        else tasks.push(task)
        recordedEvents.push({
          eventId: `codex-event-${eventSequence}`,
          sequence: eventSequence++,
          at: rec.timestamp,
          event: {
            kind: "subagent",
            phase: eventType.endsWith("begin") ? "started" : "ended",
            runtimeBinding: asString(payload.new_thread_id) || undefined,
          },
        })
        return
      }
      if (eventType === "warning" || eventType === "error") {
        const text = eventText(payload)
        if (text) push({ role: "system", parts: [historyText(text)], createdAt: ms })
        recordedEvents.push({
          eventId: `codex-event-${eventSequence}`,
          sequence: eventSequence++,
          at: rec.timestamp,
          event:
            eventType === "warning"
              ? { kind: "warning", code: "codex", message: text }
              : { kind: "failure", code: "codex", message: text },
        })
        return
      }
      if (eventType) {
        recordedEvents.push({
          eventId: `codex-event-${eventSequence}`,
          sequence: eventSequence++,
          at: rec.timestamp,
          event: {
            kind: "diagnostic",
            runtime: "codex",
            payload: { type: eventType, summary: diagnostic(payload) },
          },
        })
        losses.push({
          path: `event_msg.${eventType}`,
          kind: "approximated",
          detail: "Unknown Codex event retained as a bounded redacted diagnostic.",
        })
      }
      return
    }
    // Context-compaction boundary: a system marker keeps the compacted
    // history visible in the imported transcript.
    if (rec.type === "compacted") {
      const note = messageText(payload) || asString(payload.message) || "Context compacted"
      push({ role: "system", parts: [historyText(note)], createdAt: ms })
      history.push({
        historyId: `compaction-${history.length + 1}`,
        kind: "compaction",
        at: rec.timestamp,
        summary: note,
      })
      return
    }
    // Codex 0.178+ records runtime world-state snapshots as top-level rollout
    // lines (command sessions / deferred tool state); internal runtime state,
    // not lost conversation content.
    if (rec.type === "world_state") {
      return
    }
    if (rec.type !== "response_item") {
      recordedEvents.push({
        eventId: `codex-event-${eventSequence}`,
        sequence: eventSequence++,
        at: rec.timestamp,
        event: {
          kind: "diagnostic",
          runtime: "codex",
          payload: { type: rec.type || "unknown", summary: diagnostic(payload) },
        },
      })
      losses.push({
        path: `rollout.${rec.type || "unknown"}`,
        kind: "approximated",
        detail: "Unknown Codex rollout item retained as a bounded redacted diagnostic.",
      })
      return
    }

    const itemType = asString(payload.type)
    if (itemType === "ghost_snapshot") {
      recordedEvents.push({
        eventId: `codex-event-${eventSequence}`,
        sequence: eventSequence++,
        at: rec.timestamp,
        event: {
          kind: "diagnostic",
          runtime: "codex",
          payload: { type: itemType, summary: diagnostic(payload) },
        },
      })
      losses.push({
        path: "response_item.ghost_snapshot",
        kind: "approximated",
        detail: "Ghost snapshot retained as a bounded redacted diagnostic.",
      })
      return
    }

    if (itemType === "agent_message") {
      const text = messageText(payload)
      if (!text) return
      const author = asString(payload.author) || meta.sessionId || "agent"
      const recipient = asString(payload.recipient) || undefined
      interAgentMessages.push({
        messageId: asString(payload.id) || `agent-message-${interAgentMessages.length + 1}`,
        fromSessionId: author,
        toSessionId: recipient,
        text,
        at: rec.timestamp,
      })
      push({
        role: "system",
        parts: [historyText(text)],
        createdAt: ms,
        annotations: { codexAgentMessage: { author, recipient } },
      })
      return
    }

    if (itemType === "message") {
      const nativeRole = asString(payload.role) || "user"
      const role = nativeRole === "assistant" || nativeRole === "user" ? nativeRole : "system"
      const phase = asString(payload.phase) || asString(payload.channel)
      const text = messageText(payload)
      const contentParts = messageParts(payload)
      if (contentParts.length === 0) return
      if (role === "user" && !firstUserText) firstUserText = text
      const commentary =
        role === "assistant" && phase === "commentary"
          ? ({
              type: "commentary",
              text,
              ...(asString(payload.id) ? { messageId: asString(payload.id) } : {}),
              source: "codex",
            } satisfies HistoryPart)
          : undefined
      const annotation = {
        ...(role === "system" ? { role: nativeRole } : {}),
        ...(role === "assistant" && phase ? { phase } : {}),
      }
      push(
        {
          role,
          parts: commentary ? [commentary] : contentParts,
          createdAt: ms,
          ...(Object.keys(annotation).length ? { annotations: { codexMessage: annotation } } : {}),
        },
        asString(payload.id) || undefined
      )
      return
    }

    if (itemType === "reasoning") {
      const text = reasoningText(payload)
      if (!text) return
      push(
        { role: "assistant", parts: [historyReasoning(text)], createdAt: ms },
        asString(payload.id) || undefined
      )
      return
    }

    if (itemType === "local_shell_call") {
      const callId = asString(payload.call_id) || asString(payload.id) || `shell-${messages.length}`
      const index = pushTool(
        historyTool({
          name: "local_shell",
          toolCallId: callId,
          input:
            payload.action && typeof payload.action === "object"
              ? (payload.action as Record<string, unknown>)
              : { action: payload.action },
          status: asString(payload.status) || "running",
        }),
        ms
      )
      toolIndex.set(callId, { m: index, p: 0 })
      return
    }

    if (itemType === "web_search_call") {
      const callId = asString(payload.id) || `web-${messages.length}`
      pushTool(
        historyTool({
          name: "web_search",
          toolCallId: callId,
          input:
            payload.action && typeof payload.action === "object"
              ? (payload.action as Record<string, unknown>)
              : {},
          ...(asString(payload.status) === "completed"
            ? { result: { ok: true as const, output: { status: "completed" } } }
            : {}),
          status: asString(payload.status) || "running",
        }),
        ms
      )
      return
    }

    if (itemType === "additional_tools") {
      // GPT-6.3 Astra code-mode/namespace tool declarations; runtime schema
      // envelope rather than conversational output.
      return
    }

    if (itemType === "image_generation_call") {
      const callId = asString(payload.id) || `image-${messages.length}`
      const result = asString(payload.result)
      const savedPath = asString(payload.saved_path) || asString(payload.savedPath)
      const fileId = asString(payload.file_id) || asString(payload.fileId)
      const status = asString(payload.status) || "completed"
      const output = {
        ...(result ? { base64: result } : {}),
        ...(savedPath ? { saved_path: savedPath } : {}),
        ...(fileId ? { file_id: fileId } : {}),
        status,
      }
      pushTool(
        historyTool({
          name: "image_generation",
          toolCallId: callId,
          input: {
            revisedPrompt:
              asString(payload.revised_prompt) || asString(payload.revisedPrompt) || undefined,
          },
          ...(result || savedPath || fileId
            ? {
                result:
                  status === "failed"
                    ? { ok: false as const, errorText: stringifyToolResult(output) }
                    : { ok: true as const, output },
              }
            : {}),
          status,
        }),
        ms
      )
      return
    }

    if (itemType === "tool_search_call") {
      const callId =
        asString(payload.call_id) || asString(payload.id) || `tool-search-${messages.length}`
      const index = pushTool(
        historyTool({
          name: "tool_search",
          toolCallId: callId,
          input:
            payload.arguments && typeof payload.arguments === "object"
              ? (payload.arguments as Record<string, unknown>)
              : { arguments: payload.arguments },
          status: asString(payload.status) || "running",
        }),
        ms
      )
      toolIndex.set(callId, { m: index, p: 0 })
      return
    }

    if (itemType === "tool_search_output") {
      const callId = asString(payload.call_id) || asString(payload.id)
      const loc = callId ? toolIndex.get(callId) : undefined
      const part = loc ? messages[loc.m]?.parts[loc.p] : undefined
      if (loc && part?.type === "tool") {
        const failed = asString(payload.status) === "failed"
        messages[loc.m].parts[loc.p] = {
          ...part,
          result: failed
            ? { ok: false, errorText: JSON.stringify(payload.tools ?? []) }
            : { ok: true, output: payload.tools ?? [] },
          status: asString(payload.status),
        }
      }
      return
    }

    if (itemType === "function_call" || itemType === "custom_tool_call") {
      const callId = asString(payload.call_id) || asString(payload.id) || `call-${messages.length}`
      const name = asString(payload.name) || "tool"
      const input = parseMaybeJson(payload.arguments ?? payload.input)
      const index = pushTool(historyTool({ name, toolCallId: callId, input }), ms)
      toolIndex.set(callId, { m: index, p: 0 })
      return
    }

    if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
      const callId = asString(payload.call_id) || asString(payload.id)
      const loc = callId ? toolIndex.get(callId) : undefined
      if (!loc) return
      const part = messages[loc.m]?.parts[loc.p]
      if (part?.type !== "tool") return
      const output = extractOutput(payload.output)
      messages[loc.m].parts[loc.p] = {
        ...part,
        result: isCodexToolError(payload.output)
          ? { ok: false, errorText: typeof output === "string" ? output : JSON.stringify(output) }
          : { ok: true, output },
      }
      return
    }

    recordedEvents.push({
      eventId: `codex-event-${eventSequence}`,
      sequence: eventSequence++,
      at: rec.timestamp,
      event: {
        kind: "diagnostic",
        runtime: "codex",
        payload: { type: itemType || "unknown", summary: diagnostic(payload) },
      },
    })
    losses.push({
      path: `response_item.${itemType || "unknown"}`,
      kind: "approximated",
      detail: "Unknown Codex response item retained as a bounded redacted diagnostic.",
    })
  }

  return {
    processLine,
    finish(): ParsedHistorySession {
      // Canonical receipts supersede token_count fallback for their own turn. A
      // response may be corrected or repeated; only its latest receipt contributes.
      const canonicalTurns = new Map<string, HistoryUsage>()
      const turnModels = new Map<string, string | undefined>()
      for (const receipt of responseUsage.values()) {
        const sum = canonicalTurns.get(receipt.turnId) ?? {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
        }
        sum.inputTokens += receipt.usage.inputTokens
        sum.outputTokens += receipt.usage.outputTokens
        sum.cacheReadInputTokens =
          (sum.cacheReadInputTokens ?? 0) + (receipt.usage.cacheReadInputTokens ?? 0)
        if (receipt.usage.reasoningTokens)
          sum.reasoningTokens = (sum.reasoningTokens ?? 0) + receipt.usage.reasoningTokens
        canonicalTurns.set(receipt.turnId, sum)
        turnModels.set(receipt.turnId, receipt.model)
        recordedEvents.push({
          eventId: `codex-event-${eventSequence}`,
          sequence: eventSequence++,
          turnId: receipt.turnId || undefined,
          at: receipt.at,
          event: { kind: "usage", usage: { ...receipt.usage, responseId: receipt.responseId } },
        })
      }
      for (const [turnId, usage] of canonicalTurns) {
        const indices = assistantTurns.get(turnId) ?? []
        for (const index of indices) {
          delete messages[index].usage
          delete messages[index].usageModel
        }
        const index = indices.at(-1)
        if (index !== undefined) {
          messages[index].usage = usage
          messages[index].usageModel = modelsByTurn.get(turnId) ?? turnModels.get(turnId)
        }
      }

      const now = Date.now()
      return {
        sourceId: CODEX_SESSION_SOURCE_ID,
        originalSessionId: meta.sessionId || locator,
        cwd: meta.cwd,
        model,
        title: deriveTitle(firstUserText, FALLBACK_TITLE),
        messages,
        createdAt: createdAt || now,
        updatedAt: updatedAt || now,
        sourceVersion: meta.sourceVersion,
        relationKind: meta.relationKind,
        parentNativeSessionId: meta.parentNativeSessionId,
        lifecycle,
        goals,
        plans,
        tasks,
        history,
        interAgentMessages,
        recordedEvents,
        losses,
      }
    },
  }
}

/**
 * Parse one rollout file synchronously. `locator` names the file; it stands in
 * for the session id when the rollout records none.
 */
export function parseCodexRollout(
  content: string,
  locator: string,
  host: HistoryReaderHost
): ParsedHistorySession {
  const reducer = createCodexRolloutReducer(locator, host)
  let lineIndex = 0
  let start = 0
  while (start <= content.length) {
    const end = content.indexOf("\n", start)
    const slice = end === -1 ? content.slice(start) : content.slice(start, end)
    reducer.processLine(slice, lineIndex++)
    if (end === -1) break
    start = end + 1
  }
  return reducer.finish()
}

const ASYNC_PARSE_YIELD_LINES = 512

/**
 * Async chunked rollout parser that yields via `yieldBudget` every 512 lines,
 * preventing main-thread stalls on huge multi-megabyte rollouts.
 */
export async function parseCodexRolloutAsync(
  content: string,
  locator: string,
  host: HistoryReaderHost,
  yieldBudget: () => Promise<void>
): Promise<ParsedHistorySession> {
  const reducer = createCodexRolloutReducer(locator, host)
  let lineIndex = 0
  let start = 0
  while (start <= content.length) {
    const end = content.indexOf("\n", start)
    const slice = end === -1 ? content.slice(start) : content.slice(start, end)
    reducer.processLine(slice, lineIndex++)
    if (lineIndex % ASYNC_PARSE_YIELD_LINES === 0) {
      await yieldBudget()
    }
    if (end === -1) break
    start = end + 1
  }
  return reducer.finish()
}

/** First valid `timestamp` on a head/tail line; rollouts append in order. */
function edgeTimestamp(lines: string[], fromEnd: boolean): number {
  for (let i = 0; i < lines.length; i++) {
    const rec = parseRolloutLine(lines[fromEnd ? lines.length - 1 - i : i])
    if (!rec?.timestamp) continue
    const ms = Date.parse(rec.timestamp)
    if (!Number.isNaN(ms)) return ms
  }
  return 0
}

/**
 * Cheap single-pass summary of a rollout: title, count, timestamps and cwd
 * without building any transcript. `messageCount` counts the response items
 * that would each emit a turn (message / reasoning / tool call / compaction
 * marker), close enough to the full parse for a picker row.
 *
 * Two-tier scan: `"type":"…"` substring markers count and collect the handful
 * of lines the summary actually reads, so only ~5 records per file are
 * JSON-parsed instead of every line. On a multi-GB corpus that is the
 * difference between a scan dominated by JSON.parse and one dominated by
 * substring search. Files the markers cannot see (spaced or non-rollout JSON)
 * fall back to the per-line parse, so nothing is silently mis-summarised.
 */
export function summarizeCodexRollout(
  content: string,
  locator: string
): HistorySessionSummary | null {
  const lines = content.split("\n")
  // Paginated rollouts (`item_completed`) and subagents with an inherited
  // prefix need ordinal-aware filtering; fall straight to the exact pass.
  if (
    content.includes("subagent_history_start_ordinal") ||
    content.includes('"type":"item_completed"') ||
    content.includes('"type": "item_completed"')
  ) {
    return summarizeCodexRolloutSlow(lines, locator)
  }
  // A marker absent from the whole file can never match a line, so its
  // per-line scan is skipped entirely.
  const hasMeta = content.includes('"type":"session_meta"')
  const hasCompacted = content.includes('"type":"compacted"')
  const metaLines: string[] = []
  const messageLines: string[] = []
  const head: string[] = []
  const tail: string[] = []
  let count = 0
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (head.length < 4) head.push(line)
    tail.push(line)
    if (tail.length > 4) tail.shift()
    // A `compacted` record embeds whole message objects inside
    // `replacement_history`, so it must win over the response_item checks.
    if (hasMeta && line.includes('"type":"session_meta"')) {
      metaLines.push(line)
      continue
    }
    if (hasCompacted && line.includes('"type":"compacted"')) {
      count += 1
      continue
    }
    if (!line.includes('"type":"response_item"')) continue
    if (line.includes('"type":"message"')) {
      count += 1
      messageLines.push(line)
    } else if (
      line.includes('"type":"reasoning"') ||
      line.includes('"type":"function_call"') ||
      line.includes('"type":"custom_tool_call"')
    ) {
      count += 1
    }
  }
  if (count === 0) return summarizeCodexRolloutSlow(lines, locator)

  const meta: CodexSessionMetaState = { sessionId: "" }
  for (const line of metaLines) readSessionMeta(parseRolloutLine(line)?.payload ?? {}, meta)
  let firstUserText = ""
  for (const line of messageLines) {
    const payload = parseRolloutLine(line)?.payload ?? {}
    if (asString(payload.role) !== "user") continue
    const text = messageText(payload)
    if (text) {
      firstUserText = text
      break
    }
  }
  const createdAt = edgeTimestamp(head, false)
  const updatedAt = edgeTimestamp(tail, true)
  return summaryOf(meta, locator, firstUserText, count, updatedAt || createdAt || Date.now())
}

const SUMMARY_TURN_ITEM_KINDS = new Set([
  "usermessage",
  "agentmessage",
  "reasoning",
  "commandexecution",
  "mcptoolcall",
  "dynamictoolcall",
  "filechange",
  "websearch",
  "imagegeneration",
  "imageview",
  "sleep",
  "plan",
  "contextcompaction",
  "collabagenttoolcall",
  "hookprompt",
])

/**
 * Per-line JSON.parse fallback for files the marker scan reads as empty or
 * paginated files with `item_completed` / ordinal-filtered subagent prefixes.
 */
function summarizeCodexRolloutSlow(lines: string[], locator: string): HistorySessionSummary | null {
  const meta: CodexSessionMetaState = { sessionId: "" }
  let firstUserText = ""
  let createdAt = 0
  let updatedAt = 0
  let count = 0
  let expectedOrdinal: number | undefined
  for (const line of lines) {
    const rec = parseRolloutLine(line.trim())
    if (!rec) continue
    if (rec.timestamp) {
      const ms = Date.parse(rec.timestamp)
      if (!Number.isNaN(ms)) {
        if (!createdAt) createdAt = ms
        if (ms > updatedAt) updatedAt = ms
      }
    }
    const payload = rec.payload ?? {}
    if (rec.type === "session_meta") {
      readSessionMeta(payload, meta)
      if (
        meta.historyBaseEndOrdinal !== undefined &&
        meta.historyBaseEndOrdinal > 0 &&
        expectedOrdinal === undefined
      ) {
        expectedOrdinal = meta.historyBaseEndOrdinal
      }
      continue
    }
    const ordinal = nonNegativeInt(rec.ordinal)
    if (ordinal !== undefined) {
      if (expectedOrdinal !== undefined && ordinal < expectedOrdinal) continue
      if (
        meta.subagentHistoryStartOrdinal !== undefined &&
        ordinal < meta.subagentHistoryStartOrdinal
      ) {
        expectedOrdinal = ordinal + 1
        continue
      }
      expectedOrdinal = ordinal + 1
    }
    if (rec.type === "compacted") {
      count += 1
      continue
    }
    if (rec.type === "event_msg" && asString(payload.type) === "item_completed") {
      const item =
        payload.item && typeof payload.item === "object"
          ? (payload.item as Record<string, unknown>)
          : undefined
      if (!item) continue
      const kind = normalizeTurnItemKind(item.type)
      if (!SUMMARY_TURN_ITEM_KINDS.has(kind)) continue
      if (kind === "usermessage") {
        const { text, parts } = turnItemUserParts(item.content)
        if (parts.length === 0) continue
        count += 1
        if (!firstUserText && text) firstUserText = text
      } else if (kind === "agentmessage") {
        const { parts } = turnItemAgentParts(item)
        if (parts.length === 0) continue
        count += 1
      } else if (kind === "reasoning") {
        if (!reasoningText(item)) continue
        count += 1
      } else {
        count += 1
      }
      continue
    }
    if (rec.type !== "response_item") continue
    const itemType = asString(payload.type)
    if (itemType === "message") {
      const text = messageText(payload)
      if (!text) continue
      count += 1
      if (asString(payload.role) === "user" && !firstUserText) firstUserText = text
    } else if (
      itemType === "reasoning" ||
      itemType === "function_call" ||
      itemType === "custom_tool_call"
    ) {
      count += 1
    }
  }
  if (count === 0) return null
  return summaryOf(meta, locator, firstUserText, count, updatedAt || createdAt || Date.now())
}

function summaryOf(
  meta: CodexSessionMetaState,
  locator: string,
  firstUserText: string,
  messageCount: number,
  updatedAt: number
): HistorySessionSummary {
  return {
    sourceId: CODEX_SESSION_SOURCE_ID,
    originalSessionId: meta.sessionId || locator,
    title: deriveTitle(firstUserText, FALLBACK_TITLE),
    messageCount,
    updatedAt,
    cwd: meta.cwd,
    sourceVersion: meta.sourceVersion || CODEX_HISTORY_FORMAT.verifiedVersion,
    relationKind: meta.relationKind,
    ...(meta.parentNativeSessionId ? { parentNativeSessionId: meta.parentNativeSessionId } : {}),
  }
}

/** True for a file name the rollout format uses (plain JSONL or zstd-compressed). */
export function isCodexRolloutFileName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith(".jsonl") || lower.endsWith(".jsonl.zst")
}

/**
 * Drop `.jsonl.zst` siblings when an uncompressed `.jsonl` file with the same
 * stem is present (matching upstream `RolloutFile::from_path` precedence, A19).
 */
export function dedupeCodexRolloutPaths(paths: readonly string[]): string[] {
  const plain = new Set(
    paths.filter((p) => p.toLowerCase().endsWith(".jsonl")).map((p) => p.toLowerCase())
  )
  return paths.filter((p) => {
    const lower = p.toLowerCase()
    if (!lower.endsWith(".jsonl.zst")) return true
    return !plain.has(lower.slice(0, -4))
  })
}

/** How likely a batch of picked files is a set of Codex rollouts. */
export function detectCodexRollouts(files: readonly HistoryPickedFile[]): HistoryDetectVerdict {
  if (files.length === 0) return "no"
  const hinted = files.filter((f) => {
    const p = f.path.replace(/\\/g, "/")
    return (
      p.includes(".codex/sessions") ||
      p.includes(".codex/archived_sessions") ||
      /rollout-.*\.jsonl(\.zst)?$/i.test(f.name)
    )
  })
  if (hinted.length > 0) return hinted.length === files.length ? "match" : "maybe"
  const looksCodex = files.some((f) => {
    const first = f.content.split("\n").find((l) => l.trim())
    if (!first) return false
    try {
      const rec = JSON.parse(first) as RolloutLine
      return rec.type === "session_meta" || (!!rec.type && !!rec.payload)
    } catch {
      return false
    }
  })
  return looksCodex ? "maybe" : "no"
}
