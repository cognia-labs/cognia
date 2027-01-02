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

test("@critical a desktop authentication failure shows a diagnostic and allows a new turn", async ({
  page,
}) => {
  const host = tauriChatHost(page)
  await host.openNewChat()
  await setAnthropicScenario({ kind: "auth-error" })
  const marker = `cognia-e2e:desktop:${randomUUID().replaceAll("-", "")}:turn-1`
  await host.send(`trigger an upstream failure ${marker}`)
  await expect(page.getByTestId("diagnostic-card")).toBeVisible({ timeout: 60_000 })
  await host.waitForIdle()
  const { hits } = await readAnthropicRequests()
  expect(hits.some((hit) => hit.stream && hit.markers.includes(marker))).toBe(true)
  const sessionId = await host.activeSessionId()
  expect(await host.readLedger(sessionId)).toMatchObject([
    { status: "failed", events: expect.arrayContaining(["run.failed"]) },
  ])

  await setAnthropicScenario({ kind: "echo", suffix: "after-error" })
  await host.send("recovered after the error")
  await host.waitForAssistantText(/mock-anthropic-echo:after-error.*recovered after the error/i)
  await host.waitForIdle()
  await expect(page.getByTestId("diagnostic-card")).toHaveCount(0)
  expect(await host.activeSessionId()).toBe(sessionId)
  await expect
    .poll(() => host.readLedger(sessionId))
    .toMatchObject([{ status: "failed" }, { status: "succeeded" }])
})
