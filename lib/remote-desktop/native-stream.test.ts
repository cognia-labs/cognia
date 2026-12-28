import fixture from "@/crates/cognia-remote-desktop/fixtures/frame-v1.json"
import {
  openNativeFrameStream,
  NATIVE_OPEN_TIMEOUT_MS,
  NATIVE_RECONNECT_MS,
  type NativeFrameStreamDeps,
  type NativeFrameStreamOptions,
} from "./native-stream"
import type { RemoteDesktopRawChannel } from "./stream"
import type { RemoteDesktopSessionOpened } from "./types"

class Channel {
  binaryType = "arraybuffer"
  protocol = ""
  readyState = "open"
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: Event) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  close = jest.fn()
  send = jest.fn()
  deliver(fence = 42) {
    const bytes = Uint8Array.from(Buffer.from(fixture.hex, "hex"))
    new DataView(bytes.buffer).setBigUint64(24, BigInt(fence))
    this.onmessage?.({ data: bytes.buffer } as MessageEvent)
  }
  /** The same picture under a new single-use proof. */
  refresh(proof: number) {
    const bytes = Uint8Array.from(Buffer.from(fixture.unchanged.hex, "hex"))
    new DataView(bytes.buffer).setBigUint64(24, BigInt(42))
    bytes[40] = proof
    this.onmessage?.({ data: bytes.buffer } as MessageEvent)
  }
  receipt(sequence: number, status: "accepted" | "rejected" | "stale" | "unknown" = "accepted") {
    const bytes = new Uint8Array(64)
    bytes.set([67, 71, 73, 82])
    new DataView(bytes.buffer).setUint32(4, sequence)
    bytes[8] = ["accepted", "rejected", "stale", "unknown"].indexOf(status)
    this.onmessage?.({ data: bytes.buffer } as MessageEvent)
  }
  /** What went to the Host: `[sequence, action]`. */
  sent() {
    return this.send.mock.calls.map(([bytes]) => {
      const { sequence, input } = JSON.parse(new TextDecoder().decode(bytes.subarray(4)))
      return [sequence, input.action]
    })
  }
  disconnect() {
    this.onclose?.({} as Event)
  }
}
/** A control session whose Host reports every outcome, with its first picture. */
async function control(options: NativeFrameStreamOptions = {}) {
  const f = setup()
  f.openSession.mockResolvedValue({
    sessionId: "control",
    transport: "companion",
    mode: "control",
    inputReceipts: true,
    expiresAt: Date.now() + 15000,
    lease: { token: "lease", fence: 1, expiresAt: Date.now() + 15000 },
  })
  const on = {
    onInputResult: jest.fn(),
    onUnsentInputs: jest.fn(),
    onHold: jest.fn(),
    onControlLost: jest.fn(),
  }
  const stream = await openNativeFrameStream(
    { kind: "local" },
    "sandbox:a",
    { mode: "control", ...on, ...options },
    f.deps
  )
  const channel = f.channels[0]!
  channel.deliver()
  const frames = stream[Symbol.asyncIterator]()
  const seen = (await frames.next()).value!
  const click = (x = 1) =>
    stream.input({ point: { x, y: 1 }, action: { kind: "click", button: "left" } }, seen)
  const type = (text: string) => stream.input({ action: { kind: "typeText", text } })
  const press = (chord: string) => stream.input({ action: { kind: "pressKey", chord } })
  return { ...f, ...on, stream, channel, frames, seen, click, type, press }
}
function setup() {
  const channels: Channel[] = []
  const openSession = jest.fn(async (): Promise<RemoteDesktopSessionOpened> => ({
    sessionId: String(channels.length),
    transport: "companion",
    mode: "view",
    expiresAt: Date.now() + 15_000,
  }))
  const closeSession = jest.fn(async () => undefined)
  const renewSession = jest.fn(async () => ({ expiresAt: Date.now() + 15_000 }))
  const release = jest.fn()
  const openStream = jest.fn(async () => {
    const channel = new Channel()
    channels.push(channel)
    return {
      connection: channel as RemoteDesktopRawChannel,
      close: () => {
        channel.close()
        release()
      },
    }
  })
  const deps: NativeFrameStreamDeps = { openSession, closeSession, renewSession, openStream }
  return { channels, deps, openSession, closeSession, renewSession, release }
}
describe("native frame observation stream", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())
  it("opens Control on explicit takeover, uses fresh proofs and never re-acquires after disconnect", async () => {
    const f = setup()
    f.openSession.mockImplementation(async () => ({
      sessionId: "control",
      transport: "companion",
      mode: "control",
      expiresAt: Date.now() + 15000,
      lease: { token: "broker-lease", fence: 1, expiresAt: Date.now() + 15000 },
    }))
    const stream = await openNativeFrameStream(
      { kind: "remote", hostRef: "phone-host" },
      "sandbox:a",
      { mode: "control" },
      f.deps
    )
    expect(f.openSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ mode: "control", takeover: true })
    )
    f.channels[0]!.deliver()
    stream.input({ action: { kind: "typeText", text: "hello" } })
    stream.input({ action: { kind: "pressKey", chord: "ctrl+Tab" } })
    expect(f.channels[0]!.send).toHaveBeenCalledTimes(1)
    const bytes = f.channels[0]!.send.mock.calls[0]![0] as Uint8Array
    expect(JSON.parse(new TextDecoder().decode(bytes.subarray(4)))).toEqual(
      expect.objectContaining({
        action: { kind: "typeText", text: "hello" },
        frameId: expect.any(String),
      })
    )
    f.channels[0]!.disconnect()
    await jest.advanceTimersByTimeAsync(10000)
    expect(f.openSession).toHaveBeenCalledTimes(1)
    expect(f.closeSession).toHaveBeenCalledWith(expect.anything(), "control")
    expect(() => stream.input({ action: { kind: "typeText", text: "late" } })).toThrow()
  })
  it("sends the next input only after the one before it was carried out", async () => {
    const f = await control()
    f.press("Tab")
    f.type("a")
    f.type("b")
    // A new picture is no proof that the key has been handled.
    f.channel.refresh(1)
    expect(f.channel.sent()).toEqual([[1, { kind: "pressKey", chord: "Tab" }]])
    f.channel.receipt(1)
    // Every proof from before the outcome is spent.
    expect(f.channel.send).toHaveBeenCalledTimes(1)
    f.channel.refresh(2)
    expect(f.channel.sent().slice(1)).toEqual([[2, { kind: "typeText", text: "ab" }]])
    f.channel.receipt(2)
    expect(f.onInputResult.mock.calls).toEqual([
      [{ sequence: 1, status: "accepted" }],
      [{ sequence: 2, status: "accepted" }],
    ])
    expect(f.onHold).not.toHaveBeenCalled()
    f.stream.close()
  })
  it("holds back typing that follows a click the Host never got", async () => {
    const f = await control()
    f.click(1)
    // Another place, while the first click is still on its way.
    f.click(200)
    f.type("secret")
    expect(f.onHold.mock.calls).toEqual([
      [{ sequence: 2, status: "stale", dropped: 0 }],
      [{ sequence: 2, status: "stale", dropped: 1 }],
    ])
    // The older click succeeding late says nothing about the newer one.
    f.channel.receipt(1)
    f.channel.refresh(1)
    f.press("Enter")
    expect(f.channel.send).toHaveBeenCalledTimes(1)
    expect(f.onHold).toHaveBeenLastCalledWith({ sequence: 2, status: "stale", dropped: 2 })
    // A click that lands decides the focus again.
    f.click(200)
    f.type("ok")
    expect(f.onHold).toHaveBeenLastCalledWith({ sequence: 2, status: "stale", dropped: 3 })
    f.channel.receipt(3)
    expect(f.onHold).toHaveBeenLastCalledWith(null)
    f.type("ok")
    f.channel.refresh(2)
    expect(f.channel.sent().at(-1)).toEqual([4, { kind: "typeText", text: "ok" }])
    f.stream.close()
  })
  it.each(["rejected", "stale", "unknown"] as const)(
    "drops what was typed after a click that came back %s, until the user goes on",
    async (status) => {
      const f = await control()
      f.click()
      f.type("into the old field")
      f.press("Enter")
      f.channel.receipt(1, status)
      f.channel.refresh(1)
      expect(f.channel.send).toHaveBeenCalledTimes(1)
      expect(f.onHold.mock.calls).toEqual([[{ sequence: 1, status, dropped: 2 }]])
      f.stream.resumeTyping()
      expect(f.onHold).toHaveBeenLastCalledWith(null)
      f.type("again")
      expect(f.channel.sent().at(-1)).toEqual([4, { kind: "typeText", text: "again" }])
      f.stream.close()
    }
  )
  it("keeps what was typed before the input that failed", async () => {
    const f = await control()
    f.press("a")
    f.type("before")
    f.click()
    f.channel.receipt(1)
    f.channel.refresh(1)
    expect(f.channel.sent().at(-1)).toEqual([2, { kind: "typeText", text: "before" }])
    expect(f.onHold).toHaveBeenCalledWith({ sequence: 3, status: "stale", dropped: 0 })
    f.stream.close()
  })
  it("a wheel turn that was not carried out holds nothing back", async () => {
    const f = await control()
    f.stream.input(
      { action: { kind: "scroll", opts: { dx: 0, dy: 1 } }, point: { x: 1, y: 1 } },
      f.seen
    )
    await jest.advanceTimersByTimeAsync(20)
    f.type("x")
    f.channel.receipt(1, "stale")
    f.channel.refresh(1)
    expect(f.channel.sent().at(-1)).toEqual([2, { kind: "typeText", text: "x" }])
    expect(f.onHold).not.toHaveBeenCalled()
    f.stream.close()
  })
  it("the second press of a double click holds nothing back while the first is on its way", async () => {
    const f = await control()
    f.click(1)
    f.click(3)
    f.type("x")
    expect(f.onInputResult).toHaveBeenCalledWith({ sequence: 2, status: "stale" })
    expect(f.onHold).not.toHaveBeenCalled()
    f.channel.receipt(1)
    f.channel.refresh(1)
    expect(f.channel.sent().at(-1)).toEqual([3, { kind: "typeText", text: "x" }])
    f.stream.close()
  })
  it("a click aimed at a picture that is gone is not replayed on the new one", async () => {
    const f = await control()
    f.channel.deliver(43)
    f.click()
    expect(f.channel.send).not.toHaveBeenCalled()
    expect(f.onInputResult).toHaveBeenCalledWith({ sequence: 1, status: "stale" })
    expect(f.onHold).toHaveBeenCalledWith({ sequence: 1, status: "stale", dropped: 0 })
    f.stream.close()
  })
  it("bounds the queue and counts what never left when control ends", async () => {
    const f = await control()
    f.press("Tab")
    for (let index = 0; index < 33; index++) f.press("Tab")
    expect(f.onInputResult).toHaveBeenCalledWith({ sequence: 34, status: "busy" })
    expect(f.onHold).toHaveBeenLastCalledWith({ sequence: 34, status: "busy", dropped: 0 })
    expect(f.channel.close).not.toHaveBeenCalled()
    f.stream.close()
    expect(f.onUnsentInputs).toHaveBeenCalledWith(32)
    expect(f.onInputResult).toHaveBeenLastCalledWith({ sequence: 1, status: "unknown" })
    expect(f.onControlLost).not.toHaveBeenCalled()
  })
  it.each([
    { turns: [3], unsent: 1 },
    { turns: [2, -2], unsent: undefined },
  ])("counts a wheel turn of $turns that control ended on", async ({ turns, unsent }) => {
    const f = await control()
    for (const dy of turns)
      f.stream.input(
        { action: { kind: "scroll", opts: { dx: 0, dy } }, point: { x: 1, y: 1 } },
        f.seen
      )
    f.channel.disconnect()
    await jest.advanceTimersByTimeAsync(20)
    expect(f.channel.send).not.toHaveBeenCalled()
    expect(f.onUnsentInputs.mock.calls).toEqual(unsent ? [[unsent]] : [])
    expect(f.onControlLost).toHaveBeenCalledWith(
      expect.objectContaining({ code: "remote_desktop_connection_lost" })
    )
  })
  it("gives up control of a desktop that never shows a picture, renewals or not", async () => {
    const f = setup()
    f.openSession.mockResolvedValue({
      sessionId: "control",
      transport: "companion",
      mode: "control",
      expiresAt: Date.now() + 15000,
      lease: { token: "lease", fence: 1, expiresAt: Date.now() + 15000 },
    })
    const onControlLost = jest.fn()
    await openNativeFrameStream(
      { kind: "local" },
      "sandbox:a",
      { mode: "control", onControlLost },
      f.deps
    )
    await jest.advanceTimersByTimeAsync(NATIVE_OPEN_TIMEOUT_MS - 1)
    expect(f.renewSession).toHaveBeenCalled()
    expect(onControlLost).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    expect(onControlLost).toHaveBeenCalledWith(
      expect.objectContaining({ code: "remote_desktop_native_timeout" })
    )
    expect(f.closeSession).toHaveBeenCalledWith({ kind: "local" }, "control")
    expect(f.openSession).toHaveBeenCalledTimes(1)
  })
  it("reconnects a view that never got its first picture", async () => {
    const f = setup()
    const onReconnect = jest.fn()
    const stream = await openNativeFrameStream(
      { kind: "local" },
      "sandbox:a",
      { onReconnect },
      f.deps
    )
    await jest.advanceTimersByTimeAsync(NATIVE_OPEN_TIMEOUT_MS)
    expect(onReconnect).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ code: "remote_desktop_native_timeout" })
    )
    await jest.advanceTimersByTimeAsync(NATIVE_RECONNECT_MS[0])
    f.channels[1]!.deliver()
    await jest.advanceTimersByTimeAsync(NATIVE_OPEN_TIMEOUT_MS)
    // A quiet screen after the first picture is no failure.
    expect(f.openSession).toHaveBeenCalledTimes(2)
    stream.close()
  })
  it("merges small wheel jitter and handles delayed send failures in the stream", async () => {
    const f = setup()
    f.openSession.mockResolvedValue({
      sessionId: "control",
      transport: "companion",
      mode: "control",
      inputReceipts: true,
      expiresAt: Date.now() + 15000,
      lease: { token: "lease", fence: 1, expiresAt: Date.now() + 15000 },
    })
    const onInputResult = jest.fn()
    const stream = await openNativeFrameStream(
      { kind: "local" },
      "sandbox:a",
      { mode: "control", onInputResult },
      f.deps
    )
    const channel = f.channels[0]!
    channel.deliver()
    const iterator = stream[Symbol.asyncIterator]()
    const seen = (await iterator.next()).value!
    const wheel = (x: number) =>
      stream.input({ action: { kind: "scroll", opts: { dx: 0, dy: 1 } }, point: { x, y: 1 } }, seen)
    stream.input({ action: { kind: "typeText", text: "界".repeat(1400) } })
    expect(onInputResult).toHaveBeenCalledWith(expect.objectContaining({ status: "rejected" }))
    for (let i = 0; i < 64; i++) wheel(1 + (i % 2))
    await jest.advanceTimersByTimeAsync(20)
    expect(channel.send).toHaveBeenCalledTimes(1)
    expect(
      JSON.parse(new TextDecoder().decode(channel.send.mock.calls[0]![0].subarray(4))).input.action
        .opts.dy
    ).toBe(64)
    expect(channel.close).not.toHaveBeenCalled()
    channel.receipt(2)
    const bytes = Uint8Array.from(Buffer.from(fixture.hex, "hex"))
    bytes[40]! ^= 1
    channel.onmessage?.({ data: bytes.buffer } as MessageEvent)
    const updated = (await iterator.next()).value!
    channel.send.mockImplementationOnce(() => {
      throw new Error("transport closed")
    })
    stream.input(
      { action: { kind: "scroll", opts: { dx: 0, dy: 1 } }, point: { x: 1, y: 1 } },
      updated
    )
    await jest.advanceTimersByTimeAsync(20)
    expect(channel.close).toHaveBeenCalledTimes(1)
    expect(onInputResult).toHaveBeenCalledWith(expect.objectContaining({ status: "unknown" }))
  })
  it("yields latest frames and closes its observation session", async () => {
    const f = setup()
    const stream = await openNativeFrameStream(
      { kind: "remote", hostRef: "host" },
      "sandbox:a",
      {},
      f.deps
    )
    const iterator = stream[Symbol.asyncIterator]()
    f.channels[0]!.deliver(1)
    f.channels[0]!.deliver(2)
    expect((await iterator.next()).value?.fence).toBe(2)
    const next = iterator.next()
    f.channels[0]!.deliver(3)
    expect((await next).value?.fence).toBe(3)
    await jest.advanceTimersByTimeAsync(5000)
    expect(f.renewSession).toHaveBeenCalledTimes(1)
    stream.close()
    expect((await iterator.next()).done).toBe(true)
    expect(f.channels[0]!.close).toHaveBeenCalledTimes(1)
    expect(f.closeSession).toHaveBeenCalledTimes(1)
    expect(f.channels[0]!.send).not.toHaveBeenCalled()
  })
  it("reconnects with backoff and never requests or resumes control", async () => {
    const f = setup()
    const stream = await openNativeFrameStream({ kind: "local" }, "managed-desktop:a", {}, f.deps)
    f.channels[0]!.disconnect()
    await jest.advanceTimersByTimeAsync(NATIVE_RECONNECT_MS[0] - 1)
    expect(f.openSession).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(1)
    expect(f.openSession).toHaveBeenCalledTimes(2)
    for (const call of f.openSession.mock.calls as unknown as [unknown, unknown][])
      expect(call[1]).toEqual({
        targetId: "managed-desktop:a",
        bindingId: "native",
        mode: "view",
        takeover: false,
      })
    expect(f.closeSession).toHaveBeenCalledTimes(1)
    f.channels[1]!.disconnect()
    stream.close()
    await jest.advanceTimersByTimeAsync(30_000)
    expect(f.openSession).toHaveBeenCalledTimes(2)
  })
  it("rejects the initial open for the caller's RPC fallback and cleans up", async () => {
    const f = setup()
    f.deps.openStream = jest.fn(async () => {
      throw new Error("cannot attach")
    })
    await expect(openNativeFrameStream({ kind: "local" }, "sandbox:a", {}, f.deps)).rejects.toThrow(
      "cannot attach"
    )
    expect(f.closeSession).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(30_000)
    expect(f.openSession).toHaveBeenCalledTimes(1)
  })
  it("abort closes a pending consumer and cancels backoff", async () => {
    const f = setup()
    const controller = new AbortController()
    const stream = await openNativeFrameStream(
      { kind: "local" },
      "sandbox:a",
      { signal: controller.signal },
      f.deps
    )
    const next = stream[Symbol.asyncIterator]().next()
    f.channels[0]!.disconnect()
    await jest.advanceTimersByTimeAsync(0)
    controller.abort()
    expect((await next).done).toBe(true)
    await jest.advanceTimersByTimeAsync(30_000)
    expect(f.openSession).toHaveBeenCalledTimes(1)
  })
  it("cleans up a session returned after cancellation", async () => {
    const f = setup()
    let resolve!: (session: RemoteDesktopSessionOpened) => void
    f.deps.openSession = jest.fn(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    const controller = new AbortController()
    const result = openNativeFrameStream(
      { kind: "local" },
      "sandbox:a",
      { signal: controller.signal },
      f.deps
    )
    controller.abort()
    resolve({ sessionId: "late", transport: "companion", mode: "view", expiresAt: 1 })
    await expect(result).rejects.toMatchObject({ name: "AbortError" })
    expect(f.closeSession).toHaveBeenCalledWith({ kind: "local" }, "late")
    expect(f.deps.openStream).not.toHaveBeenCalled()
  })
  it("retains visible JPEG while header-only messages refresh the input proof", async () => {
    const f = setup()
    const stream = await openNativeFrameStream({ kind: "local" }, "sandbox:a", {}, f.deps)
    const iterator = stream[Symbol.asyncIterator]()
    f.channels[0]!.deliver()
    const first = (await iterator.next()).value!
    const bytes = Uint8Array.from(Buffer.from(fixture.unchanged.hex, "hex"))
    new DataView(bytes.buffer).setBigUint64(24, BigInt(99))
    f.channels[0]!.onmessage?.({ data: bytes.buffer } as MessageEvent)
    const next = (await iterator.next()).value!
    expect(next.encoding).toBe("unchanged")
    expect(next.fence).toBe(99)
    expect(next.frameId).toBe(fixture.unchanged.frameId)
    expect(next.capturedAtMs).toBe(fixture.unchanged.capturedAtMs)
    expect(next.jpeg).toBe(first.jpeg)
    expect(next.payloadBytes).toBe(0)
    stream.close()
  })
  it("requires a new JPEG after reconnect, even if old pixels were available", async () => {
    const f = setup()
    const stream = await openNativeFrameStream({ kind: "local" }, "sandbox:a", {}, f.deps)
    const iterator = stream[Symbol.asyncIterator]()
    f.channels[0]!.deliver()
    await iterator.next()
    f.channels[0]!.disconnect()
    await jest.advanceTimersByTimeAsync(500)
    const bytes = Uint8Array.from(Buffer.from(fixture.unchanged.hex, "hex"))
    f.channels[1]!.onmessage?.({ data: bytes.buffer } as MessageEvent)
    await jest.advanceTimersByTimeAsync(0)
    expect(f.channels[1]!.close).toHaveBeenCalledTimes(1)
    stream.close()
  })
  it("abort rejects immediately before a pending session RPC returns", async () => {
    const f = setup()
    let resolve!: (session: RemoteDesktopSessionOpened) => void
    f.deps.openSession = jest.fn(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    const controller = new AbortController()
    const result = openNativeFrameStream(
      { kind: "local" },
      "sandbox:a",
      { signal: controller.signal },
      f.deps
    )
    controller.abort()
    await expect(result).rejects.toMatchObject({ name: "AbortError" })
    resolve({ sessionId: "late", transport: "companion", mode: "view", expiresAt: 1 })
    await jest.advanceTimersByTimeAsync(0)
    expect(f.closeSession).toHaveBeenCalledWith({ kind: "local" }, "late")
    expect(f.deps.openStream).not.toHaveBeenCalled()
  })
  it("abort rejects before pending attachment returns and reclaims the late transport", async () => {
    const f = setup()
    let resolve!: (
      value: Awaited<ReturnType<NonNullable<NativeFrameStreamDeps["openStream"]>>>
    ) => void
    f.deps.openStream = jest.fn(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    const controller = new AbortController()
    const result = openNativeFrameStream(
      { kind: "local" },
      "sandbox:a",
      { signal: controller.signal },
      f.deps
    )
    await jest.advanceTimersByTimeAsync(0)
    controller.abort()
    await expect(result).rejects.toMatchObject({ name: "AbortError" })
    const close = jest.fn()
    resolve({ connection: new Channel() as RemoteDesktopRawChannel, close })
    await jest.advanceTimersByTimeAsync(0)
    expect(close).toHaveBeenCalledTimes(1)
    expect(f.closeSession).toHaveBeenCalledTimes(1)
  })
  it("an unresponsive session close does not prevent observation reconnect", async () => {
    const f = setup()
    f.deps.closeSession = jest.fn(() => new Promise<void>(() => undefined))
    const stream = await openNativeFrameStream({ kind: "local" }, "sandbox:a", {}, f.deps)
    f.channels[0]!.disconnect()
    await jest.advanceTimersByTimeAsync(500)
    expect(f.openSession).toHaveBeenCalledTimes(2)
    stream.close()
  })
  it("opens the existing binary WebSocket transport and handles a frame immediately after open", async () => {
    const f = setup()
    const socket = new Channel()
    f.deps.openStream = jest.fn(async () => ({
      connection: "ws://127.0.0.1/rd/existing-ticket",
      close: f.release,
    }))
    f.deps.socket = jest.fn(() => socket as unknown as WebSocket)
    const opening = openNativeFrameStream({ kind: "local" }, "sandbox:a", {}, f.deps)
    await jest.advanceTimersByTimeAsync(0)
    socket.onopen?.({} as Event)
    socket.deliver()
    const stream = await opening
    expect((await stream[Symbol.asyncIterator]().next()).value?.frameId).toBe(fixture.frameId)
    stream.close()
    expect(socket.close).toHaveBeenCalledTimes(1)
    expect(f.release).toHaveBeenCalledTimes(1)
  })
})
