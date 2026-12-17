/**
 * Shared pure view-models for transcript cell presentation.
 *
 * Single source of truth consumed by BOTH the Ink JSX renderer (`CellView.tsx`,
 * `Markdown.tsx`) and the virtualized fullscreen block renderer
 * (`cell-terminal-block.ts`), so headings, tool/subagent cards, expanded tool
 * results, and canonical content parts cannot drift between scrollback and
 * fullscreen layouts.
 *
 * Pure and Ink-free — unit-tested directly without mounting React.
 */
import type { CanonicalContentPart } from "@cognia/agent-config-types/agent-execution"

import { commandIsAutoApprovable } from "../../agent/command-approval"
import type { ResolvedRenderConfig } from "../../config/schema"
import { isContextTool } from "../format/context-group"
import { elideImageData, formatBytes } from "../format/result-images"
import { renderResultLines, resultToText, toolResultLang } from "../format/result-render"
import {
  isSubagentTool,
  subagentDispatchCount,
  subagentName,
  subagentTask,
} from "../format/subagent"
import {
  describeToolResult,
  formatResultDescriptor,
  isDetailDescriptor,
  type ResultTone,
  type ToolResultDescriptor,
} from "../format/tool-result"
import {
  isDiffTool,
  resultPreview,
  summarizeToolCall,
  toolResultPreviewText,
} from "../format/tools"
import {
  diffFilePath,
  formatEditDiff,
  tailDiffPreview,
  type TailTruncatedDiff,
} from "../markdown/diff"
import { diffLanguage } from "../markdown/shiki-terminal"
import { isSafeHyperlink } from "../markdown/hyperlink"
import type { DiffLine } from "../markdown/types"
import { truncateToWidth } from "../markdown/width"
import type { ToolCell } from "../state/types"
import type { ThemePalette } from "../theme/palette"
import { sanitizeTerminalText, type TerminalStyle } from "./terminal-block"

/** Human status label shown on sub-agent dispatch cards in both renderers. */
export const SUBAGENT_STATUS_LABEL: Record<ToolCell["status"], string> = {
  running: "running",
  done: "done",
  error: "failed",
  cancelled: "stopped",
}

/** Generic cancellation text is lifecycle metadata, not useful tool output. */
export function isUserCancellationResult(cell: ToolCell): boolean {
  if (cell.status !== "cancelled" || typeof cell.result !== "string") return false
  return /^cancell?ed by user\.?$/i.test(cell.result.trim())
}

// ── Markdown heading styles (levels 1–6) ──────────────────────────────────────

export interface HeadingStyle {
  /** Theme foreground colour for Ink `<Text color={...}>` (includes `muted` for h5/h6). */
  color: string | undefined
  bold: boolean
  italic: boolean
  underline: boolean
  dimColor: boolean
  /** Semantic style token for `TerminalSpan` (lets `TerminalSpans` dim h5/h6). */
  terminalStyle: TerminalStyle
}

const HEADING_TERMINAL_STYLE: Record<number, TerminalStyle> = {
  1: "accent",
  2: "warning",
  3: "success",
  4: "success",
}

/**
 * Resolve the 6-level heading style descriptor shared by `Markdown.tsx` and
 * `cell-terminal-block.ts` (ADR-0053 parity, no raw `#` markers):
 * - h1: heading1, bold, underlined (`accent`)
 * - h2: heading2, bold (`warning`)
 * - h3: heading3, bold (`success`)
 * - h4: heading3, bold, italic (`success`)
 * - h5/h6: muted, italic, dim (`muted`)
 */
export function resolveHeadingStyle(level: number, palette?: ThemePalette): HeadingStyle {
  const color =
    level === 1
      ? palette?.heading1
      : level === 2
        ? palette?.heading2
        : level <= 4
          ? palette?.heading3
          : palette?.muted
  return {
    color,
    bold: level <= 4,
    italic: level >= 4,
    underline: level === 1,
    dimColor: level >= 5,
    terminalStyle: HEADING_TERMINAL_STYLE[level] ?? "muted",
  }
}

// ── Tool & sub-agent card view-model ──────────────────────────────────────────

export interface ToolCardDetail {
  text: string
  tone: ResultTone
}

export interface SubagentCardMeta {
  name: string
  task: string
  dispatchCount: number
  /** `"parallel batch · N agents"` when `dispatchCount > 1`, else `"subagent"`. */
  kindLabel: string
  statusLabel: string
}

export interface ToolCardModel {
  summary: string
  hasUsefulResult: boolean
  diff: DiffLine[]
  diffLang: string | undefined
  diffPreview: TailTruncatedDiff
  descriptor: ToolResultDescriptor | null
  chip: ToolResultDescriptor | null
  detail: ToolCardDetail | null
  collapsible: boolean
  missingDetails: string
  subagent: SubagentCardMeta | null
}

/**
 * Pure presentation model for both regular tool cards and sub-agent dispatch
 * cards (`task` / `dispatch_agent` / `agent`).
 */
export function resolveToolCardModel(cell: ToolCell, expanded: boolean): ToolCardModel {
  const collapsed = !expanded
  const isSubagent = isSubagentTool(cell.toolName)
  const subagent: SubagentCardMeta | null = isSubagent
    ? (() => {
        const dispatchCount = subagentDispatchCount(cell.input)
        return {
          name: subagentName(cell.input),
          task: subagentTask(cell.input),
          dispatchCount,
          kindLabel: dispatchCount > 1 ? `parallel batch · ${dispatchCount} agents` : "subagent",
          statusLabel: SUBAGENT_STATUS_LABEL[cell.status],
        }
      })()
    : null

  const summary = isSubagent ? "" : summarizeToolCall(cell.toolName, cell.input)
  const hasUsefulResult = cell.result != null && !isUserCancellationResult(cell)
  const diff =
    !isSubagent && isDiffTool(cell.toolName) ? formatEditDiff(cell.toolName, cell.input) : []
  const diffLang = diff.length > 0 ? diffLanguage(diffFilePath(cell.input) ?? "") : undefined
  // A large diff keeps its tail, not its head — the newest content of a big
  // write/edit lives at the end, and the card stays bounded.
  const diffPreview = tailDiffPreview(diff)

  // One descriptor answers "what did this produce" for both TUI renderers and
  // for the web row, so the same call reads the same everywhere.
  const descriptor = describeToolResult(cell)
  const chip = descriptor && !isDetailDescriptor(descriptor) ? descriptor : null

  // A read-only shell command that succeeded renders as a compact title-only
  // card — the header already carries the command and the result-size chip, so
  // an extra preview line is noise. Errors and unrecognized commands keep the
  // detail row; expansion still reveals the full output.
  const compactShell = cell.status === "done" && commandIsAutoApprovable(cell.toolName, cell.input)

  // A failure's first line, and the first line of a result whose header chip
  // only carries a size. Both land under the header where they have room.
  let detail: ToolCardDetail | null = null
  if (descriptor && isDetailDescriptor(descriptor)) {
    detail = { text: formatResultDescriptor(descriptor), tone: descriptor.tone }
  } else if (
    collapsed &&
    cell.status === "done" &&
    cell.result != null &&
    !compactShell &&
    // A context tool's chip already says how much came back, and the first line
    // of a file or a match list adds nothing. Preview the tools whose output IS
    // the answer (a shell command, an MCP call, a subagent) instead.
    !isContextTool(cell.toolName)
  ) {
    const preview = resultPreview(cell.result)
    if (preview) detail = { text: preview, tone: "neutral" }
  }

  // A diff renders whether or not the card is collapsed, so only a hidden result
  // body makes the card collapsible. Showing a caret next to an always-visible
  // diff would advertise an expansion that reveals nothing.
  const collapsible = diff.length === 0 && hasUsefulResult

  // Some protocol adapters supply neither a usable input summary nor a result.
  // Say so on non-subagent cards, instead of reducing a settled card to a bare tool name.
  const missingDetails =
    !isSubagent &&
    (cell.status === "done" || cell.status === "error") &&
    !summary &&
    !chip &&
    !detail
      ? cell.status === "error"
        ? "failed · no error details"
        : "completed · no details"
      : ""

  return {
    summary,
    hasUsefulResult,
    diff,
    diffLang,
    diffPreview,
    descriptor,
    chip,
    detail,
    collapsible,
    missingDetails,
    subagent,
  }
}

// ── Expanded tool result body preparation ─────────────────────────────────────

export interface PrepareToolResultBodyOptions {
  result: unknown
  toolName?: string
  input?: Record<string, unknown>
  /** Explicit highlight.js language id; inferred from `toolName` + `input` when omitted. */
  lang?: string
  prefs: ResolvedRenderConfig
  palette?: ThemePalette
  maxWidth: number
  /** Columns consumed by the enclosing left rule / indent (default: 4). */
  gutterWidth?: number
  /** Preview mode (default: true) uses structured outlines and truncates wide lines.
   *  Verbatim mode (`false`, for `/transcript` pager and export) keeps raw text untruncated. */
  preview?: boolean
  /**
   * A find match to keep on screen: `line` is the match's line in
   * `resultToText(result)` — the text `/search` and find scan — and `needle`
   * the lowercased query. The body then shows that text (not the structured
   * outline), slides the line cap's window so the match line is inside it, and
   * never shortens the match line, so the matched text is readable.
   */
  focus?: { line: number; needle?: string }
}

export interface PreparedToolResultBody {
  /** Rendered lines (highlighted and line-numbered per `prefs`). */
  lines: string[]
  /** True when inline syntax highlighting applied ANSI colours to `lines`. */
  colored: boolean
  /** Total normalized line count before capping. */
  totalLines: number
  /** Lines omitted before the shown window (`0` unless a focus moved it). */
  skippedLines: number
  /** Lines omitted past the line cap (`0` when all lines fit). */
  hiddenLines: number
  /** True when `totalLines > prefs.pagerThresholdLines`. */
  tooBig: boolean
  /** True when at least one visible line was truncated to `bodyWidth`. */
  clipped: boolean
  /** Effective 1-based starting line offset extracted from tool input. */
  startLine: number
  /** Effective line cap applied to rendering. */
  maxLines: number
  /** Available display columns per body line after gutter and line-number margin. */
  bodyWidth: number
  /** Raw visible lines after line-capping and before width truncation. */
  visibleLines: string[]
  /** Index of the focused line inside `visibleLines`, when a focus applied. */
  focusIndex?: number
  /** Visible lines after width truncation (identical to `visibleLines` when `preview === false`). */
  fittedLines: string[]
}

function safeResultText(result: unknown, preview: boolean): string {
  try {
    return preview ? toolResultPreviewText(elideImageData(result)) : resultToText(result)
  } catch {
    return "[unavailable tool result]"
  }
}

/**
 * The line of the rendered body that holds a match found on line `line` of
 * the unsanitized search text. Sanitizing turns a lone carriage return (a
 * progress bar redrawing itself) into a line break, so one searched line can
 * become several rendered ones; the match is on the first of them that holds
 * the needle.
 */
function renderedFocusLine(text: string, line: number, needle: string | undefined): number {
  const source = text.split("\n")
  const physical = (index: number): string[] => {
    const raw = source[index] ?? ""
    // A CRLF line break was split on its `\n`; its `\r` is not a line of its own.
    return sanitizeTerminalText(raw.endsWith("\r") ? raw.slice(0, -1) : raw).split("\n")
  }
  let rendered = 0
  for (let index = 0; index < Math.min(line, source.length); index++) {
    rendered += physical(index).length
  }
  const segments = physical(line)
  const at = needle ? segments.findIndex((segment) => segment.toLowerCase().includes(needle)) : -1
  return rendered + Math.max(0, at)
}

/**
 * Prepare an expanded tool result body for rendering: trailing-`\n`
 * normalization, `startLine` extraction (`offset` / `start_line` / `startLine`),
 * `pagerThresholdLines` cap, width fitting, and syntax highlighting / line
 * numbering. Returns `null` when the result produces no text.
 */
export function prepareToolResultBody(
  opts: PrepareToolResultBodyOptions
): PreparedToolResultBody | null {
  const { result, toolName, input, prefs, palette, maxWidth, focus } = opts
  const preview = opts.preview ?? true
  const gutterWidth = opts.gutterWidth ?? 4
  // A focused match was found in the searched text, so show that text.
  const source = safeResultText(result, preview && !focus)
  const text = sanitizeTerminalText(source)
  if (!text) return null

  // Strip a single trailing newline before counting/splitting so standard
  // `\n`-terminated tool outputs match `renderResultLines` and never display a
  // bogus `+1 more line hidden` note.
  const normalizedText = text.endsWith("\n") ? text.slice(0, -1) : text
  if (!normalizedText) return null

  const rawLines = normalizedText.split("\n")
  const totalLines = rawLines.length
  const tooBig = totalLines > prefs.pagerThresholdLines
  const maxLines = tooBig ? Math.min(prefs.toolResultMaxLines, 20) : prefs.toolResultMaxLines
  const windowSize = maxLines > 0 ? maxLines : totalLines
  const focusLine = focus
    ? Math.min(totalLines - 1, renderedFocusLine(source, focus.line, focus.needle))
    : undefined
  // Slide the window only when the focused line lies past it; keep a third of
  // the window above the match for context.
  const skippedLines =
    focusLine !== undefined && focusLine >= windowSize
      ? Math.max(0, Math.min(focusLine - Math.floor(windowSize / 3), totalLines - windowSize))
      : 0
  const visibleLines = rawLines.slice(skippedLines, skippedLines + windowSize)
  const focusIndex = focusLine === undefined ? undefined : focusLine - skippedLines

  // Wire optional starting line offset (`offset` / `start_line` / `startLine`) from tool input.
  const inputRec = input && typeof input === "object" ? input : null
  const rawStart = inputRec?.offset ?? inputRec?.start_line ?? inputRec?.startLine
  const startLine =
    typeof rawStart === "number" && Number.isFinite(rawStart) && rawStart >= 1
      ? Math.floor(rawStart)
      : 1

  const maxShownLine = startLine + Math.max(0, totalLines - 1)
  const bodyWidth = Math.max(
    1,
    maxWidth - gutterWidth - (prefs.fileLineNumbers ? String(maxShownLine).length + 3 : 0)
  )
  const fittedLines = preview
    ? visibleLines.map((line, index) =>
        // The focused line wraps instead: its match may sit past the width.
        index === focusIndex ? line : truncateToWidth(line, bodyWidth)
      )
    : visibleLines
  const clipped = fittedLines.some((line, index) => line !== visibleLines[index])

  const effectiveLang =
    opts.lang ?? (toolName && input ? toolResultLang(toolName, input) : undefined)
  const rendered = renderResultLines(fittedLines.join("\n"), {
    ...(effectiveLang ? { lang: effectiveLang } : {}),
    highlight: prefs.syntaxHighlightInline,
    lineNumbers: prefs.fileLineNumbers,
    ...(startLine + skippedLines > 1 ? { startLine: startLine + skippedLines } : {}),
    ...(palette ? { palette } : {}),
    maxLines,
  })
  const hiddenLines = totalLines - skippedLines - rendered.lines.length
  const colored = prefs.syntaxHighlightInline && Boolean(effectiveLang)

  return {
    lines: rendered.lines,
    colored,
    totalLines,
    skippedLines,
    hiddenLines,
    tooBig,
    clipped,
    startLine,
    maxLines,
    bodyWidth,
    visibleLines,
    fittedLines,
    ...(focusIndex !== undefined && focusIndex < visibleLines.length ? { focusIndex } : {}),
  }
}

// ── CanonicalContentPart descriptor ───────────────────────────────────────────

export interface ContentSourceItem {
  id: string
  /** 1-based display index (`[1]`, `[2]`, …). */
  index: number
  label: string
  url?: string
  /** Defined only when `url` passes {@link isSafeHyperlink}. */
  safeUrl?: string
  /** Rounded percentage string (e.g. `"91%"`) when a numeric score is present. */
  scoreLabel?: string
  snippet?: string
}

export type ContentPartDescriptor =
  | {
      type: "sources"
      header: string
      sources: ContentSourceItem[]
      target: string
    }
  | {
      type: "file"
      header: string
      uri: string
      preview?: string
      commandHint: string
      target: string
    }
  | {
      type: "a2ui"
      header: string
      sourceLabel: string
      commandHint: string
      target: string
    }
  | {
      type: "artifact-ref"
      header: string
      commandHint: string
      target: string
    }
  | {
      type: "canvas-ref"
      header: string
      commandHint: string
      target: string
    }
  | {
      type: "custom"
      header: string
      summary: string
      commandHint: string
      target: string
    }

/** Shared metadata/header/target descriptor for all 6 `CanonicalContentPart` kinds. */
export function describeContentPart(
  part: CanonicalContentPart,
  partId: string
): ContentPartDescriptor {
  switch (part.type) {
    case "sources":
      return {
        type: "sources",
        header: `Sources (${part.sources.length})`,
        sources: part.sources.map((source, index) => ({
          id: source.id,
          index: index + 1,
          label: source.title ?? source.origin ?? source.url ?? source.id,
          ...(source.url ? { url: source.url } : {}),
          ...(source.url && isSafeHyperlink(source.url) ? { safeUrl: source.url } : {}),
          ...(typeof source.score === "number"
            ? { scoreLabel: `${Math.round(source.score * 100)}%` }
            : {}),
          ...(source.snippet ? { snippet: source.snippet } : {}),
        })),
        target: `view:${partId}`,
      }
    case "file":
      return {
        type: "file",
        header: [
          `File · ${part.name}`,
          ...(part.mediaType ? [part.mediaType] : []),
          ...(typeof part.size === "number" ? [formatBytes(part.size)] : []),
        ].join(" · "),
        uri: part.uri,
        ...(part.preview ? { preview: part.preview } : {}),
        commandHint: `/open ${partId} · /view ${partId}`,
        target: `open:${partId}`,
      }
    case "a2ui":
      return {
        type: "a2ui",
        header: `A2UI surface · ${part.surfaceId}`,
        sourceLabel: `Source: ${part.source}`,
        commandHint: `/view ${partId}`,
        target: `view:${partId}`,
      }
    case "artifact-ref":
      return {
        type: "artifact-ref",
        header: `Artifact · ${part.title ?? part.artifactId}`,
        commandHint: `/view ${partId}`,
        target: `view:${partId}`,
      }
    case "canvas-ref":
      return {
        type: "canvas-ref",
        header: `Canvas · ${part.title ?? part.canvasId}`,
        commandHint: `/open ${partId}`,
        target: `open:${partId}`,
      }
    case "custom":
      return {
        type: "custom",
        header: part.customType,
        summary: part.summary,
        commandHint: `Structured fallback · /view ${partId}`,
        target: `view:${partId}`,
      }
  }
}
