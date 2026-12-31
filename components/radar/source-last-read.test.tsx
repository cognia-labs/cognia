import { render, screen } from "@testing-library/react"
import { SourceLastRead } from "./source-last-read"

const AT = Date.UTC(2026, 11, 24, 1)
const date = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(AT)

it("shows the last read, and the attempt after it that failed or got a part", () => {
  const { rerender } = render(<SourceLastRead id="gmail" />)
  const row = () => screen.getByTestId("personal-source-last-read-gmail")
  expect(row()).toHaveTextContent("No report has read this source in full yet.")
  rerender(
    <SourceLastRead
      id="gmail"
      read={{ readAt: AT, gap: { at: AT, reason: "timeout", partial: false } }}
    />
  )
  expect(row()).toHaveTextContent(`Last read in full for a report: ${date}`)
  expect(row()).toHaveTextContent(`Last attempt ${date} failed: it did not answer in time`)
  rerender(
    <SourceLastRead id="gmail" read={{ gap: { at: AT, reason: "truncated", partial: true } }} />
  )
  expect(row()).toHaveTextContent(`Last attempt ${date} read only a part: it holds more`)
})
