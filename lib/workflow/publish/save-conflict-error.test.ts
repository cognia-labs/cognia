import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { WorkflowSaveConflictError } from "./save-conflict-error"

describe("WorkflowSaveConflictError", () => {
  it("carries code, workflowId, revisions, and currentWorkflow", () => {
    const current = { id: "wf_1", updatedAt: 200 } as VisualWorkflow
    const err = new WorkflowSaveConflictError("wf_1", 100, 200, current)

    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe("WorkflowSaveConflictError")
    expect(err.code).toBe("workflow_save_conflict")
    expect(err.workflowId).toBe("wf_1")
    expect(err.expectedUpdatedAt).toBe(100)
    expect(err.actualUpdatedAt).toBe(200)
    expect(err.currentWorkflow).toBe(current)
    expect(err.message).toContain("expected revision 100, current is 200")
  })
})
