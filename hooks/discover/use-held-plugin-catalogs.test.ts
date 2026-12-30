/**
 * @jest-environment jsdom
 */

import { act, renderHook, waitFor } from "@testing-library/react"

import type { MarketplaceCatalog } from "@/lib/plugin/package/github-marketplace"
import type { PluginMarketplaceSourceRow } from "@/lib/db/plugin-types"

const fetchAllSourceEntries = jest.fn()
jest.mock("@/lib/plugin/package/github-marketplace", () => ({
  ...jest.requireActual("@/lib/plugin/package/github-marketplace"),
  fetchAllSourceEntries: (refs: string[]) => fetchAllSourceEntries(refs),
}))
const listMarketplaceSources = jest.fn()
jest.mock("@/lib/db/plugin-marketplace-sources", () => ({
  listMarketplaceSources: () => listMarketplaceSources(),
  recordSourceSync: jest.fn(async () => {}),
}))
const listPlugins = jest.fn()
jest.mock("@/lib/db/plugins", () => ({ listPlugins: () => listPlugins() }))
// Dexie re-queries when a table changes; nothing here changes one, so a plain
// one-shot read stands in for it.
jest.mock("dexie-react-hooks", () => {
  const React = jest.requireActual("react") as typeof import("react")
  return {
    useLiveQuery: (query: () => Promise<unknown>, deps: unknown[]) => {
      const [value, setValue] = React.useState<unknown>(undefined)
      React.useEffect(() => {
        let mounted = true
        void query().then((answer) => mounted && setValue(answer))
        return () => {
          mounted = false
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, deps)
      return value
    },
  }
})

import {
  __resetPluginCatalogStoreForTests,
  usePluginCatalogStore,
} from "@/stores/plugin-runtime/plugin-catalog-store"

import { useHeldPluginCatalogs } from "./use-held-plugin-catalogs"

const row = (id: string, over: Partial<PluginMarketplaceSourceRow> = {}) =>
  ({ id, repoRef: id, name: id, addedAt: 1, ...over }) as PluginMarketplaceSourceRow
const catalog = (id: string): MarketplaceCatalog => ({
  id,
  name: `${id} plugins`,
  catalogPath: "marketplace.json",
  repoUrl: `https://github.com/${id}`,
  entries: [],
  presets: [],
  cogpacks: [],
  rejectedCogpacks: [],
})

beforeEach(() => {
  __resetPluginCatalogStoreForTests()
  listMarketplaceSources.mockReset().mockResolvedValue([])
  listPlugins.mockReset().mockResolvedValue([])
  fetchAllSourceEntries.mockReset()
})

describe("useHeldPluginCatalogs", () => {
  it("unsubscribes from the source store when global search closes", async () => {
    const original = usePluginCatalogStore.subscribe
    const removed = jest.fn()
    const subscribe = jest
      .spyOn(usePluginCatalogStore, "subscribe")
      .mockImplementation((listener) => {
        const unsubscribe = original(listener)
        return () => {
          removed()
          unsubscribe()
        }
      })
    try {
      const { rerender, unmount } = renderHook((active) => useHeldPluginCatalogs(active), {
        initialProps: false,
      })
      await act(async () => {})
      expect(subscribe).not.toHaveBeenCalled()
      rerender(true)
      await act(async () => {})
      expect(subscribe).toHaveBeenCalledTimes(1)
      rerender(false)
      await act(async () => {})
      expect(removed).toHaveBeenCalledTimes(1)
      unmount()
    } finally {
      subscribe.mockRestore()
    }
  })

  it("reads nothing while idle", async () => {
    const { result } = renderHook(() => useHeldPluginCatalogs(false))
    await act(async () => {})
    expect(result.current).toMatchObject({ catalogs: [], loading: false, error: null })
    expect(listMarketplaceSources).not.toHaveBeenCalled()
    expect(listPlugins).not.toHaveBeenCalled()
  })

  it("shows what the session holds and requests nothing for the rest", async () => {
    listMarketplaceSources.mockResolvedValue([
      row("acme/held"),
      row("acme/failed"),
      row("acme/unread"),
      row("acme/failed-before", { lastError: "GitHub API 500" }),
      row("no-reference", { repoRef: "" }),
    ])
    listPlugins.mockResolvedValue([{ id: "pdf" }])
    usePluginCatalogStore.setState({
      sources: {
        "acme/held": { catalog: catalog("acme/held"), fetchedAt: 0 },
        "acme/failed": {
          catalog: catalog("acme/failed"),
          error: { message: "offline" },
          fetchedAt: 0,
        },
      },
    })

    const { result } = renderHook(() => useHeldPluginCatalogs(true))
    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(
      result.current.catalogs.map(({ id, name, catalog, error }) => [id, name, !!catalog, error])
    ).toEqual([
      ["acme/held", "acme/held plugins", true, undefined],
      ["acme/failed", "acme/failed plugins", true, "offline"],
      ["acme/unread", "acme/unread", false, undefined],
      ["acme/failed-before", "acme/failed-before", false, "GitHub API 500"],
    ])
    expect(listPlugins).not.toHaveBeenCalled()
    expect(fetchAllSourceEntries).not.toHaveBeenCalled()
  })

  it("reads only the missing and failed catalogs when asked", async () => {
    listMarketplaceSources.mockResolvedValue([
      row("acme/held"),
      row("acme/failed"),
      row("acme/new"),
    ])
    usePluginCatalogStore.setState({
      sources: {
        // Long past the store's own freshness window: still held, so not re-read.
        "acme/held": { catalog: catalog("acme/held"), fetchedAt: 0 },
        "acme/failed": { error: { message: "offline" }, fetchedAt: Date.now() },
      },
    })
    let answer: () => void = () => {}
    fetchAllSourceEntries.mockImplementation(
      (refs: string[]) =>
        new Promise((resolve) => {
          answer = () =>
            resolve({
              results: refs.map((ref) => ({ repoRef: ref, ok: true, catalog: catalog(ref) })),
            })
        })
    )
    const { result } = renderHook(() => useHeldPluginCatalogs(true))
    await waitFor(() => expect(result.current.catalogs).toHaveLength(3))

    let done: Promise<void> = Promise.resolve()
    act(() => {
      done = result.current.readMissing()
    })
    expect(fetchAllSourceEntries).toHaveBeenCalledTimes(1)
    expect(fetchAllSourceEntries).toHaveBeenCalledWith(["acme/failed", "acme/new"])
    expect(result.current.catalogs.map(({ reading }) => reading)).toEqual([false, true, true])

    await act(async () => {
      answer()
      await done
    })
    expect(result.current.catalogs.every(({ catalog, error }) => catalog && !error)).toBe(true)
  })

  it("says why the saved sources could not be read", async () => {
    const failure = new Error("sources table is corrupt")
    listMarketplaceSources.mockRejectedValue(failure)
    const { result } = renderHook(() => useHeldPluginCatalogs(true))
    await waitFor(() => expect(result.current.error).toBe(failure))
    expect(result.current).toMatchObject({ catalogs: [], loading: false })
  })
})
