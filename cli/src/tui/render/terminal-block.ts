import { ANSI_ESCAPE_SEQUENCE, graphemeDisplayWidth as graphemeWidth } from "../markdown/width"
import { graphemeSegments } from "../text/graphemes"

export type TerminalStyle = "plain" | "muted" | "accent" | "success" | "warning" | "danger" | "code"

export interface TerminalSpan {
  text: string
  style: TerminalStyle
  /** An explicit colour that wins over `style`, for runs whose colour comes from
   * a syntax highlighter rather than from the theme's semantic tokens. */
  color?: string
  /** An explicit background colour (Ink `backgroundColor`), for the few rows —
   * like tinted diff lines — where a background is the actual signal. */
  background?: string
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strikethrough?: boolean
  /** Safe hyperlink target rendered as an OSC-8 link at paint time. */
  href?: string
  /** True only for trusted builder-constructed local URIs (`file://` / `vscode://`),
   * never for untrusted Markdown or model text. */
  trustedHref?: boolean
  /** Local user attachment represented by this visible run. */
  attachmentPath?: string
  /** Internal anchor tag resolved into `TerminalBlock.images` after wrapping. */
  imageAnchor?: Omit<TerminalImagePlacement, "startRow">
  /** Internal tag on the first span of a revealed find match's source line,
   * resolved into `TerminalBlock.revealRow` after wrapping. */
  revealAnchor?: true
}

/** One inline terminal image reserved inside a {@link TerminalBlock}'s rows. */
export interface TerminalImagePlacement {
  /** Deterministic positive 31-bit integer id for Kitty graphics (`i=<id>`). */
  id: number
  /** 0-based line index inside `block.lines` where the reserved image canvas starts. */
  startRow: number
  /** Number of terminal rows reserved in `block.lines` for this image. */
  rows: number
  /** Width in terminal columns reserved starting at `colOffset`. */
  cols: number
  /** 0-based column offset inside the block where the image starts (e.g. `  │ ` = 4). */
  colOffset: number
  /** Base64 image payload (no data-URI prefix). */
  data: string
  /** MIME type, e.g. `image/png`. */
  mediaType: string
  /** Decoded byte length. */
  bytes: number
  /** Display name embedded in iTerm2 escapes. */
  name: string
}

export interface TerminalLine {
  spans: TerminalSpan[]
  plain: string
}

/** Width-dependent, renderer-independent transcript unit. */
export interface TerminalBlock {
  id: string
  lines: TerminalLine[]
  plainText: string
  rowCount: number
  target?: string
  /** Inline graphics placements anchored to exact reserved rows inside `lines`. */
  images?: TerminalImagePlacement[]
  /** The row where the revealed find match's source line starts, when the block
   * shows only part of its text (a tool card's window around the match). */
  revealRow?: number
}

const ANSI_SEQUENCE = new RegExp(ANSI_ESCAPE_SEQUENCE.source, "g")
const C0 = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
const NEEDS_SANITIZE_RE = /[\u0000-\u0009\u000b-\u001f\u007f]/

/** Remove every terminal control sequence from untrusted model/tool text. */
export function sanitizeTerminalText(text: string): string {
  // Fast path: clean text without ANSI escapes, CR, tabs, or C0 controls
  // returns untouched with zero allocations (saves 3–4 regex passes per span).
  if (!NEEDS_SANITIZE_RE.test(text)) return text
  return text
    .replace(ANSI_SEQUENCE, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "    ")
    .replace(C0, "")
}

// Printable ASCII and basic Han have one scalar per grapheme. Keep whole
// strings with combining marks, emoji or other scripts on the Unicode path.
function graphemes(text: string): string | string[] {
  if (/^[\x20-\x7e\u4e00-\u9fff]*$/.test(text)) return text
  return graphemeSegments(text).map((item) => item.segment)
}

/** Display width after control sequences are removed, measured by grapheme. */
export function terminalStringWidth(text: string): number {
  let width = 0
  for (const item of graphemes(sanitizeTerminalText(text))) width += graphemeWidth(item)
  return width
}

/** Hard-wrap sanitized text at exact terminal-cell boundaries. */
export function wrapTerminalText(text: string, width: number): string[] {
  const columns = Math.max(1, Math.floor(width))
  const source = sanitizeTerminalText(text)
  const output: string[] = []
  for (const physical of source.split("\n")) {
    let line = ""
    let used = 0
    for (const grapheme of graphemes(physical)) {
      const cellWidth = graphemeWidth(grapheme)
      if (line && used + cellWidth > columns) {
        output.push(line)
        line = ""
        used = 0
      }
      // A single unusual grapheme wider than the viewport still occupies one
      // physical row; never emit a phantom empty row before it.
      line += grapheme
      used += cellWidth
    }
    output.push(line)
  }
  return output.length > 0 ? output : [""]
}

/**
 * Hard-wrap a styled run at exact terminal-cell boundaries, preserving each
 * span's style across the wrap. The same grapheme accounting as
 * {@link wrapTerminalText}, but a physical row can now carry several styles, so
 * a tool header can tint its status glyph, its name and its result chip
 * differently while the row-count math stays identical.
 *
 * Newlines inside a span's text break the row exactly as they do in plain text.
 * Adjacent graphemes sharing a style are re-joined into one span, so a row is
 * never fragmented per character.
 */
export interface WrapTerminalSpansOptions {
  /** Force exact character-cell hard-wrapping (e.g. for preformatted code/diffs). */
  hard?: boolean
}

interface StyledGrapheme {
  grapheme: string
  width: number
  source: TerminalSpan
}

interface WrapToken {
  kind: "space" | "word" | "cjk"
  items: StyledGrapheme[]
  width: number
}

function tokenizePhysicalLine(items: StyledGrapheme[]): WrapToken[] {
  const tokens: WrapToken[] = []
  let i = 0
  while (i < items.length) {
    const item = items[i]
    // Keep a single attachment badge (e.g. `[Image 1]`) atomic when it fits on a row.
    if (item.source.attachmentPath) {
      const target = item.source.attachmentPath
      const group: StyledGrapheme[] = []
      let width = 0
      while (i < items.length && items[i].source.attachmentPath === target) {
        group.push(items[i])
        width += items[i].width
        i++
      }
      tokens.push({ kind: "word", items: group, width })
      continue
    }
    if (item.grapheme === " ") {
      const group: StyledGrapheme[] = []
      let width = 0
      while (i < items.length && !items[i].source.attachmentPath && items[i].grapheme === " ") {
        group.push(items[i])
        width += items[i].width
        i++
      }
      tokens.push({ kind: "space", items: group, width })
      continue
    }
    if (item.width >= 2) {
      tokens.push({ kind: "cjk", items: [item], width: item.width })
      i++
      continue
    }
    const group: StyledGrapheme[] = []
    let width = 0
    while (
      i < items.length &&
      !items[i].source.attachmentPath &&
      items[i].grapheme !== " " &&
      items[i].width < 2
    ) {
      const g = items[i]
      group.push(g)
      width += g.width
      i++
      // Allow a clean break after `/` or `-` inside long paths / hyphenated words.
      if (
        (g.grapheme === "/" || g.grapheme === "-") &&
        i < items.length &&
        items[i].grapheme !== " "
      ) {
        break
      }
    }
    tokens.push({ kind: "word", items: group, width })
  }
  return tokens
}

/**
 * Wrap a styled run to `width` terminal cells, preserving each span's style
 * across the wrap. By default wraps at word / CJK / path-separator boundaries
 * (UAX #14 style) and falls back to grapheme-level breaks only when a single
 * token exceeds `width`. Pass `{ hard: true }` for preformatted code/diff
 * lines where exact cell-boundary wrapping is required.
 */
export function wrapTerminalSpans(
  spans: TerminalSpan[],
  width: number,
  options?: WrapTerminalSpansOptions
): TerminalLine[] {
  const columns = Math.max(1, Math.floor(width))
  const hard = options?.hard === true
  const lines: TerminalLine[] = []
  let current: TerminalSpan[] = []
  let used = 0

  const push = () => {
    lines.push({ spans: current, plain: current.map((span) => span.text).join("") })
    current = []
    used = 0
  }
  const append = (grapheme: string, source: TerminalSpan) => {
    const last = current[current.length - 1]
    if (last && sameStyle(last, source)) last.text += grapheme
    else current.push({ ...source, text: grapheme })
  }

  if (hard) {
    for (const span of spans) {
      const text = sanitizeTerminalText(span.text)
      const physicals = text.split("\n")
      physicals.forEach((physical, index) => {
        if (index > 0) push()
        if (/^[\x20-\x7e]*$/.test(physical)) {
          for (let start = 0; start < physical.length;) {
            if (used >= columns) push()
            const part = physical.slice(start, start + columns - used)
            append(part, span)
            start += part.length
            used += part.length
          }
          return
        }
        for (const grapheme of graphemes(physical)) {
          const cellWidth = graphemeWidth(grapheme)
          if (used > 0 && used + cellWidth > columns) push()
          append(grapheme, span)
          used += cellWidth
        }
      })
    }
    push()
    return lines
  }

  // Split the styled stream into physical lines at `\n`, then word-wrap each.
  const physicalLines: StyledGrapheme[][] = [[]]
  for (const span of spans) {
    const text = sanitizeTerminalText(span.text)
    const parts = text.split("\n")
    parts.forEach((part, index) => {
      if (index > 0) physicalLines.push([])
      if (!part) return
      const target = physicalLines[physicalLines.length - 1]
      for (const grapheme of graphemes(part)) {
        target.push({ grapheme, width: graphemeWidth(grapheme), source: span })
      }
    })
  }

  const emitHard = (items: StyledGrapheme[]) => {
    for (const item of items) {
      if (used > 0 && used + item.width > columns) push()
      append(item.grapheme, item.source)
      used += item.width
    }
  }

  const emitItems = (items: StyledGrapheme[], totalWidth: number) => {
    for (const item of items) append(item.grapheme, item.source)
    used += totalWidth
  }

  physicalLines.forEach((items, physIndex) => {
    if (physIndex > 0) push()
    if (items.length === 0) return
    const tokens = tokenizePhysicalLine(items)
    let pendingSpaces: WrapToken[] = []
    let pendingWidth = 0
    let firstRowOfPhysical = true
    let hasNonSpaceOnRow = false

    const flushSpaces = () => {
      for (const space of pendingSpaces) emitItems(space.items, space.width)
      pendingSpaces = []
      pendingWidth = 0
    }
    const clearSpaces = () => {
      pendingSpaces = []
      pendingWidth = 0
    }
    const wrapPush = () => {
      clearSpaces()
      push()
      firstRowOfPhysical = false
      hasNonSpaceOnRow = false
    }

    for (const token of tokens) {
      if (token.kind === "space") {
        if (used === 0 && firstRowOfPhysical) {
          // Preserve leading indentation of a physical line.
          if (token.width <= columns) emitItems(token.items, token.width)
          else emitHard(token.items)
        } else if (used > 0) {
          pendingSpaces.push(token)
          pendingWidth += token.width
        }
        continue
      }

      if (used === 0) {
        hasNonSpaceOnRow = true
        if (token.width <= columns) emitItems(token.items, token.width)
        else emitHard(token.items)
        continue
      }

      if (used + pendingWidth + token.width <= columns) {
        flushSpaces()
        hasNonSpaceOnRow = true
        emitItems(token.items, token.width)
        continue
      }

      // Does not fit on the current row. Only break to a new row if non-space
      // content was already emitted on this row — never leave a blank/indent-only
      // orphan row ahead of the first word on a line.
      if (token.width <= columns && hasNonSpaceOnRow) {
        wrapPush()
        hasNonSpaceOnRow = true
        emitItems(token.items, token.width)
      } else {
        // Oversized token or first word after leading indent: start on a fresh
        // row only if a word break preceded it, else hard-wrap in place.
        if (pendingWidth > 0 && hasNonSpaceOnRow) wrapPush()
        else clearSpaces()
        hasNonSpaceOnRow = true
        emitHard(token.items)
      }
    }

    // Preserve explicit trailing spaces on a line if they fit without wrapping.
    if (pendingWidth > 0 && used + pendingWidth <= columns) {
      flushSpaces()
    }
  })

  push()
  return lines
}

/** Two spans render identically when their style and text decorations match. */
function sameStyle(a: TerminalSpan, b: TerminalSpan): boolean {
  return (
    a.style === b.style &&
    a.color === b.color &&
    a.background === b.background &&
    a.attachmentPath === b.attachmentPath &&
    a.href === b.href &&
    Boolean(a.trustedHref) === Boolean(b.trustedHref) &&
    a.imageAnchor === b.imageAnchor &&
    a.revealAnchor === b.revealAnchor &&
    Boolean(a.bold) === Boolean(b.bold) &&
    Boolean(a.italic) === Boolean(b.italic) &&
    Boolean(a.underline) === Boolean(b.underline) &&
    Boolean(a.strikethrough) === Boolean(b.strikethrough)
  )
}

/**
 * Clip a styled run to `width` terminal cells without splitting a grapheme.
 * Returns the (possibly shortened) span list plus whether anything was cut —
 * callers that fill the freed cell with an ellipsis need the flag. Span order
 * and styling are preserved; the last surviving span may hold partial text.
 */
export function truncateTerminalSpans(
  spans: TerminalSpan[],
  width: number
): { spans: TerminalSpan[]; truncated: boolean } {
  const columns = Math.max(0, Math.floor(width))
  const out: TerminalSpan[] = []
  let used = 0
  let truncated = false
  for (const span of spans) {
    if (truncated) break
    let text = ""
    for (const grapheme of graphemes(sanitizeTerminalText(span.text))) {
      const cellWidth = graphemeWidth(grapheme)
      if (used + cellWidth > columns) {
        truncated = true
        break
      }
      text += grapheme
      used += cellWidth
    }
    if (text || !truncated) out.push({ ...span, text })
  }
  return { spans: out, truncated }
}

/**
 * Build a block from either a single-styled `text` or a styled `spans` run.
 * `spans` is the richer form used by the transcript cells that carry more than
 * one colour (a tool header, a diff body, a bash cell); `text` stays for the
 * cells that genuinely are one colour end to end.
 */
export function buildTerminalBlock(options: {
  id: string
  text?: string
  spans?: TerminalSpan[]
  width: number
  style?: TerminalStyle
  target?: string
  /** Preserve verbatim spacing / character-cell wrap for code, diffs, and bash output. */
  hard?: boolean
}): TerminalBlock {
  const style = options.style ?? "plain"
  const source: TerminalSpan[] = options.spans ?? [{ text: options.text ?? "", style }]
  const plainText = source.map((span) => sanitizeTerminalText(span.text)).join("")
  const lines = wrapTerminalSpans(source, options.width, options.hard ? { hard: true } : undefined)
  // Resolve anchored image placements AFTER wrapping so `startRow` is exact
  // even when headers above the image wrapped, and each image id appears once.
  const images: TerminalImagePlacement[] = []
  const seenImageIds = new Set<number>()
  let revealRow: number | undefined
  lines.forEach((line, rowIndex) => {
    for (const span of line.spans) {
      if (span.revealAnchor) {
        delete span.revealAnchor
        revealRow ??= rowIndex
      }
      if (!span.imageAnchor) continue
      const anchor = span.imageAnchor
      delete span.imageAnchor
      if (seenImageIds.has(anchor.id)) continue
      seenImageIds.add(anchor.id)
      images.push({ ...anchor, startRow: rowIndex })
    }
  })
  return {
    id: options.id,
    lines,
    plainText,
    rowCount: lines.length,
    ...(options.target ? { target: options.target } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(revealRow !== undefined ? { revealRow } : {}),
  }
}
