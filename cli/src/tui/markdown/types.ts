/**
 * Type-only shapes for the terminal markdown renderer (tokenizer → styled lines)
 * and diff/highlight helpers. Excluded from coverage (TS strips at runtime).
 */

/** An inline run of text with terminal styling. */
export interface MdSpan {
  text: string
  bold?: boolean
  italic?: boolean
  code?: boolean
  strike?: boolean
  /** Link target, when this span is a hyperlink label. */
  link?: string
}

/** Per-column text alignment of a GFM table. */
export type TableAlign = "left" | "right" | "center" | null

export type MdLine =
  | { kind: "heading"; level: number; spans: MdSpan[] }
  | { kind: "paragraph"; spans: MdSpan[] }
  // One physical line of a fenced code block. `first`/`last` flag the block's
  // boundary lines so the renderer can draw a framed top rule (with the language
  // label) and a closing rule around the highlighted body. `width`, on those two
  // lines only, is the block's widest line (display columns) so the frame can be
  // sized to its content; the lines between never depend on it.
  // `highlightText` + `highlightIndex` highlight the line in context (P19) so
  // multi-line comments, template strings and docstrings keep lexer state: the
  // text is the line's highlight window (see `CODE_HIGHLIGHT_CHUNK` in
  // tokenize.ts), shared by every line of that window.
  | {
      kind: "code"
      lang?: string
      text: string
      first?: boolean
      last?: boolean
      width?: number
      highlightText: string
      highlightIndex: number
    }
  // A blockquote line. `depth` is the nesting level (1 = outermost) so the
  // renderer can cascade the `│ ` gutter for `> >` quotes.
  | { kind: "blockquote"; spans: MdSpan[]; depth?: number; child?: MdLine }
  | { kind: "indent"; columns: number; child: MdLine }
  | {
      kind: "listitem"
      depth: number
      ordered: boolean
      marker: string
      spans: MdSpan[]
      /** GFM task-list state: `true`/`false` for a checkbox item, omitted otherwise. */
      checked?: boolean
    }
  | { kind: "rule" }
  | { kind: "blank" }
  // A whole GFM table: header cells + body rows (each cell a span run). Rendered
  // as one unit so column widths can be computed across all rows.
  | { kind: "table"; header: MdSpan[][]; rows: MdSpan[][][]; align: TableAlign[] }

/** A syntax-highlighted segment: text plus an optional terminal color name. */
export interface HiSegment {
  text: string
  color?: string
}

/** A changed-token range inside an add/del line. `hot` marks the edited part. */
export interface PatchSegment {
  text: string
  hot?: boolean
}

/** A line of a rendered file diff. */
export interface DiffLine {
  kind: "add" | "del" | "context" | "meta"
  text: string
  /** 1-based line number on the old (deleted) side, when applicable. */
  oldNo?: number
  /** 1-based line number on the new (added) side, when applicable. */
  newNo?: number
  /** Intra-line changed-token segments (from `diff-engine.ts` LCS word diff). */
  segments?: PatchSegment[]
  whitespaceOnly?: boolean
  moved?: "from" | "to"
  /** Corresponding line in the opposite side for an exact moved block. */
  moveLine?: number
}
