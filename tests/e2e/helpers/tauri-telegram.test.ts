import type { Page } from "@playwright/test"
import {
  createTelegramMockServer,
  makeTelegramUpdate,
  type TelegramMockServer,
} from "../connectors/telegram-mock-server"
import { withTelegramAdapter } from "./tauri-telegram"

jest.mock("./db-reset", () => ({ waitForTestGlobals: jest.fn() }))
jest.mock("@playwright/test", () => ({
  expect: {
    poll: (read: () => Promise<unknown>, { timeout = 0 } = {}) => ({
      toBe: async (value: unknown) => {
        for (let elapsed = 0; elapsed <= timeout; elapsed += 1000) {
          if ((await read()) === value) return
        }
        throw new Error(`No connector owner within ${timeout} ms`)
      },
    }),
  },
}))

it("waits for the first 30-second reclaim after a Busy response", async () => {
  let polls = 0
  const page = {
    url: () => "http://tauri.localhost/",
    evaluate: jest
      .fn()
      .mockResolvedValueOnce("local-host")
      .mockImplementation(async () => polls++ >= 31),
    route: jest.fn(),
    unroute: jest.fn(),
  } as unknown as Page
  const exercise = jest.fn(async () => {})
  await withTelegramAdapter(page, "manual", exercise)
  expect(exercise).toHaveBeenCalledTimes(1)
  expect(page.route).toHaveBeenCalledTimes(1)
})

it("rejects a paired host without waiting for a local reclaim or starting an adapter", async () => {
  const page = {
    url: () => "http://tauri.localhost/",
    evaluate: jest.fn().mockResolvedValueOnce("paired-host"),
    route: jest.fn(),
  } as unknown as Page
  await expect(withTelegramAdapter(page, "auto", jest.fn())).rejects.toThrow("local desktop")
  expect(page.evaluate).toHaveBeenCalledTimes(1)
  expect(page.route).not.toHaveBeenCalled()
})

it("closes the Telegram listener even if the page disappears during unroute", async () => {
  const page = {
    url: () => "http://tauri.localhost/",
    evaluate: jest.fn().mockResolvedValueOnce("local-host").mockResolvedValue(true),
    route: jest.fn(),
    unroute: jest.fn(async () => {
      throw new Error("WebView closed")
    }),
  } as unknown as Page
  let server: TelegramMockServer | undefined
  try {
    await expect(
      withTelegramAdapter(page, "manual", async (active) => {
        server = active
        jest.spyOn(active, "stop")
      })
    ).rejects.toThrow("WebView closed")
    expect(server?.stop).toHaveBeenCalledTimes(1)
  } finally {
    await server?.stop()
    jest.restoreAllMocks()
  }
})

it("keeps long-poll updates replayable until each listener receives a higher offset", async () => {
  const a = createTelegramMockServer()
  const b = createTelegramMockServer()
  await a.start(0)
  try {
    await b.start(0)
    expect(a.port).toBeGreaterThan(0)
    expect(b.port).not.toBe(a.port)
    const url = `http://127.0.0.1:${a.port}/botlocal/getUpdates`
    const poll = fetch(`${url}?offset=0&timeout=1`)
    expect(a.pushUpdate(makeTelegramUpdate("first"))).toBe(1)
    const { result } = await (await poll).json()
    expect(result).toMatchObject([{ update_id: 1, message: { text: "first" } }])
    const updates = async (offset: number) => {
      const response = await fetch(`${url}?offset=${offset}`)
      return (await response.json()).result
    }
    expect(await updates(0)).toEqual(result)
    expect(a.confirmedOffset).toBe(0)
    expect(a.pushUpdate(makeTelegramUpdate("second"))).toBe(2)
    expect(await updates(2)).toMatchObject([{ update_id: 2, message: { text: "second" } }])
    expect(await updates(0)).toMatchObject([{ update_id: 2 }])
    expect(a.confirmedOffset).toBe(2)
    expect(await updates(3)).toEqual([])
    expect(a.confirmedOffset).toBe(3)
    a.pushUpdate({ ...makeTelegramUpdate("late duplicate"), update_id: 2 })
    expect(await updates(0)).toEqual([])
    expect(b.confirmedOffset).toBe(0)
  } finally {
    await Promise.all([a.stop(), b.stop()])
  }
})

it("removes expired waiters and records JSON payloads from the adapter", async () => {
  const mock = createTelegramMockServer()
  await mock.start(0)
  try {
    await expect(mock.waitForSend(5)).rejects.toThrow("timed out")
    const sent = mock.waitForSend(1500)
    const request = fetch(`http://127.0.0.1:${mock.port}/botlocal/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: "555", text: "the actual reply" }),
    })
    const [response, message] = await Promise.all([request, sent])
    expect(response.status).toBe(200)
    const { result } = await response.json()
    expect(result.message_id).toEqual(expect.any(Number))
    expect(message).toMatchObject({
      chatId: "555",
      text: "the actual reply",
      messageId: result.message_id,
    })
    const edit = await fetch(`http://127.0.0.1:${mock.port}/botlocal/editMessageText`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: "555", message_id: result.message_id, text: "edited" }),
    })
    expect((await edit.json()).result.message_id).toBe(result.message_id)
    expect(mock.sentMessages[1]).toMatchObject({ text: "edited", messageId: result.message_id })
  } finally {
    await mock.stop()
  }
})
