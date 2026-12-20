/**
 * The unified `/settings` panel: a sectioned hub over every tunable knob.
 *
 * The parent (App) owns `section` + row `index` in the reducer overlay and
 * reacts to the callbacks, mirroring {@link SelectList}. The panel renders the
 * live {@link SettingsSectionView} model from `runtime/settings-sections.ts`
 * and adds:
 *  - cross-section `/` search (reusing `filterSettingsRows`)
 *  - mouse wheel + row/tab clicks (reusing `usePanelClick` / `parseMouseEvent`)
 *  - per-section cursor memory, `PgUp`/`PgDn`/`Home`/`End`/`j`/`k` nav
 *  - enum editing with localized/human-readable labels, `i/N` progress, and
 *    live theme preview (reverted on `Esc`)
 *  - modified-from-default `•` markers, dependent-row `disabledReason` guards,
 *    inline transient status feedback, and `e` to open `config.json`
 */
import React, { useEffect, useMemo, useRef, useState } from "react"
import { Box, Text, type DOMElement } from "ink"
import { useModalInput } from "../../input/input-router"
import { singleLinePasteText } from "../../input/use-text-input-keys"

import { useCliTranslations } from "../../i18n"
import { useScreenReader } from "../../render/context"
import { useTheme } from "../../theme/context"
import { windowList, windowListWithinRows } from "../list-window"
import { clampWrappedText } from "../overlay-layout"
import { fitToWidth, stringWidth } from "../../markdown/width"
import { absoluteTopLeft } from "../../input/element-position"
import { parseMouseEvent } from "../../input/mouse"
import { usePanelClick } from "../../input/use-panel-click"
import {
  cycleEnum,
  filterSettingsRows,
  formatOptionDisplay,
  type SettingsRow,
  type SettingsSectionView,
} from "../../runtime/settings-sections"

/** Right-hand display of a row's current value, styled by control type. */
function rowValue(
  row: SettingsRow,
  accent: string,
  muted: string,
  screenReader: boolean,
  editing = false,
  editProgress?: string
): React.ReactNode {
  const c = row.control
  const dimmed = Boolean(row.disabledReason)
  if (c.type === "boolean") {
    const box = screenReader ? row.value : c.current ? "[x]" : "[ ]"
    const suffix = !screenReader && row.customBooleanNote ? ` ${row.customBooleanNote}` : ""
    return (
      <Text color={!dimmed && c.current ? accent : muted} dimColor={dimmed}>
        {box}
        {suffix}
      </Text>
    )
  }
  if (c.type === "enum") {
    if (editing) {
      return (
        <Text color={accent} wrap="truncate-end">
          {`‹ ${row.value} ›`}
          {editProgress ? <Text color={muted}>{` ${editProgress}`}</Text> : null}
        </Text>
      )
    }
    return (
      <Text color={dimmed ? muted : accent} dimColor={dimmed} wrap="truncate-end">
        {row.value}
      </Text>
    )
  }
  if (c.type === "keybind") {
    return (
      <Text color={dimmed ? muted : accent} dimColor={dimmed} wrap="truncate-end">
        {`${row.value} ›`}
      </Text>
    )
  }
  if (c.type === "readonly") {
    return (
      <Text color={muted} dimColor={dimmed} wrap="truncate-end">
        {row.value}
      </Text>
    )
  }
  // delegate / form / credential
  return (
    <Text color={muted} dimColor={dimmed} wrap="truncate-end">
      {`${row.value} ›`}
    </Text>
  )
}

export function SettingsOverlay({
  sections,
  section,
  index,
  initialQuery = "",
  width,
  maxRows,
  viewportRows,
  onMoveRow,
  onSelectRow,
  onSwitchSection,
  onSelectSection,
  onAdjust,
  onToggle,
  onActivate,
  onReset,
  onPreviewTheme,
  onOpenConfig,
  onClose,
  isActive = true,
}: {
  sections: SettingsSectionView[]
  section: number
  index: number
  /** Pre-populated cross-section search query (`/settings <query>`). */
  initialQuery?: string
  width?: number | string
  maxRows?: number
  /** Entire measured overlay region, including chrome. */
  viewportRows?: number
  onMoveRow: (delta: number) => void
  /** Jump directly to a row index within the active section (PgUp/PgDn/Home/End/click). */
  onSelectRow?: (rowIndex: number) => void
  onSwitchSection: (delta: number) => void
  /** Jump directly to a section + optional row index (tab click / scroll memory). */
  onSelectSection?: (sectionIndex: number, rowIndex?: number) => void
  onAdjust: (row: SettingsRow, delta: number) => void
  onToggle: (row: SettingsRow) => void
  onActivate: (row: SettingsRow) => void
  /** Reset the focused enum/boolean/keybind row to its product default. */
  onReset?: (row: SettingsRow) => void
  /** Live preview callback while cycling the `theme` enum (`null` clears preview). */
  onPreviewTheme?: (theme: string | null) => void
  /** Open `config.json` in the external editor (`e` shortcut). */
  onOpenConfig?: () => void
  onClose: () => void
  isActive?: boolean
}) {
  const theme = useTheme()
  const t = useCliTranslations("cliUiSettings")
  const screenReader = useScreenReader()
  const boxRef = useRef<DOMElement | null>(null)
  const rowMemoryRef = useRef(new Map<number, number>())

  const [searchOpen, setSearchOpen] = useState(() => initialQuery.trim().length > 0)
  const [query, setQuery] = useState(() => initialQuery)
  const [searchIndex, setSearchIndex] = useState(0)
  const [draft, setDraft] = useState<{ rowId: string; delta: number } | null>(null)
  const [statusFlash, setStatusFlash] = useState<string | null>(null)

  const searchHits = useMemo(
    () => (searchOpen ? filterSettingsRows(sections, query) : []),
    [searchOpen, sections, query]
  )
  const safeSearchIndex =
    searchHits.length > 0 ? Math.max(0, Math.min(searchIndex, searchHits.length - 1)) : 0

  const active = sections[section]
  const rows = active?.rows ?? []
  const current = searchOpen ? searchHits[safeSearchIndex]?.row : rows[index]
  const editing = draft?.rowId === current?.id && current?.control.type === "enum"
  const delta = editing ? draft.delta : 0
  const draftRawValue =
    editing && current?.control.type === "enum"
      ? cycleEnum(current.control.options, current.control.current, delta)
      : undefined
  const draftDisplayValue =
    editing && current && draftRawValue !== undefined
      ? formatOptionDisplay(current, draftRawValue)
      : undefined
  const editProgress =
    editing && current?.control.type === "enum" && draftRawValue !== undefined
      ? (() => {
          const pos = current.control.options.indexOf(draftRawValue)
          return pos >= 0 ? `${pos + 1}/${current.control.options.length}` : undefined
        })()
      : undefined

  // Auto-clear transient inline status flash so it never lingers stale.
  useEffect(() => {
    if (!statusFlash) return
    const timer = setTimeout(() => setStatusFlash(null), 2500)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    return () => clearTimeout(timer)
  }, [statusFlash])

  // Clear live theme preview on unmount.
  useEffect(() => () => onPreviewTheme?.(null), [onPreviewTheme])

  const clearDraft = () => {
    if (draft) {
      setDraft(null)
      onPreviewTheme?.(null)
    }
  }

  const jumpSection = (deltaOrTarget: number, absolute = false) => {
    clearDraft()
    setStatusFlash(null)
    if (sections.length === 0) return
    rowMemoryRef.current.set(section, index)
    if (onSelectSection) {
      const raw = absolute ? deltaOrTarget : section + deltaOrTarget
      const target = ((raw % sections.length) + sections.length) % sections.length
      onSelectSection(target, rowMemoryRef.current.get(target) ?? 0)
      return
    }
    onSwitchSection(deltaOrTarget)
  }

  const moveRowTo = (nextIndex: number) => {
    clearDraft()
    setStatusFlash(null)
    if (searchOpen) {
      if (searchHits.length === 0) return
      setSearchIndex(Math.max(0, Math.min(nextIndex, searchHits.length - 1)))
      return
    }
    if (rows.length === 0) return
    const clamped = Math.max(0, Math.min(nextIndex, rows.length - 1))
    if (onSelectRow) onSelectRow(clamped)
    else onMoveRow(clamped - index)
  }

  const moveRowBy = (step: number) => {
    clearDraft()
    setStatusFlash(null)
    if (searchOpen) {
      if (searchHits.length === 0) return
      setSearchIndex(
        (cur) => (((cur + step) % searchHits.length) + searchHits.length) % searchHits.length
      )
      return
    }
    onMoveRow(step)
  }

  const triggerRowAction = (row: SettingsRow, viaSpace = false) => {
    if (row.disabledReason) {
      setStatusFlash(row.disabledReason)
      return
    }
    const c = row.control
    if (viaSpace) {
      if (c.type === "boolean") {
        onToggle(row)
        setStatusFlash(t("statusSaved"))
      }
      return
    }
    if (c.type === "enum" && !row.unavailable && c.options.length > 0) {
      if (editing) {
        setDraft(null)
        onPreviewTheme?.(null)
        if (delta !== 0) {
          onAdjust(row, delta)
          setStatusFlash(t("statusSaved"))
        }
      } else {
        setDraft({ rowId: row.id, delta: 0 })
      }
    } else if (c.type === "boolean") {
      onToggle(row)
      setStatusFlash(t("statusSaved"))
    } else if (
      c.type === "delegate" ||
      c.type === "form" ||
      c.type === "credential" ||
      c.type === "keybind"
    ) {
      onActivate(row)
    }
  }

  const border = !screenReader && (viewportRows === undefined || viewportRows >= 8)
  const showTitle = viewportRows === undefined || viewportRows >= 5
  const hasAlert = Boolean(current?.unavailable || current?.disabledReason)
  const showDescription =
    (hasAlert && (viewportRows === undefined || viewportRows >= 5)) ||
    (Boolean(current?.description) && (viewportRows === undefined || viewportRows >= 8))
  const wrapDescription =
    showDescription && viewportRows !== undefined && viewportRows >= 12 && !screenReader
  const descriptionRows = showDescription ? (wrapDescription ? 2 : 1) : 0
  const innerWidth = Math.max(1, (typeof width === "number" ? width : 80) - (border ? 4 : 2))
  const listLength = searchOpen ? searchHits.length : rows.length
  const listIndex = searchOpen ? safeSearchIndex : index
  const budget = Math.max(
    1,
    (viewportRows ?? Infinity) - (border ? 2 : 0) - Number(showTitle) - 2 - descriptionRows
  )
  const win =
    viewportRows === undefined
      ? windowList(listLength, listIndex, maxRows ?? listLength)
      : windowListWithinRows(listLength, listIndex, Math.min(budget, maxRows ?? Infinity))
  const showIndicators = viewportRows === undefined || budget >= 3

  // Keep the active tab visible in a single terminal row.
  let tabStart = 0
  let tabEnd = sections.length
  const tabText = (i: number) => (i === section ? `[${sections[i].title}]` : sections[i].title)
  const tabSize = () =>
    sections
      .slice(tabStart, tabEnd)
      .reduce((sum, _, i) => sum + stringWidth(tabText(tabStart + i)) + 1, -1) +
    (tabStart > 0 ? 2 : 0) +
    (tabEnd < sections.length ? 2 : 0)
  while (tabEnd - tabStart > 1 && tabSize() > innerWidth) {
    if (section - tabStart > tabEnd - section - 1) tabStart++
    else tabEnd--
  }

  // Compute exact tab column ranges for mouse click hit-testing.
  const tabHitRanges: Array<{ start: number; end: number; target: number | "prev" | "next" }> = []
  let tabCol = 0
  if (tabStart > 0) {
    tabHitRanges.push({ start: 0, end: 2, target: "prev" })
    tabCol += 2
  }
  for (let i = tabStart; i < tabEnd; i++) {
    if (i > tabStart) tabCol += 1
    const w = stringWidth(tabText(i))
    tabHitRanges.push({ start: tabCol, end: tabCol + w, target: i })
    tabCol += w
  }
  if (tabEnd < sections.length) {
    tabHitRanges.push({ start: tabCol, end: tabCol + 2, target: "next" })
  }

  const visibleCount = win.end - win.start
  const headerRows = Number(showTitle) + 1 // title + (tabs or search bar)
  const handleRowMouse = usePanelClick({
    boxRef,
    headerRows,
    hasAboveMore: showIndicators && win.above > 0,
    visibleCount,
    borderRows: border ? 1 : 0,
    onPick: (offset) => {
      const targetIndex = win.start + offset
      if (targetIndex === listIndex) {
        const targetRow = searchOpen ? searchHits[targetIndex]?.row : rows[targetIndex]
        if (targetRow) triggerRowAction(targetRow)
      } else {
        moveRowTo(targetIndex)
      }
    },
    onWheel: (dir) => moveRowBy(dir === "up" ? -1 : 1),
  })

  const handleMouse = (input: string): boolean => {
    const mouse = parseMouseEvent(input)
    if (!mouse) return false
    if (mouse.kind === "click" && !searchOpen) {
      const pos = absoluteTopLeft(boxRef.current)
      if (pos) {
        const tabRow = pos.top + (border ? 1 : 0) + Number(showTitle)
        if (mouse.row - 1 === tabRow) {
          const clickCol = mouse.col - 1 - pos.left - (border ? 2 : 1)
          const hit = tabHitRanges.find((r) => clickCol >= r.start && clickCol < r.end)
          if (hit) {
            if (hit.target === "prev") jumpSection(-1)
            else if (hit.target === "next") jumpSection(1)
            else jumpSection(hit.target, true)
            return true
          }
        }
      }
    }
    return handleRowMouse(input)
  }

  useModalInput(
    (input, key) => {
      if (handleMouse(input)) return

      if (key.escape) {
        if (editing) {
          clearDraft()
          return
        }
        if (searchOpen) {
          setSearchOpen(false)
          setQuery("")
          setSearchIndex(0)
          return
        }
        onPreviewTheme?.(null)
        onClose()
        return
      }

      // Search input mode: printable characters edit query; arrows/Enter/Space
      // still navigate and act directly on filtered results.
      if (searchOpen && !editing) {
        if (key.backspace || key.delete) {
          if (query.length === 0) {
            setSearchOpen(false)
            setSearchIndex(0)
          } else {
            setQuery((q) => q.slice(0, -1))
            setSearchIndex(0)
          }
          return
        }
        if (key.upArrow) return moveRowBy(-1)
        if (key.downArrow) return moveRowBy(1)
        if (key.pageUp) return moveRowTo(safeSearchIndex - Math.max(1, visibleCount - 1))
        if (key.pageDown) return moveRowTo(safeSearchIndex + Math.max(1, visibleCount - 1))
        if (key.home) return moveRowTo(0)
        if (key.end) return moveRowTo(searchHits.length - 1)
        if (key.return && current) {
          triggerRowAction(current)
          return
        }
        if (key.tab) {
          setSearchOpen(false)
          setQuery("")
          setSearchIndex(0)
          jumpSection(key.shift ? -1 : 1)
          return
        }
        if (input === " " && query.length === 0 && current) {
          triggerRowAction(current, true)
          return
        }
        if (input && !key.ctrl && !key.meta) {
          setQuery((q) => q + input)
          setSearchIndex(0)
          return
        }
        return
      }

      if (key.tab || input === "[" || input === "]") {
        jumpSection(input === "[" || key.shift ? -1 : 1)
        return
      }
      if (key.upArrow || (!editing && input === "k")) {
        moveRowBy(-1)
        return
      }
      if (key.downArrow || (!editing && input === "j")) {
        moveRowBy(1)
        return
      }
      if (key.pageUp) {
        moveRowTo(index - Math.max(1, visibleCount - 1))
        return
      }
      if (key.pageDown) {
        moveRowTo(index + Math.max(1, visibleCount - 1))
        return
      }
      if (key.home) {
        moveRowTo(0)
        return
      }
      if (key.end) {
        moveRowTo(rows.length - 1)
        return
      }
      if (key.leftArrow || key.rightArrow) {
        const step = key.rightArrow ? 1 : -1
        if (editing && current?.control.type === "enum") {
          const nextDelta = delta + step
          setDraft({ rowId: current.id, delta: nextDelta })
          if (current.id === "theme") {
            const nextTheme = cycleEnum(current.control.options, current.control.current, nextDelta)
            onPreviewTheme?.(nextTheme)
          }
        } else {
          jumpSection(step)
        }
        return
      }
      if (input === "/" && !editing) {
        setSearchOpen(true)
        setQuery("")
        setSearchIndex(0)
        setStatusFlash(null)
        return
      }
      if ((input === "e" || input === "E") && !editing && onOpenConfig) {
        onOpenConfig()
        return
      }
      if (input === " ") {
        if (current) triggerRowAction(current, true)
        return
      }
      // `r` resets the focused enum/boolean/keybind row to its product default.
      if ((input === "r" || input === "R") && current && onReset) {
        if (current.disabledReason) {
          setStatusFlash(current.disabledReason)
          return
        }
        const kind = current.control.type
        if (kind === "enum" || kind === "boolean" || kind === "keybind") {
          clearDraft()
          onReset(current)
          setStatusFlash(current.modified === false ? t("statusAlreadyDefault") : t("statusReset"))
        }
        return
      }
      if (key.return && current) {
        triggerRowAction(current)
      }
    },
    {
      isActive,
      // Only the open search field takes pasted text; row shortcuts never do.
      onPaste: (text) => {
        if (!searchOpen || editing) return
        const insert = singleLinePasteText(text)
        if (!insert) return
        setQuery((q) => q + insert)
        setSearchIndex(0)
      },
    }
  )

  const visibleRows = searchOpen
    ? searchHits.slice(win.start, win.end).map((hit) => ({
        key: `${hit.sectionId}:${hit.row.id}`,
        row: hit.row,
        labelText: `[${hit.sectionTitle}] ${hit.row.label}`,
      }))
    : rows.slice(win.start, win.end).map((row) => ({
        key: row.id,
        row,
        labelText: row.label,
      }))

  // Lay labels into a common column so the value column aligns. Cap at 34
  // columns (or half width on narrower panes) so long labels never push values.
  const labelWidth = Math.min(
    34,
    Math.max(1, Math.floor(innerWidth / 2) - 4),
    Math.max(0, ...visibleRows.map((entry) => stringWidth(entry.labelText)))
  )

  const helpText = current?.unavailable ?? current?.disabledReason ?? current?.description
  const positionCounter = searchOpen
    ? searchHits.length > 0
      ? `${safeSearchIndex + 1}/${searchHits.length}`
      : "0/0"
    : rows.length > 0
      ? `${index + 1}/${rows.length}`
      : ""

  return (
    <Box
      ref={boxRef}
      flexDirection="column"
      borderStyle={border ? "round" : undefined}
      borderColor={theme.border}
      paddingX={1}
      width={width}
      flexShrink={0}
    >
      {/* Title + section/row position + transient inline status feedback. */}
      {showTitle ? (
        <Box justifyContent="space-between">
          <Text bold>
            {t("title")}
            {!searchOpen && sections.length > 1 ? (
              <Text color={theme.muted}>{`  ${section + 1}/${sections.length}`}</Text>
            ) : null}
            {statusFlash ? <Text color={theme.success}>{`  ✓ ${statusFlash}`}</Text> : null}
          </Text>
          {positionCounter ? <Text color={theme.muted}>{positionCounter}</Text> : null}
        </Box>
      ) : null}
      {/* Section tabs OR cross-section search input */}
      {searchOpen ? (
        <Text wrap="truncate-end">
          <Text color={theme.accent} bold>
            {"/ "}
          </Text>
          <Text>{query}</Text>
          <Text color={theme.accent}>▏</Text>
          {query.length === 0 ? (
            <Text color={theme.muted} dimColor>
              {`  ${t("searchPlaceholder")}`}
            </Text>
          ) : null}
        </Text>
      ) : (
        <Text wrap="truncate-end">
          {tabStart > 0 ? "‹ " : ""}
          {sections.slice(tabStart, tabEnd).map((s, i) => (
            <Text
              key={s.id}
              color={tabStart + i === section ? theme.accent : theme.muted}
              bold={tabStart + i === section}
            >
              {i > 0 ? " " : ""}
              {tabText(tabStart + i)}
            </Text>
          ))}
          {tabEnd < sections.length ? " ›" : ""}
        </Text>
      )}
      {showIndicators && win.above > 0 ? (
        <Text color={theme.muted} dimColor>
          {t("moreAbove", { count: win.above })}
        </Text>
      ) : null}
      {searchOpen && visibleRows.length === 0 ? (
        <Text color={theme.muted} dimColor>
          {`  ${t("searchEmpty")}`}
        </Text>
      ) : null}
      {visibleRows.map(({ key, row, labelText }, i) => {
        const at = win.start + i
        const focused = at === listIndex
        const disabled = Boolean(row.disabledReason)
        return (
          <Box key={key} flexShrink={0}>
            <Text
              color={focused ? theme.accent : disabled ? theme.muted : undefined}
              bold={focused}
              dimColor={disabled && !focused}
            >
              {focused ? "❯ " : "  "}
              {fitToWidth(labelText, labelWidth)}
              {row.modified ? <Text color={theme.accent}>{screenReader ? " *" : " •"}</Text> : "  "}
            </Text>
            {/* A row the active backend cannot honour shows "unavailable"
                instead of a value it would never apply. */}
            <Box flexGrow={1} minWidth={0}>
              {row.unavailable ? (
                <Text color={theme.muted} dimColor>
                  {t("unavailable")}
                </Text>
              ) : (
                rowValue(
                  focused && editing ? { ...row, value: draftDisplayValue ?? row.value } : row,
                  theme.accent,
                  theme.muted,
                  screenReader,
                  focused && editing,
                  focused && editing ? editProgress : undefined
                )
              )}
            </Box>
          </Box>
        )
      })}
      {showIndicators && win.below > 0 ? (
        <Text color={theme.muted} dimColor>
          {t("moreBelow", { count: win.below })}
        </Text>
      ) : null}
      {/* Help strip: unavailable / disabledReason takes precedence over description. */}
      {showDescription && helpText
        ? // Clamped to the rows the list budget reserved for it: a longer
          // description must not push the panel's border and title off screen.
          clampWrappedText(helpText, innerWidth - 2, descriptionRows).map((line, i) => (
            <Text key={i} color={hasAlert ? theme.warning : theme.muted} wrap="truncate-end">
              {`  ${line}`}
            </Text>
          ))
        : null}
      <Text color={editing || searchOpen ? theme.accent : theme.muted} wrap="truncate-end">
        {t(
          editing
            ? innerWidth < 36
              ? "editFooterTiny"
              : innerWidth < 70
                ? "editFooterCompact"
                : "editFooter"
            : searchOpen
              ? innerWidth < 46
                ? "searchFooterCompact"
                : "searchFooter"
              : innerWidth < 36
                ? "footerTiny"
                : innerWidth < 70
                  ? "footerCompact"
                  : "footer"
        )}
      </Text>
    </Box>
  )
}
