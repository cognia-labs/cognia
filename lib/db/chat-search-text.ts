/**
 * Chat-history search-text store (ADR-0099).
 *
 * One lean row per message holding *only* the projected searchable text — never
 * `parts`. Two reasons it is a table of its own rather than a column on
 * `messages`:
 *
 *  1. The search path must never load `parts`. A single message can carry tens of
 *     KB of tool output or a content-addressed media reference set; reading whole
 *     message rows to search them is exactly what made the old
 *     `searchSessionsByContent` unusable.
 *  2. It is derived data. It can be dropped and rebuilt at any time, which is
 *     what makes the lazy backfill safe to interrupt.
 *
 * There is deliberately **no inverted index**. Because highlighting needs
 * character offsets, the final decision is always `indexOf` over the text — and
 * once the text is reachable, `indexOf` is faster than an index probe. See the
 * resident corpus in `lib/chat/search/corpus.ts`.
 *
 * Writes are keyed by `messageId` and therefore idempotent: Tauri runs several
 * WebViews against one IndexedDB (the main window and every secondary window
 * that opens the account database), and re-projecting a message from two of
 * them overwrites rather than duplicates. No
 * leader election, and so no "the leader window was closed" liveness hole.
 */

import type { StoredMessage } from "@cognia/agent-config-types"

import { projectSearchText } from "@/lib/chat/search/project-text"
import { getMessageMentions } from "@/lib/chat/mentions/read"
// One walk, THREE derived tables. Reading `messages` WITH their `parts` is the
// expensive half of indexing — a batch is 500 whole rows — so the result index
// (`@result:` / `^`) and the backlink index (which turns cited which record)
// ride along on the walk that is already paying for it rather than opening two
// more. What each table KEEPS is entirely different; only the read is shared.
import { projectMessageResults, reconcileSessionResults } from "./chat-result-index"
import { projectMessageMentionLinks, reconcileSessionMentionLinks } from "./mention-links"
import { captureDatabaseScope, getDb } from "./schema"
import { readVerifiedSessionListRows } from "./session-list"

/** Composite boundary key matching Dexie's `[createdAt+messageId]` index order. */
export interface ChatSearchBoundary {
  createdAt: number
  messageId: string
}

export interface ChatSearchBackfillEvent {
  rows: readonly ChatSearchTextRow[]
  complete: boolean
  databaseName: string
  databaseEpoch: number
}

type ChatSearchBackfillListener = (event: ChatSearchBackfillEvent) => void

const backfillListeners = new Set<ChatSearchBackfillListener>()

/** Subscribe to lazy backfill writes so resident search corpora and active UIs stay fresh. */
export function onChatSearchTextBackfilled(listener: ChatSearchBackfillListener): () => void {
  backfillListeners.add(listener)
  return () => {
    backfillListeners.delete(listener)
  }
}

function notifyChatSearchTextBackfilled(event: ChatSearchBackfillEvent): void {
  for (const listener of backfillListeners) {
    try {
      listener(event)
    } catch {
      // Backfill listeners are advisory; never abort persistence on a subscriber error.
    }
  }
}

/** Lean, searchable projection of one message. */
export interface ChatSearchTextRow {
  messageId: string
  sessionId: string
  /**
   * `""` for pre-isolation messages that predate the v86 `projectId` stamp.
   * Never `undefined`: Dexie omits a row from a compound index when any
   * component key is absent, so an undefined `projectId` would make the row
   * invisible to `[projectId+createdAt]` — that is, unsearchable.
   */
  projectId: string
  role: string
  createdAt: number
  text: string
}

/** Descending-backfill bookkeeping. Single row, key `"singleton"`. */
export interface ChatSearchStateRow {
  id: "singleton"
  /**
   * `createdAt` of the oldest message the backfill has examined. Everything
   * newer has been projected. `null` = the walk has not started.
   */
  oldestProjectedAt: number | null
  /**
   * `id` of that same message. Needed as well as the timestamp because the walk
   * is ordered by `[createdAt+id]` and several messages routinely share a
   * millisecond — resuming on the timestamp alone would either re-read or skip
   * the tied rows.
   */
  oldestProjectedId: string | null
  /** True once the walk reached the oldest message. */
  complete: boolean
  updatedAt: number
  /**
   * Start of the last drain that processed work, or the first backfill pass,
   * in Unix milliseconds.
   *
   * The dirty-session queue is in memory, so a reload between a write and the
   * next drain used to lose it — and the backfill cannot recover those messages
   * once it has latched `complete`. A boot pass re-queues every session updated
   * at or after this instant.
   */
  lastDrainAt?: number
}

export const DEFAULT_CHAT_SEARCH_STATE: ChatSearchStateRow = {
  id: "singleton",
  oldestProjectedAt: null,
  oldestProjectedId: null,
  complete: false,
  updatedAt: 0,
}

/** Messages examined per lazy-backfill step. */
export const BACKFILL_BATCH_SIZE = 500

/** Rows read per page when scanning history beyond the resident corpus. */
const SCAN_PAGE_SIZE = 1_000

/**
 * A message's searchable body, plus the mentions it cited.
 *
 * The mention labels matter because half of them are not IN the body. An `@`
 * pick that stages a memory, an issue or a Feishu document leaves no token
 * behind — the message reads as plain prose, and searching for the issue you
 * attached would find nothing. `metadata.mentions` is the only record that the
 * turn cited them, so the projection folds it in.
 *
 * This is also what `metadata.mentions` is FOR. The field was written at send
 * time and read by nobody, which made "searchable/auditable without regex
 * re-parsing" a promise the code did not keep.
 *
 * `getMessageMentions` handles the legacy fallback (older rows re-parse their
 * text), so a backfill pass over history stays correct without a migration —
 * and it re-projects idempotently, so old rows pick this up on the next walk.
 */
export function mentionAwareSearchText(message: { parts: unknown; metadata?: unknown }): string {
  const body = projectSearchText(message.parts)
  const mentions = getMessageMentions({
    metadata: message.metadata as Record<string, unknown> | undefined,
  })
  if (mentions.length === 0) return body
  // Label and raw token both: the label is what the user recognises ("Fix the
  // race in the broker"), the raw token is what they may retype (`@issue:…`).
  const cited = mentions
    .flatMap((ref) => [ref.label, ref.raw ?? ref.id])
    .filter((part): part is string => Boolean(part))
    .join(" ")
  return body ? `${body}\n${cited}` : cited
}

/**
 * Project one message into its search row, or `null` when there is nothing to
 * match against. Storing an empty projection would cost space and buy nothing —
 * but callers must still advance their watermark past it (see
 * {@link backfillChatSearchTextStep}), or a message that projects to nothing
 * would wedge the walk on the same batch forever.
 */
export function projectMessageToSearchRow(message: StoredMessage): ChatSearchTextRow | null {
  const text = mentionAwareSearchText(message)
  if (!text) return null
  return {
    messageId: message.id,
    sessionId: message.sessionId,
    projectId: message.projectId ?? "",
    role: message.role,
    createdAt: message.createdAt,
    text,
  }
}

/** Upsert a batch of projections. Idempotent by `messageId`. */
export async function putChatSearchText(
  rows: readonly ChatSearchTextRow[],
  db: ReturnType<typeof getDb> = getDb()
): Promise<void> {
  if (rows.length === 0) return
  await db.chatSearchText.bulkPut(rows as ChatSearchTextRow[])
}

type ProjectionDb = ReturnType<typeof getDb>

/**
 * Every store that holds something derived from `messages`: the three
 * projections and their backfill checkpoints.
 *
 * Whoever deletes a message owns removing its projections, in the transaction
 * that deletes it: add these stores to that transaction and call
 * {@link removeMessageProjections} (or the session or source-switch form) in
 * it. The indexer's queue lives in memory, so a removal left to it is lost
 * when the process ends first, and nothing later notices: the backfill walks
 * messages, never projections without one.
 */
export function searchProjectionStores(db: ProjectionDb) {
  return [
    db.chatSearchText,
    db.chatResultIndex,
    db.mentionLinks,
    db.chatSearchState,
    db.chatResultIndexState,
    db.mentionLinkState,
  ]
}

/**
 * Remove what was derived from these messages. Runs in the caller's
 * transaction over {@link searchProjectionStores}. The result rows matter
 * most: a stale hit jumps nowhere, a stale result is inlined into a prompt as
 * though the message still said it.
 */
export async function removeMessageProjections(
  db: ProjectionDb,
  ids: readonly string[]
): Promise<void> {
  if (ids.length === 0) return
  await db.chatSearchText.bulkDelete([...ids])
  await db.chatResultIndex
    .where("messageId")
    .anyOf([...ids])
    .delete()
  await db.mentionLinks
    .where("messageId")
    .anyOf([...ids])
    .delete()
}

/** {@link removeMessageProjections} for every message of these sessions. */
export async function removeSessionProjections(
  db: ProjectionDb,
  sessionIds: readonly string[]
): Promise<void> {
  if (sessionIds.length === 0) return
  for (const store of [db.chatSearchText, db.chatResultIndex, db.mentionLinks])
    await store
      .where("sessionId")
      .anyOf([...sessionIds])
      .delete()
}

/**
 * Remove every projection and restart the backfill, for a transaction that
 * replaces the whole `messages` table (another Host's mirror, the account's
 * copy). The checkpoints go too: they say how far a walk of the old messages
 * got.
 */
export async function clearSearchProjections(db: ProjectionDb): Promise<void> {
  for (const store of searchProjectionStores(db)) await store.clear()
}

/** The indexer's removals: {@link removeMessageProjections} as a write of its own. */
export async function deleteChatSearchTextForMessages(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return
  const db = getDb()
  await db.transaction("rw", searchProjectionStores(db), async () => {
    await removeMessageProjections(db, ids)
  })
}

/** Drop every projection of a session. Called from the session delete paths. */
export async function deleteChatSearchTextForSession(sessionId: string): Promise<void> {
  const db = getDb()
  await db.transaction("rw", searchProjectionStores(db), async () => {
    await removeSessionProjections(db, [sessionId])
  })
}

/**
 * Write projections of messages read earlier. A message deleted since took its
 * projections with it, so the write shares a transaction with `messages` and
 * goes by what is stored there now, or it would put them back for good.
 * `write` must be an `async` function: Dexie keeps its transaction across a
 * native `await` only in one.
 */
function writeProjections<T>(db: ProjectionDb, write: () => Promise<T>): Promise<T> {
  return db.transaction("rw", [db.messages, ...searchProjectionStores(db)], write)
}

async function storedMessageIds(db: ProjectionDb, ids: readonly string[]): Promise<Set<string>> {
  return new Set(
    (await db.messages
      .where(":id")
      .anyOf([...ids])
      .primaryKeys()) as string[]
  )
}

export async function countChatSearchText(): Promise<number> {
  return getDb().chatSearchText.count()
}

/**
 * Re-project a whole session and reconcile its projections.
 *
 * Whole-session rather than incremental because `truncateThread` and the
 * other deletes *remove* messages: an append-only indexer would leave
 * projections behind that keep matching and then jump to a message that no
 * longer renders. Reconciling means one read of the session's rows through
 * `[sessionId+createdAt]` — cheap, and it makes the index exactly correct after
 * any mutation rather than eventually correct after the right one.
 *
 * Returns the rows written, so the caller can fold them into the resident corpus
 * without re-reading them.
 */
export async function reprojectSession(sessionId: string): Promise<{
  written: ChatSearchTextRow[]
  removed: string[]
}> {
  const db = getDb()
  const messages = (await db.messages
    .where("[sessionId+createdAt]")
    .between([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
    .toArray()) as StoredMessage[]

  const projected = messages.flatMap((message) => projectMessageToSearchRow(message) ?? [])
  const read = new Set(messages.map((message) => message.id))

  return writeProjections(db, async () => {
    const stored = new Set(
      (await db.messages.where("sessionId").equals(sessionId).primaryKeys()) as string[]
    )
    const present = messages.filter((message) => stored.has(message.id))
    const written = projected.filter((row) => stored.has(row.messageId))

    const existing = (await db.chatSearchText
      .where("sessionId")
      .equals(sessionId)
      .primaryKeys()) as string[]
    // A message that is gone, and one that now projects to nothing (its text was
    // edited away), are the same case: drop the projection. One stored since
    // the read is neither.
    const keep = new Set(written.map((row) => row.messageId))
    const removed = existing.filter((id) => !keep.has(id) && (read.has(id) || !stored.has(id)))

    if (removed.length > 0) await db.chatSearchText.bulkDelete(removed)
    await putChatSearchText(written, db)
    // Same message list, second projection. Reconciled rather than appended for
    // the same reason the search rows are: an edit or a truncate REMOVES
    // messages, and a stale result row would keep offering something whose
    // message no longer renders.
    await reconcileSessionResults(sessionId, present)
    // Third projection off the same list. Reconciled for the same reason: an
    // edited turn REMOVES citations, and an append-only index would keep claiming
    // a record is referenced by a message that no longer mentions it.
    await reconcileSessionMentionLinks(sessionId, present)

    return { written, removed }
  })
}

/**
 * Incrementally re-project a specific set of messages without reading the rest
 * of their sessions.
 *
 * Used by normal send/stream/delta/edit paths where the mutated `messageIds`
 * are known up front. Full-session reconciliation ({@link reprojectSession})
 * remains for bulk operations (truncate, clear, reload recovery) where omitted
 * messages need to be reconciled against disk.
 */
export async function reprojectMessages(messageIds: readonly string[]): Promise<{
  written: ChatSearchTextRow[]
  removed: string[]
}> {
  const uniqueIds = [...new Set(messageIds.filter(Boolean))]
  if (uniqueIds.length === 0) return { written: [], removed: [] }

  const db = getDb()
  const fetched = (await db.messages.bulkGet(uniqueIds)) as Array<StoredMessage | undefined>

  const messages = fetched.filter((message): message is StoredMessage => message !== undefined)
  const projected = messages.flatMap((message) => projectMessageToSearchRow(message) ?? [])

  return writeProjections(db, async () => {
    const stored = await storedMessageIds(db, uniqueIds)
    const present = messages.filter((message) => stored.has(message.id))
    const written = projected.filter((row) => stored.has(row.messageId))
    const keep = new Set(written.map((row) => row.messageId))
    const removed = uniqueIds.filter((id) => !keep.has(id))

    await removeMessageProjections(db, uniqueIds)
    await putChatSearchText(written, db)
    const results = present.flatMap((message) => projectMessageResults(message))
    if (results.length > 0) await db.chatResultIndex.bulkPut(results)
    const links = present.flatMap((message) => projectMessageMentionLinks(message))
    if (links.length > 0) await db.mentionLinks.bulkPut(links)

    return { written, removed }
  })
}

function searchCheckpoint(row: ChatSearchStateRow | undefined): ChatSearchStateRow {
  if (!row) return DEFAULT_CHAT_SEARCH_STATE
  if (row.lastDrainAt != null || row.oldestProjectedId === null) return row
  // Older walks had no recovery time. Replay in idle batches without clearing
  // searchable rows or synchronously reprojecting every session on boot.
  return { ...DEFAULT_CHAT_SEARCH_STATE, updatedAt: row.updatedAt, lastDrainAt: row.updatedAt }
}

export async function getChatSearchState(): Promise<ChatSearchStateRow> {
  return searchCheckpoint(await getDb().chatSearchState.get("singleton"))
}

export async function setChatSearchState(
  patch: Partial<Omit<ChatSearchStateRow, "id" | "updatedAt">>
): Promise<void> {
  const current = await getChatSearchState()
  await getDb().chatSearchState.put({
    ...current,
    ...patch,
    id: "singleton",
    updatedAt: Date.now(),
  })
}

/** Before the first index pass, the walk itself still covers all messages. */
export async function getLastIndexDrainAt(): Promise<number | null> {
  const state = await getChatSearchState()
  if (typeof state.lastDrainAt === "number" && Number.isFinite(state.lastDrainAt)) {
    return state.lastDrainAt
  }
  return state.complete ? state.updatedAt : null
}

export async function setLastIndexDrainAt(at: number): Promise<void> {
  await setChatSearchState({ lastDrainAt: at })
}

/**
 * Include writes sharing a millisecond with the start of the last pass.
 *
 * Two clocks, because persisting a message does not move `updatedAt`
 * (`lib/db/messages.ts` bumps `lastMessageAt` and `transcriptRevision`), while a
 * rename or a truncate does not move `lastMessageAt`. A filter scan rather than
 * an index probe for the same reason: only `updatedAt` is indexed. Session rows
 * carry no `parts`, and this runs once per boot.
 */
export async function listSessionIdsUpdatedSince(since: number): Promise<string[]> {
  const db = getDb()
  const verified = await readVerifiedSessionListRows(db)
  if (verified) {
    return verified
      .filter((row) => (row.updatedAt ?? 0) >= since || (row.lastMessageAt ?? 0) >= since)
      .map((row) => row.id)
  }
  return (await db.sessions
    .filter((s) => {
      const row = s as { updatedAt?: unknown; lastMessageAt?: unknown }
      const updated = typeof row.updatedAt === "number" ? row.updatedAt : 0
      const lastMessage = typeof row.lastMessageAt === "number" ? row.lastMessageAt : 0
      return updated >= since || lastMessage >= since
    })
    .primaryKeys()) as string[]
}

/**
 * Project one descending batch of history.
 *
 * Newest-first on purpose: users search recent conversations far more often than
 * old ones, so walking down from the newest message makes search useful within
 * the first step instead of after the whole corpus is done. The upgrade callback
 * stays O(1) and this runs at idle.
 *
 * The watermark advances by messages **examined**, not messages stored, so a
 * batch that projects to nothing still makes progress.
 */
export async function backfillChatSearchTextStep({
  batchSize = BACKFILL_BATCH_SIZE,
}: { batchSize?: number } = {}): Promise<{ projected: number; complete: boolean }> {
  const scope = captureDatabaseScope()
  const state = await getChatSearchState()
  if (state.complete) return { projected: 0, complete: true }

  const db = getDb()
  const startedAt = Date.now()
  const ordered =
    state.oldestProjectedAt === null || state.oldestProjectedId === null
      ? db.messages.orderBy("[createdAt+id]")
      : db.messages
          .where("[createdAt+id]")
          .below([state.oldestProjectedAt, state.oldestProjectedId])

  const batch = (await ordered.reverse().limit(batchSize).toArray()) as StoredMessage[]

  /**
   * Whether the walk is still where this step read it. The projections were
   * cleared, or another window walked on, otherwise: this step's rows and
   * checkpoint belong to a walk that no longer exists.
   */
  const stillHere = async () => {
    const now = searchCheckpoint(await db.chatSearchState.get("singleton"))
    return (
      now.oldestProjectedAt === state.oldestProjectedAt &&
      now.oldestProjectedId === state.oldestProjectedId &&
      now.complete === state.complete &&
      now.lastDrainAt === state.lastDrainAt
    )
  }

  if (batch.length === 0) {
    if (!scope.isActive()) return { projected: 0, complete: false }
    const finished = await db.transaction("rw", db.chatSearchState, async () => {
      if (!(await stillHere())) return false
      const current = (await db.chatSearchState.get("singleton")) ?? DEFAULT_CHAT_SEARCH_STATE
      await db.chatSearchState.put({
        ...current,
        lastDrainAt: current.lastDrainAt ?? startedAt,
        complete: true,
        updatedAt: Date.now(),
      })
      return true
    })
    if (!finished) return { projected: 0, complete: false }
    notifyChatSearchTextBackfilled({
      rows: [],
      complete: true,
      databaseName: scope.databaseName,
      databaseEpoch: scope.databaseEpoch,
    })
    return { projected: 0, complete: true }
  }

  const projected = batch.flatMap((message) => projectMessageToSearchRow(message) ?? [])
  const projectedResults = batch.flatMap((message) => projectMessageResults(message))
  const projectedLinks = batch.flatMap((message) => projectMessageMentionLinks(message))
  const oldest = batch[batch.length - 1]
  const complete = batch.length < batchSize
  if (!scope.isActive()) return { projected: 0, complete: false }
  const rows = await writeProjections(db, async () => {
    if (!scope.isActive() || !(await stillHere())) return null
    const stored = await storedMessageIds(
      db,
      batch.map((message) => message.id)
    )
    const isStored = (row: { messageId: string }) => stored.has(row.messageId)
    const live = projected.filter(isStored)
    await putChatSearchText(live, db)
    const results = projectedResults.filter(isStored)
    if (results.length > 0) await db.chatResultIndex.bulkPut(results)
    const links = projectedLinks.filter(isStored)
    if (links.length > 0) await db.mentionLinks.bulkPut(links)
    // The three indexes share this walk, so they share its checkpoint. Kept as
    // a row each rather than read off `chatSearchState` so they can be rewound
    // independently later without one migration meaning two things.
    const checkpoint = {
      id: "singleton" as const,
      oldestProjectedAt: oldest.createdAt,
      oldestProjectedId: oldest.id,
      complete,
      updatedAt: Date.now(),
    }
    const current = await db.chatSearchState.get("singleton")
    await db.chatSearchState.put({
      ...current,
      ...checkpoint,
      lastDrainAt: current?.lastDrainAt ?? startedAt,
    })
    await db.chatResultIndexState.put(checkpoint)
    await db.mentionLinkState.put(checkpoint)
    return live
  })
  if (rows === null) return { projected: 0, complete: false }

  notifyChatSearchTextBackfilled({
    rows,
    complete,
    databaseName: scope.databaseName,
    databaseEpoch: scope.databaseEpoch,
  })

  return { projected: rows.length, complete }
}

/** The newest `limit` projections, newest-first. Seeds the resident corpus. */
export async function loadNewestChatSearchText(limit: number): Promise<ChatSearchTextRow[]> {
  if (limit <= 0) return []
  return getDb().chatSearchText.orderBy("[createdAt+messageId]").reverse().limit(limit).toArray()
}

/**
 * Walk projections older than `before`, newest-first, until `visit` returns
 * `false`.
 *
 * Accepts either a composite `{ createdAt, messageId }` cursor (which never
 * skips same-millisecond siblings at the resident/disk cutoff) or a bare
 * millisecond timestamp (strictly older than `[before, ""]`).
 *
 * This is the path for history that did not fit the resident corpus. Paged
 * explicitly rather than via `Collection.each`, because `each` cannot be stopped
 * — and stopping early is the whole point: a query that already has enough hits
 * must not read the rest of the account's history.
 */
export async function scanOlderChatSearchText(
  before: number | ChatSearchBoundary,
  visit: (row: ChatSearchTextRow) => boolean
): Promise<void> {
  const db = getDb()
  let cursor: [number, string] =
    typeof before === "number" ? [before, ""] : [before.createdAt, before.messageId]
  for (;;) {
    const page = await db.chatSearchText
      .where("[createdAt+messageId]")
      .below(cursor)
      .reverse()
      .limit(SCAN_PAGE_SIZE)
      .toArray()
    if (page.length === 0) return
    for (const row of page) {
      if (visit(row) === false) return
    }
    const last = page[page.length - 1]
    cursor = [last.createdAt, last.messageId]
    if (page.length < SCAN_PAGE_SIZE) return
  }
}

/**
 * One conversation's projections, newest first, within `[after, before)`:
 * `limit` rows from `offset`.
 *
 * Read through `[sessionId+createdAt]`, so a list narrowed to one conversation
 * reads that conversation rather than the account's history down to it — the
 * difference between one index range and a walk of everything newer.
 */
export async function readSessionChatSearchText(
  sessionId: string,
  {
    after,
    before,
    offset = 0,
    limit,
  }: { after?: number; before?: number; offset?: number; limit: number }
): Promise<ChatSearchTextRow[]> {
  if (limit <= 0) return []
  return getDb()
    .chatSearchText.where("[sessionId+createdAt]")
    .between([sessionId, after ?? -Infinity], [sessionId, before ?? Infinity], true, false)
    .reverse()
    .offset(offset)
    .limit(limit)
    .toArray()
}
