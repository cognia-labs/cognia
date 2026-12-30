import { fireEvent, render, screen } from "@testing-library/react"
import type { IntegrationSubscriptionRow } from "@/lib/db/integration-types"
import type { IntegrationAccountGroup } from "@/lib/integrations/account-groups"
import { accountRow } from "@/lib/integrations/github-test-support"
import { selectOption } from "@/lib/testing/select-option"
import { SubscriptionsPanel, type SubscriptionsPanelProps } from "./subscriptions-panel"

let mockDeadLetters: unknown
let mockForm: Record<string, unknown> | undefined
jest.mock("./failed-event-deliveries", () => ({
  FailedEventDeliveries: ({ canRetry }: { canRetry: boolean }) => (
    <p>failed deliveries, retry {String(canRetry)}</p>
  ),
}))
jest.mock("./ingress-dead-letters", () => ({
  IngressDeadLetters: ({ account }: { account?: { id: string } }) => {
    mockDeadLetters = account?.id
    return <p>dead letters</p>
  },
}))
jest.mock("./event-recipients-preview", () => ({ EventRecipientsPreview: () => <p>preview</p> }))
jest.mock("./subscription-form", () => ({
  IntegrationSubscriptionForm: (props: Record<string, unknown>) => {
    mockForm = props
    return <p>form</p>
  },
}))
jest.mock("./subscription-list", () => ({
  IntegrationSubscriptionList: ({ subscriptions }: { subscriptions: { id: string }[] }) => (
    <ul>
      {subscriptions.map(({ id }) => (
        <li key={id}>{id}</li>
      ))}
    </ul>
  ),
}))

const group = (id: string, ...rows: ReturnType<typeof accountRow>[]): IntegrationAccountGroup => ({
  id,
  account: accountRow(id),
  rows: [accountRow(id), ...rows],
})
const endpoint = { routeId: "r" } as ReturnType<typeof accountRow>["ingressEndpoint"]
const octo = group("octo", accountRow("alias", { ingressEndpoint: endpoint }))
const acme = group("acme")
const subscription = (id: string, account: string) =>
  ({ id, accountId: account }) as IntegrationSubscriptionRow
const rows = [subscription("s1", "octo"), subscription("s2", "alias"), subscription("s3", "acme")]
const onAddingChange = jest.fn()
const show = (props: Partial<SubscriptionsPanelProps> = {}) =>
  render(
    <SubscriptionsPanel
      groups={[octo, acme]}
      accounts={[]}
      subscriptions={rows}
      entries={[]}
      runsHere
      adding={undefined}
      onAddingChange={onAddingChange}
      {...props}
    />
  )
const listed = () => screen.queryAllByRole("listitem").map((row) => row.textContent)
beforeEach(() => {
  jest.clearAllMocks()
  mockDeadLetters = undefined
  mockForm = undefined
})

it("narrows to one person, every stored account of theirs included", async () => {
  show()
  expect(listed()).toEqual(["s1", "s2", "s3"])
  expect(mockDeadLetters).toBeUndefined()
  await selectOption(screen.getByRole("combobox"), "octo")
  expect(listed()).toEqual(["s1", "s2"])
  // The row that receives the events is the one whose deliveries failed.
  expect(mockDeadLetters).toBe("alias")
  fireEvent.click(screen.getByRole("button", { name: /Add subscription/ }))
  expect(onAddingChange).toHaveBeenCalledWith("octo")
})

it("subscribes with the row that receives the person's events already", () => {
  show({ adding: "octo" })
  expect(mockForm).toMatchObject({ account: { id: "alias" } })
  ;(mockForm!.onAccountChange as (id: string) => void)("acme")
  expect(onAddingChange).toHaveBeenCalledWith("acme")
})

it("asks for an account before it offers a subscription", () => {
  show({ groups: [], subscriptions: [] })
  expect(
    screen.getByText("Add an account first, then subscribe to its events.")
  ).toBeInTheDocument()
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
  expect(screen.queryByText("dead letters")).not.toBeInTheDocument()
})

it("can only be looked at where integrations do not run", () => {
  show({ runsHere: false, groups: [acme], subscriptions: [] })
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument()
  expect(screen.getByText("failed deliveries, retry false")).toBeInTheDocument()
})
