import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useGitStore } from "@/stores/git/git-store"
import {
  ExpectedBranchBanner,
  NetworkOperationBanner,
  SequencerBanner,
  StaleStatusBanner,
  WriteUnavailableBanner,
} from "./status-banners"

const mockStatus = jest.fn()
jest.mock("@/lib/git/commands", () => ({
  ...jest.requireActual("@/lib/git/commands"),
  gitOperationStatus: (...args: unknown[]) => mockStatus(...args),
}))

let mockWriteVerdict: { available: boolean; reason: string | null } = {
  available: true,
  reason: null,
}
const mockGate = jest.fn((_command: string) => mockWriteVerdict)
jest.mock("@/hooks/workspace/use-workspace-command-gate", () => ({
  useWorkspaceCommandGate: () => mockGate,
}))

function sequencerActions(available = true) {
  return {
    sequencerContinue: jest.fn(() => Promise.resolve(null)),
    sequencerAbort: jest.fn(() => Promise.resolve(null)),
    can: jest.fn(() => available),
  }
}

beforeEach(() => {
  act(() => {
    useGitStore.getState().reset()
    useGitStore.getState().setRootDir("/r")
  })
})

describe("SequencerBanner", () => {
  it("renders nothing while no operation is in progress", () => {
    render(<SequencerBanner openConflicts={0} operation={null} actions={sequencerActions()} />)
    expect(screen.queryByTestId("sequencer-banner")).not.toBeInTheDocument()
  })

  it("names the operation and wires continue and abort", () => {
    const actions = sequencerActions()
    render(<SequencerBanner openConflicts={0} operation="rebase" actions={actions} />)
    expect(screen.getByTestId("sequencer-banner")).toHaveTextContent(/Rebase in progress/)
    fireEvent.click(screen.getByTestId("sequencer-continue"))
    fireEvent.click(screen.getByTestId("sequencer-abort"))
    expect(actions.sequencerContinue).toHaveBeenCalledTimes(1)
    expect(actions.sequencerAbort).toHaveBeenCalledTimes(1)
  })

  it("says how many files are left and holds Continue back until there are none", () => {
    const { rerender } = render(
      <SequencerBanner openConflicts={2} operation="merge" actions={sequencerActions()} />
    )
    expect(screen.getByTestId("sequencer-banner")).toHaveTextContent("2 files to resolve")
    expect(screen.getByTestId("sequencer-continue")).toBeDisabled()
    expect(screen.getByTestId("sequencer-abort")).toBeEnabled()
    rerender(<SequencerBanner openConflicts={0} operation="merge" actions={sequencerActions()} />)
    expect(screen.getByTestId("sequencer-continue")).toBeEnabled()
  })

  it("disables both while a sequencer step is running", () => {
    act(() => void useGitStore.getState().beginOp("sequence", "/r"))
    render(<SequencerBanner openConflicts={0} operation="merge" actions={sequencerActions()} />)
    expect(screen.getByTestId("sequencer-continue")).toBeDisabled()
    expect(screen.getByTestId("sequencer-abort")).toBeDisabled()
  })

  it("disables both when the host does not offer the commands", () => {
    render(
      <SequencerBanner openConflicts={0} operation="merge" actions={sequencerActions(false)} />
    )
    expect(screen.getByTestId("sequencer-continue")).toBeDisabled()
    expect(screen.getByTestId("sequencer-abort")).toBeDisabled()
  })

  it("treats a host without a capability probe as offering both commands", () => {
    const { can: _can, ...withoutProbe } = sequencerActions()
    render(<SequencerBanner openConflicts={0} operation="cherryPick" actions={withoutProbe} />)
    expect(screen.getByTestId("sequencer-continue")).toBeEnabled()
    expect(screen.getByTestId("sequencer-abort")).toBeEnabled()
  })

  it("shows a spinner on continue while a sequencer step is running", () => {
    act(() => void useGitStore.getState().beginOp("sequence", "/r"))
    render(<SequencerBanner openConflicts={0} operation="merge" actions={sequencerActions()} />)
    expect(
      screen.getByTestId("sequencer-continue").querySelector("[role='status'], svg")
    ).not.toBeNull()
  })

  it("grows its buttons to touch size on a phone", () => {
    render(
      <SequencerBanner
        openConflicts={0}
        operation="revert"
        actions={sequencerActions()}
        density="touch"
      />
    )
    expect(screen.getByTestId("sequencer-continue").className).toMatch(/\bh-11\b/)
  })
})

describe("NetworkOperationBanner", () => {
  const begin = (op: "push" | "commit", rootDir = "/r") => {
    let finish!: () => void
    act(() => {
      finish = useGitStore.getState().beginOp(op, rootDir, "op-1")
    })
    return () => act(finish)
  }
  const wait = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms))

  beforeEach(() => {
    jest.useFakeTimers()
    mockStatus.mockReset().mockResolvedValue(null)
  })
  afterEach(() => jest.useRealTimers())

  it("says nothing about an operation that is over in a moment", async () => {
    render(<NetworkOperationBanner actions={{ stopOperation: jest.fn() }} />)
    const finish = begin("push")
    await wait(300)
    finish()
    await wait(2_000)
    expect(screen.queryByTestId("sc-network-banner")).not.toBeInTheDocument()
    expect(mockStatus).not.toHaveBeenCalled()
  })

  it("shows how far Git has got, and stops it on request", async () => {
    mockStatus.mockResolvedValue({
      step: "push",
      activity: "Writing objects",
      percent: 45,
      stopping: false,
    })
    const stopOperation = jest.fn().mockResolvedValue(undefined)
    render(<NetworkOperationBanner actions={{ stopOperation }} />)
    const finish = begin("push")
    await wait(1_000)
    expect(screen.getByTestId("sc-network-banner")).toHaveTextContent("Pushing…")
    expect(screen.getByTestId("sc-network-progress")).toHaveTextContent("Uploading objects · 45%")
    expect(mockStatus).toHaveBeenCalledWith("/r", "op-1")

    fireEvent.click(screen.getByTestId("sc-network-stop"))
    expect(stopOperation).toHaveBeenCalledWith("op-1")
    expect(screen.getByTestId("sc-network-stop")).toBeDisabled()
    expect(screen.getByTestId("sc-network-stop")).toHaveTextContent("Stopping…")

    finish()
    await wait(1_000)
    const asked = mockStatus.mock.calls.length
    await wait(5_000)
    expect(mockStatus).toHaveBeenCalledTimes(asked)
  })

  it("is only about the repository on screen and about the network", async () => {
    render(<NetworkOperationBanner actions={{ stopOperation: jest.fn() }} />)
    begin("push", "/elsewhere")
    begin("commit")
    await wait(2_000)
    expect(screen.queryByTestId("sc-network-banner")).not.toBeInTheDocument()
  })
})

describe("StaleStatusBanner", () => {
  it("renders nothing while the snapshot is current", () => {
    render(<StaleStatusBanner message={null} onRetry={() => {}} />)
    expect(screen.queryByTestId("sc-load-error-banner")).not.toBeInTheDocument()
  })

  it("says the list is stale, with the failure, and retries", () => {
    const onRetry = jest.fn()
    render(<StaleStatusBanner message="index.lock exists" onRetry={onRetry} />)
    expect(screen.getByTestId("sc-load-error-banner")).toHaveTextContent(/index\.lock exists/)
    fireEvent.click(screen.getByTestId("sc-load-error-retry"))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })
})

describe("WriteUnavailableBanner", () => {
  beforeEach(() => {
    mockWriteVerdict = { available: true, reason: null }
    mockGate.mockClear()
  })

  it("stays out of the way while git writes are allowed", () => {
    render(<WriteUnavailableBanner />)
    expect(screen.queryByTestId("sc-write-unavailable-banner")).toBeNull()
  })

  it("says once why every write control is disabled", () => {
    // Pull, Push, Commit and Stash all gate on the same grant and lease, so
    // the phone greyed out its whole toolbar with no word of why.
    mockWriteVerdict = {
      available: false,
      reason: "This device is missing the Remote control permission.",
    }
    render(<WriteUnavailableBanner density="touch" />)
    expect(screen.getByTestId("sc-write-unavailable-banner")).toHaveTextContent(
      "This device is missing the Remote control permission."
    )
    expect(mockGate).toHaveBeenCalledWith("git_commit")
  })

  it("offers what does work, where there is a place that says so", () => {
    mockWriteVerdict = { available: false, reason: "No permission." }
    const onDetails = jest.fn()
    const { rerender } = render(<WriteUnavailableBanner onDetails={onDetails} />)
    fireEvent.click(screen.getByTestId("sc-write-unavailable-details"))
    expect(onDetails).toHaveBeenCalled()
    rerender(<WriteUnavailableBanner />)
    expect(screen.queryByTestId("sc-write-unavailable-details")).toBeNull()
  })
})

describe("ExpectedBranchBanner", () => {
  const actions = (can = true) => ({ checkout: jest.fn(async () => null), can: () => can })
  const banner = () => screen.queryByTestId("sc-expected-branch")

  it("says the checkout is on another branch than the link, and switches", () => {
    const given = actions()
    render(<ExpectedBranchBanner expected="feat/a" branch="dev" actions={given} />)
    expect(banner()).toHaveTextContent("dev")
    expect(banner()).toHaveTextContent("feat/a")
    fireEvent.click(screen.getByTestId("sc-expected-branch-switch"))
    expect(given.checkout).toHaveBeenCalledWith("feat/a")
  })

  it("keeps quiet without a branch to expect, or before the checkout was read", () => {
    const { rerender } = render(
      <ExpectedBranchBanner expected={null} branch="dev" actions={actions()} />
    )
    expect(banner()).toBeNull()
    rerender(<ExpectedBranchBanner expected="feat/a" branch={null} actions={actions()} />)
    expect(banner()).toBeNull()
  })

  it("does not come back once the checkout was on it: leaving it is a choice", () => {
    const given = actions()
    const { rerender } = render(
      <ExpectedBranchBanner expected="feat/a" branch="feat/a" actions={given} />
    )
    rerender(<ExpectedBranchBanner expected="feat/a" branch="dev" actions={given} />)
    expect(banner()).toBeNull()
  })

  it("goes when the person stays where they are", async () => {
    render(<ExpectedBranchBanner expected="feat/a" branch="dev" actions={actions()} />)
    fireEvent.click(screen.getByRole("button", { name: "Stay" }))
    await waitFor(() => expect(banner()).toBeNull())
  })

  it("does not offer a switch this device may not make", () => {
    render(<ExpectedBranchBanner expected="feat/a" branch="dev" actions={actions(false)} />)
    expect(screen.getByTestId("sc-expected-branch-switch")).toBeDisabled()
  })
})
