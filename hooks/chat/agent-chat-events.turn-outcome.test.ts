/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import type { ClaudeEvent } from "@cognia/agent-config-types"
import {
  __resetAgentTraceEmitterForTesting,
  isAgentTraceSpanActive,
  setAgentTraceWriter,
  startSpan,
  type AgentTraceSpan,
} from "@cognia/agent-trace"
import { spanToLogEntry } from "@cognia/agent-trace/span-to-log-entry"
import { createAgentTraceTransport } from "@/lib/logging/transports/agent-trace-transport"
import type { AgentPlan } from "@cognia/plugin-contract/types/agent/plan"
import { DEFAULT_PLAN_CONFIG } from "@cognia/plugin-contract/types/agent/plan"
import { handleEvent } from "@/hooks/chat/agent-chat-events"
import { bindPlanStepTurn, resetPlanStepTurnsForTest } from "@/hooks/chat/plan-turn-settle"
import { SessionCoalescingRegistry } from "@/lib/chat/stream-coalescing"
import { __resetClaimedTurnUsageForTesting, claimTurnOutcome } from "@/lib/usage/claimed-turn-usage"
import { useChatStore } from "@/stores/chat"

// A turn whose `result` frame is not a finished turn — a provider failure, a
// partial reply that then failed, a step ceiling — must not settle as
// completed, fire the success hooks or advance the in-session plan. Driven
// through the real event handler and the real plan driver (`plan-turn-settle`).

const mockSettle = jest.fn(
  async (_sessionId: string, _input: { outcome: string; errorCode?: string }) => false
)
const mockFinishRun = jest.fn(
  async (_sessionId: string, _status: string, _ts?: number, _summary?: string) => {}
)
const mockPostReceive = jest.fn(async (..._args: unknown[]) => {})
const mockFinishPlan = jest.fn(async (..._args: unknown[]) => {})
const mockSettleAttached = jest.fn(async (..._args: unknown[]) => true)
let mockPlan: AgentPlan

jest.mock("@/lib/chat/attached-session", () => ({
  ...jest.requireActual("@/lib/chat/attached-session"),
  settleAttachedSessionTurn: (...args: unknown[]) => mockSettleAttached(...args),
}))

jest.mock("@/lib/db/plans", () => ({
  getPlan: async () => mockPlan,
  updatePlan: async (_id: string, patch: Partial<AgentPlan>) => {
    mockPlan = { ...mockPlan, ...patch }
  },
  appendPlanEvent: async () => {},
}))
jest.mock("@/lib/agent/plan/runtime", () => ({
  getPlanRuntime: () => ({
    getPlan: async () => mockPlan,
    getExecutingPlanForSession: async () => mockPlan,
    registerAbortController: () => () => {},
    finishPlanRun: (...args: never[]) => mockFinishPlan(...args),
  }),
}))
jest.mock("@/lib/agent/plan/notify", () => ({ emitPlanStatus: async () => {} }))
jest.mock("@/lib/agent/plan/step-watchdog", () => ({ disarmPlanStepWatch() {} }))
jest.mock("@/lib/db/messages", () => ({
  ...jest.requireActual("@/lib/db/messages"),
  listMessages: async () => [],
  persistMessages: async () => {},
  commitMessageDelta: async () => {},
}))
jest.mock("@/lib/db/sessions", () => ({
  ...jest.requireActual("@/lib/db/sessions"),
  getSession: async () => undefined,
}))
jest.mock("@/lib/plugin/messaging/agent-hook-dispatch", () => ({
  ...jest.requireActual("@/lib/plugin/messaging/agent-hook-dispatch"),
  dispatchPostChatReceive: (...args: never[]) => mockPostReceive(...args),
  dispatchOnAssistantMessage: async () => undefined,
}))
jest.mock("@/lib/goal/runtime", () => ({
  getGoalRuntime: () => ({ getActiveGoalForSession: async () => undefined }),
}))
jest.mock("@/lib/loop/runtime", () => ({
  getLoopRuntime: () => ({ getActiveLoopForSession: async () => undefined }),
}))
jest.mock("@/hooks/chat/agent-chat-turn-tasks", () => ({
  ...jest.requireActual("@/hooks/chat/agent-chat-turn-tasks"),
  runMemoryTasks: jest.fn(),
  runUtilityModelTasks: jest.fn(),
}))
jest.mock("@/lib/work-submission/chat-adapter", () => ({
  ...jest.requireActual("@/lib/work-submission/chat-adapter"),
  settleChatTurnForSession: (...args: [string, { outcome: string }]) => mockSettle(...args),
}))
jest.mock("@/lib/execution/direct-chat-run", () => ({
  finishDirectChatExecutionRun: (...args: [string, string, number?, string?]) =>
    mockFinishRun(...args),
  projectDirectChatSdkMessage: async () => {},
}))
const mockFallback = jest.fn(async (..._args: unknown[]) => false)
jest.mock("@/lib/claude/routing-fallback", () => ({
  attemptRoutingFallback: (...args: unknown[]) => mockFallback(...args),
}))
const mockProviderOutcome = jest.fn()
jest.mock("@/lib/claude/provider-telemetry", () => ({
  recordProviderOutcome: (...args: unknown[]) => mockProviderOutcome(...args),
}))
jest.mock("@/lib/runtime/standalone-mode", () => ({
  ...jest.requireActual("@/lib/runtime/standalone-mode"),
  isStandaloneChatMode: () => false,
}))
const mockResultUsage = jest.fn(async (..._args: unknown[]) => {})
jest.mock("@/lib/db/session-usage", () => ({
  ...jest.requireActual("@/lib/db/session-usage"),
  recordResultUsage: (...args: unknown[]) => mockResultUsage(...args),
}))

const sessionId = "turn-outcome-session"
const turnId = "turn-outcome-turn"

function setup() {
  jest.clearAllMocks()
  mockPlan = {
    id: "plan-1",
    sessionId,
    title: "Fixture plan",
    source: "manual",
    executionMode: "in_session",
    status: "executing",
    completedSteps: 0,
    totalSteps: 1,
    currentStepId: "s1",
    generationId: "g1",
    config: DEFAULT_PLAN_CONFIG,
    refinementCount: 0,
    createdAt: 10,
    updatedAt: 20,
    steps: [
      {
        id: "s1",
        kind: "agent_turn",
        title: "Verify all fixture rows",
        order: 0,
        dependencies: [],
        status: "in_progress",
      },
    ],
  }
  const store = useChatStore.getState()
  store.clear()
  store.setActiveSession(sessionId)
  store.setSessionStatus(sessionId, "streaming")
  store.replaceSessionMessages(sessionId, [
    {
      id: "fixture-assistant",
      role: "assistant",
      parts: [{ type: "text", text: "Only one row was checked." }],
    },
  ])
  store.setLastSend(sessionId, { content: "Check all rows", options: { turnId }, attemptIndex: 0 })
  // The send that dispatched the plan's step bound it to this turn.
  resetPlanStepTurnsForTest()
  bindPlanStepTurn(
    { sessionId, turnId, attemptId: "a1" },
    { planId: "plan-1", stepId: "s1", generationId: "g1" }
  )
  const registry = new SessionCoalescingRegistry({
    onCommit: (id, messages) => useChatStore.getState().replaceSessionMessages(id, messages),
    onPersist: async () => {},
    persistDelayMs: 0,
  })
  const coalescing = {
    messagesMirrorRef: { current: new Map() },
    registry,
    getExecutionHandle: () => undefined,
  }
  const handle = (event: ClaudeEvent) =>
    handleEvent(
      event,
      { current: sessionId },
      { current: [] },
      { current: new Map() },
      { current: new Map() },
      { current: null },
      coalescing
    )
  return { handle, registry }
}

afterEach(() => useChatStore.getState().clear())

it.each([
  [
    "a Claude 404 result",
    { subtype: "success", is_error: true, terminal_reason: "api_error", api_error_status: 404 },
    "HTTP 404: fixture failed",
  ],
  [
    "an AI SDK reply that failed after partial output",
    { subtype: "error_during_execution", is_error: true },
    "socket hang up",
  ],
] as const)("%s is settled once, as failed, by its end", async (_name, result, error) => {
  const { handle, registry } = setup()
  try {
    await handle({
      type: "event",
      sessionId,
      turnId,
      event: { type: "result", ...result },
    } as ClaudeEvent)
    expect(mockSettle).not.toHaveBeenCalled()
    expect(mockPostReceive).not.toHaveBeenCalled()
    expect(mockPlan.steps[0]?.status).toBe("in_progress")

    await handle({
      type: "session_ended",
      sessionId,
      turnId,
      error,
      result: { type: "result", ...result },
    } as ClaudeEvent)
    expect(mockSettle.mock.calls.map(([, input]) => input.outcome)).toEqual(["failed"])
    expect(mockFinishRun).toHaveBeenCalledWith(sessionId, "failed", expect.any(Number), error)
    expect(mockPlan.steps[0]?.status).toBe("in_progress")
    expect(mockFinishPlan).not.toHaveBeenCalled()
  } finally {
    registry.clear()
  }
})

it("a step ceiling keeps its partial reply but settles the turn as failed", async () => {
  const { handle, registry } = setup()
  const capped = { type: "result", subtype: "error_max_turns", is_error: true }
  try {
    await handle({ type: "event", sessionId, turnId, event: capped } as ClaudeEvent)
    expect(mockSettle).not.toHaveBeenCalled()
    expect(mockPostReceive).not.toHaveBeenCalled()
    expect(mockPlan.steps[0]?.status).toBe("in_progress")

    await handle({ type: "session_ended", sessionId, turnId, result: capped } as ClaudeEvent)
    expect(mockSettle.mock.calls.map(([, input]) => input)).toEqual([
      expect.objectContaining({ outcome: "failed", errorCode: "error_max_turns" }),
    ])
    expect(mockFinishRun).toHaveBeenCalledWith(
      sessionId,
      "failed",
      expect.any(Number),
      "error_max_turns"
    )
    expect(mockPlan.steps[0]?.status).toBe("in_progress")
    expect(useChatStore.getState().sessions[sessionId]?.status).toBe("idle")
    expect(
      useChatStore
        .getState()
        .sessions[sessionId]?.messages.some((message) => message.id === "fixture-assistant")
    ).toBe(true)
  } finally {
    registry.clear()
  }
})

it("a Stop settles the turn as cancelled", async () => {
  const { handle, registry } = setup()
  try {
    await handle({ type: "session_ended", sessionId, turnId, interrupted: true } as ClaudeEvent)
    expect(mockSettle.mock.calls.map(([, input]) => input.outcome)).toEqual(["cancelled"])
    expect(mockFinishRun).toHaveBeenCalledWith(
      sessionId,
      "cancelled",
      expect.any(Number),
      "interrupted"
    )
  } finally {
    registry.clear()
  }
})

/** Open a turn root the way `send` does and cache its ids on the last send. */
function openTracedTurn(options: Record<string, unknown> = {}) {
  const spans: AgentTraceSpan[] = []
  setAgentTraceWriter((span) => spans.push(span))
  const root = startSpan({
    operationName: "invoke_agent",
    providerName: "anthropic",
    sessionId,
    surface: "chat",
  })
  useChatStore.getState().setLastSend(sessionId, {
    content: "Check all rows",
    options: { turnId, traceId: root.traceId, spanId: root.spanId, ...options },
    attemptIndex: 0,
  })
  return { spans, root }
}

describe("trace settlement", () => {
  afterEach(() => __resetAgentTraceEmitterForTesting())

  it.each([false, true])(
    "projects a finished turn answer according to captureContent=%s",
    async (captureContent) => {
      const { handle, registry } = setup()
      const { spans, root } = openTracedTurn()
      const stored: AgentTraceSpan[] = []
      const transport = createAgentTraceTransport({
        captureContent,
        flushInterval: 0,
        writer: async (rows) => {
          stored.push(...rows)
        },
      })
      try {
        await handle({
          type: "event",
          sessionId,
          turnId,
          event: {
            type: "result",
            subtype: "success",
            is_error: false,
            terminal_reason: "completed",
          },
        } as unknown as ClaudeEvent)
        const span = spans.find((span) => span.spanId === root.spanId)!
        transport.log(spanToLogEntry(span))
        await transport.flush()
        expect(stored[0].status).toBe("ok")
        expect(stored[0].outputPreview).toBe(
          captureContent ? "Only one row was checked." : undefined
        )
      } finally {
        registry.clear()
      }
    }
  )

  it("a step ceiling ends its trace root as an error that keeps the usage (F03)", async () => {
    const { handle, registry } = setup()
    const { spans, root } = openTracedTurn()
    const capped = {
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      usage: { input_tokens: 5, output_tokens: 7 },
    }
    try {
      await handle({ type: "event", sessionId, turnId, event: capped } as unknown as ClaudeEvent)
      // The result frame no longer ends the root as a success first.
      expect(spans.find((span) => span.spanId === root.spanId)).toBeUndefined()
      await handle({
        type: "session_ended",
        sessionId,
        turnId,
        result: capped,
      } as unknown as ClaudeEvent)
      const ended = spans.find((span) => span.spanId === root.spanId)
      expect(ended).toMatchObject({ status: "error", finishReasons: ["error_max_turns"] })
      expect(ended?.usage).toMatchObject({ inputTokens: 5, outputTokens: 7 })
    } finally {
      registry.clear()
    }
  })

  it("a Stop closes the turn's unanswered tool call with the stop, not later as pending (F04)", async () => {
    const { handle, registry } = setup()
    const { spans, root } = openTracedTurn()
    try {
      await handle({
        type: "event",
        sessionId,
        turnId,
        event: {
          type: "assistant",
          message: { content: [{ type: "tool_use", id: "toolu_cut", name: "Read" }] },
        },
      } as unknown as ClaudeEvent)
      await handle({ type: "session_ended", sessionId, turnId, interrupted: true } as ClaudeEvent)
      const tool = spans.find((span) => span.toolName === "Read")
      expect(tool).toMatchObject({ status: "incomplete", finishReasons: ["interrupted"] })
      expect(isAgentTraceSpanActive(tool!.spanId, root.traceId)).toBe(false)
      expect(spans.find((span) => span.spanId === root.spanId)?.finishReasons).toEqual([
        "interrupted",
      ])
    } finally {
      registry.clear()
    }
  })

  it("books a served fallback's usage and success against the provider that answered (F05)", async () => {
    const { handle, registry } = setup()
    const { spans, root } = openTracedTurn({ provider: "anthropic", model: "claude-x" })
    try {
      await handle({
        type: "event",
        sessionId,
        turnId,
        event: {
          type: "result",
          subtype: "success",
          is_error: false,
          duration_ms: 12,
          served_by: { provider_id: "openai", model_id: "gpt-5.6" },
        },
      } as unknown as ClaudeEvent)
      expect(mockResultUsage).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: "openai", model: "gpt-5.6" })
      )
      expect(mockProviderOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: "openai", modelId: "gpt-5.6", ok: true })
      )
      expect(spans.find((span) => span.spanId === root.spanId)).toMatchObject({
        status: "ok",
        responseModel: "gpt-5.6",
        metadata: { servedProviderId: "openai", preferredProviderId: "anthropic" },
      })
    } finally {
      registry.clear()
    }
  })

  it("a stopped result is not a provider success sample", async () => {
    const { handle, registry } = setup()
    openTracedTurn({ provider: "anthropic", model: "claude-x" })
    try {
      await handle({
        type: "event",
        sessionId,
        turnId,
        event: {
          type: "result",
          subtype: "success",
          is_error: false,
          terminal_reason: "aborted_streaming",
        },
      } as unknown as ClaudeEvent)
      expect(mockProviderOutcome).not.toHaveBeenCalled()
    } finally {
      registry.clear()
    }
  })
})

it("a finished turn still completes the plan step and fires the success hooks", async () => {
  const { handle, registry } = setup()
  try {
    await handle({
      type: "event",
      sessionId,
      turnId,
      event: { type: "result", subtype: "success", is_error: false, terminal_reason: "completed" },
    } as unknown as ClaudeEvent)
    expect(mockSettle.mock.calls.map(([, input]) => input.outcome)).toContain("completed")
    expect(mockPostReceive).toHaveBeenCalledTimes(1)
    expect(mockPlan.steps[0]?.status).toBe("completed")
    expect(mockFinishPlan).toHaveBeenCalledWith("plan-1", "completed", "every plan step completed")
  } finally {
    registry.clear()
  }
})

it("a finished ordinary turn in the plan's conversation leaves the step running", async () => {
  // The user chats while the plan executes: that turn was not sent for a step.
  const { handle, registry } = setup()
  resetPlanStepTurnsForTest()
  try {
    await handle({
      type: "event",
      sessionId,
      turnId,
      attemptId: "a1",
      event: { type: "result", subtype: "success", is_error: false, terminal_reason: "completed" },
    } as unknown as ClaudeEvent)
    expect(mockPostReceive).toHaveBeenCalledTimes(1)
    expect(mockPlan.steps[0]?.status).toBe("in_progress")
    expect(mockFinishPlan).not.toHaveBeenCalled()
  } finally {
    registry.clear()
  }
})

it("a late reply from an earlier attempt of the turn does not complete the step", async () => {
  // Steps re-run the last user turn, so the step now running shares the turn
  // id with the attempt whose reply arrives late; only the attempt differs.
  const { handle, registry } = setup()
  bindPlanStepTurn(
    { sessionId, turnId, attemptId: "a2" },
    { planId: "plan-1", stepId: "s1", generationId: "g1" }
  )
  try {
    await handle({
      type: "event",
      sessionId,
      turnId,
      attemptId: "a1",
      event: { type: "result", subtype: "success", is_error: false, terminal_reason: "completed" },
    } as unknown as ClaudeEvent)
    expect(mockPlan.steps[0]?.status).toBe("in_progress")
    expect(mockFinishPlan).not.toHaveBeenCalled()
  } finally {
    registry.clear()
  }
})

it("stamps snake_case served_by onto assistant metadata.run on fallback turns", async () => {
  const { handle, registry } = setup()
  openTracedTurn({ provider: "openai", model: "gpt-5.4" })
  try {
    await handle({
      type: "event",
      sessionId,
      turnId,
      event: {
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 42,
        served_by: { provider_id: "anthropic", model_id: "claude-sonnet-4-6" },
      },
    } as unknown as ClaudeEvent)
    const assistant = useChatStore
      .getState()
      .sessions[sessionId]?.messages.find((m) => m.role === "assistant")
    const run = (assistant?.metadata as { run?: Record<string, unknown> } | undefined)?.run
    expect(run).toMatchObject({
      providerId: "anthropic",
      modelId: "claude-sonnet-4-6",
      requestedProviderId: "openai",
      requestedModelId: "gpt-5.4",
      fallback: { fromProviderId: "openai", fromModelId: "gpt-5.4", attempts: 1 },
    })
  } finally {
    registry.clear()
  }
})

describe("which deployment and which reply a result belongs to", () => {
  afterEach(() => __resetAgentTraceEmitterForTesting())
  const resultEvent = (extra: Record<string, unknown> = {}) =>
    ({
      type: "event",
      sessionId,
      turnId,
      event: { type: "result", subtype: "success", is_error: false, duration_ms: 5, ...extra },
    }) as unknown as ClaudeEvent
  const reply = () =>
    useChatStore.getState().sessions[sessionId]!.messages.find((m) => m.role === "assistant")!
  const runOf = () => (reply().metadata as { run?: Record<string, unknown> } | undefined)?.run

  it("keeps the requested model when the provider answers under a dated name", async () => {
    const { handle, registry } = setup()
    const { spans, root } = openTracedTurn({ provider: "openai", model: "gpt-4o" })
    try {
      await handle(
        resultEvent({ served_by: { provider_id: "openai", model_id: "gpt-4o-2024-08-06" } })
      )
      expect(runOf()).toMatchObject({
        providerId: "openai",
        modelId: "gpt-4o",
        reportedModelId: "gpt-4o-2024-08-06",
      })
      expect(runOf()).not.toHaveProperty("fallback")
      expect(mockResultUsage).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: "openai", model: "gpt-4o" })
      )
      expect(mockProviderOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: "openai", modelId: "gpt-4o", ok: true })
      )
      expect(spans.find((span) => span.spanId === root.spanId)?.responseModel).toBe(
        "gpt-4o-2024-08-06"
      )
    } finally {
      registry.clear()
    }
  })

  it.each([
    [0, undefined],
    [1, 1],
    [2, 2],
  ])("counts %i fallbacks the turn took on its way", async (attemptIndex, attempts) => {
    const { handle, registry } = setup()
    useChatStore.getState().setLastSend(sessionId, {
      content: "Check all rows",
      // The same model name at another provider is another deployment.
      options: { turnId, provider: attemptIndex ? "b" : "a", model: "m1" },
      attemptIndex,
      ...(attemptIndex
        ? {
            requestedProviderId: "a",
            requestedModelId: "m1",
            fallbackReason: "fallback-transient:server-error",
          }
        : {}),
    })
    try {
      await handle(resultEvent())
      expect(runOf()?.fallback).toEqual(
        attempts
          ? {
              fromProviderId: "a",
              fromModelId: "m1",
              reason: "fallback-transient:server-error",
              attempts,
            }
          : undefined
      )
    } finally {
      registry.clear()
    }
  })

  it("leaves the previous reply and its usage alone when a turn fails before it wrote one", async () => {
    const { handle, registry } = setup()
    openTracedTurn({ provider: "anthropic", model: "claude-x" })
    const answered = { run: { providerId: "openai", modelId: "gpt-5" }, usage: { outputTokens: 9 } }
    const messages = [
      { id: "earlier", role: "assistant" as const, parts: [], metadata: answered },
      { id: "question", role: "user" as const, parts: [{ type: "text" as const, text: "next" }] },
    ]
    useChatStore.getState().replaceSessionMessages(sessionId, messages)
    try {
      await handle(
        resultEvent({
          subtype: "error_during_execution",
          is_error: true,
          uuid: "failed-result",
          usage: { input_tokens: 5, output_tokens: 0 },
        })
      )
      expect(useChatStore.getState().sessions[sessionId]!.messages).toEqual(messages)
      expect(mockResultUsage).toHaveBeenCalledTimes(1)
      expect(mockResultUsage).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: "failed-result", providerId: "anthropic" })
      )
    } finally {
      registry.clear()
    }
  })

  it("files a failure that came after output under the reply it cut short", async () => {
    const { handle, registry } = setup()
    openTracedTurn({ provider: "anthropic", model: "claude-x" })
    try {
      await handle({
        type: "event",
        sessionId,
        turnId,
        event: {
          type: "assistant",
          message: { id: "partial", role: "assistant", content: [{ type: "text", text: "half" }] },
        },
      } as unknown as ClaudeEvent)
      expect(useChatStore.getState().lastSendBySession[sessionId]?.routingCommitted).toBe(true)
      await handle(resultEvent({ subtype: "error_during_execution", is_error: true }))
      expect(mockResultUsage).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: "partial" })
      )
    } finally {
      registry.clear()
    }
  })

  it("leaves the outcome of a turn that records its own attempts to their owner", async () => {
    const { handle, registry } = setup()
    openTracedTurn({ provider: "anthropic", model: "claude-x" })
    claimTurnOutcome(sessionId, turnId)
    try {
      await handle(resultEvent())
      await handle({
        type: "session_ended",
        sessionId,
        turnId,
        error: "overloaded",
        httpStatus: 529,
      } as unknown as ClaudeEvent)
      expect(mockProviderOutcome).not.toHaveBeenCalled()
      expect(mockFallback).not.toHaveBeenCalled()
    } finally {
      registry.clear()
      __resetClaimedTurnUsageForTesting()
    }
  })

  it("does not believe the price Claude Code gives another provider's model", async () => {
    const { handle, registry } = setup()
    const { spans, root } = openTracedTurn({
      provider: "deepseek",
      model: "deepseek-chat",
      execution: { runtimeAdapter: "claude-agent-sdk", route: { kind: "direct" } },
    })
    try {
      await handle(resultEvent({ total_cost_usd: 1.23 }))
      expect(mockResultUsage).toHaveBeenCalledWith(
        expect.objectContaining({ costAuthority: false })
      )
      expect(mockProviderOutcome.mock.calls[0][0].estimatedCostUsd).toBeUndefined()
      expect(spans.find((span) => span.spanId === root.spanId)?.costUsdEstimate).toBeUndefined()
    } finally {
      registry.clear()
    }
  })

  it.each([
    ["overloaded", { httpStatus: 529 }, "server-error"],
    ["a dead connection", { error: "read ECONNRESET" }, "network"],
  ])("hands %s to the fallback under its class", async (_name, extra, errorClass) => {
    const { handle, registry } = setup()
    openTracedTurn({ provider: "anthropic", model: "claude-x" })
    try {
      await handle({
        type: "session_ended",
        sessionId,
        turnId,
        error: "failed",
        ...extra,
      } as unknown as ClaudeEvent)
      expect(mockProviderOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: "anthropic", ok: false, errorClass })
      )
      expect(mockFallback).toHaveBeenCalledWith(sessionId, errorClass)
    } finally {
      registry.clear()
    }
  })
})

it("settles attached sessions on tool-only session_ended turns with no trailing assistant text", async () => {
  mockSettleAttached.mockClear()
  const { handle, registry } = setup()
  useChatStore
    .getState()
    .setSessionMessages(sessionId, [{ id: "tool-only-assistant", role: "assistant", parts: [] }])
  try {
    await handle({
      type: "session_ended",
      sessionId,
      turnId,
    } as unknown as ClaudeEvent)
    expect(mockSettleAttached).toHaveBeenCalledWith(
      sessionId,
      expect.objectContaining({
        outcome: "completed",
        summary: "",
        messageId: "tool-only-assistant",
      })
    )
  } finally {
    registry.clear()
  }
})

it("settles attached sessions once across result followed by session_ended", async () => {
  mockSettleAttached.mockClear()
  const sessionsMod = jest.requireMock("@/lib/db/sessions") as { getSession: jest.Mock }
  const prevGetSession = sessionsMod.getSession
  sessionsMod.getSession = jest.fn(async () => ({
    id: sessionId,
    attachedChild: { status: "running" },
  }))
  const { handle, registry } = setup()
  try {
    await handle({
      type: "event",
      sessionId,
      turnId,
      event: { type: "result", subtype: "success", is_error: false, terminal_reason: "completed" },
    } as unknown as ClaudeEvent)
    await handle({
      type: "session_ended",
      sessionId,
      turnId,
    } as unknown as ClaudeEvent)
    expect(mockSettleAttached).toHaveBeenCalledTimes(1)
  } finally {
    sessionsMod.getSession = prevGetSession
    registry.clear()
  }
})
