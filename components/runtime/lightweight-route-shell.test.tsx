/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"

let mockPathname: string | null = "/"
jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
}))

import {
  isLightweightRoute,
  isPetWindowRoute,
  LightweightRouteShell,
} from "./lightweight-route-shell"

it.each(["/pet-card", "/pet-overlay"])("matches only the presentation window at %s", (route) => {
  expect(isPetWindowRoute(route)).toBe(true)
  expect(isPetWindowRoute(`${route}.html`)).toBe(true)
  expect(isPetWindowRoute(`${route}/`)).toBe(true)
  expect(isPetWindowRoute(`${route}-settings`)).toBe(false)
  expect(isPetWindowRoute("/island")).toBe(false)
})

describe("isLightweightRoute", () => {
  it("matches the secondary window routes", () => {
    expect(isLightweightRoute("/pet-overlay")).toBe(true)
    expect(isLightweightRoute("/island")).toBe(true)
    expect(isLightweightRoute("/selection-toolbar")).toBe(true)
    expect(isLightweightRoute("/selection-toolbar/region-picker.html")).toBe(true)
  })

  it.each(["/usage-dock", "/chat-copilot", "/prototype"])(
    "keeps %s lightweight in development and static exports",
    (route) => {
      expect(isLightweightRoute(route)).toBe(true)
      expect(isLightweightRoute(`${route}.html`)).toBe(true)
      expect(isLightweightRoute(`${route}/`)).toBe(true)
      expect(isLightweightRoute(`${route}-settings`)).toBe(false)
    }
  )

  // They are public documents now, a route group of their own
  // (`app/(public)`) that never mounts this runtime.
  it.each(["/status", "/status.html", "/logto/callback", "/plugin-auth/callback", "/share/view"])(
    "leaves the public document %s to its own route group",
    (pathname) => {
      expect(isLightweightRoute(pathname)).toBe(false)
    }
  )

  it.each(["/settings/account", "/invite"])(
    "keeps %s behind the ordinary runtime gates",
    (pathname) => {
      expect(isLightweightRoute(pathname)).toBe(false)
    }
  )

  it("keeps the tray panel out of the authenticated application runtime", () => {
    expect(isLightweightRoute("/tray-panel")).toBe(true)
  })

  it("keeps the recorder strip out of the account gate, so it never paints a lock screen", () => {
    expect(isLightweightRoute("/recorder-controller")).toBe(true)
    expect(isLightweightRoute("/recorder-controller.html")).toBe(true)
    expect(isLightweightRoute("/recorder-controller-settings")).toBe(false)
  })

  it("accepts nested and trailing-slash forms without matching look-alike prefixes", () => {
    expect(isLightweightRoute("/pet-overlay/")).toBe(true)
    expect(isLightweightRoute("/pet-overlay/avatar")).toBe(true)
    expect(isLightweightRoute("/pet-overlay-settings")).toBe(false)
  })

  it("rejects ordinary and unknown routes", () => {
    expect(isLightweightRoute("/servers")).toBe(false)
    expect(isLightweightRoute("/")).toBe(false)
    expect(isLightweightRoute(null)).toBe(false)
    expect(isLightweightRoute(undefined)).toBe(false)
  })

  it("treats the plugin surface harness as lightweight only in E2E builds", () => {
    const previous = process.env.NEXT_PUBLIC_E2E
    process.env.NEXT_PUBLIC_E2E = "1"
    expect(isLightweightRoute("/e2e/plugin-ui-surfaces")).toBe(true)
    expect(isLightweightRoute("/e2e/plugin-ui-surfaces.html")).toBe(true)
    process.env.NEXT_PUBLIC_E2E = "0"
    expect(isLightweightRoute("/e2e/plugin-ui-surfaces")).toBe(false)
    process.env.NEXT_PUBLIC_E2E = previous
  })
})

describe("LightweightRouteShell", () => {
  it("renders only the lightweight tree in a secondary window", () => {
    mockPathname = "/pet-overlay"
    const startAccountRuntime = jest.fn()
    function AccountRuntime() {
      startAccountRuntime()
      return <div data-testid="runtime" />
    }
    render(
      <LightweightRouteShell lightweightShell={<div data-testid="lightweight" />}>
        <AccountRuntime />
      </LightweightRouteShell>
    )

    expect(screen.getByTestId("lightweight")).toBeInTheDocument()
    expect(screen.queryByTestId("runtime")).toBeNull()
    expect(startAccountRuntime).not.toHaveBeenCalled()
  })

  it("preserves the full runtime tree for ordinary routes", () => {
    mockPathname = "/servers"
    render(
      <LightweightRouteShell lightweightShell={<div data-testid="lightweight" />}>
        <div data-testid="runtime" />
      </LightweightRouteShell>
    )

    expect(screen.getByTestId("runtime")).toBeInTheDocument()
    expect(screen.queryByTestId("lightweight")).toBeNull()
  })

  it("renders nothing for a window route whose shell is empty", () => {
    // app/(app)/loading.tsx passes only `lightweightShell={null}`.
    mockPathname = "/tray-panel"
    const { container } = render(
      <LightweightRouteShell lightweightShell={null}>
        <div data-testid="runtime" />
      </LightweightRouteShell>
    )
    expect(container).toBeEmptyDOMElement()
  })
})
