/**
 * Expandable token/cost usage panel (`/usage`). Read-only — any key closes it.
 *
 * Beyond the per-turn / session rows it renders three visual sections, all from
 * pure helpers: a token-per-turn sparkline (`format/charts`), a prompt
 * composition bar (reused / new-cache / fresh / output), and a "top tools"
 * breakdown of the session's tool usage (`format/tool-stats`).
 */
import React from "react"
import { Box, Text } from "ink"
import { useCliLocale, useCliTranslations } from "../../i18n"
import { useModalInput } from "../../input/input-router"

import { PANEL_CHROME_ROWS, PanelViewport, usePanelScroll } from "../../hooks/usePanelScroll"
import {
  cacheSummary,
  contextComposition,
  formatCost,
  formatTokens,
  hasCacheTelemetry,
  modelUsageRows,
  sessionCacheSummary,
  usagePanelRows,
} from "../../format/usage"
import { contentRows } from "../../layout/terminal-layout"
import { sparkline, stackedBar } from "../../format/charts"
import { formatToolStatRow, topToolStats } from "../../format/tool-stats"
import { useTheme } from "../../theme/context"
import type { ThemePalette } from "../../theme/palette"
import type { ModelPricing } from "@cognia/provider-types/provider"
import type { SessionTotals, ToolStat, UsageInfo } from "../../state/types"
import { KeyValueRow, TopToolsBarList } from "./StatsSections"

/** Composition segments, in render order, with their palette token + legend labels. */
const COMPOSITION_LEGEND: {
  key: keyof ReturnType<typeof contextComposition>
  color: keyof ThemePalette
}[] = [
  { key: "cacheRead", color: "success" },
  { key: "cacheCreation", color: "warning" },
  { key: "fresh", color: "info" },
  { key: "output", color: "muted" },
]
function TokenTrend({ history }: { history: number[] }) {
  const theme = useTheme()
  const t = useCliTranslations("cliUiContext")
  if (history.length < 2) return null
  const min = Math.min(...history)
  const max = Math.max(...history)
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={theme.muted}>{t("usage.tokenTrend")}</Text>
      <Text>
        <Text color={theme.accent}>{sparkline(history, 40)}</Text>
        <Text color={theme.muted} dimColor>
          {"  "}
          {formatTokens(min)}–{formatTokens(max)}
          {t("usage.perTurn")}
        </Text>
      </Text>
    </Box>
  )
}

function CostTrend({ history }: { history: (number | null)[] }) {
  const theme = useTheme()
  const t = useCliTranslations("cliUiContext")
  // Only priced turns have a cost to plot — an unpriced turn (`null`) is
  // unknown, not $0, so it never drags the minimum down (ADR-0253 §10). Need
  // ≥2 priced points, and at least one above zero — an all-zero series (free
  // model) would just render a flat baseline with "$0.00" bounds. With no
  // priced turn the panel says nothing about cost at all.
  const priced = history.filter((c): c is number => c !== null)
  if (priced.length < 2 || priced.every((c) => c <= 0)) return null
  const unpriced = history.length - priced.length
  const min = Math.min(...priced)
  const max = Math.max(...priced)
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={theme.muted}>{t("usage.costTrend")}</Text>
      <Text>
        <Text color={theme.success}>{sparkline(priced, 40)}</Text>
        <Text color={theme.muted} dimColor>
          {"  "}
          {formatCost(min)}–{formatCost(max)}
          {t("usage.perTurn")}
          {unpriced > 0 ? ` · ${unpriced} ${t("usage.unpriced")}` : ""}
        </Text>
      </Text>
    </Box>
  )
}

function Composition({ usage }: { usage?: UsageInfo }) {
  const theme = useTheme()
  const t = useCliTranslations("cliUiContext")
  const comp = contextComposition(usage)
  const total = comp.cacheRead + comp.cacheCreation + comp.fresh + comp.output
  if (total === 0) return null
  const cache = cacheSummary(usage)
  const runs = stackedBar(
    COMPOSITION_LEGEND.map((seg) => ({ value: comp[seg.key], color: theme[seg.color] })),
    30
  )
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={theme.muted}>
        {t("usage.composition")}
        {usage?.inputTokens === undefined
          ? ""
          : comp.cacheRead > 0
            ? ` · ${Math.round(cache.hitRate * 100)}% ${t("usage.cached")}`
            : comp.cacheCreation > 0
              ? ` · ${t("usage.primed")}`
              : hasCacheTelemetry(usage)
                ? ` · ${t("usage.none")}`
                : ""}
      </Text>
      <Text>
        {runs.map((run, i) => (
          <Text key={i} color={run.color}>
            {run.text}
          </Text>
        ))}
      </Text>
      <Text dimColor>
        {COMPOSITION_LEGEND.filter((seg) => comp[seg.key] > 0).map((seg, i) => (
          <Text key={seg.key} color={theme[seg.color]}>
            {i > 0 ? "  " : ""}
            {t(`usage.${seg.key}Legend`)} {formatTokens(comp[seg.key])}
          </Text>
        ))}
      </Text>
    </Box>
  )
}

function SessionCache({ totals, reported }: { totals?: SessionTotals; reported: boolean }) {
  const theme = useTheme()
  const t = useCliTranslations("cliUiContext")
  if (!totals || !reported) return null
  const cache = sessionCacheSummary(totals)
  if (cache.promptTokens <= 0) return null
  const runs = stackedBar(
    [
      { value: cache.reusedTokens, color: theme.success },
      { value: cache.createdTokens, color: theme.warning },
      { value: cache.freshTokens, color: theme.info },
    ],
    30
  )
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={theme.muted}>{t("usage.sessionCache")}</Text>
      <Text>
        <Text color={theme.success}>
          {Math.round(cache.hitRate * 100)}% {t("usage.hit")}
        </Text>
        <Text dimColor>
          {" · "}
          {formatTokens(cache.reusedTokens)} {t("usage.cached")} /{" "}
          {formatTokens(cache.promptTokens)} {t("usage.prompt")}
        </Text>
      </Text>
      <Text>
        {runs.map((run, i) => (
          <Text key={i} color={run.color}>
            {run.text}
          </Text>
        ))}
      </Text>
      <Text dimColor>
        <Text color={theme.success}>
          {formatTokens(cache.reusedTokens)} {t("usage.cached")}
        </Text>
        <Text color={theme.warning}>
          {" "}
          {formatTokens(cache.createdTokens)} {t("usage.cacheCreationLegend")}
        </Text>
        <Text color={theme.info}>
          {" "}
          {formatTokens(cache.freshTokens)} {t("usage.freshLegend")}
        </Text>
      </Text>
    </Box>
  )
}

/**
 * Per-model cumulative breakdown — Claude Code's `/usage` "Usage by model"
 * section. One model per block: the id, then a dim detail line of input /
 * output / cache-read / cache-write tokens and its cost. Heaviest model first.
 */
function UsageByModel({ modelTotals }: { modelTotals: Record<string, SessionTotals> }) {
  const theme = useTheme()
  const t = useCliTranslations("cliUiContext")
  const rows = modelUsageRows(modelTotals)
  // A single model adds no information the Session rows don't already carry —
  // the breakdown earns its space only once two+ models have run.
  if (rows.length < 2) return null
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={theme.muted}>{t("usage.byModel")}</Text>
      {rows.map((row) => (
        <Box key={row.model} flexDirection="column">
          <Text color={theme.accent}>{row.model}</Text>
          <Text dimColor>
            {"  "}
            {t("usage.modelDetails", {
              input: row.input,
              output: row.output,
              read: row.cacheRead,
              write: row.cacheWrite,
              hit: row.cacheHit,
            })}{" "}
            · <Text color={theme.success}>{row.cost}</Text>
          </Text>
        </Box>
      ))}
    </Box>
  )
}

function TopTools({ toolStats }: { toolStats: Record<string, ToolStat> }) {
  const theme = useTheme()
  const items = topToolStats(toolStats, 5).map((row) => ({
    name: row.name,
    count: row.calls,
    label: formatToolStatRow(row),
    labelColor: row.errors > 0 ? theme.warning : undefined,
  }))
  return <TopToolsBarList items={items} />
}

export function UsagePanel({
  usage,
  model,
  totals,
  contextWindow,
  pricing,
  usageHistory = [],
  costHistory = [],
  toolStats = {},
  modelTotals = {},
  viewportRows,
  onClose,
}: {
  usage?: UsageInfo
  model?: string
  totals?: SessionTotals
  /** Per-model context window (from the catalog); falls back to the pattern table. */
  contextWindow?: number
  /** Resolved per-model pricing — lets the cost row show "—" (unknown) vs "$0.00" (free). */
  pricing?: Partial<ModelPricing>
  /** Per-turn token history for the trend sparkline (oldest → newest). */
  usageHistory?: number[]
  /** Per-turn USD cost history for the cost-trend sparkline (oldest → newest);
   * `null` marks an unpriced turn. */
  costHistory?: (number | null)[]
  /** Per-tool call/error tallies for the "top tools" breakdown. */
  toolStats?: Record<string, ToolStat>
  /** Per-model cumulative totals for the "Usage by model" breakdown. */
  modelTotals?: Record<string, SessionTotals>
  /** Test seam: viewport height in rows (defaults to the terminal height). */
  viewportRows?: number
  onClose: () => void
}) {
  const theme = useTheme()
  const t = useCliTranslations("cliUiContext")
  const viewport = Math.max(1, contentRows(viewportRows ?? 24, PANEL_CHROME_ROWS))
  const scroll = usePanelScroll(viewport)
  useModalInput((input, key) => {
    if (key.escape || key.return) return onClose()
    scroll.onKey(input, key)
  })
  const locale = useCliLocale()
  const rows = React.useMemo(
    () => usagePanelRows(usage, model, totals, contextWindow, pricing, locale),
    [usage, model, totals, contextWindow, pricing, locale]
  )
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1}>
      <Text bold color={theme.accent}>
        {t("usage.title")}
      </Text>
      <PanelViewport viewportRows={viewport} scroll={scroll}>
        <KeyValueRow label={t("usage.turns")} labelWidth={16} value={usageHistory.length} />
        {rows.map((row) => (
          <KeyValueRow key={row.label} label={row.label} labelWidth={16} value={row.value} />
        ))}
        <SessionCache
          totals={totals}
          reported={
            hasCacheTelemetry(usage) ||
            (totals !== undefined && (totals.cacheReadTokens > 0 || totals.cacheCreationTokens > 0))
          }
        />
        <UsageByModel modelTotals={modelTotals} />
        <TokenTrend history={usageHistory} />
        <CostTrend history={costHistory} />
        <Composition usage={usage} />
        <TopTools toolStats={toolStats} />
      </PanelViewport>
      <Text color={theme.muted} dimColor>
        {scroll.hidden.above + scroll.hidden.below
          ? t("usage.scroll", scroll.hidden)
          : t("usage.close")}
      </Text>
    </Box>
  )
}
