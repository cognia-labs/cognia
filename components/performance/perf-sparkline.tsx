"use client"

/**
 * PerfSparkline — the shared tiny filled-area trend used across the perf panel:
 * the overview metric tiles, the per-worker busy rows, and the per-process CPU
 * column. One implementation instead of the two near-identical inline charts
 * that used to live in `perf-metric-tile` and `perf-runtime-tab`.
 *
 * The caller sizes it via `className` (e.g. `h-8 w-16`); the chart fills its box.
 *
 * The chart itself (`perf-sparkline-chart.tsx`, recharts) loads on first use.
 * The status bar draws this in every desktop window, and a static import put
 * the whole chart library in the shell every route ships, the public share and
 * status pages included. The box is laid out at its final size while the chunk
 * loads, so nothing shifts when the line appears.
 */

import dynamic from "next/dynamic"
import { cn } from "@/lib/utils"
import type { PerfSparklineChartProps } from "./perf-sparkline-chart"

const PerfSparklineChart = dynamic<PerfSparklineChartProps>(
  () => import("./perf-sparkline-chart").then((module) => module.PerfSparklineChart),
  { ssr: false }
)

export interface PerfSparklineProps {
  /** Series values, oldest → newest; `null` breaks the line (an unmeasured interval). */
  points: readonly (number | null)[]
  /** Stroke/fill color (resolved oklch/hex string). */
  color: string
  strokeWidth?: number
  fillOpacity?: number
  /** Sizing/spacing classes for the wrapper box (e.g. `"h-8 w-16 shrink-0"`). */
  className?: string
  "data-testid"?: string
}

export function PerfSparkline({
  points,
  color,
  strokeWidth = 1.5,
  fillOpacity = 0.18,
  className,
  "data-testid": testId,
}: PerfSparklineProps) {
  return (
    <div className={cn("h-8 w-16", className)} data-testid={testId}>
      <PerfSparklineChart
        points={points}
        color={color}
        strokeWidth={strokeWidth}
        fillOpacity={fillOpacity}
      />
    </div>
  )
}
