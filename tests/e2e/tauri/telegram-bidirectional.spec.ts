import { expect, test } from "./fixtures"
import { makeTelegramUpdate, type SentMessage } from "../connectors/telegram-mock-server"
import { tauriChatHost } from "../helpers/tauri-chat"
import { withTelegramAdapter } from "../helpers/tauri-telegram"

test("@critical desktop Telegram auto mode delivers the model reply to the originating chat", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await tauriChatHost(page).openNewChat()
  const message = "telegram auto reply check"
  let sends: SentMessage[] = []
  const receipts = () =>
    new Set(
      sends
        .filter((sent) => /mock-anthropic-echo/i.test(sent.text) && sent.text.includes(message))
        .map((sent) => `${sent.chatId}:${sent.messageId}`)
    )
  let delivered: string[] = []
  await withTelegramAdapter(page, "auto", async (server) => {
    sends = server.sentMessages
    const updateId = server.pushUpdate(makeTelegramUpdate(message, 555, 777))
    await expect
      .poll(() => [...receipts()], {
        timeout: 60_000,
        message: "The Telegram API must receive the reply to the inbound message",
      })
      .toEqual([expect.stringMatching(/^555:\d+$/)])
    delivered = [...receipts()]
    await expect.poll(() => server.confirmedOffset).toBe(updateId + 1)
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const { jobs } = await window.__cogniaE2EOutbound!.read()
          const { id } = await window.__cogniaE2ETelegram!()
          return jobs
            .filter((job) => job.adapterId === id && job.aiReply?.adapterId === id)
            .map((job) => ({
              source: job.source,
              status: job.status,
              receipt: job.platformMessageId,
            }))
        })
      )
      .toEqual([{ source: "ai-run", status: "sent", receipt: delivered[0] }])
  })
  expect([...receipts()]).toEqual(delivered)
})
