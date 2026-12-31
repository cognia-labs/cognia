/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { waitFor } from "@testing-library/react"
import { toast } from "sonner"
import { createTranslator } from "next-intl"
import { loggers } from "@cognia/logging"
import { useSettingsStore } from "@/stores/settings"
import {
  useArtifactStore,
  activateArtifactAccountStorage,
  clearArtifactAccountStorage,
} from "@/stores/artifact/artifact-store"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn() } }))
// The global next-intl mock omits this non-React API; formatting is the library's boundary.
jest.mock("next-intl", () => ({
  createTranslator: jest.fn(
    ({ namespace }) =>
      (key: string, values?: unknown) =>
        `${namespace}.${key}|${JSON.stringify(values ?? null)}`
  ),
}))
jest.mock("@/lib/execution/personal-marks", () => ({
  ...jest.requireActual("@/lib/execution/personal-marks"),
  bindPersonalMessageRun: jest.fn(
    jest.requireActual("@/lib/execution/personal-marks").bindPersonalMessageRun
  ),
  bindPersonalMessageChanges: jest.fn(
    jest.requireActual("@/lib/execution/personal-marks").bindPersonalMessageChanges
  ),
}))

import * as personalMarks from "@/lib/execution/personal-marks"
const mockAcknowledgeTranscriptRuntime = jest.fn(async (..._args: unknown[]) => {})
const mockProjectSdkMessage = jest.fn(async (..._args: unknown[]) => {})
const mockReadSession = jest.fn((...args: unknown[]) =>
  jest.requireActual("@/lib/db/sessions").getSession(...args)
)
const mockCaptureCompactionCheckpoint = jest.fn()
jest.mock("@/lib/rag/compaction-runtime", () => ({
  ...jest.requireActual("@/lib/rag/compaction-runtime"),
  captureCompactionCheckpoint: (...args: unknown[]) => mockCaptureCompactionCheckpoint(...args),
}))
jest.mock("@/lib/execution/direct-chat-run", () => ({
  ...jest.requireActual("@/lib/execution/direct-chat-run"),
  projectDirectChatSdkMessage: (...args: unknown[]) => mockProjectSdkMessage(...args),
}))
jest.mock("@/lib/chat/transcript/revision-events", () => ({
  ...jest.requireActual("@/lib/chat/transcript/revision-events"),
  acknowledgeTranscriptRuntime: (...args: unknown[]) => mockAcknowledgeTranscriptRuntime(...args),
  withTranscriptRuntimeLock: (_sessionId: string, action: () => Promise<unknown>) => action(),
}))
jest.mock("@/lib/db/sessions", () => ({
  ...jest.requireActual("@/lib/db/sessions"),
  recordSidecarConversation: jest.fn(async () => {}),
  getSession: (...args: unknown[]) => mockReadSession(...args),
}))
jest.mock("@/lib/ai/agent/execution/permissions/auto-mode-runner", () => ({
  runAutoModeForTool: jest.fn(),
}))
jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: jest.fn(() => null),
}))
const applySdkEventMock = jest.fn()
const mergeWebSearchSourcesMock = jest.fn((messages: unknown, _context?: unknown) => messages)
const mergeProjectHistorySourcesMock = jest.fn((messages: unknown, _evidence?: unknown) => messages)

jest.mock("@/lib/chat/sdk-message-adapter", () => {
  const actual = jest.requireActual("@/lib/chat/sdk-message-adapter")
  return {
    ...actual,
    applySdkEvent: (...args: unknown[]) => applySdkEventMock(...args),
    mergeWebSearchSourcesIntoLastAssistant: (messages: unknown, context: unknown) =>
      mergeWebSearchSourcesMock(messages, context),
    mergeProjectHistorySourcesIntoLastAssistant: (messages: unknown, evidence: unknown) =>
      mergeProjectHistorySourcesMock(messages, evidence),
  }
})

// Router + Fusion (ADR-0188) gate seams. The defaults are the off path: no
// session has a ledgered turn, so nothing is observed, sealed or loaded.
const mockRouterFusionGate = {
  handleRouterFusionSidecarFrame: jest.fn(async (..._args: unknown[]) => undefined),
  routerFusionTurnActive: jest.fn((_sessionId: string) => false),
  finishRouterFusionTurn: jest.fn(async (..._args: unknown[]): Promise<unknown> => null),
  finishAllRouterFusionTurns: jest.fn(
    (..._args: unknown[]): Promise<void> | undefined => undefined
  ),
}
jest.mock("@/lib/router-fusion/gate/chat-events", () => ({
  ...jest.requireActual("@/lib/router-fusion/gate/chat-events"),
  handleRouterFusionSidecarFrame: (...args: unknown[]) =>
    mockRouterFusionGate.handleRouterFusionSidecarFrame(...args),
  routerFusionTurnActive: (sessionId: string) =>
    mockRouterFusionGate.routerFusionTurnActive(sessionId),
  finishRouterFusionTurn: (...args: unknown[]) =>
    mockRouterFusionGate.finishRouterFusionTurn(...args),
  finishAllRouterFusionTurns: (...args: unknown[]) =>
    mockRouterFusionGate.finishAllRouterFusionTurns(...args),
}))
const mockAttemptRoutingFallback = jest.fn(async (..._args: unknown[]) => false)
jest.mock("@/lib/claude/routing-fallback", () => ({
  attemptRoutingFallback: (...args: unknown[]) => mockAttemptRoutingFallback(...args),
}))
const mockRecordProviderOutcome = jest.fn()
jest.mock("@/lib/claude/provider-telemetry", () => ({
  ...jest.requireActual("@/lib/claude/provider-telemetry"),
  recordProviderOutcome: (...args: unknown[]) => mockRecordProviderOutcome(...args),
}))
const mockRecordResultUsage = jest.fn(async (..._args: unknown[]) => null)
jest.mock("@/lib/db/session-usage", () => ({
  ...jest.requireActual("@/lib/db/session-usage"),
  recordResultUsage: (...args: unknown[]) => mockRecordResultUsage(...args),
}))
// The turn seal persists the transcript before it books usage; without a
// database that write rejects and the handler never reaches the usage row.
const mockPersistMessages = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/db/messages", () => ({
  ...jest.requireActual("@/lib/db/messages"),
  persistMessages: (...args: unknown[]) => mockPersistMessages(...args),
}))
const mockOnBackgroundJobSettled = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("./background-result-runtime", () => ({
  ...jest.requireActual("./background-result-runtime"),
  onBackgroundJobSettled: (...args: unknown[]) => mockOnBackgroundJobSettled(...args),
}))
const mockStandaloneChatMode = jest.fn(() => false)
jest.mock("@/lib/runtime/standalone-mode", () => ({
  ...jest.requireActual("@/lib/runtime/standalone-mode"),
  isStandaloneChatMode: () => mockStandaloneChatMode(),
}))

jest.mock("@/lib/plugin/messaging/agent-hook-dispatch", () => ({
  ...jest.requireActual("@/lib/plugin/messaging/agent-hook-dispatch"),
  dispatchPostChatReceive: jest.fn(async () => ({})),
  dispatchOnAssistantMessage: jest.fn(async (message) => message),
}))

import { registerCaptureResponder } from "@/lib/ai/agent/execution/hitl/approval-registry"
import {
  dispatchPostChatReceive,
  dispatchOnAssistantMessage,
} from "@/lib/plugin/messaging/agent-hook-dispatch"
import { bindToolCallRun } from "@/lib/execution/acting-authority"

it("routes a late native prediction to its requesting session without a transcript write", async () => {
  const store = useChatStore.getState()
  store.clear()
  store.replaceSessionMessages("native-B", [
    { id: "user-B", role: "user", parts: [{ type: "text", text: "B" }] },
  ])
  store.setLastSend("native-B", {
    content: "B",
    options: { turnId: "tB", claudeAgentSdk: { version: 1, promptSuggestions: true } },
    attemptIndex: 0,
  })
  store.clearLastSend("native-B")
  await handleEvent(
    {
      type: "event",
      sessionId: "native-B",
      turnId: "tB",
      event: { type: "prompt_suggestion", suggestion: "verify B" },
    } as never,
    { current: "active-A" },
    { current: [] },
    { current: new Map() },
    { current: new Map() },
    { current: null },
    {
      messagesMirrorRef: { current: new Map() },
      registry: {},
      getExecutionHandle: () => undefined,
    } as never
  )
  expect(useChatStore.getState().sessions["native-B"].promptPrediction?.text).toBe("verify B")
  expect(useChatStore.getState().sessions["native-B"].messages).toHaveLength(1)
})

import { __resetClaimedTurnUsageForTesting, claimTurnUsage } from "@/lib/usage/claimed-turn-usage"
import {
  deletedMessageIds,
  drainSteerVia,
  handleEvent,
  isArtifactAutoCreateEnabled,
  isTeamSubSession,
} from "./agent-chat-events"
import { chatTurnPerformance } from "@/lib/perf/chat-turn-performance"
import { enqueueAgentChatEvent, type AgentChatEventQueueContext } from "./agent-chat-event-queue"
import { SessionCoalescingRegistry } from "@/lib/chat/stream-coalescing"
import { useChatStore } from "@/stores/chat"
import { makeSessionSlice } from "@/stores/chat/chat-store"
import { recordSidecarConversation } from "@/lib/db/sessions"
import { clearSidecarLogTrail } from "@/lib/chat/sidecar-log-trail"
import type { UIMessage } from "ai"
import {
  __clearAllProjectHistoryEvidenceForTesting,
  drainProjectHistoryEvidence,
  recordProjectHistoryEvidence,
} from "@/lib/chat/history-evidence-registry"

const mockCapturePlanSnapshot = jest.fn()
jest.mock("@/lib/agent/plan/agent-tool-capture", () => ({
  applyPlanToolCalls: mockCapturePlanSnapshot,
}))

describe("connector ingress during chat streaming", () => {
  const sessionId = "inbound-stream"
  const inbound: UIMessage = {
    id: "canonical-inbound",
    role: "user",
    parts: [{ type: "text", text: "new question" }],
    metadata: { createdAt: 100, platformMessage: { platform: "onebot", messageId: "remote" } },
  }
  const assistant: UIMessage = {
    id: "stream-answer",
    role: "assistant",
    parts: [{ type: "text", text: "partial" }],
    metadata: { createdAt: 200 },
  }

  beforeEach(() => {
    useChatStore.getState().clear()
    useChatStore.getState().setActiveSession(sessionId)
    useChatStore.getState().replaceSessionMessages(sessionId, [inbound, assistant])
    applySdkEventMock.mockReset()
    mockPersistMessages.mockClear()
  })
  afterEach(() => useChatStore.getState().clear())

  it("binds just the streaming reply when a text delta extends the tail", async () => {
    const binding = jest.mocked(personalMarks.bindPersonalMessageChanges).mockClear()
    const changed = { ...assistant, parts: [{ type: "text" as const, text: "partial reply" }] }
    applySdkEventMock.mockReturnValueOnce({ messages: [inbound, changed], turnComplete: false })
    const registry = new SessionCoalescingRegistry({
      onCommit: jest.fn(),
      onPersist: jest.fn(),
      persistDelayMs: 0,
    })
    await handleEvent(
      {
        type: "event",
        sessionId,
        event: {
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: " reply" },
          },
        },
      } as never,
      { current: sessionId },
      { current: [] },
      { current: new Map() },
      { current: new Map() },
      { current: null },
      { messagesMirrorRef: { current: new Map() }, registry, getExecutionHandle: () => undefined }
    )
    expect(binding).toHaveBeenCalledTimes(1)
    expect(binding.mock.calls[0]?.slice(0, 2)).toEqual([[], [changed]])
  })

  it("never applies plan mutations from replayable assistant snapshots", async () => {
    mockCapturePlanSnapshot.mockClear()
    const registry = new SessionCoalescingRegistry({
      onCommit: jest.fn(),
      onPersist: jest.fn(),
      persistDelayMs: 0,
    })
    const frame = {
      type: "event",
      sessionId,
      event: {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", name: "update_plan", id: "t", input: { title: "edit" } }],
        },
      },
    }
    for (let i = 0; i < 3; i++) {
      applySdkEventMock.mockReturnValueOnce({ messages: [inbound, assistant], turnComplete: false })
      await handleEvent(
        frame as never,
        { current: sessionId },
        { current: [] },
        { current: new Map() },
        { current: new Map() },
        { current: null },
        { messagesMirrorRef: { current: new Map() }, registry, getExecutionHandle: () => undefined }
      )
    }
    expect(mockCapturePlanSnapshot).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    "pins Host attempt identity for sealed reply hooks (correlated=%s)",
    async (correlated) => {
      const binding = jest.mocked(personalMarks.bindPersonalMessageChanges).mockClear()
      const post = jest.mocked(dispatchPostChatReceive).mockClear()
      const receive = jest.mocked(dispatchOnAssistantMessage).mockClear()
      const turnId = `reply-${correlated}`
      bindToolCallRun(sessionId, turnId, "exact-host-run", "attempt-1")
      useChatStore.getState().setLastSend(sessionId, {
        content: "question",
        options: { turnId },
        attemptIndex: 0,
      })
      applySdkEventMock.mockReturnValueOnce({ messages: [inbound, assistant], turnComplete: true })
      const registry = new SessionCoalescingRegistry({
        onCommit: (id, messages) => useChatStore.getState().replaceSessionMessages(id, messages),
        onPersist: jest.fn(),
        persistDelayMs: 0,
      })
      try {
        await handleEvent(
          {
            type: "event",
            sessionId,
            event: { type: "result" },
            ...(correlated ? { turnId, attemptId: "attempt-1" } : {}),
          } as never,
          { current: sessionId },
          { current: [] },
          { current: new Map() },
          { current: new Map() },
          { current: null },
          {
            messagesMirrorRef: { current: new Map() },
            registry,
            getExecutionHandle: () => undefined,
          }
        )
        expect(binding).toHaveBeenCalledWith(
          expect.any(Array),
          expect.any(Array),
          correlated ? "exact-host-run" : undefined
        )
        const execution = { sessionId, executionRunId: correlated ? "exact-host-run" : "" }
        expect(post).toHaveBeenCalledWith(expect.any(Object), execution)
        expect(receive).toHaveBeenCalledWith(
          expect.objectContaining({ id: assistant.id }),
          execution
        )
      } finally {
        binding.mockClear()
        registry.clear()
      }
    }
  )

  it("projects all original frames while reducing a queued text burst once after its leading token", async () => {
    mockProjectSdkMessage.mockClear()
    applySdkEventMock.mockImplementation(
      jest.requireActual("@/lib/chat/sdk-message-adapter").applySdkEvent
    )
    const persist = jest.fn()
    const registry = new SessionCoalescingRegistry({
      onCommit: (id, messages) => useChatStore.getState().replaceSessionMessages(id, messages),
      onPersist: persist,
      persistDelayMs: 0,
    })
    const ctx: AgentChatEventQueueContext = {
      activeRef: { current: sessionId },
      messagesMirrorRef: { current: new Map() },
      allowListRef: { current: [] },
      asideContextDispatchRef: { current: new Map() },
      pendingBranchTagRef: { current: new Map() },
      pendingBranchOwnerRef: { current: new Map() },
      sendRef: { current: null },
      continueFromLeaseRef: { current: null },
      eventQueuesRef: { current: new Map() },
      getExecutionHandle: () => undefined,
      registry,
      transcriptFenceRef: { current: null },
      silenceWatchdogRef: { current: null },
    }
    const frames = Array.from({ length: 100 }, (_, i) => ({
      type: "stream_event" as const,
      session_id: "sdk",
      uuid: String(i),
      parent_tool_use_id: null,
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: String(i) },
      },
    }))
    const original = frames.map((frame) => frame.event.delta.text)
    try {
      await Promise.all(
        frames.map((event) => enqueueAgentChatEvent(ctx, { type: "event", sessionId, event }))
      )
      registry.get(sessionId).commit.flush()
      expect(mockProjectSdkMessage.mock.calls.map(([, frame]) => frame)).toEqual(frames)
      expect(frames.map((frame) => frame.event.delta.text)).toEqual(original)
      const expected = "partial" + original.join("")
      expect(useChatStore.getState().sessions[sessionId].messages.at(-1)?.parts[0]).toMatchObject({
        text: expected,
      })
      expect(persist.mock.calls.at(-1)?.[1].at(-1).parts[0].text).toBe(expected)
      expect(applySdkEventMock.mock.calls[0][1].event.delta.text).toBe("0")
      expect(applySdkEventMock).toHaveBeenCalledTimes(2)
    } finally {
      applySdkEventMock.mockReset()
      registry.clear()
    }
  })

  it("merges committed ingress into an older mirror before applying the next stream event", async () => {
    const mirror = { current: new Map([[sessionId, [assistant]]]) }
    const persist = jest.fn()
    const registry = new SessionCoalescingRegistry({
      onCommit: (id, messages) => useChatStore.getState().replaceSessionMessages(id, messages),
      onPersist: persist,
      persistDelayMs: 0,
    })
    applySdkEventMock.mockImplementationOnce((messages: UIMessage[]) => ({
      messages: messages.map((message) =>
        message.id === assistant.id
          ? { ...message, parts: [{ type: "text", text: "continued" }] }
          : message
      ),
      turnComplete: false,
    }))
    try {
      await handleEvent(
        { type: "event", sessionId, event: { type: "stream_event" } } as never,
        { current: sessionId },
        { current: [] },
        { current: new Map() },
        { current: new Map() },
        { current: null },
        { messagesMirrorRef: mirror, registry, getExecutionHandle: () => undefined }
      )
      registry.get(sessionId).commit.flush()
      expect(applySdkEventMock.mock.calls[0]?.[0]).toEqual([inbound, assistant])
      expect(mirror.current.get(sessionId)?.map((message) => message.id)).toEqual([
        inbound.id,
        assistant.id,
      ])
      expect(useChatStore.getState().sessions[sessionId].messages[0]).toBe(inbound)
      expect(persist).toHaveBeenCalledWith(sessionId, mirror.current.get(sessionId))
    } finally {
      registry.clear()
    }
  })

  it.each(["result", "session_ended"])(
    "keeps projected inbound rows through a stale %s terminal snapshot",
    async (terminal) => {
      const mirror = { current: new Map([[sessionId, [assistant]]]) }
      const registry = new SessionCoalescingRegistry({
        onCommit: (id, messages) => useChatStore.getState().replaceSessionMessages(id, messages),
        onPersist: jest.fn(),
        persistDelayMs: 0,
      })
      const measured = jest.fn()
      const unsubscribe = chatTurnPerformance.observeMeasured(measured)
      if (terminal === "result") {
        chatTurnPerformance.begin(sessionId)
        chatTurnPerformance.markFirstTextArrived(sessionId)
        applySdkEventMock.mockReturnValueOnce({ messages: [assistant], turnComplete: true })
      }
      try {
        await handleEvent(
          terminal === "result"
            ? ({ type: "event", sessionId, event: { type: "result" } } as never)
            : { type: "session_ended", sessionId },
          { current: sessionId },
          { current: [] },
          { current: new Map() },
          { current: new Map() },
          { current: null },
          { messagesMirrorRef: mirror, registry, getExecutionHandle: () => undefined }
        )
        expect(
          useChatStore.getState().sessions[sessionId].messages.map((message) => message.id)
        ).toEqual([inbound.id, assistant.id])
        expect(mockPersistMessages.mock.calls.at(-1)?.[1]).toEqual([
          inbound,
          expect.objectContaining({ id: assistant.id }),
        ])
        if (terminal === "result")
          expect(measured).toHaveBeenCalledWith(
            expect.objectContaining({ firstVisibleSkippedReason: "no-pane" })
          )
        // Only streaming commits merge ingress; explicit replacement still clears it.
        useChatStore.getState().replaceSessionMessages(sessionId, [])
        expect(useChatStore.getState().sessions[sessionId].messages).toEqual([])
      } finally {
        unsubscribe()
        registry.clear()
      }
    }
  )
})

describe("Claude chat event seam", () => {
  it("does not acknowledge reconstructed history when the replacement identity fails to persist", async () => {
    mockAcknowledgeTranscriptRuntime.mockClear()
    jest
      .mocked(recordSidecarConversation)
      .mockRejectedValueOnce(new Error("identity write refused"))
    const error = jest.spyOn(console, "error").mockImplementation(() => {})
    try {
      await handleEvent(
        {
          type: "sdk_session_id",
          sessionId: "identity-failure",
          sdkSessionId: "fresh",
          transcriptInvalidationId: "replacement",
        } as never,
        { current: null },
        { current: [] },
        { current: new Map() },
        { current: new Map() },
        { current: null },
        {
          messagesMirrorRef: { current: new Map() },
          registry: {},
          getExecutionHandle: () => undefined,
        } as never
      )
      expect(mockAcknowledgeTranscriptRuntime).not.toHaveBeenCalled()
    } finally {
      error.mockRestore()
    }
  })
  it("acknowledges an initialized headless AI runtime without a controller send cache", async () => {
    useChatStore.setState({ lastSendBySession: {} })
    mockAcknowledgeTranscriptRuntime.mockClear()
    await handleEvent(
      {
        type: "sdk_session_id",
        sessionId: "headless",
        sdkSessionId: "ready",
        runtimeAdapter: "ai-sdk",
        transcriptInvalidationId: "headless-generation",
      } as never,
      { current: null },
      { current: [] },
      { current: new Map() },
      { current: new Map() },
      { current: null },
      {
        messagesMirrorRef: { current: new Map() },
        registry: {},
        getExecutionHandle: () => undefined,
        transcriptFence: {
          capture: async () => ({
            shouldPersist: () => true,
            runtimeGeneration: { value: "headless-generation" },
          }),
        },
      } as never
    )
    expect(mockAcknowledgeTranscriptRuntime).toHaveBeenCalledWith("headless", "headless-generation")
  })
  it.each(["session_ended", "permission_request", "tool_result_review"])(
    "leaves the replacement untouched for a late %s with the same turn id",
    async (type) => {
      const sessionId = "same-turn-replacement"
      useChatStore.setState({
        sessions: { [sessionId]: { messages: [], status: "streaming", pendingApprovals: [] } },
        lastSendBySession: { [sessionId]: { options: { turnId: "regenerated" } } },
      } as never)
      mockPersistMessages.mockClear()
      await handleEvent(
        { type, sessionId, turnId: "regenerated", error: "old provider error" } as never,
        { current: sessionId },
        { current: [] },
        { current: new Map() },
        { current: new Map() },
        { current: null },
        {
          messagesMirrorRef: { current: new Map() },
          registry: new SessionCoalescingRegistry({
            onCommit: jest.fn(),
            onPersist: jest.fn(),
            persistDelayMs: 0,
          }),
          getExecutionHandle: () => undefined,
          transcriptFence: {
            capture: async () => ({
              shouldPersist: () => false,
              runtimeGeneration: { value: "old" },
            }),
          },
        } as never
      )
      expect(useChatStore.getState().sessions[sessionId]?.status).toBe("streaming")
      expect(useChatStore.getState().sessions[sessionId]?.pendingApprovals).toEqual([])
      expect(mockPersistMessages).not.toHaveBeenCalled()
    }
  )
  it("does not save a checkpoint when another window changed the authoritative generation", async () => {
    const sessionId = "remote-edited"
    useChatStore.setState({
      sessions: { [sessionId]: { messages: [], status: "streaming", pendingApprovals: [] } },
      lastSendBySession: {},
      openSessionIds: [sessionId],
    } as never)
    applySdkEventMock.mockReturnValueOnce({
      messages: [{ id: "stale-boundary", role: "system", parts: [{ type: "compact-boundary" }] }],
      turnComplete: false,
    })
    mockCaptureCompactionCheckpoint.mockClear()
    mockReadSession.mockResolvedValueOnce({ engineSession: { generation: "edited" } })
    try {
      await handleEvent(
        {
          type: "event",
          sessionId,
          transcriptInvalidationId: "old",
          event: { type: "system", subtype: "compact_boundary" },
        } as never,
        { current: sessionId },
        { current: [] },
        { current: new Map() },
        { current: new Map() },
        { current: null },
        {
          messagesMirrorRef: { current: new Map() },
          registry: new SessionCoalescingRegistry({
            onCommit: jest.fn(),
            onPersist: jest.fn(),
            persistDelayMs: 0,
          }),
          getExecutionHandle: () => undefined,
          transcriptFence: {
            capture: async () => ({
              shouldPersist: () => true,
              runtimeGeneration: { value: "old" },
            }),
          },
        } as never
      )
      expect(mockCaptureCompactionCheckpoint).not.toHaveBeenCalled()
    } finally {
      mockReadSession.mockClear()
    }
  })
  it("drops an event invalidated while its earlier projection was awaiting", async () => {
    let finish!: () => void
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    mockProjectSdkMessage.mockImplementationOnce(async () => {
      entered()
      await new Promise<void>((resolve) => {
        finish = resolve
      })
    })
    let current = true
    applySdkEventMock.mockClear()
    const pending = handleEvent(
      { type: "event", sessionId: "delayed", event: { type: "stream_event" } } as never,
      { current: "delayed" },
      { current: [] },
      { current: new Map() },
      { current: new Map() },
      { current: null },
      {
        messagesMirrorRef: { current: new Map() },
        registry: new SessionCoalescingRegistry({
          onCommit: jest.fn(),
          onPersist: jest.fn(),
          persistDelayMs: 0,
        }),
        getExecutionHandle: () => undefined,
        transcriptFence: {
          capture: async () => ({
            shouldPersist: () => current,
            runtimeGeneration: { value: "old" },
          }),
        },
      } as never
    )
    await started
    current = false
    finish()
    await pending
    expect(applySdkEventMock).not.toHaveBeenCalled()
  })

  it("persists a replacement event with its captured generation", async () => {
    const sessionId = "replacement"
    useChatStore.setState({
      sessions: { [sessionId]: { messages: [], status: "streaming", pendingApprovals: [] } },
      lastSendBySession: {},
      openSessionIds: [sessionId],
    } as never)
    const messages = [
      { id: "replacement-reply", role: "assistant", parts: [{ type: "text", text: "new" }] },
    ]
    applySdkEventMock.mockReturnValueOnce({ messages, turnComplete: false })
    const onPersist = jest.fn()
    await handleEvent(
      {
        type: "event",
        sessionId,
        transcriptInvalidationId: "new",
        event: { type: "stream_event" },
      } as never,
      { current: sessionId },
      { current: [] },
      { current: new Map() },
      { current: new Map() },
      { current: null },
      {
        messagesMirrorRef: { current: new Map() },
        registry: new SessionCoalescingRegistry({
          onCommit: jest.fn(),
          onPersist,
          persistDelayMs: 0,
        }),
        getExecutionHandle: () => undefined,
        transcriptFence: {
          capture: async () => ({ shouldPersist: () => true, runtimeGeneration: { value: "new" } }),
        },
      } as never
    )
    expect(onPersist).toHaveBeenCalledWith(
      sessionId,
      messages,
      expect.objectContaining({ runtimeGeneration: { value: "new" } })
    )
  })
  it.each(["compact_boundary", "compact_undo"])(
    "rejects an invalidated %s before transcript or checkpoint work",
    async (subtype) => {
      applySdkEventMock.mockClear()
      mockPersistMessages.mockClear()
      await handleEvent(
        {
          type: "event",
          sessionId: "stale",
          turnId: "same-turn",
          event: { type: "system", subtype },
        } as never,
        { current: "stale" },
        { current: [] },
        { current: new Map() },
        { current: new Map() },
        { current: null },
        {
          messagesMirrorRef: { current: new Map() },
          registry: new SessionCoalescingRegistry({
            onCommit: jest.fn(),
            onPersist: jest.fn(),
            persistDelayMs: 0,
          }),
          getExecutionHandle: () => undefined,
          transcriptFence: {
            capture: async () => ({
              shouldPersist: () => false,
              runtimeGeneration: { value: undefined },
            }),
          },
        } as never
      )
      expect(applySdkEventMock).not.toHaveBeenCalled()
      expect(mockPersistMessages).not.toHaveBeenCalled()
    }
  )
  it.each([
    { turnId: "new-turn", provider: "openai", acknowledged: true },
    { turnId: "old-turn", provider: "openai", acknowledged: false },
    { turnId: "new-turn", provider: "anthropic", acknowledged: true },
  ])(
    "acknowledges only a matching reconstructed runtime initialization: %j",
    async ({ turnId, provider, acknowledged }) => {
      mockAcknowledgeTranscriptRuntime.mockClear()
      useChatStore.setState({
        lastSendBySession: {
          reconstructed: {
            content: "next",
            options: { provider, turnId: "new-turn", transcriptInvalidationId: "generation" },
            attemptIndex: 0,
          },
        },
      } as never)
      await handleEvent(
        {
          type: "sdk_session_id",
          sessionId: "reconstructed",
          sdkSessionId: "fresh-runtime",
          turnId,
        } as never,
        { current: null },
        { current: [] },
        { current: new Map() },
        { current: new Map() },
        { current: null },
        {
          messagesMirrorRef: { current: new Map() },
          registry: {},
          getExecutionHandle: () => undefined,
        } as never
      )
      if (acknowledged)
        expect(mockAcknowledgeTranscriptRuntime).toHaveBeenCalledWith("reconstructed", "generation")
      else expect(mockAcknowledgeTranscriptRuntime).not.toHaveBeenCalled()
    }
  )

  it("marks the conversation a send armed as rewindable, for that turn only", async () => {
    const { armRewindableStart } = jest.requireActual<typeof import("@/lib/chat/native-rewind")>(
      "@/lib/chat/native-rewind"
    )
    const record = jest.mocked(recordSidecarConversation)
    const report = (turnId: string) =>
      handleEvent(
        {
          type: "sdk_session_id",
          sessionId: "fresh-thread",
          sdkSessionId: `cc-${turnId}`,
          turnId,
        } as never,
        { current: null },
        { current: [] },
        { current: new Map() },
        { current: new Map() },
        { current: null },
        {
          messagesMirrorRef: { current: new Map() },
          registry: {},
          getExecutionHandle: () => undefined,
        } as never
      )
    useChatStore.setState({ lastSendBySession: {} } as never)
    armRewindableStart("fresh-thread", "turn-1")
    record.mockClear()
    await report("turn-2")
    expect(record).toHaveBeenLastCalledWith("fresh-thread", "claude-agent-sdk", "cc-turn-2", {})
    await report("turn-1")
    expect(record).toHaveBeenLastCalledWith("fresh-thread", "claude-agent-sdk", "cc-turn-1", {
      rewindable: true,
    })
    // Taken once: the same turn's id reported again changes nothing.
    await report("turn-1")
    expect(record).toHaveBeenLastCalledWith("fresh-thread", "claude-agent-sdk", "cc-turn-1", {})
  })

  it("leaves capture-owned response events to their registered responder", async () => {
    const release = registerCaptureResponder("captured", "turn", true)
    try {
      // No coalescer is needed: the response must be left to its owner before
      // any transcript or approval side effect starts.
      await expect(
        handleEvent(
          { type: "permission_request", sessionId: "captured", turnId: "turn" } as never,
          { current: null },
          { current: [] },
          { current: new Map() },
          { current: new Map() },
          { current: null },
          undefined as never
        )
      ).resolves.toBeUndefined()
    } finally {
      release()
    }
  })

  it.each(["event", "sdk_session_id", "session_ended"])(
    "leaves a durable Bot turn's %s ingestion to its writer",
    async (type) => {
      const release = registerCaptureResponder("bot-topic", "turn", false, true)
      try {
        await expect(
          handleEvent(
            { type, sessionId: "bot-topic", turnId: "turn" } as never,
            { current: "bot-topic" },
            { current: [] },
            { current: new Map() },
            { current: new Map() },
            { current: null },
            undefined as never
          )
        ).resolves.toBeUndefined()
      } finally {
        release()
      }
    }
  )

  it("records an in-process shell's end from its frame without touching a transcript", async () => {
    mockOnBackgroundJobSettled.mockClear()
    await expect(
      handleEvent(
        {
          type: "background_job_settled",
          sessionId: "chat-1",
          settlement: {
            jobId: "bg-1",
            status: "exited",
            exitCode: 0,
            endedAtMs: 5_000,
            startedAtMs: 1_000,
            command: "sleep 5 && echo done",
            delivery: { sessionId: "chat-1", notify: "on_exit" },
          },
        } as never,
        { current: null },
        { current: [] },
        { current: new Map() },
        { current: new Map() },
        { current: null },
        undefined as never
      )
    ).resolves.toBeUndefined()
    expect(mockOnBackgroundJobSettled).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "shell-job:bg-1", kind: "shell-job", sessionId: "chat-1" })
    )
  })

  it("exports event routing and filters team sub-sessions", () => {
    expect(typeof handleEvent).toBe("function")
    expect(isTeamSubSession("team::char::member")).toBe(true)
  })

  it("replays a drained steer with its host admission, citations and preamble", async () => {
    const { recordLocalPersonSteer } = await import("@/lib/chat/steer-runtime")
    const authority = await import("@/lib/execution/acting-authority")
    recordLocalPersonSteer("s7", "q1", authority.LOCAL_PERSON_RUN)
    // The queued entry is the only carrier of the reference metadata on a
    // replay — the optimistic bubble was appended when the steer was typed.
    const citations = [{ kind: "entity" as const, id: "session:s9", label: "Sprint" }]
    const promptPreamble = {
      sections: ["references" as const],
      references: [{ kind: "entity" as const, entityKind: "session" as const, title: "Sprint" }],
    }
    useChatStore.setState({
      sessions: {
        s7: {
          ...(useChatStore.getState().sessions.s7 ?? {}),
          messages: [],
          status: "idle",
          pendingApprovals: [],
          steerQueue: [{ id: "q1", text: "next", citations, promptPreamble }],
        },
      },
    } as never)
    const sendRef = { current: jest.fn(async () => undefined) }
    drainSteerVia("s7", sendRef)
    expect(sendRef.current).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.objectContaining({
        sessionId: "s7",
        steerDrain: true,
        localAuthorization: authority.LOCAL_PERSON_RUN,
        citations,
        promptPreamble,
      })
    )
    useChatStore.getState().clearSteerQueue("s7")
  })

  it("asks the send path to report a refused replay instead of swallowing it", async () => {
    useChatStore.setState({
      sessions: {
        s8: {
          ...(useChatStore.getState().sessions.s8 ?? {}),
          messages: [
            {
              id: "m-q1",
              role: "user",
              parts: [{ type: "text", text: "next" }],
              metadata: { steer: { entryId: "q1", state: "queued" } },
            },
          ],
          status: "idle",
          pendingApprovals: [],
          steerQueue: [{ id: "q1", text: "next" }],
        },
      },
    } as never)
    const sendRef = {
      current: jest.fn(async () => {
        throw new Error("concurrent_stream_cap_reached")
      }),
    }
    drainSteerVia("s8", sendRef)
    expect(sendRef.current).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.objectContaining({ steerDrain: true, throwOnError: true })
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    const bubble = useChatStore.getState().sessions.s8?.messages[0]
    expect((bubble?.metadata as { steer?: { state?: string } })?.steer?.state).toBe("failed")
  })
})

describe("artifact turn-complete policy", () => {
  const sessionId = "artifact-turn"
  const code = "console.log(1)\n".repeat(15).trim()
  const text = "```js\n" + code + "\n```"
  const activeRef = { current: sessionId }

  beforeEach(() => {
    useChatStore.getState().clear()
    clearArtifactAccountStorage()
    useArtifactDockLayoutStore.setState({ dockCollapsed: true, revealIntent: null })
    useSettingsStore.setState({ settings: { artifacts: {} } } as never)
    useChatStore.getState().setActiveSession(sessionId)
    activeRef.current = sessionId
    mockReadSession.mockReset().mockResolvedValue(undefined)
    jest.mocked(toast.success).mockClear()
  })

  afterEach(() => {
    jest.restoreAllMocks()
    useSettingsStore.setState({ settings: null })
    useChatStore.getState().clear()
    clearArtifactAccountStorage()
    mockReadSession.mockImplementation((...args: unknown[]) =>
      jest.requireActual("@/lib/db/sessions").getSession(...args)
    )
  })

  async function seal(content = text, shouldPersist?: () => boolean, turnId?: string) {
    useChatStore.getState().replaceSessionMessages(sessionId, [])
    applySdkEventMock.mockReturnValueOnce({
      messages: [
        { id: "artifact-answer", role: "assistant", parts: [{ type: "text", text: content }] },
      ],
      turnComplete: true,
    })
    const registry = new SessionCoalescingRegistry({
      onCommit: (id, messages) => useChatStore.getState().replaceSessionMessages(id, messages),
      onPersist: () => {},
      persistDelayMs: 0,
    })
    try {
      await handleEvent(
        {
          type: "event",
          sessionId,
          ...(turnId ? { turnId } : {}),
          event: { type: "result" },
        } as never,
        activeRef,
        { current: [] },
        { current: new Map() },
        { current: new Map() },
        { current: null },
        {
          messagesMirrorRef: { current: new Map() },
          registry,
          getExecutionHandle: () => undefined,
          transcriptFence: shouldPersist
            ? {
                capture: async () => ({ shouldPersist }),
                dispose: () => {},
              }
            : undefined,
        }
      )
    } finally {
      registry.clear()
    }
  }

  it("creates artifacts for background turns without revealing or notifying the foreground", async () => {
    useChatStore.getState().setActiveSession("foreground")
    activeRef.current = "foreground"
    await seal()
    await waitFor(() =>
      expect(Object.values(useArtifactStore.getState().artifacts)).toHaveLength(1)
    )
    expect(Object.values(useArtifactStore.getState().artifacts)[0].sessionId).toBe(sessionId)
    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(true)
    expect(useArtifactDockLayoutStore.getState().revealIntent).toBeNull()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("does not route artifacts for an event already stale when handled", async () => {
    const create = jest.spyOn(useArtifactStore.getState(), "autoCreateFromContent")
    mockPersistMessages.mockClear()
    applySdkEventMock.mockClear()
    try {
      await seal(text, () => false)
      expect(create).not.toHaveBeenCalled()
      expect(applySdkEventMock).not.toHaveBeenCalled()
      expect(mockPersistMessages).not.toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
    } finally {
      applySdkEventMock.mockReset()
    }
  })

  it("preserves utility work when transcript invalidation cancels artifact routing", async () => {
    let current = true
    useChatStore.getState().setSessionStatus(sessionId, "streaming")
    const staleSessionReads = jest.fn()
    mockReadSession.mockImplementation(async () => {
      if (!current) staleSessionReads()
      return undefined
    })
    const create = jest.spyOn(useArtifactStore.getState(), "autoCreateFromContent")
    const unsubscribe = useChatStore.subscribe((state) => {
      if (state.sessions[sessionId]?.status === "idle") current = false
    })
    try {
      await seal(text, () => current)
      expect(current).toBe(false)
      expect(create).not.toHaveBeenCalled()
      // The completed-session lookup is first; the real utility job must still read next.
      await waitFor(() => expect(staleSessionReads).toHaveBeenCalledTimes(2))
      expect(useArtifactStore.getState().artifacts).toEqual({})
      expect(toast.success).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })

  it.each(["create", "revise"])(
    "still routes the completed turn to %s when the next send starts during its session lookup",
    async (route) => {
      const original =
        route === "revise"
          ? useArtifactStore.getState().createArtifact({
              sessionId,
              messageId: "original",
              type: "code",
              title: "Original",
              content: "old code",
            })
          : null
      if (original)
        useChatStore.getState().setPendingArtifactEditTarget(sessionId, {
          artifactId: original.id,
          requestId: "completed-request",
        })
      const nextArtifact = useArtifactStore.getState().createArtifact({
        sessionId,
        messageId: "next-target",
        type: "code",
        title: "Next target",
        content: "next code",
      })
      useChatStore.getState().setLastSend(sessionId, {
        content: "completed prompt",
        options: { turnId: "completed-turn" },
        attemptIndex: 0,
      })
      useChatStore.getState().setSessionStatus(sessionId, "streaming")
      mockPersistMessages.mockClear()
      let finishLookup!: (value: undefined) => void
      const lookup = new Promise<undefined>((resolve) => {
        finishLookup = resolve
      })
      let lookupHeld = false
      mockReadSession.mockImplementation(() => {
        if (!lookupHeld && useChatStore.getState().sessions[sessionId]?.status === "idle") {
          lookupHeld = true
          return lookup
        }
        return Promise.resolve(undefined)
      })
      const sealing = seal(text, undefined, "completed-turn")
      const nextTarget = { artifactId: nextArtifact.id, requestId: "next-request" }
      try {
        await waitFor(() => expect(lookupHeld).toBe(true))
        expect(useChatStore.getState().sessions[sessionId]?.status).toBe("idle")
        expect(mockPersistMessages).toHaveBeenCalledWith(
          sessionId,
          expect.arrayContaining([expect.objectContaining({ id: "artifact-answer" })]),
          undefined
        )
        useChatStore.getState().setLastSend(sessionId, {
          content: "next prompt",
          options: { turnId: "next-turn" },
          attemptIndex: 0,
        })
        useChatStore.getState().setPendingArtifactEditTarget(sessionId, nextTarget)
        useChatStore.getState().setSessionStatus(sessionId, "streaming")
        finishLookup(undefined)
        await sealing
        if (original) {
          expect(useArtifactStore.getState().getPendingReview(original.id)).toEqual(
            expect.objectContaining({ requestId: "completed-request", proposedContent: code })
          )
          expect(Object.values(useArtifactStore.getState().artifacts)).toHaveLength(2)
        } else {
          await waitFor(() =>
            expect(Object.values(useArtifactStore.getState().artifacts)).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ messageId: "artifact-answer", content: code }),
              ])
            )
          )
        }
        expect(useArtifactStore.getState().getPendingReview(nextArtifact.id)).toBeNull()
        expect(useChatStore.getState().pendingArtifactEditTarget[sessionId]).toBe(nextTarget)
        expect(useChatStore.getState().lastSendBySession[sessionId]?.options.turnId).toBe(
          "next-turn"
        )
        expect(useChatStore.getState().sessions[sessionId]?.status).toBe("streaming")
      } finally {
        finishLookup(undefined)
        await sealing
      }
    }
  )

  it("routes and consumes the background session's edit target without creating a duplicate", async () => {
    const artifact = useArtifactStore.getState().createArtifact({
      sessionId,
      messageId: "original",
      type: "code",
      title: "Original",
      content: "old code",
    })
    useChatStore.getState().setPendingArtifactEditTarget(sessionId, {
      artifactId: artifact.id,
      requestId: "edit-request",
    })
    useChatStore.getState().setPendingArtifactEditTarget("foreground", {
      artifactId: "other",
      requestId: "other-request",
    })
    useChatStore.getState().setActiveSession("foreground")
    activeRef.current = "foreground"
    await seal()
    expect(useArtifactStore.getState().getPendingReview(artifact.id)?.proposedContent).toBe(code)
    expect(useArtifactStore.getState().getArtifact(artifact.id)?.content).toBe("old code")
    expect(Object.values(useArtifactStore.getState().artifacts)).toHaveLength(1)
    expect(useChatStore.getState().pendingArtifactEditTarget[sessionId]).toBeUndefined()
    expect(useChatStore.getState().pendingArtifactEditTarget.foreground?.artifactId).toBe("other")
    expect(toast.success).not.toHaveBeenCalled()
    expect(useArtifactDockLayoutStore.getState().revealIntent).toBeNull()
  })

  it("toasts the created count and first title and opens that artifact only on action", async () => {
    await seal(text + "\n```python\n" + "print(1)\n".repeat(15) + "```")
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    const artifacts = Object.values(useArtifactStore.getState().artifacts)
    expect(artifacts).toHaveLength(2)
    const [message, options] = jest.mocked(toast.success).mock.calls[0]
    expect(message).toBe(
      `artifacts.autoCreatedNotification|${JSON.stringify({
        count: 2,
        title: artifacts[0].title,
      })}`
    )
    const translatorOptions = jest.mocked(createTranslator).mock.calls.at(-1)?.[0]
    expect(translatorOptions?.namespace).toBe("artifacts")
    expect(translatorOptions?.messages).toEqual(
      expect.objectContaining({
        artifacts: expect.objectContaining({
          autoCreatedNotification: expect.stringContaining("{title}"),
          autoCreatedOpen: "Open artifact",
        }),
      })
    )
    expect(options?.action).toEqual(
      expect.objectContaining({ label: "artifacts.autoCreatedOpen|null" })
    )
    expect(useArtifactDockLayoutStore.getState().revealIntent).toBeNull()
    const action = options?.action as unknown as { onClick: () => void }
    action.onClick()
    expect(useArtifactStore.getState().activeArtifactIdBySession[sessionId]).toBe(artifacts[0].id)
    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(false)
    expect(useArtifactDockLayoutStore.getState().revealIntent?.panelId).toBe("preview")
  })

  it("honors the notification opt-out while still creating artifacts", async () => {
    useSettingsStore.setState({ settings: { artifacts: { showNotification: false } } } as never)
    const create = jest.spyOn(useArtifactStore.getState(), "autoCreateFromContent")
    await seal()
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    await create.mock.results[0].value
    expect(Object.values(useArtifactStore.getState().artifacts)).toHaveLength(1)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("opens the artifact's current content if it is edited after the notification appears", async () => {
    await seal()
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    const artifact = Object.values(useArtifactStore.getState().artifacts)[0]
    useArtifactStore.getState().updateArtifact(artifact.id, { content: "revised content" })
    const action = jest.mocked(toast.success).mock.calls[0][1]?.action as unknown as {
      onClick: () => void
    }
    action.onClick()
    expect(useArtifactDockLayoutStore.getState().revealIntent?.panelId).toBe("preview")
    expect(useArtifactStore.getState().getArtifact(artifact.id)?.content).toBe("revised content")
  })

  it("does not notify or reveal after focus changes during artifact creation", async () => {
    let resolveSession!: (value: undefined) => void
    const lookup = new Promise<undefined>((resolve) => {
      resolveSession = resolve
    })
    const create = jest.spyOn(useArtifactStore.getState(), "autoCreateFromContent")
    mockReadSession.mockImplementation(() =>
      create.mock.calls.length > 0 ? lookup : Promise.resolve(undefined)
    )
    const sealing = seal()
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    useChatStore.getState().setActiveSession("foreground")
    activeRef.current = "foreground"
    resolveSession(undefined)
    await sealing
    await create.mock.results[0].value
    expect(Object.values(useArtifactStore.getState().artifacts)).toHaveLength(1)
    expect(toast.success).not.toHaveBeenCalled()
    expect(useArtifactDockLayoutStore.getState().revealIntent).toBeNull()
  })

  it("ignores a notification's open action after the conversation loses focus", async () => {
    await seal()
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    const action = jest.mocked(toast.success).mock.calls[0][1]?.action as unknown as {
      onClick: () => void
    }
    useChatStore.getState().setActiveSession("foreground")
    activeRef.current = "foreground"
    action.onClick()
    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(true)
    expect(useArtifactDockLayoutStore.getState().revealIntent).toBeNull()
  })

  it("ignores a notification's open action after switching accounts even if an ID is reused", async () => {
    await seal()
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    const artifact = Object.values(useArtifactStore.getState().artifacts)[0]
    const action = jest.mocked(toast.success).mock.calls[0][1]?.action as unknown as {
      onClick: () => void
    }
    activateArtifactAccountStorage("notification-other")
    useArtifactStore.setState({ artifacts: { [artifact.id]: { ...artifact } } })
    action.onClick()
    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(true)
    expect(useArtifactDockLayoutStore.getState().revealIntent).toBeNull()
  })

  it("does not toast when no artifacts were created", async () => {
    const create = jest.spyOn(useArtifactStore.getState(), "autoCreateFromContent")
    await seal("No fenced content")
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    await create.mock.results[0].value
    expect(Object.values(useArtifactStore.getState().artifacts)).toHaveLength(0)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("logs asynchronous auto-create failures instead of rejecting unhandled", async () => {
    const failure = new Error("artifact persistence unavailable")
    jest.spyOn(useArtifactStore.getState(), "autoCreateFromContent").mockRejectedValueOnce(failure)
    const warn = jest.spyOn(loggers.chat, "warn")
    await seal()
    await waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        "artifact turn-complete routing failed",
        expect.objectContaining({ sessionId, error: failure })
      )
    )
  })

  it("requires both auto-create and agent authoring to remain enabled", () => {
    expect(isArtifactAutoCreateEnabled(undefined)).toBe(true)
    expect(isArtifactAutoCreateEnabled({ autoCreate: false })).toBe(false)
    expect(isArtifactAutoCreateEnabled({ agentAuthoring: false })).toBe(false)
  })
})

describe("pre-search source folding", () => {
  it("reads the current turn's cached web context at turnComplete", async () => {
    const webSearchContext = {
      provider: "tavily",
      results: [{ title: "A", url: "https://a.test", content: "a", score: 1 }],
    }
    useChatStore.setState({
      sessions: {
        s1: {
          ...(useChatStore.getState().sessions.s1 ?? makeSessionSlice()),
          messages: [],
          status: "streaming",
          pendingApprovals: [],
        },
      },
      openSessionIds: ["s1"],
      lastSendBySession: {
        s1: { content: "q", options: { webSearchContext }, attemptIndex: 0 },
      },
    } as never)
    applySdkEventMock.mockReturnValueOnce({
      messages: [{ id: "a1", role: "assistant", parts: [{ type: "text", text: "answer" }] }],
      turnComplete: true,
    })
    mergeWebSearchSourcesMock.mockImplementationOnce((messages) => messages)
    const registry = new SessionCoalescingRegistry({
      onCommit: () => {},
      onPersist: () => {},
      persistDelayMs: 0,
    })

    await handleEvent(
      { type: "event", sessionId: "s1", event: { type: "result" } } as never,
      { current: "s1" },
      { current: [] },
      { current: new Map() },
      { current: new Map() },
      { current: null },
      {
        messagesMirrorRef: { current: new Map() },
        registry,
        getExecutionHandle: () => undefined,
      } as never
    ).catch(() => {})

    expect(mergeWebSearchSourcesMock).toHaveBeenCalledWith(expect.any(Array), webSearchContext)
  })

  it("stamps the send's routing plan onto the completed assistant run metadata", async () => {
    const routingPlan = {
      decisionId: "d1",
      surface: "chat",
      requested: { kind: "auto" },
      strategy: "reliability",
      selected: { providerId: "anthropic", modelId: "claude-opus-4-8" },
      orderedCandidates: [{ providerId: "anthropic", modelId: "claude-opus-4-8" }],
      reasonCodes: ["auto-task-fit"],
      rejected: [],
      replayPolicy: "pre-commit-only",
      createdAt: 1,
    }
    useChatStore.setState({
      sessions: {
        s5: {
          ...(useChatStore.getState().sessions.s5 ?? makeSessionSlice()),
          messages: [],
          status: "streaming",
          pendingApprovals: [],
        },
      },
      openSessionIds: ["s5"],
      lastSendBySession: {
        s5: { content: "q", options: { routingPlan }, attemptIndex: 0 },
      },
    } as never)
    applySdkEventMock.mockReturnValueOnce({
      messages: [{ id: "a1", role: "assistant", parts: [{ type: "text", text: "answer" }] }],
      turnComplete: true,
    })
    const registry = new SessionCoalescingRegistry({
      onCommit: () => {},
      onPersist: () => {},
      persistDelayMs: 0,
    })

    await handleEvent(
      { type: "event", sessionId: "s5", event: { type: "result" } } as never,
      { current: "s5" },
      { current: [] },
      { current: new Map() },
      { current: new Map() },
      { current: null },
      {
        messagesMirrorRef: { current: new Map() },
        registry,
        getExecutionHandle: () => undefined,
      } as never
    ).catch(() => {})

    const assistant = useChatStore
      .getState()
      .sessions.s5?.messages.find((m) => m.role === "assistant")
    const run = (assistant?.metadata as { run?: { routing?: unknown } } | undefined)?.run
    expect(run?.routing).toEqual({
      mode: "auto",
      strategy: "reliability",
      reasonCodes: ["auto-task-fit"],
      candidateCount: 1,
    })
  })

  it("seals who answered an addressed builtin turn from the cached send", async () => {
    const routeStamp = {
      handle: "critic",
      label: "Critic",
      runtimeKind: "builtin" as const,
      brandId: "anthropic",
      teammateId: "tm-1",
      squadId: "s1",
    }
    useChatStore.setState({
      sessions: {
        s6: {
          ...(useChatStore.getState().sessions.s6 ?? makeSessionSlice()),
          messages: [],
          status: "streaming",
          pendingApprovals: [],
        },
      },
      openSessionIds: ["s6"],
      lastSendBySession: {
        s6: { content: "q", options: {}, attemptIndex: 0, routeStamp },
      },
    } as never)
    applySdkEventMock.mockReturnValueOnce({
      messages: [{ id: "a1", role: "assistant", parts: [{ type: "text", text: "answer" }] }],
      turnComplete: true,
    })
    const registry = new SessionCoalescingRegistry({
      onCommit: () => {},
      onPersist: () => {},
      persistDelayMs: 0,
    })

    await handleEvent(
      { type: "event", sessionId: "s6", event: { type: "result" } } as never,
      { current: "s6" },
      { current: [] },
      { current: new Map() },
      { current: new Map() },
      { current: null },
      {
        messagesMirrorRef: { current: new Map() },
        registry,
        getExecutionHandle: () => undefined,
      } as never
    ).catch(() => {})

    const assistant = useChatStore
      .getState()
      .sessions.s6?.messages.find((m) => m.role === "assistant")
    const run = (assistant?.metadata as { run?: { route?: unknown } } | undefined)?.run
    expect(run?.route).toEqual(routeStamp)
  })
})

describe("sidecar log frames", () => {
  const ref = <T>(value: T) => ({ current: value }) as React.MutableRefObject<T>

  /**
   * The `sidecar_exited` branch ends with two Dexie writes
   * (`finishDirectChatExecutionRun`, `settleChatTranscript`) that have no
   * database in this environment. Everything under test — including the
   * diagnostic — is set before them, so the tail rejection is swallowed rather
   * than mocked away: mocking it would mean asserting against a handler that
   * is not the one that runs.
   */
  const dispatch = async (evt: unknown) => {
    const registry = new SessionCoalescingRegistry({
      onCommit: () => {},
      onPersist: () => {},
      persistDelayMs: 0,
    })
    await handleEvent(
      evt as never,
      ref<string | null>("s1"),
      ref<string[]>([]),
      ref(new Map<string, { groupId: string; index: number }>()),
      ref(new Map<string, string>()),
      ref(null),
      {
        messagesMirrorRef: ref(new Map()),
        registry,
        getExecutionHandle: () => undefined,
      } as never
    ).catch(() => {})
  }

  beforeEach(() => {
    clearSidecarLogTrail()
    useChatStore.setState({
      sessions: {
        s1: {
          ...(useChatStore.getState().sessions.s1 ?? makeSessionSlice()),
          messages: [],
          status: "streaming",
          pendingApprovals: [],
          errorDiagnostic: null,
        },
      },
      lastSendBySession: {},
    } as never)
  })

  it("surfaces an SDK option warning and a lost transcript write without failing the turn", async () => {
    await dispatch({ type: "sdk_option_warning", sessionId: "s1", message: "setting ignored" })
    expect(toast.warning).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ description: "setting ignored" })
    )
    await dispatch({
      type: "event",
      sessionId: "s1",
      event: { type: "system", subtype: "session_writes_lost" },
    })
    expect(toast.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ id: "sdk-history-s1" })
    )
    expect(useChatStore.getState().sessions.s1.status).toBe("streaming")
  })

  it("surfaces api_retry, model refusal fallback, and mirror_error toasts for the active session", async () => {
    await dispatch({
      type: "event",
      sessionId: "s1",
      event: {
        type: "system",
        subtype: "api_retry",
        attempt: 2,
        max_retries: 5,
        usage_limit: { rate_limit_type: "five_hour", resets_at: 1800000000 },
      },
    })
    expect(toast.warning).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ id: "sdk-retry-s1" })
    )
    await dispatch({
      type: "event",
      sessionId: "s1",
      event: {
        type: "system",
        subtype: "model_refusal_fallback",
        original_model: "claude-opus-5-5",
        fallback_model: "claude-sonnet-5-5",
      },
    })
    expect(toast.warning).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ id: "sdk-refusal-s1" })
    )
    await dispatch({
      type: "event",
      sessionId: "s1",
      event: {
        type: "system",
        subtype: "mirror_error",
        error: "disk full",
      },
    })
    expect(toast.warning).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ id: "sdk-mirror-s1" })
    )
    expect(useChatStore.getState().sessions.s1.status).toBe("streaming")
  })

  it("never turns a log frame into a session failure on its own", async () => {
    // The whole reason these frames were dropped: a warning mid-turn is not the
    // turn's outcome, and rendering it would fail a turn that goes on to work.
    await dispatch({ type: "log", level: "error", message: "tool retry failed", sessionId: "s1" })
    const session = useChatStore.getState().sessions.s1!
    expect(session.errorDiagnostic).toBeNull()
    expect(session.status).toBe("streaming")
  })

  it("hands the last error line to the crash it explains", async () => {
    // `sidecarExited` used to be raised with no message at all — "the backend
    // stopped", with the stderr line that says why already discarded.
    await dispatch({ type: "log", level: "error", message: "ENOENT: node not found" })
    await dispatch({ type: "sidecar_exited", code: 1 })
    const diagnostic = useChatStore.getState().sessions.s1!.errorDiagnostic
    expect(diagnostic?.code).toBe("sidecarExited")
    expect(diagnostic?.message).toBe("ENOENT: node not found")
  })

  it("still reports a crash with no log line, rather than nothing", async () => {
    await dispatch({ type: "sidecar_exited", code: 137 })
    expect(useChatStore.getState().sessions.s1!.errorDiagnostic?.code).toBe("sidecarExited")
  })

  it("leaves a turn alone that waits for the next process", async () => {
    await dispatch({ type: "sidecar_exited", waitingSessionIds: ["s1"] })
    const session = useChatStore.getState().sessions.s1!
    expect(session.errorDiagnostic).toBeNull()
    expect(session.status).toBe("streaming")
  })

  it("does not let an info-level line become a crash cause", async () => {
    await dispatch({ type: "log", level: "info", message: "listening on 3000" })
    await dispatch({ type: "sidecar_exited", code: 1 })
    // `createDiagnostic` defaults `message` to "", so absence reads as empty
    // rather than undefined — what matters is that routine startup chatter
    // never gets presented as the reason a process died.
    expect(useChatStore.getState().sessions.s1!.errorDiagnostic?.message).toBe("")
  })
})

describe("project-history evidence folding", () => {
  afterEach(() => {
    __clearAllProjectHistoryEvidenceForTesting()
    mergeProjectHistorySourcesMock.mockClear()
  })

  async function runTurn(sessionId: string) {
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          ...(useChatStore.getState().sessions[sessionId] ?? {}),
          messages: [],
          status: "streaming",
          pendingApprovals: [],
        },
      },
      openSessionIds: [sessionId],
      lastSendBySession: {
        [sessionId]: { content: "q", options: {}, attemptIndex: 0 },
      },
    } as never)
    applySdkEventMock.mockReturnValueOnce({
      messages: [{ id: "a1", role: "assistant", parts: [{ type: "text", text: "answer" }] }],
      turnComplete: true,
    })
    const registry = new SessionCoalescingRegistry({
      onCommit: () => {},
      onPersist: () => {},
      persistDelayMs: 0,
    })
    await handleEvent(
      { type: "event", sessionId, event: { type: "result" } } as never,
      { current: sessionId },
      { current: [] },
      { current: new Map() },
      { current: new Map() },
      { current: null },
      {
        messagesMirrorRef: { current: new Map() },
        registry,
        getExecutionHandle: () => undefined,
      } as never
    ).catch(() => {})
  }

  const evidence = {
    id: "m-7",
    kind: "message" as const,
    sessionId: "s-old",
    messageId: "m-7",
    title: "Repo setup",
    snippet: "pnpm workspaces",
    createdAt: 10,
  }

  it("cites what the tool read during this turn", async () => {
    recordProjectHistoryEvidence("s2", [evidence])
    await runTurn("s2")
    expect(mergeProjectHistorySourcesMock).toHaveBeenCalledWith(expect.any(Array), [evidence])
  })

  it("does not fold when the tool was never called", async () => {
    await runTurn("s3")
    expect(mergeProjectHistorySourcesMock).not.toHaveBeenCalled()
  })

  it("CLEARS the evidence, so the next turn cannot re-cite it", async () => {
    recordProjectHistoryEvidence("s4", [evidence])
    await runTurn("s4")
    expect(mergeProjectHistorySourcesMock).toHaveBeenCalledTimes(1)
    expect(drainProjectHistoryEvidence("s4")).toEqual([])
  })
})

describe("edit-as-branch owner stamping", () => {
  const ref = <T>(value: T) => ({ current: value }) as React.MutableRefObject<T>

  it("stamps branchOwnerId on messages the resend turn appends, then releases the owner", async () => {
    // The slice already holds the edit's tagged base: original sibling + its
    // owned tail, then the replacement variant. Everything the turn appends
    // past the replacement must hang off it, or flipping the navigator back
    // to the original would still show the new turn's answer.
    const prior = [
      {
        id: "q0",
        role: "user",
        parts: [],
        metadata: { branchGroupId: "e", branchIndex: 0 },
      },
      { id: "r0", role: "assistant", parts: [], metadata: { branchOwnerId: "q0" } },
      {
        id: "q1",
        role: "user",
        parts: [],
        metadata: { branchGroupId: "e", branchIndex: 1 },
      },
    ]
    useChatStore.setState({
      sessions: {
        s9: {
          ...(useChatStore.getState().sessions.s9 ?? makeSessionSlice()),
          messages: prior,
          status: "streaming",
          activeBranchByGroup: {},
          pendingApprovals: [],
        },
      },
      openSessionIds: ["s9"],
      lastSendBySession: { s9: { content: "q", options: {}, attemptIndex: 0 } },
    } as never)
    applySdkEventMock.mockReturnValueOnce({
      messages: [...prior, { id: "r1", role: "assistant", parts: [] }],
      turnComplete: true,
    })
    const owners = ref(new Map<string, string>([["s9", "q1"]]))
    const registry = new SessionCoalescingRegistry({
      onCommit: () => {},
      onPersist: () => {},
      persistDelayMs: 0,
    })

    await handleEvent(
      { type: "event", sessionId: "s9", event: { type: "result" } } as never,
      ref<string | null>("s9"),
      ref<string[]>([]),
      ref(new Map<string, { groupId: string; index: number }>()),
      owners,
      ref(null),
      {
        messagesMirrorRef: ref(new Map()),
        registry,
        getExecutionHandle: () => undefined,
      } as never
    )

    const messages = useChatStore.getState().sessions.s9?.messages ?? []
    expect(messages.find((m) => m.id === "r1")?.metadata).toMatchObject({
      branchOwnerId: "q1",
    })
    // Rows that already hang off the OTHER sibling keep their owner.
    expect(messages.find((m) => m.id === "r0")?.metadata).toMatchObject({
      branchOwnerId: "q0",
    })
    // Consumed at turn end — a stale owner would tag the next turn's rows.
    expect(owners.current.has("s9")).toBe(false)
  })

  it("does not stamp rows that were already in the slice — a queued steer is not this turn's output", async () => {
    // A steer typed while the edit turn streams lands in `messages` via
    // `appendSteerMessage` — it sits after the replacement variant but was
    // never produced by the turn. Owning it would hide the follow-up under
    // the original branch while its eventual replies stay unowned.
    const prior = [
      {
        id: "q0",
        role: "user",
        parts: [],
        metadata: { branchGroupId: "e", branchIndex: 0 },
      },
      {
        id: "q1",
        role: "user",
        parts: [],
        metadata: { branchGroupId: "e", branchIndex: 1 },
      },
      {
        id: "steer-1",
        role: "user",
        parts: [],
        metadata: { steer: { entryId: "st1", state: "queued" } },
      },
    ]
    useChatStore.setState({
      sessions: {
        s9: {
          ...(useChatStore.getState().sessions.s9 ?? makeSessionSlice()),
          messages: prior,
          status: "streaming",
          activeBranchByGroup: {},
          pendingApprovals: [],
        },
      },
      openSessionIds: ["s9"],
      lastSendBySession: { s9: { content: "q", options: {}, attemptIndex: 0 } },
    } as never)
    applySdkEventMock.mockReturnValueOnce({
      messages: [...prior, { id: "r1", role: "assistant", parts: [] }],
      turnComplete: true,
    })
    const owners = ref(new Map<string, string>([["s9", "q1"]]))
    const registry = new SessionCoalescingRegistry({
      onCommit: () => {},
      onPersist: () => {},
      persistDelayMs: 0,
    })

    await handleEvent(
      { type: "event", sessionId: "s9", event: { type: "result" } } as never,
      ref<string | null>("s9"),
      ref<string[]>([]),
      ref(new Map<string, { groupId: string; index: number }>()),
      owners,
      ref(null),
      {
        messagesMirrorRef: ref(new Map()),
        registry,
        getExecutionHandle: () => undefined,
      } as never
    )

    const messages = useChatStore.getState().sessions.s9?.messages ?? []
    expect(messages.find((m) => m.id === "r1")?.metadata).toMatchObject({
      branchOwnerId: "q1",
    })
    // The steer bubble keeps no owner — it belongs to whichever branch is
    // current when it drains, not to the variant that happened to be live
    // while it was typed.
    expect(
      (messages.find((m) => m.id === "steer-1")?.metadata as { branchOwnerId?: string })
        ?.branchOwnerId
    ).toBeUndefined()
  })
})

describe("Router + Fusion turn wiring (ADR-0188)", () => {
  const ref = <T>(value: T) => ({ current: value }) as React.MutableRefObject<T>
  const route = {
    runId: "rf-1",
    decisionId: "dec-1",
    actionId: "direct_baseline",
    mode: "direct",
    ruleId: null,
    deploymentId: "openai::gpt-5",
    providerId: "openai",
    modelId: "gpt-5",
    budgetMode: "tracked",
    capMicrousd: 500_000,
    reserveEstimateMicrousd: 12_000,
    priceKnown: true,
    acceptanceProfile: "text_basic",
  }
  const summary = {
    runId: "rf-1",
    status: "succeeded",
    spentMicrousd: 4_200,
    overspendMicrousd: 0,
    modelCalls: 2,
    costStatus: "actual",
    frozen: false,
    refusalCode: null,
    bypass: null,
  }

  const dispatch = async (evt: unknown, sessionId = "rf") => {
    const registry = new SessionCoalescingRegistry({
      onCommit: () => {},
      onPersist: () => {},
      persistDelayMs: 0,
    })
    await handleEvent(
      evt as never,
      ref<string | null>(sessionId),
      ref<string[]>([]),
      ref(new Map<string, { groupId: string; index: number }>()),
      ref(new Map<string, string>()),
      ref(null),
      {
        messagesMirrorRef: ref(new Map()),
        registry,
        getExecutionHandle: () => undefined,
      } as never
    )
  }

  const seed = (options: Record<string, unknown>) =>
    useChatStore.setState({
      sessions: {
        rf: {
          ...(useChatStore.getState().sessions.rf ?? makeSessionSlice()),
          messages: [],
          status: "streaming",
          pendingApprovals: [],
          errorDiagnostic: null,
        },
      },
      openSessionIds: ["rf"],
      lastSendBySession: { rf: { content: "q", options, attemptIndex: 0 } },
    } as never)

  const resultTurn = () =>
    applySdkEventMock.mockReturnValueOnce({
      messages: [{ id: "a1", role: "assistant", parts: [{ type: "text", text: "answer" }] }],
      turnComplete: true,
      result: { type: "result", subtype: "success", usage: { input_tokens: 10, output_tokens: 5 } },
    })

  const assistantRun = () =>
    (
      useChatStore.getState().sessions.rf?.messages.find((m) => m.role === "assistant")
        ?.metadata as { run?: Record<string, unknown> } | undefined
    )?.run

  beforeEach(() => {
    for (const fn of Object.values(mockRouterFusionGate)) fn.mockClear()
    mockRouterFusionGate.routerFusionTurnActive.mockReturnValue(false)
    mockRouterFusionGate.finishRouterFusionTurn.mockResolvedValue(null)
    mockRouterFusionGate.finishAllRouterFusionTurns.mockReturnValue(undefined)
    mockAttemptRoutingFallback.mockReset().mockResolvedValue(false)
    mockRecordProviderOutcome.mockReset()
    mockRecordResultUsage.mockReset().mockResolvedValue(null)
  })

  it("retires the previous SDK breakdown when the new result has only window usage", async () => {
    const { useSessionContextStore } = await import("@/stores/chat/session-context-store")
    useSessionContextStore.getState().recordSnapshot(
      "rf",
      {
        sdkUsage: { totalTokens: 500, maxTokens: 1000, percentage: 50, categories: [] },
      },
      { persist: false }
    )
    seed({ provider: "anthropic", model: "sonnet" })
    resultTurn()
    await dispatch({ type: "event", sessionId: "rf", event: { type: "result" } })
    const snapshot = useSessionContextStore.getState().snapshots.rf
    expect(snapshot?.windowUsage?.inputTokens).toBe(10)
    expect(snapshot?.sdkUsage).toBeUndefined()
  })

  it("hands the three ledger frames to Router + Fusion", async () => {
    const frames = [
      { type: "call_reserve_request", sessionId: "rf", runId: "rf-1", requestId: "q1" },
      { type: "call_attempt_result", sessionId: "rf", runId: "rf-1", attemptId: "a1" },
      { type: "ledger_bypassed", sessionId: "rf", reason: "timeout" },
    ]
    for (const frame of frames) await dispatch(frame)
    expect(mockRouterFusionGate.handleRouterFusionSidecarFrame.mock.calls.map(([f]) => f)).toEqual(
      frames
    )
  })

  it("[ACC:OFF-02] leaves an unledgered turn's result, metadata and usage exactly as before", async () => {
    seed({ provider: "anthropic", model: "sonnet" })
    resultTurn()
    await dispatch({ type: "event", sessionId: "rf", event: { type: "result" } })
    expect(mockRouterFusionGate.finishRouterFusionTurn).not.toHaveBeenCalled()
    expect(assistantRun()).not.toHaveProperty("routerFusion")
    expect(mockRecordResultUsage).toHaveBeenCalledTimes(1)
    expect(mockRecordResultUsage.mock.calls[0][0]).not.toHaveProperty("ledger")
  })

  it("seals the submitted mode even if the session changes", async () => {
    seed({
      provider: "anthropic",
      model: "sonnet",
      execution: {
        route: { kind: "direct" },
        composition: {
          presetId: "selected",
          presetName: "My mode",
          presetIcon: "Eye",
          toolPresentation: "native",
          warnings: [{ reason: "presentation-unavailable", requested: "code", applied: "native" }],
        },
      },
    })
    resultTurn()
    await dispatch({ type: "event", sessionId: "rf", event: { type: "result" } })
    expect(assistantRun()?.agent).toMatchObject({
      presetId: "selected",
      name: "My mode",
      icon: "Eye",
      toolPresentation: "native",
      warnings: [{ reason: "presentation-unavailable", requested: "code", applied: "native" }],
    })
  })

  it("settles a stopped turn as interrupted", async () => {
    seed({})
    const setStatus = jest.spyOn(useChatStore.getState(), "setSessionStatus")
    try {
      await dispatch({ type: "session_ended", sessionId: "rf", interrupted: true })
      expect(setStatus).toHaveBeenCalledWith("rf", "idle", { turnOutcome: "interrupted" })
    } finally {
      setStatus.mockRestore()
    }
  })

  it("leaves a turn a headless caller claimed to that caller's own usage row", async () => {
    try {
      seed({ provider: "anthropic", model: "sonnet" })
      claimTurnUsage("rf", "claimed-turn")
      resultTurn()
      await dispatch({
        type: "event",
        sessionId: "rf",
        turnId: "claimed-turn",
        event: { type: "result" },
      })
      expect(mockRecordResultUsage).not.toHaveBeenCalled()
      // A later, unclaimed turn in the same session is still booked here.
      resultTurn()
      await dispatch({
        type: "event",
        sessionId: "rf",
        turnId: "next-turn",
        event: { type: "result" },
      })
      expect(mockRecordResultUsage).toHaveBeenCalledTimes(1)
    } finally {
      __resetClaimedTurnUsageForTesting()
    }
  })

  it("seals a ledgered turn at its result and books the ledger's cost on the message and usage row", async () => {
    seed({ provider: "openai", model: "gpt-5", routerFusion: route })
    mockRouterFusionGate.routerFusionTurnActive.mockReturnValue(true)
    mockRouterFusionGate.finishRouterFusionTurn.mockResolvedValue(summary)
    resultTurn()
    await dispatch({ type: "event", sessionId: "rf", event: { type: "result" } })
    expect(mockRouterFusionGate.finishRouterFusionTurn).toHaveBeenCalledWith("rf", {
      status: "succeeded",
    })
    expect(assistantRun()?.routerFusion).toEqual({
      route,
      outcome: {
        status: "succeeded",
        spentMicrousd: 4_200,
        overspendMicrousd: 0,
        modelCalls: 2,
        costStatus: "actual",
        frozen: false,
        refusalCode: null,
      },
    })
    expect(mockRecordResultUsage).toHaveBeenCalledWith(
      expect.objectContaining({ ledger: { runId: "rf-1", costUsd: 0.0042 } })
    )
  })

  it("[ACC:ISO-01] records a send that bypassed Router + Fusion on the message", async () => {
    seed({
      provider: "openai",
      model: "gpt-5",
      routerFusionBypass: { code: "db_unavailable", justTripped: true },
    })
    resultTurn()
    await dispatch({ type: "event", sessionId: "rf", event: { type: "result" } })
    expect(assistantRun()?.routerFusion).toEqual({
      bypass: { code: "db_unavailable", justTripped: true },
    })
    expect(mockRecordResultUsage.mock.calls[0][0]).not.toHaveProperty("ledger")
  })

  it("[ACC:ISO-04] ends a refused turn with the refusal, without a breaker record or a fallback", async () => {
    seed({ provider: "openai", model: "gpt-5", routerFusion: route })
    mockRouterFusionGate.routerFusionTurnActive.mockReturnValue(true)
    await dispatch({
      type: "session_ended",
      sessionId: "rf",
      error: "Router + Fusion refused the call: RUN_BUDGET_EXHAUSTED",
      routerFusionRefusal: { code: "RUN_BUDGET_EXHAUSTED" },
    })
    expect(mockRouterFusionGate.finishRouterFusionTurn).toHaveBeenCalledWith("rf", {
      status: "failed",
      error: { code: "RUN_BUDGET_EXHAUSTED", message: "Router + Fusion refused a call." },
    })
    expect(mockRecordProviderOutcome).not.toHaveBeenCalled()
    expect(mockAttemptRoutingFallback).not.toHaveBeenCalled()
    expect(useChatStore.getState().sessions.rf?.errorDiagnostic?.code).toBe("routerFusionRefused")
  })

  it("ends a turn with no resolvable provider on the settings card, not the breaker", async () => {
    seed({ provider: "anthropic", model: "sonnet" })
    await dispatch({
      type: "session_ended",
      sessionId: "rf",
      error: 'Provider "anthropic" is not configured.',
      providerUnresolved: { code: "no_candidates", providerId: "anthropic" },
    })
    // Nothing reached the provider: tripping its breaker would block the
    // first send after the user adds the key.
    expect(mockRecordProviderOutcome).not.toHaveBeenCalled()
    expect(mockAttemptRoutingFallback).not.toHaveBeenCalled()
    const diagnostic = useChatStore.getState().sessions.rf?.errorDiagnostic
    expect(diagnostic?.code).toBe("providerMisconfigured")
    expect(diagnostic?.meta?.providerId).toBe("anthropic")
    expect(diagnostic?.actions).toContainEqual({ kind: "open-settings", section: "ai-connections" })
  })

  it("keeps the sidecar's own words and the turn's span on the refusal diagnostic", async () => {
    seed({ provider: "openai", model: "gpt-5", routerFusion: route, spanId: "span-7" })
    mockRouterFusionGate.routerFusionTurnActive.mockReturnValue(true)
    await dispatch({
      type: "session_ended",
      sessionId: "rf",
      error: "Router + Fusion refused the call: CALL_LIMIT_EXCEEDED",
      // The sidecar only ever sends machine codes as the message (ADR-0188 PII).
      routerFusionRefusal: { code: "CALL_LIMIT_EXCEEDED", message: "withheld" },
    })
    const diagnostic = useChatStore.getState().sessions.rf?.errorDiagnostic as {
      code: string
      detail?: string
      meta?: { spanId?: string }
    }
    expect(diagnostic.code).toBe("routerFusionRefused")
    expect(diagnostic.detail).toBe("CALL_LIMIT_EXCEEDED\nwithheld")
    expect(diagnostic.meta?.spanId).toBe("span-7")
  })

  it("holds a plugin's refusal against nobody and takes it to no other provider", async () => {
    seed({ provider: "openai", model: "gpt-5" })
    await dispatch({
      type: "session_ended",
      sessionId: "rf",
      error: "network timeout",
      code: "PLUGIN_INTERCEPTOR_REFUSED",
    })
    expect(mockAttemptRoutingFallback).not.toHaveBeenCalled()
    expect(mockRecordProviderOutcome).not.toHaveBeenCalled()
  })

  it("seals a failed ledgered turn before a routing fallback may start the next run", async () => {
    seed({ provider: "openai", model: "gpt-5", routerFusion: route })
    mockRouterFusionGate.routerFusionTurnActive.mockReturnValue(true)
    await dispatch({ type: "session_ended", sessionId: "rf", error: "overloaded", httpStatus: 529 })
    expect(mockRouterFusionGate.finishRouterFusionTurn).toHaveBeenCalledWith("rf", {
      status: "failed",
      error: { code: "TURN_ERROR", message: "overloaded" },
    })
    expect(mockRecordProviderOutcome).toHaveBeenCalled()
    expect(mockAttemptRoutingFallback).toHaveBeenCalled()
    expect(mockRouterFusionGate.finishRouterFusionTurn.mock.invocationCallOrder[0]).toBeLessThan(
      mockAttemptRoutingFallback.mock.invocationCallOrder[0]
    )
  })

  it("[ACC:OFF-02] does not touch Router + Fusion when an unledgered turn ends", async () => {
    seed({ provider: "anthropic", model: "sonnet" })
    await dispatch({ type: "session_ended", sessionId: "rf", error: "overloaded" })
    expect(mockRouterFusionGate.finishRouterFusionTurn).not.toHaveBeenCalled()
    expect(mockAttemptRoutingFallback).toHaveBeenCalled()
    expect(useChatStore.getState().sessions.rf?.errorDiagnostic?.code).not.toBe(
      "routerFusionRefused"
    )
  })

  it("closes tool calls a failed turn left open, in the slice and the written transcript", async () => {
    seed({ provider: "anthropic", model: "sonnet" })
    useChatStore.getState().replaceSessionMessages("rf", [
      { id: "u1", role: "user", parts: [{ type: "text", text: "q" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [{ type: "tool-Read", toolCallId: "t1", state: "input-available", input: {} }],
      },
    ] as never)
    mockPersistMessages.mockClear()
    await dispatch({ type: "session_ended", sessionId: "rf", error: "overloaded" })
    const part = useChatStore.getState().sessions.rf?.messages[1]?.parts[0] as {
      state: string
      errorText?: string
    }
    expect(part.state).toBe("output-error")
    expect(part.errorText).toMatch(/^Interrupted/)
    const written = mockPersistMessages.mock.calls.at(-1)?.[1] as Array<{
      parts: Array<{ state?: string }>
    }>
    expect(written[1].parts[0].state).toBe("output-error")
  })

  it("seals every ledgered turn when the sidecar exits", async () => {
    let sealed = false
    mockRouterFusionGate.finishAllRouterFusionTurns.mockImplementation(() =>
      Promise.resolve().then(() => {
        sealed = true
      })
    )
    await dispatch({ type: "sidecar_exited", code: 1 })
    expect(mockRouterFusionGate.finishAllRouterFusionTurns).toHaveBeenCalledWith(
      expect.objectContaining({ code: "SIDECAR_EXITED" })
    )
    expect(sealed).toBe(true)
  })
})

describe("renderer broker Auto-mode responder", () => {
  it.each(["allow", "deny", "ask"] as const)(
    "routes %s without requiring the native SDK approval transport",
    async (decision) => {
      const { runAutoModeForTool } =
        await import("@/lib/ai/agent/execution/permissions/auto-mode-runner")
      const { tryAutoModeDecision } = await import("./agent-chat-events")
      jest
        .mocked(runAutoModeForTool)
        .mockResolvedValueOnce({ decision, source: "rules", reason: "fixture" } as never)
      const respond = jest.fn(async (_decision: "allow" | "deny", _message?: string) => {})
      const handled = await tryAutoModeDecision(
        {
          sessionId: "chat",
          requestId: "external-tool-host:test",
          toolName: "Bash",
          input: { command: "pwd" },
        },
        respond
      )
      expect(handled).toBe(decision !== "ask")
      if (decision === "ask") expect(respond).not.toHaveBeenCalled()
      else expect(respond.mock.calls[0][0]).toBe(decision)
      // The judge's customized guidance is looked up for this session (ADR-0236).
      expect(jest.mocked(runAutoModeForTool).mock.calls.at(-1)?.[0]).toMatchObject({
        contextKey: "chat",
        promptContext: { sessionId: "chat" },
      })
    }
  )

  // F20: the request carries no directory, so the session's own is resolved.
  it("hands Auto-mode the session's effective working directory", async () => {
    const { runAutoModeForTool } =
      await import("@/lib/ai/agent/execution/permissions/auto-mode-runner")
    const { tryAutoModeDecision } = await import("./agent-chat-events")
    jest
      .mocked(runAutoModeForTool)
      .mockResolvedValueOnce({ decision: "ask", source: "rule", reason: "fixture" } as never)
    mockReadSession.mockResolvedValueOnce({ id: "chat", workingDir: "/repo/override" })
    await tryAutoModeDecision(
      { sessionId: "chat", requestId: "r", toolName: "Bash", input: { command: "pwd" } },
      jest.fn(async () => {})
    )
    const args = jest.mocked(runAutoModeForTool).mock.calls.at(-1)?.[0]
    await expect(args?.resolveCwd?.()).resolves.toBe("/repo/override")
    expect(mockReadSession).toHaveBeenLastCalledWith("chat")
    mockReadSession.mockResolvedValueOnce(undefined)
    await expect(args?.resolveCwd?.()).resolves.toBeUndefined()
  })
})

describe("Auto mode and per-call tools (ADR-0201)", () => {
  it("never lets Auto mode allow a per-call tool, but lets it deny one", async () => {
    const { runAutoModeForTool } =
      await import("@/lib/ai/agent/execution/permissions/auto-mode-runner")
    const { tryAutoModeDecision } = await import("./agent-chat-events")
    const respond = jest.fn(async (_decision: "allow" | "deny", _message?: string) => {})
    const request = {
      sessionId: "chat",
      requestId: "req",
      toolName: "mcp__cognia-plugin-tools__browser_set_files",
      input: { ref: "f", paths: ["a"] },
      requiresPerCallApproval: true,
    }
    jest
      .mocked(runAutoModeForTool)
      .mockResolvedValueOnce({ decision: "allow", source: "rules", reason: "fixture" } as never)
    await expect(tryAutoModeDecision(request, respond)).resolves.toBe(false)
    expect(respond).not.toHaveBeenCalled()

    jest
      .mocked(runAutoModeForTool)
      .mockResolvedValueOnce({ decision: "deny", source: "rules", reason: "fixture" } as never)
    await expect(tryAutoModeDecision(request, respond)).resolves.toBe(true)
    expect(respond.mock.calls[0][0]).toBe("deny")
  })
})

it.each([false, true])(
  "persists Host personal marks on desktop/connector assistant and tool rows (connector=%s)",
  async (connector) => {
    const { createDbTestFixture } = await import("@/lib/db/test-fixture")
    const { getDb } = await import("@/lib/db/schema")
    const { startToolExecutionRun, LOCAL_PERSON_RUN } =
      await import("@/lib/execution/acting-authority")
    const { admitPersonalCredential } = await import("@/lib/execution/personal-credential")
    const fixture = createDbTestFixture()
    await fixture.initialize()
    const sessionId = `marked-event-${connector}`
    const registry = new SessionCoalescingRegistry({
      onCommit: (id, messages) => useChatStore.getState().replaceSessionMessages(id, messages),
      onPersist: () => {},
      persistDelayMs: 0,
    })
    const previousPersist = mockPersistMessages.getMockImplementation()!
    mockPersistMessages.mockImplementation(jest.requireActual("@/lib/db/messages").persistMessages)
    try {
      await getDb().sessions.put({
        id: sessionId,
        title: "Marked",
        kind: "direct",
        createdAt: 1,
        updatedAt: 1,
        ...(connector
          ? {
              platformBinding: {
                platform: "lark",
                adapterId: "adapter",
                conversationKey: "chat",
                conversationRef: { platform: "lark", adapterId: "adapter" },
              },
            }
          : {}),
      })
      const run = await startToolExecutionRun(sessionId, {
        localAuthorization:
          LOCAL_PERSON_RUN as typeof import("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
      })
      expect(
        await admitPersonalCredential(
          { executionRunId: run.id },
          { source: "google-docs", person: { kind: "local-person" } }
        )
      ).toMatchObject({ ok: true })
      bindToolCallRun(sessionId, run.id, run.id, "attempt")
      useChatStore.getState().clear()
      useChatStore.getState().setActiveSession(sessionId)
      useChatStore.getState().setLastSend(sessionId, {
        content: "question",
        options: { turnId: run.id },
        attemptIndex: 0,
      })
      const reply = {
        id: `private-${connector}`,
        role: "assistant",
        parts: [
          { type: "text", text: "private answer" },
          {
            type: "dynamic-tool",
            toolName: "read",
            toolCallId: "read",
            state: "output-available",
            input: {},
            output: "private tool result",
          },
        ],
      }
      applySdkEventMock.mockReturnValueOnce({ messages: [reply], turnComplete: true })
      await handleEvent(
        {
          type: "event",
          sessionId,
          turnId: run.id,
          attemptId: "attempt",
          event: { type: "result" },
        } as never,
        { current: sessionId },
        { current: [] },
        { current: new Map() },
        { current: new Map() },
        { current: null },
        { messagesMirrorRef: { current: new Map() }, registry, getExecutionHandle: () => undefined }
      )
      expect((await getDb().messages.get(reply.id))?.metadata).toMatchObject({
        personalMarks: [expect.objectContaining({ source: "google-docs" })],
        ...(connector ? { personalMarkVersion: 1 } : {}),
      })
    } finally {
      registry.clear()
      mockPersistMessages.mockImplementation(previousPersist)
      useChatStore.getState().clear()
      await fixture.dispose()
    }
  }
)

it("R1: an unclaimed native permission request still reaches the approval UI", async () => {
  const hooks = await import("@/lib/plugin/messaging/agent-hook-dispatch")
  const pre = jest.spyOn(hooks, "dispatchPreToolUse").mockResolvedValueOnce({ action: "allow" })
  const store = useChatStore.getState()
  store.clear()
  store.setActiveSession("approval-original")
  useChatStore.setState({ openSessionIds: ["approval-original"] })
  const push = jest.spyOn(useChatStore.getState(), "pushApproval")
  try {
    await handleEvent(
      {
        type: "permission_request",
        sessionId: "approval-original",
        requestId: "original-request",
        toolName: "Read",
        input: { file_path: "local.txt" },
        requiresPerCallApproval: true,
      } as never,
      { current: "approval-original" },
      { current: [] },
      { current: new Map() },
      { current: new Map() },
      { current: null },
      {
        messagesMirrorRef: { current: new Map() },
        registry: {},
        getExecutionHandle: () => undefined,
      } as never
    )
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ requestId: "original-request" }))
  } finally {
    pre.mockRestore()
    push.mockRestore()
    useChatStore.getState().clear()
  }
})

describe("deletedMessageIds", () => {
  const row = (id: string) => ({ id, role: "assistant" as const, parts: [] })

  it("is empty without walking for an in-place update", () => {
    const list = [row("a"), row("b")]
    const spy = jest.spyOn(Set.prototype, "add")
    try {
      expect(deletedMessageIds(list, list)).toEqual([])
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it("lists the rows the event dropped, in their old order", () => {
    expect(deletedMessageIds([row("a"), row("b"), row("c")], [row("c"), row("x")])).toEqual([
      "a",
      "b",
    ])
  })
})
