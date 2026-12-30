import { act, fireEvent, render, screen } from "@testing-library/react"
import type { IntegrationAuthStrategy } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { connectIntegrationAccount } from "@/lib/integrations/connect-account"
import { accountRow } from "@/lib/integrations/github-test-support"
import type { IntegrationEntry } from "./integration-labels"
import { StrategyForm } from "./strategy-form"

jest.mock("@/lib/integrations/connect-account", () => ({ connectIntegrationAccount: jest.fn() }))
const connect = jest.mocked(connectIntegrationAccount)
const onReadyChange = jest.fn()
const onConnected = jest.fn()
const onBusyChange = jest.fn()
beforeEach(() => jest.resetAllMocks())

const entry = {
  pluginId: "plugin",
  definition: { id: "tracker", label: "Tracker" },
} as unknown as IntegrationEntry
const show = (strategy: Partial<IntegrationAuthStrategy>) =>
  render(
    <>
      <StrategyForm
        id="form"
        entry={entry}
        strategy={strategy as IntegrationAuthStrategy}
        busy={false}
        onBusyChange={onBusyChange}
        onReadyChange={onReadyChange}
        onConnected={onConnected}
      />
      <button form="form" type="submit">
        go
      </button>
    </>
  )
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
const submit = () => act(async () => fireEvent.submit(document.querySelector("form")!))

it("asks for what the manifest names and hides a secret", async () => {
  connect.mockResolvedValue(accountRow("new"))
  show({
    id: "token",
    type: "personal-access-token",
    providerId: "tracker",
    configSchema: {
      type: "object",
      required: ["token"],
      properties: {
        token: { type: "string", format: "secret" },
        board: { type: "integer", title: "Board number" },
        hostUrl: { type: "string" },
      },
    },
  })
  expect(screen.getByLabelText("Personal access token")).toHaveAttribute("type", "password")
  expect(screen.getByLabelText("Enterprise server URL")).toHaveAccessibleDescription(
    /Leave empty for github\.com/
  )
  expect(onReadyChange).toHaveBeenLastCalledWith(false)
  await submit()
  expect(connect).not.toHaveBeenCalled()

  type("Personal access token", "t1")
  type("Board number", "7")
  expect(onReadyChange).toHaveBeenLastCalledWith(true)
  await submit()
  expect(connect).toHaveBeenCalledWith(
    expect.objectContaining({ pluginId: "plugin", configuration: { token: "t1", board: 7 } })
  )
  expect(onConnected).toHaveBeenCalledWith(expect.objectContaining({ id: "new" }))
})

it("says so when the account was not connected, and quotes no error", async () => {
  connect.mockRejectedValue(new Error("bad token t1"))
  show({ id: "token", type: "personal-access-token", providerId: "tracker" })
  await submit()
  expect(screen.getByRole("alert")).toHaveTextContent("The account was not connected. Try again.")
  expect(screen.getByRole("alert")).not.toHaveTextContent("t1")
  expect(onBusyChange).toHaveBeenLastCalledWith(false)
})

it("asks for no credential where the Host signs in", () => {
  show({ id: "connection", type: "connection", service: "auth.tracker" })
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
  expect(screen.getByText(/^The Tracker authorization page opens next/)).toBeInTheDocument()
  expect(onReadyChange).toHaveBeenLastCalledWith(true)
})
