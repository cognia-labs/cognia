import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { PreparedEndpoint } from "@/lib/plugin/endpoints/adding"

const mockChange = jest.fn()
jest.mock("@/lib/plugin/discovery/client", () => ({
  ...jest.requireActual("@/lib/plugin/discovery/client"),
  changeDiscovery: (...args: unknown[]) => mockChange(...args),
}))

import { DiscoveryRequestError } from "@/lib/plugin/discovery/client"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"

import { AddEndpointDialog } from "./add-endpoint-dialog"

const prepared = (change: Partial<PreparedEndpoint> = {}): PreparedEndpoint => ({
  pluginId: "demo",
  pluginName: "Demo",
  declarationId: "tool",
  label: "Tool",
  access: { kind: "program" },
  choices: [
    { token: "t1", target: "/opt/tool", isThisHost: true },
    { token: "t2", target: "/usr/bin/tool", isThisHost: true },
  ],
  ...change,
})
const added = { pluginId: "demo", endpointId: "e1", kind: "program" }
const onAdded = jest.fn()
const onClose = jest.fn()
const show = (change: object = {}) =>
  render(
    <AddEndpointDialog
      host={null}
      pluginId="demo"
      declarationId="tool"
      onAdded={onAdded}
      onClose={onClose}
      {...change}
    />
  )
const allow = () => screen.getByRole("button", { name: "Allow" })
const requests = () => mockChange.mock.calls.map(([, request]) => request)

beforeEach(() => {
  onAdded.mockReset()
  onClose.mockReset()
  mockChange
    .mockReset()
    .mockImplementation(async (_host, { op }) => (op === "add_prepare" ? prepared() : added))
})

it("offers what the Host found and sends back only the token", async () => {
  show()
  expect(allow()).toBeDisabled()
  await screen.findByText("/opt/tool")
  expect(screen.getByText("Add Tool")).toBeInTheDocument()
  // A plugin can have the name of the tool that it reads, so the text says "plugin".
  expect(screen.getByText(/^What the Demo plugin can do/)).toBeInTheDocument()
  expect(screen.getByText(/^The plugin can run this program with any arguments/)).toBeInTheDocument()
  await userEvent.click(screen.getByRole("radio", { name: "/usr/bin/tool" }))
  await userEvent.type(screen.getByLabelText("Name"), "Second")
  await userEvent.click(allow())
  await waitFor(() =>
    expect(onAdded).toHaveBeenCalledWith({ ...added, label: "Second", pluginName: "Demo" })
  )
  expect(requests()).toEqual([
    { op: "add_prepare", pluginId: "demo", declarationId: "tool", locale: "en" },
    { op: "add_confirm", token: "t2", label: "Second" },
  ])
})

it("asks once also when React mounts it twice", async () => {
  const { rerender } = show()
  await screen.findByText("/opt/tool")
  rerender(
    <AddEndpointDialog
      host={null}
      pluginId="demo"
      declarationId="tool"
      onAdded={onAdded}
      onClose={onClose}
    />
  )
  expect(mockChange).toHaveBeenCalledTimes(1)
})

it("checks a typed value on the Host and says why it cannot be used", async () => {
  show()
  await screen.findByText("/opt/tool")
  mockChange.mockResolvedValueOnce(prepared({ choices: [], refused: "not-a-program" }))
  const field = screen.getByLabelText("Another path")
  await userEvent.type(field, "/nope{Enter}")
  expect(await screen.findByRole("alert")).toHaveTextContent("There is no program at this path")
  expect(field).toHaveAttribute("aria-invalid", "true")
  expect(field).toHaveValue("/nope")
  // What was found before is still there to choose.
  expect(screen.getAllByRole("radio")).toHaveLength(2)

  mockChange.mockResolvedValueOnce(
    prepared({ choices: [{ token: "t3", target: "/my/tool", isThisHost: false }] })
  )
  await userEvent.clear(field)
  await userEvent.type(field, "/my/tool")
  await userEvent.click(screen.getByRole("button", { name: "Check" }))
  expect(await screen.findByRole("radio", { name: /\/my\/tool/ })).toBeChecked()
  expect(screen.getByText("Not on this device")).toBeInTheDocument()
  expect(field).toHaveValue("")
  expect(screen.getAllByRole("radio")).toHaveLength(3)
})

it("lists every request or tool with its risk", async () => {
  mockChange.mockResolvedValueOnce(
    prepared({
      access: {
        kind: "mcp",
        tools: [
          { name: "list", risk: "read" },
          { name: "drop", risk: "destructive" },
        ],
        scopes: ["orchestration:read"],
      },
    })
  )
  const { unmount } = show()
  const access = within(await screen.findByTestId("endpoint-access"))
  expect(access.getByText("drop").closest("li")).toHaveTextContent("deletes or overwrites")
  expect(access.getByText(/orchestration:read/)).toBeInTheDocument()
  unmount()
  mockChange.mockResolvedValueOnce(
    prepared({
      access: { kind: "http", requests: [{ method: "GET", path: "/v1/models", risk: "read" }] },
    })
  )
  show()
  expect(await screen.findByText("GET /v1/models")).toBeInTheDocument()
})

it("says what was allowed before when it asks again", async () => {
  mockChange.mockResolvedValueOnce(
    prepared({ previous: { target: "/old/tool", sameTarget: false } })
  )
  const { unmount } = show({ replaces: "e1" })
  expect(await screen.findByText("You allowed /old/tool before.")).toBeInTheDocument()
  expect(screen.getByText("Confirm Tool again")).toBeInTheDocument()
  expect(requests()[0]).toMatchObject({ replaces: "e1" })
  unmount()
  mockChange.mockResolvedValueOnce(
    prepared({ previous: { target: "/opt/tool", sameTarget: true } })
  )
  show({ replaces: "e1" })
  expect(await screen.findByText(/asks for more than you allowed/)).toBeInTheDocument()
})

it("looks again after a question that got too old", async () => {
  show({ host: "h", hostLabel: "Studio" })
  await screen.findByText("/opt/tool")
  mockChange.mockRejectedValueOnce(new DiscoveryRequestError("expired"))
  await userEvent.click(allow())
  expect(await screen.findByRole("alert")).toHaveTextContent("This took too long")
  expect(allow()).toBeDisabled()
  await userEvent.click(screen.getByRole("button", { name: "Try again" }))
  await waitFor(() => expect(allow()).toBeEnabled())
  expect(onAdded).not.toHaveBeenCalled()
})

it("sends the person to the log only when the Host has one", async () => {
  mockChange.mockRejectedValueOnce(new DiscoveryRequestError("failed"))
  const { unmount } = show()
  expect(await screen.findByRole("alert")).toHaveTextContent("Its log has the reason")
  unmount()
  mockChange.mockRejectedValueOnce(new Error("offline"))
  show()
  expect(await screen.findByRole("alert")).toHaveTextContent("this device did not answer")
})

it("says when the plugin is gone and when nothing was found", async () => {
  mockChange.mockRejectedValueOnce(new DiscoveryRequestError("gone"))
  const { unmount } = show()
  expect(await screen.findByRole("alert")).toHaveTextContent("no longer enabled")
  unmount()
  mockChange.mockResolvedValueOnce(prepared({ choices: [] }))
  show()
  expect(await screen.findByText(/Nothing was found on this device/)).toBeInTheDocument()
  expect(allow()).toBeDisabled()
})

it("waits for the approval of another Host and goes on", async () => {
  mockChange.mockRejectedValueOnce(new HostConsentRequiredError("wait", "K7Q2"))
  show({ host: "h", hostLabel: "Studio" })
  expect(await screen.findByText("K7Q2")).toBeInTheDocument()
  await act(async () =>
    screen.getByRole("button", { name: "I approved it, continue" }).click()
  )
  expect(await screen.findByText("/opt/tool")).toBeInTheDocument()
})

it("changes nothing when it is closed", async () => {
  show()
  await screen.findByText("/opt/tool")
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }))
  expect(onClose).toHaveBeenCalled()
  expect(requests().map(({ op }) => op)).toEqual(["add_prepare"])
})
