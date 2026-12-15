/** @jest-environment jsdom */
import { fireEvent, render, screen, within } from "@testing-library/react"
import { chatSwitchPerformance } from "@/lib/perf/chat-switch-performance"
import { viewReadiness } from "@/lib/perf/view-readiness"
import { PERF_NAMESPACE } from "@/lib/perf/perf-marker"
import type { RendererMeasurementEntry } from "@/lib/perf/renderer-collector"
import { PerfRendererTimingsTable } from "./perf-renderer-timings-table"

function store() {
  const map = new Map<string, RendererMeasurementEntry[]>([
    [`${PERF_NAMESPACE}chat:turn`, [{ name: "", duration: 1200, startTime: 1 }]],
    [`${PERF_NAMESPACE}react:chat:list`, [{ name: "", duration: 8, startTime: 2 }]],
  ])
  return {
    map,
    read: () => map,
    clear: jest.fn(() => map.clear()),
  }
}

describe("PerfRendererTimingsTable", () => {
  afterEach(() => viewReadiness.clearOutcomes())

  it("shows local rates for closed attempts and clears them even without timing entries", () => {
    const { map, read, clear } = store()
    map.clear()
    viewReadiness.recordOutcome("search", "empty")
    viewReadiness.recordOutcome("search", "ready")
    viewReadiness.recordOutcome("search", "cancelled")
    viewReadiness.recordOutcome("search", "error")
    viewReadiness.begin("search", "query", { scopeKey: "private-key" })
    window.dispatchEvent(new Event("pagehide"))
    render(<PerfRendererTimingsTable readMeasurements={read} onClear={clear} version={1} />)
    const table = screen.getByRole("table", { name: "View outcomes" })
    expect(
      within(table)
        .getAllByRole("cell")
        .map((cell) => cell.textContent)
    ).toEqual(["Search", "5", "40.0%", "20.0%", "20.0%", "20.0%"])
    fireEvent.click(screen.getByRole("button", { name: "Clear" }))
    expect(screen.queryByRole("table", { name: "View outcomes" })).not.toBeInTheDocument()
    expect(clear).toHaveBeenCalledTimes(1)
  })

  it("counts an abandoned chat switch once at pagehide", () => {
    const { read, clear } = store()
    chatSwitchPerformance.begin("private-session", "first-open")
    window.dispatchEvent(new Event("pagehide"))
    window.dispatchEvent(new Event("pagehide"))
    render(<PerfRendererTimingsTable readMeasurements={read} onClear={clear} version={1} />)
    const table = screen.getByRole("table", { name: "View outcomes" })
    expect(
      within(table)
        .getAllByRole("cell")
        .map((cell) => cell.textContent)
    ).toEqual(["Conversation switches", "1", "0%", "0%", "0%", "100.0%"])
  })

  it("lists renderer measures with their category", () => {
    const { read, clear } = store()
    render(<PerfRendererTimingsTable readMeasurements={read} onClear={clear} version={1} />)
    expect(screen.getByTestId("perf-renderer-timing-chat:turn")).toHaveTextContent("Conversation")
    expect(screen.getByTestId("perf-renderer-timing-chat:turn")).toHaveTextContent("1.20 s")
    expect(screen.getByTestId("perf-renderer-timing-react:chat:list")).toHaveTextContent("Render")
  })

  it("filters by category", () => {
    const { read, clear } = store()
    render(<PerfRendererTimingsTable readMeasurements={read} onClear={clear} version={1} />)
    fireEvent.click(screen.getByTestId("perf-renderer-timings-filter-react"))
    expect(screen.queryByTestId("perf-renderer-timing-chat:turn")).not.toBeInTheDocument()
    expect(screen.getByTestId("perf-renderer-timings-filter-react")).toHaveAttribute(
      "aria-pressed",
      "true"
    )
  })

  it("re-reads the collector when the version changes", () => {
    const { map, read, clear } = store()
    const { rerender } = render(
      <PerfRendererTimingsTable readMeasurements={read} onClear={clear} version={1} />
    )
    map.set(`${PERF_NAMESPACE}chat:dispatch-latency`, [{ name: "", duration: 3, startTime: 3 }])
    rerender(<PerfRendererTimingsTable readMeasurements={read} onClear={clear} version={2} />)
    expect(screen.getByTestId("perf-renderer-timing-chat:dispatch-latency")).toBeInTheDocument()
  })

  it("clears immediately and then shows the empty state", () => {
    const { read, clear } = store()
    render(<PerfRendererTimingsTable readMeasurements={read} onClear={clear} version={1} />)
    fireEvent.click(screen.getByTestId("perf-renderer-timings-clear"))
    expect(clear).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("perf-renderer-timings-empty")).toBeInTheDocument()
    expect(screen.getByTestId("perf-renderer-timings-clear")).toBeDisabled()
  })
})
