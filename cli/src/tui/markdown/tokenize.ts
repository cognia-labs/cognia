/**
 * Markdown → styled terminal lines.
 *
 * Uses `marked@18`'s lexer to parse CommonMark + GFM, then flattens the
 * block/inline token tree into a flat list of display lines the Ink `Markdown`
 * component renders. Tolerant of the partial markdown produced mid-stream
 * (e.g. an unterminated code fence) — never throws.
 *
 * marked@18 is ESM-only, which Jest's CommonJS loader cannot execute; the root
 * `jest.config.ts` maps `^marked$` to the package's own UMD build so tests run
 * against the real lexer. Two behaviours changed from the marked@4 this module
 * was originally written for, and both are compensated for below:
 *   - token `text` is no longer HTML-escaped, so code spans/blocks must NOT be
 *     entity-decoded (see `codespan` / `code`);
 *   - a heading now emits a trailing `space` token (see `normalizeBlanks`).
 */
import { lexer } from "marked"

import type { MdLine, MdSpan, TableAlign } from "./types"
import { stringWidth } from "./width"
import { sanitizeTerminalText } from "../render/terminal-block"

type InlineToken = {
  type?: string
  text?: string
  raw?: string
  href?: string
  tokens?: InlineToken[]
}

/** A GFM table cell as marked emits it. */
type TableCell = { text?: string; tokens?: InlineToken[] }

type BlockToken = {
  type?: string
  depth?: number
  text?: string
  lang?: string
  ordered?: boolean
  start?: number | "" | string
  tokens?: InlineToken[]
  items?: Array<{
    text?: string
    raw?: string
    tokens?: BlockToken[]
    task?: boolean
    checked?: boolean
  }>
  /** GFM table fields. */
  header?: TableCell[]
  rows?: TableCell[][]
  align?: TableAlign[]
}

/** Walk a table cell into styled spans, falling back to its plain text. */
function cellToSpans(cell: TableCell): MdSpan[] {
  return cell.tokens ? inlineToSpans(cell.tokens) : plainSpans(cell.text ?? "")
}

/** 1→a, 2→b, … 26→z, 27→aa — bijective base-26 for nested ordered markers. */
export function toAlpha(n: number): string {
  let out = ""
  let x = Math.max(1, Math.floor(n))
  while (x > 0) {
    const rem = (x - 1) % 26
    out = String.fromCharCode(97 + rem) + out
    x = Math.floor((x - 1) / 26)
  }
  return out
}

/** Named HTML entities that appear in LLM output and that `marked` may leave
 * escaped in inline tokens. The terminal is not HTML, so we decode them to real
 * characters. */
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  nbsp: " ",
}

/** Decode decimal `&#39;`, hexadecimal `&#x27;`, and named entities. Unknown
 * named entities are left untouched so we don't invent characters. */
export function decodeHtmlEntities(text: string): string {
  const decoded = text.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]*));/g,
    (_, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
      if (dec || hex) {
        const value = dec ? parseInt(dec, 10) : parseInt(hex!, 16)
        if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return "�"
        // Entity decoding must never manufacture terminal controls after input sanitization.
        if (value < 32 || (value >= 127 && value <= 159)) return ""
        return String.fromCodePoint(value)
      }
      return NAMED_ENTITIES[name ?? ""] ?? `&${name};`
    }
  )
  // Marked can decode an entity before handing us its text token. Sanitize
  // that decoded result as well, while keeping ordinary tabs and newlines.
  return decoded.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
}

/** 1→i, 4→iv, 9→ix — lowercase Roman numerals for deeper ordered markers. */
export function toRoman(n: number): string {
  const table: Array<[number, string]> = [
    [1000, "m"],
    [900, "cm"],
    [500, "d"],
    [400, "cd"],
    [100, "c"],
    [90, "xc"],
    [50, "l"],
    [40, "xl"],
    [10, "x"],
    [9, "ix"],
    [5, "v"],
    [4, "iv"],
    [1, "i"],
  ]
  let x = Math.max(1, Math.floor(n))
  let out = ""
  for (const [value, sym] of table) {
    while (x >= value) {
      out += sym
      x -= value
    }
  }
  return out
}

/** The marker for the `n`-th item of an ordered list at nesting `depth`, cycling
 * the numbering scheme by depth the way nested HTML / OpenCode lists do: top
 * level uses decimals (`1.`), the next level letters (`a.`), and deeper levels
 * Roman numerals (`i.`). */
export function orderedMarker(n: number, depth: number): string {
  if (depth <= 0) return `${n}.`
  if (depth === 1) return `${toAlpha(n)}.`
  return `${toRoman(n)}.`
}

interface SpanStyle {
  bold?: boolean
  italic?: boolean
  strike?: boolean
}

const LATEX_SYMBOLS: Record<string, string> = {
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  varepsilon: "ε",
  theta: "θ",
  lambda: "λ",
  mu: "μ",
  pi: "π",
  sigma: "σ",
  tau: "τ",
  phi: "φ",
  omega: "ω",
  Delta: "Δ",
  Sigma: "Σ",
  Omega: "Ω",
  Pi: "Π",
  sum: "∑",
  prod: "∏",
  int: "∫",
  infty: "∞",
  pm: "±",
  mp: "∓",
  times: "×",
  div: "÷",
  cdot: "·",
  le: "≤",
  leq: "≤",
  ge: "≥",
  geq: "≥",
  ne: "≠",
  neq: "≠",
  approx: "≈",
  equiv: "≡",
  to: "→",
  rightarrow: "→",
  leftarrow: "←",
  Rightarrow: "⇒",
  Leftarrow: "⇐",
  Leftrightarrow: "⇔",
  in: "∈",
  notin: "∉",
  subset: "⊂",
  subseteq: "⊆",
  cup: "∪",
  cap: "∩",
  forall: "∀",
  exists: "∃",
  sqrt: "√",
  partial: "∂",
  nabla: "∇",
}

const SUPERSCRIPTS: Record<string, string> = {
  "0": "⁰",
  "1": "¹",
  "2": "²",
  "3": "³",
  "4": "⁴",
  "5": "⁵",
  "6": "⁶",
  "7": "⁷",
  "8": "⁸",
  "9": "⁹",
  n: "ⁿ",
  i: "ⁱ",
  "+": "⁺",
  "-": "⁻",
}

const SUBSCRIPTS: Record<string, string> = {
  "0": "₀",
  "1": "₁",
  "2": "₂",
  "3": "₃",
  "4": "₄",
  "5": "₅",
  "6": "₆",
  "7": "₇",
  "8": "₈",
  "9": "₉",
  i: "ᵢ",
  j: "ⱼ",
  n: "ₙ",
}

function convertLatexMath(expr: string): string {
  return expr
    .replace(/\\([a-zA-Z]+)/g, (full, cmd: string) => LATEX_SYMBOLS[cmd] ?? full)
    .replace(/\^\{([0-9ni+-]+)\}|\^([0-9ni])/g, (full, braced?: string, single?: string) => {
      const chars = braced ?? single ?? ""
      const mapped = [...chars].map((c) => SUPERSCRIPTS[c] ?? "").join("")
      return mapped.length === chars.length ? mapped : full
    })
    .replace(/_\{([0-9ijn]+)\}|_([0-9ijn])/g, (full, braced?: string, single?: string) => {
      const chars = braced ?? single ?? ""
      const mapped = [...chars].map((c) => SUBSCRIPTS[c] ?? "").join("")
      return mapped.length === chars.length ? mapped : full
    })
    .trim()
}

/**
 * Lightweight Unicode degradation for explicit LaTeX math (`$$...$$` and
 * `$...$` containing LaTeX commands/scripts). Leaves plain currency (`$5`) and
 * shell variables (`$HOME`) untouched.
 */
export function renderMathUnicode(text: string): string {
  if (!text.includes("$")) return text
  // Display math: $$ ... $$
  let out = text.replace(/\$\$([^$]+)\$\$/g, (_full, inner: string) => convertLatexMath(inner))
  // Inline math: $...$ that contains a LaTeX macro (\cmd) or super/subscript (^/_).
  out = out.replace(/(?<!\\)\$([^\s$][^$]*?[^\s$]|[^\s$])\$/g, (full, inner: string) =>
    /\\[a-zA-Z]+|\^[0-9ni{]|_[0-9ijn{]/.test(inner) ? convertLatexMath(inner) : full
  )
  return out
}

/** Walk inline tokens into styled spans, carrying nested emphasis. Exported for
 * direct testing of the defensive fallbacks that partial mid-stream tokens hit. */
export function inlineToSpans(tokens: InlineToken[] | undefined, style: SpanStyle = {}): MdSpan[] {
  if (!Array.isArray(tokens)) return []
  const spans: MdSpan[] = []
  for (const t of tokens) {
    switch (t.type) {
      case "strong":
        spans.push(...inlineToSpans(t.tokens, { ...style, bold: true }))
        break
      case "em":
        spans.push(...inlineToSpans(t.tokens, { ...style, italic: true }))
        break
      case "del":
        spans.push(...inlineToSpans(t.tokens, { ...style, strike: true }))
        break
      case "codespan":
        // Code is verbatim — never decoded. marked@18 hands back the source
        // text unescaped, so decoding would turn a literal `&#39;` typed
        // inside backticks into `'`. (marked@4 escaped it to `&amp;#39;`,
        // which is the only reason this branch used to decode.)
        spans.push({ text: t.text ?? "", code: true })
        break
      case "link": {
        const label = t.tokens
          ? inlineToSpans(t.tokens, style)
          : [{ text: decodeHtmlEntities(t.text ?? t.href ?? ""), ...styleFlags(style) }]
        spans.push(...label.map((span) => ({ ...span, link: decodeHtmlEntities(t.href ?? "") })))
        break
      }
      case "image":
        spans.push({
          text: t.text ? `[image: ${decodeHtmlEntities(t.text)}]` : "[image]",
          link: decodeHtmlEntities(t.href ?? ""),
          ...styleFlags(style),
        })
        break
      case "checkbox":
        break
      case "br":
        spans.push({ text: "\n" })
        break
      default:
        spans.push({
          text: renderMathUnicode(decodeHtmlEntities(t.text ?? t.raw ?? "")),
          ...styleFlags(style),
        })
    }
  }
  return spans
}

function styleFlags(style: SpanStyle): SpanStyle {
  const out: SpanStyle = {}
  if (style.bold) out.bold = true
  if (style.italic) out.italic = true
  if (style.strike) out.strike = true
  return out
}

function plainSpans(text: string): MdSpan[] {
  return text.length > 0 ? [{ text: decodeHtmlEntities(text) }] : []
}

/**
 * A fenced block is highlighted in windows: each run of this many lines is
 * highlighted together with up to {@link CODE_HIGHLIGHT_CONTEXT} lines before
 * it, and the window's colours for its own lines are kept. A block of this many
 * lines or fewer is one window, the whole block. The window bounds the work of
 * colouring one line: a block streaming in re-highlights only its last window,
 * and lines in a finished window keep their colours, however long the block
 * grows (B01). A comment, string or docstring that opens more than the context
 * before a window and runs into it is the one construct a window can colour
 * differently from a whole-block pass.
 */
export const CODE_HIGHLIGHT_CHUNK = 128

/** Lines before a window that are highlighted with it, so the lexer has met
 * whatever multi-line construct is open when the window starts. */
export const CODE_HIGHLIGHT_CONTEXT = 64

/** The text a fenced block's `chunk`-th window is highlighted from, and the
 * block line it starts at. */
function highlightWindow(lines: readonly string[], chunk: number): { text: string; start: number } {
  const start = Math.max(0, chunk * CODE_HIGHLIGHT_CHUNK - CODE_HIGHLIGHT_CONTEXT)
  const end = Math.min(lines.length, (chunk + 1) * CODE_HIGHLIGHT_CHUNK)
  return { text: lines.slice(start, end).join("\n"), start }
}

/** A fenced block's language: the first word of its info string. */
function codeLang(token: BlockToken): string | undefined {
  return token.lang?.trim().split(/\s+/)[0] || undefined
}

/** Widest line in display columns, so the renderer can size the frame to the
 * code instead of a fixed width. */
function widestLine(lines: readonly string[]): number {
  return lines.reduce((widest, line) => Math.max(widest, stringWidth(line)), 0)
}

/** Display lines `from` onward of a fenced block whose body is `lines`. The
 * one constructor of code lines, so a block built whole and one built as it
 * streams in are the same lines. */
function codeLines(
  lines: readonly string[],
  lang: string | undefined,
  width: number,
  from: number,
  to = lines.length
): MdLine[] {
  const out: MdLine[] = []
  let chunk = -1
  let window = { text: "", start: 0 }
  for (let i = from; i < to; i++) {
    const at = Math.floor(i / CODE_HIGHLIGHT_CHUNK)
    if (at !== chunk) {
      chunk = at
      window = highlightWindow(lines, at)
    }
    const first = i === 0
    const last = i === lines.length - 1
    out.push({
      kind: "code",
      lang,
      text: lines[i],
      ...(first || last ? { width } : {}),
      highlightText: window.text,
      highlightIndex: i - window.start,
      ...(first ? { first: true } : {}),
      ...(last ? { last: true } : {}),
    })
  }
  return out
}

/** Flatten block tokens into display lines. Exported for direct testing of the
 * defensive branches synthetic/partial token trees exercise. */
export function blocksToLines(tokens: BlockToken[], depth = 0): MdLine[] {
  const out: MdLine[] = []
  blockToLines(tokens, depth, out)
  return out
}

function blockToLines(tokens: BlockToken[], depth: number, out: MdLine[]): void {
  for (const token of tokens) {
    switch (token.type) {
      case "heading":
        out.push({ kind: "heading", level: token.depth ?? 1, spans: inlineToSpans(token.tokens) })
        break
      case "paragraph":
        out.push({ kind: "paragraph", spans: inlineToSpans(token.tokens) })
        break
      case "code": {
        // Verbatim, for the same reason as `codespan` above — a fenced block
        // containing `&amp;` must render those six characters, not `&`.
        const lines = (token.text ?? "").split("\n")
        out.push(...codeLines(lines, codeLang(token), widestLine(lines), 0))
        break
      }
      case "blockquote": {
        const inner: MdLine[] = []
        blockToLines((token.tokens as BlockToken[]) ?? [], depth, inner)
        for (const line of inner) {
          // A blockquote nested inside this one already carries its own depth;
          // bump it so `> >` cascades. Any other inner line is at this quote's
          // outermost level (depth 1).
          if (line.kind === "blockquote") {
            out.push({ ...line, depth: (line.depth ?? 1) + 1 })
          } else {
            out.push({
              kind: "blockquote",
              depth: 1,
              spans: "spans" in line ? line.spans : [],
              ...(line.kind === "paragraph" ? {} : { child: line }),
            })
          }
        }
        break
      }
      case "list": {
        const ordered = Boolean(token.ordered)
        let n = typeof token.start === "number" ? token.start : 1
        for (const item of token.items ?? []) {
          // Ordered markers cycle their scheme by depth (1. → a. → i.); bullets
          // stay a simple dot.
          const marker = ordered ? orderedMarker(n++, depth) : "•"
          // GFM task-list checkbox state (`- [x]` / `- [ ]`); undefined for a
          // plain bullet so the renderer keeps the normal marker.
          const checked = item.task ? Boolean(item.checked) : undefined
          const itemBlocks = (item.tokens as BlockToken[]) ?? []
          // The first text/paragraph block is the item's own line; nested lists
          // recurse one level deeper.
          let placedOwnLine = false
          for (const block of itemBlocks) {
            if (block.type === "checkbox") continue
            if (!placedOwnLine && (block.type === "text" || block.type === "paragraph")) {
              out.push({
                kind: "listitem",
                depth,
                ordered,
                marker,
                ...(checked !== undefined ? { checked } : {}),
                spans: block.tokens ? inlineToSpans(block.tokens) : plainSpans(block.text ?? ""),
              })
              placedOwnLine = true
            } else {
              if (!placedOwnLine) {
                out.push({
                  kind: "listitem",
                  depth,
                  ordered,
                  marker,
                  ...(checked !== undefined ? { checked } : {}),
                  spans: [],
                })
                placedOwnLine = true
              }
              if (block.type === "list") {
                blockToLines([block], depth + 1, out)
              } else {
                const children = blocksToLines([block], depth)
                for (const child of children) {
                  out.push({
                    kind: "indent",
                    columns: (depth + 1) * 2 + stringWidth(marker) + 1,
                    child,
                  })
                }
              }
            }
          }
          if (!placedOwnLine) {
            out.push({
              kind: "listitem",
              depth,
              ordered,
              marker,
              ...(checked !== undefined ? { checked } : {}),
              spans: plainSpans(item.text ?? ""),
            })
          }
        }
        break
      }
      case "table":
        out.push({
          kind: "table",
          header: (token.header ?? []).map(cellToSpans),
          rows: (token.rows ?? []).map((row) => row.map(cellToSpans)),
          align: token.align ?? [],
        })
        break
      case "hr":
        out.push({ kind: "rule" })
        break
      case "space":
        out.push({ kind: "blank" })
        break
      default:
        if (token.text) out.push({ kind: "paragraph", spans: plainSpans(token.text) })
    }
  }
}

/** Shared display header label for a Markdown fenced code block. */
export function codeFenceLabel(lang?: string): string {
  if (lang?.toLowerCase() === "mermaid") return "mermaid (source)"
  return lang || "code"
}

/** The text the lexer sees: terminal controls removed, as for every render. */
const C1_OR_ESC_RE = /[\u001b\u0080-\u009f]/

function endsClean(s: string): boolean {
  if (s.length === 0) return true
  const last = s.charCodeAt(s.length - 1)
  return last !== 0x0d && (last < 0xd800 || last > 0xdbff)
}

function lexerSource(src: string): string {
  const sanitized = sanitizeTerminalText(src)
  return C1_OR_ESC_RE.test(sanitized) ? sanitized.replace(/[\u001b\u0080-\u009f]/g, "") : sanitized
}

export function tokenizeMarkdown(src: string): MdLine[] {
  src = lexerSource(src)
  if (!src) return []
  let tokens: BlockToken[]
  try {
    tokens = lexer(src) as unknown as BlockToken[]
  } catch {
    // Mid-stream markdown can be malformed; degrade to a plain paragraph rather
    // than crash the render.
    return src.split("\n").map((line) => ({ kind: "paragraph", spans: plainSpans(line) }))
  }
  const out: MdLine[] = []
  blockToLines(tokens, 0, out)
  return normalizeBlanks(out)
}

/** Collapse consecutive blank lines and trim a trailing blank so the terminal
 * doesn't waste vertical space on markdown's paragraph-padding tokens. */
function normalizeBlanks(lines: MdLine[]): MdLine[] {
  const filtered: MdLine[] = []
  let lastWasBlank = false
  for (const line of lines) {
    if (line.kind === "blank") {
      // A heading hugs the block beneath it: the blank line separating them in
      // the source is structural, not typographic, and spending a terminal row
      // on it visually detaches a heading from its own content. marked@4 folded
      // that blank into the heading token; marked@18 emits it as a `space`, so
      // the rule is now enforced here instead of inherited from the lexer.
      const afterHeading = filtered[filtered.length - 1]?.kind === "heading"
      if (!lastWasBlank && !afterHeading) filtered.push(line)
      lastWasBlank = true
    } else {
      filtered.push(line)
      lastWasBlank = false
    }
  }
  // Drop a trailing blank line; keep internal blanks between blocks.
  if (filtered[filtered.length - 1]?.kind === "blank") filtered.pop()
  return filtered
}

/** Whether lexed text holds a link reference definition. Definitions resolve
 * reference links in every paragraph, before and after them, so text that
 * holds one is always lexed whole. The lexer records each one it parses, at the
 * top level or inside a quote or list item, with a label over several lines
 * too (A15). */
function definesLinks(tokens: readonly RawToken[]): boolean {
  const links = (tokens as { links?: Record<string, unknown> }).links
  return links !== undefined && Object.keys(links).length > 0
}

/** The list that opens the still-changing tail: every item but the last is
 * final (the next item's marker ended it), so only the last is lexed again. */
interface OpenList {
  /** Source of the final items, newlines included. */
  source: string
  /** Display lines of the final items, objects reused across calls. */
  lines: MdLine[]
  /** Number of the first item; final items are numbered from it. */
  start: number
  /** Final items so far. */
  count: number
  /** A list is loose as a whole: one blank line between any two items makes
   * every item a paragraph, so final items hold only while this agrees. */
  loose: boolean
}

type ListToken = BlockToken & {
  raw?: string
  loose?: boolean
  items: NonNullable<BlockToken["items"]>
}

type RawToken = BlockToken & { raw?: string; codeBlockStyle?: string; loose?: boolean }

/** A block a later blank-line-separated block can still join: a list takes
 * further items after a blank line, an indented code block further indented
 * lines. Every other block is closed by the blank line after it. */
function joinsAcrossBlankLines(token: RawToken): boolean {
  return token.type === "list" || (token.type === "code" && token.codeBlockStyle === "indented")
}

/** A fenced code block whose opening line is complete. Its language is fixed,
 * and every block before it is closed: a fence interrupts a paragraph, ends a
 * list or quote it is not indented into, and is never a lazy continuation. */
function opensFence(token: RawToken | undefined): token is RawToken {
  return token?.type === "code" && token.codeBlockStyle !== "indented" && /\n/.test(token.raw ?? "")
}

/** Offset just past the `count`-th newline of `text` (0 for none). */
function afterNewlines(text: string, count: number): number {
  let at = 0
  for (let seen = 0; seen < count; seen++) at = text.indexOf("\n", at) + 1
  return at
}

/** The fenced block that opens the still-changing tail. Its body lines before
 * the last are final: only a closing fence ends the block, and the lines it
 * would close were lexed already. So only the last line and what follows it
 * are lexed again, and the display lines of every highlight window made of
 * final lines are kept (B01). */
interface OpenFence {
  /** The opening line, newline included. */
  opening: string
  /** Tail text before the last body line: the opening line and the final lines. */
  source: string
  /** Body lines before the last. */
  lines: string[]
  /** Widest of {@link lines} in display columns. */
  widest: number
  /** The frame width the display lines were built with: the widest body line. */
  width: number
  lang: string | undefined
  /** Display lines last built for the block, one per body line. */
  display: MdLine[]
  /** Display lines before this index sit in highlight windows that were made
   * of final lines when they were built, so they never change. */
  settled: number
}

/** Display lines before this index sit in windows made of final lines: every
 * line of the window and its context comes before the block's last line. */
function settledLines(count: number): number {
  return Math.floor(Math.max(0, count - 1) / CODE_HIGHLIGHT_CHUNK) * CODE_HIGHLIGHT_CHUNK
}

/**
 * Markdown tokenizer for one growing streamed answer. It returns exactly the
 * lines {@link tokenizeMarkdown} returns for the same text, but lexes only the
 * part that can still change.
 *
 * A block followed by a blank line and then another block is final: nothing
 * written later can reach back into it (a list or indented code block only
 * once a complete line after the blank shows it ended). Final blocks keep
 * their display lines — the same objects every call, so a memoized renderer
 * skips them — and the lexer sees only the text after them. A list that
 * opens that tail is split further: an item followed by the next item's
 * marker is final too, so a long list being written lexes its last item.
 *
 * A fenced code block that opens the tail is split the same way: its body
 * lines before the last are final, so only the last line and the text after
 * it are lexed again, and the display lines of finished highlight windows are
 * kept (B01). A fence whose opening line is complete also ends the tail before
 * it, blank line or not: nothing after it reaches back past it.
 *
 * Anything this cannot prove final it lexes again: text that is not an
 * extension of the previous text, a link reference definition (it changes
 * links anywhere), a list whose looseness changed.
 */
export class StreamingMarkdownTokenizer {
  private rawSource = ""
  private rawClean = true
  private source = ""
  private lines: MdLine[] = []
  /** Prefix of the text whose blocks are final, and their display lines. */
  private stableSource = ""
  private stableLines: MdLine[] = []
  private open: OpenList | null = null
  private fence: OpenFence | null = null
  /** The token the open fence was continued into this call, its body from the
   * previous last line on, and the block's display lines. */
  private continued: { token: RawToken; rest: string[]; lines: MdLine[] } | null = null
  /** The last text held a link reference definition, so it was lexed whole. */
  private defines = false
  /** Characters handed to the lexer by the last call (render-cost gate). */
  lexedChars = 0

  tokenize(raw: string): MdLine[] {
    if (raw === this.rawSource) {
      this.lexedChars = 0
      return this.lines
    }
    let src: string
    if (
      this.rawClean &&
      this.rawSource.length > 0 &&
      raw.length > this.rawSource.length &&
      raw.startsWith(this.rawSource)
    ) {
      const delta = raw.slice(this.rawSource.length)
      if (!C1_OR_ESC_RE.test(delta)) {
        src = this.source + lexerSource(delta)
        this.rawClean = endsClean(delta)
      } else {
        src = lexerSource(raw)
        this.rawClean = false
      }
    } else {
      src = lexerSource(raw)
      this.rawClean = !C1_OR_ESC_RE.test(raw) && endsClean(raw)
    }
    this.rawSource = raw
    if (src === this.source) {
      this.lexedChars = 0
      return this.lines
    }
    this.source = src
    if (!src.startsWith(this.stableSource) || this.defines) this.reset()
    try {
      this.lines = this.advance(src)
    } catch {
      // Mid-stream markdown can be malformed: fall back to the whole-text path,
      // which degrades the same way it always has.
      this.reset()
      this.lexedChars = src.length
      this.lines = tokenizeMarkdown(src)
    }
    return this.lines
  }

  private reset(): void {
    this.stableSource = ""
    this.stableLines = []
    this.open = null
    this.fence = null
  }

  private advance(src: string): MdLine[] {
    this.continued = null
    if (!src) {
      this.reset()
      this.lexedChars = 0
      return []
    }
    let tail = src.slice(this.stableSource.length)
    let tokens: RawToken[] | null = null
    // The open list continues: lex from its first non-final item. That item
    // opens the text with its own marker, so it lexes as the same list —
    // unless more text turned it into something else (`-` into `---`).
    const open = this.open
    const fence = this.fence
    if (open && tail.startsWith(open.source) && tail.length > open.source.length) {
      const fragment = tail.slice(open.source.length)
      const lexed = lexer(fragment) as unknown as RawToken[]
      const head = lexed[0] as ListToken | undefined
      if (head?.type === "list" && Boolean(head.loose) === open.loose) {
        tokens = lexed
        this.lexedChars = fragment.length
      }
    } else if (fence && tail.startsWith(fence.source) && tail.length > fence.source.length) {
      // The open fence continues: its opening line and the body from its last
      // line on lex as the same block, closed only where a closing fence is.
      const fragment = tail.slice(fence.source.length)
      const lexed = lexer(fence.opening + fragment) as unknown as RawToken[]
      if (opensFence(lexed[0])) {
        tokens = lexed
        this.lexedChars = fence.opening.length + fragment.length
        this.continued = this.continueFence(fence, lexed[0], fragment)
      }
    }
    if (!tokens) {
      this.open = null
      this.fence = null
      tokens = lexer(tail) as unknown as RawToken[]
      this.lexedChars = tail.length
    }
    if (definesLinks(tokens) && (this.stableSource || this.open || this.continued)) {
      // The definition can link text in blocks already final: lex it all.
      this.reset()
      this.defines = true
      return this.advance(src)
    }
    this.defines = definesLinks(tokens)
    tokens = this.absorbFinalItems(tokens)

    // Block-level cut: the longest run of leading tokens that is final. A
    // continued fence's opening line stands for the final body before it.
    const starts: number[] = []
    let offset =
      this.open?.source.length ??
      (this.continued && fence ? fence.source.length - fence.opening.length : 0)
    for (const token of tokens) {
      starts.push(offset)
      offset += token.raw?.length ?? 0
    }
    let cut = 0
    for (let j = tokens.length - 1; j >= 1; j--) {
      if (opensFence(tokens[j])) {
        cut = j
        break
      }
      if (j < 2 || tokens[j - 1].type !== "space") continue
      // A list or indented code block ends once a complete line after the
      // blank does not continue it.
      if (joinsAcrossBlankLines(tokens[j - 2]) && tail.indexOf("\n", starts[j]) === -1) continue
      cut = j
      break
    }
    if (cut > 0) {
      if (this.open) this.stableLines.push(...this.open.lines)
      tokens.slice(0, cut).forEach((token, i) => this.stableLines.push(...this.linesOf(token, i)))
      this.stableSource += tail.slice(0, starts[cut])
      tail = tail.slice(starts[cut])
      this.open = null
      // The new tail may open with a list of its own. The tokens after a cut
      // are what lexing from the cut would produce: nothing before reaches them.
      tokens = this.absorbFinalItems(tokens.slice(cut))
    }
    const fresh: MdLine[] = []
    tokens.forEach((token, i) => fresh.push(...this.linesOf(token, i)))
    this.fence = opensFence(tokens[0]) ? this.fenceAt(tokens[0], fresh) : null
    return normalizeBlanks([...this.stableLines, ...(this.open?.lines ?? []), ...fresh])
  }

  /** Lines of one tail token; the open list's last item is numbered after
   * its final items. */
  private linesOf(token: RawToken, position: number): MdLine[] {
    if (token === this.continued?.token) return this.continued.lines
    const open = this.open
    return blocksToLines([
      position === 0 && open ? { ...token, start: open.start + open.count } : token,
    ])
  }

  /** The display lines of the open fence continued into `token` (lexed from
   * its opening line and the body from its last line on): kept for every line
   * in a highlight window that was final when built, new from there on. */
  private continueFence(
    fence: OpenFence,
    token: RawToken,
    fragment: string
  ): NonNullable<StreamingMarkdownTokenizer["continued"]> {
    const text = token.text ?? ""
    // A closing fence on the fragment's first line ends the body at the final
    // lines, as it does lexed whole (where a body with no line is one empty line).
    const closed = text === "" && !fragment.startsWith("\n") && fence.lines.length > 0
    const rest = closed ? [] : text.split("\n")
    const lines = fence.lines.concat(rest)
    const width = Math.max(fence.widest, widestLine(rest))
    const kept = fence.display.slice(0, Math.min(fence.settled, settledLines(lines.length)))
    // The first line carries the frame width, which a wider line changes.
    if (kept.length > 0 && width !== fence.width)
      kept[0] = codeLines(lines, fence.lang, width, 0, 1)[0]
    return { token, rest, lines: kept.concat(codeLines(lines, fence.lang, width, kept.length)) }
  }

  /** The fence that opens the tail after this call, for the next one to
   * continue. `fresh` starts with its display lines. */
  private fenceAt(token: RawToken, fresh: MdLine[]): OpenFence {
    const previous = this.fence
    if (previous && this.continued && token === this.continued.token) {
      // Continued: `tail` is the body from the previous last line on. The
      // source grows by the lines this call finalized.
      const tail = this.continued.rest
      const count = previous.lines.length + tail.length
      const finalized = tail.slice(0, -1)
      const rest = token.raw!.slice(previous.opening.length)
      previous.source += rest.slice(0, afterNewlines(rest, finalized.length))
      previous.lines.push(...finalized)
      previous.widest = Math.max(previous.widest, widestLine(finalized))
      previous.width = Math.max(previous.widest, widestLine(tail.slice(-1)))
      previous.display = fresh.slice(0, count)
      previous.settled = settledLines(count)
      return previous
    }
    const tail = (token.text ?? "").split("\n")
    const raw = token.raw ?? ""
    const opening = raw.slice(0, raw.indexOf("\n") + 1)
    const lines = tail.slice(0, -1)
    const rest = raw.slice(opening.length)
    const widest = widestLine(lines)
    return {
      opening,
      source: opening + rest.slice(0, afterNewlines(rest, lines.length)),
      lines,
      widest,
      width: Math.max(widest, widestLine(tail.slice(-1))),
      lang: codeLang(token),
      display: fresh.slice(0, tail.length),
      settled: settledLines(tail.length),
    }
  }

  /** When the tokens open with a list of several items, move every item but
   * the last into the open list and return the tokens with only that last
   * item left in the list. */
  private absorbFinalItems(tokens: RawToken[]): RawToken[] {
    const list = tokens[0] as ListToken | undefined
    if (list?.type !== "list" || list.items.length < 2) return tokens
    const open = (this.open ??= {
      source: "",
      lines: [],
      start: typeof list.start === "number" ? list.start : 1,
      count: 0,
      loose: Boolean(list.loose),
    })
    const finals = list.items.slice(0, -1)
    const finalSource = finals.map((item) => item.raw ?? "").join("")
    open.lines.push(...blocksToLines([{ ...list, start: open.start + open.count, items: finals }]))
    open.source += finalSource
    open.count += finals.length
    // The list's source is its items' sources run together, so what remains
    // after the final items is exactly the last item's.
    const last: RawToken = {
      ...list,
      items: list.items.slice(-1),
      raw: (list.raw ?? "").slice(finalSource.length),
    }
    return [last, ...tokens.slice(1)]
  }
}
