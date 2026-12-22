import type { MarketplaceCatalog } from "@/lib/plugin/package/github-marketplace"

const recordSourceSync = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/db/plugin-marketplace-sources", () => ({
  recordSourceSync: (...args: unknown[]) => recordSourceSync(...args),
}))
const fetchAllSourceEntries = jest.fn()
const fetchSourceResult = jest.fn()
jest.mock("@/lib/plugin/package/github-marketplace", () => ({
  fetchAllSourceEntries: (refs: string[]) => fetchAllSourceEntries(refs),
  fetchSourceResult: (ref: string) => fetchSourceResult(ref),
}))

import {
  SOURCE_CATALOG_FRESH_MS,
  __resetPluginCatalogStoreForTests,
  loadSourceCatalogs,
  refreshSourceCatalog,
  seedSourceCatalog,
  usePluginCatalogStore,
} from "./plugin-catalog-store"

const A = { id: "a", repoRef: "acme/a" }
const B = { id: "b", repoRef: "acme/b" }
const catalog = (name: string): MarketplaceCatalog => ({
  id: name,
  name,
  catalogPath: "marketplace.json",
  repoUrl: "https://github.com/acme/a",
  entries: [],
  presets: [],
  cogpacks: [],
  rejectedCogpacks: [],
})
const ok = (repoRef: string, name: string) => ({ repoRef, ok: true, catalog: catalog(name) })
const held = (ref: string) => usePluginCatalogStore.getState().sources[ref]

beforeEach(() => {
  __resetPluginCatalogStoreForTests()
  recordSourceSync.mockClear()
  fetchSourceResult.mockReset()
  fetchAllSourceEntries.mockReset().mockImplementation(async (refs: string[]) => ({
    results: refs.map((ref) => ok(ref, "first")),
  }))
})
afterEach(() => jest.restoreAllMocks())

it("reads only the references without a recent answer", async () => {
  await loadSourceCatalogs([A])
  await loadSourceCatalogs([A, B])
  expect(fetchAllSourceEntries.mock.calls).toEqual([[["acme/a"]], [["acme/b"]]])

  const later = Date.now() + SOURCE_CATALOG_FRESH_MS + 1
  jest.spyOn(Date, "now").mockReturnValue(later)
  await loadSourceCatalogs([A])
  expect(fetchAllSourceEntries).toHaveBeenCalledTimes(3)
})

it("drops the answer of a read that a refresh overtook", async () => {
  let answerOld!: (value: unknown) => void
  fetchAllSourceEntries.mockReturnValue(new Promise((resolve) => (answerOld = resolve)))
  const old = loadSourceCatalogs([A, B])
  fetchSourceResult.mockResolvedValue(ok("acme/a", "refreshed"))
  await refreshSourceCatalog(A)
  // The other reference is still on its way, and only that one.
  expect([...usePluginCatalogStore.getState().loadingRefs]).toEqual(["acme/b"])

  answerOld({ results: [ok("acme/a", "old"), ok("acme/b", "old")] })
  await old
  expect(held("acme/a").catalog?.name).toBe("refreshed")
  expect(held("acme/b").catalog?.name).toBe("old")
  expect(recordSourceSync.mock.calls.map(([id]) => id)).toEqual(["a", "b"])
  expect(usePluginCatalogStore.getState().loadingRefs.size).toBe(0)
})

it("keeps the last catalog when GitHub cannot be reached, not when it is gone", async () => {
  seedSourceCatalog("acme/a", catalog("seeded"))
  fetchSourceResult.mockResolvedValue({ repoRef: "acme/a", ok: false, message: "GitHub API 403" })
  await refreshSourceCatalog(A)
  expect(held("acme/a")).toMatchObject({
    catalog: { name: "seeded" },
    error: { message: "GitHub API 403" },
  })
  // A failed source is read again by the next view, recent or not.
  await loadSourceCatalogs([A])
  expect(fetchAllSourceEntries).toHaveBeenCalledTimes(1)
  expect(held("acme/a").error).toBeUndefined()

  fetchSourceResult.mockResolvedValue({
    repoRef: "acme/a",
    ok: false,
    message: "none",
    code: "no-catalog",
  })
  await refreshSourceCatalog(A)
  expect(held("acme/a").catalog).toBeUndefined()
})

it("stops loading when a read throws", async () => {
  fetchAllSourceEntries.mockRejectedValue(new Error("boom"))
  await expect(loadSourceCatalogs([A])).rejects.toThrow("boom")
  expect(usePluginCatalogStore.getState().loadingRefs.size).toBe(0)
})
