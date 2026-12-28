/**
 * @jest-environment jsdom
 */

import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"
import type { OutboundJobRow } from "@/lib/db/connector-types"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }))
const mockDecide = jest.fn()
jest.mock("@/lib/connectors/inbox-writes", () => ({
  settleUnknownDelivery: (...args: unknown[]) => mockDecide(...args),
}))
let mockReadiness: { route: string; availability: { state: string } }
jest.mock("@/lib/connectors/inbox-writes/use-inbox-write-route", () => ({
  useInboxWriteReadiness: (command: string) => {
    expect(command).toBe("connector_unfinished_resolve")
    return mockReadiness
  },
}))

import { UnknownDeliveryActions, UnknownDeliveryNote } from "./unknown-delivery-actions"

const job = (extra: Partial<OutboundJobRow> = {}) =>
  ({
    id: "j1",
    adapterId: "bot",
    conversationKey: "slack:bot:C1",
    status: "delivery_unknown",
    request: { segments: [] },
    createdAt: 1,
    claimedAt: Date.UTC(2026, 0, 2, 12),
    ...extra,
  }) as unknown as OutboundJobRow

beforeEach(() => {
  jest.clearAllMocks()
  mockReadiness = { route: "local", availability: { state: "available" } }
  mockDecide.mockResolvedValue(true)
})

it.each([
  ["It arrived", "delivered", "Marked as sent"],
  ["Give up", "abandoned", "Left unsent"],
])("%s settles it at once", async (name, decision, done) => {
  render(<UnknownDeliveryActions job={job()} />)
  await userEvent.click(screen.getByRole("button", { name }))
  expect(mockDecide).toHaveBeenCalledWith("j1", decision)
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith(done))
})

it("warns that a repeat may arrive twice before it sends again", async () => {
  render(<UnknownDeliveryActions job={job()} />)
  await userEvent.click(screen.getByRole("button", { name: "Send again" }))
  const dialog = await screen.findByRole("alertdialog")
  expect(dialog).toHaveTextContent("the chat gets the message twice")
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }))
  expect(mockDecide).not.toHaveBeenCalled()

  await userEvent.click(await screen.findByRole("button", { name: "Send again" }))
  const confirm = await screen.findByRole("alertdialog")
  await userEvent.click(
    Array.from(confirm.querySelectorAll("button")).find((b) => b.textContent === "Send again")!
  )
  await waitFor(() => expect(mockDecide).toHaveBeenCalledWith("j1", "resend"))
})

it("says so when somebody else settled it first, or when it could not be saved", async () => {
  mockDecide.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("disk"))
  render(<UnknownDeliveryActions job={job()} />)
  const arrived = screen.getByRole("button", { name: "It arrived" })
  await userEvent.click(arrived)
  await waitFor(() => expect(toast.info).toHaveBeenCalled())
  await userEvent.click(arrived)
  await waitFor(() => expect(toast.error).toHaveBeenCalled())
})

it("offers nothing on another device's copy, or while a provider still decides", () => {
  const { container, rerender } = render(
    <UnknownDeliveryActions job={job({ syncedFromHost: true })} />
  )
  expect(container).toBeEmptyDOMElement()
  rerender(<UnknownDeliveryActions job={job({ pendingReceipt: { id: "r", acceptedAt: 1 } })} />)
  expect(container).toBeEmptyDOMElement()
  // Its review ended without a word: a person may close it, but not repeat it.
  rerender(
    <UnknownDeliveryActions
      job={job({ pendingReceipt: { id: "r", acceptedAt: 1, resolvedAt: 2 } })}
    />
  )
  expect(screen.getByRole("button", { name: "It arrived" })).toBeVisible()
  expect(screen.queryByRole("button", { name: "Send again" })).toBeNull()
})

it("settles a paired Host's message through that Host, while it can be reached (G01)", async () => {
  mockReadiness = { route: "remote", availability: { state: "available" } }
  const mirrored = job({ syncedFromHost: true })
  const { rerender } = render(<UnknownDeliveryActions job={mirrored} />)
  await userEvent.click(screen.getByRole("button", { name: "It arrived" }))
  expect(mockDecide).toHaveBeenCalledWith("j1", "delivered")

  mockReadiness = { route: "remote", availability: { state: "offline" } }
  rerender(<UnknownDeliveryActions job={{ ...mirrored }} />)
  expect(screen.queryByRole("button")).toBeNull()
  expect(document.body).toHaveTextContent(/device the bot runs on/)
})

it("tells what is known: the last attempt, the confirmed parts and what the platform showed", () => {
  const { container, rerender } = render(<UnknownDeliveryNote job={job()} />)
  expect(container).toHaveTextContent("The platform did not say whether it arrived.")
  expect(container).toHaveTextContent(/Last attempt Jan 2, 2026/)
  rerender(
    <UnknownDeliveryNote
      job={job({ platformCheckedAt: Date.UTC(2026, 0, 3, 12), deliveredParts: [{ id: "a" }] })}
    />
  )
  expect(container).toHaveTextContent(/asked at Jan 3, 2026.*does not show this message/)
  expect(container).toHaveTextContent("1 part is confirmed")
})
