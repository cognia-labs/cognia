const mockInvoke = jest.fn()

interface MockChannel<T> {
  onmessage: ((event: T) => void) | undefined
  __fire(event: T): void
}

const channelInstances: MockChannel<unknown>[] = []

jest.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
  Channel: class<T> {
    onmessage: ((event: T) => void) | undefined
    constructor() {
      this.onmessage = undefined
      channelInstances.push(this as unknown as MockChannel<unknown>)
    }
    __fire(event: T): void {
      this.onmessage?.(event)
    }
  },
}))

const mockIsTauri = jest.fn(() => true)
jest.mock("@/lib/tauri", () => ({
  isTauri: () => mockIsTauri(),
}))

import { readFileSync } from "node:fs"
import { join } from "node:path"

import {
  ACK_BATCH_BYTES,
  ACK_MAX_DELAY_MS,
  ACK_THRESHOLD_BYTES,
  createPlatformStreamingFetch,
} from "./platform-streaming-fetch"

type StreamEvent =
  | { kind: "chunk"; seq: number; bodyBase64: string }
  | { kind: "error"; message: string }
  | { kind: "end" }

function channel(): MockChannel<StreamEvent> {
  const instance = channelInstances[channelInstances.length - 1]
  if (!instance) throw new Error("no channel constructed")
  return instance as MockChannel<StreamEvent>
}

function fire(event: StreamEvent): void {
  channel().__fire(event)
}

function encode(text: string): string {
  return Buffer.from(text, "utf8").toString("base64")
}

function headOk(headers: Record<string, string> = {}) {
  return { requestId: "ignored", status: 200, headers }
}

/** Answer `proxy_http_stream_open` with a head; everything else resolves. */
function respondWithHead(head: ReturnType<typeof headOk>): void {
  mockInvoke.mockImplementation((command: string) => {
    if (command === "proxy_http_stream_open") return Promise.resolve(head)
    return Promise.resolve(true)
  })
}

async function readAll(response: Response): Promise<string> {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let out = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  return out + decoder.decode()
}

beforeEach(() => {
  mockInvoke.mockReset()
  channelInstances.length = 0
  mockIsTauri.mockReset().mockReturnValue(true)
})

describe("createPlatformStreamingFetch on Tauri", () => {
  it("returns the response head before any body byte arrives", async () => {
    respondWithHead({
      requestId: "r",
      status: 401,
      headers: { "content-type": "application/json" },
    })

    const response = await createPlatformStreamingFetch()("https://api.example.com/events")

    expect(response.status).toBe(401)
    expect(response.headers.get("content-type")).toBe("application/json")
    // A caller must be able to reject a 401 without draining a body it will
    // discard, which is the whole reason `open` resolves on the head.
    expect(mockInvoke).toHaveBeenCalledWith("proxy_http_stream_open", {
      input: expect.objectContaining({ url: "https://api.example.com/events", method: "GET" }),
      onEvent: expect.anything(),
    })
  })

  it("delivers body chunks in order and closes on end", async () => {
    respondWithHead(headOk())
    const response = await createPlatformStreamingFetch()("https://api.example.com/events")

    const body = readAll(response)
    fire({ kind: "chunk", seq: 0, bodyBase64: encode("data: one\n\n") })
    fire({ kind: "chunk", seq: 1, bodyBase64: encode("data: two\n\n") })
    fire({ kind: "end" })

    expect(await body).toBe("data: one\n\ndata: two\n\n")
  })

  it("keeps the events that arrive before the open command answers", async () => {
    // The native side starts sending once it has the head, so a short answer
    // can be over before the command's own result crosses the bridge.
    mockInvoke.mockImplementation(async (command: string) => {
      if (command !== "proxy_http_stream_open") return true
      fire({ kind: "chunk", seq: 0, bodyBase64: encode("early ") })
      fire({ kind: "chunk", seq: 1, bodyBase64: encode("answer") })
      fire({ kind: "end" })
      return headOk()
    })
    const response = await createPlatformStreamingFetch()("https://api.example.com/events")
    expect(await readAll(response)).toBe("early answer")
  })

  it("reports the address that answered", async () => {
    respondWithHead({ ...headOk(), url: "https://cdn.example.com/events" } as never)
    const send = createPlatformStreamingFetch()
    const moved = await send("https://api.example.com/events")
    expect([moved.url, moved.redirected]).toEqual(["https://cdn.example.com/events", true])
    const same = await send("https://cdn.example.com/events#part")
    expect([same.url, same.redirected]).toEqual(["https://cdn.example.com/events", false])
  })

  describe("acknowledgement", () => {
    const acks = () =>
      mockInvoke.mock.calls
        .filter(([command]) => command === "proxy_http_stream_ack")
        .map(([, args]) => (args as { bytes: number }).bytes)
    const block = (seq: number) =>
      fire({ kind: "chunk", seq, bodyBase64: encode("x".repeat(256 * 1024)) })
    const perThreshold = ACK_THRESHOLD_BYTES / (256 * 1024)

    it("costs a token stream no calls: the native window never fills (H08)", async () => {
      respondWithHead(headOk())
      const response = await createPlatformStreamingFetch()("https://api.example.com/events")
      const body = readAll(response)
      for (let seq = 0; seq < 200; seq += 1)
        fire({ kind: "chunk", seq, bodyBase64: encode("data: token\n\n") })
      fire({ kind: "end" })
      await body
      expect(acks()).toEqual([])
    })

    it("reports a fast reader's progress in one call per half window", async () => {
      respondWithHead(headOk())
      const response = await createPlatformStreamingFetch()("https://api.example.com/file")
      const reader = response.body!.getReader()
      for (let seq = 0; seq < perThreshold * 3; seq += 1) {
        block(seq)
        await reader.read()
      }
      const reported = acks()
      expect(reported.length).toBeLessThanOrEqual(3)
      // What is still unreported leaves the native window open.
      const received = perThreshold * 3 * 256 * 1024
      expect(received - reported.reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(
        ACK_THRESHOLD_BYTES
      )
    })

    it("reports what a slow reader takes from a full window in batches (N32)", async () => {
      respondWithHead(headOk())
      const response = await createPlatformStreamingFetch()("https://api.example.com/file")
      const reader = response.body!.getReader()
      const chunk = 1024
      const total = 2 * ACK_THRESHOLD_BYTES
      const bodyBase64 = encode("x".repeat(chunk))
      for (let seq = 0; seq < total / chunk; seq += 1) fire({ kind: "chunk", seq, bodyBase64 })

      let received = 0
      while (received < total) received += (await reader.read()).value!.byteLength

      const reported = acks()
      expect(reported.length).toBeGreaterThan(0)
      expect(reported.length).toBeLessThanOrEqual(ACK_THRESHOLD_BYTES / ACK_BATCH_BYTES + 1)
      // What is still unreported leaves the native window open.
      expect(total - reported.reduce((sum, bytes) => sum + bytes, 0)).toBeLessThanOrEqual(
        ACK_THRESHOLD_BYTES
      )
    })

    it("reports a batch that does not fill in time, and none once the stream is over", async () => {
      jest.useFakeTimers()
      try {
        respondWithHead(headOk())
        const response = await createPlatformStreamingFetch()("https://api.example.com/file")
        const reader = response.body!.getReader()
        const bodyBase64 = encode("x".repeat(1024))
        for (let seq = 0; seq < ACK_THRESHOLD_BYTES / 1024 + 8; seq += 1)
          fire({ kind: "chunk", seq, bodyBase64 })
        await reader.read()
        const before = acks().length
        await jest.advanceTimersByTimeAsync(ACK_MAX_DELAY_MS)
        expect(acks().length).toBe(before + 1)

        await reader.read()
        await reader.cancel()
        await jest.advanceTimersByTimeAsync(ACK_MAX_DELAY_MS)
        expect(acks().length).toBe(before + 1)
      } finally {
        jest.useRealTimers()
      }
    })

    it("stays under the window the native side pauses at", () => {
      const source = readFileSync(
        join(process.cwd(), "src-tauri/src/proxy_config/stream.rs"),
        "utf8"
      )
      const window = /const MAX_UNACKED_BYTES: u64 = (\d+) \* 1024 \* 1024;/.exec(source)?.[1]
      expect(Number(window) * 1024 * 1024).toBe(2 * ACK_THRESHOLD_BYTES)
    })
  })

  it("surfaces a mid-stream error through the body, after the chunks that did arrive", async () => {
    respondWithHead(headOk())
    const response = await createPlatformStreamingFetch()("https://api.example.com/events")

    const reader = response.body!.getReader()
    fire({ kind: "chunk", seq: 0, bodyBase64: encode("partial") })
    fire({ kind: "error", message: "read body failed: connection reset" })
    fire({ kind: "end" })

    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toBe("partial")
    await expect(reader.read()).rejects.toThrow("connection reset")
  })

  it("rejects when the native open fails", async () => {
    mockInvoke.mockImplementation((command: string) =>
      command === "proxy_http_stream_open"
        ? Promise.reject(new Error("request failed: dns error"))
        : Promise.resolve(true)
    )

    await expect(createPlatformStreamingFetch()("https://api.example.com/events")).rejects.toThrow(
      "Proxy stream failed: request failed: dns error"
    )
  })

  it("throws AbortError without opening when the signal is already aborted", async () => {
    respondWithHead(headOk())
    const controller = new AbortController()
    controller.abort()

    await expect(
      createPlatformStreamingFetch()("https://api.example.com/events", {
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it("cancels an open that has not answered yet", async () => {
    let refuse!: (reason: unknown) => void
    mockInvoke.mockImplementation((command: string) => {
      if (command === "proxy_http_stream_open")
        return new Promise((_resolve, reject) => (refuse = reject))
      return Promise.resolve(false)
    })
    const controller = new AbortController()
    const pending = createPlatformStreamingFetch()("https://api.example.com/events", {
      signal: controller.signal,
    })
    await new Promise((resolve) => setTimeout(resolve))
    controller.abort()
    expect(mockInvoke).toHaveBeenLastCalledWith("proxy_http_stream_cancel", {
      requestId: expect.any(String),
    })
    refuse("request cancelled")
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  })

  it("cancels the native stream and errors the body when the signal fires mid-stream", async () => {
    respondWithHead(headOk())
    const controller = new AbortController()
    const response = await createPlatformStreamingFetch()("https://api.example.com/events", {
      signal: controller.signal,
    })

    const reader = response.body!.getReader()
    fire({ kind: "chunk", seq: 0, bodyBase64: encode("one") })
    await reader.read()
    controller.abort()

    // A clean close here would read to the caller as "the server finished",
    // which is the opposite of what an abort means.
    await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" })
    expect(mockInvoke).toHaveBeenCalledWith("proxy_http_stream_cancel", {
      requestId: expect.any(String),
    })
  })

  it("cancels the native stream when the consumer cancels the body", async () => {
    respondWithHead(headOk())
    const response = await createPlatformStreamingFetch()("https://api.example.com/events")

    await response.body!.cancel()

    expect(mockInvoke).toHaveBeenCalledWith("proxy_http_stream_cancel", {
      requestId: expect.any(String),
    })
  })

  it.each([
    ["DELETE", 204],
    ["HEAD", 200],
  ])(
    "returns a null body for a %s answered %i, and releases the stream",
    async (method, status) => {
      respondWithHead({ requestId: "r", status, headers: {} })

      const response = await createPlatformStreamingFetch()("https://api.example.com/thing", {
        method,
      })

      expect(response.status).toBe(status)
      expect(response.body).toBeNull()
      // No body will ever arrive, so the native task must not stay parked.
      expect(mockInvoke).toHaveBeenCalledWith("proxy_http_stream_cancel", {
        requestId: expect.any(String),
      })
    }
  )

  it("forwards the body, timeouts and SSRF guard to the native command", async () => {
    respondWithHead(headOk())

    await createPlatformStreamingFetch()("https://api.example.com/ingest", {
      method: "POST",
      body: "hello",
      headers: { authorization: "Bearer token" },
      connectTimeout: 5_000,
      readTimeout: 60_000,
      blockPrivateHosts: true,
    })

    const [, args] = mockInvoke.mock.calls[0] as [string, { input: Record<string, unknown> }]
    expect(args.input).toMatchObject({
      method: "POST",
      bodyBase64: encode("hello"),
      connectTimeoutMs: 5_000,
      readTimeoutMs: 60_000,
      blockPrivate: true,
    })
    expect((args.input.headers as Record<string, string>).authorization).toBe("Bearer token")
  })

  it("refuses to let a caller set Proxy-Authorization", async () => {
    respondWithHead(headOk())

    await expect(
      createPlatformStreamingFetch()("https://api.example.com/events", {
        headers: { "proxy-authorization": "Basic abc" },
      })
    ).rejects.toThrow("Proxy-Authorization is reserved for the native proxy connector")
  })

  it("omits blockPrivate entirely when the guard is off", async () => {
    respondWithHead(headOk())

    await createPlatformStreamingFetch()("http://127.0.0.1:11434/api/pull")

    const [, args] = mockInvoke.mock.calls[0] as [string, { input: Record<string, unknown> }]
    // `Some(false)` and `None` are the same to Rust here, but sending the key
    // at all would make a future "default on" change silently ineffective.
    expect("blockPrivate" in args.input).toBe(false)
  })
})

describe("createPlatformStreamingFetch off Tauri", () => {
  it("delegates to the platform fetch, whose body already streams", async () => {
    mockIsTauri.mockReturnValue(false)
    const platformFetch = jest.fn().mockResolvedValue(new Response("hi", { status: 200 }))
    globalThis.fetch = platformFetch as unknown as typeof globalThis.fetch

    const response = await createPlatformStreamingFetch()("https://api.example.com/events")

    expect(await response.text()).toBe("hi")
    expect(mockInvoke).not.toHaveBeenCalled()
    expect(platformFetch).toHaveBeenCalled()
  })

  it("drops the native-only options rather than passing them to fetch", async () => {
    mockIsTauri.mockReturnValue(false)
    const platformFetch = jest.fn().mockResolvedValue(new Response("hi"))
    globalThis.fetch = platformFetch as unknown as typeof globalThis.fetch

    await createPlatformStreamingFetch()("https://api.example.com/events", {
      readTimeout: 1_000,
      blockPrivateHosts: true,
      method: "POST",
      body: "x",
    })

    const [, init] = platformFetch.mock.calls[0] as [unknown, RequestInit]
    expect(init).not.toHaveProperty("readTimeout")
    expect(init).not.toHaveProperty("blockPrivateHosts")
    expect(init.method).toBe("POST")
  })

  it("fails a body that goes silent for the read timeout, not one read slowly", async () => {
    mockIsTauri.mockReturnValue(false)
    const cancelled = jest.fn()
    const platformFetch = jest.fn(async () => {
      let sent = 0
      const body = new ReadableStream<Uint8Array>({
        // Two chunks at once, then silence.
        pull: (controller) =>
          sent++ < 2 ? controller.enqueue(new TextEncoder().encode("x")) : new Promise(() => {}),
        cancel: cancelled,
      })
      return new Response(body)
    })
    globalThis.fetch = platformFetch as unknown as typeof globalThis.fetch

    const response = await createPlatformStreamingFetch()("https://api.example.com/events", {
      readTimeout: 20,
    })
    const reader = response.body!.getReader()
    await reader.read()
    // The consumer pauses for longer than the limit; the server did not.
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect((await reader.read()).done).toBe(false)
    await expect(reader.read()).rejects.toThrow("went silent")
    expect(cancelled).toHaveBeenCalled()
  })

  it("passes on a 204 although Chromium gives it a body", async () => {
    mockIsTauri.mockReturnValue(false)
    const cancelled = jest.fn()
    const source = Object.defineProperty(new Response(null, { status: 204 }), "body", {
      value: new ReadableStream({ cancel: cancelled }),
    })
    globalThis.fetch = jest.fn(async () => source) as unknown as typeof globalThis.fetch

    const response = await createPlatformStreamingFetch()("https://api.example.com/done", {
      method: "POST",
      readTimeout: 1_000,
    })

    expect(response.status).toBe(204)
    expect(response.body).toBeNull()
    expect(cancelled).toHaveBeenCalled()
  })

  it("honours the injected shell probe instead of the ambient one", async () => {
    mockIsTauri.mockReturnValue(true)
    const platformFetch = jest.fn().mockResolvedValue(new Response("browser"))
    globalThis.fetch = platformFetch as unknown as typeof globalThis.fetch

    const response = await createPlatformStreamingFetch({ isTauri: () => false })(
      "https://api.example.com/events"
    )

    expect(await response.text()).toBe("browser")
  })
})

describe("platform streaming fetch operation instrumentation (F04)", () => {
  it("records stream open and body completion / mid-stream error separately", async () => {
    const { getOperationPerformanceRecorder } = await import("@/lib/perf/operation-performance")
    Object.defineProperty(globalThis, "window", {
      value: globalThis.window ?? {
        localStorage: { getItem: () => null, setItem: () => {} },
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      configurable: true,
      writable: true,
    })
    const recorder = getOperationPerformanceRecorder()
    recorder.updateSettings({ enabled: true, groups: { network: true } })
    recorder.clear()
    try {
      respondWithHead(headOk({ "content-type": "text/event-stream" }))
      const streamFetch = createPlatformStreamingFetch({ isTauri: () => true })
      const response = await streamFetch("https://stream.test/events")
      expect(
        recorder.getSnapshot().rows.find((r) => r.name === "network.stream.open")
      ).toMatchObject({ count: 1, errors: 0, inFlight: 0 })
      expect(
        recorder.getSnapshot().rows.find((r) => r.name === "network.stream.body")
      ).toMatchObject({ count: 0, inFlight: 1 })

      const reading = readAll(response)
      fire({ kind: "chunk", seq: 0, bodyBase64: encode("data: hi\n\n") })
      fire({ kind: "end" })
      await expect(reading).resolves.toBe("data: hi\n\n")
      expect(
        recorder.getSnapshot().rows.find((r) => r.name === "network.stream.body")
      ).toMatchObject({ count: 1, errors: 0, inFlight: 0 })

      // Mid-stream failure after HTTP 200 head: stream.open succeeded, stream.body counts as error.
      respondWithHead(headOk({ "content-type": "text/event-stream" }))
      const failingRes = await streamFetch("https://stream.test/events-cut")
      const failingRead = readAll(failingRes)
      fire({ kind: "chunk", seq: 0, bodyBase64: encode("data: part\n\n") })
      fire({ kind: "error", message: "upstream reset mid-stream" })
      fire({ kind: "end" })
      await expect(failingRead).rejects.toThrow("upstream reset mid-stream")
      expect(
        recorder.getSnapshot().rows.find((r) => r.name === "network.stream.open")
      ).toMatchObject({ count: 2, errors: 0, inFlight: 0 })
      expect(
        recorder.getSnapshot().rows.find((r) => r.name === "network.stream.body")
      ).toMatchObject({ count: 2, errors: 1, inFlight: 0 })
    } finally {
      recorder.setEnabled(false)
      recorder.clear()
    }
  })
})
