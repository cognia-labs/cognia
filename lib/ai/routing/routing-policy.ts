/** The user's routing settings, in the form a routing request takes. */

import type { AppSettings } from "@cognia/agent-config-types"
import type { RoutingRequest } from "@cognia/provider-types/auto-router"
import type { ModelMappingEntry } from "@cognia/provider-types/model-mapping"
import { isRoutingPlaceholderModel } from "@cognia/provider-routing/alias-resolver"
import { resolveAppDefaultModel } from "@/lib/ai/app-default-model"
import { resolveModelForBuiltInProvider } from "@/lib/ai/model-options"

type RoutingSettings = Pick<
  AppSettings,
  | "autoRouting"
  | "routingConfig"
  | "defaultModel"
  | "defaultProvider"
  | "modelMappings"
  | "providerSettings"
  | "customProviders"
>

/**
 * Where Auto goes when no tier has a candidate left: the fallback tier the user
 * chose, then the fallback provider's default model, then the app default.
 */
function autoFallback(settings: RoutingSettings): NonNullable<RoutingRequest["autoFallback"]> {
  const appDefault = resolveAppDefaultModel(settings)
  const targets = [
    { provider: settings.autoRouting?.fallbackProvider, model: undefined },
    {
      provider: appDefault.provider,
      // `auto` and an alias are saved here too, and no provider serves either.
      model: isRoutingPlaceholderModel(appDefault.model, settings.modelMappings)
        ? undefined
        : appDefault.model,
    },
  ]
  const entries: ModelMappingEntry[] = []
  for (const { provider, model } of targets) {
    const modelId = resolveModelForBuiltInProvider(
      provider,
      model,
      settings.providerSettings,
      settings.customProviders
    )
    if (provider && modelId) entries.push({ providerId: provider, modelId })
  }
  return { alias: settings.autoRouting?.fallbackTier, entries }
}

/**
 * Every caller of the routing engine spreads this into its request. The engine
 * reads no settings itself, so what is missing here does not apply.
 */
export function routingPolicy(
  settings: RoutingSettings
): Pick<
  RoutingRequest,
  | "strategy"
  | "candidateAliases"
  | "categoryAliases"
  | "thresholds"
  | "dataPolicy"
  | "providerPreference"
  | "maxCostPerRequestUsd"
  | "judge"
  | "autoFallback"
> {
  const { autoRouting, routingConfig } = settings
  return {
    strategy: routingConfig?.strategy,
    candidateAliases: autoRouting?.candidateAliases,
    categoryAliases: autoRouting?.categoryAliases,
    thresholds: autoRouting?.thresholds,
    dataPolicy: autoRouting?.dataPolicy,
    providerPreference: {
      preferred: autoRouting?.preferredProviders,
      excluded: autoRouting?.excludedProviders,
    },
    // Stored in cents.
    maxCostPerRequestUsd:
      autoRouting?.maxCostPerRequest === undefined
        ? undefined
        : autoRouting.maxCostPerRequest / 100,
    judge: autoRouting?.judge,
    autoFallback: autoFallback(settings),
  }
}
