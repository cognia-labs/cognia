import type { AgentTraceSpan } from "@cognia/agent-trace"
import { accountingSpans } from "@cognia/agent-trace/accounting"
import {
  __resetAgentTraceEmitterForTesting,
  setAgentTraceWriter,
} from "@cognia/agent-trace/emitter"
import { isLocalOnlySpan } from "@cognia/agent-trace/span-locality"

import { createStandaloneStepSpans, standaloneCallUsage } from "./standalone-step-spans"

const TRACE_ID = "a".repeat(32)
const ROOT = "b".repeat(16)

/** AI SDK v7 `LanguageModelUsage`: `inputTokens` is the WHOLE prompt. */
const v7Usage = (noCache: number, cacheRead: number, output: number) => ({
  inputTokens: noCache + cacheRead,
  inputTokenDetails: { noCacheTokens: noCache, cacheReadTokens: cacheRead, cacheWriteTokens: 0 },
  outputTokens: output,
})

let spans: AgentTraceSpan[] = []
let clock = 0
beforeEach(() => {
  __resetAgentTraceEmitterForTesting()
  spans = []
  clock = 1_000
  setAgentTraceWriter((span) => spans.push(span))
})

function recorder(over: Partial<Parameters<typeof createStandaloneStepSpans>[0]> = {}) {
  const counter = { steps: 0 }
  const make = (more: Partial<Parameters<typeof createStandaloneStepSpans>[0]> = {}) =>
    createStandaloneStepSpans(
      {
        sessionId: "s1",
        traceId: TRACE_ID,
        parentSpanId: ROOT,
        providerId: "openai",
        requestModel: "gpt-5.6",
        attempt: 1,
        fallback: false,
        now: () => clock,
        ...over,
        ...more,
      },
      counter
    )
  return { steps: make(), make }
}

describe("createStandaloneStepSpans", () => {
  it("records each model call as a chat child of the turn root naming its candidate", () => {
    const { steps } = recorder({ attempt: 2, fallback: true })
    steps.observe({ type: "start-step", request: {}, warnings: [] })
    clock += 900
    steps.observe({ type: "text-delta", text: "SECRET OUTPUT" })
    steps.observe({
      type: "finish-step",
      finishReason: "tool-calls",
      usage: v7Usage(60, 400, 30),
      response: { modelId: "gpt-5.6-2026" },
    })
    clock += 200
    steps.observe({ type: "start-step" })
    clock += 500
    steps.observe({ type: "finish-step", finishReason: "stop", usage: v7Usage(40, 500, 20) })
    steps.settle("ended")

    expect(spans).toHaveLength(2)
    expect(spans[0]).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: ROOT,
      operationName: "chat",
      providerName: "openai",
      sessionId: "s1",
      surface: "chat",
      spanKind: "client",
      requestModel: "gpt-5.6",
      responseModel: "gpt-5.6-2026",
      startTime: 1_000,
      durationMs: 900,
      status: "ok",
      finishReasons: ["tool-calls"],
      // In the turn's terms: the uncached prompt beside the cache reads.
      usage: { inputTokens: 60, outputTokens: 30, cacheReadTokens: 400, cacheCreationTokens: 0 },
      metadata: {
        providerId: "openai",
        accountingScope: "component",
        stepIndex: 1,
        attempt: 2,
        routingFallback: true,
      },
    })
    expect(spans[1]).toMatchObject({
      startTime: 2_100,
      durationMs: 500,
      metadata: { stepIndex: 2 },
    })
    expect(JSON.stringify(spans)).not.toContain("SECRET")
    // The webview's own record of the calls: nothing else exports them.
    expect(spans.some(isLocalOnlySpan)).toBe(false)
  })

  it("counts the calls once with the turn root that reports the turn's usage", () => {
    const { steps } = recorder()
    steps.observe({ type: "start-step" })
    steps.observe({ type: "finish-step", finishReason: "tool-calls", usage: v7Usage(60, 400, 30) })
    steps.observe({ type: "start-step" })
    steps.observe({ type: "finish-step", finishReason: "stop", usage: v7Usage(40, 500, 20) })
    const root: AgentTraceSpan = {
      id: ROOT,
      spanId: ROOT,
      traceId: TRACE_ID,
      startTime: 0,
      operationName: "invoke_agent",
      providerName: "openai",
      sessionId: "s1",
      surface: "chat",
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 900, cacheCreationTokens: 0 },
    }
    const total = (rows: AgentTraceSpan[]) =>
      rows.reduce(
        (sum, row) => ({
          input: sum.input + (row.usage?.inputTokens ?? 0),
          output: sum.output + (row.usage?.outputTokens ?? 0),
        }),
        { input: 0, output: 0 }
      )
    expect(total(accountingSpans([root, ...spans]))).toEqual({ input: 100, output: 50 })
    expect(total(accountingSpans([{ ...root, usage: undefined }, ...spans]))).toEqual({
      input: 100,
      output: 50,
    })
  })

  it("numbers calls across the turn's attempts", () => {
    const { steps, make } = recorder()
    steps.observe({ type: "start-step" })
    steps.observe({ type: "finish-step", finishReason: "other" })
    const retry = make({ attempt: 2 })
    retry.observe({ type: "start-step" })
    retry.observe({ type: "finish-step", finishReason: "stop" })
    expect(spans.map((span) => span.metadata?.stepIndex)).toEqual([1, 2])
    expect(spans.map((span) => span.metadata?.attempt)).toEqual([1, 2])
    // No usage reported, none invented.
    expect(spans[0]?.usage).toBeUndefined()
  })

  it("ends a call the attempt left open the way the attempt ended", () => {
    const ends = ["stopped", "refused", "ended"] as const
    for (const end of ends) {
      const { steps } = recorder()
      steps.observe({ type: "start-step" })
      steps.settle(end)
      steps.settle(end)
    }
    expect(spans.map((span) => [span.status, span.finishReasons])).toEqual([
      ["incomplete", ["aborted"]],
      ["incomplete", ["refused"]],
      ["incomplete", ["stream_ended"]],
    ])
  })

  it("leaves a failed attempt's open call to the provider span that records the failure", () => {
    const { steps } = recorder()
    steps.observe({ type: "start-step" })
    steps.observe({ type: "error", error: new Error("provider body") })
    steps.settle("failed")
    expect(spans).toHaveLength(0)
  })

  it("fails a call whose finish reason is error, and ends a stream-aborted one", () => {
    const { steps } = recorder()
    steps.observe({ type: "start-step" })
    steps.observe({ type: "finish-step", finishReason: "error" })
    steps.observe({ type: "start-step" })
    steps.observe({ type: "abort" })
    steps.settle("stopped")
    expect(spans.map((span) => [span.status, span.errorType])).toEqual([
      ["error", "provider_error"],
      ["incomplete", undefined],
    ])
  })

  it("records nothing that could not sit under its turn", () => {
    for (const over of [{ traceId: undefined }, { parentSpanId: undefined }, { sessionId: "" }]) {
      const { steps } = recorder(over)
      steps.observe({ type: "start-step" })
      steps.observe({ type: "finish-step", finishReason: "stop" })
    }
    expect(spans).toHaveLength(0)
  })

  it("never throws into the turn when the span writer does", () => {
    setAgentTraceWriter(() => {
      throw new Error("writer down")
    })
    const { steps } = recorder()
    steps.observe({ type: "start-step" })
    expect(() => steps.observe({ type: "finish-step", finishReason: "stop" })).not.toThrow()
  })
})

describe("standaloneCallUsage", () => {
  it("keeps the provider's cache-TTL split", () => {
    expect(
      standaloneCallUsage({
        inputTokens: 1_100,
        inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 1_000 },
        outputTokens: 10,
        raw: {
          cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 600 },
        },
      })
    ).toEqual({
      inputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheCreationTokens: 1_000,
      cacheCreation5mTokens: 400,
      cacheCreation1hTokens: 600,
    })
    expect(standaloneCallUsage(undefined)).toBeUndefined()
  })
})
