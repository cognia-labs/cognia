/** @jest-environment jsdom */

import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import type { IntegrationAccountRemovalImpact } from "@/lib/integrations/account-removal"
import { IntegrationAccountRemovalDialog } from "./account-removal-dialog"

const mockImpact = jest.fn()
const mockDelete = jest.fn()
jest.mock("@/lib/integrations/account-removal", () => ({
  readIntegrationAccountRemovalImpact: (...args: unknown[]) => mockImpact(...args),
}))
jest.mock("@/lib/integrations/ingress-client", () => ({
  deleteIntegrationAccount: (...args: unknown[]) => mockDelete(...args),
}))

const account = {
  id: "mine",
  pluginId: "example-delivery",
  label: "Work",
} as unknown as IntegrationAccountRow

const impact = (
  over: Partial<IntegrationAccountRemovalImpact> = {}
): IntegrationAccountRemovalImpact => ({
  events: { waiting: 0, deadLetters: 0 },
  sharedAddress: false,
  webhook: false,
  runningActions: 0,
  unstartedActions: 0,
  unknownWrites: 0,
  ...over,
})

const onClose = jest.fn()
const onPause = jest.fn()
const open = (pausable = true, accounts = [account]) =>
  render(
    <IntegrationAccountRemovalDialog
      accounts={accounts}
      onClose={onClose}
      onPause={pausable ? onPause : undefined}
    />
  )

beforeEach(() => {
  jest.clearAllMocks()
  mockImpact.mockResolvedValue(impact())
  mockDelete.mockResolvedValue(true)
})

it("shows everything that ends with the account before it can be removed", async () => {
  let answer!: (value: IntegrationAccountRemovalImpact) => void
  mockImpact.mockReturnValue(new Promise((resolve) => (answer = resolve)))
  open()
  expect(screen.getByRole("alertdialog", { name: "Remove Work?" })).toBeInTheDocument()
  expect(screen.getByRole("status")).toHaveTextContent("Checking what this account still holds")
  expect(screen.getByRole("button", { name: "Remove account" })).toBeDisabled()

  answer(
    impact({
      events: { waiting: 12, deadLetters: 5 },
      webhook: true,
      runningActions: 4,
      unstartedActions: 2,
      unknownWrites: 3,
    })
  )
  await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(5))
  const facts = screen.getAllByRole("listitem").map((item) => item.textContent)
  expect(facts).toEqual([
    "12 events wait to be handled, and 5 failed deliveries are kept for another try. They are deleted with the account.",
    "4 actions are running now. Cognia stops working on them, but what already reached the service stays there.",
    "2 actions have not started and will be cancelled.",
    "3 writes have an unknown outcome. They stay in the list of jobs, so you can check the service.",
    "The webhook at the service is not removed. Delete it there too, or the service keeps sending events here.",
  ])

  await userEvent.click(screen.getByRole("button", { name: "Remove account" }))
  expect(mockDelete).toHaveBeenCalledWith("example-delivery", "mine")
  await waitFor(() => expect(onClose).toHaveBeenCalled())
})

it("keeps the events and the webhook another account still uses", async () => {
  mockImpact.mockResolvedValue(
    impact({ events: { waiting: 1, deadLetters: 0 }, sharedAddress: true, webhook: true })
  )
  open()
  const facts = await screen.findAllByRole("listitem")
  expect(facts).toHaveLength(1)
  expect(facts[0]).toHaveTextContent("They stay, because another account receives")
})

it("does not report a queue it could not read as empty", async () => {
  mockImpact.mockResolvedValue(impact({ events: undefined }))
  open()
  expect(await screen.findByRole("listitem")).toHaveTextContent("could not be counted")
})

it("removes nothing when the person cancels or pauses", async () => {
  open()
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }))
  expect(onClose).toHaveBeenCalledTimes(1)
  await userEvent.click(screen.getByRole("button", { name: "Pause instead" }))
  expect(onPause).toHaveBeenCalledTimes(1)
  expect(mockDelete).not.toHaveBeenCalled()
})

it("does not offer to pause an account that is paused", async () => {
  open(false)
  await screen.findByRole("listitem")
  expect(screen.queryByRole("button", { name: "Pause instead" })).not.toBeInTheDocument()
})

it("stays open and says so when the removal could not be recorded", async () => {
  mockDelete.mockRejectedValue(new Error("the disk is full"))
  open()
  await screen.findByRole("listitem")
  await userEvent.click(screen.getByRole("button", { name: "Remove account" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("could not be removed")
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.getByRole("button", { name: "Remove account" })).toBeEnabled()
})

it("removes every stored account behind the one the person sees", async () => {
  const other = { ...account, id: "alias" }
  open(true, [account, other])
  await waitFor(() => expect(screen.getByRole("button", { name: "Remove account" })).toBeEnabled())
  expect(mockImpact).toHaveBeenCalledWith([account, other])
  await userEvent.click(screen.getByRole("button", { name: "Remove account" }))
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect(mockDelete.mock.calls).toEqual([
    ["example-delivery", "mine"],
    ["example-delivery", "alias"],
  ])
})
