/**
 * E2E: workflow library filters by name when the search box is used.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { prepareWorkflowLibrary } from "../../helpers/workflow-spec-helpers"
import { seedWorkflow } from "../../helpers/seed-workflow"

test.describe("workflow editor — library search", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("typing in the search input filters down to matching cards", async ({ page }) => {
    await seedWorkflow(page, "manual-ai")
    await seedWorkflow(page, "branch")
    await seedWorkflow(page, "ai-prompt")

    await expect(page.locator('[data-slot="feature-page-header"]')).toHaveAttribute(
      "data-variant",
      "management"
    )
    const search = page.getByPlaceholder(/search/i).first()
    await expect(search).toBeVisible()
    const manual = page.getByText("E2E Manual AI", { exact: true })
    const prompt = page.getByText("E2E AI Prompt", { exact: true })
    const branch = page.getByText("E2E Branch", { exact: true })
    await expect(manual).toBeVisible()
    await expect(prompt).toBeVisible()
    await expect(branch).toBeVisible()
    await search.fill("Branch")
    await expect(branch).toBeVisible()
    await expect(manual).toBeHidden()
    await expect(prompt).toBeHidden()
    await search.clear()
    await expect(manual).toBeVisible()
    await expect(prompt).toBeVisible()
    await expect(branch).toBeVisible()
  })
})
