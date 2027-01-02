/**
 * Browser E2E: portable Scheduler task lifecycle.
 *
 * System tasks and background delivery belong to native suites. This spec owns
 * the renderer scheduler contract: create a real persisted app task through
 * the product form, observe its armed cron schedule, pause it, reload the full
 * document, and resume it from the durable task row.
 */

import { readFile } from "node:fs/promises"
import { expect, test, type Locator, type Page } from "@/tests/e2e/fixtures/test"
import { completedOnboarding, ensureAppMounted, setCogniaSettings } from "../helpers/db-reset"
import { createActiveWorkspace, openWorkspaceManager } from "../helpers/web-workbench"
import {
  fillHealthCheck,
  submitHealthCheck,
  successfulManualReceipt,
  TASK_NAME,
  TASK_DESCRIPTION,
} from "../helpers/scheduler"

async function createHealthCheck(page: Page, workspace?: string) {
  await page.getByTestId("scheduler-new-task-button").click()

  await submitHealthCheck(page, workspace)
  const taskRow = page.getByRole("button", { name: new RegExp(TASK_NAME) })
  await expect(taskRow).toHaveCount(1)
  await expect(taskRow).toContainText("0 9 * * *")
  await taskRow.click()

  await expect(page.getByRole("heading", { name: TASK_NAME, level: 2 })).toBeVisible()
  await expect(page.getByText(TASK_DESCRIPTION, { exact: true })).toBeVisible()
}

async function openTaskFileDialog(page: Page, name: "Import Tasks" | "Export Tasks") {
  await page
    .locator('[data-slot="feature-page-header"]')
    .getByRole("button", { name: "More options", exact: true })
    .click()
  await page.getByRole("menuitem", { name, exact: true }).click()
  return page.getByRole("dialog", { name })
}

function selectImportFile(dialog: Locator, tasks: object[]) {
  return dialog.getByLabel("Select JSON file").setInputFiles({
    name: "reminder.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ version: 1, tasks })),
  })
}

async function exportedTask(page: Page, name = TASK_NAME) {
  const dialog = await openTaskFileDialog(page, "Export Tasks")
  const download = page.waitForEvent("download")
  await dialog.getByRole("button", { name: "Export Tasks", exact: true }).click()
  const saved = JSON.parse(await readFile(await (await download).path(), "utf8")) as {
    version: number
    tasks: Array<{ name: string; id: string; status: string; projectId?: string }>
  }
  expect(saved.version).toBe(1)
  const matches = saved.tasks.filter((row) => row.name === name)
  expect(matches).toHaveLength(1)
  return matches[0]
}

async function importExpiredTask(page: Page) {
  await createHealthCheck(page)
  const original = await exportedTask(page)
  const expired = {
    ...original,
    id: "closed-task",
    name: "Expired health check",
    trigger: { type: "once", runAt: "2024-01-01T10:00:00.000Z" },
    endAt: "2024-01-02T00:00:00.000Z",
    status: "expired",
    nextRunAt: undefined,
  }
  const setup = await openTaskFileDialog(page, "Import Tasks")
  await selectImportFile(setup, [expired])
  await setup.getByRole("button", { name: "Import Tasks", exact: true }).click()
  await expect(setup).toBeHidden()
  return expired
}

test.describe("scheduler — app task lifecycle", () => {
  test.beforeEach(async ({ page }) => {
    await ensureAppMounted(page, { onboarding: "completed" })
    await setCogniaSettings(page, completedOnboarding)
    await page.goto("/scheduler", { waitUntil: "domcontentloaded" })
    await expect(page.locator('[data-slot="feature-page-header"]')).toHaveAttribute(
      "data-variant",
      "management"
    )
    await expect(page.getByTestId("scheduler-new-task-button")).toBeVisible()
  })

  test("@critical creates, pauses and resumes a task, then moves it to Default on workspace removal", async ({
    page,
  }) => {
    const workspace = "Release review"
    const projectId = await createActiveWorkspace(page, workspace)
    await createHealthCheck(page, workspace)
    await page.getByRole("button", { name: "Pause", exact: true }).click()
    await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible()

    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("scheduler-new-task-button")).toBeVisible()

    const restoredRow = page.getByRole("button", { name: new RegExp(TASK_NAME) })
    await expect(restoredRow).toHaveCount(1)
    await restoredRow.click()

    const resumeButton = page.getByRole("button", { name: "Resume", exact: true })
    await expect(resumeButton).toBeVisible()
    await resumeButton.click()
    await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible()
    const original = await exportedTask(page)
    expect(original.projectId).toBe(projectId)
    const manager = await openWorkspaceManager(page)
    const remove = manager.getByTestId("workspace-delete")
    const affected = manager.getByTestId("workspace-delete-schedules")
    await remove.click()
    await expect(affected).toContainText(TASK_NAME)
    await manager.getByTestId("workspace-delete-cancel").click()
    await expect(affected).toHaveCount(0)
    await remove.click()
    await expect(affected).toContainText(TASK_NAME)
    await manager.getByTestId("workspace-delete-detach").click()
    await expect(page.getByText("Workspace removed — its contents moved to Default")).toBeVisible()
    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(restoredRow).toHaveCount(1)
    expect(await exportedTask(page)).toMatchObject({
      id: original.id,
      status: original.status,
      projectId: "project-default",
    })
  })

  test("previews and saves the same one-time run beyond the next year", async ({ page }) => {
    await page.getByTestId("scheduler-new-task-button").click()
    const form = await fillHealthCheck(page)
    const workspace = form.getByRole("combobox", { name: "Workspace", exact: true })
    await expect(workspace).toHaveText("Default")
    await workspace.click()
    await page.getByRole("option", { name: "Every workspace", exact: true }).click()
    await expect(workspace).toHaveText("Every workspace")
    await form.getByRole("button", { name: "One Time", exact: true }).click()
    const { date, instant } = await page.evaluate(() => {
      const year = new Date().getFullYear() + 2
      return { date: `${year}-04-20`, instant: new Date(year, 3, 20, 9, 15).toISOString() }
    })
    await form.getByLabel("Date", { exact: true }).fill(date)
    await form.getByLabel("Time", { exact: true }).fill("09:15")
    const preview = form.getByRole("list", { name: "Next run" })
    await expect(preview).toContainText(date.slice(0, 4))
    await expect(preview.locator("time")).toHaveAttribute("datetime", instant)
    await form.getByTestId("scheduler-task-submit").click()
    await expect(form).toBeHidden()
    await expect(page.getByRole("button", { name: new RegExp(TASK_NAME) })).toBeVisible()
    const saved = await exportedTask(page)
    expect(saved.projectId).toBeUndefined()
    expect(saved).toMatchObject({
      trigger: { type: "once", runAt: instant },
      nextRunAt: instant,
    })
  })

  test("keeps the current slot until the replacement is before the deadline", async ({ page }) => {
    const { day, allowed, deadline } = await page.evaluate(() => {
      const year = new Date().getFullYear() + 1
      return {
        day: `${year}-04-20`,
        allowed: new Date(year, 3, 20, 10, 59).toISOString(),
        deadline: new Date(year, 3, 20, 11).toISOString(),
      }
    })
    await page.getByTestId("scheduler-new-task-button").click()
    const form = await fillHealthCheck(page)
    await form.getByLabel("End date", { exact: true }).fill(day)
    await form.getByLabel("End time", { exact: true }).fill("11:00")
    await form.getByTestId("scheduler-task-submit").click()
    await expect(form).toBeHidden()
    await page.getByRole("button", { name: new RegExp(TASK_NAME) }).click()
    await page.getByTestId("item-action-more").click()
    await page.getByRole("menuitem", { name: /Reschedule next run/ }).click()
    const dialog = page.getByRole("dialog", { name: "Reschedule next run" })
    const time = dialog.getByLabel("Time", { exact: true })
    const apply = dialog.getByRole("button", { name: "Reschedule", exact: true })
    await dialog.getByLabel("Date", { exact: true }).fill(day)
    await time.fill("11:00")
    await expect(apply).toBeDisabled()
    await expect(dialog.getByRole("alert")).toContainText("Choose a time before the task ends")
    await time.fill("10:59")
    await expect(apply).toBeEnabled()
    await apply.click()
    await expect(dialog).toBeHidden()
    expect(await exportedTask(page)).toMatchObject({
      endAt: deadline,
      nextRunAt: allowed,
      trigger: { type: "cron", nextRunOverride: { runAt: allowed } },
    })
  })

  test("runs the local health check once and preserves its manual receipt after a reload", async ({
    page,
  }) => {
    await createHealthCheck(page)
    await page.getByRole("button", { name: "Run Now", exact: true }).click()
    await successfulManualReceipt(page)
    await page.reload({ waitUntil: "domcontentloaded" })
    await page.getByRole("button", { name: new RegExp(TASK_NAME) }).click()
    const receipt = await successfulManualReceipt(page)
    await receipt.click()
    await expect(page.getByText("triggerSource", { exact: false })).toBeVisible()
  })

  test("requires confirmation for an expired task and keeps automatic scheduling closed", async ({
    page,
  }) => {
    const expired = await importExpiredTask(page)
    await page.goto("/scheduler?taskId=" + expired.id, { waitUntil: "domcontentloaded" })
    await expect(page.getByRole("heading", { name: expired.name, level: 2 })).toBeVisible()
    const run = page.getByRole("button", { name: "Run Now", exact: true })
    const confirm = page.getByRole("alertdialog", { name: /Run expired task/ })
    await run.click()
    await expect(confirm).toContainText(expired.id)
    await expect(confirm).toContainText("The deadline was")
    await expect(confirm).toContainText("This one-time schedule has ended.")
    await confirm.getByRole("button", { name: "Cancel" }).click()
    await expect(page.getByText("No executions yet", { exact: true })).toBeVisible()
    await run.click()
    await confirm.getByRole("button", { name: "Run once" }).click()
    const receipt = page.getByTestId("runs-section").getByRole("button", { name: /Manual/ })
    await expect(receipt).toHaveCount(1)
    await expect(receipt).toContainText("Succeeded")
    await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeDisabled()
    const persisted = await exportedTask(page, expired.name)
    expect(persisted).toMatchObject({
      id: expired.id,
      status: "expired",
      runCount: 1,
      successCount: 1,
    })
    expect(persisted).not.toHaveProperty("nextRunAt")
  })

  test("closes an expired confirmation when another tab replaces the same task ID", async ({
    page,
  }) => {
    const original = await importExpiredTask(page)
    const replacement = { ...original, name: "Replacement health check" }
    const peer = await page.context().newPage()
    try {
      await peer.goto("/scheduler?taskId=" + original.id, { waitUntil: "domcontentloaded" })
      await expect(peer.getByRole("heading", { name: original.name, level: 2 })).toBeVisible()
      await peer.getByRole("button", { name: "Run Now", exact: true }).click()
      const dialog = peer.getByRole("alertdialog", { name: /Run expired task/ })
      await expect(dialog).toContainText(original.name)
      const setup = await openTaskFileDialog(page, "Import Tasks")
      await setup.getByRole("radio", { name: "Replace all existing tasks" }).check()
      await selectImportFile(setup, [replacement])
      await expect(setup.getByText(original.name, { exact: true })).toBeVisible()
      await setup.getByRole("button", { name: "Import Tasks", exact: true }).click()
      await expect(setup).toBeHidden()
      await expect(dialog).toBeHidden()
      await expect(peer.getByRole("heading", { name: replacement.name, level: 2 })).toBeVisible()
      await expect(peer.getByText("No executions yet", { exact: true })).toBeVisible()
      expect(await exportedTask(page, replacement.name)).toMatchObject({
        id: original.id,
        status: "expired",
        runCount: 0,
      })
      await peer.getByRole("button", { name: "Run Now", exact: true }).click()
      await expect(dialog).toContainText(replacement.name)
      await dialog.getByRole("button", { name: "Run once" }).click()
      await successfulManualReceipt(peer)
    } finally {
      await peer.close()
    }
  })

  test("rejects a duplicate row and a stale replacement, then merges without losing the peer edit", async ({
    page,
  }) => {
    await createHealthCheck(page)
    const original = await exportedTask(page)
    const incoming = {
      ...original,
      id: "run%2Freminder +&",
      name: "Imported paused health check",
      status: "paused",
    }
    const setup = await openTaskFileDialog(page, "Import Tasks")
    const submit = setup.getByRole("button", { name: "Import Tasks", exact: true })
    await setup.getByRole("radio", { name: "Replace all existing tasks" }).check()
    await selectImportFile(setup, [incoming, incoming])
    await expect(setup.getByText(/Row 2.*appears more than once/)).toBeVisible()
    await expect(submit).toBeDisabled()
    await selectImportFile(setup, [incoming])
    await expect(setup.getByText(/Removing .* tasks on Local host/)).toBeVisible()
    await expect(setup.getByText(TASK_NAME, { exact: true })).toBeVisible()

    const peer = await page.context().newPage()
    try {
      await peer.goto("/scheduler?taskId=" + encodeURIComponent(original.id), {
        waitUntil: "domcontentloaded",
      })
      await expect(peer.getByRole("heading", { name: TASK_NAME, level: 2 })).toBeVisible()
      await peer.getByRole("button", { name: "Pause", exact: true }).click()
      await expect(peer.getByRole("button", { name: "Resume", exact: true })).toBeVisible()
      await submit.click()
      await expect(setup.getByText(/Tasks changed after the preview/)).toBeVisible()
      await setup.getByRole("radio", { name: "Merge with existing tasks" }).check()
      await expect(submit).toBeEnabled()
      await submit.click()
      await expect(setup).toBeHidden()
    } finally {
      await peer.close()
    }

    await page.goto("/scheduler?taskId=" + encodeURIComponent(incoming.id), {
      waitUntil: "domcontentloaded",
    })
    await expect(page.getByRole("heading", { name: incoming.name, level: 2 })).toBeVisible()
    await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible()
    expect(await exportedTask(page)).toMatchObject({ id: original.id, status: "paused" })
  })
})
