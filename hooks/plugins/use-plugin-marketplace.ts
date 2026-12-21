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
  setQuery: (q: string) => void
  state: PluginMarketplaceQueryState
  featured: PluginMarketplaceEntry[]
  popular: PluginMarketplaceEntry[]
  recent: PluginMarketplaceEntry[]
  install: (id: string, version?: string) => Promise<void>
  uninstall: (id: string) => Promise<void>
  refresh: () => Promise<void>
  /** Tracks the currently installing entry id (for spinners). */
  installingId: string | null
}

export interface MarketplaceClient {
  searchPlugins: (opts: {
    query: string
  }) => Promise<
    | { entries: PluginMarketplaceEntry[] }
    | { plugins: PluginMarketplaceEntry[] }
    | PluginMarketplaceEntry[]
  >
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
    searchPlugins: async ({ query }) => {
      const result = await market.searchPluginsStrict({ query })
      return { plugins: result.plugins.map(toEntry) }
    },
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

function normalizeEntries(result: unknown): PluginMarketplaceEntry[] {
  if (Array.isArray(result)) return result
  if (!result || typeof result !== "object") return []

  const wrapped = result as { entries?: unknown; plugins?: unknown }
  if (Array.isArray(wrapped.entries)) return wrapped.entries
  if (Array.isArray(wrapped.plugins)) return wrapped.plugins
  return []
}

export interface UsePluginMarketplaceOptions {
  /**
   * Whether to fire an initial marketplace query (search + featured / popular /
   * recent) on mount. Defaults to `true` for the discover / marketplace
   * surfaces that render this data immediately. Surfaces that only need the
   * imperative `refresh()` (e.g. the Library panel's Sync Registry button)
   * should pass `false` so merely opening the plugins page does not kick off a
   * network search — that auto-search was the source of the
   * `[plugin:marketplace] Search failed` log on every page entry.
   */
  autoLoad?: boolean
}

const SEARCH_DEBOUNCE_MS = 250

export function usePluginMarketplace(options?: UsePluginMarketplaceOptions): UsePluginMarketplace {
  const autoLoad = options?.autoLoad ?? true
  const [query, setQuery] = useState("")
  const [state, setState] = useState<PluginMarketplaceQueryState>({ kind: "idle" })
  const [featured, setFeatured] = useState<PluginMarketplaceEntry[]>([])
  const [popular, setPopular] = useState<PluginMarketplaceEntry[]>([])
  const [recent, setRecent] = useState<PluginMarketplaceEntry[]>([])
  const [installingId, setInstallingId] = useState<string | null>(null)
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

  const runQuerySearch = useCallback(
    async (searchQuery: string) => {
      const seq = ++requestSeqRef.current
      lastFetchedQueryRef.current = searchQuery
      setState({ kind: "loading" })
      try {
        const client = await loadClient()
        const s = await client.searchPlugins({ query: searchQuery })
        if (seq !== requestSeqRef.current) return
        setState({ kind: "ready", results: normalizeEntries(s) })
        setRemoteMode()
      } catch (err) {
        if (seq !== requestSeqRef.current) return
        const { message, category, retryable } = describeSearchFailure(err)
        setState({ kind: "error", error: message })
        setFallbackMode(category, message)
        recordDiagnostic({ operation: "search", category, retryable, message })
      }
    },
    [setRemoteMode, setFallbackMode, recordDiagnostic]
  )

  const refresh = useCallback(async () => {
    if (queryTimerRef.current) {
      clearTimeout(queryTimerRef.current)
      queryTimerRef.current = null
    }
    const seq = ++requestSeqRef.current
    lastFetchedQueryRef.current = query
    setState({ kind: "loading" })
    try {
      const client = await loadClient()
      const [s, f, p, r] = await Promise.all([
        client.searchPlugins({ query }),
        client.getFeaturedPlugins?.() ?? Promise.resolve([]),
        client.getPopularPlugins?.(10) ?? Promise.resolve([]),
        client.getRecentPlugins?.(10) ?? Promise.resolve([]),
      ])
      if (seq !== requestSeqRef.current) return
      setState({ kind: "ready", results: normalizeEntries(s) })
      setFeatured(normalizeEntries(f))
      setPopular(normalizeEntries(p))
      setRecent(normalizeEntries(r))
      setRemoteMode()
    } catch (err) {
      if (seq !== requestSeqRef.current) return
      const { message, category, retryable } = describeSearchFailure(err)
      setState({ kind: "error", error: message })
      // The store redacts the message before storing it, so a token that
      // leaked into a fetch error never reaches the ring buffer.
      setFallbackMode(category, message)
      recordDiagnostic({ operation: "search", category, retryable, message })
    }
  }, [query, setRemoteMode, setFallbackMode, recordDiagnostic])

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
      void runQuerySearch(query)
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      if (queryTimerRef.current) {
        clearTimeout(queryTimerRef.current)
        queryTimerRef.current = null
      }
    }
  }, [query, runQuerySearch])

  return useMemo(
    () => ({
      query,
      setQuery,
      state,
      featured,
      popular,
      recent,
      install,
      uninstall,
      refresh,
      installingId,
    }),
    [query, state, featured, popular, recent, install, uninstall, refresh, installingId]
  )
}
