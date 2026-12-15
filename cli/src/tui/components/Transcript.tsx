/**
 * Committed history in order, followed by the current session task list. Uses
 * Ink's `<Static>` so append-only scrollback is written once; the mutable task
 * list stays live and repaints as tool results arrive.
 *
 * An optional `header` (the welcome banner) is emitted as the very first static
 * row so it stays pinned to the top of the scrollback for the whole session —
 * Ink prints `<Static>` content above the live frame, in insertion order.
 */
import React from "react"
import {
  Box,
  Static,
  Transform,
  measureElement,
  renderToString,
  useStdout,
  type DOMElement,
} from "ink"

import { CellView } from "./CellView"
import { ContextGroupView, FocusedCellFrame } from "./ContextGroupView"
import { useRenderPrefs } from "../render/context"
import { groupContextRuns } from "../format/context-group"
import type { Cell } from "../state/types"
import type { ResolvedRenderConfig } from "../../config/schema"
import { cellToTerminalBlock } from "../render/cell-terminal-block"
import { readSize } from "../hooks/useTerminalSize"
import type { SearchHit } from "../format/scrollback-search"
import { stripAnsi } from "../selection/ansi-columns"

/** Inline Markdown spans share their enclosing Ink text node's wrap. */
function textContent(node: DOMElement): string {
  return node.childNodes
    .map((child) => (child.nodeName === "#text" ? child.nodeValue : textContent(child)))
    .join("")
}

/**
 * Visit the focused cell only. Yoga already placed every heading, code frame,
 * paragraph and gutter. Only a hit inside a multi-row Text needs wrapping:
 * let Ink split that one run at its real width, before viewport clipping.
 */
export function renderedMatchRow(root: DOMElement, hit: SearchHit, query: string): number | null {
  const needle = query.trim().toLowerCase()
  if (!needle || !root.yogaNode) return null
  let skip = hit.occurrence ?? 0
  function visit(node: DOMElement, top: number): number | null {
    if (node.nodeName === "ink-text" && node.yogaNode) {
      const text = stripAnsi(textContent(node))
      const lower = text.toLowerCase()
      let index = lower.indexOf(needle)
      while (index !== -1 && skip > 0) {
        skip--
        index = lower.indexOf(needle, index + needle.length)
      }
      if (index === -1) return null
      const { height, width } = measureElement(node)
      if (height <= 1 || width <= 0) return top

      // Transform sees the exact physical rows including trailing spaces.
      // Explicit newlines separate rows but occupy no character on them.
      let remaining = lower.slice(0, index).replace(/\n/g, "").normalize().length
      let row = 0
      renderToString(
        <Transform
          transform={(line, rowIndex) => {
            if (remaining >= 0) {
              remaining -= line.toLowerCase().length
              if (remaining < 0) row = rowIndex
            }
            return ""
          }}
        >
          {text}
        </Transform>,
        { columns: width }
      )
      return top + row
    }
    for (const child of node.childNodes) {
      if (child.nodeName === "#text" || !child.yogaNode) continue
      const row = visit(child, top + child.yogaNode.getComputedTop())
      if (row !== null) return row
    }
    return null
  }
  return visit(root, 0)
}

/** Reports its measured row-height for the find cursor's row map. Wraps a cell
 * only while find is active (measurement is gated), so the static-history path
 * pays nothing. */
function MeasuredCell({
  id,
  onHeight,
  children,
}: {
  id: string
  onHeight: (id: string, height: number) => void
  children: React.ReactNode
}) {
  const ref = React.useRef<DOMElement | null>(null)
  React.useEffect(() => {
    if (ref.current) onHeight(id, measureElement(ref.current).height)
  })
  return (
    <Box ref={ref} flexDirection="column">
      {children}
    </Box>
  )
}

/** A sentinel id for the optional header row so the `<Static>` key is stable. */
const HEADER_ID = "__banner__"

type Row = { id: string; cell?: Cell }

/** Keep the newest complete cells whose rendered height fits the replay budget.
 * The first over-budget cell is retained so a single tall result is not lost. */
export function limitReplayCells(
  cells: Cell[],
  maxRows: number,
  width: number,
  verbose: boolean,
  prefs?: ResolvedRenderConfig
): Cell[] {
  if (maxRows === 0) return cells
  let rows = 0
  let start = cells.length
  while (start > 0) {
    // Measured with the SAME preferences the cards render under, or a capped
    // result would be budgeted at its full height and the replay would come up
    // short of the rows it actually paints.
    const next =
      cellToTerminalBlock(cells[start - 1], {
        width,
        verbose,
        ...(prefs ? { prefs } : {}),
      }).rowCount + 1
    if (rows > 0 && rows + next > maxRows) break
    rows += next
    start -= 1
  }
  return cells.slice(start)
}

/** In verbose mode, tool/thinking cells render expanded regardless of their own
 * collapsed flag — the user opted into detailed output globally. */
function applyVerbose(cell: Cell, verbose: boolean): Cell {
  if (!verbose) return cell
  if (cell.kind === "tool" || cell.kind === "thinking") return { ...cell, collapsed: false }
  return cell
}

function TranscriptImpl({
  cells,
  header,
  verbose = false,
  epoch = 0,
  mode = "static",
  measuring = false,
  focusedCellId = null,
  revealCellId = null,
  onCellHeight,
  focusedRef,
  replayMaxRows = 10000,
  columns = 80,
}: {
  cells: Cell[]
  header?: React.ReactNode
  verbose?: boolean
  /** Re-keys `<Static>` so it re-prints every cell at the current width / mode.
   * `<Static>` never re-renders in place, so this remount is the only repaint. */
  epoch?: number
  /**
   * `"static"` (default) writes cells once into the terminal's native scrollback
   * via Ink's `<Static>`. `"live"` renders them in a plain column instead — for
   * the fullscreen layout, where the whole transcript lives inside an
   * app-managed scroll viewport (no scrollback) and the banner is a fixed header
   * rendered separately, so no header row is emitted here.
   */
  mode?: "static" | "live"
  /** Find active: render every cell individually (no context folding) and
   * report each cell's measured height so the cursor can jump to it. */
  measuring?: boolean
  /** The cell the find cursor points at — highlighted with a left accent bar. */
  focusedCellId?: string | null
  /** The cell holding the current find match. It renders expanded so the hit
   * is on screen even inside collapsed tool output; its own collapse state is
   * untouched, so stepping away or closing find folds it again. */
  revealCellId?: string | null
  /** Stable handle for lookup inside the focused cell without re-rendering history per key. */
  focusedRef?: React.RefObject<DOMElement | null>
  /** Receives `(cellId, height)` for every cell while {@link measuring}. */
  onCellHeight?: (id: string, height: number) => void
  /** Native-scrollback repaint cap. Zero replays the complete transcript. */
  replayMaxRows?: number
  /** Root terminal width used for deterministic resize replay accounting. */
  columns?: number
}) {
  const prefs = useRenderPrefs()
  const { stdout } = useStdout()
  // Ink Static consumes items by index. Freeze the skipped prefix for this
  // replay so a later append always grows its item list.
  const [replayStart] = React.useState(() => {
    if (mode === "live" || !epoch || !replayMaxRows) return 0
    const history = cells.filter((cell) => cell.kind !== "todo")
    return history.length - limitReplayCells(history, replayMaxRows, columns, verbose, prefs).length
  })
  const taskCells = cells.filter((cell) => cell.kind === "todo")
  const taskRef = React.useRef<DOMElement | null>(null)
  const summaryRef = React.useRef<DOMElement | null>(null)
  const expandedRef = React.useRef<DOMElement | null>(null)
  const [taskRows, setTaskRows] = React.useState(0)
  const hasTasks = taskCells.length > 0
  React.useLayoutEffect(() => {
    if (mode === "live" || !hasTasks) return
    const node = taskRef.current
    if (!node?.yogaNode) {
      // DOM-only tests have no Yoga tree. Production always measures below.
      setTaskRows(Math.max(3, Math.floor(readSize(stdout).rows / 3)))
      return
    }
    let root = node
    while (root.parentNode) root = root.parentNode
    const hidden = node.yogaNode.getDisplay()
    const visible = root.yogaNode!.getDisplay()
    const fit = () => {
      if (taskRef.current !== node) return
      // Static is absolute and does not contribute to this measured height.
      // Every other live sibling does: Input/palettes, status, overlays,
      // workflow, and the actual wrapped inflight/pending output at this width.
      const occupied = Math.ceil(measureElement(root).height - measureElement(node).height)
      const terminalRows = readSize(stdout).rows
      const remaining = Math.max(
        0,
        Math.min(Math.max(3, Math.floor(terminalRows / 3)), terminalRows - occupied - 1)
      )
      const nextRows = remaining <= 2 ? Math.min(1, remaining) : remaining
      let changed = false
      for (const [target, show] of [
        [node, nextRows > 0],
        [summaryRef.current, nextRows === 1],
        [expandedRef.current, nextRows > 1],
      ] as const) {
        const display = show ? "flex" : "none"
        if (!target?.yogaNode || target.style.display === display) continue
        target.style = { ...target.style, display }
        target.yogaNode.setDisplay(show ? visible : hidden)
        changed = true
      }
      if (node.style.maxHeight !== nextRows) {
        node.style = { ...node.style, maxHeight: nextRows }
        node.yogaNode!.setMaxHeight(nextRows)
        changed = true
      }
      if (changed) root.onComputeLayout?.()
      setTaskRows(nextRows)
    }
    // Ink emits these notifications AFTER Yoga layout but BEFORE writing the
    // frame, also on resize and child-only Input updates. An effect/state-only
    // measurement would allow one overflowing frame to clear/replay Static.
    root.internal_layoutListeners ??= new Set()
    root.internal_layoutListeners.add(fit)
    fit()
    return () => {
      root.internal_layoutListeners?.delete(fit)
      if (node.parentNode) {
        node.style = { ...node.style, display: "none" }
        node.yogaNode?.setDisplay(hidden)
      }
    }
  }, [hasTasks, mode, stdout])
  const renderCell = (cell: Cell) => {
    const focused = cell.id === focusedCellId
    const body = (
      <CellView cell={applyVerbose(cell, verbose || cell.id === revealCellId)} columns={columns} />
    )
    const inner = (
      <FocusedCellFrame focused={focused} boxRef={focusedRef}>
        {body}
      </FocusedCellFrame>
    )
    return (
      <Box key={cell.id} marginBottom={1}>
        {onCellHeight && measuring ? (
          <MeasuredCell id={cell.id} onHeight={onCellHeight}>
            {inner}
          </MeasuredCell>
        ) : (
          inner
        )}
      </Box>
    )
  }

  if (mode === "live") {
    // The fullscreen viewport re-renders in place (unlike `<Static>` below), so
    // it can fold completed context-tool bursts into one summary row — EXCEPT
    // while find is active, when every cell must stay individually addressable.
    const runs = groupContextRuns(cells, verbose || measuring)
    return (
      <Box flexDirection="column">
        {runs.map((run) =>
          run.kind === "group" ? (
            <Box key={run.tools[0].id} marginBottom={1}>
              <ContextGroupView tools={run.tools} columns={columns} />
            </Box>
          ) : (
            renderCell(run.cell)
          )
        )}
      </Box>
    )
  }

  // Session task lists change in place after every tool result. Ink's Static
  // never repaints a printed row, so keep this one current list in the live
  // region below append-only history (as the GUI does).
  const historyCells = cells.filter((cell) => cell.kind !== "todo")
  const replayCells = historyCells.slice(replayStart)
  const rows: Row[] = header
    ? [{ id: HEADER_ID }, ...replayCells.map((cell) => ({ id: cell.id, cell }))]
    : replayCells.map((cell) => ({ id: cell.id, cell }))
  return (
    <>
      <Static items={rows}>
        {(row: Row) =>
          row.cell ? (
            renderCell(row.cell)
          ) : (
            <Box key={row.id} marginBottom={1}>
              {header}
            </Box>
          )
        }
      </Static>
      {taskCells.length > 0 && (
        <Box
          ref={taskRef}
          flexDirection="column"
          display="none"
          maxHeight={taskRows}
          flexShrink={0}
          overflow="hidden"
        >
          <Box ref={summaryRef} flexDirection="column" display="none">
            {taskCells.map((cell) => (
              <CellView key={cell.id} cell={cell} columns={columns} todoMaxRows={1} />
            ))}
          </Box>
          <Box ref={expandedRef} flexDirection="column">
            {taskCells.map((cell) => (
              <CellView
                key={cell.id}
                cell={cell}
                columns={columns}
                todoMaxRows={Math.floor(taskRows / taskCells.length)}
              />
            ))}
          </Box>
        </Box>
      )}
    </>
  )
}

export const Transcript = React.memo(function Transcript(
  props: React.ComponentProps<typeof TranscriptImpl>
) {
  return <TranscriptImpl key={props.epoch ?? 0} {...props} />
})
