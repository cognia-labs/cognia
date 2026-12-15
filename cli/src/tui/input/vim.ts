/**
 * Vim editing mode for the composer (Claude Code parity, `/vim` to toggle).
 *
 * A pure NORMAL/REPLACE-mode key interpreter over the composer's
 * {@link InputBuffer}: the `Input` component feeds keys here and applies the
 * returned buffer/state; INSERT mode is the composer's normal behaviour (Esc
 * drops back to NORMAL via {@link enterNormalFromInsert}, sealing any pending
 * change through {@link sealVimEntry} so `.` can repeat it).
 *
 * Scoped subset (the motions/operators that matter in a one-shot composer):
 *   modes    i a I A o O · R (replace) · Esc
 *   motions  h j k l · arrows · w b e · 0 ^ $ · gg G · counts (e.g. 3w)
 *   edits    x X · dd dw de d$ D · cc cw ce c$ C S · s · yy p P
 *   search   / ? (literal match) · n N
 *   other    u (undo) · Ctrl+R (redo) · . (repeat) · Enter (submit)
 *
 * Operator+motion spans (`dw`/`ce`/…) are clamped to the current line — a
 * composer draft is a handful of lines, not a file; linewise `dd`/`cc`/`yy`
 * cover the multi-line cases. Searches match literal text, not regex.
 */
import type { KeyFlags } from "./keymap"
import { insertText } from "./buffer"
import type { InputBuffer } from "../state/types"
import {
  graphemeSegments,
  nextGraphemeBoundary,
  previousGraphemeBoundary,
  snapToGraphemeBoundary,
} from "../text/graphemes"

export type VimMode = "insert" | "normal" | "replace"

/** The last deleted/yanked text; linewise registers paste as whole lines. */
export interface VimRegister {
  text: string
  linewise: boolean
}

/** A draft search: `/` is forward, `?` is backward. */
export interface VimSearch {
  dir: "fwd" | "back"
  query: string
}

/**
 * A repeatable edit, recorded for `.`. Ops that hand off to INSERT/REPLACE for
 * their text (change/substitute/open/insert families) are stored with
 * `text: ""` while the entry is live and sealed with the captured text when
 * the user hits Esc — see {@link sealVimEntry}.
 */
export type VimChange =
  | { op: "delete-chars"; dir: 1 | -1; count: number }
  | { op: "delete-lines"; count: number }
  | { op: "delete-to-eol" }
  | { op: "delete-motion"; motion: string; count: number }
  | { op: "put"; after: boolean; register: VimRegister }
  | { op: "insert-at"; entry: "i" | "a" | "I" | "A"; text: string }
  | { op: "open-line"; below: boolean; text: string }
  | { op: "change-motion"; motion: string; count: number; text: string }
  | { op: "change-lines"; count: number; text: string }
  | { op: "change-to-eol"; text: string }
  | { op: "substitute-chars"; count: number; text: string }
  | { op: "substitute-line"; text: string }
  | { op: "replace"; text: string }

/** The subset of {@link VimChange} whose text is typed after the op lands. */
type VimTextChange = Extract<VimChange, { text: string }>

interface VimEntry {
  /** The change awaiting its typed text (`text` filled at seal). */
  change: VimTextChange
  /** `bufferText` snapshot taken right after the entry edit landed. */
  before: string
}

/** Bookkeeping for a live REPLACE session (see {@link handleVimReplaceKey}). */
interface VimReplaceSession {
  /** Column `R` started on — backspace past it only moves the cursor. */
  startCol: number
  /** The cursor line's text at session start, for backspace restore. */
  originalLine: string
  /** Chars written per column — the `.` replay text, in column order. */
  typed: Record<number, string>
}

export interface VimState {
  mode: VimMode
  /** Pending operator (`d`/`c`/`y`) or `g` prefix awaiting its motion. */
  pending: "d" | "c" | "y" | "g" | null
  /** Count prefix accumulator (digits typed so far, `""` = none). */
  count: string
  register: VimRegister | null
  /** Live INSERT entry — an op that applied its edit and is collecting text. */
  entry: VimEntry | null
  /** Last completed change — what `.` repeats. */
  lastChange: VimChange | null
  /** Live search-entry — keys feed `query` until Enter commits or Esc cancels. */
  search: VimSearch | null
  /** Last committed search — what `n`/`N` navigate. */
  lastSearch: VimSearch | null
  /** Live REPLACE session bookkeeping; null outside replace mode. */
  replace: VimReplaceSession | null
}

export function initialVimState(): VimState {
  return {
    mode: "insert",
    pending: null,
    count: "",
    register: null,
    entry: null,
    lastChange: null,
    search: null,
    lastSearch: null,
    replace: null,
  }
}

/** A side effect the composer must perform (delegated to its existing paths). */
export type VimRequest = "undo" | "redo" | "submit"

export interface VimKeyResult {
  state: VimState
  buffer: InputBuffer
  request?: VimRequest
  /** False → the key isn't vim's (control chords etc.); run the default flow. */
  handled: boolean
}

// ── Cursor / span primitives ─────────────────────────────────────────────────

/** Start offset of the last grapheme cluster in `line`, or 0 for empty lines. */
function lastGraphemeStart(line: string): number {
  if (line.length === 0) return 0
  return previousGraphemeBoundary(line, line.length)
}

/** Advance `col` forward by `steps` grapheme clusters (bounded to `line.length`). */
function advanceGraphemes(line: string, col: number, steps: number): number {
  let pos = snapToGraphemeBoundary(line, Math.max(0, Math.min(col, line.length)))
  for (let i = 0; i < steps && pos < line.length; i++) {
    pos = nextGraphemeBoundary(line, pos)
  }
  return pos
}

/** Move `col` backward by `steps` grapheme clusters (bounded to 0). */
function retreatGraphemes(line: string, col: number, steps: number): number {
  let pos = snapToGraphemeBoundary(line, Math.max(0, Math.min(col, line.length)))
  for (let i = 0; i < steps && pos > 0; i++) {
    pos = previousGraphemeBoundary(line, pos)
  }
  return pos
}

/** NORMAL-mode column clamp: the cursor sits ON a whole grapheme cluster (or 0). */
function clampCol(line: string, col: number): number {
  if (line.length === 0 || col <= 0) return 0
  const maxStart = lastGraphemeStart(line)
  if (col >= maxStart) return maxStart
  return snapToGraphemeBoundary(line, col)
}

function withCursor(b: InputBuffer, row: number, col: number): InputBuffer {
  const r = Math.max(0, Math.min(row, b.lines.length - 1))
  return { lines: b.lines, cursorRow: r, cursorCol: clampCol(b.lines[r], col) }
}

/** Leaving INSERT/REPLACE: vim pulls the cursor one grapheme left (onto the
 * last-typed grapheme cluster, never splitting surrogate pairs — P27). */
export function enterNormalFromInsert(b: InputBuffer): InputBuffer {
  const line = b.lines[b.cursorRow]
  if (b.cursorCol <= 0) return withCursor(b, b.cursorRow, 0)
  return withCursor(b, b.cursorRow, previousGraphemeBoundary(line, b.cursorCol))
}

function firstNonBlankCol(line: string): number {
  const m = line.match(/\S/)
  return m?.index ?? 0
}

/** Character class for Vim `w`/`e`/`b`: whitespace(0), word(1), punctuation(2) (P32). */
function wordClass(grapheme: string): 0 | 1 | 2 {
  if (/^\s+$/.test(grapheme)) return 0
  if (/^[\p{L}\p{N}_]/u.test(grapheme)) return 1
  return 2
}

/** Start of the NEXT Vim word (`w`) distinguishing word vs punctuation vs space (P32). */
function nextWordStartCol(line: string, col: number): number {
  const segs = graphemeSegments(line)
  let idx = segs.findIndex((s) => s.end > col)
  if (idx < 0) return line.length
  const startCls = wordClass(segs[idx].segment)
  if (startCls !== 0) {
    while (idx < segs.length && wordClass(segs[idx].segment) === startCls) idx++
  }
  while (idx < segs.length && wordClass(segs[idx].segment) === 0) idx++
  return idx < segs.length ? segs[idx].index : line.length
}

/** Start of the PREVIOUS Vim word (`b`) on `b` (crossing lines when needed, P32). */
function prevWordStart(b: InputBuffer): InputBuffer {
  let row = b.cursorRow
  let col = b.cursorCol
  while (row >= 0) {
    const segs = graphemeSegments(b.lines[row])
    // Find last grapheme strictly before `col`
    let idx = -1
    for (let i = 0; i < segs.length; i++) {
      if (segs[i].index < col) idx = i
      else break
    }
    while (idx >= 0 && wordClass(segs[idx].segment) === 0) idx--
    if (idx >= 0) {
      const cls = wordClass(segs[idx].segment)
      while (idx > 0 && wordClass(segs[idx - 1].segment) === cls) idx--
      return { ...b, cursorRow: row, cursorCol: segs[idx].index }
    }
    if (row === 0) return { ...b, cursorRow: 0, cursorCol: 0 }
    row -= 1
    col = b.lines[row].length
  }
  return b
}

/** End-of-word column (vim `e`): the LAST grapheme of the current/next word (P27/P32). */
function wordEndCol(line: string, col: number): number {
  const segs = graphemeSegments(line)
  if (segs.length === 0) return 0
  let idx = segs.findIndex((s) => s.end > col)
  if (idx < 0) return segs[segs.length - 1].index
  idx += 1
  while (idx < segs.length && wordClass(segs[idx].segment) === 0) idx++
  if (idx >= segs.length) return segs[segs.length - 1].index
  const cls = wordClass(segs[idx].segment)
  while (idx + 1 < segs.length && wordClass(segs[idx + 1].segment) === cls) idx++
  return segs[idx].index
}

/** Delete `[start, end)` on the cursor line; returns the removed text. */
function deleteSpan(b: InputBuffer, start: number, end: number): { b: InputBuffer; cut: string } {
  const line = b.lines[b.cursorRow]
  const rawS = Math.max(0, Math.min(start, end))
  const rawE = Math.min(line.length, Math.max(start, end))
  const s = snapToGraphemeBoundary(line, rawS)
  const e = rawE >= line.length ? line.length : snapToGraphemeBoundary(line, rawE)
  if (s === e) return { b, cut: "" }
  const lines = [...b.lines]
  lines[b.cursorRow] = line.slice(0, s) + line.slice(e)
  return {
    b: { lines, cursorRow: b.cursorRow, cursorCol: clampCol(lines[b.cursorRow], s) },
    cut: line.slice(s, e),
  }
}

/** Delete `n` whole lines from `row`; the buffer never drops below one line. */
function deleteLines(b: InputBuffer, row: number, n: number): { b: InputBuffer; cut: string } {
  const end = Math.min(b.lines.length, row + n)
  const cut = b.lines.slice(row, end).join("\n")
  const lines = [...b.lines.slice(0, row), ...b.lines.slice(end)]
  if (lines.length === 0) lines.push("")
  const cursorRow = Math.min(row, lines.length - 1)
  return { b: { lines, cursorRow, cursorCol: firstNonBlankCol(lines[cursorRow]) }, cut }
}

/** Insert `text` (which may contain newlines) at an explicit position; the
 * cursor lands on the last inserted character, matching post-Esc NORMAL. */
function insertTextAt(b: InputBuffer, row: number, col: number, text: string): InputBuffer {
  if (text === "") return withCursor(b, row, col)
  return enterNormalFromInsert(insertText({ lines: b.lines, cursorRow: row, cursorCol: col }, text))
}

/** Paste `reg` after (`p`) or before (`P`) the cursor (shared by normal + `.` replay). */
function applyPut(b: InputBuffer, reg: VimRegister, after: boolean): InputBuffer {
  if (reg.linewise) {
    const at = after ? b.cursorRow + 1 : b.cursorRow
    const pasted = reg.text.split("\n")
    const lines = [...b.lines.slice(0, at), ...pasted, ...b.lines.slice(at)]
    return { lines, cursorRow: at, cursorCol: firstNonBlankCol(pasted[0]) }
  }
  const line = b.lines[b.cursorRow]
  const at = after ? Math.min(line.length, b.cursorCol + 1) : b.cursorCol
  const lines = [...b.lines]
  lines[b.cursorRow] = line.slice(0, at) + reg.text + line.slice(at)
  return {
    lines,
    cursorRow: b.cursorRow,
    cursorCol: clampCol(lines[b.cursorRow], at + reg.text.length - 1),
  }
}

/** Open an empty line below (`o`) or above (`O`) the cursor row. */
function applyOpenLine(b: InputBuffer, below: boolean): InputBuffer {
  const row = below ? b.cursorRow + 1 : b.cursorRow
  const lines = [...b.lines.slice(0, row), "", ...b.lines.slice(row)]
  return { lines, cursorRow: row, cursorCol: 0 }
}

/** Resolve a motion into `[start, end)` columns on the cursor line, or null if unknown. */
function resolveMotionSpan(b: InputBuffer, motion: string, count: number): [number, number] | null {
  const end = motionSpanEnd(b, motion, count)
  const start = motionSpanStart(b, motion, count)
  if (end === null && start === null) return null
  return [start ?? b.cursorCol, end ?? b.cursorCol]
}

/** Delete the charwise span described by `motion` × `count` on the cursor line. */
function applyDeleteMotion(
  b: InputBuffer,
  motion: string,
  count: number
): { b: InputBuffer; cut: string; start: number } | null {
  const span = resolveMotionSpan(b, motion, count)
  if (!span) return null
  const [start, end] = span
  return { ...deleteSpan(b, start, end), start }
}

/** Delete `count` lines from `b.cursorRow` and reopen one empty line in place (`cc`). */
function applyChangeLines(b: InputBuffer, count: number): { b: InputBuffer; cut: string } {
  const { b: next, cut } = deleteLines(b, b.cursorRow, count)
  // A fully-deleted buffer stays a single empty line — no extra splice. When
  // the deleted range reached the end of the buffer, append at `b.cursorRow`
  // (not `next.lines.length - 1`) so repeating `cc` on the last line doesn't
  // insert above the preceding line (P32).
  if (next.lines.length === 1 && next.lines[0] === "") {
    return { b: { ...next, cursorRow: 0, cursorCol: 0 }, cut }
  }
  const row = Math.min(b.cursorRow, next.lines.length)
  const lines = [...next.lines.slice(0, row), "", ...next.lines.slice(row)]
  return { b: { lines, cursorRow: row, cursorCol: 0 }, cut }
}

/** Resolve a charwise motion to its span end (exclusive) on the cursor line. */
function motionSpanEnd(b: InputBuffer, motion: string, count: number): number | null {
  const line = b.lines[b.cursorRow]
  let col = b.cursorCol
  switch (motion) {
    case "w": {
      let col = b.cursorCol
      for (let i = 0; i < count; i++) col = nextWordStartCol(line, col)
      return col // already clamped to the line by construction
    }
    case "e": {
      for (let i = 0; i < count; i++) col = wordEndCol(line, col)
      return nextGraphemeBoundary(line, col) // include the full end grapheme
    }
    case "$":
      return line.length
    default:
      return null
  }
}

/** Resolve a backwards charwise motion to its span start on the cursor line. */
function motionSpanStart(b: InputBuffer, motion: string, count: number): number | null {
  switch (motion) {
    case "b": {
      let probe: InputBuffer = b
      for (let i = 0; i < count; i++) probe = prevWordStart(probe)
      return probe.cursorRow === b.cursorRow ? probe.cursorCol : 0
    }
    case "0":
      return 0
    default:
      return null
  }
}

// ── Search ───────────────────────────────────────────────────────────────────

/** Every (row, start, end) literal-match range for `query` across the buffer. */
export function vimSearchMatches(
  lines: string[],
  query: string
): Array<{ row: number; start: number; end: number }> {
  if (query === "") return []
  const out: Array<{ row: number; start: number; end: number }> = []
  lines.forEach((line, row) => {
    let idx = line.indexOf(query)
    while (idx >= 0) {
      out.push({ row, start: idx, end: idx + query.length })
      idx = line.indexOf(query, idx + 1)
    }
  })
  return out
}

/**
 * The next match from the cursor in the search direction, wrapping at the
 * ends like vim. With `inclusive` a match starting AT the cursor counts —
 * that's incsearch's "find the first match from here". Without it (the `n`/`N`
 * and empty-query replay paths) the match under the cursor is skipped.
 * Null when the query matches nothing.
 */
export function nextVimSearchMatch(
  b: InputBuffer,
  search: VimSearch,
  opts: { inclusive?: boolean } = {}
): { row: number; col: number } | null {
  const matches = vimSearchMatches(b.lines, search.query)
  if (matches.length === 0) return null
  const after = (m: { row: number; start: number }) =>
    m.row > b.cursorRow ||
    (m.row === b.cursorRow && (opts.inclusive ? m.start >= b.cursorCol : m.start > b.cursorCol))
  const before = (m: { row: number; start: number }) =>
    m.row < b.cursorRow ||
    (m.row === b.cursorRow && (opts.inclusive ? m.start <= b.cursorCol : m.start < b.cursorCol))
  const hit =
    search.dir === "fwd"
      ? (matches.find(after) ?? matches[0])
      : ([...matches].reverse().find(before) ?? matches[matches.length - 1])
  return { row: hit.row, col: hit.start }
}

/**
 * The text inserted between two buffer snapshots — the common prefix/suffix
 * diff. Used to seal an INSERT entry's change for `.`. Deletions the user made
 * mid-insert are not captured (the diff can only report net inserted text).
 */
export function insertedTextBetween(before: string, after: string): string {
  let pre = 0
  const max = Math.min(before.length, after.length)
  while (pre < max && before[pre] === after[pre]) pre++
  let suf = 0
  while (suf < max - pre && before[before.length - 1 - suf] === after[after.length - 1 - suf]) {
    suf++
  }
  return after.slice(pre, after.length - suf)
}

/**
 * Seal a live INSERT entry into `lastChange`. Called by the composer when Esc
 * drops INSERT → NORMAL; the buffer is the one the user finished typing into.
 * No-op when the insert session wasn't a repeatable entry (e.g. the composer's
 * initial INSERT mode).
 */
export function sealVimEntry(state: VimState, buffer: InputBuffer): VimState {
  if (!state.entry) return state
  const text = insertedTextBetween(state.entry.before, buffer.lines.join("\n"))
  return { ...state, entry: null, lastChange: { ...state.entry.change, text } }
}

// ── The key interpreters ─────────────────────────────────────────────────────

const cleared = (s: VimState): VimState => ({ ...s, pending: null, count: "" })
const toInsert = (s: VimState, change: VimTextChange, b: InputBuffer): VimState => ({
  ...cleared(s),
  mode: "insert",
  entry: { change, before: b.lines.join("\n") },
})
function vimDone(state: VimState, buffer: InputBuffer, request?: VimRequest): VimKeyResult {
  return { state, buffer, request, handled: true }
}

/**
 * Interpret one REPLACE-mode key. Typed characters overwrite the character
 * under the cursor (appending past end-of-line); Backspace restores the
 * overwritten character; Esc seals the session as a `.`-repeatable change and
 * drops to NORMAL; Enter submits.
 */
export function handleVimReplaceKey(
  input: string,
  key: KeyFlags,
  state: VimState,
  buffer: InputBuffer
): VimKeyResult {
  const b = buffer
  const line = b.lines[b.cursorRow]
  const sess = state.replace ?? {
    startCol: b.cursorCol,
    originalLine: line,
    typed: {} as Record<number, string>,
  }

  if (key.escape) {
    const typed = Object.keys(sess.typed)
      .map(Number)
      .sort((x, y) => x - y)
      .map((col) => sess.typed[col])
      .join("")
    return vimDone(
      {
        ...state,
        mode: "normal",
        pending: null,
        count: "",
        replace: null,
        lastChange: typed === "" ? state.lastChange : { op: "replace", text: typed },
      },
      enterNormalFromInsert(b)
    )
  }
  if (key.return) return vimDone(state, b, "submit")
  if (key.ctrl || key.meta) return { state, buffer: b, handled: false }
  if (key.backspace || key.delete) {
    if (b.cursorCol > sess.startCol) {
      // Restore the grapheme this session overwrote (or drop the appended one).
      const col = previousGraphemeBoundary(line, b.cursorCol)
      const origEnd =
        col < sess.originalLine.length ? nextGraphemeBoundary(sess.originalLine, col) : col
      const orig = col < sess.originalLine.length ? sess.originalLine.slice(col, origEnd) : ""
      const lines = [...b.lines]
      lines[b.cursorRow] = line.slice(0, col) + orig + line.slice(b.cursorCol)
      const typed = { ...sess.typed }
      delete typed[col]
      return vimDone(
        { ...state, replace: { ...sess, typed } },
        { lines, cursorRow: b.cursorRow, cursorCol: col }
      )
    }
    return vimDone(state, withCursor(b, b.cursorRow, retreatGraphemes(line, b.cursorCol, 1)))
  }
  if (key.leftArrow)
    return vimDone(state, withCursor(b, b.cursorRow, retreatGraphemes(line, b.cursorCol, 1)))
  if (key.rightArrow)
    return vimDone(state, withCursor(b, b.cursorRow, advanceGraphemes(line, b.cursorCol, 1)))
  if (key.upArrow) return vimDone(state, withCursor(b, b.cursorRow - 1, b.cursorCol))
  if (key.downArrow) return vimDone(state, withCursor(b, b.cursorRow + 1, b.cursorCol))
  if (!input) return vimDone(state, b)

  // Overwrite by grapheme cluster starting at the cursor; past EOL appends (P27).
  const col = b.cursorCol
  const inputSegs = graphemeSegments(input)
  const replaceEnd = advanceGraphemes(line, col, inputSegs.length)
  const lines = [...b.lines]
  lines[b.cursorRow] = line.slice(0, col) + input + line.slice(replaceEnd)
  const typed = { ...sess.typed }
  let offset = col
  for (const seg of inputSegs) {
    typed[offset] = seg.segment
    offset += seg.segment.length
  }
  return vimDone(
    { ...state, replace: { ...sess, typed } },
    { lines, cursorRow: b.cursorRow, cursorCol: col + input.length }
  )
}

/** Replay `state.lastChange` against the buffer (the `.` command). The whole
 * change applies atomically and stays in NORMAL — including the captured
 * insert/replace text. */
function replayVimChange(state: VimState, b: InputBuffer): VimKeyResult {
  const done = (next: InputBuffer): VimKeyResult => vimDone(cleared(state), next)
  const ch = state.lastChange
  if (!ch) return vimDone(cleared(state), b)
  const line = b.lines[b.cursorRow]
  switch (ch.op) {
    case "delete-chars": {
      const s = ch.dir === 1 ? b.cursorCol : retreatGraphemes(line, b.cursorCol, ch.count)
      const e = ch.dir === 1 ? advanceGraphemes(line, b.cursorCol, ch.count) : b.cursorCol
      return done(deleteSpan(b, s, e).b)
    }
    case "delete-lines":
      return done(deleteLines(b, b.cursorRow, ch.count).b)
    case "delete-to-eol":
      return done(deleteSpan(b, b.cursorCol, line.length).b)
    case "delete-motion":
      return done(applyDeleteMotion(b, ch.motion, ch.count)?.b ?? b)
    case "put":
      return done(applyPut(b, ch.register, ch.after))
    case "insert-at": {
      const col =
        ch.entry === "i"
          ? b.cursorCol
          : ch.entry === "a"
            ? Math.min(line.length, b.cursorCol + 1)
            : ch.entry === "I"
              ? firstNonBlankCol(line)
              : line.length
      return done(insertTextAt(b, b.cursorRow, col, ch.text))
    }
    case "open-line": {
      const next = applyOpenLine(b, ch.below)
      return done(insertTextAt(next, next.cursorRow, 0, ch.text))
    }
    case "change-motion": {
      const deleted = applyDeleteMotion(b, ch.motion, ch.count)
      if (!deleted) return done(b)
      return done(
        insertTextAt(
          deleted.b,
          deleted.b.cursorRow,
          Math.min(deleted.start, deleted.b.lines[deleted.b.cursorRow].length),
          ch.text
        )
      )
    }
    case "change-lines": {
      const { b: reopened } = applyChangeLines(b, ch.count)
      return done(insertTextAt(reopened, reopened.cursorRow, 0, ch.text))
    }
    case "change-to-eol": {
      const { b: next } = deleteSpan(b, b.cursorCol, line.length)
      return done(insertTextAt(next, next.cursorRow, next.cursorCol, ch.text))
    }
    case "substitute-chars": {
      const { b: next } = deleteSpan(b, b.cursorCol, b.cursorCol + ch.count)
      return done(insertTextAt(next, next.cursorRow, next.cursorCol, ch.text))
    }
    case "substitute-line": {
      const lines = [...b.lines]
      lines[b.cursorRow] = ""
      return done(insertTextAt({ ...b, lines }, b.cursorRow, 0, ch.text))
    }
    case "replace": {
      const lines = [...b.lines]
      lines[b.cursorRow] =
        line.slice(0, b.cursorCol) + ch.text + line.slice(b.cursorCol + ch.text.length)
      return done({
        lines,
        cursorRow: b.cursorRow,
        cursorCol: clampCol(lines[b.cursorRow], b.cursorCol + ch.text.length - 1),
      })
    }
  }
}

/**
 * Interpret one NORMAL-mode key. Pure: returns the next vim state, the next
 * buffer, and any request the composer should run through its existing paths
 * (undo/redo/submit). `handled: false` hands control chords and other
 * non-vim keys back to the default composer flow.
 */
export function handleVimNormalKey(
  input: string,
  key: KeyFlags,
  state: VimState,
  buffer: InputBuffer
): VimKeyResult {
  const b = buffer
  const line = b.lines[b.cursorRow]
  const count = state.count === "" ? 1 : Math.max(1, parseInt(state.count, 10))

  // A live search-entry owns the keyboard until Enter commits or Esc cancels.
  if (state.search) {
    if (key.escape) return vimDone({ ...state, search: null }, b)
    if (key.return) {
      // `/`+Enter on an empty query repeats the previous search (vim parity);
      // with a live query the cursor already sits on the incremental hit.
      const prior = state.lastSearch
      const empty = state.search.query === ""
      const committed = empty && prior ? prior : state.search
      const st = { ...state, search: null, lastSearch: committed }
      const hit = empty && prior ? nextVimSearchMatch(b, prior) : null
      return vimDone(st, hit ? { ...b, cursorRow: hit.row, cursorCol: hit.col } : b)
    }
    if (key.ctrl || key.meta) return { state, buffer: b, handled: false }
    if (key.backspace || key.delete) {
      const search = { ...state.search, query: state.search.query.slice(0, -1) }
      const hit = search.query === "" ? null : nextVimSearchMatch(b, search, { inclusive: true })
      return vimDone(
        { ...state, search },
        hit ? { ...b, cursorRow: hit.row, cursorCol: hit.col } : b
      )
    }
    if (!input) return vimDone(state, b)
    // Incremental search: each typed char jumps to the first match from here.
    const search = { ...state.search, query: state.search.query + input }
    const hit = nextVimSearchMatch(b, search, { inclusive: true })
    return vimDone({ ...state, search }, hit ? { ...b, cursorRow: hit.row, cursorCol: hit.col } : b)
  }

  // Enter submits from NORMAL too — the composer is still a prompt box.
  if (key.return) return vimDone(cleared(state), b, "submit")
  // Esc clears a pending operator/count; with nothing pending it's a no-op
  // (the App's global Esc behaviours only fire while the turn is busy).
  if (key.escape) return vimDone(cleared(state), b)
  // Ctrl+R = redo; every other control chord belongs to the default flow
  // (rebindable app chords like Ctrl+F/Ctrl+R-history are gated off in vim's
  // NORMAL mode only for plain keys).
  if (key.ctrl || key.meta) {
    if (key.ctrl && input === "r") return vimDone(cleared(state), b, "redo")
    return { state, buffer: b, handled: false }
  }
  // Arrows move like h/j/k/l (grapheme-safe, P27).
  if (key.leftArrow)
    return vimDone(
      cleared(state),
      withCursor(b, b.cursorRow, retreatGraphemes(line, b.cursorCol, count))
    )
  if (key.rightArrow)
    return vimDone(
      cleared(state),
      withCursor(b, b.cursorRow, advanceGraphemes(line, b.cursorCol, count))
    )
  if (key.upArrow) return vimDone(cleared(state), withCursor(b, b.cursorRow - count, b.cursorCol))
  if (key.downArrow) return vimDone(cleared(state), withCursor(b, b.cursorRow + count, b.cursorCol))
  // Backspace = move left (vim NORMAL never deletes on backspace).
  if (key.backspace || key.delete)
    return vimDone(
      cleared(state),
      withCursor(b, b.cursorRow, retreatGraphemes(line, b.cursorCol, 1))
    )
  if (!input) return vimDone(state, b)

  // Multi-character bursts (e.g. `dd` or `3w` arriving in one stdin read) run
  // sequentially until mode leaves NORMAL or a request fires (P32).
  if (input.length > 1) {
    let curState = state
    let curBuf = b
    let lastRequest: VimRequest | undefined
    for (const seg of graphemeSegments(input)) {
      if (curState.mode !== "normal") break
      const step = handleVimNormalKey(seg.segment, {}, curState, curBuf)
      curState = step.state
      curBuf = step.buffer
      if (step.request) {
        lastRequest = step.request
        break
      }
    }
    return vimDone(curState, curBuf, lastRequest)
  }

  const ch = input[0]

  // Count prefix: 1-9 always; 0 only continues an existing count (else motion).
  if (/[1-9]/.test(ch) || (ch === "0" && state.count !== "")) {
    return vimDone({ ...state, count: state.count + ch }, b)
  }

  // `g` prefix → `gg` (go to line `count`, default first).
  if (state.pending === "g") {
    if (ch === "g") {
      const row = state.count === "" ? 0 : count - 1
      return vimDone(
        cleared(state),
        withCursor(
          b,
          row,
          firstNonBlankCol(b.lines[Math.max(0, Math.min(row, b.lines.length - 1))])
        )
      )
    }
    return vimDone(cleared(state), b)
  }

  // Operator pending → resolve its motion (or the doubled linewise form).
  if (state.pending === "d" || state.pending === "c" || state.pending === "y") {
    const op = state.pending
    if (ch === op) {
      // dd / cc / yy — linewise on `count` lines.
      if (op === "y") {
        const cut = b.lines.slice(b.cursorRow, b.cursorRow + count).join("\n")
        return vimDone({ ...cleared(state), register: { text: cut, linewise: true } }, b)
      }
      if (op === "c") {
        // cc: reopen an empty line in place and insert. The entry snapshot is
        // the REOPENED buffer — that's the text the user types into.
        const { b: reopened, cut } = applyChangeLines(b, count)
        const reg = { text: cut, linewise: true }
        const change: VimTextChange = { op: "change-lines", count, text: "" }
        return vimDone({ ...toInsert(state, change, reopened), register: reg }, reopened)
      }
      // dd
      const { b: next, cut } = deleteLines(b, b.cursorRow, count)
      return vimDone(
        {
          ...cleared(state),
          register: { text: cut, linewise: true },
          lastChange: { op: "delete-lines", count },
        },
        next
      )
    }
    if (op === "y") {
      const span = resolveMotionSpan(b, ch, count)
      if (!span) return vimDone(cleared(state), b)
      const [lo, hi] = span[0] <= span[1] ? span : [span[1], span[0]]
      return vimDone(
        { ...cleared(state), register: { text: line.slice(lo, hi), linewise: false } },
        b
      )
    }
    const deleted = applyDeleteMotion(b, ch, count)
    if (deleted) {
      if (op === "c") {
        const change: VimTextChange = { op: "change-motion", motion: ch, count, text: "" }
        const st = {
          ...toInsert(state, change, deleted.b),
          register: { text: deleted.cut, linewise: false },
        }
        // `c` leaves the cursor where the span began, ready to type (col may sit
        // one past the last char, which INSERT mode allows).
        const buf = {
          ...deleted.b,
          cursorCol: Math.min(deleted.start, deleted.b.lines[deleted.b.cursorRow].length),
        }
        return vimDone(st, buf)
      }
      // d<motion>
      return vimDone(
        {
          ...cleared(state),
          register: { text: deleted.cut, linewise: false },
          lastChange: { op: "delete-motion", motion: ch, count },
        },
        deleted.b
      )
    }
    return vimDone(cleared(state), b) // unknown motion — drop the operator
  }

  switch (ch) {
    // ── mode changes ──
    case "i": {
      const change: VimTextChange = { op: "insert-at", entry: "i", text: "" }
      return vimDone(toInsert(state, change, b), b)
    }
    case "a": {
      const change: VimTextChange = { op: "insert-at", entry: "a", text: "" }
      const nextCol = line.length === 0 ? 0 : nextGraphemeBoundary(line, b.cursorCol)
      return vimDone(toInsert(state, change, b), { ...b, cursorCol: nextCol })
    }
    case "I": {
      const change: VimTextChange = { op: "insert-at", entry: "I", text: "" }
      return vimDone(toInsert(state, change, b), { ...b, cursorCol: firstNonBlankCol(line) })
    }
    case "A": {
      const change: VimTextChange = { op: "insert-at", entry: "A", text: "" }
      return vimDone(toInsert(state, change, b), { ...b, cursorCol: line.length })
    }
    case "o":
    case "O": {
      const below = ch === "o"
      const next = applyOpenLine(b, below)
      const change: VimTextChange = { op: "open-line", below, text: "" }
      return vimDone(toInsert(state, change, next), next)
    }
    case "R":
      return vimDone(
        {
          ...cleared(state),
          mode: "replace",
          replace: { startCol: b.cursorCol, originalLine: line, typed: {} },
        },
        b
      )

    // ── motions ──
    case "h":
      return vimDone(
        cleared(state),
        withCursor(b, b.cursorRow, retreatGraphemes(line, b.cursorCol, count))
      )
    case "l":
      return vimDone(
        cleared(state),
        withCursor(b, b.cursorRow, advanceGraphemes(line, b.cursorCol, count))
      )
    case "k":
      return vimDone(cleared(state), withCursor(b, b.cursorRow - count, b.cursorCol))
    case "j":
      return vimDone(cleared(state), withCursor(b, b.cursorRow + count, b.cursorCol))
    case "w": {
      let row = b.cursorRow
      let col = b.cursorCol
      for (let i = 0; i < count; i++) {
        const next = nextWordStartCol(b.lines[row], col)
        if (next >= b.lines[row].length && row < b.lines.length - 1) {
          // Wrap to the next line's first word (vim `w` crosses newlines).
          row += 1
          col = firstNonBlankCol(b.lines[row])
        } else {
          col = next
        }
      }
      return vimDone(cleared(state), withCursor(b, row, col))
    }
    case "b": {
      let probe: InputBuffer = b
      for (let i = 0; i < count; i++) probe = prevWordStart(probe)
      return vimDone(cleared(state), withCursor(probe, probe.cursorRow, probe.cursorCol))
    }
    case "e": {
      let col = b.cursorCol
      for (let i = 0; i < count; i++) col = wordEndCol(line, col)
      return vimDone(cleared(state), withCursor(b, b.cursorRow, col))
    }
    case "0":
      return vimDone(cleared(state), withCursor(b, b.cursorRow, 0))
    case "^":
      return vimDone(cleared(state), withCursor(b, b.cursorRow, firstNonBlankCol(line)))
    case "$":
      return vimDone(cleared(state), withCursor(b, b.cursorRow, lastGraphemeStart(line)))
    case "G": {
      const row = state.count === "" ? b.lines.length - 1 : count - 1
      const target = Math.max(0, Math.min(row, b.lines.length - 1))
      return vimDone(cleared(state), withCursor(b, target, firstNonBlankCol(b.lines[target])))
    }
    case "g":
      return vimDone({ ...state, pending: "g" }, b)

    // ── search ──
    case "/":
      return vimDone({ ...cleared(state), search: { dir: "fwd", query: "" } }, b)
    case "?":
      return vimDone({ ...cleared(state), search: { dir: "back", query: "" } }, b)
    case "n":
    case "N": {
      const last = state.lastSearch
      if (!last) return vimDone(cleared(state), b)
      const dir = ch === "n" ? last.dir : last.dir === "fwd" ? "back" : "fwd"
      const hit = nextVimSearchMatch(b, { ...last, dir })
      return vimDone(cleared(state), hit ? { ...b, cursorRow: hit.row, cursorCol: hit.col } : b)
    }

    // ── repeat ──
    case ".":
      return replayVimChange(cleared(state), b)

    // ── operators ──
    case "d":
    case "c":
    case "y":
      return vimDone({ ...state, pending: ch }, b)

    // ── edits ──
    case "x": {
      const end = advanceGraphemes(line, b.cursorCol, count)
      const { b: next, cut } = deleteSpan(b, b.cursorCol, end)
      return vimDone(
        {
          ...cleared(state),
          register: cut ? { text: cut, linewise: false } : state.register,
          lastChange: { op: "delete-chars", dir: 1, count },
        },
        next
      )
    }
    case "X": {
      const start = retreatGraphemes(line, b.cursorCol, count)
      const { b: next, cut } = deleteSpan(b, start, b.cursorCol)
      return vimDone(
        {
          ...cleared(state),
          register: cut ? { text: cut, linewise: false } : state.register,
          lastChange: { op: "delete-chars", dir: -1, count },
        },
        next
      )
    }
    case "D": {
      const { b: next, cut } = deleteSpan(b, b.cursorCol, line.length)
      return vimDone(
        {
          ...cleared(state),
          register: { text: cut, linewise: false },
          lastChange: { op: "delete-to-eol" },
        },
        next
      )
    }
    case "C": {
      const { b: next, cut } = deleteSpan(b, b.cursorCol, line.length)
      const change: VimTextChange = { op: "change-to-eol", text: "" }
      return vimDone(
        {
          ...toInsert(state, change, next),
          register: { text: cut, linewise: false },
        },
        { ...next, cursorCol: Math.min(b.cursorCol, next.lines[next.cursorRow].length) }
      )
    }
    case "s": {
      const { b: next, cut } = deleteSpan(b, b.cursorCol, b.cursorCol + count)
      const change: VimTextChange = { op: "substitute-chars", count, text: "" }
      return vimDone(
        {
          ...toInsert(state, change, next),
          register: cut ? { text: cut, linewise: false } : state.register,
        },
        { ...next, cursorCol: Math.min(b.cursorCol, next.lines[next.cursorRow].length) }
      )
    }
    case "S": {
      const reg = { text: line, linewise: true }
      const lines = [...b.lines]
      lines[b.cursorRow] = ""
      const next = { lines, cursorRow: b.cursorRow, cursorCol: 0 }
      const change: VimTextChange = { op: "substitute-line", text: "" }
      return vimDone({ ...toInsert(state, change, next), register: reg }, next)
    }
    case "p":
    case "P": {
      const reg = state.register
      if (!reg || reg.text === "") return vimDone(cleared(state), b)
      const after = ch === "p"
      const lastChange: VimChange = { op: "put", after, register: reg }
      return vimDone(cleared({ ...state, lastChange }), applyPut(b, reg, after))
    }
    case "u":
      return vimDone(cleared(state), b, "undo")

    default:
      // Unknown NORMAL key: swallow it (never insert text in NORMAL mode).
      return vimDone(cleared(state), b)
  }
}
