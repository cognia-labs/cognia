/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

const markSavedMock = jest.fn()
jest.mock("./settings-save-indicator", () => ({
  markSettingsSaved: () => markSavedMock(),
}))

const updateTeamConfigMock = jest.fn()
jest.mock("@/stores/squads/agent-team-store/store", () => ({
  useAgentTeamStore: (sel: (s: { updateTeamConfig: jest.Mock }) => unknown) =>
    sel({ updateTeamConfig: updateTeamConfigMock }),
}))

import { PrFeedbackSection } from "./section-pr-feedback"
import { STACKED_DELIVERY_DEFAULTS } from "@/lib/stack/team-policy"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"

function makeTeam(options: { stacked?: boolean; enabled?: boolean } = {}): AgentTeam {
  return {
    id: "team1",
    name: "T",
    config: {
      maxTeammates: 5,
      ...(options.stacked === false ? {} : { githubDeliveryPolicy: STACKED_DELIVERY_DEFAULTS }),
      ...(options.enabled !== undefined ? { prFeedback: { enabled: options.enabled } } : {}),
    },
  } as unknown as AgentTeam
}

beforeEach(() => {
  updateTeamConfigMock.mockReset()
  markSavedMock.mockReset()
})

describe("PrFeedbackSection", () => {
  it("turns feedback on and off for the Squad", () => {
    const { rerender } = render(<PrFeedbackSection team={makeTeam()} />)
    fireEvent.click(screen.getByRole("switch", { name: "enabled" }))
    expect(updateTeamConfigMock).toHaveBeenLastCalledWith(
      "team1",
      expect.objectContaining({ prFeedback: { enabled: true }, maxTeammates: 5 })
    )
    expect(markSavedMock).toHaveBeenCalledTimes(1)

    rerender(<PrFeedbackSection team={makeTeam({ enabled: true })} />)
    expect(screen.getByRole("switch")).toBeChecked()
    expect(screen.getByText("caveat")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("switch"))
    expect(updateTeamConfigMock).toHaveBeenLastCalledWith(
      "team1",
      expect.objectContaining({ prFeedback: { enabled: false } })
    )
  })

  it("is unavailable without stacked delivery, and says so", () => {
    render(<PrFeedbackSection team={makeTeam({ stacked: false, enabled: true })} />)
    expect(screen.getByRole("switch")).toBeDisabled()
    expect(screen.getByRole("switch")).not.toBeChecked()
    expect(screen.getByText("needsStack")).toBeInTheDocument()
  })
})
