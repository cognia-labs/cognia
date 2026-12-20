/**
 * Canvas Utilities - Shared utility functions for Canvas components
 */

import type { CollaborationConnectionState } from "@/types/canvas/panel"
import type {
  CanvasPerformanceMode,
  CanvasSuggestion,
} from "@cognia/plugin-contract/types/artifact/artifact"

/**
 * Format a date relative to now (e.g., "just now", "5 minutes ago", "3 days ago")
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function formatRelativeDate(date: Date, t: (key: string, params?: any) => string): string {
  const now = new Date()
  const d = new Date(date)
  const diffMs = now.getTime() - d.getTime()
  const diffMins = Math.floor(diffMs / 60000)
  const diffHours = Math.floor(diffMs / 3600000)
  const diffDays = Math.floor(diffMs / 86400000)

  if (diffMins < 1) return t("justNow")
  if (diffMins < 60) return t("minutesAgo", { count: diffMins })
  if (diffHours < 24) return t("hoursAgo", { count: diffHours })
  if (diffDays < 7) return t("daysAgo", { count: diffDays })
  return d.toLocaleDateString()
}

/**
 * Get date key for grouping (uses local date)
 */
export function getDateKey(date: Date): string {
  return new Date(date).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  })
}

/**
 * Format file size in human-readable format
 */
export function formatFileSize(bytes: number): string {
  if (bytes === 0) return "0 B"
  const k = 1024
  const sizes = ["B", "KB", "MB", "GB"]
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`
}

/**
 * Get file extension mapping for export
 */
export const FILE_EXTENSION_MAP: Record<string, string> = {
  javascript: "js",
  typescript: "ts",
  python: "py",
  html: "html",
  css: "css",
  json: "json",
  markdown: "md",
  jsx: "jsx",
  tsx: "tsx",
  sql: "sql",
  bash: "sh",
  yaml: "yaml",
  xml: "xml",
}

/**
 * Get Monaco language mapping
 */
export const MONACO_LANGUAGE_MAP: Record<string, string> = {
  javascript: "javascript",
  typescript: "typescript",
  python: "python",
  html: "html",
  css: "css",
  json: "json",
  markdown: "markdown",
  jsx: "javascript",
  tsx: "typescript",
  sql: "sql",
  bash: "shell",
  yaml: "yaml",
  xml: "xml",
}

/**
 * Get Monaco language for a given language string
 */
export function getMonacoLanguage(language: string): string {
  return MONACO_LANGUAGE_MAP[language] || "plaintext"
}

/**
 * Get file extension for a given language
 */
export function getFileExtension(language: string): string {
  return FILE_EXTENSION_MAP[language] || "txt"
}

/**
 * Calculate document statistics
 */
export function calculateDocumentStats(content: string): {
  lines: number
  words: number
  chars: number
} {
  if (!content) return { lines: 0, words: 0, chars: 0 }
  const lines = content.split("\n").length
  const words = content.trim() ? content.trim().split(/\s+/).length : 0
  const chars = content.length
  return { lines, words, chars }
}

/**
 * Count lines in content without allocating a temporary array
 */
export function countLines(content: string): number {
  if (!content) return 0
  return (content.match(/\n/g) || []).length + 1
}

export const CANVAS_LARGE_DOCUMENT_THRESHOLDS = {
  largeChars: 50000,
  veryLargeChars: 200000,
  largeLines: 1500,
  veryLargeLines: 5000,
} as const

export interface CanvasPerformanceProfile {
  mode: CanvasPerformanceMode
  lineCount: number
  charCount: number
  outlineRefresh: "eager" | "deferred" | "manual"
  symbolParseDebounceMs: number
  showStickyScroll: boolean
  showDegradedModeNotice: boolean
}

export function getCanvasPerformanceProfile(content: string): CanvasPerformanceProfile {
  const charCount = content.length
  const lineCount = countLines(content)

  if (
    charCount > CANVAS_LARGE_DOCUMENT_THRESHOLDS.veryLargeChars ||
    lineCount > CANVAS_LARGE_DOCUMENT_THRESHOLDS.veryLargeLines
  ) {
    return {
      mode: "very-large",
      lineCount,
      charCount,
      outlineRefresh: "manual",
      symbolParseDebounceMs: 1500,
      showStickyScroll: false,
      showDegradedModeNotice: true,
    }
  }

  if (
    charCount > CANVAS_LARGE_DOCUMENT_THRESHOLDS.largeChars ||
    lineCount > CANVAS_LARGE_DOCUMENT_THRESHOLDS.largeLines
  ) {
    return {
      mode: "large",
      lineCount,
      charCount,
      outlineRefresh: "deferred",
      symbolParseDebounceMs: 900,
      showStickyScroll: true,
      showDegradedModeNotice: true,
    }
  }

  return {
    mode: "standard",
    lineCount,
    charCount,
    outlineRefresh: "eager",
    symbolParseDebounceMs: 500,
    showStickyScroll: true,
    showDegradedModeNotice: false,
  }
}

/**
 * Check if a document is considered large (for optimization purposes)
 */
export function isLargeDocument(
  content: string,
  threshold: number = CANVAS_LARGE_DOCUMENT_THRESHOLDS.largeChars
): boolean {
  return content.length > threshold
}

/**
 * Truncate text with ellipsis
 */
export function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  return text.slice(0, maxLength - 3) + "..."
}

/**
 * Check if a language is compatible with the V0 Designer
 */
export function isDesignerCompatible(language: string): boolean {
  return ["jsx", "tsx", "html", "javascript", "typescript"].includes(language)
}

/**
 * Get CSS color class for collaboration connection state
 */
export function getConnectionStatusColor(state: CollaborationConnectionState): string {
  switch (state) {
    case "connected":
      return "text-green-500"
    case "connecting":
      return "text-yellow-500"
    case "error":
      return "text-red-500"
    default:
      return "text-muted-foreground"
  }
}

/**
 * Apply an anchored Canvas AI suggestion to `content` using 1-based inclusive
 * line coordinates (and optional 1-based column coordinates), verifying
 * `originalText` when provided so stale or shifted suggestions never corrupt
 * unrelated lines (W03). Returns `null` when the suggestion cannot be safely
 * matched.
 */
export function applyCanvasSuggestionToContent(
  content: string,
  suggestion: Pick<CanvasSuggestion, "range" | "originalText" | "suggestedText">
): string | null {
  const usesCrlf = /\r\n/.test(content)
  const normalized = usesCrlf ? content.replace(/\r\n/g, "\n") : content
  const original = (suggestion.originalText ?? "").replace(/\r\n/g, "\n")
  const suggested = suggestion.suggestedText.replace(/\r\n/g, "\n")
  const restoreEol = (text: string) => (usesCrlf ? text.replace(/\n/g, "\r\n") : text)

  const lines = normalized.split("\n")
  if (lines.length === 0) return null

  const rawStartLine = Math.max(1, Math.floor(suggestion.range.startLine))
  const rawEndLine = Math.max(rawStartLine, Math.floor(suggestion.range.endLine))

  const replaceUniqueInDocument = (): string | null => {
    if (!original) return null
    const first = normalized.indexOf(original)
    if (first === -1) return null
    if (normalized.indexOf(original, first + 1) !== -1) return null
    return restoreEol(
      `${normalized.slice(0, first)}${suggested}${normalized.slice(first + original.length)}`
    )
  }

  if (rawStartLine > lines.length) {
    return replaceUniqueInDocument()
  }

  const startIdx = rawStartLine - 1
  const endIdx = Math.min(lines.length - 1, rawEndLine - 1)

  // Column-scoped splice when 1-based column bounds are supplied.
  const { startColumn, endColumn } = suggestion.range
  if (
    typeof startColumn === "number" &&
    typeof endColumn === "number" &&
    Number.isFinite(startColumn) &&
    Number.isFinite(endColumn) &&
    startColumn >= 1 &&
    endColumn >= 1
  ) {
    const lineStartOffsets: number[] = []
    let offset = 0
    for (const line of lines) {
      lineStartOffsets.push(offset)
      offset += line.length + 1
    }
    const startColIdx = Math.min(lines[startIdx].length, Math.max(0, Math.floor(startColumn) - 1))
    const endColIdx = Math.min(lines[endIdx].length, Math.max(0, Math.floor(endColumn) - 1))
    const from = lineStartOffsets[startIdx] + startColIdx
    const to = lineStartOffsets[endIdx] + endColIdx
    if (to >= from) {
      const span = normalized.slice(from, to)
      if (!original || span === original) {
        return restoreEol(`${normalized.slice(0, from)}${suggested}${normalized.slice(to)}`)
      }
    }
  }

  const targetBlock = lines.slice(startIdx, endIdx + 1).join("\n")

  if (!original || targetBlock === original) {
    // Pure line deletion: omit removed lines rather than leaving a phantom blank line.
    const middle = suggested === "" && original.length > 0 ? [] : [suggested]
    return restoreEol(
      [...lines.slice(0, startIdx), ...middle, ...lines.slice(endIdx + 1)].join("\n")
    )
  }

  // Model quoted an inline fragment within the addressed line(s).
  const inlinePos = targetBlock.indexOf(original)
  if (inlinePos !== -1 && targetBlock.indexOf(original, inlinePos + 1) === -1) {
    const replacedBlock = `${targetBlock.slice(0, inlinePos)}${suggested}${targetBlock.slice(inlinePos + original.length)}`
    return restoreEol(
      [...lines.slice(0, startIdx), replacedBlock, ...lines.slice(endIdx + 1)].join("\n")
    )
  }

  // Fallback when edits shifted the anchor: only replace if `originalText` is
  // unambiguous in the whole document; otherwise refuse to corrupt wrong lines.
  return replaceUniqueInDocument()
}
