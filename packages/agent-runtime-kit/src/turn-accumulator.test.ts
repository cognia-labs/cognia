import type { ExternalAgentEvent } from "@cognia/agent-contracts/external-agent"
import {
  createTurnAccumulator,
  createTurnUsageTracker,
  foldUsageUpdate,
  mergeTurnUsage,
  provesPromptAccepted,
  TURN_INCOMPLETE_ERROR_CODE,
} from "./turn-accumulator"

type Bare<T> = T extends ExternalAgentEvent ? Omit<T, "timestamp"> : never

function turnOf(...events: Bare<ExternalAgentEvent>[]) {
  const turn = createTurnAccumulator()
  for (const event of events) {
    turn.observe({ ...event, timestamp: new Date(0) } as ExternalAgentEvent)
  }
  return turn
}

const says = (text: string) =>
  ({ type: "message_delta", delta: { type: "text", text } }) as Bare<ExternalAgentEvent>
const fails = (recoverable?: boolean): Bare<ExternalAgentEvent> => ({
  type: "error",
  error: "provider refused",
  code: "refused",
  ...(recoverable === undefined ? {} : { recoverable }),
})
const settles: Bare<ExternalAgentEvent> = { type: "done", success: true }

describe("how a turn ended", () => {
  it.each([
    ["a success frame", [says("hi"), settles], "completed"],
    ["a success frame without text", [settles], "completed"],
    [
      "a completed session",
      [says("hi"), { type: "session_end", reason: "completed" }],
      "completed",
    ],
    ["a failure frame", [says("hi"), { type: "done", success: false }], "failed"],
    [
      "a cancelled turn",
      [says("hi"), { type: "done", success: false, stopReason: "cancelled" }],
      "cancelled",
    ],
    [
      "a cancelled session",
      [says("hi"), { type: "session_end", reason: "cancelled" }],
      "cancelled",
    ],
    ["a session timeout", [says("hi"), { type: "session_end", reason: "timeout" }], "timed_out"],
    ["a session error", [says("hi"), { type: "session_end", reason: "error" }], "failed"],
    ["a session end with no reason", [says("hi"), { type: "session_end" }], "failed"],
    ["no terminal frame", [says("hi")], "incomplete"],
    ["no frame at all", [], "incomplete"],
    [
      "a task waiting for input",
      [{ type: "done", success: true, taskPause: { reason: "input-required", taskId: "t" } }],
      "paused",
    ],
  ] as Array<[string, Bare<ExternalAgentEvent>[], string]>)("%s", (_name, events, status) => {
    const outcome = turnOf(...events).outcome()
    expect(outcome.status).toBe(status)
    expect(outcome.success).toBe(status === "completed" || status === "paused")
  })

  it("names a stream that stopped as incomplete and keeps an error it reported", () => {
    expect(turnOf(says("half")).outcome().errorCode).toBe(TURN_INCOMPLETE_ERROR_CODE)
    expect(turnOf(says("half"), fails()).outcome()).toMatchObject({
      status: "failed",
      error: "provider refused",
      errorCode: "refused",
    })
  })

  it("does not let the session closing change a settled turn", () => {
    expect(
      turnOf(says("hi"), settles, { type: "session_end", reason: "cancelled" }).outcome().status
    ).toBe("completed")
  })

  it("keeps an error the agent never got past, whatever it said before", () => {
    const turn = turnOf(says("partial"), fails(), settles)
    expect(turn.outcome()).toMatchObject({ status: "failed", error: "provider refused" })
    expect(turn.text).toBe("partial")
  })

  it("believes the success frame once the agent went on after its error", () => {
    expect(turnOf(fails(), says("answer"), settles).outcome()).toEqual({
      status: "completed",
      success: true,
    })
    expect(
      turnOf(
        fails(),
        { type: "tool_use_start", toolUseId: "t", toolName: "write" },
        settles
      ).outcome().status
    ).toBe("completed")
    // A late frame of a call that began before the error is not progress.
    expect(
      turnOf(
        { type: "tool_use_start", toolUseId: "t", toolName: "write" },
        fails(),
        { type: "tool_use_start", toolUseId: "t", toolName: "write" },
        settles
      ).outcome().status
    ).toBe("failed")
  })

  it("lets an answered turn survive an error the agent calls recoverable", () => {
    expect(turnOf(says("answer"), fails(true), settles).outcome().status).toBe("completed")
    expect(turnOf(fails(true), settles).outcome().status).toBe("failed")
  })
})

describe("what the agent said", () => {
  it("leaves out the user's own words and the reasoning", () => {
    const block = (text: string) => ({ type: "text" as const, text })
    const turn = turnOf(
      { type: "message_delta", role: "user", delta: { type: "text", text: "question " } },
      { type: "content_block_delta", role: "user", block: block("echo ") },
      { type: "content_block_delta", channel: "thought", block: block("hmm ") },
      { type: "message_delta", delta: { type: "thinking", text: "so " } },
      { type: "thinking", thinking: "then " },
      { type: "content_block_delta", role: "assistant", block: block("an") },
      says("swer"),
      settles
    )
    expect(turn.text).toBe("answer")
    expect(turn.thinking).toBe("hmm so then ")
  })

  it("keeps the latest snapshot of an artifact after the media of the reply", () => {
    const image = { type: "image" as const, data: "AA==", mimeType: "image/png" }
    const turn = turnOf(
      {
        type: "artifact_update",
        artifactId: "a",
        blocks: [{ type: "text", text: "v1" }],
        complete: false,
      },
      { type: "content_block_start", block: image },
      {
        type: "artifact_update",
        artifactId: "a",
        blocks: [{ type: "text", text: "v2" }],
        complete: true,
      }
    )
    expect(turn.mediaBlocks()).toEqual([image, { type: "text", text: "v2" }])
  })
})

describe("the tools a turn ran", () => {
  it("counts one call once, however often its start is announced", () => {
    const start = (rawInput?: Record<string, unknown>): Bare<ExternalAgentEvent> => ({
      type: "tool_use_start",
      toolUseId: "call",
      toolName: "write",
      ...(rawInput ? { rawInput } : {}),
    })
    const turn = turnOf(
      start(),
      start({ path: "a.txt" }),
      { type: "tool_result", toolUseId: "call", result: "ok" },
      settles
    )
    expect(turn.toolCalls()).toEqual([
      { id: "call", name: "write", input: { path: "a.txt" }, status: "completed", result: "ok" },
    ])
  })
})

describe("createTurnUsageTracker", () => {
  const at = new Date()
  it("says when the turn's figure changed and lets `done` settle it", () => {
    const usage = createTurnUsageTracker()
    expect(
      usage.observe({
        type: "message_delta",
        sessionId: "s",
        timestamp: at,
        delta: { type: "text", text: "x" },
      } as ExternalAgentEvent)
    ).toBe(false)
    expect(usage.current()).toBeUndefined()
    expect(
      usage.observe({
        type: "message_end",
        sessionId: "s",
        timestamp: at,
        messageId: "m",
        tokenUsage: { promptTokens: 4, completionTokens: 1, totalTokens: 5 },
      })
    ).toBe(true)
    expect(usage.current()?.totalTokens).toBe(5)
    expect(usage.observe({ type: "done", sessionId: "s", timestamp: at, success: true })).toBe(
      false
    )
    expect(
      usage.observe({
        type: "done",
        sessionId: "s",
        timestamp: at,
        success: true,
        tokenUsage: { promptTokens: 9, completionTokens: 2, totalTokens: 11 },
      })
    ).toBe(true)
    expect(usage.current()).toMatchObject({ promptTokens: 9, completionTokens: 2, totalTokens: 11 })
  })
})

describe("foldUsageUpdate", () => {
  it("records occupancy without inventing a prompt/completion split", () => {
    const folded = foldUsageUpdate(undefined, { used: 30, size: 1000 })
    expect(folded).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 30,
      contextTokens: 30,
      modelContextWindow: 1000,
    })
  })

  it("never overwrites a real breakdown with an occupancy figure", () => {
    // `used` is context occupancy, not the turn's tokens. Letting it win would
    // silently halve a caller's accounting on any agent that sends both.
    const folded = foldUsageUpdate(
      { promptTokens: 900, completionTokens: 100, totalTokens: 1000 },
      { used: 30, size: 1000 }
    )
    expect(folded.totalTokens).toBe(1000)
    expect(folded.contextTokens).toBe(30)
  })

  it("omits a zero window rather than claiming the model has none", () => {
    expect(foldUsageUpdate(undefined, { used: 5, size: 0 })).not.toHaveProperty(
      "modelContextWindow"
    )
  })

  it("ignores a null cost", () => {
    expect(foldUsageUpdate(undefined, { used: 5, size: 10, cost: null })).not.toHaveProperty(
      "providerCost"
    )
  })

  it("folds a carried token breakdown over the occupancy figure", () => {
    // Devin's usage_update carries a turn-relative `tokenUsage` alongside the
    // context occupancy. The breakdown wins the split fields; `used` stays the
    // context reading.
    const folded = foldUsageUpdate(undefined, {
      used: 30,
      size: 1000,
      tokenUsage: {
        promptTokens: 90,
        completionTokens: 10,
        totalTokens: 100,
        reasoningTokens: 4,
        cacheReadTokens: 6,
      },
    })
    expect(folded).toEqual({
      promptTokens: 90,
      completionTokens: 10,
      totalTokens: 100,
      reasoningTokens: 4,
      cacheReadTokens: 6,
      contextTokens: 30,
      modelContextWindow: 1000,
    })
  })

  it("replaces, not sums, a token breakdown on a later usage_update", () => {
    // Each observation is cumulative-within-the-turn: the latest figure is the
    // whole spend so far, not another increment.
    const first = foldUsageUpdate(undefined, {
      used: 10,
      size: 1000,
      tokenUsage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
    })
    const second = foldUsageUpdate(first, {
      used: 12,
      size: 1000,
      tokenUsage: { promptTokens: 6, completionTokens: 4, totalTokens: 10 },
    })
    expect(second).toMatchObject({
      promptTokens: 6,
      completionTokens: 4,
      totalTokens: 10,
      contextTokens: 12,
    })
  })

  it("keeps a prior breakdown when a later update carries none", () => {
    const first = foldUsageUpdate(undefined, {
      used: 10,
      size: 1000,
      tokenUsage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
    })
    const second = foldUsageUpdate(first, { used: 12, size: 1000 })
    expect(second).toMatchObject({ promptTokens: 5, completionTokens: 2, totalTokens: 7 })
  })

  it("folds a live per-turn provider cost over the cumulative standard field", () => {
    const folded = foldUsageUpdate(undefined, {
      used: 10,
      size: 1000,
      tokenUsage: {
        promptTokens: 5,
        completionTokens: 2,
        totalTokens: 7,
        providerCost: { amount: 1.6, currency: "ACU" },
      },
    })
    expect(folded).toMatchObject({ providerCost: { amount: 1.6, currency: "ACU" } })

    // `event.cost` is cumulative across the session; the per-turn delta the
    // vendor tokenUsage carries is what turn accounting needs.
    const withStandard = foldUsageUpdate(undefined, {
      used: 10,
      size: 1000,
      cost: { amount: 9.9, currency: "ACU" },
      tokenUsage: {
        promptTokens: 5,
        completionTokens: 2,
        totalTokens: 7,
        providerCost: { amount: 1.6, currency: "ACU" },
      },
    })
    expect(withStandard).toMatchObject({ providerCost: { amount: 1.6, currency: "ACU" } })
  })

  it("keeps session_context occupancy and cumulative cost out of turn tokens and spend", () => {
    const folded = foldUsageUpdate(undefined, {
      used: 5000,
      size: 128000,
      cost: { amount: 0.42, currency: "USD" },
      usageScope: "session_context",
    })
    expect(folded).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      contextTokens: 5000,
      modelContextWindow: 128000,
    })
    expect(folded.providerCost).toBeUndefined()

    const tracker = createTurnUsageTracker()
    const changed = tracker.observe({
      type: "usage_update",
      sessionId: "s1",
      timestamp: new Date(),
      used: 5000,
      size: 128000,
      cost: { amount: 0.42, currency: "USD" },
      usageScope: "session_context",
    })
    expect(changed).toBe(false)
    // With only occupancy + cumulative cost and no turn usage, turn spend stays unknown.
    expect(tracker.current()).toBeUndefined()

    // Once real turn usage arrives on done, occupancy attaches without leaking cumulative cost.
    tracker.observe({
      type: "done",
      sessionId: "s1",
      timestamp: new Date(),
      success: true,
      tokenUsage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
    })
    expect(tracker.current()).toEqual({
      promptTokens: 10,
      completionTokens: 2,
      totalTokens: 12,
      contextTokens: 5000,
      modelContextWindow: 128000,
    })
  })
})

describe("mergeTurnUsage", () => {
  const final = { promptTokens: 7, completionTokens: 3, totalTokens: 10 }

  it("returns whichever one exists", () => {
    expect(mergeTurnUsage(final, undefined)).toBe(final)
    expect(mergeTurnUsage(undefined, final)).toBe(final)
    expect(mergeTurnUsage(undefined, undefined)).toBeUndefined()
  })

  it("does not let a streamed partial dilute a final breakdown", () => {
    const merged = mergeTurnUsage(final, {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 30,
      contextTokens: 30,
    })
    expect(merged).toMatchObject({ promptTokens: 7, completionTokens: 3, totalTokens: 10 })
  })

  it("carries forward only what the final figure structurally cannot hold", () => {
    const merged = mergeTurnUsage(final, {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      contextTokens: 30,
      modelContextWindow: 900,
      providerCost: { amount: 1.5 },
    })
    expect(merged).toMatchObject({
      totalTokens: 10,
      contextTokens: 30,
      modelContextWindow: 900,
      providerCost: { amount: 1.5 },
    })
  })
})

describe("provesPromptAccepted", () => {
  const event = (fields: Record<string, unknown>) =>
    ({ timestamp: new Date(), ...fields }) as unknown as ExternalAgentEvent

  it.each([
    { type: "session_start" },
    { type: "commands_update" },
    { type: "mode_update" },
    { type: "error", error: "connection refused" },
    { type: "done", success: false },
    { type: "session_end", reason: "error" },
    { type: "usage_update", used: 10, size: 100, usageScope: "session_context" },
  ])("$type alone says nothing about the prompt", (fields) => {
    expect(provesPromptAccepted(event(fields))).toBe(false)
  })

  it.each([
    { type: "message_delta", delta: { type: "text", text: "a" } },
    { type: "content_block_delta", block: { type: "text", text: "a" } },
    { type: "tool_call_update", toolCallId: "t" },
    { type: "artifact_update", artifactId: "a", blocks: [] },
    { type: "usage_update", used: 10, size: 100 },
    { type: "permission_request", request: {} },
    { type: "done", success: true, stopReason: "end_turn" },
    { type: "done", success: false, tokenUsage: { totalTokens: 3 } },
    { type: "done", success: false, nativeTurnId: "turn-1" },
    { type: "a_kind_added_later" },
  ])("$type shows that the agent took it", (fields) => {
    expect(provesPromptAccepted(event(fields))).toBe(true)
  })
})
