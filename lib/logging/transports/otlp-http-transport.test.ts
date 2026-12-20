/**
 * @jest-environment jsdom
 */

import type { StructuredLogEntry } from "@/types/logging"
import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"
import { AGENT_TRACE_SPAN_KIND } from "@cognia/plugin-contract/types/agent-trace/span"
import { readFileSync } from "node:fs"
import path from "node:path"
import { dropCountsSumTo } from "@cognia/logging/types/transport"
import { hasNoLeakingPiiInOtlp, OtlpHttpTransport } from "./otlp-http-transport"
import { SingleDrain } from "./otlp-export-core"
import { TOOL_PERMISSION_DECISIONS } from "@cognia/agent-trace/chat-tool-spans"

it("distinguishes protobuf timestamps from sensitive OTLP string values", () => {
  const timestamp = "1790577059608000000"
  expect(hasNoLeakingPiiInOtlp({ timeUnixNano: timestamp, observedTimeUnixNano: timestamp })).toBe(
    true
  )
  expect(hasNoLeakingPiiInOtlp({ body: { stringValue: "4111111111111111" } })).toBe(false)
  expect(
    hasNoLeakingPiiInOtlp({
      attributes: [{ key: "timeUnixNano", value: { stringValue: "alice@example.com" } }],
    })
  ).toBe(false)
})

function makeSpan(over: Partial<AgentTraceSpan> = {}): AgentTraceSpan {
  return {
    id: over.id ?? "1111222233334444",
    spanId: over.spanId ?? over.id ?? "1111222233334444",
    traceId: "deadbeefdeadbeefdeadbeefdeadbeef",
    startTime: 1_700_000_000_000,
    endTime: 1_700_000_000_250,
    durationMs: 250,
    operationName: "invoke_agent",
    providerName: "anthropic",
    sessionId: "session-1",
    surface: "chat",
    ...over,
  }
}

function makeEntry(span: AgentTraceSpan): StructuredLogEntry {
  return {
    id: span.id,
    timestamp: new Date(span.startTime).toISOString(),
    level: "info",
    message: "x",
    module: "agent.trace",
    data: { kind: AGENT_TRACE_SPAN_KIND, span },
  }
}

function makeOkResponse(): Response {
  return new Response("", { status: 200 })
}

function makeErrorResponse(status: number): Response {
  return new Response("rejected", { status })
}

describe("OtlpHttpTransport buffering & flush", () => {
  it("buffers and auto-flushes once the buffer fills", async () => {
    // Typed signature so `fetchMock.mock.calls[0]` destructures into
    // [url, init] instead of jest's default empty tuple inference.
    const fetchMock = jest.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      makeOkResponse()
    )
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 2,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "a" })))
    expect(fetchMock).not.toHaveBeenCalled()
    t.log(makeEntry(makeSpan({ id: "b" })))
    await Promise.resolve()
    await Promise.resolve()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0]
    expect(init?.method).toBe("POST")
    expect((init?.headers as Record<string, string>)["Content-Type"]).toBe("application/json")
    const body = JSON.parse(init!.body as string)
    expect(body.resourceSpans).toBeDefined()
    expect(body.resourceSpans[0].scopeSpans[0].spans).toHaveLength(2)
    await t.close()
  })

  it("ignores non-span log entries", async () => {
    const fetchMock = jest.fn(async () => makeOkResponse())
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log({
      id: "1",
      timestamp: new Date().toISOString(),
      level: "info",
      message: "hello",
      module: "app",
    })
    await t.flush()
    expect(fetchMock).not.toHaveBeenCalled()
    await t.close()
  })

  it("lets updateOptions take a custom serializer back off again", async () => {
    const bodies: string[] = []
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 99,
      flushInterval: 0,
      serializeBatch: () => ({ custom: true }),
      fetchImpl: jest.fn(async (_url, init) => {
        bodies.push(String(init?.body))
        return makeOkResponse()
      }) as unknown as typeof fetch,
    })
    // An option whose absence is itself a setting comes off when the patch
    // names it as `undefined`; a truthiness guard kept the custom serializer.
    t.updateOptions({ serializeBatch: undefined })
    t.log(makeEntry(makeSpan({ id: "root", operationName: "invoke_agent" })))

    await t.close()

    const payload = JSON.parse(bodies[0])
    expect(payload.custom).toBeUndefined()
    expect(payload.resourceSpans[0].scopeSpans[0].spans).toHaveLength(1)
  })

  it("silently drops spans when endpoint is empty (degraded transport)", async () => {
    const fetchMock = jest.fn()
    const t = new OtlpHttpTransport({
      endpoint: "",
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "a" })))
    await Promise.resolve()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(t.getHealth().status).toBe("degraded")
    await t.close()
  })

  it("flush no-ops when buffer is empty", async () => {
    const fetchMock = jest.fn(async () => makeOkResponse())
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    await t.flush()
    expect(fetchMock).not.toHaveBeenCalled()
    await t.close()
  })

  it("close drains the buffer", async () => {
    const fetchMock = jest.fn(async () => makeOkResponse())
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 100,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "a" })))
    expect(t.getPendingCount()).toBe(1)
    await t.close()
    expect(fetchMock).toHaveBeenCalled()
    expect(t.getPendingCount()).toBe(0)
  })

  it("bounds the pending queue and keeps the newest spans", async () => {
    let captured: unknown = null
    const fetchMock = jest.fn(async (_url, init) => {
      captured = JSON.parse(init!.body as string)
      return makeOkResponse()
    })
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 99,
      maxQueueEntries: 2,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "oldest", spanId: "1111111111111111" })))
    t.log(makeEntry(makeSpan({ id: "middle", spanId: "2222222222222222" })))
    t.log(makeEntry(makeSpan({ id: "newest", spanId: "3333333333333333" })))

    expect(t.getPendingCount()).toBe(2)
    expect(t.getHealth()).toMatchObject({
      droppedEntries: 1,
      droppedByReason: { "overflow-evicted": 1 },
    })

    await t.close()
    const spans = (
      captured as {
        resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ spanId: string }> }> }>
      }
    ).resourceSpans[0].scopeSpans[0].spans
    expect(spans.map((span) => span.spanId)).toEqual(["2222222222222222", "3333333333333333"])
  })

  it("can discard a pending batch without sending after consent withdrawal", async () => {
    const fetchMock = jest.fn(async () => makeOkResponse())
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 10,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "pending" })))
    t.discardPending()
    await t.close()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(t.getHealth().droppedEntries).toBe(1)
  })

  it("splits serialized requests at the configured byte limit", async () => {
    const maxRequestBytes = 1_600
    const bodies: string[] = []
    const fetchMock = jest.fn(async (_url, init) => {
      bodies.push(init!.body as string)
      return makeOkResponse()
    })
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 10,
      flushInterval: 0,
      maxRequestBytes,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "a", providerName: "a".repeat(300) })))
    t.log(makeEntry(makeSpan({ id: "b", providerName: "b".repeat(300) })))

    await t.close()

    expect(bodies.length).toBeGreaterThan(1)
    expect(
      bodies.every((body) => new TextEncoder().encode(body).byteLength <= maxRequestBytes)
    ).toBe(true)
  })

  it("waits for an already in-flight flush before close resolves", async () => {
    let resolveFirst!: (response: Response) => void
    const firstRequest = new Promise<Response>((resolve) => {
      resolveFirst = resolve
    })
    const fetchMock = jest
      .fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
      .mockImplementationOnce(async () => firstRequest)
      .mockImplementation(async () => makeOkResponse())
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "first" })))
    await Promise.resolve()
    t.log(makeEntry(makeSpan({ id: "second" })))

    let closed = false
    const close = t.close().then(() => {
      closed = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(closed).toBe(false)

    resolveFirst(makeOkResponse())
    await close
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("aborts an in-flight request when consent is withdrawn", async () => {
    let resolveRequest!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => {
      resolveRequest = resolve
    })
    const fetchMock = jest.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => pending)
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "in-flight" })))
    await Promise.resolve()
    const signal = fetchMock.mock.calls[0]?.[1]?.signal

    t.discardPending()

    expect(signal?.aborted).toBe(true)
    resolveRequest(makeOkResponse())
    await t.close()
  })

  it("does not send a later split after consent is withdrawn during the first request", async () => {
    let resolveFirst!: (response: Response) => void
    const firstRequest = new Promise<Response>((resolve) => {
      resolveFirst = resolve
    })
    const fetchMock = jest
      .fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
      .mockImplementationOnce(async () => firstRequest)
      .mockImplementation(async () => makeOkResponse())
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 10,
      flushInterval: 0,
      maxRequestBytes: 1_600,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "a", providerName: "a".repeat(300) })))
    t.log(makeEntry(makeSpan({ id: "b", providerName: "b".repeat(300) })))
    const flush = t.flush()
    await Promise.resolve()
    await Promise.resolve()

    t.discardPending()
    resolveFirst(makeOkResponse())
    await flush
    await t.close()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(t.getHealth().droppedEntries).toBe(2)
  })

  it("drops one span that cannot fit and reports the byte-limit failure", async () => {
    const fetchMock = jest.fn(async () => makeOkResponse())
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      maxRequestBytes: 100,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "oversized" })))
    await t.close()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(t.getHealth()).toMatchObject({
      status: "degraded",
      droppedEntries: 1,
      lastError: "OTLP payload exceeds 100 byte limit",
    })
  })
})

describe("OtlpHttpTransport retry & failure handling", () => {
  it("retries transient 5xx with exponential backoff and recovers", async () => {
    const responses = [makeErrorResponse(503), makeErrorResponse(502), makeOkResponse()]
    const fetchMock = jest.fn(async () => responses.shift()!)
    const sleepMock = jest.fn(async () => {})
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      maxRetries: 3,
      retryBaseMs: 1,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: sleepMock,
    })
    t.log(makeEntry(makeSpan({ id: "a" })))
    await Promise.resolve()
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 5))
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const health = t.getHealth()
    expect(health.status).toBe("healthy")
    expect(health.lastSuccessAt).toBeTruthy()
    expect(health.retryCount).toBeGreaterThanOrEqual(2)
    await t.close()
  })

  it("does not retry 4xx (non-retryable) and counts the batch as dropped", async () => {
    const fetchMock = jest.fn(async () => makeErrorResponse(401))
    const sleepMock = jest.fn(async () => {})
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      maxRetries: 5,
      retryBaseMs: 1,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: sleepMock,
    })
    t.log(makeEntry(makeSpan({ id: "a" })))
    await Promise.resolve()
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 5))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sleepMock).not.toHaveBeenCalled()
    const health = t.getHealth()
    expect(health.status).toBe("degraded")
    expect(health.droppedEntries).toBe(1)
    expect(health.lastError).toMatch(/401/)
    await t.close()
  })

  it("retries 429 (rate-limited) as a transient failure", async () => {
    const responses = [makeErrorResponse(429), makeOkResponse()]
    const fetchMock = jest.fn(async () => responses.shift()!)
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      maxRetries: 3,
      retryBaseMs: 1,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
    })
    t.log(makeEntry(makeSpan({ id: "a" })))
    await new Promise((r) => setTimeout(r, 5))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(t.getHealth().status).toBe("healthy")
    await t.close()
  })

  it("does not retry an OTLP 500 response", async () => {
    const fetchMock = jest.fn(async () => makeErrorResponse(500))
    const sleepMock = jest.fn(async () => {})
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      maxRetries: 3,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: sleepMock,
    })
    t.log(makeEntry(makeSpan({ id: "a" })))
    await t.close()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sleepMock).not.toHaveBeenCalled()
    expect(t.getHealth().droppedEntries).toBe(1)
  })

  it("honors Retry-After on retryable responses", async () => {
    const responses = [
      new Response("rate limited", { status: 429, headers: { "Retry-After": "2" } }),
      makeOkResponse(),
    ]
    const fetchMock = jest.fn(async () => responses.shift()!)
    const sleepMock = jest.fn(async () => {})
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      maxRetries: 1,
      retryBaseMs: 1,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: sleepMock,
      randomImpl: () => 0,
    })
    t.log(makeEntry(makeSpan({ id: "a" })))
    await t.close()

    // The second argument is the discard signal that ends the wait early.
    expect(sleepMock).toHaveBeenCalledWith(2_000, expect.any(AbortSignal))
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("drops the batch after exhausting retries on network errors", async () => {
    const fetchMock = jest.fn(async () => {
      throw new Error("network down")
    })
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      maxRetries: 2,
      retryBaseMs: 1,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
    })
    t.log(makeEntry(makeSpan({ id: "a" })))
    await new Promise((r) => setTimeout(r, 5))
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const health = t.getHealth()
    expect(health.droppedEntries).toBe(1)
    expect(health.lastError).toMatch(/network down/)
    await t.close()
  })
})

describe("OtlpHttpTransport content gate", () => {
  it("drops the final serialized batch when an allowed identifier contains PII", async () => {
    const fetchMock = jest.fn(async () => makeOkResponse())
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ providerName: "jane.doe@example.com" })))

    await new Promise((resolve) => setTimeout(resolve, 5))

    expect(fetchMock).not.toHaveBeenCalled()
    expect(t.getHealth()).toMatchObject({
      status: "degraded",
      droppedEntries: 1,
      lastError: "OTLP payload rejected by privacy gate",
    })
    await t.close()
  })

  it("strips content and exception messages when captureContent is off", async () => {
    let captured: unknown = null
    const fetchMock = jest.fn(async (_url, init) => {
      captured = JSON.parse(init!.body as string)
      return makeOkResponse()
    })
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(
      makeEntry(
        makeSpan({
          id: "a",
          inputPreview: "secret prompt",
          outputPreview: "secret reply",
          errorMessage: "private exception body",
          agentName: "private agent description",
          metadata: { filePath: "/private/file.txt", arbitrary: "private metadata" },
          events: [
            { at: 1_700_000_000_100, name: "exception", attributes: { message: "private event" } },
          ],
        })
      )
    )
    await new Promise((r) => setTimeout(r, 5))
    const body = captured as {
      resourceSpans: Array<{
        scopeSpans: Array<{ spans: Array<{ attributes: Array<{ key: string }> }> }>
      }>
    }
    const attrs = body.resourceSpans[0].scopeSpans[0].spans[0].attributes
    expect(attrs.find((a) => a.key === "gen_ai.input.messages")).toBeUndefined()
    expect(attrs.find((a) => a.key === "gen_ai.output.messages")).toBeUndefined()
    expect(JSON.stringify(body)).not.toContain("private exception body")
    expect(JSON.stringify(body)).not.toContain("private metadata")
    expect(JSON.stringify(body)).not.toContain("private event")
    await t.close()
  })

  // Audit F07: every span event was deleted, so a remote backend could not see
  // which provider served a turn or why it fell back. Only the routing
  // decision events travel, with their allow-listed attributes.
  it("exports only allow-listed routing events with metadata-grade attributes", async () => {
    let captured: unknown = null
    const fetchMock = jest.fn(async (_url, init) => {
      captured = JSON.parse(init!.body as string)
      return makeOkResponse()
    })
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(
      makeEntry(
        makeSpan({
          id: "a",
          events: [
            {
              at: 1_700_000_000_100,
              name: "routing.plan",
              attributes: {
                decisionId: "d-1",
                providerId: "openai",
                modelId: "openrouter/anthropic/claude",
                candidateCount: 2,
                reasonCodes: ["cheap", "free text reason"],
                judgeUsed: false,
                signals: { tokens: 12 },
                prompt: "private prompt text",
              },
            },
            {
              at: 1_700_000_000_200,
              name: "routing.fallback",
              attributes: { decisionId: "d-1", attemptIndex: 1, providerId: "anthropic" },
            },
            { at: 1_700_000_000_300, name: "message_delta", attributes: { textLength: 5 } },
          ],
        })
      )
    )
    await new Promise((r) => setTimeout(r, 5))
    const body = captured as {
      resourceSpans: Array<{
        scopeSpans: Array<{
          spans: Array<{
            events?: Array<{ name: string; attributes: Array<{ key: string; value: unknown }> }>
          }>
        }>
      }>
    }
    const events = body.resourceSpans[0].scopeSpans[0].spans[0].events ?? []
    expect(events.map((event) => event.name)).toEqual(["routing.plan", "routing.fallback"])
    const planKeys = events[0].attributes.map((attribute) => attribute.key)
    expect(planKeys).toEqual(
      expect.arrayContaining(["decisionId", "providerId", "modelId", "candidateCount", "judgeUsed"])
    )
    expect(planKeys).not.toContain("signals")
    expect(planKeys).not.toContain("prompt")
    expect(JSON.stringify(body)).not.toContain("private prompt text")
    expect(JSON.stringify(body)).not.toContain("free text reason")
    expect(JSON.stringify(body)).not.toContain("message_delta")
    await t.close()
  })

  // Audit F07: the chat turn's phases and a tool call's permission wait travel
  // with their codes and durations only; anything else on them stays local.
  it("exports turn phase and permission wait events with their allow-listed attributes", async () => {
    let captured: unknown = null
    const fetchMock = jest.fn(async (_url, init) => {
      captured = JSON.parse(init!.body as string)
      return makeOkResponse()
    })
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(
      makeEntry(
        makeSpan({
          id: "a",
          events: [
            { at: 1_700_000_000_010, name: "turn.admitted", attributes: { sinceSubmitMs: 10 } },
            { at: 1_700_000_000_020, name: "turn.dispatched", attributes: { sinceSubmitMs: 20 } },
            { at: 1_700_000_000_300, name: "turn.first_text", attributes: { sinceSubmitMs: 300 } },
            {
              at: 1_700_000_000_316,
              name: "turn.first_visible",
              attributes: { sinceSubmitMs: 316, text: "private reply text" },
            },
            { at: 1_700_000_000_400, name: "permission.requested" },
            {
              at: 1_700_000_001_400,
              name: "permission.resolved",
              attributes: { decision: "deny", waitMs: 1_000, message: "private denial text" },
            },
          ],
        })
      )
    )
    await new Promise((r) => setTimeout(r, 5))
    const body = captured as {
      resourceSpans: Array<{
        scopeSpans: Array<{
          spans: Array<{
            events?: Array<{ name: string; attributes?: Array<{ key: string; value: unknown }> }>
          }>
        }>
      }>
    }
    const events = body.resourceSpans[0].scopeSpans[0].spans[0].events ?? []
    expect(events.map((event) => event.name)).toEqual([
      "turn.admitted",
      "turn.dispatched",
      "turn.first_text",
      "turn.first_visible",
      "permission.requested",
      "permission.resolved",
    ])
    const keysOf = (name: string) =>
      (events.find((event) => event.name === name)?.attributes ?? []).map((a) => a.key)
    expect(keysOf("turn.first_visible")).toEqual(["sinceSubmitMs"])
    expect(keysOf("permission.requested")).toEqual([])
    expect(keysOf("permission.resolved").sort()).toEqual(["decision", "waitMs"])
    expect(JSON.stringify(body)).not.toContain("private reply text")
    expect(JSON.stringify(body)).not.toContain("private denial text")
    await t.close()
  })

  // Audit F07: `decision` is a closed vocabulary — the unanswered-ask
  // backstop's `timeout` travels apart from a refusal, and a value nobody
  // reviewed for egress stays local even when it is a safe token.
  it("exports a permission decision only from its closed vocabulary", async () => {
    const bodies: string[] = []
    const fetchMock = jest.fn(async (_url, init) => {
      bodies.push(init!.body as string)
      return makeOkResponse()
    })
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    const decisions = [...TOOL_PERMISSION_DECISIONS, "allow_always_for_repo"]
    decisions.forEach((decision, index) => {
      t.log(
        makeEntry(
          makeSpan({
            id: `p${index}`,
            events: [
              {
                at: 1_700_000_000_000,
                name: "permission.resolved",
                attributes: { decision, waitMs: 5 },
              },
            ],
          })
        )
      )
    })
    await new Promise((r) => setTimeout(r, 10))
    const exported = bodies.flatMap((body) =>
      (
        JSON.parse(body) as {
          resourceSpans: Array<{
            scopeSpans: Array<{
              spans: Array<{
                events?: Array<{
                  attributes?: Array<{ key: string; value: { stringValue?: string } }>
                }>
              }>
            }>
          }>
        }
      ).resourceSpans.flatMap((resource) =>
        resource.scopeSpans.flatMap((scope) =>
          scope.spans.map(
            (span) =>
              (span.events?.[0]?.attributes ?? []).find((a) => a.key === "decision")?.value
                .stringValue ?? null
          )
        )
      )
    )
    expect(exported).toEqual([...TOOL_PERMISSION_DECISIONS, null])
    await t.close()
  })

  // A reaped span's late real end reuses the span id; OTLP cannot update a
  // span, so remote destinations keep the row they already received.
  it("does not re-export a span the reaper settled before its real end", async () => {
    const fetchMock = jest.fn(async () => makeOkResponse())
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "a", status: "incomplete" })))
    await new Promise((r) => setTimeout(r, 5))
    t.log(makeEntry(makeSpan({ id: "a", metadata: { settledAfterReap: true } })))
    await new Promise((r) => setTimeout(r, 5))
    await t.flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(t.getHealth().droppedEntries).toBe(0)
    expect(t.getHealth().queueDepth).toBe(0)
    await t.close()
  })

  it("keeps content when captureContent is on and previews are clean", async () => {
    let captured: unknown = null
    const fetchMock = jest.fn(async (_url, init) => {
      captured = JSON.parse(init!.body as string)
      return makeOkResponse()
    })
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      captureContent: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "a", inputPreview: "hello", outputPreview: "world" })))
    await new Promise((r) => setTimeout(r, 5))
    const body = captured as {
      resourceSpans: Array<{
        scopeSpans: Array<{
          spans: Array<{ attributes: Array<{ key: string; value: { stringValue?: string } }> }>
        }>
      }>
    }
    const attrs = body.resourceSpans[0].scopeSpans[0].spans[0].attributes
    expect(attrs.find((a) => a.key === "gen_ai.input.messages")?.value.stringValue).toBe("hello")
    await t.close()
  })

  it("strips fields that fail the PII gate when capture is on", async () => {
    let captured: unknown = null
    const fetchMock = jest.fn(async (_url, init) => {
      captured = JSON.parse(init!.body as string)
      return makeOkResponse()
    })
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      captureContent: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(
      makeEntry(
        makeSpan({
          id: "a",
          inputPreview: "email me at jane.doe@example.com",
          outputPreview: "ok",
        })
      )
    )
    await new Promise((r) => setTimeout(r, 5))
    const body = captured as {
      resourceSpans: Array<{
        scopeSpans: Array<{ spans: Array<{ attributes: Array<{ key: string }> }> }>
      }>
    }
    const attrs = body.resourceSpans[0].scopeSpans[0].spans[0].attributes
    expect(attrs.find((a) => a.key === "gen_ai.input.messages")).toBeUndefined()
    expect(attrs.find((a) => a.key === "gen_ai.output.messages")).toBeDefined()
    await t.close()
  })
})

describe("OtlpHttpTransport options + resource", () => {
  it("forwards configured headers verbatim and applies resource metadata", async () => {
    let lastInit: RequestInit | undefined
    let body: unknown = null
    const fetchMock = jest.fn(async (_url, init) => {
      lastInit = init
      body = JSON.parse(init!.body as string)
      return makeOkResponse()
    })
    const t = new OtlpHttpTransport({
      endpoint: "https://otlp-gateway.example/v1/traces",
      headers: { Authorization: "Basic abc==" },
      resource: { serviceName: "svc-test", environment: "prod", serviceVersion: "1.2.3" },
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan()))
    await new Promise((r) => setTimeout(r, 5))
    expect((lastInit?.headers as Record<string, string>).Authorization).toBe("Basic abc==")
    const resAttrs = (
      body as {
        resourceSpans: Array<{
          resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> }
        }>
      }
    ).resourceSpans[0].resource.attributes
    expect(resAttrs.find((a) => a.key === "service.name")?.value.stringValue).toBe("svc-test")
    expect(resAttrs.find((a) => a.key === "deployment.environment.name")?.value.stringValue).toBe(
      "prod"
    )
    expect(resAttrs.find((a) => a.key === "service.version")?.value.stringValue).toBe("1.2.3")
    await t.close()
  })

  it("updateOptions can change endpoint and headers at runtime", async () => {
    const fetchMock = jest.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      makeOkResponse()
    )
    const t = new OtlpHttpTransport({
      endpoint: "http://a.local/v1/traces",
      headers: { "X-Tenant": "v1" },
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.updateOptions({ endpoint: "http://b.local/v1/traces", headers: { "X-Tenant": "v2" } })
    t.log(makeEntry(makeSpan()))
    await new Promise((r) => setTimeout(r, 5))
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("http://b.local/v1/traces")
    expect((init?.headers as Record<string, string>)["X-Tenant"]).toBe("v2")
    await t.close()
  })

  it("discards old in-flight work before switching an authenticated destination", async () => {
    let resolveFirst!: (response: Response) => void
    const firstRequest = new Promise<Response>((resolve) => {
      resolveFirst = resolve
    })
    const fetchMock = jest
      .fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
      .mockImplementationOnce(async () => firstRequest)
      .mockImplementation(async () => makeOkResponse())
    const t = new OtlpHttpTransport({
      endpoint: "http://a.local/v1/traces",
      destinationFingerprint: "project-a",
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "old" })))
    await Promise.resolve()
    const oldSignal = fetchMock.mock.calls[0]?.[1]?.signal

    t.updateOptions({
      endpoint: "http://b.local/v1/traces",
      destinationFingerprint: "project-b",
    })
    t.log(makeEntry(makeSpan({ id: "new" })))
    resolveFirst(makeOkResponse())
    await t.close()

    expect(oldSignal?.aborted).toBe(true)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://a.local/v1/traces",
      "http://b.local/v1/traces",
    ])
  })
})

describe("drop attribution", () => {
  it("attributes an export failure to ship-failed and keeps the totals honest", async () => {
    const { dropCountsSumTo } = await import("@cognia/logging/types/transport")
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      maxRetries: 0,
      fetchImpl: (async () => makeErrorResponse(500)) as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "a" })))
    await t.flush()

    const health = t.getHealth()
    expect(health.droppedEntries).toBeGreaterThan(0)
    expect(health.droppedByReason?.["ship-failed"]).toBe(health.droppedEntries)
    expect(dropCountsSumTo(health)).toBe(true)
  })

  it("attributes a consent discard to shutdown-discarded, not to a shipping failure", async () => {
    const { dropCountsSumTo } = await import("@cognia/logging/types/transport")
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 100,
      flushInterval: 0,
      fetchImpl: (async () => makeOkResponse()) as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "a" })))
    t.discardPending()

    const health = t.getHealth()
    expect(health.droppedEntries).toBeGreaterThan(0)
    expect(health.droppedByReason?.["shutdown-discarded"]).toBe(health.droppedEntries)
    expect(health.droppedByReason?.["ship-failed"]).toBeUndefined()
    expect(dropCountsSumTo(health)).toBe(true)
  })

  it("starts with nothing lost and nothing to explain", async () => {
    const { dropCountsSumTo } = await import("@cognia/logging/types/transport")
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      flushInterval: 0,
      fetchImpl: (async () => makeOkResponse()) as unknown as typeof fetch,
    })
    const health = t.getHealth()
    expect(health.droppedEntries).toBe(0)
    expect(dropCountsSumTo(health)).toBe(true)
  })
})

describe("OtlpHttpTransport receiver acknowledgement (OTLP partialSuccess)", () => {
  function partialResponse(rejectedSpans: number | string, errorMessage = "bad attribute") {
    return new Response(JSON.stringify({ partialSuccess: { rejectedSpans, errorMessage } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }

  it("counts rejected spans as drops, does not retry, and reports degraded", async () => {
    const fetchMock = jest.fn(async () => partialResponse("1"))
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 3,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
    })
    t.log(makeEntry(makeSpan({ id: "a", spanId: "aaaaaaaaaaaaaaaa" })))
    t.log(makeEntry(makeSpan({ id: "b", spanId: "bbbbbbbbbbbbbbbb" })))
    t.log(makeEntry(makeSpan({ id: "c", spanId: "cccccccccccccccc" })))
    await t.flush()

    const health = t.getHealth()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(health.status).toBe("degraded")
    expect(health.droppedEntries).toBe(1)
    expect(health.droppedByReason).toEqual({ "partially-rejected": 1 })
    expect(health.permanentFailures).toBe(1)
    expect(health.retryCount).toBe(0)
    // Two of three spans landed, so the receiver did accept something.
    expect(health.lastSuccessAt).toBeDefined()
    expect(health.lastError).toBe("OTLP receiver rejected 1 of 3 spans: bad attribute")
    expect(dropCountsSumTo(health)).toBe(true)
    await t.close()
  })

  it("treats a partialSuccess with zero rejected spans as a full acceptance", async () => {
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: (async () => partialResponse(0, "warning only")) as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan()))
    await t.flush()
    expect(t.getHealth()).toMatchObject({ status: "healthy", droppedEntries: 0 })
    await t.close()
  })

  it("recovers to healthy once a later batch is fully accepted", async () => {
    const fetchMock = jest
      .fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
      .mockImplementationOnce(async () => partialResponse(1))
      .mockImplementation(async () => makeOkResponse())
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "a" })))
    await t.flush()
    expect(t.getHealth().status).toBe("degraded")
    t.log(makeEntry(makeSpan({ id: "b", spanId: "bbbbbbbbbbbbbbbb" })))
    await t.flush()
    expect(t.getHealth()).toMatchObject({ status: "healthy", droppedEntries: 1 })
    await t.close()
  })

  it("separates permanent rejections from transient failures", async () => {
    const fetchMock = jest
      .fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
      .mockImplementationOnce(async () => makeErrorResponse(503))
      .mockImplementationOnce(async () => {
        throw new TypeError("network down")
      })
      .mockImplementationOnce(async () => makeOkResponse())
      .mockImplementationOnce(async () => new Response("schema mismatch", { status: 400 }))
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 1,
      flushInterval: 0,
      maxRetries: 3,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
    })
    t.log(makeEntry(makeSpan({ id: "a" })))
    await t.flush()
    const afterRecovery = t.getHealth()
    expect(afterRecovery).toMatchObject({
      status: "healthy",
      transientFailures: 2,
      permanentFailures: 0,
    })
    const recoveredAt = afterRecovery.lastSuccessAt
    expect(recoveredAt).toBeDefined()

    t.log(makeEntry(makeSpan({ id: "b", spanId: "bbbbbbbbbbbbbbbb" })))
    await t.flush()
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(t.getHealth()).toMatchObject({
      status: "degraded",
      transientFailures: 2,
      permanentFailures: 1,
      lastSuccessAt: recoveredAt,
      lastError: "OTLP rejected with 400: schema mismatch",
      droppedByReason: { "ship-failed": 1 },
    })
    await t.close()
  })
})

describe("OtlpHttpTransport queue isolation (F09)", () => {
  it("never delivers spans queued for one endpoint to the next one", async () => {
    const fetchMock = jest.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      makeOkResponse()
    )
    const t = new OtlpHttpTransport({
      endpoint: "http://a.local/v1/traces",
      bufferSize: 100,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "for-a-1", spanId: "aaaaaaaaaaaaaaa1" })))
    t.log(makeEntry(makeSpan({ id: "for-a-2", spanId: "aaaaaaaaaaaaaaa2" })))

    // No fingerprint involved: the endpoint alone names the queue.
    t.updateOptions({ endpoint: "http://b.local/v1/traces" })
    t.log(makeEntry(makeSpan({ id: "for-b", spanId: "bbbbbbbbbbbbbbb1" })))
    await t.close()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("http://b.local/v1/traces")
    const sent = JSON.parse(init!.body as string).resourceSpans[0].scopeSpans[0].spans
    expect(sent.map((span: { spanId: string }) => span.spanId)).toEqual(["bbbbbbbbbbbbbbb1"])
    const health = t.getHealth()
    expect(health.droppedByReason).toEqual({ "destination-changed": 2 })
    expect(dropCountsSumTo(health)).toBe(true)
  })

  it("treats a credential change on the same endpoint as a new destination", async () => {
    const fetchMock = jest.fn(async () => makeOkResponse())
    const t = new OtlpHttpTransport({
      endpoint: "https://collector.example/v1/traces",
      destinationFingerprint: "grafanaCloud|111",
      bufferSize: 100,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "tenant-111" })))
    t.updateOptions({ destinationFingerprint: "grafanaCloud|222" })
    await t.close()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(t.getHealth().droppedByReason).toEqual({ "destination-changed": 1 })
  })

  it("keeps the queue when options change but the destination does not", async () => {
    const fetchMock = jest.fn(async () => makeOkResponse())
    const t = new OtlpHttpTransport({
      endpoint: "http://a.local/v1/traces",
      destinationFingerprint: "none",
      bufferSize: 100,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(makeEntry(makeSpan({ id: "kept" })))
    t.updateOptions({ endpoint: "http://a.local/v1/traces", destinationFingerprint: "none" })
    await t.close()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(t.getHealth().droppedEntries).toBe(0)
  })

  // Audit A07: a split batch settles chunk by chunk. A chunk the old receiver
  // already accepted is delivered, not "discarded" by a later switch.
  it("counts only the unsent chunk of a split batch as destination-changed", async () => {
    let releaseSecond: (() => void) | null = null
    const urls: string[] = []
    const fetchMock = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(url))
      if (urls.length === 1) return makeOkResponse()
      // The second chunk hangs until the switch aborts it.
      return new Promise<Response>((resolve, reject) => {
        releaseSecond = () => resolve(makeOkResponse())
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError"))
        )
      })
    })
    const t = new OtlpHttpTransport({
      endpoint: "http://a.local/v1/traces",
      bufferSize: 10,
      flushInterval: 0,
      maxRetries: 0,
      maxRequestBytes: 1_600,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    t.log(
      makeEntry(makeSpan({ id: "a", spanId: "aaaaaaaaaaaaaaa1", providerName: "a".repeat(300) }))
    )
    t.log(
      makeEntry(makeSpan({ id: "b", spanId: "aaaaaaaaaaaaaaa2", providerName: "b".repeat(300) }))
    )
    const flushing = t.flush()
    while (fetchMock.mock.calls.length < 2) await new Promise((r) => setTimeout(r, 0))
    expect(t.getPendingCount()).toBe(1)

    t.updateOptions({ endpoint: "http://b.local/v1/traces" })
    await flushing
    expect(releaseSecond).not.toBeNull()

    const health = t.getHealth()
    expect(health.droppedByReason).toEqual({ "destination-changed": 1 })
    expect(health.droppedEntries).toBe(1)
    expect(dropCountsSumTo(health)).toBe(true)
    expect(t.getPendingCount()).toBe(0)
    await t.close()
  })

  // Audit A07: the old endpoint's Retry-After wait must not hold the single
  // drain the new endpoint's first batch needs.
  it("ends the old destination's retry wait when the destination switches", async () => {
    const calls: string[] = []
    const fetchMock = jest.fn(async (url: RequestInfo | URL) => {
      calls.push(String(url))
      if (String(url).startsWith("http://a.local")) {
        return new Response("busy", { status: 503, headers: { "Retry-After": "30" } })
      }
      return makeOkResponse()
    })
    let sleepStarted: (() => void) | null = null
    const started = new Promise<void>((resolve) => {
      sleepStarted = resolve
    })
    // An injected sleep that never ends on its own: only the discard ends it.
    const sleepMock = jest.fn((_ms: number, _signal?: AbortSignal) => {
      sleepStarted?.()
      return new Promise<void>(() => {})
    })
    const t = new OtlpHttpTransport({
      endpoint: "http://a.local/v1/traces",
      bufferSize: 100,
      flushInterval: 0,
      maxRetries: 3,
      retryBaseMs: 1,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: sleepMock,
      randomImpl: () => 0,
    })
    t.log(makeEntry(makeSpan({ id: "for-a", spanId: "aaaaaaaaaaaaaaa1" })))
    const first = t.flush()
    await started
    expect(sleepMock).toHaveBeenCalledWith(30_000, expect.any(AbortSignal))

    t.updateOptions({ endpoint: "http://b.local/v1/traces" })
    t.log(makeEntry(makeSpan({ id: "for-b", spanId: "bbbbbbbbbbbbbbb1" })))
    await first
    await t.flush()

    expect(calls).toEqual(["http://a.local/v1/traces", "http://b.local/v1/traces"])
    const health = t.getHealth()
    expect(health.droppedByReason).toEqual({ "destination-changed": 1 })
    expect(health.status).toBe("healthy")
    await t.close()
  })
})

describe("OtlpHttpTransport drain scheduling (A03)", () => {
  it("runs one drain for a 10,000-span burst and conserves every span", async () => {
    let releaseNetwork!: () => void
    const networkStalled = new Promise<void>((resolve) => {
      releaseNetwork = resolve
    })
    let sentSpans = 0
    const fetchMock = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      await networkStalled
      sentSpans += JSON.parse(init!.body as string).resourceSpans[0].scopeSpans[0].spans.length
      return makeOkResponse()
    })
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 32,
      maxQueueEntries: 128,
      flushInterval: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    // A drain is one loop of `SingleDrain`; its passes must never overlap.
    const loops = jest.spyOn(
      SingleDrain.prototype as unknown as { loop: () => Promise<void> },
      "loop"
    )
    const target = t as unknown as { flushQueuedBatches: () => Promise<void> }
    const original = target.flushQueuedBatches.bind(t)
    let concurrent = 0
    let maxConcurrent = 0
    target.flushQueuedBatches = async () => {
      concurrent += 1
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      try {
        await original()
      } finally {
        concurrent -= 1
      }
    }

    const total = 10_000
    for (let index = 0; index < total; index += 1) {
      t.log(makeEntry(makeSpan({ id: `s${index}`, spanId: index.toString(16).padStart(16, "0") })))
    }
    await Promise.resolve()
    await Promise.resolve()
    expect(loops).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    releaseNetwork()
    // Joins the running drain instead of queueing a second one.
    await t.flush()
    const health = t.getHealth()
    expect(loops).toHaveBeenCalledTimes(1)
    expect(maxConcurrent).toBe(1)
    expect(health.queueDepth).toBe(0)
    expect(sentSpans + health.droppedEntries).toBe(total)
    expect(health.droppedByReason).toEqual({ "overflow-evicted": health.droppedEntries })
    await t.close()
    loops.mockRestore()
  })
})

describe("OtlpHttpTransport wire format (A01, A02)", () => {
  const FIXTURE_PATH = path.resolve(__dirname, "../../../protocol/fixtures/otlp-trace-request.json")
  const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"

  /** A turn with a model call, a timing-less provider failure and a nested tool call. */
  function fixtureSpans(): AgentTraceSpan[] {
    const base = {
      traceId: TRACE_ID,
      providerName: "anthropic",
      sessionId: "session-fixture",
      surface: "chat" as const,
      runId: "run-fixture",
      turnId: "turn-fixture",
    }
    return [
      {
        ...base,
        id: "00f067aa0ba902b7",
        spanId: "00f067aa0ba902b7",
        operationName: "invoke_agent",
        agentId: "agent-fixture",
        spanKind: "internal",
        status: "ok",
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_000_900,
        durationMs: 900,
      },
      {
        ...base,
        id: "53995c3f42cd8ad8",
        spanId: "53995c3f42cd8ad8",
        parentSpanId: "00f067aa0ba902b7",
        operationName: "chat",
        requestModel: "claude-opus-4-7",
        responseModel: "claude-opus-4-7",
        spanKind: "client",
        status: "ok",
        startTime: 1_700_000_000_010,
        endTime: 1_700_000_000_610,
        durationMs: 600,
        usage: { inputTokens: 120, outputTokens: 40, cacheReadTokens: 0, cacheCreationTokens: 0 },
        finishReasons: ["tool_use"],
      },
      {
        ...base,
        id: "a1b2c3d4e5f60718",
        spanId: "a1b2c3d4e5f60718",
        parentSpanId: "53995c3f42cd8ad8",
        operationName: "execute_tool",
        toolName: "list_files",
        spanKind: "internal",
        status: "ok",
        startTime: 1_700_000_000_620,
        endTime: 1_700_000_000_700,
        durationMs: 80,
        metadata: { toolUseId: "toolu_fixture", branch: "local-only" },
      },
      {
        ...base,
        id: "0badc0ffee000001",
        spanId: "0badc0ffee000001",
        parentSpanId: "00f067aa0ba902b7",
        operationName: "chat",
        requestModel: "claude-opus-4-7",
        spanKind: "client",
        status: "error",
        errorType: "provider_error",
        errorMessage: "upstream reset",
        startTime: 1_700_000_000_800,
        endTime: 1_700_000_000_800,
        durationMs: 0,
        metadata: { latencyKnown: false, accountingParentSpanId: "00f067aa0ba902b7" },
      },
    ]
  }

  it("sends exactly the committed OTLP/JSON request that the standard decoder accepts", async () => {
    let body: unknown
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      resource: { serviceName: "cognia-ai", environment: "fixture" },
      bufferSize: 100,
      flushInterval: 0,
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        body = JSON.parse(init!.body as string)
        return makeOkResponse()
      }) as unknown as typeof fetch,
    })
    for (const span of fixtureSpans()) t.log(makeEntry(span))
    await t.close()

    // `crates/cognia-observability` decodes this same file with the official
    // opentelemetry-proto 0.33.1 serde decoder; a drift on either side fails one of them.
    expect(body).toEqual(JSON.parse(readFileSync(FIXTURE_PATH, "utf8")))
  })

  it("exports latencyKnown and nothing else from span metadata", async () => {
    let attributes: Array<{ key: string; value: unknown }> = []
    const t = new OtlpHttpTransport({
      endpoint: "http://collector.local/v1/traces",
      bufferSize: 100,
      flushInterval: 0,
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        attributes = JSON.parse(init!.body as string).resourceSpans[0].scopeSpans[0].spans[0]
          .attributes
        return makeOkResponse()
      }) as unknown as typeof fetch,
    })
    t.log(makeEntry(fixtureSpans()[3]))
    await t.close()

    expect(attributes).toContainEqual({ key: "cognia.latency.known", value: { boolValue: false } })
    expect(attributes.some((attribute) => attribute.key.startsWith("cognia.metadata."))).toBe(false)
  })
})
