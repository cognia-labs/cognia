/**
 * Bridge between Claude SDK `tool_use` / `tool_result` content blocks and
 * agent-trace `execute_tool` child spans.
 *
 * Lifecycle:
 *   - `assistant` event arrives with `tool_use` blocks → for each block we
 *     `startSpan({ operationName: 'execute_tool', parentSpanId, toolName, ... })`
 *     and stash `(toolUseId → spanId)` in a per-session map.
 *   - `user` event arrives with `tool_result` blocks → for each block we
 *     look up the cached spanId, call `endSpan` with the error status (the
 *     SDK sets `is_error: true` for failed tool calls).
 *
 * Why a separate file: keeps `hooks/chat/use-agent-chat.ts` change small
 * and lets us unit-test the block extraction without spinning up the chat
 * hook's full mock surface.
 */

import {
  annotateSpan,
  endSpan,
  isAgentTraceSpanActive,
  reapStaleSpans,
  recordEvent,
  startSpan,
} from "./emitter"

export const TOOL_SPAN_SYSTEM_EVENTS = {
  TOOL_CALL_STARTED: "system:tool:started",
  TOOL_CALL_COMPLETED: "system:tool:completed",
} as const

export type ToolSpanEventPublisher = (eventType: string, payload: unknown) => void

let toolSpanEventPublisher: ToolSpanEventPublisher | null = null

export function setToolSpanEventPublisher(publisher: ToolSpanEventPublisher | null): void {
  toolSpanEventPublisher = publisher
}

/** Subset of the SDK message shape the bridge needs. We don't import
 * `@anthropic-ai/claude-agent-sdk` types here to keep the module light. */
export interface SdkMessageLike {
  type: string
  message?: {
    content?: unknown
  }
  /**
   * Set by the SDK on frames produced INSIDE a subagent, naming the `Task`
   * tool call that spawned it. It is the only signal that separates a
   * subagent's tool calls from the parent turn's own, and dropping it is what
   * flattened every trace: a subagent's ten tool calls appeared as siblings of
   * the `Task` call rather than beneath it.
   */
  parent_tool_use_id?: string | null
  /** A `system` frame's subtype; `code_run_call` carries a nested call. */
  subtype?: string
  /** The nested call of a `code_run_call` frame. */
  call?: unknown
}

/** A `run_code` program's nested call, as the sidecar's trace frame names it. */
interface CodeRunCallLike {
  id: string
  tool: string
  state: "running" | "succeeded" | "failed"
  failure?: string
}

/** The nested call a `system/code_run_call` frame carries, or null. */
function codeRunCallOf(event: SdkMessageLike): CodeRunCallLike | null {
  if (event.type !== "system" || event.subtype !== "code_run_call") return null
  const call = event.call as Partial<CodeRunCallLike> | null | undefined
  if (!call || typeof call.id !== "string" || typeof call.tool !== "string") return null
  if (call.state !== "running" && call.state !== "succeeded" && call.state !== "failed") return null
  return {
    id: call.id,
    tool: call.tool,
    state: call.state,
    ...(typeof call.failure === "string" ? { failure: call.failure } : {}),
  }
}

interface PendingToolSpan {
  spanId: string
  traceId: string
  /** True while the tool block is still streaming or only had a placeholder `{}` input. */
  awaitingFinalArgs?: boolean
}

/**
 * Span id of every tool call seen for a session's turn, kept past `endSpan` so
 * a subagent frame arriving after its `Task` tool closed can still name its
 * parent, and so a snapshot that replays an already-finished `tool_use` (the
 * standalone mapper re-sends every completed call in each assistant snapshot)
 * cannot open a second span for the same execution. Bounded per session and
 * dropped wholesale by `clearToolSpansForSession`.
 */
const toolSpanIdsBySession = new Map<string, Map<string, string>>()

/** Cap on remembered parents per session — a long turn must not grow unbounded. */
const MAX_REMEMBERED_TOOL_SPANS = 500

/** Map of `tool_use_id` → pending span metadata, keyed by sessionId so
 * concurrent sessions don't collide. Cleared on session end via
 * `clearToolSpans`. */
const pendingToolSpans = new Map<string, Map<string, PendingToolSpan>>()

/**
 * Ephemeral in-memory equivalence groups per session: maps canonical
 * `(toolName, input)` to a monotonic 1-based integer group id so identical
 * tool calls within one trace compare equal without storing raw input or any
 * cryptographic hash that could be dictionary-attacked (audit A13). Cleared
 * when the turn ends.
 */
const toolArgGroupsBySession = new Map<string, Map<string, number>>()

/** How a tool call's permission ask ended, as its span records it. */
export type ToolPermissionDecision =
  /** Allowed — by the person, a rule, auto-mode or a plugin. */
  | "allow"
  /** Denied — by the person, a rule, auto-mode, a plugin or the system. */
  | "deny"
  /** Nobody answered in time; the unanswered-ask backstop denied the call. */
  | "timeout"
  /** The ask ended unanswered: its waiter died, or the turn ended around it. */
  | "interrupted"

/** Every value `permission.resolved`'s `decision` takes — a closed vocabulary. */
export const TOOL_PERMISSION_DECISIONS: readonly ToolPermissionDecision[] = [
  "allow",
  "deny",
  "timeout",
  "interrupted",
]

/** Span event names of a tool call's permission wait (audit F07). */
export const TOOL_PERMISSION_SPAN_EVENTS = {
  REQUESTED: "permission.requested",
  RESOLVED: "permission.resolved",
} as const

interface PermissionResolution {
  decision: ToolPermissionDecision
  at: number
}

/** One permission ask of a tool call, until both of its span events are written. */
interface PermissionAsk {
  toolUseId: string
  requestedAt: number
  requestedRecorded: boolean
  /**
   * The answer this renderer gave, stamped when it was given, while the reply
   * is still on its way to the runtime. A later answer replaces it (the first
   * dispatch failed and the person answered again).
   */
  answer?: PermissionResolution
  /** The answer the span records; set once. */
  resolution?: PermissionResolution
  resolvedRecorded: boolean
}

/**
 * Permission asks per session, keyed by request id. An ask can reach the
 * renderer before the assistant frame that opens its tool span (the stream is
 * coalesced; the ask is not), so it waits here until the span opens. Bounded:
 * a session's turn keeps at most `MAX_PERMISSION_ASKS`, and at most
 * `MAX_PERMISSION_SESSIONS` sessions are tracked (a team sub-session the chat
 * bridge never opens spans for must not grow the map forever).
 */
const permissionAsksBySession = new Map<string, Map<string, PermissionAsk>>()
const MAX_PERMISSION_ASKS = 200
const MAX_PERMISSION_SESSIONS = 64

/** Why a tool span was closed without its result (`finishReasons`). */
export type UnfinishedToolReason =
  /** The turn ended cleanly with this call still unanswered. */
  | "turn_ended"
  /** The turn failed. */
  | "turn_failed"
  /** The user stopped the turn (`TURN_INTERRUPTED_REASON`). */
  | "interrupted"
  /** The process running the turn exited. */
  | "sidecar_exited"

/**
 * Inspect one SDK event for tool blocks and emit / finalise the matching
 * `execute_tool` child spans. Returns the number of spans opened or closed
 * so the caller can short-circuit logging when nothing happened.
 */
export function handleSdkEventForToolSpans(args: {
  sessionId: string
  traceId: string
  parentSpanId: string
  event: SdkMessageLike
}): number {
  if (!args.sessionId || !args.parentSpanId || !args.event) return 0

  // A frame from inside a subagent nests under the `Task` tool call that
  // spawned it, and a `run_code` program's nested call under that `run_code`
  // call; anything else hangs off the turn root.
  const parentSpanId = resolveParentSpanId(
    args.sessionId,
    args.event.parent_tool_use_id,
    args.parentSpanId
  )

  const nested = codeRunCallOf(args.event)
  if (nested) return handleCodeRunCall(args.sessionId, args.traceId, parentSpanId, nested)

  const content = extractContentArray(args.event)
  if (!content) return 0

  let mutated = 0
  if (args.event.type === "assistant") {
    if (content.some(isToolUseBlock)) {
      reapStaleToolSpans()
    }
    for (const block of content) {
      if (!isToolUseBlock(block)) continue
      const spanId = openToolSpan({
        sessionId: args.sessionId,
        traceId: args.traceId,
        parentSpanId,
        toolUseId: block.id,
        toolName: block.name,
        input: block.input,
        streaming: block.state === "input-streaming",
      })
      if (spanId) mutated += 1
    }
  } else if (args.event.type === "user") {
    for (const block of content) {
      if (!isToolResultBlock(block)) continue
      const closed = closeToolSpan({
        sessionId: args.sessionId,
        toolUseId: block.tool_use_id,
        isError: block.is_error === true,
        resultPreview: flattenToolResultPreview(block.content),
      })
      if (closed) mutated += 1
    }
  }
  return mutated
}

/**
 * One nested call of a `run_code` program: `running` opens its span, the end
 * closes it. A call refused before it ran reports only its end, so it opens
 * and closes at once. Only the tool and the failure kind are recorded; the
 * trace frame never carries the call's input or output.
 */
function handleCodeRunCall(
  sessionId: string,
  traceId: string,
  parentSpanId: string,
  call: CodeRunCallLike
): number {
  let mutated = 0
  if (openToolSpan({ sessionId, traceId, parentSpanId, toolUseId: call.id, toolName: call.tool })) {
    mutated += 1
  }
  if (call.state === "running") return mutated
  const closed = closeToolSpan({
    sessionId,
    toolUseId: call.id,
    isError: call.state === "failed",
    resultPreview: call.state === "failed" ? call.failure : undefined,
  })
  return closed ? mutated + 1 : mutated
}

/**
 * Close every tool span still open for a session's turn and forget the turn's
 * tool calls. Called when the turn ends: a call whose result never came back
 * ends now as `incomplete`, with `reason` (how the turn ended) as its finish
 * reason, instead of staying `pending` until the reaper finds it half an hour
 * later. Idempotent; safe to call when nothing is open.
 */
export function clearToolSpansForSession(
  sessionId: string,
  reason: UnfinishedToolReason = "turn_ended"
): void {
  const sessionMap = pendingToolSpans.get(sessionId)
  const asks = permissionAsksBySession.get(sessionId)
  pendingToolSpans.delete(sessionId)
  toolSpanIdsBySession.delete(sessionId)
  toolArgGroupsBySession.delete(sessionId)
  // Nothing outlives the turn: a `permission_interrupted` that arrives after
  // this finds no ask and leaves no state behind.
  permissionAsksBySession.delete(sessionId)
  if (!sessionMap) return
  const endedAt = Date.now()
  for (const [toolUseId, pending] of sessionMap) {
    // An ask still open when its turn ended was cut off: it closes with the
    // answer already given, or as `interrupted` when none was.
    settlePermissionAsks(asks, toolUseId, pending.spanId, endedAt)
    endSpan(pending.spanId, { status: "incomplete", finishReasons: [reason] })
  }
}

/**
 * Span id previously opened for `toolUseId`, or `undefined` when this session
 * never saw that tool call.
 *
 * Exported so emitters that run INSIDE a tool call — an MCP round-trip, a
 * plugin's WASM invocation, a nested provider request — can name the tool span
 * as their parent instead of flattening onto the turn root.
 */
export function toolSpanIdFor(sessionId: string, toolUseId: string): string | undefined {
  return toolSpanIdsBySession.get(sessionId)?.get(toolUseId)
}

/**
 * Effective parent for a frame: the `Task` tool's span when the SDK marked the
 * frame as a subagent's, otherwise the caller-supplied turn root. An unknown
 * `parent_tool_use_id` (a resumed session whose opening frame we never saw)
 * falls back to the root rather than orphaning the span off the trace.
 */
function resolveParentSpanId(
  sessionId: string,
  parentToolUseId: string | null | undefined,
  fallback: string
): string {
  if (typeof parentToolUseId !== "string" || parentToolUseId.length === 0) return fallback
  return toolSpanIdFor(sessionId, parentToolUseId) ?? fallback
}

/** Remember a tool call's span id for later parent lookups, bounded per session. */
function rememberToolSpanId(sessionId: string, toolUseId: string, spanId: string): void {
  let known = toolSpanIdsBySession.get(sessionId)
  if (!known) {
    known = new Map<string, string>()
    toolSpanIdsBySession.set(sessionId, known)
  }
  known.set(toolUseId, spanId)
  // Insertion-ordered: evicting the oldest keys drops the tool calls least
  // likely to still be parenting live work.
  while (known.size > MAX_REMEMBERED_TOOL_SPANS) {
    const oldest = known.keys().next()
    if (oldest.done) break
    known.delete(oldest.value)
  }
}

/**
 * A tool call reached its permission gate (audit F07): its span gets a
 * `permission.requested` event at `at`, now when the span is open, otherwise
 * as soon as it opens. A replayed request is ignored. Ids and instants only.
 */
export function noteToolPermissionRequested(args: {
  sessionId: string
  requestId: string
  toolUseId: string
  at?: number
}): void {
  if (!args.sessionId || !args.requestId || !args.toolUseId) return
  let asks = permissionAsksBySession.get(args.sessionId)
  if (!asks) {
    asks = new Map<string, PermissionAsk>()
    permissionAsksBySession.set(args.sessionId, asks)
    evictOldest(permissionAsksBySession, MAX_PERMISSION_SESSIONS)
  }
  if (asks.has(args.requestId)) return
  const ask: PermissionAsk = {
    toolUseId: args.toolUseId,
    requestedAt: args.at ?? Date.now(),
    requestedRecorded: false,
    resolvedRecorded: false,
  }
  asks.set(args.requestId, ask)
  evictOldest(asks, MAX_PERMISSION_ASKS)
  writeIfSpanOpen(args.sessionId, ask)
}

/**
 * This renderer answered the ask `requestId` — the person's click, a rule's or
 * auto-mode's answer, the unanswered-ask backstop — stamped now, BEFORE the
 * reply goes to the runtime. A denied call's error result can come back and
 * close the span before the round trip returns; the answer noted here is
 * written then, so it is never lost. Until the runtime has taken the answer
 * (`noteToolPermissionResolved`, the tool's result, or the turn's end) a
 * later answer replaces it, so a dispatch that failed and was answered again
 * records the answer that landed.
 */
export function noteToolPermissionAnswered(args: {
  sessionId: string
  requestId: string
  decision: Exclude<ToolPermissionDecision, "interrupted">
  at?: number
}): PermissionAnswerToken | null {
  const ask = permissionAsksBySession.get(args.sessionId)?.get(args.requestId)
  if (!ask || ask.resolution) return null
  const answer = { decision: args.decision, at: Math.max(ask.requestedAt, args.at ?? Date.now()) }
  ask.answer = answer
  return answer
}

/** Names one noted answer, so only its own failed dispatch can withdraw it. */
export type PermissionAnswerToken = object

/**
 * The dispatch of a noted answer failed: the runtime never took it, so the
 * span must not record it. Withdraws only that answer — one noted since (a
 * retry, the backstop) stays — and nothing once the ask is resolved.
 */
export function withdrawToolPermissionAnswer(
  args: { sessionId: string; requestId: string },
  token: PermissionAnswerToken
): void {
  const ask = permissionAsksBySession.get(args.sessionId)?.get(args.requestId)
  if (!ask || ask.resolution || ask.answer !== token) return
  ask.answer = undefined
}

/**
 * The runtime took an answer to the ask `requestId` (the canonical
 * `permission-resolved` record), or its waiter died (`interrupted`). The span
 * gets one `permission.resolved` event with the decision code and how long
 * the call waited: the answer this renderer noted, at the instant it was
 * given, when it agrees with `decision` (a `timeout` is a `deny`); otherwise
 * `decision` now. The first resolution wins; an ask this bridge never saw
 * requested, or one its turn already settled, is ignored.
 */
export function noteToolPermissionResolved(args: {
  sessionId: string
  requestId: string
  decision: ToolPermissionDecision
  at?: number
}): void {
  const ask = permissionAsksBySession.get(args.sessionId)?.get(args.requestId)
  if (!ask || ask.resolution) return
  ask.resolution =
    ask.answer && answerAgrees(ask.answer.decision, args.decision)
      ? ask.answer
      : { decision: args.decision, at: Math.max(ask.requestedAt, args.at ?? Date.now()) }
  writeIfSpanOpen(args.sessionId, ask)
}

/** Whether a noted answer is the one the runtime reports having taken. */
function answerAgrees(answer: ToolPermissionDecision, taken: ToolPermissionDecision): boolean {
  if (taken === "deny") return answer === "deny" || answer === "timeout"
  return answer === taken
}

/** Write whatever of an ask's events its tool span still lacks, if that span is open. */
function writeIfSpanOpen(sessionId: string, ask: PermissionAsk): void {
  const pending = pendingToolSpans.get(sessionId)?.get(ask.toolUseId)
  if (pending) writePermissionEvents(pending.spanId, ask)
}

/** Write whatever of an ask's events the span still lacks. */
function writePermissionEvents(spanId: string, ask: PermissionAsk): void {
  if (!ask.requestedRecorded) {
    ask.requestedRecorded = true
    recordEvent(spanId, {
      name: TOOL_PERMISSION_SPAN_EVENTS.REQUESTED,
      at: ask.requestedAt,
    })
  }
  if (ask.resolution && !ask.resolvedRecorded) {
    ask.resolvedRecorded = true
    recordEvent(spanId, {
      name: TOOL_PERMISSION_SPAN_EVENTS.RESOLVED,
      at: ask.resolution.at,
      attributes: {
        decision: ask.resolution.decision,
        waitMs: Math.round(ask.resolution.at - ask.requestedAt),
      },
    })
  }
}

/** Write the waiting asks of a tool call whose span just opened. */
function flushPermissionAsks(sessionId: string, toolUseId: string): void {
  const asks = permissionAsksBySession.get(sessionId)
  if (!asks) return
  for (const ask of asks.values()) {
    if (ask.toolUseId === toolUseId) writeIfSpanOpen(sessionId, ask)
  }
}

/**
 * The span of `toolUseId` is closing: settle each of its asks on it first. An
 * ask answered here but not yet confirmed by the runtime takes the noted
 * answer; with `unansweredAt`, an ask nobody answered ends `interrupted` then.
 */
function settlePermissionAsks(
  asks: Map<string, PermissionAsk> | undefined,
  toolUseId: string,
  spanId: string,
  unansweredAt?: number
): void {
  if (!asks) return
  for (const ask of asks.values()) {
    if (ask.toolUseId !== toolUseId) continue
    if (!ask.resolution) {
      if (ask.answer) ask.resolution = ask.answer
      else if (unansweredAt !== undefined) {
        ask.resolution = {
          decision: "interrupted",
          at: Math.max(ask.requestedAt, unansweredAt),
        }
      }
    }
    writePermissionEvents(spanId, ask)
  }
}

/** Forget the asks of a tool call whose span closed; nothing can be written to it. */
function forgetPermissionAsks(sessionId: string, toolUseId: string): void {
  const asks = permissionAsksBySession.get(sessionId)
  if (!asks) return
  for (const [requestId, ask] of asks) {
    if (ask.toolUseId === toolUseId) asks.delete(requestId)
  }
  if (asks.size === 0) permissionAsksBySession.delete(sessionId)
}

/** Drop a map's oldest (first-inserted) keys until it holds at most `max`. */
function evictOldest<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next()
    if (oldest.done) break
    map.delete(oldest.value)
  }
}

/**
 * Forget pending tool calls whose span the emitter has already settled. These
 * happen when the SDK resumes after an interrupted turn and never replays the
 * result block for the old `tool_use`.
 *
 * Liveness is the emitter's call, not an age kept here: the emitter judges a
 * span by its trace's last activity, so a tool that has run for forty minutes
 * inside a turn that is still making progress stays pending and its result
 * still closes it. An age measured from the tool's own start dropped exactly
 * that call, and its late result then had nothing to close.
 */
export function reapStaleToolSpans(): number {
  reapStaleSpans()
  let dropped = 0
  for (const [sessionId, sessionMap] of pendingToolSpans) {
    for (const [toolUseId, pending] of sessionMap) {
      if (!isAgentTraceSpanActive(pending.spanId, pending.traceId)) {
        sessionMap.delete(toolUseId)
        dropped += 1
      }
    }
    if (sessionMap.size === 0) pendingToolSpans.delete(sessionId)
  }
  return dropped
}

/** Test-only: drop all pending entries. */
export function __resetToolSpansForTesting(): void {
  pendingToolSpans.clear()
  toolSpanIdsBySession.clear()
  toolArgGroupsBySession.clear()
  permissionAsksBySession.clear()
  toolSpanEventPublisher = null
}

/** Test-only: count of permission asks still tracked for one session. */
export function __permissionAskCountForTesting(sessionId: string): number {
  return permissionAsksBySession.get(sessionId)?.size ?? 0
}

/** Test-only: count of in-flight tool spans for one session. */
export function __pendingToolSpanCountForTesting(sessionId: string): number {
  return pendingToolSpans.get(sessionId)?.size ?? 0
}

interface ToolUseBlock {
  type: "tool_use"
  id: string
  name: string
  input?: unknown
  /** AI SDK / standalone streaming snapshot state (`"input-streaming"` carries placeholder `{}`). */
  state?: string
}

interface ToolResultBlock {
  type: "tool_result"
  tool_use_id: string
  content?: unknown
  is_error?: boolean
}

function isToolUseBlock(value: unknown): value is ToolUseBlock {
  if (!value || typeof value !== "object") return false
  const v = value as Record<string, unknown>
  return v.type === "tool_use" && typeof v.id === "string" && typeof v.name === "string"
}

function isToolResultBlock(value: unknown): value is ToolResultBlock {
  if (!value || typeof value !== "object") return false
  const v = value as Record<string, unknown>
  return v.type === "tool_result" && typeof v.tool_use_id === "string"
}

function extractContentArray(event: SdkMessageLike): unknown[] | null {
  const content = event.message?.content
  if (!Array.isArray(content)) return null
  return content
}

/** Opens a new execute_tool span; returns null when this turn has already seen
 * the `tool_use_id` — pending or finished. The SDK re-delivers events during
 * resume, and the standalone mapper re-sends every completed call in each
 * later assistant snapshot; one execution is one span either way. */
function openToolSpan(args: {
  sessionId: string
  traceId: string
  parentSpanId: string
  toolUseId: string
  toolName: string
  input?: unknown
  streaming?: boolean
}): string | null {
  const sessionMap = pendingToolSpans.get(args.sessionId) ?? new Map<string, PendingToolSpan>()
  const existing = sessionMap.get(args.toolUseId)
  if (existing) {
    // AI-SDK and standalone emit `tool-input-start` with `{ input: {}, state: "input-streaming" }`
    // before the real arguments arrive on `tool-call` / `tool-input-available`.
    // Backfill the active span's metadata once the final input lands without opening a second span.
    if (!args.streaming && args.input !== undefined) {
      const identity = toolArgsIdentity(args.sessionId, args.toolName, args.input)
      if (identity && (existing.awaitingFinalArgs || identity.argsGroup !== undefined)) {
        annotateSpan(existing.spanId, {
          metadata: identity.argsEmpty
            ? { argsEmpty: true, argsGroup: undefined }
            : { argsEmpty: undefined, argsGroup: identity.argsGroup },
        })
        existing.awaitingFinalArgs = false
      }
    }
    return null
  }
  if (toolSpanIdsBySession.get(args.sessionId)?.has(args.toolUseId)) return null

  const argIdentity = args.streaming
    ? null
    : toolArgsIdentity(args.sessionId, args.toolName, args.input)
  const handle = startSpan({
    operationName: "execute_tool",
    providerName: providerFromToolName(args.toolName),
    sessionId: args.sessionId,
    surface: "chat",
    traceId: args.traceId,
    parentSpanId: args.parentSpanId,
    toolName: args.toolName,
    metadata: {
      toolUseId: args.toolUseId,
      ...(argIdentity?.argsEmpty ? { argsEmpty: true } : {}),
      ...(argIdentity?.argsGroup !== undefined ? { argsGroup: argIdentity.argsGroup } : {}),
    },
  })
  sessionMap.set(args.toolUseId, {
    spanId: handle.spanId,
    traceId: handle.traceId,
    awaitingFinalArgs:
      args.streaming === true || argIdentity === null || argIdentity.argsEmpty === true,
  })
  pendingToolSpans.set(args.sessionId, sessionMap)
  rememberToolSpanId(args.sessionId, args.toolUseId, handle.spanId)
  flushPermissionAsks(args.sessionId, args.toolUseId)
  // Notify observability plugins of the per-tool start (ids + tool name only).
  publishToolSpanEvent(TOOL_SPAN_SYSTEM_EVENTS.TOOL_CALL_STARTED, {
    sessionId: args.sessionId,
    toolUseId: args.toolUseId,
    toolName: args.toolName,
    provider: providerFromToolName(args.toolName),
  })
  return handle.spanId
}

function closeToolSpan(args: {
  sessionId: string
  toolUseId: string
  isError: boolean
  resultPreview?: string
}): boolean {
  const sessionMap = pendingToolSpans.get(args.sessionId)
  if (!sessionMap) return false
  const pending = sessionMap.get(args.toolUseId)
  if (!pending) return false
  sessionMap.delete(args.toolUseId)
  if (sessionMap.size === 0) pendingToolSpans.delete(args.sessionId)
  // The result can beat the round trip of the answer that let it run (or, for
  // a denial, produced it): write that answer before the span is gone.
  settlePermissionAsks(permissionAsksBySession.get(args.sessionId), args.toolUseId, pending.spanId)
  forgetPermissionAsks(args.sessionId, args.toolUseId)

  endSpan(pending.spanId, {
    errorType: args.isError ? "tool_error" : undefined,
    errorMessage: args.isError && args.resultPreview ? args.resultPreview.slice(0, 512) : undefined,
    outputPreview: !args.isError ? args.resultPreview : undefined,
  })
  // Notify observability plugins of the per-tool completion (ids + isError
  // only — never the result preview / output, which can carry user content).
  publishToolSpanEvent(TOOL_SPAN_SYSTEM_EVENTS.TOOL_CALL_COMPLETED, {
    sessionId: args.sessionId,
    toolUseId: args.toolUseId,
    isError: args.isError,
  })
  return true
}

function publishToolSpanEvent(eventType: string, payload: unknown): void {
  if (!toolSpanEventPublisher) return
  try {
    toolSpanEventPublisher(eventType, payload)
  } catch {
    // Tool-span event publication is best-effort telemetry.
  }
}

/** Tool names with `mcp__` prefix or matching the built-in
 * cognia-plugin-tools bridge route through the plugin provider; everything
 * else (Read / Edit / Bash / Task / etc.) is Anthropic-native. */
function providerFromToolName(name: string): "anthropic" | "cognia.plugin" {
  if (name.startsWith("mcp__")) return "cognia.plugin"
  return "anthropic"
}

function flattenToolResultPreview(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content.length > 0 ? content : undefined
  }
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const c of content) {
      if (typeof c === "string") parts.push(c)
      else if (c && typeof c === "object") {
        const obj = c as Record<string, unknown>
        if (obj.type === "text" && typeof obj.text === "string") parts.push(obj.text)
      }
    }
    const joined = parts.join("\n").trim()
    return joined.length > 0 ? joined : undefined
  }
  return undefined
}

const MAX_CANONICAL_DEPTH = 16

function stableCanonicalJson(value: unknown, depth = 0): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (depth >= MAX_CANONICAL_DEPTH) return '"[depth]"'
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableCanonicalJson(item, depth + 1)).join(",")}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  return `{${keys
    .filter((key) => obj[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableCanonicalJson(obj[key], depth + 1)}`)
    .join(",")}}`
}

/**
 * Ephemeral, preimage-free per-session argument equivalence metadata (audit A13).
 *
 * Assigns a monotonic local integer `argsGroup` to each distinct canonical
 * `(toolName, input)` within a session turn, or `argsEmpty: true` for a
 * genuinely empty `{}` input. Carries zero raw input and zero cryptographic
 * hash (immune to offline dictionary attacks on exported traces), and is
 * stripped from manual exports, CLI exports, plugin Logs API and remote OTLP.
 */
function toolArgsIdentity(
  sessionId: string,
  toolName: string,
  input: unknown
): { argsEmpty?: true; argsGroup?: number } | null {
  if (input === undefined) return null
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    const keys = Object.keys(input as Record<string, unknown>).filter(
      (k) => (input as Record<string, unknown>)[k] !== undefined
    )
    if (keys.length === 0) return { argsEmpty: true }
  }
  let groups = toolArgGroupsBySession.get(sessionId)
  if (!groups) {
    groups = new Map<string, number>()
    toolArgGroupsBySession.set(sessionId, groups)
  }
  const canonical = `${toolName}\u0000${stableCanonicalJson(input)}`
  let groupId = groups.get(canonical)
  if (groupId === undefined) {
    if (groups.size >= MAX_REMEMBERED_TOOL_SPANS) return null
    groupId = groups.size + 1
    groups.set(canonical, groupId)
  }
  return { argsGroup: groupId }
}
