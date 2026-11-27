// F05 end to end through the dispatcher: each model call of a real AI SDK turn
// leaves the process as its own `agent_trace_span` frame under the turn root.

import { test } from "node:test"
import assert from "node:assert/strict"
import { captureEmit } from "../../../test-support/ai-sdk.ts"
import type { TestFrame } from "../../../test-support/ai-sdk.ts"
import { dispatchAiSdk } from "./index.ts"

const TRACEPARENT = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`

const waitForEvent = (events: TestFrame[], pred: (event: TestFrame) => boolean) =>
  new Promise<void>((resolve) => {
    const tick = () => (events.some(pred) ? resolve() : setTimeout(tick, 5))
    tick()
  })

const stepUsage = (input: number, output: number) => ({
  inputTokens: input,
  inputTokenDetails: { noCacheTokens: input, cacheReadTokens: 0, cacheWriteTokens: 0 },
  outputTokens: output,
})

function legStream(events: unknown[]) {
  return () => ({
    fullStream: (async function* () {
      for (const event of events) yield event
    })(),
    usage: Promise.resolve({ inputTokens: 12, outputTokens: 6 }),
  })
}

const spansOf = (events: TestFrame[]) =>
  events.filter((event) => event.type === "agent_trace_span") as unknown as Array<{
    operationName: string
    traceparent: string
    attributes: Record<string, unknown>
    errorType?: string
  }>

test("a turn's model calls are repatriated as local component chat spans", async () => {
  const { events, emit } = captureEmit()
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-test",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      traceparent: TRACEPARENT,
      traceId: "a".repeat(32),
    },
    emit,
    log: () => {},
    streamText: legStream([
      { type: "start-step", request: {}, warnings: [] },
      { type: "text-delta", id: "1", text: "Hello" },
      {
        type: "finish-step",
        finishReason: "stop",
        usage: stepUsage(12, 6),
        response: { modelId: "gpt-test-2026" },
      },
      { type: "finish", finishReason: "stop", totalUsage: stepUsage(12, 6) },
    ]),
  })
  await waitForEvent(events, (event) => event.type === "session_ended")
  const chats = spansOf(events).filter((span) => span.operationName === "chat")
  assert.equal(chats.length, 1)
  const [call] = chats
  assert.ok(call)
  assert.equal(call.traceparent, TRACEPARENT)
  assert.equal(call.errorType, undefined)
  assert.equal(call.attributes["gen_ai.request.model"], "gpt-test")
  assert.equal(call.attributes["gen_ai.response.model"], "gpt-test-2026")
  assert.deepEqual(call.attributes["cognia.span.usage"], {
    inputTokens: 12,
    outputTokens: 6,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  })
  assert.equal(call.attributes["cognia.accounting.scope"], "component")
  assert.equal(call.attributes["cognia.span.local"], true)
  assert.doesNotMatch(JSON.stringify(chats), /Hello/)
})

test("a call the provider never finished settles with the leg's failure", async () => {
  const { events, emit } = captureEmit()
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-test",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      traceparent: TRACEPARENT,
    },
    emit,
    log: () => {},
    streamText: legStream([
      { type: "start-step", request: {}, warnings: [] },
      { type: "text-delta", id: "1", text: "partial" },
      {
        type: "error",
        error: Object.assign(new Error("upstream said no"), {
          name: "AI_APICallError",
          statusCode: 500,
        }),
      },
    ]),
  })
  await waitForEvent(events, (event) => event.type === "session_ended")
  const [call] = spansOf(events).filter((span) => span.operationName === "chat")
  assert.ok(call)
  assert.equal(call.errorType, "AI_APICallError")
  assert.equal(call.attributes["http.response.status_code"], 500)
  assert.doesNotMatch(JSON.stringify(call), /upstream said no/)
})

test("a turn without a traceparent sends no model-call spans", async () => {
  const { events, emit } = captureEmit()
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: { model: "gpt-test", providerCredentials: { apiKey: "k", protocol: "openai" } },
    emit,
    log: () => {},
    streamText: legStream([
      { type: "start-step", request: {}, warnings: [] },
      { type: "finish-step", finishReason: "stop", usage: stepUsage(1, 1) },
      { type: "finish", finishReason: "stop" },
    ]),
  })
  await waitForEvent(events, (event) => event.type === "session_ended")
  assert.equal(spansOf(events).filter((span) => span.operationName === "chat").length, 0)
})
