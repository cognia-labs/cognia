const mockGetSettings = jest.fn(async () => ({ agentPermissions: {} }))
jest.mock("@/lib/db/settings", () => ({
  __esModule: true,
  getSettings: (...a: unknown[]) => mockGetSettings(...(a as [])),
}))
jest.mock("@/lib/execution/acting-authority", () => ({
  snapshotActingAuthority: jest.fn(async () => undefined),
  observeActingAuthority: jest.fn(async () => ({ ok: true })),
}))
// The refusal texts come from the runtime translator; its key is asserted.
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: async () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${Object.values(values).join(" ")}` : key,
}))
// The launcher is replaced by a fake that runs a caller engine at once (its
// row writes are `launch-child-run.test.ts`'s), so these tests assert what
// each entry asks it for.
const mockLaunchChildRun = jest.fn()
jest.mock("@/lib/execution/launch-child-run", () => ({
  launchChildRun: (...args: unknown[]) => mockLaunchChildRun(...args),
  childJobExecutionRunId: (childId: string) => `execution:job:${childId}`,
}))
import { observeActingAuthority } from "@/lib/execution/acting-authority"
import {
  dispatchSubagent,
  dispatchSubagentAsChildRun,
  getSubagentRun,
  resolveSubagentExternalTarget,
  runTeam,
} from "./dispatch"
import type { LaunchChildRunInput } from "@/lib/execution/launch-child-run"
import { runCompletionRail } from "@/lib/ai/agent/agent-executor"
import { getSubagent } from "@/lib/plugin/registries/subagent-registry"
import type { PluginSubagentDef } from "@cognia/plugin-contract/types/plugin/plugin-subagent"
import type { PluginDispatchSubagentOptions } from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"
import { PluginPiiError } from "@/lib/plugin/api/plugin-pii-gate"

// ADR-0090: the dispatch path routes through the unified authority, which
// consumes these rails directly — there is no `executeAgent` hop left to mock.
// Jest runs with no Tauri and no headless host, so a legacy `toolsEnabled`
// mapping resolves to the completion rail; that rail IS what a dispatched
// subagent runs here, and asserting on it asserts on the real dispatch.
jest.mock("@/lib/ai/agent/agent-executor", () => ({
  __esModule: true,
  runAgentRail: jest.fn(),
  runCompletionRail: jest.fn(),
}))
// Default delegates to the REAL wrapper so the assertions below observe the
// genuine resolution; individual tests override it to pin the surface and the
// execution-meta pass-through.
const mockRendererTurn = jest.fn()
jest.mock("@/lib/ai/agent/execution/agent-execution-service", () => ({
  __esModule: true,
  ...jest.requireActual("@/lib/ai/agent/execution/agent-execution-service"),
  executeAgentTurnFromRenderer: (...a: unknown[]) => mockRendererTurn(...(a as [])),
}))
jest.mock("@/lib/plugin/registries/subagent-registry", () => {
  const getSubagent = jest.fn()
  return {
    __esModule: true,
    getSubagent,
    // Dispatch by id reads the entry (for its plugin id); it serves what
    // `getSubagent` is primed with, untagged.
    getSubagentEntry: (id: string) => {
      const registered = jest
        .requireActual("@/lib/plugin/registries/subagent-registry")
        .getSubagentEntry(id)
      if (registered) return registered
      const entry = getSubagent(id)
      return entry ? { entry } : undefined
    },
  }
})
// The System-B hook bridge. cognia-dispatched subagents run as their own
// top-level session, so the SDK never emits SubagentStart/Stop for them —
// dispatch synthesizes both, and these tests pin that.
const mockFireAgentHook = jest.fn(async () => null)
jest.mock("@/lib/ai/agent/external/agent-hooks", () => ({
  __esModule: true,
  fireAgentHook: (...a: unknown[]) => mockFireAgentHook(...(a as [])),
}))
const mockTeams: Record<string, unknown> = {}
const mockUpsertTeam = jest.fn((team: { id: string }) => {
  mockTeams[team.id] = team
})
jest.mock("@/stores/squads/agent-team-store/store", () => ({
  __esModule: true,
  useAgentTeamStore: { getState: () => ({ teams: mockTeams, upsertTeam: mockUpsertTeam }) },
}))

const externalExecute = jest.fn()
const externalGetAllAgents = jest.fn<unknown[], unknown[]>(() => [])
const externalAddAgent = jest.fn()
jest.mock("@/lib/ai/agent/external/manager", () => ({
  __esModule: true,
  getExternalAgentManager: () => ({
    execute: (...a: unknown[]) => externalExecute(...a),
    getAllAgents: (...a: unknown[]) => externalGetAllAgents(...a),
    addAgent: (...a: unknown[]) => externalAddAgent(...a),
    getAgent: (id: string) =>
      (externalGetAllAgents() as Array<{ config: { id: string } }>).find((i) => i.config.id === id),
  }),
}))
const placeDispatchedAgentMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/sandbox/host-agent-placement", () => ({
  placeDispatchedAgent: (...args: unknown[]) => placeDispatchedAgentMock(...args),
}))
const externalStoreState: {
  agents: Record<string, unknown>
  connectionStatus: Record<string, string>
} = { agents: {}, connectionStatus: {} }
jest.mock("@/stores/agent/external-agent-store", () => ({
  useExternalAgentStore: { getState: () => externalStoreState },
}))
const externalEnsureReady = jest.fn(async (..._a: unknown[]) => ({ ok: true }))
jest.mock("@/lib/agent/ensure-external-agent-ready", () => ({
  ensureExternalAgentReady: (...a: unknown[]) => externalEnsureReady(...a),
}))
const externalCreatePreset = jest.fn()
const externalIsFromPreset = jest.fn<string | null, unknown[]>(() => null)
jest.mock("@/lib/ai/agent/external/config/presets", () => ({
  __esModule: true,
  createAgentFromPreset: (...a: unknown[]) => externalCreatePreset(...a),
  isFromPreset: (...a: unknown[]) => externalIsFromPreset(...a),
}))
const externalSupported = jest.fn<boolean, unknown[]>(() => true)
jest.mock("@/lib/ai/agent/external/agent-transport", () => ({
  __esModule: true,
  supportsExternalAgents: (...a: unknown[]) => externalSupported(...a),
}))
const externalResolveMcp = jest.fn(async (..._a: unknown[]) => [] as unknown[])
jest.mock("@/lib/ai/agent/external/runtimes/acp/resolve-acp-mcp-servers", () => ({
  __esModule: true,
  resolveAcpMcpServers: (...a: unknown[]) => externalResolveMcp(...a),
}))

const mockExecute = runCompletionRail as jest.MockedFunction<typeof runCompletionRail>
const mockGetSubagent = getSubagent as jest.MockedFunction<typeof getSubagent>

const subagent: PluginSubagentDef = {
  id: "reviewer",
  name: "Reviewer",
  description: "Reviews code",
  prompt: "You review code.",
  tools: ["Read", "Grep"],
  model: "sonnet",
  maxTurns: 4,
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGetSettings.mockResolvedValue({ agentPermissions: {} })
  mockRendererTurn.mockImplementation((...a: unknown[]) =>
    jest
      .requireActual("@/lib/ai/agent/execution/agent-execution-service")
      .executeAgentTurnFromRenderer(...(a as [string, never, never]))
  )
  mockExecute.mockResolvedValue({
    text: "reviewed",
    channel: "sidecar",
    toolsAvailable: true,
    finishReason: "stop",
  } as never)
  for (const id of Object.keys(mockTeams)) delete mockTeams[id]
  mockUpsertTeam.mockClear()
  externalGetAllAgents.mockReturnValue([])
  externalIsFromPreset.mockReturnValue(null)
  externalSupported.mockReturnValue(true)
})

describe("dispatchSubagent", () => {
  it("returns a non-retryable incomplete result and reports hook failure at a budget stop", async () => {
    mockRendererTurn.mockResolvedValueOnce({
      text: "entrypoint found",
      channel: "sidecar",
      toolsAvailable: true,
      finishReason: "error_max_turns",
    })
    const result = await dispatchSubagent(subagent, "trace callers", { _runId: "limited" })
    expect(result).toMatchObject({
      finishReason: "error",
      errorEnvelope: { code: "budget-exhausted", retryable: false },
    })
    expect(result.text).toContain("entrypoint found")
    expect(result.text).toContain('resume:"limited"')
    expect(mockFireAgentHook).toHaveBeenCalledWith(
      "SubagentStop",
      expect.anything(),
      expect.objectContaining({ payload: expect.objectContaining({ success: false }) })
    )
  })

  it("leaves the unified budget untouched when a definition has no explicit cap", async () => {
    const { maxTurns: _maxTurns, ...inherited } = subagent
    await dispatchSubagent(inherited, "trace callers")
    expect(mockExecute.mock.calls[0][1]).not.toHaveProperty("maxSteps")
  })

  it("preserves the remaining time of an explicit subtree deadline", async () => {
    await dispatchSubagent(subagent, "research", { _deadlineMs: Date.now() + 30_000 })
    const config = mockExecute.mock.calls[0][1]
    expect(config!.timeoutMs).toBeGreaterThan(0)
    expect(config!.timeoutMs).toBeLessThanOrEqual(30_000)
  })

  it("refuses an expired deadline instead of converting it to an unlimited run", async () => {
    const result = await dispatchSubagent(subagent, "research", { _deadlineMs: Date.now() - 1 })
    expect(result).toMatchObject({
      finishReason: "error",
      errorEnvelope: { code: "budget-exhausted", retryable: false },
    })
    expect(result.text).toMatch(/deadline.*expired/i)
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockFireAgentHook).not.toHaveBeenCalled()
  })

  it("refuses an expired external-agent deadline before readiness or execution", async () => {
    const result = await dispatchSubagent(
      { ...subagent, externalPresetId: "claude-code" },
      "research",
      { _deadlineMs: Date.now() - 1 }
    )
    expect(result).toMatchObject({
      finishReason: "error",
      errorEnvelope: { code: "budget-exhausted", retryable: false },
    })
    expect(externalEnsureReady).not.toHaveBeenCalled()
    expect(externalExecute).not.toHaveBeenCalled()
  })
  it.each([undefined, "claude-code"])(
    "rejects unsupported context policy before dispatch on %s",
    async (externalPresetId) => {
      await expect(
        dispatchSubagent(
          {
            ...subagent,
            externalPresetId,
            contextPolicy: { compactAtTokens: 64000 },
          },
          "review"
        )
      ).rejects.toMatchObject({
        name: "AgentCapabilityError",
        capability: "subagents.auto-compaction",
      })
      expect(mockRendererTurn).not.toHaveBeenCalled()
      expect(externalExecute).not.toHaveBeenCalled()
      expect(mockFireAgentHook).not.toHaveBeenCalled()
    }
  )
  it("forwards host-captured knowledge authority without dropping its revision ceiling", async () => {
    const knowledgeAccess = {
      entrypoint: "mcp" as const,
      allowedKnowledgeBaseIds: ["kb"],
      revisionBindings: { kb: ["frozen"] },
    }
    await dispatchSubagent(subagent, "read original", { _knowledgeAccess: knowledgeAccess })
    expect(mockExecute).toHaveBeenCalledWith(
      "read original",
      expect.objectContaining({ knowledgeAccess })
    )
  })
  it("maps an inline subagent def onto executeAgent and returns the result", async () => {
    const res = await dispatchSubagent(subagent, "review this PR")
    expect(mockExecute).toHaveBeenCalledWith("review this PR", {
      toolsEnabled: true,
      isDispatchedSubagent: true,
      systemPrompt: expect.stringContaining("You review code."),
      model: "sonnet",
      allowedTools: ["Read", "Grep"],
      maxSteps: 4,
    })
    // The identity prompt is framed with the shared dispatched-subagent
    // contract, and a leaf is told it cannot delegate.
    const framed = (mockExecute.mock.calls[0][1] as { systemPrompt: string }).systemPrompt
    expect(framed.startsWith("You review code.")).toBe(true)
    expect(framed).toContain("<subagent_contract>")
    expect(framed).toContain("cannot dispatch subagents of your own")
    expect(res).toMatchObject({
      text: "reviewed",
      channel: "sidecar",
      toolsAvailable: true,
      finishReason: "stop",
    })
    expect(res.runId).toEqual(expect.any(String))
  })

  it("forwards a cross-provider def.provider to executeAgent", async () => {
    await dispatchSubagent({ ...subagent, provider: "anthropic" }, "go")
    expect(mockExecute.mock.calls[0][1]).toMatchObject({ provider: "anthropic" })
  })

  it("routes through the unified authority with surface 'plugin' and forwards execution meta (ADR-0090)", async () => {
    mockRendererTurn.mockResolvedValueOnce({
      text: "authoritative",
      channel: "sidecar",
      toolsAvailable: true,
      runtime: "claude-agent-sdk",
      routeKind: "direct",
      degradedReason: "sidecar-unavailable",
    })
    const res = await dispatchSubagent(subagent, "go")
    expect(mockRendererTurn.mock.calls[0][2]).toEqual({
      surface: "plugin",
    })
    expect(res).toMatchObject({
      text: "authoritative",
      runtime: "claude-agent-sdk",
      routeKind: "direct",
      degradedReason: "sidecar-unavailable",
    })
  })

  it("always carries the resolved execution meta on the result", async () => {
    // This used to assert the opposite: with the resolver behind a default-off
    // flag, a dispatched subagent came back with no runtime/route at all, so a
    // plugin could not tell what had executed its subagent. The unified service
    // is now the only path, and it stamps every result.
    const res = await dispatchSubagent(subagent, "go")
    expect(res.runtime).toBe("claude-agent-sdk")
    expect(res.routeKind).toBe("direct")
    expect(res.delegationMode).toBe("native")
  })

  it("classifies the delegation mode at runtime (ADR-0090 P7)", async () => {
    {
      mockRendererTurn.mockResolvedValue({
        text: "ok",
        channel: "sidecar",
        toolsAvailable: true,
        runtime: "claude-agent-sdk",
        routeKind: "direct",
      })
      // Same-runtime def (no provider pin) → NATIVE, no reasons.
      const native = await dispatchSubagent(subagent, "go")
      expect(native.delegationMode).toBe("native")
      expect(native.delegationReasons).toEqual([])

      // A cross-provider def legacy-maps to the ai-sdk runtime → ORCHESTRATED.
      const orchestrated = await dispatchSubagent({ ...subagent, provider: "openai" }, "go")
      expect(orchestrated.delegationMode).toBe("orchestrated")
      expect(orchestrated.delegationReasons).toContain("runtime-differs")
    }
  })

  it("omits provider when the def names none", async () => {
    await dispatchSubagent(subagent, "go")
    expect(mockExecute.mock.calls[0][1]).not.toHaveProperty("provider")
  })

  it("forwards def.mcpServerIds to executeAgent so subagents scope their MCP servers (F7)", async () => {
    await dispatchSubagent({ ...subagent, mcpServerIds: ["srv-github"] }, "go")
    expect(mockExecute.mock.calls[0][1]).toMatchObject({ mcpServerIds: ["srv-github"] })
  })

  it("resolves a registered subagent by id", async () => {
    mockGetSubagent.mockReturnValue(subagent)
    await dispatchSubagent("reviewer", "go")
    expect(mockGetSubagent).toHaveBeenCalledWith("reviewer")
    expect(mockExecute).toHaveBeenCalledTimes(1)
  })

  it("throws when the subagent id is not registered", async () => {
    mockGetSubagent.mockReturnValue(undefined)
    await expect(dispatchSubagent("missing", "go")).rejects.toThrow(/not registered/)
  })

  it("throws on an empty prompt", async () => {
    await expect(dispatchSubagent(subagent, "")).rejects.toThrow(/non-empty prompt/)
  })

  it("fails closed before execution when the prompt or subagent system prompt contains PII", async () => {
    await expect(dispatchSubagent(subagent, "Email alice@example.com")).rejects.toBeInstanceOf(
      PluginPiiError
    )
    await expect(
      dispatchSubagent({ ...subagent, prompt: "Use alice@example.com" }, "review this")
    ).rejects.toBeInstanceOf(PluginPiiError)
    expect(mockExecute).not.toHaveBeenCalled()
    expect(externalExecute).not.toHaveBeenCalled()
  })

  it("treats an explicit empty tools list as deny-all instead of inheriting tools", async () => {
    await dispatchSubagent({ ...subagent, tools: [] }, "go")
    expect(mockExecute.mock.calls[0][1]).toMatchObject({ allowedTools: [], toolsEnabled: false })
  })

  it("honors toolsEnabled=false (text-only dispatch)", async () => {
    await dispatchSubagent(subagent, "go", { toolsEnabled: false })
    expect(mockExecute.mock.calls[0][1]).toMatchObject({ toolsEnabled: false })
  })

  it("forwards the parent permission ceiling to executeAgent (clamps the child)", async () => {
    await dispatchSubagent(subagent, "go", {
      _permissionCeiling: { allowedTools: ["Read"], permissionMode: "plan" },
    })
    expect(mockExecute.mock.calls[0][1]).toMatchObject({
      permissionCeiling: { allowedTools: ["Read"], permissionMode: "plan" },
    })
  })

  it("omits permissionCeiling when the parent set none", async () => {
    await dispatchSubagent(subagent, "go")
    expect(mockExecute.mock.calls[0][1]).not.toHaveProperty("permissionCeiling")
  })

  it("always marks the run as a dispatched subagent (leaf-gate signal)", async () => {
    // Leaf def (no allowNesting): flagged, and no dispatchContext — build-options
    // withholds dispatch_agent from it instead of treating it as top-level.
    await dispatchSubagent(subagent, "go")
    expect(mockExecute.mock.calls[0][1]).toMatchObject({ isDispatchedSubagent: true })
    expect(mockExecute.mock.calls[0][1]).not.toHaveProperty("dispatchContext")
    // Nesting def: flagged AND carries a dispatchContext for its own children.
    await dispatchSubagent({ ...subagent, allowNesting: true }, "go", { _maxDepth: 2 })
    expect(mockExecute.mock.calls[1][1]).toMatchObject({
      isDispatchedSubagent: true,
      dispatchContext: expect.objectContaining({ depth: 1, maxDepth: 2 }),
    })
  })

  it("forwards the live-progress _onEvent sink to executeAgent as onEvent", async () => {
    const sink = jest.fn()
    await dispatchSubagent(subagent, "go", { _onEvent: sink })
    expect(mockExecute.mock.calls[0][1]).toMatchObject({ onEvent: sink })
  })

  it("omits onEvent when no sink was provided", async () => {
    await dispatchSubagent(subagent, "go")
    expect(mockExecute.mock.calls[0][1]).not.toHaveProperty("onEvent")
  })
})

describe("dispatchSubagent — nesting guards", () => {
  const nester: PluginSubagentDef = {
    id: "lead",
    name: "Lead",
    description: "Can dispatch",
    prompt: "Lead.",
    allowNesting: true,
  }

  it("rejects a cycle (this id already on the parent chain) without running", async () => {
    const res = await dispatchSubagent(nester, "go", {
      _parentChain: ["root", "lead"],
      _depth: 1,
      _maxDepth: 3,
    })
    expect(res.rejection?.reason).toBe("cycle")
    expect(res.text).toContain("root → lead → lead")
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("rejects when the child would exceed maxDepth", async () => {
    const res = await dispatchSubagent(nester, "go", { _depth: 2, _maxDepth: 2 })
    expect(res.rejection?.reason).toBe("max-depth")
    expect(res.depthExhausted).toBe(true)
    expect(res.rejection?.attemptedDepth).toBe(3)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("threads a dispatchContext into the child when it opts into nesting and depth allows", async () => {
    await dispatchSubagent(nester, "go", { _depth: 0, _maxDepth: 2, _parentChain: [] })
    expect(mockExecute.mock.calls[0][1]).toMatchObject({
      dispatchContext: { depth: 1, maxDepth: 2, parentChain: ["lead"] },
    })
  })

  it("does NOT thread a dispatchContext for a leaf subagent (allowNesting unset)", async () => {
    await dispatchSubagent(subagent, "go", { _depth: 0, _maxDepth: 2 })
    expect(mockExecute.mock.calls[0][1]).not.toHaveProperty("dispatchContext")
  })

  it("narrows the child cap to min(def.maxDepth, app maxDepth)", async () => {
    await dispatchSubagent({ ...nester, maxDepth: 1 }, "go", { _depth: 0, _maxDepth: 5 })
    expect(mockExecute.mock.calls[0][1]).toMatchObject({
      dispatchContext: { maxDepth: 1 },
    })
  })
})

describe("dispatchSubagent — external backing (A2)", () => {
  const externalDef: PluginSubagentDef = {
    id: "coder",
    name: "External Coder",
    description: "Codes via an external CLI",
    prompt: "You write code.",
    externalPresetId: "claude-code",
  }

  it("P2 external subagent options retain the canonical job row", async () => {
    const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
    await fixture.initialize()
    try {
      const authority = jest.requireActual<typeof import("@/lib/execution/acting-authority")>(
        "@/lib/execution/acting-authority"
      )
      const run = await authority.startJobExecutionRun("p2-subagent")
      externalCreatePreset.mockReturnValue({
        id: "p2-external",
        metadata: { preset: "claude-code" },
      })
      externalExecute.mockResolvedValue({ success: true, finalResponse: "done" })
      await dispatchSubagent(externalDef, "go", { _runId: "p2-subagent" })
      const { personalEgressOptionsSource, assertPersonalEgress } =
        await import("@/lib/execution/personal-egress")
      const source = personalEgressOptionsSource(externalExecute.mock.calls[0][2])
      expect(source).toMatchObject({ executionRunId: run.id })
      await (await import("@/lib/db/schema")).getDb().executionRuns.update(run.id, {
        personalMarks: [{ person: { kind: "local-person" }, source: "P2", markedAt: 1 }],
      })
      await expect(assertPersonalEgress(source!)).rejects.toMatchObject({
        code: "personal-egress-denied",
      })
    } finally {
      await fixture.dispose()
    }
  })

  it("spawns + executes the external agent and maps the result", async () => {
    externalCreatePreset.mockReturnValue({ id: "ext-1", metadata: { preset: "claude-code" } })
    externalExecute.mockResolvedValue({
      success: true,
      finalResponse: "done externally",
      tokenUsage: { promptTokens: 5, completionTokens: 6, totalTokens: 11 },
    })

    const res = await dispatchSubagent(externalDef, "build it", { cwd: "/repo" })

    expect(externalAddAgent).toHaveBeenCalledTimes(1)
    expect(externalExecute).toHaveBeenCalledWith(
      "ext-1",
      "build it",
      expect.objectContaining({ workingDirectory: "/repo", systemPrompt: "You write code." })
    )
    expect(res).toMatchObject({
      text: "done externally",
      channel: "external",
      toolsAvailable: true,
      usage: { inputTokens: 5, outputTokens: 6, totalTokens: 11 },
    })
    expect(res.runId).toEqual(expect.any(String))
    expect(mockExecute).not.toHaveBeenCalled() // built-in executor never ran
  })

  it("places the external subagent before it runs and stops it on a refusal (ADR-0224 A8)", async () => {
    externalCreatePreset.mockReturnValue({ id: "ext-9", metadata: { preset: "claude-code" } })
    externalExecute.mockClear()
    placeDispatchedAgentMock.mockClear()
    placeDispatchedAgentMock.mockRejectedValueOnce(new Error("environment refused"))

    await expect(dispatchSubagent(externalDef, "build it", { cwd: "/repo" })).rejects.toThrow(
      "environment refused"
    )
    expect(placeDispatchedAgentMock).toHaveBeenCalledWith("ext-9", "/repo", expect.anything(), {
      projectPath: "/repo",
    })
    expect(externalExecute).not.toHaveBeenCalled()
  })

  it("forwards the subagent's declared model to the external agent", async () => {
    // Regression: this call already spread `def.model`, but
    // ExternalAgentExecutionOptions had no `model` field, so it was dropped —
    // silently, because TypeScript's excess-property check doesn't apply to
    // spread members. The code read as if it worked and did nothing.
    externalCreatePreset.mockReturnValue({ id: "ext-3", metadata: { preset: "codex-app-server" } })
    externalExecute.mockResolvedValue({ success: true, finalResponse: "ok" })

    await dispatchSubagent({ ...externalDef, model: "gpt-5.6-sol" }, "build it", {})

    expect(externalExecute).toHaveBeenCalledWith(
      "ext-3",
      "build it",
      expect.objectContaining({ model: "gpt-5.6-sol" })
    )
  })

  it("routes a declared Cognia model/account without inheriting a saved preset's account", async () => {
    const cogniaModel = {
      providerId: "plugin:kimi:subscription",
      modelId: "kimi-for-coding",
      accountId: "subagent-account",
    }
    externalGetAllAgents.mockReturnValue([
      { config: { id: "saved", cogniaModel: { ...cogniaModel, accountId: "other-account" } } },
    ])
    externalIsFromPreset.mockReturnValue("claude-code")
    externalCreatePreset.mockReturnValue({ id: "subagent-source" })
    externalExecute.mockResolvedValue({ success: true, finalResponse: "ok" })
    await dispatchSubagent({ ...externalDef, cogniaModel }, "go")
    expect(externalAddAgent).toHaveBeenCalledWith({ id: "subagent-source" }, { connect: false })
    expect(externalExecute).toHaveBeenCalledWith(
      "subagent-source",
      "go",
      expect.objectContaining({ cogniaModel })
    )
  })

  it("merges per-call role slots over the definition and suppresses them on native runs", async () => {
    const cogniaModel = { providerId: "p", modelId: "m" }
    const modelRoles = {
      version: 1 as const,
      slots: {
        "subagent.default": {
          kind: "cognia" as const,
          binding: { providerId: "p", modelId: "child" },
        },
        "tier.haiku": { kind: "inherit-primary" as const },
      },
    }
    const callRoles = {
      version: 1 as const,
      slots: { "subagent.default": { kind: "inherit-primary" as const } },
    }
    externalGetAllAgents.mockReturnValue([{ config: { id: "native-source" } }])
    externalIsFromPreset.mockReturnValue("claude-code")
    externalExecute.mockResolvedValue({ success: true, finalResponse: "ok" })
    await dispatchSubagent({ ...externalDef, cogniaModel, modelRoles }, "go", {
      modelRoles: callRoles,
    })
    expect(externalExecute.mock.calls[0][2].modelRoles).toEqual({
      version: 1,
      slots: {
        "subagent.default": { kind: "inherit-primary" },
        "tier.haiku": { kind: "inherit-primary" },
      },
    })
    await dispatchSubagent({ ...externalDef, cogniaModel, modelRoles }, "native", {
      cogniaModel: null,
      modelRoles: callRoles,
    })
    expect(externalExecute.mock.calls[1][2]).not.toHaveProperty("modelRoles")
  })

  it("lets a per-dispatch binding override the definition and null explicitly choose native mode", async () => {
    const declared = { providerId: "kimi", modelId: "kimi-for-coding", accountId: "a" }
    const override = { ...declared, accountId: "b" }
    externalGetAllAgents.mockReturnValue([{ config: { id: "native-source" } }])
    externalIsFromPreset.mockReturnValue("claude-code")
    externalExecute.mockResolvedValue({ success: true, finalResponse: "ok" })
    await dispatchSubagent({ ...externalDef, cogniaModel: declared }, "go", {
      cogniaModel: override,
    })
    await dispatchSubagent({ ...externalDef, cogniaModel: declared }, "go native", {
      cogniaModel: null,
    })
    expect(externalExecute.mock.calls[0][2].cogniaModel).toEqual(override)
    expect(externalExecute.mock.calls[1][2].cogniaModel).toBeNull()
  })

  describe("exact external-agent config pin", () => {
    const presetOf = (cfg: { metadata?: { preset?: string } }) => cfg.metadata?.preset ?? null
    const pinnedDef: PluginSubagentDef = {
      ...externalDef,
      externalPresetId: "codex",
      externalAgentConfigId: "strict",
    }

    beforeEach(() => {
      externalStoreState.agents = {}
      externalStoreState.connectionStatus = {}
      externalIsFromPreset.mockImplementation(presetOf as never)
      externalGetAllAgents.mockReturnValue([
        {
          config: { id: "lenient", enabled: true, metadata: { preset: "codex" } },
          connectionStatus: "connected",
        },
      ])
      externalExecute.mockResolvedValue({ success: true, finalResponse: "ok" })
    })

    it("runs exactly the pinned config and keeps its own gateway binding", async () => {
      externalStoreState.agents = {
        lenient: { id: "lenient", enabled: true, metadata: { preset: "codex" } },
        strict: { id: "strict", enabled: true, metadata: { preset: "codex-app-server" } },
      }
      await dispatchSubagent(pinnedDef, "go")
      expect(externalEnsureReady).toHaveBeenCalledWith("strict", { deferConnect: true })
      expect(externalCreatePreset).not.toHaveBeenCalled()
      expect(externalExecute.mock.calls[0][0]).toBe("strict")
      expect(externalExecute.mock.calls[0][2]).not.toHaveProperty("cogniaModel")
    })

    it("uses definition role overrides when the pinned configuration supplies the binding", async () => {
      const modelRoles = {
        version: 1 as const,
        slots: { "subagent.default": { kind: "inherit-primary" as const } },
      }
      externalGetAllAgents.mockReturnValue([
        {
          config: {
            id: "strict",
            enabled: true,
            metadata: { preset: "codex" },
            cogniaModel: { providerId: "p", modelId: "m" },
          },
          connectionStatus: "connected",
        },
      ])
      await dispatchSubagent({ ...pinnedDef, modelRoles }, "go")
      expect(externalExecute.mock.calls[0][2].modelRoles).toEqual(modelRoles)
      expect(externalExecute.mock.calls[0][2]).not.toHaveProperty("cogniaModel")
    })

    it("still honours an explicit native-mode override on a pinned config", async () => {
      externalStoreState.agents = {
        strict: { id: "strict", enabled: true, metadata: { preset: "codex" } },
      }
      await dispatchSubagent(pinnedDef, "go", { cogniaModel: null })
      expect(externalExecute.mock.calls[0][2].cogniaModel).toBeNull()
    })

    it.each([
      ["missing", {}],
      ["disabled", { strict: { id: "strict", enabled: false, metadata: { preset: "codex" } } }],
      [
        "preset-mismatch",
        { strict: { id: "strict", enabled: true, metadata: { preset: "gemini-cli" } } },
      ],
    ])("fails a %s pin without running another config", async (problem, agents) => {
      externalStoreState.agents = agents
      const { ExternalAgentBindingError } = jest.requireActual(
        "@/lib/ai/agent/external/config/agent-binding"
      )
      const attempt = dispatchSubagent(pinnedDef, "go")
      await expect(attempt).rejects.toBeInstanceOf(ExternalAgentBindingError)
      await expect(attempt).rejects.toMatchObject({ problem })
      expect(externalExecute).not.toHaveBeenCalled()
      expect(externalAddAgent).not.toHaveBeenCalled()
    })

    it("drops the pin when the caller overrides the preset", async () => {
      externalGetAllAgents.mockReturnValue([
        {
          config: { id: "gem", enabled: true, metadata: { preset: "gemini-cli" } },
          connectionStatus: "connected",
        },
      ])
      await dispatchSubagent(pinnedDef, "go", { externalAgentId: "gemini-cli" })
      expect(externalExecute.mock.calls[0][0]).toBe("gem")
      expect(externalExecute.mock.calls[0][2].cogniaModel).toBeNull()
    })

    it("picks a bare preset's live configs in the documented order", async () => {
      externalGetAllAgents.mockReturnValue([
        {
          config: {
            id: "newer",
            enabled: true,
            metadata: { preset: "codex" },
            createdAt: new Date("2026-01-01"),
          },
          connectionStatus: "disconnected",
        },
        {
          config: {
            id: "older",
            enabled: true,
            metadata: { preset: "codex" },
            createdAt: new Date("2025-01-01"),
          },
          connectionStatus: "disconnected",
        },
      ])
      await dispatchSubagent({ ...externalDef, externalPresetId: "codex" }, "go")
      expect(externalExecute.mock.calls[0][0]).toBe("older")
    })
  })

  it("rejects malformed bindings and bindings without an external runtime before connecting", async () => {
    await expect(
      dispatchSubagent({ ...externalDef, cogniaModel: { providerId: "kimi", modelId: "" } }, "go")
    ).rejects.toThrow("Invalid Cognia model binding")
    await expect(
      dispatchSubagent(
        {
          ...externalDef,
          externalPresetId: undefined,
          cogniaModel: { providerId: "kimi", modelId: "kimi-for-coding" },
        },
        "go"
      )
    ).rejects.toThrow("requires an external subagent preset")
    expect(externalAddAgent).not.toHaveBeenCalled()
    expect(externalExecute).not.toHaveBeenCalled()
  })

  it("preserves an explicit deny-all tool list for external agents", async () => {
    externalCreatePreset.mockReturnValue({ id: "ext-deny", metadata: { preset: "claude-code" } })
    externalExecute.mockResolvedValue({ success: true, finalResponse: "ok" })

    const res = await dispatchSubagent({ ...externalDef, tools: [] }, "build it")

    expect(externalExecute).toHaveBeenCalledWith(
      "ext-deny",
      "build it",
      expect.objectContaining({
        allowedTools: [],
        permissionCeiling: expect.objectContaining({ allowedTools: [], mcpServers: [] }),
      })
    )
    expect(res.toolsAvailable).toBe(false)
  })

  it("enforces toolsEnabled:false, disallowedTools, tools ceiling, and maxTurns on external agents (F04, F05)", async () => {
    externalCreatePreset.mockReturnValue({ id: "ext-strict", metadata: { preset: "pi" } })
    externalExecute.mockResolvedValue({ success: true, finalResponse: "strict ok" })

    const noTools = await dispatchSubagent(
      { ...externalDef, mcpServerIds: ["github"], disallowedTools: ["Bash"], maxTurns: 3 },
      "answer only",
      { toolsEnabled: false }
    )
    expect(externalResolveMcp).not.toHaveBeenCalled()
    expect(noTools.toolsAvailable).toBe(false)
    expect(externalExecute).toHaveBeenLastCalledWith(
      "ext-strict",
      "answer only",
      expect.objectContaining({
        allowedTools: [],
        permissionCeiling: expect.objectContaining({
          allowedTools: [],
          disallowedTools: ["Bash"],
          mcpServers: [],
        }),
        maxSteps: 3,
        maxTurnsCeiling: 3,
      })
    )

    const withTools = await dispatchSubagent(
      { ...externalDef, tools: ["Read"], disallowedTools: ["Write"], maxTurns: 5 },
      "inspect"
    )
    expect(withTools.toolsAvailable).toBe(true)
    expect(externalExecute).toHaveBeenLastCalledWith(
      "ext-strict",
      "inspect",
      expect.objectContaining({
        allowedTools: ["Read"],
        permissionCeiling: expect.objectContaining({
          allowedTools: ["Read"],
          disallowedTools: ["Write"],
        }),
        maxSteps: 5,
        maxTurnsCeiling: 5,
      })
    )
  })

  it("fails closed when settings cannot be read for dispatch policy (F07)", async () => {
    mockGetSettings.mockRejectedValueOnce(new Error("IndexedDB unavailable"))
    const res = await dispatchSubagent(subagent, "blocked")
    expect(res).toMatchObject({
      finishReason: "rejected",
      rejection: { reason: "policy" },
    })
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("projects external A2A taskPause as waiting with full task reference metadata (F10, ADV05)", async () => {
    externalCreatePreset.mockReturnValue({ id: "ext-a2a", metadata: { preset: "a2a" } })
    externalExecute.mockResolvedValue({
      success: true,
      sessionId: "a2a-sess-1",
      finalResponse: "Please provide API key",
      taskPause: {
        reason: "auth-required",
        taskId: "task-1",
        contextId: "ctx-1",
        message: "Please provide API key",
      },
    })
    const res = (await dispatchSubagent(
      externalDef,
      "deploy"
    )) as import("@/types/execution/child-run").SubagentDispatchResultWithPause
    expect(res.finishReason).toBe("waiting")
    expect(res.text).toContain("Please provide API key")
    expect(res.taskPause).toEqual({
      reason: "auth-required",
      taskId: "task-1",
      contextId: "ctx-1",
      message: "Please provide API key",
      agentId: "ext-a2a",
      externalSessionId: "a2a-sess-1",
    })
    const { dispatchResultOutcome } =
      await import("@/lib/ai/agent/execution/delegation/dispatch-error")
    expect(dispatchResultOutcome(res)).toEqual({
      status: "waiting",
      text: "Please provide API key",
      waiting: {
        reason: "auth-required",
        taskId: "task-1",
        contextId: "ctx-1",
        message: "Please provide API key",
        agentId: "ext-a2a",
        externalSessionId: "a2a-sess-1",
      },
    })
  })

  it("forwards declared MCP servers into the external session", async () => {
    externalCreatePreset.mockReturnValue({ id: "ext-2", metadata: { preset: "claude-code" } })
    externalExecute.mockResolvedValue({ success: true, finalResponse: "ok" })
    externalResolveMcp.mockResolvedValue([{ name: "github", command: "gh-mcp", args: [] }])

    await dispatchSubagent({ ...externalDef, mcpServerIds: ["github"] }, "go", { cwd: "/repo" })

    expect(externalResolveMcp).toHaveBeenCalledWith(["github"])
    expect(externalExecute).toHaveBeenCalledWith(
      "ext-2",
      "go",
      expect.objectContaining({
        context: { custom: { mcpServers: [{ name: "github", command: "gh-mcp", args: [] }] } },
      })
    )
  })

  it("does not resolve MCP servers when the subagent declares none", async () => {
    externalCreatePreset.mockReturnValue({ id: "ext-3", metadata: { preset: "claude-code" } })
    externalExecute.mockResolvedValue({ success: true, finalResponse: "ok" })

    await dispatchSubagent(externalDef, "go")

    expect(externalResolveMcp).not.toHaveBeenCalled()
    expect(externalExecute.mock.calls[0][2]).not.toHaveProperty("context")
  })

  it("reuses a live agent already created from the preset", async () => {
    externalGetAllAgents.mockReturnValue([
      { config: { id: "live-9", metadata: { preset: "claude-code" } } },
    ])
    externalIsFromPreset.mockImplementation((...args: unknown[]) => {
      const cfg = args[0] as { metadata?: { preset?: string } }
      return cfg.metadata?.preset === "claude-code" ? "claude-code" : null
    })
    externalExecute.mockResolvedValue({ success: true, finalResponse: "ok" })

    await dispatchSubagent(externalDef, "go")

    expect(externalAddAgent).not.toHaveBeenCalled()
    expect(externalExecute).toHaveBeenCalledWith("live-9", "go", expect.any(Object))
  })

  it("options.externalAgentId overrides the def preset", async () => {
    externalCreatePreset.mockReturnValue({ id: "ext-2", metadata: { preset: "codex" } })
    externalExecute.mockResolvedValue({ success: true, finalResponse: "x" })

    await dispatchSubagent(subagent, "go", { externalAgentId: "codex" })

    expect(externalCreatePreset).toHaveBeenCalledWith("codex")
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("throws when the external preset is unknown", async () => {
    externalCreatePreset.mockReturnValue(null)
    await expect(dispatchSubagent(externalDef, "go")).rejects.toThrow(/not registered/)
  })

  it("throws when the external agent returns success=false", async () => {
    externalCreatePreset.mockReturnValue({ id: "ext-3", metadata: { preset: "claude-code" } })
    externalExecute.mockResolvedValue({ success: false, error: "connect refused" })
    await expect(dispatchSubagent(externalDef, "go")).rejects.toThrow("connect refused")
  })

  it("fails loudly (never silently) when external agents are unsupported", async () => {
    externalSupported.mockReturnValue(false)
    await expect(dispatchSubagent(externalDef, "go")).rejects.toThrow(/desktop app/)
    expect(externalExecute).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled() // did NOT fall back to the built-in engine
  })

  it("derives the external permission mode from the parent ceiling", async () => {
    externalCreatePreset.mockReturnValue({ id: "ext-4", metadata: { preset: "claude-code" } })
    externalExecute.mockResolvedValue({ success: true, finalResponse: "ok" })
    await dispatchSubagent(externalDef, "go", {
      _permissionCeiling: { permissionMode: "plan" },
    })
    expect(externalExecute.mock.calls[0][2]).toMatchObject({ permissionMode: "plan" })
  })

  it("streams external protocol events into _onEvent as CaptureStreamEvents", async () => {
    externalCreatePreset.mockReturnValue({ id: "ext-5", metadata: { preset: "claude-code" } })
    externalExecute.mockImplementation(async (_id: unknown, _prompt: unknown, opts: unknown) => {
      const onEvent = (opts as { onEvent?: (e: unknown) => void }).onEvent
      onEvent?.({
        type: "message_delta",
        timestamp: new Date(),
        delta: { type: "text", text: "hi" },
      })
      onEvent?.({ type: "done", timestamp: new Date(), success: true })
      return { success: true, finalResponse: "hi" }
    })
    const sink = jest.fn()
    await dispatchSubagent(externalDef, "go", { _onEvent: sink })
    expect(sink).toHaveBeenCalledWith({ type: "text-delta", delta: "hi" })
    expect(sink).toHaveBeenCalledTimes(1) // `done` produces no capture event
  })

  it("routes external ACP permission requests through the managed headless tool gate", async () => {
    externalCreatePreset.mockReturnValue({ id: "ext-6", metadata: { preset: "claude-code" } })
    externalExecute.mockImplementation(async (_id: unknown, _prompt: unknown, opts: unknown) => {
      const response = await (
        opts as {
          onPermissionRequest: (request: unknown) => Promise<unknown>
        }
      ).onPermissionRequest({
        id: "permission-1",
        toolInfo: { id: "bash", name: "Bash" },
        rawInput: { command: "pwd" },
        options: [
          { optionId: "yes", name: "Allow", kind: "allow_once" },
          { optionId: "no", name: "Deny", kind: "reject_once" },
        ],
      })
      expect(response).toEqual({
        requestId: "permission-1",
        granted: true,
        optionId: "yes",
        scope: "once",
      })
      return { success: true, finalResponse: "ok" }
    })
    const gate = jest.fn(async () => ({ behavior: "allow" as const }))
    await dispatchSubagent(externalDef, "go", { _canUseTool: gate })
    expect(gate).toHaveBeenCalledWith("Bash", { command: "pwd" }, { signal: undefined })
  })
})

function runCallerEngine() {
  mockLaunchChildRun.mockImplementation(async (input: LaunchChildRunInput) => {
    if (!("engine" in input.target)) throw new Error("expected a caller engine")
    const { startJobExecutionRun } = jest.requireActual<
      typeof import("@/lib/execution/acting-authority")
    >("@/lib/execution/acting-authority")
    const { id: runId } = await startJobExecutionRun(input.childId!)
    const outcome = input.target.engine
      .run(new AbortController().signal, { runId })
      .catch((error: unknown) => ({ status: "failed", error: String(error) }))
    return { started: true, childId: input.childId, executionRunId: runId, outcome }
  })
}

describe("dispatchSubagentAsChildRun", () => {
  const fixture = jest
    .requireActual<typeof import("@/lib/db/test-fixture")>("@/lib/db/test-fixture")
    .createDbTestFixture({ seeded: false })
  beforeAll(async () => fixture.initialize())
  afterAll(async () => fixture.dispose())
  beforeEach(() => mockLaunchChildRun.mockReset())

  it("launches the dispatch as a child run under the run id it reports", async () => {
    runCallerEngine()
    mockExecute.mockResolvedValueOnce({ text: "reviewed", channel: "text" } as never)
    const result = await dispatchSubagentAsChildRun(
      subagent,
      "review this",
      { _runId: "run-1" },
      {
        surface: "plugin",
      }
    )
    expect(result).toMatchObject({ text: "reviewed", runId: "run-1" })
    expect(mockLaunchChildRun).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "reviewer",
        childId: "run-1",
        surface: "plugin",
        target: expect.objectContaining({ kind: "agent", label: "reviewer" }),
      })
    )
    expect(mockLaunchChildRun.mock.calls[0][0]).not.toHaveProperty("parentRunId")
  })

  it("names the parent and the conversation when the caller has them", async () => {
    runCallerEngine()
    mockExecute.mockResolvedValueOnce({ text: "ok", channel: "text" } as never)
    await dispatchSubagentAsChildRun(
      subagent,
      "p",
      {},
      {
        surface: "mcp",
        parentRunId: "execution:tool:t1",
        sessionId: "s1",
      }
    )
    expect(mockLaunchChildRun).toHaveBeenCalledWith(
      expect.objectContaining({ parentRunId: "execution:tool:t1", sessionId: "s1", surface: "mcp" })
    )
    expect(mockExecute.mock.calls.at(-1)![1]).toMatchObject({ calledFrom: "s1" })

    // The job row names the conversation too, but nobody waits for this one.
    mockExecute.mockResolvedValueOnce({ text: "ok", channel: "text" } as never)
    const ran = mockExecute.mock.calls.length
    await dispatchSubagentAsChildRun(
      subagent,
      "p",
      { background: true },
      { surface: "mcp", sessionId: "s1" }
    )
    // The call returned a handle; the run it started settles on its own.
    await (
      await mockLaunchChildRun.mock.results.at(-1)!.value
    ).outcome
    expect(mockExecute.mock.calls.length).toBe(ran + 1)
    expect(mockExecute.mock.calls.at(-1)![1]).toMatchObject({ calledFrom: null })
  })

  describe("with background: true (R05)", () => {
    const background = { background: true, _runId: "bg-1" }

    it("resolves with a handle before the run ends, and registers it for its plugin", async () => {
      runCallerEngine()
      let finish!: (value: unknown) => void
      mockExecute.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)) as never)
      await expect(
        dispatchSubagentAsChildRun(subagent, "p", background, {
          surface: "plugin",
          pluginId: "acme",
        })
      ).resolves.toEqual({
        text: "",
        channel: "text",
        toolsAvailable: false,
        runId: "bg-1",
        backgrounded: true,
      })
      expect(mockLaunchChildRun.mock.calls[0][0].target.background).toEqual({
        kind: "plugin-agent",
        label: "reviewer",
        prompt: "p",
        pluginId: "acme",
      })
      finish({ text: "late", channel: "text" })
    })

    it("refuses at once what could never run", async () => {
      await expect(
        dispatchSubagentAsChildRun("ghost", "p", background, { surface: "plugin" })
      ).rejects.toThrow(/not registered/)
      await expect(
        dispatchSubagentAsChildRun(subagent, "", background, { surface: "plugin" })
      ).rejects.toThrow(/non-empty prompt/)
      expect(mockLaunchChildRun).not.toHaveBeenCalled()
    })

    describe("getSubagentRun", () => {
      const { getDb } = jest.requireActual<typeof import("@/lib/db/schema")>("@/lib/db/schema")
      const record = (over: Record<string, unknown> = {}) =>
        getDb().backgroundTasks.put({
          runId: "bg-1",
          kind: "plugin-agent",
          subagentId: "reviewer",
          prompt: "p",
          sessionId: "",
          host: "renderer",
          startedAt: 1,
          mode: "background",
          pluginId: "acme",
          ...over,
        } as never)
      const childRun = async (end?: boolean | "cancelled") => {
        const authority = jest.requireActual<typeof import("@/lib/execution/acting-authority")>(
          "@/lib/execution/acting-authority"
        )
        await authority.startToolExecutionRun(undefined, { runId: "execution:job:bg-1" })
        if (end !== undefined) await authority.finishToolExecutionRun("execution:job:bg-1", end)
      }
      beforeEach(async () => {
        await fixture.restore()
      })

      it("tells a running run, then its result, as often as it is read", async () => {
        await record()
        await childRun()
        await expect(getSubagentRun("acme", "bg-1")).resolves.toEqual({
          runId: "bg-1",
          status: "running",
        })
        const { finishToolExecutionRun } = jest.requireActual<
          typeof import("@/lib/execution/acting-authority")
        >("@/lib/execution/acting-authority")
        await finishToolExecutionRun("execution:job:bg-1")
        const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 }
        await record({ settledAt: 2, resultText: "done", usage })
        for (let look = 0; look < 2; look++) {
          await expect(getSubagentRun("acme", "bg-1")).resolves.toEqual({
            runId: "bg-1",
            status: "completed",
            text: "done",
            usage,
          })
        }
      })

      it.each([
        ["cancelled" as const, "cancelled"],
        [true, "failed"],
      ])("tells how a run ended: %s", async (end, status) => {
        await record({ settledAt: 2, resultText: "", error: "why" })
        await childRun(end)
        await expect(getSubagentRun("acme", "bg-1")).resolves.toMatchObject({
          status,
          error: "why",
        })
      })

      it("tells nothing about a run of somebody else", async () => {
        await record()
        await expect(getSubagentRun("other", "bg-1")).resolves.toBeUndefined()
        await record({ kind: "subagent" })
        await expect(getSubagentRun("acme", "bg-1")).resolves.toBeUndefined()
        await expect(getSubagentRun("acme", "ghost")).resolves.toBeUndefined()
      })
    })
  })

  it("throws what dispatchSubagent throws, after the run settles", async () => {
    runCallerEngine()
    await expect(
      dispatchSubagentAsChildRun("ghost", "p", {}, { surface: "plugin" })
    ).rejects.toThrow(/not registered/)
  })

  it("throws when the run cannot start, and when the caller's signal was aborted", async () => {
    mockLaunchChildRun.mockResolvedValueOnce({
      started: false,
      reason: "journal_failed",
      detail: "disk full",
    })
    await expect(
      dispatchSubagentAsChildRun(subagent, "p", {}, { surface: "plugin" })
    ).rejects.toThrow("dispatchSubagent: the run could not start (journal_failed: disk full)")

    const controller = new AbortController()
    controller.abort(new Error("caller stopped"))
    mockLaunchChildRun.mockResolvedValueOnce({ started: false, reason: "cancelled" })
    await expect(
      dispatchSubagentAsChildRun(
        subagent,
        "p",
        { abortSignal: controller.signal },
        { surface: "plugin" }
      )
    ).rejects.toThrow("caller stopped")
    expect(mockLaunchChildRun.mock.calls[1][0].signal).toBe(controller.signal)
  })
})

describe("runTeam", () => {
  beforeEach(() => mockLaunchChildRun.mockReset())

  const squadLaunch = (outcome: { status: string }) =>
    mockLaunchChildRun.mockResolvedValueOnce({
      started: true,
      childId: "run_team_1",
      executionRunId: "execution:team:run_team_1",
      outcome: Promise.resolve(outcome),
    })

  it("launches an existing team as a squad child run and returns its outcome", async () => {
    mockTeams.t1 = { id: "t1" }
    squadLaunch({ status: "completed" })
    const res = await runTeam("t1", { ultracode: true })
    expect(mockLaunchChildRun).toHaveBeenCalledWith({
      title: "t1",
      surface: "plugin",
      target: { kind: "squad", squadId: "t1", brief: "", origin: "plugin", ultracode: true },
    })
    expect(res).toEqual({ teamId: "t1", runId: "run_team_1", status: "completed" })
    expect(
      (await import("@/lib/execution/personal-egress")).personalEgressOptionsSource(res)
    ).toEqual({ executionRunId: "execution:team:run_team_1" })
  })

  it("keeps the caller's origin for the gate policy", async () => {
    mockTeams.t1 = { id: "t1" }
    squadLaunch({ status: "failed" })
    const res = await runTeam("t1", { origin: "external" })
    expect(mockLaunchChildRun.mock.calls[0][0]).toMatchObject({
      surface: "mcp",
      target: { origin: "external" },
    })
    expect(res.status).toBe("failed")
  })

  it("throws when the team id is not found", async () => {
    await expect(runTeam("nope")).rejects.toThrow(/not found/)
    expect(mockLaunchChildRun).not.toHaveBeenCalled()
  })

  // Saving it is the launch seam's, once the start is accepted (O25).
  it("hands an ad-hoc team config to the launch and saves nothing itself", async () => {
    squadLaunch({ status: "completed" })
    const config = { id: "adhoc", name: "Ad-hoc" } as never
    const res = await runTeam(config)
    expect(mockUpsertTeam).not.toHaveBeenCalled()
    expect(mockLaunchChildRun.mock.calls[0][0].target).toMatchObject({
      squadId: "adhoc",
      definition: config,
    })
    expect(res.teamId).toBe("adhoc")
  })

  it("launches under the run that asked, and stops with the caller's signal", async () => {
    mockTeams.t1 = { id: "t1" }
    squadLaunch({ status: "cancelled" })
    const { signal } = new AbortController()
    await runTeam("t1", { abortSignal: signal }, { parentRunId: "execution:agent-turn:a" })
    expect(mockLaunchChildRun.mock.calls[0][0]).toMatchObject({
      parentRunId: "execution:agent-turn:a",
      signal,
    })
  })

  it("throws the caller's own reason when it was stopped before the start", async () => {
    mockTeams.t1 = { id: "t1" }
    mockLaunchChildRun.mockResolvedValueOnce({ started: false, reason: "cancelled" })
    const reason = new Error("the person pressed Stop")
    await expect(runTeam("t1", { abortSignal: AbortSignal.abort(reason) })).rejects.toBe(reason)
  })

  it("throws the Squad's refusal", async () => {
    mockTeams.t1 = { id: "t1" }
    mockLaunchChildRun.mockResolvedValueOnce({
      started: false,
      reason: "engine_refused",
      detail: "already_running",
    })
    await expect(runTeam("t1")).rejects.toThrow("Squad run refused: already_running")
  })
})

describe("dispatchSubagent — synthesized SubagentStart / SubagentStop", () => {
  beforeEach(() => mockFireAgentHook.mockClear())

  it("brackets the run with both events, carrying a subagent identity", async () => {
    await dispatchSubagent(subagent, "review this PR")

    const events = mockFireAgentHook.mock.calls.map((c) => (c as unknown[])[0])
    expect(events).toEqual(["SubagentStart", "SubagentStop"])

    const [, startCtx, startOpts] = mockFireAgentHook.mock.calls[0] as unknown as [
      string,
      { agentKind?: string; agentRef?: string },
      { payload?: Record<string, unknown> },
    ]
    // `agents: "subagent"` must scope to exactly these turns.
    expect(startCtx.agentKind).toBe("subagent")
    expect(startCtx.agentRef).toBe(subagent.id)
    // `agent_type` mirrors what the SDK puts on its OWN subagent hook inputs,
    // so a matcher written for SDK-Task subagents also matches these.
    expect(startOpts.payload).toMatchObject({ agent_type: subagent.id })
  })

  it("correlates both events to the same run id", async () => {
    const res = await dispatchSubagent(subagent, "go")
    const payloads = mockFireAgentHook.mock.calls.map(
      (c) => (c as unknown[])[2] as { payload?: { agent_id?: string } }
    )
    expect(payloads[0]!.payload!.agent_id).toBe(res.runId)
    expect(payloads[1]!.payload!.agent_id).toBe(res.runId)
  })

  it("does not fire either event when the dispatch is refused", async () => {
    // A refused dispatch never ran, so an observer must not see a bracket.
    await dispatchSubagent({ ...subagent, disabled: true }, "go").catch(() => {})
    expect(mockFireAgentHook).not.toHaveBeenCalled()
  })

  const stops = () =>
    mockFireAgentHook.mock.calls
      .map((c) => c as unknown[])
      .filter((c) => c[0] === "SubagentStop")
      .map((c) => (c[2] as { payload: Record<string, unknown> }).payload)

  it("closes the bracket when the built-in run throws (F33)", async () => {
    mockRendererTurn.mockRejectedValueOnce(new Error("provider unreachable"))
    await expect(dispatchSubagent(subagent, "go")).rejects.toThrow("provider unreachable")
    const events = mockFireAgentHook.mock.calls.map((c) => (c as unknown[])[0])
    expect(events).toEqual(["SubagentStart", "SubagentStop"])
    expect(stops()).toEqual([expect.objectContaining({ agent_type: "reviewer", success: false })])
  })

  const externalDef: PluginSubagentDef = {
    id: "coder",
    name: "External Coder",
    description: "Codes via an external CLI",
    prompt: "You write code.",
    externalPresetId: "claude-code",
  }

  it("brackets an external CLI subagent like a built-in one (F33)", async () => {
    externalCreatePreset.mockReturnValue({ id: "ext-hooks", metadata: { preset: "claude-code" } })
    externalExecute.mockResolvedValue({ success: true, finalResponse: "done" })
    const res = await dispatchSubagent(externalDef, "build it")
    const events = mockFireAgentHook.mock.calls.map((c) => (c as unknown[])[0])
    expect(events).toEqual(["SubagentStart", "SubagentStop"])
    const [, ctx, opts] = mockFireAgentHook.mock.calls[0] as unknown as [
      string,
      { agentKind?: string; agentRef?: string },
      { payload?: Record<string, unknown> },
    ]
    expect(ctx).toMatchObject({ agentKind: "subagent", agentRef: "coder" })
    expect(opts.payload).toMatchObject({ agent_type: "coder", agent_id: res.runId })
    expect(stops()).toEqual([expect.objectContaining({ agent_id: res.runId, success: true })])
  })

  it("closes an external subagent's bracket when its launch is refused (F33)", async () => {
    externalCreatePreset.mockReturnValue({ id: "ext-refused", metadata: { preset: "claude-code" } })
    placeDispatchedAgentMock.mockRejectedValueOnce(new Error("environment refused"))
    await expect(dispatchSubagent(externalDef, "build it")).rejects.toThrow("environment refused")
    expect(stops()).toEqual([expect.objectContaining({ agent_type: "coder", success: false })])
  })
})

describe("dispatchSubagent definition fidelity", () => {
  it("forwards the definition's deny list and reasoning effort to the executor", async () => {
    await dispatchSubagent(
      { ...subagent, disallowedTools: ["Bash", "Write"], effort: "high" },
      "review this PR"
    )
    expect(mockExecute).toHaveBeenCalledWith(
      "review this PR",
      expect.objectContaining({ disallowedTools: ["Bash", "Write"], effort: "high" })
    )
    // The forwarded list is a copy, never the definition's own array.
    const passed = (mockExecute.mock.calls[0][1] as { disallowedTools: string[] }).disallowedTools
    expect(passed).not.toBe(subagent.disallowedTools)
  })

  it("omits both when the definition sets neither, or an empty deny list", async () => {
    await dispatchSubagent({ ...subagent, disallowedTools: [] }, "go")
    const config = mockExecute.mock.calls[0][1] as Record<string, unknown>
    expect(config).not.toHaveProperty("disallowedTools")
    expect(config).not.toHaveProperty("effort")
  })
})

it("threads a host-owned persistent child session and exact execution identity", async () => {
  mockRendererTurn.mockResolvedValueOnce({ text: "ok", channel: "text", toolsAvailable: false })
  await dispatchSubagent(
    { id: "persistent", name: "Persistent", description: "Review", prompt: "review" },
    "task",
    {
      toolsEnabled: false,
      _runId: "run-owned",
      _sessionId: "child-owned",
    }
  )
  expect(mockRendererTurn).toHaveBeenCalledWith(
    "task",
    expect.objectContaining({ sessionId: "child-owned" }),
    {
      surface: "plugin",
      identity: { runId: "execution:job:run-owned", sessionId: "child-owned" },
    }
  )
})

describe("resolveSubagentExternalTarget", () => {
  const def = (extra: Partial<PluginSubagentDef> = {}) =>
    ({ id: "p:reviewer", name: "Reviewer", prompt: "review", ...extra }) as PluginSubagentDef

  it("is undefined for an in-process subagent", async () => {
    expect(await resolveSubagentExternalTarget(def())).toBeUndefined()
  })

  it("names the def's preset and its exact-config pin", async () => {
    expect(
      await resolveSubagentExternalTarget(
        def({ externalPresetId: "codex", externalAgentConfigId: "cfg-1" })
      )
    ).toEqual({ presetId: "codex", configId: "cfg-1" })
  })

  it("lets options override the preset and drops the old preset's pin", async () => {
    expect(
      await resolveSubagentExternalTarget(
        def({ externalPresetId: "codex", externalAgentConfigId: "cfg-1" }),
        { externalAgentId: "claude-code" }
      )
    ).toEqual({ presetId: "claude-code" })
  })

  it("resolves a registered id, and still reports an option-named agent for an unknown one", async () => {
    mockGetSubagent.mockReturnValueOnce(def({ externalPresetId: "gemini-cli" }))
    expect(await resolveSubagentExternalTarget("reviewer")).toEqual({ presetId: "gemini-cli" })
    mockGetSubagent.mockReturnValueOnce(undefined)
    expect(await resolveSubagentExternalTarget("ghost")).toBeUndefined()
    mockGetSubagent.mockReturnValueOnce(undefined)
    expect(await resolveSubagentExternalTarget("ghost", { externalAgentId: "codex" })).toEqual({
      presetId: "codex",
    })
  })
})

it("launches despite an observe-only authority mismatch", async () => {
  jest
    .mocked(observeActingAuthority)
    .mockResolvedValueOnce({ ok: false, reason: "revision_advanced" })
  const result = await dispatchSubagent(subagent, "review", {
    _actingAuthority: { runId: "parent", revision: 1 },
  })
  expect(result.text).toBe("reviewed")
  expect(observeActingAuthority).toHaveBeenCalledWith("parent", 1, "child-launch")
  expect(mockExecute).toHaveBeenCalled()
})

it("does not wait for observation before running a child", async () => {
  jest.mocked(observeActingAuthority).mockReturnValueOnce(new Promise(() => {}))
  await expect(
    dispatchSubagent(subagent, "review", { _actingAuthority: { runId: "parent", revision: 1 } })
  ).resolves.toMatchObject({ text: "reviewed" })
})

it("dispatches only the owning plugin's projected id through reload, including external checks", async () => {
  const registry = jest.requireActual<typeof import("@/lib/plugin/registries/subagent-registry")>(
    "@/lib/plugin/registries/subagent-registry"
  )
  const owner = "cognia-work-mode"
  mockGetSubagent.mockReturnValue(undefined)
  try {
    for (const id of ["analyst", "researcher", "deliverable-reviewer"]) {
      registry.registerSubagent(id, { ...subagent, id }, { pluginId: owner })
      await expect(dispatchSubagent(owner + ":" + id, "review")).resolves.toMatchObject({
        text: "reviewed",
      })
      await expect(dispatchSubagent("other:" + id, "review")).rejects.toThrow("not registered")
    }
    registry.unregisterSubagentsByPlugin(owner)
    await expect(dispatchSubagent(owner + ":analyst", "review")).rejects.toThrow("not registered")
    registry.registerSubagent(
      "analyst",
      { ...subagent, id: "analyst", externalPresetId: "example" },
      { pluginId: owner }
    )
    await expect(resolveSubagentExternalTarget(owner + ":analyst")).resolves.toMatchObject({
      presetId: "example",
    })
  } finally {
    registry.unregisterSubagentsByPlugin(owner)
  }
})

describe("a dispatch for a conversation in an SSH workspace (ADR-0082 D1.2)", () => {
  const BINDING = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }

  it("runs a built-in child in the remote folder, never in a local directory", async () => {
    await dispatchSubagent(subagent, "review", { cwd: "/local/repo", _remoteWorkspace: BINDING })
    const config = mockRendererTurn.mock.calls[0][1] as Record<string, unknown>
    expect(config).toMatchObject({ remoteWorkspace: BINDING, isDispatchedSubagent: true })
    expect(config).not.toHaveProperty("cwd")
    expect(String(config.systemPrompt)).not.toContain("/local/repo")
  })

  it("refuses a child that would run on an external agent on this desktop", async () => {
    const result = await dispatchSubagent(
      { ...subagent, externalPresetId: "claude-code" },
      "review",
      { _remoteWorkspace: BINDING }
    )
    expect(result).toMatchObject({
      finishReason: "rejected",
      rejection: {
        reason: "policy",
        message: expect.stringMatching(/^externalSubagentRefused .*reviewer/i),
      },
    })
    expect(externalEnsureReady).not.toHaveBeenCalled()
    expect(externalExecute).not.toHaveBeenCalled()
    expect(mockRendererTurn).not.toHaveBeenCalled()
  })

  describe("as a child run", () => {
    const fixture = jest
      .requireActual<typeof import("@/lib/db/test-fixture")>("@/lib/db/test-fixture")
      .createDbTestFixture({ seeded: false })
    beforeAll(async () => fixture.initialize())
    afterAll(async () => fixture.dispose())
    beforeEach(() => {
      mockLaunchChildRun.mockReset()
      // Only the turn's arguments matter here; the turn itself is not run.
      mockRendererTurn.mockResolvedValue({ text: "ok", channel: "text", toolsAvailable: false })
    })

    it("takes the folder from the conversation, never from the caller's arguments", async () => {
      // A plugin's argument is plain JavaScript: it can carry any key.
      const forged = {
        _remoteWorkspace: { kind: "ssh", profileId: "forged", remoteRoot: "/" },
      } as PluginDispatchSubagentOptions
      const { getDb } = jest.requireActual<typeof import("@/lib/db/schema")>("@/lib/db/schema")
      await getDb().sessions.put({
        id: "remote-chat",
        title: "Remote",
        createdAt: 1,
        updatedAt: 1,
        executionContext: {
          location: "local",
          workspaceBinding: BINDING,
          projectId: "",
          projectRoot: "",
          taskWorkspace: { taskId: "t", workspaceKey: "ssh:ssh-1:/srv/app" },
        },
      } as never)
      runCallerEngine()
      await dispatchSubagentAsChildRun(subagent, "p", forged, {
        surface: "plugin",
        sessionId: "remote-chat",
      })
      expect(mockRendererTurn.mock.calls[0][1]).toMatchObject({ remoteWorkspace: BINDING })

      mockRendererTurn.mockClear()
      runCallerEngine()
      await dispatchSubagentAsChildRun(subagent, "p", forged, { surface: "plugin" })
      expect(mockRendererTurn.mock.calls[0][1]).not.toHaveProperty("remoteWorkspace")
    })
  })
})
