/**
 * Zero-dependency scalar/guard primitives shared across every TUI layer
 * (`format/`, `a2ui/`, `components/`, `hooks/`, `mention/`, `runtime/`, root)
 * without pulling in Dexie, Ink, or Node built-ins.
 */

/** Extract a human-readable message from an unknown thrown value. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

/** True when `value` is a non-null, non-array plain object record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Clamp a numeric value into `[lo, hi]` (assumes `lo <= hi`). */
export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}

/**
 * Truncate `text` to at most `max` UTF-16 code units, appending `…` when cut.
 * Trims surrounding whitespace by default; pass `trim: false` to preserve
 * leading/trailing spaces verbatim.
 */
export function truncate(text: string, max = 60, opts: { trim?: boolean } = {}): string {
  const s = opts.trim === false ? text : text.trim()
  if (max <= 0 || s.length <= max) return s
  return `${s.slice(0, Math.max(0, max - 1))}…`
}

/** Compact pass/fail glyph (`✓` / `✗`) for diagnostic and status readouts. */
export function checkMark(ok: boolean): string {
  return ok ? "✓" : "✗"
}
