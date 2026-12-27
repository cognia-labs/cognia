import { CNY_PER_USD } from "@cognia/provider-types/currency"
import { PROVIDERS, type ModelPricing } from "@cognia/provider-types/provider"
import { MODEL_LIST_PRICES, PROVIDER_LIST_PRICES } from "./model-list-prices"
import {
  blendedPriceUsdPer1M,
  estimateCallCostUsd,
  mergePricingLayers,
  resolveModelPricingUsd,
  type CatalogPricingLookup,
  type PricingSettings,
} from "./model-pricing"
import liteLlmCatalog from "./model-price-catalog.generated.json"
import {
  __resetOpenRouterCatalogCacheForTesting,
  primeOpenRouterCatalogCache,
} from "./openrouter-catalog-sync"

const noCatalog: CatalogPricingLookup = () => undefined

afterEach(() => __resetOpenRouterCatalogCacheForTesting())

describe("mergePricingLayers", () => {
  it("takes each rate from the first layer that states it", () => {
    expect(
      mergePricingLayers([
        { promptPer1M: 1 },
        { completionPer1M: 9 },
        { promptPer1M: 99, completionPer1M: 99, cachedInputPer1M: 0.5, cacheCreationPer1M: 2 },
      ])
    ).toEqual({
      currency: "USD",
      promptPer1M: 1,
      completionPer1M: 9,
      cachedInputPer1M: 0.5,
      cacheCreationPer1M: 2,
    })
  })

  it("answers in dollars, whatever a layer is priced in", () => {
    const merged = mergePricingLayers([
      {
        currency: "CNY",
        promptPer1M: CNY_PER_USD,
        perPageUsd: CNY_PER_USD,
        perRequestUsd: { web_search: CNY_PER_USD },
        freeContainerHoursPerMonth: 100,
      },
      { completionPer1M: 3 },
    ])
    expect(merged).toEqual({
      currency: "USD",
      promptPer1M: 1,
      completionPer1M: 3,
      perPageUsd: 1,
      perRequestUsd: { web_search: 1 },
      // A count of hours, not an amount of money.
      freeContainerHoursPerMonth: 100,
    })
  })

  it("merges the price per tool, tool by tool", () => {
    expect(
      mergePricingLayers([
        { promptPer1M: 3, perRequestUsd: { web_search: 0.02 } },
        { completionPer1M: 15, perRequestUsd: { web_search: 0.01, code_execution: 0.05 } },
      ])?.perRequestUsd
    ).toEqual({ web_search: 0.02, code_execution: 0.05 })
  })

  it("skips a value that is no price, so the next layer still answers", () => {
    expect(
      mergePricingLayers([
        {
          promptPer1M: Number.NaN,
          completionPer1M: Number.POSITIVE_INFINITY,
          perContainerHourUsd: Number.NaN,
          perRequestUsd: { web_search: -1 },
        },
        { promptPer1M: -1_000_000 },
        { promptPer1M: 2, completionPer1M: 4 },
      ])
    ).toEqual({ currency: "USD", promptPer1M: 2, completionPer1M: 4 })
  })

  it("keeps a stated zero", () => {
    expect(
      mergePricingLayers([
        { promptPer1M: 0, completionPer1M: 0 },
        { promptPer1M: 5, completionPer1M: 5 },
      ])
    ).toMatchObject({ promptPer1M: 0, completionPer1M: 0 })
  })

  it("is unknown without a prompt or a completion rate", () => {
    expect(mergePricingLayers([undefined, {}, { cachedInputPer1M: 1 }])).toBeNull()
  })
})

describe("resolveModelPricingUsd", () => {
  const live = (pricing: Partial<ModelPricing>, id = "gpt-5.6-terra") => [{ id, pricing }]

  it("ranks the user, the live list, models.dev and the bundled data", () => {
    const price = (settings: PricingSettings, catalog: CatalogPricingLookup) =>
      resolveModelPricingUsd("openai", "gpt-5.6-terra", { settings, catalog })
    const discovered = { discoveredModels: live({ promptPer1M: 5 }) }
    const entered = { customModelMetadata: { "gpt-5.6-terra": { pricing: { promptPer1M: 1 } } } }
    const synced: CatalogPricingLookup = () => ({ promptPer1M: 7, completionPer1M: 70 })

    expect(
      price({ customProviders: [{ id: "openai", ...discovered, ...entered }] }, synced)
    ).toMatchObject({ promptPer1M: 1, completionPer1M: 70 })
    expect(price({ providerSettings: { openai: discovered } }, synced)).toMatchObject({
      promptPer1M: 5,
      completionPer1M: 70,
    })
    expect(price({}, synced)).toMatchObject({ promptPer1M: 7, completionPer1M: 70 })
    // OpenAI's own page, 2026-12-25. Its cache rates are the bundled entry's.
    expect(price({}, noCatalog)).toMatchObject({
      promptPer1M: 2,
      completionPer1M: 12,
      cachedInputPer1M: 0.2,
    })
  })

  it("lets a plan's own report beat the price declared for the connection", () => {
    const row = {
      id: "plan",
      discoveredModels: live({ promptPer1M: 5, completionPer1M: 6 }, "m"),
      customModelMetadata: { m: { pricing: { promptPer1M: 1, completionPer1M: 2 } } },
    }
    const price = (provider: NonNullable<PricingSettings["customProviders"]>[number]) =>
      resolveModelPricingUsd("plan", "m", {
        settings: { customProviders: [provider] },
        catalog: noCatalog,
      })
    expect(price({ ...row, subscription: {} })).toMatchObject({ promptPer1M: 5 })
    expect(price(row)).toMatchObject({ promptPer1M: 1 })
  })

  it("reads OpenRouter's synced prices, for OpenRouter alone", () => {
    primeOpenRouterCatalogCache({
      id: "singleton",
      fetchedAt: 1,
      source: "remote",
      models: [{ id: "vendor/new", pricing: { promptPer1M: 1, completionPer1M: 3 } }],
    })
    expect(resolveModelPricingUsd("openrouter", "vendor/new")).toMatchObject({ promptPer1M: 1 })
    expect(resolveModelPricingUsd("acme", "vendor/new")).toBeNull()
  })

  it("estimates a relay from what the model costs elsewhere", () => {
    const relayed = resolveModelPricingUsd("my-relay", "claude-sonnet-5", { catalog: noCatalog })
    expect(relayed).toMatchObject({ promptPer1M: 2, completionPer1M: 10 })
    expect(resolveModelPricingUsd(undefined, "claude-sonnet-5")).toEqual(relayed)
  })

  it("does not mix another seller's cache rate into a relay's own price", () => {
    const settings = {
      customProviders: [
        {
          id: "my-relay",
          discoveredModels: live({ promptPer1M: 0, completionPer1M: 0 }, "claude-sonnet-5"),
        },
      ],
    }
    expect(
      resolveModelPricingUsd("my-relay", "claude-sonnet-5", { settings, catalog: noCatalog })
    ).toEqual({ currency: "USD", promptPer1M: 0, completionPer1M: 0 })
  })

  it("tells a custom provider that is an engine on this network by its address", () => {
    const at = (baseURL: string) =>
      resolveModelPricingUsd("my-vllm", "gpt-4o", {
        catalog: noCatalog,
        settings: { customProviders: [{ id: "my-vllm", baseURL }] },
      })
    expect(at("http://127.0.0.1:8000/v1")).toBeNull()
    expect(at("http://gpu-box.local:8000/v1")).toBeNull()
    expect(at("https://relay.example.com/v1")).not.toBeNull()
  })

  it("does not price an engine the user runs from a hosted seller", () => {
    const price = (providerId: string) =>
      resolveModelPricingUsd(providerId, "gpt-oss-120b", { catalog: noCatalog })
    expect(price("cerebras")).not.toBeNull()
    expect(price("lmstudio")).toBeNull()
  })

  it("does not call a model free because one seller gives it away", () => {
    expect(resolveModelPricingUsd("zhipu", "glm-4.6v-flash", { catalog: noCatalog })).toMatchObject(
      {
        promptPer1M: 0,
        completionPer1M: 0,
      }
    )
    expect(resolveModelPricingUsd("my-relay", "glm-4.6v-flash", { catalog: noCatalog })).toBeNull()
  })

  it("prices a reasoning-effort id from its base, unless it has a price of its own", () => {
    const pricing = { promptPer1M: 2, completionPer1M: 6, cachedInputPer1M: 0.2 }
    const price = (customModelMetadata: Record<string, { pricing: Partial<ModelPricing> }>) =>
      resolveModelPricingUsd("acme", "house-model-high", {
        settings: { customProviders: [{ id: "acme", customModelMetadata }] },
      })
    expect(price({ "house-model": { pricing } })).toEqual({ currency: "USD", ...pricing })
    expect(
      price({
        "house-model": { pricing },
        "house-model-high": { pricing: { promptPer1M: 10, completionPer1M: 10 } },
      })
    ).toMatchObject({ promptPer1M: 10 })
  })

  it("does not know a price nobody states", () => {
    expect(resolveModelPricingUsd("anthropic", "no-such-model")).toBeNull()
    expect(resolveModelPricingUsd("acme", "constructor")).toBeNull()
    expect(resolveModelPricingUsd("anthropic", undefined)).toBeNull()
  })
})

describe("the bundled prices", () => {
  const listed = (providerId: string, modelId: string) =>
    PROVIDERS[providerId]?.models.find((model) => model.id === modelId)?.pricing

  it("do not state a price a provider's own entry has", () => {
    const again = [
      ...Object.entries(PROVIDER_LIST_PRICES).flatMap(([providerId, models]) =>
        Object.keys(models ?? {}).filter((id) => listed(providerId, id))
      ),
      ...Object.keys(MODEL_LIST_PRICES).filter((id) =>
        Object.keys(PROVIDERS).some((providerId) => listed(providerId, id))
      ),
    ]
    expect(again).toEqual([])
  })

  it("call no model free by its id alone", () => {
    const free = Object.entries(MODEL_LIST_PRICES).filter(
      ([, price]) => !price?.promptPer1M || !price.completionPer1M
    )
    expect(free).toEqual([])
  })

  it("fall back to LiteLLM's list for a model nothing else prices", () => {
    // Regenerating the list changes its models, so the model is looked up.
    const floorOnly = Object.entries(liteLlmCatalog.providers).flatMap(([providerId, models]) =>
      Object.keys(models)
        .filter(
          (id) =>
            !MODEL_LIST_PRICES[id] &&
            !Object.keys(PROVIDERS).some((other) => listed(other, id)) &&
            !PROVIDER_LIST_PRICES[providerId]?.[id]
        )
        .map((modelId) => ({ providerId, modelId }))
    )[0]
    expect(floorOnly).toBeDefined()
    const own = resolveModelPricingUsd(floorOnly.providerId, floorOnly.modelId, {
      catalog: noCatalog,
    })
    expect(blendedPriceUsdPer1M(own)).toBeGreaterThan(0)
    expect(
      blendedPriceUsdPer1M(
        resolveModelPricingUsd(undefined, floorOnly.modelId, { catalog: noCatalog })
      )
    ).toBeGreaterThan(0)
  })
})

describe("blendedPriceUsdPer1M", () => {
  it("averages both sides, or takes the one that is known", () => {
    expect(blendedPriceUsdPer1M({ promptPer1M: 2, completionPer1M: 6 })).toBe(4)
    expect(blendedPriceUsdPer1M({ promptPer1M: 5 })).toBe(5)
    expect(blendedPriceUsdPer1M({ completionPer1M: 7 })).toBe(7)
    expect(blendedPriceUsdPer1M(null)).toBeUndefined()
    expect(blendedPriceUsdPer1M(undefined)).toBeUndefined()
  })
})

describe("estimateCallCostUsd", () => {
  const settings = {
    customProviders: [
      {
        id: "acme",
        customModelMetadata: { m1: { pricing: { promptPer1M: 2, completionPer1M: 6 } } },
      },
    ],
  }

  it("prices the actual token mix with split rates", () => {
    const cost = estimateCallCostUsd({
      providerId: "acme",
      modelId: "m1",
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      settings,
    })
    // 1M * $2/1M + 0.5M * $6/1M = 2 + 3
    expect(cost).toBe(5)
  })

  it("returns undefined for an unknown model", () => {
    expect(
      estimateCallCostUsd({
        providerId: "nope",
        modelId: "ghost",
        inputTokens: 100,
        outputTokens: 100,
      })
    ).toBeUndefined()
  })

  it("uses catalog pricing when no overrides are provided", () => {
    // gemini-2.5-flash ships in the built-in catalog with split pricing.
    const cost = estimateCallCostUsd({
      providerId: "google",
      modelId: "gemini-2.5-flash",
      inputTokens: 1_000_000,
      outputTokens: 0,
    })
    expect(typeof cost).toBe("number")
    expect(cost).toBeGreaterThan(0)
  })

  it("treats a missing side as zero (lower-bound estimate)", () => {
    const cost = estimateCallCostUsd({
      providerId: "acme",
      modelId: "m1",
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      settings: {
        customProviders: [
          { id: "acme", customModelMetadata: { m1: { pricing: { promptPer1M: 2 } } } },
        ],
      },
    })
    expect(cost).toBe(2)
  })

  it("prices an output-only model (input side treated as zero)", () => {
    const cost = estimateCallCostUsd({
      providerId: "acme",
      modelId: "m1",
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      settings: {
        customProviders: [
          { id: "acme", customModelMetadata: { m1: { pricing: { completionPer1M: 6 } } } },
        ],
      },
    })
    expect(cost).toBe(6)
  })

  it("clamps negative token counts to zero", () => {
    const cost = estimateCallCostUsd({
      providerId: "acme",
      modelId: "m1",
      inputTokens: -5,
      outputTokens: -5,
      settings,
    })
    expect(cost).toBe(0)
  })

  it("returns undefined when pricing exists but has no numeric rates", () => {
    const cost = estimateCallCostUsd({
      providerId: "acme",
      modelId: "m1",
      inputTokens: 10,
      outputTokens: 10,
      settings: {
        customProviders: [{ id: "acme", customModelMetadata: { m1: { pricing: {} } } }],
      },
    })
    expect(cost).toBeUndefined()
  })
})
