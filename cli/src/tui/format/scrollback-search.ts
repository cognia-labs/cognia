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

// Cells are immutable. Lowercase once across queries and lazily retain
// the original for excerpts (formatting long tool results is expensive).
interface SearchText {
  lower: string
  source?: string
  expanded: boolean
}

const TEXT = new WeakMap<Cell, SearchText>()
function textFor(cell: Cell): SearchText {
  const prior = TEXT.get(cell)
  if (prior) return prior
  const source = cellToText(cell)
  const lower = source.toLowerCase()
  const expanded = source.length !== lower.length
  const result = { lower, expanded, source: expanded ? source : undefined }
  TEXT.set(cell, result)
  return result
}

function excerpt(cell: Cell, start: number, column: number): string {
  const text = textFor(cell)
  const source = (text.source ??= cellToText(cell))
  const end = source.indexOf("\n", start)
  return makeExcerpt(source.slice(start, end === -1 ? undefined : end), column)
}

interface Checkpoint {
  lineIndex: number
  lineStart: number
  sourceStart: number
  occurrence: number
  ordinal: number
}

// Keep one position per block, not a SearchHit or an excerpt per matching line.
const STRIDE = 256
interface HitIndex {
  count: number
  checkpoints?: Checkpoint[]
}
const LINE_HITS = new WeakMap<Cell, HitIndex & { needle: string }>()

function indexLines(cell: Cell, needle: string): HitIndex {
  const cached = LINE_HITS.get(cell)
  if (cached?.needle === needle) return cached
  const result: HitIndex & { needle: string } = { count: 0, needle }
  walkLineHits(
    cell,
    needle,
    undefined,
    (lineIndex, _column, occurrence, lineStart, sourceStart) => {
      const ordinal = result.count++
      if (ordinal && ordinal % STRIDE === 0) {
        result.checkpoints ??= []
        result.checkpoints.push({ lineIndex, lineStart, sourceStart, occurrence, ordinal })
      }
      return false
    }
  )
  LINE_HITS.set(cell, result)
  return result
}

function beforeLine(rows: Checkpoint[] | undefined, lineIndex: number): Checkpoint | undefined {
  if (!rows) return
  let low = 0
  let high = rows.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (rows[mid].lineIndex <= lineIndex) low = mid + 1
    else high = mid
  }
  return rows[low - 1]
}

/** Resume from the nearest indexed hit, keeping source and folded offsets
 * separate when case conversion changes the length of a line (e.g. İ). */
function walkLineHits(
  cell: Cell,
  needle: string,
  from: Checkpoint | undefined,
  visit: (
    lineIndex: number,
    column: number,
    occurrence: number,
    lineStart: number,
    sourceStart: number
  ) => boolean
): void {
  const { lower, expanded, source } = textFor(cell)
  let lineIndex = from?.lineIndex ?? 0
  let lineStart = from?.lineStart ?? 0
  let sourceStart = from?.sourceStart ?? 0
  let occurrence = from?.occurrence ?? 0
  let at = lower.indexOf(needle, lineStart)
  while (at !== -1) {
    let end = lower.indexOf("\n", lineStart)
    while (end !== -1 && end < at) {
      lineIndex++
      lineStart = end + 1
      sourceStart = expanded ? source!.indexOf("\n", sourceStart) + 1 : lineStart
      end = lower.indexOf("\n", lineStart)
    }
    if (visit(lineIndex, at - lineStart, occurrence, lineStart, sourceStart)) return
    do {
      occurrence++
      at = lower.indexOf(needle, at + needle.length)
    } while (at !== -1 && (end === -1 || at < end))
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

type IndexedCell = CellMatches & HitIndex

const EMPTY_CELLS: readonly IndexedCell[] = []

/**
 * Count the matches of `query` (case-insensitive substring, one hit per
 * matching line) over `cells`. An empty or whitespace-only query matches
 * nothing. Only cells whose object or query changed since the last run are
 * scanned.
 */
export function findInCells(cells: readonly Cell[], query: string): TranscriptMatches {
  const needle = query.trim().toLowerCase()
  const matched: IndexedCell[] = []
  let total = 0
  // A line never contains a newline, so a needle with one matches nothing.
  if (needle !== "" && !needle.includes("\n")) {
    for (const cell of cells) {
      const { count, checkpoints } = indexLines(cell, needle)
      if (count === 0) continue
      matched.push({ cell, count, first: total, ...(checkpoints && { checkpoints }) })
      total += count
    }
  }
  return createMatches(needle, total, matched.length > 0 ? matched : EMPTY_CELLS)
}

function createMatches(
  needle: string,
  total: number,
  cells: readonly IndexedCell[]
): TranscriptMatches {
  const recent = new Map<number, SearchHit>()
  let byId: Map<string, IndexedCell> | undefined

  const build = (entry: IndexedCell, ordinal: number): SearchHit | null => {
    let hit: SearchHit | null = null
    const from = entry.checkpoints?.[Math.floor(ordinal / STRIDE) - 1]
    let seen = from?.ordinal ?? 0
    walkLineHits(entry.cell, needle, from, (lineIndex, column, occurrence, _start, sourceStart) => {
      if (seen++ !== ordinal) return false
      hit = {
        cellId: entry.cell.id,
        kind: entry.cell.kind,
        excerpt: excerpt(entry.cell, sourceStart, column),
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
    const from = beforeLine(entry.checkpoints, hit.lineIndex)
    let ordinal = from?.ordinal ?? 0
    walkLineHits(entry.cell, needle, from, (lineIndex, _column, occurrence) => {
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
      const base = entry.checkpoints?.[Math.floor((start - entry.first) / STRIDE) - 1]
      let ordinal = base?.ordinal ?? 0
      walkLineHits(
        entry.cell,
        needle,
        base,
        (lineIndex, column, occurrence, _start, sourceStart) => {
          const index = entry.first + ordinal++
          if (index < start) return false
          if (index >= end) return true
          out.push(
            recent.get(index) ?? {
              cellId: entry.cell.id,
              kind: entry.cell.kind,
              excerpt: excerpt(entry.cell, sourceStart, column),
              lineIndex,
              ...(occurrence ? { occurrence } : {}),
            }
          )
          return false
        }
      )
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
