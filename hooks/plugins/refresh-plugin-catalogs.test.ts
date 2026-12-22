/**
 * @jest-environment jsdom
 */

const listMarketplaceSources = jest.fn()
jest.mock("@/lib/db/plugin-marketplace-sources", () => ({
  listMarketplaceSources: () => listMarketplaceSources(),
  recordSourceSync: jest.fn(async () => undefined),
}))
const fetchAllSourceEntries = jest.fn()
jest.mock("@/lib/plugin/package/github-marketplace", () => ({
  fetchAllSourceEntries: (refs: string[]) => fetchAllSourceEntries(refs),
  fetchSourceResult: jest.fn(),
}))

import {
  __resetPluginCatalogStoreForTests,
  usePluginCatalogStore,
} from "@/stores/plugin-runtime/plugin-catalog-store"
import { usePluginMarketplaceStore } from "@/stores/plugin-runtime/plugin-marketplace-store"
import { refreshPluginCatalogs } from "./refresh-plugin-catalogs"
import { __resetPluginMarketplaceClientForTests } from "./use-plugin-marketplace"

const ENTRY = { id: "a", name: "A", version: "1.0.0", type: "plugin" }
const invalidate = jest.fn()
const searchPlugins = jest.fn()

beforeEach(() => {
  __resetPluginCatalogStoreForTests()
  usePluginMarketplaceStore.setState({ sourceState: { mode: "remote" }, diagnostics: [] })
  invalidate.mockReset()
  searchPlugins.mockReset().mockResolvedValue({ plugins: [ENTRY] })
  __resetPluginMarketplaceClientForTests({
    searchPlugins,
    invalidate,
    getPlugin: async () => null,
    installPlugin: async () => undefined,
  })
  listMarketplaceSources.mockReset().mockResolvedValue([
    { id: "acme/good", repoRef: "acme/good", name: "Good", addedAt: 2 },
    { id: "acme/bad", repoRef: "acme/bad", name: "Bad", addedAt: 1 },
  ])
  fetchAllSourceEntries.mockReset().mockImplementation(async (refs: string[]) => ({
    results: refs.map((repoRef) =>
      repoRef === "acme/bad"
        ? { repoRef, ok: false, message: "GitHub API 403" }
        : { repoRef, ok: true, catalog: { name: "Good", entries: [ENTRY], presets: [] } }
    ),
  }))
})

it("reads past the registry's cache and tells the mounted lists", async () => {
  const order: string[] = []
  invalidate.mockImplementation(() => order.push("invalidate"))
  searchPlugins.mockImplementation(async () => {
    order.push("search")
    return { plugins: [ENTRY] }
  })
  await refreshPluginCatalogs()
  expect(order).toEqual(["invalidate", "search"])
  expect(usePluginCatalogStore.getState().registryRevision).toBe(1)
})

it("reports each source, and updates the catalogs the views show", async () => {
  expect(await refreshPluginCatalogs()).toEqual({
    outcomes: [
      { ok: true },
      { repoRef: "acme/good", ok: true },
      { repoRef: "acme/bad", ok: false, message: "GitHub API 403" },
    ],
    registryEntries: [ENTRY],
  })
  const { sources } = usePluginCatalogStore.getState()
  expect(sources["acme/good"].catalog?.entries).toEqual([ENTRY])
  expect(sources["acme/bad"].error).toEqual({ message: "GitHub API 403" })
  // Another refresh reads again although the first answer is recent.
  await refreshPluginCatalogs()
  expect(fetchAllSourceEntries).toHaveBeenCalledTimes(2)
})

it("reports a registry that did not answer without dropping the others", async () => {
  searchPlugins.mockRejectedValue({ category: "network", message: "HTTP 503", retryable: true })
  const report = await refreshPluginCatalogs()
  expect(report.outcomes[0]).toEqual({ ok: false, message: "HTTP 503" })
  expect(report.outcomes[1]).toEqual({ repoRef: "acme/good", ok: true })
  expect(report.registryEntries).toEqual([])
  expect(usePluginMarketplaceStore.getState().sourceState.mode).toBe("degraded")
})
