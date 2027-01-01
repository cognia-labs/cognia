// Shared output-truncation primitives for built-in tools.
//
// Two distinct, intentionally-different contracts the tools rely on:
//   - headTruncate: keep the HEAD + a trailing "… (truncated)" marker. Used by
//     git (read-only command output) and shell_execute_advanced. The `inclusive`
//     option selects the truncation predicate so both call sites keep their exact
//     boundary behaviour (git: length > max; shell-advanced: length >= max).
//   - tailTruncate: keep the TAIL — the end carries the verdict for shell runs.
//     Used by the core `bash` tool.
//
// headBytes / tailBytes cut to a size in UTF-8 bytes, for budgets that stand
// for tokens; they never split a character.

export interface Truncated {
  text: string
  truncated: boolean
}

export interface HeadTruncateOptions {
  /** Appended when the text was cut. */
  marker?: string
  /** Truncate when `length >= max` (shell-advanced) instead of the default `length > max` (git). */
  inclusive?: boolean
}

/** Keep the first `max` chars; append `marker` when truncated. */
export function headTruncate(
  text: string,
  max: number,
  { marker = "\n... (truncated)", inclusive = false }: HeadTruncateOptions = {}
): Truncated {
  const over = inclusive ? text.length >= max : text.length > max
  if (!over) return { text, truncated: false }
  return { text: text.slice(0, max) + marker, truncated: true }
}

/** The longest head of `text` within `maxBytes`. */
export function headBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text
  return text.slice(0, new TextEncoder().encodeInto(text, new Uint8Array(maxBytes)).read)
}

/** The longest tail of `text` within `maxBytes`. */
export function tailBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text)
  if (bytes.length <= maxBytes) return text
  let start = bytes.length - maxBytes
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++
  return bytes.toString("utf8", start)
}

/** Default tail budget — mirrors the core bash tool's MAX_OUTPUT_CHARS. */
export const DEFAULT_TAIL_MAX = 30_000

/** Keep the last `max` chars, prefixed with a dropped-count note when truncated. */
export function tailTruncate(text: string, max: number = DEFAULT_TAIL_MAX): Truncated {
  if (text.length <= max) return { text, truncated: false }
  return {
    text: `… (${text.length - max} earlier characters dropped)\n${text.slice(-max)}`,
    truncated: true,
  }
}
