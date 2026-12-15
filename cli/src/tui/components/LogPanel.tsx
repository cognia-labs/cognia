/**
 * Unified `/logs` panel (and shared log-stream shell adapted by {@link McpLogPanel}):
 * live-streaming, scrollable, filterable view over captured log channels.
 * View controls (query / filters / follow / cursor) stay local; the parent owns
 * the buffer and clear/copy/close/inject effects.
 */
import React, { useMemo, useRef, useState } from "react"
import { Text, type DOMElement } from "ink"

import { useTheme } from "../theme/context"
import { useScreenReader } from "../render/context"
import { usePanelClick } from "../input/use-panel-click"
import { windowList } from "./list-window"
import { logPanelItemRows } from "./overlay-layout"
import {
  FilterableListPanel,
  listPanelBorderRows,
  useListPanelInput,
  type ListPanelFooterHints,
} from "./FilterableListPanel"
import {
  describeLogFilterParts,
  filterLogEntries,
  formatEntriesForCopy,
  formatLogLine,
  formatLogTime,
  levelLabel,
  levelToken,
} from "../runtime/mcp-log-model"
import {
  channelLabel,
  describeLogFilter,
  logCounts,
  nextChannelFilter,
  nextLevelFilter,
  LOG_CHANNELS,
  LOG_PANEL_FOOTER_ACTIONS,
  LOG_PANEL_FOOTER_KEYS,
  type LogChannelFilter,
  type LogLevelFilter,
} from "../runtime/log-model"
import type { LogEntry } from "../state/types"

const DEFAULT_MAX_ROWS = 12
const DEFAULT_EMPTY_TEXT =
  "no logs captured yet — they appear as agents, MCP servers, and the backend emit output"
const DEFAULT_FOOTER_HINTS: readonly string[] = [LOG_PANEL_FOOTER_KEYS, LOG_PANEL_FOOTER_ACTIONS]

export interface LogSecondaryFilterConfig {
  label: string
  valueOf: (entry: LogEntry) => string | undefined
  next: (current: string | "all", entries: LogEntry[]) => string | "all"
}

const DEFAULT_SECONDARY_FILTER: LogSecondaryFilterConfig = {
  label: "channel",
  valueOf: (entry) => entry.channel,
  next: (current, entries) => nextChannelFilter(current as LogChannelFilter, entries),
}

const defaultFormatOrigin = (entry: LogEntry): string => channelLabel(entry)

export interface LogPanelProps {
  /** Stable reference to the bounded log buffer (oldest→newest). */
  entries: LogEntry[]
  onClear: () => void
  onCopy: (text: string) => void
  /** Inject rows into the composer (see `logInjectionActions`). Omit when read-only. */
  onInject?: (rows: LogEntry[], scope: string) => void
  onClose: () => void
  title?: string
  statusSummary?: string
  showChannelChips?: boolean
  reserveExtraChrome?: boolean
  selectOnClick?: boolean
  emptyText?: string
  footerHints?: ListPanelFooterHints
  secondaryFilter?: LogSecondaryFilterConfig
  formatOrigin?: (entry: LogEntry) => string
  isActive?: boolean
  maxRows?: number
  width?: number | string
}

export function LogPanel({
  entries,
  onClear,
  onCopy,
  onInject,
  onClose,
  title = "Logs",
  statusSummary,
  showChannelChips = true,
  reserveExtraChrome = true,
  selectOnClick = true,
  emptyText = DEFAULT_EMPTY_TEXT,
  footerHints = DEFAULT_FOOTER_HINTS,
  secondaryFilter,
  formatOrigin = defaultFormatOrigin,
  isActive = true,
  maxRows = DEFAULT_MAX_ROWS,
  width,
}: LogPanelProps) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const [query, setQuery] = useState("")
  const [level, setLevel] = useState<LogLevelFilter>("all")
  const [secondary, setSecondary] = useState<string | "all">("all")
  const [follow, setFollow] = useState(true)
  const [index, setIndex] = useState(0)
  const boxRef = useRef<DOMElement | null>(null)

  const activeSecondary = secondaryFilter ?? DEFAULT_SECONDARY_FILTER
  const filtered = useMemo(
    () =>
      filterLogEntries(entries, {
        query,
        level,
        scope: secondary,
        scopeOf: activeSecondary.valueOf,
        searchTextOf: (e) => `${e.message} ${e.origin ?? ""}`,
      }),
    [entries, query, level, secondary, activeSecondary]
  )
  // Filter-independent so typing in the search box never re-walks the buffer.
  const counts = useMemo(() => logCounts(entries), [entries])

  const lastRow = Math.max(0, filtered.length - 1)
  const selected = follow ? lastRow : Math.min(index, lastRow)
  const itemRows = reserveExtraChrome ? logPanelItemRows(maxRows) : maxRows
  const win = windowList(filtered.length, selected, itemRows)

  const scrollTo = (next: number) => {
    const clamped = Math.max(0, Math.min(next, lastRow))
    setIndex(clamped)
    setFollow(clamped >= lastRow)
  }

  const scope = secondaryFilter
    ? describeLogFilterParts(
        counts.total,
        filtered.length,
        [
          level !== "all" ? `level:${level}` : null,
          secondary !== "all" ? `${secondaryFilter.label}:${secondary}` : null,
        ],
        query
      )
    : describeLogFilter(
        { query, level, channel: secondary as LogChannelFilter },
        counts.total,
        filtered.length
      )

  const inject = (rows: LogEntry[]) => {
    if (onInject && rows.length > 0) onInject(rows, scope)
  }

  const handleMouse = usePanelClick({
    boxRef,
    headerRows: 2 + (showChannelChips || statusSummary ? 1 : 0),
    borderRows: listPanelBorderRows(screenReader),
    hasAboveMore: win.above > 0,
    visibleCount: win.end - win.start,
    onPick: selectOnClick ? (offset) => scrollTo(win.start + offset) : () => undefined,
    onWheel: (dir) => scrollTo(dir === "up" ? selected - 1 : selected + 1),
  })

  useListPanelInput({
    isActive,
    handleMouse,
    onKey: (input, key) => {
      if (key.tab) {
        if (key.shift) setSecondary((current) => activeSecondary.next(current, entries))
        else setLevel(nextLevelFilter)
        return
      }
      if (!key.ctrl) return
      const ch = input.toLowerCase()
      if (ch === "a") return inject(filtered)
      if (ch === "f") {
        setFollow((f) => {
          if (!f) setIndex(lastRow)
          return !f
        })
      } else if (ch === "l") {
        onClear()
        setIndex(0)
        setFollow(true)
      } else if (ch === "y") {
        onCopy(
          formatEntriesForCopy(filtered, (entry) =>
            formatLogLine(entry, formatOrigin(entry) || undefined)
          )
        )
      }
    },
    onNavigate: (delta) => scrollTo(selected + delta),
    pageSize: itemRows,
    onSelect: () => {
      const row = filtered[selected]
      if (row) inject([row])
    },
    onCancel: onClose,
    filter: { query, onQueryChange: setQuery },
  })

  const chips = showChannelChips
    ? LOG_CHANNELS.filter((c) => counts.channels[c] > 0)
        .map((c) => `${c} ${counts.channels[c]}`)
        .join(" · ")
    : ""

  const header = (
    <>
      <Text bold>
        {title} · {counts.total}
        <Text color={theme.muted}>{"  "}</Text>
        {counts.levels.error > 0 ? (
          <Text color={theme.danger}>{counts.levels.error} err </Text>
        ) : null}
        {counts.levels.warn > 0 ? (
          <Text color={theme.warning}>{counts.levels.warn} warn </Text>
        ) : null}
        {follow ? <Text color={theme.info}>· following</Text> : null}
      </Text>
      {showChannelChips ? (
        <Text color={theme.muted} dimColor wrap="truncate-end">
          {chips || "no channels yet"}
        </Text>
      ) : statusSummary ? (
        <Text color={theme.muted} dimColor>
          {statusSummary}
        </Text>
      ) : null}
    </>
  )

  return (
    <FilterableListPanel
      boxRef={boxRef}
      width={width}
      header={header}
      filter={{ query, placeholder: scope }}
      totalCount={counts.total}
      emptyMessage={emptyText}
      window={win}
      items={filtered}
      selectedIndex={selected}
      renderItem={(l, _row, isSel) => {
        const origin = formatOrigin(l)
        return (
          <Text key={l.id} wrap="truncate-end">
            <Text color={isSel ? theme.accent : undefined}>{isSel ? "❯ " : "  "}</Text>
            <Text color={theme.muted}>{formatLogTime(l.ts)} </Text>
            <Text color={theme[levelToken(l.level)]}>{levelLabel(l.level)} </Text>
            {origin ? <Text color={theme.muted}>{origin} </Text> : null}
            <Text>{l.message}</Text>
          </Text>
        )
      }}
      footerHints={footerHints}
    />
  )
}
