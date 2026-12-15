/**
 * The `/doctor` diagnostic panel — a grouped, color-coded health report with
 * crash-log inspection. Read-only; keyboard-driven. Reuses the theme palette,
 * the `windowList` viewport helper, and the `DocumentViewer` overlay for report
 * detail.
 */
import React, { useState } from "react"
import { Box, Text } from "ink"
import { useModalInput } from "../../input/input-router"

import { useTheme } from "../../theme/context"
import { useScreenReader } from "../../render/context"
import { windowList } from "../list-window"
// `util/disk`'s formatter, not the one in `crash-log-discovery`: `disk.freeBytes`
// is optional (statfs can fail), and only this one renders that as "?" rather
// than "NaN undefined". Both agree on every defined byte count.
import { formatBytes } from "../../../util/disk"
import type { CrashReportItem, DoctorReport } from "../../state/types"
import { CogniaParitySection, KeyValueRow } from "./StatsSections"

const STATUS = {
  pass: "✓",
  warn: "⚠",
  fail: "✗",
}

export interface DoctorPanelProps {
  report: DoctorReport
  onClose: () => void
  /** Called when the user chooses to view a crash report. The caller should
   * read the report and open a `DocumentViewer` overlay. */
  onViewReport: (stem: string) => void
  /** Called when the user asks to open the crash-reports dir in the OS file manager. */
  onOpenDir?: () => void
  /** Called when the user presses `y` to copy a sanitized diagnostic report (P49). */
  onCopy?: (text: string) => void
  /** Maximum number of crash-report rows to show at once. */
  maxRows?: number
}

function statusIcon(condition: boolean): { icon: string; color: string } {
  return condition
    ? { icon: STATUS.pass, color: "success" }
    : { icon: STATUS.fail, color: "danger" }
}

function formatCrashReportRow(item: CrashReportItem): string {
  const kind = item.kind ?? "unknown"
  const at = item.capturedAt ? ` · ${item.capturedAt}` : ""
  const size = formatBytes(item.sizeBytes)
  return `${kind}${at} · ${size}`
}

export function DoctorPanel({
  report,
  onClose,
  onViewReport,
  onOpenDir,
  onCopy,
  maxRows = 6,
}: DoctorPanelProps) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const [index, setIndex] = useState(0)
  const reports =
    report.recentCrashes && report.recentCrashes.length > 0
      ? report.recentCrashes
      : report.latestCrash
        ? [report.latestCrash]
        : []

  useModalInput((input, key) => {
    if (key.escape || input === "q") {
      onClose()
      return
    }
    if (input === "o" && onOpenDir) {
      onOpenDir()
      return
    }
    if (input === "y" && onCopy) {
      onCopy(JSON.stringify(report, null, 2))
      return
    }
    if (key.upArrow) setIndex((i) => Math.max(0, i - 1))
    if (key.downArrow) setIndex((i) => Math.min(Math.max(0, reports.length - 1), i + 1))
    if (key.pageUp) setIndex((i) => Math.max(0, i - maxRows))
    if (key.pageDown) setIndex((i) => Math.min(Math.max(0, reports.length - 1), i + maxRows))
    if (key.return && reports[index]) {
      onViewReport(reports[index].stem)
    }
  })

  const modelStatus = statusIcon(report.modelValid)
  const storeStatus = statusIcon(report.dbSnapshotExists)
  const backendStatus = statusIcon(report.externalAgentAvailable !== false)
  const hasCrashDir = report.crashReportsDir !== null
  const hasLogsDir = report.logsDir !== null

  const win = windowList(reports.length, index, maxRows)
  const visibleReports = reports.slice(win.start, win.end)

  return (
    <Box
      flexDirection="column"
      borderStyle={screenReader ? undefined : "round"}
      borderColor={theme.border}
      paddingX={1}
    >
      <Text bold color={theme.accent}>
        {`Doctor · cognia-agent v${report.version}`}
      </Text>

      {/* Config */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold color={theme.muted}>
          Config
        </Text>
        <KeyValueRow label="Backend">
          {report.agentBackend}
          {report.externalAgentCommand && (
            <Text color={theme[backendStatus.color as keyof typeof theme]}>
              {` · ${report.externalAgentCommand} ${backendStatus.icon}`}
            </Text>
          )}
        </KeyValueRow>
        {report.externalAgentSandboxReady !== undefined && (
          <KeyValueRow label="Sandbox">
            {report.externalAgentPlatformSupported === false ? (
              <Text color={theme.danger}>{`unsupported on this platform ${STATUS.fail}`}</Text>
            ) : (
              <Text color={report.externalAgentSandboxReady ? theme.success : theme.danger}>
                {report.externalAgentSandboxReady
                  ? `strict launcher ${STATUS.pass}`
                  : `launcher missing ${STATUS.fail}`}
              </Text>
            )}
          </KeyValueRow>
        )}
        {(report.externalAgentHooksActive === false ||
          report.externalAgentTerminalActive === false) && (
          <KeyValueRow label="Capabilities">
            {report.externalAgentHooksActive === false && (
              <Text color={theme.warning}>Hooks inert</Text>
            )}
            {report.externalAgentHooksActive === false &&
              report.externalAgentTerminalActive === false && <Text color={theme.muted}> · </Text>}
            {report.externalAgentTerminalActive === false && (
              <Text color={theme.warning}>ACP terminal unavailable</Text>
            )}
          </KeyValueRow>
        )}
        <KeyValueRow label="Provider" value={report.provider} />
        <KeyValueRow label="Model">
          <Text
            color={theme[modelStatus.color as keyof typeof theme]}
          >{`${report.model} ${modelStatus.icon}`}</Text>
          {!report.modelValid && <Text color={theme.warning}>{" (not in catalog)"}</Text>}
        </KeyValueRow>
        <KeyValueRow label="Credential" value={report.auth} />
        <KeyValueRow
          label="Credentialed"
          value={
            report.credentialedProviders.length ? report.credentialedProviders.join(", ") : "none"
          }
        />
        {report.providerOperations ? (
          <KeyValueRow
            label="Operations"
            value={`${report.providerOperations.served} served · ${report.providerOperations.unsupported} unsupported · ${report.providerOperations.unknown} unknown (contract v${report.providerOperations.contractVersion}, /provider inspect)`}
          />
        ) : null}
      </Box>

      {report.tuiRenderer ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={theme.muted}>
            Terminal renderer
          </Text>
          <KeyValueRow label="Engine" value={report.tuiRenderer.engine} />
          {report.tuiRenderer.engine === "virtualized" && (
            <KeyValueRow
              label="Blocks"
              value={`${report.tuiRenderer.visibleBlocks}/${report.tuiRenderer.totalBlocks} visible · ${(report.tuiRenderer.blockCacheHitRate * 100).toFixed(1)}% cache hits`}
            />
          )}
          <KeyValueRow
            label="Latency"
            value={`${report.tuiRenderer.renderDurationMs ? report.tuiRenderer.renderDurationMs.p95.toFixed(1) + "ms" : "—"} render p95 · ${report.tuiRenderer.resizeDurationMs ? report.tuiRenderer.resizeDurationMs.p95.toFixed(1) + "ms" : "—"} resize p95`}
          />
          <KeyValueRow
            label="Capabilities"
            value={`graphics=${report.tuiRenderer.capabilities.graphics ?? "none"} · links=${report.tuiRenderer.capabilities.hyperlinks ? "yes" : "no"} · tty=${report.tuiRenderer.capabilities.tty ? "yes" : "no"}`}
          />
          {report.tuiRenderer.unknownParts > 0 ? (
            <KeyValueRow
              label="Unknown/rejected parts "
              labelWidth={23}
              valueColor={theme.warning}
              value={report.tuiRenderer.unknownParts}
            />
          ) : null}
        </Box>
      ) : null}

      {/* Workspace */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold color={theme.muted}>
          Workspace
        </Text>
        <KeyValueRow label="Working dir" value={report.cwd} />
        <KeyValueRow
          label="Local store"
          valueColor={theme[storeStatus.color as keyof typeof theme]}
          value={`${storeStatus.icon} ${report.dbSnapshotPath}`}
        />
      </Box>

      {report.disk ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={theme.muted}>
            Disk
          </Text>
          <KeyValueRow label="Free space" value={formatBytes(report.disk.freeBytes)} />
          {report.disk.entries.map((entry) => (
            <KeyValueRow
              key={entry.path}
              label={entry.label}
              value={`${entry.bytes === undefined ? "absent" : formatBytes(entry.bytes)}  ${entry.path}`}
            />
          ))}
          {report.disk.entries.some((entry) => entry.reclaim && (entry.bytes ?? 0) > 0) ? (
            <Text color={theme.muted}>{"To reclaim (nothing is deleted by /doctor):"}</Text>
          ) : null}
          {report.disk.entries
            .filter((entry) => entry.reclaim && (entry.bytes ?? 0) > 0)
            .map((entry) => (
              <Text key={`reclaim-${entry.path}`}>{`  ${entry.reclaim}`}</Text>
            ))}
        </Box>
      ) : null}

      {/* Cognia parity — what this backend can actually call. Only external
          backends have anything to say here; the built-in agent IS Cognia. */}
      {report.cogniaParity && (
        <CogniaParitySection parity={report.cogniaParity} variant="detailed" />
      )}

      {/* Crash & Logs */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold color={theme.muted}>
          Crash & Logs
        </Text>
        <KeyValueRow
          label="Reports dir"
          valueColor={hasCrashDir ? undefined : theme.warning}
          value={report.crashReportsDir ?? "unable to resolve"}
        />
        <KeyValueRow label="Reports" value={report.crashReportCount} />
        {report.latestCrash && (
          <KeyValueRow
            label="Latest"
            valueColor={theme.warning}
            value={formatCrashReportRow(report.latestCrash)}
          />
        )}
        <KeyValueRow
          label="Logs"
          value={hasLogsDir ? formatBytes(report.logDirBytes) : "unable to resolve"}
        />

        {reports.length > 0 && (
          <Box flexDirection="column" marginTop={1}>
            <Text color={theme.muted}>Recent crash reports</Text>
            {win.above > 0 && <Text color={theme.muted} dimColor>{`  ↑ ${win.above} more`}</Text>}
            {visibleReports.map((item, i) => {
              const row = win.start + i
              const selected = row === index
              return (
                <Text key={item.stem} color={selected ? theme.accent : undefined} bold={selected}>
                  {selected ? "❯ " : "  "}
                  {item.stem}
                  <Text color={theme.muted}>{` · ${formatCrashReportRow(item)}`}</Text>
                </Text>
              )
            })}
            {win.below > 0 && <Text color={theme.muted} dimColor>{`  ↓ ${win.below} more`}</Text>}
          </Box>
        )}
      </Box>

      <Box marginTop={1}>
        <Text color={theme.muted} dimColor>
          {reports.length > 0
            ? `↑↓ enter view${onCopy ? " · y copy" : ""} · o open dir · esc/q close`
            : `${onCopy ? "y copy · " : ""}o open dir · esc/q close`}
        </Text>
      </Box>
    </Box>
  )
}
