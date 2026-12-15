/**
 * Pure substring matcher over committed transcript cells — the search core for
 * the scrollback "find" overlay (Task 2.3) and `/search`. Given the cell
 * history and a query, it renders each {@link Cell} to plain searchable text
 * and counts one {@link SearchHit} per matching line, in cell order.
 *
 * No Ink, no I/O: each cell kind is flattened to text via {@link cellToText},
 * which mirrors what {@link CellView} renders (reusing {@link summarizeToolCall}
 * and {@link toolDisplayName} for tool cards) so a hit's excerpt reads like the
 * line the user actually sees. The overlay/App wiring lives elsewhere.
 *
 * A transcript of folded tool output can hold millions of matching lines for a
 * one-letter query, so {@link findInCells} does not materialise them. It keeps
 * a per-cell count (cached by cell object and query, so a transcript update
 * rescans only the cells that changed) and builds a hit, excerpt included,
 * only when a caller asks for that index.
 */
import type { Cell, ToolCell } from "../state/types"
import { isDiffTool, summarizeToolCall, toolDisplayName, todoLabel } from "./tools"
import { formatEditDiff } from "../markdown/diff"
import { resultToText } from "./result-render"

/** A single matching line within a committed cell. */
export interface SearchHit {
  /** The {@link Cell.id} the match was found in. */
  cellId: string
  /** The cell's discriminant (`kind`) — lets the overlay label the hit. */
  kind: string
  /** The matching line, trimmed with ellipses when long (see {@link EXCERPT_MAX}). */
  excerpt: string
  /** Zero-based line in the source text (before wrapping and Markdown layout). */
  lineIndex: number
  /** Earlier occurrences in this cell, including repeats on the same line. */
  occurrence?: number
}

/** Max excerpt width before the matched line is trimmed around the hit. */
const EXCERPT_MAX = 120
/** Leading context kept before the match when an excerpt is trimmed. */
const EXCERPT_LEAD = 30

/** The searchable parts of a tool cell, in the order {@link cellToText} joins
 * them: a header line, any diff lines (Edit/Write/apply_patch code, P39), and
 * the result body. Exported so a renderer can turn a hit's line index back
 * into a line of the result body (see `cell-terminal-block`). */
export interface ToolTextParts {
  header: string
  diff?: string
  body?: string
}

export function toolTextParts(cell: ToolCell): ToolTextParts {
  const summary = summarizeToolCall(cell.toolName, cell.input)
  const header = summary
    ? `${toolDisplayName(cell.toolName)} ${summary}`
    : toolDisplayName(cell.toolName)
  const parts: ToolTextParts = { header }
  if (isDiffTool(cell.toolName)) {
    const diff = formatEditDiff(cell.toolName, cell.input)
    if (diff.length > 0) {
      parts.diff = diff
        .filter((l) => l.kind !== "meta")
        .map((l) => `${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}${l.text}`)
        .join("\n")
    }
  }
  const body = resultToText(cell.result)
  if (body) parts.body = body
  return parts
}

/** Flatten a tool cell to its searchable header, diff and result lines. */
function toolToText(cell: ToolCell): string {
  const parts = toolTextParts(cell)
  return [parts.header, parts.diff, parts.body].filter((part) => part !== undefined).join("\n")
}

/**
 * Render a cell to plain text for searching — the union is exhaustively
 * matched on the `kind` discriminant so every cell kind contributes its
 * user-visible content (and only that).
 */
export function cellToText(cell: Cell): string {
  switch (cell.kind) {
    case "user":
      return cell.text
    case "assistant":
      return cell.raw
    case "thinking":
      return cell.text
    case "commentary":
      return cell.text
    case "tool":
      return toolToText(cell)
    case "todo":
      return cell.todos.map(todoLabel).join("\n")
    case "error":
      return cell.message
    case "notice":
      return cell.message
    case "canonical-event":
      return `${cell.title}: ${cell.summary}`
    case "content-part": {
      const part = cell.part
      switch (part.type) {
        case "sources":
          return part.sources
            .map((source) => source.title ?? source.origin ?? source.url ?? source.id)
            .join("\n")
        case "file":
          return [part.name, part.uri, part.preview].filter(Boolean).join("\n")
        case "a2ui":
          return `A2UI surface ${part.surfaceId}\n${part.source}`
        case "artifact-ref":
          return part.title ?? part.artifactId
        case "canvas-ref":
          return part.title ?? part.canvasId
        case "custom":
          return `${part.customType}\n${part.summary}`
      }
    }
    case "bash":
      return cell.output ? `${cell.command}\n${cell.output}` : cell.command
    case "plan":
      return cell.raw
    default:
      return ""
  }
}

/**
 * Build an excerpt for a matched line: when the line fits within
 * {@link EXCERPT_MAX} it is returned verbatim; otherwise it is trimmed to a
 * window around the (case-insensitive) match, with ellipses marking elision.
 */
function makeExcerpt(line: string, hit: number): string {
  if (line.length <= EXCERPT_MAX) return line
  // Keep a little lead context before the match, then a window of EXCERPT_MAX.
  const start = Math.max(0, hit - EXCERPT_LEAD)
  const end = Math.min(line.length, start + EXCERPT_MAX)
  const prefix = start > 0 ? "…" : ""
  const suffix = end < line.length ? "…" : ""
  return `${prefix}${line.slice(start, end)}${suffix}`
}

/** The lowercased search text of each cell, computed once per cell object. The
 * reducer replaces a cell whenever its content changes, so an object never
 * goes stale; entries die with the cells they describe. */
const LOWER_TEXT = new WeakMap<Cell, string>()

function lowerText(cell: Cell): string {
  let lower = LOWER_TEXT.get(cell)
  if (lower === undefined) {
    // Lowercasing never adds or removes a newline, and its context (Greek
    // final sigma) does not cross one, so lines of this string are the
    // lowercased lines of `cellToText(cell)`.
    lower = cellToText(cell).toLowerCase()
    LOWER_TEXT.set(cell, lower)
  }
  return lower
}

/** The number of matching lines in a cell for the most recent query run over
 * it. Re-running the same query after a transcript update (a reply landed)
 * reuses the count of every cell that did not change. */
const LINE_HITS = new WeakMap<Cell, { needle: string; count: number }>()

function lineHitCount(cell: Cell, needle: string): number {
  const cached = LINE_HITS.get(cell)
  if (cached?.needle === needle) return cached.count
  const lower = lowerText(cell)
  let count = 0
  for (let at = lower.indexOf(needle); at !== -1;) {
    count++
    // One hit per line: resume after the end of this line.
    const end = lower.indexOf("\n", at + needle.length)
    at = end === -1 ? -1 : lower.indexOf(needle, end + 1)
  }
  LINE_HITS.set(cell, { needle, count })
  return count
}

/** Reads lines of `text` by increasing index without rescanning from the top. */
function lineReader(text: string): (lineIndex: number) => string {
  let index = 0
  let start = 0
  return (lineIndex) => {
    if (lineIndex < index) {
      index = 0
      start = 0
    }
    for (; index < lineIndex; index++) {
      const end = text.indexOf("\n", start)
      if (end === -1) return ""
      start = end + 1
    }
    const end = text.indexOf("\n", start)
    return end === -1 ? text.slice(start) : text.slice(start, end)
  }
}

/** Walk the line hits of one cell in order, calling `visit` with the line,
 * the column of the first match on it, and the occurrences before it. Stops
 * when `visit` returns true. */
function walkLineHits(
  lower: string,
  needle: string,
  visit: (lineIndex: number, column: number, occurrence: number) => boolean
): void {
  let lineIndex = 0
  let lineStart = 0
  let occurrence = 0
  for (let at = lower.indexOf(needle); at !== -1;) {
    for (let nl = lower.indexOf("\n", lineStart); nl !== -1 && nl < at;) {
      lineIndex++
      lineStart = nl + 1
      nl = lower.indexOf("\n", lineStart)
    }
    const lineEnd = lower.indexOf("\n", at + needle.length)
    if (visit(lineIndex, at - lineStart, occurrence)) return
    const stop = lineEnd === -1 ? lower.length : lineEnd
    for (let p = at; p !== -1 && p < stop; p = lower.indexOf(needle, p + needle.length)) {
      occurrence++
    }
    at = lineEnd === -1 ? -1 : lower.indexOf(needle, lineEnd + 1)
  }
}

/** One cell that holds at least one hit. */
export interface CellMatches {
  cell: Cell
  /** Matching lines in this cell. */
  count: number
  /** Global index of this cell's first hit. */
  first: number
}

/**
 * Every match of one query over one transcript, without materialising the hits.
 * `hitAt` builds (and briefly caches) a hit on demand, so a caller that shows
 * one match at a time — the find bar — pays only for that one.
 */
export interface TranscriptMatches {
  /** The trimmed, lowercased needle (empty when the query was blank). */
  readonly needle: string
  /** Total matching lines across the transcript. */
  readonly total: number
  /** The cells holding hits, in transcript order. */
  readonly cells: readonly CellMatches[]
  /** The hit at a global index, or null outside `[0, total)`. The same index
   * returns the same object while it stays in a small recent-hit cache, so a
   * render and the effect after it agree on identity. */
  hitAt(index: number): SearchHit | null
  /** The global index of an equivalent hit (same cell, line and occurrence),
   * or -1 when this transcript no longer holds it. */
  indexOf(hit: SearchHit): number
  /** Hits `[from, to)`, built on demand — one page of a listing. */
  slice(from: number, to: number): SearchHit[]
}

/** Recently built hits kept per result, so stepping back and forth reuses them. */
const HIT_CACHE_SIZE = 64

const EMPTY_CELLS: readonly CellMatches[] = []

/**
 * Count the matches of `query` (case-insensitive substring, one hit per
 * matching line) over `cells`. An empty or whitespace-only query matches
 * nothing. Only cells whose object or query changed since the last run are
 * scanned.
 */
export function findInCells(cells: readonly Cell[], query: string): TranscriptMatches {
  const needle = query.trim().toLowerCase()
  const matched: CellMatches[] = []
  let total = 0
  // A line never contains a newline, so a needle with one matches nothing.
  if (needle !== "" && !needle.includes("\n")) {
    for (const cell of cells) {
      const count = lineHitCount(cell, needle)
      if (count === 0) continue
      matched.push({ cell, count, first: total })
      total += count
    }
  }
  return createMatches(needle, total, matched.length > 0 ? matched : EMPTY_CELLS)
}

function createMatches(
  needle: string,
  total: number,
  cells: readonly CellMatches[]
): TranscriptMatches {
  const recent = new Map<number, SearchHit>()
  let byId: Map<string, CellMatches> | undefined

  const build = (entry: CellMatches, ordinal: number): SearchHit | null => {
    let hit: SearchHit | null = null
    let seen = 0
    walkLineHits(lowerText(entry.cell), needle, (lineIndex, column, occurrence) => {
      if (seen++ !== ordinal) return false
      hit = {
        cellId: entry.cell.id,
        kind: entry.cell.kind,
        excerpt: makeExcerpt(lineReader(cellToText(entry.cell))(lineIndex), column),
        lineIndex,
        ...(occurrence ? { occurrence } : {}),
      }
      return true
    })
    return hit
  }

  const hitAt = (index: number): SearchHit | null => {
    if (!Number.isInteger(index) || index < 0 || index >= total) return null
    const cachedHit = recent.get(index)
    if (cachedHit) {
      recent.delete(index)
      recent.set(index, cachedHit)
      return cachedHit
    }
    // The cell whose hits cover `index`: last entry with `first <= index`.
    let low = 0
    let high = cells.length - 1
    while (low < high) {
      const mid = (low + high + 1) >>> 1
      if (cells[mid].first <= index) low = mid
      else high = mid - 1
    }
    const entry = cells[low]
    const hit = build(entry, index - entry.first)
    if (!hit) return null
    recent.set(index, hit)
    if (recent.size > HIT_CACHE_SIZE) recent.delete(recent.keys().next().value as number)
    return hit
  }

  const indexOf = (hit: SearchHit): number => {
    byId ??= new Map(cells.map((entry) => [entry.cell.id, entry]))
    const entry = byId.get(hit.cellId)
    if (!entry) return -1
    let found = -1
    let ordinal = 0
    walkLineHits(lowerText(entry.cell), needle, (lineIndex, _column, occurrence) => {
      if (lineIndex === hit.lineIndex && occurrence === (hit.occurrence ?? 0)) {
        found = entry.first + ordinal
        return true
      }
      ordinal++
      return lineIndex > hit.lineIndex
    })
    return found
  }

  const slice = (from: number, to: number): SearchHit[] => {
    const out: SearchHit[] = []
    const start = Math.max(0, Math.floor(from))
    const end = Math.min(total, Math.floor(to))
    // One pass per overlapping cell, not one walk per hit.
    for (const entry of cells) {
      if (entry.first + entry.count <= start) continue
      if (entry.first >= end) break
      const lineOf = lineReader(cellToText(entry.cell))
      let ordinal = 0
      walkLineHits(lowerText(entry.cell), needle, (lineIndex, column, occurrence) => {
        const index = entry.first + ordinal++
        if (index < start) return false
        if (index >= end) return true
        out.push(
          recent.get(index) ?? {
            cellId: entry.cell.id,
            kind: entry.cell.kind,
            excerpt: makeExcerpt(lineOf(lineIndex), column),
            lineIndex,
            ...(occurrence ? { occurrence } : {}),
          }
        )
        return false
      })
    }
    return out
  }

  return { needle, total, cells, hitAt, indexOf, slice }
}

/**
 * Search committed cells for `query` and return up to `limit` hits (all of them
 * by default), in cell order — the listing form of {@link findInCells}.
 *
 * @param cells The committed transcript history.
 * @param query The substring to find.
 * @param limit Stop after this many hits.
 */
export function searchCells(cells: readonly Cell[], query: string, limit = Infinity): SearchHit[] {
  const matches = findInCells(cells, query)
  return matches.slice(0, Math.min(matches.total, limit))
}
