import { randomUUID } from "node:crypto"
import { expect, test } from "../fixtures"
import { tauriChatHost } from "../../helpers/tauri-chat"
import {
  readAnthropicRequests,
  resetAnthropic,
  setAnthropicScenario,
} from "../../helpers/anthropic-control"

test.afterEach(async () => {
  await resetAnthropic()
})

test("@critical Stop cancels a streaming desktop turn and the following turn succeeds", async ({
  page,
}) => {
  const host = tauriChatHost(page)
  await host.openNewChat()
  await setAnthropicScenario({
    kind: "stream-text",
    chunks: Array.from({ length: 30 }, (_, i) => `chunk-${i} `),
    delayMs: 400,
  })
  const marker = `cognia-e2e:desktop:${randomUUID().replaceAll("-", "")}:turn-1`
  await host.send(`start a long stream then stop it ${marker}`)
  await host.waitForAssistantText(/chunk-0/)
  await page.getByTestId("composer-stop").first().click()
  await host.waitForIdle()
  const sessionId = await host.activeSessionId()
  expect(await host.readLedger(sessionId)).toMatchObject([
    { status: "cancelled", events: expect.arrayContaining(["run.cancelled"]) },
  ])
  await expect(page.getByTestId("composer-stop")).toHaveCount(0)
  await expect
    .poll(async () => (await readAnthropicRequests()).hits, {
      timeout: 10_000,
      message: "Stop must close the desktop model stream before its last chunk",
    })
    .toContainEqual(
      expect.objectContaining({
        stream: true,
        markers: expect.arrayContaining([marker]),
        interrupted: true,
      })
    )

  await setAnthropicScenario({ kind: "echo", suffix: "after-stop" })
  await host.send("resume after interrupt")
  await host.waitForAssistantText(/mock-anthropic-echo:after-stop.*resume after interrupt/i)
  await host.waitForIdle()
  expect(await host.activeSessionId()).toBe(sessionId)
  await expect
    .poll(() => host.readLedger(sessionId))
    .toMatchObject([{ status: "cancelled" }, { status: "succeeded" }])
  await expect(page.getByText(/chunk-29/)).toHaveCount(0)
})
