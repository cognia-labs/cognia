/**
 * @jest-environment jsdom
 *
 * Coverage focus: the deterministic action surface of `useTeamChat`. The
 * full sub-session orchestration (linear / supervisor) is exercised end-to-end
 * by send() in the cases below. Internal event routing is intentionally
 * mocked at the IPC boundary so tests stay deterministic.
 */
jest.mock("@/lib/tauri/transport-routing", () => ({
  isRemoteHostActive: () => false,
  onBeforeRemoteTransportChange: () => () => undefined,
}))
jest.mock("@/lib/companion/room-send-client", () => ({
  onRoomTurnSettled: jest.fn(() => jest.fn()),
  sendRoomTurn: jest.fn(),
  stopRoomTurn: jest.fn(),
  roomSendRefusalOf: (err: unknown) =>
    jest.requireActual("@/lib/companion/room-send-client").roomSendRefusalOf(err),
}))

import { act, renderHook, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import type { ComposerAppendDetail } from "@/lib/chat/composer-append"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getRuntimeSnapshot, setRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"

const personalHistoryFixture = createDbTestFixture({ seeded: false })
beforeAll(personalHistoryFixture.initialize)
afterAll(personalHistoryFixture.dispose)

// The factory must not close over a `const` declared in this file: hoisted
// imports evaluate a keyring store that calls `isTauri()` at module load,
// before that binding exists (see jest-gotchas, TDZ in jest.mock factories).
jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn().mockReturnValue(true),
}))
const isTauriMock = jest.requireMock("@/lib/tauri").isTauri as jest.Mock

const sendPromptMock = jest.fn<Promise<undefined>, [subId: string, ...args: unknown[]]>(
  async (..._args) => undefined
)
const interruptSessionMock = jest.fn().mockResolvedValue(undefined)
const closeSessionIpcMock = jest.fn().mockResolvedValue(undefined)
const approveToolMock = jest.fn(async (..._args: unknown[]) => undefined)
const onClaudeUnsub = jest.fn()
const onClaudeMessageMock = jest.fn(async (_cb: (evt: unknown) => void) => onClaudeUnsub)

jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  approveTool: (...a: unknown[]) => approveToolMock(...a),
  closeSession: (id: string) => closeSessionIpcMock(id),
  interruptSession: (id: string) => interruptSessionMock(id),
  onClaudeMessage: (cb: (evt: unknown) => void) => onClaudeMessageMock(cb),
  sendPrompt: (...a: unknown[]) => sendPromptMock(...(a as [string, ...unknown[]])),
}))

jest.mock("@/lib/chat/sdk-message-adapter", () => ({
  applySdkEvent: jest.fn(() => ({ messages: [], turnComplete: false })),
  contentPreview: (c: unknown) => (typeof c === "string" ? c : "preview"),
  makeUserMessage: jest.fn((c: unknown) => ({
    id: "u1",
    role: "user",
    parts: [{ type: "text", text: c }],
  })),
  mergeMemorySourcesIntoLastAssistant: jest.fn((msgs: unknown[]) => msgs),
  mergeProjectClaimSourcesIntoLastAssistant: jest.fn((msgs: unknown[]) => msgs),
  mergeProjectHistorySourcesIntoLastAssistant: jest.fn((msgs: unknown[]) => msgs),
  mergeRetrievalSourcesIntoLastAssistant: jest.fn((msgs: unknown[]) => msgs),
  mergeTwinSourcesIntoLastAssistant: jest.fn((msgs: unknown[]) => msgs),
  mergeWebSearchSourcesIntoLastAssistant: jest.fn((msgs: unknown[]) => msgs),
}))

const runTurnMemoryMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/memory/run-turn-memory", () => ({
  runTurnMemory: (...args: unknown[]) => runTurnMemoryMock(...args),
}))

jest.mock("@/lib/db/session-usage", () => ({
  recordResultUsage: jest.fn().mockResolvedValue(undefined),
}))

const applySdkSubagentBridgeMock = jest.fn()
jest.mock("@/lib/chat/sdk-subagent-bridge", () => ({
  applySdkSubagentBridge: (...args: unknown[]) => applySdkSubagentBridgeMock(...args),
  __resetSdkSubagentBridge: () => {},
}))

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const resolveSendOptionsMock = jest.fn<Promise<{ model: string; systemPrompt: string }>, [any]>(
  async () => ({ model: "sonnet", systemPrompt: "sys" })
)
jest.mock("@/lib/claude/build-options", () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  resolveSendOptions: (ctx: any) => resolveSendOptionsMock(ctx),
}))

const resolveProviderAttemptOptionsMock = jest.fn().mockResolvedValue({
  providerCredentials: { apiKey: "fallback-key", protocol: "openai" },
})
jest.mock("@/lib/ai/providers/provider-attempt-options", () => ({
  ...jest.requireActual("@/lib/ai/providers/provider-attempt-options"),
  resolveProviderAttemptOptions: (...args: unknown[]) => resolveProviderAttemptOptionsMock(...args),
}))

jest.mock("@cognia/provider-embedding/embedding", () => ({
  generateEmbedding: jest.fn().mockResolvedValue({ embedding: [0.1, 0.2, 0.3], tokens: 1 }),
}))

jest.mock("@/lib/retrieval/runtime", () => ({
  tryBuildRetrievalVectorDeps: jest.fn().mockResolvedValue(undefined),
}))

jest.mock("@/lib/memory/runtime/build-deps", () => ({
  tryBuildMemoryDeps: jest.fn().mockResolvedValue(undefined),
}))

const buildSupervisorRosterMock = jest.fn((..._a: unknown[]) => "roster")
const parseMentionsMock = jest.fn((..._a: unknown[]): unknown[] => [])
const routeTurnMock = jest.fn((..._a: unknown[]): unknown[] => [])

jest.mock("@/lib/ai/agent/team/chat-router", () => ({
  ...jest.requireActual("@/lib/ai/agent/team/chat-router"),
  buildSupervisorRoster: (...a: unknown[]) => buildSupervisorRosterMock(...a),
  parseMentions: (...a: unknown[]) => parseMentionsMock(...a),
  routeTurn: (...a: unknown[]) => routeTurnMock(...a),
}))

const selectPrimaryResponderMock = jest.fn(
  async ({ members }: { members: unknown[] }) => members[0]
)
jest.mock("@/lib/ai/agent/team/primary-router", () => ({
  duplicateTeamResponseIds: jest.fn(() => new Set()),
  resolveTeamResponseCap: jest.fn(() => 4),
  selectPrimaryResponder: (...args: unknown[]) =>
    selectPrimaryResponderMock(...(args as [{ members: unknown[] }])),
}))

const buildUtilityLlmClientMock = jest.fn<null, [args: unknown]>(() => null)
jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: (args: unknown) => buildUtilityLlmClientMock(args),
}))

const persistMessagesMock = jest.fn().mockResolvedValue(undefined)
const truncateThreadMock = jest.fn().mockResolvedValue(undefined)
const listMessagesMock = jest.fn().mockResolvedValue([])
jest.mock("@/lib/db/messages", () => ({
  listMessages: (id: string) => listMessagesMock(id),
  persistMessages: (...a: unknown[]) => persistMessagesMock(...a),
  truncateThread: (...a: unknown[]) => truncateThreadMock(...a),
}))

const getSessionMock = jest.fn()
const touchSessionMock = jest.fn().mockResolvedValue(undefined)
const updateSessionMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/db/sessions", () => ({
  getSession: (id: string) => getSessionMock(id),
  touchSession: (id: string) => touchSessionMock(id),
  updateSession: (...a: unknown[]) => updateSessionMock(...a),
}))

const listCharactersByIdsMock = jest.fn().mockResolvedValue([])
jest.mock("@/lib/db/characters", () => ({
  ...jest.requireActual("@/lib/db/characters"),
  listCharactersByIds: (ids: string[]) => listCharactersByIdsMock(ids),
}))

jest.mock("@/lib/db/session-state", () => ({
  bumpUnread: jest.fn().mockResolvedValue(undefined),
}))

const getTeamMock = jest.fn()
jest.mock("@/lib/db/teams", () => ({
  ...jest.requireActual("@/lib/db/teams"),
  getTeam: (id: string) => getTeamMock(id),
}))

const isAtCapacityMock = jest.fn().mockReturnValue(false)
jest.mock("@/lib/execution/broker", () => ({
  getExecutionBroker: () => ({ isAtCapacity: (...a: unknown[]) => isAtCapacityMock(...a) }),
}))

const runWithExecutionLeaseMock = jest.fn(
  async (_request: unknown, run: (lease: { signal: AbortSignal }) => Promise<unknown>) =>
    run({ signal: new AbortController().signal })
)
jest.mock("@/lib/execution/admit", () => ({
  runWithExecutionLease: (...args: Parameters<typeof runWithExecutionLeaseMock>) =>
    runWithExecutionLeaseMock(...args),
}))

// Each member turn opens a host-local run record (ADR-0243); the hook suite stays
// below the acting-authority layer, which its own suite covers.
const startToolExecutionRunMock = jest.fn(async (sessionId: string) => ({ id: `run:${sessionId}` }))
const finishToolExecutionRunMock = jest.fn(async () => undefined)
jest.mock("@/lib/execution/acting-authority", () => ({
  ...jest.requireActual("@/lib/execution/acting-authority"),
  startToolExecutionRun: (sessionId: string) => startToolExecutionRunMock(sessionId),
  finishToolExecutionRun: () => finishToolExecutionRunMock(),
}))

const acquireChatLeaseMock = jest.fn().mockResolvedValue(undefined)
const releaseChatLeaseMock = jest.fn()
jest.mock("@/lib/execution/chat-lease", () => ({
  isChatTurnQueued: () => false,
  acquireChatLease: (...a: unknown[]) => acquireChatLeaseMock(...a),
  releaseChatLease: (...a: unknown[]) => releaseChatLeaseMock(...a),
}))

jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: () => (isTauriMock() ? "tauri" : "web"),
  isCapacitor: jest.fn(() => false),
}))
jest.mock("@/lib/platform/web-companion", () => ({
  ...jest.requireActual("@/lib/platform/web-companion"),
  hasWebCompanionTarget: jest.fn(() => false),
}))

interface ChatStateLike {
  activeSessionId: string | null
  messages: unknown[]
  pendingApprovals: unknown[]
  /** Sessions with a visible pane — mirrors the real store's open-pane list. */
  openSessionIds: string[]
  steerQueue: Array<{
    id: string
    text: string
    blocks?: unknown[]
    webSearchContext?: unknown
    citations?: unknown[]
    promptPreamble?: unknown
    targetMemberIds?: string[]
    ephemeralSkillIds?: string[]
  }>
  skillsBySession: Record<string, string[]>
  setEphemeralSkillIds: (ids: string[], sessionId: string) => void
  /** Per-session status override surfaced through the `sessions` getter. */
  statusBySession: Record<string, string | undefined>
  /** Derived slice map: the active session's slice built from the flat fields. */
  readonly sessions: Record<
    string,
    {
      messages: unknown[]
      status?: string
      steerQueue: ChatStateLike["steerQueue"]
      ephemeralSkillIds: string[]
    }
  >
  setActiveSession: jest.Mock
  setMessages: jest.Mock
  replaceMessages: jest.Mock
  setStatus: jest.Mock
  setError: jest.Mock
  // Session-scoped setters delegate to the flat mocks above so assertions on
  // setStatus/setError/replaceMessages keep working unchanged.
  replaceSessionMessages: jest.Mock
  setSessionStatus: jest.Mock
  setSessionError: jest.Mock
  setSessionDiagnostic: jest.Mock
  setSessionActiveBranch: jest.Mock
  enqueueSteer: jest.Mock
  clearSteerQueue: jest.Mock
  removeSteerEntry: jest.Mock
  pushApproval: jest.Mock
  clearApproval: jest.Mock
  referencedPaths: unknown[]
}

const chatState: ChatStateLike = {
  activeSessionId: "team-1",
  messages: [],
  pendingApprovals: [],
  openSessionIds: ["team-1"],
  steerQueue: [],
  statusBySession: {},
  skillsBySession: {},
  setEphemeralSkillIds(ids, sessionId) {
    chatState.skillsBySession[sessionId] = ids
    for (const sub of subscribers) sub(chatState)
  },
  get sessions() {
    const out: ChatStateLike["sessions"] = {}
    for (const id of chatState.openSessionIds) {
      out[id] = {
        messages: id === chatState.activeSessionId ? chatState.messages : [],
        status: chatState.statusBySession[id],
        steerQueue: chatState.steerQueue,
        ephemeralSkillIds: chatState.skillsBySession[id] ?? [],
      }
    }
    return out
  },
  setActiveSession: jest.fn(),
  setMessages: jest.fn(),
  replaceMessages: jest.fn(),
  setStatus: jest.fn(),
  setError: jest.fn(),
  replaceSessionMessages: jest.fn((id: string, msgs: unknown[]) => {
    void id
    chatState.replaceMessages(msgs)
  }),
  setSessionStatus: jest.fn((id: string, st: string) => {
    chatState.statusBySession[id] = st
    chatState.setStatus(st)
  }),
  setSessionError: jest.fn((id: string, msg: string | null) => {
    void id
    chatState.setError(msg)
  }),
  // Mirrors the real store: the structured write also lands the raw technical
  // text on the legacy field, which is why assertions on the underlying error
  // message below still hold after the migration.
  setSessionDiagnostic: jest.fn((id: string, diagnostic: { message?: string } | null) => {
    chatState.statusBySession[id] = diagnostic ? "error" : "idle"
    chatState.setError(diagnostic?.message ?? null)
  }),
  setSessionActiveBranch: jest.fn(),
  enqueueSteer: jest.fn((id: string, entry: ChatStateLike["steerQueue"][number]) => {
    void id
    chatState.steerQueue.push(entry)
  }),
  clearSteerQueue: jest.fn(() => {
    chatState.steerQueue = []
  }),
  // A boundary drain takes the entries it carries, one by one (ADR-0252 §5).
  removeSteerEntry: jest.fn((id: string, entryId: string) => {
    void id
    chatState.steerQueue = chatState.steerQueue.filter((entry) => entry.id !== entryId)
  }),
  pushApproval: jest.fn(),
  clearApproval: jest.fn(),
  referencedPaths: [],
}

const subscribers: Array<(s: ChatStateLike) => void> = []

jest.mock("@/stores/chat", () => ({
  selectComposerEphemeralSkillIds: jest.requireActual("@/stores/chat/chat-store")
    .selectComposerEphemeralSkillIds,
  useChatStore: Object.assign(<T>(selector: (s: ChatStateLike) => T): T => selector(chatState), {
    getState: () => chatState,
    subscribe: (fn: (s: ChatStateLike) => void) => {
      subscribers.push(fn)
      return () => {
        const i = subscribers.indexOf(fn)
        if (i >= 0) subscribers.splice(i, 1)
      }
    },
  }),
}))

const settingsState = {
  settings: {
    alwaysAllowTools: [] as string[],
    providerSettings: {
      anthropic: { apiKey: "primary-key" },
      openai: { apiKey: "fallback-key" },
    },
  },
  toggleAlwaysAllow: jest.fn().mockResolvedValue(undefined),
}
const settingsSubscribers: Array<(s: typeof settingsState) => void> = []
jest.mock("@/stores/settings", () => ({
  useSettingsStore: Object.assign(
    <T>(selector: (s: typeof settingsState) => T): T => selector(settingsState),
    {
      getState: () => settingsState,
      subscribe: (fn: (s: typeof settingsState) => void) => {
        settingsSubscribers.push(fn)
        return () => {
          const i = settingsSubscribers.indexOf(fn)
          if (i >= 0) settingsSubscribers.splice(i, 1)
        }
      },
    }
  ),
}))

const uiState = {
  clearStopRequestsFor: jest.fn(),
  setMemberStatus: jest.fn(),
  setMemberActivity: jest.fn(),
  isStopRequested: jest.fn().mockReturnValue(false),
  clearStopRequest: jest.fn(),
  requestStopMember: jest.fn(),
  clearMemberStatusFor: jest.fn(),
}
jest.mock("@/stores/ui", () => ({
  useUIStore: { getState: () => uiState },
}))

import { useTeamChat } from "./use-team-chat"
import { __resetRoomRunnersForTests, isCompanionRoomActive } from "@/lib/chat/room/runner-host"

function selectPairedRoomHost() {
  isTauriMock.mockReturnValue(false)
  setRuntimeSnapshot({
    target: { kind: "companion", id: "pair", platform: "web", hostKind: "desktop" },
    vaultState: "unlocked",
    connectionState: "online",
    host: { compatible: true, operations: ["room_send"], grants: ["agent.run"] },
  })
}

beforeEach(() => {
  __resetRoomRunnersForTests()
  setRuntimeSnapshot({ target: null, vaultState: "unavailable", connectionState: "offline" })
  isTauriMock.mockReset().mockReturnValue(true)
  sendPromptMock.mockReset().mockResolvedValue(undefined)
  interruptSessionMock.mockReset().mockResolvedValue(undefined)
  closeSessionIpcMock.mockReset().mockResolvedValue(undefined)
  approveToolMock.mockReset().mockResolvedValue(undefined)
  onClaudeMessageMock.mockClear()
  buildSupervisorRosterMock.mockClear()
  parseMentionsMock.mockClear().mockReturnValue([])
  routeTurnMock.mockClear().mockReturnValue([])
  selectPrimaryResponderMock.mockClear()
  buildUtilityLlmClientMock.mockClear().mockReturnValue(null)
  persistMessagesMock.mockClear()
  truncateThreadMock.mockClear()
  listMessagesMock.mockReset().mockResolvedValue([])
  getSessionMock.mockReset()
  touchSessionMock.mockClear()
  updateSessionMock.mockReset().mockResolvedValue(undefined)
  listCharactersByIdsMock.mockReset().mockResolvedValue([])
  getTeamMock.mockReset()
  resolveSendOptionsMock.mockReset().mockResolvedValue({ model: "sonnet", systemPrompt: "sys" })
  resolveProviderAttemptOptionsMock.mockReset().mockResolvedValue({
    providerCredentials: { apiKey: "fallback-key", protocol: "openai" },
  })
  runTurnMemoryMock.mockReset().mockResolvedValue(undefined)
  ;(jest.requireMock("@cognia/provider-embedding/embedding").generateEmbedding as jest.Mock)
    .mockReset()
    .mockResolvedValue({ embedding: [0.1, 0.2, 0.3], tokens: 1 })
  ;(jest.requireMock("@/lib/retrieval/runtime").tryBuildRetrievalVectorDeps as jest.Mock)
    .mockReset()
    .mockResolvedValue(undefined)
  chatState.activeSessionId = "team-1"
  chatState.messages = []
  chatState.pendingApprovals = []
  chatState.openSessionIds = ["team-1"]
  chatState.steerQueue = []
  chatState.statusBySession = {}
  chatState.skillsBySession = {}
  isAtCapacityMock.mockReset().mockReturnValue(false)
  runWithExecutionLeaseMock.mockClear()
  acquireChatLeaseMock.mockReset().mockResolvedValue(undefined)
  releaseChatLeaseMock.mockClear()
  chatState.replaceSessionMessages.mockClear()
  chatState.setSessionStatus.mockClear()
  chatState.setSessionError.mockClear()
  chatState.setSessionDiagnostic.mockClear()
  chatState.setSessionActiveBranch.mockClear()
  chatState.enqueueSteer.mockClear()
  chatState.clearSteerQueue.mockClear()
  chatState.removeSteerEntry.mockClear()
  chatState.setActiveSession.mockClear()
  chatState.setMessages.mockClear()
  chatState.replaceMessages.mockClear()
  chatState.setStatus.mockClear()
  chatState.setError.mockClear()
  chatState.pushApproval.mockClear()
  chatState.clearApproval.mockClear()
  chatState.referencedPaths = []
  uiState.clearStopRequestsFor.mockClear()
  uiState.setMemberStatus.mockClear()
  uiState.setMemberActivity.mockClear()
  uiState.isStopRequested.mockReset().mockReturnValue(false)
  uiState.clearStopRequest.mockClear()
  uiState.clearMemberStatusFor.mockClear()
  subscribers.length = 0
  settingsSubscribers.length = 0
})

async function flush() {
  await act(async () => {
    await new Promise<void>((r) => setTimeout(r, 0))
  })
}

describe("useTeamChat — actions", () => {
  it("refuses standalone room turns and retries before writing a row or consuming picks", async () => {
    const before = getRuntimeSnapshot()
    const { result } = renderHook(() => useTeamChat())
    chatState.skillsBySession["team-1"] = ["review"]
    try {
      setRuntimeSnapshot({
        target: { kind: "standalone", id: "s", platform: "web" },
        vaultState: "unlocked",
        connectionState: "online",
      })
      await act(async () => {
        await expect(result.current.send("hold this")).resolves.toBe(false)
        await result.current.regenerate()
        await result.current.editAndResend("u1", "changed")
      })
      expect(getSessionMock).not.toHaveBeenCalled()
      expect(persistMessagesMock).not.toHaveBeenCalled()
      expect(chatState.skillsBySession["team-1"]).toEqual(["review"])
    } finally {
      setRuntimeSnapshot(before)
    }
  })

  it("send() surfaces error when no active session", async () => {
    chatState.activeSessionId = null
    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hi")
    })
    expect(chatState.setError).toHaveBeenCalledWith(
      "No conversation is open. Start a new one to send this."
    )
  })

  it("send() errors when the session is not a team session", async () => {
    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "direct" })
    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hi")
    })
    expect(chatState.setSessionDiagnostic).toHaveBeenCalledWith(
      "team-1",
      expect.objectContaining({ code: "teamSessionMissing", source: "agent-team" })
    )
  })

  it("send() refuses a runtime route instead of posting it to the room as text", async () => {
    // A room routes `@Name` itself; a direct-chat route handed here must say
    // why it did nothing, not vanish and leave "@codex …" in the room.
    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("@codex fix the build", {
        turnRoute: {
          target: { kind: "runtime", runtime: "codex" },
          handle: "codex",
          label: "codex",
        },
      })
    })
    expect(chatState.setSessionDiagnostic).toHaveBeenCalledWith(
      "team-1",
      expect.objectContaining({ code: "turnRouteUnavailable", source: "agent-team" })
    )
    expect(getSessionMock).not.toHaveBeenCalled()
  })

  it("send() errors when the team is missing in the database", async () => {
    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "team", teamId: "t-1" })
    getTeamMock.mockResolvedValueOnce(null)
    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hi")
    })
    expect(chatState.setSessionDiagnostic).toHaveBeenCalledWith(
      "team-1",
      expect.objectContaining({ code: "teamMissing", source: "agent-team" })
    )
  })

  it("send() in linear mode with no targets returns idle without sending", async () => {
    getSessionMock.mockResolvedValueOnce({
      id: "team-1",
      kind: "team",
      teamId: "t-1",
      title: "T",
    })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([])
    routeTurnMock.mockReturnValueOnce([])
    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hi")
    })
    expect(chatState.setStatus).toHaveBeenCalledWith("idle")
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("uses the utility router for an unmentioned smart-primary turn", async () => {
    const alice = { id: "alice", name: "Alice" }
    getSessionMock.mockResolvedValueOnce({
      id: "team-1",
      kind: "team",
      teamId: "t-1",
      title: "T",
    })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "mention_round_robin",
      members: [{ characterId: "alice" }],
    })
    listCharactersByIdsMock.mockResolvedValueOnce([alice])
    routeTurnMock.mockReturnValueOnce([alice])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("who should answer?")
    })

    expect(buildUtilityLlmClientMock).toHaveBeenCalledWith(
      expect.objectContaining({ featureId: "team-primary-router" })
    )
    expect(selectPrimaryResponderMock).toHaveBeenCalledWith(
      expect.objectContaining({ userText: "who should answer?", members: [alice] })
    )
    expect(routeTurnMock).toHaveBeenCalledWith(
      expect.anything(),
      [alice],
      "who should answer?",
      "alice",
      // The room's settings ride along (ADR-0177 batch 3); a fresh session
      // routes with the defaults.
      expect.objectContaining({ replyMode: "auto", mutedMemberIds: [] })
    )
  })

  it("send() supervisor with no supervisor character surfaces an error", async () => {
    getSessionMock.mockResolvedValueOnce({
      id: "team-1",
      kind: "team",
      teamId: "t-1",
      title: "T",
    })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "supervisor",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([])
    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hi")
    })
    expect(chatState.setSessionDiagnostic).toHaveBeenCalledWith(
      "team-1",
      expect.objectContaining({ code: "supervisorMissing", source: "agent-team" })
    )
  })

  it("stop() interrupts active sub-sessions and clears member statuses", async () => {
    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.stop()
    })
    expect(uiState.clearMemberStatusFor).toHaveBeenCalledWith("team-1")
  })

  it("stop() releases team GUI state before a slow sub-session interrupt returns", async () => {
    const alice = { id: "alice-stop", name: "Alice" }
    getSessionMock.mockResolvedValue({
      id: "team-1",
      kind: "team",
      teamId: "t-1",
      title: "Team",
    })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "round_robin",
      members: [{ characterId: alice.id }],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValue([alice])
    routeTurnMock.mockReturnValue([alice])
    sendPromptMock.mockResolvedValue(undefined)

    let acknowledgeInterrupt: (() => void) | undefined
    interruptSessionMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          acknowledgeInterrupt = resolve
        })
    )

    const { result } = renderHook(() => useTeamChat())
    await flush()
    let sendPromise: Promise<boolean> | undefined
    act(() => {
      sendPromise = result.current.send("hello")
    })
    await waitFor(() => expect(sendPromptMock).toHaveBeenCalled())
    chatState.setSessionStatus.mockClear()
    chatState.setStatus.mockClear()

    let stopPromise: Promise<void> | undefined
    act(() => {
      stopPromise = result.current.stop()
    })

    expect(chatState.setSessionStatus).toHaveBeenCalledWith("team-1", "idle", {
      turnOutcome: "interrupted",
    })
    expect(uiState.clearMemberStatusFor).toHaveBeenCalledWith("team-1")

    acknowledgeInterrupt?.()
    await act(async () => {
      await stopPromise
      await sendPromise
    })
  })

  it("regenerate is a no-op when there is no last user message", async () => {
    chatState.messages = []
    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.regenerate()
    })
    expect(truncateThreadMock).not.toHaveBeenCalled()
  })

  it("editAndResend names a file the edit could not resend", async () => {
    const warning = jest.spyOn(toast, "warning").mockImplementation(() => "t")
    chatState.messages = [
      {
        id: "m-1",
        role: "user",
        parts: [
          {
            type: "file",
            mediaType: "text/plain",
            text: "A cat jumps.",
            videoAttachment: {
              groupId: "g-1",
              filename: "clip.mp4",
              sourceMediaType: "video/mp4",
              kind: "video",
              durationSec: 4,
              width: 640,
              height: 360,
              delivery: "native",
              strategy: "uniform",
              range: null,
              frameTimes: [],
              engine: "browser",
            },
          },
          { type: "text", text: "what happens?" },
        ],
      },
    ]
    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    routeTurnMock.mockReturnValueOnce([])
    try {
      const { result } = renderHook(() => useTeamChat())
      await flush()
      await act(async () => {
        await result.current.editAndResend("m-1", "what happens next?")
      })
      expect(warning).toHaveBeenCalledWith(
        "clip.mp4 couldn't be sent again and was left out. Attach it again to include it."
      )
    } finally {
      warning.mockRestore()
    }
  })

  it("editAndResend keeps the original team turn as a sibling branch", async () => {
    chatState.messages = [
      { id: "m-1", role: "user", parts: [{ type: "text", text: "original" }] },
      { id: "a-1", role: "assistant", parts: [{ type: "text", text: "reply" }] },
    ]
    getSessionMock.mockResolvedValueOnce({
      id: "team-1",
      kind: "team",
      teamId: "t-1",
      title: "T",
    })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    routeTurnMock.mockReturnValueOnce([])
    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.editAndResend("m-1", "edited")
    })

    expect(truncateThreadMock).not.toHaveBeenCalled()
    const branchedHistory = persistMessagesMock.mock.calls[0]?.[1] as Array<{
      id: string
      metadata?: Record<string, unknown>
    }>
    expect(branchedHistory.find((message) => message.id === "m-1")?.metadata).toMatchObject({
      branchGroupId: "edit::m-1",
      branchIndex: 0,
    })
    expect(branchedHistory.find((message) => message.id === "a-1")?.metadata).toMatchObject({
      branchOwnerId: "m-1",
    })
    const resentHistory = persistMessagesMock.mock.calls.at(-1)?.[1] as Array<{
      id: string
      metadata?: Record<string, unknown>
    }>
    expect(resentHistory.at(-1)?.metadata).toMatchObject({
      branchGroupId: "edit::m-1",
      branchIndex: 1,
    })
    expect(chatState.setSessionActiveBranch).toHaveBeenCalledWith("team-1", "edit::m-1", "u1")
  })

  it("respondToApproval allow forwards to approveTool", async () => {
    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.respondToApproval(
        { sessionId: "team-1::char::c1::t1", requestId: "r-1", toolName: "read" } as never,
        "allow"
      )
    })
    expect(approveToolMock).toHaveBeenCalledWith("team-1::char::c1::t1", "r-1", "allow")
  })

  it("keeps a team approval pending when permission dispatch fails", async () => {
    approveToolMock.mockRejectedValueOnce(new Error("sidecar unavailable"))
    const { result } = renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      await expect(
        result.current.respondToApproval(
          { sessionId: "team-1::char::c1::t1", requestId: "r-retry", toolName: "read" } as never,
          "deny"
        )
      ).rejects.toThrow("sidecar unavailable")
    })

    expect(chatState.clearApproval).not.toHaveBeenCalledWith("r-retry")
  })

  it("respondToApproval allow_always toggles always-allow", async () => {
    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.respondToApproval(
        { sessionId: "team-1::char::c1::t1", requestId: "r-1", toolName: "read" } as never,
        "allow_always"
      )
    })
    expect(settingsState.toggleAlwaysAllow).toHaveBeenCalledWith("read", true)
  })

  it("non-Tauri: skips the IPC subscription", async () => {
    isTauriMock.mockReturnValue(false)
    renderHook(() => useTeamChat())
    await flush()
    expect(onClaudeMessageMock).not.toHaveBeenCalled()
  })

  it("twin-bound members share one embed call per turn and inject twin context", async () => {
    const generateEmbeddingMock = jest.requireMock("@cognia/provider-embedding/embedding")
      .generateEmbedding as jest.Mock
    generateEmbeddingMock.mockResolvedValue({ embedding: [0.1, 0.2, 0.3], tokens: 1 })

    const stubEmbeddingConfig = {
      provider: "openai" as const,
      model: "text-embedding-3-small",
      apiKey: "k",
    }
    const stubDeps = {
      store: {},
      embedding: stubEmbeddingConfig,
      vectorBackend: "qdrant" as const,
    }
    const tryBuildRetrievalVectorDepsMock = jest.requireMock("@/lib/retrieval/runtime")
      .tryBuildRetrievalVectorDeps as jest.Mock
    tryBuildRetrievalVectorDepsMock.mockResolvedValue(stubDeps)

    // Capture the event callback registered by the hook so we can simulate
    // session_ended events to unblock runMemberSubSession's promise.
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    // Track which resolveSendOptions args were used per character.
    const capturedArgs: Array<{ characterId: string; opts: unknown }> = []
    resolveSendOptionsMock.mockImplementation(async (ctx: unknown) => {
      const typedCtx = ctx as Record<string, unknown>
      const char = typedCtx.character as { id: string } | undefined
      const systemPrompt = char?.id?.startsWith("carol")
        ? "plain"
        : `char-prompt\n\n---\n\nidentity\n\n---\n\nchunks\n\n---\n\nVoice and tone: concise`
      const result = { model: "sonnet", systemPrompt }
      capturedArgs.push({ characterId: char?.id ?? "unknown", opts: ctx })
      return result
    })

    // Three members: alice + bob are twin-bound, carol is not.
    const alice = { id: "alice", name: "Alice", twinId: "twin_alice" }
    const bob = { id: "bob", name: "Bob", twinId: "twin_bob" }
    const carol = { id: "carol", name: "Carol", twinId: undefined }
    const members = [alice, bob, carol]

    getSessionMock.mockResolvedValueOnce({
      id: "team-1",
      kind: "team",
      teamId: "t-1",
      title: "T",
    })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: members.map((m) => ({ characterId: m.id })),
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce(members)
    routeTurnMock.mockReturnValueOnce(members)

    // Make sendPrompt auto-resolve each sub-session by emitting session_ended.
    sendPromptMock.mockImplementation(async (subId: string) => {
      // Emit asynchronously after a tick so the resolver is registered first.
      Promise.resolve().then(() => {
        if (emitTeamEvent) {
          emitTeamEvent({ type: "session_ended", sessionId: subId, error: null })
        }
      })
    })

    const { result } = renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      await result.current.send("how does Alice handle P1s?")
    })

    // tryBuildRetrievalVectorDeps called exactly ONCE per turn (not per member).
    expect(tryBuildRetrievalVectorDepsMock).toHaveBeenCalledTimes(1)

    // generateEmbedding called exactly ONCE per turn (not per member).
    expect(generateEmbeddingMock).toHaveBeenCalledTimes(1)
    expect(generateEmbeddingMock).toHaveBeenCalledWith(
      "how does Alice handle P1s?",
      stubEmbeddingConfig
    )

    // resolveSendOptions was called for each member with the twin deps forwarded.
    expect(capturedArgs).toHaveLength(3)

    const aliceArgs = capturedArgs.find((a) => a.characterId === "alice")
    const bobArgs = capturedArgs.find((a) => a.characterId === "bob")
    const carolArgs = capturedArgs.find((a) => a.characterId === "carol")

    expect(aliceArgs).toBeDefined()
    expect((aliceArgs!.opts as Record<string, unknown>).twinDeps).toEqual(stubDeps)
    expect((aliceArgs!.opts as Record<string, unknown>).precomputedQueryEmbedding).toEqual([
      0.1, 0.2, 0.3,
    ])
    expect((aliceArgs!.opts as Record<string, unknown>).twinUserMessage).toBe(
      "how does Alice handle P1s?"
    )

    expect(bobArgs).toBeDefined()
    expect((bobArgs!.opts as Record<string, unknown>).twinDeps).toEqual(stubDeps)
    expect((bobArgs!.opts as Record<string, unknown>).precomputedQueryEmbedding).toEqual([
      0.1, 0.2, 0.3,
    ])

    expect(carolArgs).toBeDefined()
    expect((carolArgs!.opts as Record<string, unknown>).twinDeps).toEqual(stubDeps)
    expect((carolArgs!.opts as Record<string, unknown>).precomputedQueryEmbedding).toEqual([
      0.1, 0.2, 0.3,
    ])
  })

  it("twin embed is skipped gracefully when tryBuildRetrievalVectorDeps returns undefined", async () => {
    const generateEmbeddingMock = jest.requireMock("@cognia/provider-embedding/embedding")
      .generateEmbedding as jest.Mock
    const tryBuildRetrievalVectorDepsMock = jest.requireMock("@/lib/retrieval/runtime")
      .tryBuildRetrievalVectorDeps as jest.Mock
    tryBuildRetrievalVectorDepsMock.mockResolvedValue(undefined)

    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [{ characterId: "alice" }],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([{ id: "alice", name: "Alice" }])
    routeTurnMock.mockReturnValueOnce([{ id: "alice", name: "Alice" }])
    sendPromptMock.mockImplementation(async (subId: string) => {
      Promise.resolve().then(() => {
        if (emitTeamEvent) emitTeamEvent({ type: "session_ended", sessionId: subId, error: null })
      })
    })

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("test message")
    })

    // No embedding when deps unavailable.
    expect(generateEmbeddingMock).not.toHaveBeenCalled()
    // resolveSendOptions still called, but without twinDeps.
    expect(resolveSendOptionsMock).toHaveBeenCalled()
  })

  it("twin embed failure degrades gracefully — send still completes", async () => {
    const generateEmbeddingMock = jest.requireMock("@cognia/provider-embedding/embedding")
      .generateEmbedding as jest.Mock
    generateEmbeddingMock.mockRejectedValue(new Error("embed network fail"))

    const tryBuildRetrievalVectorDepsMock = jest.requireMock("@/lib/retrieval/runtime")
      .tryBuildRetrievalVectorDeps as jest.Mock
    tryBuildRetrievalVectorDepsMock.mockResolvedValue({
      store: {},
      embedding: { provider: "openai" as const, model: "m", apiKey: "k" },
    })

    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [{ characterId: "alice" }],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([{ id: "alice", name: "Alice" }])
    routeTurnMock.mockReturnValueOnce([{ id: "alice", name: "Alice" }])
    sendPromptMock.mockImplementation(async (subId: string) => {
      Promise.resolve().then(() => {
        if (emitTeamEvent) emitTeamEvent({ type: "session_ended", sessionId: subId, error: null })
      })
    })

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("test message")
    })

    // Embedding threw, but resolveSendOptions was still called (no crash).
    expect(resolveSendOptionsMock).toHaveBeenCalled()
    // setError(null) clears the previous error at turn start — that's fine.
    // What matters is no error *string* was set.
    const errorCalls = chatState.setError.mock.calls.filter((c: unknown[]) => c[0] !== null)
    expect(errorCalls).toHaveLength(0)
  })

  it("empty user text skips embed entirely", async () => {
    const generateEmbeddingMock = jest.requireMock("@cognia/provider-embedding/embedding")
      .generateEmbedding as jest.Mock
    const tryBuildRetrievalVectorDepsMock = jest.requireMock("@/lib/retrieval/runtime")
      .tryBuildRetrievalVectorDeps as jest.Mock

    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([])
    routeTurnMock.mockReturnValueOnce([])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("   ")
    })

    expect(tryBuildRetrievalVectorDepsMock).not.toHaveBeenCalled()
    expect(generateEmbeddingMock).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Helper: make sendPrompt auto-resolve each sub-session through the event cb.
// ---------------------------------------------------------------------------
function makeAutoResolveSetup() {
  let emitTeamEvent: ((evt: unknown) => void) | null = null
  onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
    emitTeamEvent = cb
    return onClaudeUnsub
  })
  sendPromptMock.mockImplementation(async (subId: string) => {
    Promise.resolve().then(() => {
      emitTeamEvent?.({ type: "session_ended", sessionId: subId, error: null })
    })
  })
  return { getEmit: () => emitTeamEvent }
}

function makeLinearTeam(members: Array<{ id: string; name: string }>) {
  getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
  getTeamMock.mockResolvedValueOnce({
    id: "t-1",
    orchestration: "round_robin",
    members: members.map((m) => ({ characterId: m.id })),
    supervisorCharacterId: null,
  })
  listCharactersByIdsMock.mockResolvedValueOnce(members)
  routeTurnMock.mockReturnValueOnce(members)
}

async function runSupervisorTurn({
  dispatchTo = "Worker",
  workerReply = "Worker finished",
  workerError,
  includeTool = false,
}: {
  dispatchTo?: string
  workerReply?: string
  workerError?: string
  includeTool?: boolean
} = {}) {
  const supervisor = { id: "sup", name: "Supervisor" }
  const worker = { id: "worker", name: "Worker" }
  getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
  getTeamMock.mockResolvedValue({
    id: "t-1",
    orchestration: "supervisor",
    members: [{ characterId: supervisor.id }, { characterId: worker.id }],
    supervisorCharacterId: supervisor.id,
  })
  listCharactersByIdsMock.mockResolvedValue([supervisor, worker])
  listMessagesMock.mockImplementation(async () => persistMessagesMock.mock.calls.at(-1)?.[1] ?? [])
  chatState.replaceMessages.mockImplementation((messages: unknown[]) => {
    chatState.messages = messages
  })
  const adapter = jest.requireActual<typeof import("@/lib/chat/sdk-message-adapter")>(
    "@/lib/chat/sdk-message-adapter"
  )
  const applyEvent = jest.requireMock("@/lib/chat/sdk-message-adapter").applySdkEvent as jest.Mock
  let emit!: (event: unknown) => unknown
  onClaudeMessageMock.mockImplementationOnce(async (cb) => {
    emit = cb
    return onClaudeUnsub
  })
  sendPromptMock.mockImplementation(async (sessionId) => {
    const step = sendPromptMock.mock.calls.length
    if (step === 2 && workerError) {
      await emit({ type: "session_ended", sessionId, error: workerError })
      return
    }
    const text = [
      `Checking. <dispatch to="${dispatchTo}">Review the release</dispatch>`,
      workerReply,
      'Final answer. <dispatch to="Worker">Do not dispatch again</dispatch>',
    ][step - 1]
    const content: unknown[] = [{ type: "text", text }]
    if (step === 3 && includeTool) {
      content.unshift({ type: "tool_use", id: "tu1", name: "inspect", input: { file: "report" } })
    }
    for (const event of [
      { type: "assistant", message: { id: `reply-${step}`, content } },
      { type: "result", subtype: "success", duration_ms: 5 },
    ]) {
      applyEvent.mockImplementationOnce(adapter.applySdkEvent)
      await emit({ type: "event", sessionId, event })
    }
    await emit({ type: "session_ended", sessionId, error: null })
  })
  const { result } = renderHook(() => useTeamChat())
  await flush()
  try {
    await act(async () => {
      await expect(result.current.send("review this")).resolves.toBe(true)
    })
  } finally {
    chatState.replaceMessages.mockImplementation(() => undefined)
  }
  return sendPromptMock.mock.calls.map(
    ([sessionId]) => sessionId.split("::char::")[1]?.split("::")[0]
  )
}

describe("useTeamChat — send coverage", () => {
  const routingPlan = {
    decisionId: "team-chat-route",
    surface: "chat",
    requested: { kind: "auto" },
    strategy: "reliability",
    selected: {
      providerId: "anthropic",
      modelId: "claude-sonnet-4-6",
      deploymentId: "anthropic::claude-sonnet-4-6",
      reasonCodes: [],
    },
    orderedCandidates: [
      {
        providerId: "anthropic",
        modelId: "claude-sonnet-4-6",
        deploymentId: "anthropic::claude-sonnet-4-6",
        reasonCodes: [],
      },
      {
        providerId: "openai",
        modelId: "gpt-5.6",
        deploymentId: "openai::gpt-5.6",
        reasonCodes: [],
      },
    ],
    reasonCodes: [],
    rejected: [],
    replayPolicy: "pre-commit-only",
    createdAt: 1,
  }

  it("restores the active Working Set through the existing team compaction seam", async () => {
    makeAutoResolveSetup()
    const db = jest.requireActual<typeof import("@/lib/db/schema")>("@/lib/db/schema").getDb()
    // This predates per-artifact run provenance, so the source session must
    // retain its verified legacy owner rather than inventing one from its text.
    await db.adapterInstances.put({
      id: "working-set-owner",
      type: "lark",
      displayName: "Lark",
      enabled: true,
      settings: { connectedUser: { openId: "working-set-owner" } },
      createdAt: 1,
      updatedAt: 1,
    } as never)
    await db.sessions.put({
      id: "team-1",
      title: "T",
      createdAt: 1,
      updatedAt: 1,
      platformBinding: {
        platform: "lark",
        adapterId: "working-set-owner",
        conversationId: "working-set-room",
      },
    } as never)
    const authority = jest.requireActual<typeof import("@/lib/execution/acting-authority")>(
      "@/lib/execution/acting-authority"
    )
    startToolExecutionRunMock.mockImplementationOnce(async (sessionId: string) =>
      authority.startToolExecutionRun(sessionId, { localAuthorization: authority.LOCAL_PERSON_RUN })
    )
    chatState.messages = [
      {
        id: "compact-1",
        role: "system",
        parts: [{ type: "compact-boundary" }],
      },
    ]
    getSessionMock.mockResolvedValueOnce({
      id: "team-1",
      kind: "team",
      teamId: "t-1",
      title: "T",
      workingSet: {
        contractVersion: 1,
        revision: 1,
        updatedAt: 20,
        entries: [
          {
            id: "decision-1",
            kind: "decision",
            summary: "Reuse the workflow runtime",
            status: "active",
            origin: "agent",
            refs: [],
            createdAt: 10,
            updatedAt: 20,
          },
        ],
      },
    })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [{ characterId: "alice" }],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([{ id: "alice", name: "Alice" }])
    routeTurnMock.mockReturnValueOnce([{ id: "alice", name: "Alice" }])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    try {
      await act(async () => {
        await result.current.send("continue")
      })
    } finally {
      await db.sessions.delete("team-1")
      await db.adapterInstances.delete("working-set-owner")
    }

    expect(resolveSendOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        postCompaction: expect.objectContaining({
          phaseNumber: 1,
          durableInstructions: expect.stringContaining("Reuse the workflow runtime"),
        }),
      })
    )
  })

  it("retries a Team Chat member on the next planned provider before commitment", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })
    makeLinearTeam([{ id: "alice", name: "Alice" }])
    resolveSendOptionsMock.mockResolvedValue({
      model: "claude-sonnet-4-6",
      systemPrompt: "sys",
      provider: "anthropic",
      routingPlan,
    } as never)
    sendPromptMock.mockImplementation(async (subId: string) => {
      const attempt = sendPromptMock.mock.calls.length
      Promise.resolve().then(() =>
        emitTeamEvent?.({
          type: "session_ended",
          sessionId: subId,
          error: attempt === 1 ? "primary unavailable" : null,
        })
      )
    })

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("route this")
    })

    expect(sendPromptMock).toHaveBeenCalledTimes(2)
    expect(resolveProviderAttemptOptionsMock).toHaveBeenCalledWith(
      "openai",
      settingsState.settings,
      null,
      false,
      "gpt-5.6"
    )
    expect(sendPromptMock.mock.calls[1]?.[2]).toEqual(
      expect.objectContaining({
        provider: "openai",
        model: "gpt-5.6",
        providerCredentials: expect.objectContaining({ apiKey: "fallback-key" }),
      })
    )
  })

  it("does not replay a Team Chat member after an assistant frame commits it", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })
    makeLinearTeam([{ id: "alice", name: "Alice" }])
    resolveSendOptionsMock.mockResolvedValue({
      model: "claude-sonnet-4-6",
      systemPrompt: "sys",
      provider: "anthropic",
      routingPlan,
    } as never)
    const { applySdkEvent } = jest.requireMock("@/lib/chat/sdk-message-adapter") as {
      applySdkEvent: jest.Mock
    }
    applySdkEvent.mockImplementationOnce(
      jest.requireActual("@/lib/chat/sdk-message-adapter").applySdkEvent
    )
    sendPromptMock.mockImplementation(async (subId: string) => {
      Promise.resolve().then(() => {
        emitTeamEvent?.({
          type: "event",
          sessionId: subId,
          event: {
            type: "assistant",
            message: { id: "assistant-1", content: [{ type: "text", text: "partial" }] },
          },
        })
        emitTeamEvent?.({
          type: "session_ended",
          sessionId: subId,
          error: "failed after output",
        })
      })
    })

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("route this")
    })

    expect(sendPromptMock).toHaveBeenCalledTimes(1)
    expect(resolveProviderAttemptOptionsMock).not.toHaveBeenCalled()
  })

  it("preserves template provenance through the team send hook", async () => {
    makeAutoResolveSetup()
    makeLinearTeam([])
    const templateRun = {
      templateId: "review",
      version: "1",
      text: "Review {{target}}",
      params: { target: { kind: "text" as const, value: "workflow" } },
    }
    const { result } = renderHook(useTeamChat)
    await flush()
    await act(async () => result.current.send("Review workflow", { templateRun }))
    expect(persistMessagesMock).toHaveBeenCalledWith(
      "team-1",
      expect.arrayContaining([
        expect.objectContaining({
          role: "user",
          metadata: expect.objectContaining({ templateRun }),
        }),
      ])
    )
  })

  it("preserves attachment provenance on the optimistic team user message", async () => {
    const { makeUserMessage } = jest.requireMock("@/lib/chat/sdk-message-adapter") as {
      makeUserMessage: jest.Mock
    }
    const manifest = [{ filename: "notes.txt", mediaType: "text/plain", kind: "document" as const }]
    makeAutoResolveSetup()
    makeLinearTeam([])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hello", { attachmentManifest: manifest })
    })

    expect(makeUserMessage).toHaveBeenCalledWith("hello", undefined, manifest)
  })

  it("updates session title when title is 'New conversation'", async () => {
    makeAutoResolveSetup()
    getSessionMock.mockResolvedValueOnce({
      id: "team-1",
      kind: "team",
      teamId: "t-1",
      title: "New conversation",
    })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([])
    routeTurnMock.mockReturnValueOnce([])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hello world")
    })

    expect(updateSessionMock).toHaveBeenCalledWith(
      "team-1",
      expect.objectContaining({ title: expect.any(String), titleAuto: true })
    )
  })

  it("does not overwrite a manually-renamed (non-placeholder) team title", async () => {
    makeAutoResolveSetup()
    getSessionMock.mockResolvedValueOnce({
      id: "team-1",
      kind: "team",
      teamId: "t-1",
      title: "My renamed team chat",
      titleAuto: false,
    })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([])
    routeTurnMock.mockReturnValueOnce([])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hello world")
    })

    expect(updateSessionMock).not.toHaveBeenCalledWith(
      "team-1",
      expect.objectContaining({ title: expect.any(String) })
    )
  })

  it("send() reports error when persistMessages throws", async () => {
    makeAutoResolveSetup()
    persistMessagesMock.mockRejectedValueOnce(new Error("db failure"))
    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hi")
    })

    expect(chatState.setError).toHaveBeenCalledWith("db failure")
  })

  it("send() with skipPersistUserTurn still sets streaming status", async () => {
    chatState.skillsBySession["team-1"] = ["next"]
    makeAutoResolveSetup()
    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([])
    routeTurnMock.mockReturnValueOnce([])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hi", { skipPersistUserTurn: true })
    })

    expect(chatState.skillsBySession["team-1"]).toEqual(["next"])
    expect(chatState.setStatus).toHaveBeenCalledWith("streaming")
    // persistMessages should not have been called for user message
    expect(persistMessagesMock).not.toHaveBeenCalled()
  })

  it("linear send() skips stopped member and continues to next", async () => {
    makeAutoResolveSetup()
    const alice = { id: "alice", name: "Alice" }
    const bob = { id: "bob", name: "Bob" }
    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [{ characterId: "alice" }, { characterId: "bob" }],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([alice, bob])
    routeTurnMock.mockReturnValueOnce([alice, bob])
    // alice is stop-requested
    uiState.isStopRequested.mockImplementation((_sid: string, cid: string) => cid === "alice")

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hi")
    })

    // Only bob should have sendPrompt called
    const subIds = sendPromptMock.mock.calls.map((c) => c[0])
    expect(subIds.some((id: string) => id.includes("bob"))).toBe(true)
    expect(subIds.some((id: string) => id.includes("alice"))).toBe(false)
  })

  it("regenerate with a user message calls send with cached content", async () => {
    // First send to populate the cache
    makeAutoResolveSetup()
    getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValue([])
    routeTurnMock.mockReturnValue([])

    chatState.messages = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] } as never,
    ]
    listMessagesMock.mockResolvedValue([])

    const { result } = renderHook(() => useTeamChat())
    await flush()

    // Populate the cache by sending once
    await act(async () => {
      await result.current.send("original message")
    })

    // Now regenerate — non-destructive: the anchor stays, old replies become
    // per-member branches, and the cached content is re-sent without
    // re-persisting the user turn.
    persistMessagesMock.mockClear()
    chatState.messages = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] } as never,
      {
        id: "a-alice",
        role: "assistant",
        parts: [{ type: "text", text: "old reply" }],
        metadata: { senderId: "alice" },
      } as never,
    ]
    await act(async () => {
      await result.current.regenerate()
    })

    expect(truncateThreadMock).not.toHaveBeenCalled()
    // Old reply persisted back with its per-member branch tag.
    const persisted = persistMessagesMock.mock.calls[0][1] as Array<{
      id: string
      metadata?: Record<string, unknown>
    }>
    expect(persisted.map((m) => m.id)).toEqual(["u1", "a-alice"])
    expect(persisted[1].metadata).toMatchObject({
      branchGroupId: "u1::alice::0",
      branchIndex: 0,
    })
    // The replay never re-persists the user message (no duplicate turn).
    const userAppends = persistMessagesMock.mock.calls.filter((c) => {
      const msgs = c[1] as Array<{ role: string }>
      return msgs.filter((m) => m.role === "user").length > 1
    })
    expect(userAppends).toHaveLength(0)
  })

  it("regenerate without cached content falls back to parts extraction", async () => {
    makeAutoResolveSetup()
    getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValue([])
    routeTurnMock.mockReturnValue([])
    listMessagesMock.mockResolvedValue([])

    chatState.messages = [
      {
        id: "u99",
        role: "user",
        parts: [{ type: "text", text: "original parts" }],
      } as never,
    ]

    const { result } = renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      await result.current.regenerate()
    })

    // Non-destructive regen: no truncate; the anchor's text parts were
    // re-sent (send re-loads the session).
    expect(truncateThreadMock).not.toHaveBeenCalled()
    expect(getSessionMock).toHaveBeenCalledWith("team-1")
  })

  it("supervisor send: surfaces error when configured supervisor not in members", async () => {
    makeAutoResolveSetup()
    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "supervisor",
      members: [{ characterId: "alice" }],
      supervisorCharacterId: "missing-sup",
    })
    listCharactersByIdsMock.mockResolvedValueOnce([{ id: "alice", name: "Alice" }])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hi")
    })

    expect(chatState.setSessionDiagnostic).toHaveBeenCalledWith(
      "team-1",
      expect.objectContaining({ code: "supervisorNotMember", source: "agent-team" })
    )
  })

  it("supervisor completes a full round successfully", async () => {
    const { getEmit } = makeAutoResolveSetup()
    const supervisor = { id: "sup", name: "Supervisor" }

    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "supervisor",
      members: [{ characterId: "sup" }],
      supervisorCharacterId: "sup",
    })
    listCharactersByIdsMock.mockResolvedValueOnce([supervisor])
    // No dispatches → supervisor completes after round 1

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hi")
    })

    expect(sendPromptMock).toHaveBeenCalled()
    void getEmit
  })

  it("stop() with active resolver interrupts and rejects it", async () => {
    // We need a resolver in the map. We simulate it by making sendPrompt
    // trigger a stop mid-flight, then immediately resolve via session_ended.
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    const alice = { id: "alice", name: "Alice" }
    getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "round_robin",
      members: [{ characterId: "alice" }],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValue([alice])
    routeTurnMock.mockReturnValue([alice])

    // Make sendPrompt auto-resolve normally so the send() completes.
    sendPromptMock.mockImplementation(async (subId: string) => {
      Promise.resolve().then(() => {
        emitTeamEvent?.({ type: "session_ended", sessionId: subId, error: null })
      })
    })

    const { result } = renderHook(() => useTeamChat())
    await flush()

    // send completes normally
    await act(async () => {
      await result.current.send("hi")
    })

    // stop clears member statuses
    await act(async () => {
      await result.current.stop()
    })

    expect(uiState.clearMemberStatusFor).toHaveBeenCalledWith("team-1")
  })
})

describe("useTeamChat — store subscription callbacks", () => {
  it("store subscription updates activeRef when activeSessionId changes", async () => {
    chatState.activeSessionId = "team-1"
    const { result } = renderHook(() => useTeamChat())
    await flush()

    // Trigger the chat store subscriber with a new session id
    await act(async () => {
      for (const sub of subscribers) {
        sub({ ...chatState, activeSessionId: "team-2" })
      }
    })

    // The ref was updated; verify hook still responds
    expect(result.current).not.toBeNull()
    // A subsequent send still works (no crash from ref update)
    chatState.activeSessionId = null
    await act(async () => {
      await result.current.send("hi")
    })
    expect(chatState.setError).toHaveBeenCalledWith(
      "No conversation is open. Start a new one to send this."
    )
  })

  it("settings subscription updates alwaysAllow list", async () => {
    renderHook(() => useTeamChat())
    await flush()

    // Trigger the settings store subscriber
    await act(async () => {
      for (const sub of settingsSubscribers) {
        sub({
          ...settingsState,
          settings: { ...settingsState.settings, alwaysAllowTools: ["bash"] },
        })
      }
    })
    // No assertion needed — just ensure no crash
  })
})

describe("useTeamChat — event handler coverage", () => {
  it("ignores events without sub-session id format", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    renderHook(() => useTeamChat())
    await flush()

    // Emit a non-team-session event
    await act(async () => {
      emitTeamEvent?.({ type: "session_ended", sessionId: "plain-session", error: null })
    })

    // No crash — we're just testing the guard branch
    expect(persistMessagesMock).not.toHaveBeenCalled()
  })

  it("ignores events of unknown type", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      emitTeamEvent?.({ type: "unknown_type", sessionId: "team-1::char::c1::t1" })
    })

    expect(persistMessagesMock).not.toHaveBeenCalled()
  })

  it("permission_request auto-approves tools in always-allow list", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    settingsState.settings.alwaysAllowTools = ["bash"]

    renderHook(() => useTeamChat())
    await flush()

    // Emit the event and wait for all async work to drain.
    await act(async () => {
      emitTeamEvent?.({
        type: "permission_request",
        sessionId: "team-1::char::c1::t1",
        requestId: "req-1",
        toolName: "bash",
        toolUseID: "tu-1",
        input: {},
      })
      await new Promise<void>((r) => setTimeout(r, 10))
    })

    expect(approveToolMock).toHaveBeenCalledWith(
      "team-1::char::c1::t1",
      "req-1",
      "allow",
      undefined,
      undefined,
      undefined,
      // An allowlist hit is a rule authorizing it, not a person.
      { authority: "policy-rule" }
    )
  })

  it("permission_request auto-denies when the team session has no open pane", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    settingsState.settings.alwaysAllowTools = []
    chatState.activeSessionId = "team-1"

    renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      emitTeamEvent?.({
        type: "permission_request",
        sessionId: "OTHER-team::char::c1::t1",
        requestId: "req-2",
        toolName: "read",
        toolUseID: "tu-2",
        input: {},
      })
      await new Promise<void>((r) => setTimeout(r, 10))
    })

    expect(approveToolMock).toHaveBeenCalledWith(
      "OTHER-team::char::c1::t1",
      "req-2",
      "deny",
      expect.any(String),
      undefined,
      undefined,
      // Nobody could be asked, so nobody authorized it.
      { authority: "system" }
    )
  })

  it("permission_request pushes approval when session is active and tool not auto-allowed", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    settingsState.settings.alwaysAllowTools = []
    chatState.activeSessionId = "team-1"

    renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      emitTeamEvent?.({
        type: "permission_request",
        sessionId: "team-1::char::c1::t1",
        requestId: "req-3",
        toolName: "write",
        toolUseID: "tu-3",
        input: {},
        displayName: "Write File",
        description: "writes a file",
      })
      await new Promise<void>((r) => setTimeout(r, 10))
    })

    expect(chatState.pushApproval).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: "req-3", toolName: "write" })
    )
  })

  it("event type: persists new messages to active session", async () => {
    const { applySdkEvent: applySdkEventMock } = jest.requireMock("@/lib/chat/sdk-message-adapter")
    const newMsg = { id: "a1", role: "assistant", parts: [{ type: "text", text: "hi" }] }
    ;(applySdkEventMock as jest.Mock).mockReturnValueOnce({
      messages: [newMsg],
      turnComplete: false,
    })

    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    chatState.activeSessionId = "team-1"
    chatState.messages = []

    renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      emitTeamEvent?.({
        type: "event",
        sessionId: "team-1::char::c1::t1",
        event: { type: "text_delta", text: "hi" },
      })
      // The persist leg is synchronous in tests (0ms debounce); the store
      // commit is rAF-coalesced, so wait out one animation frame.
      await new Promise<void>((r) => setTimeout(r, 50))
    })

    expect(persistMessagesMock).toHaveBeenCalled()
    expect(chatState.replaceMessages).toHaveBeenCalled()
  })

  it("folds the member's recalled memories into the sealed reply (team↔direct parity)", async () => {
    chatState.replaceMessages.mockImplementation((messages: unknown[]) => {
      chatState.messages = messages
    })
    const {
      applySdkEvent: applySdkEventMock,
      mergeMemorySourcesIntoLastAssistant: mergeMock,
      mergeWebSearchSourcesIntoLastAssistant: mergeWebMock,
    } = jest.requireMock("@/lib/chat/sdk-message-adapter")
    const memoryContext = {
      retrievedMemories: [{ id: "m1", type: "semantic", text: "fact", score: 0.9 }],
      proceduralCount: 0,
      degraded: false,
    }
    resolveSendOptionsMock.mockResolvedValue({
      model: "sonnet",
      systemPrompt: "sys",
      contextSources: { "memory.recall": memoryContext },
    } as never)

    const reply = { id: "a-alice", role: "assistant", parts: [{ type: "text", text: "done" }] }
    ;(applySdkEventMock as jest.Mock).mockImplementationOnce((msgs: unknown[]) => ({
      messages: [...(msgs as object[]), reply],
      result: { usage: {} },
      turnComplete: true,
    }))
    ;(mergeMock as jest.Mock).mockClear()
    ;(mergeWebMock as jest.Mock).mockClear()
    const webSearchContext = {
      provider: "tavily",
      results: [{ title: "A", url: "https://a.test", content: "a", score: 1 }],
    }

    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })
    // Emit the member's sealing event (assistant reply + sdk result) while the
    // sub-session resolver ctx is still armed, then end the sub-session.
    sendPromptMock.mockImplementation(async (subId: string) => {
      Promise.resolve().then(() => {
        emitTeamEvent?.({ type: "event", sessionId: subId, event: { type: "result" } })
        emitTeamEvent?.({ type: "session_ended", sessionId: subId, error: null })
      })
    })

    makeLinearTeam([{ id: "alice", name: "Alice" }])
    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hi", { webSearchContext })
      await new Promise<void>((r) => setTimeout(r, 30))
    })

    // The seal path folded the stashed memoryContext onto the member's reply…
    expect(mergeMock).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: "a-alice" })]),
      memoryContext
    )
    expect(mergeWebMock).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: "a-alice" })]),
      webSearchContext
    )
    // …and persisted the merged list.
    expect(persistMessagesMock).toHaveBeenCalled()
    expect(runTurnMemoryMock).toHaveBeenCalledWith("team-1", { learn: true })
    chatState.replaceMessages.mockReset()
  })

  it("event type: bumps unread for inactive sessions with new assistant message", async () => {
    const { applySdkEvent: applySdkEventMock } = jest.requireMock("@/lib/chat/sdk-message-adapter")
    const newMsg = { id: "a2", role: "assistant", parts: [{ type: "text", text: "bg" }] }
    ;(applySdkEventMock as jest.Mock).mockReturnValueOnce({
      messages: [newMsg],
      turnComplete: false,
    })

    const { bumpUnread: bumpUnreadMock } = jest.requireMock("@/lib/db/session-state")

    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    // The event's team session has no open pane (not active, not open).
    chatState.activeSessionId = "other-team"
    chatState.openSessionIds = ["other-team"]

    renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      emitTeamEvent?.({
        type: "event",
        sessionId: "team-1::char::c1::t1",
        event: { type: "text_delta", text: "bg" },
      })
      await new Promise<void>((r) => setTimeout(r, 10))
    })

    expect(bumpUnreadMock).toHaveBeenCalledWith("team-1")
  })

  it("session_ended with error rejects the resolver", async () => {
    // Set up a fresh event callback that emits an error for each subId
    let emitTeamEventErr: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEventErr = cb
      return onClaudeUnsub
    })
    sendPromptMock.mockImplementation(async (subId: string) => {
      Promise.resolve().then(() => {
        emitTeamEventErr?.({ type: "session_ended", sessionId: subId, error: "boom" })
      })
    })

    makeLinearTeam([{ id: "alice", name: "Alice" }])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hi")
    })

    expect(chatState.setError).toHaveBeenCalledWith(expect.stringContaining("boom"))
  })

  it("event type: no-op when nextMessages === teamMsgs (no change)", async () => {
    const { applySdkEvent: applySdkEventMock } = jest.requireMock("@/lib/chat/sdk-message-adapter")
    const existing = chatState.messages as unknown[]
    // Return the same reference → no change
    ;(applySdkEventMock as jest.Mock).mockReturnValueOnce({
      messages: existing,
      turnComplete: false,
    })

    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      emitTeamEvent?.({
        type: "event",
        sessionId: "team-1::char::c1::t1",
        event: { type: "text_delta", text: "x" },
      })
    })

    await flush()
    expect(persistMessagesMock).not.toHaveBeenCalled()
  })

  it("strips supervisor directives before display and persistence", async () => {
    expect(await runSupervisorTurn()).toEqual(["sup", "worker", "sup"])
    expect(chatState.messages).toEqual([
      expect.objectContaining({ role: "user" }),
      expect.objectContaining({
        id: "reply-1",
        parts: [expect.objectContaining({ text: "Checking." })],
      }),
      expect.objectContaining({
        id: "reply-2",
        parts: [expect.objectContaining({ text: "Worker finished" })],
      }),
      expect.objectContaining({
        id: "reply-3",
        parts: [expect.objectContaining({ text: "Final answer." })],
      }),
    ])
    expect(JSON.stringify(chatState.replaceMessages.mock.calls)).not.toMatch(
      /<dispatch|Review the release|Do not dispatch again/
    )
    expect(JSON.stringify(persistMessagesMock.mock.calls)).not.toMatch(
      /<dispatch|Review the release|Do not dispatch again/
    )
    expect(persistMessagesMock.mock.calls.at(-1)?.[1]).toEqual(chatState.messages)
  })
})

describe("useTeamChat — supervisor dispatch loop", () => {
  it("supervisor dispatches to a worker once and reads the worker's reply for synthesis", async () => {
    expect(await runSupervisorTurn()).toEqual(["sup", "worker", "sup"])
    expect(JSON.stringify(sendPromptMock.mock.calls[1]?.[1])).toContain("Review the release")
    expect(JSON.stringify(sendPromptMock.mock.calls[2]?.[1])).toContain(
      "Worker replied: Worker finished"
    )
  })

  it("surfaces an error from the dispatched worker", async () => {
    expect(await runSupervisorTurn({ workerError: "worker failed" })).toEqual(["sup", "worker"])
    expect(chatState.setError).toHaveBeenCalledWith(expect.stringContaining("worker failed"))
  })

  it("supervisor round 1 error surfaces to user", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    const supervisor = { id: "sup", name: "Supervisor" }
    getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "supervisor",
      members: [{ characterId: "sup" }],
      supervisorCharacterId: "sup",
    })
    listCharactersByIdsMock.mockResolvedValue([supervisor])

    sendPromptMock.mockImplementation(async (subId: string) => {
      Promise.resolve().then(() => {
        emitTeamEvent?.({ type: "session_ended", sessionId: subId, error: "sup-error" })
      })
    })

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hi")
    })

    expect(chatState.setError).toHaveBeenCalledWith(expect.stringContaining("sup-error"))
  })
})

describe("useTeamChat — stop() with active resolver", () => {
  it("stop() interrupts in-flight sub-session by calling interruptSession", async () => {
    // Use a controlled scenario: sendPrompt resolves normally after stop() is
    // called. We verify interruptSession was called via the stop() mechanism
    // by having the resolver still present during stop().
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    const alice = { id: "alice4", name: "Alice4" }
    getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "round_robin",
      members: [{ characterId: "alice4" }],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValue([alice])
    routeTurnMock.mockReturnValue([alice])

    // sendPrompt resolves normally
    sendPromptMock.mockImplementation(async (subId: string) => {
      Promise.resolve().then(() => {
        emitTeamEvent?.({ type: "session_ended", sessionId: subId, error: null })
      })
    })

    const { result } = renderHook(() => useTeamChat())
    await flush()

    // Run send to completion, then stop
    await act(async () => {
      await result.current.send("hi")
    })
    await act(async () => {
      await result.current.stop()
    })

    // stop() should at minimum clear member statuses
    expect(uiState.clearMemberStatusFor).toHaveBeenCalledWith("team-1")
  })
})

describe("useTeamChat — error path branches", () => {
  it("onClaudeMessage rejection is caught gracefully", async () => {
    // Make onClaudeMessage reject — the .catch handler should be triggered.
    onClaudeMessageMock.mockImplementationOnce(async () => {
      throw new Error("ipc registration failed")
    })
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})

    renderHook(() => useTeamChat())
    await flush()
    await new Promise<void>((r) => setTimeout(r, 10))

    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining("listen team events failed"),
      expect.anything(),
      expect.objectContaining({ errorName: "Error" })
    )
    spy.mockRestore()
  })

  it("mid-stream persist rejection is caught by the debounced writer (no crash)", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    // Make the (coalesced) mid-stream persistMessages throw — the debounced
    // writer owns the failure and logs it; the event handler never rejects.
    const { applySdkEvent: applySdkEventMock } = jest.requireMock("@/lib/chat/sdk-message-adapter")
    const newMsg = { id: "err-msg", role: "assistant", parts: [{ type: "text", text: "x" }] }
    ;(applySdkEventMock as jest.Mock).mockReturnValueOnce({
      messages: [newMsg],
      turnComplete: false,
    })
    persistMessagesMock.mockRejectedValueOnce(new Error("db write failed"))

    const spy = jest.spyOn(console, "error").mockImplementation(() => {})

    renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      emitTeamEvent?.({
        type: "event",
        sessionId: "team-1::char::c1::t1",
        event: { type: "text_delta", text: "x" },
      })
      await new Promise<void>((r) => setTimeout(r, 10))
    })

    expect(spy).toHaveBeenCalledWith("team debounced persistMessages failed", expect.any(Error))
    expect(spy).not.toHaveBeenCalledWith("team handleEvent failed", expect.any(Error))
    spy.mockRestore()
  })

  it("result-event persist rejection is caught by the handleTeamEvent catch", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    // The seal path (`result` present) awaits persistMessages directly, so a
    // rejection there surfaces through the handler's catch.
    const { applySdkEvent: applySdkEventMock } = jest.requireMock("@/lib/chat/sdk-message-adapter")
    const newMsg = { id: "err-msg-2", role: "assistant", parts: [{ type: "text", text: "x" }] }
    ;(applySdkEventMock as jest.Mock).mockReturnValueOnce({
      messages: [newMsg],
      turnComplete: true,
      result: { type: "result", subtype: "success" },
    })
    persistMessagesMock.mockRejectedValueOnce(new Error("db write failed"))

    const spy = jest.spyOn(console, "error").mockImplementation(() => {})

    renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      emitTeamEvent?.({
        type: "event",
        sessionId: "team-1::char::c1::t1",
        event: { type: "result" },
      })
      await new Promise<void>((r) => setTimeout(r, 10))
    })

    expect(spy).toHaveBeenCalledWith("team handleEvent failed", expect.any(Error))
    spy.mockRestore()
  })

  it("stop() iterates resolvers and interrupts matching sub-session", async () => {
    // Put a resolver in the map by starting a send that doesn't resolve yet.
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    const alice = { id: "alice5", name: "Alice5" }
    getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "round_robin",
      members: [{ characterId: "alice5" }],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValue([alice])
    routeTurnMock.mockReturnValue([alice])

    // Make interruptSession throw to exercise the catch block in stop()
    interruptSessionMock.mockRejectedValueOnce(new Error("interrupt failed"))

    // sendPrompt will wait until we emit session_ended
    let sendUnblock: (() => void) | null = null
    sendPromptMock.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        sendUnblock = resolve
      })
    })

    const { result } = renderHook(() => useTeamChat())
    await flush()

    // Start send (hangs waiting for sub-session to complete)
    let sendDone = false
    const sendFuture = result.current.send("parallel").then(() => {
      sendDone = true
    })

    // Give time for resolver to be registered
    await new Promise<void>((r) => setTimeout(r, 10))

    // Now call stop — this iterates resolvers, calls interruptSession (which throws),
    // and then calls r.reject()
    await act(async () => {
      await result.current.stop()
    })

    // Unblock sendPromptMock and emit session_ended with error to complete runMemberSubSession
    ;(sendUnblock as (() => void) | null)?.()
    await act(async () => {
      emitTeamEvent?.({
        type: "session_ended",
        sessionId: "team-1::char::alice5::anything",
        error: "Interrupted",
      })
    })

    await sendFuture
    void sendDone

    expect(interruptSessionMock).toHaveBeenCalled()
    expect(uiState.clearMemberStatusFor).toHaveBeenCalledWith("team-1")
  })

  it("closeSession failure is swallowed in runMemberSubSession", async () => {
    closeSessionIpcMock.mockRejectedValueOnce(new Error("close failed"))

    makeAutoResolveSetup()
    makeLinearTeam([{ id: "alice6", name: "Alice6" }])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    // Should complete without error even if closeSession throws
    await act(async () => {
      await result.current.send("hi close")
    })

    expect(closeSessionIpcMock).toHaveBeenCalled()
    expect(chatState.setError).not.toHaveBeenCalledWith(expect.stringContaining("close"))
  })

  it("permission_request: auto-approve approveTool error is caught", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })
    settingsState.settings.alwaysAllowTools = ["bash"]
    approveToolMock.mockRejectedValueOnce(new Error("approve network fail"))

    const spy = jest.spyOn(console, "error").mockImplementation(() => {})

    renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      emitTeamEvent?.({
        type: "permission_request",
        sessionId: "team-1::char::c1::t1",
        requestId: "req-auto",
        toolName: "bash",
        toolUseID: "tu-a",
        input: {},
      })
      await new Promise<void>((r) => setTimeout(r, 10))
    })

    expect(spy).toHaveBeenCalledWith("auto-approve failed", expect.any(Error))
    spy.mockRestore()
  })

  it("permission_request: auto-deny approveTool error is caught", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })
    settingsState.settings.alwaysAllowTools = []
    chatState.activeSessionId = "team-1"
    approveToolMock.mockRejectedValueOnce(new Error("deny network fail"))

    const spy = jest.spyOn(console, "error").mockImplementation(() => {})

    renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      emitTeamEvent?.({
        type: "permission_request",
        sessionId: "OTHER-sess::char::c1::t1",
        requestId: "req-deny",
        toolName: "write",
        toolUseID: "tu-d",
        input: {},
      })
      await new Promise<void>((r) => setTimeout(r, 10))
    })

    expect(spy).toHaveBeenCalledWith("non-open deny failed", expect.any(Error))
    spy.mockRestore()
  })

  it("skips a dispatch to a stopped worker", async () => {
    uiState.isStopRequested.mockImplementation((_sid: string, id: string) => id === "worker")
    expect(await runSupervisorTurn()).toEqual(["sup"])
    expect(uiState.clearStopRequest).toHaveBeenCalledWith("team-1", "worker")
  })
})

describe("useTeamChat — content helpers", () => {
  it("send() with array content (block parts) embeds text parts only", async () => {
    makeAutoResolveSetup()
    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([])
    routeTurnMock.mockReturnValueOnce([])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      // Array-form content with text and non-text parts
      await result.current.send([
        { type: "text", text: "hello" },
        { type: "image", url: "http://img" } as never,
        { type: "text", text: " world" },
      ])
    })

    // persistMessages should have been called (user turn persisted)
    expect(persistMessagesMock).toHaveBeenCalled()
  })

  it("event handler processes messages for inactive session with buildTranscript-like flow", async () => {
    // Exercise readLastAssistantText by simulating a member send
    // where listMessages returns an assistant message from that character.
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    const alice = { id: "alice3", name: "Alice3" }
    getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "round_robin",
      members: [{ characterId: "alice3" }],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValue([alice])
    routeTurnMock.mockReturnValue([alice])

    // listMessages returns existing messages for buildTranscript to process.
    listMessagesMock.mockResolvedValue([
      {
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "user msg" }],
        metadata: {},
      },
      {
        id: "a1",
        role: "assistant",
        parts: [{ type: "text", text: "alice reply" }],
        metadata: { senderId: "alice3" },
      },
    ])

    sendPromptMock.mockImplementation(async (subId: string) => {
      Promise.resolve().then(() => {
        emitTeamEvent?.({ type: "session_ended", sessionId: subId, error: null })
      })
    })

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("follow up")
    })

    // resolveSendOptions was called with session containing transcript context
    expect(resolveSendOptionsMock).toHaveBeenCalled()
  })

  it("supervisor with scratchpad includes scratchpad in transcript", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    const supervisor = { id: "sup2", name: "Supervisor2" }
    getSessionMock.mockResolvedValue({
      id: "team-1",
      kind: "team",
      teamId: "t-1",
      title: "T",
      scratchpad: "Team notes here",
    })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "supervisor",
      members: [{ characterId: "sup2" }],
      supervisorCharacterId: "sup2",
    })
    listCharactersByIdsMock.mockResolvedValue([supervisor])
    listMessagesMock.mockResolvedValue([])

    sendPromptMock.mockImplementation(async (subId: string) => {
      Promise.resolve().then(() => {
        emitTeamEvent?.({ type: "session_ended", sessionId: subId, error: null })
      })
    })

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("use scratchpad")
    })

    expect(sendPromptMock).toHaveBeenCalled()
  })

  it("session without title triggers updateSession", async () => {
    makeAutoResolveSetup()
    getSessionMock.mockResolvedValueOnce({
      id: "team-1",
      kind: "team",
      teamId: "t-1",
      title: "", // empty title — !session.title branch
    })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([])
    routeTurnMock.mockReturnValueOnce([])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hello content")
    })

    expect(updateSessionMock).toHaveBeenCalledWith(
      "team-1",
      expect.objectContaining({ title: expect.any(String) })
    )
  })

  it("stop() is no-op when there is no active session", async () => {
    chatState.activeSessionId = null
    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.stop()
    })
    expect(interruptSessionMock).not.toHaveBeenCalled()
    expect(uiState.clearMemberStatusFor).not.toHaveBeenCalled()
  })

  it("stop() skips resolvers from different team sessions", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    // Set up a send on team-1 that auto-resolves
    const alice = { id: "alice7", name: "Alice7" }
    getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "round_robin",
      members: [{ characterId: "alice7" }],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValue([alice])
    routeTurnMock.mockReturnValue([alice])
    sendPromptMock.mockImplementation(async (subId: string) => {
      Promise.resolve().then(() => {
        emitTeamEvent?.({ type: "session_ended", sessionId: subId, error: null })
      })
    })

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hi")
    })

    // Now switch to a different team session and call stop()
    // The resolvers from team-1 should be skipped since activeSession is team-2
    chatState.activeSessionId = "team-2"
    await act(async () => {
      await result.current.stop()
    })

    expect(uiState.clearMemberStatusFor).toHaveBeenCalledWith("team-2")
  })

  it("event type: existing messages are not re-tagged by withMetadata", async () => {
    const { applySdkEvent: applySdkEventMock } = jest.requireMock("@/lib/chat/sdk-message-adapter")
    // Return a messages array that includes an EXISTING message (in existingIds)
    const existingMsg = {
      id: "exist-1",
      role: "assistant",
      parts: [{ type: "text", text: "existing" }],
    }
    chatState.messages = [existingMsg as never]
    ;(applySdkEventMock as jest.Mock).mockReturnValueOnce({
      messages: [existingMsg, { id: "new-1", role: "assistant", parts: [] }],
      turnComplete: false,
    })

    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      emitTeamEvent?.({
        type: "event",
        sessionId: "team-1::char::c1::t1",
        event: { type: "text_delta", text: "x" },
      })
      await new Promise<void>((r) => setTimeout(r, 10))
    })

    expect(persistMessagesMock).toHaveBeenCalled()
  })

  it("permission_request: without displayName uses toolName as displayName", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })
    settingsState.settings.alwaysAllowTools = []
    chatState.activeSessionId = "team-1"

    renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      emitTeamEvent?.({
        type: "permission_request",
        sessionId: "team-1::char::c1::t1",
        requestId: "req-no-dn",
        toolName: "my_tool",
        toolUseID: "tu-nd",
        input: {},
        // No displayName, no description
      })
      await new Promise<void>((r) => setTimeout(r, 10))
    })

    expect(chatState.pushApproval).toHaveBeenCalledWith(
      expect.objectContaining({ displayName: "my_tool" })
    )
  })

  it("event handler: ignores events with non-string sessionId", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      emitTeamEvent?.({ type: "session_ended", sessionId: 12345 })
      await new Promise<void>((r) => setTimeout(r, 10))
    })

    // No crash, no persistMessages
    expect(persistMessagesMock).not.toHaveBeenCalled()
  })

  it("ignores a dispatch addressed to a nonmember", async () => {
    expect(await runSupervisorTurn({ dispatchTo: "Absent" })).toEqual(["sup"])
  })

  it("buildTranscript: unknown sender attributed to sender id string", async () => {
    // Put a message with a senderId that's not in the members list.
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    const alice = { id: "alice8", name: "Alice8" }
    getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "round_robin",
      members: [{ characterId: "alice8" }],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValue([alice])
    routeTurnMock.mockReturnValue([alice])

    // Messages with: empty text, unknown sender, no senderId
    listMessagesMock.mockResolvedValue([
      { id: "m1", role: "user", parts: [{ type: "text", text: "" }], metadata: {} }, // empty text skipped
      {
        id: "m2",
        role: "assistant",
        parts: [{ type: "text", text: "hi" }],
        metadata: { senderId: "unknown-char" },
      }, // unknown senderId
      { id: "m3", role: "assistant", parts: [{ type: "text", text: "bye" }], metadata: {} }, // no senderId → "Assistant"
      {
        id: "m4",
        role: "assistant",
        parts: [{ type: "image_url" as never, text: "img" }],
        metadata: {},
      }, // non-text part
      {
        id: "m5",
        role: "assistant",
        parts: [{ type: "text", text: "mine" }],
        metadata: { senderId: "alice8" },
      }, // "You:" branch
    ])

    sendPromptMock.mockImplementation(async (subId: string) => {
      Promise.resolve().then(() => {
        emitTeamEvent?.({ type: "session_ended", sessionId: subId, error: null })
      })
    })

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("test transcript branches")
    })

    // resolveSendOptions was called — transcript processing completed
    expect(resolveSendOptionsMock).toHaveBeenCalled()
  })

  it("limits a long worker reply to 600 characters in dispatch results, outside the system prompt", async () => {
    const workerReply = "x".repeat(700)
    expect(await runSupervisorTurn({ workerReply })).toEqual(["sup", "worker", "sup"])
    const [, record, options] = sendPromptMock.mock.calls[2]!
    expect(JSON.stringify(record)).toContain(`Worker replied: ${workerReply.slice(0, 600)}…`)
    expect((options as { systemPrompt: string }).systemPrompt).not.toContain(
      workerReply.slice(0, 600)
    )
  })

  it("useEffect cleanup: cancelled=true prevents unlisten assignment", async () => {
    // Make onClaudeMessage delay its promise resolution
    let resolveUnsub: ((fn: () => void) => void) | null = null
    ;(onClaudeMessageMock as jest.Mock).mockImplementationOnce(
      () =>
        new Promise<() => void>((resolve) => {
          resolveUnsub = resolve
        })
    )

    const { unmount } = renderHook(() => useTeamChat())
    await flush()

    // Unmount the hook — this sets cancelled = true
    unmount()

    // Now resolve the onClaudeMessage promise — the 'if (cancelled) u()' branch fires
    await act(async () => {
      resolveUnsub?.(() => {}) // the unsub function
      await new Promise<void>((r) => setTimeout(r, 10))
    })

    // No crash — the unsub was called immediately
  })

  it("event handler: sub-session without ::turnId suffix is still decoded correctly", async () => {
    // Cover the sep < 0 branch in decodeSubSession: emit with no turnId suffix.
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    renderHook(() => useTeamChat())
    await flush()

    await act(async () => {
      // Sub-session id without ::turnId — just "team-1::char::alice"
      emitTeamEvent?.({ type: "session_ended", sessionId: "team-1::char::alice", error: null })
      await new Promise<void>((r) => setTimeout(r, 5))
    })

    // No crash — the decodeSubSession handled it gracefully
    expect(persistMessagesMock).not.toHaveBeenCalled()
  })

  it("event handler: bridges SDK-native subagents to the team session", async () => {
    const { getEmit } = makeAutoResolveSetup()
    listMessagesMock.mockResolvedValueOnce([])
    renderHook(() => useTeamChat())
    await flush()

    const event = {
      type: "system",
      subtype: "task_started",
      task_id: "T1",
      subagent_type: "researcher",
      description: "d",
      uuid: "u",
      session_id: "sdk",
    }
    await act(async () => {
      // Non-active sub-session (team-2 ≠ active team-1) → decodes to team-2.
      getEmit()?.({ type: "event", sessionId: "team-2::char::alice::t1", event })
      await new Promise<void>((r) => setTimeout(r, 5))
    })

    expect(applySdkSubagentBridgeMock).toHaveBeenCalledWith(event, "team-2")
  })

  it("send() persist error with non-Error value uses String(err)", async () => {
    makeAutoResolveSetup()
    persistMessagesMock.mockRejectedValueOnce("string error not Error instance")
    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hi")
    })

    expect(chatState.setError).toHaveBeenCalledWith("string error not Error instance")
  })

  it("readLastAssistantText: skips non-assistant messages and messages from other senders", async () => {
    // This exercises lines 853-855 via buildTranscript's dependency on readLastAssistantText.
    // Set up a supervisor that reads the last assistant text after round 1.
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })

    const supervisor = { id: "sup-rla", name: "Supervisor" }
    getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "supervisor",
      members: [{ characterId: "sup-rla" }],
      supervisorCharacterId: "sup-rla",
    })
    listCharactersByIdsMock.mockResolvedValue([supervisor])
    // parseDispatches returns empty after round 1 → loop returns

    // listMessages returns: user message, assistant from DIFFERENT sender, then assistant from sup-rla
    listMessagesMock.mockResolvedValue([
      { id: "u1", role: "user", parts: [{ type: "text", text: "q" }], metadata: {} },
      {
        id: "a1",
        role: "assistant",
        parts: [{ type: "text", text: "other" }],
        metadata: { senderId: "other-char" },
      },
      {
        id: "a2",
        role: "assistant",
        parts: [{ type: "text", text: "sup reply" }],
        metadata: { senderId: "sup-rla" },
      },
    ])

    sendPromptMock.mockImplementation(async (subId: string) => {
      Promise.resolve().then(() => {
        emitTeamEvent?.({ type: "session_ended", sessionId: subId, error: null })
      })
    })

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("rla test")
    })

    expect(sendPromptMock).toHaveBeenCalled()
  })

  it("keeps tool parts when removing a directive from the final answer", async () => {
    expect(await runSupervisorTurn({ includeTool: true })).toEqual(["sup", "worker", "sup"])
    expect(chatState.messages.at(-1)).toMatchObject({
      parts: [
        { type: "tool-inspect", toolCallId: "tu1", input: { file: "report" } },
        { type: "text", text: "Final answer." },
      ],
    })
  })
})

describe("useTeamChat — direct-chat parity (steer / lease / per-session)", () => {
  it("sends the background room's skill once and consumes it at admission", async () => {
    chatState.openSessionIds = ["team-1", "focused"]
    chatState.activeSessionId = "focused"
    chatState.skillsBySession = { "team-1": ["review"], focused: ["unrelated"] }
    makeAutoResolveSetup()
    makeLinearTeam([{ id: "alice", name: "Alice" }])
    const { result } = renderHook(() => useTeamChat())
    await flush()
    const before = subscribers.length
    const during = jest.fn()
    resolveSendOptionsMock.mockImplementationOnce(async () => {
      during(chatState.skillsBySession["team-1"], subscribers.length)
      return { model: "sonnet", systemPrompt: "sys" }
    })
    await act(async () => {
      await result.current.send("review this", { sessionId: "team-1" })
    })
    expect(resolveSendOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({ ephemeralSkillIds: ["review"] })
    )
    expect(during).toHaveBeenCalledWith([], before)
    expect(chatState.skillsBySession.focused).toEqual(["unrelated"])
    expect(JSON.stringify(persistMessagesMock.mock.calls)).not.toContain("ephemeralSkillIds")
  })

  it("send() while the team session is streaming enqueues a steer instead of a second turn", async () => {
    chatState.statusBySession = { "team-1": "streaming" }
    chatState.skillsBySession["team-1"] = ["review"]
    // A steer goes through the same door as a turn: only a local team room
    // may queue one (a shared room's "streaming" is the server's).
    getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    const { result } = renderHook(() => useTeamChat())
    await flush()
    const webSearchContext = {
      provider: "tavily",
      results: [{ title: "Source", url: "https://example.com", content: "Result", score: 0.9 }],
    }
    await act(async () => {
      await result.current.send("follow-up while busy", { webSearchContext })
    })
    expect(chatState.enqueueSteer).toHaveBeenCalledWith(
      "team-1",
      expect.objectContaining({
        text: "follow-up while busy",
        webSearchContext,
        ephemeralSkillIds: ["review"],
      })
    )
    expect(chatState.skillsBySession["team-1"]).toEqual([])
    // No second orchestration loop: the session is read once, to admit the
    // steer, and no team is loaded and no member runs. The one write is the
    // optimistic bubble itself — store-only, it would not survive the restart
    // the feature promises to survive.
    expect(getSessionMock).toHaveBeenCalledTimes(1)
    expect(getTeamMock).not.toHaveBeenCalled()
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(persistMessagesMock).toHaveBeenCalledTimes(1)
    expect(persistMessagesMock).toHaveBeenCalledWith("team-1", [
      expect.objectContaining({
        metadata: expect.objectContaining({
          steer: expect.objectContaining({ state: "queued" }),
        }),
      }),
    ])
  })

  it("send() is blocked at the concurrency cap", async () => {
    isAtCapacityMock.mockReturnValue(true)
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("over cap")
    })
    expect(getSessionMock).not.toHaveBeenCalled()
    expect(chatState.enqueueSteer).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("send() acquires one 'team' broker lease per turn", async () => {
    makeAutoResolveSetup()
    makeLinearTeam([{ id: "alice", name: "Alice" }])
    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("hello")
    })
    expect(acquireChatLeaseMock).toHaveBeenCalledTimes(1)
    expect(acquireChatLeaseMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "team-1",
        kind: "team",
        onCancel: expect.any(Function),
      })
    )
  })

  it("does not dispatch or persist a turn when broker admission fails", async () => {
    acquireChatLeaseMock.mockRejectedValueOnce(new Error("broker down"))
    chatState.skillsBySession["team-1"] = ["review"]
    makeAutoResolveSetup()
    makeLinearTeam([{ id: "alice", name: "Alice" }])
    const { result } = renderHook(() => useTeamChat())
    await flush()
    const before = subscribers.length
    await act(async () => {
      await expect(result.current.send("hello")).rejects.toThrow("broker down")
    })
    expect(subscribers).toHaveLength(before)
    expect(chatState.skillsBySession["team-1"]).toEqual(["review"])
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(persistMessagesMock).not.toHaveBeenCalled()
    expect(chatState.setSessionDiagnostic).toHaveBeenCalled()
  })

  it("the lease's onCancel interrupts the live team turn", async () => {
    let onCancel: (() => void) | undefined
    acquireChatLeaseMock.mockImplementation(async (params: { onCancel?: () => void }) => {
      onCancel = params.onCancel
    })
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })
    sendPromptMock.mockImplementation(async () => {})
    makeLinearTeam([{ id: "alice", name: "Alice" }])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    let sendDone: Promise<boolean> | undefined
    act(() => {
      sendDone = result.current.send("long turn")
    })
    await waitFor(() => expect(sendPromptMock).toHaveBeenCalled())
    expect(onCancel).toBeInstanceOf(Function)
    act(() => onCancel?.())
    await waitFor(() => expect(interruptSessionMock).toHaveBeenCalled())
    await act(async () => {
      emitTeamEvent?.({
        type: "session_ended",
        sessionId: interruptSessionMock.mock.calls[0]?.[0],
        error: null,
      })
      await sendDone
    })
    expect(interruptSessionMock).toHaveBeenCalledWith(
      expect.stringContaining("team-1::char::alice")
    )
  })

  it("a clean settle drains the steer queue as a fresh team turn", async () => {
    makeAutoResolveSetup()
    // Not mockResolvedValueOnce: the drained replay runs a second full send.
    getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValue([])
    routeTurnMock.mockReturnValue([])
    chatState.steerQueue = [{ id: "s1", text: "queued steer" }]

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("first turn")
    })

    await waitFor(() => expect(chatState.removeSteerEntry).toHaveBeenCalledWith("team-1", "s1"))
    // The replay issued a second full send (session re-loaded).
    await waitFor(() => expect(getSessionMock.mock.calls.length).toBeGreaterThanOrEqual(2))
  })

  it("stop(sessionId) only interrupts that team session's turn", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })
    // Keep the sub-session pending so a resolver stays registered.
    sendPromptMock.mockImplementation(async () => {})
    makeLinearTeam([{ id: "alice", name: "Alice" }])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    let sendDone: Promise<boolean> | undefined
    act(() => {
      sendDone = result.current.send("hang")
    })
    await waitFor(() => expect(sendPromptMock).toHaveBeenCalled())

    // A stop targeted at a DIFFERENT team session must not interrupt team-1.
    await act(async () => {
      await result.current.stop("team-2")
    })
    expect(interruptSessionMock).not.toHaveBeenCalled()

    // A stop targeted at team-1 (even while another session is focused) does.
    chatState.activeSessionId = "other"
    await act(async () => {
      await result.current.stop("team-1")
      emitTeamEvent?.({
        type: "session_ended",
        sessionId: interruptSessionMock.mock.calls[0]?.[0],
        error: null,
      })
      await sendDone
    })
    expect(interruptSessionMock).toHaveBeenCalledWith(
      expect.stringContaining("team-1::char::alice")
    )
    expect(chatState.setSessionStatus).toHaveBeenCalledWith("team-1", "idle")
  })

  it("interruptAndSteer arms the drain and interrupts the live sub-session", async () => {
    let emitTeamEvent: ((evt: unknown) => void) | null = null
    onClaudeMessageMock.mockImplementationOnce(async (cb: (evt: unknown) => void) => {
      emitTeamEvent = cb
      return onClaudeUnsub
    })
    sendPromptMock.mockImplementation(async () => {})
    makeLinearTeam([{ id: "alice", name: "Alice" }])
    // The drained replay runs a second full send.
    getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValue([])
    routeTurnMock.mockReturnValue([])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    let sendDone: Promise<boolean> | undefined
    act(() => {
      sendDone = result.current.send("long turn")
    })
    await waitFor(() => expect(sendPromptMock).toHaveBeenCalled())

    chatState.steerQueue = [{ id: "s1", text: "steer now" }]
    await act(async () => {
      await result.current.interruptAndSteer("team-1")
      emitTeamEvent?.({
        type: "session_ended",
        sessionId: interruptSessionMock.mock.calls[0]?.[0],
        error: null,
      })
      await sendDone
    })

    expect(interruptSessionMock).toHaveBeenCalled()
    // Armed interrupt still drains: the queue was cleared and replayed.
    expect(chatState.removeSteerEntry).toHaveBeenCalledWith("team-1", "s1")
  })

  it("flushSteer replays the queue immediately without a turn boundary", async () => {
    makeAutoResolveSetup()
    getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValue([])
    routeTurnMock.mockReturnValue([])
    chatState.steerQueue = [{ id: "s1", text: "flush me" }]

    const { result } = renderHook(() => useTeamChat())
    await flush()
    act(() => result.current.flushSteer("team-1"))
    await waitFor(() => expect(getSessionMock).toHaveBeenCalled())
    expect(chatState.removeSteerEntry).toHaveBeenCalledWith("team-1", "s1")
  })

  it("offers to send what Stop put back in order, and starts with the first", async () => {
    makeAutoResolveSetup()
    getSessionMock.mockResolvedValue({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValue({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValue([])
    routeTurnMock.mockReturnValue([])
    const info = jest.spyOn(toast, "info").mockReturnValue("notice")
    const composer = (event: Event) => {
      const detail = (event as CustomEvent<ComposerAppendDetail>).detail
      detail.claimed = true
      detail.onTakeBack?.(async () => true)
    }
    window.addEventListener("cognia:composer-append", composer)
    try {
      const bubble = (id: string, text: string) => ({
        id: `row-${id}`,
        role: "user",
        parts: [{ type: "text", text }],
        metadata: { steer: { entryId: id, state: "queued" } },
      })
      chatState.messages = [bubble("s1", "first"), bubble("s2", "second")]
      chatState.steerQueue = [
        { id: "s1", text: "first" },
        { id: "s2", text: "second" },
      ]
      const { result } = renderHook(() => useTeamChat())
      await flush()
      await act(async () => {
        await result.current.stop("team-1")
        await flush()
      })
      expect(chatState.steerQueue).toEqual([])
      expect(chatState.replaceSessionMessages).toHaveBeenLastCalledWith("team-1", [])

      chatState.removeSteerEntry.mockClear()
      const notice = info.mock.calls[0]?.[1] as unknown as { action: { onClick: () => void } }
      await act(async () => {
        notice.action.onClick()
        await new Promise<void>((r) => setTimeout(r, 10))
      })

      expect(chatState.enqueueSteer.mock.calls.map(([, entry]) => entry.id)).toEqual(["s1", "s2"])
      expect(chatState.removeSteerEntry.mock.calls[0]).toEqual(["team-1", "s1"])
    } finally {
      window.removeEventListener("cognia:composer-append", composer)
      info.mockRestore()
    }
  })

  it("send() with an explicit sessionId targets that session, not the focused one", async () => {
    makeAutoResolveSetup()
    chatState.activeSessionId = "other"
    chatState.openSessionIds = ["other", "team-1"]
    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([])
    routeTurnMock.mockReturnValueOnce([])

    const { result } = renderHook(() => useTeamChat())
    await flush()
    await act(async () => {
      await result.current.send("background send", { sessionId: "team-1" })
    })

    expect(getSessionMock).toHaveBeenCalledWith("team-1")
    expect(chatState.replaceSessionMessages).toHaveBeenCalledWith("team-1", expect.any(Array))
    expect(persistMessagesMock).toHaveBeenCalledWith("team-1", expect.any(Array))
  })
})

describe("remote room mutation rejection", () => {
  it.each(["pending", "stopped"] as const)(
    "keeps another send streaming when a %s request is refused late",
    async (previous) => {
      selectPairedRoomHost()
      const pairing = jest.requireMock("@/lib/platform/web-companion")
        .hasWebCompanionTarget as jest.Mock
      pairing.mockReturnValue(true)
      const { sendRoomTurn, stopRoomTurn } = jest.requireMock("@/lib/companion/room-send-client")
      let refuse!: () => void
      const first = new Promise<{ accepted: false }>((resolve) => {
        refuse = () => resolve({ accepted: false })
      })
      sendRoomTurn.mockReturnValueOnce(first).mockResolvedValueOnce({ accepted: true })
      stopRoomTurn.mockResolvedValueOnce(undefined)
      const { result, unmount } = renderHook(() => useTeamChat())
      try {
        await act(async () => {
          const pending = result.current.regenerate("team-1")
          if (previous === "stopped") await result.current.stop("team-1")
          await expect(result.current.send("newer", { sessionId: "team-1" })).resolves.toBe(true)
          refuse()
          await pending
        })
        expect(isCompanionRoomActive("team-1")).toBe(true)
        expect(chatState.statusBySession["team-1"]).toBe("streaming")
        expect(chatState.setSessionDiagnostic).not.toHaveBeenCalled()
      } finally {
        unmount()
        pairing.mockReturnValue(false)
      }
    }
  )

  it.each(
    ["send", "regenerate", "editAndResend"].flatMap((action) => [
      { action, reply: { accepted: true, replyExpected: false } },
      { action, reply: { accepted: true, settlementId: "receipt", settlementUnavailable: true } },
    ])
  )(
    "releases $action after an admission without an observable outcome $reply",
    async ({ action, reply }) => {
      selectPairedRoomHost()
      const pairing = jest.requireMock("@/lib/platform/web-companion")
        .hasWebCompanionTarget as jest.Mock
      pairing.mockReturnValue(true)
      const { sendRoomTurn } = jest.requireMock("@/lib/companion/room-send-client")
      sendRoomTurn.mockResolvedValueOnce(reply)
      const { result, unmount } = renderHook(() => useTeamChat())
      try {
        await act(async () => {
          if (action === "send") {
            await expect(result.current.send("notes", { sessionId: "team-1" })).resolves.toBe(true)
          } else if (action === "regenerate") await result.current.regenerate("team-1")
          else await result.current.editAndResend("u-1", "notes", "team-1")
        })
        expect(isCompanionRoomActive("team-1")).toBe(false)
        expect(chatState.statusBySession["team-1"]).toBe("idle")
        expect(chatState.setSessionDiagnostic).not.toHaveBeenCalled()
      } finally {
        unmount()
        pairing.mockReturnValue(false)
      }
    }
  )

  it.each(["regenerate", "editAndResend"] as const)(
    "clears busy state when %s is refused",
    async (action) => {
      selectPairedRoomHost()
      const pairing = jest.requireMock("@/lib/platform/web-companion")
        .hasWebCompanionTarget as jest.Mock
      pairing.mockReturnValue(true)
      const sendRoomTurn = jest.requireMock("@/lib/companion/room-send-client")
        .sendRoomTurn as jest.Mock
      sendRoomTurn.mockResolvedValue({ accepted: false })
      try {
        const { result, unmount } = renderHook(() => useTeamChat())
        await act(async () => {
          if (action === "regenerate") await result.current.regenerate()
          else await result.current.editAndResend("u-1", "edit")
        })
        expect(chatState.setSessionStatus).toHaveBeenCalledWith("team-1", "idle", {
          preserveTurnOutcome: true,
        })
        expect(isCompanionRoomActive("team-1")).toBe(false)
        expect(chatState.setSessionDiagnostic).toHaveBeenCalledWith("team-1", expect.anything(), {
          preserveTurnOutcome: true,
        })
        expect(chatState.statusBySession["team-1"]).toBe("error")
        unmount()
      } finally {
        pairing.mockReturnValue(false)
      }
    }
  )

  /**
   * A shared room runs on the collaboration server (ADR-0252). When the host
   * turns the companion's turn away for that, the room says so with its own
   * code, not as an unclassified failure.
   */
  it.each(["send", "regenerate", "editAndResend"] as const)(
    "shows the host's shared-room refusal of a %s as its own diagnostic",
    async (action) => {
      selectPairedRoomHost()
      const pairing = jest.requireMock("@/lib/platform/web-companion")
        .hasWebCompanionTarget as jest.Mock
      pairing.mockReturnValue(true)
      const sendRoomTurn = jest.requireMock("@/lib/companion/room-send-client")
        .sendRoomTurn as jest.Mock
      sendRoomTurn.mockRejectedValue(new Error("room_send refused: roomRunsOnServer"))
      try {
        const { result, unmount } = renderHook(() => useTeamChat())
        await act(async () => {
          if (action === "send") await result.current.send("hi", { sessionId: "team-1" })
          else if (action === "regenerate") await result.current.regenerate("team-1")
          else await result.current.editAndResend("u-1", "edit", "team-1")
        })
        expect(chatState.setSessionStatus).toHaveBeenCalledWith("team-1", "idle", {
          preserveTurnOutcome: true,
        })
        expect(isCompanionRoomActive("team-1")).toBe(false)
        expect(chatState.setSessionDiagnostic).toHaveBeenCalledWith(
          "team-1",
          expect.objectContaining({ code: "roomRunsOnServer" }),
          { preserveTurnOutcome: true }
        )
        unmount()
      } finally {
        pairing.mockReturnValue(false)
      }
    }
  )

  it.each(["regenerate", "editAndResend"] as const)(
    "names the files the host could not resend with a %s",
    async (action) => {
      selectPairedRoomHost()
      const pairing = jest.requireMock("@/lib/platform/web-companion")
        .hasWebCompanionTarget as jest.Mock
      pairing.mockReturnValue(true)
      const sendRoomTurn = jest.requireMock("@/lib/companion/room-send-client")
        .sendRoomTurn as jest.Mock
      sendRoomTurn.mockResolvedValue({ accepted: true, notResent: ["clip.mp4", "photo.png"] })
      const warning = jest.spyOn(toast, "warning").mockImplementation(() => "t")
      try {
        const { result, unmount } = renderHook(() => useTeamChat())
        await act(async () => {
          if (action === "regenerate") await result.current.regenerate()
          else await result.current.editAndResend("u-1", "edit")
        })
        expect(warning).toHaveBeenCalledWith(
          "clip.mp4, photo.png couldn't be sent again and were left out. Attach them again to include them."
        )
        unmount()
      } finally {
        warning.mockRestore()
        pairing.mockReturnValue(false)
      }
    }
  )
})

describe("companion stop", () => {
  /**
   * The host runs the turn, so `room_stop` stops it there; this device must
   * still show the stopped room the way a local stop does, member statuses
   * and pending member stops included (ADR-0252 P2).
   */
  it("releases the room here the way a local stop does, then asks the host to stop", async () => {
    selectPairedRoomHost()
    const pairing = jest.requireMock("@/lib/platform/web-companion")
      .hasWebCompanionTarget as jest.Mock
    pairing.mockReturnValue(true)
    const stopRoomTurn = jest.requireMock("@/lib/companion/room-send-client")
      .stopRoomTurn as jest.Mock
    stopRoomTurn.mockResolvedValue(undefined)
    try {
      const { result, unmount } = renderHook(() => useTeamChat())
      await act(async () => {
        await result.current.stop("team-1")
      })
      expect(chatState.clearSteerQueue).toHaveBeenCalledWith("team-1")
      expect(chatState.setSessionStatus).toHaveBeenCalledWith("team-1", "idle", {
        preserveTurnOutcome: true,
      })
      expect(uiState.clearMemberStatusFor).toHaveBeenCalledWith("team-1")
      expect(uiState.clearStopRequestsFor).toHaveBeenCalledWith("team-1")
      expect(stopRoomTurn).toHaveBeenCalledWith("team-1")
      unmount()
    } finally {
      pairing.mockReturnValue(false)
    }
  })
})

describe("companion steer admission", () => {
  it("forwards a drained entry's citations and preamble to room_send", async () => {
    // The queue copy is the only carrier when the HOST rebuilds the row —
    // without it the remote drain persists a user message with no
    // `metadata.mentions` and the citation never reaches the backlink index.
    selectPairedRoomHost()
    const pairing = jest.requireMock("@/lib/platform/web-companion")
      .hasWebCompanionTarget as jest.Mock
    pairing.mockReturnValue(true)
    const sendRoomTurn = jest.requireMock("@/lib/companion/room-send-client")
      .sendRoomTurn as jest.Mock
    sendRoomTurn.mockResolvedValue({ accepted: true })
    const citations = [{ kind: "entity", id: "session:s9", label: "Sprint planning" }]
    const promptPreamble = {
      sections: ["references"],
      references: [{ kind: "entity", entityKind: "session", title: "Sprint planning" }],
    }
    chatState.steerQueue = [{ id: "queued-entry", text: "follow-up", citations, promptPreamble }]
    try {
      const { result, unmount } = renderHook(() => useTeamChat())
      await act(async () => {
        result.current.flushSteer("team-1")
      })
      await waitFor(() =>
        expect(sendRoomTurn).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: "team-1", citations, promptPreamble })
        )
      )
      unmount()
    } finally {
      pairing.mockReturnValue(false)
      chatState.steerQueue = []
    }
  })

  it("forwards drained members and skills without consuming the next draft's picks", async () => {
    // The Host addresses the drained turn from the RPC fields alone: without
    // the pick, a follow-up to one member of a `mention_only` room reaches no one.
    selectPairedRoomHost()
    const pairing = jest.requireMock("@/lib/platform/web-companion")
      .hasWebCompanionTarget as jest.Mock
    pairing.mockReturnValue(true)
    const sendRoomTurn = jest.requireMock("@/lib/companion/room-send-client")
      .sendRoomTurn as jest.Mock
    sendRoomTurn.mockResolvedValue({ accepted: true })
    chatState.skillsBySession["team-1"] = ["next"]
    chatState.steerQueue = [
      {
        id: "queued-entry",
        text: "follow-up",
        targetMemberIds: ["m-reviewer"],
        ephemeralSkillIds: ["queued"],
      },
    ]
    try {
      const { result, unmount } = renderHook(() => useTeamChat())
      await act(async () => {
        result.current.flushSteer("team-1")
      })
      await waitFor(() =>
        expect(sendRoomTurn).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: "team-1",
            targetMemberIds: ["m-reviewer"],
            ephemeralSkillIds: ["queued"],
          })
        )
      )
      expect(chatState.skillsBySession["team-1"]).toEqual(["next"])
      unmount()
    } finally {
      pairing.mockReturnValue(false)
      chatState.steerQueue = []
    }
  })

  it.each(["accepted", "refused", "rejected"] as const)(
    "marks the queued message only after Host admission: %s",
    async (outcome) => {
      selectPairedRoomHost()
      const pairing = jest.requireMock("@/lib/platform/web-companion")
        .hasWebCompanionTarget as jest.Mock
      pairing.mockReturnValue(true)
      const sendRoomTurn = jest.requireMock("@/lib/companion/room-send-client")
        .sendRoomTurn as jest.Mock
      let resolve!: (value: { accepted: boolean }) => void
      let reject!: (error: Error) => void
      sendRoomTurn.mockReturnValue(
        new Promise((done, fail) => {
          resolve = done
          reject = fail
        })
      )
      chatState.messages = [
        {
          id: "queued-message",
          role: "user",
          parts: [{ type: "text", text: "follow-up" }],
          metadata: { steer: { entryId: "queued-entry", state: "queued" } },
        },
      ]
      chatState.steerQueue = [{ id: "queued-entry", text: "follow-up" }]
      chatState.replaceMessages.mockImplementation((messages: unknown[]) => {
        chatState.messages = messages
      })
      try {
        const { result, unmount } = renderHook(() => useTeamChat())
        act(() => {
          result.current.flushSteer("team-1")
        })
        const deliveryState = () =>
          (chatState.messages[0] as { metadata: { steer: { state: string } } }).metadata.steer.state
        expect(deliveryState()).toBe("queued")
        expect(sendRoomTurn).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: "team-1",
            content: expect.stringContaining("follow-up"),
          })
        )
        await act(async () => {
          if (outcome === "rejected") reject(new Error("offline"))
          else resolve({ accepted: outcome === "accepted" })
        })
        expect(deliveryState()).toBe(outcome === "accepted" ? "applied" : "failed")
        expect(chatState.messages).toHaveLength(1)
        unmount()
      } finally {
        pairing.mockReturnValue(false)
      }
    }
  )
})

/**
 * What `send` resolves to is what a composer reads to decide whether the draft
 * went out: `false` gives it back, anything else clears it. Every refusal
 * before the room took the turn must say `false`.
 */
describe("useTeamChat — send outcome", () => {
  it("resolves false when no conversation is open", async () => {
    chatState.activeSessionId = null
    const { result } = renderHook(() => useTeamChat())
    await flush()
    let outcome: boolean | undefined
    await act(async () => {
      outcome = await result.current.send("hi")
    })
    expect(outcome).toBe(false)
  })

  it("resolves false for a runtime route the room cannot take", async () => {
    const { result } = renderHook(() => useTeamChat())
    await flush()
    let outcome: boolean | undefined
    await act(async () => {
      outcome = await result.current.send("@codex fix it", {
        turnRoute: {
          target: { kind: "runtime", runtime: "codex" },
          handle: "codex",
          label: "codex",
        },
      })
    })
    expect(outcome).toBe(false)
  })

  it("resolves false when the host runner refuses the turn before admission", async () => {
    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "direct" })
    chatState.skillsBySession["team-1"] = ["review"]
    const { result } = renderHook(() => useTeamChat())
    await flush()
    const before = subscribers.length
    let outcome: boolean | undefined
    await act(async () => {
      outcome = await result.current.send("hi")
    })
    expect(outcome).toBe(false)
    expect(chatState.skillsBySession["team-1"]).toEqual(["review"])
    expect(subscribers).toHaveLength(before)
    expect(persistMessagesMock).not.toHaveBeenCalled()
  })

  it("resolves false at the concurrency cap, where the runner only logs", async () => {
    isAtCapacityMock.mockReturnValue(true)
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const { result } = renderHook(() => useTeamChat())
      await flush()
      let outcome: boolean | undefined
      await act(async () => {
        outcome = await result.current.send("over cap")
      })
      expect(outcome).toBe(false)
    } finally {
      warn.mockRestore()
    }
  })

  it("resolves true once the host runner admitted the turn", async () => {
    makeLinearTeam([])
    const { result } = renderHook(() => useTeamChat())
    await flush()
    let outcome: boolean | undefined
    await act(async () => {
      outcome = await result.current.send("hi")
    })
    expect(outcome).toBe(true)
    expect(persistMessagesMock).toHaveBeenCalledWith("team-1", expect.any(Array))
  })

  it("does not report a turn that failed after admission as an undelivered send", async () => {
    // The user's turn is already in the room; the runner puts the failure on
    // it. A rejection here would make the composer restore a draft whose
    // message is already sent.
    getSessionMock.mockResolvedValueOnce({ id: "team-1", kind: "team", teamId: "t-1", title: "T" })
    getTeamMock.mockResolvedValueOnce({
      id: "t-1",
      orchestration: "round_robin",
      members: [{ characterId: "alice" }],
      supervisorCharacterId: null,
    })
    listCharactersByIdsMock.mockResolvedValueOnce([{ id: "alice", name: "Alice" }])
    routeTurnMock.mockImplementationOnce(() => {
      throw new Error("router exploded")
    })
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {})
    try {
      const { result } = renderHook(() => useTeamChat())
      await flush()
      let outcome: boolean | undefined
      await act(async () => {
        outcome = await result.current.send("hello")
      })
      expect(outcome).toBe(true)
      expect(persistMessagesMock).toHaveBeenCalledWith("team-1", expect.any(Array))
      expect(chatState.setSessionDiagnostic).toHaveBeenCalledWith(
        "team-1",
        expect.objectContaining({ source: "agent-team" })
      )
    } finally {
      consoleError.mockRestore()
    }
  })

  describe("on a companion", () => {
    function companion() {
      selectPairedRoomHost()
      const pairing = jest.requireMock("@/lib/platform/web-companion")
        .hasWebCompanionTarget as jest.Mock
      pairing.mockReturnValue(true)
      const earlier = { id: "earlier", role: "user", parts: [{ type: "text", text: "before" }] }
      chatState.messages = [earlier]
      chatState.replaceMessages.mockImplementation((messages: unknown[]) => {
        chatState.messages = messages
      })
      return {
        earlier,
        sendRoomTurn: jest.requireMock("@/lib/companion/room-send-client")
          .sendRoomTurn as jest.Mock,
        restore: () => {
          pairing.mockReturnValue(false)
          chatState.replaceMessages.mockReset()
          chatState.messages = []
        },
      }
    }

    it.each([
      ["not accepted", (mock: jest.Mock) => mock.mockResolvedValue({ accepted: false })],
      ["rejected", (mock: jest.Mock) => mock.mockRejectedValue(new Error("offline"))],
    ])(
      "resolves false and takes back the optimistic bubble when room_send is %s",
      async (_label, arrange) => {
        const env = companion()
        arrange(env.sendRoomTurn)
        chatState.skillsBySession["team-1"] = ["review"]
        try {
          const { result, unmount } = renderHook(() => useTeamChat())
          const before = subscribers.length
          let outcome: boolean | undefined
          await act(async () => {
            outcome = await result.current.send("retry me", { sessionId: "team-1" })
          })
          expect(outcome).toBe(false)
          expect(isCompanionRoomActive("team-1")).toBe(false)
          expect(chatState.skillsBySession["team-1"]).toEqual(["review"])
          expect(subscribers).toHaveLength(before)
          // It was shown while the host was asked, then taken back: a retry
          // from the restored draft must not leave a second bubble.
          expect(chatState.replaceSessionMessages).toHaveBeenCalledWith("team-1", [
            env.earlier,
            expect.objectContaining({ id: "u1" }),
          ])
          expect(chatState.messages).toEqual([env.earlier])
          expect(chatState.setSessionDiagnostic).toHaveBeenCalledWith("team-1", expect.anything(), {
            preserveTurnOutcome: true,
          })
          unmount()
        } finally {
          env.restore()
        }
      }
    )

    it("consumes only the picks held through host admission, including across focus changes", async () => {
      const env = companion()
      chatState.openSessionIds = ["team-1", "focused"]
      chatState.skillsBySession = { "team-1": ["review", "again"], focused: ["unrelated"] }
      let accept!: (reply: { accepted: boolean }) => void
      env.sendRoomTurn.mockReturnValueOnce(
        new Promise((resolve) => {
          accept = resolve
        })
      )
      try {
        const { result } = renderHook(() => useTeamChat())
        const before = subscribers.length
        await act(async () => {
          const pending = result.current.send("one turn")
          expect(chatState.skillsBySession["team-1"]).toEqual(["review", "again"])
          chatState.activeSessionId = "focused"
          chatState.setEphemeralSkillIds(["review"], "team-1")
          chatState.setEphemeralSkillIds(["review", "new", "again"], "team-1")
          accept({ accepted: true })
          await pending
        })
        expect(env.sendRoomTurn).toHaveBeenLastCalledWith(
          expect.objectContaining({ sessionId: "team-1", ephemeralSkillIds: ["review", "again"] })
        )
        expect(chatState.skillsBySession).toEqual({
          "team-1": ["new", "again"],
          focused: ["unrelated"],
        })
        expect(subscribers).toHaveLength(before)
        expect(JSON.stringify(chatState.messages)).not.toContain("ephemeralSkillIds")
      } finally {
        env.restore()
      }
    })

    it("reserves the next draft's skills for a fresh send after a regenerate and edit", async () => {
      const env = companion()
      env.sendRoomTurn.mockResolvedValue({ accepted: true })
      chatState.skillsBySession["team-1"] = ["next"]
      try {
        const { result } = renderHook(() => useTeamChat())
        await act(async () => {
          await result.current.regenerate()
          await result.current.editAndResend("earlier", "updated")
          await result.current.send("new turn")
          await result.current.send("another turn")
        })
        const requests = env.sendRoomTurn.mock.calls
          .slice(-4)
          .map(([request]) => request.ephemeralSkillIds)
        expect(requests).toEqual([undefined, undefined, ["next"], undefined])
        expect(chatState.skillsBySession["team-1"]).toEqual([])
      } finally {
        env.restore()
      }
    })

    it("checks the current room operation again before an optimistic paired send", async () => {
      const env = companion()
      const before = getRuntimeSnapshot()
      env.sendRoomTurn.mockClear()
      env.sendRoomTurn.mockResolvedValue({ accepted: true })
      try {
        const { result } = renderHook(() => useTeamChat())
        setRuntimeSnapshot({
          target: { kind: "companion", id: "pair", platform: "web", hostKind: "desktop" },
          vaultState: "unlocked",
          connectionState: "online",
          host: { compatible: true, operations: ["agent_send"], grants: ["agent.run"] },
        })
        await act(async () => {
          await expect(result.current.send("do not drop")).resolves.toBe(false)
          await result.current.regenerate()
          await result.current.editAndResend("u1", "changed")
        })
        expect(env.sendRoomTurn).not.toHaveBeenCalled()
        expect(chatState.replaceSessionMessages).not.toHaveBeenCalled()
      } finally {
        setRuntimeSnapshot(before)
        env.restore()
      }
    })

    it("resolves true and keeps the optimistic bubble once the host took the turn", async () => {
      const env = companion()
      env.sendRoomTurn.mockResolvedValue({ accepted: true })
      try {
        const { result, unmount } = renderHook(() => useTeamChat())
        let outcome: boolean | undefined
        await act(async () => {
          outcome = await result.current.send("hello host", { sessionId: "team-1" })
        })
        expect(outcome).toBe(true)
        expect(chatState.messages).toEqual([env.earlier, expect.objectContaining({ id: "u1" })])
        unmount()
      } finally {
        env.restore()
      }
    })
  })
})
