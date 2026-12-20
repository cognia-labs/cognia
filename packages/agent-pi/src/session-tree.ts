// Tree helpers for Pi session files (ADR-0119 / ADR-0062 fidelity rules, ADR-0217).
//
// A `~/.pi/agent/sessions/--<cwd>--/<ts>_<uuid>.jsonl` file is a TREE, not a
// list: every entry after the header carries an 8-char `id` and a `parentId`,
// and `/fork`, `/clone` and `/tree` all branch in place rather than writing a
// new file. Read in file order, an abandoned branch interleaves into the
// conversation. Pi defines the active leaf strictly by append order (the last
// non-header entry in the file), and enumerating every alternate leaf lets
// Cognia import abandoned branches as nested conversations.

/** The structural fields a Pi session entry contributes to the tree. */
export interface PiEntryNode {
  id?: string
  parentId?: string | null
  timestamp?: string
}

/**
 * The chain ending at Pi's active leaf — the last entry appended to the JSONL
 * file (`SessionManager._buildIndex`: `leaf = entries[entries.length - 1]`).
 *
 * Unlike timestamp-ordered DAGs, Pi defines the active leaf strictly by append
 * order so clock skew or tail entries with preserved timestamps never flip the
 * active branch. Falls back to file order when no entry carries an `id` (v1).
 */
export function piActiveChain<T extends PiEntryNode>(entries: T[]): T[] {
  return activeChainOf(entries, indexEntries(entries))
}

function activeChainOf<T extends PiEntryNode>(entries: T[], byId: ReadonlyMap<string, T>): T[] {
  if (entries.length === 0) return []
  if (byId.size === 0) return [...entries]
  for (let i = entries.length - 1; i >= 0; i--) {
    const id = entries[i]?.id
    if (id && byId.has(id)) return chainToLeaf(byId, id)
  }
  return [...entries]
}

/**
 * Every leaf id in the tree, excluding the active one, newest first.
 *
 * A leaf is an entry no other entry claims as its parent. These are the
 * abandoned or alternate branches that import as nested conversations — losing
 * them would silently discard work the user can still see in Pi's `/tree`.
 */
export function piAlternateLeafIds<T extends PiEntryNode>(entries: T[]): string[] {
  return alternateLeafIds(entries, indexEntries(entries), piActiveChain(entries))
}

function indexEntries<T extends PiEntryNode>(entries: T[]): Map<string, T> {
  const byId = new Map<string, T>()
  for (const entry of entries) if (entry.id) byId.set(entry.id, entry)
  return byId
}

function alternateLeafIds<T extends PiEntryNode>(
  entries: T[],
  byId: ReadonlyMap<string, T>,
  active: T[]
): string[] {
  const claimed = new Set<string>()
  for (const entry of entries) {
    if (entry.parentId && byId.has(entry.parentId)) claimed.add(entry.parentId)
  }

  const activeLeafId = active.length > 0 ? active[active.length - 1].id : undefined

  return [...byId.values()]
    .filter((entry) => entry.id && !claimed.has(entry.id) && entry.id !== activeLeafId)
    .sort((a, b) => parseTs(b.timestamp) - parseTs(a.timestamp))
    .map((entry) => entry.id!)
}

/**
 * Root→leaf chain for one specific leaf.
 *
 * Carries its own visited guard: a corrupt file with a parent cycle must not
 * hang the importer, and this path does not go through the shared linearizer
 * (which only ever walks the newest leaf).
 */
export function piChainToLeaf<T extends PiEntryNode>(entries: T[], leafId: string): T[] {
  return chainToLeaf(indexEntries(entries), leafId)
}

function chainToLeaf<T extends PiEntryNode>(byId: ReadonlyMap<string, T>, leafId: string): T[] {
  const chain: T[] = []
  const seen = new Set<string>()
  let cursor: string | undefined = leafId

  while (cursor && byId.has(cursor) && !seen.has(cursor)) {
    seen.add(cursor)
    const entry: T = byId.get(cursor)!
    chain.push(entry)
    cursor = entry.parentId ?? undefined
  }

  return chain.reverse()
}

/** One parse-local index; alternate branches only walk their own ancestors. */
export function piSessionTree<T extends PiEntryNode>(entries: T[]) {
  const byId = indexEntries(entries)
  const activeChain = activeChainOf(entries, byId)
  return {
    activeChain,
    alternateLeafIds: alternateLeafIds(entries, byId, activeChain),
    chainToLeaf: (leafId: string): T[] => chainToLeaf(byId, leafId),
  }
}

function parseTs(timestamp: string | undefined): number {
  if (!timestamp) return 0
  const parsed = Date.parse(timestamp)
  return Number.isNaN(parsed) ? 0 : parsed
}
