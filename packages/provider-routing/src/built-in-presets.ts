import type { ModelMapping } from "@cognia/provider-types/model-mapping"
import type { BuiltInPresetId, RoutingPreset } from "@cognia/provider-types/routing-presets"

import { tierEntries } from "./default-mappings"
import { ROUTING_TIERS, type RoutingTier, type TierRankingInput } from "./tier-ranking"

function mappingTemplate(alias: RoutingTier): Omit<ModelMapping, "id" | "createdAt" | "updatedAt"> {
  return {
    alias,
    providers: [],
    distribution: "priority",
    enabled: true,
    isDefault: true,
    ...(alias === "coding" ? { parameterDefaults: { temperature: 0.1 } } : {}),
  }
}

/**
 * A preset sets only what it is about. Provider budgets and limits belong to
 * the user and are not part of any preset.
 */
function preset(
  builtInId: BuiltInPresetId,
  name: string,
  description: string,
  strategy: RoutingPreset["strategy"],
  icon: string,
  maxFallbackAttempts: number
): RoutingPreset {
  return {
    id: `preset-${builtInId}`,
    builtInId,
    name,
    description,
    strategy,
    icon,
    isBuiltIn: true,
    mappings: ROUTING_TIERS.map(mappingTemplate),
    routingConfig: { strategy, maxFallbackAttempts },
  }
}

export const BUDGET_PRESET = preset(
  "budget",
  "Budget Mode",
  "Minimize cost while preserving required capabilities.",
  "cost",
  "piggy-bank",
  3
)

export const PERFORMANCE_PRESET = preset(
  "performance",
  "Performance Mode",
  "Prefer the strongest active models that satisfy each capability policy.",
  "quality",
  "zap",
  2
)

export const RELIABILITY_PRESET = preset(
  "reliability",
  "Reliability Mode",
  "Keep a wider fallback chain for each tier.",
  "balanced",
  "shield",
  5
)

export const BUILT_IN_PRESETS: RoutingPreset[] = [
  BUDGET_PRESET,
  PERFORMANCE_PRESET,
  RELIABILITY_PRESET,
]

export function getBuiltInPreset(id: BuiltInPresetId): RoutingPreset | undefined {
  return BUILT_IN_PRESETS.find((item) => item.builtInId === id)
}

const ENTRY_LIMITS: Record<BuiltInPresetId, number | undefined> = {
  budget: 4,
  performance: 3,
  reliability: undefined,
}

/** The preset with its tiers filled from the models the user's providers offer. */
export function adaptPresetToProviders(
  value: RoutingPreset,
  input: TierRankingInput
): RoutingPreset {
  const limit = value.builtInId && ENTRY_LIMITS[value.builtInId]
  return {
    ...value,
    mappings: value.mappings
      .map((template) => ({
        ...template,
        providers: tierEntries(template.alias as RoutingTier, input, limit),
      }))
      .filter((mapping) => mapping.providers.length > 0),
  }
}
