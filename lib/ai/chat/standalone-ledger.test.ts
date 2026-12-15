import { handleRouterFusionSidecarFrame } from "@/lib/router-fusion/gate/chat-events"
import { createStandaloneLedger } from "./standalone-ledger"

jest.mock("@/lib/router-fusion/gate/chat-events", () => ({
  handleRouterFusionSidecarFrame: jest.fn(),
}))

const frame = jest.mocked(handleRouterFusionSidecarFrame)
const stamp = { runId: "run", deploymentId: "p::m", transportAttempts: 2 }
beforeEach(() => {
  frame.mockReset().mockImplementation(async (event, io) => {
    if (event.type === "call_reserve_request") {
      await io!.decide!(event.sessionId, event.requestId, { decision: "granted", attemptId: "a" })
    }
  })
})

it("books a step with inclusive usage only once, even if the reader then fails", async () => {
  const gate = createStandaloneLedger("s", stamp)
  await gate.reserve(0, 120, 80, new AbortController().signal)
  await gate.onStepEnd({
    response: { id: "response" },
    finishReason: "stop",
    usage: {
      inputTokens: 120,
      outputTokens: 20,
      totalTokens: 140,
      inputTokenDetails: { cacheReadTokens: 20, cacheWriteTokens: 10, noCacheTokens: 90 },
      outputTokenDetails: { reasoningTokens: 7, textTokens: 13 },
    },
  })
  await gate.fail(false)
  expect(frame.mock.calls.map(([f]) => f)).toMatchObject([
    {
      type: "call_reserve_request",
      logicalStepId: "leg:1",
      estimatedInputTokens: 120,
      maxOutputTokens: 80,
    },
    {
      type: "call_attempt_result",
      attemptId: "a",
      logicalStepId: "leg:1",
      status: "succeeded",
      providerRequestId: "response",
      usage: {
        inputTokens: 120,
        outputTokens: 20,
        cacheReadTokens: 20,
        cacheWriteTokens: 10,
        reasoningTokens: 7,
      },
      semantics: {
        inputIncludesCacheRead: true,
        inputIncludesCacheWrite: true,
        outputIncludesReasoning: true,
      },
    },
  ])
})

it("keeps a hold on an interrupted or unreported call", async () => {
  const gate = createStandaloneLedger("s", stamp)
  await gate.reserve(0, 120, 80, new AbortController().signal)
  await gate.fail(true)
  expect(frame.mock.calls.at(-1)?.[0]).toMatchObject({
    type: "call_attempt_result",
    status: "unknown",
    errorClass: "cancelled",
  })
})

it("releases a grant received after cancellation without dispatch", async () => {
  const gate = createStandaloneLedger("s", stamp)
  const controller = new AbortController()
  const reserved = gate.reserve(0, 120, 80, controller.signal)
  controller.abort()
  await expect(reserved).rejects.toMatchObject({ name: "AbortError" })
  expect(frame.mock.calls.at(-1)?.[0]).toMatchObject({
    type: "call_attempt_result",
    status: "failed",
    errorClass: "not_sent",
  })
})

it("stops asking after an explicit infrastructure bypass", async () => {
  frame.mockImplementationOnce(async (event, io) => {
    if (event.type === "call_reserve_request")
      await io!.decide!(event.sessionId, event.requestId, { decision: "bypass", code: "internal" })
  })
  const gate = createStandaloneLedger("s", stamp)
  await gate.reserve(0, 120, 80, new AbortController().signal)
  await gate.reserve(1, 120, 80, new AbortController().signal)
  await gate.fail(false)
  expect(frame).toHaveBeenCalledTimes(1)
})

it("preserves an unknown bill when the SDK omits usage", async () => {
  const gate = createStandaloneLedger("s", stamp)
  await gate.reserve(0, 100, 80, new AbortController().signal)
  await gate.onStepEnd({
    response: { id: "response" },
    finishReason: "stop",
    usage: {
      inputTokens: undefined,
      outputTokens: undefined,
      totalTokens: undefined,
      inputTokenDetails: {
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
        noCacheTokens: undefined,
      },
      outputTokenDetails: { reasoningTokens: undefined, textTokens: undefined },
    },
  })
  expect(frame.mock.calls.at(-1)?.[0]).toMatchObject({ status: "unknown", reason: "no_usage" })
})

it("releases a reservation rejected by the final audience check exactly once", async () => {
  const gate = createStandaloneLedger("s", stamp)
  await gate.reserve(0, 100, 80, new AbortController().signal)
  await gate.notSent()
  await gate.fail(false)
  expect(frame).toHaveBeenCalledTimes(2)
  expect(frame.mock.calls[1][0]).toMatchObject({
    attemptId: "a",
    status: "failed",
    errorClass: "not_sent",
  })
})
