/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import type { ClaudeEvent } from "@cognia/agent-config-types"

import {
  registerInteractiveWorkSubmissionEvents,
  startWorkSubmissionTerminalEvents,
} from "./terminal-events"
import type { Unsubscribe } from "./outbox-runner"
import {
  __resetClaimedTurnUsageForTesting,
  claimTurnOutcome,
  claimTurnUsage,
} from "@/lib/usage/claimed-turn-usage"
import { recordProviderOutcome } from "@/lib/claude/provider-telemetry"

jest.mock("@/lib/claude/provider-telemetry", () => ({
  ...jest.requireActual("@/lib/claude/provider-telemetry"),
  recordProviderOutcome: jest.fn(),
}))

async function flushEvents(): Promise<void> {
  for (let tick = 0; tick < 5; tick += 1) await Promise.resolve()
}

describe("work submission terminal events", () => {
  it("settles terminal sessions when no chat route owns the event pipeline", async () => {
    let handler: ((event: ClaudeEvent) => void) | undefined
    const settleSession = jest.fn(async () => true)
    const stop = startWorkSubmissionTerminalEvents({
      subscribe: async (next) => {
        handler = next
        return () => {}
      },
      settleSession,
    })
    await Promise.resolve()

    handler?.({ type: "session_ended", sessionId: "session-1", error: "boom" })
    await flushEvents()

    expect(settleSession).toHaveBeenCalledWith("session-1", {
      outcome: "failed",
      errorCode: "turn_error",
    })
    stop()
  })

  it.each([
    ["error_max_turns", { type: "result", subtype: "error_max_turns", is_error: true }],
    ["error_max_budget_usd", { type: "result", subtype: "error_max_budget_usd", is_error: true }],
    [
      "error_max_structured_output_retries",
      { type: "result", subtype: "error_max_structured_output_retries", is_error: true },
    ],
    ["max_tokens", { type: "result", subtype: "success", stop_reason: "max_tokens" }],
  ])("settles a clean end that hit %s as failed, not completed", async (reason, result) => {
    let handler: ((event: ClaudeEvent) => void) | undefined
    const settleSession = jest.fn(async () => true)
    const stop = startWorkSubmissionTerminalEvents({
      subscribe: async (next) => {
        handler = next
        return () => {}
      },
      settleSession,
    })
    await Promise.resolve()

    handler?.({ type: "session_ended", sessionId: "session-1", result } as ClaudeEvent)
    await flushEvents()

    expect(settleSession).toHaveBeenCalledWith("session-1", {
      outcome: "failed",
      errorCode: reason,
    })
    stop()
  })

  it("reads the ceiling off the turn's own result when the end carries none", async () => {
    let handler: ((event: ClaudeEvent) => void) | undefined
    const settleSession = jest.fn(async () => true)
    const capped = { type: "result", subtype: "error_max_turns", is_error: true } as never
    const stop = startWorkSubmissionTerminalEvents({
      subscribe: async (next) => {
        handler = next
        return () => {}
      },
      loadMessages: async () => [] as never,
      applyEvent: (messages, event) =>
        (event as { type: string }).type === "result" ? { messages, result: capped } : { messages },
      hasOpenSubmission: async () => true,
      loadSession: async () => undefined,
      settleSession,
      recordUsage: jest.fn(async () => null),
    })
    await Promise.resolve()

    handler?.({ type: "event", sessionId: "session-1", event: { type: "result" } as never })
    handler?.({ type: "session_ended", sessionId: "session-1" })
    for (let tick = 0; tick < 20 && settleSession.mock.calls.length === 0; tick += 1) {
      await Promise.resolve()
    }

    expect(settleSession).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({ outcome: "failed", errorCode: "error_max_turns" })
    )
    stop()
  })

  it("settles a stopped turn as cancelled and a finished one as completed", async () => {
    let handler: ((event: ClaudeEvent) => void) | undefined
    const settleSession = jest.fn(async () => true)
    const stop = startWorkSubmissionTerminalEvents({
      subscribe: async (next) => {
        handler = next
        return () => {}
      },
      settleSession,
    })
    await Promise.resolve()

    handler?.({ type: "session_ended", sessionId: "stopped", interrupted: true } as ClaudeEvent)
    handler?.({
      type: "session_ended",
      sessionId: "done",
      result: { type: "result", subtype: "success", is_error: false },
    } as ClaudeEvent)
    await flushEvents()

    expect(settleSession).toHaveBeenCalledWith("stopped", {
      outcome: "cancelled",
      errorCode: "interrupted",
    })
    expect(settleSession).toHaveBeenCalledWith("done", { outcome: "completed" })
    stop()
  })

  it("commits recovered output through the exactly-once settlement transaction", async () => {
    let handler: ((event: ClaudeEvent) => void) | undefined
    const initial = [{ id: "user-1", role: "user", parts: [] }] as never
    const projected = [
      ...initial,
      { id: "assistant-1", role: "assistant", parts: [{ type: "text", text: "done" }] },
    ] as never
    const persistMessages = jest.fn(async () => {})
    const settleSession = jest.fn(
      async (_sessionId: string, input: { writeTranscript?: () => Promise<void> }) => {
        await input.writeTranscript?.()
        return true
      }
    )
    const onReady = jest.fn()
    const stop = startWorkSubmissionTerminalEvents({
      subscribe: async (next) => {
        handler = next
        return () => {}
      },
      loadMessages: async () => initial,
      applyEvent: () => ({ messages: projected }),
      persistMessages,
      settleSession,
      hasOpenSubmission: async () => true,
      onReady,
    })
    await Promise.resolve()
    expect(onReady).toHaveBeenCalledTimes(1)

    handler?.({
      type: "event",
      sessionId: "session-1",
      event: { type: "assistant" } as never,
    })
    handler?.({ type: "session_ended", sessionId: "session-1" })
    for (let attempt = 0; attempt < 20 && persistMessages.mock.calls.length === 0; attempt += 1) {
      await Promise.resolve()
    }

    expect(persistMessages).toHaveBeenCalledWith("session-1", projected)
    expect(settleSession).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({ outcome: "completed", writeTranscript: expect.any(Function) })
    )
    stop()
  })

  it("keeps a message the Host accepted after the turn's mirror was loaded", async () => {
    let handler: ((event: ClaudeEvent) => void) | undefined
    const first = { id: "user-1", role: "user", parts: [] }
    const reply = { id: "assistant-1", role: "assistant", parts: [{ type: "text", text: "done" }] }
    // Sent mid-turn: written on acceptance, after this turn's first frame.
    const queued = { id: "user-2", role: "user", parts: [{ type: "text", text: "next" }] }
    let rows: unknown[] = [first]
    const persistMessages = jest.fn(async () => {})
    let settled!: () => void
    const done = new Promise<void>((resolve) => {
      settled = resolve
    })
    const stop = startWorkSubmissionTerminalEvents({
      subscribe: async (next) => {
        handler = next
        return () => {}
      },
      loadMessages: async () => rows as never,
      applyEvent: (messages) => ({ messages: [...messages, reply] as never }),
      persistMessages,
      settleSession: async (_sessionId, input) => {
        await input.writeTranscript?.()
        settled()
        return true
      },
      hasOpenSubmission: async () => true,
    })
    await Promise.resolve()
    handler?.({ type: "event", sessionId: "session-1", event: { type: "assistant" } as never })
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve()
    rows = [first, queued]
    handler?.({ type: "session_ended", sessionId: "session-1" })
    await done
    expect(persistMessages).toHaveBeenCalledWith("session-1", [first, reply, queued])
    stop()
  })

  it("stamps the reply of a turn the Host armed as a branch", async () => {
    const { armBranchReply, resetBranchReplyArmsForTests } =
      await import("@/lib/chat/branch-arming")
    armBranchReply("session-1", { turnId: "turn-1", tag: { groupId: "user-1", index: 1 } })
    let handler: ((event: ClaudeEvent) => void) | undefined
    const question = { id: "user-1", role: "user", parts: [] }
    const reply = { id: "assistant-2", role: "assistant", parts: [{ type: "text", text: "again" }] }
    const persistMessages = jest.fn(async () => {})
    let settled!: () => void
    const done = new Promise<void>((resolve) => {
      settled = resolve
    })
    const stop = startWorkSubmissionTerminalEvents({
      subscribe: async (next) => {
        handler = next
        return () => {}
      },
      loadMessages: async () => [question] as never,
      applyEvent: (messages) => ({ messages: [...messages, reply] as never }),
      persistMessages,
      settleSession: async (_sessionId, input) => {
        await input.writeTranscript?.()
        settled()
        return true
      },
      hasOpenSubmission: async () => true,
    })
    try {
      await Promise.resolve()
      handler?.({
        type: "event",
        sessionId: "session-1",
        turnId: "turn-1",
        event: { type: "assistant" },
      } as never)
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve()
      handler?.({ type: "session_ended", sessionId: "session-1" })
      await done
      expect(persistMessages).toHaveBeenCalledWith("session-1", [
        question,
        { ...reply, metadata: { branchGroupId: "user-1", branchIndex: 1 } },
      ])
    } finally {
      stop()
      resetBranchReplyArmsForTests()
    }
  })

  it("books the usage of a turn no chat view renders, under the reply's id", async () => {
    let handler: ((event: ClaudeEvent) => void) | undefined
    const reply = { id: "assistant-7", role: "assistant", parts: [] }
    const result = { type: "result", subtype: "success" } as never
    const recordUsage = jest.fn(async () => null)
    const stop = startWorkSubmissionTerminalEvents({
      subscribe: async (next) => {
        handler = next
        return () => {}
      },
      loadMessages: async () => [{ id: "user-1", role: "user", parts: [] }] as never,
      applyEvent: (messages, event) =>
        (event as { type: string }).type === "result"
          ? { messages, result }
          : { messages: [...messages, reply] as never },
      hasOpenSubmission: async () => true,
      loadSession: async () =>
        ({
          id: "session-1",
          characterId: "char-1",
          model: "ark-deepseek-v4.1-flash",
          providerOverride: "deepseek",
          projectId: "proj-1",
        }) as never,
      recordUsage,
    })
    await Promise.resolve()

    handler?.({ type: "event", sessionId: "session-1", event: { type: "assistant" } as never })
    handler?.({
      type: "event",
      sessionId: "session-1",
      turnId: "turn-1",
      event: { type: "result" } as never,
    } as ClaudeEvent)
    for (let tick = 0; tick < 20 && recordUsage.mock.calls.length === 0; tick += 1) {
      await Promise.resolve()
    }

    expect(recordUsage).toHaveBeenCalledTimes(1)
    expect(recordUsage).toHaveBeenCalledWith({
      sessionId: "session-1",
      messageId: "assistant-7",
      characterId: "char-1",
      model: "ark-deepseek-v4.1-flash",
      providerId: "deepseek",
      projectId: "proj-1",
      turnId: "turn-1",
      result,
    })
    stop()
  })

  describe("the deployment and the reply a turn belongs to", () => {
    const priorReply = {
      id: "assistant-prior",
      role: "assistant",
      parts: [{ type: "text", text: "earlier" }],
      metadata: { sdkUsage: { costUsd: 0.5 } },
    }
    const history = [
      { id: "user-1", role: "user", parts: [{ type: "text", text: "one" }] },
      priorReply,
      { id: "user-2", role: "user", parts: [{ type: "text", text: "two" }] },
    ]
    const usage = { input_tokens: 10, output_tokens: 2 }

    async function run(frames: ClaudeEvent[]) {
      let handler: ((event: ClaudeEvent) => void) | undefined
      const recordUsage = jest.fn(async () => null)
      const persisted: unknown[][] = []
      let settled!: () => void
      const done = new Promise<void>((resolve) => (settled = resolve))
      const stop = startWorkSubmissionTerminalEvents({
        subscribe: async (next) => {
          handler = next
          return () => {}
        },
        loadMessages: async () => structuredClone(history) as never,
        persistMessages: (async (_id: string, messages: unknown[]) => {
          persisted.push(messages)
        }) as never,
        hasOpenSubmission: async () => true,
        loadSession: async () =>
          ({ id: "session-1", model: "stale-model", providerOverride: "stale" }) as never,
        loadLastSend: async (_sessionId, turnId) =>
          ({
            content: "two",
            attemptIndex: 0,
            options: { provider: "openai", model: "gpt-4o", turnId, traceId: "trace-1" },
          }) as never,
        recordUsage: recordUsage as never,
        settleSession: async (_sessionId, input) => {
          await input.writeTranscript?.()
          settled()
          return true
        },
      })
      await Promise.resolve()
      frames.forEach((frame) => handler?.(frame))
      await done
      stop()
      return { recordUsage, messages: persisted.at(-1) as (typeof priorReply)[] }
    }
    const frame = (event: Record<string, unknown>) =>
      ({ type: "event", sessionId: "session-1", turnId: "turn-1", event }) as unknown as ClaudeEvent
    const answer = [
      frame({
        type: "assistant",
        uuid: "reply-frame",
        message: { id: "m1", role: "assistant", content: [{ type: "text", text: "hi" }] },
      }),
      frame({
        type: "result",
        subtype: "success",
        uuid: "result-1",
        duration_ms: 40,
        usage,
        served_by: { provider_id: "openai", model_id: "gpt-4o-2024-08-06" },
      }),
      { type: "session_ended", sessionId: "session-1", turnId: "turn-1" } as ClaudeEvent,
    ]

    beforeEach(() => {
      jest.mocked(recordProviderOutcome).mockClear()
      __resetClaimedTurnUsageForTesting()
    })

    it("files a dated answer under the deployment the Host sent the turn to", async () => {
      const { recordUsage, messages } = await run(answer)

      const reply = messages.at(-1)!
      expect(reply.id).not.toBe("assistant-prior")
      expect(reply.metadata).toMatchObject({
        run: {
          providerId: "openai",
          modelId: "gpt-4o",
          reportedModelId: "gpt-4o-2024-08-06",
        },
      })
      expect((reply.metadata as unknown as { run: object }).run).not.toHaveProperty("fallback")
      expect(recordUsage).toHaveBeenCalledTimes(1)
      expect(recordUsage).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: reply.id, providerId: "openai", model: "gpt-4o" })
      )
      expect(recordProviderOutcome).toHaveBeenCalledTimes(1)
      expect(recordProviderOutcome).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: "openai",
          modelId: "gpt-4o",
          ok: true,
          latencyMs: 40,
          traceId: "trace-1",
        })
      )
    })

    it("leaves the outcome to whoever claimed it", async () => {
      claimTurnOutcome("session-1", "turn-1")
      await run(answer)
      expect(recordProviderOutcome).not.toHaveBeenCalled()
    })

    it("changes nothing of the previous reply when the turn failed before it wrote one", async () => {
      const { recordUsage, messages } = await run([
        frame({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          uuid: "result-1",
          usage,
          served_by: { provider_id: "openai", model_id: "gpt-4o" },
        }),
        {
          type: "session_ended",
          sessionId: "session-1",
          turnId: "turn-1",
          error: "upstream unavailable",
          httpStatus: 503,
        } as ClaudeEvent,
      ])

      expect(messages).toEqual(history)
      // What the failed request spent has a row of its own.
      expect(recordUsage).toHaveBeenCalledTimes(1)
      expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({ messageId: "result-1" }))
      expect(recordProviderOutcome).toHaveBeenCalledTimes(1)
      expect(recordProviderOutcome).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: "openai",
          modelId: "gpt-4o",
          ok: false,
          errorClass: "server-error",
        })
      )
    })

    it("holds a member's usage cap against no provider", async () => {
      await run([
        {
          type: "session_ended",
          sessionId: "session-1",
          turnId: "turn-1",
          error: "cap",
          code: "member_usage_cap_reached",
          httpStatus: 429,
        } as ClaudeEvent,
      ])
      expect(recordProviderOutcome).not.toHaveBeenCalled()
    })
  })

  it("leaves a turn a headless caller claimed, and survives a failed usage write", async () => {
    __resetClaimedTurnUsageForTesting()
    claimTurnUsage("session-1", "turn-claimed")
    let handler: ((event: ClaudeEvent) => void) | undefined
    const reply = { id: "assistant-1", role: "assistant", parts: [] }
    const recordUsage = jest.fn(async () => {
      throw new Error("disk full")
    })
    const onError = jest.fn()
    const settleSession = jest.fn(async () => true)
    const stop = startWorkSubmissionTerminalEvents({
      subscribe: async (next) => {
        handler = next
        return () => {}
      },
      loadMessages: async () => [reply] as never,
      applyEvent: (messages) => ({ messages, result: { type: "result" } as never }),
      hasOpenSubmission: async () => true,
      loadSession: async () => undefined,
      recordUsage,
      settleSession,
      onError,
    })
    await Promise.resolve()

    const frame = (turnId: string) =>
      ({
        type: "event",
        sessionId: "session-1",
        turnId,
        event: { type: "result" },
      }) as unknown as ClaudeEvent
    handler?.(frame("turn-claimed"))
    handler?.(frame("turn-open"))
    handler?.({ type: "session_ended", sessionId: "session-1" })
    for (let tick = 0; tick < 30 && settleSession.mock.calls.length === 0; tick += 1) {
      await Promise.resolve()
    }

    expect(recordUsage).toHaveBeenCalledTimes(1)
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "assistant-1", turnId: "turn-open" })
    )
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "disk full" }))
    expect(settleSession).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({ outcome: "completed" })
    )
    __resetClaimedTurnUsageForTesting()
    stop()
  })

  it("ignores SDK frames from sessions with no open work submission", async () => {
    let handler: ((event: ClaudeEvent) => void) | undefined
    const loadMessages = jest.fn(async () => [])
    const applyEvent = jest.fn(() => ({ messages: [] }))
    const stop = startWorkSubmissionTerminalEvents({
      subscribe: async (next) => {
        handler = next
        return () => {}
      },
      hasOpenSubmission: async () => false,
      loadMessages,
      applyEvent,
    })
    await Promise.resolve()

    handler?.({ type: "event", sessionId: "scheduler-1", event: { type: "assistant" } as never })
    await flushEvents()

    expect(loadMessages).not.toHaveBeenCalled()
    expect(applyEvent).not.toHaveBeenCalled()
    stop()
  })

  it("defers to the interactive pipeline so routing fallback can decide settlement", async () => {
    let handler: ((event: ClaudeEvent) => void) | undefined
    const settleSession = jest.fn(async () => true)
    const unregister = registerInteractiveWorkSubmissionEvents()
    const stop = startWorkSubmissionTerminalEvents({
      subscribe: async (next) => {
        handler = next
        return () => {}
      },
      settleSession,
    })
    await Promise.resolve()

    handler?.({ type: "session_ended", sessionId: "session-1" })
    await Promise.resolve()
    expect(settleSession).not.toHaveBeenCalled()

    unregister()
    handler?.({ type: "session_ended", sessionId: "session-1" })
    await flushEvents()
    expect(settleSession).toHaveBeenCalledWith("session-1", { outcome: "completed" })
    stop()
  })

  it("fails every dispatched row when the sidecar exits without an interactive owner", async () => {
    let handler: ((event: ClaudeEvent) => void) | undefined
    const settleSubmission = jest.fn(async () => true)
    const stop = startWorkSubmissionTerminalEvents({
      subscribe: async (next) => {
        handler = next
        return () => {}
      },
      listDispatched: async () =>
        [
          { id: "submission-1", sessionId: "session-1" },
          { id: "submission-2", sessionId: "session-2" },
          { id: "submission-3", sessionId: "session-3" },
        ] as never,
      loadMessages: async () => [],
      settleSubmission,
    })
    await Promise.resolve()

    // The turn of session-3 waits for the next process.
    handler?.({ type: "sidecar_exited", waitingSessionIds: ["session-3"] })
    for (let attempt = 0; attempt < 20 && settleSubmission.mock.calls.length < 2; attempt += 1) {
      await Promise.resolve()
    }

    expect(settleSubmission).toHaveBeenCalledTimes(2)
    expect(settleSubmission).toHaveBeenCalledWith(
      expect.objectContaining({
        submissionId: "submission-1",
        outcome: "failed",
        errorCode: "sidecar_exit",
        writeTranscript: expect.any(Function),
      })
    )
    stop()
  })

  it("unsubscribes a listener that resolves after teardown", async () => {
    let resolveSubscribe: ((stop: Unsubscribe) => void) | undefined
    const transportStop = jest.fn()
    const stop = startWorkSubmissionTerminalEvents({
      subscribe: () =>
        new Promise((resolve) => {
          resolveSubscribe = resolve
        }),
    })

    stop()
    resolveSubscribe?.(transportStop)
    await Promise.resolve()

    expect(transportStop).toHaveBeenCalledTimes(1)
  })

  it("does not announce readiness after teardown wins the subscribe race", async () => {
    let resolveSubscribe: ((stop: Unsubscribe) => void) | undefined
    const onReady = jest.fn()
    const stop = startWorkSubmissionTerminalEvents({
      subscribe: () =>
        new Promise((resolve) => {
          resolveSubscribe = resolve
        }),
      onReady,
    })

    stop()
    resolveSubscribe?.(() => {})
    await Promise.resolve()

    expect(onReady).not.toHaveBeenCalled()
  })

  it("reports and retries a failed transport subscription", async () => {
    jest.useFakeTimers()
    const onError = jest.fn()
    const onReady = jest.fn()
    const subscribe = jest
      .fn()
      .mockRejectedValueOnce(new Error("transport unavailable"))
      .mockResolvedValueOnce(() => {})
    const stop = startWorkSubmissionTerminalEvents({ subscribe, onError, onReady, retryMs: 10 })

    await flushEvents()
    expect(onError).toHaveBeenCalledWith(expect.any(Error))
    expect(onReady).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(10)
    expect(subscribe).toHaveBeenCalledTimes(2)
    expect(onReady).toHaveBeenCalledTimes(1)

    stop()
    jest.useRealTimers()
  })
})

it("settles structured provider refusals with the code and cap reset", async () => {
  let handler: ((event: ClaudeEvent) => void) | undefined
  const settleSession = jest.fn(async () => true)
  const stop = startWorkSubmissionTerminalEvents({
    subscribe: async (next) => {
      handler = next
      return () => {}
    },
    settleSession,
  })
  await Promise.resolve()
  handler?.({
    type: "session_ended",
    sessionId: "person-session",
    error: "cap",
    code: "member_usage_cap_reached",
    resetAt: 123,
    httpStatus: 429,
  })
  for (let tick = 0; tick < 30; tick += 1) await Promise.resolve()
  expect(settleSession).toHaveBeenCalledWith("person-session", {
    outcome: "failed",
    errorCode: "member_usage_cap_reached",
    resetAt: 123,
  })
  stop()
})

it("writes a real reply and terminal settlement only into the person account database", async () => {
  const { webcrypto } = await import("node:crypto")
  if (!globalThis.crypto?.subtle)
    Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true })
  const { activateAccountDatabase, clearAccountDatabaseSelection, __resetDbForTesting, getDb } =
    await import("@/lib/db/schema")
  const { AccountContentCipher, activateAccountContentCipher } =
    await import("@/lib/accounts/content-cipher")
  const { acceptChatTurn, settleChatTurnForSession } = await import("./chat-adapter")
  const { listMessages } = await import("@/lib/db/messages")
  const { initializePersonChat } = await import("@/lib/headless/person-chat")
  initializePersonChat("person-brain", { COGNIA_PERSON_CHAT: "tool-less" })
  activateAccountDatabase("pb_chat_test", "local-host")
  activateAccountContentCipher(
    await AccountContentCipher.createForTesting("pb_chat_test", getDb().name)
  )
  await getDb().delete()
  __resetDbForTesting()
  const deps = {
    resolveScope: () => ({ accountId: "pb_chat_test", runtimeTargetId: "local-host" }),
    loadKey: async () => new Uint8Array(32).fill(5),
  }
  await getDb().sessions.put({ id: "person-session", title: "Chat", createdAt: 1, updatedAt: 1 })
  await acceptChatTurn(
    {
      sessionId: "person-session",
      runId: "person-run",
      messageId: "user",
      content: "hello",
      visibleMessageIds: ["user"],
    },
    deps
  )
  let handler: ((event: ClaudeEvent) => void) | undefined
  let finish!: () => void
  let fail!: (error: unknown) => void
  const finished = new Promise<void>((resolve, reject) => {
    finish = resolve
    fail = reject
  })
  const stop = startWorkSubmissionTerminalEvents({
    subscribe: async (next) => {
      handler = next
      return () => {}
    },
    settleSession: async (id, input) => {
      const result = await settleChatTurnForSession(id, input, deps)
      finish()
      return result
    },
    onError: fail,
  })
  try {
    await Promise.resolve()
    handler?.({
      type: "event",
      sessionId: "person-session",
      event: {
        type: "assistant",
        message: {
          id: "reply",
          role: "assistant",
          content: [{ type: "text", text: "partition reply" }],
        },
      } as never,
    })
    handler?.({
      type: "event",
      sessionId: "person-session",
      event: {
        type: "result",
        subtype: "success",
        usage: { input_tokens: 12, output_tokens: 7 },
        total_cost_usd: 0.001,
        duration_ms: 900,
      } as never,
    })
    handler?.({ type: "session_ended", sessionId: "person-session" })
    await finished
    expect(await listMessages("person-session")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          parts: expect.arrayContaining([
            expect.objectContaining({ type: "text", text: "partition reply" }),
          ]),
        }),
      ])
    )
    expect(await getDb().workSubmissions.get("work:person-run")).toMatchObject({
      dispatchState: "settled",
      terminalOutcome: "completed",
    })
    // The member's usage lands beside the member's transcript.
    expect(
      await getDb().sessionUsage.where("sessionId").equals("person-session").toArray()
    ).toEqual([expect.objectContaining({ inputTokens: 12, outputTokens: 7 })])
    activateAccountDatabase("pb_other_chat_test", "local-host")
    activateAccountContentCipher(
      await AccountContentCipher.createForTesting("pb_other_chat_test", getDb().name)
    )
    expect(await listMessages("person-session")).toEqual([])
    expect(await getDb().sessionUsage.count()).toBe(0)
    await getDb().delete()
  } finally {
    stop()
    activateAccountDatabase("pb_chat_test", "local-host")
    await getDb().delete()
    clearAccountDatabaseSelection()
    __resetDbForTesting()
    initializePersonChat("brain", {})
  }
}, 30_000)

it("starts a member's queued tool-less turn only once the running turn has settled", async () => {
  const { initializePersonChat } = await import("@/lib/headless/person-chat")
  const personChat = await import("@/lib/ai/agent/execution/person-chat-turn")
  initializePersonChat("person-brain", { COGNIA_PERSON_CHAT: "tool-less" })
  let handler: ((event: ClaudeEvent) => void) | undefined
  let settled!: () => void
  const settleSession = jest.fn(
    () =>
      new Promise<boolean>((resolve) => {
        settled = () => resolve(true)
      })
  )
  const stop = startWorkSubmissionTerminalEvents({
    subscribe: async (next) => {
      handler = next
      return () => {}
    },
    settleSession,
  })
  try {
    await Promise.resolve()
    const running = personChat.admitPersonChatTurn("queued-session", async () => {})
    const next = jest.fn(async () => {})
    const queued = personChat.admitPersonChatTurn("queued-session", next)
    await running.started
    handler?.({ type: "session_ended", sessionId: "queued-session" })
    for (let tick = 0; tick < 30 && settleSession.mock.calls.length === 0; tick += 1)
      await Promise.resolve()
    expect(settleSession).toHaveBeenCalledTimes(1)
    // The reply is not in the history yet: the next turn would read without it.
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve()
    expect(next).not.toHaveBeenCalled()
    settled()
    await queued.started
    expect(next).toHaveBeenCalledTimes(1)
  } finally {
    stop()
    personChat.endAllPersonChatTurns()
    initializePersonChat("brain", {})
  }
})

it("frees a member's queued tool-less turns when the sidecar exits", async () => {
  const { initializePersonChat } = await import("@/lib/headless/person-chat")
  const personChat = await import("@/lib/ai/agent/execution/person-chat-turn")
  initializePersonChat("person-brain", { COGNIA_PERSON_CHAT: "tool-less" })
  let handler: ((event: ClaudeEvent) => void) | undefined
  const stop = startWorkSubmissionTerminalEvents({
    subscribe: async (next) => {
      handler = next
      return () => {}
    },
    listDispatched: async () => [],
    loadMessages: async () => [],
    settleSubmission: async () => true,
  })
  try {
    await Promise.resolve()
    personChat.admitPersonChatTurn("exited-session", async () => {})
    const next = jest.fn(async () => {})
    const queued = personChat.admitPersonChatTurn("exited-session", next)
    personChat.admitPersonChatTurn("waiting-session", async () => {})
    const later = jest.fn(async () => {})
    personChat.admitPersonChatTurn("waiting-session", later)
    await Promise.resolve()
    handler?.({ type: "sidecar_exited", waitingSessionIds: ["waiting-session"] })
    await queued.started
    expect(next).toHaveBeenCalledTimes(1)
    expect(later).not.toHaveBeenCalled()
  } finally {
    stop()
    initializePersonChat("brain", {})
  }
})

it("persists marked assistant and tool-bearing output on the headless HostState event path", async () => {
  const { createRecreatedDbTestFixture } = await import("@/lib/db/test-fixture")
  const { getDb } = await import("@/lib/db/schema")
  const { startToolExecutionRun, bindToolCallRun, LOCAL_PERSON_RUN } =
    await import("@/lib/execution/acting-authority")
  const { admitPersonalCredential } = await import("@/lib/execution/personal-credential")
  const fixture = createRecreatedDbTestFixture()
  await fixture.initialize()
  let stop = () => {}
  try {
    const run = await startToolExecutionRun("headless-marked", {
      localAuthorization:
        LOCAL_PERSON_RUN as typeof import("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
    })
    expect(
      await admitPersonalCredential(
        { executionRunId: run.id },
        { source: "google-docs", person: { kind: "local-person" } }
      )
    ).toMatchObject({ ok: true })
    bindToolCallRun("headless-marked", run.id, run.id, "attempt")
    let handler: ((event: ClaudeEvent) => void) | undefined
    let settled!: () => void
    let failed!: (error: unknown) => void
    const done = new Promise<void>((resolve, reject) => {
      settled = resolve
      failed = reject
    })
    stop = startWorkSubmissionTerminalEvents({
      subscribe: async (next) => {
        handler = next
        return () => {}
      },
      hasOpenSubmission: async () => true,
      applyEvent: (messages) => ({
        messages: [
          ...messages,
          {
            id: "headless-private-reply",
            role: "assistant",
            parts: [
              { type: "text", text: "private result" },
              {
                type: "dynamic-tool",
                toolName: "read",
                toolCallId: "read-private",
                state: "output-available",
                input: {},
                output: "private tool result",
              },
            ],
          },
        ],
      }),
      settleSession: async (_sessionId, input) => {
        await input.writeTranscript?.()
        settled()
        return true
      },
      onError: failed,
    })
    await Promise.resolve()
    handler?.({
      type: "event",
      sessionId: "headless-marked",
      turnId: run.id,
      attemptId: "attempt",
      event: { type: "assistant" },
    } as never)
    handler?.({ type: "session_ended", sessionId: "headless-marked" })
    await done
    expect((await getDb().messages.get("headless-private-reply"))?.metadata).toMatchObject({
      personalMarks: [
        expect.objectContaining({ person: { kind: "local-person" }, source: "google-docs" }),
      ],
    })
  } finally {
    stop()
    await fixture.dispose()
  }
})
