import { ProviderRoutingEngine, RoutingNoCandidatesError } from "@cognia/provider-routing"
import type { RoutingPlan, RoutingRequest } from "@cognia/provider-types/auto-router"
import { DEFAULT_ROUTING_CONFIG, type ModelMapping } from "@cognia/provider-types/model-mapping"
import type { ModelPricing } from "@cognia/provider-types/provider"
import {
  DEFAULT_ROUTER_FUSION_SETTINGS,
  normalizeRouterFusionSettings,
  type RouterFusionSettings,
} from "@cognia/router-fusion/settings/settings"
import type { AppSettings, SendOptions } from "@cognia/agent-config-types"

import { RouteDecisionSchema } from "@cognia/router-fusion"
import type { LlmClient } from "@/lib/twin/distill/llm"

import type { BeginLedgeredUtilityCallInput } from "../gate/utility-ledger"
import { createRouteClassifier } from "../routing/llm-classifier"
import {
  chatFeatures,
  dataClassFor,
  liveRefusalFor,
  sealChatRoute,
  selectChatDeployment,
  type ChatRouteHost,
  type ChatSelectionInput,
} from "./route-chat-turn"

type Ref = { providerId: string; modelId: string }
const GPT: Ref = { providerId: "openai", modelId: "gpt-5" }
const GPT_BACKUP: Ref = { providerId: "azure", modelId: "gpt-5" }
const MINI: Ref = { providerId: "openai", modelId: "gpt-5-mini" }
const CLAUDE: Ref = { providerId: "anthropic", modelId: "claude-opus-5" }
/** A ChatGPT sign-in: the one plan that pays on Cognia's own loop. */
const CODEX: Ref = { providerId: "codex", modelId: "gpt-6.1-sol" }
const PRICEY: Ref = { providerId: "openai", modelId: "o-pro" }

const PRICES: Record<string, Partial<ModelPricing>> = {
  "openai::gpt-5": { promptPer1M: 1, completionPer1M: 2 },
  "azure::gpt-5": { promptPer1M: 1, completionPer1M: 2 },
  "openai::gpt-5-mini": { promptPer1M: 0.1, completionPer1M: 0.4 },
  "anthropic::claude-opus-5": { promptPer1M: 5, completionPer1M: 25 },
  "codex::gpt-6.1-sol": { promptPer1M: 5, completionPer1M: 25 },
  "openai::o-pro": { promptPer1M: 60, completionPer1M: 240 },
}

function planFor(refs: Ref[], request: RoutingRequest): RoutingPlan {
  const candidates = refs.map((ref) => ({
    ...ref,
    deploymentId: `${ref.providerId}::${ref.modelId}`,
    reasonCodes: [],
  }))
  return {
    decisionId: "plan-1",
    surface: "chat",
    requested: request.selection,
    strategy: "priority",
    selected: candidates[0],
    orderedCandidates: candidates,
    reasonCodes: [],
    rejected: [],
    costCap: { capUsd: 0.01, exceeded: true },
    replayPolicy: "pre-commit-only",
    createdAt: 0,
  } as RoutingPlan
}

function makeHost(
  options: {
    settings?: Partial<RouterFusionSettings>
    aliases?: Record<string, Ref[]>
    /** What ordinary Auto offers once no tier can run, and the tiers it looks in before that. */
    auto?: Ref[]
    autoTiers?: Record<string, Ref[]>
    open?: string[]
    /** Tiers that start on a plan that cannot answer, and stay on it. */
    held?: Record<string, Ref>
    current?: AppSettings | undefined
  } = {}
) {
  const aliases = options.aliases ?? { powerful: [GPT, GPT_BACKUP], fast: [MINI] }
  const requests: RoutingRequest[] = []
  let ids = 0
  const settings = normalizeRouterFusionSettings({ ...options.settings })
  const ordinaryAuto = new ProviderRoutingEngine(
    Object.entries(options.autoTiers ?? {}).map(([alias, providers]): ModelMapping => ({
      id: alias,
      alias,
      distribution: "priority",
      enabled: true,
      createdAt: 0,
      updatedAt: 0,
      providers,
    })),
    { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
    {
      getHealthMetrics: () => undefined,
      getCircuitBreakerState: () => "closed",
      isProviderAvailable: () => true,
      getPricing: () => undefined,
      listCandidates: () => options.auto ?? [],
    }
  )
  const host: ChatRouteHost = {
    settings,
    engineDeps: {
      getCapabilities: () => ({ tools: true, vision: true }),
      getContextWindow: () => 200_000,
      isLocalProvider: (id) => id === "ollama",
      getCircuitBreakerState: () => "closed",
      getDeploymentCircuitBreakerState: (key) => (options.open?.includes(key) ? "open" : "closed"),
      isProviderAvailable: () => true,
      isProviderOffered: () => true,
    },
    planRoute: async (request) => {
      requests.push(request)
      const selection = request.selection
      if (selection.kind === "manual") {
        const known = Object.keys(PRICES).includes(`${selection.providerId}::${selection.modelId}`)
        if (!known) throw new RoutingNoCandidatesError(selection.modelId)
        return planFor([{ providerId: selection.providerId, modelId: selection.modelId }], request)
      }
      if (selection.kind === "alias") {
        const held = options.held?.[selection.alias]
        if (held) {
          throw new RoutingNoCandidatesError(
            selection.alias,
            [{ reasonCode: "keeps-plan", count: 1 }],
            { ...held, reasonCode: "circuit-open" }
          )
        }
        const refs = aliases[selection.alias]
        if (!refs?.length) throw new RoutingNoCandidatesError(selection.alias)
        return planFor(refs, request)
      }
      return ordinaryAuto.planRoute(request)
    },
    pricingOf: (providerId, modelId) => PRICES[`${providerId}::${modelId}`] ?? null,
    subscriptionCapable: (providerId) => providerId === "codex",
    isAggregator: (providerId) => providerId === "openrouter",
    currentSettings: () =>
      "current" in options
        ? options.current
        : ({
            routerFusion: {
              ...settings,
              enabled: true,
              surfaces: { ...settings.surfaces, chat: true },
            },
          } as AppSettings),
    environment: "production",
    now: () => Date.UTC(2026, 8, 16),
    newId: () => `id-${++ids}`,
  }
  return { host, requests }
}

function selectionInput(overrides: Partial<ChatSelectionInput> = {}): ChatSelectionInput {
  return {
    selection: { kind: "auto" },
    routingRequest: { surface: "chat", selection: { kind: "auto" } },
    promptText: "What is the capital of France?",
    estimatedInputTokens: 1_000,
    hints: {},
    workspaceId: null,
    hasImages: false,
    needsTools: false,
    ...overrides,
  }
}

async function selected(host: ChatRouteHost, input: ChatSelectionInput) {
  const outcome = await selectChatDeployment(host, input)
  if (outcome.kind !== "selected") throw new Error(`refused: ${outcome.reasons.join(", ")}`)
  return outcome
}

describe("selectChatDeployment", () => {
  it("resolves a manual pick through the engine without the soft cap", async () => {
    const { host, requests } = makeHost()
    const outcome = await selected(host, selectionInput({ selection: { kind: "manual", ...GPT } }))
    expect(outcome).toMatchObject({
      ...GPT,
      actionId: "direct_baseline",
      ruleId: "R1_explicit_action",
    })
    expect(requests[0].maxCostPerRequestUsd).toBe(Number.POSITIVE_INFINITY)
    expect(outcome.plan.costCap).toBeUndefined()
  })

  it("[ACC:ROUTE-08] refuses a pick with no candidate instead of falling back", async () => {
    const { host } = makeHost()
    const outcome = await selectChatDeployment(
      host,
      selectionInput({ selection: { kind: "manual", providerId: "openai", modelId: "retired" } })
    )
    expect(outcome).toEqual({
      kind: "refused",
      code: "ROUTE_NO_SOLUTION",
      reasons: ["NO_CANDIDATES:openai::retired"],
      decision: null,
    })
  })

  it("routes Auto to the baseline action when no rule row is approved (D11)", async () => {
    const { host, requests } = makeHost()
    const outcome = await selected(
      host,
      selectionInput({ promptText: "Translate this to French: hello" })
    )
    expect(outcome).toMatchObject({ ...GPT, actionId: "direct_baseline", ruleId: "R6_baseline" })
    expect(outcome.aliasRefs).toEqual({ powerful: [GPT, GPT_BACKUP], fast: [MINI] })
    // The engine leaves out the models kept from Auto only when it is told who asks.
    expect(requests.map(({ selection }) => selection)).toEqual([
      { kind: "alias", alias: "powerful", forAuto: true },
      { kind: "alias", alias: "fast", forAuto: true },
    ])
  })

  it("routes Auto to the economy action once the user approved that rule row", async () => {
    const { host } = makeHost({ settings: { approvedRuleRows: ["economy_simple"] } })
    const outcome = await selected(
      host,
      selectionInput({ promptText: "Translate this to French: hello" })
    )
    expect(outcome).toMatchObject({
      ...MINI,
      actionId: "direct_economy",
      ruleId: "R2_economy_simple",
    })
  })

  it("skips an unavailable deployment and reports the plan for the one chosen", async () => {
    const { host } = makeHost({ open: ["openai::gpt-5"] })
    const outcome = await selected(host, selectionInput())
    expect(outcome).toMatchObject(GPT_BACKUP)
    expect(outcome.plan.selected).toMatchObject(GPT_BACKUP)
    expect(outcome.plan.orderedCandidates.map((c) => c.providerId)).toEqual(["azure", "openai"])
  })

  it("[ACC:ROUTE-06] refuses Auto with the reasons when no direct action can run", async () => {
    const { host } = makeHost({ aliases: { fast: [MINI] } })
    const outcome = await selectChatDeployment(host, selectionInput())
    expect(outcome.kind).toBe("refused")
    if (outcome.kind !== "refused") return
    expect(outcome.reasons).toEqual([
      "NO_CANDIDATES:alias:powerful",
      "direct_baseline:alias_missing:powerful",
      "direct_economy:RULE_NOT_MATCHED",
    ])
    expect(outcome.decision?.selected_action_id).toBeNull()
  })

  describe("when a tier stays on a plan that cannot answer", () => {
    const economy = { approvedRuleRows: ["economy_simple" as const] }
    const simple = selectionInput({ promptText: "Translate this to French: hello" })
    const held = { fast: CODEX }
    const open = ["codex::gpt-6.1-sol"]

    it("bills no other tier's key for the turn that tier would answer", async () => {
      const { host } = makeHost({ settings: economy, held, open })
      await expect(selectChatDeployment(host, simple)).rejects.toMatchObject({
        alias: "fast",
        keptPlan: CODEX,
      })
    })

    it("answers the turns of the other tiers as before", async () => {
      const { host } = makeHost({ held, open })
      const outcome = await selected(host, simple)
      expect(outcome).toMatchObject({ ...GPT, actionId: "direct_baseline" })
      expect(outcome.aliasRefs).toEqual({ powerful: [GPT, GPT_BACKUP] })
    })

    it("says why a tier the user named does not run", async () => {
      const { host } = makeHost({ held, open })
      const input = selectionInput({ selection: { kind: "alias", alias: "fast" } })
      await expect(selectChatDeployment(host, input)).rejects.toMatchObject({ keptPlan: CODEX })
    })
  })

  describe("when no tier can run", () => {
    it("runs what ordinary Auto picks, with the turn's facts and no classification", async () => {
      const { host } = makeHost({ aliases: {}, auto: [GPT, CLAUDE] })
      host.classify = jest.fn()
      const selection = await selected(host, selectionInput({ needsTools: true }))
      expect(selection).toMatchObject({ ...GPT, ruleId: null, needsTools: true })
      expect(host.classify).not.toHaveBeenCalled()
      const seal = sealChatRoute(host, {
        selection,
        ...GPT,
        credentials: { apiKey: "sk" },
        sessionId: "session-1",
        maxOutputTokens: undefined,
      })
      if (seal.kind !== "stamped") throw new Error(seal.kind)
      expect(seal.decision.reason_codes).toContain("selection:auto")
    })

    it("skips a provider the project's data is not granted to", async () => {
      const settings = {
        defaultDataClass: "restricted" as const,
        restrictedGrantProviderIds: ["azure"],
      }
      const { host } = makeHost({
        settings,
        aliases: {},
        auto: [GPT, CLAUDE, GPT_BACKUP],
        current: {
          providerSettings: { openai: { enabled: true }, azure: { enabled: true } },
          routerFusion: { enabled: true, surfaces: { chat: true }, ...settings },
        } as unknown as AppSettings,
      })
      expect(await selected(host, selectionInput())).toMatchObject(GPT_BACKUP)
    })

    it("skips a model a strict budget has no price for, and says why when none is left", async () => {
      const unpriced = { providerId: "openai", modelId: "unpriced" }
      const strict = { settings: { budgetMode: "strict" as const }, aliases: {} }
      const { host } = makeHost({ ...strict, auto: [unpriced, GPT] })
      expect(await selected(host, selectionInput())).toMatchObject(GPT)

      const none = makeHost({ ...strict, auto: [unpriced] })
      expect(await selectChatDeployment(none.host, selectionInput())).toMatchObject({
        kind: "refused",
        reasons: expect.arrayContaining([
          "NO_CANDIDATES:alias:powerful",
          expect.stringContaining("PRICE_NOT_AUDITED"),
        ]),
      })
    })

    it("goes on to the next rung when nothing in the first one fits", async () => {
      const long = selectionInput({ estimatedInputTokens: 120_000 })
      // The tier names a dear model of the very provider whose other model fits.
      const { host } = makeHost({
        aliases: {},
        autoTiers: { balanced: [PRICEY] },
        auto: [PRICEY, MINI],
      })
      const { plan, ...pick } = await selected(host, long)
      expect(pick).toMatchObject(MINI)
      expect(plan.orderedCandidates).toHaveLength(1)
      expect(plan.rejected).toEqual([{ reasonCode: "budget-exceeded", count: 1 }])
    })

    it("finds the one model that fits behind any number that do not", async () => {
      const dear = Array.from({ length: 40 }, (_, i) => ({
        providerId: "openai",
        modelId: `d-${i}`,
      }))
      const { host, requests } = makeHost({
        settings: { budgetMode: "strict" },
        aliases: {},
        auto: [...dear, GPT],
      })
      expect(await selected(host, selectionInput())).toMatchObject(GPT)
      // One plan, so the difficulty judge is asked once.
      expect(requests.filter(({ selection }) => selection.kind === "auto")).toHaveLength(1)
    })

    it("asks for the grant of a provider the settings have no row for", async () => {
      const settings = {
        defaultDataClass: "restricted" as const,
        restrictedGrantProviderIds: ["openai"],
      }
      // Signing in to a plan creates no row.
      const { host } = makeHost({ settings, aliases: {}, auto: [CODEX, GPT] })
      const { plan, ...pick } = await selected(host, selectionInput())
      expect(pick).toMatchObject(GPT)
      expect(plan.orderedCandidates.map(({ providerId }) => providerId)).toEqual(["openai"])
      expect(plan.rejected).toEqual([{ reasonCode: "data-policy", count: 1 }])
    })

    it("says what stood in the way of each provider, not only of the first", async () => {
      const settings = {
        defaultDataClass: "restricted" as const,
        restrictedGrantProviderIds: ["openai"],
      }
      const { host } = makeHost({ settings, aliases: {}, auto: [GPT_BACKUP, PRICEY] })
      const outcome = await selectChatDeployment(
        host,
        selectionInput({ estimatedInputTokens: 120_000 })
      )
      if (outcome.kind !== "refused") throw new Error(outcome.kind)
      const about = (reason: string) => outcome.reasons.filter((line) => line.endsWith(reason))
      expect(about("RESTRICTED_NOT_GRANTED")).toEqual([
        "direct_baseline:solver:azure::gpt-5:RESTRICTED_NOT_GRANTED",
      ])
      expect(about("BUDGET_EXCEEDS_RUN_AVAILABLE")).toEqual([
        "direct_baseline:solver:openai::o-pro:BUDGET_EXCEEDS_RUN_AVAILABLE",
      ])
    })

    it("does not hold a plan's quota to the run cap, which the seal would not apply", async () => {
      const { host } = makeHost({ aliases: {}, auto: [CODEX, MINI] })
      const long = selectionInput({ estimatedInputTokens: 120_000 })
      const selection = await selected(host, long)
      expect(selection).toMatchObject(CODEX)
      const seal = (credentials: SendOptions["providerCredentials"]) =>
        sealChatRoute(host, {
          selection,
          ...CODEX,
          credentials,
          sessionId: "session-1",
          maxOutputTokens: undefined,
        })
      expect(seal({ apiKey: "chatgpt", plan: true })).toEqual({ kind: "unledgered" })
      expect(seal({ apiKey: "sk" })).toMatchObject({
        kind: "refused",
        reasons: [expect.stringContaining("BUDGET_EXCEEDS_RUN_AVAILABLE")],
      })
    })

    it("leaves it to ordinary Auto to say that nothing can run", async () => {
      const { host } = makeHost({ aliases: {} })
      await expect(selectChatDeployment(host, selectionInput())).rejects.toBeInstanceOf(
        RoutingNoCandidatesError
      )
    })
  })

  it("does not require a tool-capable model for a turn without tools", async () => {
    const { host } = makeHost()
    const outcome = await selected(
      host,
      selectionInput({ promptText: "Fix the failing test in auth.ts" })
    )
    expect(outcome.features.tool_need).toBe("none")
    const withTools = await selected(
      host,
      selectionInput({ promptText: "Fix the failing test in auth.ts", needsTools: true })
    )
    expect(withTools.features.tool_need).not.toBe("none")
  })
})

describe("sealChatRoute", () => {
  it("stamps a metered turn on Cognia's loop: per-call ledger, run cap, pinned output bound", async () => {
    const { host } = makeHost()
    const selection = await selected(host, selectionInput())
    const seal = sealChatRoute(host, {
      selection,
      ...GPT,
      credentials: { apiKey: "sk" },
      sessionId: "session-1",
      maxOutputTokens: undefined,
    })
    expect(seal.kind).toBe("stamped")
    if (seal.kind !== "stamped") return
    expect(seal.stamp).toMatchObject({
      actionId: "direct_baseline",
      ruleId: "R6_baseline",
      deploymentId: "openai::gpt-5",
      capMicrousd: 500_000,
      priceKnown: true,
      acceptanceProfile: "text_basic",
      budgetMode: "tracked",
    })
    expect(seal.stamp).not.toHaveProperty("lane")
    // 1,000 input tokens at the highest input tier (1h cache write, $2/M) + 8,192 output at $2/M.
    expect(seal.stamp.reserveEstimateMicrousd).toBe(2_000 + 16_384)
    expect(seal.ledger).toEqual({
      runId: seal.stamp.runId,
      transportAttempts: 2,
      deploymentId: "openai::gpt-5",
    })
    expect(seal.maxOutputTokens).toBe(8192)
    expect(seal.decision.reason_codes).toEqual(
      expect.arrayContaining(["selection:auto", "selected_by:R6_baseline", "billing:metered"])
    )
    expect(seal.prepared).toMatchObject({
      sessionId: "session-1",
      maxModelCalls: 256,
      deadlineMs: 3_600_000,
    })
  })

  it("leaves a turn on a plan's quota unledgered: the plan, not the ledger, bounds it", async () => {
    const { host } = makeHost()
    const selection = await selected(
      host,
      selectionInput({ selection: { kind: "manual", ...CODEX } })
    )
    const seal = sealChatRoute(host, {
      selection,
      ...CODEX,
      credentials: { apiKey: "chatgpt", plan: true },
      sessionId: "session-1",
      maxOutputTokens: 4_000,
    })
    expect(seal).toEqual({ kind: "unledgered" })
  })

  it("asks for the grant of restricted data on a plan too", async () => {
    const seal = async (restrictedGrantProviderIds: string[]) => {
      const { host } = makeHost({
        settings: { defaultDataClass: "restricted", restrictedGrantProviderIds },
      })
      return sealChatRoute(host, {
        selection: await selected(
          host,
          selectionInput({ selection: { kind: "manual", ...CODEX } })
        ),
        ...CODEX,
        credentials: { apiKey: "chatgpt", plan: true },
        sessionId: "session-1",
        maxOutputTokens: undefined,
      })
    }
    expect(await seal([])).toMatchObject({
      kind: "refused",
      reasons: [expect.stringContaining("RESTRICTED_NOT_GRANTED")],
    })
    expect(await seal(["codex"])).toEqual({ kind: "unledgered" })
  })

  it("prices the same model from its API key when the account is metered", async () => {
    const { host } = makeHost()
    const selection = await selected(
      host,
      selectionInput({ selection: { kind: "manual", ...CLAUDE } })
    )
    const seal = sealChatRoute(host, {
      selection,
      ...CLAUDE,
      credentials: { apiKey: "sk" },
      sessionId: "session-1",
      maxOutputTokens: 4_000,
    })
    expect(seal.kind).toBe("stamped")
    if (seal.kind !== "stamped") return
    expect(seal.stamp.reserveEstimateMicrousd).toBeGreaterThan(0)
    expect(seal.maxOutputTokens).toBe(4_000)
    expect(seal.decision.reason_codes).toContain("billing:metered")
  })

  it("[ACC:ROUTE-08] refuses a deployment whose reserve exceeds the run cap", async () => {
    const { host } = makeHost()
    const selection = await selected(
      host,
      selectionInput({ selection: { kind: "manual", ...PRICEY } })
    )
    const seal = sealChatRoute(host, {
      selection,
      ...PRICEY,
      credentials: {},
      sessionId: "session-1",
      maxOutputTokens: undefined,
    })
    expect(seal.kind).toBe("refused")
    if (seal.kind !== "refused") return
    expect(seal.reasons).toContain("direct_baseline:BUDGET_EXCEEDS_RUN_AVAILABLE")
  })

  it("refuses an unpriced deployment under a strict budget", async () => {
    const { host } = makeHost({ settings: { budgetMode: "strict" } })
    const unpriced = { providerId: "openai", modelId: "gpt-5" }
    const selection = await selected(
      host,
      selectionInput({ selection: { kind: "manual", ...unpriced } })
    )
    host.pricingOf = () => null
    const seal = sealChatRoute(host, {
      selection,
      ...unpriced,
      credentials: {},
      sessionId: "session-1",
      maxOutputTokens: undefined,
    })
    expect(seal.kind).toBe("refused")
    if (seal.kind !== "refused") return
    expect(seal.reasons.some((r) => r.includes("PRICE_NOT_AUDITED"))).toBe(true)
  })

  it("sends a conversation longer than every window, which the runtime compacts", async () => {
    const long = { estimatedInputTokens: 250_000 }
    for (const [selection, options] of [
      [{ kind: "manual", ...GPT }, {}],
      [{ kind: "auto" }, {}],
      [{ kind: "auto" }, { aliases: {}, auto: [GPT] }],
    ] as const) {
      const { host } = makeHost(options as Parameters<typeof makeHost>[0])
      const pick = await selected(host, selectionInput({ selection, ...long }))
      const seal = sealChatRoute(host, {
        selection: pick,
        providerId: pick.providerId,
        modelId: pick.modelId,
        credentials: undefined,
        sessionId: "s",
        maxOutputTokens: undefined,
      })
      expect(seal).toMatchObject({ kind: "stamped" })
    }
  })

  it("keeps Auto on the tier whose window holds the conversation", async () => {
    const { host } = makeHost()
    host.engineDeps.getContextWindow = (_provider, model) =>
      model === GPT.modelId ? 200_000 : 32_000
    const long = selectionInput({
      promptText: "Translate this to French: hello",
      estimatedInputTokens: 150_000,
    })
    const { plan: _plan, ...pick } = await selected(host, long)
    expect(pick).toMatchObject(GPT)
    // The model the row names is too small, though another one here is not.
    const cheap = makeHost({ settings: { approvedRuleRows: ["economy_simple"] } })
    cheap.host.engineDeps.getContextWindow = host.engineDeps.getContextWindow
    expect(await selected(cheap.host, long)).toMatchObject(GPT)
  })

  it("compacts for the baseline tier when only a tier the turn may not use has room", async () => {
    const { host } = makeHost()
    host.engineDeps.getContextWindow = (_provider, model) =>
      model === MINI.modelId ? 1_000_000 : 200_000
    const long = selectionInput({
      promptText: "Translate this to French: hello",
      estimatedInputTokens: 250_000,
    })
    expect(await selected(host, long)).toMatchObject(GPT)
    // A row that lets the turn use the roomy tier keeps the conversation whole.
    const cheap = makeHost({ settings: { approvedRuleRows: ["economy_simple"] } })
    cheap.host.engineDeps.getContextWindow = host.engineDeps.getContextWindow
    expect(await selected(cheap.host, long)).toMatchObject(MINI)
  })

  it("never refuses a named model for a window nobody declared", async () => {
    const long = { estimatedInputTokens: 150_000 }
    const sealed = async (selection: ChatSelectionInput["selection"]) => {
      const { host } = makeHost()
      host.engineDeps.getCapabilities = () => undefined
      host.engineDeps.getContextWindow = (_provider, _model, options) =>
        options?.guess ? 32_000 : undefined
      const selection_ = await selected(host, selectionInput({ selection, ...long }))
      return sealChatRoute(host, {
        selection: selection_,
        providerId: selection_.providerId,
        modelId: selection_.modelId,
        credentials: undefined,
        sessionId: "s",
        maxOutputTokens: undefined,
      })
    }
    for (const selection of [
      { kind: "manual" as const, ...GPT },
      { kind: "alias" as const, alias: "powerful" },
    ]) {
      expect(await sealed(selection)).toMatchObject({ kind: "stamped" })
    }
  })

  it("routes for the model a late plugin patch switched to", async () => {
    const { host } = makeHost()
    const selection = await selected(host, selectionInput())
    const seal = sealChatRoute(host, {
      selection,
      ...MINI,
      credentials: {},
      sessionId: "session-1",
      maxOutputTokens: undefined,
    })
    expect(seal.kind === "stamped" && seal.stamp.deploymentId).toBe("openai::gpt-5-mini")
  })
})

describe("route helpers", () => {
  it("[ACC:AUTH-07] refuses at reservation time what settings no longer allow", () => {
    const { host } = makeHost()
    expect(liveRefusalFor(host, "openai::gpt-5", "internal")).toBeNull()
    expect(liveRefusalFor(host, "openai::gpt-5", "restricted")).toBe("RESTRICTED_NOT_GRANTED")
    expect(liveRefusalFor(host, "ollama::llama", "restricted")).toBeNull()
    expect(liveRefusalFor(host, "garbage", "internal")).toBe("DEPLOYMENT_UNKNOWN")
    host.engineDeps.isProviderAvailable = (id) => id !== "openai"
    expect(liveRefusalFor(host, "openai::gpt-5", "internal")).toBe("PROVIDER_UNAVAILABLE")
    const off = makeHost({ current: {} as AppSettings }).host
    expect(liveRefusalFor(off, "openai::gpt-5", "internal")).toBe("ROUTER_FUSION_DISABLED")
    // The route's own facts are a snapshot; a switch turned off since is read live.
    const turnedOff = makeHost().host
    const now = turnedOff.currentSettings()
    turnedOff.currentSettings = () =>
      ({ ...now, providerSettings: { openai: { enabled: false } } }) as unknown as AppSettings
    expect(liveRefusalFor(turnedOff, "openai::gpt-5", "internal")).toBe("PROVIDER_UNAVAILABLE")
    // A custom provider that was removed since: nothing in the settings names it any more.
    expect(liveRefusalFor(turnedOff, "my-relay::gpt-5", "internal")).toBe("PROVIDER_UNAVAILABLE")
  })

  it("lets explicit work run with only Router + Fusion on, and ordinary traffic by its switch", () => {
    // Never configured: Router + Fusion is on, chat routing is off, the Agents ledger is on.
    const fresh = makeHost({ current: {} as AppSettings }).host
    expect(liveRefusalFor(fresh, "openai::gpt-5", "internal", "chat", true)).toBeNull()
    expect(liveRefusalFor(fresh, "openai::gpt-5", "internal", "agentsWorkflows")).toBeNull()
    expect(liveRefusalFor(fresh, "openai::gpt-5", "internal", "gatewayRuns")).toBe(
      "ROUTER_FUSION_DISABLED"
    )
    const masterOff = makeHost({
      current: { routerFusion: { enabled: false, surfaces: { chat: true } } } as AppSettings,
    }).host
    expect(liveRefusalFor(masterOff, "openai::gpt-5", "internal", "chat", true)).toBe(
      "ROUTER_FUSION_DISABLED"
    )
    expect(liveRefusalFor(masterOff, "openai::gpt-5", "internal")).toBe("ROUTER_FUSION_DISABLED")
    // An engine lane answers for the provider behind it.
    expect(liveRefusalFor(fresh, "claude-code::sonnet", "restricted", "chat", true)).toBe(
      "RESTRICTED_NOT_GRANTED"
    )
  })

  it("lets a workspace raise the data class but never lower it", () => {
    const settings = normalizeRouterFusionSettings({
      defaultDataClass: "internal",
      dataClassByWorkspaceId: { secret: "restricted", open: "public" },
    })
    expect(dataClassFor(settings, "secret")).toBe("restricted")
    expect(dataClassFor(settings, "open")).toBe("internal")
    expect(dataClassFor(DEFAULT_ROUTER_FUSION_SETTINGS, null)).toBe("internal")
  })

  it("never pauses a chat turn for missing information", () => {
    expect(chatFeatures("", {}).missing_information).toEqual([])
    expect(chatFeatures("", {}).task).toBe("unknown")
  })
})

// ── the opt-in LLM classifier (D18, B5) at the chat entry point ───────────────

let classifierAccounts = 0

/**
 * The real classifier with its ledger and client faked at the seams: `begin`
 * grants every call (the handle records how it was booked) and the router
 * model answers with `reply`.
 */
function classifierFor(
  reply: (prompt: string, options?: { abortSignal?: AbortSignal }) => Promise<string>,
  classifier: Record<string, unknown> = {}
) {
  const begins: BeginLedgeredUtilityCallInput[] = []
  const handle = {
    runId: "classifier-run",
    maxOutputTokens: 256,
    succeeded: jest.fn(async () => undefined),
    failed: jest.fn(async () => undefined),
    unknown: jest.fn(async () => undefined),
  }
  const complete = jest.fn(reply)
  const account = `chat-account-${++classifierAccounts}`
  const classify = createRouteClassifier(
    {
      routerFusion: {
        enabled: true,
        surfaces: { chat: true },
        llmClassifier: {
          enabled: true,
          routerProviderId: "openai",
          routerModelId: "gpt-5-mini",
          ...classifier,
        },
      },
    } as unknown as AppSettings,
    {
      begin: async (input) => {
        begins.push(input)
        return { kind: "granted", handle }
      },
      buildClient: async () => ({ complete }) as unknown as LlmClient,
      accountKey: async () => account,
    }
  )
  if (!classify) throw new Error("the classifier should be on")
  return { classify, begins, handle, complete }
}

const TRANSFORM = JSON.stringify({
  task: "text.transform",
  ambiguity: "low",
  tool_need: "none",
  scope: "single_item",
  missing_information: [],
})

describe("selectChatDeployment with the LLM classifier (D18)", () => {
  it("routes an Auto turn by the model's labels and records them in the sealed decision", async () => {
    // By the rules this is a knowledge question: the baseline answers it.
    const rulesOnly = makeHost({ settings: { approvedRuleRows: ["economy_simple"] } })
    expect(await selected(rulesOnly.host, selectionInput())).toMatchObject({
      ...GPT,
      actionId: "direct_baseline",
    })

    const { host } = makeHost({ settings: { approvedRuleRows: ["economy_simple"] } })
    const { classify, begins, handle } = classifierFor(async () => TRANSFORM)
    host.classify = classify
    const selection = await selected(host, selectionInput())
    expect(selection).toMatchObject({
      ...MINI,
      actionId: "direct_economy",
      ruleId: "R2_economy_simple",
      features: { task: "text.transform" },
      classification: {
        classifierVersion: "classifier-1",
        reasonCodes: ["classifier_source:llm"],
      },
    })
    // One ledgered call, booked on the chat surface and settled.
    expect(begins).toHaveLength(1)
    expect(begins[0]).toMatchObject({
      surface: "chat",
      origin: "utility",
      featureId: "router-fusion-classifier",
      providerId: "openai",
      modelId: "gpt-5-mini",
    })
    expect(handle.succeeded).toHaveBeenCalledTimes(1)

    const seal = sealChatRoute(host, {
      selection,
      ...MINI,
      credentials: { apiKey: "sk" },
      sessionId: "session-1",
      maxOutputTokens: undefined,
    })
    if (seal.kind !== "stamped") {
      throw new Error(seal.kind === "refused" ? `refused: ${seal.reasons.join(", ")}` : seal.kind)
    }
    expect(seal.decision.classifier_version).toBe("classifier-1")
    expect(seal.decision.reason_codes).toEqual(
      expect.arrayContaining([
        "classifier:classifier-1",
        "classifier_source:llm",
        "selected_by:R2_economy_simple",
      ])
    )
    // The strict contract has no room for anything else: the codes carry it.
    const uuid = "33333333-3333-4333-8333-333333333333"
    expect(
      RouteDecisionSchema.parse({ ...seal.decision, decision_id: uuid, run_id: uuid })
    ).toMatchObject({ classifier_version: "classifier-1" })
  })

  it("[ACC:ROUTE-03] routes by the rules when the classifier times out, with the call's cost kept and the reason recorded", async () => {
    const { host } = makeHost({ settings: { approvedRuleRows: ["economy_simple"] } })
    const { classify, handle } = classifierFor(
      (_prompt, options) =>
        new Promise<string>((_resolve, reject) => {
          options?.abortSignal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
          )
        }),
      { timeoutMs: 25 }
    )
    host.classify = classify
    const started = Date.now()
    const selection = await selected(host, selectionInput())
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(selection).toMatchObject({
      ...GPT,
      actionId: "direct_baseline",
      ruleId: "R6_baseline",
      classification: {
        classifierVersion: "rules-1",
        reasonCodes: ["classifier_source:rules_fallback", "classifier_fallback:timeout"],
      },
    })
    // The call was sent: the ledgered client books it UNKNOWN, never free.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(handle.unknown).toHaveBeenCalledWith("aborted_before_answer")
    expect(handle.succeeded).not.toHaveBeenCalled()

    const seal = sealChatRoute(host, {
      selection,
      ...GPT,
      credentials: undefined,
      sessionId: "session-1",
      maxOutputTokens: undefined,
    })
    if (seal.kind !== "stamped") throw new Error("refused")
    expect(seal.decision.classifier_version).toBe("rules-1")
    expect(seal.decision.reason_codes).toEqual(
      expect.arrayContaining(["classifier_source:rules_fallback", "classifier_fallback:timeout"])
    )
  })

  it("[ACC:ROUTE-03] routes by the rules on an invalid answer, which stays booked", async () => {
    const { host } = makeHost({ settings: { approvedRuleRows: ["economy_simple"] } })
    const { classify, handle } = classifierFor(async () => "{task: text.transform}")
    host.classify = classify
    const selection = await selected(host, selectionInput())
    expect(selection).toMatchObject({
      actionId: "direct_baseline",
      classification: {
        reasonCodes: ["classifier_source:rules_fallback", "classifier_fallback:invalid_json"],
      },
    })
    expect(handle.succeeded).toHaveBeenCalledTimes(1)
  })

  it("records the classification on a refusal too", async () => {
    // Every deployment's breaker is open: nothing can serve the turn.
    const { host } = makeHost({ open: ["openai::gpt-5", "azure::gpt-5", "openai::gpt-5-mini"] })
    host.classify = classifierFor(async () => TRANSFORM).classify
    const outcome = await selectChatDeployment(host, selectionInput())
    expect(outcome.kind).toBe("refused")
    if (outcome.kind === "refused")
      expect(outcome.decision?.reason_codes).toContain("classifier_source:llm")
  })

  it("never spends a classification on a pinned model or alias", async () => {
    const { host } = makeHost()
    const { classify, complete } = classifierFor(async () => TRANSFORM)
    host.classify = classify
    const manual = await selected(host, selectionInput({ selection: { kind: "manual", ...GPT } }))
    const alias = await selected(
      host,
      selectionInput({ selection: { kind: "alias", alias: "fast" } })
    )
    expect(complete).not.toHaveBeenCalled()
    expect(manual.classification).toBeUndefined()
    expect(alias.classification).toBeUndefined()
  })
})
