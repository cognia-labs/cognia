/**
 * E2E: flow.switch — multi-case dispatch.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../../../helpers/db-reset"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  readStepOutput,
  triggerRun,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — flow.switch", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("seeded flow.switch renders + its cases render; node survives reload", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "flow-switch")
    await assertNodeOnCanvas(page, { kind: "flow.switch", label: "Switch" })
    await openNodeInspector(page, "flow.switch")
    await expect(page.getByTestId("switch-case-label-0")).toHaveValue("alpha")
    await expect(page.getByTestId("switch-case-label-1")).toHaveValue("beta")
    await expectNodeEditSurvivesReload(page, wfId, "flow.switch")
  })

  test("manual run dispatches to the default branch when no case matches", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "flow-switch")
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    expect(await readStepOutput(page, wfId, "n_default")).toBeDefined()
    expect(await readStepOutput(page, wfId, "n_alpha")).toBeUndefined()
    expect(await readStepOutput(page, wfId, "n_beta")).toBeUndefined()
  })
})
