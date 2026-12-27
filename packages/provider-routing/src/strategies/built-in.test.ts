import {
  BUILT_IN_ROUTING_SELECTORS,
  adaptiveSelector,
  balancedSelector,
  costSelector,
  leastBusySelector,
  qualitySelector,
  reliabilitySelector,
  speedSelector,
} from "./built-in"
import type { ProviderHealthMetrics } from "@cognia/provider-types/health-metrics"
import type { ModelMappingEntry } from "@cognia/provider-types/model-mapping"
import type { RoutingTelemetrySnapshot } from "@cognia/provider-types/routing-strategy"

const entries: ModelMappingEntry[] = [
  { providerId: "openai", modelId: "gpt-4o" },
  { providerId: "groq", modelId: "llama" },
  { providerId: "anthropic", modelId: "sonnet" },
]

function metrics(partial: Partial<ProviderHealthMetrics>): ProviderHealthMetrics {
  return partial as ProviderHealthMetrics
}

function telemetry(
  parts: {
    pricing?: Record<string, number>
    health?: Record<string, ProviderHealthMetrics>
    deploymentHealth?: Record<string, ProviderHealthMetrics>
    deploymentInFlight?: Record<string, number>
    inFlight?: Record<string, number>
    now?: number
  } = {}
): RoutingTelemetrySnapshot {
  return {
    getHealthMetrics: (providerId) => parts.health?.[providerId],
    getPricing: (providerId, modelId) => parts.pricing?.[`${providerId}:${modelId}`],
    getInFlight: (providerId) => parts.inFlight?.[providerId] ?? 0,
    getDeploymentHealth: (deploymentId) => parts.deploymentHealth?.[deploymentId],
    getDeploymentInFlight: (deploymentId) => parts.deploymentInFlight?.[deploymentId] ?? 0,
    now: () => parts.now ?? 1_000_000,
  }
}

describe("built-in routing selectors", () => {
  it("registers the canonical selector set", () => {
    expect(BUILT_IN_ROUTING_SELECTORS.map((selector) => selector.id)).toEqual([
      "reliability",
      "quality",
      "cost",
      "speed",
      "balanced",
      "adaptive",
      "least-busy",
    ])
  })

  it("selects by quality, cost, speed, and least-busy signals", () => {
    expect(qualitySelector.select(entries, telemetry())).toBe(entries[0])
    expect(
      costSelector.select(
        entries,
        telemetry({ pricing: { "openai:gpt-4o": 10, "groq:llama": 0.2 } })
      )
    ).toBe(entries[1])
    expect(
      speedSelector.select(
        entries,
        telemetry({
          health: {
            openai: metrics({ latencyP50: 1000 }),
            anthropic: metrics({ latencyP50: 300 }),
          },
        })
      )
    ).toBe(entries[2])
    expect(leastBusySelector.select(entries, telemetry({ inFlight: { openai: 5, groq: 1 } }))).toBe(
      entries[2]
    )
  })

  it("keeps configured order for cold deployments and ranks warm deployments by success then p95", () => {
    expect(reliabilitySelector.select(entries, telemetry())).toBe(entries[0])
    expect(
      reliabilitySelector.select(
        entries,
        telemetry({
          deploymentHealth: {
            "openai::gpt-4o": metrics({
              totalRequests: 20,
              successRate: 0.98,
              latencyP95: 900,
            }),
            "groq::llama": metrics({
              totalRequests: 20,
              successRate: 0.99,
              latencyP95: 400,
            }),
            "anthropic::sonnet": metrics({
              totalRequests: 20,
              successRate: 0.99,
              latencyP95: 700,
            }),
          },
        })
      )
    ).toBe(entries[1])
  })

  it("scores balanced with success, latency and price", () => {
    expect(
      balancedSelector.select(
        entries,
        telemetry({
          health: {
            openai: metrics({ successRate: 0.3, latencyP50: 5000 }),
            groq: metrics({ successRate: 0.99, latencyP50: 100 }),
          },
          pricing: { "openai:gpt-4o": 30, "groq:llama": 0.1 },
        })
      )
    ).toBe(entries[1])
  })

  it("lets a recent error cost adaptive a slightly better deployment until it fades", () => {
    const pick = (lastErrorAt: number) =>
      adaptiveSelector.select(
        entries,
        telemetry({
          now: 1_000_000,
          health: {
            openai: metrics({ successRate: 0.99, latencyP50: 100, lastErrorAt }),
            groq: metrics({ successRate: 0.95, latencyP50: 120 }),
          },
        })
      )
    expect(pick(999_000)).toBe(entries[1])
    expect(pick(1_000_000 - 300_000)).toBe(entries[0])
  })

  it("prefers a proven deployment to an untried one, and an untried one to a failing one", () => {
    const pick = (openai: ProviderHealthMetrics) =>
      reliabilitySelector.select(entries.slice(0, 2), telemetry({ health: { openai } }))
    const measured = (successRate: number, totalRequests = 50) =>
      metrics({ totalRequests, successRate, latencyP95: 900 })
    expect(pick(measured(0.99))).toBe(entries[0])
    expect(pick(measured(0.7))).toBe(entries[1])
    // Three failures in three requests say too little to pass an entry over.
    expect(pick(measured(0, 3))).toBe(entries[0])
  })

  it("weighs latency and price against the best candidate, at any scale", () => {
    const pick = (scale: number) =>
      balancedSelector.select(
        entries.slice(0, 2),
        telemetry({
          health: {
            openai: metrics({ successRate: 0.99, latencyP95: 20 * scale }),
            groq: metrics({ successRate: 0.99, latencyP95: 10 * scale }),
          },
          pricing: { "openai:gpt-4o": 2 * scale, "groq:llama": 1.9 * scale },
        })
      )
    // Both far above any fixed cap: the faster one still wins.
    expect(pick(1)).toBe(entries[1])
    expect(pick(10_000)).toBe(entries[1])
  })

  it("does not reward an entry for having no price or latency", () => {
    expect(
      balancedSelector.select(
        entries.slice(0, 2),
        telemetry({
          health: { groq: metrics({ successRate: 0.9, latencyP95: 400 }) },
          pricing: { "groq:llama": 1 },
        })
      )
    ).toBe(entries[1])
  })

  it("counts the turns of a deployment before those of its provider", () => {
    const two: ModelMappingEntry[] = [
      { providerId: "openai", modelId: "gpt-4o" },
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "groq", modelId: "llama" },
    ]
    const inFlight = { openai: 4, groq: 5 }
    expect(
      leastBusySelector.select(
        two,
        telemetry({
          inFlight,
          deploymentInFlight: { "openai::gpt-4o": 4, "groq::llama": 5 },
        })
      )
    ).toBe(two[1])
    expect(leastBusySelector.select(two, telemetry({ inFlight }))).toBe(two[0])
  })

  it("returns null for empty candidate lists", () => {
    expect(costSelector.select([], telemetry())).toBeNull()
    expect(speedSelector.select([], telemetry())).toBeNull()
    expect(balancedSelector.select([], telemetry())).toBeNull()
    expect(adaptiveSelector.select([], telemetry())).toBeNull()
    expect(leastBusySelector.select([], telemetry())).toBeNull()
    expect(reliabilitySelector.select([], telemetry())).toBeNull()
    expect(qualitySelector.select([], telemetry())).toBeNull()
  })
})
