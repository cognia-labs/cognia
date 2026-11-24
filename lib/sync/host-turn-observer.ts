/**
 * Times the chat turns a Host brain runs and reports each one once, when it
 * settles, through `host_turn_observe` (ADR-0259 §7). Rust turns the reports
 * into `cognia_turns_total` and `cognia_turn_phase_seconds` on `/metrics`.
 *
 * Every time is on this brain's monotonic clock:
 *
 * - **accepted**: the HostState service committed a paired device's
 *   `message.enqueue` (`host-state-service.ts`, `submit`);
 * - **admitted**: the service began dispatching it to a runtime (the first
 *   attempt; a redrive or a resend after a restart has no accept time);
 * - **dispatched**: the runtime said the turn started (`turn.started`);
 * - **first text**: the turn's first main-loop `text-delta`;
 * - **settled**: its one terminal state (`turn.settled`), or the end of a send
 *   that never became a turn (`message.dropped`, a resend that failed).
 *
 * A send is matched to the turn it started by the turn id the dispatcher
 * announced, else by order: a conversation's turns start in the order of its
 * sends. The rail is the one the dispatcher chose. A turn no send of this
 * process started (a run started on the desktop, or one a previous Host left
 * and recovery settled), and a send that failed before a runtime was chosen,
 * are reported on the `other` rail. A turn and a send are each reported once,
 * whatever repeats.
 */
import {
  turnFailureClass,
  type TurnFailureClass,
  type TurnFailureSource,
} from "@/lib/perf/turn-failure-class"

/** Which runtime ran the turn. */
export type HostTurnRail = "builtin" | "member-chat" | "member-agent" | "other"
export type DispatchedHostTurnRail = Exclude<HostTurnRail, "other">
export type HostTurnOutcome = "completed" | "failed" | "cancelled"

export interface HostTurnPhases {
  acceptedToAdmittedMs?: number
  admittedToDispatchedMs?: number
  acceptedToDispatchedMs?: number
  acceptedToFirstTextMs?: number
  acceptedToSettledMs?: number
}

/** The `host_turn_observe` payload; Rust refuses any other shape. */
export interface HostTurnReport {
  rail: HostTurnRail
  outcome: HostTurnOutcome
  /** Exactly when `outcome` is `failed`. */
  failureClass?: TurnFailureClass
  phases: HostTurnPhases
}

export interface HostTurnObserver {
  /** A paired device's send was durably accepted. */
  accepted(actionId: string, sessionId: string): void
  /** The Host began dispatching a send; only the first attempt counts. */
  admitted(actionId: string, sessionId: string): void
  /** The dispatcher chose the send's runtime, and the turn id it will run as when known. */
  dispatching(actionId: string, dispatch: { rail: DispatchedHostTurnRail; turnId?: string }): void
  /** The runtime started a turn (an applied `turn.started`). */
  started(sessionId: string, turnId: string): void
  /** A main-loop text delta of a turn. */
  text(sessionId: string, turnId: string): void
  /** A turn's one terminal state (an applied `turn.settled`). */
  settled(
    sessionId: string,
    turnId: string,
    outcome: HostTurnOutcome,
    failure?: TurnFailureSource
  ): void
  /** A send that ended without a turn of its own settling: it failed. */
  sendEnded(actionId: string, failure: TurnFailureSource): void
  /** Sends and turns waiting on their end, for tests. */
  tracked(): number
}

interface TrackedSend {
  actionId: string
  sessionId: string
  acceptedAt?: number
  admittedAt?: number
  rail?: DispatchedHostTurnRail
  expectedTurnId?: string
  turnId?: string
  dispatchedAt?: number
  firstTextAt?: number
}

export interface HostTurnObserverOptions {
  /** Milliseconds, monotonic. */
  now?: () => number
  report?: (report: HostTurnReport) => void
  /** Sends kept waiting for their end; the oldest go first past it. */
  maxTracked?: number
}

export const MAX_TRACKED_HOST_TURNS = 4_096

type CommandCall = <T>(name: string, args?: Record<string, unknown>) => Promise<T>

/**
 * Fire-and-forget: a metric never blocks or fails a turn. The transport is
 * loaded on first use, as the HostState service loads it.
 */
export function reportHostTurn(report: HostTurnReport, call?: CommandCall): void {
  void Promise.resolve()
    .then(async () => call ?? (await import("@/lib/tauri")).transport.call)
    .then((send) => send("host_turn_observe", { report }))
    .catch(() => undefined)
}

const turnKey = (sessionId: string, turnId: string) => `${sessionId}\u001f${turnId}`

/** A set that forgets its oldest entries past `limit`. */
function boundedSet(limit: number) {
  const entries = new Set<string>()
  return {
    has: (key: string) => entries.has(key),
    add(key: string) {
      entries.add(key)
      if (entries.size > limit) entries.delete(entries.values().next().value as string)
    },
  }
}

export function createHostTurnObserver(options: HostTurnObserverOptions = {}): HostTurnObserver {
  const now = options.now ?? (() => performance.now())
  const report = options.report ?? ((value: HostTurnReport) => reportHostTurn(value))
  const limit = options.maxTracked ?? MAX_TRACKED_HOST_TURNS
  /** By action id, in the order they were first seen. */
  const sends = new Map<string, TrackedSend>()
  /** Action ids and turn keys already reported. */
  const reported = boundedSet(limit * 2)

  const track = (actionId: string, sessionId: string): TrackedSend | null => {
    if (reported.has(actionId)) return null
    let send = sends.get(actionId)
    if (!send) {
      send = { actionId, sessionId }
      sends.set(actionId, send)
      if (sends.size > limit) sends.delete(sends.keys().next().value as string)
    }
    return send
  }

  const sendOfTurn = (sessionId: string, turnId: string): TrackedSend | undefined => {
    for (const send of sends.values()) {
      if (send.sessionId === sessionId && send.turnId === turnId) return send
    }
    return undefined
  }

  const finish = (
    send: TrackedSend | undefined,
    outcome: HostTurnOutcome,
    failure: TurnFailureSource | undefined
  ) => {
    const settledAt = now()
    const phases: HostTurnPhases = {}
    if (send) {
      const span = (from?: number, to?: number) =>
        from === undefined || to === undefined ? undefined : Math.max(0, to - from)
      const entries: Array<[keyof HostTurnPhases, number | undefined]> = [
        ["acceptedToAdmittedMs", span(send.acceptedAt, send.admittedAt)],
        ["admittedToDispatchedMs", span(send.admittedAt, send.dispatchedAt)],
        ["acceptedToDispatchedMs", span(send.acceptedAt, send.dispatchedAt)],
        ["acceptedToFirstTextMs", span(send.acceptedAt, send.firstTextAt)],
        ["acceptedToSettledMs", span(send.acceptedAt, settledAt)],
      ]
      for (const [name, value] of entries) if (value !== undefined) phases[name] = value
      sends.delete(send.actionId)
      reported.add(send.actionId)
    }
    report({
      rail: send?.rail ?? "other",
      outcome,
      ...(outcome === "failed"
        ? { failureClass: turnFailureClass(failure ?? { from: "unknown" }) }
        : {}),
      phases,
    })
  }

  return {
    accepted(actionId, sessionId) {
      const send = track(actionId, sessionId)
      if (send && send.acceptedAt === undefined) send.acceptedAt = now()
    },

    admitted(actionId, sessionId) {
      const send = track(actionId, sessionId)
      if (send && send.admittedAt === undefined) send.admittedAt = now()
    },

    dispatching(actionId, dispatch) {
      const send = sends.get(actionId)
      if (!send) return
      send.rail = dispatch.rail
      if (dispatch.turnId && send.turnId === undefined) send.expectedTurnId = dispatch.turnId
    },

    started(sessionId, turnId) {
      if (reported.has(turnKey(sessionId, turnId)) || sendOfTurn(sessionId, turnId)) return
      let bound: TrackedSend | undefined
      for (const send of sends.values()) {
        if (send.sessionId !== sessionId || send.turnId !== undefined) continue
        if (send.expectedTurnId === turnId) {
          bound = send
          break
        }
        // By order: the oldest dispatched send that named no other turn.
        if (!bound && send.admittedAt !== undefined && send.expectedTurnId === undefined) {
          bound = send
        }
      }
      if (!bound) return
      bound.turnId = turnId
      bound.dispatchedAt = now()
    },

    text(sessionId, turnId) {
      const send = sendOfTurn(sessionId, turnId)
      if (send && send.firstTextAt === undefined) send.firstTextAt = now()
    },

    settled(sessionId, turnId, outcome, failure) {
      const key = turnKey(sessionId, turnId)
      if (reported.has(key)) return
      reported.add(key)
      finish(sendOfTurn(sessionId, turnId), outcome, failure)
    },

    sendEnded(actionId, failure) {
      if (reported.has(actionId)) return
      const send = sends.get(actionId)
      if (send?.turnId) reported.add(turnKey(send.sessionId, send.turnId))
      if (!send) reported.add(actionId)
      finish(send, "failed", failure)
    },

    tracked() {
      return sends.size
    },
  }
}

/** The brain's one observer: its service and its dispatcher share it. */
export const hostTurnObserver: HostTurnObserver = createHostTurnObserver()
