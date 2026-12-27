import "fake-indexeddb/auto"
import type { WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow } from "@/lib/db/workflows"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import { createWorkflowSource } from "./workflow-source"

jest.setTimeout(15_000)

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

function node(
  id: string,
  type: WorkflowNode["type"],
  params: Record<string, unknown> = {}
): WorkflowNode {
  return { id, type, typeVersion: 1, position: { x: 0, y: 0 }, data: { label: id, params } }
}

/** Two schedules and a manual trigger, each with a branch of its own. */
async function threeBranches() {
  const branches = [
    node("morning", "trigger.cron", { cron: "0 9 * * *", timezone: "UTC" }),
    node("evening", "trigger.cron", { cron: "0 21 * * *", timezone: "UTC" }),
    node("by-hand", "trigger.manual"),
  ]
  const workflow = await createWorkflow({
    name: "three branches",
    nodes: branches.flatMap((trigger) => [
      trigger,
      node(`after-${trigger.id}`, "flow.set", { variable: "from", value: trigger.id }),
    ]),
    edges: branches.map(({ id }) => ({ id: `e-${id}`, source: id, target: `after-${id}` })),
  })
  await publishWorkflow(workflow.id, 1)
  return workflow.id
}

it("runs the branch of the schedule it was clicked on, and says a person started it", async () => {
  const workflowId = await threeBranches()
  const source = createWorkflowSource()
  const items = (await source.list()).filter((item) => item.sourceId.startsWith(workflowId))
  expect(items).toHaveLength(2)
  for (const triggerId of ["morning", "evening"]) {
    await source.runNow(`${workflowId}:${triggerId}`)
    await source.runNow(`${workflowId}:${triggerId}`)
  }

  const runs = await getDb().workflowRuns.toArray()
  expect(runs).toHaveLength(4)
  for (const triggerId of ["morning", "evening"]) {
    const own = runs.filter((run) => run.triggerId === triggerId)
    expect(own).toHaveLength(2)
    for (const run of own) {
      expect(run).toMatchObject({
        status: "succeeded",
        triggerKind: "trigger.cron",
        triggeredBy: { source: "ui" },
      })
      const steps = await getDb()
        .workflowRunEvents.where("[runId+type+ts]")
        .between([run.id, "step_completed", 0], [run.id, "step_completed", Infinity])
        .toArray()
      expect(steps.map((step) => step.stepId)).toContain(`after-${triggerId}`)
      expect(steps.map((step) => step.stepId)).not.toContain("after-by-hand")
      expect(steps.filter((step) => step.stepId?.startsWith("after-"))).toHaveLength(1)
    }
  }
  const history = await source.listRuns!(10)
  expect(history.map((run) => [run.itemUnifiedId, run.triggerSource]).sort()).toEqual([
    [`workflow:${workflowId}:evening`, "manual"],
    [`workflow:${workflowId}:evening`, "manual"],
    [`workflow:${workflowId}:morning`, "manual"],
    [`workflow:${workflowId}:morning`, "manual"],
  ])
})
