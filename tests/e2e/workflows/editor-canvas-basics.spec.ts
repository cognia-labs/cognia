/**
 * E2E: workflow editor canvas basics.
 *
 * - Create a workflow via the library `New` dialog.
 * - Add a second node from the sidebar (click-to-center affordance).
 * - Select the added node → inspector opens.
 * - Edit the node label → reflected in store + Dexie after save.
 * - Delete via inspector footer → node disappears.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"
import { seedAndOpenWorkflow } from "../helpers/seed-workflow"

test.describe("workflow editor — canvas basics", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("create workflow → seeded with trigger.manual → add ai.prompt via sidebar", async ({
    page,
  }) => {
    await page.goto("/workflows", { waitUntil: "domcontentloaded" })
    const create = page.getByRole("button", { name: "New workflow", exact: true })
    await expect(create).toBeVisible()
    await create.click()

    // Dialog form: fill name + click Create.
    await page.locator("#wf-name").fill("E2E Canvas Basics")
    await page.locator("#wf-desc").fill("Created by Playwright")
    await page
      .getByRole("dialog")
      .getByRole("button", { name: /create/i })
      .click()

    await page.waitForURL(
      (url) => url.pathname === "/workflows/editor" && !!url.searchParams.get("id")
    )
    await expect(page.getByTestId("workflow-toolbar")).toBeVisible()
    await expect(page.getByTestId("workflow-canvas")).toBeVisible()
    await expect(page.getByTestId("wf-node-trigger.manual").first()).toBeVisible()

    // Sidebar lists ai.prompt — click to add at canvas center.
    await expect(page.getByTestId("workflow-node-sidebar")).toBeVisible()
    await page.getByTestId("wf-sidebar-ai.prompt").first().click()
    await expect(page.getByTestId("wf-node-ai.prompt").first()).toBeVisible()
  })

  test("cut keeps the selected node on clipboard denial and succeeds on retry", async ({
    page,
  }) => {
    await seedAndOpenWorkflow(page, "manual-ai")
    const prompt = page.getByTestId("wf-node-ai.prompt")
    await prompt.click()
    await expect(page.getByTestId("workflow-inspector")).toBeVisible()

    const attempts = await page.evaluateHandle(() => {
      const writes = { count: 0 }
      let saved = ""
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          readText: async () => saved,
          writeText: async (value: string) => {
            if (++writes.count === 1) {
              throw new DOMException("Clipboard blocked", "NotAllowedError")
            }
            saved = value
          },
        },
      })
      return writes
    })
    await page.keyboard.press("Control+x")
    await expect.poll(() => attempts.evaluate((writes) => writes.count)).toBe(1)
    await expect(prompt).toBeVisible()
    await page.keyboard.press("Control+x")
    await expect(prompt).toHaveCount(0)
    await page.keyboard.press("Control+v")
    await expect(prompt).toBeVisible()
  })

  test("selecting a node opens the inspector; deleting via inspector removes it", async ({
    page,
  }) => {
    await seedAndOpenWorkflow(page, "manual-ai")
    await expect(page.getByTestId("workflow-toolbar")).toBeVisible()
    // The workbench starts on Conversation. Inspect the empty state, then
    // switch back so selection must reveal the inspector automatically.
    await page.getByRole("button", { name: "Open panel" }).click()
    await page.getByRole("menuitem", { name: "Inspector" }).click()
    await expect(page.getByTestId("workflow-inspector-empty")).toBeVisible()
    await page.getByRole("tab", { name: "Conversation" }).click()

    const promptNode = page.getByTestId("wf-node-ai.prompt").first()
    await promptNode.click()
    await expect(page.getByTestId("workflow-inspector")).toBeVisible()

    // Edit label via inspector input.
    const labelInput = page.locator("#ins-label")
    await expect(labelInput).toBeVisible()
    await labelInput.fill("Renamed prompt")
    await expect(labelInput).toHaveValue("Renamed prompt")

    // Delete via inspector footer button.
    await page.getByRole("button", { name: /delete node/i }).click()
    await expect(page.getByTestId("wf-node-ai.prompt")).toHaveCount(0)
    await expect(page.getByTestId("workflow-inspector-empty")).toBeVisible()
  })
})
