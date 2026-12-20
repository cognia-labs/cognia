/**
 * The `/doctor` diagnostic panel — a grouped, color-coded health report with
 * crash-log inspection. Read-only; keyboard-driven. Reuses the theme palette,
 * the `windowList` viewport helper, and the `DocumentViewer` overlay for report
 * detail.
 */
import React, { useState } from "react"
import { Box, Text } from "ink"
import { useModalInput } from "../../input/input-router"

import { useCliTranslations } from "../../i18n"
import { useTheme } from "../../theme/context"
import { useScreenReader } from "../../render/context"
import { windowList } from "../list-window"
// `util/disk`'s formatter, not the one in `crash-log-discovery`: `disk.freeBytes`
// is optional (statfs can fail), and only this one renders that as "?" rather
// than "NaN undefined". Both agree on every defined byte count.
import { formatBytes } from "../../../util/disk"
import type { CrashReportItem, DoctorReport } from "../../state/types"
import { CogniaParitySection, KeyValueRow } from "./StatsSections"
import { RendererDiagnosticsSection } from "./RendererDiagnosticsSection"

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

function formatCrashReportRow(item: CrashReportItem, unknownKind: string): string {
  const kind = item.kind ?? unknownKind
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
  const tools = useCliTranslations("cliUiTools")
  const d = useCliTranslations("cliUiDiagnostics")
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
        {d("doctor.title", { version: report.version })}
      </Text>

      {/* Config */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold color={theme.muted}>
          {d("doctor.sections.config")}
        </Text>
        <KeyValueRow label={d("doctor.labels.backend")}>
          {report.agentBackend}
          {report.externalAgentCommand && (
            <Text color={theme[backendStatus.color as keyof typeof theme]}>
              {` · ${report.externalAgentCommand} ${backendStatus.icon}`}
            </Text>
          )}
        </KeyValueRow>
        {report.externalAgentSandboxReady !== undefined && (
          <KeyValueRow label={d("doctor.labels.sandbox")}>
            {report.externalAgentPlatformSupported === false ? (
              <Text color={theme.danger}>{`${d("doctor.sandboxUnsupported")} ${STATUS.fail}`}</Text>
            ) : (
              <Text color={report.externalAgentSandboxReady ? theme.success : theme.danger}>
                {report.externalAgentSandboxReady
                  ? `${d("doctor.sandboxReady")} ${STATUS.pass}`
                  : `${d("doctor.sandboxMissing")} ${STATUS.fail}`}
              </Text>
            )}
          </KeyValueRow>
        )}
        {(report.externalAgentHooksActive === false ||
          report.externalAgentTerminalActive === false) && (
          <KeyValueRow label={d("doctor.labels.capabilities")}>
            {report.externalAgentHooksActive === false && (
              <Text color={theme.warning}>{d("doctor.hooksInert")}</Text>
            )}
            {report.externalAgentHooksActive === false &&
              report.externalAgentTerminalActive === false && <Text color={theme.muted}> · </Text>}
            {report.externalAgentTerminalActive === false && (
              <Text color={theme.warning}>{d("doctor.terminalUnavailable")}</Text>
            )}
          </KeyValueRow>
        )}
        <KeyValueRow label={d("doctor.labels.provider")} value={report.provider} />
        <KeyValueRow label={d("doctor.labels.model")}>
          <Text
            color={theme[modelStatus.color as keyof typeof theme]}
          >{`${report.model} ${modelStatus.icon}`}</Text>
          {!report.modelValid && (
            <Text color={theme.warning}>{` (${d("doctor.notInCatalog")})`}</Text>
          )}
        </KeyValueRow>
        <KeyValueRow label={d("doctor.labels.credential")} value={report.auth} />
        <KeyValueRow
          label={d("doctor.labels.credentialed")}
          value={
            report.credentialedProviders.length
              ? report.credentialedProviders.join(", ")
              : d("doctor.none")
          }
        />
        {report.providerOperations ? (
          <KeyValueRow
            label={d("doctor.labels.operations")}
            value={d("doctor.operations", {
              served: report.providerOperations.served,
              unsupported: report.providerOperations.unsupported,
              unknown: report.providerOperations.unknown,
              version: report.providerOperations.contractVersion,
            })}
          />
        ) : null}
      </Box>

      {report.tuiRenderer ? <RendererDiagnosticsSection diagnostics={report.tuiRenderer} /> : null}

      {report.companionTools?.length ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={theme.muted}>
            {tools("title")}
          </Text>
          {report.companionTools.map((tool) => (
            <KeyValueRow
              key={tool.name}
              label={tool.name}
              value={[
                tool.available ? (tool.version ?? tools("versionUnknown")) : tools("missing"),
                tool.compatibility && tools("levels." + tool.compatibility.level),
                tool.skill && tools("skills." + tool.skill),
              ]
                .filter(Boolean)
                .join(" · ")}
            />
          ))}
        </Box>
      ) : null}

      {/* Workspace */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold color={theme.muted}>
          {d("doctor.sections.workspace")}
        </Text>
        <KeyValueRow label={d("doctor.labels.cwd")} value={report.cwd} />
        <KeyValueRow
          label={d("doctor.labels.store")}
          valueColor={theme[storeStatus.color as keyof typeof theme]}
          value={`${storeStatus.icon} ${report.dbSnapshotPath}`}
        />
      </Box>

      {report.disk ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={theme.muted}>
            {d("doctor.sections.disk")}
          </Text>
          <KeyValueRow
            label={d("doctor.labels.freeSpace")}
            value={formatBytes(report.disk.freeBytes)}
          />
          {report.disk.entries.map((entry) => (
            <KeyValueRow
              key={entry.path}
              label={entry.label}
              value={`${entry.bytes === undefined ? d("doctor.absent") : formatBytes(entry.bytes)}  ${entry.path}`}
            />
          ))}
          {report.disk.entries.some((entry) => entry.reclaim && (entry.bytes ?? 0) > 0) ? (
            <Text color={theme.muted}>{d("doctor.reclaim")}</Text>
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
          {d("doctor.sections.crash")}
        </Text>
        <KeyValueRow
          label={d("doctor.labels.reportsDir")}
          valueColor={hasCrashDir ? undefined : theme.warning}
          value={report.crashReportsDir ?? d("doctor.unresolved")}
        />
        <KeyValueRow label={d("doctor.labels.reports")} value={report.crashReportCount} />
        {report.latestCrash && (
          <KeyValueRow
            label={d("doctor.labels.latest")}
            valueColor={theme.warning}
            value={formatCrashReportRow(report.latestCrash, d("doctor.unknownKind"))}
          />
        )}
        <KeyValueRow
          label={d("doctor.labels.logs")}
          value={hasLogsDir ? formatBytes(report.logDirBytes) : d("doctor.unresolved")}
        />

        {reports.length > 0 && (
          <Box flexDirection="column" marginTop={1}>
            <Text color={theme.muted}>{d("doctor.recent")}</Text>
            {win.above > 0 && (
              <Text
                color={theme.muted}
                dimColor
              >{`  ${d("doctor.moreAbove", { count: win.above })}`}</Text>
            )}
            {visibleReports.map((item, i) => {
              const row = win.start + i
              const selected = row === index
              return (
                <Text key={item.stem} color={selected ? theme.accent : undefined} bold={selected}>
                  {selected ? "❯ " : "  "}
                  {item.stem}
                  <Text color={theme.muted}>
                    {` · ${formatCrashReportRow(item, d("doctor.unknownKind"))}`}
                  </Text>
                </Text>
              )
            })}
            {win.below > 0 && (
              <Text
                color={theme.muted}
                dimColor
              >{`  ${d("doctor.moreBelow", { count: win.below })}`}</Text>
            )}
          </Box>
        )}
      </Box>

      <Box marginTop={1}>
        <Text color={theme.muted} dimColor>
          {[
            reports.length > 0 ? d("doctor.hintView") : null,
            onCopy ? d("doctor.hintCopy") : null,
            d("doctor.hintOpen"),
            d("doctor.hintClose"),
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </Box>
    </Box>
  )
}
