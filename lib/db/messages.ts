/**
 * Dexie persistence layer for chat session messages and transcript deltas.
 *
 * Handles message serialization, incremental streaming persistence, cold
 * history paging, ended-turn tool-part repair, metadata updates, and deletion
 * projections.
 */
import { personalMessageMetadata, isPendingPersonalMetadata } from "@/lib/execution/personal-marks"
import { tombstoneAgentTurnOperations } from "./shared-run-journal"
import { measureOperation } from "@/lib/perf/operation-performance"
import type { UIMessage } from "ai"
import type { ChatSession } from "@cognia/agent-config-types"
import { isBranched, visibleThread } from "@/lib/chat/branch-visibility"
import {
  planMessageRemoval,
  planThreadTruncation,
  type MessageRemovalPlan,
  type ThreadTruncationPlan,
} from "@/lib/chat/thread-removal"
import { mergeChatTurnMetadata } from "@/lib/chat/continuation"
import {
  HISTORY_PREVIEW_MIN_TOTAL,
  HISTORY_PREVIEW_TAIL,
  visibleTail,
} from "@/lib/chat/history-preview"
import { readPetDelivery } from "@/lib/chat/pet-turns"
import { closeEndedTurnToolParts } from "@/lib/chat/phantom-run"
import Dexie from "dexie"
import { loggers } from "@cognia/logging"
import { refusedHostMessageOf } from "@/lib/chat/refused-host-message"
import { publishChatLifecycleEvent } from "@/lib/chat/lifecycle-events"
import {
  applyReactionChange,
  type MessageReaction,
  type ReactionChange,
  type StoredMessage,
} from "@cognia/agent-config-types"
import { noteCommittedMessage } from "@/lib/chat/search/committed-messages"
import * as searchIndexer from "@/lib/chat/search/indexer"

function markSessionDirtySafe(sessionId: string): void {
  searchIndexer.markSessionDirty(sessionId)
}

function markMessagesDirtySafe(sessionId: string, messageIds: readonly string[]): void {
  if (typeof searchIndexer.markMessagesDirty === "function") {
    searchIndexer.markMessagesDirty(sessionId, messageIds)
  } else {
    searchIndexer.markSessionDirty(sessionId)
  }
}

function markMessagesRemovedSafe(messageIds: readonly string[]): void {
  if (typeof searchIndexer.markMessagesRemoved === "function") {
    searchIndexer.markMessagesRemoved(messageIds)
  }
}
import { finishMemoryRevocation } from "@/lib/memory/lifecycle/claim-deletion-closure"
import {
  memoryRevocationTables,
  revokeMemoryEvidenceForMessages,
  revokeSessionMemoryInTransaction,
  sessionMemoryDeletionTables,
} from "./memory-governance"
import { normalizeMessageMedia } from "@/lib/chat/media/normalize-message-media"
import { persistMessageSessionAssets } from "./session-assets"
import {
  invalidateTranscriptRuntime,
  publishTranscriptRevision,
  transcriptTurnKeysOf,
  withTranscriptRuntimeLock,
} from "@/lib/chat/transcript/revision-events"
import {
  captureDatabaseScope,
  type DatabaseScopeSnapshot,
  getDb,
  withDbReopenRetry,
} from "./schema"
import {
  removeMessageProjections,
  removeSessionProjections,
  searchProjectionStores,
} from "./chat-search-text"
import { recordTombstones } from "./tombstones"
import { resolveScopeProjectId } from "./project-scope"
import {
  collectUnreferencedMessageMedia,
  isMessageOwnedMediaRef,
  messageMediaRefRows,
} from "./message-media-refs"
import { parseMediaRef } from "./message-media"
import {
  isImagePart,
  readImageEditVersion,
  withImageEditVersion,
  type ImageEditVersionV1,
} from "@/lib/chat/image-edit/version"
import { assertSessionWritable } from "@/lib/chat/session-write-guard"
import { stripPromptPreambleFromParts } from "@/lib/chat/prompt-preamble"
import { extractPlainText } from "@/lib/chat/message-text"
import { emptyWorkingSet } from "@/lib/chat/working-set"
import { inboundPartsForReplay } from "@/lib/db/inbound-stored-parts"
import { newRowId } from "./row-id"

function newId() {
  return newRowId("m")
}

/** Max characters kept in the denormalized {@link ChatSession.lastMessagePreview}. */
const PREVIEW_MAX = 120

/** Concatenate the text of a message's `text` parts (ignores tool/file parts). */
function messageText(parts: StoredMessage["parts"]): string {
  let out = ""
  for (const p of parts ?? []) {
    if (p && typeof p === "object" && (p as { type?: unknown }).type === "text") {
      const t = (p as { text?: unknown }).text
      if (typeof t === "string") out += (out ? " " : "") + t
    }
  }
  return out
}

/** One-line, length-capped preview derived from a message's text parts. */
function previewOf(parts: StoredMessage["parts"]): string {
  // The sidebar previews what was said, not the context envelope in front of it.
  return messageText(stripPromptPreambleFromParts(parts ?? []) as StoredMessage["parts"])
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, PREVIEW_MAX)
}

/**
 * Refresh the session's denormalized last-message preview for a message
 * written OUTSIDE {@link persistMessages}.
 *
 * `persistMessages` is the only writer that kept `lastMessagePreview` /
 * `lastMessageAt` current, but connector traffic never goes through it: an
 * inbound platform message, a manual reply and a Lark history import are each
 * a direct `messages.add`/`put`, and a platform edit or delete rewrites a row in
 * place. The Inbox list reads the denormalized pair instead of opening one
 * message query per conversation, so every one of those writers has to keep it
 * true or the list shows yesterday's preview for today's message.
 *
 * Only moves the preview forward (or rewrites it for the same message): a
 * late-arriving older message must not replace a newer preview. Best-effort —
 * the message itself has already committed, and a missing session row is a
 * no-op.
 */
export async function stampSessionLastMessage(
  sessionId: string,
  message: Pick<StoredMessage, "parts" | "createdAt">,
  options?: { scope?: { assertActive(): void } }
): Promise<void> {
  try {
    options?.scope?.assertActive()
    const db = getDb()
    await db.transaction("rw", db.sessions, async () => {
      options?.scope?.assertActive()
      const session = await db.sessions.get(sessionId)
      if (!session) return
      if (typeof session.lastMessageAt === "number" && session.lastMessageAt > message.createdAt) {
        return
      }
      await db.sessions.update(sessionId, {
        lastMessagePreview: previewOf(message.parts),
        lastMessageAt: message.createdAt,
      })
    })
  } catch {
    // Decoration on the session row; the transcript write already landed.
  }
}

/** The session's rows in the order the transcript shows them. */
function sessionRowsInOrder(
  db: ReturnType<typeof getDb>,
  sessionId: string
): Promise<StoredMessage[]> {
  return db.messages
    .where("[sessionId+createdAt]")
    .between([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
    .toArray()
}

/**
 * Recompute `session.lastMessagePreview` / `lastMessageAt` inside an open
 * transaction after deleting or clearing messages, so the sidebar never keeps
 * displaying deleted text.
 */
export async function refreshSessionLastMessageInTransaction(
  db: ReturnType<typeof getDb>,
  sessionId: string
): Promise<void> {
  const session = await db.sessions.get(sessionId)
  if (!session) return
  let recent = await db.messages
    .where("[sessionId+createdAt]")
    .between([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
    .reverse()
    .limit(32)
    .toArray()
  // The newest row stored may sit on a version the conversation does not show.
  if (recent.some(isBranched)) {
    recent = visibleThread(
      await sessionRowsInOrder(db, sessionId),
      session.activeBranchByGroup ?? {}
    ).toReversed()
  }
  const previewRow = recent.find((candidate) => previewOf(candidate.parts).length > 0) ?? recent[0]
  if (previewRow) {
    await db.sessions.update(sessionId, {
      lastMessagePreview: previewOf(previewRow.parts),
      lastMessageAt: previewRow.createdAt,
    })
  } else {
    await db.sessions.update(sessionId, {
      lastMessagePreview: undefined,
      lastMessageAt: undefined,
    })
  }
}

async function bumpTranscriptRevision(
  db: ReturnType<typeof getDb>,
  sessionId: string
): Promise<number | null> {
  const session = await db.sessions.get(sessionId)
  if (!session) return null
  const revision = (session.transcriptRevision ?? 0) + 1
  await db.sessions.update(sessionId, { transcriptRevision: revision })
  return revision
}

/** Maintain derived data for a page of messages deleted in the caller's cleanup transaction. */
export async function refreshDeletedMessageProjections(
  db: ReturnType<typeof getDb>,
  rows: readonly Pick<StoredMessage, "id" | "sessionId">[]
) {
  const active = captureDatabaseScope()
  const ids = rows.map((row) => row.id)
  const sessions = new Set(rows.map((row) => row.sessionId))
  await tombstoneAgentTurnOperations(sessions, db, new Set(ids))
  await removeMessageProjections(db, ids)
  const scope = { db, assertActive: active.assertActive }
  const affectedClaims = await revokeMemoryEvidenceForMessages(ids, Date.now(), scope)
  const revisions = new Map<string, number>()
  for (const id of sessions) {
    await refreshSessionLastMessageInTransaction(db, id)
    const revision = await bumpTranscriptRevision(db, id)
    if (revision !== null) revisions.set(id, revision)
  }
  return async () => {
    for (const id of sessions) snapshotsFor(db).delete(id)
    if (!active.isActive() || db.name !== active.databaseName) return
    searchIndexer.markMessagesRemoved(ids, { bulk: true })
    await finishMemoryRevocation(affectedClaims, scope)
    for (const [id, revision] of revisions) {
      if (!active.isActive()) return
      await publishTranscriptRevision(id, revision)
    }
  }
}

/**
 * Per-session snapshot of the last *committed* persist: message id →
 * `{ ref, createdAt }`. `ref` is the in-memory `UIMessage` object reference at
 * the time it was written. The streaming adapter keeps object references stable
 * for messages that didn't change (`lib/chat/sdk-message-adapter.ts`), so ref-equality
 * against this snapshot cleanly tells `persistMessages` which rows are
 * unchanged and can be skipped — turning a per-event O(n) full-table rewrite
 * into O(changed rows). It also caches `createdAt` so steady-state streaming
 * never has to `bulkGet` existing rows just to preserve ordering.
 *
 * Writes are serialized at this persistence boundary, including asynchronous
 * streaming checkpoints and turn seals. Any out-of-band mutation of a session's rows
 * (clear / truncate / delete) must call `invalidatePersistSnapshot`.
 */
type PersistSnapshot = Map<string, { ref: WeakRef<UIMessage>; createdAt: number }>
/** Optional ownership fence for provider-originated transcript writes. */
export interface MessagePersistOptions {
  shouldPersist?: () => boolean
  /** Intentional removals; omissions alone cannot delete another writer's rows. */
  deleteIds?: string[]
  /** An object also fences legacy frames whose generation value is absent. */
  runtimeGeneration?: { value?: string }
}

// A bound message reads its producer and ancestors at commit. Opening a
// separate executionRuns read while holding sessions deadlocks behind a
// queued writer of both stores. Nested writes inherit their caller's scope.
function messageRunStores(db: ReturnType<typeof getDb>) {
  return Dexie.currentTransaction ? [] : [db.executionRuns]
}

// An insert-only parent can omit the memory stores. An edit must revoke its
// old citations in the same transaction, including during work settlement.
function messageRevisionStores(db: ReturnType<typeof getDb>) {
  const tables = memoryRevocationTables(db)
  const parent = Dexie.currentTransaction
  return parent ? tables.filter((table) => parent.storeNames.includes(table.name)) : tables
}

function canPersist(
  options: MessagePersistOptions | undefined,
  session?: Pick<ChatSession, "engineSession">
): boolean {
  return (
    options?.shouldPersist?.() !== false &&
    (!options?.runtimeGeneration ||
      (session !== undefined &&
        options.runtimeGeneration.value === session.engineSession?.generation))
  )
}
const snapshotsByDatabase = new WeakMap<ReturnType<typeof getDb>, Map<string, PersistSnapshot>>()
interface PendingStream {
  messages: UIMessage[]
  started: boolean
  options?: MessagePersistOptions
}
const pendingWrites = new Map<
  string,
  Map<string, { promise: Promise<unknown>; stream?: PendingStream; scope: DatabaseScopeSnapshot }>
>()

function snapshotsFor(db: ReturnType<typeof getDb>): Map<string, PersistSnapshot> {
  let snapshots = snapshotsByDatabase.get(db)
  if (!snapshots) {
    snapshots = new Map()
    snapshotsByDatabase.set(db, snapshots)
  }
  return snapshots
}

function assertDatabaseScope(databaseName: string): void {
  if (getDb().name !== databaseName) throw new Error("Message persistence database scope changed")
}

async function invalidateWritableTranscript(
  db: ReturnType<typeof getDb>,
  sessionId: string,
  active: DatabaseScopeSnapshot
) {
  const session = await db.sessions.get(sessionId)
  active.assertActive()
  assertSessionWritable(session, "send-message")
  await invalidateTranscriptRuntime(sessionId, { assertActive: active.assertActive })
  active.assertActive()
}

async function afterTranscriptCommit(sessionId: string, finalize: () => Promise<void>) {
  let enclosingTransaction = Dexie.currentTransaction
  while (enclosingTransaction?.parent) enclosingTransaction = enclosingTransaction.parent
  if (enclosingTransaction) {
    // A nested transaction resolving is not a durable commit. Publish and
    // collect media only after the outer acceptance/settlement commits.
    enclosingTransaction.on("complete", () => {
      void Dexie.ignoreTransaction(finalize).catch((error: unknown) => {
        loggers.store.warn("committed transcript finalization failed", {
          sessionId,
          error: String(error),
        })
      })
    })
  } else {
    await finalize()
  }
}

function collectTranscriptMedia(scope: DatabaseScopeSnapshot, candidates: Iterable<string>) {
  return withDbReopenRetry(() => {
    scope.assertActive()
    return collectUnreferencedMessageMedia(candidates, { db: getDb() })
  })
}

async function prepareMessage(
  databaseName: string,
  sessionId: string,
  message: UIMessage
): Promise<UIMessage> {
  assertDatabaseScope(databaseName)
  const withAssets = await persistMessageSessionAssets(sessionId, message)
  assertDatabaseScope(databaseName)
  const normalized = await normalizeMessageMedia(withAssets)
  assertDatabaseScope(databaseName)
  return normalized
}

/** Preserve invocation order even when media preparation or a database write stalls. */
function enqueueTranscriptWrite<T>(
  sessionId: string,
  write: () => Promise<T>,
  stream?: PendingStream
): Promise<T> {
  return measureOperation("storage.messages.write", () =>
    enqueueTranscriptWriteNow(sessionId, write, stream)
  )
}

function enqueueTranscriptWriteNow<T>(
  sessionId: string,
  write: () => Promise<T>,
  stream?: PendingStream
): Promise<T> {
  // An enclosing acceptance/settlement transaction already serializes these
  // stores. Chaining onto a promise created by an earlier write leaves its
  // Dexie zone and lets the transcript commit independently of its receipt.
  if (Dexie.currentTransaction) return write()
  const scope = captureDatabaseScope()
  const databaseName = getDb().name
  let sessions = pendingWrites.get(databaseName)
  if (!sessions) {
    sessions = new Map()
    pendingWrites.set(databaseName, sessions)
  }
  const last = sessions.get(sessionId)
  const previous = last?.scope.isActive() ? last.promise : Promise.resolve()
  const work = previous
    .catch(() => undefined)
    .then(() => {
      scope.assertActive()
      assertDatabaseScope(databaseName)
      return write()
    })
  sessions.set(sessionId, { promise: work, stream, scope })
  const cleanup = () => {
    if (sessions.get(sessionId)?.promise !== work) return
    sessions.delete(sessionId)
    if (sessions.size === 0) pendingWrites.delete(databaseName)
  }
  void work.then(cleanup, cleanup)
  return work
}

/** Drop the cached persist snapshot for a session (see `persistSnapshots`). */
export function invalidatePersistSnapshot(sessionId: string): void {
  snapshotsFor(getDb()).delete(sessionId)
}

/** Drop all per-database persist snapshots when a test fixture restores the same DB object. */
export function __resetMessageSnapshotsForDatabase(db: ReturnType<typeof getDb> = getDb()): void {
  snapshotsByDatabase.delete(db)
  pendingWrites.delete(db.name)
}

/**
 * Metadata keys that `listMessages` synthesizes from top-level columns. They
 * exist on the in-memory `UIMessage` purely so the UI can read them without
 * threading props; the column is the source of truth, so `persistMessages`
 * strips them back out rather than duplicating them into the metadata blob.
 */
const HOISTED_META_KEYS = [
  "senderId",
  "senderKind",
  "sessionId",
  "createdAt",
  "turnKey",
  "collaboration",
] as const

/**
 * Drop the hoisted keys from a message's metadata ahead of a write. Returns
 * `undefined` when nothing else remains, matching the "don't store an empty
 * blob" convention.
 */
export function stripHoistedMeta(
  meta: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!meta) return undefined
  const copy = { ...meta }
  for (const key of HOISTED_META_KEYS) delete copy[key]
  return Object.keys(copy).length > 0 ? copy : undefined
}

/**
 * One `UIMessage` as the row shape every writer of `messages` must produce.
 *
 * Exported because `replaceSessionTranscript` is not the only writer: the
 * thread-handoff import replaces a whole transcript inside its OWN transaction,
 * because it has to stamp the session's ownership lock atomically with the
 * history and the write guard would refuse the locked row. Sharing the builder
 * keeps the hoisted columns and `stripHoistedMeta` in one place, so a second
 * writer cannot quietly store a differently shaped row.
 */
export function toStoredMessageRow(
  message: UIMessage,
  fields: {
    id: string
    sessionId: string
    projectId?: string
    parts: StoredMessage["parts"]
    createdAt: number
  }
): StoredMessage {
  const meta = (message as { metadata?: Record<string, unknown> }).metadata
  const senderKindRaw = meta?.senderKind
  const platformMessage = meta?.platformMessage as
    { messageId?: unknown; conversationKey?: unknown } | undefined
  return {
    id: fields.id,
    sessionId: fields.sessionId,
    projectId: fields.projectId,
    role: message.role,
    ...(typeof platformMessage?.messageId === "string"
      ? { platformMessageId: platformMessage.messageId }
      : {}),
    ...(typeof platformMessage?.conversationKey === "string"
      ? { platformConversationKey: platformMessage.conversationKey }
      : {}),
    parts: fields.parts,
    turnKey: typeof meta?.turnKey === "string" ? meta.turnKey : undefined,
    senderId: typeof meta?.senderId === "string" ? meta.senderId : undefined,
    senderKind:
      senderKindRaw === "user" || senderKindRaw === "assistant" || senderKindRaw === "system"
        ? senderKindRaw
        : undefined,
    collaboration: collaborationColumnOf(meta),
    metadata: stripHoistedMeta(meta),
    createdAt: fields.createdAt,
  }
}

/** Connector content is owned by transport revisions, never a stale UI snapshot. */
function preserveInboundRevision(row: StoredMessage, previous: StoredMessage | undefined): void {
  row.platformMessageId = row.metadata?.platformMessage?.messageId ?? row.platformMessageId
  row.platformConversationKey =
    row.metadata?.platformMessage?.conversationKey ?? row.platformConversationKey
  if (!previous?.metadata?.platformMessage) return
  row.parts = inboundPartsForReplay(previous.parts)
  row.platformMessageId = previous.platformMessageId ?? previous.metadata.platformMessage.messageId
  row.platformConversationKey =
    previous.platformConversationKey ?? previous.metadata.platformMessage.conversationKey
  const metadata = { ...row.metadata }
  for (const key of [
    "platformMessage",
    "inboundA2UI",
    "inboundLabels",
    "replyTo",
    "editedAt",
    "editCount",
    "deletedAt",
    "inboundEditRevision",
    "inboundEditBase",
    "inboundMatrixRevisions",
    "inboundMutationRevision",
  ]) {
    delete metadata[key]
    if (Object.hasOwn(previous.metadata, key)) metadata[key] = previous.metadata[key]
  }
  row.metadata = metadata
}

/**
 * The `collaboration` column from the in-memory message.
 *
 * `rowToUIMessage` hoists the column onto `metadata`, and `stripHoistedMeta`
 * takes it back off before a write. Nothing used to put it back on the row,
 * so the author a room runner stamps on a user turn written by another
 * principal (ADR-0177) was dropped on the very first persist, and a shared
 * session's rows lost their server author the moment the list was rewritten.
 */
function collaborationColumnOf(
  meta: Record<string, unknown> | undefined
): StoredMessage["collaboration"] {
  const value = meta?.collaboration
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as StoredMessage["collaboration"])
    : undefined
}

/**
 * One stored row as the in-memory `UIMessage` the app works with.
 *
 * Hoist top-level senderId/senderKind into metadata so the UI layer can read
 * them off the in-memory UIMessage. (The store itself uses ai.UIMessage which
 * has no senderId field.) We also surface `sessionId` so per-message components
 * like the trigger badge can read it without threading new props, and
 * `createdAt` so the timeline minimap and the message action bar can show a
 * real wall-clock time instead of falling back to "now".
 *
 * Every key hoisted here MUST be listed in HOISTED_META_KEYS so the next
 * persist strips it back out — the column stays the source of truth.
 */
export function rowToUIMessage(r: StoredMessage): UIMessage {
  const metadata: Record<string, unknown> = { ...(r.metadata ?? {}) }
  if (r.senderId !== undefined) metadata.senderId = r.senderId
  if (r.senderKind !== undefined) metadata.senderKind = r.senderKind
  if (r.turnKey !== undefined) metadata.turnKey = r.turnKey
  if (r.collaboration !== undefined) metadata.collaboration = r.collaboration
  metadata.sessionId = r.sessionId
  metadata.createdAt = r.createdAt
  return noteCommittedMessage(r.sessionId, {
    id: r.id,
    role: r.role,
    parts:
      r.metadata &&
      (Object.hasOwn(r.metadata, "platformMessage") || Object.hasOwn(r.metadata, "inboundA2UI"))
        ? inboundPartsForReplay(r.parts)
        : r.parts,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  } as UIMessage)
}

export function listMessages(sessionId: string): Promise<UIMessage[]> {
  return measureOperation("storage.messages.load", () => listMessagesNow(sessionId))
}

async function listMessagesNow(sessionId: string): Promise<UIMessage[]> {
  const rows = await getDb()
    .messages.where("[sessionId+createdAt]")
    .between([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
    .toArray()
  return rows.map(rowToUIMessage)
}

// Match the messages table's query budget. No page is a writable transcript.
const HISTORY_PAGE_SIZE = 500

/**
 * One readonly snapshot spans count, preview and prefix. Concurrent writes
 * therefore cannot move the tail boundary between reads. A cancelled switch
 * stops at the next page without returning a partial transcript.
 *
 * The preview holds only messages the full history will show under `picks`.
 * Where the newest rows cannot tell, there is none.
 */
export function listColdHistory(
  sessionId: string,
  picks: Record<string, string>,
  onPreview: (tail: UIMessage[], total: number) => void,
  isCurrent: () => boolean
): Promise<UIMessage[] | undefined> {
  const db = getDb()
  return measureOperation("storage.messages.load", () =>
    db.transaction("r", db.messages, async () => {
      const total = await countMessages(sessionId)
      if (!isCurrent()) return
      if (total <= HISTORY_PREVIEW_MIN_TOTAL) return listMessagesNow(sessionId)
      const tail = await listRecentMessagesNow(sessionId, HISTORY_PREVIEW_TAIL)
      if (!isCurrent()) return
      const shown = await visibleTail(tail, picks, async (ids) =>
        (await db.messages.bulkGet(ids)).flatMap((row) =>
          row?.sessionId === sessionId ? [rowToUIMessage(row)] : []
        )
      )
      if (!isCurrent()) return
      if (shown?.length) Dexie.ignoreTransaction(() => onPreview(shown, total))

      const prefixLength = total - tail.length
      const messages: UIMessage[] = []
      let start = 0
      let includeStart = true
      let skipTies = 0
      while (messages.length < prefixLength) {
        if (!isCurrent()) return
        const page = await db.messages
          .where("[sessionId+createdAt]")
          .between([sessionId, start], [sessionId, Number.MAX_SAFE_INTEGER], includeStart)
          .offset(skipTies)
          .limit(Math.min(HISTORY_PAGE_SIZE, prefixLength - messages.length))
          .toArray()
        for (const row of page) messages.push(rowToUIMessage(row))
        if (messages.length === prefixLength) break
        // Keep getAll on the common path. Only a timestamp split across
        // pages needs a cursor offset in the index's primary-key tie order.
        const end = page[page.length - 1].createdAt
        if (end !== start) skipTies = 0
        for (let i = page.length - 1; i >= 0 && page[i].createdAt === end; i--) skipTies++
        start = end
        const atBoundary = await db.messages
          .where("[sessionId+createdAt]")
          .equals([sessionId, start])
          .count()
        includeStart = skipTies < atBoundary
        if (!includeStart) skipTies = 0
      }
      messages.push(...tail)
      return messages
    })
  )
}

/**
 * The newest `limit` messages of a session, still in ascending order.
 *
 * For callers that only want the tail. `listMessages` reads every row of the
 * conversation *with its `parts`* — a single tool result can be tens of KB, so
 * on a long session that is megabytes read to keep a few dozen messages. The
 * `@chat:` transcript snapshot was doing exactly that: a full-session read to
 * keep the last 40.
 *
 * `.reverse().limit(n)` walks the `[sessionId+createdAt]` index backwards and
 * stops, then reverses the slice so callers see the same order
 * `listMessages` gives them.
 */
export function listRecentMessages(sessionId: string, limit: number): Promise<UIMessage[]> {
  return measureOperation("storage.messages.load", () => listRecentMessagesNow(sessionId, limit))
}

export async function getLatestReplyPreview(sessionId: string) {
  const row = await getDb()
    .messages.where("[sessionId+createdAt]")
    .between([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
    .reverse()
    .filter(
      (message) =>
        message.role === "assistant" ||
        (message.role === "system" && readPetDelivery(message.metadata) !== null)
    )
    .first()
  if (!row) return undefined
  const delivery = row.role === "system" && readPetDelivery(row.metadata)
  const text = delivery
    ? previewOf([{ type: "text", text: delivery.title ?? delivery.text }])
    : previewOf(row.parts)
  return { id: row.id, at: row.createdAt, text }
}

async function listRecentMessagesNow(sessionId: string, limit: number): Promise<UIMessage[]> {
  if (limit <= 0) return []
  const rows = await getDb()
    .messages.where("[sessionId+createdAt]")
    .between([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
    .reverse()
    .limit(limit)
    .toArray()
  // Reverse the complete index order, including the primary key for ties.
  return rows.reverse().map(rowToUIMessage)
}

/**
 * How many messages a session has. Counted on the `[sessionId+createdAt]`
 * index alone, so no row (and no `parts` payload) is read.
 */
export function countMessages(sessionId: string): Promise<number> {
  return getDb()
    .messages.where("[sessionId+createdAt]")
    .between([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
    .count()
}

/**
 * Persist the current message list for a session.
 *
 * Streaming sends one event per token-batch, so this gets called many times
 * per turn. We diff by id: upsert what's still here, delete ordinary messages
 * that disappeared. Connector and agent-turn-owned rows survive omissions from stale windows;
 * their removal goes through an explicit clear, truncate or delete operation.
 * That keeps the IO proportional to *changed* messages instead of total
 * messages, which matters once a session grows past a few dozen turns.
 */
export function replaceSessionTranscript(
  sessionId: string,
  messages: UIMessage[],
  options?: MessagePersistOptions
): Promise<void> {
  return enqueueTranscriptWrite(sessionId, () =>
    replaceSessionTranscriptNow(sessionId, messages, options)
  )
}

async function replaceSessionTranscriptNow(
  sessionId: string,
  messages: UIMessage[],
  options?: MessagePersistOptions
): Promise<void> {
  if (options?.shouldPersist?.() === false) return
  const mediaScope = captureDatabaseScope()
  const db = getDb()
  const now = Date.now()
  const normalizedMessages = await Promise.all(
    messages.map((message) => prepareMessage(db.name, sessionId, message))
  )
  assertDatabaseScope(db.name)

  // Owning workspace for these rows (Workspace isolation, Dexie v86). Resolved
  // once per call from the session — messages inherit their session's project.
  // Falls back to the active project for a session row that predates the column.
  const session = await db.sessions.get(sessionId)
  if (!canPersist(options, session)) return
  assertSessionWritable(session, "send-message")
  const projectId = session?.projectId ?? (await resolveScopeProjectId())

  // Captured outside the transaction so we can fan-out trigger.chat.message
  // events for newly-arrived user messages once the rows are persisted.
  const newUserMessages: ChatTriggerMessage[] = []

  // Built inside the transaction, applied to `persistSnapshots` only after the
  // write commits — so a thrown/aborted transaction never leaves the cache
  // ahead of disk.
  let nextSnapshot: PersistSnapshot | null = null
  let clearSnapshot = false
  const orphanCandidates = new Set<string>()
  let publishedRevision: number | null = null
  let publishedTurnKeys: string[] | undefined
  let affectedClaims: string[] | undefined
  let writtenMessageIds: string[] = []
  let deletedMessageIds: string[] = []

  const committedDb = await withDbReopenRetry(async () => {
    assertDatabaseScope(db.name)
    const transactionDb = getDb()
    const snapshot = snapshotsFor(transactionDb).get(sessionId)
    orphanCandidates.clear()
    affectedClaims = undefined
    newUserMessages.length = 0
    nextSnapshot = null
    clearSnapshot = false
    publishedRevision = null
    publishedTurnKeys = undefined
    writtenMessageIds = []
    deletedMessageIds = []
    await transactionDb.transaction(
      "rw",
      [
        transactionDb.messages,
        transactionDb.messageMediaRefs,
        transactionDb.sessions,
        transactionDb.syncTombstones,
        ...searchProjectionStores(transactionDb),
        ...messageRunStores(transactionDb),
        ...messageRevisionStores(transactionDb),
        ...(options?.deleteIds?.length ? [transactionDb.sharedRunJournals] : []),
      ],
      async () => {
        const currentSession = await transactionDb.sessions.get(sessionId)
        if (!canPersist(options, currentSession)) return
        assertSessionWritable(currentSession, "send-message")
        // Existing ids for this session — used to compute deletions. `primaryKeys`
        // reads the index only (no row/parts deserialization), so this stays cheap.
        const existingKeys = await transactionDb.messages
          .where("sessionId")
          .equals(sessionId)
          .primaryKeys()
        const existingIds = new Set(existingKeys as string[])

        if (messages.length === 0) clearSnapshot = true

        // createdAt source: prefer the in-memory snapshot; only fetch rows from
        // Dexie for ids that exist on disk but aren't cached (cold start). In
        // steady-state streaming the snapshot covers every existing id, so this
        // read — the old per-event full-table `bulkGet` — is skipped entirely.
        const createdAtById = new Map<string, number>()
        if (snapshot) {
          for (const [id, entry] of snapshot) createdAtById.set(id, entry.createdAt)
        }
        const missingIds = [...existingIds].filter((id) => !createdAtById.has(id))

        const fetched =
          missingIds.length > 0 ? await transactionDb.messages.bulkGet(missingIds) : []
        for (const row of fetched) {
          if (row) createdAtById.set(row.id, row.createdAt)
        }

        // Only changed/new rows are written; unchanged ones are skipped via
        // ref-equality against the snapshot. `incomingIds` still covers *all*
        // messages so deletion stays computed against the full set.
        const rows: StoredMessage[] = []
        const incomingIds = new Set<string>()
        nextSnapshot = new Map()

        for (let i = 0; i < messages.length; i++) {
          const message = messages[i]
          const normalizedMessage = normalizedMessages[i] ?? message
          const id = message.id ?? newId()
          incomingIds.add(id)

          const stampedAt = (message.metadata as { createdAt?: unknown } | undefined)?.createdAt
          const createdAt =
            createdAtById.get(id) ??
            (typeof stampedAt === "number" && Number.isFinite(stampedAt) ? stampedAt : now + i)
          nextSnapshot.set(id, { ref: new WeakRef(message), createdAt })

          const prevEntry = snapshot?.get(id)
          if (prevEntry?.ref.deref() === message && existingIds.has(id)) {
            continue
          }

          const meta = (message as { metadata?: Record<string, unknown> }).metadata
          rows.push(
            toStoredMessageRow(message, {
              id,
              sessionId,
              projectId,
              parts: normalizedMessage.parts,
              createdAt,
            })
          )
          // `triggerWorkflows: false` opts a message out of the
          // `trigger.chat.message` fan-out. Live-voice turns set it: the
          // user spoke to the assistant directly and never went through the
          // send path, so firing chat-message workflows would surprise
          // them. The flag must be present on FIRST persist —
          // `updateMessageMetadata` cannot retract a dispatch that already
          // happened.
          if (!existingIds.has(id) && message.role === "user" && meta?.triggerWorkflows !== false) {
            newUserMessages.push({ id, role: message.role, parts: normalizedMessage.parts })
          }
        }

        const omittedIds = [...existingIds].filter((id) => !incomingIds.has(id))
        const omittedRows =
          omittedIds.length > 0 ? await transactionDb.messages.bulkGet(omittedIds) : []
        // A pane is not the sole writer of an agent-turn transcript or of
        // a conversation an integration appends events to, just as it is
        // not the sole writer of connector rows. Preserve omissions even
        // on a cold write or before revision hydration; removal requires
        // an explicit clear/truncate/delete operation.
        const toDelete = omittedRows.flatMap((row) =>
          row &&
          (options?.deleteIds?.includes(row.id) ||
            (!currentSession?.agentTurnOwner &&
              !currentSession?.integrationThreadKey &&
              !row.metadata?.platformMessage &&
              !refusedHostMessageOf(row)))
            ? [row.id]
            : []
        )
        if (options?.deleteIds?.length && toDelete.length)
          await tombstoneAgentTurnOperations(new Set([sessionId]), transactionDb, new Set(toDelete))
        const changedIds = [...toDelete, ...rows.map((row) => row.id)]
        const refs =
          changedIds.length > 0
            ? await transactionDb.messageMediaRefs
                .where("messageId")
                .anyOf(changedIds)
                .filter(isMessageOwnedMediaRef)
                .toArray()
            : []
        for (const ref of refs) orphanCandidates.add(ref.hash)
        // This field belongs to the WorkingSet writer, never to a stale
        // renderer UIMessage. Read only changed existing rows so normal
        // streaming remains proportional to the changed message count.
        const previousRows = await transactionDb.messages.bulkGet(
          rows.filter((row) => existingIds.has(row.id)).map((row) => row.id)
        )
        const previousById = new Map(
          previousRows.flatMap((row) => (row ? [[row.id, row] as const] : []))
        )
        for (const row of rows) {
          row.metadata = mergeChatTurnMetadata(row.metadata, previousById.get(row.id)?.metadata)
          const markedMetadata = personalMessageMetadata(
            row.id,
            row.metadata,
            previousById.get(row.id)?.metadata,
            { rowExists: previousById.has(row.id) }
          )
          row.metadata = isPendingPersonalMetadata(markedMetadata)
            ? await Dexie.waitFor(markedMetadata)
            : markedMetadata
          if (!existingIds.has(row.id) && currentSession?.platformBinding)
            row.metadata = { ...row.metadata, personalMarkVersion: 1 }
          preserveInboundRevision(row, previousById.get(row.id))
          row.workingSetSnapshot = existingIds.has(row.id)
            ? previousById.get(row.id)?.workingSetSnapshot
            : (currentSession?.workingSet ?? emptyWorkingSet())
        }
        const editedExistingIds = rows
          .filter(
            (row) =>
              existingIds.has(row.id) &&
              JSON.stringify(row.parts ?? []) !==
                JSON.stringify(previousById.get(row.id)?.parts ?? [])
          )
          .map((row) => row.id)
        if (toDelete.length || editedExistingIds.length) {
          affectedClaims = await revokeMemoryEvidenceForMessages(
            [...toDelete, ...editedExistingIds],
            now,
            { db: transactionDb, assertActive: mediaScope.assertActive }
          )
        }
        deletedMessageIds = toDelete
        writtenMessageIds = rows.map((row) => row.id)
        // Before the delete, and in its commit: a paired client learns
        // that a message is gone only from here.
        await recordTombstones("messages", toDelete, now, undefined, transactionDb)
        if (toDelete.length > 0) {
          await transactionDb.messages.bulkDelete(toDelete)
          await removeMessageProjections(transactionDb, toDelete)
        }
        if (rows.length > 0) await transactionDb.messages.bulkPut(rows)
        // Stamp while holding the message write transaction: a delayed
        // post-commit preview must not undo a concurrent recall.
        // A stale stream can omit a newer connector-owned row that
        // survived above. The sidebar follows canonical history, not
        // the tail of the caller's older in-memory snapshot.
        const lastRow = await transactionDb.messages
          .where("[sessionId+createdAt]")
          .between([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
          .reverse()
          .first()
        if (
          lastRow &&
          currentSession &&
          (currentSession.lastMessageAt !== lastRow.createdAt ||
            currentSession.lastMessagePreview === undefined)
        ) {
          await transactionDb.sessions.update(sessionId, {
            lastMessagePreview: previewOf(lastRow.parts),
            lastMessageAt: lastRow.createdAt,
          })
        }
        if (changedIds.length > 0) {
          await transactionDb.messageMediaRefs
            .where("messageId")
            .anyOf(changedIds)
            .filter(isMessageOwnedMediaRef)
            .delete()
        }
        const replacementRefs = rows.flatMap((row) =>
          messageMediaRefRows(row.id, row.sessionId, row.parts)
        )
        if (replacementRefs.length > 0) {
          await transactionDb.messageMediaRefs.bulkPut(replacementRefs)
        }
        if (changedIds.length > 0) {
          publishedRevision = await bumpTranscriptRevision(transactionDb, sessionId)
          const removed = new Set(toDelete)
          publishedTurnKeys = transcriptTurnKeysOf(
            rows,
            omittedRows.filter((row): row is StoredMessage => !!row && removed.has(row.id))
          )
        }
      }
    )
    return transactionDb
  })

  await afterTranscriptCommit(sessionId, async () => {
    if (!mediaScope.isActive()) return
    assertDatabaseScope(db.name)
    if (affectedClaims) {
      await finishMemoryRevocation(affectedClaims, {
        db: committedDb,
        assertActive: mediaScope.assertActive,
      })
      if (!mediaScope.isActive()) return
    }
    if (orphanCandidates.size > 0) {
      await collectTranscriptMedia(mediaScope, orphanCandidates)
      if (!mediaScope.isActive()) return
    }
    if (publishedRevision !== null) {
      await publishTranscriptRevision(sessionId, publishedRevision, undefined, publishedTurnKeys)
    }

    if (!mediaScope.isActive()) return
    // Commit the cache only after the transaction resolved cleanly.
    const persistSnapshots = snapshotsFor(committedDb)
    if (clearSnapshot) {
      persistSnapshots.delete(sessionId)
    } else if (nextSnapshot) {
      // Drop dead sessions when another conversation starts. Do not evict live
      // streams: a fixed session cap makes concurrent streams repeatedly fall
      // back to full-history reconciliation. Weak refs never retain the bodies.
      if (!persistSnapshots.has(sessionId)) {
        for (const [id, saved] of persistSnapshots) {
          let live = false
          for (const entry of saved.values()) {
            if (entry.ref.deref() !== undefined) {
              live = true
              break
            }
          }
          if (!live) persistSnapshots.delete(id)
        }
      }
      persistSnapshots.set(sessionId, nextSnapshot)
      const saved = persistSnapshots.get(sessionId)!
      for (const id of writtenMessageIds) {
        const message = saved.get(id)?.ref.deref()
        if (message) noteCommittedMessage(sessionId, message)
      }
    }

    if (newUserMessages.length > 0) {
      // Fire-and-forget so persistence is never blocked by the workflow
      // subsystem. Each user-message arrival is its own trigger event so a
      // workflow scoped to the session/character fans out once per message.
      void dispatchChatMessageTriggers(
        mediaScope,
        sessionId,
        newUserMessages,
        session?.characterId
      ).catch(() => {
        // Swallow — the trigger fan-out is best-effort and must not surface
        // to the chat send pipeline.
      })
    }

    // Derived search text trails persistence by design. Queue only the exact
    // mutated/deleted message ids so draining doesn't re-read and decrypt the
    // entire conversation on every turn.
    if (deletedMessageIds.length > 0) markMessagesRemovedSafe(deletedMessageIds)
    if (writtenMessageIds.length > 0) markMessagesDirtySafe(sessionId, writtenMessageIds)
  })
}

/**
 * Backward-compatible name for callers that still own a complete transcript
 * snapshot. Partial windows must use {@link commitMessageDelta}; omissions in
 * this API delete ordinary messages. Connector rows and agent-turn-owned
 * transcripts require explicit deletion.
 */
export const persistMessages = replaceSessionTranscript

export interface MessageDelta {
  /** Messages to insert or replace. Omitted stored messages remain untouched. */
  upserts?: UIMessage[]
  /** Explicit deletions. IDs belonging to another session are ignored. */
  deleteIds?: string[]
  /**
   * When true, refuse to write orphan rows if the session row no longer exists
   * (e.g., permanent deletion won the race against a late background writer).
   */
  requireSession?: boolean
  /** Reject a late reply when its parent question was deleted during preparation. */
  replyToUserId?: string
  /**
   * Message IDs that were previously persisted and are being revised in place:
   * if a row is absent inside the transaction, it was deleted and must not be
   * resurrected.
   */
  updateOnlyIds?: readonly string[]
  /**
   * Account database partition + epoch captured when the caller started. Checked
   * at enqueue, transaction, and finalization boundaries so account switch/lock
   * never lets a late write land in another database.
   */
  scope?: { assertActive(): void }
}

const preparedDeltaScope = Symbol("prepared-message-delta")
export interface PreparedMessageDelta extends MessageDelta {
  readonly [preparedDeltaScope]: { database: ReturnType<typeof getDb>; sessionId: string }
}

/** Prepare assets and images before entering an enclosing acceptance transaction. */
export async function prepareMessageDelta(
  sessionId: string,
  delta: MessageDelta
): Promise<PreparedMessageDelta> {
  const database = getDb()
  const upserts = await Promise.all(
    (delta.upserts ?? []).map((message) => prepareMessage(database.name, sessionId, message))
  )
  assertDatabaseScope(database.name)
  return { ...delta, upserts, [preparedDeltaScope]: { database, sessionId } }
}

/**
 * Persist an explicit partial transcript change without treating unloaded
 * history as deleted. This is the safe write path for timeline/detail paging,
 * reconnect reconciliation, and any producer that does not own a full
 * session snapshot.
 */
export function commitMessageDelta(
  sessionId: string,
  delta: MessageDelta | PreparedMessageDelta
): Promise<void> {
  delta.scope?.assertActive()
  return enqueueTranscriptWrite(sessionId, () => commitMessageDeltaNow(sessionId, delta))
}

/**
 * Conditionally close dangling tool parts on ended turns inside a single Dexie
 * transaction.
 *
 * Re-reads live rows inside the transaction so a repair computed from an older
 * snapshot can never overwrite a concurrently settled tool result back to an
 * error or resurrect a concurrently deleted message.
 */
export async function repairEndedTurnToolParts(
  sessionId: string,
  candidateIds: readonly string[],
  options: { trailingMayBeLive?: boolean } = {}
): Promise<number> {
  const targetIds = new Set(candidateIds.filter(Boolean))
  if (targetIds.size === 0) return 0
  return enqueueTranscriptWrite(sessionId, async () => {
    const db = getDb()
    let publishedRevision: number | null = null
    let publishedTurnKeys: string[] | undefined
    let repairedIds: string[] = []

    await db.transaction("rw", [db.messages, db.sessions], async () => {
      const currentSession = await db.sessions.get(sessionId)
      if (!currentSession) return
      assertSessionWritable(currentSession, "send-message")

      const liveRows = (await db.messages
        .where("[sessionId+createdAt]")
        .between([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
        .toArray()) as StoredMessage[]
      if (liveRows.length === 0) return

      const liveById = new Map(liveRows.map((row) => [row.id, row]))
      const liveUiMessages = liveRows.map(rowToUIMessage)
      const repaired = closeEndedTurnToolParts(liveUiMessages, {
        trailingMayBeLive: options.trailingMayBeLive,
      })
      if (repaired.changed.length === 0) return

      const updates: StoredMessage[] = []
      for (const patched of repaired.changed) {
        if (!targetIds.has(patched.id)) continue
        const live = liveById.get(patched.id)
        if (!live) continue
        if (JSON.stringify(live.parts ?? []) === JSON.stringify(patched.parts ?? [])) continue
        updates.push({
          ...live,
          parts: patched.parts,
        })
      }
      if (updates.length === 0) return

      await db.messages.bulkPut(updates)
      repairedIds = updates.map((row) => row.id)
      publishedRevision = await bumpTranscriptRevision(db, sessionId)
      publishedTurnKeys = transcriptTurnKeysOf(updates, [])
    })

    if (repairedIds.length > 0) {
      invalidatePersistSnapshot(sessionId)
      markMessagesDirtySafe(sessionId, repairedIds)
      if (publishedRevision !== null) {
        await publishTranscriptRevision(sessionId, publishedRevision, undefined, publishedTurnKeys)
      }
    }
    return repairedIds.length
  })
}

async function commitMessageDeltaNow(
  sessionId: string,
  delta: MessageDelta | PreparedMessageDelta
): Promise<void> {
  delta.scope?.assertActive()
  const mediaScope = captureDatabaseScope()
  const db = getDb()
  const { upserts = [], deleteIds = [], requireSession = false, updateOnlyIds } = delta
  const updateOnlySet = updateOnlyIds?.length ? new Set(updateOnlyIds) : null
  const prepared = preparedDeltaScope in delta ? delta[preparedDeltaScope] : undefined
  if (prepared && (prepared.database !== db || prepared.sessionId !== sessionId)) {
    throw new Error("Prepared message delta scope changed")
  }
  const session = await db.sessions.get(sessionId)
  delta.scope?.assertActive()
  if (requireSession && !session && !delta.replyToUserId) return
  assertSessionWritable(session, "send-message")
  const projectId = session?.projectId ?? (await resolveScopeProjectId())
  delta.scope?.assertActive()
  const normalized = prepared
    ? upserts
    : await Promise.all(upserts.map((message) => prepareMessage(db.name, sessionId, message)))
  const upsertIds = normalized.map((message) => message.id || newId())
  if (new Set(upsertIds).size !== upsertIds.length) {
    throw new Error("Message delta contains duplicate upsert ids")
  }

  assertDatabaseScope(db.name)
  delta.scope?.assertActive()
  let newUserMessages: ChatTriggerMessage[] = []
  const orphanCandidates = new Set<string>()
  let deletedMessageIds: string[] = []
  let publishedRevision: number | null = null
  let publishedTurnKeys: string[] | undefined
  let affectedClaims: string[] | undefined
  let effectiveUpsertIds: string[] = []

  await db.transaction(
    "rw",
    [
      db.messages,
      db.messageMediaRefs,
      db.sessions,
      ...messageRunStores(db),
      ...messageRevisionStores(db),
      ...(deleteIds.length
        ? [db.sharedRunJournals, db.syncTombstones, ...searchProjectionStores(db)]
        : []),
    ],
    async () => {
      delta.scope?.assertActive()
      const currentSession = await db.sessions.get(sessionId)
      if (delta.replyToUserId) {
        const user = await db.messages.get(delta.replyToUserId)
        if (!currentSession || user?.sessionId !== sessionId || user.role !== "user")
          throw new Error("The reply no longer has a parent turn")
        const insertingReply = normalized.some(
          (message, index) => message.role === "assistant" && !updateOnlySet?.has(upsertIds[index]!)
        )
        if (insertingReply) {
          const later = await db.messages
            .where("[sessionId+createdAt]")
            .between([sessionId, user.createdAt], [sessionId, Number.MAX_SAFE_INTEGER])
            .filter(
              (row) => row.role === "user" && (row.createdAt > user.createdAt || row.id > user.id)
            )
            .first()
          if (later) throw new Error("Cannot append a recovered answer after a newer turn")
        }
      }
      if (requireSession && !currentSession) return
      assertSessionWritable(currentSession, "send-message")
      const existingUpserts = await db.messages.bulkGet(upsertIds)
      const existingById = new Map(
        existingUpserts
          .filter((row): row is StoredMessage => row !== undefined)
          .map((row) => [row.id, row])
      )
      for (const row of existingById.values()) {
        if (row.sessionId !== sessionId) {
          throw new Error("Message delta cannot move a message between sessions")
        }
      }

      const now = Date.now()
      const rows: StoredMessage[] = []
      normalized.forEach((message, index) => {
        const id = upsertIds[index]!
        // A previously persisted row that disappeared was explicitly deleted;
        // revising it must not resurrect the deleted message.
        if (updateOnlySet?.has(id) && !existingById.has(id)) return
        const meta = (message as { metadata?: Record<string, unknown> }).metadata
        const senderKindRaw = meta?.senderKind
        const senderKind =
          senderKindRaw === "user" || senderKindRaw === "assistant" || senderKindRaw === "system"
            ? senderKindRaw
            : undefined
        const row: StoredMessage = {
          id,
          sessionId,
          projectId,
          role: message.role,
          parts: message.parts,
          turnKey: typeof meta?.turnKey === "string" ? meta.turnKey : undefined,
          senderId: typeof meta?.senderId === "string" ? meta.senderId : undefined,
          senderKind,
          collaboration: collaborationColumnOf(meta),
          metadata: mergeChatTurnMetadata(stripHoistedMeta(meta), existingById.get(id)?.metadata),
          workingSetSnapshot: existingById.has(id)
            ? existingById.get(id)?.workingSetSnapshot
            : (currentSession?.workingSet ?? emptyWorkingSet()),
          createdAt:
            existingById.get(id)?.createdAt ??
            (typeof meta?.createdAt === "number" && Number.isFinite(meta.createdAt)
              ? meta.createdAt
              : now + index),
        }
        // Mark bound rows below, while retaining the ordinary synchronous row map.
        preserveInboundRevision(row, existingById.get(id))
        rows.push(row)
      })
      effectiveUpsertIds = rows.map((row) => row.id)
      for (const row of rows) {
        const markedMetadata = personalMessageMetadata(
          row.id,
          row.metadata,
          existingById.get(row.id)?.metadata,
          { rowExists: existingById.has(row.id) }
        )
        row.metadata = isPendingPersonalMetadata(markedMetadata)
          ? await Dexie.waitFor(markedMetadata)
          : markedMetadata
        if (!existingById.has(row.id) && currentSession?.platformBinding)
          row.metadata = { ...row.metadata, personalMarkVersion: 1 }
      }

      const requestedDeleteIds = [...new Set(deleteIds)].filter(
        (id) => !effectiveUpsertIds.includes(id)
      )
      const existingDeletes = await db.messages.bulkGet(requestedDeleteIds)
      const effectiveDeleteIds = existingDeletes
        .filter((row): row is StoredMessage => row?.sessionId === sessionId)
        .map((row) => row.id)
      deletedMessageIds = effectiveDeleteIds
      const editedIds = rows
        .filter(
          (row) =>
            existingById.has(row.id) &&
            JSON.stringify(row.parts ?? []) !==
              JSON.stringify(existingById.get(row.id)?.parts ?? [])
        )
        .map((row) => row.id)
      if (effectiveDeleteIds.length || editedIds.length) {
        affectedClaims = await revokeMemoryEvidenceForMessages(
          [...effectiveDeleteIds, ...editedIds],
          Date.now(),
          { db, assertActive: mediaScope.assertActive }
        )
      }
      const changedIds = [...effectiveDeleteIds, ...effectiveUpsertIds]
      if (changedIds.length === 0) return

      newUserMessages = rows.filter(
        (row) =>
          !existingById.has(row.id) &&
          row.role === "user" &&
          row.metadata?.triggerWorkflows !== false
      )

      const oldRefs = await db.messageMediaRefs
        .where("messageId")
        .anyOf(changedIds)
        .filter(isMessageOwnedMediaRef)
        .toArray()
      for (const ref of oldRefs) orphanCandidates.add(ref.hash)
      if (effectiveDeleteIds.length > 0) {
        await tombstoneAgentTurnOperations(new Set([sessionId]), db, new Set(effectiveDeleteIds))
        await recordTombstones("messages", effectiveDeleteIds, now, undefined, db)
        await db.messages.bulkDelete(effectiveDeleteIds)
        await removeMessageProjections(db, effectiveDeleteIds)
      }
      if (rows.length > 0) await db.messages.bulkPut(rows)
      if (effectiveDeleteIds.length > 0) {
        await refreshSessionLastMessageInTransaction(db, sessionId)
      }
      await db.messageMediaRefs
        .where("messageId")
        .anyOf(changedIds)
        .filter(isMessageOwnedMediaRef)
        .delete()
      const replacementRefs = rows.flatMap((row) =>
        messageMediaRefRows(row.id, row.sessionId, row.parts)
      )
      if (replacementRefs.length > 0) await db.messageMediaRefs.bulkPut(replacementRefs)
      publishedRevision = await bumpTranscriptRevision(db, sessionId)
      publishedTurnKeys = transcriptTurnKeysOf(
        rows,
        existingDeletes.filter((row): row is StoredMessage => row?.sessionId === sessionId)
      )
    }
  )

  const finalize = async () => {
    if (!mediaScope.isActive()) return
    assertDatabaseScope(db.name)
    delta.scope?.assertActive()
    for (const messageId of deletedMessageIds)
      publishChatLifecycleEvent({ type: "message-deleted", sessionId, messageId })
    invalidatePersistSnapshot(sessionId)
    if (affectedClaims) {
      await finishMemoryRevocation(affectedClaims, { db, assertActive: mediaScope.assertActive })
      if (!mediaScope.isActive()) return
    }
    if (orphanCandidates.size > 0) {
      await collectTranscriptMedia(mediaScope, orphanCandidates)
      if (!mediaScope.isActive()) return
    }
    if (publishedRevision !== null) {
      await publishTranscriptRevision(sessionId, publishedRevision, undefined, publishedTurnKeys)
    }
    if (!mediaScope.isActive()) return
    if (newUserMessages.length > 0) {
      void dispatchChatMessageTriggers(
        mediaScope,
        sessionId,
        newUserMessages,
        session?.characterId
      ).catch(() => {})
    }
    if (deletedMessageIds.length > 0) markMessagesRemovedSafe(deletedMessageIds)
    if (effectiveUpsertIds.length > 0) {
      const written = new Set(effectiveUpsertIds)
      for (const message of delta.upserts ?? []) {
        if (written.has(message.id)) noteCommittedMessage(sessionId, message)
      }
      markMessagesDirtySafe(sessionId, effectiveUpsertIds)
    }
  }
  await afterTranscriptCommit(sessionId, finalize)
}

/**
 * Persist an append-only stream update without reconciling the full session.
 *
 * This is deliberately narrower than {@link persistMessages}: callers may use
 * it only for mid-turn growth where the message set/order is unchanged and the
 * trailing message is the sole mutation. A missing or incompatible snapshot
 * falls back to the full reconciler, so the first chunk and every message
 * boundary retain the normal insertion/deletion guarantees.
 */
export function persistStreamingMessages(
  sessionId: string,
  messages: UIMessage[],
  options?: MessagePersistOptions
): Promise<void> {
  if (options?.shouldPersist?.() === false) return Promise.resolve()
  const pending = pendingWrites.get(getDb().name)?.get(sessionId)
  if (pending?.stream && !pending.stream.started && pending.scope.isActive()) {
    pending.stream.messages = messages
    pending.stream.options = options
    return pending.promise as Promise<void>
  }
  // At most one trailing stream snapshot waits behind a slow write. A full
  // persist/delta replaces the queue entry and is an ordering barrier.
  const stream: PendingStream = { messages, started: false, options }
  return enqueueTranscriptWrite(
    sessionId,
    () => {
      stream.started = true
      return persistStreamingMessagesNow(sessionId, stream.messages, stream.options)
    },
    stream
  )
}

async function persistStreamingMessagesNow(
  sessionId: string,
  messages: UIMessage[],
  options?: MessagePersistOptions
): Promise<void> {
  if (options?.shouldPersist?.() === false) return
  const db = getDb()
  const last = messages.at(-1)
  const snapshot = snapshotsFor(db).get(sessionId)
  const lastEntry = last?.id ? snapshot?.get(last.id) : undefined
  const first = messages[0]
  const previous = messages.length > 1 ? messages[messages.length - 2] : undefined
  const snapshotMatches =
    last !== undefined &&
    last.id.length > 0 &&
    snapshot !== undefined &&
    snapshot.size === messages.length &&
    lastEntry !== undefined &&
    (first === undefined || snapshot.has(first.id)) &&
    (previous === undefined || snapshot.has(previous.id))

  if (!snapshotMatches) {
    await replaceSessionTranscriptNow(sessionId, messages, options)
    return
  }

  const meta = (last as { metadata?: Record<string, unknown> }).metadata
  const senderId = typeof meta?.senderId === "string" ? meta.senderId : undefined
  const senderKindRaw = meta?.senderKind
  const senderKind =
    senderKindRaw === "user" || senderKindRaw === "assistant" || senderKindRaw === "system"
      ? senderKindRaw
      : undefined
  const normalizedLast = await prepareMessage(db.name, sessionId, last)
  assertDatabaseScope(db.name)
  let orphanHashes: string[] = []
  const updated = await db.transaction(
    "rw",
    [db.messages, db.messageMediaRefs, db.sessions, ...messageRunStores(db)],
    async () => {
      // Read inside the transaction that it guards: this runs on every stream
      // flush, so a separate `get` was an extra round-trip per flush — and a
      // pre-check outside the write is one a concurrent lock can slip past.
      const currentSession = await db.sessions.get(sessionId)
      if (!canPersist(options, currentSession)) return -1
      assertSessionWritable(currentSession, "continue-run")
      const existing = await db.messages.get(last.id)
      if (!existing) return 0
      if (existing.sessionId !== sessionId) {
        throw new Error("Streaming persistence cannot move a message between sessions")
      }
      const row: StoredMessage = {
        ...existing,
        role: last.role,
        parts: normalizedLast.parts,
        turnKey: typeof meta?.turnKey === "string" ? meta.turnKey : undefined,
        senderId,
        senderKind,
        metadata: mergeChatTurnMetadata(stripHoistedMeta(meta), existing.metadata),
      }
      const markedMetadata = personalMessageMetadata(row.id, row.metadata, existing.metadata, {
        rowExists: true,
      })
      row.metadata = isPendingPersonalMetadata(markedMetadata)
        ? await Dexie.waitFor(markedMetadata)
        : markedMetadata
      preserveInboundRevision(row, existing)
      await db.messages.put(row)
      const replacementRefs = messageMediaRefRows(last.id, sessionId, row.parts)
      const oldRefs = await db.messageMediaRefs
        .where("messageId")
        .equals(last.id)
        .filter(isMessageOwnedMediaRef)
        .toArray()
      const nextHashes = new Set(replacementRefs.map((ref) => ref.hash))
      orphanHashes = oldRefs.filter((ref) => !nextHashes.has(ref.hash)).map((ref) => ref.hash)
      // Text growth usually leaves attachments unchanged. Avoid rewriting the
      // ledger and probing every other owner of the same media on every tick.
      if (orphanHashes.length > 0 || oldRefs.length !== replacementRefs.length) {
        await db.messageMediaRefs
          .where("messageId")
          .equals(last.id)
          .filter(isMessageOwnedMediaRef)
          .delete()
        if (replacementRefs.length > 0) await db.messageMediaRefs.bulkPut(replacementRefs)
      }
      return 1
    }
  )

  // An out-of-band delete can invalidate an otherwise compatible in-memory
  // snapshot. Recover through the full path instead of silently dropping the
  // streamed row.
  if (updated === -1) return
  if (updated === 0) {
    invalidatePersistSnapshot(sessionId)
    await replaceSessionTranscriptNow(sessionId, messages, options)
    return
  }

  assertDatabaseScope(db.name)
  snapshot.set(last.id, { ref: new WeakRef(last), createdAt: lastEntry.createdAt })
  noteCommittedMessage(sessionId, last)
  if (orphanHashes.length > 0) {
    await collectUnreferencedMessageMedia(orphanHashes, { db })
  }
  markMessagesDirtySafe(sessionId, [last.id])
}

type ChatTriggerMessage = Pick<UIMessage, "id" | "role" | "parts">

/**
 * Look up workflows subscribed to `trigger.chat.message` for the session's
 * character + session scope and invoke the orchestrator for each match.
 *
 * Kept here (rather than in the chat-send path) so every code path that
 * lands a user message in Dexie — direct chat, IM bridge inbound,
 * scheduled replay — fans out triggers consistently.
 *
 * The payload carries what the user wrote as `text`, without the context the
 * composer attached to it, like a connector event's `plainText`.
 */
async function dispatchChatMessageTriggers(
  active: DatabaseScopeSnapshot,
  sessionId: string,
  newUserMessages: readonly ChatTriggerMessage[],
  characterId?: string
): Promise<void> {
  // Resolve the lightweight in-memory subscription index first. Most messages
  // have no matching workflow, so avoid loading the orchestrator/plugin graph
  // (and touching Dexie again) on that overwhelmingly common path.
  const { findMatchingWorkflows } = await import("@/lib/workflow/runtime/trigger-subscriptions")
  if (!active.isActive()) return
  const matches = findMatchingWorkflows("trigger.chat.message", {
    characterId,
    sessionId,
  })
  if (matches.length === 0) return

  // Lazy-load the heavy runtime only when dispatch work actually exists.
  const [{ dispatchTrigger }, audit] = await Promise.all([
    import("@/lib/workflow/runtime/trigger-bridge"),
    import("@/lib/chat/trigger-audit-ring"),
  ])

  if (!active.isActive()) return
  const originAt = Date.now()
  await Promise.all(
    newUserMessages.flatMap((message) => {
      const messageId = message.id
      const payload = { messageId, sessionId, characterId, text: extractPlainText(message) }
      return matches.map((match) =>
        dispatchTrigger({
          workflowId: match.workflowId,
          kind: "trigger.chat.message",
          triggerId: match.nodeId,
          payload,
          originAt,
          binding: { sessionId, characterId },
        })
          .then(() => {
            if (!active.isActive()) return
            audit.recordTriggerAuditEntry({
              sessionId,
              messageId,
              kind: "trigger.chat.message",
              pluginId: null,
              workflowId: match.workflowId,
              status: "dispatched",
              timestamp: originAt,
            })
          })
          .catch((error: unknown) => {
            // Per-match failures are isolated so one bad workflow can't
            // block other subscribers from running.
            if (!active.isActive()) return
            audit.recordTriggerAuditEntry({
              sessionId,
              messageId,
              kind: "trigger.chat.message",
              pluginId: null,
              workflowId: match.workflowId,
              status: "error",
              timestamp: Date.now(),
              errorMessage: error instanceof Error ? error.message : String(error),
            })
          })
      )
    })
  )
}

export function clearMessages(sessionId: string): Promise<void> {
  const active = captureDatabaseScope()
  return enqueueTranscriptWrite(sessionId, () =>
    withTranscriptRuntimeLock(sessionId, () => clearMessagesNow(sessionId, active))
  )
}

async function clearMessagesNow(sessionId: string, active: DatabaseScopeSnapshot): Promise<void> {
  active.assertActive()
  const db = getDb()
  const scope = { db, assertActive: active.assertActive }
  await invalidateWritableTranscript(db, sessionId, active)
  let affectedClaims: string[] = []
  let released: string[] = []
  let revision: number | null = null
  await db.transaction(
    "rw",
    [
      db.messages,
      db.messageMediaRefs,
      db.sessions,
      db.sharedRunJournals,
      db.syncTombstones,
      ...sessionMemoryDeletionTables(db),
      ...searchProjectionStores(db),
    ],
    async () => {
      assertSessionWritable(await db.sessions.get(sessionId), "send-message")
      await tombstoneAgentTurnOperations(new Set([sessionId]), db)
      const ids = await db.messages.where("sessionId").equals(sessionId).primaryKeys()
      await recordTombstones("messages", ids as string[], Date.now(), undefined, db)
      await db.messages.bulkDelete(ids as string[])
      await removeSessionProjections(db, [sessionId])
      const refs = db.messageMediaRefs
        .where("sessionId")
        .equals(sessionId)
        .filter(isMessageOwnedMediaRef)
      released = (await refs.toArray()).map((ref) => ref.hash)
      await refs.delete()
      affectedClaims = await revokeSessionMemoryInTransaction([sessionId], scope, Date.now())
      await refreshSessionLastMessageInTransaction(db, sessionId)
      if (ids.length > 0) revision = await bumpTranscriptRevision(db, sessionId)
    }
  )
  if (!active.isActive()) return
  try {
    const { retireSessionAsidesParentContext } = await import("./resource-workbench-sessions")
    if (!active.isActive()) return
    await retireSessionAsidesParentContext(sessionId, db)
  } catch (error) {
    // The clear committed. An aside can rebuild inherited context lazily on
    // its next turn, so retirement must not make the parent clear fail.
    loggers.store.warn("session aside context retirement failed after clear", {
      sessionId,
      error: String(error),
    })
  }
  if (!active.isActive()) return
  publishChatLifecycleEvent({ type: "session-cleared", sessionId }, Dexie.currentTransaction)
  invalidatePersistSnapshot(sessionId)
  markSessionDirtySafe(sessionId)
  await finishMemoryRevocation(affectedClaims, scope)
  if (!active.isActive()) return
  if (released.length) await collectTranscriptMedia(active, released)
  if (revision !== null && active.isActive()) await publishTranscriptRevision(sessionId, revision)
}

/**
 * Delete one persisted message and invalidate every derived view of that row.
 * One version of several takes its own continuation with it
 * (`planMessageRemoval`). Resolves what went, or `null` when the row was
 * already gone.
 *
 * UI callers should use this helper instead of writing to the Dexie table
 * directly so the persist snapshot and indexed global search cannot retain a
 * message that no longer exists.
 */
export async function deleteStoredMessage(messageId: string): Promise<MessageRemovalPlan | null> {
  const active = captureDatabaseScope()
  const row = await getDb().messages.get(messageId)
  if (!row) return null
  active.assertActive()
  return removeStoredRows(row.sessionId, active, async (db) => {
    const current = await db.messages.get(messageId)
    if (!current || current.sessionId !== row.sessionId) return null
    // Only a message with versions can have anything hanging off it.
    return planMessageRemoval(
      isBranched(current) ? await sessionRowsInOrder(db, row.sessionId) : [current],
      messageId
    )
  })
}

/** Delete these rows of the session, and nothing else. Resolves the ones that were there. */
export async function deleteStoredMessages(
  sessionId: string,
  messageIds: readonly string[]
): Promise<string[]> {
  const removed = await removeStoredRows(sessionId, captureDatabaseScope(), async (db) => {
    const rows = await db.messages.bulkGet([...messageIds])
    return {
      ids: rows.flatMap((row) => (row?.sessionId === sessionId ? [row.id] : [])),
      adopt: [],
    }
  })
  return removed?.ids ?? []
}

/**
 * What deleting from `anchorId` on would take, from the rows as they are
 * stored now. `null` when the thread shown does not hold the message.
 */
export async function readThreadTruncation(
  sessionId: string,
  anchorId: string,
  picks: Record<string, string>
): Promise<ThreadTruncationPlan | null> {
  return planThreadTruncation(await sessionRowsInOrder(getDb(), sessionId), picks, anchorId)
}

export type ThreadTruncation =
  | { status: "deleted"; ids: string[] }
  /** The thread shown no longer holds the message. Nothing was deleted. */
  | { status: "missing" }
  /** The thread is not the one reviewed. Nothing was deleted. */
  | { status: "changed"; plan: ThreadTruncationPlan }

/**
 * Delete from `anchorId` to the end of the thread shown: exactly `reviewedIds`,
 * the rows the person was told about. Planned again inside the transaction, so
 * a message that arrived since cannot go unseen.
 */
export async function truncateThread(
  sessionId: string,
  anchorId: string,
  picks: Record<string, string>,
  reviewedIds: readonly string[]
): Promise<ThreadTruncation> {
  let outcome: ThreadTruncation = { status: "missing" }
  await removeStoredRows(sessionId, captureDatabaseScope(), async (db) => {
    const plan = planThreadTruncation(await sessionRowsInOrder(db, sessionId), picks, anchorId)
    if (!plan) return null
    const reviewed = new Set(reviewedIds)
    if (plan.ids.length !== reviewed.size || !plan.ids.every((id) => reviewed.has(id))) {
      outcome = { status: "changed", plan }
      return null
    }
    outcome = { status: "deleted", ids: plan.ids }
    return { ids: plan.ids, adopt: [] }
  })
  return outcome
}

/**
 * Remove rows a person deleted, with everything derived from them. `choose`
 * decides inside the write transaction, from the rows as they are then; `null`
 * or an empty choice writes nothing.
 */
function removeStoredRows(
  sessionId: string,
  active: DatabaseScopeSnapshot,
  choose: (db: ReturnType<typeof getDb>) => Promise<MessageRemovalPlan | null>
): Promise<MessageRemovalPlan | null> {
  return enqueueTranscriptWrite(sessionId, () =>
    withTranscriptRuntimeLock(sessionId, () => removeStoredRowsNow(sessionId, active, choose))
  )
}

async function removeStoredRowsNow(
  sessionId: string,
  active: DatabaseScopeSnapshot,
  choose: (db: ReturnType<typeof getDb>) => Promise<MessageRemovalPlan | null>
): Promise<MessageRemovalPlan | null> {
  active.assertActive()
  const db = getDb()
  const scope = { db, assertActive: active.assertActive }
  await invalidateWritableTranscript(db, sessionId, active)

  let affectedClaims: string[] = []
  const released = new Set<string>()
  let revision: number | null = null
  let turnKeys: string[] | undefined
  let removed: MessageRemovalPlan | null = null
  await db.transaction(
    "rw",
    [
      db.messages,
      db.messageMediaRefs,
      db.sessions,
      db.sharedRunJournals,
      db.syncTombstones,
      ...searchProjectionStores(db),
      ...memoryRevocationTables(db),
    ],
    async () => {
      assertSessionWritable(await db.sessions.get(sessionId), "send-message")
      const plan = await choose(db)
      if (!plan || plan.ids.length === 0) return
      const { ids, adopt } = plan
      const rows = (await db.messages.bulkGet(ids)).filter((row) => row !== undefined)
      await tombstoneAgentTurnOperations(new Set([sessionId]), db, new Set(ids))
      await recordTombstones("messages", ids, Date.now(), undefined, db)
      await db.messages.bulkDelete(ids)
      await removeMessageProjections(db, ids)
      affectedClaims = await revokeMemoryEvidenceForMessages(ids, Date.now(), scope)
      for (const { id, ownerId } of adopt) {
        const row = await db.messages.get(id)
        if (!row) continue
        const { branchOwnerId: _removed, ...metadata } = row.metadata ?? {}
        await db.messages.update(id, {
          metadata: { ...metadata, ...(ownerId !== undefined ? { branchOwnerId: ownerId } : {}) },
        })
      }
      const refs = db.messageMediaRefs.where("messageId").anyOf(ids).filter(isMessageOwnedMediaRef)
      for (const ref of await refs.toArray()) released.add(ref.hash)
      await refs.delete()
      await refreshSessionLastMessageInTransaction(db, sessionId)
      revision = await bumpTranscriptRevision(db, sessionId)
      // Losing a version can show another one, in any turn of the thread.
      turnKeys = rows.some(isBranched) ? undefined : transcriptTurnKeysOf([], rows)
      removed = plan
    }
  )
  const plan = removed as MessageRemovalPlan | null
  if (!plan || !active.isActive()) return plan
  for (const messageId of plan.ids) {
    publishChatLifecycleEvent(
      { type: "message-deleted", sessionId, messageId },
      Dexie.currentTransaction
    )
  }
  // The on-disk row set changed out-of-band from `persistMessages`; drop the
  // cache so the next persist re-derives existence/createdAt from Dexie.
  invalidatePersistSnapshot(sessionId)
  markMessagesRemovedSafe(plan.ids)
  await finishMemoryRevocation(affectedClaims, scope)
  if (!active.isActive()) return plan
  if (released.size) await collectTranscriptMedia(active, released)
  if (revision !== null && active.isActive())
    await publishTranscriptRevision(sessionId, revision, undefined, turnKeys)
  return plan
}

/**
 * Merge a metadata patch into a single message row, touching nothing else.
 *
 * Unlike `persistMessages` — which diffs the *whole* session array and deletes
 * any id not present — this updates exactly one row by id. That makes it safe to
 * call fire-and-forget from background tasks (e.g. the timeline-label model
 * call) that hold a stale message snapshot: it can never `bulkDelete` a turn
 * that landed after the snapshot was captured. The routing/derived keys
 * (`senderId`/`senderKind`/`sessionId`) are stripped so they aren't
 * double-persisted (they live in dedicated columns / are re-derived on read).
 */
export function updateMessageMetadata(
  sessionId: string,
  messageId: string,
  patch: Record<string, unknown>
): Promise<void> {
  return enqueueTranscriptWrite(sessionId, () =>
    updateMessageMetadataNow(sessionId, messageId, patch)
  )
}

async function updateMessageMetadataNow(
  sessionId: string,
  messageId: string,
  patch: Record<string, unknown>
): Promise<void> {
  const db = getDb()
  let revision: number | null = null
  let turnKeys: string[] | undefined
  await db.transaction("rw", [db.messages, db.sessions, ...messageRunStores(db)], async () => {
    assertSessionWritable(await db.sessions.get(sessionId), "metadata")
    const row = await db.messages.get(messageId)
    if (!row || row.sessionId !== sessionId) return
    const markedMetadata = personalMessageMetadata(
      messageId,
      stripHoistedMeta({ ...(row.metadata ?? {}), ...patch }),
      row.metadata,
      { rowExists: true }
    )
    const merged = isPendingPersonalMetadata(markedMetadata)
      ? await Dexie.waitFor(markedMetadata)
      : markedMetadata
    await db.messages.update(messageId, { metadata: merged })
    revision = await bumpTranscriptRevision(db, sessionId)
    turnKeys = transcriptTurnKeysOf([row])
  })
  // The row changed out-of-band from the persist snapshot; drop it so the next
  // `persistMessages` re-derives existence/createdAt from disk.
  invalidatePersistSnapshot(sessionId)
  if (revision !== null) await publishTranscriptRevision(sessionId, revision, undefined, turnKeys)
}

/**
 * Add or remove one actor's emoji on a message (ADR-0177).
 *
 * Re-reads the row inside the transaction rather than taking the caller's
 * copy of `reactions`: an inbound IM reaction and the local picker can land
 * on the same row within the same tick, and a merge from a snapshot would
 * drop one of them. Returns the reactions the row now holds, or `null` when
 * the row is not in `sessionId`. A no-op change (adding what is there,
 * removing what is not) writes nothing and publishes nothing.
 */
export function setMessageReaction(
  sessionId: string,
  messageId: string,
  change: ReactionChange
): Promise<MessageReaction[] | null> {
  return enqueueTranscriptWrite(sessionId, () =>
    setMessageReactionNow(sessionId, messageId, change)
  )
}

async function setMessageReactionNow(
  sessionId: string,
  messageId: string,
  change: ReactionChange
): Promise<MessageReaction[] | null> {
  const db = getDb()
  const session = await db.sessions.get(sessionId)
  assertSessionWritable(session, "metadata")
  let result: MessageReaction[] | null = null
  let revision: number | null = null
  let turnKeys: string[] | undefined
  let changed = false
  await db.transaction("rw", db.messages, db.sessions, async () => {
    const row = await db.messages.get(messageId)
    if (!row || row.sessionId !== sessionId) return
    const current = row.metadata?.reactions
    const next = applyReactionChange(current, change)
    result = next
    // `applyReactionChange` hands back the input array itself for a no-op,
    // and an empty list when there was nothing to start from.
    const unchanged = current !== undefined ? next === current : next.length === 0
    if (unchanged) return
    const metadata = stripHoistedMeta({ ...(row.metadata ?? {}), reactions: next })
    await db.messages.update(messageId, { metadata: metadata ?? {} })
    revision = await bumpTranscriptRevision(db, sessionId)
    turnKeys = transcriptTurnKeysOf([row])
    changed = true
  })
  if (changed) {
    invalidatePersistSnapshot(sessionId)
    if (revision !== null) await publishTranscriptRevision(sessionId, revision, undefined, turnKeys)
  }
  return result
}

function scrubSourcesPartForDeletedMemories(
  parts: unknown[] | undefined,
  deletedIds: ReadonlySet<string>
): { parts: unknown[]; changed: boolean } | null {
  if (!Array.isArray(parts) || deletedIds.size === 0) return null
  let changed = false
  const nextParts = parts.map((part) => {
    if (!part || typeof part !== "object" || (part as { type?: unknown }).type !== "sources") {
      return part
    }
    const sources = (part as { sources?: unknown }).sources
    if (!Array.isArray(sources)) return part
    let partChanged = false
    const nextSources = sources.map((entry) => {
      if (!entry || typeof entry !== "object") return entry
      const item = entry as Record<string, unknown>
      const memoryRef = typeof item.memoryRef === "string" ? item.memoryRef : undefined
      const fallbackId =
        (item.origin === "memory" || item.origin === "project-claim") && typeof item.id === "string"
          ? item.id.replace(/^(?:memory|claim)-/, "")
          : undefined
      const targetId = memoryRef ?? fallbackId
      if (!targetId || !deletedIds.has(targetId)) return entry
      if (item.title === "" && !("snippet" in item)) return entry
      partChanged = true
      const { snippet: _snippet, ...rest } = item
      return { ...rest, title: "" }
    })
    if (!partChanged) return part
    changed = true
    return { ...(part as Record<string, unknown>), sources: nextSources }
  })
  return changed ? { parts: nextParts, changed: true } : null
}

/**
 * Scrub persisted literal memory excerpts (`title` / `snippet`) from earlier
 * reply `SourcesPart` items after canonical hard deletion (`ADR-0115 §9`).
 * Keeps the content-free citation slot (`id`, `memoryRef`, `origin`, `score`)
 * so the UI can show a deleted placeholder without retaining erased text.
 */
export async function scrubDeletedMemorySourcesFromMessages(
  memoryIds: readonly string[]
): Promise<number> {
  const deletedSet = new Set(memoryIds.filter(Boolean))
  if (deletedSet.size === 0) return 0
  const db = getDb()
  const rows = await db.messages.toArray()
  const affectedBySession = new Map<string, string[]>()
  for (const row of rows) {
    if (scrubSourcesPartForDeletedMemories(row.parts, deletedSet)) {
      const list = affectedBySession.get(row.sessionId) ?? []
      list.push(row.id)
      affectedBySession.set(row.sessionId, list)
    }
  }
  let scrubbed = 0
  for (const [sessionId, messageIds] of affectedBySession) {
    await enqueueTranscriptWrite(sessionId, async () => {
      let revision: number | null = null
      let turnKeys: string[] | undefined
      let updatedIds: string[] = []
      await db.transaction("rw", db.messages, db.sessions, async () => {
        const currentRows = await db.messages.bulkGet(messageIds)
        const updatedRows: StoredMessage[] = []
        for (const current of currentRows) {
          if (!current || current.sessionId !== sessionId) continue
          const result = scrubSourcesPartForDeletedMemories(current.parts, deletedSet)
          if (!result) continue
          updatedRows.push({ ...current, parts: result.parts as StoredMessage["parts"] })
        }
        if (updatedRows.length === 0) return
        await db.messages.bulkPut(updatedRows)
        updatedIds = updatedRows.map((row) => row.id)
        scrubbed += updatedRows.length
        revision = await bumpTranscriptRevision(db, sessionId)
        turnKeys = transcriptTurnKeysOf(updatedRows)
      })
      if (updatedIds.length > 0) {
        invalidatePersistSnapshot(sessionId)
        markMessagesDirtySafe(sessionId, updatedIds)
        if (revision !== null) {
          await publishTranscriptRevision(sessionId, revision, undefined, turnKeys)
        }
      }
    })
  }
  return scrubbed
}

/**
 * Why an image edit could not be appended.
 *
 * Distinguishable because this operation is also reachable over the companion
 * RPC from a phone, and "your session moved on" has to read differently from
 * "that image is not in that message". A single opaque failure there would
 * leave a remote client retrying something that can never succeed.
 */
export type ImageEditAppendFailure =
  "message-missing" | "session-mismatch" | "lineage-missing" | "media-missing"

export class ImageEditAppendError extends Error {
  readonly code: ImageEditAppendFailure

  constructor(code: ImageEditAppendFailure, message: string) {
    super(message)
    this.name = "ImageEditAppendError"
    this.code = code
  }
}

export interface AppendImageEditVersionInput {
  sessionId: string
  messageId: string
  /** The already-ingested result. Ingestion happens before the transaction. */
  media: {
    ref: string
    mediaType: string
    width: number
    height: number
    byteSize: number
  }
  version: ImageEditVersionV1
  /** Shown in the lightbox title and used as the download name. */
  filename?: string
}

export interface AppendImageEditVersionResult {
  /** False when this exact `versionId` was already on the message. */
  appended: boolean
  /** The message's parts after the append, for an optimistic UI update. */
  parts: StoredMessage["parts"]
}

/**
 * Append an edited image to a message as a new `file` part, atomically.
 *
 * Non-destructive: nothing already on the message is rewritten. The original
 * image part is left exactly as it was, and the result is added at the end.
 *
 * The message is re-read INSIDE the transaction rather than taken from the
 * caller. An editing session is long (open the workbench, drag a crop, wait for
 * a model), and in that time the same message can be rewritten by a streaming
 * turn, a sync leg or another device. Writing a caller-held snapshot back would
 * silently undo all of it, which is the classic lost-update bug and the reason
 * this is a dedicated helper instead of a `commitMessageDelta` call.
 *
 * `versionId` is the idempotency key. A double-clicked save button, an RPC the
 * transport retried, and a companion client resending after a reconnect all
 * carry the same id, and all of them must produce one version rather than
 * three.
 *
 * On any failure the newly ingested media is reclaimed, so a rejected append
 * cannot leave an unreferenced blob behind in the content-addressed store.
 */
export function appendImageEditVersion(
  input: AppendImageEditVersionInput
): Promise<AppendImageEditVersionResult> {
  return enqueueTranscriptWrite(input.sessionId, () => appendImageEditVersionNow(input))
}

async function appendImageEditVersionNow({
  sessionId,
  messageId,
  media,
  version,
  filename,
}: AppendImageEditVersionInput): Promise<AppendImageEditVersionResult> {
  const db = getDb()
  const session = await db.sessions.get(sessionId)
  assertSessionWritable(session, "send-message")

  let appended = false
  let resultParts: StoredMessage["parts"] = []
  let publishedRevision: number | null = null
  let publishedTurnKeys: string[] | undefined

  try {
    await db.transaction("rw", db.messages, db.messageMediaRefs, db.sessions, async () => {
      const row = await db.messages.get(messageId)
      if (!row) {
        throw new ImageEditAppendError("message-missing", `No message ${messageId}`)
      }
      if (row.sessionId !== sessionId) {
        throw new ImageEditAppendError(
          "session-mismatch",
          `Message ${messageId} does not belong to session ${sessionId}`
        )
      }

      const parts = row.parts ?? []

      // Idempotent replay: the same version already landed.
      const existing = parts.find(
        (part) => readImageEditVersion(part)?.versionId === version.versionId
      )
      if (existing) {
        resultParts = parts
        return
      }

      // The lineage must actually be in this message. Without this an edit can
      // be attached to a message that never held the image, which produces a
      // version rail pointing at an origin nobody can see.
      const holdsLineage = parts.some((part) => {
        if (!isImagePart(part)) return false
        if ((part as { url?: unknown }).url === version.lineageId) return true
        return readImageEditVersion(part)?.lineageId === version.lineageId
      })
      if (!holdsLineage) {
        throw new ImageEditAppendError(
          "lineage-missing",
          `Message ${messageId} does not contain image ${version.lineageId}`
        )
      }

      const part = withImageEditVersion(
        {
          type: "file" as const,
          url: media.ref,
          mediaType: media.mediaType,
          width: media.width,
          height: media.height,
          byteSize: media.byteSize,
          ...(filename ? { filename } : {}),
        },
        version
      )

      const nextParts = [...parts, part] as StoredMessage["parts"]
      await db.messages.update(messageId, { parts: nextParts })
      // Rebuilt from the whole part list rather than added to, so the ref table
      // stays a pure projection of the row it describes.
      await db.messageMediaRefs
        .where("messageId")
        .equals(messageId)
        .filter(isMessageOwnedMediaRef)
        .delete()
      const refs = messageMediaRefRows(messageId, sessionId, nextParts)
      if (refs.length > 0) await db.messageMediaRefs.bulkPut(refs)
      publishedRevision = await bumpTranscriptRevision(db, sessionId)
      publishedTurnKeys = transcriptTurnKeysOf([row])
      resultParts = nextParts
      appended = true
    })
  } catch (error) {
    const hash = parseMediaRef(media.ref)
    if (hash) await collectUnreferencedMessageMedia([hash], { db }).catch(() => {})
    throw error
  }

  if (appended) {
    invalidatePersistSnapshot(sessionId)
    markMessagesDirtySafe(sessionId, [messageId])
    if (publishedRevision !== null) {
      await publishTranscriptRevision(sessionId, publishedRevision, undefined, publishedTurnKeys)
    }
  }
  return { appended, parts: resultParts }
}
