import type { UIMessage } from "ai"
import type { SendOptions } from "@cognia/agent-config-types"
import { sessionExternalLane, setSessionExternalLane } from "@/lib/chat/steer-runtime"
import { SessionCoalescingRegistry } from "@/lib/chat/stream-coalescing"
import type { useChatStore } from "@/stores/chat"
import {
  resolveHostThreadSystemPrompt,
  runExternalAgentTurn,
  type ExternalAgentTurnContext,
} from "./agent-chat-external-turn"
import { CODEX_THREAD_APP_NOTE } from "@cognia/agent-codex/runtime-policy"
import { subscribeDiagnostic } from "@/lib/diagnostics/bus"
import type { CogniaDiagnostic } from "@cognia/diagnostics"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type {
  executeOnRemoteHostAgent,
  RemoteExternalAgentResult,
} from "@/lib/ai/agent/external/runtimes/remote/remote-execute"
import { useSessionContextStore } from "@/stores/chat/session-context-store"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"

jest.mock("@/lib/db/session-usage", () => ({
  recordExternalAgentUsage: jest.fn(async () => undefined),
}))

jest.mock("@/lib/plugin/messaging/message-bus", () => ({
  ...jest.requireActual("@/lib/plugin/messaging/message-bus"),
  emitSystemBusEvent: jest.fn(),
}))
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: async () => (key: string) => `worded: ${key}`,
}))
const ensureExternalAgentReady = jest.fn()
jest.mock("@/lib/agent/ensure-external-agent-ready", () => ({
  ensureExternalAgentReady: (...args: unknown[]) => ensureExternalAgentReady(...args),
}))
const executeOnExternalAgentMock = jest.fn()
const getExternalAgentManagerMock = jest.fn()
jest.mock("@/lib/ai/agent/external/manager", () => ({
  executeOnExternalAgent: (...args: unknown[]) => executeOnExternalAgentMock(...args),
  getExternalAgentManager: () => getExternalAgentManagerMock(),
}))
const getRemoteHostConfigMock = jest.fn()
jest.mock("@/lib/ai/agent/external/runtimes/remote/remote-host-configs", () => ({
  ...jest.requireActual("@/lib/ai/agent/external/runtimes/remote/remote-host-configs"),
  getRemoteHostConfig: (...args: unknown[]) => getRemoteHostConfigMock(...args),
}))
const executeOnRemoteHostAgentMock = jest.fn()
jest.mock("@/lib/ai/agent/external/runtimes/remote/remote-execute", () => ({
  ...jest.requireActual("@/lib/ai/agent/external/runtimes/remote/remote-execute"),
  executeOnRemoteHostAgent: (...args: unknown[]) => executeOnRemoteHostAgentMock(...args),
}))
const prepareRunRecordMock = jest.fn()
jest.mock("@/lib/ai/agent/external/runtimes/remote/run-record", () => ({
  ...jest.requireActual("@/lib/ai/agent/external/runtimes/remote/run-record"),
  prepareRunRecord: (...args: unknown[]) => prepareRunRecordMock(...args),
}))
const invalidateSessionHistoryMock = jest.fn()
jest.mock("@/lib/sync/session-history", () => ({
  ...jest.requireActual("@/lib/sync/session-history"),
  invalidateSessionHistory: (...args: unknown[]) => invalidateSessionHistoryMock(...args),
}))
jest.mock("@/lib/db/messages", () => ({
  listMessages: jest.fn(async () => []),
  persistMessages: jest.fn(async () => undefined),
  commitMessageDelta: jest.fn(async () => undefined),
}))
jest.mock("@/lib/db/sessions", () => ({
  clearBranchSeed: jest.fn(async () => undefined),
  freezeImportedSession: jest.fn(async () => undefined),
  getSession: jest.fn(async () => undefined),
  touchSession: jest.fn(async () => undefined),
  updateEngineSession: jest.fn(async () => undefined),
  updateSession: jest.fn(async () => undefined),
}))
jest.mock("@/lib/execution/personal-visibility", () => ({
  preparePersonalHistory: jest.fn(async (_sid: string, msgs: unknown[]) => ({
    messages: msgs,
    visibilityDigest: "vis-1",
    withheldMessageIds: [],
  })),
}))
jest.mock("@/lib/execution/direct-chat-run", () => ({
  finishDirectChatExecutionRun: jest.fn(async () => undefined),
  projectDirectChatCaptureEvent: jest.fn(),
}))
jest.mock("@/hooks/chat/plan-turn-settle", () => ({
  driveInSessionPlanAfterTurn: jest.fn(async () => false),
  haltInSessionPlanOnTurnFailure: jest.fn(async () => undefined),
}))
const settleAttachedSessionTurnMock = jest.fn((..._args: unknown[]) => Promise.resolve(false))
jest.mock("@/lib/chat/attached-session", () => ({
  settleAttachedSessionTurn: (...args: unknown[]) => settleAttachedSessionTurnMock(...args),
}))
const drainSessionPeerMessagesMock = jest.fn((..._args: unknown[]) => Promise.resolve(undefined))
jest.mock("@/lib/chat/session-peer-messaging", () => ({
  drainSessionPeerMessages: (...args: unknown[]) => drainSessionPeerMessagesMock(...args),
}))
const maybeDrainBackgroundResultsMock = jest.fn()
jest.mock("./background-result-runtime", () => ({
  maybeDrainBackgroundResults: (...args: unknown[]) => maybeDrainBackgroundResultsMock(...args),
}))
jest.mock("@/hooks/chat/agent-chat-turn-tasks", () => ({
  applyInstantTitle: jest.fn(async () => undefined),
  extractAssistantText: jest.fn(() => "ok"),
}))

const userRow: UIMessage = { id: "user-1", role: "user", parts: [{ type: "text", text: "hello" }] }
const earlier: UIMessage = {
  id: "assistant-0",
  role: "assistant",
  parts: [{ type: "text", text: "before" }],
}

function lane(overrides: Partial<ExternalAgentTurnContext> = {}) {
  const replaceSessionMessages = jest.fn()
  const store = {
    getState: () => ({ replaceSessionMessages, sessions: {} }),
  } as unknown as typeof useChatStore
  const refuseTurn = jest.fn(async () => false)
  const ctx: ExternalAgentTurnContext = {
    store,
    tDiagnostics: ((key: string) => key) as unknown as ExternalAgentTurnContext["tDiagnostics"],
    tPiPackages: ((key: string) => key) as unknown as ExternalAgentTurnContext["tPiPackages"],
    warnUndeliveredAttachments: jest.fn(),
    activeRef: { current: "chat" },
    ownedContinuationRef: { current: null },
    externalGatewayAbortRef: { current: new Map() },
    externalTurnSettlementsRef: { current: new Map() },
    externalToolHostsRef: { current: new Map() },
    releaseExternalToolHost: jest.fn(async () => undefined),
    registry: {} as SessionCoalescingRegistry,
    transcriptFenceRef: { current: null },
    opts: undefined,
    callOptions: undefined,
    sessionId: "chat",
    disarmBranch: jest.fn(),
    claimReplyBranch: jest.fn(() => ({})),
    rejectSend: jest.fn(() => false),
    session: undefined,
    isSessionAside: false,
    chatRunId: 1,
    executionRunId: "run-1",
    sendOptions: {} as SendOptions,
    turnManifest: undefined,
    previousMessages: [earlier],
    userMsg: userRow,
    skipAppend: false,
    next: [earlier, userRow],
    displayContent: "hello",
    personalAsideRequiresRebuild: false,
    personalAsideSourceDigest: undefined,
    externalTurn: {
      request: "hello",
      prompt: "hello",
      images: [],
      omitted: { attachments: [], unnamed: 0 },
    },
    executionContext: undefined,
    routeStamp: undefined,
    delegation: null,
    turnRuntimeRef: { kind: "external", agentId: "codex" },
    routedExternalAgentId: "codex",
    refuseTurn,
    boundWorkspaceRoot: undefined,
    takeArmedOwner: jest.fn(() => null),
    ...overrides,
  }
  return { ctx, replaceSessionMessages, refuseTurn }
}

function quietRegistry() {
  return {
    get: () => ({
      commit: { call: jest.fn(), flush: jest.fn(), cancel: jest.fn() },
      persist: { call: jest.fn(), cancel: jest.fn() },
    }),
    release: jest.fn(),
  } as unknown as SessionCoalescingRegistry
}

beforeEach(() => {
  ensureExternalAgentReady.mockReset()
  setSessionExternalLane("chat", null)
})

it("refuses a turn no agent was routed to and rolls back the optimistic user row", async () => {
  const { ctx, replaceSessionMessages, refuseTurn } = lane({ routedExternalAgentId: undefined })

  await expect(runExternalAgentTurn(ctx)).resolves.toBe(false)

  expect(replaceSessionMessages).toHaveBeenCalledWith("chat", [earlier])
  expect(refuseTurn).toHaveBeenCalledWith(
    expect.objectContaining({
      errorCode: "external_agent_not_selected",
      finishRun: true,
      diagnostic: expect.objectContaining({ code: "externalAgentNotSelected" }),
    })
  )
  // Nothing ran, so the session is not put on an external lane.
  expect(sessionExternalLane("chat")).toBeNull()
  expect(ensureExternalAgentReady).not.toHaveBeenCalled()
})

it("refuses before dispatch when the local agent cannot be readied, naming the gate's reason", async () => {
  ensureExternalAgentReady.mockResolvedValue({
    ok: false,
    reason: "no-place",
    detail: "environment refused",
  })
  const { ctx, replaceSessionMessages, refuseTurn } = lane({
    session: { id: "chat", projectId: "project-1" } as ExternalAgentTurnContext["session"],
    boundWorkspaceRoot: "/work/repo",
  })

  await expect(runExternalAgentTurn(ctx)).resolves.toBe(false)

  expect(ensureExternalAgentReady).toHaveBeenCalledWith(
    "codex",
    expect.objectContaining({
      deferConnect: false,
      environment: expect.objectContaining({
        projectId: "project-1",
        executionRoot: "/work/repo",
        surface: "interactive",
      }),
    })
  )
  expect(replaceSessionMessages).toHaveBeenCalledWith("chat", [earlier])
  expect(refuseTurn).toHaveBeenCalledWith(
    expect.objectContaining({
      errorCode: "external_agent_unavailable",
      finishRun: true,
      diagnostic: expect.objectContaining({
        code: "runPlaceRefused",
        message: "environment refused",
      }),
    })
  )
  // The lane is recorded before readiness, so a follow-up typed meanwhile
  // steers this agent; the refusal's own settle clears it.
  expect(sessionExternalLane("chat")).toBe("codex")
})

it("A09: resumes the persisted native engine pointer on reload when in-memory runtime links are cold", async () => {
  ensureExternalAgentReady.mockResolvedValue({ ok: true })
  const canResume = jest.fn(async (_agentId: string, _sessionId: string) => true)
  getExternalAgentManagerMock.mockReturnValue({
    getAgent: () => ({
      config: { id: "pi-local", protocol: "pi-rpc" },
    }),
    resolveConversationSessionId: () => undefined,
    canResumeSession: canResume,
    getAgentCapabilityProfile: () => ({
      effective: {
        "session.resume": { level: "native" },
        mcp: { level: "unsupported" },
      },
    }),
  })
  executeOnExternalAgentMock.mockResolvedValue({
    success: true,
    sessionId: "pi-native-persisted-42",
    finalResponse: "resumed reply",
    tokenUsage: { promptTokens: 12, completionTokens: 3, totalTokens: 15, contextTokens: 15 },
    messages: [],
    steps: [],
    toolCalls: [],
    duration: 5,
  })
  const coalescer = {
    commit: { call: jest.fn(), flush: jest.fn(), cancel: jest.fn() },
    persist: { call: jest.fn(), cancel: jest.fn() },
  }
  const { ctx } = lane({
    recordStartedMode: jest.fn(),
    routedExternalAgentId: "pi-local",
    turnRuntimeRef: { kind: "external", agentId: "pi-local" },
    registry: {
      get: () => coalescer,
      release: jest.fn(),
    } as unknown as SessionCoalescingRegistry,
    store: {
      getState: () => ({
        replaceSessionMessages: jest.fn(),
        setSessionStatus: jest.fn(),
        clearApproval: jest.fn(),
        sessions: { chat: { messages: [earlier, userRow] } },
      }),
    } as unknown as typeof useChatStore,
    session: {
      id: "chat",
      projectId: "project-1",
      engineSession: {
        engine: "external",
        agentId: "pi-local",
        nativeId: "pi-native-persisted-42",
        personalVisibilityDigest: "vis-1",
      },
    } as unknown as ExternalAgentTurnContext["session"],
  })

  useSessionContextStore
    .getState()
    .recordSnapshot(
      "chat",
      { sdkUsage: { totalTokens: 500, maxTokens: 1000, percentage: 50, categories: [] } },
      { persist: false }
    )
  await expect(runExternalAgentTurn(ctx)).resolves.toBe(true)
  const snapshot = useSessionContextStore.getState().snapshots.chat
  expect(snapshot?.sdkUsage).toBeUndefined()
  expect(snapshot?.windowUsage?.contextTokens).toBe(15)
  useSessionContextStore.getState().clearSession("chat")

  expect(ctx.recordStartedMode).toHaveBeenCalledTimes(1)
  expect(executeOnExternalAgentMock).toHaveBeenCalledTimes(1)
  const [, dispatchedOptions] = executeOnExternalAgentMock.mock.calls[0]!
  expect(dispatchedOptions).toMatchObject({
    agentId: "pi-local",
    sessionId: "pi-native-persisted-42",
    traceContext: { sessionId: "chat", metadata: { projectId: "project-1" } },
  })
  // Native resume was used directly rather than falling back to a transcript handoff summary.
  expect(dispatchedOptions.context?.custom?.conversationHistory).toBeUndefined()
  // The agent was asked whether it still has the session before the turn relied on it.
  expect(canResume).toHaveBeenCalledWith("pi-local", "pi-native-persisted-42")
})

it("hands the session's permission mode to the agent on a main-thread turn, not only an aside", async () => {
  ensureExternalAgentReady.mockResolvedValue({ ok: true })
  executeOnExternalAgentMock.mockReset()
  getExternalAgentManagerMock.mockReturnValue({
    getAgent: () => ({ config: { id: "codex", protocol: "codex-app-server" } }),
    resolveConversationSessionId: () => undefined,
    canResumeSession: jest.fn(async () => false),
    getAgentCapabilityProfile: () => ({
      effective: { "session.resume": { level: "native" }, mcp: { level: "unsupported" } },
    }),
  })
  executeOnExternalAgentMock.mockResolvedValue({
    success: true,
    sessionId: "codex-thread-1",
    finalResponse: "done",
    messages: [],
    steps: [],
    toolCalls: [],
    duration: 5,
  })
  const coalescer = {
    commit: { call: jest.fn(), flush: jest.fn(), cancel: jest.fn() },
    persist: { call: jest.fn(), cancel: jest.fn() },
  }
  const { ctx } = lane({
    isSessionAside: false,
    sendOptions: { permissionMode: "acceptEdits" } as SendOptions,
    registry: {
      get: () => coalescer,
      release: jest.fn(),
    } as unknown as SessionCoalescingRegistry,
    store: {
      getState: () => ({
        replaceSessionMessages: jest.fn(),
        setSessionStatus: jest.fn(),
        clearApproval: jest.fn(),
        sessions: { chat: { messages: [earlier, userRow] } },
      }),
    } as unknown as typeof useChatStore,
    session: { id: "chat" } as unknown as ExternalAgentTurnContext["session"],
  })

  await expect(runExternalAgentTurn(ctx)).resolves.toBe(true)

  const [, dispatchedOptions] = executeOnExternalAgentMock.mock.calls[0]!
  expect(dispatchedOptions).toMatchObject({
    agentId: "codex",
    permissionMode: "acceptEdits",
    permissionCeiling: { permissionMode: "acceptEdits" },
  })
})

it("marks a main-thread turn as a thread turn with the thread's engine mode (ADR-0268 §2)", async () => {
  ensureExternalAgentReady.mockResolvedValue({ ok: true })
  executeOnExternalAgentMock.mockReset()
  getExternalAgentManagerMock.mockReturnValue({
    getAgent: () => ({ config: { id: "codex", protocol: "codex-app-server" } }),
    resolveConversationSessionId: () => undefined,
    canResumeSession: jest.fn(async () => false),
    getAgentCapabilityProfile: () => ({
      effective: { "session.resume": { level: "native" }, mcp: { level: "unsupported" } },
    }),
  })
  executeOnExternalAgentMock.mockResolvedValue({
    success: true,
    sessionId: "codex-thread-2",
    finalResponse: "done",
    messages: [],
    steps: [],
    toolCalls: [],
    duration: 5,
  })
  const coalescer = {
    commit: { call: jest.fn(), flush: jest.fn(), cancel: jest.fn() },
    persist: { call: jest.fn(), cancel: jest.fn() },
  }
  const { ctx } = lane({
    sendOptions: { systemPrompt: "COGNIA", appendSystemPrompt: "TAIL" } as SendOptions,
    registry: {
      get: () => coalescer,
      release: jest.fn(),
    } as unknown as SessionCoalescingRegistry,
    store: {
      getState: () => ({
        replaceSessionMessages: jest.fn(),
        setSessionStatus: jest.fn(),
        clearApproval: jest.fn(),
        sessions: { chat: { messages: [earlier, userRow] } },
      }),
    } as unknown as typeof useChatStore,
    session: { id: "chat", engineMode: "pure" } as unknown as ExternalAgentTurnContext["session"],
  })

  await expect(runExternalAgentTurn(ctx)).resolves.toBe(true)

  const [, dispatchedOptions] = executeOnExternalAgentMock.mock.calls[0]!
  // The manager replaces the thread prompt by the mode; the turn hands both over.
  expect(dispatchedOptions).toMatchObject({
    systemPrompt: "COGNIA\n\nTAIL",
    threadTurn: { engineMode: "pure" },
  })
})

describe("resolveHostThreadSystemPrompt (ADR-0268 §2)", () => {
  beforeEach(() => getRemoteHostConfigMock.mockReset())
  // What the Host answers: the head record, the configuration inside it.
  const hostRecord = (protocol: string) => ({
    configId: "cfg",
    revision: "rev",
    lifecycleGeneration: 1,
    seq: 1,
    config: { id: "cfg", protocol },
    enabled: true,
  })

  it("applies the Host configuration's engine policy", async () => {
    getRemoteHostConfigMock.mockResolvedValue(hostRecord("codex-app-server"))
    await expect(resolveHostThreadSystemPrompt("cfg", "COGNIA", undefined)).resolves.toBe(
      CODEX_THREAD_APP_NOTE
    )
    await expect(resolveHostThreadSystemPrompt("cfg", "COGNIA", "pure")).resolves.toBeUndefined()
    expect(getRemoteHostConfigMock).toHaveBeenCalledWith("cfg")
  })

  it("keeps the thread prompt for other agents, a missing configuration or an unreachable Host", async () => {
    getRemoteHostConfigMock.mockResolvedValueOnce(hostRecord("acp"))
    await expect(resolveHostThreadSystemPrompt("cfg", "COGNIA", "pure")).resolves.toBe("COGNIA")
    getRemoteHostConfigMock.mockResolvedValueOnce(null)
    await expect(resolveHostThreadSystemPrompt("cfg", "COGNIA", "pure")).resolves.toBe("COGNIA")
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    getRemoteHostConfigMock.mockRejectedValueOnce(new Error("offline"))
    await expect(resolveHostThreadSystemPrompt("cfg", "COGNIA", undefined)).resolves.toBe("COGNIA")
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe("lossless rewind on Codex (ADR-0268 P2.5)", () => {
  const keptPrompt: UIMessage = {
    id: "user-0",
    role: "user",
    parts: [{ type: "text", text: "first" }],
  }
  const keptReply = {
    id: "assistant-0",
    role: "assistant",
    parts: [{ type: "text", text: "before" }],
    metadata: { engineEntry: { sessionId: "thread-1", entryId: "turn-a", agentId: "codex" } },
  } as UIMessage

  async function regenerate(manager: Record<string, unknown>) {
    ensureExternalAgentReady.mockResolvedValue({ ok: true })
    executeOnExternalAgentMock.mockReset()
    const { listMessages } = jest.requireMock("@/lib/db/messages") as {
      listMessages: jest.Mock
    }
    listMessages.mockResolvedValue([keptPrompt, keptReply, userRow])
    const { updateEngineSession } = jest.requireMock("@/lib/db/sessions") as {
      updateEngineSession: jest.Mock
    }
    updateEngineSession.mockClear()
    getExternalAgentManagerMock.mockReturnValue({
      getAgent: () => ({ config: { id: "codex", protocol: "codex-app-server" } }),
      resolveConversationSessionId: () => undefined,
      canResumeSession: jest.fn(async () => false),
      getAgentCapabilityProfile: () => ({
        effective: { "session.resume": { level: "native" }, mcp: { level: "unsupported" } },
      }),
      ...manager,
    })
    executeOnExternalAgentMock.mockImplementation(
      async (_prompt: unknown, options: { onEvent?: (event: unknown) => void }) => {
        options.onEvent?.({
          type: "done",
          sessionId: "thread-forked",
          timestamp: new Date(),
          success: true,
          nativeTurnId: "turn-b",
        })
        return {
          success: true,
          sessionId: "thread-forked",
          finalResponse: "again",
          messages: [],
          steps: [],
          toolCalls: [],
          duration: 5,
        }
      }
    )
    const replaceSessionMessages = jest.fn()
    const coalescer = {
      commit: { call: jest.fn(), flush: jest.fn(), cancel: jest.fn() },
      persist: { call: jest.fn(), cancel: jest.fn() },
    }
    const { ctx } = lane({
      callOptions: { regenerateBranch: { anchorId: "user-1" } },
      previousMessages: [keptPrompt, keptReply],
      next: [keptPrompt, keptReply, userRow],
      sendOptions: {
        cwd: "/repo",
        execution: { composition: { presetId: "frozen", presetName: "Frozen" } },
      } as SendOptions,
      registry: {
        get: () => coalescer,
        release: jest.fn(),
      } as unknown as SessionCoalescingRegistry,
      store: {
        getState: () => ({
          replaceSessionMessages,
          setSessionStatus: jest.fn(),
          clearApproval: jest.fn(),
          sessions: {},
        }),
      } as unknown as typeof useChatStore,
      session: {
        id: "chat",
        engineSession: {
          engine: "external",
          agentId: "codex",
          nativeId: "thread-1",
          personalVisibilityDigest: "vis-1",
          rewindable: ["thread-1"],
        },
      } as unknown as ExternalAgentTurnContext["session"],
    })
    await expect(runExternalAgentTurn(ctx)).resolves.toBe(true)
    return { replaceSessionMessages, updateEngineSession }
  }

  it("forks the thread through the last kept turn and continues it, nothing handed over", async () => {
    const forkSession = jest.fn(async () => ({ id: "thread-forked" }))
    const { replaceSessionMessages, updateEngineSession } = await regenerate({ forkSession })

    expect(forkSession).toHaveBeenCalledWith(
      "codex",
      "thread-1",
      expect.objectContaining({
        forkAt: { kind: "turn", id: "turn-a", boundary: "through" },
        includeHistory: false,
        cwd: "/repo",
      })
    )
    const [, dispatched] = executeOnExternalAgentMock.mock.calls[0]!
    expect(dispatched).toMatchObject({ agentId: "codex", sessionId: "thread-forked" })
    expect(dispatched.resetExternalSession).toBeUndefined()
    expect(dispatched.context?.custom?.conversationHistory).toBeUndefined()

    // The fork holds exactly the kept transcript: a later rewind may fork it.
    const pointers = updateEngineSession.mock.calls.map(
      ([, next]: [string, (current: unknown) => { nativeId?: string; rewindable?: string[] }]) =>
        next(undefined)
    )
    expect(pointers).toContainEqual(
      expect.objectContaining({ nativeId: "thread-forked", rewindable: ["thread-forked"] })
    )
    // The reply records where Codex wrote it.
    const sealed = replaceSessionMessages.mock.calls.at(-1)?.[1] as UIMessage[]
    expect(sealed.at(-1)?.metadata).toMatchObject({ run: { agent: { presetId: "frozen" } } })
    expect((sealed.at(-1)?.metadata as { engineEntry?: unknown }).engineEntry).toEqual({
      sessionId: "thread-forked",
      entryId: "turn-b",
      agentId: "codex",
    })
  })
})

describe("paired external turn cancellation and fallback safety (A9, A10)", () => {
  it.each(["failure", "owner_aborted", "control_lost"])(
    "passes an AbortSignal and skips fallback after the Host accepts a turn (%s)",
    async (reason) => {
      ensureExternalAgentReady.mockResolvedValue({ ok: true })
      const { useExternalAgentStore } = await import("@/stores/agent/external-agent-store")
      const prevPolicy = useExternalAgentStore.getState().chatFailurePolicy
      useExternalAgentStore.setState({ chatFailurePolicy: "fallback" })
      const replaceSessionMessages = jest.fn()
      const setSessionError = jest.fn()
      const setSessionStatus = jest.fn()
      const setSessionDiagnostic = jest.fn()
      const ownedContinuation = jest.fn(async () => undefined)
      executeOnRemoteHostAgentMock.mockReset()
      executeOnRemoteHostAgentMock.mockImplementationOnce(
        async (
          _prompt: string,
          options: {
            signal?: AbortSignal
            onStarted?: () => void
            onDispatching: (origin: { kind: "local" }) => void
          }
        ) => {
          expect(options.signal).toBeInstanceOf(AbortSignal)
          options.onDispatching({ kind: "local" })
          options.onStarted?.()
          if (reason === "owner_aborted") ctx.externalGatewayAbortRef.current.get("chat")?.abort()
          return {
            ...(reason === "failure" ? {} : { failureReason: reason }),
            runId: "rer_test",
            success: false,
            sessionId: "",
            finalResponse: "",
            messages: [],
            steps: [],
            toolCalls: [],
            duration: 10,
            error: "remote turn failed mid-execution",
          }
        }
      )
      getRemoteHostConfigMock.mockResolvedValue(null)
      const coalescer = {
        commit: { call: jest.fn(), flush: jest.fn(), cancel: jest.fn() },
        persist: { call: jest.fn(), cancel: jest.fn() },
      }
      const { ctx } = lane({
        recordStartedMode: jest.fn(),
        ownedContinuationRef: { current: ownedContinuation },
        registry: {
          get: () => coalescer,
          release: jest.fn(),
        } as unknown as SessionCoalescingRegistry,
        store: {
          getState: () => ({
            replaceSessionMessages,
            setSessionError,
            setSessionStatus,
            setSessionDiagnostic,
            clearApproval: jest.fn(),
            sessions: {},
          }),
        } as unknown as typeof useChatStore,
        routedExternalAgentId: "eac_1",
        delegation: {
          shouldDelegate: true,
          targetAgentId: "eac_1",
          matchedRuleId: "rule-1",
          matchedRuleName: "auto",
          filteredPrompt: "hello",
        } as unknown as ExternalAgentTurnContext["delegation"],
        turnRuntimeRef: {
          kind: "host",
          configId: "eac_1",
          revision: "eacr_1",
          lifecycleGeneration: 1,
          name: "Remote Pi",
        } as unknown as ExternalAgentTurnContext["turnRuntimeRef"],
      })

      try {
        await expect(runExternalAgentTurn(ctx)).resolves.toBe(true)
        expect(ctx.recordStartedMode).toHaveBeenCalledTimes(1)
        expect(executeOnRemoteHostAgentMock).toHaveBeenCalledTimes(1)
        expect(executeOnRemoteHostAgentMock.mock.calls[0][1].workspaceCapture).toMatchObject({
          userMessageId: ctx.userMsg.id,
          assistantMessageId: expect.any(String),
        })
        if (reason === "failure") expect(setSessionDiagnostic).toHaveBeenCalled()
        else {
          const { commitMessageDelta } = await import("@/lib/db/messages")
          expect(commitMessageDelta).toHaveBeenCalledWith(
            "chat",
            expect.objectContaining({
              upserts: [
                expect.objectContaining({
                  id: ctx.userMsg.id,
                  metadata: expect.objectContaining({
                    turnAdmission: expect.objectContaining({
                      state: "outcome_unknown",
                      origin: { kind: "local" },
                    }),
                  }),
                }),
              ],
            })
          )
        }
        // A9: once onStarted fired (Host accepted the turn), fallback must NOT replay onto built-in.
        expect(ownedContinuation).not.toHaveBeenCalled()
      } finally {
        useExternalAgentStore.setState({ chatFailurePolicy: prevPolicy })
      }
    }
  )
})

// ADR-0269 §4 (ADR-0248): a start this turn causes queues as the person's
// only while a person's own composer send waits on it.
describe("the origin a turn's start declares", () => {
  const originDuringReadiness = async (callOptions: ExternalAgentTurnContext["callOptions"]) => {
    const { spawnOriginFor } = await import("@/lib/sandbox/spawn-placement-registry")
    let seen: string | undefined
    ensureExternalAgentReady.mockImplementation(async () => {
      seen = spawnOriginFor("codex")
      return { ok: false, reason: "blocked", detail: "stop here" }
    })
    const { ctx } = lane({ callOptions })
    await expect(runExternalAgentTurn(ctx)).resolves.toBe(false)
    return { seen, after: spawnOriginFor("codex") }
  }

  it("is the person's for their own send, and released when the turn ends", async () => {
    await expect(originDuringReadiness({ localAuthorization: LOCAL_PERSON_RUN })).resolves.toEqual({
      seen: "person",
      after: "derived",
    })
  })

  it("is derived for an automated turn or one no person authorized", async () => {
    await expect(
      originDuringReadiness({
        localAuthorization: LOCAL_PERSON_RUN,
        automatedTurn: "project-coordinator",
      })
    ).resolves.toEqual({ seen: "derived", after: "derived" })
    await expect(originDuringReadiness(undefined)).resolves.toEqual({
      seen: "derived",
      after: "derived",
    })
  })
})

// ADR-0269 C8: a sandbox the turn starts files its receipt under the turn's
// run, automated or not, and only while the turn runs.
it("holds the turn's run on the agent while the turn runs", async () => {
  const { spawnRunFor } = await import("@/lib/sandbox/spawn-placement-registry")
  let seen: string | undefined
  ensureExternalAgentReady.mockImplementation(async () => {
    seen = spawnRunFor("codex")
    return { ok: false, reason: "blocked", detail: "stop here" }
  })
  const { ctx } = lane({ callOptions: { automatedTurn: "project-coordinator" } })
  await expect(runExternalAgentTurn(ctx)).resolves.toBe(false)
  expect(seen).toBe("run-1")
  expect(spawnRunFor("codex")).toBeUndefined()
})

// ADR-0269 §4: on the Host lane the turn tells the Host whose it is, so a
// sandbox the Host starts for it queues in that band.
/** What a turn on the Host lane hands to the Host, with `read` run right before it is sent. */
async function hostTurn<T>(
  overrides: Partial<ExternalAgentTurnContext>,
  read: (options: Parameters<typeof executeOnRemoteHostAgent>[1], prompt: string) => T | Promise<T>,
  accepted: () => void = () => {}
): Promise<T> {
  ensureExternalAgentReady.mockResolvedValue({ ok: true })
  getRemoteHostConfigMock.mockResolvedValue(null)
  executeOnRemoteHostAgentMock.mockReset()
  let seen!: T
  executeOnRemoteHostAgentMock.mockImplementationOnce(
    async (prompt: string, options: Parameters<typeof executeOnRemoteHostAgent>[1]) => {
      seen = await read(options, prompt)
      options.onDispatching?.({ kind: "local" })
      options.onStarted?.()
      accepted()
      return {
        failureReason: "control_lost",
        runId: "rer_1",
        success: false,
        sessionId: "",
        finalResponse: "",
        messages: [],
        steps: [],
        toolCalls: [],
        duration: 1,
        error: "stop here",
      }
    }
  )
  const coalescer = {
    commit: { call: jest.fn(), flush: jest.fn(), cancel: jest.fn() },
    persist: { call: jest.fn(), cancel: jest.fn() },
  }
  const { ctx } = lane({
    registry: {
      get: () => coalescer,
      release: jest.fn(),
    } as unknown as SessionCoalescingRegistry,
    store: {
      getState: () => ({
        replaceSessionMessages: jest.fn(),
        setSessionError: jest.fn(),
        setSessionStatus: jest.fn(),
        setSessionDiagnostic: jest.fn(),
        clearApproval: jest.fn(),
        sessions: { chat: { messages: [], activeBranchByGroup: { "user-0": "assistant-0" } } },
      }),
    } as unknown as typeof useChatStore,
    routedExternalAgentId: "eac_1",
    delegation: {
      shouldDelegate: true,
      targetAgentId: "eac_1",
      matchedRuleId: "rule-1",
      matchedRuleName: "auto",
      filteredPrompt: "hello",
    } as unknown as ExternalAgentTurnContext["delegation"],
    turnRuntimeRef: {
      kind: "host",
      configId: "eac_1",
      revision: "eacr_1",
      lifecycleGeneration: 1,
      name: "Remote Pi",
    } as unknown as ExternalAgentTurnContext["turnRuntimeRef"],
    ...overrides,
  })
  await runExternalAgentTurn(ctx)
  return seen
}

describe("the copy a Host keeps of the page's turn", () => {
  const record = { messages: [], questionId: "user-1", reply: { messageId: "a", metadata: {} } }
  beforeEach(() => {
    prepareRunRecordMock.mockReset().mockResolvedValue({ record, wholeHistory: false })
    invalidateSessionHistoryMock.mockReset()
  })

  it("names the question and says whose reply this will be", async () => {
    await expect(hostTurn({}, (options) => options.record)).resolves.toBe(record)
    const [asked] = prepareRunRecordMock.mock.calls[0]
    expect(asked).toMatchObject({
      chatSessionId: "chat",
      questionId: "user-1",
      activeBranches: { "user-0": "assistant-0" },
      reply: { metadata: { run: { providerId: "external", agent: { name: "Remote Pi" } } } },
    })
    expect(asked).not.toHaveProperty("branch")
    expect(asked.reply.messageId).toEqual(expect.any(String))
  })

  it.each([
    [{ regenerateBranch: { groupId: "user-1", index: 1 } }, { kind: "regenerate" }],
    [{ branchTag: { edit: { messageId: "user-0" } } }, { kind: "edit", editsMessageId: "user-0" }],
  ])("says what the turn replaces (%j)", async (callOptions, branch) => {
    await hostTurn(
      { callOptions: callOptions as unknown as ExternalAgentTurnContext["callOptions"] },
      (options) => options.record
    )
    expect(prepareRunRecordMock.mock.calls[0][0]).toHaveProperty("branch", branch)
  })

  it("reads the conversation from the Host once the Host took all of it", async () => {
    prepareRunRecordMock.mockResolvedValue({ record, wholeHistory: true })
    await hostTurn({}, () => {
      expect(invalidateSessionHistoryMock).not.toHaveBeenCalled()
    })
    expect(invalidateSessionHistoryMock.mock.calls).toEqual([["chat"]])
  })

  it("goes on reading its own copy where the Host kept nothing", async () => {
    prepareRunRecordMock.mockResolvedValue(null)
    await expect(hostTurn({}, (options) => options.record)).resolves.toBeUndefined()
    prepareRunRecordMock.mockRejectedValue(new Error("offline"))
    await expect(hostTurn({}, (options) => options.record)).resolves.toBeUndefined()
    expect(invalidateSessionHistoryMock).not.toHaveBeenCalled()
  })

  // Every message used to hand the agent the whole conversation again.
  it("leaves it to that Host to tell the agent what it has not seen", async () => {
    const { listMessages } = jest.requireMock("@/lib/db/messages") as { listMessages: jest.Mock }
    listMessages.mockResolvedValue([
      { id: "user-0", role: "user", parts: [{ type: "text", text: "earlier question" }] },
      { id: "assistant-0", role: "assistant", parts: [{ type: "text", text: "earlier answer" }] },
      userRow,
    ])
    const prompt = () => hostTurn({}, (_options, sent) => sent)
    try {
      await expect(prompt()).resolves.toBe("hello")

      prepareRunRecordMock.mockResolvedValue(null)
      const alone = await prompt()
      expect(alone).toContain("earlier answer")
      expect(alone).toMatch(/Current user request:\nhello$/)
    } finally {
      listMessages.mockResolvedValue([])
    }
  })
})

describe("the origin a Host-lane turn declares", () => {
  const declared = async (callOptions: ExternalAgentTurnContext["callOptions"]) => {
    ensureExternalAgentReady.mockResolvedValue({ ok: true })
    executeOnRemoteHostAgentMock.mockReset()
    let seen: unknown = "not called"
    executeOnRemoteHostAgentMock.mockImplementationOnce(
      async (
        _prompt: string,
        options: {
          executionOrigin?: string
          onDispatching?: (origin: { kind: "local" }) => void
          onStarted?: () => void
        }
      ) => {
        seen = options.executionOrigin
        options.onDispatching?.({ kind: "local" })
        options.onStarted?.()
        return {
          failureReason: "control_lost",
          runId: "rer_origin",
          success: false,
          sessionId: "",
          finalResponse: "",
          messages: [],
          steps: [],
          toolCalls: [],
          duration: 1,
          error: "stop here",
        }
      }
    )
    getRemoteHostConfigMock.mockResolvedValue(null)
    const coalescer = {
      commit: { call: jest.fn(), flush: jest.fn(), cancel: jest.fn() },
      persist: { call: jest.fn(), cancel: jest.fn() },
    }
    const { ctx } = lane({
      callOptions,
      registry: {
        get: () => coalescer,
        release: jest.fn(),
      } as unknown as SessionCoalescingRegistry,
      store: {
        getState: () => ({
          replaceSessionMessages: jest.fn(),
          setSessionError: jest.fn(),
          setSessionStatus: jest.fn(),
          setSessionDiagnostic: jest.fn(),
          clearApproval: jest.fn(),
          sessions: {},
        }),
      } as unknown as typeof useChatStore,
      routedExternalAgentId: "eac_1",
      delegation: {
        shouldDelegate: true,
        targetAgentId: "eac_1",
        matchedRuleId: "rule-1",
        matchedRuleName: "auto",
        filteredPrompt: "hello",
      } as unknown as ExternalAgentTurnContext["delegation"],
      turnRuntimeRef: {
        kind: "host",
        configId: "eac_1",
        revision: "eacr_1",
        lifecycleGeneration: 1,
        name: "Remote Pi",
      } as unknown as ExternalAgentTurnContext["turnRuntimeRef"],
    })
    await runExternalAgentTurn(ctx)
    return seen
  }

  it("is the person's for their own send", async () => {
    await expect(declared({ localAuthorization: LOCAL_PERSON_RUN })).resolves.toBe("person")
  })

  it("declares nothing for an automated turn or one no person authorized", async () => {
    await expect(
      declared({ localAuthorization: LOCAL_PERSON_RUN, automatedTurn: "project-coordinator" })
    ).resolves.toBeUndefined()
    await expect(declared(undefined)).resolves.toBeUndefined()
  })

  it("omits client-local MCP servers on paired-host turns even when local servers carry tool restrictions", async () => {
    ensureExternalAgentReady.mockResolvedValue({ ok: true })
    executeOnRemoteHostAgentMock.mockReset()
    let seenMcp: unknown = "not called"
    executeOnRemoteHostAgentMock.mockImplementationOnce(
      async (
        _prompt: string,
        options: {
          mcpServers?: unknown
          onDispatching?: (origin: { kind: "local" }) => void
          onStarted?: () => void
        }
      ) => {
        seenMcp = options.mcpServers
        options.onDispatching?.({ kind: "local" })
        options.onStarted?.()
        return {
          failureReason: "control_lost",
          runId: "rer_mcp",
          success: false,
          sessionId: "",
          finalResponse: "",
          messages: [],
          steps: [],
          toolCalls: [],
          duration: 1,
          error: "stop here",
        }
      }
    )
    getRemoteHostConfigMock.mockResolvedValue(null)
    const coalescer = {
      commit: { call: jest.fn(), flush: jest.fn(), cancel: jest.fn() },
      persist: { call: jest.fn(), cancel: jest.fn() },
    }
    const { ctx } = lane({
      sendOptions: {
        mcpServers: { localfs: { command: "fs-mcp", args: [] } },
        disallowedMcpToolPatterns: { localfs: ["delete_*"] },
      } as unknown as ExternalAgentTurnContext["sendOptions"],
      registry: {
        get: () => coalescer,
        release: jest.fn(),
      } as unknown as SessionCoalescingRegistry,
      store: {
        getState: () => ({
          replaceSessionMessages: jest.fn(),
          setSessionError: jest.fn(),
          setSessionStatus: jest.fn(),
          setSessionDiagnostic: jest.fn(),
          clearApproval: jest.fn(),
          sessions: {},
        }),
      } as unknown as typeof useChatStore,
      routedExternalAgentId: "eac_1",
      turnRuntimeRef: {
        kind: "host",
        configId: "eac_1",
        revision: "eacr_1",
        lifecycleGeneration: 1,
        name: "Remote Pi",
      } as unknown as ExternalAgentTurnContext["turnRuntimeRef"],
    })
    await runExternalAgentTurn(ctx)
    expect(seenMcp).toEqual([])
  })
})

describe("a turn the Host refused", () => {
  const shown = async (refused: RemoteExternalAgentResult["refused"]) => {
    executeOnRemoteHostAgentMock.mockReset()
    executeOnRemoteHostAgentMock.mockResolvedValueOnce({
      runId: "rer_refused",
      success: false,
      sessionId: "",
      finalResponse: "",
      messages: [],
      steps: [],
      toolCalls: [],
      duration: 1,
      error: "in the Host's words",
      refused,
    })
    getRemoteHostConfigMock.mockResolvedValue(null)
    const setSessionDiagnostic = jest.fn()
    const { ctx } = lane({
      registry: {
        get: () => ({
          commit: { call: jest.fn(), flush: jest.fn(), cancel: jest.fn() },
          persist: { call: jest.fn(), cancel: jest.fn() },
        }),
        release: jest.fn(),
      } as unknown as SessionCoalescingRegistry,
      store: {
        getState: () => ({
          replaceSessionMessages: jest.fn(),
          setSessionError: jest.fn(),
          setSessionStatus: jest.fn(),
          setSessionDiagnostic,
          clearApproval: jest.fn(),
          sessions: {},
        }),
      } as unknown as typeof useChatStore,
      routedExternalAgentId: "eac_1",
      turnRuntimeRef: {
        kind: "host",
        configId: "eac_1",
        revision: "eacr_1",
        lifecycleGeneration: 1,
        name: "Remote Pi",
      } as unknown as ExternalAgentTurnContext["turnRuntimeRef"],
    })
    await runExternalAgentTurn(ctx)
    return setSessionDiagnostic.mock.calls[0][1]
  }

  it("words a refused place from its code and keeps the Host's sentence as detail", async () => {
    await expect(shown({ place: { code: "sandbox_pool_disabled" } })).resolves.toMatchObject({
      code: "runPlaceRefused",
      message: "worded: refused.sandboxPoolDisabled",
      detail: "in the Host's words",
    })
  })

  it("keeps the reason the Host gave for not starting the agent", async () => {
    await expect(shown({})).resolves.toMatchObject({
      code: "externalAgentNotReady",
      detail: "in the Host's words",
    })
  })
})

describe("runExternalAgentTurn project-coordinator settle hooks", () => {
  beforeEach(() => {
    settleAttachedSessionTurnMock.mockClear()
    drainSessionPeerMessagesMock.mockClear()
    maybeDrainBackgroundResultsMock.mockClear()
    ensureExternalAgentReady.mockResolvedValue({ ok: true })
    getExternalAgentManagerMock.mockReturnValue({
      getAgent: () => ({ config: { id: "codex", protocol: "codex-app-server" } }),
      resolveConversationSessionId: () => undefined,
      canResumeSession: jest.fn(async () => false),
      getAgentCapabilityProfile: () => ({
        effective: { "session.resume": { level: "native" }, mcp: { level: "unsupported" } },
      }),
      setSessionHostFacts: jest.fn(),
    })
  })

  it("settles attached sessions and drains peer messages & background results on clean completion", async () => {
    const assistantMsg: UIMessage = {
      id: "assistant-final",
      role: "assistant",
      parts: [{ type: "text", text: "ok" }],
    }
    executeOnExternalAgentMock.mockResolvedValueOnce({
      success: true,
      sessionId: "ext-sess-1",
      finalResponse: "ok",
      messages: [],
      steps: [],
      toolCalls: [],
      duration: 12,
    })
    const coalescer = {
      commit: { call: jest.fn(), flush: jest.fn(), cancel: jest.fn() },
      persist: { call: jest.fn(), cancel: jest.fn() },
    }
    const statusCalls: string[] = []
    const { ctx } = lane({
      sessionId: "thread-ext-1",
      registry: {
        get: () => coalescer,
        release: jest.fn(),
      } as unknown as SessionCoalescingRegistry,
      store: {
        getState: () => ({
          replaceSessionMessages: jest.fn(),
          setSessionError: jest.fn(),
          setSessionStatus: (_id: string, status: string) => statusCalls.push(status),
          setSessionDiagnostic: jest.fn(),
          clearApproval: jest.fn(),
          sessions: {
            "thread-ext-1": { messages: [earlier, userRow, assistantMsg] },
          },
        }),
      } as unknown as typeof useChatStore,
      routedExternalAgentId: "codex",
      delegation: {
        shouldDelegate: true,
        targetAgentId: "codex",
        matchedRuleId: "rule-1",
        matchedRuleName: "auto",
        filteredPrompt: "hello",
      } as unknown as ExternalAgentTurnContext["delegation"],
      turnRuntimeRef: {
        kind: "external",
        agentId: "codex",
      },
    })

    await runExternalAgentTurn(ctx)

    expect(settleAttachedSessionTurnMock).toHaveBeenCalledWith(
      "thread-ext-1",
      expect.objectContaining({
        outcome: "completed",
        summary: "ok",
        messageId: "assistant-final",
      })
    )
    expect(statusCalls).toContain("idle")
    expect(maybeDrainBackgroundResultsMock).toHaveBeenCalledWith("thread-ext-1", {
      turnSettled: true,
    })
    expect(drainSessionPeerMessagesMock).toHaveBeenCalledWith("thread-ext-1")
  })

  it("records error outcome on attached sessions when an external turn fails", async () => {
    executeOnExternalAgentMock.mockRejectedValueOnce(new Error("codex exited 1"))
    const coalescer = {
      commit: { call: jest.fn(), flush: jest.fn(), cancel: jest.fn() },
      persist: { call: jest.fn(), cancel: jest.fn() },
    }
    const { ctx } = lane({
      sessionId: "thread-ext-err",
      registry: {
        get: () => coalescer,
        release: jest.fn(),
      } as unknown as SessionCoalescingRegistry,
      store: {
        getState: () => ({
          replaceSessionMessages: jest.fn(),
          setSessionError: jest.fn(),
          setSessionStatus: jest.fn(),
          setSessionDiagnostic: jest.fn(),
          clearApproval: jest.fn(),
          sessions: { "thread-ext-err": { messages: [earlier, userRow] } },
        }),
      } as unknown as typeof useChatStore,
      routedExternalAgentId: "codex",
      delegation: undefined,
      turnRuntimeRef: {
        kind: "external",
        agentId: "codex",
      },
    })

    await runExternalAgentTurn(ctx)

    expect(settleAttachedSessionTurnMock).toHaveBeenCalledWith(
      "thread-ext-err",
      expect.objectContaining({ outcome: "error" })
    )
    expect(drainSessionPeerMessagesMock).not.toHaveBeenCalled()
  })
})

describe("what a native turn continues (EA07, EA08, EA44)", () => {
  const kept: UIMessage[] = [
    { id: "user-0", role: "user", parts: [{ type: "text", text: "first" }] },
    {
      id: "assistant-0",
      role: "assistant",
      parts: [{ type: "text", text: "before" }],
      metadata: { engineEntry: { sessionId: "thread-1", entryId: "turn-a", agentId: "codex" } },
    } as UIMessage,
  ]
  const links = () => useAgentRuntimeStore.getState()

  async function send(input: {
    manager?: Record<string, unknown>
    session?: Record<string, unknown>
    callOptions?: ExternalAgentTurnContext["callOptions"]
    answeredBy: string
  }) {
    ensureExternalAgentReady.mockResolvedValue({ ok: true })
    executeOnExternalAgentMock.mockReset()
    executeOnExternalAgentMock.mockResolvedValue({
      success: true,
      sessionId: input.answeredBy,
      finalResponse: "again",
      messages: [],
      steps: [],
      toolCalls: [],
      duration: 5,
    })
    const { listMessages } = jest.requireMock("@/lib/db/messages") as { listMessages: jest.Mock }
    listMessages.mockResolvedValue([...kept, userRow])
    getExternalAgentManagerMock.mockReturnValue({
      getAgent: () => ({
        config: { id: "codex", protocol: "codex-app-server", metadata: { preset: "codex" } },
      }),
      resolveConversationSessionId: () => undefined,
      canResumeSession: jest.fn(async () => true),
      getAgentCapabilityProfile: () => ({
        effective: { "session.resume": { level: "native" }, mcp: { level: "unsupported" } },
      }),
      ...input.manager,
    })
    const sessionId = (input.session?.id as string | undefined) ?? "chat"
    const diagnostics: unknown[] = []
    const { ctx } = lane({
      sessionId,
      callOptions: input.callOptions,
      previousMessages: kept,
      next: [...kept, userRow],
      registry: quietRegistry(),
      store: {
        getState: () => ({
          replaceSessionMessages: jest.fn(),
          setSessionStatus: jest.fn(),
          setSessionDiagnostic: (_id: string, value: unknown) => void diagnostics.push(value),
          clearApproval: jest.fn(),
          sessions: {},
        }),
      } as unknown as typeof useChatStore,
      session: {
        id: sessionId,
        ...input.session,
      } as unknown as ExternalAgentTurnContext["session"],
    })
    await expect(runExternalAgentTurn(ctx)).resolves.toBe(true)
    expect(diagnostics).toEqual([])
    return executeOnExternalAgentMock.mock.calls[0]![1]
  }

  beforeEach(() => {
    useAgentRuntimeStore.setState({
      runtimeRef: { kind: "external", agentId: "codex" },
      sessionRuntimeRefs: {},
      sessionExternalLinks: {},
    })
  })

  const threadOne = {
    engineSession: {
      engine: "external",
      agentId: "codex",
      nativeId: "thread-1",
      personalVisibilityDigest: "vis-1",
      rewindable: ["thread-1"],
    },
  }

  it("a rewind goes to the fork although the conversation is still linked to its parent", async () => {
    links().setSessionExternalLink("chat", { agentId: "codex", sessionId: "thread-1" })
    const sent = await send({
      callOptions: { regenerateBranch: { anchorId: "user-1" } } as never,
      session: threadOne,
      manager: { forkSession: jest.fn(async () => ({ id: "thread-forked" })) },
      answeredBy: "thread-forked",
    })
    expect(sent).toMatchObject({ sessionId: "thread-forked" })
    expect(links().sessionExternalLinks.chat).toMatchObject({ sessionId: "thread-forked" })
  })

  const imported = {
    id: "import:codex:1",
    importOwnership: "native-bound",
    importRuntimeBinding: { presetId: "codex", nativeSessionId: "thread-1" },
    composition: { verifiedNativeResume: true, verifiedNativeResumeAgentId: "codex" },
  }

  it("a verified import continues where it came from until the user moves it", async () => {
    const first = await send({ session: imported, answeredBy: "thread-1" })
    expect(first.sessionId).toBe("thread-1")
    expect(first.context.custom.conversationHistory).toBeUndefined()

    links().setSessionExternalLink(imported.id, { agentId: "codex", sessionId: "thread-child" })
    const next = await send({ session: imported, answeredBy: "thread-child" })
    expect(next).toMatchObject({ sessionId: "thread-child" })
    expect(links().sessionExternalLinks[imported.id]).toMatchObject({ sessionId: "thread-child" })
  })

  it("a session that is gone is not sent to, and the transcript goes along", async () => {
    links().setSessionExternalLink("chat", { agentId: "codex", sessionId: "thread-1" })
    const sent = await send({
      session: threadOne,
      manager: { canResumeSession: jest.fn(async () => false) },
      answeredBy: "thread-new",
    })
    expect(sent.sessionId).toBeUndefined()
    expect(sent.context.custom.conversationHistory).toContain("before")
    expect(links().sessionExternalLinks.chat).toMatchObject({ sessionId: "thread-new" })
  })
})

describe("a turn that breaks off (EA02, EA10, EA11, EA28)", () => {
  const { driveInSessionPlanAfterTurn, haltInSessionPlanOnTurnFailure } = jest.requireMock(
    "@/hooks/chat/plan-turn-settle"
  ) as { driveInSessionPlanAfterTurn: jest.Mock; haltInSessionPlanOnTurnFailure: jest.Mock }
  const { recordExternalAgentUsage } = jest.requireMock("@/lib/db/session-usage") as {
    recordExternalAgentUsage: jest.Mock
  }
  const text = { type: "message_delta", delta: { type: "text", text: "half" } }
  const toolDone = [
    { type: "tool_use_start", toolUseId: "t", toolName: "Edit", rawInput: { path: "a" } },
    { type: "tool_result", toolUseId: "t", result: "written" },
  ]
  const usage = { promptTokens: 90, completionTokens: 9, totalTokens: 99 }
  const failed = (fields: Record<string, unknown> = {}) => ({
    success: false,
    sessionId: "native",
    finalResponse: "",
    messages: [],
    steps: [],
    toolCalls: [],
    duration: 5,
    error: "connection lost",
    ...fields,
  })
  const planStep = { planId: "plan", stepId: "step", generationId: "gen" }

  async function run(input: {
    /** What the agent reports, and rows other writers add to the conversation meanwhile. */
    events?: Array<Record<string, unknown> | ((rows: UIMessage[]) => UIMessage[])>
    end: Record<string, unknown> | Error
    host?: boolean
    delegated?: boolean
    abort?: boolean
    toolsUnavailable?: boolean
  }) {
    ensureExternalAgentReady.mockResolvedValue({ ok: true })
    getExternalAgentManagerMock.mockReturnValue({
      getAgent: () => ({ config: { id: "codex", protocol: "codex-app-server" } }),
      resolveConversationSessionId: () => undefined,
      canResumeSession: jest.fn(async () => false),
      getAgentCapabilityProfile: () => ({
        effective: { "session.resume": { level: "native" }, mcp: { level: "unsupported" } },
      }),
    })
    getRemoteHostConfigMock.mockResolvedValue(null)
    const execute = async (
      _prompt: unknown,
      options: {
        onEvent?: (event: unknown) => void
        onDispatching?: (origin: { kind: "local" }) => void
        onStarted?: () => void
        onToolsUnavailable?: () => void
      }
    ) => {
      options.onDispatching?.({ kind: "local" })
      options.onStarted?.()
      if (input.toolsUnavailable) options.onToolsUnavailable?.()
      for (const event of input.events ?? []) {
        if (typeof event === "function") messages = event(messages)
        else options.onEvent?.({ sessionId: "native", timestamp: new Date(), ...event })
      }
      if (input.abort) ctx.externalGatewayAbortRef.current.get("chat")?.abort()
      if (input.end instanceof Error) throw input.end
      return input.end
    }
    executeOnExternalAgentMock.mockReset().mockImplementation(execute)
    executeOnRemoteHostAgentMock.mockReset().mockImplementation(execute)
    const continuation = jest.fn(async () => undefined)
    const settleDurableTurn = jest.fn(async () => undefined)
    let messages: UIMessage[] = [earlier, userRow]
    const checkpoints: UIMessage[][] = []
    const diagnostics: Array<{ code?: string }> = []
    const statuses: unknown[] = []
    const { ctx } = lane({
      ownedContinuationRef: { current: continuation },
      settleDurableTurn,
      callOptions: { planStep } as never,
      registry: new SessionCoalescingRegistry({
        onCommit: (_id, next) => void (messages = next),
        onPersist: (_id, next) => void checkpoints.push(next),
        persistDelayMs: 0,
      }),
      store: {
        getState: () => ({
          replaceSessionMessages: (_id: string, next: UIMessage[]) => void (messages = next),
          setSessionError: jest.fn(),
          setSessionStatus: (_id: string, _status: string, options: unknown) =>
            void statuses.push(options),
          setSessionDiagnostic: (_id: string, value: { code?: string }) =>
            void diagnostics.push(value),
          clearApproval: jest.fn(),
          sessions: { chat: { messages } },
        }),
      } as unknown as typeof useChatStore,
      ...(input.host
        ? {
            routedExternalAgentId: "eac_1",
            turnRuntimeRef: {
              kind: "host",
              configId: "eac_1",
              revision: "r",
              lifecycleGeneration: 1,
              name: "Host agent",
            } as never,
          }
        : {}),
      ...(input.delegated
        ? {
            delegation: {
              shouldDelegate: true,
              targetAgentId: "codex",
              matchedRuleId: "rule",
              matchedRuleName: "auto",
              filteredPrompt: "hello",
            } as never,
          }
        : {}),
    })
    await expect(runExternalAgentTurn(ctx)).resolves.toBe(true)
    return {
      continuation,
      messages,
      checkpoints,
      durable: settleDurableTurn.mock.calls[0],
      user: messages.find((message) => message.id === userRow.id),
      reply: messages.find((message) => message.role === "assistant" && message.id !== earlier.id),
      diagnostics,
      statuses,
    }
  }

  let previousPolicy: "fallback" | "strict"
  beforeEach(async () => {
    const { useExternalAgentStore } = await import("@/stores/agent/external-agent-store")
    previousPolicy = useExternalAgentStore.getState().chatFailurePolicy
    useExternalAgentStore.setState({ chatFailurePolicy: "fallback" })
    driveInSessionPlanAfterTurn.mockClear()
    haltInSessionPlanOnTurnFailure.mockClear()
    recordExternalAgentUsage.mockClear()
  })
  afterEach(async () => {
    const { useExternalAgentStore } = await import("@/stores/agent/external-agent-store")
    useExternalAgentStore.setState({ chatFailurePolicy: previousPolicy })
  })

  it.each([
    ["completes", { ...failed(), success: true, finalResponse: "half", error: undefined }],
    ["breaks off", new Error("connection lost")],
  ])("keeps what the person sent while it ran when it %s", async (_how, end) => {
    const followUp: UIMessage = {
      id: "user-2",
      role: "user",
      parts: [{ type: "text", text: "and then" }],
      metadata: { steer: { entryId: "entry", state: "queued" } },
    }
    const { messages, checkpoints, reply } = await run({
      events: [text, (rows) => [...rows, followUp], text],
      end,
    })
    expect(messages.map((message) => message.id)).toEqual([
      earlier.id,
      userRow.id,
      reply!.id,
      followUp.id,
    ])
    // A checkpoint writes its last row, which has to be the reply.
    expect(checkpoints.at(-1)!.map((message) => message.id)).toEqual([
      earlier.id,
      userRow.id,
      followUp.id,
      reply!.id,
    ])
  })

  it("goes to the built-in agent only when the delegated one never took it", async () => {
    const { continuation } = await run({
      delegated: true,
      events: [{ type: "error", error: "not signed in" }],
      end: failed({ error: "not signed in" }),
    })
    expect(continuation).toHaveBeenCalledTimes(1)
  })

  it.each<[string, Parameters<typeof run>[0]]>([
    ["ran a tool", { events: toolDone, end: failed() }],
    ["said something", { events: [text], end: new Error("connection lost") }],
    ["reported tokens only", { end: failed({ tokenUsage: usage }) }],
    ["cannot say whether it did", { end: failed({ errorCode: "turn_delivery_uncertain" }) }],
    ["never reported an ending", { end: failed({ errorCode: "turn_incomplete" }) }],
    [
      "ran out of time",
      { end: Object.assign(new Error("timed out"), { deliveryUncertain: true }) },
    ],
  ])("never goes there when the agent %s", async (_why, input) => {
    const { continuation, durable } = await run({ delegated: true, ...input })
    expect(continuation).not.toHaveBeenCalled()
    expect(durable).toEqual(["failed", "external_turn_failed"])
  })

  it.each(["result", "throw"] as const)("keeps what it did and what it cost (%s)", async (form) => {
    const streamed = { type: "message_end", tokenUsage: usage }
    const { reply, user, diagnostics, statuses } = await run({
      events: [
        ...toolDone,
        text,
        { type: "tool_use_start", toolUseId: "open", toolName: "Bash" },
        streamed,
      ],
      end: form === "result" ? failed({ tokenUsage: usage }) : new Error("connection lost"),
    })
    const parts = JSON.stringify(reply?.parts)
    expect(parts).toContain("half")
    expect(parts).toContain("written")
    expect(parts).not.toContain("input-available")
    expect(reply?.metadata).toMatchObject({ run: { finishReason: "error_incomplete_stream" } })
    // The turn did run, so its message is not marked as one that did not.
    expect(user?.metadata).toBeUndefined()
    expect(recordExternalAgentUsage).toHaveBeenCalledTimes(1)
    expect(recordExternalAgentUsage).toHaveBeenCalledWith(
      expect.objectContaining({ usage: expect.objectContaining({ totalTokens: 99 }) })
    )
    expect(diagnostics).toHaveLength(1)
    expect(statuses).toEqual([{ turnOutcome: "failed" }])
    expect(haltInSessionPlanOnTurnFailure).toHaveBeenCalledTimes(1)
    expect(driveInSessionPlanAfterTurn).not.toHaveBeenCalled()
  })

  it("marks the message as not run when there is nothing to keep", async () => {
    const { reply, user } = await run({ end: failed() })
    expect(reply).toBeUndefined()
    expect(user?.metadata).toMatchObject({ turnAdmission: { state: "failed" } })
  })

  it.each([
    ["with text", [text]],
    ["with nothing", []],
  ])(
    "a Host reply with missing frames (%s) halts the plan and reports no completion",
    async (_name, events) => {
      const { SystemEvents, emitSystemBusEvent } =
        await import("@/lib/plugin/messaging/message-bus")
      jest.mocked(emitSystemBusEvent).mockClear()
      const { diagnostics, durable, statuses } = await run({
        host: true,
        events,
        end: failed({ failureReason: "incomplete", runId: "rer" }),
      })
      expect(diagnostics).toEqual([expect.objectContaining({ code: "externalReplyIncomplete" })])
      expect(durable).toEqual(["failed", "incomplete_reply"])
      expect(statuses).toEqual([{ turnOutcome: "failed" }])
      expect(emitSystemBusEvent).not.toHaveBeenCalledWith(
        SystemEvents.AGENT_COMPLETED,
        expect.anything()
      )
      expect(driveInSessionPlanAfterTurn).not.toHaveBeenCalled()
      expect(haltInSessionPlanOnTurnFailure).toHaveBeenCalledWith(
        expect.objectContaining({ step: planStep, cause: "turn_failed" })
      )
    }
  )

  it("says so when the Host runs the turn without Cognia's tools", async () => {
    const notices: CogniaDiagnostic[] = []
    const unsubscribe = subscribeDiagnostic(({ diagnostic }) => notices.push(diagnostic))
    const ending = {
      host: true,
      events: [text],
      end: failed({ success: true, error: undefined }),
    }
    try {
      await run(ending)
      expect(notices).toEqual([])
      const { statuses, diagnostics } = await run({ ...ending, toolsUnavailable: true })
      expect(notices).toEqual([
        expect.objectContaining({
          code: "externalToolsUnavailable",
          meta: expect.objectContaining({ sessionId: "chat" }),
        }),
      ])
      expect(diagnostics).toEqual([])
      expect(statuses).toEqual([{ turnOutcome: "completed" }])
    } finally {
      unsubscribe()
    }
  })

  it("moves the plan on once when it completes", async () => {
    await run({ host: true, events: [text], end: failed({ success: true, error: undefined }) })
    expect(driveInSessionPlanAfterTurn).toHaveBeenCalledTimes(1)
    expect(haltInSessionPlanOnTurnFailure).not.toHaveBeenCalled()
  })

  it.each([
    ["the Host answers it", failed({ failureReason: "owner_aborted", runId: "rer" })],
    ["the send throws", new Error("aborted")],
  ])("Stop ends the same way when %s", async (_form, end) => {
    const { durable, user } = await run({ host: true, abort: true, end })
    expect(durable).toEqual(["cancelled", undefined])
    expect(user?.metadata).toMatchObject({ turnAdmission: { state: "outcome_unknown" } })
    expect(haltInSessionPlanOnTurnFailure).toHaveBeenCalledTimes(1)
    expect(driveInSessionPlanAfterTurn).not.toHaveBeenCalled()
  })

  it.each([
    ["the Host lane says so", failed({ failureReason: "control_lost", runId: "rer" })],
    ["the send throws", new Error("socket closed")],
  ])("lost control halts the plan and keeps the outcome open when %s", async (_form, end) => {
    const { durable, user, continuation } = await run({ host: true, delegated: true, end })
    expect(durable).toEqual(["failed", "control_lost"])
    expect(user?.metadata).toMatchObject({ turnAdmission: { state: "outcome_unknown" } })
    expect(haltInSessionPlanOnTurnFailure).toHaveBeenCalledWith(
      expect.objectContaining({ cause: "turn_failed" })
    )
    expect(continuation).not.toHaveBeenCalled()
  })
})
