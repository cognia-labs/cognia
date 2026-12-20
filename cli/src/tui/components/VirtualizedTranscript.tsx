import React from "react"
import { Box, Text, type DOMElement } from "ink"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { openBrowser } from "../../mcp/open-browser"
import { absoluteTopLeft } from "../input/element-position"
import { parseMouseEvent } from "../input/mouse"
import { TUI_INPUT_PRIORITY, useTuiInput } from "../input/input-router"

import { diffFilePath } from "../markdown/diff"
import { diffLanguage, useDiffLanguage } from "../markdown/shiki-terminal"
import { isDiffTool } from "../format/tools"
import type { Cell } from "../state/types"
import {
  anchorAtRow,
  buildVirtualBlockIndex,
  settleVirtualWindow,
  virtualWindow,
  type LazyBlockMetric,
  type LiveReplyMetric,
  type VirtualBlockMetric,
} from "../state/virtual-block-index"
import {
  cellToTerminalBlock,
  cellRenderRevision,
  StreamingReplyBlock,
  TerminalBlockCache,
  type TerminalBlockCacheKey,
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

/** Viewports of rows mounted above and below the visible one. */
const OVERSCAN_VIEWPORTS = 2

/**
 * Columns a transcript row may fill at a terminal width. Never paint a line
 * into the terminal's final column: a line whose last grapheme lands there
 * arms the terminal's deferred auto-wrap; Ink then positions the following row
 * and the terminal consumes/overwrites its first grapheme. Reserving one cell
 * keeps Yoga's rows and the terminal's cursor model aligned (especially visible
 * on paragraph-leading capitals).
 */
export function transcriptRowWidth(columns: number): number {
  return Math.max(1, Math.floor(columns) - 1)
}

/** Quiet time after the last layout change before off-screen blocks are laid
 * out, so a resize drag pays only for each intermediate width's window. */
const BACKGROUND_IDLE_MS = 48
/** Longest stretch of background layout between two input/render turns. */
const BACKGROUND_SLICE_MS = 6
/** At most this many new or changed cells are laid out before the frame; a
 * bigger change (a session load) is laid out window-first like a resize. */
const CONTENT_CHANGE_LAYOUT_LIMIT = 32

/** One transcript block: its cache key and how to build it at that key. */
interface LayoutEntry {
  key: TerminalBlockCacheKey
  /** Lay the block out; `previous` is the block last laid out for its id. */
  build: (previous?: TerminalBlock) => TerminalBlock
}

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
 *
 * A tool card that shows only a window of its text marks the row where the
 * hit's source line starts (`revealRow`): earlier occurrences may be outside
 * the window, so the scan starts there. A hit is the first occurrence on its
 * line, so it is the first one from that row on (A14).
 */
export function blockMatchRow(block: TerminalBlock, hit: SearchHit, query: string): number | null {
  const needle = query.trim().toLowerCase()
  if (!needle) return null
  const from = block.revealRow ?? 0
  const occurrence = block.revealRow === undefined ? (hit.occurrence ?? 0) : 0
  const locate = (joinWithSpace: boolean): number | null => {
    let text = ""
    const rowAt: number[] = []
    for (let row = from; row < block.lines.length; row++) {
      const plain = block.lines[row].plain
      const part = (row === from ? plain : plain.replace(ROW_GUTTER, "")).toLowerCase()
      if (joinWithSpace && row > from && text.length > 0 && part.length > 0) {
        text += " "
        rowAt.push(row)
      }
      text += part
      for (let i = 0; i < part.length; i++) rowAt.push(row)
    }
    let skip = occurrence
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
      if (skip === 0) return rowAt[at]
      skip--
    }
    return null
  }
  return locate(false) ?? locate(true) ?? block.revealRow ?? null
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
  live,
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
  /**
   * The live turn, drawn right below the committed rows. It receives the
   * content row it starts on — exact, because every committed row above it is
   * accounted for — so a {@link LiveReply} in it can mount only its rows near
   * the viewport, in the same coordinates as the history.
   */
  live?: (startRow: number) => React.ReactNode
}) {
  const theme = useTheme()
  const prefs = useRenderPrefs()
  const screenReader = useScreenReader()
  const graphics = useGraphicsProtocol(screenReader)
  const locale = useCliLocale()
  const containerRef = React.useRef<DOMElement | null>(null)
  const blockCache = React.useMemo(() => new TerminalBlockCache(), [])
  const loadedGrammars = useDiffLanguage()
  const safeWidth = transcriptRowWidth(width)
  // One string per theme / preference set, reused by every cache key, so an
  // unchanged key compares by reference.
  const themeKey = React.useMemo(() => JSON.stringify(theme), [theme])
  const prefsKey = React.useMemo(() => JSON.stringify(prefs), [prefs])
  const matchHit = match?.hit
  const matchQuery = match?.query
  // What each block is and how to lay it out — not the layout itself. Building
  // a block wraps its whole text at this width, so a width change used to
  // rebuild every block in the history before painting one row. Blocks are now
  // laid out when the window needs them (below) or in the background.
  const entries = React.useMemo((): LayoutEntry[] => {
    // Fold settled context bursts into the same bounded action/target preview
    // as the live region. The resulting block owns its actual rendered height.
    const runs = groupContextRuns(cells, verbose || addressable)
    // `leadCell` is what the spacing rule sees for a run.
    const leadCell = (run: (typeof runs)[number]) =>
      run.kind === "group" ? run.tools[0] : run.cell
    const linksEnabled = !screenReader && supportsHyperlinks()
    const context = `${themeKey}\u0000${prefsKey}`
    return runs.map((run, index): LayoutEntry => {
      const blank = needsBlankAfter(leadCell(run), runs[index + 1] && leadCell(runs[index + 1]))
      if (run.kind === "group") {
        const id = `context:${run.tools[0].id}`
        const lines = contextGroupLines(run.tools, safeWidth)
        return {
          key: {
            id,
            width: safeWidth,
            theme: context,
            preferences: `compact:${blank}`,
            // Inputs can be enriched under the same call ids. Key only the
            // bounded displayed content, without serializing result bodies.
            revision: JSON.stringify(lines),
          },
          build: () =>
            buildTerminalBlock({
              id,
              spans: lines.map((line, index) => ({
                text: `${line}${index < lines.length - 1 || blank ? "\n" : ""}`,
                style: index === 0 ? "success" : "plain",
              })),
              width: safeWidth,
            }),
        }
      }
      const cell = run.cell
      const cellWidth =
        cell.id === focusedCellId ? Math.max(1, safeWidth - FOCUS_GUTTER) : safeWidth
      const cellVerbose = verbose || cell.id === revealCellId
      const grammar =
        loadedGrammars.size && cell.kind === "tool" && isDiffTool(cell.toolName)
          ? diffLanguage(diffFilePath(cell.input) ?? "")
          : undefined
      // The cell holding the current find match keeps that match on screen.
      const reveal =
        matchHit && matchQuery && matchHit.cellId === cell.id
          ? { line: matchHit.lineIndex, query: matchQuery }
          : undefined
      return {
        key: {
          id: cell.id,
          width: cellWidth,
          theme: grammar && loadedGrammars.has(grammar) ? context + ":" + grammar : context,
          preferences: `${locale}:${cellVerbose ? "verbose" : "compact"}:${blank}:${graphics}:${linksEnabled}${reveal ? `:reveal:${reveal.line}:${reveal.query}` : ""}`,
          revision: cellRenderRevision(cell),
        },
        build: (previous) =>
          cellToTerminalBlock(cell, {
            ...(previous ? { previous } : {}),
            width: cellWidth,
            verbose: cellVerbose,
            prefs,
            palette: theme,
            locale,
            graphics,
            hyperlinks: linksEnabled,
            trailingBlank: blank,
            ...(reveal ? { reveal } : {}),
          }),
      }
    })
  }, [
    cells,
    safeWidth,
    theme,
    themeKey,
    loadedGrammars,
    verbose,
    prefs,
    prefsKey,
    locale,
    graphics,
    screenReader,
    addressable,
    focusedCellId,
    revealCellId,
    matchHit,
    matchQuery,
  ])
  React.useEffect(() => {
    blockCache.retain(entries.map((entry) => entry.key.id))
  }, [blockCache, entries])
  const effectiveViewport = viewportRows > 0 ? viewportRows : DEFAULT_ROWS
  // Background layout finished for this set of entries: re-read the cache.
  const [settled, markSettled] = React.useReducer((n: number) => n + 1, 0)
  const settledEntriesRef = React.useRef<typeof entries | null>(null)
  // Fast path decoupled from `top`: once every entry is already exact in
  // `blockCache` (steady-state scrolling after idle layout finishes), keep the
  // built index & block table stable across scroll ticks instead of re-peeking
  // every cell and rebuilding the virtual index on each row change.
  const exactLayout = React.useMemo(() => {
    const blocks: TerminalBlock[] = []
    const metrics: VirtualBlockMetric[] = []
    for (let i = 0; i < entries.length; i++) {
      const block = blockCache.peek(entries[i].key)
      if (!block) return null
      blocks.push(block)
      metrics.push({ id: entries[i].key.id, rows: block.rowCount })
    }
    const index = buildVirtualBlockIndex(metrics)
    const blockAt = (position: number): TerminalBlock | undefined => blocks[position]
    return { blockAt, index, pending: [] as number[] }
    // `settled` re-reads the cache once background layout has filled it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blockCache, entries, settled])
  const layout = React.useMemo(() => {
    if (exactLayout) return exactLayout
    // Exact heights where a block is already laid out for its key; otherwise
    // the height it had under its previous key (another width), or — for a
    // block never laid out — the mean height of those that were.
    const lazy: LazyBlockMetric[] = []
    const blocks: (TerminalBlock | undefined)[] = []
    let knownRows = 0
    let known = 0
    const unknown: number[] = []
    entries.forEach((entry, position) => {
      const block = blockCache.peek(entry.key)
      blocks[position] = block
      const rows = block?.rowCount ?? blockCache.lastRows(entry.key.id)
      if (rows === undefined) unknown.push(position)
      else {
        knownRows += rows
        known++
      }
      lazy.push({ id: entry.key.id, rows: rows ?? 1, exact: block !== undefined })
    })
    const estimateUnknown = () => {
      const estimate = known > 0 ? Math.max(1, Math.round(knownRows / known)) : 1
      for (const position of unknown) if (!lazy[position].exact) lazy[position].rows = estimate
    }
    estimateUnknown()
    const unknownSet = new Set(unknown)
    // Blocks laid out before the frame regardless of the window: the match
    // cell (its row is reported), and cells whose content is new or changed
    // while the rest of the layout stands — a reply streaming in. Their exact
    // heights go out with the content change, so rows counted as new below the
    // reader are real rows, not estimates. A first render, a session switch or
    // a width change touches every block and stays window-first.
    const required: number[] = []
    if (matchHit) {
      const position = entries.findIndex((e) => e.key.id === matchHit.cellId)
      if (position >= 0) required.push(position)
    }
    if (known > 0) {
      const changed: number[] = []
      lazy.forEach((block, position) => {
        if (!block.exact && blockCache.isContentChange(entries[position].key))
          changed.push(position)
      })
      if (changed.length <= CONTENT_CHANGE_LAYOUT_LIMIT) required.push(...changed)
    }
    const layOut = (position: number) => {
      const block = blockCache.get(entries[position].key, entries[position].build)
      blocks[position] = block
      if (unknownSet.has(position)) {
        knownRows += block.rowCount
        known++
      }
      return block.rowCount
    }
    const settle = () =>
      settleVirtualWindow(lazy, layOut, top, effectiveViewport, OVERSCAN_VIEWPORTS, required)
    let index = settle()
    // The first window of a never-laid-out history is also the first sample of
    // its heights: re-estimate the rest from it before handing the model out.
    // (A scroll step re-settles and hands out an equal model; the scroll
    // controller ignores one with the same geometry.)
    if (unknown.length > 0 && known > 0) {
      estimateUnknown()
      index = settle()
    }
    const pending = lazy.flatMap((block, position) => (block.exact ? [] : [position]))
    // Every block the window shows is laid out by now; this only guards a
    // caller reaching past it (the match cell is laid out above as well).
    const blockAt = (position: number): TerminalBlock | undefined => {
      const entry = entries[position]
      if (!entry) return undefined
      blocks[position] ??= blockCache.get(entry.key, entry.build)
      return blocks[position]
    }
    return { blockAt, index, pending }
    // `settled` re-reads the cache once background layout has filled it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exactLayout, blockCache, entries, top, effectiveViewport, matchHit, settled])
  const { blockAt, index } = layout
  // Lay out the rest of the history in short slices once the view has been
  // still for a moment, then publish the exact heights in one update. A
  // resize drag keeps restarting the wait, so intermediate widths cost only
  // their window. When synchronous layout already filled every entry (e.g. a
  // short history or post-stream turn), trigger `markSettled()` once so
  // subsequent scroll ticks hit `exactLayout` without re-peeking every cell.
  React.useEffect(() => {
    if (layout.pending.length === 0) {
      if (!exactLayout && entries.length > 0 && settledEntriesRef.current !== entries) {
        settledEntriesRef.current = entries
        markSettled()
      }
      return
    }
    const { start, end } = virtualWindow(layout.index, top, effectiveViewport, OVERSCAN_VIEWPORTS)
    const centre = (start + end) / 2
    const queue = [...layout.pending].sort((a, b) => Math.abs(b - centre) - Math.abs(a - centre))
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = (fn: () => void, delay: number) => {
      timer = setTimeout(fn, delay)
      timer.unref?.()
    }
    const slice = () => {
      const deadline = performance.now() + BACKGROUND_SLICE_MS
      while (queue.length > 0 && performance.now() < deadline) {
        const position = queue.pop()!
        blockCache.get(entries[position].key, entries[position].build)
      }
      if (queue.length > 0) schedule(slice, 0)
      else markSettled()
    }
    schedule(slice, BACKGROUND_IDLE_MS)
    return () => clearTimeout(timer)
    // Restart only when the entries or the window move; `layout` follows them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout])
  React.useEffect(() => {
    onMetrics?.(index.blocks)
  }, [index, onMetrics])
  const matchRow = React.useMemo(() => {
    if (!matchHit || !matchQuery) return null
    const position = index.positions.get(matchHit.cellId)
    const block = position === undefined ? undefined : blockAt(position)
    return block ? blockMatchRow(block, matchHit, matchQuery) : null
  }, [blockAt, index, matchHit, matchQuery])
  React.useEffect(() => {
    if (matchHit && matchRow !== null) onMatchRow?.(matchHit, matchRow)
  }, [matchHit, matchRow, onMatchRow])
  const window = virtualWindow(index, top, effectiveViewport, OVERSCAN_VIEWPORTS)
  // Clip inside very large blocks too. Padding keeps Yoga's total height
  // and mouse coordinates identical to those of the full transcript.
  const firstRow = Math.max(0, Math.min(top, index.totalRows - effectiveViewport))
  const from = Math.max(0, firstRow - OVERSCAN_VIEWPORTS * effectiveViewport)
  const to = Math.min(index.totalRows, firstRow + (OVERSCAN_VIEWPORTS + 1) * effectiveViewport)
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
        const block = blockAt(idx)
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
      const block = blockAt(index.positions.get(anchor.blockId)!)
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
      {Array.from({ length: window.end - window.start }, (_, i) => {
        const block = blockAt(window.start + i)
        if (!block) return null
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
      {live?.(index.totalRows)}
    </Box>
  )
}

/** The scroll viewport, in content rows. */
export interface ScrollViewportRows {
  /** Rows hidden above the viewport (the scroll offset). */
  top: number
  /** Measured viewport height; 0 before the first measurement. */
  rows: number
}

/**
 * A reply that is still streaming, in the fullscreen viewport.
 *
 * Laid out as the block it commits as ({@link StreamingReplyBlock}), and
 * virtualized like the history: only its rows within the viewport and the
 * overscan around it are mounted; padding keeps its full height, so the
 * scroll geometry, follow-tail and every row below it stay exact. A reply of
 * two thousand lines costs a frame what one of a hundred does.
 */
export function LiveReply({
  id,
  text,
  columns,
  firstRow,
  viewport,
  trailingBlank,
  onMetrics,
}: {
  /** Stable for the stream: the scroll controller tracks the reply by it. */
  id: string
  text: string
  columns: number
  /** Content row of the reply's first row. Only decides which rows mount, so
   * a value one layout behind (the rows above it just changed) still mounts
   * every visible row while it is off by less than the overscan. */
  firstRow: number
  viewport: ScrollViewportRows
  /** Whether more of the turn follows, as for the committed cell. */
  trailingBlank: boolean
  /** Receives the exact height on every change, and null on unmount. */
  onMetrics?: (id: string, metric: LiveReplyMetric | null) => void
}) {
  const theme = useTheme()
  const prefs = useRenderPrefs()
  const screenReader = useScreenReader()
  const hyperlinks = React.useMemo(() => !screenReader && supportsHyperlinks(), [screenReader])
  const [layout] = React.useState(() => new StreamingReplyBlock())
  const width = transcriptRowWidth(columns)
  const highlight = prefs.syntaxHighlightInline
  // The layout seam: one incremental tokenize + wrap of the open tail per frame.
  const block = React.useMemo(
    () => layout.layout(id, text, { width, highlight, palette: theme, hyperlinks, trailingBlank }),
    [layout, id, text, width, highlight, theme, hyperlinks, trailingBlank]
  )
  // The text decides what is new to the reader, not the rows: a reflow keeps it.
  const revision = React.useRef({ text, value: 0 })
  React.useEffect(() => {
    if (revision.current.text !== text) {
      revision.current = { text, value: revision.current.value + 1 }
    }
    onMetrics?.(id, { rows: block.rowCount, contentRevision: revision.current.value })
  }, [id, text, block, onMetrics])
  React.useEffect(() => () => onMetrics?.(id, null), [id, onMetrics])
  const viewportRows = viewport.rows > 0 ? viewport.rows : DEFAULT_ROWS
  const local = viewport.top - firstRow
  const from = Math.min(block.rowCount, Math.max(0, local - OVERSCAN_VIEWPORTS * viewportRows))
  const to = Math.min(
    block.rowCount,
    Math.max(from, local + (OVERSCAN_VIEWPORTS + 1) * viewportRows)
  )
  return (
    <Box flexDirection="column" flexShrink={0}>
      {from > 0 ? <Box height={from} flexShrink={0} /> : null}
      {to > from ? <BlockView block={block} start={from} end={to} /> : null}
      {to < block.rowCount ? <Box height={block.rowCount - to} flexShrink={0} /> : null}
    </Box>
  )
}

export function terminalBlockCacheStats() {
  return latestBlockCache.stats()
}
