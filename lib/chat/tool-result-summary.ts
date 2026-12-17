/**
 * Pure helpers that distill a tool call's *result* (output / errorText) into a
 * compact descriptor for the agent-flow display — e.g. grep → "12 matches",
 * glob → "3 files", edit → "+5 −2", read → "320 lines". Complements
 * {@link summarizeToolCall} (which summarizes the *input* target).
 *
 * Framework-free and i18n-neutral on purpose: it returns a structured
 * descriptor and lets the row/header component map `kind` → a translated label,
 * so the same logic stays trivially unit-testable without React or next-intl.
 *
 * Mirrors the CLI's `cli/src/tui/format/tools.ts` result helpers, adapted to
 * the web `ToolUIPart` shape (string output, MCP content-block arrays, objects).
 */

import { parseUnifiedPatch } from "@/lib/git/unified-patch"
import { stripReadLineNumbers } from "./read-line-numbers"
import { normalizeToolName, type ToolPartLike } from "./tool-summary"

/** Structured result summary; the component resolves `kind` to an i18n label. */
export type ToolResultDescriptor =
  | { kind: "diff"; added: number; removed: number; tone: "success" }
  | { kind: "matches"; count: number; tone: "neutral" }
  | { kind: "files"; count: number; tone: "neutral" }
  | { kind: "entries"; count: number; tone: "neutral" }
  | { kind: "lines"; count: number; tone: "neutral" }
  | { kind: "error"; preview: string; tone: "error" }

/** Diff-style tools whose +/− line counts come from the *input*. */
const DIFF_TOOLS = new Set([
  "edit",
  "write",
  "multiedit",
  "multi_edit",
  "str_replace",
  "create",
  "apply_patch",
])

/**
 * Count the lines of a block of text the way an editor numbers them: an empty
 * string is zero lines, blank lines count, and a trailing newline ends the last
 * line rather than starting another (`"a\n\nb\n"` is 3). Every tool row's
 * "N lines" reads this, so the same file never says two different numbers.
 */
export function countLines(text: string): number {
  if (text.length === 0) return 0
  let lines = 1
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    lines++
  }
  return text.endsWith("\n") ? lines - 1 : lines
}

/** Count non-blank lines — the natural "how many results" measure. */
function countNonBlankLines(text: string): number {
  const nonWhitespace = /\S/g
  let lines = 0
  while (nonWhitespace.test(text)) {
    lines++
    const newline = text.indexOf("\n", nonWhitespace.lastIndex)
    if (newline === -1) break
    nonWhitespace.lastIndex = newline + 1
  }
  return lines
}

/**
 * Coerce an arbitrary tool result to plain text: a string verbatim, an MCP
 * content-block array by joining its `text` blocks, anything else by JSON.
 */
export function coerceResultText(result: unknown): string {
  if (result == null) return ""
  if (typeof result === "string") return result
  if (Array.isArray(result)) {
    const texts = result
      .map((b) =>
        b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string"
          ? (b as { text: string }).text
          : ""
      )
      .filter(Boolean)
    if (texts.length > 0) return texts.join("\n")
  }
  try {
    return JSON.stringify(result)
  } catch {
    return String(result)
  }
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined
}

/** Added / removed line counts for a diff tool, derived from its input. */
export function diffCounts(
  name: string,
  input: Record<string, unknown> | undefined
): { added: number; removed: number } {
  if (!input) return { added: 0, removed: 0 }
  const lower = name.toLowerCase()
  if (lower === "write" || lower === "create") {
    const content = asString(input.content) ?? asString(input.new_string) ?? ""
    return { added: countLines(content), removed: 0 }
  }
  if (lower === "apply_patch") {
    const patch = asString(input.patch)
    let added = 0
    let removed = 0
    for (const file of patch ? parseUnifiedPatch(patch) : []) {
      added += file.added
      removed += file.removed
    }
    return { added, removed }
  }
  if (lower === "multiedit" || lower === "multi_edit") {
    let added = 0
    let removed = 0
    const edits = Array.isArray(input.edits) ? input.edits : []
    for (const e of edits) {
      if (!e || typeof e !== "object") continue
      const er = e as Record<string, unknown>
      added += countLines(asString(er.new_string) ?? "")
      removed += countLines(asString(er.old_string) ?? "")
    }
    return { added, removed }
  }
  // edit / str_replace
  const oldStr = asString(input.old_string) ?? ""
  const newStr = asString(input.new_string) ?? ""
  return { added: countLines(newStr), removed: countLines(oldStr) }
}

/** A one-line preview of an (error) result, trimmed to `max` chars. */
export function resultErrorPreview(result: unknown, max = 80): string {
  const text = coerceResultText(result)
  const start = text.search(/\S/)
  if (start === -1) return ""
  const newline = text.indexOf("\n", start)
  const line = text.slice(start, newline === -1 ? undefined : newline).trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** Structured verification batch conclusion extracted for UI/audit/telemetry. */
export interface VerificationConclusionSummary {
  toolStatus: "ok"
  conclusion: "passed" | "failed" | "incomplete"
  status: "batch_passed" | "batch_failed" | "incomplete"
  reason: string
  pending: string[]
  summary: {
    total: number
    passed: number
    failed: number
    timed_out: number
    cancelled: number
    denied: number
    invalid: number
    not_executed: number
  } | null
}

/**
 * Extract the structured verification conclusion from a `verification_batch`
 * tool output so UI, audit, and telemetry can read `conclusion` directly
 * without conflating `batch_failed` with a tool execution error.
 */
export function extractVerificationConclusion(
  output: unknown
): VerificationConclusionSummary | null {
  const text = coerceResultText(output)
  if (!text || !text.startsWith("{")) return null
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (!parsed || typeof parsed !== "object") return null
    const status = parsed.status
    if (status !== "batch_passed" && status !== "batch_failed" && status !== "incomplete") {
      return null
    }
    const conclusion =
      parsed.conclusion === "passed" ||
      parsed.conclusion === "failed" ||
      parsed.conclusion === "incomplete"
        ? parsed.conclusion
        : status === "batch_passed"
          ? "passed"
          : status === "batch_failed"
            ? "failed"
            : "incomplete"
    const pending = Array.isArray(parsed.pending)
      ? parsed.pending.filter((item): item is string => typeof item === "string")
      : []
    const rawSummary = parsed.summary
    const summary =
      rawSummary && typeof rawSummary === "object" && !Array.isArray(rawSummary)
        ? {
            total: Number((rawSummary as Record<string, unknown>).total ?? 0),
            passed: Number((rawSummary as Record<string, unknown>).passed ?? 0),
            failed: Number((rawSummary as Record<string, unknown>).failed ?? 0),
            timed_out: Number((rawSummary as Record<string, unknown>).timed_out ?? 0),
            cancelled: Number((rawSummary as Record<string, unknown>).cancelled ?? 0),
            denied: Number((rawSummary as Record<string, unknown>).denied ?? 0),
            invalid: Number((rawSummary as Record<string, unknown>).invalid ?? 0),
            not_executed: Number((rawSummary as Record<string, unknown>).not_executed ?? 0),
          }
        : null
    return {
      toolStatus: "ok",
      conclusion,
      status,
      reason: typeof parsed.reason === "string" ? parsed.reason : "",
      pending,
      summary,
    }
  } catch {
    return null
  }
}

/**
 * Produce a compact descriptor of a tool call's result, or `null` when there's
 * nothing useful to show yet (still streaming, no natural summary, empty
 * output). Never throws.
 */
export function describeToolResult(part: ToolPartLike): ToolResultDescriptor | null {
  const name = normalizeToolName(part).toLowerCase()
  const input = (part.input ?? undefined) as Record<string, unknown> | undefined

  // Errored tools: show the first line of the failure regardless of tool type.
  if (part.state === "output-error") {
    const preview = resultErrorPreview(
      (part as { errorText?: unknown }).errorText ?? (part as { output?: unknown }).output
    )
    return preview ? { kind: "error", preview, tone: "error" } : null
  }

  // Diff tools summarise the proposed change from the input once completed.
  if (DIFF_TOOLS.has(name)) {
    if (part.state !== "output-available") return null
    const { added, removed } = diffCounts(name, input)
    if (added === 0 && removed === 0) return null
    return { kind: "diff", added, removed, tone: "success" }
  }

  // Output-derived counts are only meaningful once the result has arrived.
  if (part.state !== "output-available") return null
  const text = coerceResultText((part as { output?: unknown }).output)
  if (!text) return null

  if (name === "grep" || name === "search") {
    return { kind: "matches", count: countNonBlankLines(text), tone: "neutral" }
  }
  if (name === "glob") {
    return { kind: "files", count: countNonBlankLines(text), tone: "neutral" }
  }
  if (name === "ls" || name === "list") {
    return { kind: "entries", count: countNonBlankLines(text), tone: "neutral" }
  }
  if (name === "read") {
    // Count the file's lines, not the tool's paging hint appended after a
    // numbered listing — the card under this chip renders exactly that code.
    const listing = stripReadLineNumbers(text)
    return { kind: "lines", count: countLines(listing ? listing.code : text), tone: "neutral" }
  }
  if (name === "bash" || name === "shell") {
    return { kind: "lines", count: countLines(text), tone: "neutral" }
  }
  if (name === "verification_batch") {
    const verification = extractVerificationConclusion(text)
    if (verification) {
      const s = verification.summary
      if (verification.conclusion === "failed") {
        const preview = s ? `batch_failed (${s.failed}/${s.total} failed)` : "batch_failed"
        return { kind: "error", preview, tone: "error" }
      }
      if (verification.conclusion === "incomplete") {
        const suffix =
          verification.pending.length > 0 ? `, ${verification.pending.length} pending` : ""
        const preview = s
          ? `incomplete (${s.passed}/${s.total} passed${suffix})`
          : `incomplete${suffix ? ` (${verification.pending.length} pending)` : ""}`
        return { kind: "error", preview, tone: "error" }
      }
      return { kind: "entries", count: s?.total ?? 1, tone: "neutral" }
    }
  }

  // Any other completed tool that produced output text still gets a size hint —
  // a raw line count — so *every* collapsed row shows some result volume, matching
  // the TUI's "N lines" hint rather than leaving generic/MCP tools blank.
  return { kind: "lines", count: countLines(text), tone: "neutral" }
}
