/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, args?: Record<string, unknown>) =>
    args ? `${key}:${JSON.stringify(args)}` : key,
}))

import { ExecutionBoundaryCard } from "./execution-boundary-card"

describe("ExecutionBoundaryCard", () => {
  it("renders locked Host, standing countdown, cross-Host budget, and org local CUA guard", () => {
    const onSelect = jest.fn()
    render(
      <ExecutionBoundaryCard
        memberLabel="Member A"
        partitionKey="pb_alice_ep7_gen3"
        lockedHostId="org-host-bj-01"
        standingRevision={482}
        standingRemainingSeconds={26}
        remainingTokensLabel="4.82M"
        activeRuns={1}
        maxRuns={2}
        volumeUsedGib="1.8"
        volumeLimitGib="5.0"
        inodePercent={14}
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

    fireEvent.click(screen.getByRole("button", { name: "isolatedAssistGuest" }))
    expect(onSelect).toHaveBeenCalledWith("assist_guest")
  })

  it("shows frozen standing badge when standing stream reports a prev gap or outage", () => {
    render(
      <ExecutionBoundaryCard
        memberLabel="Member A"
        partitionKey="pb_alice_ep7_gen3"
        lockedHostId="org-host-bj-01"
        standingRevision={482}
        standingRemainingSeconds={0}
        standingFrozen
        remainingTokensLabel="4.82M"
        activeRuns={1}
        maxRuns={2}
        volumeUsedGib="1.8"
        volumeLimitGib="5.0"
        inodePercent={14}
      />
    )
    expect(screen.getByText("standingFrozen")).toBeInTheDocument()
  })
})
