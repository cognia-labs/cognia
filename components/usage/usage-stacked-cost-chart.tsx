"use client"

/**
 * Daily cost stacked by one axis (model, surface, provider).
 *
 * The total-only bar answers "which day was expensive"; the stack answers
 * "expensive because of what", which is how the OpenAI and Anthropic usage
 * pages lay out the same data. Series come pre-ranked from
 * {@link buildDailyStack}, already capped with an "other" bucket, so this file
 * only draws. Colours cycle the theme's chart palette, and the legend is a
 * plain list so it wraps instead of overflowing a narrow settings pane.
 */

import { useMemo } from "react"
import { useTranslations } from "next-intl"
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"

import { useThemeColors } from "@/hooks/logging/use-theme-colors"
import { paletteColor } from "@/lib/observability/chart-palette"
import { CHART_MARGINS, TOOLTIP_STYLE } from "@/lib/observability/chart-config"
import { formatBucketCost } from "@/lib/usage/session-analytics"
import { OTHER_SERIES_KEY, type DailyStack } from "@/lib/usage/usage-insights"
import { formatCostInCurrency } from "@/types/system/usage"

export interface UsageStackedCostChartProps {
  stack: DailyStack
  /** Display label for a series key ({@link OTHER_SERIES_KEY} is handled here). */
  labelFor: (key: string) => string
  /** Disable bar animation (reduced motion). */
  reduce?: boolean
  testid?: string
  formatCostUsd?: (usd: number) => string
  formatCostBucket?: (costUsd: number, unpricedTurns: number, turns: number) => string
}

/**
 * Recharts keys on `dataKey` paths, and a model id such as `gpt-4.1` would be
 * read as a nested path. Series are addressed by index instead.
 */
function seriesField(index: number): string {
  return `s${index}`
}

/**
 * One series' cost on one day, as the tooltip shows it: "—" when none of its
 * turns has a known price and "≥" when some lack one, never "Free" for spend
 * that was merely unpriced (ADR-0253 §10). `point` is the chart row, which
 * carries each series' turn (`t<i>`) and unpriced-turn (`u<i>`) counts.
 */
export function formatSeriesCost(
  value: number,
  dataKey: unknown,
  point: Record<string, unknown> | undefined,
  formatCostUsd?: (usd: number) => string,
  formatCostBucket?: (costUsd: number, unpricedTurns: number, turns: number) => string
): string {
  const index = typeof dataKey === "string" ? /^s(\d+)$/.exec(dataKey)?.[1] : undefined
  if (index === undefined || !point) {
    return formatCostUsd ? formatCostUsd(value) : formatCostInCurrency(value, "USD")
  }
  return (formatCostBucket ?? formatBucketCost)(
    value,
    Number(point[`u${index}`] ?? 0),
    Number(point[`t${index}`] ?? 0)
  )
}

export function UsageStackedCostChart({
  stack,
  labelFor,
  reduce = false,
  testid = "usage-stacked-chart",
  formatCostUsd,
  formatCostBucket,
}: UsageStackedCostChartProps) {
  const t = useTranslations("usageInsights.stack")
  const colors = useThemeColors()
  const label = (key: string) => (key === OTHER_SERIES_KEY ? t("other") : labelFor(key))

  const data = useMemo(
    () =>
      stack.days.map((day) => {
        const point: Record<string, number | string> = { date: day.date, total: day.total }
        stack.keys.forEach((key, i) => {
          point[seriesField(i)] = day.values[key] ?? 0
          point[`t${i}`] = day.turns[key] ?? 0
          point[`u${i}`] = day.unpriced[key] ?? 0
        })
        return point
      }),
    [stack]
  )

  return (
    <div className="space-y-2" data-testid={testid}>
      <div className="h-52">
        <ResponsiveContainer
          width="100%"
          height="100%"
          minWidth={1}
          minHeight={1}
          initialDimension={{ width: 320, height: 208 }}
        >
          <BarChart data={data} margin={CHART_MARGINS.compact}>
            <XAxis dataKey="date" hide />
            <YAxis
              width={48}
              tick={{ fontSize: 11 }}
              tickFormatter={(v) =>
                Number(v) === 0
                  ? "0"
                  : formatCostUsd
                    ? formatCostUsd(Number(v))
                    : formatCostInCurrency(Number(v), "USD")
              }
            />
            <Tooltip
              contentStyle={TOOLTIP_STYLE.contentStyle}
              labelStyle={TOOLTIP_STYLE.labelStyle}
              itemStyle={TOOLTIP_STYLE.itemStyle}
              formatter={(value, name, item) => [
                formatSeriesCost(
                  Number(value),
                  item?.dataKey,
                  item?.payload as Record<string, unknown> | undefined,
                  formatCostUsd,
                  formatCostBucket
                ),
                name,
              ]}
            />
            {stack.keys.map((key, i) => (
              <Bar
                key={key}
                dataKey={seriesField(i)}
                name={label(key)}
                stackId="cost"
                fill={paletteColor(colors, i)}
                radius={i === stack.keys.length - 1 ? [4, 4, 0, 0] : undefined}
                isAnimationActive={!reduce}
              />
            ))}
          </BarChart>
        </ResponsiveContainer>
      </div>
      <ul
        className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground"
        aria-label={t("legend")}
        data-testid={`${testid}-legend`}
      >
        {stack.keys.map((key, i) => (
          <li key={key} className="flex min-w-0 items-center gap-1.5">
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-sm"
              style={{ backgroundColor: paletteColor(colors, i) }}
            />
            <span className="max-w-[12rem] truncate" title={label(key)}>
              {label(key)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
