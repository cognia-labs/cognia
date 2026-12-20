"use client"

// Single shared live-query for the /plugins panel. Mount once at the panel
// root; every `usePlugins()` under it reads this view instead of opening
// its own Dexie subscription + rebuilding the same aggregation (see the
// context note in use-plugins.ts).

import { useDeferredValue, useMemo, type ReactNode } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useLocale } from "next-intl"
import { listPlugins } from "@/lib/db/plugins"
import { usePluginsStore } from "@/stores/plugins"
import { usePluginCogsetMembership } from "./use-cogsets"
import {
  PluginsViewContext,
  buildAggregations,
  buildLocalizedMap,
  filterAndSortPlugins,
} from "./use-plugins"

export function PluginsViewProvider({ children }: { children: ReactNode }) {
  const rows = useLiveQuery(() => listPlugins(), [])
  const filters = usePluginsStore((s) => s.filters)
  const cogsetMembership = usePluginCogsetMembership()
  const locale = useLocale()
  // Keystrokes update the search input at normal priority; the O(n)
  // re-filter of every consumer happens at deferred priority while
  // unfiltered counts and localized manifest strings stay cached.
  const deferredFilters = useDeferredValue(filters)
  const aggregations = useMemo(() => buildAggregations(rows), [rows])
  const localized = useMemo(
    () => buildLocalizedMap(aggregations.all, locale),
    [aggregations.all, locale]
  )
  const filtered = useMemo(
    () =>
      filterAndSortPlugins(aggregations.all, deferredFilters, localized, locale, cogsetMembership),
    [aggregations.all, deferredFilters, localized, locale, cogsetMembership]
  )
  const view = useMemo(
    () => ({ ...aggregations, filtered, cogsetMembership }),
    [aggregations, filtered, cogsetMembership]
  )
  return <PluginsViewContext.Provider value={view}>{children}</PluginsViewContext.Provider>
}
