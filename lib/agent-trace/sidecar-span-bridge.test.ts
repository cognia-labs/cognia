import type { AgentTraceSpan } from "@cognia/agent-trace"
import type { AgentTraceSpanEvent, ClaudeEvent } from "@cognia/agent-config-types"

const listeners: Array<(evt: ClaudeEvent) => void> = []
const unlistenMock = jest.fn()

jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  onClaudeMessage: (fn: (evt: ClaudeEvent) => void) => {
    listeners.push(fn)
    return Promise.resolve(unlistenMock)
  },
}))

import {
  __resetAgentTraceEmitterForTesting,
  setAgentTraceWriter,
} from "@cognia/agent-trace/emitter"
import { accountingSpans } from "@cognia/agent-trace/accounting"
import { isLocalOnlySpan } from "@cognia/agent-trace/span-locality"
import {
  forwardSidecarSpan,
  spanFromSidecarEvent,
  subscribeToSidecarSpans,
} from "./sidecar-span-bridge"

const TRACE_ID = "a".repeat(32)
const ROOT_SPAN_ID = "b".repeat(16)
const TRACEPARENT = `00-${TRACE_ID}-${ROOT_SPAN_ID}-01`

function event(over: Partial<AgentTraceSpanEvent> = {}): AgentTraceSpanEvent {
  return {
    type: "agent_trace_span",
    sessionId: "session-1",
    traceparent: TRACEPARENT,
    spanId: "c".repeat(16),
    name: "gen_ai.invoke_agent",
    operationName: "invoke_agent",
    providerName: "anthropic",
    startTime: 1_700_000_000_000,
    endTime: 1_700_000_002_500,
    durationMs: 2_500,
    attributes: { "gen_ai.request.model": "claude-opus-5" },
    ...over,
  }
}

beforeEach(() => {
  listeners.length = 0
  unlistenMock.mockClear()
  __resetAgentTraceEmitterForTesting()
})

describe("spanFromSidecarEvent", () => {
  it("attaches the sidecar span under the renderer's turn", () => {
    const span = spanFromSidecarEvent(event())
    expect(span).toMatchObject({
      traceId: TRACE_ID,
      // The renderer's root span is the parent — this is what closes the gap in
      // the waterfall rather than creating a second, unrelated trace.
      parentSpanId: ROOT_SPAN_ID,
      spanId: "c".repeat(16),
      operationName: "invoke_agent",
      providerName: "anthropic",
      sessionId: "session-1",
      surface: "chat",
      // The sidecar is the receiving side of the renderer → sidecar hop.
      spanKind: "server",
      status: "ok",
      durationMs: 2_500,
    })
  })

  it("drops a span with no parseable traceparent instead of inventing a trace", () => {
    // A phantom second trace for work that already has one is worse than no span.
    expect(spanFromSidecarEvent(event({ traceparent: undefined }))).toBeNull()
    expect(spanFromSidecarEvent(event({ traceparent: "garbage" }))).toBeNull()
    expect(
      spanFromSidecarEvent(event({ traceparent: `00-${"0".repeat(32)}-${ROOT_SPAN_ID}-01` }))
    ).toBeNull()
  })

  it("drops a span with no id or no start time", () => {
    expect(spanFromSidecarEvent(event({ spanId: "" }))).toBeNull()
    expect(spanFromSidecarEvent(event({ startTime: undefined as unknown as number }))).toBeNull()
  })

  it("carries the error through as a failed span", () => {
    const span = spanFromSidecarEvent(
      event({ errorType: "AbortError", errorMessage: "stream aborted" })
    )
    expect(span).toMatchObject({
      status: "error",
      errorType: "AbortError",
      errorMessage: "stream aborted",
    })
  })

  it("settles a span the sidecar marked unfinished as incomplete, not ok (F03)", () => {
    const span = spanFromSidecarEvent(
      event({
        attributes: {
          "gen_ai.request.model": "claude-opus-5",
          "cognia.span.outcome": "incomplete",
          "cognia.span.outcome_reason": "consumer_closed",
        },
      })
    )
    expect(span).toMatchObject({ status: "incomplete", finishReasons: ["consumer_closed"] })
    // The outcome keys are the wire encoding of the status, not attributes.
    expect(span?.metadata).toEqual({
      origin: "sidecar",
      providerId: "anthropic",
      spanName: "gen_ai.invoke_agent",
      "gen_ai.request.model": "claude-opus-5",
    })
  })

  it("settles a structured failure code as an error", () => {
    expect(spanFromSidecarEvent(event({ errorType: "error_during_execution" }))).toMatchObject({
      status: "error",
      errorType: "error_during_execution",
    })
  })

  it("keeps the sidecar's attributes and marks the origin", () => {
    const span = spanFromSidecarEvent(event())
    expect(span?.metadata).toMatchObject({
      origin: "sidecar",
      spanName: "gen_ai.invoke_agent",
      "gen_ai.request.model": "claude-opus-5",
    })
  })

  it("falls back to invoke_agent for an operation name we do not model", () => {
    expect(spanFromSidecarEvent(event({ operationName: "nonsense" }))?.operationName).toBe(
      "invoke_agent"
    )
    expect(spanFromSidecarEvent(event({ operationName: "embeddings" }))?.operationName).toBe(
      "embeddings"
    )
  })

  it("resolves an arbitrary provider id to a spec-legal value", () => {
    expect(spanFromSidecarEvent(event({ providerName: "deepseek" }))?.providerName).toBe("deepseek")
  })

  it("keeps the raw provider id beside the resolved name", () => {
    expect(spanFromSidecarEvent(event({ providerName: "my-relay" }))?.metadata).toMatchObject({
      providerId: "my-relay",
    })
  })

  it("lifts the requested model of any sidecar span into its typed field", () => {
    expect(spanFromSidecarEvent(event())?.requestModel).toBe("claude-opus-5")
  })
})

// F05: each model call of an AI SDK turn, as the sidecar's step recorder sends
// it (`sidecar/src/runtimes/ai-sdk/step-spans.ts`).
describe("a repatriated model call", () => {
  const call = (
    attributes: Record<string, unknown> = {},
    over: Partial<AgentTraceSpanEvent> = {}
  ) =>
    event({
      name: "gen_ai.chat",
      operationName: "chat",
      providerName: "deepseek",
      attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": "deepseek-chat",
        "gen_ai.response.model": "deepseek-chat-0324",
        "gen_ai.response.finish_reasons": ["tool-calls"],
        "cognia.step.index": 2,
        "cognia.span.usage": {
          inputTokens: 60,
          outputTokens: 30,
          cacheReadTokens: 400,
          cacheCreationTokens: 0,
        },
        "cognia.accounting.scope": "component",
        "cognia.span.local": true,
        ...attributes,
      },
      ...over,
    })

  it("becomes a chat span under the turn with its model, usage and finish reason", () => {
    expect(spanFromSidecarEvent(call())).toMatchObject({
      parentSpanId: ROOT_SPAN_ID,
      operationName: "chat",
      providerName: "deepseek",
      requestModel: "deepseek-chat",
      responseModel: "deepseek-chat-0324",
      finishReasons: ["tool-calls"],
      status: "ok",
      usage: { inputTokens: 60, outputTokens: 30, cacheReadTokens: 400, cacheCreationTokens: 0 },
    })
  })

  it("is a component of the turn and a local-only mirror, with the wire keys stripped", () => {
    const span = spanFromSidecarEvent(call())!
    expect(span.metadata).toEqual({
      origin: "sidecar",
      providerId: "deepseek",
      spanName: "gen_ai.chat",
      "gen_ai.operation.name": "chat",
      "gen_ai.request.model": "deepseek-chat",
      "gen_ai.response.model": "deepseek-chat-0324",
      "gen_ai.response.finish_reasons": ["tool-calls"],
      "cognia.step.index": 2,
      accountingScope: "component",
      localOnly: true,
    })
    expect(isLocalOnlySpan(span)).toBe(true)
  })

  it("is counted once with the turn root that already reports the turn's usage", () => {
    const spans: AgentTraceSpan[] = []
    setAgentTraceWriter((span) => spans.push(span))
    forwardSidecarSpan(call({}, { spanId: "1".repeat(16) }))
    forwardSidecarSpan(
      call(
        {
          "cognia.span.usage": {
            inputTokens: 40,
            outputTokens: 20,
            cacheReadTokens: 500,
            cacheCreationTokens: 0,
          },
        },
        { spanId: "2".repeat(16) }
      )
    )
    const root: AgentTraceSpan = {
      id: ROOT_SPAN_ID,
      spanId: ROOT_SPAN_ID,
      traceId: TRACE_ID,
      startTime: 1_700_000_000_000,
      operationName: "invoke_agent",
      providerName: "deepseek",
      sessionId: "session-1",
      surface: "chat",
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 900, cacheCreationTokens: 0 },
    }
    const sum = (rows: AgentTraceSpan[]) =>
      rows.reduce((total, row) => total + (row.usage?.inputTokens ?? 0), 0)
    expect(sum(accountingSpans([root, ...spans]))).toBe(100)
    // A root that measured nothing leaves its calls counted.
    expect(sum(accountingSpans([{ ...root, usage: undefined }, ...spans]))).toBe(100)
  })

  it("cannot claim any accounting scope but component", () => {
    for (const scope of ["aggregate", "independent", "anything"]) {
      expect(
        spanFromSidecarEvent(call({ "cognia.accounting.scope": scope }))?.metadata?.accountingScope
      ).toBeUndefined()
    }
    expect(isLocalOnlySpan(spanFromSidecarEvent(call({ "cognia.span.local": "yes" }))!)).toBe(false)
  })

  it("drops a usage block that is not one instead of reading it as zero", () => {
    for (const usage of [undefined, null, 7, [], { inputTokens: "60" }]) {
      expect(spanFromSidecarEvent(call({ "cognia.span.usage": usage }))?.usage).toBeUndefined()
    }
    expect(
      spanFromSidecarEvent(
        call({
          "cognia.span.usage": {
            inputTokens: 1,
            outputTokens: 2,
            cacheCreationTokens: 3,
            cacheCreation5mTokens: 1,
            cacheCreation1hTokens: 2,
          },
        })
      )?.usage
    ).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheCreationTokens: 3,
      cacheCreation5mTokens: 1,
      cacheCreation1hTokens: 2,
    })
  })

  it("reports a stopped call as incomplete with the stop as its finish reason", () => {
    const span = spanFromSidecarEvent(
      call({
        "gen_ai.response.finish_reasons": undefined,
        "cognia.span.outcome": "incomplete",
        "cognia.span.outcome_reason": "aborted",
      })
    )
    expect(span).toMatchObject({ status: "incomplete", finishReasons: ["aborted"] })
  })

  it("carries a failed call's code, not a message", () => {
    expect(spanFromSidecarEvent(call({}, { errorType: "AI_APICallError" }))).toMatchObject({
      status: "error",
      errorType: "AI_APICallError",
    })
  })
})

describe("forwardSidecarSpan", () => {
  it("emits the span through the ordinary writer", () => {
    const spans: AgentTraceSpan[] = []
    setAgentTraceWriter((span) => spans.push(span))
    expect(forwardSidecarSpan(event())).toBe(true)
    expect(spans).toHaveLength(1)
    // Timings are the sidecar's own — re-measuring locally would report IPC
    // latency as part of the model call.
    expect(spans[0].durationMs).toBe(2_500)
    expect(spans[0].startTime).toBe(1_700_000_000_000)
  })

  it("reports failure for an event it cannot attach", () => {
    setAgentTraceWriter(() => {})
    expect(forwardSidecarSpan(event({ traceparent: "nope" }))).toBe(false)
  })
})

describe("subscribeToSidecarSpans", () => {
  it("forwards only agent_trace_span events and returns the unlisten handle", async () => {
    const spans: AgentTraceSpan[] = []
    setAgentTraceWriter((span) => spans.push(span))
    const unlisten = await subscribeToSidecarSpans()
    expect(listeners).toHaveLength(1)

    listeners[0]({ type: "mcp_log", sessionId: "s", ts: 0, level: "info", message: "x" })
    expect(spans).toHaveLength(0)

    listeners[0](event())
    expect(spans).toHaveLength(1)

    unlisten()
    expect(unlistenMock).toHaveBeenCalled()
  })
})
