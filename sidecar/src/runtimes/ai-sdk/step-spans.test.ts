// F05: the model calls of an AI SDK turn were invisible in the local waterfall —
// the turn root, its tool spans, and gaps between them.

import assert from "node:assert/strict"
import test from "node:test"

import type { LocalSpan } from "../../platform/telemetry/local-spans.ts"
import {
  SPAN_ACCOUNTING_SCOPE_ATTRIBUTE,
  SPAN_LOCAL_ATTRIBUTE,
  SPAN_OUTCOME_ATTRIBUTE,
  SPAN_OUTCOME_REASON_ATTRIBUTE,
  SPAN_USAGE_ATTRIBUTE,
} from "../../platform/telemetry/local-spans.ts"
import { createStepSpanRecorder, stepSpanUsage } from "./step-spans.ts"

type Emitted = { type: "agent_trace_span" } & LocalSpan

const TRACEPARENT = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`

/** AI SDK v7 `LanguageModelUsage`: `inputTokens` is the WHOLE prompt. */
const v7Usage = (noCache: number, cacheRead: number, output: number) => ({
  inputTokens: noCache + cacheRead,
  inputTokenDetails: { noCacheTokens: noCache, cacheReadTokens: cacheRead, cacheWriteTokens: 0 },
  outputTokens: output,
  outputTokenDetails: { textTokens: output, reasoningTokens: 0 },
  totalTokens: noCache + cacheRead + output,
})

function recorder(over: { model?: () => string; traceparent?: unknown } = {}) {
  const emitted: Emitted[] = []
  let clock = 1_000
  const tick = (ms: number) => {
    clock += ms
  }
  const steps = createStepSpanRecorder({
    emit: (event) => emitted.push(event as unknown as Emitted),
    sessionId: "session-1",
    traceparent: "traceparent" in over ? over.traceparent : TRACEPARENT,
    provider: "deepseek",
    requestModel: over.model ?? (() => "deepseek-chat"),
    now: () => clock,
  })
  return { steps, emitted, tick }
}

const attributes = (span: Emitted | undefined) =>
  (span?.attributes ?? {}) as Record<string, unknown>

test("records each model call of a turn as one chat span under the turn root", () => {
  const { steps, emitted, tick } = recorder()
  steps.observe({ type: "start-step", request: {}, warnings: [] })
  tick(1_200)
  steps.observe({ type: "tool-call", toolCallId: "t1", toolName: "Read", input: { path: "/x" } })
  steps.observe({
    type: "finish-step",
    finishReason: "tool-calls",
    usage: v7Usage(60, 400, 30),
    response: { id: "r1", modelId: "deepseek-chat-0324", timestamp: new Date(0) },
  })
  tick(300) // the tool runs between the calls
  steps.observe({ type: "start-step", request: {}, warnings: [] })
  tick(800)
  steps.observe({
    type: "finish-step",
    finishReason: "stop",
    usage: v7Usage(40, 500, 20),
    response: { modelId: "deepseek-chat-0324" },
  })
  steps.settle({ cancelled: false, error: null })

  assert.equal(emitted.length, 2)
  const [first, second] = emitted
  assert.ok(first && second)
  assert.equal(first.type, "agent_trace_span")
  assert.equal(first.operationName, "chat")
  assert.equal(first.providerName, "deepseek")
  assert.equal(first.sessionId, "session-1")
  // Echoed verbatim: the renderer parents the call under the turn's root span.
  assert.equal(first.traceparent, TRACEPARENT)
  assert.notEqual(first.spanId, second.spanId)
  assert.equal(first.startTime, 1_000)
  assert.equal(first.durationMs, 1_200)
  assert.equal(second.startTime, 2_500)
  assert.equal(second.durationMs, 800)
  assert.equal(first.errorType, undefined)
  assert.deepEqual(attributes(first), {
    "gen_ai.operation.name": "chat",
    "gen_ai.request.model": "deepseek-chat",
    "gen_ai.response.model": "deepseek-chat-0324",
    "gen_ai.response.finish_reasons": ["tool-calls"],
    "cognia.step.index": 1,
    // In the turn's terms: the uncached prompt beside the cache reads.
    [SPAN_USAGE_ATTRIBUTE]: {
      inputTokens: 60,
      outputTokens: 30,
      cacheReadTokens: 400,
      cacheCreationTokens: 0,
    },
    [SPAN_ACCOUNTING_SCOPE_ATTRIBUTE]: "component",
    [SPAN_LOCAL_ATTRIBUTE]: true,
  })
  assert.equal(attributes(second)["cognia.step.index"], 2)
})

test("carries no content: no prompt, output, tool input or provider error text", () => {
  const { steps, emitted } = recorder()
  steps.observe({ type: "start-step", request: { body: "SECRET PROMPT" } })
  steps.observe({ type: "text-delta", id: "t", text: "SECRET OUTPUT" })
  steps.observe({ type: "tool-call", toolCallId: "t1", toolName: "Bash", input: "SECRET ARGS" })
  steps.observe({
    type: "error",
    error: Object.assign(new Error("SECRET PROVIDER BODY echoing the prompt"), {
      name: "AI_APICallError",
      statusCode: 429,
    }),
  })
  steps.settle({ cancelled: false, error: null })
  const span = emitted[0]
  assert.ok(span)
  assert.equal(span.errorType, "AI_APICallError")
  assert.equal(span.errorMessage, undefined)
  assert.equal(attributes(span)["http.response.status_code"], 429)
  assert.doesNotMatch(JSON.stringify(emitted), /SECRET/)
})

test("ends a call the stream left open the way the leg ended", () => {
  const stopped = recorder()
  stopped.steps.observe({ type: "start-step" })
  stopped.steps.settle({ cancelled: true })
  assert.equal(stopped.emitted[0]?.errorType, undefined)
  assert.equal(attributes(stopped.emitted[0])[SPAN_OUTCOME_ATTRIBUTE], "incomplete")
  assert.equal(attributes(stopped.emitted[0])[SPAN_OUTCOME_REASON_ATTRIBUTE], "aborted")

  const thrown = recorder()
  thrown.steps.observe({ type: "start-step" })
  const idle = Object.assign(new Error("provider stream produced no events"), {
    name: "StreamIdleTimeoutError",
  })
  thrown.steps.settle({ cancelled: false, error: idle })
  assert.equal(thrown.emitted[0]?.errorType, "StreamIdleTimeoutError")
  assert.equal(thrown.emitted[0]?.errorMessage, undefined)

  const aborted = recorder()
  aborted.steps.observe({ type: "start-step" })
  aborted.steps.settle({ cancelled: false, error: new DOMException("x", "AbortError") })
  assert.equal(attributes(aborted.emitted[0])[SPAN_OUTCOME_REASON_ATTRIBUTE], "aborted")

  const ended = recorder()
  ended.steps.observe({ type: "start-step" })
  ended.steps.settle({ cancelled: false, error: null })
  assert.equal(attributes(ended.emitted[0])[SPAN_OUTCOME_REASON_ATTRIBUTE], "stream_ended")

  const streamAbort = recorder()
  streamAbort.steps.observe({ type: "start-step" })
  streamAbort.steps.observe({ type: "abort" })
  streamAbort.steps.settle({ cancelled: true })
  assert.equal(streamAbort.emitted.length, 1)
  assert.equal(attributes(streamAbort.emitted[0])[SPAN_OUTCOME_REASON_ATTRIBUTE], "aborted")
})

test("settling is idempotent and the recorder carries on into the next leg", () => {
  const { steps, emitted } = recorder()
  steps.observe({ type: "start-step" })
  steps.observe({ type: "error", error: { name: "AI_APICallError", statusCode: 503 } })
  steps.settle({ cancelled: false, error: null })
  steps.settle({ cancelled: false, error: null })
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0]?.errorType, "AI_APICallError")
  // The retried leg's call is the turn's next one.
  steps.observe({ type: "start-step" })
  steps.observe({ type: "finish-step", finishReason: "stop", usage: v7Usage(5, 0, 1) })
  assert.equal(emitted.length, 2)
  assert.equal(attributes(emitted[1])["cognia.step.index"], 2)
  assert.equal(emitted[1]?.errorType, undefined)
})

test("reads the requested model when each call starts", () => {
  let model = "model-a"
  const { steps, emitted } = recorder({ model: () => model })
  steps.observe({ type: "start-step" })
  model = "model-b"
  steps.observe({ type: "finish-step", finishReason: "stop" })
  steps.observe({ type: "start-step" })
  steps.observe({ type: "finish-step", finishReason: "stop" })
  assert.equal(attributes(emitted[0])["gen_ai.request.model"], "model-a")
  assert.equal(attributes(emitted[1])["gen_ai.request.model"], "model-b")
  // No usage reported, none invented.
  assert.equal(attributes(emitted[0])[SPAN_USAGE_ATTRIBUTE], undefined)
})

test("a finish reason of error fails the call", () => {
  const { steps, emitted } = recorder()
  steps.observe({ type: "start-step" })
  steps.observe({ type: "finish-step", finishReason: "error" })
  assert.equal(emitted[0]?.errorType, "provider_error")
})

test("records nothing without an emitter or a traceparent to attach to", () => {
  const detached = recorder({ traceparent: undefined })
  detached.steps.observe({ type: "start-step" })
  detached.steps.observe({ type: "finish-step", finishReason: "stop" })
  detached.steps.settle({ cancelled: false })
  assert.equal(detached.emitted.length, 0)

  const silent = createStepSpanRecorder({
    emit: undefined,
    sessionId: "s",
    traceparent: TRACEPARENT,
    provider: "openai",
    requestModel: () => "m",
  })
  silent.observe({ type: "start-step" })
  silent.settle({ cancelled: false })
})

test("normalizes the provider's own cache-TTL split into the call's usage", () => {
  assert.deepEqual(
    stepSpanUsage({
      inputTokens: 1_100,
      inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 1_000 },
      outputTokens: 10,
      raw: {
        cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 600 },
      },
    }),
    {
      inputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheCreationTokens: 1_000,
      cacheCreation5mTokens: 400,
      cacheCreation1hTokens: 600,
    }
  )
  assert.equal(stepSpanUsage(undefined), undefined)
})

test("binds only a digest of the actual prepared tools to each local step", () => {
  const { steps, emitted } = recorder()
  for (const type of ["string", "number"]) {
    steps.observeTools!([{ name: "private_tool", inputSchema: { type } }])
    steps.observe({ type: "start-step" })
    steps.observe({ type: "finish-step", finishReason: "stop" })
  }
  assert.match(String(attributes(emitted[0])["cognia.tools.digest"]), /^sha256:[0-9a-f]{64}$/)
  assert.notEqual(
    attributes(emitted[0])["cognia.tools.digest"],
    attributes(emitted[1])["cognia.tools.digest"]
  )
  assert.equal(JSON.stringify(emitted).includes("private_tool"), false)
  assert.equal(recorder({ traceparent: null }).steps.observeTools, undefined)
})
