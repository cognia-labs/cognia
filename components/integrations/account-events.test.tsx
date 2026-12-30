import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { accountRow } from "@/lib/integrations/github-test-support"
import { AccountEvents } from "./account-events"
import type { IntegrationEntry } from "./integration-labels"

const mockListener: string | null = "http://127.0.0.1:4455/integration/r1"
jest.mock("@/lib/integrations/ingress-client", () => ({
  ...jest.requireActual("@/lib/integrations/ingress-client"),
  getIntegrationIngressPublicUrl: async () => mockListener,
}))
jest.mock("./account-outbound-recipients", () => ({
  IntegrationAccountOutboundRecipients: ({ accounts }: { accounts: { id: string }[] }) => (
    <div data-testid="recipients">{accounts.map(({ id }) => id).join()}</div>
  ),
}))
jest.mock("./account-webhook-dialog", () => ({
  IntegrationAccountWebhookDialog: ({ onChanged }: { onChanged: (notice: string) => void }) => (
    <button onClick={() => onChanged("Address changed")}>changed</button>
  ),
}))

const entry = (pluginId: string, id: string, ingress: boolean) =>
  ({
    pluginId,
    definition: {
      id,
      label: id,
      allowedOrigins: id === "github" ? ["https://api.github.com"] : [],
      authStrategies: [],
      eventTypes: ingress ? [{ id: "x", label: "x" }] : [],
      ...(ingress ? { ingress: {} } : {}),
    },
  }) as unknown as IntegrationEntry
const entries = [entry("github-delivery", "github", true), entry("mail", "mail", false)]
const onSubscribe = jest.fn()
const show = (rows: IntegrationAccountRow[], runsHere = true, subscriptions = 0) =>
  render(
    <AccountEvents
      group={{ id: rows[0].id, account: rows[0], rows }}
      entries={entries}
      subscriptions={subscriptions}
      runsHere={runsHere}
      onSubscribe={onSubscribe}
    />
  )
const endpoint = { routeId: "r1" } as IntegrationAccountRow["ingressEndpoint"]

it("says that the webhook comes with the first subscription", () => {
  show([accountRow("octo")])
  expect(screen.getByText("No subscriptions")).toBeInTheDocument()
  expect(screen.getByText(/configured with the first subscription/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Add subscription" }))
  expect(onSubscribe).toHaveBeenCalled()
})

it("says the listener is local-only until a public address is configured", async () => {
  show([accountRow("octo", { ingressEndpoint: endpoint })])
  expect(await screen.findByText(mockListener!)).toBeInTheDocument()
  expect(screen.queryByText("https://hooks.acme.dev/integration/r1")).not.toBeInTheDocument()
})

it("shows the public address once there is one, and what changing it led to", async () => {
  show([
    accountRow("octo", {
      ingressEndpoint: { ...endpoint!, publicBaseUrl: "https://hooks.acme.dev" },
    }),
  ])
  expect(await screen.findByText("https://hooks.acme.dev/integration/r1")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: /octo/ }))
  fireEvent.click(screen.getByRole("button", { name: "changed" }))
  expect(screen.getByRole("status")).toHaveTextContent("Address changed")
})

it("keeps the list of unattended repositories to GitHub, for every row of the person", () => {
  const { unmount } = show([accountRow("octo"), accountRow("alias")])
  expect(screen.getByTestId("recipients")).toHaveTextContent("octo,alias")
  unmount()
  const { container } = show([accountRow("m", { pluginId: "mail", integrationId: "mail" })])
  expect(container).toBeEmptyDOMElement()
})

it("can only be looked at where integrations do not run", async () => {
  show([accountRow("octo", { ingressEndpoint: endpoint })], false, 2)
  await waitFor(() => expect(screen.getByText(mockListener!)).toBeInTheDocument())
  expect(screen.getByText("2 subscriptions")).toBeInTheDocument()
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
})
