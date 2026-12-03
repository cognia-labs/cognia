"use client"

/**
 * The recharts half of `PerfSparkline`, loaded on first use (see
 * `perf-sparkline.tsx`). It fills the box its wrapper lays out.
 */

import { useMemo } from "react"
import { Area, AreaChart, ResponsiveContainer } from "recharts"

export interface PerfSparklineChartProps {
  points: readonly (number | null)[]
  color: string
  strokeWidth: number
  fillOpacity: number
}

export function PerfSparklineChart({
  points,
  color,
  strokeWidth,
  fillOpacity,
}: PerfSparklineChartProps) {
  const data = useMemo(() => points.map((value, index) => ({ index, value })), [points])

  return (
    // `initialDimension` covers the first render. The non-zero minimums also
    // cover transient 0×0 ResizeObserver reports while the bottom status bar
    // is being collapsed or re-laid out.
    <ResponsiveContainer
      width="100%"
      height="100%"
      minWidth={1}
      minHeight={1}
      initialDimension={{ width: 64, height: 32 }}
    >
      <AreaChart data={data} margin={{ top: 1, right: 0, left: 0, bottom: 0 }}>
        <Area
          type="monotone"
          dataKey="value"
          stroke={color}
          strokeWidth={strokeWidth}
          fill={color}
          fillOpacity={fillOpacity}
          isAnimationActive={false}
          dot={false}
          connectNulls={false}
        />
      </AreaChart>
    </ResponsiveContainer>
  )
}
