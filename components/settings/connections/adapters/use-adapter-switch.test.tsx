/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import connections from "@/i18n/messages/en/settings/connections.json"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"

import { useAdapterSwitch } from "./use-adapter-switch"

const updateAdapterInstance = jest.fn(async (..._args: unknown[]) => undefined)
const turnOnAdapterInstance = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/db/adapter-instances", () => ({
  updateAdapterInstance: (...args: unknown[]) => updateAdapterInstance(...args),
  turnOnAdapterInstance: (...args: unknown[]) => turnOnAdapterInstance(...args),
}))
const readConnectionBacklog = jest.fn(async () => ({ messages: 3, replies: 2 }))
jest.mock("@/lib/connectors/off-period", () => ({
  ...jest.requireActual("@/lib/connectors/off-period"),
  readConnectionBacklog: () => readConnectionBacklog(),
}))
let paired = false
jest.mock("@/lib/connectors/device-plane", () => ({
  connectorCommandsNeedTransport: () => paired,
}))
const toastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastError(...args) } }))

function Harness({ row }: { row: Partial<AdapterInstanceRow> }) {
  const { toggle, decide, dialog } = useAdapterSwitch({
    id: "a",
    displayName: "Shop",
    ...row,
  } as AdapterInstanceRow)
  return (
    <>
      <button onClick={toggle}>switch</button>
      {decide ? <button onClick={decide}>decide</button> : null}
      {dialog}
    </>
  )
}

const show = (row: Partial<AdapterInstanceRow>) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ settings: { connections } } as never}>
      <Harness row={row} />
    </NextIntlClientProvider>
  )
const press = (name: string) => userEvent.click(screen.getByRole("button", { name }))

beforeEach(() => {
  jest.clearAllMocks()
  paired = false
})

it("turns a connection off, and one that never ran on, without asking", async () => {
  const { unmount } = show({ enabled: true })
  await press("switch")
  expect(updateAdapterInstance).toHaveBeenLastCalledWith("a", { enabled: false })
  unmount()
  show({ enabled: false })
  await press("switch")
  expect(updateAdapterInstance).toHaveBeenLastCalledWith("a", { enabled: true })
  expect(screen.queryByTestId("off-period-dialog")).toBeNull()
})

it.each([
  ["Work through it", "continue"],
  ["Keep as a record", "record"],
])("asks what happens to the time off: %s", async (label, choice) => {
  show({ enabled: false, offPeriod: {} })
  await press("switch")
  expect(
    await screen.findByText(/3 messages were not handled and 2 messages were not sent/)
  ).toBeVisible()
  expect(turnOnAdapterInstance).not.toHaveBeenCalled()
  await press(label)
  expect(turnOnAdapterInstance).toHaveBeenCalledWith("a", choice)
  await waitFor(() => expect(screen.queryByTestId("off-period-dialog")).toBeNull())
  expect(updateAdapterInstance).not.toHaveBeenCalled()
})

it("changes nothing when the person cancels", async () => {
  show({ enabled: false, offPeriod: {} })
  await press("switch")
  await press("Cancel")
  expect(turnOnAdapterInstance).not.toHaveBeenCalled()
  expect(updateAdapterInstance).not.toHaveBeenCalled()
})

it("claims no counts on a paired device, which holds none of the messages", async () => {
  paired = true
  show({ enabled: false, offPeriod: {} })
  await press("switch")
  expect(await screen.findByText(/incoming messages were not handled/)).toBeVisible()
  expect(readConnectionBacklog).not.toHaveBeenCalled()
})

it("offers the decision nobody took, and says when it could not be saved", async () => {
  turnOnAdapterInstance.mockRejectedValueOnce(new Error("refused by the Host"))
  show({ enabled: true, offPeriod: { until: 5 } })
  await press("decide")
  await press("Work through it")
  await waitFor(() =>
    expect(toastError).toHaveBeenCalledWith(expect.any(String), {
      description: "refused by the Host",
    })
  )
  expect(screen.getByTestId("off-period-dialog")).toBeVisible()
})
