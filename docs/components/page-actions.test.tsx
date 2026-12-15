/** @jest-environment jsdom */

import { act, fireEvent, render, screen } from "@testing-library/react"
import { PageActions } from "./page-actions"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) =>
    (
      ({
        idle: "Copy Markdown",
        copied: "Copied",
        failed: "Copy failed",
        view: "View Markdown",
      }) as Record<string, string>
    )[key] ?? key,
}))

describe("PageActions", () => {
  it("renders next-intl copy and the Markdown twin link", () => {
    render(<PageActions markdownHref="/md/en/getting-started.md" />)

    expect(screen.getByRole("button", { name: "Copy Markdown" })).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "View Markdown" })).toHaveAttribute(
      "href",
      "/md/en/getting-started.md"
    )
  })
})

jest.mock("../lib/copy-markdown", () => ({ copyMarkdown: jest.fn().mockResolvedValue("copied") }))
it("keeps the latest copy feedback and cancels the timer on unmount", async () => {
  jest.useFakeTimers()
  try {
    const { unmount } = render(<PageActions markdownHref="/md/en/intro.md" />)
    const button = screen.getByRole("button")
    await act(async () => {
      fireEvent.click(button)
    })
    act(() => jest.advanceTimersByTime(1000))
    await act(async () => {
      fireEvent.click(button)
    })
    act(() => jest.advanceTimersByTime(1100))
    expect(button).toHaveTextContent("Copied")
    const pending = jest.getTimerCount()
    unmount()
    expect(jest.getTimerCount()).toBeLessThan(pending)
  } finally {
    jest.useRealTimers()
  }
})
