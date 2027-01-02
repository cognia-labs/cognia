import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  prepareWorkflowLibrary,
  readLatestRun,
} from "../../helpers/workflow-spec-helpers"

test.describe("workflow engine — real failure path", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test(
    "@critical a node that throws drives the run to a failed status",
    { annotation: { type: "playground-case", description: "workflows.failure-path" } },
    async ({ page }) => {
      const id = await seedAndOpenWorkflow(page, "data-code", {
        code: "throw new Error('e2e-intentional-failure')",
      })
      await expect(page.getByTestId("workflow-canvas")).toBeVisible()
      await page.getByTestId("workflow-run").click()
      await assertLatestRunStatus(page, id, "failed")

      const run = await readLatestRun(page, id)
      const message = expect.stringContaining("e2e-intentional-failure")
      expect(run?.error).toMatchObject({ nodeId: "n_c", message })
      expect(run?.events.filter((event) => event.type === "step_failed")).toMatchObject([
        { stepId: "n_c", payload: { message } },
      ])
      expect(run?.events.filter((event) => event.type === "run_failed")).toMatchObject([
        { payload: { nodeId: "n_c", message } },
      ])
      expect(run?.events.some((event) => event.type === "run_completed")).toBe(false)
    }
  )
})
