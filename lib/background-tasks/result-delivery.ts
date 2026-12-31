/**
 * Background results reach the conversation that is owed them: the one
 * delivery path (the OpenCode `resumeWhenIdle` pattern, ADR-0249).
 *
 * When a background `dispatch_agent` run settles, or a shell job or monitor
 * an agent started ends, its result is re-injected into the conversation as
 * a framed turn, so the model reacts without polling. Delivery follows the
 * steer-queue rule: a streaming conversation keeps it until its turn
 * settles, one that cannot be reached here keeps it until it can, and a
 * deleted conversation gets a notification only.
 *
 * Who starts the turn is a lane, one per host: the renderer's chat
 * controller (`hooks/chat/background-result-runtime.ts`) and the Host
 * brain's automated turn (`./host-delivery-lane.ts`). A lane says whether a
 * conversation can be reached and is idle, and sends. A character-team room
 * this host orchestrates has its own lane (`./room-delivery-lane.ts`): its
 * turns are the room runner's, and a result goes to the members owed it.
 *
 * A turn taken only for job ends is a wake: a derived input, so a person's
 * queued turn still goes first (the steer drain runs before this one), and
 * it is bounded by the wake limiter (6 an hour, ends within 10 s merged, none
 * for job ends over 6 h old) and by the budget, which it never asks a person
 * to raise. Refused, the ends wait and one notification says so. Results owed
 * alongside a run's result go with it. A Squad hand-off's end (ADR-0252 §4) is a wake too: no
 * turn of the room asked for it. Every job end is claimed from the supervisor
 * first, so two devices, or a device and the Host brain, never both deliver
 * it; a hand-off's end is written only on the Host that runs the room.
 *
 * Durable state and reserved batch identity live on the journal row.
 * Delivery completes only after the lane's work ledger acknowledges
 * acceptance. Module-scope, so every caller in a process shares one queue.
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
import type {
  BackgroundSquadHandoffFacts,
  BackgroundTaskJournalRecord,
  BackgroundTaskSettleInfo,
  BackgroundTaskStartMeta,
} from "@/lib/background-tasks/registry-core"
import {
  deliveryEntryFromJournal,
  formatElapsed,
  frameBackgroundResults,
  backgroundResultRunIds,
  type BackgroundResultDeliveryEntry,
} from "@/lib/background-tasks/completion-delivery"
import { supervisorIdOf } from "@/lib/background-tasks/job-settlement"
import { isSettledOutboxKind } from "@/lib/background-tasks/squad-handoff-outbox"
import { WAKE_MAX_AGE_MS, WakeLimiter } from "@/lib/background-tasks/wake-policy"
import type { BackgroundJobExpiring } from "@/lib/jobs/background-jobs"
import { computeStableDigest } from "@/lib/ai/agent/execution/fingerprint"

/** Who in a room the results are owed to: the members whose hand-offs ended. */
export interface BackgroundDeliveryTargets {
  memberIds: readonly string[]
}

/** The lane's send: inject the framed turn into a session. */
export type BackgroundReplaySend = (
  framedText: string,
  sessionId: string,
  deliveryId: string,
  personalRunIds?: readonly string[],
  targets?: BackgroundDeliveryTargets
) => Promise<boolean>

/** Localized notification copy, supplied by the registering component. */
export interface BackgroundResultNotifyStrings {
  title: (p: { subagentId: string; status: "done" | "error"; elapsed: string }) => string
  body: (p: { runId: string }) => string
  /** Background job results wait instead of starting a turn. */
  wakeDeferredTitle?: (p: { count: number; reason: WakeDeferredReason }) => string
  wakeDeferredBody?: (p: { reason: WakeDeferredReason }) => string
  /** The Host is about to stop a detached job. */
  jobExpiringTitle?: (p: { name: string; expiresAt: Date }) => string
  jobExpiringBody?: () => string
  /** A Squad finished work whose chat was deleted meanwhile. */
  handoffLostTitle?: (p: { squadName: string }) => string
  handoffLostBody?: (p: { memberName?: string }) => string
}

/** Over the wake cap, over budget, or too old to start a turn for. */
export type WakeDeferredReason = "cap" | "budget" | "age"

/** What the job-result path reads from outside, swappable in tests. */
export interface BackgroundJobDeliveryDeps {
  now: () => number
  /** Whether a send now would exceed a budget ceiling (never asks anyone). */
  isBudgetExhausted: (projectId: string | undefined) => Promise<boolean>
  /**
   * Take the delivery of a job's or monitor's end from the supervisor. Two
   * paired devices (or a window and a Host brain) may both hear one end, each
   * with its own outbox, and only the claimant delivers it. Nobody gets the
   * end of a monitor that a blocking `Monitor` call returned.
   */
  claimDelivery: (kind: "job" | "monitor", id: string, consumer: string) => Promise<boolean>
  schedule: (run: () => void, ms: number) => unknown
  cancel: (handle: unknown) => void
}

/**
 * Who starts a delivery turn on this host. `isReachable` covers whatever lets
 * the host take a turn there now (an open tab, a pane, a background hold, a
 * conversation the Host owns); `consumerId` is the id this host claims job
 * ends under, stable across restarts and distinct per device.
 */
export interface BackgroundDeliveryLane {
  isReachable(sessionId: string): boolean | Promise<boolean>
  isIdle(sessionId: string): boolean | Promise<boolean>
  send: BackgroundReplaySend
  consumerId(): string
}

let lane: BackgroundDeliveryLane | undefined
/** The lane for character-team rooms this host orchestrates. */
let roomLane: BackgroundDeliveryLane | undefined
/** The lane for IM groups whose connector runs on this host (ADR-0177). */
let imRoomLane: BackgroundDeliveryLane | undefined
let notifyStrings: BackgroundResultNotifyStrings | undefined
/** In-memory pending queue: parentSessionId → runId → entry. */
const pendingBySession = new Map<string, Map<string, BackgroundResultDeliveryEntry>>()
const deliveryLocks = new Set<string>()
let wakeLimiter = new WakeLimiter()
/** Sessions whose latest accepted turn was a wake: its settle is not "another reason". */
const wakesInFlight = new Set<string>()
const wakeTimers = new Map<string, unknown>()
let jobDeps: BackgroundJobDeliveryDeps = defaultJobDeps()

function defaultJobDeps(): BackgroundJobDeliveryDeps {
  return {
    now: Date.now,
    isBudgetExhausted: async (projectId) => {
      const { isCostBudgetConfigured, isCostBudgetExhausted } =
        await import("@/lib/usage/cost-budget-gate")
      if (!isCostBudgetConfigured()) return false
      return isCostBudgetExhausted(projectId ? { projectId } : {})
    },
    claimDelivery: async (kind, id, consumer) => {
      const { claimBackgroundJobDelivery } = await import("@/lib/jobs/background-jobs")
      return claimBackgroundJobDelivery({ kind, id, consumer })
    },
    schedule: (run, ms) => setTimeout(run, ms),
    cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  }
}

/** Test-only: replace what the job-result path reads from outside. */
export function __setBackgroundJobDeliveryDepsForTesting(
  deps: Partial<BackgroundJobDeliveryDeps>
): void {
  jobDeps = { ...defaultJobDeps(), ...deps }
}

/** Register this host's delivery lane (returns an unregister). */
export function registerBackgroundDeliveryLane(next: BackgroundDeliveryLane): () => void {
  lane = next
  return () => {
    if (lane === next) lane = undefined
  }
}

/**
 * Register this host's lane for the character-team rooms it orchestrates
 * (returns an unregister). A room's results go through it, never through the
 * chat lane, whose turns are a single agent's.
 */
export function registerRoomDeliveryLane(next: BackgroundDeliveryLane): () => void {
  roomLane = next
  return () => {
    if (roomLane === next) roomLane = undefined
  }
}

/**
 * Register this host's lane for IM groups (returns an unregister): the
 * connector runtime's, which answers a Squad's result as a turn in the group
 * the work came from. Such a result never goes through the chat lane, which
 * would answer it in a desktop turn nobody in the group sees; with no IM lane
 * here it waits.
 */
export function registerImRoomDeliveryLane(next: BackgroundDeliveryLane): () => void {
  imRoomLane = next
  return () => {
    if (imRoomLane === next) imRoomLane = undefined
  }
}

/** Register localized notification copy (boot initializer). */
export function registerBackgroundResultNotifyStrings(
  strings: BackgroundResultNotifyStrings
): () => void {
  notifyStrings = strings
  return () => {
    if (notifyStrings === strings) notifyStrings = undefined
  }
}

export function __resetBackgroundResultRuntimeForTesting(): void {
  lane = undefined
  roomLane = undefined
  imRoomLane = undefined
  notifyStrings = undefined
  pendingBySession.clear()
  deliveryLocks.clear()
  for (const handle of wakeTimers.values()) jobDeps.cancel(handle)
  wakeTimers.clear()
  wakesInFlight.clear()
  wakeLimiter = new WakeLimiter()
  jobDeps = defaultJobDeps()
}

/**
 * Settle listener for the renderer background registry (wired by the boot
 * initializer via `setRendererBackgroundSettleListener`). Terminal journal
 * settlement already marked the result pending; notify and attempt delivery.
 */
export function onBackgroundRunSettled(
  runId: string,
  meta: BackgroundTaskStartMeta,
  settle: BackgroundTaskSettleInfo
): void {
  if (meta.kind !== "subagent" || meta.host !== "renderer") return
  const entry = deliveryEntryFromJournal({
    runId,
    subagentId: meta.subagentId,
    status: settle.status,
    startedAt: meta.startedAt,
    settledAt: settle.settledAt,
    ...(settle.resultText !== undefined ? { resultText: settle.resultText } : {}),
    ...(settle.error !== undefined ? { error: settle.error } : {}),
  })
  if (!entry) return
  let bucket = pendingBySession.get(meta.sessionId)
  if (!bucket) {
    bucket = new Map()
    pendingBySession.set(meta.sessionId, bucket)
  }
  bucket.set(runId, entry)
  void fireCompletionNotification(runId, meta, entry)
  void attemptBackgroundResultDelivery(meta.sessionId)
}

/**
 * A background shell's or monitor's end reached this window (ADR-0249): from
 * `jobs://exited` / `jobs://monitor-fired`, an in-process shell's
 * `background_job_settled` frame, or reconciliation. Or a Squad hand-off's
 * attempt ended (ADR-0252 §4). Records it in the outbox (idempotent by entry
 * id, so a repeat changes nothing) and, when the conversation is owed it,
 * opens the session's coalescing window.
 */
export async function onBackgroundJobSettled(
  record: BackgroundTaskJournalRecord
): Promise<boolean> {
  if (!isSettledOutboxKind(record.kind) || !record.sessionId) return false
  let stored = record
  try {
    const { upsertBackgroundJobSettlement } = await import("@/lib/db/background-tasks")
    stored = (await upsertBackgroundJobSettlement(record)).record
  } catch {
    // Storage refused: return false so reconciliation does not count the
    // attempt as persisted and retries on the next pass.
    return false
  }
  if (stored.deliveryState !== "pending" || stored.deliveredAt !== undefined) return true
  wakeLimiter.noteSettlement(stored.sessionId, jobDeps.now())
  void attemptBackgroundResultDelivery(stored.sessionId)
  return true
}

/**
 * Drain a session's pending background results when it is open + idle. Called
 * from the chat hook at turn settle (AFTER the steer drain — a steer replay
 * that starts a new turn simply defers this to the next settle) and when a
 * session (re)opens. `turnSettled` says a turn just ended: unless it was a
 * wake, it was a turn taken for another reason, which lets job results the
 * wake cap held back go with this boundary.
 */
export function maybeDrainBackgroundResults(
  sessionId: string,
  options: { turnSettled?: boolean } = {}
): void {
  if (options.turnSettled) {
    if (wakesInFlight.has(sessionId)) wakesInFlight.delete(sessionId)
    else wakeLimiter.noteOtherTurn(sessionId, jobDeps.now())
  }
  void attemptBackgroundResultDelivery(sessionId)
}

/**
 * Deliver every pending entry for the session as ONE framed turn. Per-session
 * mutex; leaves entries pending when the parent is busy/closed or no send is
 * registered; marks them orphaned when the parent session no longer exists.
 */
export async function attemptBackgroundResultDelivery(sessionId: string): Promise<void> {
  if (!sessionId || deliveryLocks.has(sessionId)) return
  deliveryLocks.add(sessionId)
  try {
    let entries = await collectDeliverable(sessionId)
    if (entries.length === 0) {
      wakeLimiter.clearWindow(sessionId)
      return
    }

    const { getSession } = await import("@/lib/db/sessions")
    let session: Awaited<ReturnType<typeof getSession>>
    try {
      session = await getSession(sessionId)
    } catch {
      // Unread, the conversation's kind and workspace are unknown: a room's
      // result could go out as a chat turn, on nobody's budget.
      scheduleRetry(sessionId, SESSION_READ_RETRY_MS)
      return
    }
    if (!session) {
      pendingBySession.delete(sessionId)
      await markDeliveryState(
        entries.map((e) => e.runId),
        "orphaned"
      )
      for (const { squadHandoff } of entries)
        if (squadHandoff) void fireHandoffLostNotification(squadHandoff)
      return
    }

    const { isLocallyOrchestratedRoom, roomKindOf } = await import("@/lib/chat/room/kind")
    // A room's results go to the room: a desktop room's through its runner,
    // an IM group's hand-off results back into the group.
    const current = isLocallyOrchestratedRoom(session)
      ? roomLane
      : roomKindOf(session) === "im" && entries.some((entry) => entry.squadHandoff)
        ? imRoomLane
        : lane
    if (!current) return
    if (!(await current.isReachable(sessionId)) || !(await current.isIdle(sessionId))) return
    const send = current.send

    entries = await keepClaimedJobEnds(sessionId, entries, current.consumerId())
    if (entries.length === 0) return
    const { listBackgroundDeliveryBatches, reserveBackgroundTaskDelivery } =
      await import("@/lib/db/background-tasks")
    const batches = await listBackgroundDeliveryBatches(
      sessionId,
      entries.map((entry) => entry.runId)
    )
    // One turn at a time: the first batch that may go is sent. A batch is
    // judged by what is in it, never by what arrived after it was sent once.
    let batch: { deliveryId: string; runIds: string[] } | undefined
    let batchEntries: BackgroundResultDeliveryEntry[] = []
    let wake = false
    const refused = new Set<boolean>()
    for (const candidate of batches) {
      const members = new Set(candidate)
      batchEntries = entries.filter((entry) => members.has(entry.runId))
      // Only job and hand-off ends are owed: taking a turn for them is a wake.
      wake = batchEntries.every((entry) => entry.job || entry.squadHandoff)
      if (wake) {
        // Old ends do not keep a new one waiting, nor the other way round.
        const old = isTooOldToWake(batchEntries)
        if (refused.has(old)) continue
        if (!(await admitWake(sessionId, batchEntries, session))) {
          refused.add(old)
          continue
        }
      }
      const reserved = await reserveBackgroundTaskDelivery(
        sessionId,
        candidate,
        computeStableDigest("background-result-delivery-v1", {
          sessionId,
          runIds: [...candidate].sort(),
        })
      )
      // Another window changed the batch meanwhile: a later drain judges it anew.
      if (reserved?.runIds.length !== candidate.length) return
      batch = reserved
      break
    }
    if (!batch) return
    const { childJobExecutionRunId } = await import("@/lib/execution/launch-child-run")
    // The outbox ids are not source execution ids: agent results name job
    // runs, while hand-offs retain the actual Squad attempt's run id.
    const runResults = batchEntries.filter((entry) => !entry.job && !entry.squadHandoff)
    const memberIds = [
      ...new Set(batchEntries.flatMap((entry) => entry.squadHandoff?.proposerId ?? [])),
    ]
    const accepted = await send(
      frameBackgroundResults(batchEntries),
      sessionId,
      batch.deliveryId,
      [
        ...backgroundResultRunIds(runResults).map(childJobExecutionRunId),
        ...batchEntries.flatMap((entry) => entry.squadHandoff?.squadRunId ?? []),
      ],
      memberIds.length > 0 ? { memberIds } : undefined
    )
    if (!accepted) return
    if (wake) {
      wakeLimiter.recordWake(sessionId, jobDeps.now())
      wakesInFlight.add(sessionId)
    }
    // Only remove the batch acknowledged by this receipt; another completion
    // may have arrived while the controller prepared and accepted the turn.
    const pending = pendingBySession.get(sessionId)
    for (const runId of batch.runIds) pending?.delete(runId)
    if (pending?.size === 0) pendingBySession.delete(sessionId)
    await markDeliveryState(batch.runIds, "delivered")
  } catch {
    // Refusal or storage failure leaves the durable batch pending for a later
    // drain with the same identity. No provider acceptance is inferred.
  } finally {
    deliveryLocks.delete(sessionId)
  }
}

/**
 * Whether a turn taken only for these ends may start now. Waits out the
 * coalescing window (a timer retries), refuses over the cap, over budget or
 * for old job ends, and says once per episode that results are waiting.
 */
async function admitWake(
  sessionId: string,
  entries: BackgroundResultDeliveryEntry[],
  session: { projectId?: string }
): Promise<boolean> {
  const count = entries.length
  const decision = wakeLimiter.decide(sessionId, jobDeps.now(), latestJobEnd(entries))
  if (decision.kind === "wait") {
    scheduleRetry(sessionId, decision.waitMs)
    return false
  }
  if (decision.kind !== "wake") {
    const reason = decision.kind === "too_old" ? "age" : "cap"
    if (decision.notify) void fireWakeDeferredNotification(sessionId, count, reason)
    return false
  }
  if (await jobDeps.isBudgetExhausted(session.projectId)) {
    void fireWakeDeferredNotification(sessionId, count, "budget")
    return false
  }
  return true
}

/** When the last of these ends came. A hand-off's end never counts as old. */
function latestJobEnd(entries: readonly BackgroundResultDeliveryEntry[]): number {
  return Math.max(...entries.map((entry) => (entry.job ? entry.settledAt : jobDeps.now())))
}

function isTooOldToWake(entries: readonly BackgroundResultDeliveryEntry[]): boolean {
  return jobDeps.now() - latestJobEnd(entries) > WAKE_MAX_AGE_MS
}

/** How much of a command names it in a notification. */
const EXPIRING_JOB_NAME_CHARS = 80

/** A conversation row that could not be read is asked for again after this. */
const SESSION_READ_RETRY_MS = 30_000

function scheduleRetry(sessionId: string, waitMs: number): void {
  const previous = wakeTimers.get(sessionId)
  if (previous !== undefined) jobDeps.cancel(previous)
  wakeTimers.set(
    sessionId,
    jobDeps.schedule(() => {
      wakeTimers.delete(sessionId)
      void attemptBackgroundResultDelivery(sessionId)
    }, waitMs)
  )
}

/**
 * Keep the job ends this consumer holds the delivery of. An end that another
 * device or the Host brain claimed is theirs, and one that a blocking call
 * returned is nobody's: it is marked skipped here. A claim that cannot be read
 * leaves the end pending for a later drain.
 */
async function keepClaimedJobEnds(
  sessionId: string,
  entries: BackgroundResultDeliveryEntry[],
  consumer: string
): Promise<BackgroundResultDeliveryEntry[]> {
  const jobs = entries.filter((entry) => entry.job)
  if (jobs.length === 0) return entries
  const verdicts = await Promise.all(
    jobs.map(async (entry) => {
      const kind = entry.job!.kind === "monitor" ? ("monitor" as const) : ("job" as const)
      const id = entry.jobId ?? supervisorIdOf({ runId: entry.runId, kind: entry.job!.kind })
      try {
        return { entry, claimed: await jobDeps.claimDelivery(kind, id, consumer) }
      } catch {
        return { entry, claimed: null }
      }
    })
  )
  const elsewhere = verdicts.filter((verdict) => verdict.claimed === false)
  if (elsewhere.length > 0) {
    const pending = pendingBySession.get(sessionId)
    for (const { entry } of elsewhere) pending?.delete(entry.runId)
    await markDeliveryState(
      elsewhere.map(({ entry }) => entry.runId),
      "skipped"
    )
  }
  const unread = new Set(
    verdicts.filter((verdict) => verdict.claimed === null).map(({ entry }) => entry.runId)
  )
  const lost = new Set(elsewhere.map(({ entry }) => entry.runId))
  return entries.filter((entry) => !lost.has(entry.runId) && !unread.has(entry.runId))
}

/** Union of the in-memory queue and journal `pending` rows (in-memory wins). */
async function collectDeliverable(sessionId: string): Promise<BackgroundResultDeliveryEntry[]> {
  const byRunId = new Map<string, BackgroundResultDeliveryEntry>()
  for (const record of await readOwedRows(sessionId)) {
    const entry = deliveryEntryFromJournal(record)
    if (entry) byRunId.set(record.runId, entry)
  }
  const queued = pendingBySession.get(sessionId)
  for (const [runId, entry] of queued ?? []) {
    if (!byRunId.has(runId) && (await wasDeliverySettled(runId))) queued?.delete(runId)
    else byRunId.set(runId, entry)
  }
  return [...byRunId.values()]
}

/** This conversation's owed rows. The read never touches another one's history. */
async function readOwedRows(sessionId: string): Promise<BackgroundTaskJournalRecord[]> {
  try {
    const { listBackgroundTaskRecords } = await import("@/lib/db/background-tasks")
    const rows = await listBackgroundTaskRecords({
      host: "renderer",
      sessionId,
      deliveryState: "pending",
    })
    return rows.filter((row) => row.kind === "subagent" || isSettledOutboxKind(row.kind))
  } catch {
    return []
  }
}

/** A queued result the journal says was given (or is owed to nobody) meanwhile. */
async function wasDeliverySettled(runId: string): Promise<boolean> {
  try {
    const { getBackgroundTaskRecord } = await import("@/lib/db/background-tasks")
    const state = (await getBackgroundTaskRecord(runId))?.deliveryState
    return state !== undefined && state !== "pending"
  } catch {
    return false
  }
}

async function markDeliveryState(
  runIds: string[],
  deliveryState: "pending" | "delivered" | "orphaned" | "skipped"
): Promise<void> {
  try {
    const { updateBackgroundTaskRecord } = await import("@/lib/db/background-tasks")
    const deliveredAt = deliveryState === "delivered" ? { deliveredAt: Date.now() } : {}
    await Promise.all(
      runIds.map((runId) => updateBackgroundTaskRecord(runId, { deliveryState, ...deliveredAt }))
    )
  } catch {
    // Best-effort durable mirror; the in-memory queue already drove delivery.
  }
}

async function fireCompletionNotification(
  runId: string,
  meta: BackgroundTaskStartMeta,
  entry: BackgroundResultDeliveryEntry
): Promise<void> {
  try {
    const { notify } = await import("@/lib/notifications/runtime")
    const elapsed = formatElapsed(entry.settledAt - entry.startedAt)
    const strings = notifyStrings
    const title = strings
      ? strings.title({ subagentId: meta.subagentId, status: entry.status, elapsed })
      : `Background subagent "${meta.subagentId}" ${entry.status === "done" ? "finished" : "failed"} (${elapsed})`
    const body = strings ? strings.body({ runId }) : `Run ${runId}`
    await notify(
      {
        source: "session",
        level: entry.status === "done" ? "success" : "error",
        title,
        body,
        channels: ["center", "toast"],
        groupKey: runId,
        sourceRef: { kind: "background-run", id: runId },
        directed: true,
      },
      { personalContext: { executionRunId: `execution:job:${runId}` } }
    )
  } catch {
    // Notifications are best-effort; delivery/journal state is unaffected.
  }
}

/** Nobody is left to read the result where it belongs, so a person is told whose it was and where it is. */
async function fireHandoffLostNotification(handoff: BackgroundSquadHandoffFacts): Promise<void> {
  try {
    const [{ notify }, { resolveCharacterById }] = await Promise.all([
      import("@/lib/notifications/runtime"),
      import("@/lib/db/characters"),
    ])
    const { squadName, squadRunId, proposerId } = handoff
    const memberName = (await resolveCharacterById(proposerId).catch(() => undefined))?.name
    await notify(
      {
        source: "agent-team",
        level: "warning",
        title:
          notifyStrings?.handoffLostTitle?.({ squadName }) ??
          `Squad "${squadName}" finished, but the chat it worked for was deleted`,
        body:
          notifyStrings?.handoffLostBody?.({ memberName }) ??
          `${memberName ? `It was meant for ${memberName} and` : "The result"} was not sent anywhere. Open the run to read it.`,
        href: `/agent-runs?run=${encodeURIComponent(squadRunId)}`,
        channels: ["center", "toast"],
        dedupeKey: `squad-handoff-lost:${squadRunId}`,
        sourceRef: { kind: "run", id: squadRunId },
        directed: true,
      },
      { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
    )
  } catch {
    // Notifications are best-effort; the Squad's own run keeps the result.
  }
}

async function fireWakeDeferredNotification(
  sessionId: string,
  count: number,
  reason: WakeDeferredReason
): Promise<void> {
  try {
    const { notify } = await import("@/lib/notifications/runtime")
    const strings = notifyStrings
    await notify(
      {
        source: "session",
        level: "info",
        title:
          strings?.wakeDeferredTitle?.({ count, reason }) ??
          `${count} background job result(s) are waiting`,
        body:
          strings?.wakeDeferredBody?.({ reason }) ??
          (reason === "budget"
            ? "The spending limit is reached, so the conversation was not started for them."
            : "They will reach the conversation with its next turn."),
        channels: ["center", "toast"],
        groupKey: `background-wake:${sessionId}`,
        dedupeKey: `background-wake:${sessionId}:${reason}`,
        sourceRef: { kind: "session", id: sessionId },
        directed: true,
      },
      { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
    )
  } catch {
    // Notifications are best-effort; the results stay pending either way.
  }
}

/** Tell the user, once for each time limit, that a detached job is about to be stopped. */
export async function onBackgroundJobExpiring(job: BackgroundJobExpiring): Promise<void> {
  const { notify } = await import("@/lib/notifications/runtime")
  const name = (job.label ?? job.command).slice(0, EXPIRING_JOB_NAME_CHARS)
  const expiresAt = new Date(job.expiresAtMs)
  const key = `background-job-expiring:${job.jobId}:${job.expiresAtMs}`
  await notify(
    {
      source: "session",
      level: "warning",
      title:
        notifyStrings?.jobExpiringTitle?.({ name, expiresAt }) ??
        `"${name}" will be stopped at ${expiresAt.toLocaleTimeString()}`,
      body:
        notifyStrings?.jobExpiringBody?.() ??
        "A background command may run for 24 hours. Extend it in the Job Center to keep it.",
      channels: ["center", "toast"],
      dedupeKey: key,
      operationKey: key,
      directed: true,
    },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
}
