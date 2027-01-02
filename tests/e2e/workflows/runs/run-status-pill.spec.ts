import { expect, test } from "@/tests/e2e/fixtures/test"
import { prepareWorkflowPage } from "../../helpers/workflow-spec-helpers"
import { seedRun, seedWorkflow } from "../../helpers/seed-workflow"

test.describe("workflow run — status pill", () => {
  test.beforeEach(prepareWorkflowPage)

  test("labels completed, failed and running runs distinctly", async ({ page }) => {
    const wfId = await seedWorkflow(page, "manual-ai")
    await seedRun(page, wfId, "succeeded")
    await seedRun(page, wfId, "failed")
    await seedRun(page, wfId, "running")
    await page.goto(`/workflows/runs?id=${wfId}`)
    await expect(page.getByTestId("run-status-succeeded")).toHaveText(["Succeeded"])
    await expect(page.getByTestId("run-status-failed")).toHaveText(["Failed"])
    await expect(page.getByTestId("run-status-running")).toHaveText(["Running"])
  })
})
