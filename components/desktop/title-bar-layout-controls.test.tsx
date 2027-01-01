/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

const mockUiState = {
  sidebarCollapsed: false,
  guildRailCollapsed: false,
  statusBarCollapsed: false,
  focusMode: null as object | null,
  toggleSidebar: jest.fn(),
}

const mockRouter = { push: jest.fn() }
jest.mock("next/navigation", () => ({ useRouter: () => mockRouter }))

jest.mock("@/stores/ui/ui-store", () => ({
  useUIStore: (selector: (s: typeof mockUiState) => unknown) => selector(mockUiState),
}))

const mockTerminalState = {
  panelOpen: false,
  togglePanel: jest.fn(),
}
jest.mock("@/stores/terminal/terminal-store", () => ({
  useTerminalStore: (selector: (s: typeof mockTerminalState) => unknown) =>
    selector(mockTerminalState),
}))

const mockArtifactDockState = {
  dockCollapsed: true,
  unreadArtifact: false,
  toggleDock: jest.fn(),
  openBrowser: jest.fn(),
}
jest.mock("@/stores/artifact/artifact-dock-layout-store", () => ({
  useArtifactDockLayoutStore: (selector: (s: typeof mockArtifactDockState) => unknown) =>
    selector(mockArtifactDockState),
}))

const mockToggleGuildRail = jest.fn()
const mockToggleStatusBar = jest.fn()
const mockToggleFocusMode = jest.fn()
jest.mock("@/lib/desktop/menu-actions", () => ({
  toggleGuildRailAction: () => mockToggleGuildRail(),
  toggleStatusBarAction: () => mockToggleStatusBar(),
  toggleFocusModeAction: (router: unknown) => mockToggleFocusMode(router),
}))

// Inline-render the dropdown so checkbox items are directly queryable.
jest.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children, asChild }: { children: React.ReactNode; asChild?: boolean }) =>
    asChild ? <>{children}</> : <button>{children}</button>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuLabel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuCheckboxItem: ({
    children,
    checked,
    onCheckedChange,
    ...rest
  }: {
    children: React.ReactNode
    checked?: boolean
    onCheckedChange?: (v: boolean) => void
  }) => (
    <div
      role="menuitemcheckbox"
      aria-checked={checked}
      onClick={() => onCheckedChange?.(!checked)}
      {...rest}
    >
      {children}
    </div>
  ),
  DropdownMenuItem: ({
    children,
    onSelect,
    ...rest
  }: {
    children: React.ReactNode
    onSelect?: (e: Event) => void
  }) => (
    // Radix fires `onSelect` on activation and closes unless the handler calls
    // preventDefault; the mock reproduces both halves so the "keeps the menu
    // open" assertion is testing something real.
    <div
      role="menuitem"
      onClick={(e) => {
        const selectEvent = new Event("menu-select", { cancelable: true })
        onSelect?.(selectEvent)
        if (selectEvent.defaultPrevented) e.stopPropagation()
      }}
      {...rest}
    >
      {children}
    </div>
  ),
}))

const mockLogInfo = jest.fn()
const mockLogWarn = jest.fn()
jest.mock("@cognia/logging", () => ({
  ...jest.requireActual("@cognia/logging"),
  loggers: {
    ...jest.requireActual("@cognia/logging").loggers,
    ui: {
      info: (...args: unknown[]) => mockLogInfo(...args),
      warn: (...args: unknown[]) => mockLogWarn(...args),
      error: jest.fn(),
    },
  },
}))

const mockSaveSettings = jest.fn().mockResolvedValue(undefined)
const settingsRef: { webviewZoom?: number; sidebarSide?: "left" | "right" } = { webviewZoom: 1 }
jest.mock("@/stores/settings", () => {
  const state = () => ({ settings: { ...settingsRef }, save: mockSaveSettings })
  return {
    useSettingsStore: Object.assign((selector: (s: unknown) => unknown) => selector(state()), {
      getState: state,
    }),
  }
})

const mockApplyZoom = jest.fn(async (n: number) => Math.round(n * 20) / 20)
jest.mock("@/lib/tauri/webview-zoom", () => {
  const actual = jest.requireActual<typeof import("@/lib/tauri/webview-zoom")>(
    "@/lib/tauri/webview-zoom"
  )
  return { ...actual, applyZoom: (n: number) => mockApplyZoom(n) }
})

import { __resetZoomControlForTesting } from "@/lib/desktop/zoom-control"
import { TitleBarLayoutControls } from "./title-bar-layout-controls"

const onCustomize = jest.fn()

beforeEach(() => {
  __resetZoomControlForTesting()
  onCustomize.mockClear()
  settingsRef.sidebarSide = undefined
  mockUiState.sidebarCollapsed = false
  mockUiState.guildRailCollapsed = false
  mockUiState.statusBarCollapsed = false
  mockUiState.toggleSidebar.mockClear()
  mockTerminalState.panelOpen = false
  mockTerminalState.togglePanel.mockClear()
  mockArtifactDockState.dockCollapsed = true
  mockArtifactDockState.unreadArtifact = false
  mockArtifactDockState.toggleDock.mockClear()
  mockArtifactDockState.openBrowser.mockClear()
  mockToggleGuildRail.mockClear()
  mockToggleStatusBar.mockClear()
  mockSaveSettings.mockReset().mockResolvedValue(undefined)
  mockApplyZoom.mockClear()
  mockLogInfo.mockClear()
  mockLogWarn.mockClear()
  settingsRef.webviewZoom = 1.0
})

describe("TitleBarLayoutControls", () => {
  it("matches VS Code with one-click primary sidebar, panel, and secondary sidebar toggles", () => {
    render(<TitleBarLayoutControls onCustomize={onCustomize} />)
    expect(screen.getByTestId("title-bar-customize-layout")).toBeInTheDocument()

    const sidebar = screen.getByTestId("title-bar-toggle-sidebar")
    const panel = screen.getByTestId("title-bar-toggle-panel")
    const secondarySidebar = screen.getByTestId("title-bar-toggle-right-sidebar")

    expect(sidebar).toHaveAttribute("aria-pressed", "true")
    expect(panel).toHaveAttribute("aria-pressed", "false")
    expect(secondarySidebar).toHaveAttribute("aria-pressed", "false")
    expect(screen.queryByTestId("title-bar-toggle-guild-rail")).not.toBeInTheDocument()

    fireEvent.click(sidebar)
    fireEvent.click(panel)
    fireEvent.click(secondarySidebar)
    expect(mockUiState.toggleSidebar).toHaveBeenCalled()
    expect(mockTerminalState.togglePanel).toHaveBeenCalled()
    expect(mockArtifactDockState.toggleDock).toHaveBeenCalled()
  })

  // The chat header's own `ArtifactDockToggle` used to carry this dot; that copy
  // is gone now that the bar owns the control on every route, so the signal has
  // to live here or a background artifact arrives silently.
  it("marks the secondary-sidebar toggle when an artifact arrived while the dock was dismissed", () => {
    mockArtifactDockState.dockCollapsed = true
    mockArtifactDockState.unreadArtifact = true
    render(<TitleBarLayoutControls onCustomize={onCustomize} controls={["rightSidebar"]} />)
    const toggle = screen.getByTestId("title-bar-toggle-right-sidebar")
    expect(screen.getByTestId("title-bar-toggle-right-sidebar-unread")).toBeInTheDocument()
    expect(toggle).toHaveAccessibleName("unreadArtifacts")
  })

  it("drops the unread marker once the dock is open", () => {
    mockArtifactDockState.dockCollapsed = false
    mockArtifactDockState.unreadArtifact = true
    render(<TitleBarLayoutControls onCustomize={onCustomize} controls={["rightSidebar"]} />)
    expect(screen.queryByTestId("title-bar-toggle-right-sidebar-unread")).toBeNull()
    expect(screen.getByTestId("title-bar-toggle-right-sidebar")).toHaveAccessibleName(
      "toggleRightSidebar"
    )
  })

  it("can render one independently-customizable title-bar control", () => {
    render(<TitleBarLayoutControls onCustomize={onCustomize} controls={["panel"]} />)
    expect(screen.getByTestId("title-bar-toggle-panel")).toBeInTheDocument()
    expect(screen.queryByTestId("title-bar-toggle-sidebar")).toBeNull()
    expect(screen.queryByTestId("title-bar-toggle-right-sidebar")).toBeNull()
    expect(screen.queryByTestId("title-bar-customize-layout")).toBeNull()
  })

  it("renders a Customize Layout dropdown wiring every panel toggle", () => {
    render(<TitleBarLayoutControls onCustomize={onCustomize} />)
    expect(screen.getByTestId("title-bar-customize-layout")).toBeInTheDocument()
    const items = screen.getAllByRole("menuitemcheckbox")
    // 5 panel toggles and focus mode. The 8 per-segment checkboxes that used to follow them
    // are gone: they could only toggle visibility, and a menu is the wrong
    // place to drag things into an order.
    expect(items).toHaveLength(6)

    fireEvent.click(screen.getByText("toggleGuildRail"))
    fireEvent.click(screen.getByText("toggleSidebar"))
    fireEvent.click(screen.getByText("focusMode"))
    fireEvent.click(screen.getByText("toggleRightSidebar"))
    fireEvent.click(screen.getByText("toggleStatusBar"))
    fireEvent.click(screen.getByText("togglePanel"))
    expect(mockToggleGuildRail).toHaveBeenCalled()
    expect(mockUiState.toggleSidebar).toHaveBeenCalled()
    expect(mockToggleFocusMode).toHaveBeenCalledWith(mockRouter)
    expect(mockArtifactDockState.toggleDock).toHaveBeenCalled()
    expect(mockToggleStatusBar).toHaveBeenCalled()
    expect(mockTerminalState.togglePanel).toHaveBeenCalled()
  })

  it("reflects panel visibility as the checkbox checked state", () => {
    mockUiState.guildRailCollapsed = true
    render(<TitleBarLayoutControls onCustomize={onCustomize} />)
    const railItem = screen.getByText("toggleGuildRail").closest('[role="menuitemcheckbox"]')
    expect(railItem).toHaveAttribute("aria-checked", "false")
    const sidebarItem = screen.getByText("toggleSidebar").closest('[role="menuitemcheckbox"]')
    expect(sidebarItem).toHaveAttribute("aria-checked", "true")
  })

  it("shows focus mode on, and the rail it hides off", () => {
    mockUiState.guildRailCollapsed = false
    mockUiState.focusMode = {}
    render(<TitleBarLayoutControls onCustomize={onCustomize} />)
    expect(screen.getByTestId("views-toggle-focus-mode")).toHaveAttribute("aria-checked", "true")
    expect(screen.getByTestId("views-toggle-guild-rail")).toHaveAttribute("aria-checked", "false")
    mockUiState.focusMode = null
  })

  it("toggles the rail with no folded hint: the rail is never folded into the sidebar", () => {
    render(<TitleBarLayoutControls onCustomize={onCustomize} />)
    const railItem = screen.getByTestId("views-toggle-guild-rail")
    expect(railItem).toHaveAttribute("aria-checked", "true")
    expect(screen.queryByTestId("views-guild-rail-folded")).toBeNull()
    fireEvent.click(railItem)
    expect(mockToggleGuildRail).toHaveBeenCalled()
  })

  it("no longer lists the per-segment checkboxes", () => {
    render(<TitleBarLayoutControls onCustomize={onCustomize} />)
    for (const id of ["perf", "usage", "connectivity", "workspace", "accountTop"]) {
      expect(screen.queryByTestId(`title-bar-item-${id}`)).toBeNull()
    }
  })

  // The customizer can hide the segment this menu is in; a dialog owned here
  // went away with it, so the bar owns the dialog.
  it("asks the bar for the customizer instead of owning it", () => {
    render(<TitleBarLayoutControls onCustomize={onCustomize} />)
    fireEvent.click(screen.getByTestId("views-customize-bars"))
    expect(onCustomize).toHaveBeenCalledTimes(1)
  })

  // With the navigation rail on the right the conversation sidebar is there too.
  it("draws the sidebar toggle on the edge the sidebar is on", () => {
    const glyph = (testId: string) =>
      screen.getByTestId(testId).querySelector("svg")!.getAttribute("class")
    const { unmount } = render(<TitleBarLayoutControls onCustomize={onCustomize} />)
    expect(glyph("title-bar-toggle-sidebar")).toContain("panel-left")
    unmount()

    settingsRef.sidebarSide = "right"
    render(<TitleBarLayoutControls onCustomize={onCustomize} />)
    expect(glyph("title-bar-toggle-sidebar")).toContain("panel-right")
    expect(glyph("title-bar-toggle-sidebar")).not.toBe(glyph("title-bar-toggle-right-sidebar"))
  })

  it("reveals the browser panel — relocated from the chat header's globe button", () => {
    render(<TitleBarLayoutControls onCustomize={onCustomize} />)
    fireEvent.click(screen.getByTestId("views-open-browser"))
    expect(mockArtifactDockState.openBrowser).toHaveBeenCalled()
  })

  // Theme / locale / zoom used to hold three permanent slots in the status bar.
  // Theme and locale have homes in the View menu and Settings; zoom has no
  // other visible control (no Settings row, no native menu item), so it stays.
  describe("appearance controls", () => {
    it("offers no theme or language choice — those live in the View menu and Settings", () => {
      render(<TitleBarLayoutControls onCustomize={onCustomize} />)
      expect(screen.queryByTestId("views-theme-dark")).toBeNull()
      expect(screen.queryByTestId("views-locale-zh")).toBeNull()
      expect(screen.queryByText("appearanceGroup")).toBeNull()
    })

    // Items, because a menu only moves focus between its items: three buttons
    // inside one of them were out of the keyboard's reach.
    it("steps and resets the zoom from its own menu items", async () => {
      render(<TitleBarLayoutControls onCustomize={onCustomize} />)
      expect(screen.getByTestId("views-zoom-value")).toHaveTextContent("100%")
      for (const step of ["in", "out", "reset"]) {
        expect(screen.getByTestId(`views-zoom-${step}`)).toHaveAttribute("role", "menuitem")
      }

      fireEvent.click(screen.getByTestId("views-zoom-in"))
      await waitFor(() => expect(mockApplyZoom).toHaveBeenLastCalledWith(1.1))
      expect(screen.getByTestId("views-zoom-value")).toHaveTextContent("110%")

      // The next step counts from the last one, saved or not.
      fireEvent.click(screen.getByTestId("views-zoom-in"))
      await waitFor(() => expect(mockApplyZoom).toHaveBeenLastCalledWith(1.2))

      fireEvent.click(screen.getByTestId("views-zoom-reset"))
      await waitFor(() => expect(mockApplyZoom).toHaveBeenLastCalledWith(1))
    })

    it("clamps a persisted zoom that is out of range", () => {
      settingsRef.webviewZoom = 99
      render(<TitleBarLayoutControls onCustomize={onCustomize} />)
      expect(screen.getByTestId("views-zoom-value")).not.toHaveTextContent("9900%")
    })

    it("falls back to the default zoom when none is persisted", () => {
      settingsRef.webviewZoom = undefined
      render(<TitleBarLayoutControls onCustomize={onCustomize} />)
      expect(screen.getByTestId("views-zoom-value")).toHaveTextContent("100%")
    })

    it("keeps the menu open while stepping the zoom", () => {
      // Radix closes the menu on select; this row prevents that because
      // adjusting zoom is inherently repeated. The mock stops propagation only
      // when the handler called preventDefault, so a bubbling click reaching
      // the container would mean the guard is gone.
      const reachedContainer = jest.fn()
      render(
        <div onClick={reachedContainer}>
          <TitleBarLayoutControls onCustomize={onCustomize} />
        </div>
      )
      fireEvent.click(screen.getByTestId("views-zoom-in"))
      expect(reachedContainer).not.toHaveBeenCalled()

      // The plain browser item does NOT prevent default, so it still bubbles.
      fireEvent.click(screen.getByTestId("views-open-browser"))
      expect(reachedContainer).toHaveBeenCalled()
    })
  })
})
