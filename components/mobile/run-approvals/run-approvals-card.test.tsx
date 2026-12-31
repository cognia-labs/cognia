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

import { RUN_APPROVAL_EVENT_CHANNELS, RunApprovalsCard } from "./run-approvals-card"

const toolApproval = {
  interruptId: "tool-interrupt:r1:q1",
  runId: "r1",
  type: "tool_approval",
  title: "Approve im_send (outbound message)",
  runTitle: "Scheduled task: Digest",
  runKind: "agent-turn",
  toolName: "im_send",
  permissionClass: "outbound",
  createdAt: 1,
  expiresAt: 2_000_000_000_000,
}

const peerApproval = {
  interruptId: "p1",
  runId: "execution:delegation:peer:m1",
  type: "delegation_approval",
  title: "Planners → Reviewer: Review",
  runTitle: "Review",
  runKind: "delegation",
  message: "Look for races",
  detail: { from: "Planners", to: "Reviewer", materials: [{ name: "patch.diff", bytes: 12 }] },
  createdAt: 1,
  expiresAt: 2_000_000_000_000,
}

const botApproval = {
  interruptId: "b1",
  runId: "bot-run",
  type: "bot_approval",
  title: "Publish release notes",
  runTitle: "Bot: Release notes",
  runKind: "bot",
  message: "Post to #releases?",
  risk: "high",
  detail: { channel: "#releases" },
  createdAt: 2,
  expiresAt: 2_000_000_000_000,
}

function listReturns(approvals: unknown[]) {
  mockCall.mockImplementation(async (name: string) =>
    name === "execution_run_approval_list" ? { items: approvals } : { ok: true, status: "approved" }
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  mockConnection = null
  Element.prototype.scrollIntoView = jest.fn()
  subscriptions.clear()
  listReturns([toolApproval, botApproval])
})

describe("<RunApprovalsCard />", () => {
  it("renders nothing while nothing waits", async () => {
    listReturns([])
    const { container } = render(<RunApprovalsCard />)
    await waitFor(() => expect(mockCall).toHaveBeenCalledWith("execution_run_approval_list", {}))
    expect(container).toBeEmptyDOMElement()
  })

  it("shows a tool request by its class and a Bot step with its proposal and risk", async () => {
    render(<RunApprovalsCard />)
    expect(await screen.findByText("2 waiting")).toBeInTheDocument()
    const tool = screen.getByTestId("run-approval-tool-interrupt:r1:q1")
    expect(tool).toHaveTextContent("class.outbound")
    expect(tool).toHaveTextContent("Approve im_send (outbound message)")
    expect(tool).toHaveTextContent("Scheduled task: Digest")
    const bot = screen.getByTestId("run-approval-b1")
    expect(bot).toHaveTextContent("kind.bot")
    expect(bot).toHaveTextContent("risk.high")
    expect(bot).toHaveTextContent("Post to #releases?")
    expect(screen.getByTestId("run-approval-detail-b1")).toHaveTextContent('"channel": "#releases"')
  })

  it("shows a request between two agents in its own words, not as raw data (ADR-0278)", async () => {
    listReturns([peerApproval])
    render(<RunApprovalsCard />)
    const card = await screen.findByTestId("run-approval-p1")
    expect(card).toHaveTextContent("kind.peer")
    expect(card).toHaveTextContent("Planners → Reviewer: Review")
    expect(card).toHaveTextContent("Look for races")
    expect(card).toHaveTextContent("peerRequest.materials")
    expect(screen.queryByTestId("run-approval-detail-p1")).not.toBeInTheDocument()
  })

  it("walks every page the host issues", async () => {
    mockCall.mockImplementation(async (name: string, args: { pageToken?: string }) => {
      if (name !== "execution_run_approval_list") return { ok: true, status: "approved" }
      return args.pageToken === "ra:1"
        ? { items: [botApproval] }
        : { items: [toolApproval], nextPageToken: "ra:1" }
    })
    render(<RunApprovalsCard />)
    expect(await screen.findByText("2 waiting")).toBeInTheDocument()
    expect(mockCall).toHaveBeenCalledWith("execution_run_approval_list", { pageToken: "ra:1" })
  })

  it("shows nothing for an answer that is not a page", async () => {
    mockCall.mockResolvedValue({ approvals: [toolApproval] })
    const { container } = render(<RunApprovalsCard />)
    await waitFor(() => expect(mockCall).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it("says when a proposal is too large to show", async () => {
    listReturns([{ ...botApproval, detail: undefined, detailTruncated: true }])
    render(<RunApprovalsCard />)
    expect(await screen.findByText("detailTruncated")).toBeInTheDocument()
    expect(screen.queryByTestId("run-approval-detail-b1")).not.toBeInTheDocument()
  })

  it("approves through the respond command and drops the answered row", async () => {
    const user = userEvent.setup()
    render(<RunApprovalsCard />)
    await user.click(await screen.findByTestId("run-approval-approve-tool-interrupt:r1:q1"))
    expect(mockCall).toHaveBeenCalledWith("execution_run_approval_respond", {
      interruptId: "tool-interrupt:r1:q1",
      decision: "approve",
    })
    await waitFor(() =>
      expect(screen.queryByTestId("run-approval-tool-interrupt:r1:q1")).not.toBeInTheDocument()
    )
    expect(toastSuccess).toHaveBeenCalledWith("approvedToast")
  })

  describe("a parked outbound request (ADR-0239)", () => {
    const chat = { kind: "conversation", channel: "bot-a", recipient: "conv:lark:bot-a:oc_1" }

    it("names the recipients and allows them for the request", async () => {
      const user = userEvent.setup()
      listReturns([{ ...toolApproval, outbound: { recipients: [chat], allowForRequest: true } }])
      render(<RunApprovalsCard />)
      const row = await screen.findByTestId("run-approval-tool-interrupt:r1:q1")
      expect(row.querySelectorAll('[data-testid="outbound-recipient"]')).toHaveLength(1)
      expect(screen.getByTestId("outbound-deny-fences")).toBeInTheDocument()
      await user.click(screen.getByTestId("run-approval-allow-request-tool-interrupt:r1:q1"))
      expect(mockCall).toHaveBeenCalledWith("execution_run_approval_respond", {
        interruptId: "tool-interrupt:r1:q1",
        decision: "approve",
        forRequest: true,
      })
    })

    it("names a GitHub write's repository and PR (ADR-0239 phase 2)", async () => {
      const repository = {
        kind: "repository",
        channel: "github",
        recipient: "github:github.com/acme/web",
        thread: "12",
      }
      listReturns([
        { ...toolApproval, outbound: { recipients: [repository], allowForRequest: true } },
      ])
      render(<RunApprovalsCard />)
      const row = await screen.findByTestId("run-approval-tool-interrupt:r1:q1")
      const recipient = row.querySelector('[data-testid="outbound-recipient"]')
      // This suite renders translation keys: the PR form of a repository line.
      expect(recipient).toHaveTextContent("recipientRepositoryThread")
      expect(
        screen.getByTestId("run-approval-allow-request-tool-interrupt:r1:q1")
      ).toBeInTheDocument()
    })

    it("offers only this call when the host says a recipient cannot be named", async () => {
      listReturns([{ ...toolApproval, outbound: { recipients: [chat], allowForRequest: false } }])
      render(<RunApprovalsCard />)
      await screen.findByTestId("run-approval-tool-interrupt:r1:q1")
      expect(
        screen.queryByTestId("run-approval-allow-request-tool-interrupt:r1:q1")
      ).not.toBeInTheDocument()
      expect(screen.getByTestId("run-approval-approve-tool-interrupt:r1:q1")).toBeInTheDocument()
    })

    it("shows no recipients for a request that is not outbound", async () => {
      render(<RunApprovalsCard />)
      await screen.findByTestId("run-approval-tool-interrupt:r1:q1")
      expect(screen.queryByTestId("outbound-recipients")).not.toBeInTheDocument()
    })
  })

  it("denies, and says so", async () => {
    mockCall.mockImplementation(async (name: string) =>
      name === "execution_run_approval_list"
        ? { items: [botApproval] }
        : { ok: true, status: "denied" }
    )
    const user = userEvent.setup()
    render(<RunApprovalsCard />)
    await user.click(await screen.findByTestId("run-approval-deny-b1"))
    expect(mockCall).toHaveBeenCalledWith("execution_run_approval_respond", {
      interruptId: "b1",
      decision: "deny",
    })
    expect(toastSuccess).toHaveBeenCalledWith("deniedToast")
  })

  it("reloads when the approval was already answered or expired", async () => {
    mockCall.mockImplementation(async (name: string) =>
      name === "execution_run_approval_list"
        ? { items: [botApproval] }
        : { ok: false, reason: "gone" }
    )
    const user = userEvent.setup()
    render(<RunApprovalsCard />)
    await user.click(await screen.findByTestId("run-approval-approve-b1"))
    await waitFor(() => expect(toastInfo).toHaveBeenCalledWith("goneToast"))
    expect(mockCall.mock.calls.filter(([n]) => n === "execution_run_approval_list")).toHaveLength(2)
  })

  it("names the host's refusal and survives an unreachable host", async () => {
    mockCall.mockImplementation(async (name: string) =>
      name === "execution_run_approval_list"
        ? { items: [botApproval] }
        : { ok: false, reason: "revision_conflict" }
    )
    const user = userEvent.setup()
    render(<RunApprovalsCard />)
    await user.click(await screen.findByTestId("run-approval-approve-b1"))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("refusedToast", {
        description: "revision_conflict",
      })
    )

    mockCall.mockImplementation(async (name: string) => {
      if (name === "execution_run_approval_list") return { items: [botApproval] }
      throw new Error("offline")
    })
    await user.click(screen.getByTestId("run-approval-deny-b1"))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("respondFailedToast"))
    expect(screen.getByTestId("run-approval-b1")).toBeInTheDocument()
  })

  it("reloads on either live channel and unsubscribes on unmount", async () => {
    const { unmount } = render(<RunApprovalsCard />)
    await screen.findByText("2 waiting")
    expect([...subscriptions.keys()].sort()).toEqual([...RUN_APPROVAL_EVENT_CHANNELS].sort())
    listReturns([botApproval])
    await act(async () => {
      subscriptions.get("run://approval-resolved")?.({ interruptId: toolApproval.interruptId })
    })
    await waitFor(() =>
      expect(screen.queryByTestId("run-approval-tool-interrupt:r1:q1")).not.toBeInTheDocument()
    )
    unmount()
    expect(subscriptions.size).toBe(0)
  })
})

// D06
describe("answering several", () => {
  const answers = () => {
    const pending = new Map<string, (value: unknown) => void>()
    mockCall.mockImplementation((name: string, args: { interruptId: string }) =>
      name === "execution_run_approval_list"
        ? Promise.resolve({ items: [toolApproval, botApproval] })
        : new Promise((resolve) => pending.set(args.interruptId, resolve))
    )
    return pending
  }
  const responses = () =>
    mockCall.mock.calls.filter(([name]) => name === "execution_run_approval_respond").length

  it("sends one answer for each at a time, and the others do not wait for it", async () => {
    const user = userEvent.setup()
    const pending = answers()
    render(<RunApprovalsCard />)
    const first = await screen.findByTestId("run-approval-approve-tool-interrupt:r1:q1")
    await user.click(first)
    await user.click(screen.getByTestId("run-approval-approve-b1"))
    expect(responses()).toBe(2)
    expect(first).toBeDisabled()
    expect(screen.getByTestId("run-approval-deny-tool-interrupt:r1:q1")).toBeDisabled()
    await act(async () => pending.get("b1")!({ ok: true, status: "approved" }))
    expect(first).toBeDisabled()
  })

  it("does not bring back an answered one with a list that was read before", async () => {
    const user = userEvent.setup()
    render(<RunApprovalsCard />)
    const approve = await screen.findByTestId("run-approval-approve-b1")
    let late!: (value: unknown) => void
    mockCall.mockImplementation((name: string) =>
      name === "execution_run_approval_list"
        ? new Promise((resolve) => (late = resolve))
        : Promise.resolve({ ok: true, status: "approved" })
    )
    act(() => subscriptions.get(RUN_APPROVAL_EVENT_CHANNELS[0])?.({}))
    await user.click(approve)
    await waitFor(() => expect(screen.queryByTestId("run-approval-b1")).toBeNull())
    await act(async () => late({ items: [toolApproval, botApproval] }))
    expect(screen.getByText("1 waiting")).toBeInTheDocument()
    expect(screen.queryByTestId("run-approval-b1")).toBeNull()
  })
})

// D01: the 201st approval waited unseen, and a tap on its notification said it was settled.
describe("more approvals than the card holds", () => {
  const many = (from: number, n: number) =>
    Array.from({ length: n }, (_, i) => ({ ...toolApproval, interruptId: `t${from + i}` }))
  const host = (lookup: (id: string) => unknown) =>
    mockCall.mockImplementation(
      async (name: string, args: { pageToken?: string; interruptId?: string }) => {
        if (name !== "execution_run_approval_list") return { ok: true, status: "approved" }
        if (args.interruptId) return lookup(args.interruptId)
        return args.pageToken
          ? { items: many(200, 1) }
          : { items: many(0, 200), nextPageToken: "ra:1:t199" }
      }
    )

  it("says that there are more, and shows the one a notification was about", async () => {
    host((id) => ({ items: [{ ...toolApproval, interruptId: id }] }))
    render(<RunApprovalsCard linkedId="t200" />)
    expect(await screen.findByTestId("run-approval-t200")).toHaveTextContent("linked")
    expect(screen.getByRole("status")).toHaveTextContent("more")
  })

  it("does not call it settled when the Host cannot look it up", async () => {
    host(() => {
      throw new Error("unknown field")
    })
    render(<RunApprovalsCard linkedId="t200" />)
    expect(await screen.findByText("linkedUnread")).toBeInTheDocument()
    expect(screen.getByTestId("run-approval-t0")).toBeInTheDocument()
  })

  it("reads on once some are answered", async () => {
    host(() => ({ items: [] }))
    render(<RunApprovalsCard />)
    const approve = await screen.findByTestId("run-approval-approve-t0")
    const lists = () =>
      mockCall.mock.calls.filter(([name]) => name === "execution_run_approval_list").length
    const before = lists()
    await userEvent.setup().click(approve)
    await waitFor(() => expect(lists()).toBeGreaterThan(before))
  })
})

describe("the approval a tapped notification was about", () => {
  it("comes first, marked and in view", async () => {
    render(<RunApprovalsCard linkedId="b1" />)
    const tapped = await screen.findByTestId("run-approval-b1")
    expect(screen.getAllByRole("listitem")[0]).toBe(tapped)
    expect(within(tapped).getByText("linked")).toBeInTheDocument()
    expect(screen.getAllByText("linked")).toHaveLength(1)
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it("says so when it no longer waits", async () => {
    listReturns([toolApproval])
    const view = render(<RunApprovalsCard linkedId="b1" />)
    expect(view.container).toBeEmptyDOMElement()
    expect(await screen.findByRole("status")).toHaveTextContent("linkedSettled")
    expect(screen.getByText("1 waiting")).toBeInTheDocument()

    listReturns([])
    act(() => subscriptions.get(RUN_APPROVAL_EVENT_CHANNELS[1])?.({}))
    await waitFor(() => expect(screen.queryByText("1 waiting")).toBeNull())
    expect(screen.getByRole("status")).toHaveTextContent("linkedSettled")
  })

  it("does not call it settled when the list could not be read, and reads it once the Host link is up", async () => {
    mockCall.mockRejectedValue(new Error("offline"))
    const view = render(<RunApprovalsCard linkedId="b1" />)
    expect(await screen.findByRole("status")).toHaveTextContent("linkedUnread")
    expect(screen.getByRole("button", { name: "retry" })).toBeInTheDocument()
    listReturns([botApproval])
    mockConnection = "connected"
    view.rerender(<RunApprovalsCard linkedId="b1" />)
    expect(await screen.findByTestId("run-approval-b1")).toBeInTheDocument()
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("ignores a failure that arrives after a newer read", async () => {
    let fail!: (error: Error) => void
    mockCall
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)))
      .mockResolvedValue({ items: [] })
    render(<RunApprovalsCard linkedId="b1" />)
    await waitFor(() => expect(mockCall).toHaveBeenCalledTimes(1))
    act(() => subscriptions.get(RUN_APPROVAL_EVENT_CHANNELS[0])?.({}))
    expect(await screen.findByRole("status")).toHaveTextContent("linkedSettled")
    await act(async () => fail(new Error("timeout")))
    expect(screen.getByRole("status")).toHaveTextContent("linkedSettled")
  })

  it("leaves without a notice once it is answered here", async () => {
    let items: unknown[] = [botApproval]
    mockCall.mockImplementation(async (name: string) => {
      if (name === "execution_run_approval_list") return { items }
      items = []
      return { ok: true, status: "approved" }
    })
    const view = render(<RunApprovalsCard linkedId="b1" />)
    await userEvent.setup().click(await screen.findByTestId("run-approval-approve-b1"))
    await waitFor(() => expect(view.container).toBeEmptyDOMElement())
  })
})
