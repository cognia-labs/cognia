const connectorsWsOpen = jest.fn()
const connectorsWsSend = jest.fn()
const connectorsWsClose = jest.fn()
jest.mock("@/lib/connectors/tauri/commands", () => ({
  connectorsWsOpen: (...args: unknown[]) => connectorsWsOpen(...args),
  connectorsWsSend: (...args: unknown[]) => connectorsWsSend(...args),
  connectorsWsClose: (...args: unknown[]) => connectorsWsClose(...args),
}))

type Handler = (event: { payload: unknown }) => void
const listeners = new Map<string, Handler>()
const unlisten = jest.fn()
jest.mock("@/lib/connectors/events", () => ({
  connectorListen: jest.fn(async (topic: string, handler: Handler) => {
    listeners.set(topic, handler)
    return () => {
      listeners.delete(topic)
      unlisten(topic)
    }
  }),
}))

const mockIsTauri = jest.fn(() => true)
jest.mock("@/lib/tauri", () => ({ isTauri: () => mockIsTauri() }))

import { connectorListen } from "@/lib/connectors/events"
import {
  PlatformSdkWebSocket,
  PlatformWebSocketHeadersUnsupportedError,
  createPlatformWebSocket,
  withSubprotocolHeader,
} from "./platform-websocket"

const HANDLE_ID = "00000000-0000-4000-8000-000000000001"
const randomUUID = jest.spyOn(globalThis.crypto, "randomUUID")

function emit(topic: string, payload: unknown): void {
  const handler = listeners.get(topic)
  if (!handler) throw new Error(`no listener for ${topic}`)
  handler({ payload })
}

beforeEach(() => {
  randomUUID.mockReturnValue(HANDLE_ID)
  connectorsWsOpen.mockReset().mockResolvedValue(HANDLE_ID)
  connectorsWsSend.mockReset().mockResolvedValue(undefined)
  connectorsWsClose.mockReset().mockResolvedValue(undefined)
  unlisten.mockReset()
  listeners.clear()
  mockIsTauri.mockReset().mockReturnValue(true)
})

describe("createPlatformWebSocket on Tauri", () => {
  it("dials through the native proxy-aware transport and forwards handshake headers", async () => {
    const socket = await createPlatformWebSocket("wss://agent.example.com/acp", {
      headers: { Authorization: "Bearer t" },
    })

    expect(connectorsWsOpen).toHaveBeenCalledWith(
      "wss://agent.example.com/acp",
      { Authorization: "Bearer t" },
      HANDLE_ID
    )
    expect(socket.kind).toBe("native")
    expect(socket.id).toBe(HANDLE_ID)
  })

  it("carries subprotocols as the handshake header the native path can send", async () => {
    // The renderer has no way to name a subprotocol on the native command, but
    // on the wire a subprotocol IS a header, so it goes across as one.
    await createPlatformWebSocket("wss://collab.example.com/stream", {
      headers: { Authorization: "Bearer t" },
      protocols: ["cognia.chat.v1", "st_ticket"],
    })

    expect(connectorsWsOpen).toHaveBeenCalledWith(
      "wss://collab.example.com/stream",
      { Authorization: "Bearer t", "Sec-WebSocket-Protocol": "cognia.chat.v1, st_ticket" },
      HANDLE_ID
    )
  })

  it("surfaces text, binary and error frames on their own callbacks", async () => {
    const onMessage = jest.fn()
    const onBinary = jest.fn()
    const onError = jest.fn()
    await createPlatformWebSocket("wss://agent.example.com/acp", { onMessage, onBinary, onError })

    emit(`connectors://ws/${HANDLE_ID}/message`, '{"jsonrpc":"2.0"}')
    emit(`connectors://ws/${HANDLE_ID}/binary`, Buffer.from([1, 2, 3]).toString("base64"))
    emit(`connectors://ws/${HANDLE_ID}/error`, "read error")

    expect(onMessage).toHaveBeenCalledWith('{"jsonrpc":"2.0"}')
    expect(onBinary).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]))
    expect(onError).toHaveBeenCalledWith("read error")
  })

  it("reports a close frame's code and reason, then detaches every listener", async () => {
    const onClose = jest.fn()
    await createPlatformWebSocket("wss://agent.example.com/acp", { onClose })

    emit(`connectors://ws/${HANDLE_ID}/close`, { code: 1006, reason: "abnormal" })

    expect(onClose).toHaveBeenCalledWith({ code: 1006, reason: "abnormal" })
    // A webview reload that leaks listeners is what makes duplicate inbound
    // events pile up, so teardown is part of the contract.
    expect(unlisten).toHaveBeenCalledTimes(4)
    expect(listeners.size).toBe(0)
  })

  it("normalizes a peer that vanished without a close frame to nulls", async () => {
    const onClose = jest.fn()
    await createPlatformWebSocket("wss://agent.example.com/acp", { onClose })

    emit(`connectors://ws/${HANDLE_ID}/close`, { code: null, reason: null })

    expect(onClose).toHaveBeenCalledWith({ code: null, reason: null })
  })

  it("tolerates a legacy close payload with no body at all", async () => {
    const onClose = jest.fn()
    await createPlatformWebSocket("wss://agent.example.com/acp", { onClose })

    emit(`connectors://ws/${HANDLE_ID}/close`, undefined)

    expect(onClose).toHaveBeenCalledWith({ code: null, reason: null })
  })

  it("closes once, even when the caller closes after the peer already did", async () => {
    const onClose = jest.fn()
    const socket = await createPlatformWebSocket("wss://agent.example.com/acp", { onClose })

    emit(`connectors://ws/${HANDLE_ID}/close`, { code: 1000, reason: "bye" })
    await socket.close()

    expect(connectorsWsClose).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("sends through the native command", async () => {
    const socket = await createPlatformWebSocket("wss://agent.example.com/acp")

    await socket.send("ping")

    expect(connectorsWsSend).toHaveBeenCalledWith(HANDLE_ID, "ping")
  })

  it("sends binary frames through the native command", async () => {
    const socket = await createPlatformWebSocket("wss://agent.example.com/acp")
    const bytes = new Uint8Array([1, 2, 3])

    await socket.send(bytes)

    expect(connectorsWsSend).toHaveBeenCalledWith(HANDLE_ID, bytes)
  })

  it("attaches listeners before the native handshake can emit its first frame", async () => {
    const onMessage = jest.fn()
    connectorsWsOpen.mockImplementationOnce(async (_url, _headers, handleId) => {
      emit(`connectors://ws/${handleId}/message`, "first")
      return handleId
    })

    await createPlatformWebSocket("wss://agent.example.com/acp", { onMessage })

    expect(onMessage).toHaveBeenCalledWith("first")
  })

  it("rejects, once, when the peer closes before the open call returns", async () => {
    const onClose = jest.fn()
    connectorsWsOpen.mockImplementationOnce(async () => {
      emit(`connectors://ws/${HANDLE_ID}/close`, { code: 1011, reason: "restarting" })
      return HANDLE_ID
    })

    await expect(
      createPlatformWebSocket("wss://agent.example.com/acp", { onClose })
    ).rejects.toThrow("closed while opening")
    expect(onClose).not.toHaveBeenCalled()
    expect(listeners.size).toBe(0)
  })

  it("releases a native handshake that is given up", async () => {
    const lifetime = new AbortController()
    const reply = Promise.withResolvers<string>()
    connectorsWsOpen.mockReturnValue(reply.promise)
    const onClose = jest.fn()
    const pending = createPlatformWebSocket("wss://sync.example.com/socket", {
      signal: lifetime.signal,
      onClose,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    lifetime.abort(new Error("stopped"))
    expect(listeners.size).toBe(0)
    // At once: the native handshake may take its whole time limit.
    await expect(pending).rejects.toThrow("stopped")
    expect(connectorsWsClose).not.toHaveBeenCalled()
    reply.resolve(HANDLE_ID)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(connectorsWsClose).toHaveBeenCalledWith(HANDLE_ID)
    expect(onClose).not.toHaveBeenCalled()
  })

  it("keeps the reason it was given up for when the handshake fails later", async () => {
    const lifetime = new AbortController()
    const reply = Promise.withResolvers<string>()
    connectorsWsOpen.mockReturnValue(reply.promise)
    const pending = createPlatformWebSocket("wss://sync.example.com/socket", {
      signal: lifetime.signal,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    lifetime.abort(new Error("stopped"))
    reply.reject(new Error("handshake timed out"))
    await expect(pending).rejects.toThrow("stopped")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(connectorsWsClose).not.toHaveBeenCalled()
  })

  it("does not open when it is given up while listeners are being attached", async () => {
    const lifetime = new AbortController()
    const pending = createPlatformWebSocket("wss://sync.example.com/socket", {
      signal: lifetime.signal,
    })
    lifetime.abort(new Error("stopped"))
    await expect(pending).rejects.toThrow("stopped")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(connectorsWsOpen).not.toHaveBeenCalled()
    expect(listeners.size).toBe(0)
  })

  it("leaves an open connection to close(), not to the signal that guarded opening it", async () => {
    const lifetime = new AbortController()
    await createPlatformWebSocket("wss://sync.example.com/socket", { signal: lifetime.signal })
    lifetime.abort()
    expect(connectorsWsClose).not.toHaveBeenCalled()
    expect(listeners.size).toBeGreaterThan(0)
  })

  it("propagates the native refusal when WebSocket proxying is disabled", async () => {
    // Rust's `websocket_route_for` fails rather than dialling direct. Swallowing
    // that would route the connection around a proxy the user chose.
    connectorsWsOpen.mockRejectedValueOnce(
      new Error("public WebSocket traffic is blocked because WebSocket proxying is disabled")
    )

    await expect(createPlatformWebSocket("wss://agent.example.com/acp")).rejects.toThrow(
      "WebSocket proxying is disabled"
    )
  })
})

describe("PlatformSdkWebSocket", () => {
  const url = "wss://voice.example.test/realtime"
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

  it("keeps auth on the native handshake and releases early frames after open", async () => {
    connectorsWsOpen.mockImplementationOnce(async () => {
      emit(`connectors://ws/${HANDLE_ID}/message`, "ready")
      return HANDLE_ID
    })
    const socket = new PlatformSdkWebSocket(
      new URL(url),
      ["realtime", "openai-insecure-api-key.test-token"],
      {
        headers: { "x-extra": "preserved", "x-missing": undefined },
      }
    )
    const events: unknown[] = []
    socket.binaryType = "arraybuffer"
    socket.onopen = () => events.push("open")
    socket.onmessage = ({ data }) => events.push(data)
    expect(socket.readyState).toBe(0)
    await tick()
    expect(socket.readyState).toBe(1)
    expect(connectorsWsOpen).toHaveBeenCalledWith(
      url,
      {
        "Sec-WebSocket-Protocol": "realtime",
        Authorization: "Bearer test-token",
        "x-extra": "preserved",
      },
      HANDLE_ID
    )
    emit(`connectors://ws/${HANDLE_ID}/binary`, "AP8=")
    expect(events).toEqual(["open", "ready", Uint8Array.from([0, 255]).buffer])
    socket.close(1000)
    socket.close()
    expect(connectorsWsClose).toHaveBeenCalledTimes(1)
    expect(listeners.size).toBe(0)
  })

  it("never passes provider auth to browser sockets, insecure endpoints, or duplicate auth channels", () => {
    const protocols = ["realtime", "openai-insecure-api-key.test-token"]
    expect(
      () => new PlatformSdkWebSocket(url, protocols, { headers: { authorization: "Bearer other" } })
    ).toThrow()
    expect(() => new PlatformSdkWebSocket("ws://voice.example.test", protocols)).toThrow()
    expect(
      () => new PlatformSdkWebSocket("wss://name:password@voice.example.test", protocols)
    ).toThrow()
    expect(
      () => new PlatformSdkWebSocket(url, "realtime, openai-insecure-api-key.test-token")
    ).toThrow()
    mockIsTauri.mockReturnValue(false)
    expect(() => new PlatformSdkWebSocket(url, protocols)).toThrow()
    expect(connectorsWsOpen).not.toHaveBeenCalled()
  })

  it("skips native open if the SDK closes while listeners are being attached", async () => {
    const socket = new PlatformSdkWebSocket(url)
    socket.close()
    await tick()
    expect(connectorsWsOpen).not.toHaveBeenCalled()
    expect(listeners.size).toBe(0)
  })

  it("releases earlier subscriptions if setup fails before the handshake", async () => {
    const detach = jest.fn()
    jest
      .mocked(connectorListen)
      .mockResolvedValueOnce(detach)
      .mockRejectedValueOnce(new Error("listener setup failed"))
    const socket = new PlatformSdkWebSocket(url)
    socket.onerror = jest.fn()
    await tick()
    expect(detach).toHaveBeenCalledTimes(1)
    expect(socket.onerror).toHaveBeenCalledTimes(1)
    expect(socket.readyState).toBe(3)
    expect(connectorsWsOpen).not.toHaveBeenCalled()
  })

  it("handles header-authenticated providers without a browser subprotocol", async () => {
    const socket = new PlatformSdkWebSocket(url, undefined, {
      headers: { authorization: "Bearer native" },
    })
    socket.onerror = jest.fn()
    socket.onclose = jest.fn()
    await tick()
    expect(connectorsWsOpen).toHaveBeenCalledWith(
      url,
      { authorization: "Bearer native" },
      HANDLE_ID
    )
    emit(`connectors://ws/${HANDLE_ID}/close`, { code: 1000, reason: "not forwarded" })
    expect(socket.onerror).not.toHaveBeenCalled()
    expect(socket.onclose).toHaveBeenCalledWith({ code: 1000 })
    expect(connectorsWsClose).not.toHaveBeenCalled()
    expect(listeners.size).toBe(0)
  })

  it("detaches listeners on abort during handshake and closes the late native handle", async () => {
    let resolveOpen!: (id: string) => void
    connectorsWsOpen.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveOpen = resolve
      })
    )
    const socket = new PlatformSdkWebSocket(url)
    socket.onopen = jest.fn()
    socket.onclose = jest.fn()
    await tick()
    expect(connectorsWsOpen).toHaveBeenCalledTimes(1)
    socket.close()
    expect(listeners.size).toBe(0)
    expect(connectorsWsClose).not.toHaveBeenCalled()
    resolveOpen(HANDLE_ID)
    await tick()
    expect(socket.readyState).toBe(3)
    expect(socket.onopen).not.toHaveBeenCalled()
    expect(socket.onclose).toHaveBeenCalledTimes(1)
    expect(connectorsWsClose).toHaveBeenCalledWith(HANDLE_ID)
  })

  it("queues session, binary audio and commit in order with byte-accurate backpressure", async () => {
    let sent!: () => void
    connectorsWsSend.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        sent = resolve
      })
    )
    const socket = new PlatformSdkWebSocket(url, "realtime", { headers: { "api-key": "test" } })
    expect(() => socket.send("early")).toThrow()
    await tick()
    expect(connectorsWsOpen).toHaveBeenCalledWith(
      url,
      {
        "Sec-WebSocket-Protocol": "realtime",
        "api-key": "test",
      },
      HANDLE_ID
    )
    const audio = Uint8Array.from([1, 2, 3])
    socket.send("开")
    socket.send(audio.subarray(1))
    socket.send(audio.buffer)
    audio.fill(0)
    socket.send("commit")
    expect(socket.bufferedAmount).toBe(14)
    expect(connectorsWsSend).toHaveBeenCalledTimes(1)
    sent()
    await tick()
    expect(connectorsWsSend.mock.calls.map(([, data]) => data)).toEqual([
      "开",
      Uint8Array.from([2, 3]),
      Uint8Array.from([1, 2, 3]),
      "commit",
    ])
    expect(socket.bufferedAmount).toBe(0)
    socket.close()
  })

  it("aborts a saturated queue and drops unsent frames", async () => {
    let sent!: () => void
    connectorsWsSend.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        sent = resolve
      })
    )
    const socket = new PlatformSdkWebSocket(url)
    socket.onerror = jest.fn()
    await tick()
    socket.send("pending")
    socket.send("discard")
    expect(() => socket.send(new Uint8Array(2 * 1024 * 1024))).toThrow()
    sent()
    await tick()
    expect(socket.onerror).toHaveBeenCalledTimes(1)
    expect(socket.bufferedAmount).toBe(0)
    expect(socket.readyState).toBe(3)
    expect(connectorsWsSend).toHaveBeenCalledTimes(1)
    expect(connectorsWsClose).toHaveBeenCalledTimes(1)
  })

  it.each(["open", "send", "read", "close"])(
    "surfaces %s failures without provider diagnostics",
    async (stage) => {
      const secret = "private diagnostic"
      if (stage === "open") connectorsWsOpen.mockRejectedValueOnce(new Error(secret))
      if (stage === "send") connectorsWsSend.mockRejectedValueOnce(new Error(secret))
      const socket = new PlatformSdkWebSocket(url)
      const events: string[] = []
      socket.onerror = (event) => events.push(String(event))
      socket.onclose = (event) => events.push(JSON.stringify(event))
      await tick()
      if (stage === "send") socket.send("audio")
      if (stage === "read") emit(`connectors://ws/${HANDLE_ID}/error`, secret)
      if (stage === "close")
        emit(`connectors://ws/${HANDLE_ID}/close`, { code: 1006, reason: secret })
      await tick()
      expect(socket.readyState).toBe(3)
      expect(events).toHaveLength(2)
      expect(events.join(" ")).not.toContain(secret)
      expect(listeners.size).toBe(0)
    }
  )
})

describe("createPlatformWebSocket off Tauri", () => {
  interface FakeSocket extends WebSocket {
    __open(): void
    __message(data: unknown): void
    __close(code: number, reason: string): void
    __error(): void
    sent: unknown[]
    closeCalls: number
  }

  function fakeSocket(): FakeSocket {
    const socket = {
      onopen: null as null | (() => void),
      onmessage: null as null | ((event: { data: unknown }) => void),
      onclose: null as null | ((event: { code: number; reason: string }) => void),
      onerror: null as null | (() => void),
      sent: [] as unknown[],
      closeCalls: 0,
      send(data: string | Uint8Array) {
        this.sent.push(data)
      },
      close() {
        this.closeCalls += 1
      },
      __open() {
        this.onopen?.()
      },
      __message(data: unknown) {
        this.onmessage?.({ data })
      },
      __close(code: number, reason: string) {
        this.onclose?.({ code, reason })
      },
      __error() {
        this.onerror?.()
      },
    }
    return socket as unknown as FakeSocket
  }

  beforeEach(() => {
    mockIsTauri.mockReturnValue(false)
  })

  it("falls back to the platform WebSocket and resolves on open", async () => {
    const socket = fakeSocket()
    const onMessage = jest.fn()
    const pending = createPlatformWebSocket(
      "wss://canvas.example.com/session",
      { onMessage },
      { socketFactory: () => socket }
    )
    socket.__open()
    const handle = await pending

    expect(handle.kind).toBe("browser")
    socket.__message("hello")
    expect(onMessage).toHaveBeenCalledWith("hello")

    await handle.send("ping")
    expect(socket.sent).toEqual(["ping"])

    const bytes = new Uint8Array([1, 2, 3])
    await handle.send(bytes)
    expect(new Uint8Array(socket.sent[1] as ArrayBuffer)).toEqual(bytes)
  })

  it("refuses handshake headers instead of dropping them", async () => {
    // Silently connecting without the bearer would look like a working socket
    // and fail as an auth error the caller cannot explain.
    await expect(
      createPlatformWebSocket(
        "wss://agent.example.com/acp",
        { headers: { Authorization: "Bearer t" } },
        { socketFactory: () => fakeSocket() }
      )
    ).rejects.toBeInstanceOf(PlatformWebSocketHeadersUnsupportedError)
  })

  it("rejects when the connection errors before opening", async () => {
    const socket = fakeSocket()
    const pending = createPlatformWebSocket(
      "wss://canvas.example.com/session",
      {},
      { socketFactory: () => socket }
    )
    socket.__error()

    await expect(pending).rejects.toThrow("failed")
  })

  it("closes a socket that is given up before it opened", async () => {
    const socket = fakeSocket()
    const lifetime = new AbortController()
    const onError = jest.fn()
    const pending = createPlatformWebSocket(
      "wss://sync.example.com/socket",
      { signal: lifetime.signal, onError },
      { socketFactory: () => socket }
    )
    lifetime.abort(new Error("stopped"))
    await expect(pending).rejects.toThrow("stopped")
    expect(socket.closeCalls).toBe(1)
    // What a browser fires for a connection closed while connecting.
    socket.__error()
    socket.__close(1006, "")
    expect(onError).not.toHaveBeenCalled()
  })

  it("reports a close after opening without rejecting the settled handle", async () => {
    const socket = fakeSocket()
    const onClose = jest.fn()
    const pending = createPlatformWebSocket(
      "wss://canvas.example.com/session",
      { onClose },
      { socketFactory: () => socket }
    )
    socket.__open()
    const handle = await pending

    socket.__close(1001, "going away")

    expect(onClose).toHaveBeenCalledWith({ code: 1001, reason: "going away" })
    await handle.close()
    expect(socket.closeCalls).toBe(0)
  })

  it("hands subprotocols to the platform constructor", async () => {
    // The browser cannot send handshake headers, so a protocol that carries its
    // credential as a subprotocol reaches the server only through this argument.
    const socket = fakeSocket()
    const factory = jest.fn(() => socket)
    const pending = createPlatformWebSocket(
      "wss://collab.example.com/stream",
      { protocols: ["cognia.chat.v1", "st_ticket"] },
      { socketFactory: factory }
    )
    socket.__open()
    await pending

    expect(factory).toHaveBeenCalledWith("wss://collab.example.com/stream", [
      "cognia.chat.v1",
      "st_ticket",
    ])
  })

  it("honours the injected shell probe over the ambient one", async () => {
    mockIsTauri.mockReturnValue(true)
    const socket = fakeSocket()
    const pending = createPlatformWebSocket(
      "wss://canvas.example.com/session",
      {},
      { isTauri: () => false, socketFactory: () => socket }
    )
    socket.__open()

    expect((await pending).kind).toBe("browser")
    expect(connectorsWsOpen).not.toHaveBeenCalled()
  })
})

describe("withSubprotocolHeader", () => {
  it("sends the same comma-separated list the browser constructor would", () => {
    expect(withSubprotocolHeader(undefined, ["cognia.chat.v1", "st_ticket"])).toEqual({
      "Sec-WebSocket-Protocol": "cognia.chat.v1, st_ticket",
    })
  })

  it("keeps the caller's headers beside it", () => {
    expect(withSubprotocolHeader({ Authorization: "Bearer x" }, ["p"])).toEqual({
      Authorization: "Bearer x",
      "Sec-WebSocket-Protocol": "p",
    })
  })

  it("leaves the headers untouched when there is no subprotocol", () => {
    expect(withSubprotocolHeader({ Authorization: "Bearer x" }, [])).toEqual({
      Authorization: "Bearer x",
    })
    expect(withSubprotocolHeader(undefined, undefined)).toBeUndefined()
  })
})
