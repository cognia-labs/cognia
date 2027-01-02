/**
 * E2E: data.template — editor + runtime (handlebars-like rendering).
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

test.describe("workflow node — data.template", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("seeded data.template node renders + template field is editable", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "data-template")
    await assertNodeOnCanvas(page, { kind: "data.template", label: "Template" })
    await openNodeInspector(page, "data.template")
    await expect(page.locator("#ins-template, [data-field=template]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "data.template", {
      fields: { template: "Edited by {{ $trigger.kind }}" },
    })
  })

  test("manual run renders the template successfully", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "data-template", {
      template: "Started by {{ $trigger.kind }}",
    })
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    expect(await readStepOutput(page, wfId, "n_tpl")).toEqual({
      rendered: "Started by trigger.manual",
    })
  })
})
