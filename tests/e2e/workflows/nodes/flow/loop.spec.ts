/**
 * E2E: flow.loop — iterate over an items expression.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
  readLatestRun,
  triggerRun,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — flow.loop", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("changing from an item source to a fixed count updates the next run", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "flow-loop")
    await assertNodeOnCanvas(page, { kind: "flow.loop", label: "Loop" })
    await openNodeInspector(page, "flow.loop")
    // `source` shows in forEach mode, the fixture's mode.
    await expect(page.locator("[data-field=mode]")).toBeVisible()
    await expect(page.locator("[data-field=source]")).toBeVisible()
    const mode = page.getByTestId("loop-mode")
    await mode.click()
    await page.getByRole("option", { name: "Fixed count", exact: true }).click()
    await expect(page.locator("[data-field=source]")).toHaveCount(0)
    await expectNodeEditSurvivesReload(page, wfId, "flow.loop", {
      fields: { times: "2" },
      params: { mode: "times" },
    })
    await expect(mode).toHaveText("Fixed count")
    await expect(page.locator("[data-field=source]")).toHaveCount(0)
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId)
    const run = await readLatestRun(page, wfId)
    expect(
      run?.events.filter((e) => e.type === "step_completed" && e.stepId === "n_body")
    ).toHaveLength(2)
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
