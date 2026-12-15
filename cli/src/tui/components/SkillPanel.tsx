/**
 * Interactive `/skill` panel: browsable rows with origin, category, usage,
 * validation badges, toggle, bulk enable/disable, detail pager, and load mode.
 */
import React, { useRef, useState } from "react"
import { Text, type DOMElement } from "ink"

import { useTheme } from "../theme/context"
import { useScreenReader } from "../render/context"
import { usePanelClick } from "../input/use-panel-click"
import { windowList } from "./list-window"
import {
  DEFAULT_LIST_PANEL_MAX_ROWS,
  FilterableListPanel,
  listPanelBorderRows,
  useListPanelCursor,
  useListPanelInput,
} from "./FilterableListPanel"
import {
  filterSkillRows,
  skillBadge,
  skillRowHint,
  skillSummary,
  SKILL_PANEL_FOOTER,
  type SkillPanelRow,
} from "../runtime/skill-panel-model"

export interface SkillPanelProps {
  rows: SkillPanelRow[]
  onToggle: (id: string) => void
  /** Bulk enable/disable the currently-filtered rows (Ctrl+A / Ctrl+D). */
  onSetAll: (ids: string[], enabled: boolean) => void
  onShow: (id: string) => void
  onCreate: () => void
  onDelete: (id: string) => void
  onCancel: () => void
  /** Cycle the skill load mode (full ⇄ name-only). Ctrl+T. Optional. */
  onToggleLoadMode?: () => void
  /** Current load mode, shown in the header so the cost trade-off is visible. */
  loadMode?: "full" | "name"
  isActive?: boolean
  maxRows?: number
  width?: number | string
}

export function SkillPanel({
  rows,
  onToggle,
  onSetAll,
  onShow,
  onCreate,
  onDelete,
  onCancel,
  onToggleLoadMode,
  loadMode,
  isActive = true,
  maxRows = DEFAULT_LIST_PANEL_MAX_ROWS,
  width,
}: SkillPanelProps) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const [query, setQuery] = useState("")
  const boxRef = useRef<DOMElement | null>(null)

  const filtered = filterSkillRows(rows, query)
  const { index: safeIndex, setIndex, moveBy } = useListPanelCursor(filtered.length)
  const current = filtered[safeIndex]
  const summary = skillSummary(rows)
  const win = windowList(filtered.length, safeIndex, maxRows)

  // Header = title + filter line (2 rows); click opens detail pager (same as Enter).
  const handleMouse = usePanelClick({
    boxRef,
    headerRows: 2,
    borderRows: listPanelBorderRows(screenReader),
    hasAboveMore: win.above > 0,
    visibleCount: win.end - win.start,
    onPick: (offset) => {
      const target = filtered[win.start + offset]
      if (target) {
        setIndex(win.start + offset)
        onShow(target.id)
      }
    },
    onWheel: (dir) => moveBy(dir === "up" ? -1 : 1),
  })

  useListPanelInput({
    isActive,
    handleMouse,
    onKey: (input, key) => {
      if (key.tab || input === " ") {
        if (current) onToggle(current.id)
        return true
      }
      if (!key.ctrl) return
      const ch = input.toLowerCase()
      if (ch === "n") return onCreate()
      if (ch === "x") {
        if (current) onDelete(current.id)
      } else if (ch === "a" || ch === "d") {
        if (filtered.length > 0)
          onSetAll(
            filtered.map((r) => r.id),
            ch === "a"
          )
      } else if (ch === "t") {
        onToggleLoadMode?.()
      }
    },
    onNavigate: moveBy,
    onSelect: () => {
      if (current) onShow(current.id)
    },
    onCancel,
    filter: {
      query,
      onQueryChange: (next) => {
        setQuery(next)
        setIndex(0)
      },
    },
  })

  return (
    <FilterableListPanel
      boxRef={boxRef}
      width={width}
      header={
        <Text bold>
          Skills · {summary.total}
          <Text color={theme.muted}>
            {"  "}
            {summary.enabled} on
            {summary.issues > 0 ? ` · ${summary.issues} with issues` : ""}
            {loadMode ? ` · load: ${loadMode === "name" ? "name-only" : "full"}` : ""}
          </Text>
        </Text>
      }
      filter={{ query, placeholder: "(all)" }}
      window={win}
      items={filtered}
      selectedIndex={safeIndex}
      renderItem={(r, _row, selected) => {
        const badge = skillBadge(r)
        const hint = skillRowHint(r)
        return (
          <Text key={r.id} color={selected ? theme.accent : undefined} bold={selected}>
            {selected ? "❯ " : "  "}
            <Text color={theme[badge.token]}>{badge.glyph}</Text>
            {badge.warn ? <Text color={theme.warning}> ⚠</Text> : null} {r.name}
            {hint ? <Text color={theme.muted}> · {hint}</Text> : null}
          </Text>
        )
      }}
      footerHints={SKILL_PANEL_FOOTER}
    />
  )
}
