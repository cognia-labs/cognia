/**
 * Renders a transcript cell as a width-dependent, styled {@link TerminalBlock}.
 * This is the renderer the virtualized fullscreen viewport paints, so it must
 * carry the same information (and the same colours) as the Ink `CellView` cards
 * the scrollback layout prints. Both read the shared `format/*` helpers, so the
 * two surfaces cannot drift on what a tool call says.
 */
import path from "node:path"
import { pathToFileURL } from "node:url"
import { stringWidth, truncateToWidth } from "../markdown/width"
import { collapseImageRefs, imagePlaceholderAt } from "../input/image-attachments"
import { highlightBlockLinesCached, themeCodeKey, tokenizeCached } from "../markdown/render-cache"
import { isSafeHyperlink, supportsHyperlinks } from "../markdown/hyperlink"
import { codeFenceLabel, StreamingMarkdownTokenizer } from "../markdown/tokenize"
import { terminalFileHref } from "../runtime/editor"
import {
  describeInlineImage,
  detectGraphics,
  stableImageId,
  type GraphicsProtocol,
} from "../format/terminal-graphics"
import {
  cellRefText,
  collectTableFootnotes,
  fitCell,
  TABLE_FRAME,
  TABLE_RULE_BOTTOM,
  TABLE_RULE_MID,
  TABLE_RULE_TOP,
  tableLayout,
  stackTable,
  tableRule,
} from "../markdown/table-layout"
import type { DiffLine, MdLine, MdSpan } from "../markdown/types"
import { focusedDiffPreview } from "../markdown/diff"
import { toolTextParts } from "../format/scrollback-search"
import { paletteCodeTheme } from "../markdown/highlight"
import { extractResultImages } from "../format/result-images"
import { renderDiffRows } from "../components/patch-view"
import {
  toolFileLine,
  toolFilePath,
  toolGlyph,
  toolHeaderLabel,
  toolKind,
  TODO_MARK,
  todoLabel,
} from "../format/tools"
import { createCliTranslator, type CliLocale } from "../i18n"
import {
  formatResultDescriptor,
  type ResultTone,
  type ToolResultDescriptor,
} from "../format/tool-result"
import { ansiToSpans } from "./ansi-spans"
import {
  describeContentPart,
  prepareToolResultBody,
  resolveHeadingStyle,
  resolveToolCardModel,
} from "./cell-view-model"
import { RENDER_DEFAULTS, type ResolvedRenderConfig } from "../../config/schema"
import type { ThemePalette } from "../theme/palette"
import { planStats, planTitle } from "../runtime/plan"
import { measurePhase } from "../runtime/render-diagnostics"
import type { BashCell, Cell, ToolCell } from "../state/types"
import {
  buildTerminalBlock,
  sanitizeTerminalText,
  wrapTerminalSpans,
  type TerminalBlock,
  type TerminalLine,
  type TerminalSpan,
  type TerminalStyle,
} from "./terminal-block"

/** Build one styled span. Keeps the cell writers below terse and uniform. */
function seg(
  text: string,
  style: TerminalStyle = "plain",
  extra?: Omit<TerminalSpan, "text" | "style">
): TerminalSpan {
  return { text, style, ...extra }
}

/** Row separator between the styled lines of a cell. */
const BREAK: TerminalSpan = { text: "\n", style: "plain" }

/** A result chip's tone mapped onto the block renderer's style vocabulary. */
const TONE_STYLE: Record<ResultTone, TerminalStyle> = {
  neutral: "muted",
  success: "success",
  error: "danger",
}

function spanStyle(
  span: MdSpan,
  palette: ThemePalette | undefined
): {
  style: TerminalStyle
  extra: Omit<TerminalSpan, "text" | "style">
} {
  if (span.code && !span.link) {
    return {
      style: "code",
      extra: {
        ...(palette?.inlineCode ? { color: palette.inlineCode } : {}),
        ...(palette?.inlineCodeBg ? { background: palette.inlineCodeBg } : {}),
      },
    }
  }
  if (span.link) {
    return {
      style: "accent",
      extra: {
        ...(palette?.link ? { color: palette.link } : {}),
        underline: true,
        ...(span.bold ? { bold: true } : {}),
        ...(span.italic ? { italic: true } : {}),
        ...(isSafeHyperlink(span.link) ? { href: span.link } : {}),
      },
    }
  }
  return {
    style: "plain",
    extra: {
      ...(span.bold ? { bold: true } : {}),
      ...(span.italic ? { italic: true } : {}),
      ...(span.strike ? { strikethrough: true } : {}),
    },
  }
}

/** Inline spans of a markdown line, styled: links accented (with OSC-8 href),
 * code tinted (with optional inlineCodeBg), strikethrough preserved. */
function inlineSpans(spans: MdSpan[], palette?: ThemePalette, hyperlinks = false): TerminalSpan[] {
  return spans.flatMap((span, index) => {
    const { style, extra } = spanStyle(span, palette)
    const own = seg(span.text, style, extra)
    if (
      span.link &&
      !(hyperlinks && isSafeHyperlink(span.link)) &&
      span.link !== span.text &&
      spans[index + 1]?.link !== span.link
    ) {
      return [own, seg(` (${span.link})`, "muted")]
    }
    return [own]
  })
}

/**
 * A GFM table as a framed, column-aligned grid.
 */
function tableSpans(
  line: Extract<MdLine, { kind: "table" }>,
  maxWidth: number | undefined,
  palette: ThemePalette | undefined,
  hyperlinks: boolean
): TerminalSpan[] {
  const stacked = stackTable(line, maxWidth)
  if (stacked)
    return stacked.flatMap((spans, i) => [
      ...(i > 0 ? [BREAK] : []),
      ...inlineSpans(spans, palette, hyperlinks),
    ])
  const footnotes = collectTableFootnotes(line, hyperlinks)
  const { widths, capped } = tableLayout(line, (spans) => cellRefText(spans, footnotes), maxWidth)
  const cols = line.header.length
  const rule = (ends: Parameters<typeof tableRule>[1]) => seg(tableRule(widths, ends), "muted")
  const row = (cells: MdSpan[][], header: boolean): TerminalSpan[] => {
    const out: TerminalSpan[] = [seg(TABLE_FRAME.vertical, "muted")]
    for (let c = 0; c < cols; c++) {
      const spans = cells[c] ?? []
      const fit = fitCell(cellRefText(spans, footnotes), widths[c], line.align[c] ?? null, capped)
      out.push(seg(` ${fit.left}`, "muted"))
      if (fit.truncated) {
        out.push(seg(fit.text, header ? "accent" : "plain", header ? { bold: true } : undefined))
      } else {
        out.push(...tableCellSpans(spans, footnotes, header, palette))
      }
      out.push(seg(`${fit.right} `, "muted"), seg(TABLE_FRAME.vertical, "muted"))
    }
    return out
  }
  return [
    rule(TABLE_RULE_TOP),
    BREAK,
    ...row(line.header, true),
    BREAK,
    rule(TABLE_RULE_MID),
    ...line.rows.flatMap((cells) => [BREAK, ...row(cells, false)]),
    BREAK,
    rule(TABLE_RULE_BOTTOM),
    ...footnotes.flatMap((url, i) => [BREAK, seg(`[${i + 1}] ${url}`, "muted")]),
  ]
}

/** One cell's styled spans, with a footnoted link written as `label[n]` so the
 * printed text is exactly what the column was measured against. */
function tableCellSpans(
  spans: MdSpan[],
  footnotes: string[],
  header: boolean,
  palette: ThemePalette | undefined
): TerminalSpan[] {
  return spans.flatMap((span) => {
    const ref = span.link ? footnotes.indexOf(span.link) : -1
    const { style, extra } = spanStyle(span, palette)
    const own = seg(span.text, header ? "accent" : style, header ? { ...extra, bold: true } : extra)
    return ref >= 0 ? [own, seg(`[${ref + 1}]`, "muted")] : [own]
  })
}

/** One markdown line as styled spans, without a trailing row break. */
export function markdownLineSpans(
  line: MdLine,
  highlight: boolean,
  palette: ThemePalette | undefined,
  maxWidth: number | undefined,
  hyperlinks = false
): TerminalSpan[] {
  switch (line.kind) {
    case "heading": {
      // Differentiate all 6 heading levels via the shared heading style
      // descriptor without printing raw `#` markers (ADR-0053 parity with
      // Markdown.tsx, P17). Omit explicit `color` on dim levels so
      // `TerminalSpans` keeps `dimColor` active on `muted`.
      const heading = resolveHeadingStyle(line.level, palette)
      const headingExtra: Omit<TerminalSpan, "text" | "style"> = {
        ...(heading.color && !heading.dimColor ? { color: heading.color } : {}),
        ...(heading.bold ? { bold: true } : {}),
        ...(heading.italic ? { italic: true } : {}),
        ...(heading.underline ? { underline: true } : {}),
      }
      return inlineSpans(line.spans, palette, hyperlinks).map((span) =>
        span.style === "plain" ? { ...span, style: heading.terminalStyle, ...headingExtra } : span
      )
    }
    case "paragraph":
      return inlineSpans(line.spans, palette, hyperlinks)
    case "code": {
      const label = codeFenceLabel(line.lang)
      const highlighted =
        highlight && line.lang
          ? (highlightBlockLinesCached(
              line.highlightText,
              line.lang,
              palette ? paletteCodeTheme(palette) : undefined,
              palette ? themeCodeKey(palette) : ""
            )[line.highlightIndex] ?? line.text)
          : null
      return [
        ...(line.first
          ? [seg(truncateToWidth(`╭─ ${label}`, maxWidth ?? 80), "muted"), BREAK]
          : []),
        ...prefixMarkdownSpans(
          highlighted !== null ? ansiToSpans(highlighted, "code") : [seg(line.text, "code")],
          "│ ",
          maxWidth,
          "  ",
          true
        ),
        ...(line.last ? [BREAK, seg(truncateToWidth("╰─", maxWidth ?? 80), "muted")] : []),
      ]
    }
    case "indent":
      return prefixMarkdownSpans(
        markdownLineSpans(
          line.child,
          highlight,
          palette,
          maxWidth === undefined ? undefined : Math.max(1, maxWidth - line.columns),
          hyperlinks
        ),
        " ".repeat(line.columns),
        maxWidth
      )
    case "blockquote":
      if (line.child)
        return prefixMarkdownSpans(
          markdownLineSpans(
            line.child,
            highlight,
            palette,
            maxWidth === undefined ? undefined : Math.max(1, maxWidth - (line.depth ?? 1) * 2),
            hyperlinks
          ),
          "│ ".repeat(Math.max(1, line.depth ?? 1)),
          maxWidth
        )
      return prefixMarkdownSpans(
        inlineSpans(line.spans, palette, hyperlinks).map((span) =>
          span.style === "plain"
            ? {
                ...span,
                style: "muted" as TerminalStyle,
                ...(palette?.blockquote ? { color: palette.blockquote } : {}),
              }
            : span
        ),
        "│ ".repeat(Math.max(1, line.depth ?? 1)),
        maxWidth
      )
    case "listitem": {
      const marker = line.checked === undefined ? line.marker : line.checked ? "☑" : "☐"
      const bodySpans = inlineSpans(line.spans, palette, hyperlinks).map((span) =>
        line.checked ? { ...span, style: "muted" as TerminalStyle, strikethrough: true } : span
      )
      return prefixMarkdownSpans(
        bodySpans,
        `${"  ".repeat(line.depth + 1)}${marker} `,
        maxWidth,
        " ".repeat((line.depth + 1) * 2 + stringWidth(marker) + 1)
      ).map((span, index) =>
        index === 0 ? { ...span, style: line.checked ? "success" : "accent" } : span
      )
    }
    case "rule":
      return [seg("─".repeat(maxWidth ?? 24), "muted")]
    case "blank":
      return []
    case "table":
      return tableSpans(line, maxWidth, palette, hyperlinks)
  }
}

/** Prefix every physical row of a nested block, including code/table frames. */
function prefixMarkdownSpans(
  spans: TerminalSpan[],
  prefix: string,
  maxWidth?: number,
  continuation = prefix,
  hard = false
): TerminalSpan[] {
  const cap = maxWidth === undefined ? Infinity : Math.max(0, maxWidth - 1)
  const first = truncateToWidth(stringWidth(prefix) > cap ? prefix.trimStart() : prefix, cap)
  const next = continuation === prefix ? first : " ".repeat(stringWidth(first))
  const bodyWidth =
    maxWidth === undefined
      ? Infinity
      : Math.max(1, maxWidth - Math.max(stringWidth(first), stringWidth(next)))
  const rows = wrapTerminalSpans(spans, bodyWidth, hard ? { hard: true } : undefined)
  return rows.flatMap((row, index) => [
    ...(index > 0 ? [BREAK] : []),
    seg(index === 0 ? first : next, "muted"),
    ...row.spans,
  ])
}

/** A whole markdown document as styled spans, one row break between lines.
 * Pass to wrapTerminalSpans or buildTerminalBlock for physical viewport rows. */
export function markdownSpans(
  raw: string,
  highlight = false,
  palette: ThemePalette | undefined = undefined,
  maxWidth: number | undefined = undefined,
  hyperlinks = false
): TerminalSpan[] {
  const lines = tokenizeCached(sanitizeTerminalText(raw)).map((line) =>
    markdownLineSpans(line, highlight, palette, maxWidth, hyperlinks)
  )
  return lines.flatMap((spans, index) => (index === 0 ? spans : [BREAK, ...spans]))
}

/** How a cell is rendered: the terminal width, the global expand-all toggle, and
 * the user's transcript render preferences. The preferences used to stop at the
 * Ink card path, so `toolResultMaxLines`, `pagerThresholdLines`, `fileLineNumbers`
 * and `syntaxHighlightInline` did nothing in the fullscreen layout that this
 * renderer paints, which is the default one. */
/**
 * Preferences for a surface that must show the transcript VERBATIM: the
 * `/transcript` pager and every export. No cap, no pager fallback, no line
 * numbers or colour, because the output is read (and copied) as source rather
 * than skimmed in a viewport.
 */
export const VERBATIM_RENDER_PREFS: ResolvedRenderConfig = {
  ...RENDER_DEFAULTS,
  toolResultMaxLines: Number.MAX_SAFE_INTEGER,
  pagerThresholdLines: Number.MAX_SAFE_INTEGER,
  syntaxHighlightInline: false,
  fileLineNumbers: false,
}

export interface CellRenderOptions {
  width: number
  verbose: boolean
  locale?: CliLocale
  prefs?: ResolvedRenderConfig
  /** Palette for theme-aware syntax colours, matching the Ink card path. */
  palette?: ThemePalette
  /** Whether the host terminal supports OSC-8 clickable hyperlinks. Defaults to
   * `supportsHyperlinks()` (disabled automatically for verbatim export). */
  hyperlinks?: boolean
  /** Inline terminal graphics protocol (`"kitty" | "iterm2" | "none"`). Defaults
   * to `detectGraphics(process.env)` (forced `"none"` for verbatim export). */
  graphics?: GraphicsProtocol
  /**
   * Whether this block ends with a blank row.
   *
   * Defaults to `true`, which is what every cell used to do unconditionally.
   * The composer of a transcript knows what follows this cell and can pack two
   * one-line rows together instead (see `render/transcript-spacing`), which is
   * most of the difference between a screen that holds two exchanges and one
   * that holds four.
   */
  trailingBlank?: boolean
  /**
   * A find match inside this cell that must be readable once the view jumps to
   * it: `line` is the match's line in the cell's search text (`cellToText`,
   * i.e. `SearchHit.lineIndex`) and `query` what was searched. A tool card
   * then shows the stretch of its capped diff or result that holds the line,
   * and does not shorten that line.
   */
  reveal?: { line: number; query: string }
  /**
   * The block this cell was last laid out as. A shell command's output that
   * only grew since, at the same width, lays out just its new lines (B02).
   */
  previous?: TerminalBlock
}

/** Where a revealed match sits in a tool card: a diff body line or a result line. */
type ToolRevealTarget = { section: "diff" | "body"; index: number; needle: string }

function lineCount(text: string): number {
  let count = 1
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) count++
  return count
}

/** Map a match line of the tool's search text (header, diff, body — see
 * {@link toolTextParts}) onto the section of the card that renders it. A match
 * in the header needs nothing: the header row is always shown. */
function toolRevealTarget(
  cell: ToolCell,
  reveal: CellRenderOptions["reveal"]
): ToolRevealTarget | null {
  if (!reveal) return null
  const needle = reveal.query.trim().toLowerCase()
  const parts = toolTextParts(cell)
  let line = reveal.line - lineCount(parts.header)
  if (line < 0) return null
  if (parts.diff !== undefined) {
    const diffLines = lineCount(parts.diff)
    if (line < diffLines) return { section: "diff", index: line, needle }
    line -= diffLines
  }
  return parts.body !== undefined ? { section: "body", index: line, needle } : null
}

/** A plan's size in the reader's language: its steps, or its lines when it
 * has no numbered steps. */
export function planSizeLabel(t: ReturnType<typeof createCliTranslator>, raw: string): string {
  const { steps, lines } = planStats(raw)
  if (steps > 0)
    return steps === 1 ? t("cell.planStepsOne") : t("cell.planStepsMany", { count: steps })
  return lines === 1 ? t("cell.planLinesOne") : t("cell.planLinesMany", { count: lines })
}

function hiddenNote(
  t: ReturnType<typeof createCliTranslator>,
  count: number,
  where: "Earlier" | "Later"
): string {
  return count === 1 ? t(`cell.reveal${where}One`) : t(`cell.reveal${where}Many`, { count })
}

/**
 * An expanded tool result as styled rows: syntax-highlighted per the render
 * preferences, optionally line-numbered, capped, each row under the body rule.
 * A result past `pagerThresholdLines` collapses to a short preview plus the
 * "/expand" hint instead of flooding the transcript, exactly as the card does.
 */
function resultBodySpans(
  cell: ToolCell,
  prefs: ResolvedRenderConfig,
  palette: ThemePalette | undefined,
  maxWidth: number,
  graphics: GraphicsProtocol,
  focus: ToolRevealTarget | null = null,
  locale?: CliLocale
): TerminalSpan[] {
  const preview = prefs !== VERBATIM_RENDER_PREFS
  const images = preview ? extractResultImages(cell.result) : []
  const out: TerminalSpan[] = []
  images.forEach((img, index) => {
    if (out.length > 0) out.push(BREAK)
    const availCols = Math.max(4, Math.min(60, maxWidth - RULE.length))
    const desc = describeInlineImage(img, graphics, { maxCols: availCols })
    if (desc.inline) {
      const id = stableImageId(`${cell.id}:${index}:${img.bytes}:${img.data.slice(0, 32)}`)
      out.push(seg(RULE, "muted"), seg(desc.caption, "muted"))
      for (let r = 0; r < desc.rows; r++) {
        out.push(
          BREAK,
          seg(
            RULE,
            "muted",
            r === 0
              ? {
                  imageAnchor: {
                    id,
                    rows: desc.rows,
                    cols: desc.cols,
                    colOffset: RULE.length,
                    data: img.data,
                    mediaType: img.mediaType,
                    bytes: img.bytes,
                    name: `image-${index}`,
                  },
                }
              : undefined
          )
        )
      }
    } else {
      out.push(seg(RULE, "muted"), seg(desc.fallbackLine, "muted"))
    }
  })
  const body = prepareToolResultBody({
    result: cell.result,
    toolName: cell.toolName,
    input: cell.input,
    prefs,
    palette,
    maxWidth,
    gutterWidth: RULE.length,
    preview,
    ...(focus?.section === "body" ? { focus: { line: focus.index, needle: focus.needle } } : {}),
  })
  if (!body) return out
  if (body.skippedLines > 0) {
    if (out.length > 0) out.push(BREAK)
    const t = createCliTranslator(locale, "cliUiCommon")
    out.push(seg(`${RULE}${hiddenNote(t, body.skippedLines, "Earlier")}`, "warning"))
  }
  body.lines.forEach((line, index) => {
    if (out.length > 0 || index > 0) out.push(BREAK)
    // The window may start past the top of the result: mark the matched line so
    // the view finds it by position, not by counting earlier hits (A14).
    out.push(
      seg(RULE, "muted", index === body.focusIndex ? { revealAnchor: true } : undefined),
      ...ansiToSpans(line, "plain")
    )
  })
  if (body.clipped) out.push(BREAK, seg(`${RULE}/expand · long lines shortened`, "warning"))
  const note = body.tooBig
    ? `${body.totalLines} lines total`
    : body.hiddenLines > 0
      ? `+${body.hiddenLines} more line${body.hiddenLines === 1 ? "" : "s"} hidden`
      : ""
  if (note) out.push(BREAK, seg(`${RULE}/expand · \u2026 ${note}`, "warning"))
  return out
}

function contentPartSpans(cell: Extract<Cell, { kind: "content-part" }>): {
  spans: TerminalSpan[]
  target?: string
} {
  const desc = describeContentPart(cell.part, cell.partId)
  switch (desc.type) {
    case "sources": {
      const spans: TerminalSpan[] = [seg(desc.header, "accent", { bold: true })]
      desc.sources.forEach((source) => {
        spans.push(
          BREAK,
          seg(`[${source.index}] `, "muted"),
          seg(
            source.label,
            source.safeUrl ? "accent" : "muted",
            source.safeUrl ? { href: source.safeUrl, underline: true } : undefined
          )
        )
        if (source.scoreLabel) {
          spans.push(seg(` · ${source.scoreLabel}`, "muted"))
        }
        if (source.snippet) {
          spans.push(seg(` — ${source.snippet}`, "muted"))
        }
      })
      return { spans, target: desc.target }
    }
    case "file":
      return {
        spans: [
          seg(desc.header, "plain", { bold: true }),
          BREAK,
          seg(desc.uri, "muted"),
          ...(desc.preview ? [BREAK, seg(desc.preview, "plain")] : []),
          BREAK,
          seg(desc.commandHint, "accent"),
        ],
        target: desc.target,
      }
    case "a2ui":
      return {
        spans: [
          seg(desc.header, "accent", { bold: true }),
          BREAK,
          seg(desc.sourceLabel, "muted"),
          BREAK,
          seg(desc.commandHint, "accent"),
        ],
        target: desc.target,
      }
    case "artifact-ref":
      return {
        spans: [seg(desc.header, "accent"), BREAK, seg(desc.commandHint, "muted")],
        target: desc.target,
      }
    case "canvas-ref":
      return {
        spans: [seg(desc.header, "accent"), BREAK, seg(desc.commandHint, "muted")],
        target: desc.target,
      }
    case "custom":
      return {
        spans: [
          seg(desc.header, "accent", { bold: true }),
          BREAK,
          seg(desc.summary, "muted"),
          BREAK,
          seg(desc.commandHint, "accent"),
        ],
        target: desc.target,
      }
  }
}

/** Static status glyph per tool state. The Ink card animates a spinner while a
 * call runs, which a written block cannot do, so a running call gets the same
 * ellipsis the composer uses. */
const TOOL_GLYPH: Record<ToolCell["status"], string> = {
  running: "⋯",
  done: "✓",
  error: "✗",
  cancelled: "○",
}

const TOOL_STYLE: Record<ToolCell["status"], TerminalStyle> = {
  running: "warning",
  done: "success",
  error: "danger",
  cancelled: "muted",
}

/** The left rule that ties an expanded body to its header row, mirroring the
 * bordered box the Ink card draws. */
const RULE = "  │ "

/** A parsed diff as styled rows, reusing `patch-view.ts` (`renderDiffRows`) so
 * the fullscreen transcript, `DiffView`, and `/diff` share dynamic line numbers,
 * whole-block syntax highlight, row tints, and word-diff emphasis. */
function diffSpans(
  diff: DiffLine[],
  lang: string | undefined,
  palette: ThemePalette | undefined,
  focus?: number
): TerminalSpan[] {
  const rows = renderDiffRows(diff, { lang, palette, rulePrefix: RULE })
  return rows.flatMap((row, index) => {
    // Mark where the revealed match's line starts (see TerminalBlock.revealRow).
    const marked: TerminalSpan[] =
      index === focus && row.length > 0 ? [{ ...row[0], revealAnchor: true }, ...row.slice(1)] : row
    return index === 0 ? marked : [BREAK, ...marked]
  })
}

/** Append the header's result chip when present (errors stay on the detail row). */
function pushChip(out: TerminalSpan[], chip: ToolResultDescriptor | null): void {
  if (!chip) return
  out.push(seg(" · ", "muted"))
  out.push(seg(formatResultDescriptor(chip), TONE_STYLE[chip.tone]))
}

/**
 * Unified span builder for both regular tool cards and sub-agent dispatches.
 * Shares {@link resolveToolCardModel} with Ink's `ToolView` so collapsed/expanded
 * state, chips, diffs, and detail rows stay in lockstep across layouts.
 */
function toolCardSpans(
  cell: ToolCell,
  verbose: boolean,
  prefs: ResolvedRenderConfig,
  palette: ThemePalette | undefined,
  maxWidth: number,
  graphics: GraphicsProtocol,
  reveal?: CellRenderOptions["reveal"],
  locale?: CliLocale
): TerminalSpan[] {
  const focus = toolRevealTarget(cell, reveal)
  const expanded = verbose || !cell.collapsed || focus !== null
  const model = resolveToolCardModel(cell, expanded)
  const out: TerminalSpan[] = [seg(`${TOOL_GLYPH[cell.status]} `, TOOL_STYLE[cell.status])]
  if (model.collapsible) out.push(seg(expanded ? "▾ " : "▸ ", "muted"))
  if (model.subagent) {
    out.push(seg(`◆ ${model.subagent.name}`, "accent", { bold: true }))
    out.push(seg(` ${model.subagent.kindLabel} · ${model.subagent.statusLabel}`, "muted"))
    pushChip(out, model.chip)
    if (model.subagent.task) out.push(BREAK, seg(`  ${model.subagent.task}`, "muted"))
  } else {
    const kind = toolKind(cell.toolName)
    if (kind !== "builtin") out.push(seg(`[${kind}] `, "accent"))
    out.push(seg(`${toolGlyph(cell.toolName)} `, "muted"))
    out.push(seg(cell.displayTitle ?? toolHeaderLabel(cell.toolName), "plain", { bold: true }))
    if (model.summary) {
      const filePath = toolFilePath(cell.toolName, cell.input)
      if (filePath) {
        out.push(
          seg(" ", "plain"),
          seg(model.summary, "plain", {
            href: terminalFileHref(filePath, toolFileLine(cell.toolName, cell.input)),
            trustedHref: true,
          })
        )
      } else {
        out.push(seg(` ${model.summary}`, "plain"))
      }
    }
    if (cell.status === "cancelled") out.push(seg(" · stopped", "muted"))
    pushChip(out, model.chip)
    if (model.missingDetails) {
      out.push(seg(` · ${model.missingDetails}`, cell.status === "error" ? "danger" : "muted"))
    }
  }
  if (!expanded && model.detail) {
    out.push(
      BREAK,
      seg(`  ↳ ${model.detail.text}`, model.detail.tone === "error" ? "danger" : "plain")
    )
  }
  if (model.diff.length > 0) {
    const lang = prefs.syntaxHighlightInline ? model.diffLang : undefined
    if (focus?.section === "diff") {
      // The tail preview may have dropped the matched line: show the stretch
      // of the diff that holds it instead.
      const window = focusedDiffPreview(model.diff, focus.index)
      const t = createCliTranslator(locale, "cliUiCommon")
      if (window.hidden > 0) {
        out.push(BREAK, seg(`${RULE}    ${hiddenNote(t, window.hidden, "Earlier")}`, "muted"))
      }
      out.push(BREAK, ...diffSpans(window.lines, lang, palette, window.focus))
      if (window.after > 0) {
        out.push(BREAK, seg(`${RULE}    ${hiddenNote(t, window.after, "Later")}`, "muted"))
      }
      return out
    }
    if (model.diffPreview.hidden > 0) {
      out.push(
        BREAK,
        seg(
          `${RULE}    ⋯ ${model.diffPreview.hidden} earlier line${model.diffPreview.hidden === 1 ? "" : "s"} truncated`,
          "muted"
        )
      )
    }
    out.push(BREAK, ...diffSpans(model.diffPreview.lines, lang, palette))
    // A diff card shows no result body; one that holds the match shows it.
    if (focus?.section === "body" && model.hasUsefulResult) {
      out.push(BREAK, ...resultBodySpans(cell, prefs, palette, maxWidth, graphics, focus, locale))
    }
    return out
  }
  if (expanded && model.hasUsefulResult) {
    out.push(BREAK, ...resultBodySpans(cell, prefs, palette, maxWidth, graphics, focus, locale))
  }
  return out
}

/** Shared display projection; the stored user message remains the original prompt. */
export function userMessageSpans(text: string): TerminalSpan[] {
  const compact = collapseImageRefs(sanitizeTerminalText(text))
  const spans: TerminalSpan[] = []
  let offset = 0
  for (const match of compact.text.matchAll(/\[Image \d+\]/g)) {
    const image = imagePlaceholderAt(compact.text, match.index, compact.pastes)
    if (!image) continue
    if (image.start > offset) spans.push(seg(compact.text.slice(offset, image.start)))
    spans.push(
      seg(image.label, "accent", {
        underline: true,
        attachmentPath: image.path,
        href: pathToFileURL(path.resolve(image.path)).href,
        trustedHref: true,
      })
    )
    offset = image.end
  }
  if (offset < compact.text.length) spans.push(seg(compact.text.slice(offset)))
  return spans
}

function cellSpans(
  cell: Exclude<Cell, BashCell>,
  verbose: boolean,
  prefs: ResolvedRenderConfig,
  palette: ThemePalette | undefined,
  maxWidth: number,
  locale?: CliLocale,
  hyperlinks = false,
  graphics: GraphicsProtocol = "none",
  reveal?: CellRenderOptions["reveal"]
): { spans: TerminalSpan[]; target?: string } {
  switch (cell.kind) {
    case "user":
      return {
        spans: [
          seg("› ", "accent", { bold: true }),
          ...(prefs === VERBATIM_RENDER_PREFS ? [seg(cell.text)] : userMessageSpans(cell.text)),
        ],
      }
    case "assistant":
      return {
        spans: markdownSpans(cell.raw, prefs.syntaxHighlightInline, palette, maxWidth, hyperlinks),
      }
    case "thinking":
      return {
        spans:
          verbose || !cell.collapsed
            ? [
                seg("▾ ∴ thinking", "muted"),
                BREAK,
                ...markdownSpans(
                  cell.text,
                  prefs.syntaxHighlightInline,
                  palette,
                  maxWidth,
                  hyperlinks
                ),
              ]
            : [seg("▸ ∴ thinking", "muted")],
      }
    case "commentary":
      return {
        spans: [
          seg(`${cell.done ? "◆" : "◇"} commentary`, "accent"),
          BREAK,
          ...markdownSpans(cell.text, prefs.syntaxHighlightInline, palette, maxWidth, hyperlinks),
        ],
      }
    case "tool":
      return {
        spans: toolCardSpans(cell, verbose, prefs, palette, maxWidth, graphics, reveal, locale),
      }
    case "todo":
      return {
        spans: [
          seg(createCliTranslator(locale, "cliUiCommon")("todos"), "accent", { bold: true }),
          ...cell.todos.flatMap((todo) => [
            BREAK,
            seg(
              `${TODO_MARK[todo.status]} `,
              todo.status === "completed"
                ? "success"
                : todo.status === "in_progress"
                  ? "warning"
                  : "muted"
            ),
            seg(todoLabel(todo), todo.status === "completed" ? "muted" : "plain"),
          ]),
        ],
      }
    case "error":
      return {
        spans: [
          seg(`✗ ${cell.message}`, "danger"),
          ...(cell.hint ? [BREAK, seg(`  ↳ ${cell.hint}`, "muted")] : []),
        ],
      }
    case "notice": {
      // A status receipt with a short form takes one row on a tiny terminal, so
      // it never pushes the reply above it off screen (T31). Its full text
      // stays in verbose mode and `/transcript`; other notices wrap as usual.
      const compact =
        cell.compactMessage !== undefined &&
        maxWidth < 40 &&
        !verbose &&
        prefs !== VERBATIM_RENDER_PREFS
      return {
        spans:
          cell.tone === "interrupted"
            ? [seg("── ", "muted"), seg("Turn stopped by user", "warning"), seg(" ──", "muted")]
            : [
                seg(
                  compact
                    ? truncateToWidth(`• ${cell.compactMessage}`, Math.max(1, maxWidth))
                    : `• ${cell.message}`,
                  "muted"
                ),
              ],
      }
    }
    case "canonical-event": {
      const style: TerminalStyle =
        cell.level === "error" ? "danger" : cell.level === "warning" ? "warning" : "muted"
      const glyph = cell.level === "error" ? "✗" : cell.level === "warning" ? "⚠" : "•"
      return {
        spans: [
          seg(`${glyph} `, style),
          seg(cell.title, style, { bold: true }),
          seg(`: ${cell.summary}`, "muted"),
        ],
      }
    }
    case "content-part":
      return contentPartSpans(cell)
    case "plan": {
      const t = createCliTranslator(locale, "cliUiCommon")
      return {
        spans: [
          seg(t("cell.planReady"), "accent", { bold: true }),
          BREAK,
          seg(
            `${planTitle(cell.raw)} · ${planSizeLabel(t, cell.raw)} · ${t("cell.planFullText")}`,
            "muted"
          ),
          BREAK,
          ...markdownSpans(cell.raw, false, undefined, maxWidth, hyperlinks).map((span) => ({
            ...span,
            style: "muted" as TerminalStyle,
          })),
        ],
        target: "view:plan",
      }
    }
  }
}

export function cellToTerminalBlock(cell: Cell, options: CellRenderOptions): TerminalBlock {
  if (cell.kind === "bash") return bashTerminalBlock(cell, options)
  const prefs = options.prefs ?? RENDER_DEFAULTS
  const hyperlinks =
    prefs === VERBATIM_RENDER_PREFS ? false : (options.hyperlinks ?? supportsHyperlinks())
  const graphics: GraphicsProtocol =
    prefs === VERBATIM_RENDER_PREFS ? "none" : (options.graphics ?? detectGraphics(process.env))
  const rendered = cellSpans(
    cell,
    options.verbose,
    prefs,
    options.palette,
    options.width,
    options.locale,
    hyperlinks,
    graphics,
    options.reveal
  )
  return buildTerminalBlock({
    id: cell.id,
    spans: options.trailingBlank === false ? rendered.spans : [...rendered.spans, BREAK],
    width: options.width,
    ...(rendered.target ? { target: rendered.target } : {}),
    // Tool diff/result blocks preserve verbatim whitespace and indentation
    // with hard character-cell wrapping.
    ...(cell.kind === "tool" ? { hard: true } : {}),
  })
}

/**
 * A shell command's output as rows, one hard-wrapped run per line, so output
 * that grows lays out only its new lines (B02). Terminal controls are removed
 * per line and a CRLF ends a line as an LF does; a lone CR still breaks the row
 * (progress output), without the gutter.
 */
interface BashOutputLayout {
  width: number
  style: TerminalStyle
  output: string
  /** Where the output's last line starts: every line before it is final. */
  lastStart: number
  /** Rows of the lines before the last. */
  settledRows: TerminalLine[]
  /** Plain text of the lines before the last, each with its newline. */
  settledPlain: string
}

/** The output layout behind each bash block, for the next layout to extend. */
const BASH_OUTPUT_LAYOUTS = new WeakMap<TerminalBlock, BashOutputLayout>()

function bashOutputLine(
  line: string,
  style: TerminalStyle,
  width: number
): { rows: TerminalLine[]; plain: string } {
  const text = RULE + line
  return {
    rows: wrapTerminalSpans([{ text, style }], width, { hard: true }),
    plain: sanitizeTerminalText(text),
  }
}

/** Lay out the final lines of `output`, after those `prior` laid out when the
 * output only grew since at the same width and style. */
function layoutBashOutput(
  output: string,
  style: TerminalStyle,
  width: number,
  prior: BashOutputLayout | undefined
): BashOutputLayout {
  const extend =
    prior !== undefined &&
    prior.width === width &&
    prior.style === style &&
    output.startsWith(prior.output)
  let lastStart = extend ? prior.lastStart : 0
  let settledPlain = extend ? prior.settledPlain : ""
  const settled: TerminalLine[] = []
  for (
    let end = output.indexOf("\n", lastStart);
    end !== -1;
    end = output.indexOf("\n", lastStart)
  ) {
    const line = output.slice(
      lastStart,
      output[end - 1] === "\r" && end > lastStart ? end - 1 : end
    )
    const laid = bashOutputLine(line, style, width)
    for (const row of laid.rows) settled.push(row)
    settledPlain += laid.plain + "\n"
    lastStart = end + 1
  }
  const kept = extend ? prior.settledRows : []
  return {
    width,
    style,
    output,
    lastStart,
    settledRows: settled.length > 0 ? kept.concat(settled) : kept,
    settledPlain,
  }
}

/** A bash cell: its command header, then each output line behind the gutter. */
function bashTerminalBlock(cell: BashCell, options: CellRenderOptions): TerminalBlock {
  const t = createCliTranslator(options.locale, "cliUiCommon")
  const header = [
    seg("! ", "accent", { bold: true }),
    seg(cell.command, "plain", { bold: true }),
    ...(cell.status === "running"
      ? [seg(cell.background ? ` ${t("cell.bashBackground")} …` : " …", "warning")]
      : []),
  ]
  let lines = wrapTerminalSpans(header, options.width, { hard: true })
  let plainText = header.map((span) => sanitizeTerminalText(span.text)).join("")
  let layout: BashOutputLayout | undefined
  if (cell.output) {
    const style: TerminalStyle = cell.status === "error" ? "danger" : "muted"
    const prior = options.previous && BASH_OUTPUT_LAYOUTS.get(options.previous)
    layout = layoutBashOutput(cell.output, style, options.width, prior)
    const last = bashOutputLine(cell.output.slice(layout.lastStart), style, options.width)
    lines = lines.concat(layout.settledRows, last.rows)
    plainText += "\n" + layout.settledPlain + last.plain
  }
  if (options.trailingBlank !== false) {
    lines.push(BLANK_ROW)
    plainText += "\n"
  }
  const block: TerminalBlock = { id: cell.id, lines, plainText, rowCount: lines.length }
  if (layout) BASH_OUTPUT_LAYOUTS.set(block, layout)
  return block
}

/** How an in-flight reply is laid out: the assistant-cell options of
 * {@link cellToTerminalBlock} that a reply's rows depend on. */
export interface StreamingReplyOptions {
  width: number
  /** `prefs.syntaxHighlightInline`. */
  highlight: boolean
  palette?: ThemePalette
  hyperlinks: boolean
  /** Whether the block ends with a blank row (see {@link CellRenderOptions}). */
  trailingBlank: boolean
}

/** One markdown line at one width: its physical rows (plain text derived lazily from rows). */
interface LaidOutLine {
  rows: TerminalLine[]
  spans: TerminalSpan[]
}

/** A blank row. Rows are never mutated once laid out, so one object serves all. */
const BLANK_ROW: TerminalLine = { spans: [], plain: "" }

/** An empty document still lays out as one (empty) row, as a whole-text wrap does. */
const NO_LINES: readonly LaidOutLine[] = [{ rows: [BLANK_ROW], spans: [] }]

export class StreamingReplyBlock {
  private readonly tokenizer = new StreamingMarkdownTokenizer()
  private laidOut = new WeakMap<MdLine, LaidOutLine>()
  private layoutKey: readonly unknown[] = []
  private lastRaw = ""
  private sanitizedRaw = ""
  private hasEscape = false
  /** Markdown lines the last call laid out anew (render-cost gate). */
  laidOutLines = 0

  private sanitizeIncremental(raw: string): string {
    if (raw === this.lastRaw) return this.sanitizedRaw
    if (
      this.lastRaw.length > 0 &&
      raw.startsWith(this.lastRaw) &&
      !this.lastRaw.endsWith("\r") &&
      !this.hasEscape
    ) {
      const delta = raw.slice(this.lastRaw.length)
      if (!delta.includes("\x1b")) {
        this.lastRaw = raw
        this.sanitizedRaw += sanitizeTerminalText(delta)
        return this.sanitizedRaw
      }
      this.hasEscape = true
    } else {
      this.hasEscape = raw.includes("\x1b")
    }
    this.lastRaw = raw
    this.sanitizedRaw = sanitizeTerminalText(raw)
    return this.sanitizedRaw
  }

  layout(id: string, raw: string, options: StreamingReplyOptions): TerminalBlock {
    const { width, highlight, palette, hyperlinks, trailingBlank } = options
    const key = [width, highlight, palette, hyperlinks]
    if (key.some((part, index) => part !== this.layoutKey[index])) {
      this.laidOut = new WeakMap()
      this.layoutKey = key
    }
    this.laidOutLines = 0
    const sanitized = this.sanitizeIncremental(raw)
    const lines = measurePhase("markdown", () => this.tokenizer.tokenize(sanitized))
    const parts =
      lines.length === 0
        ? NO_LINES
        : lines.map((line) => {
            let part = this.laidOut.get(line)
            if (!part) {
              const spans = markdownLineSpans(line, highlight, palette, width, hyperlinks)
              part = { rows: wrapTerminalSpans(spans, width), spans }
              this.laidOut.set(line, part)
              this.laidOutLines += 1
            }
            return part
          })
    const rows: TerminalLine[] = []
    for (const part of parts) for (const row of part.rows) rows.push(row)
    if (trailingBlank) rows.push(BLANK_ROW)
    return {
      id,
      lines: rows,
      rowCount: rows.length,
      // Joined on demand: no frame of a stream reads it, so avoid per-frame
      // sanitization/joining while keeping exact parity with `cellToTerminalBlock`.
      get plainText() {
        return (
          parts
            .map((part) => part.spans.map((span) => sanitizeTerminalText(span.text)).join(""))
            .join("\n") + (trailingBlank ? "\n" : "")
        )
      },
    }
  }
}

export interface TerminalBlockCacheKey {
  id: string
  width: number
  theme: string
  preferences: string
  revision: string
}

/** Render revisions per cell object. The reducer replaces a cell whenever its
 * content changes, so an object's revision never goes stale, and a transcript
 * update serializes only the cells it touched instead of the whole history. */
const RENDER_REVISIONS = new WeakMap<Cell, string>()

/** Revisions handed to bash cell objects so far. */
let bashRevisions = 0

/** Hidden task replay data cannot affect pixels or become part of cache keys.
 * A shell command's output grows chunk by chunk, and serializing it on every
 * chunk would cost its whole length each time, so a bash cell's revision is a
 * serial number per cell object instead (B02): every change is a new object.
 * An equal copy is a new revision too, and its layout extends the old block. */
export function cellRenderRevision(cell: Cell): string {
  const cached = RENDER_REVISIONS.get(cell)
  if (cached !== undefined) return cached
  let revision: string
  if (cell.kind === "bash") {
    revision = `bash#${++bashRevisions}`
    RENDER_REVISIONS.set(cell, revision)
    return revision
  }
  try {
    revision = JSON.stringify(
      cell.kind === "todo" ? cell.todos.map((todo) => [todo.status, todoLabel(todo)]) : cell
    )
  } catch {
    revision = `${cell.id}:${cell.kind}`
  }
  RENDER_REVISIONS.set(cell, revision)
  return revision
}

interface CacheEntry extends TerminalBlockCacheKey {
  block: TerminalBlock
}

/** Key parts are compared one by one: callers reuse the same strings across
 * renders, so an unchanged multi-kilobyte revision compares by reference. */
function sameKey(entry: CacheEntry, key: TerminalBlockCacheKey): boolean {
  return (
    entry.width === key.width &&
    entry.revision === key.revision &&
    entry.preferences === key.preferences &&
    entry.theme === key.theme
  )
}

const MAX_BLOCK_CACHE_ENTRIES = 8192

export class TerminalBlockCache {
  private readonly entries = new Map<string, CacheEntry>()
  private hits = 0
  private misses = 0

  /** The block for `key`, built on a miss from the block last laid out for
   * the same id (under any key), which a builder may extend. */
  get(
    key: TerminalBlockCacheKey,
    build: (previous?: TerminalBlock) => TerminalBlock
  ): TerminalBlock {
    const cached = this.peek(key)
    if (cached) return cached
    this.misses += 1
    const block = build(this.entries.get(key.id)?.block)
    this.entries.delete(key.id)
    this.entries.set(key.id, { ...key, block })
    if (this.entries.size > MAX_BLOCK_CACHE_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    return block
  }

  /** The block laid out for exactly this key, or undefined without building. */
  peek(key: TerminalBlockCacheKey): TerminalBlock | undefined {
    const cached = this.entries.get(key.id)
    if (!cached || !sameKey(cached, key)) return undefined
    this.hits += 1
    // Refresh recency for LRU eviction.
    this.entries.delete(key.id)
    this.entries.set(key.id, cached)
    return cached.block
  }

  /** Rows of the last block laid out for `id` under any key (another width,
   * theme or revision) — the height estimate for a block not yet laid out. */
  lastRows(id: string): number | undefined {
    return this.entries.get(id)?.block.rowCount
  }

  /** Whether `key` misses because the block's content is new or changed (no
   * entry, or one at the same width and options under another revision),
   * rather than because the width, theme or options moved. */
  isContentChange(key: TerminalBlockCacheKey): boolean {
    const cached = this.entries.get(key.id)
    if (!cached) return true
    return (
      cached.revision !== key.revision &&
      cached.width === key.width &&
      cached.theme === key.theme &&
      cached.preferences === key.preferences
    )
  }

  /** Drop cells from previous sessions and superseded context groups. */
  retain(ids: Iterable<string>): void {
    const active = new Set(ids)
    for (const id of this.entries.keys()) {
      if (!active.has(id)) this.entries.delete(id)
    }
  }

  stats(): { hits: number; misses: number; size: number; hitRate: number } {
    const total = this.hits + this.misses
    return {
      hits: this.hits,
      misses: this.misses,
      size: this.entries.size,
      hitRate: total > 0 ? this.hits / total : 0,
    }
  }
}
