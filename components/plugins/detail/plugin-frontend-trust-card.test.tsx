/**
 * @jest-environment jsdom
 */

import { act, fireEvent, render, screen } from "@testing-library/react"
import type { PluginType } from "@cognia/plugin-contract/types/plugin/index"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

const trustState = new Map<string, boolean>()
const setFrontendTrust = jest.fn((id: string, on: boolean) => {
  trustState.set(id, on)
})
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({
    isFrontendTrusted: (id: string) => trustState.get(id) ?? false,
    setFrontendTrust,
  }),
}))

const isMirrored = jest.fn(() => false)
jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: () => isMirrored(),
}))

let mockBlockedText: string | null = null
jest.mock("@/hooks/plugins/use-plugin-package-route", () => ({
  usePluginPackageRoute: () =>
    mockBlockedText
      ? { route: { kind: "blocked", reason: "notAllowed" }, blockedText: mockBlockedText }
      : { route: { kind: "host" }, blockedText: null },
}))
const readOnHost = jest.fn(async (_id: string) => false)
const setOnHost = jest.fn(async (_id: string, next: boolean) => next)
jest.mock("@/lib/plugin/lifecycle/paired-host-packages", () => ({
  readFrontendTrustOnHost: (id: string) => readOnHost(id),
  setFrontendTrustOnHost: (id: string, next: boolean) => setOnHost(id, next),
}))

import { PluginFrontendTrustCard } from "./plugin-frontend-trust-card"

describe("PluginFrontendTrustCard", () => {
  beforeEach(() => {
    trustState.clear()
    setFrontendTrust.mockClear()
    isMirrored.mockReturnValue(false)
    mockBlockedText = null
    readOnHost.mockClear()
    setOnHost.mockClear()
  })

  describe("on a paired device", () => {
    beforeEach(() => isMirrored.mockReturnValue(true))

    it("reads and changes the Host's trust, never this device's own list", async () => {
      render(<PluginFrontendTrustCard pluginId="a" type="frontend" source="local" />)
      expect(screen.getByText("hostDescription")).toBeInTheDocument()
      // Unknown until the Host answers, so it neither claims nor accepts anything.
      expect(screen.getByRole("switch")).toBeDisabled()
      expect(screen.queryByText("blockedHint")).not.toBeInTheDocument()
      expect(await screen.findByText("blockedHint")).toBeInTheDocument()

      await act(async () => fireEvent.click(screen.getByRole("switch")))
      expect(setOnHost).toHaveBeenCalledWith("a", true)
      expect(screen.getByRole("switch")).toBeChecked()
      expect(screen.queryByText("blockedHint")).not.toBeInTheDocument()
      expect(setFrontendTrust).not.toHaveBeenCalled()
    })

    it("says why this device may not change it, and still shows what the Host holds", async () => {
      mockBlockedText = "pair it as an owner"
      readOnHost.mockResolvedValueOnce(true)
      render(<PluginFrontendTrustCard pluginId="a" type="vscode-extension" source="local" />)
      expect(screen.getByText("vscode.hostDescription")).toBeInTheDocument()
      expect(screen.getByText("pair it as an owner")).toBeInTheDocument()
      await act(async () => {})
      expect(screen.getByRole("switch")).toBeChecked()
      expect(screen.getByRole("switch")).toBeDisabled()
    })

    it("keeps the switch where the Host holds it when the change fails", async () => {
      setOnHost.mockRejectedValueOnce(new Error("the Host said no"))
      render(<PluginFrontendTrustCard pluginId="a" type="frontend" source="local" />)
      await act(async () => {})
      await act(async () => fireEvent.click(screen.getByRole("switch")))
      expect(screen.getByRole("alert")).toHaveTextContent("the Host said no")
      expect(screen.getByRole("switch")).not.toBeChecked()
      expect(screen.getByRole("switch")).toBeEnabled()
    })

    it("asks the Host nothing about a plugin that needs no trust", () => {
      render(<PluginFrontendTrustCard pluginId="a" type="wasm" source="local" />)
      expect(readOnHost).not.toHaveBeenCalled()
    })
  })

  it("renders for an untrusted-source frontend plugin with the blocked hint", () => {
    render(<PluginFrontendTrustCard pluginId="a" type="frontend" source="local" />)
    expect(screen.getByTestId("plugin-frontend-trust-card")).toBeInTheDocument()
    expect(screen.getByText("blockedHint")).toBeInTheDocument()
    expect(screen.getByRole("switch")).not.toBeChecked()
  })

  it.each(["builtin", "dev"] as const)(
    "does not render for the inherently trusted source %s",
    (source) => {
      const { container } = render(
        <PluginFrontendTrustCard pluginId="a" type="frontend" source={source} />
      )
      expect(container).toBeEmptyDOMElement()
    }
  )

  it.each(["wasm", "python"] as PluginType[])(
    "does not render for the isolated-host type %s",
    (type) => {
      const { container } = render(
        <PluginFrontendTrustCard pluginId="a" type={type} source="local" />
      )
      expect(container).toBeEmptyDOMElement()
    }
  )

  it("asks to trust a VS Code extension no Open VSX signature vouches for, in its own words", () => {
    render(<PluginFrontendTrustCard pluginId="a" type="vscode-extension" source="local" />)
    expect(screen.getByText("vscode.title")).toBeInTheDocument()
    expect(screen.getByText("vscode.description")).toBeInTheDocument()
    expect(screen.getByText("vscode.blockedHint")).toBeInTheDocument()
    expect(screen.getByRole("switch")).toHaveAccessibleName("vscode.switchAria")

    fireEvent.click(screen.getByRole("switch"))
    expect(setFrontendTrust).toHaveBeenCalledWith("a", true)
  })

  it("does not render for a VS Code extension Open VSX signed, or one in development", () => {
    const signed = render(
      <PluginFrontendTrustCard
        pluginId="a"
        type="vscode-extension"
        source="marketplace"
        signedByOpenVsx
      />
    )
    expect(signed.container).toBeEmptyDOMElement()
    signed.unmount()
    const dev = render(
      <PluginFrontendTrustCard pluginId="a" type="vscode-extension" source="dev" />
    )
    expect(dev.container).toBeEmptyDOMElement()
  })

  it("grants trust via the manager and hides the blocked hint once trusted", () => {
    render(<PluginFrontendTrustCard pluginId="a" type="hybrid" source="marketplace" />)
    expect(screen.getByText("blockedHint")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("switch"))

    expect(setFrontendTrust).toHaveBeenCalledWith("a", true)
    expect(screen.queryByText("blockedHint")).not.toBeInTheDocument()
    expect(screen.getByRole("switch")).toBeChecked()
  })

  it("reflects an already-trusted plugin as checked with no blocked hint", () => {
    trustState.set("a", true)
    render(<PluginFrontendTrustCard pluginId="a" type="frontend" source="git" />)
    expect(screen.getByRole("switch")).toBeChecked()
    expect(screen.queryByText("blockedHint")).not.toBeInTheDocument()
  })

  // The Permissions tab owns the pane: the notice is a flat callout (left
  // amber rule, heading, text, switch), not a bordered card inside it.
  it("renders as a flat callout with a left amber rule, named by its heading", () => {
    render(<PluginFrontendTrustCard pluginId="a" type="frontend" source="local" />)
    const callout = screen.getByTestId("plugin-frontend-trust-card")
    expect(callout.tagName).toBe("SECTION")
    expect(callout.className).toContain("border-l-2")
    expect(callout.className).toContain("border-amber-500")
    expect(callout.className).not.toMatch(/(^|\s)rounded/)
    expect(callout.className).not.toMatch(/(^|\s)bg-/)
    expect(callout.getAttribute("data-slot")).not.toBe("card")
    expect(screen.getByRole("region", { name: "title" })).toBe(callout)
  })
})
