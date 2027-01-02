import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedRawWorkflow } from "../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  prepareWorkflowPage,
  readLatestRun,
} from "../../helpers/workflow-spec-helpers"

const TIMES = 3

function loopGraph() {
  return {
    name: "E2E loop iterations",
    nodes: [
      {
        id: "n_trigger",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 60, y: 120 },
        data: { label: "Manual", params: {} },
      },
      {
        id: "n_loop",
        type: "flow.loop",
        typeVersion: 2,
        position: { x: 300, y: 120 },
        data: { label: "Loop", params: { mode: "times", times: TIMES } },
      },
      {
        // Container child — found by `parentId`, not by edge.
        id: "n_body",
        type: "flow.set",
        typeVersion: 1,
        parentId: "n_loop",
        position: { x: 40, y: 40 },
        data: { label: "Body", params: { variable: "i", value: "{{ $loop.index }}" } },
      },
    ],
    edges: [{ id: "e0", source: "n_trigger", target: "n_loop" }],
  }
}

test.describe("workflow engine — loop iterations", () => {
  test.beforeEach(prepareWorkflowPage)

  test(
    "@critical a times:3 loop runs the body exactly 3 times",
    { annotation: { type: "playground-case", description: "workflows.loop-iterations" } },
    async ({ page }) => {
      const id = await seedRawWorkflow(page, loopGraph())
      await page.goto(`/workflows/editor?id=${id}`)
      await expect(page.getByTestId("workflow-canvas")).toBeVisible()
      await page.getByTestId("workflow-run").click()

      await assertLatestRunStatus(page, id)

      const run = await readLatestRun(page, id)
      const bodyCompletions = (run?.events ?? []).filter(
        (e) => e.type === "step_completed" && e.stepId === "n_body"
      )
      // Exactly one completion per iteration.
      expect(bodyCompletions).toHaveLength(TIMES)

      expect(
        bodyCompletions.map((event) => (event.payload as { iterationIndex: number }).iterationIndex)
      ).toEqual([0, 1, 2])
    }
  )
})
