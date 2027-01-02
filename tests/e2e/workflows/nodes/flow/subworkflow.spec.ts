import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow, seedWorkflow } from "../../../helpers/seed-workflow"
import {
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — flow.subworkflow", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("the child picked by name reopens with the correct workflow id", async ({ page }) => {
    const childId = await seedWorkflow(page, "flow-set")
    const wfId = await seedAndOpenWorkflow(page, "flow-subworkflow")
    await assertNodeOnCanvas(page, { kind: "flow.subworkflow", label: "Sub" })
    await openNodeInspector(page, "flow.subworkflow")
    await expect(page.locator("#ins-workflowId, [data-field=workflowId]").first()).toBeVisible()
    const target = page.locator("[data-field=workflowId]").getByRole("combobox")
    await target.click()
    await page.getByRole("option", { name: "E2E Flow Set", exact: true }).click()
    await expectNodeEditSurvivesReload(page, wfId, "flow.subworkflow", {
      params: { workflowId: childId },
    })
    await expect(target).toHaveAttribute("placeholder", "E2E Flow Set")
  })
})
