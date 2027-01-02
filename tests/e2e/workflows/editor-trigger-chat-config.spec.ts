/**
 * E2E: trigger.chat.message — add to canvas, save, assert the saved draft
 * carries the trigger node. The draft graph is the only store a trigger
 * lives in; the chat trigger index reads the published version's nodes.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow, seedCharacter } from "../helpers/seed-workflow"
import {
  addNodeFromSidebar,
  openNodeInspector,
  prepareWorkflowLibrary,
  reopenAndAssertNode,
  saveWorkflow,
} from "../helpers/workflow-spec-helpers"

test.describe("workflow editor — trigger.chat.message config", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("a chat trigger keeps its character and session filters after reload", async ({ page }) => {
    const name = "Workflow subscriber"
    await seedCharacter(page, { name })
    const id = await seedAndOpenWorkflow(page, "manual-ai")
    await addNodeFromSidebar(page, "trigger.chat.message")
    await openNodeInspector(page, "trigger.chat.message")
    const inspector = page.getByTestId("workflow-inspector")
    const character = inspector.locator("#cm-char")
    const session = inspector.locator("#cm-session")
    await character.click()
    await page.getByRole("option", { name, exact: true }).click()
    await session.fill("session-qa")
    await saveWorkflow(page)

    await reopenAndAssertNode(page, id, { kind: "trigger.chat.message" })
    await expect(page.getByTestId("wf-node-trigger.chat.message")).toHaveCount(1)
    await openNodeInspector(page, "trigger.chat.message")
    await expect(character).toHaveAttribute("placeholder", name)
    await expect(session).toHaveValue("session-qa")
  })
})
