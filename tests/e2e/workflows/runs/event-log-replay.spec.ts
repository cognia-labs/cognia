/**
 * E2E: durable workflowRunEvents log replays correctly across page reload.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../../helpers/db-reset"
import { seedAndOpenWorkflow, seedRun } from "../../helpers/seed-workflow"

test.describe("workflow run-detail — event log replay", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("timeline rows survive a hard reload", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "multi-step")
    const steps = ["n_prompt", "n_transform", "n_branch"]
    const runId = await seedRun(page, wfId, "succeeded", steps)
    await page.goto(`/workflows/run?id=${wfId}&runId=${runId}`)
    const timeline = page.locator("[aria-label='Run timeline']")
    const rows = timeline.getByTestId(/^timeline-row-/)
    await expect(rows).toHaveCount(steps.length, { timeout: 15_000 })

    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(rows).toHaveCount(steps.length, { timeout: 15_000 })
    for (const step of steps) {
      await expect(timeline.getByTestId(`timeline-row-${step}`)).toBeVisible()
    }
  })
})
