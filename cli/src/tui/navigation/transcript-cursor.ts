/**
 * Pure state machine for the fullscreen transcript's focus cursor + find.
 *
 * The fullscreen viewport has no native scrollback and no notion of a "current"
 * cell — so find-in-viewport, per-cell copy, and per-cell expand all need a
 * shared primitive: a cursor that points at one committed {@link Cell}. This
 * module owns that cursor and the incremental find on top of it. It is pure (no
 * Ink, no React, no I/O): the {@link useTranscriptCursor} hook is the thin React
 * shell, and {@link findInCells} (shared with `/search`) is the match core.
 *
 * `focusedCellId` is the cursor. `find` is non-null while the find bar is open;
 * its `matches` come straight from {@link findInCells}, so the excerpt/line of a
 * hit reads exactly like the transcript line the user sees. The matches are
 * counted, not materialised: the current hit is built when it is asked for, so
 * a one-letter query over a large transcript costs a count, not a million hits.
 */
import { moveIndex } from "../components/select-list-state"
import { findInCells, type SearchHit, type TranscriptMatches } from "../format/scrollback-search"
import type { Cell } from "../state/types"

/** The find bar's live state. `null` ⇒ the bar is closed. */
export interface FindState {
  /** The query the user has typed (may be empty right after opening). */
  query: string
  /** Every matching line, in cell order (from {@link findInCells}). */
  matches: TranscriptMatches
  /** Index of the current match within {@link matches} (0 when none). */
  index: number
  /** Physical row within the current cell, once the focused hit is laid out. */
  renderedRow?: number
}

export interface CursorState {
  /** The {@link Cell.id} the cursor points at, or `null` when unfocused. */
  focusedCellId: string | null
  /** The find bar state, or `null` when find is closed. */
  find: FindState | null
}

/** The initial state: no focus, find closed. */
export const INITIAL_CURSOR: CursorState = { focusedCellId: null, find: null }

/** Is the find bar open? */
export function isFindActive(state: CursorState): boolean {
  return state.find !== null
}

/**
 * The current match (cell + line) while find is open and has hits, else `null`.
 * Drives both the viewport jump (via the cell's measured row) and the in-cell
 * matched-line highlight.
 */
export function currentMatch(state: CursorState): SearchHit | null {
  const find = state.find
  if (!find || find.matches.total === 0) return null
  return find.matches.hitAt(find.index)
}

/** Open the find bar with an empty query (no matches yet, focus unchanged). */
export function openFind(state: CursorState): CursorState {
  if (state.find) return state
  return { ...state, find: { query: "", matches: findInCells([], ""), index: 0 } }
}

/**
 * Close the find bar. The cursor (`focusedCellId`) is intentionally KEPT so a
 * follow-up copy/expand acts on the last match the user landed on.
 */
export function closeFind(state: CursorState): CursorState {
  if (!state.find) return state
  return { ...state, find: null }
}

/**
 * Set the find query and recompute matches over `cells`. The cursor jumps to the
 * first hit; with no hits (or an empty query) the cursor is left where it was so
 * the view doesn't lurch. No-op when find is closed.
 */
export function setFindQuery(state: CursorState, cells: Cell[], query: string): CursorState {
  if (!state.find) return state
  const matches = findInCells(cells, query)
  const focusedCellId = matches.cells[0]?.cell.id ?? state.focusedCellId
  return { ...state, focusedCellId, find: { query, matches, index: 0 } }
}

/** Two match sets hold identical hits: the same cell objects with the same
 * counts. The reducer replaces a cell whose content changes, so an unchanged
 * object cannot have moved its hits. */
function sameMatches(a: TranscriptMatches, b: TranscriptMatches): boolean {
  return (
    a.needle === b.needle &&
    a.total === b.total &&
    a.cells.length === b.cells.length &&
    a.cells.every((entry, i) => entry.cell === b.cells[i].cell && entry.count === b.cells[i].count)
  )
}

/**
 * Re-run the open query after the transcript changed (a reply landed, a cell
 * was dropped, the conversation was cut back). The selected hit stays selected
 * while it still exists; a vanished one gives way to the hit now at its index;
 * a first hit for a query that had none focuses it, as typing the query would
 * have. Returns `state` itself when nothing changed, so it is safe to run on
 * every transcript update.
 */
export function refreshFind(state: CursorState, cells: Cell[]): CursorState {
  const find = state.find
  if (!find || !find.query) return state
  const matches = findInCells(cells, find.query)
  if (sameMatches(matches, find.matches)) return state
  const selected = find.matches.hitAt(find.index)
  const kept = selected ? matches.indexOf(selected) : -1
  const index = kept !== -1 ? kept : Math.max(0, Math.min(find.index, matches.total - 1))
  const focusedCellId = matches.hitAt(index)?.cellId ?? state.focusedCellId
  return {
    ...state,
    focusedCellId,
    find: {
      query: find.query,
      matches,
      index,
      ...(kept !== -1 && find.renderedRow !== undefined ? { renderedRow: find.renderedRow } : {}),
    },
  }
}

/** Advance to the next match (wraps). No-op without an open find that has hits. */
export function nextMatch(state: CursorState): CursorState {
  return stepMatch(state, 1)
}

/** Go to the previous match (wraps). No-op without an open find that has hits. */
export function prevMatch(state: CursorState): CursorState {
  return stepMatch(state, -1)
}

function stepMatch(state: CursorState, delta: number): CursorState {
  const find = state.find
  if (!find || find.matches.total === 0) return state
  const index = moveIndex(find.index, delta, find.matches.total)
  if (index === find.index) return state
  return {
    ...state,
    focusedCellId: find.matches.hitAt(index)?.cellId ?? state.focusedCellId,
    find: { matches: find.matches, query: find.query, index },
  }
}

/**
 * Move the cursor to the previous/next committed cell. With no current focus,
 * `"up"` lands on the last cell and `"down"` on the first (so the cursor enters
 * from the nearest edge). Clamps at the ends. No-op when there are no cells.
 */
export function moveCursor(state: CursorState, cells: Cell[], dir: "up" | "down"): CursorState {
  if (cells.length === 0) return state
  const cur = cells.findIndex((c) => c.id === state.focusedCellId)
  let next: number
  if (cur === -1) {
    next = dir === "up" ? cells.length - 1 : 0
  } else {
    next = dir === "up" ? cur - 1 : cur + 1
  }
  const clamped = Math.min(cells.length - 1, Math.max(0, next))
  return { ...state, focusedCellId: cells[clamped].id }
}

/** Drop the cursor focus (e.g. on `/clear` or a session swap). */
export function clearFocus(state: CursorState): CursorState {
  if (state.focusedCellId === null && state.find === null) return state
  return INITIAL_CURSOR
}

/** Look up the focused {@link Cell}, or `null` when nothing is focused / found. */
export function focusedCell(cells: Cell[], state: CursorState): Cell | null {
  if (state.focusedCellId === null) return null
  return cells.find((c) => c.id === state.focusedCellId) ?? null
}
