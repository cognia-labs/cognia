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
    default: (_loader: unknown, options: DynamicOptions) => {
      calls.push(options)
      return function PendingShell() {
        return options.loading ? options.loading() : null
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

import RouteBody from "./route-body"
import MobileRouteBody from "./route-body.mobile"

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
  ])("shows the workspace loading step while the %s shell downloads", (_name, compact) => {
    mockCompact.mockReturnValue(compact)
    render(<RouteBody />)
    expect(screen.getByTestId("route-body-loading")).toBeInTheDocument()
  })

  it("shows it for the Capacitor shell too", () => {
    render(<MobileRouteBody />)
    expect(screen.getByTestId("route-body-loading")).toBeInTheDocument()
  })
})
