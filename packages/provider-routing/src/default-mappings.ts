/**
 * The tier aliases (`fast`, `balanced`, …) Cognia manages for the user, filled
 * from the models their providers offer. No model id is written down here; see
 * `tier-ranking.ts` for how the order comes about.
 */

import { nanoid } from "nanoid"
import type { ModelMapping, ModelMappingEntry } from "@cognia/provider-types/model-mapping"
import { isAutoCandidate } from "./provider-model-catalog"
import {
  rankModelsForTier,
  ROUTING_TIERS,
  type RoutingTier,
  type TierRankingInput,
} from "./tier-ranking"

const MAX_TIER_ENTRIES = 8

/** The best models of one tier, as alias entries. */
export function tierEntries(
  tier: RoutingTier,
  input: TierRankingInput,
  limit = MAX_TIER_ENTRIES
): ModelMappingEntry[] {
  return rankModelsForTier(tier, input)
    .filter((model) => isAutoCandidate(model, input.sources))
    .slice(0, limit)
    .map(({ providerId, modelId }) => ({ providerId, modelId }))
}

export function generateDefaultMappings(input: TierRankingInput): ModelMapping[] {
  const now = Date.now()
  return ROUTING_TIERS.map((alias) => ({
    id: nanoid(),
    alias,
    providers: tierEntries(alias, input),
    distribution: "priority" as const,
    enabled: true,
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  })).filter((mapping) => mapping.providers.length > 0)
}

/** Whether Cognia still keeps this tier: an edit moves `updatedAt` away from `createdAt`. */
export function isUntouchedTier({
  isDefault,
  createdAt,
  updatedAt,
}: Pick<ModelMapping, "isDefault" | "createdAt" | "updatedAt">): boolean {
  return isDefault === true && updatedAt === createdAt
}

/**
 * `mappings` with the untouched default tiers filled again from the current
 * providers, or the same array when nothing changes.
 *
 * A default tier follows the providers until the user edits it. A tier the user
 * deleted is not brought back. One nothing can fill any more is left empty and fills again with the
 * providers: its old entries would run a model the user turned off.
 */
export function refreshDefaultMappings(
  mappings: ModelMapping[],
  input: TierRankingInput
): ModelMapping[] {
  let changed = false
  const next = mappings.map((mapping) => {
    const tier = ROUTING_TIERS.find((candidate) => candidate === mapping.alias)
    if (!tier || !isUntouchedTier(mapping)) return mapping
    const providers = tierEntries(tier, input)
    const same =
      providers.length === mapping.providers.length &&
      providers.every(
        (entry, index) =>
          entry.providerId === mapping.providers[index].providerId &&
          entry.modelId === mapping.providers[index].modelId
      )
    if (same) return mapping
    changed = true
    return { ...mapping, providers }
  })
  return changed ? next : mappings
}
