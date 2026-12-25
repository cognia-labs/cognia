/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react"
import { useGithubMarketplaceSources, canonicalSourceId } from "./use-github-marketplace-sources"
import { __resetPluginCatalogStoreForTests } from "@/stores/plugin-runtime/plugin-catalog-store"
import type {
  GithubMarketplaceEntry,
  MarketplaceCatalog,
  MarketplacePreset,
} from "@/lib/plugin/package/github-marketplace"

let liveRows: unknown
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => liveRows,
}))

const listMarketplaceSources = jest.fn()
const addMarketplaceSource = jest.fn()
const removeMarketplaceSource = jest.fn()
const recordSourceSync = jest.fn()
jest.mock("@/lib/db/plugin-marketplace-sources", () => ({
  listMarketplaceSources: () => listMarketplaceSources(),
  addMarketplaceSource: (...a: unknown[]) => addMarketplaceSource(...a),
  removeMarketplaceSource: (...a: unknown[]) => removeMarketplaceSource(...a),
  recordSourceSync: (...a: unknown[]) => recordSourceSync(...a),
}))

const fetchAllSourceEntries = jest.fn()
const fetchMarketplaceCatalog = jest.fn()
jest.mock("@/lib/plugin/package/github-marketplace", () => ({
  fetchAllSourceEntries: (...a: unknown[]) => fetchAllSourceEntries(...a),
  fetchMarketplaceCatalog: (...a: unknown[]) => fetchMarketplaceCatalog(...a),
  // The real one wraps `fetchMarketplaceCatalog`; mirrored here over the mock
  // so single-source refreshes read the same double.
  fetchSourceResult: async (repoRef: string) => {
    try {
      return { repoRef, ok: true, catalog: await fetchMarketplaceCatalog(repoRef) }
    } catch (err) {
      return {
        repoRef,
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        ...((err as { code?: string }).code ? { code: (err as { code: string }).code } : {}),
      }
    }
  },
}))

function entry(id: string): GithubMarketplaceEntry {
  return {
    id,
    name: id,
    version: "",
    type: "plugin",
    source: "git",
    github: { owner: "acme", repo: "repo" },
  }
}

function preset(
  id: string,
  memberIds: string[] = [],
  missingPlugins: string[] = []
): MarketplacePreset {
  return { id, name: id.split(":").pop()!, members: memberIds.map(entry), missingPlugins }
}

function catalogFor(
  repoRef: string,
  entryIds: string[],
  name = "Acme",
  presets: MarketplacePreset[] = []
): MarketplaceCatalog {
  return {
    id: repoRef,
    name,
    catalogPath: "marketplace.json",
    repoUrl: `https://github.com/${repoRef}`,
    entries: entryIds.map(entry),
    presets,
    cogpacks: [],
    rejectedCogpacks: [],
  }
}

/** `fetchAllSourceEntries`-shaped result built from per-source catalogs. */
function allEntriesResult(
  catalogs: Array<{ repoRef: string; entryIds: string[]; presets?: MarketplacePreset[] }>
) {
  const results = catalogs.map((c) => ({
    repoRef: c.repoRef,
    ok: true as const,
    catalog: catalogFor(c.repoRef, c.entryIds, "Acme", c.presets),
  }))
  return { entries: results.flatMap((r) => r.catalog.entries), errors: [], results }
}

describe("canonicalSourceId", () => {
  it("normalizes URLs and shorthand to owner/repo[@ref]", () => {
    expect(canonicalSourceId("https://github.com/acme/store")).toBe("acme/store")
    expect(canonicalSourceId("acme/store@v2")).toBe("acme/store@v2")
  })
})

describe("useGithubMarketplaceSources", () => {
  beforeEach(() => {
    liveRows = []
    __resetPluginCatalogStoreForTests()
    fetchAllSourceEntries.mockReset().mockResolvedValue({ entries: [], errors: [], results: [] })
    fetchMarketplaceCatalog.mockReset()
    addMarketplaceSource.mockReset()
    removeMarketplaceSource.mockReset()
    recordSourceSync.mockReset()
  })

  it("tells saved sources that are still being read from none", () => {
    liveRows = undefined
    const { result, rerender } = renderHook(() => useGithubMarketplaceSources())
    expect(result.current).toMatchObject({ sources: [], sourcesLoaded: false })
    liveRows = []
    rerender()
    expect(result.current).toMatchObject({ sources: [], sourcesLoaded: true })
  })

  it("loads catalog entries for saved sources", async () => {
    liveRows = [{ id: "acme/store", repoRef: "acme/store", name: "Acme", addedAt: 1 }]
    fetchAllSourceEntries.mockResolvedValue(
      allEntriesResult([{ repoRef: "acme/store", entryIds: ["acme/store:Alpha"] }])
    )
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await waitFor(() => expect(result.current.entries).toHaveLength(1))
    expect(fetchAllSourceEntries).toHaveBeenCalledWith(["acme/store"])
  })

  it("orders entries by the source list, not by which fetch resolved first", async () => {
    liveRows = [
      { id: "a/one", repoRef: "a/one", name: "One", addedAt: 2 },
      { id: "b/two", repoRef: "b/two", name: "Two", addedAt: 1 },
    ]
    // Deliberately reversed: the merged list must still follow the row order.
    fetchAllSourceEntries.mockResolvedValue(
      allEntriesResult([
        { repoRef: "b/two", entryIds: ["b:1"] },
        { repoRef: "a/one", entryIds: ["a:1"] },
      ])
    )
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await waitFor(() => expect(result.current.entries).toHaveLength(2))
    expect(result.current.entries.map((e) => e.id)).toEqual(["a:1", "b:1"])
  })

  it("collects catalog presets in the same per-source order as entries", async () => {
    liveRows = [
      { id: "a/one", repoRef: "a/one", name: "One", addedAt: 2 },
      { id: "b/two", repoRef: "b/two", name: "Two", addedAt: 1 },
    ]
    // Deliberately reversed, same as the entries ordering test.
    fetchAllSourceEntries.mockResolvedValue(
      allEntriesResult([
        { repoRef: "b/two", entryIds: ["b:1"], presets: [preset("b/two:bundle")] },
        { repoRef: "a/one", entryIds: ["a:1"], presets: [preset("a/one:starter", ["a:1"])] },
      ])
    )
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await waitFor(() => expect(result.current.presets).toHaveLength(2))
    expect(result.current.presets.map((p) => p.id)).toEqual(["a/one:starter", "b/two:bundle"])
  })

  it("yields no presets for a source whose fetch failed", async () => {
    liveRows = [
      { id: "acme/good", repoRef: "acme/good", name: "Good", addedAt: 2 },
      { id: "acme/bad", repoRef: "acme/bad", name: "Bad", addedAt: 1 },
    ]
    fetchAllSourceEntries.mockResolvedValue({
      entries: [entry("acme/good:Alpha")],
      errors: [{ repoRef: "acme/bad", message: "no marketplace.json" }],
      results: [
        {
          repoRef: "acme/good",
          ok: true,
          catalog: catalogFor("acme/good", ["acme/good:Alpha"], "Good", [
            preset("acme/good:starter"),
          ]),
        },
        { repoRef: "acme/bad", ok: false, message: "no marketplace.json" },
      ],
    })
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await waitFor(() => expect(result.current.presets).toHaveLength(1))
    expect(result.current.presets.map((p) => p.id)).toEqual(["acme/good:starter"])
  })

  it("records each fetch outcome against its own source", async () => {
    liveRows = [
      { id: "acme/good", repoRef: "acme/good", name: "Good", addedAt: 2 },
      { id: "acme/bad", repoRef: "acme/bad", name: "Bad", addedAt: 1 },
    ]
    fetchAllSourceEntries.mockResolvedValue({
      entries: [entry("acme/good:Alpha")],
      errors: [{ repoRef: "acme/bad", message: "no marketplace.json" }],
      results: [
        { repoRef: "acme/good", ok: true, catalog: catalogFor("acme/good", ["acme/good:Alpha"]) },
        { repoRef: "acme/bad", ok: false, message: "no marketplace.json" },
      ],
    })
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await waitFor(() => expect(recordSourceSync).toHaveBeenCalledTimes(2))
    expect(recordSourceSync).toHaveBeenCalledWith("acme/good", {
      ok: true,
      pluginCount: 1,
      name: "Acme",
    })
    expect(recordSourceSync).toHaveBeenCalledWith("acme/bad", {
      ok: false,
      message: "no marketplace.json",
    })
    expect(result.current.errors).toEqual([{ repoRef: "acme/bad", message: "no marketplace.json" }])
  })

  it("preview() fetches without persisting anything", async () => {
    const catalog = catalogFor("acme/store", ["acme/store:Alpha"])
    fetchMarketplaceCatalog.mockResolvedValue(catalog)
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await act(async () => {
      await expect(result.current.preview("acme/store")).resolves.toBe(catalog)
    })
    expect(addMarketplaceSource).not.toHaveBeenCalled()
  })

  it("commitPreview() persists from an already-fetched catalog, with no second fetch", async () => {
    const { result, rerender } = renderHook(() => useGithubMarketplaceSources())
    await act(async () => {
      await result.current.commitPreview(
        "https://github.com/acme/store",
        catalogFor("acme/store", ["a", "b"], "Acme Plugins")
      )
    })
    liveRows = [
      { id: "acme/store", repoRef: "https://github.com/acme/store", name: "Acme", addedAt: 1 },
    ]
    rerender()
    await act(async () => {})
    expect(result.current.entries.map((e) => e.id)).toEqual(["a", "b"])
    expect(fetchAllSourceEntries).not.toHaveBeenCalled()
    expect(fetchMarketplaceCatalog).not.toHaveBeenCalled()
    expect(addMarketplaceSource).toHaveBeenCalledWith({
      id: "acme/store",
      repoRef: "https://github.com/acme/store",
      name: "Acme Plugins",
      pluginCount: 2,
      lastSyncedAt: expect.any(Number),
    })
  })

  it("add() validates the repo then persists with a canonical id", async () => {
    fetchMarketplaceCatalog.mockResolvedValue(catalogFor("acme/store", ["a"], "Acme"))
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await act(async () => {
      await result.current.add("https://github.com/acme/store")
    })
    expect(fetchMarketplaceCatalog).toHaveBeenCalledWith("https://github.com/acme/store")
    expect(addMarketplaceSource).toHaveBeenCalledWith({
      id: "acme/store",
      repoRef: "https://github.com/acme/store",
      name: "Acme",
      pluginCount: 1,
      lastSyncedAt: expect.any(Number),
    })
  })

  it("subscribe() persists a source without requiring a catalog yet", async () => {
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await act(async () => {
      await result.current.subscribe("cognia-labs/cognia-plugins")
    })
    expect(fetchMarketplaceCatalog).not.toHaveBeenCalled()
    expect(addMarketplaceSource).toHaveBeenCalledWith({
      id: "cognia-labs/cognia-plugins",
      repoRef: "cognia-labs/cognia-plugins",
      name: "cognia-labs/cognia-plugins",
    })
  })

  it("collects catalog cogpacks and malformed pins per source", async () => {
    liveRows = [{ id: "acme/store", repoRef: "acme/store", name: "Acme", addedAt: 1 }]
    const catalog = {
      ...catalogFor("acme/store", []),
      cogpacks: [
        {
          id: "acme/store:Pack",
          name: "Pack",
          location: { kind: "https", url: "https://example.com/p.cogpack" },
          sha256: "a".repeat(64),
          publisherKey: "k",
          catalogId: "acme/store",
        },
      ],
      rejectedCogpacks: [{ index: 1, name: "Bad", issue: "invalid-sha256" }],
    }
    fetchAllSourceEntries.mockResolvedValue({
      entries: [],
      errors: [],
      results: [{ repoRef: "acme/store", ok: true, catalog }],
    })
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await waitFor(() => expect(result.current.cogpacks).toHaveLength(1))
    expect(result.current.cogpacks[0].name).toBe("Pack")
    expect(result.current.rejectedCogpacks).toEqual([
      { repoRef: "acme/store", rejected: [{ index: 1, name: "Bad", issue: "invalid-sha256" }] },
    ])
  })

  it("keeps the failure code so the surface can word a missing catalog", async () => {
    liveRows = [{ id: "acme/none", repoRef: "acme/none", name: "acme/none", addedAt: 1 }]
    fetchAllSourceEntries.mockResolvedValue({
      entries: [],
      errors: [],
      results: [
        {
          repoRef: "acme/none",
          ok: false,
          message: "no marketplace.json found in this repository",
          code: "no-catalog",
        },
      ],
    })
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await waitFor(() => expect(result.current.errors).toHaveLength(1))
    expect(result.current.errors[0]).toEqual({
      repoRef: "acme/none",
      message: "no marketplace.json found in this repository",
      code: "no-catalog",
    })
  })

  it("add() throws (no persist) when the repo has no catalog", async () => {
    fetchMarketplaceCatalog.mockRejectedValue(new Error("no marketplace.json found"))
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await expect(result.current.add("acme/empty")).rejects.toThrow(/no marketplace.json/i)
    expect(addMarketplaceSource).not.toHaveBeenCalled()
  })

  it("refreshSource() refetches one source and clears its stale error", async () => {
    liveRows = [
      { id: "acme/bad", repoRef: "acme/bad", name: "Bad", addedAt: 2 },
      { id: "acme/other", repoRef: "acme/other", name: "Other", addedAt: 1 },
    ]
    fetchAllSourceEntries.mockResolvedValue({
      entries: [entry("other:1")],
      errors: [{ repoRef: "acme/bad", message: "rate limited" }],
      results: [
        { repoRef: "acme/bad", ok: false, message: "rate limited" },
        { repoRef: "acme/other", ok: true, catalog: catalogFor("acme/other", ["other:1"]) },
      ],
    })
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await waitFor(() => expect(result.current.errors).toHaveLength(1))

    fetchMarketplaceCatalog.mockResolvedValue(catalogFor("acme/bad", ["bad:1"]))
    await act(async () => {
      await result.current.refreshSource("acme/bad")
    })

    // Only the one source was refetched…
    expect(fetchMarketplaceCatalog).toHaveBeenCalledTimes(1)
    expect(fetchMarketplaceCatalog).toHaveBeenCalledWith("acme/bad")
    // …its error is gone, and the other source's entries survived.
    expect(result.current.errors).toEqual([])
    expect(result.current.entries.map((e) => e.id)).toEqual(["bad:1", "other:1"])
  })

  it("refreshSource() records a failure and keeps the source listed", async () => {
    liveRows = [{ id: "acme/bad", repoRef: "acme/bad", name: "Bad", addedAt: 1 }]
    const { result } = renderHook(() => useGithubMarketplaceSources())
    fetchMarketplaceCatalog.mockRejectedValue(new Error("GitHub API 403"))
    await act(async () => {
      await result.current.refreshSource("acme/bad")
    })
    expect(recordSourceSync).toHaveBeenCalledWith("acme/bad", {
      ok: false,
      message: "GitHub API 403",
    })
    expect(result.current.errors).toEqual([{ repoRef: "acme/bad", message: "GitHub API 403" }])
    expect(result.current.syncingIds.size).toBe(0)
  })

  // `useLiveQuery` yields undefined on the first tick, before Dexie answers.
  it("renders empty rather than crashing before Dexie answers", () => {
    liveRows = undefined
    const { result } = renderHook(() => useGithubMarketplaceSources())
    expect(result.current.sources).toEqual([])
    expect(result.current.entries).toEqual([])
    expect(fetchAllSourceEntries).not.toHaveBeenCalled()
  })

  it("refreshSource() stringifies a non-Error rejection", async () => {
    liveRows = [{ id: "acme/bad", repoRef: "acme/bad", name: "Bad", addedAt: 1 }]
    const { result } = renderHook(() => useGithubMarketplaceSources())
    fetchMarketplaceCatalog.mockRejectedValue("socket hang up")
    await act(async () => {
      await result.current.refreshSource("acme/bad")
    })
    expect(result.current.errors).toEqual([{ repoRef: "acme/bad", message: "socket hang up" }])
  })

  it("remove() deletes the row", async () => {
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await act(async () => {
      await result.current.remove("acme/store")
    })
    expect(removeMarketplaceSource).toHaveBeenCalledWith("acme/store")
  })

  it("refresh() re-runs the full load", async () => {
    liveRows = [{ id: "acme/store", repoRef: "acme/store", name: "Acme", addedAt: 1 }]
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await waitFor(() => expect(fetchAllSourceEntries).toHaveBeenCalledTimes(1))
    await act(async () => {
      await result.current.refresh()
    })
    await waitFor(() => expect(fetchAllSourceEntries).toHaveBeenCalledTimes(2))
  })

  // Health is bookkeeping about the fetch; letting its write reject would take
  // down the load that already produced the entries.
  it("keeps the catalog when the health write fails", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    liveRows = [{ id: "acme/store", repoRef: "acme/store", name: "Acme", addedAt: 1 }]
    fetchAllSourceEntries.mockResolvedValue(
      allEntriesResult([{ repoRef: "acme/store", entryIds: ["acme/store:Alpha"] }])
    )
    recordSourceSync.mockRejectedValue(new Error("db closed"))
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await waitFor(() => expect(result.current.entries).toHaveLength(1))
    await waitFor(() => expect(warn).toHaveBeenCalled())
    expect(result.current.loading).toBe(false)
    warn.mockRestore()
  })

  // A row with no repo reference can never yield a catalog. Fetching it would
  // spend GitHub API budget to guarantee a failure, then write that failure back
  // as the row's health — bad data turned into a permanent phantom error.
  it("never fetches for rows that carry no repo reference", async () => {
    liveRows = [
      { id: "no-ref", name: "Broken", addedAt: 3 },
      { id: "blank", repoRef: "   ", name: "Blank", addedAt: 2 },
    ]
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(fetchAllSourceEntries).not.toHaveBeenCalled()
    expect(recordSourceSync).not.toHaveBeenCalled()
    expect(result.current.entries).toEqual([])
    expect(result.current.errors).toEqual([])
    // The rows still surface in the sources list — they're unfetchable, not hidden.
    expect(result.current.sources).toHaveLength(2)
  })

  it("fetches only the fetchable refs when a blank one sits alongside a real one", async () => {
    liveRows = [
      { id: "blank", repoRef: "", name: "Blank", addedAt: 2 },
      { id: "acme/store", repoRef: "acme/store", name: "Acme", addedAt: 1 },
    ]
    fetchAllSourceEntries.mockResolvedValue(
      allEntriesResult([{ repoRef: "acme/store", entryIds: ["acme/store:Alpha"] }])
    )
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await waitFor(() => expect(result.current.entries).toHaveLength(1))
    expect(fetchAllSourceEntries).toHaveBeenCalledWith(["acme/store"])
  })

  // The read belongs to the shared catalog, not to the view that asked: another
  // view may be showing it, and the row must say what the catalog now holds.
  it("keeps a load that settles after its view unmounted", async () => {
    liveRows = [{ id: "acme/store", repoRef: "acme/store", name: "Acme", addedAt: 1 }]
    let settle!: (value: unknown) => void
    fetchAllSourceEntries.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve
      })
    )
    const { unmount } = renderHook(() => useGithubMarketplaceSources())
    await waitFor(() => expect(fetchAllSourceEntries).toHaveBeenCalled())

    unmount()
    await act(async () => {
      settle(allEntriesResult([{ repoRef: "acme/store", entryIds: ["acme/store:Alpha"] }]))
    })
    expect(recordSourceSync).toHaveBeenCalledTimes(1)
    const { result } = renderHook(() => useGithubMarketplaceSources())
    expect(result.current.entries).toHaveLength(1)
  })

  it("never starts a load when the hook unmounts before the scheduled fetch runs", async () => {
    liveRows = [{ id: "acme/store", repoRef: "acme/store", name: "Acme", addedAt: 1 }]
    const { unmount } = renderHook(() => useGithubMarketplaceSources())
    unmount()
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(fetchAllSourceEntries).not.toHaveBeenCalled()
  })

  it("shares one read between views, and a mount soon after reuses it", async () => {
    liveRows = [{ id: "acme/store", repoRef: "acme/store", name: "Acme", addedAt: 1 }]
    fetchAllSourceEntries.mockResolvedValue(
      allEntriesResult([{ repoRef: "acme/store", entryIds: ["acme/store:Alpha"] }])
    )
    const grid = renderHook(() => useGithubMarketplaceSources())
    const dialog = renderHook(() => useGithubMarketplaceSources())
    await waitFor(() => expect(grid.result.current.entries).toHaveLength(1))
    expect(dialog.result.current.entries).toHaveLength(1)
    dialog.unmount()
    renderHook(() => useGithubMarketplaceSources())
    await act(async () => {})
    expect(fetchAllSourceEntries).toHaveBeenCalledTimes(1)
    expect(recordSourceSync).toHaveBeenCalledTimes(1)
  })

  it("a refresh in one view shows in the other, and resolves when it is done", async () => {
    liveRows = [{ id: "acme/store", repoRef: "acme/store", name: "Acme", addedAt: 1 }]
    const grid = renderHook(() => useGithubMarketplaceSources())
    const dialog = renderHook(() => useGithubMarketplaceSources())
    await act(async () => {})
    let settle!: (value: MarketplaceCatalog) => void
    fetchMarketplaceCatalog.mockReturnValue(new Promise((resolve) => (settle = resolve)))
    let pending!: Promise<void>
    act(() => {
      pending = dialog.result.current.refreshSource("acme/store")
    })
    expect(grid.result.current.loading).toBe(true)
    expect([...dialog.result.current.syncingIds]).toEqual(["acme/store"])
    await act(async () => {
      settle(catalogFor("acme/store", ["new"]))
      await pending
    })
    expect(grid.result.current.entries.map((e) => e.id)).toEqual(["new"])
    expect(grid.result.current.loading).toBe(false)
  })

  it("refreshSource() is a no-op for an id that is no longer saved", async () => {
    liveRows = []
    const { result } = renderHook(() => useGithubMarketplaceSources())
    await act(async () => {
      await result.current.refreshSource("acme/gone")
    })
    expect(fetchMarketplaceCatalog).not.toHaveBeenCalled()
    expect(recordSourceSync).not.toHaveBeenCalled()
  })
})
