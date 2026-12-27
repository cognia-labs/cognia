import {
  distributeEntries,
  findEnabledMapping,
  isRoutedChoice,
  isRoutingPlaceholderModel,
  meetsEntryConditions,
  spreadsRequests,
} from "./alias-resolver"
import type { ModelMapping, ModelMappingEntry } from "@cognia/provider-types/model-mapping"

function entry(
  providerId: string,
  modelId = "m",
  extras: Partial<ModelMappingEntry> = {}
): ModelMappingEntry {
  return { providerId, modelId, ...extras }
}

function mapping(alias: string, extras: Partial<ModelMapping> = {}): ModelMapping {
  return {
    id: `m-${alias}`,
    alias,
    providers: [entry("groq")],
    distribution: "priority",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...extras,
  }
}

const providersOf = (entries: readonly ModelMappingEntry[]) =>
  entries.map((item) => item.providerId)

describe("isRoutingPlaceholderModel", () => {
  it("flags the literal 'auto' case-insensitively", () => {
    expect(isRoutingPlaceholderModel("auto", undefined)).toBe(true)
    expect(isRoutingPlaceholderModel("AUTO", [])).toBe(true)
    expect(isRoutingPlaceholderModel("Auto", undefined)).toBe(true)
  })

  it("flags an enabled alias name and ignores a disabled one", () => {
    const mappings = [mapping("fast"), mapping("cheap", { enabled: false })]
    expect(isRoutingPlaceholderModel("fast", mappings)).toBe(true)
    expect(isRoutingPlaceholderModel("FAST", mappings)).toBe(true)
    expect(isRoutingPlaceholderModel("cheap", mappings)).toBe(false)
  })

  it("leaves concrete model ids and undefined alone", () => {
    const mappings = [mapping("fast")]
    expect(isRoutingPlaceholderModel("gpt-4o", mappings)).toBe(false)
    expect(isRoutingPlaceholderModel("claude-haiku-4-5", undefined)).toBe(false)
    expect(isRoutingPlaceholderModel(undefined, mappings)).toBe(false)
  })
})

describe("isRoutedChoice", () => {
  const settings = {
    customProviders: [
      { id: "relay", name: "Relay", enabled: true, baseURL: "https://r.example", models: ["fast"] },
    ] as never,
    modelMappings: [mapping("fast")],
  }

  it("routes an alias saved alone or beside a provider that has no such model", () => {
    expect(isRoutedChoice({ model: "fast" }, settings)).toBe(true)
    expect(isRoutedChoice({ model: "fast", providerId: "openai" }, settings)).toBe(true)
    expect(isRoutedChoice({ model: "auto", providerId: "openai" }, settings)).toBe(true)
  })

  it("keeps a model picked under the provider that offers it", () => {
    expect(isRoutedChoice({ model: "fast", providerId: "relay" }, settings)).toBe(false)
    expect(isRoutedChoice({ model: "gpt-5" }, settings)).toBe(false)
  })
})

describe("findEnabledMapping", () => {
  const fast = mapping("Fast")

  it("finds an alias in any letter case", () => {
    expect(findEnabledMapping("FAST", [fast])).toBe(fast)
  })

  it("skips a disabled mapping for an enabled one of the same name", () => {
    const off = mapping("fast", { id: "off", enabled: false })
    expect(findEnabledMapping("fast", [off])).toBeUndefined()
    expect(findEnabledMapping("fast", [off, fast])).toBe(fast)
  })

  it("finds nothing without mappings or under another name", () => {
    expect(findEnabledMapping("fast", undefined)).toBeUndefined()
    expect(findEnabledMapping("slow", [fast])).toBeUndefined()
  })
})

describe("meetsEntryConditions", () => {
  const limited = entry("a", "m", { conditions: { maxCostPer1M: 5, maxLatencyMs: 1000 } })

  it.each([
    ["within both limits", { costPer1M: 5, latencyMs: 1000 }, true],
    ["too dear", { costPer1M: 5.01, latencyMs: 10 }, false],
    ["too slow", { costPer1M: 1, latencyMs: 1001 }, false],
    ["with nothing measured", {}, true],
    ["too slow at an unknown price", { latencyMs: 2000 }, false],
  ])("answers for an entry %s", (_name, metrics, expected) => {
    expect(meetsEntryConditions(limited, metrics)).toBe(expected)
  })

  it("lets an entry without conditions through at any cost", () => {
    expect(meetsEntryConditions(entry("a"), { costPer1M: 999, latencyMs: 9999 })).toBe(true)
  })
})

describe("distributeEntries", () => {
  it("keeps a priority mapping's order in a list of its own", () => {
    const entries = [entry("a"), entry("b")]
    const ordered = distributeEntries(mapping("p"), entries)
    expect(ordered).toEqual(entries)
    expect(ordered).not.toBe(entries)
  })

  describe("round-robin", () => {
    it("starts one entry later with every request and keeps the rest as fallbacks", () => {
      const rotating = mapping("rr", { id: "rr-turns", distribution: "round-robin" })
      const entries = [entry("a"), entry("b"), entry("c")]
      const turns = Array.from({ length: 4 }, () =>
        providersOf(distributeEntries(rotating, entries))
      )
      expect(turns).toEqual([
        ["a", "b", "c"],
        ["b", "c", "a"],
        ["c", "a", "b"],
        ["a", "b", "c"],
      ])
    })

    it("counts each mapping on its own", () => {
      const entries = [entry("a"), entry("b")]
      const one = mapping("one", { id: "rr-one", distribution: "round-robin" })
      const two = mapping("two", { id: "rr-two", distribution: "round-robin" })
      distributeEntries(one, entries)
      expect(providersOf(distributeEntries(two, entries))).toEqual(["a", "b"])
      expect(providersOf(distributeEntries(one, entries))).toEqual(["b", "a"])
    })

    it("goes on when fewer entries can take the request", () => {
      const rotating = mapping("rr", { id: "rr-short", distribution: "round-robin" })
      for (let turn = 0; turn < 2; turn += 1) {
        distributeEntries(rotating, [entry("a"), entry("b"), entry("c")])
      }
      expect(providersOf(distributeEntries(rotating, [entry("a"), entry("b")]))).toEqual(["a", "b"])
      expect(providersOf(distributeEntries(rotating, [entry("a")]))).toEqual(["a"])
      expect(distributeEntries(rotating, [])).toEqual([])
    })
  })

  describe("weighted", () => {
    const weighted = mapping("w", { distribution: "weighted" })
    afterEach(() => jest.restoreAllMocks())

    it("draws the lead in proportion to the weights and keeps every entry", () => {
      const entries = [entry("rare", "m", { weight: 1 }), entry("usual", "m", { weight: 9 })]
      const random = jest.spyOn(Math, "random")
      const leadAt = (value: number) => {
        random.mockReturnValue(value)
        const ordered = distributeEntries(weighted, entries)
        expect(ordered).toHaveLength(2)
        return ordered[0].providerId
      }
      expect(leadAt(0.05)).toBe("rare")
      expect(leadAt(0.11)).toBe("usual")
      expect(leadAt(0.99)).toBe("usual")
    })

    it("treats a missing weight as 1", () => {
      const random = jest.spyOn(Math, "random")
      random.mockReturnValue(0.49)
      expect(distributeEntries(weighted, [entry("a"), entry("b")])[0].providerId).toBe("a")
      random.mockReturnValue(0.51)
      expect(distributeEntries(weighted, [entry("a"), entry("b")])[0].providerId).toBe("b")
    })

    it("keeps the written order when every weight is zero", () => {
      const entries = [entry("a", "m", { weight: 0 }), entry("b", "m", { weight: 0 })]
      expect(providersOf(distributeEntries(weighted, entries))).toEqual(["a", "b"])
    })
  })
})

describe("spreadsRequests", () => {
  it("is true for the distributions that pick the lead themselves", () => {
    expect(spreadsRequests(mapping("a", { distribution: "weighted" }))).toBe(true)
    expect(spreadsRequests(mapping("a", { distribution: "round-robin" }))).toBe(true)
    expect(spreadsRequests(mapping("a"))).toBe(false)
    expect(spreadsRequests(undefined)).toBe(false)
  })
})
