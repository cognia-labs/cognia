/**
 * Interactive `/agents` panel (default Ctrl+B): live board of in-turn and
 * background sub-agent runs, composing {@link FilterableListPanel}.
 */
import React, { useEffect, useRef, useState } from "react"
import { Text, type DOMElement } from "ink"

import { useTheme } from "../../theme/context"
import { animationClock } from "../../render/animation-clock"
import { useScreenReader } from "../../render/context"
import { windowList } from "../list-window"
import { panelColumns } from "../overlay-layout"
import {
  DEFAULT_LIST_PANEL_MAX_ROWS,
  FilterableListPanel,
  listPanelBorderRows,
  useListPanelCursor,
  useListPanelInput,
} from "../FilterableListPanel"
import { usePanelClick } from "../../input/use-panel-click"
import { agentInkColor } from "../../theme/agent-color"
import {
  agentRowBadge,
  agentRowHint,
  agentRowTask,
  agentSummary,
  AGENTS_PANEL_FOOTER,
  type AgentPanelRow,
} from "../../runtime/agents-panel-model"

export interface AgentsPanelProps {
  rows: AgentPanelRow[]
  onView: (row: AgentPanelRow) => void
  onStop?: (row: AgentPanelRow) => void
  onCancel: () => void
  refresh?: () => AgentPanelRow[]
  now?: number
  isActive?: boolean
  maxRows?: number
  width?: number | string
}

export function AgentsPanel({
  rows: rowsProp,
  onView,
  onStop,
  onCancel,
  refresh,
  now: nowProp,
  isActive = true,
  maxRows = DEFAULT_LIST_PANEL_MAX_ROWS,
  width,
}: AgentsPanelProps): React.ReactElement {
  const theme = useTheme()
  const boxRef = useRef<DOMElement | null>(null)
  // One shared 1s timer drives both elapsed clock (disabled when controlled or
  // under a screen reader) and live row refreshes.
  const screenReader = useScreenReader()
  const needsClock = nowProp === undefined && !screenReader
  const [tickNow, setTickNow] = useState(() => Date.now())
  const [liveRows, setLiveRows] = useState<AgentPanelRow[] | null>(null)
  useEffect(() => {
    if (!needsClock && !refresh) return
    return animationClock.subscribe(1000, () => {
      if (needsClock) setTickNow(Date.now())
      if (refresh) setLiveRows(refresh())
    })
  }, [needsClock, refresh])
  const now = screenReader ? undefined : (nowProp ?? tickNow)
  const rows = refresh ? (liveRows ?? rowsProp) : rowsProp

  const { index: safeIndex, setIndex, moveBy } = useListPanelCursor(rows.length)
  const current = rows[safeIndex]
  const summary = agentSummary(rows)
  const rowColumns = panelColumns(width)
  const win = windowList(rows.length, safeIndex, maxRows)

  const handleMouse = usePanelClick({
    boxRef,
    headerRows: 1,
    borderRows: listPanelBorderRows(screenReader),
    hasAboveMore: win.above > 0,
    visibleCount: win.end - win.start,
    onPick: (offset) => {
      const target = rows[win.start + offset]
      if (target) {
        setIndex(win.start + offset)
        onView(target)
      }
    },
    onWheel: (dir) => moveBy(dir === "up" ? -1 : 1),
  })

  useListPanelInput({
    isActive,
    handleMouse,
    onKey: (input) => {
      if (
        input.toLowerCase() === "s" &&
        current?.status === "running" &&
        (current.runtimeTaskId || current.runId)
      ) {
        onStop?.(current)
      }
    },
    onNavigate: moveBy,
    onSelect: () => {
      if (current) onView(current)
    },
    onCancel,
  })

  return (
    <FilterableListPanel
      boxRef={boxRef}
      width={width}
      header={
        <Text bold>
          Agents · running {summary.running} · settled {summary.settled}
        </Text>
      }
      emptyMessage="no sub-agents running or recorded"
      window={win}
      items={rows}
      selectedIndex={safeIndex}
      renderItem={(agentRow, _row, selected) => {
        const badge = agentRowBadge(
          agentRow.status,
          now === undefined ? undefined : Math.floor(now / 1000)
        )
        const task = agentRowTask(agentRow, now, rowColumns)
        const indent = "  ".repeat(agentRow.depth ?? 0)
        return (
          <Text key={agentRow.id} color={selected ? theme.accent : undefined} bold={selected}>
            {selected ? "❯ " : "  "}
            {indent}
            {agentRow.depth ? <Text color={theme.muted}>└ </Text> : null}
            <Text color={theme[badge.token]}>{badge.glyph}</Text>{" "}
            <Text color={selected ? theme.accent : agentInkColor(agentRow.color, theme.accent)}>
              {agentRow.name}
            </Text>
            <Text color={theme.muted}>
              {" "}
              · {agentRowHint(agentRow, now)}
              {task ? ` · ${task}` : ""}
            </Text>
          </Text>
        )
      }}
      footerHints={AGENTS_PANEL_FOOTER}
    />
  )
}
