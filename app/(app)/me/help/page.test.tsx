/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"

const replaceMock = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: replaceMock, back: jest.fn(), push: jest.fn() }),
}))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

import Page from "./page"

beforeEach(() => {
  replaceMock.mockClear()
})

describe("MobileHelpPage", () => {
  it("redirects legacy /me/help visits cleanly to /me/about and offers a fallback link", () => {
    render(<Page />)
    expect(screen.getByTestId("mobile-help-page")).toBeInTheDocument()
    expect(replaceMock).toHaveBeenCalledWith("/me/about")
    expect(screen.getByTestId("help-redirect-about")).toHaveAttribute("href", "/me/about")
  })
})
