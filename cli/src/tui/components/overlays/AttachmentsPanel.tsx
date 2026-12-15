/**
 * The `/images` panel: manage pasted `[Image N]` attachments in the composer
 * draft, composing {@link FilterableListPanel}.
 */
import React, { useRef } from "react"
import { Text, type DOMElement } from "ink"

import { useTheme } from "../../theme/context"
import { useScreenReader } from "../../render/context"
import { usePanelClick } from "../../input/use-panel-click"
import { windowList } from "../list-window"
import {
  DEFAULT_LIST_PANEL_MAX_ROWS,
  FilterableListPanel,
  listPanelBorderRows,
  useListPanelCursor,
  useListPanelInput,
} from "../FilterableListPanel"
import { useCliTranslations } from "../../i18n"

/** One attachment row: the placeholder label plus its resolved file path. */
export interface AttachmentRow {
  label: string
  path: string
  exists: boolean
}

export function AttachmentsPanel({
  rows,
  onRemove,
  onOpen,
  onCancel,
  isActive = true,
  maxRows = DEFAULT_LIST_PANEL_MAX_ROWS,
  width,
}: {
  rows: AttachmentRow[]
  onRemove: (labels: string[]) => void
  onOpen: (path: string) => void
  onCancel: () => void
  isActive?: boolean
  maxRows?: number
  width?: number | string
}) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const t = useCliTranslations("cliUiCommands")
  const boxRef = useRef<DOMElement | null>(null)

  const { index: safeIndex, setIndex, moveBy } = useListPanelCursor(rows.length)
  const current = rows[safeIndex]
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
        onOpen(target.path)
      }
    },
    onWheel: (dir) => moveBy(dir === "up" ? -1 : 1),
  })

  useListPanelInput({
    isActive,
    handleMouse,
    onKey: (input, key) => {
      if (input === "d" || input === "D" || key.backspace || key.delete) {
        if (current) onRemove([current.label])
      } else if (input === "c" || input === "C") {
        if (rows.length > 0) onRemove(rows.map((r) => r.label))
      }
    },
    onNavigate: moveBy,
    onSelect: () => {
      if (current) onOpen(current.path)
    },
    onCancel,
  })

  return (
    <FilterableListPanel
      boxRef={boxRef}
      width={width}
      header={
        <Text bold>
          {t("imagesTitle")}
          <Text color={theme.muted}>
            {"  "}
            {rows.length}
          </Text>
        </Text>
      }
      emptyMessage={t("imagesEmpty")}
      window={win}
      items={rows}
      selectedIndex={safeIndex}
      renderItem={(r, _row, selected) => (
        <Text key={r.label} color={selected ? theme.accent : undefined} bold={selected}>
          {selected ? "❯ " : "  "}
          {r.label}
          <Text color={theme.muted}>
            {"  "}
            {r.path}
          </Text>
          {r.exists ? null : (
            <Text color={theme.warning}>
              {" · "}
              {t("imagesMissing")}
            </Text>
          )}
        </Text>
      )}
      footerHints={t("imagesFooter")}
    />
  )
}
