/** @jest-environment jsdom */
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { MobileFleetScreen } from "./mobile-fleet-screen"
import type { PairedFleetSlice } from "@/hooks/glance/use-paired-fleet-slice"
import type { GlanceFleetRow, GlanceFleetSlice, GlanceFleetState } from "@/lib/glance/snapshot"
import type { FleetSession, FleetSnapshot } from "@/lib/fleet/types"
import type { FleetSnapshotSource } from "@/hooks/fleet/use-fleet-snapshot"

const snapshotState: { snapshot: FleetSnapshot; source: FleetSnapshotSource } = {
  snapshot: { sessions: [], generatedAt: 0 },
  source: "companion",
}
jest.mock("@/hooks/fleet/use-fleet-snapshot", () => ({
  useFleetSnapshot: () => snapshotState,
}))
const NO_SLICE: PairedFleetSlice = { slice: null, pending: false, stale: false }
let mockSlice = NO_SLICE
jest.mock("@/hooks/glance/use-paired-fleet-slice", () => ({
  usePairedFleetSlice: () => mockSlice,
}))
jest.mock("./mobile-fleet-row", () => ({
  MobileFleetRow: ({ session }: { session: { sessionId: string } }) => (
    <div data-testid={`fleet-row-${session.sessionId}`} />
  ),
}))

const sessionLike = (id: string, status: FleetSession["status"] = "working"): FleetSession =>
  ({ agent: "claude-code", sessionId: id, status, lastEventAt: 0 }) as FleetSession

beforeEach(() => {
  mockSlice = NO_SLICE
})

describe("MobileFleetScreen", () => {
  it("prompts to connect when there is no companion source", () => {
    snapshotState.source = "none"
    render(<MobileFleetScreen />)
    expect(screen.getByTestId("mobile-fleet-connect")).toBeInTheDocument()
  })

  it("shows the empty state when connected with no sessions", () => {
    snapshotState.source = "companion"
    snapshotState.snapshot = { sessions: [], generatedAt: 1 }
    render(<MobileFleetScreen />)
    expect(screen.getByTestId("mobile-fleet-empty")).toBeInTheDocument()
  })

  it("renders a row per session with a summary", () => {
    snapshotState.source = "companion"
    snapshotState.snapshot = {
      sessions: [sessionLike("a"), sessionLike("b", "waiting-input")],
      generatedAt: 2,
    }
    render(<MobileFleetScreen />)
    expect(screen.getByTestId("fleet-row-a")).toBeInTheDocument()
    expect(screen.getByTestId("fleet-row-b")).toBeInTheDocument()
    expect(screen.getByTestId("mobile-fleet-summary")).toBeInTheDocument()
  })

  it("groups managed sessions under authenticated worker hosts", () => {
    snapshotState.source = "companion"
    snapshotState.snapshot = {
      sessions: [{ ...sessionLike("remote"), hostRef: "device:a", origin: "managed-team" }],
      hosts: [
        {
          hostRef: "device:a",
          online: true,
          maxActiveTurns: 1,
          usedSlots: 1,
          runtime: "test",
          workspaceBindingReady: true,
          lastSeenAt: 1,
        },
      ],
      generatedAt: 5,
    }
    render(<MobileFleetScreen />)
    expect(screen.getByTestId("fleet-host-device:a")).toContainElement(
      screen.getByTestId("fleet-row-remote")
    )
  })
})

describe("MobileFleetScreen opened from Glance", () => {
  const row = (id: string, state: GlanceFleetState): GlanceFleetRow => ({
    id,
    title: `Task ${id}`,
    agent: null,
    agentLabel: null,
    state,
    statusKey: null,
    startedAt: 1,
    updatedAt: 1,
    waitingSince: null,
  })
  const slice: GlanceFleetSlice = {
    updatedAt: 1,
    counts: { awaiting: 2, working: 1, failed: 1 },
    total: 4,
    rows: [
      row("chat:login", "awaiting"),
      row("external:claude-code:pay", "awaiting"),
      row("external:claude-code:web", "working"),
      row("scheduled:backup", "failed"),
    ],
    workflows: { running: 0, latest: null },
  }
  const chip = (name: string) => screen.getByTestId(`mobile-fleet-filter-${name}`)

  beforeEach(() => {
    snapshotState.source = "companion"
    snapshotState.snapshot = {
      sessions: [sessionLike("pay", "waiting-permission"), sessionLike("web")],
      generatedAt: 5,
    }
    mockSlice = { ...NO_SLICE, slice }
  })

  it("lists the other tasks, with the numbers Glance showed", () => {
    render(<MobileFleetScreen />)
    expect(chip("awaiting")).toHaveTextContent("Awaiting2")
    expect(chip("working")).toHaveTextContent("Running1")
    expect(chip("failed")).toHaveTextContent("Failed1")
    const elsewhere = screen.getByTestId("mobile-fleet-elsewhere")
    expect(within(elsewhere).getByText("Task chat:login")).toBeInTheDocument()
    expect(within(elsewhere).getByText("Task scheduled:backup")).toBeInTheDocument()
    expect(within(elsewhere).queryByText("Task external:claude-code:pay")).not.toBeInTheDocument()
  })

  it("shows the tapped state only, and reports a change of filter", async () => {
    const user = userEvent.setup()
    const onFilter = jest.fn()
    render(<MobileFleetScreen filter="failed" onFilter={onFilter} />)
    expect(chip("failed")).toHaveAttribute("aria-checked", "true")
    expect(screen.queryByTestId("fleet-row-pay")).not.toBeInTheDocument()
    expect(screen.getByText("Task scheduled:backup")).toBeInTheDocument()

    await user.click(chip("awaiting"))
    expect(onFilter).toHaveBeenLastCalledWith("awaiting")
    await user.click(chip("all"))
    expect(onFilter).toHaveBeenLastCalledWith(undefined)
    await user.click(chip("failed"))
    expect(onFilter).toHaveBeenCalledTimes(2)
  })

  it("says how many more tasks there are than it was sent", () => {
    mockSlice = {
      ...NO_SLICE,
      slice: { ...slice, counts: { ...slice.counts, awaiting: 5 }, total: 7 },
    }
    render(<MobileFleetScreen filter="awaiting" />)
    expect(chip("awaiting")).toHaveTextContent("Awaiting5")
    expect(screen.getByTestId("mobile-fleet-unlisted")).toHaveTextContent("3 more tasks")
  })

  it("marks the tapped row and brings it into view", () => {
    const scroll = jest.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {})
    const view = render(<MobileFleetScreen linkedRowId="external:claude-code:web" />)
    const marked = () => document.querySelectorAll('[aria-current="true"]')
    expect(marked()).toHaveLength(1)
    expect(marked()[0]).toContainElement(screen.getByTestId("fleet-row-web"))
    expect(scroll).toHaveBeenCalledTimes(1)

    view.rerender(<MobileFleetScreen linkedRowId="chat:login" />)
    expect(marked()[0]).toHaveTextContent("Task chat:login")
    expect(screen.queryByTestId("mobile-fleet-row-gone")).not.toBeInTheDocument()
    scroll.mockRestore()
  })

  it("says when the tapped row is gone, once both sources have answered", () => {
    mockSlice = { ...NO_SLICE, pending: true }
    const view = render(<MobileFleetScreen linkedRowId="gate:plan:1" />)
    expect(screen.queryByTestId("mobile-fleet-row-gone")).not.toBeInTheDocument()
    mockSlice = { ...NO_SLICE, slice }
    view.rerender(<MobileFleetScreen linkedRowId="gate:plan:1" />)
    expect(screen.getByTestId("mobile-fleet-row-gone")).toBeInTheDocument()
  })

  it("tells an empty filter from one still being read, and marks an old reading", () => {
    snapshotState.snapshot = { sessions: [], generatedAt: 5 }
    mockSlice = { ...NO_SLICE, pending: true }
    const view = render(<MobileFleetScreen filter="awaiting" />)
    expect(screen.getByTestId("mobile-fleet-empty")).toHaveTextContent("Reading tasks")
    mockSlice = NO_SLICE
    view.rerender(<MobileFleetScreen filter="awaiting" />)
    expect(screen.getByTestId("mobile-fleet-empty")).toHaveTextContent("No task is in this state.")
    mockSlice = { slice, pending: false, stale: true }
    view.rerender(<MobileFleetScreen />)
    expect(screen.getByTestId("mobile-fleet-elsewhere")).toHaveTextContent(
      "The computer stopped answering."
    )
  })

  it("leaves out hosts with nothing under the filter", () => {
    snapshotState.snapshot = {
      sessions: [],
      hosts: [
        {
          hostRef: "device:a",
          online: true,
          maxActiveTurns: 1,
          usedSlots: 0,
          runtime: "test",
          workspaceBindingReady: true,
          lastSeenAt: 1,
        },
      ],
      generatedAt: 5,
    }
    const view = render(<MobileFleetScreen />)
    expect(screen.getByTestId("fleet-host-device:a")).toBeInTheDocument()
    view.rerender(<MobileFleetScreen filter="failed" />)
    expect(screen.queryByTestId("fleet-host-device:a")).not.toBeInTheDocument()
  })
})
