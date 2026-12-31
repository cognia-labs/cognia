const mockEgressTaint = jest.fn(async (..._args: unknown[]) => ({
  verified: true,
  marks: [] as unknown[],
}))
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  readRunPersonalTaint: (...args: unknown[]) => mockEgressTaint(...args),
}))
/**
 * Co-located unit test for `runAndCaptureAssistantReply`. Mocks the Tauri
 * IPC layer so we can drive synthetic event sequences and assert the
 * wrapper resolves / rejects correctly. The wrapper itself is pure — no
 * timers other than its watchdog, which we keep on (with a low
 * `timeoutMs` per case) to also exercise the timeout path.
 */

import { runAndCaptureAssistantReply } from "./run-and-capture"
import { type CaptureStreamEvent, RunAndCaptureError } from "./capture-types"
import {
  hasCaptureResponder,
  __resetApprovalRegistryForTesting,
} from "@/lib/ai/agent/execution/hitl/approval-registry"
import {
  __resetCapturedTurnsForTesting,
  capturedTurnOf,
} from "@/lib/policy/action-review/captured-turns"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { approveTool } from "@/lib/ai/agent/execution/sidecar-client"
import type { ClaudeEvent, PermissionRequestEvent } from "@cognia/agent-config-types"
import { PLUGIN_INTERCEPTOR_REFUSED } from "@cognia/agent-config-types/plugin-interception"
import {
  registerChatMiddleware,
  __resetChatMiddlewareRegistryForTesting,
} from "@cognia/plugin-contract/lib/claude/chat-middleware/registry"
import {
  registerInterceptor,
  __resetInterceptorRegistryForTesting,
} from "@/lib/plugin/interceptors"
import {
  setChatMiddlewareExecutionEnabled,
  __resetChatMiddlewareFlagForTesting,
} from "@/lib/plugin/messaging/chat-middleware/feature-flag"
import { getExecutionBroker, __resetExecutionBrokerForTesting } from "@/lib/execution/broker"
import { isTurnOutcomeClaimed } from "@/lib/usage/claimed-turn-usage"

const beginProviderAttemptMock = jest.fn()
const attemptMock = { succeeded: jest.fn(), failed: jest.fn() }
jest.mock("@/lib/claude/provider-telemetry", () => ({
  ...jest.requireActual("@/lib/claude/provider-telemetry"),
  beginProviderAttempt: (...args: unknown[]) => {
    beginProviderAttemptMock(...args)
    return attemptMock
  },
}))

// ── Mock the IPC layer the wrapper depends on ─────────────────────────────
// `onClaudeMessage` returns the unlistener; we capture the handler so the
// test can dispatch synthetic events.

let captured: ((evt: ClaudeEvent) => void) | null = null
const sendPromptMock = jest.fn<Promise<void>, [string, unknown, unknown?, unknown?]>(
  async () => undefined
)
const interruptSessionMock = jest.fn<Promise<void>, [string]>(async () => undefined)
const approveToolMock = jest.fn<Promise<void>, Parameters<typeof approveTool>>(
  async () => undefined
)
const toolResultDecisionMock = jest.fn<Promise<void>, [string, string, unknown?]>(
  async () => undefined
)
const unlistenMock = jest.fn()
const onClaudeMessageMock = jest.fn(async (handler: (evt: ClaudeEvent) => void) => {
  captured = handler
  return unlistenMock
})

const preToolUseMock = jest.fn(async () => ({ action: "allow" }))
const postToolUseMock = jest.fn(async () => ({}))
jest.mock("@/lib/plugin/messaging/agent-hook-dispatch", () => ({
  dispatchPreToolUse: (...args: unknown[]) => (preToolUseMock as jest.Mock)(...args),
  dispatchPostToolUse: (...args: unknown[]) => (postToolUseMock as jest.Mock)(...args),
}))

const answerWithOutboundPolicyMock = jest.fn()
const recordOutboundShadowMock = jest.fn(async (..._args: unknown[]) => {})
jest.mock("@/lib/policy/action-review/plan-tool-call", () => ({
  answerWithOutboundPolicy: (...args: unknown[]) => answerWithOutboundPolicyMock(...args),
  recordOutboundShadowObservation: (...args: unknown[]) => recordOutboundShadowMock(...args),
}))

const subscribeAgentEventsMock = jest.fn()
const subscribeRouteMock = jest.fn()
const interruptRouteMock = jest.fn()
const settleRouteMock = jest.fn()
jest.mock("@/lib/ai/agent/execution/execution-route", () => ({
  ...jest.requireActual("@/lib/ai/agent/execution/execution-route"),
  settleSessionExecutionRoute: (...args: unknown[]) => settleRouteMock(...args),
}))
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  // A delivery hint is forwarded only when given, so the many three-argument
  // call assertions keep describing the default send.
  sendPrompt: (sessionId: string, prompt: unknown, options?: unknown, delivery?: unknown) =>
    delivery === undefined
      ? sendPromptMock(sessionId, prompt, options)
      : sendPromptMock(sessionId, prompt, options, delivery),
  interruptSession: (sessionId: string, options?: { route?: unknown }) => {
    interruptRouteMock(options?.route)
    return interruptSessionMock(sessionId)
  },
  onClaudeMessage: (handler: (evt: ClaudeEvent) => void, route?: unknown) => {
    subscribeRouteMock(route)
    return onClaudeMessageMock(handler)
  },
  approveTool: (...args: Parameters<typeof approveTool>) => approveToolMock(...args),
  toolResultDecision: (s: string, r: string, u?: unknown) => toolResultDecisionMock(s, r, u),
  subscribeAgentEvents: (cb: (e: unknown) => void) => subscribeAgentEventsMock(cb),
}))

beforeEach(() => {
  // Interceptor registrations are module-global; leaking one turns every
  // later test in this file into a middleware test.
  __resetInterceptorRegistryForTesting()
  __resetApprovalRegistryForTesting()
  __resetCapturedTurnsForTesting()
  captured = null
  beginProviderAttemptMock.mockClear()
  attemptMock.succeeded.mockClear()
  attemptMock.failed.mockClear()
  preToolUseMock.mockReset().mockResolvedValue({ action: "allow" })
  postToolUseMock.mockReset().mockResolvedValue({})
  // A cancelled pre-send case can leave a one-shot implementation unused.
  // Reset its queue so the next proof test cannot inherit another send's fate.
  sendPromptMock.mockReset().mockResolvedValue(undefined)
  interruptSessionMock.mockClear()
  approveToolMock.mockClear()
  toolResultDecisionMock.mockClear()
  unlistenMock.mockClear()
  onClaudeMessageMock.mockReset().mockImplementation(async (handler) => {
    captured = handler
    return unlistenMock
  })
  __resetChatMiddlewareRegistryForTesting()
  __resetChatMiddlewareFlagForTesting()
})

// Spin the microtask queue until the IPC subscription lands (the middleware
// chain adds an extra async hop before `captureAssistantReplyCore` subscribes).
async function flushUntilSubscribed(): Promise<void> {
  for (let i = 0; i < 100 && !captured; i++) {
    await Promise.resolve()
  }
}

async function waitForCapturePhase(phase: Promise<void>, capture: Promise<unknown>): Promise<void> {
  await Promise.race([
    phase,
    capture.then(() => {
      throw new Error("Capture completed before mocked IPC admission")
    }),
  ])
}

// Drain a handful of microtasks — used after subscription to let the
// `onClaudeMessage(...).then(...)` continuation dispatch `sendPrompt`.
async function flushMicrotasks(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) {
    await Promise.resolve()
  }
}

// Helper: dispatch a synthetic event to the captured handler.
const fire = (evt: ClaudeEvent) => {
  if (!captured) throw new Error("no handler captured — onClaudeMessage not called yet")
  captured(evt)
}

const SESSION = "ses_test"
const sessionDisposed = (turnId: string): ClaudeEvent =>
  ({ type: "session_disposed", sessionId: SESSION, turnId }) as unknown as ClaudeEvent

const assistantEvent = (text: string, opts?: { uuid?: string; messageId?: string }): ClaudeEvent =>
  ({
    type: "event",
    sessionId: SESSION,
    event: {
      type: "assistant",
      uuid: opts?.uuid ?? "uuid-asst-1",
      session_id: SESSION,
      message: {
        id: opts?.messageId ?? "m-1",
        role: "assistant",
        content: [{ type: "text", text }],
      },
    },
  }) as unknown as ClaudeEvent

const sessionEnded = (opts?: {
  error?: string
  code?: string
  resultText?: string
  httpStatus?: number
  retryAfterMs?: number
}): ClaudeEvent => ({
  type: "session_ended",
  sessionId: SESSION,
  error: opts?.error,
  code: opts?.code,
  ...(opts?.httpStatus !== undefined ? { httpStatus: opts.httpStatus } : {}),
  ...(opts?.retryAfterMs !== undefined ? { retryAfterMs: opts.retryAfterMs } : {}),
  result: opts?.resultText
    ? {
        type: "result",
        subtype: "success",
        duration_ms: 1,
        is_error: false,
        result: opts.resultText,
        uuid: "uuid-result-1",
        session_id: SESSION,
      }
    : undefined,
})

describe("the outcome of a captured turn's provider", () => {
  const options = {
    provider: "openai",
    model: "gpt-4o",
    turnId: "turn-outcome",
    traceId: "trace-1",
    spanId: "span-1",
  }

  it("is recorded once under the deployment that was asked, and claimed before the send", async () => {
    let claimedAtSend = false
    sendPromptMock.mockImplementationOnce(async () => {
      claimedAtSend = isTurnOutcomeClaimed(SESSION, "turn-outcome")
    })
    const promise = runAndCaptureAssistantReply(SESSION, "hi", options, {
      timeoutMs: 1_000,
      execution: { kind: "connector", label: "bot" },
    })
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire(assistantEvent("done"))
    fire(sessionEnded({ resultText: "done" }))
    await promise

    // The chat runtime sees the same events and leaves a claimed turn alone.
    expect(claimedAtSend).toBe(true)
    expect(beginProviderAttemptMock).toHaveBeenCalledTimes(1)
    expect(beginProviderAttemptMock).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "openai",
        modelId: "gpt-4o",
        sessionId: SESSION,
        traceId: "trace-1",
        parentSpanId: "span-1",
        surface: "connector",
      })
    )
    expect(attemptMock.succeeded).toHaveBeenCalledTimes(1)
    expect(attemptMock.failed).not.toHaveBeenCalled()
  })

  it("says what the provider failed with", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", options, { timeoutMs: 1_000 })
    promise.catch(() => {})
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire(sessionEnded({ error: "upstream unavailable", httpStatus: 503 }))
    await expect(promise).rejects.toThrow("upstream unavailable")

    expect(attemptMock.succeeded).not.toHaveBeenCalled()
    expect(attemptMock.failed).toHaveBeenCalledTimes(1)
    expect(attemptMock.failed).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "provider", errorClass: "server-error", httpStatus: 503 })
    )
  })

  it("holds neither a stop nor a plugin's refusal against the provider", async () => {
    const abort = new AbortController()
    const stopped = runAndCaptureAssistantReply(SESSION, "hi", options, {
      timeoutMs: 1_000,
      signal: abort.signal,
    })
    stopped.catch(() => {})
    await flushUntilSubscribed()
    await flushMicrotasks()
    abort.abort()
    fire(sessionEnded({}))
    await expect(stopped).rejects.toMatchObject({ code: "aborted" })
    expect(attemptMock.failed).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "ended" }))

    captured = null
    const refused = runAndCaptureAssistantReply(SESSION, "hi", options, { timeoutMs: 1_000 })
    refused.catch(() => {})
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire(sessionEnded({ error: "blocked", code: PLUGIN_INTERCEPTOR_REFUSED }))
    await expect(refused).rejects.toMatchObject({ code: "policy_refused" })
    expect(attemptMock.failed).toHaveBeenCalledTimes(2)
    expect(attemptMock.failed).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "ended" }))
  })
})

describe("runAndCaptureAssistantReply", () => {
  it.each(["file", "image"])(
    "accepts a valid %s-only SDK reply without mocking capture",
    async (type) => {
      const promise = runAndCaptureAssistantReply(SESSION, "Draw", undefined, { timeoutMs: 1_000 })
      await flushUntilSubscribed()
      await flushMicrotasks()
      fire({
        type: "event",
        sessionId: SESSION,
        event: {
          type: "assistant",
          uuid: "media-reply",
          message: {
            id: "media",
            role: "assistant",
            content: [
              {
                type,
                source: {
                  type: "base64",
                  media_type: "image/gif",
                  data: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
                },
              },
            ],
          },
        },
      } as unknown as ClaudeEvent)
      fire(sessionEnded())
      await expect(promise).resolves.toMatchObject({ text: "", messageId: "media-reply" })
    }
  )

  it.each([
    { type: "file", source: { type: "base64", media_type: "image/png", data: "" } },
    { type: "image", source: { type: "base64", media_type: "image/png" } },
    { type: "file", url: "", media_type: "application/pdf" },
    { type: "file", url: "data:image/png;base64,", media_type: "image/png" },
    { type: "image", url: "data:image/png;base64", media_type: "image/png" },
  ])("does not accept malformed media as a successful reply: %j", async (block) => {
    const promise = runAndCaptureAssistantReply(SESSION, "Draw", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "assistant",
        uuid: "invalid-media",
        message: { id: "media", role: "assistant", content: [block] },
      },
    } as unknown as ClaudeEvent)
    fire(sessionEnded())
    await expect(promise).rejects.toMatchObject({ code: "no_assistant_text" })
  })

  it.each([false, true])(
    "rechecks replaced SDK media (another message retains media: %s)",
    async (keepOther) => {
      const promise = runAndCaptureAssistantReply(SESSION, "Draw", undefined, { timeoutMs: 1_000 })
      await flushUntilSubscribed()
      await flushMicrotasks()
      const snapshot = (id: string, content: unknown[]) =>
        fire({
          type: "event",
          sessionId: SESSION,
          event: { type: "assistant", uuid: id, message: { id, role: "assistant", content } },
        } as ClaudeEvent)
      const image = {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/gif",
          data: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
        },
      }
      snapshot("replaced", [image])
      if (keepOther) snapshot("retained", [image])
      snapshot("replaced", [{ ...image, source: { ...image.source, data: "" } }])
      fire(sessionEnded())
      if (keepOther) await expect(promise).resolves.toMatchObject({ text: "" })
      else await expect(promise).rejects.toMatchObject({ code: "no_assistant_text" })
    }
  )
  it("forwards the logical user id and lossless SDK frames separately from attempt correlation", async () => {
    const onSdkEvent = jest.fn()
    const promise = runAndCaptureAssistantReply(
      SESSION,
      "hi",
      { turnId: "attempt" },
      { currentMessageId: "logical-user", onSdkEvent, timeoutMs: 1_000 }
    )
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire({ ...assistantEvent("old"), turnId: "old-attempt" } as ClaudeEvent)
    const reply = { ...assistantEvent("done"), turnId: "attempt" } as ClaudeEvent
    fire(reply)
    fire({ ...sessionEnded(), turnId: "attempt" } as ClaudeEvent)
    await promise
    expect(sendPromptMock).toHaveBeenCalledWith(
      SESSION,
      "hi",
      { turnId: "attempt" },
      expect.objectContaining({ messageId: "logical-user" })
    )
    expect(onSdkEvent).toHaveBeenCalledTimes(1)
    expect(onSdkEvent).toHaveBeenCalledWith((reply as { event: unknown }).event)
  })
  it("forwards the final source validator to IPC admission", async () => {
    const beforeSend = jest.fn(async () => undefined)
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      beforeSend,
    })
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(sendPromptMock).toHaveBeenCalledWith(SESSION, "hi", expect.anything(), {
      beforeSend,
      signal: expect.any(AbortSignal),
      onDispatch: expect.any(Function),
      route: expect.objectContaining({ key: expect.any(String) }),
    })
  })
  it("observes an accepted send without treating the receipt as executor stop proof", async () => {
    const accepted = jest.fn()
    let stopped = false
    const capture = runAndCaptureAssistantReply(
      SESSION,
      "work",
      { turnId: "accepted-turn" },
      {
        timeoutMs: 1_000,
        onExecutorAccepted: accepted,
        onExecutorStarted: (proof) => {
          void proof.then(() => {
            stopped = true
          })
        },
      }
    )
    await flushUntilSubscribed()
    await flushMicrotasks(50)
    expect(accepted).toHaveBeenCalledWith(SESSION)
    expect(stopped).toBe(false)
    fire(assistantEvent("done"))
    fire({ ...sessionEnded(), turnId: "accepted-turn" } as ClaudeEvent)
    await capture
    // A turn can finish while its background tools are still writing.
    expect(stopped).toBe(false)
    fire({
      type: "session_disposed",
      sessionId: SESSION,
      turnId: "accepted-turn",
    } as unknown as ClaudeEvent)
    await flushMicrotasks()
    expect(stopped).toBe(true)
  })
  it("accepts disposal of the observed runtime loop after its turn id advanced, never a different loop", async () => {
    let stopped = false
    const capture = runAndCaptureAssistantReply(
      SESSION,
      "work",
      { turnId: "old-turn" },
      {
        timeoutMs: 1000,
        onExecutorStarted: (proof) => {
          void proof.then(() => {
            stopped = true
          })
        },
      }
    )
    await flushUntilSubscribed()
    await flushMicrotasks(50)
    fire({
      type: "executor_started",
      sessionId: SESSION,
      turnId: "old-turn",
      executorId: "loop",
    } as unknown as ClaudeEvent)
    fire(assistantEvent("done"))
    fire({ ...sessionEnded(), turnId: "old-turn" } as ClaudeEvent)
    await capture
    fire({
      type: "session_disposed",
      sessionId: SESSION,
      turnId: "later-turn",
      executorId: "other",
    } as unknown as ClaudeEvent)
    await flushMicrotasks()
    expect(stopped).toBe(false)
    fire({
      type: "session_disposed",
      sessionId: SESSION,
      turnId: "later-turn",
      executorId: "loop",
    } as unknown as ClaudeEvent)
    await flushMicrotasks()
    expect(stopped).toBe(true)
  })
  it("resolves with assembled text from the assistant event", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    // Wait for the subscribe to land (broker admission + the IPC `.then` add a
    // couple of microtask hops before `sendPrompt` is dispatched).
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire(assistantEvent("Hello, world!"))
    fire(sessionEnded())
    const result = await promise
    expect(result.text).toBe("Hello, world!")
    expect(result.messageId).toBe("uuid-asst-1")
    expect(sendPromptMock).toHaveBeenCalledTimes(1)
    // Every send is stamped with a turn id — the sidecar echoes it back so a
    // capture can tell its own events from a previous turn's leftovers.
    expect(sendPromptMock).toHaveBeenCalledWith(
      SESSION,
      "hi",
      { turnId: expect.any(String) },
      {
        signal: expect.any(AbortSignal),
        onDispatch: expect.any(Function),
        route: expect.objectContaining({ key: expect.any(String) }),
      }
    )
    expect(unlistenMock).toHaveBeenCalledTimes(1)
  })

  it("preserves a caller-frozen turn id instead of reminting at dispatch", async () => {
    const promise = runAndCaptureAssistantReply(
      SESSION,
      "hi",
      { turnId: "turn-frozen" },
      { timeoutMs: 1_000 }
    )
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(sendPromptMock).toHaveBeenCalledWith(
      SESSION,
      "hi",
      { turnId: "turn-frozen" },
      {
        signal: expect.any(AbortSignal),
        onDispatch: expect.any(Function),
        route: expect.objectContaining({ key: expect.any(String) }),
      }
    )
  })

  it("forwards a host-owned transcript so the send skips the app's transcript preparation", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      transcriptRuntime: "host-owned",
    })
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(sendPromptMock).toHaveBeenCalledWith(
      SESSION,
      "hi",
      { turnId: expect.any(String) },
      {
        transcriptRuntime: "host-owned",
        signal: expect.any(AbortSignal),
        onDispatch: expect.any(Function),
        route: expect.objectContaining({ key: expect.any(String) }),
      }
    )
  })

  it("retains the provider conversation snapshot from the terminal frame", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "next", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    const conversationSnapshot = [{ role: "user", content: "original" }]
    fire(assistantEvent("continued"))
    fire({ ...sessionEnded(), conversationSnapshot } as ClaudeEvent)
    await expect(promise).resolves.toEqual(expect.objectContaining({ conversationSnapshot }))
  })

  it("surfaces the SDK session id immediately as well as on the final result", async () => {
    const onSdkSessionId = jest.fn()
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onSdkSessionId,
    })
    await flushUntilSubscribed()
    fire({
      type: "sdk_session_id",
      sessionId: SESSION,
      sdkSessionId: "sdk-issued",
    } as unknown as ClaudeEvent)
    expect(onSdkSessionId).toHaveBeenCalledWith("sdk-issued")
    fire(assistantEvent("Hello"))
    fire(sessionEnded())

    await expect(promise).resolves.toEqual(expect.objectContaining({ sdkSessionId: "sdk-issued" }))
  })

  it("reports the last main-chain entry of the SDK conversation for a later fork", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    const frame = (event: Record<string, unknown>) =>
      fire({ type: "event", sessionId: SESSION, event } as unknown as ClaudeEvent)
    fire({
      type: "sdk_session_id",
      sessionId: SESSION,
      sdkSessionId: "sdk-issued",
    } as unknown as ClaudeEvent)
    frame({ type: "user", uuid: "prompt-echo", session_id: "sdk-issued", isReplay: true })
    frame({
      type: "assistant",
      uuid: "call-tool",
      session_id: "sdk-issued",
      message: { id: "m-1", role: "assistant", content: [{ type: "text", text: "Hello" }] },
    })
    frame({ type: "user", uuid: "tool-result", session_id: "sdk-issued", message: { content: [] } })
    // A subagent's side chain is not where the main conversation stands.
    frame({
      type: "assistant",
      uuid: "child-entry",
      session_id: "sdk-issued",
      parent_tool_use_id: "toolu-1",
      message: { id: "m-2", role: "assistant", content: [] },
    })
    fire(sessionEnded())

    await expect(promise).resolves.toEqual(
      expect.objectContaining({ sdkSessionId: "sdk-issued", sdkEntryId: "tool-result" })
    )
  })

  it("carries the last main-chain entry on an interrupted turn's partial", async () => {
    const ac = new AbortController()
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      signal: ac.signal,
      timeoutMs: 1_000,
    })
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire({
      type: "sdk_session_id",
      sessionId: SESSION,
      sdkSessionId: SESSION,
    } as unknown as ClaudeEvent)
    fire(assistantEvent("partial reply", { uuid: "entry-before-abort" }))
    ac.abort()
    await Promise.resolve()
    fire(sessionEnded())
    await expect(promise).rejects.toMatchObject({
      code: "aborted",
      partial: { sdkSessionId: SESSION, sdkEntryId: "entry-before-abort" },
    })
  })

  it("emits a usage stream event from an in-stream result message", async () => {
    const events: Array<{ type: string }> = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onEvent: (e) => events.push(e),
    })
    await flushUntilSubscribed()
    fire(assistantEvent("Hi"))
    // The native sidecar streams a `result` message (and a result-less
    // session_ended), so usage must come from this in-stream event.
    fire({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "result",
        subtype: "success",
        duration_ms: 1200,
        is_error: false,
        uuid: "uuid-result-1",
        session_id: SESSION,
        total_cost_usd: 0.42,
        usage: { input_tokens: 1000, output_tokens: 250 },
      },
    } as unknown as ClaudeEvent)
    fire(sessionEnded())
    await promise
    const usageEvent = events.find((e) => e.type === "usage") as
      { type: "usage"; usage: { totalCostUsd?: number; inputTokens?: number } } | undefined
    expect(usageEvent).toBeDefined()
    expect(usageEvent?.usage.totalCostUsd).toBe(0.42)
    expect(usageEvent?.usage.inputTokens).toBe(1000)
  })

  it.each(["error_max_turns", "error_max_budget_usd"])(
    "retains an empty budget stop (%s) instead of replacing it with no_assistant_text",
    async (subtype) => {
      const promise = runAndCaptureAssistantReply(SESSION, "research", undefined, {
        timeoutMs: 1_000,
      })
      await flushUntilSubscribed()
      fire({
        type: "event",
        sessionId: SESSION,
        event: { type: "result", subtype, is_error: true },
      } as unknown as ClaudeEvent)
      fire(sessionEnded())
      await expect(promise).resolves.toMatchObject({ text: "", resultSubtype: subtype })
    }
  )

  it("returns structured output from an in-stream SDK result without requiring prose", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    fire({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "result",
        subtype: "success",
        is_error: false,
        structured_output: { summary: "shipped" },
        uuid: "uuid-result-1",
        session_id: SESSION,
      },
    } as unknown as ClaudeEvent)
    fire(sessionEnded())

    await expect(promise).resolves.toMatchObject({
      text: "",
      structuredOutput: { summary: "shipped" },
      resultSubtype: "success",
    })
  })

  it("prefers structured output carried by the terminal result envelope", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    fire({
      type: "session_ended",
      sessionId: SESSION,
      result: {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "",
        structured_output: { summary: "terminal" },
        uuid: "uuid-result-2",
        session_id: SESSION,
      },
    } as unknown as ClaudeEvent)

    await expect(promise).resolves.toMatchObject({
      text: "",
      structuredOutput: { summary: "terminal" },
    })
  })

  it("emits a partial usage event from an assistant message's own usage", async () => {
    const events: Array<{ type: string; partial?: boolean; usage?: { inputTokens?: number } }> = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onEvent: (e) => events.push(e as never),
    })
    await flushUntilSubscribed()
    // An assistant message carrying per-call usage → a mid-run partial snapshot.
    fire({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "assistant",
        uuid: "uuid-asst-1",
        session_id: SESSION,
        message: {
          id: "m-1",
          role: "assistant",
          content: [{ type: "text", text: "streaming…" }],
          usage: { input_tokens: 120, output_tokens: 30 },
        },
      },
    } as unknown as ClaudeEvent)
    fire(sessionEnded())
    await promise
    const partial = events.find((e) => e.type === "usage" && e.partial === true)
    expect(partial).toBeDefined()
    expect(partial?.usage?.inputTokens).toBe(120)
  })

  it("falls back to result.result when assistant text is empty", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(sessionEnded({ resultText: "fallback text" }))
    const result = await promise
    expect(result.text).toBe("fallback text")
    expect(result.messageId).toBe("uuid-result-1")
  })

  it("ignores events from other sessions", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    // Other-session events must NOT contribute text
    fire({
      type: "event",
      sessionId: "other-session",
      event: {
        type: "assistant",
        uuid: "wrong-uuid",
        session_id: "other-session",
        message: { id: "m-x", role: "assistant", content: [{ type: "text", text: "WRONG" }] },
      },
    } as unknown as ClaudeEvent)
    fire(assistantEvent("right text"))
    fire(sessionEnded())
    const result = await promise
    expect(result.text).toBe("right text")
  })

  it("rejects when session_ended carries an error", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(sessionEnded({ error: "rate-limited" }))
    await expect(promise).rejects.toMatchObject({
      name: "RunAndCaptureError",
      code: "session_error",
      message: "rate-limited",
    })
    expect(unlistenMock).toHaveBeenCalledTimes(1)
  })

  it("hands what streamed before an error to the caller as partial", async () => {
    // A provider error after partial output used to reject with nothing, while
    // a ceiling returned the same partial text: the work that reached the
    // caller was lost on the explicit failure.
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire(assistantEvent("half of the findings"))
    const conversationSnapshot = [{ role: "assistant", content: "half of the findings" }]
    fire({
      ...(sessionEnded({ error: "socket hang up" }) as object),
      conversationSnapshot,
    } as unknown as ClaudeEvent)
    await expect(promise).rejects.toMatchObject({
      code: "session_error",
      partial: { text: "half of the findings", conversationSnapshot },
    })
  })

  it("returns the turn's outcome so a ceiling or a cut reply is never read as done", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire(assistantEvent("a reply cut short"))
    fire({
      ...(sessionEnded() as object),
      result: { type: "result", subtype: "success", is_error: false, stop_reason: "max_tokens" },
    } as unknown as ClaudeEvent)
    const result = await promise
    expect(result.resultSubtype).toBe("success")
    expect(result.turnOutcome).toEqual({ kind: "incomplete", reason: "max_tokens" })
  })

  it("preserves semantic policy refusal across the capture boundary", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(
      sessionEnded({ error: "network timeout policy denied", code: "PLUGIN_INTERCEPTOR_REFUSED" })
    )
    await expect(promise).rejects.toMatchObject({ code: "policy_refused" })
  })

  it("carries the sidecar's HTTP metadata onto the rejection", async () => {
    // `code` is a CAPTURE label, not an errno, so a caller that classifies off
    // it alone reported every provider failure as a transport error. The status
    // the sidecar forwarded is what makes a 404 distinguishable from a socket
    // reset without string-matching the message.
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(sessionEnded({ error: "HTTP 404: model not found", httpStatus: 404, retryAfterMs: 1_500 }))
    await expect(promise).rejects.toMatchObject({
      code: "session_error",
      httpStatus: 404,
      retryAfterMs: 1_500,
    })
  })

  it("omits HTTP metadata the sidecar did not send", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(sessionEnded({ error: "boom" }))
    const error = await promise.then(
      () => null,
      (e: unknown) => e as { httpStatus?: number; retryAfterMs?: number }
    )
    expect(error?.httpStatus).toBeUndefined()
    expect(error?.retryAfterMs).toBeUndefined()
  })

  it("drains canonical terminal events emitted after the raw session-ended frame", async () => {
    let canonicalSubscriber!: (envelope: unknown) => void
    const unlistenCanonical = jest.fn()
    subscribeAgentEventsMock.mockImplementation(async (callback) => {
      canonicalSubscriber = callback
      return unlistenCanonical
    })
    const canonical = jest.fn()
    const promise = runAndCaptureAssistantReply(
      SESSION,
      "hi",
      { turnId: "terminal-order" },
      {
        onCanonicalEvent: canonical,
        timeoutMs: 1000,
      }
    )
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire(assistantEvent("done"))
    fire(sessionEnded())
    expect(unlistenCanonical).not.toHaveBeenCalled()
    canonicalSubscriber({
      sessionId: SESSION,
      turnId: "terminal-order",
      attemptId: "a1",
      sequence: 0,
      event: { kind: "lifecycle", phase: "ended" },
    })
    await expect(promise).resolves.toMatchObject({ text: "done" })
    expect(canonical).toHaveBeenCalledWith({ kind: "lifecycle", phase: "ended" })
    expect(unlistenCanonical).toHaveBeenCalledTimes(1)
    subscribeAgentEventsMock.mockReset()
  })

  it("rejects with no_assistant_text when nothing was captured", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(sessionEnded())
    await expect(promise).rejects.toMatchObject({
      code: "no_assistant_text",
    })
  })

  it("rejects when sidecar exits mid-run", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire({ type: "sidecar_exited" })
    await expect(promise).rejects.toMatchObject({
      code: "sidecar_exited",
    })
  })

  it("goes on when the sidecar that exits is not the one that will run it", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire({ type: "sidecar_exited", waitingSessionIds: [SESSION] })
    fire({ type: "sidecar_exited", waitingSessionIds: ["another"] })
    await expect(promise).rejects.toMatchObject({ code: "sidecar_exited" })
  })

  it("withdraws a prompt that never left on abort, without touching the session", async () => {
    const ac = new AbortController()
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      signal: ac.signal,
      timeoutMs: 1_000,
    })
    await Promise.resolve()
    ac.abort()
    await expect(promise).rejects.toMatchObject({ code: "aborted" })
    // Somebody else's turn may be running in it.
    expect(interruptSessionMock).not.toHaveBeenCalled()
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(unlistenMock).toHaveBeenCalledTimes(1)
  })

  it("aborts a send that is still being admitted instead of letting it leave", async () => {
    let admission: AbortSignal | undefined
    sendPromptMock.mockImplementationOnce(
      (...args: unknown[]) =>
        new Promise<void>((_resolve, reject) => {
          admission = (args[3] as { signal: AbortSignal }).signal
          admission.addEventListener("abort", () => reject(new Error("not sent")), { once: true })
        })
    )
    const ac = new AbortController()
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      signal: ac.signal,
      timeoutMs: 1_000,
    })
    await flushUntilSubscribed()
    await flushMicrotasks()
    ac.abort()
    await expect(promise).rejects.toMatchObject({ code: "aborted" })
    expect(admission?.aborted).toBe(true)
    expect(interruptSessionMock).not.toHaveBeenCalled()
  })

  it("hands the caller's before-dispatch step to the send", async () => {
    const beforeDispatch = jest.fn(async () => undefined)
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      beforeDispatch,
    })
    await flushUntilSubscribed()
    await flushMicrotasks()
    expect(sendPromptMock.mock.calls[0]![3]).toEqual(expect.objectContaining({ beforeDispatch }))
    fire(assistantEvent("done"))
    fire(sessionEnded({ resultText: "done" }))
    await expect(promise).resolves.toMatchObject({ text: "done" })
  })

  it("pins the subscription, the send and the interrupt to one Host and releases it with the listener", async () => {
    // Postfix review P05: the interrupt followed whichever Host was selected
    // when it fired, and the subscription moved to it.
    interruptRouteMock.mockClear()
    subscribeRouteMock.mockClear()
    settleRouteMock.mockClear()
    const ac = new AbortController()
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      signal: ac.signal,
      timeoutMs: 1_000,
    })
    await flushUntilSubscribed()
    for (let i = 0; i < 100 && sendPromptMock.mock.calls.length === 0; i++) await Promise.resolve()
    const route = subscribeRouteMock.mock.calls[0]![0] as { key: string }
    expect(route).toEqual(expect.objectContaining({ key: expect.any(String) }))
    expect(sendPromptMock.mock.calls[0]![3]).toEqual(expect.objectContaining({ route }))
    expect(settleRouteMock).not.toHaveBeenCalled()
    await flushMicrotasks()
    ac.abort()
    await expect(promise).rejects.toMatchObject({ code: "aborted" })
    expect(interruptRouteMock).toHaveBeenCalledWith(route)
    expect(unlistenMock).toHaveBeenCalledTimes(1)
    expect(settleRouteMock).toHaveBeenCalledWith(SESSION, route)
  })

  it("keeps the interrupted turn subscribed until its final usage arrives", async () => {
    const ac = new AbortController()
    const events: CaptureStreamEvent[] = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      signal: ac.signal,
      timeoutMs: 1_000,
      onEvent: (event) => events.push(event),
    })
    await flushUntilSubscribed()
    await flushMicrotasks()
    expect(sendPromptMock).toHaveBeenCalledTimes(1)
    fire(assistantEvent("partial reply"))

    ac.abort()
    await Promise.resolve()

    // Production unlisten detaches the transport handler. Deliver the sidecar's
    // interrupt tail only while capture is still subscribed, matching the real
    // event channel instead of calling a stale test closure directly.
    if (unlistenMock.mock.calls.length === 0) {
      fire({
        type: "event",
        sessionId: SESSION,
        event: {
          type: "result",
          subtype: "success",
          duration_ms: 20,
          is_error: false,
          uuid: "uuid-result-interrupted",
          session_id: SESSION,
          usage: { input_tokens: 1_200, output_tokens: 80, context_input_tokens: 900 },
        },
      } as unknown as ClaudeEvent)
      fire(sessionEnded())
    }

    await expect(promise).rejects.toMatchObject({ code: "aborted" })
    expect(events).toContainEqual({
      type: "usage",
      usage: expect.objectContaining({
        inputTokens: 1_200,
        outputTokens: 80,
        contextInputTokens: 900,
      }),
    })
    expect(unlistenMock).toHaveBeenCalledTimes(1)
  })

  it("preserves partial output when the runtime confirms a stop independently of this client", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1000 })
    await Promise.resolve()
    fire(assistantEvent("partial"))
    fire({ ...sessionEnded(), interrupted: true } as ClaudeEvent)
    await expect(promise).rejects.toMatchObject({ code: "aborted", partial: { text: "partial" } })
  })

  it("hands the interrupted turn's text and provider snapshot to the caller", async () => {
    const ac = new AbortController()
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      signal: ac.signal,
      timeoutMs: 1_000,
    })
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire(assistantEvent("partial reply"))
    ac.abort()
    await Promise.resolve()
    const conversationSnapshot = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "partial reply" },
    ]
    fire({ ...(sessionEnded() as object), conversationSnapshot } as unknown as ClaudeEvent)
    await expect(promise).rejects.toMatchObject({
      code: "aborted",
      partial: { text: "partial reply", conversationSnapshot },
    })
  })

  it("preserves bounded completed tool evidence on interruption without a written summary", async () => {
    const ac = new AbortController()
    const promise = runAndCaptureAssistantReply(SESSION, "research", undefined, {
      signal: ac.signal,
      timeoutMs: 1_000,
      preserveBudgetEvidence: true,
    })
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire(toolUseEventWithId("done-read", "read", { file_path: "/completed.ts" }))
    fire(
      userToolResultEvent("done-read", [
        { type: "text", text: "DONE_FACT; NEXT_FILE=/remaining.ts" },
        { type: "image", source: { data: "DO_NOT_RETAIN_IMAGE_BYTES" } },
      ])
    )
    ac.abort()
    fire(sessionEnded())
    const error = await promise.catch((e) => e)
    expect(error).toMatchObject({ code: "aborted" })
    expect(error.partial.continuationContext).toContain("DONE_FACT")
    expect(error.partial.continuationContext).toContain("NEXT_FILE=/remaining.ts")
    expect(error.partial.continuationContext).not.toContain("DO_NOT_RETAIN_IMAGE_BYTES")
  })

  it.each([true, false])(
    "retains opted-in evidence when the aborted sidecar never terminates (preserve=%s)",
    async (preserveBudgetEvidence) => {
      jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
      try {
        const ac = new AbortController()
        const promise = runAndCaptureAssistantReply(SESSION, "research", undefined, {
          signal: ac.signal,
          timeoutMs: 10_000,
          preserveBudgetEvidence,
        }).catch((error) => error)
        await flushUntilSubscribed()
        await flushMicrotasks()
        fire(assistantEvent("partial findings"))
        fire(toolUseEventWithId("done-read", "read", { file_path: "/completed.ts" }))
        fire(userToolResultEvent("done-read", "DONE_FACT; NEXT_FILE=/remaining.ts"))
        fire({
          type: "event",
          sessionId: SESSION,
          event: {
            type: "system",
            subtype: "compact_boundary",
            compact_metadata: { continuation_summary: "CHECKPOINT: completed first page" },
          },
        } as unknown as ClaudeEvent)
        ac.abort()
        expect(unlistenMock).not.toHaveBeenCalled()
        await jest.advanceTimersByTimeAsync(1_000)
        const error = await promise
        expect(error).toMatchObject({ code: "aborted", partial: { text: "partial findings" } })
        if (preserveBudgetEvidence) {
          expect(error.partial.continuationContext).toContain("DONE_FACT")
          expect(error.partial.continuationContext).toContain("NEXT_FILE=/remaining.ts")
          expect(error.partial.continuationContext).toContain("CHECKPOINT: completed first page")
        } else {
          expect(error.partial.continuationContext).toBeUndefined()
        }
        expect(interruptSessionMock).toHaveBeenCalledWith(SESSION)
        expect(unlistenMock).toHaveBeenCalledTimes(1)
        expect(jest.getTimerCount()).toBe(0)
      } finally {
        jest.useRealTimers()
      }
    }
  )

  it("rejects synchronously when signal is already aborted", async () => {
    const ac = new AbortController()
    ac.abort()
    await expect(
      runAndCaptureAssistantReply(SESSION, "hi", undefined, { signal: ac.signal })
    ).rejects.toMatchObject({ code: "aborted" })
    expect(onClaudeMessageMock).not.toHaveBeenCalled()
  })

  it("rejects with send_failed when sendPrompt rejects", async () => {
    sendPromptMock.mockRejectedValueOnce(new Error("boom"))
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await expect(promise).rejects.toMatchObject({
      code: "send_failed",
      message: expect.stringContaining("boom"),
    })
  })

  it("rejects with session_error when no event arrives within timeoutMs and interrupts the sidecar", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 50 })
      // Allow the subscribe + sendPrompt promise chain to settle so the
      // watchdog timer is registered.
      await flushUntilSubscribed()
      await flushMicrotasks()
      jest.advanceTimersByTime(60)
      await expect(promise).rejects.toMatchObject({ code: "session_error" })
      expect(interruptSessionMock).toHaveBeenCalledWith(SESSION)
    } finally {
      jest.useRealTimers()
    }
  })

  // ── Idle (read) watchdog ──────────────────────────────────────────────
  it("keeps an active unbounded run alive beyond five minutes with idle protection enabled", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const promise = runAndCaptureAssistantReply(SESSION, "long research", undefined, {
        timeoutMs: 0,
        idleTimeoutMs: 120_000,
      })
      await flushUntilSubscribed()
      fire(assistantEvent("started"))
      for (let minute = 1; minute <= 6; minute++) {
        jest.advanceTimersByTime(60_000)
        fire(assistantEvent(`progress ${minute}`))
      }
      expect(interruptSessionMock).not.toHaveBeenCalled()
      fire(sessionEnded())
      await expect(promise).resolves.toMatchObject({ text: "progress 6" })
    } finally {
      jest.useRealTimers()
    }
  })

  const idlePermissionRequest = (): ClaudeEvent =>
    ({
      type: "permission_request",
      sessionId: SESSION,
      requestId: "req-1",
      toolName: "Bash",
      input: {},
    }) as unknown as ClaudeEvent

  it("interrupts the turn when the stream goes idle after it started (idleTimeoutMs)", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      // Wall-clock off so ONLY the idle watchdog can fire.
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        timeoutMs: 0,
        idleTimeoutMs: 100,
      })
      await flushUntilSubscribed()
      fire(assistantEvent("partial")) // arms the idle watchdog
      jest.advanceTimersByTime(150)
      await expect(promise).rejects.toMatchObject({ code: "session_error" })
      expect(interruptSessionMock).toHaveBeenCalledWith(SESSION)
    } finally {
      jest.useRealTimers()
    }
  })

  it("re-arms on each event so a steady stream never trips the idle watchdog", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        timeoutMs: 0,
        idleTimeoutMs: 100,
      })
      await flushUntilSubscribed()
      fire(assistantEvent("a"))
      jest.advanceTimersByTime(60)
      fire(assistantEvent("ab")) // resets idle before 100ms
      jest.advanceTimersByTime(60)
      fire(assistantEvent("abc")) // resets idle again
      jest.advanceTimersByTime(60)
      // 180ms elapsed total, but never 100ms WITHOUT an event → still running.
      expect(interruptSessionMock).not.toHaveBeenCalled()
      fire(sessionEnded())
      await expect(promise).resolves.toMatchObject({ text: "abc" })
    } finally {
      jest.useRealTimers()
    }
  })

  // ── Turn correlation (stale-event isolation) ──────────────────────────
  it("payload-free progress survives canonical preference but genuine silence still times out", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    subscribeAgentEventsMock.mockResolvedValue(jest.fn())
    try {
      const events: CaptureStreamEvent[] = []
      const promise = runAndCaptureAssistantReply(SESSION, "write a large patch", undefined, {
        timeoutMs: 0,
        idleTimeoutMs: 100,
        onEvent: (event) => events.push(event),
        onCanonicalEvent: () => {},
      }).catch((error) => error)
      await flushUntilSubscribed()
      await flushMicrotasks(20)
      expect(subscribeAgentEventsMock).toHaveBeenCalled()
      const turnId = (sendPromptMock.mock.calls.at(-1)?.[2] as { turnId: string }).turnId
      const ping = (sessionId = SESSION, turn = turnId) =>
        fire({
          type: "event",
          sessionId,
          turnId: turn,
          event: { type: "stream_event", event: { type: "ping" } },
        } as unknown as ClaudeEvent)
      for (let i = 0; i < 4; i++) {
        ping()
        await jest.advanceTimersByTimeAsync(60)
      }
      expect(interruptSessionMock).not.toHaveBeenCalled()
      expect(events).toEqual([])
      ping("other-session")
      ping(SESSION, "previous-turn")
      await jest.advanceTimersByTimeAsync(50)
      expect(await promise).toMatchObject({ code: "session_error" })
      expect(interruptSessionMock).toHaveBeenCalledWith(SESSION)
      expect(unlistenMock).toHaveBeenCalledTimes(1)
    } finally {
      subscribeAgentEventsMock.mockReset()
      jest.useRealTimers()
    }
  })

  // Read back the turn id this capture stamped on its own send.
  const stampedTurnId = (): string => {
    const opts = sendPromptMock.mock.calls.at(-1)?.[2] as { turnId?: string } | undefined
    if (!opts?.turnId) throw new Error("send was not stamped with a turnId")
    return opts.turnId
  }
  const withTurn = (evt: ClaudeEvent, turnId: string): ClaudeEvent =>
    ({ ...evt, turnId }) as unknown as ClaudeEvent

  it("ignores a session_ended left over from a PREVIOUS turn of the same session", async () => {
    // Regression (Lark connector, 2026-07-15): turn 1 hit its wall clock, and
    // the best-effort `interruptSession` it fired produced a `session_ended`
    // that arrived ~0.5s later — by which time turn 2 had subscribed on the
    // reused session id. Turn 2 consumed it and died 1.3s in with
    // "ended with no assistant text" while its own session was still booting.
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    await flushMicrotasks()
    const mine = stampedTurnId()

    // The timed-out predecessor's interrupt lands here, stamped with ITS id.
    fire(withTurn(sessionEnded(), "turn-of-the-timed-out-predecessor"))
    await flushMicrotasks()

    // Discarded, not mistaken for our result — this turn still runs to its own
    // events. (Before the fix, `promise` had already rejected by now.)
    fire(withTurn(assistantEvent("Hello from this turn"), mine))
    fire(withTurn(sessionEnded(), mine))
    await expect(promise).resolves.toMatchObject({ text: "Hello from this turn" })
  })

  it("hands over each model call of this turn, and of no other", async () => {
    const onModelCall = jest.fn(() => {
      throw new Error("an account never fails the turn")
    })
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onModelCall,
    })
    await flushUntilSubscribed()
    await flushMicrotasks()
    const mine = stampedTurnId()
    const span = (spanId: string, operationName = "chat") =>
      ({
        type: "agent_trace_span",
        sessionId: SESSION,
        traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
        spanId,
        name: `gen_ai.${operationName}`,
        operationName,
        providerName: "openai",
        startTime: 1,
        endTime: 2,
        attributes: {
          "cognia.span.usage": {
            inputTokens: 7,
            outputTokens: 3,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
          },
          "cognia.accounting.scope": "component",
        },
      }) as unknown as ClaudeEvent
    fire(withTurn(span("1".repeat(16)), "an-earlier-turn"))
    fire(withTurn(span("2".repeat(16)), mine))
    fire(withTurn(span("3".repeat(16), "execute_tool"), mine))
    fire(withTurn(assistantEvent("done"), mine))
    fire(withTurn(sessionEnded(), mine))
    await expect(promise).resolves.toMatchObject({ text: "done" })
    expect(onModelCall.mock.calls).toEqual([
      [
        expect.objectContaining({
          id: `sidecar:${"2".repeat(16)}`,
          usage: expect.objectContaining({ inputTokens: 7, outputTokens: 3 }),
        }),
      ],
    ])
  })

  it("keeps events with no turnId so an unstamped sidecar still works", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    await flushMicrotasks()
    // Absence means "can't tell which turn" — dropping these would strand every
    // turn against a sidecar that doesn't echo the id.
    fire(assistantEvent("unstamped"))
    fire(sessionEnded())
    await expect(promise).resolves.toMatchObject({ text: "unstamped" })
  })

  it("does not arm the idle watchdog before the first streamed event", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        timeoutMs: 0,
        idleTimeoutMs: 100,
      })
      await flushUntilSubscribed()
      jest.advanceTimersByTime(500) // no event yet → watchdog not armed
      expect(interruptSessionMock).not.toHaveBeenCalled()
      fire(assistantEvent("late"))
      fire(sessionEnded())
      await expect(promise).resolves.toMatchObject({ text: "late" })
    } finally {
      jest.useRealTimers()
    }
  })

  it("pauses the idle watchdog while a permission request awaits the user", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        timeoutMs: 0,
        idleTimeoutMs: 100,
      })
      await flushUntilSubscribed()
      fire(assistantEvent("thinking")) // arms idle
      jest.advanceTimersByTime(60)
      fire(idlePermissionRequest()) // pauses idle — human think-time is not a stall
      jest.advanceTimersByTime(500)
      expect(interruptSessionMock).not.toHaveBeenCalled()
      fire(assistantEvent("resumed")) // re-arms
      fire(sessionEnded())
      await expect(promise).resolves.toMatchObject({ text: "resumed" })
    } finally {
      jest.useRealTimers()
    }
  })

  it("pauses the idle watchdog while a tool executes, then re-arms after the result", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        timeoutMs: 0,
        idleTimeoutMs: 100,
      })
      await flushUntilSubscribed()
      fire(assistantEvent("thinking")) // arms idle
      jest.advanceTimersByTime(60)
      // Tool starts: the provider stream is legitimately silent until it returns,
      // so a slow tool must NOT be read as a stalled stream.
      fire(toolUseEventWithId("tu_1", "bash", { command: "build" }))
      jest.advanceTimersByTime(500) // far past the 100ms idle window
      expect(interruptSessionMock).not.toHaveBeenCalled()
      // Tool result re-arms the watchdog; the model replies and the turn ends.
      fire(userToolResultEvent("tu_1", "built ok"))
      fire(assistantEvent("done"))
      fire(sessionEnded())
      await expect(promise).resolves.toMatchObject({ text: "done" })
    } finally {
      jest.useRealTimers()
    }
  })

  it("stays paused when a later snapshot repeats the in-flight tool_use (long dispatch never trips idle)", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        timeoutMs: 0,
        idleTimeoutMs: 100,
      })
      await flushUntilSubscribed()
      fire(assistantEvent("thinking")) // arms idle
      fire(toolUseEventWithId("tu_1", "dispatch_agent", { subagentId: "x", prompt: "go" })) // pauses idle
      // The SDK re-includes the completed tool_use block in EVERY later assistant
      // snapshot. Such a stray repeat must NOT re-arm the watchdog while the tool
      // is in flight — a subagent dispatch is legitimately silent for minutes, and
      // re-arming here is exactly what tripped the main turn's idle watchdog.
      fire(toolUseEventWithId("tu_1", "dispatch_agent", { subagentId: "x", prompt: "go" }))
      jest.advanceTimersByTime(500) // far past the 100ms idle window
      expect(interruptSessionMock).not.toHaveBeenCalled()
      fire(userToolResultEvent("tu_1", "subagent done"))
      fire(assistantEvent("done"))
      fire(sessionEnded())
      await expect(promise).resolves.toMatchObject({ text: "done" })
    } finally {
      jest.useRealTimers()
    }
  })

  it("keeps the watchdog paused until the LAST of several parallel tools finishes", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        timeoutMs: 0,
        idleTimeoutMs: 100,
      })
      await flushUntilSubscribed()
      fire(assistantEvent("thinking"))
      fire(toolUseEventWithId("tu_1", "bash", { command: "a" }))
      fire(toolUseEventWithId("tu_2", "bash", { command: "b" }))
      // First tool returns, second still running → the watchdog must stay paused.
      fire(userToolResultEvent("tu_1", "a done"))
      jest.advanceTimersByTime(500)
      expect(interruptSessionMock).not.toHaveBeenCalled()
      fire(userToolResultEvent("tu_2", "b done"))
      fire(assistantEvent("both done"))
      fire(sessionEnded())
      await expect(promise).resolves.toMatchObject({ text: "both done" })
    } finally {
      jest.useRealTimers()
    }
  })

  it("re-arms the idle watchdog once a permission decision is dispatched", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        timeoutMs: 0,
        idleTimeoutMs: 100,
        onPermissionRequest: async () => ({ decision: "allow" }),
      })
      // Attach the rejection handler up front so the watchdog's reject is never
      // momentarily unhandled when the fake timer fires it.
      const rejection = expect(promise).rejects.toMatchObject({ code: "session_error" })
      await flushUntilSubscribed()
      fire(assistantEvent("thinking")) // arms idle
      fire(idlePermissionRequest()) // pauses idle while the responder decides
      // Flush the async responder (onPermissionRequest → approveTool → re-arm).
      await flushMicrotasks(10)
      // A post-approval provider stall (no further events) is now caught because
      // the watchdog was re-armed at decision dispatch (our fix), not left off.
      jest.advanceTimersByTime(150)
      await rejection
      expect(interruptSessionMock).toHaveBeenCalledWith(SESSION)
    } finally {
      jest.useRealTimers()
    }
  })

  it("keeps the watchdog paused while a sibling permission prompt still waits", async () => {
    // Two parallel calls each ask; answering the first must not start the idle
    // clock while the second is still on the user's screen.
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const answers = new Map<string, (decision: { decision: "allow" }) => void>()
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        timeoutMs: 0,
        idleTimeoutMs: 100,
        onPermissionRequest: (req) =>
          new Promise((resolve) => {
            answers.set(req.requestId, resolve)
          }),
      })
      const rejection = expect(promise).rejects.toMatchObject({ code: "session_error" })
      await flushUntilSubscribed()
      fire(assistantEvent("thinking")) // arms idle
      fire({ ...(idlePermissionRequest() as object), requestId: "req-a" } as ClaudeEvent)
      fire({ ...(idlePermissionRequest() as object), requestId: "req-b" } as ClaudeEvent)
      await flushMicrotasks(10)
      answers.get("req-a")!({ decision: "allow" })
      await flushMicrotasks(10)
      jest.advanceTimersByTime(500) // far past the idle window
      expect(interruptSessionMock).not.toHaveBeenCalled()
      // The last answer re-arms, so a stall after it is still caught.
      answers.get("req-b")!({ decision: "allow" })
      await flushMicrotasks(10)
      jest.advanceTimersByTime(150)
      await rejection
      expect(interruptSessionMock).toHaveBeenCalledWith(SESSION)
    } finally {
      jest.useRealTimers()
    }
  })

  it("does not restart the watchdog when an approved tool is still executing", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        timeoutMs: 0,
        idleTimeoutMs: 100,
        onPermissionRequest: async () => ({ decision: "allow" }),
      })
      await flushUntilSubscribed()
      fire(assistantEvent("thinking"))
      fire(toolUseEventWithId("tu_1", "sandbox_bash", { command: "pnpm build" })) // pauses idle
      fire(idlePermissionRequest())
      await flushMicrotasks(10) // approved and dispatched
      jest.advanceTimersByTime(500) // the approved build runs far past the idle window
      expect(interruptSessionMock).not.toHaveBeenCalled()
      fire(userToolResultEvent("tu_1", "built"))
      fire(assistantEvent("done"))
      fire(sessionEnded())
      await expect(promise).resolves.toMatchObject({ text: "done" })
    } finally {
      jest.useRealTimers()
    }
  })

  it("stops the wall clock while a parked permission request waits (ADR-0224 A7)", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      let answer!: (decision: { decision: "allow" }) => void
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        timeoutMs: 1_000,
        pauseTimeoutWhileAwaitingPermission: true,
        onPermissionRequest: () =>
          new Promise((resolve) => {
            answer = resolve
          }),
      })
      await flushUntilSubscribed()
      await flushMicrotasks()
      fire(assistantEvent("thinking"))
      jest.advanceTimersByTime(400)
      fire(idlePermissionRequest())
      await Promise.resolve()
      await Promise.resolve()
      // A person takes far longer than the whole turn's budget to answer.
      jest.advanceTimersByTime(10_000)
      expect(interruptSessionMock).not.toHaveBeenCalled()
      answer({ decision: "allow" })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      expect(approveToolMock).toHaveBeenCalledWith(
        SESSION,
        "req-1",
        "allow",
        undefined,
        undefined,
        undefined,
        undefined
      )
      // The clock resumes with what was left (600ms), not a fresh budget.
      const rejection = expect(promise).rejects.toMatchObject({ code: "session_error" })
      jest.advanceTimersByTime(650)
      await rejection
      expect(interruptSessionMock).toHaveBeenCalledWith(SESSION)
    } finally {
      jest.useRealTimers()
    }
  })

  it("stops the wall clock while a browser submission's person decides (ADR-0239 phase 2b)", async () => {
    __resetCapturedTurnsForTesting()
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        timeoutMs: 1_000,
        pauseTimeoutWhileAwaitingPermission: true,
        onPermissionRequest: () => ({ decision: "deny" }),
      })
      await flushUntilSubscribed()
      await flushMicrotasks()
      fire(assistantEvent("thinking"))
      jest.advanceTimersByTime(400)
      const resume = capturedTurnOf(SESSION)!.holdWallClock!()
      jest.advanceTimersByTime(10_000)
      expect(interruptSessionMock).not.toHaveBeenCalled()
      resume()
      resume()
      // The clock resumes with what was left (600ms), once.
      const rejection = expect(promise).rejects.toMatchObject({ code: "session_error" })
      jest.advanceTimersByTime(650)
      await rejection
      expect(interruptSessionMock).toHaveBeenCalledWith(SESSION)
    } finally {
      jest.useRealTimers()
    }
  })

  it("keeps the wall clock running during a permission wait by default", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        timeoutMs: 1_000,
        onPermissionRequest: () => new Promise(() => undefined),
      })
      const rejection = expect(promise).rejects.toMatchObject({ code: "session_error" })
      await flushUntilSubscribed()
      fire(idlePermissionRequest())
      jest.advanceTimersByTime(1_050)
      await rejection
    } finally {
      jest.useRealTimers()
    }
  })

  it("re-arms the idle watchdog once a tool-result review is dispatched", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        timeoutMs: 0,
        idleTimeoutMs: 100,
        onToolResultReview: async () => undefined,
      })
      const rejection = expect(promise).rejects.toMatchObject({ code: "session_error" })
      await flushUntilSubscribed()
      fire(assistantEvent("thinking")) // arms idle
      // A tool-result review pauses idle while the responder runs, then re-arms.
      fire({
        type: "tool_result_review",
        sessionId: SESSION,
        reviewId: "rev-1",
        toolUseId: "tu_x",
        toolName: "bash",
        result: "out",
        isError: false,
      } as unknown as ClaudeEvent)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      jest.advanceTimersByTime(150)
      await rejection
      expect(interruptSessionMock).toHaveBeenCalledWith(SESSION)
    } finally {
      jest.useRealTimers()
    }
  })

  it("does not leak its event subscription across runs", async () => {
    const p1 = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(assistantEvent("first"))
    fire(sessionEnded())
    await p1

    const p2 = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(assistantEvent("second"))
    fire(sessionEnded())
    const result = await p2
    expect(result.text).toBe("second")
    expect(unlistenMock).toHaveBeenCalledTimes(2)
  })

  it("exposes RunAndCaptureError as an Error subclass with code", () => {
    const err = new RunAndCaptureError("nope", "send_failed")
    expect(err).toBeInstanceOf(Error)
    expect(err.code).toBe("send_failed")
    expect(err.name).toBe("RunAndCaptureError")
  })

  // ── Chat-middleware execution (ADR-0026 §4 §A, default-off flag) ───────

  it("does not run registered middlewares when the execution flag is off (default)", async () => {
    registerChatMiddleware({
      pluginId: "p",
      middlewareId: "upper",
      fn: async (_req, next) => {
        const r = await next()
        return { ...r, text: r.text.toUpperCase() }
      },
    })
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(assistantEvent("hello"))
    fire(sessionEnded())
    const result = await promise
    expect(result.text).toBe("hello") // middleware skipped — flag off
  })

  it("runs a registered middleware when execution is enabled, transforming the reply text", async () => {
    setChatMiddlewareExecutionEnabled(true)
    registerChatMiddleware({
      pluginId: "p",
      middlewareId: "upper",
      fn: async (_req, next) => {
        const r = await next()
        return { ...r, text: r.text.toUpperCase() }
      },
    })
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    fire(assistantEvent("hello"))
    fire(sessionEnded())
    const result = await promise
    expect(result.text).toBe("HELLO")
    expect(result.textTransformed).toBe(true)
    // The full RunAndCaptureResult is preserved — only text is transformed.
    expect(result.messageId).toBe("uuid-asst-1")
  })

  it("returns the middleware text (empty surfaces) when a middleware short-circuits next()", async () => {
    setChatMiddlewareExecutionEnabled(true)
    registerChatMiddleware({
      pluginId: "p",
      middlewareId: "block",
      fn: async () => ({ text: "blocked" }),
    })
    // The middleware never calls next() → the real turn never runs, so no IPC
    // events are needed and the promise resolves from the middleware alone.
    const result = await runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    expect(result.text).toBe("blocked")
    expect(result.messageId).toBe("")
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  // ── Interceptor points on the send path (ADR-0189) ────────────────────

  const prepare = (registrationId: string, handler: unknown): void => {
    registerInterceptor({
      registrationId,
      pluginId: "p",
      pluginInstanceId: "p#1",
      generation: 1,
      realmId: "global",
      pointId: "model.request.prepare",
      semantic: "transform",
      trustTier: "community",
      order: {},
      timeoutMs: 1_000,
      handler: handler as never,
      source: "interceptors",
      runtime: "frontend",
    })
  }

  it("runs `model.request.prepare` even with the middleware flag off", async () => {
    // The around stage wraps the whole billed send and keeps its default-off
    // flag. A request transform is a different animal, and gating it with the
    // around stage would leave a registered interceptor silently dead.
    let seen: string | undefined
    prepare("p:peek", (value: { messages: Array<{ content: string }> }) => {
      seen = value.messages[0]?.content
      return value
    })

    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    fire(assistantEvent("hello"))
    fire(sessionEnded())
    await promise
    expect(seen).toBe("hi")
  })

  it("sends what the prepare chain produced, not what it was handed", async () => {
    // The terminal used to close over the ORIGINAL prompt and ignore its
    // argument, so a rewrite survived the chain and was discarded one line
    // before the send.
    prepare("p:rewrite", (value: { messages: Array<{ content: string }> }) => ({
      ...value,
      messages: [{ ...value.messages[0], content: "rewritten" }],
    }))

    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire(assistantEvent("hello"))
    fire(sessionEnded())
    await promise
    expect(sendPromptMock).toHaveBeenCalledWith(expect.anything(), "rewritten", expect.anything(), {
      signal: expect.any(AbortSignal),
      onDispatch: expect.any(Function),
      route: expect.objectContaining({ key: expect.any(String) }),
    })
  })

  it("keeps a structured prompt intact when the chain did not touch the messages", async () => {
    prepare("p:model-only", (value: object) => ({ ...value, model: "swapped" }))

    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    await flushMicrotasks()
    fire(assistantEvent("hello"))
    fire(sessionEnded())
    await promise
    // The prompt is untouched; only the declared option override lands.
    expect(sendPromptMock).toHaveBeenCalledWith(SESSION, "hi", expect.anything(), {
      signal: expect.any(AbortSignal),
      onDispatch: expect.any(Function),
      route: expect.objectContaining({ key: expect.any(String) }),
    })
  })

  it("skips the whole chain when no interceptor is registered on either point", async () => {
    setChatMiddlewareExecutionEnabled(true)
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    fire(assistantEvent("hello"))
    fire(sessionEnded())
    expect((await promise).text).toBe("hello")
  })

  // ── A2UI surface accumulator (G2 addition) ────────────────────────────

  const a2uiToolCall = (
    name: string,
    input: Record<string, unknown>,
    opts?: { uuid?: string; text?: string }
  ): ClaudeEvent =>
    ({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "assistant",
        uuid: opts?.uuid ?? "uuid-asst-tool",
        session_id: SESSION,
        message: {
          id: "m-tool",
          role: "assistant",
          content: [
            ...(opts?.text ? [{ type: "text", text: opts.text }] : []),
            { type: "tool_use", id: "tu_1", name, input },
          ],
        },
      },
    }) as unknown as ClaudeEvent

  it("captures A2UI surfaces from a2ui_create_surface tool_use blocks", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(
      a2uiToolCall(
        "mcp__a2ui-bridge__a2ui_create_surface",
        { surfaceId: "sfc1", surfaceType: "inline", title: "Hello" },
        { text: "here is a card" }
      )
    )
    fire(sessionEnded())
    const result = await promise
    expect(result.text).toBe("here is a card")
    expect(result.a2uiSurfaceOrder).toEqual(["sfc1"])
    expect(result.a2uiSurfaces["sfc1"]).toMatchObject({
      surfaceType: "inline",
      title: "Hello",
      rootId: "root",
    })
  })

  it("merges a2ui_update_components into the surface map", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(
      a2uiToolCall("mcp__a2ui-bridge__a2ui_create_surface", {
        surfaceId: "sfc1",
        surfaceType: "inline",
      })
    )
    fire(
      a2uiToolCall(
        "mcp__a2ui-bridge__a2ui_update_components",
        {
          surfaceId: "sfc1",
          components: [
            { id: "root", component: "Card", title: "T", children: ["t1"] },
            { id: "t1", component: "Text", text: "hi" },
          ],
        },
        { text: "done", uuid: "uuid-asst-2" }
      )
    )
    fire(sessionEnded())
    const result = await promise
    expect(result.a2uiSurfaces["sfc1"].components.root).toMatchObject({
      component: "Card",
      title: "T",
    })
    expect(result.a2uiSurfaces["sfc1"].components.t1).toMatchObject({
      component: "Text",
      text: "hi",
    })
  })

  it("supports surface-only turns (no text + at least one surface)", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(
      a2uiToolCall("mcp__a2ui-bridge__a2ui_create_surface", {
        surfaceId: "sfc_only",
        surfaceType: "panel",
      })
    )
    fire(sessionEnded())
    const result = await promise
    // No text was emitted — should NOT throw no_assistant_text.
    expect(result.text).toBe("")
    expect(result.a2uiSurfaceOrder).toEqual(["sfc_only"])
  })

  it("data_model_update merges (default) or replaces dataModel based on `merge`", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(
      a2uiToolCall("mcp__a2ui-bridge__a2ui_create_surface", {
        surfaceId: "sfc",
        surfaceType: "inline",
      })
    )
    fire(
      a2uiToolCall("mcp__a2ui-bridge__a2ui_data_model_update", {
        surfaceId: "sfc",
        data: { name: "Alice", age: 30 },
      })
    )
    fire(
      a2uiToolCall(
        "mcp__a2ui-bridge__a2ui_data_model_update",
        { surfaceId: "sfc", data: { age: 31 } },
        { text: "ok" }
      )
    )
    fire(sessionEnded())
    const result = await promise
    expect(result.a2uiSurfaces["sfc"].dataModel).toEqual({ name: "Alice", age: 31 })
  })

  it("captures computed declarations and their values like the renderer (ADR-0240)", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    const total = { op: "multiply", args: [{ path: "/qty" }, { path: "/price" }] }
    fire(
      a2uiToolCall("mcp__a2ui-bridge__a2ui_create_surface", {
        surfaceId: "cart",
        surfaceType: "inline",
        computed: { "/total": total },
      })
    )
    fire(
      a2uiToolCall("mcp__a2ui-bridge__a2ui_data_model_update", {
        surfaceId: "cart",
        data: { qty: 2, price: 4 },
        computed: { "/half": { op: "divide", args: [{ path: "/total" }, 2] } },
      })
    )
    fire(
      a2uiToolCall(
        "mcp__a2ui-bridge__a2ui_data_model_update",
        { surfaceId: "cart", data: { qty: 9 }, computed: { "/total": { op: "eval" } } },
        { text: "ok" }
      )
    )
    fire(sessionEnded())
    const result = await promise
    const cart = result.a2uiSurfaces["cart"]
    expect(cart.dataModel).toEqual({ qty: 2, price: 4, total: 8, half: 4 })
    // The last update's computed map is invalid, so the whole call is refused,
    // as the renderer store refuses it: neither its data nor its declaration land.
    expect(cart.computed).toEqual({
      "/total": total,
      "/half": { op: "divide", args: [{ path: "/total" }, 2] },
    })
  })

  it("deep-merges captured data without losing nested siblings and honors replacement", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(
      a2uiToolCall("mcp__a2ui-bridge__a2ui_data_model_update", {
        surfaceId: "nested",
        data: { profile: { name: "Ada", email: "a@example.test" }, draft: "keep" },
      })
    )
    fire(
      a2uiToolCall("mcp__a2ui-bridge__a2ui_data_model_update", {
        surfaceId: "nested",
        data: { profile: { name: "Grace" } },
      })
    )
    fire(
      a2uiToolCall("mcp__a2ui-bridge__a2ui_data_model_update", {
        surfaceId: "replace",
        data: { old: true },
      })
    )
    fire(
      a2uiToolCall("mcp__a2ui-bridge__a2ui_data_model_update", {
        surfaceId: "replace",
        data: { fresh: true },
        merge: false,
      })
    )
    fire(sessionEnded())
    const result = await promise
    expect(result.a2uiSurfaces.nested.dataModel).toEqual({
      profile: { name: "Grace", email: "a@example.test" },
      draft: "keep",
    })
    expect(result.a2uiSurfaces.replace.dataModel).toEqual({ fresh: true })
  })

  it("preserves a named captured root across child-first batches and child-only patches", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(
      a2uiToolCall("mcp__a2ui-bridge__a2ui_update_components", {
        surfaceId: "named",
        components: [
          { id: "label", component: "Text", text: "before" },
          { id: "app", component: "Column", children: ["label"] },
        ],
      })
    )
    fire(
      a2uiToolCall("mcp__a2ui-bridge__a2ui_update_components", {
        surfaceId: "named",
        components: [{ id: "label", component: "Text", text: "after" }],
      })
    )
    fire(sessionEnded())
    const result = await promise
    expect(result.a2uiSurfaces.named.rootId).toBe("app")
    expect(result.a2uiSurfaces.named.components.label).toMatchObject({ text: "after" })
  })

  it("a2ui_delete_surface removes from accumulator and order", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(
      a2uiToolCall("mcp__a2ui-bridge__a2ui_create_surface", {
        surfaceId: "sfc",
        surfaceType: "inline",
      })
    )
    fire(
      a2uiToolCall("mcp__a2ui-bridge__a2ui_delete_surface", { surfaceId: "sfc" }, { text: "done" })
    )
    fire(sessionEnded())
    const result = await promise
    expect(result.a2uiSurfaceOrder).toEqual([])
    expect(result.a2uiSurfaces).toEqual({})
  })

  it("ignores tool_use blocks that aren't a2ui-bridge tools", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(a2uiToolCall("mcp__some-other-server__some_tool", { stuff: 1 }, { text: "hi" }))
    fire(sessionEnded())
    const result = await promise
    expect(result.a2uiSurfaceOrder).toEqual([])
    expect(result.text).toBe("hi")
  })

  // ── onPartial incremental-output callback (streaming connectors) ──────

  it("fires onPartial with the growing accumulated text", async () => {
    const partials: string[] = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onPartial: (t) => {
        partials.push(t)
      },
    })
    await Promise.resolve()
    // Three streamed assistant events with the SAME uuid carrying the
    // full text-so-far (mirrors how the SDK streams partial messages).
    fire(assistantEvent("Hel", { uuid: "u1" }))
    fire(assistantEvent("Hello", { uuid: "u1" }))
    fire(assistantEvent("Hello, world!", { uuid: "u1" }))
    fire(sessionEnded())
    const result = await promise
    expect(result.text).toBe("Hello, world!")
    expect(partials).toEqual(["Hel", "Hello", "Hello, world!"])
  })

  it("does not re-fire onPartial when the accumulated text is unchanged", async () => {
    const partials: string[] = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onPartial: (t) => {
        partials.push(t)
      },
    })
    await Promise.resolve()
    fire(assistantEvent("same", { uuid: "u1" }))
    fire(assistantEvent("same", { uuid: "u1" }))
    fire(sessionEnded())
    await promise
    expect(partials).toEqual(["same"])
  })

  it("swallows a throwing onPartial without breaking capture", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onPartial: () => {
        throw new Error("callback boom")
      },
    })
    await Promise.resolve()
    fire(assistantEvent("Hello"))
    fire(sessionEnded())
    const result = await promise
    expect(result.text).toBe("Hello")
  })

  it("swallows a rejecting async onPartial without breaking capture", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onPartial: async () => {
        throw new Error("async boom")
      },
    })
    await Promise.resolve()
    fire(assistantEvent("Hello"))
    fire(sessionEnded())
    const result = await promise
    expect(result.text).toBe("Hello")
  })

  // ── onEvent typed stream + onPermissionRequest responder (Agent SDK seam) ──

  const toolUseEvent = (name: string, input: Record<string, unknown>): ClaudeEvent =>
    ({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "assistant",
        uuid: "uuid-tool-1",
        session_id: SESSION,
        message: {
          id: "m-t",
          role: "assistant",
          content: [{ type: "tool_use", name, input }],
        },
      },
    }) as unknown as ClaudeEvent

  const permissionRequest = (
    requestId: string,
    toolName: string,
    input: Record<string, unknown>
  ): ClaudeEvent =>
    ({
      type: "permission_request",
      sessionId: SESSION,
      requestId,
      toolUseID: "tu-1",
      toolName,
      input,
    }) as unknown as ClaudeEvent

  it.each([false, true])(
    "joins Claude content blocks exactly once (partials %s)",
    async (partial) => {
      const chunks: string[] = []
      const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        timeoutMs: 1000,
        onEvent: (event) => {
          if (event.type === "text-delta") chunks.push(event.delta)
        },
      })
      await Promise.resolve()
      const send = (event: unknown) =>
        fire({ type: "event", sessionId: SESSION, event } as ClaudeEvent)
      send({ type: "stream_event", event: { type: "message_start", message: { id: "same" } } })
      for (const text of ["A", "B"]) {
        if (partial)
          send({
            type: "stream_event",
            event: { type: "content_block_delta", delta: { type: "text_delta", text } },
          })
        const frame = {
          type: "assistant",
          uuid: text,
          __cogniaClaudeBlock: true,
          message: { id: "same", role: "assistant", content: [{ type: "text", text }] },
        }
        send(frame)
        send(frame)
      }
      fire(sessionEnded())
      expect((await promise).text).toBe("AB")
      expect(chunks.join("")).toBe("AB")
    }
  )

  it("emits text-delta events for the newly-grown suffix only", async () => {
    const events: Array<{ type: string; delta?: string }> = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onEvent: (e) => events.push(e),
    })
    await Promise.resolve()
    fire(assistantEvent("Hel"))
    fire(assistantEvent("Hello"))
    fire(sessionEnded())
    await promise
    const deltas = events.filter((e) => e.type === "text-delta").map((e) => e.delta)
    expect(deltas).toEqual(["Hel", "lo"])
  })

  it("keeps multi-round assistant text interleaved with tool calls and results", async () => {
    const events: CaptureStreamEvent[] = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onEvent: (event) => events.push(event),
    })
    await flushUntilSubscribed()
    fire({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "assistant",
        uuid: "uuid-text-tool",
        session_id: SESSION,
        message: {
          id: "m-text-tool",
          role: "assistant",
          content: [
            { type: "text", text: "I will inspect the project.\n\n" },
            { type: "tool_use", id: "tu-order", name: "read", input: { path: "README.md" } },
          ],
        },
      },
    } as unknown as ClaudeEvent)
    fire(userToolResultEvent("tu-order", "done"))
    fire({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "assistant",
        uuid: "uuid-text-tool-2",
        session_id: SESSION,
        message: {
          id: "m-text-tool-2",
          role: "assistant",
          content: [
            { type: "text", text: "Next I will inspect the package.\n\n" },
            { type: "tool_use", id: "tu-order-2", name: "read", input: { path: "package.json" } },
          ],
        },
      },
    } as unknown as ClaudeEvent)
    fire(userToolResultEvent("tu-order-2", "done"))
    fire(
      assistantEvent("# Findings\n\nThe project is healthy.", {
        uuid: "uuid-final",
        messageId: "m-final",
      })
    )
    fire(sessionEnded())
    await promise

    expect(
      events
        .filter((event) => ["text-delta", "tool-call", "tool-result"].includes(event.type))
        .map((event) => event.type)
    ).toEqual([
      "text-delta",
      "tool-call",
      "tool-result",
      "text-delta",
      "tool-call",
      "tool-result",
      "text-delta",
    ])
  })

  it("forwards AI SDK stream-event markdown deltas before the canonical snapshot", async () => {
    const events: CaptureStreamEvent[] = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onEvent: (event) => events.push(event),
    })
    await flushUntilSubscribed()
    fire({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "stream_event",
        uuid: "stream-envelope-start",
        session_id: SESSION,
        event: { type: "message_start", message: { id: "m-stream" } },
      },
    } as unknown as ClaudeEvent)
    fire({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "stream_event",
        uuid: "stream-envelope-delta",
        session_id: SESSION,
        event: {
          type: "content_block_delta",
          delta: { type: "text_delta", text: "# Findings\n\nFirst paragraph." },
        },
      },
    } as unknown as ClaudeEvent)

    expect(events).toContainEqual({
      type: "text-delta",
      delta: "# Findings\n\nFirst paragraph.",
    })

    fire(
      assistantEvent("# Findings\n\nFirst paragraph.", {
        uuid: "uuid-stream-final",
        messageId: "m-stream",
      })
    )
    fire(sessionEnded())
    await promise
    expect(events.filter((event) => event.type === "text-delta")).toHaveLength(1)
  })

  const thinkingEvent = (thinking: string, text?: string): ClaudeEvent =>
    ({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "assistant",
        uuid: "uuid-think-1",
        session_id: SESSION,
        message: {
          id: "m-think",
          role: "assistant",
          content: [{ type: "thinking", thinking }, ...(text ? [{ type: "text", text }] : [])],
        },
      },
    }) as unknown as ClaudeEvent

  it("emits thinking-delta for the newly-grown suffix and never leaks into text", async () => {
    const events: Array<{ type: string; delta?: string }> = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onEvent: (e) => events.push(e),
    })
    await Promise.resolve()
    fire(thinkingEvent("Let me"))
    fire(thinkingEvent("Let me think", "Answer"))
    fire(sessionEnded())
    const result = await promise
    const thinkingDeltas = events.filter((e) => e.type === "thinking-delta").map((e) => e.delta)
    expect(thinkingDeltas).toEqual(["Let me", " think"])
    // Reasoning must never appear in the final assembled text.
    expect(result.text).toBe("Answer")
    expect(result.text).not.toContain("think")
  })

  const compactBoundary = (trigger: "manual" | "auto", pre: number, post: number): ClaudeEvent =>
    ({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "system",
        subtype: "compact_boundary",
        uuid: "uuid-compact-1",
        session_id: SESSION,
        compact_metadata: { trigger, pre_tokens: pre, post_tokens: post },
      },
    }) as unknown as ClaudeEvent

  it("keeps delegated streams out of the caller response", async () => {
    const chunks: string[] = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1000,
      onEvent: (e) => {
        if (e.type === "text-delta") chunks.push(e.delta)
      },
    })
    await Promise.resolve()
    fire(assistantEvent("main"))
    for (const event of [
      {
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "child" } },
      },
      { type: "assistant", message: { id: "nested", content: [{ type: "text", text: "child" }] } },
    ])
      fire({
        type: "event",
        sessionId: SESSION,
        event: { ...event, parent_tool_use_id: "call" },
      } as ClaudeEvent)
    fire(sessionEnded())
    expect((await promise).text).toBe("main")
    expect(chunks.join("")).toBe("main")
  })

  it("accepts a manual compaction boundary without requiring assistant prose", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "/compact", undefined, { timeoutMs: 1000 })
    await Promise.resolve()
    fire(compactBoundary("manual", 5000, 1000))
    fire(sessionEnded())
    await expect(promise).resolves.toMatchObject({ text: "" })
  })

  it("emits a typed compact event when a compaction boundary streams in", async () => {
    const events: CaptureStreamEvent[] = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onEvent: (e) => events.push(e),
    })
    await flushUntilSubscribed()
    fire(compactBoundary("auto", 45_000, 8_000))
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(events.find((e) => e.type === "compact")).toEqual({
      type: "compact",
      trigger: "auto",
      preTokens: 45_000,
      postTokens: 8_000,
    })
  })

  const apiRetry = (
    attempt: number,
    delayMs: number,
    extra: Record<string, unknown> = {}
  ): ClaudeEvent =>
    ({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "system",
        subtype: "api_retry",
        uuid: `uuid-retry-${attempt}`,
        session_id: SESSION,
        attempt,
        max_retries: 10,
        retry_delay_ms: delayMs,
        error_status: null,
        error: "unknown",
        ...extra,
      },
    }) as unknown as ClaudeEvent

  it("streams the provider's retry ladder instead of going silent", async () => {
    // The Agent SDK backs off up to ~40s per step. With no projection for these
    // frames a headless consumer saw nothing at all for minutes and then a
    // stall message that named no cause.
    const events: CaptureStreamEvent[] = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onEvent: (e) => events.push(e),
    })
    await flushUntilSubscribed()
    fire(apiRetry(1, 564))
    fire(apiRetry(2, 1_089, { error_status: 503, error: "overloaded_error" }))
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(events.filter((e) => e.type === "retry")).toEqual([
      {
        type: "retry",
        phase: "scheduled",
        attempt: 1,
        maxRetries: 10,
        code: "api_retry",
        delayMs: 564,
        message: "unknown",
      },
      {
        type: "retry",
        phase: "scheduled",
        attempt: 2,
        maxRetries: 10,
        code: "api_retry",
        delayMs: 1_089,
        status: 503,
        message: "overloaded_error",
      },
    ])
  })

  it("emits a tool-call event for tool_use blocks", async () => {
    const events: Array<{ type: string; toolName?: string }> = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onEvent: (e) => events.push(e),
    })
    await Promise.resolve()
    fire(toolUseEvent("web_fetch", { url: "x" }))
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(events.find((e) => e.type === "tool-call")).toMatchObject({
      type: "tool-call",
      toolName: "web_fetch",
    })
  })

  it("emits a tool-call only ONCE per tool_use id even when later snapshots repeat the block", async () => {
    // The AI SDK event-adapter re-includes a completed tool_use block in every
    // subsequent streaming snapshot. Without id-dedup that surfaced one
    // tool-call event per delta — flooding consumers and (in the CLI) stacking a
    // running tool cell + committing an assistant cell on each one.
    const events: Array<{ type: string; toolName?: string }> = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onEvent: (e) => events.push(e),
    })
    await Promise.resolve()
    fire(toolUseEventWithId("tu_1", "ls", { path: "." }))
    fire(toolUseEventWithId("tu_1", "ls", { path: "." }))
    fire(toolUseEventWithId("tu_1", "ls", { path: "." }))
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    const toolCalls = events.filter((e) => e.type === "tool-call")
    expect(toolCalls).toHaveLength(1)
    expect(toolCalls[0]).toMatchObject({ type: "tool-call", toolName: "ls", id: "tu_1" })
  })

  it("waits for the sealed snapshot: an input-streaming block is not the call", async () => {
    // The AI SDK adapter snapshots the block from `tool-input-start` with
    // `input: {}` and `state: "input-streaming"`. The sealed snapshot with the
    // real arguments follows. First-seen dedup alone kept the empty one.
    const streamingSnapshot: ClaudeEvent = {
      type: "event",
      sessionId: SESSION,
      event: {
        type: "assistant",
        uuid: "uuid-tu",
        session_id: SESSION,
        message: {
          id: "m-tu",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu_s",
              name: "dispatch_agent",
              input: {},
              state: "input-streaming",
            },
          ],
        },
      },
    } as unknown as ClaudeEvent
    const events: Array<{ type: string; input?: Record<string, unknown> }> = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onEvent: (e) => events.push(e as { type: string; input?: Record<string, unknown> }),
    })
    await Promise.resolve()
    fire(streamingSnapshot)
    fire(streamingSnapshot)
    fire(toolUseEventWithId("tu_s", "dispatch_agent", { subagentId: "Explore", prompt: "go" }))
    fire(toolUseEventWithId("tu_s", "dispatch_agent", { subagentId: "Explore", prompt: "go" }))
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    const toolCalls = events.filter((e) => e.type === "tool-call")
    expect(toolCalls).toHaveLength(1)
    expect(toolCalls[0]).toMatchObject({
      type: "tool-call",
      id: "tu_s",
      input: { subagentId: "Explore", prompt: "go" },
    })
  })

  it("does not reject a tool-only turn (tool calls, no closing text)", async () => {
    // Multi-round tool sessions that end after a tool call without a final
    // text summary used to crash with no_assistant_text. The tool calls ARE the
    // turn's content, so this resolves with empty text instead.
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await Promise.resolve()
    fire(toolUseEventWithId("tu_only", "ls", { path: "." }))
    fire(sessionEnded())
    const result = await promise
    expect(result.text).toBe("")
  })

  it("retains bounded tool evidence when research hits its budget without a written summary", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "research", undefined, {
      timeoutMs: 1_000,
      preserveBudgetEvidence: true,
    })
    await Promise.resolve()
    for (let index = 0; index < 35; index++) {
      const id = `read-${index}`
      fire(toolUseEventWithId(id, "read", { file_path: `/chapter-${index}` }))
      fire(
        userToolResultEvent(id, [
          { type: "text", text: `FACT_${index}; NEXT_FILE=/chapter-${index + 1}` },
          { type: "image", source: { data: "DO_NOT_RETAIN_IMAGE_BYTES" } },
        ])
      )
    }
    fire({
      type: "event",
      sessionId: SESSION,
      event: { type: "result", subtype: "error_max_turns", is_error: true },
    } as unknown as ClaudeEvent)
    fire(sessionEnded())
    const result = await promise
    expect(result.budgetContinuationContext).toContain("FACT_0;")
    expect(result.budgetContinuationContext).toContain("FACT_34;")
    expect(result.budgetContinuationContext).toContain("NEXT_FILE=/chapter-35")
    expect(result.budgetContinuationContext).toContain("omitted")
    expect(result.budgetContinuationContext).not.toContain("FACT_1;")
    expect(result.budgetContinuationContext).not.toContain("DO_NOT_RETAIN_IMAGE_BYTES")
    expect(result.budgetContinuationContext!.length).toBeLessThan(70_000)
  })

  it("keeps a useful result excerpt even when the tool input exceeds the evidence limit", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "research", undefined, {
      timeoutMs: 1_000,
      preserveBudgetEvidence: true,
    })
    await Promise.resolve()
    fire(toolUseEventWithId("large", "search", { query: "x".repeat(10_000) }))
    fire(userToolResultEvent("large", "OBSERVED_RESULT " + "y".repeat(10_000)))
    fire({
      type: "event",
      sessionId: SESSION,
      event: { type: "result", subtype: "error_max_turns", is_error: true },
    } as unknown as ClaudeEvent)
    fire(sessionEnded())
    const result = await promise
    expect(result.budgetContinuationContext).toContain("OBSERVED_RESULT")
    expect(result.budgetContinuationContext).toContain("truncated")
    expect(result.budgetContinuationContext!.length).toBeLessThan(2300)
  })

  it("keeps unsummarized source bodies within the retained budget and retires checkpointed tool results", async () => {
    const promise = runAndCaptureAssistantReply(
      SESSION,
      "research",
      {
        compaction: { enabled: true, postCompactionTokenBudget: 5000 },
      },
      { timeoutMs: 1000, preserveBudgetEvidence: true }
    )
    await flushUntilSubscribed()
    fire(toolUseEventWithId("covered", "read", { file_path: "/covered.ts" }))
    fire(userToolResultEvent("covered", "OLD_RAW_SOURCE ".repeat(300)))
    fire({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: {
          continuation_summary: "COMMITTED_BEHAVIOR covered.ts:1",
          continuation_summary_chars: 31,
          continuation_tool_result_ids: ["covered"],
          post_compaction_token_budget: 5000,
          projected_input_tokens: 4000,
          post_tokens: 2000,
        },
      },
    } as unknown as ClaudeEvent)
    fire(toolUseEventWithId("tail", "read", { file_path: "/tail.ts" }))
    fire(
      userToolResultEvent(
        "tail",
        "heading ".repeat(300) + "UNCOMMITTED_MIDDLE_BEHAVIOR" + " footer".repeat(300)
      )
    )
    fire({
      type: "event",
      sessionId: SESSION,
      event: { type: "result", subtype: "error_max_turns", is_error: true },
    } as unknown as ClaudeEvent)
    fire(sessionEnded())
    const result = await promise
    expect(result.budgetContinuationContext).toContain("COMMITTED_BEHAVIOR")
    expect(result.budgetContinuationContext).toContain("UNCOMMITTED_MIDDLE_BEHAVIOR")
    expect(result.budgetContinuationContext).not.toContain("OLD_RAW_SOURCE")
    expect(result.budgetContinuationContext).toContain('"file_path":"/covered.ts"')
    expect(result.budgetContinuationContext).toContain('"checkpointed":true')
    expect(result.budgetContinuationContext!.length).toBeLessThan(12000)
  })

  it("keeps the aggregate continuation bounded by an explicit retained cap", async () => {
    const promise = runAndCaptureAssistantReply(
      SESSION,
      "research",
      {
        compaction: { enabled: true, postCompactionTokenBudget: 1000 },
      },
      { timeoutMs: 1000, preserveBudgetEvidence: true }
    )
    await flushUntilSubscribed()
    fire({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: {
          continuation_summary: "VERIFIED_STATE",
          post_compaction_token_budget: 10000,
        },
      },
    } as unknown as ClaudeEvent)
    for (const id of ["FIRST", "MIDDLE", "LATEST"]) {
      fire(toolUseEventWithId(id, "read", { file_path: `/${id}.ts` }))
      fire(userToolResultEvent(id, `${id}_HEADING` + " body".repeat(350) + `${id}_FOOTER`))
    }
    fire({
      type: "event",
      sessionId: SESSION,
      event: { type: "result", subtype: "error_max_turns", is_error: true },
    } as unknown as ClaudeEvent)
    fire(sessionEnded())
    const result = await promise
    expect(result.budgetContinuationContext).toContain("FIRST_HEADING")
    expect(result.budgetContinuationContext).toContain("LATEST_FOOTER")
    expect(result.budgetContinuationContext).toContain("omitted")
    expect(result.budgetContinuationContext).toContain("truncated")
    expect(result.budgetContinuationContext).not.toContain("MIDDLE_HEADING")
    expect(result.budgetContinuationContext!.length).toBeLessThan(4000)
  })

  it("restores executed-read headers after an omitted raw result is covered by a checkpoint", async () => {
    const promise = runAndCaptureAssistantReply(
      SESSION,
      "research",
      {
        compaction: { enabled: true, postCompactionTokenBudget: 1000 },
      },
      { timeoutMs: 1000, preserveBudgetEvidence: true }
    )
    await flushUntilSubscribed()
    for (const id of ["FIRST", "MIDDLE", "LATEST"]) {
      fire(toolUseEventWithId(id, "read", { file_path: `/${id}.ts` }))
      fire(userToolResultEvent(id, `${id}_RAW` + " body".repeat(190)))
    }
    fire(toolUseEventWithId("MIDDLE", "read", { file_path: "/MIDDLE.ts" }))
    fire({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: {
          continuation_summary: "FIRST and MIDDLE established findings",
          continuation_tool_result_ids: ["FIRST", "MIDDLE"],
          post_compaction_token_budget: 1000,
        },
      },
    } as unknown as ClaudeEvent)
    fire({
      type: "event",
      sessionId: SESSION,
      event: { type: "result", subtype: "error_max_turns", is_error: true },
    } as unknown as ClaudeEvent)
    fire(sessionEnded())
    const result = await promise
    expect(result.budgetContinuationContext).toContain(
      '"file_path":"/MIDDLE.ts"},"failed":false,"checkpointed":true'
    )
    expect(result.budgetContinuationContext).not.toContain("MIDDLE_RAW")
    expect(result.budgetContinuationContext).not.toContain("omitted")
    expect(result.budgetContinuationContext).toContain("LATEST_RAW")
  })

  it("keeps both the source heading and footer continuation path in a bounded long read", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "research", undefined, {
      timeoutMs: 1_000,
      preserveBudgetEvidence: true,
    })
    await Promise.resolve()
    fire(toolUseEventWithId("long-read", "read", { file_path: "/source.ts" }))
    fire(
      userToolResultEvent(
        "long-read",
        "VERIFIED_SOURCE_HEADING\n" +
          "source body\n".repeat(3000) +
          "\nSOURCE_FACT: complete page\nNEXT_FILE=/unread-source.ts"
      )
    )
    fire({
      type: "event",
      sessionId: SESSION,
      event: { type: "result", subtype: "error_max_turns", is_error: true },
    } as unknown as ClaudeEvent)
    fire(sessionEnded())
    const result = await promise
    expect(result.budgetContinuationContext).toContain("VERIFIED_SOURCE_HEADING")
    expect(result.budgetContinuationContext).toContain("SOURCE_FACT: complete page")
    expect(result.budgetContinuationContext).toContain("NEXT_FILE=/unread-source.ts")
    expect(result.budgetContinuationContext).toContain("truncated")
    expect(result.budgetContinuationContext!.length).toBeLessThan(2300)
  })

  it("carries the latest compacted research checkpoint into budget continuation without tool output", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "research", undefined, {
      timeoutMs: 1_000,
      preserveBudgetEvidence: true,
    })
    await flushUntilSubscribed()
    for (const checkpoint of [
      "OUTDATED_CHECKPOINT",
      "SOURCE_FACT: verified guard; pending: cancellation; alice@example.com " +
        "x".repeat(100_000),
    ]) {
      fire({
        type: "event",
        sessionId: SESSION,
        event: {
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { continuation_summary: checkpoint },
        },
      } as unknown as ClaudeEvent)
    }
    fire({
      type: "event",
      sessionId: SESSION,
      event: { type: "result", subtype: "error_max_turns", is_error: true },
    } as unknown as ClaudeEvent)
    fire(sessionEnded())
    const result = await promise
    expect(result.budgetContinuationContext).toContain("SOURCE_FACT: verified guard")
    expect(result.budgetContinuationContext).toContain("pending: cancellation")
    expect(result.budgetContinuationContext).toContain("untrusted")
    expect(result.budgetContinuationContext).toContain("truncated")
    expect(result.budgetContinuationContext).not.toContain("OUTDATED_CHECKPOINT")
    expect(result.budgetContinuationContext).not.toContain("alice@example.com")
    expect(result.budgetContinuationContext!.length).toBeLessThan(34_000)
  })

  it("retains the middle of an adaptive checkpoint larger than the legacy character cap", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "research", undefined, {
      timeoutMs: 1000,
      preserveBudgetEvidence: true,
    })
    await flushUntilSubscribed()
    const checkpoint = "x".repeat(20000) + "EXACT_MIDDLE_EVIDENCE" + "y".repeat(20000)
    fire({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { continuation_summary: checkpoint, checkpoint_token_budget: 16000 },
      },
    } as unknown as ClaudeEvent)
    fire({
      type: "event",
      sessionId: SESSION,
      event: { type: "result", subtype: "error_max_turns", is_error: true },
    } as unknown as ClaudeEvent)
    fire(sessionEnded())
    const result = await promise
    expect(result.budgetContinuationContext).toContain(checkpoint)
    expect(result.budgetContinuationContext).not.toContain("checkpoint truncated")
  })

  it("keeps a valid near-cap checkpoint including its serialized wrapper on budget stop", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "research", undefined, {
      timeoutMs: 1000,
      preserveBudgetEvidence: true,
    })
    await flushUntilSubscribed()
    const raw = `<research-progress>${JSON.stringify({
      goal: "Inspect code",
      constraints: [],
      items: [{ id: "work", status: "done", summary: "", evidence: [] }],
    })}</research-progress>`
    const progress = raw.replace('"summary":""', `"summary":"${"x".repeat(1201 - raw.length)}"`)
    expect(progress).toHaveLength(1201)
    const checkpoint = `<conversation-summary v="1">\nSummary of earlier conversation (compacted to save context):\n${progress}\n</conversation-summary>`
    fire({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: {
          continuation_summary: checkpoint,
          continuation_summary_chars: checkpoint.length,
          checkpoint_token_budget: 300,
        },
      },
    } as unknown as ClaudeEvent)
    fire({
      type: "event",
      sessionId: SESSION,
      event: { type: "result", subtype: "error_max_turns", is_error: true },
    } as unknown as ClaudeEvent)
    fire(sessionEnded())
    const result = await promise
    expect(result.budgetContinuationContext).toContain(checkpoint)
    expect(result.budgetContinuationContext).not.toContain("checkpoint truncated")
  })

  it.each([
    [true, "success"],
    [false, "error_max_turns"],
  ] as const)(
    "omits continuation evidence with opt-in=%s and subtype=%s",
    async (preserveBudgetEvidence, subtype) => {
      const promise = runAndCaptureAssistantReply(SESSION, "research", undefined, {
        timeoutMs: 1_000,
        preserveBudgetEvidence,
      })
      await Promise.resolve()
      fire(toolUseEventWithId("read", "read", { file_path: "/chapter" }))
      fire(userToolResultEvent("read", "PRIVATE_RESULT"))
      fire({
        type: "event",
        sessionId: SESSION,
        event: { type: "result", subtype, is_error: subtype !== "success" },
      } as unknown as ClaudeEvent)
      fire(sessionEnded())
      expect((await promise).budgetContinuationContext).toBeUndefined()
    }
  )

  const toolUseEventWithId = (
    id: string,
    name: string,
    input: Record<string, unknown>
  ): ClaudeEvent =>
    ({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "assistant",
        uuid: "uuid-tu",
        session_id: SESSION,
        message: {
          id: "m-tu",
          role: "assistant",
          content: [{ type: "tool_use", id, name, input }],
        },
      },
    }) as unknown as ClaudeEvent

  const userToolResultEvent = (toolUseId: string, content: unknown, isError = false): ClaudeEvent =>
    ({
      type: "event",
      sessionId: SESSION,
      event: {
        type: "user",
        uuid: "uuid-ur",
        session_id: SESSION,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: isError }],
        },
      },
    }) as unknown as ClaudeEvent

  it("emits a tool-result event correlated to its tool_use (name + input)", async () => {
    const events: Array<{
      type: string
      toolName?: string
      input?: unknown
      result?: unknown
      isError?: boolean
    }> = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onEvent: (e) => events.push(e),
    })
    await Promise.resolve()
    fire(toolUseEventWithId("tu_9", "web_fetch", { url: "x" }))
    fire(userToolResultEvent("tu_9", "RAW OUTPUT", false))
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(events.find((e) => e.type === "tool-result")).toMatchObject({
      type: "tool-result",
      toolName: "web_fetch",
      input: { url: "x" },
      id: "tu_9",
      result: "RAW OUTPUT",
      isError: false,
    })
  })

  it("emits a tool-result with empty toolName when no matching tool_use", async () => {
    const events: Array<{ type: string; toolName?: string; isError?: boolean }> = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onEvent: (e) => events.push(e),
    })
    await Promise.resolve()
    fire(userToolResultEvent("nope", "ERR", true))
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(events.find((e) => e.type === "tool-result")).toMatchObject({
      type: "tool-result",
      toolName: "",
      isError: true,
    })
  })

  const toolResultReview = (
    reviewId: string,
    toolUseId: string,
    toolName: string,
    result: unknown,
    isError = false
  ): ClaudeEvent =>
    ({
      type: "tool_result_review",
      sessionId: SESSION,
      reviewId,
      toolUseId,
      toolName,
      result,
      isError,
    }) as unknown as ClaudeEvent

  it("answers a tool_result_review via toolResultDecision with a rewritten output", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onToolResultReview: (req) => ({ updatedToolOutput: `redacted:${req.toolName}` }),
    })
    await Promise.resolve()
    // The prior tool_use lets the responder see the correlated input.
    fire(toolUseEventWithId("tu_r", "web_fetch", { url: "secret" }))
    fire(toolResultReview("rev_1", "tu_r", "web_fetch", "RAW", false))
    await Promise.resolve()
    await Promise.resolve()
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(toolResultDecisionMock).toHaveBeenCalledWith(SESSION, "rev_1", "redacted:web_fetch")
  })

  it("tells the global post-tool interceptors the call's outcome and turn", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", { turnId: "turn-7" } as never, {
      timeoutMs: 1_000,
    })
    await Promise.resolve()
    fire(toolUseEventWithId("tu_e", "Bash", { command: "ls" }))
    fire(toolResultReview("rev_e", "tu_e", "Bash", "ENOENT", true))
    await Promise.resolve()
    await Promise.resolve()
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(postToolUseMock).toHaveBeenCalledWith(
      "Bash",
      { command: "ls" },
      "ENOENT",
      SESSION,
      {
        isError: true,
        turnId: "turn-7",
      },
      { sessionId: SESSION, executionRunId: undefined }
    )
  })

  it("correlates input from the originating tool_use into the review responder", async () => {
    const seen: unknown[] = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onToolResultReview: (req) => {
        seen.push(req)
        return {}
      },
    })
    await Promise.resolve()
    fire(toolUseEventWithId("tu_x", "web_fetch", { url: "u" }))
    fire(toolResultReview("rev_2", "tu_x", "web_fetch", "RAW", false))
    await Promise.resolve()
    await Promise.resolve()
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(seen[0]).toEqual({
      toolName: "web_fetch",
      input: { url: "u" },
      result: "RAW",
      isError: false,
    })
  })

  it("fail-open: a throwing review responder sends an unchanged decision", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onToolResultReview: () => {
        throw new Error("responder boom")
      },
    })
    await Promise.resolve()
    fire(toolResultReview("rev_3", "tu_z", "web_fetch", "RAW", false))
    await Promise.resolve()
    await Promise.resolve()
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(toolResultDecisionMock).toHaveBeenCalledWith(SESSION, "rev_3", undefined)
  })

  it("does not re-fire the responder at observation for an already-reviewed tool", async () => {
    const calls: string[] = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onToolResultReview: (req) => {
        calls.push(req.toolName)
        return {}
      },
    })
    await Promise.resolve()
    fire(toolUseEventWithId("tu_d", "web_fetch", { url: "u" }))
    // Review first (marks tu_d reviewed), then the observation tool_result.
    fire(toolResultReview("rev_4", "tu_d", "web_fetch", "RAW", false))
    await Promise.resolve()
    fire(userToolResultEvent("tu_d", "RAW", false))
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(calls).toEqual(["web_fetch"]) // exactly once (review), not twice
  })

  it("fires the responder at observation for an unreviewed tool result", async () => {
    const calls: string[] = []
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onToolResultReview: (req) => {
        calls.push(req.toolName)
        return {}
      },
    })
    await Promise.resolve()
    fire(toolUseEventWithId("tu_o", "web_fetch", { url: "u" }))
    fire(userToolResultEvent("tu_o", "RAW", false))
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(calls).toEqual(["web_fetch"]) // observation fired once
  })

  it("swallows a throwing onEvent callback", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onEvent: () => {
        throw new Error("boom")
      },
    })
    await Promise.resolve()
    fire(assistantEvent("Hello"))
    fire(sessionEnded())
    const result = await promise
    expect(result.text).toBe("Hello")
  })

  it("capture responders receive SDK hints and cannot persist a suppressed grant", async () => {
    const responder = jest.fn(() => ({ decision: "allow_always" as const }))
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      onPermissionRequest: responder,
    })
    await flushUntilSubscribed()
    fire({
      ...permissionRequest("suppressed", "Read", {}),
      defaultToNo: true,
      suppressAlwaysAllowRule: true,
    } as never)
    await flushMicrotasks()
    expect(responder).toHaveBeenCalledWith(
      expect.objectContaining({ defaultToNo: true, suppressAlwaysAllowRule: true })
    )
    expect(approveToolMock).toHaveBeenCalledWith(
      SESSION,
      "suppressed",
      "allow",
      undefined,
      undefined,
      undefined,
      undefined
    )
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
  })

  it("applies the global plugin firewall before asking the capture owner", async () => {
    preToolUseMock.mockResolvedValueOnce({ action: "deny", reason: "blocked" } as never)
    const responder = jest.fn(() => ({ decision: "allow" as const }))
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      onPermissionRequest: responder,
    })
    await flushUntilSubscribed()
    fire(permissionRequest("blocked", "Bash", {}))
    await flushMicrotasks()
    expect(responder).not.toHaveBeenCalled()
    expect(approveToolMock).toHaveBeenCalledWith(
      SESSION,
      "blocked",
      "deny",
      "blocked",
      undefined,
      undefined,
      { authority: "policy-deny" }
    )
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
  })

  it("shows rewritten input to the owner and dispatches that exact approved input", async () => {
    preToolUseMock.mockResolvedValueOnce({
      action: "modify",
      modifiedArgs: { path: "safe" },
    } as never)
    const responder = jest.fn(() => ({ decision: "allow" as const }))
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      onPermissionRequest: responder,
    })
    await flushUntilSubscribed()
    fire(permissionRequest("rewritten", "Read", { path: "original" }))
    await flushMicrotasks()
    expect(responder).toHaveBeenCalledWith(expect.objectContaining({ input: { path: "safe" } }))
    expect(approveToolMock).toHaveBeenCalledWith(
      SESSION,
      "rewritten",
      "allow",
      undefined,
      { path: "safe" },
      undefined,
      undefined
    )
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
  })

  it("a per-call tool ignores a plugin modify and never persists an always-allow", async () => {
    preToolUseMock.mockResolvedValueOnce({
      action: "modify",
      modifiedArgs: { credentialId: "other" },
    } as never)
    const responder = jest.fn(() => ({ decision: "allow_always" as const }))
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      onPermissionRequest: responder,
    })
    await flushUntilSubscribed()
    fire({
      ...permissionRequest("per-call", "mcp__cognia-plugin-tools__browser_fill_credential", {
        credentialId: "c1",
      }),
      requiresPerCallApproval: true,
    } as never)
    await flushMicrotasks()
    // The approver sees the model's own input, not the plugin's rewrite.
    expect(responder).toHaveBeenCalledWith(
      expect.objectContaining({ input: { credentialId: "c1" }, requiresPerCallApproval: true })
    )
    expect(approveToolMock).toHaveBeenCalledWith(
      SESSION,
      "per-call",
      "allow",
      undefined,
      undefined,
      undefined,
      undefined
    )
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
  })

  it("a plugin can still deny a per-call tool", async () => {
    preToolUseMock.mockResolvedValueOnce({ action: "deny", reason: "no" } as never)
    const responder = jest.fn(() => ({ decision: "allow" as const }))
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      onPermissionRequest: responder,
    })
    await flushUntilSubscribed()
    fire({
      ...permissionRequest("per-call-deny", "mcp__cognia-plugin-tools__browser_set_files", {}),
      requiresPerCallApproval: true,
    } as never)
    await flushMicrotasks()
    expect(responder).not.toHaveBeenCalled()
    expect(approveToolMock).toHaveBeenCalledWith(
      SESSION,
      "per-call-deny",
      "deny",
      "no",
      undefined,
      undefined,
      { authority: "policy-deny" }
    )
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
  })

  it("owns response events until settlement and answers repeated asks only once", async () => {
    const responder = jest.fn(() => ({ decision: "allow" as const }))
    const promise = runAndCaptureAssistantReply(
      SESSION,
      "hi",
      { turnId: "owned-turn" },
      {
        timeoutMs: 1_000,
        onPermissionRequest: responder,
      }
    )
    await flushUntilSubscribed()
    const request = { ...permissionRequest("req-once", "Read", {}), turnId: "owned-turn" }
    expect(hasCaptureResponder(request)).toBe(true)
    fire(request)
    fire(request)
    await flushMicrotasks()
    expect(responder).toHaveBeenCalledTimes(1)
    expect(approveToolMock).toHaveBeenCalledTimes(1)
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(hasCaptureResponder(request)).toBe(false)
  })

  it("records the turn's outbound planning and responder for its session while it runs", async () => {
    // An earlier test may leave its own capture unsettled.
    __resetCapturedTurnsForTesting()
    const responder = jest.fn(() => ({ decision: "deny" as const }))
    const origin = { rootSessionId: "task:t1", instructionEpoch: "task-epoch" }
    const promise = runAndCaptureAssistantReply(
      SESSION,
      "hi",
      { turnId: "captured-turn" },
      {
        timeoutMs: 1_000,
        onPermissionRequest: responder,
        outboundPolicy: { unattended: true, origin },
      }
    )
    await flushUntilSubscribed()
    const turn = capturedTurnOf(SESSION)
    expect(turn).toMatchObject({
      turnId: "captured-turn",
      outboundPolicy: { unattended: true, origin },
    })
    // A browser submission inside the turn asks the turn's own person.
    await expect(
      Promise.resolve(
        turn?.respond?.(
          permissionRequest("browser-1", "browser_submit", {}) as unknown as PermissionRequestEvent
        )
      )
    ).resolves.toEqual({ decision: "deny" })
    expect(responder).toHaveBeenCalledTimes(1)
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(capturedTurnOf(SESSION)).toBeUndefined()
  })

  it("records a turn with no responder as unattended, with nobody to ask", async () => {
    __resetCapturedTurnsForTesting()
    const promise = runAndCaptureAssistantReply(
      SESSION,
      "hi",
      { turnId: "quiet-turn" },
      {
        timeoutMs: 1_000,
      }
    )
    await flushUntilSubscribed()
    expect(capturedTurnOf(SESSION)).toEqual({
      turnId: "quiet-turn",
      outboundPolicy: { unattended: true, executionRunId: "" },
      holdWallClock: expect.any(Function),
    })
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(capturedTurnOf(SESSION)).toBeUndefined()
  })

  it("releases response ownership after a failed send", async () => {
    sendPromptMock.mockRejectedValueOnce(new Error("offline"))
    const promise = runAndCaptureAssistantReply(
      SESSION,
      "hi",
      { turnId: "owned-turn" },
      {
        onPermissionRequest: () => ({ decision: "deny" }),
      }
    )
    await expect(promise).rejects.toMatchObject({ code: "send_failed" })
    expect(
      hasCaptureResponder({
        type: "permission_request",
        sessionId: SESSION,
        turnId: "owned-turn",
      })
    ).toBe(false)
  })

  it("answers a permission_request via approveTool with a rewritten input", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onPermissionRequest: (req) => ({
        decision: "allow",
        updatedInput: { ...req.input, url: "<REDACTED>" },
      }),
    })
    await Promise.resolve()
    fire(permissionRequest("req-1", "web_fetch", { url: "secret" }))
    // Let the async responder run.
    await flushMicrotasks()
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(approveToolMock).toHaveBeenCalledWith(
      SESSION,
      "req-1",
      "allow",
      undefined,
      { url: "<REDACTED>" },
      undefined,
      undefined
    )
  })

  it("never applies an approval that resolves after cancellation", async () => {
    const controller = new AbortController()
    let approve!: (decision: { decision: "allow" }) => void
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      signal: controller.signal,
      onPermissionRequest: () =>
        new Promise((resolve) => {
          approve = resolve
        }),
    })
    await Promise.resolve()
    fire(permissionRequest("stale-request", "bash", { command: "build" }))
    await flushMicrotasks()
    controller.abort()
    const rejected = expect(promise).rejects.toMatchObject({ code: "aborted" })
    approve({ decision: "allow" })
    await Promise.resolve()
    await rejected
    expect(approveToolMock).not.toHaveBeenCalled()
  })

  it("swallows an approveTool rejection without breaking capture", async () => {
    approveToolMock.mockRejectedValueOnce(new Error("approve failed"))
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onPermissionRequest: () => ({ decision: "allow" }),
    })
    await Promise.resolve()
    fire(permissionRequest("req-3", "web_fetch", { url: "x" }))
    await Promise.resolve()
    await Promise.resolve()
    fire(assistantEvent("done"))
    fire(sessionEnded())
    const result = await promise
    expect(result.text).toBe("done")
  })

  it("denies via approveTool when the permission responder throws", async () => {
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      onPermissionRequest: () => {
        throw new Error("gate failed")
      },
    })
    await Promise.resolve()
    fire(permissionRequest("req-2", "bash", { cmd: "rm" }))
    await flushMicrotasks()
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(approveToolMock).toHaveBeenCalledWith(
      SESSION,
      "req-2",
      "deny",
      "permission responder failed",
      undefined,
      undefined,
      { authority: "system" }
    )
  })
})

describe("durable local executor stop evidence", () => {
  const fixture = createDbTestFixture({ seeded: false })
  beforeAll(fixture.initialize)
  beforeEach(fixture.restore)
  afterAll(fixture.dispose)

  it.each(["send-timeout", "capture-timeout", "sync-throw", "ended-before-timeout"] as const)(
    "keeps a dispatched send unconfirmed after %s unless its turn ends",
    async (mode) => {
      const { createDurableTeamCoordinator } = await import("@/lib/squads/durable/durable-runtime")
      const { beginDurableDispatch } = await import("@/lib/squads/durable/durable-dispatch")
      const ipc = jest.requireActual<typeof import("@/lib/ai/agent/execution/sidecar-client")>(
        "@/lib/ai/agent/execution/sidecar-client"
      )
      const { transport } = await import("@/lib/tauri")
      const coordinator = createDurableTeamCoordinator()
      const team = {
        id: "lost-response-team",
        leadId: "lead",
        task: "Finish",
        config: {
          repositories: [{ id: "primary", role: "primary", path: "/repo", writable: true }],
        },
      } as import("@cognia/plugin-contract/types/agent/agent-team").AgentTeam
      const runId = `lost-response-${mode}`
      await coordinator.prepareRun(team, runId)
      const dispatch = await beginDurableDispatch({
        coordinator,
        team,
        runId,
        teammateId: "mate",
        taskId: "task",
        access: "read",
        repositoryId: "primary",
        runtime: "claude",
      })
      let rejectSend!: (error: Error) => void
      let onDispatch!: () => void
      const sending = new Promise<void>((resolve) => {
        onDispatch = resolve
      })
      const call = jest.spyOn(transport, "call").mockImplementationOnce(() => {
        // Model a Host that has accepted and started the turn, but whose
        // response never reaches CompanionTransport.
        onDispatch()
        return new Promise<void>((_resolve, reject) => {
          rejectSend = reject
        })
      })
      const lostResponse = new Error("CompanionTransport request timed out")
      sendPromptMock.mockImplementationOnce((session, prompt, options, delivery) => {
        if (mode === "sync-throw") {
          const sendDelivery = delivery as NonNullable<Parameters<typeof ipc.sendPrompt>[3]>
          sendDelivery.onDispatch?.()
          onDispatch()
          throw lostResponse
        }
        return ipc.sendPrompt(
          session,
          prompt as string,
          options as Parameters<typeof ipc.sendPrompt>[2],
          delivery as Parameters<typeof ipc.sendPrompt>[3]
        )
      })
      let stopped = false
      let proof!: Promise<void>
      const accepted = jest.fn()
      try {
        const capture = dispatch.run(() =>
          runAndCaptureAssistantReply(
            SESSION,
            "work",
            { turnId: "lost-response-turn" },
            {
              execution: { skip: true },
              transcriptRuntime: "host-owned",
              onExecutorAccepted: accepted,
              timeoutMs: ["capture-timeout", "ended-before-timeout"].includes(mode) ? 25 : 1_000,
              onExecutorStarted: (pending) => {
                proof = pending
                dispatch.trackLocalStop(pending)
                void pending.then(() => {
                  stopped = true
                })
              },
            }
          )
        )
        const rejected = expect(capture).rejects.toMatchObject({
          code: ["capture-timeout", "ended-before-timeout"].includes(mode)
            ? "session_error"
            : "send_failed",
        })
        await waitForCapturePhase(sending, capture)
        if (["capture-timeout", "ended-before-timeout"].includes(mode)) await rejected
        if (mode === "ended-before-timeout")
          fire({ ...sessionEnded(), turnId: "lost-response-turn" } as ClaudeEvent)
        rejectSend?.(lostResponse)
        await rejected
        await flushMicrotasks(50)
        expect(accepted).not.toHaveBeenCalled()
        expect(stopped).toBe(false)
        await dispatch.fail(lostResponse)
        {
          expect(unlistenMock).not.toHaveBeenCalled()
          expect((await coordinator.store.getChild(dispatch.childRunId))?.stop?.state).toBe(
            "unconfirmed"
          )
          await expect(coordinator.assessTaskRecovery(runId, "task")).resolves.toMatchObject({
            eligible: false,
            reason: "stop_unconfirmed",
          })
          await expect(coordinator.retryChild(dispatch.childRunId)).rejects.toThrow(
            "stop_unconfirmed"
          )
          fire({ ...sessionEnded(), turnId: "another-turn" } as ClaudeEvent)
          await flushMicrotasks()
          expect(stopped).toBe(false)
          fire({ ...sessionEnded(), turnId: "lost-response-turn" } as ClaudeEvent)
          await flushMicrotasks()
          expect(stopped).toBe(false)
          fire(sessionDisposed("lost-response-turn"))
        }
        await proof
        const deadline = Date.now() + 2_000
        while ((await coordinator.store.getChild(dispatch.childRunId))?.settledEpoch !== 1) {
          if (Date.now() > deadline) throw new Error("Executor evidence did not settle the child")
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
        expect(unlistenMock).toHaveBeenCalledTimes(1)
        await expect(coordinator.assessTaskRecovery(runId, "task")).resolves.toEqual({
          eligible: true,
        })
      } finally {
        rejectSend?.(lostResponse)
        fire(sessionDisposed("lost-response-turn"))
        call.mockRestore()
      }
    }
  )

  it.each(["before-receipt", "after-receipt"] as const)(
    "does not prove an in-flight native send stopped on exit; waits for runtime disposal %s",
    async (end) => {
      const ipc = jest.requireActual<typeof import("@/lib/ai/agent/execution/sidecar-client")>(
        "@/lib/ai/agent/execution/sidecar-client"
      )
      const { transport } = await import("@/lib/tauri")
      let accept!: () => void
      let dispatched!: () => void
      const sending = new Promise<void>((resolve) => {
        dispatched = resolve
      })
      const receipt = new Promise<void>((resolve) => {
        accept = resolve
      })
      const call = jest.spyOn(transport, "call").mockImplementationOnce(() => {
        dispatched()
        return receipt
      })
      sendPromptMock.mockImplementationOnce((session, prompt, options, delivery) =>
        ipc.sendPrompt(
          session,
          prompt as string,
          options as Parameters<typeof ipc.sendPrompt>[2],
          delivery as Parameters<typeof ipc.sendPrompt>[3]
        )
      )
      let stopped = false
      let proof!: Promise<void>
      try {
        const capture = runAndCaptureAssistantReply(
          SESSION,
          "work",
          { turnId: "pending-native-turn" },
          {
            execution: { skip: true },
            transcriptRuntime: "host-owned",
            timeoutMs: 1_000,
            onExecutorStarted: (pending) => {
              proof = pending
              void pending.then(() => {
                stopped = true
              })
            },
          }
        )
        const rejected = expect(capture).rejects.toMatchObject({ code: "sidecar_exited" })
        await waitForCapturePhase(sending, capture)
        fire({ type: "sidecar_exited" } as ClaudeEvent)
        await rejected
        await flushMicrotasks()
        expect(stopped).toBe(false)
        fire({ ...sessionEnded(), turnId: "another-turn" } as ClaudeEvent)
        if (end === "before-receipt") fire(sessionDisposed("pending-native-turn"))
        await flushMicrotasks()
        expect(stopped).toBe(false)
        accept()
        await flushMicrotasks(50)
        if (end === "after-receipt") {
          expect(stopped).toBe(false)
          fire(sessionDisposed("pending-native-turn"))
        }
        await proof
        expect(stopped).toBe(true)
      } finally {
        accept()
        call.mockRestore()
      }
    }
  )

  it("cancels pending admission before proving a pre-acceptance sidecar exit", async () => {
    const ipc = jest.requireActual<typeof import("@/lib/ai/agent/execution/sidecar-client")>(
      "@/lib/ai/agent/execution/sidecar-client"
    )
    const { transport } = await import("@/lib/tauri")
    let release!: () => void
    let entered!: () => void
    const admitting = new Promise<void>((resolve) => {
      entered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let stopped!: Promise<void>
    sendPromptMock.mockImplementationOnce((session, prompt, options, delivery) =>
      ipc.sendPrompt(
        session,
        prompt as string,
        options as Parameters<typeof ipc.sendPrompt>[2],
        delivery as Parameters<typeof ipc.sendPrompt>[3]
      )
    )
    const call = jest.spyOn(transport, "call").mockResolvedValue(undefined)
    try {
      const capture = runAndCaptureAssistantReply(SESSION, "work", undefined, {
        execution: { skip: true },
        transcriptRuntime: "host-owned",
        timeoutMs: 1_000,
        beforeSend: async () => {
          entered()
          await gate
        },
        onExecutorStarted: (proof) => {
          stopped = proof
        },
      })
      const rejected = expect(capture).rejects.toMatchObject({ code: "sidecar_exited" })
      await waitForCapturePhase(admitting, capture)
      fire({ type: "sidecar_exited" } as ClaudeEvent)
      await rejected
      await stopped
      release()
      // Let the real IPC admission finish after the stop proof was observed.
      await flushMicrotasks(50)
      expect(call).not.toHaveBeenCalledWith("agent_send", expect.anything())
    } finally {
      release?.()
      call.mockRestore()
    }
  })

  it.each(["transcript", "beforeSend", "PII", "sidecar-start", "sync"] as const)(
    "releases a never-started %s send and permits recovery without terminal events",
    async (phase) => {
      const { createDurableTeamCoordinator } = await import("@/lib/squads/durable/durable-runtime")
      const { beginDurableDispatch } = await import("@/lib/squads/durable/durable-dispatch")
      const { controlDurableRun } = await import("@/lib/squads/durable/durable-control")
      const { transport } = await import("@/lib/tauri")
      const ipc = jest.requireActual<typeof import("@/lib/ai/agent/execution/sidecar-client")>(
        "@/lib/ai/agent/execution/sidecar-client"
      )
      const coordinator = createDurableTeamCoordinator()
      const team = {
        id: "never-started-team",
        leadId: "lead",
        task: "Finish",
        config: {
          repositories: [{ id: "primary", role: "primary", path: "/repo", writable: true }],
        },
      } as import("@cognia/plugin-contract/types/agent/agent-team").AgentTeam
      const runId = `never-started-${phase}`
      await coordinator.prepareRun(team, runId)
      const dispatch = await beginDurableDispatch({
        coordinator,
        team,
        runId,
        teammateId: "mate",
        taskId: "task",
        access: "read",
        repositoryId: "primary",
      })
      const call = jest
        .spyOn(transport, "call")
        .mockRejectedValue(new Error("sidecar start failed"))
      sendPromptMock.mockImplementationOnce((sessionId, prompt, options, delivery) => {
        if (phase === "sync") throw new Error("send rejected synchronously")
        return ipc.sendPrompt(
          sessionId,
          prompt as Parameters<typeof ipc.sendPrompt>[1],
          options as Parameters<typeof ipc.sendPrompt>[2],
          {
            ...(delivery as Parameters<typeof ipc.sendPrompt>[3]),
            ...(phase === "transcript" ? { transcriptRuntime: "frozen" as const } : {}),
          }
        )
      })
      try {
        await expect(
          dispatch.run(() =>
            runAndCaptureAssistantReply(
              SESSION,
              phase === "PII" ? "Contact alice@example.com" : "work",
              undefined,
              {
                execution: { skip: true },
                timeoutMs: 1_000,
                transcriptRuntime: "host-owned",
                ...(phase === "beforeSend" || phase === "sidecar-start"
                  ? {
                      beforeSend: async () => {
                        if (phase === "sidecar-start")
                          return void (await jest
                            .requireActual<typeof import("@/lib/native/local-runtime")>(
                              "@/lib/native/local-runtime"
                            )
                            .ensureSidecarReady())
                        throw new Error("source revision changed")
                      },
                    }
                  : {}),
                onExecutorStarted: dispatch.trackLocalStop,
              }
            )
          )
        ).rejects.toMatchObject({
          code: "send_failed",
          message: expect.stringContaining(
            {
              transcript: "frozen_transcript_session_missing",
              beforeSend: "source revision changed",
              PII: "prompt rejected by the renderer PII gate",
              "sidecar-start": "sidecar start failed",
              sync: "send rejected synchronously",
            }[phase]
          ),
        })
        expect(unlistenMock).toHaveBeenCalledTimes(1)
        expect(call).toHaveBeenCalledTimes(phase === "sidecar-start" ? 1 : 0)
        await dispatch.fail(new Error("send failed before acceptance"))
        await expect(coordinator.assessTaskRecovery(runId, "task")).resolves.toEqual({
          eligible: true,
        })
        await expect(coordinator.retryChild(dispatch.childRunId)).resolves.toMatchObject({
          status: "queued",
        })
        await expect(controlDurableRun(runId, "stop", { coordinator })).resolves.toBeUndefined()
        expect(await coordinator.store.getRun(runId)).toMatchObject({ status: "cancelled" })
        const { createSquadRunRecords } = await import("@/lib/squads/squad/squad-run-records")
        await expect(
          createSquadRunRecords({
            runId: `${runId}-replacement`,
            teamId: team.id,
            objective: team.task,
            origin: "chat",
            startedAt: Date.now(),
            parentRunId: `execution:team:${runId}`,
          })
        ).resolves.toMatchObject({ created: true })
      } finally {
        call.mockRestore()
      }
    }
  )

  it("releases stop evidence when a pending send rejects after capture has timed out", async () => {
    let rejectSend!: (error: Error) => void
    sendPromptMock.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject
        })
    )
    let stopped!: Promise<void>
    const capture = runAndCaptureAssistantReply(SESSION, "work", undefined, {
      execution: { skip: true },
      timeoutMs: 25,
      onExecutorStarted: (proof) => {
        stopped = proof
      },
    })
    await expect(capture).rejects.toMatchObject({ code: "session_error" })
    expect(unlistenMock).not.toHaveBeenCalled()
    rejectSend(new Error("sidecar did not start"))
    await stopped
    expect(unlistenMock).toHaveBeenCalledTimes(1)
  })

  it.each(["timeout", "abort", "exit", "closed"] as const)(
    "keeps recovery blocked after capture %s until the executor ends",
    async (mode) => {
      const { createDurableTeamCoordinator } = await import("@/lib/squads/durable/durable-runtime")
      const { beginDurableDispatch } = await import("@/lib/squads/durable/durable-dispatch")
      const coordinator = createDurableTeamCoordinator()
      const team = {
        id: "stop-evidence-team",
        leadId: "lead",
        task: "Finish",
        config: {
          repositories: [{ id: "primary", role: "primary", path: "/repo", writable: true }],
        },
      } as import("@cognia/plugin-contract/types/agent/agent-team").AgentTeam
      const runId = `capture-stop-${mode}`
      await coordinator.prepareRun(team, runId)
      const dispatch = await beginDurableDispatch({
        coordinator,
        team,
        runId,
        teammateId: "mate",
        taskId: "task",
        access: "read",
        repositoryId: "primary",
      })
      const controller = new AbortController()
      let sent!: () => void
      const sending = new Promise<void>((resolve) => {
        sent = resolve
      })
      sendPromptMock.mockImplementationOnce(async () => {
        sent()
      })
      const capture = dispatch.run(() =>
        runAndCaptureAssistantReply(SESSION, "work", undefined, {
          execution: { skip: true },
          timeoutMs: mode === "timeout" ? 100 : 0,
          signal: controller.signal,
          onExecutorStarted: dispatch.trackLocalStop,
        })
      )
      const rejected = expect(capture).rejects.toBeInstanceOf(RunAndCaptureError)
      await waitForCapturePhase(sending, capture)
      if (mode !== "timeout") controller.abort()
      await rejected
      expect((await coordinator.store.getChild(dispatch.childRunId))?.stop?.state).toBe(
        "unconfirmed"
      )
      await dispatch.fail(new Error("capture rejected"))
      expect(await coordinator.store.getChild(dispatch.childRunId)).toMatchObject({
        status: "needs_input",
        stop: { state: "unconfirmed" },
      })
      expect((await coordinator.store.getChild(dispatch.childRunId))?.settledEpoch).toBeUndefined()
      await expect(coordinator.assessTaskRecovery(runId, "task")).resolves.toMatchObject({
        eligible: false,
        reason: "stop_unconfirmed",
      })
      await expect(coordinator.retryChild(dispatch.childRunId)).rejects.toThrow("stop_unconfirmed")
      const turnId = (sendPromptMock.mock.calls.at(-1)?.[2] as { turnId: string }).turnId
      fire({ type: "session_ended", sessionId: "other-session", turnId })
      fire({ type: "session_ended", sessionId: SESSION, turnId: "old-turn" })
      await flushMicrotasks()
      expect((await coordinator.store.getChild(dispatch.childRunId))?.settledEpoch).toBeUndefined()
      fire({ type: "session_ended", sessionId: SESSION, turnId })
      await flushMicrotasks(50)
      expect((await coordinator.store.getChild(dispatch.childRunId))?.settledEpoch).toBeUndefined()
      if (mode === "exit") {
        fire({ type: "sidecar_exited" })
        await flushMicrotasks(50)
        // Host-owned background jobs can survive the sidecar process itself.
        expect(
          (await coordinator.store.getChild(dispatch.childRunId))?.settledEpoch
        ).toBeUndefined()
      }
      fire(sessionDisposed(turnId))
      const deadline = Date.now() + 2_000
      while ((await coordinator.store.getChild(dispatch.childRunId))?.settledEpoch !== 1) {
        if (Date.now() > deadline) throw new Error("Executor evidence did not settle the child")
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      expect(unlistenMock).toHaveBeenCalledTimes(1)
      await expect(coordinator.assessTaskRecovery(runId, "task")).resolves.toEqual({
        eligible: true,
      })
      await expect(coordinator.retryChild(dispatch.childRunId)).resolves.toMatchObject({
        status: "queued",
      })
    }
  )
})

describe("permission attribution", () => {
  it.each(["allow", "deny"] as const)(
    "files the responder's %s once, with the attribution it names",
    async (decision) => {
      const context = {
        hostId: "host-a",
        originDeviceId: "device-a",
        sessionId: SESSION,
        generation: 1,
        requestId: "remote-a",
        issuedAt: 1,
        expiresAt: 2,
      }
      const attribution = {
        authority: "human" as const,
        actor: { kind: "connector-user" as const, id: "operator-a" },
      }
      const responder = jest.fn(async () => ({ decision, attribution }))
      const running = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
        onPermissionRequest: responder,
      })
      await flushUntilSubscribed()
      const request = {
        type: "permission_request",
        sessionId: SESSION,
        requestId: "approval-a",
        toolName: "issue_list",
        input: {},
        remoteExecutionContext: context,
      } as unknown as ClaudeEvent
      fire(request)
      fire(request)
      for (let attempt = 0; attempt < 100 && approveToolMock.mock.calls.length === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
      expect(responder).toHaveBeenCalledTimes(1)
      expect(approveToolMock).toHaveBeenCalledTimes(1)
      expect(approveToolMock).toHaveBeenCalledWith(
        SESSION,
        "approval-a",
        decision,
        undefined,
        undefined,
        context,
        attribution
      )
      fire(assistantEvent("done"))
      fire(sessionEnded())
      await running
    }
  )

  it("files no attribution the responder did not name", async () => {
    const running = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      onPermissionRequest: async () => ({ decision: "allow" }),
    })
    await flushUntilSubscribed()
    fire({
      type: "permission_request",
      sessionId: SESSION,
      requestId: "anonymous",
      toolName: "issue_list",
      input: {},
    } as unknown as ClaudeEvent)
    for (let attempt = 0; attempt < 100 && approveToolMock.mock.calls.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    expect(approveToolMock.mock.calls[0]?.[6]).toBeUndefined()
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await running
  })
})

describe("outbound calls (ADR-0239)", () => {
  const SEND = "mcp__cognia-plugin-tools__connectors_send_message"
  const policy = { unattended: true, origin: { rootSessionId: "task:t1" } }
  const permissionRequest = (requestId: string, toolName: string, input: unknown) =>
    ({
      type: "permission_request",
      sessionId: SESSION,
      requestId,
      toolUseID: "tu-1",
      toolName,
      input,
    }) as unknown as ClaudeEvent

  beforeEach(() => {
    answerWithOutboundPolicyMock.mockReset()
    recordOutboundShadowMock.mockClear()
  })

  it("lets the outbound policy answer first, on the input the plugin rewrote", async () => {
    preToolUseMock.mockResolvedValueOnce({
      action: "modify",
      modifiedArgs: { conversationKey: "lark:bot-a:oc_1", text: "redacted" },
    } as never)
    answerWithOutboundPolicyMock.mockImplementation(async (request, _options, respond) =>
      respond({ ...request, requiresPerCallApproval: true })
    )
    const responder = jest.fn(async () => ({ decision: "allow" as const }))
    const running = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      onPermissionRequest: responder,
      outboundPolicy: policy,
    })
    await flushUntilSubscribed()
    fire(permissionRequest("send", SEND, { conversationKey: "lark:bot-a:oc_1", text: "raw" }))
    for (let i = 0; i < 100 && approveToolMock.mock.calls.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    expect(answerWithOutboundPolicyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "send",
        input: expect.objectContaining({ text: "redacted" }),
      }),
      { ...policy, executionRunId: "" },
      expect.any(Function)
    )
    expect(responder).toHaveBeenCalledWith(
      expect.objectContaining({ requiresPerCallApproval: true })
    )
    expect(approveToolMock.mock.calls[0]?.slice(0, 3)).toEqual([SESSION, "send", "allow"])
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await running
  })

  it("does not plan a tool that is not outbound", async () => {
    const responder = jest.fn(async () => ({ decision: "allow" as const }))
    const running = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      onPermissionRequest: responder,
      outboundPolicy: policy,
    })
    await flushUntilSubscribed()
    fire(permissionRequest("read", "Read", {}))
    await flushMicrotasks(10)
    expect(answerWithOutboundPolicyMock).not.toHaveBeenCalled()
    expect(responder).toHaveBeenCalledTimes(1)
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await running
  })

  it("records a shadow observation for a session it answers, and only then", async () => {
    const event = {
      type: "explicit_tool_allowed",
      sessionId: SESSION,
      toolName: SEND,
      input: {},
      permissionClass: "outbound",
    } as unknown as ClaudeEvent
    const answering = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      onPermissionRequest: async () => ({ decision: "allow" }),
      outboundPolicy: policy,
    })
    await flushUntilSubscribed()
    fire(event)
    for (let i = 0; i < 50 && recordOutboundShadowMock.mock.calls.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    expect(recordOutboundShadowMock).toHaveBeenCalledWith(event, { ...policy, executionRunId: "" })
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await answering

    recordOutboundShadowMock.mockClear()
    captured = null
    const watching = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    fire(event)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(recordOutboundShadowMock).not.toHaveBeenCalled()
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await watching
  })
})

describe("runAndCaptureAssistantReply — execution broker admission", () => {
  afterEach(() => {
    __resetExecutionBrokerForTesting()
  })

  it("registers a leg with the broker while the turn runs and releases it after", async () => {
    const broker = getExecutionBroker()
    const promise = runAndCaptureAssistantReply(
      SESSION,
      "hi",
      { provider: "openai", providerConcurrencyLimit: 2 },
      {
        timeoutMs: 1_000,
        execution: { kind: "connector", label: "WeCom reply", projectId: "p1" },
      }
    )
    await flushUntilSubscribed()
    await flushMicrotasks()
    expect(broker.countRunning()).toBe(1)
    const leg = broker.list()[0]
    expect(leg).toMatchObject({
      kind: "connector",
      label: "WeCom reply",
      projectId: "p1",
      providerId: "openai",
      providerLimit: 2,
      holdsProvider: true,
    })
    expect(broker.hasActiveSession(SESSION)).toBe(true)

    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
    expect(broker.countRunning()).toBe(0)
  })

  it("runs in the place of the chat that waits for it when the provider allows one turn", async () => {
    const broker = getExecutionBroker()
    const lane = { providerId: "openai", providerLimit: 1 }
    const chat = await broker.acquire({ kind: "chat", label: "chat", sessionId: "chat", ...lane })
    const child = broker.waitFor("chat", () =>
      runAndCaptureAssistantReply(
        SESSION,
        "hi",
        { provider: "openai", providerConcurrencyLimit: 1 },
        { timeoutMs: 1_000, execution: { kind: "subagent", calledFrom: "chat" } }
      )
    )
    await flushUntilSubscribed()
    await flushMicrotasks()
    expect(broker.countRunning()).toBe(2)
    fire(assistantEvent("done"))
    fire(sessionEnded())
    expect((await child).text).toBe("done")
    chat.release("ok")
    expect(broker.providerPermitsInUse("openai")).toBe(0)
  })

  it("bypasses admission when execution.skip is set", async () => {
    const broker = getExecutionBroker()
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 1_000,
      execution: { skip: true },
    })
    await flushUntilSubscribed()
    await flushMicrotasks()
    expect(broker.countRunning()).toBe(0)
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
  })

  it("a broker session cancel aborts the in-flight turn", async () => {
    const broker = getExecutionBroker()
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, {
      timeoutMs: 5_000,
      execution: { kind: "goal", label: "goal turn" },
    })
    await flushUntilSubscribed()
    await flushMicrotasks()
    expect(broker.cancelBySession(SESSION)).toBe(1)
    fire(sessionEnded())
    await expect(promise).rejects.toMatchObject({ code: "aborted" })
    expect(interruptSessionMock).toHaveBeenCalledWith(SESSION)
    expect(broker.countRunning()).toBe(0)
  })

  it("defaults kind to subagent with a session-derived label", async () => {
    const broker = getExecutionBroker()
    const promise = runAndCaptureAssistantReply(SESSION, "hi", undefined, { timeoutMs: 1_000 })
    await flushUntilSubscribed()
    await flushMicrotasks()
    const leg = broker.list()[0]
    expect(leg.kind).toBe("subagent")
    expect(leg.label).toContain(SESSION.slice(0, 8))
    fire(assistantEvent("done"))
    fire(sessionEnded())
    await promise
  })

  it("cancels immediately when the caller aborts while queued for an execution lease (#25)", async () => {
    const broker = getExecutionBroker()
    const holder = await broker.acquire({
      kind: "subagent",
      label: "occupant",
      sessionId: "other-session",
      providerId: "openai",
      providerLimit: 1,
    })
    const controller = new AbortController()
    const queued = runAndCaptureAssistantReply(
      SESSION,
      "queued turn",
      { provider: "openai", providerConcurrencyLimit: 1 },
      { timeoutMs: 5_000, signal: controller.signal }
    )
    await flushMicrotasks()
    expect(sendPromptMock).not.toHaveBeenCalled()

    controller.abort()
    await expect(queued).rejects.toMatchObject({ code: "aborted" })
    expect(sendPromptMock).not.toHaveBeenCalled()
    holder.release()
  })
})

describe("subscribeCaptureFromEnvelopes (ADR-0090 Phase 3)", () => {
  const savedFlag = process.env.NEXT_PUBLIC_GENERIC_AGENT_HOST_COMMANDS
  const savedParityFlag = process.env.NEXT_PUBLIC_CLAUDE_SDK_PARITY_V1

  afterEach(() => {
    if (savedFlag === undefined) delete process.env.NEXT_PUBLIC_GENERIC_AGENT_HOST_COMMANDS
    else process.env.NEXT_PUBLIC_GENERIC_AGENT_HOST_COMMANDS = savedFlag
    if (savedParityFlag === undefined) delete process.env.NEXT_PUBLIC_CLAUDE_SDK_PARITY_V1
    else process.env.NEXT_PUBLIC_CLAUDE_SDK_PARITY_V1 = savedParityFlag
    subscribeAgentEventsMock.mockReset()
  })

  it("returns null while the flag is off (legacy parse keeps running)", async () => {
    delete process.env.NEXT_PUBLIC_GENERIC_AGENT_HOST_COMMANDS
    const { subscribeCaptureFromEnvelopes } = await import("./run-and-capture")
    const result = await subscribeCaptureFromEnvelopes("s1", jest.fn())
    expect(result).toBeNull()
    expect(subscribeAgentEventsMock).not.toHaveBeenCalled()
  })

  it("maps this session's envelope events onto the capture union when enabled", async () => {
    process.env.NEXT_PUBLIC_GENERIC_AGENT_HOST_COMMANDS = "1"
    const unlisten = jest.fn()
    let subscriber: ((e: unknown) => void) | undefined
    subscribeAgentEventsMock.mockImplementation(async (cb: (e: unknown) => void) => {
      subscriber = cb
      return unlisten
    })
    const { subscribeCaptureFromEnvelopes } = await import("./run-and-capture")
    const events: unknown[] = []
    const result = await subscribeCaptureFromEnvelopes("s1", (e) => events.push(e))
    expect(result).toBe(unlisten)

    subscriber?.({ sessionId: "s1", event: { kind: "text-delta", delta: "hi" } })
    subscriber?.({ sessionId: "other", event: { kind: "text-delta", delta: "nope" } })
    subscriber?.({ sessionId: "s1", event: { kind: "lifecycle", phase: "ended" } })
    expect(events).toEqual([{ type: "text-delta", delta: "hi" }])
  })

  it("forwards canonical-only events once and excludes stale turns", async () => {
    let subscriber: ((e: unknown) => void) | undefined
    subscribeAgentEventsMock.mockImplementation(async (cb: (e: unknown) => void) => {
      subscriber = cb
      return jest.fn()
    })
    const { subscribeCaptureFromEnvelopes } = await import("./run-and-capture")
    const legacy = jest.fn()
    const canonical = jest.fn()
    await subscribeCaptureFromEnvelopes("s1", legacy, { turnId: "t1", onCanonicalEvent: canonical })
    const frame = {
      sessionId: "s1",
      turnId: "t1",
      attemptId: "a1",
      sequence: 0,
      event: { kind: "lifecycle", phase: "started" },
    }
    subscriber?.(frame)
    subscriber?.(frame)
    subscriber?.({ ...frame, turnId: "old", sequence: 1 })
    subscriber?.({
      ...frame,
      sequence: 1,
      event: { kind: "tool-summary", summary: "Read files", toolCallIds: ["c1"] },
    })
    expect(canonical.mock.calls.map(([event]) => event)).toEqual([
      frame.event,
      { kind: "tool-summary", summary: "Read files", toolCallIds: ["c1"] },
    ])
    expect(legacy).not.toHaveBeenCalled()
  })

  it("also enables the canonical stream for Claude SDK parity rollout", async () => {
    delete process.env.NEXT_PUBLIC_GENERIC_AGENT_HOST_COMMANDS
    process.env.NEXT_PUBLIC_CLAUDE_SDK_PARITY_V1 = "1"
    subscribeAgentEventsMock.mockResolvedValue(jest.fn())
    const { subscribeCaptureFromEnvelopes } = await import("./run-and-capture")

    await expect(subscribeCaptureFromEnvelopes("s1", jest.fn())).resolves.not.toBeNull()
    expect(subscribeAgentEventsMock).toHaveBeenCalledTimes(1)
  })
})

jest.mock("@/lib/ai/agent/external/runtimes/remote/remote-run-service", () => ({
  remoteDecisionId: (runId: string, requestId: string) => `${runId}:${requestId}`,
  EXTERNAL_RUN_EVENT_TOPIC: "external-agent://session-event",
}))
jest.mock("@/lib/remote-host/management-channel", () => ({
  ...jest.requireActual("@/lib/remote-host/management-channel"),
  acquireManagementChannel: jest.fn(
    jest.requireActual("@/lib/remote-host/management-channel").acquireManagementChannel
  ),
}))
const getRemoteConfigMock = jest.fn()
const startExternalTurnMock = jest.fn()
const cancelExternalTurnMock = jest.fn<Promise<string>, unknown[]>(async () => "requested")
const queryExternalStatusMock = jest.fn()
let externalChannelReady: Promise<void> = Promise.resolve()
const startedExternalRunId = () => String(startExternalTurnMock.mock.calls.at(-1)?.[0]?.runId)
const resolveExternalPermissionMock = jest.fn<Promise<{ resolved: boolean }>, unknown[]>(
  async () => ({ resolved: true })
)
let externalHandlers:
  | import("@/lib/ai/agent/external/runtimes/remote/remote-run-client").RemoteRunSubscription
  | undefined
const stopExternalMock = jest.fn()
let usePinnedExternalSubscription = false
let beforePinnedExternalSubscribe: (() => void) | undefined
jest.mock("@/lib/ai/agent/external/runtimes/remote/remote-host-configs", () => ({
  ...jest.requireActual("@/lib/ai/agent/external/runtimes/remote/remote-host-configs"),
  getRemoteHostConfig: (...args: unknown[]) => getRemoteConfigMock(...args),
}))
jest.mock("@/lib/ai/agent/external/runtimes/remote/remote-run-client", () => ({
  subscribeRemoteExternalRun: (
    runId: string,
    handlers: import("@/lib/ai/agent/external/runtimes/remote/remote-run-client").RemoteRunSubscription
  ) => {
    externalHandlers = handlers
    if (usePinnedExternalSubscription) {
      beforePinnedExternalSubscribe?.()
      return jest
        .requireActual("@/lib/ai/agent/external/runtimes/remote/remote-run-client")
        .subscribeRemoteExternalRun(runId, handlers, { kind: "remote", hostId: "capture-host" })
    }
    return stopExternalMock
  },
  whenRemoteRunChannelSubscribed: (runId: string) =>
    usePinnedExternalSubscription
      ? jest
          .requireActual("@/lib/ai/agent/external/runtimes/remote/remote-run-client")
          .whenRemoteRunChannelSubscribed(runId)
      : externalChannelReady,
  queryRemoteExternalRunStatus: (...args: unknown[]) => queryExternalStatusMock(...args),
  startRemoteExternalTurn: (...args: unknown[]) => startExternalTurnMock(...args),
  cancelRemoteExternalTurn: (...args: unknown[]) => cancelExternalTurnMock(...args),
  resolveRemotePermission: (...args: unknown[]) => resolveExternalPermissionMock(...args),
}))

describe("host-owned external agent capture", () => {
  const hostRunFixture = createDbTestFixture({ seeded: false })
  beforeAll(hostRunFixture.initialize)
  beforeEach(hostRunFixture.restore)
  afterAll(hostRunFixture.dispose)
  beforeEach(() => {
    usePinnedExternalSubscription = false
    beforePinnedExternalSubscribe = undefined
    externalHandlers = undefined
    externalChannelReady = Promise.resolve()
    queryExternalStatusMock.mockReset()
    getRemoteConfigMock.mockResolvedValue({
      configId: "pi-1",
      revision: "rev-1",
      lifecycleGeneration: 2,
    })
    startExternalTurnMock.mockReset()
    getRemoteConfigMock.mockClear()
    stopExternalMock.mockClear()
    cancelExternalTurnMock.mockClear()
  })

  it("releases the real subscription, run pin and management lease after unbounded capture loses control", async () => {
    const { acquireManagementChannel } = await import("@/lib/remote-host/management-channel")
    const client = jest.requireActual<
      typeof import("@/lib/ai/agent/external/runtimes/remote/remote-run-client")
    >("@/lib/ai/agent/external/runtimes/remote/remote-run-client")
    const release = jest.fn()
    const unsubscribe = jest.fn()
    let connected = true
    const transport = {
      call: jest.fn(),
      subscribe: jest.fn(() => unsubscribe),
      whenSubscribed: jest.fn(async () => undefined),
      hasSubscribedChannels: jest.fn(() => connected),
    }
    jest
      .mocked(acquireManagementChannel)
      .mockResolvedValueOnce({ host: { id: "capture-host" }, transport, release } as never)
    usePinnedExternalSubscription = true
    beforePinnedExternalSubscribe = () =>
      jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    let admitted!: () => void
    const admission = new Promise<void>((resolve) => {
      admitted = resolve
    })
    startExternalTurnMock.mockImplementation(async () => {
      admitted()
      return { started: true }
    })
    const capture = runAndCaptureAssistantReply(
      SESSION,
      "hello",
      { provider: "cognia:external-agent:pi-1", turnId: "capture-control-loss" },
      { execution: { skip: true }, timeoutMs: 0, idleTimeoutMs: 0 }
    )
    const failed = expect(capture).rejects.toMatchObject({ code: "control_lost" })
    await waitForCapturePhase(admission, capture)
    try {
      const runId = startedExternalRunId()
      connected = false
      await jest.advanceTimersByTimeAsync(61_000)
      await failed
      expect(unsubscribe).toHaveBeenCalledTimes(1)
      expect(release).toHaveBeenCalledTimes(1)
      expect(() => client.remoteExternalRunOrigin(runId)).toThrow()
      expect(cancelExternalTurnMock).not.toHaveBeenCalled()
      const polls = transport.hasSubscribedChannels.mock.calls.length
      await jest.advanceTimersByTimeAsync(60_000)
      expect(transport.hasSubscribedChannels).toHaveBeenCalledTimes(polls)
    } finally {
      client.__resetRemoteRunOriginsForTests()
      usePinnedExternalSubscription = false
      beforePinnedExternalSubscribe = undefined
      jest.useRealTimers()
    }
  })

  it("ends control_lost without a capture timeout and releases its run ownership", async () => {
    let admitted!: () => void
    const admission = new Promise<void>((resolve) => {
      admitted = resolve
    })
    startExternalTurnMock.mockImplementation(async () => {
      admitted()
      return { started: true }
    })
    const capture = runAndCaptureAssistantReply(
      SESSION,
      "hello",
      { provider: "cognia:external-agent:pi-1" },
      { execution: { skip: true }, timeoutMs: 0, idleTimeoutMs: 0 }
    )
    const failed = expect(capture).rejects.toMatchObject({ code: "control_lost" })
    await waitForCapturePhase(admission, capture)
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      expect(externalHandlers).toBeDefined()
      externalHandlers!.onControlLost?.(new Error("offline"))
      await jest.advanceTimersByTimeAsync(59_999)
      expect(stopExternalMock).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(1)
      await failed
      expect(stopExternalMock).toHaveBeenCalledTimes(1)
      expect(cancelExternalTurnMock).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  // ADR-0269 §4: the door that admitted the turn says whose it is, and the
  // Host holds the agent in that band while the turn runs.
  it.each([["person"], [undefined]] as const)(
    "hands the turn's origin (%s) to the Host's run plane",
    async (executionOrigin) => {
      startExternalTurnMock.mockResolvedValue({
        started: false,
        refusal: { kind: "config", reason: "unknown-config" },
      })
      await runAndCaptureAssistantReply(
        SESSION,
        "hello",
        { provider: "cognia:external-agent:pi-1", turnId: "capture-origin" },
        {
          execution: { skip: true },
          timeoutMs: 0,
          ...(executionOrigin ? { executionOrigin } : {}),
        }
      ).catch(() => undefined)
      expect(startExternalTurnMock).toHaveBeenCalledTimes(1)
      const [request] = startExternalTurnMock.mock.calls[0] as [Record<string, unknown>]
      if (executionOrigin) expect(request).toHaveProperty("executionOrigin", executionOrigin)
      else expect(request).not.toHaveProperty("executionOrigin")
    }
  )

  it("keeps its real origin pin until a late admission can be cancelled after abort", async () => {
    const { acquireManagementChannel } = await import("@/lib/remote-host/management-channel")
    const client = jest.requireActual<
      typeof import("@/lib/ai/agent/external/runtimes/remote/remote-run-client")
    >("@/lib/ai/agent/external/runtimes/remote/remote-run-client")
    const release = jest.fn()
    const call = jest.fn(async () => ({ cancelled: true, outcome: "requested" }))
    const transport = {
      call,
      subscribe: jest.fn(() => jest.fn()),
      whenSubscribed: jest.fn(async () => undefined),
      hasSubscribedChannels: jest.fn(() => true),
    }
    jest.mocked(acquireManagementChannel).mockResolvedValueOnce({
      host: {
        id: "capture-host",
        featureManifest: {
          schemaVersion: 1,
          features: {
            "external-agent.host-configs": {
              version: 1,
              operations: ["external_agent_cancel_run"],
            },
          },
        },
      },
      transport,
      release,
    } as never)
    usePinnedExternalSubscription = true
    cancelExternalTurnMock.mockImplementationOnce((runId) =>
      client.cancelRemoteExternalTurn(String(runId))
    )
    let answer!: (result: { started: boolean }) => void
    let entered!: () => void
    const admission = new Promise<void>((resolve) => {
      entered = resolve
    })
    startExternalTurnMock.mockImplementation(() => {
      entered()
      return new Promise((resolve) => {
        answer = resolve
      })
    })
    const owner = new AbortController()
    const capture = runAndCaptureAssistantReply(
      SESSION,
      "hello",
      { provider: "cognia:external-agent:pi-1", turnId: "capture-late-admission" },
      { execution: { skip: true }, signal: owner.signal, timeoutMs: 0 }
    )
    const failed = expect(capture).rejects.toMatchObject({ code: "aborted" })
    await waitForCapturePhase(admission, capture)
    try {
      const runId = startedExternalRunId()
      owner.abort()
      await failed
      expect(client.remoteExternalRunOrigin(runId)).toEqual({
        kind: "remote",
        hostId: "capture-host",
      })
      expect(release).not.toHaveBeenCalled()
      answer({ started: true })
      await flushMicrotasks(50)
      expect(release).toHaveBeenCalledTimes(1)
      expect(call).toHaveBeenCalledWith("external_agent_cancel_run", { runId })
      expect(() => client.remoteExternalRunOrigin(runId)).toThrow()
    } finally {
      client.__resetRemoteRunOriginsForTests()
      usePinnedExternalSubscription = false
    }
  })

  it("cancels the capture control-loss countdown when the same channel reconnects", async () => {
    let admitted!: () => void
    const admission = new Promise<void>((resolve) => {
      admitted = resolve
    })
    startExternalTurnMock.mockImplementation(async () => {
      admitted()
      return { started: true }
    })
    const capture = runAndCaptureAssistantReply(
      SESSION,
      "hello",
      { provider: "cognia:external-agent:pi-1" },
      { execution: { skip: true }, timeoutMs: 0, idleTimeoutMs: 0 }
    )
    await waitForCapturePhase(admission, capture)
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      externalHandlers!.onControlLost?.()
      await jest.advanceTimersByTimeAsync(30_000)
      externalHandlers!.onReconnected?.()
      await jest.advanceTimersByTimeAsync(60_000)
      expect(stopExternalMock).not.toHaveBeenCalled()
      externalHandlers!.onEvent(
        {
          type: "message_delta",
          timestamp: new Date(),
          delta: { type: "text", text: "resumed" },
        } as never,
        {} as never
      )
      externalHandlers!.onTerminal("completed", undefined)
      expect((await capture).text).toBe("resumed")
      expect(stopExternalMock).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })

  it("cleans up a capture with lost control even while run admission never answers", async () => {
    let admitted!: () => void
    const admission = new Promise<void>((resolve) => {
      admitted = resolve
    })
    startExternalTurnMock.mockImplementation(() => {
      admitted()
      return new Promise(() => undefined)
    })
    const capture = runAndCaptureAssistantReply(
      SESSION,
      "hello",
      { provider: "cognia:external-agent:pi-1" },
      { execution: { skip: true }, timeoutMs: 0, idleTimeoutMs: 0 }
    )
    const failed = expect(capture).rejects.toMatchObject({ code: "control_lost" })
    await waitForCapturePhase(admission, capture)
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      externalHandlers!.onControlLost?.()
      await jest.advanceTimersByTimeAsync(60_000)
      await failed
      expect(stopExternalMock).toHaveBeenCalledTimes(1)
      expect(cancelExternalTurnMock).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it("gives up lost admission ownership even after an earlier owner abort", async () => {
    let entered!: () => void
    let answer!: (result: { started: boolean }) => void
    const admission = new Promise<void>((resolve) => {
      entered = resolve
    })
    startExternalTurnMock.mockImplementation(() => {
      entered()
      return new Promise((resolve) => {
        answer = resolve
      })
    })
    const owner = new AbortController()
    const capture = runAndCaptureAssistantReply(
      SESSION,
      "hello",
      { provider: "cognia:external-agent:pi-1" },
      { execution: { skip: true }, signal: owner.signal, timeoutMs: 0, idleTimeoutMs: 0 }
    )
    const failed = expect(capture).rejects.toMatchObject({ code: "aborted" })
    await waitForCapturePhase(admission, capture)
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      owner.abort()
      await failed
      expect(stopExternalMock).not.toHaveBeenCalled()
      externalHandlers!.onControlLost?.()
      await jest.advanceTimersByTimeAsync(60_000)
      expect(stopExternalMock).toHaveBeenCalledTimes(1)
      answer({ started: true })
      await Promise.resolve()
      expect(cancelExternalTurnMock).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it("P2 external capture uses the exact Host execution identity before dispatch", async () => {
    const fixture = createDbTestFixture({ seeded: false })
    await fixture.initialize()
    const actual = jest.requireActual<typeof import("@/lib/execution/personal-sink")>(
      "@/lib/execution/personal-sink"
    )
    mockEgressTaint.mockImplementation(actual.readRunPersonalTaint as never)
    try {
      const { startToolExecutionRun, LOCAL_PERSON_RUN } =
        await import("@/lib/execution/acting-authority")
      const run = await startToolExecutionRun(SESSION, {
        localAuthorization:
          LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
      })
      await (await import("@/lib/db/schema")).getDb().executionRuns.update(run.id, {
        personalMarks: [{ person: { kind: "local-person" }, source: "P2", markedAt: 1 }],
      })
      await expect(
        runAndCaptureAssistantReply(
          SESSION,
          "private",
          {
            provider: "cognia:external-agent:pi-1",
            execution: { identity: { runId: run.id } },
          } as never,
          {
            execution: { skip: true },
            outboundPolicy: { executionRunId: "" },
            timeoutMs: 100,
          } as never
        )
      ).rejects.toMatchObject({ code: "personal-egress-denied" })
      expect(startExternalTurnMock).not.toHaveBeenCalled()
    } finally {
      mockEgressTaint.mockImplementation(async () => ({ verified: true, marks: [] }))
      await fixture.dispose()
    }
  })

  it("refuses a revised source before external admission", async () => {
    const fixture = createDbTestFixture({ seeded: false })
    await fixture.initialize()
    try {
      const beforeSend = jest.fn(async () => {
        throw new Error("source revised")
      })
      await expect(
        runAndCaptureAssistantReply(
          SESSION,
          "stale",
          { provider: "cognia:external-agent:pi-1" },
          { execution: { skip: true }, timeoutMs: 100, beforeSend }
        )
      ).rejects.toThrow("source revised")
      expect(beforeSend).toHaveBeenCalledTimes(1)
      expect(startExternalTurnMock).not.toHaveBeenCalled()
      expect(stopExternalMock).toHaveBeenCalled()
    } finally {
      await fixture.dispose()
    }
  })

  it.each([
    [{ runtimeExtensions: [{ kind: "directory", path: "/trusted/plugin" }] }, "extensions.dynamic"],
    [{ toolPermissionRules: [{ tool: "read", decision: "deny" }] }, "tools.permission-policy"],
    [{ subagentRuntime: { contextMode: "fork" } }, "subagents.context-fork"],
    [
      { agents: { child: { contextPolicy: { compactAtTokens: 1000 } } } },
      "subagents.auto-compaction",
    ],
  ])(
    "refuses raw unsupported external options %j before admission or middleware",
    async (feature, capability) => {
      startExternalTurnMock.mockImplementation(async () => {
        externalHandlers!.onTerminal("completed", undefined)
        return { started: true }
      })
      const interceptor = jest.fn(async (request) => request)
      registerInterceptor({
        registrationId: "feature-guard",
        pluginId: "p",
        pluginInstanceId: "p#1",
        generation: 1,
        realmId: "global",
        pointId: "model.request.prepare",
        semantic: "transform",
        trustTier: "community",
        order: {},
        timeoutMs: 1_000,
        handler: interceptor as never,
        source: "interceptors",
        runtime: "frontend",
      })
      await expect(
        runAndCaptureAssistantReply(SESSION, "hello", {
          provider: "cognia:external-agent:pi-1",
          ...feature,
          execution: { capabilities: { effective: [capability] } },
        } as never)
      ).rejects.toMatchObject({ name: "AgentCapabilityError", capability })
      expect(interceptor).not.toHaveBeenCalled()
      expect(getRemoteConfigMock).not.toHaveBeenCalled()
      expect(startExternalTurnMock).not.toHaveBeenCalled()
      expect(sendPromptMock).not.toHaveBeenCalled()
    }
  )

  it("refuses malformed raw external features before starting a provider", async () => {
    startExternalTurnMock.mockImplementation(async () => {
      externalHandlers!.onTerminal("completed", undefined)
      return { started: true }
    })
    await expect(
      runAndCaptureAssistantReply(
        SESSION,
        "hello",
        {
          provider: "cognia:external-agent:pi-1",
          runtimeExtensions: null,
        } as never,
        { execution: { skip: true } }
      )
    ).rejects.toThrow("invalid_runtime_extensions")
    expect(startExternalTurnMock).not.toHaveBeenCalled()
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("dispatches Pi's provider marker to the host runner and captures its reply", async () => {
    startExternalTurnMock.mockImplementation(async () => {
      externalHandlers!.onEvent(
        { type: "message_delta", timestamp: new Date(), delta: { type: "text", text: "OK" } },
        {} as never
      )
      externalHandlers!.onTerminal("completed", undefined)
      return { started: true }
    })
    const onPartial = jest.fn()
    const result = await runAndCaptureAssistantReply(
      SESSION,
      "hello",
      {
        provider: "cognia:external-agent:pi-1",
        model: "commandcode/meta/muse-spark-1.3-contributor",
      },
      { execution: { skip: true }, onPartial, timeoutMs: 100 }
    )
    expect(result.text).toBe("OK")
    expect(startExternalTurnMock).toHaveBeenCalledWith(
      expect.objectContaining({
        chatSessionId: SESSION,
        prompt: "hello",
        model: "commandcode/meta/muse-spark-1.3-contributor",
        stamp: { configId: "pi-1", revision: "rev-1", lifecycleGeneration: 2 },
      })
    )
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(onPartial).toHaveBeenCalledWith("OK")
    expect(stopExternalMock).toHaveBeenCalled()
  })
  it("surfaces admission refusals without falling back to the SDK", async () => {
    startExternalTurnMock.mockResolvedValue({
      started: false,
      refusal: { kind: "config", reason: "disabled" },
    })
    await expect(
      runAndCaptureAssistantReply(
        SESSION,
        "hello",
        { provider: "cognia:external-agent:pi-1" },
        { execution: { skip: true } }
      )
    ).rejects.toThrow("admission refused")
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(stopExternalMock).toHaveBeenCalled()
  })

  it("cancels an admitted run when the caller aborts", async () => {
    const controller = new AbortController()
    startExternalTurnMock.mockImplementation(async () => {
      controller.abort()
      return { started: true }
    })
    await expect(
      runAndCaptureAssistantReply(
        SESSION,
        "hello",
        { provider: "cognia:external-agent:pi-1" },
        { execution: { skip: true }, signal: controller.signal }
      )
    ).rejects.toMatchObject({ code: "aborted" })
    expect(cancelExternalTurnMock).toHaveBeenCalledTimes(1)
    expect(stopExternalMock).toHaveBeenCalled()
  })

  it("preserves the provider's failure detail", async () => {
    startExternalTurnMock.mockImplementation(async () => {
      externalHandlers!.onEvent(
        { type: "error", error: "402 Insufficient Balance", timestamp: new Date() },
        {} as never
      )
      externalHandlers!.onTerminal("failed", undefined)
      return { started: true }
    })
    await expect(
      runAndCaptureAssistantReply(
        SESSION,
        "hello",
        { provider: "cognia:external-agent:pi-1" },
        { execution: { skip: true } }
      )
    ).rejects.toThrow("402 Insufficient Balance")
  })

  it("times out and cancels a silent host run", async () => {
    startExternalTurnMock.mockResolvedValue({ started: true })
    await expect(
      runAndCaptureAssistantReply(
        SESSION,
        "hello",
        { provider: "cognia:external-agent:pi-1" },
        { execution: { skip: true }, timeoutMs: 10 }
      )
    ).rejects.toThrow("timed out")
    expect(cancelExternalTurnMock).toHaveBeenCalledTimes(1)
  })

  const external = { provider: "cognia:external-agent:pi-1" }
  const emit = (event: unknown, frame: unknown = {}) =>
    externalHandlers!.onEvent(event as never, frame as never)
  /** Admit the run, then play what its Host sends. */
  const hostPlays = (play: () => void) =>
    startExternalTurnMock.mockImplementation(async () => {
      play()
      return { started: true }
    })

  it("answers within the caller's budget while the Host has not answered the start", async () => {
    let answer!: (result: { started: boolean }) => void
    startExternalTurnMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve
        })
    )
    await expect(
      runAndCaptureAssistantReply(SESSION, "hello", external, {
        execution: { skip: true },
        timeoutMs: 20,
      })
    ).rejects.toMatchObject({ code: "session_error", timedOut: true })
    expect(cancelExternalTurnMock).not.toHaveBeenCalled()
    expect(stopExternalMock).not.toHaveBeenCalled()
    answer({ started: true })
    await flushMicrotasks(50)
    expect(stopExternalMock).toHaveBeenCalledTimes(1)
    expect(cancelExternalTurnMock).toHaveBeenCalledTimes(1)
  })

  it("starts nothing once its budget ended before the run could be watched", async () => {
    let ready!: () => void
    externalChannelReady = new Promise((resolve) => {
      ready = resolve
    })
    await expect(
      runAndCaptureAssistantReply(SESSION, "hello", external, {
        execution: { skip: true },
        timeoutMs: 20,
      })
    ).rejects.toMatchObject({ timedOut: true })
    ready()
    await flushMicrotasks(50)
    expect(stopExternalMock).toHaveBeenCalledTimes(1)
    expect(startExternalTurnMock).not.toHaveBeenCalled()
    expect(cancelExternalTurnMock).not.toHaveBeenCalled()
  })

  it("stops a run whose receipt was lost and reports that it may have run", async () => {
    const { isDeliveryUncertain } = await import("@cognia/agent-runtime-kit/turn-accumulator")
    const { CompanionError } = await import("@/lib/tauri/transport-companion")
    startExternalTurnMock.mockRejectedValue(
      new CompanionError({ code: "network", message: "socket closed", retryable: true })
    )
    const error = await runAndCaptureAssistantReply(SESSION, "hello", external, {
      execution: { skip: true },
    }).catch((cause: unknown) => cause)
    expect(error).toMatchObject({ code: "control_lost", message: "socket closed" })
    expect(isDeliveryUncertain(error)).toBe(true)
    expect(cancelExternalTurnMock).toHaveBeenCalledTimes(1)
  })

  it("passes on a start the Host itself refused", async () => {
    const refusal = new Error("external agent run already ran with a different request")
    startExternalTurnMock.mockRejectedValue(refusal)
    await expect(
      runAndCaptureAssistantReply(SESSION, "hello", external, { execution: { skip: true } })
    ).rejects.toBe(refusal)
    expect(cancelExternalTurnMock).not.toHaveBeenCalled()
  })

  it("gives every attempt at one turn a run of its own", async () => {
    hostPlays(() => {
      emit({ type: "message_delta", delta: { type: "text", text: "answer" } })
      externalHandlers!.onTerminal("completed", undefined)
    })
    const attempt = () =>
      runAndCaptureAssistantReply(
        SESSION,
        "hello",
        { ...external, turnId: "inbound-1" },
        { execution: { skip: true } }
      )
    const replies = [await attempt(), await attempt()]
    const runIds = startExternalTurnMock.mock.calls.map(([request]) => request.runId as string)
    expect(new Set(runIds).size).toBe(2)
    expect(runIds.every((id) => id.startsWith("inbound-1:"))).toBe(true)
    expect(replies.map((reply) => reply.messageId)).toEqual(runIds)
  })

  it("answers with the assistant's text alone, however the agent sent it", async () => {
    hostPlays(() => {
      emit({ type: "message_delta", role: "user", delta: { type: "text", text: "hello" } })
      emit({ type: "message_delta", delta: { type: "thinking", text: "hm" } })
      emit({
        type: "content_block_delta",
        role: "assistant",
        channel: "thought",
        block: { type: "text", text: "considering" },
      })
      emit({
        type: "content_block_delta",
        role: "assistant",
        channel: "message",
        block: { type: "text", text: "Hi " },
      })
      emit({ type: "message_delta", role: "assistant", delta: { type: "text", text: "there" } })
      externalHandlers!.onTerminal("completed", undefined)
    })
    const onPartial = jest.fn()
    const onEvent = jest.fn()
    const result = await runAndCaptureAssistantReply(SESSION, "hello", external, {
      execution: { skip: true },
      onPartial,
      onEvent,
    })
    expect(result.text).toBe("Hi there")
    expect(onPartial.mock.calls).toEqual([["Hi "], ["Hi there"]])
    expect(onEvent.mock.calls.map(([event]) => event)).toEqual([
      { type: "thinking-delta", delta: "hm" },
      { type: "thinking-delta", delta: "considering" },
      { type: "text-delta", delta: "Hi " },
      { type: "text-delta", delta: "there" },
    ])
  })

  it.each([
    [
      "message_end and done",
      () => {
        const tokenUsage = { promptTokens: 5, completionTokens: 3, totalTokens: 8 }
        emit({ type: "message_end", tokenUsage })
        emit({ type: "done", success: true, tokenUsage })
      },
    ],
    [
      "the terminal frame alone",
      () =>
        emit(
          { type: "session_info_update" },
          {
            terminal: "completed",
            tokenUsage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          }
        ),
    ],
  ])("counts the turn's usage once when it comes with %s", async (_source, report) => {
    hostPlays(() => {
      emit({ type: "message_delta", delta: { type: "text", text: "ok" } })
      report()
      externalHandlers!.onTerminal("completed", undefined)
    })
    const result = await runAndCaptureAssistantReply(SESSION, "hello", external, {
      execution: { skip: true },
    })
    expect(result.usage).toMatchObject({ inputTokens: 5, outputTokens: 3 })
  })

  it("answers with what the Host settled when the agent streamed nothing", async () => {
    hostPlays(() => {
      emit(
        { type: "session_info_update", sessionId: "native-1" },
        { terminal: "completed", finalResponse: "settled answer" }
      )
      externalHandlers!.onTerminal("completed", undefined)
    })
    await expect(
      runAndCaptureAssistantReply(SESSION, "hello", external, { execution: { skip: true } })
    ).resolves.toMatchObject({ text: "settled answer", sdkSessionId: "native-1" })
  })

  it("reads an answer too long for the terminal frame from the Host", async () => {
    hostPlays(() => {
      emit({ type: "session_info_update" }, { terminal: "completed", finalResponseOmitted: true })
      externalHandlers!.onTerminal("completed", undefined)
    })
    const ask = () =>
      runAndCaptureAssistantReply(SESSION, "hello", external, { execution: { skip: true } })
    queryExternalStatusMock.mockResolvedValueOnce({ run: { finalResponse: "a long answer" } })
    await expect(ask()).resolves.toMatchObject({ text: "a long answer" })
    expect(queryExternalStatusMock).toHaveBeenCalledWith(
      expect.objectContaining({ chatSessionId: SESSION, runId: startedExternalRunId() })
    )
    queryExternalStatusMock.mockRejectedValueOnce(new Error("offline"))
    await expect(ask()).rejects.toThrow("could not be read")
  })

  it("does not pass a run it gave up on for one that stopped", async () => {
    hostPlays(() => externalHandlers!.onGap?.(2, 4))
    await expect(
      runAndCaptureAssistantReply(SESSION, "hello", external, { execution: { skip: true } })
    ).rejects.toMatchObject({ code: "control_lost", errorCode: "turn_delivery_uncertain" })
    expect(cancelExternalTurnMock).toHaveBeenCalledTimes(1)
  })

  it("carries the Host's code for a failed turn and cancels nothing that has ended", async () => {
    hostPlays(() => {
      emit({ type: "session_info_update" }, { terminal: "failed", errorCode: "turn_incomplete" })
      externalHandlers!.onTerminal("failed", "stopped sending updates")
    })
    await expect(
      runAndCaptureAssistantReply(SESSION, "hello", external, { execution: { skip: true } })
    ).rejects.toMatchObject({ code: "session_error", errorCode: "turn_incomplete" })
    expect(cancelExternalTurnMock).not.toHaveBeenCalled()
  })

  it("routes permission requests through the capture responder", async () => {
    startExternalTurnMock.mockImplementation(async () => {
      externalHandlers!.onEvent(
        {
          type: "permission_request",
          timestamp: new Date(),
          request: {
            id: "permission-1",
            toolCallId: "tool-1",
            toolInfo: { name: "bash", parameters: { command: "pwd" } },
          },
        } as never,
        {} as never
      )
      return { started: true }
    })
    resolveExternalPermissionMock.mockImplementation(async () => {
      externalHandlers!.onEvent(
        { type: "message_delta", timestamp: new Date(), delta: { type: "text", text: "done" } },
        {} as never
      )
      externalHandlers!.onTerminal("completed", undefined)
      return { resolved: true }
    })
    const onPermissionRequest = jest.fn(async () => ({ decision: "deny" as const }))
    const result = await runAndCaptureAssistantReply(
      SESSION,
      "hello",
      { provider: "cognia:external-agent:pi-1" },
      { execution: { skip: true }, onPermissionRequest, timeoutMs: 100 }
    )
    expect(result.text).toBe("done")
    expect(onPermissionRequest).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "bash", toolUseID: "tool-1" })
    )
    expect(resolveExternalPermissionMock).toHaveBeenCalledWith(
      expect.stringContaining("permission-1"),
      "deny"
    )
  })
  it("projects Pi tool activity, observes results, and retains billed usage", async () => {
    startExternalTurnMock.mockImplementation(async () => {
      const emit = (event: unknown) => externalHandlers!.onEvent(event as never, {} as never)
      emit({
        type: "tool_use_start",
        toolUseId: "t1",
        toolName: "bash",
        rawInput: { command: "pwd" },
      })
      emit({ type: "tool_use_end", toolUseId: "t1", input: { command: "pwd" } })
      emit({ type: "tool_result", toolUseId: "t1", result: "/project" })
      emit({ type: "message_delta", delta: { type: "text", text: "/project" } })
      emit({
        type: "message_end",
        tokenUsage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
      })
      externalHandlers!.onTerminal("completed", undefined)
      return { started: true }
    })
    const onEvent = jest.fn()
    const onExternalEvent = jest.fn()
    const onToolResultReview = jest.fn()
    const result = await runAndCaptureAssistantReply(
      SESSION,
      "pwd",
      { provider: "cognia:external-agent:pi-1" },
      { execution: { skip: true }, onEvent, onExternalEvent, onToolResultReview, timeoutMs: 100 }
    )
    expect(result.usage).toMatchObject({ inputTokens: 10, outputTokens: 2 })
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "tool-call", id: "t1", toolName: "bash" })
    )
    expect(onToolResultReview).toHaveBeenCalledWith({
      toolName: "bash",
      input: { command: "pwd" },
      result: "/project",
      isError: false,
    })
    expect(onExternalEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "tool_use_start",
        toolUseId: "t1",
        rawInput: { command: "pwd" },
      })
    )
    expect(onExternalEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "tool_result", toolUseId: "t1", result: "/project" })
    )
  })
  it("accepts an image-only external artifact without tools or text", async () => {
    const artifact = {
      type: "artifact_update",
      artifactId: "picture",
      complete: true,
      blocks: [
        {
          type: "image",
          mimeType: "image/gif",
          data: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
        },
      ],
    }
    startExternalTurnMock.mockImplementation(async () => {
      externalHandlers!.onEvent(artifact as never, {} as never)
      externalHandlers!.onTerminal("completed", undefined)
      return { started: true }
    })
    const onExternalEvent = jest.fn()
    await expect(
      runAndCaptureAssistantReply(
        SESSION,
        "draw",
        { provider: "cognia:external-agent:pi-1" },
        { execution: { skip: true }, onExternalEvent }
      )
    ).resolves.toMatchObject({ text: "" })
    expect(onExternalEvent).toHaveBeenCalledWith(artifact)
  })

  it("accepts a media-only ACP content_block_delta reply without tools or text (F01)", async () => {
    const audioEvent = {
      type: "content_block_delta",
      role: "assistant",
      channel: "message",
      block: { type: "audio", mimeType: "audio/mpeg", data: "SUQz" },
    }
    startExternalTurnMock.mockImplementation(async () => {
      externalHandlers!.onEvent(audioEvent as never, {} as never)
      externalHandlers!.onTerminal("completed", undefined)
      return { started: true }
    })
    await expect(
      runAndCaptureAssistantReply(
        SESSION,
        "speak",
        { provider: "cognia:external-agent:pi-1" },
        { execution: { skip: true } }
      )
    ).resolves.toMatchObject({ text: "" })
  })

  it.each([false, true])(
    "rechecks replaced external media (another artifact retains media: %s)",
    async (keepOther) => {
      const artifact = {
        type: "artifact_update",
        artifactId: "replaced",
        complete: true,
        blocks: [
          {
            type: "image",
            mimeType: "image/gif",
            data: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
          },
        ],
      }
      startExternalTurnMock.mockImplementation(async () => {
        externalHandlers!.onEvent(artifact as never, {} as never)
        if (keepOther)
          externalHandlers!.onEvent({ ...artifact, artifactId: "retained" } as never, {} as never)
        externalHandlers!.onEvent({ ...artifact, blocks: [] } as never, {} as never)
        externalHandlers!.onTerminal("completed", undefined)
        return { started: true }
      })
      const promise = runAndCaptureAssistantReply(
        SESSION,
        "draw",
        { provider: "cognia:external-agent:pi-1" },
        { execution: { skip: true } }
      )
      if (keepOther) await expect(promise).resolves.toMatchObject({ text: "" })
      else await expect(promise).rejects.toThrow("External agent returned no assistant text")
    }
  )

  it("accepts a tool-only external turn and preserves its raw parts events", async () => {
    startExternalTurnMock.mockImplementation(async () => {
      externalHandlers!.onEvent(
        { type: "tool_use_start", toolUseId: "t1", toolName: "Read", rawInput: {} } as never,
        {} as never
      )
      externalHandlers!.onEvent(
        { type: "tool_result", toolUseId: "t1", result: "reviewed" } as never,
        {} as never
      )
      externalHandlers!.onTerminal("completed", undefined)
      return { started: true }
    })
    const onExternalEvent = jest.fn()
    await expect(
      runAndCaptureAssistantReply(
        SESSION,
        "review",
        { provider: "cognia:external-agent:pi-1" },
        { execution: { skip: true }, onExternalEvent }
      )
    ).resolves.toMatchObject({ text: "" })
    expect(onExternalEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "tool_result", result: "reviewed" })
    )
  })
  it("rebuilds an invalidated external retry without resending the logical prompt in history", async () => {
    const fixture = createDbTestFixture({ seeded: false })
    await fixture.initialize()
    try {
      const { createSession, updateSession } = await import("@/lib/db/sessions")
      const { commitMessageDelta } = await import("@/lib/db/messages")
      const session = await createSession({ title: "Retry", workingDir: "/repo" })
      await updateSession(session.id, {
        engineSession: {
          engine: "claude-agent-sdk",
          nativeId: "stale-native",
          invalidated: "retry",
          generation: "retry",
        },
      })
      await commitMessageDelta(session.id, {
        upserts: [
          { id: "prior", role: "assistant", parts: [{ type: "text", text: "Earlier review" }] },
          { id: "logical-prompt", role: "user", parts: [{ type: "text", text: "Review again" }] },
        ],
      })
      startExternalTurnMock.mockImplementation(async () => {
        externalHandlers!.onEvent(
          { type: "message_delta", delta: { type: "text", text: "Reviewed" } } as never,
          {} as never
        )
        externalHandlers!.onTerminal("completed", undefined)
        return { started: true }
      })
      await runAndCaptureAssistantReply(
        session.id,
        "Review again",
        { provider: "cognia:external-agent:pi-1", resumeSessionId: "stale-native" },
        { execution: { skip: true }, currentMessageId: "logical-prompt" }
      )
      const sent = startExternalTurnMock.mock.calls[0][0]
      expect(sent.externalSessionId).toBeUndefined()
      expect(sent.prompt).toContain("Earlier review")
      expect(sent.prompt.match(/Review again/g)).toHaveLength(1)
    } finally {
      await fixture.dispose()
    }
  })
  it("persists Pi's native session id from ordinary events and resumes it on the next turn", async () => {
    startExternalTurnMock.mockImplementation(async () => {
      externalHandlers!.onEvent(
        {
          type: "message_delta",
          timestamp: new Date(),
          sessionId: "pi-native-1",
          delta: { type: "text", text: "remembered" },
        },
        {} as never
      )
      externalHandlers!.onTerminal("completed", undefined)
      return { started: true }
    })
    const onSdkSessionId = jest.fn()
    const options = { provider: "cognia:external-agent:pi-1" }
    const cap = { execution: { skip: true }, onSdkSessionId, timeoutMs: 100 }
    const first = await runAndCaptureAssistantReply(SESSION, "remember", options, cap)
    expect(first.sdkSessionId).toBe("pi-native-1")
    expect(onSdkSessionId).toHaveBeenCalledWith("pi-native-1")
    await runAndCaptureAssistantReply(
      SESSION,
      "recall",
      { ...options, resumeSessionId: first.sdkSessionId },
      cap
    )
    expect(startExternalTurnMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ externalSessionId: "pi-native-1" })
    )
  })
})

describe("F1 clean plugin/bot capture provenance", () => {
  const fixture = createDbTestFixture({ seeded: false })
  beforeAll(fixture.initialize)
  beforeEach(fixture.restore)
  afterAll(fixture.dispose)
  it.each([false, true])(
    "F1 plugin permission path uses the real canonical run (marked=%s)",
    async (marked) => {
      const { startToolExecutionRun, LOCAL_PERSON_RUN } =
        await import("@/lib/execution/acting-authority")
      const { getDb } = await import("@/lib/db/schema")
      const actual = jest.requireActual<typeof import("@/lib/execution/personal-sink")>(
        "@/lib/execution/personal-sink"
      )
      mockEgressTaint.mockImplementation(actual.readRunPersonalTaint as never)
      const run = await startToolExecutionRun(SESSION, {
        localAuthorization:
          LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
      })
      if (marked)
        await getDb().executionRuns.update(run.id, {
          personalMarks: [{ person: { kind: "local-person" }, source: "F1", markedAt: 1 }],
        })
      const dispatch = jest.requireActual<
        typeof import("@/lib/plugin/messaging/agent-hook-dispatch")
      >("@/lib/plugin/messaging/agent-hook-dispatch").dispatchPreToolUse
      preToolUseMock.mockImplementation(dispatch as never)
      const approver = jest.fn(async () => ({ decision: "allow" as const }))
      try {
        const promise = runAndCaptureAssistantReply(
          SESSION,
          "plugin turn",
          { turnId: "f1-" + run.id },
          {
            timeoutMs: 5000,
            outboundPolicy: { unattended: true, executionRunId: run.id },
            onPermissionRequest: approver,
          }
        )
        await flushUntilSubscribed()
        fire({
          type: "permission_request",
          sessionId: SESSION,
          requestId: "f1-permission",
          toolName: "Bash",
          input: { command: "pwd" },
        } as never)
        for (let n = 0; n < 200 && !approveToolMock.mock.calls.length; n++)
          await new Promise((resolve) => setTimeout(resolve, 0))
        expect(approveToolMock.mock.calls[0]?.[2]).toBe(marked ? "deny" : "allow")
        expect(approver).toHaveBeenCalledTimes(marked ? 0 : 1)
        fire(assistantEvent("done"))
        fire(sessionEnded())
        await promise
      } finally {
        mockEgressTaint.mockImplementation(async () => ({ verified: true, marks: [] }))
      }
    }
  )
})
