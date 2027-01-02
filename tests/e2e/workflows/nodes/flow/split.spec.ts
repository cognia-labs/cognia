/**
 * E2E: flow.split — fan-out to multiple branches.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — flow.split", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("seeded flow.split renders + branches count is editable", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "flow-split-join")
    await assertNodeOnCanvas(page, { kind: "flow.split", label: "Split" })
    await openNodeInspector(page, "flow.split")
    await expect(page.locator("#ins-branchLabels, [data-field=branchLabels]").first()).toBeVisible()
    const branches = page.locator("[data-field=branchLabels]")
    const labels = branches.getByRole("textbox")
    await expect(labels).toHaveCount(2)
    await branches.getByRole("button", { name: "Add branch", exact: true }).click()
    await labels.nth(2).fill("gamma")
    await expectNodeEditSurvivesReload(page, wfId, "flow.split", {
      params: { branchLabels: ["alpha", "beta", "gamma"] },
    })
    await expect(labels).toHaveCount(3)
    await expect(labels.nth(2)).toHaveValue("gamma")
  })
})
