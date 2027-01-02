/**
 * Durable FIFO capacity queue & unified run admission receipts (Gap 3).
 *
 * When a workflow sets `settings.overflow = { mode: "queue", maxQueueDepth }`,
 * runs admitted while all concurrency slots are full persist as `pending` rows
 * stamped with `queuedAt`. Whenever a slot opens (terminal run commit, run
 * cancellation, or boot recovery), `drainWorkflowRunQueue` atomically promotes
 * the oldest non-cancelled queued row in FIFO order and dispatches it.
 *
 * A promoted row (`pending`, no `queuedAt`) holds a slot until its runner
 * writes it. One whose dispatch ends without that (the runner refused it, the
 * import failed) is failed here, so a slot is never held by a run nothing is
 * going to start.
 */

import Dexie from "dexie"
import { getDb, isDatabaseClosedError } from "@/lib/db/schema"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import type { WorkflowInvocation } from "@cognia/plugin-contract/types/workflow/deployment"
import type {
  RunStatus,
  TriggerEvent,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { WorkflowWaitpoint } from "@cognia/plugin-contract/types/workflow/waitpoint"
import { settleRunInvocation } from "@/lib/db/workflow-invocations"
import { cancelRunWaitpoints } from "@/lib/db/workflow-waitpoints"
import { announceRunWaitsEnded } from "./approval-notify"
import { appendEvent, isFormalProductionWorkflowRun, workflowRunSamplingKey } from "./event-log"
import { deliverWorkflowCompletion, oweWorkflowCompletion } from "./workflow-completion-delivery"
import { countWorkflowRunCapacity } from "./run-admission"
import { drivableRuns } from "./own-runs"
import { isRunLive } from "./run-cancel-registry"
import { getExecutorId } from "./run-lease"

/** Error code of a promoted run whose dispatch ended without starting it. */
export const WORKFLOW_DISPATCH_FAILED_CODE = "workflow_dispatch_failed"

export type WorkflowRunReceiptState = RunStatus | "queued" | "refused"

export interface WorkflowRunReceipt {
  runId: string
  workflowId: string
  invocationId?: string
  versionId?: string
  state: WorkflowRunReceiptState
  host: string
  queuedAt?: number
  startedAt: number
  completedAt?: number
  refusalReason?: string
}

export function isQueuedWorkflowRun(run: Pick<WorkflowRunRow, "status" | "queuedAt">): boolean {
  return run.status === "pending" && run.queuedAt !== undefined
}

/** Build a unified observable receipt from durable run + optional invocation rows. */
export function buildWorkflowRunReceipt(
  run: WorkflowRunRow,
  invocation?: WorkflowInvocation
): WorkflowRunReceipt {
  const host = invocation?.placement?.hostRef ?? "local"
  const refused =
    invocation?.placement?.state === "refused" ||
    run.error?.code === "workflow_concurrency_limit" ||
    run.error?.code === "workflow_queue_full"
  const state: WorkflowRunReceiptState = refused
    ? "refused"
    : isQueuedWorkflowRun(run)
      ? "queued"
      : run.status
  const refusalReason =
    invocation?.placement?.refusal?.message ?? (refused ? run.error?.message : undefined)

  return {
    runId: run.id,
    workflowId: run.workflowId,
    ...(run.executionBinding?.invocationId
      ? { invocationId: run.executionBinding.invocationId }
      : {}),
    ...(run.versionId ? { versionId: run.versionId } : {}),
    state,
    host,
    ...(run.queuedAt !== undefined ? { queuedAt: run.queuedAt } : {}),
    startedAt: run.startedAt,
    ...(run.completedAt !== undefined ? { completedAt: run.completedAt } : {}),
    ...(refusalReason ? { refusalReason } : {}),
  }
}

/** List queued runs for one workflow in FIFO order (oldest first). */
export async function listQueuedWorkflowRuns(workflowId: string): Promise<WorkflowRunRow[]> {
  const pending = await getDb()
    .workflowRuns.where("[workflowId+status]")
    .equals([workflowId, "pending"])
    .toArray()
  return pending
    .filter((row) => row.queuedAt !== undefined && row.cancelRequestedAt === undefined)
    .sort((left, right) => left.queuedAt! - right.queuedAt! || left.id.localeCompare(right.id))
}

/**
 * Atomically claim one free concurrency slot for the oldest queued run of
 * `workflowId` by clearing `queuedAt`. Returns `undefined` when either no slot
 * is free or the queue is empty. Runs another device started stay in its queue.
 */
export async function promoteNextQueuedRun(
  workflowId: string,
  drivableHere?: (row: WorkflowRunRow) => boolean
): Promise<WorkflowRunRow | undefined> {
  const db = getDb()
  const drivable = drivableHere ?? (await drivableRuns())
  return Dexie.ignoreTransaction(() =>
    db.transaction("rw", db.workflowRuns, async () => {
      const pending = await db.workflowRuns
        .where("[workflowId+status]")
        .equals([workflowId, "pending"])
        .toArray()
      const queued = pending
        .filter(
          (row) =>
            row.queuedAt !== undefined && row.cancelRequestedAt === undefined && drivable(row)
        )
        .sort((left, right) => left.queuedAt! - right.queuedAt! || left.id.localeCompare(right.id))
      const next = queued[0]
      if (!next) return undefined

      const limit = Math.max(1, next.workflowSnapshot?.settings?.concurrency ?? 1)
      const { active } = await countWorkflowRunCapacity(workflowId, pending)
      if (active >= limit) return undefined

      const promoted: WorkflowRunRow = { ...next }
      delete promoted.queuedAt
      await db.workflowRuns.put(promoted)
      return promoted
    })
  )
}

/** The trigger the run was admitted with, exactly as its row recorded it. */
export function originalTriggerOf(row: WorkflowRunRow): TriggerEvent {
  return {
    workflowId: row.workflowId,
    kind: row.triggerKind,
    ...(row.triggerId ? { triggerId: row.triggerId } : {}),
    ...(row.triggerBinding ? { binding: row.triggerBinding } : {}),
    payload: row.triggerPayload,
    originAt: row.triggerOriginAt ?? row.startedAt,
  }
}

/**
 * Fail a run that was admitted but never started: its dispatch, a boot replay
 * or its own validation gave up before the runner wrote the row. Until then
 * it counts as active and holds a concurrency slot. A row that is terminal,
 * that this process is driving, or whose live lease another executor holds is
 * left alone; with `onlyPending`, so is one that got past `pending`. Returns
 * the failed row, or `undefined` when nothing changed.
 */
export async function failUnstartedWorkflowRun(
  runId: string,
  error: { code: string; message: string },
  options: { onlyPending?: boolean; emitFailureEvent?: boolean } = {}
): Promise<WorkflowRunRow | undefined> {
  const db = getDb()
  let endedWaits: WorkflowWaitpoint[] = []
  const tables = [
    db.workflowRuns,
    db.workflowInvocations,
    db.workflowRunEvents,
    db.workflowWaitpoints,
    db.hostDispatchQueue,
  ]
  const failed = await Dexie.ignoreTransaction(() =>
    db.transaction("rw", tables, async () => {
      const row = await db.workflowRuns.get(runId)
      if (!row || isRunLive(runId)) return undefined
      if (row.status !== "pending" && (options.onlyPending || row.status !== "running")) {
        return undefined
      }
      if (options.onlyPending && row.queuedAt !== undefined) return undefined
      const now = Date.now()
      if (row.lease && row.lease.expiresAt > now && row.lease.ownerId !== getExecutorId()) {
        return undefined
      }
      const next: WorkflowRunRow = { ...row, status: "failed", completedAt: now, error }
      delete next.queuedAt
      delete next.lease
      await db.workflowRuns.put(next)
      if (options.emitFailureEvent !== false) {
        await appendEvent({ runId, type: "run_failed", level: "error", payload: error })
      }
      endedWaits = await cancelRunWaitpoints(runId, now)
      await settleRunInvocation(next, now)
      await oweWorkflowCompletion(next)
      return next
    })
  )
  await announceRunWaitsEnded(endedWaits)
  if (failed) void deliverWorkflowCompletion(runId).catch(() => undefined)
  if (failed && options.emitFailureEvent !== false) {
    if (isFormalProductionWorkflowRun(failed)) {
      const durationMs = Math.max(0, (failed.completedAt ?? Date.now()) - failed.startedAt)
      void trackEvent(
        "workflow.run.failed",
        {
          runId,
          durationMs,
          ...(error.code ? { errorCode: error.code } : {}),
        },
        { correlationSamplingKey: workflowRunSamplingKey(runId) }
      )
    }
  }
  return failed
}

export interface DrainQueueOptions {
  /** Override dispatch in unit tests to observe promotion without full execution. */
  dispatch?: (row: WorkflowRunRow) => Promise<unknown>
}

/** Start a promoted row the way it was admitted. Settles when its run does. */
async function dispatchPromotedRun(row: WorkflowRunRow): Promise<void> {
  if (row.executionBinding) {
    const { resumeAdmittedRun } = await import("./execution-authority")
    await resumeAdmittedRun(row.id)
    return
  }
  const { runWorkflow } = await import("./orchestrator")
  await runWorkflow({
    workflow: row.workflowSnapshot,
    trigger: originalTriggerOf(row),
    runId: row.id,
  })
}

/** Delays before draining again after promotion itself failed. */
const DRAIN_RETRY_DELAYS_MS = [1_000, 5_000, 30_000] as const

/** A drain in progress for a workflow, and whether a slot opened meanwhile. */
const activeDrains = new Map<string, { again: boolean }>()
const drainRetryAttempts = new Map<string, number>()

function scheduleDrainRetry(workflowId: string, options: DrainQueueOptions, error: unknown): void {
  const attempt = drainRetryAttempts.get(workflowId) ?? 0
  const delay = DRAIN_RETRY_DELAYS_MS[attempt]
  if (delay === undefined) {
    drainRetryAttempts.delete(workflowId)
    console.error(`Workflow ${workflowId}: queued runs could not be promoted; giving up`, error)
    return
  }
  console.warn(`Workflow ${workflowId}: promoting a queued run failed; retrying`, error)
  drainRetryAttempts.set(workflowId, attempt + 1)
  const timer = setTimeout(() => {
    void drainWorkflowRunQueue(workflowId, options).catch(() => undefined)
  }, delay)
  ;(timer as { unref?: () => void }).unref?.()
}

/**
 * After a promoted run's dispatch settles: if nothing admitted it, fail it so
 * its slot frees, and drain again for the slot.
 */
async function settlePromotedRun(
  workflowId: string,
  runId: string,
  outcome: { error?: unknown },
  options: DrainQueueOptions
): Promise<void> {
  const reason =
    outcome.error === undefined
      ? "the runner did not start it"
      : outcome.error instanceof Error
        ? outcome.error.message
        : String(outcome.error)
  const failed = await failUnstartedWorkflowRun(
    runId,
    {
      code: WORKFLOW_DISPATCH_FAILED_CODE,
      message: `Queued run could not be started: ${reason}`,
    },
    { onlyPending: true }
  ).catch(() => undefined)
  if (failed) await drainWorkflowRunQueue(workflowId, options)
}

/**
 * Promote and dispatch queued runs for `workflowId` up to its concurrency cap.
 * Non-blocking for dispatched runs: returns the promoted run IDs as soon as
 * they are claimed and started.
 *
 * Drains of one workflow never overlap. A call that arrives while one runs
 * (another slot opened) makes that drain look again before it ends, so a slot
 * freed after its last capacity check is still filled. It then returns `[]`.
 */
export async function drainWorkflowRunQueue(
  workflowId: string,
  options: DrainQueueOptions = {}
): Promise<string[]> {
  const running = activeDrains.get(workflowId)
  if (running) {
    running.again = true
    return []
  }
  const state = { again: false }
  activeDrains.set(workflowId, state)
  const promotedIds: string[] = []
  try {
    do {
      state.again = false
      const drivable = await drivableRuns()
      while (true) {
        let next: WorkflowRunRow | undefined
        try {
          next = await promoteNextQueuedRun(workflowId, drivable)
        } catch (error) {
          // A closed database (account switch, shutdown) has nothing to
          // drain; anything else is retried a few times, then reported.
          if (!isDatabaseClosedError(error)) scheduleDrainRetry(workflowId, options, error)
          return promotedIds
        }
        drainRetryAttempts.delete(workflowId)
        if (!next) break
        promotedIds.push(next.id)
        const row = next
        const dispatched = options.dispatch ? options.dispatch(row) : dispatchPromotedRun(row)
        void dispatched
          .then(
            () => ({}),
            (error: unknown) => ({ error })
          )
          .then((outcome) => settlePromotedRun(workflowId, row.id, outcome, options))
          .catch(() => undefined)
      }
    } while (state.again)
    return promotedIds
  } finally {
    activeDrains.delete(workflowId)
  }
}
