/**
 * Editor contract for action.plugin.invoke: form fields and durable graph state.
 * The executor is implemented in lib/workflow/nodes/integrations/index.ts.
 * These assertions do not claim runtime or real-provider acceptance.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { readDexieRow, resetCogniaDb } from "../../../helpers/db-reset"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertNodeOnCanvas,
  openNodeInspector,
  reopenAndAssertNode,
  saveWorkflow,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — action.plugin.invoke — editor persistence", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("shows saved plugin arguments, reports invalid input and reopens the corrected node", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "action-plugin-invoke")
    await assertNodeOnCanvas(page, { kind: "action.plugin.invoke", label: "Plugin" })
    await openNodeInspector(page, "action.plugin.invoke")
    const plugin = page.getByRole("combobox", { name: "Select an enabled plugin" })
    const tool = page.getByRole("combobox", { name: "Select a tool" })
    const args = page.getByRole("textbox", { name: "Arguments (JSON)" })
    await expect(plugin).toBeVisible()
    await expect(plugin).toHaveValue("p_test")
    await expect(tool).toBeVisible()
    await expect(tool).toHaveValue("echo")
    await expect(args).toBeVisible()
    expect(JSON.parse(await args.inputValue())).toEqual({ text: "hi" })

    await args.fill("[]")
    const error = page.getByTestId("field-error-argsJson")
    await expect(error).toBeVisible()
    const recoveryKey = () =>
      readDexieRow<string>(page, { table: "workflowUnsavedEdits", key: wfId, keyOnly: true })
    await expect.poll(recoveryKey).toBe(wfId)

    const updated = { text: "{{ $trigger.payload.text }}", limit: 2 }
    await args.fill(JSON.stringify(updated))
    await expect(error).toBeHidden()
    await page.keyboard.press("Control+z")
    await expect(args).toHaveValue("[]")
    await expect(error).toBeVisible()
    await page.keyboard.press("Control+Shift+z")
    await expect(error).toBeHidden()
    expect(JSON.parse(await args.inputValue())).toEqual(updated)
    await saveWorkflow(page)
    await expect(error).toBeHidden()
    await expect(page.getByText("Saved", { exact: true })).toBeVisible()
    await reopenAndAssertNode(page, wfId, { kind: "action.plugin.invoke" })
    await expect(page.getByRole("alertdialog")).toHaveCount(0)
    expect(await recoveryKey()).toBeUndefined()
    await openNodeInspector(page, "action.plugin.invoke")
    await expect(plugin).toHaveValue("p_test")
    await expect(tool).toHaveValue("echo")
    await expect(args).toBeVisible()
    expect(JSON.parse(await args.inputValue())).toEqual(updated)
  })
})
