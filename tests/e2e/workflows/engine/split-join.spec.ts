import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  prepareWorkflowLibrary,
  readLatestRun,
} from "../../helpers/workflow-spec-helpers"

test.describe("workflow engine — split / join", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("split fans out to both arms and join waits for all", async ({ page }) => {
    const id = await seedAndOpenWorkflow(page, "flow-split-join")
    await expect(page.getByTestId("workflow-canvas")).toBeVisible()
    await page.getByTestId("workflow-run").click()

    await assertLatestRunStatus(page, id)

    const run = await readLatestRun(page, id)
    const events = run?.events ?? []
    const joinStart = events.findIndex((e) => e.stepId === "n_join" && e.type === "step_started")
    expect(joinStart).toBeGreaterThan(0)
    for (const stepId of ["n_a", "n_b"]) {
      const finished = events.findIndex((e) => e.stepId === stepId && e.type === "step_completed")
      expect(finished, stepId).toBeGreaterThanOrEqual(0)
      expect(finished, stepId).toBeLessThan(joinStart)
    }
    expect(
      events.filter((e) => e.stepId === "n_join" && e.type === "step_completed")
    ).toMatchObject([{ payload: { output: { joinPolicy: "all", upstreamCount: 2 } } }])
  })
})
