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
import { langFromPath } from "../markdown/highlight"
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
  const diffLang = diff.length > 0 ? langFromPath(diffFilePath(cell.input) ?? "") : undefined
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
}

export interface PreparedToolResultBody {
  /** Rendered lines (highlighted and line-numbered per `prefs`). */
  lines: string[]
  /** True when inline syntax highlighting applied ANSI colours to `lines`. */
  colored: boolean
  /** Total normalized line count before capping. */
  totalLines: number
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
 * Prepare an expanded tool result body for rendering: trailing-`\n`
 * normalization, `startLine` extraction (`offset` / `start_line` / `startLine`),
 * `pagerThresholdLines` cap, width fitting, and syntax highlighting / line
 * numbering. Returns `null` when the result produces no text.
 */
export function prepareToolResultBody(
  opts: PrepareToolResultBodyOptions
): PreparedToolResultBody | null {
  const { result, toolName, input, prefs, palette, maxWidth } = opts
  const preview = opts.preview ?? true
  const gutterWidth = opts.gutterWidth ?? 4
  const text = sanitizeTerminalText(safeResultText(result, preview))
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
  const visibleLines = rawLines.slice(0, maxLines > 0 ? maxLines : rawLines.length)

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
    ? visibleLines.map((line) => truncateToWidth(line, bodyWidth))
    : visibleLines
  const clipped = fittedLines.some((line, index) => line !== visibleLines[index])

  const effectiveLang =
    opts.lang ?? (toolName && input ? toolResultLang(toolName, input) : undefined)
  const rendered = renderResultLines(fittedLines.join("\n"), {
    ...(effectiveLang ? { lang: effectiveLang } : {}),
    highlight: prefs.syntaxHighlightInline,
    lineNumbers: prefs.fileLineNumbers,
    ...(startLine > 1 ? { startLine } : {}),
    ...(palette ? { palette } : {}),
    maxLines,
  })
  const hiddenLines = totalLines - rendered.lines.length
  const colored = prefs.syntaxHighlightInline && Boolean(effectiveLang)

  return {
    lines: rendered.lines,
    colored,
    totalLines,
    hiddenLines,
    tooBig,
    clipped,
    startLine,
    maxLines,
    bodyWidth,
    visibleLines,
    fittedLines,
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
