/** @jest-environment jsdom */
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const mockActions = {
  busy: false,
  failure: null as unknown,
  authorization: null as unknown,
  closeAuthorization: jest.fn(),
  supportFor: jest.fn(),
  connect: jest.fn(),
  reconnect: jest.fn(async () => undefined),
  disconnect: jest.fn(async () => undefined),
  revokeConsumer: jest.fn(async () => undefined),
}
jest.mock("@/hooks/external-services/use-account-actions", () => ({
  useAccountActions: () => mockActions,
}))

import type { ServiceEntry } from "@/hooks/external-services/use-service-entries"
import auth from "@/i18n/messages/en/plugins/auth.json"
import en from "@/i18n/messages/en/settings/externalServices.json"
import { AccountDetail } from "./account-detail"
import { renderPage } from "./openapi/test-support"

const ENTRY = {
  id: "account:host",
  kind: "account",
  group: "accounts",
  name: "Person",
  detail: "Vendor · Team",
  tone: "attention",
  status: "Sign in again",
  view: {
    connection: {
      id: "host",
      providerId: "vendor",
      ownerPluginId: "owner",
      accountLabel: "Person",
      tenantLabel: "Team",
      issuer: "https://issuer.test",
      principalKind: "bot",
      status: "needs-reauth",
      scopes: ["read", "write"],
      revision: 3,
    },
    providerLabel: "Vendor",
    canReconnect: true,
    consumers: [
      {
        pluginId: "business",
        name: "Business",
        grants: [
          {
            id: "g1",
            revision: 2,
            needsReapproval: true,
            readOperations: ["items.list"],
            writeOperations: ["items.remove"],
          },
          {
            id: "g2",
            revision: 3,
            needsReapproval: false,
            readOperations: ["items.list", "items.get"],
            writeOperations: [],
          },
        ],
      },
    ],
  },
} as unknown as Extract<ServiceEntry, { kind: "account" }>
const show = (view: object = {}) =>
  renderPage(<AccountDetail entry={{ ...ENTRY, view: { ...ENTRY.view, ...view } }} />)

beforeEach(() => {
  jest.clearAllMocks()
  Object.assign(mockActions, { busy: false, failure: null, authorization: null })
  mockActions.supportFor.mockReturnValue(undefined)
})

it("says who the account is and what each plugin may do with it", () => {
  show()
  expect(screen.getByText("https://issuer.test")).toBeInTheDocument()
  expect(screen.getByText("Bot")).toBeInTheDocument()
  expect(screen.getByText("read, write")).toBeInTheDocument()
  expect(screen.getByText(en.connections.hint["needs-reauth"])).toBeInTheDocument()
  expect(screen.getByText("Needs re-approval")).toBeInTheDocument()
  // Two grants of one plugin are one answer.
  const operations = screen.getByRole("button", { name: "2 read and 1 write operations" })
  expect(screen.queryByText("items.remove")).not.toBeInTheDocument()
  fireEvent.click(operations)
  expect(screen.getByText("items.list, items.get")).toBeInTheDocument()
  expect(screen.getByText("items.remove")).toBeInTheDocument()
})

it("reconnects, revokes one plugin, and disconnects only after confirming what stays", async () => {
  show()
  const user = userEvent.setup()
  await user.click(screen.getByRole("button", { name: "Reconnect" }))
  expect(mockActions.reconnect).toHaveBeenCalledWith(ENTRY.view)
  await user.click(screen.getByRole("button", { name: "Revoke access for Business" }))
  expect(mockActions.revokeConsumer).toHaveBeenCalledWith(ENTRY.view, "business")
  await user.click(screen.getByRole("button", { name: "Disconnect" }))
  const dialog = within(screen.getByRole("alertdialog", { name: "Disconnect Person?" }))
  expect(dialog.getByText(en.connections.disconnectDescription)).toBeVisible()
  await user.click(dialog.getByRole("button", { name: "Cancel" }))
  expect(mockActions.disconnect).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "Disconnect" }))
  await user.click(screen.getByRole("button", { name: "Disconnect and revoke" }))
  await waitFor(() => expect(mockActions.disconnect).toHaveBeenCalledWith(ENTRY.view))
})

it("does not change anything while an action runs", () => {
  mockActions.busy = true
  show()
  for (const name of ["Reconnect", "Disconnect", "Revoke access for Business"]) {
    expect(screen.getByRole("button", { name })).toBeDisabled()
  }
})

it("names what this device lacks for signing in again", () => {
  mockActions.supportFor.mockReturnValue({
    availability: "blocked",
    reason: "confidential-exchange-unavailable",
    recovery: ["pair-with-desktop"],
  })
  show()
  expect(screen.getByRole("button", { name: "Reconnect" })).toBeDisabled()
  expect(
    screen.getByText(auth.runtimeSupport.reasons["confidential-exchange-unavailable"])
  ).toBeInTheDocument()
  expect(screen.getByRole("link", { name: "Pair with desktop" })).toHaveAttribute("href", "/pair")
})

it("leads to the page that manages a GitHub account instead of managing it here", () => {
  show({ managedAt: "/integrations?account=a", canReconnect: false })
  expect(screen.getByRole("link", { name: "Manage on the Integrations page" })).toHaveAttribute(
    "href",
    "/integrations?account=a"
  )
  expect(
    screen.queryByRole("button", { name: /Disconnect|Reconnect|Revoke/ })
  ).not.toBeInTheDocument()
})

it("says why an action failed, and offers the way out it has", () => {
  mockActions.failure = {
    kind: "failed",
    support: {
      availability: "degraded",
      reason: "non-persistent-until-vault-unlock",
      recovery: ["unlock-vault"],
    },
  }
  show()
  expect(screen.getByRole("alert")).toHaveTextContent(en.connections.failed)
  expect(screen.getByRole("button", { name: "Unlock vault" })).toBeInTheDocument()
})

it("tells an account that is connected twice from any other failure", () => {
  mockActions.failure = { kind: "identity-conflict" }
  show()
  expect(screen.getByRole("alert")).toHaveTextContent(en.connections.identityConflict)
})

it("shows the code of a sign-in that is finished on another device", () => {
  const cancel = jest.fn(async () => {})
  mockActions.authorization = {
    kind: "device-code",
    userCode: "PANEL-CODE",
    verificationUrl: "https://vendor.test/device",
    expiresAt: Date.now() + 60_000,
    intervalSeconds: 5,
    poll: jest.fn(async () => ({ status: "pending" })),
    cancel,
  }
  const { unmount } = show({ consumers: [] })
  expect(screen.getByRole("dialog", { name: auth.deviceTitle })).toHaveTextContent("PANEL-CODE")
  fireEvent.click(screen.getByRole("button", { name: auth.deviceCancel }))
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(mockActions.closeAuthorization).toHaveBeenCalled()
  unmount()
})
