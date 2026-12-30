/** @jest-environment jsdom */
import * as targetContext from "@/lib/runtime/runtime-target-context"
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
  hydratePreferredFirstEngine,
  invalidatePreferredFirstEngine,
  newThreadRuntimeChoice,
  pendingSessionChoice,
  preferredFirstEngine,
  releaseExternalAgentChoices,
  rememberSessionRuntimeChoices,
  resetPreferredFirstEngine,
  resolveEffectiveRuntimeRef,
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
const mockIsStandaloneChatMode = jest.fn(() => false)
jest.mock("@/lib/runtime/standalone-mode", () => ({
  isStandaloneChatMode: () => mockIsStandaloneChatMode(),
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
  mockIsStandaloneChatMode.mockReturnValue(false)
  delete (globalThis as Record<string, unknown>).__COGNIA_CLI__
  delete (globalThis as Record<string, unknown>).__COGNIA_HEADLESS__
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

  it("does not optimistically persist minimal when the executor lacks that capability", async () => {
    await expect(chooseSessionEngineMode("s1", "minimal")).rejects.toMatchObject({
      code: "host_state_action_not_offered",
      kind: "session.runtime",
    })
    expect(mockUpdateSession).not.toHaveBeenCalled()
    expect(mockEnqueueHostIntent).not.toHaveBeenCalled()
  })

  it("writes the engine mode onto the row and hands it to the Host with the thread", async () => {
    mockEnqueueHostIntent.mockClear()
    await chooseSessionRuntimeRef("s1", CLAUDE_CODE)
    await expect(chooseSessionEngineMode("s1", "pure")).resolves.toBe("local")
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

  it("picks the Cognia loop in a standalone webview, which has no sidecar for Claude Code", async () => {
    // A plain browser: the web transport refuses every host command.
    mockIsStandaloneChatMode.mockReturnValue(true)
    mockGetActiveAccount.mockRejectedValue(
      Object.assign(new Error("tauri-only command from web mode: subscription_get_active"), {
        code: "no_host_transport",
      })
    )
    mockHasClaudeCodeKey.mockReturnValue(true)
    await expect(preferredFirstEngine()).resolves.toBe("ai-sdk")
    expect(mockGetActiveAccount).not.toHaveBeenCalled()
    expect(mockHasClaudeCodeKey).not.toHaveBeenCalled()
  })

  it("lets a standalone webview outrank a sign-in remembered earlier in the process", async () => {
    mockGetActiveAccount.mockResolvedValue({ activeAccountId: "acct-1" })
    await expect(preferredFirstEngine()).resolves.toBe("claude-agent-sdk")
    mockIsStandaloneChatMode.mockReturnValue(true)
    await expect(preferredFirstEngine()).resolves.toBe("ai-sdk")
  })

  it.each([["__COGNIA_CLI__"], ["__COGNIA_HEADLESS__"]])(
    "still asks the device inside a %s host, whose turns run in a sidecar",
    async (marker) => {
      ;(globalThis as Record<string, unknown>)[marker] = true
      mockIsStandaloneChatMode.mockReturnValue(true)
      mockGetActiveAccount.mockResolvedValue({ activeAccountId: "acct-1" })
      await expect(preferredFirstEngine()).resolves.toBe("claude-agent-sdk")
      expect(mockGetActiveAccount).toHaveBeenCalledWith("anthropic")
    }
  )

  it("starts a new standalone thread on the Cognia loop", async () => {
    mockIsStandaloneChatMode.mockReturnValue(true)
    mockGetActiveAccount.mockRejectedValue(
      Object.assign(new Error("tauri-only command from web mode: subscription_get_active"), {
        code: "no_host_transport",
      })
    )
    expect((await newThreadRuntimeChoice(undefined)).runtimeRef).toEqual(COGNIA_LOOP)
    expect(useAgentRuntimeStore.getState().runtimeRef).toEqual(COGNIA_LOOP)
    expect(useAgentRuntimeStore.getState().runtimeRefChosen).toBe(false)
  })

  it("remembers a sign-in but asks again after a miss", async () => {
    await expect(preferredFirstEngine()).resolves.toBe("ai-sdk")
    mockGetActiveAccount.mockResolvedValue({ activeAccountId: "acct-1" })
    await expect(preferredFirstEngine()).resolves.toBe("claude-agent-sdk")
    mockGetActiveAccount.mockResolvedValue({ activeAccountId: null })
    await expect(preferredFirstEngine()).resolves.toBe("claude-agent-sdk")
  })

  it("does not latch a positive cache when probing throws, so recovery sees ai-sdk", async () => {
    mockGetActiveAccount.mockRejectedValueOnce(new Error("account locked"))
    await expect(preferredFirstEngine()).resolves.toBe("claude-agent-sdk")
    mockGetActiveAccount.mockResolvedValueOnce({ activeAccountId: null })
    await expect(preferredFirstEngine()).resolves.toBe("ai-sdk")
  })

  it("invalidates a cached positive probe on target switch or explicit invalidation", async () => {
    mockGetActiveAccount.mockResolvedValueOnce({ activeAccountId: "acct-1" })
    await expect(preferredFirstEngine()).resolves.toBe("claude-agent-sdk")

    targetContext.setActiveRuntimeTargetContext("acct_switch", "desktop-two")
    try {
      mockGetActiveAccount.mockResolvedValueOnce({ activeAccountId: null })
      await expect(preferredFirstEngine()).resolves.toBe("ai-sdk")
    } finally {
      targetContext.clearActiveRuntimeTargetContext()
    }

    mockGetActiveAccount.mockResolvedValueOnce({ activeAccountId: "acct-2" })
    await expect(preferredFirstEngine()).resolves.toBe("claude-agent-sdk")
    invalidatePreferredFirstEngine()
    mockGetActiveAccount.mockResolvedValueOnce({ activeAccountId: null })
    await expect(preferredFirstEngine()).resolves.toBe("ai-sdk")
  })

  it("does not overwrite a newer explicit user pick made while newThreadRuntimeChoice awaits detection", async () => {
    let release!: (engine: "ai-sdk" | "claude-agent-sdk") => void
    const pending = newThreadRuntimeChoice(
      undefined,
      () => new Promise((resolve) => (release = resolve))
    )
    useAgentRuntimeStore.getState().setRuntimeRef(CODEX)
    release("ai-sdk")
    await expect(pending).resolves.toEqual({
      runtimeRef: CODEX,
      composition: { presetId: "standard" },
    })
    expect(useAgentRuntimeStore.getState().runtimeRef).toEqual(CODEX)
    expect(useAgentRuntimeStore.getState().runtimeRefChosen).toBe(true)
  })

  it("hydrates the derived default without marking runtimeRefChosen and yields to explicit picks", async () => {
    mockGetActiveAccount.mockResolvedValueOnce({ activeAccountId: null })
    await expect(hydratePreferredFirstEngine()).resolves.toBe("ai-sdk")
    expect(useAgentRuntimeStore.getState().runtimeRef).toEqual(COGNIA_LOOP)
    expect(useAgentRuntimeStore.getState().runtimeRefChosen).toBe(false)

    // Explicit pick made mid-flight must win over delayed hydration.
    useAgentRuntimeStore.setState({ runtimeRef: CLAUDE_CODE, runtimeRefChosen: false })
    let release!: (engine: "ai-sdk" | "claude-agent-sdk") => void
    const hydrating = hydratePreferredFirstEngine(
      () => new Promise((resolve) => (release = resolve))
    )
    useAgentRuntimeStore.getState().setRuntimeRef(CODEX)
    release("ai-sdk")
    await hydrating
    expect(useAgentRuntimeStore.getState().runtimeRef).toEqual(CODEX)
    expect(useAgentRuntimeStore.getState().runtimeRefChosen).toBe(true)
  })

  it("projects inherited Claude Code to AI SDK in standalone webview while preserving explicit thread choices", () => {
    mockIsStandaloneChatMode.mockReturnValue(true)
    expect(resolveEffectiveRuntimeRef(CLAUDE_CODE)).toEqual(COGNIA_LOOP)
    expect(resolveEffectiveRuntimeRef(CLAUDE_CODE, { explicitThreadChoice: true })).toEqual(
      CLAUDE_CODE
    )
    expect(fallbackBuiltinRuntimeRef()).toEqual(COGNIA_LOOP)
  })
})

describe("releaseExternalAgentChoices", () => {
  it("moves every pick naming the removed agent to the device's builtin lane", async () => {
    const store = useAgentRuntimeStore.getState()
    store.setRuntimeRef(COGNIA_LOOP)
    const other = { kind: "external", agentId: "other" } as const
    store.setProjectRuntimeRef("p1", CODEX)
    store.setProjectRuntimeRef("p2", other)
    store.rememberSessionChoices([
      { id: "s1", runtimeRef: CODEX },
      { id: "s2", runtimeRef: other },
    ])
    await releaseExternalAgentChoices("codex")
    const state = useAgentRuntimeStore.getState()
    expect(state.projectRuntimeRefs.p1).toEqual(COGNIA_LOOP)
    expect(state.projectRuntimeRefs.p2).toEqual(other)
    expect(state.sessionRuntimeRefs.s1).toEqual(COGNIA_LOOP)
    expect(state.sessionRuntimeRefs.s2).toEqual(other)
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

it("restores the committed selection when the row update fails", async () => {
  mockEnqueueHostIntent.mockClear()
  const row = { id: "s", composition: { presetId: "research" } }
  rememberSessionRuntimeChoices([row])
  mockUpdateSession.mockRejectedValueOnce(new Error("write failed"))
  await expect(chooseSessionComposition(row.id, { presetId: "minimal" })).rejects.toThrow(
    "write failed"
  )
  expect(useAgentRuntimeStore.getState().sessionCompositions.s).toEqual(row.composition)
  expect(mockEnqueueHostIntent).not.toHaveBeenCalled()
})

it("keeps a successful selection if a queued change fails", async () => {
  mockUpdateSession.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("disk"))
  const one = chooseSessionComposition("test", { presetId: "research" })
  const two = chooseSessionComposition("test", { presetId: "standard", orchestration: "direct" })
  await expect(one).resolves.toBe("local")
  await expect(two).rejects.toThrow("disk")
  expect(useAgentRuntimeStore.getState().sessionCompositions.test).toEqual({ presetId: "research" })
})
it("commits the executor and composition together and reports the Host queue separately", async () => {
  mockEnqueueHostIntent.mockResolvedValueOnce({ id: "job" } as never)
  const selection = { presetId: "standard", orchestration: "team", orchestrationRef: "sq" } as const
  await expect(chooseSessionComposition("test", selection)).resolves.toEqual({
    jobId: "job",
    sessionId: "test",
  })
  expect(mockUpdateSession).toHaveBeenLastCalledWith("test", {
    composition: selection,
    squadId: "sq",
  })
  await chooseSessionComposition("test", { presetId: "standard" })
  expect(mockUpdateSession.mock.calls.at(-1)?.[1]).toHaveProperty("squadId", undefined)
  await chooseSessionComposition("test", {
    presetId: "standard",
    orchestration: "verified-fresh-agent",
  })
  expect(mockUpdateSession.mock.calls.at(-1)?.[1]).toHaveProperty("squadId", undefined)
})

it("lets a send wait for the last local choice before loading the executor", async () => {
  let finish!: () => void
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  mockUpdateSession.mockImplementationOnce(async () => {
    await pending
    return undefined
  })
  const write = chooseSessionComposition("team-thread", {
    presetId: "standard",
    orchestration: "team",
    orchestrationRef: "one",
  })
  const second = chooseSessionComposition("team-thread", { presetId: "minimal" })
  expect(pendingSessionChoice("other")).toBeUndefined()
  const ready = jest.fn()
  const reading = pendingSessionChoice("team-thread")?.then(ready)
  await Promise.resolve()
  expect(ready).not.toHaveBeenCalled()
  finish()
  await Promise.all([write, second, reading])
  expect(ready).toHaveBeenCalledTimes(1)
  expect(pendingSessionChoice("team-thread")).toBeUndefined()
  expect(mockUpdateSession.mock.calls.at(-1)?.[1]).toHaveProperty("squadId", undefined)
})

it("reports local-only when a paired Host has no confirmed channel yet", async () => {
  targetContext.setActiveRuntimeTargetContext("acct_alpha", "desktop-studio")
  try {
    mockEnqueueHostIntent.mockResolvedValueOnce(undefined)
    await expect(chooseSessionComposition("offline", { presetId: "minimal" })).resolves.toBe(
      "sync-failed"
    )
    expect(useAgentRuntimeStore.getState().sessionCompositions.offline).toEqual({
      presetId: "minimal",
    })
  } finally {
    targetContext.clearActiveRuntimeTargetContext()
  }
})
