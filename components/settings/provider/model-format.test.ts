import {
  COMPARISON_MAX_MODELS,
  comparisonModelKey,
  formatUsdPerMillion,
  parseComparisonModelKey,
} from "./model-format"

describe("formatUsdPerMillion", () => {
  it("prints two decimals and a bare $0 for free tiers", () => {
    expect(formatUsdPerMillion(3)).toBe("$3.00")
    expect(formatUsdPerMillion(0.15)).toBe("$0.15")
    expect(formatUsdPerMillion(1500)).toBe("$1500.00")
    expect(formatUsdPerMillion(0)).toBe("$0")
    expect(formatUsdPerMillion(Number.NaN)).toBe("—")
  })

  it("keeps a rate below a cent instead of rounding it away", () => {
    expect(formatUsdPerMillion(0.075)).toBe("$0.075")
    expect(formatUsdPerMillion(0.0375)).toBe("$0.0375")
    expect(formatUsdPerMillion(0.005)).toBe("$0.005")
  })
})

describe("comparison keys", () => {
  it("qualifies a model id with its provider, keeping any colon in the model id", () => {
    expect(comparisonModelKey("bedrock", "us.anthropic:claude")).toBe("bedrock:us.anthropic:claude")
  })

  it("splits a key at the provider that exists, whichever half holds a colon", () => {
    const known = new Set(["ollama", "plugin", "plugin:relay"])
    const parse = (key: string) => parseComparisonModelKey(key, (id) => known.has(id))
    expect(parse("ollama:llama3:8b")).toEqual({ providerId: "ollama", modelId: "llama3:8b" })
    expect(parse("plugin:relay:gpt-5")).toEqual({ providerId: "plugin:relay", modelId: "gpt-5" })
    // Its provider was removed.
    expect(parse("custom-1:llama3:8b")).toEqual({ providerId: "custom-1", modelId: "llama3:8b" })
  })

  it("pins the shared selection cap", () => {
    expect(COMPARISON_MAX_MODELS).toBe(4)
  })
})
