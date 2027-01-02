import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  connectorsHttpRequest,
  connectorsKeyringGet,
  hasConnectorCommandInvoker,
  setConnectorCommandInvoker,
} from "@/lib/connectors/tauri/commands"
import { isConnectorRuntimeOwnedHere } from "@/lib/connectors/bootstrap/install-connector-runtime"
import { getRunningAdapter } from "@/lib/connectors/lifecycle"
import {
  createTelegramMockServer,
  makeTelegramUpdate,
} from "@/tests/e2e/connectors/telegram-mock-server"
import { telegramFixture } from "./e2e-telegram"

jest.mock("@/lib/connectors/bootstrap/install-connector-runtime", () => ({
  isConnectorRuntimeOwnedHere: jest.fn(() => true),
}))
jest.mock("@/lib/connectors/lifecycle", () => ({ getRunningAdapter: jest.fn() }))

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)
afterEach(() => {
  setConnectorCommandInvoker(null)
  jest.restoreAllMocks()
})

it("uses only the synthetic bot and same-origin Bot API route until the adapter stops", async () => {
  const request = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response('{"ok":true}'))
  await telegramFixture.start("auto")
  const { id } = telegramFixture
  expect(await getDb().adapterInstances.get(id)).toMatchObject({
    enabled: true,
    type: "telegram",
    transportMode: "longpoll",
    mediaModelPolicy: "local_extract_only",
    defaultMode: "auto",
  })
  const token = await connectorsKeyringGet(id, "botToken")
  const url = `https://api.telegram.org/bot${token}/getUpdates?offset=1`
  await expect(connectorsHttpRequest({ url, method: "GET" })).resolves.toMatchObject({
    status: 200,
    body: '{"ok":true}',
  })
  expect(request).toHaveBeenCalledWith(
    "/__e2e/telegram/getUpdates?offset=1",
    expect.objectContaining({ method: "GET" })
  )
  await expect(connectorsKeyringGet("another", "botToken")).rejects.toThrow("Blocked")
  await expect(
    connectorsHttpRequest({ url: url.replace("telegram.org", "example.test"), method: "GET" })
  ).rejects.toThrow("Blocked")
  await expect(
    connectorsHttpRequest({ url: url.replace(String(token), "another"), method: "GET" })
  ).rejects.toThrow("Blocked")
  expect(request).toHaveBeenCalledTimes(1)
  jest
    .mocked(getRunningAdapter)
    .mockReturnValueOnce({} as NonNullable<ReturnType<typeof getRunningAdapter>>)
  expect(await telegramFixture.stop()).toBe(false)
  expect(hasConnectorCommandInvoker()).toBe(true)
  expect(await telegramFixture.stop()).toBe(true)
  expect(hasConnectorCommandInvoker()).toBe(false)
  expect(await getDb().adapterInstances.get(id)).toBeUndefined()
})

it("rejects non-owner windows and preserves an existing adapter configuration", async () => {
  jest.mocked(isConnectorRuntimeOwnedHere).mockReturnValueOnce(false)
  await expect(telegramFixture.start("manual")).rejects.toThrow("runtime")
  expect(await getDb().adapterInstances.count()).toBe(0)
  await telegramFixture.start("manual")
  await expect(telegramFixture.start("auto")).rejects.toThrow("empty")
  expect(await getDb().adapterInstances.get(telegramFixture.id)).toMatchObject({
    defaultMode: "manual",
  })
  await telegramFixture.stop()
})

it("carries a real Telegram adapter poll and response through the mock transport", async () => {
  const { buildTelegramAdapter } = await import("@/lib/connectors/adapter-registry")
  const { buildAdapterContext } = await import("@/lib/connectors/adapter-context")
  const { getBus } = await import("@/lib/connectors/bus")
  const server = createTelegramMockServer()
  const request = globalThis.fetch
  await server.start(0)
  const prefix = "/__e2e/telegram/"
  jest.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (typeof url !== "string" || !url.startsWith(prefix))
      throw new Error("Unexpected fixture origin")
    return request(`http://127.0.0.1:${server.port}/botfixture/${url.slice(prefix.length)}`, init)
  })
  try {
    await telegramFixture.start("manual")
    const adapter = await buildTelegramAdapter(
      (await getDb().adapterInstances.get(telegramFixture.id))!
    )
    const controller = new AbortController()
    const context = buildAdapterContext({
      adapterId: adapter.id,
      bus: getBus(),
      signal: controller.signal,
    })
    const received: string[] = []
    context.emit = async (event) => {
      received.push(event.plainText)
      await adapter.send({
        conversationRef: event.conversationRef,
        segments: [{ type: "text", text: "local response" }],
        metadata: { idempotencyKey: "e2e-reply" },
      })
    }
    try {
      await adapter.start(context)
      server.pushUpdate(makeTelegramUpdate("local question", 555, 777))
      await expect(server.waitForSend(2500)).resolves.toMatchObject({
        chatId: "555",
        text: "local response",
      })
      expect(received).toEqual(["local question"])
    } finally {
      controller.abort()
      await adapter.stop()
    }
  } finally {
    await server.stop()
    await telegramFixture.stop()
  }
})
