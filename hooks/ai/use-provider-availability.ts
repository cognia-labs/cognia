"use client"

import { useEffect, useMemo, useSyncExternalStore } from "react"

import { useCredentialSettings, useSettingsLoaded } from "@/hooks/ai/use-model-settings"
import { useRemoteHostKeyedProviders } from "@/hooks/remote-host/use-remote-host-keyed-providers"
import {
  resolveDerivedDefault,
  type DerivedDefault,
  type ProviderAvailabilityContext,
} from "@/lib/ai/model-options"
import {
  ensureProviderSignIns,
  getProviderSignIns,
  subscribeProviderSignIns,
} from "@/lib/ai/provider-availability"
import { ccswitchApiKeyEnv } from "@/lib/ai/providers/ccswitch-relay-env"
import {
  getProviderCatalogRevision,
  subscribeProviderCatalog,
} from "@cognia/provider-core/providers/catalog-revision"

/** Re-renders when a synced or discovered model catalog changes. */
export function useProviderCatalogRevision(): number {
  return useSyncExternalStore(
    subscribeProviderCatalog,
    getProviderCatalogRevision,
    getProviderCatalogRevision
  )
}

/**
 * What decides which providers can run here. `ask` has the native host queried
 * for sign-ins nobody has asked about yet.
 */
export function useProviderAvailabilityContext(ask: boolean): ProviderAvailabilityContext {
  const settings = useCredentialSettings()
  const { providerSettings, customProviders } = settings
  const ccSwitchKeyed = ccswitchApiKeyEnv(settings) !== null
  const loaded = useSettingsLoaded()
  const hostKeyed = useRemoteHostKeyedProviders()
  const answers = useSyncExternalStore(
    subscribeProviderSignIns,
    getProviderSignIns,
    getProviderSignIns
  )
  // No provider "needs setup" before the settings that may hold its key arrive.
  const signIns = loaded ? answers : undefined
  useEffect(() => {
    if (ask) void ensureProviderSignIns(customProviders)
  }, [ask, customProviders])
  return useMemo(
    () => ({ providerSettings, customProviders, hostKeyed, signIns, ccSwitchKeyed }),
    [providerSettings, customProviders, hostKeyed, signIns, ccSwitchKeyed]
  )
}

/** What an unset default model means on this device, kept current. */
export function useDerivedDefault(ask: boolean): DerivedDefault {
  const context = useProviderAvailabilityContext(ask)
  const revision = useProviderCatalogRevision()
  return useMemo(
    () => resolveDerivedDefault(context),
    // The catalog is read inside, outside React's view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [context, revision]
  )
}
