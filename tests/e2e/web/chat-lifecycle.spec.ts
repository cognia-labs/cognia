/**
 * Browser-runnable coverage for the main chat lifecycle branches that were
 * previously Tauri-only. Every test owns a private Anthropic mock instance so
 * slow/error scenarios remain hermetic under Playwright's fully-parallel mode.
 */

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { createMockAnthropicServer, type MockAnthropicServer } from "../mocks/anthropic/server"
import { bootstrapStandaloneWebChat, setCogniaSettings } from "../helpers/db-reset"
import {
  expectSavedTurns,
  expectTurnReleased,
  reloadIntoConversation,
} from "../helpers/reopen-conversation"

let anthropic: MockAnthropicServer

/**
 * Every "New conversation" door lands on the welcome surface, whose live composer
 * creates the conversation on its first send — there is no picker step in
 * between (the character door moved into the welcome composer's toolbar).
 */
async function openNewChat(page: Page) {
  await page.getByRole("button", { name: "New conversation", exact: true }).first().click()
  await expect(
    page.getByTestId("welcome-composer").getByRole("textbox", { name: /message/i })
  ).toBeVisible({ timeout: 30_000 })
  // Not scoped to the welcome surface: after the first send the conversation
  // view replaces it and the docked composer takes over the same role.
  return page.getByRole("textbox", { name: /message/i }).first()
}

test.describe("web — main chat lifecycle", () => {
  test.beforeEach(async ({ page }, testInfo) => {
    // The @critical turns read their outcome from the perf HUD, which a
    // production build shows only on request. It covers the corner the
    // dictation toast uses, so that test goes without it.
    if (testInfo.title.includes("@critical")) {
      await page.addInitScript(() => window.localStorage.setItem("cogniaPerfHud", "1"))
    }
    anthropic = createMockAnthropicServer()
    await anthropic.start()
    await bootstrapStandaloneWebChat(page, anthropic.baseUrl)
  })

  test.afterEach(async () => {
    await anthropic.stop()
  })

  test("dictation previews revisions, formats just the spoken text and restores it on demand", async ({
    page,
  }) => {
    const transcript = "先确认日期再通知同事"
    const formatted = "先确认日期。\n再通知同事。"
    anthropic.setMessagesScenario({ kind: "canned", text: JSON.stringify({ text: formatted }) })
    await setCogniaSettings(page, {
      dictation: { source: "browser", autoFormat: true, style: "paragraphs" },
      composerAssistance: {
        model: { enabled: true, providerOverride: "anthropic", model: "claude-haiku-4-5-20251001" },
      },
    })
    await page.evaluate(() => {
      class Recognizer extends EventTarget {
        start() {
          this.dispatchEvent(new Event("start"))
          this.emit("先确认日", false)
        }
        emit(transcript: string, isFinal: boolean) {
          const result = Object.assign([{ transcript }], { isFinal })
          this.dispatchEvent(
            Object.assign(new Event("result"), { resultIndex: 0, results: [result] })
          )
        }
        stop() {
          this.emit("先确认日期再通知同事", true)
          this.dispatchEvent(new Event("end"))
        }
        abort() {
          this.dispatchEvent(new Event("end"))
        }
      }
      Object.defineProperty(window, "SpeechRecognition", { value: Recognizer, configurable: true })
    })
    const composer = await openNewChat(page)
    await composer.fill("备注：")
    await page.getByRole("button", { name: "More controls", exact: true }).first().click()
    await page.getByRole("button", { name: "Start voice input", exact: true }).click()
    await expect(page.getByText("先确认日", { exact: true })).toBeVisible()
    await expect(composer).toHaveValue("备注：")
    // The welcome page asks for its opening prompts on its own; only calls
    // about the spoken words belong to dictation.
    const dictationCalls = () =>
      anthropic.messagesCalls.filter((call) => JSON.stringify(call.messages).includes("先确认日"))
    expect(dictationCalls()).toHaveLength(0)
    await page.getByRole("button", { name: "Stop recording", exact: true }).click()
    await expect(composer).toHaveValue("备注：" + formatted, { timeout: 20_000 })
    expect(dictationCalls()).toHaveLength(1)
    // The draft around the dictation never leaves the page, in any call.
    expect(JSON.stringify(anthropic.messagesCalls)).not.toContain("备注")
    // Closing More unmounts its controls. The toast must still restore this
    // welcome draft while the original textarea is mounted and unchanged.
    await page.getByRole("button", { name: "More controls", exact: true }).first().click()
    await expect(page.getByRole("button", { name: "Voice settings", exact: true })).toHaveCount(0)
    await page.getByRole("button", { name: "Restore transcript", exact: true }).click()
    await expect(composer).toHaveValue("备注：" + transcript)
    await page.getByRole("button", { name: "More controls", exact: true }).first().click()
    await page.getByRole("button", { name: "Voice settings", exact: true }).click()
    await expect(page.getByRole("switch", { name: "Format after dictation" })).toBeChecked()
    await expect(page.getByRole("combobox", { name: "Recognition engine" })).toHaveText(
      "Browser · Live"
    )
    await expect(page.getByRole("combobox", { name: "Formatting style" })).toHaveText("Paragraphs")
  })

  test("@critical @quick accumulates two durable turns in one conversation", async ({ page }) => {
    const composer = await openNewChat(page)

    await composer.fill("first browser lifecycle turn")
    await composer.press("Enter")
    await expect(
      page.getByText(/mock-anthropic-echo.*first browser lifecycle turn/i).first()
    ).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole("button", { name: "Send", exact: true }).first()).toBeVisible({
      timeout: 30_000,
    })

    await composer.fill("second browser lifecycle turn")
    await composer.press("Enter")
    await expect(
      page.getByText(/mock-anthropic-echo.*second browser lifecycle turn/i).first()
    ).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole("button", { name: "Send", exact: true }).first()).toBeVisible({
      timeout: 30_000,
    })
    // The HUD row survives between turns; visibility alone only proves the
    // first turn completed. Observe both sealed turns before testing reload.
    await expect(
      page.getByTestId("perf-hud-row-chat:turn:completed").getByRole("cell").nth(1)
    ).toHaveText("2", { timeout: 10_000 })
    const prompts = ["first browser lifecycle turn", "second browser lifecycle turn"]
    const requests = anthropic.messagesCalls.filter(
      (call) =>
        call.stream && JSON.stringify(call.messages.at(-1)?.content ?? "").includes(prompts[1])
    )
    expect(requests).toHaveLength(1)
    const history = requests[0].messages.slice(0, -1)
    for (const role of ["user", "assistant"]) {
      expect(
        history.some((row) => row.role === role && JSON.stringify(row.content).includes(prompts[0]))
      ).toBe(true)
    }

    const id = await reloadIntoConversation(page, prompts[0])
    await expectSavedTurns(
      page,
      id,
      prompts.map((prompt) => ({
        prompt,
        reply: new RegExp(`mock-anthropic-echo.*${prompt}`, "i"),
      }))
    )
  })

  test("@critical surfaces a permanent provider failure and accepts the next turn", async ({
    page,
  }) => {
    anthropic.setMessagesScenario({ kind: "auth-error" })
    const composer = await openNewChat(page)

    const prompt = "fail this browser lifecycle turn"
    await composer.fill(prompt)
    await composer.press("Enter")

    // The chat pane renders a failed turn as a `DiagnosticCard`; `inline-error`
    // is only on the deprecated string-shaped shim no chat producer emits now.
    await expect(page.getByTestId("diagnostic-card")).toBeVisible({ timeout: 30_000 })
    await expect(composer).toBeEditable({ timeout: 30_000 })
    await expect(page.getByTestId("perf-hud-row-chat:turn:failed")).toBeVisible({
      timeout: 10_000,
    })

    await expectTurnReleased(page)
    expect(
      anthropic.messagesCalls.some(
        (call) =>
          call.stream && JSON.stringify(call.messages.at(-1)?.content ?? "").includes(prompt)
      )
    ).toBe(true)
    anthropic.setMessagesScenario({ kind: "echo", suffix: "recovered" })
    await composer.fill("recover after browser failure")
    await composer.press("Enter")
    await expect(
      page.getByText(/mock-anthropic-echo:recovered.*recover after browser failure/i).first()
    ).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId("diagnostic-card")).toHaveCount(0)
  })

  test("@critical a stop pressed before the reply starts ends the turn", async ({ page }) => {
    anthropic.setMessagesScenario({
      kind: "stream-text",
      chunks: Array.from({ length: 5 }, (_, index) => `late-${index} `),
      delayMs: 1_500,
    })
    const composer = await openNewChat(page)
    // See the interruption below: the HUD would take the click.
    await page.addStyleTag({ content: '[data-testid="perf-hud"] { pointer-events: none; }' })

    await composer.fill("stop this turn at once")
    await composer.press("Enter")
    // The button is there from the first moment, while the turn is still being
    // prepared and no request has left.
    await page.getByTestId("composer-stop").first().click()
    await expect(page.getByTestId("perf-hud-row-chat:turn:cancelled")).toBeVisible({
      timeout: 10_000,
    })

    await expectTurnReleased(page)
    anthropic.setMessagesScenario({ kind: "echo", suffix: "after-stop" })
    await composer.fill("send after an early stop")
    await composer.press("Enter")
    await expect(
      page.getByText(/mock-anthropic-echo:after-stop.*send after an early stop/i).first()
    ).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText(/late-\d/)).toHaveCount(0)
  })

  test("@critical interrupts a live stream and completes a subsequent turn", async ({ page }) => {
    anthropic.setMessagesScenario({
      kind: "stream-text",
      chunks: Array.from({ length: 30 }, (_, index) => `slow-${index} `),
      delayMs: 200,
    })
    const composer = await openNewChat(page)

    const prompt = "interrupt this browser lifecycle turn"
    await composer.fill(prompt)
    await composer.press("Enter")

    await expect(page.getByRole("log").getByText(/slow-0/)).toBeVisible({ timeout: 30_000 })
    const stop = page.getByTestId("composer-stop").first()
    await expect(stop).toBeVisible({ timeout: 30_000 })
    // The dev-mode perf HUD this spec reads turn outcomes from is pinned
    // bottom-right and, at this viewport, sits over the Stop button. Let
    // pointer events pass through it so the click lands on the button a user
    // would press; the HUD keeps rendering, so its rows stay assertable.
    await page.addStyleTag({ content: '[data-testid="perf-hud"] { pointer-events: none; }' })
    await stop.click()
    await expect(composer).toBeEditable({ timeout: 30_000 })
    await expect(page.getByTestId("perf-hud-row-chat:turn:cancelled")).toBeVisible({
      timeout: 10_000,
    })

    await expectTurnReleased(page)
    anthropic.setMessagesScenario({ kind: "echo", suffix: "after-stop" })
    await composer.fill("send after browser interruption")
    await composer.press("Enter")
    await expect(
      page.getByText(/mock-anthropic-echo:after-stop.*send after browser interruption/i).first()
    ).toBeVisible({ timeout: 30_000 })
    await expect
      .poll(() =>
        anthropic.messagesCalls
          .filter(
            (call) =>
              call.stream && JSON.stringify(call.messages.at(-1)?.content ?? "").includes(prompt)
          )
          .map((call) => anthropic.requestInterrupted(call))
      )
      .toEqual([true])
    await expect(page.getByRole("log").getByText(/slow-29/)).toHaveCount(0)
  })
})
