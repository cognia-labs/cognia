/**
 * Stopping runs and deleting run history where the runs are: in this process,
 * or on the Host a paired client mirrors. How wide the screen is says nothing
 * about that, and a mirror changed here is not the history.
 */

import {
  clearTerminalRunsForWorkflow,
  deleteTerminalWorkflowRuns,
  type WorkflowRunClearOutcome,
} from "@/lib/db/workflows"
import { withInteractiveApproval } from "@/lib/tauri/interactive-approval"
import { transport } from "@/lib/tauri/transport-instance"
import { cancelWorkflowRun, type CancelRunResult } from "@/lib/workflow/runtime/cancel-run"

import { workflowWriteAuthority } from "./write-authority"

/**
 * - `cancelled`: it has ended.
 * - `requested`: it was told to stop and ends once its steps have.
 * - `ended`: it was over already, so nothing was cancelled.
 */
export type RunCancelOutcome = "cancelled" | "requested" | "ended"

const OUTCOME_OF: Record<CancelRunResult["mode"], RunCancelOutcome> = {
  aborted: "requested",
  "lease-signalled": "requested",
  "soft-cancelled": "cancelled",
  noop: "ended",
}

/**
 * Cancel a run. Rejects when the Host did not answer: whether the run stops is
 * then unknown, and its status is what tells.
 */
export async function cancelRunWhereItRuns(
  runId: string,
  reason: string
): Promise<RunCancelOutcome> {
  if (workflowWriteAuthority() === "local") {
    return OUTCOME_OF[(await cancelWorkflowRun(runId, reason)).mode]
  }
  const command = "workflow_cancel_run"
  const answer = await transport.call<CancelRunResult | null>(
    command,
    await withInteractiveApproval(command, { runId })
  )
  const outcome = answer && OUTCOME_OF[answer.mode]
  if (!outcome) throw new Error(`${command} returned no result`)
  return outcome
}

/**
 * Delete the finished runs of a workflow, or of `runIds` the finished ones. On a
 * paired client the Host deletes them, and every device that mirrors them hears
 * of it, this one included. Rejects when nothing confirms that.
 */
export async function deleteRunHistory(
  workflowId: string,
  runIds?: readonly string[]
): Promise<WorkflowRunClearOutcome> {
  if (workflowWriteAuthority() === "local") {
    if (!runIds) return clearTerminalRunsForWorkflow(workflowId)
    const { deletedIds, skippedActiveIds } = await deleteTerminalWorkflowRuns(workflowId, runIds)
    return { deletedCount: deletedIds.length, skippedActiveCount: skippedActiveIds.length }
  }
  const command = "workflow_run_delete"
  const answer = await transport.call<WorkflowRunClearOutcome | null>(
    command,
    await withInteractiveApproval(command, {
      workflowId,
      ...(runIds ? { runIds: [...runIds] } : {}),
    })
  )
  if (typeof answer?.deletedCount !== "number") throw new Error(`${command} returned no result`)
  // The rows here go when the Host's tombstones arrive, now or at the next pull.
  void import("@/lib/sync/companion-sync")
    .then(({ runSyncDown }) => runSyncDown({ only: ["workflowRuns"] }))
    .catch(() => undefined)
  return answer
}
