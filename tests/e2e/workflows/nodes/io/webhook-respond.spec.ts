import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — io.webhook.respond", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("seeded io.webhook.respond renders + statusCode + body fields render; node survives reload", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "io-webhook-respond")
    await assertNodeOnCanvas(page, { kind: "io.webhook.respond", label: "Respond" })
    await openNodeInspector(page, "io.webhook.respond")
    await expect(page.locator("#ins-status, [data-field=status]").first()).toBeVisible()
    await expect(page.locator("#ins-body, [data-field=body]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "io.webhook.respond", {
      fields: { status: 202, body: '{"accepted":true}' },
    })
  })
})
