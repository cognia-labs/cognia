/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"

jest.mock("@/components/plugins/plugin-extension-slot", () => ({
  PluginExtensionSlot: ({
    point,
    context,
  }: {
    point: string
    context?: Record<string, unknown>
  }) => <div data-testid={`slot-${point}`} data-context={JSON.stringify(context)} />,
}))

import { ReportPluginSlot } from "./report-plugin-slot"

const run = {
  teamId: "t1",
  runId: "r1",
  status: "completed",
  completedTasks: 3,
  totalTokens: 4200,
} as const

describe("ReportPluginSlot", () => {
  it("mounts the agent.team.report extension slot with ids and aggregates of the run", () => {
    render(<ReportPluginSlot {...run} />)
    const slot = screen.getByTestId("slot-agent.team.report")
    expect(JSON.parse(slot.getAttribute("data-context") ?? "{}")).toEqual({
      teamId: "t1",
      reportId: "r1",
      status: "completed",
      completedTasks: 3,
      totalTokens: 4200,
    })
  })
})
