// ADR-0123 — the notice explains a turn the system accepted but has not
// answered. Each state exists because the right user response differs.

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

import type { WorkSubmissionStatus } from "@/hooks/work-submission/use-work-submission-status"
import type { WorkSubmissionRow } from "@/lib/db/work-submissions"

import { WorkSubmissionNotice } from "./work-submission-notice"
import { __resetTopicsForTesting, publishTopic } from "@/lib/runtime/topics"

let status: WorkSubmissionStatus = { state: "idle" }

jest.mock("@/hooks/work-submission/use-work-submission-status", () => ({
  useWorkSubmissionStatus: () => status,
}))

jest.mock("./branch-before-interrupted-turn", () => ({
  BranchBeforeInterruptedTurn: ({ sessionId }: { sessionId: string }) => (
    <span data-testid="branch-before" data-session={sessionId} />
  ),
}))

beforeEach(() => {
  status = { state: "idle" }
})

describe("WorkSubmissionNotice", () => {
  it("renders nothing while a turn is streaming normally", () => {
    // The streaming UI already reports this; a second indicator is noise.
    const { container } = render(<WorkSubmissionNotice sessionId="session-1" />)
    expect(container).toBeEmptyDOMElement()
  })

  it("explains a queued turn", () => {
    status = { state: "queued" }
    render(<WorkSubmissionNotice sessionId="session-1" />)
    expect(screen.getByTestId("work-submission-queued")).toBeInTheDocument()
  })

  it("distinguishes waiting-to-reconnect from waiting-to-start", () => {
    // Before durable submission these were indistinguishable from a hang.
    status = { state: "blocked" }
    render(<WorkSubmissionNotice sessionId="session-1" />)
    expect(screen.getByTestId("work-submission-blocked")).toBeInTheDocument()
    expect(screen.queryByTestId("work-submission-queued")).not.toBeInTheDocument()
  })

  it("raises a recovery-required turn as destructive, because only a person can clear it", () => {
    status = { state: "recoveryRequired" }
    render(<WorkSubmissionNotice sessionId="session-1" />)
    const alert = screen.getByTestId("work-submission-recovery")
    expect(alert).toBeInTheDocument()
    expect(alert).toHaveAttribute("data-slot", "alert")
  })

  it.each([
    ["chat", true],
    ["schedule", false],
  ])("offers a branch before the interrupted turn for a %s submission: %s", (kind, offered) => {
    status = {
      state: "recoveryRequired",
      submission: { sourceKind: kind } as unknown as WorkSubmissionRow,
    }
    render(<WorkSubmissionNotice sessionId="session-1" fused />)
    expect(screen.queryAllByTestId("branch-before")).toHaveLength(offered ? 1 : 0)
  })

  it("renders exactly one notice at a time", () => {
    status = { state: "recoveryRequired" }
    render(<WorkSubmissionNotice sessionId="session-1" />)
    expect(screen.getAllByRole("alert")).toHaveLength(1)
  })

  it("renders nothing when there is no session", () => {
    const { container } = render(<WorkSubmissionNotice sessionId={undefined} />)
    expect(container).toBeEmptyDOMElement()
  })

  it.each([
    ["observed-tool-activity", "This turn stopped after it had already started using tools"],
    ["unconfirmed-attempt", "nothing shows whether it had already started working"],
    ["ambiguous-side-effects", "could not confirm whether earlier tool operations finished"],
    ["corrupt-canonical-log", "saved conversation log is damaged"],
    ["unreadable-journal", "could not read the saved execution log"],
    ["no-candidates", "No usable conversation history was found"],
    ["forked-history", "Saved versions of this conversation conflict"],
    ["no-dominant", "could not choose a complete, consistent conversation history"],
    ["missing_frozen_input", "saved message input is missing"],
    ["missing_frozen_context", "saved execution context is incomplete"],
    ["missing_frozen_send_options", "saved execution context is incomplete"],
    ["invalid_frozen_input", "saved message input is invalid"],
    ["frozen_payload_unreadable", "could not open the saved message or execution context"],
    [
      "frozen_input_digest_mismatch",
      "saved message or execution context failed its integrity check",
    ],
    [
      "frozen_context_digest_mismatch",
      "saved message or execution context failed its integrity check",
    ],
    ["takeover_abort_failed", "could not confirm that the previous runtime stopped"],
    ["frozen_transcript_host_unverified", "could not verify the execution host"],
    [
      "transcript_authoritative_host_required",
      "must be recovered on the host that owns its history",
    ],
    [
      "frozen_transcript_session_missing",
      "saved conversation could not be found on the execution host",
    ],
    [
      "frozen_transcript_generation_mismatch",
      "conversation history changed since this turn was saved",
    ],
    ["future-recovery-code", "could not safely restore this turn"],
    [undefined, "could not safely restore this turn"],
  ])("explains the persisted recovery reason %s", (errorCode, expected) => {
    status = {
      state: "recoveryRequired",
      submission: { errorCode } as WorkSubmissionRow,
    }
    render(<WorkSubmissionNotice sessionId="session-1" />)
    expect(screen.getByRole("alert")).toHaveTextContent(expected!)
    if (errorCode !== "observed-tool-activity") {
      expect(screen.getByRole("alert")).not.toHaveTextContent(
        "after it had already started using tools"
      )
    }
  })

  describe("continuing a parked chat turn", () => {
    const parked = (errorCode: string, sourceKind = "chat") => {
      status = {
        state: "recoveryRequired",
        submission: { errorCode, sourceKind } as WorkSubmissionRow,
      }
    }

    it("continues at once when the reason says nothing about effects", async () => {
      parked("corrupt-canonical-log")
      const onResume = jest.fn(async () => {})
      render(<WorkSubmissionNotice sessionId="session-1" onResume={onResume} />)
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Continue from where it stopped" }))
      })
      expect(onResume).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    })

    it.each(["observed-tool-activity", "ambiguous-side-effects", "unconfirmed-attempt"])(
      "asks inline first when the turn was parked for %s, focuses Cancel, and only continues on Continue",
      async (errorCode) => {
        parked(errorCode)
        const onResume = jest.fn(async () => {})
        render(<WorkSubmissionNotice sessionId="session-1" onResume={onResume} />)
        fireEvent.click(screen.getByRole("button", { name: "Continue from where it stopped" }))

        const alert = await screen.findByTestId("work-submission-recovery")
        expect(alert).toHaveAttribute("data-confirming", "true")
        expect(alert).toHaveTextContent("continuing could repeat effects")
        expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus()
        expect(onResume).not.toHaveBeenCalled()

        fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
        await waitFor(() =>
          expect(screen.getByTestId("work-submission-recovery")).not.toHaveAttribute(
            "data-confirming"
          )
        )
        expect(onResume).not.toHaveBeenCalled()

        fireEvent.click(screen.getByRole("button", { name: "Continue from where it stopped" }))
        const secondAlert = await screen.findByTestId("work-submission-recovery")
        // Pressing Escape dismisses inline confirmation cleanly.
        fireEvent.keyDown(secondAlert, { key: "Escape" })
        await waitFor(() =>
          expect(screen.getByTestId("work-submission-recovery")).not.toHaveAttribute(
            "data-confirming"
          )
        )
        expect(onResume).not.toHaveBeenCalled()

        fireEvent.click(screen.getByRole("button", { name: "Continue from where it stopped" }))
        await screen.findByRole("button", { name: "Continue" })
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Continue" }))
        })
        expect(onResume).toHaveBeenCalledTimes(1)
      }
    )

    it("renders compact fused bar without a duplicate Continue button when unifiedResume owns ▷", () => {
      parked("observed-tool-activity")
      const onInspect = jest.fn()
      render(
        <WorkSubmissionNotice
          sessionId="session-1"
          onResume={jest.fn()}
          fused
          unifiedResume
          onInspect={onInspect}
        />
      )
      expect(screen.getByTestId("work-submission-recovery")).toHaveAttribute("data-tone", "warning")
      expect(
        screen.queryByRole("button", { name: "Continue from where it stopped" })
      ).not.toBeInTheDocument()
      expect(screen.getByText(/Press ▷ to continue/)).toBeInTheDocument()
      fireEvent.click(screen.getByTestId("work-submission-inspect"))
      expect(onInspect).toHaveBeenCalledTimes(1)
    })

    it("toggles inline details in fused mode when no dock inspector is mounted", () => {
      parked("observed-tool-activity")
      render(
        <WorkSubmissionNotice sessionId="session-1" onResume={jest.fn()} fused unifiedResume />
      )
      const toggle = screen.getByTestId("work-submission-details-toggle")
      expect(toggle).toHaveAttribute("aria-expanded", "false")
      fireEvent.click(toggle)
      expect(toggle).toHaveAttribute("aria-expanded", "true")
      expect(
        screen.getByText(/This turn stopped after it had already started using tools/)
      ).toBeVisible()
    })

    it("offers nothing where the host cannot continue, or for work that is not a chat turn", () => {
      parked("unconfirmed-attempt")
      const { unmount } = render(<WorkSubmissionNotice sessionId="session-1" />)
      expect(screen.queryByRole("button")).not.toBeInTheDocument()
      unmount()
      parked("unconfirmed-attempt", "schedule")
      render(<WorkSubmissionNotice sessionId="session-1" onResume={jest.fn()} />)
      expect(screen.queryByRole("button")).not.toBeInTheDocument()
    })
  })
})

describe("boot replay gate (ADR-0260 §4)", () => {
  afterEach(() => __resetTopicsForTesting())
  const queued = (createdAt: number): WorkSubmissionStatus => ({
    state: "queued",
    submission: { createdAt } as WorkSubmissionRow,
  })

  it("says a turn accepted before the start is paused, not stuck", () => {
    publishTopic("recovery.boot", { allowed: false, reason: "safeBoot" })
    publishTopic("recovery.bootReplayHolds", { "work-submission-outbox": 1 })
    status = queued(performance.timeOrigin - 60_000)
    render(<WorkSubmissionNotice sessionId="session-1" />)
    expect(screen.getByTestId("boot-replay-paused")).toBeInTheDocument()
    expect(screen.queryByTestId("work-submission-queued")).not.toBeInTheDocument()
  })

  it("keeps a turn accepted since the start queued as usual", () => {
    publishTopic("recovery.boot", { allowed: false, reason: "safeBoot" })
    publishTopic("recovery.bootReplayHolds", { "work-submission-outbox": 1 })
    status = queued(Date.now() + 1_000)
    render(<WorkSubmissionNotice sessionId="session-1" />)
    expect(screen.getByTestId("work-submission-queued")).toBeInTheDocument()
  })
})
