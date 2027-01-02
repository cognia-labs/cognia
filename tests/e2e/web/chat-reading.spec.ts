/**
 * E2E: what a reader gets from a finished conversation.
 *
 * The parts each have unit tests. Here they run together in a real browser with
 * the shipped display preset, because that is where they failed: a formula
 * rewrite reached the clipboard, a fold closed over the result it was meant to
 * introduce, a list that re-rendered moved a search back to its first hit, and
 * a delete took versions nobody saw.
 */

import { readFile } from "node:fs/promises"

import type { StagedMessage } from "@/lib/dev/demo-stage-seed"
import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { ensureAppMounted, waitForTestGlobals } from "../helpers/db-reset"

const text = (value: string) => ({ type: "text", text: value })

async function observeCodeCopy(page: Page, browserName: string) {
  if (process.env.RUNNER_ENVIRONMENT === "github-hosted" && browserName === "chromium") {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: new URL(page.url()).origin,
    })
    return () => page.evaluate(() => navigator.clipboard.readText())
  }
  // Only Chromium supports both permissions. Keep local writes inside the page.
  const copies = await page.evaluateHandle(() => {
    const writes: string[] = []
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          writes.push(text)
        },
      },
    })
    return writes
  })
  return () => copies.evaluate((writes) => writes.at(-1))
}

/** Store the conversation, then open it as a reload does. */
async function open(page: Page, title: string, messages: StagedMessage[]) {
  const sessionId = await page.evaluate(
    async ({ title, messages }) => {
      const seeded = await window.__cogniaSeedStagedConversation!({
        title,
        stages: messages.map((message) => ({ kind: "append", message })),
      })
      for (let stage = 0; stage < seeded.stageCount; stage++) {
        await window.__cogniaAdvanceStage!(seeded.sessionId)
      }
      return seeded.sessionId
    },
    { title, messages }
  )
  await page.goto(`/?session=${sessionId}`)
  await waitForTestGlobals(page, 30_000)
  const row = (id: string) => page.locator(`[role="log"] [data-msg-id="${id}"]`)
  await expect(row(messages.at(-1)!.id)).toBeVisible({ timeout: 30_000 })
  return { sessionId, row }
}

const storedTexts = (page: Page, sessionId: string) =>
  page.evaluate(
    async (id) =>
      (await window.__cogniaReadMessages!())
        .filter((row) => row.sessionId === id)
        .map((row) => row.text),
    sessionId
  )

test.describe("reading a conversation", () => {
  test.beforeEach(async ({ page }) => {
    await ensureAppMounted(page, { onboarding: "completed" })
  })

  test("@critical code leaves the chat as it was written", async ({ page, browserName }) => {
    const code = [
      "const check = /\\(hi\\)/",
      "const price = `$${total}$`",
      "const range = '\\[0, 1\\]'",
    ]
    const { row } = await open(page, "Code", [
      { id: "q", role: "user", parts: [text("Show me the check.")] },
      {
        id: "a",
        role: "assistant",
        parts: [text(["Where \\(x^2\\) holds:", "```js", ...code, "```"].join("\n"))],
      },
    ])
    const reply = row("a")
    await expect(reply.locator(".katex").first()).toBeVisible()
    await expect(reply.locator("pre")).toHaveText(code.join("\n"))

    const readCopy = await observeCodeCopy(page, browserName)
    await reply.locator("pre").hover()
    await reply.getByRole("button", { name: "Copy code", exact: true }).click()
    await expect.poll(readCopy).toBe(code.join("\n"))

    const download = page.waitForEvent("download")
    await reply.getByRole("button", { name: "Download code", exact: true }).click()
    expect(await readFile(await (await download).path(), "utf8")).toBe(code.join("\n"))
  })

  test("links inside a message go to that message", async ({ page }) => {
    const notes = ["### Setup", "One claim[^1].", "### Setup", "[Back](#setup)", "[^1]: A source."]
    const { row } = await open(page, "Anchors", [
      { id: "q1", role: "user", parts: [text("First")] },
      { id: "a1", role: "assistant", parts: [text(notes.join("\n\n"))] },
      { id: "q2", role: "user", parts: [text("Second")] },
      { id: "a2", role: "assistant", parts: [text(notes.join("\n\n"))] },
    ])
    const ids = await page
      .locator('[role="log"] [id]')
      .evaluateAll((found) => found.map((element) => element.id))
    expect(new Set(ids).size).toBe(ids.length)

    const url = page.url()
    for (const id of ["a1", "a2"]) {
      await row(id).getByRole("link", { name: "1", exact: true }).click()
      await expect(row(id).getByRole("listitem").filter({ hasText: "A source." })).toBeFocused()
      await row(id).getByRole("link", { name: "Back", exact: true }).click()
      await expect(row(id).getByRole("heading", { name: "Setup" }).first()).toBeFocused()
    }
    expect(page.url()).toBe(url)
  })

  test("what a turn made stays on screen when its steps fold", async ({ page }) => {
    const { row } = await open(page, "Results", [
      { id: "q", role: "user", parts: [text("Plan the release.")] },
      {
        id: "a",
        role: "assistant",
        parts: [
          {
            type: "tool-Bash",
            toolCallId: "step",
            state: "output-available",
            input: { command: "git status" },
            output: "clean",
          },
          {
            type: "tool-ExitPlanMode",
            toolCallId: "plan",
            state: "output-available",
            input: { plan: "# Freeze, then tag\n\n1. Freeze the branch\n2. Tag the build" },
            output: "approved",
          },
          text("The release is planned."),
        ],
        metadata: { run: { durationMs: 42_000 } },
      },
    ])
    const reply = row("a")
    await expect(reply.getByRole("button", { name: "Freeze, then tag" })).toBeVisible()
    await expect(reply.getByText("git status")).toBeHidden()
  })

  test("a search stays on its hit while a reply streams", async ({ page }) => {
    const messages: StagedMessage[] = Array.from({ length: 24 }, (_, turn) => [
      { id: `q${turn}`, role: "user" as const, parts: [text(`Needle question ${turn}`)] },
      { id: `a${turn}`, role: "assistant" as const, parts: [text("Filler line.\n\n".repeat(12))] },
    ]).flat()
    const { sessionId, row } = await open(page, "Search", messages)
    await page.keyboard.press("ControlOrMeta+f")
    const input = page.getByTestId("message-search-bar").getByRole("textbox")
    await input.fill("needle")
    const count = page.getByTestId("message-search-count")
    await expect(count).toHaveText("1/24")
    await waitForTestGlobals(page, 30_000)
    const reply = page.evaluate(
      (id) => window.__cogniaStreamReply!({ sessionId: id, chars: 1_600, tokensPerSecond: 80 }),
      sessionId
    )
    // The question that starts the turn takes the reader to the foot; the
    // search brings them back up while the answer is being written.
    await expect(page.locator('[role="log"] [data-msg-id^="stream-reply-"]')).toBeVisible()
    await input.press("Enter")
    await input.press("Enter")
    await expect(count).toHaveText("3/24")
    await expect(row("q2")).toBeInViewport()
    await reply
    await expect(count).toHaveText("3/24")
    await expect(row("q2")).toBeInViewport()
  })

  test("@critical deleting from a message leaves the other version of the question", async ({
    page,
  }) => {
    const version = (branchIndex: number) => ({ branchGroupId: "g", branchIndex })
    const reply = (id: string, branchOwnerId: string): StagedMessage => ({
      id,
      role: "assistant",
      parts: [text(`Answer to ${branchOwnerId}`)],
      metadata: { branchOwnerId },
    })
    const { row, sessionId } = await open(page, "Versions", [
      { id: "u1", role: "user", parts: [text("First wording")], metadata: version(0) },
      reply("a1", "u1"),
      { id: "u2", role: "user", parts: [text("Second wording")], metadata: version(1) },
      reply("a2", "u2"),
    ])
    await expect(row("a1")).toHaveCount(0)
    await row("u2").hover()
    await row("u2").getByRole("button", { name: "Previous response" }).click()
    await expect(row("a1")).toBeVisible()
    await expect(row("a2")).toHaveCount(0)

    await row("a1").hover()
    await row("a1").getByRole("button", { name: "More message actions" }).click()
    await page.getByRole("menuitem", { name: "Delete from here" }).click()
    const dialog = page.getByRole("alertdialog")
    await expect(dialog).toContainText("This message will be permanently deleted.")
    await dialog.getByRole("button", { name: "Delete permanently" }).click()
    await expect(row("a1")).toHaveCount(0)
    await expect
      .poll(async () => (await storedTexts(page, sessionId)).toSorted())
      .toEqual(["Answer to u2", "First wording", "Second wording"])
  })
})
