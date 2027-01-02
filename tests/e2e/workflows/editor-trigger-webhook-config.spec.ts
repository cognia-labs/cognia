/**
 * E2E: trigger.webhook in web mode renders the "desktop-only" affordance
 * because the webhook URL is owned by the Tauri side.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../helpers/seed-workflow"
import {
  addNodeFromSidebar,
  openNodeInspector,
  prepareWorkflowLibrary,
  reopenAndAssertNode,
  saveWorkflow,
} from "../helpers/workflow-spec-helpers"

test.describe("workflow editor — trigger.webhook config", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("the desktop-only webhook remains configurable in a browser draft", async ({ page }) => {
    const id = await seedAndOpenWorkflow(page, "manual-ai")
    const webhookSidebar = page.getByTestId("wf-sidebar-trigger.webhook")
    await expect(webhookSidebar.getByText("Desktop only", { exact: true })).toBeVisible()
    await addNodeFromSidebar(page, "trigger.webhook")
    await openNodeInspector(page, "trigger.webhook")
    const path = page.getByTestId("workflow-inspector").locator("#wh-path")
    await path.fill("e2e/workflow-received")
    await saveWorkflow(page)
    await reopenAndAssertNode(page, id, { kind: "trigger.webhook" })
    await openNodeInspector(page, "trigger.webhook")
    await expect(path).toHaveValue("e2e/workflow-received")
  })
})
