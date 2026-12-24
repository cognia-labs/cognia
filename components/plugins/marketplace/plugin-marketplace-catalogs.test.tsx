/**
 * @jest-environment jsdom
 *
 * Discover over its real catalog hooks: one query for every source, server
 * paging, and how many requests the page costs. `plugin-marketplace.test.tsx`
 * covers the surface itself over a stubbed GitHub hook.
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
  useLocale: () => "en",
  useFormatter: () => ({ relativeTime: () => "now" }),
  useNow: () => new Date(0),
}))
jest.mock("@/lib/native/opener", () => ({ openUrl: jest.fn() }))
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock("@/lib/plugin/core/vscode-loader", () => ({ isVscodeHostAvailable: () => true }))
jest.mock("../cogpacks/use-cogpack-import", () => ({
  useCogpackImport: () => ({ review: jest.fn(), element: null }),
}))
jest.mock("../dialogs/plugin-install-from-github-dialog", () => ({
  PluginInstallFromGithubDialog: () => null,
}))
jest.mock("@/lib/plugin/vscode-shim/openvsx-client", () => ({ getOpenVsxClient: jest.fn() }))
jest.mock("@/lib/plugin/vscode-shim/openvsx-install-flow", () => ({
  createOpenVsxInstallClient: () => ({}),
}))

// `useLiveQuery` hands back whatever array its query returns, so each table
// stays a stable reference between renders.
let mockSourceRows: Array<{ id: string; repoRef: string; name: string; addedAt: number }> = []
let mockBuiltinRows: unknown[] = []
let mockInstalledRows: unknown[] = []
let mockUsage: unknown[] = []
jest.mock("@/lib/plugin/telemetry/query", () => ({
  listPluginUsageSummaries: async () => mockUsage,
}))
const mockLookUp = jest.fn()
jest.mock("@/lib/plugin/package/marketplace", () => ({
  ...jest.requireActual("@/lib/plugin/package/marketplace"),
  getPluginMarketplace: () => ({ getPlugin: mockLookUp }),
}))
jest.mock("dexie-react-hooks", () => ({ useLiveQuery: (query: () => unknown) => query() }))
jest.mock("@/lib/db/plugins", () => ({
  listPlugins: () => mockInstalledRows,
  listPluginsBySource: () => mockBuiltinRows,
}))
const mockRecordSourceSync = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/db/plugin-marketplace-sources", () => ({
  listMarketplaceSources: () => mockSourceRows,
  recordSourceSync: (...args: unknown[]) => mockRecordSourceSync(...args),
}))
const mockFetchAll = jest.fn()
const mockFetchOne = jest.fn()
jest.mock("@/lib/plugin/package/github-marketplace", () => ({
  ...jest.requireActual("@/lib/plugin/package/github-marketplace"),
  fetchAllSourceEntries: (refs: string[]) => mockFetchAll(refs),
  fetchSourceResult: (ref: string) => mockFetchOne(ref),
}))

import { __resetPluginMarketplaceClientForTests } from "@/hooks/plugins"
import { getOpenVsxClient } from "@/lib/plugin/vscode-shim/openvsx-client"
import { __resetPluginCatalogStoreForTests } from "@/stores/plugin-runtime/plugin-catalog-store"
import { usePluginMarketplaceStore } from "@/stores/plugin-runtime/plugin-marketplace-store"
import { usePluginsStore } from "@/stores/plugins"
import { PluginMarketplace } from "./plugin-marketplace"

const registryEntry = (id: string, name = id) => ({ id, name, version: "1.0.0", type: "plugin" })
const githubEntry = (id: string, name: string) => ({
  ...registryEntry(id, name),
  source: "git",
  github: { owner: "acme", repo: "store" },
})
const catalogResult = (repoRef: string, entries: Array<ReturnType<typeof githubEntry>>) => ({
  repoRef,
  ok: true,
  catalog: {
    id: repoRef,
    name: "Acme",
    entries,
    presets: [
      { id: `${repoRef}:pdf`, name: "PDF bundle", members: [], missingPlugins: [] },
      { id: `${repoRef}:chat`, name: "Chat bundle", members: [], missingPlugins: [] },
    ],
    cogpacks: [],
    rejectedCogpacks: [],
  },
})

const searchPlugins = jest.fn()
const searchExtensions = jest.fn()
const setOrigin = (origin: "all" | "registry" | "builtin" | "workspace" | "vscode") =>
  act(() => usePluginsStore.getState().setDiscoverOrigin(origin))
const setQuery = (query: string) => act(() => usePluginsStore.getState().setQuery(query))
/** Let debounced and zero-delay work run out. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 450)))

beforeEach(() => {
  process.env.NEXT_PUBLIC_COGNIA_PLUGIN_REGISTRY_URL = "https://registry.example/api/v1"
  __resetPluginCatalogStoreForTests()
  usePluginMarketplaceStore.getState().reset()
  mockInstalledRows = []
  mockUsage = []
  mockLookUp.mockReset().mockResolvedValue(null)
  usePluginsStore.setState({ discoverCuration: "all", discoverOrigin: "all" })
  usePluginsStore.getState().setQuery("")
  mockSourceRows = [{ id: "acme/store", repoRef: "acme/store", name: "Acme", addedAt: 1 }]
  mockBuiltinRows = [
    { id: "pdf", name: "Built-in PDF", version: "1.0.0", source: "builtin", manifest: {} },
    { id: "notes", name: "Built-in Notes", version: "1.0.0", source: "builtin", manifest: {} },
  ]
  mockRecordSourceSync.mockClear()
  mockFetchOne.mockReset()
  mockFetchAll.mockReset().mockResolvedValue({
    results: [
      catalogResult("acme/store", [githubEntry("pdf", "Git PDF"), githubEntry("git", "Git Tool")]),
    ],
  })
  searchPlugins.mockReset().mockImplementation(async ({ query }: { query: string }) => ({
    plugins: [registryEntry("pdf", "Registry PDF"), registryEntry("chat", "Registry Chat")].filter(
      (entry) => entry.name.toLowerCase().includes(query)
    ),
  }))
  searchExtensions
    .mockReset()
    .mockResolvedValue({ offset: 0, totalSize: 0, extensions: [] })
  ;(getOpenVsxClient as jest.Mock).mockReturnValue({ searchExtensions })
  __resetPluginMarketplaceClientForTests({
    searchPlugins,
    getFeaturedPlugins: async () => [
      registryEntry("pdf", "Featured PDF"),
      registryEntry("chat", "Featured Chat"),
    ],
    getPlugin: async () => null,
    installPlugin: async () => undefined,
  })
})

describe("one query for every source", () => {
  it("All lists the registry, the GitHub catalogs and the built-ins, each narrowed", async () => {
    render(<PluginMarketplace />)
    for (const name of ["Registry PDF", "Registry Chat", "Git PDF", "Git Tool"]) {
      expect(await screen.findByText(name)).toBeInTheDocument()
    }
    // One id from three sources is three cards.
    expect(screen.getByText("Built-in PDF")).toBeInTheDocument()

    setQuery("pdf")
    await waitFor(() => expect(screen.queryByText("Registry Chat")).toBeNull())
    for (const name of ["Registry PDF", "Git PDF", "Built-in PDF", "PDF bundle"]) {
      expect(screen.getByText(name)).toBeInTheDocument()
    }
    for (const name of ["Git Tool", "Built-in Notes", "Chat bundle"]) {
      expect(screen.queryByText(name)).toBeNull()
    }
  })

  it("applies a query kept from an earlier visit, with no unfiltered request", async () => {
    setQuery("pdf")
    render(<PluginMarketplace />)
    expect(await screen.findByText("Registry PDF")).toBeInTheDocument()
    expect(screen.queryByText("Built-in Notes")).toBeNull()
    setOrigin("vscode")
    await settle()
    expect(searchPlugins.mock.calls).toEqual([[{ query: "pdf" }]])
    expect(searchExtensions.mock.calls.map(([opts]) => opts.query)).toEqual(["pdf"])
  })

  it("keeps the query across sources, says when one has no match, and clears it", async () => {
    render(<PluginMarketplace />)
    await screen.findByText("Registry PDF")
    setQuery("notes")
    setOrigin("workspace")
    expect(await screen.findByTestId("plugin-marketplace-empty-search")).toBeInTheDocument()
    setOrigin("builtin")
    expect(screen.getByText("Built-in Notes")).toBeInTheDocument()
    expect(screen.queryByText("Built-in PDF")).toBeNull()

    setOrigin("workspace")
    fireEvent.click(screen.getByRole("button", { name: "clearSearch" }))
    expect(await screen.findByText("Git Tool")).toBeInTheDocument()
    setOrigin("builtin")
    expect(screen.getByText("Built-in PDF")).toBeInTheDocument()
  })

  it("filters the ranked lists too", async () => {
    render(<PluginMarketplace />)
    await screen.findByText("Registry PDF")
    act(() => usePluginsStore.getState().setDiscoverCuration("featured"))
    setQuery("pdf")
    await waitFor(() => expect(screen.queryByText("Featured Chat")).toBeNull())
    expect(await screen.findByText("Featured PDF")).toBeInTheDocument()
  })

  it("filters before it opens the window", async () => {
    mockBuiltinRows = Array.from({ length: 20 }, (_, i) => ({
      id: `p${i}`,
      name: i === 19 ? "Last needle" : `Plugin ${i}`,
      version: "1.0.0",
      source: "builtin",
      manifest: {},
    }))
    setOrigin("builtin")
    render(<PluginMarketplace />)
    expect(screen.queryByText("Last needle")).toBeNull()
    setQuery("needle")
    expect(screen.getByText("Last needle")).toBeInTheDocument()
    expect(screen.queryByTestId("plugin-marketplace-load-more")).toBeNull()
  })
})

describe("registry pages", () => {
  const shownNames = () => screen.getAllByText(/^(Reg|Git|Built-in) /).map((el) => el.textContent)
  const page = (from: number) =>
    Array.from({ length: 12 }, (_, i) => registryEntry(`r${from + i}`, `Reg ${from + i}`))

  beforeEach(() => {
    mockFetchAll.mockResolvedValue({
      results: [catalogResult("acme/store", [githubEntry("r30", "Git r30")])],
    })
    searchPlugins.mockImplementation(async ({ offset = 0 }: { offset?: number }) => ({
      plugins: page(offset),
      total: 36,
      hasMore: offset < 24,
    }))
  })

  it("reaches the third page under All, appending, and keeps the same id of another source", async () => {
    render(<PluginMarketplace />)
    await screen.findByText("Reg 0")
    const seen: Array<Array<string | null>> = []
    for (let click = 0; click < 6; click++) {
      const button = screen.queryByTestId("plugin-marketplace-load-more")
      if (!button) break
      seen.push(shownNames())
      fireEvent.click(button)
      await settle()
    }
    const final = shownNames()
    // No step moved what was already on screen.
    for (const names of seen) expect(final.slice(0, names.length)).toEqual(names)
    expect(searchPlugins.mock.calls.map(([opts]) => opts.offset)).toEqual([undefined, 12, 24])
    expect(final.filter((name) => name?.startsWith("Reg "))).toHaveLength(36)
    expect(new Set(final).size).toBe(final.length)
    expect(final).toEqual(expect.arrayContaining(["Reg 30", "Git r30", "Built-in Notes"]))
  })

  it("counts the registry's total, says why a page failed, and reads it again", async () => {
    setOrigin("registry")
    render(<PluginMarketplace />)
    const button = await screen.findByTestId("plugin-marketplace-load-more")
    expect(button).toHaveTextContent('loadMore:{"shown":12,"total":36}')
    searchPlugins.mockRejectedValueOnce(new Error("HTTP 502"))
    fireEvent.click(button)
    expect(await screen.findByRole("alert")).toHaveTextContent("HTTP 502")
    expect(screen.getByText("Reg 11")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("plugin-marketplace-load-more"))
    expect(await screen.findByText("Reg 23")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).toBeNull()
  })
})

describe("what the page costs", () => {
  it("reads each catalog once on a cold open, and nothing for the sources dialog", async () => {
    const { unmount } = render(<PluginMarketplace />)
    await screen.findByText("Git Tool")
    fireEvent.click(screen.getByTestId("plugin-marketplace-manage-sources"))
    expect(await screen.findByRole("dialog")).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await settle()
    expect(mockFetchAll.mock.calls).toEqual([[["acme/store"]]])
    expect(mockRecordSourceSync).toHaveBeenCalledTimes(1)
    expect(searchPlugins).toHaveBeenCalledTimes(1)

    unmount()
    render(<PluginMarketplace />)
    expect(await screen.findByText("Git Tool")).toBeInTheDocument()
    await settle()
    expect(mockFetchAll).toHaveBeenCalledTimes(1)
  })

  it("shows a source refreshed in the dialog in the grid behind it, for one request", async () => {
    render(<PluginMarketplace />)
    await screen.findByText("Git Tool")
    mockFetchOne.mockResolvedValue(catalogResult("acme/store", [githubEntry("new", "Git New")]))
    fireEvent.click(screen.getByTestId("plugin-marketplace-manage-sources"))
    fireEvent.click(await screen.findByRole("button", { name: 'refreshSource:{"name":"Acme"}' }))
    expect(await screen.findByText("Git New")).toBeInTheDocument()
    expect(screen.queryByText("Git Tool")).toBeNull()
    expect(mockFetchOne).toHaveBeenCalledTimes(1)
    expect(mockFetchAll).toHaveBeenCalledTimes(1)
  })
})

it("keeps the other sources under All when the registry is down", async () => {
  searchPlugins.mockRejectedValue(new Error("HTTP 503"))
  render(<PluginMarketplace />)
  expect(await screen.findByTestId("plugin-error-card")).toBeInTheDocument()
  expect(await screen.findByText("Git Tool")).toBeInTheDocument()
  expect(screen.queryByTestId("plugin-marketplace-mode-banner-degraded")).toBeNull()
})

describe("favorites", () => {
  const star = (name: string) => screen.findAllByRole("button", { name: `toggle:{"name":"${name}"}` })
  const openFavorites = () =>
    fireEvent.click(screen.getByTestId("plugin-marketplace-favorites-toggle"))

  it("marks one source's plugin, not another's with the same id", async () => {
    render(<PluginMarketplace />)
    expect(screen.queryByTestId("plugin-marketplace-favorites-toggle")).toBeNull()
    fireEvent.click((await star("Git PDF"))[0])
    expect((await star("Git PDF"))[0]).toHaveAttribute("aria-pressed", "true")
    for (const name of ["Registry PDF", "Built-in PDF"]) {
      expect((await star(name))[0]).toHaveAttribute("aria-pressed", "false")
    }

    openFavorites()
    expect(await screen.findByText("Git PDF")).toBeInTheDocument()
    expect(screen.queryByText("Registry PDF")).toBeNull()
    expect(screen.queryByText("Featured PDF")).toBeNull()
  })

  it("follows the query, the source and the ranking", async () => {
    render(<PluginMarketplace />)
    for (const name of ["Registry Chat", "Git PDF", "Built-in Notes"]) {
      fireEvent.click((await star(name))[0])
    }
    openFavorites()
    expect(screen.getByText("Built-in Notes")).toBeInTheDocument()

    setQuery("pdf")
    expect(screen.getByText("Git PDF")).toBeInTheDocument()
    expect(screen.queryByText("Built-in Notes")).toBeNull()
    setQuery("nothing like it")
    fireEvent.click(await screen.findByRole("button", { name: "clearSearch" }))

    setOrigin("builtin")
    expect(screen.getByText("Built-in Notes")).toBeInTheDocument()
    expect(screen.queryByText("Git PDF")).toBeNull()

    setOrigin("all")
    act(() => usePluginsStore.getState().setDiscoverCuration("featured"))
    // The registry's ranked list holds `chat`; a catalog has no ranking.
    expect(await screen.findByText("Registry Chat")).toBeInTheDocument()
    expect(screen.queryByText("Git PDF")).toBeNull()
  })

  it("keeps a favorite its source dropped, marked, until it is removed", async () => {
    const { unmount } = render(<PluginMarketplace />)
    fireEvent.click((await star("Registry Chat"))[0])
    fireEvent.click((await star("Git Tool"))[0])
    unmount()

    __resetPluginCatalogStoreForTests()
    mockFetchAll.mockResolvedValue({ results: [catalogResult("acme/store", [])] })
    __resetPluginMarketplaceClientForTests({
      searchPlugins: async () => ({ plugins: [] }),
      getPlugin: async () => null,
      installPlugin: async () => undefined,
    })
    render(<PluginMarketplace />)
    await settle()
    openFavorites()
    await waitFor(() =>
      expect(
        screen.getAllByTestId("plugin-favorite-stand-in").map((card) => card.dataset.state)
      ).toEqual(["unavailable", "unavailable"])
    )
    fireEvent.click((await star("Git Tool"))[0])
    fireEvent.click((await star("Registry Chat"))[0])
    expect(screen.getByTestId("plugin-favorites-empty")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "favorites.showAll" }))
    expect(screen.queryByTestId("plugin-marketplace-favorites-toggle")).toBeNull()
  })
})

describe("suggestions", () => {
  const themed = (id: string, name: string) => ({
    ...registryEntry(id, name),
    manifest: { id, capabilities: ["themes"] },
  })
  const paint = { id: "paint", name: "Paint", source: "marketplace", capabilities: ["themes"] }

  beforeEach(() => {
    // The same array each time, as a live query would return without a change.
    mockInstalledRows = [paint]
    mockUsage = [{ pluginId: "paint", calls: 9, byChannel: { tool: 0, api: 0, command: 9 } }]
    searchPlugins.mockResolvedValue({ plugins: [themed("dusk", "Dusk"), registryEntry("chat")] })
  })

  it("says why, steps aside for a search, and drops a plugin once installed", async () => {
    // A theme needs no host here; the desktop runs a plugin that declares none.
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    try {
      const { rerender } = render(<PluginMarketplace />)
      const strip = await screen.findByTestId("plugin-recommendations")
      expect(strip).toHaveTextContent("Dusk")
      expect(strip).toHaveTextContent(
        'recommendedReason:{"capability":"capability.themes","plugin":"Paint","count":9}'
      )
      setQuery("dusk")
      expect(screen.queryByTestId("plugin-recommendations")).toBeNull()
      setQuery("")
      expect(await screen.findByTestId("plugin-recommendations")).toBeInTheDocument()

      mockInstalledRows = [paint, { ...paint, id: "dusk", name: "Dusk" }]
      rerender(<PluginMarketplace />)
      expect(screen.queryByTestId("plugin-recommendations")).toBeNull()
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
    }
  })

  it("shows only the featured strip without history", async () => {
    mockUsage = []
    render(<PluginMarketplace />)
    expect(await screen.findByText("Featured PDF")).toBeInTheDocument()
    await settle()
    expect(screen.queryByTestId("plugin-recommendations")).toBeNull()
  })
})
