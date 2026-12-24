/** @jest-environment jsdom */
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { PeerMessageRow } from "@/lib/db/peer-messages"

import { PeerExchangeList, peerExchangeState } from "./peer-exchange-list"

const toastInfo = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    info: (...args: unknown[]) => toastInfo(...args),
    error: (...args: unknown[]) => toastError(...args),
  },
}))
const mockRespond = jest.fn()
jest.mock("@/lib/execution/run-approvals", () => ({
  respondRunApproval: (...args: unknown[]) => mockRespond(...args),
}))
const mockCancel = jest.fn()
jest.mock("@/lib/bot/peer/requests", () => ({
  cancelPeerRequest: (...args: unknown[]) => mockCancel(...args),
  peerApprovalId: (id: string) => `peer-approval:${id}`,
}))

const row = (patch: Partial<PeerMessageRow> = {}): PeerMessageRow =>
  ({
    id: "m1",
    kind: "request",
    status: "running",
    revision: 1,
    fromKey: "squad:a",
    fromName: "Planners",
    toKey: "bot:b",
    toName: "Reviewer",
    subject: "Review the patch",
    text: "Look for races",
    materials: [{ name: "patch.diff", mimeType: "text/x-diff", bytes: 2048, hash: "h" }],
    createdAt: 1_700_000_000_000,
    ...patch,
  }) as PeerMessageRow

beforeEach(() => {
  for (const mock of [toastInfo, toastError, mockRespond, mockCancel]) mock.mockReset()
  mockCancel.mockResolvedValue(true)
})

it("tells the states a person acts on apart", () => {
  const state = (patch: Partial<PeerMessageRow>) => peerExchangeState(row(patch))
  expect(state({ kind: "notice", status: "stored" })).toBe("delivered")
  expect(state({ kind: "notice", status: "stored", readAt: 1 })).toBe("read")
  expect(state({ status: "awaiting_approval" })).toBe("needsYou")
  for (const status of ["accepted", "approved", "starting"] as const)
    expect(state({ status })).toBe("waiting")
  expect(state({ status: "running" })).toBe("running")
  expect(state({ status: "declined" })).toBe("declined")
})

it("shows nothing at all before the first message", () => {
  const { container } = render(<PeerExchangeList exchanges={[]} />)
  expect(container).toBeEmptyDOMElement()
})

it("opens a request with its materials, the answer and the way to the run", async () => {
  const user = userEvent.setup()
  render(
    <PeerExchangeList
      exchanges={[
        {
          message: row({ status: "completed", targetRunId: "run/1", delegationRunId: "d1" }),
          direction: "out",
          reply: row({
            id: "m1:reply",
            kind: "reply",
            fromName: "Reviewer",
            text: "Two races",
            error: "personal_data",
            materials: [],
          }),
        },
      ]}
    />
  )
  const item = screen.getByTestId("peer-exchange-m1")
  expect(item).toHaveTextContent("Sent to")
  expect(within(item).getByText("Done")).toBeInTheDocument()
  expect(within(item).queryByText("Look for races")).not.toBeInTheDocument()
  expect(within(item).queryByRole("button", { name: "Withdraw" })).not.toBeInTheDocument()

  await user.click(within(item).getByRole("button", { name: /Review the patch/ }))
  expect(within(item).getByText("Look for races")).toBeVisible()
  expect(within(item).getByText("patch.diff")).toBeVisible()
  expect(within(item).getByText("Answer from Reviewer")).toBeVisible()
  expect(within(item).getByText("Two races")).toBeVisible()
  expect(within(item).getByText(/holds personal data and was kept back/)).toBeVisible()
  expect(within(item).getByRole("link", { name: "Open the run" })).toHaveAttribute(
    "href",
    "/agent-runs?run=run%2F1"
  )
})

it("says when the words are gone, and shows a reason it has no words for as it is", async () => {
  const user = userEvent.setup()
  render(
    <PeerExchangeList
      exchanges={[
        {
          message: row({ status: "failed", text: "", contentPurgedAt: 1, error: "exit 137" }),
          direction: "in",
        },
      ]}
    />
  )
  expect(screen.getByTestId("peer-exchange-m1")).toHaveTextContent("Received fromPlanners")
  await user.click(screen.getByRole("button", { name: /Review the patch/ }))
  expect(screen.getByText("The text is no longer kept.")).toBeVisible()
  expect(screen.getByText("exit 137")).toBeVisible()
  expect(screen.queryByRole("link")).not.toBeInTheDocument()
})

it("answers a waiting request in place", async () => {
  const user = userEvent.setup()
  mockRespond.mockResolvedValueOnce({ ok: true, status: "approved" })
  render(
    <PeerExchangeList
      exchanges={[{ message: row({ status: "awaiting_approval" }), direction: "out" }]}
    />
  )
  await user.click(screen.getByRole("button", { name: "Let it start" }))
  expect(mockRespond).toHaveBeenCalledWith({
    interruptId: "peer-approval:m1",
    decision: "approve",
    callerDeviceId: "local-peer-messages",
  })
  expect(toastInfo).not.toHaveBeenCalled()

  mockRespond.mockResolvedValueOnce({ ok: false, reason: "gone" })
  await user.click(screen.getByRole("button", { name: "Decline" }))
  await waitFor(() => expect(toastInfo).toHaveBeenCalledWith("This was already settled."))

  mockRespond.mockRejectedValueOnce(new Error("db"))
  await user.click(screen.getByRole("button", { name: "Decline" }))
  await waitFor(() => expect(toastError).toHaveBeenCalledWith("That did not work. Try again."))
})

it("withdraws a request that waits and stops one that runs", async () => {
  const user = userEvent.setup()
  const { rerender } = render(
    <PeerExchangeList exchanges={[{ message: row({ status: "approved" }), direction: "out" }]} />
  )
  await user.click(screen.getByRole("button", { name: "Withdraw" }))
  expect(mockCancel).toHaveBeenCalledWith("m1", "cancelled_by_person")
  rerender(<PeerExchangeList exchanges={[{ message: row(), direction: "out" }]} />)
  await user.click(screen.getByRole("button", { name: "Stop" }))
  expect(mockCancel).toHaveBeenCalledTimes(2)
})
