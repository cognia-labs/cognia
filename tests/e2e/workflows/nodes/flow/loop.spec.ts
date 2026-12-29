/**
 * E2E: flow.loop — iterate over an items expression.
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

test.describe("workflow node — flow.loop", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("seeded flow.loop renders + mode / source are editable", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "flow-loop")
    await assertNodeOnCanvas(page, { kind: "flow.loop", label: "Loop" })
    await openNodeInspector(page, "flow.loop")
    // `source` shows in forEach mode, the fixture's mode.
    await expect(page.locator("[data-field=mode]")).toBeVisible()
    await expect(page.locator("[data-field=source]")).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "flow.loop")
  })

  test("manual run iterates the 3-element items array to completion", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "flow-loop")
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    const run = await readLatestRun(page, wfId)
    expect(
      run?.events.filter((e) => e.type === "step_completed" && e.stepId === "n_body")
    ).toHaveLength(3)
  })
})
