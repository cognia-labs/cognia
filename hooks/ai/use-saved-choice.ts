import { useMemo } from "react"
import { findEnabledMapping, isRoutedChoice } from "@cognia/provider-routing/alias-resolver"
import {
  findProviderModel,
  findProviderOffering,
  listEnabledProviderIds,
  providerDisplayName,
} from "@cognia/provider-routing/provider-model-catalog"

import { useModelSelectionSettings, useSettingsLoaded } from "@/hooks/ai/use-model-settings"
import { useProviderCatalogRevision } from "@/hooks/ai/use-provider-availability"
import { useRunnableDeployment } from "@/hooks/ai/use-runnable-deployment"
import { useRemoteHostKeyedProviders } from "@/hooks/remote-host/use-remote-host-keyed-providers"
import { withRemoteHostKeyedProviders } from "@/lib/host-secrets/remote-host-keys"

export type SavedChoiceProblem =
  /** Another device may have it: agents sync and custom providers do not. */
  | { key: "providerUnavailable"; provider: string }
  | { key: "modelNotListed"; provider: string }
  /**
   * Saved without a provider, and no provider here has it. It may have been an
   * alias or a model; nothing stored tells which.
   */
  | { key: "nothingOffersIt" }
  | { key: "aliasCannotRun" }
  | { key: "autoIsOff" }

/** What a saved choice means today: whether routing picks its provider, and what is wrong. */
export function useSavedChoice({
  provider,
  model,
  offersRouting,
}: {
  provider: string | undefined
  model: string | undefined
  offersRouting: boolean
}): { autoOn: boolean; routed: boolean; problem?: SavedChoiceProblem } {
  const { providerSettings, customProviders, modelMappings, autoRouting } =
    useModelSelectionSettings()
  const loaded = useSettingsLoaded()
  const hostKeyed = useRemoteHostKeyedProviders()
  const revision = useProviderCatalogRevision()
  const canRun = useRunnableDeployment()
  const autoOn = offersRouting && autoRouting?.enabled === true
  return useMemo(() => {
    // The providers the list beside it offers, with those only the Host has a key for.
    const sources = {
      providerSettings: withRemoteHostKeyedProviders(providerSettings, hostKeyed),
      customProviders,
    }
    const mappings = offersRouting ? modelMappings : undefined
    const routed = isRoutedChoice(
      { model, providerId: provider },
      { ...sources, modelMappings: mappings }
    )
    const problem = ((): SavedChoiceProblem | undefined => {
      if (!loaded) return undefined
      if (routed && model) {
        if (model === "auto") return offersRouting && !autoOn ? { key: "autoIsOff" } : undefined
        return findEnabledMapping(model, mappings)?.providers.some(canRun)
          ? undefined
          : { key: "aliasCannotRun" }
      }
      if (provider) {
        const name = providerDisplayName(provider, sources)
        if (!listEnabledProviderIds(sources).includes(provider)) {
          return { key: "providerUnavailable", provider: name }
        }
        return !model || findProviderModel(provider, model, sources)
          ? undefined
          : { key: "modelNotListed", provider: name }
      }
      return model && offersRouting && !findProviderOffering(model, [], sources)
        ? { key: "nothingOffersIt" }
        : undefined
    })()
    return { autoOn, routed, problem }
    // The catalog is read inside, outside React's view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    provider,
    model,
    offersRouting,
    autoOn,
    loaded,
    modelMappings,
    providerSettings,
    customProviders,
    hostKeyed,
    canRun,
    revision,
  ])
}
