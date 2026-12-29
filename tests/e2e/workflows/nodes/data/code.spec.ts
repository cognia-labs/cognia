/**
 * E2E: data.code — the editor renders the code field, an edit round-trips, and
 * a run executes the script in the sandbox the browser build ships.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../../../helpers/db-reset"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  readLatestRun,
  triggerRun,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — data.code", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("seeded data.code node renders + language + body fields render; node survives reload", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "data-code")
    await assertNodeOnCanvas(page, { kind: "data.code", label: "Code" })
    await openNodeInspector(page, "data.code")
    await expect(page.locator("#ins-code, [data-field=code]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "data.code")
  })

  test("manual run executes the script in the sandbox and keeps its result", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "data-code")
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    const run = await readLatestRun(page, wfId)
    const step = run?.events.find(
      (event) => event.type === "step_completed" && event.stepId === "n_c"
    )
    // A manual run carries no value, so the script doubles its own fallback.
    expect(step?.payload).toMatchObject({ output: { doubled: 42 } })
  })
})
