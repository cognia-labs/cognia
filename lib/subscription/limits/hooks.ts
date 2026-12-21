"use client"

// React hooks for the unified limits/usage surface. `useProviderLimits` reads
// the latest stored snapshot live (Dexie) and exposes a manual `refresh()` that
// runs the query runner and persists the result — the desktop Usage tab's
// per-provider card. `useAllConfiguredLimits` aggregates across every account
// for a multi-provider overview. Both degrade gracefully outside Tauri.

import { useCallback, useEffect, useRef, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { loggers } from "@cognia/logging"
import { isTauri } from "@/lib/tauri"
import { reportSecretStoreFailure } from "@/lib/credentials/secret-store-readiness"
import { getDb } from "@/lib/db/schema"
import { useSettingsStore } from "@/stores/settings"

import { queryAccountLimitsCoalesced } from "./coalesce"
import { queryAllConfiguredLimits } from "./aggregate"
import { isLimitsQueryEnabled, setLimitsQueryEnabled } from "./policy"
import { recordLimitsSnapshot } from "./store"

import type {
  ProviderId,
  ProviderLimits,
  ProviderLimitsRow,
} from "@cognia/plugin-contract/types/subscription/index"

export interface UseProviderLimitsResult {
  /** Latest persisted snapshot for the account, or `null` when none yet. */
  snapshot: ProviderLimitsRow | null
  /** True while a manual refresh is in flight. */
  refreshing: boolean
  /** `true` when no source matched the account on the last refresh. */
  unavailable: boolean
  /** False until this exact provider account opts into outbound quota requests. */
  queryEnabled: boolean
  /** Persist this exact account's outbound quota-query permission. */
  setQueryEnabled: (enabled: boolean) => Promise<void>
  /**
   * Run the query runner + persist the result. No-op outside Tauri. Automatic
   * callers omit `force` so they share the coalescer's throttle; an explicit
   * user "Refresh" passes `{ force: true }` to bypass it.
   */
  refresh: (options?: { force?: boolean }) => Promise<void>
}

/**
 * Live latest-snapshot + manual refresh for one subscription account. The
 * snapshot is read reactively from `providerLimits` so a refresh (or one from
 * another mounted card) updates every consumer. A `null` runner result means no
 * source applied (`unavailable`); a snapshot with `error` means the query failed.
 */
export function useProviderLimits(
  provider: ProviderId,
  providerAccountId: string
): UseProviderLimitsResult {
  const enabledAccounts = useSettingsStore((state) => state.settings?.limitsQueryEnabledAccounts)
  const saveSettings = useSettingsStore((state) => state.save)
  const queryEnabled = isLimitsQueryEnabled(enabledAccounts, provider, providerAccountId)
  const scopeKey = `${provider}:${providerAccountId}`
  const [refreshingFor, setRefreshingFor] = useState<string | null>(null)
  const [unavailableFor, setUnavailableFor] = useState<string | null>(null)
  const activeSeqRef = useRef(0)

  useEffect(() => {
    activeSeqRef.current += 1
    return () => {
      activeSeqRef.current += 1
    }
  }, [scopeKey])

  const refreshing = refreshingFor === scopeKey
  const unavailable = unavailableFor === scopeKey

  const snapshot =
    useLiveQuery(async () => {
      if (!providerAccountId) return null
      let newest: ProviderLimitsRow | null = null
      await getDb()
        .providerLimits.where("[provider+accountId]")
        .equals([provider, providerAccountId])
        .each((r) => {
          if (!newest || r.fetchedAt > newest.fetchedAt) newest = r
        })
      return newest
    }, [provider, providerAccountId]) ?? null

  const refresh = useCallback(
    async (options?: { force?: boolean }) => {
      if (!isTauri() || !queryEnabled) return
      const seq = ++activeSeqRef.current
      setRefreshingFor(scopeKey)
      try {
        const result = await queryAccountLimitsCoalesced(provider, providerAccountId, {
          force: options?.force,
        })
        if (result === null) {
          if (activeSeqRef.current === seq) setUnavailableFor(scopeKey)
          return
        }
        if (activeSeqRef.current === seq) {
          setUnavailableFor((cur) => (cur === scopeKey ? null : cur))
        }
        await recordLimitsSnapshot(result)
      } finally {
        setRefreshingFor((cur) => (cur === scopeKey ? null : cur))
      }
    },
    [provider, providerAccountId, queryEnabled, scopeKey]
  )

  const setQueryEnabledForAccount = useCallback(
    async (enabled: boolean) => {
      if (!providerAccountId) return
      await saveSettings({
        limitsQueryEnabledAccounts: setLimitsQueryEnabled(
          enabledAccounts,
          provider,
          providerAccountId,
          enabled
        ),
      })
    },
    [providerAccountId, enabledAccounts, provider, saveSettings]
  )

  return {
    snapshot,
    refreshing,
    unavailable,
    queryEnabled,
    setQueryEnabled: setQueryEnabledForAccount,
    refresh,
  }
}

export interface UseAllConfiguredLimitsResult {
  /** Latest aggregated snapshots, active account first. */
  snapshots: ProviderLimits[]
  refreshing: boolean
  refresh: () => Promise<void>
}

/**
 * Aggregate the unified limits across every configured account. `refresh()`
 * runs `queryAllConfiguredLimits` (pinning `activeProvider` first), persists
 * each snapshot, and exposes the in-memory result. No-op outside Tauri.
 */
export function useAllConfiguredLimits(activeProvider?: ProviderId): UseAllConfiguredLimitsResult {
  const enabledAccounts = useSettingsStore((state) => state.settings?.limitsQueryEnabledAccounts)
  const [snapshots, setSnapshots] = useState<ProviderLimits[]>([])
  const [refreshing, setRefreshing] = useState(false)

  const refresh = useCallback(async () => {
    if (!isTauri()) return
    setRefreshing(true)
    try {
      const all = await queryAllConfiguredLimits({
        activeProvider,
        // Read the custom-source list live so a freshly-added source is included.
        listCustomSources: () => useSettingsStore.getState().settings?.customLimitsSources ?? [],
        // Funnel every per-account query through the shared coalescer so the
        // status bar + tray + settings tabs don't stampede the rate-limited
        // usage endpoints (they all fire refresh on mount and on every
        // subscription-changed event).
        runAccount: (provider, providerAccountId) =>
          isLimitsQueryEnabled(enabledAccounts, provider, providerAccountId)
            ? queryAccountLimitsCoalesced(provider, providerAccountId)
            : Promise.resolve(null),
      })
      setSnapshots(all)
      for (const snap of all) {
        await recordLimitsSnapshot(snap)
      }
    } catch (error) {
      // Every automatic caller (status bar, tray, palette, composer) fires
      // `void refresh()`, so a rejection here escaped as one unhandled promise
      // rejection per mounted instance. A locked secret store is reported once
      // centrally; the subscription initializer re-runs after the unlock and
      // its change notification re-fires every mounted refresh.
      if (!reportSecretStoreFailure(error, "subscription.limits")) {
        loggers.store.warn("Configured limits refresh failed", {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    } finally {
      setRefreshing(false)
    }
  }, [activeProvider, enabledAccounts])

  return { snapshots, refreshing, refresh }
}
