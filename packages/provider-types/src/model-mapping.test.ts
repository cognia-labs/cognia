import { DEFAULT_ROUTING_CONFIG, type ModelMapping } from "./model-mapping"

describe("DEFAULT_ROUTING_CONFIG", () => {
  it("defaults to reliability with bounded plugin and fallback attempts", () => {
    expect(DEFAULT_ROUTING_CONFIG).toEqual({
      strategy: "reliability",
      providerConstraints: [],
      maxFallbackAttempts: 3,
      pluginTimeoutMs: 250,
      // Reliability default: breaker ships enabled with conservative thresholds.
      circuitBreaker: {
        enabled: true,
        failureThreshold: 5,
        windowDurationMs: 60000,
        cooldownMs: 30000,
        successThreshold: 1,
        failureRateThreshold: 0.5,
        minRequestVolume: 10,
      },
    })
  })
})

describe("model mapping contracts", () => {
  it("supports retry policies and special fallback chains", () => {
    const mapping: ModelMapping = {
      id: "m1",
      alias: "coding",
      providers: [{ providerId: "openai", modelId: "gpt-4o" }],
      distribution: "priority",
      enabled: true,
      createdAt: 1,
      updatedAt: 2,
      specialFallbacks: {
        contextWindowExceeded: [{ providerId: "google", modelId: "gemini-2.5-pro" }],
      },
      retryPolicy: { "rate-limit": { maxRetries: 2 } },
    }

    expect(mapping.specialFallbacks?.contextWindowExceeded?.[0].providerId).toBe("google")
    expect(mapping.retryPolicy?.["rate-limit"]?.maxRetries).toBe(2)
  })
})
