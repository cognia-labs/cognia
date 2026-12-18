"use client"

/**
 * The latest runs of a plugin's scheduled tasks and how they ended, for the
 * plugin detail Data tab. A live query over the scheduler tables, so a run
 * appears as it starts and updates as it finishes.
 */

import { useLiveQuery } from "dexie-react-hooks"

import {
  getPluginScheduledRunHealth,
  type PluginScheduledRunHealth,
} from "@/lib/plugin/telemetry/scheduled-run-health"

export interface PluginScheduledRunHealthState {
  /** `null` while loading, or when no plugin is given. */
  health: PluginScheduledRunHealth | null
  loading: boolean
}

export function usePluginScheduledRunHealth(
  pluginId: string | null | undefined,
  limit: number = 10
): PluginScheduledRunHealthState {
  const health = useLiveQuery(
    () => (pluginId ? getPluginScheduledRunHealth(pluginId, limit) : null),
    [pluginId, limit]
  )
  if (!pluginId) return { health: null, loading: false }
  const current = health && health.pluginId === pluginId ? health : null
  return { health: current, loading: current === null }
}
