import { expect, type Locator, type Page } from "@playwright/test"
import { PREVIEW_MAX_LONG_EDGE } from "@/lib/chat/image-edit/render"
import { readDexieRow, waitForTestGlobals } from "./db-reset"

// Idle and the perf outcome can precede release of the session's send and Stop locks.
// This private context only opens one conversation.
export async function expectTurnReleased(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const { held = [], pending = [] } = await navigator.locks.query()
          return [...held, ...pending].filter((lock) => lock.name?.startsWith("cognia:agent-turn:"))
            .length
        }),
      { message: "The previous turn and its interrupt have released the session", timeout: 10_000 }
    )
    .toBe(0)
}

export async function expectSavedTurns(
  page: Page,
  sessionId: string,
  turns: Array<{ prompt: string; reply: string | RegExp }>
) {
  await waitForTestGlobals(page, 30_000, true)
  const log = page.getByRole("log")
  for (const { prompt, reply } of turns) {
    await expect(log.getByText(prompt, { exact: true })).toBeVisible()
    await expect(log.getByText(reply, { exact: true })).toBeVisible()
  }
  const rows = await page.evaluate(async (id) => {
    const messages = await window.__cogniaReadMessages!()
    return messages.filter(
      (row) => row.sessionId === id && ["user", "assistant"].includes(row.role)
    )
  }, sessionId)
  expect(rows).toHaveLength(turns.length * 2)
  for (const { prompt, reply } of turns) {
    expect(rows).toContainEqual(expect.objectContaining({ role: "user", text: prompt }))
    expect(rows).toContainEqual(
      expect.objectContaining({
        role: "assistant",
        text: typeof reply === "string" ? reply : expect.stringMatching(reply),
      })
    )
  }
}

export async function persistedSessionId(page: Page, containing: string): Promise<string> {
  let sessionId: string | undefined
  await expect
    .poll(
      async () => {
        sessionId = await page.evaluate(async (needle) => {
          const messages = await window.__cogniaReadMessages?.()
          return messages?.find((row) => row.text.includes(needle))?.sessionId
        }, containing)
        return sessionId
      },
      { timeout: 20_000, message: `no persisted message contains "${containing}"` }
    )
    .toBeTruthy()
  return sessionId!
}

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
  const id = await persistedSessionId(page, containing)
  const destination = new URL("/", page.url())
  destination.searchParams.set("session", id)
  await page.goto(destination.href, { waitUntil: "domcontentloaded" })
  return id
}

export async function openChatImage(row: Locator, width: number) {
  const thumbnail = row.getByTestId("message-image-thumbnail").first()
  await thumbnail.scrollIntoViewIfNeeded()
  const image = thumbnail.locator("img")
  await expect(image).toBeVisible()
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0)
  await thumbnail.click()
  const preview = row.page().getByRole("dialog").getByRole("img", { name: "Edited image preview" })
  await expect(preview).toBeVisible()
  await expect(preview).toHaveJSProperty("naturalWidth", Math.min(width, PREVIEW_MAX_LONG_EDGE))
}

export async function sendImageAndReopen(page: Page, provider: string, shell: "web" | "mobile") {
  await page.goto("/", { waitUntil: "domcontentloaded" })
  const composer = page.getByTestId("welcome-composer").getByRole("textbox", { name: /message/i })
  await expect(composer).toBeVisible({ timeout: 30_000 })
  const data = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = 48
    canvas.height = 32
    const context = canvas.getContext("2d")!
    context.fillStyle = "#164bc2"
    context.fillRect(0, 0, canvas.width, canvas.height)
    return canvas.toDataURL("image/png").split(",")[1]
  })
  const file = { name: "swatch.png", mimeType: "image/png", buffer: Buffer.from(data, "base64") }
  if (shell === "mobile") {
    await page.getByTestId("composer-plus-toggle").tap()
    await page.getByTestId("composer-plus-file-input").setInputFiles(file)
  } else {
    await page.getByTestId("composer-attach-menu").click()
    const [picker] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 10_000 }),
      page.getByRole("button", { name: "Upload files", exact: true }).click(),
    ])
    await picker.setFiles(file)
  }
  await expect(page.getByTestId("composer-attachment-chip")).toBeVisible()
  const prompt = "Describe the swatch in this picture"
  await composer.fill(prompt)
  const [request] = await Promise.all([
    page.waitForRequest(
      (req) =>
        req.url() === `${provider}/messages` &&
        req.method() === "POST" &&
        !!req.postData()?.includes(prompt),
      { timeout: 30_000 }
    ),
    composer.press("Enter"),
  ])
  const latest = request.postDataJSON().messages.at(-1)
  expect(latest.role).toBe("user")
  const image = latest.content.find((part: { type: string }) => part.type === "image")
  expect(image?.source?.type).toBe("base64")
  expect(image.source.media_type).toBe(file.mimeType)
  expect(image.source.data).toBe(data)
  const echo = page.getByText(/mock-anthropic-echo.*Describe the swatch/)
  await expect(echo).toBeVisible({ timeout: 30_000 })
  await reloadIntoConversation(page, "mock-anthropic-echo")
  await expect(echo).toBeVisible({ timeout: 20_000 })
  const row = page.locator("[data-msg-id]").filter({ has: page.getByText(prompt, { exact: true }) })
  await openChatImage(row, 48)
}

const homeKey = "composer:home"

async function expectDraftKey(page: Page, key: string, stored: boolean) {
  await expect
    .poll(() => readDexieRow<string>(page, { table: "chatDrafts", key, keyOnly: true }), {
      message: `Wait for ${key} to be ${stored ? "saved" : "cleared"} in the active account`,
      timeout: 10_000,
    })
    .toBe(stored ? key : undefined)
}

export function expectHomeDraft(page: Page, stored: boolean) {
  return expectDraftKey(page, homeKey, stored)
}

export async function checkDraftIsolation(page: Page) {
  const home = page.getByTestId("welcome-composer").getByRole("textbox", { name: /message/i })
  await expect(home).toHaveValue("")
  const { sessionId, messageIds } = await page.evaluate(() =>
    window.__cogniaSeedConversation!({ turns: 1, title: "Field notes" })
  )
  const original = await page.evaluate(() => window.__cogniaReadMessages!())
  expect(original).toHaveLength(messageIds.length)
  const homeText = "Pack the map\nCheck the tide"
  const replyText = "Leave this reply here\n明天再发"
  const reply = page.getByRole("textbox", { name: "Message", exact: true })
  const reopen = async () => {
    await page.goto(`/?session=${encodeURIComponent(sessionId)}`, { waitUntil: "domcontentloaded" })
    await expect(
      page.getByRole("log").getByText("Question number 0", { exact: true })
    ).toBeVisible()
  }

  await home.fill(homeText)
  await expectHomeDraft(page, true)
  await reopen()
  await expect(reply).toHaveValue("")
  await reply.fill(replyText)
  await expectDraftKey(page, sessionId, true)

  await page.goto("/", { waitUntil: "domcontentloaded" })
  await expect(home).toHaveValue(homeText)
  await home.clear()
  await expectHomeDraft(page, false)
  await reopen()
  await expect(reply).toHaveValue(replyText)
  await reply.clear()
  await expectDraftKey(page, sessionId, false)

  await page.goto("/", { waitUntil: "domcontentloaded" })
  await waitForTestGlobals(page, 30_000)
  await expect(home).toHaveValue("")
  await expectHomeDraft(page, false)
  await expectDraftKey(page, sessionId, false)
  const ids = await page.evaluate(async () =>
    (await window.__cogniaReadSessions!()).map((row) => row.id)
  )
  expect(ids).toEqual([sessionId])
  const rows = await page.evaluate(() => window.__cogniaReadMessages!())
  expect(rows).toEqual(original)
  expect(rows.every((row) => row.sessionId === sessionId)).toBe(true)
}
