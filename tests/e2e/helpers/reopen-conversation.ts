import { expect, type Page } from "@playwright/test"

/**
 * Reload the app straight into the conversation that holds `containing`.
 *
 * A reload is a cold start, and a cold start lands on the new-conversation
 * welcome (ADR-0270 §1): no conversation reopens by itself. A spec that
 * proves a conversation survives a reload therefore opens it the way a link
 * does — `/?session=<id>` — after finding its id in the account database
 * through the E2E bridge (`window.__cogniaReadMessages`, NEXT_PUBLIC_E2E=1).
 */
export async function reloadIntoConversation(page: Page, containing: string): Promise<string> {
  let sessionId: string | null = null
  await expect
    .poll(
      async () => {
        sessionId = await page.evaluate(async (needle) => {
          const read = (
            window as {
              __cogniaReadMessages?: () => Promise<Array<{ sessionId: string; text: string }>>
            }
          ).__cogniaReadMessages
          if (!read) return null
          const rows = await read()
          return rows.find((row) => row.text.includes(needle))?.sessionId ?? null
        }, containing)
        return sessionId
      },
      { timeout: 20_000, message: `no persisted message contains "${containing}"` }
    )
    .not.toBeNull()
  const id = sessionId as unknown as string
  await page.goto(`/?session=${encodeURIComponent(id)}`, { waitUntil: "domcontentloaded" })
  return id
}
