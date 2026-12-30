/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const toastSuccess = jest.fn()
const toastError = jest.fn()
const toastInfo = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
    info: (...a: unknown[]) => toastInfo(...a),
  },
}))

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) => {
    if (key === "heading") return `${vars?.count as number} waiting`
    return key
  },
}))

const mockCall = jest.fn()
const subscriptions = new Map<string, (payload: unknown) => void>()
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: {
    call: (...a: unknown[]) => mockCall(...a),
    subscribe: (event: string, handler: (payload: unknown) => void) => {
      subscriptions.set(event, handler)
      return () => subscriptions.delete(event)
    },
  },
}))

let mockConnection: string | null = null
jest.mock("@/hooks/companion/use-connection-state", () => ({
  useConnectionState: () => mockConnection,
}))

import { PendingApprovalsCard } from "./pending-approvals-card"

const approval = {
  approvalId: "apr_1",
  runId: "run_1",
  workflowId: "wf_1",
  stepId: "n_gate",
  title: "Deploy v2?",
  message: "Production release",
  requestedAt: 1_000,
}

beforeEach(() => {
  jest.clearAllMocks()
  mockConnection = null
  Element.prototype.scrollIntoView = jest.fn()
  subscriptions.clear()
  mockCall.mockImplementation(async (name: string) =>
    name === "workflow_approval_list" ? { approvals: [approval] } : { ok: true }
  )
})

describe("<PendingApprovalsCard />", () => {
  it("withdraws an approval at its deadline while the page stays open (B02)", async () => {
    jest.useFakeTimers({ now: 10_000 })
    try {
      mockCall.mockImplementation(async (name: string) =>
        name === "workflow_approval_list"
          ? {
              approvals: [
                { ...approval, timeoutAt: 15_000 },
                { ...approval, approvalId: "apr_2", title: "No deadline" },
              ],
            }
          : { ok: true }
      )
      render(<PendingApprovalsCard />)
      await jest.advanceTimersByTimeAsync(1)
      expect(screen.getByText("Deploy v2?")).toBeInTheDocument()
      expect(screen.getByText("2 waiting")).toBeInTheDocument()
      await jest.advanceTimersByTimeAsync(5_000)
      expect(screen.queryByTestId("approve-apr_1")).toBeNull()
      expect(screen.getByTestId("approve-apr_2")).toBeInTheDocument()
      expect(screen.getByText("1 waiting")).toBeInTheDocument()
    } finally {
      jest.useRealTimers()
    }
  })

  it("renders nothing when no approvals are pending", async () => {
    mockCall.mockResolvedValue({ approvals: [] })
    const { container } = render(<PendingApprovalsCard />)
    await waitFor(() => expect(mockCall).toHaveBeenCalledWith("workflow_approval_list", {}))
    expect(container.querySelector("[data-testid=pending-approvals-card]")).toBeNull()
  })

  it("shows the entire message in a keyboard-scrollable region before a decision", async () => {
    const message = "diff --git a/example b/example\n  original\n".repeat(4000) + "END OF DIFF"
    mockCall.mockResolvedValue({ approvals: [{ ...approval, message }] })
    render(<PendingApprovalsCard />)
    await screen.findByText(approval.title)
    const review = screen.queryByRole("region", { name: approval.title })
    expect(review).toHaveAttribute("tabindex", "0")
    expect(review).toHaveClass("overflow-auto", "whitespace-pre-wrap")
    expect(review?.textContent).toBe(message)
  })

  it("lists pending approvals with title and message", async () => {
    render(<PendingApprovalsCard />)
    expect(await screen.findByText("Deploy v2?")).toBeInTheDocument()
    expect(screen.getByText("Production release")).toBeInTheDocument()
    expect(screen.getByText("1 waiting")).toBeInTheDocument()
  })

  it("approves via the control RPC and removes the row", async () => {
    const user = userEvent.setup()
    render(<PendingApprovalsCard />)
    await screen.findByText("Deploy v2?")
    await user.click(screen.getByTestId("approve-apr_1"))
    await waitFor(() =>
      expect(mockCall).toHaveBeenCalledWith("workflow_approval_respond", {
        approvalId: "apr_1",
        decision: "approved",
      })
    )
    expect(toastSuccess).toHaveBeenCalledWith("approvedToast")
    await waitFor(() => expect(screen.queryByText("Deploy v2?")).toBeNull())
  })

  it("shows the gone toast and reloads when the approval already resolved", async () => {
    const user = userEvent.setup()
    mockCall.mockImplementation(async (name: string) =>
      name === "workflow_approval_list"
        ? { approvals: [approval] }
        : { ok: false, reason: "not-found" }
    )
    render(<PendingApprovalsCard />)
    await screen.findByText("Deploy v2?")
    await user.click(screen.getByTestId("reject-apr_1"))
    await waitFor(() => expect(toastInfo).toHaveBeenCalledWith("goneToast"))
  })

  it("surfaces transport failures as an error toast", async () => {
    const user = userEvent.setup()
    mockCall.mockImplementation(async (name: string) => {
      if (name === "workflow_approval_list") return { approvals: [approval] }
      throw new Error("offline")
    })
    render(<PendingApprovalsCard />)
    await screen.findByText("Deploy v2?")
    await user.click(screen.getByTestId("approve-apr_1"))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("respondFailedToast"))
  })

  it("reloads when an approval lifecycle frame arrives", async () => {
    render(<PendingApprovalsCard />)
    await screen.findByText("Deploy v2?")
    expect(subscriptions.has("workflow://approval-request")).toBe(true)
    mockCall.mockResolvedValue({ approvals: [] })
    subscriptions.get("workflow://approval-resolved")?.({})
    await waitFor(() => expect(screen.queryByText("Deploy v2?")).toBeNull())
  })
})

describe("the approval a tapped notification was about", () => {
  const other = { ...approval, approvalId: "apr_2", title: "Older gate" }

  it("comes first, marked and in view", async () => {
    mockCall.mockResolvedValue({ approvals: [other, approval] })
    render(<PendingApprovalsCard linkedId="apr_1" />)
    const tapped = await screen.findByTestId("approval-apr_1")
    expect(screen.getAllByRole("listitem")[0]).toBe(tapped)
    expect(within(tapped).getByText("linked")).toBeInTheDocument()
    expect(screen.getAllByText("linked")).toHaveLength(1)
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it("says so when it is no longer waiting, next to the ones that are", async () => {
    mockCall.mockResolvedValue({ approvals: [other] })
    const view = render(<PendingApprovalsCard linkedId="apr_1" />)
    expect(view.container).toBeEmptyDOMElement()
    expect(await screen.findByRole("status")).toHaveTextContent("linkedSettled")
    expect(screen.getByText("Older gate")).toBeInTheDocument()

    mockCall.mockResolvedValue({ approvals: [] })
    subscriptions.get("workflow://approval-resolved")?.({})
    await waitFor(() => expect(screen.queryByText("Older gate")).toBeNull())
    expect(screen.getByRole("status")).toHaveTextContent("linkedSettled")
  })

  it("does not call it settled when the list could not be read, and retries", async () => {
    mockCall.mockRejectedValue(new Error("offline"))
    render(<PendingApprovalsCard linkedId="apr_1" />)
    expect(await screen.findByRole("status")).toHaveTextContent("linkedUnread")
    mockCall.mockResolvedValue({ approvals: [approval] })
    await userEvent.setup().click(screen.getByRole("button", { name: "retry" }))
    expect(await screen.findByText("Deploy v2?")).toBeInTheDocument()
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("reads the list again once the Host link is up", async () => {
    mockCall.mockRejectedValue(new Error("offline"))
    const view = render(<PendingApprovalsCard linkedId="apr_1" />)
    await screen.findByRole("status")
    mockCall.mockResolvedValue({ approvals: [approval] })
    mockConnection = "connected"
    view.rerender(<PendingApprovalsCard linkedId="apr_1" />)
    expect(await screen.findByText("Deploy v2?")).toBeInTheDocument()
  })

  it("ignores a failure that arrives after a newer read", async () => {
    let fail!: (error: Error) => void
    mockCall
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)))
      .mockResolvedValue({ approvals: [] })
    render(<PendingApprovalsCard linkedId="apr_1" />)
    await waitFor(() => expect(mockCall).toHaveBeenCalledTimes(1))
    subscriptions.get("workflow://approval-resolved")?.({})
    expect(await screen.findByRole("status")).toHaveTextContent("linkedSettled")
    await act(async () => fail(new Error("timeout")))
    expect(screen.getByRole("status")).toHaveTextContent("linkedSettled")
  })

  it("leaves without a notice once it is answered here", async () => {
    let approvals = [approval]
    mockCall.mockImplementation(async (name: string) => {
      if (name === "workflow_approval_list") return { approvals }
      approvals = []
      return { ok: true }
    })
    const view = render(<PendingApprovalsCard linkedId="apr_1" />)
    await userEvent.setup().click(await screen.findByTestId("approve-apr_1"))
    await waitFor(() => expect(view.container).toBeEmptyDOMElement())
    const reads = mockCall.mock.calls.length
    subscriptions.get("workflow://approval-resolved")?.({})
    await waitFor(() => expect(mockCall.mock.calls.length).toBeGreaterThan(reads))
    expect(view.container).toBeEmptyDOMElement()
  })
})
