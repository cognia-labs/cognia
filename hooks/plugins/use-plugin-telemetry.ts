"use client"

/**
 * A plugin's telemetry for one window (`24h` | `7d` | `30d`), for the plugin
 * detail Data tab: the call series, totals with latency percentiles and the
 * previous window's volume, and the busiest handlers.
 *
 * A live query over `pluginTelemetry`, so the numbers move when the recorder
 * flushes; it also re-reads at every hour boundary, because the window slides
 * with the clock even when nothing is written.
 */

import { useEffect, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import {
  getPluginTelemetry,
  type PluginTelemetryRange,
  type PluginTelemetrySummary,
} from "@/lib/plugin/telemetry/query"

const HOUR_MS = 60 * 60 * 1000

export interface PluginTelemetryState {
  /** `null` while loading, or when no plugin is given. */
  summary: PluginTelemetrySummary | null
  loading: boolean
}

/** A counter that ticks at each wall-clock hour boundary while mounted. */
export function useHourTick(): number {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const arm = () => {
      const delay = HOUR_MS - (Date.now() % HOUR_MS) + 50
      timer = setTimeout(() => {
        setTick((value) => value + 1)
        arm()
      }, delay)
    }
    arm()
    return () => clearTimeout(timer)
  }, [])
  return tick
}

export function usePluginTelemetry(
  pluginId: string | null | undefined,
  range: PluginTelemetryRange
): PluginTelemetryState {
  const tick = useHourTick()
  const summary = useLiveQuery(
    () => (pluginId ? getPluginTelemetry(pluginId, range) : null),
    [pluginId, range, tick]
  )
  if (!pluginId) return { summary: null, loading: false }
  // A result for the previous plugin or range is stale until the new one lands.
  const current =
    summary && summary.pluginId === pluginId && summary.range === range ? summary : null
  return { summary: current, loading: current === null }
}
