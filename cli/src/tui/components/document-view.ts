/**
 * Pure helpers for the scrollable {@link DocumentViewer} pager — line
 * preparation, scroll clamping, windowing, and the position label. Kept Ink-free
 * so the scroll math is unit-tested without rendering.
 */
import { highlightCode } from "../markdown/highlight"
import { tokenizeMarkdown } from "../markdown/tokenize"
import type { MdLine } from "../markdown/types"
import { ansiToSpans } from "../render/ansi-spans"
import { markdownLineSpans } from "../render/cell-terminal-block"
import {
  sanitizeTerminalText,
  wrapTerminalSpans,
  type TerminalLine,
  type TerminalSpan,
} from "../render/terminal-block"
import type { DocumentFormat } from "../state/types"
import {
  preparePatchLines,
  type PreparedPatch,
  type PatchLayout,
  type PatchSectionInput,
} from "./patch-view"
import { clampTop, maxScroll as maxScrollOffset } from "./scroll-view-state"
import type { ThemePalette } from "../theme/palette"
import { measurePhase } from "../runtime/render-diagnostics"

/** Markdown bodies tokenize to structured lines; text bodies stay as strings. */
export type PreparedLines =
  | { kind: "markdown"; lines: MdLine[] }
  | { kind: "text"; lines: string[] }
  // Diff bodies arrive pre-rendered as styled, width-fitted rows (the renderer
  // owns gutters, wrapping and split layout); `hunkRows` powers [/] navigation.
  | ({ kind: "diff" } & PreparedPatch)

/** Extra inputs the `diff` format needs that the text/markdown formats don't. */
export interface DiffDocumentOptions {
  /** Labelled patch bodies; defaults to a single unlabelled `body` section. */
  sections?: PatchSectionInput[]
  layout?: PatchLayout
  /** Cells available inside the viewer chrome (gutter + wrap math needs it). */
  width?: number
  palette?: ThemePalette
  translate?: (key: string, params?: Record<string, string | number>) => string
}

/**
 * Turn a raw document body into renderable lines. `markdown` runs the markdown
 * tokenizer; `text` is highlighted as a whole (so multi-line constructs colour
 * correctly) then split — highlight.js closes its spans at line boundaries, so
 * each split line is self-contained ANSI. `diff` parses the patch into
 * hunks/rows and renders numbered, word-highlighted terminal lines.
 */
export function prepareDocumentLines(
  body: string,
  format: DocumentFormat,
  lang?: string,
  panelTitle?: string,
  diff?: DiffDocumentOptions
): PreparedLines {
  if (format === "diff") {
    const prepared = preparePatchLines(diff?.sections?.length ? diff.sections : [{ body }], {
      width: diff?.width ?? 76,
      layout: diff?.layout ?? "unified",
      lang,
      palette: diff?.palette,
      translate: diff?.translate ?? ((key) => key),
    })
    return { kind: "diff", ...prepared }
  }
  if (format === "markdown") {
    const lines = measurePhase("markdown", () => tokenizeMarkdown(body))
    // The panel already labels the document. Only elide its matching opening
    // heading, never a later section, distinct title, or link with its own target.
    // Work on parsed spans so emphasis, inline code, and Setext headings compare
    // by visible text; the original body remains intact for copy/export.
    const first = lines.findIndex((line) => line.kind !== "blank")
    const heading = lines[first]
    const normalize = (text: string) => text.trim().replace(/\s+/g, " ")
    if (
      panelTitle &&
      heading?.kind === "heading" &&
      !heading.spans.some((span) => span.link) &&
      normalize(heading.spans.map((span) => span.text).join("")) === normalize(panelTitle)
    ) {
      let start = first + 1
      while (lines[start]?.kind === "blank") start++
      return { kind: "markdown", lines: lines.slice(start) }
    }
    return { kind: "markdown", lines }
  }
  const rendered = lang ? highlightCode(body, lang) : body
  // Drop a single trailing newline so the viewer doesn't show a blank tail row.
  const trimmed = rendered.endsWith("\n") ? rendered.slice(0, -1) : rendered
  return { kind: "text", lines: trimmed.split("\n") }
}

/** Convert prepared document lines into wrapped {@link TerminalLine}s shared by
 * `DocumentViewer` and `ConfirmOverlay`. */
export function renderPreparedDocumentLines(
  prepared: PreparedLines,
  opts: { width: number; palette?: ThemePalette; hyperlinks?: boolean }
): TerminalLine[] {
  return layoutDocument(prepared, opts).lines
}

/** Index visible source lines before wrapping. Word wrap can discard spaces,
 * so concatenating the rendered rows would change the searchable text. */
export function layoutDocument(
  prepared: PreparedLines,
  opts: { width: number; palette?: ThemePalette; hyperlinks?: boolean }
): Pick<PreparedPatch, "lines" | "logicalRows"> {
  if (prepared.kind === "diff") return prepared
  const lines: TerminalLine[] = []
  const logicalRows: PreparedPatch["logicalRows"] = []
  const emit = (spans: TerminalSpan[]) => {
    const text = spans.map((span) => span.text).join("")
    const rows = wrapTerminalSpans(spans, opts.width)
    const anchor: PreparedPatch["logicalRows"][number] = { text, line: lines.length }
    if (rows.length > 1) {
      const wraps: number[] = []
      let offset = rows[0].plain.length
      let lowerOffset = rows[0].plain.toLowerCase().length
      for (let i = 1; i < rows.length; i++) {
        const start = text.indexOf(rows[i].plain, offset)
        lowerOffset += start - offset // only discarded spaces
        wraps.push(lowerOffset)
        offset = start + rows[i].plain.length
        lowerOffset += rows[i].plain.toLowerCase().length
      }
      anchor.wraps = wraps
    }
    logicalRows.push(anchor)
    for (const row of rows) lines.push(row)
  }
  for (const line of prepared.lines) {
    const spans =
      typeof line === "string"
        ? ansiToSpans(line, "plain")
        : markdownLineSpans(line, true, opts.palette, opts.width, opts.hyperlinks ?? false)
    let physical: TerminalSpan[] = []
    for (const span of spans) {
      const parts = sanitizeTerminalText(span.text).split("\n")
      for (let i = 0; i < parts.length; i++) {
        if (i > 0) {
          emit(physical)
          physical = []
        }
        if (parts[i]) physical.push({ ...span, text: parts[i] })
      }
    }
    emit(physical)
  }
  if (!prepared.lines.length) emit([])
  return { lines, logicalRows }
}

/** Number of rendered lines, for scroll math. */
export function lineCount(prepared: PreparedLines): number {
  return prepared.lines.length
}

/** Largest valid scroll offset for `total` lines in a `viewport`-row window. */
export function maxScroll(total: number, viewport: number): number {
  return maxScrollOffset(total, Math.max(1, viewport))
}

/** Clamp a desired scroll offset into `[0, maxScroll]`. */
export function clampScroll(scroll: number, total: number, viewport: number): number {
  return clampTop(scroll, total, Math.max(1, viewport))
}

/**
 * A compact position indicator for the viewer footer, e.g. `1–20 / 153` or
 * `all` when the whole document fits the viewport.
 */
export function positionLabel(scroll: number, viewport: number, total: number): string {
  if (total === 0) return "empty"
  const win = Math.max(1, viewport)
  if (total <= win) return "all"
  const start = clampScroll(scroll, total, win)
  const end = Math.min(total, start + win)
  return `${start + 1}–${end} / ${total}`
}

/** Keep the visible text anchored across revisions; use the nearest matching row
 * when repeated text occurs, and clamp when the old anchor was removed. Width
 * changes preserve the character offset when the rendered text is unchanged. */
export function relocateDocumentScroll(
  previous: readonly string[],
  next: readonly string[],
  scroll: number,
  viewport: number
): number {
  const oldStart = clampScroll(scroll, previous.length, 1)
  if (oldStart === 0) return 0
  if (previous.join("") === next.join("")) {
    let offset = previous.slice(0, oldStart).join("").length
    let row = 0
    while (row < next.length - 1 && offset >= next[row].length) {
      offset -= next[row].length
      row++
    }
    return clampScroll(row, next.length, viewport)
  }
  const anchor = previous[oldStart]
  let target = -1
  if (anchor?.trim()) {
    next.forEach((line, i) => {
      if (line === anchor && (target < 0 || Math.abs(i - oldStart) < Math.abs(target - oldStart))) {
        target = i
      }
    })
  }
  return clampScroll(target < 0 ? oldStart : target, next.length, viewport)
}
