import { once } from "node:events"
import { createConnection } from "node:net"
import { setTimeout as delay } from "node:timers/promises"
import { startExternalServiceFixture } from "../fixtures/external-service-site/server"
import { createMockAnthropicServer } from "../mocks/anthropic/server"
import { createMockLarkServer } from "../mocks/lark/server"
import { createMockVectorDbServer } from "../mocks/vector-db/server"

it.each([
  ["Anthropic", createMockAnthropicServer],
  ["Lark", createMockLarkServer],
  ["vector DB", createMockVectorDbServer],
] as const)("%s releases its port while a request body is unfinished", async (_, create) => {
  const server = create()
  await server.start()
  const port = server.port
  const socket = createConnection(port, "127.0.0.1")
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await once(socket, "connect")
    socket.write(
      "POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 8\r\nExpect: 100-continue\r\n\r\n"
    )
    const [ack] = await once(socket, "data")
    expect(ack.toString()).toContain("100 Continue")
    await Promise.race([
      server.stop(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Mock HTTP shutdown stalled")), 1_000)
      }),
    ])
    await server.stop()
    await server.start(port)
    expect(server.port).toBe(port)
  } finally {
    clearTimeout(timer)
    socket.destroy()
    await server.stop()
  }
})

it("releases the external site while a file upload is still in progress", async () => {
  const { server, origin, close } = await startExternalServiceFixture()
  const socket = createConnection(Number(new URL(origin).port), "127.0.0.1")
  try {
    await once(socket, "connect")
    socket.write(
      "POST /upload HTTP/1.1\r\nHost: localhost\r\nContent-Length: 8\r\nExpect: 100-continue\r\n\r\n"
    )
    const [ack] = await once(socket, "data")
    expect(ack.toString()).toContain("100 Continue")
    const closed = once(server, "close", { signal: AbortSignal.timeout(1_000) })
    await Promise.all([close(), closed])
    expect(server.listening).toBe(false)
  } finally {
    socket.destroy()
    if (server.listening) await close()
  }
})

it("a timed-out Lark waiter cannot consume the next message", async () => {
  const server = createMockLarkServer()
  await server.start()
  try {
    await expect(server.waitForSend(5)).rejects.toThrow("timed out")
    const pending = expect(server.waitForSend(1_000)).resolves.toMatchObject({ content: "sample" })
    const response = await fetch(server.baseUrl + "/open-apis/im/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msg_type: "text", content: "sample", receive_id: "fixture" }),
    })
    expect(response.ok).toBe(true)
    await pending
  } finally {
    await server.stop()
  }
})

it("separates a streamed conversation from its non-streaming judge request", async () => {
  const server = createMockAnthropicServer()
  await server.start()
  try {
    const verdict = JSON.stringify({ done: true, reason: "Reviewed" })
    server.setMessagesScenario({ kind: "canned", text: verdict, streamText: "Checklist ready" })
    const send = (stream: boolean) =>
      fetch(server.baseUrl + "/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stream,
          model: "local",
          messages: [{ role: "user", content: "go" }],
        }),
        signal: AbortSignal.timeout(5000),
      })
    const [chat, judge] = await Promise.all([send(true), send(false)])
    expect(await chat.text()).toContain("Checklist ready")
    expect(await judge.json()).toMatchObject({ content: [{ type: "text", text: verdict }] })
  } finally {
    await server.stop()
  }
})

it("holds only the requested verdict and observes the client closing the request", async () => {
  const server = createMockAnthropicServer()
  await server.start()
  const controller = new AbortController()
  try {
    server.setMessagesScenario({ kind: "canned", text: "ok", holdNonStreamContaining: "verdict" })
    const send = (content: string) =>
      fetch(server.baseUrl + "/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "local", messages: [{ role: "user", content }] }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      })
    const held = send("wait for verdict").then(
      (res) => res.text(),
      (error: Error) => error.name
    )
    const [request] = await server.waitForMessages(1)
    expect(await (await send("unrelated")).json()).toMatchObject({ content: [{ text: "ok" }] })
    controller.abort()
    expect(await held).toBe("AbortError")
    const deadline = Date.now() + 3000
    while (!server.requestInterrupted(request) && Date.now() < deadline) await delay(10)
    expect(server.requestInterrupted(request)).toBe(true)
    expect(server.requestInterrupted(server.messagesCalls[1])).toBe(false)
  } finally {
    controller.abort()
    await server.stop()
  }
})

it("counts client interruption of an unfinished stream separately from clean EOF", async () => {
  const server = createMockAnthropicServer()
  await server.start()
  try {
    const send = () =>
      fetch(server.baseUrl + "/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stream: true,
          model: "local",
          messages: [{ role: "user", content: "hello" }],
        }),
      })
    server.setMessagesScenario({ kind: "stream-text", chunks: ["done"] })
    expect(await (await send()).text()).toContain("message_stop")
    expect(server.requestInterrupted(server.messagesCalls[0])).toBe(false)
    server.setMessagesScenario({ kind: "stream-text", chunks: ["later"], delayMs: 10_000 })
    const response = await send()
    const reader = response.body!.getReader()
    expect((await reader.read()).done).toBe(false)
    await reader.cancel()
    const interrupted = server.messagesCalls[1]
    const deadline = Date.now() + 1_000
    while (!server.requestInterrupted(interrupted) && Date.now() < deadline) await delay(10)
    expect(server.requestInterrupted(interrupted)).toBe(true)
    expect(server.requestInterrupted(server.messagesCalls[0])).toBe(false)
    server.reset()
    expect(server.requestInterrupted(interrupted)).toBe(false)
  } finally {
    await server.stop()
  }
})

it("a shorter Anthropic wait cannot cancel an older wait with the same count", async () => {
  const server = createMockAnthropicServer()
  await server.start()
  try {
    const pending = expect(server.waitForMessages(1, 1_000)).resolves.toHaveLength(1)
    await expect(server.waitForMessages(1, 5)).rejects.toThrow("timed out")
    const response = await fetch(server.baseUrl + "/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "local", messages: [{ role: "user", content: "hello" }] }),
    })
    expect(response.ok).toBe(true)
    await pending
  } finally {
    await server.stop()
  }
})

it.each(["stop", "reset"] as const)("clears pending message waits on %s", async (operation) => {
  const lark = createMockLarkServer()
  const anthropic = createMockAnthropicServer()
  await lark.start()
  await anthropic.start()
  try {
    const waits = Promise.all([
      expect(lark.waitForSend(500)).rejects.toThrow(/cancelled/),
      expect(anthropic.waitForMessages(2, 500)).rejects.toThrow(/cancelled/),
    ])
    await Promise.all([lark[operation](), anthropic[operation](), waits])
  } finally {
    await Promise.all([lark.stop(), anthropic.stop()])
  }
})
