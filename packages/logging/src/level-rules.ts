/**
 * Per-module log-level resolution.
 *
 * Supports `:`, `.`, and `-` hierarchy separators (`network:lark:handshake`,
 * `settings.search.provider`, `chat-branch`, `files.allowed-roots-sync`).
 * A rule set maps a module prefix to a minimum level; the most specific
 * (longest) matching prefix wins, otherwise the global minimum level applies.
 *
 * Resolution is memoized per module name. The cache auto-invalidates when either
 * the rules object reference or the global fallback changes, so callers normally
 * don't need to clear it; `clearLevelRuleCache()` exists for explicit resets
 * (e.g. when rules are mutated in place).
 */
import type { LogLevel } from "./types"

function isHierarchySeparator(ch: string): boolean {
  return ch === ":" || ch === "." || ch === "-"
}

let cachedRules: Record<string, LogLevel> | null = null
let cachedGlobal: LogLevel | null = null
const cache = new Map<string, LogLevel>()

export function clearLevelRuleCache(): void {
  cache.clear()
  cachedRules = null
  cachedGlobal = null
}

/**
 * Resolve the effective minimum level for `module` given `rules` and the
 * `globalMinLevel` fallback.
 */
export function resolveMinLevel(
  module: string,
  rules: Record<string, LogLevel>,
  globalMinLevel: LogLevel
): LogLevel {
  if (rules !== cachedRules || globalMinLevel !== cachedGlobal) {
    cache.clear()
    cachedRules = rules
    cachedGlobal = globalMinLevel
  }

  const cached = cache.get(module)
  if (cached !== undefined) {
    return cached
  }

  const resolved = computeMinLevel(module, rules, globalMinLevel)
  cache.set(module, resolved)
  return resolved
}

function computeMinLevel(
  module: string,
  rules: Record<string, LogLevel>,
  globalMinLevel: LogLevel
): LogLevel {
  const trimmed = module.trim()
  if (trimmed.length === 0) {
    return globalMinLevel
  }

  const exact = rules[trimmed]
  if (exact !== undefined) {
    return exact
  }

  // Walk hierarchy boundaries (`:`, `.`, `-`) from right to left so the
  // longest matching prefix wins while sibling names (`net` vs `network`)
  // never false-match.
  for (let i = trimmed.length - 1; i > 0; i--) {
    if (!isHierarchySeparator(trimmed[i])) continue
    const prefix = trimmed.slice(0, i).trim()
    if (prefix.length === 0) continue
    const level = rules[prefix]
    if (level !== undefined) {
      return level
    }
  }
  return globalMinLevel
}
