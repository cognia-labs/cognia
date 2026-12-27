"use client"

/**
 * The catalogs of the saved plugin sources, as this session already holds them.
 *
 * `useGithubMarketplaceSources` reads every source's catalog from GitHub when it
 * mounts, which is right for the Plugins page. The Discover home only looks
 * through what is there: typing in its search box must not spend GitHub's hourly
 * request limit. So this reads the shared store and says which sources are still
 * unread, and `readMissing` fetches those when the person asks.
 */

import { useCallback, useMemo } from "react"

import { useLiveRows } from "@/hooks/data/use-live-rows"
import { listPlugins } from "@/lib/db/plugins"
import { listMarketplaceSources } from "@/lib/db/plugin-marketplace-sources"
import type { PluginMarketplaceSourceRow, PluginRow } from "@/lib/db/plugin-types"
import type { MarketplaceCatalog } from "@/lib/plugin/package/github-marketplace"
import {
  isFetchableSource,
  loadSourceCatalogs,
  usePluginCatalogStore,
} from "@/stores/plugin-runtime/plugin-catalog-store"

export interface HeldPluginCatalog {
  /** Canonical `owner/repo[@ref]`. */
  id: string
  repoRef: string
  name: string
  /** What the source lists. Kept while a later read fails for want of a connection. */
  catalog?: MarketplaceCatalog
  /** Why its last read failed, in this session or, while still unread, an earlier one. */
  error?: string
  reading: boolean
}

export interface HeldPluginCatalogs {
  /** Saved sources, newest first, as the Plugins page orders them. */
  catalogs: HeldPluginCatalog[]
  installedIds: ReadonlySet<string>
  /** True until the saved sources have been read from the database. */
  loading: boolean
  /** Why the saved sources could not be read, or `null`. */
  error: unknown
  /** Read the catalogs that are missing or failed. */
  readMissing: () => Promise<void>
}

const NO_SOURCES: readonly PluginMarketplaceSourceRow[] = []

export function useHeldPluginCatalogs(active: boolean): HeldPluginCatalogs {
  const saved = useLiveRows<PluginMarketplaceSourceRow>(active, listMarketplaceSources)
  const installed = useLiveRows<PluginRow>(active, listPlugins)
  const held = usePluginCatalogStore((state) => state.sources)
  const loadingRefs = usePluginCatalogStore((state) => state.loadingRefs)

  const rows = saved?.rows ?? NO_SOURCES
  const catalogs = useMemo(
    () =>
      rows.filter(isFetchableSource).map<HeldPluginCatalog>((row) => {
        const answer = held[row.repoRef]
        return {
          id: row.id,
          repoRef: row.repoRef,
          name: answer?.catalog?.name ?? row.name,
          catalog: answer?.catalog,
          error: answer ? answer.error?.message : row.lastError,
          reading: loadingRefs.has(row.repoRef),
        }
      }),
    [rows, held, loadingRefs]
  )

  const installedIds = useMemo(
    () => new Set((installed?.rows ?? []).map((row) => row.id)),
    [installed]
  )

  const readMissing = useCallback(async () => {
    const { sources } = usePluginCatalogStore.getState()
    await loadSourceCatalogs(
      rows.filter((row) => !sources[row.repoRef]?.catalog || sources[row.repoRef]?.error)
    )
  }, [rows])

  return useMemo(
    () => ({
      catalogs,
      installedIds,
      loading: active && saved === undefined,
      error: saved?.error ?? null,
      readMissing,
    }),
    [catalogs, installedIds, active, saved, readMissing]
  )
}
