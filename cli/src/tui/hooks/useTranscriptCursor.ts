/**
 * React shell over the pure {@link ../navigation/transcript-cursor} state
 * machine. Owns the cursor state, a per-cell height registry, and the derived
 * `targetRow` that the scroll controller jumps to.
 *
 * Per-cell measurement is the one cost find adds, so it is GATED: callers only
 * wrap cells in measuring boxes while {@link TranscriptCursor.measuring} is true
 * (find open, or a cell is focused). Heights live in a ref and bump a version
 * counter only when a value actually changes, so a static history re-measures on
 * resize, not on every keystroke.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"
// `heights` is held in state (not a ref) so it can be read during render to
// derive `targetRow`. Reports are de-duped, so a settled history never churns.

import {
  INITIAL_CURSOR,
  cellAtRow,
  cellTopRow,
  clearFocus,
  closeFind,
  currentMatch,
  focusedCell,
  isFindActive,
  moveCursor,
  nextMatch,
  openFind,
  prevMatch,
  refreshFind,
  setFindQuery,
  type CursorState,
} from "../navigation/transcript-cursor"
import type { SearchHit } from "../format/scrollback-search"
import { anchorAtRow, type VirtualBlockIndex } from "../state/virtual-block-index"
import type { Cell } from "../state/types"

export interface TranscriptCursor {
  state: CursorState
  /** Whether per-cell measurement is needed (find open or a cell focused). */
  measuring: boolean
  /** Total matches and current 0-based index — for the FindBar. */
  matchCount: number
  matchIndex: number
  /** The current find match (cell + line) for in-cell highlight, or null. */
  match: SearchHit | null
  /** Top content-row of the focused cell given measured heights, or null. */
  targetRow: number | null
  /** The focused cell (for per-cell copy / expand), or null. */
  focused: Cell | null
  /** Map a scroll-content row (absolute click row minus the content box's top)
   * to the cell under it, or null when it lands on a gap / unmeasured cell.
   * Only meaningful while measuring (find/focus open, or `alwaysMeasure`). */
  cellIdAtContentRow: (row: number) => string | null
  open: () => void
  close: () => void
  setQuery: (query: string) => void
  next: () => void
  prev: () => void
  move: (dir: "up" | "down") => void
  clear: () => void
  /** Report a measured cell height (called by the measuring transcript wrapper). */
  reportCellHeight: (id: string, height: number) => void
  /** The physical row of the first character of the current match in its cell. */
  reportMatchRow: (hit: SearchHit, row: number) => void
}

export function useTranscriptCursor(
  cells: Cell[],
  /** Keep cells individually addressable even when find is closed and no cell
   * is focused — so a transcript click can be mapped to a cell (`/menu`-style
   * click-to-expand). Disables context folding, so the App only sets it when
   * the click-to-expand pref is on. */
  alwaysMeasure = false,
  backtrackId?: string,
  /** Where each cell's rows start, from the virtualized transcript's block
   * model. When present it replaces per-cell measurement: positions come from
   * the blocks already laid out, so find never mounts the whole history. */
  layout: VirtualBlockIndex | null = null
): TranscriptCursor {
  const [state, setState] = useState<CursorState>(INITIAL_CURSOR)
  // Latest cells, so the action closures (which fire on keypress, after commit)
  // never compute over a stale transcript. Synced in an effect rather than during
  // render, so the ref is only mutated as a committed side effect.
  const cellsRef = useRef(cells)
  useEffect(() => {
    cellsRef.current = cells
  }, [cells])
  // An open query follows the transcript: replies that land, and cells a
  // rewind drops, change its hits without the user retyping it. Adjusted while
  // rendering the new transcript (React's "state from the previous render"
  // pattern), so the counts never lag one commit behind the cells.
  const [findCells, setFindCells] = useState(cells)
  if (findCells !== cells) {
    setFindCells(cells)
    setState((s) => refreshFind(s, cells))
  }

  // Height reports update a single registry in O(1). React batches the
  // revision changes for every child reporting during a layout pass.
  const [registry] = useState(() => {
    const measured = new Map<string, number>()
    return {
      report(id: string, height: number) {
        if (measured.get(id) === height) return false
        measured.set(id, height)
        return true
      },
      clear: () => measured.clear(),
      snapshot: () => new Map(measured),
    }
  })
  const [revision, bump] = useReducer((n: number) => n + 1, 0)
  const { heights } = useMemo(
    () => ({ revision, heights: registry.snapshot() }),
    [registry, revision]
  )
  const reportCellHeight = useCallback(
    (id: string, height: number) => {
      if (registry.report(id, height)) bump()
    },
    [registry]
  )

  const open = useCallback(() => setState(openFind), [])
  const reportMatchRow = useCallback((hit: SearchHit, row: number) => {
    setState((s) => {
      if (!s.find || currentMatch(s) !== hit || s.find.renderedRow === row) return s
      return { ...s, find: { ...s.find, renderedRow: row } }
    })
  }, [])
  const close = useCallback(() => setState(closeFind), [])
  const setQuery = useCallback(
    (query: string) => setState((s) => setFindQuery(s, cellsRef.current, query)),
    []
  )
  const next = useCallback(() => setState(nextMatch), [])
  const prev = useCallback(() => setState(prevMatch), [])
  const move = useCallback(
    (dir: "up" | "down") => setState((s) => moveCursor(s, cellsRef.current, dir)),
    []
  )
  const clear = useCallback(() => {
    registry.clear()
    bump()
    setState(clearFocus)
  }, [registry])

  const measuring =
    isFindActive(state) || state.focusedCellId !== null || alwaysMeasure || !!backtrackId

  const cellIdAtContentRow = useCallback(
    (row: number) => {
      if (!layout) {
        return cellAtRow(
          cells.map((c) => c.id),
          heights,
          row
        )
      }
      if (row < 0 || row >= layout.totalRows) return null
      const anchor = anchorAtRow(layout, row)
      return anchor && cells.some((c) => c.id === anchor.blockId) ? anchor.blockId : null
    },
    [cells, heights, layout]
  )

  const targetRow = useMemo(() => {
    const id = backtrackId ?? state.focusedCellId
    if (id === null) return null
    let top: number | null
    let rows: number
    if (layout) {
      const position = layout.positions.get(id)
      if (position === undefined) return null
      top = layout.prefixRows[position]
      rows = layout.prefixRows[position + 1] - top
    } else {
      top = cellTopRow(
        cells.map((c) => c.id),
        heights,
        id
      )
      rows = heights.get(id) ?? 1
    }
    const hit = currentMatch(state)
    if (top === null || backtrackId || hit?.cellId !== id) return top
    return top + Math.min(state.find?.renderedRow ?? hit.lineIndex, Math.max(0, rows - 1))
  }, [backtrackId, state, heights, cells, layout])

  return {
    state,
    measuring,
    matchCount: state.find?.matches.length ?? 0,
    matchIndex: state.find?.index ?? 0,
    match: currentMatch(state),
    targetRow,
    focused: focusedCell(cells, state),
    cellIdAtContentRow,
    open,
    close,
    setQuery,
    next,
    prev,
    move,
    clear,
    reportCellHeight,
    reportMatchRow,
  }
}
