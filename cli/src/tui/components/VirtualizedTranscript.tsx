import React from "react"
import { Box, Text, type DOMElement } from "ink"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { openBrowser } from "../../mcp/open-browser"
import { absoluteTopLeft } from "../input/element-position"
import { parseMouseEvent } from "../input/mouse"
import { TUI_INPUT_PRIORITY, useTuiInput } from "../input/input-router"

import type { Cell } from "../state/types"
import { anchorAtRow, buildVirtualBlockIndex, virtualWindow } from "../state/virtual-block-index"
import type { VirtualBlockMetric } from "../state/virtual-block-index"
import {
  cellToTerminalBlock,
  cellRenderRevision,
  TerminalBlockCache,
} from "../render/cell-terminal-block"
import { buildTerminalBlock, terminalStringWidth } from "../render/terminal-block"
import type { TerminalBlock } from "../render/terminal-block"
import { groupContextRuns, contextGroupLines } from "../format/context-group"
import { needsBlankAfter } from "../render/transcript-spacing"
import {
  useGraphicsOverlay,
  useGraphicsProtocol,
  type ScreenImagePlacement,
} from "../render/graphics-sink"
import { supportsHyperlinks } from "../markdown/hyperlink"
import { defaultStyleColors, TerminalSpans } from "./TerminalSpans"
import { FocusedCellFrame } from "./ContextGroupView"
import { useTheme } from "../theme/context"
import { useRenderPrefs, useScreenReader } from "../render/context"
import { useCliLocale } from "../i18n"
import { DEFAULT_ROWS } from "../hooks/useTerminalSize"
import type { SearchHit } from "../format/scrollback-search"
import { recordBlockCacheStats } from "../runtime/render-diagnostics"

/** Most recently mounted transcript's cache, kept solely for diagnostics reporting
 * while each SessionPane owns its own isolated {@link TerminalBlockCache} (P21). */
let latestBlockCache = new TerminalBlockCache()

/** Columns the focused cell gives up to its accent bar (the bar and a space). */
const FOCUS_GUTTER = 2

/** A row's leading gutter: indentation and the quote / code bars a renderer
 * repeats on every wrapped row. */
const ROW_GUTTER = /^[\s│┃|>]+/

/**
 * The physical row inside `block` where the `hit.occurrence`-th occurrence of
 * `query` starts. Blocks are already laid out as terminal rows, so this is a
 * scan of their text, not a measurement. Rows wrap by character, so a match
 * may continue on the next row behind that row's gutter ("MATC" / "│ H"): the
 * rows are searched as one string with each later row's gutter dropped. Null
 * when the block holds fewer occurrences.
 */
export function blockMatchRow(block: TerminalBlock, hit: SearchHit, query: string): number | null {
  const needle = query.trim().toLowerCase()
  if (!needle) return null
  const locate = (joinWithSpace: boolean): number | null => {
    let text = ""
    const rowAt: number[] = []
    block.lines.forEach((line, row) => {
      const part = (row === 0 ? line.plain : line.plain.replace(ROW_GUTTER, "")).toLowerCase()
      if (joinWithSpace && row > 0 && text.length > 0 && part.length > 0) {
        text += " "
        rowAt.push(row)
      }
      text += part
      for (let i = 0; i < part.length; i++) rowAt.push(row)
    })
    let skip = hit.occurrence ?? 0
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
      if (skip === 0) return rowAt[at]
      skip--
    }
    return null
  }
  return locate(false) ?? locate(true)
}

const BlockView = React.memo(function BlockView({
  block,
  start,
  end,
}: {
  block: TerminalBlock
  start: number
  end: number
}) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const hyperlinks = React.useMemo(() => !screenReader && supportsHyperlinks(), [screenReader])
  const colors = defaultStyleColors(theme)
  return (
    <Box data-testid="terminal-block" flexDirection="column" flexShrink={0}>
      {block.lines.slice(start, end).map((line, index) => (
        // A row carries one span per styled run, so a tool header can tint its
        // status glyph, its label and its result chip independently. An empty
        // row still prints a space, or Yoga collapses it and the block's
        // measured height stops matching `rowCount`.
        <Text key={start + index}>
          {line.plain.length === 0 ? (
            " "
          ) : (
            <TerminalSpans
              spans={line.spans}
              colors={colors}
              hyperlinks={hyperlinks}
              screenReader={screenReader}
            />
          )}
        </Text>
      ))}
    </Box>
  )
})

export function VirtualizedTranscript({
  cells,
  width,
  top,
  viewportRows,
  verbose,
  onMetrics,
  addressable = false,
  focusedCellId = null,
  revealCellId = null,
  match = null,
  onMatchRow,
  clickActive = true,
  popupOpenRef,
}: {
  cells: Cell[]
  width: number
  top: number
  viewportRows: number
  verbose: boolean
  onMetrics?: (metrics: readonly VirtualBlockMetric[]) => void
  /** Find, backtrack or click-to-expand is on: every cell gets its own block
   * (no folded context bursts), so a block id is always a cell id. */
  addressable?: boolean
  /** The find / backtrack cursor's cell, drawn behind an accent bar. */
  focusedCellId?: string | null
  /** The cell holding the current find match, drawn expanded so the hit is on
   * screen; its stored collapse state is untouched. */
  revealCellId?: string | null
  /** The current find match, located inside its block for the scroll jump. */
  match?: { hit: SearchHit; query: string } | null
  /** Receives the match's row inside its cell (see {@link blockMatchRow}). */
  onMatchRow?: (hit: SearchHit, row: number) => void
  /** Gate click-to-open attachment handling when a modal overlay sits on top (P21). */
  clickActive?: boolean
  /** Live ref telling whether a composer popup (/ or @) is currently open (P21). */
  popupOpenRef?: React.RefObject<boolean>
}) {
  const theme = useTheme()
  const prefs = useRenderPrefs()
  const screenReader = useScreenReader()
  const graphics = useGraphicsProtocol(screenReader)
  const locale = useCliLocale()
  const containerRef = React.useRef<DOMElement | null>(null)
  const blockCache = React.useMemo(() => new TerminalBlockCache(), [])
  // Never paint a transcript line into the terminal's final column. A line
  // whose last grapheme lands there arms the terminal's deferred auto-wrap;
  // Ink then positions the following row and the terminal consumes/overwrites
  // its first grapheme. Reserving one cell keeps Yoga's rows and the terminal's
  // cursor model aligned (especially visible on paragraph-leading capitals).
  const safeWidth = Math.max(1, Math.floor(width) - 1)
  const blocks = React.useMemo(
    // Fold settled context bursts into the same bounded action/target preview
    // as the live region. The resulting block owns its actual rendered height.
    () => {
      const themeKey = JSON.stringify(theme)
      const prefsKey = JSON.stringify(prefs)
      const runs = groupContextRuns(cells, verbose || addressable)
      // `leadCell` is what the spacing rule sees for a run.
      const leadCell = (run: (typeof runs)[number]) =>
        run.kind === "group" ? run.tools[0] : run.cell
      const rendered = runs.map((run, index) => {
        const blank = needsBlankAfter(leadCell(run), runs[index + 1] && leadCell(runs[index + 1]))
        if (run.kind === "group") {
          const lines = contextGroupLines(run.tools, safeWidth)
          return blockCache.get(
            {
              id: `context:${run.tools[0].id}`,
              width: safeWidth,
              theme: themeKey,
              preferences: `compact:${blank}`,
              // Inputs can be enriched under the same call ids. Key only the
              // bounded displayed content, without serializing result bodies.
              revision: JSON.stringify(lines),
            },
            () =>
              buildTerminalBlock({
                id: `context:${run.tools[0].id}`,
                spans: lines.map((line, index) => ({
                  text: `${line}${index < lines.length - 1 || blank ? "\n" : ""}`,
                  style: index === 0 ? "success" : "plain",
                })),
                width: safeWidth,
              })
          )
        }
        const cellWidth =
          run.cell.id === focusedCellId ? Math.max(1, safeWidth - FOCUS_GUTTER) : safeWidth
        const cellVerbose = verbose || run.cell.id === revealCellId
        const linksEnabled = !screenReader && supportsHyperlinks()
        return blockCache.get(
          {
            id: run.cell.id,
            width: cellWidth,
            theme: themeKey,
            preferences: `${locale}:${cellVerbose ? "verbose" : "compact"}:${blank}:${graphics}:${linksEnabled}:${prefsKey}`,
            revision: cellRenderRevision(run.cell),
          },
          () =>
            cellToTerminalBlock(run.cell, {
              width: cellWidth,
              verbose: cellVerbose,
              prefs,
              palette: theme,
              locale,
              graphics,
              hyperlinks: linksEnabled,
              trailingBlank: blank,
            })
        )
      })
      blockCache.retain(rendered.map((block) => block.id))
      return rendered
    },
    [
      blockCache,
      cells,
      safeWidth,
      theme,
      verbose,
      prefs,
      locale,
      graphics,
      screenReader,
      addressable,
      focusedCellId,
      revealCellId,
    ]
  )
  const index = React.useMemo(
    () => buildVirtualBlockIndex(blocks.map((block) => ({ id: block.id, rows: block.rowCount }))),
    [blocks]
  )
  React.useEffect(() => {
    onMetrics?.(index.blocks)
  }, [index, onMetrics])
  const matchHit = match?.hit
  const matchQuery = match?.query
  const matchRow = React.useMemo(() => {
    if (!matchHit || !matchQuery) return null
    const position = index.positions.get(matchHit.cellId)
    return position === undefined ? null : blockMatchRow(blocks[position], matchHit, matchQuery)
  }, [blocks, index, matchHit, matchQuery])
  React.useEffect(() => {
    if (matchHit && matchRow !== null) onMatchRow?.(matchHit, matchRow)
  }, [matchHit, matchRow, onMatchRow])
  const effectiveViewport = viewportRows > 0 ? viewportRows : DEFAULT_ROWS
  const window = virtualWindow(index, top, effectiveViewport, 2)
  // Clip inside very large blocks too. Padding keeps Yoga's total height
  // and mouse coordinates identical to those of the full transcript.
  const firstRow = Math.max(0, Math.min(top, index.totalRows - effectiveViewport))
  const from = Math.max(0, firstRow - 2 * effectiveViewport)
  const to = Math.min(index.totalRows, firstRow + 3 * effectiveViewport)
  useGraphicsOverlay({
    protocol: graphics,
    isActive: () => clickActive && !popupOpenRef?.current && !screenReader,
    resolvePlacements: () => {
      if (graphics === "none") return []
      const position = absoluteTopLeft(containerRef.current)
      if (!position) return []
      const visibleTop = firstRow
      const visibleBottom = firstRow + effectiveViewport
      const placements: ScreenImagePlacement[] = []
      for (let idx = window.start; idx < window.end; idx++) {
        const block = blocks[idx]
        if (!block?.images?.length) continue
        const blockOffset = index.prefixRows[idx] ?? 0
        const focusPad = block.id === focusedCellId ? FOCUS_GUTTER : 0
        for (const img of block.images) {
          const imgTop = blockOffset + img.startRow
          const imgBottom = imgTop + img.rows
          // Only paint images fully inside the visible scroll viewport so
          // placements never overflow over the banner, composer, or footer.
          if (imgTop < visibleTop || imgBottom > visibleBottom) continue
          const screenRow = position.top + imgTop + 1
          const screenCol = position.left + focusPad + img.colOffset + 1
          if (screenRow < 1 || screenCol < 1) continue
          placements.push({
            id: img.id,
            row: screenRow,
            col: screenCol,
            cols: img.cols,
            rows: img.rows,
            data: img.data,
            mediaType: img.mediaType,
            name: img.name,
          })
        }
      }
      return placements
    },
  })
  useTuiInput(
    (chunk) => {
      if (popupOpenRef?.current) return false
      const mouse = parseMouseEvent(chunk)
      if (mouse?.kind !== "click") return false
      const position = absoluteTopLeft(containerRef.current)
      if (!position) return false
      const row = mouse.row - 1 - position.top
      const col = mouse.col - 1 - position.left
      if (row < top || row >= top + effectiveViewport || col < 0 || col >= safeWidth) return false
      if (row >= index.totalRows) return false
      const anchor = anchorAtRow(index, row)
      if (!anchor) return false
      const block = blocks[index.positions.get(anchor.blockId)!]
      const line = block?.lines[anchor.intraRow]
      if (!line) return false
      let left = block.id === focusedCellId ? FOCUS_GUTTER : 0
      for (const span of line.spans) {
        const right = left + terminalStringWidth(span.text)
        if (col >= left && col < right && span.attachmentPath) {
          void openBrowser(pathToFileURL(path.resolve(span.attachmentPath)).href)
          return true
        }
        left = right
      }
      return false
    },
    { priority: TUI_INPUT_PRIORITY.global + 1, isActive: clickActive }
  )
  React.useEffect(() => {
    latestBlockCache = blockCache
    const visible = virtualWindow(index, top, effectiveViewport, 0)
    recordBlockCacheStats(blockCache.stats(), visible.end - visible.start, index.blocks.length)
  }, [blockCache, index, top, effectiveViewport])

  return (
    <Box ref={containerRef} flexDirection="column" flexShrink={0}>
      {from > 0 ? <Box height={from} flexShrink={0} /> : null}
      {blocks.slice(window.start, window.end).map((block, i) => {
        const offset = index.prefixRows[window.start + i]
        return (
          <FocusedCellFrame
            key={block.id}
            focused={block.id === focusedCellId}
            testId="focused-block"
            flexShrink={0}
          >
            <BlockView
              block={block}
              start={Math.max(0, from - offset)}
              end={Math.min(block.rowCount, to - offset)}
            />
          </FocusedCellFrame>
        )
      })}
      {to < index.totalRows ? <Box height={index.totalRows - to} flexShrink={0} /> : null}
    </Box>
  )
}

export function terminalBlockCacheStats() {
  return latestBlockCache.stats()
}
