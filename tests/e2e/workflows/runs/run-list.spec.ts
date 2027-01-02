import { expect, test } from "@/tests/e2e/fixtures/test"
import { prepareWorkflowPage } from "../../helpers/workflow-spec-helpers"
import { seedRun, seedWorkflow } from "../../helpers/seed-workflow"

test.describe("workflow run-list", () => {
  test.beforeEach(prepareWorkflowPage)

  test("shows each status on its own row and clears the status filter", async ({ page }) => {
    const wfId = await seedWorkflow(page, "manual-ai")
    const runs = {
      succeeded: await seedRun(page, wfId, "succeeded"),
      failed: await seedRun(page, wfId, "failed"),
      running: await seedRun(page, wfId, "running"),
    }
    await page.goto(`/workflows/runs?id=${wfId}`)
    await expect(page.getByTestId(/^runs-actions-/)).toHaveCount(3)
    for (const [status, runId] of Object.entries(runs)) {
      const row = page.getByRole("row").filter({ has: page.getByTestId(`runs-actions-${runId}`) })
      await expect(row.getByTestId(`run-status-${status}`)).toBeVisible()
    }
    const status = page.getByRole("combobox", { name: "Filter by status" })
    await status.click()
    await page.getByRole("option", { name: "Failed", exact: true }).click()
    await expect(status).toHaveText("Failed")
    await expect(page.getByTestId(/^runs-actions-/)).toHaveCount(1)
    await expect(page.getByTestId(`runs-actions-${runs.failed}`)).toBeVisible()
    await page.getByTestId("runs-clear-filters").click()
    await expect(status).toHaveText("All statuses")
    await expect(page.getByTestId(/^runs-actions-/)).toHaveCount(3)
  })
})
