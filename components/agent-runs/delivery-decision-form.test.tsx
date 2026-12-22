import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import {
  DeliveryDecisionForm,
  isPendingDeliveryDecision,
  type DeliveryDecisionFormInterrupt,
} from "./delivery-decision-form"

const NOW = new Date("2026-11-30T12:00:00Z")

jest.mock("next-intl", () => ({
  useFormatter: () => ({ relativeTime: () => "in 2 days" }),
  useNow: () => NOW,
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

function decision(
  over: Partial<DeliveryDecisionFormInterrupt> = {}
): DeliveryDecisionFormInterrupt {
  return {
    id: "delivery-decision:root:d:acceptance:0",
    type: "delivery_decision",
    title: "Accept COG-7 at https://github.com/acme/app/pull/12",
    status: "pending",
    expiresAt: NOW.getTime() + 2 * 86_400_000,
    deliveryDecision: {
      kind: "acceptance",
      subject: { kind: "changeset", id: "cs-1" },
      subjectRevision: "abc123",
    },
    ...over,
  }
}

describe("DeliveryDecisionForm", () => {
  it("shows the kind, the requester's question and when it is due", () => {
    render(<DeliveryDecisionForm interrupt={decision()} onDecide={jest.fn()} />)
    expect(screen.getByText("kinds.acceptance.title")).toBeVisible()
    expect(screen.getByText("kinds.acceptance.description")).toBeVisible()
    expect(screen.getByText(/Accept COG-7 at https/)).toBeVisible()
    expect(screen.getByText('due:{"when":"in 2 days"}')).toBeVisible()
  })

  it("says that opinions arrived since, and links to the issue they are on", () => {
    const { rerender } = render(
      <DeliveryDecisionForm interrupt={decision()} onDecide={jest.fn()} />
    )
    expect(screen.queryByTestId("delivery-decision-opinions")).toBeNull()

    const scoped = (
      scope: NonNullable<DeliveryDecisionFormInterrupt["deliveryDecision"]["scope"]>
    ) => decision({ deliveryDecision: { ...decision().deliveryDecision, scope } })
    rerender(
      <DeliveryDecisionForm
        interrupt={scoped({ issueId: "iss-1", revision: 2, opinions: 2, renews: "dd-1" })}
        onDecide={jest.fn()}
      />
    )
    expect(screen.getByText('opinionsAfterApproval:{"count":2}')).toBeVisible()
    expect(screen.getByRole("link", { name: "openIssue" })).toHaveAttribute(
      "href",
      "/issues?id=iss-1"
    )

    rerender(
      <DeliveryDecisionForm interrupt={scoped({ revision: 1, opinions: 1 })} onDecide={jest.fn()} />
    )
    expect(screen.getByText('opinionsWhileWaiting:{"count":1}')).toBeVisible()
    expect(screen.queryByRole("link")).toBeNull()
  })

  it("says overdue once the due time has passed", () => {
    render(
      <DeliveryDecisionForm
        interrupt={decision({ expiresAt: NOW.getTime() - 1 })}
        onDecide={jest.fn()}
      />
    )
    expect(screen.getByText('overdue:{"when":"in 2 days"}')).toBeVisible()
  })

  it("approves with an approve answer", async () => {
    const onDecide = jest.fn()
    render(<DeliveryDecisionForm interrupt={decision()} onDecide={onDecide} />)
    await userEvent.setup().click(screen.getByRole("button", { name: "kinds.acceptance.approve" }))
    expect(onDecide).toHaveBeenCalledWith("approve", { outcome: "approve" })
  })

  it("asks for changes only once they are written, trimmed", async () => {
    const onDecide = jest.fn()
    const user = userEvent.setup()
    render(<DeliveryDecisionForm interrupt={decision()} onDecide={onDecide} />)
    const revise = screen.getByRole("button", { name: "kinds.acceptance.revise" })
    expect(revise).toBeDisabled()
    await user.type(screen.getByLabelText("kinds.acceptance.textLabel"), "  Rename the flag  ")
    expect(revise).toBeEnabled()
    await user.click(revise)
    expect(onDecide).toHaveBeenCalledWith("deny", { outcome: "revise", text: "Rename the flag" })
  })

  it("rejects only on a second, confirming press", async () => {
    const onDecide = jest.fn()
    const user = userEvent.setup()
    render(<DeliveryDecisionForm interrupt={decision()} onDecide={onDecide} />)
    await user.click(screen.getByRole("button", { name: "kinds.acceptance.reject" }))
    expect(onDecide).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "cancel" }))
    await user.click(screen.getByRole("button", { name: "kinds.acceptance.reject" }))
    await user.click(
      screen.getByRole("button", {
        name: 'confirmReject:{"action":"kinds.acceptance.reject"}',
      })
    )
    expect(onDecide).toHaveBeenCalledTimes(1)
    expect(onDecide).toHaveBeenCalledWith("deny", { outcome: "reject" })
  })

  it("disables every answer while a press is in flight", () => {
    render(<DeliveryDecisionForm interrupt={decision()} busy onDecide={jest.fn()} />)
    for (const name of ["approve", "revise", "reject"]) {
      expect(screen.getByRole("button", { name: `kinds.acceptance.${name}` })).toBeDisabled()
    }
  })
})

describe("isPendingDeliveryDecision", () => {
  it("is true only for a pending delivery decision that carries its question", () => {
    expect(isPendingDeliveryDecision(decision())).toBe(true)
    expect(isPendingDeliveryDecision(decision({ status: "approved" }))).toBe(false)
    expect(isPendingDeliveryDecision({ type: "bot_approval", status: "pending" } as never)).toBe(
      false
    )
    expect(
      isPendingDeliveryDecision({ type: "delivery_decision", status: "pending" } as never)
    ).toBe(false)
  })
})
