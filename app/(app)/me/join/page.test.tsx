/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
jest.mock("@/components/mobile/me/join-invitation-form", () => ({
  JoinInvitationForm: () => <div data-testid="stub-join-invitation-form" />,
}))

import Page from "./page"

describe("MobileJoinInvitationPage (F41)", () => {
  it("renders the invitation form inside the SubPageShell", () => {
    render(<Page />)
    expect(screen.getByTestId("mobile-join-invitation-page")).toBeInTheDocument()
    expect(screen.getByText("joinInvitationRow")).toBeInTheDocument()
    expect(screen.getByTestId("stub-join-invitation-form")).toBeInTheDocument()
  })
})
