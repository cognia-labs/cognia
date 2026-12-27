/**
 * Classify `@<path>` attachment references by file extension so the build
 * orchestrator can route each to the right handler. The grammar mirrors the
 * image-only extractor it supersedes: an `@` token runs to the next whitespace.
 * A trailing sentence punctuation mark (`.,;:!?`) is naturally excluded because
 * the extension capture only accepts alphanumerics.
 */
import path from "node:path"

export type RefKind = "image" | "pdf" | "rich" | "text" | "unknown"

export const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"])

/** Binary/rich docs that must go through `lib/document` text extraction. */
export const RICH_EXTS = new Set([
  ".docx",
  ".doc",
  ".docm",
  ".xlsx",
  ".xls",
  ".xlsm",
  ".pptx",
  ".odt",
  ".ods",
  ".odp",
  ".epub",
  ".rtf",
  ".html",
  ".htm",
])

/** Plain-text & code formats read directly as UTF-8. */
export const TEXT_EXTS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".mdx",
  ".json",
  ".jsonc",
  ".csv",
  ".tsv",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".xml",
  ".log",
  ".env",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".swift",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".sql",
  ".css",
  ".scss",
  ".less",
])

/**
 * Two accepted reference forms:
 *
 *   - `@path/to/file.png` — the bare form. Requires a `.<alnum>` extension,
 *     because without one every `@mention` in ordinary prose would be read as a
 *     file. Cannot express a path containing a space.
 *   - `@"path/to/file"` — the quoted form. Delimited, so it needs no extension
 *     heuristic and accepts spaces. This is what the SDK emits for structured
 *     attachments, where the path is data rather than something a human typed.
 *
 * The bare form is listed first and matched first, so existing prompts are
 * unaffected. "Screen Shot 2026-01-01 at 10.14.32.png" and extension-less files
 * like `Makefile` are reachable only through the quoted form.
 */
const SKILL_OR_AGENT = /^(skill|agent):/

/**
 * Scripts written without spaces between words. In `请看@src/a.ts` the `@`
 * still opens a reference: no email address or identifier is spelled with
 * these characters, so the embedded-`@` rule below must not apply to them.
 * Source of the composer's popup and highlight boundaries too.
 */
export const UNSPACED_SCRIPT_CHAR = "\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Hangul}"
const UNSPACED_SCRIPT = new RegExp(`[${UNSPACED_SCRIPT_CHAR}]`, "u")
// A bare path may contain `@` (`node_modules/@types/…`), but an `@` right after
// CJK text opens the next reference: `看@a.ts和@b.ts` is two files.
const FILE_REF = new RegExp(
  String.raw`@"((?:\\"|[^"\n])+)"|@((?:[^\s"@]|(?<![${UNSPACED_SCRIPT_CHAR}])@)+\.[A-Za-z0-9]+)`,
  "gu"
)
/** A letter, digit or address/identifier punctuation glued to an `@` makes it ordinary text. */
const EMBEDDING_CHAR = /[\p{L}\p{N}_.$%+/@-]/u

/** Whether the `@` at `index` may start a reference, judged by the code point before it. */
export function atStartsReference(text: string, index: number): boolean {
  if (index === 0) return true
  // Step back over a whole surrogate pair (Han extension B and later).
  const unit = text.charCodeAt(index - 1)
  const at = index >= 2 && unit >= 0xdc00 && unit <= 0xdfff ? index - 2 : index - 1
  const prev = String.fromCodePoint(text.codePointAt(at) ?? 0)
  return UNSPACED_SCRIPT.test(prev) || !EMBEDDING_CHAR.test(prev)
}

/** Source spans shared by extraction and historical-context escaping. */
export function extractFileRefSpans(
  prompt: string
): Array<{ ref: string; start: number; end: number }> {
  const refs: Array<{ ref: string; start: number; end: number }> = []
  for (const m of prompt.matchAll(FILE_REF)) {
    const start = m.index
    // An @ embedded in an email, URL, or identifier is ordinary text, not a file request.
    if (!atStartsReference(prompt, start)) continue
    // Quotes delimit an exact filesystem name. Removing a leading or trailing
    // space can silently redirect a completion to a different file.
    const ref = m[1]?.replaceAll('\\"', '"') ?? m[2]?.trim()
    if (!ref?.trim() || SKILL_OR_AGENT.test(ref)) continue
    refs.push({ ref, start, end: start + m[0].length })
  }
  return refs
}

export function extractFileRefs(prompt: string): string[] {
  return extractFileRefSpans(prompt).map(({ ref }) => ref)
}

export function classifyRef(ref: string): RefKind {
  const ext = path.extname(ref).toLowerCase()
  if (IMAGE_EXTS.has(ext)) return "image"
  if (ext === ".pdf") return "pdf"
  if (RICH_EXTS.has(ext)) return "rich"
  if (TEXT_EXTS.has(ext)) return "text"
  return "unknown"
}
