/**
 * Committed history in order, followed by the current session task list. Uses
 * Ink's `<Static>` so append-only scrollback is written once; the mutable task
 * list stays live and repaints as tool results arrive.
 *
 * `<Static>` prints each item once and never repaints it, so what it receives is
 * an append-only print log, not the cell list: a cell whose content still
 * changes in place stays live below it and prints once it settles, in order
 * (see {@link advancePrintLog}).
 *
 * An optional `header` (the welcome banner) is emitted as the very first static
 * row so it stays pinned to the top of the scrollback for the whole session —
 * Ink prints `<Static>` content above the live frame, in insertion order.
 */
import { isDeepStrictEqual } from "node:util"
import React from "react"
import { Box, Static, measureElement, useStdout, type DOMElement } from "ink"

import { CellView } from "./CellView"
import { FocusedCellFrame } from "./ContextGroupView"
import { useRenderPrefs } from "../render/context"
import type { Cell } from "../state/types"
import type { ResolvedRenderConfig } from "../../config/schema"
import { cellToTerminalBlock } from "../render/cell-terminal-block"
import { readSize } from "../hooks/useTerminalSize"

/** A sentinel id for the optional header row so the `<Static>` key is stable. */
const HEADER_ID = "__banner__"

type Row = { id: string; cell?: Cell }

/** What `<Static>` has printed this replay: its rows, and each cell as printed. */
export interface PrintLog {
  readonly rows: readonly Row[]
  readonly printed: ReadonlyMap<string, Cell>
}

/** A cell whose content is still streaming in place and settles on its own soon:
 * a foreground shell command and an unfinished commentary message. */
function streamsInPlace(cell: Cell): boolean {
  if (cell.kind === "bash") return cell.status === "running" && !cell.background
  return cell.kind === "commentary" && !cell.done
}

/** A cell that may still change but must not hold the transcript back: a
 * background shell command, a tool still waiting for its result. */
function stillRunning(cell: Cell): boolean {
  return (cell.kind === "bash" || cell.kind === "tool") && cell.status === "running"
}

/**
 * Advance the print log over the current cells (A11).
 *
 * Cells print in order. One that still streams in place stays live, and so does
 * everything after it until it settles, so the log never captures a half-written
 * command output or message. A background command or a running tool prints as it
 * stands (it can run for minutes). A printed cell that changes later prints
 * again once settled and different: the scrollback is a record of what
 * happened, so a background command's final output lands where it finished.
 * Removing a cell prints nothing; the log never shrinks.
 */
export function advancePrintLog(
  log: PrintLog,
  cells: readonly Cell[]
): { log: PrintLog; live: Cell[] } {
  let rows = log.rows as Row[]
  let printed = log.printed as Map<string, Cell>
  let grown = false
  const record = (cell: Cell, row?: Row) => {
    if (!grown) {
      rows = [...rows]
      printed = new Map(printed)
      grown = true
    }
    if (row) rows.push(row)
    printed.set(cell.id, cell)
  }
  const live: Cell[] = []
  let held = false
  for (const cell of cells) {
    const prior = printed.get(cell.id)
    if (prior === cell) continue
    if (streamsInPlace(cell)) {
      // A printed command brought back to the foreground streams live again;
      // only an unprinted one holds later cells back.
      live.push(cell)
      if (!prior) held = true
      continue
    }
    if (held) {
      live.push(cell)
      continue
    }
    if (prior) {
      // Its earlier state is already in the scrollback; the rest waits for it
      // to settle and then prints as one new record.
      if (stillRunning(cell)) continue
      // A rebuilt object with the same content (loaded history) is not news.
      record(
        cell,
        isDeepStrictEqual(prior, cell) ? undefined : { id: `${cell.id}#${rows.length}`, cell }
      )
      continue
    }
    record(cell, { id: cell.id, cell })
  }
  return { log: grown ? { rows, printed } : log, live }
}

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
  focusedCellId = null,
  replayMaxRows = 10000,
  columns = 80,
}: {
  cells: Cell[]
  header?: React.ReactNode
  verbose?: boolean
  /** Re-keys `<Static>` so it re-prints every cell at the current width / mode.
   * `<Static>` never re-renders in place, so this remount is the only repaint. */
  epoch?: number
  /** The cell the backtrack cursor points at — highlighted with a left accent bar. */
  focusedCellId?: string | null
  /** Native-scrollback repaint cap. Zero replays the complete transcript. */
  replayMaxRows?: number
  /** Root terminal width used for deterministic resize replay accounting. */
  columns?: number
}) {
  const prefs = useRenderPrefs()
  const { stdout } = useStdout()
  // Ink Static consumes items by index, so it reads an append-only log. A
  // repaint over the replay cap starts the log with the skipped prefix marked
  // as printed: it is already in the terminal's scrollback.
  const historyCells = cells.filter((cell) => cell.kind !== "todo")
  const [initialLog] = React.useState<PrintLog>(() => {
    const skipped =
      epoch && replayMaxRows
        ? historyCells.slice(
            0,
            historyCells.length -
              limitReplayCells(historyCells, replayMaxRows, columns, verbose, prefs).length
          )
        : []
    return {
      rows: header ? [{ id: HEADER_ID }] : [],
      printed: new Map(skipped.map((cell) => [cell.id, cell])),
    }
  })
  const [log, setLog] = React.useState(initialLog)
  const { log: nextLog, live } = advancePrintLog(log, historyCells)
  if (nextLog !== log) setLog(nextLog)
  const taskCells = cells.filter((cell) => cell.kind === "todo")
  const taskRef = React.useRef<DOMElement | null>(null)
  const summaryRef = React.useRef<DOMElement | null>(null)
  const expandedRef = React.useRef<DOMElement | null>(null)
  const [taskRows, setTaskRows] = React.useState(0)
  const hasTasks = taskCells.length > 0
  React.useLayoutEffect(() => {
    if (!hasTasks) return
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
  }, [hasTasks, stdout])
  const renderCell = (cell: Cell, key = cell.id) => {
    const focused = cell.id === focusedCellId
    return (
      <Box key={key} marginBottom={1}>
        <FocusedCellFrame focused={focused}>
          <CellView cell={applyVerbose(cell, verbose)} columns={columns} />
        </FocusedCellFrame>
      </Box>
    )
  }

  // Session task lists change in place after every tool result. Ink's Static
  // never repaints a printed row, so keep this one current list in the live
  // region below append-only history (as the GUI does).
  return (
    <>
      <Static items={nextLog.rows as Row[]}>
        {(row: Row) =>
          row.cell ? (
            renderCell(row.cell, row.id)
          ) : (
            <Box key={row.id} marginBottom={1}>
              {header}
            </Box>
          )
        }
      </Static>
      {live.map((cell) => renderCell(cell))}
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
