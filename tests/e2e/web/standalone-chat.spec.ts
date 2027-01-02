/**
 * E2E: ordinary browser standalone (BYOK) chat.
 *
 * This deliberately does not inject Capacitor or Tauri. It proves the plain
 * Web runtime reaches the shared chat pane, executes the browser AI SDK
 * engine against a configured Provider, and restores the durable turn.
 */

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import {
  bootstrapStandaloneWebChat,
  setCogniaSettings,
  webAnthropicBaseUrl,
} from "../helpers/db-reset"
import { openTeamWelcome, seedCharacter, seedTeam } from "../helpers/seed-workflow"
import {
  checkDraftIsolation,
  expectHomeDraft,
  reloadIntoConversation,
  sendImageAndReopen,
} from "../helpers/reopen-conversation"

interface PersistedChatRow {
  database: string
  role: string
  text: string
}

/**
 * The chat rows the account database durably holds, read through the app's
 * own Dexie. The account database is encrypted at rest (`-encrypted-v1`), so a
 * raw IndexedDB read sees only the content envelope, never a role or a text.
 */
async function readPersistedChatRows(page: Page) {
  return page.evaluate(async (): Promise<PersistedChatRow[]> => {
    const read = (window as { __cogniaReadMessages?: () => Promise<PersistedChatRow[]> })
      .__cogniaReadMessages
    if (typeof read !== "function") throw new Error("window.__cogniaReadMessages is not exposed")
    return (await read()).map(({ database, role, text }) => ({ database, role, text }))
  })
}

test.describe("web — standalone chat", () => {
  test.beforeEach(async ({ page }) => {
    await bootstrapStandaloneWebChat(page)
  })

  test(
    "@smoke @critical sends, streams, and restores a browser-native turn",
    { annotation: { type: "playground-case", description: "web-chat.send-and-restore" } },
    async ({ page }) => {
      await test.step("Open new chat session", async () => {
        // "New conversation" lands on the welcome surface, whose live composer creates the
        // conversation on its first send — no character pick in between.
        await page.getByRole("button", { name: "New conversation", exact: true }).first().click()
        await expect(
          page.getByTestId("welcome-composer").getByRole("textbox", { name: /message/i })
        ).toBeVisible({ timeout: 30_000 })
      })

      await test.step("Send message and wait for streamed reply", async () => {
        // Not scoped to the welcome surface: once the first send lands, the
        // conversation view replaces it and the docked composer takes the role.
        const composer = page.getByRole("textbox", { name: /message/i }).first()

        await composer.fill("ping from ordinary web standalone")
        await expectHomeDraft(page, true)
        await composer.press("Enter")

        await expect(
          page.getByText(/mock-anthropic-echo.*ping from ordinary web standalone/i).first()
        ).toBeVisible({ timeout: 30_000 })
        await expectHomeDraft(page, false)
        // The response text can render before the final Dexie transaction commits.
        // The composer returns from Stop to Send only after turnComplete has awaited
        // that durable snapshot, so this is the reload-safe terminal state.
        await expect(page.getByRole("button", { name: "Send", exact: true }).first()).toBeVisible({
          timeout: 30_000,
        })
      })

      await test.step("Verify persisted assistant row in Dexie", async () => {
        await expect
          .poll(async () => readPersistedChatRows(page))
          .toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                database: expect.stringMatching(/^cognia-account-/),
                role: "assistant",
                text: expect.stringMatching(
                  /mock-anthropic-echo.*ping from ordinary web standalone/i
                ),
              }),
            ])
          )
      })

      const reply = page
        .locator("[data-msg-id]")
        .filter({ hasText: /mock-anthropic-echo.*ordinary web standalone/i })
      const replyId =
        await test.step("Search for the saved reply after cold start and open it", async () => {
          await expect(reply).toHaveCount(1)
          const id = await reply.getAttribute("data-msg-id")
          expect(id).toBeTruthy()
          await page.reload({ waitUntil: "domcontentloaded" })
          await expect(page.getByTestId("welcome-composer")).toBeVisible({ timeout: 20_000 })
          await expect(reply).toHaveCount(0)
          await page.keyboard.press("ControlOrMeta+k")
          const search = page.getByRole("dialog", { name: "Search", exact: true })
          await search.getByRole("tab", { name: "Messages", exact: true }).click()
          await search.getByRole("combobox").fill("mock-anthropic-echo")
          const hit = search
            .getByTestId("global-search-group-message")
            .getByTestId("global-search-row")
          await expect(hit).toHaveAttribute("data-item-id", `message:${id}`)
          await hit.click()
          await expect(search).toBeHidden()
          await expect(reply).toHaveAttribute("data-msg-id", id!)
          await expect(reply).toBeInViewport()
          return id!
        })

      await test.step("Reload and reopen the persisted conversation", async () => {
        await reloadIntoConversation(page, "ping from ordinary web standalone")
        await expect(page.getByText("ping from ordinary web standalone").first()).toBeVisible({
          timeout: 20_000,
        })
        await expect(reply).toHaveAttribute("data-msg-id", replyId)
        await expect(reply).toBeVisible({ timeout: 20_000 })
      })
    }
  )

  test("@critical home and reply drafts persist and clear independently", async ({ page }) => {
    await checkDraftIsolation(page)
  })

  test("@critical sends an attached image and reopens the saved preview", async ({ page }) => {
    await sendImageAndReopen(page, webAnthropicBaseUrl(), "web")
  })

  test("@critical a standalone group chat explains why sending requires a host", async ({
    page,
  }) => {
    const characterId = await seedCharacter(page, { name: "Release reviewer" })
    const name = "Deployment review"
    const teamId = await seedTeam(page, { name, members: [{ characterId }] })
    await setCogniaSettings(page, { conversationSidebar: { groupBy: "none" } })
    await page.goto("/", { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("welcome-composer")).toBeVisible()
    await openTeamWelcome(page, teamId, name)
    const notice = page.getByTestId("chat-runtime-notice")
    await expect(notice).toContainText("Pair with a host to send messages in a team chat.")
    await expect(page.getByRole("textbox", { name: /message/i })).toHaveCount(0)
    await notice.getByRole("button", { name: "Pair a host", exact: true }).click()
    await expect(page).toHaveURL(/\/pair\/?\?mode=add/)
  })
})
