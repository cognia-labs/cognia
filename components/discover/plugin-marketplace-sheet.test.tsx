/**
 * @jest-environment jsdom
 */

import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { PluginMarketplaceEntry } from "@/hooks/plugins/use-plugin-marketplace"

jest.mock("@/lib/native/utils", () => ({
  ...jest.requireActual("@/lib/native/utils"),
  // `InstallButton` gates install on the desktop host, because the download
  // and checksum verification run in the Rust backend. These suites are about
  // what the surface renders and what it calls, not about the gate, which has
  // its own tests in `_shared/install-button.test.tsx`.
  canUseTauriInvoke: () => true,
}))

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) => {
    if (vars && Object.keys(vars).length > 0) return key + ":" + JSON.stringify(vars)
    return key
  },
  useLocale: () => "en",
}))

const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (msg: string) => toastSuccess(msg),
    error: (msg: string) => toastError(msg),
  },
}))

let platformValue: "tauri" | "mobile" | "web" = "web"
jest.mock("@/hooks/use-platform", () => ({
  usePlatform: () => platformValue,
}))

interface FakeMarketplaceState {
  query: string
  setQuery: jest.Mock
  state:
    | { kind: "idle" }
    | { kind: "loading" }
    | { kind: "ready"; results: PluginMarketplaceEntry[] }
    | { kind: "error"; error: string }
  featured: PluginMarketplaceEntry[]
  popular: PluginMarketplaceEntry[]
  recent: PluginMarketplaceEntry[]
  install: jest.Mock<Promise<void>, [string, string?]>
  uninstall: jest.Mock<Promise<void>, [string]>
  refresh: jest.Mock<Promise<void>, []>
  installingId: string | null
  total: number
  hasMore: boolean
  loadingMore: boolean
  loadMoreError: string | null
  loadMore: jest.Mock<Promise<void>, []>
}

let market: FakeMarketplaceState
const usePluginMarketplaceMock = jest.fn((_opts?: unknown) => market)
jest.mock("@/hooks/plugins/use-plugin-marketplace", () => ({
  usePluginMarketplace: (opts?: unknown) => usePluginMarketplaceMock(opts),
  loadPluginMarketplaceClient: jest.fn(async () => ({})),
}))
jest.mock("@/hooks/plugins/use-plugin-pre-install", () => ({
  usePluginPreInstall: () => ({
    target: null,
    resolveContinue: jest.fn(),
    resolveCancel: jest.fn(),
    install: async (id: string, version?: string) => {
      await market.install(id, version)
      return { status: "installed", pluginId: id }
    },
  }),
}))
jest.mock("@/components/plugins/dialogs/plugin-pre-install-dialog", () => ({
  PluginPreInstallDialog: () => null,
}))

import { PluginMarketplaceSheet } from "./plugin-marketplace-sheet"

const sampleEntries: PluginMarketplaceEntry[] = [
  {
    id: "plug-alpha",
    name: "Alpha",
    version: "1.0.0",
    description: "Sample alpha plugin",
    signed: true,
    type: "plugin",
  },
  {
    id: "plug-beta",
    name: "Beta",
    version: "0.5.0",
    description: "Sample beta plugin",
    signed: false,
    type: "plugin",
  },
]

function makeMarket(overrides: Partial<FakeMarketplaceState> = {}): FakeMarketplaceState {
  return {
    query: "",
    setQuery: jest.fn(),
    state: { kind: "ready", results: [] },
    featured: sampleEntries,
    popular: [],
    recent: [],
    install: jest.fn().mockResolvedValue(undefined),
    uninstall: jest.fn().mockResolvedValue(undefined),
    refresh: jest.fn().mockResolvedValue(undefined),
    installingId: null,
    total: 0,
    hasMore: false,
    loadingMore: false,
    loadMoreError: null,
    loadMore: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

beforeEach(() => {
  market = makeMarket()
  usePluginMarketplaceMock.mockClear()
  platformValue = "web"
  toastSuccess.mockReset()
  toastError.mockReset()
})

describe("<PluginMarketplaceSheet />", () => {
  it("renders a Browse marketplace trigger by default", () => {
    render(<PluginMarketplaceSheet installedIds={new Set()} />)
    expect(screen.getByTestId("discover-marketplace-trigger")).toHaveTextContent(
      "marketplace.browse"
    )
  })

  it("opens the sheet and renders the entries when the trigger is clicked", async () => {
    const user = userEvent.setup()
    render(<PluginMarketplaceSheet installedIds={new Set()} />)
    await user.click(screen.getByTestId("discover-marketplace-trigger"))
    expect(screen.getByTestId("discover-marketplace-sheet")).toBeInTheDocument()
    expect(screen.getByTestId("discover-marketplace-row-plug-alpha")).toBeInTheDocument()
    expect(screen.getByTestId("discover-marketplace-row-plug-beta")).toBeInTheDocument()
  })

  it("uses search results when the query is non-empty", async () => {
    market = makeMarket({
      query: "alpha",
      state: { kind: "ready", results: [sampleEntries[0]] },
    })
    const user = userEvent.setup()
    render(<PluginMarketplaceSheet installedIds={new Set()} />)
    await user.click(screen.getByTestId("discover-marketplace-trigger"))
    expect(screen.getByTestId("discover-marketplace-row-plug-alpha")).toBeInTheDocument()
    expect(screen.queryByTestId("discover-marketplace-row-plug-beta")).not.toBeInTheDocument()
  })

  describe("registry pages", () => {
    const entry = (id: string): PluginMarketplaceEntry => ({
      id,
      name: id,
      version: "1.0.0",
      type: "plugin",
    })
    const open = async () => {
      const user = userEvent.setup()
      render(<PluginMarketplaceSheet installedIds={new Set()} />)
      await user.click(screen.getByTestId("discover-marketplace-trigger"))
      return user
    }
    const rowIds = () =>
      screen
        .getAllByTestId(/^discover-marketplace-row-/)
        .map((row) => row.getAttribute("data-testid")!.replace("discover-marketplace-row-", ""))

    it("lists the registry after the ranked entries, each once", async () => {
      market = makeMarket({
        popular: [entry("popular")],
        state: { kind: "ready", results: [entry("a"), entry("popular"), sampleEntries[0]] },
        total: 3,
      })
      await open()
      expect(rowIds()).toEqual(["plug-alpha", "plug-beta", "popular", "a"])
      expect(screen.queryByTestId("discover-marketplace-load-more")).not.toBeInTheDocument()
    })

    it("asks for the next page and says how much of the registry is shown", async () => {
      market = makeMarket({
        state: { kind: "ready", results: [entry("a"), sampleEntries[0]] },
        total: 7,
        hasMore: true,
      })
      const user = await open()
      const button = screen.getByTestId("discover-marketplace-load-more")
      expect(button).toHaveTextContent('loadMore:{"shown":3,"total":7}')
      await user.click(button)
      expect(market.loadMore).toHaveBeenCalledTimes(1)
    })

    it("pages through search results too", async () => {
      market = makeMarket({
        query: "a",
        state: { kind: "ready", results: [entry("a")] },
        total: 2,
        hasMore: true,
      })
      const user = await open()
      expect(rowIds()).toEqual(["a"])
      await user.click(screen.getByTestId("discover-marketplace-load-more"))
      expect(market.loadMore).toHaveBeenCalledTimes(1)
    })

    it("reads the registry to its last page through the real hook", async () => {
      const real = jest.requireActual<typeof import("@/hooks/plugins/use-plugin-marketplace")>(
        "@/hooks/plugins/use-plugin-marketplace"
      )
      const catalog = ["a", "b", "c", "d", "e"].map(entry)
      real.__resetPluginMarketplaceClientForTests({
        searchPlugins: async ({ offset = 0 }) => ({
          plugins: catalog.slice(offset, offset + 2),
          total: catalog.length,
          hasMore: offset + 2 < catalog.length,
        }),
        getFeaturedPlugins: async () => [entry("d")],
        getPlugin: async () => null,
        installPlugin: async () => undefined,
      })
      usePluginMarketplaceMock.mockImplementation(
        real.usePluginMarketplace as unknown as typeof usePluginMarketplaceMock
      )
      try {
        const user = await open()
        const more = await screen.findByTestId("discover-marketplace-load-more")
        expect(rowIds()).toEqual(["d", "a", "b"])
        expect(more).toHaveTextContent('loadMore:{"shown":3,"total":5}')
        await user.click(more)
        // The page held `d`, already on screen as featured: only `c` is new.
        await waitFor(() => expect(rowIds()).toEqual(["d", "a", "b", "c"]))
        await user.click(screen.getByTestId("discover-marketplace-load-more"))
        await waitFor(() => expect(rowIds()).toEqual(["d", "a", "b", "c", "e"]))
        expect(screen.queryByTestId("discover-marketplace-load-more")).not.toBeInTheDocument()
      } finally {
        usePluginMarketplaceMock.mockImplementation(() => market)
        real.__resetPluginMarketplaceClientForTests(null)
      }
    })

    it("holds the button while a page is on its way", async () => {
      market = makeMarket({ hasMore: true, loadingMore: true })
      await open()
      expect(screen.getByTestId("discover-marketplace-load-more")).toBeDisabled()
    })

    it("keeps the list and the button when a page fails", async () => {
      market = makeMarket({ hasMore: true, loadMoreError: "HTTP 502" })
      await open()
      expect(screen.getByRole("alert")).toHaveTextContent("HTTP 502")
      expect(rowIds()).toEqual(["plug-alpha", "plug-beta"])
      expect(screen.getByTestId("discover-marketplace-load-more")).toBeEnabled()
    })
  })

  it("renders the installed badge for entries the user already has", async () => {
    const user = userEvent.setup()
    render(<PluginMarketplaceSheet installedIds={new Set(["plug-alpha"])} />)
    await user.click(screen.getByTestId("discover-marketplace-trigger"))
    expect(screen.getByTestId("discover-marketplace-installed-plug-alpha")).toBeInTheDocument()
    // Beta still shows an install button.
    expect(screen.getByTestId("discover-marketplace-install-plug-beta")).toBeInTheDocument()
  })

  it("calls market.install on click and surfaces a success toast", async () => {
    const user = userEvent.setup()
    render(<PluginMarketplaceSheet installedIds={new Set()} />)
    await user.click(screen.getByTestId("discover-marketplace-trigger"))
    await act(async () => {
      await user.click(screen.getByTestId("discover-marketplace-install-plug-alpha"))
    })
    expect(market.install).toHaveBeenCalledWith("plug-alpha", "1.0.0")
    expect(toastSuccess).toHaveBeenCalled()
  })

  it("disables the install button on mobile (Capacitor)", async () => {
    platformValue = "mobile"
    const user = userEvent.setup()
    render(<PluginMarketplaceSheet installedIds={new Set()} />)
    await user.click(screen.getByTestId("discover-marketplace-trigger"))
    const button = screen.getByTestId("discover-marketplace-install-plug-alpha")
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute("aria-disabled", "true")
  })

  it("renders an error message when the marketplace is unreachable", async () => {
    market = makeMarket({ state: { kind: "error", error: "offline" }, featured: [], popular: [] })
    const user = userEvent.setup()
    render(<PluginMarketplaceSheet installedIds={new Set()} />)
    await user.click(screen.getByTestId("discover-marketplace-trigger"))
    expect(screen.getByTestId("discover-marketplace-error")).toHaveTextContent("offline")
  })

  it("renders an empty state when no entries match", async () => {
    market = makeMarket({ featured: [], popular: [] })
    const user = userEvent.setup()
    render(<PluginMarketplaceSheet installedIds={new Set()} />)
    await user.click(screen.getByTestId("discover-marketplace-trigger"))
    expect(screen.getByTestId("discover-marketplace-empty")).toBeInTheDocument()
  })

  it("defers catalog loading until the sheet opens and does not mislabel sibling cards desktop-only during install", async () => {
    let finishInstall!: () => void
    market = makeMarket({
      install: jest.fn<Promise<void>, [string, string?]>(
        () =>
          new Promise<void>((resolve) => {
            finishInstall = resolve
          })
      ),
    })
    const user = userEvent.setup()
    render(<PluginMarketplaceSheet installedIds={new Set()} />)
    expect(usePluginMarketplaceMock).toHaveBeenCalledWith({ autoLoad: false })

    await user.click(screen.getByTestId("discover-marketplace-trigger"))
    await user.click(screen.getByTestId("discover-marketplace-install-plug-alpha"))

    // Sibling install button is temporarily disabled while alpha installs,
    // without falsely showing the "desktopOnly" notice on desktop.
    expect(screen.getByTestId("discover-marketplace-install-plug-beta")).toBeDisabled()
    expect(screen.queryByText("marketplace.desktopOnly")).not.toBeInTheDocument()

    await act(async () => {
      finishInstall()
    })
  })
})
