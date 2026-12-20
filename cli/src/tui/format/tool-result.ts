/**
 * One structured description of what a tool call *produced*, the terminal twin
 * of the GUI's `lib/chat/tool-result-summary.ts`. Both surfaces answer the same
 * question ("grep -> 12 matches", "edit -> +5 -2", "read -> 320 lines",
 * "failed -> first error line") from the same rules, so a transcript reads
 * identically in the app and in the CLI.
 *
 * Returns a descriptor rather than a string so the two TUI renderers, the Ink
 * `CellView` card and the plain-span `cellToTerminalBlock` used by the
 * virtualized viewport, can colour it themselves and never drift on the text.
 * Pure: no Ink, no I/O.
 */
import { countLines, type ToolResultDescriptor } from "@/lib/chat/tool-result-summary"
import { coerceResultText, diffStat, isDiffTool, resultPreview } from "./tools"
import { bareToolName } from "../markdown/diff"
import type { ToolCell } from "../state/types"

export { coerceResultText, type ToolResultDescriptor }

/** How a result chip should be tinted. */
export type ResultTone = "neutral" | "success" | "error"

/** Count non-blank lines without allocating a full split array on large outputs. */
function countNonBlankLines(text: string): number {
  let count = 0
  let start = 0
  while (start <= text.length) {
    const nl = text.indexOf("\n", start)
    const end = nl === -1 ? text.length : nl
    if (end > start && text.slice(start, end).trim().length > 0) {
      count += 1
    }
    if (nl === -1) break
    start = nl + 1
  }
  return count
}

export function describeToolResult(cell: ToolCell): ToolResultDescriptor | null {
  if (cell.status === "error") {
    const preview = resultPreview(cell.result, 72)
    return preview ? { kind: "error", preview, tone: "error" } : null
  }
  // A cancelled diff must NEVER show a green `+N -M` success chip.
  if (cell.status === "cancelled") return null

  if (isDiffTool(cell.toolName)) {
    const { added, removed } = diffStat(cell.toolName, cell.input)
    if (added === 0 && removed === 0) return null
    return { kind: "diff", added, removed, tone: "success" }
  }
  if (cell.status !== "done") return null

  const text = coerceResultText(cell.result)
  if (!text) return null

  switch (bareToolName(cell.toolName).toLowerCase()) {
    case "grep":
    case "search":
      return { kind: "matches", count: countNonBlankLines(text), tone: "neutral" }
    case "glob":
      return { kind: "files", count: countNonBlankLines(text), tone: "neutral" }
    case "ls":
    case "list":
      return { kind: "entries", count: countNonBlankLines(text), tone: "neutral" }
    default:
      return { kind: "lines", count: countLines(text), tone: "neutral" }
  }
}

/**
 * True for a descriptor that belongs on the detail line under the header rather
 * than in the header chip. A failure's first line is worth full width, and both
 * renderers must agree on where it goes or the same call reads differently in
 * the two layouts.
 */
export function isDetailDescriptor(descriptor: ToolResultDescriptor): boolean {
  return descriptor.kind === "error"
}

/** Render a descriptor as the one-line chip text both renderers print. */
export function formatResultDescriptor(descriptor: ToolResultDescriptor): string {
  switch (descriptor.kind) {
    case "diff": {
      const parts: string[] = []
      if (descriptor.added > 0) parts.push(`+${descriptor.added}`)
      if (descriptor.removed > 0) parts.push(`-${descriptor.removed}`)
      return parts.join(" ")
    }
    case "matches":
      return `${descriptor.count} match${descriptor.count === 1 ? "" : "es"}`
    case "files":
      return `${descriptor.count} file${descriptor.count === 1 ? "" : "s"}`
    case "entries":
      return `${descriptor.count} entr${descriptor.count === 1 ? "y" : "ies"}`
    case "lines":
      return `${descriptor.count} line${descriptor.count === 1 ? "" : "s"}`
    case "error":
      return descriptor.preview
  }
}

/**
 * Live size of a still-running tool's streamed output, for the running row's
 * progress chip. Mirrors the GUI's `describeRunningProgress`: only tools whose
 * output streams while the call is in flight (Bash stdout) yield a value.
 */
export function describeRunningProgress(cell: ToolCell): { lines: number; bytes: number } | null {
  if (cell.status !== "running") return null
  const text = coerceResultText(cell.result)
  if (!text) return null
  return { lines: countLines(text), bytes: text.length }
}
