/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, args?: Record<string, unknown>) =>
    args ? `${key}:${JSON.stringify(args)}` : key,
}))

import { ExecutionBoundaryCard } from "./execution-boundary-card"

describe("ExecutionBoundaryCard", () => {
  it("renders locked Host, standing countdown, cross-Host budget, and org local CUA guard", async () => {
    const user = userEvent.setup()
    const onSelect = jest.fn()
    render(
      <ExecutionBoundaryCard
        identity={{
          memberLabel: "Member A",
          partitionKey: "pb_alice_ep7_gen3",
          lockedHostId: "org-host-bj-01",
        }}
        standing={{ revision: 482, remainingSeconds: 26 }}
        budget={{ remainingTokensLabel: "4.82M", activeRuns: 1, maxRuns: 2 }}
        volume={{ usedGib: "1.8", limitGib: "5.0", inodePercent: 14 }}
        onSelectDesktopKind={onSelect}
      />
    )

    expect(screen.getByText("boundaryTitle")).toBeInTheDocument()
    expect(screen.getByText('standingBadge:{"rev":482,"seconds":26}')).toBeInTheDocument()
    expect(screen.getByText("org-host-bj-01")).toBeInTheDocument()
    expect(
      screen.getByText('budgetValue:{"remainingTokens":"4.82M","activeRuns":1,"maxRuns":2}')
    ).toBeInTheDocument()
    expect(
      screen.getByText('volumeValue:{"usedGib":"1.8","limitGib":"5.0","inodePercent":14}')
    ).toBeInTheDocument()
    expect(screen.getByText("localComputerUseForbidden")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "isolatedAssistGuest" }))
    expect(onSelect).toHaveBeenCalledWith("assist_guest")
  })

  it("shows frozen standing badge when standing stream reports a prev gap or outage", () => {
    render(
      <ExecutionBoundaryCard
        identity={{
          memberLabel: "Member A",
          partitionKey: "pb_alice_ep7_gen3",
          lockedHostId: "org-host-bj-01",
        }}
        standing={{ revision: 482, remainingSeconds: 0, frozen: true }}
        budget={{ remainingTokensLabel: "4.82M", activeRuns: 1, maxRuns: 2 }}
        volume={{ usedGib: "1.8", limitGib: "5.0", inodePercent: 14 }}
      />
    )
    expect(screen.getByText("standingFrozen")).toBeInTheDocument()
  })
})
