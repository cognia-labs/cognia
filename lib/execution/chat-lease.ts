/**
 * Foreground-chat admission glue.
 *
 * Foreground chat turns go through the `sendPrompt` IPC (fire-and-forget),
 * NOT `runAndCaptureAssistantReply`, so the run-and-capture chokepoint never
 * sees them. This module gives a chat turn a broker lease for its lifetime so
 * the global ExecutionBroker counts chat occupancy alongside the headless legs
 * (and the execution panel can observe / cancel a chat turn).
 *
 * Lifecycle: `acquireChatLease` is called by `use-agent-chat`'s `send()` right
 * before the turn flips to `streaming`. The lease is released by a single
 * store-subscription watcher when the session leaves an active state
 * (`streaming` / `awaiting_approval`) — which covers every settle path
 * (session_ended, error, interrupt, external-agent completion) without having
 * to hook each one. A broker-side cancel aborts `lease.signal`, which we bridge
 * to `interruptSession` so the turn actually stops.
 */

import { ExecutionAbortError, getExecutionBroker } from "./broker"
import type { ExecutionBroker } from "./broker"
import type {
  ExecutionAdmissionBlocker,
  ExecutionLease,
  ExecutionLeaseRequest,
  ExecutionLegKind,
} from "./types"
import { useChatStore } from "@/stores/chat"
import { interruptSession } from "@/lib/ai/agent/execution/sidecar-client"

interface HeldChatLease {
  lease: ExecutionLease
  params: AcquireChatLeaseParams
  /** Set once the session has been observed in an active state. We only release
   *  after that, so a still-`idle` status right after acquire (before `send`
   *  flips it to `streaming`) can't trigger a premature release. */
  sawActive: boolean
  host: ChatTurnHostPhase
}

/**
 * How far a paired Host is with a turn sent from here. `none`: it has not
 * answered (or the turn runs here). `accepted`: it answered, and what it says
 * about the conversation may still be from before. `running`: it said the turn
 * runs, so it also says when it ends.
 */
export type ChatTurnHostPhase = "none" | "accepted" | "running"

const held = new Map<string, HeldChatLease>()
/**
 * Turns the broker parked instead of admitting, keyed by session, with the
 * controller that withdraws the wait. Present only between the refusal to admit
 * and the admission (or cancellation) that ends it.
 */
const queued = new Map<string, AbortController>()

/** A Stop whose turn has not proven its end. See {@link holdChatLeaseUntilStopped}. */
interface PendingStop {
  /** How the turn settled for the user, once its session left the active state. */
  outcome?: "ok" | "error"
  /** Resolves once the lease no longer waits for this stop. */
  over: Promise<void>
  finish: () => void
}

const stopping = new Map<string, PendingStop>()
let watcherInstalled = false
let unsubscribeWatcher: (() => void) | null = null

const ACTIVE_STATUSES = new Set(["streaming", "awaiting_approval"])

function ensureWatcher(): void {
  if (watcherInstalled) return
  watcherInstalled = true
  unsubscribeWatcher = useChatStore.subscribe((state) => {
    if (held.size === 0) return
    for (const [sessionId, entry] of [...held.entries()]) {
      const status = state.sessions[sessionId]?.status ?? "idle"
      const stop = stopping.get(sessionId)
      if (ACTIVE_STATUSES.has(status)) {
        entry.sawActive = true
        if (stop) stop.outcome = undefined
        continue
      }
      if (stop && entry.sawActive) {
        stop.outcome = status === "error" ? "error" : "ok"
        continue
      }
      // Settled (idle / error). Only release once we've seen the turn run, so
      // the gap between acquire and the `streaming` flip never releases early.
      if (entry.sawActive) {
        entry.lease.release(status === "error" ? "error" : "ok")
        held.delete(sessionId)
      }
    }
  })
}

export interface AcquireChatLeaseParams {
  sessionId: string
  projectId?: string
  /** Display label for the execution panel — pass the session title. */
  label: string
  /** The turn's execution run, which the panels control the turn through. */
  runId?: string
  /**
   * The working tree this turn will mutate. Two turns naming the same slot are
   * serialized by the broker; turns in different trees run in parallel.
   *
   * Omitted for a turn that touches nothing shared. Callers get it from
   * `slotKeyForTurn`, fed by the same `resolveEffectiveCwd` chain the send
   * path uses — so a conversation in a managed worktree serializes against
   * that worktree and not against its source repository, and two plain
   * conversations sharing a workspace root serialize against each other.
   */
  slotKey?: string
  /** Leg kind for the execution panel; foreground chat turns default to
   *  "chat", team turns pass "team", the pet speaking first passes "pet". */
  kind?: Extract<ExecutionLegKind, "chat" | "team" | "pet">
  /**
   * Broker-side cancel bridge. Defaults to `interruptSession(sessionId)`,
   * which is right for direct chat; team turns pass their own — the live
   *  work runs under per-member sub-session ids, not `sessionId` itself.
   */
  onCancel?: () => void
  providerId?: string
  providerLimit?: number
  /**
   * Called synchronously — before the wait starts — when the broker is about
   * to QUEUE this turn rather than admit it, with what it is waiting for.
   *
   * The send path uses it to put the user's message on screen as queued. Without
   * it the turn sat inside `acquire` with nothing to show for it: no message, no
   * error, until whatever held the working tree let go minutes later. A turn
   * that queues this way can be withdrawn with {@link cancelQueuedChatTurn}.
   */
  onQueued?: (blocker: ExecutionAdmissionBlocker) => void
}

/**
 * Acquire (or reuse) a broker lease for a chat turn on `sessionId`. A no-op
 * when a lease for the session is already held (a continuation — the broker
 * exemption already covers the streaming session). Resolves once admitted;
 * because `send()` gates on {@link ExecutionBroker.isAtCapacity} first, this
 * normally resolves immediately.
 *
 * A stopped turn that is still winding down is not continued: the session's
 * next turn waits for it, shown and withdrawable like any other wait.
 */
export async function acquireChatLease(
  params: AcquireChatLeaseParams,
  broker: ExecutionBroker = getExecutionBroker()
): Promise<void> {
  ensureWatcher()
  const stopped = held.get(params.sessionId)
  const stop = stopping.get(params.sessionId)
  if (stopped && stop?.outcome) await waitForStopped(params, stopped, stop, broker)
  const continued = held.get(params.sessionId)
  if (continued) {
    if (params.runId) broker.nameRun(continued.lease.id, params.runId)
    return
  }
  const request: ExecutionLeaseRequest = {
    kind: params.kind ?? "chat",
    label: params.label,
    sessionId: params.sessionId,
    ...(params.runId ? { runId: params.runId } : {}),
    ...(params.projectId ? { projectId: params.projectId } : {}),
    ...(params.slotKey ? { slotKey: params.slotKey } : {}),
    ...(params.providerId ? { providerId: params.providerId } : {}),
    ...(params.providerLimit ? { providerLimit: params.providerLimit } : {}),
  }
  // Asked and acted on in the same tick as the acquire below, so the answer
  // cannot go stale between the question and the queueing it predicts.
  const blocker = broker.admissionBlocker(request)
  let waiting: AbortController | null = null
  if (blocker) {
    waiting = new AbortController()
    request.signal = waiting.signal
    queued.set(params.sessionId, waiting)
    params.onQueued?.(blocker)
  }
  let lease: ExecutionLease
  try {
    lease = await broker.acquire(request)
  } finally {
    if (waiting && queued.get(params.sessionId) === waiting) queued.delete(params.sessionId)
  }
  hold(lease, params)
}

async function waitForStopped(
  params: AcquireChatLeaseParams,
  stopped: HeldChatLease,
  stop: PendingStop,
  broker: ExecutionBroker
): Promise<void> {
  const { sessionId } = params
  const waiting = new AbortController()
  queued.set(sessionId, waiting)
  const slotKey = stopped.params.slotKey ?? ""
  params.onQueued?.({
    reason: "slot",
    slotKey,
    holder: broker.list().find((leg) => leg.id === stopped.lease.id) ?? null,
    ahead: broker.slotQueueLength(slotKey),
  })
  try {
    await Promise.race([
      stop.over,
      new Promise<never>((_, reject) =>
        waiting.signal.addEventListener(
          "abort",
          () => reject(new ExecutionAbortError("withdrawn while the stopped turn ends")),
          { once: true }
        )
      ),
    ])
  } finally {
    if (queued.get(sessionId) === waiting) queued.delete(sessionId)
  }
}

/** Keep `lease` for the session's turn until the watcher sees it settle. */
function hold(
  lease: ExecutionLease,
  params: AcquireChatLeaseParams,
  host: ChatTurnHostPhase = "none"
): void {
  // A broker-side cancel aborts the lease signal — bridge it to an interrupt so
  // the live turn actually stops. (A normal release never fires `abort`.)
  const onCancel =
    params.onCancel ?? (() => void interruptSession(params.sessionId).catch(() => undefined))
  lease.signal.addEventListener("abort", () => onCancel(), { once: true })
  held.set(params.sessionId, { lease, params, sawActive: false, host })
}

/**
 * Hand a foreground turn from a failed provider lane to its fallback lane.
 *
 * The turn keeps its permit and its working tree throughout (see
 * {@link ExecutionBroker.switchProvider}): it is still running, so neither may
 * reach a turn that waits for one. Rejects with an {@link ExecutionAbortError}
 * when the turn was cancelled meanwhile, so its caller does not send it again.
 */
export async function switchChatLeaseProvider(
  sessionId: string,
  providerId: string | undefined,
  providerLimit: number | undefined,
  broker: ExecutionBroker = getExecutionBroker()
): Promise<void> {
  const current = held.get(sessionId)
  if (!current) return
  if (current.params.providerId === providerId && current.params.providerLimit === providerLimit) {
    return
  }
  const lane = {
    providerId: providerId || undefined,
    providerLimit: providerLimit || undefined,
  }
  const { params, host } = current
  hold(broker.switchProvider(current.lease.id, lane), { ...params, ...lane }, host)
}

/**
 * Whether this realm holds a live broker lease for `sessionId`'s turn.
 *
 * Every local send path acquires the lease BEFORE it flips the session to
 * `streaming`, and the watcher releases it once the session leaves an active
 * state, so a held lease is the renderer's proof that a turn it started is
 * still running here. A session that reads busy without one (and is not
 * queued) was not started by this realm since it booted.
 */
export function hasChatLease(sessionId: string): boolean {
  return held.has(sessionId)
}

/** Record how far the paired Host is with the session's turn. It never goes back. */
export function noteChatTurnOnHost(sessionId: string, phase: "accepted" | "running"): void {
  const entry = held.get(sessionId)
  if (entry && entry.host !== "running") entry.host = phase
}

/** The phase of the turn this realm holds for `sessionId`, if it holds one. */
export function chatTurnHostPhase(sessionId: string): ChatTurnHostPhase | undefined {
  return held.get(sessionId)?.host
}

/** Whether a turn for `sessionId` is waiting for admission right now. */
export function isChatTurnQueued(sessionId: string): boolean {
  return queued.has(sessionId)
}

/**
 * Withdraw a turn that is still waiting for admission. Its pending
 * {@link acquireChatLease} rejects with an {@link ExecutionAbortError}, which the
 * send path reads as "the user took this message back" — never as a failure.
 * Returns false when nothing is waiting (it was admitted, or already gone).
 */
export function cancelQueuedChatTurn(sessionId: string): boolean {
  const waiting = queued.get(sessionId)
  if (!waiting) return false
  queued.delete(sessionId)
  waiting.abort()
  return true
}

/** True for the rejection {@link cancelQueuedChatTurn} produces. */
export function isQueuedChatTurnCancellation(error: unknown): boolean {
  return error instanceof ExecutionAbortError
}

/**
 * Release a held chat lease immediately (e.g. a pre-stream failure path).
 * Idempotent / no-op when nothing is held for the session.
 */
export function releaseChatLease(
  sessionId: string,
  outcome: "ok" | "error" | "cancelled" = "ok"
): void {
  const entry = held.get(sessionId)
  if (!entry) return
  entry.lease.release(outcome)
  held.delete(sessionId)
}

/**
 * Keep a stopped turn's directory until `stopped` settles, at most `timeoutMs`.
 *
 * Stop shows the session as idle at once, and idle is what releases its lease.
 * The agent is then still running: its interrupt has not even been sent. A
 * turn waiting for that directory would start beside it. Call this BEFORE the
 * session goes idle. A stop that never proves its end leaves the directory
 * usable after the deadline (ADR-0255).
 *
 * No-op for a turn without a directory: nobody waits for one of those.
 */
export function holdChatLeaseUntilStopped(
  sessionId: string,
  stopped: Promise<unknown>,
  timeoutMs: number
): void {
  if (!held.get(sessionId)?.params.slotKey || stopping.has(sessionId)) return
  let resolveOver!: () => void
  const over = new Promise<void>((resolve) => (resolveOver = resolve))
  const stop: PendingStop = {
    over,
    finish: () => {
      if (stopping.get(sessionId) !== stop) return
      clearTimeout(timer)
      stopping.delete(sessionId)
      // Without an outcome the session never went idle: the watcher's to settle.
      if (stop.outcome) releaseChatLease(sessionId, stop.outcome)
      resolveOver()
    },
  }
  const timer = setTimeout(stop.finish, timeoutMs)
  stopping.set(sessionId, stop)
  void stopped.then(stop.finish, stop.finish)
}

/** Tear down all held leases + the watcher (tests only). */
export function __resetChatLeasesForTesting(): void {
  for (const stop of [...stopping.values()]) stop.finish()
  for (const entry of held.values()) entry.lease.release("ok")
  held.clear()
  for (const waiting of queued.values()) waiting.abort()
  queued.clear()
  unsubscribeWatcher?.()
  unsubscribeWatcher = null
  watcherInstalled = false
}
