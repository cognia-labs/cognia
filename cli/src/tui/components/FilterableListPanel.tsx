/**
 * Reusable bordered list-panel shell shared by the TUI's list overlays
 * (`LogPanel`, `McpLogPanel`, `MarketplaceBrowser`, `SkillPanel`, `McpPanel`,
 * `AgentsPanel`, `AttachmentsPanel`, `SubagentModelsPanel`), plus shared
 * cursor and modal keyboard helpers (`useListPanelCursor`, `useListPanelInput`,
 * `handleListTypeaheadKey`, `clampListIndex`).
 */
import React, { useState } from "react"
import { Box, Text, type DOMElement, type Key } from "ink"

import { useCliTranslations } from "../i18n"
import { useModalInput } from "../input/input-router"
import { handleSingleLineTextKey, pasteSingleLineText } from "../input/use-text-input-keys"
import { useScreenReader } from "../render/context"
import { useTheme } from "../theme/context"
import type { ListWindow } from "./list-window"
import { OverlayFooter } from "./OverlayFooter"

/** Default visible item-row cap for list-panel overlays. */
export const DEFAULT_LIST_PANEL_MAX_ROWS = 10

/** Clamp a list cursor into `[0, max(0, length - 1)]`. */
export function clampListIndex(index: number, length: number): number {
  if (length <= 0) return 0
  return Math.max(0, Math.min(index, length - 1))
}

/** Resolve the outer border style, omitting it in screen-reader mode unless opted out. */
export function resolveListPanelBorderStyle(
  borderStyle: "round" | "single" | undefined,
  screenReader: boolean,
  respectScreenReader: boolean
): "round" | "single" | undefined {
  return respectScreenReader && screenReader ? undefined : borderStyle
}

/** Number of top border rows reserved above the panel header (1 bordered, 0 borderless). */
export function listPanelBorderRows(
  screenReader: boolean,
  respectScreenReader = true,
  borderStyle: "round" | "single" | undefined = "round"
): number {
  return resolveListPanelBorderStyle(borderStyle, screenReader, respectScreenReader) ? 1 : 0
}

/** Local clamped cursor state shared by uncontrolled list panels. */
export function useListPanelCursor(length: number): {
  index: number
  setIndex: React.Dispatch<React.SetStateAction<number>>
  moveBy: (delta: number) => void
} {
  const [rawIndex, setIndex] = useState(0)
  const index = clampListIndex(rawIndex, length)
  const moveBy = (delta: number) =>
    setIndex((i) => clampListIndex(clampListIndex(i, length) + delta, length))
  return { index, setIndex, moveBy }
}

/**
 * Apply a single typeahead keystroke (`Ctrl+U`, grapheme-safe Backspace/Delete,
 * or printable glyph) to `query`. Delegates to {@link handleSingleLineTextKey},
 * rejecting control/navigation keys, `\r`/`\n`, and SGR mouse reports.
 */
export function handleListTypeaheadKey(
  input: string,
  key: Key,
  query: string,
  onQueryChange: (next: string) => void
): boolean {
  return handleSingleLineTextKey(input, key, query, { onChange: onQueryChange })
}

export interface UseListPanelInputOptions {
  isActive?: boolean
  handleMouse?: (input: string) => boolean
  /** Panel-specific bindings. Return `true` to suppress default list/typeahead handling. */
  onKey?: (input: string, key: Key) => boolean | void
  /** Called on ↑/↓ (`±1`) and, when `pageSize` is set, PgUp/PgDn (`±pageSize`). */
  onNavigate?: (delta: number) => void
  pageSize?: number
  onSelect?: () => void
  onCancel: () => void
  filter?: {
    query: string
    onQueryChange: (next: string) => void
  }
}

/**
 * Shared modal-input handler: mouse → panel bindings → Esc (clear filter then
 * close) → Enter → ↑/↓/PgUp/PgDn → optional typeahead.
 */
export function useListPanelInput({
  isActive = true,
  handleMouse,
  onKey,
  onNavigate,
  pageSize,
  onSelect,
  onCancel,
  filter,
}: UseListPanelInputOptions): void {
  useModalInput(
    (input, key) => {
      if (handleMouse?.(input)) return
      if (onKey?.(input, key) === true) return
      if (key.escape) {
        if (filter && filter.query) filter.onQueryChange("")
        else onCancel()
        return
      }
      // Always consume Enter before typeahead so panels without an Enter action
      // (such as `McpLogPanel`) never append a stray "\r" to the filter query.
      if (key.return) {
        onSelect?.()
        return
      }
      if (key.upArrow) return onNavigate?.(-1)
      if (key.downArrow) return onNavigate?.(1)
      if (pageSize !== undefined && key.pageUp) return onNavigate?.(-pageSize)
      if (pageSize !== undefined && key.pageDown) return onNavigate?.(pageSize)
      if (filter) handleListTypeaheadKey(input, key, filter.query, filter.onQueryChange)
    },
    {
      isActive,
      // A paste only refines the filter; panel shortcut keys never see it.
      onPaste: (text) => {
        if (filter) pasteSingleLineText(text, filter.query, { onChange: filter.onQueryChange })
      },
    }
  )
}

export interface ListPanelFilterDisplay {
  label?: string
  query: string
  placeholder: string
}

export type ListPanelFooterHints = string | readonly (string | false | null | undefined)[]

export interface FilterableListPanelProps<T> {
  boxRef?: React.RefObject<DOMElement | null>
  width?: number | string
  borderStyle?: "round" | "single"
  respectScreenReader?: boolean
  header: React.ReactNode
  filter?: ListPanelFilterDisplay
  totalCount?: number
  emptyMessage?: string
  noMatchesMessage?: string
  window: ListWindow
  items: readonly T[]
  renderItem: (item: T, absoluteIndex: number, isSelected: boolean) => React.ReactNode
  selectedIndex: number
  aboveFooter?: React.ReactNode
  footerHints?: ListPanelFooterHints
}

export function FilterableListPanel<T>({
  boxRef,
  width,
  borderStyle = "round",
  respectScreenReader = true,
  header,
  filter,
  totalCount,
  emptyMessage,
  noMatchesMessage,
  window: win,
  items,
  renderItem,
  selectedIndex,
  aboveFooter,
  footerHints,
}: FilterableListPanelProps<T>): React.ReactElement {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const t = useCliTranslations("cliUiCommon")

  const effectiveBorderStyle = resolveListPanelBorderStyle(
    borderStyle,
    screenReader,
    respectScreenReader
  )
  const visible = items.slice(win.start, win.end)
  const effectiveTotal = totalCount ?? items.length
  const emptyStateText =
    effectiveTotal === 0 && emptyMessage !== undefined
      ? emptyMessage
      : items.length === 0
        ? (noMatchesMessage ?? t("listPanel.noMatches"))
        : null

  const hints =
    footerHints === undefined
      ? []
      : (typeof footerHints === "string" ? [footerHints] : footerHints).filter(
          (hint): hint is string => typeof hint === "string" && hint.length > 0
        )

  return (
    <Box
      ref={boxRef}
      flexDirection="column"
      borderStyle={effectiveBorderStyle}
      borderColor={theme.border}
      paddingX={1}
      width={width}
    >
      {header}
      {filter ? (
        <Text wrap="truncate-end">
          <Text color={theme.muted}>{filter.label ?? t("listPanel.filter")}</Text>
          {filter.query ? (
            <Text>{filter.query}</Text>
          ) : (
            <Text color={theme.muted} dimColor>
              {filter.placeholder}
            </Text>
          )}
        </Text>
      ) : null}
      {emptyStateText !== null ? (
        <Text color={theme.muted} dimColor>
          {"  "}
          {emptyStateText}
        </Text>
      ) : (
        <>
          {win.above > 0 ? (
            <Text color={theme.muted} dimColor>
              {"  "}
              {t("moreAbove", { count: win.above })}
            </Text>
          ) : null}
          {visible.map((item, i) => {
            const absoluteIndex = win.start + i
            const node = renderItem(item, absoluteIndex, absoluteIndex === selectedIndex)
            return React.isValidElement(node) && node.key !== null ? (
              node
            ) : (
              <React.Fragment key={absoluteIndex}>{node}</React.Fragment>
            )
          })}
          {win.below > 0 ? (
            <Text color={theme.muted} dimColor>
              {"  "}
              {t("moreBelow", { count: win.below })}
            </Text>
          ) : null}
        </>
      )}
      {aboveFooter}
      {hints.map((hint, i) => (
        <OverlayFooter key={`${i}:${hint}`} hint={hint} />
      ))}
    </Box>
  )
}
