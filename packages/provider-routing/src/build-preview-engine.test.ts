// Coverage for the shared routing-engine factory — deps read the live
// in-memory stores + given settings; selection answers "what would the next
// send pick right now" with zero side effects.

import {
  buildRoutingEngine,
  buildRoutingEngineDeps,
  tierRankingInput,
  type RoutingEngineSettings,
} from "./build-preview-engine"
import { RoutingNoCandidatesError } from "./provider-routing-engine"
import {
  resetProviderRoutingRuntimeAdaptersForTesting,
  setProviderRoutingRuntimeAdapters,
} from "./runtime-adapters"
import type { CircuitBreakerStateValue } from "@cognia/provider-types/circuit-breaker"
import { getModelContextWindow } from "@cognia/provider-types/context-window"
import type { ProviderHealthMetrics } from "@cognia/provider-types/health-metrics"
import type { RoutingRequest } from "@cognia/provider-types/auto-router"
import type { ModelMapping } from "@cognia/provider-types/model-mapping"
import type { CustomProviderSettings, UserProviderSettings } from "@cognia/provider-types/provider"
import {
  __resetOpenRouterCatalogCacheForTesting,
  primeOpenRouterCatalogCache,
} from "@cognia/provider-core/providers/openrouter-catalog-sync"
import {
  getProviderDefinition,
  registerProviderDefinition,
  unregisterProvider,
} from "@cognia/provider-core/providers/provider-loader"

const dynamicProviderId = "routing-example:subscription"
function registerSubscriptionModel() {
  registerProviderDefinition(
    {
      id: dynamicProviderId,
      name: "Subscription",
      type: "cloud",
      protocol: "anthropic",
      apiKeyRequired: true,
      baseURLRequired: false,
      defaultModel: "account-model",
      defaultEnabled: false,
      category: "specialized",
      models: [
        {
          id: "account-model",
          name: "Account",
          contextLength: 1000000,
          maxInputTokens: 950000,
          maxOutputTokens: 1000,
          supportsTools: true,
          supportsVision: true,
          supportsAudio: false,
          supportsVideo: false,
          supportsStreaming: true,
          knownFields: [
            "id",
            "contextLength",
            "maxInputTokens",
            "maxOutputTokens",
            "supportsTools",
            "supportsVision",
            "supportsStreaming",
          ],
        },
      ],
    },
    "plugin"
  )
}

const mapping = (alias: string, providers: ModelMapping["providers"]): ModelMapping => ({
  id: `m-${alias}`,
  alias,
  providers,
  distribution: "priority",
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
})

const viaAlias = (alias: string): RoutingRequest => ({
  surface: "chat",
  selection: { kind: "alias", alias },
})

/** The provider an alias goes to under these settings. */
const servedBy = async (engine: ReturnType<typeof buildRoutingEngine>, alias = "fast") =>
  (await engine.planRoute(viaAlias(alias))).selected.providerId

const ps = (id: string, enabled = true): UserProviderSettings =>
  ({ providerId: id, enabled, defaultModel: "" }) as UserProviderSettings

const custom = (id: string, over: Partial<CustomProviderSettings> = {}) =>
  ({ id, name: id, enabled: true, defaultModel: "", ...over }) as CustomProviderSettings

const health = (
  providerId: string,
  overrides: Partial<ProviderHealthMetrics> = {}
): ProviderHealthMetrics => ({
  providerId,
  totalRequests: 1,
  totalSuccesses: 1,
  totalErrors: 0,
  successRate: 1,
  latencyP50: 100,
  latencyP95: 100,
  latencyAvg: 100,
  totalCost: 0,
  uptimePercent: 1,
  lastRequestAt: 1,
  lastErrorAt: null,
  latencyTrend: [],
  errorRateTrend: [],
  ...overrides,
})

let providerHealth: Record<string, ProviderHealthMetrics | undefined>
let deploymentHealth: Record<string, ProviderHealthMetrics | undefined>
let providerCircuit: Record<string, CircuitBreakerStateValue>
let deploymentCircuit: Record<string, CircuitBreakerStateValue>
let todaySpend: Record<string, number>
let providerRate: Record<string, { rpm: number; tpm: number }>
let deploymentRate: Record<string, { rpm: number; tpm: number }>
let providerInFlight: Record<string, number>
let deploymentInFlight: Record<string, number>
let circuitEnabled: boolean
let circuitSettings: Record<string, unknown>

beforeEach(() => {
  resetProviderRoutingRuntimeAdaptersForTesting()
  providerHealth = {}
  deploymentHealth = {}
  providerCircuit = {}
  deploymentCircuit = {}
  todaySpend = {}
  providerRate = {}
  deploymentRate = {}
  providerInFlight = {}
  deploymentInFlight = {}
  circuitEnabled = false
  circuitSettings = {}
  setProviderRoutingRuntimeAdapters({
    getHealthMetrics: (id) => providerHealth[id],
    getDeploymentHealth: (key) => deploymentHealth[key],
    getCircuitBreakerState: (id) => providerCircuit[id] ?? "closed",
    getDeploymentCircuitBreakerState: (key) => deploymentCircuit[key] ?? "closed",
    getTodaySpend: (id) => todaySpend[id] ?? 0,
    getRate: (id) => providerRate[id] ?? { rpm: 0, tpm: 0 },
    getDeploymentRate: (key) => deploymentRate[key] ?? { rpm: 0, tpm: 0 },
    getInFlight: (id) => providerInFlight[id] ?? 0,
    getDeploymentInFlight: (key) => deploymentInFlight[key] ?? 0,
    setCircuitBreakerEnabled: (enabled) => {
      circuitEnabled = enabled
    },
    setCircuitBreakerSettings: (settings) => {
      circuitSettings = { ...circuitSettings, ...settings }
    },
  })
})

afterEach(() => {
  resetProviderRoutingRuntimeAdaptersForTesting()
  unregisterProvider(dynamicProviderId)
})

describe("buildRoutingEngine", () => {
  it("resolves an alias through the live engine (quality = first entry)", async () => {
    const engine = buildRoutingEngine({
      modelMappings: [
        mapping("fast", [
          { providerId: "groq", modelId: "llama-3.3-70b-versatile" },
          { providerId: "openai", modelId: "gpt-4o-mini" },
        ]),
      ],
      routingConfig: {
        strategy: "quality",
        providerConstraints: [],
        maxFallbackAttempts: 3,
      },
      providerSettings: { groq: ps("groq"), openai: ps("openai") },
      customProviders: [],
    })
    const plan = await engine.planRoute(viaAlias("fast"))
    expect(plan.orderedCandidates.map((candidate) => candidate.providerId)).toEqual([
      "groq",
      "openai",
    ])
  })

  it("refuses an alias the settings do not define", async () => {
    const engine = buildRoutingEngine({ modelMappings: [] })
    await expect(engine.planRoute(viaAlias("nope"))).rejects.toBeInstanceOf(
      RoutingNoCandidatesError
    )
  })

  it("lets a deps override steer least-busy away from a loaded provider", async () => {
    // The inbound gateway needs this: its own in-flight load lives in the Rust
    // process, not in the renderer store the default deps read, so it folds the
    // per-request counts in here. Without the override least-busy sees 0
    // everywhere and always picks the first entry.
    const settings = {
      modelMappings: [
        mapping("fast", [
          { providerId: "groq", modelId: "llama-3.3-70b-versatile" },
          { providerId: "openai", modelId: "gpt-4o-mini" },
        ]),
      ],
      routingConfig: {
        strategy: "least-busy" as const,
        providerConstraints: [],
        maxFallbackAttempts: 3,
      },
      providerSettings: { groq: ps("groq"), openai: ps("openai") },
      customProviders: [],
    }

    // Baseline: nothing in flight → first entry wins.
    expect(await servedBy(buildRoutingEngine(settings))).toBe("groq")

    // groq reported busy → least-busy must move to openai.
    const steered = buildRoutingEngine(settings, {
      overrides: { getInFlight: (id) => (id === "groq" ? 7 : 0) },
    })
    expect(await servedBy(steered)).toBe("openai")
  })

  it("merges overrides over the store deps instead of replacing them", async () => {
    // If `{ ...deps, ...overrides }` ever regressed to just `overrides`, every
    // other dep would go undefined and the engine would silently fall back to
    // its permissive defaults — disabling the enabled-flag, breaker, cost and
    // health filters for GATEWAY decisions only (the sole caller passing
    // overrides). Steering alone can't see that, so pin a dep the override
    // does NOT supply: `openai` is disabled and must stay unselectable even
    // while the override pushes least-busy away from groq.
    const engine = buildRoutingEngine(
      {
        modelMappings: [
          mapping("fast", [
            { providerId: "groq", modelId: "llama-3.3-70b-versatile" },
            { providerId: "openai", modelId: "gpt-4o-mini" },
          ]),
        ],
        routingConfig: {
          strategy: "least-busy" as const,
          providerConstraints: [],
          maxFallbackAttempts: 3,
        },
        providerSettings: { groq: ps("groq"), openai: ps("openai", false) },
        customProviders: [],
      },
      { overrides: { getInFlight: (id) => (id === "groq" ? 7 : 0) } }
    )
    // `isProviderAvailable` came from the store deps, so the disabled provider
    // is filtered out and busy-but-enabled groq still wins.
    expect(await servedBy(engine)).toBe("groq")
  })
})

describe("buildRoutingEngineDeps", () => {
  it("uses dynamic subscription context, input and output limits", () => {
    registerSubscriptionModel()
    const deps = buildRoutingEngineDeps({
      providerSettings: { [dynamicProviderId]: ps(dynamicProviderId) },
    })
    expect(deps.getContextWindow?.(dynamicProviderId, "account-model")).toBe(950000)
    expect(deps.getCapabilities?.(dynamicProviderId, "account-model")).toMatchObject({
      tools: true,
      vision: true,
      contextTokens: 1000000,
    })
  })

  it("merges smaller account limits and explicit false with remaining declared capabilities", () => {
    registerSubscriptionModel()
    const deps = buildRoutingEngineDeps({
      providerSettings: {
        [dynamicProviderId]: {
          ...ps(dynamicProviderId),
          discoveredModels: [
            {
              id: "account-model",
              contextLength: 128000,
              maxInputTokens: 120000,
              maxOutputTokens: 512,
              supportsTools: false,
            },
          ],
        },
      },
    })
    expect(deps.getContextWindow?.(dynamicProviderId, "account-model")).toBe(120000)
    expect(deps.getCapabilities?.(dynamicProviderId, "account-model")).toMatchObject({
      tools: false,
      vision: true,
      streaming: true,
      contextTokens: 128000,
    })
    const outputLimited = buildRoutingEngineDeps({
      providerSettings: {
        [dynamicProviderId]: {
          ...ps(dynamicProviderId),
          discoveredModels: [
            {
              id: "account-model",
              contextLength: 128000,
              maxInputTokens: 128000,
              maxOutputTokens: 512,
            },
          ],
        },
      },
    })
    expect(outputLimited.getContextWindow?.(dynamicProviderId, "account-model")).toBe(127488)
  })

  it("ignores synthesized discovery flags and unknown zero context", () => {
    registerSubscriptionModel()
    const deps = buildRoutingEngineDeps({
      providerSettings: {
        [dynamicProviderId]: {
          ...ps(dynamicProviderId),
          discoveredModels: [
            {
              id: "account-model",
              contextLength: 0,
              supportsVision: false,
              supportsStreaming: false,
              knownFields: ["id"],
            },
          ],
        },
      },
    })
    expect(deps.getCapabilities?.(dynamicProviderId, "account-model")).toMatchObject({
      vision: true,
      streaming: true,
      contextTokens: 1000000,
    })
    expect(deps.getCapabilities?.(dynamicProviderId, "account-model")?.audio).toBeUndefined()
    expect(deps.getContextWindow?.(dynamicProviderId, "account-model")).toBe(950000)
  })

  it("keeps legacy ID-only subscription models routable without claiming rich capabilities", () => {
    registerSubscriptionModel()
    const definition = getProviderDefinition(dynamicProviderId)!
    registerProviderDefinition(
      {
        ...definition,
        models: definition.models.map((model) => ({ ...model, knownFields: ["id"] })),
      },
      "plugin"
    )
    const settings = { providerSettings: { [dynamicProviderId]: ps(dynamicProviderId) } }
    const compatible = buildRoutingEngineDeps(settings).getCapabilities?.(
      dynamicProviderId,
      "account-model"
    )
    expect(compatible?.streaming).toBe(true)
    expect(compatible?.tools).toBeUndefined()
    expect(compatible?.vision).toBeUndefined()
    expect(compatible?.contextTokens).toBeUndefined()
    const explicit = buildRoutingEngineDeps({
      providerSettings: {
        [dynamicProviderId]: {
          ...ps(dynamicProviderId),
          discoveredModels: [
            {
              id: "account-model",
              supportsStreaming: false,
              knownFields: ["id", "supportsStreaming"],
            },
          ],
        },
      },
    })
    expect(explicit.getCapabilities?.(dynamicProviderId, "account-model")?.streaming).toBe(false)
  })

  it("keeps manual custom overrides while subscription metadata follows account discovery", () => {
    const provider = custom("custom", {
      defaultModel: "m",
      discoveredModels: [{ id: "m", contextLength: 64000, supportsVision: false }],
      customModelMetadata: {
        m: { id: "m", contextLength: 128000, maxOutputTokens: 1000, supportsVision: true },
      },
    })
    const manual = buildRoutingEngineDeps({ customProviders: [provider] })
    expect(manual.getContextWindow?.("custom", "m")).toBe(127000)
    expect(manual.getCapabilities?.("custom", "m")?.vision).toBe(true)
    const subscription = buildRoutingEngineDeps({
      customProviders: [{ ...provider, subscription: {} }],
    })
    expect(subscription.getContextWindow?.("custom", "m")).toBe(63000)
    expect(subscription.getCapabilities?.("custom", "m")?.vision).toBe(false)
  })

  it("follows a catalog that changes under the same settings", () => {
    const settings = {
      providerSettings: {
        [dynamicProviderId]: ps(dynamicProviderId),
        openrouter: ps("openrouter"),
      },
    }
    const deps = buildRoutingEngineDeps(settings)
    const offered = (modelId: string) =>
      deps.listCandidates!("fast").some((candidate) => candidate.modelId === modelId)
    try {
      expect(offered("account-model")).toBe(false)
      registerSubscriptionModel()
      expect(offered("account-model")).toBe(true)
      unregisterProvider(dynamicProviderId)
      expect(offered("account-model")).toBe(false)

      const live = (id: string, extra = {}) => ({
        id: "singleton" as const,
        fetchedAt: 1,
        source: "remote" as const,
        models: [{ id, supportsVision: true, contextLength: 32_000, ...extra }],
      })
      primeOpenRouterCatalogCache(live("first/model"))
      expect(offered("first/model")).toBe(true)
      expect(deps.getCapabilities!("openrouter", "first/model")).toMatchObject({
        vision: true,
        streaming: true,
        contextTokens: 32_000,
      })
      primeOpenRouterCatalogCache(live("second/model", { supportsEmbedding: true }))
      expect(offered("first/model")).toBe(false)
      expect(offered("second/model")).toBe(false)
    } finally {
      __resetOpenRouterCatalogCacheForTesting()
    }
  })

  it("marks uncatalogued custom provider models as streaming-capable", () => {
    const deps = buildRoutingEngineDeps({
      customProviders: [custom("my-gateway", { defaultModel: "custom-model" })],
    })

    expect(deps.getCapabilities?.("my-gateway", "custom-model")).toEqual({ streaming: true })
    // The same for a local engine, whose panel stores no capabilities at all.
    expect(deps.getCapabilities?.("ollama", "llama3.1")).toEqual({ streaming: true })
  })

  it("projects discovered and custom capability metadata into live deps", () => {
    const deps = buildRoutingEngineDeps({
      providerSettings: {
        openai: {
          ...ps("openai"),
          discoveredModels: [
            {
              id: "vision-tools",
              supportsTools: true,
              supportsVision: true,
              supportsStreaming: false,
              contextLength: 64_000,
            } as never,
          ],
        },
      },
      customProviders: [
        {
          id: "custom",
          providerId: "custom",
          enabled: true,
          defaultModel: "custom-model",
          models: ["custom-model"],
          discoveredModels: [{ id: "custom-model", contextLength: 32_000, maxOutputTokens: 1_000 }],
          customModelMetadata: {
            "custom-model": {
              capabilities: {
                vision: true,
                functionCalling: true,
                streaming: true,
              },
            },
          },
        },
      ] as never,
    })

    expect(deps.listCandidates?.("balanced")).toEqual(
      expect.arrayContaining([
        { providerId: "openai", modelId: "vision-tools" },
        { providerId: "custom", modelId: "custom-model" },
      ])
    )
    expect(deps.getCapabilities?.("openai", "vision-tools")).toMatchObject({
      tools: true,
      vision: true,
      streaming: false,
      contextTokens: 64_000,
    })
    expect(deps.getCapabilities?.("custom", "custom-model")).toMatchObject({
      tools: true,
      vision: true,
      streaming: true,
      contextTokens: 32_000,
    })
    expect(deps.getContextWindow?.("custom", "custom-model")).toBe(31_000)
    // Nothing is known of it, which is not the same as knowing it cannot.
    expect(deps.getCapabilities?.("custom", "unknown")).toEqual({ streaming: true })
  })

  it("decides locality by the address the settings give", () => {
    expect(buildRoutingEngineDeps({}).isLocalProvider?.("ollama")).toBe(true)
    expect(
      buildRoutingEngineDeps({
        providerSettings: { ollama: { ...ps("ollama"), baseURL: "https://gpu.example.com" } },
      }).isLocalProvider?.("ollama")
    ).toBe(false)
  })

  it("treats a provider with an explicit enabled:false as unavailable", () => {
    const deps = buildRoutingEngineDeps({
      providerSettings: { openai: ps("openai", false) },
      customProviders: [],
    })
    expect(deps.isProviderAvailable("openai")).toBe(false)
    expect(deps.isProviderAvailable("anthropic")).toBe(true)
  })

  it("treats an enabled custom provider as available", () => {
    const deps = buildRoutingEngineDeps({
      providerSettings: {},
      customProviders: [
        { id: "my-local", providerId: "my-local", enabled: true, defaultModel: "" },
      ] as never,
    })
    expect(deps.isProviderAvailable("my-local")).toBe(true)
  })

  it("reads today's spend from the cost mirror", () => {
    todaySpend.openai = 4.2
    const deps = buildRoutingEngineDeps({})
    expect(deps.getTodaySpend?.("openai")).toBeCloseTo(4.2)
  })

  it("reads the trailing-minute rate from the rate store", () => {
    providerRate.openai = { rpm: 1, tpm: 500 }
    const deps = buildRoutingEngineDeps({})
    expect(deps.getRate?.("openai").rpm).toBe(1)
  })

  it("resolves a usable context window (raw minus reserve, never negative)", () => {
    const deps = buildRoutingEngineDeps({})
    expect(deps.getContextWindow?.("openai", "gpt-4o")).toBe(120_000)
  })

  it("reports no-info health metrics for an unseen provider", () => {
    const deps = buildRoutingEngineDeps({})
    expect(deps.getHealthMetrics("never-seen")).toBeUndefined()
  })

  it("returns real health metrics once a provider has recorded requests", () => {
    providerHealth.openai = health("openai", { latencyP50: 120 })
    const deps = buildRoutingEngineDeps({})
    expect(deps.getHealthMetrics("openai")?.totalRequests).toBe(1)
  })

  it("wires deployment-level accessors to the live stores", () => {
    deploymentHealth["openai::gpt-4o"] = health("openai")
    deploymentRate["openai::gpt-4o"] = { rpm: 1, tpm: 500 }
    const deps = buildRoutingEngineDeps({})
    expect(deps.getDeploymentHealth?.("openai::gpt-4o")?.totalRequests).toBe(1)
    expect(deps.getDeploymentHealth?.("openai::never-seen")).toBeUndefined()
    expect(deps.getDeploymentCircuitBreakerState?.("openai::gpt-4o")).toBe("closed")
    expect(deps.getDeploymentRate?.("openai::gpt-4o")).toEqual({ rpm: 1, tpm: 500 })
    expect(deps.getDeploymentInFlight?.("openai::gpt-4o")).toBe(0)
    // Affinity accessors round-trip through the session-affinity store.
    expect(deps.getSessionDeployment?.("never-pinned")).toBeUndefined()
    expect(() => deps.releaseSessionDeployment?.("never-pinned")).not.toThrow()
  })

  it("keeps a provider whose one model has tripped, and only skips that model", async () => {
    deploymentCircuit["openai::gpt-4o-mini"] = "open"
    const settings = {
      providerSettings: { openai: ps("openai") },
      modelMappings: [
        mapping("fast", [
          { providerId: "openai", modelId: "gpt-4o-mini" },
          { providerId: "openai", modelId: "gpt-4o" },
        ]),
      ],
    }
    expect(buildRoutingEngineDeps(settings).isProviderAvailable("openai")).toBe(true)
    for (const request of [viaAlias("fast"), { surface: "chat", selection: { kind: "auto" } }]) {
      const plan = await buildRoutingEngine(settings).planRoute(request as RoutingRequest)
      expect(plan.selected).toMatchObject({ providerId: "openai", modelId: "gpt-4o" })
      expect(plan.rejected).toEqual([{ reasonCode: "circuit-open", count: 1 }])
    }
  })

  it("runs no model the user turned off, unless it is named by hand", async () => {
    const settings = {
      providerSettings: {
        anthropic: ps("anthropic", false),
        openai: { ...ps("openai"), enabledModels: ["gpt-4o"], defaultModel: "gpt-4o" },
      },
      modelMappings: [
        mapping("fast", [
          { providerId: "openai", modelId: "gpt-4o-mini" },
          { providerId: "openai", modelId: "not-in-any-list" },
          { providerId: "openai", modelId: "gpt-4o" },
        ]),
      ],
    }
    const engine = buildRoutingEngine(settings)
    const served = async (selection: RoutingRequest["selection"]) =>
      (await engine.planRoute({ surface: "chat", selection })).orderedCandidates.map(
        ({ modelId }) => modelId
      )
    expect(await served({ kind: "alias", alias: "fast" })).toEqual(["gpt-4o"])
    expect(await served({ kind: "auto" })).toEqual(["gpt-4o"])
    const manual = { kind: "manual", providerId: "openai", modelId: "gpt-4o-mini" } as const
    expect(await served(manual)).toEqual(["gpt-4o-mini"])

    // An open provider that only does not list a model has not turned it off.
    const open = { ...settings, providerSettings: { openai: ps("openai") } }
    const plan = await buildRoutingEngine(open).planRoute(viaAlias("fast"))
    expect(plan.orderedCandidates).toHaveLength(3)
  })

  it("treats a disabled custom provider as unavailable", () => {
    const deps = buildRoutingEngineDeps({
      providerSettings: { off: ps("off", false) },
      customProviders: [
        { id: "off", providerId: "off", enabled: false, defaultModel: "" },
      ] as never,
    })
    expect(deps.isProviderAvailable("off")).toBe(false)
  })

  it("guesses an undeclared window only when asked, as every other reader does", () => {
    const deps = buildRoutingEngineDeps({
      customProviders: [
        custom("relay", { discoveredModels: [{ id: "input-only", maxInputTokens: 30_000 }] }),
      ],
    })
    const windowOf = (id: string) => deps.getContextWindow?.("relay", id)
    const guessOf = (id: string) => deps.getContextWindow?.("relay", id, { guess: true })
    for (const id of ["claude-opus-5", "gpt-5.5", "gemini-4-pro", "totally-unknown-model"]) {
      expect(windowOf(id)).toBeUndefined()
      expect(guessOf(id)).toBe(getModelContextWindow(id) - 8_000)
    }
    // The answer does not take the whole of a small window.
    expect(guessOf("gpt-4")).toBe(5_461)
    // A declared input limit is no guess.
    expect(windowOf("input-only")).toBe(30_000)
    expect(guessOf("input-only")).toBe(30_000)
  })

  it("returns zero spend/rate for fresh stores", () => {
    const deps = buildRoutingEngineDeps({})
    expect(deps.getTodaySpend?.("nobody")).toBe(0)
    expect(deps.getRate?.("nobody")).toEqual({ rpm: 0, tpm: 0 })
  })

  it("falls back to DEFAULT_ROUTING_CONFIG when settings carry none", async () => {
    const engine = buildRoutingEngine({
      modelMappings: [mapping("fast", [{ providerId: "groq", modelId: "llama" }])],
      providerSettings: { groq: ps("groq") },
    })
    // balanced (the default strategy) still resolves the single entry.
    expect(await servedBy(engine)).toBe("groq")
  })
})

describe("applyCircuitBreakerSettings", () => {
  const baseConfig = {
    strategy: "balanced" as const,
    providerConstraints: [],
    maxFallbackAttempts: 3,
  }

  it("hydrates global enable + defaults from the persisted block", async () => {
    const { applyCircuitBreakerSettings } = await import("./build-preview-engine")
    applyCircuitBreakerSettings({
      ...baseConfig,
      circuitBreaker: { enabled: true, failureThreshold: 2, failureRateThreshold: 0.4 },
    })
    expect(circuitEnabled).toBe(true)
    expect(circuitSettings.failureThreshold).toBe(2)
    expect(circuitSettings.failureRateThreshold).toBe(0.4)
    // Disable flows through too.
    applyCircuitBreakerSettings({ ...baseConfig, circuitBreaker: { enabled: false } })
    expect(circuitEnabled).toBe(false)
  })

  it("ships enabled with conservative thresholds in DEFAULT_ROUTING_CONFIG", async () => {
    const { applyCircuitBreakerSettings } = await import("./build-preview-engine")
    const { DEFAULT_ROUTING_CONFIG } = await import("@cognia/provider-types/model-mapping")
    expect(DEFAULT_ROUTING_CONFIG.circuitBreaker).toBeDefined()
    expect(DEFAULT_ROUTING_CONFIG.circuitBreaker?.enabled).toBe(true)
    expect(DEFAULT_ROUTING_CONFIG.circuitBreaker?.failureRateThreshold).toBe(0.5)
    expect(DEFAULT_ROUTING_CONFIG.circuitBreaker?.minRequestVolume).toBe(10)
    circuitEnabled = false
    applyCircuitBreakerSettings(DEFAULT_ROUTING_CONFIG)
    expect(circuitEnabled).toBe(true)
  })

  it("leaves the store untouched when no circuitBreaker block is persisted", async () => {
    const { applyCircuitBreakerSettings } = await import("./build-preview-engine")
    circuitEnabled = true
    applyCircuitBreakerSettings(baseConfig)
    expect(circuitEnabled).toBe(true)
  })
})

it("keeps SIWC outside implicit candidates and mapping availability while allowing an explicit primary", () => {
  const settings: RoutingEngineSettings = {
    customProviders: [
      custom("siwc", { apiProtocol: "chatgpt-siwc", defaultModel: "m", customModels: ["m"] }),
    ],
    providerSettings: {},
  }
  const implicit = buildRoutingEngineDeps(settings)
  expect(implicit.isProviderAvailable("siwc")).toBe(false)
  expect(
    implicit.listCandidates?.("fast").some((candidate) => candidate.providerId === "siwc")
  ).toBe(false)
  const explicit = buildRoutingEngineDeps(settings, { explicitProviderId: "siwc" })
  expect(explicit.isProviderAvailable("siwc")).toBe(true)
  expect(
    explicit.listCandidates?.("fast").some((candidate) => candidate.providerId === "siwc")
  ).toBe(false)
})

describe("which providers a route may use", () => {
  const settings: RoutingEngineSettings = {
    defaultProvider: "groq",
    providerSettings: {
      openai: ps("openai"),
      groq: ps("groq"),
      deepseek: ps("deepseek"),
      mistral: ps("mistral", false),
      "gone-plugin:api": ps("gone-plugin:api"),
      "removed-custom": ps("removed-custom"),
    },
  }

  /** `anthropic` and every provider not named here have no answer. */
  const signedIn = (answers: Record<string, "ready" | "needs_setup">) =>
    setProviderRoutingRuntimeAdapters({
      getProviderReadiness: (providerId) => answers[providerId] ?? "unknown",
    })

  it("lists the ready ones first, the default provider leading, and drops what cannot run", () => {
    signedIn({ openai: "ready", groq: "ready", deepseek: "needs_setup" })
    const input = tierRankingInput(settings)
    expect(input.providerIds).toEqual(["groq", "openai", "anthropic"])
    expect([...input.unconfirmed!]).toEqual(["anthropic"])
  })

  it("keeps an unanswered default behind the providers known to be ready", () => {
    signedIn({ openai: "ready" })
    const input = tierRankingInput(settings)
    expect(input.providerIds).toEqual(["openai", "groq", "anthropic", "deepseek"])
    expect([...input.unconfirmed!]).toEqual(["groq", "anthropic", "deepseek"])
  })

  it("does not lead Auto with a cheaper model of a provider that may not be signed in", async () => {
    signedIn({ xai: "ready" })
    const engine = buildRoutingEngine({ providerSettings: { xai: ps("xai") } })
    const plan = await engine.planRoute({
      surface: "chat",
      selection: { kind: "auto" },
      promptText: "hi",
    })
    expect(plan.selected.providerId).toBe("xai")
    expect(plan.orderedCandidates.map((candidate) => candidate.providerId)).toContain("anthropic")
  })

  it.each([
    ["one that needs a key", "deepseek", false],
    ["one that is switched off", "mistral", false],
    ["a removed custom provider", "removed-custom", false],
    ["an unloaded plugin's", "gone-plugin:api", false],
    ["one nobody asked about", "anthropic", true],
    ["a ready one", "openai", true],
  ])("answers availability for %s", (_name, providerId, available) => {
    signedIn({ openai: "ready", groq: "ready", deepseek: "needs_setup" })
    expect(buildRoutingEngineDeps(settings).isProviderAvailable(providerId)).toBe(available)
  })

  it("sends an alias past a provider that was never set up", async () => {
    signedIn({ openai: "ready", groq: "needs_setup" })
    const engine = buildRoutingEngine({
      ...settings,
      modelMappings: [
        mapping("fast", [
          { providerId: "removed-custom", modelId: "m" },
          { providerId: "groq", modelId: "llama-3.3-70b-versatile" },
          { providerId: "openai", modelId: "gpt-4o-mini" },
        ]),
      ],
    })
    const plan = await engine.planRoute(viaAlias("fast"))
    expect(plan.orderedCandidates.map((candidate) => candidate.providerId)).toEqual(["openai"])
    expect(plan.rejected).toEqual([{ reasonCode: "provider-unavailable", count: 2 }])
  })

  it("sends Auto to the only provider with a key, with and without tiers", async () => {
    signedIn({ openai: "ready", anthropic: "needs_setup" })
    const onlyOpenAI = { providerSettings: { openai: ps("openai") } }
    for (const promptText of ["hi", "Prove this theorem step by step, then optimize the proof."]) {
      const plan = await buildRoutingEngine(onlyOpenAI).planRoute({
        surface: "chat",
        selection: { kind: "auto" },
        promptText,
        requirements: { streaming: true },
      })
      expect(plan.selected.providerId).toBe("openai")
    }
  })

  it("routes to a discovered local model although its panel stores no capabilities", async () => {
    const engine = buildRoutingEngine({
      modelMappings: [mapping("balanced", [{ providerId: "ollama", modelId: "llama3.1" }])],
      providerSettings: {
        ollama: { ...ps("ollama"), discoveredModels: [{ id: "llama3.1" }] },
      },
    })
    const plan = await engine.planRoute({
      ...viaAlias("balanced"),
      requirements: { streaming: true, tools: false },
    })
    expect(plan.selected).toMatchObject({ providerId: "ollama", modelId: "llama3.1" })
  })

  it("routes an alias to a model outside the provider's default", async () => {
    const engine = buildRoutingEngine({
      modelMappings: [mapping("fast", [{ providerId: "openai", modelId: "gpt-4o-mini" }])],
      providerSettings: { openai: { ...ps("openai"), defaultModel: "gpt-4o" } },
    })
    const plan = await engine.planRoute({
      ...viaAlias("fast"),
      requirements: { streaming: true, tools: true },
    })
    expect(plan.selected.modelId).toBe("gpt-4o-mini")
  })

  describe("a manual pick", () => {
    const pick = (providerId: string): RoutingRequest => ({
      surface: "chat",
      selection: { kind: "manual", providerId, modelId: "m" },
    })

    it.each(["deepseek", "anthropic"])("may name %s, set up or not", async (providerId) => {
      signedIn({ deepseek: "needs_setup" })
      const plan = await buildRoutingEngine(settings).planRoute(pick(providerId))
      expect(plan.selected).toMatchObject({ providerId, modelId: "m" })
    })

    it.each(["mistral", "removed-custom", "gone-plugin:api"])(
      "refuses %s, which is switched off or gone",
      async (providerId) => {
        signedIn({ [providerId]: "ready" })
        await expect(
          buildRoutingEngine(settings).planRoute(pick(providerId))
        ).rejects.toMatchObject({
          message: expect.stringMatching(/^No viable provider for /),
          rejected: [{ reasonCode: "provider-unavailable", count: 1 }],
        })
      }
    )

    it("may name a custom provider while it is switched on", async () => {
      const plan = await buildRoutingEngine({ customProviders: [custom("mine")] }).planRoute(
        pick("mine")
      )
      expect(plan.selected.providerId).toBe("mine")
      await expect(
        buildRoutingEngine({ customProviders: [custom("mine", { enabled: false })] }).planRoute(
          pick("mine")
        )
      ).rejects.toBeInstanceOf(RoutingNoCandidatesError)
    })
  })

  it("keeps a model out of Auto's candidates and not out of an alias", async () => {
    const engine = buildRoutingEngine({
      modelMappings: [mapping("mine", [{ providerId: "openai", modelId: "gpt-4o" }])],
      providerSettings: {
        openai: {
          ...ps("openai"),
          enabledModels: ["gpt-4o", "gpt-4o-mini"],
          autoExcludedModels: ["gpt-4o"],
        },
        anthropic: ps("anthropic", false),
      },
    })
    const auto = await engine.planRoute({
      surface: "chat",
      selection: { kind: "auto" },
      promptText: "hi",
    })
    expect(auto.orderedCandidates.map((candidate) => candidate.modelId)).toEqual(["gpt-4o-mini"])
    expect((await engine.planRoute(viaAlias("mine"))).selected.modelId).toBe("gpt-4o")
  })
})
