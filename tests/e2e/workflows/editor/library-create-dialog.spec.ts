/**
 * E2E: the workflow library create dialog persists names and opens the editor.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { readDexieRow } from "../../helpers/db-reset"
import { exportWorkflowJson, prepareWorkflowLibrary } from "../../helpers/workflow-spec-helpers"

test.describe("workflow editor — create dialog", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("@critical submitting the dialog persists the workflow and opens its editor", async ({
    page,
  }) => {
    await page.getByRole("button", { name: "New workflow", exact: true }).click()
    const name = "From Dialog E2E"
    const description = "created from the dialog"
    await page.locator("#wf-name").fill(` ${name} `)
    await page.locator("#wf-desc").fill(` ${description} `)
    await page.locator("#wf-name").press("Enter")
    await page.waitForURL(/\/workflows\/editor\?id=/)
    await expect(page.getByTestId("workflow-toolbar")).toBeVisible()
    const id = new URL(page.url()).searchParams.get("id")
    expect(id).toBeTruthy()
    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(page.getByRole("textbox", { name: "Workflow name", exact: true })).toHaveValue(
      name
    )
    await expect(page.getByTestId("wf-node-trigger.manual")).toBeVisible()
    const { workflow } = await exportWorkflowJson(page)
    expect(workflow).toMatchObject({
      id,
      name,
      description,
      nodes: [{ type: "trigger.manual" }],
      edges: [],
    })
  })

  test("an empty name creates a workflow with the displayed default title", async ({ page }) => {
    await page.getByRole("button", { name: "New workflow", exact: true }).click()
    await page.locator("#wf-name").fill("")
    await page.getByRole("button", { name: /create/i }).click()
    await page.waitForURL(/\/workflows\/editor\?id=/)
    await expect(page.getByRole("textbox", { name: "Workflow name", exact: true })).toHaveValue(
      "Untitled workflow"
    )
    const workflowId = new URL(page.url()).searchParams.get("id")
    expect(workflowId).toBeTruthy()
    await expect(
      readDexieRow(page, { table: "workflows", key: workflowId! })
    ).resolves.toMatchObject({ id: workflowId, name: "Untitled workflow" })
  })
})
