/**
 * What the marketplace catalogs answered last, shared by every view that shows
 * them: the Discover grid, the sources dialog and the page header's refresh.
 *
 * Each GitHub source is held per reference, so one catalog can be re-read
 * without touching the others, and a source that stops failing clears only its
 * own error. The registry's answers live in the registry client's cache;
 * `registryRevision` tells the mounted lists that cache was dropped.
 *
 * Not persisted: a catalog is public data that a new session reads again.
 */

import { create } from "zustand"

import { recordSourceSync } from "@/lib/db/plugin-marketplace-sources"
import type { PluginMarketplaceSourceRow } from "@/lib/db/plugin-types"
import {
  fetchAllSourceEntries,
  fetchSourceResult,
  type MarketplaceCatalog,
  type MarketplaceCatalogErrorCode,
  type SourceFetchResult,
} from "@/lib/plugin/package/github-marketplace"

/** How long an answer is reused when a view mounts. A refresh ignores it. */
export const SOURCE_CATALOG_FRESH_MS = 300_000

export interface SourceCatalogState {
  /** The last catalog read, kept while a later read fails for want of a connection. */
  catalog?: MarketplaceCatalog
  error?: { message: string; code?: MarketplaceCatalogErrorCode }
  fetchedAt: number
}

export interface PluginCatalogStoreState {
  registryRevision: number
  /** By source reference (`row.repoRef`). */
  sources: Record<string, SourceCatalogState>
  loadingRefs: ReadonlySet<string>
}

type SourceRow = Pick<PluginMarketplaceSourceRow, "id" | "repoRef">

const INITIAL: PluginCatalogStoreState = {
  registryRevision: 0,
  sources: {},
  loadingRefs: new Set(),
}

export const usePluginCatalogStore = create<PluginCatalogStoreState>(() => INITIAL)

interface PendingRead {
  token: number
  result: Promise<SourceFetchResult | undefined>
}
let sequence = 0
/** The newest read of each reference. Only that one may write the store. */
const pending = new Map<string, PendingRead>()

/**
 * A row without a reference can never yield a catalog; fetching it would spend
 * GitHub API budget on a certain failure and record that as the row's health.
 */
export function isFetchableSource(row: SourceRow): boolean {
  return typeof row.repoRef === "string" && row.repoRef.trim() !== ""
}

function applyResult(result: SourceFetchResult): void {
  usePluginCatalogStore.setState((state) => {
    const fetchedAt = Date.now()
    if (result.ok) {
      return {
        sources: { ...state.sources, [result.repoRef]: { catalog: result.catalog, fetchedAt } },
      }
    }
    // A coded failure is about the catalog itself (gone, or no longer valid),
    // so what it listed before no longer stands.
    const kept = result.code ? undefined : state.sources[result.repoRef]?.catalog
    return {
      sources: {
        ...state.sources,
        [result.repoRef]: {
          ...(kept ? { catalog: kept } : {}),
          error: { message: result.message, ...(result.code ? { code: result.code } : {}) },
          fetchedAt,
        },
      },
    }
  })
}

function setLoading(refs: readonly string[], loading: boolean): void {
  usePluginCatalogStore.setState((state) => {
    const loadingRefs = new Set(state.loadingRefs)
    for (const ref of refs) {
      if (loading) loadingRefs.add(ref)
      else loadingRefs.delete(ref)
    }
    return { loadingRefs }
  })
}

async function recordHealth(row: SourceRow, result: SourceFetchResult): Promise<void> {
  try {
    await recordSourceSync(
      row.id,
      result.ok
        ? { ok: true, pluginCount: result.catalog.entries.length, name: result.catalog.name }
        : { ok: false, message: result.message }
    )
  } catch (err) {
    // Health is bookkeeping about the read. The catalog is already shown, so a
    // failed write costs a stale "last synced" line and nothing more.
    console.warn("marketplace source health write failed", row.id, err)
  }
}

function startRead(
  rows: readonly SourceRow[],
  read: (refs: string[]) => Promise<SourceFetchResult[]>
): Array<Promise<SourceFetchResult | undefined>> {
  const token = ++sequence
  const refs = rows.map((row) => row.repoRef)
  const isNewest = (ref: string) => pending.get(ref)?.token === token
  const settle = () => {
    const mine = refs.filter(isNewest)
    for (const ref of mine) pending.delete(ref)
    setLoading(mine, false)
  }
  const batch = (async () => {
    let results: SourceFetchResult[]
    try {
      results = await read(refs)
    } catch (err) {
      settle()
      throw err
    }
    const landed = results.filter((result) => isNewest(result.repoRef))
    for (const result of landed) applyResult(result)
    settle()
    await Promise.all(
      landed.map((result) => {
        const row = rows.find((candidate) => candidate.repoRef === result.repoRef)
        return row ? recordHealth(row, result) : undefined
      })
    )
    return results
  })()
  const reads = refs.map((ref) =>
    batch.then((results) => results.find((result) => result.repoRef === ref))
  )
  refs.forEach((ref, index) => pending.set(ref, { token, result: reads[index] }))
  setLoading(refs, true)
  return reads
}

/**
 * Read the catalogs of `rows`. A mounting view reuses a read in flight and any
 * recent answer; `force` (the user asked for a refresh) reads again and drops
 * the older read's answer.
 */
export async function loadSourceCatalogs(
  rows: readonly SourceRow[],
  { force = false }: { force?: boolean } = {}
): Promise<SourceFetchResult[]> {
  const reads: Array<Promise<SourceFetchResult | undefined>> = []
  const stale: SourceRow[] = []
  const { sources } = usePluginCatalogStore.getState()
  for (const row of rows.filter(isFetchableSource)) {
    const inFlight = pending.get(row.repoRef)
    const held = sources[row.repoRef]
    if (force) {
      stale.push(row)
    } else if (inFlight) {
      reads.push(inFlight.result)
    } else if (
      held?.catalog &&
      !held.error &&
      Date.now() - held.fetchedAt < SOURCE_CATALOG_FRESH_MS
    ) {
      reads.push(Promise.resolve({ repoRef: row.repoRef, ok: true, catalog: held.catalog }))
    } else {
      stale.push(row)
    }
  }
  if (stale.length > 0) {
    reads.push(...startRead(stale, async (refs) => (await fetchAllSourceEntries(refs)).results))
  }
  const results = await Promise.all(reads)
  return results.filter((result): result is SourceFetchResult => result !== undefined)
}

/** Re-read one source, leaving the others as they are. */
export async function refreshSourceCatalog(row: SourceRow): Promise<void> {
  if (!isFetchableSource(row)) return
  await Promise.all(startRead([row], async ([ref]) => [await fetchSourceResult(ref)]))
}

/** Hold a catalog a preview already read, so saving its source reads nothing. */
export function seedSourceCatalog(repoRef: string, catalog: MarketplaceCatalog): void {
  applyResult({ repoRef, ok: true, catalog })
}

/** The registry client's cache was dropped: every mounted registry list re-reads. */
export function markRegistryStale(): void {
  usePluginCatalogStore.setState((state) => ({ registryRevision: state.registryRevision + 1 }))
}

export function __resetPluginCatalogStoreForTests(): void {
  pending.clear()
  usePluginCatalogStore.setState(INITIAL, true)
}
