/**
 * Chat-history search engine (ADR-0099).
 *
 * One engine, four surfaces (desktop/mobile × sidebar/⌘K). The surfaces differ
 * only in how they project the results: the sidebar collapses them per session,
 * ⌘K lists every message hit grouped under its conversation.
 *
 * Query shape:
 *
 *   resident corpus  →  older-history cursor scan (only if short of `limit`)
 *   + not-yet-indexed messages (streaming / dirty queue)
 *   → session metadata for the hit sessions ONLY
 *   → exposure + archive + workspace filters
 *   → absolute scoring → branch dedupe → slice
 *
 * Session metadata is fetched for the hit sessions rather than listed up front.
 * `listScopedSessions().toArray()` pulls every full session row — including
 * `branchSeed.content`, up to 24k chars each — and doing that per keystroke is
 * the same mistake the old content search made with `messages`.
 *
 * The engine reports coverage instead of pretending completeness: a client whose
 * backfill is mid-flight, or whose history exceeds the resident cap, says so.
 * The old implementation silently returned an arbitrary slice.
 */

import type { ChatSession } from "@cognia/agent-config-types"

import { findOccurrences } from "@/lib/chat/message-search"
import { filterExposedSessions, withScopedAsides } from "@/lib/chat/session-exposure"
import {
  getChatSearchState,
  loadNewestChatSearchText,
  onChatSearchTextBackfilled,
  scanOlderChatSearchText,
  type ChatSearchBoundary,
  type ChatSearchTextRow,
} from "@/lib/db/chat-search-text"
import {
  captureDatabaseScope,
  getDb,
  onActiveDatabaseChange,
  type DatabaseScopeSnapshot,
} from "@/lib/db/schema"
import { buildCorpus, defaultResidentMessageCap, type Corpus, type CorpusHit } from "./corpus"
import { rankHits, scoreHit, type ScoreOptions } from "./score"
import { buildSnippet, type Snippet } from "./snippet"

/** Default number of results a surface asks for. */
export const DEFAULT_SEARCH_LIMIT = 50

/**
 * Multiple of `limit` fetched before filtering.
 *
 * Exposure, archive and workspace filters all reject candidates *after* the
 * corpus produced them, so asking for exactly `limit` would under-deliver
 * whenever the newest matches happen to be filtered out. Three is enough that a
 * workspace holding a third of the account's history still fills a page.
 */
const OVERFETCH = 3

/** How far up a branch chain to walk when resolving lineage. */
const LINEAGE_MAX_DEPTH = 10

export interface ChatSearchResult {
  messageId: string
  sessionId: string
  sessionTitle: string
  projectId: string
  role: string
  createdAt: number
  /** Occurrences in this message. */
  count: number
  /** Offset of the first occurrence in the message text. */
  at: number
  snippet: Snippet
  score: number
  archived: boolean
  /** Branch copies of this same text folded into this row. */
  otherBranchCount: number
  asideParentId?: string
}

export interface ChatSearchOutcome {
  results: ChatSearchResult[]
  /**
   * Older history exists that was never scanned, because `limit` was reached
   * first. Distinct from `indexIncomplete` — this one resolves by asking for
   * more, that one by waiting.
   */
  moreOlderHistory: boolean
  /** The lazy backfill has not reached the oldest message yet. */
  indexIncomplete: boolean
}

/** Maximum candidate hits kept per session while scanning a collapsed search. */
const COLLAPSE_SESSION_CANDIDATE_CAP = 8

export type ChatSearchArchiveFilter = "active" | "archived" | "all"

export interface ChatSearchQuery {
  query: string
  limit?: number
  /** Restrict to one workspace. Omit to search every workspace. */
  projectId?: string
  /** Include archived conversations (shorthand for `archivedFilter: "all"`). */
  includeArchived?: boolean
  /**
   * Explicit archive scope. When supplied, takes precedence over `includeArchived`:
   * `"active"` keeps only non-archived sessions, `"archived"` keeps only archived
   * sessions, and `"all"` searches both.
   */
  archivedFilter?: ChatSearchArchiveFilter
  /** Return only the highest-ranked message hit from each conversation. */
  collapseBySession?: boolean
  /** Keep only hits authored by one of these roles (`user`, `assistant`, …). */
  roles?: readonly string[]
  /** Keep only hits created at or after this epoch-ms instant. */
  after?: number
  /** Keep only hits created strictly before this epoch-ms instant. */
  before?: number
  /** User-facing discovery only; agent/history-tool callers keep the closed default. */
  includeScopedAsides?: boolean
  /**
   * With `projectId`, also keep conversations that carry no workspace — the
   * rows written before workspaces existed, which the composer's pickers list
   * in every workspace. Agent callers keep the strict scope.
   */
  includeUnscoped?: boolean
  /**
   * Conversations to leave out — the one being composed in. Applied with the
   * other session filters, before the limit, so leaving one out never leaves
   * the page short while other matches exist.
   */
  excludeSessionIds?: readonly string[]
}

export interface ChatSearchDeps {
  /** Cancels this local search without discarding a shared resident load. */
  signal?: AbortSignal
  loadCorpus: () => Promise<Corpus>
  scanOlder: (
    before: number | ChatSearchBoundary,
    visit: (row: ChatSearchTextRow) => boolean
  ) => Promise<void>
  getSessions: (ids: readonly string[]) => Promise<Array<ChatSession | undefined>>
  /** Backfill completeness, for the coverage note. */
  isIndexComplete: () => Promise<boolean>
  /**
   * Projections not yet written to Dexie — the session currently streaming, and
   * anything still sitting in the idle indexer's dirty queue. Supplied by the
   * hook layer from the chat store, so this module stays store-free.
   */
  pendingRows: (indexed?: boolean) => readonly ChatSearchTextRow[]
}

/** Lazily-built resident corpus, pinned to the active database scope. */
let residentCorpus: Corpus | null = null
let residentCorpusScope: DatabaseScopeSnapshot | null = null
let residentCorpusDb: unknown = null
let residentCorpusComplete = false
let residentLoad: Promise<Corpus> | null = null
let residentLoadScope: DatabaseScopeSnapshot | null = null
let residentLoadDb: unknown = null

if (typeof onActiveDatabaseChange === "function") {
  onActiveDatabaseChange(() => {
    invalidateResidentCorpus()
  })
}

if (typeof onChatSearchTextBackfilled === "function") {
  onChatSearchTextBackfilled((event) => {
    if (
      residentCorpusScope &&
      residentCorpusScope.databaseName === event.databaseName &&
      residentCorpusScope.databaseEpoch === event.databaseEpoch
    ) {
      if (residentCorpus && event.rows.length > 0) {
        residentCorpus.fold(event.rows)
      }
      if (event.complete) {
        residentCorpusComplete = true
      }
    }
    // An in-flight load started before this backfill batch could miss newly written rows.
    if (
      residentLoadScope &&
      residentLoadScope.databaseName === event.databaseName &&
      residentLoadScope.databaseEpoch === event.databaseEpoch
    ) {
      residentLoad = null
      residentLoadScope = null
      residentLoadDb = null
    }
  })
}

async function defaultLoadCorpus(): Promise<Corpus> {
  const scope = captureDatabaseScope()
  const db = getDb()
  if (
    residentCorpus &&
    residentCorpusScope?.isActive() &&
    residentCorpusDb === db &&
    (residentCorpus.size > 0 || residentCorpusComplete)
  ) {
    return residentCorpus
  }
  if (residentLoad && residentLoadScope?.isActive() && residentLoadDb === db) {
    return residentLoad
  }
  const cap = defaultResidentMessageCap()
  const loadPromise = Promise.all([loadNewestChatSearchText(cap), getChatSearchState()]).then(
    ([rows, state]) => {
      const built = buildCorpus(rows, { residentCap: cap })
      if (scope.isActive() && getDb() === db) {
        residentCorpus = built
        residentCorpusScope = scope
        residentCorpusDb = db
        residentCorpusComplete = state.complete
      }
      if (residentLoad === loadPromise) {
        residentLoad = null
        residentLoadScope = null
        residentLoadDb = null
      }
      return built
    },
    (error) => {
      if (residentLoad === loadPromise) {
        residentLoad = null
        residentLoadScope = null
        residentLoadDb = null
      }
      throw error
    }
  )
  residentLoad = loadPromise
  residentLoadScope = scope
  residentLoadDb = db
  return loadPromise
}

/**
 * The live corpus, or `null` when nothing has loaded it yet (or the active
 * database changed since it was loaded).
 *
 * The indexer folds new projections in through this rather than invalidating:
 * re-reading 30k rows after every turn would make the corpus cost more than the
 * search it serves.
 */
export function peekResidentCorpus(): Corpus | null {
  if (!residentCorpus) return null
  if (!residentCorpusScope?.isActive() || residentCorpusDb !== getDb()) {
    invalidateResidentCorpus()
    return null
  }
  return residentCorpus
}

/** Drop the resident corpus. Call after a bulk history change (import, wipe). */
export function invalidateResidentCorpus(): void {
  residentCorpus = null
  residentCorpusScope = null
  residentCorpusDb = null
  residentCorpusComplete = false
  residentLoad = null
  residentLoadScope = null
  residentLoadDb = null
}

/**
 * Local discovery uses the owner UI audience, still withholding foreign people
 * (ADR-0243). Staged model-facing reference titles/bodies keep their own filter;
 * an unadmitted run's empty audience must not hide every legacy owner chat here.
 */
export async function filterPersonalAsideParents(
  exposed: readonly ChatSession[],
  candidates: readonly ChatSession[]
): Promise<ChatSession[]> {
  const parentIds = new Set(
    candidates.flatMap((s) =>
      s.kind === "resource-workbench" && s.surfaceBinding?.kind === "session"
        ? [s.surfaceBinding.sessionId]
        : []
    )
  )
  const hidden = new Set<string>()
  await Promise.all(
    exposed
      .filter((s) => parentIds.has(s.id))
      .map(async (parent) => {
        const { prepareOwnerDerivedHistory } = await import("@/lib/execution/personal-visibility")
        const history = await prepareOwnerDerivedHistory(
          [{ id: parent.id, text: parent.title || parent.id }],
          { sessionId: parent.id }
        )
        if (history.withheldMessageIds.length > 0) hidden.add(parent.id)
      })
  )
  return exposed.filter((s) => !hidden.has(s.id))
}

function defaultDeps(): ChatSearchDeps {
  return {
    loadCorpus: defaultLoadCorpus,
    scanOlder: scanOlderChatSearchText,
    getSessions: (ids) => getDb().sessions.bulkGet(ids as string[]),
    isIndexComplete: async () => (await getChatSearchState()).complete,
    pendingRows: () => [],
  }
}

/**
 * Resolve each session's lineage root, pulling in ancestors the hit set did not
 * include. Bounded by {@link LINEAGE_MAX_DEPTH}: a chain longer than that is
 * either corrupt or a cycle, and neither should hang a keystroke.
 */
async function resolveRoots(
  sessions: Map<string, ChatSession>,
  getSessions: ChatSearchDeps["getSessions"]
): Promise<Map<string, string>> {
  const known = new Map(sessions)
  for (let depth = 0; depth < LINEAGE_MAX_DEPTH; depth++) {
    const missing = new Set<string>()
    for (const session of known.values()) {
      const parent = session.parentSessionId
      if (parent && !known.has(parent)) missing.add(parent)
    }
    if (missing.size === 0) break
    const fetched = await getSessions([...missing])
    let added = false
    for (const row of fetched) {
      if (row && !known.has(row.id)) {
        known.set(row.id, row)
        added = true
      }
    }
    // A parent id pointing at a deleted session cannot be resolved; stop rather
    // than looping on the same gap.
    if (!added) break
  }

  const roots = new Map<string, string>()
  for (const id of sessions.keys()) {
    let current = id
    for (let depth = 0; depth < LINEAGE_MAX_DEPTH; depth++) {
      const parent = known.get(current)?.parentSessionId
      if (!parent || !known.has(parent) || parent === current) break
      current = parent
    }
    roots.set(id, current)
  }
  return roots
}

/**
 * Fold away branch copies of one message.
 *
 * A `direct` branch physically copies the visible thread into the new session as
 * real messages (`lib/chat/branch-session.ts`), so text written before a branch
 * point exists verbatim in the parent AND in every branch taken from it. Left
 * alone, one search would return the same sentence three times.
 *
 * Only folded when the two sessions share a lineage root — otherwise two
 * unrelated conversations that both contain "ok" would collapse into one. When
 * lineage cannot be proven the rows stay separate, which is the safe direction.
 */
function dedupeBranchCopies<T extends { sessionId: string; role: string; text: string }>(
  ranked: readonly T[],
  roots: Map<string, string>
): Array<{ hit: T; otherBranchCount: number }> {
  // Grouped on the FULL text, not the snippet: a snippet is a window around the
  // match, so two genuinely different long messages can share one.
  const keyOf = (hit: T) => `${roots.get(hit.sessionId) ?? hit.sessionId} ${hit.role} ${hit.text}`
  const groups = new Map<string, { winner: string; others: Set<string> }>()

  for (const hit of ranked) {
    const key = keyOf(hit)
    const root = roots.get(hit.sessionId) ?? hit.sessionId
    const group = groups.get(key)
    if (!group) {
      groups.set(key, { winner: hit.sessionId, others: new Set() })
      continue
    }
    if (hit.sessionId === group.winner) continue
    // Prefer the lineage root: the branch copied FROM it, so that is where the
    // sentence was actually written.
    if (hit.sessionId === root && group.winner !== root) {
      group.others.add(group.winner)
      group.others.delete(hit.sessionId)
      group.winner = hit.sessionId
      continue
    }
    group.others.add(hit.sessionId)
  }

  const out: Array<{ hit: T; otherBranchCount: number }> = []
  for (const hit of ranked) {
    const group = groups.get(keyOf(hit))!
    // Every hit from the winning session survives: two messages in ONE session
    // that happen to read the same are two real results. Only cross-session
    // branch copies collapse.
    if (hit.sessionId !== group.winner) continue
    out.push({ hit, otherBranchCount: group.others.size })
  }
  return out
}

/** Hits from rows the indexer has not written yet. */
/**
 * Search the chat history.
 *
 * Case-insensitive substring matching — the same semantics the previous
 * implementation had and that find-in-conversation still has, so a needle inside
 * an identifier (`Memo` in `useMemo`) keeps matching. A token index would have
 * quietly dropped that.
 */
export async function searchChatHistory(
  {
    query,
    limit = DEFAULT_SEARCH_LIMIT,
    projectId,
    includeArchived = false,
    archivedFilter,
    collapseBySession = false,
    roles,
    after,
    before,
    includeScopedAsides = false,
    includeUnscoped = false,
    excludeSessionIds,
  }: ChatSearchQuery,
  overrides: Partial<ChatSearchDeps> & ScoreOptions = {}
): Promise<ChatSearchOutcome> {
  const deps = { ...defaultDeps(), ...overrides }
  const { signal } = deps
  signal?.throwIfAborted()
  const needle = query.trim().toLowerCase()
  if (!needle || limit <= 0) {
    return { results: [], moreOlderHistory: false, indexIncomplete: false }
  }

  const indexIncomplete = !(await deps.isIndexComplete())
  signal?.throwIfAborted()
  const effectiveArchivedFilter: ChatSearchArchiveFilter =
    archivedFilter ?? (includeArchived ? "all" : "active")
  const roleSet = roles && roles.length > 0 ? new Set(roles) : null
  const targetQualified = Math.max(limit * OVERFETCH, limit)

  const matchesRowFilters = (row: ChatSearchTextRow): boolean => {
    if (roleSet && !roleSet.has(row.role)) return false
    if (after !== undefined && row.createdAt < after) return false
    if (before !== undefined && row.createdAt >= before) return false
    return true
  }

  const excludedSessionIds = new Set(excludeSessionIds ?? [])
  const matchesWorkspace = (session: ChatSession): boolean =>
    projectId === undefined ||
    (session.projectId ?? "") === projectId ||
    (includeUnscoped && !session.projectId)

  const matchesArchiveScope = (session: ChatSession): boolean => {
    if (effectiveArchivedFilter === "all") return true
    if (effectiveArchivedFilter === "archived") return session.archivedAt != null
    return session.archivedAt == null
  }

  const corpus = await deps.loadCorpus()
  signal?.throwIfAborted()
  const seen = new Set<string>()
  const sessions = new Map<string, ChatSession>()
  const missingSessionIds = new Set<string>()
  const eligibleSessionIds = new Set<string>()
  const ineligibleSessionIds = new Set<string>()
  const acceptedHits: CorpusHit[] = []
  const collapsedBySession = new Map<string, Array<{ hit: CorpusHit; score: number }>>()

  const qualifiedCount = () => (collapseBySession ? collapsedBySession.size : acceptedHits.length)

  const keepHit = (hit: CorpusHit): void => {
    if (!collapseBySession) {
      acceptedHits.push(hit)
      return
    }
    const sid = hit.row.sessionId
    const relScore = scoreHit(
      {
        messageId: hit.row.messageId,
        count: hit.count,
        at: hit.at,
        createdAt: hit.row.createdAt,
        role: hit.row.role,
        titleMatched: false,
      },
      overrides
    ).score
    const bucket = collapsedBySession.get(sid)
    if (!bucket) {
      collapsedBySession.set(sid, [{ hit, score: relScore }])
      return
    }
    if (bucket.length < COLLAPSE_SESSION_CANDIDATE_CAP) {
      bucket.push({ hit, score: relScore })
      return
    }
    let minIdx = 0
    for (let i = 1; i < bucket.length; i++) {
      if (bucket[i].score < bucket[minIdx].score) minIdx = i
    }
    if (relScore > bucket[minIdx].score) {
      bucket[minIdx] = { hit, score: relScore }
    }
  }

  const evaluateBatch = async (batch: readonly CorpusHit[]): Promise<void> => {
    if (batch.length === 0) return
    const unknownIds: string[] = []
    const unknownSet = new Set<string>()
    for (const hit of batch) {
      const sid = hit.row.sessionId
      if (!sessions.has(sid) && !missingSessionIds.has(sid) && !unknownSet.has(sid)) {
        unknownSet.add(sid)
        unknownIds.push(sid)
      }
    }

    if (unknownIds.length > 0) {
      const fetched = await deps.getSessions(unknownIds)
      signal?.throwIfAborted()
      const newlyLoaded: ChatSession[] = []
      const fetchedIds = new Set<string>()
      for (const row of fetched) {
        if (row) {
          sessions.set(row.id, row)
          newlyLoaded.push(row)
          fetchedIds.add(row.id)
        }
      }
      for (const sid of unknownIds) {
        if (!fetchedIds.has(sid)) {
          missingSessionIds.add(sid)
          ineligibleSessionIds.add(sid)
        }
      }

      const parentLookupIds = new Set<string>()
      const evalSessions = new Map<string, ChatSession>()
      for (const row of newlyLoaded) {
        evalSessions.set(row.id, row)
        if (
          includeScopedAsides &&
          row.kind === "resource-workbench" &&
          row.surfaceBinding?.kind === "session"
        ) {
          const parentId = row.surfaceBinding.sessionId
          const cachedParent = sessions.get(parentId)
          if (cachedParent) {
            evalSessions.set(cachedParent.id, cachedParent)
          } else if (!missingSessionIds.has(parentId)) {
            parentLookupIds.add(parentId)
          }
        }
      }
      if (parentLookupIds.size > 0) {
        const fetchedParents = await deps.getSessions([...parentLookupIds])
        signal?.throwIfAborted()
        const loadedParents = new Set<string>()
        for (const parent of fetchedParents) {
          if (parent) {
            sessions.set(parent.id, parent)
            evalSessions.set(parent.id, parent)
            loadedParents.add(parent.id)
          }
        }
        for (const parentId of parentLookupIds) {
          if (!loadedParents.has(parentId)) missingSessionIds.add(parentId)
        }
      }

      const candidates = [...evalSessions.values()]
      const exposed = filterExposedSessions(candidates, "global-search").filter(
        (s) => matchesArchiveScope(s) && matchesWorkspace(s)
      )
      const asideParents = includeScopedAsides
        ? await filterPersonalAsideParents(exposed, candidates)
        : exposed
      const batchEligible = new Set([
        ...exposed.map((s) => s.id),
        ...(includeScopedAsides ? withScopedAsides(asideParents, candidates).map((s) => s.id) : []),
      ])
      for (const row of newlyLoaded) {
        if (batchEligible.has(row.id) && !excludedSessionIds.has(row.id)) {
          eligibleSessionIds.add(row.id)
        } else ineligibleSessionIds.add(row.id)
      }
    }

    for (const hit of batch) {
      if (eligibleSessionIds.has(hit.row.sessionId)) {
        keepHit(hit)
      }
    }
  }

  // 1. Pending rows first: the message that just streamed in is the one a user
  // is most likely searching for, and it is the one not yet in the corpus.
  const initialPending: CorpusHit[] = []
  for (const row of deps.pendingRows(!indexIncomplete)) {
    // Even a non-matching edit shadows its previous text in the corpus.
    if (seen.has(row.messageId)) continue
    seen.add(row.messageId)
    if (!matchesRowFilters(row)) continue
    const matches = findOccurrences(row.text.toLowerCase(), needle)
    if (matches.length) initialPending.push({ row, at: matches[0], count: matches.length })
  }
  await evaluateBatch(initialPending)
  signal?.throwIfAborted()

  // 2. Resident corpus, filtered and collapsed incrementally so ineligible
  // sessions or one chatty conversation cannot crowd out older eligible hits.
  let stoppedInCorpus = false
  if (qualifiedCount() < targetQualified) {
    if (typeof corpus.searchMatching === "function") {
      let resume: { chunkIndex: number; offset: number } | undefined
      while (qualifiedCount() < targetQualified) {
        const batchBudget = Math.max(targetQualified - qualifiedCount(), 1)
        const batch: CorpusHit[] = []
        const scan = corpus.searchMatching(
          needle,
          (hit) => {
            if (seen.has(hit.row.messageId)) return true
            seen.add(hit.row.messageId)
            if (!matchesRowFilters(hit.row)) return true
            if (ineligibleSessionIds.has(hit.row.sessionId)) return true
            batch.push(hit)
            return batch.length < batchBudget
          },
          resume
        )
        await evaluateBatch(batch)
        signal?.throwIfAborted()
        if (!scan.stoppedEarly || !scan.next) break
        resume = scan.next
        if (qualifiedCount() >= targetQualified) {
          stoppedInCorpus = true
          break
        }
      }
    } else {
      const batch: CorpusHit[] = []
      for (const hit of corpus.search(needle, targetQualified)) {
        if (seen.has(hit.row.messageId)) continue
        seen.add(hit.row.messageId)
        if (!matchesRowFilters(hit.row)) continue
        batch.push(hit)
      }
      await evaluateBatch(batch)
      if (qualifiedCount() >= targetQualified) stoppedInCorpus = true
    }
  }

  // 3. Older history on disk only when the resident corpus could not fill the
  // filtered, post-collapse budget.
  let moreOlderHistory = false
  const boundary: ChatSearchBoundary | null =
    corpus.oldestResidentCursor ??
    (corpus.oldestResidentAt !== null
      ? { createdAt: corpus.oldestResidentAt, messageId: "" }
      : null)

  if (qualifiedCount() < targetQualified && boundary !== null) {
    let diskCursor: ChatSearchBoundary = boundary
    let prevCursorKey = ""
    while (qualifiedCount() < targetQualified) {
      const batchBudget = Math.max(targetQualified - qualifiedCount(), 1)
      const batch: CorpusHit[] = []
      let pausedEarly = false
      let lastVisited: ChatSearchBoundary | null = null
      signal?.throwIfAborted()
      await deps.scanOlder(diskCursor, (row) => {
        // A miss can span every page. Stop the visitor as soon as the
        // current page arrives, before asking IndexedDB for another one.
        if (signal?.aborted) return false
        lastVisited = { createdAt: row.createdAt, messageId: row.messageId }
        if (seen.has(row.messageId)) return true
        seen.add(row.messageId)
        if (!matchesRowFilters(row)) return true
        if (ineligibleSessionIds.has(row.sessionId)) return true
        const occurrences = findOccurrences(row.text.toLowerCase(), needle)
        if (occurrences.length > 0) {
          batch.push({ row, at: occurrences[0], count: occurrences.length })
        }
        if (batch.length >= batchBudget) {
          pausedEarly = true
          return false
        }
        return true
      })
      signal?.throwIfAborted()
      await evaluateBatch(batch)
      if (!pausedEarly) break
      if (qualifiedCount() >= targetQualified) {
        moreOlderHistory = true
        break
      }
      if (!lastVisited) break
      const nextBoundary: ChatSearchBoundary = lastVisited
      const nextKey = `${nextBoundary.createdAt}:${nextBoundary.messageId}`
      if (nextKey === prevCursorKey) break
      prevCursorKey = nextKey
      diskCursor = nextBoundary
    }
  } else if (boundary !== null && (stoppedInCorpus || qualifiedCount() >= targetQualified)) {
    // Filled the page from resident text alone, so older history is untouched.
    moreOlderHistory = true
  }

  const hits: CorpusHit[] = collapseBySession
    ? [...collapsedBySession.values()].flatMap((entries) => entries.map((e) => e.hit))
    : acceptedHits

  if (hits.length === 0) {
    return { results: [], moreOlderHistory, indexIncomplete }
  }

  const scorable = hits.flatMap((hit) => {
    const session = sessions.get(hit.row.sessionId)
    // A hit whose session is gone is a stale projection, not a result.
    if (!session) return []
    if (!eligibleSessionIds.has(session.id)) return []
    const parent =
      session.kind === "resource-workbench" && session.surfaceBinding?.kind === "session"
        ? sessions.get(session.surfaceBinding.sessionId)
        : undefined
    const scope = parent ?? session
    const archived = scope.archivedAt != null
    return [
      {
        messageId: hit.row.messageId,
        sessionId: hit.row.sessionId,
        sessionTitle: session.title,
        projectId: scope.projectId ?? hit.row.projectId,
        ...(parent ? { asideParentId: parent.id } : {}),
        role: hit.row.role,
        createdAt: hit.row.createdAt,
        count: hit.count,
        at: hit.at,
        titleMatched: (session.title ?? "").toLowerCase().includes(needle),
        archived,
        text: hit.row.text,
      },
    ]
  })

  const roots = await resolveRoots(sessions, deps.getSessions)
  signal?.throwIfAborted()

  // Dedupe before projecting to results: the fold needs the full text, and
  // building snippets for rows about to be discarded is wasted work.
  const deduped = dedupeBranchCopies(rankHits(scorable, overrides), roots)
  const surfaced = collapseBySession
    ? deduped.filter(
        (() => {
          const seenSessionIds = new Set<string>()
          return ({ hit }) => {
            if (seenSessionIds.has(hit.sessionId)) return false
            seenSessionIds.add(hit.sessionId)
            return true
          }
        })()
      )
    : deduped

  const results = surfaced.slice(0, limit).map(({ hit, otherBranchCount }): ChatSearchResult => ({
    messageId: hit.messageId,
    sessionId: hit.sessionId,
    sessionTitle: hit.sessionTitle,
    projectId: hit.projectId,
    role: hit.role,
    createdAt: hit.createdAt,
    count: hit.count,
    at: hit.at,
    snippet: buildSnippet(hit.text, needle),
    score: hit.score,
    archived: hit.archived,
    otherBranchCount,
    ...(hit.asideParentId ? { asideParentId: hit.asideParentId } : {}),
  }))

  return {
    results,
    moreOlderHistory: moreOlderHistory || surfaced.length > limit,
    indexIncomplete,
  }
}
