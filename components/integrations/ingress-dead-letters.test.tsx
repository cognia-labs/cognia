/** @jest-environment jsdom */

import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import type { IngressDeadLetter, IngressDeadLetterPage } from "@/lib/integrations/ingress-client"
import { IngressDeadLetters } from "./ingress-dead-letters"

const mockList = jest.fn()
const mockRetry = jest.fn()
jest.mock("@/lib/integrations/ingress-client", () => ({
  listIntegrationIngressDeadletterPage: (...args: unknown[]) => mockList(...args),
  retryIntegrationIngressDeadletter: (...args: unknown[]) => mockRetry(...args),
}))

const account = (id: string) =>
  ({
    id,
    pluginId: "example-delivery",
    ingressEndpoint: { routeId: `route-${id}` },
  }) as unknown as IntegrationAccountRow

const letter = (deliveryId: string, over: Partial<IngressDeadLetter> = {}): IngressDeadLetter => ({
  routeId: "route-one",
  deliveryId,
  receivedAt: "2026-12-26T00:00:00.000Z",
  attempts: 5,
  reason: "attemptsExhausted",
  failedAt: Date.UTC(2026, 11, 26),
  expiresAt: Date.UTC(2027, 0, 25),
  ...over,
})

const pageOf = (
  items: IngressDeadLetter[],
  over: Partial<IngressDeadLetterPage> = {}
): IngressDeadLetterPage => ({ items, total: items.length, waiting: 0, ...over })

beforeEach(() => {
  mockList.mockReset().mockResolvedValue(pageOf([]))
  mockRetry.mockReset().mockResolvedValue("requeued")
})

it("reads nothing and names no result while no account is selected", () => {
  render(<IngressDeadLetters />)
  expect(screen.getByText(/Select an account above/)).toBeInTheDocument()
  expect(screen.queryByText("No failed deliveries.")).not.toBeInTheDocument()
  expect(screen.getByText(/kept for 30 days, and at most the newest 1,000/)).toBeInTheDocument()
  expect(mockList).not.toHaveBeenCalled()
})

it("never shows one account's answer under another account", async () => {
  const answers = new Map<string, (page: IngressDeadLetterPage) => void>()
  mockList.mockImplementation(
    (_plugin: string, id: string) =>
      new Promise<IngressDeadLetterPage>((resolve) => answers.set(id, resolve))
  )
  const { rerender } = render(<IngressDeadLetters account={account("one")} />)
  rerender(<IngressDeadLetters account={account("two")} />)
  await act(async () => answers.get("two")!(pageOf([letter("of-two")])))
  await act(async () => answers.get("one")!(pageOf([letter("of-one")])))
  expect(screen.getByText("of-two")).toBeInTheDocument()
  expect(screen.queryByText("of-one")).not.toBeInTheDocument()

  rerender(<IngressDeadLetters />)
  expect(screen.queryByText("of-two")).not.toBeInTheDocument()
})

it("shows the next page below the first", async () => {
  mockList.mockImplementation(async (_plugin, _id, { pageToken }) =>
    pageToken ? pageOf([letter("older")]) : pageOf([letter("newer")], { nextPageToken: "next" })
  )
  render(<IngressDeadLetters account={account("one")} />)
  await userEvent.click(await screen.findByRole("button", { name: "Show more" }))
  await screen.findByText("older")
  expect(screen.getByText("newer")).toBeInTheDocument()
  expect(mockList).toHaveBeenLastCalledWith("example-delivery", "one", {
    pageSize: 20,
    pageToken: "next",
  })
  expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument()
})

it("says why a delivery failed and offers no retry when its content is gone", async () => {
  mockList.mockResolvedValue(
    pageOf([letter("kept", { eventType: "push" }), letter("lost", { reason: "bodyMissing" })], {
      waiting: 4,
    })
  )
  render(<IngressDeadLetters account={account("one")} />)
  const kept = (await screen.findByText("push · kept")).closest("li")!
  expect(kept).toHaveTextContent("after 5 attempts")
  expect(within(kept).getByRole("button", { name: "Requeue kept" })).toBeEnabled()
  const lost = screen.getByText("lost").closest("li")!
  expect(lost).toHaveTextContent("Only the service can send it again")
  expect(within(lost).queryByRole("button")).not.toBeInTheDocument()
  expect(screen.getByText("4 events wait to be handled.")).toBeInTheDocument()
})

it("keeps a delivery the full queue refused, and says so", async () => {
  mockList.mockResolvedValue(pageOf([letter("kept")]))
  mockRetry.mockResolvedValue("queueFull")
  render(<IngressDeadLetters account={account("one")} />)
  await userEvent.click(await screen.findByRole("button", { name: "Requeue kept" }))
  expect(await screen.findByRole("status")).toHaveTextContent("The queue is full")
  expect(mockRetry).toHaveBeenCalledWith("example-delivery", "one", "route-one", "kept")
  await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2))
  expect(screen.getByText("kept")).toBeInTheDocument()
})

it("does not call an unreadable list empty", async () => {
  mockList.mockRejectedValue(new Error("the queue is locked"))
  render(<IngressDeadLetters account={account("one")} />)
  expect(await screen.findByRole("alert")).toHaveTextContent("could not be read")
  expect(screen.queryByText("No failed deliveries.")).not.toBeInTheDocument()
})
