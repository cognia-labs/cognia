/**
 * @jest-environment node
 */
import { mapPiEvent, type PiEvent } from "@cognia/agent-pi/rpc-events"
import { externalAgentEventToCanonicalFallback } from "../../runtime/external/external-event-mapper"
import type { CaptureStreamEvent } from "@/lib/ai/agent/execution/capture-types"

import {
  CANONICAL_TUI_CLASSIFICATION,
  captureEventToActions,
  canonicalEnvelopeToActions,
  classifyCanonicalEvent,
  hostStateSnapshotToActions,
  createAttachedProjection,
  toolCallKey,
} from "./event-mapper"
import {
  createEmptyHostStateSession,
  hostStateDigest,
  reduceHostStateMutation,
  type HostStateMutation,
} from "@cognia/agent-config-types/host-state"
import {
  CANONICAL_AGENT_EVENT_KINDS,
  type AgentEventEnvelope,
  type CanonicalAgentEvent,
} from "@cognia/agent-config-types/agent-execution"

describe("toolCallKey", () => {
  it("combines tool name and serialized input", () => {
    expect(toolCallKey("bash", { command: "ls" })).toBe('bash:{"command":"ls"}')
  })

  it("tolerates non-serializable input", () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(toolCallKey("x", circular)).toBe("x:")
  })
})

describe("captureEventToActions", () => {
  it("maps text-delta", () => {
    expect(captureEventToActions({ type: "text-delta", delta: "hi" })).toEqual([
      { type: "INFLIGHT_TEXT", delta: "hi" },
    ])
  })

  it("drops empty text-delta", () => {
    expect(captureEventToActions({ type: "text-delta", delta: "" })).toEqual([])
  })

  it("maps thinking-delta", () => {
    expect(captureEventToActions({ type: "thinking-delta", delta: "hmm" })).toEqual([
      { type: "INFLIGHT_THINKING", delta: "hmm" },
    ])
  })

  it("drops empty thinking-delta", () => {
    expect(captureEventToActions({ type: "thinking-delta", delta: "" })).toEqual([])
  })

  it("maps tool-call with a correlation key", () => {
    const actions = captureEventToActions({
      type: "tool-call",
      toolName: "bash",
      input: { command: "ls" },
    })
    expect(actions).toEqual([
      {
        type: "TOOL_CALL",
        callKey: 'bash:{"command":"ls"}',
        toolName: "bash",
        input: { command: "ls" },
      },
    ])
  })

  it("prefers the tool_use id as the correlation key when present", () => {
    const actions = captureEventToActions({
      type: "tool-call",
      toolName: "bash",
      input: { command: "ls" },
      id: "tu_42",
    })
    expect(actions).toEqual([
      { type: "TOOL_CALL", callKey: "tu_42", toolName: "bash", input: { command: "ls" } },
    ])
  })

  it("gives two identical concurrent calls distinct keys via their ids", () => {
    const a = captureEventToActions({
      type: "tool-call",
      toolName: "read",
      input: { p: "x" },
      id: "tu_1",
    })
    const b = captureEventToActions({
      type: "tool-call",
      toolName: "read",
      input: { p: "x" },
      id: "tu_2",
    })
    expect((a[0] as { callKey: string }).callKey).toBe("tu_1")
    expect((b[0] as { callKey: string }).callKey).toBe("tu_2")
  })

  it("maps an ExitPlanMode tool-call with its plan input intact (the reducer's plan signal)", () => {
    const actions = captureEventToActions({
      type: "tool-call",
      toolName: "ExitPlanMode",
      input: { plan: "# Plan\n- step one" },
    })
    expect(actions).toEqual([
      {
        type: "TOOL_CALL",
        callKey: 'ExitPlanMode:{"plan":"# Plan\\n- step one"}',
        toolName: "ExitPlanMode",
        input: { plan: "# Plan\n- step one" },
      },
    ])
  })

  it("maps tool-result with input and error flag", () => {
    expect(
      captureEventToActions({
        type: "tool-result",
        toolName: "bash",
        input: { command: "ls" },
        result: "ok",
        isError: true,
      })
    ).toEqual([
      {
        type: "TOOL_RESULT",
        toolName: "bash",
        input: { command: "ls" },
        callKey: 'bash:{"command":"ls"}',
        result: "ok",
        isError: true,
      },
    ])
  })

  it("maps tool-result omitting absent input, error, and callKey", () => {
    expect(captureEventToActions({ type: "tool-result", toolName: "bash", result: "ok" })).toEqual([
      { type: "TOOL_RESULT", toolName: "bash", result: "ok" },
    ])
  })

  it("uses the result's tool_use id as the callKey (no input needed)", () => {
    expect(
      captureEventToActions({ type: "tool-result", toolName: "bash", result: "ok", id: "tu_7" })
    ).toEqual([{ type: "TOOL_RESULT", toolName: "bash", callKey: "tu_7", result: "ok" }])
  })

  it("maps a usage event to SET_USAGE", () => {
    expect(
      captureEventToActions({ type: "usage", usage: { inputTokens: 5, totalCostUsd: 0.01 } })
    ).toEqual([{ type: "SET_USAGE", usage: { inputTokens: 5, totalCostUsd: 0.01 } }])
  })

  it("maps partial context occupancy without accumulating billable usage", () => {
    expect(
      captureEventToActions({
        type: "usage",
        partial: true,
        usage: { contextTokens: 24_000, contextWindow: 1_000_000 },
      })
    ).toEqual([{ type: "SET_CONTEXT_USAGE", used: 24_000, size: 1_000_000 }])
  })

  it("maps a compact event to COMPACT_BOUNDARY", () => {
    expect(
      captureEventToActions({
        type: "compact",
        trigger: "manual",
        preTokens: 45_000,
        postTokens: 8_000,
      })
    ).toEqual([
      { type: "COMPACT_BOUNDARY", trigger: "manual", preTokens: 45_000, postTokens: 8_000 },
    ])
  })

  it("ignores unknown event types", () => {
    expect(captureEventToActions({ type: "mystery" } as unknown as CaptureStreamEvent)).toEqual([])
  })
})

function queued(actionId: string, revision: number): HostStateMutation {
  return {
    kind: "message.queued",
    revision,
    draftRevision: revision,
    message: { actionId, clientId: "me", messageId: actionId, text: actionId, attachments: [] },
    operation: {
      kind: "message.enqueue",
      actionId,
      clientId: "me",
      createdAt: 1,
      updatedAt: 1,
      status: "accepted",
    },
  }
}

describe("canonicalEnvelopeToActions", () => {
  const envelope = (event: CanonicalAgentEvent): AgentEventEnvelope => ({
    schemaVersion: 1,
    eventId: `e-${event.kind}`,
    sequence: 1,
    sessionId: "s1",
    runId: "r1",
    turnId: "t1",
    attemptId: "a1",
    hostRef: "test",
    runtime: "fake",
    timestamp: "2026-08-04T00:00:00.000Z",
    event,
  })

  it("keeps the next turn alive across late ends from either subscription (H02)", async () => {
    for (const hostFirst of [false, true]) {
      const p = createAttachedProjection(jest.fn())
      const ended = envelope({ kind: "lifecycle", phase: "ended" })
      const settle = () => p.mutation({ kind: "turn.settled", turn: "completed", revision: 2 })
      const first = p.begin("a", "first")
      p.mutation(queued("a", 0))
      p.mutation({ kind: "turn.started", startedAt: 1, turnId: "t1", revision: 1 })
      if (hostFirst) settle()
      else p.agent(ended)
      const second = p.begin("b", "second")
      if (hostFirst) p.agent(ended)
      else settle()
      expect(p.busy).toBe(true)
      await expect(first).resolves.toMatchObject({ type: "TURN_COMMIT" })
      p.mutation(queued("b", 3))
      p.mutation({ kind: "turn.started", startedAt: 2, turnId: "t2", revision: 4 })
      p.mutation({ kind: "turn.settled", turn: "completed", revision: 5 })
      await expect(second).resolves.toMatchObject({
        type: "TURN_COMMIT",
        result: { messageId: "t2" },
      })
    }
  })

  it("correlates each outstanding prompt with its own turn and releases all on detach (H01)", async () => {
    const p = createAttachedProjection(jest.fn())
    const first = p.begin("a", "first")
    const second = p.begin("b", "second")
    p.mutation(queued("a", 0))
    p.mutation({ kind: "turn.started", startedAt: 1, turnId: "one", revision: 1 })
    p.mutation({ kind: "turn.settled", turn: "completed", revision: 2 })
    expect(p.busy).toBe(true)
    await expect(first).resolves.toMatchObject({
      type: "TURN_COMMIT",
      result: { messageId: "one" },
    })
    p.end()
    await expect(second).resolves.toBeUndefined()
  })

  it("allows a new turn with a reused id but ignores a duplicate older mutation (H03)", () => {
    const p = createAttachedProjection(jest.fn())
    p.mutation({ kind: "turn.started", startedAt: 1, turnId: "shared", revision: 1 })
    p.mutation({ kind: "turn.settled", turn: "completed", revision: 2 })
    p.mutation({ kind: "turn.started", startedAt: 4, turnId: "shared", revision: 3 })
    p.mutation({ kind: "turn.settled", turn: "completed", revision: 2 })
    expect(p.busy).toBe(true)
    expect(p.turnId).toBe("shared")
  })

  it("waits for our delivery across an old snapshot and another client's turn (H01, H02)", async () => {
    const p = createAttachedProjection(jest.fn())
    const state = reduceHostStateMutation(createEmptyHostStateSession("ch", "s1"), {
      kind: "turn.settled",
      turn: "completed",
      revision: 1,
    })
    const snapshot = {
      state,
      revision: 1,
      hostId: "h",
      hostGeneration: 1,
      channel: "ch",
      cutHostSeq: 1,
      digest: "",
    }
    p.snapshot(snapshot)
    const done = p.begin("mine", "second")
    p.snapshot(snapshot)
    expect(p.busy).toBe(true)
    p.mutation({ kind: "turn.started", turnId: "other", revision: 2, startedAt: 2 })
    p.agent({ ...envelope({ kind: "text-delta", delta: "not mine" }), turnId: "other" })
    p.mutation({ kind: "turn.settled", turn: "completed", revision: 3 })
    expect(p.busy).toBe(true)
    p.mutation(queued("mine", 4))
    p.mutation({ kind: "operation.changed", actionId: "mine", status: "acknowledged", revision: 5 })
    p.mutation({ kind: "message.dequeued", actionId: "mine", revision: 6 })
    p.mutation({ kind: "turn.started", turnId: "t1", startedAt: 7, revision: 7 })
    p.agent(envelope({ kind: "text-delta", delta: "mine" }))
    p.mutation({ kind: "turn.settled", turn: "completed", revision: 8 })
    await expect(done).resolves.toMatchObject({
      type: "TURN_COMMIT",
      result: { messageId: "t1", text: "mine" },
    })
  })

  it("keeps the early stop marker for a reused turn id and excludes older frames (H03, H09)", async () => {
    const p = createAttachedProjection(jest.fn())
    const startedAt = Date.parse("2026-08-04T00:00:00.000Z")
    p.mutation({ kind: "turn.started", turnId: "t1", startedAt: startedAt - 100, revision: 1 })
    p.mutation({ kind: "turn.settled", turn: "completed", revision: 2 })
    const done = p.begin("mine", "continue")
    p.mutation(queued("mine", 3))
    p.agent({
      ...envelope({ kind: "text-delta", delta: "old" }),
      timestamp: new Date(startedAt - 1).toISOString(),
    })
    p.agent(envelope({ kind: "text-delta", delta: "STOP" }))
    p.mutation({ kind: "turn.started", turnId: "t1", startedAt, revision: 4 })
    p.agent(envelope({ kind: "text-delta", delta: " now" }))
    p.agent(envelope({ kind: "usage", usage: { input_tokens: 2, output_tokens: 1 } }))
    p.mutation({ kind: "turn.settled", turn: "completed", revision: 5 })
    await expect(done).resolves.toMatchObject({ type: "TURN_COMMIT", result: { text: "STOP now" } })
  })

  it("settles only our action after a gap even with another message queued (H01)", async () => {
    const p = createAttachedProjection(jest.fn())
    const done = p.begin("mine", "hello")
    const start = { kind: "turn.started", turnId: "t1", startedAt: 2, revision: 2 } as const
    p.mutation(queued("mine", 1))
    p.mutation(start)
    p.agent(envelope({ kind: "text-delta", delta: "mine" }))
    const state = [
      queued("mine", 1),
      start,
      queued("other", 3),
      { kind: "turn.settled", turn: "completed", revision: 4 } as const,
    ].reduce((s, m) => reduceHostStateMutation(s, m), createEmptyHostStateSession("ch", "s1"))
    p.snapshot({
      state,
      revision: 4,
      hostId: "h",
      hostGeneration: 1,
      channel: "ch",
      cutHostSeq: 4,
      digest: "",
    })
    expect(p.busy).toBe(false)
    await expect(done).resolves.toMatchObject({ type: "TURN_COMMIT", result: { text: "mine" } })
  })

  it("retires the turn and releases pending work on session deletion (H01, H05)", async () => {
    const p = createAttachedProjection(jest.fn())
    const done = p.begin("mine", "hello")
    p.mutation(queued("mine", 1))
    p.mutation({ kind: "turn.started", turnId: "t1", startedAt: 2, revision: 2 })
    p.mutation({ kind: "session.tombstoned", deletedAt: 3, hostSeq: 3, revision: 3 })
    expect(p.busy).toBe(false)
    expect(p.turnId).toBeUndefined()
    await expect(done).resolves.toMatchObject({ type: "TURN_ERROR" })
  })

  it("keeps a different client's running turn when our own send is dropped (H01)", async () => {
    const p = createAttachedProjection(jest.fn())
    const done = p.begin("mine", "hello")
    p.mutation({ kind: "turn.started", turnId: "other", startedAt: 1, revision: 1 })
    p.mutation(queued("mine", 2))
    p.mutation({ kind: "message.dropped", actionId: "mine", errorCode: "full", at: 3, revision: 3 })
    await expect(done).resolves.toMatchObject({ type: "TURN_ERROR", message: "full" })
    expect(p.busy).toBe(true)
    expect(p.turnId).toBe("other")
    p.mutation({ kind: "turn.settled", turn: "completed", revision: 4 })
    expect(p.busy).toBe(false)
  })

  it("does not hide the initial replay while waiting for a new turn (H09)", () => {
    const dispatch = jest.fn()
    const p = createAttachedProjection(dispatch)
    p.agent(envelope({ kind: "user-input", text: "history" }))
    expect(dispatch).toHaveBeenCalledWith({ type: "REMOTE_USER_INPUT", text: "history" })
    expect(p.busy).toBe(false)
  })

  it("marks incomplete results after a gap even if a usage frame survived (H09)", async () => {
    const p = createAttachedProjection(jest.fn())
    const done = p.begin("mine", "hello")
    p.mutation(queued("mine", 1))
    p.mutation({ kind: "turn.started", turnId: "t1", startedAt: 2, revision: 2 })
    p.agentGap()
    p.agent(envelope({ kind: "text-delta", delta: "tail" }))
    p.agent(envelope({ kind: "usage", usage: { input_tokens: 21, output_tokens: 5 } }))
    p.agent(envelope({ kind: "lifecycle", phase: "ended" }))
    p.mutation({ kind: "turn.settled", turn: "completed", revision: 3 })
    await expect(done).resolves.toMatchObject({
      type: "TURN_COMMIT",
      result: { text: "tail", usage: { incomplete: true } },
    })
  })

  it("does not assign a different client's failed turn to our queued action (H01)", async () => {
    const p = createAttachedProjection(jest.fn())
    const send = p.begin("mine", "second")
    p.mutation({ kind: "turn.started", turnId: "other", revision: 1, startedAt: 1 })
    p.mutation({
      kind: "message.queued",
      revision: 2,
      draftRevision: 1,
      message: {
        actionId: "mine",
        clientId: "me",
        messageId: "msg",
        text: "second",
        attachments: [],
      },
      operation: {
        kind: "message.enqueue",
        actionId: "mine",
        clientId: "me",
        createdAt: 1,
        updatedAt: 1,
        status: "accepted",
      },
    })
    p.mutation({ kind: "turn.settled", turn: "fatal-error", revision: 3 })
    expect(p.busy).toBe(true)
    p.mutation({ kind: "turn.started", turnId: "ours", revision: 4, startedAt: 2 })
    p.mutation({ kind: "runtime.changed", runtime: "unavailable", revision: 5 })
    expect(p.busy).toBe(false)
    await expect(send).resolves.toMatchObject({ type: "TURN_ERROR", message: "unavailable" })
  })

  it("restores a failed response, then retires permissions on abort (H05, H06)", () => {
    const p = createAttachedProjection(jest.fn())
    p.mutation({ kind: "turn.started", startedAt: 1, turnId: "t1", revision: 1 })
    p.mutation({
      kind: "decision.requested",
      revision: 2,
      decision: {
        requestId: "p",
        kind: "tool-approval",
        label: "write_file",
        requestedAt: 2,
        status: "pending",
      },
    })
    p.agent(
      envelope({
        kind: "permission-request",
        requestId: "p",
        toolName: "write_file",
        input: { path: "foo" },
      })
    )
    p.mutation({
      kind: "operation.accepted",
      revision: 3,
      operation: {
        kind: "approval.respond",
        status: "accepted",
        clientId: "client",
        actionId: "a",
        targetRequestId: "p",
        createdAt: 3,
        updatedAt: 3,
      },
    })
    expect(p.permission).toBeUndefined()
    p.mutation({ kind: "operation.changed", revision: 4, actionId: "a", status: "failed", at: 4 })
    expect(p.permission?.req.input).toEqual({ path: "foo" })
    p.mutation({ kind: "turn.settled", revision: 5, turn: "aborted" })
    expect(p.permission).toBeUndefined()
  })

  it("returns the actual assistant response and final usage to driven turns (H09)", async () => {
    const p = createAttachedProjection(jest.fn())
    const done = p.begin("a", "loop")
    p.mutation(queued("a", 0))
    p.mutation({ kind: "turn.started", startedAt: 1, turnId: "t1", revision: 1 })
    p.agent(envelope({ kind: "text-delta", delta: "stop trailer" }))
    p.agent(envelope({ kind: "usage", usage: { input_tokens: 21, output_tokens: 5 } }))
    p.agent(envelope({ kind: "lifecycle", phase: "ended" }))
    p.mutation({ kind: "turn.settled", revision: 2, turn: "completed" })
    await expect(done).resolves.toMatchObject({
      type: "TURN_COMMIT",
      result: { text: "stop trailer", usage: { inputTokens: 21, outputTokens: 5 } },
    })
  })

  it("answers structured Host questions in property order, with retry, decline and cancel (H10)", () => {
    const p = createAttachedProjection(jest.fn())
    const requestId = "q"
    const decision = {
      requestId,
      kind: "elicitation" as const,
      status: "pending" as const,
      requestedAt: 1,
    }
    p.agent(
      envelope({
        kind: "elicitation-request",
        requestId,
        source: "agent",
        prompt: "Pick",
        propertyOrder: ["count", "ok"],
        schema: {
          type: "object",
          required: ["count", "ok"],
          properties: { ok: { type: "boolean" }, count: { type: "integer", minimum: 2 } },
        },
      })
    )
    p.mutation({
      kind: "decision.requested",
      revision: 1,
      decision: { ...decision, hostOnly: true },
    })
    expect(p.question).toBeUndefined()
    p.mutation({ kind: "decision.requested", revision: 2, decision })
    const answer = (selected: string[] = [], text = "", cancelled = false) =>
      p.answer(p.question!.request, { selected, text, cancelled })
    expect(answer(["accept"])).toBeUndefined()
    expect(p.question?.request.question).toContain("count")
    expect(answer([], "1")).toBeUndefined()
    expect(p.question?.request.question).toContain("count")
    expect(answer([], "4")).toBeUndefined()
    expect(answer(["false"])).toMatchObject({
      kind: "elicitation.respond",
      requestId,
      response: {
        action: "accept",
        content: { count: 4, ok: false },
      },
    })
    expect(p.question).toBeUndefined()
    p.release(requestId)
    expect(answer(["decline"])).toMatchObject({ response: { action: "decline", cancelled: true } })
    p.release(requestId)
    expect(answer([], "", true)).toMatchObject({ response: { action: "cancel", cancelled: true } })
    p.end()
    expect(p.question).toBeUndefined()
  })

  it("reopens a pending question from the snapshot, and upgrades only on a full request (H10)", () => {
    const p = createAttachedProjection(jest.fn())
    const state = createEmptyHostStateSession("ch", "s1")
    state.decisions = [
      { kind: "elicitation", status: "pending", requestId: "q", requestedAt: 1, label: "Pick" },
    ]
    p.snapshot({
      state,
      channel: "ch",
      hostId: "h",
      hostGeneration: 1,
      cutHostSeq: 1,
      revision: 1,
      digest: "",
    })
    const summary = p.question!.request
    expect(summary.options.map((o) => o.value)).toEqual(["decline"])
    p.agent(
      envelope({ kind: "elicitation-request", requestId: "q", prompt: "Pick", source: "ask_user" })
    )
    expect(p.answer(summary, { selected: [], text: "", cancelled: true })).toBeUndefined()
    p.answer(p.question!.request, { selected: ["accept"], text: "", cancelled: false })
    expect(
      p.answer(p.question!.request, { selected: [], text: "hello", cancelled: false })
    ).toMatchObject({ response: { text: "hello", selected: [], cancelled: false } })
  })

  it("reads the built-in sidecar's snake_case result usage as UsageInfo", () => {
    // The block the ai-sdk sidecar puts on its `result`, as observed with an
    // OpenAI-compatible relay (stream_options.include_usage).
    expect(
      canonicalEnvelopeToActions(
        envelope({
          kind: "usage",
          usage: {
            input_tokens: 3101,
            output_tokens: 10,
            context_input_tokens: 3000,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 2048,
            reasoning_tokens: 0,
          },
        })
      )
    ).toEqual([
      {
        type: "SET_USAGE",
        usage: {
          inputTokens: 3101,
          outputTokens: 10,
          contextInputTokens: 3000,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 2048,
        },
      },
    ])
  })

  it("keeps camel-case usage from the capture stream as it is", () => {
    expect(
      canonicalEnvelopeToActions(
        envelope({ kind: "usage", usage: { inputTokens: 5, outputTokens: 2, totalCostUsd: 0.01 } })
      )
    ).toEqual([
      { type: "SET_USAGE", usage: { inputTokens: 5, outputTokens: 2, totalCostUsd: 0.01 } },
    ])
  })

  it("maps partial occupancy in either the used/size or contextTokens/contextWindow shape", () => {
    for (const usage of [
      { used: 24_000, size: 1_000_000 },
      { contextTokens: 24_000, contextWindow: 1_000_000 },
    ]) {
      expect(canonicalEnvelopeToActions(envelope({ kind: "usage", usage, partial: true }))).toEqual(
        [{ type: "SET_CONTEXT_USAGE", used: 24_000, size: 1_000_000 }]
      )
    }
  })

  it("maps a compacting activity report to the live turn-activity slot", () => {
    expect(
      canonicalEnvelopeToActions(
        envelope({
          kind: "activity",
          phase: "compacting",
          detail: "summarizing",
        })
      )
    ).toEqual([
      {
        type: "SET_TURN_ACTIVITY",
        activity: { phase: "compacting", detail: "summarizing" },
      },
    ])
  })

  it("commits autonomous completion without treating the local session as an SDK session", () => {
    expect(
      canonicalEnvelopeToActions(envelope({ kind: "lifecycle", phase: "ended" }), {
        autonomous: true,
      })
    ).toEqual([
      {
        type: "TURN_COMMIT",
        result: {
          text: "",
          messageId: "e-lifecycle",
          a2uiSurfaces: {},
          a2uiSurfaceOrder: [],
        },
      },
    ])
  })

  it("clears turn activity on the provider's idle phase and drops the toast path", () => {
    expect(canonicalEnvelopeToActions(envelope({ kind: "activity", phase: "idle" }))).toEqual([
      { type: "SET_TURN_ACTIVITY", activity: null },
    ])
    // `requesting` reports land in the same slot — none of them become toasts.
    expect(canonicalEnvelopeToActions(envelope({ kind: "activity", phase: "requesting" }))).toEqual(
      [{ type: "SET_TURN_ACTIVITY", activity: { phase: "requesting" } }]
    )
  })

  it("routes native quota pushes and recovery to account state without requesting a refresh", () => {
    for (const status of ["allowed_warning", "rejected", "allowed"] as const) {
      const event: CanonicalAgentEvent = {
        kind: "rate-limit",
        status,
        rateLimitType: "five_hour",
        utilization: 0.72,
        resetsAt: 1800000000,
      }
      expect(canonicalEnvelopeToActions(envelope(event))).toEqual([
        { type: "SET_AGENT_RATE_LIMIT", event, receivedAt: Date.parse(envelope(event).timestamp) },
      ])
    }
  })

  it.each<PiEvent>([
    {
      type: "extension_ui_request",
      id: "w",
      method: "setWidget",
      widgetKey: "bg",
      widgetLines: ["bg status"],
    },
    {
      type: "extension_ui_request",
      id: "s",
      method: "setStatus",
      statusKey: "bg",
      statusText: "working",
    },
    { type: "turn_end" },
    { type: "agent_end" },
  ])("retains Pi $type audit envelopes without rendering a diagnostic placeholder", (frame) => {
    const [mapped] = mapPiEvent(frame, { sessionId: "s1" })
    const diagnostic = externalAgentEventToCanonicalFallback(mapped)
    const persisted = envelope(diagnostic)
    if (frame.type === "extension_ui_request") {
      expect(diagnostic.kind).toBe("extension-ui")
      expect(canonicalEnvelopeToActions(persisted)).toEqual([
        {
          type: "EXTENSION_UI_UPDATE",
          event: expect.objectContaining({
            type: "extension_ui_update",
            update: expect.any(Object),
          }),
        },
      ])
      expect(classifyCanonicalEvent(diagnostic.kind)).toBe("status")
    } else {
      expect(diagnostic).toMatchObject({
        kind: "diagnostic",
        runtime: "pi-rpc",
        payload: { piDiagnostic: frame },
      })
      expect(canonicalEnvelopeToActions(persisted)).toEqual([])
      expect(classifyCanonicalEvent(diagnostic.kind)).toBe("audit")
    }
    expect(persisted.event).toBe(diagnostic)
  })

  it("does not suppress other diagnostics or actionable Pi errors", () => {
    expect(
      canonicalEnvelopeToActions(envelope({ kind: "diagnostic", runtime: "other", payload: {} }))
    ).toEqual([expect.objectContaining({ type: "CANONICAL_EVENT_NOTICE", title: "diagnostic" })])
    expect(
      canonicalEnvelopeToActions(
        envelope({ kind: "failure", code: "pi-rpc", message: "extension failed", retryable: true })
      )
    ).toEqual([expect.objectContaining({ type: "CANONICAL_EVENT_NOTICE", level: "error" })])
  })

  it("classifies every known canonical event explicitly", () => {
    expect(Object.keys(CANONICAL_TUI_CLASSIFICATION).sort()).toEqual(
      [...CANONICAL_AGENT_EVENT_KINDS].sort()
    )
    for (const kind of CANONICAL_AGENT_EVENT_KINDS) {
      expect(classifyCanonicalEvent(kind)).not.toBe("unsupported")
    }
  })

  it("maps canonical streaming events through the existing reducer actions", () => {
    expect(
      canonicalEnvelopeToActions(envelope({ kind: "commentary-delta", delta: "Checking" }))
    ).toEqual([
      {
        type: "COMMENTARY_DELTA",
        eventId: "e-commentary-delta",
        messageId: "e-commentary-delta",
        delta: "Checking",
        done: false,
      },
    ])
    expect(canonicalEnvelopeToActions(envelope({ kind: "text-delta", delta: "hello" }))).toEqual([
      { type: "INFLIGHT_TEXT", delta: "hello" },
    ])
    expect(
      canonicalEnvelopeToActions(
        envelope({
          kind: "tool-call",
          toolCallId: "tu-1",
          toolName: "Read",
          input: { path: "README.md" },
        })
      )
    ).toEqual([
      {
        type: "TOOL_CALL",
        callKey: "tu-1",
        toolName: "Read",
        input: { path: "README.md" },
      },
    ])
  })

  it.each(["builtin", "claude-agent-sdk", "ai-sdk"])(
    "leaves %s permission UI to the live gate",
    (runtime) => {
      const request = envelope({
        kind: "permission-request",
        requestId: "p1",
        toolName: "bash",
        input: {},
      })
      expect(
        canonicalEnvelopeToActions({ ...request, runtime }, { permissionHandledByGate: true })
      ).toEqual([])
      const resolved = envelope({ kind: "permission-resolved", requestId: "p1", behavior: "allow" })
      expect(
        canonicalEnvelopeToActions({ ...resolved, runtime }, { permissionHandledByGate: true })
      ).toEqual([])
    }
  )

  it("maps canonical permission events into the existing approval overlay", () => {
    const [request] = canonicalEnvelopeToActions(
      envelope({
        kind: "permission-request",
        requestId: "permission-1",
        toolName: "bash",
        input: { command: "pwd" },
        defaultToNo: true,
        suppressAlwaysAllowRule: true,
      })
    )
    expect(request).toMatchObject({
      type: "OVERLAY_OPEN",
      overlay: {
        kind: "permission",
        req: {
          requestId: "permission-1",
          sessionId: "s1",
          toolName: "bash",
          defaultToNo: true,
          suppressAlwaysAllowRule: true,
        },
        index: 1,
        choices: [{ value: "allow" }, { value: "deny" }],
      },
    })
    expect(
      canonicalEnvelopeToActions(
        envelope({ kind: "permission-resolved", requestId: "permission-1", behavior: "allow" })
      )
    ).toEqual([{ type: "REMOTE_PERMISSION_RESOLVED", requestId: "permission-1" }])
  })

  it("upserts and removes structured content parts by stable id", () => {
    const part = {
      type: "file" as const,
      name: "notes.txt",
      uri: "artifact://s1/notes.txt",
      mediaType: "text/plain",
    }
    expect(
      canonicalEnvelopeToActions(
        envelope({ kind: "content-part", partId: "p1", operation: "upsert", part })
      )
    ).toEqual([{ type: "CONTENT_PART_UPSERT", partId: "p1", part }])
    expect(
      canonicalEnvelopeToActions(
        envelope({ kind: "content-part", partId: "p1", operation: "remove" })
      )
    ).toEqual([{ type: "CONTENT_PART_REMOVE", partId: "p1" }])
  })

  it("renders future event kinds as a safe unsupported summary", () => {
    const future = envelope({
      kind: "text-delta",
      delta: "unused",
    }) as unknown as AgentEventEnvelope
    ;(future.event as unknown as Record<string, unknown>) = {
      kind: "future-secret-event",
      token: "must-not-render",
    }
    expect(canonicalEnvelopeToActions(future)).toEqual([
      {
        type: "CANONICAL_EVENT_NOTICE",
        eventId: "e-text-delta",
        level: "warning",
        title: "Unsupported event",
        summary: "future-secret-event",
      },
    ])
  })

  it("reconciles settled and pending tool-approval decisions from a HostState snapshot (F08)", () => {
    const state = {
      ...createEmptyHostStateSession("target-a", "s1"),
      revision: 4,
      decisions: [
        {
          requestId: "req-done",
          kind: "tool-approval" as const,
          status: "resolved" as const,
          label: "bash",
          requestedAt: 1,
        },
        {
          requestId: "req-open",
          kind: "tool-approval" as const,
          status: "pending" as const,
          label: "write_file",
          requestedAt: 2,
        },
      ],
    }
    const actions = hostStateSnapshotToActions({
      channel: state.channel,
      hostId: "host-a",
      hostGeneration: 1,
      cutHostSeq: 9,
      revision: 4,
      digest: hostStateDigest(state),
      state,
    })
    expect(actions).toEqual([
      { type: "REMOTE_PERMISSION_RESOLVED", requestId: "req-done" },
      expect.objectContaining({
        type: "OVERLAY_OPEN",
        overlay: expect.objectContaining({
          kind: "permission",
          req: expect.objectContaining({
            requestId: "req-open",
            sessionId: "s1",
            toolName: "write_file",
          }),
        }),
      }),
    ])
  })

  it("attached approval summaries cannot allow and the next request survives earlier acknowledgements", () => {
    const state = createEmptyHostStateSession("target-a", "s1")
    state.decisions = ["a", "b"].map((requestId) => ({
      requestId,
      kind: "tool-approval",
      status: "pending",
      label: "write_file",
      requestedAt: 1,
    }))
    const dispatch = jest.fn()
    const projection = createAttachedProjection(dispatch)
    projection.snapshot({
      channel: state.channel,
      hostId: "host",
      hostGeneration: 1,
      cutHostSeq: 0,
      revision: 0,
      digest: hostStateDigest(state),
      state,
    })
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "OVERLAY_OPEN",
        overlay: expect.objectContaining({
          req: expect.objectContaining({ requestId: "a" }),
          choices: [expect.objectContaining({ value: "deny" })],
        }),
      })
    )
    projection.agent(
      envelope({
        kind: "permission-request",
        requestId: "b",
        toolName: "write_file",
        input: { path: "foo" },
      })
    )
    projection.resolve("a")
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "OVERLAY_OPEN",
        overlay: expect.objectContaining({
          req: expect.objectContaining({ requestId: "b", input: { path: "foo" } }),
        }),
      })
    )
    dispatch.mockClear()
    projection.resolve("a")
    expect(dispatch).not.toHaveBeenCalled()
    projection.resolve("b")
    dispatch.mockClear()
    projection.agent(
      envelope({
        kind: "permission-request",
        requestId: "b",
        toolName: "write_file",
        input: { path: "foo" },
      })
    )
    expect(dispatch).not.toHaveBeenCalled()
  })
})

describe("createAttachedProjection turn outcome (T19)", () => {
  it("resolves begin() with the action that ended the turn, like a local send", async () => {
    const dispatch = jest.fn()
    const projection = createAttachedProjection(dispatch)
    const completed = projection.begin("action-1", "hello")
    projection.mutation(queued("action-1", 1))
    projection.mutation({ kind: "turn.started", turnId: "t1", startedAt: 2, revision: 2 })
    projection.mutation({ kind: "turn.settled", turn: "completed", revision: 3 })
    await expect(completed).resolves.toMatchObject({ type: "TURN_COMMIT" })

    const failed = projection.begin("action-2", "again")
    projection.mutation(queued("action-2", 4))
    projection.mutation({ kind: "turn.started", turnId: "t2", startedAt: 5, revision: 5 })
    projection.mutation({
      kind: "turn.settled",
      turn: "fatal-error",
      errorCode: "boom",
      revision: 6,
    })
    await expect(failed).resolves.toMatchObject({ type: "TURN_ERROR", message: "boom" })

    const dropped = projection.begin("action-3", "dropped")
    projection.mutation({
      kind: "message.dropped",
      actionId: "action-3",
      errorCode: "full",
      at: 7,
      revision: 7,
    })
    await expect(dropped).resolves.toMatchObject({ type: "TURN_ERROR" })

    const detached = projection.begin("action-4", "left")
    projection.end()
    await expect(detached).resolves.toBeUndefined()
  })

  it("reports the idle boundary of a turn the Host started, once per turn (A09)", () => {
    const onIdle = jest.fn()
    const projection = createAttachedProjection(jest.fn(), onIdle)
    // A turn already running when the snapshot arrived: no local begin().
    projection.snapshot({
      revision: 0,
      state: {
        ...createEmptyHostStateSession("ch", "s"),
        turn: "running",
        activeTurn: { turnId: "remote-first", startedAt: 0 },
        queue: [],
        decisions: [],
      },
    } as never)
    expect(projection.busy).toBe(true)
    projection.mutation({
      kind: "turn.settled",
      turn: "completed",
      revision: 1,
    })
    expect(onIdle).toHaveBeenCalledTimes(1)
    // A repeated settle (replay, reconnect) is not a second boundary.
    projection.mutation({
      kind: "turn.settled",
      turn: "completed",
      revision: 1,
    })
    expect(onIdle).toHaveBeenCalledTimes(1)
    // A local turn reports its boundary too; leaving the attachment does not.
    void projection.begin("action-1", "hello")
    projection.mutation(queued("action-1", 2))
    projection.mutation({ kind: "turn.started", turnId: "t1", startedAt: 3, revision: 3 })
    projection.mutation({ kind: "turn.settled", turn: "aborted", revision: 4 })
    expect(onIdle).toHaveBeenCalledTimes(2)
    void projection.begin("action-2", "left")
    projection.end()
    expect(onIdle).toHaveBeenCalledTimes(2)
  })
})
