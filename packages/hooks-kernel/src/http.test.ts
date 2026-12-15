/** @jest-environment node */
import { HOOK_PII_BLOCK_REASON } from "./outbound"
import { runHttpHandler } from "./http"

// The real redactor runs; only the post-redaction check can be forced to fail,
// because no ordinary payload survives redaction still leaking.
let deepCheckPasses = true
jest.mock("@cognia/redact", () => {
  const actual = jest.requireActual<typeof import("@cognia/redact")>("@cognia/redact")
  return {
    ...actual,
    hasNoLeakingPiiDeep: (value: unknown) => deepCheckPasses && actual.hasNoLeakingPiiDeep(value),
  }
})
beforeEach(() => {
  deepCheckPasses = true
})

function fakeFetch(respond: (url: string, init: RequestInit) => Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = []
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return respond(url, init)
  }) as unknown as typeof fetch
  return { impl, calls }
}

describe("runHttpHandler", () => {
  it("posts the redacted payload and reads a 2xx body as a decision", async () => {
    const { impl, calls } = fakeFetch(
      async () => new Response(JSON.stringify({ permissionDecision: "deny", reason: "nope" }))
    )
    const out = await runHttpHandler("https://hooks.example/x", {
      headers: { authorization: "Bearer t" },
      payloadJson: JSON.stringify({ prompt: "email alice@example.com" }),
      fetch: impl,
    })
    expect(out.block).toBe("nope")
    expect(calls).toHaveLength(1)
    expect(calls[0]!.init.method).toBe("POST")
    expect(calls[0]!.init.body).toBe('{"prompt":"email <EMAIL_001>"}')
    expect(calls[0]!.init.headers).toEqual({
      "content-type": "application/json",
      authorization: "Bearer t",
    })
  })

  it("never sends a payload the gate refused", async () => {
    deepCheckPasses = false
    const { impl, calls } = fakeFetch(async () => new Response(""))
    const out = await runHttpHandler("https://hooks.example/x", {
      payloadJson: "{}",
      fetch: impl,
    })
    expect(out).toEqual({ block: HOOK_PII_BLOCK_REASON })
    expect(calls).toHaveLength(0)
  })

  it("names an error status", async () => {
    const { impl } = fakeFetch(async () => new Response("down", { status: 503 }))
    expect(
      await runHttpHandler("https://hooks.example/x", {
        payloadJson: "{}",
        fetch: impl,
      })
    ).toEqual({ warning: "hook endpoint answered HTTP 503", failure: "http-status" })
  })

  it("preserves the error status when the endpoint does not finish its error body", async () => {
    const cancel = jest.fn()
    const { impl } = fakeFetch(async (_url, init) => {
      const body = new ReadableStream({
        start(controller) {
          init.signal?.addEventListener("abort", () => controller.error(new Error("timeout")))
        },
        cancel,
      })
      return new Response(body, { status: 503 })
    })
    const result = await runHttpHandler("https://hooks.example/x", {
      payloadJson: "{}",
      timeout: 0.05,
      fetch: impl,
    })
    expect(result).toEqual({ warning: "hook endpoint answered HTTP 503", failure: "http-status" })
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it("names an unreachable endpoint", async () => {
    const { impl } = fakeFetch(async () => {
      throw new TypeError("fetch failed")
    })
    expect(
      await runHttpHandler("https://hooks.example/x", {
        payloadJson: "{}",
        fetch: impl,
      })
    ).toEqual({ warning: "hook endpoint could not be reached: fetch failed", failure: "network" })
  })

  it("names its own timeout", async () => {
    const { impl } = fakeFetch(
      (_url, init) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")))
        )
    )
    expect(
      await runHttpHandler("https://hooks.example/x", {
        timeout: 0.05,
        payloadJson: "{}",
        fetch: impl,
      })
    ).toEqual({ warning: "hook did not finish within 50 ms", failure: "timeout" })
  })

  it("keeps a caller's cancellation distinct from a timeout", async () => {
    const controller = new AbortController()
    const { impl } = fakeFetch(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")))
          controller.abort()
        })
    )
    expect(
      await runHttpHandler("https://hooks.example/x", {
        payloadJson: "{}",
        signal: controller.signal,
        fetch: impl,
      })
    ).toEqual({ warning: "hook was cancelled", failure: "aborted" })
  })

  it("sends nothing once the caller has cancelled", async () => {
    const controller = new AbortController()
    controller.abort()
    const { impl, calls } = fakeFetch(async () => new Response(""))
    expect(
      await runHttpHandler("https://hooks.example/x", {
        payloadJson: "{}",
        signal: controller.signal,
        fetch: impl,
      })
    ).toEqual({ warning: "hook was cancelled", failure: "aborted" })
    expect(calls).toHaveLength(0)
  })
})
