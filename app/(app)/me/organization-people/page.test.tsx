/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
jest.mock("@/components/mobile/me/sub-page-shell", () => ({
  SubPageShell: ({
    title,
    testid,
    children,
  }: {
    title: string
    testid: string
    children: React.ReactNode
  }) => (
    <div data-testid={testid} data-title={title}>
      {children}
    </div>
  ),
}))
jest.mock("@/components/organization/organization-people-section", () => ({
  OrganizationPeopleSection: () => <div data-testid="org-people-section" />,
}))

import MobileOrganizationPeoplePage from "./page"

it("renders OrganizationPeopleSection inside SubPageShell (F04)", () => {
  render(<MobileOrganizationPeoplePage />)
  expect(screen.getByTestId("mobile-organization-people-page")).toHaveAttribute(
    "data-title",
    "organizationPeopleRow"
  )
  expect(screen.getByTestId("org-people-section")).toBeInTheDocument()
})
