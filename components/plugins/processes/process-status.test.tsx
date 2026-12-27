/** @jest-environment jsdom */

import { render, screen } from "@testing-library/react"

import { processRecord } from "@/lib/plugin/persistent-processes/test-record"
import { ProcessExposureBadge, ProcessStateBadge } from "./process-status"

describe("the status of a process", () => {
  it.each([
    ["starting", "Starting"],
    ["ready", "Running"],
    ["unhealthy", "Not responding"],
    ["stopping", "Stopping"],
    ["stopped", "Stopped"],
    ["exited", "Ended"],
    ["failed", "Failed"],
  ] as const)("names %s", (state, text) => {
    render(<ProcessStateBadge state={state} />)
    expect(screen.getByText(text)).toHaveAttribute("data-state", state)
  })

  it("marks a process that other devices can reach, and only that one", () => {
    const { container, rerender } = render(<ProcessExposureBadge record={processRecord()} />)
    expect(container).toBeEmptyDOMElement()
    const rules = { exposure: "network", startTimeoutMs: 1, stdin: "closed" } as const
    rerender(<ProcessExposureBadge record={processRecord({ rules })} />)
    expect(screen.getByText("Open to the network")).toHaveAttribute(
      "title",
      "Other devices on your network can reach this process."
    )
  })
})
