import type { CustomProviderSettings, UserProviderSettings } from "@cognia/provider-types/provider"

import { compareValues, comparisonColumns, estimateCostPer1K } from "./model-comparison"

describe("comparisonColumns", () => {
  const settings: Record<string, UserProviderSettings> = {
    gw: {
      providerId: "gw",
      enabled: false,
      defaultModel: "",
      discoveredModels: [{ id: "alpha", name: "Alpha" }],
    },
  }

  it("gives every key a column, in order, whether or not its model still exists", () => {
    const columns = comparisonColumns(["gw:gone", "gw:alpha", "nobody:x"], settings, [])
    expect(columns.map(({ key, name, model }) => [key, name, model !== undefined])).toEqual([
      ["gw:gone", "gone", false],
      ["gw:alpha", "Alpha", true],
      ["nobody:x", "x", false],
    ])
  })

  it("names the provider the way the user did", () => {
    const custom = { id: "relay", name: "Our relay", isCustom: true, customModels: ["m:1"] }
    const [column] = comparisonColumns(["relay:m:1"], {}, [
      custom as unknown as CustomProviderSettings,
    ])
    expect(column).toMatchObject({ providerId: "relay", modelId: "m:1", providerName: "Our relay" })
    expect(column.model?.origin).toBe("listed")
  })
})

describe("compareValues", () => {
  it("finds the one value that leads", () => {
    expect(compareValues([3, 1, 2], "lower")).toEqual({ differs: true, bestIndex: 1 })
    expect(compareValues([3, 1, 2], "higher")).toEqual({ differs: true, bestIndex: 0 })
    expect(compareValues([3, 1, 2])).toEqual({ differs: true, bestIndex: null })
  })

  it("has no leader on a tie or when nothing else is known", () => {
    expect(compareValues([1, 1, 2], "lower").bestIndex).toBeNull()
    expect(compareValues([1, undefined], "lower")).toEqual({ differs: true, bestIndex: null })
    expect(compareValues([undefined, 0, 2], "lower").bestIndex).toBe(1)
    expect(compareValues([undefined, undefined], "lower").differs).toBe(false)
  })
})

describe("estimateCostPer1K", () => {
  it("needs both rates, and takes a negative one for a varying price", () => {
    expect(estimateCostPer1K({ promptPer1M: 2, completionPer1M: 10 })).toBe(3)
    expect(estimateCostPer1K({ promptPer1M: 0, completionPer1M: 0 })).toBe(0)
    expect(estimateCostPer1K({ promptPer1M: -1, completionPer1M: -1 })).toBeUndefined()
    expect(estimateCostPer1K(undefined)).toBeUndefined()
  })
})
