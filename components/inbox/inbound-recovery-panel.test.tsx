/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

let mockRoute = "local"
const mockResolve = jest.fn(async (): Promise<{ changed: boolean; reason?: string }> => ({
  changed: true,
}))
const mockToastInfo = jest.fn()
jest.mock("sonner", () => ({
  toast: { info: (text: string) => mockToastInfo(text), error: jest.fn() },
}))
jest.mock("@/lib/connectors/inbox-writes/use-inbox-write-route", () => ({
  useInboxWriteRoute: () => mockRoute,
}))
jest.mock("@/lib/connectors/inbound-recovery", () => ({
  resolveRemoteRecovery: (...args: unknown[]) => mockResolve(...(args as [])),
}))
const mockContinue = jest.fn(async (_id: string) => ({ resumed: true as const }))
const mockRetry = jest.fn(async (_id: string, _options: { confirmed: boolean }) => true)
const mockDismiss = jest.fn(async (_id: string) => true)
const mockResume = jest.fn(async () => ({ resumed: 1, recoveryRequired: 0 }))

jest.mock("@/lib/db/connector-inbound-jobs", () => ({
  retryConnectorInboundJobFromStart: (id: string, options: { confirmed: boolean }) =>
    mockRetry(id, options),
  dismissConnectorInboundJobRecovery: (id: string) => mockDismiss(id),
}))
jest.mock("@/lib/ai/agent/recovery/reconcile-crashed-runs", () => ({
  resumeCrashedAgentRun: (id: string) => mockContinue(id),
}))
jest.mock("@/lib/connectors/bus", () => ({
  getBus: () => ({ resumeInboundJob: mockResume }),
}))

import en from "@/i18n/messages/en/inbox.json"
import zh from "@/i18n/messages/zh-CN/inbox.json"
import type { ResumeRefusalReason } from "@/lib/ai/agent/recovery/reconcile-crashed-runs"
import { InboundRecoveryNotice, type InboundRecoveryNoticeProps } from "./inbound-recovery-panel"

type Job = InboundRecoveryNoticeProps["jobs"][number]

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: "job-1",
    sourceMessageId: "om-1",
    recoveryReason: "inbound_run_lease_expired",
    executionRunId: "run-1",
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

  it("sends a paired decision to the Host without changing the local mirror", async () => {
    mockRoute = "remote"
    const pending = job()
    render(<InboundRecoveryNotice jobs={[pending]} />)
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    await waitFor(() => expect(mockResolve).toHaveBeenCalledWith(pending, "dismiss"))
    expect(mockDismiss).not.toHaveBeenCalled()
    expect(mockResume).not.toHaveBeenCalled()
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
    await waitFor(() => expect(mockRetry).toHaveBeenCalledWith("job-1", { confirmed: true }))
    await waitFor(() => expect(mockResume).toHaveBeenCalledWith("job-1"))
  })

  it("dismisses without replaying the inbound job", async () => {
    render(<InboundRecoveryNotice jobs={[job()]} />)
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    await waitFor(() => expect(mockDismiss).toHaveBeenCalledWith("job-1"))
    // Dismissing is a local decision — it must not re-run the job's effects.
    expect(mockResume).not.toHaveBeenCalled()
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
    mockDismiss.mockResolvedValueOnce(false)
    render(<InboundRecoveryNotice jobs={[job()]} />)
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    await waitFor(() =>
      expect(mockToastInfo).toHaveBeenCalledWith(
        en.inboundRecovery.refusals["inbound-job-not-recoverable"]
      )
    )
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
