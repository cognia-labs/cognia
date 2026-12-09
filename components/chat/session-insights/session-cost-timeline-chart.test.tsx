/**
 * @jest-environment jsdom
 */
import { render } from "@testing-library/react"
import { SessionCostTimelineChart } from "./session-cost-timeline-chart"

describe("SessionCostTimelineChart", () => {
  it("renders the composed cost and context chart container", () => {
    const { container } = render(
      <SessionCostTimelineChart
        data={[
          { turn: 1, cost: 0.12, context: 8000 },
          { turn: 2, cost: null, context: 12000 },
        ]}
        costColor="#111"
        contextColor="#222"
        costLabel="Cost"
        contextLabel="Context"
        formatTurnLabel={(turn) => `Turn ${turn}`}
        isAnimationActive={false}
      />
    )
    expect(container.firstChild).not.toBeNull()
  })
})
