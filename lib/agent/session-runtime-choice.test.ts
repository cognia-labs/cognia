/** @jest-environment jsdom */
import { builtinRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { useCustomModeStore } from "@/stores/agent/custom-mode-store"
import {
  chooseNewThreadRuntimeRef,
  chooseSessionChoices,
  chooseSessionComposition,
  chooseSessionEngineMode,
  chooseSessionRuntimeRef,
  compositionFromModeId,
  fallbackBuiltinRuntimeRef,
  newThreadRuntimeChoice,
  preferredFirstEngine,
  releaseExternalAgentChoices,
  rememberSessionRuntimeChoices,
  resetPreferredFirstEngine,
  sessionComposition,
  sessionRuntimeRef,
} from "./session-runtime-choice"

const mockUpdateSession = jest.fn(async (_id: string, _patch: unknown) => undefined)
const mockGetSession = jest.fn(
  async (_id: string) => undefined as { projectId?: string } | undefined
)
const mockRelease = jest.fn(async (_agentId: string, _fallback: unknown) => [] as string[])
jest.mock("@/lib/db/sessions", () => ({
  updateSession: (id: string, patch: unknown) => mockUpdateSession(id, patch),
  getSession: (id: string) => mockGetSession(id),
  releaseSessionsFromExternalAgent: (agentId: string, fallback: unknown) =>
    mockRelease(agentId, fallback),
}))

const mockEnqueueHostIntent = jest.fn(async (_input: unknown) => undefined)
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: (input: unknown) => mockEnqueueHostIntent(input),
}))

const mockGetActiveAccount = jest.fn()
jest.mock("@/lib/subscription/core/transport", () => ({
  getActiveAccount: (provider: string) => mockGetActiveAccount(provider),
}))
const mockHasClaudeCodeKey = jest.fn((_settings: unknown) => false)
jest.mock("@/lib/ai/agent/execution/account-environment", () => ({
  hasClaudeCodeKey: (settings: unknown) => mockHasClaudeCodeKey(settings),
}))

const CLAUDE_CODE = builtinRuntimeRef("claude-agent-sdk")
const COGNIA_LOOP = builtinRuntimeRef("ai-sdk")
const CODEX = { kind: "external", agentId: "codex" } as const

beforeEach(() => {
  useAgentRuntimeStore.setState({
    runtimeRef: CLAUDE_CODE,
    runtimeRefChosen: false,
    projectRuntimeRefs: {},
    sessionRuntimeRefs: {},
    sessionCompositions: {},
    sessionExternalLinks: {},
    defaultComposition: { presetId: "standard" },
  })
  resetPreferredFirstEngine()
  mockGetActiveAccount.mockResolvedValue({ activeAccountId: null })
  mockHasClaudeCodeKey.mockReturnValue(false)
})

describe("writing a thread's choice", () => {
  it("writes the lane onto the row and the cache", async () => {
    await chooseSessionRuntimeRef("s1", COGNIA_LOOP)
    expect(mockUpdateSession).toHaveBeenCalledWith("s1", { runtimeRef: COGNIA_LOOP })
    expect(useAgentRuntimeStore.getState().sessionRuntimeRefs.s1).toEqual(COGNIA_LOOP)
    // An app-settled lane is not the project's next pick.
    expect(mockGetSession).not.toHaveBeenCalled()
    expect(useAgentRuntimeStore.getState().projectRuntimeRefs).toEqual({})
  })

  it("makes a person's pick the lane the thread's project starts its next thread on", async () => {
    mockGetSession.mockResolvedValueOnce({ projectId: "p1" })
    await chooseSessionRuntimeRef("s1", CODEX, { rememberForProject: true })
    expect(useAgentRuntimeStore.getState().projectRuntimeRefs).toEqual({ p1: CODEX })
  })

  it("writes the lane and the composition in one row update", async () => {
    await chooseSessionChoices("s1", { runtimeRef: CODEX, composition: { presetId: "minimal" } })
    expect(mockUpdateSession).toHaveBeenCalledTimes(1)
    expect(mockUpdateSession).toHaveBeenCalledWith("s1", {
      runtimeRef: CODEX,
      composition: { presetId: "minimal" },
    })
  })

  it("keeps the cached lane when only the composition changes", async () => {
    await chooseSessionRuntimeRef("s1", CODEX)
    await chooseSessionComposition("s1", { presetId: "minimal" })
    expect(mockUpdateSession).toHaveBeenLastCalledWith("s1", {
      composition: { presetId: "minimal" },
    })
    expect(useAgentRuntimeStore.getState().sessionRuntimeRefs.s1).toEqual(CODEX)
    expect(useAgentRuntimeStore.getState().sessionCompositions.s1).toEqual({ presetId: "minimal" })
  })

  it("writes the engine mode onto the row and hands it to the Host with the thread", async () => {
    mockEnqueueHostIntent.mockClear()
    await chooseSessionRuntimeRef("s1", CLAUDE_CODE)
    await chooseSessionEngineMode("s1", "pure")
    expect(mockUpdateSession).toHaveBeenLastCalledWith("s1", { engineMode: "pure" })
    // The cached lane is untouched by a mode pick.
    expect(useAgentRuntimeStore.getState().sessionRuntimeRefs.s1).toEqual(CLAUDE_CODE)
    expect(mockEnqueueHostIntent).toHaveBeenLastCalledWith({
      sessionId: "s1",
      action: { kind: "session.runtime", engineMode: "pure" },
    })
  })

  it("keeps a local agent's lane off the Host", async () => {
    mockEnqueueHostIntent.mockClear()
    await chooseSessionRuntimeRef("s1", CODEX)
    expect(mockEnqueueHostIntent).not.toHaveBeenCalled()
  })

  it("seeds the next new thread from a pick made before it exists", () => {
    chooseNewThreadRuntimeRef(COGNIA_LOOP, "p1")
    const state = useAgentRuntimeStore.getState()
    expect(state.runtimeRef).toEqual(COGNIA_LOOP)
    expect(state.runtimeRefChosen).toBe(true)
    // Else the project's earlier pick would win over this one.
    expect(state.projectRuntimeRefs).toEqual({ p1: COGNIA_LOOP })
  })
})

describe("reading a thread's choice", () => {
  it("reads the row, and the device default for a row without a choice", () => {
    expect(sessionRuntimeRef({ id: "s1", runtimeRef: COGNIA_LOOP })).toEqual(COGNIA_LOOP)
    expect(sessionRuntimeRef({ id: "s1" })).toEqual(CLAUDE_CODE)
    expect(sessionRuntimeRef(null)).toEqual(CLAUDE_CODE)
    expect(sessionComposition({ id: "s1", composition: { presetId: "minimal" } })).toEqual({
      presetId: "minimal",
    })
    expect(sessionComposition(undefined)).toEqual({ presetId: "standard" })
  })

  it("answers a write still in flight over the row read before it", async () => {
    let release!: () => void
    mockUpdateSession.mockImplementationOnce(
      () => new Promise<undefined>((resolve) => (release = () => resolve(undefined)))
    )
    const writing = chooseSessionChoices("s1", {
      runtimeRef: CODEX,
      composition: { presetId: "minimal" },
    })
    const staleRow = { id: "s1", runtimeRef: CLAUDE_CODE, composition: { presetId: "standard" } }
    expect(sessionRuntimeRef(staleRow)).toEqual(CODEX)
    expect(sessionComposition(staleRow)).toEqual({ presetId: "minimal" })
    // A list read that started before the write must not put the old lane back.
    rememberSessionRuntimeChoices([staleRow])
    expect(useAgentRuntimeStore.getState().sessionRuntimeRefs.s1).toEqual(CODEX)
    // The row write starts once the database module has loaded.
    await new Promise((resolve) => setTimeout(resolve, 0))
    release()
    await writing
    expect(sessionRuntimeRef(staleRow)).toEqual(CLAUDE_CODE)
    rememberSessionRuntimeChoices([staleRow])
    expect(useAgentRuntimeStore.getState().sessionRuntimeRefs.s1).toEqual(CLAUDE_CODE)
  })
})

describe("a new thread's lane", () => {
  it("follows the lane last picked in its project", async () => {
    useAgentRuntimeStore.setState({ projectRuntimeRefs: { p1: CODEX } })
    const detect = jest.fn(async () => "ai-sdk" as const)
    await expect(newThreadRuntimeChoice("p1", detect)).resolves.toEqual({
      runtimeRef: CODEX,
      composition: { presetId: "standard" },
    })
    expect(detect).not.toHaveBeenCalled()
  })

  it("takes the device's own pick once a person made one", async () => {
    useAgentRuntimeStore.getState().setRuntimeRef(COGNIA_LOOP)
    const detect = jest.fn(async () => "claude-agent-sdk" as const)
    expect((await newThreadRuntimeChoice("p2", detect)).runtimeRef).toEqual(COGNIA_LOOP)
    expect(detect).not.toHaveBeenCalled()
  })

  it("asks the device which engine it is signed in to before anyone picked", async () => {
    expect((await newThreadRuntimeChoice(undefined, async () => "ai-sdk")).runtimeRef).toEqual(
      COGNIA_LOOP
    )
  })
})

describe("preferredFirstEngine", () => {
  it("picks Claude Code for an active Anthropic account", async () => {
    mockGetActiveAccount.mockResolvedValue({ activeAccountId: "acct-1" })
    await expect(preferredFirstEngine()).resolves.toBe("claude-agent-sdk")
    expect(mockGetActiveAccount).toHaveBeenCalledWith("anthropic")
  })

  it("picks Claude Code for an Anthropic key it can run on, without asking for an account", async () => {
    mockHasClaudeCodeKey.mockReturnValue(true)
    await expect(preferredFirstEngine()).resolves.toBe("claude-agent-sdk")
    expect(mockGetActiveAccount).not.toHaveBeenCalled()
    // The settings store is read behind account-environment's default, not here.
    expect(mockHasClaudeCodeKey).toHaveBeenCalledWith(undefined)
  })

  it("picks the Cognia loop on a device signed in to neither", async () => {
    await expect(preferredFirstEngine()).resolves.toBe("ai-sdk")
  })

  it("keeps Claude Code on a device that cannot tell", async () => {
    // A paired client: its Host runs the turn, and neither question reaches it.
    mockGetActiveAccount.mockRejectedValue(new Error("no host"))
    await expect(preferredFirstEngine()).resolves.toBe("claude-agent-sdk")
  })

  it("remembers a sign-in but asks again after a miss", async () => {
    await expect(preferredFirstEngine()).resolves.toBe("ai-sdk")
    mockGetActiveAccount.mockResolvedValue({ activeAccountId: "acct-1" })
    await expect(preferredFirstEngine()).resolves.toBe("claude-agent-sdk")
    mockGetActiveAccount.mockResolvedValue({ activeAccountId: null })
    await expect(preferredFirstEngine()).resolves.toBe("claude-agent-sdk")
  })
})

describe("releaseExternalAgentChoices", () => {
  it("moves every pick naming the removed agent to the device's builtin lane", async () => {
    const store = useAgentRuntimeStore.getState()
    store.setRuntimeRef(COGNIA_LOOP)
    store.setProjectRuntimeRef("p1", CODEX)
    store.rememberSessionChoices([{ id: "s1", runtimeRef: CODEX }])
    await releaseExternalAgentChoices("codex")
    const state = useAgentRuntimeStore.getState()
    expect(state.projectRuntimeRefs.p1).toEqual(COGNIA_LOOP)
    expect(state.sessionRuntimeRefs.s1).toEqual(COGNIA_LOOP)
    expect(mockRelease).toHaveBeenCalledWith("codex", COGNIA_LOOP)
  })

  it("moves the device pick itself to Claude Code", async () => {
    useAgentRuntimeStore.getState().setRuntimeRef(CODEX)
    expect(fallbackBuiltinRuntimeRef()).toEqual(CLAUDE_CODE)
    await releaseExternalAgentChoices("codex")
    expect(useAgentRuntimeStore.getState().runtimeRef).toEqual(CLAUDE_CODE)
  })
})

describe("compositionFromModeId", () => {
  it("maps a flat mode id onto a preset", () => {
    expect(compositionFromModeId("research").presetId).toBe("research")
  })

  it("maps a legacy permission mode onto the authority axis", () => {
    expect(compositionFromModeId("build")).toMatchObject({
      presetId: "standard",
      authority: "acceptEdits",
    })
    expect(compositionFromModeId("plan")).toEqual({
      presetId: "standard",
      authority: "plan",
      legacyModeId: "plan",
    })
  })

  it("never elevates an unknown legacy mode", () => {
    expect(compositionFromModeId("mystery-mode").authority).toBe("default")
  })

  // The known-id set used to be the built-in catalog only, so every
  // user-authored mode looked like an unrecognised legacy id and collapsed to
  // Standard.
  it("keeps a user's custom mode as the preset instead of degrading it", () => {
    useCustomModeStore.setState({
      customModes: {
        "my-reviewer": {
          id: "my-reviewer",
          type: "custom",
          name: "My Reviewer",
          description: "Reviews things",
          icon: "Sparkles",
          isBuiltIn: false,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        },
      } as never,
    })
    expect(compositionFromModeId("my-reviewer").presetId).toBe("my-reviewer")
    useCustomModeStore.setState({ customModes: {} })
  })
})
