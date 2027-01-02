import { randomUUID } from "node:crypto"
import { expect, test } from "../fixtures"
import { readAnthropicRequests } from "../../helpers/anthropic-control"
import { tauriChatHost } from "../../helpers/tauri-chat"

test.describe("tauri: chat reply renders from the real sidecar", () => {
  test("@critical sending a message renders and persists the streamed reply", async ({ page }) => {
    const host = tauriChatHost(page)
    await host.openNewChat()
    const marker = `cognia-e2e:desktop:${randomUUID().replaceAll("-", "")}:turn-1`
    const prompt = `ping from e2e reply-renders ${marker}`
    await host.send(prompt)
    const reply = /mock-anthropic-echo.*ping from e2e reply-renders/i
    await host.waitForAssistantText(reply)
    await host.waitForIdle()
    expect((await readAnthropicRequests()).hits).toContainEqual(
      expect.objectContaining({ stream: true, markers: expect.arrayContaining([marker]) })
    )

    const session = await host.activeSessionId()
    await expect
      .poll(() =>
        page.evaluate(
          async (sessionId) =>
            (await window.__cogniaReadMessages!())
              .filter((row) => row.sessionId === sessionId && row.role === "assistant")
              .map((row) => row.text),
          session
        )
      )
      .toContainEqual(expect.stringMatching(reply))
    expect(await host.readLedger(session)).toMatchObject([
      {
        source: "direct-chat",
        kind: "agent-turn",
        status: "succeeded",
        events: expect.arrayContaining(["run.started", "run.completed"]),
      },
    ])
  })

  test("the run settles back to idle after the reply", async ({ page }) => {
    const host = tauriChatHost(page)
    await host.openNewChat()
    await host.send("settle check")
    await host.waitForAssistantText(/mock-anthropic-echo.*settle check/i)
    await host.waitForIdle()
    await expect(page.getByTestId("composer-stop")).toHaveCount(0)
    const composer = page.getByRole("textbox", { name: /message/i }).first()
    await composer.fill("second message after settle")
    await expect(composer).toHaveValue("second message after settle")
    expect(await host.readLedger()).toMatchObject([{ status: "succeeded" }])
  })
})
