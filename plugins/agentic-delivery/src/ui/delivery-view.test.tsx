/**
 * @jest-environment jsdom
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"

// The fake host's tables are Maps: read them once per dependency change.
jest.mock("@cognia/plugin-ui", () => ({
  ...jest.requireActual("@cognia/plugin-ui"),
  useLiveQuery: jest.requireActual("./ui.test-helpers").usePlainLiveQuery,
}))

import { setActiveContext } from "../active"
import { createFakeHost, deliveryWaitingOnPlan } from "../delivery.test-helpers"
import type { Delivery } from "../records"
import { DeliveryView, orderDeliveries, selectDelivery } from "./delivery-view"
import { en, registerDeliveryI18n } from "./ui.test-helpers"

let unregister: () => void
beforeAll(() => {
  unregister = registerDeliveryI18n()
})
afterAll(() => unregister())
afterEach(() => {
  cleanup()
  act(() => {
    selectDelivery(null)
    setActiveContext(null)
  })
})

describe("DeliveryView", () => {
  it("says so while the plugin is not active", () => {
    render(<DeliveryView pluginId="agentic-delivery" viewId="deliveries" />)
    expect(screen.getByText(en("ui.inactive"))).toBeInTheDocument()
  })

  it("points at the Bots console when there is nothing to show", async () => {
    const host = createFakeHost()
    act(() => setActiveContext(host.context))
    render(<DeliveryView pluginId="agentic-delivery" viewId="deliveries" />)
    fireEvent.click(await screen.findByRole("button", { name: en("ui.openBots") }))
    expect(host.context.ui.navigate).toHaveBeenCalledWith("/bots")
  })

  it("lists a delivery with what it waits on, and opens its detail", async () => {
    const host = createFakeHost()
    const delivery = await deliveryWaitingOnPlan(host)
    act(() => setActiveContext(host.context))
    render(<DeliveryView pluginId="agentic-delivery" viewId="deliveries" />)

    const row = await screen.findByTestId(`delivery-row-${delivery.id}`)
    expect(within(row).getByText("MERC-12")).toBeInTheDocument()
    expect(row).toHaveTextContent(en("ui.wait.decision", { decision: en("ui.decision.plan") }))
    fireEvent.click(row)

    const detail = await screen.findByTestId("delivery-detail")
    expect(within(detail).getByText(delivery.issueTitle)).toBeInTheDocument()
    expect(await within(detail).findByTestId("delivery-decision-card")).toBeInTheDocument()
    expect(await within(detail).findByText(en("ui.event.planned"))).toBeInTheDocument()

    fireEvent.click(within(detail).getByRole("button", { name: en("ui.back") }))
    expect(await screen.findByTestId("delivery-view")).toBeInTheDocument()
  })

  it("orders deliveries a person owes something first, ended ones last", () => {
    const base = { updatedAt: 1 } as Delivery
    const owed = {
      ...base,
      id: "owed",
      status: "waiting",
      wait: { kind: "decision", decisionKind: "plan", requestKey: "k", since: 1 },
    } as Delivery
    const running = { ...base, id: "running", status: "active", updatedAt: 5 } as Delivery
    const ended = { ...base, id: "ended", status: "completed", updatedAt: 9 } as Delivery
    expect(orderDeliveries([ended, running, owed]).map((delivery) => delivery.id)).toEqual([
      "owed",
      "running",
      "ended",
    ])
  })
})
