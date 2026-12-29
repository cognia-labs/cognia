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
import { resetCogniaDb, setCogniaSettings, waitForTestGlobals } from "../helpers/db-reset"

test("a folder made for a conversation shows at once, and goes at once when deleted", async ({
  page,
}) => {
  await page.goto("/")
  await resetCogniaDb(page)
  await page.goto("about:blank")
  await page.goto("/")
  await waitForTestGlobals(page, 30_000)
  await setCogniaSettings(page, {
    onboardingProgress: { version: 2, path: "completed", completedAt: "2026-09-07T00:00:00.000Z" },
  })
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
