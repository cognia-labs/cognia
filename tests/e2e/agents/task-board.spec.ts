import type { AgentTask } from "@/types/agent/agent-task"
import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { ensureAppMounted, readDexieRows } from "../helpers/db-reset"

async function createTasks(page: Page, titles: string[]) {
  await ensureAppMounted(page, { onboarding: "completed" })
  const agentId = await page.evaluate(async () => {
    if (!window.__cogniaSeedCharacter) throw new Error("Character seed bridge unavailable")
    return window.__cogniaSeedCharacter({ name: "Board regression agent" })
  })
  await page.goto(`/agents?id=${encodeURIComponent(agentId)}&mode=tasks`, {
    waitUntil: "domcontentloaded",
  })
  await expect(page.getByTestId("agent-task-board")).toBeVisible()
  for (const title of titles) {
    await page.getByTestId("agent-assign-work").click()
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("textbox", { name: "Task title", exact: true }).fill(title)
    await dialog.getByRole("button", { name: "Add task", exact: true }).click()
    await expect(dialog).not.toBeVisible()
    await expect(page.getByRole("button", { name: title, exact: true })).toBeVisible()
  }
}

test("@critical a note stays private and an instruction waits for the next attempt", async ({
  page,
}) => {
  const title = "Prepare release notes"
  await createTasks(page, [title])
  const history = page.getByRole("button", { name: /^0 attempts · \d+ notes?$/ })
  await history.click()
  const note = "Internal review only"
  const next = "Check the changelog before drafting"
  const add = page.getByRole("button", { name: "Add note", exact: true })
  const input = page.getByRole("textbox", { name: "Leave a note" })
  await input.fill("   ")
  await expect(add).toBeDisabled()
  await input.fill(note)
  await add.click()
  await expect(input).toHaveValue("")
  await expect(page.getByText(note, { exact: true })).toBeVisible()

  const purpose = page.getByRole("combobox", { name: "What to do with it" })
  await purpose.click()
  await expect(page.getByRole("option", { name: "Send to the Agent now" })).toBeDisabled()
  await page.getByRole("option", { name: "Keep for the next attempt" }).click()
  await page.getByRole("textbox", { name: "Keep for the next attempt" }).fill(next)
  await page.getByRole("button", { name: "Keep", exact: true }).click()
  await expect(page.getByText("Waits for the next attempt", { exact: true })).toBeVisible()

  await page.reload({ waitUntil: "domcontentloaded" })
  await expect(history).toHaveAccessibleName("0 attempts · 2 notes")
  await history.click()
  await expect(page.getByText(note, { exact: true })).toBeVisible()
  await expect(
    page.getByText(next, { exact: false }).filter({ hasText: "Waits for the next attempt" })
  ).toBeVisible()
  const task = (await readDexieRows<AgentTask>(page, { table: "agentTasks" })).find(
    (row) => row.title === title
  )
  expect(task).toMatchObject({ status: "pending", latestAttemptNo: 0 })
  expect(
    task?.comments.map(({ text, sentTo, attemptId }) => ({ text, sentTo, attemptId }))
  ).toStrictEqual([
    { text: note, sentTo: undefined, attemptId: undefined },
    { text: next, sentTo: "next", attemptId: undefined },
  ])
  await page.getByRole("button", { name: "Cancel", exact: true }).click()
  const cancelled = page.getByTestId("agent-task-column-cancelled")
  await expect(cancelled.getByRole("button", { name: title, exact: true })).toBeVisible()
  await cancelled.getByRole("button", { name: "0 attempts · 2 notes" }).click()
  await purpose.click()
  await expect(page.getByRole("option", { name: "Keep for the next attempt" })).toBeDisabled()
  await expect(page.getByRole("option", { name: "Leave a note" })).toBeEnabled()
})

// Create work through the product, then prove that keyboard sorting writes
// durable order and cancellation reaches the shared runtime door.
test("Agent task board persists keyboard ordering and cancellation @critical", async ({
  page,
}, testInfo) => {
  await createTasks(page, ["First task", "Second task", "Third task"])
  const first = page.getByRole("button", { name: "First task", exact: true })
  await first.focus()
  await page.keyboard.press("Space")
  await expect(page.getByTestId("agent-task-overlay")).toBeVisible()
  // KeyboardSensor attaches its document listener on the next browser task.
  // Let the pickup frame finish before issuing a separate movement gesture.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
  await page.keyboard.press("ArrowDown")
  await expect
    .poll(() =>
      page
        .getByRole("button", { name: "Second task", exact: true })
        .locator("..")
        .evaluate((element) => {
          const transform = getComputedStyle(element).transform
          return transform === "none" ? 0 : new DOMMatrix(transform).m42
        })
    )
    .toBeLessThan(0)
  await page.keyboard.press("Space")
  const pendingOrder = async () =>
    (
      await readDexieRows<{ title: string; status: string; order: number; updatedAt: number }>(
        page,
        {
          table: "agentTasks",
        }
      )
    )
      .filter((row) => row.status === "pending")
      .sort((a, b) => a.order - b.order || a.updatedAt - b.updatedAt)
      .map((row) => row.title)
  await expect.poll(pendingOrder).toEqual(["Second task", "First task", "Third task"])
  await page.reload({ waitUntil: "domcontentloaded" })
  await expect(
    page
      .getByTestId("agent-task-column-pending")
      .getByRole("button", { name: /^(First|Second|Third) task$/ })
  ).toHaveText(["Second task", "First task", "Third task"])
  const handle = page.getByRole("button", { name: "First task", exact: true })
  await handle.locator("..").getByRole("button", { name: "Cancel", exact: true }).click()
  await expect
    .poll(
      async () =>
        (
          await readDexieRows<{ title: string; status: string }>(page, { table: "agentTasks" })
        ).find((row) => row.title === "First task")?.status
    )
    .toBe("cancelled")
  await expect(
    page
      .getByTestId("agent-task-column-cancelled")
      .getByRole("button", { name: "First task", exact: true })
  ).toBeVisible()
  await page.screenshot({
    path: testInfo.outputPath("agent-task-board.png"),
    animations: "disabled",
  })
})
