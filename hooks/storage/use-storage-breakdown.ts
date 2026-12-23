"use client"

// Per-category storage stats + health for the Overview tab. Distinct from
// `hooks/data/use-storage-stats.ts` which returns live-queried row counts;
// this one walks every Dexie table once to compute the size breakdown that
// the visual bar / health-status cards consume.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { StorageManager, gradeStorageHealth } from "@/lib/storage"
import type { StorageHealth, StorageStats } from "@/lib/storage"

export interface UseStorageBreakdownOptions {
  /** Auto-refresh cadence in ms. `0` (default) disables polling. */
  refreshInterval?: number
}

export interface UseStorageBreakdownReturn {
  stats: StorageStats | null
  health: StorageHealth | null
  isLoading: boolean
  error: Error | null
  /** Measure again. Polling, unlike this, may answer from the shared cache. */
  refresh: () => Promise<void>
  formatBytes: (bytes: number) => string
}

export function useStorageBreakdown(
  options: UseStorageBreakdownOptions = {}
): UseStorageBreakdownReturn {
  const { refreshInterval = 0 } = options
  const [stats, setStats] = useState<StorageStats | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<Error | null>(null)
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // Reads overlap (mount, polling, a manual refresh): only the latest one
  // started may publish, so a slow old walk never replaces a newer one.
  const latest = useRef(0)

  const read = useCallback((options?: { force: boolean }): Promise<void> => {
    const id = ++latest.current
    return StorageManager.getStats(options)
      .then((next) => {
        if (id !== latest.current) return
        setStats(next)
        setError(null)
        setIsLoading(false)
      })
      .catch((err: unknown) => {
        if (id !== latest.current) return
        setError(err instanceof Error ? err : new Error(String(err)))
        setIsLoading(false)
      })
  }, [])

  // `isLoading` covers only the first read: later ones keep the previous data
  // on screen underneath.
  const refresh = useCallback(() => read({ force: true }), [read])

  useEffect(() => {
    void read()
    return () => {
      latest.current += 1
    }
  }, [read])

  useEffect(() => {
    if (refreshInterval <= 0) return
    intervalRef.current = setInterval(() => {
      if (document.visibilityState === "visible") void read()
    }, refreshInterval)
    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current)
      intervalRef.current = null
    }
  }, [refreshInterval, read])

  const health = useMemo(() => (stats ? gradeStorageHealth(stats.total) : null), [stats])

  return {
    stats,
    health,
    isLoading,
    error,
    refresh,
    formatBytes: StorageManager.formatBytes,
  }
}
