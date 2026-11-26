import type { StructuredLogEntry } from "@/types/logging"
import { structuredLogEntriesToOtlpLogs } from "@cognia/logging/otlp-log-record"
import {
  createOtlpLogTransport,
  OtlpLogTransport,
  type OtlpLogTransportOptions,
} from "./otlp-log-transport"

function entry(overrides: Partial<StructuredLogEntry> = {}): StructuredLogEntry {
  return {
    id: "log-01",
    timestamp: "2026-08-26T08:09:10.123Z",
    level: "warn",
    message: "Connection retry scheduled",
    module: "network:sync",
    data: { attempt: 2 },
    ...overrides,
  }
}

describe("OTLP Logs transport", () => {
  it("exports numeric OTLP metadata while still rejecting sensitive log content", async () => {
    const fetchImpl = jest.fn(async () => new Response("", { status: 200 }))
    const transport = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      flushInterval: 0,
      fetchImpl,
    })
    // This nanosecond timestamp happens to pass the Luhn checksum.
    const timestamp = "2026-09-28T06:30:59.608Z"
    transport.log(entry({ timestamp }))
    await transport.flush()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(transport.getHealth()).toMatchObject({ status: "healthy", droppedEntries: 0 })

    for (const overrides of [
      { message: "4111111111111111" },
      { data: { timeUnixNano: "alice@example.com" } },
      { module: "alice@example.com" },
    ]) {
      transport.log(entry({ timestamp, ...overrides }))
    }
    await transport.flush()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(transport.getHealth()).toMatchObject({
      status: "degraded",
      droppedEntries: 3,
      lastError: "OTLP log payload rejected by privacy gate",
    })
    await transport.close()
  })

  it("exports ordinary structured logs and excludes synthetic Agent Trace entries", async () => {
    const fetchImpl = jest.fn(
      async (..._args: Parameters<typeof fetch>) => new Response("", { status: 200 })
    )
    const transport = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      resource: { serviceName: "cognia-renderer" },
      bufferSize: 10,
      flushInterval: 0,
      fetchImpl,
    })

    transport.log(entry())
    transport.log(
      entry({
        id: "span-log",
        module: "agent.trace",
        data: { kind: "agent-trace-span", span: { id: "span-01" } },
      })
    )
    await transport.flush()

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [endpoint, init] = fetchImpl.mock.calls[0]
    expect(endpoint).toBe("https://collector.example/v1/logs")
    expect(init?.method).toBe("POST")
    const payload = JSON.parse(String(init?.body))
    expect(payload.resourceLogs[0].scopeLogs[0].logRecords).toHaveLength(1)
    expect(payload.resourceLogs[0].scopeLogs[0].logRecords[0]).toMatchObject({
      severityNumber: 13,
      severityText: "WARN",
      body: { stringValue: "Connection retry scheduled" },
    })
    expect(transport.getHealth()).toMatchObject({
      transport: "otlp-logs",
      status: "healthy",
      queueDepth: 0,
      droppedEntries: 0,
    })
  })

  it("rejects a leaking entry before it reaches the sender", async () => {
    const fetchImpl = jest.fn(
      async (..._args: Parameters<typeof fetch>) => new Response("", { status: 200 })
    )
    const transport = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      flushInterval: 0,
      fetchImpl,
    })

    transport.log(entry({ message: "email alice@example.com" }))
    await transport.flush()

    expect(fetchImpl).not.toHaveBeenCalled()
    expect(transport.getHealth()).toMatchObject({
      status: "degraded",
      droppedEntries: 1,
      droppedByReason: { "entry-rejected": 1 },
      lastError: "OTLP log payload rejected by privacy gate",
    })
  })

  it("retries transient failures without losing the batch", async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(new Response("", { status: 200 }))
    const sleepImpl = jest.fn(async () => undefined)
    const transport = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      flushInterval: 0,
      maxRetries: 1,
      fetchImpl,
      sleepImpl,
      randomImpl: () => 0,
    })

    transport.log(entry())
    await transport.flush()

    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(sleepImpl).toHaveBeenCalledTimes(1)
    expect(transport.getHealth()).toMatchObject({ status: "healthy", retryCount: 1 })
  })

  it("updates runtime options and bounds the queue across discard and shutdown", async () => {
    const replacementFetch = jest.fn(async () => new Response("", { status: 200 }))
    const initialFetch = jest.fn(async () => new Response("", { status: 200 }))
    const transport = createOtlpLogTransport({
      endpoint: "",
      flushInterval: 0,
      fetchImpl: initialFetch,
    })

    transport.updateOptions({
      endpoint: "https://collector.example/v1/logs",
      resource: { serviceName: "updated-service" },
      bufferSize: 100,
      maxQueueEntries: 1,
      flushInterval: 50,
      maxRetries: 0,
      retryBaseMs: 0,
      requestTimeoutMs: 0,
      maxRequestBytes: 10_000,
      fetchImpl: replacementFetch,
      sleepImpl: async () => undefined,
      randomImpl: () => 1,
    })
    transport.log(entry({ id: "evicted" }))
    transport.log(entry({ id: "pending" }))

    expect(transport.getPendingCount()).toBe(1)
    expect(transport.getHealth()).toMatchObject({
      droppedEntries: 1,
      droppedByReason: { "overflow-evicted": 1 },
    })

    transport.discardPending()
    await transport.close()
    transport.log(entry({ id: "after-close" }))

    expect(replacementFetch).not.toHaveBeenCalled()
    expect(transport.getHealth()).toMatchObject({
      queueDepth: 0,
      droppedEntries: 3,
      droppedByReason: {
        "overflow-evicted": 1,
        "shutdown-discarded": 2,
      },
    })
  })

  it("splits oversized batches and rejects an oversized singleton", async () => {
    const first = entry({ id: "log-01", message: "first safe payload" })
    const second = entry({ id: "log-02", message: "second safe payload" })
    const resource = { serviceName: "cognia-renderer" }
    const bytes = (entries: StructuredLogEntry[]) =>
      new TextEncoder().encode(JSON.stringify(structuredLogEntriesToOtlpLogs(entries, resource)))
        .byteLength
    const splitLimit = Math.floor((bytes([first]) + bytes([first, second])) / 2)
    const fetchImpl = jest.fn(
      async (..._args: Parameters<typeof fetch>) => new Response("", { status: 200 })
    )
    const splitTransport = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      resource,
      bufferSize: 10,
      flushInterval: 0,
      maxRequestBytes: splitLimit,
      fetchImpl,
    })

    splitTransport.log(first)
    splitTransport.log(second)
    await splitTransport.flush()

    expect(fetchImpl).toHaveBeenCalledTimes(2)

    const rejectingTransport = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      resource,
      flushInterval: 0,
      maxRequestBytes: bytes([first]) - 1,
      fetchImpl,
    })
    rejectingTransport.log(first)
    await rejectingTransport.flush()

    expect(rejectingTransport.getHealth()).toMatchObject({
      status: "degraded",
      droppedEntries: 1,
      droppedByReason: { "entry-rejected": 1 },
      lastError: expect.stringContaining("byte limit"),
    })
  })

  it("records permanent responses and thrown sender failures", async () => {
    const rejected = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      flushInterval: 0,
      maxRetries: 2,
      requestTimeoutMs: 0,
      fetchImpl: async () => new Response("", { status: 400 }),
    })
    rejected.log(entry())
    await rejected.flush()
    expect(rejected.getHealth()).toMatchObject({
      droppedByReason: { "ship-failed": 1 },
      lastError: "OTLP Logs rejected with 400",
    })

    const threw = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      flushInterval: 0,
      maxRetries: 0,
      fetchImpl: async () => {
        throw "network unavailable"
      },
    })
    threw.log(entry())
    await threw.flush()
    expect(threw.getHealth()).toMatchObject({
      droppedByReason: { "ship-failed": 1 },
      lastError: "network unavailable",
    })
  })

  it.each([408, 429, 502, 504])("classifies HTTP %i as retryable", async (status) => {
    const transport = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      flushInterval: 0,
      maxRetries: 0,
      fetchImpl: async () => new Response("", { status }),
    })
    transport.log(entry())
    await transport.flush()

    expect(transport.getHealth()).toMatchObject({
      droppedByReason: { "ship-failed": 1 },
      lastError: `OTLP Logs rejected with ${status}`,
    })
  })

  it("uses the default retry delay when no scheduler is injected", async () => {
    jest.useFakeTimers()
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(new Response("", { status: 200 }))
    const transport = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      flushInterval: 0,
      maxRetries: 1,
      retryBaseMs: 1,
      fetchImpl,
    })

    transport.log(entry())
    const flushing = transport.flush()
    await jest.advanceTimersByTimeAsync(2)
    await flushing
    jest.useRealTimers()

    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("requires a policy-selected platform sender", () => {
    expect(
      () =>
        new OtlpLogTransport({
          endpoint: "https://collector.example/v1/logs",
          flushInterval: 0,
        } as OtlpLogTransportOptions)
    ).toThrow(/platform-owned sender/)
  })
})

describe("withdrawn consent", () => {
  it("abandons an in-flight batch when discardPending fires mid-retry", async () => {
    let releaseFirstAttempt: (() => void) | undefined
    const fetchImpl = jest.fn(async (..._args: Parameters<typeof fetch>) => {
      // Hold the transport inside its retry loop until the toggle goes off.
      await new Promise<void>((resolve) => {
        releaseFirstAttempt = resolve
      })
      return new Response("", { status: 503 })
    })
    const transport = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      bufferSize: 10,
      flushInterval: 0,
      maxRetries: 3,
      retryBaseMs: 0,
      sleepImpl: async () => {},
      fetchImpl,
    })

    transport.log(entry())
    const flushed = transport.flush()
    await Promise.resolve()

    // The user turns the OTLP-logs consent switch off while the first attempt
    // is still open. No further POST may leave the process.
    transport.discardPending()
    releaseFirstAttempt?.()
    await flushed

    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

it("rechecks original Host sources on OTLP retry and retains the background log", async () => {
  const { configureLogEgressPolicy } = await import("@cognia/logging/context")
  let blocked = false
  const restore = configureLogEgressPolicy(async (entries, send) => {
    const admitted = entries.filter((entry) => !blocked || !entry.hostEgressSource)
    return admitted.length ? send(admitted) : undefined
  })
  const fetchImpl = jest.fn(
    async (..._args: Parameters<typeof fetch>) => new Response("", { status: blocked ? 200 : 503 })
  )
  const transport = new OtlpLogTransport({
    endpoint: "https://collector.example/v1/logs",
    flushInterval: 0,
    maxRetries: 1,
    fetchImpl,
    sleepImpl: async () => {
      blocked = true
    },
  })
  try {
    transport.log(
      entry({
        id: "private",
        message: "producer",
        hostEgressSource: { version: 1, runIds: ["run"] },
      })
    )
    transport.log(entry({ id: "host", message: "background" }))
    await transport.flush()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(String(fetchImpl.mock.calls[1][1]?.body)).not.toContain("producer")
    expect(String(fetchImpl.mock.calls[1][1]?.body)).toContain("background")
    // The fenced entry stayed on the device on purpose: withheld, not lost.
    expect(transport.getHealth()).toMatchObject({ withheldEntries: 1, droppedEntries: 0 })
  } finally {
    await transport.close()
    restore()
  }
})

describe("receiver acknowledgement and destination isolation", () => {
  it("drops records the receiver rejected in partialSuccess without retrying the batch", async () => {
    const fetchImpl = jest.fn(
      async () =>
        new Response(
          JSON.stringify({
            partialSuccess: { rejectedLogRecords: "2", errorMessage: "body too long" },
          }),
          { status: 200 }
        )
    )
    const transport = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      bufferSize: 3,
      flushInterval: 0,
      fetchImpl,
      sleepImpl: async () => {},
    })
    transport.log(entry({ id: "a" }))
    transport.log(entry({ id: "b" }))
    transport.log(entry({ id: "c" }))
    await transport.flush()

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(transport.getHealth()).toMatchObject({
      status: "degraded",
      droppedEntries: 2,
      droppedByReason: { "partially-rejected": 2 },
      permanentFailures: 1,
      retryCount: 0,
      lastError: "OTLP Logs receiver rejected 2 of 3 records: body too long",
    })
    await transport.close()
  })

  it("discards the old destination's queue as destination-changed", async () => {
    const fetchImpl = jest.fn(
      async (..._args: Parameters<typeof fetch>) => new Response("", { status: 200 })
    )
    const transport = new OtlpLogTransport({
      endpoint: "https://a.example/v1/logs",
      bufferSize: 10,
      flushInterval: 0,
      fetchImpl,
    })
    transport.log(entry({ id: "for-a" }))
    transport.updateOptions({ endpoint: "https://b.example/v1/logs" })
    transport.log(entry({ id: "for-b", message: "after switch" }))
    await transport.close()

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe("https://b.example/v1/logs")
    expect(String(init?.body)).toContain("after switch")
    expect(String(init?.body)).not.toContain("Connection retry scheduled")
    expect(transport.getHealth().droppedByReason).toEqual({ "destination-changed": 1 })
  })

  it("aborts the request on the wire when consent is withdrawn", async () => {
    let signal: AbortSignal | undefined
    const fetchImpl = jest.fn(
      (_url: Parameters<typeof fetch>[0], init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          signal = init?.signal ?? undefined
          signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
        })
    )
    const transport = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    transport.log(entry())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(signal?.aborted).toBe(false)

    transport.discardPending()
    await transport.close()

    expect(signal?.aborted).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(transport.getHealth()).toMatchObject({
      droppedEntries: 1,
      droppedByReason: { "shutdown-discarded": 1 },
      transientFailures: 0,
    })
  })
})

// Audit A07: the egress policy's decisions were invisible. A batch it kept on
// the device returned without a count, so "withheld by policy" and "delivered"
// showed the same healthy transport with zero drops.
describe("egress policy accounting", () => {
  async function withPolicy(
    policy: Parameters<(typeof import("@cognia/logging/context"))["configureLogEgressPolicy"]>[0],
    run: () => Promise<void>
  ): Promise<void> {
    const { configureLogEgressPolicy } = await import("@cognia/logging/context")
    const restore = configureLogEgressPolicy(policy)
    try {
      await run()
    } finally {
      restore()
    }
  }

  it("counts a batch the policy withheld whole as withheld, not as a drop or a delivery", async () => {
    const fetchImpl = jest.fn(async () => new Response("", { status: 200 }))
    const transport = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      bufferSize: 10,
      flushInterval: 0,
      fetchImpl,
    })
    await withPolicy(
      async () => undefined,
      async () => {
        transport.log(entry({ id: "a" }))
        transport.log(entry({ id: "b" }))
        await transport.flush()
      }
    )
    expect(fetchImpl).not.toHaveBeenCalled()
    const health = transport.getHealth()
    expect(health).toMatchObject({ withheldEntries: 2, droppedEntries: 0, queueDepth: 0 })
    expect(health.lastSuccessAt).toBeUndefined()
    await transport.close()
  })

  it("counts an admitted subset that fails the privacy gate as rejected and the rest as withheld", async () => {
    const fetchImpl = jest.fn(async () => new Response("", { status: 200 }))
    const transport = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      bufferSize: 10,
      flushInterval: 0,
      fetchImpl,
    })
    await withPolicy(
      // Admits one entry, in a form that no longer passes the gate.
      async (entries, send) => send([{ ...entries[0], message: "alice@example.com" }]),
      async () => {
        transport.log(entry({ id: "a" }))
        transport.log(entry({ id: "b" }))
        transport.log(entry({ id: "c" }))
        await transport.flush()
      }
    )
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(transport.getHealth()).toMatchObject({
      status: "degraded",
      withheldEntries: 2,
      droppedEntries: 1,
      droppedByReason: { "entry-rejected": 1 },
      lastError: "OTLP log payload rejected by privacy gate",
    })
    await transport.close()
  })

  it("counts only the admitted entries as ship-failed when every attempt fails", async () => {
    const fetchImpl = jest.fn(async () => new Response("bad", { status: 400 }))
    const transport = new OtlpLogTransport({
      endpoint: "https://collector.example/v1/logs",
      bufferSize: 10,
      flushInterval: 0,
      maxRetries: 0,
      fetchImpl,
    })
    await withPolicy(
      async (entries, send) => send(entries.slice(0, 1)),
      async () => {
        transport.log(entry({ id: "a" }))
        transport.log(entry({ id: "b" }))
        await transport.flush()
      }
    )
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(transport.getHealth()).toMatchObject({
      withheldEntries: 1,
      droppedEntries: 1,
      droppedByReason: { "ship-failed": 1 },
    })
    await transport.close()
  })
})

describe("split batches and destination switches", () => {
  // Audit A07: a chunk the old receiver accepted is delivered, not discarded.
  it("counts only the unsent chunk of a split batch as destination-changed", async () => {
    const calls: string[] = []
    const fetchImpl = jest.fn(
      (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          calls.push(String(url))
          if (calls.length === 1) {
            resolve(new Response("", { status: 200 }))
            return
          }
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError"))
          )
        })
    )
    const one = JSON.stringify(
      structuredLogEntriesToOtlpLogs([entry({ message: "m".repeat(400) })], {
        serviceName: "cognia-renderer",
      })
    )
    const transport = new OtlpLogTransport({
      endpoint: "https://a.example/v1/logs",
      bufferSize: 10,
      flushInterval: 0,
      maxRetries: 0,
      // Room for one entry per request, not two.
      maxRequestBytes: new TextEncoder().encode(one).byteLength + 64,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    transport.log(entry({ id: "a", message: "m".repeat(400) }))
    transport.log(entry({ id: "b", message: "n".repeat(400) }))
    const flushing = transport.flush()
    while (fetchImpl.mock.calls.length < 2) await new Promise((r) => setTimeout(r, 0))
    expect(transport.getPendingCount()).toBe(1)

    transport.updateOptions({ endpoint: "https://b.example/v1/logs" })
    await flushing
    expect(transport.getHealth()).toMatchObject({
      droppedEntries: 1,
      droppedByReason: { "destination-changed": 1 },
      queueDepth: 0,
    })
    await transport.close()
  })

  // Audit A07: the old destination's Retry-After must not hold the drain.
  it("ends the old destination's retry wait when the destination switches", async () => {
    const calls: string[] = []
    const fetchImpl = jest.fn(async (url: Parameters<typeof fetch>[0]) => {
      calls.push(String(url))
      return String(url).startsWith("https://a.")
        ? new Response("busy", { status: 503, headers: { "Retry-After": "30" } })
        : new Response("", { status: 200 })
    })
    let markStarted: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const sleepImpl = jest.fn((_ms: number, _signal?: AbortSignal) => {
      markStarted()
      return new Promise<void>(() => {})
    })
    const transport = new OtlpLogTransport({
      endpoint: "https://a.example/v1/logs",
      bufferSize: 10,
      flushInterval: 0,
      maxRetries: 3,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl,
      randomImpl: () => 0,
    })
    transport.log(entry({ id: "for-a" }))
    const first = transport.flush()
    await started
    expect(sleepImpl).toHaveBeenCalledWith(30_000, expect.any(AbortSignal))

    transport.updateOptions({ endpoint: "https://b.example/v1/logs" })
    transport.log(entry({ id: "for-b" }))
    await first
    await transport.flush()

    expect(calls).toEqual(["https://a.example/v1/logs", "https://b.example/v1/logs"])
    expect(transport.getHealth()).toMatchObject({
      status: "healthy",
      droppedByReason: { "destination-changed": 1 },
    })
    await transport.close()
  })
})
