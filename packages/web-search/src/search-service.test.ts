import { formatSearchResultsForLLM } from "./search-service"
import type { SearchProviderSettings, SearchResponse } from "./types"

const routeSearchMock = jest.fn()

jest.mock("./search-type-router", () => ({
  // Real eligibility / capability checks; only the adapter dispatch is stubbed.
  ...jest.requireActual("./search-type-router"),
  routeSearch: (...args: unknown[]) => routeSearchMock(...args),
}))

const tavilyTest = jest.fn()
const perplexityTest = jest.fn()
const exaTest = jest.fn()
const searchapiTest = jest.fn()
const serperTest = jest.fn()
const serpapiTest = jest.fn()
const googleTest = jest.fn()
const googleAITest = jest.fn()
const braveTest = jest.fn()
const deepseekTest = jest.fn()
const tinyfishTest = jest.fn()
const searxngTest = jest.fn()

jest.mock("./providers/tavily", () => ({
  testTavilyConnection: (...a: unknown[]) => tavilyTest(...a),
  searchWithTavily: jest.fn(),
}))
jest.mock("./providers/perplexity", () => ({
  testPerplexityConnection: (...a: unknown[]) => perplexityTest(...a),
  searchWithPerplexity: jest.fn(),
}))
jest.mock("./providers/exa", () => ({
  testExaConnection: (...a: unknown[]) => exaTest(...a),
  searchWithExa: jest.fn(),
}))
jest.mock("./providers/searchapi", () => ({
  testSearchAPIConnection: (...a: unknown[]) => searchapiTest(...a),
}))
jest.mock("./providers/serper", () => ({
  testSerperConnection: (...a: unknown[]) => serperTest(...a),
}))
jest.mock("./providers/serpapi", () => ({
  testSerpAPIConnection: (...a: unknown[]) => serpapiTest(...a),
}))
jest.mock("./providers/google", () => ({
  testGoogleConnection: (...a: unknown[]) => googleTest(...a),
}))
jest.mock("./providers/google-ai", () => ({
  testGoogleAIConnection: (...a: unknown[]) => googleAITest(...a),
}))
jest.mock("./providers/brave", () => ({
  testBraveConnection: (...a: unknown[]) => braveTest(...a),
}))
jest.mock("./providers/deepseek", () => ({
  ...jest.requireActual("./providers/deepseek"),
  testDeepSeekConnection: (...a: unknown[]) => deepseekTest(...a),
}))
jest.mock("./providers/tinyfish", () => ({
  ...jest.requireActual("./providers/tinyfish"),
  testTinyFishConnection: (...a: unknown[]) => tinyfishTest(...a),
}))
jest.mock("./providers/searxng", () => ({
  ...jest.requireActual("./providers/searxng"),
  testSearXNGConnection: (...a: unknown[]) => searxngTest(...a),
}))

// Usage stats flow through the host-injected reporter seam (ADR-0068 E2);
// the app-side store wiring is covered by lib/search/search-service.test.ts.
const incrementSearchUsageMock = jest.fn()

import {
  search,
  setSearchUsageReporter,
  stripUndefined,
  testProviderConnection,
  testProviderKeyPool,
} from "./search-service"
import { getProviderHealth, resetProviderHealth } from "./provider-health"
import { resetRotationState } from "./key-rotation"

beforeAll(() => {
  setSearchUsageReporter((...args) => incrementSearchUsageMock(...args))
})

afterAll(() => {
  setSearchUsageReporter(null)
})

function makeSettings(
  providerId: SearchProviderSettings["providerId"],
  overrides: Partial<SearchProviderSettings> = {}
): SearchProviderSettings {
  return {
    providerId,
    apiKey: "k-1234567890",
    enabled: true,
    priority: 1,
    ...overrides,
  }
}

beforeEach(() => {
  routeSearchMock.mockReset()
  incrementSearchUsageMock.mockClear()
  resetProviderHealth()
  resetRotationState()
  jest.spyOn(console, "warn").mockImplementation(() => {})
})

describe("search()", () => {
  it("throws when providerSettings missing", async () => {
    await expect(search("q")).rejects.toThrow(/Provider settings/)
  })

  it("throws when no providers enabled", async () => {
    await expect(search("q", { providerSettings: {} })).rejects.toThrow(/No search providers/)
  })

  it("throws when chosen provider is missing or unconfigured", async () => {
    const settings = {
      tavily: makeSettings("tavily", { enabled: false }),
      perplexity: makeSettings("perplexity"),
    }
    await expect(search("q", { provider: "tavily", providerSettings: settings })).rejects.toThrow(
      /not enabled/
    )
  })

  it("searches with the given provider and records success usage", async () => {
    const resp: SearchResponse = {
      provider: "tavily",
      query: "q",
      results: [],
      responseTime: 1,
    }
    routeSearchMock.mockResolvedValueOnce(resp)
    const settings = { tavily: makeSettings("tavily") }
    const r = await search("q", {
      provider: "tavily",
      providerSettings: settings,
    })
    expect(r).toEqual({ ...resp, diagnostics: { attemptedProviders: ["tavily"] } })
    await Promise.resolve()
    expect(incrementSearchUsageMock).toHaveBeenCalledWith("tavily", expect.any(Number), true)
  })

  it("falls back to next provider on failure", async () => {
    const settings = {
      tavily: makeSettings("tavily", { priority: 1 }),
      perplexity: makeSettings("perplexity", { priority: 2 }),
    }
    routeSearchMock.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({
      provider: "perplexity",
      query: "q",
      results: [],
      responseTime: 1,
    })
    const r = await search("q", { providerSettings: settings })
    expect(r.provider).toBe("perplexity")
    await Promise.resolve()
    expect(incrementSearchUsageMock).toHaveBeenCalledWith("tavily", expect.any(Number), false)
    expect(incrementSearchUsageMock).toHaveBeenCalledWith("perplexity", expect.any(Number), true)
  })

  it("tries preferred providers first in the requested order, then global priority", async () => {
    const settings = {
      tavily: makeSettings("tavily", { priority: 1 }),
      perplexity: makeSettings("perplexity", { priority: 2 }),
      exa: makeSettings("exa", { priority: 3 }),
    }
    routeSearchMock
      .mockRejectedValueOnce(new Error("preferred failed"))
      .mockRejectedValueOnce(new Error("second preferred failed"))
      .mockResolvedValueOnce({
        provider: "tavily",
        query: "q",
        results: [],
        responseTime: 1,
      })

    const result = await search("q", {
      providerSettings: settings,
      preferredProviders: ["exa", "perplexity", "exa"],
      maxRetries: 0,
    })

    expect(result.provider).toBe("tavily")
    expect(routeSearchMock.mock.calls.map((call) => call[1])).toEqual([
      "exa",
      "perplexity",
      "tavily",
    ])
  })

  it("post-filters includeDomains and falls back when a provider has no compliant results", async () => {
    const settings = {
      tavily: makeSettings("tavily", { priority: 1 }),
      perplexity: makeSettings("perplexity", { priority: 2 }),
    }
    routeSearchMock
      .mockResolvedValueOnce({
        provider: "tavily",
        query: "q",
        answer: "off-domain answer",
        results: [{ title: "Other", url: "https://other.test/a", content: "x", score: 1 }],
        responseTime: 1,
      })
      .mockResolvedValueOnce({
        provider: "perplexity",
        query: "q",
        results: [
          { title: "Docs", url: "https://docs.example.com/a", content: "x", score: 1 },
          { title: "Other", url: "https://other.test/b", content: "y", score: 0.5 },
        ],
        responseTime: 1,
      })

    const result = await search("q", {
      providerSettings: settings,
      includeDomains: ["example.com"],
      maxRetries: 0,
    })

    expect(routeSearchMock).toHaveBeenCalledTimes(2)
    expect(result.provider).toBe("perplexity")
    expect(result.results.map((item) => item.url)).toEqual(["https://docs.example.com/a"])
    expect(result.totalResults).toBe(1)
  })

  it("returns an empty filtered response when no provider has a compliant domain", async () => {
    const settings = {
      tavily: makeSettings("tavily", { priority: 1 }),
      perplexity: makeSettings("perplexity", { priority: 2 }),
    }
    routeSearchMock
      .mockResolvedValueOnce({
        provider: "tavily",
        query: "q",
        answer: "must not escape the domain constraint",
        results: [{ title: "A", url: "https://a.test", content: "a", score: 1 }],
        responseTime: 1,
      })
      .mockResolvedValueOnce({
        provider: "perplexity",
        query: "q",
        results: [{ title: "B", url: "not a valid URL", content: "b", score: 1 }],
        responseTime: 1,
      })

    const result = await search("q", {
      providerSettings: settings,
      includeDomains: ["allowed.test"],
      maxRetries: 0,
    })

    expect(result.results).toEqual([])
    expect(result.answer).toBeUndefined()
    expect(result.totalResults).toBe(0)
  })

  it("does not fall back when fallback disabled", async () => {
    const settings = {
      tavily: makeSettings("tavily"),
      perplexity: makeSettings("perplexity"),
    }
    routeSearchMock.mockRejectedValueOnce(new Error("boom"))
    await expect(
      search("q", {
        provider: "tavily",
        fallbackEnabled: false,
        providerSettings: settings,
      })
    ).rejects.toThrow(/boom/)
    expect(routeSearchMock).toHaveBeenCalledTimes(1)
  })

  it("skips an open-circuit provider (tries the healthy one first)", async () => {
    // Trip tavily's breaker directly.
    const health = getProviderHealth()
    health.setConfig({ failureThreshold: 1, cooldownMs: 60_000 })
    health.recordResult("tavily", false)

    const settings = {
      tavily: makeSettings("tavily", { priority: 1 }),
      perplexity: makeSettings("perplexity", { priority: 2 }),
    }
    routeSearchMock.mockResolvedValueOnce({
      provider: "perplexity",
      query: "q",
      results: [],
      responseTime: 1,
    })
    const r = await search("q", { providerSettings: settings })
    // perplexity is tried first because tavily's circuit is open.
    expect(r.provider).toBe("perplexity")
    expect(routeSearchMock).toHaveBeenCalledTimes(1)
    expect(routeSearchMock.mock.calls[0][1]).toBe("perplexity")
  })

  it("feeds the success latency into the circuit breaker's avgLatency", async () => {
    routeSearchMock.mockResolvedValueOnce({
      provider: "tavily",
      query: "q",
      results: [],
      responseTime: 1,
    })
    await search("q", {
      provider: "tavily",
      providerSettings: { tavily: makeSettings("tavily") },
    })
    const snap = getProviderHealth().snapshot("tavily")
    expect(snap.avgLatency).toBeGreaterThanOrEqual(0)
    expect(getProviderHealth().snapshotAll(["tavily"]).tavily.totalSuccesses).toBe(1)
  })
})

describe("search() option precedence", () => {
  const ok = (provider: SearchProviderSettings["providerId"]): SearchResponse => ({
    provider,
    query: "q",
    results: [],
    responseTime: 1,
  })

  it("merges baseOptions < provider defaultOptions < call-time overrides", async () => {
    routeSearchMock.mockResolvedValueOnce(ok("tavily"))
    await search("q", {
      provider: "tavily",
      providerSettings: {
        tavily: makeSettings("tavily", {
          defaultOptions: { searchType: "news", maxResults: 3 },
        }),
      },
      baseOptions: { searchType: "news", maxResults: 5, searchDepth: "advanced" },
      // Call-time fields win over both lower rungs — but only where defined.
      searchType: "general",
    })
    const options = routeSearchMock.mock.calls[0][3] as Record<string, unknown>
    expect(options).toMatchObject({
      searchType: "general", // call-time beats provider default + base
      maxResults: 3, // provider defaultOptions beats base
      searchDepth: "advanced", // untouched by upper rungs → base survives
    })
  })

  it("call-time fields set to undefined do not clobber provider defaults or base", async () => {
    routeSearchMock.mockResolvedValueOnce(ok("tavily"))
    await search("q", {
      provider: "tavily",
      providerSettings: {
        tavily: makeSettings("tavily", { defaultOptions: { searchType: "news" } }),
      },
      baseOptions: { maxResults: 7 },
      // Hosts emit fully-populated option objects with undefined placeholders.
      searchType: undefined,
      maxResults: undefined,
    })
    const options = routeSearchMock.mock.calls[0][3] as Record<string, unknown>
    expect(options.searchType).toBe("news")
    expect(options.maxResults).toBe(7)
  })

  it("the generate seam rides the call-time options through the merge", async () => {
    const generate = jest.fn()
    routeSearchMock.mockResolvedValueOnce(ok("tavily"))
    await search("q", {
      provider: "tavily",
      providerSettings: { tavily: makeSettings("tavily") },
      baseOptions: { maxResults: 5 },
      generate,
    })
    const options = routeSearchMock.mock.calls[0][3] as { generate?: unknown }
    expect(options.generate).toBe(generate)
  })

  it("domain filtering reads the effective per-attempt options, not only call-time", async () => {
    routeSearchMock.mockResolvedValueOnce({
      provider: "tavily",
      query: "q",
      results: [
        { title: "On-domain", url: "https://docs.example.com/a", content: "x", score: 1 },
        { title: "Off-domain", url: "https://other.test/b", content: "y", score: 0.5 },
      ],
      responseTime: 1,
    })
    const r = await search("q", {
      provider: "tavily",
      providerSettings: {
        tavily: makeSettings("tavily", {
          defaultOptions: { includeDomains: ["example.com"] },
        }),
      },
      baseOptions: { searchType: "general" },
    })
    expect(r.results.map((item) => item.url)).toEqual(["https://docs.example.com/a"])
  })
})

describe("stripUndefined", () => {
  it("drops undefined-valued keys and keeps everything else", () => {
    expect(
      stripUndefined({ a: 1, b: undefined, c: false, d: null, e: 0 } as Record<string, unknown>)
    ).toEqual({ a: 1, c: false, d: null, e: 0 })
    expect(stripUndefined({})).toEqual({})
  })
})

describe("search() retry + key rotation", () => {
  const ok = (provider: SearchProviderSettings["providerId"]): SearchResponse => ({
    provider,
    query: "q",
    results: [],
    responseTime: 1,
  })

  it("retries the same provider on a transient error, then succeeds", async () => {
    routeSearchMock
      .mockRejectedValueOnce(new Error("Tavily API error: 429 - rate limited"))
      .mockResolvedValueOnce(ok("tavily"))
    const r = await search("q", {
      provider: "tavily",
      providerSettings: { tavily: makeSettings("tavily") },
      fallbackEnabled: false,
      retryBackoffMs: 0,
    })
    expect(r.provider).toBe("tavily")
    expect(routeSearchMock).toHaveBeenCalledTimes(2)
  })

  it("rotates to the next key across retries when the pool has multiple keys", async () => {
    const settings = {
      tavily: makeSettings("tavily", {
        apiKey: "key-A",
        apiKeys: ["key-B"],
        apiKeyRotationEnabled: true,
        apiKeyRotationStrategy: "round-robin",
      }),
    }
    routeSearchMock
      .mockRejectedValueOnce(new Error("API error: 429 - x"))
      .mockResolvedValueOnce(ok("tavily"))
    await search("q", {
      provider: "tavily",
      providerSettings: settings,
      fallbackEnabled: false,
      retryBackoffMs: 0,
    })
    const key1 = (routeSearchMock.mock.calls[0][2] as SearchProviderSettings).apiKey
    const key2 = (routeSearchMock.mock.calls[1][2] as SearchProviderSettings).apiKey
    expect(key1).toBe("key-A")
    expect(key2).toBe("key-B")
  })

  it("does not retry when maxRetries is 0", async () => {
    routeSearchMock.mockRejectedValueOnce(new Error("API error: 429 - x"))
    await expect(
      search("q", {
        provider: "tavily",
        providerSettings: { tavily: makeSettings("tavily") },
        fallbackEnabled: false,
        maxRetries: 0,
      })
    ).rejects.toThrow(/429/)
    expect(routeSearchMock).toHaveBeenCalledTimes(1)
  })

  it("does not retry a permanent (4xx) error — falls straight through to the next provider", async () => {
    const settings = {
      tavily: makeSettings("tavily", { priority: 1 }),
      perplexity: makeSettings("perplexity", { priority: 2 }),
    }
    routeSearchMock
      .mockRejectedValueOnce(new Error("API error: 400 - bad query"))
      .mockResolvedValueOnce(ok("perplexity"))
    const r = await search("q", { providerSettings: settings, retryBackoffMs: 0 })
    expect(r.provider).toBe("perplexity")
    // tavily attempted once (no retry) + perplexity once
    expect(routeSearchMock).toHaveBeenCalledTimes(2)
  })

  it("exhausts retries then falls back to the next provider under default attempt budget", async () => {
    const settings = {
      tavily: makeSettings("tavily", { priority: 1 }),
      perplexity: makeSettings("perplexity", { priority: 2 }),
    }
    routeSearchMock
      .mockRejectedValueOnce(new Error("API error: 500 - x"))
      .mockRejectedValueOnce(new Error("API error: 500 - x"))
      .mockRejectedValueOnce(new Error("API error: 500 - x"))
      .mockResolvedValueOnce(ok("perplexity"))
    const r = await search("q", { providerSettings: settings, retryBackoffMs: 0 })
    expect(r.provider).toBe("perplexity")
    // tavily: 1 + 2 retries = 3 attempts (default maxRetries=2), then perplexity
    expect(routeSearchMock).toHaveBeenCalledTimes(4)
  })

  it("honors an explicit maxAttempts cap across retries and fallback", async () => {
    const settings = {
      tavily: makeSettings("tavily", { priority: 1 }),
      perplexity: makeSettings("perplexity", { priority: 2 }),
    }
    routeSearchMock.mockRejectedValue(new Error("API error: 500 - x"))
    await expect(
      search("q", { providerSettings: settings, retryBackoffMs: 0, maxAttempts: 3 })
    ).rejects.toThrow(/500/)
    expect(routeSearchMock).toHaveBeenCalledTimes(3)
    routeSearchMock.mockReset()
  })

  it("falls back to the next provider on a per-provider TimeoutError while budget remains", async () => {
    const settings = {
      tavily: makeSettings("tavily", { priority: 1 }),
      perplexity: makeSettings("perplexity", { priority: 2 }),
    }
    const timeoutErr = Object.assign(new Error("Request timed out"), { name: "TimeoutError" })
    routeSearchMock.mockRejectedValueOnce(timeoutErr).mockResolvedValueOnce(ok("perplexity"))
    const r = await search("q", {
      providerSettings: settings,
      maxRetries: 0,
      retryBackoffMs: 0,
    })
    expect(r.provider).toBe("perplexity")
    expect(routeSearchMock.mock.calls.map((c) => c[1])).toEqual(["tavily", "perplexity"])
  })

  it("stops retrying 401/403 once every key in a multi-key pool has been tried (no wraparound)", async () => {
    const settings = {
      tavily: makeSettings("tavily", { priority: 1, apiKey: "k1", apiKeys: ["k2"] }),
      perplexity: makeSettings("perplexity", { priority: 2 }),
    }
    const authErr = Object.assign(new Error("Tavily API error: 401 - invalid key"), { status: 401 })
    routeSearchMock
      .mockRejectedValueOnce(authErr)
      .mockRejectedValueOnce(authErr)
      .mockResolvedValueOnce(ok("perplexity"))
    const r = await search("q", { providerSettings: settings, maxRetries: 3, retryBackoffMs: 0 })
    expect(r.provider).toBe("perplexity")
    // Exactly 2 tries on tavily (k1, k2 — never wraps back to k1), then falls back to perplexity
    expect(
      routeSearchMock.mock.calls.map((c) => [c[1], (c[2] as SearchProviderSettings).apiKey])
    ).toEqual([
      ["tavily", "k1"],
      ["tavily", "k2"],
      ["perplexity", "k-1234567890"],
    ])
  })

  it("prefers providers natively supporting global defaultSearchType over degraded general-only ones", async () => {
    const settings = {
      perplexity: makeSettings("perplexity", { priority: 1 }),
      tavily: makeSettings("tavily", { priority: 2 }),
    }
    routeSearchMock.mockResolvedValueOnce(ok("tavily"))
    const r = await search("breaking news", {
      providerSettings: settings,
      baseOptions: { searchType: "news" },
    })
    expect(r.provider).toBe("tavily")
    expect(routeSearchMock).toHaveBeenCalledTimes(1)
    expect(routeSearchMock.mock.calls[0][1]).toBe("tavily")
  })

  it("runs a grounding provider when it is the only enabled provider", async () => {
    const settings = {
      "google-ai": makeSettings("google-ai", { priority: 1 }),
    }
    routeSearchMock.mockResolvedValueOnce(ok("google-ai"))
    const r = await search("q", { providerSettings: settings })
    expect(r.provider).toBe("google-ai")
  })

  it("strips trailing dots when enforcing excludeDomains host-side", async () => {
    const settings = { tavily: makeSettings("tavily", { priority: 1 }) }
    routeSearchMock.mockResolvedValueOnce({
      provider: "tavily",
      query: "q",
      results: [
        { title: "Blocked", url: "https://blocked.com./page", content: "x", score: 1 },
        { title: "Ok", url: "https://allowed.com/page", content: "y", score: 0.9 },
      ],
      responseTime: 1,
    })
    const r = await search("q", {
      providerSettings: settings,
      excludeDomains: ["blocked.com"],
    })
    expect(r.results.map((x) => x.title)).toEqual(["Ok"])
  })

  it("does not re-send a rejected single key on 401", async () => {
    const settings = {
      tavily: makeSettings("tavily", { priority: 1 }),
      perplexity: makeSettings("perplexity", { priority: 2 }),
    }
    routeSearchMock
      .mockRejectedValueOnce(
        Object.assign(new Error("Tavily API error: 401 - bad key"), { status: 401 })
      )
      .mockResolvedValueOnce(ok("perplexity"))
    const r = await search("q", { providerSettings: settings, retryBackoffMs: 0 })
    expect(r.provider).toBe("perplexity")
    expect(routeSearchMock.mock.calls.map((c) => c[1])).toEqual(["tavily", "perplexity"])
  })

  it("skips DeepSeek without tripping circuit breaker when query exceeds 128 chars", async () => {
    const settings = {
      deepseek: makeSettings("deepseek", { priority: 1 }),
      tavily: makeSettings("tavily", { priority: 2 }),
    }
    routeSearchMock.mockResolvedValueOnce(ok("tavily"))
    const longQuery = "a".repeat(140)
    const r = await search(longQuery, { providerSettings: settings })
    expect(r.provider).toBe("tavily")
    expect(routeSearchMock).toHaveBeenCalledTimes(1)
    expect(routeSearchMock.mock.calls[0][1]).toBe("tavily")
    expect(getProviderHealth().snapshot("deepseek").status).toBe("unknown")
  })

  it("rethrows AbortError when callerSignal is already aborted instead of 'All search providers failed'", async () => {
    const ac = new AbortController()
    ac.abort(new DOMException("Cancelled by user", "AbortError"))
    const settings = { tavily: makeSettings("tavily") }
    await expect(
      search("q", { providerSettings: settings, abortSignal: ac.signal })
    ).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(routeSearchMock).not.toHaveBeenCalled()
  })

  it("does not mistake a vendor ProviderHttpError mentioning 'cancelled' for a caller abort", async () => {
    const { ProviderHttpError } = await import("./proxy-search-fetch")
    const settings = {
      tavily: makeSettings("tavily", { priority: 1 }),
      perplexity: makeSettings("perplexity", { priority: 2 }),
    }
    routeSearchMock
      .mockRejectedValueOnce(new ProviderHttpError("Tavily", 503, "Upstream request cancelled"))
      .mockResolvedValueOnce(ok("perplexity"))
    const r = await search("q", { providerSettings: settings, maxRetries: 0, retryBackoffMs: 0 })
    expect(r.provider).toBe("perplexity")
  })

  it("rejects invalid non-empty caller includeDomains instead of silently widening to host domains", async () => {
    const { applyEnforcedPolicy, SearchDomainPolicyError } = await import("./search-service")
    expect(() =>
      applyEnforcedPolicy(
        { includeDomains: ["not a valid domain!!!"] },
        { includeDomains: ["github.com"] },
        { callerIncludeDomains: true }
      )
    ).toThrow(SearchDomainPolicyError)
  })
})

describe("search() eligibility and policy", () => {
  const ok = (provider: SearchProviderSettings["providerId"]): SearchResponse => ({
    provider,
    query: "q",
    results: [{ title: "t", url: "https://example.com/", content: "", score: 1 }],
    responseTime: 1,
  })

  beforeEach(() => {
    routeSearchMock.mockReset()
    resetProviderHealth()
  })

  it("fails before any I/O when no enabled provider supports the explicit type", async () => {
    const settings = { perplexity: makeSettings("perplexity") }
    await expect(
      search("q", { providerSettings: settings, searchType: "images" })
    ).rejects.toMatchObject({ name: "SearchCapabilityError", reason: "unsupported-type" })
    expect(routeSearchMock).not.toHaveBeenCalled()
  })

  it("skips a provider that cannot serve the type instead of downgrading it to general", async () => {
    const settings = {
      perplexity: makeSettings("perplexity", { priority: 1 }),
      serper: makeSettings("serper", { priority: 2 }),
    }
    routeSearchMock.mockResolvedValueOnce(ok("serper"))
    const r = await search("q", { providerSettings: settings, searchType: "images" })
    expect(r.provider).toBe("serper")
    expect(routeSearchMock.mock.calls.map((c) => c[1])).toEqual(["serper"])
  })

  it("degrades a host-default type a provider lacks, with disclosure, instead of failing", async () => {
    const settings = { perplexity: makeSettings("perplexity") }
    routeSearchMock.mockResolvedValueOnce(ok("perplexity"))
    const r = await search("q", { providerSettings: settings, baseOptions: { searchType: "news" } })
    expect(routeSearchMock.mock.calls[0][3]).toMatchObject({ searchType: "general" })
    expect(r.diagnostics?.degradedControls).toContain("searchType")
  })

  it("a strict pin whose provider is ineligible never becomes another provider", async () => {
    const settings = {
      perplexity: makeSettings("perplexity", { priority: 1 }),
      serper: makeSettings("serper", { priority: 2 }),
    }
    await expect(
      search("q", {
        provider: "perplexity",
        allowFallback: false,
        providerSettings: settings,
        searchType: "images",
      })
    ).rejects.toMatchObject({ reason: "unsupported-type" })
    expect(routeSearchMock).not.toHaveBeenCalled()
  })

  it("never lets a provider's own defaults weaken host-enforced policy", async () => {
    const settings = {
      tavily: makeSettings("tavily", {
        defaultOptions: {
          safeSearch: "off",
          excludeDomains: [],
          includeDomains: ["other.example"],
        },
      }),
    }
    routeSearchMock.mockResolvedValueOnce(ok("tavily"))
    await search("q", {
      providerSettings: settings,
      enforced: {
        safeSearch: "strict",
        includeDomains: ["allowed.example"],
        excludeDomains: ["spam.example"],
      },
    })
    expect(routeSearchMock.mock.calls[0][3]).toMatchObject({
      safeSearch: "strict",
      includeDomains: ["allowed.example"],
      excludeDomains: ["spam.example"],
    })
  })

  it("re-applies enforced policy over provider defaults on the wire request", async () => {
    const settings = {
      tavily: makeSettings("tavily", { defaultOptions: { safeSearch: "off", excludeDomains: [] } }),
    }
    routeSearchMock.mockResolvedValueOnce(ok("tavily"))
    await search("q", {
      providerSettings: settings,
      enforced: { safeSearch: "strict", excludeDomains: ["spam.example"] },
    })
    expect(routeSearchMock.mock.calls[0][3]).toMatchObject({
      safeSearch: "strict",
      excludeDomains: ["spam.example"],
    })
  })

  it("fails before I/O when the requested domains lie outside the host's sources", async () => {
    const settings = { tavily: makeSettings("tavily") }
    await expect(
      search("q", {
        providerSettings: settings,
        includeDomains: ["other.example"],
        enforced: { includeDomains: ["allowed.example"] },
      })
    ).rejects.toMatchObject({ name: "SearchDomainPolicyError" })
    expect(routeSearchMock).not.toHaveBeenCalled()
  })

  it("never falls back to a grounding provider the user did not choose", async () => {
    const settings = {
      tavily: makeSettings("tavily", { priority: 1 }),
      "google-ai": makeSettings("google-ai", { priority: 2 }),
    }
    routeSearchMock.mockRejectedValueOnce(Object.assign(new Error("bad"), { status: 400 }))
    await expect(search("q", { provider: "tavily", providerSettings: settings })).rejects.toThrow()
    expect(routeSearchMock.mock.calls.map((c) => c[1])).toEqual(["tavily"])
  })

  it("runs a grounding provider the user chose", async () => {
    const settings = { "google-ai": makeSettings("google-ai") }
    routeSearchMock.mockResolvedValueOnce(ok("google-ai"))
    const r = await search("q", { provider: "google-ai", providerSettings: settings })
    expect(r.provider).toBe("google-ai")
  })

  it("clears an answer with no allowed grounding result under a hard source scope", async () => {
    const settings = { tavily: makeSettings("tavily") }
    routeSearchMock.mockResolvedValueOnce({ ...ok("tavily"), results: [], answer: "unsourced" })
    const r = await search("q", {
      providerSettings: settings,
      fallbackEnabled: false,
      enforced: { includeDomains: ["allowed.example"] },
    })
    expect(r.answer).toBeUndefined()
    expect(r.diagnostics?.answerCleared).toBe("policy-filtered")
  })

  it("makes providers that cannot enforce strict safe search ineligible", async () => {
    const settings = {
      exa: makeSettings("exa", { priority: 1 }),
      brave: makeSettings("brave", { priority: 2 }),
    }
    routeSearchMock.mockResolvedValueOnce(ok("brave"))
    const r = await search("q", { providerSettings: settings, safeSearch: "strict" })
    expect(r.provider).toBe("brave")
    expect(routeSearchMock.mock.calls.map((c) => c[1])).toEqual(["brave"])
  })

  it("never runs a retired provider even when it is enabled and pinned", async () => {
    const settings = { bing: makeSettings("bing"), brave: makeSettings("brave") }
    await expect(
      search("q", { provider: "bing", providerSettings: settings })
    ).rejects.toMatchObject({
      reason: "retired",
    })
    routeSearchMock.mockResolvedValueOnce(ok("brave"))
    const r = await search("q", { providerSettings: settings })
    expect(r.provider).toBe("brave")
    expect(routeSearchMock.mock.calls.map((c) => c[1])).toEqual(["brave"])
  })

  it("filters excluded domains host-side from results and images and clears the answer", async () => {
    const settings = { serper: makeSettings("serper") }
    routeSearchMock.mockResolvedValueOnce({
      provider: "serper",
      query: "q",
      answer: "synthesized",
      results: [
        { title: "a", url: "https://good.example/a", content: "", score: 1 },
        { title: "b", url: "https://bad.example/b", content: "", score: 0.5 },
      ],
      images: [{ url: "https://cdn.bad.example/i.png" }, { url: "https://good.example/i.png" }],
      responseTime: 1,
    })
    const r = await search("q", { providerSettings: settings, excludeDomains: ["bad.example"] })
    expect(r.results.map((x) => x.url)).toEqual(["https://good.example/a"])
    expect(r.images?.map((x) => x.url)).toEqual(["https://good.example/i.png"])
    expect(r.answer).toBeUndefined()
    expect(r.diagnostics).toMatchObject({
      answerCleared: "policy-filtered",
      removedByPolicy: { results: 1, images: 1 },
    })
  })

  it("threads one cancellation signal into the adapter and stops fallback on abort", async () => {
    const settings = {
      tavily: makeSettings("tavily", { priority: 1 }),
      perplexity: makeSettings("perplexity", { priority: 2 }),
    }
    const controller = new AbortController()
    routeSearchMock.mockImplementationOnce(
      async (_q, _p, _s, options: { signal?: AbortSignal }) => {
        expect(options.signal).toBeDefined()
        controller.abort()
        throw new DOMException("Aborted", "AbortError")
      }
    )
    await expect(
      search("q", { providerSettings: settings, abortSignal: controller.signal })
    ).rejects.toThrow(/Abort/)
    expect(routeSearchMock).toHaveBeenCalledTimes(1)
  })

  it("times out the whole search on its own budget", async () => {
    const settings = { tavily: makeSettings("tavily") }
    routeSearchMock.mockImplementationOnce(
      (_q, _p, _s, options: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(options.signal.reason), {
            once: true,
          })
        })
    )
    await expect(search("q", { providerSettings: settings, budgetMs: 20 })).rejects.toThrow(
      /budget/
    )
  })
})

describe("testProviderConnection", () => {
  it("dispatches to the correct provider test", async () => {
    tavilyTest.mockResolvedValueOnce(true)
    expect(await testProviderConnection("tavily", "k")).toBe(true)
    perplexityTest.mockResolvedValueOnce(true)
    expect(await testProviderConnection("perplexity", "k")).toBe(true)
    exaTest.mockResolvedValueOnce(true)
    expect(await testProviderConnection("exa", "k")).toBe(true)
    searchapiTest.mockResolvedValueOnce(true)
    expect(await testProviderConnection("searchapi", "k")).toBe(true)
    serperTest.mockResolvedValueOnce(true)
    expect(await testProviderConnection("serper", "k")).toBe(true)
    serpapiTest.mockResolvedValueOnce(true)
    expect(await testProviderConnection("serpapi", "k")).toBe(true)
    // Retired: never sends a request.
    expect(await testProviderConnection("bing", "k")).toBe(false)
    deepseekTest.mockResolvedValueOnce(true)
    expect(await testProviderConnection("deepseek", "k")).toBe(true)
    tinyfishTest.mockResolvedValueOnce(true)
    expect(await testProviderConnection("tinyfish", "k")).toBe(true)
    searxngTest.mockResolvedValueOnce(true)
    expect(await testProviderConnection("searxng", "", { baseUrl: "https://search.example" })).toBe(
      true
    )
    expect(searxngTest).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "https://search.example" })
    )
    googleAITest.mockResolvedValueOnce(true)
    expect(await testProviderConnection("google-ai", "k")).toBe(true)
    braveTest.mockResolvedValueOnce(true)
    expect(await testProviderConnection("brave", "k")).toBe(true)
  })

  it("requires cx for google", async () => {
    expect(await testProviderConnection("google", "k")).toBe(false)
    expect(await testProviderConnection("google", "k", { cx: "" })).toBe(false)
    googleTest.mockResolvedValueOnce(true)
    expect(await testProviderConnection("google", "k", { cx: "abc" })).toBe(true)
  })

  it("returns false on thrown errors", async () => {
    tavilyTest.mockRejectedValueOnce(new Error("network"))
    expect(await testProviderConnection("tavily", "k")).toBe(false)
  })

  it("returns false for unknown provider", async () => {
    expect(await testProviderConnection("nope" as SearchProviderSettings["providerId"], "k")).toBe(
      false
    )
  })
})

describe("testProviderKeyPool", () => {
  beforeEach(() => {
    tavilyTest.mockReset()
  })

  it("tests every key in the pool sequentially, primary first", async () => {
    const order: string[] = []
    tavilyTest.mockImplementation(async (key: string) => {
      order.push(key)
      return key !== "key-B"
    })
    const results = await testProviderKeyPool(
      "tavily",
      makeSettings("tavily", { apiKey: "key-A", apiKeys: ["key-B", "key-C"] })
    )
    // Sequential: each call observed after the previous resolved.
    expect(order).toEqual(["key-A", "key-B", "key-C"])
    expect(results).toEqual([
      { index: 0, ok: true, keyHint: "ey-A" },
      { index: 1, ok: false, keyHint: "ey-B" },
      { index: 2, ok: true, keyHint: "ey-C" },
    ])
    for (const call of tavilyTest.mock.calls) {
      expect(call[0]).toEqual(expect.any(String))
    }
  })

  it("dedupes the pool and drops blank entries (buildKeyPool semantics)", async () => {
    tavilyTest.mockResolvedValue(true)
    const results = await testProviderKeyPool(
      "tavily",
      makeSettings("tavily", { apiKey: "key-A", apiKeys: ["key-A", "  ", "key-B"] })
    )
    expect(tavilyTest).toHaveBeenCalledTimes(2)
    expect(results.map((r) => r.keyHint)).toEqual(["ey-A", "ey-B"])
  })

  it("falls back to the primary key when the pool is empty", async () => {
    tavilyTest.mockResolvedValue(false)
    const results = await testProviderKeyPool(
      "tavily",
      makeSettings("tavily", { apiKey: "", apiKeys: [] })
    )
    expect(results).toEqual([{ index: 0, ok: false, keyHint: "" }])
  })

  it("passes the provider settings through (google needs cx)", async () => {
    googleTest.mockReset().mockResolvedValue(true)
    const results = await testProviderKeyPool(
      "google",
      makeSettings("google", { apiKey: "g-key", apiKeys: ["g-backup"], cx: "engine" })
    )
    expect(googleTest).toHaveBeenNthCalledWith(1, "g-key", "engine")
    expect(googleTest).toHaveBeenNthCalledWith(2, "g-backup", "engine")
    expect(results.every((r) => r.ok)).toBe(true)
  })
})

describe("formatSearchResultsForLLM", () => {
  it("includes provider, answer, and each result", () => {
    const text = formatSearchResultsForLLM({
      provider: "tavily",
      query: "react",
      answer: "summary",
      results: [
        {
          title: "First",
          url: "https://example.com",
          content: "Body 1",
          score: 1,
          publishedDate: "2024-01-01",
        },
      ],
      responseTime: 12,
    })
    expect(text).toContain("react")
    expect(text).toContain("tavily")
    expect(text).toContain("summary")
    expect(text).toContain("First")
    expect(text).toContain("Published: 2024-01-01")
  })

  it("bounds verbose answers, snippets, and result count", () => {
    const text = formatSearchResultsForLLM(
      {
        provider: "tavily",
        query: "react",
        answer: "A".repeat(3_000),
        results: Array.from({ length: 15 }, (_, i) => ({
          title: `Title ${i}`,
          url: `https://example.com/${i}`,
          content: "B".repeat(1_000),
          score: 1,
        })),
        responseTime: 12,
      },
      { maxResults: 5, maxSnippetChars: 100, maxAnswerChars: 200 }
    )
    expect(text).toContain("Title 4")
    expect(text).not.toContain("Title 5")
    expect(text).not.toContain("A".repeat(250))
    expect(text).not.toContain("B".repeat(150))
  })

  it("works with no answer/results", () => {
    const text = formatSearchResultsForLLM({
      provider: "tavily",
      query: "q",
      results: [],
      responseTime: 1,
    })
    expect(text).toContain("Web Search Results")
  })
})
