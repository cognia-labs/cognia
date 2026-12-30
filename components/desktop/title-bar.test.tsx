/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor, act, fireEvent, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const logInfo = jest.fn()
const logWarn = jest.fn()
const logError = jest.fn()

// A root-scoped translator (Go-menu labels are full keys) reads keys as given.
const toastErrorMock = jest.fn()
jest.mock("sonner", () => ({
  toast: Object.assign(jest.fn(), {
    success: jest.fn(),
    error: (...args: unknown[]) => toastErrorMock(...args),
  }),
}))

jest.mock("next-intl", () => ({
  useTranslations: (ns?: string) => (key: string) => (ns ? `${ns}.${key}` : key),
}))

jest.mock("@cognia/logging", () => ({
  ...jest.requireActual("@cognia/logging"),
  loggers: {
    ...jest.requireActual("@cognia/logging").loggers,
    ui: {
      info: (...args: unknown[]) => logInfo(...args),
      warn: (...args: unknown[]) => logWarn(...args),
      error: (...args: unknown[]) => logError(...args),
    },
    // `window-controls` (the shared fullscreen tracker) logs under the shell.
    shell: {
      child: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
    },
    // Pulled in transitively by the plugin extension slot → agent-team-store,
    // which calls `loggers.agent.child(...)` at module load.
    agent: {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      child: function () {
        return this
      },
    },
  },
  // Pulled in transitively by the plugin extension slot → extension-api → core/logger.
  createLogger: () => ({
    trace: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    fatal: jest.fn(),
    child: function () {
      return this
    },
    withContext: function () {
      return this
    },
  }),
}))

// `stores/index.ts` calls `isTauri()` at module top-level (Zustand
// `create()` factory). Declaring the jest.fn inside the factory dodges
// the TDZ that an outer const would otherwise hit during import hoisting.
jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn(),
  transport: { call: jest.fn().mockResolvedValue(undefined) },
}))
const isTauriMock = (jest.requireMock("@/lib/tauri") as { isTauri: jest.Mock }).isTauri
const transportCall = (jest.requireMock("@/lib/tauri") as { transport: { call: jest.Mock } })
  .transport.call

const setTheme = jest.fn()
const themeRef = { value: "system" as "light" | "dark" | "system" }
jest.mock("next-themes", () => ({
  useTheme: () => ({ theme: themeRef.value, setTheme }),
}))

const killSwitch = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/automation/client", () => ({
  desktop: { killSwitch: () => killSwitch() },
}))

const openVsxClear = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({ openVsxCache: { clear: openVsxClear } }),
}))

const minimize = jest.fn().mockResolvedValue(undefined)
const toggleMaximize = jest.fn().mockResolvedValue(undefined)
const close = jest.fn().mockResolvedValue(undefined)
const isMaximized = jest.fn().mockResolvedValue(false)
const isFullscreen = jest.fn().mockResolvedValue(false)
const setFullscreen = jest.fn().mockResolvedValue(undefined)
const setAlwaysOnTop = jest.fn().mockResolvedValue(undefined)
const isAlwaysOnTop = jest.fn().mockResolvedValue(false)
const onResized = jest.fn().mockResolvedValue(() => {})

jest.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    minimize,
    toggleMaximize,
    close,
    isMaximized,
    isFullscreen,
    setFullscreen,
    setAlwaysOnTop,
    isAlwaysOnTop,
    onResized,
  }),
}))

const openDialog = jest.fn().mockResolvedValue(null)
jest.mock("@tauri-apps/plugin-dialog", () => ({
  open: (...args: unknown[]) => openDialog(...args),
}))

jest.mock("@/lib/tauri/webview-zoom", () => {
  const actual = jest.requireActual<typeof import("@/lib/tauri/webview-zoom")>(
    "@/lib/tauri/webview-zoom"
  )
  return { ...actual, applyZoom: jest.fn() }
})

import * as webviewZoom from "@/lib/tauri/webview-zoom"
const applyZoom = webviewZoom.applyZoom as jest.Mock

const settingsRef = {
  webviewZoom: 1.0 as number | undefined,
  language: "en" as string,
  reduceMotion: false as boolean,
}
const settingsSave = jest.fn().mockResolvedValue(undefined)
// Function declarations, not consts: `jest.mock` factories are hoisted above
// every `const` in the module, so an arrow here would hit the TDZ the moment
// the mocked module is first required.
function buildSettings() {
  return {
    webviewZoom: settingsRef.webviewZoom,
    language: settingsRef.language,
    reduceMotion: settingsRef.reduceMotion,
    titleBarLayout: {
      order: barOrder ?? TITLE_BAR_ITEMS.map((m) => m.id),
      hidden: [...barHidden],
    },
  }
}
function buildSettingsStore() {
  return Object.assign(
    (selector: (s: unknown) => unknown) =>
      selector({ settings: buildSettings(), save: settingsSave }),
    { getState: () => ({ save: settingsSave, settings: buildSettings() }) }
  )
}
jest.mock("@/stores/settings", () => ({ useSettingsStore: buildSettingsStore() }))
jest.mock("@/stores/settings/settings-store", () => ({ useSettingsStore: buildSettingsStore() }))

const openFolderAsWorkspace = jest.fn().mockResolvedValue(null)
jest.mock("@/lib/workspace/open-folder", () => ({
  openFolderAsWorkspace: (...args: unknown[]) => openFolderAsWorkspace(...args),
}))

const openExternal = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/tauri/opener", () => ({
  openExternal: (...args: unknown[]) => openExternal(...args),
}))

const chatClear = jest.fn()
const setActiveSession = jest.fn()
const chatStateRef = {
  activeSessionId: null as string | null,
  status: "idle" as "idle" | "streaming" | "awaiting_approval" | "error",
}
jest.mock("@/stores/chat/chat-store", () => ({
  useChatStore: Object.assign(
    (
      selector: (s: {
        activeSessionId: string | null
        status: string
        sessions: Record<string, { status: string }>
      }) => unknown
    ) =>
      selector({
        activeSessionId: chatStateRef.activeSessionId,
        status: chatStateRef.status,
        sessions: chatStateRef.activeSessionId
          ? { [chatStateRef.activeSessionId]: { status: chatStateRef.status } }
          : {},
      }),
    { getState: () => ({ clear: chatClear, setActiveSession }) }
  ),
}))

const startNewSessionMock = jest.fn().mockResolvedValue({ id: "s-new" })
jest.mock("@/lib/chat/start-session", () => ({
  startNewSession: (...args: unknown[]) => startNewSessionMock(...args),
}))

const setSelectedGuild = jest.fn()
const toggleSidebar = jest.fn()
const toggleGuildRail = jest.fn()
const toggleStatusBar = jest.fn()
const requestCreate = jest.fn()
const requestChatHome = jest.fn()
const openFind = jest.fn()
const uiStateRef = {
  sidebarCollapsed: false,
  guildRailCollapsed: false,
  statusBarCollapsed: false,
}
// Segment order + visibility come from `settings.titleBarLayout` now, resolved
// by `useBarLayout` (covered by `components/shell/use-bar-layout.test.ts`).
// This suite drives the real hook through the settings mock below.
const barHidden = new Set<string>()
let barOrder: string[] | null = null

let mockPlatform: "tauri" | "web" = "tauri"
jest.mock("@/hooks/use-platform", () => ({ usePlatform: () => mockPlatform }))

// The customizer dialog reached from the bar's context menu / Views menu has
// its own suite.
jest.mock("@/components/shell/shell-layout-dialog", () => ({
  ShellLayoutDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="shell-layout-dialog" /> : null,
}))

jest.mock("@/stores/ui/ui-store", () => {
  const buildState = () => ({
    setSelectedGuild,
    toggleSidebar,
    toggleGuildRail,
    toggleStatusBar,
    requestCreate,
    requestChatHome,
    openFind,
    sidebarCollapsed: uiStateRef.sidebarCollapsed,
    guildRailCollapsed: uiStateRef.guildRailCollapsed,
    statusBarCollapsed: uiStateRef.statusBarCollapsed,
  })
  return {
    useUIStore: Object.assign(
      (selector: (s: ReturnType<typeof buildState>) => unknown) => selector(buildState()),
      { getState: buildState }
    ),
  }
})

// New title-bar segments — covered by their own suites; stub to keep this test
// focused on the title-bar shell + gating.
jest.mock("@/components/desktop/title-bar-quick-actions", () => ({
  TitleBarQuickActions: () => <div data-testid="title-bar-quick-actions" />,
}))
jest.mock("@/components/account/account-bar-button", () => ({
  AccountBarButton: () => <div data-testid="account-bar-button" />,
}))

const sessionRef = {
  value: undefined as undefined | { id: string; title: string; characterId?: string },
}
const characterRef = { value: undefined as undefined | { id: string; name: string } }
const recentSessionsRef = { value: [] as Array<{ id: string; title: string }> }
jest.mock("@/lib/db/sessions", () => ({ getSession: jest.fn(), listSessions: jest.fn() }))
jest.mock("@/lib/db/characters", () => ({ getCharacter: jest.fn() }))
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (factory: () => Promise<unknown> | unknown) => {
    const src = factory.toString()
    if (src.includes("listRecentSessions")) return recentSessionsRef.value
    if (src.includes("getCharacter")) return characterRef.value
    return sessionRef.value
  },
}))

const routerPush = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}))

const focusSessionInItsWorkspace = jest.fn().mockResolvedValue(true)
jest.mock("@/lib/chat/focus-session", () => ({
  CHAT_ROUTE: "/",
  focusSessionInItsWorkspace: (...args: unknown[]) => focusSessionInItsWorkspace(...args),
}))

const resolveCloseRequest = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/tauri/close-behavior", () => ({
  resolveCloseRequest: (...args: unknown[]) => resolveCloseRequest(...args),
}))

const toggleTerminalPanel = jest.fn()
const setTerminalPanelOpen = jest.fn()
const terminalStateRef = { panelOpen: false }
// Terminal > New goes through `spawnDefaultTerminal`, which hands
// `useTerminalStore.getState()` to the spawn orchestrator as its
// `TerminalStoreLike`. A selector-only mock made that path throw, so the mock
// also carries the surface the orchestrator touches: registration plus the
// session mutators it wires live session events to. One shared state object
// with a `panelOpen` getter, so the members keep stable identities across
// reads (as the real store's do) while the tests can still flip the panel via
// `terminalStateRef`.
const terminalStoreState = {
  get panelOpen() {
    return terminalStateRef.panelOpen
  },
  setPanelOpen: setTerminalPanelOpen,
  togglePanel: toggleTerminalPanel,
  sessions: {} as Record<string, unknown>,
  activeSessionIdByProject: {} as Record<string, string>,
  focusedPaneByAnchor: {} as Record<string, string>,
  splitPanes: {} as Record<string, string[]>,
  setHostState: jest.fn(),
  markTabActivity: jest.fn(),
  registerSession: jest.fn(),
  removeSession: jest.fn(),
  setSessionStatus: jest.fn(),
  setSessionExit: jest.fn(),
  setSessionCwd: jest.fn(),
  pushPrompt: jest.fn(),
  closePrompt: jest.fn(),
  pushCommand: jest.fn(),
}
jest.mock("@/stores/terminal/terminal-store", () => ({
  useTerminalStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector(terminalStoreState),
    { getState: () => terminalStoreState }
  ),
}))

// `spawnDefaultTerminal` itself stays real (its shell/profile/cwd precedence is
// covered by `lib/terminal/spawn-default.test.ts`); only the orchestrator — the
// seam that talks to the Rust PTY — is stubbed, the same boundary that suite
// mocks. Without it the menu item would drive the live transport chain against
// jsdom and resolve to an error outcome.
const spawnFromDockMock = jest.fn(async (_input: { store: unknown }) => ({
  kind: "spawned" as const,
  sessionId: "term-1",
  shell: "/bin/zsh",
}))
jest.mock("@/lib/terminal/spawn-orchestrator", () => ({
  spawnFromDock: (input: { store: unknown }) => spawnFromDockMock(input),
}))

// matchMedia mock — answers from `viewport.width`, so a test picks the tier the
// bar is in the way a window does.
const WIDE_PX = 1600
/** The minimum window's width: the `compact` tier. */
const NARROW_PX = 760
const viewport = { width: WIDE_PX, listeners: new Set<() => void>() }
beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => {
      const maxWidth = /max-width:\s*([\d.]+)px/.exec(query)?.[1]
      return {
        matches: maxWidth !== undefined && viewport.width <= Number(maxWidth),
        media: query,
        onchange: null,
        addEventListener: (_: string, cb: () => void) => viewport.listeners.add(cb),
        removeEventListener: (_: string, cb: () => void) => viewport.listeners.delete(cb),
        addListener: (cb: () => void) => viewport.listeners.add(cb),
        removeListener: (cb: () => void) => viewport.listeners.delete(cb),
        dispatchEvent: () => false,
      }
    },
  })
  // JSDOM doesn't ship document.execCommand; install a default no-op so
  // `jest.spyOn(document, "execCommand")` works in the Edit-menu tests.
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    writable: true,
    value: jest.fn().mockReturnValue(true),
  })
  // Tools → Clear Cache touches the Service Worker `caches` API. JSDOM
  // doesn't ship it; we provide a no-op so the action resolves cleanly in
  // tests that exercise it.
  if (typeof (globalThis as { caches?: unknown }).caches === "undefined") {
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      writable: true,
      value: { keys: async () => [], delete: async () => true },
    })
  }
})

import { registerAppShortcut, __resetAppRuntimeForTesting } from "@/lib/shortcuts/app-runtime"
import { useProjectStore } from "@/stores/project/project-store"
import { TitleBar } from "./title-bar"
import { CHROME_BUDGET, countControls } from "@/lib/ui/chrome-budget"
import { resetNavHistory } from "@/hooks/desktop/use-nav-history"
import { DEFAULT_TITLE_BAR_LAYOUT, TITLE_BAR_ITEMS } from "@cognia/plugin-contract/types/shell/bars"
import { createPortal } from "react-dom"
import {
  TitleBarOutletsProvider,
  TitleBarProjectionScope,
  useTitleBarProjection,
} from "@/components/shell/title-bar-outlets"
import { useShellColumnsStore } from "@/stores/ui/shell-columns-store"
import { COMMAND_PALETTE_REQUEST_EVENT } from "@/lib/shell/command-palette-request"
import { GO_MENU_IDS } from "@/lib/desktop/go-menu"
import { APP_MENUS } from "@/lib/desktop/app-menu"
import { __resetZoomControlForTesting } from "@/lib/desktop/zoom-control"

const onShowShortcuts = jest.fn()

/** Open the hamburger and one of its menus. */
async function openFoldedMenu(user: ReturnType<typeof userEvent.setup>, menu: string) {
  await user.click(await screen.findByTestId("title-bar-hamburger"))
  // Radix submenus open on ArrowRight from the focused trigger; jsdom pointer
  // events aren't reliable enough for hover.
  act(() => screen.getByTestId(`app-menu-section-${menu}`).focus())
  await user.keyboard("{ArrowRight}")
}

beforeEach(() => {
  resetNavHistory()
  __resetZoomControlForTesting()
  onShowShortcuts.mockReset()
  focusSessionInItsWorkspace.mockReset().mockResolvedValue(true)
  resolveCloseRequest.mockReset().mockResolvedValue(undefined)
  recentSessionsRef.value = []
  toggleTerminalPanel.mockReset()
  setTerminalPanelOpen.mockReset()
  terminalStateRef.panelOpen = false
  terminalStoreState.sessions = {}
  terminalStoreState.activeSessionIdByProject = {}
  terminalStoreState.focusedPaneByAnchor = {}
  terminalStoreState.splitPanes = {}
  useProjectStore.setState({ activeProjectId: null })
  __resetAppRuntimeForTesting()
  logInfo.mockReset()
  logWarn.mockReset()
  logError.mockReset()
  minimize.mockClear()
  toggleMaximize.mockClear()
  close.mockClear()
  isMaximized.mockClear().mockResolvedValue(false)
  isFullscreen.mockClear().mockResolvedValue(false)
  setFullscreen.mockClear().mockResolvedValue(undefined)
  setAlwaysOnTop.mockClear().mockResolvedValue(undefined)
  isAlwaysOnTop.mockClear().mockResolvedValue(false)
  onResized.mockClear().mockResolvedValue(() => {})
  openDialog.mockClear().mockResolvedValue(null)
  openFolderAsWorkspace.mockReset().mockResolvedValue(null)
  settingsSave.mockClear().mockResolvedValue(undefined)
  applyZoom.mockReset().mockImplementation(async (n: number) => Math.round(n * 20) / 20)
  openExternal.mockClear().mockResolvedValue(undefined)
  chatClear.mockClear()
  setActiveSession.mockClear()
  requestChatHome.mockReset()
  setSelectedGuild.mockReset()
  toggleSidebar.mockReset()
  toggleGuildRail.mockReset()
  toggleStatusBar.mockReset()
  requestCreate.mockReset()
  routerPush.mockClear()
  setTheme.mockClear()
  killSwitch.mockClear().mockResolvedValue(undefined)
  openVsxClear.mockClear().mockResolvedValue(undefined)
  transportCall.mockClear().mockResolvedValue(undefined)
  chatStateRef.activeSessionId = null
  chatStateRef.status = "idle"
  sessionRef.value = undefined
  characterRef.value = undefined
  settingsRef.webviewZoom = 1.0
  settingsRef.language = "en"
  settingsRef.reduceMotion = false
  themeRef.value = "system"
  uiStateRef.sidebarCollapsed = false
  uiStateRef.guildRailCollapsed = false
  uiStateRef.statusBarCollapsed = false
  mockPlatform = "tauri"
  barHidden.clear()
  barOrder = null
  openFind.mockClear()
  viewport.width = WIDE_PX
})

function setPlatform(platform: "Win32" | "MacIntel") {
  Object.defineProperty(navigator, "platform", { value: platform, configurable: true })
}

test("outside Tauri it is a plain application bar: no window controls, no menubar", async () => {
  // The bar renders in the web shell too — it is what the column headers
  // project into — but the frameless-window plumbing stays Tauri-only.
  isTauriMock.mockReturnValue(false)
  setPlatform("Win32")
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByTestId("title-bar")).toBeInTheDocument())
  expect(screen.getByTestId("title-bar")).toHaveClass("h-[var(--chrome-h)]")
  expect(screen.queryByLabelText("desktop.titleBar.minimize")).toBeNull()
  expect(screen.queryByLabelText("desktop.titleBar.close")).toBeNull()
  expect(screen.getByTestId("title-bar")).not.toHaveAttribute("data-window-controls")
  expect(screen.queryByText("desktop.menu.file.label")).toBeNull()
  expect(screen.queryByTestId("title-bar-hamburger")).toBeNull()
})

test("uses the shared chrome height, matching the column headers it hosts", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByTestId("title-bar")).toHaveClass("h-[var(--chrome-h)]"))
})

test("renders the brand text in Tauri", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() =>
    expect(screen.getByTestId("title-bar-title")).toHaveTextContent("desktop.titleBar.appName")
  )
})

test("clicking minimize/maximize/close routes to the Tauri window API and logs", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() =>
    expect(screen.getByLabelText("desktop.titleBar.minimize")).toBeInTheDocument()
  )
  expect(screen.getByTestId("title-bar")).toHaveAttribute("data-window-controls", "true")
  await user.click(screen.getByLabelText("desktop.titleBar.minimize"))
  await waitFor(() => expect(minimize).toHaveBeenCalled())
  expect(logInfo).toHaveBeenCalledWith("title-bar minimize")

  await user.click(screen.getByLabelText("desktop.titleBar.maximize"))
  await waitFor(() => expect(toggleMaximize).toHaveBeenCalled())

  await user.click(screen.getByLabelText("desktop.titleBar.close"))
  await waitFor(() => expect(close).toHaveBeenCalled())
})

test("hides menubar and window controls on Mac (system menu owns them)", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("MacIntel")
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.queryByLabelText("desktop.titleBar.minimize")).toBeNull())
  expect(screen.queryByLabelText("desktop.titleBar.close")).toBeNull()
  expect(screen.getByTestId("title-bar")).not.toHaveAttribute("data-window-controls")
  expect(screen.queryByText("desktop.menu.file.label")).toBeNull()
})

test("reserves room for the macOS traffic lights in a normal window", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("MacIntel")
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByTestId("title-bar")).toHaveClass("pl-22"))
})

test("drops the traffic-light reserve in macOS native fullscreen and restores it on exit", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("MacIntel")
  const callbacks: Array<() => Promise<void>> = []
  onResized.mockImplementation(async (cb: () => Promise<void>) => {
    callbacks.push(cb)
    return () => {}
  })
  isFullscreen.mockResolvedValue(true)
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  // Hidden buttons, so no blank band in front of the app icon. (The bar is
  // `pl-2` before the platform resolves too, so wait for the probe first.)
  await waitFor(() => expect(isFullscreen).toHaveBeenCalled())
  await act(async () => {})
  expect(screen.getByTestId("title-bar")).toHaveClass("pl-2")
  expect(screen.getByTestId("title-bar")).not.toHaveClass("pl-22")

  isFullscreen.mockResolvedValue(false)
  await waitFor(() => expect(callbacks.length).toBeGreaterThan(0))
  await act(async () => {
    for (const cb of callbacks) await cb()
  })
  await waitFor(() => expect(screen.getByTestId("title-bar")).toHaveClass("pl-22"))
})

test("logs a structured warning when Tauri window setup fails", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  isMaximized.mockRejectedValueOnce(new Error("boom"))
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() =>
    expect(logWarn).toHaveBeenCalledWith(
      "title-bar window setup failed",
      expect.objectContaining({ error: "boom" })
    )
  )
})

test("setup-failed warning falls back to String(err) for non-Error", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  isMaximized.mockRejectedValueOnce("plain string")
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() =>
    expect(logWarn).toHaveBeenCalledWith(
      "title-bar window setup failed",
      expect.objectContaining({ error: "plain string" })
    )
  )
})

test("Open Workspace warning falls back to String(err) for non-Error", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  openFolderAsWorkspace.mockRejectedValueOnce("not-an-error")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.file.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.file.label"))
  await user.click(await screen.findByText("desktop.menu.file.openWorkspace"))
  await waitFor(() =>
    expect(logWarn).toHaveBeenCalledWith(
      "title-bar open-workspace failed",
      expect.objectContaining({ error: "not-an-error" })
    )
  )
})

test("renders dynamic title when an active session resolves", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  chatStateRef.activeSessionId = "s1"
  sessionRef.value = { id: "s1", title: "My chat" }
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() =>
    expect(screen.getByTestId("title-bar-title")).toHaveTextContent(
      "desktop.titleBar.appNamedesktop.titleBar.separatorMy chat"
    )
  )
})

test("the title names the conversation, not its character", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  chatStateRef.activeSessionId = "s1"
  sessionRef.value = { id: "s1", title: "Session", characterId: "c1" }
  characterRef.value = { id: "c1", name: "Pixel" }
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() =>
    expect(screen.getByTestId("title-bar-title")).toHaveTextContent(
      "desktop.titleBar.appNamedesktop.titleBar.separatorSession"
    )
  )
})

test("Win/Linux menubar renders File / Edit / View / Go / Window / Help triggers", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.file.label")).toBeInTheDocument())
  expect(screen.getByText("desktop.menu.edit.label")).toBeInTheDocument()
  expect(screen.getByText("desktop.menu.view.label")).toBeInTheDocument()
  expect(screen.getByText("desktop.menu.go.label")).toBeInTheDocument()
  expect(screen.getByText("desktop.menu.window.label")).toBeInTheDocument()
  expect(screen.getByText("desktop.menu.help.label")).toBeInTheDocument()
})

// The Run menu only repeated File → New Workflow, Go → Scheduler / Squads and
// Tools → Kill-Switch, so it is gone (`lib/desktop/app-menu.ts`).
test("wide menubar exposes the Terminal menu and no Run menu", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.terminal.label")).toBeInTheDocument())
  expect(screen.queryByText("desktop.menu.run.label")).toBeNull()
})

test("Go > Scheduler navigates to /scheduler", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.go.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.go.label"))
  await user.click(await screen.findByTestId("go-menu-menubar-go-scheduler"))
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/scheduler"))
})

test("Terminal > New Terminal opens the dock and Toggle flips the panel", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.terminal.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.terminal.label"))
  await user.click(await screen.findByText("desktop.menu.terminal.new"))
  await waitFor(() => expect(setTerminalPanelOpen).toHaveBeenCalledWith(true))
  // "New" spawns as well as reveals — and hands the orchestrator the live
  // store, which is what `useTerminalStore.getState()` resolves to.
  await waitFor(() => expect(spawnFromDockMock).toHaveBeenCalled())
  expect(spawnFromDockMock.mock.calls.at(-1)![0].store).toBe(terminalStoreState)

  await user.click(screen.getByText("desktop.menu.terminal.label"))
  await user.click(await screen.findByText("desktop.menu.terminal.togglePanel"))
  await waitFor(() => expect(toggleTerminalPanel).toHaveBeenCalled())
})

test("Terminal menu dispatches the focused AI Shell registration", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  terminalStateRef.panelOpen = true
  terminalStoreState.activeSessionIdByProject = { "": "shell" }
  terminalStoreState.sessions = { shell: { id: "shell", kind: "pty", projectId: null } }
  const toggle = jest.fn()
  registerAppShortcut({ id: "terminal.aiShell.toggle", handler: toggle })
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.terminal.label"))
  await user.click(
    await screen.findByRole("menuitem", { name: "desktop.menu.terminal.aiShellToggle" })
  )
  expect(toggle).toHaveBeenCalledTimes(1)
})

test("Terminal menu disables AI Shell for serial devices", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  terminalStateRef.panelOpen = true
  terminalStoreState.activeSessionIdByProject = { "": "serial" }
  terminalStoreState.sessions = { serial: { id: "serial", kind: "serial", projectId: null } }
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.terminal.label"))
  expect(
    await screen.findByRole("menuitem", { name: "desktop.menu.terminal.aiShellToggle" })
  ).toHaveAttribute("aria-disabled", "true")
})

test("renders the nav arrows and layout controls", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByTestId("title-bar-nav-arrows")).toBeInTheDocument())
  expect(screen.getByTestId("title-bar-layout-controls")).toBeInTheDocument()
  expect(screen.getByTestId("title-bar-customize-layout")).toBeInTheDocument()
  // Back is disabled at the only-entry history bound.
  expect(screen.getByTestId("title-bar-nav-back")).toBeDisabled()
})

test("mounts the optional quick-actions / account segments when the layout shows them", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByTestId("title-bar-quick-actions")).toBeInTheDocument())
  expect(screen.getByTestId("account-bar-button")).toBeInTheDocument()
})

test("drops the segments the stored layout hides", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  for (const id of ["quickActions", "accountTop"]) barHidden.add(id)
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByTestId("title-bar-nav-arrows")).toBeInTheDocument())
  expect(screen.queryByTestId("title-bar-quick-actions")).toBeNull()
  expect(screen.queryByTestId("account-bar-button")).toBeNull()
})

// ADR-0270 §2 and §9: the icon rail's switcher is the desktop's only one, and
// the search pill has no caret menu beside it — it opens ⌘K.
test("draws no workspace switcher and no caret menu beside the search pill", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  const group = await screen.findByTestId("title-bar-command-center")
  expect(group.children).toHaveLength(1)
  expect(group).toContainElement(screen.getByTestId("title-bar-search-pill"))
  expect(screen.queryByTestId("title-bar-command-center-menu")).toBeNull()
  expect(screen.queryByTestId("workspace-switcher")).toBeNull()
})

// Delegates to newChatAction so this menu and the native menu bar stay in
// lockstep — it starts a real conversation rather than clearing to the welcome.
test("File > New Chat routes to the DM chat home without creating a session", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.file.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.file.label"))
  await user.click(await screen.findByText("desktop.menu.file.newChat"))
  // `newChatAction` lands on the welcome scope; the conversation is created
  // only when the user sends from there (lib/desktop/menu-actions.ts).
  await waitFor(() => expect(requestChatHome).toHaveBeenCalledWith({ kind: "dm" }))
  expect(startNewSessionMock).not.toHaveBeenCalled()
  // The old behavior nuked every open pane; it must not come back.
  expect(chatClear).not.toHaveBeenCalled()
})

test("File > Open Workspace creates/activates a workspace via the unified flow", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  openFolderAsWorkspace.mockResolvedValueOnce({ id: "p1" })
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.file.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.file.label"))
  await user.click(await screen.findByText("desktop.menu.file.openWorkspace"))
  await waitFor(() => expect(openFolderAsWorkspace).toHaveBeenCalledTimes(1))
  expect(settingsSave).not.toHaveBeenCalledWith(
    expect.objectContaining({ defaultWorkingDir: expect.anything() })
  )
})

test("File > Open Settings routes to /settings", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.file.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.file.label"))
  await user.click(await screen.findByText("desktop.menu.file.openSettings"))
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/settings"))
})

test("File > Open Logs routes to /logs", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.file.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.file.label"))
  await user.click(await screen.findByText("desktop.menu.file.openLogs"))
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/logs"))
})

// Closing the window follows the close preference and may only hide it in the
// tray; Quit ends the app whatever that preference says.
test("File > Quit ends the app instead of closing the window", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.file.label"))
  await user.click(await screen.findByText("desktop.menu.file.quit"))
  await waitFor(() => expect(resolveCloseRequest).toHaveBeenCalledWith("quit"))
  expect(close).not.toHaveBeenCalled()
})

test("Edit > Find opens the in-app find bar", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.edit.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.edit.label"))
  await user.click(await screen.findByText("desktop.menu.edit.find"))
  expect(openFind).toHaveBeenCalled()
})

test("Edit > Copy delegates to document.execCommand", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const exec = jest.spyOn(document, "execCommand").mockReturnValue(true)
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.edit.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.edit.label"))
  await user.click(await screen.findByText("desktop.menu.edit.copy"))
  expect(exec).toHaveBeenCalledWith("copy")
  exec.mockRestore()
})

test("View > Command Palette asks the palette to open", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  const seen: unknown[] = []
  const listener = (e: Event) => seen.push((e as CustomEvent).detail)
  window.addEventListener(COMMAND_PALETTE_REQUEST_EVENT, listener)
  try {
    render(<TitleBar onShowShortcuts={onShowShortcuts} />)
    await waitFor(() => expect(screen.getByText("desktop.menu.view.label")).toBeInTheDocument())
    await user.click(screen.getByText("desktop.menu.view.label"))
    await user.click(await screen.findByText("desktop.menu.view.commandPalette"))
    await waitFor(() => expect(seen).toHaveLength(1))
  } finally {
    window.removeEventListener(COMMAND_PALETTE_REQUEST_EVENT, listener)
  }
})

test("View > Toggle Sidebar calls toggleSidebar", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.view.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.view.label"))
  await user.click(await screen.findByText("desktop.menu.view.toggleSidebar"))
  expect(toggleSidebar).toHaveBeenCalled()
})

test("View > Toggle Fullscreen flips fullscreen state", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  isFullscreen.mockResolvedValue(false)
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.view.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.view.label"))
  await user.click(await screen.findByText("desktop.menu.view.toggleFullscreen"))
  await waitFor(() => expect(setFullscreen).toHaveBeenCalledWith(true))
})

test("View > Toggle Fullscreen logs an error when the API throws", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  isFullscreen.mockRejectedValueOnce(new Error("nope"))
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.view.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.view.label"))
  await user.click(await screen.findByText("desktop.menu.view.toggleFullscreen"))
  await waitFor(() =>
    expect(logError).toHaveBeenCalledWith("title-bar toggle-fullscreen failed", expect.any(Error))
  )
})

test("Go > Twin routes to /twin", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.go.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.go.label"))
  await user.click(await screen.findByText("desktop.guildRail.twin"))
  expect(routerPush).toHaveBeenCalledWith("/twin")
})

test("Go > Canvas sets the canvas guild", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.go.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.go.label"))
  await user.click(await screen.findByText("desktop.guildRail.canvas"))
  expect(setSelectedGuild).toHaveBeenCalledWith({ kind: "canvas" })
})

test("Window > Always on Top toggles state", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.window.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.window.label"))
  await user.click(await screen.findByText("desktop.menu.window.alwaysOnTop"))
  await waitFor(() => expect(setAlwaysOnTop).toHaveBeenCalledWith(true))
})

test("Help > Documentation opens the Cognia docs site", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.help.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.help.label"))
  await user.click(await screen.findByText("desktop.menu.help.documentation"))
  await waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://docs.cognia.cn"))
})

test("Help > Documentation logs error when openExternal throws", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  openExternal.mockRejectedValueOnce(new Error("blocked"))
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.help.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.help.label"))
  await user.click(await screen.findByText("desktop.menu.help.documentation"))
  await waitFor(() =>
    expect(logError).toHaveBeenCalledWith("menu action documentation failed", expect.anything())
  )
})

test("Help > About routes to settings about section", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.help.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.help.label"))
  await user.click(await screen.findByText("desktop.menu.help.about"))
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/settings?section=about"))
})

// `deep` hands the whole subtree to Tauri's drag script, which leaves controls
// out by itself. A second attribute further in would carve the bar up again.
test("the whole bar is one drag region, declared once", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const { container } = render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await screen.findByLabelText("desktop.titleBar.minimize")
  expect(screen.getByTestId("title-bar")).toHaveAttribute("data-tauri-drag-region", "deep")
  expect(container.querySelectorAll("[data-tauri-drag-region]")).toHaveLength(1)
})

test("logs an error when minimize itself rejects", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  minimize.mockRejectedValueOnce(new Error("min-fail"))
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() =>
    expect(screen.getByLabelText("desktop.titleBar.minimize")).toBeInTheDocument()
  )
  await user.click(screen.getByLabelText("desktop.titleBar.minimize"))
  await waitFor(() =>
    expect(logError).toHaveBeenCalledWith("title-bar minimize failed", expect.any(Error))
  )
})

test("logs an error when toggleMaximize rejects", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  toggleMaximize.mockRejectedValueOnce(new Error("max-fail"))
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() =>
    expect(screen.getByLabelText("desktop.titleBar.maximize")).toBeInTheDocument()
  )
  await user.click(screen.getByLabelText("desktop.titleBar.maximize"))
  await waitFor(() =>
    expect(logError).toHaveBeenCalledWith("title-bar toggle maximize failed", expect.any(Error))
  )
})

test("logs an error when close rejects", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  close.mockRejectedValueOnce(new Error("close-fail"))
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByLabelText("desktop.titleBar.close")).toBeInTheDocument())
  await user.click(screen.getByLabelText("desktop.titleBar.close"))
  await waitFor(() =>
    expect(logError).toHaveBeenCalledWith("title-bar close failed", expect.any(Error))
  )
})

test("shows the restore icon (and label) once the window is maximized", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  isMaximized.mockResolvedValue(true)
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByLabelText("desktop.titleBar.restore")).toBeInTheDocument())
})

test("clicking the search pill asks the palette to open — on every platform, in and out of Tauri", async () => {
  // It used to forge ⌘K / Ctrl+K and had to guess the modifier; the web shell
  // (where `isMac` is deliberately false) sent Ctrl+K to a Mac palette that
  // listens for ⌘K, and nothing opened. A request has no modifier to get wrong.
  const user = userEvent.setup()
  for (const [tauri, platform] of [
    [true, "Win32"],
    [true, "MacIntel"],
    [false, "MacIntel"],
  ] as const) {
    isTauriMock.mockReturnValue(tauri)
    setPlatform(platform)
    const seen: unknown[] = []
    const listener = (e: Event) => seen.push((e as CustomEvent).detail)
    window.addEventListener(COMMAND_PALETTE_REQUEST_EVENT, listener)
    const view = render(<TitleBar onShowShortcuts={onShowShortcuts} />)
    try {
      await waitFor(() => expect(screen.getByTestId("title-bar-search-pill")).toBeInTheDocument())
      await user.click(screen.getByTestId("title-bar-search-pill"))
      expect(seen).toHaveLength(1)
    } finally {
      window.removeEventListener(COMMAND_PALETTE_REQUEST_EVENT, listener)
      view.unmount()
    }
  }
})

test("streaming dot replaces the search icon when chat is streaming", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  chatStateRef.activeSessionId = "streaming-session"
  chatStateRef.status = "streaming"
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByTestId("title-bar-streaming-dot")).toBeInTheDocument())
})

// Tauri's drag script answers the double click on every platform. A handler here
// as well toggled twice, and the window stayed as it was.
test.each(["Win32", "MacIntel"] as const)(
  "leaves double-clicking the bar to the drag script on %s",
  async (platform) => {
    isTauriMock.mockReturnValue(true)
    setPlatform(platform)
    render(<TitleBar onShowShortcuts={onShowShortcuts} />)
    fireEvent.doubleClick(await screen.findByTestId("title-bar"))
    await act(async () => {})
    expect(toggleMaximize).not.toHaveBeenCalled()
  }
)

test("right-click opens the system menu on Win/Linux", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByTestId("title-bar")).toBeInTheDocument())
  fireEvent.contextMenu(screen.getByTestId("title-bar"))
  await waitFor(() =>
    expect(screen.getByTestId("title-bar-system-menu-trigger")).toBeInTheDocument()
  )
})

test("right-click on Mac opens the menu without the window commands", async () => {
  // The menu is no longer Win/Linux-only: it carries "Customize layout" on
  // every platform (see the customizer test below). What stays platform-gated
  // is the restore/minimize/maximize/close block, which macOS gets from the
  // traffic lights instead.
  isTauriMock.mockReturnValue(true)
  setPlatform("MacIntel")
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByTestId("title-bar")).toBeInTheDocument())
  fireEvent.contextMenu(screen.getByTestId("title-bar"))
  await waitFor(() =>
    expect(screen.getByTestId("title-bar-system-menu-trigger")).toBeInTheDocument()
  )
  expect(screen.queryByText("desktop.menu.window.close")).toBeNull()
  expect(screen.queryByText("desktop.menu.window.maximize")).toBeNull()
})

test("hamburger menu replaces Menubar at narrow widths", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  viewport.width = NARROW_PX
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByTestId("title-bar-hamburger")).toBeInTheDocument())
  expect(screen.queryByText("desktop.menu.file.label")).toBeNull()
})

test("the hamburger opens onto one submenu per menu", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  viewport.width = NARROW_PX
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByTestId("title-bar-hamburger"))
  // One row per menu, and nothing else until one is opened: all of it flat was
  // a list of 77 rows.
  expect(screen.getAllByRole("menuitem").map((row) => row.textContent)).toEqual(
    APP_MENUS.map((menu) => `desktop.menu.${menu.labelKey}`)
  )
})

// The hamburger is the entire menu on a narrow window, so its items must
// dispatch the same actions the wide menubar does rather than only render.
test.each([
  ["desktop.menu.tools.manageConnectors", "/settings?section=connections"],
  ["desktop.menu.tools.manageMcpServer", "/settings?section=external-bridge"],
  ["desktop.menu.tools.pluginDevtools", "/settings?section=plugins"],
])("hamburger > %s routes to %s", async (label, route) => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  viewport.width = NARROW_PX
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await openFoldedMenu(user, "tools")
  await user.click(await screen.findByText(label))
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith(route))
})

test("hamburger > Command Palette dispatches the shortcut", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  viewport.width = NARROW_PX
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await openFoldedMenu(user, "view")
  await user.click(await screen.findByText("desktop.menu.view.commandPalette"))
  await waitFor(() => expect(logInfo).toHaveBeenCalledWith("title-bar menu command-palette"))
})

// One folding rule (`lib/desktop/title-bar-density.ts`): a segment below its
// floor moves into its zone's "…" menu. It used to vanish through a Tailwind
// `hidden lg:flex`, leaving the workspace switcher unreachable from the bar.
test("a narrow window folds a segment below its floor into its zone's overflow menu", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  viewport.width = NARROW_PX
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await screen.findByTestId("title-bar-nav-arrows")
  expect(screen.queryByTestId("title-bar-quick-actions")).toBeNull()
  fireEvent.click(screen.getByTestId("title-bar-end-overflow-menu"))
  expect(await screen.findByTestId("title-bar-quick-actions")).toBeInTheDocument()
})

test("a viewport crossing the narrow breakpoint swaps the menubar for the hamburger", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  viewport.width = WIDE_PX
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.file.label")).toBeInTheDocument())
  // Drive the matchMedia listener the width hook subscribes to.
  act(() => {
    viewport.width = NARROW_PX
    viewport.listeners.forEach((cb) => cb())
  })
  await waitFor(() => expect(screen.getByTestId("title-bar-hamburger")).toBeInTheDocument())
})

test("act-friendly Edit > Undo path", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const exec = jest.spyOn(document, "execCommand").mockReturnValue(true)
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.edit.label"))
  await user.click(await screen.findByText("desktop.menu.edit.undo"))
  await waitFor(() => expect(exec).toHaveBeenCalledWith("undo"))
  exec.mockRestore()
})

test("Edit menu items log when execCommand throws", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const exec = jest.spyOn(document, "execCommand").mockImplementation(() => {
    throw new Error("nope")
  })
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.edit.label"))
  await user.click(await screen.findByText("desktop.menu.edit.paste"))
  await waitFor(() =>
    expect(logWarn).toHaveBeenCalledWith(
      "title-bar edit failed",
      expect.objectContaining({ cmd: "paste", error: "nope" })
    )
  )
  exec.mockRestore()
})

test("Window > Maximize via menubar toggles maximize", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.window.label"))
  await user.click(await screen.findByText("desktop.menu.window.maximize"))
  await waitFor(() => expect(toggleMaximize).toHaveBeenCalled())
})

test("View > Reload triggers the reload handler (logs the action)", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  // window.location.reload is not mockable in JSDOM; verify the handler ran
  // by asserting on the log line emitted right before the reload() call.
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.view.label")).toBeInTheDocument())
  await user.click(screen.getByText("desktop.menu.view.label"))
  await user.click(await screen.findByText("desktop.menu.view.reload"))
  await waitFor(() => expect(logInfo).toHaveBeenCalledWith("title-bar menu reload"))
})

test("act-wrap to silence pending-state warnings", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  await act(async () => {
    render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  })
})

// ---------------------------------------------------------------------------
// Coverage sweep: drive every still-untouched menu item so that the inline
// `onSelect={() => …}` closures show up as covered. We assert on a single
// observable side-effect per item and group them by parent menu.
// ---------------------------------------------------------------------------

test.each([
  ["edit", "redo", "redo"],
  ["edit", "cut", "cut"],
  ["edit", "paste", "paste"],
  ["edit", "selectAll", "selectAll"],
])("Edit > %s -> %s delegates to execCommand", async (_menu, item, cmd) => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const exec = jest.spyOn(document, "execCommand").mockReturnValue(true)
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.edit.label"))
  await user.click(await screen.findByText(`desktop.menu.edit.${item}`))
  expect(exec).toHaveBeenCalledWith(cmd)
  exec.mockRestore()
})

test.each([
  ["in", 1.1],
  ["out", 0.9],
  ["reset", 1.0],
])("View > Zoom %s applies the change", async (_kind, expected) => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.view.label"))
  // The zoom group lives inside a sub-menu trigger ("Cognia: Zoom"). Hover it
  // to reveal Zoom In / Out / Reset.
  await user.click(
    await screen.findByText(
      _kind === "in"
        ? "desktop.menu.view.zoomIn"
        : _kind === "out"
          ? "desktop.menu.view.zoomOut"
          : "desktop.menu.view.zoomReset"
    )
  )
  await waitFor(() => expect(applyZoom).toHaveBeenCalledWith(expect.closeTo(expected, 4)))
})

test("View > Zoom logs instead of throwing when the new zoom fails to persist", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  settingsSave.mockRejectedValueOnce(new Error("disk full"))
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.view.label"))
  await user.click(await screen.findByText("desktop.menu.view.zoomIn"))
  await waitFor(() =>
    expect(logWarn).toHaveBeenCalledWith("zoom persist failed", {
      error: "disk full",
    })
  )
})

test("a resize event refreshes the maximized state", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  let onResizedCb: (() => Promise<void>) | undefined
  onResized.mockImplementation(async (cb: () => Promise<void>) => {
    onResizedCb = cb
    return () => {}
  })
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(onResizedCb).toBeDefined())
  isMaximized.mockResolvedValueOnce(true)
  await act(async () => {
    await onResizedCb?.()
  })
  // Maximized → the button offers Restore rather than Maximize.
  await waitFor(() => expect(screen.getByLabelText("desktop.titleBar.restore")).toBeInTheDocument())
})

test("a rejecting resize disposer never surfaces as an unhandled rejection", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const unlisten = jest
    .fn()
    .mockRejectedValue(
      new TypeError("undefined is not an object (evaluating 'listeners[eventId].handlerId')")
    )
  onResized.mockResolvedValue(unlisten)
  const unhandled = jest.fn()
  process.on("unhandledRejection", unhandled)
  try {
    const { unmount } = render(<TitleBar onShowShortcuts={onShowShortcuts} />)
    await waitFor(() => expect(onResized).toHaveBeenCalled())
    await act(async () => {})
    expect(() => unmount()).not.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(unlisten).toHaveBeenCalledTimes(1)
    expect(unhandled).not.toHaveBeenCalled()
  } finally {
    process.off("unhandledRejection", unhandled)
  }
})

test("releases a resize listener whose registration resolves after unmount", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const unlisten = jest.fn()
  let resolveRegistration: ((fn: () => void) => void) | undefined
  onResized.mockImplementation(
    () =>
      new Promise<() => void>((resolve) => {
        resolveRegistration = resolve
      })
  )
  const { unmount } = render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(onResized).toHaveBeenCalled())
  unmount()
  expect(unlisten).not.toHaveBeenCalled()
  await act(async () => {
    resolveRegistration?.(unlisten)
  })
  expect(unlisten).toHaveBeenCalledTimes(1)
})

test.each([
  ["dms", "directMessages"],
  ["logs", "logs"],
  ["settings", "settings"],
])("Go > %s routes/dispatches as expected", async (target, labelKey) => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.go.label"))
  await user.click(await screen.findByText(`desktop.guildRail.${labelKey}`))
  // dms hits setSelectedGuild + push("/"), the other two just push.
  if (target === "dms") {
    expect(setSelectedGuild).toHaveBeenCalledWith({ kind: "dm" })
  } else {
    expect(routerPush).toHaveBeenCalledWith(`/${target}`)
  }
})

test("Window > Minimize via menubar minimizes the window", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.window.label"))
  await user.click(await screen.findByText("desktop.menu.window.minimize"))
  await waitFor(() => expect(minimize).toHaveBeenCalled())
})

test("Window > Close via menubar closes the window", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.window.label"))
  await user.click(await screen.findByText("desktop.menu.window.close"))
  await waitFor(() => expect(close).toHaveBeenCalled())
})

test("Always-on-top ignores missing setAlwaysOnTop API", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  // Simulate older Tauri builds that don't expose setAlwaysOnTop.
  setAlwaysOnTop.mockImplementationOnce(async () => {
    throw new Error("not supported")
  })
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.window.label"))
  await user.click(await screen.findByText("desktop.menu.window.alwaysOnTop"))
  await waitFor(() =>
    expect(logWarn).toHaveBeenCalledWith(
      "title-bar always-on-top failed",
      expect.objectContaining({ error: "not supported" })
    )
  )
})

test.each(APP_MENUS.map((menu) => [menu.id, menu] as const))(
  "hamburger > %s holds every command its menubar menu holds",
  async (id, menu) => {
    isTauriMock.mockReturnValue(true)
    setPlatform("Win32")
    viewport.width = NARROW_PX
    const user = userEvent.setup()
    render(<TitleBar onShowShortcuts={onShowShortcuts} />)
    await openFoldedMenu(user, id)
    for (const node of menu.items) {
      if (node.kind !== "action" && node.kind !== "toggle") continue
      expect(await screen.findByTestId(`app-menu-dropdown-${node.command}`)).toBeInTheDocument()
    }
  }
)

test("right-click system menu items each act on the window", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  isMaximized.mockResolvedValue(true)
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByLabelText("desktop.titleBar.restore")).toBeInTheDocument())
  fireEvent.contextMenu(screen.getByTestId("title-bar"))
  await waitFor(() =>
    expect(screen.getByTestId("title-bar-system-menu-trigger")).toBeInTheDocument()
  )
  // Click Restore — toggles maximize once and closes the menu.
  toggleMaximize.mockClear()
  await user.click(await screen.findByText("desktop.menu.window.restore"))
  await waitFor(() => expect(toggleMaximize).toHaveBeenCalled())
})

test("right-click system menu Close routes to handleClose", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  fireEvent.contextMenu(screen.getByTestId("title-bar"))
  await waitFor(() =>
    expect(screen.getByTestId("title-bar-system-menu-trigger")).toBeInTheDocument()
  )
  await user.click(
    await screen.findAllByText("desktop.menu.window.close").then((nodes) => nodes[0])
  )
  await waitFor(() => expect(close).toHaveBeenCalled())
})

test("right-click is suppressed when target is a button or menu trigger", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.file.label")).toBeInTheDocument())
  fireEvent.contextMenu(screen.getByText("desktop.menu.file.label"))
  expect(screen.queryByTestId("title-bar-system-menu-trigger")).toBeNull()
})

// ---------------------------------------------------------------------------
// Extended File menu (New Workflow / Agent Team / Character + Recent Sessions)
// ---------------------------------------------------------------------------

test("File > New Workflow signals create + routes to /workflows", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.file.label"))
  await user.click(await screen.findByText("desktop.menu.file.newWorkflow"))
  expect(requestCreate).toHaveBeenCalledWith("workflow")
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/workflows"))
})

test("File > New Squad signals create + routes to the Squads library", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.file.label"))
  await user.click(await screen.findByText("desktop.menu.file.newAgentTeam"))
  expect(requestCreate).toHaveBeenCalledWith("agentTeam")
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/settings?section=squads"))
})

test("File > New Agent opens the agents console's create chooser", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.file.label"))
  await user.click(await screen.findByText("desktop.menu.file.newAgent"))
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/agents?new=1"))
  expect(requestCreate).not.toHaveBeenCalled()
})

async function openRecentSessions(user: ReturnType<typeof userEvent.setup>) {
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.file.label"))
  const subTrigger = await screen.findByText("desktop.menu.file.recentSessions")
  act(() => subTrigger.focus())
  await user.keyboard("{ArrowRight}")
}

test("File > Recent Sessions opens a conversation in its own workspace", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  recentSessionsRef.value = [
    { id: "s1", title: "Latest chat" },
    { id: "s2", title: "" },
  ]
  const user = userEvent.setup()
  await openRecentSessions(user)
  // A conversation that has no title yet is still a row a person can read.
  expect(await screen.findByText("desktop.menu.file.recentSessionUntitled")).toBeInTheDocument()
  await user.click(screen.getByText("Latest chat"))
  expect(focusSessionInItsWorkspace).toHaveBeenCalledWith("s1")
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/"))
})

test("File > Recent Sessions shows the empty-state row when there are no sessions", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  await openRecentSessions(userEvent.setup())
  expect(await screen.findByText("desktop.menu.file.recentSessionsEmpty")).toBeInTheDocument()
})

// ---------------------------------------------------------------------------
// Extended View menu (toggles, theme submenu, language submenu, reduce motion)
// ---------------------------------------------------------------------------

test("View > Toggle Guild Rail calls toggleGuildRail", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.view.label"))
  await user.click(await screen.findByText("desktop.menu.view.toggleGuildRail"))
  expect(toggleGuildRail).toHaveBeenCalled()
})

test("View > Toggle Status Bar calls toggleStatusBar", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.view.label"))
  await user.click(await screen.findByText("desktop.menu.view.toggleStatusBar"))
  expect(toggleStatusBar).toHaveBeenCalled()
})

test("View > Theme submenu sets the chosen theme and persists it", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.view.label"))
  const themeTrigger = await screen.findByText("desktop.menu.view.theme")
  themeTrigger.focus()
  await user.keyboard("{ArrowRight}")
  const darkItem = await screen.findByRole("menuitemradio", {
    name: "desktop.menu.view.themeDark",
  })
  await user.click(darkItem)
  await waitFor(() => expect(setTheme).toHaveBeenCalledWith("dark"))
  await waitFor(() => expect(settingsSave).toHaveBeenCalledWith({ theme: "dark" }))
})

test("View > Language submenu persists the chosen locale", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.view.label"))
  const langTrigger = await screen.findByText("desktop.menu.view.language")
  langTrigger.focus()
  await user.keyboard("{ArrowRight}")
  const zhItem = await screen.findByRole("menuitemradio", {
    name: "desktop.menu.view.languageChinese",
  })
  await user.click(zhItem)
  await waitFor(() => expect(settingsSave).toHaveBeenCalledWith({ language: "zh-CN" }))
})

test("View > Reduce Motion flips the persisted boolean", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.view.label"))
  await user.click(await screen.findByText("desktop.menu.view.reduceMotion"))
  await waitFor(() =>
    expect(settingsSave).toHaveBeenCalledWith(
      expect.objectContaining({
        motion: expect.objectContaining({ reduce: true }),
        reduceMotion: true,
      })
    )
  )
})

// ---------------------------------------------------------------------------
// Extended Go menu — every new top-level destination
// ---------------------------------------------------------------------------

test.each([
  ["inbox", "/inbox/all"],
  ["workflows", "/workflows"],
  ["sites", "/sites"],
  ["skills", "/skills"],
  ["plugins", "/plugins"],
  ["squads", "/squads"],
  ["scheduler", "/scheduler"],
  ["discover", "/discover"],
  ["a2ui", "/a2ui"],
  // Destinations the old hand-written list left out.
  ["issues", "/issues"],
  ["memory", "/memory"],
  ["bots", "/bots"],
])("Go > %s routes to %s", async (key, route) => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.go.label"))
  await user.click(await screen.findByTestId(`go-menu-menubar-go-${key}`))
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith(route))
})

// ---------------------------------------------------------------------------
// Tools menu
// ---------------------------------------------------------------------------

// Command Palette lives under View only; Tools used to repeat it.
test("Tools does not repeat the Command Palette", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.tools.label"))
  expect(await screen.findByText("desktop.menu.tools.manageConnectors")).toBeInTheDocument()
  expect(screen.queryByText("desktop.menu.view.commandPalette")).toBeNull()
})

// The palette answers its registry chord (`app.commandPalette.toggle`, ⌘K /
// Ctrl+K). The menus used to advertise Ctrl+Shift+P, which only the native
// macOS menu binds.
test("View > Command Palette prints the chord the palette answers", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.view.label"))
  const item = await screen.findByTestId("app-menu-menubar-command-palette")
  expect(item).toHaveTextContent("Ctrl+K")
  expect(item).not.toHaveTextContent("cmdOrCtrlShiftP")
})

test("Tools > Automation Kill-Switch invokes the automation client", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.tools.label"))
  await user.click(await screen.findByText("desktop.menu.tools.automationKillSwitch"))
  await waitFor(() => expect(killSwitch).toHaveBeenCalled())
})

test("Tools > Automation Kill-Switch logs warning when the call throws", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  killSwitch.mockRejectedValueOnce(new Error("denied"))
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.tools.label"))
  await user.click(await screen.findByText("desktop.menu.tools.automationKillSwitch"))
  await waitFor(() =>
    expect(logWarn).toHaveBeenCalledWith(
      "title-bar tools automation-kill-switch failed",
      expect.objectContaining({ error: "denied" })
    )
  )
})

test("Tools > Manage Connectors routes to the connections settings tab", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.tools.label"))
  await user.click(await screen.findByText("desktop.menu.tools.manageConnectors"))
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/settings?section=connections"))
})

test("Tools > Manage MCP Server routes to external-bridge settings", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.tools.label"))
  await user.click(await screen.findByText("desktop.menu.tools.manageMcpServer"))
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/settings?section=external-bridge"))
})

test("Tools > Plugin DevTools routes to the plugins settings tab", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.tools.label"))
  await user.click(await screen.findByText("desktop.menu.tools.pluginDevtools"))
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/settings?section=plugins"))
})

test("Tools > Restart Sidecar invokes claude_restart_sidecar", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.tools.label"))
  await user.click(await screen.findByText("desktop.menu.tools.sidecarRestart"))
  await waitFor(() => expect(transportCall).toHaveBeenCalledWith("claude_restart_sidecar", {}))
})

test("Tools > Restart Sidecar logs warning when invoke fails", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  transportCall.mockRejectedValueOnce(new Error("offline"))
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.tools.label"))
  await user.click(await screen.findByText("desktop.menu.tools.sidecarRestart"))
  await waitFor(() =>
    expect(logWarn).toHaveBeenCalledWith(
      "title-bar tools sidecar-restart failed",
      expect.objectContaining({ error: "offline" })
    )
  )
  expect(toastErrorMock).toHaveBeenCalledWith(
    expect.stringContaining("desktop.menu.tools.sidecarRestartToastFail")
  )
})

test("Tools > Clear Cache wipes the openVsxCache table", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.tools.label"))
  await user.click(await screen.findByText("desktop.menu.tools.clearCache"))
  await waitFor(() => expect(openVsxClear).toHaveBeenCalled())
})

test("Tools > Clear Cache logs warning when the cache wipe rejects", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  openVsxClear.mockRejectedValueOnce(new Error("io"))
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.tools.label"))
  await user.click(await screen.findByText("desktop.menu.tools.clearCache"))
  await waitFor(() =>
    expect(logWarn).toHaveBeenCalledWith(
      "title-bar tools clear-cache failed",
      expect.objectContaining({ error: expect.stringContaining("openVsxCache") })
    )
  )
})

test("Help > Keyboard Shortcuts asks the shell for the reference", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.help.label"))
  await user.click(await screen.findByText("desktop.menu.help.keyboardShortcuts"))
  expect(onShowShortcuts).toHaveBeenCalledTimes(1)
})

// ---------------------------------------------------------------------------
// Go menu — one catalog-driven table for the Menubar and the hamburger
// ---------------------------------------------------------------------------

test("Menubar Go lists every Go-menu destination, in table order, with no shortcut hints", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await user.click(await screen.findByText("desktop.menu.go.label"))
  await screen.findByTestId(`go-menu-menubar-${GO_MENU_IDS[0]}`)
  const rendered = screen
    .getAllByTestId(/^go-menu-menubar-go-/)
    .map((el) => el.getAttribute("data-testid")?.replace("go-menu-menubar-", ""))
  expect(rendered).toEqual([...GO_MENU_IDS])
  for (const id of GO_MENU_IDS) {
    expect(screen.getByTestId(`go-menu-menubar-${id}`).textContent).not.toMatch(/shortcut/)
  }
})

test("hamburger Go lists every Go-menu destination", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  viewport.width = NARROW_PX
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await openFoldedMenu(user, "go")
  await screen.findByTestId(`go-menu-dropdown-${GO_MENU_IDS[0]}`)
  expect(
    screen
      .getAllByTestId(/^go-menu-dropdown-go-/)
      .map((el) => el.getAttribute("data-testid")?.replace("go-menu-dropdown-", ""))
  ).toEqual([...GO_MENU_IDS])
})

// ---------------------------------------------------------------------------
// Wide Menubar: ensure every new top-level trigger is rendered
// ---------------------------------------------------------------------------

test("wide menubar exposes Tools as a top-level trigger", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("Win32")
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  await waitFor(() => expect(screen.getByText("desktop.menu.tools.label")).toBeInTheDocument())
})

test("stays within the title-bar chrome control budget on macOS", async () => {
  // macOS is the tightest case worth guarding: `!isMac` suppresses the whole
  // in-window Menubar, so what remains IS the permanent control surface.
  // Ratchet, not a target — see lib/ui/chrome-budget.ts.
  //
  // `beforeEach` clears the hidden set so the other tests can assert every
  // segment; the budget must measure what users actually get, so restore the
  // shipped hidden set here.
  isTauriMock.mockReturnValue(true)
  setPlatform("MacIntel")
  for (const id of DEFAULT_TITLE_BAR_LAYOUT.hidden) barHidden.add(id)
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  const header = await screen.findByTestId("title-bar")
  expect(countControls(header)).toBeLessThanOrEqual(CHROME_BUDGET.titleBar)
})

test("offers a right-click route into the customizer on macOS too", async () => {
  isTauriMock.mockReturnValue(true)
  setPlatform("MacIntel")
  const user = userEvent.setup()
  render(<TitleBar onShowShortcuts={onShowShortcuts} />)
  const header = await screen.findByTestId("title-bar")
  fireEvent.contextMenu(header)
  const customize = await screen.findByTestId("title-bar-customize")
  // The window commands stay Win/Linux-only — macOS has the traffic lights.
  expect(screen.queryByText("desktop.menu.window.minimize")).toBeNull()
  await user.click(customize)
  expect(await screen.findByTestId("shell-layout-dialog")).toBeInTheDocument()
})

describe("the Win/Linux right-click system menu", () => {
  const openSystemMenu = async () => {
    isTauriMock.mockReturnValue(true)
    setPlatform("Win32")
    render(<TitleBar onShowShortcuts={onShowShortcuts} />)
    fireEvent.contextMenu(await screen.findByTestId("title-bar"))
    await waitFor(() =>
      expect(screen.getByTestId("title-bar-system-menu-trigger")).toBeInTheDocument()
    )
  }

  it("minimizes the window", async () => {
    const user = userEvent.setup()
    await openSystemMenu()
    await user.click(screen.getByText("desktop.menu.window.minimize"))
    await waitFor(() => expect(minimize).toHaveBeenCalled())
  })

  it("maximizes the window when it is not already maximized", async () => {
    const user = userEvent.setup()
    await openSystemMenu()
    await user.click(screen.getByText("desktop.menu.window.maximize"))
    await waitFor(() => expect(toggleMaximize).toHaveBeenCalled())
  })

  it("closes the window", async () => {
    const user = userEvent.setup()
    await openSystemMenu()
    await user.click(screen.getByText("desktop.menu.window.close"))
    await waitFor(() => expect(close).toHaveBeenCalled())
  })

  it("disables Restore while the window is not maximized", async () => {
    await openSystemMenu()
    expect(
      screen.getByText("desktop.menu.window.restore").closest("[role='menuitem']")
    ).toHaveAttribute("aria-disabled", "true")
  })

  it("also reaches the customizer, below the window commands", async () => {
    const user = userEvent.setup()
    await openSystemMenu()
    await user.click(screen.getByTestId("title-bar-customize"))
    expect(await screen.findByTestId("shell-layout-dialog")).toBeInTheDocument()
  })
})

// ---------------------------------------------------------------------------
// Column-header projection (components/shell/title-bar-outlets.tsx)
// ---------------------------------------------------------------------------

function ProjectedHeader({ zone }: { zone: "start" | "center" | "end" | "actions" }) {
  const outlet = useTitleBarProjection(zone)
  const content = <span data-testid={`projected-${zone}`}>{zone}</span>
  return outlet ? (
    createPortal(content, outlet)
  ) : (
    <div data-testid={`inline-${zone}`}>{content}</div>
  )
}

function renderProjecting(zones: Array<"start" | "center" | "end" | "actions">) {
  return render(
    <TitleBarOutletsProvider>
      <TitleBar onShowShortcuts={onShowShortcuts} />
      <TitleBarProjectionScope enabled>
        {zones.map((zone) => (
          <ProjectedHeader key={zone} zone={zone} />
        ))}
      </TitleBarProjectionScope>
    </TitleBarOutletsProvider>
  )
}

/**
 * jsdom measures every element at 0, which is exactly the "not measured yet"
 * case the bar treats as "do not clamp anything". Give the elements named here
 * a width so the clamp is exercised at all.
 */
function stubMeasuredWidths(widths: Record<string, number>): () => void {
  const original = Element.prototype.getBoundingClientRect
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const width = widths[this.getAttribute("data-testid") ?? ""] ?? 0
    return { ...new DOMRect(0, 0, width, 0).toJSON(), width, toJSON: () => ({}) } as DOMRect
  }
  return () => {
    Element.prototype.getBoundingClientRect = original
  }
}

describe("column-header projection", () => {
  beforeEach(() => {
    act(() =>
      useShellColumnsStore.setState({
        widths: { rail: 0, sidebar: 0, dock: 0 },
      })
    )
  })

  test("keeps task actions in right chrome independently of the closed dock", async () => {
    renderProjecting(["actions"])
    const actions = await screen.findByTestId("title-bar-outlet-actions")
    expect(actions).not.toHaveAttribute("hidden")
    expect(actions).toContainElement(screen.getByTestId("projected-actions"))
    expect(screen.getByTestId("title-bar-outlet-end")).toHaveAttribute("hidden")
    expect(actions.parentElement).toContainElement(screen.getByTestId("title-bar-toggle-panel"))
    act(() => useShellColumnsStore.setState({ widths: { rail: 0, sidebar: 0, dock: 512 } }))
    expect(actions).toContainElement(screen.getByTestId("projected-actions"))
  })

  test("outlets stay hidden and empty until something projects", async () => {
    isTauriMock.mockReturnValue(true)
    setPlatform("Win32")
    render(
      <TitleBarOutletsProvider>
        <TitleBar onShowShortcuts={onShowShortcuts} />
      </TitleBarOutletsProvider>
    )
    const start = await screen.findByTestId("title-bar-outlet-start")
    expect(start).toHaveAttribute("hidden")
    expect(screen.getByTestId("title-bar-outlet-center")).toHaveAttribute("hidden")
    expect(screen.getByTestId("title-bar-outlet-end")).toHaveAttribute("hidden")
    // The bar's own segments are untouched.
    expect(screen.getByTestId("title-bar-search-pill")).toBeInTheDocument()
    expect(screen.getByTestId("title-bar-search-pill")).not.toHaveAttribute("data-compact")
    expect(screen.getByTestId("title-bar-nav-arrows")).toBeInTheDocument()
    expect(screen.getByTestId("title-bar-toggle-sidebar")).toBeInTheDocument()
    expect(screen.getByTestId("title-bar-toggle-panel")).toBeInTheDocument()
  })

  test("hosts the conversation-rail header in the start outlet, sized to the rail below", async () => {
    isTauriMock.mockReturnValue(true)
    setPlatform("Win32")
    act(() => {
      useShellColumnsStore.getState().setColumnWidth("rail", 56)
      useShellColumnsStore.getState().setColumnWidth("sidebar", 296)
    })
    renderProjecting(["start"])
    const start = await screen.findByTestId("title-bar-outlet-start")
    await waitFor(() => expect(start).toContainElement(screen.getByTestId("projected-start")))
    expect(start).not.toHaveAttribute("hidden")
    // measured nav rail 56 + conversation rail 296, less the bar's own `pl-2`
    // (8) and the (jsdom-zero) width of the chrome ahead of the outlet.
    expect(start).toHaveStyle({ width: "344px" })
    // Projection sizes the outlet; on its own it folds nothing. The menubar
    // stays, and so do the bar's segments.
    expect(screen.getByText("desktop.menu.file.label")).toBeInTheDocument()
    expect(screen.queryByTestId("title-bar-hamburger")).toBeNull()
    expect(screen.getByTestId("title-bar-search-pill")).toBeInTheDocument()
  })

  test("with the rail turned off the start outlet spans the sidebar alone", async () => {
    isTauriMock.mockReturnValue(true)
    setPlatform("Win32")
    // The rail reports 0 while unmounted; the outlet is offset by what it draws.
    act(() => useShellColumnsStore.getState().setColumnWidth("sidebar", 296))
    renderProjecting(["start"])
    const start = await screen.findByTestId("title-bar-outlet-start")
    await waitFor(() => expect(start).toContainElement(screen.getByTestId("projected-start")))
    expect(start).toHaveStyle({ width: "288px" })
  })

  test("on a narrow window secondary navigation folds without losing actions", async () => {
    viewport.width = NARROW_PX
    isTauriMock.mockReturnValue(true)
    setPlatform("Win32")
    renderProjecting(["center"])
    const center = await screen.findByTestId("title-bar-outlet-center")
    await waitFor(() => expect(center).toContainElement(screen.getByTestId("projected-center")))
    const search = screen.getByTestId("title-bar-search-pill")
    expect(center.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(search).toHaveAttribute("data-compact", "true")
    expect(screen.queryByTestId("title-bar-title")).not.toBeInTheDocument()
    expect(screen.queryByTestId("title-bar-nav-arrows")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("title-bar-navigation-menu"))
    expect(screen.getByTestId("title-bar-nav-arrows")).toBeInTheDocument()
    // Every end-zone toggle stays. The projected chat header drops its own
    // copies of the two the bar owns (`components/chat/chat-header.tsx`).
    expect(screen.getByTestId("title-bar-toggle-sidebar")).toBeInTheDocument()
    expect(screen.getByTestId("title-bar-toggle-right-sidebar")).toBeInTheDocument()
    expect(screen.getByTestId("title-bar-toggle-panel")).toBeInTheDocument()
    // Start and end are still idle.
    expect(screen.getByTestId("title-bar-outlet-start")).toHaveAttribute("hidden")
    expect(screen.getByTestId("title-bar-outlet-end")).toHaveAttribute("hidden")
  })

  test("a wide chat keeps navigation in the leading center zone and search in right chrome", async () => {
    isTauriMock.mockReturnValue(true)
    setPlatform("Win32")
    renderProjecting(["center"])
    const center = await screen.findByTestId("title-bar-outlet-center")
    await waitFor(() => expect(center).toContainElement(screen.getByTestId("projected-center")))
    const rightChrome = screen.getByTestId("title-bar-right-chrome")
    expect(rightChrome).toContainElement(screen.getByTestId("title-bar-search-pill"))
    expect(screen.queryByTestId("title-bar-navigation-menu")).not.toBeInTheDocument()
    expect(center).toContainElement(screen.getByTestId("title-bar-nav-arrows"))
    expect(center.parentElement).not.toContainElement(screen.getByTestId("title-bar-search-pill"))
    expect(screen.queryByTestId("title-bar-center-counterweight")).not.toBeInTheDocument()
  })

  test("with nothing projected the centre zone has no counterweight", async () => {
    isTauriMock.mockReturnValue(true)
    setPlatform("Win32")
    renderProjecting([])
    await screen.findByTestId("title-bar-search-pill")
    // The un-projected bar centres its segments on its own — an extra flex
    // child there would push them off-centre.
    expect(screen.queryByTestId("title-bar-center-counterweight")).toBeNull()
  })

  test("sizes the end outlet to the artifact dock below", async () => {
    isTauriMock.mockReturnValue(true)
    setPlatform("Win32")
    act(() => useShellColumnsStore.getState().setColumnWidth("dock", 420))
    renderProjecting(["end"])
    const end = await screen.findByTestId("title-bar-outlet-end")
    await waitFor(() => expect(end).toContainElement(screen.getByTestId("projected-end")))
    // Rail is on the left by default, so nothing offsets the right edge; the
    // chrome after the outlet measures zero in jsdom.
    expect(end).toHaveStyle({ width: "420px" })
  })

  test("stops reserving the dock's full width once the centre would fall below half the bar", async () => {
    isTauriMock.mockReturnValue(true)
    setPlatform("Win32")
    const restore = stubMeasuredWidths({ "title-bar": 1200 })
    try {
      act(() => useShellColumnsStore.getState().setColumnWidth("dock", 900))
      renderProjecting(["center", "end"])
      const end = await screen.findByTestId("title-bar-outlet-end")
      // A workbench opened to its `wide` preset is half the window. Tracking it
      // exactly left the bar's own row 292px for the route history, the
      // workspace pill, the search pill AND the projected conversation title —
      // which truncated to one character beside ~600px of empty outlet. The
      // centre keeps half the bar (600), and the 308px it is short comes off
      // the end outlet: 900 - 308.
      await waitFor(() => expect(end).toHaveStyle({ width: "592px" }))
      // Nothing that is drawn moves — the dock header is right-aligned against
      // the bar's trailing chrome, so only the empty leading part is given up.
      expect(end).toContainElement(screen.getByTestId("projected-end"))
      // And an equal share of no slack is not centring, it is taking half of
      // what is left off the header beside it.
      expect(screen.queryByTestId("title-bar-center-counterweight")).toBeNull()
    } finally {
      restore()
    }
  })

  test("keeps chat controls on the right even when the title column has no spare width", async () => {
    isTauriMock.mockReturnValue(true)
    // macOS reserves 80px for the traffic lights, so a small window puts the
    // centre under half the bar on padding alone — with no projected column
    // beside it, and therefore nothing for the floor to take back.
    setPlatform("MacIntel")
    const restore = stubMeasuredWidths({ "title-bar": 150 })
    try {
      renderProjecting(["center"])
      await screen.findByTestId("title-bar")
      // Dropping the counterweight here would shove the cluster off-centre for
      // no gain: the floor is only worth enforcing when an outlet is actually
      // giving room up.
      await waitFor(() =>
        expect(screen.queryByTestId("title-bar-center-counterweight")).not.toBeInTheDocument()
      )
    } finally {
      restore()
    }
  })

  test("a dock the bar can afford is still tracked exactly without stealing title space", async () => {
    isTauriMock.mockReturnValue(true)
    setPlatform("Win32")
    const restore = stubMeasuredWidths({ "title-bar": 1200 })
    try {
      act(() => useShellColumnsStore.getState().setColumnWidth("dock", 300))
      renderProjecting(["center", "end"])
      const end = await screen.findByTestId("title-bar-outlet-end")
      await waitFor(() => expect(end).toHaveStyle({ width: "300px" }))
      expect(screen.queryByTestId("title-bar-center-counterweight")).not.toBeInTheDocument()
    } finally {
      restore()
    }
  })

  describe("the application menu, by the room the bar really has", () => {
    // The widths the bar's parts have in Chinese at a 16px root font.
    const MENUS = { "title-bar-menubar-ruler": 320, "title-bar-right-chrome": 250 }
    const controls = { "title-bar-window-controls": 132 }

    beforeEach(() => {
      isTauriMock.mockReturnValue(true)
      setPlatform("Win32")
      act(() => useShellColumnsStore.setState({ widths: { rail: 56, sidebar: 296, dock: 0 } }))
    })

    test("stays drawn in full on a wide window with a projected rail header", async () => {
      const restore = stubMeasuredWidths({ "title-bar": 1920, ...MENUS, ...controls })
      try {
        renderProjecting(["start"])
        const start = await screen.findByTestId("title-bar-outlet-start")
        await waitFor(() => expect(start).toContainElement(screen.getByTestId("projected-start")))
        expect(screen.getByText("desktop.menu.file.label")).toBeInTheDocument()
        expect(screen.queryByTestId("title-bar-hamburger")).toBeNull()
      } finally {
        restore()
      }
    })

    test("folds where the full menus would push the search over the buttons", async () => {
      // 800 - 8 - 324 - 382 leaves the centre 86px, whatever the tier says.
      const restore = stubMeasuredWidths({ "title-bar": 800, ...MENUS, ...controls })
      try {
        renderProjecting([])
        expect(await screen.findByTestId("title-bar-hamburger")).toBeInTheDocument()
        expect(screen.queryByText("desktop.menu.file.label")).toBeNull()
      } finally {
        restore()
      }
    })

    test("folds later in a language with shorter menus", async () => {
      const width = (menus: number) => ({
        "title-bar": 1040,
        ...MENUS,
        ...controls,
        "title-bar-menubar-ruler": menus,
      })
      let restore = stubMeasuredWidths(width(359))
      const english = renderProjecting([])
      expect(await screen.findByTestId("title-bar-hamburger")).toBeInTheDocument()
      restore()
      english.unmount()
      restore = stubMeasuredWidths(width(320))
      try {
        renderProjecting([])
        await waitFor(() => expect(screen.getByText("desktop.menu.file.label")).toBeInTheDocument())
        expect(screen.queryByTestId("title-bar-hamburger")).toBeNull()
      } finally {
        restore()
      }
    })
  })

  test("the window controls are outside the part of the bar that clips", async () => {
    isTauriMock.mockReturnValue(true)
    setPlatform("Win32")
    renderProjecting(["start"])
    const controls = await screen.findByTestId("title-bar-window-controls")
    expect(within(controls).getByLabelText("desktop.titleBar.close")).toBeInTheDocument()
    expect(controls).toHaveClass("shrink-0")
    expect(controls.parentElement).toBe(screen.getByTestId("title-bar"))
    expect(screen.getByTestId("title-bar-right-chrome").closest(".overflow-hidden")).not.toBeNull()
    expect(controls.closest(".overflow-hidden")).toBeNull()
  })

  test("a right-click on a projected header opens the bar's menu, unless the header has its own", async () => {
    isTauriMock.mockReturnValue(true)
    setPlatform("Win32")
    renderProjecting(["start"])
    const header = await screen.findByTestId("projected-start")
    await waitFor(() =>
      expect(screen.getByTestId("title-bar-outlet-start")).toContainElement(header)
    )
    const own = (event: Event) => event.preventDefault()
    header.addEventListener("contextmenu", own)
    fireEvent.contextMenu(header)
    expect(screen.queryByText("desktop.menu.window.minimize")).toBeNull()
    header.removeEventListener("contextmenu", own)
    fireEvent.contextMenu(header)
    expect(await screen.findByText("desktop.menu.window.minimize")).toBeInTheDocument()
  })

  test("the layout editor outlives the Views segment it was opened from", async () => {
    isTauriMock.mockReturnValue(true)
    setPlatform("Win32")
    const user = userEvent.setup()
    const view = render(<TitleBar onShowShortcuts={onShowShortcuts} />)
    fireEvent.contextMenu(await screen.findByTestId("title-bar"))
    await user.click(await screen.findByTestId("title-bar-customize"))
    await screen.findByTestId("shell-layout-dialog")
    expect(screen.getByTestId("title-bar-customize-layout")).toBeInTheDocument()
    barHidden.add("layoutControls")
    view.rerender(<TitleBar onShowShortcuts={onShowShortcuts} />)
    expect(screen.queryByTestId("title-bar-customize-layout")).toBeNull()
    expect(screen.getByTestId("shell-layout-dialog")).toBeInTheDocument()
  })

  test("without a provider (mobile shell) headers stay inline and the bar is unaffected", async () => {
    isTauriMock.mockReturnValue(true)
    setPlatform("Win32")
    render(
      <>
        <TitleBar onShowShortcuts={onShowShortcuts} />
        <TitleBarProjectionScope enabled>
          <ProjectedHeader zone="center" />
        </TitleBarProjectionScope>
      </>
    )
    await screen.findByTestId("title-bar")
    expect(screen.getByTestId("inline-center")).toBeInTheDocument()
    expect(screen.getByTestId("title-bar-search-pill")).toBeInTheDocument()
  })
})
