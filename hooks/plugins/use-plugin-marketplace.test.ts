/**
 * @jest-environment jsdom
 */

import { act, renderHook, waitFor } from "@testing-library/react"

jest.mock("@/lib/plugin/lifecycle/uninstall-plugin", () => ({
  uninstallPluginForHost: jest.fn(async () => {}),
}))
jest.mock("@/lib/plugin/package/marketplace", () => ({
  getPluginMarketplace: jest.fn(),
}))

import { getPluginMarketplace } from "@/lib/plugin/package/marketplace"
import { usePluginMarketplaceStore } from "@/stores/plugin-runtime/plugin-marketplace-store"

import {
  describeSearchFailure,
  loadPluginMarketplaceClient,
  usePluginMarketplace,
  __resetPluginMarketplaceClientForTests,
  type PluginMarketplaceEntry,
} from "./use-plugin-marketplace"
import {
  __resetPluginCatalogStoreForTests,
  markRegistryStale,
} from "@/stores/plugin-runtime/plugin-catalog-store"
import { uninstallPluginForHost } from "@/lib/plugin/lifecycle/uninstall-plugin"

const SAMPLE: PluginMarketplaceEntry[] = [
  { id: "p1", name: "Plugin 1", version: "1.0.0", type: "plugin" },
  { id: "p2", name: "Plugin 2", version: "0.5.0", type: "plugin" },
]

function makeClient(
  over: Partial<{
    search: jest.Mock
    install: jest.Mock
    featured: jest.Mock
    popular: jest.Mock
    recent: jest.Mock
  }> = {}
) {
  return {
    searchPlugins: over.search ?? jest.fn(async () => ({ entries: SAMPLE })),
    getFeaturedPlugins: over.featured ?? jest.fn(async () => SAMPLE.slice(0, 1)),
    getPopularPlugins: over.popular ?? jest.fn(async () => SAMPLE),
    getRecentPlugins: over.recent ?? jest.fn(async () => SAMPLE.slice(1)),
    getPlugin: jest.fn(async () => null),
    installPlugin: over.install ?? jest.fn(async () => ({ ok: true })),
  }
}

beforeEach(() => {
  __resetPluginMarketplaceClientForTests(null)
  __resetPluginCatalogStoreForTests()
})

describe("usePluginMarketplace", () => {
  it("loads featured / popular / recent and returns ready state on mount", async () => {
    const client = makeClient()
    __resetPluginMarketplaceClientForTests(client)

    const { result } = renderHook(() => usePluginMarketplace())
    await waitFor(() => expect(result.current.state.kind).toBe("ready"))

    expect(client.searchPlugins).toHaveBeenCalled()
    expect(client.getFeaturedPlugins).toHaveBeenCalled()
    expect(client.getPopularPlugins).toHaveBeenCalled()
    expect(client.getRecentPlugins).toHaveBeenCalled()
    expect(result.current.featured).toHaveLength(1)
    expect(result.current.popular).toHaveLength(2)
    expect(result.current.recent).toHaveLength(1)
    expect(result.current.state.kind === "ready" && result.current.state.results.length).toBe(2)
  })

  it("install / uninstall toggle installingId; uninstall goes through the host path", async () => {
    const install = jest.fn(async () => ({ ok: true }))
    const client = makeClient({ install })
    __resetPluginMarketplaceClientForTests(client)

    const { result } = renderHook(() => usePluginMarketplace())
    await waitFor(() => expect(result.current.state.kind).toBe("ready"))

    await act(async () => {
      await result.current.install("p1", "1.0.0")
    })
    expect(install).toHaveBeenCalledWith("p1", "1.0.0")
    expect(result.current.installingId).toBeNull()

    await act(async () => {
      await result.current.uninstall("p1")
    })
    // The registry client has no uninstall; the manager-backed path does it.
    expect(uninstallPluginForHost).toHaveBeenCalledWith("p1")
    expect(result.current.installingId).toBeNull()
  })

  it("setQuery + refresh re-queries the marketplace", async () => {
    const search = jest.fn(async () => ({ entries: SAMPLE }))
    const client = makeClient({ search })
    __resetPluginMarketplaceClientForTests(client)

    const { result } = renderHook(() => usePluginMarketplace())
    await waitFor(() => expect(result.current.state.kind).toBe("ready"))
    expect(search).toHaveBeenCalledTimes(1)

    await act(async () => {
      result.current.setQuery("search-term")
    })
    await act(async () => {
      await result.current.refresh()
    })
    expect(search).toHaveBeenCalledWith({ query: "search-term" })
  })

  it("debounces searchPlugins automatically when setQuery changes without re-fetching curated lists", async () => {
    const search = jest.fn(async ({ query }: { query: string }) => ({
      entries: query === "beta" ? SAMPLE.slice(1) : SAMPLE,
    }))
    const featured = jest.fn(async () => SAMPLE.slice(0, 1))
    const client = makeClient({ search, featured })
    __resetPluginMarketplaceClientForTests(client)

    const { result } = renderHook(() => usePluginMarketplace())
    await waitFor(() => expect(result.current.state.kind).toBe("ready"))
    expect(search).toHaveBeenCalledTimes(1)
    expect(featured).toHaveBeenCalledTimes(1)

    act(() => {
      result.current.setQuery("b")
      result.current.setQuery("be")
      result.current.setQuery("beta")
    })

    await waitFor(() => expect(search).toHaveBeenLastCalledWith({ query: "beta" }))
    expect(search).toHaveBeenCalledTimes(2)
    expect(featured).toHaveBeenCalledTimes(1)
    expect(result.current.state.kind === "ready" && result.current.state.results).toEqual(
      SAMPLE.slice(1)
    )
  })

  it("error state captures thrown error message", async () => {
    const search = jest.fn(async () => {
      throw new Error("boom")
    })
    const client = makeClient({ search })
    __resetPluginMarketplaceClientForTests(client)

    const { result } = renderHook(() => usePluginMarketplace())
    await waitFor(() => expect(result.current.state.kind).toBe("error"))
    expect(result.current.state.kind === "error" && result.current.state.error).toBe("boom")
  })

  it("accepts client returning entries as bare array (not wrapped)", async () => {
    const search = jest.fn(async () => SAMPLE)
    const client = makeClient({ search })
    __resetPluginMarketplaceClientForTests(client)

    const { result } = renderHook(() => usePluginMarketplace())
    await waitFor(() => expect(result.current.state.kind).toBe("ready"))
    expect(result.current.state.kind === "ready" && result.current.state.results.length).toBe(2)
  })

  it("normalizes the runtime marketplace result shape and malformed optional collections", async () => {
    const search = jest.fn(async () => ({ plugins: SAMPLE, total: 2, hasMore: false }))
    const client = makeClient({
      search,
      featured: jest.fn(async () => undefined),
      popular: jest.fn(async () => null),
      recent: jest.fn(async () => ({ entries: SAMPLE })),
    })
    __resetPluginMarketplaceClientForTests(client as never)

    const { result } = renderHook(() => usePluginMarketplace())
    await waitFor(() => expect(result.current.state.kind).toBe("ready"))

    expect(result.current.state.kind === "ready" && result.current.state.results).toEqual(SAMPLE)
    expect(result.current.featured).toEqual([])
    expect(result.current.popular).toEqual([])
    expect(result.current.recent).toEqual(SAMPLE)
  })

  it("does not auto-search on mount when autoLoad is false", async () => {
    const client = makeClient()
    __resetPluginMarketplaceClientForTests(client)

    const { result } = renderHook(() => usePluginMarketplace({ autoLoad: false }))

    // Give the (suppressed) mount effect a chance to fire before asserting.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })

    expect(client.searchPlugins).not.toHaveBeenCalled()
    expect(client.getFeaturedPlugins).not.toHaveBeenCalled()
    expect(result.current.state.kind).toBe("idle")

    // Manual refresh (e.g. the Sync Registry button) still queries on demand.
    await act(async () => {
      await result.current.refresh()
    })
    expect(client.searchPlugins).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(result.current.state.kind).toBe("ready"))
  })

  it("auto-searches on mount when autoLoad defaults to true", async () => {
    const client = makeClient()
    __resetPluginMarketplaceClientForTests(client)

    const { result } = renderHook(() => usePluginMarketplace({}))
    await waitFor(() => expect(result.current.state.kind).toBe("ready"))
    expect(client.searchPlugins).toHaveBeenCalledTimes(1)
  })
})

describe("query and paging", () => {
  const entry = (id: string): PluginMarketplaceEntry => ({
    id,
    name: id,
    version: "1.0.0",
    type: "plugin",
  })
  const ids = (hook: { state: { kind: string; results?: PluginMarketplaceEntry[] } }) =>
    hook.state.results?.map(({ id }) => id)
  /** A registry whose pages hold two entries each, `b` moving from page 1 to page 2. */
  const PAGES: Record<number, string[]> = { 0: ["a", "b"], 2: ["b", "c"], 4: ["d"] }
  const pagedSearch = () =>
    jest.fn(async ({ offset = 0 }: { query: string; offset?: number }) => ({
      plugins: PAGES[offset].map(entry),
      total: 5,
      hasMore: offset < 4,
    }))

  it("searches for a controlled query from its first request", async () => {
    const search = jest.fn(async (_opts: { query: string }) => ({ entries: SAMPLE }))
    __resetPluginMarketplaceClientForTests(makeClient({ search }))
    const { result } = renderHook(() => usePluginMarketplace({ query: "kept" }))
    await waitFor(() => expect(result.current.state.kind).toBe("ready"))
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)))
    expect(search.mock.calls).toEqual([[{ query: "kept" }]])
  })

  it("reads three pages without a gap or a repeat", async () => {
    const search = pagedSearch()
    __resetPluginMarketplaceClientForTests(makeClient({ search }))
    const { result } = renderHook(() => usePluginMarketplace())
    await waitFor(() => expect(result.current.hasMore).toBe(true))
    expect(result.current.total).toBe(5)

    // Two clicks at once ask for one page.
    await act(async () => {
      await Promise.all([result.current.loadMore(), result.current.loadMore()])
    })
    expect(ids(result.current)).toEqual(["a", "b", "c"])
    expect(result.current.firstPageCount).toBe(2)
    await act(() => result.current.loadMore())
    expect(ids(result.current)).toEqual(["a", "b", "c", "d"])
    expect(result.current.hasMore).toBe(false)
    await act(() => result.current.loadMore())
    expect(search.mock.calls.map(([opts]) => opts.offset)).toEqual([undefined, 2, 4])
  })

  it("drops a page of the old query that lands after the query changed", async () => {
    let answer!: (value: unknown) => void
    const search = jest.fn(async ({ query, offset }: { query: string; offset?: number }) => {
      if (offset) return new Promise((resolve) => (answer = resolve))
      return query === "new"
        ? { plugins: [entry("n")], total: 1, hasMore: false }
        : { plugins: [entry("a")], total: 2, hasMore: true }
    })
    __resetPluginMarketplaceClientForTests(makeClient({ search }))
    const { result, rerender } = renderHook(({ query }) => usePluginMarketplace({ query }), {
      initialProps: { query: "old" },
    })
    await waitFor(() => expect(result.current.hasMore).toBe(true))
    let paging!: Promise<void>
    act(() => {
      paging = result.current.loadMore()
    })
    await waitFor(() => expect(answer).toBeDefined())
    rerender({ query: "new" })
    await waitFor(() => expect(ids(result.current)).toEqual(["n"]))
    await act(async () => {
      answer({ plugins: [entry("late")], total: 2, hasMore: false })
      await paging
    })
    expect(ids(result.current)).toEqual(["n"])
    expect(result.current).toMatchObject({ loadingMore: false, hasMore: false, total: 1 })
  })

  it("keeps the results when a page fails, and reads that page again", async () => {
    const search = pagedSearch()
    __resetPluginMarketplaceClientForTests(makeClient({ search }))
    const { result } = renderHook(() => usePluginMarketplace())
    await waitFor(() => expect(result.current.hasMore).toBe(true))
    search.mockRejectedValueOnce(new Error("HTTP 502"))
    await act(() => result.current.loadMore())
    expect(result.current).toMatchObject({ loadMoreError: "HTTP 502", loadingMore: false })
    expect(ids(result.current)).toEqual(["a", "b"])
    await act(() => result.current.loadMore())
    expect(result.current.loadMoreError).toBeNull()
    expect(ids(result.current)).toEqual(["a", "b", "c"])
  })

  it("re-reads when the registry's cache was dropped, keeping the list meanwhile", async () => {
    const search = pagedSearch()
    __resetPluginMarketplaceClientForTests(makeClient({ search }))
    const { result } = renderHook(() => usePluginMarketplace())
    const { result: closed } = renderHook(() => usePluginMarketplace({ autoLoad: false }))
    await waitFor(() => expect(result.current.hasMore).toBe(true))

    search.mockRejectedValueOnce(new Error("offline"))
    act(() => markRegistryStale())
    await waitFor(() => expect(search).toHaveBeenCalledTimes(2))
    await act(async () => {})
    // The failure costs nothing already on screen, the next page included.
    expect(ids(result.current)).toEqual(["a", "b"])
    expect(result.current.hasMore).toBe(true)

    search.mockResolvedValueOnce({ plugins: [entry("z")], total: 1, hasMore: false })
    act(() => markRegistryStale())
    await waitFor(() => expect(ids(result.current)).toEqual(["z"]))
    // A list nobody has opened yet asks for nothing.
    expect(closed.current.state.kind).toBe("idle")
    expect(search).toHaveBeenCalledTimes(3)
  })
})

/**
 * `plugin-marketplace-store` carried `setRemoteMode` / `setFallbackMode` /
 * `recordDiagnostic` with zero callers, so `PluginMarketplaceModeBanner`
 * always saw the default `"remote"` mode and returned null. Four translated
 * strings were unreachable and a degraded catalog looked exactly like a
 * healthy one.
 */
describe("source mode reporting", () => {
  beforeEach(() => {
    usePluginMarketplaceStore.setState({
      sourceState: { mode: "demo", updatedAt: "" },
      diagnostics: [],
      latestDiagnostic: undefined,
    })
  })

  it("marks the catalog remote after a successful refresh", async () => {
    __resetPluginMarketplaceClientForTests({
      searchPlugins: jest.fn(async () => []),
      getPlugin: jest.fn(async () => null),
      installPlugin: jest.fn(async () => undefined),
    })
    const { result } = renderHook(() => usePluginMarketplace({ autoLoad: false }))
    await act(async () => {
      await result.current.refresh()
    })
    expect(usePluginMarketplaceStore.getState().sourceState.mode).toBe("remote")
  })

  it("falls back to degraded and records a diagnostic when the registry throws", async () => {
    __resetPluginMarketplaceClientForTests({
      searchPlugins: jest.fn(async () => {
        throw new Error("registry unreachable")
      }),
      getPlugin: jest.fn(async () => null),
      installPlugin: jest.fn(async () => undefined),
    })
    const { result } = renderHook(() => usePluginMarketplace({ autoLoad: false }))
    await act(async () => {
      await result.current.refresh()
    })
    const state = usePluginMarketplaceStore.getState()
    expect(state.sourceState.mode).toBe("degraded")
    expect(state.sourceState.lastFailureCategory).toBe("network")
    expect(state.latestDiagnostic?.operation).toBe("search")
    expect(state.latestDiagnostic?.message).toContain("registry unreachable")
  })

  it("reads the registry client's error record instead of printing [object Object]", async () => {
    __resetPluginMarketplaceClientForTests({
      searchPlugins: jest.fn(async () => {
        throw { category: "rate_limit", message: "HTTP 429", retryable: true, status: 429 }
      }),
      getPlugin: jest.fn(async () => null),
      installPlugin: jest.fn(async () => undefined),
    })
    const { result } = renderHook(() => usePluginMarketplace({ autoLoad: false }))
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.state).toEqual({ kind: "error", error: "HTTP 429" })
    expect(usePluginMarketplaceStore.getState().sourceState.lastFailureCategory).toBe("rate_limit")
  })
})

describe("describeSearchFailure", () => {
  it("keeps an Error's message as a retryable network failure", () => {
    expect(describeSearchFailure(new Error("Failed to fetch"))).toEqual({
      message: "Failed to fetch",
      category: "network",
      retryable: true,
    })
  })

  it("maps a category the store does not know to unknown", () => {
    expect(
      describeSearchFailure({ category: "signature_invalid", message: "bad sig", retryable: false })
    ).toEqual({ message: "bad sig", category: "unknown", retryable: false })
  })

  it("stringifies anything else", () => {
    expect(describeSearchFailure("offline")).toEqual({
      message: "offline",
      category: "network",
      retryable: true,
    })
  })
})

describe("loadPluginMarketplaceClient", () => {
  const registryEntry = {
    id: "r1",
    name: "Registry One",
    version: "1.0.0",
    source: "marketplace",
    icon: "https://example.com/plugin.png",
    resolvedIcon: {
      kind: "image",
      src: "https://example.com/plugin.png",
      original: "https://example.com/plugin.png",
      transport: "remote",
    },
  }
  const market = {
    searchPluginsStrict: jest.fn(async () => ({
      plugins: [registryEntry],
      total: 1,
      hasMore: false,
    })),
    getFeaturedPlugins: jest.fn(async () => [registryEntry]),
    getPopularPlugins: jest.fn(async () => []),
    getRecentPlugins: jest.fn(async () => []),
    getPlugin: jest.fn(async () => null),
    getVersions: jest.fn(async () => [{ version: "1.0.0", changelog: "first" }]),
    installPlugin: jest.fn(),
    clearCache: jest.fn(),
  }

  beforeEach(() => {
    __resetPluginMarketplaceClientForTests(null)
    jest.clearAllMocks()
    ;(getPluginMarketplace as jest.Mock).mockReturnValue(market)
  })

  it("adapts registry entries into marketplace entries", async () => {
    const client = await loadPluginMarketplaceClient()
    expect(await client.searchPlugins({ query: "q" })).toEqual({
      plugins: [{ ...registryEntry, type: "plugin" }],
      total: 1,
      hasMore: false,
    })
    expect(market.searchPluginsStrict).toHaveBeenCalledWith({ query: "q" })
    await client.searchPlugins({ query: "q", offset: 20 })
    expect(market.searchPluginsStrict).toHaveBeenLastCalledWith({ query: "q", offset: 20 })
    client.invalidate?.()
    expect(market.clearCache).toHaveBeenCalledTimes(1)
    expect(await client.getFeaturedPlugins?.()).toEqual([{ ...registryEntry, type: "plugin" }])
    expect(await client.getVersions?.("r1")).toEqual([{ version: "1.0.0", changelog: "first" }])
  })

  it("lets an unreachable registry reject rather than read as an empty catalog", async () => {
    market.searchPluginsStrict.mockRejectedValueOnce(new Error("Failed to fetch"))
    const client = await loadPluginMarketplaceClient()
    await expect(client.searchPlugins({ query: "" })).rejects.toThrow("Failed to fetch")
  })

  it("turns a resolved install failure into a rejection", async () => {
    market.installPlugin.mockResolvedValueOnce({ success: false, error: "checksum mismatch" })
    const client = await loadPluginMarketplaceClient()
    await expect(client.installPlugin("r1")).rejects.toThrow("checksum mismatch")
  })

  it("resolves a successful install", async () => {
    market.installPlugin.mockResolvedValueOnce({ success: true })
    const client = await loadPluginMarketplaceClient()
    await expect(client.installPlugin("r1", "1.0.0")).resolves.toEqual({ success: true })
    expect(market.installPlugin).toHaveBeenCalledWith("r1", "1.0.0", { installDependencies: false })
    market.installPlugin.mockResolvedValueOnce({ success: true })
    expect(client.supportsTransactionalConfig).toBe(true)
    await client.installPlugin("r1", "1.0.0", { config: { token: "atomic" } })
    expect(market.installPlugin).toHaveBeenLastCalledWith("r1", "1.0.0", {
      config: { token: "atomic" },
      installDependencies: false,
    })
  })

  it("exposes no uninstall on the registry client", async () => {
    const client = await loadPluginMarketplaceClient()
    expect("uninstallPlugin" in client).toBe(false)
  })
})
