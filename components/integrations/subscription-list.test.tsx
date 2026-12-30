import { act, fireEvent, render, screen } from "@testing-library/react"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { IntegrationAccountRow, IntegrationSubscriptionRow } from "@/lib/db/integration-types"
import type { IntegrationEntry } from "./integration-labels"
import { IntegrationSubscriptionList } from "./subscription-list"

const mockUpdate = jest.fn()
const mockRemove = jest.fn()
jest.mock("@/lib/db/integrations", () => ({
  updateIntegrationSubscription: (...args: unknown[]) => mockUpdate(...args),
}))
jest.mock("@/lib/integrations/subscription-setup", () => ({
  removeSubscription: (...args: unknown[]) => mockRemove(...args),
}))

const subscription = (over: Partial<IntegrationSubscriptionRow> = {}): IntegrationSubscriptionRow =>
  ({
    id: "s1",
    pluginId: "github-delivery",
    integrationId: "github",
    accountId: "a1",
    resourceId: "acme/app",
    eventTypes: ["issues.opened"],
    enabled: true,
    ...over,
  }) as IntegrationSubscriptionRow
const entries = [
  {
    pluginId: "github-delivery",
    definition: { id: "github", eventTypes: [], actions: [], inboxProjections: [] },
  },
] as unknown as IntegrationEntry[]
const show = (
  row: IntegrationSubscriptionRow,
  installation?: IntegrationAccountRow["installation"]
) =>
  render(
    <IntegrationSubscriptionList
      subscriptions={[row]}
      accounts={[{ id: "a1", label: "octo", installation } as IntegrationAccountRow]}
      entries={entries}
    />
  )

const toggle = () => screen.getByRole("switch", { name: /acme\/app/ })

beforeEach(() => {
  jest.clearAllMocks()
  mockRemove.mockReset().mockResolvedValue({ failedRepositories: [] })
})

it("pauses, resumes and removes a subscription, naming its repository", async () => {
  const { unmount } = show(subscription())
  expect(screen.getByText("Issue opened")).toBeInTheDocument()
  expect(screen.queryByText("Paused")).not.toBeInTheDocument()
  expect(toggle()).toBeChecked()
  fireEvent.click(toggle())
  expect(mockUpdate).toHaveBeenLastCalledWith("github-delivery", "s1", { enabled: false })
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /^Remove/ })))
  expect(mockRemove).toHaveBeenCalledWith("github-delivery", "s1", {
    localAuthorization: LOCAL_PERSON_RUN,
  })
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  unmount()

  show(subscription({ enabled: false }))
  expect(screen.getByText("Paused")).toBeInTheDocument()
  expect(toggle()).not.toBeChecked()
  fireEvent.click(toggle())
  expect(mockUpdate).toHaveBeenLastCalledWith("github-delivery", "s1", { enabled: true })
})

it("says when GitHub goes on sending the events of a removed subscription", async () => {
  mockRemove.mockResolvedValueOnce({ failedRepositories: ["acme/app"] })
  show(subscription())
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /^Remove/ })))
  expect(screen.getByRole("alert")).toHaveTextContent(/webhooks of acme\/app/)
  mockRemove.mockRejectedValueOnce(new Error("storage"))
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /^Remove/ })))
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn't remove the subscription.")
})

it.each([
  ["suspended", {}, "The GitHub App installation is suspended"],
  ["revoked", {}, "The GitHub App was removed"],
  [undefined, { resourceRemoved: true }, "The GitHub App can no longer reach this repository"],
] as const)("says what else keeps it from receiving events (%s)", (installation, over, text) => {
  show(subscription(over), installation)
  expect(screen.getByText(text)).toBeInTheDocument()
  // The switch is the person's own and still theirs to turn.
  expect(toggle()).toBeEnabled()
})

it("says where the events go", () => {
  const { unmount } = show(subscription({ inboxProjectionId: "issue-thread" }))
  expect(screen.getByText("Goes to “Issue thread” in the inbox, as octo")).toBeInTheDocument()
  unmount()
  show(subscription())
  expect(screen.queryByText(/in the inbox/)).not.toBeInTheDocument()
})
