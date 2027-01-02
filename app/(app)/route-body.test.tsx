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
