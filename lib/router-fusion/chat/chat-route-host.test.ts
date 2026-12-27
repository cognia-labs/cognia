const liveSettings = { routerFusion: { enabled: true } }
jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: { getState: () => ({ settings: liveSettings }) },
}))
const mockLastSucceededSessionRun = jest.fn()
jest.mock("./store-provider", () => ({
  currentFusionStore: async () => ({ lastSucceededSessionRun: mockLastSucceededSessionRun }),
}))

let mockSignIns: ProviderSignIns = { accounts: {}, anthropicHost: null }
jest.mock("@/lib/ai/provider-availability", () => ({
  ...jest.requireActual("@/lib/ai/provider-availability"),
  getProviderSignIns: () => mockSignIns,
}))

import type { AppSettings, Character, ChatSession } from "@cognia/agent-config-types"
import type { ProviderSignIns } from "@/lib/ai/model-options"
import type { RoutingEngineDeps } from "@cognia/provider-routing"

import { createChatRouteHost, engineLaneOf, runtimeEnvironment } from "./chat-route-host"

function deps(): RoutingEngineDeps {
  return {
    getHealthMetrics: () => undefined,
    getCircuitBreakerState: () => "closed",
    isProviderAvailable: () => true,
    getPricing: () => undefined,
  }
}

describe("createChatRouteHost", () => {
  const appSettings = {
    routerFusion: { enabled: true, budgetMode: "strict" },
    customProviders: [
      {
        id: "my-gateway",
        providerId: "my-gateway",
        isCustom: true,
        customName: "Gateway",
        customModelMetadata: { m1: { pricing: { promptPer1M: 3, completionPer1M: 9 } } },
      },
    ],
  } as unknown as AppSettings

  it("carries the thread's engine lane, billed as the account behind it", () => {
    const plain = createChatRouteHost({
      appSettings,
      engine: { planRoute: jest.fn(), deps: deps() },
    })
    expect(plain.engineLane).toBeUndefined()
    const claude = createChatRouteHost({
      appSettings,
      engine: { planRoute: jest.fn(), deps: deps() },
      engineLane: { kind: "claude-code" },
    })
    // The built-in Anthropic entry is an OAuth-capable account.
    expect(claude.engineLane).toEqual({ kind: "claude-code", subscription: true })
    const codex = createChatRouteHost({
      appSettings,
      engine: { planRoute: jest.fn(), deps: deps() },
      engineLane: { kind: "codex", agentId: "c1", defaultModel: "gpt-5" },
    })
    expect(codex.engineLane).toEqual({
      kind: "codex",
      agentId: "c1",
      defaultModel: "gpt-5",
      subscription: true,
    })
  })

  it("asks the subscription registry about the account each engine bills", () => {
    const asked: string[] = []
    const capable = (providerId: string) => {
      asked.push(providerId)
      return false
    }
    expect(engineLaneOf(undefined, capable)).toBeUndefined()
    expect(engineLaneOf({ kind: "claude-code" }, capable)).toEqual({
      kind: "claude-code",
      subscription: false,
    })
    expect(engineLaneOf({ kind: "claude-code", codexPeerAgentId: "cx" }, capable)).toEqual({
      kind: "claude-code",
      subscription: false,
      codexPeer: { agentId: "cx", subscription: false },
    })
    expect(
      engineLaneOf({ kind: "codex", agentId: "c1", defaultModel: null }, capable)
    ).toMatchObject({ subscription: false })
    expect(asked).toEqual(["anthropic", "anthropic", "codex", "codex"])
  })

  it("reads the session's last successful run from the fusion database, for affinity", async () => {
    const host = createChatRouteHost({
      appSettings,
      engine: { planRoute: jest.fn(), deps: deps() },
    })
    mockLastSucceededSessionRun.mockResolvedValueOnce({
      runId: "r1",
      actionId: "direct_baseline",
      roleDeployments: { solver: "openai::gpt-5" },
      status: "succeeded",
    })
    await expect(host.lastSessionRun?.("s1")).resolves.toEqual({
      actionId: "direct_baseline",
      roleDeployments: { solver: "openai::gpt-5" },
    })
    expect(mockLastSucceededSessionRun).toHaveBeenCalledWith("s1")
    mockLastSucceededSessionRun.mockResolvedValueOnce(undefined)
    await expect(host.lastSessionRun?.("s2")).resolves.toBeUndefined()
    // A database it cannot read routes fresh instead of refusing the turn.
    mockLastSucceededSessionRun.mockRejectedValueOnce(new Error("blocked"))
    await expect(host.lastSessionRun?.("s3")).resolves.toBeUndefined()
  })

  it("reads settings, pricing and planning from the app", async () => {
    const planRoute = jest.fn().mockResolvedValue({ selected: {} })
    const host = createChatRouteHost({ appSettings, engine: { planRoute, deps: deps() } })
    expect(host.settings.enabled).toBe(true)
    expect(host.settings.budgetMode).toBe("strict")
    expect(host.pricingOf("my-gateway", "m1")).toMatchObject({ promptPer1M: 3, completionPer1M: 9 })
    await host.planRoute({ surface: "chat", selection: { kind: "auto" } })
    expect(planRoute).toHaveBeenCalledTimes(1)
    expect(host.currentSettings()).toBe(liveSettings)
    expect(host.environment).toBe(runtimeEnvironment())
    expect(host.newId()).not.toBe(host.newId())
  })

  it("knows which providers can be on a subscription and which cannot prove their destination", () => {
    const host = createChatRouteHost({
      appSettings,
      engine: { planRoute: jest.fn(), deps: deps() },
    })
    // A Claude sign-in pays only inside Claude Code.
    expect(host.subscriptionCapable("anthropic")).toBe(false)
    expect(host.subscriptionCapable("codex")).toBe(true)
    expect(host.subscriptionCapable("openai")).toBe(false)
    expect(host.isAggregator("openrouter")).toBe(true)
    expect(host.isAggregator("my-gateway")).toBe(true)
    expect(host.isAggregator("openai")).toBe(false)
  })

  it("asks who pays with the turn's own conversation and agent", () => {
    mockSignIns = { accounts: { codex: false }, anthropicHost: null }
    const capable = (input: Partial<Parameters<typeof createChatRouteHost>[0]>) =>
      createChatRouteHost({
        appSettings,
        engine: { planRoute: jest.fn(), deps: deps() },
        ...input,
      }).subscriptionCapable("codex")
    const session = { id: "s", providerOverride: "codex", accountId: "a" } as ChatSession
    const character = { providerId: "codex", accountIdOverride: "a" } as Character
    expect(capable({})).toBe(false)
    expect(capable({ session })).toBe(true)
    expect(capable({ character })).toBe(true)
  })

  it("maps the build environment", () => {
    expect(runtimeEnvironment()).toBe("test")
  })

  it("carries no classifier and no surface unless the settings and the caller ask for them", () => {
    const host = createChatRouteHost({
      appSettings,
      engine: { planRoute: jest.fn(), deps: deps() },
    })
    expect(host.classify).toBeUndefined()
    expect(host.surface).toBeUndefined()
  })

  it("carries the LLM classifier while it is on, and the surface its creator names", async () => {
    const complete = jest.fn(
      async () =>
        '{"task":"text.transform","ambiguity":"low","tool_need":"none","scope":"single_item","missing_information":[]}'
    )
    const begin = jest.fn(async () => ({
      kind: "granted" as const,
      handle: {
        runId: "r",
        maxOutputTokens: 256,
        succeeded: jest.fn(async () => undefined),
        failed: jest.fn(async () => undefined),
        unknown: jest.fn(async () => undefined),
      },
    }))
    const host = createChatRouteHost({
      appSettings: {
        ...appSettings,
        routerFusion: {
          enabled: true,
          llmClassifier: { enabled: true, routerProviderId: "openai", routerModelId: "gpt-5-mini" },
        },
      } as unknown as AppSettings,
      engine: { planRoute: jest.fn(), deps: deps() },
      surface: "chat",
      classifierDeps: {
        begin,
        buildClient: async () => ({ complete }) as never,
        accountKey: async () => "host-test",
      },
    })
    expect(host.surface).toBe("chat")
    expect(host.classify).toBeDefined()
    const outcome = await host.classify!({
      snapshot: {
        userText: "Rewrite this sentence.",
        trustedConstraints: [],
        phase: "intake",
        failedAttempts: 0,
        verificationKinds: [],
        sourceRevision: null,
        missingInformation: [],
      },
      hints: {},
      surface: "chat",
      workspaceId: null,
    })
    expect(outcome.source).toBe("llm")
    expect(begin).toHaveBeenCalledWith(expect.objectContaining({ surface: "chat" }))
  })
})
