import { measureRange } from "./perf-marker"
import { turnFailureClass, type TurnFailureSource } from "./turn-failure-class"

export type ChatTurnPerformanceOutcome = "completed" | "failed" | "cancelled"

export type FirstVisibleSkippedReason = "no-pane" | "hidden" | "no-frame"

export interface ChatTurnPerformanceMeasure {
  name: string
  startTime: number
  endTime: number
}

/**
 * The phases of one chat turn (ADR-0127, audit F01). Each is a User Timing
 * measure; the renderer collector drains it into the latency distribution of
 * the capture frame it landed in, so a capture keeps every turn's phases and
 * not only how many measures there were. One table, read by both.
 *
 * - `admission`: the user submitted → the turn was admitted (queue, lease).
 * - `dispatch`: admitted → handed to the provider or agent.
 * - `firstChunk`: submitted → the first assistant text arrived in the renderer.
 * - `firstVisibleText`: submitted → the first animation frame AFTER that text
 *   was committed to an open pane's UI store, the moment it can first be seen.
 *   Tool calls, reasoning, status frames, uncommitted buffers and closed panes
 *   never count as visible (audit F01, UI01).
 * - `responseStream`: first text → the stream ended, without the final
 *   durable write that follows it (audit UI02).
 * - `persistence`: that final durable write.
 * - `turn`: submitted → settled (outcome known), the sum of the above.
 */
export const CHAT_TURN_PHASES = {
  admission: { measure: "chat:admission", distribution: "renderer.chat.admission.ms" },
  dispatch: { measure: "chat:dispatch-latency", distribution: "renderer.chat.dispatch.ms" },
  firstChunk: { measure: "chat:first-chunk", distribution: "renderer.chat.first-chunk.ms" },
  firstVisibleText: {
    measure: "chat:time-to-first-response",
    distribution: "renderer.chat.first-visible-text.ms",
  },
  responseStream: {
    measure: "chat:response-stream",
    distribution: "renderer.chat.response-stream.ms",
  },
  persistence: { measure: "chat:final-persistence", distribution: "renderer.chat.persistence.ms" },
  turn: { measure: "chat:turn", distribution: "renderer.chat.turn.ms" },
} as const

export type ChatTurnPhase = keyof typeof CHAT_TURN_PHASES

/**
 * The instants of a turn's phases, for a consumer that marks them on the
 * turn's trace (audit F07): the same instants the measures above end at, so a
 * trace and the latency distributions never disagree about when a phase ended.
 * `settled` closes the turn; it is not itself a phase event.
 */
export type ChatTurnMilestone =
  "admitted" | "dispatched" | "first_text" | "first_visible" | "settled"

export interface ChatTurnMilestoneEvent {
  sessionId: string
  /**
   * The recorder's ordinal of the turn, unique for its lifetime: a frame of
   * an earlier turn that lands after the next one began names the old turn.
   */
  turn: number
  milestone: ChatTurnMilestone
  /** Wall-clock epoch milliseconds, the clock span events use. */
  at: number
  /** Milliseconds from the user's submit to this instant. */
  sinceSubmitMs: number
}

export type ChatTurnMilestoneListener = (event: ChatTurnMilestoneEvent) => void

/** Structured client-side journey measurement emitted on settle (ADR-0259 FD5, audit UI07). */
export interface ChatTurnMeasuredSample {
  rail: string
  outcome: ChatTurnPerformanceOutcome
  failureClass?: string
  hiddenBeforePaint: boolean
  firstVisibleSkippedReason?: FirstVisibleSkippedReason
  admissionMs?: number
  dispatchMs?: number
  firstChunkMs?: number
  firstVisibleTextMs?: number
  responseStreamMs?: number
  persistenceMs?: number
  turnMs: number
}

export type ChatTurnMeasuredListener = (sample: ChatTurnMeasuredSample) => void

export interface BeginChatTurnOptions {
  /** Logical turn or run id: a distinct id retires any stale active turn (audit UI18). */
  turnId?: string
  /** Execution rail owning this turn (for example `sidecar`, `external`, `standalone`). */
  rail?: string
}

export interface FinishChatTurnOptions {
  failure?: TurnFailureSource
}

interface ChatTurnPerformanceDependencies {
  now: () => number
  measure: (measure: ChatTurnPerformanceMeasure) => void
  /** Runs a callback on the next animation frame; `null` where nothing renders. */
  requestFrame: ((callback: () => void) => void) | null
  isHidden: () => boolean
  /**
   * The last time, on `now`'s clock, the document went hidden. A frame that
   * runs after it is the first one back, not the first paint of the text.
   */
  lastHiddenAt: () => number
  /**
   * The epoch-millisecond wall-clock time of an instant on `now`'s clock.
   * Optional: only the milestone listeners need it.
   */
  toEpochMs?: (instant: number) => number
  /** Optional sink for client-side `chat.turn.measured` journey telemetry. */
  reportMeasured?: (sample: ChatTurnMeasuredSample) => void
}

interface ActiveChatTurn {
  ordinal: number
  turnId?: string
  rail: string
  submittedAt: number
  admittedAt: number
  dispatchedAt?: number
  firstChunkAt?: number
  firstTextCommitted?: boolean
  afterFirstFrame?: () => void
  firstVisibleAt?: number
  firstVisibleSkippedReason?: FirstVisibleSkippedReason
  streamEndedAt?: number
  finalPersistenceStartedAt?: number
  persistenceDurationMs?: number
}

function performanceNow(): number {
  return typeof performance === "undefined" ? 0 : performance.now()
}

/** `performance.now()` is relative to `timeOrigin`; span events use epoch ms. */
function performanceToEpochMs(instant: number): number {
  return typeof performance !== "undefined" && typeof performance.timeOrigin === "number"
    ? performance.timeOrigin + instant
    : Date.now()
}

/** Tracks when the document last went hidden; one listener for the page. */
const pendingFrames = new Set<() => void>()
let documentHiddenAt = Number.NEGATIVE_INFINITY
if (typeof document !== "undefined") {
  if (document.visibilityState === "hidden") documentHiddenAt = performanceNow()
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") return
    documentHiddenAt = performanceNow()
    // A hidden tab may never receive its requested frame. Settle pending
    // summaries now with the hidden reason and ignore the resumed callbacks.
    for (const frame of pendingFrames) frame()
    pendingFrames.clear()
  })
}

function defaultReportMeasured(sample: ChatTurnMeasuredSample): void {
  void import("@/lib/telemetry/events/track-event")
    .then(({ trackEvent }) => trackEvent("chat.turn.measured", sample))
    .catch(() => undefined)
}

const DEFAULT_DEPENDENCIES: ChatTurnPerformanceDependencies = {
  now: performanceNow,
  measure: ({ name, startTime, endTime }) => measureRange(name, startTime, endTime),
  requestFrame:
    typeof requestAnimationFrame === "function"
      ? (callback) => {
          pendingFrames.add(callback)
          requestAnimationFrame(() => {
            if (pendingFrames.delete(callback)) callback()
          })
        }
      : null,
  isHidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
  lastHiddenAt: () => documentHiddenAt,
  toEpochMs: performanceToEpochMs,
  reportMeasured: defaultReportMeasured,
}

/**
 * Coordinates the renderer-visible chat latency lifecycle.
 *
 * The lower-level `perf-marker` module only writes individual User Timing
 * entries. This recorder owns the cross-callback state needed by chat turns:
 * sends and SDK events happen in different async callbacks, multiple sessions
 * may stream concurrently, and a provider fallback can re-enter `send` without
 * starting a new user-visible turn.
 *
 * Every measure is written at the moment it ends, which the renderer
 * collector's seed cursor relies on.
 */
export class ChatTurnPerformanceRecorder {
  private readonly activeTurns = new Map<string, ActiveChatTurn>()
  private readonly panes = new Map<string, Set<() => boolean>>()
  private readonly milestoneListeners = new Set<ChatTurnMilestoneListener>()
  private readonly measuredListeners = new Set<ChatTurnMeasuredListener>()
  private nextOrdinal = 0

  constructor(
    private readonly dependencies: ChatTurnPerformanceDependencies = DEFAULT_DEPENDENCIES
  ) {}

  /** Only mounted transcripts can present text. One session may have multiple panes. */
  registerPane(sessionId: string, visible: () => boolean): () => void {
    const panes = this.panes.get(sessionId) ?? new Set()
    panes.add(visible)
    this.panes.set(sessionId, panes)
    return () => {
      panes.delete(visible)
      if (!panes.size) this.panes.delete(sessionId)
    }
  }

  /** The recorder's clock: what a caller passes to {@link begin} as the submit time. */
  now(): number {
    return this.dependencies.now()
  }

  /**
   * Be told each phase instant as the recorder writes it, once per turn and
   * phase (the recorder's own once-only rules apply). Returns the unsubscribe.
   * A throwing listener never breaks the measures.
   */
  observeMilestones(listener: ChatTurnMilestoneListener): () => void {
    this.milestoneListeners.add(listener)
    return () => {
      this.milestoneListeners.delete(listener)
    }
  }

  /** Observe settled turn summaries (`chat.turn.measured` shape). */
  observeMeasured(listener: ChatTurnMeasuredListener): () => void {
    this.measuredListeners.add(listener)
    return () => {
      this.measuredListeners.delete(listener)
    }
  }

  /**
   * The turn was admitted. `submittedAt` is when the user sent it (taken at
   * the send entry, before any queue or lease wait). Same-turn fallback
   * re-entry (same or omitted `turnId`) keeps the original turn; a distinct
   * explicit `turnId` retires any abandoned prior turn so a new turn never
   * inherits an earlier turn's submit clock (audit UI18).
   */
  begin(
    sessionId: string,
    submittedAt: number = this.dependencies.now(),
    options?: BeginChatTurnOptions
  ): void {
    if (!sessionId) return
    const existing = this.activeTurns.get(sessionId)
    if (existing) {
      if (options?.turnId && existing.turnId && existing.turnId !== options.turnId) {
        this.finish(sessionId, "cancelled")
      } else {
        if (options?.rail && existing.rail === "unknown") existing.rail = options.rail
        return
      }
    }
    const admittedAt = Math.max(submittedAt, this.dependencies.now())
    const turn: ActiveChatTurn = {
      ordinal: ++this.nextOrdinal,
      turnId: options?.turnId,
      rail: options?.rail ?? "unknown",
      submittedAt,
      admittedAt,
    }
    this.activeTurns.set(sessionId, turn)
    this.write("admission", submittedAt, admittedAt)
    this.announce(sessionId, turn, "admitted", admittedAt)
  }

  /** Tag or refine which execution rail owns the active turn (audit UI18). */
  setRail(sessionId: string, rail: string): void {
    const turn = this.activeTurns.get(sessionId)
    if (turn && rail) turn.rail = rail
  }

  /** Execution rail currently owning this session's active turn, if any. */
  getRail(sessionId: string): string | undefined {
    return this.activeTurns.get(sessionId)?.rail
  }

  /** Record the first provider/agent dispatch for this turn. */
  markDispatched(sessionId: string, rail?: string): void {
    const turn = this.activeTurns.get(sessionId)
    if (!turn) return
    if (rail) turn.rail = rail
    if (turn.dispatchedAt !== undefined) return
    turn.dispatchedAt = this.atOrAfter(turn.admittedAt)
    this.write("dispatch", turn.admittedAt, turn.dispatchedAt)
    this.announce(sessionId, turn, "dispatched", turn.dispatchedAt)
  }

  /**
   * Record that the host dropped a retried command as a duplicate
   * (`command_ack { duplicate: true }`, ADR-0127). Written as a zero-length
   * `chat:command-dedupe` range so the PerfHud / renderer collector count how
   * often at-least-once retries actually collide, without needing an active
   * turn — an interrupt or approval can be retried after the turn sealed.
   */
  markCommandDeduped(sessionId: string): void {
    if (!sessionId) return
    const at = this.dependencies.now()
    this.dependencies.measure({ name: "chat:command-dedupe", startTime: at, endTime: at })
  }

  /** Whether the turn is still waiting for its first text; gates a caller's text scan. */
  awaitsFirstText(sessionId: string): boolean {
    const turn = this.activeTurns.get(sessionId)
    return turn !== undefined && turn.firstChunkAt === undefined
  }

  /**
   * Whether first text has arrived in the renderer but has not yet been
   * committed to an open pane's UI store (audit UI01).
   */
  awaitsFirstVisibleCommit(sessionId: string): boolean {
    const turn = this.activeTurns.get(sessionId)
    return turn !== undefined && turn.firstChunkAt !== undefined && !turn.firstTextCommitted
  }

  /**
   * The turn's first assistant text arrived in the renderer (before UI commit).
   * Records `firstChunk` and announces `first_text`, without scheduling the
   * paint frame until {@link markFirstTextCommitted} confirms an open-pane
   * store commit (audit UI01 / N4).
   */
  markFirstTextArrived(sessionId: string): void {
    const turn = this.activeTurns.get(sessionId)
    if (!turn || turn.firstChunkAt !== undefined) return
    const firstChunkAt = this.atOrAfter(turn.submittedAt)
    turn.firstChunkAt = firstChunkAt
    this.write("firstChunk", turn.submittedAt, firstChunkAt)
    this.announce(sessionId, turn, "first_text", firstChunkAt)
  }

  /**
   * The turn's first assistant text was committed to the UI store (audit UI01).
   * Schedules `firstVisibleText` on the next animation frame ONLY when the
   * turn's pane is open and the document is visible; closed panes and hidden
   * documents record an explicit skip reason and never emit a false visible time
   * or `turn.first_visible` trace event (audit N4).
   */
  markFirstTextCommitted(sessionId: string, options?: { paneOpen: boolean }): void {
    const turn = this.activeTurns.get(sessionId)
    if (!turn || turn.firstTextCommitted) return
    if (turn.firstChunkAt === undefined) this.markFirstTextArrived(sessionId)
    turn.firstTextCommitted = true
    if (!(options?.paneOpen ?? this.panes.has(sessionId))) {
      turn.firstVisibleSkippedReason = "no-pane"
      return
    }
    const { requestFrame } = this.dependencies
    if (!requestFrame) {
      turn.firstVisibleSkippedReason = "no-frame"
      return
    }
    if (this.dependencies.isHidden()) {
      turn.firstVisibleSkippedReason = "hidden"
      return
    }
    const committedAt = this.atOrAfter(turn.firstChunkAt ?? turn.submittedAt)
    requestFrame(() => {
      if (this.dependencies.isHidden() || this.dependencies.lastHiddenAt() >= committedAt) {
        turn.firstVisibleSkippedReason = "hidden"
      } else if (!(
        options?.paneOpen ?? [...(this.panes.get(sessionId) ?? [])].some((visible) => visible())
      )) {
        turn.firstVisibleSkippedReason = "no-pane"
      } else {
        const visibleAt = Math.max(committedAt, this.now())
        turn.firstVisibleAt = visibleAt
        this.write("firstVisibleText", turn.submittedAt, visibleAt)
        this.announce(sessionId, turn, "first_visible", visibleAt)
      }
      turn.afterFirstFrame?.()
    })
  }

  /**
   * Convenience wrapper for callers whose text arrival and store commit happen
   * together; streaming paths with a frame coalescer call
   * {@link markFirstTextArrived} at event arrival and
   * {@link markFirstTextCommitted} inside the commit callback (audit UI01).
   */
  markFirstText(sessionId: string, options: { paneOpen?: boolean } = {}): void {
    this.markFirstTextArrived(sessionId)
    this.markFirstTextCommitted(sessionId, { paneOpen: options.paneOpen ?? true })
  }

  /** The stream ended (the terminal event arrived); persistence and settling come after. */
  markStreamEnd(sessionId: string): void {
    const turn = this.activeTurns.get(sessionId)
    if (!turn || turn.streamEndedAt !== undefined) return
    turn.streamEndedAt = this.atOrAfter(turn.submittedAt)
    if (turn.firstChunkAt !== undefined) {
      this.write("responseStream", turn.firstChunkAt, turn.streamEndedAt)
    }
  }

  /** Begin the terminal durable write that makes the rendered turn reload-safe. */
  beginFinalPersistence(sessionId: string): void {
    const turn = this.activeTurns.get(sessionId)
    if (!turn || turn.finalPersistenceStartedAt !== undefined) return
    this.markStreamEnd(sessionId)
    turn.finalPersistenceStartedAt = this.atOrAfter(turn.submittedAt)
  }

  /** Finish the terminal durable write without ending the turn itself. */
  endFinalPersistence(sessionId: string): void {
    const turn = this.activeTurns.get(sessionId)
    if (!turn || turn.finalPersistenceStartedAt === undefined) return
    const endedAt = this.atOrAfter(turn.finalPersistenceStartedAt)
    turn.persistenceDurationMs = Math.max(0, endedAt - turn.finalPersistenceStartedAt)
    this.write("persistence", turn.finalPersistenceStartedAt, endedAt)
    turn.finalPersistenceStartedAt = undefined
  }

  /**
   * Settle the turn exactly once with its outcome. A stream still open ends
   * here, and a persistence still running is closed here.
   */
  finish(
    sessionId: string,
    outcome: ChatTurnPerformanceOutcome,
    options?: FinishChatTurnOptions
  ): void {
    const turn = this.activeTurns.get(sessionId)
    if (!turn) return
    this.markStreamEnd(sessionId)
    const settledAt = this.atOrAfter(turn.submittedAt)
    if (turn.finalPersistenceStartedAt !== undefined) {
      turn.persistenceDurationMs = Math.max(0, settledAt - turn.finalPersistenceStartedAt)
      this.write("persistence", turn.finalPersistenceStartedAt, settledAt)
      turn.finalPersistenceStartedAt = undefined
    }
    this.write("turn", turn.submittedAt, settledAt)
    this.dependencies.measure({
      name: `chat:turn:${outcome}`,
      startTime: turn.submittedAt,
      endTime: settledAt,
    })
    this.activeTurns.delete(sessionId)
    this.announce(sessionId, turn, "settled", settledAt)
    const report = () => this.emitMeasured(turn, outcome, settledAt, options)
    // The durable write can finish before the requested frame. Keep its
    // terminal timestamp, but pair the summary with that same turn’s frame.
    if (
      turn.firstTextCommitted &&
      turn.firstVisibleAt === undefined &&
      !turn.firstVisibleSkippedReason
    ) {
      turn.afterFirstFrame = report
    } else {
      report()
    }
  }

  private emitMeasured(
    turn: ActiveChatTurn,
    outcome: ChatTurnPerformanceOutcome,
    settledAt: number,
    options?: FinishChatTurnOptions
  ): void {
    const hasConsumers =
      this.measuredListeners.size > 0 || typeof this.dependencies.reportMeasured === "function"
    if (!hasConsumers) return
    const hiddenBeforePaint =
      turn.firstVisibleSkippedReason === "hidden" ||
      (turn.firstVisibleAt === undefined && this.dependencies.lastHiddenAt() >= turn.submittedAt)
    const sample: ChatTurnMeasuredSample = {
      rail: turn.rail,
      outcome,
      ...(outcome === "failed"
        ? { failureClass: turnFailureClass(options?.failure ?? { from: "unknown" }) }
        : {}),
      hiddenBeforePaint,
      ...(turn.firstVisibleSkippedReason
        ? { firstVisibleSkippedReason: turn.firstVisibleSkippedReason }
        : {}),
      admissionMs: Math.max(0, Math.round(turn.admittedAt - turn.submittedAt)),
      ...(turn.dispatchedAt !== undefined
        ? { dispatchMs: Math.max(0, Math.round(turn.dispatchedAt - turn.admittedAt)) }
        : {}),
      ...(turn.firstChunkAt !== undefined
        ? { firstChunkMs: Math.max(0, Math.round(turn.firstChunkAt - turn.submittedAt)) }
        : {}),
      ...(turn.firstVisibleAt !== undefined
        ? { firstVisibleTextMs: Math.max(0, Math.round(turn.firstVisibleAt - turn.submittedAt)) }
        : {}),
      ...(turn.firstChunkAt !== undefined && turn.streamEndedAt !== undefined
        ? { responseStreamMs: Math.max(0, Math.round(turn.streamEndedAt - turn.firstChunkAt)) }
        : {}),
      ...(turn.persistenceDurationMs !== undefined
        ? { persistenceMs: Math.max(0, Math.round(turn.persistenceDurationMs)) }
        : {}),
      turnMs: Math.max(0, Math.round(settledAt - turn.submittedAt)),
    }
    for (const listener of this.measuredListeners) {
      try {
        listener(sample)
      } catch {
        // Observers must never cost the turn its settlement.
      }
    }
    try {
      this.dependencies.reportMeasured?.(sample)
    } catch {
      // Telemetry is best-effort.
    }
  }

  private atOrAfter(startTime: number): number {
    return Math.max(startTime, this.dependencies.now())
  }

  private write(phase: ChatTurnPhase, startTime: number, endTime: number): void {
    this.dependencies.measure({ name: CHAT_TURN_PHASES[phase].measure, startTime, endTime })
  }

  private announce(
    sessionId: string,
    turn: ActiveChatTurn,
    milestone: ChatTurnMilestone,
    instant: number
  ): void {
    if (this.milestoneListeners.size === 0) return
    const toEpochMs = this.dependencies.toEpochMs ?? performanceToEpochMs
    const event: ChatTurnMilestoneEvent = {
      sessionId,
      turn: turn.ordinal,
      milestone,
      at: toEpochMs(instant),
      sinceSubmitMs: Math.max(0, Math.round(instant - turn.submittedAt)),
    }
    for (const listener of this.milestoneListeners) {
      try {
        listener(event)
      } catch {
        // A trace consumer must never cost the turn its measures.
      }
    }
  }
}

export const chatTurnPerformance = new ChatTurnPerformanceRecorder()
