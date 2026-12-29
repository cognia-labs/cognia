/**
 * E2E: run-list pagination + filtering at /workflows/<id>/runs.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../../helpers/db-reset"
import { seedAndOpenWorkflow, seedRun } from "../../helpers/seed-workflow"

test.describe("workflow run-list", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("renders one row per seeded run + status pills appear", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "manual-ai")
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
  })
})
