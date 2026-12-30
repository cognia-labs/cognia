"use client"

/**
 * Aggregates every registered `ScheduledItemSource` into one
 * `UnifiedScheduledItem[]` for the scheduler page list view.
 *
 * Sources push to the hook through `subscribe(observer)`; the hook keeps the
 * latest snapshot per source and re-emits a merged + sorted list whenever any
 * source updates. The merge is stable thanks to `compareUnifiedItems`.
 *
 * If a source is missing (unregistered or throws on subscribe), the hook
 * treats it as "no items from that source" rather than failing the whole
 * list. Errors are surfaced through the returned `errors` map for the UI to
 * decide whether to render a per-source warning chip.
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  compareUnifiedItems,
  type ScheduledItemKind,
  type UnifiedScheduledItem,
} from "@/types/scheduler/unified"
import {
  getSchedulerSourceRegistry,
  type SchedulerSourceRegistry,
} from "@/lib/scheduler/sources/registry"
import { deriveUnifiedStatistics, type UnifiedStatistics } from "@/lib/scheduler/unified-filter"

export interface UseUnifiedItemsResult {
  isLoading: boolean
  items: UnifiedScheduledItem[]
  /** Per-source error (if a source's subscribe stream errored). */
  errors: Partial<Record<ScheduledItemKind, unknown>>
  updatedAt: Partial<Record<ScheduledItemKind, number>>
  refresh: () => void
  /** Counts per kind, derived for filter chips / dashboard strip. */
  countsByKind: Record<ScheduledItemKind, number>
  /** Active counts per kind. */
  activeCountsByKind: Record<ScheduledItemKind, number>
  /**
   * Headline readings over the *same* merged list the page renders — the
   * overview used to compute these from the app-only store, so it announced
   * "2 tasks" above a list of 4. See `lib/scheduler/unified-filter.ts`.
   */
  statistics: UnifiedStatistics
}

export interface UseUnifiedItemsOptions {
  /** Override the registry (tests inject a stub registry). */
  registry?: SchedulerSourceRegistry
}

export function useUnifiedScheduledItems(
  options: UseUnifiedItemsOptions = {}
): UseUnifiedItemsResult {
  const registry = options.registry ?? getSchedulerSourceRegistry()
  const [generation, setGeneration] = useState(0)
  const refresh = useCallback(() => setGeneration((n) => n + 1), [])
  const [snapshots, setSnapshots] = useState<
    Partial<
      Record<
        ScheduledItemKind,
        {
          generation: number
          rows: UnifiedScheduledItem[]
          updatedAt?: number
          error?: unknown
        }
      >
    >
  >({})

  useEffect(() => {
    let active = true
    const subs = registry.listAllSources().map((source) => {
      const kind = source.kind
      const error = (err: unknown) => {
        if (!active) return
        setSnapshots((prev) => ({ ...prev, [kind]: { generation, rows: [], error: err } }))
      }
      try {
        return source.subscribe({
          loading: () => {
            if (active)
              setSnapshots((prev) => ({
                ...prev,
                [kind]: {
                  generation,
                  rows: prev[kind]?.generation !== generation ? (prev[kind]?.rows ?? []) : [],
                },
              }))
          },
          next: (rows) => {
            if (!active) return
            const updatedAt = Date.now()
            setSnapshots((prev) => ({ ...prev, [kind]: { generation, rows, updatedAt } }))
          },
          error,
        })
      } catch (err) {
        error(err)
      }
    })
    return () => {
      active = false
      for (const sub of subs) sub?.unsubscribe()
    }
  }, [registry, generation])

  const isLoading = registry.listAllSources().some(({ kind }) => {
    const snapshot = snapshots[kind]
    return (
      snapshot?.generation !== generation ||
      (snapshot.updatedAt === undefined && snapshot.error === undefined)
    )
  })
  const { items, errors, updatedAt } = useMemo(() => {
    const items: UnifiedScheduledItem[] = []
    const errors: UseUnifiedItemsResult["errors"] = {}
    const updatedAt: UseUnifiedItemsResult["updatedAt"] = {}
    for (const kind of Object.keys(snapshots) as ScheduledItemKind[]) {
      const snapshot = snapshots[kind]!
      items.push(...snapshot.rows)
      if (snapshot.error !== undefined) errors[kind] = snapshot.error
      if (snapshot.generation === generation && snapshot.updatedAt !== undefined)
        updatedAt[kind] = snapshot.updatedAt
    }
    items.sort(compareUnifiedItems)
    return { items, errors, updatedAt }
  }, [snapshots, generation])

  // One aggregation pass over the merged list feeds both the per-kind chips
  // and the overview headline, so the two can never disagree.
  const statistics = useMemo(() => deriveUnifiedStatistics(items), [items])

  return {
    items,
    isLoading,
    errors,
    updatedAt,
    refresh,
    countsByKind: statistics.countsByKind,
    activeCountsByKind: statistics.activeCountsByKind,
    statistics,
  }
}
