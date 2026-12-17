/**
 * Validation and normalization helpers for selection toolbar user preferences.
 */

/** Activation mode for the desktop selection toolbar. */
export type SelectionToolbarMode = "off" | "automatic" | "manual"

/** Persisted ordering, visibility, and pinning state for selection toolbar actions. */
export interface SelectionActionLayout {
  ordered: string[]
  hidden: string[]
  pinned: string[]
}

const MODES: readonly SelectionToolbarMode[] = ["off", "automatic", "manual"]

/** The persisted toolbar mode, or `"off"` when it is absent or malformed. */
export function parseSelectionToolbarMode(mode: unknown): SelectionToolbarMode {
  return MODES.includes(mode as SelectionToolbarMode) ? (mode as SelectionToolbarMode) : "off"
}

function normalizeHostnameRule(value: string): string | undefined {
  const trimmed = value.trim().toLowerCase()
  if (!trimmed || /\s/.test(trimmed)) return undefined
  const wildcard = trimmed.startsWith("*.")
  const raw = wildcard ? trimmed.slice(2) : trimmed

  try {
    const parsed = new URL(raw.includes("://") ? raw : `https://${raw}`)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
    if (!parsed.hostname || parsed.port) return undefined
    return `${wildcard ? "*." : ""}${parsed.hostname.toLowerCase()}`
  } catch {
    return undefined
  }
}

/** Normalizes and deduplicates hostname allow/deny rules, preserving optional leading `*.` wildcards. */
export function normalizeHostnameRules(values: readonly string[]): string[] {
  const rules = new Set<string>()
  for (const value of values) {
    const normalized = normalizeHostnameRule(value)
    if (normalized) rules.add(normalized)
  }
  return [...rules]
}

function normalizeActionIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0))]
}

/** Coerces untrusted persisted data into a deduplicated `SelectionActionLayout`. */
export function normalizeSelectionActionLayout(value: unknown): SelectionActionLayout {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {}
  return {
    ordered: normalizeActionIds(record.ordered),
    hidden: normalizeActionIds(record.hidden),
    pinned: normalizeActionIds(record.pinned),
  }
}
