import { getBuiltInProviderCatalog } from "./built-in-provider-catalog"
import { DEFAULT_CONTEXT_WINDOW, getModelContextWindow } from "./context-window"

describe("getModelContextWindow", () => {
  it("falls back to the documented default for an undefined id", () => {
    expect(getModelContextWindow(undefined)).toBe(DEFAULT_CONTEXT_WINDOW)
  })

  it("falls back to the default for an empty string", () => {
    // Empty string is falsy so the early return triggers — codifies that.
    expect(getModelContextWindow("")).toBe(DEFAULT_CONTEXT_WINDOW)
  })

  it("falls back to the conservative 128k default for an unknown model id", () => {
    expect(getModelContextWindow("gpt-5-turbo")).toBe(128_000)
    expect(getModelContextWindow("gpt-5-turbo")).toBe(DEFAULT_CONTEXT_WINDOW)
  })

  it("uses the reconciled 128k window for DeepSeek tiers", () => {
    expect(getModelContextWindow("deepseek-chat")).toBe(128_000)
    expect(getModelContextWindow("deepseek-reasoner")).toBe(128_000)
  })

  it("returns 1M for any model carrying the .1m / -1m build suffix", () => {
    expect(getModelContextWindow("claude-sonnet-4-5-1m")).toBe(1_000_000)
    expect(getModelContextWindow("claude-sonnet-4-6.1m")).toBe(1_000_000)
    expect(getModelContextWindow("claude-haiku-4-5-1m")).toBe(1_000_000)
  })

  it("returns 1M for ids ending in [1m]", () => {
    expect(getModelContextWindow("claude-opus-4-8[1m]")).toBe(1_000_000)
  })

  it("returns 1M for the Claude 4.6+ Opus / Sonnet 1M tier", () => {
    expect(getModelContextWindow("claude-opus-4-6")).toBe(1_000_000)
    expect(getModelContextWindow("claude-opus-4-8")).toBe(1_000_000)
    expect(getModelContextWindow("claude-sonnet-4-6")).toBe(1_000_000)
  })

  it("returns 200k for the 200k-tier Claude models", () => {
    expect(getModelContextWindow("claude-opus-4-1-20250414")).toBe(200_000)
    expect(getModelContextWindow("claude-sonnet-4-5")).toBe(200_000)
    expect(getModelContextWindow("claude-haiku-4-5")).toBe(200_000)
    expect(getModelContextWindow("claude-3-5-sonnet-20241022")).toBe(200_000)
    expect(getModelContextWindow("claude-3-opus-20240229")).toBe(200_000)
  })

  it("knows common non-Claude windows", () => {
    expect(getModelContextWindow("gpt-4o-mini")).toBe(128_000)
    expect(getModelContextWindow("gpt-4.1")).toBe(1_000_000)
    expect(getModelContextWindow("o3-mini")).toBe(200_000)
    expect(getModelContextWindow("gemini-2.5-pro")).toBe(1_000_000)
  })

  it("recognizes dot-separated Claude 4.6+, Gemini 2.0/4, and GPT-5 tiers", () => {
    expect(getModelContextWindow("claude-sonnet-4.6")).toBe(1_000_000)
    expect(getModelContextWindow("claude-opus-4.6")).toBe(1_000_000)
    expect(getModelContextWindow("gemini-2.0-flash")).toBe(1_000_000)
    expect(getModelContextWindow("gemini-4-argon")).toBe(1_000_000)
    expect(getModelContextWindow("gpt-5.4")).toBe(1_050_000)
    expect(getModelContextWindow("gpt-5.5")).toBe(1_050_000)
    expect(getModelContextWindow("gpt-5.6")).toBe(1_050_000)
    expect(getModelContextWindow("gpt-5.4-mini")).toBe(400_000)
    expect(getModelContextWindow("gpt-5-mini")).toBe(400_000)
    expect(getModelContextWindow("gpt-5")).toBe(400_000)
  })

  it("knows the models that take less than the default, and the newest that take more", () => {
    for (const id of ["gpt-4", "openai/gpt-4", "gpt-4-0613"]) {
      expect(getModelContextWindow(id)).toBe(8_192)
    }
    expect(getModelContextWindow("gpt-4-32k")).toBe(32_768)
    expect(getModelContextWindow("gpt-3.5-turbo")).toBe(16_385)
    expect(getModelContextWindow("gpt-4-turbo")).toBe(128_000)
    expect(getModelContextWindow("gpt-4-1106-preview")).toBe(128_000)
    expect(getModelContextWindow("gpt-6.1-sol")).toBe(1_050_000)
    expect(getModelContextWindow("deepseek-v4-pro")).toBe(1_000_000)
    expect(getModelContextWindow("deepseek-flash")).toBe(1_000_000)
  })
})

describe("Claude 5 context windows", () => {
  // The regex table is ordered, and the generic Claude fallback sits below the
  // 1M rows. Without an explicit Claude-5 row `claude-sonnet-5` matched the
  // fallback and reported 200k against a catalogued 1M, while `claude-fable-5`
  // matched nothing and fell to the 128k default. That only bites where
  // `getModelConfig` misses — gateway-prefixed ids and relay providers — which
  // is exactly where it will bite.
  it("reports 1M for every catalogued Claude-5 model", () => {
    for (const modelId of ["claude-opus-5", "claude-sonnet-5", "claude-fable-5"]) {
      expect(getModelContextWindow(modelId)).toBe(1_000_000)
    }
  })

  it("resolves vendor-prefixed and gateway-prefixed Claude-5 ids", () => {
    expect(getModelContextWindow("us.anthropic.claude-sonnet-5")).toBe(1_000_000)
    expect(getModelContextWindow("anthropic/claude-opus-5")).toBe(1_000_000)
    expect(getModelContextWindow("claude-sonnet-5@default")).toBe(1_000_000)
  })

  it("keeps Haiku 4.5 at 200k", () => {
    expect(getModelContextWindow("claude-haiku-4-5-20251001")).toBe(200_000)
  })
})

describe("catalog parity", () => {
  // Turns "add a model family, forget the regex row" from a silent 5x context
  // error into a red test.
  it("agrees with every Anthropic catalog entry that declares a context length", () => {
    const anthropic = getBuiltInProviderCatalog().find((p) => p.id === "anthropic")
    expect(anthropic).toBeDefined()
    for (const model of anthropic?.models ?? []) {
      if (!model.contextLength) continue
      expect({ id: model.id, window: getModelContextWindow(model.id) }).toEqual({
        id: model.id,
        window: model.contextLength,
      })
    }
  })
})
