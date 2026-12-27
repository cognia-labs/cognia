/**
 * The rules an alias carries: which mapping a name means, when an entry's own
 * conditions let it run, and how the entries take turns.
 */

import type { ModelMapping, ModelMappingEntry } from "@cognia/provider-types/model-mapping"
import { findProviderModel, type ProviderModelSources } from "./provider-model-catalog"

/** What is known about one entry when its conditions are checked. */
export interface EntryMetrics {
  /** Cost per 1M tokens in USD */
  costPer1M?: number
  /** Recent P50 latency in ms */
  latencyMs?: number
}

/** Reads {@link EntryMetrics} from what the host measures and what the catalogs say. */
export function entryMetricsOf(
  { providerId, modelId }: ModelMappingEntry,
  sources: {
    getPricing: (providerId: string, modelId: string) => number | undefined
    getHealthMetrics: (providerId: string) => { latencyP50: number } | undefined
  }
): EntryMetrics {
  return {
    costPer1M: sources.getPricing(providerId, modelId),
    // A p50 of 0 means no data yet, which must not trip a latency condition.
    latencyMs: sources.getHealthMetrics(providerId)?.latencyP50 || undefined,
  }
}

/** Whether a model costs more than its entry allows. An unknown price does not. */
export function isOverPriceLimit(entry: ModelMappingEntry, costPer1M: number | undefined): boolean {
  const limit = entry.conditions?.maxCostPer1M
  return limit !== undefined && costPer1M !== undefined && costPer1M > limit
}

/** What a tier may cost at most. One entry without a limit means it has none. */
export function priceCeilingOf(entries: readonly ModelMappingEntry[]): number {
  if (entries.length === 0) return Infinity
  let ceiling = 0
  for (const { conditions } of entries) {
    if (conditions?.maxCostPer1M === undefined) return Infinity
    ceiling = Math.max(ceiling, conditions.maxCostPer1M)
  }
  return ceiling
}

/** Whether an entry's own conditions let it run. Something unknown does not fail one. */
export function meetsEntryConditions(entry: ModelMappingEntry, metrics: EntryMetrics): boolean {
  const { maxLatencyMs } = entry.conditions ?? {}
  return !(
    isOverPriceLimit(entry, metrics.costPer1M) ||
    (maxLatencyMs !== undefined &&
      metrics.latencyMs !== undefined &&
      metrics.latencyMs > maxLatencyMs)
  )
}

/** The next starting entry of each round-robin mapping, by mapping id. */
const rotation = new Map<string, number>()

function rotate(mappingId: string, entries: readonly ModelMappingEntry[]): ModelMappingEntry[] {
  if (entries.length <= 1) return [...entries]
  const start = (rotation.get(mappingId) ?? 0) % entries.length
  rotation.set(mappingId, start + 1)
  return [...entries.slice(start), ...entries.slice(0, start)]
}

/**
 * Put a mapping's usable entries in the order its distribution asks for. Call
 * it once per request: a round-robin mapping moves on with every call.
 */
export function distributeEntries(
  mapping: ModelMapping,
  entries: readonly ModelMappingEntry[]
): ModelMappingEntry[] {
  if (mapping.distribution === "weighted") return weightedShuffle(entries)
  if (mapping.distribution === "round-robin") return rotate(mapping.id, entries)
  return [...entries]
}

/** Whether the mapping spreads requests itself, so nothing should re-pick. */
export function spreadsRequests(mapping: ModelMapping | undefined): boolean {
  return mapping?.distribution === "weighted" || mapping?.distribution === "round-robin"
}

/**
 * True when `model` is not a model id but a request to route: `"auto"` or the
 * name of an enabled alias, in any letter case. It belongs to no provider.
 */
export function isRoutingPlaceholderModel(
  model: string | undefined,
  modelMappings: readonly ModelMapping[] | undefined
): boolean {
  if (!model) return false
  return model.toLowerCase() === "auto" || findEnabledMapping(model, modelMappings) !== undefined
}

/**
 * Whether a saved choice is a request to route. A provider that offers a model
 * of the alias's name keeps it: that model was picked there by hand.
 */
export function isRoutedChoice(
  { model, providerId }: { model?: string; providerId?: string },
  settings: ProviderModelSources & { modelMappings?: readonly ModelMapping[] }
): boolean {
  if (!isRoutingPlaceholderModel(model, settings.modelMappings)) return false
  return !providerId || findProviderModel(providerId, model!, settings) === undefined
}

/** The first enabled mapping with that name, in any letter case. */
export function findEnabledMapping(
  alias: string,
  modelMappings: readonly ModelMapping[] | undefined
): ModelMapping | undefined {
  const name = alias.toLowerCase()
  return modelMappings?.find(
    (mapping) => mapping.enabled !== false && mapping.alias.toLowerCase() === name
  )
}

/**
 * Shuffle entries by weight so that higher-weight entries appear earlier
 * on average. Uses weighted random sampling without replacement.
 */
function weightedShuffle(entries: readonly ModelMappingEntry[]): ModelMappingEntry[] {
  if (entries.length <= 1) return [...entries]

  // Assign default weight of 1 to entries without explicit weights
  const pool = entries.map((e) => ({ entry: e, weight: e.weight ?? 1 }))
  const result: ModelMappingEntry[] = []

  while (pool.length > 0) {
    const totalWeight = pool.reduce((sum, p) => sum + p.weight, 0)
    if (totalWeight <= 0) {
      // All remaining have zero weight — append in order
      result.push(...pool.map((p) => p.entry))
      break
    }

    let rand = Math.random() * totalWeight
    let idx = 0
    for (let i = 0; i < pool.length; i++) {
      rand -= pool[i].weight
      if (rand <= 0) {
        idx = i
        break
      }
    }

    result.push(pool[idx].entry)
    pool.splice(idx, 1)
  }

  return result
}
