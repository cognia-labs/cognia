/**
 * E2E: flow.join — converging branch wait-for-all / wait-for-any.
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

test.describe("workflow node — flow.join", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("seeded flow.join renders + strategy field is editable", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "flow-split-join")
    await assertNodeOnCanvas(page, { kind: "flow.join", label: "Join" })
    await openNodeInspector(page, "flow.join")
    await expect(page.locator("#ins-joinPolicy, [data-field=joinPolicy]").first()).toBeVisible()
    const policy = page.locator("[data-field=joinPolicy]").getByRole("combobox")
    await expect(page.locator("[data-field=timeoutMs]")).toBeVisible()
    await policy.click()
    await page.getByRole("option", { name: /^Any / }).click()
    await expectNodeEditSurvivesReload(page, wfId, "flow.join", { params: { joinPolicy: "any" } })
    await expect(policy).toHaveText(/^Any /)
    await expect(page.locator("[data-field=timeoutMs]")).toHaveCount(0)
  })

  test("the split-join fixture completes with both incoming branches gathered", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "flow-split-join")
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    expect(await readStepOutput(page, wfId, "n_join")).toEqual({
      joinPolicy: "all",
      upstreamCount: 2,
      gathered: {
        n_a: { variable: "a", value: "1" },
        n_b: { variable: "b", value: "2" },
      },
    })
  })
})
