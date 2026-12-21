import type { UIMessage } from "ai"
import type { SDKMessage } from "@cognia/agent-config-types"

import {
  applyLiveFrames,
  isReplaySafeFrame,
  replayBufferedFrames,
  runningTurnTail,
} from "./live-tail"

const stream = (event: Record<string, unknown>) =>
  ({ type: "stream_event", event }) as unknown as SDKMessage
const user: UIMessage = { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }

describe("isReplaySafeFrame", () => {
  it("keeps frames whose reduction is idempotent", () => {
    for (const type of ["assistant", "user", "result", "rate_limit_event"]) {
      expect(isReplaySafeFrame({ type } as unknown as SDKMessage)).toBe(true)
    }
    expect(isReplaySafeFrame(stream({ type: "message_start", message: { id: "m" } }))).toBe(true)
    expect(isReplaySafeFrame(stream({ type: "message_delta" }))).toBe(true)
  })

  it("drops token deltas, block starts and other frames", () => {
    expect(
      isReplaySafeFrame(
        stream({ type: "content_block_delta", delta: { type: "text_delta", text: "x" } })
      )
    ).toBe(false)
    expect(isReplaySafeFrame(stream({ type: "content_block_start" }))).toBe(false)
    expect(isReplaySafeFrame({ type: "system" } as unknown as SDKMessage)).toBe(false)
  })
})

describe("replayBufferedFrames", () => {
  it("does not append the text a snapshot already holds a second time", () => {
    const start = stream({ type: "message_start", message: { id: "m1" } })
    const delta = stream({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Hello" },
    })
    // The main window reduced both frames before it took the snapshot.
    const snapshotTail = applyLiveFrames([user], [start, delta]).messages
    const replayed = replayBufferedFrames(snapshotTail, [start, delta])
    expect(replayed.messages).toEqual(snapshotTail)
  })

  it("replays a whole assistant message over the preview, by id", () => {
    const start = stream({ type: "message_start", message: { id: "m1" } })
    const snapshotTail = applyLiveFrames([user], [start]).messages
    const assistant = {
      type: "assistant",
      message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Hello there" }] },
    } as unknown as SDKMessage
    const replayed = replayBufferedFrames(snapshotTail, [assistant])
    expect(replayed.messages.filter((message) => message.id === "m1")).toHaveLength(1)
    expect(JSON.stringify(replayed.messages)).toContain("Hello there")
  })
})

describe("applyLiveFrames", () => {
  it("applies every frame and reports the turn's end", () => {
    const start = stream({ type: "message_start", message: { id: "m1" } })
    const delta = stream({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Hey" },
    })
    const result = { type: "result", subtype: "success" } as unknown as SDKMessage
    const reduced = applyLiveFrames([user], [start, delta, result])
    expect(reduced.turnComplete).toBe(true)
    expect(JSON.stringify(reduced.messages)).toContain("Hey")
  })
})

describe("runningTurnTail", () => {
  it("takes the last user message and what follows it", () => {
    const messages: UIMessage[] = [
      { id: "u0", role: "user", parts: [] },
      { id: "a0", role: "assistant", parts: [] },
      user,
      { id: "a1", role: "assistant", parts: [] },
    ]
    expect(runningTurnTail(messages).map((message) => message.id)).toEqual(["u1", "a1"])
    expect(runningTurnTail([{ id: "a", role: "assistant", parts: [] }]).map((m) => m.id)).toEqual([
      "a",
    ])
  })
})
