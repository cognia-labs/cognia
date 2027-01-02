import { expect, test } from "@/tests/e2e/fixtures/test"
import { openWorkflowEditor, seedRawWorkflow } from "../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  prepareWorkflowPage,
  readLatestRun,
  readStepOutput,
} from "../../helpers/workflow-spec-helpers"

/** Build a trigger → branch → {n_true, n_false} graph that asks whether the
 *  value set just before the branch equals `expected`. */
function branchGraph(expected: string) {
  return {
    name: `E2E branch routing (${expected})`,
    nodes: [
      {
        id: "n_trigger",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 60, y: 120 },
        data: { label: "Manual", params: {} },
      },
      {
        id: "n_value",
        type: "flow.set",
        typeVersion: 1,
        position: { x: 180, y: 120 },
        data: { label: "Value", params: { variable: "color", value: "green" } },
      },
      {
        id: "n_branch",
        type: "flow.branch",
        typeVersion: 2,
        position: { x: 300, y: 120 },
        data: {
          label: "Branch",
          params: {
            conditions: {
              combinator: "all",
              conditions: [
                { left: "{{ $node['n_value'].value }}", operator: "eq", right: expected },
              ],
            },
          },
        },
      },
      {
        id: "n_true",
        type: "flow.set",
        typeVersion: 1,
        position: { x: 560, y: 40 },
        data: { label: "TrueArm", params: { variable: "arm", value: "true-ran" } },
      },
      {
        id: "n_false",
        type: "flow.set",
        typeVersion: 1,
        position: { x: 560, y: 220 },
        data: { label: "FalseArm", params: { variable: "arm", value: "false-ran" } },
      },
    ],
    edges: [
      { id: "e0", source: "n_trigger", target: "n_value" },
      { id: "e1", source: "n_value", target: "n_branch" },
      { id: "e_true", source: "n_branch", sourceHandle: "true", target: "n_true" },
      { id: "e_false", source: "n_branch", sourceHandle: "false", target: "n_false" },
    ],
  }
}

test.describe("workflow engine — branch routing", () => {
  test.beforeEach(prepareWorkflowPage)

  for (const [description, expected, arm, skipped] of [
    ["holds", "green", "true", "false"],
    ["does not hold", "red", "false", "true"],
  ] as const) {
    test(`a condition that ${description} runs only the ${arm} arm`, async ({ page }) => {
      const id = await seedRawWorkflow(page, branchGraph(expected))
      await openWorkflowEditor(page, id)
      await expect(page.getByTestId("workflow-canvas")).toBeVisible()
      await page.getByTestId("workflow-run").click()
      await assertLatestRunStatus(page, id)

      expect(await readStepOutput(page, id, "n_branch")).toEqual({
        decision: arm,
        conditionCount: 1,
      })
      const run = await readLatestRun(page, id)
      expect(
        run?.events.filter(
          (event) => event.stepId === `n_${arm}` && event.type === "step_completed"
        )
      ).toMatchObject([{ payload: { output: { variable: "arm", value: `${arm}-ran` } } }])
      expect(
        run?.events.filter(
          (event) =>
            event.stepId === `n_${skipped}` &&
            (event.type === "step_started" || event.type === "step_completed")
        )
      ).toEqual([])
    })
  }
})
