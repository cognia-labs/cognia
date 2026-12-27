/** @jest-environment jsdom */

import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { IntegrationAccountWebhookDialog } from "./account-webhook-dialog"

const mockChange = jest.fn()
jest.mock("@/lib/integrations/ingress-webhook", () => ({
  changeIngressWebhook: (...args: unknown[]) => mockChange(...args),
}))

const account = {
  id: "mine",
  pluginId: "example-delivery",
  label: "Work",
  ingressEndpoint: { routeId: "route-1", publicBaseUrl: "https://old.example.com" },
} as unknown as IntegrationAccountRow

const onClose = jest.fn()
const onChanged = jest.fn()
beforeEach(() => {
  jest.clearAllMocks()
  mockChange.mockResolvedValue({ remote: "updated", failedRepositories: [] })
  render(
    <IntegrationAccountWebhookDialog account={account} onClose={onClose} onChanged={onChanged} />
  )
})

const secret = () => screen.getByLabelText("New webhook secret")
const address = () => screen.getByLabelText(/Public webhook URL/)
const save = () => screen.getByRole("button", { name: "Save webhook" })

it("changes only what was entered", async () => {
  expect(save()).toBeDisabled()
  expect(address()).toHaveAttribute("placeholder", "https://old.example.com")
  await userEvent.type(secret(), "new-secret")
  await userEvent.click(save())
  expect(mockChange).toHaveBeenCalledWith({
    pluginId: "example-delivery",
    accountId: "mine",
    secret: "new-secret",
    publicBaseUrl: undefined,
    credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
  })
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect(onChanged).toHaveBeenCalledWith("The webhook was changed here and at the service.")
})

it("refuses an address the service could not reach", async () => {
  await userEvent.type(address(), "http://localhost:4455")
  await userEvent.click(save())
  expect(screen.getByRole("alert")).toHaveTextContent("https")
  expect(mockChange).not.toHaveBeenCalled()
})

it.each([
  [{ remote: "manual", url: "https://new.example.com/x" }, /this device only.*new\.example\.com/],
  [{ remote: "manual" }, /this device only/],
  [
    { remote: "updated", failedRepositories: ["acme/one", "acme/two"] },
    /still use the previous settings: acme\/one, acme\/two/,
  ],
])("says what is left for the person to do: %j", async (result, message) => {
  mockChange.mockResolvedValue({ failedRepositories: [], ...result })
  await userEvent.type(secret(), "new-secret")
  await userEvent.click(save())
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith(expect.stringMatching(message)))
})

it("keeps what was typed when the change fails", async () => {
  mockChange.mockRejectedValue(new Error("the listener refused"))
  await userEvent.type(secret(), "new-secret")
  await userEvent.click(save())
  expect(await screen.findByRole("alert")).toHaveTextContent("could not be changed")
  expect(secret()).toHaveValue("new-secret")
  expect(onClose).not.toHaveBeenCalled()
})
