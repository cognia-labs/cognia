/**
 * E2E: shortcuts cheatsheet modal renders the help keymap.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../../helpers/db-reset"
import { seedAndOpenWorkflow } from "../../helpers/seed-workflow"

test.describe("workflow editor — shortcuts cheatsheet", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("Ctrl+/ opens the shortcuts dialog with keymap rows", async ({ page }) => {
    await seedAndOpenWorkflow(page, "manual-ai")
    await expect(page.getByTestId("workflow-canvas")).toBeVisible()
    await page.keyboard.press("Control+/")
    const dialog = page.getByRole("dialog", { name: /shortcuts/i }).first()
    await expect(dialog).toBeVisible({ timeout: 5_000 })
    await expect(dialog.getByText("Save", { exact: true })).toBeVisible()
    await expect(dialog.getByText("Undo", { exact: true })).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
  })
})
