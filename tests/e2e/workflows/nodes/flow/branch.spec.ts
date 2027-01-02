/**
 * E2E: flow.branch — condition evaluation + downstream propagation.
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

test.describe("workflow node — flow.branch", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("a saved condition change sends the next run down the false branch", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "branch")
    await assertNodeOnCanvas(page, { kind: "flow.branch", label: "Branch" })
    await openNodeInspector(page, "flow.branch")
    await expect(page.locator("[data-field=conditions]").first()).toBeVisible()
    const operator = page.getByTestId("branch-conditions-operator-0")
    await expect(operator).toHaveText("is truthy")
    await operator.click()
    await page.getByRole("option", { name: "is empty", exact: true }).click()
    await expectNodeEditSurvivesReload(page, wfId, "flow.branch", {
      params: {
        conditions: { combinator: "all", conditions: [{ left: "true", operator: "isEmpty" }] },
      },
    })
    await expect(operator).toHaveText("is empty")
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId)
    expect(await readStepOutput(page, wfId, "n_branch")).toEqual({
      decision: "false",
      conditionCount: 1,
    })
    expect(await readStepOutput(page, wfId, "n_false")).toEqual({ variable: "result", value: "no" })
    expect(await readStepOutput(page, wfId, "n_true")).toBeUndefined()
  })

  test("running the seeded branch fixture lands a succeeded run", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "branch")
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
  })
})
