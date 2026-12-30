/** @jest-environment jsdom */

import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import type { SquadRetryOutcome } from "@/lib/squads/durable/retry-squad-child"

let liveValue: unknown = null
jest.mock("dexie-react-hooks", () => ({ useLiveQuery: () => liveValue }))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() },
}))
const mockFleetHosts = [
  { hostRef: "device:a", online: true },
  { hostRef: "device:b", online: true },
  { hostRef: "device:c", online: false },
]
jest.mock("@/hooks/fleet/use-fleet-snapshot", () => ({
  useFleetSnapshot: () => ({ snapshot: { hosts: mockFleetHosts } }),
}))
const retryChildMock = jest.fn<Promise<SquadRetryOutcome>, [string, string?]>(async () => ({
  started: true,
}))
jest.mock("@/lib/squads/durable/retry-squad-child", () => ({
  retrySquadChild: (childRunId: string, hostRef?: string) => retryChildMock(childRunId, hostRef),
}))

jest.mock("@/lib/ai/agent/execution/local-tauri-environment", () => ({
  createLocalTauriExecutionEnvironment: () => ({ preflight: () => ({ ok: true, missing: [] }) }),
}))

const approveAndMergeMock = jest.fn(async (..._args: unknown[]) => undefined)
const approveAndPublishMock = jest.fn(async (..._args: unknown[]) => "graph-1")
jest.mock("@/lib/squads/delivery/github-delivery-adapter", () => ({
  ...jest.requireActual("@/lib/squads/delivery/github-delivery-adapter"),
  approveAndPublishGithubStack: (...args: unknown[]) => approveAndPublishMock(...args),
  approveAndMergeGithubStack: (...args: unknown[]) => approveAndMergeMock(...args),
}))

import { toast } from "sonner"
import { DeliveryReviewStaleError } from "@/lib/squads/delivery/delivery-graph"
import { DurableOperations } from "./durable-operations"

const team = (): AgentTeam =>
  ({
    id: "team-1",
    name: "Team",
    description: "",
    task: "Ship",
    status: "idle",
    config: {},
    teammateIds: [],
    taskIds: [],
    messageIds: [],
    events: [],
    createdAt: new Date(),
  }) as unknown as AgentTeam

const stop = (state: "requested" | "unconfirmed" | "confirmed") => ({
  state,
  epoch: 3,
  requestedAt: 1,
})
const fence = {
  fenceCapable: true,
  lastRenewalSentAt: 1_000,
  leaseTtlMs: 5_000,
  fenceGraceMs: 1_000,
}
function operationsData(child: Record<string, unknown>, run: Record<string, unknown> = {}) {
  return {
    run: { id: "run-1", status: "running", decisionVersion: 0, ...run },
    children: [
      {
        id: "child-1",
        status: "needs_input",
        repositoryId: "primary",
        attempt: 2,
        dispatchEpoch: 3,
        hostRef: "device:a",
        remoteSessionId: "remote-1",
        ...child,
      },
    ],
    decisions: [],
    evidence: [],
    deliveryNodes: [],
    retrospectives: [],
  }
}
const renderOperations = () =>
  render(
    <DurableOperations
      team={team()}
      onOpenEditor={jest.fn()}
      onOpenTerminal={jest.fn()}
      onOpenBrowser={jest.fn()}
    />
  )

describe("DurableOperations", () => {
  beforeEach(() => {
    liveValue = null
    retryChildMock.mockClear()
    for (const notify of [toast.success, toast.error, toast.info]) jest.mocked(notify).mockClear()
  })

  it("shows the durable empty state before a run exists", () => {
    render(
      <DurableOperations
        team={team()}
        onOpenEditor={jest.fn()}
        onOpenTerminal={jest.fn()}
        onOpenBrowser={jest.fn()}
      />
    )
    expect(screen.getByText(/no durable run/i)).toBeInTheDocument()
  })

  it("approves the merge of exactly the revisions on screen (D21)", async () => {
    const user = userEvent.setup()
    const layer = (id: string, order: number, headSha: string) => ({
      id,
      graphId: "graph-1",
      runId: "run-1",
      repositoryId: "primary",
      title: `Layer ${id}`,
      order,
      dependsOn: [],
      branch: id,
      baseBranch: order === 0 ? "main" : "a",
      status: "ci_pending",
      pullRequestNumber: 40 + order,
      pullRequestUrl: `https://github.com/acme/repo/pull/${40 + order}`,
      headSha,
      createdAt: 1,
      updatedAt: 1,
    })
    liveValue = {
      ...operationsData({ status: "completed" }, { status: "completed" }),
      graph: { id: "graph-1", runId: "run-1", status: "running", createdAt: 1, updatedAt: 1 },
      deliveryNodes: [layer("a", 0, "aaaaaaaaaa"), layer("b", 1, "bbbbbbbbbb")],
    }
    renderOperations()
    expect(screen.getByTestId("delivery-revision-a")).toHaveTextContent("#40 aaaaaaa → main")
    expect(screen.getByRole("link", { name: "#41" })).toHaveAttribute(
      "href",
      "https://github.com/acme/repo/pull/41"
    )

    approveAndMergeMock.mockRejectedValueOnce(new DeliveryReviewStaleError(["a"]))
    await user.click(screen.getByRole("button", { name: /approve and merge/i }))
    expect(approveAndMergeMock).toHaveBeenCalledWith(expect.anything(), "graph-1", [
      { nodeId: "a", pullRequestNumber: 40, headSha: "aaaaaaaaaa", baseBranch: "main" },
      { nodeId: "b", pullRequestNumber: 41, headSha: "bbbbbbbbbb", baseBranch: "a" },
    ])
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringMatching(/changed after you opened it/i)
      )
    )
  })

  describe("a stack publish the outbound policy held (ADR-0239 phase 2)", () => {
    const held = (recoveryReason: string, graphStatus = "draft", status = "needs_input") => ({
      run: {
        id: "run-1",
        status,
        recoveryReason,
        decisionVersion: 0,
        resourceUsage: { totalTokens: 0 },
      },
      children: [],
      decisions: [],
      evidence: [],
      graph: { id: "graph-1", runId: "run-1", status: graphStatus, createdAt: 1, updatedAt: 1 },
      deliveryNodes: [],
      retrospectives: [],
      environment: undefined,
    })
    const renderPanel = () =>
      render(
        <DurableOperations
          team={team()}
          onOpenEditor={jest.fn()}
          onOpenTerminal={jest.fn()}
          onOpenBrowser={jest.fn()}
        />
      )

    beforeEach(() => approveAndPublishMock.mockClear())

    it("says why it waits and publishes on a person's approval", async () => {
      const user = userEvent.setup()
      liveValue = held("delivery_awaiting_approval")
      renderPanel()
      expect(screen.getByTestId("delivery-publish-held")).toHaveTextContent(
        /nothing authorized publishing/i
      )
      await user.click(screen.getByRole("button", { name: /approve and publish/i }))
      expect(approveAndPublishMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: "team-1" }),
        "run-1"
      )
    })

    it("says when a person refused it, and still offers approval", () => {
      liveValue = held("delivery_refused")
      renderPanel()
      expect(screen.getByTestId("delivery-publish-held")).toHaveTextContent(/refused/i)
      expect(screen.getByRole("button", { name: /approve and publish/i })).toBeInTheDocument()
    })

    it.each([
      ["a failed delivery", held("delivery_failed")],
      ["a published graph", held("delivery_awaiting_approval", "running")],
      ["a run no longer waiting", held("delivery_awaiting_approval", "draft", "completed")],
    ])("offers nothing for %s", (_label, value) => {
      liveValue = value
      renderPanel()
      expect(screen.queryByRole("button", { name: /approve and publish/i })).not.toBeInTheDocument()
      expect(screen.queryByTestId("delivery-publish-held")).not.toBeInTheDocument()
    })
  })

  it("says the run's token count is a floor while a turn reported no usage", () => {
    liveValue = {
      run: {
        id: "run-1",
        status: "running",
        decisionVersion: 0,
        resourceUsage: { totalTokens: 1200, unmeteredTurns: 1 },
      },
      children: [],
      decisions: [],
      evidence: [],
      graph: undefined,
      deliveryNodes: [],
      retrospectives: [],
      environment: undefined,
    }
    render(
      <DurableOperations
        team={team()}
        onOpenEditor={jest.fn()}
        onOpenTerminal={jest.fn()}
        onOpenBrowser={jest.fn()}
      />
    )
    expect(screen.getByText("At least 1200 tokens")).toBeInTheDocument()
  })

  it("opens the takeover terminal at the persisted child worktree", async () => {
    const user = userEvent.setup()
    const onOpenTerminal = jest.fn()
    liveValue = {
      run: {
        id: "run-1",
        status: "running",
        decisionVersion: 0,
        resourceUsage: { totalTokens: 0 },
      },
      children: [
        {
          id: "child-1",
          repositoryId: "primary",
          workspacePath: "/repo/.worktrees/child-1",
          status: "paused",
        },
      ],
      decisions: [],
      evidence: [],
      graph: undefined,
      deliveryNodes: [],
      retrospectives: [],
      environment: undefined,
    }
    render(
      <DurableOperations
        team={team()}
        onOpenEditor={jest.fn()}
        onOpenTerminal={onOpenTerminal}
        onOpenBrowser={jest.fn()}
      />
    )

    await user.click(screen.getByRole("button", { name: /open terminal/i }))
    expect(onOpenTerminal).toHaveBeenCalledWith("/repo/.worktrees/child-1")
  })

  it("shows remote lineage and routes same-host recovery through the manager", async () => {
    const user = userEvent.setup()
    liveValue = {
      run: {
        id: "run-1",
        status: "needs_input",
        decisionVersion: 0,
        resourceUsage: { totalTokens: 0 },
      },
      children: [
        {
          id: "child-remote",
          repositoryId: "primary",
          status: "needs_input",
          hostRef: "device:worker-a",
          remoteSessionId: "remote-session-1",
          waitingReason: "recovery_required",
          dispatchLeaseId: "lease-1",
          dispatchLeaseExpiresAt: Date.now() + 60_000,
          dispatchEpoch: 3,
          stop: { ...stop("confirmed"), proof: { kind: "ack", epoch: 3, at: 1 } },
        },
      ],
      decisions: [],
      evidence: [],
      graph: undefined,
      deliveryNodes: [],
      retrospectives: [],
      environment: undefined,
    }
    render(
      <DurableOperations
        team={team()}
        onOpenEditor={jest.fn()}
        onOpenTerminal={jest.fn()}
        onOpenBrowser={jest.fn()}
      />
    )

    expect(screen.getByText(/device:worker-a/)).toBeInTheDocument()
    expect(screen.getByText(/remote-session-1/)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /retry same host/i }))
    // Naming no host leaves the child on its own.
    expect(retryChildMock).toHaveBeenCalledWith("child-remote", undefined)
    expect(toast.success).toHaveBeenCalledWith("Child retry started.")
  })

  describe("a retry", () => {
    const parked = {
      waitingReason: "recovery_required",
      stop: { ...stop("confirmed"), proof: { kind: "ack", epoch: 3, at: 1 } },
    }
    const retrySame = async () => {
      renderOperations()
      await userEvent.setup().click(screen.getByRole("button", { name: "Retry same host" }))
    }

    it.each([
      ["nothing_to_retry", /has already ended/],
      ["run_busy", /still working/],
      ["squad_not_ready", /not ready to run/],
      ["missing_execution_constraints", /without its execution settings/],
      ["run_stays_on_this_host", /stays on this host/],
      ["remote_dispatch_disabled", /turned off/],
      ["stop_unconfirmed", /not proven to have stopped/],
      ["uncertain_side_effect", /may already have taken effect/],
      ["run_ended_first", /before it reached this child/],
    ] as const)("says why it did not start: %s", async (reason, text) => {
      retryChildMock.mockResolvedValueOnce({ started: false, reason })
      liveValue = operationsData(parked)
      await retrySame()
      expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(text))
      expect(toast.success).not.toHaveBeenCalled()
    })

    it.each([
      ["pinned_host_offline", /worker is offline/],
      ["no_compatible_capacity", /No compatible worker has room/],
      ["worker_draining", /worker is pausing/],
      ["not_started_yet", /still being prepared/],
    ] as const)("says what it still waits for: %s", async (reason, text) => {
      retryChildMock.mockResolvedValueOnce({ started: false, reason })
      liveValue = operationsData(parked)
      await retrySame()
      expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(text))
      expect(toast.success).not.toHaveBeenCalled()
      expect(toast.error).not.toHaveBeenCalled()
    })

    it("is not offered twice while the first one is being answered", async () => {
      let answer!: (outcome: SquadRetryOutcome) => void
      retryChildMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
      liveValue = operationsData(parked)
      await retrySame()
      expect(screen.getByRole("button", { name: "Retry same host" })).toBeDisabled()
      expect(toast.success).not.toHaveBeenCalled()
      await act(async () => answer({ started: true }))
      expect(screen.getByRole("button", { name: "Retry same host" })).toBeEnabled()
      expect(toast.success).toHaveBeenCalledWith("Child retry started.")
    })

    it("lets a person send a child that waits for its worker to another one", async () => {
      // It last ran on device:c. A person bound it to device:a, which it waits for.
      liveValue = operationsData({
        status: "queued",
        dispatchEpoch: undefined,
        hostRef: "device:c",
        retryHostRef: "device:a",
        waitingReason: "pinned_host_offline",
      })
      renderOperations()
      expect(screen.getByText(/This child waits for a worker/)).toBeInTheDocument()
      const user = userEvent.setup()
      await user.click(screen.getByRole("combobox", { name: "Compatible retry host" }))
      const other = await screen.findByRole("option", { name: "device:b" })
      expect(screen.queryByRole("option", { name: "device:a" })).not.toBeInTheDocument()
      await user.click(other)
      await user.click(screen.getByRole("button", { name: "Retry selected host" }))
      expect(retryChildMock).toHaveBeenCalledWith("child-1", "device:b")
    })

    it("on the same host is offered to a child that ran on this one", async () => {
      liveValue = operationsData({ ...parked, hostRef: undefined, remoteSessionId: undefined })
      await retrySame()
      expect(retryChildMock).toHaveBeenCalledWith("child-1", undefined)
    })
  })

  it("renders a child with no stop request without claiming it stopped", () => {
    liveValue = operationsData({})
    renderOperations()
    // An idle child carries no stop line at all, and nothing says "stopped".
    expect(screen.queryByText(/No stop requested/)).not.toBeInTheDocument()
    expect(screen.queryByText(/^Stopped/)).not.toBeInTheDocument()
    expect(screen.queryByRole("status", { name: "Run stop summary" })).not.toBeInTheDocument()
  })

  it.each([
    ["requested", "Stopping"],
    ["unconfirmed", "Stop unconfirmed"],
  ] as const)("renders a %s stop in the child and run summary", (state, label) => {
    liveValue = operationsData({ stop: stop(state) })
    renderOperations()
    expect(screen.getByRole("status", { name: "Run stop summary" })).toHaveTextContent(label)
    expect(screen.getByText(`${label} · No stop proof`)).toBeInTheDocument()
  })

  it("renders Worker-acknowledged stop proof", () => {
    liveValue = operationsData({
      stop: { ...stop("confirmed"), proof: { kind: "ack", epoch: 3, at: 1 } },
    })
    renderOperations()
    expect(screen.getByText("Stopped · confirmed by the Worker")).toBeInTheDocument()
  })

  it("shows the confirmed stop summary for a run with no children", () => {
    liveValue = {
      ...operationsData({}, { stop: stop("confirmed"), status: "cancelled" }),
      children: [],
    }
    renderOperations()
    expect(screen.getByRole("status", { name: "Run stop summary" })).toHaveTextContent("Stopped")
  })

  it("renders persisted Worker isolation expiry proof", () => {
    liveValue = operationsData({
      ...fence,
      stop: { ...stop("confirmed"), proof: { kind: "fence-expiry", epoch: 3, at: 7_000 } },
    })
    renderOperations()
    expect(
      screen.getByText("Stopped · Worker self-fenced after its lease expired")
    ).toBeInTheDocument()
  })

  it("updates a derived fence proof at the deadline without a store write", () => {
    jest.useFakeTimers()
    jest.setSystemTime(6_000)
    liveValue = operationsData({
      ...fence,
      stop: stop("unconfirmed"),
      waitingReason: "recovery_required",
    })
    try {
      const view = renderOperations()
      expect(screen.getByRole("button", { name: "Retry same host" })).toBeDisabled()
      act(() => jest.advanceTimersByTime(1_000))
      expect(
        screen.getByText("Stopped · Worker self-fenced after its lease expired")
      ).toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Retry same host" })).toBeEnabled()
      view.unmount()
    } finally {
      jest.useRealTimers()
    }
  })

  it.each([
    ["worker_draining", "Waiting: The worker is pausing. This continues when it is back"],
    ["no_compatible_capacity", "Waiting: No compatible worker has room"],
    ["a_newer_code", "Waiting: a_newer_code"],
  ])("says why a child waits: %s", (waitingReason, text) => {
    liveValue = operationsData({ status: "queued", waitingReason })
    renderOperations()
    expect(screen.getByText(text)).toBeInTheDocument()
  })

  it("shows control loss rather than a failed or stopped remote child", () => {
    liveValue = operationsData(
      {
        status: "failed",
        stop: stop("unconfirmed"),
        error: "Worker connection conn-1 detached: socket_closed",
      },
      { status: "failed" }
    )
    renderOperations()
    expect(
      screen.getAllByText("Control lost — the remote run may still be running").length
    ).toBeGreaterThan(0)
    expect(screen.queryByText("Failed")).not.toBeInTheDocument()
    expect(screen.queryByText("Stopped")).not.toBeInTheDocument()
  })

  it("shows the previous attempt and disables both retries with a reason without proof", async () => {
    liveValue = operationsData({ stop: stop("unconfirmed"), waitingReason: "recovery_required" })
    renderOperations()
    expect(screen.getByText("Latest attempt: #2")).toBeInTheDocument()
    expect(screen.getByText("Latest attempt status: Needs input")).toBeInTheDocument()
    expect(screen.getByText("Epoch: 3")).toBeInTheDocument()
    expect(screen.getByText("Host: device:a")).toBeInTheDocument()
    for (const name of ["Retry same host", "Retry selected host"]) {
      const retry = screen.getByRole("button", { name })
      expect(retry).toBeDisabled()
      expect(retry).toHaveAccessibleDescription(
        "Retry is unavailable until the previous attempt has stop proof."
      )
      await userEvent.setup().click(retry)
    }
    expect(retryChildMock).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Cancel child" })).toBeEnabled()
    expect(
      within(screen.getByRole("status", { name: "Run stop summary" })).getByText("Stop unconfirmed")
    ).toBeInTheDocument()
  })

  it.each(["completed", "failed", "cancelled", "terminated"] as const)(
    "hides child steering controls when the child is already %s (F06)",
    (terminalStatus) => {
      liveValue = operationsData({ status: terminalStatus })
      renderOperations()
      expect(screen.queryByRole("button", { name: "Send steering" })).not.toBeInTheDocument()
    }
  )
})
