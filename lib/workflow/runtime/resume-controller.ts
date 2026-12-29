/**
 * Boot-time resume controller.
 *
 * On app start, continues every run a dead process left unfinished. Two
 * sources name them: the Rust mirror (`workflow_reload_in_flight_runs`), and
 * the durable `workflowRuns` table itself, because an admission records its
 * `pending` run (and hands out its run id) before the first mirror write, so a
 * crash in between leaves a run only Dexie knows about.
 *
 * A browser or a phone has no mirror, and its table also holds copies of a
 * paired Host's runs. It continues the runs it started itself and no others
 * (`own-runs.ts`). Its tabs share one table, so a run is also left unfinished
 * when only its tab closes: {@link watchAbandonedRuns} keeps looking.
 *
 * The Dexie row is the source of truth for WHAT to continue: its frozen
 * snapshot, its original trigger (kind, node, payload, binding, origin time),
 * its formal binding and invocation, its origin and its draft bounds. A
 * formal run continues through its invocation (`resumeAdmittedRun`), so the
 * invocation settles with the run; a draft run re-enters the orchestrator,
 * which inherits the rest from the row. The IdempotencyCache (hydrated from
 * the durable event log) replays completed steps with the routes they chose.
 *
 * Replays are dispatched concurrently and this function returns once they
 * are under way — a resumed run that waits hours on an approval must not hold
 * up the others, nor the boot sequence that called this. A run whose lease
 * is still held by another executor (a fast restart leaves the dead process's
 * lease live for up to its TTL) is re-checked when that lease expires, and
 * keeps being followed while a live executor renews it. For a marked run the
 * lock its executor held says at once whether that executor is gone.
 *
 * Runs another runtime synthesized go through that runtime, which registers a
 * {@link RunRecoveryOwner}. One that recovers its runs itself (Agent Team runs,
 * `__team__:` workflow ids) has them left alone: replaying a team run here
 * would execute team nodes without the team run context they need
 * (ADR-0217). One that gives a `resume` (plan runs, `__plan__:` ids) has its
 * runs found, checked and dispatched here like any other, and continues each
 * itself, so the run context comes back and the owner settles with the run.
 */

import { getDb } from "@/lib/db/schema"
import { subscribeWorkflowWaitpointChanges } from "@/lib/db/workflow-waitpoints"
import { bootReplayAllowed, whenBootReplayAllowed } from "@/lib/runtime/boot-replay"
import { runWorkflow } from "./orchestrator"
import { resumeAdmittedRun } from "./execution-authority"
import { ackRunCompleted, hasNativeWorkflowPlane, reloadInFlightRuns } from "./tauri-bridge"
import { drivableRuns } from "./own-runs"
import { DEFAULT_LEASE_TTL_MS, getExecutorId, isExecutorAlive, releaseRunLease } from "./run-lease"
import { isRunLive } from "./run-cancel-registry"
import { drainWorkflowRunQueue, isQueuedWorkflowRun, originalTriggerOf } from "./run-queue"
export { originalTriggerOf }
import type {
  InFlightRunRow,
  RunStatus,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"

/** Statuses a dead process can leave behind that the boot scan continues. */
const RESUMABLE_STATUSES: readonly RunStatus[] = ["pending", "running"]
const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set(["succeeded", "failed", "cancelled"])

/** Slack after a lease's expiry before it is re-checked. */
const LEASE_RECHECK_SLACK_MS = 250
/** How soon to look again at a run whose executor lives but renews late. */
const LATE_EXECUTOR_RECHECK_MS = 10_000

export interface ResumeSettlement {
  succeeded: number
  failed: number
  /** Ended up waiting on a human (approval, input). */
  waiting: number
  /** Another executor claimed the run first; it is driving it. */
  elsewhere: number
}

export interface ResumeResult {
  /** Distinct runs the mirror and the run table named. */
  attempted: number
  /** Replays dispatched now. */
  started: number
  /** Held by another executor's live lease; re-checked when it expires. */
  deferred: number
  /** Nothing to continue: no durable row, no snapshot, or already finished. */
  skipped: number
  /** Rows a registered recovery owner recovers itself; not replayed here. */
  delegated: number
  /**
   * Boot replays are held (ADR-0260 §4): nothing was scanned or dispatched
   * now. The scan runs once they may, and `settled` waits for its replays.
   */
  held: boolean
  /** Settles once every replay dispatched by this scan has returned. */
  settled: Promise<ResumeSettlement>
}

export interface ResumeOptions {
  /**
   * Aborting stops the deferred lease re-checks (the runtime is shutting
   * down). It never cancels a replay already under way: a resumed run belongs
   * to the Host, not to the component lifecycle that started the scan.
   */
  signal?: AbortSignal
}

/** A runtime that owns the recovery of the workflow runs it synthesized. */
export interface RunRecoveryOwner {
  id: string
  owns(row: InFlightRunRow): boolean
  /**
   * Continue an owned run the scan found resumable, not live here and not
   * leased elsewhere. Absent: the owner recovers its runs on its own, and the
   * scan leaves them alone (`delegated`).
   */
  resume?(row: WorkflowRunRow): Promise<RunStatus>
}

const recoveryOwners = new Map<string, RunRecoveryOwner>()

/** Register (or replace, by id) a recovery owner. Returns its unregister. */
export function registerRunRecoveryOwner(owner: RunRecoveryOwner): () => void {
  recoveryOwners.set(owner.id, owner)
  return () => {
    if (recoveryOwners.get(owner.id) === owner) recoveryOwners.delete(owner.id)
  }
}

function recoveryOwnerOf(row: InFlightRunRow): RunRecoveryOwner | undefined {
  for (const owner of recoveryOwners.values()) if (owner.owns(row)) return owner
  return undefined
}

function inFlightViewOf(row: WorkflowRunRow): InFlightRunRow {
  return {
    runId: row.id,
    workflowId: row.workflowId,
    ...(row.lastCompletedStepId ? { lastStepId: row.lastCompletedStepId } : {}),
    snapshot: row.workflowSnapshot,
    startedAt: row.startedAt,
  }
}

/**
 * When to look again at a run another executor may be driving, or `undefined`
 * when this one may drive it now.
 */
async function heldUntil(row: WorkflowRunRow): Promise<number | undefined> {
  const now = Date.now()
  const { lease } = row
  if (lease?.ownerId === getExecutorId()) return undefined
  const leaseEnd = lease && lease.expiresAt > now ? lease.expiresAt : undefined
  // Whoever drives an unmarked run may hold no lock, so its lease decides.
  if (!row.startedOnDeviceId) return leaseEnd
  if (!lease) {
    // Another tab may have admitted it a moment ago and be about to claim it.
    const claimedBy = row.startedAt + DEFAULT_LEASE_TTL_MS
    return claimedBy > now ? claimedBy : undefined
  }
  const alive = await isExecutorAlive(lease.ownerId)
  if (alive === undefined) return leaseEnd
  if (alive) return leaseEnd ?? now + LATE_EXECUTOR_RECHECK_MS
  // Its tab is gone. The lease it left would refuse this executor until it ends.
  await releaseRunLease(row.id, lease.ownerId, lease.claimedAt)
  return undefined
}

/** The runs the mirror and the run table name as unfinished. */
async function inFlightCandidates(): Promise<Map<string, InFlightRunRow | undefined>> {
  const mirrorRows = await reloadInFlightRuns()
  const candidates = new Map<string, InFlightRunRow | undefined>()
  for (const row of mirrorRows) candidates.set(row.runId, row)
  const drivable = await drivableRuns()
  const durable = await getDb()
    .workflowRuns.where("status")
    .anyOf(RESUMABLE_STATUSES as RunStatus[])
    .toArray()
  for (const row of durable) {
    if (drivable(row) && !candidates.has(row.id)) candidates.set(row.id, undefined)
  }
  return candidates
}

const NOTHING_SETTLED: ResumeSettlement = { succeeded: 0, failed: 0, waiting: 0, elsewhere: 0 }

/**
 * Continue every run a dead process left unfinished. Returns a summary as
 * soon as the replays are dispatched; `settled` resolves when they return.
 *
 * While boot replays are held (ADR-0260 §4) it returns at once with `held`,
 * reports how many runs wait, and scans once they may run: a held start must
 * not hold the rest of the runtime's startup either.
 */
export async function resumeInFlightRuns(options: ResumeOptions = {}): Promise<ResumeResult> {
  if (!bootReplayAllowed()) {
    const settled = whenBootReplayAllowed(
      "workflow-resume",
      async () => (await inFlightCandidates()).size
    ).then(async () => {
      if (options.signal?.aborted) return NOTHING_SETTLED
      return (await resumeInFlightRuns(options)).settled
    })
    return { attempted: 0, started: 0, deferred: 0, skipped: 0, delegated: 0, held: true, settled }
  }
  const candidates = await inFlightCandidates()
  const db = getDb()

  const replays: Promise<RunStatus>[] = []
  const queuedWorkflowIds = new Set<string>()
  const result: Omit<ResumeResult, "settled"> = {
    attempted: candidates.size,
    started: 0,
    deferred: 0,
    skipped: 0,
    delegated: 0,
    held: false,
  }
  for (const [runId, mirrorRow] of candidates) {
    const row = await db.workflowRuns.get(runId)
    const view = row ? inFlightViewOf(row) : mirrorRow
    const owner = view ? recoveryOwnerOf(view) : undefined
    if (owner && !owner.resume) {
      result.delegated += 1
      continue
    }
    // Without its durable row there is nothing faithful to continue: the
    // trigger, binding and event log live there. A mirror row whose run row is
    // gone belongs to data this account no longer holds; it is left as is.
    if (!row || !row.workflowSnapshot?.id) {
      if (!row)
        console.warn(`workflow resume controller: run ${runId} has no durable row; skipping`)
      result.skipped += 1
      continue
    }
    if (TERMINAL_STATUSES.has(row.status) || !RESUMABLE_STATUSES.includes(row.status)) {
      if (TERMINAL_STATUSES.has(row.status)) await ackRunCompleted(runId)
      result.skipped += 1
      continue
    }
    if (isQueuedWorkflowRun(row)) {
      // Queued runs must wait for FIFO slot promotion so concurrency limits
      // remain enforced across restarts (Gap 3).
      queuedWorkflowIds.add(row.workflowId)
      result.deferred += 1
      continue
    }
    if (isRunLive(runId)) {
      // Already driven by this process (admitted while the scan ran).
      result.skipped += 1
      continue
    }
    const held = await heldUntil(row)
    if (held !== undefined) {
      result.deferred += 1
      followLease(runId, held, options.signal)
      continue
    }
    result.started += 1
    replays.push(replay(row))
  }

  for (const workflowId of queuedWorkflowIds) {
    void drainWorkflowRunQueue(workflowId).catch(() => undefined)
  }

  return { ...result, settled: settle(replays) }
}

async function settle(replays: Promise<RunStatus>[]): Promise<ResumeSettlement> {
  const settlement: ResumeSettlement = { succeeded: 0, failed: 0, waiting: 0, elsewhere: 0 }
  for (const outcome of await Promise.allSettled(replays)) {
    if (outcome.status === "rejected") settlement.failed += 1
    else if (outcome.value === "succeeded") settlement.succeeded += 1
    else if (outcome.value === "waiting" || outcome.value === "paused") settlement.waiting += 1
    else if (outcome.value === "running" || outcome.value === "pending") settlement.elsewhere += 1
    else settlement.failed += 1
  }
  return settlement
}

async function replay(row: WorkflowRunRow): Promise<RunStatus> {
  try {
    const owner = recoveryOwnerOf(inFlightViewOf(row))
    if (owner) {
      // Registered between the scan and a lease re-check without a `resume`:
      // the owner recovers it, so this process does not touch it.
      if (!owner.resume) return row.status
      return await owner.resume(row)
    }
    const formal = await resumeAdmittedRun(row.id)
    if (formal) return formal.result.status
    const result = await runWorkflow({
      workflow: row.workflowSnapshot,
      trigger: originalTriggerOf(row),
      runId: row.id,
    })
    return result.status
  } catch (err) {
    console.error("workflow resume controller: replay threw", {
      runId: row.id,
      error: err instanceof Error ? err.message : String(err),
    })
    throw err
  }
}

/** Runs waiting for a re-check, so a repeated scan does not follow one twice. */
const followedRuns = new Set<string>()

/**
 * Re-check a run whose lease another executor held at boot, once that lease
 * expires. A dead process stops renewing, so its lease lapses and the run is
 * continued here; a live executor keeps renewing, and the run is followed to
 * its next expiry until it finishes or is taken over.
 */
function followLease(runId: string, expiresAt: number, signal?: AbortSignal): void {
  if (signal?.aborted || followedRuns.has(runId)) return
  followedRuns.add(runId)
  const timer = setTimeout(
    () => {
      signal?.removeEventListener("abort", stop)
      followedRuns.delete(runId)
      void continueUnlessHeld(runId, signal)
    },
    Math.max(0, expiresAt - Date.now()) + LEASE_RECHECK_SLACK_MS
  )
  const stop = () => {
    clearTimeout(timer)
    followedRuns.delete(runId)
  }
  signal?.addEventListener("abort", stop, { once: true })
}

/** Continue one run here, or follow it while another executor drives it. */
async function continueUnlessHeld(runId: string, signal?: AbortSignal): Promise<void> {
  try {
    if (signal?.aborted) return
    const row = await getDb().workflowRuns.get(runId)
    if (signal?.aborted) return
    if (!row || !RESUMABLE_STATUSES.includes(row.status) || isRunLive(runId)) return
    // Its place in the queue starts it.
    if (isQueuedWorkflowRun(row)) return
    const held = await heldUntil(row)
    if (signal?.aborted) return
    if (held !== undefined) {
      followLease(runId, held, signal)
      return
    }
    await replay(row).catch(() => undefined)
  } catch (err) {
    console.warn("workflow resume controller: lease re-check failed", {
      runId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * Continue runs whose tab closed after this one had scanned the table: when
 * the person comes back to this tab, and when a wait of such a run is answered
 * here. Without this the answer would be recorded and change nothing.
 *
 * Only a browser or a phone needs it; a Host drives all its runs itself.
 * Returns its uninstall.
 */
export function watchAbandonedRuns(options: ResumeOptions = {}): () => void {
  if (hasNativeWorkflowPlane()) return () => undefined
  const controller = new AbortController()
  const stop = () => controller.abort()
  if (options.signal?.aborted) return stop
  options.signal?.addEventListener("abort", stop, { once: true })
  const { signal } = controller

  // Waits are never synced, so one that is stored here belongs to a run this
  // browser drove, marked or not.
  const unsubscribe = subscribeWorkflowWaitpointChanges((waitpoint) => {
    if (waitpoint.status !== "pending") void continueUnlessHeld(waitpoint.runId, signal)
  })
  signal.addEventListener("abort", unsubscribe, { once: true })

  let scanning = false
  const onFocus = async () => {
    if (scanning) return
    scanning = true
    try {
      await resumeInFlightRuns({ signal })
    } catch (err) {
      console.warn("workflow resume controller: scan on focus failed", {
        error: err instanceof Error ? err.message : String(err),
      })
    } finally {
      scanning = false
    }
  }
  window.addEventListener("focus", onFocus, { signal })
  return () => {
    options.signal?.removeEventListener("abort", stop)
    stop()
  }
}
