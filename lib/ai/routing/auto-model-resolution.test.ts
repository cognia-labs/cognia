import type { AppSettings } from "@cognia/agent-config-types"
import type { ModelMapping } from "@cognia/provider-types/model-mapping"
import {
  resetProviderRoutingRuntimeAdaptersForTesting,
  setProviderRoutingRuntimeAdapters,
} from "@cognia/provider-routing/runtime-adapters"
import {
  cheapestTierModelOf,
  resolveAliasModel,
  resolveAutoFallbackModel,
  resolveRoleTierModel,
} from "./auto-model-resolution"

function mapping(
  alias: string,
  providers: Array<{ providerId: string; modelId: string }>,
  enabled = true
): ModelMapping {
  return {
    id: `m-${alias}`,
    alias,
    providers,
    distribution: "priority",
    enabled,
    createdAt: 1,
    updatedAt: 1,
  }
}

function settings(modelMappings: ModelMapping[], candidateAliases?: string[]): AppSettings {
  return {
    modelMappings,
    ...(candidateAliases ? { autoRouting: { enabled: false, candidateAliases } } : {}),
  } as unknown as AppSettings
}

afterEach(() => resetProviderRoutingRuntimeAdaptersForTesting())

describe("resolveRoleTierModel", () => {
  const three = [
    mapping("fast", [{ providerId: "groq", modelId: "llama" }]),
    mapping("balanced", [{ providerId: "openai", modelId: "gpt-4o-mini" }]),
    mapping("powerful", [{ providerId: "anthropic", modelId: "claude-opus" }]),
  ]

  it("maps plan to the last rung, execute to the middle, utility to the first", () => {
    expect(resolveRoleTierModel({ role: "plan", appSettings: settings(three) })).toEqual({
      providerId: "anthropic",
      modelId: "claude-opus",
    })
    expect(resolveRoleTierModel({ role: "execute", appSettings: settings(three) })).toEqual({
      providerId: "openai",
      modelId: "gpt-4o-mini",
    })
    expect(resolveRoleTierModel({ role: "utility", appSettings: settings(three) })).toEqual({
      providerId: "groq",
      modelId: "llama",
    })
  })

  it("walks down first, then up, when the target rung is disabled", () => {
    const noMiddle = [
      mapping("fast", [{ providerId: "groq", modelId: "llama" }]),
      mapping("balanced", [{ providerId: "openai", modelId: "gpt-4o-mini" }], false),
      mapping("powerful", [{ providerId: "anthropic", modelId: "claude-opus" }]),
    ]
    // execute targets index 1; disabled → walks down to "fast" before climbing.
    expect(resolveRoleTierModel({ role: "execute", appSettings: settings(noMiddle) })).toEqual({
      providerId: "groq",
      modelId: "llama",
    })
    const onlyMiddle = [
      mapping("fast", [{ providerId: "groq", modelId: "llama" }], false),
      mapping("balanced", [{ providerId: "openai", modelId: "gpt-4o-mini" }]),
      mapping("powerful", [{ providerId: "anthropic", modelId: "claude-opus" }], false),
    ]
    // plan targets the last rung; disabled rungs below it are walked down
    // first, but with nothing enabled below it climbs — down-first applies
    // only to ENABLED rungs.
    expect(resolveRoleTierModel({ role: "plan", appSettings: settings(onlyMiddle) })).toEqual({
      providerId: "openai",
      modelId: "gpt-4o-mini",
    })
  })

  it("honours a configured candidateAliases ladder over the default", () => {
    const custom = [
      mapping("lite", [{ providerId: "groq", modelId: "lite-m" }]),
      mapping("pro", [{ providerId: "openai", modelId: "pro-m" }]),
    ]
    expect(
      resolveRoleTierModel({
        role: "plan",
        appSettings: settings(custom, ["lite", "pro"]),
      })
    ).toEqual({ providerId: "openai", modelId: "pro-m" })
  })

  it("does not require autoRouting.enabled — the aliases carry the meaning", () => {
    const appSettings = settings(three, ["fast", "balanced", "powerful"])
    // `settings()` above already writes enabled: false; make it explicit.
    expect(appSettings.autoRouting?.enabled).toBe(false)
    expect(resolveRoleTierModel({ role: "utility", appSettings })).toEqual({
      providerId: "groq",
      modelId: "llama",
    })
  })

  it("ranks the live catalog when no tier has an entry, and returns nothing without a provider", () => {
    // Anthropic counts as switched on without a row, so it has to be turned off.
    const off = { providerSettings: { anthropic: { enabled: false } } }
    expect(resolveRoleTierModel({ role: "plan", appSettings: undefined })).toBeUndefined()
    expect(resolveRoleTierModel({ role: "plan", appSettings: settings([]) })?.providerId).toBe(
      "anthropic"
    )
    expect(
      resolveRoleTierModel({
        role: "plan",
        appSettings: { ...settings([]), ...off } as unknown as AppSettings,
      })
    ).toBeUndefined()
    expect(
      resolveRoleTierModel({
        role: "utility",
        appSettings: {
          ...settings([mapping("fast", [{ providerId: "groq", modelId: "llama" }], false)]),
          ...off,
        } as unknown as AppSettings,
      })
    ).toBeUndefined()
  })

  it("passes over entries the data policy or the user's switches rule out", () => {
    const appSettings = {
      modelMappings: [
        mapping("fast", [
          { providerId: "openai", modelId: "gpt-4o-mini" },
          { providerId: "groq", modelId: "llama" },
          { providerId: "ollama", modelId: "llama3.2" },
        ]),
      ],
      providerSettings: { groq: { enabled: false } },
      autoRouting: { enabled: false, excludedProviders: ["openai"] },
    } as unknown as AppSettings
    expect(resolveRoleTierModel({ role: "utility", appSettings })).toEqual({
      providerId: "ollama",
      modelId: "llama3.2",
    })
  })
})

describe("resolveAliasModel", () => {
  const appSettings = {
    modelMappings: [
      mapping("fast", [
        { providerId: "openai", modelId: "gpt-4o-mini" },
        { providerId: "groq", modelId: "llama" },
      ]),
      mapping("off", [{ providerId: "groq", modelId: "llama" }], false),
    ],
    autoRouting: { enabled: false, excludedProviders: ["openai"] },
  } as unknown as AppSettings

  it("returns the alias's first allowed entry", () => {
    expect(resolveAliasModel("FAST", appSettings)).toEqual({
      providerId: "groq",
      modelId: "llama",
    })
  })

  it("returns nothing for a disabled or unknown alias", () => {
    expect(resolveAliasModel("off", appSettings)).toBeUndefined()
    expect(resolveAliasModel("nope", appSettings)).toBeUndefined()
    expect(resolveAliasModel("fast", undefined)).toBeUndefined()
  })
})

describe("cheapestTierModelOf", () => {
  it("names the provider's model in the lowest tier only", () => {
    const appSettings = settings([
      mapping("fast", [{ providerId: "groq", modelId: "llama" }]),
      mapping("powerful", [{ providerId: "openai", modelId: "gpt-5" }]),
    ])
    expect(cheapestTierModelOf("groq", appSettings)).toBe("llama")
    expect(cheapestTierModelOf("openai", appSettings)).toBeUndefined()
  })
})

describe("models Auto may not pick", () => {
  const small = { providerId: "openai", modelId: "gpt-4o-mini" }
  const large = { providerId: "openai", modelId: "gpt-4o" }
  const withRow = (row: Record<string, unknown>) =>
    ({
      ...settings([mapping("fast", [small, large])]),
      providerSettings: { openai: { enabled: true, defaultModel: "gpt-4o", ...row } },
    }) as unknown as AppSettings

  it("does no background work on a model kept out of Auto, while an alias may still name it", () => {
    const appSettings = withRow({ autoExcludedModels: ["gpt-4o-mini"] })
    expect(cheapestTierModelOf("openai", appSettings)).toBe("gpt-4o")
    expect(resolveRoleTierModel({ role: "utility", appSettings })).toEqual(large)
    expect(resolveAliasModel("fast", appSettings)).toEqual(small)
  })

  it("runs a model that is turned off nowhere", () => {
    const appSettings = withRow({ enabledModels: ["gpt-4o"] })
    expect(cheapestTierModelOf("openai", appSettings)).toBe("gpt-4o")
    expect(resolveRoleTierModel({ role: "utility", appSettings })).toEqual(large)
    expect(resolveAliasModel("fast", appSettings)).toEqual(large)
  })

  it("leaves a model whose breaker is open for the next one", () => {
    setProviderRoutingRuntimeAdapters({
      getDeploymentCircuitBreakerState: (key) =>
        key === "openai::gpt-4o-mini" ? "open" : "closed",
    })
    expect(resolveRoleTierModel({ role: "utility", appSettings: withRow({}) })).toEqual(large)
  })

  it("keeps an entry's own price limit", () => {
    const capped = {
      ...settings([
        mapping("fast", [{ ...large, conditions: { maxCostPer1M: 0.5 } } as typeof large, small]),
      ]),
      providerSettings: { openai: { enabled: true } },
    } as unknown as AppSettings
    expect(resolveAliasModel("fast", capped)).toEqual(small)
    expect(resolveRoleTierModel({ role: "utility", appSettings: capped })).toEqual(small)
    expect(cheapestTierModelOf("openai", capped)).toBe("gpt-4o-mini")
  })

  it("keeps the limit of a tier it emptied when the catalog stands in", () => {
    const limited = { ...large, conditions: { maxCostPer1M: 0.5 } } as typeof large
    const priced = (tiers: Array<typeof large>) =>
      ({
        ...settings(["fast", "balanced", "powerful"].map((alias) => mapping(alias, tiers))),
        customProviders: [
          { id: "alpha", name: "Alpha", enabled: true, models: ["big", "small"], ...prices },
        ],
        providerSettings: { anthropic: { enabled: false } },
      }) as unknown as AppSettings
    const prices = {
      baseURL: "https://api.alpha.example/v1",
      customModelMetadata: {
        big: { pricing: { promptPer1M: 10, completionPer1M: 40 } },
        small: { pricing: { promptPer1M: 0.1, completionPer1M: 0.2 } },
      },
    }
    const big = { ...limited, providerId: "alpha", modelId: "big" }
    // Without a tier, the strongest model does the planning.
    expect(resolveRoleTierModel({ role: "plan", appSettings: priced([]) })?.modelId).toBe("big")
    expect(resolveRoleTierModel({ role: "plan", appSettings: priced([big]) })?.modelId).toBe(
      "small"
    )
  })
})

describe("resolveAutoFallbackModel", () => {
  const fallback = (row: Record<string, unknown>, autoRouting: Record<string, unknown> = {}) =>
    resolveAutoFallbackModel({
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      autoRouting: { enabled: true, ...autoRouting },
      modelMappings: [mapping("spare", [{ providerId: "groq", modelId: "llama" }])],
      providerSettings: { openai: { enabled: true, ...row } },
    } as unknown as AppSettings)

  it("is the tier the user chose, then the app default", () => {
    expect(fallback({}, { fallbackTier: "spare" })).toEqual({
      providerId: "groq",
      modelId: "llama",
    })
    expect(fallback({})).toEqual({ providerId: "openai", modelId: "gpt-4o" })
  })

  it("is nothing when the app default is turned off, failing or ruled out", () => {
    expect(fallback({ enabledModels: ["gpt-4o-mini"] })).toBeUndefined()
    expect(fallback({}, { excludedProviders: ["openai"] })).toBeUndefined()
    setProviderRoutingRuntimeAdapters({ getDeploymentCircuitBreakerState: () => "open" })
    expect(fallback({})).toBeUndefined()
  })
})
