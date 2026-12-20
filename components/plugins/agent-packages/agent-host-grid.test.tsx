import { fireEvent, render, screen, within } from "@testing-library/react"

import { summarizeAgentHosts } from "@/lib/pi-packages/hosts/summary"
import { AgentHostGrid } from "./agent-host-grid"

it("exposes each host, its management mode, and the aggregate filter", () => {
  const summaries = summarizeAgentHosts({
    inventory: { ok: false, reason: "desktop-required" },
    pi: null,
    runtimes: null,
  })
  const onChange = jest.fn()
  render(<AgentHostGrid summaries={summaries} value="all" onChange={onChange} />)
  const grid = within(screen.getByRole("group", { name: "Filter packages by host" }))
  expect(grid.getAllByRole("button")).toHaveLength(7)
  expect(grid.getByRole("button", { name: /Pi .*Managed by Cognia/ })).toHaveTextContent(
    "Could not read packages"
  )
  const all = grid.getByRole("button", { name: /All hosts/, pressed: true })
  expect(all).toHaveTextContent("0 of 6 hosts detected")
  const codex = grid.getByRole("button", { name: /Codex CLI .*Read only/, pressed: false })
  expect(codex).toHaveTextContent("Desktop app required")
  fireEvent.click(codex)
  fireEvent.click(all)
  expect(onChange.mock.calls).toEqual([["codex"], ["all"]])
})
