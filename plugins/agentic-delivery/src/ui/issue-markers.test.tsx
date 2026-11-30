/**
 * @jest-environment jsdom
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"

// The fake host's tables are Maps: read them once per dependency change.
jest.mock("@cognia/plugin-ui", () => ({
  ...jest.requireActual("@cognia/plugin-ui"),
  useLiveQuery: jest.requireActual("./ui.test-helpers").usePlainLiveQuery,
}))

import { setActiveContext } from "../active"
import {
  createFakeHost,
  deliveryWaitingOnPlan,
  passDelivery,
  pendingKey,
} from "../delivery.test-helpers"
import { DeliveryIssueBadge, DeliveryIssuePanel, VIEW_CONTAINER_ID } from "./issue-markers"
import { DeliveryView, selectDelivery } from "./delivery-view"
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

const slot = (over: Record<string, unknown> = {}) => ({
  pluginId: "agentic-delivery",
  extensionId: "x",
  formFactor: "row" as const,
  context: { issueId: "issue-1", source: "local", identifier: "MERC-12", status: "todo", ...over },
})

describe("issue markers", () => {
  it("marks a card with the stage a person owes a decision at", async () => {
    const host = createFakeHost()
    await deliveryWaitingOnPlan(host)
    act(() => setActiveContext(host.context))
    render(<DeliveryIssueBadge {...slot()} />)
    expect(await screen.findByTestId("delivery-issue-badge")).toHaveTextContent(
      en("ui.badge.decision", { stage: en("stage.plan") })
    )
  })

  it("marks nothing for an issue that is not local, or has no delivery", async () => {
    const host = createFakeHost()
    await deliveryWaitingOnPlan(host)
    act(() => setActiveContext(host.context))
    const { container } = render(
      <>
        <DeliveryIssueBadge {...slot({ source: "github", issueId: "acme/app#1" })} />
        <DeliveryIssueBadge {...slot({ issueId: "issue-without-delivery" })} />
        <DeliveryIssuePanel {...slot({ source: "github" })} />
      </>
    )
    await act(async () => undefined)
    expect(container).toBeEmptyDOMElement()
  })

  it("marks no card once the delivery is finished, but the panel still says why", async () => {
    const host = createFakeHost()
    const waiting = await deliveryWaitingOnPlan(host)
    host.answer(pendingKey(host, "plan"), "reject")
    await passDelivery(host, waiting, "pass-reject")
    act(() => setActiveContext(host.context))
    render(
      <>
        <DeliveryIssueBadge {...slot()} />
        <DeliveryIssuePanel {...slot()} />
      </>
    )
    expect(await screen.findByText(en("ui.end.plan-rejected"))).toBeInTheDocument()
    expect(screen.queryByTestId("delivery-issue-badge")).not.toBeInTheDocument()
  })

  it("answers from the issue and shows the delivery in the Deliveries view", async () => {
    const host = createFakeHost()
    const delivery = await deliveryWaitingOnPlan(host)
    act(() => setActiveContext(host.context))
    render(<DeliveryIssuePanel {...slot()} />)

    const panel = await screen.findByTestId("delivery-issue-panel")
    expect(panel).toHaveTextContent(en("ui.wait.decision", { decision: en("ui.decision.plan") }))
    fireEvent.click(await screen.findByRole("button", { name: en("ui.decisionCard.answer") }))
    await act(async () => undefined)
    expect(host.context.deliveryDecisions.open).toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: en("ui.panel.show") }))
    expect(host.context.ui.openViewContainer).toHaveBeenCalledWith(VIEW_CONTAINER_ID)
    cleanup()
    render(<DeliveryView pluginId="agentic-delivery" viewId="deliveries" />)
    expect(await screen.findByTestId("delivery-detail")).toHaveTextContent(delivery.issueTitle)
  })
})
