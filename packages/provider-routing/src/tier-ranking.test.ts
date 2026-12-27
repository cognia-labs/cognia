import {
  registerProviderDefinition,
  unregisterProvider,
} from "@cognia/provider-core/providers/provider-loader"
import {
  blendedPriceUsdPer1M,
  resolveModelPricingUsd,
} from "@cognia/provider-core/providers/model-pricing"
import type { ModelConfig, UserProviderSettings } from "@cognia/provider-types/provider"
import type { ProviderModelSources } from "./provider-model-catalog"
import {
  parseModelVersion,
  rankModelsForTier,
  ROUTING_TIERS,
  type RoutingTier,
  type TierRankingInput,
} from "./tier-ranking"

/** `[id, price, capabilities?]`; the first model is the vendor's default. */
type Row = [id: string, price: number | undefined, extras?: Partial<ModelConfig>]

const registered: string[] = []
const prices = new Map<string, number | undefined>()

function vendor(id: string, rows: Row[]): string {
  registerProviderDefinition(
    {
      id,
      name: id,
      type: "cloud",
      protocol: "openai",
      apiKeyRequired: true,
      baseURLRequired: false,
      defaultModel: rows[0][0],
      defaultEnabled: false,
      category: "specialized",
      models: rows.map(([modelId, , extras]) => ({
        id: modelId,
        name: modelId,
        contextLength: 100_000,
        supportsTools: true,
        supportsVision: false,
        supportsAudio: false,
        supportsVideo: false,
        supportsStreaming: true,
        ...extras,
      })),
    },
    "plugin"
  )
  registered.push(id)
  for (const [modelId, price] of rows) prices.set(`${id}/${modelId}`, price)
  return id
}

afterEach(() => {
  for (const id of registered.splice(0)) unregisterProvider(id)
  prices.clear()
})

function rank(tier: RoutingTier, providerIds: string[], extras: Partial<TierRankingInput> = {}) {
  return rankModelsForTier(tier, {
    sources: {},
    providerIds,
    priceOf: (providerId, modelId) => prices.get(`${providerId}/${modelId}`),
    ...extras,
  }).map((model) => model.modelId)
}

describe("parseModelVersion", () => {
  it.each([
    ["claude-opus-5-5", "claude-opus", "claude", [5, 5]],
    ["claude-haiku-4-5-20251001", "claude-haiku", "claude", [4, 5]],
    ["us.anthropic.claude-sonnet-4-5-20250929-v1:0", undefined, "claude", [4, 5]],
    ["gpt-6.1-sol", "gpt-sol", "gpt", [6, 1]],
    ["gpt-4o-mini", "gpt-mini", "gpt", [4, 0]],
    ["o4-mini", "o-mini", "o", [4, 0]],
    ["deepseek-r1", "deepseek-r", "deepseek", [1, 0]],
    ["deepseek/deepseek-v4-pro", "deepseek-pro", "deepseek", [4, 0]],
    ["gemini-3.1-pro-preview", "gemini-pro", "gemini", [3, 1]],
    ["mistral-large-latest", "mistral-large", "mistral", []],
    ["deepseek-flash", "deepseek-flash", "deepseek", []],
  ])("reads %s", (modelId, line, lineage, version) => {
    const parsed = parseModelVersion(modelId)
    if (line !== undefined) expect(parsed.line).toBe(line)
    expect(parsed.lineage).toBe(lineage)
    expect(parsed.version).toEqual(version)
  })

  it("does not read a parameter count as a version", () => {
    expect(parseModelVersion("llama-70b-instruct").version).toEqual([])
    expect(parseModelVersion("mixtral-32k").version).toEqual([])
  })
})

describe("the ladder inside one vendor", () => {
  const LADDER: Row[] = [
    ["mid", 6, { supportsReasoning: true }],
    ["tiny", 0.3, { supportsReasoning: true }],
    ["big", 12, { supportsReasoning: true }],
    ["huge", 60, { supportsReasoning: true }],
  ]

  it("reads the vendor's default as the middle step", () => {
    const id = vendor("ladder:api", LADDER)
    expect(rank("fast", [id])).toEqual(["tiny", "mid", "big", "huge"])
    expect(rank("balanced", [id])).toEqual(["mid", "big", "huge", "tiny"])
    expect(rank("coding", [id])[0]).toBe("mid")
    // The nearest step up, not the most expensive model the vendor sells.
    expect(rank("powerful", [id])).toEqual(["big", "huge", "mid", "tiny"])
    expect(rank("reasoning", [id])[0]).toBe("big")
  })

  it("does not call a step down powerful for the capability it lists", () => {
    const id = vendor("steps:api", [
      ["mid", 5],
      ["small", 0.4, { supportsReasoning: true }],
      ["large", 8],
    ])
    expect(rank("powerful", [id])).toEqual(["large", "mid", "small"])
    expect(rank("reasoning", [id])[0]).toBe("small")
  })

  it("puts a model without tools last for coding", () => {
    const id = vendor("coding:api", [
      ["mid", 5, { supportsTools: false }],
      ["other", 1],
    ])
    expect(rank("coding", [id])).toEqual(["other", "mid"])
  })

  it("puts an unpriced model after the priced ones of its group", () => {
    const id = vendor("unpriced:api", [
      ["mid", 5],
      ["mystery", undefined],
      ["small", 1],
    ])
    expect(rank("fast", [id])).toEqual(["small", "mid", "mystery"])
    expect(rank("balanced", [id])).toEqual(["mid", "small", "mystery"])
  })

  it("does not lead a tier with an older version, however cheap", () => {
    const id = vendor("versions:api", [
      ["vendor-5-mid", 6],
      ["vendor-4-mid", 0.1],
      ["vendor-3-lite", 0.05],
      ["vendor-5-lite", 1],
    ])
    expect(rank("fast", [id])).toEqual([
      "vendor-5-lite",
      "vendor-5-mid",
      "vendor-3-lite",
      "vendor-4-mid",
    ])
  })

  it("keeps the default's generation current when one early newer model is out", () => {
    const id = vendor("early:api", [
      ["vendor-3.8-flash", 4],
      ["vendor-3.5-lite", 1],
      ["vendor-4-argon", 6],
    ])
    expect(rank("fast", [id])[0]).toBe("vendor-3.5-lite")
    expect(rank("balanced", [id])[0]).toBe("vendor-3.8-flash")
    expect(rank("powerful", [id])[0]).toBe("vendor-4-argon")
  })

  it("lets the user's own default stand in when the vendor's is not offered", () => {
    const id = vendor("limited:api", LADDER)
    const row = {
      providerId: id,
      enabled: true,
      defaultModel: "big",
      enabledModels: ["tiny", "big", "huge"],
    } as UserProviderSettings
    const sources: ProviderModelSources = { providerSettings: { [id]: row } }
    expect(rank("balanced", [id], { sources })[0]).toBe("big")
    expect(rank("powerful", [id], { sources })[0]).toBe("huge")
  })

  it("never leads with a model only the live list knows", () => {
    const id = vendor("aggregator:api", LADDER)
    prices.set(`${id}/obscure-free`, 0)
    const row = {
      providerId: id,
      enabled: true,
      defaultModel: "mid",
      discoveredModels: [{ id: "obscure-free" }, { id: "big" }, { id: "tiny" }, { id: "mid" }],
    } as UserProviderSettings
    const sources: ProviderModelSources = { providerSettings: { [id]: row } }
    expect(rank("fast", [id], { sources })).toEqual(["tiny", "mid", "big", "obscure-free"])
  })

  it("leaves out a model whose lifecycle ended", () => {
    const id = vendor("retired:api", [
      ["mid", 5],
      ["old", 1, { status: "retired" }],
    ])
    const row = {
      providerId: id,
      enabled: true,
      defaultModel: "mid",
      enabledModels: ["mid", "old"],
    } as UserProviderSettings
    expect(rank("fast", [id], { sources: { providerSettings: { [id]: row } } })).toEqual(["mid"])
  })
})

describe("several vendors", () => {
  beforeEach(() => {
    vendor("a:api", [
      ["a-mid", 6],
      ["a-small", 1],
      ["a-big", 20],
    ])
    vendor("b:api", [
      ["b-mid", 3],
      ["b-small", 0.2],
      ["b-big", 9],
    ])
  })

  it("compares prices across them only for fast", () => {
    expect(rank("fast", ["a:api", "b:api"]).slice(0, 2)).toEqual(["b-small", "a-small"])
    expect(rank("balanced", ["a:api", "b:api"]).slice(0, 2)).toEqual(["a-mid", "b-mid"])
    expect(rank("balanced", ["b:api", "a:api"]).slice(0, 2)).toEqual(["b-mid", "a-mid"])
    expect(rank("powerful", ["a:api", "b:api"]).slice(0, 2)).toEqual(["a-big", "b-big"])
  })

  it.each(ROUTING_TIERS)(
    "tries every model of a confirmed provider before an unconfirmed one in %s",
    (tier) => {
      const ranked = rank(tier, ["b:api", "a:api"], { unconfirmed: new Set(["b:api"]) })
      expect(ranked.map((modelId) => modelId[0])).toEqual(["a", "a", "a", "b", "b", "b"])
    }
  )

  it("ranks nothing for a provider that offers nothing", () => {
    expect(rank("fast", [])).toEqual([])
    expect(rank("powerful", ["nobody"])).toEqual([])
  })
})

describe("the bundled vendors", () => {
  const priceOf = (providerId: string, modelId: string) =>
    blendedPriceUsdPer1M(resolveModelPricingUsd(providerId, modelId))
  const first = (tier: RoutingTier, providerId: string) =>
    rankModelsForTier(tier, {
      sources: {},
      providerIds: [providerId],
      priceOf,
    })[0]

  it.each(["openai", "anthropic", "google", "deepseek", "xai", "mistral", "groq", "openrouter"])(
    "gives %s a powerful model that is not its fast one and costs more",
    (providerId) => {
      const fast = first("fast", providerId)
      const powerful = first("powerful", providerId)
      expect(powerful.modelId).not.toBe(fast.modelId)
      expect(priceOf(providerId, powerful.modelId)).toBeGreaterThan(
        priceOf(providerId, fast.modelId)!
      )
    }
  )
})
