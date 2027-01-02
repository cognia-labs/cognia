/**
 * E2E: alignment overlay surfaces snap guides when dragging a node.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { prepareWorkflowLibrary } from "../../helpers/workflow-spec-helpers"
import { seedAndOpenWorkflow } from "../../helpers/seed-workflow"

test.describe("workflow editor — alignment overlay", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("dragging a node toward another triggers vertical / horizontal guides", async ({ page }) => {
    await seedAndOpenWorkflow(page, "multi-step")
    await expect(page.getByTestId("workflow-canvas")).toBeVisible()
    // The third node starts underneath the sidebar, where the mouse cannot
    // reach it.
    const sidebar = page.getByRole("button", { name: "Toggle sidebar" })
    await sidebar.click()
    await expect(sidebar).toHaveAttribute("aria-pressed", "false")

    const target = page.getByTestId("wf-node-ai.prompt").first()
    const handle = page.getByTestId("wf-node-data.transform").first()
    await expect(target).toBeVisible()
    await handle.click({ trial: true })
    const targetBox = await target.boundingBox()
    const hBox = await handle.boundingBox()
    if (!targetBox || !hBox) throw new Error("Both workflow nodes must have measurable bounds")

    const overlay = page.getByTestId("alignment-overlay")
    await expect(overlay).toHaveCount(0)
    await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2)
    await page.mouse.down()
    try {
      // React Flow sets the grab offset on the first move past its drag threshold.
      await page.mouse.move(hBox.x + hBox.width / 2 - 3, hBox.y + hBox.height / 2)
      await page.mouse.move(targetBox.x + targetBox.width / 2, hBox.y + hBox.height, { steps: 12 })
      await expect(overlay).toBeVisible()
      await expect(overlay.getByTestId(/^alignment-guide-v-/)).not.toHaveCount(0)
      await page.mouse.move(hBox.x, targetBox.y, { steps: 12 })
      await expect(overlay.getByTestId(/^alignment-guide-h-/)).not.toHaveCount(0)
    } finally {
      await page.mouse.up()
    }
    await expect(overlay).toHaveCount(0)
  })
})
