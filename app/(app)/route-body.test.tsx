import { render, screen } from "@testing-library/react"
import type { ReactElement } from "react"

type DynamicOptions = { ssr?: boolean; loading?: () => ReactElement }

// Hold every shell chunk "still downloading": render only what `next/dynamic`
// shows in the meantime, which is the `loading` option or nothing at all. The
// options live on the mock module: the route modules call `dynamic()` while
// they are imported, before this file's own bindings exist.
jest.mock("next/dynamic", () => {
  const calls: DynamicOptions[] = []
  return {
    __esModule: true,
    calls,
    default: (loader: unknown, options: DynamicOptions) => {
      calls.push(options)
      const shell = /AppShellMobile/.test(String(loader)) ? "compact" : "desktop"
      return function PendingShell() {
        return <div data-testid={`pending-${shell}`}>{options.loading?.()}</div>
      }
    },
  }
})

function dynamicCalls(): DynamicOptions[] {
  return jest.requireMock<{ calls: DynamicOptions[] }>("next/dynamic").calls
}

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
  it("declares every platform shell client-only with a loading step", () => {
    // Two shells in the shared build, one in the Capacitor variant.
    expect(dynamicCalls()).toHaveLength(3)
    for (const options of dynamicCalls()) {
      expect(options.ssr).toBe(false)
      expect(options.loading).toEqual(expect.any(Function))
    }
  })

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
