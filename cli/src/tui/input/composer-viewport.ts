import { graphemeDisplayWidth, stringWidth } from "../markdown/width"
import type { InputBuffer } from "../state/types"
import { graphemeSegments, previousGraphemeBoundary } from "../text/graphemes"
import { displayColumnToBufferColumn } from "./buffer"

export interface ComposerVisualRow {
  logicalRow: number
  start: number
  end: number
  text: string
  /** UTF-16 offset inside `text`, or null when the caret is on another row. */
  cursorCol: number | null
  continuation: boolean
}

export interface ComposerViewport {
  rows: ComposerVisualRow[]
  start: number
  totalRows: number
  cursorVisualRow: number
}

// Keep offsets, not a string and a row object for every off-screen row.
// ASCII lines have uniform breaks and need no per-grapheme traversal.
interface WrappedLine {
  starts?: number[]
  count: number
}

function wrapLine(line: string, width: number): WrappedLine {
  if (/^[\x20-\x7e]*$/.test(line)) return { count: Math.max(1, Math.ceil(line.length / width)) }
  const starts = [0]
  let used = 0
  for (const grapheme of graphemeSegments(line)) {
    const cells = Math.max(1, graphemeDisplayWidth(grapheme.segment))
    if (used && used + cells > width) {
      starts.push(grapheme.index)
      used = 0
    }
    used += cells
  }
  return { starts, count: starts.length }
}

interface Layout {
  width: number
  wraps: WrappedLine[]
  firstRows: number[]
  count: number
}

const layouts = new WeakMap<InputBuffer["lines"], Layout>()
// Edits copy the line array. Reuse the untouched lines without retaining drafts.
let previousLines: WeakRef<InputBuffer["lines"]> | undefined

function layoutFor(lines: InputBuffer["lines"], width: number): Layout {
  const cached = layouts.get(lines)
  if (cached?.width === width) return cached
  const previous = previousLines?.deref()
  const prior = previous && layouts.get(previous)
  const firstRows: number[] = []
  let count = 0
  const wraps = lines.map((line, i) => {
    const wrap =
      prior?.width === width && previous?.[i] === line ? prior.wraps[i] : wrapLine(line, width)
    firstRows.push(count)
    count += wrap.count
    return wrap
  })
  const layout = { width, wraps, firstRows, count }
  layouts.set(lines, layout)
  previousLines = new WeakRef(lines)
  return layout
}

/** Largest index whose start is at or before the given offset. */
function rowAt(starts: number[], offset: number): number {
  let low = 0
  let high = starts.length
  while (low + 1 < high) {
    const mid = (low + high) >>> 1
    if (starts[mid] <= offset) low = mid
    else high = mid
  }
  return low
}

export function composerViewport(
  buffer: InputBuffer,
  textColumns: number,
  maxRows: number
): ComposerViewport {
  const width = Math.max(1, Math.floor(textColumns))
  const limit = Math.max(0, Math.floor(maxRows))
  const { lines, cursorRow, cursorCol, wrapEnd } = buffer
  const { wraps, firstRows, count } = layoutFor(lines, width)
  const wrap = wraps[cursorRow]
  let local = wrap.starts
    ? rowAt(wrap.starts, cursorCol)
    : Math.min(wrap.count - 1, Math.floor(cursorCol / width))
  if (wrapEnd?.width === width && wrapEnd.row === cursorRow && wrapEnd.col === cursorCol) local--
  const atEnd = cursorCol === lines[cursorRow].length
  const needsExtra =
    atEnd && stringWidth(lines[cursorRow].slice(wrap.starts?.[local] ?? local * width)) >= width
  const cursorVisualRow = firstRows[cursorRow] + local + Number(needsExtra)
  const totalRows = count + Number(needsExtra)
  if (!limit) return { rows: [], start: cursorVisualRow, totalRows, cursorVisualRow }
  const start = Math.min(
    Math.max(0, totalRows - limit),
    Math.max(0, cursorVisualRow - Math.floor((limit - 1) / 2))
  )
  const rows: ComposerVisualRow[] = []
  for (let i = start; i < Math.min(totalRows, start + limit); i++) {
    if (needsExtra && i === cursorVisualRow) {
      rows.push({
        logicalRow: cursorRow,
        start: cursorCol,
        end: cursorCol,
        text: "",
        cursorCol: 0,
        continuation: true,
      })
      continue
    }
    const index = needsExtra && i > cursorVisualRow ? i - 1 : i
    const logicalRow = rowAt(firstRows, index)
    const row = index - firstRows[logicalRow]
    const line = lines[logicalRow]
    const starts = wraps[logicalRow].starts
    const from = starts ? starts[row] : row * width
    const end = starts ? (starts[row + 1] ?? line.length) : Math.min(from + width, line.length)
    rows.push({
      logicalRow,
      start: from,
      end,
      text: line.slice(from, end),
      cursorCol: i === cursorVisualRow ? cursorCol - from : null,
      continuation: row > 0,
    })
  }
  return { rows, start, totalRows, cursorVisualRow }
}

/**
 * Move the cursor up or down by one VISUAL (soft-wrapped) row at `textColumns`
 * preserving the visual display column. Returns `null` when the cursor is
 * already on the first (for `"up"`) or last (for `"down"`) visual row so the
 * caller can step into composer history instead.
 */
export function moveVisualRow(
  buffer: InputBuffer,
  textColumns: number,
  dir: "up" | "down"
): InputBuffer | null {
  const vp = composerViewport(buffer, textColumns, 3)
  const currentIndex = vp.cursorVisualRow - vp.start
  const targetIndex = currentIndex + (dir === "up" ? -1 : 1)
  if (targetIndex < 0 || targetIndex >= vp.rows.length) return null
  const currentRow = vp.rows[currentIndex]
  const targetRow = vp.rows[targetIndex]
  const visualCol = stringWidth(
    currentRow.text.slice(0, currentRow.cursorCol ?? currentRow.text.length)
  )
  const { lines } = buffer
  const cursorRow = targetRow.logicalRow
  let cursorCol = targetRow.start + displayColumnToBufferColumn(targetRow.text, visualCol)
  if (cursorCol === targetRow.end && targetRow.text) {
    const width = Math.max(1, Math.floor(textColumns))
    // A full row cannot fit the caret after its last glyph. A wide glyph
    // wrapping early leaves a free cell at the same offset as the next start.
    if (stringWidth(targetRow.text) >= width) {
      cursorCol = targetRow.start + previousGraphemeBoundary(targetRow.text, targetRow.text.length)
    } else if (cursorCol < lines[cursorRow].length) {
      return { lines, cursorRow, cursorCol, wrapEnd: { row: cursorRow, col: cursorCol, width } }
    }
  }
  return { lines, cursorRow, cursorCol }
}
