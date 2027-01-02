/**
 * E2E: flow.wait — duration-based pause.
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

test.describe("workflow node — flow.wait", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("a run after reload uses the edited duration", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "flow-wait")
    await assertNodeOnCanvas(page, { kind: "flow.wait", label: "Wait" })
    await openNodeInspector(page, "flow.wait")
    await expect(page.locator("#ins-durationMs, [data-field=durationMs]").first()).toBeVisible()
    await expect(page.locator("[data-field=durationMs]").getByRole("spinbutton")).toHaveValue("100")
    await expectNodeEditSurvivesReload(page, wfId, "flow.wait", { fields: { durationMs: 125 } })
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId)
    expect(await readStepOutput(page, wfId, "n_wait")).toEqual({ waitedMs: 125 })
  })

  test("manual run completes once the wait elapses", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "flow-wait")
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    expect(await readStepOutput(page, wfId, "n_wait")).toEqual({ waitedMs: 100 })
  })
})
