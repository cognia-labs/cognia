/**
 * E2E: save → reopen lifecycle.
 *
 * Add a node, click Save (which persists via replaceWorkflow), navigate
 * away, navigate back, assert the node count + label match.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"
import { seedAndOpenWorkflow } from "../helpers/seed-workflow"
import { saveWorkflow } from "../helpers/workflow-spec-helpers"

test.describe("workflow editor — save and reopen", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("renaming + adding a node survives a route round-trip", async ({ page }) => {
    const id = await seedAndOpenWorkflow(page, "manual-ai")
    await expect(page.getByTestId("workflow-toolbar")).toBeVisible()

    // Rename the workflow via the name input in the toolbar.
    const nameInput = page.getByTestId("workflow-toolbar").getByRole("textbox")
    await nameInput.fill("Renamed by E2E")

    // Add a flow.set node by clicking the sidebar entry.
    await page.getByTestId("wf-sidebar-flow.set").first().click()
    await expect(page.getByTestId("wf-node-flow.set").first()).toBeVisible()

    // The button is also disabled while the save is still running, so leaving
    // has to wait for the "Saved" mark. Nothing is left to save after it.
    await saveWorkflow(page)
    await expect(page.getByTestId("workflow-save")).toBeDisabled()

    // Round-trip: navigate to the library, then back to the editor.
    await page.goto("/workflows", { waitUntil: "domcontentloaded" })
    await page.goto(`/workflows/editor?id=${id}`)
    await expect(page.getByTestId("workflow-canvas")).toBeVisible()

    // Name persisted + extra node persisted.
    await expect(nameInput).toHaveValue("Renamed by E2E")
    await expect(page.getByTestId("wf-node-trigger.manual").first()).toBeVisible()
    await expect(page.getByTestId("wf-node-ai.prompt").first()).toBeVisible()
    await expect(page.getByTestId("wf-node-flow.set").first()).toBeVisible()

    // Nothing was stored twice or left behind. The row itself is encrypted, so
    // the reopened canvas is what shows it.
    await expect(page.locator(".react-flow__node")).toHaveCount(3)
  })
})
