/**
 * E2E: opening a run row navigates to the detail page with the Gantt timeline.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../../helpers/db-reset"
import { seedAndOpenWorkflow, seedRun } from "../../helpers/seed-workflow"

test.describe("workflow run-detail", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("opening a run from its row shows the detail view + timeline", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "multi-step")
    const runId = await seedRun(page, wfId, "succeeded", ["n_prompt"])
    await page.goto(`/workflows/runs?id=${wfId}`)
    await page.getByTestId(`runs-actions-${runId}`).click()
    await page.getByRole("menuitem", { name: "Open", exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`/workflows/run\\?id=${wfId}&runId=${runId}$`))
    await expect(page.locator("[aria-label='Run timeline']")).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId("timeline-row-n_prompt")).toBeVisible()
  })
})
