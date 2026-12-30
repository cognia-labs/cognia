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

async function createBranches(sibling: "manual" | "cron" | "both") {
  const branches = [
    node("morning", "trigger.cron", { cron: "0 9 * * *", timezone: "UTC" }),
    ...(sibling === "manual"
      ? []
      : [node("evening", "trigger.cron", { cron: "0 21 * * *", timezone: "UTC" })]),
    ...(sibling === "cron" ? [] : [node("by-hand", "trigger.manual")]),
  ]
  const workflow = await createWorkflow({
    name: "separate branches",
    nodes: branches.flatMap((trigger) => [
      trigger,
      node(`after-${trigger.id}`, "flow.set", { variable: "from", value: trigger.id }),
    ]),
    edges: branches.map(({ id }) => ({ id: `e-${id}`, source: id, target: `after-${id}` })),
  })
  await publishWorkflow(workflow.id, 1)
  return workflow.id
}

it.each(["manual", "cron", "both"] as const)(
  "runs only the selected schedule with %s siblings",
  async (sibling) => {
    const workflowId = await createBranches(sibling)
    const source = createWorkflowSource()
    const items = (await source.list()).filter((item) => item.sourceId.startsWith(workflowId))
    const schedules = sibling === "manual" ? ["morning"] : ["morning", "evening"]
    expect(items).toHaveLength(schedules.length)
    for (const triggerId of schedules) {
      await source.runNow(`${workflowId}:${triggerId}`)
      await source.runNow(`${workflowId}:${triggerId}`)
    }

    const runs = await getDb().workflowRuns.toArray()
    expect(runs).toHaveLength(2 * schedules.length)
    for (const triggerId of schedules) {
      const own = runs.filter((run) => run.triggerId === triggerId)
      expect(own).toHaveLength(2)
      for (const run of own) {
        expect(run).toMatchObject({
          status: "succeeded",
          triggerKind: "trigger.cron",
          triggeredBy: { source: "ui" },
          executionBinding: { caller: "scheduler:run-now" },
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
    expect(history.map((run) => [run.itemUnifiedId, run.triggerSource]).sort()).toEqual(
      schedules
        .flatMap((triggerId) => Array(2).fill([`workflow:${workflowId}:${triggerId}`, "manual"]))
        .sort()
    )
  }
)
