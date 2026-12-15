/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"
import { BackToTop } from "./back-to-top"
jest.mock("next-intl", () => ({ useTranslations: () => () => "返回顶部" }))
it("uses localized back to top text", () => {
  const y = window.scrollY
  try {
    window.scrollY = 421
    render(<BackToTop />)
    expect(screen.getByRole("button", { name: "返回顶部" })).toBeInTheDocument()
  } finally {
    window.scrollY = y
  }
})
