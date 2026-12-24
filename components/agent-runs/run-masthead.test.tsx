/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

import type { UnifiedExecutionRow } from "@/lib/execution/monitor-model"
import { RunMasthead } from "./run-masthead"

const row: UnifiedExecutionRow = {
  rowId: "r",
  source: "journal",
  nativeId: "r",
  kind: "team",
  label: "Ship the export fix",
  status: "done",
  startedAt: 1_000,
  endedAt: 91_000,
  cancellable: false,
}

it("names the run, how it stands, and where else to look", () => {
  render(
    <RunMasthead
      row={row}
      links={[{ href: "/chat?s=1", label: "Open conversation" }]}
      controls={<button type="button">Retry</button>}
    />
  )
  const masthead = screen.getByTestId("run-masthead")
  expect(screen.getByRole("heading", { level: 2, name: "Ship the export fix" })).toBeVisible()
  expect(masthead).toHaveTextContent("Done")
  expect(masthead).toHaveTextContent(/Squad · .*1m/)
  expect(screen.getByRole("link", { name: "Open conversation" })).toHaveAttribute(
    "href",
    "/chat?s=1"
  )
  expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled()
})

it("gives no duration while the run is going", () => {
  render(<RunMasthead row={{ ...row, status: "running", endedAt: undefined }} links={[]} />)
  expect(screen.getByTestId("run-masthead")).toHaveTextContent("Running")
  expect(screen.getByTestId("run-masthead")).not.toHaveTextContent("1m")
  expect(screen.queryByRole("link")).not.toBeInTheDocument()
})
