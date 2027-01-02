/**
 * E2E: trigger.chat.message — conversation filter + pattern.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — trigger.chat.message", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("the chat trigger keeps its edited session filter after reload", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "trigger-chat")
    await assertNodeOnCanvas(page, { kind: "trigger.chat.message", label: "Chat" })
    await openNodeInspector(page, "trigger.chat.message")
    await expect(page.locator("#ins-characterId, [data-field=characterId]").first()).toBeVisible()
    await expect(page.locator("#ins-sessionId, [data-field=sessionId]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "trigger.chat.message", {
      fields: { sessionId: "session_review" },
    })
  })
})
