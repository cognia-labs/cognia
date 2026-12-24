/** @jest-environment jsdom */
import { fireEvent, render, screen, within } from "@testing-library/react"

import type { UnifiedExecutionRow } from "@/lib/execution/monitor-model"
import { RunListPane, type RunListPaneProps } from "./run-list-pane"

const row = (id: string, over: Partial<UnifiedExecutionRow> = {}): UnifiedExecutionRow => ({
  rowId: `journal:${id}`,
  source: "journal",
  nativeId: id,
  runId: id,
  kind: "team",
  label: `Run ${id}`,
  status: "running",
  startedAt: Date.now(),
  cancellable: false,
  ...over,
})
const onSelect = jest.fn()
const pane = (over: Partial<RunListPaneProps> = {}) =>
  render(
    <RunListPane
      rows={[{ row: row("a"), depth: 0 }]}
      onSelect={onSelect}
      status={{
        value: "all",
        total: 7,
        counts: { running: 1, waiting: 2, failed: 1, finished: 3 },
        onChange: jest.fn(),
      }}
      {...over}
    />
  )

beforeEach(() => onSelect.mockReset())

it("is one flat list when nothing waits: no group, no second heading", () => {
  pane()
  expect(screen.queryByTestId("runs-need-you")).not.toBeInTheDocument()
  expect(screen.queryByRole("heading")).not.toBeInTheDocument()
  const list = screen.getByRole("list", { name: "Agent Runs" })
  expect(within(list).getByRole("button", { name: /Run a.*Running · Squad/ })).toBeVisible()
})

it("puts waiting runs first, says what each asks, and counts what is not listed as a run", () => {
  pane({
    waiting: [
      {
        row: row("b", { status: "waiting" }),
        interrupt: { type: "plan_approval", title: "plan", reviewKind: "plan" },
      },
      { row: row("c", { status: "waiting" }) },
    ],
    waitingElsewhere: { content: <p>Bash wants to run</p>, count: 1 },
  })
  const group = screen.getByRole("region", { name: "Needs you" })
  expect(within(group).getByRole("heading")).toHaveTextContent("Needs you3")
  const [asked, unknown] = within(group).getAllByRole("button")
  expect(asked).toHaveTextContent("Plan approval")
  // The question is not known: its state is what can be said.
  expect(unknown).toHaveTextContent("Waiting")
  expect(group).toHaveTextContent("Bash wants to run")
  expect(screen.getByRole("heading", { name: "Other runs" })).toBeInTheDocument()
})

it("marks the selected run and opens one by the id a link carries", () => {
  pane({
    rows: [
      { row: row("a"), depth: 0 },
      { row: row("local", { runId: undefined }), depth: 6 },
    ],
    selectedRowId: "journal:a",
  })
  const [first, second] = within(screen.getByRole("list", { name: "Agent Runs" })).getAllByRole(
    "button"
  )
  expect(first).toHaveAttribute("aria-current", "true")
  expect(second).not.toHaveAttribute("aria-current")
  // Deeper than four levels indents no further.
  expect(second.style.paddingLeft).toBe("5.125rem")
  fireEvent.click(second)
  expect(onSelect).toHaveBeenCalledWith("local")
})

it("shows the counts of a pinned axis without offering to change it", () => {
  pane({
    status: {
      value: "all",
      total: 7,
      counts: { running: 1, waiting: 2, failed: 1, finished: 3 },
    },
  })
  const waiting = screen.getByRole("radio", { name: /Waiting/ })
  expect(waiting).toHaveTextContent("2")
  expect(waiting).toBeDisabled()
})
