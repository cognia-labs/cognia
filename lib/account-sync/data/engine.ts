/**
 * The account sync engine for one database (ADR-0215).
 *
 * One window per database syncs: the engine takes a Web Lock named after the
 * database and works only while it holds it; the others wait as followers
 * (their writes are still captured into the shared outbox, which the leader
 * pushes). Without Web Locks (the headless Node backend, one process) it leads.
 *
 * As leader it first joins the database to the account (`join.ts`): seeds on
 * its own, or waits for the person's merge-or-replace choice. Then two lanes:
 *
 * - **Push**: a change in the outbox is pushed 1.5 s after the last write, and
 *   at most 10 s after the first one waiting.
 * - **Pull**: a live socket (protocol §6) announces new ops and list changes;
 *   without one (refused, dropped, silent, or no WebSocket), a long-poll that
 *   waits up to 25 s, while the socket is retried with backoff.
 *
 * Beside them, when the service asks for one, it makes the account's snapshot
 * (`snapshot-producer.ts`), so the op log can shrink.
 *
 * A removal is believed only through the verified list (`handleRevokedAnswer`):
 * then capture is disarmed and the engine stops. Integrity failures stop
 * nothing locally and change nothing; the lane backs off and tries again.
 *
 * Runs only against the profile's own database, never a companion mirror of
 * another host (the caller resolves that); framework-free, so the app and the
 * headless Node backend share it.
 */

import { liveQuery, type Subscription } from "dexie"

import type { DeviceKeys } from "@/lib/account-sync/crypto"
import type { AccountSyncContext } from "@/lib/account-sync/enrollment/context"
import { handleRevokedAnswer } from "@/lib/account-sync/enrollment/revoked"
import { SyncApiError } from "@/lib/account-sync/sync-api"
import type { RemovalRecord } from "@/lib/account-sync/vault-store"
import type { CogniaDB } from "@/lib/db/schema"
import {
  createPlatformWebSocket,
  type PlatformWebSocket,
  type PlatformWebSocketOptions,
} from "@/lib/network/platform-websocket"

import { loggers } from "@cognia/logging"

import { parkedCounts } from "./applier"
import {
  applyClasses,
  armAndSeed,
  disarm,
  joinWithChoice,
  planJoin,
  type JoinChoice,
  type JoinQuestion,
  type JoinTarget,
  type LocalDataSummary,
  type SeedProgress,
} from "./join"
import type { RestoreProgress } from "./snapshot-restore"
import {
  SyncDeviceRemovedError,
  runSnapshotRound,
  runSyncRound,
  type SyncRoundResult,
} from "./sync-round"
import type { AccountSyncCaptureState, SyncClasses, SyncedTableName } from "./types"

export const PUSH_DEBOUNCE_MS = 1_500
export const PUSH_MAX_DELAY_MS = 10_000
export const LONG_POLL_WAIT_S = 25
/**
 * Minimum delay between consecutive fallback poll iterations when a server
 * answers empty immediately (e.g. `MAX_PULL_WAIT_S=0`), preventing zero-delay
 * HTTP Self-DDoS loops while preserving instant wakeups when batches arrive.
 */
export const POLL_EMPTY_IDLE_MS = 5_000
/** The service answers every ping, so a ping without an answer by the next one means a dead link. */
export const SOCKET_PING_MS = 30_000
export const SOCKET_OPEN_MS = 15_000
/** A snapshot may be hundreds of megabytes: after a failed one, wait this long to try again. */
export const SNAPSHOT_RETRY_MS = 30 * 60_000
/** The close code the Worker uses for a removed device's sockets. */
export const REVOKED_CLOSE_CODE = 4403

/** Opens the live socket; rejects when it never opens (`createPlatformWebSocket`). */
export type OpenSocket = (
  url: string,
  options: Pick<PlatformWebSocketOptions, "onMessage" | "onClose" | "signal">
) => Promise<Pick<PlatformWebSocket, "send" | "close">>

export interface LockManagerLike {
  request(
    name: string,
    options: { signal: AbortSignal },
    callback: () => Promise<void>
  ): Promise<unknown>
}

export interface EngineSyncState {
  live: "socket" | "poll" | "connecting"
  /** Changes waiting to go up (a class switched off keeps its own here). */
  pending: number
  parked: { schema: number; key: number }
  /** When a lane last succeeded while neither lane was failing. */
  lastSyncedAt: number | null
  /** Rows too large to sync as one change, as the last push found them. */
  tooLarge: string[]
  /**
   * The failure still standing: pushing first (changes are waiting on it), then
   * pulling, then joining. One lane's success never clears another's failure.
   */
  error: string | null
  /** A snapshot of the account is being taken in (a new device, or one long away). */
  restoring: RestoreProgress | null
  /** What this device syncs. */
  classes: SyncClasses
}

export type EngineStatus =
  | { kind: "starting" }
  /** Another window of this database syncs. */
  | { kind: "follower" }
  | { kind: "seeding"; progress: SeedProgress | null }
  | { kind: "join-choice"; question: JoinQuestion; local: LocalDataSummary; remoteSeq: number }
  | ({ kind: "running" } & EngineSyncState)
  | { kind: "removed"; removal: RemovalRecord }
  | { kind: "stopped" }

export interface EngineDelays {
  pushDebounceMs: number
  pushMaxDelayMs: number
  pingMs: number
  /** How long a socket may take to open. */
  openMs: number
  longPollWaitS: number
  /** Minimum wait after a fast empty poll response. */
  pollEmptyIdleMs: number
  /** Wait before retrying after `failures` consecutive failures. */
  retryMs: (failures: number) => number
}

export interface AccountSyncEngineDeps {
  context: AccountSyncContext
  device: DeviceKeys
  /** The profile's own database (never a companion mirror). */
  db: CogniaDB
  /** Web Locks; `null` leads without an election. Defaults to `navigator.locks`. */
  locks?: LockManagerLike | null
  /** WebSocket factory; `null` long-polls only. Defaults to this shell's own transport. */
  openSocket?: OpenSocket | null
  onStatus?: (status: EngineStatus) => void
  /** Remote changes were written to these tables (refresh what reads them). */
  onApplied?: (tables: ReadonlySet<SyncedTableName>) => void
  /** The device list changed (the enrollment poller should look now). */
  onRegistryChanged?: () => void
  delays?: Partial<EngineDelays>
}

export interface AccountSyncEngine {
  status(): EngineStatus
  /**
   * The person's choice when both this device and the account hold data.
   * `backup` runs first; if it fails (or is cancelled) nothing changes and the
   * choice stays open.
   */
  join(choice: JoinChoice, backup: () => Promise<void>): Promise<void>
  /** Turns classes on or off; a class turned on is seeded and pulled again. */
  setClasses(classes: SyncClasses): Promise<void>
  /** Push and pull now. */
  syncNow(): void
  stop(): void
}

const DEFAULT_DELAYS: EngineDelays = {
  pushDebounceMs: PUSH_DEBOUNCE_MS,
  pushMaxDelayMs: PUSH_MAX_DELAY_MS,
  pingMs: SOCKET_PING_MS,
  openMs: SOCKET_OPEN_MS,
  longPollWaitS: LONG_POLL_WAIT_S,
  pollEmptyIdleMs: POLL_EMPTY_IDLE_MS,
  retryMs: (failures) => Math.min(5 * 60_000, 2_000 * 2 ** Math.max(0, failures - 1)),
}

function defaultLocks(): LockManagerLike | null {
  if (typeof navigator === "undefined") return null
  const locks = (navigator as { locks?: LockManagerLike }).locks
  return locks && typeof locks.request === "function" ? locks : null
}

function defaultSocket(): OpenSocket | null {
  return typeof WebSocket === "undefined" ? null : createPlatformWebSocket
}

function messageOf(error: unknown): string {
  if (error instanceof SyncApiError) return error.code
  return error instanceof Error ? error.message : String(error)
}

export function accountSyncLockName(db: CogniaDB): string {
  return `cognia-account-sync:${db.name}`
}

export function startAccountSyncEngine(deps: AccountSyncEngineDeps): AccountSyncEngine {
  const { device, db } = deps
  const delays = { ...DEFAULT_DELAYS, ...deps.delays }
  const locks = deps.locks === undefined ? defaultLocks() : deps.locks
  const openSocket = deps.openSocket === undefined ? defaultSocket() : deps.openSocket
  const abort = new AbortController()
  // Stopping ends the requests too: whoever leads next must not wait for them.
  const context = { ...deps.context, api: deps.context.api.scoped(abort.signal) }
  const target: JoinTarget = {
    db,
    spaceId: context.session.spaceId,
    deviceId: device.deviceId,
    now: context.now,
    signal: abort.signal,
  }
  const stopped = () => abort.signal.aborted
  const roundContext = {
    db,
    api: context.api,
    vault: context.vault,
    spaceId: context.session.spaceId,
    now: context.now,
    signal: abort.signal,
    // Announced as each batch commits; nothing after the engine stopped (the
    // window may already be showing another account's database).
    onApplied: (tables: ReadonlySet<SyncedTableName>) => {
      if (!stopped()) deps.onApplied?.(tables)
    },
    onRestoring: (restoring: RestoreProgress | null) => publish({ restoring }),
  }

  const timers = new Set<ReturnType<typeof setTimeout>>()
  let current: EngineStatus = { kind: "starting" }
  let sync: EngineSyncState = {
    live: "connecting",
    pending: 0,
    parked: { schema: 0, key: 0 },
    lastSyncedAt: null,
    tooLarge: [],
    error: null,
    restoring: null,
    classes: { content: true, settings: true },
  }
  let choose: ((choice: JoinChoice) => void) | null = null
  let outboxWatch: Subscription | null = null
  let socketFailures = 0
  /** Whether this database is joined, so the lanes may run. */
  let joined = false
  let mode: "socket" | "poll" | "idle" = "idle"

  const later = (ms: number, run: () => void) => {
    if (stopped()) return
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (!stopped()) run()
    }, ms)
    timers.add(timer)
    return timer
  }
  const cancel = (timer: ReturnType<typeof setTimeout> | null | undefined) => {
    if (!timer) return
    clearTimeout(timer)
    timers.delete(timer)
  }
  const setStatus = (status: EngineStatus) => {
    if (stopped() && status.kind !== "stopped") return
    current = status
    deps.onStatus?.(status)
  }
  const publish = (patch: Partial<EngineSyncState>) => {
    sync = { ...sync, ...patch }
    if (current.kind === "running" || current.kind === "starting" || current.kind === "seeding")
      setStatus({ kind: "running", ...sync })
  }

  async function refreshCounts(): Promise<void> {
    const [total, quarantinedRows, parked, capture] = await Promise.all([
      db.accountSyncOutbox.count(),
      db.accountSyncOutbox.where("state").equals("quarantined").toArray(),
      parkedCounts(db),
      db.accountSyncState.get("capture") as Promise<AccountSyncCaptureState | undefined>,
    ])
    const pending = Math.max(0, total - quarantinedRows.length)
    const tooLarge = quarantinedRows
      .filter((entry) => entry.quarantineReason === "too_large")
      .map((entry) => `${entry.table}:${entry.rowId}`)
    publish({
      pending,
      parked,
      tooLarge,
      ...(capture ? { classes: capture.classes } : {}),
    })
  }

  /** Believes a removal only through the verified list; then disarms and stops. */
  async function onRemoved(): Promise<boolean> {
    const removal = await handleRevokedAnswer(context, device)
    if (!removal) return false
    await disarm(db, target)
    setStatus({ kind: "removed", removal })
    shutDown()
    return true
  }

  type Lane = "push" | "pull" | "join"
  const laneErrors: Record<Lane, string | null> = { push: null, pull: null, join: null }
  const standingError = () => laneErrors.push ?? laneErrors.pull ?? laneErrors.join

  /** Every lane's failures land here: a proven removal stops the engine, anything else is shown. */
  async function failed(error: unknown, lane: Lane): Promise<void> {
    if (stopped()) return
    if (
      error instanceof SyncDeviceRemovedError ||
      (error instanceof SyncApiError && error.code === "device_revoked")
    ) {
      if (await onRemoved().catch(() => false)) return
    }
    laneErrors[lane] = messageOf(error)
    publish({ error: standingError() })
  }

  /** A lane's round succeeded: its own failure is over, the other lane's is not. */
  function absorb(result: SyncRoundResult, lane: "push" | "pull"): void {
    laneErrors[lane] = null
    publish({
      error: standingError(),
      ...(standingError() === null ? { lastSyncedAt: context.now() } : {}),
      // Only a push learns which rows are too large; it reports all of them,
      // so a row that went up after shrinking leaves the list.
      ...(lane === "push" ? { tooLarge: result.tooLarge } : {}),
    })
  }

  const isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden"
  const sleepers = new Set<() => void>()
  /** Ends every `pause`: there is reason to try now, or the engine stopped. */
  const wake = () => {
    for (const settle of [...sleepers]) settle()
  }
  /** Waits for `wake`, or `ms` at most. */
  const pause = (ms?: number) =>
    new Promise<void>((resolve) => {
      if (stopped()) {
        resolve()
        return
      }
      const settle = () => {
        cancel(timer)
        sleepers.delete(settle)
        resolve()
      }
      const timer = ms === undefined ? null : later(ms, settle)
      sleepers.add(settle)
    })

  // ── push lane ─────────────────────────────────────────────────────────
  let pushing = false
  let pushAgain = false
  let pushFailures = 0
  let debounce: ReturnType<typeof setTimeout> | null | undefined = null
  let deadline: ReturnType<typeof setTimeout> | null | undefined = null
  /** The next try after a failed push; any push that starts takes its place. */
  let pushRetry: ReturnType<typeof setTimeout> | null | undefined = null

  function schedulePush(): void {
    cancel(debounce)
    debounce = later(delays.pushDebounceMs, () => void push())
    if (!deadline) deadline = later(delays.pushMaxDelayMs, () => void push())
  }

  async function push(): Promise<void> {
    cancel(debounce)
    cancel(deadline)
    cancel(pushRetry)
    debounce = deadline = pushRetry = null
    if (stopped()) return
    if (pushing) {
      pushAgain = true
      return
    }
    pushing = true
    try {
      absorb(await runSyncRound(roundContext, device, { pushOnly: true }), "push")
      pushFailures = 0
    } catch (error) {
      pushFailures += 1
      await failed(error, "push")
      pushRetry = later(delays.retryMs(pushFailures), () => void push())
    } finally {
      pushing = false
      if (!stopped()) await refreshCounts().catch(() => undefined)
      if (pushAgain && !stopped()) {
        pushAgain = false
        void push()
      }
    }
  }

  function watchOutbox(): void {
    let first = true
    outboxWatch = liveQuery(async () => {
      const [total, quarantined] = await Promise.all([
        db.accountSyncOutbox.count(),
        db.accountSyncOutbox.where("state").equals("quarantined").count(),
      ])
      return Math.max(0, total - quarantined)
    }).subscribe({
      next: (count) => {
        publish({ pending: count })
        if (count === 0) return
        if (first) void push()
        else schedulePush()
        first = false
      },
      error: (error) => void failed(error, "push"),
    })
  }

  // ── pull lane ─────────────────────────────────────────────────────────
  let pullQueue: Promise<unknown> = Promise.resolve()
  let pullFailures = 0
  let pullWanted = false
  let pollGeneration = 0
  /** The next try after a failed pull over the socket; any pull takes its place. */
  let pullRetry: ReturnType<typeof setTimeout> | null | undefined = null
  /** Ends the wait of the long poll in flight. */
  let endPollWait: AbortController | null = null

  /** `ended`: a long poll whose wait was no longer wanted. */
  type PullOutcome = "pulled" | "failed" | "ended"

  /** One pull round; never rejects. */
  async function runPull(waitS: number, waitUntil?: AbortSignal): Promise<PullOutcome> {
    if (stopped()) return "ended"
    cancel(pullRetry)
    pullRetry = null
    try {
      const result = await runSyncRound(roundContext, device, {
        pullOnly: true,
        waitS,
        ...(waitUntil ? { waitUntil } : {}),
      })
      if (result.waitEnded) return "ended"
      absorb(result, "pull")
      pullFailures = 0
      if (result.snapshotAfterMs !== null) scheduleSnapshot(result.snapshotAfterMs)
      return "pulled"
    } catch (error) {
      pullFailures += 1
      await failed(error, "pull")
      return "failed"
    } finally {
      if (!stopped()) await refreshCounts().catch(() => undefined)
    }
  }

  /** Pulls run one at a time, in the order asked. */
  function enqueuePull(
    waitS: number,
    { before, waitUntil }: { before?: () => void; waitUntil?: AbortSignal } = {}
  ): Promise<PullOutcome> {
    const next = pullQueue.then(() => {
      before?.()
      return runPull(waitS, waitUntil)
    })
    pullQueue = next
    return next
  }

  /**
   * An immediate pull; asks made while one waits coalesce into it. A long poll
   * still waiting for news has lost its use: this pull asks for the same, now.
   */
  function pull(): Promise<void> {
    if (pullWanted) return pullQueue.then(() => undefined)
    pullWanted = true
    endPollWait?.abort()
    const before = () => {
      pullWanted = false
    }
    return enqueuePull(0, { before }).then((outcome) => {
      // A socket only speaks when something changes: retry a failed pull ourselves.
      if (outcome !== "failed" || mode !== "socket") return
      cancel(pullRetry)
      pullRetry = later(delays.retryMs(pullFailures), () => void pull())
    })
  }

  async function pollLoop(generation: number): Promise<void> {
    while (generation === pollGeneration && mode === "poll" && !stopped()) {
      if (isHidden()) {
        await pause()
        continue
      }
      const started = Date.now()
      const wait = new AbortController()
      endPollWait = wait
      const outcome = await enqueuePull(delays.longPollWaitS, { waitUntil: wait.signal })
      if (endPollWait === wait) endPollWait = null
      if (outcome === "failed") {
        await pause(delays.retryMs(pullFailures))
      } else if (
        outcome === "pulled" &&
        delays.pollEmptyIdleMs > 0 &&
        !isHidden() &&
        Date.now() - started < Math.min(1_000, Math.max(50, delays.longPollWaitS * 500))
      ) {
        await pause(Math.min(delays.pollEmptyIdleMs, Math.max(50, delays.longPollWaitS * 1_000)))
      }
    }
  }

  function toPolling(): void {
    if (mode === "poll" || stopped()) return
    mode = "poll"
    publish({ live: "poll" })
    void pollLoop(++pollGeneration)
  }

  // ── the account's snapshot ────────────────────────────────────────────
  let snapshotPlanned = false
  let snapshotNotBefore = 0

  /** Asked again on every pull until some device has made it; one at a time here. */
  function scheduleSnapshot(ms: number): void {
    if (snapshotPlanned || Date.now() < snapshotNotBefore) return
    snapshotPlanned = true
    later(ms, () => {
      void runSnapshotRound(roundContext, device)
        .catch((error: unknown) => {
          if (stopped()) return
          // Nothing of the person's waits on it, so it is logged, not shown.
          loggers.sync.warn("account snapshot not made", { reason: messageOf(error) })
          snapshotNotBefore = Date.now() + SNAPSHOT_RETRY_MS
        })
        .finally(() => {
          snapshotPlanned = false
        })
    })
  }

  // ── live socket ───────────────────────────────────────────────────────
  /** One attempt at a live socket, from asking for its ticket to its end. */
  interface Link {
    giveUp: AbortController
    socket: Pick<PlatformWebSocket, "send" | "close"> | null
    /** The opening deadline, then the heartbeat. */
    timer: ReturnType<typeof setInterval> | null
  }
  let link: Link | null = null
  let reconnect: ReturnType<typeof setTimeout> | null | undefined = null

  function release(own: Link): void {
    if (own.timer) clearInterval(own.timer)
    own.timer = null
    own.giveUp.abort()
    void own.socket?.close().catch(() => undefined)
  }

  /** This link is over: long-poll, and try another one later. */
  function lost(own: Link): void {
    if (link !== own) return
    link = null
    release(own)
    socketFailures += 1
    toPolling()
    reconnect = later(delays.retryMs(socketFailures), () => void connect())
  }

  function heartbeat(own: Link, heard: () => boolean): void {
    own.timer = setInterval(() => {
      if (!heard()) lost(own)
      // A send that fails is a link that will stay silent.
      else void own.socket?.send("ping").catch(() => undefined)
    }, delays.pingMs)
  }

  /** Opens the live socket, unless there is one or one is being opened. */
  async function connect(): Promise<void> {
    if (stopped() || link) return
    cancel(reconnect)
    reconnect = null
    if (!openSocket) {
      toPolling()
      return
    }
    const own: Link = { giveUp: new AbortController(), socket: null, timer: null }
    link = own
    let inbound = true
    try {
      const { ticket } = await context.api.socketTicket(device)
      if (link !== own) return
      own.timer = setInterval(() => lost(own), delays.openMs)
      const socket = await openSocket(context.api.socketUrl(ticket), {
        signal: own.giveUp.signal,
        onMessage: (data) => {
          if (link !== own) return
          inbound = true
          announced(data)
        },
        onClose: ({ code }) => {
          if (link !== own) return
          if (code !== REVOKED_CLOSE_CODE) {
            lost(own)
            return
          }
          void onRemoved()
            .catch(() => false)
            .then((removed) => {
              if (!removed) lost(own)
            })
        },
      })
      own.socket = socket
      if (link !== own) {
        release(own)
        return
      }
    } catch (error) {
      if (link !== own) return
      if (error instanceof SyncApiError) await failed(error, "pull")
      lost(own)
      return
    }
    if (own.timer) clearInterval(own.timer)
    heartbeat(own, () => {
      const heard = inbound
      inbound = false
      return heard
    })
    socketFailures = 0
    mode = "socket"
    publish({ live: "socket" })
    // Anything stored while connecting.
    void pull()
  }

  function announced(data: string): void {
    if (data === "pong") return
    let message: { type?: unknown }
    try {
      message = JSON.parse(data) as { type?: unknown }
    } catch {
      return
    }
    if (message.type === "registry" || message.type === "enroll") deps.onRegistryChanged?.()
    if (message.type === "ops" || message.type === "registry") void pull()
  }

  // ── leading ───────────────────────────────────────────────────────────
  let joinFailures = 0
  let classQueue: Promise<unknown> = Promise.resolve()

  /** The window or the network is back: try whatever was waiting. */
  const resume = () => {
    wake()
    if (!joined) return
    if (openSocket && !link) void connect()
    else void pull()
    if (sync.pending > 0) void push()
  }
  const onVisibilityChange = () => {
    if (!isHidden()) resume()
  }
  const onOnline = () => {
    joinFailures = pushFailures = pullFailures = socketFailures = 0
    resume()
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibilityChange)
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("online", onOnline)
  }

  async function startLanes(): Promise<void> {
    joinFailures = 0
    laneErrors.join = null
    sync = { ...sync, error: standingError() }
    setStatus({ kind: "running", ...sync })
    await refreshCounts()
    if (stopped()) return
    joined = true
    watchOutbox()
    await connect()
  }

  async function lead(): Promise<void> {
    const plan = await planJoin(target, context.api, device)
    if (stopped()) return
    if (plan.kind === "seed") {
      setStatus({ kind: "seeding", progress: null })
      await armAndSeed(target, (progress) => setStatus({ kind: "seeding", progress }))
    } else if (plan.kind === "ask") {
      setStatus({
        kind: "join-choice",
        question: plan.question,
        local: plan.local,
        remoteSeq: plan.remoteSeq,
      })
      const choice = await new Promise<JoinChoice>((resolve) => {
        choose = resolve
      })
      choose = null
      if (stopped()) return
      setStatus({ kind: "seeding", progress: null })
      await joinWithChoice(target, choice, {
        // `join` took the backup before handing the choice over.
        backup: async () => undefined,
        onProgress: (progress) => setStatus({ kind: "seeding", progress }),
      })
    }
    if (stopped()) return
    await startLanes()
    // Hold the lead until stopped.
    await new Promise<void>((resolve) => {
      if (stopped()) resolve()
      else abort.signal.addEventListener("abort", () => resolve(), { once: true })
    })
  }

  async function leadSafely(): Promise<void> {
    while (!stopped()) {
      try {
        await lead()
        return
      } catch (error) {
        if (stopped()) return
        joinFailures += 1
        await failed(error, "join")
        if (current.kind === "removed" || stopped()) return
        setStatus({ kind: "running", ...sync, error: standingError() })
        await pause(delays.retryMs(joinFailures))
      }
    }
  }

  function shutDown(): void {
    if (stopped()) return
    abort.abort()
    wake()
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("online", onOnline)
    }
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    outboxWatch?.unsubscribe()
    outboxWatch = null
    if (link) release(link)
    link = null
    mode = "idle"
    choose?.("merge")
  }

  if (locks) {
    setStatus({ kind: "follower" })
    void locks
      .request(accountSyncLockName(db), { signal: abort.signal }, async () => {
        if (stopped()) return
        setStatus({ kind: "starting" })
        await leadSafely()
      })
      .catch(() => undefined)
  } else {
    void leadSafely()
  }

  return {
    status: () => current,
    async join(choice, backup) {
      if (!choose) throw new Error("no join choice is pending")
      await backup()
      if (!choose) throw new Error("no join choice is pending")
      choose(choice)
    },
    setClasses(classes) {
      const task = classQueue.then(async () => {
        const turnedOn = await applyClasses(target, classes)
        if (!joined || stopped()) return
        await refreshCounts()
        if (turnedOn.length === 0) return
        // The outbox watcher saw these rows queued while the class was off.
        void push()
        void pull()
      })
      classQueue = task.catch(() => undefined)
      return task
    },
    syncNow() {
      if (stopped()) return
      wake()
      if (!joined) return
      void push()
      void pull()
    },
    stop() {
      shutDown()
      setStatus({ kind: "stopped" })
    },
  }
}
