/** @jest-environment jsdom */

import type { AgentTraceSpan } from "@cognia/agent-trace"
import { spanToLogEntry } from "@cognia/agent-trace/span-to-log-entry"
import type { StructuredLogEntry } from "@cognia/logging/types"

import { createLangfuseTransport, LangfuseTransport } from "./langfuse-transport"

function makeSpan(overrides: Partial<AgentTraceSpan> = {}): AgentTraceSpan {
  return {
    id: "1111222233334444",
    traceId: "deadbeefdeadbeefdeadbeefdeadbeef",
    spanId: "1111222233334444",
    startTime: 1_700_000_000_000,
    endTime: 1_700_000_000_100,
    operationName: "chat",
    providerName: "anthropic",
    requestModel: "claude-sonnet-4-5",
    sessionId: "session-1",
    surface: "chat",
    inputPreview: "model input",
    outputPreview: "model output",
    ...overrides,
  }
}

function ordinaryLog(): StructuredLogEntry {
  return {
    id: "log-1",
    timestamp: "2026-08-26T00:00:00.000Z",
    level: "error",
    message: "ordinary application log",
    module: "test",
  }
}

describe("LangfuseTransport", () => {
  it("sends only AgentTrace spans through the Cognia Host", async () => {
    const batches: unknown[] = []
    const hostIngest = jest.fn(async (batch) => {
      batches.push(batch)
      return { status: 202 }
    })
    const transport = new LangfuseTransport({
      enabled: true,
      baseUrl: "https://langfuse.example/",
      publicKey: "pk-native",
      secretKeyConfigured: true,
      environment: "staging",
      captureModelContent: false,
      captureToolContent: false,
      bufferSize: 99,
      flushInterval: 0,
      hostIngest,
    })

    transport.log(ordinaryLog())
    transport.log(spanToLogEntry(makeSpan()))
    await transport.flush()

    expect(hostIngest).toHaveBeenCalledTimes(1)
    const body = JSON.stringify(batches)
    expect(body).toContain('"schemaVersion":1')
    expect(body).toContain('"operationName":"chat"')
    expect(body).not.toContain("trace-create")
    expect(body).not.toContain("event-create")
    expect(body).not.toContain("ordinary application log")
    expect(body).not.toContain("model input")
    expect(body).not.toContain("model output")
    await transport.close()
  })

  it.each([
    [false, false, false, false],
    [true, false, true, false],
    [false, true, false, true],
    [true, true, true, true],
  ])(
    "applies independent model/tool content consent (%s, %s)",
    async (captureModelContent, captureToolContent, expectModel, expectTool) => {
      const batches: unknown[] = []
      const transport = createLangfuseTransport({
        enabled: true,
        baseUrl: "https://langfuse.example",
        publicKey: "pk-native",
        secretKeyConfigured: true,
        environment: "test",
        captureModelContent,
        captureToolContent,
        bufferSize: 99,
        flushInterval: 0,
        hostIngest: jest.fn(async (batch) => {
          batches.push(batch)
          return { status: 202 }
        }),
      })
      transport.log(spanToLogEntry(makeSpan()))
      transport.log(
        spanToLogEntry(
          makeSpan({
            id: "2222333344445555",
            spanId: "2222333344445555",
            operationName: "execute_tool",
            toolName: "search",
            inputPreview: "tool input",
            outputPreview: "tool output",
          })
        )
      )
      transport.log(
        spanToLogEntry(
          makeSpan({
            id: "3333444455556666",
            spanId: "3333444455556666",
            operationName: "retrieval",
            inputPreview: "private retrieval query",
            outputPreview: "private retrieved documents",
          })
        )
      )

      await transport.flush()

      const wire = JSON.stringify(batches)
      expect(wire.includes("model input")).toBe(expectModel)
      expect(wire.includes("model output")).toBe(expectModel)
      expect(wire.includes("tool input")).toBe(expectTool)
      expect(wire.includes("tool output")).toBe(expectTool)
      expect(wire).not.toContain("private retrieval query")
      expect(wire).not.toContain("private retrieved documents")
      await transport.close()
    }
  )

  it("deduplicates a completed span ID before export", async () => {
    const batches: Array<{ schemaVersion: 1; spans: AgentTraceSpan[] }> = []
    const transport = createLangfuseTransport({
      enabled: true,
      baseUrl: "https://langfuse.example",
      publicKey: "pk-native",
      secretKeyConfigured: true,
      environment: "test",
      captureModelContent: false,
      captureToolContent: false,
      bufferSize: 99,
      flushInterval: 0,
      hostIngest: jest.fn(async (batch) => {
        batches.push(batch)
        return { status: 202 }
      }),
    })
    const entry = spanToLogEntry(makeSpan())
    transport.log(entry)
    transport.log(entry)

    await transport.flush()

    expect(batches[0].spans).toHaveLength(1)
    expect(transport.getHealth().droppedEntries).toBe(1)
    await transport.close()
  })

  it("routes a versioned AgentTrace batch through the Cognia Host", async () => {
    const hostIngest = jest.fn(
      async (
        ..._args: Parameters<
          NonNullable<Parameters<typeof createLangfuseTransport>[0]["hostIngest"]>
        >
      ) => ({ status: 202 })
    )
    const transport = createLangfuseTransport({
      enabled: true,
      baseUrl: "https://langfuse.example",
      publicKey: "pk-native",
      secretKeyConfigured: true,
      environment: "test",
      captureModelContent: false,
      captureToolContent: false,
      bufferSize: 99,
      flushInterval: 0,
      hostIngest,
    })
    transport.log(spanToLogEntry(makeSpan()))

    await transport.flush()

    expect(hostIngest).toHaveBeenCalledWith({
      schemaVersion: 1,
      spans: [expect.objectContaining({ traceId: makeSpan().traceId })],
      destination: { baseUrl: "https://langfuse.example", publicKey: "pk-native" },
      timeoutMs: 10_000,
    })
    expect(hostIngest.mock.calls[0][0].spans[0]).not.toHaveProperty("inputPreview")
    const wire = JSON.stringify(hostIngest.mock.calls)
    expect(wire).not.toMatch(/authorization|secretKey|endpoint/i)
    await transport.close()
  })

  it("stays degraded and sends nothing until both project keys are configured", async () => {
    const hostIngest = jest.fn(
      async (
        ..._args: Parameters<
          NonNullable<Parameters<typeof createLangfuseTransport>[0]["hostIngest"]>
        >
      ) => ({ status: 202 })
    )
    const transport = createLangfuseTransport({
      enabled: true,
      baseUrl: "https://langfuse.example",
      publicKey: "pk-native",
      secretKeyConfigured: false,
      environment: "test",
      captureModelContent: false,
      captureToolContent: false,
      flushInterval: 0,
      hostIngest,
    })
    transport.log(spanToLogEntry(makeSpan()))
    await transport.flush()

    expect(hostIngest).not.toHaveBeenCalled()
    expect(transport.getHealth().status).toBe("degraded")
    await transport.close()
  })

  // Audit A03: the Host call ignored the transport's abort signal, so neither
  // the request timeout nor a discarded queue could release the drain.
  it("abandons a Host call the transport aborted", async () => {
    let calls = 0
    const hostIngest = jest.fn(() => {
      calls += 1
      return new Promise<{ status: number }>(() => {})
    })
    const transport = createLangfuseTransport({
      enabled: true,
      baseUrl: "https://langfuse.example",
      publicKey: "pk-native",
      secretKeyConfigured: true,
      environment: "test",
      captureModelContent: false,
      captureToolContent: false,
      bufferSize: 99,
      flushInterval: 0,
      maxRetries: 0,
      requestTimeoutMs: 10,
      hostIngest,
    })
    transport.log(spanToLogEntry(makeSpan()))
    await transport.flush()
    expect(calls).toBe(1)
    const health = transport.getHealth()
    expect(health.queueDepth).toBe(0)
    expect(health.droppedEntries).toBe(1)
    await transport.close()
  })

  // Audit A06: a 2xx where Langfuse took fewer spans than were sent counted
  // the whole batch as delivered.
  it("counts spans the Host reports as not accepted as rejected", async () => {
    const hostIngest = jest.fn(async () => ({ status: 200, acceptedSpans: 1, duplicateSpans: 0 }))
    const transport = createLangfuseTransport({
      enabled: true,
      baseUrl: "https://langfuse.example",
      publicKey: "pk-native",
      secretKeyConfigured: true,
      environment: "test",
      captureModelContent: false,
      captureToolContent: false,
      bufferSize: 99,
      flushInterval: 0,
      hostIngest,
    })
    transport.log(spanToLogEntry(makeSpan({ id: "a", spanId: "aaaaaaaaaaaaaaaa" })))
    transport.log(spanToLogEntry(makeSpan({ id: "b", spanId: "bbbbbbbbbbbbbbbb" })))
    await transport.flush()
    const health = transport.getHealth()
    expect(health.status).toBe("degraded")
    expect(health.droppedByReason).toMatchObject({ "partially-rejected": 1 })
    await transport.close()
  })

  it("does not count Host duplicates as rejections", async () => {
    const hostIngest = jest.fn(async () => ({ status: 202, acceptedSpans: 0, duplicateSpans: 1 }))
    const transport = createLangfuseTransport({
      enabled: true,
      baseUrl: "https://langfuse.example",
      publicKey: "pk-native",
      secretKeyConfigured: true,
      environment: "test",
      captureModelContent: false,
      captureToolContent: false,
      bufferSize: 99,
      flushInterval: 0,
      hostIngest,
    })
    transport.log(spanToLogEntry(makeSpan()))
    await transport.flush()
    expect(transport.getHealth().droppedEntries).toBe(0)
    expect(transport.getHealth().status).toBe("healthy")
    await transport.close()
  })

  it("drops a batch the Host refused as collected for another destination", async () => {
    const hostIngest = jest.fn(async () => ({ status: 409, acceptedSpans: 0, duplicateSpans: 0 }))
    const transport = createLangfuseTransport({
      enabled: true,
      baseUrl: "https://langfuse.example",
      publicKey: "pk-native",
      secretKeyConfigured: true,
      environment: "test",
      captureModelContent: false,
      captureToolContent: false,
      bufferSize: 99,
      flushInterval: 0,
      maxRetries: 3,
      retryBaseMs: 0,
      hostIngest,
    })
    transport.log(spanToLogEntry(makeSpan()))
    await transport.flush()
    expect(hostIngest).toHaveBeenCalledTimes(1)
    expect(transport.getHealth().queueDepth).toBe(0)
    expect(transport.getHealth().droppedEntries).toBe(1)
    await transport.close()
  })

  it("forwards requestTimeoutMs on the Host batch so Rust bounds retries to the same budget", async () => {
    const batches: unknown[] = []
    const hostIngest = jest.fn(async (batch) => {
      batches.push(batch)
      return { status: 202, acceptedSpans: 1, duplicateSpans: 0 }
    })
    const transport = createLangfuseTransport({
      enabled: true,
      baseUrl: "https://langfuse.example",
      publicKey: "pk-native",
      secretKeyConfigured: true,
      environment: "test",
      captureModelContent: false,
      captureToolContent: false,
      bufferSize: 99,
      flushInterval: 0,
      requestTimeoutMs: 2500,
      hostIngest,
    })
    transport.log(spanToLogEntry(makeSpan()))
    await transport.flush()
    expect(batches[0]).toMatchObject({ timeoutMs: 2500 })
    await transport.close()
  })

  it("drops a 422 invalid-upstream HTML answer without retrying and forwards allow-listed events", async () => {
    const batches: unknown[] = []
    const hostIngest = jest.fn(async (batch) => {
      batches.push(batch)
      return { status: 422, acceptedSpans: 0, duplicateSpans: 0 }
    })
    const transport = createLangfuseTransport({
      enabled: true,
      baseUrl: "https://langfuse.example",
      publicKey: "pk-native",
      secretKeyConfigured: true,
      environment: "test",
      captureModelContent: false,
      captureToolContent: false,
      bufferSize: 99,
      flushInterval: 0,
      maxRetries: 3,
      retryBaseMs: 0,
      hostIngest,
    })
    transport.log(
      spanToLogEntry(
        makeSpan({
          events: [
            { name: "turn.first_text", at: 1_700_000_000_050, attributes: { sinceSubmitMs: 50 } },
            { name: "external.raw_delta", at: 1_700_000_000_060, attributes: { text: "secret" } },
          ],
        })
      )
    )
    await transport.flush()
    expect(hostIngest).toHaveBeenCalledTimes(1)
    expect(transport.getHealth().permanentFailures).toBe(1)
    expect(transport.getHealth().transientFailures).toBe(0)
    expect((batches[0] as { spans: Array<{ events?: unknown[] }> }).spans[0].events).toEqual([
      { name: "turn.first_text", at: 1_700_000_000_050, attributes: { sinceSubmitMs: 50 } },
    ])
    await transport.close()
  })
})
