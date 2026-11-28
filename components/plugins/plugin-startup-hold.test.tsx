import { fireEvent, render, screen } from "@testing-library/react"

import type { StartupHoldView } from "@/lib/plugin/core/startup-hold-view"
import {
  PluginHostStartupNotice,
  PluginStartupHoldBadge,
  PluginStartupHoldNotice,
} from "./plugin-startup-hold"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

const mockAct = jest.fn(async () => true)
let mockAvailable = true
let mockReadOnly = false
let mockView: StartupHoldView
let mockError: string | null = null
jest.mock("@/hooks/plugins/use-startup-holds", () => ({
  useStartupHolds: () => ({
    available: mockAvailable,
    readOnly: mockReadOnly,
    viewFor: () => mockView,
    act: mockAct,
    pending: false,
    error: mockError,
  }),
}))

let mockMirrored = true
jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: () => mockMirrored,
}))

let mockHost: {
  status: unknown
  unavailable: "outdated" | "noPolicy" | "malformed" | null
} = { status: null, unavailable: null }
jest.mock("@/hooks/recovery/use-host-startup-status", () => ({
  useHostStartupStatus: (enabled: boolean) =>
    enabled
      ? { ...mockHost, loaded: true, error: null }
      : { status: null, loaded: false, unavailable: null, error: null },
}))

const decision = (over: Record<string, unknown> = {}) => ({
  bootId: "",
  revision: 1,
  mode: "normal",
  skipUserPlugins: false,
  plugins: [],
  replaysHeld: false,
  ...over,
})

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
    mockReadOnly = false
    mockError = null
    mockMirrored = true
    mockHost = { status: null, unavailable: null }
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

  it("says where to change a paired Host's hold and offers nothing to press", () => {
    mockReadOnly = true
    mockView = view({ heldNow: "quarantined", nextStart: "quarantined" })
    render(<PluginStartupHoldNotice plugin={plugin()} />)
    expect(screen.getByTestId("plugin-startup-hold-read-only")).toHaveTextContent("readOnly")
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
    expect(screen.queryByText("appliesNextStart")).not.toBeInTheDocument()
  })
})

describe("PluginHostStartupNotice", () => {
  beforeEach(() => {
    mockMirrored = true
    mockHost = { status: null, unavailable: null }
  })

  it("renders nothing off a paired client, before the Host answers, or for a normal start", () => {
    const { container, rerender } = render(<PluginHostStartupNotice />)
    expect(container).toBeEmptyDOMElement()
    mockHost = {
      status: { revision: 1, untrusted: false, current: decision(), next: decision(), plugins: {} },
      unavailable: null,
    }
    rerender(<PluginHostStartupNotice />)
    expect(container).toBeEmptyDOMElement()
    mockHost = {
      status: {
        revision: 1,
        untrusted: false,
        current: decision({ mode: "safe" }),
        next: decision({ mode: "safe" }),
        plugins: {},
      },
      unavailable: null,
    }
    mockMirrored = false
    rerender(<PluginHostStartupNotice />)
    expect(container).toBeEmptyDOMElement()
  })

  it("says the Host is in safe boot, read-only", () => {
    mockHost = {
      status: {
        revision: 2,
        untrusted: false,
        current: decision({ mode: "safe", skipUserPlugins: true }),
        next: decision({ mode: "safe" }),
        plugins: {},
      },
      unavailable: null,
    }
    render(<PluginHostStartupNotice />)
    const notice = screen.getByTestId("plugin-host-startup-notice")
    expect(notice).toHaveAttribute("data-conditions", "safeBoot")
    expect(screen.getByText("title.safeBoot")).toBeInTheDocument()
    expect(screen.getByText("body.safeBoot")).toBeInTheDocument()
    expect(screen.getByText("readOnly")).toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  it("leads with a parked Brain on an untrusted policy and counts held work", () => {
    mockHost = {
      status: {
        revision: 0,
        untrusted: true,
        next: decision({ mode: "minimal", skipUserPlugins: true }),
        plugins: {},
        brain: { parked: true, parkedReason: "safeBootFailed", heldPlugins: 0, heldReplays: 3 },
      },
      unavailable: null,
    }
    render(<PluginHostStartupNotice />)
    expect(screen.getByTestId("plugin-host-startup-notice")).toHaveAttribute(
      "data-conditions",
      "untrusted brainParked"
    )
    expect(screen.getByText("title.untrusted")).toBeInTheDocument()
    expect(screen.getByText("body.brainParked.safeBootFailed")).toBeInTheDocument()
    expect(screen.getByText('heldReplays:{"count":3}')).toBeInTheDocument()
  })

  it("says when the Host is too old to report, and stays quiet on a Host with no policy", () => {
    mockHost = { status: null, unavailable: "outdated" }
    const { container, rerender } = render(<PluginHostStartupNotice />)
    expect(screen.getByTestId("plugin-host-startup-unavailable")).toHaveTextContent(
      "unavailable.outdated"
    )
    mockHost = { status: null, unavailable: "noPolicy" }
    rerender(<PluginHostStartupNotice />)
    expect(container).toBeEmptyDOMElement()
  })
})
