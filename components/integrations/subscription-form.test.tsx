import { useState } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { listIntegrationResources } from "@/lib/integrations/providers"
import {
  IngressSecretRequired,
  type AddSubscriptionInput,
  type SubscriptionRemote,
} from "@/lib/integrations/subscription-setup"
import { getNativeSelect, selectOption } from "@/lib/testing/select-option"
import { IntegrationSubscriptionForm } from "./subscription-form"

const mockAdd = jest.fn()
jest.mock("@/lib/integrations/subscription-setup", () => ({
  ...jest.requireActual("@/lib/integrations/subscription-setup"),
  addIntegrationSubscription: (input: unknown) => mockAdd(input),
}))
jest.mock("@/lib/integrations/providers", () => ({
  listIntegrationResources: jest.fn(async () => ({
    items: [{ kind: "repository", id: "acme/app", name: "acme/app" }],
  })),
}))

const eventType = (id: string) => ({
  id,
  label: id,
  resourceKinds: [id.startsWith("installation") ? "installation" : "repository"],
})
const ENTRY = {
  pluginId: "github-delivery",
  definition: {
    id: "github",
    label: "GitHub",
    authStrategies: [],
    resourceKinds: ["repository", "installation"],
    resourceProvider: { kinds: ["repository"], handler: "list" },
    eventTypes: ["issues.closed", "push.received", "installation.suspend"].map(eventType),
    inboxProjections: [
      { id: "issue-thread", label: "Issues", eventTypes: ["issues.closed"] },
      { id: "empty-view", label: "Nothing", eventTypes: [] },
    ],
    actions: [],
    ingress: { handler: "verify" },
  },
} as never
const ENDPOINT = {
  id: "e",
  accountId: "one",
  routeId: "route-1",
  secretHandle: "h",
  publicBaseUrl: "https://hooks.example.com",
  enabled: true,
  createdAt: "",
  updatedAt: "",
}
const account = (over: Partial<IntegrationAccountRow> = {}) =>
  ({
    id: "one",
    pluginId: "github-delivery",
    integrationId: "github",
    providerId: "github-pat",
    label: "octo",
    ...over,
  }) as IntegrationAccountRow

function Harness({ accounts }: { accounts: IntegrationAccountRow[] }) {
  const [id, setId] = useState("")
  const chosen = accounts.find((row) => row.id === id)
  return (
    <IntegrationSubscriptionForm
      accounts={accounts}
      account={chosen}
      onAccountChange={setId}
      entry={chosen && ENTRY}
      runsHere
      eventLabel={(_entry, type) => type}
      inboxViewLabel={(_entry, view) => `View ${view}`}
    />
  )
}

async function open(...accounts: IntegrationAccountRow[]) {
  const view = render(<Harness accounts={accounts} />)
  await selectOption(screen.getByRole("combobox", { name: "Account" }), accounts[0]!.id)
  return view
}
const check = (name: string) => fireEvent.click(screen.getByRole("checkbox", { name }))
const type = (label: RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
const submit = (name = "Add subscription") =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name }))
  })
const answer = (remote: SubscriptionRemote) =>
  mockAdd.mockResolvedValueOnce({ subscriptionId: "s1", remote })
const sent = () => mockAdd.mock.lastCall![0] as AddSubscriptionInput

beforeEach(() => {
  jest.clearAllMocks()
  mockAdd.mockReset()
})

it("subscribes to a repository's events and says that both sides are done", async () => {
  await open(account())
  fireEvent.click(await screen.findByRole("button", { name: "Discover" }))
  await waitFor(() =>
    expect(listIntegrationResources).toHaveBeenCalledWith(
      "github-delivery",
      expect.objectContaining({ accountId: "one" }),
      { localAuthorization: LOCAL_PERSON_RUN }
    )
  )
  await waitFor(() =>
    expect(getNativeSelect(screen.getByLabelText("Repository"))).toHaveTextContent("acme/app")
  )
  await selectOption(screen.getByLabelText("Repository"), "acme/app")
  check("issues.closed")
  type(/^Webhook secret/, "shh")
  type(/^Public webhook URL/, "hooks.example.com")
  answer({ state: "ready", repository: "acme/app" })
  await submit()

  expect(sent()).toMatchObject({
    account: { id: "one" },
    resourceKind: "repository",
    resourceId: "acme/app",
    eventTypes: ["issues.closed"],
    inboxProjectionId: undefined,
    ingressSecret: "shh",
    publicBaseUrl: "https://hooks.example.com",
    continueId: undefined,
    credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
  })
  expect(screen.getByText("The subscription is saved on this device.")).toBeInTheDocument()
  expect(screen.getByText(/^The webhook of acme\/app sends/)).toBeInTheDocument()
  expect(screen.getByRole("checkbox", { name: "issues.closed" })).not.toBeChecked()
  expect(screen.getByRole("button", { name: "Add subscription" })).toBeDisabled()
})

it("offers only events that can arrive and be shown, and says where they go", async () => {
  await open(
    account({ ingressEndpoint: ENDPOINT }),
    account({ id: "two", providerId: "github-app" })
  )
  // A token's repository webhook carries no App events.
  expect(screen.queryByRole("checkbox", { name: "installation.suspend" })).not.toBeInTheDocument()
  check("issues.closed")
  check("push.received")
  expect(screen.getByText(/do not appear in Inbox/)).toBeInTheDocument()

  check("Deliver events to Inbox")
  await submit()
  expect(screen.getByRole("alert")).toHaveTextContent("Select an Inbox view.")
  await selectOption(screen.getByLabelText("Inbox view"), "issue-thread")
  expect(screen.queryByRole("checkbox", { name: "push.received" })).not.toBeInTheDocument()
  expect(screen.getByText(/left out: push\.received$/)).toBeInTheDocument()
  expect(screen.getByText(/appear in Inbox under "View issue-thread"/)).toBeInTheDocument()

  answer({ state: "ready" })
  await submit()
  expect(sent()).toMatchObject({
    eventTypes: ["issues.closed"],
    inboxProjectionId: "issue-thread",
  })

  await selectOption(screen.getByRole("combobox", { name: "Account" }), "two")
  expect(screen.getByRole("checkbox", { name: "installation.suspend" })).toBeInTheDocument()
  check("Deliver events to Inbox")
  await selectOption(screen.getByLabelText("Inbox view"), "empty-view")
  expect(screen.getByText(/receives none of the events this view shows/)).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "Add subscription" })).toBeDisabled()
})

it("goes on with the saved subscription until GitHub is set up too", async () => {
  await open(account({ ingressEndpoint: ENDPOINT }))
  check("issues.closed")
  answer({ state: "failed", code: "forbidden", repository: "acme/app" })
  await submit()
  expect(screen.getByText("The subscription is saved on this device.")).toBeInTheDocument()
  expect(screen.getByText(/the token cannot manage the webhooks of acme\/app/)).toBeInTheDocument()
  expect(screen.getByRole("checkbox", { name: "issues.closed" })).toBeChecked()

  answer({ state: "ready", repository: "acme/app" })
  await submit("Finish setup")
  expect(sent()).toMatchObject({ continueId: "s1", eventTypes: ["issues.closed"] })
  check("push.received")
  answer({ state: "ready", repository: "acme/app" })
  await submit()
  expect(sent().continueId).toBeUndefined()
})

it("starts a new subscription once the unfinished one is left as it is", async () => {
  await open(account({ ingressEndpoint: { ...ENDPOINT, publicBaseUrl: undefined } }))
  check("issues.closed")
  answer({ state: "needsPublicUrl" })
  await submit()
  expect(screen.getByText(/needs a public https address/)).toBeInTheDocument()
  // The address can be entered right here, next to the reason.
  expect(screen.getByLabelText(/^Public webhook URL/)).toBeInTheDocument()

  fireEvent.click(screen.getByRole("button", { name: "Leave as it is" }))
  check("push.received")
  answer({ state: "none" })
  await submit()
  expect(sent()).toMatchObject({ continueId: undefined, eventTypes: ["push.received"] })
})

it.each<[SubscriptionRemote, RegExp]>([
  [{ state: "ready" }, /^The GitHub App sends its events/],
  [{ state: "pending" }, /goes on trying by itself/],
  [{ state: "manual", url: "https://x/1" }, /enter the address https:\/\/x\/1/],
  [{ state: "needsRepository", url: "https://x/1" }, /payload URL https:\/\/x\/1/],
])("counts %j as finished and says what is left to the person", async (remote, text) => {
  await open(account({ ingressEndpoint: ENDPOINT }))
  check("issues.closed")
  answer(remote)
  await submit()
  expect(screen.getByText(text)).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "Finish setup" })).not.toBeInTheDocument()
})

it("reuses the webhook an account has instead of asking for its secret again", async () => {
  await open(account({ ingressEndpoint: ENDPOINT }))
  expect(screen.getByText(/^This account already has a webhook/)).toBeInTheDocument()
  expect(screen.queryByLabelText(/^Webhook secret/)).not.toBeInTheDocument()
  expect(screen.queryByLabelText(/^Public webhook URL/)).not.toBeInTheDocument()
})

it("refuses a private address before saving anything, and says when saving failed", async () => {
  await open(account())
  check("issues.closed")
  type(/^Public webhook URL/, "http://192.168.1.2:8080")
  await submit()
  expect(screen.getByRole("alert")).toHaveTextContent(/must be an https address on a public host/)
  expect(mockAdd).not.toHaveBeenCalled()

  type(/^Public webhook URL/, "")
  mockAdd.mockRejectedValueOnce(new IngressSecretRequired())
  await submit()
  expect(screen.getByRole("alert")).toHaveTextContent("Enter the webhook secret")
  mockAdd.mockRejectedValueOnce(new Error("storage"))
  await submit()
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn't create the subscription.")
  expect(screen.queryByText("The subscription is saved on this device.")).not.toBeInTheDocument()
})
