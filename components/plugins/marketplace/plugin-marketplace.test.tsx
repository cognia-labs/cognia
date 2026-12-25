/**
 * @jest-environment jsdom
 */

import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react"

const mockCanUseTauriInvoke = jest.fn(() => true)
let mockVscodeAvailable = true
jest.mock("@/lib/plugin/core/vscode-loader", () => ({
  isVscodeHostAvailable: () => mockVscodeAvailable,
}))
jest.mock("@/lib/native/utils", () => ({
  ...jest.requireActual("@/lib/native/utils"),
  // `InstallButton` gates install on the desktop host, because the download
  // and checksum verification run in the Rust backend. These suites are about
  // what the surface renders and what it calls, not about the gate, which has
  // its own tests in `_shared/install-button.test.tsx`.
  canUseTauriInvoke: () => mockCanUseTauriInvoke(),
}))

jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
  useFormatter: () => ({ relativeTime: () => "now" }),
  useNow: () => new Date(0),
}))
jest.mock("@/lib/plugin/telemetry/query", () => ({
  listPluginUsageSummaries: async () => [],
}))

const installedRows: Array<{ id: string }> = []

jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => installedRows,
}))

jest.mock("@/lib/db/plugins", () => ({
  listPlugins: jest.fn(async () => installedRows),
}))

// GitHub marketplace catalogs the user/org added — the "Workspace" section.
const githubSourceEntries: Array<{
  id: string
  name: string
  version?: string
  type?: string
  github?: { owner: string; repo: string }
}> = []
const githubSourcePresets: MarketplacePreset[] = []
const catalogPacks: CatalogCogpack[] = []
const rejectedPacks: Array<{ repoRef: string; rejected: Array<{ index: number; issue: string }> }> =
  []
const mockReview = jest.fn()
const mockVerifiedPack = jest.fn()
jest.mock("../cogpacks/use-cogpack-import", () => ({
  useCogpackImport: () => ({ review: mockReview, element: null }),
}))
jest.mock("@/lib/plugin/cogpack/catalog-cogpack", () => ({
  ...jest.requireActual("@/lib/plugin/cogpack/catalog-cogpack"),
  fetchVerifiedCatalogCogpack: (pack: CatalogCogpack) => mockVerifiedPack(pack),
}))
// The GitHub install flow is its own dialog; a stub shows which repository it
// was opened for.
jest.mock("../dialogs/plugin-install-from-github-dialog", () => ({
  PluginInstallFromGithubDialog: ({ open, initialRef }: { open: boolean; initialRef?: string }) =>
    open ? <div data-testid="github-install-dialog">{initialRef}</div> : null,
}))
jest.mock("@/hooks/plugins/use-github-marketplace-sources", () => ({
  useGithubMarketplaceSources: () => ({
    sources: mockSavedSources,
    sourcesLoaded: mockSourcesLoaded,
    syncingIds: new Set(),
    subscribe: mockSubscribe,
    entries: githubSourceEntries,
    presets: githubSourcePresets,
    cogpacks: catalogPacks,
    rejectedCogpacks: rejectedPacks,
    loading: false,
    errors: mockSourceErrors,
    add: jest.fn(async () => undefined),
    remove: jest.fn(async () => undefined),
    refresh: mockRefreshSources,
  }),
}))

// Preset bundles install through the shared sequential runner — mocked at the
// lib seam so the suite asserts the component's wiring and toast branches, not
// the runner's own mechanics (covered by preset-install.test.ts).
const createCogsetFromPluginsMock = jest.fn(async (..._args: unknown[]) => ({ id: "cogset-1" }))
jest.mock("@/lib/plugin/cogset/actions", () => ({
  createCogsetFromPlugins: (...args: unknown[]) => createCogsetFromPluginsMock(...args),
}))
jest.mock("@/lib/plugin/core/mirrored-client", () => ({ isMirroredPluginClient: () => false }))
const runPresetInstallMock = jest.fn()
jest.mock("@/lib/plugin/marketplace/preset-install", () => ({
  runPresetInstall: (args: unknown) => runPresetInstallMock(args),
}))

const mockToast = { error: jest.fn(), message: jest.fn(), warning: jest.fn(), success: jest.fn() }
// Lazy getter: the factory runs while the file's imports are still resolving,
// before `mockToast` above is initialized — deferring the property access is
// what keeps this out of the TDZ.
jest.mock("sonner", () => ({
  get toast() {
    return mockToast
  },
}))

// The Open VSX registry client. Mocked at the client seam rather than at the
// hook, so the section test exercises the real hook (debounce, paging, mapping)
// and can assert on what actually reaches the registry.
jest.mock("@/lib/plugin/vscode-shim/openvsx-client", () => ({
  getOpenVsxClient: jest.fn(),
}))

jest.mock("@/lib/plugin/vscode-shim/openvsx-install-flow", () => ({
  createOpenVsxInstallClient: jest.fn(() => ({
    getPlugin: jest.fn(async () => null),
    installPlugin: jest.fn(async () => undefined),
    discard: jest.fn(async () => undefined),
  })),
}))

// The pane's own install client goes through this export; the marketplace
// hook keeps using its module-internal loader, so overriding it here only
// delays the INSTALL client — which is the window the loading toast covers.
let mockLoadInstallClient: (() => Promise<unknown>) | null = null
jest.mock("@/hooks/plugins/use-plugin-marketplace", () => {
  const actual = jest.requireActual("@/hooks/plugins/use-plugin-marketplace")
  return {
    ...actual,
    loadPluginMarketplaceClient: () =>
      mockLoadInstallClient ? mockLoadInstallClient() : actual.loadPluginMarketplaceClient(),
  }
})

import { __resetPluginMarketplaceClientForTests } from "@/hooks/plugins"
import type { CatalogCogpack, MarketplacePreset } from "@/lib/plugin/package/github-marketplace"
import { getOpenVsxClient } from "@/lib/plugin/vscode-shim/openvsx-client"
import { usePluginsStore } from "@/stores/plugins"
import { PluginMarketplace } from "./plugin-marketplace"

const getOpenVsxClientMock = getOpenVsxClient as jest.Mock

function openVsxEntry(name: string, overrides: Record<string, unknown> = {}) {
  return {
    namespace: "esbenp",
    name,
    version: "1.0.0",
    displayName: name,
    description: "an extension",
    downloadCount: 1,
    verified: true,
    files: { download: `https://open-vsx.org/${name}.vsix` },
    ...overrides,
  }
}

/** Install a fake registry and hand back the spy. */
function mockOpenVsxSearch(
  impl: (opts: Record<string, unknown>) => unknown = () => ({
    offset: 0,
    totalSize: 1,
    extensions: [openVsxEntry("prettier-vscode")],
  })
) {
  const searchExtensions = jest.fn(async (opts: Record<string, unknown>) => impl(opts))
  getOpenVsxClientMock.mockReturnValue({ searchExtensions })
  return searchExtensions
}

const ENTRIES = [
  {
    id: "alpha",
    name: "Alpha",
    version: "1.0.0",
    type: "plugin",
    description: "first",
  },
  {
    id: "beta",
    name: "Beta",
    version: "0.5.0",
    type: "plugin",
    description: "second",
  },
]

const mockSourceErrors: Array<{ repoRef: string; message: string; code?: string }> = []
const mockRefreshSources = jest.fn(async () => undefined)
// One saved source by default: these suites are about the grid, not about the
// offer Discover makes while nothing is saved.
const SAVED = { id: "acme/store", repoRef: "acme/store", name: "Acme", lastSyncedAt: 1 }
let mockSavedSources: Array<Record<string, unknown>> = [SAVED]
let mockSourcesLoaded = true
const mockSubscribe = jest.fn(async (_repoRef: string): Promise<void> => undefined)

beforeEach(() => {
  process.env.NEXT_PUBLIC_COGNIA_PLUGIN_REGISTRY_URL = "https://registry.example/api/v1"
  mockSourceErrors.length = 0
  mockSavedSources = [SAVED]
  mockSourcesLoaded = true
  mockLoadInstallClient = null
  mockVscodeAvailable = true
  // Both Discover axes live in the plugins store now, so reset them or a
  // previous case leaks its origin into the next one.
  usePluginsStore.setState({ discoverCuration: "all", discoverOrigin: "all" })
  usePluginsStore.getState().setQuery("")
  installedRows.length = 0
  githubSourceEntries.length = 0
  githubSourcePresets.length = 0
  catalogPacks.length = 0
  rejectedPacks.length = 0
  jest.clearAllMocks()
  mockOpenVsxSearch()
  __resetPluginMarketplaceClientForTests({
    searchPlugins: jest.fn(async () => ENTRIES),
    getFeaturedPlugins: jest.fn(async () => ENTRIES.slice(0, 1)),
    getPopularPlugins: jest.fn(async () => ENTRIES),
    getRecentPlugins: jest.fn(async () => ENTRIES),
    getPlugin: jest.fn(async () => null),
    installPlugin: jest.fn(async () => undefined),
  })
})

describe("PluginMarketplace", () => {
  it("renders cards from the marketplace state", async () => {
    render(<PluginMarketplace />)
    await waitFor(() => expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0))
    expect(screen.getAllByText("Beta").length).toBeGreaterThan(0)
  })

  /**
   * The eight-item switch that used to live in this pane mixed curation
   * (all / featured / popular / recent) with origin (builtin / workspace /
   * shared / vscode). It moved to `PluginDiscoverHeader` in the page header
   * and became two controls, so the pane keeps only the actions that open
   * something.
   */
  it("no longer draws its own toolbar", async () => {
    render(<PluginMarketplace />)
    await waitFor(() => expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0))
    expect(screen.queryByTestId("plugin-marketplace-toolbar")).toBeNull()
    expect(screen.queryByTestId("plugin-marketplace-sections-scroller")).toBeNull()
    expect(screen.getByTestId("plugin-marketplace-manage-sources")).toBeInTheDocument()
  })

  // The two axes are independent: a ranking narrows the registry's answer,
  // and the origin decides whose answer is read at all. A git catalog
  // publishes no featured / popular / recent list, so it drops out under a
  // ranking rather than being presented as if it had one.
  it("narrows to the registry's ranked list when a ranking is chosen", async () => {
    githubSourceEntries.push({ id: "ws-1", name: "WorkspaceOne" })
    render(<PluginMarketplace />)
    await waitFor(() => expect(screen.getAllByText("Beta").length).toBeGreaterThan(0))
    expect(screen.getByText("WorkspaceOne")).toBeInTheDocument()

    // `getFeaturedPlugins` returns only the first entry in this suite.
    act(() => usePluginsStore.getState().setDiscoverCuration("featured"))
    await waitFor(() => expect(screen.queryByText("WorkspaceOne")).toBeNull())
    expect(screen.queryByText("Beta")).toBeNull()
    expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0)
  })

  it("offers to add a source when the catalog is empty, with one empty card", async () => {
    __resetPluginMarketplaceClientForTests({
      searchPlugins: jest.fn(async () => []),
      getFeaturedPlugins: jest.fn(async () => []),
      getPopularPlugins: jest.fn(async () => []),
      getRecentPlugins: jest.fn(async () => []),
      getPlugin: jest.fn(async () => null),
      installPlugin: jest.fn(async () => undefined),
    })
    render(<PluginMarketplace />)
    const empty = await screen.findByTestId("plugin-marketplace-empty-section")
    // The featured strip steps aside instead of stacking a second empty card.
    // (Its empty card used the default `plugin-empty-state` test id.)
    expect(screen.queryByTestId("plugin-empty-state")).toBeNull()
    fireEvent.click(within(empty).getByRole("button", { name: "addSource" }))
    expect(await screen.findByRole("dialog")).toBeInTheDocument()
  })

  it("shows one retryable error, not the degraded banner too, when the registry is down", async () => {
    const searchPlugins = jest.fn(async () => {
      throw new Error("Failed to fetch")
    })
    __resetPluginMarketplaceClientForTests({
      searchPlugins,
      getFeaturedPlugins: jest.fn(async () => []),
      getPopularPlugins: jest.fn(async () => []),
      getRecentPlugins: jest.fn(async () => []),
      getPlugin: jest.fn(async () => null),
      installPlugin: jest.fn(async () => undefined),
    })
    render(<PluginMarketplace />)
    const card = await screen.findByTestId("plugin-error-card")
    // One query for the page: the featured strip reads the panel's state.
    expect(searchPlugins).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("plugin-marketplace-mode-banner-degraded")).toBeNull()
    expect(screen.queryByTestId("plugin-marketplace-empty-section")).toBeNull()
    fireEvent.click(within(card).getByRole("button"))
    await waitFor(() => expect(searchPlugins).toHaveBeenCalledTimes(2))
  })

  it("clears a search that matched nothing from its empty state", async () => {
    __resetPluginMarketplaceClientForTests({
      searchPlugins: jest.fn(async () => []),
      getFeaturedPlugins: jest.fn(async () => []),
      getPopularPlugins: jest.fn(async () => []),
      getRecentPlugins: jest.fn(async () => []),
      getPlugin: jest.fn(async () => null),
      installPlugin: jest.fn(async () => undefined),
    })
    act(() => usePluginsStore.getState().setQuery("zzz"))
    render(<PluginMarketplace />)
    const empty = await screen.findByTestId("plugin-marketplace-empty-search")
    fireEvent.click(within(empty).getByRole("button", { name: "clearSearch" }))
    expect(usePluginsStore.getState().filters.query).toBe("")
  })

  it("clears a ranking the newly picked origin cannot answer", () => {
    act(() => usePluginsStore.getState().setDiscoverCuration("featured"))
    act(() => usePluginsStore.getState().setDiscoverOrigin("vscode"))
    expect(usePluginsStore.getState().discoverCuration).toBe("all")
  })

  it("lists built-in plugins in the dedicated Built-in section", async () => {
    installedRows.push({
      id: "builtin-1",
      name: "Builtin One",
      version: "1.0.0",
      source: "builtin",
      capabilities: [],
      manifest: {},
    } as never)
    render(<PluginMarketplace />)
    await waitFor(() => expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0))
    act(() => usePluginsStore.getState().setDiscoverOrigin("builtin"))
    await waitFor(() => expect(screen.getByText("Builtin One")).toBeInTheDocument())
  })

  it("keeps Built-in usable while the shared registry is down, and says so", async () => {
    installedRows.push({
      id: "builtin-1",
      name: "Builtin One",
      version: "1.0.0",
      source: "builtin",
      capabilities: [],
      manifest: {},
    } as never)
    __resetPluginMarketplaceClientForTests({
      searchPlugins: jest.fn(async () => {
        throw new Error("Failed to fetch")
      }),
      getPlugin: jest.fn(async () => null),
      installPlugin: jest.fn(async () => undefined),
    })
    render(<PluginMarketplace />)
    await screen.findByTestId("plugin-error-card")
    act(() => usePluginsStore.getState().setDiscoverOrigin("builtin"))
    await waitFor(() => expect(screen.getByText("Builtin One")).toBeInTheDocument())
    expect(screen.queryByTestId("plugin-error-card")).toBeNull()
    expect(screen.getByTestId("plugin-marketplace-mode-banner-degraded")).toBeInTheDocument()
  })

  it("install click invokes the marketplace install path", async () => {
    const install = jest.fn(async () => undefined)
    __resetPluginMarketplaceClientForTests({
      searchPlugins: jest.fn(async () => ENTRIES),
      getFeaturedPlugins: jest.fn(async () => ENTRIES),
      getPopularPlugins: jest.fn(async () => ENTRIES),
      getRecentPlugins: jest.fn(async () => ENTRIES),
      getPlugin: jest.fn(async () => ({
        manifest: {
          id: "alpha",
          name: "Alpha",
          version: "1.0.0",
          type: "frontend" as const,
          capabilities: [] as never[],
        } as never,
        name: "Alpha",
      })),
      installPlugin: install,
    })
    render(<PluginMarketplace />)
    await waitFor(() => expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0))
    const installButtons = screen.getAllByText("install")
    fireEvent.click(installButtons[0])
    await waitFor(() => expect(install).toHaveBeenCalled())
    // The success toast points at what was just installed.
    await waitFor(() =>
      expect(mockToast.success).toHaveBeenCalledWith(
        "installSucceeded",
        expect.objectContaining({ action: expect.objectContaining({ label: "viewDetails" }) })
      )
    )
  })

  it("says the installer is still loading instead of ignoring the click", async () => {
    // Never resolves: the click lands before the lazy client exists.
    mockLoadInstallClient = () => new Promise(() => undefined)
    render(<PluginMarketplace />)
    await waitFor(() => expect(screen.getAllByText("Beta").length).toBeGreaterThan(0))
    fireEvent.click(screen.getAllByText("install")[0])
    expect(mockToast.message).toHaveBeenCalledWith("installerLoading")
  })

  it("marks only the clicked plugin card as installing while pre-install is in progress", async () => {
    let finishInstall!: () => void
    const install = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          finishInstall = resolve
        })
    )
    __resetPluginMarketplaceClientForTests({
      searchPlugins: jest.fn(async () => ENTRIES),
      getFeaturedPlugins: jest.fn(async () => []),
      getPopularPlugins: jest.fn(async () => []),
      getRecentPlugins: jest.fn(async () => []),
      getPlugin: jest.fn(async () => ({
        manifest: {
          id: "alpha",
          name: "Alpha",
          version: "1.0.0",
          type: "frontend" as const,
          capabilities: [] as never[],
        } as never,
        name: "Alpha",
      })),
      installPlugin: install,
    })
    render(<PluginMarketplace />)
    await waitFor(() => expect(screen.getByText("Alpha")).toBeInTheDocument())
    const installButtons = screen.getAllByRole("button", { name: "install" })
    expect(installButtons).toHaveLength(2)

    fireEvent.click(installButtons[0])
    await waitFor(() => expect(install).toHaveBeenCalledTimes(1))

    // Only Alpha switches to the "installing" spinner; Beta stays idle.
    expect(screen.getAllByRole("button", { name: "installing" })).toHaveLength(1)
    expect(screen.getAllByRole("button", { name: "install" })).toHaveLength(1)

    await act(async () => {
      finishInstall()
    })
  })

  it("shows a featured plugin that is already installed as installed", async () => {
    installedRows.push({ id: "alpha", name: "Alpha", manifest: {} } as never)
    render(<PluginMarketplace />)
    // Hero strip: no Install for alpha anywhere, Uninstall instead.
    // The grid lists Alpha before the registry answers, so wait for the strip.
    const hero = (await screen.findByText("title")).closest("div")!.parentElement!
    expect(within(hero).queryByText("install")).not.toBeInTheDocument()
    expect(within(hero).getByRole("button", { name: "uninstall" })).toBeInTheDocument()
  })

  it("renders Load more when results exceed PAGE_SIZE and expands on click", async () => {
    // PAGE_SIZE = 12, so 14 entries → 12 visible + a Load-more CTA;
    // click reveals the remaining two.
    const many = Array.from({ length: 14 }, (_, i) => ({
      id: `plug-${i}`,
      name: `Plugin ${i}`,
      version: "1.0.0",
      type: "plugin",
      description: `entry ${i}`,
    }))
    __resetPluginMarketplaceClientForTests({
      searchPlugins: jest.fn(async () => many),
      getFeaturedPlugins: jest.fn(async () => []),
      getPopularPlugins: jest.fn(async () => []),
      getRecentPlugins: jest.fn(async () => []),
      getPlugin: jest.fn(async () => null),
      installPlugin: jest.fn(async () => undefined),
    })
    render(<PluginMarketplace />)
    await waitFor(() =>
      expect(screen.getByTestId("plugin-marketplace-load-more")).toBeInTheDocument()
    )
    expect(screen.getByText("Plugin 0")).toBeInTheDocument()
    expect(screen.getByText("Plugin 11")).toBeInTheDocument()
    expect(screen.queryByText("Plugin 12")).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId("plugin-marketplace-load-more"))
    await waitFor(() => expect(screen.getByText("Plugin 12")).toBeInTheDocument())
    expect(screen.getByText("Plugin 13")).toBeInTheDocument()
  })

  it("switching sections swaps the entry list and resets pagination", async () => {
    // Distinct entries per source so the section toggle has something
    // observable to flip between. After switching to "popular", we should
    // see the popular-only id and stop seeing the search-only ones.
    const searchOnly = [{ id: "search-1", name: "SearchOne", version: "1.0.0", type: "plugin" }]
    const popularOnly = [{ id: "popular-1", name: "PopularOne", version: "1.0.0", type: "plugin" }]
    __resetPluginMarketplaceClientForTests({
      searchPlugins: jest.fn(async () => searchOnly),
      getFeaturedPlugins: jest.fn(async () => []),
      getPopularPlugins: jest.fn(async () => popularOnly),
      getRecentPlugins: jest.fn(async () => []),
      getPlugin: jest.fn(async () => null),
      installPlugin: jest.fn(async () => undefined),
    })
    render(<PluginMarketplace />)
    await waitFor(() => expect(screen.getByText("SearchOne")).toBeInTheDocument())
    expect(screen.queryByText("PopularOne")).not.toBeInTheDocument()

    act(() => usePluginsStore.getState().setDiscoverCuration("popular"))
    await waitFor(() => expect(screen.getByText("PopularOne")).toBeInTheDocument())
    expect(screen.queryByText("SearchOne")).not.toBeInTheDocument()
  })

  it("installs the clicked entry from its own source when another source has the same id", async () => {
    const install = jest.fn(async () => undefined)
    __resetPluginMarketplaceClientForTests({
      searchPlugins: jest.fn(async () => ENTRIES),
      getFeaturedPlugins: jest.fn(async () => []),
      getPopularPlugins: jest.fn(async () => []),
      getRecentPlugins: jest.fn(async () => []),
      getPlugin: jest.fn(async () => ({
        manifest: {
          id: "alpha",
          name: "Alpha",
          version: "1.0.0",
          type: "frontend" as const,
          capabilities: [] as never[],
        } as never,
        name: "Alpha",
      })),
      installPlugin: install,
    })
    githubSourceEntries.push({
      id: "alpha",
      name: "Alpha from GitHub",
      version: "2.0.0",
      type: "plugin",
      github: { owner: "acme", repo: "gh-alpha" },
    })
    render(<PluginMarketplace />)

    // The registry's Alpha goes through the registry install, not GitHub.
    act(() => usePluginsStore.getState().setDiscoverOrigin("registry"))
    await waitFor(() => expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0))
    fireEvent.click(screen.getAllByText("install")[0])
    await waitFor(() => expect(install).toHaveBeenCalled())
    expect(screen.queryByTestId("github-install-dialog")).toBeNull()

    // The catalog's Alpha opens the GitHub flow for its own repository.
    act(() => usePluginsStore.getState().setDiscoverOrigin("workspace"))
    await waitFor(() => expect(screen.getByText("Alpha from GitHub")).toBeInTheDocument())
    fireEvent.click(screen.getAllByText("install")[0])
    expect(await screen.findByTestId("github-install-dialog")).toHaveTextContent("acme/gh-alpha")
    expect(install).toHaveBeenCalledTimes(1)
  })

  it("scopes Workspace to GitHub sources and Shared to the remote registry", async () => {
    const remoteOnly = [{ id: "remote-1", name: "RemoteOne", version: "1.0.0", type: "plugin" }]
    githubSourceEntries.push({ id: "ws-1", name: "WorkspaceOne" })
    __resetPluginMarketplaceClientForTests({
      searchPlugins: jest.fn(async () => remoteOnly),
      getFeaturedPlugins: jest.fn(async () => []),
      getPopularPlugins: jest.fn(async () => []),
      getRecentPlugins: jest.fn(async () => []),
      getPlugin: jest.fn(async () => null),
      installPlugin: jest.fn(async () => undefined),
    })
    render(<PluginMarketplace />)
    // Default "all" merges both sources.
    await waitFor(() => expect(screen.getByText("RemoteOne")).toBeInTheDocument())
    expect(screen.getByText("WorkspaceOne")).toBeInTheDocument()

    // Workspace = git sources only.
    act(() => usePluginsStore.getState().setDiscoverOrigin("workspace"))
    await waitFor(() => expect(screen.getByText("WorkspaceOne")).toBeInTheDocument())
    expect(screen.queryByText("RemoteOne")).not.toBeInTheDocument()

    // Shared = remote registry only.
    act(() => usePluginsStore.getState().setDiscoverOrigin("registry"))
    await waitFor(() => expect(screen.getByText("RemoteOne")).toBeInTheDocument())
    expect(screen.queryByText("WorkspaceOne")).not.toBeInTheDocument()
  })

  describe("VS Code section", () => {
    it("does not touch open-vsx.org until the section is opened", async () => {
      // Opening the Plugins page must not hit a third-party registry.
      const searchExtensions = mockOpenVsxSearch()
      render(<PluginMarketplace />)
      await waitFor(() => expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0))

      expect(getOpenVsxClientMock).not.toHaveBeenCalled()
      expect(searchExtensions).not.toHaveBeenCalled()

      act(() => usePluginsStore.getState().setDiscoverOrigin("vscode"))
      await waitFor(() => expect(searchExtensions).toHaveBeenCalled())
    })

    it("never queries Open VSX where VS Code extensions cannot run", async () => {
      mockVscodeAvailable = false
      const searchExtensions = mockOpenVsxSearch()
      act(() => usePluginsStore.getState().setDiscoverOrigin("vscode"))
      render(<PluginMarketplace />)
      // A remembered Open VSX choice shows everything instead.
      await waitFor(() => expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0))
      expect(searchExtensions).not.toHaveBeenCalled()
      expect(getOpenVsxClientMock).not.toHaveBeenCalled()
    })

    it("vscode_section_queries_open_vsx_not_cognia_registry", async () => {
      const searchExtensions = mockOpenVsxSearch(() => ({
        offset: 0,
        totalSize: 1,
        extensions: [openVsxEntry("prettier-vscode", { displayName: "Prettier" })],
      }))
      const searchPlugins = jest.fn(async () => ENTRIES)
      __resetPluginMarketplaceClientForTests({
        searchPlugins,
        getFeaturedPlugins: jest.fn(async () => []),
        getPopularPlugins: jest.fn(async () => []),
        getRecentPlugins: jest.fn(async () => []),
        getPlugin: jest.fn(async () => null),
        installPlugin: jest.fn(async () => undefined),
      })

      render(<PluginMarketplace />)
      await waitFor(() => expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0))
      // Whatever the page did on mount is the baseline; the property under
      // test is that opening the section adds nothing to it. (Mount issues
      // more than one cognia search — the Discovery strip queries too — so a
      // fixed expected count would be pinning an unrelated implementation
      // detail.)
      const cogniaCallsBeforeSwitch = searchPlugins.mock.calls.length
      expect(searchExtensions).not.toHaveBeenCalled()

      act(() => usePluginsStore.getState().setDiscoverOrigin("vscode"))

      // The section's entries come from Open VSX...
      await waitFor(() => expect(screen.getByText("Prettier")).toBeInTheDocument())
      expect(searchExtensions).toHaveBeenCalledWith(expect.objectContaining({ size: 12 }))
      // ...and browsing it never queries the cognia registry.
      expect(searchPlugins.mock.calls.length).toBe(cogniaCallsBeforeSwitch)
      // Cognia entries are not mixed into the section.
      expect(screen.queryByText("Alpha")).not.toBeInTheDocument()
    })

    it("pagination_maps_to_size_and_offset", async () => {
      // Server-side paging: "Load more" asks the registry for the next
      // window, it does not slice a pre-fetched list.
      const TOTAL = 20
      const searchExtensions = mockOpenVsxSearch((opts) => {
        const offset = opts.offset as number
        const size = opts.size as number
        const count = Math.max(0, Math.min(size, TOTAL - offset))
        return {
          offset,
          totalSize: TOTAL,
          extensions: Array.from({ length: count }, (_, i) => openVsxEntry(`ext-${offset + i}`)),
        }
      })

      render(<PluginMarketplace />)
      act(() => usePluginsStore.getState().setDiscoverOrigin("vscode"))

      await waitFor(() => expect(screen.getByText("ext-0")).toBeInTheDocument())
      // PAGE_SIZE = 12 maps onto the registry's `size`.
      expect(searchExtensions).toHaveBeenCalledWith(
        expect.objectContaining({ size: 12, offset: 0 })
      )
      expect(screen.getByText("ext-11")).toBeInTheDocument()
      expect(screen.queryByText("ext-12")).not.toBeInTheDocument()

      fireEvent.click(screen.getByTestId("plugin-marketplace-load-more"))

      await waitFor(() => expect(screen.getByText("ext-12")).toBeInTheDocument())
      expect(searchExtensions).toHaveBeenLastCalledWith(
        expect.objectContaining({ size: 12, offset: 12 })
      )
      // The first page is still on screen — pages accumulate.
      expect(screen.getByText("ext-0")).toBeInTheDocument()
      expect(screen.getByText("ext-19")).toBeInTheDocument()
    })

    it("surfaces an Open VSX failure without breaking the other sections", async () => {
      mockOpenVsxSearch(() => {
        throw new Error("HTTP 429")
      })
      render(<PluginMarketplace />)
      await waitFor(() => expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0))

      act(() => usePluginsStore.getState().setDiscoverOrigin("vscode"))
      await waitFor(() => expect(screen.getByText("vscodeError")).toBeInTheDocument())

      // Switching back is unaffected — the failure is scoped to the section.
      act(() => usePluginsStore.getState().setDiscoverOrigin("all"))
      await waitFor(() => expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0))
    })

    it("stays reachable when the cognia registry is down", async () => {
      // The VS Code section needs nothing from cognia's registry, so a
      // cognia-registry error must not gate it behind an error card.
      mockOpenVsxSearch()
      __resetPluginMarketplaceClientForTests({
        searchPlugins: jest.fn(async () => {
          throw new Error("registry unreachable")
        }),
        getFeaturedPlugins: jest.fn(async () => []),
        getPopularPlugins: jest.fn(async () => []),
        getRecentPlugins: jest.fn(async () => []),
        getPlugin: jest.fn(async () => null),
        installPlugin: jest.fn(async () => undefined),
      })

      render(<PluginMarketplace />)
      // The cognia error card is what renders first.
      await waitFor(() => expect(screen.getByText("error")).toBeInTheDocument())

      act(() => usePluginsStore.getState().setDiscoverOrigin("vscode"))
      await waitFor(() => expect(screen.getByText("prettier-vscode")).toBeInTheDocument())
    })

    it("shows the persisted unsupported-API warning on an installed extension", async () => {
      // The warning is read back off the installed manifest, which is what
      // keeps it from vanishing once the install dialog closes.
      installedRows.push({
        id: "esbenp.prettier-vscode",
        name: "Prettier",
        version: "1.0.0",
        manifest: {
          vscodeExtension: {
            unsupportedApis: ["vscode.debug"],
            unsupportedActivationEvents: ["onDebug"],
          },
        },
      } as never)
      mockOpenVsxSearch()

      render(<PluginMarketplace />)
      act(() => usePluginsStore.getState().setDiscoverOrigin("vscode"))

      await waitFor(() =>
        expect(
          screen.getByTestId("plugin-openvsx-unsupported-esbenp.prettier-vscode")
        ).toBeInTheDocument()
      )
      expect(
        screen.getByTestId("plugin-openvsx-unsupported-activation-esbenp.prettier-vscode")
      ).toBeInTheDocument()
      // ...and the integrity badge appears only because it IS installed.
      expect(
        screen.getByTestId("plugin-openvsx-integrity-esbenp.prettier-vscode")
      ).toBeInTheDocument()
    })
  })

  describe("preset bundles", () => {
    const presetMember = (id: string) => ({
      id,
      name: id,
      version: "1.0.0",
      type: "plugin" as const,
      source: "git" as const,
      github: { owner: "acme", repo: "repo" },
    })
    const preset = (id: string, memberIds: string[]): MarketplacePreset => ({
      id,
      name: id.split(":").pop() ?? id,
      members: memberIds.map(presetMember),
      missingPlugins: [],
    })
    const result = (over: Record<string, unknown> = {}) => ({
      installed: [],
      failed: [],
      cancelled: [],
      skipped: [],
      ...over,
    })

    it("renders catalog presets in the Workspace section and runs the install", async () => {
      githubSourcePresets.push(preset("acme/repo:starter", ["p-one", "p-two"]))
      runPresetInstallMock.mockResolvedValue(result({ installed: ["p-one", "p-two"] }))
      render(<PluginMarketplace />)
      act(() => usePluginsStore.getState().setDiscoverOrigin("workspace"))

      const installBtn = await screen.findByTestId("preset-install-acme/repo:starter")
      fireEvent.click(installBtn)

      await waitFor(() => expect(runPresetInstallMock).toHaveBeenCalledTimes(1))
      const args = runPresetInstallMock.mock.calls[0][0] as {
        members: Array<{ id: string }>
        isInstalled: (id: string) => boolean
        install: unknown
        onProgress: unknown
      }
      expect(args.members.map((m) => m.id)).toEqual(["p-one", "p-two"])
      expect(args.isInstalled("p-one")).toBe(false)
      expect(typeof args.install).toBe("function")
      expect(typeof args.onProgress).toBe("function")
      await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("presets.resultInstalled"))
    })

    it("offers to save the installed and already-present plugins as a cogset", async () => {
      githubSourcePresets.push(preset("acme/repo:writer", ["p-one", "p-two"]))
      runPresetInstallMock.mockResolvedValue(result({ installed: ["p-one"], skipped: ["p-two"] }))
      render(<PluginMarketplace />)
      act(() => usePluginsStore.getState().setDiscoverOrigin("workspace"))
      fireEvent.click(await screen.findByTestId("preset-install-acme/repo:writer"))
      await waitFor(() =>
        expect(mockToast.message).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            action: expect.objectContaining({ label: "presets.saveAsCogset" }),
          })
        )
      )
      const call = mockToast.message.mock.calls.find(
        (entry) =>
          (entry[1] as { action?: { label: string } } | undefined)?.action?.label ===
          "presets.saveAsCogset"
      )!
      ;(call[1] as { action: { onClick: () => void } }).action.onClick()
      await waitFor(() =>
        expect(createCogsetFromPluginsMock).toHaveBeenCalledWith(
          expect.objectContaining({
            pluginIds: ["p-one", "p-two"],
            source: expect.objectContaining({ kind: "preset", presetId: "acme/repo:writer" }),
          })
        )
      )
      await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("presets.savedAsCogset"))
    })

    it("toasts the cancelled, all-skipped, and failed result branches", async () => {
      githubSourcePresets.push(preset("acme/repo:bundle", ["p-one"]))
      render(<PluginMarketplace />)
      act(() => usePluginsStore.getState().setDiscoverOrigin("workspace"))
      const installBtn = await screen.findByTestId("preset-install-acme/repo:bundle")

      runPresetInstallMock.mockResolvedValueOnce(result({ cancelled: ["p-one"] }))
      fireEvent.click(installBtn)
      await waitFor(() => expect(mockToast.message).toHaveBeenCalledWith("presets.resultCancelled"))

      runPresetInstallMock.mockResolvedValueOnce(result({ skipped: ["p-one"] }))
      fireEvent.click(installBtn)
      await waitFor(() =>
        expect(mockToast.message).toHaveBeenCalledWith("presets.resultAllSkipped")
      )

      runPresetInstallMock.mockResolvedValueOnce(
        result({ failed: [{ id: "p-one", name: "P One", message: "sha mismatch" }] })
      )
      fireEvent.click(installBtn)
      await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("presets.resultFailed"))
    })

    it("toasts the partial-success branch", async () => {
      githubSourcePresets.push(preset("acme/repo:bundle", ["p-one", "p-two"]))
      runPresetInstallMock.mockResolvedValue(
        result({
          installed: ["p-one"],
          failed: [{ id: "p-two", name: "P Two", message: "denied" }],
        })
      )
      render(<PluginMarketplace />)
      act(() => usePluginsStore.getState().setDiscoverOrigin("workspace"))
      fireEvent.click(await screen.findByTestId("preset-install-acme/repo:bundle"))
      await waitFor(() => expect(mockToast.warning).toHaveBeenCalledWith("presets.resultPartial"))
    })

    it("says why a preset cannot be installed without a desktop app or Host", async () => {
      // Not a once-return: card renders consume the gate too, so the override
      // must still hold when the click reaches it.
      mockCanUseTauriInvoke.mockReturnValue(false)
      githubSourcePresets.push(preset("acme/repo:bundle", ["p-one"]))
      render(<PluginMarketplace />)
      act(() => usePluginsStore.getState().setDiscoverOrigin("workspace"))
      fireEvent.click(await screen.findByTestId("preset-install-acme/repo:bundle"))
      expect(mockToast.error).toHaveBeenCalledWith("noHost")
      expect(runPresetInstallMock).not.toHaveBeenCalled()
      mockCanUseTauriInvoke.mockReturnValue(true)
    })
  })
})

// The marketplace Uninstall used to call `client.uninstallPlugin`, a method the
// registry client never had, so it threw on every click. It now asks for the
// same confirmation the Library does, and the dialog host runs the real
// (manager-backed) uninstall.
describe("a GitHub source that cannot be read", () => {
  it("is named with its reason and a retry instead of an empty section", async () => {
    mockSourceErrors.push(
      { repoRef: "acme/gone", message: "no marketplace.json found in this repository" },
      { repoRef: "acme/busy", message: "GitHub API rate limit reached" }
    )
    usePluginsStore.setState({ discoverOrigin: "workspace" })
    render(<PluginMarketplace />)
    const notice = await screen.findByTestId("plugin-marketplace-source-failures")
    expect(notice).toHaveTextContent("acme/gone: catalogError.no-catalog")
    expect(notice).toHaveTextContent("acme/busy: catalogError.rate-limited")
    expect(screen.queryByTestId("plugin-marketplace-empty-section")).toBeNull()

    fireEvent.click(within(notice).getByRole("button", { name: "retry" }))
    expect(mockRefreshSources).toHaveBeenCalledTimes(1)
  })

  it("stays out of the views that do not read GitHub sources", async () => {
    mockSourceErrors.push({ repoRef: "acme/gone", message: "GitHub API 500 for marketplace.json" })
    render(<PluginMarketplace />)
    expect(await screen.findByTestId("plugin-marketplace-source-failures")).toBeInTheDocument()
    act(() => usePluginsStore.getState().setDiscoverOrigin("registry"))
    expect(screen.queryByTestId("plugin-marketplace-source-failures")).toBeNull()
  })
})

describe("the recommended source on offer", () => {
  const OFFICIAL = "cognia-labs/cognia-plugins@marketplace"
  const offer = () => screen.queryByTestId(`marketplace-recommended-${OFFICIAL}`)

  it("is added from Discover itself while no source is saved", async () => {
    mockSavedSources = []
    render(<PluginMarketplace />)
    await waitFor(() => expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0))
    fireEvent.click(within(offer()!).getByRole("button", { name: "add" }))
    await waitFor(() => expect(mockSubscribe).toHaveBeenCalledWith(OFFICIAL))
    // The dialog's sentence about the field above it has no place here.
    expect(screen.queryByText("recommendedHint")).toBeNull()
  })

  it("stays, busy, until the source it added has answered", async () => {
    mockSavedSources = [{ id: OFFICIAL, repoRef: OFFICIAL, name: OFFICIAL }]
    const { rerender } = render(<PluginMarketplace />)
    expect(within(offer()!).getByRole("button")).toBeDisabled()
    mockSavedSources = [{ ...mockSavedSources[0], lastSyncedAt: 1, pluginCount: 10 }]
    rerender(<PluginMarketplace key="answered" />)
    expect(offer()).toBeNull()
  })

  it("is not made before the saved sources are read, or once one is saved", () => {
    mockSavedSources = []
    mockSourcesLoaded = false
    const { unmount } = render(<PluginMarketplace />)
    expect(offer()).toBeNull()
    unmount()
    mockSavedSources = [SAVED]
    mockSourcesLoaded = true
    render(<PluginMarketplace />)
    expect(offer()).toBeNull()
  })

  it("replaces the empty GitHub section, and keeps out of the other sources", async () => {
    mockSavedSources = []
    usePluginsStore.setState({ discoverOrigin: "workspace" })
    render(<PluginMarketplace />)
    expect(offer()).not.toBeNull()
    expect(screen.queryByTestId("plugin-marketplace-empty-section")).toBeNull()
    act(() => usePluginsStore.getState().setDiscoverOrigin("registry"))
    expect(offer()).toBeNull()
  })

  it("does not interrupt a search that found something, and helps one that did not", async () => {
    mockSavedSources = []
    githubSourceEntries.push({ id: "ws-1", name: "WorkspaceOne" })
    usePluginsStore.setState({ discoverOrigin: "workspace" })
    usePluginsStore.getState().setQuery("workspace")
    render(<PluginMarketplace />)
    expect(await screen.findByText("WorkspaceOne")).toBeInTheDocument()
    expect(offer()).toBeNull()
    act(() => usePluginsStore.getState().setQuery("kimi"))
    expect(await screen.findByTestId("plugin-marketplace-empty-search")).toBeInTheDocument()
    expect(offer()).not.toBeNull()
  })
})

describe("a build without a plugin registry", () => {
  it("shows every source for a remembered registry choice and ranking", async () => {
    delete process.env.NEXT_PUBLIC_COGNIA_PLUGIN_REGISTRY_URL
    githubSourceEntries.push({
      id: "from-github",
      name: "From GitHub",
      version: "1.0.0",
      type: "plugin",
      github: { owner: "acme", repo: "store" },
    })
    usePluginsStore.setState({ discoverOrigin: "registry", discoverCuration: "featured" })
    render(<PluginMarketplace />)
    expect(await screen.findByText("From GitHub")).toBeInTheDocument()
  })
})

describe("PluginMarketplace uninstall", () => {
  beforeEach(() => {
    usePluginsStore.setState({ deleteTarget: null, deleteQueue: [] })
  })

  it("routes an installed card's Uninstall through the shared confirm dialog", async () => {
    installedRows.push({
      id: "alpha",
      name: "Alpha (installed)",
      version: "1.0.0",
      source: "marketplace",
      capabilities: [],
      manifest: {},
    } as never)
    render(<PluginMarketplace />)
    await waitFor(() => expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0))
    fireEvent.click(screen.getAllByRole("button", { name: "uninstall" })[0]!)
    expect(usePluginsStore.getState().deleteTarget).toEqual({
      pluginId: "alpha",
      name: "Alpha (installed)",
    })
  })
})

describe("signed catalog cogpacks", () => {
  beforeEach(() => {
    usePluginsStore.getState().setDiscoverOrigin("workspace")
    catalogPacks.push({
      id: "acme/tools:writer",
      name: "Writer tools",
      catalogId: "acme/tools",
      location: { kind: "https", url: "https://example.test/writer.cogpack" },
      sha256: "a".repeat(64),
      publisherKey: "pinned",
    })
  })

  it("shows pack-only catalogs and forwards verified files to the same review as local imports", async () => {
    const verified = {
      name: "writer.cogpack",
      bytes: new Uint8Array([42]),
      inspected: { manifest: {} },
    }
    mockVerifiedPack.mockResolvedValueOnce(verified)
    render(<PluginMarketplace />)
    expect(await screen.findByText("Writer tools")).toBeInTheDocument()
    expect(screen.queryByText("emptySection")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "cogpacks.review" }))
    await waitFor(() => expect(mockReview).toHaveBeenCalledWith(verified))
    expect(mockVerifiedPack).toHaveBeenCalledWith(catalogPacks[0])
    act(() => usePluginsStore.getState().setDiscoverOrigin("registry"))
    expect(screen.queryByText("Writer tools")).not.toBeInTheDocument()
  })

  it("reports invalid pins without putting unverified content into the review", async () => {
    rejectedPacks.push({ repoRef: "acme/tools", rejected: [{ index: 1, issue: "invalid-sha256" }] })
    mockVerifiedPack.mockRejectedValueOnce(new Error("bad pack"))
    render(<PluginMarketplace />)
    expect(await screen.findByText("cogpacks.rejected")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "cogpacks.review" }))
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("cogpacks.verifyFailed"))
    expect(mockReview).not.toHaveBeenCalled()
  })
})
