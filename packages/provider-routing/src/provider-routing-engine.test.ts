import {
  ProviderRoutingEngine,
  RoutingNoCandidatesError,
  type PlanRouteRequest,
  type RoutingEngineDeps,
} from "./provider-routing-engine"
import {
  DEFAULT_ROUTING_CONFIG,
  type ModelMapping,
  type ModelMappingEntry,
  type RoutingConfig,
} from "@cognia/provider-types/model-mapping"
import type { ProviderHealthMetrics } from "@cognia/provider-types/health-metrics"
import type { CircuitBreakerStateValue } from "@cognia/provider-types/circuit-breaker"
import type {
  RoutingCandidateCapabilities,
  RoutingPlan,
  RoutingRequest,
} from "@cognia/provider-types/auto-router"
import { registerRoutingStrategy, unregisterRoutingStrategy } from "./strategy-registry"
import { registerDeploymentFilter, unregisterDeploymentFilter } from "./filter-registry"
import { resetProviderRoutingRuntimeAdaptersForTesting } from "./runtime-adapters"

function entry(
  providerId: string,
  modelId: string,
  extras: Partial<ModelMappingEntry> = {}
): ModelMappingEntry {
  return { providerId, modelId, ...extras }
}

function mapping(
  alias: string,
  providers: ModelMappingEntry[],
  extras: Partial<ModelMapping> = {}
): ModelMapping {
  return {
    id: `m-${alias}`,
    alias,
    providers,
    distribution: "priority",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...extras,
  }
}

function viaAlias(alias: string, request: Partial<RoutingRequest> = {}): RoutingRequest {
  return { surface: "chat", selection: { kind: "alias", alias }, ...request }
}

/** Providers after the first one, in the order they are tried. */
function fallbackProviders(plan: RoutingPlan): string[] {
  return plan.orderedCandidates.slice(1).map((candidate) => candidate.providerId)
}

interface DepsState {
  pricing?: Record<string, number>
  metrics?: Record<string, ProviderHealthMetrics>
  cb?: Record<string, CircuitBreakerStateValue>
  /** Deployment-level breaker states keyed by `providerId::modelId`. */
  deploymentCb?: Record<string, CircuitBreakerStateValue>
  unavailable?: Set<string>
  /** Providers a plan pays, and the ones whose credential was refused. */
  plans?: string[]
  refused?: string[]
  todaySpend?: Record<string, number>
  contextWindow?: Record<string, number>
  /** Windows nothing declares, answered only to a caller that takes a guess. */
  guessedWindow?: Record<string, number>
  rate?: Record<string, { rpm: number; tpm: number }>
  /** Session → pinned deployment key (affinity filter). */
  pins?: Record<string, string>
  released?: string[]
  candidates?: ModelMappingEntry[]
  capabilities?: Record<string, RoutingCandidateCapabilities | undefined>
  localProviders?: Set<string>
  deploymentMetrics?: Record<string, ProviderHealthMetrics>
}

function makeDeps(state: DepsState = {}): RoutingEngineDeps {
  return {
    getHealthMetrics: (id) => state.metrics?.[id],
    getCircuitBreakerState: (id) => state.cb?.[id] ?? "closed",
    isProviderAvailable: (id) => !state.unavailable?.has(id),
    getCredential: (id) => ({
      plan: state.plans?.includes(id) ?? false,
      refused: state.refused?.includes(id) ?? false,
    }),
    getPricing: (pid, mid) => state.pricing?.[`${pid}:${mid}`],
    ...(state.todaySpend ? { getTodaySpend: (id) => state.todaySpend?.[id] ?? 0 } : {}),
    ...(state.contextWindow
      ? {
          getContextWindow: (pid, mid, options) => {
            const guess = state.guessedWindow?.[`${pid}:${mid}`]
            if (guess !== undefined) return options?.guess ? guess : undefined
            return state.contextWindow?.[`${pid}:${mid}`] ?? 100000
          },
        }
      : {}),
    ...(state.rate ? { getRate: (id) => state.rate?.[id] ?? { rpm: 0, tpm: 0 } } : {}),
    ...(state.deploymentCb
      ? { getDeploymentCircuitBreakerState: (key) => state.deploymentCb?.[key] ?? "closed" }
      : {}),
    ...(state.pins
      ? {
          getSessionDeployment: (sessionId) => state.pins?.[sessionId],
          releaseSessionDeployment: (sessionId) => state.released?.push(sessionId),
        }
      : {}),
    ...(state.candidates ? { listCandidates: () => state.candidates ?? [] } : {}),
    ...(state.capabilities
      ? {
          getCapabilities: (providerId, modelId) =>
            state.capabilities?.[`${providerId}:${modelId}`],
        }
      : {}),
    ...(state.localProviders
      ? { isLocalProvider: (providerId) => state.localProviders?.has(providerId) ?? false }
      : {}),
    ...(state.deploymentMetrics
      ? { getDeploymentHealth: (key) => state.deploymentMetrics?.[key] }
      : {}),
  }
}

function metric(
  providerId: string,
  partial: Partial<ProviderHealthMetrics> = {}
): ProviderHealthMetrics {
  return {
    providerId,
    totalRequests: 0,
    totalSuccesses: 0,
    totalErrors: 0,
    successRate: 1,
    latencyP50: 0,
    latencyP95: 0,
    latencyAvg: 0,
    totalCost: 0,
    uptimePercent: 1,
    lastRequestAt: null,
    lastErrorAt: null,
    latencyTrend: [],
    errorRateTrend: [],
    ...partial,
  }
}

describe("ProviderRoutingEngine", () => {
  describe("alias resolution", () => {
    it("lets the request's strategy win over the configured one", async () => {
      const reg = [mapping("fast", [entry("groq", "llama"), entry("openai", "gpt-4o-mini")])]
      const engine = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "cost" },
        makeDeps({ pricing: { "groq:llama": 9, "openai:gpt-4o-mini": 1 } })
      )
      expect((await engine.planRoute(viaAlias("fast"))).selected.providerId).toBe("openai")

      const plan = await engine.planRoute(viaAlias("fast", { strategy: "quality" }))
      expect(plan.selected.providerId).toBe("groq")
      expect(plan.strategy).toBe("quality")
      expect(plan.resolvedAlias).toBe("fast")
    })

    it("refuses an alias nobody defined instead of sending its name as a model id", async () => {
      const reg = [
        mapping("fast", [entry("groq", "llama")]),
        mapping("off", [entry("groq", "llama")], { enabled: false }),
      ]
      const engine = new ProviderRoutingEngine(reg, DEFAULT_ROUTING_CONFIG, makeDeps())
      for (const alias of ["gpt-4o", "off"]) {
        const refusal = await engine.planRoute(viaAlias(alias)).catch((error: unknown) => error)
        expect(refusal).toBeInstanceOf(RoutingNoCandidatesError)
        expect(refusal).toMatchObject({ alias, rejected: [] })
        expect((refusal as Error).message).toBe(
          `No viable provider for "${alias}" — it has no candidates`
        )
      }
    })

    it("says why when the alias matched but every entry is unavailable", async () => {
      const reg = [mapping("fast", [entry("openai", "gpt-4o")])]
      const engine = new ProviderRoutingEngine(
        reg,
        DEFAULT_ROUTING_CONFIG,
        makeDeps({ unavailable: new Set(["openai"]) })
      )
      await expect(engine.planRoute(viaAlias("fast"))).rejects.toMatchObject({
        name: "RoutingNoCandidatesError",
        message: 'No viable provider for "fast" (provider-unavailable: 1)',
        rejected: [{ reasonCode: "provider-unavailable", count: 1 }],
      })
    })

    it("skips entries with an open circuit breaker", async () => {
      const reg = [mapping("fast", [entry("openai", "gpt-4o"), entry("groq", "llama")])]
      const engine = new ProviderRoutingEngine(
        reg,
        DEFAULT_ROUTING_CONFIG,
        makeDeps({ cb: { openai: "open" } })
      )
      const result = await engine.planRoute(viaAlias("fast"))
      expect(result.selected.providerId).toBe("groq")
    })
  })

  describe("strategies", () => {
    const entries: ModelMappingEntry[] = [
      entry("openai", "gpt-4o"),
      entry("anthropic", "claude"),
      entry("groq", "llama"),
    ]
    const reg = [mapping("alias", entries)]

    function engineFor(strategy: RoutingConfig["strategy"], state?: DepsState) {
      return new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy },
        makeDeps(state)
      )
    }

    it("quality picks the first entry in the chain", async () => {
      const result = await engineFor("quality").planRoute(viaAlias("alias"))
      expect(result.selected.providerId).toBe("openai")
      expect(fallbackProviders(result)).toEqual(["anthropic", "groq"])
    })

    it("cost picks the cheapest entry by getPricing", async () => {
      const result = await engineFor("cost", {
        pricing: {
          "openai:gpt-4o": 5,
          "anthropic:claude": 8,
          "groq:llama": 0.5,
        },
      }).planRoute(viaAlias("alias"))
      expect(result.selected.providerId).toBe("groq")
    })

    it("cost falls back to the first entry when no pricing is known", async () => {
      const result = await engineFor("cost").planRoute(viaAlias("alias"))
      expect(result.selected.providerId).toBe("openai")
    })

    it("speed picks the lowest latencyP50", async () => {
      const result = await engineFor("speed", {
        metrics: {
          openai: metric("openai", { latencyP50: 1200 }),
          anthropic: metric("anthropic", { latencyP50: 400 }),
          groq: metric("groq", { latencyP50: 100 }),
        },
      }).planRoute(viaAlias("alias"))
      expect(result.selected.providerId).toBe("groq")
    })

    it("speed falls back to first entry when no latency data exists", async () => {
      const result = await engineFor("speed").planRoute(viaAlias("alias"))
      expect(result.selected.providerId).toBe("openai")
    })

    it("balanced combines success rate, latency, and cost", async () => {
      // Groq has the cheapest pricing AND fastest latency AND best success rate.
      const result = await engineFor("balanced", {
        pricing: {
          "openai:gpt-4o": 30,
          "anthropic:claude": 25,
          "groq:llama": 1,
        },
        metrics: {
          openai: metric("openai", { successRate: 0.7, latencyP50: 5000 }),
          anthropic: metric("anthropic", { successRate: 0.8, latencyP50: 3000 }),
          groq: metric("groq", { successRate: 0.99, latencyP50: 200 }),
        },
      }).planRoute(viaAlias("alias"))
      expect(result.selected.providerId).toBe("groq")
    })

    it("adaptive penalizes recent errors", async () => {
      const now = Date.now()
      const result = await engineFor("adaptive", {
        metrics: {
          openai: metric("openai", {
            successRate: 0.99,
            latencyP50: 100,
            lastErrorAt: now - 1000, // very recent error
          }),
          anthropic: metric("anthropic", {
            successRate: 0.95,
            latencyP50: 200,
            lastErrorAt: null,
          }),
          groq: metric("groq", {
            successRate: 0.9,
            latencyP50: 300,
            lastErrorAt: now - 1_000_000, // long ago
          }),
        },
      }).planRoute(viaAlias("alias"))
      // openai has the best raw scores but the recent error penalty knocks it
      // out — anthropic should win because it has no error history.
      expect(result.selected.providerId).toBe("anthropic")
    })

    it("adaptive falls back to neutral scores when no metrics exist", async () => {
      const result = await engineFor("adaptive").planRoute(viaAlias("alias"))
      // Without metrics every entry scores the same, so the first one wins by tie-break.
      expect(result.selected.providerId).toBe("openai")
    })

    it("returns the only entry when there is just one candidate", async () => {
      const single = [mapping("solo", [entry("openai", "gpt-4o")])]
      const engine = new ProviderRoutingEngine(single, DEFAULT_ROUTING_CONFIG, makeDeps())
      expect((await engine.planRoute(viaAlias("solo"))).selected.providerId).toBe("openai")
    })

    it("treats unknown strategy values as quality (first entry)", async () => {
      const engine = new ProviderRoutingEngine(
        reg,
        // Cast to bypass the union — the engine must still cope with unknown values.
        { ...DEFAULT_ROUTING_CONFIG, strategy: "weird" as unknown as RoutingConfig["strategy"] },
        makeDeps()
      )
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("openai")
    })
  })

  describe("entry condition filtering (maxCostPer1M / maxLatencyMs)", () => {
    it("filters an entry whose price exceeds its maxCostPer1M condition", async () => {
      const reg = [
        mapping("alias", [
          entry("openai", "gpt-4o", { conditions: { maxCostPer1M: 5 } }),
          entry("groq", "llama"),
        ]),
      ]
      const engine = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps({ pricing: { "openai:gpt-4o": 10, "groq:llama": 1 } })
      )
      const result = await engine.planRoute(viaAlias("alias"))
      expect(result.selected.providerId).toBe("groq")
    })

    it("keeps an entry whose price is within its maxCostPer1M condition", async () => {
      const reg = [
        mapping("alias", [
          entry("openai", "gpt-4o", { conditions: { maxCostPer1M: 5 } }),
          entry("groq", "llama"),
        ]),
      ]
      const engine = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps({ pricing: { "openai:gpt-4o": 3 } })
      )
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("openai")
    })

    it("filters an entry whose recent p50 latency exceeds maxLatencyMs", async () => {
      const reg = [
        mapping("alias", [
          entry("openai", "gpt-4o", { conditions: { maxLatencyMs: 1000 } }),
          entry("groq", "llama"),
        ]),
      ]
      const engine = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps({ metrics: { openai: metric("openai", { latencyP50: 2000 }) } })
      )
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("groq")
    })

    it("keeps a latency-conditioned entry when no latency data exists (no-info passthrough)", async () => {
      const reg = [
        mapping("alias", [
          entry("openai", "gpt-4o", { conditions: { maxLatencyMs: 1000 } }),
          entry("groq", "llama"),
        ]),
      ]
      // latencyP50: 0 means "no data yet" — the condition must not fire.
      const engine = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps({ metrics: { openai: metric("openai", { latencyP50: 0 }) } })
      )
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("openai")
    })

    it("keeps a cost-conditioned entry when pricing is unknown (no-info passthrough)", async () => {
      const reg = [
        mapping("alias", [entry("openai", "gpt-4o", { conditions: { maxCostPer1M: 5 } })]),
      ]
      const engine = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps()
      )
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("openai")
    })

    it("refuses when the conditions rule out every entry", async () => {
      const reg = [
        mapping("alias", [
          entry("openai", "gpt-4o", { conditions: { maxCostPer1M: 1 } }),
          entry("anthropic", "claude", { conditions: { maxCostPer1M: 1 } }),
        ]),
      ]
      const engine = new ProviderRoutingEngine(
        reg,
        DEFAULT_ROUTING_CONFIG,
        makeDeps({ pricing: { "openai:gpt-4o": 10, "anthropic:claude": 10 } })
      )
      await expect(engine.planRoute(viaAlias("alias"))).rejects.toMatchObject({
        rejected: [{ reasonCode: "entry-condition", count: 2 }],
      })
    })
  })

  describe("context-window pre-check", () => {
    const reg = [mapping("alias", [entry("openai", "small"), entry("anthropic", "large")])]

    it("deprioritizes entries whose window cannot fit the estimated input", async () => {
      const engine = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps({ contextWindow: { "openai:small": 8000, "anthropic:large": 200000 } })
      )
      const result = await engine.planRoute(viaAlias("alias", { estimatedInputTokens: 50000 }))
      expect(result.selected.providerId).toBe("anthropic")
    })

    it("keeps the normal strategy order when everything fits", async () => {
      const engine = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps({ contextWindow: { "openai:small": 8000, "anthropic:large": 200000 } })
      )
      const result = await engine.planRoute(viaAlias("alias", { estimatedInputTokens: 1000 }))
      expect(result.selected.providerId).toBe("openai")
    })

    it("falls back to the largest-window entry when nothing fits (never dead-ends)", async () => {
      const engine = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps({ contextWindow: { "openai:small": 8000, "anthropic:large": 200000 } })
      )
      const result = await engine.planRoute(viaAlias("alias", { estimatedInputTokens: 500000 }))
      expect(result.selected.providerId).toBe("anthropic")
      expect(result.filterNotes?.windowFallback).toBe(true)
      // The smaller-window entry remains in the fallback chain.
      expect(fallbackProviders(result)).toEqual(["openai"])
    })

    it("skips the check entirely without an estimate or without the dep", async () => {
      const withDep = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps({ contextWindow: { "openai:small": 8000, "anthropic:large": 200000 } })
      )
      expect((await withDep.planRoute(viaAlias("alias"))).selected.providerId).toBe("openai")

      const withoutDep = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps()
      )
      const plan = await withoutDep.planRoute(viaAlias("alias", { estimatedInputTokens: 500000 }))
      expect(plan.selected.providerId).toBe("openai")
    })
  })

  describe("provider constraints", () => {
    const entries = [entry("openai", "gpt-4o"), entry("anthropic", "claude")]
    const reg = [mapping("alias", entries)]

    it("filters providers whose total cost has hit the daily budget", async () => {
      const config: RoutingConfig = {
        ...DEFAULT_ROUTING_CONFIG,
        strategy: "quality",
        providerConstraints: [{ providerId: "openai", dailyCostBudget: 5, enabled: true }],
      }
      const engine = new ProviderRoutingEngine(
        reg,
        config,
        makeDeps({
          metrics: { openai: metric("openai", { totalCost: 10 }) },
        })
      )
      const result = await engine.planRoute(viaAlias("alias"))
      expect(result.selected.providerId).toBe("anthropic")
    })

    it("ignores disabled constraints", async () => {
      const config: RoutingConfig = {
        ...DEFAULT_ROUTING_CONFIG,
        strategy: "quality",
        providerConstraints: [{ providerId: "openai", dailyCostBudget: 5, enabled: false }],
      }
      const engine = new ProviderRoutingEngine(
        reg,
        config,
        makeDeps({ metrics: { openai: metric("openai", { totalCost: 10 }) } })
      )
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("openai")
    })

    it("ignores constraints whose providerId does not match any candidate entry", async () => {
      const config: RoutingConfig = {
        ...DEFAULT_ROUTING_CONFIG,
        strategy: "quality",
        providerConstraints: [{ providerId: "groq", dailyCostBudget: 0.01, enabled: true }],
      }
      const engine = new ProviderRoutingEngine(
        reg,
        config,
        makeDeps({
          metrics: { openai: metric("openai", { totalCost: 100 }) },
        })
      )
      // openai has no constraint -> survives despite high totalCost.
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("openai")
    })

    it("keeps a constrained provider when no metrics are available", async () => {
      const config: RoutingConfig = {
        ...DEFAULT_ROUTING_CONFIG,
        strategy: "quality",
        providerConstraints: [{ providerId: "openai", dailyCostBudget: 5, enabled: true }],
      }
      // No metrics at all — the engine cannot prove the budget was hit, so the
      // entry must survive.
      const engine = new ProviderRoutingEngine(reg, config, makeDeps())
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("openai")
    })

    it("falls back to the unconstrained candidates when constraints empty the set", async () => {
      const config: RoutingConfig = {
        ...DEFAULT_ROUTING_CONFIG,
        strategy: "quality",
        providerConstraints: [
          { providerId: "openai", dailyCostBudget: 1, enabled: true },
          { providerId: "anthropic", dailyCostBudget: 1, enabled: true },
        ],
      }
      const engine = new ProviderRoutingEngine(
        reg,
        config,
        makeDeps({
          metrics: {
            openai: metric("openai", { totalCost: 10 }),
            anthropic: metric("anthropic", { totalCost: 10 }),
          },
        })
      )
      // Both blown the budget, so the engine must keep the original list rather than
      // returning null.
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("openai")
    })

    it("prefers the durable today-spend mirror over health metrics for budgets", async () => {
      const config: RoutingConfig = {
        ...DEFAULT_ROUTING_CONFIG,
        strategy: "quality",
        providerConstraints: [{ providerId: "openai", dailyCostBudget: 5, enabled: true }],
      }
      const engine = new ProviderRoutingEngine(
        reg,
        config,
        makeDeps({
          // Mirror says 10 USD today (over budget) even though the in-memory
          // session metrics saw nothing — e.g. right after a reload.
          todaySpend: { openai: 10 },
          metrics: { openai: metric("openai", { totalCost: 0 }) },
        })
      )
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("anthropic")
    })

    it("flags overBudgetWarning when the sole candidate is over budget", async () => {
      const solo = [mapping("solo", [entry("openai", "gpt-4o")])]
      const config: RoutingConfig = {
        ...DEFAULT_ROUTING_CONFIG,
        strategy: "quality",
        providerConstraints: [{ providerId: "openai", dailyCostBudget: 5, enabled: true }],
      }
      const engine = new ProviderRoutingEngine(
        solo,
        config,
        makeDeps({ todaySpend: { openai: 7.5 } })
      )
      const result = await engine.planRoute(viaAlias("solo"))
      // Advisory semantics: still selected, but the warning rides along.
      expect(result.selected.providerId).toBe("openai")
      expect(result.overBudgetWarning).toEqual({ providerId: "openai", spend: 7.5, budget: 5 })
    })

    it("deprioritizes a provider at its RPM ceiling", async () => {
      const config: RoutingConfig = {
        ...DEFAULT_ROUTING_CONFIG,
        strategy: "quality",
        providerConstraints: [{ providerId: "openai", maxRequestsPerMinute: 10, enabled: true }],
      }
      const engine = new ProviderRoutingEngine(
        reg,
        config,
        makeDeps({ rate: { openai: { rpm: 10, tpm: 0 } } })
      )
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("anthropic")
    })

    it("deprioritizes a provider at its TPM ceiling", async () => {
      const config: RoutingConfig = {
        ...DEFAULT_ROUTING_CONFIG,
        strategy: "quality",
        providerConstraints: [{ providerId: "openai", maxTokensPerMinute: 50_000, enabled: true }],
      }
      const engine = new ProviderRoutingEngine(
        reg,
        config,
        makeDeps({ rate: { openai: { rpm: 1, tpm: 60_000 } } })
      )
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("anthropic")
    })

    it("keeps a provider under its rate ceiling", async () => {
      const config: RoutingConfig = {
        ...DEFAULT_ROUTING_CONFIG,
        strategy: "quality",
        providerConstraints: [
          {
            providerId: "openai",
            maxRequestsPerMinute: 10,
            maxTokensPerMinute: 50_000,
            enabled: true,
          },
        ],
      }
      const engine = new ProviderRoutingEngine(
        reg,
        config,
        makeDeps({ rate: { openai: { rpm: 3, tpm: 1000 } } })
      )
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("openai")
    })

    it("still selects a rate-limited provider when it is the only candidate (advisory)", async () => {
      const solo = [mapping("solo", [entry("openai", "gpt-4o")])]
      const config: RoutingConfig = {
        ...DEFAULT_ROUTING_CONFIG,
        strategy: "quality",
        providerConstraints: [{ providerId: "openai", maxRequestsPerMinute: 5, enabled: true }],
      }
      const engine = new ProviderRoutingEngine(
        solo,
        config,
        makeDeps({ rate: { openai: { rpm: 99, tpm: 0 } } })
      )
      const result = await engine.planRoute(viaAlias("solo"))
      expect(result.selected.providerId).toBe("openai")
      // Rate limiting carries no warning (recovers within a minute).
      expect(result.overBudgetWarning).toBeUndefined()
    })

    it("skips the rate check when the getRate dep is absent", async () => {
      const config: RoutingConfig = {
        ...DEFAULT_ROUTING_CONFIG,
        strategy: "quality",
        providerConstraints: [{ providerId: "openai", maxRequestsPerMinute: 1, enabled: true }],
      }
      const engine = new ProviderRoutingEngine(reg, config, makeDeps())
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("openai")
    })

    it("does not flag a warning when an under-budget alternative was chosen", async () => {
      const config: RoutingConfig = {
        ...DEFAULT_ROUTING_CONFIG,
        strategy: "quality",
        providerConstraints: [{ providerId: "openai", dailyCostBudget: 5, enabled: true }],
      }
      const engine = new ProviderRoutingEngine(
        reg,
        config,
        makeDeps({ todaySpend: { openai: 10 } })
      )
      const result = await engine.planRoute(viaAlias("alias"))
      expect(result.selected.providerId).toBe("anthropic")
      expect(result.overBudgetWarning).toBeUndefined()
    })
  })

  describe("deployment-level circuit breaker", () => {
    it("drops only the open deployment, not the whole provider", async () => {
      const reg = [mapping("alias", [entry("openai", "gpt-4o"), entry("openai", "gpt-4o-mini")])]
      const engine = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps({ deploymentCb: { "openai::gpt-4o": "open" } })
      )
      const result = await engine.planRoute(viaAlias("alias"))
      expect(result.selected.modelId).toBe("gpt-4o-mini")
    })

    it("falls back to the provider-level breaker when no deployment dep is wired", async () => {
      const reg = [mapping("alias", [entry("openai", "gpt-4o"), entry("groq", "llama")])]
      const engine = new ProviderRoutingEngine(
        reg,
        DEFAULT_ROUTING_CONFIG,
        makeDeps({ cb: { openai: "open" } })
      )
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("groq")
    })
  })

  describe("session affinity", () => {
    const reg = [
      mapping("alias", [
        entry("openai", "gpt-4o"),
        entry("groq", "llama"),
        entry("anthropic", "claude"),
      ]),
    ]

    it("a healthy pin wins selection and bypasses the strategy", async () => {
      const engine = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "cost" },
        makeDeps({
          pins: { s1: "groq::llama" },
          // cost strategy would pick anthropic, but the pin wins.
          pricing: { "openai:gpt-4o": 10, "groq:llama": 5, "anthropic:claude": 1 },
        })
      )
      const result = await engine.planRoute(viaAlias("alias", { sessionId: "s1" }))
      expect(result.selected.providerId).toBe("groq")
      expect(result.reasonCodes).toContain("affinity-pin")
      expect(result.filterNotes?.affinityPinned).toBe("groq::llama")
      // Every other candidate stays in the fallback chain (soft pin).
      expect(fallbackProviders(result)).toEqual(["openai", "anthropic"])
    })

    it("gives way to the cheapest when every candidate costs more than the cap", async () => {
      const engine = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps({
          pins: { s1: "openai::gpt-4o" },
          pricing: { "openai:gpt-4o": 10, "groq:llama": 5, "anthropic:claude": 1 },
        })
      )
      const result = await engine.planRoute(
        viaAlias("alias", { sessionId: "s1", maxCostPerRequestUsd: 0.000001 })
      )
      expect(result.selected.providerId).toBe("anthropic")
      expect(result.reasonCodes).not.toContain("affinity-pin")
    })

    it("releases an unhealthy pin and falls back to the strategy", async () => {
      const released: string[] = []
      const engine = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps({
          pins: { s1: "groq::llama" },
          deploymentCb: { "groq::llama": "open" },
          released,
        })
      )
      const result = await engine.planRoute(viaAlias("alias", { sessionId: "s1" }))
      // The pinned deployment is down: it is not used, and the pin goes with it.
      expect(result.selected.providerId).toBe("openai")
      expect(released).toEqual(["s1"])
      expect(result.filterNotes?.affinityPinned).toBeUndefined()
    })

    it("ignores pins targeting a deployment outside the alias pool", async () => {
      const engine = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps({ pins: { s1: "elsewhere::other-model" } })
      )
      const result = await engine.planRoute(viaAlias("alias", { sessionId: "s1" }))
      expect(result.selected.providerId).toBe("openai") // quality = first entry
    })

    it("is inert without a sessionId", async () => {
      const engine = new ProviderRoutingEngine(
        reg,
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps({ pins: { s1: "groq::llama" } })
      )
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("openai")
    })
  })

  describe("configurable filter chain", () => {
    it("an explicit filterChain replaces the default one", async () => {
      const reg = [mapping("alias", [entry("openai", "gpt-4o"), entry("groq", "llama")])]
      const engine = new ProviderRoutingEngine(
        reg,
        {
          ...DEFAULT_ROUTING_CONFIG,
          strategy: "quality",
          providerConstraints: [{ providerId: "openai", maxRequestsPerMinute: 1, enabled: true }],
          // The rate check is not in it, so the ceiling is not consulted.
          filterChain: ["budget"],
        },
        makeDeps({ rate: { openai: { rpm: 9, tpm: 0 } } })
      )
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("openai")
    })

    it("unknown filter ids in the chain are skipped", async () => {
      const reg = [mapping("alias", [entry("openai", "gpt-4o"), entry("groq", "llama")])]
      const engine = new ProviderRoutingEngine(
        reg,
        {
          ...DEFAULT_ROUTING_CONFIG,
          strategy: "quality",
          providerConstraints: [{ providerId: "openai", maxRequestsPerMinute: 1, enabled: true }],
          filterChain: ["ghost", "rate-limit"],
        },
        makeDeps({ rate: { openai: { rpm: 9, tpm: 0 } } })
      )
      expect((await engine.planRoute(viaAlias("alias"))).selected.providerId).toBe("groq")
    })

    it("reports which filters pruned candidates via filterNotes", async () => {
      const reg = [mapping("alias", [entry("openai", "gpt-4o"), entry("groq", "llama")])]
      const engine = new ProviderRoutingEngine(
        reg,
        {
          ...DEFAULT_ROUTING_CONFIG,
          providerConstraints: [{ providerId: "openai", maxRequestsPerMinute: 1, enabled: true }],
        },
        makeDeps({ rate: { openai: { rpm: 9, tpm: 0 } } })
      )
      const result = await engine.planRoute(viaAlias("alias"))
      expect(result.filterNotes?.prunedBy).toEqual(["rate-limit"])
    })

    it("keeps an open deployment out whatever the chain lists", async () => {
      // The breaker has its own switch; the chain only orders pre-call checks.
      const engine = new ProviderRoutingEngine(
        [mapping("alias", [entry("openai", "gpt-4o"), entry("groq", "llama")])],
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality", filterChain: [] },
        makeDeps({ cb: { openai: "open" } })
      )
      const result = await engine.planRoute(viaAlias("alias"))
      expect(result.orderedCandidates.map((candidate) => candidate.providerId)).toEqual(["groq"])
      expect(result.rejected).toEqual([{ reasonCode: "circuit-open", count: 1 }])
    })
  })

  describe("unified routing plan", () => {
    it("keeps a concrete model as a single-candidate manual override", async () => {
      const engine = new ProviderRoutingEngine(
        [mapping("gpt-test", [entry("groq", "other")])],
        DEFAULT_ROUTING_CONFIG,
        makeDeps()
      )

      const plan = await engine.planRoute({
        surface: "chat",
        selection: { kind: "manual", providerId: "openai", modelId: "gpt-test" },
      })

      expect(plan.requested.kind).toBe("manual")
      expect(plan.selected).toMatchObject({
        providerId: "openai",
        modelId: "gpt-test",
        reasonCodes: ["manual-override"],
      })
      expect(plan.orderedCandidates).toHaveLength(1)
    })

    it("uses configured Auto thresholds and degrades to an enabled tier", async () => {
      const engine = new ProviderRoutingEngine(
        [
          mapping("fast", [entry("openai", "small")]),
          mapping("powerful", [entry("anthropic", "large")]),
        ],
        { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
        makeDeps()
      )

      const hard = await engine.planRoute({
        surface: "chat",
        selection: { kind: "auto" },
        promptText:
          "```ts\nsolve()\n``` Analyze and prove this algorithm step by step, then optimize it.",
        candidateAliases: ["fast", "balanced", "powerful"],
        thresholds: { balanced: 0.1, powerful: 0.2 },
      })
      const moderateWithMissingMiddle = await engine.planRoute({
        surface: "chat",
        selection: { kind: "auto" },
        promptText: "`code` analyze",
        candidateAliases: ["fast", "balanced", "powerful"],
        thresholds: { balanced: 0.1, powerful: 0.9 },
      })

      expect(hard.selected).toMatchObject({ providerId: "anthropic", modelId: "large" })
      expect(moderateWithMissingMiddle.selected).toMatchObject({
        providerId: "openai",
        modelId: "small",
      })
    })

    it("fails a manual override that violates a declared hard capability", async () => {
      const engine = new ProviderRoutingEngine(
        [],
        DEFAULT_ROUTING_CONFIG,
        makeDeps({ capabilities: { "openai:text": { vision: false } } })
      )

      await expect(
        engine.planRoute({
          surface: "chat",
          selection: { kind: "manual", providerId: "openai", modelId: "text" },
          requirements: { vision: true },
        })
      ).rejects.toBeInstanceOf(RoutingNoCandidatesError)
    })

    it("returns one ordered alias chain with the primary at index zero", async () => {
      const engine = new ProviderRoutingEngine(
        [
          mapping("fast", [
            entry("openai", "expensive"),
            entry("groq", "cheap"),
            entry("anthropic", "backup"),
          ]),
        ],
        { ...DEFAULT_ROUTING_CONFIG, strategy: "cost" },
        makeDeps({
          pricing: {
            "openai:expensive": 20,
            "groq:cheap": 1,
            "anthropic:backup": 5,
          },
        })
      )

      const plan = await engine.planRoute({
        surface: "workflow",
        selection: { kind: "alias", alias: "fast" },
      })

      expect(plan.selected.providerId).toBe("groq")
      expect(plan.orderedCandidates.map((candidate) => candidate.providerId)).toEqual([
        "groq",
        "openai",
        "anthropic",
      ])
      expect(plan.orderedCandidates[0]).toBe(plan.selected)
      expect(plan.replayPolicy).toBe("pre-commit-only")
    })

    it.each(["chat", "gateway", "workflow", "agent"] as const)(
      "keeps equivalent request ordering identical on the %s surface",
      async (surface) => {
        const engine = new ProviderRoutingEngine(
          [
            mapping("fast", [
              entry("openai", "primary"),
              entry("groq", "cheap"),
              entry("anthropic", "backup"),
            ]),
          ],
          { ...DEFAULT_ROUTING_CONFIG, strategy: "cost" },
          makeDeps({
            pricing: {
              "openai:primary": 10,
              "groq:cheap": 1,
              "anthropic:backup": 5,
            },
          })
        )

        const plan = await engine.planRoute({
          surface,
          selection: { kind: "alias", alias: "fast" },
        })
        expect(
          plan.orderedCandidates.map(({ providerId, modelId }) => `${providerId}:${modelId}`)
        ).toEqual(["groq:cheap", "openai:primary", "anthropic:backup"])
      }
    )

    it("fails closed when a required capability is unknown and enforces local-only", async () => {
      const candidates = [
        entry("openai", "unknown"),
        entry("ollama", "vision"),
        entry("ollama", "text"),
      ]
      const engine = new ProviderRoutingEngine(
        [mapping("vision", candidates)],
        DEFAULT_ROUTING_CONFIG,
        makeDeps({
          capabilities: {
            "openai:unknown": undefined,
            "ollama:vision": { vision: true, streaming: true, contextTokens: 32_000 },
            "ollama:text": { vision: false, streaming: true, contextTokens: 32_000 },
          },
          localProviders: new Set(["ollama"]),
        })
      )

      const plan = await engine.planRoute({
        surface: "chat",
        selection: { kind: "alias", alias: "vision" },
        requirements: { vision: true, streaming: true },
        dataPolicy: { locality: "local-only" },
      })

      expect(plan.orderedCandidates).toHaveLength(1)
      expect(plan.selected).toMatchObject({ providerId: "ollama", modelId: "vision" })
      expect(plan.rejected).toEqual(
        expect.arrayContaining([
          { reasonCode: "capability-required", count: 1 },
          { reasonCode: "data-policy", count: 1 },
        ])
      )
    })

    it("awaits asynchronous plugin strategies and falls back after the plugin budget", async () => {
      registerRoutingStrategy({
        id: "test:async",
        select: (entries) => entries[0] ?? null,
        selectAsync: async (entries) => entries[1] ?? null,
      })
      registerRoutingStrategy({
        id: "test:timeout",
        select: (entries) => entries[0] ?? null,
        selectAsync: () => new Promise(() => undefined),
      })
      const engine = new ProviderRoutingEngine(
        [mapping("alias", [entry("openai", "first"), entry("groq", "second")])],
        { ...DEFAULT_ROUTING_CONFIG, pluginTimeoutMs: 5 },
        makeDeps()
      )

      try {
        const asyncPlan = await engine.planRoute({
          surface: "gateway",
          selection: { kind: "alias", alias: "alias" },
          strategy: "test:async",
        })
        expect(asyncPlan.selected.providerId).toBe("groq")

        const timedOutPlan = await engine.planRoute({
          surface: "gateway",
          selection: { kind: "alias", alias: "alias" },
          strategy: "test:timeout",
        })
        expect(timedOutPlan.selected.providerId).toBe("openai")
        expect(timedOutPlan.reasonCodes).toContain("plugin-timeout")
      } finally {
        unregisterRoutingStrategy("test:async")
        unregisterRoutingStrategy("test:timeout")
      }
    })

    it("awaits asynchronous plugin filters and reports timeout without dropping safe candidates", async () => {
      registerDeploymentFilter({
        id: "test:async-filter",
        filter: (candidates) => ({ candidates: [...candidates] }),
        filterAsync: async (candidates) => ({ candidates: candidates.slice(1) }),
      })
      registerDeploymentFilter({
        id: "test:timeout-filter",
        filter: (candidates) => ({ candidates: [...candidates] }),
        filterAsync: () => new Promise(() => undefined),
      })
      const engine = new ProviderRoutingEngine(
        [mapping("alias", [entry("openai", "first"), entry("groq", "second")])],
        {
          ...DEFAULT_ROUTING_CONFIG,
          filterChain: ["test:async-filter", "test:timeout-filter"],
          pluginTimeoutMs: 5,
        },
        makeDeps()
      )

      try {
        const plan = await engine.planRoute({
          surface: "gateway",
          selection: { kind: "alias", alias: "alias" },
        })
        expect(plan.selected).toMatchObject({ providerId: "groq", modelId: "second" })
        expect(plan.filterNotes?.prunedBy).toEqual(["test:async-filter"])
        expect(plan.filterNotes?.filterErrors).toContainEqual({
          filterId: "test:timeout-filter",
          kind: "timeout",
        })
        expect(plan.reasonCodes).toContain("plugin-timeout")
      } finally {
        unregisterDeploymentFilter("test:async-filter")
        unregisterDeploymentFilter("test:timeout-filter")
      }
    })
  })
})

describe("difficulty judge", () => {
  const ladder = [
    mapping("fast", [entry("p-fast", "m-fast")]),
    mapping("balanced", [entry("p-balanced", "m-balanced")]),
    mapping("powerful", [entry("p-powerful", "m-powerful")]),
  ]

  function engineWithJudge(
    judgeDifficulty: RoutingEngineDeps["judgeDifficulty"]
  ): ProviderRoutingEngine {
    return new ProviderRoutingEngine(ladder, DEFAULT_ROUTING_CONFIG, {
      ...makeDeps(),
      ...(judgeDifficulty ? { judgeDifficulty } : {}),
    })
  }

  /** A prompt whose deterministic score lands just under the `balanced` cut. */
  const ambiguous = { promptText: "analyze this", thresholds: { balanced: 0.15, powerful: 0.67 } }
  /** Nothing at all: score 0, far from every cut point. */
  const unambiguous = { promptText: "", thresholds: { balanced: 0.34, powerful: 0.67 } }

  it("does not consult the judge for an unambiguous prompt", async () => {
    // This is the whole cost control: the median request pays 0 ms for the
    // layer existing.
    const judge = jest.fn(async () => ({ tier: "powerful" as const }))
    const plan = await engineWithJudge(judge).planRoute({
      surface: "chat",
      selection: { kind: "auto" },
      judge: { enabled: true, uncertaintyBand: 0.08 },
      ...unambiguous,
    })
    expect(judge).not.toHaveBeenCalled()
    expect(plan.difficulty?.judgeUsed).toBe(false)
    expect(plan.difficulty?.tier).toBe("fast")
  })

  it("consults it inside the band and follows a verdict that moves the tier", async () => {
    const judge = jest.fn(async () => ({ tier: "powerful" as const, confidence: 0.8 }))
    const plan = await engineWithJudge(judge).planRoute({
      surface: "chat",
      selection: { kind: "auto" },
      judge: { enabled: true, uncertaintyBand: 0.5 },
      ...ambiguous,
    })
    expect(judge).toHaveBeenCalledTimes(1)
    expect(plan.difficulty).toMatchObject({
      judgeUsed: true,
      judgeTier: "powerful",
      judgeConfidence: 0.8,
      tier: "powerful",
    })
    // The alias ladder is chosen from the SCORE, so a verdict that does not
    // move the score would be recorded and then ignored.
    expect(plan.selected.providerId).toBe("p-powerful")
    expect(plan.reasonCodes).toContain("judge-overrode")
  })

  it("records agreement without changing anything", async () => {
    const baseline = await engineWithJudge(undefined).planRoute({
      surface: "chat",
      selection: { kind: "auto" },
      ...ambiguous,
    })
    const agreedTier = baseline.difficulty!.deterministicTier
    const judge = jest.fn(async () => ({ tier: agreedTier }))
    const plan = await engineWithJudge(judge).planRoute({
      surface: "chat",
      selection: { kind: "auto" },
      judge: { enabled: true, uncertaintyBand: 0.5 },
      ...ambiguous,
    })
    expect(plan.reasonCodes).toContain("judge-agreed")
    expect(plan.difficulty?.tier).toBe(plan.difficulty?.deterministicTier)
    expect(plan.selected.providerId).toBe(baseline.selected.providerId)
  })

  it("keeps the deterministic tier when the judge returns nothing", async () => {
    const plan = await engineWithJudge(async () => null).planRoute({
      surface: "chat",
      selection: { kind: "auto" },
      judge: { enabled: true, uncertaintyBand: 0.5 },
      ...ambiguous,
    })
    expect(plan.reasonCodes).toContain("judge-unavailable")
    expect(plan.difficulty?.tier).toBe(plan.difficulty?.deterministicTier)
    expect(plan.difficulty?.judgeTier).toBeUndefined()
  })

  it("survives a judge that throws", async () => {
    // The layer can only ever improve a decision the router was unsure of; it
    // must never be able to break one.
    const plan = await engineWithJudge(async () => {
      throw new Error("judge exploded")
    }).planRoute({
      surface: "chat",
      selection: { kind: "auto" },
      judge: { enabled: true, uncertaintyBand: 0.5 },
      ...ambiguous,
    })
    expect(plan.difficulty?.tier).toBe(plan.difficulty?.deterministicTier)
    expect(plan.reasonCodes).toContain("judge-unavailable")
  })

  it("stays off unless it is switched on, even when a judge is installed", async () => {
    const judge = jest.fn(async () => ({ tier: "powerful" as const }))
    const plan = await engineWithJudge(judge).planRoute({
      surface: "chat",
      selection: { kind: "auto" },
      judge: { enabled: false },
      ...ambiguous,
    })
    expect(judge).not.toHaveBeenCalled()
    expect(plan.difficulty?.judgeUsed).toBe(false)
  })

  it("reports signals as bounded numbers and never the prompt itself", async () => {
    // The calibration pipeline reads decisions, never content. A trace that
    // carried prompt text would break that rule at the source.
    const plan = await engineWithJudge(undefined).planRoute({
      surface: "chat",
      selection: { kind: "auto" },
      promptText: "analyze this and prove the theorem step by step",
      taskHints: { messageCount: 12, toolCount: 3 },
    })
    const signals = plan.difficulty!.signals
    for (const value of Object.values(signals)) {
      expect(typeof value).toBe("number")
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThanOrEqual(1)
    }
    expect(JSON.stringify(plan.difficulty)).not.toContain("theorem")
  })

  it("carries no difficulty block when the caller pinned a model", async () => {
    const plan = await engineWithJudge(undefined).planRoute({
      surface: "chat",
      selection: { kind: "manual", providerId: "p-fast", modelId: "m-fast" },
      promptText: "anything",
    })
    expect(plan.difficulty).toBeUndefined()
    expect(plan.reasonCodes).toContain("manual-override")
  })
})

describe("auto policy (ADR-0043 Phase 12)", () => {
  afterEach(() => {
    resetProviderRoutingRuntimeAdaptersForTesting()
  })

  it("routes through a configured, enabled category alias instead of the tier ladder", async () => {
    const engine = new ProviderRoutingEngine(
      [
        mapping("fast", [entry("p-fast", "m-fast")]),
        mapping("code-tier", [entry("p-code", "m-code")]),
      ],
      { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
      makeDeps()
    )
    const plan = await engine.planRoute({
      surface: "chat",
      selection: { kind: "auto" },
      // "```" classifies this as coding regardless of the score.
      promptText: "```ts\nsolve()\n```",
      candidateAliases: ["fast"],
      categoryAliases: { coding: "code-tier" },
    })
    expect(plan.selected).toMatchObject({ providerId: "p-code", modelId: "m-code" })
    expect(plan.reasonCodes).toContain("auto-category-fit")
    expect(plan.reasonCodes).not.toContain("auto-task-fit")
    // The difficulty outcome is still recorded — the alias replaced the
    // LADDER, not the classification.
    expect(plan.difficulty).toBeDefined()
    expect(plan.classification?.category).toBe("coding")
  })

  it("falls back to the tier ladder when the configured category alias is disabled", async () => {
    const engine = new ProviderRoutingEngine(
      [
        mapping("fast", [entry("p-fast", "m-fast")]),
        mapping("code-tier", [entry("p-code", "m-code")], { enabled: false }),
      ],
      { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
      makeDeps()
    )
    const plan = await engine.planRoute({
      surface: "chat",
      selection: { kind: "auto" },
      promptText: "```ts\nsolve()\n```",
      candidateAliases: ["fast"],
      categoryAliases: { coding: "code-tier" },
    })
    expect(plan.selected).toMatchObject({ providerId: "p-fast", modelId: "m-fast" })
    expect(plan.reasonCodes).toContain("auto-task-fit")
    expect(plan.reasonCodes).not.toContain("auto-category-fit")
  })

  it("falls back to the tier ladder when every category-alias entry fails a hard constraint", async () => {
    // Precedence: capability/data-policy constraints > category alias > tier
    // ladder. The request needs vision; code-tier's only model lacks it, so
    // the alias is skipped rather than throwing RoutingNoCandidatesError.
    const engine = new ProviderRoutingEngine(
      [
        mapping("fast", [entry("p-fast", "m-fast")]),
        mapping("code-tier", [entry("p-code", "m-code")]),
      ],
      { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
      makeDeps({
        capabilities: {
          "p-fast:m-fast": { vision: true },
          "p-code:m-code": { vision: false },
        },
      })
    )
    const plan = await engine.planRoute({
      surface: "chat",
      selection: { kind: "auto" },
      promptText: "```ts\nsolve()\n```",
      requirements: { vision: true },
      candidateAliases: ["fast"],
      categoryAliases: { coding: "code-tier" },
    })
    expect(plan.selected).toMatchObject({ providerId: "p-fast", modelId: "m-fast" })
    expect(plan.reasonCodes).toContain("auto-task-fit")
    expect(plan.reasonCodes).not.toContain("auto-category-fit")
  })

  it("falls back to the tier ladder when every category-alias provider is excluded", async () => {
    const engine = new ProviderRoutingEngine(
      [
        mapping("fast", [entry("p-fast", "m-fast")]),
        mapping("code-tier", [entry("p-code", "m-code")]),
      ],
      { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
      makeDeps()
    )
    const plan = await engine.planRoute({
      surface: "chat",
      selection: { kind: "auto" },
      promptText: "```ts\nsolve()\n```",
      candidateAliases: ["fast"],
      categoryAliases: { coding: "code-tier" },
      providerPreference: { excluded: ["p-code"] },
    })
    expect(plan.selected).toMatchObject({ providerId: "p-fast", modelId: "m-fast" })
    expect(plan.reasonCodes).toContain("auto-task-fit")
    expect(plan.reasonCodes).not.toContain("auto-category-fit")
  })

  it("rejects excluded providers under the data-policy reason", async () => {
    const engine = new ProviderRoutingEngine(
      [mapping("fast", [entry("openai", "gpt-4o"), entry("groq", "llama")])],
      { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
      makeDeps()
    )
    const plan = await engine.planRoute({
      surface: "chat",
      selection: { kind: "alias", alias: "fast" },
      providerPreference: { excluded: ["openai"] },
    })
    expect(plan.selected.providerId).toBe("groq")
    expect(plan.rejected).toEqual(expect.arrayContaining([{ reasonCode: "data-policy", count: 1 }]))
  })

  it("stable-sorts preferred providers first and marks the selection", async () => {
    const engine = new ProviderRoutingEngine(
      [
        mapping("fast", [
          entry("openai", "gpt-4o"),
          entry("groq", "llama"),
          entry("anthropic", "claude"),
        ]),
      ],
      { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
      makeDeps()
    )
    const plan = await engine.planRoute({
      surface: "chat",
      selection: { kind: "alias", alias: "fast" },
      providerPreference: { preferred: ["groq", "anthropic"] },
    })
    // quality = first entry of the preference-sorted chain.
    expect(plan.selected.providerId).toBe("groq")
    expect(plan.orderedCandidates.map((candidate) => candidate.providerId)).toEqual([
      "groq",
      "anthropic",
      "openai",
    ])
    expect(plan.reasonCodes).toContain("provider-preference")
  })

  it("drops candidates whose known estimate exceeds the per-request cap", async () => {
    const engine = new ProviderRoutingEngine(
      [mapping("fast", [entry("openai", "gpt-4o"), entry("groq", "llama")])],
      { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
      makeDeps({ pricing: { "openai:gpt-4o": 20, "groq:llama": 1 } })
    )
    const plan = await engine.planRoute({
      surface: "chat",
      selection: { kind: "alias", alias: "fast" },
      estimatedInputTokens: 1000,
      // (1000 in + 1024 out) * $20/1M ≈ $0.0405 for openai, ≈ $0.002 for groq.
      maxCostPerRequestUsd: 0.01,
    })
    expect(plan.selected.providerId).toBe("groq")
    expect(plan.costCap).toMatchObject({ capUsd: 0.01, exceeded: false })
    expect(plan.costCap?.estimatedUsd).toBeCloseTo(0.002024, 5)
    expect(plan.reasonCodes).not.toContain("cost-cap-exceeded")
  })

  it("keeps the original list cheapest-first and flags the plan when the cap cannot be satisfied", async () => {
    const engine = new ProviderRoutingEngine(
      [mapping("fast", [entry("openai", "gpt-4o"), entry("groq", "llama")])],
      { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
      makeDeps({ pricing: { "openai:gpt-4o": 20, "groq:llama": 1 } })
    )
    const plan = await engine.planRoute({
      surface: "chat",
      selection: { kind: "alias", alias: "fast" },
      estimatedInputTokens: 1000,
      // Both estimates exceed the cap — the send proceeds over-cap rather
      // than dead-ending.
      maxCostPerRequestUsd: 0.001,
    })
    expect(plan.selected.providerId).toBe("groq")
    expect(plan.costCap).toMatchObject({ capUsd: 0.001, exceeded: true })
    expect(plan.reasonCodes).toContain("cost-cap-exceeded")
  })

  it("keeps candidates whose pricing is unknown (a cap never rejects on missing info)", async () => {
    const engine = new ProviderRoutingEngine(
      [mapping("fast", [entry("openai", "mystery"), entry("groq", "llama")])],
      { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
      makeDeps({ pricing: { "groq:llama": 50 } })
    )
    const plan = await engine.planRoute({
      surface: "chat",
      selection: { kind: "alias", alias: "fast" },
      estimatedInputTokens: 1000,
      maxCostPerRequestUsd: 0.001,
    })
    // groq's known estimate is over cap; openai's is unknown so it survives.
    expect(plan.selected.providerId).toBe("openai")
    expect(plan.costCap).toMatchObject({ capUsd: 0.001, exceeded: false })
    expect(plan.costCap && "estimatedUsd" in plan.costCap).toBe(false)
  })

  it("prefers a provider and reports the cap an alias stays under", async () => {
    const engine = new ProviderRoutingEngine(
      [mapping("fast", [entry("openai", "gpt-4o"), entry("groq", "llama")])],
      { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
      makeDeps()
    )
    const plan = await engine.planRoute({
      surface: "chat",
      selection: { kind: "alias", alias: "fast" },
      providerPreference: { preferred: ["groq"] },
      maxCostPerRequestUsd: 0.01,
    })
    expect(plan.selected.providerId).toBe("groq")
    expect(plan.reasonCodes).toContain("provider-preference")
    expect(plan.costCap).toMatchObject({ capUsd: 0.01, exceeded: false })
  })

  it("ignores the policy entirely for a manual selection", async () => {
    const engine = new ProviderRoutingEngine(
      [],
      DEFAULT_ROUTING_CONFIG,
      makeDeps({ pricing: { "openai:gpt-4o": 100 } })
    )
    const plan = await engine.planRoute({
      surface: "chat",
      selection: { kind: "manual", providerId: "openai", modelId: "gpt-4o" },
      providerPreference: { preferred: ["groq"], excluded: ["openai"] },
      maxCostPerRequestUsd: 0.01,
    })
    expect(plan.selected.providerId).toBe("openai")
    expect(plan.costCap).toBeUndefined()
    expect(plan.reasonCodes).toEqual(["manual-override"])
  })

  it("filters specialFallbacks through dataPolicy and excludedProviders", async () => {
    const engine = new ProviderRoutingEngine(
      [
        {
          ...mapping("local-fast", [entry("ollama", "llama3")]),
          specialFallbacks: {
            contextWindowExceeded: [
              entry("anthropic", "claude-sonnet-4-6"),
              entry("ollama", "llama3-long"),
            ],
            contentPolicy: [entry("openai", "gpt-5")],
          },
        },
      ],
      DEFAULT_ROUTING_CONFIG,
      makeDeps({ localProviders: new Set(["ollama"]) })
    )
    const plan = await engine.planRoute({
      surface: "chat",
      selection: { kind: "alias", alias: "local-fast" },
      dataPolicy: { locality: "local-only" },
    })
    expect(plan.specialFallbacks?.contextWindowExceeded).toEqual([entry("ollama", "llama3-long")])
    expect(plan.specialFallbacks?.contentPolicy).toBeUndefined()
  })
})

describe("where Auto looks", () => {
  /** Every request scores inside the middle band, whatever its text. */
  const MIDDLE = { balanced: 0, powerful: 2 }

  function auto(request: Partial<RoutingRequest> = {}): RoutingRequest {
    return {
      surface: "chat",
      selection: { kind: "auto" },
      promptText: "```ts\nsolve()\n```",
      thresholds: MIDDLE,
      ...request,
    }
  }

  function engineOver(
    mappings: ModelMapping[],
    state: DepsState = {},
    deps: Partial<RoutingEngineDeps> = {},
    config: Partial<RoutingConfig> = {}
  ) {
    return new ProviderRoutingEngine(
      mappings,
      { ...DEFAULT_ROUTING_CONFIG, strategy: "quality", ...config },
      { ...makeDeps(state), ...deps }
    )
  }

  const refusalOf = async (plan: Promise<RoutingPlan>) => {
    const refusal = await plan.catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(RoutingNoCandidatesError)
    return refusal as RoutingNoCandidatesError
  }

  describe("a host that refuses models", () => {
    const refuses: PlanRouteRequest["refuses"] = ({ modelId }) =>
      modelId.startsWith("dear") ? "budget-exceeded" : undefined

    it("looks past them in every rung, and does not count them against the catalog's limit", async () => {
      const dear = Array.from({ length: 40 }, (_, i) => entry("p-catalog", `dear-${i}`))
      const engine = engineOver([mapping("balanced", [entry("p-tier", "dear")])], {
        candidates: [...dear, entry("p-catalog", "cheap")],
      })
      const plan = await engine.planRoute({ ...auto(), refuses })
      expect(plan.orderedCandidates.map(({ modelId }) => modelId)).toEqual(["cheap"])
      expect(plan.rejected).toEqual([{ reasonCode: "budget-exceeded", count: 41 }])
    })

    it("does not refuse the pair a person picked", async () => {
      const selection = { kind: "manual", providerId: "p", modelId: "dear" } as const
      const plan = await engineOver([]).planRoute({ ...auto(), selection, refuses })
      expect(plan.selected).toMatchObject({ providerId: "p", modelId: "dear" })
    })
  })

  describe("rungs", () => {
    const ladder = [
      mapping("code-tier", [entry("p-code", "m")]),
      mapping("fast", [entry("p-fast", "m")]),
      mapping("balanced", [entry("p-balanced", "m")]),
      mapping("powerful", [entry("p-powerful", "m")]),
      mapping("reserve", [entry("p-reserve", "m")]),
    ]
    const request = auto({
      categoryAliases: { coding: "code-tier" },
      autoFallback: { alias: "reserve", entries: [entry("p-first", "m"), entry("p-second", "m")] },
    })

    it("tries category, matching tier, cheaper, stronger, catalog, then the fallbacks", async () => {
      const unavailable = new Set<string>()
      const engine = engineOver(ladder, { unavailable, candidates: [entry("p-catalog", "m")] })
      const steps: Array<[string, string | undefined, string]> = []
      for (;;) {
        const plan = await engine.planRoute(request).catch(() => undefined)
        if (!plan) break
        steps.push([plan.selected.providerId, plan.resolvedAlias, plan.reasonCodes[0]])
        expect(plan.requested).toEqual({ kind: "auto" })
        unavailable.add(plan.selected.providerId)
      }
      expect(steps).toEqual([
        ["p-code", "code-tier", "auto-category-fit"],
        ["p-balanced", "balanced", "auto-task-fit"],
        ["p-fast", "fast", "auto-task-fit"],
        ["p-powerful", "powerful", "auto-task-fit"],
        ["p-catalog", undefined, "auto-task-fit"],
        ["p-reserve", "reserve", "auto-no-candidates-fallback"],
        ["p-first", undefined, "auto-no-candidates-fallback"],
        ["p-second", undefined, "auto-no-candidates-fallback"],
      ])
    })

    it("ranks the catalog for the request's tier, and only when no tier can serve", async () => {
      const listCandidates = jest.fn(() => [entry("p-catalog", "m")])
      await engineOver(ladder, {}, { listCandidates }).planRoute(request)
      expect(listCandidates).not.toHaveBeenCalled()

      // Nothing serves, so every pass reads the catalog; it is ranked once.
      const refused = engineOver([], { unavailable: new Set(["p-catalog"]) }, { listCandidates })
      await refusalOf(refused.planRoute(auto()))
      expect(listCandidates.mock.calls).toEqual([["balanced"]])
    })

    it("tries a vision-capable tier when the matching one has no vision", async () => {
      const engine = engineOver(ladder, {
        capabilities: {
          "p-balanced:m": { vision: false },
          "p-fast:m": { vision: false },
          "p-powerful:m": { vision: true },
        },
      })
      const plan = await engine.planRoute(auto({ requirements: { vision: true } }))
      expect(plan.selected.providerId).toBe("p-powerful")
      expect(plan.rejected).toEqual([{ reasonCode: "capability-required", count: 2 }])
    })

    it("leaves a model the user keeps out of Auto to the aliases that name it", async () => {
      const engine = engineOver(
        ladder,
        {},
        { isAutoCandidate: (providerId) => providerId !== "p-balanced" }
      )
      expect((await engine.planRoute(auto())).selected.providerId).toBe("p-fast")
      expect((await engine.planRoute(viaAlias("balanced"))).selected.providerId).toBe("p-balanced")
    })

    it("runs a model that is turned off for nobody", async () => {
      const engine = engineOver(
        ladder,
        { candidates: [] },
        { isModelTurnedOff: (providerId) => providerId !== "p-fast" }
      )
      expect((await engine.planRoute(auto())).selected.providerId).toBe("p-fast")
      const refusal = await refusalOf(engine.planRoute(viaAlias("balanced")))
      expect(refusal.rejected).toEqual([{ reasonCode: "provider-unavailable", count: 1 }])
    })

    it("says what ruled every rung out", async () => {
      const refusal = await refusalOf(
        engineOver(ladder, {
          unavailable: new Set(["p-balanced"]),
          cb: { "p-fast": "open" },
          capabilities: { "p-powerful:m": { tools: false } },
        }).planRoute(auto({ requirements: { tools: true }, categoryAliases: {} }))
      )
      expect(refusal.alias).toBe("auto")
      expect(refusal.message).toMatch(/^No viable provider for "auto" \(/)
      expect(refusal.rejected).toEqual(
        expect.arrayContaining([
          { reasonCode: "provider-unavailable", count: 1 },
          { reasonCode: "circuit-open", count: 1 },
          { reasonCode: "capability-required", count: 1 },
        ])
      )
    })
  })

  describe("how strict each pass is", () => {
    const seeded = (alias: string, providers: ModelMappingEntry[]) =>
      mapping(alias, providers, { isDefault: true })
    const vision = auto({ requirements: { vision: true } })

    it("uses a model of unknown capability only when none is known to fit", async () => {
      const capabilities: NonNullable<DepsState["capabilities"]> = {
        "p-known:m": { vision: true },
        "p-blind:m": { vision: false },
      }
      const tier = [seeded("balanced", [entry("p-blind", "m"), entry("p-mystery", "m")])]
      const withKnown = await engineOver(tier, {
        capabilities,
        candidates: [entry("p-known", "m")],
      }).planRoute(vision)
      expect(withKnown.selected.providerId).toBe("p-known")

      const without = await engineOver(tier, { capabilities, candidates: [] }).planRoute(vision)
      expect(without.orderedCandidates.map((candidate) => candidate.providerId)).toEqual([
        "p-mystery",
      ])
      expect(without.rejected).toEqual([{ reasonCode: "capability-required", count: 1 }])
    })

    it("never uses a model known to lack what the request needs", async () => {
      const refusal = await refusalOf(
        engineOver([seeded("balanced", [entry("p-blind", "m")])], {
          capabilities: { "p-blind:m": { vision: false } },
          candidates: [entry("p-blind", "m")],
        }).planRoute({ ...vision, autoFallback: { entries: [entry("p-blind", "m")] } })
      )
      expect(refusal.rejected).toEqual([{ reasonCode: "capability-required", count: 1 }])
    })

    it("takes the user's word for a model they put in an alias themselves", async () => {
      const state = {
        capabilities: { "p-known:m": { vision: true } },
        candidates: [entry("p-known", "m")],
      }
      const own = mapping("balanced", [entry("p-mine", "m")])
      expect((await engineOver([own], state).planRoute(vision)).selected.providerId).toBe("p-mine")
      const alias = viaAlias("balanced", { requirements: { vision: true } })
      expect((await engineOver([own], state).planRoute(alias)).selected.providerId).toBe("p-mine")
    })

    it("overlooks a small window last, and only that", async () => {
      const contextWindow = { "p-small:m": 8_000, "p-large:m": 32_000, "p-mystery:m": 200_000 }
      const long = { ...vision, estimatedInputTokens: 100_000 }
      const tier = seeded("balanced", [
        entry("p-small", "m"),
        entry("p-large", "m"),
        entry("p-blind", "m"),
      ])
      const capabilities = {
        "p-small:m": { vision: true },
        "p-large:m": { vision: true },
        "p-blind:m": { vision: false },
      }
      // One that might see and fits beats one that sees and does not.
      const roomy = await engineOver([tier], {
        contextWindow,
        capabilities,
        candidates: [entry("p-mystery", "m")],
      }).planRoute(long)
      expect(roomy.selected.providerId).toBe("p-mystery")

      // The runtime can compact: the largest window leads and the plan says so.
      const tight = await engineOver([tier], { contextWindow, capabilities }).planRoute(long)
      expect(tight.orderedCandidates.map((candidate) => candidate.providerId)).toEqual([
        "p-large",
        "p-small",
      ])
      expect(tight.filterNotes?.windowFallback).toBe(true)
    })

    it("holds a guessed window against the catalog, never against a named pair", async () => {
      const windows = {
        contextWindow: { "p-small:m": 8_000, "p-large:m": 200_000 },
        guessedWindow: { "p-guess:m": 120_000 },
      }
      const big = { estimatedInputTokens: 150_000 }
      const alias = mapping("mine", [entry("p-small", "m"), entry("p-guess", "m")])
      const named = await engineOver([alias], windows).planRoute(viaAlias("mine", big))
      expect(named.orderedCandidates.map((candidate) => candidate.providerId)).toEqual(["p-guess"])
      expect(named.filterNotes?.windowFallback).toBeUndefined()

      const offered = await engineOver([], {
        ...windows,
        candidates: [entry("p-guess", "m"), entry("p-large", "m")],
      }).planRoute(auto(big))
      expect(offered.orderedCandidates.map((candidate) => candidate.providerId)).toEqual([
        "p-large",
      ])
    })

    it("does not compare a window nobody declared", async () => {
      const engine = engineOver([seeded("balanced", [entry("p-any", "m")])], {
        capabilities: { "p-any:m": {} },
      })
      const plan = await engine.planRoute(auto({ estimatedInputTokens: 900_000 }))
      expect(plan.selected.providerId).toBe("p-any")
      expect(plan.rejected).toEqual([])
    })
  })

  describe("price ceilings", () => {
    const capped = (providerId: string) =>
      entry(providerId, "m", { conditions: { maxCostPer1M: 1 } })
    const pricing = { "p-dear:m": 17.5, "p-middle:m": 9, "p-cheap:m": 0.5, "p-tier:m": 5 }
    const tier = mapping("balanced", [capped("p-tier")])

    it("holds the catalog to the limit that emptied a tier", async () => {
      const plan = await engineOver([tier], {
        pricing,
        candidates: [entry("p-dear", "m"), entry("p-cheap", "m")],
      }).planRoute(auto())
      expect(plan.selected.providerId).toBe("p-cheap")
      expect(plan.rejected).toEqual([{ reasonCode: "entry-condition", count: 2 }])
    })

    it("holds neither the other tiers nor the user's fallback to it", async () => {
      const stronger = mapping("powerful", [entry("p-middle", "m")])
      const next = await engineOver([tier, stronger], { pricing }).planRoute(auto())
      expect(next.selected.providerId).toBe("p-middle")

      const last = await engineOver([tier], {
        pricing,
        candidates: [entry("p-dear", "m")],
      }).planRoute(auto({ autoFallback: { entries: [entry("p-dear", "m")] } }))
      expect(last.selected.providerId).toBe("p-dear")
      expect(last.reasonCodes).toContain("auto-no-candidates-fallback")
    })

    it("carries no limit from a tier something else emptied", async () => {
      const plan = await engineOver([tier], {
        pricing,
        unavailable: new Set(["p-tier"]),
        candidates: [entry("p-dear", "m")],
      }).planRoute(auto())
      expect(plan.selected.providerId).toBe("p-dear")
    })

    it("sees no limit in a tier that also names a model without one", async () => {
      const plan = await engineOver(
        [mapping("balanced", [capped("p-tier"), entry("p-down", "m")])],
        {
          pricing,
          unavailable: new Set(["p-down"]),
          candidates: [entry("p-dear", "m")],
        }
      ).planRoute(auto())
      expect(plan.selected.providerId).toBe("p-dear")
    })

    it("applies an entry's own conditions to the special chains too", async () => {
      const plan = await engineOver(
        [
          mapping("fast", [entry("p-cheap", "m")], {
            specialFallbacks: {
              contextWindowExceeded: [capped("p-dear"), entry("p-middle", "m")],
              contentPolicy: [capped("p-dear")],
            },
          }),
        ],
        { pricing }
      ).planRoute(viaAlias("fast"))
      expect(plan.specialFallbacks).toEqual({ contextWindowExceeded: [entry("p-middle", "m")] })
    })
  })

  describe("data policy", () => {
    const cloud = [
      mapping("code-tier", [entry("p-code", "m")]),
      mapping("balanced", [entry("p-tier", "m")]),
      mapping("reserve", [entry("p-reserve", "m")]),
    ]
    const request = auto({
      categoryAliases: { coding: "code-tier" },
      autoFallback: { alias: "reserve", entries: [entry("p-default", "m")] },
    })
    const state = {
      candidates: [entry("p-catalog", "m")],
      localProviders: new Set(["p-local"]),
    }
    const everywhere = ["p-code", "p-tier", "p-reserve", "p-default", "p-catalog"]

    it.each<[string, Partial<RoutingRequest>]>([
      ["local-only", { dataPolicy: { locality: "local-only" } }],
      ["an allow list", { dataPolicy: { locality: "any", allowedProviderIds: ["p-local"] } }],
      ["an exclude list", { dataPolicy: { locality: "any", excludedProviderIds: everywhere } }],
      ["excluded providers", { providerPreference: { excluded: everywhere } }],
    ])("binds every rung: %s", async (_name, policy) => {
      const refusal = await refusalOf(engineOver(cloud, state).planRoute({ ...request, ...policy }))
      expect(refusal.rejected).toEqual([{ reasonCode: "data-policy", count: everywhere.length }])

      const withLocal = { ...state, candidates: [...state.candidates, entry("p-local", "m")] }
      const plan = await engineOver(cloud, withLocal).planRoute({ ...request, ...policy })
      expect(plan.orderedCandidates.map((candidate) => candidate.providerId)).toEqual(["p-local"])
    })
  })

  it("prices the cap from what the call sends and gets back", async () => {
    // 9000 in, 1024 out: 1/9 costs $0.018, 2.4/2.4 costs $0.024.
    const rates: Record<string, [number, number]> = { "p-split": [1, 9], "p-flat": [2.4, 2.4] }
    const engine = engineOver(
      [mapping("fast", [entry("p-split", "m"), entry("p-flat", "m")])],
      { pricing: { "p-split:m": 5, "p-flat:m": 2.4 } },
      {
        estimateCost: (providerId, _modelId, { input, output }) =>
          (rates[providerId][0] * input + rates[providerId][1] * output) / 1e6,
      }
    )
    const plan = await engine.planRoute(
      viaAlias("fast", { estimatedInputTokens: 9000, maxCostPerRequestUsd: 0.025 })
    )
    expect(plan.orderedCandidates).toHaveLength(2)
    expect(plan.costCap?.estimatedUsd).toBeCloseTo(0.018216, 6)
  })
})

describe("a manual pick", () => {
  const pick: RoutingRequest = {
    surface: "chat",
    selection: { kind: "manual", providerId: "openai", modelId: "gpt-4o" },
  }
  const engineOver = (deps: Partial<RoutingEngineDeps> = {}, state: DepsState = {}) =>
    new ProviderRoutingEngine([], DEFAULT_ROUTING_CONFIG, { ...makeDeps(state), ...deps })

  it("is not subject to policy, sign-in, the breaker or an unknown capability", async () => {
    const plan = await engineOver(
      { isProviderOffered: () => true },
      { unavailable: new Set(["openai"]), cb: { openai: "open" }, localProviders: new Set() }
    ).planRoute({
      ...pick,
      dataPolicy: { locality: "local-only" },
      providerPreference: { excluded: ["openai"] },
      requirements: { vision: true },
    })
    expect(plan.selected).toMatchObject({ providerId: "openai", modelId: "gpt-4o" })
    expect(plan.reasonCodes).toEqual(["manual-override"])
    expect(plan.rejected).toEqual([])
    expect(plan.resolvedAlias).toBeUndefined()
  })

  it("refuses a provider that is switched off or gone", async () => {
    await expect(
      engineOver({ isProviderOffered: (id) => id !== "openai" }).planRoute(pick)
    ).rejects.toMatchObject({
      message: 'No viable provider for "openai:gpt-4o" (provider-unavailable: 1)',
      rejected: [{ reasonCode: "provider-unavailable", count: 1 }],
    })
  })

  it("refuses a model known to lack a stated requirement", async () => {
    await expect(
      engineOver({}, { capabilities: { "openai:gpt-4o": { vision: false } } }).planRoute({
        ...pick,
        requirements: { vision: true },
      })
    ).rejects.toMatchObject({ rejected: [{ reasonCode: "capability-required", count: 1 }] })
  })
})

describe("how an alias spreads its requests", () => {
  const pool = [entry("p", "a"), entry("p", "b")]
  const engineOver = (extras: Partial<ModelMapping>, state: DepsState = {}) =>
    new ProviderRoutingEngine(
      [mapping("pool", pool, extras)],
      // Each of these alone would always pick the same entry.
      { ...DEFAULT_ROUTING_CONFIG, strategy: "cost" },
      makeDeps({ pricing: { "p:a": 1, "p:b": 9 }, ...state })
    )
  const served = async (engine: ProviderRoutingEngine, sessionIds: Array<string | undefined>) => {
    const models: string[] = []
    for (const sessionId of sessionIds) {
      models.push((await engine.planRoute(viaAlias("pool", { sessionId }))).selected.modelId)
    }
    return models
  }

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it("takes turns under round-robin and keeps the others as fallbacks", async () => {
    const engine = engineOver({ id: "turns", distribution: "round-robin" })
    const models = await served(engine, ["s1", "s2", "s3", "s4", "s5", "s6"])
    expect(models.filter((model) => model === "a")).toHaveLength(3)
    expect(models.filter((model) => model === "b")).toHaveLength(3)
    expect(models[0]).not.toBe(models[1])
    const plan = await engine.planRoute(viaAlias("pool"))
    expect(plan.orderedCandidates).toHaveLength(2)
  })

  it("keeps a pinned session where it was while the others take turns", async () => {
    const engine = engineOver(
      { id: "pinned-turns", distribution: "round-robin" },
      { pins: { mine: "p::b" } }
    )
    expect(await served(engine, ["mine", "mine", "mine"])).toEqual(["b", "b", "b"])
  })

  it("draws by weight under weighted", async () => {
    const engine = engineOver({
      distribution: "weighted",
      providers: [entry("p", "a", { weight: 3 }), entry("p", "b", { weight: 1 })],
    })
    const random = jest.spyOn(Math, "random")
    random.mockReturnValue(0.5)
    expect(await served(engine, [undefined])).toEqual(["a"])
    random.mockReturnValue(0.9)
    expect(await served(engine, [undefined])).toEqual(["b"])
  })

  it("tries a deployment listed twice only once", async () => {
    const engine = new ProviderRoutingEngine(
      [mapping("pool", [entry("p", "a"), entry("p", "b"), entry("p", "a"), ...pool])],
      { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
      makeDeps()
    )
    const plan = await engine.planRoute(viaAlias("pool"))
    expect(plan.orderedCandidates.map((candidate) => candidate.modelId)).toEqual(["a", "b"])
  })
})

describe("session affinity over what survives", () => {
  const pool = [mapping("alias", [entry("p", "one"), entry("p", "two"), entry("cheap", "m")])]
  const config: RoutingConfig = { ...DEFAULT_ROUTING_CONFIG, strategy: "cost" }
  const pricing = { "p:one": 5, "p:two": 6, "cheap:m": 1 }

  it("pins one deployment, not every model of its provider", async () => {
    const plan = await new ProviderRoutingEngine(
      pool,
      config,
      makeDeps({ pricing, pins: { s: "p::two" } })
    ).planRoute(viaAlias("alias", { sessionId: "s" }))
    expect(plan.selected).toMatchObject({ providerId: "p", modelId: "two" })
    expect(plan.reasonCodes).toContain("affinity-pin")
  })

  it("lets the strategy pick when a later check drops the pinned deployment", async () => {
    const plan = await new ProviderRoutingEngine(
      pool,
      { ...config, providerConstraints: [{ providerId: "p", dailyCostBudget: 1, enabled: true }] },
      makeDeps({ pricing, pins: { s: "p::two" }, todaySpend: { p: 3 } })
    ).planRoute(viaAlias("alias", { sessionId: "s" }))
    expect(plan.selected.providerId).toBe("cheap")
    expect(plan.reasonCodes).not.toContain("affinity-pin")
  })

  it("keeps the pin of a deployment that is only unfit for this request", async () => {
    const released: string[] = []
    const plan = await new ProviderRoutingEngine(
      pool,
      config,
      makeDeps({
        pricing,
        pins: { s: "p::two" },
        released,
        capabilities: { "p:two": { vision: false } },
      })
    ).planRoute(viaAlias("alias", { sessionId: "s", requirements: { vision: true } }))
    expect(plan.selected.providerId).toBe("cheap")
    expect(released).toEqual([])
  })
})

describe("who pays while the first choice is held up", () => {
  const AUTO: RoutingRequest = { surface: "chat", selection: { kind: "auto" }, promptText: "hi" }
  const plan = entry("plan", "sub")
  const key = entry("key", "paid")
  const order = (result: RoutingPlan) =>
    result.orderedCandidates.map((candidate) => candidate.providerId)
  const engineOf = (
    aliases: ModelMapping[],
    state: DepsState,
    config: Partial<RoutingConfig> = {}
  ) =>
    new ProviderRoutingEngine(
      aliases,
      { ...DEFAULT_ROUTING_CONFIG, ...config },
      makeDeps({ plans: ["plan"], ...state })
    )
  const down: DepsState = { cb: { plan: "open" } }

  it("goes on to the key an alias names, and says that billing starts", async () => {
    const result = await engineOf([mapping("work", [plan, key])], down).planRoute(viaAlias("work"))

    expect(order(result)).toEqual(["key"])
    expect(result.mayChangePayer).toBe(true)
    expect(result.passedOver).toEqual({
      providerId: "plan",
      modelId: "sub",
      reasonCode: "circuit-open",
      startsBilling: true,
    })
  })

  it.each([
    ["Auto on a tier the user wrote", AUTO, false],
    ["Auto on Cognia's own tier", AUTO, true],
    ["Cognia's own tier asked for by name", viaAlias("fast"), true],
    [
      "an alias Auto chose for a part of its work",
      { surface: "chat", selection: { kind: "alias", alias: "fast", forAuto: true } },
      false,
    ],
  ] as [string, RoutingRequest, boolean][])(
    "keeps to the plan for %s",
    async (_, request, isDefault) => {
      const engine = engineOf([mapping("fast", [plan, key], { isDefault })], down)
      const failed = await engine.planRoute(request).catch((error: unknown) => error)

      expect(failed).toBeInstanceOf(RoutingNoCandidatesError)
      expect((failed as RoutingNoCandidatesError).rejected).toEqual([
        { reasonCode: "circuit-open", count: 1 },
        { reasonCode: "keeps-plan", count: 1 },
      ])
    }
  )

  it("lets Auto go on to another plan, in this tier or a later place", async () => {
    const other = entry("plan2", "sub2")
    const both = { ...down, plans: ["plan", "plan2"] }
    const sameTier = await engineOf([mapping("fast", [plan, key, other])], both).planRoute(AUTO)
    // The key is listed, and the turn's own billing rule keeps it from being asked.
    expect(order(sameTier)).toEqual(["plan2", "key"])
    expect(sameTier.passedOver).toEqual({
      providerId: "plan",
      modelId: "sub",
      reasonCode: "circuit-open",
    })

    const catalog = await engineOf([mapping("fast", [plan, key])], {
      ...both,
      candidates: [key, other],
    }).planRoute(AUTO)
    expect(order(catalog)).toEqual(["plan2"])
  })

  it("does not let Auto's configured fallback bill a key either", async () => {
    const engine = engineOf([mapping("fast", [plan])], down)
    await expect(
      engine.planRoute({ ...AUTO, autoFallback: { entries: [key] } })
    ).rejects.toMatchObject({
      rejected: expect.arrayContaining([{ reasonCode: "keeps-plan", count: 1 }]),
    })
  })

  it("leaves Auto free when its first choice is a key", async () => {
    const engine = engineOf([mapping("fast", [key, plan, entry("key2", "paid2")])], {
      cb: { key: "open" },
    })
    const result = await engine.planRoute(AUTO)
    expect(order(result)).toEqual(["plan", "key2"])
    expect(result.passedOver).toEqual({
      providerId: "key",
      modelId: "paid",
      reasonCode: "circuit-open",
    })
  })

  it("takes a preferred provider for the first choice", async () => {
    const engine = engineOf([mapping("fast", [plan, key])], down)
    const result = await engine.planRoute({ ...AUTO, providerPreference: { preferred: ["key"] } })
    expect(order(result)).toEqual(["key"])
    expect(result.passedOver).toBeUndefined()
  })

  it("does not count a plan that could not serve this request anyway", async () => {
    const engine = engineOf([mapping("fast", [plan, key])], {
      ...down,
      capabilities: { "plan:sub": { vision: false }, "key:paid": { vision: true } },
    })
    const result = await engine.planRoute({ ...AUTO, requirements: { vision: true } })
    expect(order(result)).toEqual(["key"])
    expect(result.passedOver).toBeUndefined()
  })

  it("counts what an alias that spreads its requests sends to", async () => {
    const spread = (entries: ModelMappingEntry[], extras: Partial<ModelMapping>) =>
      engineOf([mapping("fast", entries, extras)], down).planRoute(AUTO)
    const spare = { ...key, weight: 0 }

    const both = await spread([plan, key], { distribution: "round-robin" })
    expect(order(both)).toEqual(["key"])
    expect(both.passedOver).toBeUndefined()
    expect(order(await spread([plan, key], { distribution: "weighted" }))).toEqual(["key"])
    // Round robin knows no weights.
    expect(order(await spread([plan, spare], { distribution: "round-robin" }))).toEqual(["key"])
    await expect(spread([plan, spare], { distribution: "weighted" })).rejects.toBeInstanceOf(
      RoutingNoCandidatesError
    )
  })

  describe("when the strategy or the conversation prefers a plan listed after a key", () => {
    const tested = (providerId: string, successRate: number, lastErrorAt: number | null = null) =>
      metric(providerId, { totalRequests: 40, successRate, lastErrorAt })
    const list = [key, plan]
    const failing: DepsState = {
      metrics: { plan: tested("plan", 0.4, Date.now()), key: tested("key", 0.98) },
    }

    it.each([
      ["its circuit is open", { ...failing, ...down }],
      ["its sign-in was refused", { ...failing, refused: ["plan"] }],
    ] as [string, DepsState][])("bills no key while %s", async (_, state) => {
      for (const strategy of ["reliability", "adaptive"] as const) {
        await expect(
          engineOf([mapping("fast", list)], state, { strategy }).planRoute(AUTO)
        ).rejects.toMatchObject({
          rejected: expect.arrayContaining([{ reasonCode: "keeps-plan", count: 1 }]),
        })
      }
    })

    it("bills no key because the plan failed before", async () => {
      const engine = engineOf([mapping("fast", list)], failing)
      const result = await engine.planRoute(AUTO)
      // The key stays listed, so a turn that fails can say that it kept the plan.
      expect(order(result)).toEqual(["plan", "key"])
      expect(result.mayChangePayer).toBeUndefined()
    })

    it("bills no key because of a limit on the plan", async () => {
      const limits = (limit: object): Partial<RoutingConfig> => ({
        providerConstraints: [{ providerId: "plan", enabled: true, ...limit }],
      })
      const tier = [mapping("fast", [plan, key])]
      const atRate = engineOf(
        tier,
        { rate: { plan: { rpm: 9, tpm: 0 } } },
        limits({ maxRequestsPerMinute: 5 })
      )
      expect(order(await atRate.planRoute(AUTO))).toEqual(["plan", "key"])
      const spent = engineOf(tier, { todaySpend: { plan: 9 } }, limits({ dailyCostBudget: 5 }))
      expect(order(await spent.planRoute(AUTO))).toEqual(["plan", "key"])
    })

    it("bills no key because the plan is slower than its entry allows", async () => {
      const quick = { ...plan, conditions: { maxLatencyMs: 5000 } }
      const slow: DepsState = {
        metrics: { plan: metric("plan", { totalRequests: 40, latencyP50: 60_000 }) },
      }
      // The user wrote the tier, but Auto chose it.
      await expect(
        engineOf([mapping("fast", [quick, key], { isDefault: false })], slow).planRoute(AUTO)
      ).rejects.toMatchObject({ keptPlan: { providerId: "plan", modelId: "sub" } })

      const named = await engineOf([mapping("work", [quick, key])], slow).planRoute(
        viaAlias("work")
      )
      expect(order(named)).toEqual(["key"])
      expect(named.passedOver).toMatchObject({
        providerId: "plan",
        reasonCode: "entry-condition",
        startsBilling: true,
      })
    })

    it("counts nothing for a plan's call against the price ceiling", async () => {
      const engine = engineOf([mapping("work", [plan, key])], {
        pricing: { "plan:sub": 900, "key:paid": 1 },
      })
      const request = { maxCostPerRequestUsd: 0.05, estimatedInputTokens: 1000 }
      const result = await engine.planRoute(viaAlias("work", request))
      expect(result.selected.providerId).toBe("plan")
      expect(result.costCap).toEqual({ capUsd: 0.05, estimatedUsd: 0, exceeded: false })
    })

    it("says that billing starts when the user's own alias leaves the plan", async () => {
      const work = [mapping("work", list)]
      const held = await engineOf(work, { ...failing, ...down }).planRoute(viaAlias("work"))
      expect(order(held)).toEqual(["key"])
      expect(held.passedOver).toMatchObject({ providerId: "plan", startsBilling: true })

      const limited = await engineOf(
        [mapping("work", [plan, key])],
        { rate: { plan: { rpm: 9, tpm: 0 } } },
        { providerConstraints: [{ providerId: "plan", enabled: true, maxRequestsPerMinute: 5 }] }
      ).planRoute(viaAlias("work"))
      expect(order(limited)).toEqual(["key"])
      expect(limited.passedOver).toEqual({
        providerId: "plan",
        modelId: "sub",
        reasonCode: "filter:rate-limit",
        startsBilling: true,
      })
    })

    it("does not say so when the strategy itself prefers the key", async () => {
      const engine = engineOf([mapping("work", list)], failing)
      const result = await engine.planRoute(viaAlias("work"))
      expect(order(result)).toEqual(["key", "plan"])
      expect(result.passedOver).toBeUndefined()
    })

    it("keeps a conversation of Auto on the plan it is pinned to, and the pin", async () => {
      const released: string[] = []
      const engine = engineOf([mapping("fast", list)], {
        ...down,
        pins: { s: "plan::sub" },
        released,
      })
      await expect(engine.planRoute({ ...AUTO, sessionId: "s" })).rejects.toBeInstanceOf(
        RoutingNoCandidatesError
      )
      expect(released).toEqual([])
    })

    it("lets a conversation of the user's own alias go, and brings it back", async () => {
      const work = [mapping("work", [plan, key])]
      const request = viaAlias("work", { sessionId: "s" })
      const released: string[] = []

      const away = await engineOf(work, {
        ...down,
        pins: { s: "plan::sub" },
        released,
      }).planRoute(request)
      expect(order(away)).toEqual(["key"])
      expect(away.passedOver).toMatchObject({ providerId: "plan", startsBilling: true })
      expect(released).toEqual(["s"])

      const pins: Record<string, string> = { s: "key::paid" }
      const back = await new ProviderRoutingEngine(work, DEFAULT_ROUTING_CONFIG, {
        ...makeDeps({ plans: ["plan"], pins }),
        releaseSessionDeployment: (sessionId) => delete pins[sessionId],
      }).planRoute(request)
      expect(back.selected.providerId).toBe("plan")
    })

    it("lets a conversation stay on a key the strategy prefers", async () => {
      const engine = engineOf([mapping("work", [key, plan])], { pins: { s: "key::paid" } })
      const result = await engine.planRoute(viaAlias("work", { sessionId: "s" }))
      expect(result.selected.providerId).toBe("key")
      expect(result.reasonCodes).toContain("affinity-pin")
    })
  })

  it("goes on to keys when the first place Auto has a model in starts on one", async () => {
    const engine = engineOf(
      [mapping("fast", [key]), mapping("balanced", [plan, entry("key2", "paid2")])],
      { cb: { key: "open", plan: "open" } }
    )
    expect(order(await engine.planRoute(AUTO))).toEqual(["key2"])
  })
})

describe("a credential its provider refused", () => {
  const dead = entry("dead", "a")
  const spare = entry("spare", "b")

  it("is passed over by an alias and by Auto, whatever its breaker says", async () => {
    const engine = new ProviderRoutingEngine(
      [mapping("fast", [dead, spare])],
      DEFAULT_ROUTING_CONFIG,
      makeDeps({ refused: ["dead"] })
    )
    for (const request of [
      viaAlias("fast"),
      { surface: "chat", selection: { kind: "auto" }, promptText: "hi" } as RoutingRequest,
    ]) {
      const result = await engine.planRoute(request)
      expect(result.orderedCandidates.map((candidate) => candidate.providerId)).toEqual(["spare"])
      expect(result.passedOver).toEqual({
        providerId: "dead",
        modelId: "a",
        reasonCode: "credential-refused",
      })
      expect(result.rejected).toEqual([{ reasonCode: "credential-refused", count: 1 }])
    }
  })

  it("is still asked when the user names the model", async () => {
    const engine = new ProviderRoutingEngine(
      [],
      DEFAULT_ROUTING_CONFIG,
      makeDeps({ refused: ["dead"] })
    )
    const result = await engine.planRoute({
      surface: "chat",
      selection: { kind: "manual", providerId: "dead", modelId: "a" },
    })
    expect(result.selected.providerId).toBe("dead")
  })

  it("keeps Auto on a plan whose sign-in was refused", async () => {
    const engine = new ProviderRoutingEngine(
      [mapping("fast", [dead, spare])],
      DEFAULT_ROUTING_CONFIG,
      makeDeps({ refused: ["dead"], plans: ["dead"] })
    )
    await expect(
      engine.planRoute({ surface: "chat", selection: { kind: "auto" }, promptText: "hi" })
    ).rejects.toBeInstanceOf(RoutingNoCandidatesError)
  })
})
