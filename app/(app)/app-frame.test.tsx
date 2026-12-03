jest.mock("@/components/runtime/app-runtime", () => ({
  AppRuntime: function AppRuntime() {
    return null
  },
}))
jest.mock("@/components/shell/platform-shell", () => ({
  PlatformShell: function PlatformShell() {
    return null
  },
}))
jest.mock("@/components/runtime/surface-availability-boundary", () => ({
  SurfaceAvailabilityBoundary: function SurfaceAvailabilityBoundary() {
    return null
  },
}))

import { AppRuntime } from "@/components/runtime/app-runtime"
import { SurfaceAvailabilityBoundary } from "@/components/runtime/surface-availability-boundary"
import { PlatformShell } from "@/components/shell/platform-shell"
import { AppFrame } from "./app-frame"

describe("AppFrame", () => {
  it("serializes one runtime boundary while retaining the route as a server slot", () => {
    const page = <main>content</main>
    const tree = AppFrame({ children: page })
    expect(tree.type).toBe(AppRuntime)
    expect(tree.props.children).toBe(page)
  })

  // The platform shell is the shell layer's, which the foundation runtime may
  // not import (ADR-0250 §14): the frame wraps the route in it and hands that
  // to the runtime, whose lightweight branch keeps the bare route.
  it("hands the runtime the route inside the platform shell and the availability boundary", () => {
    const page = <main>content</main>
    const shell = AppFrame({ children: page }).props.shell
    expect(shell.type).toBe(PlatformShell)
    expect(shell.props.children.type).toBe(SurfaceAvailabilityBoundary)
    expect(shell.props.children.props.children).toBe(page)
  })
})
