import { expect, test } from "@/tests/e2e/fixtures/test"
import { openWorkflowEditor, seedRawWorkflow } from "../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  prepareWorkflowPage,
  publishWorkflow,
  readRuns,
  readStepOutput,
} from "../../helpers/workflow-spec-helpers"

function childGraph() {
  return {
    name: "E2E nested child",
    nodes: [
      {
        id: "n_trigger",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 60, y: 80 },
        data: { label: "Manual", params: {} },
      },
      {
        id: "n_child_set",
        type: "flow.set",
        typeVersion: 1,
        position: { x: 300, y: 80 },
        data: { label: "ChildSet", params: { variable: "fromChild", value: "child-ran" } },
      },
    ],
    edges: [{ id: "e0", source: "n_trigger", target: "n_child_set" }],
  }
}

function parentGraph(childId: string) {
  return {
    name: "E2E nesting parent",
    nodes: [
      {
        id: "n_trigger",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 60, y: 80 },
        data: { label: "Manual", params: {} },
      },
      {
        id: "n_sub",
        type: "flow.subworkflow",
        typeVersion: 1,
        position: { x: 300, y: 80 },
        data: { label: "Sub", params: { workflowId: childId } },
      },
    ],
    edges: [{ id: "e0", source: "n_trigger", target: "n_sub" }],
  }
}

test.describe("workflow engine — subworkflow nesting", () => {
  test.beforeEach(prepareWorkflowPage)

  test("running a parent executes the nested child and lands both run rows", async ({ page }) => {
    const childId = await seedRawWorkflow(page, childGraph())
    // A parent only runs a child's published version.
    await publishWorkflow(page, childId)
    const parentId = await seedRawWorkflow(page, parentGraph(childId))

    await openWorkflowEditor(page, parentId)
    await expect(page.getByTestId("workflow-canvas")).toBeVisible()
    await page.getByTestId("workflow-run").click()

    await assertLatestRunStatus(page, parentId)
    await assertLatestRunStatus(page, childId)
    const children = await readRuns(page, childId)
    expect(children).toHaveLength(1)
    const result = { variable: "fromChild", value: "child-ran" }
    expect(await readStepOutput(page, childId, "n_child_set")).toEqual(result)
    expect(await readStepOutput(page, parentId, "n_sub")).toMatchObject({
      runId: children[0].id,
      status: "succeeded",
      output: result,
    })
  })
})
