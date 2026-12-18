/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, args?: Record<string, unknown>) =>
    args ? `${key}:${JSON.stringify(args)}` : key,
}))

import { defaultAssistanceChannels } from "@/lib/collab/multi-user-isolation"
import { AssistancePrivacyBar } from "./assistance-privacy-bar"

describe("AssistancePrivacyBar", () => {
  it("renders persistent privacy banner, disables input off isolated guest, and revokes stream", () => {
    const onRevoke = jest.fn()
    const onToggle = jest.fn()
    render(
      <AssistancePrivacyBar
        viewerNames={["Member B"]}
        controllerName="Member A"
        controlEpoch={5}
        remainingMinutes={6}
        channels={defaultAssistanceChannels()}
        isolatedGuestActive={false}
        cumulativeTransferMib="28.5"
        onToggleChannel={onToggle}
        onRevokeAll={onRevoke}
      />
    )

    expect(screen.getByText("barActive")).toBeInTheDocument()
    expect(screen.getByText('controllerLabel:{"name":"Member A","epoch":5}')).toBeInTheDocument()
    expect(screen.getByText("recordingDisabled")).toBeInTheDocument()
    expect(screen.getByLabelText("chInput")).toBeDisabled()

    fireEvent.click(screen.getByLabelText("chObserve"))
    expect(onToggle).toHaveBeenCalledWith("observe", true)

    fireEvent.click(screen.getByRole("button", { name: "revokeAll" }))
    expect(onRevoke).toHaveBeenCalledTimes(1)
  })
})
