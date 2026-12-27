import {
  classifyHttpResponseOutcome,
  createPlatformFetch,
  instrumentHttpFetch,
  platformFetchKind,
  unwrapInstrumentedFetch,
  reachesNonCorsHosts,
  PlatformFetchUnavailableError,
} from "./platform-fetch"
import { setResponseTimingMeta } from "./proxy-fetch"
import { getOperationPerformanceRecorder } from "@/lib/perf/operation-performance"

const detectPlatform = jest.fn<string, []>()
const getCapacitorHttp = jest.fn<unknown, []>()
const createProxyFetch = jest.fn()

jest.mock("@/lib/platform/detect", () => ({
  detectPlatform: () => detectPlatform(),
}))
jest.mock("@/lib/connectivity/capacitor-http", () => ({
  ...jest.requireActual("@/lib/connectivity/capacitor-http"),
  getCapacitorHttp: () => getCapacitorHttp(),
}))
jest.mock("@/lib/network/proxy-fetch", () => ({
  ...jest.requireActual("@/lib/network/proxy-fetch"),
  createProxyFetch: () => createProxyFetch(),
}))

beforeEach(() => {
  detectPlatform.mockReturnValue("web")
  getCapacitorHttp.mockReturnValue(null)
  createProxyFetch.mockReset()
  const recorder = getOperationPerformanceRecorder()
  recorder.setEnabled(false)
  recorder.clear()
})

describe("platformFetchKind", () => {
  it("routes the desktop shell through the native proxy bridge", () => {
    detectPlatform.mockReturnValue("tauri")
    expect(platformFetchKind()).toBe("tauri")
    expect(reachesNonCorsHosts()).toBe(true)
  })

  it("only claims the Capacitor path when the native plugin is actually present", () => {
    detectPlatform.mockReturnValue("mobile")
    // A mobile *web* build reports the platform without having the bridge.
    expect(platformFetchKind()).toBe("browser")
    getCapacitorHttp.mockReturnValue({ request: jest.fn() })
    expect(platformFetchKind()).toBe("capacitor")
  })

  it("admits that the browser is at the mercy of the target's CORS policy", () => {
    expect(platformFetchKind()).toBe("browser")
    expect(reachesNonCorsHosts()).toBe(false)
  })
})

describe("createPlatformFetch", () => {
  it("refuses strict policy on browser and Capacitor before invoking a network implementation", async () => {
    const nativeRequest = jest.fn()
    getCapacitorHttp.mockReturnValue({ request: nativeRequest })
    const browserFetch = jest.spyOn(globalThis, "fetch")
    try {
      for (const kind of ["browser", "capacitor"] as const) {
        await expect(
          createPlatformFetch({ kind })("https://files.test/secret", {
            downloadPolicy: { allowedOrigins: ["https://files.test"], maxBytes: 4 },
          })
        ).rejects.toThrow("download_policy_unsupported")
      }
      expect(nativeRequest).not.toHaveBeenCalled()
      expect(browserFetch).not.toHaveBeenCalled()
    } finally {
      browserFetch.mockRestore()
    }
  })

  it("passes strict policy through the desktop platform wrapper", async () => {
    const proxied = jest.fn(async () => new Response("data"))
    createProxyFetch.mockReturnValue(proxied)
    const downloadPolicy = { allowedOrigins: ["https://files.test"], maxBytes: 4 }
    await createPlatformFetch({ kind: "tauri" })("https://files.test/data", {
      binaryResponse: true,
      downloadPolicy,
    })
    expect(proxied).toHaveBeenCalledWith("https://files.test/data", { downloadPolicy })
  })
  it("sends a JSON body through the Capacitor bridge as text", async () => {
    const request = jest.fn().mockResolvedValue({
      data: '{"ok":true}',
      status: 200,
      headers: { "content-type": "application/json" },
      url: "https://diag.test/v1/groups",
    })
    getCapacitorHttp.mockReturnValue({ request })
    const platformFetch = createPlatformFetch({ kind: "capacitor" })

    const response = await platformFetch("https://diag.test/v1/groups", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "resolved" }),
    })

    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ method: "POST", data: '{"status":"resolved"}' })
    )
    await expect(response.json()).resolves.toEqual({ ok: true })
  })

  it("base64-encodes a binary body the native bridge could not otherwise carry", async () => {
    const request = jest.fn().mockResolvedValue({
      data: "{}",
      status: 201,
      headers: {},
      url: "https://diag.test/v1/incidents/x/parts/1",
    })
    getCapacitorHttp.mockReturnValue({ request })
    const platformFetch = createPlatformFetch({ kind: "capacitor" })

    await platformFetch("https://diag.test/v1/incidents/x/parts/1", {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array([0, 1, 2, 253]),
    })

    // Without this the artifact would arrive as "[object ArrayBuffer]".
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ data: "AAEC/Q==", dataType: "file" })
    )
  })

  it("preserves untyped binary bytes instead of decoding them as UTF-8", async () => {
    const request = jest.fn().mockResolvedValue({ data: "", status: 200, headers: {} })
    getCapacitorHttp.mockReturnValue({ request })
    await createPlatformFetch({ kind: "capacitor" })("https://diag.test/upload", {
      method: "POST",
      body: new Uint8Array([0, 255, 128]),
    })
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        data: "AP+A",
        dataType: "file",
        headers: expect.objectContaining({ "content-type": "application/octet-stream" }),
      })
    )
  })

  it("does not dispatch an already-aborted native request", async () => {
    const request = jest.fn()
    getCapacitorHttp.mockReturnValue({ request })
    const controller = new AbortController()
    controller.abort()
    await expect(
      createPlatformFetch({ kind: "capacitor" })("https://diag.test/upload", {
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(request).not.toHaveBeenCalled()
  })

  it("rejects on cancellation and ignores a late native response", async () => {
    let resolve!: (response: unknown) => void
    const request = jest.fn(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    getCapacitorHttp.mockReturnValue({ request })
    const controller = new AbortController()
    const pending = createPlatformFetch({ kind: "capacitor" })("https://diag.test/upload", {
      signal: controller.signal,
    })
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" })
    await new Promise((done) => setTimeout(done, 0))
    controller.abort()
    await rejected
    resolve({ status: 200, data: "late", headers: {} })
  })

  it("asks the Capacitor bridge for base64 and decodes it when the body is binary", async () => {
    const request = jest.fn().mockResolvedValue({
      data: "AAEC/Q==",
      status: 200,
      headers: { "content-type": "video/mp4" },
      url: "https://cdn.test/v.mp4",
    })
    getCapacitorHttp.mockReturnValue({ request })
    const clock = jest.spyOn(performance, "now").mockReturnValue(0)
    const platformFetch = createPlatformFetch({ kind: "capacitor" })

    const response = await platformFetch("https://cdn.test/v.mp4", {
      binaryResponse: true,
      timeout: 600_000,
    })

    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        responseType: "blob",
        connectTimeout: 600_000,
        readTimeout: 600_000,
      })
    )
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([0, 1, 2, 253])
    clock.mockRestore()
  })

  it("keeps the 30 s text defaults when the caller asks for neither", async () => {
    const request = jest.fn().mockResolvedValue({ data: "{}", status: 200, headers: {}, url: "" })
    getCapacitorHttp.mockReturnValue({ request })
    const clock = jest.spyOn(performance, "now").mockReturnValue(0)
    await createPlatformFetch({ kind: "capacitor" })("https://diag.test/v1/groups")
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ responseType: "text", connectTimeout: 30_000, readTimeout: 30_000 })
    )
    clock.mockRestore()
  })

  it("spends one budget on encoding the body and sending it (S09)", async () => {
    const request = jest.fn().mockResolvedValue({ data: "{}", status: 200, headers: {}, url: "" })
    getCapacitorHttp.mockReturnValue({ request })
    let now = 0
    const clock = jest.spyOn(performance, "now").mockImplementation(() => now)
    const encode = (ms: number) => () => {
      now += ms
      return Promise.resolve(new ArrayBuffer(1))
    }
    const encoding = jest.spyOn(Request.prototype, "arrayBuffer")
    const upload = () =>
      createPlatformFetch({ kind: "capacitor" })("https://diag.test/upload", {
        method: "POST",
        body: new Uint8Array(1),
        timeout: 1_000,
      })
    try {
      encoding.mockImplementationOnce(encode(400))
      await upload()
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({ connectTimeout: 600, readTimeout: 600 })
      )
      // Nothing is sent once the time is used up: the caller already gave up on it.
      request.mockClear()
      encoding.mockImplementationOnce(encode(1_000))
      await expect(upload()).rejects.toMatchObject({ name: "TimeoutError" })
      expect(request).not.toHaveBeenCalled()
    } finally {
      encoding.mockRestore()
      clock.mockRestore()
    }
  })

  it("passes the timeout to the desktop bridge and drops the binary hint", async () => {
    const proxied = jest.fn().mockResolvedValue(new Response("{}", { status: 200 }))
    createProxyFetch.mockReturnValue(proxied)
    await createPlatformFetch({ kind: "tauri" })("https://cdn.test/v.mp4", {
      timeout: 600_000,
      binaryResponse: true,
    })
    expect(proxied).toHaveBeenCalledWith("https://cdn.test/v.mp4", { timeout: 600_000 })
  })

  it("forwards the private-host block to the desktop bridge", async () => {
    const proxied = jest.fn().mockResolvedValue(new Response("{}", { status: 200 }))
    createProxyFetch.mockReturnValue(proxied)
    await createPlatformFetch({ kind: "tauri" })("https://example.com/", {
      blockPrivateHosts: true,
    })
    expect(proxied).toHaveBeenCalledWith("https://example.com/", { blockPrivateHosts: true })
  })

  it("never hands a body to a status that forbids one", async () => {
    const request = jest.fn().mockResolvedValue({
      data: "",
      status: 204,
      headers: {},
      url: "https://diag.test/v1/incidents/x",
    })
    getCapacitorHttp.mockReturnValue({ request })
    const platformFetch = createPlatformFetch({ kind: "capacitor" })

    // `new Response("", {status: 204})` throws; an empty string is still a body.
    const response = await platformFetch("https://diag.test/v1/incidents/x", { method: "DELETE" })
    expect(response.status).toBe(204)
    expect(response.body).toBeNull()
  })

  it("reports a missing native bridge as its own error type", async () => {
    getCapacitorHttp.mockReturnValue(null)
    const platformFetch = createPlatformFetch({ kind: "capacitor" })
    await expect(platformFetch("https://diag.test/v1/groups")).rejects.toBeInstanceOf(
      PlatformFetchUnavailableError
    )
  })

  it("builds the proxied fetch once rather than per request on desktop", async () => {
    const proxied = jest.fn().mockResolvedValue(new Response("{}", { status: 200 }))
    createProxyFetch.mockReturnValue(proxied)
    const platformFetch = createPlatformFetch({ kind: "tauri" })

    await platformFetch("https://diag.test/v1/groups")
    await platformFetch("https://diag.test/v1/incidents")

    expect(createProxyFetch).toHaveBeenCalledTimes(1)
    expect(proxied).toHaveBeenCalledTimes(2)
  })

  it("forwards disableRedirects on manual/error redirects, attaches response.url, and rejects 3xx on redirect:'error' on Capacitor", async () => {
    const request = jest.fn().mockResolvedValue({
      status: 302,
      headers: { location: "https://cdn.test/next" },
      data: "",
      url: "https://diag.test/start",
    })
    getCapacitorHttp.mockReturnValue({ request })
    const platformFetch = createPlatformFetch({ kind: "capacitor" })

    const manualRes = await platformFetch("https://diag.test/start", { redirect: "manual" })
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ disableRedirects: true }))
    expect(manualRes.status).toBe(302)
    expect(manualRes.url).toBe("https://diag.test/start")

    await expect(
      platformFetch("https://diag.test/start", { redirect: "error" })
    ).rejects.toBeInstanceOf(TypeError)
  })

  it.each([
    [300, false],
    [304, false],
    [302, true],
    [307, true],
  ])("treats a %i as a redirect only when Fetch does (N44)", async (status, redirects) => {
    getCapacitorHttp.mockReturnValue({
      request: jest.fn().mockResolvedValue({ status, headers: {}, data: "", url: "" }),
    })
    const answer = createPlatformFetch({ kind: "capacitor" })("https://diag.test/feed", {
      redirect: "error",
      headers: { "if-none-match": '"v1"' },
    })
    if (redirects) await expect(answer).rejects.toBeInstanceOf(TypeError)
    else await expect(answer).resolves.toMatchObject({ status })
  })
})

describe("platform fetch operation measurements (F01)", () => {
  const enableNetworkCollection = () => {
    const recorder = getOperationPerformanceRecorder()
    // Ensure Node test environment counts as browser-capable for the singleton recorder.
    Object.defineProperty(globalThis, "window", {
      value: globalThis.window ?? {
        localStorage: {
          getItem: () => null,
          setItem: () => {},
        },
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      configurable: true,
      writable: true,
    })
    recorder.updateSettings({ enabled: true, groups: { network: true } })
    recorder.clear()
    return recorder
  }

  it.each(["browser", "tauri", "capacitor"] as const)(
    "preserves request and original promise identity when collection is off on %s",
    async (kind) => {
      const response = new Response("private response", { status: 200 })
      const pending = Promise.resolve(response)
      const implementation = jest.fn(() => pending)
      const controller = new AbortController()
      const init = {
        method: "POST",
        credentials: "include" as const,
        signal: controller.signal,
        headers: { Authorization: "Bearer private-token" },
        body: "private body",
      }
      const input = new Request("https://private.test/path?secret=token")
      const platformFetch = createPlatformFetch({
        kind,
        browser: implementation,
        proxied: implementation,
        capacitor: implementation,
      })

      expect(platformFetch(input, init)).toBe(pending)
      expect(implementation).toHaveBeenCalledWith(input, init)
      expect(await pending).toBe(response)
      expect(response.bodyUsed).toBe(false)
    }
  )

  it("classifies 2xx and 304 Not Modified as success, and 4xx/5xx as error", () => {
    expect(classifyHttpResponseOutcome({ status: 200 })).toBe("success")
    expect(classifyHttpResponseOutcome({ status: 204 })).toBe("success")
    expect(classifyHttpResponseOutcome({ status: 304 })).toBe("success")
    expect(classifyHttpResponseOutcome({ status: 302 })).toBe("success")
    expect(classifyHttpResponseOutcome({ status: 404 })).toBe("error")
    expect(classifyHttpResponseOutcome({ status: 500 })).toBe("error")
  })

  it("separates browser headers arrival from body completion and catches HTTP 200 mid-body failures", async () => {
    const recorder = enableNetworkCollection()

    // 1. Successful delayed body: headers settles immediately; fetch settles only after body read completes.
    let pushChunk!: (chunk: Uint8Array) => void
    let closeBody!: () => void
    const delayedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        pushChunk = (chunk) => controller.enqueue(chunk)
        closeBody = () => controller.close()
      },
    })
    const browserFetch = createPlatformFetch({
      kind: "browser",
      browser: async () => new Response(delayedStream, { status: 200 }),
    })
    const response = await browserFetch("https://private.test/data")
    const headersRowAfterHead = recorder
      .getSnapshot()
      .rows.find((r) => r.name === "network.browser.headers")!
    const bodyRowAfterHead = recorder
      .getSnapshot()
      .rows.find((r) => r.name === "network.browser.fetch")!
    expect(headersRowAfterHead).toMatchObject({ count: 1, errors: 0, inFlight: 0 })
    expect(bodyRowAfterHead).toMatchObject({ count: 0, inFlight: 1 })

    const reading = response.text()
    pushChunk(new TextEncoder().encode("hello"))
    closeBody()
    await expect(reading).resolves.toBe("hello")

    const bodyRowAfterRead = recorder
      .getSnapshot()
      .rows.find((r) => r.name === "network.browser.fetch")!
    expect(bodyRowAfterRead).toMatchObject({ count: 1, errors: 0, inFlight: 0 })

    // 2. HTTP 200 followed by mid-body read failure: headers succeeded, body completion counts as error.
    const failingStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError("terminated mid-body"))
      },
    })
    const failingFetch = createPlatformFetch({
      kind: "browser",
      browser: async () => new Response(failingStream, { status: 200 }),
    })
    const badRes = await failingFetch("https://private.test/cut")
    await expect(badRes.text()).rejects.toThrow("terminated mid-body")
    expect(
      recorder.getSnapshot().rows.find((r) => r.name === "network.browser.headers")
    ).toMatchObject({ count: 2, errors: 0 })
    expect(
      recorder.getSnapshot().rows.find((r) => r.name === "network.browser.fetch")
    ).toMatchObject({ count: 2, errors: 1, inFlight: 0 })

    // 3. HTTP 304 Not Modified settles both headers and body immediately as success (0 new errors).
    const notModifiedFetch = createPlatformFetch({
      kind: "browser",
      browser: async () => new Response(null, { status: 304 }),
    })
    await notModifiedFetch("https://private.test/etag")
    expect(
      recorder.getSnapshot().rows.find((r) => r.name === "network.browser.headers")
    ).toMatchObject({ count: 3, errors: 0 })
    expect(
      recorder.getSnapshot().rows.find((r) => r.name === "network.browser.fetch")
    ).toMatchObject({ count: 3, errors: 1, inFlight: 0 })
  })

  it("classifies opaqueredirect as success and preserves redirected/url/lazy pull/clone semantics (F01)", async () => {
    expect(classifyHttpResponseOutcome({ status: 0, type: "opaqueredirect" })).toBe("success")

    const recorder = enableNetworkCollection()
    let pulls = 0
    const encoder = new TextEncoder()
    const lazyStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1
          if (pulls === 1) {
            controller.enqueue(encoder.encode("hello "))
          } else {
            controller.enqueue(encoder.encode("world"))
            controller.close()
          }
        },
      },
      { highWaterMark: 0 }
    )
    const raw = new Response(lazyStream, { status: 200 })
    Object.defineProperty(raw, "url", { value: "https://private.test/final" })
    Object.defineProperty(raw, "redirected", { value: true })

    const browserFetch = createPlatformFetch({
      kind: "browser",
      browser: async () => raw,
    })

    const res = await browserFetch("https://private.test/start")
    // highWaterMark: 0 prevents eager pull / reader lock before caller reads the body.
    await Promise.resolve()
    expect(pulls).toBe(0)
    expect(raw.body?.locked).toBe(false)
    expect(res.url).toBe("https://private.test/final")
    expect(res.redirected).toBe(true)

    const clone = res.clone()
    const [a, b] = await Promise.all([res.text(), clone.text()])
    expect(a).toBe("hello world")
    expect(b).toBe("hello world")
    expect(
      recorder.getSnapshot().rows.find((r) => r.name === "network.browser.fetch")
    ).toMatchObject({ count: 1, errors: 0, cancelled: 0, inFlight: 0 })
  })

  it("handles already-aborted and mid-body abort signals, plus active-collection rejects/throws (F01)", async () => {
    const recorder = enableNetworkCollection()

    // Already-aborted signal settles immediately as cancelled without leaking inFlight.
    const preAborted = new AbortController()
    preAborted.abort()
    const preAbortedFetch = createPlatformFetch({
      kind: "browser",
      browser: async () => new Response(new ReadableStream<Uint8Array>({}), { status: 200 }),
    })
    await preAbortedFetch("https://private.test/pre-aborted", { signal: preAborted.signal })
    expect(
      recorder.getSnapshot().rows.find((r) => r.name === "network.browser.fetch")
    ).toMatchObject({ count: 1, cancelled: 1, errors: 0, inFlight: 0 })

    // Mid-body abort settles as cancelled with inFlight back to 0.
    const midAbort = new AbortController()
    const stalledFetch = createPlatformFetch({
      kind: "browser",
      browser: async () => new Response(new ReadableStream<Uint8Array>({}), { status: 200 }),
    })
    await stalledFetch("https://private.test/stalled", { signal: midAbort.signal })
    expect(
      recorder.getSnapshot().rows.find((r) => r.name === "network.browser.fetch")?.inFlight
    ).toBe(1)
    midAbort.abort()
    expect(
      recorder.getSnapshot().rows.find((r) => r.name === "network.browser.fetch")
    ).toMatchObject({ count: 2, cancelled: 2, errors: 0, inFlight: 0 })

    // Buffered Tauri rejection records errors on both headers and body operations.
    const failingTauri = createPlatformFetch({
      kind: "tauri",
      proxied: () => Promise.reject(new Error("proxy down")),
    })
    await expect(failingTauri("https://private.test/down")).rejects.toThrow("proxy down")
    expect(
      recorder.getSnapshot().rows.find((r) => r.name === "network.tauri.headers")
    ).toMatchObject({ count: 1, errors: 1, samples: 0 })
    expect(recorder.getSnapshot().rows.find((r) => r.name === "network.tauri.fetch")).toMatchObject(
      { count: 1, errors: 1, inFlight: 0 }
    )

    // Synchronous throw on buffered Tauri records cancelled on AbortError for both ops.
    const syncAbortTauri = createPlatformFetch({
      kind: "tauri",
      proxied: () => {
        throw new DOMException("aborted", "AbortError")
      },
    })
    expect(() => syncAbortTauri("https://private.test/sync-abort")).toThrow("aborted")
    expect(
      recorder.getSnapshot().rows.find((r) => r.name === "network.tauri.headers")
    ).toMatchObject({ count: 2, errors: 1, cancelled: 1, samples: 0 })
    expect(recorder.getSnapshot().rows.find((r) => r.name === "network.tauri.fetch")).toMatchObject(
      { count: 2, errors: 1, cancelled: 1, inFlight: 0 }
    )
  })

  it("does not fabricate 100% error rate on network.capacitor.headers and unwraps nested instrumentHttpFetch (R03, R07)", async () => {
    const recorder = enableNetworkCollection()
    const failingCap = createPlatformFetch({
      kind: "capacitor",
      capacitor: () => Promise.reject(new Error("mobile offline")),
    })
    await expect(failingCap("https://private.test/mobile")).rejects.toThrow("mobile offline")
    expect(
      recorder.getSnapshot().rows.find((r) => r.name === "network.capacitor.headers")
    ).toMatchObject({ count: 0, errors: 0 })
    expect(
      recorder.getSnapshot().rows.find((r) => r.name === "network.capacitor.fetch")
    ).toMatchObject({ count: 1, errors: 1, inFlight: 0 })

    // Re-wrapping an instrumented fetch via unwrapInstrumentedFetch records only the outer pair (no double-count).
    const rawBrowser = createPlatformFetch({
      kind: "browser",
      browser: async () => new Response("ok", { status: 200 }),
    })
    const unwrapped = unwrapInstrumentedFetch(rawBrowser)
    expect(unwrapped.buffered).toBe(false)
    const providerFetch = instrumentHttpFetch(
      "network.provider.headers",
      "network.provider.fetch",
      unwrapped.fetch,
      { buffered: unwrapped.buffered, reportsHeadersTiming: unwrapped.reportsHeadersTiming }
    )
    const res = await providerFetch("https://private.test/provider")
    await res.text()
    expect(recorder.getSnapshot().rows.find((r) => r.name === "network.browser.fetch")?.count).toBe(
      0
    )
    expect(
      recorder.getSnapshot().rows.find((r) => r.name === "network.provider.fetch")
    ).toMatchObject({ count: 1, errors: 0, inFlight: 0 })
  })

  it("records native headers duration alongside body completion on Tauri and classifies 304 as success", async () => {
    const recorder = enableNetworkCollection()
    const tauriFetch = createPlatformFetch({
      kind: "tauri",
      proxied: async () => {
        const res = new Response(null, { status: 304 })
        setResponseTimingMeta(res, { headersMs: 18 })
        return res
      },
    })
    await tauriFetch("https://private.test/etag")
    expect(
      recorder.getSnapshot().rows.find((r) => r.name === "network.tauri.headers")
    ).toMatchObject({ count: 1, errors: 0, lastMs: 18 })
    expect(recorder.getSnapshot().rows.find((r) => r.name === "network.tauri.fetch")).toMatchObject(
      { count: 1, errors: 0, inFlight: 0 }
    )
  })

  it.each([new Error("network failure"), new DOMException("cancelled", "AbortError")])(
    "preserves rejected promise and original error %s",
    async (error) => {
      const pending = Promise.reject(error)
      const platformFetch = createPlatformFetch({ kind: "browser", browser: () => pending })
      expect(platformFetch("https://private.test")).toBe(pending)
      await expect(pending).rejects.toBe(error)
    }
  )

  it("preserves synchronous transport errors", () => {
    const error = new Error("synchronous failure")
    const platformFetch = createPlatformFetch({
      kind: "tauri",
      proxied: () => {
        throw error
      },
    })
    expect(() => platformFetch("https://private.test")).toThrow(error)
  })

  it("keeps browser option filtering and original cancellation signal", async () => {
    const originalFetch = global.fetch
    const response = new Response("ok")
    const pending = Promise.resolve(response)
    const fetchMock = jest.fn(() => pending)
    global.fetch = fetchMock
    const controller = new AbortController()
    try {
      const result = createPlatformFetch({ kind: "browser" })("https://private.test", {
        timeout: 100,
        binaryResponse: true,
        blockPrivateHosts: true,
        credentials: "include",
        signal: controller.signal,
      })
      expect(result).toBe(pending)
      expect(fetchMock).toHaveBeenCalledWith("https://private.test", {
        credentials: "include",
        signal: controller.signal,
      })
      expect(await result).toBe(response)
    } finally {
      global.fetch = originalFetch
    }
  })
})
