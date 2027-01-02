/**
 * @jest-environment jsdom
 */
import { render, waitFor } from "@testing-library/react"

// ── Mocks ───────────────────────────────────────────────────────────────
// This provider is the desktop boot sequence: it fans out to tray, shortcuts,
// notifications, crash context, and CLI/deep-link handling. Everything is
// stubbed so the suite can exercise the launch-argument branch on its own.

const isTauriMock = jest.fn(() => true)
const isMainAppWindowMock = jest.fn(() => true)
const backgroundSmokeMock = jest.fn(() => false)
const trayHydrateMock = jest.fn(async () => undefined)
const getLaunchCliMock = jest.fn(async () => ({
  workspacePath: undefined as string | undefined,
  newChat: false,
}))
const getLaunchDeepLinkMock = jest.fn(async () => [] as string[])
const startNewSessionMock = jest.fn(async (..._args: unknown[]) => ({ id: "s-new" }))
const setSelectedGuildMock = jest.fn()
const saveSettingsMock = jest.fn(async () => undefined)
const chatClearMock = jest.fn()
const setActiveSessionMock = jest.fn()
const requestOpenSettingsMock = jest.fn()
const openPathAsWorkspaceMock = jest.fn()
const ensureNotificationPermissionMock = jest.fn(async () => "granted")
let notificationActionHandler: ((href: string) => void) | null = null
const notificationActionUnsubMock = jest.fn()
const onNotificationActionMock = jest.fn(async (handler: (href: string) => void) => {
  notificationActionHandler = handler
  return notificationActionUnsubMock
})

jest.mock("@/lib/tauri", () => ({ isTauri: () => isTauriMock() }))
jest.mock("@/lib/platform/window-role", () => ({
  isMainAppWindow: () => isMainAppWindowMock(),
  isBackgroundSmoke: () => backgroundSmokeMock(),
}))
jest.mock("@/lib/tauri/cli", () => ({ getLaunchCli: () => getLaunchCliMock() }))
jest.mock("@/lib/tauri/deep-link", () => ({ getLaunchDeepLink: () => getLaunchDeepLinkMock() }))
const publishLogtoDeepLinkCallbackMock = jest.fn()
jest.mock("@/lib/logto/deep-link-callback", () => ({
  publishLogtoDeepLinkCallback: (route: unknown) => publishLogtoDeepLinkCallbackMock(route),
}))
jest.mock("@/lib/workspace/open-folder", () => ({
  openPathAsWorkspaceWhenLoaded: (path: string) => openPathAsWorkspaceMock(path),
}))
jest.mock("@/lib/chat/start-session", () => ({
  startNewSession: (...args: unknown[]) => startNewSessionMock(...args),
}))

jest.mock("@/hooks/chat/use-session-notifications", () => ({
  useSessionNotifications: jest.fn(),
}))
jest.mock("@/hooks/system", () => ({ useTauriEvents: jest.fn() }))
jest.mock("@/lib/tauri/notification", () => ({
  ensureNotificationPermission: () => ensureNotificationPermissionMock(),
  onNotificationAction: (handler: (href: string) => void) => onNotificationActionMock(handler),
}))
jest.mock("@/lib/tauri/close-behavior", () => ({
  getCloseBehavior: jest.fn(async () => "quit"),
  pushCloseBehaviorToRust: jest.fn(async () => undefined),
}))
jest.mock("@/lib/tauri/shell-window", () => ({
  setWindowBackgroundColor: jest.fn(async () => undefined),
}))
const getShellColorsMock = jest.fn((..._args: unknown[]) => ({ backgroundHex: "#000000" }))
jest.mock("@/lib/appearance/shell-sync", () => ({
  getShellColors: (...args: unknown[]) => getShellColorsMock(...args),
}))
jest.mock("@/lib/tray/store", () => ({
  useTrayStore: { getState: () => ({ hydrate: trayHydrateMock }) },
}))
jest.mock("@/lib/tray/sync", () => ({ useSyncTrayToRust: jest.fn() }))
jest.mock("@/lib/shortcuts/sync", () => ({ useSyncShortcutsToRust: jest.fn() }))
jest.mock("@/lib/tray/icon-builder", () => ({
  rasterizeAndRegisterTrayIcons: jest.fn(async () => undefined),
}))
jest.mock("@/lib/native/crash-context", () => ({
  pushCrashContext: jest.fn(async () => undefined),
}))
jest.mock("@/lib/notifications/install", () => ({ installNotificationBridges: jest.fn() }))
jest.mock("next-themes", () => ({
  useTheme: () => ({ theme: "system", resolvedTheme: "dark" }),
}))
const routerPushMock = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: routerPushMock }) }))
const handlePromotedTaskWakeMock = jest.fn(async (..._args: unknown[]) => ({ ran: true }))
jest.mock("@/lib/scheduler/promoted-wake", () => ({
  handlePromotedTaskWake: (...args: unknown[]) => handlePromotedTaskWakeMock(...args),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), message: jest.fn() } }))

jest.mock("@/stores/chat", () => ({
  useChatStore: Object.assign(<T,>(selector: (s: unknown) => T): T => selector({}), {
    getState: () => ({ clear: chatClearMock, setActiveSession: setActiveSessionMock }),
  }),
}))
const mockSettingsSlice: Record<string, unknown> = {}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: Object.assign(
    <T,>(selector: (s: typeof mockSettingsSlice) => T): T => selector(mockSettingsSlice),
    {
      getState: () => ({ save: saveSettingsMock }),
    }
  ),
}))
jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: <T,>(selector: (s: typeof mockSettingsSlice) => T): T =>
    selector(mockSettingsSlice),
}))
jest.mock("@/stores/ui", () => ({
  useUIStore: Object.assign(<T,>(selector: (s: unknown) => T): T => selector({}), {
    getState: () => ({
      setSelectedGuild: setSelectedGuildMock,
      requestOpenSettings: requestOpenSettingsMock,
    }),
  }),
}))

import { TauriProvider } from "./tauri-provider"

beforeEach(() => {
  jest.clearAllMocks()
  notificationActionHandler = null
  isTauriMock.mockReturnValue(true)
  isMainAppWindowMock.mockReturnValue(true)
  backgroundSmokeMock.mockReturnValue(false)
  getLaunchCliMock.mockResolvedValue({ workspacePath: undefined, newChat: false })
  getLaunchDeepLinkMock.mockResolvedValue([])
  startNewSessionMock.mockResolvedValue({ id: "s-new" })
})

describe("<TauriProvider /> native window background", () => {
  it.each([false, true])(
    "keeps tray and global shortcut work out of background smoke=%s",
    (background) => {
      backgroundSmokeMock.mockReturnValue(background)
      const { useSyncTrayToRust } = jest.requireMock("@/lib/tray/sync")
      const { useSyncShortcutsToRust } = jest.requireMock("@/lib/shortcuts/sync")
      const { rasterizeAndRegisterTrayIcons } = jest.requireMock("@/lib/tray/icon-builder")
      const { getByText } = render(<TauriProvider>Desktop content</TauriProvider>)
      expect(getByText("Desktop content")).toBeInTheDocument()
      for (const call of [
        useSyncTrayToRust,
        useSyncShortcutsToRust,
        trayHydrateMock,
        rasterizeAndRegisterTrayIcons,
      ]) {
        if (background) expect(call).not.toHaveBeenCalled()
        else expect(call).toHaveBeenCalled()
      }
    }
  )
  it("pushes the shell background with the theme that produced it", async () => {
    const { setWindowBackgroundColor } = jest.requireMock("@/lib/tauri/shell-window") as {
      setWindowBackgroundColor: jest.Mock
    }
    render(
      <TauriProvider>
        <div />
      </TauriProvider>
    )

    await waitFor(() =>
      expect(setWindowBackgroundColor).toHaveBeenCalledWith("#000000", {
        scheme: "dark",
        followsSystem: true,
      })
    )
  })
})

describe("<TauriProvider /> launch CLI args", () => {
  it("does not prompt for OS notification permission during boot", async () => {
    render(
      <TauriProvider>
        <div />
      </TauriProvider>
    )

    await waitFor(() => expect(getLaunchCliMock).toHaveBeenCalled())
    expect(ensureNotificationPermissionMock).not.toHaveBeenCalled()
  })

  it("starts a conversation in the DM guild for --new-chat", async () => {
    getLaunchCliMock.mockResolvedValue({ workspacePath: undefined, newChat: true })

    render(
      <TauriProvider>
        <div />
      </TauriProvider>
    )

    await waitFor(() => expect(startNewSessionMock).toHaveBeenCalled())
    expect(setSelectedGuildMock).toHaveBeenCalledWith({ kind: "dm" })
    // The old behavior nuked every open pane and created nothing.
    expect(chatClearMock).not.toHaveBeenCalled()
  })

  it("leaves sessions alone when --new-chat is absent", async () => {
    render(
      <TauriProvider>
        <div />
      </TauriProvider>
    )

    await waitFor(() => expect(getLaunchCliMock).toHaveBeenCalled())
    expect(startNewSessionMock).not.toHaveBeenCalled()
  })

  it("skips the whole boot sequence outside Tauri", async () => {
    isTauriMock.mockReturnValue(false)

    render(
      <TauriProvider>
        <div />
      </TauriProvider>
    )

    await waitFor(() => expect(getLaunchCliMock).not.toHaveBeenCalled())
    expect(startNewSessionMock).not.toHaveBeenCalled()
  })

  it("skips the boot sequence in pet windows (least-privilege)", async () => {
    isMainAppWindowMock.mockReturnValue(false)
    getLaunchCliMock.mockResolvedValue({ workspacePath: undefined, newChat: true })

    render(
      <TauriProvider>
        <div />
      </TauriProvider>
    )

    await waitFor(() => expect(getLaunchCliMock).not.toHaveBeenCalled())
    expect(startNewSessionMock).not.toHaveBeenCalled()
  })

  it("routes a cold-start scheduler wake-up link through the shared promoted-task handler", async () => {
    getLaunchDeepLinkMock.mockResolvedValue([
      "cognia://scheduler/task/task-9?run=tok-1",
      "cognia://scheduler/",
      "https://example.com/not-cognia",
    ])
    render(
      <TauriProvider>
        <div />
      </TauriProvider>
    )
    await waitFor(() => expect(handlePromotedTaskWakeMock).toHaveBeenCalledTimes(1))
    const [input, deps] = handlePromotedTaskWakeMock.mock.calls[0] as unknown as [
      { taskId: string; runToken?: string },
      { navigate: (path: string) => void },
    ]
    expect(input).toEqual({ taskId: "task-9", runToken: "tok-1" })
    deps.navigate("/scheduler")
    expect(routerPushMock).toHaveBeenCalledWith("/scheduler")
  })

  it("publishes a cold-start Logto callback link to the sign-in seam", async () => {
    getLaunchDeepLinkMock.mockResolvedValue(["cognia://logto/callback?code=c-2&state=st-2"])
    render(
      <TauriProvider>
        <div />
      </TauriProvider>
    )
    await waitFor(() => expect(publishLogtoDeepLinkCallbackMock).toHaveBeenCalledTimes(1))
    expect(publishLogtoDeepLinkCallbackMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "logto_callback", code: "c-2", state: "st-2" })
    )
  })

  it("opens the conversation a cold-start session link names", async () => {
    // `cognia://session/<id>` is the link every Browser Companion submission
    // carries. The cold-start path knew only `chat`, so a click that launched
    // Cognia opened it on nothing.
    getLaunchDeepLinkMock.mockResolvedValue(["cognia://session/s-7"])
    render(
      <TauriProvider>
        <div />
      </TauriProvider>
    )
    await waitFor(() => expect(setActiveSessionMock).toHaveBeenCalledWith("s-7"))
    expect(setSelectedGuildMock).toHaveBeenCalledWith({ kind: "dm" })
  })

  it("keeps the older chat alias working at cold start", async () => {
    getLaunchDeepLinkMock.mockResolvedValue(["cognia://chat/c-1"])
    render(
      <TauriProvider>
        <div />
      </TauriProvider>
    )
    await waitFor(() => expect(setActiveSessionMock).toHaveBeenCalledWith("c-1"))
  })

  it("routes the rest of the vocabulary at cold start too", async () => {
    getLaunchDeepLinkMock.mockResolvedValue([
      "cognia://issues/issue-3",
      "cognia://settings?tab=advanced",
      "cognia://workspace?path=%2Fwork",
    ])
    render(
      <TauriProvider>
        <div />
      </TauriProvider>
    )
    await waitFor(() => expect(routerPushMock).toHaveBeenCalledWith("/issues?id=issue-3"))
    await waitFor(() => expect(requestOpenSettingsMock).toHaveBeenCalledWith("advanced"))
    await waitFor(() => expect(openPathAsWorkspaceMock).toHaveBeenCalledWith("/work"))
  })

  it("logs an unknown launch link and carries on with the next one", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    getLaunchDeepLinkMock.mockResolvedValue(["cognia://nope", "cognia://session/s-8"])
    render(
      <TauriProvider>
        <div />
      </TauriProvider>
    )
    await waitFor(() => expect(setActiveSessionMock).toHaveBeenCalledWith("s-8"))
    expect(warn).toHaveBeenCalledWith("unhandled launch deep link", "cognia://nope")
    warn.mockRestore()
  })

  it("renders its children", () => {
    const { getByTestId } = render(
      <TauriProvider>
        <div data-testid="child" />
      </TauriProvider>
    )
    expect(getByTestId("child")).toBeInTheDocument()
  })

  it("navigates to target href when a desktop OS notification is clicked and unsubscribes on unmount (F18)", async () => {
    const view = render(
      <TauriProvider>
        <div />
      </TauriProvider>
    )
    await waitFor(() => expect(onNotificationActionMock).toHaveBeenCalledTimes(1))
    notificationActionHandler?.("/issues?id=iss-42")
    expect(routerPushMock).toHaveBeenCalledWith("/issues?id=iss-42")
    view.unmount()
    expect(notificationActionUnsubMock).toHaveBeenCalledTimes(1)
  })

  it("passes accentColor and active plugin theme to getShellColors (A18)", async () => {
    const { registerPluginTheme, __resetThemeRegistryForTesting } =
      await import("@/lib/theme/theme-registry")
    registerPluginTheme({
      id: "demo.shell",
      name: "Shell",
      variables: { "--background": "#102030" },
      variant: "dark",
      source: "plugin",
    })
    mockSettingsSlice.activePluginThemeId = "demo.shell"
    mockSettingsSlice.accentColor = "#22c55e"
    getShellColorsMock.mockClear()

    render(
      <TauriProvider>
        <div />
      </TauriProvider>
    )
    await waitFor(() =>
      expect(getShellColorsMock).toHaveBeenCalledWith(
        expect.objectContaining({
          accentColor: "#22c55e",
          pluginTheme: expect.objectContaining({ id: "demo.shell" }),
        }),
        "dark"
      )
    )
    delete mockSettingsSlice.activePluginThemeId
    delete mockSettingsSlice.accentColor
    __resetThemeRegistryForTesting()
  })
})
