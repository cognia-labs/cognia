import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow } from "@/lib/db/workflows"
import { assertWorkflowRunCapacity, WorkflowRunCapacityError } from "./run-admission"
import type { RunStatus, WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

describe("workflow run admission", () => {
  async function row(id: string, workflowId: string, status: RunStatus): Promise<WorkflowRunRow> {
    const workflow = await createWorkflow({ name: "Admission fixture" })
    return {
      id,
      workflowId,
      status,
      triggerKind: "trigger.manual",
      triggerPayload: {},
      workflowSnapshot: { ...workflow, id: workflowId },
      startedAt: 1,
    }
  }

  it.each(["pending", "running", "waiting", "paused"] as const)(
    "counts %s runs against the workflow capacity",
    async (status) => {
      await getDb().workflowRuns.put(await row("one", "workflow", status))
      await expect(assertWorkflowRunCapacity("workflow", 1)).rejects.toBeInstanceOf(
        WorkflowRunCapacityError
      )
      await expect(assertWorkflowRunCapacity("workflow", 2)).resolves.toBeUndefined()
      await expect(assertWorkflowRunCapacity("other", 1)).resolves.toBeUndefined()
    }
  )

  it.each(["succeeded", "failed", "cancelled"] as const)(
    "releases capacity for %s runs",
    async (status) => {
      await getDb().workflowRuns.put(await row("one", "workflow", status))
      await expect(assertWorkflowRunCapacity("workflow", 1)).resolves.toBeUndefined()
    }
  )

  it("queries the [workflowId+status] index instead of scanning full history (R02-07)", async () => {
    const db = getDb()
    await db.workflowRuns.put(await row("done", "workflow", "succeeded"))
    await db.workflowRuns.put(await row("live", "workflow", "running"))
    const whereSpy = jest.spyOn(db.workflowRuns, "where")
    try {
      await expect(assertWorkflowRunCapacity("workflow", 1)).rejects.toBeInstanceOf(
        WorkflowRunCapacityError
      )
      expect(whereSpy).toHaveBeenCalledWith("[workflowId+status]")
      expect(whereSpy).not.toHaveBeenCalledWith("workflowId")
    } finally {
      whereSpy.mockRestore()
    }
  })
})
