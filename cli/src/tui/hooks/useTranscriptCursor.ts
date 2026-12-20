/**
 * React shell over the pure {@link ../navigation/transcript-cursor} state
 * machine. Owns the cursor state and the derived `targetRow` that the scroll
 * controller jumps to. Cell positions come from the virtualized transcript's
 * block model, so find never mounts or measures the whole history.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import {
  INITIAL_CURSOR,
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
  /** Whether cells must stay individually addressable (find open, a cell
   * focused, backtrack, or click-to-expand): context folding is off. */
  measuring: boolean
  /** Total matches and current 0-based index — for the FindBar. */
  matchCount: number
  matchIndex: number
  /** The current find match (cell + line) for in-cell highlight, or null. */
  match: SearchHit | null
  /** Top content-row of the focused cell in the block model, or null. */
  targetRow: number | null
  /** The focused cell (for per-cell copy / expand), or null. */
  focused: Cell | null
  /** Map a scroll-content row (absolute click row minus the content box's top)
   * to the cell under it, or null when it lands on a gap or no layout exists yet. */
  cellIdAtContentRow: (row: number) => string | null
  open: () => void
  close: () => void
  setQuery: (query: string) => void
  next: () => void
  prev: () => void
  move: (dir: "up" | "down") => void
  clear: () => void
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
   * model; null until it first lays out (and in scrollback, which has no
   * app-managed viewport to jump). */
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
  if (state.find && findCells !== cells) {
    setFindCells(cells)
    setState((s) => refreshFind(s, cells))
  }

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
  const clear = useCallback(() => setState(clearFocus), [])

  const measuring =
    isFindActive(state) || state.focusedCellId !== null || alwaysMeasure || !!backtrackId

  const cellIds = useMemo(() => new Set(cells.map((c) => c.id)), [cells])
  const cellIdAtContentRow = useCallback(
    (row: number) => {
      if (!layout || row < 0 || row >= layout.totalRows) return null
      const anchor = anchorAtRow(layout, row)
      return anchor && cellIds.has(anchor.blockId) ? anchor.blockId : null
    },
    [cellIds, layout]
  )

  const targetRow = useMemo(() => {
    const id = backtrackId ?? state.focusedCellId
    if (id === null) return null
    if (!layout) return null
    const position = layout.positions.get(id)
    if (position === undefined) return null
    const top = layout.prefixRows[position]
    const rows = layout.prefixRows[position + 1] - top
    const hit = currentMatch(state)
    if (backtrackId || hit?.cellId !== id) return top
    return top + Math.min(state.find?.renderedRow ?? hit.lineIndex, Math.max(0, rows - 1))
  }, [backtrackId, state, layout])

  const focused = useMemo(() => focusedCell(cells, state), [cells, state])
  const match = useMemo(() => currentMatch(state), [state])

  return useMemo(
    () => ({
      state,
      measuring,
      matchCount: state.find?.matches.total ?? 0,
      matchIndex: state.find?.index ?? 0,
      match,
      targetRow,
      focused,
      cellIdAtContentRow,
      open,
      close,
      setQuery,
      next,
      prev,
      move,
      clear,
      reportMatchRow,
    }),
    [
      state,
      measuring,
      match,
      targetRow,
      focused,
      cellIdAtContentRow,
      open,
      close,
      setQuery,
      next,
      prev,
      move,
      clear,
      reportMatchRow,
    ]
  )
}
