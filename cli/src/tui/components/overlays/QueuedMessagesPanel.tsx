/**
 * The `/queue` panel: view, edit or delete the messages typed while a turn ran
 * that still wait for the next turn boundary, composing {@link FilterableListPanel}.
 */
import React, { useRef } from "react"
import { Text, type DOMElement } from "ink"

import { useTheme } from "../../theme/context"
import { useScreenReader } from "../../render/context"
import { usePanelClick } from "../../input/use-panel-click"
import { truncateToWidth } from "../../markdown/width"
import { windowList } from "../list-window"
import {
  DEFAULT_LIST_PANEL_MAX_ROWS,
  FilterableListPanel,
  listPanelBorderRows,
  useListPanelCursor,
  useListPanelInput,
} from "../FilterableListPanel"
import { useCliTranslations } from "../../i18n"

/** Columns the row prefix (`❯ ` plus the 1-based position) and border take. */
const ROW_CHROME = 10

export function QueuedMessagesPanel({
  messages,
  onEdit,
  onRemove,
  onClear,
  onCancel,
  isActive = true,
  maxRows = DEFAULT_LIST_PANEL_MAX_ROWS,
  width,
}: {
  /** The queued messages, oldest (sent first) at index 0. */
  messages: string[]
  /** Withdraw message `index` into the composer; `text` is the row as shown. */
  onEdit: (index: number, text: string) => void
  /** Delete message `index`; `text` is the row as shown. */
  onRemove: (index: number, text: string) => void
  onClear: () => void
  onCancel: () => void
  isActive?: boolean
  maxRows?: number
  width?: number
}) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const t = useCliTranslations("cliUiCommands")
  const boxRef = useRef<DOMElement | null>(null)

  const { index: safeIndex, setIndex, moveBy } = useListPanelCursor(messages.length)
  const current = messages[safeIndex]
  const win = windowList(messages.length, safeIndex, maxRows)
  const textWidth = Math.max(8, (width ?? 80) - ROW_CHROME)

  const handleMouse = usePanelClick({
    boxRef,
    headerRows: 1,
    borderRows: listPanelBorderRows(screenReader),
    hasAboveMore: win.above > 0,
    visibleCount: win.end - win.start,
    onPick: (offset) => {
      const index = win.start + offset
      const target = messages[index]
      if (target !== undefined) {
        setIndex(index)
        onEdit(index, target)
      }
    },
    onWheel: (dir) => moveBy(dir === "up" ? -1 : 1),
  })

  useListPanelInput({
    isActive,
    handleMouse,
    onKey: (input, key) => {
      if (input === "d" || input === "D" || key.backspace || key.delete) {
        if (current !== undefined) onRemove(safeIndex, current)
      } else if (input === "c" || input === "C") {
        if (messages.length > 0) onClear()
      }
    },
    onNavigate: moveBy,
    onSelect: () => {
      if (current !== undefined) onEdit(safeIndex, current)
    },
    onCancel,
  })

  return (
    <FilterableListPanel
      boxRef={boxRef}
      width={width}
      header={
        <Text bold>
          {t("queueTitle")}
          <Text color={theme.muted}>
            {"  "}
            {messages.length}
          </Text>
        </Text>
      }
      emptyMessage={t("queueEmpty")}
      window={win}
      items={messages}
      selectedIndex={safeIndex}
      renderItem={(message, index, selected) => (
        <Text key={index} color={selected ? theme.accent : undefined} bold={selected}>
          {selected ? "❯ " : "  "}
          <Text color={theme.muted}>{`${index + 1}. `}</Text>
          {truncateToWidth(message.replace(/\s+/g, " ").trim(), textWidth)}
        </Text>
      )}
      footerHints={t("queueFooter")}
    />
  )
}
