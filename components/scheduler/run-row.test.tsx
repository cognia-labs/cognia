import { fireEvent, render, renderHook, screen } from "@testing-library/react"

import { RunRow, useRunRelativeTime } from "./run-row"
import type { UnifiedExecutionRun } from "@/types/scheduler/unified-runs"

function run(overrides: Partial<UnifiedExecutionRun> = {}): UnifiedExecutionRun {
  return {
    unifiedId: "app:r1",
    kind: "app",
    itemUnifiedId: "app:t1",
    itemName: "Nightly build",
    status: "succeeded",
    startedAt: Date.now() - 5 * 60_000,
    finishedAt: Date.now(),
    durationMs: 12_500,
    origin: { tableName: "scheduledTaskRuns", nativeId: "r1" },
    ...overrides,
  }
}

describe("RunRow", () => {
  it("opens the run from the row and shows a human duration", () => {
    const onOpen = jest.fn()
    render(<RunRow run={run()} onOpen={onOpen} />)
    fireEvent.click(screen.getByRole("button"))
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ unifiedId: "app:r1" }))
    expect(screen.getByTestId("run-row-duration")).toHaveTextContent("12.5s")
    expect(screen.queryByTestId("run-row-error")).not.toBeInTheDocument()
    expect(screen.queryByTestId("run-row-trigger-source")).not.toBeInTheDocument()
  })

  it("names the item and kind when the list mixes items", () => {
    render(
      <RunRow
        run={run({ kind: "workflow", triggerSource: "run-now" })}
        onOpen={jest.fn()}
        showItem
      />
    )
    expect(screen.getByText("Nightly build")).toBeInTheDocument()
    expect(screen.getByTestId("run-row-trigger-source")).toHaveTextContent("Manual")
  })

  it("carries the error on a failed row", () => {
    render(
      <RunRow run={run({ status: "failed", error: { message: "disk full" } })} onOpen={jest.fn()} />
    )
    expect(screen.getByTestId("run-row-error")).toHaveTextContent("disk full")
    expect(screen.getByTestId("run-status-failed")).toBeInTheDocument()
  })

  it("reads as waiting for the person once the work is done, and not as a crash", () => {
    const { rerender } = render(<RunRow run={run({ acceptance: "pending" })} onOpen={jest.fn()} />)
    expect(screen.getByTestId("run-status-awaits-acceptance")).toHaveTextContent("To accept")
    expect(screen.getByText(/Tasks that follow it start after that/)).toBeInTheDocument()
    // A goal that waits is not finished, and its row says "failed" until it is accepted.
    rerender(
      <RunRow
        run={run({
          acceptance: "pending",
          status: "failed",
          terminalReason: "needs-approval",
          error: { message: "Goal is awaiting user acceptance" },
        })}
        onOpen={jest.fn()}
      />
    )
    expect(screen.getByTestId("run-status-awaits-acceptance")).toBeInTheDocument()
    expect(screen.queryByTestId("run-status-failed")).not.toBeInTheDocument()
    expect(screen.queryByTestId("run-row-error")).not.toBeInTheDocument()
  })

  it("says that the result of a finished run was turned down", () => {
    render(<RunRow run={run({ acceptance: "rejected" })} onOpen={jest.fn()} />)
    expect(screen.queryByTestId("run-status-awaits-acceptance")).not.toBeInTheDocument()
    expect(screen.getByText(/the result was turned down/)).toBeInTheDocument()
  })

  describe("a run that stopped for approval", () => {
    const blocked = (result: unknown) =>
      run({
        status: "failed",
        terminalReason: "needs-approval",
        error: { message: "needs approval: Bash" },
        result,
      })

    it("reads as needing approval, naming the tools and roots, not as a crash", () => {
      render(
        <RunRow
          run={blocked({
            status: "needs_approval",
            needsApproval: [{ toolName: "Bash" }, { toolName: "Edit" }, { toolName: "Bash" }],
            workspaceTrust: { restricted: true, untrustedRoots: ["/repo"] },
          })}
          onOpen={jest.fn()}
        />
      )
      expect(screen.getByTestId("run-status-needs-approval")).toHaveTextContent("Needs approval")
      expect(screen.queryByTestId("run-status-failed")).not.toBeInTheDocument()
      expect(screen.queryByTestId("run-row-error")).not.toBeInTheDocument()
      expect(screen.getByTestId("run-row-approval")).toHaveTextContent(
        "Needs approval for Bash, Edit · Workspace not trusted: /repo"
      )
      expect(screen.getByTestId("run-row-app:r1")).toHaveAttribute(
        "data-terminal-reason",
        "needs-approval"
      )
    })

    it("says when trust could not be checked rather than refused", () => {
      render(
        <RunRow
          run={blocked({
            needsApproval: [],
            workspaceTrust: { restricted: true, untrustedRoots: ["/repo"], unverified: true },
          })}
          onOpen={jest.fn()}
        />
      )
      expect(screen.getByTestId("run-row-approval")).toHaveTextContent(
        "Could not check trust for /repo"
      )
    })

    it("says that an agent waits for an answer, not for an approval", () => {
      const result = {
        agentSession: { agentId: "agent-1", sessionId: "native-1" },
        waiting: { reason: "input-required" },
      }
      render(<RunRow run={blocked(result)} onOpen={jest.fn()} />)
      expect(screen.getByTestId("run-row-approval")).toHaveTextContent(
        "The agent is waiting for your answer"
      )
    })

    it("still says why when the result was not kept", () => {
      render(<RunRow run={blocked(undefined)} onOpen={jest.fn()} />)
      expect(screen.getByTestId("run-row-approval")).toHaveTextContent("Stopped for your approval")
    })
  })

  it("explains that a failed execution could not schedule its retry", () => {
    render(
      <RunRow
        run={run({ status: "failed", terminalReason: "retry-unavailable" })}
        onOpen={jest.fn()}
      />
    )
    expect(screen.getByText("Failed. Could not save this retry.")).toBeInTheDocument()
  })

  it.each([
    ["retry-unavailable", "Failed. Could not save this retry."],
    ["delivery-uncertain", "This run may have done its work. Check before you run it again."],
  ])("keeps the %s disposition visible alongside the executor error", (terminalReason, message) => {
    render(
      <RunRow
        run={run({ status: "failed", terminalReason, error: { message: "executor detail" } })}
        onOpen={jest.fn()}
      />
    )
    expect(screen.getByText(message)).toBeInTheDocument()
    expect(screen.getByText("executor detail")).toBeInTheDocument()
  })

  it("T130 shows when a manual run needs a new review instead of reporting a user cancellation", () => {
    render(
      <RunRow
        run={run({ status: "skipped", terminalReason: "manual-review-changed" })}
        onOpen={jest.fn()}
      />
    )
    expect(
      screen.getByText("The task changed. Review it again before running.")
    ).toBeInTheDocument()
  })

  it("shows the localized terminal reason on skipped and cancelled rows", () => {
    const { rerender } = render(
      <RunRow
        run={run({ status: "cancelled", terminalReason: "interrupted-on-restart" })}
        onOpen={jest.fn()}
      />
    )
    expect(screen.getByTestId("run-row-reason")).toHaveTextContent("Interrupted by app restart")

    rerender(
      <RunRow
        run={run({ status: "skipped", terminalReason: "overlap-skipped" })}
        onOpen={jest.fn()}
      />
    )
    expect(screen.getByTestId("run-row-reason")).toHaveTextContent("Skipped by overlap policy")
  })

  it.each([
    ["no-new-commits", "Skipped: no new commits since the last successful run"],
    ["no-matching-issues", "Skipped: no open issue is in the view"],
    ["condition-unknown", "Skipped: could not tell whether the run conditions hold"],
    ["condition-timeout", "reading them took too long"],
  ])("tells an unchanged condition from an unreadable one: %s", (terminalReason, text) => {
    render(<RunRow run={run({ status: "skipped", terminalReason })} onOpen={jest.fn()} />)
    expect(screen.getByTestId("run-row-reason")).toHaveTextContent(text)
  })

  it("offers Stop only on a running row when the caller can cancel", () => {
    const onCancel = jest.fn()
    const { rerender } = render(
      <RunRow
        run={run({ status: "running", durationMs: undefined })}
        onOpen={jest.fn()}
        onCancel={onCancel}
      />
    )
    fireEvent.click(screen.getByTestId("run-row-cancel"))
    expect(onCancel).toHaveBeenCalled()
    expect(screen.getByTestId("run-row-duration")).toHaveTextContent("…")
    rerender(<RunRow run={run()} onOpen={jest.fn()} onCancel={onCancel} />)
    expect(screen.queryByTestId("run-row-cancel")).not.toBeInTheDocument()
  })

  it("phrases relative time by magnitude", () => {
    const now = Date.now()
    const { result } = renderHook(() => useRunRelativeTime())
    expect(result.current(now - 10_000)).toBe("just now")
    expect(result.current(now - 3 * 60_000)).toBe("3m ago")
    expect(result.current(now - 2 * 3_600_000)).toBe("2h ago")
    expect(result.current(now - 3 * 86_400_000)).toBe("3d ago")
    expect(result.current(now - 30 * 86_400_000)).not.toMatch(/ago/)
  })
})
