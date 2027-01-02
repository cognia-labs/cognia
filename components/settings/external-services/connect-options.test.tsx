/** @jest-environment jsdom */
import { fireEvent, screen, waitFor } from "@testing-library/react"

const mockActions = {
  busy: false,
  failure: null as unknown,
  supportFor: jest.fn(),
  connect: jest.fn(),
}
jest.mock("@/hooks/external-services/use-account-actions", () => ({
  useAccountActions: () => mockActions,
}))

import auth from "@/i18n/messages/en/plugins/auth.json"
import en from "@/i18n/messages/en/settings/externalServices.json"
import { ConnectDialog, ConnectOptions } from "./connect-options"
import { renderPage } from "./openapi/test-support"

const providers = [
  { id: "vendor", label: "Vendor", pluginId: "owner" },
  { id: "other", label: "Other", pluginId: "owner" },
] as unknown as Parameters<typeof ConnectOptions>[0]["providers"]
const on = { onApi: jest.fn(), onWebsite: jest.fn(), onAccount: jest.fn() }

beforeEach(() => {
  jest.clearAllMocks()
  Object.assign(mockActions, { busy: false, failure: null })
  mockActions.supportFor.mockReturnValue(undefined)
})

it("opens the way to connect that was chosen", () => {
  renderPage(<ConnectOptions providers={[]} {...on} />)
  fireEvent.click(screen.getByRole("button", { name: /Import an API/ }))
  expect(on.onApi).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole("button", { name: /Connect a website/ }))
  expect(on.onWebsite).toHaveBeenCalledTimes(1)
  expect(screen.getByRole("link", { name: "Browse plugins" })).toHaveAttribute("href", "/plugins")
  expect(screen.queryByRole("region", { name: "Accounts" })).not.toBeInTheDocument()
})

it("signs in to an account and hands it over, unless that failed", async () => {
  mockActions.connect.mockResolvedValueOnce(undefined).mockResolvedValueOnce("host")
  renderPage(<ConnectOptions providers={providers} {...on} />)
  const signIn = screen.getByRole("button", { name: "Sign in to Vendor" })
  fireEvent.click(signIn)
  await waitFor(() => expect(mockActions.connect).toHaveBeenCalledWith("vendor"))
  expect(on.onAccount).not.toHaveBeenCalled()
  fireEvent.click(signIn)
  await waitFor(() => expect(on.onAccount).toHaveBeenCalledWith("host"))
})

it("names what this device lacks for one account, and leaves the others alone", () => {
  mockActions.supportFor.mockImplementation((id: string) =>
    id === "vendor"
      ? { availability: "blocked", reason: "confidential-exchange-unavailable", recovery: [] }
      : { availability: "supported", reason: "supported", recovery: [] }
  )
  renderPage(<ConnectOptions providers={providers} {...on} />)
  expect(screen.getByRole("button", { name: "Sign in to Vendor" })).toBeDisabled()
  expect(screen.getByRole("button", { name: "Sign in to Other" })).toBeEnabled()
  expect(
    screen.getByText(auth.runtimeSupport.reasons["confidential-exchange-unavailable"])
  ).toBeInTheDocument()
})

it("says in the dialog that a sign-in failed", () => {
  mockActions.failure = { kind: "failed" }
  const onClose = jest.fn()
  renderPage(<ConnectDialog providers={providers} {...on} onClose={onClose} />)
  expect(screen.getByRole("dialog", { name: "Connect a service" })).toBeInTheDocument()
  expect(screen.getByRole("alert")).toHaveTextContent(en.connections.failed)
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
  expect(onClose).toHaveBeenCalledTimes(1)
})
