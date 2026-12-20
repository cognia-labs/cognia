"use client"

// The Recharts half of the plugin Data tab: the calls sparkline in the KPI
// ribbon, the calls/failures area chart and the latency percentile bars.
//
// This file is the only one in the tab that imports `recharts`, and the tab
// reaches it through `next/dynamic`, so opening a plugin's page does not pull
// the charting library into the workspace bundle. Everything here draws what
// it is given: the numbers come from `usePluginTelemetry`, and every label and
// date arrives already localized from the caller.

import { useId, useMemo } from "react"
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  LabelList,
  Line,
  LineChart,
  XAxis,
  YAxis,
} from "recharts"

import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart"
import type { PluginTelemetrySeriesPoint } from "@/lib/plugin/telemetry/query"

const SPARKLINE_CONFIG = {
  calls: { color: "var(--chart-1)" },
} satisfies ChartConfig

export interface TelemetrySparklineProps {
  values: readonly number[]
}

/** A decorative trend line; the number beside it carries the meaning. */
export function TelemetrySparkline({ values }: TelemetrySparklineProps) {
  const data = useMemo(() => values.map((calls, index) => ({ index, calls })), [values])
  return (
    <ChartContainer
      config={SPARKLINE_CONFIG}
      className="aspect-auto h-6 w-[72px] shrink-0"
      initialDimension={{ width: 72, height: 24 }}
      aria-hidden="true"
      data-testid="telemetry-sparkline"
    >
      <LineChart data={data} margin={{ top: 2, right: 2, bottom: 2, left: 2 }}>
        <YAxis hide domain={[0, "dataMax"]} />
        <Line
          dataKey="calls"
          type="monotone"
          stroke="var(--color-calls)"
          strokeWidth={1.5}
          dot={false}
          isAnimationActive={false}
        />
      </LineChart>
    </ChartContainer>
  )
}

export interface TelemetryCallsChartProps {
  series: readonly PluginTelemetrySeriesPoint[]
  callsLabel: string
  failuresLabel: string
  /** Axis tick for a bucket start. */
  formatTick: (start: number) => string
  /** Tooltip heading for a bucket start. */
  formatLabel: (start: number) => string
  formatCount: (count: number) => string
}

export function TelemetryCallsChart({
  series,
  callsLabel,
  failuresLabel,
  formatTick,
  formatLabel,
  formatCount,
}: TelemetryCallsChartProps) {
  const gradient = useId().replace(/:/g, "")
  const config = useMemo(
    () =>
      ({
        calls: { label: callsLabel, color: "var(--chart-1)" },
        failures: { label: failuresLabel, color: "var(--destructive)" },
      }) satisfies ChartConfig,
    [callsLabel, failuresLabel]
  )
  const data = useMemo(() => series.map((point) => ({ ...point })), [series])

  return (
    <ChartContainer
      config={config}
      className="aspect-auto h-40 w-full"
      initialDimension={{ width: 320, height: 160 }}
      data-testid="telemetry-calls-chart"
    >
      <AreaChart data={data} margin={{ top: 8, right: 4, bottom: 0, left: 0 }}>
        <defs>
          <linearGradient id={`${gradient}-calls`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--color-calls)" stopOpacity={0.3} />
            <stop offset="100%" stopColor="var(--color-calls)" stopOpacity={0.02} />
          </linearGradient>
          <linearGradient id={`${gradient}-failures`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--color-failures)" stopOpacity={0.35} />
            <stop offset="100%" stopColor="var(--color-failures)" stopOpacity={0.04} />
          </linearGradient>
        </defs>
        <CartesianGrid vertical={false} strokeDasharray="3 3" />
        <XAxis
          dataKey="start"
          tickLine={false}
          axisLine={false}
          tickMargin={6}
          minTickGap={28}
          tickFormatter={(value) => formatTick(Number(value))}
        />
        <YAxis
          tickLine={false}
          axisLine={false}
          width={36}
          allowDecimals={false}
          tickFormatter={(value) => formatCount(Number(value))}
        />
        <ChartTooltip
          cursor={false}
          content={
            <ChartTooltipContent
              indicator="dot"
              labelFormatter={(_, payload) => {
                const start = (payload?.[0]?.payload as PluginTelemetrySeriesPoint | undefined)
                  ?.start
                return typeof start === "number" ? formatLabel(start) : null
              }}
            />
          }
        />
        <Area
          dataKey="calls"
          type="monotone"
          stroke="var(--color-calls)"
          strokeWidth={1.5}
          fill={`url(#${gradient}-calls)`}
          isAnimationActive={false}
        />
        <Area
          dataKey="failures"
          type="monotone"
          stroke="var(--color-failures)"
          strokeWidth={1.5}
          fill={`url(#${gradient}-failures)`}
          isAnimationActive={false}
        />
      </AreaChart>
    </ChartContainer>
  )
}

export interface TelemetryLatencyRow {
  /** Category label on the axis, e.g. "P95". */
  label: string
  ms: number
}

export interface TelemetryLatencyChartProps {
  rows: readonly TelemetryLatencyRow[]
  valueLabel: string
  formatMs: (ms: number) => string
}

/** Horizontal bars, one per percentile, each labelled with its value. */
export function TelemetryLatencyChart({ rows, valueLabel, formatMs }: TelemetryLatencyChartProps) {
  const config = useMemo(
    () => ({ ms: { label: valueLabel, color: "var(--chart-2)" } }) satisfies ChartConfig,
    [valueLabel]
  )
  const data = useMemo(() => rows.map((row) => ({ ...row })), [rows])
  const height = rows.length * 26 + 4

  return (
    <ChartContainer
      config={config}
      className="aspect-auto w-full"
      style={{ height }}
      initialDimension={{ width: 240, height }}
      data-testid="telemetry-latency-chart"
    >
      <BarChart data={data} layout="vertical" margin={{ top: 0, right: 64, bottom: 0, left: 0 }}>
        <XAxis type="number" dataKey="ms" hide domain={[0, "dataMax"]} />
        <YAxis
          type="category"
          dataKey="label"
          tickLine={false}
          axisLine={false}
          width={36}
          className="font-mono"
        />
        <Bar
          dataKey="ms"
          fill="var(--color-ms)"
          radius={4}
          barSize={10}
          isAnimationActive={false}
        >
          <LabelList
            dataKey="ms"
            position="right"
            offset={6}
            className="fill-foreground tabular-nums"
            fontSize={11}
            formatter={(value) => formatMs(Number(value))}
          />
        </Bar>
      </BarChart>
    </ChartContainer>
  )
}
