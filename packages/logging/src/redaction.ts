import type { LoggerRedactionConfig, StructuredLogEntry } from "./types"

const compiledPatternCache = new WeakMap<LoggerRedactionConfig, RegExp[]>()

const NON_SECRET_METADATA_PREFIXES = new Set([
  "include",
  "has",
  "is",
  "use",
  "allow",
  "require",
  "enable",
  "show",
  "hide",
])

const NON_SECRET_METADATA_SUFFIXES = new Set([
  "configured",
  "present",
  "enabled",
  "disabled",
  "count",
  "counts",
  "limit",
  "limits",
  "budget",
  "usage",
  "used",
  "rate",
  "price",
  "cost",
  "strategy",
  "mode",
  "status",
  "state",
  "source",
  "length",
  "size",
  "hint",
  "type",
  "name",
  "names",
  "title",
  "dir",
  "path",
  "window",
])

const SESSION_NON_SECRET_NEIGHBORS = new Set([
  "id",
  "ids",
  "count",
  "counts",
  "mode",
  "state",
  "status",
  "name",
  "type",
  "title",
  "dir",
  "path",
  "label",
  "index",
  "list",
  "active",
  "parent",
  "child",
  "team",
  "sdk",
  "coordinator",
  "terminal",
  "browser",
  "target",
  "source",
])

function splitKeyWords(key: string): string[] {
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

function hasConsecutiveWords(haystack: string[], needle: string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false
  for (let i = 0; i <= haystack.length - needle.length; i++) {
    let ok = true
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        ok = false
        break
      }
    }
    if (ok) return true
  }
  return false
}

/**
 * Determine whether a structured field name carries secret material rather than
 * operational metadata.
 *
 * Splits camelCase, snake_case, and kebab-case into word tokens so `privateKey`
 * matches `private_key` while non-secret diagnostic fields (`maxTokens`,
 * `llmTokens`, `teamSessionId`, `sessionIds`, `sessionCount`, `includeApiKey`,
 * `apiKeyRotationStrategy`, `includeSessions`) are preserved.
 */
export function isSensitiveLogKey(key: string, redactKeys: readonly string[]): boolean {
  const words = splitKeyWords(key)
  if (words.length === 0) return false
  const compact = words.join("")
  const first = words[0]
  const last = words[words.length - 1]

  for (const candidate of redactKeys) {
    const targetWords = splitKeyWords(candidate)
    if (targetWords.length === 0) continue
    const targetCompact = targetWords.join("")

    // Exact canonical match always redacts (e.g. `session`, `token`, `apiKey`, `privateKey`).
    if (compact === targetCompact) {
      return true
    }

    // Special-case `session`: only redact exact `session` (above) or explicit
    // session-credential composites; do not wipe `sessionId`, `teamSessionId`,
    // `sessionIds`, `sessionCount`, `includeSessions`, etc.
    if (targetCompact === "session") {
      continue
    }

    // Special-case `token`: ignore plural `tokens` (LLM token counts like
    // `maxTokens`, `llmTokens`, `promptTokens`) and metadata suffixes
    // (`tokenCount`, `tokenLimit`, `tokenBudget`, `tokenUsage`).
    if (targetCompact === "token") {
      if (!words.includes("token")) continue
      if (NON_SECRET_METADATA_PREFIXES.has(first) || NON_SECRET_METADATA_SUFFIXES.has(last)) {
        continue
      }
      return true
    }

    // Multi-word or specific secret keys (e.g. `api_key`/`apikey`, `private_key`,
    // `client_secret`, `password`, `secret`, `cookie`, `authorization`, `bearer`):
    // match on word-sequence or long compact suffix/substring (>= 6 chars so
    // short hints like `file`/`url` cannot false-match `profile`/`curl`), while
    // preserving boolean/enum metadata (`includeApiKey`, `apiKeyConfigured`,
    // `apiKeyRotationStrategy`).
    const matchesSequence =
      hasConsecutiveWords(words, targetWords) ||
      (targetWords.length === 1 && words.includes(targetWords[0])) ||
      (targetCompact.length >= 6 &&
        (compact.endsWith(targetCompact) || compact.includes(targetCompact)))

    if (!matchesSequence) continue

    if (
      (targetCompact === "apikey" ||
        targetCompact === "secret" ||
        targetCompact === "clientsecret") &&
      (NON_SECRET_METADATA_PREFIXES.has(first) || NON_SECRET_METADATA_SUFFIXES.has(last))
    ) {
      continue
    }

    // Guard any compound key that only mentions `session` alongside non-secret neighbors
    if (
      words.includes("session") &&
      words.every((w) => w === "session" || SESSION_NON_SECRET_NEIGHBORS.has(w))
    ) {
      continue
    }

    return true
  }

  return false
}

function shouldRedactKey(key: string, config: LoggerRedactionConfig): boolean {
  return isSensitiveLogKey(key, config.redactKeys)
}

function buildPatterns(config: LoggerRedactionConfig): RegExp[] {
  const cached = compiledPatternCache.get(config)
  if (cached) {
    return cached
  }

  const patterns = config.redactPatterns
    .map((pattern) => {
      try {
        return new RegExp(pattern, "gi")
      } catch {
        return null
      }
    })
    .filter((pattern): pattern is RegExp => pattern instanceof RegExp)
  compiledPatternCache.set(config, patterns)
  return patterns
}

function redactText(value: string, config: LoggerRedactionConfig, patterns: RegExp[]): string {
  return patterns.reduce((current, pattern) => {
    // Preserve leading delimiter capture group (e.g. `?key=`, `https://`, or
    // the non-alphanumeric boundary before a key assignment) when present.
    return current.replace(pattern, (...args: unknown[]) => {
      const group1 = typeof args[1] === "string" ? args[1] : ""
      if (
        group1 &&
        (group1.startsWith("?") ||
          group1.startsWith("&") ||
          /^https?:\/\/$/i.test(group1) ||
          (group1.length === 1 && /[^A-Za-z0-9]/.test(group1)))
      ) {
        return `${group1}${config.replacement}`
      }
      return config.replacement
    })
  }, value)
}

function redactValue(
  value: unknown,
  config: LoggerRedactionConfig,
  patterns: RegExp[],
  depth: number,
  seen: WeakSet<object>,
  keyHint?: string
): unknown {
  if (keyHint && shouldRedactKey(keyHint, config)) {
    return config.replacement
  }

  if (value === null || value === undefined) {
    return value
  }

  if (typeof value === "string") {
    return redactText(value, config, patterns)
  }

  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint" ||
    typeof value === "symbol" ||
    typeof value === "function"
  ) {
    return value
  }

  if (value instanceof Date) {
    return value.toISOString()
  }

  if (depth >= config.maxDepth) {
    // Fail closed: an object deeper than the traversal limit must never pass
    // through unredacted, or nested secrets bypass redaction completely.
    return config.replacement
  }

  if (typeof value === "object") {
    if (seen.has(value as object)) {
      return config.replacement
    }
    seen.add(value as object)
    try {
      if (Array.isArray(value)) {
        return value.map((item) => redactValue(item, config, patterns, depth + 1, seen))
      }

      const out: Record<string, unknown> = {}
      for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        out[key] = redactValue(nested, config, patterns, depth + 1, seen, key)
      }
      return out
    } finally {
      seen.delete(value as object)
    }
  }

  return value
}

/**
 * Strip query strings, fragments, and embedded userinfo from a URL or custom
 * scheme deep link before logging or displaying it so OAuth `code`/`token`/
 * `state` or API keys never leak.
 */
export function sanitizeUrlForLog(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ""
  const cut = trimmed.search(/[?#]/)
  const withoutQuery = cut >= 0 ? trimmed.slice(0, cut) : trimmed
  return withoutQuery.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, "$1")
}

/** Apply the logger's text patterns to one string (no-op when redaction is off). */
export function redactLogText(text: string, config: LoggerRedactionConfig): string {
  if (!config.enabled) return text
  return redactText(text, config, buildPatterns(config))
}

/**
 * Apply the logger's key and text rules to one structured value outside a log
 * entry, for evidence stores (workflow step inputs) that must follow the same
 * policy as the log pipeline.
 */
export function redactLogValue(value: unknown, config: LoggerRedactionConfig): unknown {
  if (!config.enabled) return value
  return redactValue(value, config, buildPatterns(config), 0, new WeakSet<object>())
}

export function redactStructuredLogEntry(
  entry: StructuredLogEntry,
  config: LoggerRedactionConfig
): StructuredLogEntry {
  if (!config.enabled) {
    return entry
  }

  const patterns = buildPatterns(config)
  const seen = new WeakSet<object>()

  return {
    ...entry,
    message: redactText(entry.message, config, patterns),
    stack: entry.stack ? redactText(entry.stack, config, patterns) : entry.stack,
    source: entry.source
      ? {
          ...entry.source,
          file: entry.source.file
            ? redactText(entry.source.file, config, patterns)
            : entry.source.file,
        }
      : entry.source,
    data:
      entry.data === undefined
        ? undefined
        : (redactValue(entry.data, config, patterns, 0, seen) as Record<string, unknown>),
  }
}
