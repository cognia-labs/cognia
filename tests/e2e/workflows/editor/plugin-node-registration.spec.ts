/**
 * E2E: a plugin-contributed node kind shows up in the sidebar after the
 * plugin registers a workflow node descriptor.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../../helpers/db-reset"
import { seedAndOpenWorkflow } from "../../helpers/seed-workflow"
import { addNodeFromSidebar } from "../../helpers/workflow-spec-helpers"

test.describe("workflow editor — plugin node registration", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("sidebar offers available plugin nodes and adds a clipboard action to the canvas", async ({
    page,
  }) => {
    await seedAndOpenWorkflow(page, "manual-ai")
    await expect(page.getByTestId("workflow-node-sidebar")).toBeVisible()

    const readClipboard = "cognia-clipboard-tools.action.readText"
    const agentTurn = "cognia-backend-refactor.agent.turn"
    for (const kind of [
      readClipboard,
      "cognia-clipboard-tools.action.writeText",
      "cognia-clipboard-tools.action.clear",
      agentTurn,
      "cognia-backend-refactor.pipeline.stop",
      "zhihu-content-pipeline.save-topics",
    ]) {
      await expect(page.getByTestId(`wf-sidebar-${kind}`)).toBeVisible({ timeout: 15_000 })
    }
    await expect(page.getByTestId(`wf-sidebar-${agentTurn}`)).toContainText("Desktop only")
    for (const action of ["listFiles", "readFile", "search"]) {
      await expect(
        page.getByTestId(`wf-sidebar-cognia-workspace-tools.action.${action}`)
      ).toHaveCount(0)
    }
    await expect(page.getByTestId(`wf-node-${readClipboard}`)).toHaveCount(0)
    await addNodeFromSidebar(page, readClipboard)
  })
})
