import {
  DEFAULT_CACHE_READ_MULT,
  DEFAULT_CACHE_WRITE_5M_MULT,
  DEFAULT_CACHE_WRITE_1H_MULT,
  BATCH_RATE_MULT,
  cacheCreationCostTokens,
  costFromTokensUsd,
  FAST_MODE_RATE_MULT,
  priceTokensForModel,
  pricingModifierMultiplier,
  unpricedUnits,
  US_INFERENCE_RATE_MULT,
  tokenAllowanceForUsd,
  type CatalogPricingLookup,
} from "./pricing"
import { buildRoutingEngineDeps } from "@cognia/provider-routing/build-preview-engine"
import { resolveModelMetadata } from "@cognia/provider-routing/provider-model-catalog"
import {
  __resetModelsDevCatalogCacheForTesting,
  primeModelsDevCatalogCache,
} from "@cognia/provider-core/providers/models-dev-sync"
import {
  PROVIDERS,
  type ModelPricing,
  type UserProviderSettings,
} from "@cognia/provider-types/provider"
import { collectModelOptions } from "@/lib/ai/model-options"
import { buildGatewaySnapshot } from "@/lib/gateway/snapshot-publisher"

// A catalog stub so tests never depend on the synced in-memory catalog.
const emptyCatalog: CatalogPricingLookup = () => undefined

describe("one price for every reader", () => {
  afterEach(() => __resetModelsDevCatalogCacheForTesting())

  const pairs = Object.values(PROVIDERS).flatMap(({ id: providerId, models }) =>
    models.map(({ id: modelId }) => ({ providerId, modelId }))
  )
  const providerSettings = Object.fromEntries(
    Object.values(PROVIDERS).map(({ id, models }): [string, UserProviderSettings] => [
      id,
      {
        providerId: id,
        enabled: true,
        defaultModel: models[0]?.id ?? "",
        enabledModels: models.map((model) => model.id),
      },
    ])
  )

  // One rate from models.dev beside the bundled entry's others: a reader that
  // takes a price whole instead of rate by rate gives another answer.
  const synced = {
    id: "singleton",
    fetchedAt: 1,
    providers: { openai: { models: [{ id: "gpt-5.4", pricing: { promptPer1M: 4 } }] } },
  } as never

  it.each([
    ["the bundled catalog", null, 2.5],
    ["a synced models.dev", synced, 4],
  ])("holds for every model of %s", (_name, catalog, promptPer1M) => {
    primeModelsDevCatalogCache(catalog)
    const settings = { providerSettings }
    const picked = new Map(
      collectModelOptions(providerSettings, []).map((option) => [
        `${option.providerId}/${option.modelId}`,
        option.pricing,
      ])
    )
    const router = buildRoutingEngineDeps(settings)
    const { entries } = buildGatewaySnapshot(
      {
        ...settings,
        modelMappings: [
          { id: "all", alias: "all", enabled: true, strategy: "cost", providers: pairs } as never,
        ],
      },
      10_000
    ).aliases[0]
    const published = new Map(
      entries.map((entry) => [`${entry.providerId}/${entry.modelId}`, entry])
    )

    const disagreeing = pairs.flatMap(({ providerId, modelId }) => {
      const key = `${providerId}/${modelId}`
      const million = { inputTokens: 1_000_000, outputTokens: 1_000_000 }
      const usage = priceTokensForModel(providerId, modelId, million, { settings })
      const used = usage.known ? usage.cost : undefined
      const sum = (price: Partial<ModelPricing> | undefined) =>
        price && (price.promptPer1M ?? 0) + (price.completionPer1M ?? 0)
      const ranked = router.getPricing(providerId, modelId)
      const entry = published.get(key)
      const answers = {
        picker: sum(picked.get(key)),
        details: sum(resolveModelMetadata(providerId, modelId, settings).pricing),
        router: ranked === undefined ? undefined : ranked * 2,
        gateway:
          entry?.inputPer1M === undefined ? undefined : entry.inputPer1M + entry.outputPer1M!,
      }
      const agree = Object.values(answers).every((answer) =>
        answer === undefined || used === undefined
          ? answer === used
          : Math.abs(answer - used) < 1e-9
      )
      return picked.has(key) && agree ? [] : [{ key, used, ...answers }]
    })
    expect(disagreeing).toEqual([])
    expect(picked.get("openai/gpt-5.4")).toMatchObject({ promptPer1M, completionPer1M: 15 })
  })

  it("is the vendor's price where the bundled sources used to disagree", () => {
    const price = (providerId: string, modelId: string) => {
      const { promptPer1M, completionPer1M } =
        resolveModelMetadata(providerId, modelId).pricing ?? {}
      return [promptPer1M, completionPer1M]
    }
    expect(price("anthropic", "claude-sonnet-5")).toEqual([2, 10])
    expect(price("groq", "llama-3.3-70b-versatile")).toEqual([0.59, 0.79])
    expect(price("mistral", "mistral-large-latest")).toEqual([0.7, 2.1])
    expect(price("deepseek", "deepseek-v4-pro")).toEqual([1.32, 3.96])
    // Qwen's list is in yuan.
    expect(price("qwen", "qwen-plus")[0]).toBeCloseTo(0.8 / 7.25)
  })
})

describe("priceTokensForModel", () => {
  it("reports known:false + cost 0 for an unpriced model", () => {
    const { cost, known } = priceTokensForModel(
      "p",
      "totally-unknown-model-xyz",
      { inputTokens: 1000 },
      { catalog: emptyCatalog }
    )
    expect(cost).toBe(0)
    expect(known).toBe(false)
  })

  it("reports known:true + a positive cost for a priced model", () => {
    const { cost, known } = priceTokensForModel(
      "anthropic",
      "claude-sonnet-4-6",
      { inputTokens: 1_000_000 },
      { catalog: emptyCatalog }
    )
    expect(known).toBe(true)
    expect(cost).toBeGreaterThan(0)
  })
})

describe("costFromTokensUsd", () => {
  const pricing: ModelPricing = { promptPer1M: 3, completionPer1M: 15, currency: "USD" }

  it("returns 0 for null pricing", () => {
    expect(costFromTokensUsd({ inputTokens: 1000 }, null)).toBe(0)
  })

  it("prices base input + output", () => {
    expect(
      costFromTokensUsd({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, pricing)
    ).toBeCloseTo(3 + 15, 6)
  })

  it("uses explicit cache rates when present", () => {
    const withCache: ModelPricing = { ...pricing, cachedInputPer1M: 0.75, cacheCreationPer1M: 6 }
    expect(
      costFromTokensUsd(
        { cacheReadInputTokens: 1_000_000, cacheCreationInputTokens: 1_000_000 },
        withCache
      )
    ).toBeCloseTo(0.75 + 6, 6)
  })

  it("falls back to input-rate multipliers when cache rates are absent", () => {
    // read = 3 * 0.1 = 0.3 ; write = 3 * 1.25 = 3.75 (per 1M)
    expect(
      costFromTokensUsd(
        { cacheReadInputTokens: 1_000_000, cacheCreationInputTokens: 1_000_000 },
        pricing
      )
    ).toBeCloseTo(3 * DEFAULT_CACHE_READ_MULT + 3 * DEFAULT_CACHE_WRITE_5M_MULT, 6)
  })

  it("returns 0 when all rates are zero", () => {
    expect(
      costFromTokensUsd(
        { inputTokens: 1_000_000, outputTokens: 1_000_000 },
        { promptPer1M: 0, completionPer1M: 0, currency: "USD" }
      )
    ).toBe(0)
  })

  describe("cache-write TTL split", () => {
    it("prices a 1-hour cache write at 2x base input, not 1.25x", () => {
      // Anthropic bills 5m writes at 1.25x and 1h writes at 2x. Collapsing them
      // under-billed every 1h-cache turn by 37.5% of the correct figure.
      expect(costFromTokensUsd({ cacheCreation1hInputTokens: 1_000_000 }, pricing)).toBeCloseTo(
        3 * DEFAULT_CACHE_WRITE_1H_MULT,
        6
      )
      expect(costFromTokensUsd({ cacheCreation5mInputTokens: 1_000_000 }, pricing)).toBeCloseTo(
        3 * DEFAULT_CACHE_WRITE_5M_MULT,
        6
      )
    })

    it("prices an un-split cache-creation count at the 5-minute rate", () => {
      // 5 minutes is Anthropic's default TTL, so an untagged count bills there.
      expect(costFromTokensUsd({ cacheCreationInputTokens: 1_000_000 }, pricing)).toBeCloseTo(
        costFromTokensUsd({ cacheCreation5mInputTokens: 1_000_000 }, pricing),
        6
      )
    })

    it("sums the split and un-split buckets together", () => {
      const cost = costFromTokensUsd(
        {
          cacheCreationInputTokens: 1_000_000,
          cacheCreation5mInputTokens: 1_000_000,
          cacheCreation1hInputTokens: 1_000_000,
        },
        pricing
      )
      expect(cost).toBeCloseTo(
        3 * DEFAULT_CACHE_WRITE_5M_MULT * 2 + 3 * DEFAULT_CACHE_WRITE_1H_MULT,
        6
      )
    })

    it("derives the 1-hour rate from an explicit cache rate when no base input rate exists", () => {
      const cacheOnly = { cacheCreationPer1M: 5, completionPer1M: 10, currency: "USD" as const }
      expect(costFromTokensUsd({ cacheCreation1hInputTokens: 1_000_000 }, cacheOnly)).toBeCloseTo(
        5 * (DEFAULT_CACHE_WRITE_1H_MULT / DEFAULT_CACHE_WRITE_5M_MULT),
        6
      )
    })
  })

  describe("prices catalog-fallback models through the unified path", () => {
    it("prices an OpenCode Go model from the built-in catalog", () => {
      const { cost, known } = priceTokensForModel(
        "opencode-go",
        "kimi-k2.6",
        { inputTokens: 1_000_000, outputTokens: 1_000_000 },
        { catalog: () => undefined }
      )
      expect(known).toBe(true)
      expect(cost).toBeCloseTo(0.95 + 4, 6)
    })

    it("prices a second catalog-only model", () => {
      const { cost, known } = priceTokensForModel(
        "opencode-go",
        "glm-5.1",
        { inputTokens: 1_000_000, outputTokens: 1_000_000 },
        { catalog: () => undefined }
      )
      expect(known).toBe(true)
      expect(cost).toBeCloseTo(1.4 + 4.4, 6)
    })

    it("reports an unknown model as unpriced rather than free", () => {
      const { cost, known } = priceTokensForModel(
        "opencode-go",
        "totally-unknown-model",
        { inputTokens: 1_000_000 },
        { catalog: () => undefined }
      )
      expect(known).toBe(false)
      expect(cost).toBe(0)
    })
  })
})

describe("non-token billing units", () => {
  const withUnits: ModelPricing = {
    promptPer1M: 3,
    completionPer1M: 15,
    currency: "USD",
    perRequestUsd: { web_search: 0.01 },
    perPageUsd: 0.002,
    perCharUsd: 0.000_016,
    perContainerHourUsd: 0.05,
    freeContainerHoursPerMonth: 1550,
  }

  it("bills server-tool invocations on top of tokens", () => {
    // Anthropic: web search is $10 per 1,000 searches.
    expect(costFromTokensUsd({ requests: { web_search: 3 } }, withUnits)).toBeCloseTo(0.03, 9)
  })

  it("sums token and unit charges in one call", () => {
    const cost = costFromTokensUsd(
      { inputTokens: 1_000_000, requests: { web_search: 2 } },
      withUnits
    )
    expect(cost).toBeCloseTo(3 + 0.02, 9)
  })

  it("contributes 0 for a server tool with no known rate rather than guessing", () => {
    expect(costFromTokensUsd({ requests: { some_new_tool: 5 } }, withUnits)).toBe(0)
  })

  it("bills pages and characters", () => {
    expect(costFromTokensUsd({ pages: 10 }, withUnits)).toBeCloseTo(0.02, 9)
    expect(costFromTokensUsd({ characters: 100_000 }, withUnits)).toBeCloseTo(1.6, 9)
  })

  it("charges container-hours only beyond the monthly allowance", () => {
    // Fully inside the included allowance.
    expect(costFromTokensUsd({ containerHours: 10 }, withUnits)).toBe(0)
    // Allowance exhausted — every hour is billable.
    expect(
      costFromTokensUsd({ containerHours: 10 }, withUnits, { freeContainerHoursRemaining: 0 })
    ).toBeCloseTo(0.5, 9)
    // Partially consumed allowance bills only the overflow.
    expect(
      costFromTokensUsd({ containerHours: 10 }, withUnits, { freeContainerHoursRemaining: 4 })
    ).toBeCloseTo(0.3, 9)
  })

  it("still bills units when every token rate is zero", () => {
    // A $0-token model that charges per search is real; returning 0 here would
    // hide that spend entirely.
    const freeTokens: ModelPricing = {
      promptPer1M: 0,
      completionPer1M: 0,
      currency: "USD",
      perRequestUsd: { web_search: 0.01 },
    }
    expect(costFromTokensUsd({ requests: { web_search: 4 } }, freeTokens)).toBeCloseTo(0.04, 9)
  })

  it("ignores non-positive and non-finite quantities", () => {
    expect(
      costFromTokensUsd({ requests: { web_search: 0, code_execution: Number.NaN } }, withUnits)
    ).toBe(0)
  })
})

const allowanceCatalog: CatalogPricingLookup = (_provider, model) =>
  model === "priced-model"
    ? { promptPer1M: 2, completionPer1M: 10, cachedInputPer1M: 0.2 }
    : undefined

describe("tokenAllowanceForUsd", () => {
  it("buys tokens at the most expensive rate, rounded down", () => {
    expect(
      tokenAllowanceForUsd(
        1,
        { providerId: "p", modelId: "priced-model" },
        { catalog: allowanceCatalog }
      )
    ).toBe(100_000)
  })

  it("has no allowance for an unpriced model", () => {
    expect(
      tokenAllowanceForUsd(
        1,
        { providerId: "p", modelId: "mystery-model" },
        { catalog: allowanceCatalog }
      )
    ).toBeUndefined()
  })
})

describe("request-level pricing modifiers (F15)", () => {
  // Anthropic's published card for Opus 5.5, 2026-11-09: $4 in / $20 out
  // standard, $8 / $40 fast, $4.40 / $22 US-only, $2 / $10 batch.
  const opus = { promptPer1M: 4, completionPer1M: 20 }
  const turn = { inputTokens: 1_000_000, outputTokens: 1_000_000 }

  it("matches the published fast-mode, US-only and batch prices", () => {
    expect(costFromTokensUsd(turn, opus)).toBeCloseTo(24, 9)
    expect(costFromTokensUsd(turn, opus, { modifiers: { speed: "fast" } })).toBeCloseTo(48, 9)
    expect(costFromTokensUsd(turn, opus, { modifiers: { inferenceGeo: "us" } })).toBeCloseTo(
      26.4,
      9
    )
    expect(
      costFromTokensUsd(turn, opus, { modifiers: { speed: "fast", inferenceGeo: "us" } })
    ).toBeCloseTo(52.8, 9)
    expect(costFromTokensUsd(turn, opus, { modifiers: { batch: true } })).toBeCloseTo(12, 9)
  })

  it("scales the cache tiers with the request (US-only batch cache hit $0.11)", () => {
    const cached = { cacheReadInputTokens: 1_000_000 }
    expect(
      costFromTokensUsd(cached, opus, { modifiers: { batch: true, inferenceGeo: "us" } })
    ).toBeCloseTo(4 * 0.1 * 0.5 * 1.1, 9)
  })

  it("takes the rate card's explicit batch rates over the flat discount", () => {
    expect(
      costFromTokensUsd(
        turn,
        { ...opus, batchInputPer1M: 1, batchOutputPer1M: 3 },
        {
          modifiers: { batch: true },
        }
      )
    ).toBeCloseTo(4, 9)
  })

  it("never stacks fast mode on a batch request, which the API does not offer", () => {
    expect(pricingModifierMultiplier({ speed: "fast", batch: true })).toBe(1)
    expect(pricingModifierMultiplier({ speed: "fast" })).toBe(FAST_MODE_RATE_MULT)
    expect(pricingModifierMultiplier({ inferenceGeo: "us" })).toBe(US_INFERENCE_RATE_MULT)
    expect(BATCH_RATE_MULT).toBe(0.5)
  })
})

describe("unpriced billed units (F15)", () => {
  it("names every billed unit the rate card has no rate for", () => {
    expect(
      unpricedUnits(
        { requests: { web_search: 2, code_execution: 1 }, pages: 3 },
        { promptPer1M: 1, perRequestUsd: { web_search: 0.01 } }
      )
    ).toEqual(["code_execution", "pages"])
    expect(unpricedUnits({ requests: { web_search: 0 } }, { promptPer1M: 1 })).toEqual([])
  })

  it("reports a turn with an unpriced tool as not known, with the priced part as its cost", () => {
    const priced = priceTokensForModel(
      "anthropic",
      "claude-sonnet-4-5",
      {
        inputTokens: 1_000_000,
        requests: { mystery_tool: 2 },
      },
      { catalog: () => ({ promptPer1M: 1, completionPer1M: 1 }) }
    )
    expect(priced).toEqual({ cost: expect.closeTo(1, 9), known: false })
  })
})

describe("cacheCreationCostTokens (F04)", () => {
  it("prices a stored total and its split once: the split, plus what no TTL names", () => {
    expect(cacheCreationCostTokens(300, 100, 200)).toEqual({
      cacheCreationInputTokens: 0,
      cacheCreation5mInputTokens: 100,
      cacheCreation1hInputTokens: 200,
    })
    expect(cacheCreationCostTokens(350, 100, 200).cacheCreationInputTokens).toBe(50)
    expect(cacheCreationCostTokens(300, undefined, undefined).cacheCreationInputTokens).toBe(300)
    // A split reported without its total.
    expect(cacheCreationCostTokens(0, 100, 200).cacheCreationInputTokens).toBe(0)
  })

  it("turns the audit's $0.900 back into $0.525", () => {
    // $1/1M input: 300k writes split 100k at 5m (1.25×) and 200k at 1h (2×).
    const pricing = { promptPer1M: 1, completionPer1M: 1 }
    expect(
      costFromTokensUsd({ ...cacheCreationCostTokens(300_000, 100_000, 200_000) }, pricing)
    ).toBeCloseTo(0.525, 9)
  })
})
