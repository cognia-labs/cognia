/**
 * E2E: the rerun buttons on a run-detail page create a fresh run.
 *
 * Only a formal run can be rerun: it is bound to the version it ran. A draft
 * run from the editor has no binding, so its rerun buttons stay disabled.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../../helpers/db-reset"
import { seedRun, seedWorkflow } from "../../helpers/seed-workflow"
import { publishWorkflow, readLatestRun, readRuns } from "../../helpers/workflow-spec-helpers"

test.describe("workflow run-detail — rerun", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("rerun button enqueues a new run that shows up in the list", async ({ page }) => {
    const wfId = await seedWorkflow(page, "flow-set")
    await publishWorkflow(page, wfId)

    await page.goto("/workflows")
    await page.getByTestId(`workflow-card-run-${wfId}`).click()
    await page.getByTestId("workflow-run-submit").click()
    await expect
      .poll(async () => (await readLatestRun(page, wfId))?.status, { timeout: 30_000 })
      .toBe("succeeded")
    const firstRunId = (await readLatestRun(page, wfId))!.id

    await page.goto(`/workflows/run?id=${wfId}&runId=${firstRunId}`)
    await page.getByTestId("run-detail-rerun-original").click()
    await expect
      .poll(async () => (await readRuns(page, wfId)).map((run) => run.status), { timeout: 30_000 })
      .toEqual(["succeeded", "succeeded"])

    await page.goto(`/workflows/runs?id=${wfId}`)
    await expect(page.getByTestId(/^runs-actions-/)).toHaveCount(2)
    await expect(page.getByTestId(`runs-actions-${firstRunId}`)).toBeVisible()
  })

  test("a draft run offers no rerun", async ({ page }) => {
    const wfId = await seedWorkflow(page, "flow-set")
    const runId = await seedRun(page, wfId, "succeeded")
    await page.goto(`/workflows/run?id=${wfId}&runId=${runId}`)
    await expect(page.getByTestId("run-detail-rerun-original")).toBeDisabled()
    await expect(page.getByTestId("run-detail-rerun-current")).toBeDisabled()
  })
})
