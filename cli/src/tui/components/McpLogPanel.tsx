/**
 * Interactive `/mcp logs` panel: thin adapter over {@link LogPanel} scoped to
 * `state.mcpLogs`, cycling servers on ⇧Tab with an optional live status summary.
 */
import React, { useMemo } from "react"

import { LogPanel, type LogSecondaryFilterConfig } from "./LogPanel"
import { MCP_LOG_PANEL_FOOTER, nextServerFilter } from "../runtime/mcp-log-model"
import type { LogEntry, McpLogEntry } from "../state/types"

export interface McpLogPanelProps {
  logs: McpLogEntry[]
  onClear: () => void
  onCopy: (text: string) => void
  onClose: () => void
  statusSummary?: string
  isActive?: boolean
  maxRows?: number
  width?: number | string
}

const formatServerOrigin = (entry: LogEntry): string => (entry.origin ? `[${entry.origin}]` : "")

export function McpLogPanel({ logs, ...rest }: McpLogPanelProps) {
  const entries = useMemo<LogEntry[]>(
    () =>
      logs.map(({ id, ts, level, server, message }) => ({
        id,
        ts,
        level,
        channel: "mcp",
        ...(server ? { origin: server } : {}),
        message,
      })),
    [logs]
  )
  const secondaryFilter = useMemo<LogSecondaryFilterConfig>(
    () => ({
      label: "server",
      valueOf: (entry) => entry.origin,
      next: (current) => nextServerFilter(current, logs),
    }),
    [logs]
  )

  return (
    <LogPanel
      {...rest}
      entries={entries}
      title="MCP logs"
      showChannelChips={false}
      reserveExtraChrome={false}
      selectOnClick={false}
      emptyText="no MCP logs captured yet — they appear as servers start / emit output"
      footerHints={MCP_LOG_PANEL_FOOTER}
      secondaryFilter={secondaryFilter}
      formatOrigin={formatServerOrigin}
    />
  )
}
