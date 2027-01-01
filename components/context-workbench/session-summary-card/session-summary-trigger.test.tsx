/** @jest-environment jsdom */
import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ChatSession } from "@cognia/agent-config-types"

import {
  SessionSummaryButton,
  SessionSummaryStageHost,
  useSummaryCardRuntime,
} from "./session-summary-trigger"
import { useSessionNeedsYou } from "@/hooks/chat/use-session-needs-you"
import { useAppShortcut } from "@/hooks/shortcuts/use-app-shortcut"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import { useChatStore } from "@/stores/chat"
import { useUIStore } from "@/stores/ui/ui-store"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    `${key}${values ? JSON.stringify(values) : ""}`,
}))
let stageWidth = 0
jest.mock("@/hooks/use-element-axis-size", () => ({
  useElementAxisSize: jest.fn((el: HTMLElement | null, axis: "width" | "height") =>
    !el ? 0 : axis === "width" ? stageWidth : 800
  ),
}))
jest.mock("@/hooks/chat/use-session-needs-you", () => ({ useSessionNeedsYou: jest.fn() }))
jest.mock("@/hooks/shortcuts/use-app-shortcut", () => ({ useAppShortcut: jest.fn() }))
jest.mock("@/hooks/ui", () => ({ useBreakpoint: () => "desktop" }))
jest.mock("@/hooks/ui/use-compact-layout", () => ({ useCompactLayout: () => false }))
jest.mock("@/stores/chat", () => ({ useChatStore: jest.fn() }))
jest.mock("./session-summary-card", () => ({
  SessionSummaryCard: ({
    mode,
    width,
    maxHeight,
    onNavigated,
    onManage,
    onManageSources,
    onHide,
  }: {
    mode: string
    width: number
    maxHeight?: number | string
    onNavigated: () => void
    onManage: () => void
    onManageSources: () => void
    onHide?: () => void
  }) => (
    <div data-testid={`card-${mode}`} data-width={width} data-max-height={maxHeight}>
      <button type="button" onClick={onNavigated}>
        navigate
      </button>
      <button type="button" onClick={onManage}>
        settings
      </button>
      <button type="button" onClick={onManageSources}>
        manage
      </button>
      {onHide ? (
        <button type="button" onClick={onHide}>
          hide
        </button>
      ) : null}
    </div>
  ),
}))
const mockLoadSettings = jest.fn()
jest.mock("@/components/chat/session-settings-sheet", () => {
  const body = {
    SessionSettingsSheet: ({ open, focusSection }: { open: boolean; focusSection?: string }) =>
      open ? <div data-testid="settings-sheet">{focusSection ?? "whole"}</div> : null,
  }
  return {
    __esModule: true,
    get SessionSettingsSheet() {
      mockLoadSettings()
      return body.SessionSettingsSheet
    },
  }
})

const session = { id: "s1", title: "T", createdAt: 1 } as unknown as ChatSession
const originalRect = HTMLElement.prototype.getBoundingClientRect

function setActive(id: string | null) {
  jest
    .mocked(useChatStore)
    .mockImplementation(((selector: (s: { activeSessionId: string | null }) => unknown) =>
      selector({ activeSessionId: id })) as never)
}

/** The workspace shape: the button in the bar, the host on a measured stage. */
function renderWorkspace(width: number) {
  stageWidth = width
  return render(
    <>
      <SessionSummaryButton session={session} />
      <div data-slot="chat-surface-stage">
        <SessionSummaryStageHost session={session} />
      </div>
    </>
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(useSessionNeedsYou).mockReturnValue({ items: [], jumpMessageId: null })
  setActive("s1")
  useArtifactDockLayoutStore.setState({ dockCollapsed: true })
  useSummaryCardRuntime.setState({ placement: {}, hidden: {} })
  jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement
  ) {
    return this.getAttribute("data-slot") === "chat-surface-stage"
      ? ({ width: stageWidth, height: 800 } as DOMRect)
      : originalRect.call(this)
  })
})

afterEach(() => jest.restoreAllMocks())

describe("on a stage too narrow to float", () => {
  it("opens the card as a popover under the button", async () => {
    const user = userEvent.setup()
    renderWorkspace(900)
    const trigger = screen.getByTestId("session-summary-trigger")
    expect(screen.queryByTestId("card-float")).not.toBeInTheDocument()
    expect(trigger).toHaveAttribute("aria-expanded", "false")
    expect(mockLoadSettings).not.toHaveBeenCalled()
    await user.click(trigger)
    const card = await screen.findByTestId("card-popover")
    expect(mockLoadSettings).toHaveBeenCalled()
    expect(screen.queryByTestId("settings-sheet")).toBeNull()
    expect(card).toHaveAttribute("data-width", "288")
    expect(card).toHaveAttribute("data-max-height", "var(--radix-popover-content-available-height)")
    expect(trigger).toHaveAttribute("aria-expanded", "true")
  })

  it("closes the popover after a row hands the user to the dock", async () => {
    const user = userEvent.setup()
    renderWorkspace(900)
    await user.click(screen.getByTestId("session-summary-trigger"))
    await user.click(await screen.findByRole("button", { name: "navigate" }))
    expect(screen.queryByTestId("card-popover")).not.toBeInTheDocument()
  })
})

describe("on a stage with room beside the chat column", () => {
  it("warms settings on pointer intent without opening it", async () => {
    const user = userEvent.setup()
    renderWorkspace(1600)
    expect(mockLoadSettings).not.toHaveBeenCalled()
    await user.hover(screen.getByRole("button", { name: "settings" }))
    expect(mockLoadSettings).toHaveBeenCalled()
    expect(screen.queryByTestId("settings-sheet")).toBeNull()
  })

  it("asks the page for no styles while it renders", () => {
    // It renders with every update of an opening conversation, and each such
    // read makes the browser restyle the whole page on the spot.
    const read = jest.spyOn(window, "getComputedStyle")
    renderWorkspace(1200)
    expect(read.mock.calls.filter(([element]) => element === document.documentElement)).toEqual([])
    read.mockRestore()
  })

  it("updates docked placement in the sidebar commit before resize observers", () => {
    renderWorkspace(1600)
    const collapsed = useUIStore.getState().sidebarCollapsed
    const host = screen.getByTestId("session-summary-stage-host")
    expect(screen.getByTestId("card-dock")).toBeInTheDocument()
    stageWidth = 900

    act(() => useUIStore.setState({ sidebarCollapsed: !collapsed }))

    expect(screen.queryByTestId("card-dock")).not.toBeInTheDocument()
    expect(screen.getByTestId("session-summary-stage-host")).toBe(host)
    expect(screen.getByTestId("session-summary-trigger")).toHaveAttribute("aria-expanded", "false")
    stageWidth = 1600
    act(() => useUIStore.setState({ sidebarCollapsed: collapsed }))
    expect(screen.getByTestId("card-dock").parentElement).toBe(host)
  })

  it("docks the 280px Codex-style summary sidebar by default when workbench is collapsed and yields when workbench opens", async () => {
    const user = userEvent.setup()
    renderWorkspace(1200)
    const card = screen.getByTestId("card-dock")
    expect(card).toHaveAttribute("data-width", "280")
    expect(screen.getByTestId("session-summary-trigger")).toHaveAttribute("aria-expanded", "true")

    // Expanding the right Context Workbench yields the sidebar immediately and
    // falls back cleanly to the header popover card.
    act(() => useArtifactDockLayoutStore.setState({ dockCollapsed: false }))
    expect(screen.queryByTestId("card-dock")).not.toBeInTheDocument()
    expect(screen.getByTestId("session-summary-trigger")).toHaveAttribute("aria-expanded", "false")

    await user.click(screen.getByTestId("session-summary-trigger"))
    expect(await screen.findByTestId("card-popover")).toBeInTheDocument()

    // Collapsing the workbench docks the sidebar and clears stale popoverOpen so
    // re-opening the workbench later does not unexpectedly pop the popover open.
    act(() => useArtifactDockLayoutStore.setState({ dockCollapsed: true }))
    expect(screen.getByTestId("card-dock")).toBeInTheDocument()
    act(() => useArtifactDockLayoutStore.setState({ dockCollapsed: false }))
    expect(screen.queryByTestId("card-popover")).not.toBeInTheDocument()
  })

  it("hides and shows it from the bar button and from the sidebar", async () => {
    const user = userEvent.setup()
    renderWorkspace(1600)
    await user.click(screen.getByTestId("session-summary-trigger"))
    expect(screen.queryByTestId("card-dock")).not.toBeInTheDocument()
    expect(useSummaryCardRuntime.getState().hidden).toEqual({ s1: true })
    await user.click(screen.getByTestId("session-summary-trigger"))
    await user.click(screen.getByRole("button", { name: "hide" }))
    expect(screen.queryByTestId("card-dock")).not.toBeInTheDocument()
    // Never both: a docked sidebar means no popover.
    expect(screen.queryByTestId("card-popover")).not.toBeInTheDocument()
  })

  it("falls back to the popover once the stage host is gone", async () => {
    const user = userEvent.setup()
    const view = renderWorkspace(1600)
    view.rerender(<SessionSummaryButton session={session} />)
    expect(useSummaryCardRuntime.getState().placement).toEqual({})
    await user.click(screen.getByTestId("session-summary-trigger"))
    expect(await screen.findByTestId("card-popover")).toBeInTheDocument()
  })
})

it("uses the popover on a host without a stage", async () => {
  const user = userEvent.setup()
  render(<SessionSummaryButton session={session} />)
  await user.click(screen.getByTestId("session-summary-trigger"))
  expect(await screen.findByTestId("card-popover")).toBeInTheDocument()
})

it("flags pending requests on the button while the card is out of sight", () => {
  jest.mocked(useSessionNeedsYou).mockReturnValue({
    items: [{ kind: "approval", id: "a", label: "Run", messageId: "m1" }],
    jumpMessageId: "m1",
  })
  renderWorkspace(900)
  expect(screen.getByTestId("session-summary-trigger")).toHaveAccessibleName(
    'triggerPending{"count":1}'
  )
})

it("opens the session settings whole, or at the capabilities section", async () => {
  const user = userEvent.setup()
  const view = renderWorkspace(1600)
  await user.click(screen.getByRole("button", { name: "settings" }))
  expect(await screen.findByTestId("settings-sheet")).toHaveTextContent("whole")
  view.unmount()
  renderWorkspace(1600)
  await user.click(screen.getByRole("button", { name: "manage" }))
  expect(await screen.findByTestId("settings-sheet")).toHaveTextContent("power")
})

it("binds the shortcut only for the focused conversation", () => {
  renderWorkspace(1600)
  const [id, handler, options] = jest.mocked(useAppShortcut).mock.calls.at(-1)!
  expect(id).toBe("chat.summaryToggle")
  expect(options).toMatchObject({ enabled: true })
  act(() => handler(new KeyboardEvent("keydown")))
  expect(useSummaryCardRuntime.getState().hidden).toEqual({ s1: true })

  setActive("other")
  render(<SessionSummaryButton session={session} />)
  expect(jest.mocked(useAppShortcut).mock.calls.at(-1)![2]).toMatchObject({ enabled: false })
})

describe("useSummaryCardRuntime", () => {
  it("ignores no-op writes", () => {
    const before = useSummaryCardRuntime.getState()
    before.setHidden("s1", false)
    before.setPlacement("s1", null)
    expect(useSummaryCardRuntime.getState()).toBe(before)
    before.setPlacement("s1", { mode: "dock", width: 280 })
    const after = useSummaryCardRuntime.getState()
    after.setPlacement("s1", { mode: "dock", width: 280 })
    expect(useSummaryCardRuntime.getState()).toBe(after)
  })
})
