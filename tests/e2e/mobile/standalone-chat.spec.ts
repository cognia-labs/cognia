import { expect, test as base, type Page } from "@/tests/e2e/fixtures/test"
import {
  bootstrapStandaloneMobile,
  readDexieRow,
  setCogniaSettings,
  webAnthropicBaseUrl,
} from "../helpers/db-reset"
import { touchDragHold } from "../helpers/gestures"
import { seedCharacter, seedTeam } from "../helpers/seed-workflow"
import {
  checkDraftIsolation,
  expectHomeDraft,
  expectSavedTurns,
  expectTurnReleased,
  persistedSessionId,
  reloadIntoConversation,
  sendImageAndReopen,
} from "../helpers/reopen-conversation"
import { createMockAnthropicServer, type MockAnthropicServer } from "../mocks/anthropic/server"

async function prepareChat(page: Page, baseURL: string) {
  await bootstrapStandaloneMobile(page)
  await setCogniaSettings(page, {
    defaultProvider: "anthropic",
    providerSettings: { anthropic: { enabled: true, apiKey: "test-e2e-key", baseURL } },
  })
}

const test = base.extend<{ anthropic: MockAnthropicServer }>({
  anthropic: async ({ page }, provide) => {
    const server = createMockAnthropicServer()
    await server.start()
    try {
      await prepareChat(page, webAnthropicBaseUrl(server.baseUrl))
      await provide(server)
    } finally {
      await server.stop()
    }
  },
})

function streamingCalls(server: MockAnthropicServer, prompt: string) {
  return server.messagesCalls.filter(
    (call) => call.stream && JSON.stringify(call.messages.at(-1)?.content ?? "").includes(prompt)
  )
}

async function sendFromHome(page: Page, prompt: string) {
  await page.getByTestId("mobile-new-conversation").tap()
  const welcome = page.getByTestId("welcome-composer")
  await welcome.getByRole("textbox", { name: /message/i }).fill(prompt)
  await expectHomeDraft(page, true)
  await welcome.getByRole("button", { name: "Send", exact: true }).tap()
}

async function reopenFromDrawer(page: Page, sessionId: string) {
  await page.goto("/", { waitUntil: "domcontentloaded" })
  await expect(page.getByTestId("welcome-composer")).toBeVisible()
  await page.getByTestId("mobile-nav-trigger").tap()
  await page.getByTestId(`mobile-channel-row-${sessionId}`).tap()
  await expect(page.getByRole("log")).toBeVisible()
}

test.use({ serviceWorkers: "block" })

test.describe("mobile — standalone chat", () => {
  test("@critical sends an attached image and reopens the saved preview", async ({ page }) => {
    const baseURL = webAnthropicBaseUrl()
    await prepareChat(page, baseURL)
    await sendImageAndReopen(page, baseURL, "mobile")
  })

  test("@critical home and reply drafts persist and clear independently", async ({ page }) => {
    await bootstrapStandaloneMobile(page)
    await checkDraftIsolation(page)
  })

  test("@critical an unpaired phone can read a group history and open pairing", async ({
    page,
  }) => {
    await bootstrapStandaloneMobile(page)
    const characterId = await seedCharacter(page, { name: "Release reviewer" })
    const teamId = await seedTeam(page, { name: "Release group", members: [{ characterId }] })
    const { sessionId } = await page.evaluate(
      (id) => window.__cogniaSeedConversation!({ teamId: id, turns: 1, title: "Release history" }),
      teamId
    )
    await page.goto(`/?session=${encodeURIComponent(sessionId)}`, { waitUntil: "domcontentloaded" })
    await expect(
      page.getByRole("log").getByText("Question number 0", { exact: true })
    ).toBeVisible()
    const strip = page.getByTestId("chat-runtime-strip")
    await expect(strip.getByText("No host paired", { exact: true })).toBeVisible()
    await expect(strip).toContainText("Pair with a host to send messages in a team chat.")
    await expect(page.getByTestId("welcome-composer")).toBeHidden()
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeDisabled()
    await strip.getByRole("button", { name: "Pair", exact: true }).click()
    await expect(page).toHaveURL(/\/pair\/?\?mode=add/)
  })

  test("@smoke @critical sending a message streams and restores the reply", async ({ page }) => {
    await bootstrapStandaloneMobile(page)
    await setCogniaSettings(page, { defaultProvider: "openai" })
    await page.route("https://api.anthropic.com/**", (route) => route.abort())
    const defaultProvider = async () =>
      (
        await readDexieRow<{ defaultProvider: string }>(page, {
          table: "settings",
          key: "singleton",
        })
      )?.defaultProvider

    await test.step("Keep an incomplete connection off the default route", async () => {
      await page.goto("/me/providers", { waitUntil: "domcontentloaded" })
      const provider = page.getByRole("combobox", { name: "Provider", exact: true })
      await expect(provider).toContainText("OpenAI")
      await provider.click()
      await page.getByRole("option", { name: /Anthropic/ }).click()
      const save = page.getByRole("button", { name: "Save & use on this device" })
      await expect(save).toBeDisabled()
      await page.getByLabel("Base URL", { exact: true }).fill(webAnthropicBaseUrl())
      await save.click()
      await expect(
        page.getByText(/This provider still needs an API key or a base URL/)
      ).toBeVisible()
      await expect.poll(defaultProvider).toBe("openai")
    })

    await test.step("Save the local connection and reopen the phone with it as default", async () => {
      await page.getByLabel("API key", { exact: true }).fill("test-e2e-key")
      await page.getByRole("button", { name: "Save & use on this device" }).click()
      await expect(page.getByRole("button", { name: "Saved", exact: true })).toBeVisible()
      await expect.poll(defaultProvider).toBe("anthropic")
      await page.reload({ waitUntil: "domcontentloaded" })
      await expect(page.getByRole("combobox", { name: "Provider", exact: true })).toContainText(
        "Anthropic"
      )
      await expect(page.getByLabel("Base URL", { exact: true })).toHaveValue(webAnthropicBaseUrl())
      await page.goto("/", { waitUntil: "domcontentloaded" })
    })

    const prompt = "ping from standalone chat e2e"
    const reply = /mock-anthropic-echo.*ping from standalone chat e2e/
    await sendFromHome(page, prompt)
    await expect(page.getByRole("log").getByText(reply)).toBeVisible({ timeout: 30_000 })
    await expectHomeDraft(page, false)

    const id = await reloadIntoConversation(page, "mock-anthropic-echo")
    await expectSavedTurns(page, id, [{ prompt, reply }])
  })

  test("@critical stops a live phone reply and reopens the next turn from the drawer", async ({
    page,
    anthropic,
  }) => {
    const prompt = "stop this phone turn"
    const tail = "unexpected final chunk"
    anthropic.setMessagesScenario({
      kind: "stream-text",
      chunks: ["Live reply ", ...Array<string>(30).fill("continued "), tail],
      delayMs: 250,
    })
    await sendFromHome(page, prompt)
    const log = page.getByRole("log")
    await expect(log.getByText(/Live reply/)).toBeVisible({ timeout: 30_000 })
    const stop = page.getByTestId("composer-stop")
    await stop.tap()
    await expect(stop).toHaveCount(0)
    await expect
      .poll(() =>
        streamingCalls(anthropic, prompt).map((call) => anthropic.requestInterrupted(call))
      )
      .toEqual([true])
    await expectTurnReleased(page)

    const id = await persistedSessionId(page, prompt)
    const next = "send after phone stop"
    const reply = /mock-anthropic-echo:resumed.*send after phone stop/
    anthropic.setMessagesScenario({ kind: "echo", suffix: "resumed" })
    await page.getByRole("textbox", { name: /message/i }).fill(next)
    await page.getByRole("button", { name: "Send", exact: true }).tap()
    await expect(log.getByText(reply)).toBeVisible({ timeout: 30_000 })
    await expectTurnReleased(page)
    expect(streamingCalls(anthropic, next)).toHaveLength(1)
    await expect(log).not.toContainText(tail)
    await reopenFromDrawer(page, id)
    for (const message of [prompt, next, reply]) {
      await expect(log.getByText(message, { exact: true })).toBeVisible()
    }
    await expect(log).not.toContainText(tail)
  })

  test("@critical resends a failed phone message by long press and restores the recovered branch", async ({
    page,
    anthropic,
  }) => {
    const prompt = "retry this phone message"
    const reply = /mock-anthropic-echo:recovered.*retry this phone message/
    anthropic.setMessagesScenario({ kind: "auth-error" })
    await sendFromHome(page, prompt)
    const diagnostic = page.getByTestId("diagnostic-card")
    await expect(diagnostic).toBeVisible({ timeout: 30_000 })
    await expectTurnReleased(page)
    expect(streamingCalls(anthropic, prompt)).toHaveLength(1)
    const id = await persistedSessionId(page, prompt)

    anthropic.setMessagesScenario({ kind: "echo", suffix: "recovered" })
    const log = page.getByRole("log")
    const message = log.getByText(prompt, { exact: true })
    await message.scrollIntoViewIfNeeded()
    const box = await message.boundingBox()
    if (!box) throw new Error("The failed message disappeared before the long press")
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    const resend = page.getByTestId("message-action-resend")
    await touchDragHold(page, point, point, () => expect(resend).toBeVisible(), { steps: 0 })
    await expect(resend).toHaveAccessibleName("Resend")
    await resend.tap()
    await expect(log.getByText(reply)).toBeVisible({ timeout: 30_000 })
    await expect(diagnostic).toHaveCount(0)
    await expectTurnReleased(page)
    expect(streamingCalls(anthropic, prompt)).toHaveLength(2)

    await reopenFromDrawer(page, id)
    await expect(message).toBeVisible()
    await expect(log.getByText(reply)).toBeVisible()
    await expect(diagnostic).toHaveCount(0)
  })
})
