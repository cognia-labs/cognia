/**
 * Reusable Ink diagnostic & analytics sections shared across the TUI's
 * read-only stats/health panels (`UsagePanel`, `AgentStatsPanel`,
 * `AgentStatsDetailPanel`, `DoctorPanel`, `StatusPanel`).
 */
import React from "react"
import { Box, Text } from "ink"

import { progressBar } from "../../format/status-bar"
import { useCliTranslations } from "../../i18n"
import { stringWidth } from "../../markdown/width"
import { builtinReadinessLines } from "../../runtime/cognia-parity-report"
import type { CogniaParityReport } from "../../state/types"
import { useTheme } from "../../theme/context"

export interface TopToolBarItem {
  /** Stable key and tool display name. */
  name: string
  /** Call count used to scale the progress bar against the busiest item. */
  count: number
  /** Pre-formatted label rendered after the bar (e.g. `read ×12`, `bash ×4 (1✗)`).
   * When omitted, renders `{name} ` followed by a muted `{countLabel ?? count}`. */
  label?: string
  /** Muted count suffix rendered when `label` is omitted (defaults to `count`). */
  countLabel?: string
  /** Optional color applied to `label` (e.g. warning when the tool recorded errors). */
  labelColor?: string
}

export interface TopToolsBarListProps {
  items: readonly TopToolBarItem[]
  /** `"column"` (default): heading + one bar per row. `"inline"`: single compact row. */
  mode?: "column" | "inline"
  /** Section heading (default `"Top tools"`). */
  title?: string
  /** Right-padded heading width in inline mode (default `11` → `"Top tools  "`). */
  inlineLabelWidth?: number
  /** Progress-bar width in cells (default `8` for column mode, `5` for inline mode). */
  barWidth?: number
  /** Leading indent for each row in column mode (default `""`). */
  indent?: string
  /** Top margin on the column container (default `1`). */
  marginTop?: number
}

/**
 * Renders a `"Top tools"` relative-frequency progress-bar list scaled to the
 * busiest item, in either stacked column mode (`UsagePanel`,
 * `AgentStatsDetailPanel`) or compact single-line mode (`AgentStatsPanel`).
 */
export function TopToolsBarList({
  items,
  mode = "column",
  title,
  inlineLabelWidth = 11,
  barWidth,
  indent = "",
  marginTop = 1,
}: TopToolsBarListProps): React.ReactElement | null {
  const theme = useTheme()
  const t = useCliTranslations("cliUiCommon")
  if (items.length === 0) return null
  const heading = title ?? t("statsSections.topTools")
  const maxCount = items.reduce((max, item) => Math.max(max, item.count), 0)
  const cells = barWidth ?? (mode === "inline" ? 5 : 8)

  if (mode === "inline") {
    return (
      <Text>
        <Text color={theme.muted}>{heading.padEnd(inlineLabelWidth)}</Text>
        {items.map((item, i) => (
          <Text key={item.name}>
            {i > 0 ? "  " : ""}
            <Text color={theme.accent}>{progressBar(item.count, maxCount, cells)}</Text>
            {item.label !== undefined ? (
              <Text color={item.labelColor}> {item.label}</Text>
            ) : (
              <>
                {" "}
                {item.name} <Text color={theme.muted}>{item.countLabel ?? item.count}</Text>
              </>
            )}
          </Text>
        ))}
      </Text>
    )
  }

  return (
    <Box flexDirection="column" marginTop={marginTop}>
      <Text color={theme.muted}>{heading}</Text>
      {items.map((item) => (
        <Text key={item.name}>
          {indent}
          <Text color={theme.accent}>{progressBar(item.count, maxCount, cells)}</Text>
          {item.label !== undefined ? (
            <Text color={item.labelColor}> {item.label}</Text>
          ) : (
            <>
              {" "}
              {item.name} <Text color={theme.muted}>{item.countLabel ?? item.count}</Text>
            </>
          )}
        </Text>
      ))}
    </Box>
  )
}

export interface KeyValueRowProps {
  label: string
  /** Column width to right-pad `label` to (default `13`). */
  labelWidth?: number
  /** Optional text color applied to the value. */
  valueColor?: string
  /** Value rendered after the aligned label (takes precedence over `children`). */
  value?: React.ReactNode
  children?: React.ReactNode
}

/** Aligned muted label (`label.padEnd(labelWidth)`) + value row. */
export function KeyValueRow({
  label,
  labelWidth = 13,
  valueColor,
  value,
  children,
}: KeyValueRowProps): React.ReactElement {
  const theme = useTheme()
  const content = value !== undefined ? value : children
  return (
    <Text>
      {/* Pad by display width: a CJK label takes two columns per character. */}
      <Text color={theme.muted}>
        {label + " ".repeat(Math.max(0, labelWidth - stringWidth(label)))}
      </Text>
      {valueColor ? <Text color={valueColor}>{content}</Text> : content}
    </Text>
  )
}

export interface CogniaParitySectionProps {
  parity: CogniaParityReport
  /** `"detailed"` renders the `/doctor` block (heading, bridge status, separate
   * User MCP & Restarts rows); `"compact"` renders the `/status` rows + readiness lines. */
  variant?: "compact" | "detailed"
  /** Label alignment width (default `13`). */
  labelWidth?: number
}

/**
 * Shared Cognia tool-host parity and built-in readiness block rendered by both
 * `/doctor` (`variant="detailed"`) and `/status` (`variant="compact"`).
 */
export function CogniaParitySection({
  parity,
  variant = "compact",
  labelWidth = 13,
}: CogniaParitySectionProps): React.ReactElement {
  const theme = useTheme()
  const t = useCliTranslations("cliUiCommon")
  const readiness = builtinReadinessLines(parity)

  if (variant === "detailed") {
    const bridgeColor = parity.running
      ? undefined
      : parity.attachable
        ? theme.warning
        : theme.danger
    const bridgeText = parity.running
      ? t("statsSections.bridgeRunning", { count: parity.connections })
      : parity.attachable
        ? t("statsSections.bridgeNotStarted")
        : t("statsSections.bridgeUnsupported")
    return (
      <Box flexDirection="column" marginTop={1}>
        {readiness.map((line) => (
          <Text key={line} color={theme.muted}>
            {line}
          </Text>
        ))}
        <Text bold color={theme.muted}>
          {t("statsSections.cogniaParity")}
        </Text>
        <KeyValueRow
          label={t("statsSections.context")}
          labelWidth={labelWidth}
          value={parity.contextVersion}
        />
        <KeyValueRow
          label={t("statsSections.toolBridge")}
          labelWidth={labelWidth}
          valueColor={bridgeColor}
          value={bridgeText}
        />
        <KeyValueRow
          label={t("statsSections.cogniaTools")}
          labelWidth={labelWidth}
          value={t("statsSections.toolsDetailed", {
            builtin: parity.builtinToolCount,
            host: parity.hostToolCount,
          })}
        />
        <KeyValueRow
          label={t("statsSections.userMcp")}
          labelWidth={labelWidth}
          value={parity.userMcpCount}
        />
        <KeyValueRow
          label={t("statsSections.restartsOn")}
          labelWidth={labelWidth}
          valueColor={theme.muted}
          value={parity.restartRequired.join(", ")}
        />
      </Box>
    )
  }

  const toolsText = parity.running
    ? t("statsSections.toolsCompact", {
        builtin: parity.builtinToolCount,
        host: parity.hostToolCount,
        userMcp: parity.userMcpCount,
      })
    : parity.attachable
      ? t("statsSections.compactBridgeNotStarted")
      : t("statsSections.compactBridgeUnavailable")

  return (
    <>
      <KeyValueRow
        label={t("statsSections.cogniaTools")}
        labelWidth={labelWidth}
        valueColor={parity.running ? undefined : theme.warning}
        value={toolsText}
      />
      <KeyValueRow
        label={t("statsSections.contextVer")}
        labelWidth={labelWidth}
        value={parity.contextVersion}
      />
      {readiness.map((line) => (
        <Text key={line} color={theme.muted}>
          {line}
        </Text>
      ))}
    </>
  )
}
