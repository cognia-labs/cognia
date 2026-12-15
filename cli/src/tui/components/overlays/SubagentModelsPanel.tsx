/**
 * The `/agents models` panel: controlled master list assigning a provider/model
 * to each dispatchable subagent, composing {@link FilterableListPanel}.
 */
import React, { useRef } from "react"
import { Box, Text, type DOMElement } from "ink"

import { useTheme } from "../../theme/context"
import { useScreenReader } from "../../render/context"
import { windowList } from "../list-window"
import { fitToWidth, stringWidth, truncateToWidth } from "../../markdown/width"
import { panelColumns } from "../overlay-layout"
import {
  DEFAULT_LIST_PANEL_MAX_ROWS,
  FilterableListPanel,
  clampListIndex,
  listPanelBorderRows,
  useListPanelInput,
} from "../FilterableListPanel"
import { usePanelClick } from "../../input/use-panel-click"
import { SUBAGENT_MODELS_FOOTER, type SubagentModelRow } from "../../runtime/subagent-models-model"

function sourceBadge(source: SubagentModelRow["source"]): {
  token: "accent" | "secondary" | "muted"
  label: string
} {
  switch (source) {
    case "override":
      return { token: "accent", label: "override" }
    case "frontmatter":
      return { token: "secondary", label: "frontmatter" }
    case "inherit":
      return { token: "muted", label: "inherit" }
  }
}

export interface SubagentModelsPanelProps {
  rows: SubagentModelRow[]
  index: number
  onMove: (delta: number) => void
  onCycleModel: (row: SubagentModelRow, delta: number) => void
  onCycleProvider: (row: SubagentModelRow, delta: number) => void
  onReset: (row: SubagentModelRow) => void
  onClose: () => void
  isActive?: boolean
  maxRows?: number
  width?: number | string
}

/** Border, padding and 4-space indent reserved before a focused row's description. */
const DESCRIPTION_CHROME = 8

export function SubagentModelsPanel({
  rows,
  index,
  onMove,
  onCycleModel,
  onCycleProvider,
  onReset,
  onClose,
  isActive = true,
  maxRows = DEFAULT_LIST_PANEL_MAX_ROWS,
  width,
}: SubagentModelsPanelProps): React.ReactElement {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const boxRef = useRef<DOMElement | null>(null)
  const safeIndex = clampListIndex(index, rows.length)
  const current = rows[safeIndex]

  const overrides = rows.filter((r) => r.source === "override").length
  const win = windowList(rows.length, safeIndex, maxRows)
  const labelWidth = Math.min(24, Math.max(0, ...rows.map((r) => stringWidth(r.name))))

  // Focused row renders an extra description line below it; shift click offsets
  // past focusOffset+1 by -1 and ignore clicks on the description line itself.
  const descShown = Boolean(current?.description)
  const focusOffset = safeIndex - win.start
  const handleMouse = usePanelClick({
    boxRef,
    headerRows: 1,
    borderRows: listPanelBorderRows(screenReader),
    hasAboveMore: win.above > 0,
    visibleCount: win.end - win.start + (descShown ? 1 : 0),
    onPick: (rendered) => {
      if (descShown && rendered === focusOffset + 1) return
      const itemOffset = descShown && rendered > focusOffset + 1 ? rendered - 1 : rendered
      const at = win.start + itemOffset
      if (rows[at]) onMove(at - safeIndex)
    },
    onWheel: (dir) => onMove(dir === "up" ? -1 : 1),
  })

  useListPanelInput({
    isActive,
    handleMouse,
    onKey: (input, key) => {
      if (!current) return
      if (key.leftArrow) return onCycleModel(current, -1)
      if (key.rightArrow) return onCycleModel(current, 1)
      if (input === "p" || input === "P") return onCycleProvider(current, input === "P" ? -1 : 1)
      if (input === "r" || input === "R") return onReset(current)
    },
    onNavigate: onMove,
    onCancel: onClose,
  })

  return (
    <FilterableListPanel
      boxRef={boxRef}
      width={width}
      header={
        <Text bold>
          Subagent models{" "}
          <Text color={theme.muted}>
            · {rows.length} agent{rows.length === 1 ? "" : "s"} · {overrides} overridden
          </Text>
        </Text>
      }
      emptyMessage="no subagents found — add markdown files under .cognia/agents/"
      window={win}
      items={rows}
      selectedIndex={safeIndex}
      renderItem={(row, _at, focused) => {
        const badge = sourceBadge(row.source)
        const model = row.model ?? "default"
        return (
          <Box key={row.id} flexDirection="column">
            <Box>
              <Text color={focused ? theme.accent : undefined} bold={focused}>
                {focused ? "❯ " : "  "}
                {fitToWidth(row.name, labelWidth)}
                {"  "}
              </Text>
              <Text color={theme.muted}>{row.provider} / </Text>
              <Text color={focused ? theme.accent : theme.secondary} bold={focused}>
                {`‹ ${model} ›`}
              </Text>
              <Text color={theme[badge.token]}> {badge.label}</Text>
            </Box>
            {focused && row.description ? (
              <Text color={theme.muted} dimColor>
                {"    "}
                {truncateToWidth(
                  row.description.replace(/\s+/g, " ").trim(),
                  Math.max(8, panelColumns(width) - DESCRIPTION_CHROME)
                )}
              </Text>
            ) : null}
          </Box>
        )
      }}
      footerHints={SUBAGENT_MODELS_FOOTER}
    />
  )
}
