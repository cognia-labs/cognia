/**
 * E2E: the rerun buttons on a run-detail page create a fresh run.
 *
 * Only a formal run can be rerun: it is bound to the version it ran. A draft
 * run from the editor has no binding, so its rerun buttons stay disabled.
 */

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { seedRun, seedWorkflow } from "../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  prepareWorkflowPage,
  publishWorkflow,
  readRuns,
  readStepOutput,
} from "../../helpers/workflow-spec-helpers"

async function startPublishedRun(page: Page, wfId: string, status: "succeeded" | "failed") {
  await publishWorkflow(page, wfId)
  await page.goto("/workflows")
  await page.getByTestId(`workflow-card-run-${wfId}`).click()
  await page.getByTestId("workflow-run-submit").click()
  await assertLatestRunStatus(page, wfId, status)
  const [run] = await readRuns(page, wfId)
  await page.goto(`/workflows/run?id=${wfId}&runId=${run.id}`)
  return run
}

test.describe("workflow run-detail — rerun", () => {
  test.beforeEach(prepareWorkflowPage)

  test("rerun button enqueues a new run that shows up in the list", async ({ page }) => {
    const wfId = await seedWorkflow(page, "flow-set")
    const first = await startPublishedRun(page, wfId, "succeeded")
    await page.getByTestId("run-detail-rerun-original").click()
    await expect
      .poll(async () => (await readRuns(page, wfId)).map((run) => run.status), { timeout: 30_000 })
      .toEqual(["succeeded", "succeeded"])

    const [, second] = await readRuns(page, wfId)
    await expect(page).toHaveURL(`/workflows/run?id=${wfId}&runId=${second.id}`)
    await page.getByRole("link", { name: "Back to runs" }).click()
    await expect(page.getByTestId(/^runs-actions-/)).toHaveCount(2)
    await expect(page.getByTestId(`runs-actions-${first.id}`)).toBeVisible()
    await expect(page.getByTestId(`runs-actions-${second.id}`)).toBeVisible()
  })

  test.describe("failed step recovery", () => {
    test.use({ serviceWorkers: "block" })

    test("@critical retrying a failed HTTP step preserves the first error and links both runs", async ({
      page,
    }) => {
      const url = "https://example.test/workflow-recovery"
      const requests: string[] = []
      let recovered = false
      await page.route(url, async (route) => {
        requests.push(route.request().method())
        await route.fulfill({
          status: recovered ? 200 : 422,
          contentType: "application/json",
          body: JSON.stringify({ recovered }),
        })
      })
      const wfId = await seedWorkflow(page, "io-http", { url })
      const failed = await startPublishedRun(page, wfId, "failed")
      expect(failed.error).toMatchObject({ nodeId: "n_http", message: "HTTP 422" })
      await expect(page.getByTestId("run-status-failed")).toBeVisible()
      await expect(page.getByText("HTTP 422", { exact: true })).toBeVisible()
      expect(requests).toEqual(["GET"])
      recovered = true
      await page.getByTestId("run-detail-rerun-from-step").click()
      await expect
        .poll(async () => (await readRuns(page, wfId)).map((run) => run.status))
        .toEqual(["failed", "succeeded"])
      const [original, retry] = await readRuns(page, wfId)
      expect(original.id).toBe(failed.id)
      expect(original.error).toEqual(failed.error)
      expect(requests).toEqual(["GET", "GET"])
      expect(await readStepOutput(page, wfId, "n_http")).toMatchObject({
        status: 200,
        body: { recovered: true },
      })
      await expect(page).toHaveURL(`/workflows/run?id=${wfId}&runId=${retry.id}`)
      await expect(page.getByTestId("run-status-succeeded")).toBeVisible()
      await page.getByRole("link", { name: "Original run", exact: true }).click()
      await expect(page).toHaveURL(`/workflows/run?id=${wfId}&runId=${failed.id}`)
      await expect(page.getByTestId("run-status-failed")).toBeVisible()
      await expect(page.getByText("HTTP 422", { exact: true })).toBeVisible()
    })
  })

  test("a draft run offers no rerun", async ({ page }) => {
    const wfId = await seedWorkflow(page, "flow-set")
    const runId = await seedRun(page, wfId, "succeeded")
    await page.goto(`/workflows/run?id=${wfId}&runId=${runId}`)
    await expect(page.getByTestId("run-detail-rerun-original")).toBeDisabled()
    await expect(page.getByTestId("run-detail-rerun-current")).toBeDisabled()
    await expect(page.getByTestId("run-detail-rerun-from-step")).toBeDisabled()
  })
})
