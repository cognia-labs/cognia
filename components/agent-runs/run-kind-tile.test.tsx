/** @jest-environment jsdom */
import { render } from "@testing-library/react"

import {
  EXECUTION_FILTER_KINDS,
  type UnifiedExecutionRow,
  type UnifiedExecutionStatus,
} from "@/lib/execution/monitor-model"
import { filterKindLabelKey } from "@/lib/execution/cockpit-model"
import { RUN_KIND_ICONS, RunKindTile } from "./run-kind-tile"

const row = (over: Partial<UnifiedExecutionRow> = {}): UnifiedExecutionRow => ({
  rowId: "r",
  source: "journal",
  nativeId: "r",
  kind: "team",
  label: "Ship it",
  status: "running",
  startedAt: 0,
  cancellable: false,
  ...over,
})
const dot = (status: UnifiedExecutionStatus) => {
  const { container } = render(<RunKindTile row={row({ status })} />)
  return container.firstElementChild!.lastElementChild!
}

it("has an icon for every kind the list can be filtered by", () => {
  for (const kind of EXECUTION_FILTER_KINDS)
    expect(RUN_KIND_ICONS).toHaveProperty(filterKindLabelKey(kind))
})

it("draws the kind and is silent: the row beside it says both in words", () => {
  const { container } = render(<RunKindTile row={row()} className="size-10" />)
  expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true")
  expect(container.firstElementChild).toHaveClass("size-10")
  expect(container.querySelector("svg.lucide-users")).toBeInTheDocument()
})

it("falls back to the neutral icon for a kind it does not know", () => {
  const { container } = render(<RunKindTile row={row({ kind: "from-the-future" })} />)
  expect(container.querySelector("svg.lucide-activity")).toBeInTheDocument()
})

it("moves only while the run does, and colours only what went wrong or waits", () => {
  expect(dot("running")).toHaveClass("animate-pulse", "motion-reduce:animate-none", "bg-info")
  expect(dot("waiting")).toHaveClass("bg-warning")
  expect(dot("waiting")).not.toHaveClass("animate-pulse")
  expect(dot("error")).toHaveClass("bg-destructive")
  expect(dot("cancelled")).toHaveClass("bg-muted-foreground/50")
})
