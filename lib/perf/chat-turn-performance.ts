import { measureRange } from "./perf-marker"

export type ChatTurnPerformanceOutcome = "completed" | "failed" | "cancelled"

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
 * - `firstChunk`: submitted → the first assistant text arrived.
 * - `firstVisibleText`: submitted → the first animation frame after that
 *   text was committed, the moment it can first be seen. Tool calls,
 *   reasoning and status frames never count as a response.
 * - `responseStream`: first text → the stream ended, without the final
 *   durable write that follows it.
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
}

interface ActiveChatTurn {
  submittedAt: number
  admittedAt: number
  dispatchedAt?: number
  firstChunkAt?: number
  streamEndedAt?: number
  finalPersistenceStartedAt?: number
}

function performanceNow(): number {
  return typeof performance === "undefined" ? 0 : performance.now()
}

/** Tracks when the document last went hidden; one listener for the page. */
let documentHiddenAt = Number.NEGATIVE_INFINITY
if (typeof document !== "undefined") {
  if (document.visibilityState === "hidden") documentHiddenAt = performanceNow()
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") documentHiddenAt = performanceNow()
  })
}

const DEFAULT_DEPENDENCIES: ChatTurnPerformanceDependencies = {
  now: performanceNow,
  measure: ({ name, startTime, endTime }) => measureRange(name, startTime, endTime),
  requestFrame:
    typeof requestAnimationFrame === "function"
      ? (callback) => {
          requestAnimationFrame(() => callback())
        }
      : null,
  isHidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
  lastHiddenAt: () => documentHiddenAt,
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

  constructor(
    private readonly dependencies: ChatTurnPerformanceDependencies = DEFAULT_DEPENDENCIES
  ) {}

  /** The recorder's clock: what a caller passes to {@link begin} as the submit time. */
  now(): number {
    return this.dependencies.now()
  }

  /**
   * The turn was admitted. `submittedAt` is when the user sent it (taken at
   * the send entry, before any queue or lease wait). Re-entry keeps the
   * original turn.
   */
  begin(sessionId: string, submittedAt: number = this.dependencies.now()): void {
    if (!sessionId || this.activeTurns.has(sessionId)) return
    const admittedAt = Math.max(submittedAt, this.dependencies.now())
    this.activeTurns.set(sessionId, { submittedAt, admittedAt })
    this.write("admission", submittedAt, admittedAt)
  }

  /** Record the first provider/agent dispatch for this turn. */
  markDispatched(sessionId: string): void {
    const turn = this.activeTurns.get(sessionId)
    if (!turn || turn.dispatchedAt !== undefined) return
    turn.dispatchedAt = this.atOrAfter(turn.admittedAt)
    this.write("dispatch", turn.admittedAt, turn.dispatchedAt)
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
   * The turn's first assistant text was committed. Records the first chunk
   * now and the first visible text on the next animation frame. A hidden
   * document paints nothing, so a turn whose text arrived while hidden, or
   * that went hidden before the frame, has no first-visible time.
   */
  markFirstText(sessionId: string): void {
    const turn = this.activeTurns.get(sessionId)
    if (!turn || turn.firstChunkAt !== undefined) return
    const firstChunkAt = this.atOrAfter(turn.submittedAt)
    turn.firstChunkAt = firstChunkAt
    this.write("firstChunk", turn.submittedAt, firstChunkAt)
    const { requestFrame } = this.dependencies
    if (!requestFrame || this.dependencies.isHidden()) return
    requestFrame(() => {
      if (this.dependencies.lastHiddenAt() >= firstChunkAt) return
      this.write("firstVisibleText", turn.submittedAt, Math.max(firstChunkAt, this.now()))
    })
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
    this.write("persistence", turn.finalPersistenceStartedAt, endedAt)
    turn.finalPersistenceStartedAt = undefined
  }

  /**
   * Settle the turn exactly once with its outcome. A stream still open ends
   * here, and a persistence still running is closed here.
   */
  finish(sessionId: string, outcome: ChatTurnPerformanceOutcome): void {
    const turn = this.activeTurns.get(sessionId)
    if (!turn) return
    this.markStreamEnd(sessionId)
    const settledAt = this.atOrAfter(turn.submittedAt)
    if (turn.finalPersistenceStartedAt !== undefined) {
      this.write("persistence", turn.finalPersistenceStartedAt, settledAt)
    }
    this.write("turn", turn.submittedAt, settledAt)
    this.dependencies.measure({
      name: `chat:turn:${outcome}`,
      startTime: turn.submittedAt,
      endTime: settledAt,
    })
    this.activeTurns.delete(sessionId)
  }

  private atOrAfter(startTime: number): number {
    return Math.max(startTime, this.dependencies.now())
  }

  private write(phase: ChatTurnPhase, startTime: number, endTime: number): void {
    this.dependencies.measure({ name: CHAT_TURN_PHASES[phase].measure, startTime, endTime })
  }
}

export const chatTurnPerformance = new ChatTurnPerformanceRecorder()
