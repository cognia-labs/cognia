"use client"

// Wraps lib/plugin/package/marketplace.ts so UI components can drive the
// marketplace panel without touching the singleton directly. Mirrors the
// ergonomic shape of hooks/skills/use-skill-marketplace.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { PluginResolvedIcon, PluginSource } from "@cognia/plugin-contract/types/plugin/index"
import {
  usePluginMarketplaceStore,
  type MarketplaceErrorCategory,
} from "@/stores/plugin-runtime/plugin-marketplace-store"
import { usePluginCatalogStore } from "@/stores/plugin-runtime/plugin-catalog-store"

export type PluginMarketplaceQueryState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; results: PluginMarketplaceEntry[] }
  | { kind: "error"; error: string }

export interface PluginMarketplaceEntry {
  id: string
  name: string
  version: string
  description?: string
  author?: string
  icon?: string
  resolvedIcon?: PluginResolvedIcon
  pluginRoot?: string
  /** Image URL supplied by extension registries such as Open VSX. */
  iconUrl?: string
  rating?: number
  downloads?: number
  signed?: boolean
  /** "skill" | "plugin" — drives the install dispatch when the entry comes
   * through the unified Skills marketplace storefront. Defaults to "plugin"
   * when reached through the plugin marketplace. */
  type: string
  /** Origin of the entry. Remote registry entries leave this undefined (treated
   * as "marketplace"); built-in plugins surfaced from Dexie set "builtin" so the
   * card / detail can render a read-only Built-in badge instead of install. */
  source?: PluginSource
}

export interface UsePluginMarketplace {
  query: string
  /** Sets the hook's own query. Without effect when `options.query` controls it. */
  setQuery: (q: string) => void
  /** `ready.results` holds every page read so far for the query. */
  state: PluginMarketplaceQueryState
  /** How many results match on the registry, never less than those read. */
  total: number
  /** Whether the registry holds results past those read. */
  hasMore: boolean
  /** How many of the results came with the first page; later pages follow them. */
  firstPageCount: number
  loadingMore: boolean
  /** Why the last `loadMore` failed. The results read before it stay. */
  loadMoreError: string | null
  /** Read the registry's next page. Does nothing while one is on its way. */
  loadMore: () => Promise<void>
  featured: PluginMarketplaceEntry[]
  popular: PluginMarketplaceEntry[]
  recent: PluginMarketplaceEntry[]
  install: (id: string, version?: string) => Promise<void>
  uninstall: (id: string) => Promise<void>
  refresh: () => Promise<void>
  /** Tracks the currently installing entry id (for spinners). */
  installingId: string | null
}

interface RegistryPaging {
  total?: number
  hasMore?: boolean
}

export interface MarketplaceClient {
  searchPlugins: (opts: {
    query: string
    /** Registry entries to skip: how many the earlier pages returned. */
    offset?: number
  }) => Promise<
    | ({ entries: PluginMarketplaceEntry[] } & RegistryPaging)
    | ({ plugins: PluginMarketplaceEntry[] } & RegistryPaging)
    | PluginMarketplaceEntry[]
  >
  /** Drop every cached answer, so the next read asks the registry. */
  invalidate?: () => void
  getFeaturedPlugins?: () => Promise<PluginMarketplaceEntry[]>
  getPopularPlugins?: (limit?: number) => Promise<PluginMarketplaceEntry[]>
  getRecentPlugins?: (limit?: number) => Promise<PluginMarketplaceEntry[]>
  /**
   * Returns the marketplace registry entry (manifest + metadata) for a
   * specific plugin id. Used by the pre-install chain to read the manifest
   * before any Dexie write. The full marketplace client returns
   * `PluginRegistryEntry | null`; we re-state the relevant shape inline so
   * we don't pull in the full client type tree at this layer.
   */
  getPlugin: (id: string) => Promise<{
    manifest: import("@cognia/plugin-contract/types/plugin/index").PluginManifest
    name?: string
  } | null>
  /**
   * Lists every available version for `pluginId` from the marketplace
   * registry. Used by the detail sheet to render a version dropdown so
   * the user can downgrade / pin to a specific release rather than
   * always taking `latest`. Returns `[]` if the call is unsupported.
   *
   * The full marketplace client returns `PluginVersionInfo[]` with
   * extra fields (changelog, publishedAt, downloadUrl, checksum) — we
   * only need `version` here, so the looser shape is intentional.
   */
  getVersions?: (pluginId: string) => Promise<Array<{ version: string } & Record<string, unknown>>>
  /**
   * Download + install. Rejects on failure: the registry client reports a
   * failed install as a resolved `{ success: false }`, and every caller
   * (`runMarketplaceInstall`, `install` below) treats resolution as success,
   * so the adapter turns that result into a rejection.
   *
   * There is deliberately no `uninstallPlugin` here. The registry client never
   * had one, and uninstalling is not a registry operation: it is the plugin
   * manager's (`uninstallPluginForHost`).
   */
  supportsTransactionalConfig?: boolean
  preparePlugin?: import("@/lib/plugin/marketplace/install-flow").RunMarketplaceInstallOpts["client"]["preparePlugin"]
  installPlugin: (
    id: string,
    version?: string,
    options?: { config?: Record<string, unknown> }
  ) => Promise<unknown>
}

let cachedClient: MarketplaceClient | null = null

type RegistryClient = ReturnType<
  (typeof import("@/lib/plugin/package/marketplace"))["getPluginMarketplace"]
>
type RegistryEntry = Awaited<ReturnType<RegistryClient["getFeaturedPlugins"]>>[number]

/** A registry entry as the plugin marketplace surfaces render it. */
function toEntry(entry: RegistryEntry): PluginMarketplaceEntry & RegistryEntry {
  return { ...entry, type: "plugin" }
}

/**
 * Adapt the registry client to `MarketplaceClient` explicitly.
 *
 * This used to be `import(...) as unknown as { getPluginMarketplace: () =>
 * MarketplaceClient }`, which told the compiler the registry client had
 * methods it does not (`uninstallPlugin`) and so let a call to one ship. Each
 * method is now mapped by hand and type-checked against the real client.
 */
function adaptRegistryClient(
  market: RegistryClient,
  preparePlugin: MarketplaceClient["preparePlugin"]
): MarketplaceClient {
  return {
    // Strict: the lenient `searchPlugins` turns an unreachable registry into
    // an empty list, so `refresh()` never reached its error branch. The pane
    // then said "Nothing here yet" with no retry, and the degraded banner that
    // branch sets could not appear.
    searchPlugins: async ({ query, offset }) => {
      const result = await market.searchPluginsStrict({ query, ...(offset ? { offset } : {}) })
      return { ...result, plugins: result.plugins.map(toEntry) }
    },
    invalidate: () => market.clearCache(),
    getFeaturedPlugins: async () => (await market.getFeaturedPlugins()).map(toEntry),
    getPopularPlugins: async (limit) => (await market.getPopularPlugins(limit)).map(toEntry),
    getRecentPlugins: async (limit) => (await market.getRecentPlugins(limit)).map(toEntry),
    getPlugin: (id) => market.getPlugin(id),
    getVersions: async (id) => (await market.getVersions(id)).map((version) => ({ ...version })),
    supportsTransactionalConfig: true,
    preparePlugin,
    installPlugin: async (id, version, options) => {
      const result = options
        ? await market.installPlugin(id, version, { ...options, installDependencies: false })
        : await market.installPlugin(id, version, { installDependencies: false })
      if (!result.success) throw new Error(result.error || `Failed to install plugin: ${id}`)
      return result
    },
  }
}

export async function loadPluginMarketplaceClient(): Promise<MarketplaceClient> {
  if (cachedClient) return cachedClient
  const mod = await import("@/lib/plugin/package/marketplace")
  const { createRegistryReviewClient } = await import("@/lib/plugin/marketplace/review-client")
  const market = mod.getPluginMarketplace()
  cachedClient = adaptRegistryClient(market, createRegistryReviewClient(market).preparePlugin)
  return cachedClient
}

// Kept as the historical short name used inside this hook so the install /
// refresh paths keep working unchanged.
const loadClient = loadPluginMarketplaceClient

export function __resetPluginMarketplaceClientForTests(client: MarketplaceClient | null) {
  cachedClient = client
}

const STORE_ERROR_CATEGORIES: ReadonlySet<string> = new Set<MarketplaceErrorCategory>([
  "network",
  "auth",
  "rate_limit",
  "validation",
  "unsupported_env",
  "install_conflict",
  "unknown",
])

/**
 * What a failed search threw, read in whichever shape it arrived. The
 * registry client's strict search throws a plain `{ category, message,
 * retryable }` record rather than an Error, which printed as
 * "Marketplace error: [object Object]".
 */
export function describeSearchFailure(err: unknown): {
  message: string
  category: MarketplaceErrorCategory
  retryable: boolean
} {
  if (err instanceof Error) return { message: err.message, category: "network", retryable: true }
  if (
    err &&
    typeof err === "object" &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    const record = err as { message: string; category?: unknown; retryable?: unknown }
    const category =
      typeof record.category === "string" && STORE_ERROR_CATEGORIES.has(record.category)
        ? (record.category as MarketplaceErrorCategory)
        : "unknown"
    const retryable = typeof record.retryable === "boolean" ? record.retryable : true
    return { message: record.message, category, retryable }
  }
  return { message: String(err), category: "network", retryable: true }
}

export function normalizeEntries(result: unknown): PluginMarketplaceEntry[] {
  if (Array.isArray(result)) return result
  if (!result || typeof result !== "object") return []

  const wrapped = result as { entries?: unknown; plugins?: unknown }
  if (Array.isArray(wrapped.entries)) return wrapped.entries
  if (Array.isArray(wrapped.plugins)) return wrapped.plugins
  return []
}

interface RegistryPage {
  entries: PluginMarketplaceEntry[]
  total: number
  hasMore: boolean
}

function normalizePage(result: unknown): RegistryPage {
  const entries = normalizeEntries(result)
  const { total, hasMore } = (result ?? {}) as RegistryPaging
  return {
    entries,
    total: typeof total === "number" ? total : 0,
    // A page with nothing on it ends the list whatever the registry claims:
    // the offset cannot advance past it.
    hasMore: hasMore === true && entries.length > 0,
  }
}

/** Drop repeats: an entry can move across a page boundary between two reads. */
function uniqueById(entries: PluginMarketplaceEntry[]): PluginMarketplaceEntry[] {
  const seen = new Set<string>()
  return entries.filter((entry) => !seen.has(entry.id) && seen.add(entry.id))
}

export interface UsePluginMarketplaceOptions {
  /**
   * The query, when the surface already holds one. The hook then keeps no copy
   * of its own, so a remount with a kept query searches for it from the start.
   */
  query?: string
  /**
   * Whether to fire an initial marketplace query (search + featured / popular /
   * recent) on mount. Defaults to `true` for the discover / marketplace
   * surfaces that render this data immediately. A surface that starts closed
   * passes `false` and calls `refresh()` when it opens.
   */
  autoLoad?: boolean
}

const SEARCH_DEBOUNCE_MS = 250

interface PagingState {
  total: number
  hasMore: boolean
  firstPageCount: number
  loadingMore: boolean
  loadMoreError: string | null
}

const NO_PAGING: PagingState = {
  total: 0,
  hasMore: false,
  firstPageCount: 0,
  loadingMore: false,
  loadMoreError: null,
}

export function usePluginMarketplace(options?: UsePluginMarketplaceOptions): UsePluginMarketplace {
  const autoLoad = options?.autoLoad ?? true
  const [ownQuery, setQuery] = useState("")
  const query = options?.query ?? ownQuery
  const [state, setState] = useState<PluginMarketplaceQueryState>({ kind: "idle" })
  const [featured, setFeatured] = useState<PluginMarketplaceEntry[]>([])
  const [popular, setPopular] = useState<PluginMarketplaceEntry[]>([])
  const [recent, setRecent] = useState<PluginMarketplaceEntry[]>([])
  const [paging, setPaging] = useState<PagingState>(NO_PAGING)
  const [installingId, setInstallingId] = useState<string | null>(null)
  /** Where the next page starts, for the query `lastFetchedQueryRef` names. */
  const cursorRef = useRef<{ offset: number; hasMore: boolean; busy: boolean }>({
    offset: 0,
    hasMore: false,
    busy: false,
  })
  const requestSeqRef = useRef(0)
  const queryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastFetchedQueryRef = useRef<string | null>(null)
  const prevQueryRef = useRef(query)

  /**
   * Report which mode the catalog is actually being served in.
   *
   * `plugin-marketplace-store` has carried `setRemoteMode` / `setFallbackMode`
   * / `recordDiagnostic` since it landed and NOTHING called them, so
   * `PluginMarketplaceModeBanner` always saw the default `"remote"` and
   * returned null. Four translated strings were unreachable and a degraded
   * catalog looked identical to a healthy one. This is the one place that
   * knows, so it is the one place that says.
   */
  const setRemoteMode = usePluginMarketplaceStore((s) => s.setRemoteMode)
  const setFallbackMode = usePluginMarketplaceStore((s) => s.setFallbackMode)
  const recordDiagnostic = usePluginMarketplaceStore((s) => s.recordDiagnostic)

  /**
   * Read the first page of `searchQuery`, and with `curated` the registry's
   * ranked lists. `keepResults` is for a re-read the user did not ask of this
   * list: what it shows stays until the new answer lands, and survives a
   * failure (the degraded banner says the registry is down).
   */
  const load = useCallback(
    async (searchQuery: string, opts: { curated: boolean; keepResults?: boolean }) => {
      if (queryTimerRef.current) {
        clearTimeout(queryTimerRef.current)
        queryTimerRef.current = null
      }
      const seq = ++requestSeqRef.current
      // Only the results of this same query may stand in for its answer.
      const keep = opts.keepResults === true && lastFetchedQueryRef.current === searchQuery
      const previousCursor = cursorRef.current
      lastFetchedQueryRef.current = searchQuery
      cursorRef.current = { offset: 0, hasMore: false, busy: false }
      setPaging((current) => ({
        ...(keep ? current : NO_PAGING),
        hasMore: false,
        loadingMore: false,
        loadMoreError: null,
      }))
      setState((current) =>
        keep && current.kind === "ready" ? current : { kind: "loading" }
      )
      try {
        const client = await loadClient()
        const [result, curated] = await Promise.all([
          client.searchPlugins({ query: searchQuery }),
          opts.curated
            ? Promise.all([
                client.getFeaturedPlugins?.() ?? [],
                client.getPopularPlugins?.(10) ?? [],
                client.getRecentPlugins?.(10) ?? [],
              ])
            : null,
        ])
        if (seq !== requestSeqRef.current) return
        const page = normalizePage(result)
        const results = uniqueById(page.entries)
        cursorRef.current = { offset: page.entries.length, hasMore: page.hasMore, busy: false }
        setState({ kind: "ready", results })
        setPaging({
          ...NO_PAGING,
          total: page.total,
          hasMore: page.hasMore,
          firstPageCount: results.length,
        })
        if (curated) {
          setFeatured(normalizeEntries(curated[0]))
          setPopular(normalizeEntries(curated[1]))
          setRecent(normalizeEntries(curated[2]))
        }
        setRemoteMode()
      } catch (err) {
        if (seq !== requestSeqRef.current) return
        const { message, category, retryable } = describeSearchFailure(err)
        setState((current) =>
          keep && current.kind === "ready" ? current : { kind: "error", error: message }
        )
        if (keep) {
          cursorRef.current = { ...previousCursor, busy: false }
          setPaging((current) => ({ ...current, hasMore: previousCursor.hasMore }))
        }
        // The store redacts the message before storing it, so a token that
        // leaked into a fetch error never reaches the ring buffer.
        setFallbackMode(category, message)
        recordDiagnostic({ operation: "search", category, retryable, message })
      }
    },
    [setRemoteMode, setFallbackMode, recordDiagnostic]
  )

  const refresh = useCallback(() => load(query, { curated: true }), [load, query])

  const loadMore = useCallback(async () => {
    const cursor = cursorRef.current
    // A changed query is about to replace the list; a page of the old one
    // would only be thrown away.
    if (cursor.busy || !cursor.hasMore || lastFetchedQueryRef.current !== query) return
    const seq = requestSeqRef.current
    cursor.busy = true
    setPaging((current) => ({ ...current, loadingMore: true, loadMoreError: null }))
    try {
      const client = await loadClient()
      const page = normalizePage(await client.searchPlugins({ query, offset: cursor.offset }))
      if (seq !== requestSeqRef.current) return
      cursorRef.current = {
        offset: cursor.offset + page.entries.length,
        hasMore: page.hasMore,
        busy: false,
      }
      setState((current) =>
        current.kind === "ready"
          ? { kind: "ready", results: uniqueById([...current.results, ...page.entries]) }
          : current
      )
      setPaging((current) => ({
        ...current,
        total: page.total || current.total,
        hasMore: page.hasMore,
        loadingMore: false,
      }))
    } catch (err) {
      if (seq !== requestSeqRef.current) return
      cursorRef.current = { ...cursor, busy: false }
      setPaging((current) => ({
        ...current,
        loadingMore: false,
        loadMoreError: describeSearchFailure(err).message,
      }))
    }
  }, [query])

  const install = useCallback(async (id: string, version?: string) => {
    setInstallingId(id)
    try {
      const client = await loadClient()
      await client.installPlugin(id, version)
    } finally {
      setInstallingId(null)
    }
  }, [])

  /**
   * Unconfirmed uninstall for callers that confirm on their own. The plugin
   * panels route through the confirm dialog (`setDeleteTarget`) instead; both
   * end in the same `uninstallPluginForHost`. Lazy so this hook does not drag
   * the plugin manager into every marketplace consumer's module graph.
   */
  const uninstall = useCallback(async (id: string) => {
    setInstallingId(id)
    try {
      const { uninstallPluginForHost } = await import("@/lib/plugin/lifecycle/uninstall-plugin")
      await uninstallPluginForHost(id)
    } finally {
      setInstallingId(null)
    }
  }, [])

  // Initial load — skipped entirely when `autoLoad` is false so consumers that
  // only need imperative `refresh()` don't trigger a marketplace search on mount.
  useEffect(() => {
    if (!autoLoad) return
    const timer = setTimeout(() => void refresh(), 0)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoLoad])

  // Debounced search whenever `query` changes after mount. Re-queries only
  // `searchPlugins` (leaving featured/popular/recent intact) and drops stale
  // out-of-order responses via `requestSeqRef`.
  useEffect(() => {
    if (prevQueryRef.current === query) return
    prevQueryRef.current = query
    if (queryTimerRef.current) {
      clearTimeout(queryTimerRef.current)
      queryTimerRef.current = null
    }
    if (lastFetchedQueryRef.current === query) return
    queryTimerRef.current = setTimeout(() => {
      queryTimerRef.current = null
      if (lastFetchedQueryRef.current === query) return
      void load(query, { curated: false })
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      if (queryTimerRef.current) {
        clearTimeout(queryTimerRef.current)
        queryTimerRef.current = null
      }
    }
  }, [query, load])

  // Someone dropped the registry client's cache (the header refresh): a list
  // that has been read is out of date, one that never was has nothing to renew.
  const registryRevision = usePluginCatalogStore((s) => s.registryRevision)
  const seenRevisionRef = useRef(registryRevision)
  useEffect(() => {
    if (seenRevisionRef.current === registryRevision) return
    seenRevisionRef.current = registryRevision
    if (lastFetchedQueryRef.current === null) return
    // A microtask keeps the state writes out of the effect body.
    void Promise.resolve().then(() => load(query, { curated: true, keepResults: true }))
  }, [registryRevision, load, query])

  const total =
    state.kind === "ready" ? Math.max(paging.total, state.results.length) : paging.total

  return useMemo(
    () => ({
      query,
      setQuery,
      state,
      ...paging,
      total,
      loadMore,
      featured,
      popular,
      recent,
      install,
      uninstall,
      refresh,
      installingId,
    }),
    [
      query,
      state,
      paging,
      total,
      loadMore,
      featured,
      popular,
      recent,
      install,
      uninstall,
      refresh,
      installingId,
    ]
  )
}
