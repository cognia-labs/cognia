import { test } from "node:test"
import assert from "node:assert/strict"

import { createClaudeStepSpanRecorder } from "./step-spans.ts"
import {
  SPAN_ACCOUNTING_SCOPE_ATTRIBUTE,
  SPAN_LOCAL_ATTRIBUTE,
  SPAN_OUTCOME_ATTRIBUTE,
  SPAN_OUTCOME_REASON_ATTRIBUTE,
  SPAN_USAGE_ATTRIBUTE,
} from "../../platform/telemetry/local-spans.ts"

const PARENT = "00-11111111111111111111111111111111-2222222222222222-01"

test("collapses multi-block assistant frames by message.id, exports remotely, and tracks setModel", () => {
  let t = 1_000
  let currentModel = "claude-sonnet-4-6"
  const frames: Record<string, unknown>[] = []
  const rec = createClaudeStepSpanRecorder({
    emit: (frame) => frames.push(frame),
    sessionId: "s1",
    traceparent: PARENT,
    provider: "anthropic",
    requestModel: () => currentModel,
    now: () => t,
  })

  // Call 1: streamed message_start + 2 assistant blocks sharing msg_1
  t = 1_010
  rec.observe({
    type: "stream_event",
    event: {
      type: "message_start",
      message: {
        id: "msg_1",
        model: "claude-sonnet-4-6-20260501",
        usage: { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 20 },
      },
    },
  })
  t = 1_210
  rec.observe({
    type: "stream_event",
    event: {
      type: "message_delta",
      delta: { stop_reason: "tool_use" },
      usage: { output_tokens: 35 },
    },
  })
  rec.observe({ type: "stream_event", event: { type: "message_stop" } })
  rec.observe({
    type: "assistant",
    message: {
      id: "msg_1",
      model: "claude-sonnet-4-6-20260501",
      stop_reason: null,
      usage: {
        input_tokens: 100,
        output_tokens: 35,
        cache_read_input_tokens: 40,
        cache_creation_input_tokens: 20,
        cache_creation: { ephemeral_5m_input_tokens: 15, ephemeral_1h_input_tokens: 5 },
      },
      content: [{ type: "thinking", thinking: "SECRET THINKING" }],
    },
  })
  rec.observe({
    type: "assistant",
    message: {
      id: "msg_1",
      model: "claude-sonnet-4-6-20260501",
      stop_reason: "tool_use",
      usage: {
        input_tokens: 100,
        output_tokens: 35,
        cache_read_input_tokens: 40,
        cache_creation_input_tokens: 20,
      },
      content: [{ type: "tool_use", id: "tool_1", name: "Read", input: { path: "/secret" } }],
    },
  })

  // Tool result boundary flushes Call 1 and advances boundary; mid-session setModel switches model.
  t = 1_500
  currentModel = "claude-opus-4-6"
  rec.observe({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "tool_1" }] },
  })

  // Call 2 without stream_event (non-partial mode), multi-block: duration spans to final block.
  t = 1_650
  rec.observe({
    type: "assistant",
    message: {
      id: "msg_2",
      model: "claude-opus-4-6-20260501",
      stop_reason: null,
      usage: { input_tokens: 140, output_tokens: 10 },
      content: [{ type: "thinking", thinking: "SECRET" }],
    },
  })
  t = 1_900
  rec.observe({
    type: "assistant",
    message: {
      id: "msg_2",
      model: "claude-opus-4-6-20260501",
      stop_reason: "end_turn",
      usage: { input_tokens: 140, output_tokens: 22 },
      content: [{ type: "text", text: "SECRET ANSWER" }],
    },
  })
  t = 1_910
  rec.observe({ type: "result", subtype: "success", is_error: false })

  assert.equal(frames.length, 2)
  const [frame0, frame1] = frames
  assert.ok(frame0)
  assert.ok(frame1)
  assert.equal(frame0.operationName, "chat")
  assert.equal(frame0.startTime, 1_010)
  assert.equal(frame0.endTime, 1_210)
  assert.equal(frame0.durationMs, 200)
  const attrs0 = frame0.attributes as Record<string, unknown>
  assert.equal(attrs0["gen_ai.request.model"], "claude-sonnet-4-6")
  assert.equal(attrs0["gen_ai.response.model"], "claude-sonnet-4-6-20260501")
  assert.deepEqual(attrs0["gen_ai.response.finish_reasons"], ["tool_use"])
  assert.equal(attrs0["cognia.step.index"], 1)
  assert.equal(attrs0[SPAN_ACCOUNTING_SCOPE_ATTRIBUTE], "component")
  assert.equal(attrs0[SPAN_LOCAL_ATTRIBUTE], undefined)
  assert.deepEqual(attrs0[SPAN_USAGE_ATTRIBUTE], {
    inputTokens: 100,
    outputTokens: 35,
    cacheReadTokens: 40,
    cacheCreationTokens: 20,
    cacheCreation5mTokens: 15,
    cacheCreation1hTokens: 5,
  })

  // Call 2 tracks updated setModel and full multi-block duration (1500 -> 1900, not truncated at 1650).
  const attrs1 = frame1.attributes as Record<string, unknown>
  assert.equal(attrs1["gen_ai.request.model"], "claude-opus-4-6")
  assert.equal(frame1.startTime, 1_500)
  assert.equal(frame1.endTime, 1_900)
  assert.equal(frame1.durationMs, 400)
  assert.equal(attrs1["cognia.step.index"], 2)

  const serialized = JSON.stringify(frames)
  assert.equal(serialized.includes("SECRET"), false)
  assert.equal(serialized.includes("/secret"), false)
})

test("does not mark mid-stream aborted multi-block call as ok, and honors assistant.error", () => {
  let t = 2_000
  const frames: Record<string, unknown>[] = []
  const rec = createClaudeStepSpanRecorder({
    emit: (frame) => frames.push(frame),
    sessionId: "s1",
    traceparent: PARENT,
    now: () => t,
  })

  // Block 1 arrives while streaming (`stop_reason: null`), then stream is aborted before message_stop.
  t = 2_100
  rec.observe({
    type: "assistant",
    message: { id: "msg_mid", model: "claude-sonnet-4-6", stop_reason: null },
  })
  t = 2_250
  rec.observe({
    type: "result",
    subtype: "success",
    is_error: false,
    terminal_reason: "aborted_streaming",
  })

  // Second call reports SDKAssistantMessage.error
  t = 2_400
  rec.observe({
    type: "assistant",
    error: "rate_limit",
    message: {
      id: "msg_rl",
      model: "claude-sonnet-4-6",
      stop_reason: null,
      usage: { service_tier: "standard" },
    },
  })
  t = 2_410
  rec.observe({ type: "result", subtype: "success", is_error: false })

  assert.equal(frames.length, 2)
  const [f0, f1] = frames
  assert.ok(f0 && f1)
  const attrs0 = f0.attributes as Record<string, unknown>
  assert.equal(attrs0[SPAN_OUTCOME_ATTRIBUTE], "incomplete")
  assert.equal(attrs0[SPAN_OUTCOME_REASON_ATTRIBUTE], "aborted_streaming")

  assert.equal(f1.errorType, "rate_limit")
  // Metadata-only usage object without token counts must not become all-zero SpanUsage.
  assert.equal((f1.attributes as Record<string, unknown>)[SPAN_USAGE_ATTRIBUTE], undefined)
})

test("records pre-stream HTTP errors, system:api_retry, and does not retroactively fail a completed call", () => {
  let t = 3_000
  const frames: Record<string, unknown>[] = []
  const rec = createClaudeStepSpanRecorder({
    emit: (frame) => frames.push(frame),
    sessionId: "s1",
    traceparent: PARENT,
    now: () => t,
  })

  // Pre-stream 404 directly on result with no prior message_start or assistant frame.
  t = 3_120
  rec.observe({
    type: "result",
    subtype: "success",
    is_error: true,
    terminal_reason: "api_error",
    api_error_status: 404,
  })

  // Retry event before call succeeds
  t = 3_300
  rec.observe({ type: "system", subtype: "api_retry", error: "overloaded", error_status: 529 })

  // Model call finishes cleanly, then subsequent tool execution fails the turn.
  t = 3_500
  rec.observe({
    type: "assistant",
    message: { id: "msg_ok", model: "claude-sonnet-4-6", stop_reason: "tool_use" },
  })
  t = 3_600
  rec.observe({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    terminal_reason: "tool_failed",
  })

  assert.equal(frames.length, 3)
  const [f0, f1, f2] = frames
  assert.ok(f0 && f1 && f2)
  assert.equal(f0.errorType, "api_error")
  assert.equal((f0.attributes as Record<string, unknown>)["http.response.status_code"], 404)
  assert.equal(f1.errorType, "overloaded")
  assert.equal((f1.attributes as Record<string, unknown>)["http.response.status_code"], 529)
  // Already-completed model call stays ok even though later tool failed.
  assert.equal(f2.errorType, undefined)
  assert.equal((f2.attributes as Record<string, unknown>)[SPAN_OUTCOME_ATTRIBUTE], undefined)
})

test("sanitizes unsafe error names / model paths and keeps id-less assistant calls separate", () => {
  let t = 4_000
  const frames: Record<string, unknown>[] = []
  const rec = createClaudeStepSpanRecorder({
    emit: (frame) => frames.push(frame),
    sessionId: "s1",
    traceparent: PARENT,
    now: () => t,
  })
  rec.observe({
    type: "assistant",
    message: { model: "/Users/alice/private.gguf", stop_reason: "end_turn" },
  })
  t = 4_100
  rec.observe({
    type: "assistant",
    message: { model: "claude-sonnet-4-6", stop_reason: "end_turn" },
  })
  t = 4_200
  rec.settle({
    cancelled: false,
    error: Object.assign(new Error("boom"), { name: "prose with spaces and secret" }),
  })
  assert.equal(frames.length, 2)
  const [f0, f1] = frames
  assert.ok(f0 && f1)
  assert.equal((f0.attributes as Record<string, unknown>)["gen_ai.response.model"], undefined)
  assert.equal(
    (f1.attributes as Record<string, unknown>)["gen_ai.response.model"],
    "claude-sonnet-4-6"
  )
})
