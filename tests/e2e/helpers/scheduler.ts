import { expect, type Page } from "@/tests/e2e/fixtures/test"

export const TASK_NAME = "E2E Release Reminder"
export const TASK_DESCRIPTION = "Keeps the release checklist visible"

export async function fillHealthCheck(page: Page) {
  const form = page.getByTestId("scheduler-task-form")
  await form.getByTestId("scheduler-task-name-input").fill(TASK_NAME)
  await form.getByPlaceholder("Describe what this task does").fill(TASK_DESCRIPTION)
  await form.getByRole("button", { name: "Test / Health Check", exact: true }).click()
  return form
}

export async function submitHealthCheck(page: Page, workspace = "Default") {
  const form = await fillHealthCheck(page)
  await expect(form.getByRole("combobox", { name: "Workspace", exact: true })).toHaveText(workspace)
  await form.getByTestId("scheduler-task-submit").click()

  await expect(form).toBeHidden()
}

export async function successfulManualReceipt(page: Page) {
  const receipt = page.getByTestId("runs-section").getByRole("button", { name: /Manual/ })
  await expect(receipt).toHaveCount(1)
  await expect(receipt).toContainText("Succeeded")
  return receipt
}
