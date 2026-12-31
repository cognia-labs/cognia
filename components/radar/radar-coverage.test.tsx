/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"
import { RadarCoverageNotice } from "./radar-coverage"

it("gives every gap a line of its own, with what it means", () => {
  render(
    <RadarCoverageNotice
      coverage={[
        { source: "lark", status: "ok" },
        { source: "gmail", status: "unavailable", reason: "not-connected" },
        { source: "outlook", status: "partial", reason: "truncated", omitted: 2 },
        { source: "obligation", status: "partial", omitted: 4 },
        { source: "gmail", status: "partial", omitted: 3, onlyMail: true },
      ]}
    />
  )
  expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
    "Gmail could not be read: it is not connected. Something may still be open there.",
    "Outlook: it holds more than one read returns.",
    "Outlook: 2 more open items are not listed here.",
    "Your drafts, replies, goals and tasks: 4 more open items are not listed here.",
    "Gmail: 3 more unread emails are not listed here.",
  ])
})

it("shows nothing when every source was read, or the report does not say", () => {
  const { container } = render(
    <RadarCoverageNotice coverage={[{ source: "lark", status: "ok" }]} />
  )
  expect(container).toBeEmptyDOMElement()
  render(<RadarCoverageNotice coverage={undefined} />)
  expect(screen.queryByTestId("radar-coverage")).toBeNull()
})
