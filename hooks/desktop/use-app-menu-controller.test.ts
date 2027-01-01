import { act, renderHook, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}))
jest.mock("@cognia/logging", () => ({
  ...jest.requireActual("@cognia/logging"),
  loggers: {
    ...jest.requireActual("@cognia/logging").loggers,
    ui: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  },
}))

const setTheme = jest.fn()
jest.mock("next-themes", () => ({ useTheme: () => ({ theme: "dark", setTheme }) }))

const routerPush = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: routerPush }) }))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))

// Built inside the factory: `jest.mock` is hoisted above every `const`.
jest.mock("@/lib/desktop/menu-actions", () => ({
  automationKillSwitchAction: jest.fn().mockResolvedValue(undefined),
  clearCacheAction: jest.fn().mockResolvedValue(undefined),
  documentationAction: jest.fn().mockResolvedValue(undefined),
  goAction: jest.fn(),
  manageConnectorsAction: jest.fn(),
  manageMcpServerAction: jest.fn(),
  newAgentAction: jest.fn(),
  newAgentTeamAction: jest.fn(),
  newChatAction: jest.fn(),
  joinInviteAction: jest.fn(),
  newWorkflowAction: jest.fn(),
  pluginDevtoolsAction: jest.fn(),
  quitAction: jest.fn().mockResolvedValue(undefined),
  restartSidecarAction: jest.fn().mockResolvedValue(undefined),
  setLanguageAction: jest.fn().mockResolvedValue(undefined),
  setThemeAction: jest.fn().mockResolvedValue(undefined),
  toggleGuildRailAction: jest.fn(),
  toggleFocusModeAction: jest.fn(),
  toggleReduceMotionAction: jest.fn().mockResolvedValue(undefined),
  toggleStatusBarAction: jest.fn(),
}))
const actions = jest.requireMock("@/lib/desktop/menu-actions") as Record<string, jest.Mock>

const requestCommandPalette = jest.fn()
jest.mock("@/lib/shell/command-palette-request", () => ({
  requestCommandPalette: () => requestCommandPalette(),
}))

const stepZoom = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/desktop/zoom-control", () => ({ stepZoom: (step: string) => stepZoom(step) }))

const focusSessionInItsWorkspace = jest.fn()
jest.mock("@/lib/chat/focus-session", () => ({
  CHAT_ROUTE: "/",
  focusSessionInItsWorkspace: (id: string) => focusSessionInItsWorkspace(id),
}))

const listRecentSessions = jest.fn()
jest.mock("@/lib/chat/recent-sessions", () => ({
  listRecentSessions: (limit: number) => listRecentSessions(limit),
}))
// The query itself, run once per mount: what is asserted is what it asks for and
// how its rows are shown, not Dexie's change tracking.
jest.mock("dexie-react-hooks", () => {
  const { useEffect, useState } = jest.requireActual<typeof import("react")>("react")
  return {
    useLiveQuery: (query: () => Promise<unknown>) => {
      const [rows, setRows] = useState<unknown>(undefined)
      useEffect(() => {
        void query().then(setRows)
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])
      return rows
    },
  }
})
jest.mock("@/lib/workspace/open-folder", () => ({ openFolderAsWorkspace: jest.fn() }))
jest.mock("@/lib/terminal/spawn-default", () => ({ spawnDefaultTerminal: jest.fn() }))

function selectorStore<S>(state: () => S) {
  return Object.assign((selector: (s: S) => unknown) => selector(state()), { getState: state })
}

const ui = {
  toggleSidebar: jest.fn(),
  setSelectedGuild: jest.fn(),
  openFind: jest.fn(),
  sidebarCollapsed: false,
  guildRailCollapsed: true,
  statusBarCollapsed: false,
  focusMode: null as object | null,
}
jest.mock("@/stores/ui/ui-store", () => ({ useUIStore: selectorStore(() => ui) }))

const saveSettings = jest.fn().mockResolvedValue(undefined)
jest.mock("@/stores/settings", () => ({
  useSettingsStore: selectorStore(() => ({
    settings: { webviewZoom: 1, language: "zh-CN", reduceMotion: true },
    save: saveSettings,
  })),
}))

const terminal = {
  panelOpen: false,
  setPanelOpen: jest.fn(),
  togglePanel: jest.fn(),
  activeSessionIdByProject: {} as Record<string, string>,
  focusedPaneByAnchor: {} as Record<string, string>,
  splitPanes: {} as Record<string, string[]>,
  sessions: {} as Record<string, { kind: string; projectId?: string | null }>,
}
jest.mock("@/stores/terminal/terminal-store", () => ({
  useTerminalStore: selectorStore(() => terminal),
}))
const workspaces = {
  activeProjectId: null as string | null,
  projects: [] as Array<{ id: string; name: string }>,
}
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: selectorStore(() => workspaces),
}))

import type { TitleBarWindow } from "@/hooks/desktop/use-title-bar-window"
import { useAppMenuController, useRecentSessions } from "./use-app-menu-controller"

function makeWindow(overrides: Partial<TitleBarWindow> = {}): TitleBarWindow {
  return {
    platform: "win32",
    maximized: false,
    alwaysOnTop: false,
    minimize: jest.fn().mockResolvedValue(undefined),
    toggleMaximize: jest.fn().mockResolvedValue(undefined),
    close: jest.fn().mockResolvedValue(undefined),
    toggleFullscreen: jest.fn().mockResolvedValue(undefined),
    toggleAlwaysOnTop: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

function setup(win = makeWindow()) {
  const onShowShortcuts = jest.fn()
  const hook = renderHook(() =>
    useAppMenuController({ window: win, recentSessions: [], onShowShortcuts })
  )
  return { ...hook, win, onShowShortcuts }
}

beforeEach(() => {
  jest.clearAllMocks()
  terminal.panelOpen = false
  terminal.activeSessionIdByProject = {}
  terminal.sessions = {}
  workspaces.activeProjectId = null
  workspaces.projects = []
  focusSessionInItsWorkspace.mockResolvedValue(true)
})

test("File commands delegate to the shared menu actions", () => {
  const { result } = setup()
  act(() => {
    result.current.run("new-chat")
    result.current.run("join-invite")
    result.current.run("new-workflow")
    result.current.run("new-agent")
  })
  expect(actions.newChatAction).toHaveBeenCalled()
  expect(actions.joinInviteAction).toHaveBeenCalled()
  expect(actions.newWorkflowAction).toHaveBeenCalled()
  expect(actions.newAgentAction).toHaveBeenCalled()
})

// Closing follows the person's close preference, which may be the tray.
test("Quit ends the app and Window → Close closes the window", () => {
  const { result, win } = setup()
  act(() => result.current.run("quit"))
  expect(actions.quitAction).toHaveBeenCalledTimes(1)
  expect(win.close).not.toHaveBeenCalled()
  act(() => result.current.run("close-window"))
  expect(win.close).toHaveBeenCalledTimes(1)
  expect(actions.quitAction).toHaveBeenCalledTimes(1)
})

test("Help → Documentation runs the action the native menu runs", () => {
  const { result } = setup()
  act(() => result.current.run("documentation"))
  expect(actions.documentationAction).toHaveBeenCalledTimes(1)
})

test("Help → Keyboard Shortcuts asks the bar to show the reference", () => {
  const { result, onShowShortcuts } = setup()
  act(() => result.current.run("keyboard-shortcuts"))
  expect(onShowShortcuts).toHaveBeenCalled()
})

test("View → Command Palette asks the palette directly", () => {
  const { result } = setup()
  act(() => result.current.run("command-palette"))
  expect(requestCommandPalette).toHaveBeenCalled()
})

test("the zoom items step the one zoom the shortcuts step", () => {
  const { result } = setup()
  act(() => {
    result.current.run("zoom-in")
    result.current.run("zoom-out")
    result.current.run("zoom-reset")
  })
  expect(stepZoom.mock.calls).toEqual([["in"], ["out"], ["reset"]])
})

test("reports checkbox state from the stores", () => {
  terminal.panelOpen = true
  const { result } = setup(makeWindow({ alwaysOnTop: true }))
  expect(result.current.state("toggle-sidebar")).toEqual({ checked: true })
  expect(result.current.state("toggle-guild-rail").checked).toBe(false)
  expect(result.current.state("toggle-reduce-motion")).toEqual({ checked: true })
  expect(result.current.state("toggle-terminal")).toEqual({ checked: true })
  expect(result.current.state("toggle-always-on-top")).toEqual({ checked: true })
  expect(result.current.state("about")).toEqual({})
})

test("shows focus mode on, and the rail it hides off", () => {
  ui.guildRailCollapsed = false
  ui.focusMode = {}
  const { result } = setup()
  expect(result.current.state("toggle-focus-mode")).toEqual({ checked: true })
  expect(result.current.state("toggle-guild-rail")).toEqual({ checked: false })
  act(() => result.current.run("toggle-focus-mode"))
  expect(actions.toggleFocusModeAction).toHaveBeenCalledWith(
    expect.objectContaining({ push: expect.any(Function) })
  )
  ui.guildRailCollapsed = true
  ui.focusMode = null
})

test("Maximize reads Restore while the window is maximized", () => {
  expect(setup().result.current.state("toggle-maximize")).toEqual({})
  expect(setup(makeWindow({ maximized: true })).result.current.state("toggle-maximize")).toEqual({
    labelKey: "window.restore",
  })
})

test("AI Shell is disabled without a non-serial terminal to act on", () => {
  expect(setup().result.current.state("toggle-ai-shell")).toEqual({ disabled: true })
  terminal.panelOpen = true
  terminal.activeSessionIdByProject = { "": "t1" }
  terminal.sessions = { t1: { kind: "pty", projectId: null } }
  expect(setup().result.current.state("toggle-ai-shell")).toEqual({ disabled: false })
})

test("theme and language choices read and write the preferences", () => {
  const { result } = setup()
  expect(result.current.choice("theme").value).toBe("dark")
  expect(result.current.choice("language").value).toBe("zh-CN")
  act(() => result.current.choice("theme").select("light"))
  expect(actions.setThemeAction).toHaveBeenCalledWith(setTheme, saveSettings, "light")
  act(() => result.current.choice("language").select("en"))
  expect(actions.setLanguageAction).toHaveBeenCalledWith(saveSettings, "en")
})

test("a recent conversation opens in its own workspace and team", async () => {
  const { result } = setup()
  act(() => result.current.openRecentSession("s-1"))
  expect(focusSessionInItsWorkspace).toHaveBeenCalledWith("s-1")
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/"))
  // Whose list it is in is the conversation's to say, not the menu's.
  expect(ui.setSelectedGuild).not.toHaveBeenCalled()
})

test("a recent conversation whose workspace can not be opened goes nowhere", async () => {
  focusSessionInItsWorkspace.mockResolvedValue(false)
  const { result } = setup()
  await act(async () => result.current.openRecentSession("s-1"))
  expect(routerPush).not.toHaveBeenCalled()
})

test("useRecentSessions names the workspace of a conversation from another one", async () => {
  workspaces.activeProjectId = "here"
  workspaces.projects = [
    { id: "here", name: "Here" },
    { id: "there", name: "There" },
  ]
  listRecentSessions.mockResolvedValue([
    { id: "a", title: "In this one", projectId: "here" },
    { id: "b", title: "In that one", projectId: "there" },
    { id: "c", title: "In none" },
    { id: "d", title: "In one that is gone", projectId: "deleted" },
  ])
  const { result } = renderHook(() => useRecentSessions(3))
  await waitFor(() => expect(result.current).toHaveLength(4))
  expect(listRecentSessions).toHaveBeenCalledWith(3)
  expect(result.current).toEqual([
    { id: "a", title: "In this one" },
    { id: "b", title: "In that one", workspace: "There" },
    { id: "c", title: "In none" },
    { id: "d", title: "In one that is gone" },
  ])
})

test("useRecentSessions keeps an empty list when loading fails", async () => {
  listRecentSessions.mockRejectedValue(new Error("db closed"))
  const { result } = renderHook(() => useRecentSessions())
  await act(async () => {})
  expect(result.current).toEqual([])
})
