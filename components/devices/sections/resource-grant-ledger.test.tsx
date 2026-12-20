/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, args?: Record<string, unknown>) =>
    args ? `${key}:${JSON.stringify(args)}` : key,
}))

import { ResourceGrantLedger } from "./resource-grant-ledger"

describe("ResourceGrantLedger", () => {
  it("supports outgoing revocation and incoming explicit recipient confirmation", async () => {
    const user = userEvent.setup()
    const onConfirm = jest.fn()
    const onRevoke = jest.fn()
    render(
      <ResourceGrantLedger
        onConfirmIncoming={onConfirm}
        onRevokeGrant={onRevoke}
        grants={[
          {
            grantId: "gr_out_1",
            direction: "outgoing",
            resourceLabel: "Risk regression run",
            resourceGeneration: 3,
            counterpartyLabel: "Member B",
            deviceLabel: "MacBook Air",
            actions: ["private.content.read"],
            purpose: "Review threshold diff",
            remainingMinutes: 12,
            confirmedByRecipient: true,
          },
          {
            grantId: "gr_in_1",
            direction: "incoming",
            resourceLabel: "Isolated Assist Guest",
            resourceGeneration: 1,
            counterpartyLabel: "Member B",
            deviceLabel: "MacBook Pro",
            actions: ["desktop.screen.observe", "desktop.screen.input"],
            purpose: "Debug checkout form",
            remainingMinutes: 8,
            confirmedByRecipient: false,
          },
        ]}
      />
    )

    expect(screen.getByText("Risk regression run")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "revokeGrant" }))
    expect(onRevoke).toHaveBeenCalledWith("gr_out_1")

    await user.click(screen.getByRole("tab", { name: 'tabIncoming:{"count":1}' }))
    expect(screen.getByText("Isolated Assist Guest")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "confirmGrant" }))
    expect(onConfirm).toHaveBeenCalledWith("gr_in_1")
  })
})
