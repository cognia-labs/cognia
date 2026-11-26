import assert from "node:assert/strict"
import test from "node:test"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base"
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base"

import { OtlpJsonSpanExporter, retryAfterMs, type DeliveryIssue } from "./otlp-exporter.ts"

type Handler = (request: IncomingMessage, response: ServerResponse, index: number) => void

/** A loopback receiver whose answer each test chooses; it records when every request arrived. */
async function receiver(handler: Handler) {
  const arrivals: number[] = []
  const bodies: string[] = []
  const server = createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => (body += chunk))
    request.on("end", () => {
      arrivals.push(Date.now())
      bodies.push(body)
      handler(request, response, arrivals.length - 1)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/v1/traces`,
    arrivals,
    bodies,
    close: () => {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** Real SDK spans, so the OTLP serializer sees exactly what the batch processor hands over. */
function spans(...names: string[]): ReadableSpan[] {
  const ended: ReadableSpan[] = []
  const provider = new BasicTracerProvider({
    spanProcessors: [
      {
        onStart() {},
        onEnd(span: ReadableSpan) {
          ended.push(span)
        },
        forceFlush: async () => {},
        shutdown: async () => {},
      },
    ],
  })
  const tracer = provider.getTracer("otlp-exporter-test")
  for (const name of names) tracer.startSpan(name).end()
  return ended
}

function exportOnce(exporter: OtlpJsonSpanExporter, batch: ReadableSpan[]) {
  return new Promise<{ code: number; error?: Error }>((resolve) => exporter.export(batch, resolve))
}

const json = (status: number, body: string, headers: Record<string, string> = {}): Handler => {
  return (_request, response) => {
    response.writeHead(status, { "content-type": "application/json", ...headers })
    response.end(body)
  }
}

test("a full acceptance counts every span as accepted and sends OTLP JSON", async () => {
  const sink = await receiver(json(200, "{}"))
  const issues: DeliveryIssue[] = []
  try {
    const exporter = new OtlpJsonSpanExporter({
      destination: "otlp",
      url: sink.url,
      headers: { "x-tenant": "one" },
      onIssue: (issue) => issues.push(issue),
    })
    assert.equal((await exportOnce(exporter, spans("a", "b"))).code, 0)
    const payload = JSON.parse(sink.bodies[0]!) as {
      resourceSpans: { scopeSpans: { spans: { name: string }[] }[] }[]
    }
    assert.deepEqual(
      payload.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans.map((x) => x.name))),
      ["a", "b"]
    )
    assert.deepEqual(exporter.delivery, { accepted: 2, rejected: 0, failed: 0, discarded: 0 })
    assert.deepEqual(issues, [])
  } finally {
    await sink.close()
  }
})

test("an empty 2xx answer is a legal acknowledgement", async () => {
  const sink = await receiver((_request, response) => {
    response.writeHead(200)
    response.end()
  })
  try {
    const exporter = new OtlpJsonSpanExporter({ destination: "otlp", url: sink.url, headers: {} })
    assert.equal((await exportOnce(exporter, spans("a"))).code, 0)
    assert.equal(exporter.delivery.accepted, 1)
  } finally {
    await sink.close()
  }
})

test("a partial success is counted and reported instead of passing as delivered", async () => {
  const sink = await receiver(
    json(200, '{"partialSuccess":{"rejectedSpans":"2","errorMessage":"span too large"}}')
  )
  const issues: DeliveryIssue[] = []
  try {
    const exporter = new OtlpJsonSpanExporter({
      destination: "otlp",
      url: sink.url,
      headers: {},
      onIssue: (issue) => issues.push(issue),
    })
    // Delivered as far as the processor is concerned: OTLP forbids retrying a partial success.
    assert.equal((await exportOnce(exporter, spans("a", "b", "c"))).code, 0)
    assert.deepEqual(exporter.delivery, { accepted: 1, rejected: 2, failed: 0, discarded: 0 })
    assert.deepEqual(issues, [
      {
        destination: "otlp",
        kind: "rejected",
        spans: 2,
        detail: "receiver rejected 2 span(s): span too large",
      },
    ])
    assert.equal(sink.arrivals.length, 1)
  } finally {
    await sink.close()
  }
})

test("an HTML page with status 200 is a failed export, not a delivery", async () => {
  const sink = await receiver((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    response.end("<!doctype html><html><body>Sign in</body></html>")
  })
  const issues: DeliveryIssue[] = []
  try {
    const exporter = new OtlpJsonSpanExporter({
      destination: "posthog:byo",
      url: sink.url,
      headers: {},
      onIssue: (issue) => issues.push(issue),
    })
    const result = await exportOnce(exporter, spans("a"))
    assert.equal(result.code, 1)
    assert.deepEqual(exporter.delivery, { accepted: 0, rejected: 0, failed: 1, discarded: 0 })
    assert.equal(issues[0]?.kind, "failed")
    assert.match(issues[0]!.detail, /HTML/)
    // Never retried: the answer is not going to change.
    assert.equal(sink.arrivals.length, 1)
  } finally {
    await sink.close()
  }
})

test("a non-retryable status fails at once without retrying", async () => {
  const sink = await receiver(json(401, "{}"))
  try {
    const exporter = new OtlpJsonSpanExporter({ destination: "otlp", url: sink.url, headers: {} })
    const result = await exportOnce(exporter, spans("a"))
    assert.equal(result.code, 1)
    assert.match(String(result.error), /HTTP 401/)
    assert.equal(sink.arrivals.length, 1)
    assert.equal(exporter.delivery.failed, 1)
  } finally {
    await sink.close()
  }
})

test("a retryable answer is retried after Retry-After and then delivered", async () => {
  const sink = await receiver((request, response, index) =>
    index === 0
      ? json(503, "{}", { "retry-after": "0" })(request, response, index)
      : json(200, "{}")(request, response, index)
  )
  try {
    const exporter = new OtlpJsonSpanExporter({ destination: "otlp", url: sink.url, headers: {} })
    assert.equal((await exportOnce(exporter, spans("a"))).code, 0)
    assert.equal(sink.arrivals.length, 2)
    assert.equal(exporter.delivery.accepted, 1)
  } finally {
    await sink.close()
  }
})

test("withdrawing the destination cancels a pending retry: nothing is sent afterwards", async () => {
  let first!: () => void
  const firstArrived = new Promise<void>((resolve) => (first = resolve))
  const sink = await receiver((request, response, index) => {
    json(503, "{}", { "retry-after": "1" })(request, response, index)
    if (index === 0) first()
  })
  try {
    const exporter = new OtlpJsonSpanExporter({ destination: "otlp", url: sink.url, headers: {} })
    const result = exportOnce(exporter, spans("a"))
    await firstArrived
    exporter.abort()
    const withdrawnAt = Date.now()
    assert.equal((await result).code, 0)
    // Past the one-second Retry-After the receiver asked for.
    await new Promise((resolve) => setTimeout(resolve, 1_300))
    assert.equal(sink.arrivals.length, 1)
    assert.ok(sink.arrivals.every((at) => at <= withdrawnAt))
    assert.deepEqual(exporter.delivery, { accepted: 0, rejected: 0, failed: 0, discarded: 1 })
  } finally {
    await sink.close()
  }
})

test("withdrawing the destination aborts the request on the wire", async () => {
  let release!: () => void
  const released = new Promise<void>((resolve) => (release = resolve))
  let arrived!: () => void
  const arrival = new Promise<void>((resolve) => (arrived = resolve))
  const sink = await receiver((request, response, index) => {
    arrived()
    void released.then(() => json(200, "{}")(request, response, index))
  })
  try {
    const exporter = new OtlpJsonSpanExporter({ destination: "otlp", url: sink.url, headers: {} })
    const result = exportOnce(exporter, spans("a"))
    await arrival
    exporter.abort()
    assert.equal((await result).code, 0)
    assert.equal(exporter.delivery.discarded, 1)
    assert.equal(exporter.inFlight, 0)
    // Anything handed over after the withdrawal is dropped without a request.
    assert.equal((await exportOnce(exporter, spans("late"))).code, 0)
    assert.equal(sink.arrivals.length, 1)
    assert.equal(exporter.delivery.discarded, 2)
  } finally {
    release()
    await sink.close()
  }
})

test("a receiver that never answers fails the batch inside its time budget", async () => {
  const sink = await receiver(() => {})
  try {
    const exporter = new OtlpJsonSpanExporter({
      destination: "otlp",
      url: sink.url,
      headers: {},
      timeoutMillis: 200,
    })
    const started = Date.now()
    const result = await exportOnce(exporter, spans("a"))
    assert.equal(result.code, 1)
    assert.ok(Date.now() - started < 2_000)
    assert.equal(exporter.delivery.failed, 1)
  } finally {
    await sink.close()
  }
})

test("Retry-After accepts seconds and HTTP dates", () => {
  assert.equal(retryAfterMs(null), undefined)
  assert.equal(retryAfterMs("2"), 2_000)
  assert.equal(retryAfterMs("-1"), 0)
  assert.equal(retryAfterMs("not a date"), undefined)
  const inOneMinute = new Date(Date.now() + 60_000).toUTCString()
  const ms = retryAfterMs(inOneMinute)!
  assert.ok(ms > 55_000 && ms <= 60_000)
})

test("it is the OpenTelemetry exporter base over the network delegate", async () => {
  const { OTLPExporterBase } = await import("@opentelemetry/otlp-exporter-base")
  const exporter = new OtlpJsonSpanExporter({
    destination: "otlp",
    url: "http://127.0.0.1:9/v1/traces",
    headers: {},
  })
  assert.ok(exporter instanceof OTLPExporterBase)
})

test("batches the delegate refuses at its concurrency limit are counted as failed", async () => {
  // Every request hangs until released, so the delegate's 30-export limit fills.
  let release!: () => void
  const released = new Promise<void>((resolve) => (release = resolve))
  const fetchImpl = (async () => {
    await released
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
  }) as unknown as typeof fetch
  const issues: DeliveryIssue[] = []
  const exporter = new OtlpJsonSpanExporter({
    destination: "otlp",
    url: "http://collector.invalid/v1/traces",
    headers: {},
    fetchImpl,
    onIssue: (issue) => issues.push(issue),
  })
  const results = Array.from({ length: 31 }, () => exportOnce(exporter, spans("a", "b")))
  const refused = await results[30]!
  assert.equal(refused.code, 1)
  assert.match(String(refused.error), /Concurrent export limit/)
  assert.equal(exporter.delivery.failed, 2)
  assert.equal(issues.at(-1)?.kind, "failed")
  release()
  await Promise.all(results)
  assert.deepEqual(exporter.delivery, { accepted: 60, rejected: 0, failed: 2, discarded: 0 })
})

test("withdrawal settles a pending flush at once and nothing is sent after it", async () => {
  let requests = 0
  const fetchImpl = ((_url: string, init?: RequestInit) => {
    requests += 1
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
    })
  }) as unknown as typeof fetch
  const exporter = new OtlpJsonSpanExporter({
    destination: "otlp",
    url: "http://collector.invalid/v1/traces",
    headers: {},
    fetchImpl,
  })
  const pending = exportOnce(exporter, spans("a"))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(requests, 1)
  const flushing = exporter.forceFlush()
  exporter.abort()
  await flushing
  assert.equal((await pending).code, 0)
  await exporter.shutdown()
  assert.equal((await exportOnce(exporter, spans("after"))).code, 0)
  assert.equal(requests, 1)
  assert.deepEqual(exporter.delivery, { accepted: 0, rejected: 0, failed: 0, discarded: 2 })
})

test("an exporter that was shut down refuses later batches without a request", async () => {
  let requests = 0
  const fetchImpl = (async () => {
    requests += 1
    return new Response("{}", { status: 200 })
  }) as unknown as typeof fetch
  const exporter = new OtlpJsonSpanExporter({
    destination: "otlp",
    url: "http://collector.invalid/v1/traces",
    headers: {},
    fetchImpl,
  })
  await exporter.shutdown()
  const result = await exportOnce(exporter, spans("late"))
  assert.equal(result.code, 1)
  assert.equal(requests, 0)
  assert.equal(exporter.delivery.failed, 1)
})
