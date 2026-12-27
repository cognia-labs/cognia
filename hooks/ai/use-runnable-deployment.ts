"use client"

import { useCallback } from "react"
import { isOverPriceLimit } from "@cognia/provider-routing/alias-resolver"
import { isSiwcRoutingProvider, routingPrice } from "@cognia/provider-routing/build-preview-engine"
import { isModelTurnedOff } from "@cognia/provider-routing/provider-model-catalog"
import { isProviderUsable, resolveProviderState } from "@cognia/provider-routing/provider-state"
import type { ModelMappingEntry } from "@cognia/provider-types/model-mapping"

import { useModelSelectionSettings } from "@/hooks/ai/use-model-settings"
import { useProviderAvailabilityContext } from "@/hooks/ai/use-provider-availability"
import { useRefusedCredentials } from "@/hooks/ai/use-refused-credentials"
import { resolveProviderAvailability } from "@/lib/ai/model-options"
import { mayCogniaPickProvider } from "@/lib/ai/routing/data-policy"
import { withRemoteHostKeyedProviders } from "@/lib/host-secrets/remote-host-keys"

/** Why routing passes over a model nobody named for the request. */
export type DeploymentProblem =
  /** No provider of that name on this device. */
  | "missing"
  | "disabled"
  /** No key or sign-in, neither here nor held by the paired Host. */
  | "needsSetup"
  /** The provider no longer takes its key or sign-in. */
  | "refused"
  /** A ChatGPT plan answers only a request that names it. */
  | "namedOnly"
  | "keptOut"
  | "modelOff"
  | "overPrice"

/**
 * What keeps routing from sending a request to a model nobody named for it (an
 * entry of an alias), by the same rules the routing engine applies, or null. A
 * provider that is failing or slow right now is none of them: it recovers
 * without the user changing anything.
 */
export function useDeploymentProblem(): (entry: ModelMappingEntry) => DeploymentProblem | null {
  const saved = useModelSelectionSettings()
  const context = useProviderAvailabilityContext(true)
  const isRefused = useRefusedCredentials()
  return useCallback(
    (entry) => {
      const { providerId, modelId } = entry
      const settings = {
        ...saved,
        providerSettings: withRemoteHostKeyedProviders(saved.providerSettings, context.hostKeyed),
      }
      const state = resolveProviderState(
        providerId,
        settings,
        (id) => resolveProviderAvailability(id, context).status
      )
      if (state === "missing" || state === "disabled") return state
      if (isSiwcRoutingProvider(settings, providerId)) return "namedOnly"
      if (!mayCogniaPickProvider(providerId, settings)) return "keptOut"
      if (isModelTurnedOff(providerId, modelId, settings)) return "modelOff"
      if (!isProviderUsable(state)) return "needsSetup"
      if (isRefused(providerId)) return "refused"
      return isOverPriceLimit(entry, routingPrice(settings)(providerId, modelId))
        ? "overPrice"
        : null
    },
    [saved, context, isRefused]
  )
}

/** Whether routing may send a request to a model nobody named for it. */
export function useRunnableDeployment(): (entry: ModelMappingEntry) => boolean {
  const problemOf = useDeploymentProblem()
  return useCallback((entry) => problemOf(entry) === null, [problemOf])
}
