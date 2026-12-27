/** @jest-environment jsdom */

import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import type { IntegrationAccountConsumers } from "@/lib/integrations/account-consumers"
import { IntegrationAccountControls } from "./account-controls"

let mockConsumers: IntegrationAccountConsumers
let mockRemovalPending = false
const mockUpdate = jest.fn()
const mockRemoval = jest.fn()
const mockWebhook = jest.fn()

jest.mock("@/lib/integrations/account-consumers", () => ({
  countIntegrationAccountConsumers: async () => mockConsumers,
}))
jest.mock("@/lib/db/integrations", () => ({
  isIntegrationAccountRemovalPending: async () => mockRemovalPending,
  updateIntegrationAccount: (...args: unknown[]) => mockUpdate(...args),
}))
jest.mock("./account-removal-dialog", () => ({
  IntegrationAccountRemovalDialog: (props: unknown) => {
    mockRemoval(props)
    return <div data-testid="removal" />
  },
}))
jest.mock("./account-webhook-dialog", () => ({
  IntegrationAccountWebhookDialog: (props: { onChanged: (message: string) => void }) => {
    mockWebhook(props)
    return <button onClick={() => props.onChanged("changed here only")}>finish change</button>
  },
}))

const account = (over: Partial<IntegrationAccountRow> = {}) =>
  ({
    id: "mine",
    pluginId: "example-delivery",
    integrationId: "example",
    label: "Work",
    enabled: true,
    ...over,
  }) as unknown as IntegrationAccountRow

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  await getDb().open()
  jest.clearAllMocks()
  mockUpdate.mockResolvedValue({})
  mockConsumers = { inbox: 0, workflows: 0, bots: 0 }
  mockRemovalPending = false
})

it("says what the account switch stops and what a subscription decides", async () => {
  mockConsumers = { inbox: 3, workflows: 2, bots: 4 }
  render(<IntegrationAccountControls account={account()} runsHere />)
  expect(
    await screen.findByText(
      /events go to 3 Inbox subscriptions, 2 published workflows and 4 Bots\. Pausing the account stops all of them/
    )
  ).toBeInTheDocument()
  expect(
    screen.getByText(/Pausing or removing one leaves workflows and Bots running/)
  ).toBeInTheDocument()
  await userEvent.click(screen.getByRole("button", { name: "Pause account Work" }))
  expect(mockUpdate).toHaveBeenCalledWith("example-delivery", "mine", { enabled: false })
})

it("says what a paused account holds back, and resumes it", async () => {
  mockConsumers = { inbox: 0, workflows: 1, bots: 0 }
  render(<IntegrationAccountControls account={account({ enabled: false })} runsHere />)
  expect(await screen.findByText(/^Paused: .*New ones are refused/)).toBeInTheDocument()
  await userEvent.click(screen.getByRole("button", { name: "Resume account Work" }))
  expect(mockUpdate).toHaveBeenCalledWith("example-delivery", "mine", { enabled: true })
})

it("does not claim a consumer that is not there", async () => {
  render(<IntegrationAccountControls account={account()} runsHere />)
  expect(await screen.findByText(/^Nothing takes this account's events yet/)).toBeInTheDocument()
  expect(screen.queryByText(/A subscription only decides/)).not.toBeInTheDocument()
})

it("asks before removing, and offers to pause an account that runs", async () => {
  render(<IntegrationAccountControls account={account()} runsHere />)
  await userEvent.click(await screen.findByRole("button", { name: "Remove account Work" }))
  expect(screen.getByTestId("removal")).toBeInTheDocument()
  act(() => mockRemoval.mock.lastCall[0].onPause())
  expect(mockUpdate).toHaveBeenCalledWith("example-delivery", "mine", { enabled: false })
})

it("offers a webhook change only where the account has one and it runs here", async () => {
  const endpoint = { routeId: "route-1" } as IntegrationAccountRow["ingressEndpoint"]
  const { rerender } = render(<IntegrationAccountControls account={account()} runsHere />)
  await screen.findByRole("button", { name: "Pause account Work" })
  expect(screen.queryByRole("button", { name: "Change webhook of Work" })).not.toBeInTheDocument()
  rerender(
    <IntegrationAccountControls account={account({ ingressEndpoint: endpoint })} runsHere={false} />
  )
  expect(screen.queryByRole("button", { name: "Change webhook of Work" })).not.toBeInTheDocument()

  rerender(<IntegrationAccountControls account={account({ ingressEndpoint: endpoint })} runsHere />)
  await userEvent.click(screen.getByRole("button", { name: "Change webhook of Work" }))
  await userEvent.click(screen.getByRole("button", { name: "finish change" }))
  expect(screen.getByRole("status")).toHaveTextContent("changed here only")
})

it("shows an account on its way out without anything to press", async () => {
  mockRemovalPending = true
  render(<IntegrationAccountControls account={account({ enabled: false })} runsHere />)
  await waitFor(() =>
    expect(screen.getByRole("status")).toHaveTextContent("This account is being removed")
  )
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
})

it("says so when the switch could not be saved", async () => {
  mockUpdate.mockRejectedValue(new Error("the disk is full"))
  render(<IntegrationAccountControls account={account()} runsHere />)
  await userEvent.click(await screen.findByRole("button", { name: "Pause account Work" }))
  expect(await screen.findByText(/could not be changed/)).toBeInTheDocument()
})
