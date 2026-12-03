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
  isPublicDocumentRoute,
  LightweightRouteShell,
} from "./lightweight-route-shell"

describe("isLightweightRoute", () => {
  it("matches public status and existing overlay routes", () => {
    expect(isLightweightRoute("/status")).toBe(true)
    expect(isLightweightRoute("/status.html")).toBe(true)
    expect(isLightweightRoute("/pet-overlay")).toBe(true)
    expect(isLightweightRoute("/pet-popup")).toBe(true)
    expect(isLightweightRoute("/island")).toBe(true)
    expect(isLightweightRoute("/selection-toolbar")).toBe(true)
  })

  it.each(["/logto/callback", "/logto/callback/", "/logto/callback.html"])(
    "keeps the web sign-in callback %s outside account boot",
    (pathname) => {
      expect(isLightweightRoute(pathname)).toBe(true)
    }
  )

  it.each(["/plugin-auth/callback", "/plugin-auth/callback/", "/plugin-auth/callback.html"])(
    "keeps the plugin OAuth callback %s outside account boot",
    (pathname) => {
      expect(isLightweightRoute(pathname)).toBe(true)
    }
  )

  it.each([
    "/logto",
    "/logto/callback-settings",
    "/plugin-auth",
    "/plugin-auth/callback-settings",
    "/settings/account",
    "/invite",
  ])("keeps %s behind the ordinary runtime gates", (pathname) => {
    expect(isLightweightRoute(pathname)).toBe(false)
  })

  it("keeps the tray panel out of the authenticated application runtime", () => {
    expect(isLightweightRoute("/tray-panel")).toBe(true)
  })

  it("keeps the recorder strip out of the account gate, so it never paints a lock screen", () => {
    expect(isLightweightRoute("/recorder-controller")).toBe(true)
    expect(isLightweightRoute("/recorder-controller.html")).toBe(true)
    expect(isLightweightRoute("/recorder-controller-settings")).toBe(false)
  })

  it("accepts nested and trailing-slash forms without matching look-alike prefixes", () => {
    expect(isLightweightRoute("/status/")).toBe(true)
    expect(isLightweightRoute("/pet-overlay/avatar")).toBe(true)
    expect(isLightweightRoute("/status-page")).toBe(false)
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
  it("renders only the lightweight tree on the public status route", () => {
    mockPathname = "/status"
    render(
      <LightweightRouteShell lightweightShell={<div data-testid="lightweight" />}>
        <div data-testid="runtime" />
      </LightweightRouteShell>
    )

    expect(screen.getByTestId("lightweight")).toBeInTheDocument()
    expect(screen.queryByTestId("runtime")).toBeNull()
  })

  it.each(["/logto/callback", "/plugin-auth/callback"])(
    "mounts %s without starting account initialization or mounting a lock gate",
    (pathname) => {
      mockPathname = pathname
      const startAccountRuntime = jest.fn()
      function AccountRuntime() {
        startAccountRuntime()
        return <div>Account locked</div>
      }
      render(
        <LightweightRouteShell lightweightShell={<div>Sign-in callback</div>}>
          <AccountRuntime />
        </LightweightRouteShell>
      )

      expect(screen.getByText("Sign-in callback")).toBeInTheDocument()
      expect(startAccountRuntime).not.toHaveBeenCalled()
      expect(screen.queryByText("Account locked")).not.toBeInTheDocument()
    }
  )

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
})

describe("isPublicDocumentRoute", () => {
  it.each([
    "/status",
    "/status.html",
    "/status/",
    "/logto/callback",
    "/logto/callback.html",
    "/plugin-auth/callback",
    "/plugin-auth/callback/",
  ])("treats %s as a public document", (pathname) => {
    expect(isPublicDocumentRoute(pathname)).toBe(true)
    expect(isLightweightRoute(pathname)).toBe(true)
  })

  it.each(["/pet-overlay", "/tray-panel", "/recorder-controller", "/status-page", "/", null])(
    "keeps %s off the settings-free shell",
    (pathname) => {
      expect(isPublicDocumentRoute(pathname)).toBe(false)
    }
  )
})

describe("LightweightRouteShell public documents", () => {
  it.each(["/status", "/logto/callback", "/plugin-auth/callback"])(
    "renders the public document shell on %s",
    (pathname) => {
      mockPathname = pathname
      render(
        <LightweightRouteShell
          publicDocumentShell={<div data-testid="public" />}
          lightweightShell={<div data-testid="lightweight" />}
        >
          <div data-testid="runtime" />
        </LightweightRouteShell>
      )
      expect(screen.getByTestId("public")).toBeInTheDocument()
      expect(screen.queryByTestId("lightweight")).toBeNull()
      expect(screen.queryByTestId("runtime")).toBeNull()
    }
  )

  it("keeps overlays on the settings-backed lightweight shell", () => {
    mockPathname = "/pet-overlay"
    render(
      <LightweightRouteShell
        publicDocumentShell={<div data-testid="public" />}
        lightweightShell={<div data-testid="lightweight" />}
      >
        <div data-testid="runtime" />
      </LightweightRouteShell>
    )
    expect(screen.getByTestId("lightweight")).toBeInTheDocument()
    expect(screen.queryByTestId("public")).toBeNull()
  })

  it("falls back to the lightweight shell when no public document shell is given", () => {
    // app/loading.tsx passes only `lightweightShell={null}`.
    mockPathname = "/status"
    const { container } = render(
      <LightweightRouteShell lightweightShell={null}>
        <div data-testid="runtime" />
      </LightweightRouteShell>
    )
    expect(container).toBeEmptyDOMElement()
  })
})
