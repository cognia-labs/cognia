import type { ModelMapping } from "@cognia/provider-types/model-mapping"
import type { CustomProviderSettings } from "@cognia/provider-types/provider"
import { generateDefaultMappings, refreshDefaultMappings, tierEntries } from "./default-mappings"
import type { TierRankingInput } from "./tier-ranking"

const PRICES: Record<string, number> = { mid: 5, small: 1, large: 20 }

const provider = (id: string, over: Partial<CustomProviderSettings> = {}) =>
  ({
    id,
    name: id,
    enabled: true,
    defaultModel: "mid",
    customModels: ["small", "large"],
    ...over,
  }) as CustomProviderSettings

const inputOf = (...customProviders: CustomProviderSettings[]): TierRankingInput => ({
  sources: { customProviders },
  providerIds: customProviders.map(({ id }) => id),
  priceOf: (_providerId, modelId) => PRICES[modelId],
})

const modelsOf = (mappings: ModelMapping[], alias: string) =>
  mappings
    .find((mapping) => mapping.alias === alias)
    ?.providers.map(({ providerId, modelId }) => `${providerId}/${modelId}`)

describe("generateDefaultMappings", () => {
  it("returns no mappings when no provider offers a model", () => {
    expect(generateDefaultMappings(inputOf())).toEqual([])
    expect(
      generateDefaultMappings(inputOf(provider("a", { defaultModel: "", customModels: [] })))
    ).toEqual([])
  })

  it("fills one mapping per tier from the models on offer", () => {
    const mappings = generateDefaultMappings(inputOf(provider("a")))
    expect(mappings.map((mapping) => mapping.alias)).toEqual([
      "fast",
      "balanced",
      "powerful",
      "reasoning",
      "coding",
    ])
    expect(modelsOf(mappings, "fast")).toEqual(["a/small", "a/mid", "a/large"])
    expect(modelsOf(mappings, "balanced")).toEqual(["a/mid", "a/large", "a/small"])
    expect(modelsOf(mappings, "powerful")).toEqual(["a/large", "a/mid", "a/small"])
  })

  it("draws only from the providers it was given", () => {
    const input = inputOf(provider("a"), provider("b"))
    const mappings = generateDefaultMappings({ ...input, providerIds: ["b"] })
    expect(
      mappings.flatMap((mapping) => mapping.providers.map((entry) => entry.providerId))
    ).toEqual(expect.not.arrayContaining(["a"]))
  })

  it("seeds well-formed rows with ids of their own", () => {
    const mappings = generateDefaultMappings(inputOf(provider("a")))
    expect(new Set(mappings.map((mapping) => mapping.id)).size).toBe(mappings.length)
    for (const mapping of mappings) {
      expect(mapping).toMatchObject({ distribution: "priority", enabled: true, isDefault: true })
      expect(mapping.createdAt).toBe(mapping.updatedAt)
    }
  })

  it("leaves out a model the user kept out of Auto", () => {
    const mappings = generateDefaultMappings(
      inputOf(provider("a", { autoExcludedModels: ["small"] }))
    )
    expect(modelsOf(mappings, "fast")).toEqual(["a/mid", "a/large"])
  })
})

describe("tierEntries", () => {
  it("keeps a tier short", () => {
    const many = provider("a", { customModels: Array.from({ length: 30 }, (_, i) => `m-${i}x`) })
    expect(tierEntries("fast", inputOf(many))).toHaveLength(8)
    expect(tierEntries("fast", inputOf(many), 2)).toHaveLength(2)
  })
})

describe("refreshDefaultMappings", () => {
  const before = generateDefaultMappings(inputOf(provider("a")))
  const withB = inputOf(provider("a"), provider("b"))

  it("fills an untouched default again when the providers change", () => {
    const after = refreshDefaultMappings(before, withB)
    expect(modelsOf(after, "balanced")).toEqual(
      expect.arrayContaining(["a/mid", "b/mid", "b/small"])
    )
    expect(after.map((mapping) => mapping.id)).toEqual(before.map((mapping) => mapping.id))
    // Still untouched, so the next change of providers reaches it as well.
    expect(after.every((mapping) => mapping.updatedAt === mapping.createdAt)).toBe(true)
  })

  it("returns the same array when nothing changes", () => {
    expect(refreshDefaultMappings(before, inputOf(provider("a")))).toBe(before)
  })

  it("leaves an edited default, a user's own alias and a deleted tier alone", () => {
    const edited: ModelMapping = {
      ...before.find((mapping) => mapping.alias === "fast")!,
      providers: [{ providerId: "a", modelId: "large" }],
      updatedAt: before[0].createdAt + 1,
    }
    const own: ModelMapping = {
      ...before.find((mapping) => mapping.alias === "balanced")!,
      isDefault: false,
      providers: [{ providerId: "a", modelId: "small" }],
    }
    const after = refreshDefaultMappings([edited, own], withB)
    expect(after).toHaveLength(2)
    expect(after[0]).toBe(edited)
    expect(after[1]).toBe(own)
  })

  it("empties a tier nobody can fill, and fills it again later", () => {
    const off = provider("a", { allModelsDisabled: true })
    const empty = refreshDefaultMappings(before, inputOf(off))
    expect(empty.map((mapping) => mapping.providers)).toEqual(before.map(() => []))
    expect(refreshDefaultMappings(empty, inputOf(off))).toBe(empty)
    expect(refreshDefaultMappings(empty, inputOf(provider("a")))).toEqual(before)
  })
})
