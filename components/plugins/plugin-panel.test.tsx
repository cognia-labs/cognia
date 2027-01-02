/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { PluginRow } from "@/lib/db/plugin-types"
import { TooltipProvider } from "@/components/ui/tooltip"

// The cogset switcher has its own suite; here it only needs to render.
jest.mock("@/components/plugins/cogsets/cogset-switcher", () => ({
  CogsetSwitcher: () => null,
}))
jest.mock("@/components/plugins/cogsets/always-on-menu-item", () => ({
  AlwaysOnMenuItem: () => null,
}))

jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, vars?: Record<string, unknown>) => {
    if (vars && typeof vars.count === "number") return `${key}:${vars.count}`
    if (vars && typeof vars.name === "string") return `${key}:${vars.name}`
    if (vars && typeof vars.message === "string") return `${key}:${vars.message}`
    return key
  },
}))

jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ children, ...props }: { children: React.ReactNode }) => <a {...props}>{children}</a>,
}))

// Stateful next/navigation mock so the URL re-sync tests can swap the URL
// between renders.
let mockSearchString = ""
let mockSearchCacheKey = ""
let mockSearchCacheValue = new URLSearchParams("")
const mockReplace = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: mockReplace, back: jest.fn() }),
  usePathname: () => "/plugins",
  useSearchParams: () => {
    if (mockSearchString !== mockSearchCacheKey) {
      mockSearchCacheKey = mockSearchString
      mockSearchCacheValue = new URLSearchParams(mockSearchString)
    }
    return mockSearchCacheValue
  },
}))

const baseRow: PluginRow = {
  id: "plugin_x",
  name: "Test Plugin",
  version: "1.2.3",
  status: "enabled",
  source: "builtin",
  type: "frontend",
  enabled: true,
  capabilities: ["tools"],
  path: "builtin://x",
  manifest: { id: "plugin_x", permissions: ["clipboard:read"] },
  createdAt: 1,
  updatedAt: 1,
}

const mockRows: PluginRow[] = [baseRow]
const removableRow: PluginRow = {
  ...baseRow,
  source: "marketplace",
  path: "/plugins/plugin_x",
}

jest.mock("@/hooks/plugins/use-cogsets", () => ({
  ...jest.requireActual("@/hooks/plugins/use-cogsets"),
  usePluginCogsetMembership: () => null,
}))

jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => mockRows,
}))

jest.mock("@/lib/db/plugins", () => ({
  listPlugins: jest.fn(() => Promise.resolve(mockRows)),
  setPluginEnabled: jest.fn(),
  deletePlugin: jest.fn(),
  getPlugin: jest.fn(() => Promise.resolve(mockRows[0])),
  updatePlugin: jest.fn(async () => undefined),
}))

jest.mock("@/lib/plugin/bridge/scheduled-task-bridge", () => ({
  unregisterScheduledTasksForPlugin: jest.fn(async () => 0),
}))

// The cognia registry client behind the "Sync Registry" button.
jest.mock("@/lib/plugin/package/marketplace", () => ({
  getPluginMarketplace: jest.fn(() => ({
    checkForUpdates: jest.fn(async () => []),
  })),
}))

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), message: jest.fn() },
}))

const useDeveloperModeMock = jest.fn(() => true)
jest.mock("@/lib/plugin/devtools/developer-mode", () => ({
  useDeveloperMode: () => useDeveloperModeMock(),
}))

// The cascade-uninstall spies live inside the factory (jest.mock factories
// hit the TDZ for outer consts) and are re-exported so the test can assert
// the two table deletes actually fired.
// The registry sync's own behavior (catalog refresh, canonical updater
// routing, badge stamping, failure toast) is pinned by
// `hooks/plugins/use-plugin-registry-sync.test.ts`; here only the panel's
// wiring of it to the header refresh is under test.
const mockRegistrySync = { syncing: false, sync: jest.fn(async () => undefined) }
jest.mock("@/hooks/plugins/use-plugin-registry-sync", () => ({
  usePluginRegistrySync: () => mockRegistrySync,
}))

// The rows here have no runtime record, so the manager removes the package and
// what the plugin left behind without one.
const mockUninstallUnregistered = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/plugin/core/manager", () => ({
  ...jest.requireActual("@/lib/plugin/core/manager"),
  getPluginManager: () => ({
    uninstallUnregisteredPlugin: (...args: unknown[]) => mockUninstallUnregistered(...args),
  }),
}))

const mockDeleteTelemetry = jest.fn(async (_pluginId: string) => undefined)
jest.mock("@/lib/plugin/api/storage-api", () => ({
  ...jest.requireActual("@/lib/plugin/api/storage-api"),
  purgePluginStoredValues: jest.fn(async () => undefined),
}))
jest.mock("@/lib/plugin/telemetry/recorder", () => ({
  deletePluginTelemetryData: (pluginId: string) => mockDeleteTelemetry(pluginId),
}))
const mockDeleteAuditLog = jest.fn(async (_pluginId: string) => 0)
jest.mock("@/lib/plugin/security/audit-log-store", () => ({
  deletePluginAuditLog: (pluginId: string) => mockDeleteAuditLog(pluginId),
}))

jest.mock("@/lib/db/schema", () => {
  const deletePermissions = jest.fn(async () => undefined)
  const deleteAnalytics = jest.fn(async () => undefined)
  const db = {
    pluginAnalytics: {
      orderBy: () => ({ reverse: () => ({ toArray: async () => [] }) }),
      where: () => ({ equals: () => ({ delete: deleteAnalytics }) }),
    },
    pluginPermissions: {
      where: () => ({ equals: () => ({ delete: deletePermissions }) }),
    },
    // The marketplace-sources hook writes each catalog fetch's outcome back to
    // its row, so this stub has to cover the table too.
    pluginMarketplaceSources: {
      get: async () => undefined,
      put: async () => undefined,
      orderBy: () => ({ toArray: async () => [] }),
      delete: async () => undefined,
    },
  }
  return {
    getDb: () => db,
    captureDatabaseScope: () => ({ assertActive: () => undefined }),
    // lib/storage/storage-manager.ts subscribes at import time.
    onActiveDatabaseChange: () => () => undefined,
    __deletePermissions: deletePermissions,
    __deleteAnalytics: deleteAnalytics,
  }
})

// FeaturePageShell already has its own tests — stub it to a transparent
// composition wrapper so this test focuses on PluginPanel's wiring (which
// section / which detail content is mounted). The right pane's overlay-Sheet
// contract (`open` / `onOpenChange`, used below `lg`) is surfaced as a data
// attribute plus the two ways the real Sheet reports a change: its trigger and
// its dismiss.
jest.mock("@/components/feature-shell/feature-page-shell", () => ({
  FeaturePageShell: ({
    header,
    leftPane,
    rightPane,
    children,
  }: {
    header?: React.ReactNode
    leftPane?: { content: React.ReactNode }
    rightPane?: {
      content: React.ReactNode
      open?: boolean
      onOpenChange?: (open: boolean) => void
    }
    children: React.ReactNode
  }) => (
    <div data-testid="feature-page-shell">
      <div data-testid="shell-header">{header}</div>
      <div data-testid="shell-left">{leftPane?.content}</div>
      <div data-testid="shell-center">{children}</div>
      <div
        data-testid="shell-right"
        data-sheet-open={rightPane?.open === undefined ? "uncontrolled" : String(rightPane.open)}
      >
        {rightPane?.content}
      </div>
      <button type="button" onClick={() => rightPane?.onOpenChange?.(true)}>
        stub-open-right-sheet
      </button>
      <button type="button" onClick={() => rightPane?.onOpenChange?.(false)}>
        stub-dismiss-right-sheet
      </button>
    </div>
  ),
}))

jest.mock("./devtools/plugin-devtools-pane", () => ({
  PluginDevtoolsPane: () => <div data-testid="plugin-devtools-pane" />,
}))

// The detail pane has its own suite. Here it only has to say which plugin it
// is showing, so the sheet tests can tell "opened on the right plugin" apart
// from "opened on the empty state".
jest.mock("./detail/plugin-detail-pane", () => ({
  PluginDetailPane: ({
    onClose,
    onFilterApplied,
    reserveCloseCorner,
  }: {
    onClose?: () => void
    onFilterApplied?: () => void
    reserveCloseCorner?: boolean
  }) => {
    const { usePluginsStore: store } = jest.requireActual("@/stores/plugins")
    const id = store((s: { detailPluginId: string | null }) => s.detailPluginId)
    return (
      <div
        data-testid="plugin-detail-pane-stub"
        data-reserve-close={reserveCloseCorner ? "true" : undefined}
      >
        {id ?? "empty"}
        {onClose ? (
          <button type="button" onClick={onClose}>
            stub-close-detail
          </button>
        ) : null}
        {onFilterApplied ? (
          <button type="button" onClick={onFilterApplied}>
            stub-filter-applied
          </button>
        ) : null}
      </div>
    )
  },
}))

let mockBreakpoint: "mobile" | "tablet" | "desktop" = "tablet"
jest.mock("@/hooks/ui", () => ({
  ...jest.requireActual("@/hooks/ui"),
  useBreakpoint: () => mockBreakpoint,
}))

import { PluginPanel } from "./plugin-panel"
import { getPluginMarketplace } from "@/lib/plugin/package/marketplace"
import { deletePlugin } from "@/lib/db/plugins"
import { unregisterScheduledTasksForPlugin } from "@/lib/plugin/bridge/scheduled-task-bridge"
import { usePluginsStore, DEFAULT_PLUGIN_FILTERS } from "@/stores/plugins"
import { toast } from "sonner"
import * as dbSchema from "@/lib/db/schema"

const getPluginMarketplaceMock = getPluginMarketplace as unknown as jest.Mock
const { __deletePermissions: deletePermissionsMock, __deleteAnalytics: deleteAnalyticsMock } =
  dbSchema as unknown as { __deletePermissions: jest.Mock; __deleteAnalytics: jest.Mock }

beforeEach(() => {
  mockRows.length = 0
  mockRows.push(baseRow)
  mockSearchString = ""
  mockSearchCacheKey = ""
  mockSearchCacheValue = new URLSearchParams("")
  mockReplace.mockClear()
  jest.mocked(deletePlugin).mockClear()
  jest.mocked(unregisterScheduledTasksForPlugin).mockClear()
  jest.mocked(toast.success).mockClear()
  jest.mocked(toast.error).mockClear()
  deletePermissionsMock.mockClear()
  deleteAnalyticsMock.mockClear()
  mockDeleteTelemetry.mockClear()
  mockDeleteAuditLog.mockClear()
  mockUninstallUnregistered.mockClear()
  mockRegistrySync.syncing = false
  mockRegistrySync.sync.mockClear()
  getPluginMarketplaceMock.mockReturnValue({ checkForUpdates: jest.fn(async () => []) })
  useDeveloperModeMock.mockReset()
  useDeveloperModeMock.mockReturnValue(true)
  mockBreakpoint = "tablet"
  usePluginsStore.setState({
    activeSection: "library",
    librarySubFilter: "all",
    governanceView: "permissions",
    detailSubTab: "overview",
    listViewMode: "list",
    filters: DEFAULT_PLUGIN_FILTERS,
    selection: new Set(),
    detailPluginId: null,
    filterSheetOpen: false,
    importStaging: null,
    deleteTarget: null,
    permissionReviewTarget: null,
    conflictDialogTarget: null,
    rollbackTarget: null,
    updateDialog: null,
  })
})

/** The registry sync is the page header's refresh glyph. */
async function runSyncRegistry() {
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  await user.click(screen.getByTestId("plugin-sync-registry"))
}

describe("PluginPanel (3-pane shell)", () => {
  it("mounts the FeaturePageShell with left nav, library center, and detail right", () => {
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(screen.getByTestId("feature-page-shell")).toBeInTheDocument()
    // Left nav: PluginNavSidebar renders top-level section buttons.
    expect(screen.getByTestId("plugin-nav-library")).toBeInTheDocument()
    expect(screen.getByTestId("plugin-nav-discover")).toBeInTheDocument()
    expect(screen.getByTestId("plugin-nav-governance")).toBeInTheDocument()
    // Center: Library pane.
    expect(screen.getByTestId("plugin-library-pane")).toBeInTheDocument()
  })

  it("renders the active plugin row inside the library list center", () => {
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(screen.getByText("Test Plugin")).toBeInTheDocument()
    // The row prints the version once per width tier; CSS shows one.
    expect(screen.getAllByText("v1.2.3").length).toBeGreaterThan(0)
  })

  // The section panes load on demand (next/dynamic), so they arrive async.
  it("swaps the center pane to Discover when activeSection=discover", async () => {
    usePluginsStore.setState({ activeSection: "discover" })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(await screen.findByTestId("plugin-discover-pane")).toBeInTheDocument()
  })

  // The active section rides beside the title as a badge (`status` slot), not
  // as `context` text after the description — a trailing "· Library" read as
  // a stray fragment whenever the description truncated.
  it("shows the active section as a badge inside the page header", () => {
    render(<PluginPanel />, { wrapper: TooltipProvider })
    const header = screen.getByTestId("shell-header")
    expect(within(header).getByTestId("plugin-section-badge")).toHaveTextContent("library")
  })

  // The registry sync is the header's refresh glyph. Check for updates sits
  // in the toolbar strip just before Install, which ends the header's
  // actions where its primary button would be.
  it("draws Check for updates and the registry sync as header actions on Library", () => {
    render(<PluginPanel />, { wrapper: TooltipProvider })
    const header = screen.getByTestId("shell-header")
    expect(within(header).getByTestId("plugin-panel-toolbar")).toHaveAttribute(
      "data-layout",
      "header"
    )
    expect(within(header).getByTestId("plugin-install-trigger")).toBeInTheDocument()
    expect(within(header).queryByTestId("plugin-toolbar-more")).toBeNull()
    expect(within(header).getAllByTestId("plugin-check-updates")).toHaveLength(1)
    fireEvent.click(within(header).getByTestId("plugin-check-updates"))
    expect(usePluginsStore.getState().updateDialog).not.toBeNull()
    expect(within(header).getByTestId("plugin-sync-registry")).toHaveAccessibleName(
      "syncRegistryAria"
    )
    const strip = within(header).getByTestId("feature-header-actions")
    expect(strip.lastElementChild).toBe(within(header).getByTestId("plugin-panel-toolbar"))
    expect(within(header).getByTestId("plugin-panel-toolbar").lastElementChild).toBe(
      within(header).getByTestId("plugin-install-trigger")
    )
  })

  it("drops the Library actions in other sections", () => {
    usePluginsStore.setState({ activeSection: "governance" })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    const header = screen.getByTestId("shell-header")
    expect(within(header).queryByTestId("plugin-panel-toolbar")).toBeNull()
    expect(within(header).queryByTestId("plugin-check-updates")).toBeNull()
    expect(within(header).queryByTestId("plugin-sync-registry")).toBeNull()
  })

  it("follows the active section when the section changes", () => {
    usePluginsStore.setState({ activeSection: "governance" })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    const header = screen.getByTestId("shell-header")
    expect(within(header).getByTestId("plugin-section-badge")).toHaveTextContent("governance")
  })

  // The detail pane exists only while it has something to show: with
  // nothing selected the list takes the whole width.
  it("renders no detail pane while nothing is selected", () => {
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(screen.getByTestId("shell-right")).toBeEmptyDOMElement()
  })

  // Governance's aggregate views are per-plugin rows, so the same detail pane
  // follows a selection there.
  it("shows the detail pane in Governance once a plugin is selected", () => {
    usePluginsStore.setState({ activeSection: "governance", detailPluginId: "plugin_x" })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(screen.getByTestId("plugin-governance-pane")).toBeInTheDocument()
    expect(screen.getByTestId("plugin-detail-pane-stub")).toHaveTextContent("plugin_x")
  })

  // Discover lists registry entries (its own sheet shows those); an installed
  // plugin's detail beside them answered a question nobody asked there.
  it("never shows the installed-plugin detail beside Discover", () => {
    usePluginsStore.setState({ activeSection: "discover", detailPluginId: "plugin_x" })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(screen.getByTestId("shell-right")).toBeEmptyDOMElement()
  })

  it("keeps the facets in the nav rail rather than a second rail in the center", () => {
    mockBreakpoint = "desktop"
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(
      within(screen.getByTestId("shell-left")).getByTestId("plugin-nav-capability-facets")
    ).toBeInTheDocument()
    expect(
      within(screen.getByTestId("shell-center")).queryByTestId("plugin-category-facets")
    ).toBeNull()
  })

  it("renders the governance view picker in the header, not the left rail", () => {
    usePluginsStore.setState({ activeSection: "governance" })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(screen.getByTestId("plugin-governance-view-audit")).toBeInTheDocument()
    expect(screen.queryByTestId("plugin-nav-governance-sub-audit")).not.toBeInTheDocument()
  })

  it("switches the governance view from the header segments", () => {
    usePluginsStore.setState({ activeSection: "governance", governanceView: "permissions" })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    fireEvent.click(screen.getByTestId("plugin-governance-view-audit"))
    expect(usePluginsStore.getState().governanceView).toBe("audit")
  })

  it("uses the full workspace and hides plugin detail when activeSection=devtools", async () => {
    usePluginsStore.setState({ activeSection: "devtools", detailPluginId: "plugin_x" })
    render(<PluginPanel />, { wrapper: TooltipProvider })

    expect(await screen.findByTestId("plugin-devtools-pane")).toBeInTheDocument()
    expect(screen.getByTestId("shell-right")).toBeEmptyDOMElement()
  })

  it("redirects a disabled direct Devtools URL to Library and exposes the settings action", async () => {
    useDeveloperModeMock.mockReturnValue(false)
    mockSearchString = "section=devtools"

    render(<PluginPanel />, { wrapper: TooltipProvider })

    await waitFor(() => expect(usePluginsStore.getState().activeSection).toBe("library"))
    expect(mockReplace).toHaveBeenCalledWith("/plugins?section=library", { scroll: false })
    expect(toast.message).toHaveBeenCalledWith(
      "devtoolsDisabled.title",
      expect.objectContaining({ description: "devtoolsDisabled.description" })
    )
  })

  it("opens the rollback dialog when the store target is set", () => {
    usePluginsStore.setState({ rollbackTarget: "plugin_x" })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(screen.getAllByText(/title/).length).toBeGreaterThan(0)
  })

  it("keeps all bundled data when a stale confirmation asks for a cascade uninstall", async () => {
    usePluginsStore.getState().setDeleteTarget({ pluginId: "plugin_x", name: "Test Plugin" })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    fireEvent.click(screen.getByRole("checkbox", { name: /cascade/i }))
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(unregisterScheduledTasksForPlugin).not.toHaveBeenCalled()
    expect(deletePlugin).not.toHaveBeenCalled()
    expect(deletePermissionsMock).not.toHaveBeenCalled()
    expect(deleteAnalyticsMock).not.toHaveBeenCalled()
    expect(mockDeleteTelemetry).not.toHaveBeenCalled()
    expect(mockDeleteAuditLog).not.toHaveBeenCalled()
    expect(mockUninstallUnregistered).not.toHaveBeenCalled()
  })

  it("removes real scheduler tasks before a direct uninstall", async () => {
    mockRows[0] = removableRow
    usePluginsStore.setState({
      deleteTarget: { pluginId: "plugin_x", name: "Test Plugin" },
    })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))

    await waitFor(() => expect(unregisterScheduledTasksForPlugin).toHaveBeenCalledWith("plugin_x"))
    expect(deletePlugin).toHaveBeenCalledWith("plugin_x")
  })

  it("redirects a legacy ?tab=browse deep link to the canonical ?section=discover URL", () => {
    mockSearchString = "tab=browse"
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(mockReplace).toHaveBeenCalledWith("/plugins?section=discover", { scroll: false })
  })

  it("redirects ?tab=configure to the configurable library + configure subtab", () => {
    mockSearchString = "tab=configure"
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(mockReplace).toHaveBeenCalledWith(
      "/plugins?section=library&sub=configurable&subtab=configure",
      { scroll: false }
    )
  })

  it("hydrates new ?section=governance&gov=audit into the store on mount", () => {
    mockSearchString = "section=governance&gov=audit"
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(usePluginsStore.getState().activeSection).toBe("governance")
    expect(usePluginsStore.getState().governanceView).toBe("audit")
  })

  it("re-syncs section when ?section= changes after mount", () => {
    mockSearchString = "section=library"
    const { rerender } = render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(usePluginsStore.getState().activeSection).toBe("library")

    mockSearchString = "section=discover"
    rerender(<PluginPanel />)
    expect(usePluginsStore.getState().activeSection).toBe("discover")
  })

  it("does not redirect for an unknown ?tab= value", () => {
    mockSearchString = "tab=garbage"
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(mockReplace).not.toHaveBeenCalled()
  })

  it("ignores unknown ?section= values without overriding the current section", () => {
    mockSearchString = "section=library"
    const { rerender } = render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(usePluginsStore.getState().activeSection).toBe("library")

    mockSearchString = "section=garbage"
    rerender(<PluginPanel />)
    expect(usePluginsStore.getState().activeSection).toBe("library")
  })

  // ⌘K plugin results and every "View details" toast link here. The panel
  // used to ignore the param and land on the Library with nothing selected.
  it("opens the plugin named by ?plugin= and strips the one-shot param", () => {
    usePluginsStore.setState({ activeSection: "discover" })
    mockSearchString = "plugin=plugin_x&subtab=capabilities"
    render(<PluginPanel />, { wrapper: TooltipProvider })
    const state = usePluginsStore.getState()
    expect(state.activeSection).toBe("library")
    expect(state.detailPluginId).toBe("plugin_x")
    expect(state.detailSubTab).toBe("capabilities")
    expect(mockReplace).toHaveBeenCalledWith("/plugins", { scroll: false })
  })

  it("the header refresh runs the registry sync", async () => {
    render(<PluginPanel />, { wrapper: TooltipProvider })
    await runSyncRegistry()
    expect(mockRegistrySync.sync).toHaveBeenCalledTimes(1)
  })

  it("the header refresh reads busy while the registry sync runs", () => {
    mockRegistrySync.syncing = true
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(screen.getByTestId("plugin-sync-registry")).toHaveAttribute("aria-busy", "true")
  })

  it("cascade uninstall also drops the plugin's permissions, analytics, telemetry and audit rows", async () => {
    mockRows[0] = removableRow
    usePluginsStore.setState({
      deleteTarget: { pluginId: "plugin_x", name: "Test Plugin" },
    })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    fireEvent.click(screen.getByRole("checkbox", { name: /cascade/i }))
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))

    await waitFor(() => expect(jest.mocked(deletePlugin)).toHaveBeenCalledWith("plugin_x"))
    await waitFor(() => expect(deletePermissionsMock).toHaveBeenCalled())
    expect(deleteAnalyticsMock).toHaveBeenCalled()
    expect(mockDeleteTelemetry).toHaveBeenCalledWith("plugin_x")
    expect(mockDeleteAuditLog).toHaveBeenCalledWith("plugin_x")
    expect(mockUninstallUnregistered).toHaveBeenCalledWith(
      "plugin_x",
      expect.objectContaining({ purgeData: true })
    )
  })

  it("plain uninstall leaves permissions, analytics, telemetry and audit rows in place", async () => {
    mockRows[0] = removableRow
    usePluginsStore.setState({
      deleteTarget: { pluginId: "plugin_x", name: "Test Plugin" },
    })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))

    await waitFor(() => expect(jest.mocked(deletePlugin)).toHaveBeenCalledWith("plugin_x"))
    expect(deletePermissionsMock).not.toHaveBeenCalled()
    expect(deleteAnalyticsMock).not.toHaveBeenCalled()
    expect(mockDeleteTelemetry).not.toHaveBeenCalled()
    expect(mockDeleteAuditLog).not.toHaveBeenCalled()
    expect(mockUninstallUnregistered).toHaveBeenCalledWith(
      "plugin_x",
      expect.objectContaining({ purgeData: false })
    )
  })
})

// Below `lg` the shell renders the detail pane as an overlay Sheet. It used to
// be uncontrolled, so a click on a plugin's name only wrote the store and the
// row "did nothing". These pin that the selection drives the sheet.
describe("PluginPanel detail sheet (overlay tier)", () => {
  const sheet = () => screen.getByTestId("shell-right")

  it("controls the right pane's sheet instead of leaving it uncontrolled", () => {
    usePluginsStore.setState({ detailPluginId: "plugin_x" })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(sheet()).toHaveAttribute("data-sheet-open", "false")
  })

  it("opens the detail when the plugin name is clicked", async () => {
    const user = userEvent.setup()
    render(<PluginPanel />, { wrapper: TooltipProvider })
    await user.click(screen.getByTestId("plugin-library-row-plugin_x"))
    expect(usePluginsStore.getState().detailPluginId).toBe("plugin_x")
    expect(sheet()).toHaveAttribute("data-sheet-open", "true")
    expect(screen.getByTestId("plugin-detail-pane-stub")).toHaveTextContent("plugin_x")
  })

  it("opens the detail from the keyboard (Enter on the focused name)", async () => {
    const user = userEvent.setup()
    render(<PluginPanel />, { wrapper: TooltipProvider })
    screen.getByTestId("plugin-library-row-plugin_x").focus()
    await user.keyboard("{Enter}")
    expect(usePluginsStore.getState().detailPluginId).toBe("plugin_x")
    expect(sheet()).toHaveAttribute("data-sheet-open", "true")
  })

  it("opens the same detail surface from the row menu's Open details", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    await user.click(screen.getByRole("button", { name: "actionsMenuAria:Test Plugin" }))
    await user.click(await screen.findByRole("menuitem", { name: "openDetails" }))
    expect(usePluginsStore.getState().detailPluginId).toBe("plugin_x")
    expect(sheet()).toHaveAttribute("data-sheet-open", "true")
  })

  it("dismissing the sheet clears the selection so the same name reopens it", async () => {
    const user = userEvent.setup()
    render(<PluginPanel />, { wrapper: TooltipProvider })
    await user.click(screen.getByTestId("plugin-library-row-plugin_x"))
    await user.click(screen.getByRole("button", { name: "stub-dismiss-right-sheet" }))
    expect(usePluginsStore.getState().detailPluginId).toBeNull()
    // Nothing selected, so no pane at all.
    expect(sheet()).toBeEmptyDOMElement()

    await user.click(screen.getByTestId("plugin-library-row-plugin_x"))
    expect(sheet()).toHaveAttribute("data-sheet-open", "true")
  })

  it("does not pop the sheet for a selection that survived navigation", () => {
    usePluginsStore.setState({ detailPluginId: "plugin_x" })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(sheet()).toHaveAttribute("data-sheet-open", "false")
  })

  it("opens the kept selection when its name is clicked again after coming back", async () => {
    const user = userEvent.setup()
    const first = render(<PluginPanel />, { wrapper: TooltipProvider })
    await user.click(screen.getByTestId("plugin-library-row-plugin_x"))
    first.unmount()
    expect(usePluginsStore.getState().detailPluginId).toBe("plugin_x")

    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(sheet()).toHaveAttribute("data-sheet-open", "false")
    await user.click(screen.getByTestId("plugin-library-row-plugin_x"))
    expect(sheet()).toHaveAttribute("data-sheet-open", "true")
  })

  it("lets the pane's own trigger reopen the sheet on a surviving selection", async () => {
    const user = userEvent.setup()
    usePluginsStore.setState({ detailPluginId: "plugin_x" })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    await user.click(screen.getByRole("button", { name: "stub-open-right-sheet" }))
    expect(sheet()).toHaveAttribute("data-sheet-open", "true")
  })

  // The sheet covers the list. When something in the detail changed the
  // list's filters, the sheet steps aside so the result is visible.
  it("dismisses the sheet when the detail applies a list filter", async () => {
    const user = userEvent.setup()
    render(<PluginPanel />, { wrapper: TooltipProvider })
    await user.click(screen.getByTestId("plugin-library-row-plugin_x"))
    await user.click(screen.getByRole("button", { name: "stub-filter-applied" }))
    expect(usePluginsStore.getState().detailPluginId).toBeNull()
  })

  // One close control: the sheet's own corner button, which the pane keeps
  // clear instead of drawing a second one under it.
  it("lets the sheet's corner button close it, with the pane keeping that corner clear", async () => {
    const user = userEvent.setup()
    render(<PluginPanel />, { wrapper: TooltipProvider })
    await user.click(screen.getByTestId("plugin-library-row-plugin_x"))
    expect(screen.queryByRole("button", { name: "stub-close-detail" })).toBeNull()
    expect(screen.getByTestId("plugin-detail-pane-stub")).toHaveAttribute(
      "data-reserve-close",
      "true"
    )
  })
})

describe("PluginPanel inline detail (desktop tier)", () => {
  beforeEach(() => {
    mockBreakpoint = "desktop"
  })

  it("hands the inline pane a close button that clears the selection", async () => {
    const user = userEvent.setup()
    usePluginsStore.setState({ detailPluginId: "plugin_x" })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    await user.click(screen.getByRole("button", { name: "stub-close-detail" }))
    expect(usePluginsStore.getState().detailPluginId).toBeNull()
    expect(screen.getByTestId("shell-right")).toBeEmptyDOMElement()
  })

  it("closes the inline pane on Escape", () => {
    usePluginsStore.setState({ detailPluginId: "plugin_x" })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    fireEvent.keyDown(window, { key: "Escape" })
    expect(usePluginsStore.getState().detailPluginId).toBeNull()
  })

  it("leaves Escape to a text field that has focus", () => {
    usePluginsStore.setState({ detailPluginId: "plugin_x" })
    render(<PluginPanel />, { wrapper: TooltipProvider })
    const input = screen.getAllByRole("searchbox")[0] ?? screen.getAllByRole("textbox")[0]
    input.focus()
    fireEvent.keyDown(input, { key: "Escape" })
    expect(usePluginsStore.getState().detailPluginId).toBe("plugin_x")
  })
})

describe("PluginPanel section deep links on the web build", () => {
  it("does not select a desktop-only section from a URL off the desktop shell", () => {
    mockSearchString = "section=agent-packages"
    mockSearchCacheKey = ""
    render(<PluginPanel />, { wrapper: TooltipProvider })
    expect(usePluginsStore.getState().activeSection).toBe("library")
  })
})
