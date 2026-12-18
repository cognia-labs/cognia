/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, args?: Record<string, unknown>) =>
    args ? `${key}:${JSON.stringify(args)}` : key,
}))

import { OffboardingQuarantinePanel } from "./offboarding-quarantine-panel"

describe("OffboardingQuarantinePanel", () => {
  it("renders Q2 30-day offboarding quarantine and paused service principal handoff", () => {
    const onAssign = jest.fn()
    render(
      <OffboardingQuarantinePanel
        previewMemberName="Member C"
        quarantinedPartitions={[
          {
            partitionKey: "pb_charlie_ep1_gen1",
            memberName: "Member C",
            daysRemaining: 28,
          },
        ]}
        pausedServicePrincipals={[
          {
            serviceId: "svc_alert_bot",
            displayName: "Feishu Alert Bot",
            formerOwnerName: "Member C",
            workspaceName: "acme-core",
            budgetLabel: "$4.20 / $20.00",
          },
        ]}
        onAssignNewOwner={onAssign}
      />
    )

    expect(screen.getByText('offboardingPreviewBody:{"memberName":"Member C"}')).toBeInTheDocument()
    expect(screen.getByText('quarantineBadge:{"days":28}')).toBeInTheDocument()
    expect(screen.getByText("servicePrincipalPaused")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "servicePrincipalHandoff" }))
    expect(onAssign).toHaveBeenCalledWith("svc_alert_bot")
  })
})
