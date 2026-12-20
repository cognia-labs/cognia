/**
 * Pure helpers for rendering a tool/file result body with syntax highlighting,
 * optional line numbers, and a line-based cap. Shared by the inline transcript
 * view ({@link CellView}'s `ResultBody`) and the full-output pager so the look
 * is identical in both places. No Ink, no I/O — every input is injected, so the
 * whole module unit-tests without rendering.
 *
 * Reuses the existing highlight stack: {@link highlightCode} + {@link langFromPath}
 * + {@link paletteCodeTheme} (see `markdown/highlight.ts`).
 */
import { elideImageData } from "./result-images"
import { FILE_PATH_KEYS, firstStringRaw } from "./tools"
import { bareToolName } from "../markdown/diff"
import { highlightBlockLines, langFromPath, paletteCodeTheme } from "../markdown/highlight"
import type { ThemePalette } from "../theme/palette"

/** Shell-ish tools whose output we colour as a shell session. */
const SHELL_TOOLS = new Set(["bash", "shell", "sh"])
/** PowerShell-flavoured tool names (Windows shell-outs). */
const POWERSHELL_TOOLS = new Set(["powershell", "pwsh", "ps"])

/**
 * Infer a highlight.js language id for a tool's RESULT body. Shell tools colour
 * as `bash`/`powershell`; otherwise any path-like input field drives language
 * inference from its extension; everything else returns undefined (plain text).
 */
export function toolResultLang(
  toolName: string,
  input: Record<string, unknown>
): string | undefined {
  const name = bareToolName(toolName).toLowerCase()
  if (SHELL_TOOLS.has(name)) return "bash"
  if (POWERSHELL_TOOLS.has(name)) return "powershell"
  const path = firstStringRaw(input, FILE_PATH_KEYS)
  return path ? langFromPath(path) : undefined
}

export interface RenderResultOptions {
  /** highlight.js language id, or undefined to skip highlighting. */
  lang?: string
  /** Whether to syntax-highlight at all (the render pref toggle). */
  highlight?: boolean
  /** Prefix each line with a right-aligned 1-based line number. */
  lineNumbers?: boolean
  /** 1-based starting line number (e.g. from `read` offset, P35). Defaults to 1. */
  startLine?: number
  /** Palette for theme-aware code colours; falls back to cli-highlight default. */
  palette?: ThemePalette
  /** Max lines to emit; the remainder is reported as `hiddenLines`. */
  maxLines?: number
}

export interface RenderedResult {
  /** The rendered lines (highlighted + numbered as requested), capped. */
  lines: string[]
  /** How many lines were dropped by the `maxLines` cap (0 when none). */
  hiddenLines: number
  /** Total line count of the input before capping. */
  totalLines: number
}

/** Right-align a 1-based line number in a gutter wide enough for `total`. */
function gutter(n: number, width: number): string {
  return String(n).padStart(width) + " │ "
}

/**
 * Render a result body into display-ready lines. Highlighting (when enabled and
 * a language is known) is applied per the whole body so multi-line constructs
 * colour correctly, then split back into lines so line numbers and the cap apply
 * to the visible rows. Empty input yields an empty result.
 */
export function renderResultLines(text: string, opts: RenderResultOptions = {}): RenderedResult {
  const { lang, highlight = true, lineNumbers = false, startLine = 1, palette, maxLines } = opts
  if (text.length === 0) return { lines: [], hiddenLines: 0, totalLines: 0 }

  // Strip a single trailing newline before line counting/highlighting so
  // standard file/shell outputs ending in `\n` keep syntax highlighting instead
  // of triggering a split-length mismatch.
  const normalized = text.endsWith("\n") ? text.slice(0, -1) : text
  const hasCap = typeof maxLines === "number" && maxLines > 0
  const visibleRaw: string[] = []
  let totalLines = 0
  let start = 0
  while (start <= normalized.length) {
    const nl = normalized.indexOf("\n", start)
    totalLines += 1
    if (!hasCap || visibleRaw.length < maxLines) {
      visibleRaw.push(nl === -1 ? normalized.slice(start) : normalized.slice(start, nl))
    }
    if (nl === -1) break
    start = nl + 1
  }
  const cap = visibleRaw.length
  const hiddenLines = totalLines - cap
  let displayLines = visibleRaw
  if (highlight && lang && visibleRaw.length > 0) {
    const theme = palette ? paletteCodeTheme(palette) : undefined
    displayLines = highlightBlockLines(visibleRaw.join("\n"), lang, theme)
  }

  const baseLine = Number.isInteger(startLine) && startLine >= 1 ? startLine : 1
  const width = String(baseLine + totalLines - 1).length
  const out: string[] = []
  for (let i = 0; i < cap; i++) {
    out.push(lineNumbers ? gutter(baseLine + i, width) + displayLines[i] : displayLines[i])
  }
  return { lines: out, hiddenLines, totalLines }
}

/** Coerce an arbitrary tool result into its display text (string verbatim, else JSON, eliding base64 images). */
export function resultToText(result: unknown): string {
  if (result == null) return ""
  if (typeof result === "string") return result
  try {
    return JSON.stringify(elideImageData(result), null, 2)
  } catch {
    return String(result)
  }
}
