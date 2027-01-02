/**
 * E2E: io.http — HTTP request executor against an in-test fetch route.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
  readStepOutput,
  triggerRun,
} from "../../../helpers/workflow-spec-helpers"

// A page the service worker controls fetches through it, past `page.route`.
test.use({ serviceWorkers: "block" })

test.describe("workflow node — io.http", () => {
  test.beforeEach(async ({ page }) => {
    await prepareWorkflowLibrary({ page })
    // Intercept the test URL so the executor's network call is observable
    // and deterministic.
    await page.route("https://example.test/data", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ hello: "world" }),
      })
    })
  })

  test("seeded io.http renders + method + url are editable", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "io-http")
    await assertNodeOnCanvas(page, { kind: "io.http", label: "HTTP" })
    await openNodeInspector(page, "io.http")
    await expect(page.locator("#ins-method, [data-field=method]").first()).toBeVisible()
    await expect(page.locator("#ins-url, [data-field=url]").first()).toBeVisible()
    const method = page.locator("[data-field=method]").getByRole("combobox")
    await expect(method).toHaveText("GET")
    await method.click()
    await page.getByRole("option", { name: "POST", exact: true }).click()
    await expectNodeEditSurvivesReload(page, wfId, "io.http", {
      fields: { url: "https://example.test/submit" },
      params: { method: "POST" },
    })
    await expect(method).toHaveText("POST")
    await expect(page.locator("[data-field=body]")).toBeVisible()
  })

  test("manual run resolves through the intercepted route", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "io-http")
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    expect(await readStepOutput(page, wfId, "n_http")).toMatchObject({
      status: 200,
      body: { hello: "world" },
    })
  })
})
