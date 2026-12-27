import type { CustomProviderSettings } from "@cognia/provider-types/provider"
import {
  adaptPresetToProviders,
  BUDGET_PRESET,
  BUILT_IN_PRESETS,
  getBuiltInPreset,
  PERFORMANCE_PRESET,
  RELIABILITY_PRESET,
} from "./built-in-presets"
import type { TierRankingInput } from "./tier-ranking"

const provider = (id: string, count = 6) =>
  ({
    id,
    name: id,
    enabled: true,
    defaultModel: "mid",
    customModels: Array.from({ length: count - 1 }, (_, index) => `step-${index}x`),
  }) as CustomProviderSettings

const inputOf = (...customProviders: CustomProviderSettings[]): TierRankingInput => ({
  sources: { customProviders },
  providerIds: customProviders.map(({ id }) => id),
  priceOf: () => 1,
})

describe("provider-routing built-in presets", () => {
  it("exposes budget, performance, and reliability presets", () => {
    expect(BUILT_IN_PRESETS).toHaveLength(3)
    expect(getBuiltInPreset("budget")).toBe(BUDGET_PRESET)
    expect(getBuiltInPreset("reliability")?.routingConfig?.maxFallbackAttempts).toBe(5)
  })

  it.each(BUILT_IN_PRESETS)("$name leaves the user's provider limits alone", (preset) => {
    expect(Object.keys(preset.routingConfig!).sort()).toEqual(["maxFallbackAttempts", "strategy"])
    expect(preset.routingConfig!.strategy).toBe(preset.strategy)
  })

  it("fills every tier from the providers it was given", () => {
    const adapted = adaptPresetToProviders(BUDGET_PRESET, inputOf(provider("a"), provider("b")))
    expect(adapted.mappings.map((mapping) => mapping.alias)).toEqual(
      BUDGET_PRESET.mappings.map((mapping) => mapping.alias)
    )
    expect(
      new Set(adapted.mappings.flatMap((mapping) => mapping.providers.map((e) => e.providerId)))
    ).toEqual(new Set(["a", "b"]))
    expect(BUDGET_PRESET.mappings.every((mapping) => mapping.providers.length === 0)).toBe(true)
  })

  it("keeps the chain as long as the preset is about", () => {
    const input = inputOf(provider("a", 20))
    const longest = (preset: typeof BUDGET_PRESET) =>
      Math.max(
        ...adaptPresetToProviders(preset, input).mappings.map((mapping) => mapping.providers.length)
      )
    expect(longest(PERFORMANCE_PRESET)).toBeLessThan(longest(BUDGET_PRESET))
    expect(longest(BUDGET_PRESET)).toBeLessThan(longest(RELIABILITY_PRESET))
  })

  it("drops the tiers no provider can fill", () => {
    expect(adaptPresetToProviders(BUDGET_PRESET, inputOf()).mappings).toEqual([])
  })
})
