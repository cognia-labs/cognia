/**
 * Everything a host installs once so its routed turns run on live data: the
 * routing engine's adapters, the daily-budget mirror, and the tier aliases that
 * follow the user's providers.
 *
 * The desktop (`RoutingRuntimeInitializer`) and the headless brain (the
 * `routing-runtime` entry in `lib/headless/runtimes/initializers.ts`) both call
 * this and nothing else. The settings store has to be loaded and followed by the
 * host: until it is, the settings-backed reads here see no settings.
 */

import { setProviderRoutingRuntimeAdapters } from "@cognia/provider-routing/runtime-adapters"

import { ensureProviderSignIns, subscribeProviderSignIns } from "@/lib/ai/provider-availability"
import { buildRoutingRuntimeAdapters } from "@/lib/ai/routing/runtime-deps"
import { getTodaysCostByProvider, localDayString } from "@/lib/db/provider-cost-daily"
import { setBudgetMirrorSink } from "@/lib/usage/usage-ledger"
import { useSettingsStore } from "@/stores/settings"
import { useProviderCostMirrorStore } from "@/stores/settings/provider-cost-mirror-store"
import { loggers } from "@cognia/logging"

const log = loggers.ai.child("routing-runtime")

/**
 * Seed today's spend from the database. Without it budgets only count what this
 * process has spent. A row committed while the read runs is not in its answer,
 * so the read is taken again.
 */
export async function hydrateProviderCostMirror(): Promise<void> {
  const store = useProviderCostMirrorStore
  for (;;) {
    const before = store.getState().totalsByProvider
    const now = Date.now()
    const totals = await getTodaysCostByProvider(now)
    if (store.getState().totalsByProvider !== before) continue
    store.getState().hydrate(totals, localDayString(now))
    return
  }
}

/** Refresh the untouched tier aliases when a provider or a sign-in changes. */
function followProvidersForTierMappings(): () => void {
  const refresh = (): void => {
    const { loaded, loadFailed, refreshTierMappings } = useSettingsStore.getState()
    // After a failed load the store holds defaults, not the user's providers.
    if (!loaded || loadFailed) return
    refreshTierMappings().catch((error) => log.warn("Refreshing tier aliases failed", { error }))
  }
  type SettingsState = ReturnType<typeof useSettingsStore.getState>
  const providersOf = ({ settings, loaded }: SettingsState) =>
    [
      loaded,
      settings?.providerSettings,
      settings?.customProviders,
      settings?.defaultProvider,
    ] as const

  let seen = providersOf(useSettingsStore.getState())
  const onProviders = (): void => {
    refresh()
    void ensureProviderSignIns(seen[2])
  }
  const stopSettings = useSettingsStore.subscribe((state) => {
    const next = providersOf(state)
    if (next.every((value, index) => value === seen[index])) return
    seen = next
    if (state.loaded) onProviders()
  })
  const stopSignIns = subscribeProviderSignIns(refresh)
  if (seen[0]) onProviders()
  return () => {
    stopSettings()
    stopSignIns()
  }
}

export function installRoutingRuntime(): () => void {
  setProviderRoutingRuntimeAdapters(buildRoutingRuntimeAdapters())
  const stopMirror = setBudgetMirrorSink(({ providerId, day, providerTotalUsd }) =>
    useProviderCostMirrorStore.getState().reconcileProvider(providerId, day, providerTotalUsd)
  )
  hydrateProviderCostMirror().catch((error) =>
    log.warn("Reading today's provider spend failed", { error })
  )
  const stopTiers = followProvidersForTierMappings()
  return () => {
    stopTiers()
    stopMirror()
  }
}
