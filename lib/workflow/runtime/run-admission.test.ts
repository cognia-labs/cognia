import { getDb } from "@/lib/db/schema"
import { countRowsRead, createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow } from "@/lib/db/workflows"
import {
  assertWorkflowRunCapacity,
  createWorkflowDeploymentGraph,
  countUnfinishedWorkflowRuns,
  evaluateWorkflowCapacity,
  listUnfinishedWorkflowRuns,
  WorkflowRunCapacityError,
} from "./run-admission"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import type {
  RunStatus,
  WorkflowNode,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

describe("workflow run admission", () => {
  it("locks a shared child once and ignores inactive and non-call workflow references", async () => {
    const child = await createWorkflow({ name: "Shared", nodes: [], edges: [] })
    const publishedChild = await publishWorkflow(child.id, 1)
    const nodes = ["left", "right", "disabled", "listener"].map<WorkflowNode>((id) => ({
      id,
      type: id === "listener" ? "trigger.workflow.completed" : "flow.subworkflow",
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: {
        label: id,
        disabled: id === "disabled",
        params: { workflowId: id === "left" || id === "right" ? child.id : "missing" },
      },
    }))
    const root = await createWorkflow({ name: "Root", nodes, edges: [] })
    const published = await publishWorkflow(root.id, 2)
    const version = (await getDb().workflowVersions.get(published.versionId))!
    const indexes = jest.fn(async () => ({ library: "fixed" }))
    const graph = createWorkflowDeploymentGraph(getDb(), version.accountId, "production", indexes)
    const lock = await graph.lock(version)
    expect(Object.keys(lock.workflows)).toEqual(["left", "right"])
    expect(lock.workflows.left.versionId).toEqual(publishedChild.versionId)
    expect(lock.workflows.right.dependencyLock?.indexes).toEqual({ library: "fixed" })
    expect(indexes).toHaveBeenCalledTimes(2)
    expect(await graph.lock(version)).toBe(lock)
    expect(indexes).toHaveBeenCalledTimes(2)
  })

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

  it("lists the runs that have not ended without reading the ones that have", async () => {
    const { workflowRuns } = getDb()
    const statuses = ["pending", "running", "waiting", "paused", "succeeded", "failed", "cancelled"]
    for (const [i, status] of statuses.entries())
      await workflowRuns.put(await row(status, `workflow-${i}`, status as RunStatus))
    const read = await countRowsRead(workflowRuns, async () => {
      expect((await listUnfinishedWorkflowRuns()).map((run) => run.id).sort()).toEqual([
        "paused",
        "pending",
        "running",
        "waiting",
      ])
    })
    expect(read).toBe(4)
  })

  it("leaves a free slot to the runs that are already queued", async () => {
    const db = getDb()
    await db.workflowRuns.put({ ...(await row("first", "workflow", "pending")), queuedAt: 1 })
    // One slot, free, and one run ahead: the new one queues behind it.
    await expect(evaluateWorkflowCapacity("workflow", 1, { mode: "queue" })).resolves.toMatchObject(
      { outcome: "queue", active: 0, queuePosition: 2 }
    )
    await expect(evaluateWorkflowCapacity("workflow", 1)).rejects.toBeInstanceOf(
      WorkflowRunCapacityError
    )
    // Two slots: there is one for each.
    await expect(evaluateWorkflowCapacity("workflow", 2, { mode: "queue" })).resolves.toMatchObject(
      { outcome: "admit" }
    )
  })

  it("reports as load what admission counts: held slots and queued runs (WF68)", async () => {
    const db = getDb()
    await db.workflowRuns.bulkPut([
      await row("live", "workflow", "running"),
      { ...(await row("next", "workflow", "pending")), queuedAt: 1 },
      await row("done", "workflow", "succeeded"),
      await row("foreign", "other", "running"),
    ])
    await expect(countUnfinishedWorkflowRuns("workflow")).resolves.toBe(2)
    await expect(assertWorkflowRunCapacity("workflow", 2)).rejects.toThrow()
    await expect(assertWorkflowRunCapacity("workflow", 3)).resolves.toBeUndefined()
  })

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
