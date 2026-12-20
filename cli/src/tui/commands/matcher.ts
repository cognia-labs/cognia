/**
 * Slash-command parsing + palette matching. Pure helpers over the registry.
 */
import { parseCommandLine } from "./dispatch"
import { getCommand, listVisibleCommands } from "./registry"
import { fuzzyFilter } from "../runtime/fuzzy-filter"
import type { CommandDescriptor } from "./types"

export interface ParsedSlash {
  command: string
  args: string
}

/** Options for {@link matchSlash}. */
export interface MatchSlashOptions {
  /** Composer history (oldest → newest). Recently used root commands are
   * boosted to the top of the palette. */
  history?: string[]
}

/** Parse a `/command rest of line` into its parts, or null if not a slash line. */
export function parseSlash(line: string): ParsedSlash | null {
  const parsed = parseCommandLine(line)
  if (!parsed) return null
  return { command: parsed.name, args: parsed.rest.replace(/\s+/g, " ").trim() }
}

/** Resolve a typed command name (or alias) to its registry entry. */
export function resolveCommand(name: string): CommandDescriptor | undefined {
  return getCommand(name)
}

const recentHistoryCache = new WeakMap<string[], Map<string, number>>()

/** Build a map from canonical command name to its most recent history index. */
function recentCommandIndex(history: string[]): Map<string, number> {
  const cached = recentHistoryCache.get(history)
  if (cached) return cached
  const index = new Map<string, number>()
  for (let i = 0; i < history.length; i++) {
    const parsed = parseSlash(history[i])
    if (!parsed) continue
    const canonical = getCommand(parsed.command)?.name ?? parsed.command
    index.set(canonical, i)
  }
  recentHistoryCache.set(history, index)
  return index
}

/**
 * Filter the palette by what's typed after `/` (empty → all commands). Matching
 * is tiered so the common case is unchanged and discovery improves only when a
 * prefix finds nothing:
 *   1. name/alias PREFIX (the historic behaviour — exact same results)
 *   2. fuzzy SUBSEQUENCE over name/alias (so `gl` finds `goal`)
 *   3. DESCRIPTION keyword (so `theme` finds commands that mention it)
 * When `history` is supplied, recently used root commands sort first within the
 * chosen tier.
 */
export function matchSlash(query: string, opts: MatchSlashOptions = {}): CommandDescriptor[] {
  const q = query.toLowerCase()
  if (/[\r\n]/.test(q)) return []
  if (/\s/.test(q)) {
    const nested = /^([^\s]+)[ \t]+([^\s]*)$/.exec(q)
    if (!nested) return []
    const root = getCommand(nested[1])
    if (!root || root.hidden) return []
    const visibleSubs = (root.subcommands ?? []).filter((s) => !s.hidden)
    const partial = nested[2]
    if (visibleSubs.length > 0) {
      const children: CommandDescriptor[] = visibleSubs.map((child) => ({
        ...child,
        name: `${root.name} ${child.name}`,
        category: root.category,
      }))
      return fuzzyFilter(children, partial, (child) => [
        child.name.slice(root.name.length + 1),
        child.description,
      ])
    }
    // Argument value completion for commands implementing `completeArg`.
    if (root.completeArg) {
      const suggestions = root.completeArg({ config: {} as never, state: {} as never }, 0, partial)
      return suggestions.map((s) => ({
        name: `${root.name} ${s.value}`,
        description: s.description ?? root.description,
        category: root.category,
      }))
    }
    return []
  }
  const all = listVisibleCommands()
  const recent = opts.history ? recentCommandIndex(opts.history) : new Map<string, number>()
  const sortByRecent = (items: CommandDescriptor[]) =>
    [...items].sort((a, b) => {
      const ia = recent.get(a.name)
      const ib = recent.get(b.name)
      if (ia !== undefined && ib !== undefined) return ib - ia
      if (ia !== undefined) return -1
      if (ib !== undefined) return 1
      return 0
    })

  if (q.length === 0) return sortByRecent(all)

  // Weighted tiered matching:
  //   1. Name/alias prefix matches lead (ordered by recency then registration order).
  //   2. Non-prefix substring matches on name/alias follow (so `/st` surfaces
  //      both `/status` and `/agent-stats`, ranked by `fuzzyFilter`).
  //   3. If neither matches, fall back to weighted fuzzy subsequence on name/alias,
  //      then description keyword match.
  const prefix = sortByRecent(
    all.filter((c) => c.name.startsWith(q) || c.aliases?.some((a) => a.startsWith(q)))
  )
  const prefixNames = new Set(prefix.map((c) => c.name))
  const substring = fuzzyFilter(
    all.filter(
      (c) =>
        !prefixNames.has(c.name) &&
        (c.name.includes(q) || Boolean(c.aliases?.some((a) => a.includes(q))))
    ),
    q,
    (c) => [c.name, ...(c.aliases ?? [])]
  )
  if (prefix.length > 0 || substring.length > 0) {
    return [...prefix, ...substring]
  }
  const fuzzy = fuzzyFilter(all, q, (c) => [c.name, ...(c.aliases ?? [])])
  if (fuzzy.length > 0) return sortByRecent(fuzzy)
  return sortByRecent(all.filter((c) => c.description.toLowerCase().includes(q)))
}

/**
 * Return the palette query while typing a root command, its first visible
 * subcommand, or a completable argument.
 */
export function slashQuery(text: string): string | null {
  if (!text.startsWith("/") || /[\r\n]/.test(text)) return null
  const query = text.slice(1)
  if (!/\s/.test(query)) return query
  const nested = /^([^\s]+)[ \t]+([^\s]*)$/.exec(query)
  if (!nested) return null
  const root = getCommand(nested[1])
  if (!root || root.hidden) return null
  const hasVisibleSubs = (root.subcommands ?? []).some((s) => !s.hidden)
  return hasVisibleSubs || Boolean(root.completeArg) ? query : null
}
