/**
 * E2E: trigger.chat.message — conversation filter + pattern.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../../../helpers/db-reset"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — trigger.chat.message", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("seeded chat trigger renders + filter fields fields render; node survives reload", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "trigger-chat")
    await assertNodeOnCanvas(page, { kind: "trigger.chat.message", label: "Chat" })
    await openNodeInspector(page, "trigger.chat.message")
    await expect(page.locator("#ins-characterId, [data-field=characterId]").first()).toBeVisible()
    await expect(page.locator("#ins-sessionId, [data-field=sessionId]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "trigger.chat.message")
  })
})
