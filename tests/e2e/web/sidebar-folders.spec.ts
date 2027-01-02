/**
 * E2E: the sidebar shows what a person just did to a folder.
 *
 * While the pointer is over the sidebar the list holds still, so that activity
 * elsewhere does not move the row being aimed at. A row's menu and the delete
 * dialog count as part of the list for React, and both close under the pointer;
 * only a real browser shows which events follow that. The rules of the hold are
 * covered in `lib/chat/conversation-order-freeze.test.ts`.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import {
  completedOnboarding,
  ensureAppMounted,
  setCogniaSettings,
  waitForTestGlobals,
} from "../helpers/db-reset"

test.beforeEach(async ({ page }) => {
  await ensureAppMounted(page, { onboarding: "completed" })
  await setCogniaSettings(page, completedOnboarding)
})

test("a folder made for a conversation shows at once, and goes at once when deleted", async ({
  page,
}) => {
  await page.evaluate(() => window.__cogniaSeedConversation!({ turns: 0, title: "Alpha" }))
  await page.goto("/")
  await waitForTestGlobals(page, 30_000)

  // The row's name ends with the time of its last message.
  const conversation = page.getByRole("button", { name: /^Alpha/ })
  const row = page.locator("li", { has: conversation }).last()
  await row.hover()
  await row.getByRole("button", { name: "Conversation actions" }).click()
  await page.getByRole("menuitem", { name: "Move to folder" }).click()
  await page.getByRole("menuitem", { name: "New folder…" }).click()
  const name = page.getByRole("textbox", { name: "Rename folder" })
  await expect(name).toBeFocused()
  await name.fill("Plans")
  await name.press("Enter")
  const folder = page.locator('[data-testid^="folder-header-"]')
  await expect(folder).toHaveText("Plans1")

  await folder.click({ button: "right" })
  await page.getByRole("menuitem", { name: "Delete folder" }).click()
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete folder" }).click()
  // The pointer is where the dialog's button was, and stays there.
  await expect(folder).toHaveCount(0)
  await expect(conversation).toBeVisible()
})

test("@critical the same pinned conversation and its messages return after archive and restore", async ({
  page,
}) => {
  const { sessionId } = await page.evaluate(() =>
    window.__cogniaSeedConversation!({ turns: 1, title: "Alpha" })
  )
  const conversation = page.locator(`[data-session-row-select="${sessionId}"]`)
  const row = page.locator("li", { has: conversation }).last()
  const openMenu = async () => {
    await row.hover()
    await row.getByRole("button", { name: "Conversation actions" }).click()
  }
  await page.reload({ waitUntil: "domcontentloaded" })
  await expect(conversation).toHaveAccessibleName(/^Alpha/)
  await openMenu()
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click()
  const name = page.getByRole("textbox", { name: /Rename .*Alpha/ })
  await name.fill("Release checklist")
  await name.press("Enter")
  await expect(conversation).toHaveAccessibleName(/^Release checklist/)
  await openMenu()
  await page.getByRole("menuitem", { name: "Pin", exact: true }).click()
  await page.getByRole("main").hover()
  const pinned = page.getByRole("region", { name: "Pinned", exact: true })
  await expect(pinned.getByRole("button", { name: /^Release checklist/ })).toBeVisible()
  await openMenu()
  const unpin = page.getByRole("menuitem", { name: "Unpin", exact: true })
  await expect(unpin).toBeVisible()
  await page.getByRole("menuitem", { name: /^Archive\b/ }).click()
  await expect(conversation).toHaveCount(0)

  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByRole("button", { name: "List actions" }).click()
  await expect(conversation).toHaveCount(0)
  await page.getByRole("menuitem", { name: /^Show archived conversations/ }).click()
  await expect(conversation).toHaveAccessibleName(/^Release checklist/)
  await openMenu()
  await page.getByRole("menuitem", { name: /^Unarchive\b/ }).click()
  await expect(conversation).toHaveCount(0)
  await page.getByRole("button", { name: "Archived — show active conversations" }).click()
  await expect(conversation).toHaveAccessibleName(/^Release checklist/)
  await page.reload({ waitUntil: "domcontentloaded" })
  await expect(conversation).toHaveAccessibleName(/^Release checklist/)
  await expect(pinned.getByRole("button", { name: /^Release checklist/ })).toBeVisible()
  await openMenu()
  await expect(unpin).toBeVisible()
  await page.keyboard.press("Escape")
  await conversation.click()
  await expect(page.getByText("Question number 0", { exact: true })).toBeVisible()
  await expect(page.getByText(/^Answer number 0\./)).toBeVisible()
})
