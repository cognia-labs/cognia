/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
jest.mock("@/components/settings/sections/updates-section", () => ({
  UpdatesSection: () => <div data-testid="updates-section-stub" />,
}))

import MobileUpdatesPage from "./page"

describe("MobileUpdatesPage", () => {
  it("renders UpdatesSection inside SubPageShell", () => {
    render(<MobileUpdatesPage />)
    expect(screen.getByTestId("mobile-updates-page")).toBeInTheDocument()
    expect(screen.getByTestId("updates-section-stub")).toBeInTheDocument()
  })
})
