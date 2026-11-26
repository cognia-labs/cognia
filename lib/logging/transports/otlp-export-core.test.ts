import {
  NOT_AN_OTLP_RECEIVER,
  SingleDrain,
  abortableSleep,
  defaultSleep,
  destinationKey,
  isRetryableOtlpStatus,
  jitteredBackoffMs,
  readOtlpExportOutcome,
  retryDelayMs,
} from "./otlp-export-core"

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

describe("readOtlpExportOutcome", () => {
  it("reads a full acceptance, with or without an empty body", async () => {
    await expect(
      readOtlpExportOutcome(new Response("", { status: 200 }), "traces")
    ).resolves.toEqual({ kind: "accepted", status: 200 })
    await expect(readOtlpExportOutcome(json({}), "traces")).resolves.toEqual({
      kind: "accepted",
      status: 200,
    })
    // The collector's usual body for a clean export.
    await expect(readOtlpExportOutcome(json({ partialSuccess: {} }), "logs")).resolves.toEqual({
      kind: "accepted",
      status: 200,
    })
  })

  it("reads the per-signal rejection counter as string or number, in either spelling", async () => {
    await expect(
      readOtlpExportOutcome(
        json({ partialSuccess: { rejectedSpans: "3", errorMessage: "invalid span" } }),
        "traces"
      )
    ).resolves.toEqual({ kind: "partial", status: 200, rejected: 3, message: "invalid span" })
    await expect(
      readOtlpExportOutcome(json({ partial_success: { rejected_log_records: 2 } }), "logs")
    ).resolves.toEqual({ kind: "partial", status: 200, rejected: 2, message: "" })
  })

  it("ignores the other signal's counter and a zero count (a warning, not a rejection)", async () => {
    await expect(
      readOtlpExportOutcome(json({ partialSuccess: { rejectedLogRecords: "5" } }), "traces")
    ).resolves.toMatchObject({ kind: "accepted" })
    await expect(
      readOtlpExportOutcome(
        json({ partialSuccess: { rejectedSpans: "0", errorMessage: "deprecated field" } }),
        "traces"
      )
    ).resolves.toMatchObject({ kind: "accepted" })
  })

  it("treats a non-markup unparseable 2xx body as acceptance (a mislabelled receiver ack)", async () => {
    await expect(
      readOtlpExportOutcome(new Response("ok", { status: 202 }), "traces")
    ).resolves.toEqual({ kind: "accepted", status: 202 })
    await expect(
      readOtlpExportOutcome(
        new Response("\u0000\u0001binary", {
          status: 200,
          headers: { "content-type": "application/x-protobuf" },
        }),
        "logs"
      )
    ).resolves.toEqual({ kind: "accepted", status: 200 })
  })

  // Audit A06: a reverse proxy or SPA fallback answers a mistyped endpoint with
  // `200` and a web page. That is not delivery, whatever the status says.
  it("refuses a 2xx HTML page as a delivery acknowledgement", async () => {
    await expect(
      readOtlpExportOutcome(
        new Response("<!doctype html><html><body>App</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
        "traces"
      )
    ).resolves.toEqual({ kind: "permanent", status: 200, message: NOT_AN_OTLP_RECEIVER })
    // The desktop shim relabels every Host answer `application/json`, so the
    // body itself is the deciding signal.
    await expect(
      readOtlpExportOutcome(
        new Response("\n  <html><head></head></html>", {
          status: 202,
          headers: { "content-type": "application/json" },
        }),
        "logs"
      )
    ).resolves.toEqual({ kind: "permanent", status: 202, message: NOT_AN_OTLP_RECEIVER })
    // A declared HTML type is enough even when the body is not markup.
    await expect(
      readOtlpExportOutcome(
        new Response("", { status: 200, headers: { "content-type": "application/xhtml+xml" } }),
        "traces"
      )
    ).resolves.toMatchObject({ kind: "permanent" })
  })

  it("separates retryable statuses and keeps Retry-After", async () => {
    await expect(
      readOtlpExportOutcome(
        new Response("", { status: 429, headers: { "Retry-After": "7" } }),
        "traces"
      )
    ).resolves.toEqual({ kind: "transient", status: 429, retryAfter: "7" })
    await expect(
      readOtlpExportOutcome(new Response("bad schema", { status: 400 }), "logs")
    ).resolves.toEqual({ kind: "permanent", status: 400, message: "bad schema" })
  })

  it("caps a permanent failure's diagnostic text", async () => {
    const outcome = await readOtlpExportOutcome(
      new Response("x".repeat(5_000), { status: 413 }),
      "traces"
    )
    expect(outcome.kind).toBe("permanent")
    expect(outcome.kind === "permanent" && outcome.message.length).toBe(512)
  })
})

describe("retry policy", () => {
  it("retries exactly the OTLP retryable set plus 408", () => {
    expect([408, 429, 502, 503, 504].every(isRetryableOtlpStatus)).toBe(true)
    expect([400, 401, 403, 404, 413, 500, 501].some(isRetryableOtlpStatus)).toBe(false)
  })

  it("honours Retry-After seconds and HTTP dates, capped at 30 s", () => {
    const random = () => 1
    expect(retryDelayMs("2", 0, 500, random)).toBe(2_000)
    expect(retryDelayMs("600", 0, 500, random)).toBe(30_000)
    expect(retryDelayMs(new Date(10_000).toUTCString(), 0, 500, random, () => 5_000)).toBe(5_000)
    // No usable header falls back to jittered exponential backoff.
    expect(retryDelayMs(null, 2, 500, random)).toBe(jitteredBackoffMs(2, 500, random))
    expect(jitteredBackoffMs(2, 500, () => 0)).toBe(1_000)
    expect(jitteredBackoffMs(20, 500, () => 1)).toBe(30_000)
  })
})

describe("SingleDrain", () => {
  it("joins requests made during a drain instead of starting another", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let running = 0
    let maxRunning = 0
    let passes = 0
    const drain = new SingleDrain(async () => {
      running += 1
      maxRunning = Math.max(maxRunning, running)
      passes += 1
      if (passes === 1) await gate
      running -= 1
    })

    const first = drain.request()
    // Requests made before the first pass starts are absorbed by that pass.
    expect(drain.request()).toBe(first)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(passes).toBe(1)
    // These arrive while the first pass is still waiting on the network.
    const burst = Array.from({ length: 1_000 }, () => drain.request())
    expect(burst.every((promise) => promise === first)).toBe(true)
    expect(drain.active).toBe(true)

    release()
    await first
    // One pass for the first request, one for everything raised during it.
    expect(passes).toBe(2)
    expect(maxRunning).toBe(1)
    expect(drain.active).toBe(false)
  })

  it("starts a fresh drain for a request after the previous one settled", async () => {
    let passes = 0
    const drain = new SingleDrain(async () => {
      passes += 1
    })
    await drain.request()
    await drain.request()
    expect(passes).toBe(2)
  })
})

describe("destinationKey", () => {
  it("changes when either the endpoint or the credential identity changes", () => {
    const base = destinationKey("https://a/v1/traces", "none")
    expect(destinationKey("https://a/v1/traces", "none")).toBe(base)
    expect(destinationKey("https://b/v1/traces", "none")).not.toBe(base)
    expect(destinationKey("https://a/v1/traces", "grafanaCloud|1")).not.toBe(base)
  })
})

describe("retry waits", () => {
  it("defaultSleep ends early when its signal aborts, and at once when already aborted", async () => {
    jest.useFakeTimers()
    try {
      const controller = new AbortController()
      let settled = false
      const wait = defaultSleep(30_000, controller.signal).then(() => {
        settled = true
      })
      await Promise.resolve()
      expect(settled).toBe(false)
      controller.abort()
      await wait
      expect(settled).toBe(true)
      expect(jest.getTimerCount()).toBe(0)

      await expect(defaultSleep(30_000, controller.signal)).resolves.toBeUndefined()
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })

  it("abortableSleep settles on abort even when the injected sleep ignores the signal", async () => {
    const controller = new AbortController()
    const never = jest.fn(() => new Promise<void>(() => {}))
    let settled = false
    const wait = abortableSleep(never, 5_000, controller.signal).then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(never).toHaveBeenCalledWith(5_000, controller.signal)
    expect(settled).toBe(false)
    controller.abort()
    await wait
    expect(settled).toBe(true)
  })

  it("abortableSleep without a signal is the injected sleep", async () => {
    const sleep = jest.fn(async () => {})
    await abortableSleep(sleep, 10, undefined)
    expect(sleep).toHaveBeenCalledWith(10)
  })
})
