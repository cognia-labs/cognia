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
 * - **dispatched**: the runtime said the turn started (`turn.started`), or
 *   sooner, when the turn's first text arrived before its start did;
 * - **first text**: the turn's first main-loop `text-delta`;
 * - **settled**: its one terminal state (`turn.settled`), or the end of a send
 *   that never became a turn (`message.dropped`, a resend that failed).
 *
 * A send is matched to the turn it started by the turn id the dispatcher
 * announced, else by order: a conversation's turns start in the order of its
 * sends, so a start no send named goes to the oldest send its dispatcher has
 * already handed to the runtime (`sending`). A send still being assembled is
 * never matched by order: a turn the desktop starts meanwhile is not its. The
 * rail is the one the dispatcher chose. A turn no send of this process started
 * (a run started on the desktop, or one a previous Host left and recovery
 * settled), and a send that failed before a runtime was chosen, are reported
 * on the `other` rail.
 *
 * Once a send's turn has started, the turn decides its outcome: a dispatcher
 * error after the start is not a second, contradicting end. A turn and a send
 * are each reported once, whatever repeats, except that a send which names an
 * already settled turn id (a member's turn sent again after a Host restart)
 * starts that turn anew.
 *
 * Every report carries a `reportId` derived from the durable identity of the
 * HostState change that ended it, so the Host counts a report it receives
 * twice (a retried call, a replayed commit) once.
 *
 * A turn that never settles is never reported, so the brain also says what it
 * holds in flight (`startHostTurnInFlightReporter`): every 15 s, how many of
 * its sends are accepted, admitted or dispatched and not yet settled, and how
 * long the oldest of each has been in its phase. The Host keeps each brain's
 * latest snapshot and shows them as `cognia_turns_in_flight` and
 * `cognia_turns_in_flight_oldest_seconds`.
 */
import { sha256 } from "@noble/hashes/sha2.js"
import { utf8ToBytes } from "@noble/hashes/utils.js"
import { loggers } from "@cognia/logging"

import {
  registerHostTurnReportDropCountsProvider,
  type HostTurnReportDropCounts,
} from "@/lib/perf/renderer-collector"
import {
  turnFailureClass,
  type TurnFailureClass,
  type TurnFailureSource,
} from "@/lib/perf/turn-failure-class"
import type { Transport } from "@/lib/tauri/transport-types"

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
  /**
   * A UUID derived from the durable identity of the change that ended the
   * turn; the Host records a report id once.
   */
  reportId: string
  /** Matches the early `HostTurnDispatchReport.reportId` when already emitted (F08). */
  dispatchReportId?: string
  rail: HostTurnRail
  outcome: HostTurnOutcome
  /** Exactly when `outcome` is `failed`. */
  failureClass?: TurnFailureClass
  phases: HostTurnPhases
}

/** Early dispatch observation emitted immediately on `started()` so the 500 ms dispatch SLI is never delayed (F08). */
export interface HostTurnDispatchReport {
  reportId: string
  rail: HostTurnRail
  acceptedToAdmittedMs?: number
  admittedToDispatchedMs?: number
  acceptedToDispatchedMs: number
}

/** The phases a send in flight is in, in order (Rust `IN_FLIGHT_PHASES`). */
export const HOST_TURN_IN_FLIGHT_PHASES = ["accepted", "admitted", "dispatched"] as const
export type HostTurnInFlightPhaseName = (typeof HOST_TURN_IN_FLIGHT_PHASES)[number]

/** Sends in one phase and how long the oldest has been in it. */
export interface HostTurnInFlightPhase {
  count: number
  oldestMs: number
}

/** The `host_turn_observe` `inFlight` payload; Rust refuses any other shape. */
export interface HostTurnInFlightSnapshot {
  /** A UUID drawn once per observer, so per brain process. */
  reporterId: string
  /** Increases with every snapshot; the Host ignores one older than it holds. */
  sequence: number
  /** An empty phase is absent; none is the brain holding nothing in flight. */
  phases: Partial<Record<HostTurnInFlightPhaseName, HostTurnInFlightPhase>>
}

/** What an observer holds in flight at `at`, on its monotonic clock. */
export interface HostTurnInFlight {
  at: number
  /** Per non-empty phase: how many, and when the oldest entered it. */
  phases: Partial<Record<HostTurnInFlightPhaseName, { count: number; since: number }>>
}

export interface HostTurnDispatch {
  rail: DispatchedHostTurnRail
  /** The turn id the send will run as, when the dispatcher knows it. */
  turnId?: string
}

export interface HostTurnObserver {
  /** A paired device's send was durably accepted. */
  accepted(actionId: string, sessionId: string): void
  /** The Host began dispatching a send; only the first attempt counts. */
  admitted(actionId: string, sessionId: string): void
  /**
   * The dispatcher chose (or revised) the send's runtime while it assembles
   * the send, and the turn id it will run as when known.
   */
  dispatching(actionId: string, dispatch: HostTurnDispatch): void
  /**
   * The dispatcher is handing the send to its runtime now. From here a start
   * no send named may be this send's turn.
   */
  sending(actionId: string, dispatch: HostTurnDispatch): void
  /** The runtime started a turn (an applied `turn.started`). */
  started(sessionId: string, turnId: string): void
  /** A main-loop text delta of a turn. */
  text(sessionId: string, turnId: string): void
  /**
   * A turn's one terminal state (an applied `turn.settled`). `identity` names
   * the durable HostState change that settled it.
   */
  settled(
    sessionId: string,
    turnId: string,
    outcome: HostTurnOutcome,
    failure: TurnFailureSource | undefined,
    identity: string
  ): void
  /**
   * A send that ended without a turn of its own settling: it failed.
   * `identity` names the durable change (or attempt) that ended it.
   */
  sendEnded(actionId: string, failure: TurnFailureSource, identity: string): void
  /**
   * The sends it tracks that have not ended, by phase: dispatched once its turn
   * started (or its first text arrived), else admitted, else accepted.
   */
  inFlight(): HostTurnInFlight
  /** Sends and turns waiting on their end, for tests. */
  tracked(): number
}

interface TrackedSend {
  actionId: string
  sessionId: string
  acceptedAt?: number
  admittedAt?: number
  rail?: DispatchedHostTurnRail
  /** The dispatcher handed the send to its runtime. */
  sent?: boolean
  expectedTurnId?: string
  turnId?: string
  dispatchedAt?: number
  dispatchReportId?: string
  firstTextAt?: number
}

export interface HostTurnObserverOptions {
  /** Milliseconds, monotonic. */
  now?: () => number
  report?: (report: HostTurnReport) => void
  /** Called immediately when a send with an accept timestamp reaches dispatch (F08). */
  reportDispatch?: (dispatch: HostTurnDispatchReport) => void
  /** Sends kept waiting for their end; the oldest go first past it. */
  maxTracked?: number
}

export const MAX_TRACKED_HOST_TURNS = 4_096

/** The Host refuses a phase longer than a week (Rust `MAX_PHASE_MS`). */
const MAX_PHASE_MS = 7 * 24 * 3_600_000

/** The one method a report needs; called on its transport, never detached. */
export type HostTurnReportTransport = Pick<Transport, "call">

/**
 * A deterministic UUID (RFC 9562 version 8) for a report identity: the first
 * 122 bits of its SHA-256 with the version and variant bits set. The identity
 * itself never leaves the brain.
 */
export function hostTurnReportId(identity: string): string {
  const bytes = sha256(utf8ToBytes(`cognia.host-turn-report\u001f${identity}`)).slice(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x80
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  let hex = ""
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * The transport of the Host this brain runs for. A headless brain's process
 * transport is its Host's service plane. A desktop brain is its own machine's
 * Host, but its process transport follows a selected remote Host and refuses
 * service-only commands while one is selected, so it reports over local IPC.
 */
async function brainHostTransport(): Promise<HostTurnReportTransport> {
  const [{ isTauri }, instance] = await Promise.all([
    import("@/lib/platform/detect"),
    import("@/lib/tauri/transport-instance"),
  ])
  return isTauri() ? instance.localTransport : instance.transport
}

const FAILURE_LOG_INTERVAL_MS = 60_000
const failureLog = new Map<string, { loggedAt: number; suppressed: number }>()

const LOST_MESSAGES = {
  report: "[host-turn] a turn report did not reach the Host; its turn is not counted",
  inFlight:
    "[host-turn] an in-flight snapshot did not reach the Host; its gauges keep the previous one",
  dispatch:
    "[host-turn] a turn dispatch report did not reach the Host; dispatch SLI waits for settle",
} as const

export type { HostTurnReportDropCounts }

const dropCounts: HostTurnReportDropCounts = {
  report: 0,
  inFlight: 0,
  dispatch: 0,
  byReason: {},
}

/** Snapshot of failed/dropped `host_turn_observe` deliveries since boot (F07). */
export function hostTurnReportDropCounts(): HostTurnReportDropCounts {
  return {
    report: dropCounts.report,
    inFlight: dropCounts.inFlight,
    dispatch: dropCounts.dispatch,
    byReason: { ...dropCounts.byReason },
  }
}

registerHostTurnReportDropCountsProvider(hostTurnReportDropCounts)

/** A lost report is counted and logged once a minute per kind and reason, never thrown. */
function noteReportFailure(kind: keyof typeof LOST_MESSAGES, error: unknown): void {
  const code =
    error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined
  const message = error instanceof Error ? error.message : String(error)
  const reason = code ?? message
  dropCounts[kind] += 1
  if (Object.keys(dropCounts.byReason).length < 64 || Object.hasOwn(dropCounts.byReason, reason)) {
    dropCounts.byReason[reason] = (dropCounts.byReason[reason] ?? 0) + 1
  }
  const key = `${kind}\u001f${reason}`
  const at = Date.now()
  const seen = failureLog.get(key)
  if (seen && at - seen.loggedAt < FAILURE_LOG_INTERVAL_MS) {
    seen.suppressed += 1
    return
  }
  if (!seen && failureLog.size >= 32) failureLog.delete(failureLog.keys().next().value as string)
  loggers.sync.warn(LOST_MESSAGES[kind], {
    reason,
    ...(seen?.suppressed ? { alsoLostSinceLastLog: seen.suppressed } : {}),
  })
  failureLog.set(key, { loggedAt: at, suppressed: 0 })
}

/**
 * Fire-and-forget: a metric never blocks or fails a turn. The report's id is
 * its idempotency key, so a transport retry is still counted once.
 */
export function reportHostTurn(
  report: HostTurnReport,
  transport?: HostTurnReportTransport
): Promise<void> {
  return Promise.resolve()
    .then(async () => transport ?? (await brainHostTransport()))
    .then((target) =>
      target.call("host_turn_observe", { report }, { idempotencyKey: report.reportId })
    )
    .then(
      () => undefined,
      (error: unknown) => noteReportFailure("report", error)
    )
}

/**
 * Fire-and-forget, like a turn report. A snapshot names itself by its brain
 * and sequence, so a transport retry is one call; one that arrives after a
 * later snapshot is ignored by the Host.
 */
export function reportHostTurnInFlight(
  snapshot: HostTurnInFlightSnapshot,
  transport?: HostTurnReportTransport
): Promise<void> {
  return Promise.resolve()
    .then(async () => transport ?? (await brainHostTransport()))
    .then((target) =>
      target.call(
        "host_turn_observe",
        { inFlight: snapshot },
        {
          idempotencyKey: hostTurnReportId(
            `in-flight\u001f${snapshot.reporterId}\u001f${snapshot.sequence}`
          ),
        }
      )
    )
    .then(
      () => undefined,
      (error: unknown) => noteReportFailure("inFlight", error)
    )
}

/** Fire-and-forget early dispatch report when a turn starts (F08). */
export function reportHostTurnDispatch(
  dispatch: HostTurnDispatchReport,
  transport?: HostTurnReportTransport
): Promise<void> {
  return Promise.resolve()
    .then(async () => transport ?? (await brainHostTransport()))
    .then((target) =>
      target.call("host_turn_observe", { dispatch }, { idempotencyKey: dispatch.reportId })
    )
    .then(
      () => undefined,
      (error: unknown) => noteReportFailure("dispatch", error)
    )
}

export function __resetHostTurnReportFailuresForTesting(): void {
  failureLog.clear()
  dropCounts.report = 0
  dropCounts.inFlight = 0
  dropCounts.dispatch = 0
  dropCounts.byReason = {}
}

const turnKey = (sessionId: string, turnId: string) => `${sessionId}\u001f${turnId}`

/** A set that forgets its oldest entries past `limit`. */
function boundedSet(limit: number) {
  const entries = new Set<string>()
  return {
    has: (key: string) => entries.has(key),
    add(key: string) {
      entries.delete(key)
      entries.add(key)
      if (entries.size > limit) entries.delete(entries.values().next().value as string)
    },
    delete: (key: string) => entries.delete(key),
  }
}

export function createHostTurnObserver(options: HostTurnObserverOptions = {}): HostTurnObserver {
  const now = options.now ?? (() => performance.now())
  const report =
    options.report ??
    ((value: HostTurnReport) => {
      void reportHostTurn(value)
    })
  const reportDispatch: ((dispatch: HostTurnDispatchReport) => void) | null =
    options.reportDispatch ??
    (options.report
      ? null
      : (value: HostTurnDispatchReport) => {
          void reportHostTurnDispatch(value)
        })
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

  /** An unbound send that named `turnId` as the turn it will run as. */
  const sendExpecting = (sessionId: string, turnId: string): TrackedSend | undefined => {
    for (const send of sends.values()) {
      if (send.sessionId === sessionId && send.turnId === undefined) {
        if (send.expectedTurnId === turnId) return send
      }
    }
    return undefined
  }

  /** By order: the oldest send already handed to its runtime that named no turn. */
  const sendByOrder = (sessionId: string): TrackedSend | undefined => {
    for (const send of sends.values()) {
      if (
        send.sessionId === sessionId &&
        send.turnId === undefined &&
        send.expectedTurnId === undefined &&
        send.sent === true &&
        send.admittedAt !== undefined
      ) {
        return send
      }
    }
    return undefined
  }

  const announce = (actionId: string, dispatch: HostTurnDispatch, sent: boolean) => {
    const send = sends.get(actionId)
    if (!send) return
    // Lock rail once early dispatch has been emitted so settled reports match it (F08).
    if (send.dispatchReportId === undefined) send.rail = dispatch.rail
    if (sent) send.sent = true
    if (dispatch.turnId && send.turnId === undefined) send.expectedTurnId = dispatch.turnId
  }

  const emitEarlyDispatch = (send: TrackedSend) => {
    if (!reportDispatch) return
    if (send.dispatchReportId !== undefined) return
    if (send.acceptedAt === undefined || send.dispatchedAt === undefined) return
    const accepted = send.acceptedAt
    const admitted = send.admittedAt !== undefined ? Math.max(accepted, send.admittedAt) : undefined
    const dispatched = Math.max(admitted ?? accepted, send.dispatchedAt)
    const dispatchId = hostTurnReportId(`dispatch\u001f${send.actionId}`)
    send.dispatchReportId = dispatchId
    reportDispatch({
      reportId: dispatchId,
      rail: send.rail ?? "other",
      ...(admitted !== undefined
        ? {
            acceptedToAdmittedMs: admitted - accepted,
            admittedToDispatchedMs: dispatched - admitted,
          }
        : {}),
      acceptedToDispatchedMs: dispatched - accepted,
    })
  }

  const finish = (
    send: TrackedSend | undefined,
    outcome: HostTurnOutcome,
    failure: TurnFailureSource | undefined,
    identity: string
  ) => {
    const settledAt = now()
    const phases: HostTurnPhases = {}
    if (send) {
      // The instants in their order, none before the one it follows, so the
      // phases add up and keep that order however the events arrived (the
      // Host refuses a report whose phases contradict each other).
      let floor = -Infinity
      const inOrder = (at: number | undefined) => {
        if (at === undefined) return undefined
        floor = Math.max(floor, at)
        return floor
      }
      const accepted = inOrder(send.acceptedAt)
      const admitted = inOrder(send.admittedAt)
      const dispatched = inOrder(send.dispatchedAt)
      const firstText = inOrder(send.firstTextAt)
      const settled = inOrder(settledAt)
      const span = (from?: number, to?: number) =>
        from === undefined || to === undefined ? undefined : to - from
      const entries: Array<[keyof HostTurnPhases, number | undefined]> = [
        ["acceptedToAdmittedMs", span(accepted, admitted)],
        ["admittedToDispatchedMs", span(admitted, dispatched)],
        ["acceptedToDispatchedMs", span(accepted, dispatched)],
        ["acceptedToFirstTextMs", span(accepted, firstText)],
        ["acceptedToSettledMs", span(accepted, settled)],
      ]
      for (const [name, value] of entries) if (value !== undefined) phases[name] = value
      sends.delete(send.actionId)
      reported.add(send.actionId)
    }
    report({
      reportId: hostTurnReportId(identity),
      ...(send?.dispatchReportId ? { dispatchReportId: send.dispatchReportId } : {}),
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
      announce(actionId, dispatch, false)
    },

    sending(actionId, dispatch) {
      announce(actionId, dispatch, true)
    },

    started(sessionId, turnId) {
      const key = turnKey(sessionId, turnId)
      const at = now()
      const own = sendOfTurn(sessionId, turnId)
      if (own) {
        // Its first text arrived first: the turn was running by then.
        if (own.dispatchedAt === undefined) {
          own.dispatchedAt = Math.min(at, own.firstTextAt ?? at)
          emitEarlyDispatch(own)
        }
        return
      }
      const expecting = sendExpecting(sessionId, turnId)
      if (reported.has(key)) {
        // A late start of a turn already settled says nothing new, unless a
        // send names this turn id: then it is that turn started again.
        if (!expecting) return
        reported.delete(key)
      }
      const bound = expecting ?? sendByOrder(sessionId)
      if (!bound) return
      bound.turnId = turnId
      bound.dispatchedAt = at
      emitEarlyDispatch(bound)
    },

    text(sessionId, turnId) {
      const key = turnKey(sessionId, turnId)
      let send = sendOfTurn(sessionId, turnId)
      if (!send) {
        // The start may arrive after the text (including after a restart resend
        // that reuses `turnId`): a send that explicitly named the turn reopens
        // its dedupe key and binds immediately (audit UI20).
        const expecting = sendExpecting(sessionId, turnId)
        if (expecting) {
          reported.delete(key)
          send = expecting
          send.turnId = turnId
        }
      }
      if (send && send.firstTextAt === undefined) {
        send.firstTextAt = now()
        if (send.dispatchedAt === undefined) {
          send.dispatchedAt = send.firstTextAt
          emitEarlyDispatch(send)
        }
      }
    },

    settled(sessionId, turnId, outcome, failure, identity) {
      const key = turnKey(sessionId, turnId)
      const expecting = sendExpecting(sessionId, turnId)
      // A resent send that explicitly named `turnId` must settle even if an
      // earlier orphan with the same turn id was already reported, otherwise
      // the refusal is swallowed and the send leaks into `inFlight` (audit UI20).
      if (reported.has(key) && !expecting) return
      reported.add(key)
      // A turn that settles without a start (refused before it ran) still
      // ends the send that named it.
      finish(sendOfTurn(sessionId, turnId) ?? expecting, outcome, failure, identity)
    },

    sendEnded(actionId, failure, identity) {
      if (reported.has(actionId)) return
      const send = sends.get(actionId)
      // Its turn started: that turn's own terminal state is the outcome.
      if (send?.turnId !== undefined) return
      if (send?.expectedTurnId) reported.add(turnKey(send.sessionId, send.expectedTurnId))
      if (!send) reported.add(actionId)
      finish(send, "failed", failure, identity)
    },

    inFlight() {
      const at = now()
      const phases: HostTurnInFlight["phases"] = {}
      const add = (phase: HostTurnInFlightPhaseName, since: number) => {
        const held = phases[phase]
        if (held) {
          held.count += 1
          held.since = Math.min(held.since, since)
        } else {
          phases[phase] = { count: 1, since }
        }
      }
      for (const send of sends.values()) {
        const dispatchedAt = send.dispatchedAt ?? send.firstTextAt
        if (dispatchedAt !== undefined) add("dispatched", dispatchedAt)
        else if (send.admittedAt !== undefined) add("admitted", send.admittedAt)
        else if (send.acceptedAt !== undefined) add("accepted", send.acceptedAt)
      }
      return { at, phases }
    },

    tracked() {
      return sends.size
    },
  }
}

/** The brain's one observer: its service and its dispatcher share it. */
export const hostTurnObserver: HostTurnObserver = createHostTurnObserver()

export const HOST_TURN_IN_FLIGHT_INTERVAL_MS = 15_000
/**
 * A snapshot the Host could extrapolate (same counts, same oldest sends) is
 * still sent this often, well inside the Host's 60 s expiry (Rust
 * `IN_FLIGHT_TTL`), so a brain that is alive never drops out.
 */
export const HOST_TURN_IN_FLIGHT_REFRESH_MS = 30_000

export interface HostTurnInFlightReporterOptions {
  observer?: HostTurnObserver
  report?: (snapshot: HostTurnInFlightSnapshot) => void
  intervalMs?: number
  refreshMs?: number
  /** Called detached, never as a method. */
  setIntervalFn?: (callback: () => void, ms: number) => unknown
  clearIntervalFn?: (handle: unknown) => void
  /** Defaults to a random UUID per observer. */
  reporterId?: string
}

interface InFlightReporterState {
  reporterId: string
  sequence: number
  users: number
  stop: (() => void) | null
  last?: { key: string; at: number; empty: boolean }
}

/** One reporter per observer, however many services start it. */
const inFlightReporters = new WeakMap<HostTurnObserver, InFlightReporterState>()

/** Counts and the oldest sends' instants: what the Host cannot extrapolate. */
const inFlightKey = (phases: HostTurnInFlight["phases"]) =>
  HOST_TURN_IN_FLIGHT_PHASES.map((phase) => {
    const held = phases[phase]
    return held ? `${held.count}@${held.since}` : "-"
  }).join("|")

/**
 * Report what `observer` holds in flight until the returned stop is called.
 * A snapshot goes out when the counts or the oldest send of a phase changed,
 * at least every `refreshMs` while anything is in flight, and once more when
 * the last send ends; an idle brain sends nothing. The brain's id and sequence
 * outlive a stop, so a service started again continues them.
 */
export function startHostTurnInFlightReporter(
  options: HostTurnInFlightReporterOptions = {}
): () => void {
  const observer = options.observer ?? hostTurnObserver
  let state = inFlightReporters.get(observer)
  if (!state) {
    state = {
      reporterId: options.reporterId ?? crypto.randomUUID(),
      sequence: 0,
      users: 0,
      stop: null,
    }
    inFlightReporters.set(observer, state)
  }
  const held = state
  held.users += 1
  if (!held.stop) {
    const report =
      options.report ??
      ((snapshot: HostTurnInFlightSnapshot) => {
        void reportHostTurnInFlight(snapshot)
      })
    const refreshMs = options.refreshMs ?? HOST_TURN_IN_FLIGHT_REFRESH_MS
    const tick = () => {
      const { at, phases } = observer.inFlight()
      const empty = HOST_TURN_IN_FLIGHT_PHASES.every((phase) => phases[phase] === undefined)
      if (empty && (held.last === undefined || held.last.empty)) return
      const key = inFlightKey(phases)
      if (held.last && held.last.key === key && at - held.last.at < refreshMs) return
      const sent: HostTurnInFlightSnapshot["phases"] = {}
      for (const phase of HOST_TURN_IN_FLIGHT_PHASES) {
        const value = phases[phase]
        if (value) {
          const oldestMs = Math.min(MAX_PHASE_MS, Math.max(0, Math.round(at - value.since)))
          sent[phase] = { count: value.count, oldestMs }
        }
      }
      held.sequence += 1
      held.last = { key, at, empty }
      report({ reporterId: held.reporterId, sequence: held.sequence, phases: sent })
    }
    const schedule =
      options.setIntervalFn ?? ((callback: () => void, ms: number) => setInterval(callback, ms))
    const cancel =
      options.clearIntervalFn ??
      ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>))
    const handle = schedule(tick, options.intervalMs ?? HOST_TURN_IN_FLIGHT_INTERVAL_MS)
    held.stop = () => cancel(handle)
  }
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    held.users -= 1
    if (held.users === 0 && held.stop) {
      held.stop()
      held.stop = null
    }
  }
}
