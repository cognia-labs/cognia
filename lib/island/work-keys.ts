/**
 * Which acknowledgement a run's own page records (ADR-0273 §8). Must name the
 * same work `lib/island/work.ts` lists, or opening a run would leave its row
 * unread. Null for a run that has no such row.
 */

import { runWorkKey } from "@/lib/db/run-acknowledgements"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

const WORKFLOW_RUN_ID = "execution:workflow:"

export function executionRunWorkKey(run: Pick<ExecutionRun, "id" | "kind">): string | null {
  // By id, not kind: a workflow keeps its trigger's kind in the journal.
  if (run.id.startsWith(WORKFLOW_RUN_ID)) {
    return runWorkKey("workflow", run.id.slice(WORKFLOW_RUN_ID.length))
  }
  return run.kind === "team" ? runWorkKey("squad", run.id) : null
}

/** A run on the scheduler page. Other hosts' and system items have no row. */
export function scheduledRunWorkKey(run: { unifiedId: string }): string | null {
  const split = run.unifiedId.indexOf(":")
  const kind = run.unifiedId.slice(0, split)
  const id = run.unifiedId.slice(split + 1)
  switch (kind) {
    case "app":
    case "plugin":
    case "connector":
      return runWorkKey("scheduled", id)
    case "workflow":
      return runWorkKey("workflow", id)
    default:
      return null
  }
}
