import { fireEvent, render, screen } from "@testing-library/react"

import type { StartupHoldView } from "@/lib/plugin/core/startup-hold-view"
import { PluginStartupHoldBadge, PluginStartupHoldNotice } from "./plugin-startup-hold"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

const mockAct = jest.fn(async () => true)
let mockAvailable = true
let mockView: StartupHoldView
let mockError: string | null = null
jest.mock("@/hooks/plugins/use-startup-holds", () => ({
  useStartupHolds: () => ({
    available: mockAvailable,
    viewFor: () => mockView,
    act: mockAct,
    pending: false,
    error: mockError,
  }),
}))

const view = (over: Partial<StartupHoldView>): StartupHoldView => ({
  heldNow: null,
  nextStart: null,
  newerVersion: false,
  actions: [],
  ...over,
})
const plugin = (source = "marketplace") => ({ id: "fault", version: "1.1.0", source })

describe("plugin startup hold", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAvailable = true
    mockError = null
  })

  it("renders nothing for a plugin that started normally, or off the desktop", () => {
    mockView = view({})
    const { container, rerender } = render(<PluginStartupHoldNotice plugin={plugin()} />)
    expect(container).toBeEmptyDOMElement()
    mockView = view({ heldNow: "quarantined", nextStart: "quarantined" })
    mockAvailable = false
    rerender(<PluginStartupHoldBadge plugin={plugin()} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("badges a pending quarantine and offers to confirm or release it", () => {
    mockView = view({
      heldNow: "pendingQuarantine",
      nextStart: "pendingQuarantine",
      actions: ["confirmQuarantine", "release"],
    })
    render(
      <>
        <PluginStartupHoldBadge plugin={plugin()} />
        <PluginStartupHoldNotice plugin={plugin()} />
      </>
    )
    expect(screen.getByTestId("plugin-startup-hold-badge")).toHaveTextContent(
      "badge.pendingQuarantine"
    )
    expect(screen.getByText("title.pendingQuarantine")).toBeInTheDocument()
    expect(screen.getByText("appliesNextStart")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "actions.confirmQuarantine" }))
    expect(mockAct).toHaveBeenCalledWith("confirmQuarantine", plugin())
  })

  it("names both versions when a newer one than the quarantined is installed", () => {
    mockView = view({
      heldNow: "quarantined",
      nextStart: "quarantined",
      newerVersion: true,
      heldVersion: "1.0.0",
      actions: ["releaseAndTry"],
    })
    render(<PluginStartupHoldNotice plugin={plugin()} />)
    expect(
      screen.getByText('body.quarantinedNewer:{"held":"1.0.0","installed":"1.1.0"}')
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "actions.releaseAndTry" })).toBeInTheDocument()
  })

  it("says a released plugin loads at the next start while this start still skips it", () => {
    mockView = view({ heldNow: "quarantined", nextStart: null })
    render(<PluginStartupHoldNotice plugin={plugin()} />)
    expect(screen.getByText("title.released")).toBeInTheDocument()
    expect(screen.getByText("body.released")).toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  it("explains a boot-wide hold by its reason and labels a held built-in's features", () => {
    mockView = view({ heldNow: "userPluginsHeld", skipReason: "safeBoot" })
    const { rerender } = render(<PluginStartupHoldNotice plugin={plugin()} />)
    expect(screen.getByText("body.userPluginsHeld.safeBoot")).toBeInTheDocument()
    expect(screen.queryByText("builtinUnavailable")).not.toBeInTheDocument()

    mockView = view({ heldNow: "quarantined", nextStart: "quarantined", actions: ["release"] })
    rerender(<PluginStartupHoldNotice plugin={plugin("builtin")} />)
    expect(screen.getByText("builtinUnavailable")).toBeInTheDocument()
  })

  it("shows a change the native side refused", () => {
    mockView = view({ heldNow: "quarantined", nextStart: "quarantined", actions: ["release"] })
    mockError = "revision conflict"
    render(<PluginStartupHoldNotice plugin={plugin()} />)
    expect(screen.getByText('error:{"error":"revision conflict"}')).toBeInTheDocument()
  })
})
