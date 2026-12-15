/**
 * Pure substring matcher over committed transcript cells — the search core for
 * the scrollback "find" overlay (Task 2.3). Given the cell history and a query,
 * it renders each {@link Cell} to plain searchable text and returns one
 * {@link SearchHit} per matching line, in cell order.
 *
 * No Ink, no I/O: each cell kind is flattened to text via {@link cellToText},
 * which mirrors what {@link CellView} renders (reusing {@link summarizeToolCall}
 * and {@link toolDisplayName} for tool cards) so a hit's excerpt reads like the
 * line the user actually sees. The overlay/App wiring lives elsewhere.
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

/** Flatten a tool cell to a searchable header line, any diff lines (Edit/Write/
 * apply_patch code, P39), plus its result body. */
function toolToText(cell: ToolCell): string {
  const summary = summarizeToolCall(cell.toolName, cell.input)
  const header = summary
    ? `${toolDisplayName(cell.toolName)} ${summary}`
    : toolDisplayName(cell.toolName)
  const parts = [header]
  if (isDiffTool(cell.toolName)) {
    const diff = formatEditDiff(cell.toolName, cell.input)
    if (diff.length > 0) {
      parts.push(
        diff
          .filter((l) => l.kind !== "meta")
          .map((l) => `${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}${l.text}`)
          .join("\n")
      )
    }
  }
  const body = resultToText(cell.result)
  if (body) parts.push(body)
  return parts.join("\n")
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

/**
 * Search committed cells for `query` (case-insensitive substring) and return one
 * hit per matching line, in cell order. An empty or whitespace-only query yields
 * no hits.
 *
 * @param cells The committed transcript history.
 * @param query The substring to find.
 */
export function searchCells(cells: Cell[], query: string): SearchHit[] {
  const trimmed = query.trim()
  if (trimmed === "") return []
  const lowerQuery = trimmed.toLowerCase()

  const hits: SearchHit[] = []
  for (const cell of cells) {
    const lines = cellToText(cell).split("\n")
    let occurrence = 0
    lines.forEach((line, lineIndex) => {
      const lower = line.toLowerCase()
      const first = lower.indexOf(lowerQuery)
      if (first !== -1) {
        hits.push({
          cellId: cell.id,
          kind: cell.kind,
          excerpt: makeExcerpt(line, first),
          lineIndex,
          ...(occurrence ? { occurrence } : {}),
        })
        for (let at = first; at !== -1; at = lower.indexOf(lowerQuery, at + lowerQuery.length)) {
          occurrence++
        }
      }
    })
  }
  return hits
}
