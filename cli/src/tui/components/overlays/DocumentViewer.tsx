/**
 * A scrollable, read-only pager for long documents — skill / tool detail and the
 * `/view` file viewer. Markdown bodies render through the Markdown tokenizer;
 * text bodies render verbatim (optionally syntax-highlighted). All scroll math is
 * pure ({@link ../document-view}); this component owns only the viewport size,
 * the scroll offset, and key handling.
 *
 * Keys: ↑/↓ line · PgUp/PgDn or Space/b page · g/G top/bottom · Esc/q/Enter close.
 */
import React from "react"
import { Box, Text } from "ink"
import { useCliTranslations } from "../../i18n"
import { useModalInput } from "../../input/input-router"
import { handleSingleLineTextKey, pasteSingleLineText } from "../../input/use-text-input-keys"

import { useDiffLanguage } from "../../markdown/shiki-terminal"
import { supportsHyperlinks } from "../../markdown/hyperlink"
import { defaultStyleColors } from "../TerminalSpans"
import { applyDocumentScrollKey, ScrollableDocumentBody } from "../ScrollableDocumentBody"
import { OVERLAY_CHROME_ROWS } from "../overlay-layout"
import { WHEEL_SCROLL_LINES } from "../app/app-helpers"
import { parseMouseEvent } from "../../input/mouse"
import { useScreenReader } from "../../render/context"
import { useTheme } from "../../theme/context"
import {
  clampScroll,
  positionLabel,
  prepareDocumentLines,
  renderPreparedDocumentLines,
} from "../document-view"
import {
  patchLineAtOffset,
  refinePatchLines,
  type PatchLayout,
  type PatchSectionInput,
} from "../patch-view"
import type { DocumentFormat } from "../../state/types"
import { contentRows } from "../../layout/terminal-layout"

type SearchMatch = { logical: number; offset: number }

export interface DocumentViewerProps {
  title: string
  body: string
  format: DocumentFormat
  lang?: string
  onClose: () => void
  /** Copy the complete, unwindowed document (used by `/transcript`). */
  onCopy?: (body: string) => void
  /** Insert the document's conclusion into the composer draft (e.g. `/council`). */
  onInsert?: () => void
  /** Test seam: viewport height in rows (defaults to the terminal height). */
  viewportRows?: number
  columns?: number
  /** Whether this pane owns keyboard navigation in a split view. */
  focused?: boolean
  /** `format: "diff"` only: labelled patch bodies (e.g. staged vs unstaged). */
  diffSections?: PatchSectionInput[]
  /** Git review only. Search input always takes priority. */
  onToggleWhitespace?: () => void
  onCompanions?: () => void
}

export function DocumentViewer({
  title,
  body,
  format,
  lang,
  onClose,
  onCopy,
  onInsert,
  viewportRows,
  columns = 80,
  focused,
  diffSections,
  onToggleWhitespace,
  onCompanions,
}: DocumentViewerProps) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const hyperlinks = React.useMemo(() => !screenReader && supportsHyperlinks(), [screenReader])
  const t = useCliTranslations("cliUiDiff")
  const tools = useCliTranslations("cliUiTools")
  const isDiff = format === "diff" && !screenReader
  const [position, setPosition] = React.useState({
    line: 0,
    logical: -1,
    offset: undefined as number | undefined,
    width: 0,
    layout: "unified" as PatchLayout,
  })
  // The hunk the user last jumped to with [/]. Null means "derive the position
  // from the scroll offset" — needed because a short last hunk can never reach
  // the top row, so scroll alone cannot tell it apart from the previous one.
  const [hunkIndex, setHunkIndex] = React.useState<number | null>(null)
  const [layout, setLayout] = React.useState<PatchLayout>("unified")
  const [searchDraft, setSearchDraft] = React.useState<string | null>(null)
  const [search, setSearch] = React.useState({ query: "", index: 0 })

  const width = Math.max(5, Math.floor(columns) - 1)
  const bodyWidth = Math.max(1, width - 4)
  const [revision, refresh] = React.useReducer((n: number) => n + 1, 0)
  React.useEffect(() => {
    if (isDiff)
      return refinePatchLines(diffSections?.map((section) => section.body) ?? [body], refresh)
  }, [isDiff, body, diffSections])
  const syntaxReady = useDiffLanguage(isDiff ? (lang ?? "") : "")
  const prepared = React.useMemo(
    () =>
      isDiff
        ? prepareDocumentLines(body, "diff", lang, title, {
            sections: diffSections,
            layout,
            width: bodyWidth,
            palette: theme,
            translate: t,
          })
        : prepareDocumentLines(body, format === "diff" ? "text" : format, lang, title),
    // Both external caches can improve the same input after the first paint.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      body,
      format,
      lang,
      title,
      isDiff,
      diffSections,
      layout,
      bodyWidth,
      theme,
      t,
      syntaxReady,
      revision,
    ]
  )
  const lines = React.useMemo(
    () =>
      renderPreparedDocumentLines(prepared, {
        width: bodyWidth,
        palette: theme,
        hyperlinks,
      }),
    [prepared, theme, bodyWidth, hyperlinks]
  )
  const hunkRows = React.useMemo(
    () => (prepared.kind === "diff" ? prepared.hunkRows : []),
    [prepared]
  )
  const total = lines.length
  const viewport = Math.max(1, contentRows(viewportRows ?? 24, OVERLAY_CHROME_ROWS))
  // Track a physical offset for scrolling within long wrapped lines and a
  // source row for resize, layout toggles and searching across soft wraps.
  const patchRows = prepared.kind === "diff" ? prepared.logicalRows : undefined
  const reflow = position.width !== bodyWidth || position.layout !== layout
  const anchor = patchRows?.[position.logical]
  const start = clampScroll(
    anchor && position.offset !== undefined
      ? patchLineAtOffset(anchor, position.offset)
      : ((reflow ? anchor?.line : undefined) ?? position.line),
    total,
    viewport
  )
  const scrollTo = React.useCallback(
    (line: number, match?: SearchMatch, hunk: number | null = null) => {
      let logical = match?.logical ?? -1
      if (patchRows && logical < 0) {
        // Split rows follow visual order, which differs from the raw del/add
        // blocks. Find the nearest leading row in either column.
        for (let i = 0; i < patchRows.length; i++) {
          const row = patchRows[i]
          if (row.line <= line && (logical < 0 || row.line > patchRows[logical].line)) logical = i
          if (row.line === line) break
        }
      }
      setHunkIndex(hunk)
      setPosition({ line, logical, offset: match?.offset, width: bodyWidth, layout })
    },
    [bodyWidth, layout, patchRows]
  )
  const move = React.useCallback(
    (delta: number) => scrollTo(clampScroll(start + delta, total, viewport)),
    [scrollTo, start, total, viewport]
  )

  const searchableLines = React.useMemo(
    () => patchRows ?? lines.map((row, line) => ({ text: row.plain, line })),
    [lines, patchRows]
  )
  const findMatches = React.useCallback(
    (query: string) => {
      const needle = query.trim().toLowerCase()
      return needle
        ? searchableLines.flatMap(({ text }, logical) => {
            const offset = text.toLowerCase().indexOf(needle)
            return offset < 0 ? [] : [{ logical, offset }]
          })
        : []
    },
    [searchableLines]
  )
  const matches = React.useMemo(() => findMatches(search.query), [findMatches, search.query])
  const currentMatch = Math.min(search.index, Math.max(0, matches.length - 1))
  const scrollToMatch = (match: SearchMatch) => scrollTo(searchableLines[match.logical].line, match)
  const commitSearch = (query: string) => {
    const first = findMatches(query)[0]
    setSearch({ query: query.trim(), index: 0 })
    setSearchDraft(null)
    if (first !== undefined) scrollToMatch(first)
  }

  const moveMatch = (delta: number) => {
    if (!matches.length) return
    const index = (currentMatch + delta + matches.length) % matches.length
    setSearch({ ...search, index })
    scrollToMatch(matches[index])
  }

  const jumpHunk = (delta: number) => {
    if (!hunkRows.length) return
    const current = hunkIndex ?? hunkRows.reduce((acc, row, i) => (row <= start ? i : acc), -1)
    const target = Math.max(0, Math.min(hunkRows.length - 1, current + delta))
    scrollTo(hunkRows[target], undefined, target)
  }

  useModalInput(
    (input, key) => {
      if (searchDraft !== null) {
        if (key.escape) return setSearchDraft(null)
        if (key.return) return commitSearch(searchDraft)
        handleSingleLineTextKey(input, key, searchDraft, { onChange: setSearchDraft })
        return
      }
      if (input === "t" && !key.ctrl && !key.meta && onCompanions) return onCompanions()
      if (input === "w" && !key.ctrl && !key.meta && onToggleWhitespace) return onToggleWhitespace()
      if (key.escape || key.return || input === "q") return onClose()
      if (
        applyDocumentScrollKey(input, key, { start, total, viewport, move, setScroll: scrollTo })
      ) {
        return
      }
      if (key.ctrl && input === "u") return move(-Math.max(1, Math.floor(viewport / 2)))
      if (key.ctrl && input === "d") return move(Math.max(1, Math.floor(viewport / 2)))
      if (input === "/") return setSearchDraft("")
      if (input === "n") return moveMatch(1)
      if (input === "N") return moveMatch(-1)
      if (isDiff && input === "[") return jumpHunk(-1)
      if (isDiff && input === "]") return jumpHunk(1)
      if (isDiff && input === "s") return setLayout(layout === "unified" ? "split" : "unified")
      if (input === "y" && onCopy) return onCopy(body)
      if (input === "i" && onInsert) return onInsert()
      // Mouse wheel (SGR tracking is on in fullscreen): scroll a few lines per
      // notch; other mouse events are swallowed so they don't fall through.
      const mouse = parseMouseEvent(input)
      if (mouse) {
        if (mouse.kind === "wheel")
          move(mouse.dir === "up" ? -WHEEL_SCROLL_LINES : WHEEL_SCROLL_LINES)
        return
      }
    },
    {
      onPaste: (text) => {
        if (searchDraft !== null)
          pasteSingleLineText(text, searchDraft, { onChange: setSearchDraft })
      },
    }
  )

  const colors = defaultStyleColors(theme, { plain: undefined })

  return (
    <Box
      flexDirection="column"
      width={width}
      height={viewportRows ?? 24}
      overflow="hidden"
      borderStyle={screenReader ? undefined : "round"}
      borderColor={
        focused === undefined ? theme.border : focused ? theme.accent : theme.borderSubtle
      }
      paddingX={1}
    >
      <Text bold color={theme.accent} wrap="truncate-end">
        {title}
      </Text>
      <ScrollableDocumentBody
        lines={lines}
        start={start}
        viewport={viewport}
        height={viewport}
        colors={colors}
        hyperlinks={hyperlinks}
        screenReader={screenReader}
        dimMuted={false}
      />
      <Text color={theme.muted} dimColor wrap="truncate-end">
        {searchDraft !== null
          ? t("searchDraft", { query: searchDraft, cursor: screenReader ? "" : "█" })
          : [
              prepared.kind === "diff" && prepared.splitUnavailable ? t("tooNarrow") : "",
              total <= viewport ? t("allVisible") : positionLabel(start, viewport, total),
              search.query
                ? t("matches", {
                    current: matches.length === 0 ? 0 : currentMatch + 1,
                    total: matches.length,
                  })
                : "",
              isDiff && hunkRows.length > 0
                ? t("hunkPosition", {
                    // The jumped-to hunk wins; otherwise the top-anchored one.
                    current:
                      (hunkIndex ??
                        hunkRows.reduce((acc, row, i) => (row <= start ? i : acc), -1)) + 1 || 1,
                    total: hunkRows.length,
                  })
                : "",
              onCompanions ? tools("toolKey") : "",
              t("viewerNavigation"),
              isDiff ? t("hunkNav") : "",
              isDiff ? t(layout === "unified" ? "splitView" : "unifiedView") : "",
              onCopy ? t("copy") : "",
              onInsert ? t("insert") : "",
              t("close"),
            ]
              .filter(Boolean)
              .join(" · ")}
      </Text>
    </Box>
  )
}
