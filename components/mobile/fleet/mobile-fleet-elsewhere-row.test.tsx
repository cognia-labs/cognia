/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

import { MobileFleetElsewhereRow } from "./mobile-fleet-elsewhere-row"
import type { GlanceFleetRow } from "@/lib/glance/snapshot"

const row = (id: string): GlanceFleetRow => ({
  id,
  title: "Fix the login timeout",
  agent: null,
  agentLabel: null,
  state: "awaiting",
  statusKey: null,
  startedAt: 1,
  updatedAt: 1,
  waitingSince: null,
})

it.each([
  ["chat:s1", "/remote-sessions?session=s1", "In its conversation"],
  ["run:r1", "/agent-runs?run=r1", "In the run center"],
  ["team:t1:r1", "/squads?id=t1", "In its squad"],
  ["scheduled:r1", "/scheduler", "In scheduled tasks"],
])("leads %s to the page that handles it", (id, href, where) => {
  render(<MobileFleetElsewhereRow row={row(id)} />)
  const link = screen.getByRole("link", { name: "Open Fix the login timeout" })
  expect(link).toHaveAttribute("href", href)
  expect(link).toHaveTextContent(where)
  expect(link).toHaveTextContent("Awaiting")
})

it("offers no tap for a decision only the computer can take", () => {
  render(<MobileFleetElsewhereRow row={row("gate:plan:1")} />)
  expect(screen.queryByRole("link")).not.toBeInTheDocument()
  expect(screen.getByText(/Only on the computer/)).toBeInTheDocument()
})
