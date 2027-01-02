/**
 * E2E: deleting a conversation that was shared through public links.
 *
 * A link made from several conversations also holds ones that stay, so the
 * confirm names them and asks about that link alone. What the share server
 * answers arrives link by link, apart from the delete, and Retry sends only
 * what it has not confirmed.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import {
  completedOnboarding,
  ensureAppMounted,
  seedDexieRows,
  setCogniaSettings,
  waitForTestGlobals,
} from "../helpers/db-reset"

const SHARE_HOST = "https://share.e2e.invalid"

test.use({ serviceWorkers: "block" })

test("@critical a combined link is revoked only when picked, and only what failed is sent again", async ({
  page,
}) => {
  await ensureAppMounted(page, { onboarding: "completed" })
  await setCogniaSettings(page, completedOnboarding)
  const sharedLinks = await page.evaluate(async (host) => {
    const alpha = await window.__cogniaSeedConversation!({ turns: 0, title: "Alpha" })
    const beta = await window.__cogniaSeedConversation!({ turns: 0, title: "Beta" })
    const shareOf = (code: string, title: string, sessionIds: string[]) => ({
      id: "sl_" + code,
      code,
      kind: "chat-md",
      title,
      url: `${host}/share/view?c=${code}`,
      ownerToken: "owner-" + code,
      createdAt: Date.now(),
      expiresAt: Date.now() + 86_400_000,
      burnAfterRead: false,
      hasPassphrase: false,
      revoked: false,
      sessionIds,
    })
    return [
      shareOf("own", "Alpha notes", [alpha.sessionId]),
      shareOf("batch", "Sprint notes", [alpha.sessionId, beta.sessionId]),
      shareOf("left", "Review notes", [alpha.sessionId, beta.sessionId]),
    ]
  }, SHARE_HOST)
  await seedDexieRows(page, { sharedLinks })

  const revoked: string[] = []
  let refuse = true
  await page.route(`${SHARE_HOST}/v1/share/*`, async (route) => {
    const code = new URL(route.request().url()).pathname.split("/").at(-1)!
    expect(route.request().method()).toBe("DELETE")
    revoked.push(code)
    const headers = { "access-control-allow-origin": "*" }
    if (code === "batch" && refuse) {
      await route.fulfill({ status: 403, headers, json: { error: "forbidden" } })
    } else await route.fulfill({ status: 204, headers })
  })

  await page.goto("/")
  await waitForTestGlobals(page, 30_000)
  const conversation = page.getByRole("button", { name: /^Alpha/ })
  const row = page.locator("li", { has: conversation }).last()
  await row.hover()
  await row.getByRole("button", { name: "Conversation actions" }).click()
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click()

  const dialog = page.getByTestId("conversation-delete-confirm")
  const own = dialog.getByRole("checkbox", { name: /Also revoke 1 share link made only/ })
  const batch = dialog.getByRole("checkbox", { name: /Sprint notes.*Also holds: Beta/ })
  const left = dialog.getByRole("checkbox", { name: /Review notes.*Also holds: Beta/ })
  await own.click()
  await expect(own).toBeChecked()
  await expect(batch).not.toBeChecked()
  await batch.click()
  await expect(left).not.toBeChecked()
  await dialog.getByTestId("conversation-delete-confirm-action").click()

  await expect(conversation).toHaveCount(0)
  await expect(page.getByRole("button", { name: /^Beta/ }).first()).toBeVisible()
  const failed = page.locator("[data-sonner-toast]", { hasText: "could not be revoked" })
  await expect(failed).toContainText("Sprint notes")
  await expect(page.locator("[data-sonner-toast]", { hasText: "Revoked 1" })).toContainText(
    "Alpha notes"
  )
  expect(revoked.sort()).toEqual(["batch", "own"])

  refuse = false
  revoked.length = 0
  await failed.getByRole("button", { name: "Retry" }).click()
  await expect(
    page
      .locator("[data-sonner-toast]", { hasText: "Revoked 1" })
      .filter({ hasText: "Sprint notes" })
  ).toBeVisible()
  expect(revoked).toEqual(["batch"])
})
