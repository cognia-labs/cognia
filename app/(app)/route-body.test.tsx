import { render, screen } from "@testing-library/react"
import type { ComponentType } from "react"

// Hold every shell chunk "still downloading": render only what the loader shows
// in the meantime.
jest.mock("@/components/shared/loaded-component", () => ({
  loadedComponent: (load: unknown, Loading?: ComponentType) => {
    const shell = /AppShellMobile/.test(String(load)) ? "compact" : "desktop"
    return function PendingShell() {
      return <div data-testid={`pending-${shell}`}>{Loading && <Loading />}</div>
    }
  },
}))

jest.mock("./route-body-loading", () => ({
  RouteBodyLoading: () => <div data-testid="route-body-loading" />,
}))

const mockCompact = jest.fn(() => false)
jest.mock("@/hooks/ui/use-compact-layout", () => ({
  useCompactLayout: () => mockCompact(),
}))

const mockPlatform = jest.fn(() => "web")
jest.mock("@/hooks/use-platform", () => ({ usePlatform: () => mockPlatform() }))

const mockShellsFetched: string[] = []
jest.mock("@/components/app-shell-mobile", () => {
  mockShellsFetched.push("compact")
  return { AppShellMobile: () => null }
})
jest.mock("@/components/desktop/desktop-chat-workspace", () => {
  mockShellsFetched.push("desktop")
  return { DesktopChatWorkspace: () => null }
})
const mockMobileLayout = jest.fn(() => false)
jest.mock("@/hooks/ui/use-mobile", () => ({ isMobileLayout: () => mockMobileLayout() }))
jest.mock("@/lib/platform/detect", () => ({ detectPlatform: () => mockPlatform() }))

import { publishUnlockStage } from "@/lib/accounts/unlock-progress"
import RouteBody from "./route-body"
import MobileRouteBody from "./route-body.mobile"

beforeEach(() => mockPlatform.mockReturnValue("web"))

describe("RouteBody", () => {
  it.each([
    ["desktop", false],
    ["compact", true],
  ])("shows the workspace loading step while the %s shell downloads", (shell, compact) => {
    mockCompact.mockReturnValue(compact)
    render(<RouteBody />)
    expect(screen.getByTestId(`pending-${shell}`)).toContainElement(
      screen.getByTestId("route-body-loading")
    )
  })

  // The desktop app keeps its title bar and rail at any width. The compact shell
  // inside them made two of each: navigation, sidebar state, search palette.
  it("keeps the desktop shell in a desktop window however narrow it is", () => {
    mockPlatform.mockReturnValue("tauri")
    mockCompact.mockReturnValue(true)
    render(<RouteBody />)
    expect(screen.getByTestId("pending-desktop")).toBeInTheDocument()
    expect(screen.queryByTestId("pending-compact")).toBeNull()
  })

  it("shows it for the Capacitor shell too", () => {
    render(<MobileRouteBody />)
    expect(screen.getByTestId("route-body-loading")).toBeInTheDocument()
  })
})

// The body mounts only once the account is open; its code is fetched meanwhile.
describe("fetching the shell ahead", () => {
  const fetched = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
    return [...mockShellsFetched]
  }
  // The two bodies imported above wait for the same signal.
  beforeAll(async () => {
    publishUnlockStage("account-a", "verifying")
    await fetched()
  })
  async function load(path: "./route-body" | "./route-body.mobile") {
    jest.resetModules()
    mockShellsFetched.length = 0
    await import(path)
    // Sooner would hold up the password check it is meant to run beside.
    expect(await fetched()).toEqual([])
    publishUnlockStage("account-a", "verifying")
    publishUnlockStage("account-a", "opening-database")
    return fetched()
  }

  it.each([
    ["a wide browser window", "web", false, "desktop"],
    ["a narrow browser window", "web", true, "compact"],
    ["a narrow desktop window", "tauri", true, "desktop"],
  ])("fetches only the shell %s draws", async (_name, platform, narrow, shell) => {
    mockPlatform.mockReturnValue(platform)
    mockMobileLayout.mockReturnValue(narrow)
    expect(await load("./route-body")).toEqual([shell])
  })

  it("fetches the phone's own shell", async () => {
    expect(await load("./route-body.mobile")).toEqual(["compact"])
  })
})
