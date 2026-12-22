/**
 * @jest-environment jsdom
 */

import { act, renderHook, waitFor } from "@testing-library/react"

let mockVscodeAvailable = true
jest.mock("@/lib/plugin/core/vscode-loader", () => ({
  isVscodeHostAvailable: () => mockVscodeAvailable,
}))
const mockGetPlugin = jest.fn()
jest.mock("@/lib/plugin/package/marketplace", () => ({
  getPluginMarketplace: () => ({ getPlugin: mockGetPlugin }),
}))
const mockQueryExtension = jest.fn()
jest.mock("@/lib/plugin/vscode-shim/openvsx-client", () => ({
  getOpenVsxClient: () => ({ queryExtension: mockQueryExtension }),
}))

import type { PluginRow } from "@/lib/db/plugin-types"
import { usePluginCatalogStore } from "@/stores/plugin-runtime/plugin-catalog-store"
import { usePluginMarketplaceStore } from "@/stores/plugin-runtime/plugin-marketplace-store"
import { usePluginFavorites, type UsePluginFavoritesOptions } from "./use-plugin-favorites"
import type { PluginMarketplaceEntry } from "./use-plugin-marketplace"

const entry = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, name: `Name ${id}`, version: "1.0.0", type: "plugin", ...over }) as PluginMarketplaceEntry
const git = (id: string) => entry(id, { github: { owner: "Acme", repo: "Store" } })
const extension = (id: string) => entry(id, { type: "vscode-extension" })

const SOURCE = { id: "acme/store", repoRef: "acme/store", name: "Acme", addedAt: 1 }
const OPTIONS: UsePluginFavoritesOptions = {
  held: [],
  sources: { sources: [SOURCE], syncingIds: new Set() },
  installed: [] as PluginRow[],
  query: "",
  origin: "all",
  rankedKeys: null,
}
const catalog = (state: Record<string, unknown>) =>
  usePluginCatalogStore.setState({ sources: { "acme/store": { fetchedAt: 1, ...state } } })

/** Favorite the entries, the first one last, so it is listed first. */
function favorite(...entries: PluginMarketplaceEntry[]) {
  const now = jest.spyOn(Date, "now")
  entries.forEach((item, index) => {
    now.mockReturnValue(1000 - index)
    usePluginMarketplaceStore.getState().toggleFavorite(item)
  })
  now.mockRestore()
}
const render = (over: Partial<UsePluginFavoritesOptions> = {}) =>
  renderHook((props) => usePluginFavorites(props), { initialProps: { ...OPTIONS, ...over } })
const kinds = (view: ReturnType<typeof render>) =>
  Object.fromEntries(view.result.current.map(({ key, state }) => [key, state.kind]))

beforeEach(() => {
  mockVscodeAvailable = true
  mockGetPlugin.mockReset().mockResolvedValue(null)
  mockQueryExtension.mockReset().mockResolvedValue({ extensions: [] })
  usePluginCatalogStore.setState({ sources: {}, registryRevision: 0 })
  usePluginMarketplaceStore.getState().reset()
})

it("shows the entry the page holds without asking for it", () => {
  const live = entry("pdf", { name: "Renamed PDF" })
  favorite(entry("pdf"))
  const view = render({ held: [entry("pdf", { source: "builtin" }), live] })
  expect(view.result.current[0].state).toEqual({ kind: "available", entry: live })
  expect(mockGetPlugin).not.toHaveBeenCalled()
})

it("asks the registry about one it does not hold, and tells gone from unreachable", async () => {
  mockGetPlugin.mockImplementation(async (id: string) => {
    if (id === "down") throw new Error("HTTP 503")
    return id === "deep" ? entry("deep") : null
  })
  favorite(entry("deep"), entry("gone"), entry("down"))
  const view = render()
  expect(kinds(view)).toEqual({
    "registry|deep": "checking",
    "registry|gone": "checking",
    "registry|down": "checking",
  })
  await waitFor(() =>
    expect(kinds(view)).toEqual({
      "registry|deep": "available",
      "registry|gone": "unavailable",
      "registry|down": "unreachable",
    })
  )
  expect(mockGetPlugin).toHaveBeenCalledWith("down", { strict: true })

  // The header refresh dropped the registry's cache: ask again.
  mockGetPlugin.mockResolvedValue(entry("down"))
  act(() => usePluginCatalogStore.setState({ registryRevision: 1 }))
  await waitFor(() => expect(kinds(view)["registry|down"]).toBe("available"))
})

it("reads a GitHub favorite from its catalog's state", () => {
  favorite(git("tool"))
  const kindFor = (over: Partial<UsePluginFavoritesOptions> = {}) =>
    kinds(render(over))["github:acme/store|tool"]

  expect(kindFor()).toBe("checking")
  catalog({ catalog: { entries: [] } })
  expect(kindFor()).toBe("unavailable")
  expect(kindFor({ held: [git("tool")] })).toBe("available")
  catalog({ error: { message: "offline" } })
  expect(kindFor()).toBe("unreachable")
  catalog({ error: { message: "no marketplace.json", code: "no-catalog" } })
  expect(kindFor()).toBe("unavailable")
  // The person removed the source.
  expect(kindFor({ sources: { sources: [], syncingIds: new Set() } })).toBe("unavailable")
})

it("asks Open VSX for the exact extension, and not where extensions cannot run", async () => {
  mockQueryExtension.mockResolvedValue({
    extensions: [
      { namespace: "acme", name: "lint", version: "2.0.0-pre", preRelease: true, files: {} },
      { namespace: "acme", name: "lint", version: "1.4.0", files: {} },
    ],
  })
  favorite(extension("acme.lint"))
  const view = render()
  await waitFor(() => expect(kinds(view)["openvsx|acme.lint"]).toBe("available"))
  expect(mockQueryExtension).toHaveBeenCalledWith({ extensionId: "acme.lint" })
  expect(view.result.current[0].state).toMatchObject({ entry: { version: "1.4.0" } })

  mockQueryExtension.mockClear()
  mockVscodeAvailable = false
  expect(kinds(render())["openvsx|acme.lint"]).toBe("unsupported")
  expect(mockQueryExtension).not.toHaveBeenCalled()
})

it("calls a built-in one gone only once the installed plugins are read", () => {
  favorite(entry("notes", { source: "builtin" }))
  expect(kinds(render({ installed: undefined }))["builtin|notes"]).toBe("checking")
  expect(kinds(render())["builtin|notes"]).toBe("unavailable")
})

it("narrows by query, source and ranking, newest favorite first", () => {
  favorite(entry("pdf"), git("pdf"), extension("acme.pdf"), entry("notes", { source: "builtin" }))
  const keys = (over: Partial<UsePluginFavoritesOptions>) => Object.keys(kinds(render(over)))
  expect(keys({})).toEqual([
    "registry|pdf",
    "github:acme/store|pdf",
    "openvsx|acme.pdf",
    "builtin|notes",
  ])
  expect(keys({ query: " NOTES " })).toEqual(["builtin|notes"])
  expect(keys({ origin: "registry" })).toEqual(["registry|pdf"])
  expect(keys({ origin: "workspace" })).toEqual(["github:acme/store|pdf"])
  expect(keys({ origin: "vscode", query: "pdf" })).toEqual(["openvsx|acme.pdf"])
  expect(keys({ rankedKeys: new Set(["registry|pdf"]) })).toEqual(["registry|pdf"])
})
