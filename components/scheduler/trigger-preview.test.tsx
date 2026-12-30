/** @jest-environment jsdom */

import { render, screen } from "@testing-library/react"

import { TriggerPreview } from "./trigger-preview"

const now = new Date("2026-09-25T00:00:00Z")

describe("TriggerPreview", () => {
  it("T066 treats an exhausted budget as no more runs even for a future one-shot", () => {
    render(
      <TriggerPreview
        trigger={{ type: "once", runAt: new Date(+now + 60_000) }}
        now={now}
        runCount={1}
        config={{ maxRuns: 1 }}
      />
    )
    expect(screen.getByTestId("trigger-preview")).toHaveAttribute("data-state", "none")
    expect(screen.getByTestId("trigger-preview-message")).toHaveTextContent(
      "No upcoming runs match this schedule."
    )
  })

  it("T066 shows the year and exact instant for a distant one-time run", () => {
    const runAt = new Date("2030-01-01T00:30:00Z")
    render(
      <TriggerPreview
        trigger={{ type: "once", runAt, timezone: "America/Los_Angeles" }}
        now={now}
      />
    )
    const line = screen.getByRole("listitem")
    expect(line).toHaveTextContent("2029")
    expect(line.querySelector("time")).toHaveAttribute("datetime", runAt.toISOString())
  })

  it("lists the next three fire times of a cron", () => {
    render(
      <TriggerPreview
        trigger={{ type: "cron", cronExpression: "0 9 * * *", timezone: "UTC" }}
        now={now}
      />
    )
    expect(screen.getByTestId("trigger-preview")).toHaveAttribute("data-state", "dates")
    expect(screen.getByText("Next 3 runs")).toBeInTheDocument()
    expect(screen.getAllByTestId("trigger-preview-date")).toHaveLength(3)
  })

  it("labels a pinned zone so a foreign wall clock is not mistaken for local time", () => {
    render(
      <TriggerPreview
        trigger={{ type: "cron", cronExpression: "0 9 * * *", timezone: "Asia/Shanghai" }}
        now={now}
        count={1}
      />
    )
    expect(screen.getByText("Next run")).toBeInTheDocument()
    expect(screen.getByTestId("trigger-preview-date").textContent).toMatch(/09:00/)
  })

  it("explains instead of listing when there is nothing to list", () => {
    const { rerender } = render(
      <TriggerPreview trigger={{ type: "event", eventType: "chat:completed" }} now={now} />
    )
    expect(screen.getByTestId("trigger-preview")).toHaveAttribute("data-state", "event")
    expect(screen.getByTestId("trigger-preview-message")).toHaveTextContent(/event fires/)

    rerender(<TriggerPreview trigger={{ type: "cron", cronExpression: "nope" }} now={now} />)
    expect(screen.getByTestId("trigger-preview")).toHaveAttribute("data-state", "invalid")

    rerender(
      <TriggerPreview
        trigger={{ type: "once", runAt: new Date("2026-09-24T00:00:00Z") }}
        now={now}
      />
    )
    expect(screen.getByTestId("trigger-preview")).toHaveAttribute("data-state", "past")
  })

  it("renders nothing without a trigger", () => {
    const { container } = render(<TriggerPreview trigger={null} now={now} />)
    expect(container).toBeEmptyDOMElement()
  })
})

it("T066 distinguishes consecutive firings in the same minute", () => {
  render(
    <TriggerPreview
      trigger={{ type: "cron", cronExpression: "*/30 * * * * *", timezone: "UTC" }}
      now={new Date("2026-09-25T10:59:59Z")}
      count={2}
    />
  )
  const dates = screen.getAllByRole("listitem")
  expect(dates[0]).toHaveTextContent("11:00:00")
  expect(dates[1]).toHaveTextContent("11:00:30")
})
