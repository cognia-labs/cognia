/**
 * @jest-environment jsdom
 */

import { render, waitFor } from "@testing-library/react"

let mockPlatform: "mobile" | "web" | "tauri" = "mobile"
jest.mock("@/hooks/use-platform", () => ({
  usePlatform: () => mockPlatform,
}))

let mockResolvedTheme: string | undefined = "dark"
jest.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: mockResolvedTheme }),
}))

const registerNativePluginsMock = jest.fn(async () => ({
  kind: "registered" as const,
  registered: ["StatusBar", "NavigationBar", "CogniaSystemChrome"],
  available: ["StatusBar", "NavigationBar", "CogniaSystemChrome"],
}))
jest.mock("@/lib/capacitor/register-plugins", () => ({
  registerNativePlugins: () => registerNativePluginsMock(),
}))

const syncStatusBarMock = jest.fn(async (_theme: string | undefined, _bg?: string) => ({
  kind: "ok" as const,
}))
jest.mock("@/lib/capacitor/status-bar", () => ({
  syncWithTheme: (theme: string | undefined, bg?: string) => syncStatusBarMock(theme, bg),
}))

const syncNavBarMock = jest.fn(async (_theme: string | undefined, _bg?: string) => ({
  kind: "ok" as const,
}))
jest.mock("@/lib/capacitor/navigation-bar", () => ({
  syncWithTheme: (theme: string | undefined, bg?: string) => syncNavBarMock(theme, bg),
}))

import {
  __resetMobileBootForTesting,
  setMobileBootOverlayVisible,
} from "@/lib/boot/mobile-boot-stages"
import { useSettingsStore } from "@/stores/settings"
import { MobileSystemChromeSync } from "./mobile-system-chrome-sync"

describe("<MobileSystemChromeSync />", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    __resetMobileBootForTesting()
    mockPlatform = "mobile"
    mockResolvedTheme = "dark"
    useSettingsStore.setState({
      colorTheme: "default",
      activeCustomThemeId: null,
      activePluginThemeId: null,
      accentColor: null,
      customThemes: [],
      settings: null,
    })
  })

  it("syncs status and navigation bars on mobile with the resolved shell background", async () => {
    render(<MobileSystemChromeSync />)
    await waitFor(() => expect(syncStatusBarMock).toHaveBeenCalledTimes(1))
    expect(registerNativePluginsMock).toHaveBeenCalledTimes(1)
    expect(syncStatusBarMock).toHaveBeenCalledWith("dark", expect.stringMatching(/^#[0-9a-f]{6}$/i))
    expect(syncNavBarMock).toHaveBeenCalledWith("dark", expect.stringMatching(/^#[0-9a-f]{6}$/i))
  })

  it("stands aside while the mobile splash overlay is visible", async () => {
    setMobileBootOverlayVisible(true)
    render(<MobileSystemChromeSync />)
    await new Promise((r) => setTimeout(r, 20))
    expect(syncStatusBarMock).not.toHaveBeenCalled()
    expect(syncNavBarMock).not.toHaveBeenCalled()
  })

  it("does nothing outside the mobile shell", async () => {
    mockPlatform = "web"
    render(<MobileSystemChromeSync />)
    await new Promise((r) => setTimeout(r, 20))
    expect(registerNativePluginsMock).not.toHaveBeenCalled()
    expect(syncStatusBarMock).not.toHaveBeenCalled()
  })
})
