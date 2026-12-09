"use client"

import { Bar, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"

import { CHART_MARGINS, TOOLTIP_STYLE } from "@/lib/observability/chart-config"
import { formatCost, formatTokens } from "@/types/system/usage"

export interface SessionCostTimelineChartDatum {
  turn: number
  cost: number | null
  context: number
}

export interface SessionCostTimelineChartProps {
  data: readonly SessionCostTimelineChartDatum[]
  costColor: string
  contextColor: string
  costLabel: string
  contextLabel: string
  formatTurnLabel: (turn: number) => string
  isAnimationActive: boolean
}

export function SessionCostTimelineChart({
  data,
  costColor,
  contextColor,
  costLabel,
  contextLabel,
  formatTurnLabel,
  isAnimationActive,
}: SessionCostTimelineChartProps) {
  return (
    <ResponsiveContainer
      width="100%"
      height="100%"
      minWidth={1}
      minHeight={1}
      initialDimension={{ width: 320, height: 160 }}
    >
      <ComposedChart data={[...data]} margin={CHART_MARGINS.compact}>
        <XAxis dataKey="turn" tick={{ fontSize: 10 }} />
        <YAxis
          yAxisId="cost"
          width={44}
          tick={{ fontSize: 10 }}
          tickFormatter={(v) => (Number(v) === 0 ? "0" : formatCost(Number(v)))}
        />
        <YAxis
          yAxisId="context"
          orientation="right"
          width={40}
          tick={{ fontSize: 10 }}
          tickFormatter={(v) => formatTokens(Number(v))}
        />
        <Tooltip
          contentStyle={TOOLTIP_STYLE.contentStyle}
          labelStyle={TOOLTIP_STYLE.labelStyle}
          itemStyle={TOOLTIP_STYLE.itemStyle}
          labelFormatter={(v) => formatTurnLabel(Number(v))}
          formatter={(value, name) =>
            name === contextLabel
              ? [formatTokens(Number(value)), name]
              : [value == null ? "—" : formatCost(Number(value)), name]
          }
        />
        <Bar
          yAxisId="cost"
          dataKey="cost"
          name={costLabel}
          fill={costColor}
          radius={[3, 3, 0, 0]}
          isAnimationActive={isAnimationActive}
        />
        <Line
          yAxisId="context"
          dataKey="context"
          name={contextLabel}
          type="linear"
          stroke={contextColor}
          strokeWidth={1.5}
          dot={false}
          isAnimationActive={isAnimationActive}
        />
      </ComposedChart>
    </ResponsiveContainer>
  )
}
