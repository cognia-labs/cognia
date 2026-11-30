/**
 * @jest-environment jsdom
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"

import { createFakeHost, deliveryWaitingOnPlan } from "../delivery.test-helpers"
import { DecisionCard, runHref } from "./decision-card"
import { en, registerDeliveryI18n } from "./ui.test-helpers"

let unregister: () => void
beforeAll(() => {
  unregister = registerDeliveryI18n()
})
afterAll(() => unregister())
afterEach(cleanup)

describe("DecisionCard", () => {
  it("shows the question asked and opens the Host's dialog to answer it", async () => {
    const host = createFakeHost()
    const delivery = await deliveryWaitingOnPlan(host)
    render(<DecisionCard context={host.context} delivery={delivery} />)

    const [question] = host.pending()
    expect(await screen.findByText(question!.title)).toBeInTheDocument()
    expect(screen.getByText(en("ui.decision.plan"))).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: en("ui.decisionCard.answer") }))
    await act(async () => undefined)
    expect(host.context.deliveryDecisions.open).toHaveBeenCalledWith(
      delivery.rootId,
      question!.requestKey
    )
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("says why the dialog did not open", async () => {
    const host = createFakeHost()
    const delivery = await deliveryWaitingOnPlan(host)
    jest
      .mocked(host.context.deliveryDecisions.open)
      .mockResolvedValueOnce({ opened: false, reason: "no_surface" })
    render(<DecisionCard context={host.context} delivery={delivery} />)
    fireEvent.click(await screen.findByRole("button", { name: en("ui.decisionCard.answer") }))
    expect(await screen.findByText(en("ui.decisionCard.notOpened.no_surface"))).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: en("ui.openRun") }))
    expect(host.context.ui.navigate).toHaveBeenCalledWith(runHref(delivery.rootId))
  })

  it("reads an answered decision as answered, and offers nothing to press", async () => {
    const host = createFakeHost()
    const delivery = await deliveryWaitingOnPlan(host)
    host.answer(host.pending()[0]!.requestKey, "approve")
    render(<DecisionCard context={host.context} delivery={delivery} />)
    expect(await screen.findByText(en("ui.decisionCard.answered"))).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: en("ui.decisionCard.answer") })
    ).not.toBeInTheDocument()
  })

  it("renders nothing for a delivery that waits on no person", async () => {
    const host = createFakeHost()
    const delivery = await deliveryWaitingOnPlan(host)
    const { container } = render(
      <DecisionCard context={host.context} delivery={{ ...delivery, wait: undefined }} />
    )
    expect(container).toBeEmptyDOMElement()
  })
})

it("links a run to the cockpit", () => {
  expect(runHref("plugin:agentic-delivery:a b")).toBe(
    "/agent-runs?run=plugin%3Aagentic-delivery%3Aa%20b"
  )
})
