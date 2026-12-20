/**
 * The `/doctor` blocks for the terminal renderer and for input/output timing:
 * what the renderer is, and where a key's wait for its frame goes (queueing,
 * key handlers, Markdown tokenizing, synchronous disk reads, terminal writes,
 * event-loop stalls). Every figure comes from `render-diagnostics`, which keeps
 * durations and counts only, never content.
 */
import React from "react"
import { Box, Text } from "ink"

import { formatBytes } from "../../../util/disk"
import { useCliTranslations } from "../../i18n"
import { stringWidth } from "../../markdown/width"
import type {
  LongTaskPhase,
  SampleSummary,
  TuiRenderDiagnostics,
} from "../../runtime/render-diagnostics"
import { useTheme } from "../../theme/context"
import { KeyValueRow } from "./StatsSections"

const RENDERER_LABEL_COLUMNS = 13
const TIMING_LABEL_COLUMNS = 16
const LONG_TASK_PHASES: readonly LongTaskPhase[] = [
  "input",
  "render",
  "markdown",
  "diskRead",
  "terminalWrite",
  "other",
]

/** The label column in display columns (`KeyValueRow` pads by display
 * width), at least one column past a label longer than the column. */
function labelWidth(label: string, columns: number): number {
  return Math.max(columns, stringWidth(label) + 1)
}

export function RendererDiagnosticsSection({
  diagnostics,
}: {
  diagnostics: TuiRenderDiagnostics
}): React.ReactElement {
  const theme = useTheme()
  const t = useCliTranslations("cliUiDiagnostics")
  const ms = (value: number) => t("timing.milliseconds", { value: value.toFixed(1) })
  const unmeasured = t("timing.unmeasured")
  const durations = (summary: SampleSummary | null) =>
    summary
      ? t("timing.durationValue", {
          p50: ms(summary.p50),
          p95: ms(summary.p95),
          max: ms(summary.max),
          count: summary.count,
        })
      : unmeasured
  const yesNo = (value: boolean) => (value ? t("renderer.yes") : t("renderer.no"))
  const { input, phases, longTasks } = diagnostics

  const renderer = (label: string, value: string, valueColor?: string) => (
    <KeyValueRow
      label={label}
      labelWidth={labelWidth(label, RENDERER_LABEL_COLUMNS)}
      value={value}
      {...(valueColor ? { valueColor } : {})}
    />
  )
  const timing = (label: string, value: string) => (
    <KeyValueRow label={label} labelWidth={labelWidth(label, TIMING_LABEL_COLUMNS)} value={value} />
  )

  const longTaskValue = (() => {
    const threshold = ms(longTasks.thresholdMs)
    if (!longTasks.monitored && !longTasks.durationMs) return t("timing.longTasksUnmonitored")
    if (!longTasks.durationMs) return t("timing.longTasksNone", { threshold })
    const byPhase = LONG_TASK_PHASES.filter((phase) => longTasks.byPhase[phase] > 0).map((phase) =>
      t("timing.phaseCount", {
        phase: t(`timing.phase.${phase}`),
        count: longTasks.byPhase[phase],
      })
    )
    return [
      t("timing.longTasksValue", {
        count: longTasks.durationMs.count,
        threshold,
        max: ms(longTasks.durationMs.max),
      }),
      ...byPhase,
    ].join(" · ")
  })()

  return (
    <>
      <Box flexDirection="column" marginTop={1}>
        <Text bold color={theme.muted}>
          {t("renderer.title")}
        </Text>
        {renderer(t("renderer.engine"), diagnostics.engine)}
        {diagnostics.engine === "virtualized" &&
          renderer(
            t("renderer.blocks"),
            t("renderer.blocksValue", {
              visible: diagnostics.visibleBlocks,
              total: diagnostics.totalBlocks,
              hitRate: (diagnostics.blockCacheHitRate * 100).toFixed(1),
            })
          )}
        {renderer(
          t("renderer.latency"),
          t("renderer.latencyValue", {
            render: diagnostics.renderDurationMs
              ? ms(diagnostics.renderDurationMs.p95)
              : unmeasured,
            resize: diagnostics.resizeDurationMs
              ? ms(diagnostics.resizeDurationMs.p95)
              : unmeasured,
          })
        )}
        {renderer(
          t("renderer.capabilities"),
          t("renderer.capabilitiesValue", {
            graphics:
              diagnostics.capabilities.graphics === "none"
                ? t("renderer.graphicsNone")
                : diagnostics.capabilities.graphics,
            links: yesNo(diagnostics.capabilities.hyperlinks),
            tty: yesNo(diagnostics.capabilities.tty),
          })
        )}
        {diagnostics.unknownParts > 0
          ? renderer(t("renderer.unknownParts"), String(diagnostics.unknownParts), theme.warning)
          : null}
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold color={theme.muted}>
          {t("timing.title")}
        </Text>
        {timing(t("timing.inputEcho"), durations(input.echoMs))}
        {timing(
          t("timing.inputQueue"),
          input.queueDepth
            ? t("timing.inputQueueValue", {
                p95: input.queueDepth.p95,
                max: input.queueDepth.max,
                unechoed: input.unechoed,
                timeout: input.echoTimeoutMs / 1000,
              })
            : unmeasured
        )}
        {timing(t("timing.keyHandlers"), durations(input.handlerMs))}
        {timing(t("timing.markdown"), durations(phases.markdownMs))}
        {timing(t("timing.diskReads"), durations(phases.diskReadMs))}
        {timing(t("timing.terminalWrite"), durations(phases.terminalWriteMs))}
        {timing(t("timing.terminalDrain"), durations(phases.terminalDrainMs))}
        {timing(
          t("timing.frameSize"),
          phases.terminalWriteBytes
            ? t("timing.frameSizeValue", {
                p95: formatBytes(phases.terminalWriteBytes.p95),
                max: formatBytes(phases.terminalWriteBytes.max),
                total: formatBytes(phases.terminalWriteBytes.total),
              })
            : unmeasured
        )}
        {timing(t("timing.longTasks"), longTaskValue)}
      </Box>
    </>
  )
}
