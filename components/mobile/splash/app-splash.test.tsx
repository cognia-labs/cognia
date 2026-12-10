import { act, render, screen } from "@testing-library/react"

import { __resetBootProgressForTesting } from "@/lib/boot/boot-progress"
import {
  __resetMobileBootForTesting,
  beginMobileBootStage,
  endMobileBootStage,
  getMobileBootSnapshot,
  markMobileBootIntroPlayed,
  markMobileBootSettled,
} from "@/lib/boot/mobile-boot-stages"

import {
  __resetMobileChatReadyForTesting,
  markMobileChatShellReady,
} from "@/lib/runtime/mobile-chat-ready"
import { AppSplash, FADE_MS, MAX_HOLD_MS } from "./app-splash"
import { __resetBootFillForTesting } from "@/lib/boot/boot-fill"
import { MOBILE_SPLASH_BACKDROP } from "./mobile-boot-screen"

// `usePlatform` drives the mobile gate; flip it per test. (Jest allows factory
// references to variables prefixed with `mock`.)
let mockPlatform: "mobile" | "web" | "tauri" = "mobile"
let mockPathname = "/workflows"
jest.mock("@/hooks/use-platform", () => ({
  usePlatform: () => mockPlatform,
}))
jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
}))

jest.mock("@/lib/capacitor/status-bar", () => ({
  syncWithTheme: jest.fn(async () => ({ kind: "ok" })),
}))
jest.mock("@/lib/capacitor/navigation-bar", () => ({
  syncWithTheme: jest.fn(async () => ({ kind: "ok" })),
}))
jest.mock("@/hooks/use-network-status", () => ({
  useNetworkStatus: () => ({ loading: false, status: { connected: true, connectionType: "wifi" } }),
}))

import { syncWithTheme as syncNavBar } from "@/lib/capacitor/navigation-bar"
import { syncWithTheme as syncStatusBar } from "@/lib/capacitor/status-bar"

const syncStatusBarMock = syncStatusBar as jest.Mock
const syncNavBarMock = syncNavBar as jest.Mock

describe("AppSplash", () => {
  beforeEach(() => {
    mockPlatform = "mobile"
    mockPathname = "/workflows"
    __resetBootProgressForTesting()
    __resetMobileBootForTesting()
    __resetMobileChatReadyForTesting()
    __resetBootFillForTesting()
    syncStatusBarMock.mockClear()
    syncNavBarMock.mockClear()
    jest.useFakeTimers()
  })

  afterEach(() => {
    act(() => {
      jest.runOnlyPendingTimers()
    })
    jest.useRealTimers()
  })

  it("renders the branded boot screen as a status overlay on the mobile shell", () => {
    render(<AppSplash />)

    const splash = screen.getByTestId("app-splash")
    expect(splash).toHaveAttribute("data-state", "running")
    expect(splash).toHaveAttribute("data-layout", "boot")
    expect(screen.getByRole("status", { name: "Starting cognia" })).toBe(splash)
    expect(splash.querySelector(".mboot__logo")).not.toBeNull()
    expect(screen.getByRole("list", { name: "Startup steps" })).toBeInTheDocument()
    // It announces itself to the boot store so the theme sync stands aside.
    expect(getMobileBootSnapshot().overlayVisible).toBe(true)
  })

  it("renders nothing off the mobile shell (web / Tauri / SSR)", () => {
    mockPlatform = "web"
    const { container } = render(<AppSplash />)
    expect(container).toBeEmptyDOMElement()
    expect(getMobileBootSnapshot().overlayVisible).toBe(false)
  })

  it("leaves immediately when boot settles, without a minimum brand hold", () => {
    markMobileBootIntroPlayed()
    render(<AppSplash />)

    act(() => {
      markMobileBootSettled()
    })
    const leaving = screen.getByTestId("app-splash")
    expect(leaving).toHaveAttribute("data-state", "leaving")
    expect(leaving).toHaveClass("mboot--leaving")
    // The flag drops the moment the fade starts, not when it ends.
    expect(getMobileBootSnapshot().overlayVisible).toBe(false)

    act(() => {
      jest.advanceTimersByTime(FADE_MS)
    })
    expect(screen.queryByTestId("app-splash")).not.toBeInTheDocument()
  })

  it("waits for local setup, then releases the interface while the host connects", () => {
    render(<AppSplash />)
    act(() => {
      jest.advanceTimersByTime(100)
    })
    expect(screen.getByTestId("app-splash")).toHaveAttribute("data-state", "running")

    act(() => {
      beginMobileBootStage("companion")
      endMobileBootStage("companion", { detail: "paired" })
      beginMobileBootStage("host")
    })
    expect(screen.getByTestId("app-splash")).toHaveAttribute("data-state", "leaving")
    expect(getMobileBootSnapshot().settled).toBe(false)
  })

  it("does not cover the app again when host setup restarts during the fade", () => {
    render(<AppSplash />)
    act(() => {
      beginMobileBootStage("companion")
      endMobileBootStage("companion", { detail: "paired" })
    })
    expect(screen.getByTestId("app-splash")).toHaveAttribute("data-state", "leaving")
    act(() => {
      beginMobileBootStage("companion")
    })
    expect(screen.getByTestId("app-splash")).toHaveAttribute("data-state", "leaving")
    act(() => jest.advanceTimersByTime(FADE_MS))
    expect(screen.queryByTestId("app-splash")).not.toBeInTheDocument()
  })

  it("never waits past the ceiling, even when no stage ever reports back", () => {
    render(<AppSplash />)
    act(() => {
      jest.advanceTimersByTime(MAX_HOLD_MS - 1)
    })
    expect(screen.getByTestId("app-splash")).toHaveAttribute("data-state", "running")
    act(() => {
      jest.advanceTimersByTime(1)
    })
    expect(screen.getByTestId("app-splash")).toHaveAttribute("data-state", "leaving")
    act(() => {
      jest.advanceTimersByTime(FADE_MS)
    })
    expect(screen.queryByTestId("app-splash")).not.toBeInTheDocument()
  })

  it("paints the status and navigation bars to its canvas once the native bridge is registered", () => {
    render(<AppSplash />)
    // Before the bridge: the plugin proxies don't exist yet, so nothing is pushed.
    expect(syncStatusBarMock).not.toHaveBeenCalled()

    act(() => {
      beginMobileBootStage("bridge")
      endMobileBootStage("bridge", { detail: "registered" })
    })
    expect(syncStatusBarMock).toHaveBeenCalledWith("dark", MOBILE_SPLASH_BACKDROP)
    expect(syncNavBarMock).toHaveBeenCalledWith("dark", MOBILE_SPLASH_BACKDROP)
    expect(syncStatusBarMock).toHaveBeenCalledTimes(1)

    // A bridge that never registers leaves the chrome alone.
    syncStatusBarMock.mockClear()
    act(() => {
      markMobileBootSettled()
    })
    expect(syncStatusBarMock).not.toHaveBeenCalled()
  })

  it("does not touch the chrome when the bridge reports unavailable", () => {
    render(<AppSplash />)
    act(() => {
      beginMobileBootStage("bridge")
      endMobileBootStage("bridge", { status: "failed", detail: "unavailable" })
    })
    expect(syncStatusBarMock).not.toHaveBeenCalled()
  })

  it("holds splash synchronously on / even when boot is already settled, until AppShellMobile mounts", () => {
    mockPathname = "/"
    markMobileBootSettled()
    render(<AppSplash />)

    // Boot settled before first render, yet splash stays up (no render-vs-effect race).
    expect(screen.getByTestId("app-splash")).toHaveAttribute("data-state", "settled")
    expect(getMobileBootSnapshot().overlayVisible).toBe(true)

    act(() => {
      markMobileChatShellReady()
    })
    expect(screen.getByTestId("app-splash")).toHaveAttribute("data-state", "leaving")
    expect(getMobileBootSnapshot().overlayVisible).toBe(false)
    act(() => {
      jest.advanceTimersByTime(FADE_MS)
    })
    expect(screen.queryByTestId("app-splash")).not.toBeInTheDocument()
  })

  it("releases immediately if / redirects to another landing tab before AppShellMobile mounts", () => {
    mockPathname = "/"
    markMobileBootSettled()
    const { rerender } = render(<AppSplash />)
    expect(screen.getByTestId("app-splash")).toHaveAttribute("data-state", "settled")

    mockPathname = "/workflows"
    rerender(<AppSplash />)
    expect(screen.getByTestId("app-splash")).toHaveAttribute("data-state", "leaving")
  })

  it("still honors MAX_HOLD_MS on /index.html if AppShellMobile never signals ready", () => {
    mockPathname = "/index.html"
    render(<AppSplash />)
    act(() => {
      markMobileBootSettled()
    })
    expect(screen.getByTestId("app-splash")).toHaveAttribute("data-state", "settled")
    expect(getMobileBootSnapshot().overlayVisible).toBe(true)

    act(() => {
      jest.advanceTimersByTime(MAX_HOLD_MS)
    })
    expect(screen.getByTestId("app-splash")).toHaveAttribute("data-state", "leaving")
  })
})
