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
jest.mock("@/components/organization/organization-workspaces-section", () => ({
  OrganizationWorkspacesSection: () => <div data-testid="org-workspaces-section" />,
}))

import MobileOrganizationWorkspacesPage from "./page"

it("renders OrganizationWorkspacesSection inside SubPageShell (F01)", () => {
  render(<MobileOrganizationWorkspacesPage />)
  expect(screen.getByTestId("mobile-organization-workspaces-page")).toHaveAttribute(
    "data-title",
    "organizationWorkspacesRow"
  )
  expect(screen.getByTestId("org-workspaces-section")).toBeInTheDocument()
})
