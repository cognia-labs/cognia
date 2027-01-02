import { startNewSession } from "./start-session"
import { newThreadRuntimeChoice } from "@/lib/agent/session-runtime-choice"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { deleteSession, getSession } from "@/lib/db/sessions"
import {
  activateAccountDatabase,
  captureDatabaseScope,
  clearAccountDatabaseSelection,
  getDb,
} from "@/lib/db/schema"
import {
  AccountContentCipher,
  activateAccountContentCipher,
  lockAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import { encryptedRuntimeTargetDatabaseName } from "@/lib/runtime/target-registry"
import { commitMessageDelta, listMessages } from "@/lib/db/messages"
import { startSeededSession } from "@/lib/plugin/api/session-seed"
import { createCharacter } from "@/lib/db/characters"
import { useChatStore } from "@/stores/chat"
import { useProjectStore } from "@/stores/project/project-store"
import { useUIStore } from "@/stores/ui"
import { emitSystemBusEvent, SystemEvents } from "@/lib/plugin/messaging/message-bus"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import type { PersonAgentsManifest } from "@/lib/platform/host-feature-manifest"
import { WorkspaceRootMissingError } from "@/lib/workspace/roots"
import { useSettingsStore } from "@/stores/settings"

jest.mock("@/lib/agent/session-runtime-choice", () => {
  const actual = jest.requireActual<typeof import("@/lib/agent/session-runtime-choice")>(
    "@/lib/agent/session-runtime-choice"
  )
  return { ...actual, newThreadRuntimeChoice: jest.fn(actual.newThreadRuntimeChoice) }
})

jest.mock("@/lib/plugin/messaging/message-bus", () => ({
  emitSystemBusEvent: jest.fn(),
  SystemEvents: { SESSION_CREATED: "session:created" },
}))

// An ES module namespace is non-configurable, so `jest.spyOn` cannot replace an
// export on it. `mock`-prefixed so the hoisted factory may close over it.
const mockLoadDeclaredWorkspace = jest.fn(async () => null as unknown)
jest.mock("@/lib/workspace/repo-declared", () => ({
  ...jest.requireActual("@/lib/workspace/repo-declared"),
  loadDeclaredWorkspace: (...args: unknown[]) => mockLoadDeclaredWorkspace(...(args as [])),
}))

const mockEnsureDefaultWorkspace = jest.fn(async () => ({
  kind: "unavailable" as const,
  reason: "no-local-filesystem" as const,
}))
jest.mock("@/lib/workspace/ensure-default-workspace", () => ({
  ensureDefaultWorkspace: (...args: unknown[]) => mockEnsureDefaultWorkspace(...(args as [])),
  defaultEnsureDefaultWorkspaceDeps: () => ({}),
}))

const mockDispatchDiagnostic = jest.fn()
jest.mock("@/lib/diagnostics/bus", () => ({
  dispatchDiagnostic: (...args: unknown[]) => mockDispatchDiagnostic(...(args as [])),
}))

// Only the one predicate is replaced. jsdom is a plain browser with no
// companion target, so left real it would answer "standalone" for every test.
const mockIsStandaloneChatMode = jest.fn(() => false)
jest.mock("@/lib/runtime/standalone-mode", () => ({
  ...jest.requireActual("@/lib/runtime/standalone-mode"),
  isStandaloneChatMode: () => mockIsStandaloneChatMode(),
}))

// The paired-Host create is unit-tested in its own module; here only its
// placement (after attribution, before activation) and a refusal's rollback.
const mockCreateOnHost = jest.fn(async (..._args: unknown[]) => "local" as string)
jest.mock("@/lib/chat/host-session-create", () => ({
  ...jest.requireActual("@/lib/chat/host-session-create"),
  createSessionOnPairedHost: (...args: unknown[]) => mockCreateOnHost(...args),
}))

const emitMock = emitSystemBusEvent as jest.MockedFunction<typeof emitSystemBusEvent>

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  jest.restoreAllMocks()
  await dbFixture.restore()
  emitMock.mockClear()
  mockDispatchDiagnostic.mockClear()
  mockCreateOnHost.mockReset().mockResolvedValue("local")
  mockIsStandaloneChatMode.mockReset().mockReturnValue(false)
  mockLoadDeclaredWorkspace.mockReset().mockResolvedValue(null)
  mockEnsureDefaultWorkspace
    .mockReset()
    .mockResolvedValue({ kind: "unavailable", reason: "no-local-filesystem" })
  useChatStore.getState().clear()
  useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
  __resetRuntimeSnapshotForTesting()
})

afterAll(dbFixture.dispose)

describe("startNewSession", () => {
  it("writes nothing for a caller whose account is no longer the active one", async () => {
    const before = await getDb().sessions.count()
    const scope = {
      ...captureDatabaseScope(),
      assertActive: () => {
        throw new Error("another account")
      },
    }
    await expect(startNewSession({ title: "Call", scope })).rejects.toThrow("another account")
    await expect(getDb().sessions.count()).resolves.toBe(before)
  })

  it.each([
    "choosing defaults",
    "selecting a runtime",
    "preparing a workspace",
    "creating on the host",
  ])("does not carry a new chat into the next account after switching while %s", async (step) => {
    const account = "second-chat-owner"
    const target = "web-standalone"
    const cipher = await AccountContentCipher.createForTesting(
      account,
      encryptedRuntimeTargetDatabaseName(account, target)
    )
    const changeAccount = () => {
      activateAccountDatabase(account, target)
      activateAccountContentCipher(cipher)
    }
    if (step === "selecting a runtime") {
      const choice = await newThreadRuntimeChoice("first-project")
      jest.mocked(newThreadRuntimeChoice).mockImplementationOnce(async () => {
        changeAccount()
        return choice
      })
    }
    if (step === "preparing a workspace") {
      mockEnsureDefaultWorkspace.mockImplementationOnce(async () => {
        changeAccount()
        return { kind: "unavailable", reason: "no-local-filesystem" }
      })
    }
    if (step === "creating on the host") {
      mockCreateOnHost.mockImplementationOnce(async () => {
        changeAccount()
        return "created"
      })
    }
    const before = getDb()
    try {
      const starting = startNewSession({ title: "My draft", projectId: "first-project" })
      if (step === "choosing defaults") changeAccount()
      const result = await Promise.allSettled([starting])
      expect(getDb().name).not.toBe(before.name)
      expect(await getDb().sessions.count()).toBe(0)
      expect(useChatStore.getState().activeSessionId).toBeNull()
      expect(emitMock).not.toHaveBeenCalled()
      expect(mockCreateOnHost).toHaveBeenCalledTimes(step === "creating on the host" ? 1 : 0)
      expect(result).toMatchObject([
        { status: "rejected", reason: { name: "DatabaseScopeChangedError" } },
      ])
    } finally {
      if (getDb().name !== before.name) await getDb().delete()
      lockAccountContentCipher()
      clearAccountDatabaseSelection()
    }
  })

  it("does not hand the caller's account to the row", async () => {
    const session = await startNewSession({ title: "Call", scope: captureDatabaseScope() })
    await expect(getSession(session.id)).resolves.not.toHaveProperty("scope")
  })

  it("includes the plugin seed before activation and preserves replies appended on session.created", async () => {
    const snapshots: Promise<unknown>[] = []
    const stop = useChatStore.subscribe((state, previous) => {
      if (state.activeSessionId && state.activeSessionId !== previous.activeSessionId)
        snapshots.push(listMessages(state.activeSessionId))
    })
    let reply: Promise<void> | undefined
    emitMock.mockImplementationOnce((_topic, payload) => {
      const { sessionId } = payload as { sessionId: string }
      reply = commitMessageDelta(sessionId, {
        upserts: [{ id: "person", role: "user", parts: [{ type: "text", text: "My own text" }] }],
      })
    })
    try {
      const { sessionId } = await startSeededSession({
        title: "Writer",
        seedUserMessage: "Plugin topic",
      })
      await reply
      expect(snapshots).toHaveLength(1)
      await expect(snapshots[0]).resolves.toMatchObject([
        {
          metadata: { automatedTurn: { producer: "plugin" } },
          parts: [{ type: "text", text: "Plugin topic" }],
        },
      ])
      const rows = await listMessages(sessionId)
      expect(rows).toHaveLength(2)
      expect(rows).toContainEqual(expect.objectContaining({ id: "person" }))
      expect((await getSession(sessionId))?.transcriptRevision).toBe(2)
    } finally {
      stop()
    }
  })

  it("does not expose or provision a half-created chat when a seed write fails", async () => {
    const db = getDb()
    const before = await db.sessions.count()
    useUIStore.setState({ pendingConversationReveal: null })
    const fail = () => {
      throw new Error("cannot save first message")
    }
    db.messages.hook("creating", fail)
    try {
      await expect(
        startSeededSession({ title: "Writer", seedUserMessage: "Plugin topic" })
      ).rejects.toThrow("cannot save first message")
      expect(await db.sessions.count()).toBe(before)
      expect(useChatStore.getState().activeSessionId).toBeNull()
      expect(useUIStore.getState().pendingConversationReveal).toBeNull()
      expect(emitMock).not.toHaveBeenCalled()
      expect(mockCreateOnHost).not.toHaveBeenCalled()
    } finally {
      db.messages.hook("creating").unsubscribe(fail)
    }
  })

  it("persists a programmatic caller's creator marker", async () => {
    const session = await startNewSession({
      title: "Machine-started",
      programmaticCreator: "plugin-seed",
    })
    expect((await getSession(session.id))?.programmaticCreator).toBe("plugin-seed")
  })

  it("persists the session and makes it the active one", async () => {
    const session = await startNewSession()

    await expect(getSession(session.id)).resolves.toMatchObject({ id: session.id })
    expect(useChatStore.getState().activeSessionId).toBe(session.id)
  })

  it("creates the conversation on a paired Host before showing it", async () => {
    let activeWhenCreated: string | null | undefined
    mockCreateOnHost.mockImplementation(async () => {
      activeWhenCreated = useChatStore.getState().activeSessionId
      return "host"
    })

    const session = await startNewSession({ title: "Plan the launch", characterId: "c_ada" })

    expect(mockCreateOnHost).toHaveBeenCalledWith(
      expect.objectContaining({ id: session.id, characterId: "c_ada" }),
      { title: "Plan the launch" }
    )
    expect(activeWhenCreated).not.toBe(session.id)
    expect(useChatStore.getState().activeSessionId).toBe(session.id)
  })

  it("creates nothing anywhere when the paired Host refuses the conversation", async () => {
    const { HostSessionRefusedError } = jest.requireActual("@/lib/chat/host-session-create")
    let createdId = ""
    mockCreateOnHost.mockImplementation(async (...args: unknown[]) => {
      createdId = (args[0] as { id: string }).id
      throw new HostSessionRefusedError("host_state_project_not_found")
    })

    await expect(startNewSession()).rejects.toMatchObject({
      code: "host_state_project_not_found",
    })

    await expect(getSession(createdId)).resolves.toBeUndefined()
    expect(useChatStore.getState().activeSessionId).not.toBe(createdId)
    expect(emitMock).not.toHaveBeenCalledWith(SystemEvents.SESSION_CREATED, expect.anything())
    expect(mockDispatchDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ code: "hostSessionRefused" }),
      undefined,
      { hostOrigin: "background-service" }
    )
  })

  it("retries an unqueued seeded chat in place after outbox exhaustion, keeping edits and later work", async () => {
    const db = getDb()
    const before = await db.sessions.count()
    const seed = { title: "Writer", seedUserMessage: "Plugin topic" }
    const full = new Error("host_state_outbox_full")
    mockCreateOnHost.mockImplementationOnce(async (value, options) => {
      const { id } = value as { id: string }
      const [first] = await listMessages(id)
      await commitMessageDelta(id, {
        upserts: [{ ...first, parts: [{ type: "text", text: "Edited seed" }] }],
      })
      ;(options as { onOutboxFull?: () => void }).onOutboxFull?.()
      throw full
    })
    await expect(startSeededSession(seed)).rejects.toBe(full)
    const failedId = (mockCreateOnHost.mock.calls[0][0] as { id: string }).id
    expect(await db.sessions.get(failedId)).toBeDefined()
    expect(await listMessages(failedId)).toMatchObject([{ parts: [{ text: "Edited seed" }] }])
    expect(emitMock).not.toHaveBeenCalled()
    expect(useChatStore.getState().activeSessionId).toBeNull()
    await commitMessageDelta(failedId, {
      upserts: [
        {
          id: "person",
          role: "user",
          parts: [{ type: "text", text: "Additional content" }],
        },
      ],
    })
    const { sessionId } = await startSeededSession(seed)
    expect(sessionId).toBe(failedId)
    expect(mockCreateOnHost).toHaveBeenCalledTimes(2)
    expect(mockCreateOnHost.mock.calls[1][0]).toMatchObject({ id: failedId })
    expect(await db.sessions.count()).toBe(before + 1)
    const messages = await listMessages(sessionId)
    expect(messages).toHaveLength(2)
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ parts: [{ type: "text", text: "Edited seed" }] }),
        expect.objectContaining({ id: "person" }),
      ])
    )
    expect(useChatStore.getState().activeSessionId).toBe(sessionId)
    expect(emitMock).toHaveBeenCalledTimes(1)
    const next = await startSeededSession(seed)
    expect(next.sessionId).not.toBe(failedId)
  })

  it("separates outbox retries by request and project, and respects deletion", async () => {
    const full = new Error("host_state_outbox_full")
    const seed = { title: "Writer", projectId: "p1", seedUserMessage: "Plugin topic" }
    mockCreateOnHost.mockImplementationOnce(async (_value, options) => {
      ;(options as { onOutboxFull?: () => void }).onOutboxFull?.()
      throw full
    })
    await expect(startSeededSession(seed)).rejects.toBe(full)
    const { id } = mockCreateOnHost.mock.calls[0][0] as { id: string }
    expect((await startSeededSession(seed, "other-plugin")).sessionId).not.toBe(id)
    expect((await startSeededSession({ ...seed, projectId: "p2" })).sessionId).not.toBe(id)
    expect((await startSeededSession({ ...seed, seedUserMessage: "Other" })).sessionId).not.toBe(id)
    await deleteSession(id)
    expect((await startSeededSession(seed)).sessionId).not.toBe(id)
    expect(await getSession(id)).toBeUndefined()
  })

  it.each(["host_state_outbox_full", "settlement unknown"])(
    "keeps user changes made while awaiting a seeded Host submission on %s",
    async (reason) => {
      const failure = new Error(reason)
      mockCreateOnHost.mockImplementationOnce(async (value) => {
        await commitMessageDelta((value as { id: string }).id, {
          upserts: [
            { id: "person", role: "user", parts: [{ type: "text", text: "Additional content" }] },
          ],
        })
        throw failure
      })
      await expect(startSeededSession({ seedUserMessage: "Plugin topic" })).rejects.toBe(failure)
      const { id } = mockCreateOnHost.mock.calls[0][0] as { id: string }
      expect(await getSession(id)).toBeDefined()
      const messages = await listMessages(id)
      expect(messages).toHaveLength(2)
      expect(messages).toContainEqual(expect.objectContaining({ id: "person" }))
    }
  )

  it("lets a failure that is not the Host's answer propagate untouched", async () => {
    mockCreateOnHost.mockRejectedValue(new Error("host_state_outbox_full"))
    await expect(startNewSession()).rejects.toThrow("host_state_outbox_full")
    expect(mockDispatchDiagnostic).not.toHaveBeenCalledWith(
      expect.objectContaining({ code: "hostSessionRefused" }),
      undefined,
      { hostOrigin: "background-service" }
    )
  })

  describe("on an org member's shared Host", () => {
    const personAgents: PersonAgentsManifest = {
      allowedAgents: [{ runtimeId: "claude-agent-acp", available: true, providers: ["deepseek"] }],
      defaultAgent: null,
      execution: "sandboxed",
      models: { deepseek: ["ark-deepseek-v4.1-flash", "ark-deepseek-pro"] },
      usage: null,
    }
    const member = (agents: PersonAgentsManifest = personAgents) =>
      setRuntimeSnapshot({
        target: null,
        vaultState: "unlocked",
        connectionState: "online",
        host: {
          compatible: true,
          operations: ["host_state_submit"],
          grants: [],
          personPartition: true,
          personAgents: agents,
        },
      })
    const settings = (defaultModel: string, defaultProvider: string) =>
      useSettingsStore.setState((state) => ({
        settings: { ...state.settings!, defaultModel, defaultProvider },
      }))

    it("p6g starts a conversation on a model the org serves, seeded onto the Host", async () => {
      member()
      settings("claude-sonnet-4-5", "anthropic")
      const session = await startNewSession()

      await expect(getSession(session.id)).resolves.toMatchObject({
        model: "ark-deepseek-v4.1-flash",
        providerOverride: "deepseek",
      })
      expect(mockCreateOnHost).toHaveBeenCalledWith(
        expect.objectContaining({ model: "ark-deepseek-v4.1-flash", providerOverride: "deepseek" }),
        expect.anything()
      )
    })

    it("p6g keeps the app default when the org serves it", async () => {
      member()
      settings("ark-deepseek-pro", "deepseek")
      const session = await startNewSession()
      await expect(getSession(session.id)).resolves.toMatchObject({
        model: "ark-deepseek-pro",
        providerOverride: "deepseek",
      })
    })

    it("p6g leaves an explicit pick and a Host serving nothing alone", async () => {
      member()
      settings("claude-sonnet-4-5", "anthropic")
      const picked = await startNewSession({
        agentRuntimeId: "claude-agent-acp",
        providerOverride: "deepseek",
        model: "ark-deepseek-pro",
      })
      await expect(getSession(picked.id)).resolves.toMatchObject({ model: "ark-deepseek-pro" })

      member({ ...personAgents, models: {} })
      const unserved = await startNewSession()
      expect((await getSession(unserved.id))?.providerOverride).toBeUndefined()
    })

    it("puts the model picked on the welcome over the org's default", async () => {
      member()
      settings("claude-sonnet-4-5", "anthropic")
      const session = await startNewSession({
        draft: { model: "ark-deepseek-pro", providerOverride: "deepseek" },
      })
      await expect(getSession(session.id)).resolves.toMatchObject({
        model: "ark-deepseek-pro",
        providerOverride: "deepseek",
      })
    })
  })

  it("announces the new session on the plugin bus", async () => {
    const session = await startNewSession()

    expect(emitMock).toHaveBeenCalledWith(SystemEvents.SESSION_CREATED, {
      sessionId: session.id,
    })
  })

  it("leaves the user where they are when the caller has nobody to move", async () => {
    // A workflow step at 3am, or a run on the cloud brain where there is no UI
    // at all. The row and its announcement still happen, so a conversation a
    // machine started is the same kind of object as one a person started.
    useChatStore.getState().clear()
    useUIStore.setState({ pendingConversationReveal: null })

    const session = await startNewSession({ activate: false })

    await expect(getSession(session.id)).resolves.toMatchObject({ id: session.id })
    expect(useChatStore.getState().activeSessionId).not.toBe(session.id)
    expect(useUIStore.getState().pendingConversationReveal).toBeNull()
    expect(emitMock).toHaveBeenCalledWith(SystemEvents.SESSION_CREATED, {
      sessionId: session.id,
    })
  })

  it("asks the conversation list to reveal the new row", async () => {
    // The list's narrowing state is persisted (archived view, a search, a quick
    // filter), so a new conversation can be created, selected and invisible.
    useUIStore.setState({ pendingConversationReveal: null })
    const session = await startNewSession()

    expect(useUIStore.getState().pendingConversationReveal).toBe(session.id)
  })

  it("seeds the session from the caller's input", async () => {
    const session = await startNewSession({
      title: "Chat with Ada",
      kind: "direct",
      characterId: "c_ada",
      engineSession: {
        engine: "claude-agent-sdk",
        nativeId: "sdk-ada",
        storage: { backend: "host-sqlite", workspace: "/original" },
      },
    })

    expect(session).toMatchObject({
      title: "Chat with Ada",
      kind: "direct",
      characterId: "c_ada",
      engineSession: {
        engine: "claude-agent-sdk",
        nativeId: "sdk-ada",
        storage: { backend: "host-sqlite", workspace: "/original" },
      },
    })
  })

  describe("the welcome's draft (ADR-0270 §7)", () => {
    it("stages the welcome's one-turn skills on the new conversation without saving them", async () => {
      const session = await startNewSession({ draft: { ephemeralSkillIds: ["verify"] } })
      expect(useChatStore.getState().sessions[session.id].ephemeralSkillIds).toEqual(["verify"])
      expect(useChatStore.getState().ephemeralSkillIds).toEqual(["verify"])
      expect(session).not.toHaveProperty("ephemeralSkillIds")
      await expect(getSession(session.id)).resolves.not.toHaveProperty("ephemeralSkillIds")
      useChatStore.getState().clearEphemeralSkillIds(session.id)
      expect(useChatStore.getState().ephemeralSkillIds).toEqual([])
    })

    it("writes the welcome's picks onto the new row", async () => {
      const session = await startNewSession({
        draft: {
          model: "claude-opus-5-5",
          providerOverride: "anthropic",
          thinkingLevel: "high",
          permissionMode: "plan",
          runtimeRef: { kind: "external", agentId: "codex" },
          composition: { presetId: "minimal" },
          externalAgentModels: { codex: { kind: "native", modelId: "gpt-6.1-sol" } },
        },
      })

      expect(session).toMatchObject({
        model: "claude-opus-5-5",
        providerOverride: "anthropic",
        thinkingLevel: "high",
        effort: "high",
        permissionMode: "plan",
        runtimeRef: { kind: "external", agentId: "codex" },
        composition: { presetId: "minimal" },
        externalAgentModels: { codex: { kind: "native", modelId: "gpt-6.1-sol" } },
      })
      await expect(getSession(session.id)).resolves.toMatchObject({
        model: "claude-opus-5-5",
        providerOverride: "anthropic",
        permissionMode: "plan",
        runtimeRef: { kind: "external", agentId: "codex" },
        composition: { presetId: "minimal" },
      })
    })

    it("lets a caller's own lane and composition win over the draft", async () => {
      const session = await startNewSession({
        runtimeRef: { kind: "external", agentId: "claude" },
        composition: { presetId: "full" },
        draft: {
          runtimeRef: { kind: "external", agentId: "codex" },
          composition: { presetId: "minimal" },
        },
      })

      expect(session).toMatchObject({
        runtimeRef: { kind: "external", agentId: "claude" },
        composition: { presetId: "full" },
      })
    })

    it("starts as the draft's agent only when the caller names no executor", async () => {
      const plain = await startNewSession({ draft: { characterId: "c_ada" } })
      expect(plain.characterId).toBe("c_ada")

      const team = await startNewSession({ teamId: "t_ship", draft: { characterId: "c_ada" } })
      expect(team.characterId).toBeUndefined()

      const squad = await startNewSession({ squadId: "sq_ship", draft: { characterId: "c_ada" } })
      expect(squad.characterId).toBeUndefined()
    })
  })

  it("p6g hands an org member's agent, provider and model to the paired Host", async () => {
    mockCreateOnHost.mockResolvedValue("host")
    const session = await startNewSession({
      agentRuntimeId: "claude-agent-acp",
      providerOverride: "deepseek",
      model: "ark-deepseek-v4.1-flash",
    })
    expect(session).toMatchObject({
      agentRuntimeId: "claude-agent-acp",
      providerOverride: "deepseek",
      model: "ark-deepseek-v4.1-flash",
    })
    expect(mockCreateOnHost).toHaveBeenCalledWith(
      expect.objectContaining({ id: session.id, agentRuntimeId: "claude-agent-acp" }),
      expect.anything()
    )
  })

  it("seeds all three identity columns, executor included", async () => {
    // `squadId` is the executor axis (ADR-0140) and was absent from the seed,
    // so "start a conversation configured like that one" could name the persona
    // and the conversation shape but never what it actually runs on.
    const session = await startNewSession({
      title: "Ship it",
      characterId: "c_reviewer",
      squadId: "sq_release",
    })

    expect(session).toMatchObject({ characterId: "c_reviewer", squadId: "sq_release" })
    await expect(getSession(session.id)).resolves.toMatchObject({ squadId: "sq_release" })
  })

  it("files the conversation in an explicitly named workspace, over the active one", async () => {
    const addSessionToProject = jest.fn()
    jest.spyOn(useProjectStore, "getState").mockReturnValue({
      ...useProjectStore.getState(),
      activeProjectId: "p_active",
      addSessionToProject,
    } as ReturnType<typeof useProjectStore.getState>)

    const session = await startNewSession({ title: "Elsewhere", projectId: "p_named" })

    expect(session.projectId).toBe("p_named")
    expect(addSessionToProject).toHaveBeenCalledWith("p_named", session.id)
  })

  it("links the session to the active workspace", async () => {
    const addSessionToProject = jest.fn()
    jest.spyOn(useProjectStore, "getState").mockReturnValue({
      ...useProjectStore.getState(),
      activeProjectId: "p_1",
      addSessionToProject,
    } as ReturnType<typeof useProjectStore.getState>)

    const session = await startNewSession()

    expect(addSessionToProject).toHaveBeenCalledWith("p_1", session.id)
  })

  it("starts a person's plain new chat as the workspace's default agent", async () => {
    const agent = await createCharacter({ name: "Reviewer", systemPrompt: "Review." })
    const withDefault = {
      ...useProjectStore.getState(),
      activeProjectId: "p_1",
      projects: [{ id: "p_1", name: "Repo", roots: [], defaultCharacterId: agent.id }],
      addSessionToProject: jest.fn(),
    } as unknown as ReturnType<typeof useProjectStore.getState>
    jest.spyOn(useProjectStore, "getState").mockReturnValue(withDefault)

    const plain = await startNewSession()
    expect(plain.characterId).toBe(agent.id)

    // A named agent and a start nobody clicked keep their own choice.
    const named = await startNewSession({ characterId: "c_other" })
    expect(named.characterId).toBe("c_other")
    const automated = await startNewSession({ activate: false })
    expect(automated.characterId).toBeUndefined()
  })

  it("opens the chat without the default when that agent is gone", async () => {
    jest.spyOn(useProjectStore, "getState").mockReturnValue({
      ...useProjectStore.getState(),
      activeProjectId: "p_1",
      projects: [{ id: "p_1", name: "Repo", roots: [], defaultCharacterId: "char_deleted" }],
      addSessionToProject: jest.fn(),
    } as unknown as ReturnType<typeof useProjectStore.getState>)

    const session = await startNewSession()
    expect(session.characterId).toBeUndefined()
  })

  it("creates Quick Chat as a normal persisted task with project defaults", async () => {
    const project = {
      id: "p_quick",
      name: "Quick",
      roots: [{ id: "root-1", path: "/repo", isPrimary: true }],
      knowledgeBase: [],
      sessionIds: [],
      sessionCount: 0,
      messageCount: 0,
      isArchived: false,
      pinned: true,
      defaultEnvironmentId: "env-1",
      createdAt: new Date(),
      updatedAt: new Date(),
      lastAccessedAt: new Date(),
    }
    jest.spyOn(useProjectStore, "getState").mockReturnValue({
      ...useProjectStore.getState(),
      projects: [project],
      activeProjectId: project.id,
      addSessionToProject: jest.fn(),
    } as ReturnType<typeof useProjectStore.getState>)

    const session = await startNewSession()

    // Nothing chose a worktree, so the conversation runs in the checkout.
    expect(session.executionContext).toEqual(
      expect.objectContaining({
        location: "local",
        execution: expect.objectContaining({ mode: "local" }),
        workspaceBinding: { kind: "project", projectId: "p_quick" },
        projectRoot: "/repo",
        taskWorkspace: expect.objectContaining({ workspaceKey: session.id }),
      })
    )
    await expect(getSession(session.id)).resolves.toMatchObject({
      executionContext: session.executionContext,
    })
  })

  it("remembers an explicit Local or Worktree choice on the active Project", async () => {
    const updateProject = jest.fn()
    jest.spyOn(useProjectStore, "getState").mockReturnValue({
      ...useProjectStore.getState(),
      activeProjectId: "p_1",
      addSessionToProject: jest.fn(),
      updateProject,
    } as ReturnType<typeof useProjectStore.getState>)

    await startNewSession({
      executionContext: {
        location: "local",
        projectId: "p_1",
        projectRoot: "/repo",
        taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-1" },
      },
    })

    expect(updateProject).toHaveBeenCalledWith("p_1", { defaultExecutionLocation: "local" })
  })

  it("creates a new chat from the picker location and base, then remembers the choice", async () => {
    const updateProject = jest.fn()
    const project = {
      id: "p_picker",
      name: "Picker",
      roots: [{ id: "root-1", path: "/repo", isPrimary: true }],
      knowledgeBase: [],
      sessionIds: [],
      sessionCount: 0,
      messageCount: 0,
      isArchived: false,
      pinned: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastAccessedAt: new Date(),
    }
    jest.spyOn(useProjectStore, "getState").mockReturnValue({
      ...useProjectStore.getState(),
      projects: [project],
      activeProjectId: project.id,
      addSessionToProject: jest.fn(),
      updateProject,
    } as ReturnType<typeof useProjectStore.getState>)

    const session = await startNewSession({
      executionLocation: "managedWorktree",
      executionBase: { kind: "remoteDefault" },
    })

    expect(session.executionContext).toMatchObject({
      location: "managedWorktree",
      execution: { mode: "managed", base: { kind: "remoteDefault" } },
    })
    expect(updateProject).toHaveBeenCalledWith(project.id, {
      defaultExecutionLocation: "managedWorktree",
    })
  })

  it("keeps the workspace defaults untouched when rememberChoice is false", async () => {
    const updateProject = jest.fn()
    const project = {
      id: "p_thread",
      name: "Thread host",
      roots: [{ id: "root-1", path: "/repo", isPrimary: true }],
      knowledgeBase: [],
      sessionIds: [],
      sessionCount: 0,
      messageCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastAccessedAt: new Date(),
    }
    jest.spyOn(useProjectStore, "getState").mockReturnValue({
      ...useProjectStore.getState(),
      projects: [project],
      activeProjectId: project.id,
      addSessionToProject: jest.fn(),
      updateProject,
    } as ReturnType<typeof useProjectStore.getState>)

    const session = await startNewSession({
      executionLocation: "managedWorktree",
      executionBase: { kind: "localHead" },
      environment: { kind: "none" },
      rememberChoice: false,
      activate: false,
    })

    expect(session.executionContext).toMatchObject({ location: "managedWorktree" })
    expect(updateProject).not.toHaveBeenCalled()
    expect(session).not.toHaveProperty("rememberChoice")
  })

  it("binds a per-chat environment, root and worktree name into the context", async () => {
    const updateProject = jest.fn()
    const project = {
      id: "p_ctx",
      name: "Ctx",
      roots: [
        { id: "root-1", path: "/repo/app", isPrimary: true },
        { id: "root-2", path: "/repo/api" },
      ],
      knowledgeBase: [],
      sessionIds: [],
      sessionCount: 0,
      messageCount: 0,
      isArchived: false,
      pinned: true,
      defaultEnvironmentId: "env-default",
      createdAt: new Date(),
      updatedAt: new Date(),
      lastAccessedAt: new Date(),
    }
    jest.spyOn(useProjectStore, "getState").mockReturnValue({
      ...useProjectStore.getState(),
      projects: [project],
      activeProjectId: project.id,
      addSessionToProject: jest.fn(),
      updateProject,
    } as ReturnType<typeof useProjectStore.getState>)

    const session = await startNewSession({
      executionLocation: "managedWorktree",
      environment: { kind: "environment", environmentId: "env-picked" },
      rootId: "root-2",
      worktreeName: "feat/login",
    })

    expect(session.executionContext).toMatchObject({
      location: "managedWorktree",
      environment: { kind: "environment", environmentId: "env-picked" },
      rootId: "root-2",
      projectRoot: "/repo/api",
      requestedWorktreeName: "feat/login",
      execution: expect.objectContaining({
        roots: [expect.objectContaining({ logicalRootId: "root-2", aliasPath: "/repo/api" })],
      }),
    })
    // The location is remembered. Which environment is the default is decided
    // where the environments are edited, not by one conversation's pick.
    expect(updateProject).toHaveBeenCalledWith(project.id, {
      defaultExecutionLocation: "managedWorktree",
    })
  })

  it("keeps an explicit none apart from the default, which it leaves alone", async () => {
    const updateProject = jest.fn()
    const project = {
      id: "p_envclear",
      name: "EnvClear",
      roots: [{ id: "root-1", path: "/repo", isPrimary: true }],
      knowledgeBase: [],
      sessionIds: [],
      sessionCount: 0,
      messageCount: 0,
      isArchived: false,
      pinned: true,
      defaultEnvironmentId: "env-default",
      createdAt: new Date(),
      updatedAt: new Date(),
      lastAccessedAt: new Date(),
    }
    jest.spyOn(useProjectStore, "getState").mockReturnValue({
      ...useProjectStore.getState(),
      projects: [project],
      activeProjectId: project.id,
      addSessionToProject: jest.fn(),
      updateProject,
    } as ReturnType<typeof useProjectStore.getState>)

    const session = await startNewSession({ environment: { kind: "none" } })

    expect(session.executionContext?.environment).toEqual({ kind: "none" })
    expect(updateProject).not.toHaveBeenCalled()
  })

  it.each([
    ["on this device", undefined],
    ["on a Host", { compatible: true, operations: ["host_state_submit"] }],
  ])("refuses a root that left the workspace before writing anything, %s", async (_where, host) => {
    setRuntimeSnapshot({
      target: null,
      vaultState: "unavailable",
      connectionState: "offline",
      host,
    })
    const project = {
      id: "p_rootfb",
      name: "RootFb",
      roots: [{ id: "root-1", path: "/repo", isPrimary: true }],
    }
    jest.spyOn(useProjectStore, "getState").mockReturnValue({
      ...useProjectStore.getState(),
      loaded: true,
      projects: [project],
      activeProjectId: project.id,
    } as unknown as ReturnType<typeof useProjectStore.getState>)
    const sessions = (await import("@/lib/db/schema")).getDb().sessions
    const before = await sessions.count()

    await expect(
      startNewSession({ executionLocation: "local", rootId: "removed-root" })
    ).rejects.toThrow(WorkspaceRootMissingError)

    expect(mockCreateOnHost).not.toHaveBeenCalled()
    expect(await sessions.count()).toBe(before)
  })

  it("drops the worktree name for local execution", async () => {
    const project = {
      id: "p_namelocal",
      name: "NameLocal",
      roots: [{ id: "root-1", path: "/repo", isPrimary: true }],
      knowledgeBase: [],
      sessionIds: [],
      sessionCount: 0,
      messageCount: 0,
      isArchived: false,
      pinned: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastAccessedAt: new Date(),
    }
    jest.spyOn(useProjectStore, "getState").mockReturnValue({
      ...useProjectStore.getState(),
      projects: [project],
      activeProjectId: project.id,
      addSessionToProject: jest.fn(),
      updateProject: jest.fn(),
    } as ReturnType<typeof useProjectStore.getState>)

    const session = await startNewSession({
      executionLocation: "local",
      worktreeName: "feat/x",
    })

    expect(session.executionContext?.requestedWorktreeName).toBeUndefined()
  })

  describe("what the repository declares", () => {
    const project = {
      id: "p_declared",
      name: "Declared",
      roots: [{ id: "root-1", path: "/repo", isPrimary: true }],
      knowledgeBase: [],
      sessionIds: [],
      sessionCount: 0,
      messageCount: 0,
      isArchived: false,
      pinned: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastAccessedAt: new Date(),
    }

    function mountProject(over: Record<string, unknown> = {}) {
      jest.spyOn(useProjectStore, "getState").mockReturnValue({
        ...useProjectStore.getState(),
        projects: [{ ...project, ...over }],
        activeProjectId: project.id,
        addSessionToProject: jest.fn(),
        updateProject: jest.fn(),
      } as ReturnType<typeof useProjectStore.getState>)
    }

    function declares(config: Record<string, unknown> | null) {
      mockLoadDeclaredWorkspace.mockResolvedValue(config as never)
    }

    it("uses the declared execution default when the workspace has none of its own", async () => {
      // The thing a new contributor should not have to be told out of band.
      mountProject()
      declares({
        executionLocation: "managedWorktree",
        base: { kind: "remoteDefault" },
        roots: [],
        capabilities: {},
      })

      const session = await startNewSession()
      expect(session.executionContext).toMatchObject({
        location: "managedWorktree",
        execution: { base: { kind: "remoteDefault" } },
      })
    })

    it("loses to the workspace's own remembered default", async () => {
      // The file changes on every pull; a setting that silently reverts is
      // worse than one that was never offered.
      mountProject({ defaultExecutionLocation: "local" })
      declares({
        executionLocation: "managedWorktree",
        base: { kind: "remoteDefault" },
        roots: [],
        capabilities: {},
      })

      const session = await startNewSession()
      expect(session.executionContext).toMatchObject({ location: "local" })
    })

    it("loses to the choice made in the new-chat picker", async () => {
      mountProject()
      declares({
        executionLocation: "local",
        base: { kind: "workingState" },
        roots: [],
        capabilities: {},
      })

      const session = await startNewSession({ executionLocation: "managedWorktree" })
      expect(session.executionContext).toMatchObject({ location: "managedWorktree" })
    })

    it("runs in the checkout when nothing is declared", async () => {
      mountProject()
      declares(null)

      const session = await startNewSession()
      expect(session.executionContext).toMatchObject({ location: "local" })
    })

    it("does not take the turn down when the declaration cannot be read", async () => {
      mountProject()
      mockLoadDeclaredWorkspace.mockRejectedValue(new Error("filesystem unavailable"))

      await expect(startNewSession()).resolves.toMatchObject({ id: expect.any(String) })
    })
  })

  it("automatically gives a projectless chat a durable managed workspace identity", async () => {
    const session = await startNewSession()

    expect(session.executionContext).toEqual(
      expect.objectContaining({
        location: "managedWorktree",
        workspaceBinding: {
          kind: "managed",
          workspaceId: `managed-workspace:${session.id}`,
        },
        managedWorkspace: { availability: "missing-on-device" },
        taskWorkspace: {
          taskId: `task-workspace:${session.id}`,
          workspaceKey: `managed-workspace:${session.id}`,
        },
      })
    )
    await expect(getSession(session.id)).resolves.toMatchObject({
      executionContext: session.executionContext,
    })
  })

  it("names the owning workspace on a rootless chat's managed context", async () => {
    // The binding says "there is no checkout here"; the project id says which
    // workspace the chat is attributable to. The send path looks the project up
    // by that id before opening a bundle, so stamping "" refused every rootless
    // chat as managed_project_unavailable before its first turn.
    const session = await startNewSession()

    expect(session.executionContext?.workspaceBinding?.kind).toBe("managed")
    expect(session.executionContext?.projectId).toBe(session.projectId)
    expect(session.executionContext?.projectId).toBeTruthy()
  })

  describe("when nothing on this device has a directory yet", () => {
    function provisioned() {
      const project = useProjectStore.getState().createProject({
        name: "Cognia",
        roots: [{ id: "root-auto", path: "/home/u/Projects/Cognia", isPrimary: true }],
      })
      mockEnsureDefaultWorkspace.mockResolvedValue({
        kind: "created",
        project,
        path: "/home/u/Projects/Cognia",
      } as never)
      return project
    }

    it("binds the chat to the provisioned root instead of a managed identity", async () => {
      const project = provisioned()
      const session = await startNewSession()

      expect(session.executionContext?.workspaceBinding).toEqual({
        kind: "project",
        projectId: project.id,
      })
      expect(session.executionContext?.projectId).toBe(project.id)
      expect(session.executionContext?.execution?.roots?.[0]?.aliasPath).toBe(
        "/home/u/Projects/Cognia"
      )
    })

    it("moves a seeded message with the freshly provisioned workspace", async () => {
      const project = provisioned()
      const { sessionId } = await startSeededSession({
        title: "Writer",
        seedUserMessage: "Plugin topic",
        activate: false,
      })
      const rows = await getDb().messages.where("sessionId").equals(sessionId).toArray()
      expect(rows).toMatchObject([{ projectId: project.id }])
      expect((await getSession(sessionId))?.projectId).toBe(project.id)
      expect(useChatStore.getState().activeSessionId).not.toBe(sessionId)
      expect(emitMock).toHaveBeenCalledWith(SystemEvents.SESSION_CREATED, { sessionId })
    })

    it("retries outbox failures under the workspace assigned during creation", async () => {
      const project = provisioned()
      useProjectStore.setState({ activeProjectId: null })
      const seed = { title: "Writer", seedUserMessage: "Plugin topic" }
      const full = new Error("host_state_outbox_full")
      mockCreateOnHost.mockImplementationOnce(async (_value, options) => {
        ;(options as { onOutboxFull: () => void }).onOutboxFull()
        throw full
      })
      await expect(startSeededSession(seed)).rejects.toBe(full)
      const { id } = mockCreateOnHost.mock.calls[0][0] as { id: string }
      useProjectStore.setState({ activeProjectId: project.id, projects: [project] })
      const { HostSessionRefusedError } = jest.requireActual("@/lib/chat/host-session-create")
      mockCreateOnHost.mockRejectedValueOnce(
        new HostSessionRefusedError("host_state_project_not_found")
      )
      await expect(startSeededSession(seed)).rejects.toMatchObject({
        code: "host_state_project_not_found",
      })
      expect(mockCreateOnHost.mock.calls[1][0]).toMatchObject({ id })
      expect(await getSession(id)).toBeDefined()
      expect(emitMock).not.toHaveBeenCalled()
      expect((await startSeededSession(seed)).sessionId).toBe(id)
    })

    it("re-attributes the conversation to the workspace it will run in", async () => {
      // ADR-0144: the row's workspace and the workspace's session list must
      // agree from the first turn, in both directions.
      const project = provisioned()
      const session = await startNewSession()

      await expect(getSession(session.id)).resolves.toMatchObject({ projectId: project.id })
      expect(
        useProjectStore.getState().projects.find((p) => p.id === project.id)?.sessionIds
      ).toContain(session.id)
    })

    it("remembers an explicit location on the provisioned workspace, not the old one", async () => {
      const project = provisioned()
      await startNewSession({ executionLocation: "local" })

      expect(
        useProjectStore.getState().projects.find((p) => p.id === project.id)
          ?.defaultExecutionLocation
      ).toBe("local")
    })

    it("records the refusal when there is no local filesystem, keeping the managed identity", async () => {
      // A browser with no paired host: provisioning answers `unavailable` and
      // the durable managed identity is still the right answer.
      const session = await startNewSession()
      expect(session.executionContext?.workspaceBinding?.kind).toBe("managed")
      // ...but the refusal has to be RECORDED, not swallowed. An empty catch
      // left this undefined, which reads downstream as "never attempted", so
      // the failure only resurfaced one step later on the first turn, as
      // `ensureSessionExecutionBundle` throwing the name of an internal object
      // behind a Retry that re-ran the same refusal.
      expect(session.executionContext?.managedWorkspace?.availability).toBe("missing-on-device")
    })

    // Whether the refusal is an ERROR depends on whether anything will ever
    // need the directory, and that is decided by where this shell's turns run.
    it("raises nothing on a shell that chats through the standalone engine", async () => {
      // A plain browser tab with no companion target, or a phone in standalone
      // mode: every turn runs in the webview with no working copy, so the
      // refusal is the designed state. An error here was filed on every new
      // chat, and its toast covered the composer of a working conversation.
      mockIsStandaloneChatMode.mockReturnValue(true)

      const session = await startNewSession()

      expect(mockDispatchDiagnostic).not.toHaveBeenCalled()
      // The durable state is still written: a desktop that later receives the
      // conversation reads it and materializes the workspace there.
      expect(session.executionContext?.workspaceBinding?.kind).toBe("managed")
      expect(session.executionContext?.managedWorkspace?.availability).toBe("missing-on-device")
    })

    it("names the workspace when this shell's turns run on a host", async () => {
      mockIsStandaloneChatMode.mockReturnValue(false)

      await startNewSession()

      const codes = mockDispatchDiagnostic.mock.calls.map(
        ([diagnostic]) => (diagnostic as { code: string }).code
      )
      expect(codes).toEqual(["workspaceUnavailable"])
    })
  })

  it("attributes a chat started with no active workspace to Default", async () => {
    // `createSession` resolves the owning workspace through
    // `resolveScopeProjectId`, which never returns null — it adopts (or
    // creates) Default. Leaving the reverse link unwritten made the row's
    // workspace and the workspace's session list disagree from the first turn.
    const addSessionToProject = jest.fn()
    jest.spyOn(useProjectStore, "getState").mockReturnValue({
      ...useProjectStore.getState(),
      activeProjectId: null,
      addSessionToProject,
    } as ReturnType<typeof useProjectStore.getState>)

    const session = await startNewSession()

    expect(session.projectId).toBe("project-default")
    expect(addSessionToProject).toHaveBeenCalledWith("project-default", session.id)
  })
})

describe("startNewSession — the agent's default runtime (ADR-0220)", () => {
  // Required lazily inside each test: the stores persist to localStorage and
  // the module under test imports them on demand, the same way.
  function stores() {
    const { useAgentRuntimeStore } = jest.requireActual("@/stores/agent")
    const { useExternalAgentStore } = jest.requireActual("@/stores/agent/external-agent-store")
    return { useAgentRuntimeStore, useExternalAgentStore }
  }
  // Every thread starts with a lane on its row (ADR-0268 §9). An agent that
  // names no usable runtime leaves it on the builtin lane the workspace's next
  // thread starts on, rather than on a replacement nobody chose.
  function expectStartLane(sessionId: string) {
    const { useAgentRuntimeStore } = stores()
    expect(useAgentRuntimeStore.getState().sessionRuntimeRefs[sessionId]).toEqual({
      kind: "builtin",
      engine: expect.any(String),
    })
  }

  it("starts a conversation on its enabled agent despite a retired global flag", async () => {
    const { useAgentRuntimeStore, useExternalAgentStore } = stores()
    useExternalAgentStore.setState({
      enabled: false,
      agents: { codex: { id: "codex", name: "Codex", enabled: true } },
    })
    const agent = await createCharacter({
      name: "Reviewer",
      systemPrompt: "Review.",
      runtime: { kind: "external", agentId: "codex", name: "Codex" },
    })

    const session = await startNewSession({ characterId: agent.id })

    expect(useAgentRuntimeStore.getState().sessionRuntimeRefs[session.id]).toEqual({
      kind: "external",
      agentId: "codex",
    })
    expect(mockDispatchDiagnostic).not.toHaveBeenCalledWith(
      expect.objectContaining({ code: "agentRuntimeUnavailable" }),
      undefined,
      { hostOrigin: "background-service" }
    )
  })

  it("keeps the start lane and says so when the bound agent is gone", async () => {
    const { useExternalAgentStore } = stores()
    useExternalAgentStore.setState({ agents: {} })
    const agent = await createCharacter({
      name: "Reviewer",
      systemPrompt: "Review.",
      runtime: { kind: "external", agentId: "deleted" },
    })

    const session = await startNewSession({ characterId: agent.id })

    expectStartLane(session.id)
    expect(mockDispatchDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ code: "agentRuntimeUnavailable" }),
      undefined,
      { hostOrigin: "background-service" }
    )
  })

  it("refuses the disabled bound agent while leaving enabled siblings intact", async () => {
    const { useExternalAgentStore } = stores()
    useExternalAgentStore.setState({
      agents: {
        off: { id: "off", name: "Off", enabled: false },
        on: { id: "on", name: "On", enabled: true },
      },
    })
    const agent = await createCharacter({
      name: "Paused reviewer",
      systemPrompt: "Review.",
      runtime: { kind: "external", agentId: "off" },
    })
    const session = await startNewSession({ characterId: agent.id })
    expectStartLane(session.id)
    expect(useExternalAgentStore.getState().agents.on.enabled).toBe(true)
    expect(mockDispatchDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ code: "agentRuntimeUnavailable" }),
      undefined,
      { hostOrigin: "background-service" }
    )
  })

  it("keeps the engine picked on the welcome over the agent's default", async () => {
    const { useAgentRuntimeStore, useExternalAgentStore } = stores()
    useExternalAgentStore.setState({
      agents: { codex: { id: "codex", name: "Codex", enabled: true } },
    })
    const agent = await createCharacter({
      name: "Reviewer",
      systemPrompt: "Review.",
      runtime: { kind: "external", agentId: "codex", name: "Codex" },
    })

    const session = await startNewSession({
      characterId: agent.id,
      draft: { runtimeRef: { kind: "builtin", engine: "claude-agent-sdk" } },
    })

    expect(useAgentRuntimeStore.getState().sessionRuntimeRefs[session.id]).toEqual({
      kind: "builtin",
      engine: "claude-agent-sdk",
    })
  })

  it("keeps the start lane of a conversation whose agent names no runtime", async () => {
    const agent = await createCharacter({ name: "Plain", systemPrompt: "Hi." })

    const session = await startNewSession({ characterId: agent.id })

    expectStartLane(session.id)
  })
})
