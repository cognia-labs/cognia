/**
 * E2E: flow.switch — multi-case dispatch.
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

test.describe("workflow node — flow.switch", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("seeded flow.switch renders + its cases render; node survives reload", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "flow-switch")
    await assertNodeOnCanvas(page, { kind: "flow.switch", label: "Switch" })
    await openNodeInspector(page, "flow.switch")
    await expect(page.getByTestId("switch-case-label-0")).toHaveValue("alpha")
    await expect(page.getByTestId("switch-case-label-1")).toHaveValue("beta")
    await page.getByTestId("switch-case-label-0").fill("Primary")
    await expectNodeEditSurvivesReload(page, wfId, "flow.switch", {
      params: {
        cases: [
          { id: "alpha", label: "Primary" },
          { id: "beta", label: "beta" },
        ],
      },
    })
    await expect(page.getByTestId("switch-case-label-0")).toHaveValue("Primary")
    await expect(page.getByTestId("switch-case-label-1")).toHaveValue("beta")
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
