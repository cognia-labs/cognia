import { render, screen } from "@testing-library/react"
import { SourceLastRead } from "./source-last-read"

const AT = Date.UTC(2026, 11, 24, 1)
const date = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(AT)

it("shows the last read, and the attempt after it that failed", () => {
  const { rerender } = render(<SourceLastRead id="gmail" />)
  const row = () => screen.getByTestId("personal-source-last-read-gmail")
  expect(row()).toHaveTextContent("No report has read this source yet.")
  rerender(
    <SourceLastRead id="gmail" read={{ readAt: AT, failure: { at: AT, reason: "timeout" } }} />
  )
  expect(row()).toHaveTextContent(`Last read for a report: ${date}`)
  expect(row()).toHaveTextContent(`Last attempt ${date} failed: it did not answer in time`)
})
