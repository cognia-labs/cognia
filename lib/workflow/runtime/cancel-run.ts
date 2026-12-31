/**
 * Cross-device workflow-run cancellation (ADR 0061 P4) — the single cancel
 * entry every remote surface shares (companion `workflow_cancel_run`,
 * remote-control `workflow.cancel`).
 *
 * Cancellation commits its fence before acknowledging or signalling:
 *  1. A run somebody drives receives `cancelRequestedAt`: this process when it is
 *     live here, another one that holds a live lease. It stays `running` until
 *     its driver has stopped its steps and commits `cancelled`, so neither the
 *     next run in the queue nor a person reading "cancelled" gets ahead of a
 *     step that is still writing. A local driver is aborted at once; a remote
 *     one honors the marker at its next heartbeat.
 *  2. A run nobody drives becomes durably cancelled here, with its waits and its
 *     invocation, and companions are told.
 * Atomic admission and terminal outcome writes preserve either fence.
 */

import { getDb } from "@/lib/db/schema"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { settleRunInvocation } from "@/lib/db/workflow-invocations"
import { cancelRunWaitpoints } from "@/lib/db/workflow-waitpoints"
import { announceRunWaitsEnded } from "./approval-notify"
import type { WorkflowWaitpoint } from "@cognia/plugin-contract/types/workflow/waitpoint"
import { appendEvent, isFormalProductionWorkflowRun, workflowRunSamplingKey } from "./event-log"
import { isRunLive, requestCancelRun } from "./run-cancel-registry"
import { getExecutorId } from "./run-lease"
import { notifyCompanionsOfRunState } from "./companion-run-events"
import { drainWorkflowRunQueue } from "./run-queue"

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled"])

export type CancelRunMode = "aborted" | "lease-signalled" | "soft-cancelled" | "noop"

export interface CancelRunResult {
  cancelled: boolean
  /** True when this process drives the run and told it to stop. */
  live: boolean
  mode: CancelRunMode
}

export async function cancelWorkflowRun(runId: string, reason: string): Promise<CancelRunResult> {
  const db = getDb()
  const now = Date.now()
  let endedWaits: WorkflowWaitpoint[] = []
  const tables = [
    db.workflowRuns,
    db.workflowInvocations,
    db.workflowRunEvents,
    db.workflowWaitpoints,
  ]
  // Outcome writes, startup admission, and invocation quota settlement share
  // this transaction, so neither can revive a cancelled run or leak App
  // concurrency quota (WT-01, WTA-13).
  const selected = await db.transaction("rw", tables, async () => {
    const row = await db.workflowRuns.get(runId)
    if (!row || TERMINAL_RUN_STATUSES.has(row.status)) return undefined
    const foreignLease = Boolean(
      row.lease && row.lease.expiresAt > now && row.lease.ownerId !== getExecutorId()
    )
    if (foreignLease || isRunLive(runId)) {
      await db.workflowRuns.update(runId, {
        cancelRequestedAt: row.cancelRequestedAt ?? now,
      })
      return { row, driven: true as const }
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
    // A run no executor ever started intentionally stays event-free.
    if (row.attempt) await appendEvent({ runId, type: "run_cancelled", payload: { reason } })
    endedWaits = await cancelRunWaitpoints(runId, now)
    await settleRunInvocation(cancelled, now)
    return { row, driven: false as const }
  })
  if (!selected) return { cancelled: false, live: false, mode: "noop" }
  if (selected.driven) {
    // Whoever drives the run commits its end, reports it and frees its slot.
    return requestCancelRun(runId, reason)
      ? { cancelled: true, live: true, mode: "aborted" }
      : { cancelled: true, live: false, mode: "lease-signalled" }
  }
  // Only the writer that transitioned the run to terminal `cancelled` emits the
  // terminal cancellation event (WT-01).
  if (isFormalProductionWorkflowRun(selected.row)) {
    const durationMs = Math.max(0, now - selected.row.startedAt)
    void trackEvent(
      "workflow.run.cancelled",
      { runId, durationMs },
      { correlationSamplingKey: workflowRunSamplingKey(runId) }
    )
  }
  void import("./workflow-completion-fanout")
    .then((m) => m.tellWorkflowRunEnded(runId, "cancelled"))
    .catch(() => undefined)
  await announceRunWaitsEnded(endedWaits)
  void drainWorkflowRunQueue(selected.row.workflowId).catch(() => undefined)
  void notifyCompanionsOfRunState({
    runId,
    workflowId: selected.row.workflowId,
    status: "cancelled",
  })
  return { cancelled: true, live: false, mode: "soft-cancelled" }
}
