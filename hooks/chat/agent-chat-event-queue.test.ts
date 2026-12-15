/** @jest-environment jsdom */
import type { ClaudeEvent } from "@cognia/agent-config-types"

import { enqueueAgentChatEvent, type AgentChatEventQueueContext } from "./agent-chat-event-queue"

const order: string[] = []
const handleEvent = jest.fn(async (evt: { type: string; sessionId?: string; tag?: string }) => {
  order.push(`start:${evt.tag}`)
  await Promise.resolve()
  order.push(`end:${evt.tag}`)
})
jest.mock("./agent-chat-events", () => ({
  handleEvent: (evt: { type: string; tag?: string }) => handleEvent(evt),
}))
let captured = false
jest.mock("@/lib/ai/agent/execution/hitl/approval-registry", () => ({
  hasCaptureResponder: () => captured,
}))

function context(): AgentChatEventQueueContext {
  return {
    activeRef: { current: null },
    messagesMirrorRef: { current: new Map() },
    allowListRef: { current: [] },
    asideContextDispatchRef: { current: new Map() },
    pendingBranchTagRef: { current: new Map() },
    pendingBranchOwnerRef: { current: new Map() },
    sendRef: { current: null },
    continueFromLeaseRef: { current: null },
    eventQueuesRef: { current: new Map() },
    getExecutionHandle: () => undefined,
    registry: {} as never,
    transcriptFenceRef: { current: null },
    silenceWatchdogRef: { current: { notice: jest.fn() } as never },
  }
}

const event = (tag: string, sessionId?: string) =>
  ({ type: "assistant", sessionId, tag }) as unknown as ClaudeEvent

const delta = (text: string, overrides: Record<string, unknown> = {}) =>
  ({
    type: "event",
    sessionId: "s1",
    turnId: "turn",
    event: {
      type: "stream_event",
      session_id: "sdk",
      uuid: text,
      parent_tool_use_id: null,
      event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text } },
    },
    ...overrides,
  }) as ClaudeEvent

it("drains the first delta and a waiting burst separately, keeping tool and owner boundaries", async () => {
  const ctx = context()
  const inputs = [
    ...Array.from({ length: 100 }, (_, i) => delta(String(i))),
    event("tool", "s1"),
    delta("A"),
    delta("B", { turnId: "next" }),
    delta("C", { turnId: "next", attemptId: "retry" }),
    delta("D", { turnId: "next", attemptId: "retry", transcriptInvalidationId: "new" }),
    delta("E", { sessionId: "s2" }),
  ]
  await Promise.all(inputs.map((frame) => enqueueAgentChatEvent(ctx, frame)))
  const handled = handleEvent.mock.calls.map(([frame]) => frame)
  expect(handled.filter((frame) => frame.sessionId === "s1")).toEqual([
    inputs[0],
    inputs[1],
    ...inputs.slice(100, -1),
  ])
  expect(handled.filter((frame) => frame.sessionId === "s2")).toEqual([inputs.at(-1)])
  expect(ctx.silenceWatchdogRef.current?.notice).toHaveBeenCalledTimes(inputs.length)
  expect(ctx.eventQueuesRef.current.size).toBe(0)
})

beforeEach(() => {
  order.length = 0
  captured = false
  jest.clearAllMocks()
})

it("keeps reasoning separate from text and never joins across block or SDK changes", async () => {
  const ctx = context()
  const reasoning = (thinking: string, index: number, sdk = "first") =>
    delta(thinking, {
      event: {
        type: "stream_event",
        uuid: thinking,
        session_id: sdk,
        parent_tool_use_id: null,
        event: { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking } },
      },
    })
  const frames = [
    delta("a"),
    delta("b"),
    reasoning("c", 1),
    reasoning("d", 1),
    reasoning("e", 2),
    reasoning("f", 2),
    reasoning("g", 2, "other"),
  ]
  await Promise.all(frames.map((frame) => enqueueAgentChatEvent(ctx, frame)))
  expect(handleEvent.mock.calls.map(([frame]) => frame)).toEqual(frames)
})

it("runs one session's events in order and drops the queue once drained", async () => {
  const ctx = context()
  void enqueueAgentChatEvent(ctx, event("a", "s1"))
  const last = enqueueAgentChatEvent(ctx, event("b", "s1"))
  expect(ctx.eventQueuesRef.current.has("s1")).toBe(true)

  await last
  await Promise.resolve()
  expect(order).toEqual(["start:a", "end:a", "start:b", "end:b"])
  expect(ctx.eventQueuesRef.current.has("s1")).toBe(false)
  expect(ctx.silenceWatchdogRef.current?.notice).toHaveBeenCalledWith("s1")
})

it("keeps the chain going after a failing handler", async () => {
  const ctx = context()
  handleEvent.mockRejectedValueOnce(new Error("boom"))
  const error = jest.spyOn(console, "error").mockImplementation(() => undefined)
  void enqueueAgentChatEvent(ctx, event("bad", "s1"))
  await enqueueAgentChatEvent(ctx, event("good", "s1"))
  expect(order).toContain("end:good")
  error.mockRestore()
})

it("leaves events a capture responder owns to it", async () => {
  captured = true
  const ctx = context()
  await enqueueAgentChatEvent(ctx, event("x", "s1"))
  expect(handleEvent).not.toHaveBeenCalled()
})

it("acknowledges the SDK session id to a pending aside dispatch", async () => {
  const ctx = context()
  const acknowledgeSdk = jest.fn(async () => undefined)
  ctx.asideContextDispatchRef.current.set("s1", { acknowledgeSdk } as never)
  await enqueueAgentChatEvent(ctx, {
    type: "sdk_session_id",
    sessionId: "s1",
    sdkSessionId: "sdk-1",
    turnId: "t1",
  } as unknown as ClaudeEvent)
  expect(acknowledgeSdk).toHaveBeenCalledWith("sdk-1", "t1")
})

it("queues session-less frames on one shared chain without feeding the watchdog", async () => {
  const ctx = context()
  await enqueueAgentChatEvent(ctx, event("ready"))
  expect(handleEvent).toHaveBeenCalled()
  expect(ctx.silenceWatchdogRef.current?.notice).not.toHaveBeenCalled()
})
