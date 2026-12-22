"use client"

/**
 * What a plugin keeps in this account's database — its declared tables and
 * the host's rows about it — for the plugin detail Data tab's storage
 * composition. A live query: it re-estimates when any table it read changes.
 */

import { useLiveQuery } from "dexie-react-hooks"

import {
  estimatePluginStorage,
  type PluginStorageEstimate,
} from "@/lib/plugin/telemetry/storage-estimate"

export interface PluginStorageEstimateState {
  /** `null` while loading, or when no plugin is given. */
  estimate: PluginStorageEstimate | null
  loading: boolean
}

export function usePluginStorageEstimate(
  pluginId: string | null | undefined
): PluginStorageEstimateState {
  // The querier must be an `async` function: Dexie only keeps its observation
  // zone across native awaits for one, and reads made after the zone is lost
  // never trigger a re-run.
  const estimate = useLiveQuery(
    async () => (pluginId ? estimatePluginStorage(pluginId) : null),
    [pluginId]
  )
  if (!pluginId) return { estimate: null, loading: false }
  const current = estimate && estimate.pluginId === pluginId ? estimate : null
  return { estimate: current, loading: current === null }
}
