/**
 * E2E: a plugin-contributed node kind shows up in the sidebar after the
 * plugin registers a workflow node descriptor.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../../helpers/db-reset"
import { seedAndOpenWorkflow } from "../../helpers/seed-workflow"

test.describe("workflow editor — plugin node registration", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("the sidebar lists a bundled plugin's node, and it can be placed", async ({ page }) => {
    await seedAndOpenWorkflow(page, "manual-ai")
    await expect(page.getByTestId("workflow-node-sidebar")).toBeVisible()

    // Clipboard Tools ships enabled and registers its nodes on activation.
    const kind = "cognia-clipboard-tools.action.readText"
    const entry = page.getByTestId(`wf-sidebar-${kind}`)
    await expect(entry).toBeVisible({ timeout: 15_000 })
    await entry.click()
    await expect(page.getByTestId(`wf-node-${kind}`)).toBeVisible()
  })
})
