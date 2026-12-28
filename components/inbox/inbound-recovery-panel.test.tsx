/** @jest-environment jsdom */

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

let mockRoute = "local"
const mockResolve = jest.fn(async (): Promise<{ changed: boolean; reason?: string }> => ({
  changed: true,
}))
const mockToastInfo = jest.fn()
const mockToastSuccess = jest.fn()
const mockToastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    info: (text: string) => mockToastInfo(text),
    success: (text: string) => mockToastSuccess(text),
    error: (text: string) => mockToastError(text),
  },
}))
jest.mock("@/lib/connectors/inbox-writes/use-inbox-write-route", () => ({
  useInboxWriteRoute: () => mockRoute,
}))
jest.mock("@/lib/connectors/inbound-recovery", () => ({
  ...jest.requireActual("@/lib/connectors/inbound-recovery"),
  resolveRemoteRecovery: (...args: unknown[]) => mockResolve(...(args as [])),
}))
const mockContinue = jest.fn(async (_id: string) => ({ resumed: true as const }))
const mockRetry = jest.fn(async (_id: string, _options: { confirmed: boolean }) => true)
const mockDismiss = jest.fn(async (_id: string, _options: { expectedUpdatedAt: number }) => true)
const mockEffects = jest.fn(
  async (
    _id: string,
    _expectedUpdatedAt: number
  ): Promise<
    | { run?: { title: string }; pendingApprovals: number; delegation?: { title: string } }
    | undefined
  > => ({ pendingApprovals: 0 })
)
const mockResume = jest.fn(async () => ({ resumed: 1, recoveryRequired: 0 }))

const mockDecide = jest.fn(async (_id: string, _action: string, _options: object) => true)
jest.mock("@/lib/db/connector-inbound-jobs", () => ({
  decideFailedWorkflowHandOff: (id: string, action: string, options: object) =>
    mockDecide(id, action, options),
  retryConnectorInboundJobFromStart: (id: string, options: { confirmed: boolean }) =>
    mockRetry(id, options),
  dismissConnectorInboundJobRecovery: (id: string, options: { expectedUpdatedAt: number }) =>
    mockDismiss(id, options),
  readInboundRecoveryEffects: (id: string, expectedUpdatedAt: number) =>
    mockEffects(id, expectedUpdatedAt),
}))
jest.mock("@/lib/ai/agent/recovery/reconcile-crashed-runs", () => ({
  resumeCrashedAgentRun: (id: string) => mockContinue(id),
}))
jest.mock("@/lib/connectors/bus", () => ({
  getBus: () => ({
    resumeInboundJob: mockResume,
    resumeAutomationFanOuts: async () => undefined,
  }),
}))

import en from "@/i18n/messages/en/inbox.json"
import zh from "@/i18n/messages/zh-CN/inbox.json"
import type { ResumeRefusalReason } from "@/lib/ai/agent/recovery/reconcile-crashed-runs"
import { InboundRecoveryNotice, type InboundRecoveryNoticeProps } from "./inbound-recovery-panel"

type Job = InboundRecoveryNoticeProps["jobs"][number]

/** Bound to the failure the question was about: a later one needs its own answer (A13). */
const RETRY = { confirmed: true, expectedUpdatedAt: 8 }

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: "job-1",
    sourceMessageId: "om-1",
    recoveryReason: "inbound_run_lease_expired",
    executionRunId: "run-1",
    updatedAt: 8,
    ...overrides,
  } as Job
}

// The recovery-job query lives in `useInboundRecoveryJobs` and is pinned by its
// own suite; this component is handed the jobs to present.
describe("InboundRecoveryNotice", () => {
  beforeEach(() => {
    mockRoute = "local"
    jest.clearAllMocks()
  })

  it("renders nothing when no job needs recovery", () => {
    const { container } = render(<InboundRecoveryNotice jobs={[]} />)
    expect(container.firstChild).toBeNull()
  })

  it("says whose result has nowhere to go, and gives it to the current chat only when told to", async () => {
    const user = userEvent.setup()
    render(
      <InboundRecoveryNotice
        jobs={[
          job({
            sourceMessageId: "cognia-automated:d-1",
            recoveryReason: "automated_turn_receiver_missing",
            executionRunId: undefined,
            receiver: { chat: "Launch", members: ["Ana", "Ben"] },
          }),
        ]}
      />
    )
    const line = "A result for Ana and Ben in “Launch”: that chat or member is no longer there"
    expect(screen.getByText(line)).toBeVisible()
    // Nothing ran, so there is nothing to continue and nothing to explain about it.
    expect(screen.queryByRole("button", { name: "Continue safely" })).toBeNull()
    expect(screen.queryByText(en.inboundRecovery.refusals["missing-run-id"])).toBeNull()

    await user.click(screen.getByRole("button", { name: "Send to the current chat" }))
    const dialog = await screen.findByRole("alertdialog", {
      name: "Send this result to the current chat?",
    })
    expect(within(dialog).getByText(line)).toBeVisible()
    expect(mockRetry).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole("button", { name: "Send to the current chat" }))
    await waitFor(() => expect(mockRetry).toHaveBeenCalledWith("job-1", RETRY))
  })

  it("names a member it can no longer read, and leaves out a chat without a title", () => {
    render(
      <InboundRecoveryNotice
        jobs={[
          job({
            recoveryReason: "automated_turn_receiver_missing",
            receiver: { members: [] },
          }),
        ]}
      />
    )
    expect(
      screen.getByText("A result for a member who has left: that chat or member is no longer there")
    ).toBeVisible()
  })

  describe("a workflow that did not get the message", () => {
    const workflowJob = () =>
      job({
        id: "workflows:job-1",
        recoveryReason: "workflow_start_failed",
        executionRunId: undefined,
        workflows: ["File a ticket"],
      })
    const line =
      "The workflow File a ticket did not get message om-1: it could not be started after several tries"

    it("is started without a question: nothing is repeated", async () => {
      render(<InboundRecoveryNotice jobs={[workflowJob()]} />)
      expect(screen.getByText(line)).toBeVisible()
      expect(screen.queryByRole("button", { name: "Continue safely" })).toBeNull()
      expect(screen.queryByText(en.inboundRecovery.refusals["missing-run-id"])).toBeNull()
      await userEvent.click(screen.getByRole("button", { name: "Start now" }))
      await waitFor(() =>
        expect(mockDecide).toHaveBeenCalledWith("job-1", "retry", { failedAt: 8 })
      )
      expect(screen.queryByRole("alertdialog")).toBeNull()
      expect(mockRetry).not.toHaveBeenCalled()
    })

    it("is left out only once confirmed", async () => {
      render(<InboundRecoveryNotice jobs={[workflowJob()]} />)
      await userEvent.click(screen.getByRole("button", { name: "Don't start" }))
      const dialog = await screen.findByRole("alertdialog", { name: "Leave this message out?" })
      expect(within(dialog).getByText(line)).toBeVisible()
      expect(mockDecide).not.toHaveBeenCalled()
      // The run behind the message itself is not in question.
      expect(mockEffects).not.toHaveBeenCalled()
      await userEvent.click(within(dialog).getByRole("button", { name: "Don't start" }))
      await waitFor(() =>
        expect(mockDecide).toHaveBeenCalledWith("job-1", "dismiss", { failedAt: 8 })
      )
      expect(mockToastSuccess).toHaveBeenCalledWith(en.inboundRecovery.skipWorkflowsDone)
      expect(mockDismiss).not.toHaveBeenCalled()
    })
  })

  const openAbandon = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole("button", { name: "Abandon" }))
    return screen.findByRole("alertdialog", { name: "Abandon this message?" })
  }

  describe("abandoning a message", () => {
    const texts = en.inboundRecovery

    it("names what ends before anything does, and does nothing when declined", async () => {
      const user = userEvent.setup()
      mockEffects.mockResolvedValueOnce({
        run: { title: "Answer the customer" },
        pendingApprovals: 2,
        delegation: { title: "Handle the refund" },
      })
      render(<InboundRecoveryNotice jobs={[job()]} />)
      const dialog = await openAbandon(user)
      expect(mockEffects).toHaveBeenCalledWith("job-1", 8)
      expect(dialog).toHaveAccessibleDescription(texts.abandonWarning)
      expect(
        within(dialog).getByText("Message om-1: The run stopped responding before it finished")
      ).toBeVisible()
      expect(
        within(dialog)
          .getAllByRole("listitem")
          .map((item) => item.textContent)
      ).toEqual([
        "The run “Answer the customer” ends",
        "2 open approvals or questions expire",
        "The delegation “Handle the refund” stays open and waits for someone to retry it or take over",
      ])

      await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
      expect(mockDismiss).not.toHaveBeenCalled()
      expect(mockToastSuccess).not.toHaveBeenCalled()
      expect(screen.getByRole("button", { name: "Abandon" })).toBeEnabled()
    })

    it("ends the revision it asked about, without replaying the message", async () => {
      const user = userEvent.setup()
      render(<InboundRecoveryNotice jobs={[job()]} />)
      const dialog = await openAbandon(user)
      // Nothing hangs on this message, so nothing is listed.
      expect(within(dialog).queryByRole("list")).not.toBeInTheDocument()
      await user.click(within(dialog).getByRole("button", { name: "Abandon" }))
      await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith(texts.abandonDone))
      expect(mockDismiss).toHaveBeenCalledWith("job-1", { expectedUpdatedAt: 8 })
      expect(mockResume).not.toHaveBeenCalled()
    })

    it("does not ask about a message that was already decided", async () => {
      const user = userEvent.setup()
      mockEffects.mockResolvedValueOnce(undefined)
      render(<InboundRecoveryNotice jobs={[job()]} />)
      await user.click(screen.getByRole("button", { name: "Abandon" }))
      await waitFor(() =>
        expect(mockToastInfo).toHaveBeenCalledWith(texts.refusals["inbound-job-not-recoverable"])
      )
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      expect(mockDismiss).not.toHaveBeenCalled()
    })

    it.each(["local", "remote"])(
      "reports no %s success when the message changed while the question was open",
      async (route) => {
        const user = userEvent.setup()
        mockRoute = route
        if (route === "local") mockDismiss.mockResolvedValueOnce(false)
        else mockResolve.mockResolvedValueOnce({ changed: false })
        render(<InboundRecoveryNotice jobs={[job()]} />)
        const dialog = await openAbandon(user)
        await user.click(within(dialog).getByRole("button", { name: "Abandon" }))
        await waitFor(() =>
          expect(mockToastInfo).toHaveBeenCalledWith(texts.refusals["inbound-job-not-recoverable"])
        )
        expect(mockToastSuccess).not.toHaveBeenCalled()
      }
    )

    it("says so when it failed, and keeps the message", async () => {
      const user = userEvent.setup()
      mockDismiss.mockRejectedValueOnce(new Error("disk full"))
      render(<InboundRecoveryNotice jobs={[job()]} />)
      const dialog = await openAbandon(user)
      await user.click(within(dialog).getByRole("button", { name: "Abandon" }))
      await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(texts.abandonFailed))
      expect(mockToastSuccess).not.toHaveBeenCalled()
      expect(screen.getByRole("button", { name: "Abandon" })).toBeEnabled()

      mockEffects.mockRejectedValueOnce(new Error("disk full"))
      await user.click(screen.getByRole("button", { name: "Abandon" }))
      await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(2))
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    })

    it("asks the Host on a paired device, in general words, and touches no local row", async () => {
      const user = userEvent.setup()
      mockRoute = "remote"
      const pending = job()
      render(<InboundRecoveryNotice jobs={[pending]} />)
      const dialog = await openAbandon(user)
      expect(within(dialog).getByRole("listitem")).toHaveTextContent(texts.abandonEndsOnHost)
      expect(mockResolve).not.toHaveBeenCalled()
      await user.click(within(dialog).getByRole("button", { name: "Abandon" }))
      await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith(texts.abandonDone))
      expect(mockResolve).toHaveBeenCalledWith(pending, "dismiss")
      expect(mockEffects).not.toHaveBeenCalled()
      expect(mockDismiss).not.toHaveBeenCalled()
      expect(mockResume).not.toHaveBeenCalled()
    })

    it("does not call a lost Host answer done, nor say that nothing happened", async () => {
      const user = userEvent.setup()
      mockRoute = "remote"
      mockResolve.mockRejectedValueOnce(new Error("offline"))
      render(<InboundRecoveryNotice jobs={[job()]} />)
      const dialog = await openAbandon(user)
      await user.click(within(dialog).getByRole("button", { name: "Abandon" }))
      await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(texts.abandonUnconfirmed))
      expect(mockToastSuccess).not.toHaveBeenCalled()
    })

    it("asks once however often it is pressed", async () => {
      const user = userEvent.setup()
      let answer: (effects: { pendingApprovals: number }) => void = () => undefined
      mockEffects.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
      render(<InboundRecoveryNotice jobs={[job()]} />)
      const button = screen.getByRole("button", { name: "Abandon" })
      fireEvent.click(button)
      fireEvent.click(button)
      await act(async () => answer({ pendingApprovals: 0 }))
      expect(mockEffects).toHaveBeenCalledTimes(1)
      await user.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" })
      )
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    })
  })

  it("offers safe continuation and resumes durable work", async () => {
    render(<InboundRecoveryNotice jobs={[job()]} />)
    fireEvent.click(screen.getByRole("button", { name: "Continue safely" }))
    await waitFor(() => expect(mockContinue).toHaveBeenCalledWith("run-1"))
    expect(mockResume).toHaveBeenCalledWith("job-1")
  })

  it("warns before a full retry and replays once confirmed", async () => {
    const user = userEvent.setup()
    render(<InboundRecoveryNotice jobs={[job()]} />)
    await user.click(screen.getByRole("button", { name: "Retry from start" }))
    const dialog = await screen.findByRole("alertdialog", { name: "Retry from the start?" })
    expect(dialog).toHaveAccessibleDescription(/repeat external side effects/i)
    // The warning names the message it is about.
    expect(
      within(dialog).getByText("Message om-1: The run stopped responding before it finished")
    ).toBeInTheDocument()
    expect(mockRetry).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole("button", { name: "Retry from start" }))
    await waitFor(() => expect(mockRetry).toHaveBeenCalledWith("job-1", RETRY))
    await waitFor(() => expect(mockResume).toHaveBeenCalledWith("job-1"))
  })

  it("declining the retry warning leaves the job untouched", async () => {
    const user = userEvent.setup()
    render(<InboundRecoveryNotice jobs={[job()]} />)
    await user.click(screen.getByRole("button", { name: "Retry from start" }))
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" })
    )
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    expect(mockRetry).not.toHaveBeenCalled()
  })

  it.each(["local", "remote"])("says why a %s run could not be continued", async (route) => {
    mockRoute = route
    const reason: ResumeRefusalReason = "missing-recovery-anchor"
    if (route === "local") mockContinue.mockResolvedValueOnce({ resumed: false, reason } as never)
    else mockResolve.mockResolvedValueOnce({ changed: false, reason })
    render(<InboundRecoveryNotice jobs={[job()]} />)
    const button = screen.getByRole("button", { name: "Continue safely" })
    fireEvent.click(button)
    expect(await screen.findByText(en.inboundRecovery.refusals[reason])).toBeVisible()
    expect(button).toHaveAccessibleDescription(en.inboundRecovery.refusals[reason])
    // Nothing is replayed, and the original can still be retried on purpose.
    expect(mockResume).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Retry from start" })).toBeEnabled()
  })

  it("explains a refusal from a Host that sends no reason", async () => {
    mockRoute = "remote"
    mockResolve.mockResolvedValueOnce({ changed: false })
    render(<InboundRecoveryNotice jobs={[job()]} />)
    fireEvent.click(screen.getByRole("button", { name: "Continue safely" }))
    expect(await screen.findByText(en.inboundRecovery.refusals.unknown)).toBeVisible()
  })

  it("offers no continuation for a message that never started a run", () => {
    render(<InboundRecoveryNotice jobs={[job({ executionRunId: undefined })]} />)
    expect(screen.getByRole("button", { name: "Continue safely" })).toBeDisabled()
    expect(screen.getByText(en.inboundRecovery.refusals["missing-run-id"])).toBeVisible()
    expect(screen.getByRole("button", { name: "Retry from start" })).toBeEnabled()
  })

  it("says so when a decision comes too late", async () => {
    const user = userEvent.setup()
    mockRetry.mockResolvedValueOnce(false)
    render(<InboundRecoveryNotice jobs={[job()]} />)
    await user.click(screen.getByRole("button", { name: "Retry from start" }))
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Retry from start",
      })
    )
    await waitFor(() =>
      expect(mockToastInfo).toHaveBeenCalledWith(
        en.inboundRecovery.refusals["inbound-job-not-recoverable"]
      )
    )
    expect(mockResume).not.toHaveBeenCalled()
  })

  it("has words for every refusal in both languages", () => {
    const reasons: Record<ResumeRefusalReason, true> = {
      "ambiguous-side-effects": true,
      "canonical-log-corrupt": true,
      "forked-history": true,
      "inbound-job-not-recoverable": true,
      "inbound-jobs-unavailable": true,
      "lease-held": true,
      "missing-recovery-anchor": true,
      "missing-run-id": true,
      "no-candidates": true,
      "no-dominant": true,
      "sdk-session-drift": true,
    }
    const keys = [...Object.keys(reasons), "unknown"].sort()
    expect(Object.keys(en.inboundRecovery.refusals).sort()).toEqual(keys)
    expect(Object.keys(zh.inboundRecovery.refusals).sort()).toEqual(keys)
  })

  it("falls back to an unknown reason when the job carries none", () => {
    render(<InboundRecoveryNotice jobs={[job({ recoveryReason: undefined })]} />)
    expect(screen.getByTestId("inbound-recovery-panel")).toBeInTheDocument()
  })
})
