/**
 * Cross-device workflow-run cancellation (ADR 0061 P4) — the single cancel
 * entry every remote surface shares (companion `workflow_cancel_run`,
 * remote-control `workflow.cancel`).
 *
 * Cancellation commits its fence before acknowledging or signalling:
 *  1. A live foreign lease receives `cancelRequestedAt`; its heartbeat or
 *     recovery driver honors the marker without starting more work.
 *  2. A locally owned or unleased row becomes durably cancelled, then a live
 *     local controller is aborted so the orchestrator releases its resources.
 *  3. With no live controller, notify companions of the soft-cancelled row.
 * Atomic admission and terminal outcome writes preserve either fence.
 */

import { getDb } from "@/lib/db/schema"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { enqueueRunEvent, isFormalProductionWorkflowRun, workflowRunSamplingKey } from "./event-log"
import { requestCancelRun } from "./run-cancel-registry"
import { getExecutorId } from "./run-lease"
import { notifyCompanionsOfRunState } from "./companion-run-events"
import { drainWorkflowRunQueue } from "./run-queue"

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled"])

export type CancelRunMode = "aborted" | "lease-signalled" | "soft-cancelled" | "noop"

export interface CancelRunResult {
  cancelled: boolean
  /** True when the run was aborted live in this process. */
  live: boolean
  mode: CancelRunMode
}

export async function cancelWorkflowRun(runId: string, reason: string): Promise<CancelRunResult> {
  const db = getDb()
  const now = Date.now()
  // Commit the cancellation fence before acknowledging it. Outcome writes,
  // startup admission, and invocation quota settlement share this transaction,
  // so neither can revive a cancelled run or leak App concurrency quota
  // (WT-01, WTA-13).
  const selected = await db.transaction("rw", db.workflowRuns, db.workflowInvocations, async () => {
    const row = await db.workflowRuns.get(runId)
    if (!row || TERMINAL_RUN_STATUSES.has(row.status)) return undefined
    const foreignLease = Boolean(
      row.lease && row.lease.expiresAt > now && row.lease.ownerId !== getExecutorId()
    )
    if (foreignLease) {
      await db.workflowRuns.update(runId, {
        cancelRequestedAt: row.cancelRequestedAt ?? now,
      })
      return { row, foreignLease: true as const }
    }
    const cancelled: WorkflowRunRow = {
      ...row,
      cancelRequestedAt: row.cancelRequestedAt ?? now,
      status: "cancelled",
      completedAt: now,
    }
    // Dexie `update` silently ignores `undefined` — use `put` after deleting
    // `lease` and `queuedAt` so stale fields are actually removed.
    delete cancelled.lease
    delete cancelled.queuedAt
    await db.workflowRuns.put(cancelled)
    const invocationId = row.executionBinding?.invocationId
    if (invocationId) {
      const invocation = await db.workflowInvocations.get(invocationId)
      if (invocation && (invocation.status === "admitted" || invocation.status === "running")) {
        await db.workflowInvocations.update(invocationId, {
          status: "completed",
          updatedAt: now,
        })
      }
    }
    return { row, foreignLease: false as const }
  })
  if (!selected) return { cancelled: false, live: false, mode: "noop" }
  const live = requestCancelRun(runId, reason)
  if (!selected.foreignLease) {
    // Only the writer that atomically transitioned the run to terminal
    // `cancelled` emits the terminal cancellation event (WT-01). Foreign lease
    // holders emit it once they actually honor `cancelRequestedAt` and commit.
    // For a live local run that already started, also append `run_cancelled`
    // to its durable event log; runs cancelled before any executor started
    // intentionally stay event-free.
    if (live) {
      await enqueueRunEvent({ runId, type: "run_cancelled", payload: { reason } }).catch(
        () => undefined
      )
    }
    if (isFormalProductionWorkflowRun(selected.row)) {
      const durationMs = Math.max(0, now - selected.row.startedAt)
      void trackEvent(
        "workflow.run.cancelled",
        { runId, durationMs },
        { correlationSamplingKey: workflowRunSamplingKey(runId) }
      )
    }
    void drainWorkflowRunQueue(selected.row.workflowId).catch(() => undefined)
  }
  if (live) return { cancelled: true, live: true, mode: "aborted" }
  if (selected.foreignLease) return { cancelled: true, live: false, mode: "lease-signalled" }
  void notifyCompanionsOfRunState({
    runId,
    workflowId: selected.row.workflowId,
    status: "cancelled",
  })
  return { cancelled: true, live: false, mode: "soft-cancelled" }
}
