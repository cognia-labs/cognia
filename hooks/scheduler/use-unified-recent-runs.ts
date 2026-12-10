"use client"

import { useEffect, useState } from "react"
import {
  getSchedulerSourceRegistry,
  type SchedulerSourceRegistry,
} from "@/lib/scheduler/sources/registry"
import type { ScheduledItemKind } from "@/types/scheduler/unified"
import type { UnifiedExecutionRun } from "@/types/scheduler/unified-runs"

export interface UseUnifiedRecentRunsOptions {
  limit?: number
  /**
   * When set, return ONLY runs started at or after this Unix ms timestamp so
   * windowed dashboards do not drop older failures behind a flat cap (WTA-07).
   */
  since?: number
  /**
   * Minimum time-window floor combined with `limit`: guarantees EVERY run
   * started at or after `coverSince` is loaded (no 200-row truncation inside
   * the window) while ALSO retaining the newest `limit` runs older than
   * `coverSince` so infrequent/monthly schedules keep their recent history.
   */
  coverSince?: number
  filterKind?: ScheduledItemKind
  filterItemId?: string
  registry?: SchedulerSourceRegistry
}

export interface UseUnifiedRecentRunsResult {
  runs: UnifiedExecutionRun[]
  isLoading: boolean
}

const DEFAULT_LIMIT = 20
const WINDOWED_FALLBACK_LIMIT = 10_000
export const RECENT_RUN_REFRESH_INTERVAL_MS = 5_000

export async function loadUnifiedRecentRuns(
  registry: SchedulerSourceRegistry,
  options: Omit<UseUnifiedRecentRunsOptions, "registry"> = {}
): Promise<UnifiedExecutionRun[]> {
  const since = options.since
  const coverSince = since === undefined ? options.coverSince : undefined
  const hasExplicitLimit = options.limit !== undefined && options.limit > 0
  const requestLimit = hasExplicitLimit
    ? options.limit!
    : since !== undefined
      ? WINDOWED_FALLBACK_LIMIT
      : DEFAULT_LIMIT
  const sources = registry.listAllSources().filter((source) => source.listRuns)
  const settled = await Promise.allSettled(
    sources.map(async (source) => {
      if (since !== undefined) {
        return source.listRuns!(requestLimit, { since })
      }
      if (coverSince !== undefined) {
        const [recent, windowed] = await Promise.all([
          source.listRuns!(requestLimit),
          source.listRuns!(WINDOWED_FALLBACK_LIMIT, { since: coverSince }),
        ])
        const byId = new Map<string, UnifiedExecutionRun>()
        for (const run of recent) byId.set(run.unifiedId, run)
        for (const run of windowed) byId.set(run.unifiedId, run)
        return Array.from(byId.values())
      }
      return source.listRuns!(requestLimit)
    })
  )
  const batches = settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []))

  let runs = batches.flat().sort((a, b) => b.startedAt - a.startedAt)
  if (since !== undefined) {
    runs = runs.filter((run) => run.startedAt >= since)
  }
  if (options.filterKind) runs = runs.filter((run) => run.kind === options.filterKind)
  if (options.filterItemId) {
    runs = runs.filter((run) => run.itemUnifiedId === options.filterItemId)
  }
  if (coverSince !== undefined) {
    const insideWindow = runs.filter((run) => run.startedAt >= coverSince)
    const older = runs.filter((run) => run.startedAt < coverSince).slice(0, requestLimit)
    return [...insideWindow, ...older]
  }
  return since !== undefined && !hasExplicitLimit ? runs : runs.slice(0, requestLimit)
}

export function useUnifiedRecentRuns(
  options: UseUnifiedRecentRunsOptions = {}
): UseUnifiedRecentRunsResult {
  const [result, setResult] = useState<UseUnifiedRecentRunsResult>({ runs: [], isLoading: true })
  const registry = options.registry ?? getSchedulerSourceRegistry()
  const limit = options.limit
  const since = options.since
  const coverSince = options.coverSince
  const filterKind = options.filterKind
  const filterItemId = options.filterItemId

  useEffect(() => {
    let cancelled = false
    const refresh = () => {
      void loadUnifiedRecentRuns(registry, {
        limit,
        since,
        coverSince,
        filterKind,
        filterItemId,
      }).then((runs) => {
        if (!cancelled) setResult({ runs, isLoading: false })
      })
    }
    refresh()
    const timer = setInterval(refresh, RECENT_RUN_REFRESH_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [registry, limit, since, coverSince, filterKind, filterItemId])

  return result
}

export {
  toUnifiedFromAudit,
  toUnifiedFromBackupHistory,
  toUnifiedFromTaskExecution,
  toUnifiedFromWorkflowRun,
} from "@/lib/scheduler/sources/run-mappers"
