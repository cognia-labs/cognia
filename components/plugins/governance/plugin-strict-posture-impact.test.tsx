/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen, within } from "@testing-library/react"

import type { StrictPostureImpact } from "@/lib/plugin/security/strict-posture-impact"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"

let mockState: { impact: StrictPostureImpact | null; loading: boolean }
jest.mock("@/hooks/plugins/use-strict-posture-impact", () => ({
  useStrictPostureImpact: () => mockState,
}))

import { PluginStrictPostureImpact } from "./plugin-strict-posture-impact"

const impact: StrictPostureImpact = {
  network: [
    { pluginId: "web-tools", reason: "wildcard-egress", keptDomains: ["api.example.com"] },
    { pluginId: "scraper", reason: "wildcard-egress", keptDomains: [] },
  ],
  permissions: [
    { pluginId: "web-tools", permission: "network:fetch", from: "silent", to: "confirm" },
    { pluginId: "web-tools", permission: "clipboard:read", from: "silent", to: "confirm" },
    { pluginId: "notes", permission: "notification", from: "silent", to: "confirm" },
  ],
}

beforeEach(() => {
  mockState = { impact, loading: false }
  usePluginStore.setState({
    plugins: {
      "web-tools": { manifest: { id: "web-tools", name: "Web Tools" } },
    } as never,
  })
})

afterEach(() => usePluginStore.setState({ plugins: {} as never }))

describe("PluginStrictPostureImpact", () => {
  it("previews what turning Strict on would change while it is off", () => {
    render(<PluginStrictPostureImpact strict={false} />)
    const root = screen.getByTestId("plugin-strict-impact")
    expect(root).toHaveAttribute("data-state", "preview")
    expect(root).toHaveTextContent("If you turn Strict on:")
    const summary = screen.getByTestId("plugin-strict-impact-summary")
    expect(summary).toHaveTextContent("2 plugins lose wildcard network access")
    expect(summary).toHaveTextContent("3 permissions in 2 plugins ask before each use")
  })

  it("describes the same effect as current while Strict is on", () => {
    render(<PluginStrictPostureImpact strict />)
    const root = screen.getByTestId("plugin-strict-impact")
    expect(root).toHaveAttribute("data-state", "active")
    expect(root).toHaveTextContent("With Strict on:")
    expect(screen.getByTestId("plugin-strict-impact-summary")).toHaveTextContent(
      "2 plugins lose wildcard network access"
    )
  })

  it("lists each plugin's kept domains and the permissions that start asking", () => {
    render(<PluginStrictPostureImpact strict={false} />)
    fireEvent.click(screen.getByRole("button", { name: "Show details" }))

    // The plugin's manifest name when the store knows it, its id otherwise.
    expect(screen.getByTestId("plugin-strict-impact-network-web-tools")).toHaveTextContent(
      "Web Tools keeps only api.example.com"
    )
    expect(screen.getByTestId("plugin-strict-impact-network-scraper")).toHaveTextContent(
      "scraper keeps no network"
    )
    const webTools = screen.getByTestId("plugin-strict-impact-permissions-web-tools")
    expect(
      within(webTools)
        .getAllByRole("listitem")
        .map((item) => item.getAttribute("data-permission"))
    ).toEqual(["network:fetch", "clipboard:read"])
    expect(screen.getByTestId("plugin-strict-impact-permissions-notes")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Hide details" })).toBeInTheDocument()
  })

  it("leaves out a summary line for an effect Strict does not have", () => {
    mockState = { impact: { network: [], permissions: impact.permissions }, loading: false }
    render(<PluginStrictPostureImpact strict={false} />)
    const summary = screen.getByTestId("plugin-strict-impact-summary")
    expect(within(summary).getAllByRole("listitem")).toHaveLength(1)
    expect(summary).not.toHaveTextContent("network")
  })

  it("says Strict changes nothing when no plugin is affected, in either state", () => {
    mockState = { impact: { network: [], permissions: [] }, loading: false }
    const { rerender } = render(<PluginStrictPostureImpact strict={false} />)
    expect(screen.getByTestId("plugin-strict-impact")).toHaveTextContent(
      "Turning Strict on changes nothing for your installed plugins."
    )
    rerender(<PluginStrictPostureImpact strict />)
    expect(screen.getByTestId("plugin-strict-impact")).toHaveTextContent(
      "Strict holds nothing back from your installed plugins right now."
    )
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("announces the check while it loads", () => {
    mockState = { impact: null, loading: true }
    render(<PluginStrictPostureImpact strict={false} />)
    expect(screen.getByRole("status")).toHaveTextContent(
      "Checking what Strict changes for your plugins…"
    )
    expect(screen.queryByTestId("plugin-strict-impact")).toBeNull()
  })
})
