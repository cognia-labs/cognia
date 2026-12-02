import { getDb } from "@/lib/db/schema"
import type { RunStatus } from "@/types/workflow/visual"

/** Non-terminal statuses that still hold concurrency capacity and recovery state. */
export const ACTIVE_WORKFLOW_RUN_STATUSES: readonly RunStatus[] = [
  "pending",
  "running",
  "waiting",
  "paused",
]

const ACTIVE_WORKFLOW_RUN_STATUS_SET: ReadonlySet<string> = new Set(ACTIVE_WORKFLOW_RUN_STATUSES)

export function isActiveWorkflowRunStatus(status: RunStatus | string): boolean {
  return ACTIVE_WORKFLOW_RUN_STATUS_SET.has(status)
}

export class WorkflowRunCapacityError extends Error {
  readonly code = "workflow_concurrency_limit"

  constructor(
    readonly workflowId: string,
    readonly limit: number
  ) {
    super(
      `Workflow ${workflowId} already has ${limit} active runs; wait for one to finish before starting another.`
    )
    this.name = "WorkflowRunCapacityError"
  }
}

/**
 * Must run in the same workflowRuns write transaction as the new row insert.
 * The durable rows arbitrate across editor, published, and resumed processes;
 * a process-local semaphore would let independent callers sharing a DB race.
 *
 * Counts via the existing `[workflowId+status]` compound index (R02-07) so
 * admission stays O(log N) regardless of finished run history depth.
 */
export async function assertWorkflowRunCapacity(workflowId: string, limit: number): Promise<void> {
  const table = getDb().workflowRuns
  const counts = await Promise.all(
    ACTIVE_WORKFLOW_RUN_STATUSES.map((status) =>
      table.where("[workflowId+status]").equals([workflowId, status]).count()
    )
  )
  const active = counts.reduce((sum, count) => sum + count, 0)
  const cap = Math.max(1, limit)
  if (active >= cap) throw new WorkflowRunCapacityError(workflowId, cap)
}
