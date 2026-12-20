/**
 * Subscription limits/usage panel (`/limits`, alias `/subscription`). Read-only —
 * any key closes it. Renders Claude-Code-style utilization bars across every
 * configured subscription account (active provider first): a label, a full-width
 * bar colored by severity, a right-aligned "% used" / "credit left" figure, and a
 * reset countdown. Below the bars it shows the local session analysis (scoped to
 * this machine, not the subscription as a whole).
 *
 * All numbers come from pure helpers (`format/limits`), so this component is just
 * layout + theme color.
 */
import React from "react"
import { Box, Text } from "ink"
import { useModalInput } from "../../input/input-router"

import {
  PANEL_CHROME_ROWS,
  PanelViewport,
  panelFooterHint,
  usePanelScroll,
} from "../../hooks/usePanelScroll"
import { contentRows } from "../../layout/terminal-layout"

import {
  meterColor,
  meterFill,
  meterLabel,
  meterResetText,
  meterRightLabel,
  noDataHint,
} from "../../format/limits"
import {
  rateLimitColor,
  rateLimitResetText,
  rateLimitRightLabel,
  type RateLimitSnapshot,
} from "../../format/rate-limits"
import { useTheme } from "../../theme/context"
import { sessionInsights, type SessionAnalysis } from "../../format/usage-analysis"
import type { ProviderLimits } from "@cognia/plugin-contract/types/subscription/index"

/** Bar width in columns. */
const BAR_WIDTH = 32

export interface QuotaBarRowProps {
  label: string
  fillColor: string
  usedPct: number | null
  rightLabel: string
  resetText?: string | null
  /** Omit the bar when no percentage applies (e.g. a pure credit balance). */
  showBar?: boolean
}

/** Shared utilization-bar row for subscription meters and live API rate limits. */
export function QuotaBarRow({
  label,
  fillColor,
  usedPct,
  rightLabel,
  resetText,
  showBar = true,
}: QuotaBarRowProps): React.ReactElement {
  const theme = useTheme()
  if (!showBar) {
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text bold>{label}</Text>
        <Text color={fillColor}>{rightLabel}</Text>
      </Box>
    )
  }
  const filled = meterFill(usedPct, BAR_WIDTH)
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>{label}</Text>
      <Text>
        <Text color={fillColor}>{"█".repeat(filled)}</Text>
        <Text color={theme.muted}>{"█".repeat(BAR_WIDTH - filled)}</Text>
        <Text>{"  "}</Text>
        <Text color={theme.muted}>{rightLabel}</Text>
      </Text>
      {resetText && (
        <Text color={theme.muted} dimColor>
          {resetText}
        </Text>
      )}
    </Box>
  )
}

function RateLimitBlock({ snapshot, now }: { snapshot: RateLimitSnapshot; now: number }) {
  const theme = useTheme()
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={theme.accent}>API rate limits (live)</Text>
      {snapshot.meters.map((m) => (
        <QuotaBarRow
          key={m.kind}
          label={m.label}
          fillColor={theme[rateLimitColor(m.usedPct)]}
          usedPct={m.usedPct}
          rightLabel={rateLimitRightLabel(m)}
          resetText={rateLimitResetText(m.resetAt, now)}
        />
      ))}
    </Box>
  )
}

function ProviderBlock({
  snapshot,
  now,
  active,
}: {
  snapshot: ProviderLimits
  now: number
  /** Whether this block is the active provider — badged `● active` + bold. */
  active?: boolean
}) {
  const theme = useTheme()
  const source = snapshot.sourceId ?? snapshot.provider
  const header =
    snapshot.accountLabel && snapshot.accountLabel !== source
      ? `${source} · ${snapshot.accountLabel}`
      : source
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={theme.accent} bold={active}>
        {header}
        {active ? <Text color={theme.success}>{"  ● active"}</Text> : null}
      </Text>
      {snapshot.notice && <Text color={theme.muted}>{snapshot.notice}</Text>}
      {snapshot.error ? (
        <Text color={theme.danger}>{snapshot.error}</Text>
      ) : snapshot.meters.length > 0 ? (
        snapshot.meters.map((m) => (
          <QuotaBarRow
            key={m.id}
            label={meterLabel(m)}
            fillColor={theme[meterColor(m.status)]}
            usedPct={m.usedPct}
            rightLabel={meterRightLabel(m)}
            resetText={m.kind === "window" ? meterResetText(m, now) : null}
            showBar={!(m.kind === "balance" && m.usedPct == null)}
          />
        ))
      ) : !snapshot.notice ? (
        // The active provider is always rendered even with no usable source, so
        // the panel never collapses to "only the credit provider that happened
        // to return data" (e.g. DeepSeek) regardless of who's active. The hint
        // is provider-aware (OpenCode plans → point at the console).
        <Text color={theme.muted} dimColor>
          {noDataHint(source)}
        </Text>
      ) : null}
    </Box>
  )
}

function SessionSummary({ analysis }: { analysis: SessionAnalysis }) {
  const theme = useTheme()
  const insights = sessionInsights(analysis)
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={theme.accent}>What&apos;s contributing to your usage?</Text>
      <Text color={theme.muted} dimColor>
        Approximate, from this session on this machine — not a subscription-wide breakdown. These
        are independent characteristics of your usage, not a breakdown.
      </Text>
      <Text dimColor>Turns this session: {analysis.turns}</Text>
      {insights.map((insight) => (
        <Box key={insight.id} flexDirection="column" marginTop={1}>
          <Text bold>{insight.headline}</Text>
          <Text color={theme.muted} dimColor>
            {"  "}
            {insight.advice}
          </Text>
        </Box>
      ))}
    </Box>
  )
}

export function LimitsPanel({
  snapshots,
  loading,
  analysis,
  now,
  rateLimits,
  activeProvider,
  viewportRows,
  onClose,
}: {
  snapshots: ProviderLimits[]
  loading?: boolean
  analysis: SessionAnalysis
  /** Render clock for the reset countdowns (captured when the panel opened). */
  now: number
  /** Live API rate-limit reading, when one has been captured this session. */
  rateLimits?: RateLimitSnapshot
  /** Active provider id — its block is badged `● active`. */
  activeProvider?: string
  /** Test seam: viewport height in rows (defaults to the terminal height). */
  viewportRows?: number
  onClose: () => void
}) {
  const theme = useTheme()
  const viewport = Math.max(1, contentRows(viewportRows ?? 24, PANEL_CHROME_ROWS))
  const scroll = usePanelScroll(viewport)
  useModalInput((input, key) => {
    if (key.escape || key.return) return onClose()
    scroll.onKey(input, key)
  })
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1}>
      <Text bold color={theme.accent}>
        Subscription limits
      </Text>
      <PanelViewport viewportRows={viewport} scroll={scroll}>
        {loading && <Text color={theme.muted}>◌ Loading provider limits…</Text>}
        {rateLimits && rateLimits.meters.length > 0 && (
          <RateLimitBlock snapshot={rateLimits} now={now} />
        )}
        {snapshots.map((s) => (
          <ProviderBlock
            key={`${s.provider}:${s.accountId ?? ""}`}
            snapshot={s}
            now={now}
            active={activeProvider != null && s.accountId === activeProvider}
          />
        ))}
        {/* Onboarding hint whenever NO account carries usable data — shown both
            when the list is empty and when the only block is a no-data active
            provider, so the "add a token" pointer is never lost. */}
        {!loading && !snapshots.some((s) => s.meters.length > 0 || s.error || s.notice) && (
          <Text color={theme.muted}>
            No subscription limit data — add a Claude/Codex subscription token or a credit-provider
            key, then run /limits again.
          </Text>
        )}
        <SessionSummary analysis={analysis} />
      </PanelViewport>
      <Text color={theme.muted} dimColor>
        {panelFooterHint(scroll.hidden)}
      </Text>
    </Box>
  )
}
