/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

import { render, screen } from "@testing-library/react"

import { ReviewBlockers } from "./review-blockers"

describe("ReviewBlockers", () => {
  it("takes no room when nothing is in the way", () => {
    const { container } = render(<ReviewBlockers blockers={[]} intro="Look here" />)
    expect(container).toBeEmptyDOMElement()
  })

  it("names each problem and the row it is on", () => {
    // "3 problems" makes the user hunt.
    render(
      <ReviewBlockers
        intro="Look here"
        blockers={[
          { code: "noIncludedSteps" },
          { code: "stepNeedsIntent", position: 4 },
          { code: "unconfirmedVariable", position: 7, name: "order" },
        ]}
      />
    )
    expect(screen.getByText("Look here")).toBeInTheDocument()
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "noIncludedSteps",
      'stepNeedsIntent:{"position":4}',
      'unconfirmedVariable:{"position":7,"name":"order"}',
    ])
  })

  it("tells a missing name from an open question about a named input", () => {
    render(<ReviewBlockers blockers={[{ code: "unconfirmedVariable", position: 2, name: "  " }]} />)
    expect(screen.getByRole("listitem")).toHaveTextContent(
      'unconfirmedVariable:{"position":2,"name":"none"}'
    )
  })
})
