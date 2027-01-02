/**
 * E2E: save → reopen lifecycle.
 *
 * Add a node, click Save (which persists via replaceWorkflow), navigate
 * away, navigate back, assert the node count + label match.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { readDexieRow } from "../helpers/db-reset"
import { seedAndOpenWorkflow, seedWorkflow } from "../helpers/seed-workflow"
import { prepareWorkflowLibrary, saveWorkflow } from "../helpers/workflow-spec-helpers"

test.describe("workflow editor — save and reopen", () => {
  test.beforeEach(prepareWorkflowLibrary)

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
    const saved = page.getByTestId(`workflow-open-${id}`)
    await expect(saved).toContainText("Renamed by E2E")
    await saved.click()
    await expect(page).toHaveURL(
      (url) => url.pathname === "/workflows/editor" && url.searchParams.get("id") === id
    )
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

  test("duplicating and deleting a copy preserves the original across reload", async ({ page }) => {
    const originalId = await seedWorkflow(page, "manual-ai")
    const original = page.getByTestId(`workflow-open-${originalId}`)
    await expect(original).toContainText("E2E Manual AI")
    await page.getByTestId(`workflow-card-menu-${originalId}`).click()
    await page.getByRole("menuitem", { name: "Duplicate", exact: true }).click()
    await expect(page.getByRole("textbox", { name: "Workflow name", exact: true })).toHaveValue(
      "E2E Manual AI (copy)"
    )
    const copyId = new URL(page.url()).searchParams.get("id")
    expect(copyId).toBeTruthy()
    expect(copyId).not.toBe(originalId)
    await expect(page.getByTestId("wf-node-ai.prompt")).toBeVisible()
    await page.getByRole("link", { name: "Back to library", exact: true }).click()
    const copy = page.getByTestId(`workflow-open-${copyId}`)
    const askToDelete = async () => {
      await page.getByTestId(`workflow-card-menu-${copyId}`).click()
      await page.getByTestId(`workflow-action-delete-${copyId}`).click()
      await expect(page.getByTestId("workflow-delete-alert")).toBeVisible()
    }
    await expect(copy).toContainText("E2E Manual AI (copy)")
    await askToDelete()
    await page.getByTestId("workflow-delete-cancel").click()
    await expect(page.getByTestId("workflow-delete-alert")).toBeHidden()
    await expect(copy).toBeVisible()
    const storedCopy = { table: "workflows", key: copyId! }
    await expect(readDexieRow(page, storedCopy)).resolves.toMatchObject({ id: copyId })

    await askToDelete()
    await page.getByTestId("workflow-delete-confirm").click()
    await expect(copy).toHaveCount(0)
    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(original).toContainText("E2E Manual AI")
    await expect(copy).toHaveCount(0)
    await expect(readDexieRow(page, storedCopy)).resolves.toBeUndefined()
    await original.click()
    await expect(page.getByTestId("wf-node-ai.prompt")).toBeVisible()
    await expect(page).toHaveURL((url) => url.searchParams.get("id") === originalId)
  })
})
