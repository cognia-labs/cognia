// Guarded persistence for external-agent session imports (ADR-0062).
// A naive `bulkPut` replaces the whole `ChatSession` row, which — on
// a RE-import of a session the user already continued in Cognia — would wipe
// its `engineSession` (breaking SDK resume) plus every local decoration (pin,
// folder, manual order, rename, archive). Live fs-watch re-imports make that
// re-import path routine, so the write must merge instead of clobber:
//
//   • `importFrozen` session  → SKIP the content entirely. The user continued
//     it, so Cognia owns the thread; source-side edits must never touch it.
//     They are not silently dropped either: when the source has actually MOVED
//     since the last mirrored import, the row is flagged `importDiverged` and
//     the chat header says so (`components/chat/imported-origin-chip.tsx`).
//     That badge is what this comment promised for a long time while nothing
//     in the app read `importFrozen` at all. Freeze is set in
//     `use-agent-chat-controller.ts` on the first continuation.
//   • otherwise                → refresh CONTENT (messages, auto-title, detected
//     model, workingDir, updatedAt, branchSeed) from the freshly-parsed
//     conversation, but PRESERVE the user's local decorations from the existing
//     row.
//
// The chat-export importers reach this via `applyImported` too, but they mint
// fresh random ids so `existing` is always undefined and the merge is a no-op —
// behaviour is unchanged for that path.

import { preservePersonalMarkMetadata } from "@cognia/plugin-contract/types/execution/acting-identity"
import type { ChatImportConflictStrategy, ImportedConversation } from "./importers/types"
import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import { normalizeStoredMessageMedia } from "@/lib/chat/media/normalize-message-media"
import { invalidateResidentCorpus } from "@/lib/chat/search/engine"
import {
  projectMessageToSearchRow,
  removeMessageProjections,
  searchProjectionStores,
  type ChatSearchTextRow,
} from "@/lib/db/chat-search-text"
import { recordTombstones } from "@/lib/db/tombstones"
import { collectUnreferencedMessageMedia, messageMediaRefRows } from "@/lib/db/message-media-refs"
import { getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { importedSessionId } from "@cognia/agent-runtime-kit/history"
import { collectMediaRefsFromMessages } from "./importers/cognia-import"
import { randomIdPart } from "@/lib/db/row-id"

type Db = ReturnType<typeof getDb>

export interface ApplyImportedOptions {
  db?: Db
  /** Target workspace/project id for newly imported sessions & messages. */
  projectId?: string
  /** Conflict handling when a deterministic session id already exists. */
  conflictStrategy?: ChatImportConflictStrategy
  /** Database scope captured when preview started. */
  expectedScope?: DatabaseScopeSnapshot
  /** Checked between batches so cancellation or target switching stops cleanly. */
  shouldContinue?: () => boolean
  /** Progress callback per committed batch. */
  onProgress?: (info: { processed: number; total: number }) => void
  /**
   * True when the caller parsed only a partial graph (e.g., single-file watch
   * mode): suppresses stale-child tombstoning and preserves parent graph
   * ownership on child rows.
   */
  partialGraph?: boolean
  /**
   * Timestamp (ms) captured when the source snapshot was read. Prevents a slow
   * older parse from overwriting a newer committed source mirror.
   */
  sourceSnapshotAt?: number
}

export interface ApplyImportedResult {
  sessions: number
  messages: number
  skipped?: number
}

export class ChatImportCancelledError extends Error {
  constructor() {
    super("Chat import cancelled")
    this.name = "ChatImportCancelledError"
  }
}

/** Count distinct `cognia-media:` hashes referenced by conversations that do not exist in `db`. */
export async function countMissingMediaRefs(
  conversations: readonly ImportedConversation[],
  db: Db = getDb()
): Promise<number> {
  const allHashes = new Set<string>()
  for (const conv of conversations) {
    for (const hash of collectMediaRefsFromMessages(conv.messages)) {
      allHashes.add(hash)
    }
  }
  if (allHashes.size === 0) return 0
  const hashList = [...allHashes]
  const existing = await db.messageMedia.bulkGet(hashList)
  let missing = 0
  for (const row of existing) {
    if (!row) missing += 1
  }
  return missing
}

function isDbInstance(value: unknown): value is Db {
  return Boolean(
    value &&
    typeof value === "object" &&
    "sessions" in value &&
    "messages" in value &&
    "transaction" in value
  )
}

function mintDuplicateConversation(conv: ImportedConversation): ImportedConversation {
  const suffix = `${Date.now().toString(36)}_${randomIdPart()}`
  const newSessionId = `${conv.session.id}_copy_${suffix}`
  const msgIdMap = new Map<string, string>()
  for (let i = 0; i < conv.messages.length; i++) {
    const oldId = conv.messages[i]!.id
    msgIdMap.set(oldId, `${oldId}_copy_${suffix}_${i}`)
  }

  const nextActiveBranches: Record<string, string> | undefined = conv.session.activeBranchByGroup
    ? Object.fromEntries(
        Object.entries(conv.session.activeBranchByGroup).map(([groupId, winnerId]) => [
          groupId,
          msgIdMap.get(winnerId) ?? winnerId,
        ])
      )
    : undefined

  const messages: StoredMessage[] = conv.messages.map((m) => {
    const meta = m.metadata ? { ...(m.metadata as Record<string, unknown>) } : undefined
    if (meta && typeof meta.branchOwnerId === "string" && msgIdMap.has(meta.branchOwnerId)) {
      meta.branchOwnerId = msgIdMap.get(meta.branchOwnerId)
    }
    return {
      ...m,
      id: msgIdMap.get(m.id) ?? m.id,
      sessionId: newSessionId,
      ...(meta ? { metadata: meta } : {}),
    }
  })

  const { importLocator: _locator, ...copied } = conv.session
  const session: ChatSession = {
    // The source keeps the original, not this copy.
    ...copied,
    id: newSessionId,
    ...(nextActiveBranches ? { activeBranchByGroup: nextActiveBranches } : {}),
    ...(conv.session.branchedFromMessageId && msgIdMap.has(conv.session.branchedFromMessageId)
      ? { branchedFromMessageId: msgIdMap.get(conv.session.branchedFromMessageId) }
      : {}),
  }

  return { ...conv, session, messages }
}

/**
 * Fields owned by the user (or by SDK continuity), preserved verbatim from the
 * existing row on re-import when present. Everything else is refreshed from the
 * re-parsed source so the mirror stays current.
 *
 * `branchSeed` is intentionally NOT here: a non-frozen session hasn't been
 * continued, so refreshing its seed keeps a future first-continuation grounded
 * in the latest source context. (A continued session is frozen → skipped, so
 * its already-cleared seed is never revisited.)
 */
const PRESERVED_DECORATIONS = [
  // A source re-parse cannot turn a programmatic root into a local UI entry.
  "programmaticCreator",
  "engineSession",
  "pinned",
  "folderId",
  "manualOrder",
  "manualOrderSection",
  "archivedAt",
  "branchedFromMessageId",
  "branchKind",
  "projectId",
  // Divergence bookkeeping is Cognia's, not the source's: a re-parse must not
  // clear a flag the user has not acknowledged yet.
  "importDiverged",
  "importDivergedAt",
  "importOwnership",
  // User-chosen Cognia routing/model overrides made before the first continued turn.
  "providerOverride",
  "externalAgentModels",
  "runtimeRef",
] as const

/** Overlay the existing row's user-owned decorations onto a re-parsed session. */
export function mergeImportedSession(
  incoming: ChatSession,
  existing: ChatSession | undefined
): ChatSession {
  if (!existing) return incoming
  const merged: ChatSession = { ...incoming }
  const source = existing as unknown as Record<string, unknown>
  const target = merged as unknown as Record<string, unknown>
  for (const key of PRESERVED_DECORATIONS) {
    if (source[key] !== undefined) target[key] = source[key]
  }
  // If the user explicitly pinned a providerOverride in Cognia before continuing,
  // keep the paired `model` they chose rather than letting a re-import overwrite it.
  if (existing.providerOverride !== undefined && existing.model !== undefined) {
    merged.model = existing.model
  }
  // A manual rename (`titleAuto === false`) permanently opts out of auto-title,
  // so it must win over the re-derived title.
  if (existing.titleAuto === false) {
    merged.title = existing.title
    merged.titleAuto = false
  }
  // A session read as part of another one's graph says nothing about where its
  // own file is. One that comes back after a deletion is not where it was.
  if (existing.importTombstonedAt === undefined) {
    merged.importLocator ??= existing.importLocator
  }
  // A source graph child that reappears is live again. Its archive marker was
  // importer-owned, not a user decoration, so do not preserve it.
  if (existing.importTombstonedAt !== undefined) {
    delete merged.archivedAt
    delete merged.importTombstonedAt
  }
  return merged
}

/**
 * Cheap identity of a source transcript: how many messages it has plus the
 * identity of its last one.
 *
 * Deliberately not a content hash — the point is only to answer "has the source
 * moved since we last mirrored it?", and an agent that is still running appends
 * turns rather than rewriting them. Hashing every message body on every watch
 * event would cost far more than the question is worth.
 */
export function importSourceDigest(
  messages: readonly StoredMessage[],
  session?: Pick<
    ChatSession,
    "importRelation" | "importLifecycle" | "importSourceRevision" | "importCanonicalState"
  >
): string {
  let hash = 0x811c9dc5
  const feed = (value: string): void => {
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index)
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
  }
  const seen = new WeakSet<object>()
  const normalize = (value: unknown): unknown => {
    if (!value || typeof value !== "object") return value
    if (seen.has(value)) return "[Circular]"
    seen.add(value)
    if (Array.isArray(value)) return value.map(normalize)
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, normalize(item)])
    )
  }
  for (const message of messages) {
    feed(message.id)
    feed("\u001f")
    feed(message.role)
    feed("\u001f")
    feed(String(message.createdAt))
    feed("\u001f")
    feed(JSON.stringify(normalize(message.parts)))
    feed("\u001f")
    feed(JSON.stringify(normalize(message.metadata ?? null)))
    feed("\u001e")
  }
  feed(
    JSON.stringify(
      normalize(
        session
          ? {
              importRelation: session.importRelation ?? null,
              importLifecycle: session.importLifecycle ?? null,
              importSourceRevision: session.importSourceRevision ?? null,
              importCanonicalState: session.importCanonicalState
                ? {
                    goals: session.importCanonicalState.goals ?? null,
                    plans: session.importCanonicalState.plans ?? null,
                    tasks: session.importCanonicalState.tasks ?? null,
                    checkpoints: session.importCanonicalState.checkpoints ?? null,
                    history: session.importCanonicalState.history ?? null,
                    interAgentMessages: session.importCanonicalState.interAgentMessages ?? null,
                  }
                : null,
            }
          : null
      )
    )
  )
  return `src2-${hash.toString(16).padStart(8, "0")}`
}

function isFrozenImport(session: ChatSession): boolean {
  if (session.importOwnership === "cognia-owned") return true
  if (session.importOwnership === "native-bound") return true
  return session.importFrozen === true && session.importOwnership === undefined
}

/**
 * Deterministic `(sessionId prefix, messageId prefix)` pairs emitted by the
 * built-in chat-export importers before `metadata.importSourceOwned` was added.
 * Keeps legacy already-imported rows cleanable on `"overwrite"` re-import
 * without ever deleting locally authored messages (which use random ids).
 */
const LEGACY_SOURCE_ID_PREFIXES: ReadonlyArray<
  readonly [sessionPrefix: string, msgPrefix: string]
> = [
  ["s_cgpt_", "m_cgpt_"],
  ["s_clde_", "m_clde_"],
  ["s_gem_", "m_gem_"],
  ["s_cog_", "m_cog_"],
  ["s_jsonl_", "m_jsonl_"],
  ["s_cjsonl_", "m_cjsonl_"],
]

function isSourceOwnedMessage(message: StoredMessage, sessionId: string): boolean {
  if (message.metadata?.importSourceOwned === true) return true
  // Backwards compatibility for rows imported before the explicit marker.
  if (message.id.startsWith(`${sessionId}:m`)) return true
  return LEGACY_SOURCE_ID_PREFIXES.some(
    ([sessionPrefix, msgPrefix]) =>
      sessionId.startsWith(sessionPrefix) && message.id.startsWith(msgPrefix)
  )
}

/**
 * Persist parsed conversations to Dexie with the clobber-guard applied. One
 * `rw` transaction over `sessions` + `messages`; reads the existing row per
 * conversation to decide skip-vs-merge. Returns counts actually written
 * (frozen sessions are excluded — but a frozen row whose source has moved is
 * flagged `importDiverged`, which is a metadata-only write).
 */
const IMPORT_BATCH_SIZE = 25

/**
 * Latest committed snapshot timestamp per `(dbName, sessionId)` so a slow
 * concurrent manual import cannot overwrite a fresher watch commit.
 * Keyed WeakMap-by-db instance so DB resets/tests never leak stale timestamps.
 */
const committedSnapshotAt = new WeakMap<Db, Map<string, number>>()

function getCommittedSnapshotMap(db: Db): Map<string, number> {
  let map = committedSnapshotAt.get(db)
  if (!map) {
    map = new Map()
    committedSnapshotAt.set(db, map)
  }
  return map
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

function isUnchangedMirrorSession(
  existing: ChatSession,
  merged: ChatSession,
  incomingDigest: string,
  existingMessageCount: number,
  incomingMessageCount: number
): boolean {
  return (
    existing.importTombstonedAt === undefined &&
    existing.importSourceDigest === incomingDigest &&
    existingMessageCount === incomingMessageCount &&
    existing.title === merged.title &&
    existing.workingDir === merged.workingDir &&
    existing.model === merged.model &&
    existing.updatedAt === merged.updatedAt &&
    existing.projectId === merged.projectId &&
    existing.parentSessionId === merged.parentSessionId &&
    existing.importGraphRootId === merged.importGraphRootId &&
    existing.importSourceRevision === merged.importSourceRevision &&
    sameJsonValue(existing.branchSeed, merged.branchSeed) &&
    sameJsonValue(existing.importRuntimeBinding, merged.importRuntimeBinding)
  )
}

/**
 * Walk descendants of `rootIds` via the indexed `parentSessionId` field rather
 * than scanning the full `sessions` table.
 */
async function collectIndexedGraphDescendants(
  db: Db,
  rootIds: readonly string[]
): Promise<ChatSession[]> {
  if (rootIds.length === 0) return []
  const seen = new Set<string>(rootIds)
  const descendants: ChatSession[] = []
  let frontier = [...rootIds]
  while (frontier.length > 0) {
    const children = await db.sessions.where("parentSessionId").anyOf(frontier).toArray()
    const next: string[] = []
    for (const child of children) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      descendants.push(child)
      next.push(child.id)
    }
    frontier = next
  }
  return descendants
}

/**
 * Ids of the root sessions imported from one source.
 *
 * Reads index keys only: this runs on every change of a multi-session store,
 * and the rows it would otherwise load are every chat on the device.
 */
export async function importedRootSessionIds(
  sourceId: string,
  db: Db = getDb()
): Promise<string[]> {
  const prefix = importedSessionId(sourceId, "")
  const [ids, nested] = await Promise.all([
    db.sessions.where("id").startsWith(prefix).primaryKeys(),
    db.sessions.where("parentSessionId").startsWith(prefix).primaryKeys(),
  ])
  const children = new Set(nested)
  return ids.filter((id) => !children.has(id))
}

export interface MarkMissingImportRootsOptions {
  db?: Db
  expectedScope?: DatabaseScopeSnapshot
  /** Source adapter id (e.g. "codex", "claude-code"). */
  sourceId: string
  /** Sessions the source deleted, with the {@link ChatSession.importLocator} that proved it. */
  missing: ReadonlyArray<{ id: string; locator: string }>
}

/**
 * Mark `source-mirror` root sessions whose source deleted them, without
 * touching `cognia-owned` or `native-bound` conversations. Each row is checked
 * again as it is written: one that was continued, or read again from another
 * place, since the caller looked keeps its state.
 */
export async function markMissingImportRoots(opts: MarkMissingImportRootsOptions): Promise<number> {
  if (opts.missing.length === 0) return 0
  const db = opts.db ?? getDb()
  opts.expectedScope?.assertActive()
  let marked = 0
  await db.transaction("rw", [db.sessions], async () => {
    const now = Date.now()
    const updatedAt = new Date(now).toISOString()
    for (const { id, locator } of opts.missing) {
      const current = await db.sessions.get(id)
      if (!current || current.importSource !== opts.sourceId) continue
      if (current.importLocator !== locator || current.importTombstonedAt !== undefined) continue
      if (current.parentSessionId || isFrozenImport(current)) continue
      await db.sessions.update(id, {
        importTombstonedAt: now,
        importLifecycle: {
          ...(current.importLifecycle ?? {}),
          status: "interrupted",
          updatedAt,
          error: "source-deleted",
        },
      })
      marked += 1
    }
  })
  return marked
}

export async function applyImportedMerged(
  conversations: ImportedConversation[],
  dbOrOptions?: Db | ApplyImportedOptions
): Promise<ApplyImportedResult> {
  const opts: ApplyImportedOptions = isDbInstance(dbOrOptions)
    ? { db: dbOrOptions }
    : (dbOrOptions ?? {})
  const db = opts.db ?? getDb()
  const conflictStrategy: ChatImportConflictStrategy = opts.conflictStrategy ?? "overwrite"
  const partialGraph = opts.partialGraph === true
  const sourceSnapshotAt = opts.sourceSnapshotAt
  const snapshotMap = getCommittedSnapshotMap(db)
  if (conversations.length === 0) return { sessions: 0, messages: 0 }

  let sessionsWritten = 0
  let messagesWritten = 0
  let sessionsSkipped = 0
  const orphanCandidates = new Set<string>()
  const frozenSourceUpdates: Array<{ id: string; digest: string; diverged: boolean }> = []
  const total = conversations.length
  let processed = 0

  const assertCanContinue = () => {
    opts.expectedScope?.assertActive()
    if (opts.shouldContinue?.() === false) throw new ChatImportCancelledError()
  }

  // Track stale graph children across the full incoming set ONLY when the
  // caller observed an authoritative full graph — never for partial/single-file
  // watch updates.
  const incomingByGraphRoot = new Map<string, Set<string>>()
  if (!partialGraph) {
    for (const conv of conversations) {
      const rootId = conv.session.importGraphRootId
      if (!rootId) continue
      const ids = incomingByGraphRoot.get(rootId) ?? new Set<string>()
      ids.add(conv.session.id)
      incomingByGraphRoot.set(rootId, ids)
    }
  }

  for (let start = 0; start < conversations.length; start += IMPORT_BATCH_SIZE) {
    assertCanContinue()
    const batch = conversations.slice(start, start + IMPORT_BATCH_SIZE)

    const prepared = await Promise.all(
      batch.map(async (rawConv) => {
        const existing = await db.sessions.get(rawConv.session.id)
        if (existing) {
          if (conflictStrategy === "skip") {
            sessionsSkipped += 1
            return null
          }
          if (conflictStrategy === "duplicate") {
            const duplicated = mintDuplicateConversation(rawConv)
            const scopedSession: ChatSession = opts.projectId
              ? { ...duplicated.session, projectId: opts.projectId }
              : duplicated.session
            const scopedMessages = opts.projectId
              ? duplicated.messages.map((m) => ({ ...m, projectId: opts.projectId }))
              : duplicated.messages
            return {
              conversation: { ...duplicated, session: scopedSession },
              messages: await Promise.all(scopedMessages.map(normalizeStoredMessageMedia)),
            }
          }
          if (isFrozenImport(existing)) {
            if (existing.importOwnership === "native-bound") return null
            const digest = importSourceDigest(rawConv.messages, rawConv.session)
            if (!existing.importSourceDigest) {
              frozenSourceUpdates.push({ id: rawConv.session.id, digest, diverged: false })
            } else if (!existing.importSourceDigest.startsWith("src2-")) {
              frozenSourceUpdates.push({ id: rawConv.session.id, digest, diverged: false })
            } else if (existing.importSourceDigest !== digest) {
              frozenSourceUpdates.push({ id: rawConv.session.id, digest, diverged: true })
            }
            return null
          }
        }
        const scopedSession: ChatSession =
          opts.projectId && !existing
            ? { ...rawConv.session, projectId: opts.projectId }
            : rawConv.session
        const scopedMessages =
          opts.projectId && !existing
            ? rawConv.messages.map((m) => ({ ...m, projectId: opts.projectId }))
            : rawConv.messages
        return {
          conversation: { ...rawConv, session: scopedSession },
          messages: await Promise.all(scopedMessages.map(normalizeStoredMessageMedia)),
        }
      })
    )

    assertCanContinue()

    await db.transaction(
      "rw",
      [
        db.sessions,
        db.messages,
        db.messageMediaRefs,
        db.syncTombstones,
        ...searchProjectionStores(db),
      ],
      async () => {
        const sessionRows: ChatSession[] = []
        const messageRows: StoredMessage[] = []
        for (const entry of prepared) {
          if (!entry) continue
          const { conversation: conv } = entry
          const existing = await db.sessions.get(conv.session.id)
          if (existing && conflictStrategy === "skip") {
            sessionsSkipped += 1
            continue
          }
          if (existing && isFrozenImport(existing)) continue

          // Guard against a stale concurrent snapshot overwriting a fresher commit.
          if (existing && sourceSnapshotAt !== undefined) {
            const lastCommitted = snapshotMap.get(conv.session.id)
            if (lastCommitted !== undefined && sourceSnapshotAt < lastCommitted) {
              sessionsSkipped += 1
              continue
            }
          }

          const merged = mergeImportedSession(conv.session, existing)
          // Single-file watch on a child rollout must not detach it from its
          // existing parent graph root.
          if (
            partialGraph &&
            existing?.importGraphRootId &&
            existing.importGraphRootId !== existing.id &&
            merged.parentSessionId &&
            merged.importGraphRootId === merged.id
          ) {
            merged.importGraphRootId = existing.importGraphRootId
          }

          // Reconcile every incoming message's `projectId` to the merged session's
          // owning workspace so cross-project re-imports never split session vs
          // message/search ownership.
          const reconciledMessages = entry.messages.map((message) => {
            if (merged.projectId !== undefined) {
              return message.projectId === merged.projectId
                ? message
                : { ...message, projectId: merged.projectId }
            }
            if (message.projectId === undefined) return message
            const next = { ...message }
            delete next.projectId
            return next
          })

          const incomingDigest = importSourceDigest(reconciledMessages, merged)
          const existingMessages = existing
            ? await db.messages.where("sessionId").equals(conv.session.id).toArray()
            : []

          // Skip write amplification (revision bump, message/media/search rewrites)
          // when an existing non-frozen mirror is already identical.
          if (
            existing &&
            conflictStrategy === "overwrite" &&
            isUnchangedMirrorSession(
              existing,
              merged,
              incomingDigest,
              existingMessages.length,
              reconciledMessages.length
            )
          ) {
            if (existing.importLocator !== merged.importLocator) {
              await db.sessions.update(existing.id, { importLocator: merged.importLocator })
            }
            if (sourceSnapshotAt !== undefined) {
              const prev = snapshotMap.get(conv.session.id) ?? 0
              if (sourceSnapshotAt > prev) snapshotMap.set(conv.session.id, sourceSnapshotAt)
            }
            sessionsSkipped += 1
            continue
          }

          const incomingMessageIds = new Set(reconciledMessages.map((message) => message.id))
          const staleSourceMessages = existingMessages.filter(
            (message) =>
              isSourceOwnedMessage(message, conv.session.id) && !incomingMessageIds.has(message.id)
          )
          if (staleSourceMessages.length > 0) {
            const staleIds = staleSourceMessages.map((message) => message.id)
            const staleRefs = await db.messageMediaRefs.where("messageId").anyOf(staleIds).toArray()
            for (const ref of staleRefs) orphanCandidates.add(ref.hash)
            await db.messageMediaRefs.where("messageId").anyOf(staleIds).delete()
            await recordTombstones("messages", staleIds, Date.now(), undefined, db)
            await db.messages.bulkDelete(staleIds)
            await removeMessageProjections(db, staleIds)
          }
          sessionRows.push({
            ...merged,
            importSourceDigest: incomingDigest,
            transcriptRevision:
              (existing?.transcriptRevision ?? merged.transcriptRevision ?? 0) + 1,
          })
          for (const message of reconciledMessages) messageRows.push(message)
          if (sourceSnapshotAt !== undefined) {
            const prev = snapshotMap.get(conv.session.id) ?? 0
            if (sourceSnapshotAt > prev) snapshotMap.set(conv.session.id, sourceSnapshotAt)
          }
        }
        if (sessionRows.length > 0) await db.sessions.bulkPut(sessionRows)
        if (messageRows.length > 0) {
          const messageIds = messageRows.map((message) => message.id)
          const oldRefs = await db.messageMediaRefs.where("messageId").anyOf(messageIds).toArray()
          for (const ref of oldRefs) orphanCandidates.add(ref.hash)
          const previousRows = await db.messages.bulkGet(messageIds)
          messageRows.forEach((message, index) => {
            message.metadata = preservePersonalMarkMetadata(
              message.metadata,
              previousRows[index]?.metadata,
              { rowExists: !!previousRows[index] }
            )
          })
          await db.messages.bulkPut(messageRows)
          await db.messageMediaRefs.where("messageId").anyOf(messageIds).delete()
          const replacementRefs = messageRows.flatMap((message) =>
            messageMediaRefRows(message.id, message.sessionId, message.parts)
          )
          if (replacementRefs.length > 0) await db.messageMediaRefs.bulkPut(replacementRefs)
          const searchRows: ChatSearchTextRow[] = []
          for (const message of messageRows) {
            const projected = projectMessageToSearchRow(message)
            if (projected) searchRows.push(projected)
          }
          if (searchRows.length > 0) await db.chatSearchText.bulkPut(searchRows)
        }
        sessionsWritten += sessionRows.length
        messagesWritten += messageRows.length
      }
    )

    processed = Math.min(total, start + batch.length)
    opts.onProgress?.({ processed, total })
  }

  if (incomingByGraphRoot.size > 0) {
    assertCanContinue()
    const descendants = await collectIndexedGraphDescendants(db, [...incomingByGraphRoot.keys()])
    const candidateIds = descendants
      .filter((row) => {
        if (!row.importGraphRootId || !incomingByGraphRoot.has(row.importGraphRootId)) return false
        if (incomingByGraphRoot.get(row.importGraphRootId)!.has(row.id)) return false
        if (row.importOwnership === "cognia-owned" || isFrozenImport(row)) return false
        return true
      })
      .map((row) => row.id)

    if (candidateIds.length > 0) {
      assertCanContinue()
      // Re-read and re-check ownership INSIDE the rw transaction to eliminate
      // TOCTOU races with concurrent continuations or native binds.
      await db.transaction("rw", [db.sessions], async () => {
        const tombstonedAt = Date.now()
        for (const id of candidateIds) {
          const current = await db.sessions.get(id)
          if (!current) continue
          if (
            !current.importGraphRootId ||
            !incomingByGraphRoot.has(current.importGraphRootId) ||
            incomingByGraphRoot.get(current.importGraphRootId)!.has(current.id)
          ) {
            continue
          }
          if (current.importOwnership === "cognia-owned" || isFrozenImport(current)) continue
          if (sourceSnapshotAt !== undefined) {
            const lastCommitted = snapshotMap.get(current.id)
            if (lastCommitted !== undefined && sourceSnapshotAt < lastCommitted) continue
          }
          await db.sessions.update(current.id, {
            importTombstonedAt: tombstonedAt,
            archivedAt: tombstonedAt,
            ...(current.attachedChild
              ? {
                  attachedChild: {
                    ...current.attachedChild,
                    status: "closed" as const,
                    updatedAt: tombstonedAt,
                  },
                }
              : {}),
            importLifecycle: {
              ...(current.importLifecycle ?? {}),
              status: "cancelled",
              endedAt: new Date(tombstonedAt).toISOString(),
            },
          })
        }
      })
    }
  }

  if (messagesWritten > 0) invalidateResidentCorpus()

  if (orphanCandidates.size > 0) {
    assertCanContinue()
    await collectUnreferencedMessageMedia(orphanCandidates, { db })
  }

  if (frozenSourceUpdates.length > 0) {
    assertCanContinue()
    for (const { id, digest, diverged } of frozenSourceUpdates) {
      await db.sessions
        .where("id")
        .equals(id)
        .modify((row) => {
          if (row.importOwnership === "native-bound") return
          if (diverged && row.importSourceDigest !== digest) {
            row.importDiverged = true
            row.importDivergedAt = Date.now()
          }
          row.importSourceDigest = digest
        })
    }
  }

  return {
    sessions: sessionsWritten,
    messages: messagesWritten,
    ...(sessionsSkipped > 0 ? { skipped: sessionsSkipped } : {}),
  }
}
