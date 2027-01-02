/**
 * E2E: trigger.connector.inbound — adapter binding + filter pattern.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — trigger.connector.inbound", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("seeded connector inbound trigger renders + adapter + filter fields render; node survives reload", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "trigger-connector-inbound")
    await assertNodeOnCanvas(page, {
      kind: "trigger.connector.inbound",
      label: "Connector Inbound",
    })
    await openNodeInspector(page, "trigger.connector.inbound")
    await expect(page.locator("#ins-adapterId, [data-field=adapterId]").first()).toBeVisible()
    await expect(
      page.locator("#ins-conversationKey, [data-field=conversationKey]").first()
    ).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "trigger.connector.inbound", {
      fields: { conversationKey: "review-thread" },
    })
  })
})
