/**
 * Durable FIFO capacity queue & unified run admission receipts (Gap 3).
 *
 * When a workflow sets `settings.overflow = { mode: "queue", maxQueueDepth }`,
 * runs admitted while all concurrency slots are full persist as `pending` rows
 * stamped with `queuedAt`. Whenever a slot opens (terminal run commit, run
 * cancellation, or boot recovery), `drainWorkflowRunQueue` atomically promotes
 * the oldest non-cancelled queued row in FIFO order and dispatches it.
 */

import Dexie from "dexie"
import { getDb } from "@/lib/db/schema"
import type { WorkflowInvocation } from "@/types/workflow/deployment"
import type { RunStatus, TriggerEvent, WorkflowRunRow } from "@/types/workflow/visual"
import { countWorkflowRunCapacity } from "./run-admission"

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
 * is free or the queue is empty.
 */
export async function promoteNextQueuedRun(
  workflowId: string
): Promise<WorkflowRunRow | undefined> {
  const db = getDb()
  return Dexie.ignoreTransaction(() =>
    db.transaction("rw", db.workflowRuns, async () => {
      const pending = await db.workflowRuns
        .where("[workflowId+status]")
        .equals([workflowId, "pending"])
        .toArray()
      const queued = pending
        .filter((row) => row.queuedAt !== undefined && row.cancelRequestedAt === undefined)
        .sort((left, right) => left.queuedAt! - right.queuedAt! || left.id.localeCompare(right.id))
      const next = queued[0]
      if (!next) return undefined

      const limit = Math.max(1, next.workflowSnapshot?.settings?.concurrency ?? 1)
      const { active } = await countWorkflowRunCapacity(workflowId)
      if (active >= limit) return undefined

      const promoted: WorkflowRunRow = { ...next }
      delete promoted.queuedAt
      await db.workflowRuns.put(promoted)
      return promoted
    })
  )
}

function triggerFromRun(row: WorkflowRunRow): TriggerEvent {
  return {
    workflowId: row.workflowId,
    kind: row.triggerKind,
    ...(row.triggerId ? { triggerId: row.triggerId } : {}),
    ...(row.triggerBinding ? { binding: row.triggerBinding } : {}),
    payload: row.triggerPayload,
    originAt: row.triggerOriginAt ?? row.startedAt,
  }
}

export interface DrainQueueOptions {
  /** Override dispatch in unit tests to observe promotion without full execution. */
  dispatch?: (row: WorkflowRunRow) => Promise<unknown>
}

const drainingWorkflows = new Set<string>()

/**
 * Promote and dispatch queued runs for `workflowId` up to its concurrency cap.
 * Non-blocking for dispatched runs: returns the promoted run IDs as soon as
 * they are claimed and started.
 */
export async function drainWorkflowRunQueue(
  workflowId: string,
  options: DrainQueueOptions = {}
): Promise<string[]> {
  if (drainingWorkflows.has(workflowId)) return []
  drainingWorkflows.add(workflowId)
  const promotedIds: string[] = []
  try {
    while (true) {
      let next: WorkflowRunRow | undefined
      try {
        next = await promoteNextQueuedRun(workflowId)
      } catch {
        // DB may be closed during test teardown — stop draining quietly.
        break
      }
      if (!next) break
      promotedIds.push(next.id)
      const dispatch = options.dispatch
      if (dispatch) {
        void dispatch(next).catch(() => undefined)
      } else {
        const row = next
        void (async () => {
          try {
            if (row.executionBinding) {
              const { resumeAdmittedRun } = await import("./execution-authority")
              await resumeAdmittedRun(row.id)
            } else {
              const { runWorkflow } = await import("./orchestrator")
              await runWorkflow({
                workflow: row.workflowSnapshot,
                trigger: triggerFromRun(row),
                runId: row.id,
              })
            }
          } catch {
            // Execution errors are recorded on the durable run row by the runner.
          }
        })()
      }
    }
    return promotedIds
  } finally {
    drainingWorkflows.delete(workflowId)
  }
}
