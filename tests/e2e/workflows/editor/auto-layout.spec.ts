/**
 * E2E: auto-layout toolbar action repositions nodes deterministically.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../../helpers/db-reset"
import { seedAndOpenWorkflow } from "../../helpers/seed-workflow"

test.describe("workflow editor — auto-layout", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("clicking auto-layout moves the nodes", async ({ page }) => {
    await seedAndOpenWorkflow(page, "multi-step")
    // React Flow positions the wrapper around the node, not the node itself.
    const promptNode = page
      .locator(".react-flow__node")
      .filter({ has: page.getByTestId("wf-node-ai.prompt") })
    await expect(promptNode).toBeVisible()
    const before = await promptNode.evaluate((el) => (el as HTMLElement).style.transform)
    expect(before).toContain("translate")

    await page.getByTestId("workflow-auto-layout").click()
    await expect
      .poll(async () => promptNode.evaluate((el) => (el as HTMLElement).style.transform))
      .not.toBe(before)
  })
})
