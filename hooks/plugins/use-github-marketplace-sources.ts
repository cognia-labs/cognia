"use client"

// The saved GitHub "marketplace repo" sources (Dexie) and what their catalogs
// list. The catalogs themselves live in `plugin-catalog-store`, so the Discover
// grid, the sources dialog and the header refresh show one answer and mounting
// a second view costs no request.

import { useEffect, useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import {
  listMarketplaceSources,
  addMarketplaceSource,
  removeMarketplaceSource,
} from "@/lib/db/plugin-marketplace-sources"
import {
  fetchMarketplaceCatalog,
  type CatalogCogpack,
  type GithubMarketplaceEntry,
  type MarketplaceCatalog,
  type MarketplaceCatalogErrorCode,
  type MarketplacePreset,
  type RejectedCatalogCogpack,
} from "@/lib/plugin/package/github-marketplace"
import { parseGithubPluginRef } from "@/lib/plugin/package/github-source"
import type { PluginMarketplaceSourceRow } from "@/lib/db/plugin-types"
import {
  isFetchableSource,
  loadSourceCatalogs,
  refreshSourceCatalog,
  seedSourceCatalog,
  usePluginCatalogStore,
} from "@/stores/plugin-runtime/plugin-catalog-store"

/** One source's failed fetch. `code` is set when the catalog itself was the problem. */
export interface GithubMarketplaceSourceError {
  repoRef: string
  message: string
  code?: MarketplaceCatalogErrorCode
}

export interface UseGithubMarketplaceSources {
  sources: PluginMarketplaceSourceRow[]
  /** False until the saved sources have been read, so "none" is not claimed early. */
  sourcesLoaded: boolean
  entries: GithubMarketplaceEntry[]
  /** Catalog-declared preset bundles, same per-source ordering as `entries`. */
  presets: MarketplacePreset[]
  /** Catalog-listed cogpacks (ADR-0271 §10), same per-source ordering as `entries`. */
  cogpacks: CatalogCogpack[]
  /** Cogpack entries a catalog listed with malformed pins, keyed by source reference. */
  rejectedCogpacks: Array<{ repoRef: string; rejected: RejectedCatalogCogpack[] }>
  loading: boolean
  errors: GithubMarketplaceSourceError[]
  /** Source ids whose catalog is being fetched right now. */
  syncingIds: ReadonlySet<string>
  /** Fetch a catalog **without** persisting anything — the preview step. */
  preview: (repoRef: string) => Promise<MarketplaceCatalog>
  /** Persist a source from a catalog already fetched by `preview`. */
  commitPreview: (repoRef: string, catalog: MarketplaceCatalog) => Promise<void>
  /** Validate + persist a new source in one step. Throws when it has no catalog. */
  add: (repoRef: string) => Promise<void>
  /**
   * Persist a source without requiring a catalog yet — the one-click path for
   * a recommended repository. The first sync records whatever it finds, so a
   * repository that has not published its catalog shows "no catalog found" on
   * its row and starts listing once it does.
   */
  subscribe: (repoRef: string) => Promise<void>
  remove: (id: string) => Promise<void>
  /** Re-fetch all source catalogs. Resolves once every one has answered. */
  refresh: () => Promise<void>
  /** Re-fetch one source's catalog. */
  refreshSource: (id: string) => Promise<void>
}

/** Canonical `owner/repo[@ref]` id for a source reference. */
export function canonicalSourceId(repoRef: string): string {
  const ref = parseGithubPluginRef(repoRef)
  return `${ref.owner}/${ref.repo}${ref.ref ? `@${ref.ref}` : ""}`
}

export function useGithubMarketplaceSources(): UseGithubMarketplaceSources {
  const liveSources = useLiveQuery(() => listMarketplaceSources(), [])
  const sourcesLoaded = liveSources !== undefined
  const sources = useMemo(() => liveSources ?? [], [liveSources])
  const catalogs = usePluginCatalogStore((state) => state.sources)
  const loadingRefs = usePluginCatalogStore((state) => state.loadingRefs)

  // `entries` and the rest follow the saved order, not the order the reads
  // finished in, so the grid does not reshuffle between refreshes.
  const fetchable = useMemo(() => sources.filter(isFetchableSource), [sources])
  const repoRefsKey = fetchable.map((row) => row.repoRef).join("|")

  useEffect(() => {
    if (fetchable.length === 0) return
    let cancelled = false
    // A microtask keeps the store writes out of the effect body.
    void Promise.resolve().then(() => {
      if (!cancelled) void loadSourceCatalogs(fetchable)
    })
    return () => {
      cancelled = true
    }
    // Rows also change when a read records its health; only a new set of
    // references needs a read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoRefsKey])

  const listed = useMemo(() => {
    const held = fetchable.map((row) => ({ repoRef: row.repoRef, ...catalogs[row.repoRef] }))
    return {
      entries: held.flatMap(({ catalog }) => catalog?.entries ?? []),
      presets: held.flatMap(({ catalog }) => catalog?.presets ?? []),
      cogpacks: held.flatMap(({ catalog }) => catalog?.cogpacks ?? []),
      rejectedCogpacks: held.flatMap(({ repoRef, catalog }) =>
        catalog?.rejectedCogpacks?.length ? [{ repoRef, rejected: catalog.rejectedCogpacks }] : []
      ),
      errors: held.flatMap(({ repoRef, error }) => (error ? [{ repoRef, ...error }] : [])),
    }
  }, [fetchable, catalogs])

  const syncingIds = useMemo(
    () =>
      new Set(fetchable.filter((row) => loadingRefs.has(row.repoRef)).map((row) => row.id)),
    [fetchable, loadingRefs]
  )

  return useMemo(() => {
    const save = async (repoRef: string, catalog: MarketplaceCatalog) => {
      // Seeded first: the saved row re-runs the effect above, which must find
      // the catalog instead of reading it again.
      seedSourceCatalog(repoRef, catalog)
      await addMarketplaceSource({
        id: canonicalSourceId(repoRef),
        repoRef,
        name: catalog.name,
        pluginCount: catalog.entries.length,
        lastSyncedAt: Date.now(),
      })
    }
    return {
      sources,
      sourcesLoaded,
      ...listed,
      loading: syncingIds.size > 0,
      syncingIds,
      preview: (repoRef: string) => fetchMarketplaceCatalog(repoRef),
      commitPreview: save,
      // Validate the repo actually hosts a catalog before persisting.
      add: async (repoRef: string) => save(repoRef, await fetchMarketplaceCatalog(repoRef)),
      subscribe: async (repoRef: string) => {
        const id = canonicalSourceId(repoRef)
        // No catalog read here: the effect above fetches every new source and
        // the outcome (a catalog, or the reason there is none) is written back
        // to this row.
        await addMarketplaceSource({ id, repoRef, name: id })
      },
      remove: async (id: string) => {
        await removeMarketplaceSource(id)
      },
      refresh: async () => {
        await loadSourceCatalogs(fetchable, { force: true })
      },
      refreshSource: async (id: string) => {
        const row = sources.find((candidate) => candidate.id === id)
        if (row) await refreshSourceCatalog(row)
      },
    }
  }, [sources, sourcesLoaded, fetchable, listed, syncingIds])
}
