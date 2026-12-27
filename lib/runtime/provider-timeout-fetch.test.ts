import { getResponseTimingMeta, setResponseTimingMeta } from "@/lib/network/proxy-fetch"
import { ProviderTimeoutError, withProviderTimeouts } from "@/lib/runtime/provider-timeout-fetch"

function streamResponse(chunks: Array<Uint8Array | "hang" | "close">): Response {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (chunk === "hang") return // never enqueue, never close
        if (chunk === "close") {
          controller.close()
          return
        }
        controller.enqueue(chunk)
        // Yield so the wrapping reader's pull loop actually runs per chunk.
        await new Promise((r) => setTimeout(r, 1))
      }
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { "x-test": "1" } })
}

const fetchReturning = (response: Response | Promise<Response>): typeof fetch =>
  (() => Promise.resolve(response)) as typeof fetch

const hangingFetch = (() => new Promise<Response>(() => undefined)) as typeof fetch

async function drain(response: Response): Promise<string> {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let out = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return out
    out += decoder.decode(value)
  }
}

describe("withProviderTimeouts", () => {
  it("passes a normal streaming response through untouched", async () => {
    const wrapped = withProviderTimeouts(
      fetchReturning(
        streamResponse([new TextEncoder().encode("he"), new TextEncoder().encode("llo"), "close"])
      ),
      { headersMs: 200, chunkMs: 200 }
    )
    const res = await wrapped("https://api.test/v1", {})
    expect(res.status).toBe(200)
    expect(res.headers.get("x-test")).toBe("1")
    expect(await drain(res)).toBe("hello")
  })

  it("fails with kind=headers when response headers never arrive", async () => {
    const wrapped = withProviderTimeouts(hangingFetch, { headersMs: 30, chunkMs: false })
    await expect(wrapped("https://api.test/v1", {})).rejects.toMatchObject({
      name: "ProviderTimeoutError",
      kind: "headers",
      timeoutMs: 30,
    })
  })

  it("fails with kind=idle-chunk when the body stalls between chunks", async () => {
    const wrapped = withProviderTimeouts(
      fetchReturning(streamResponse([new TextEncoder().encode("first"), "hang"])),
      { headersMs: 200, chunkMs: 30 }
    )
    const res = await wrapped("https://api.test/v1", {})
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    await expect(reader.read()).rejects.toMatchObject({
      name: "ProviderTimeoutError",
      kind: "idle-chunk",
    } satisfies Partial<ProviderTimeoutError>)
  })

  it("respects headersMs:false — a hung request stays pending until caller aborts", async () => {
    const wrapped = withProviderTimeouts(hangingFetch, { headersMs: false, chunkMs: false })
    const ctrl = new AbortController()
    const pending = wrapped("https://api.test/v1", { signal: ctrl.signal })
    setTimeout(() => ctrl.abort(), 20)
    await expect(pending).rejects.toThrow()
  })

  it("respects chunkMs:false — a stalled body just stays open", async () => {
    const wrapped = withProviderTimeouts(
      fetchReturning(streamResponse([new TextEncoder().encode("x"), "hang"])),
      { headersMs: 100, chunkMs: false }
    )
    const res = await wrapped("https://api.test/v1", {})
    const reader = res.body!.getReader()
    await reader.read()
    const result = await Promise.race([
      reader.read().then(() => "settled"),
      new Promise<string>((r) => setTimeout(() => r("pending"), 60)),
    ])
    expect(result).toBe("pending")
    await reader.cancel()
  })

  it("forwards a caller abort during the headers wait", async () => {
    const wrapped = withProviderTimeouts(hangingFetch, { headersMs: 10_000 })
    const ctrl = new AbortController()
    const pending = wrapped("https://api.test/v1", { signal: ctrl.signal })
    setTimeout(() => ctrl.abort(new Error("user abort")), 10)
    await expect(pending).rejects.toThrow("user abort")
  })

  it("handles a null-body response without wrapping", async () => {
    const wrapped = withProviderTimeouts(fetchReturning(new Response(null, { status: 204 })), {
      headersMs: 100,
      chunkMs: 30,
    })
    const res = await wrapped("https://api.test/v1", {})
    expect(res.status).toBe(204)
    expect(res.body).toBeNull()
  })

  it("surfaces a fetch rejection as-is", async () => {
    const boom = new TypeError("socket hangup")
    const wrapped = withProviderTimeouts((() => Promise.reject(boom)) as typeof fetch, {
      headersMs: 200,
    })
    await expect(wrapped("https://api.test/v1", {})).rejects.toBe(boom)
  })

  it("rejects immediately without calling fetchImpl when caller signal is already aborted", async () => {
    const fetchImpl = jest.fn(() => Promise.resolve(new Response("ok")))
    const wrapped = withProviderTimeouts(fetchImpl as unknown as typeof fetch, {
      headersMs: 200,
      chunkMs: 200,
    })
    const ctrl = new AbortController()
    ctrl.abort(new Error("already cancelled"))

    await expect(wrapped("https://api.test/v1", { signal: ctrl.signal })).rejects.toThrow(
      "already cancelled"
    )
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("keeps forwarding caller abort to the inner fetch and body reader after headers arrive", async () => {
    let innerSignal: AbortSignal | undefined
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      innerSignal = init?.signal ?? undefined
      return streamResponse([new TextEncoder().encode("first"), "hang"])
    }) as typeof fetch

    const wrapped = withProviderTimeouts(fetchImpl, { headersMs: 5_000, chunkMs: 5_000 })
    const ctrl = new AbortController()
    const res = await wrapped("https://api.test/v1", { signal: ctrl.signal })
    const reader = res.body!.getReader()
    expect((await reader.read()).done).toBe(false)

    const stalledRead = reader.read()
    ctrl.abort(new Error("stop mid-body"))

    await expect(stalledRead).rejects.toThrow("stop mid-body")
    expect(innerSignal?.aborted).toBe(true)
  })

  it("forwards caller abort during response.text() even when chunkMs is false", async () => {
    let innerSignal: AbortSignal | undefined
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      innerSignal = init?.signal ?? undefined
      return streamResponse([new TextEncoder().encode('{"partial":'), "hang"])
    }) as typeof fetch

    const wrapped = withProviderTimeouts(fetchImpl, { headersMs: 5_000, chunkMs: false })
    const ctrl = new AbortController()
    const res = await wrapped("https://api.test/v1", { signal: ctrl.signal })
    const reading = res.text()
    await new Promise((r) => setTimeout(r, 10))

    ctrl.abort(new Error("stop json body"))

    await expect(reading).rejects.toThrow("stop json body")
    expect(innerSignal?.aborted).toBe(true)
  })

  describe("a signal that comes with the Request (N27)", () => {
    const url = "https://api.test/v1"

    it("is checked before anything is sent, unless init replaces it", async () => {
      const fetchImpl = jest.fn(async () => new Response("ok"))
      const wrapped = withProviderTimeouts(fetchImpl as unknown as typeof fetch)
      const cancelled = new Request(url, { signal: AbortSignal.abort(new Error("cancelled")) })

      await expect(wrapped(cancelled)).rejects.toThrow("cancelled")
      await expect(wrapped(cancelled, { signal: undefined })).rejects.toThrow("cancelled")
      expect(fetchImpl).not.toHaveBeenCalled()

      await wrapped(cancelled, { signal: new AbortController().signal })
      await wrapped(cancelled, { signal: null })
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    })

    it("ends the wait for the headers and the read of the body", async () => {
      const early = new AbortController()
      const waiting = withProviderTimeouts(hangingFetch)(new Request(url, { signal: early.signal }))
      early.abort(new Error("no headers"))
      await expect(waiting).rejects.toThrow("no headers")

      const late = new AbortController()
      const response = await withProviderTimeouts(
        fetchReturning(streamResponse([new TextEncoder().encode("first"), "hang"]))
      )(new Request(url, { signal: late.signal }))
      const reader = response.body!.getReader()
      await reader.read()
      const stalled = reader.read()
      late.abort(new Error("mid-body"))
      await expect(stalled).rejects.toThrow("mid-body")
    })
  })

  it("keeps the final address and the measured header time (N45)", async () => {
    const answer = Object.defineProperties(new Response("hello"), {
      url: { value: "https://api.test/final" },
      redirected: { value: true },
    })
    setResponseTimingMeta(answer, { headersMs: 12 })
    const response = await withProviderTimeouts(fetchReturning(answer))("https://api.test/v1")
    expect(response).not.toBe(answer)
    expect(response).toMatchObject({ url: "https://api.test/final", redirected: true })
    expect(getResponseTimingMeta(response)).toEqual({ headersMs: 12 })
    expect(await response.text()).toBe("hello")
  })
})
