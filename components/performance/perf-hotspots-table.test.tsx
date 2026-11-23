/**
 * @jest-environment jsdom
 */

import React from "react"
import { render, screen, fireEvent, within, waitFor } from "@testing-library/react"

const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
  },
}))
import { PerfHotspotsTable } from "./perf-hotspots-table"
import type { PerfHistogramBucket, SpanSnapshot } from "@/lib/perf/backend/types"
import { DISTRIBUTION_BIN_COUNT } from "@/lib/perf/histogram"

function span(
  name: string,
  totalMs: number,
  errors = 0,
  buckets: PerfHistogramBucket[] = []
): SpanSnapshot {
  return {
    name,
    count: 10,
    errorCount: errors,
    totalMs,
    avgMs: totalMs / 10,
    minMs: 1,
    maxMs: totalMs,
    p50Ms: totalMs / 20,
    p95Ms: totalMs / 12,
    p50AtLeast: false,
    p95AtLeast: false,
    lastTsMs: 0,
    buckets,
  }
}

describe("PerfHotspotsTable", () => {
  it("shows empty state + hint when there are no spans", () => {
    render(<PerfHotspotsTable spans={[]} />)
    expect(screen.getByTestId("perf-hot-empty")).toBeInTheDocument()
  })

  it("pins and truncates the span name instead of letting it widen the table", () => {
    render(<PerfHotspotsTable spans={[span("a.very.long.span.name", 10, 0)]} />)
    const cell = screen.getByTestId("perf-hot-row-a.very.long.span.name").querySelector("td")!
    expect(cell).toHaveClass("sticky", "left-0")
    expect(cell).toHaveAttribute("title", "a.very.long.span.name")
  })

  it("renders a row per span and an error badge only when errors > 0", () => {
    render(<PerfHotspotsTable spans={[span("ocr.extract", 100, 2), span("vector.query", 50, 0)]} />)
    expect(screen.getByTestId("perf-hot-row-ocr.extract")).toBeInTheDocument()
    expect(screen.getByTestId("perf-hot-row-vector.query")).toBeInTheDocument()
    // error badge "2" present for the first, "0" plain text for the second.
    expect(screen.getByText("2")).toBeInTheDocument()
  })

  it("draws a full-width bar for the heaviest span", () => {
    render(<PerfHotspotsTable spans={[span("a", 100), span("b", 25)]} />)
    expect(screen.getByTestId("perf-hot-bar-a")).toHaveStyle({ width: "100%" })
    expect(screen.getByTestId("perf-hot-bar-b")).toHaveStyle({ width: "25%" })
  })

  it("defaults to total-desc and toggles to ascending on click", () => {
    render(<PerfHotspotsTable spans={[span("a", 100), span("b", 25)]} />)
    let rows = screen.getAllByTestId(/perf-hot-row-/)
    expect(rows[0]).toHaveAttribute("data-testid", "perf-hot-row-a")
    fireEvent.click(within(screen.getByTestId("perf-hot-th-totalMs")).getByRole("button"))
    rows = screen.getAllByTestId(/perf-hot-row-/)
    expect(rows[0]).toHaveAttribute("data-testid", "perf-hot-row-b")
  })

  it("renders a latency-distribution sparkbar per span on the shared axis", () => {
    const buckets = [
      { lowerUs: 963, upperUs: 1060, count: 8 },
      { lowerUs: 15416587515, upperUs: null, count: 2 },
    ]
    render(<PerfHotspotsTable spans={[span("a", 100, 0, buckets)]} />)
    const bars = Array.from(screen.getByTestId("perf-hot-dist-a").children) as HTMLElement[]
    expect(bars).toHaveLength(DISTRIBUTION_BIN_COUNT)
    expect(bars.filter((bar) => bar.style.opacity === "1")).toHaveLength(2)
    expect(bars.at(-1)).toHaveStyle({ height: "25%" })
  })

  it("marks a percentile that fell in the overflow bucket as a lower bound", () => {
    render(
      <PerfHotspotsTable
        spans={[{ ...span("wait", 100), p95Ms: 15416587.515, p95AtLeast: true }]}
      />
    )
    expect(screen.getByTestId("perf-hot-row-wait")).toHaveTextContent("≥ 15416.59 s")
  })

  it("sorts by name when requested", () => {
    render(<PerfHotspotsTable spans={[span("zeta", 100), span("alpha", 25)]} />)
    fireEvent.click(within(screen.getByTestId("perf-hot-th-name")).getByRole("button"))
    const rows = screen.getAllByTestId(/perf-hot-row-/)
    expect(rows[0]).toHaveAttribute("data-testid", "perf-hot-row-alpha")
  })

  it("explains that statistics are cumulative and hides reset without a resettable host", () => {
    render(<PerfHotspotsTable spans={[span("ocr.extract", 100)]} />)
    expect(screen.getByTestId("perf-hotspots")).toHaveTextContent("cumulative")
    expect(screen.queryByTestId("perf-hot-reset")).not.toBeInTheDocument()
  })

  it("resets the host's span registry only after confirmation", async () => {
    const onReset = jest.fn(async () => {})
    render(<PerfHotspotsTable spans={[span("ocr.extract", 100)]} onReset={onReset} />)
    fireEvent.click(screen.getByTestId("perf-hot-reset"))
    expect(onReset).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByTestId("perf-hot-reset-confirm"))
    await waitFor(() => expect(onReset).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Hotspot statistics reset."))
  })

  it("reports a failed reset", async () => {
    const onReset = jest.fn(async () => {
      throw new Error("host gone")
    })
    render(<PerfHotspotsTable spans={[span("ocr.extract", 100)]} onReset={onReset} />)
    fireEvent.click(screen.getByTestId("perf-hot-reset"))
    fireEvent.click(await screen.findByTestId("perf-hot-reset-confirm"))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Could not reset hotspot statistics: host gone")
    )
  })
})
