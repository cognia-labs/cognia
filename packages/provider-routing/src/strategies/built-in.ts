/**
 * Built-in routing strategy selectors.
 *
 * The existing strategies share deployment-aware telemetry; reliability is
 * the default objective and least-busy reads both provider and deployment
 * in-flight counters.
 *
 * All selectors are pure over (entries, telemetry): no module state, no
 * Date.now (the snapshot's injected clock), no I/O.
 */

import type {
  RoutingStrategySelector,
  RoutingTelemetrySnapshot,
} from "@cognia/provider-types/routing-strategy"
import { deploymentKeyOfEntry } from "@cognia/provider-types/deployment"
import type { ModelMappingEntry } from "@cognia/provider-types/model-mapping"
import type { ProviderHealthMetrics } from "@cognia/provider-types/health-metrics"

const MIN_RELIABILITY_SAMPLE = 10

/**
 * The success rate assumed for a deployment with too few requests to judge.
 * Below what a healthy one measures and above a failing one, so an untried
 * entry yields to a proven one and still beats one that keeps failing.
 */
const UNTESTED_SUCCESS_RATE = 0.95

/** Best value in the set scores 1, twice as bad scores half, unknown is neutral. */
function relativeScore(value: number | undefined, best: number | undefined): number {
  if (value === undefined || best === undefined) return 0.5
  return value === best ? 1 : best / value
}

function smallest(values: Array<number | undefined>): number | undefined {
  const known = values.filter((value) => value !== undefined)
  return known.length > 0 ? Math.min(...known) : undefined
}

function deploymentMetrics(
  entry: ModelMappingEntry,
  telemetry: RoutingTelemetrySnapshot
): ProviderHealthMetrics | undefined {
  const key = deploymentKeyOfEntry(entry)
  return (
    (key ? telemetry.getDeploymentHealth?.(key) : undefined) ??
    telemetry.getHealthMetrics(entry.providerId)
  )
}

function p95(metrics: ProviderHealthMetrics | undefined): number {
  if (!metrics) return 0
  return metrics.latencyP95 > 0 ? metrics.latencyP95 : metrics.latencyP50
}

/** Turns running on this deployment, then on its whole provider. */
function inFlight(
  entry: ModelMappingEntry,
  telemetry: RoutingTelemetrySnapshot
): [deployment: number, provider: number] {
  const key = deploymentKeyOfEntry(entry)
  return [
    key ? (telemetry.getDeploymentInFlight?.(key) ?? 0) : 0,
    telemetry.getInFlight(entry.providerId),
  ]
}

function compareInFlight(
  left: ModelMappingEntry,
  right: ModelMappingEntry,
  telemetry: RoutingTelemetrySnapshot
): number {
  const [leftOwn, leftProvider] = inFlight(left, telemetry)
  const [rightOwn, rightProvider] = inFlight(right, telemetry)
  return leftOwn - rightOwn || leftProvider - rightProvider
}

function measuredLatency(metrics: ProviderHealthMetrics | undefined): number | undefined {
  return p95(metrics) || undefined
}

/** Reliability = success rate, then p95, load, chain order. */
export const reliabilitySelector: RoutingStrategySelector = {
  id: "reliability",
  select: (entries, telemetry) => {
    if (entries.length === 0) return null
    const scored = entries.map((entry) => {
      const metrics = deploymentMetrics(entry, telemetry)
      const tested = (metrics?.totalRequests ?? 0) >= MIN_RELIABILITY_SAMPLE
      return {
        entry,
        success: tested ? metrics!.successRate : UNTESTED_SUCCESS_RATE,
        latency: (tested && measuredLatency(metrics)) || Number.POSITIVE_INFINITY,
      }
    })
    return scored.sort((a, b) => {
      if (a.success !== b.success) return b.success - a.success
      if (a.latency !== b.latency) return a.latency - b.latency
      return compareInFlight(a.entry, b.entry, telemetry)
    })[0].entry
  },
}

/** Quality = first in the chain (user-ordered priority). */
export const qualitySelector: RoutingStrategySelector = {
  id: "quality",
  select: (entries) => entries[0] ?? null,
}

/** Select the cheapest provider. */
export const costSelector: RoutingStrategySelector = {
  id: "cost",
  select: (entries, telemetry) => {
    if (entries.length === 0) return null
    let cheapest = entries[0]
    let cheapestPrice = Infinity
    for (const entry of entries) {
      const price = telemetry.getPricing(entry.providerId, entry.modelId)
      if (price !== undefined && price < cheapestPrice) {
        cheapestPrice = price
        cheapest = entry
      }
    }
    return cheapest
  },
}

/** Select the fastest provider based on recent latency. */
export const speedSelector: RoutingStrategySelector = {
  id: "speed",
  select: (entries, telemetry) => {
    if (entries.length === 0) return null
    let fastest = entries[0]
    let bestLatency = Infinity
    for (const entry of entries) {
      const metrics = deploymentMetrics(entry, telemetry)
      const latency = p95(metrics)
      if (latency > 0 && latency < bestLatency) {
        bestLatency = latency
        fastest = entry
      }
    }
    return fastest
  },
}

/** Balanced selection: success rate, latency and cost, each relative to the best candidate. */
export const balancedSelector: RoutingStrategySelector = {
  id: "balanced",
  select: (entries, telemetry) => {
    if (entries.length === 0) return null
    const priceOf = (entry: ModelMappingEntry) =>
      telemetry.getPricing(entry.providerId, entry.modelId)
    const latencyOf = (entry: ModelMappingEntry) =>
      measuredLatency(deploymentMetrics(entry, telemetry))
    const fastest = smallest(entries.map(latencyOf))
    const cheapest = smallest(entries.map(priceOf))
    let best = entries[0]
    let bestScore = -Infinity
    for (const entry of entries) {
      const successScore = deploymentMetrics(entry, telemetry)?.successRate ?? 0.5
      const latencyScore = relativeScore(latencyOf(entry), fastest)
      const costScore = relativeScore(priceOf(entry), cheapest)

      const score = successScore * 0.4 + latencyScore * 0.3 + costScore * 0.3
      if (score > bestScore) {
        bestScore = score
        best = entry
      }
    }
    return best
  },
}

/** Adaptive: like balanced but penalizes recent errors more heavily. */
export const adaptiveSelector: RoutingStrategySelector = {
  id: "adaptive",
  select: (entries, telemetry) => {
    if (entries.length === 0) return null
    const fastest = smallest(
      entries.map((entry) => measuredLatency(deploymentMetrics(entry, telemetry)))
    )
    let best = entries[0]
    let bestScore = -Infinity
    for (const entry of entries) {
      const metrics = deploymentMetrics(entry, telemetry)

      // Heavily weight recent success rate
      const successScore = metrics ? metrics.successRate : 0.5
      const latencyScore = relativeScore(measuredLatency(metrics), fastest)
      // Penalize providers with recent errors (5-min decay)
      const recentErrorPenalty =
        metrics && metrics.lastErrorAt
          ? Math.max(0, 1 - (telemetry.now() - metrics.lastErrorAt) / 300000)
          : 0

      const score = successScore * 0.5 + latencyScore * 0.3 - recentErrorPenalty * 0.2
      if (score > bestScore) {
        bestScore = score
        best = entry
      }
    }
    return best
  },
}

/**
 * Least-busy: the deployment with the fewest in-flight requests, then the
 * provider with the fewest, then chain order. With no counter wired everything
 * reads 0 and the first entry wins.
 */
export const leastBusySelector: RoutingStrategySelector = {
  id: "least-busy",
  select: (entries, telemetry) => {
    if (entries.length === 0) return null
    return [...entries].sort((left, right) => compareInFlight(left, right, telemetry))[0]
  },
}

export const BUILT_IN_ROUTING_SELECTORS: readonly RoutingStrategySelector[] = [
  reliabilitySelector,
  qualitySelector,
  costSelector,
  speedSelector,
  balancedSelector,
  adaptiveSelector,
  leastBusySelector,
]

/** A snapshot with safe defaults for optional sources. */
export function makeTelemetrySnapshot(parts: {
  getHealthMetrics: RoutingTelemetrySnapshot["getHealthMetrics"]
  getPricing: RoutingTelemetrySnapshot["getPricing"]
  getInFlight?: RoutingTelemetrySnapshot["getInFlight"]
  now?: RoutingTelemetrySnapshot["now"]
}): RoutingTelemetrySnapshot {
  return {
    getHealthMetrics: parts.getHealthMetrics,
    getPricing: parts.getPricing,
    getInFlight: parts.getInFlight ?? (() => 0),
    now: parts.now ?? (() => Date.now()),
  }
}
