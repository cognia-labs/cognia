/**
 * Agent-trace span emitter.
 *
 * Single entry point for emitting spans across the chat loop, Agent Team
 * dispatcher, plugin-hook gates, and (later) connector/workflow surfaces.
 *
 * Lifecycle:
 *   const { spanId, traceId } = startSpan({...})
 *   recordEvent(spanId, { name: "tool_use", at: Date.now(), attributes: {...} })
 *   endSpan(spanId, { usage, costUsdEstimate, finishReasons })
 *
 * The emitter buffers in-progress spans in a module-level Map keyed by
 * `spanId`. `endSpan` finalizes the row (sets `endTime` / `durationMs`),
 * removes it from the map, and hands the finished `AgentTraceSpan` to the
 * registered writer.
 *
 * Default writer = `null` (drop). `setAgentTraceWriter(fn)` is wired up at
 * bootstrap time in Phase A2 to route spans through CoreLogger → the
 * `agent-trace` transport → Dexie. Tests inject a fake writer.
 */

import type {
  AgentTraceSpan,
  SpanEvent,
  SpanHandoff,
  SpanKind,
  SpanOperationName,
  SpanProviderName,
  SpanSurface,
  SpanUsage,
} from "./types"

/** Args accepted by `startSpan`. All optional inheritance fields are
 * forwarded as-is so nested spans don't lose context. */
export interface StartSpanInput {
  /** OTel `gen_ai.operation.name`. */
  operationName: SpanOperationName
  /** OTel `gen_ai.provider.name` (incl. our `cognia.*` vendors). */
  providerName: SpanProviderName
  sessionId: string
  surface: SpanSurface

  /** Reuse caller's traceId — required for child spans. New random id when omitted. */
  traceId?: string
  /** Identifies the parent span; set when this span nests under one. */
  parentSpanId?: string
  /** Reuse caller-provided spanId (rare — only when echoing back from the SDK). */
  spanId?: string

  requestModel?: string
  agentId?: string
  agentName?: string
  toolName?: string
  pluginId?: string
  handoff?: SpanHandoff

  /**
   * OTel span kind. Defaults to `"internal"`. Set `"client"` on the caller side
   * of a process hop (renderer → sidecar) and `"server"` on the receiving side,
   * so a backend can render the hop as a distributed trace instead of a flat
   * list of internal spans.
   */
  spanKind?: SpanKind

  /* ── ADR-0090 execution identity ─────────────────────────────────────────
   * Carrying these makes a span joinable to the canonical event log and to the
   * billing row for the same turn. Without them the two substrates describe the
   * same work with no shared key.
   */
  runId?: string
  turnId?: string
  attemptId?: string

  /** Owning workspace/project — mirrors the billing row's `projectId`. */
  projectId?: string

  inputPreview?: string
  metadata?: Record<string, unknown>
}

/** Args accepted by `endSpan`. */
export interface EndSpanInput {
  usage?: SpanUsage
  costUsdEstimate?: number
  responseModel?: string
  finishReasons?: string[]
  errorType?: string
  errorMessage?: string
  outputPreview?: string
  metadata?: Record<string, unknown>
  /** Override end time (defaults to `Date.now()`). Useful when replaying. */
  endTime?: number
  /**
   * Settle the span as `incomplete`: the work stopped being observed without
   * an outcome — its turn ended, was cancelled or lost its process before a
   * result came back. Pair it with a `finishReasons` entry naming why. An
   * `errorType` still wins: a failure is a failure, not an unknown.
   */
  status?: "incomplete"
}

/** What `annotateSpan` may record on a span that is still running. */
export type AnnotateSpanInput = Pick<
  EndSpanInput,
  "usage" | "costUsdEstimate" | "responseModel" | "metadata"
>

/** Span writer — receives one finished `AgentTraceSpan` per `endSpan` call. */
export type AgentTraceWriter = (span: AgentTraceSpan) => void

/** Handle returned from `startSpan`. The caller stores `spanId` to pass
 * back into `endSpan` / `recordEvent`. */
export interface SpanHandle {
  spanId: string
  traceId: string
}

const activeSpans = new Map<string, AgentTraceSpan>()
let writer: AgentTraceWriter | null = null
let pendingWriter: AgentTraceWriter | null = null
let staleTimer: ReturnType<typeof setTimeout> | null = null
let nowSource: () => number = () => Date.now()

const DEFAULT_STALE_SPAN_MAX_AGE_MS = 30 * 60_000

/**
 * Liveness per trace: how many of its spans are still open and the last time
 * any of them showed progress (a start, an event, a child finishing, an
 * annotation). The reaper judges a span by its trace's last activity, not by
 * its own start: a turn that has been running for an hour but finished a tool
 * call a second ago is alive, and so is the long tool call inside it.
 */
interface TraceLiveness {
  open: number
  lastActivity: number
}
const traceLiveness = new Map<string, TraceLiveness>()

/**
 * Spans the reaper settled as `incomplete`, kept so their authoritative
 * terminal can still land when the work turns out to have been alive (an
 * approval answered after the window, a provider that stalled and recovered).
 * Bounded; the oldest entries go first.
 */
const reapedSpans = new Map<string, AgentTraceSpan>()
const MAX_REAPED_SPANS = 512

function noteTraceActivity(traceId: string, at = nowMs()): void {
  const liveness = traceLiveness.get(traceId)
  if (liveness && at > liveness.lastActivity) liveness.lastActivity = at
}

function openInTrace(traceId: string, at: number): void {
  const liveness = traceLiveness.get(traceId)
  if (liveness) {
    liveness.open += 1
    if (at > liveness.lastActivity) liveness.lastActivity = at
  } else {
    traceLiveness.set(traceId, { open: 1, lastActivity: at })
  }
}

function closeInTrace(traceId: string): void {
  const liveness = traceLiveness.get(traceId)
  if (!liveness) return
  liveness.open -= 1
  if (liveness.open <= 0) traceLiveness.delete(traceId)
}

function lastActivityOf(span: AgentTraceSpan): number {
  return traceLiveness.get(span.traceId)?.lastActivity ?? span.startTime
}

function rememberReaped(span: AgentTraceSpan): void {
  reapedSpans.delete(span.spanId)
  reapedSpans.set(span.spanId, span)
  while (reapedSpans.size > MAX_REAPED_SPANS) {
    const oldest = reapedSpans.keys().next()
    if (oldest.done) break
    reapedSpans.delete(oldest.value)
  }
}

/** Register the span sink. Called from `lib/logging/bootstrap.ts`. */
export function setAgentTraceWriter(fn: AgentTraceWriter | null): void {
  writer = fn
}

/** Local persistence only. Pending snapshots must never enter remote exporters
 * whose span-id deduplication would discard the eventual terminal span. */
export function setAgentTracePendingWriter(fn: AgentTraceWriter | null): void {
  pendingWriter = fn
}

function armStaleTimer(): void {
  if (staleTimer !== null) clearTimeout(staleTimer)
  staleTimer = null
  if (activeSpans.size === 0) return
  const oldest = Math.min(...Array.from(activeSpans.values(), lastActivityOf))
  staleTimer = setTimeout(
    () => {
      staleTimer = null
      reapStaleSpans()
    },
    Math.max(1, oldest + DEFAULT_STALE_SPAN_MAX_AGE_MS - nowMs() + 1)
  )
  if (typeof staleTimer === "object" && "unref" in staleTimer) staleTimer.unref()
}

/** Read-only access for tests. */
export function getAgentTraceWriter(): AgentTraceWriter | null {
  return writer
}

/** A persisted pending row alone is not proof that its producing process is alive. */
export function isAgentTraceSpanActive(spanId: string, traceId: string): boolean {
  return activeSpans.get(spanId)?.traceId === traceId
}

function nowMs(): number {
  return nowSource()
}

/**
 * Generate `length` random bytes hex-encoded (lower-case). 16 bytes →
 * 32-char traceId, 8 bytes → 16-char spanId. Falls back to Math.random
 * inside test environments that lack `crypto.getRandomValues` (vanishingly
 * rare — Node 18+ ships Web Crypto by default — but the fallback keeps
 * sync emitters that boot before crypto resolves safe).
 */
export function generateHexId(byteLength: number): string {
  const buf = new Uint8Array(byteLength)
  const cryptoApi = typeof globalThis.crypto !== "undefined" ? globalThis.crypto : undefined
  if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
    cryptoApi.getRandomValues(buf)
  } else {
    for (let i = 0; i < byteLength; i++) buf[i] = Math.floor(Math.random() * 256)
  }
  let out = ""
  for (let i = 0; i < buf.length; i++) {
    out += buf[i]!.toString(16).padStart(2, "0")
  }
  return out
}

export function generateTraceId(): string {
  return generateHexId(16)
}

export function generateSpanId(): string {
  return generateHexId(8)
}

/**
 * Settle in-progress spans that have exceeded the retention window.
 *
 * These are spans whose work never reached its terminal callback — an aborted
 * turn, a provider stream that died, a tool whose result never came back. They
 * used to be silently deleted, which meant the trajectory showed no trace of
 * the abandoned work at all: a turn that hung looked identical to a turn that
 * never started.
 *
 * They are now emitted with `status: "incomplete"` and no `endTime`, so the
 * waterfall can render them as unfinished rather than losing them. The writer
 * is invoked once per reap, and failures are swallowed for the same reason as
 * in `endSpan`.
 *
 * Staleness is measured from the span's trace's last activity, not from the
 * span's start: a long run that keeps reporting progress is not abandoned. A
 * reaped span's real terminal can still arrive later through `endSpan`, which
 * then writes the authoritative row over the `incomplete` one.
 */
export function reapStaleSpans(maxAgeMs = DEFAULT_STALE_SPAN_MAX_AGE_MS): number {
  const maxAge =
    Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : DEFAULT_STALE_SPAN_MAX_AGE_MS
  const now = nowMs()
  const stale: AgentTraceSpan[] = []
  for (const span of activeSpans.values()) {
    if (now - lastActivityOf(span) > maxAge) stale.push(span)
  }
  for (const span of stale) {
    activeSpans.delete(span.spanId)
    closeInTrace(span.traceId)
    span.status = "incomplete"
    rememberReaped(span)
    if (writer) {
      try {
        writer({ ...span, events: span.events ? [...span.events] : undefined })
      } catch {
        // Never let an unwired transport break the reaper.
      }
    }
  }
  armStaleTimer()
  return stale.length
}

/** Begin a new span. The caller is expected to call `endSpan(spanId, ...)`
 * exactly once when the work finishes (success or failure). */
export function startSpan(input: StartSpanInput): SpanHandle {
  reapStaleSpans()
  const traceId = input.traceId ?? generateTraceId()
  const spanId = input.spanId ?? generateSpanId()
  const span: AgentTraceSpan = {
    id: spanId,
    traceId,
    spanId,
    parentSpanId: input.parentSpanId,
    startTime: nowMs(),
    operationName: input.operationName,
    providerName: input.providerName,
    sessionId: input.sessionId,
    surface: input.surface,
    requestModel: input.requestModel,
    agentId: input.agentId,
    agentName: input.agentName,
    toolName: input.toolName,
    pluginId: input.pluginId,
    handoff: input.handoff,
    spanKind: input.spanKind ?? "internal",
    // In-flight until `endSpan` settles it. Persisted this way so a crash
    // leaves an inspectable `pending` row instead of erasing the span.
    status: "pending",
    runId: input.runId,
    turnId: input.turnId,
    attemptId: input.attemptId,
    projectId: input.projectId,
    inputPreview: input.inputPreview,
    metadata: input.metadata,
  }
  activeSpans.set(spanId, span)
  reapedSpans.delete(spanId)
  openInTrace(traceId, span.startTime)
  armStaleTimer()
  try {
    pendingWriter?.({ ...span, metadata: span.metadata ? { ...span.metadata } : undefined })
  } catch {
    // Instrumentation never changes the result of the instrumented operation.
  }
  return { spanId, traceId }
}

/** Record a discrete mid-span event. Silently dropped when the span is no
 * longer active (already ended) — keeps async tool-result paths safe. */
export function recordEvent(spanId: string, event: SpanEvent): boolean {
  const span = activeSpans.get(spanId)
  if (!span) return false
  if (!span.events) span.events = []
  span.events.push(event)
  noteTraceActivity(span.traceId)
  armStaleTimer()
  return true
}

/**
 * Record what is already known about a span that is still running — the
 * usage and cost a result frame reported before the turn's terminal decides
 * its status — and count it as progress. Returns whether the span was live.
 */
export function annotateSpan(spanId: string, input: AnnotateSpanInput): boolean {
  const span = activeSpans.get(spanId)
  if (!span) return false
  if (input.usage) span.usage = input.usage
  if (typeof input.costUsdEstimate === "number") span.costUsdEstimate = input.costUsdEstimate
  if (input.responseModel) span.responseModel = input.responseModel
  if (input.metadata) span.metadata = { ...(span.metadata ?? {}), ...input.metadata }
  noteTraceActivity(span.traceId)
  armStaleTimer()
  return true
}

/**
 * Finish a span. Idempotent on `spanId` — repeated calls are dropped.
 *
 * A span the reaper already settled as `incomplete` is the one exception: its
 * real terminal is authoritative, so it is written once more, over the
 * `incomplete` row (same id), marked `settledAfterReap`.
 */
export function endSpan(spanId: string, input: EndSpanInput = {}): AgentTraceSpan | null {
  const active = activeSpans.get(spanId)
  const reaped = active ? undefined : reapedSpans.get(spanId)
  if (!active && !reaped) return null
  let span: AgentTraceSpan
  if (active) {
    span = active
    activeSpans.delete(spanId)
    closeInTrace(span.traceId)
    noteTraceActivity(span.traceId)
  } else {
    reapedSpans.delete(spanId)
    span = {
      ...reaped!,
      events: reaped!.events ? [...reaped!.events] : undefined,
      metadata: { ...(reaped!.metadata ?? {}), settledAfterReap: true },
    }
  }
  armStaleTimer()

  const endTime = input.endTime ?? nowMs()
  span.endTime = endTime
  span.durationMs = Math.max(0, endTime - span.startTime)

  if (input.usage) span.usage = input.usage
  if (typeof input.costUsdEstimate === "number") span.costUsdEstimate = input.costUsdEstimate
  if (input.responseModel) span.responseModel = input.responseModel
  if (input.finishReasons && input.finishReasons.length > 0)
    span.finishReasons = [...input.finishReasons]
  if (input.errorType) span.errorType = input.errorType
  if (input.errorMessage) span.errorMessage = input.errorMessage
  if (input.outputPreview) span.outputPreview = input.outputPreview
  if (input.metadata) span.metadata = { ...(span.metadata ?? {}), ...input.metadata }

  // Settle the lifecycle state the span was created `pending` in. An explicit
  // `incomplete` says the work ended unobserved; a recorded error still wins.
  span.status = span.errorType ? "error" : input.status === "incomplete" ? "incomplete" : "ok"

  if (writer) {
    try {
      writer(span)
    } catch {
      // Writer must never throw into the emitter — swallow so an unwired
      // transport can't break instrumented call sites.
    }
  }

  return span
}

/**
 * Emit an already-finished span in one shot. Use this when the caller
 * measured the work themselves (e.g. wrapping an existing fire-and-forget
 * handler in `try/finally`) — the emitter's start/end pair would otherwise
 * overwrite the timing with the local clock.
 *
 * Fills in defaults: a random `id`/`spanId` if missing, `endTime` from
 * `startTime + durationMs` if missing, and a generated `traceId` if absent.
 * Silently drops when the span lacks required identity (`sessionId`).
 */
export function emitFinishedSpan(span: Partial<AgentTraceSpan>): AgentTraceSpan | null {
  if (!span.sessionId || !span.operationName || !span.providerName || !span.surface) return null
  const startTime = typeof span.startTime === "number" ? span.startTime : nowMs()
  const spanId = span.spanId ?? span.id ?? generateSpanId()
  const traceId = span.traceId ?? generateTraceId()
  const durationMs = typeof span.durationMs === "number" ? Math.max(0, span.durationMs) : undefined
  const endTime =
    typeof span.endTime === "number"
      ? span.endTime
      : durationMs !== undefined
        ? startTime + durationMs
        : nowMs()
  const finished: AgentTraceSpan = {
    ...span,
    id: spanId,
    spanId,
    traceId,
    startTime,
    endTime,
    durationMs: durationMs ?? Math.max(0, endTime - startTime),
    operationName: span.operationName,
    providerName: span.providerName,
    sessionId: span.sessionId,
    surface: span.surface,
    spanKind: span.spanKind ?? "internal",
    // A one-shot span is already terminal by construction, so it never passes
    // through `pending`.
    status: span.status ?? (span.errorType ? "error" : "ok"),
  }
  // A finished child (a repatriated sidecar span) is progress for its trace.
  noteTraceActivity(traceId)
  if (writer) {
    try {
      writer(finished)
    } catch {
      // writer contract
    }
  }
  return finished
}

/** Test-only: drain in-progress spans and reset the writer. */
export function __resetAgentTraceEmitterForTesting(): void {
  activeSpans.clear()
  traceLiveness.clear()
  reapedSpans.clear()
  writer = null
  pendingWriter = null
  if (staleTimer !== null) clearTimeout(staleTimer)
  staleTimer = null
  nowSource = () => Date.now()
}

/** Test-only: peek at an in-progress span without finishing it. */
export function __getActiveSpanForTesting(spanId: string): AgentTraceSpan | undefined {
  return activeSpans.get(spanId)
}

/** Test-only: inject a deterministic clock without global Date monkey-patching. */
export function __setAgentTraceNowForTesting(fn: (() => number) | null): void {
  nowSource = fn ?? (() => Date.now())
}
