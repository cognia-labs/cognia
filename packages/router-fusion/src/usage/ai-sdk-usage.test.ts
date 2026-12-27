import type { RateCard } from "../contracts/schemas"
import { rawUsageFromAiSdk } from "./ai-sdk-usage"
import { normalizeUsage, priceUsage } from "./normalize"

const AI_SDK_SEMANTICS = {
  inputIncludesCacheRead: true,
  inputIncludesCacheWrite: true,
  outputIncludesReasoning: true,
} as const

const TEST_RATE_CARD: RateCard = {
  id: "rc-parity-1",
  example_only: true,
  currency: "USD",
  ordinary_input_per_million: "1.00",
  output_per_million: "2.00",
  cache_read_per_million: "0.10",
  cache_write_5m_per_million: "1.25",
  cache_write_1h_per_million: "2.00",
}

describe("rawUsageFromAiSdk", () => {
  it("returns null when usage is absent or carries neither input nor output counts", () => {
    expect(rawUsageFromAiSdk(undefined, undefined)).toBeNull()
    expect(rawUsageFromAiSdk(null, undefined)).toBeNull()
    expect(rawUsageFromAiSdk({}, undefined)).toBeNull()
    expect(rawUsageFromAiSdk({ cachedInputTokens: 10 }, undefined)).toBeNull()
  })

  it("preserves explicit zero counts when reported by the provider", () => {
    expect(rawUsageFromAiSdk({ inputTokens: 0, outputTokens: 0 })).toEqual({
      inputTokens: 0,
      outputTokens: 0,
    })
  })

  it("preserves Anthropic 1h cache-write TTL split so pricing matches sidecar (1,330 microusd)", () => {
    const raw = rawUsageFromAiSdk({
      inputTokens: 1_000,
      outputTokens: 10,
      inputTokenDetails: {
        noCacheTokens: 500,
        cacheReadTokens: 100,
        cacheWriteTokens: 400,
      },
      raw: {
        cache_creation: {
          ephemeral_5m_input_tokens: 0,
          ephemeral_1h_input_tokens: 400,
        },
        server_tool_use: {
          web_search_requests: 2,
        },
      },
    })
    expect(raw).toEqual({
      inputTokens: 1_000,
      outputTokens: 10,
      cacheReadTokens: 100,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 400,
      perCall: { web_search: 2 },
    })

    const normalized = normalizeUsage(raw!, AI_SDK_SEMANTICS)
    // 500 uncached ($1/M = 500) + 100 read ($0.1/M = 10) + 400 1h write ($2/M = 800) + 10 out ($2/M = 20) = 1,330
    const priced = priceUsage(normalized, TEST_RATE_CARD, { web_search: "0" })
    expect(priced.total_microusd).toBe(1_330)
  })

  it("reads v6 flat fields, providerMetadata cache writes, and reasoning tokens", () => {
    expect(
      rawUsageFromAiSdk(
        { inputTokens: 100, outputTokens: 20, cachedInputTokens: 30, reasoningTokens: 8 },
        { anthropic: { cacheCreationInputTokens: 7 } }
      )
    ).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 7,
      reasoningTokens: 8,
    })

    expect(
      rawUsageFromAiSdk(
        { inputTokens: 200, outputTokens: 10 },
        {
          anthropic: {
            cacheCreation: { ephemeral5mInputTokens: 50, ephemeral1hInputTokens: 100 },
          },
        }
      )
    ).toEqual({
      inputTokens: 200,
      outputTokens: 10,
      cacheWrite5mTokens: 50,
      cacheWrite1hTokens: 100,
    })
  })

  it("rejects non-integer floats and does not let explicit 0 shadow a non-zero fallback count", () => {
    expect(rawUsageFromAiSdk({ inputTokens: 12.5, outputTokens: 10 })).toBeNull()
    const raw = rawUsageFromAiSdk({
      inputTokens: { total: 500, cacheRead: 0 },
      cachedInputTokens: 250,
      outputTokens: 50,
    })
    expect(raw).toEqual({
      inputTokens: 500,
      outputTokens: 50,
      cacheReadTokens: 250,
    })
  })
})
