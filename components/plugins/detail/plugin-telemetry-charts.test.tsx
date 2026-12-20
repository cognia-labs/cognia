/**
 * @jest-environment jsdom
 */

import type { ReactNode } from "react"
import { render, screen } from "@testing-library/react"

// Recharts measures its container and jsdom reports 0×0, so the primitives are
// stubbed: each one records the props this file hands it, which is what these
// components own (data shape, keys, formatters). Recharts' drawing is its own.
const mockCaptured: Record<string, Array<Record<string, unknown>>> = {}
// A chart stub is an <svg> (its children include <defs>), an element stub a <g>.
function mockRecord(name: string, chart = false) {
  return function Stub(props: Record<string, unknown> & { children?: ReactNode }) {
    ;(mockCaptured[name] ??= []).push(props)
    const Tag = chart ? "svg" : "g"
    return (
      <Tag
        data-testid={`rc-${name}`}
        data-points={Array.isArray(props.data) ? props.data.length : 0}
      >
        {props.children}
      </Tag>
    )
  }
}
jest.mock("recharts", () => ({
  ResponsiveContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Tooltip: () => null,
  AreaChart: mockRecord("AreaChart", true),
  Area: mockRecord("Area"),
  BarChart: mockRecord("BarChart", true),
  Bar: mockRecord("Bar"),
  LineChart: mockRecord("LineChart", true),
  Line: mockRecord("Line"),
  LabelList: mockRecord("LabelList"),
  CartesianGrid: () => null,
  XAxis: mockRecord("XAxis"),
  YAxis: mockRecord("YAxis"),
}))

import {
  TelemetryCallsChart,
  TelemetryLatencyChart,
  TelemetrySparkline,
} from "./plugin-telemetry-charts"

beforeEach(() => {
  for (const key of Object.keys(mockCaptured)) delete mockCaptured[key]
})

describe("TelemetrySparkline", () => {
  it("plots one point per value and hides itself from assistive tech", () => {
    render(<TelemetrySparkline values={[1, 4, 2]} />)
    expect(screen.getByTestId("rc-LineChart")).toHaveAttribute("data-points", "3")
    expect(mockCaptured.Line?.[0]).toMatchObject({ dataKey: "calls", isAnimationActive: false })
    expect(screen.getByTestId("telemetry-sparkline")).toHaveAttribute("aria-hidden", "true")
  })
})

describe("TelemetryCallsChart", () => {
  const series = [
    { start: 1_000, calls: 4, failures: 1 },
    { start: 2_000, calls: 0, failures: 0 },
  ]

  it("draws calls and failures over every bucket", () => {
    render(
      <TelemetryCallsChart
        series={series}
        callsLabel="Calls"
        failuresLabel="Failures"
        formatTick={(start) => `t${start}`}
        formatLabel={(start) => `l${start}`}
        formatCount={(count) => `n${count}`}
      />
    )
    expect(screen.getByTestId("rc-AreaChart")).toHaveAttribute("data-points", "2")
    expect(mockCaptured.Area?.map((props) => props.dataKey)).toEqual(["calls", "failures"])
  })

  it("formats axis ticks through the caller's formatters", () => {
    render(
      <TelemetryCallsChart
        series={series}
        callsLabel="Calls"
        failuresLabel="Failures"
        formatTick={(start) => `t${start}`}
        formatLabel={(start) => `l${start}`}
        formatCount={(count) => `n${count}`}
      />
    )
    const xAxis = mockCaptured.XAxis?.[0] as { tickFormatter: (v: unknown) => string }
    const yAxis = mockCaptured.YAxis?.[0] as { tickFormatter: (v: unknown) => string }
    expect(xAxis.tickFormatter(1_000)).toBe("t1000")
    expect(yAxis.tickFormatter(3)).toBe("n3")
  })
})

describe("TelemetryLatencyChart", () => {
  it("draws one labelled bar per percentile", () => {
    render(
      <TelemetryLatencyChart
        rows={[
          { label: "P50", ms: 12 },
          { label: "P99", ms: 480 },
        ]}
        valueLabel="Latency"
        formatMs={(ms) => `${ms} ms`}
      />
    )
    expect(screen.getByTestId("rc-BarChart")).toHaveAttribute("data-points", "2")
    expect(mockCaptured.BarChart?.[0]).toMatchObject({ layout: "vertical" })
    const label = mockCaptured.LabelList?.[0] as { formatter: (v: unknown) => string }
    expect(label.formatter(480)).toBe("480 ms")
    expect(screen.getByTestId("telemetry-latency-chart")).toHaveStyle({ height: "56px" })
  })
})
