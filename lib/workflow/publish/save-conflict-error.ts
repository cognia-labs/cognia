import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

/**
 * Thrown when a workflow save races against a newer revision.
 *
 * Kept in its own leaf module so `lib/db/workflows.ts` can re-export it
 * without statically pulling `publication-lifecycle.ts` -> `orchestrator.ts`
 * -> every built-in workflow node (browser agent, MCP, AI, code) into
 * `lib/db/*` and the root bundle.
 */
export class WorkflowSaveConflictError extends Error {
  readonly code = "workflow_save_conflict"

  constructor(
    readonly workflowId: string,
    readonly expectedUpdatedAt: number,
    readonly actualUpdatedAt: number,
    readonly currentWorkflow: VisualWorkflow
  ) {
    super(
      `Workflow ${workflowId} was modified elsewhere since it was loaded (expected revision ${expectedUpdatedAt}, current is ${actualUpdatedAt}).`
    )
    this.name = "WorkflowSaveConflictError"
  }
}
