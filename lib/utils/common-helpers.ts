/**
 * Shared foundation helpers consolidated across `components/`.
 * Pure, dependency-free, SSR/public-route safe (never imports `@/lib/tauri` or stores).
 */

/**
 * Extract a human-readable error message from an unknown thrown value.
 * When `fallback` is supplied, returns `fallback` if `error` is not an `Error`
 * with a non-empty message (or if `error` is a blank string).
 */
export function toErrorMessage(error: unknown, fallback?: string): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string" && error.length > 0) return error
  if (fallback !== undefined) return fallback
  return String(error)
}

/**
 * Allow only `http:` or `https:` URLs in clickable links; refuse `javascript:`,
 * `data:`, `file:`, and malformed URLs.
 */
export function safeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.href
    return null
  } catch {
    return null
  }
}

export interface HostOfOptions {
  /** Include `:port` (uses `URL.host` when true, `URL.hostname` when false). Defaults to `true`. */
  includePort?: boolean
  /** Strip a leading `www.` prefix. Defaults to `false`. */
  stripWww?: boolean
}

/**
 * Extract the display host from a URL string, falling back to the original
 * string (or `""` for nullish input) if parsing fails.
 */
export function hostOf(url: string | null | undefined, options: HostOfOptions = {}): string {
  if (!url) return ""
  const { includePort = true, stripWww = false } = options
  try {
    const parsed = new URL(url)
    const host = includePort ? parsed.host : parsed.hostname
    return stripWww ? host.replace(/^www\./, "") : host
  } catch {
    return url
  }
}

/**
 * Read a `File` as UTF-8 text via `FileReader` when available (consistent
 * across browsers and jsdom), falling back to `File.text()` in environments
 * without `FileReader`.
 */
export function readFileText(file: File): Promise<string> {
  if (typeof FileReader !== "undefined") {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onerror = () => reject(reader.error ?? new Error("unreadable"))
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "")
      reader.readAsText(file)
    })
  }
  if (typeof file.text === "function") return file.text()
  return Promise.reject(new Error("unreadable"))
}

/**
 * JSON-stringify with graceful fallback for circular objects or `undefined`.
 */
export function safeStringify(value: unknown, space = 2): string {
  try {
    return JSON.stringify(value, null, space) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * Parse a comma-separated tag string into trimmed, non-empty, unique tags
 * preserving first-seen order.
 */
export function parseTags(raw: string): string[] {
  const seen = new Set<string>()
  for (const part of raw.split(",")) {
    const trimmed = part.trim()
    if (trimmed) seen.add(trimmed)
  }
  return [...seen]
}

/**
 * Parse a numeric text buffer into a rounded positive integer (`> 0`), or
 * `undefined` when empty, non-finite, or `<= 0`.
 */
export function parsePositiveInt(buffer: string): number | undefined {
  const trimmed = buffer.trim()
  if (!trimmed) return undefined
  const n = Number(trimmed)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
}
