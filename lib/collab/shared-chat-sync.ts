/**
 * Pull synchronization and realtime streaming for collaborative shared chats.
 *
 * Mirrors shared session metadata, membership, and event logs into local Dexie
 * storage, projects remote messages and attachments, and handles revocation cleanup.
 */

import type {
  AuthorRef,
  ChatSession,
  SessionEvent,
  SessionMembership,
  SharedSession,
  StoredMessage,
} from "@cognia/agent-config-types"
import { getDb } from "@/lib/db/schema"
import {
  appendCollabChatEvents,
  listCollabChatSessionsAwaitingAttachments,
  purgeCollabChatSession,
  putCollabChatSession,
  putCollabChatSyncState,
  replaceCollabChatAttachments,
  replaceCollabChatMembers,
  replaceCollabChatSessions,
  scrubCollabChatEvents,
  sharedChatCacheKey,
} from "@/lib/db/collab-chat-mirror"
import type { PlatformWebSocket } from "@/lib/network/platform-websocket"
import { listCollabWorkspaces } from "@/lib/db/collab-workspace-mirror"
import {
  CollabError,
  readSharedSessionStreamMessage,
  type CollabClient,
  type ListedSharedSession,
} from "./client"
import { isAccessRefusal } from "./sync"
import { assertSharedChatClientEnabled } from "./shared-chat-feature"
import { isSharedAttachmentPendingPart, pendingUntilFetched } from "./shared-attachment-part"
import { fetchSharedAttachments, type SharedAttachmentReader } from "./shared-attachment-downloads"
import { relocateSharedProjection } from "./shared-chat-relocation"
import { listUnfinishedSharedRooms } from "./shared-sharing-attempt"
import { messageMediaRefRows } from "@/lib/db/message-media-refs"
import { removeSessionProjections, searchProjectionStores } from "@/lib/db/chat-search-text"
import { recordTombstones } from "@/lib/db/tombstones"
import { markSessionDirty } from "@/lib/chat/search/indexer"
import { pickReferenceMetadata } from "@/lib/chat/mentions/read"
import { readReplyTo } from "@/lib/chat/reply-to"
import {
  endSharedLive,
  noteSharedLiveEvent,
  noteSharedLivePull,
  publishSharedLiveFrame,
} from "./shared-live-frames"
import { mergeChatTurnMetadata, pickChatContinuationMetadata } from "@/lib/chat/continuation"
import { initialRoomMemoryFields } from "@/lib/chat/room/settings"
import { sharedRoomSettingsFromRemote } from "./shared-room-settings"

type SharedChatReader = Pick<
  CollabClient,
  "getSharedSession" | "listSessionMembers" | "listSessionEvents"
> & { readonly baseUrl?: string } & Partial<
    Pick<CollabClient, "createSessionAttachmentDownloadTicket" | "downloadSessionAttachment">
  >

type SharedChatRealtimeClient = SharedChatReader & Pick<CollabClient, "openSessionStream">

export interface SharedChatSyncResult {
  session: SharedSession
  members: SessionMembership[]
  events: SessionEvent[]
  localSessionId: string
  cursor: number
}

export interface SharedChatSyncOptions {
  signal?: AbortSignal
}

export { sharedChatCacheKey } from "@/lib/db/collab-chat-mirror"

/**
 * The local id a shared message projects to on a device that did not write
 * it. The device that did keeps its own id, which is also the remote one
 * (`sendSharedSessionMessage` and the executor publish under their local ids).
 * One formula for the projection and the live overlay (ADR-0241 R5).
 */
export function sharedMessageLocalId(localSessionId: string, remoteMessageId: string): string {
  return `${localSessionId}:message:${JSON.stringify(remoteMessageId)}`
}

function assertCurrent(db: ReturnType<typeof getDb>, signal?: AbortSignal): void {
  if (signal?.aborted || getDb() !== db)
    throw new DOMException("Shared sync cancelled", "AbortError")
}

const BATCH_SAFE_DEXIE_HOOK = Symbol.for("cognia.dexie.batchSafeHook")

function isBatchSensitiveHookSubscriber(subscriber: unknown): boolean {
  return !(
    typeof subscriber === "function" &&
    (subscriber as unknown as Record<symbol, unknown>)[BATCH_SAFE_DEXIE_HOOK] === true
  )
}

function matchesCollaborationBinding(
  row: ChatSession | undefined,
  sharedSessionId: string,
  orgId?: string,
  endpoint?: string
): row is ChatSession {
  const binding = row?.collaboration
  return (
    binding?.sessionId === sharedSessionId &&
    (!orgId || binding.orgId === orgId) &&
    (binding.endpoint ?? "") === (endpoint ?? "")
  )
}

async function findLocalProjection(
  sharedSessionId: string,
  orgId?: string,
  endpoint?: string
): Promise<ChatSession | undefined> {
  const db = getDb()
  if (orgId) {
    // Fast O(1) lookup by the canonical deterministic projection id before
    // falling back to a full encrypted scan for legacy projection rows.
    const directId = `shared:${sharedChatCacheKey(orgId, sharedSessionId, endpoint)}`
    const direct = await db.sessions.get(directId)
    if (matchesCollaborationBinding(direct, sharedSessionId, orgId, endpoint)) return direct
  }
  return db.sessions
    .filter((row) => matchesCollaborationBinding(row, sharedSessionId, orgId, endpoint))
    .first()
}

function eventPayload(event: SessionEvent): Record<string, unknown> {
  return event.payload && typeof event.payload === "object" ? event.payload : {}
}

function payloadString(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function payloadParts(payload: Record<string, unknown>): StoredMessage["parts"] | undefined {
  if (!Array.isArray(payload.parts)) return undefined
  return payload.parts.map(pendingUntilFetched) as StoredMessage["parts"]
}

function pendingAttachmentIds(message: StoredMessage): string[] {
  const ids = new Set<string>()
  for (const part of message.parts as unknown[])
    if (isSharedAttachmentPendingPart(part)) ids.add(part.data.attachmentId)
  return [...ids]
}

function payloadRole(payload: Record<string, unknown>): StoredMessage["role"] | undefined {
  const role = payload.role
  return role === "user" || role === "assistant" || role === "system" ? role : undefined
}

function payloadCreatedAt(payload: Record<string, unknown>, fallback: number): number {
  const value = payload.createdAt
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

/**
 * The message metadata a `message.created`/`message.corrected` payload is
 * allowed to project: the reference subset (`mentions`, `promptPreamble`),
 * the message it replies to (`replyTo`) and its continuation. Each is
 * re-validated — the payload is remote input any member could shape, so a
 * malformed value must read as "absent", never as a broken row.
 */
function payloadMessageMetadata(
  payload: Record<string, unknown>
): StoredMessage["metadata"] | undefined {
  const references = pickReferenceMetadata(payload.metadata)
  const replyTo = readReplyTo({ metadata: payload.metadata })
  const continuation = pickChatContinuationMetadata(payload.metadata)
  return references || replyTo || continuation
    ? { ...references, ...(replyTo ? { replyTo } : {}), ...continuation }
    : undefined
}

/** Author kinds that name a PERSON, and can therefore be impersonated. */
const HUMAN_AUTHOR_KINDS: AuthorRef["kind"][] = ["human", "guest"]
const AUTHOR_KINDS: AuthorRef["kind"][] = [
  ...HUMAN_AUTHOR_KINDS,
  "agent",
  "app",
  "connector",
  "system",
]

/**
 * Resolve a projected message's author, with `event.actor` — the only value the
 * server authenticated — as the authority.
 *
 * The payload carries an author at all so an IMPORTED transcript keeps its
 * shape: an assistant turn must project as `kind: "agent"`, not as the human
 * who ran the import. Those kinds name no person, so honouring them cannot
 * impersonate anyone, and `event.actor` still records who submitted the event.
 *
 * A payload that claims a HUMAN identity is only honoured when it names the
 * authenticated actor. Without that check any member could append an event
 * whose payload said `{kind: "human", id: "<another member's userId>"}` and
 * have every other member's mirror render the message as authored by them.
 */
function payloadAuthor(payload: Record<string, unknown>, actor: AuthorRef): AuthorRef {
  const value = payload.author
  if (!value || typeof value !== "object") return actor
  const candidate = value as Partial<AuthorRef>
  if (typeof candidate.id !== "string" || !AUTHOR_KINDS.includes(candidate.kind as never)) {
    return actor
  }
  const claimed = candidate as AuthorRef
  if (HUMAN_AUTHOR_KINDS.includes(claimed.kind) && claimed.id !== actor.id) return actor
  return claimed
}

/**
 * The local row of a room. Its workspace is not written here for a row that
 * exists: `relocateSharedProjection` moves it together with what it owns.
 */
async function ensureLocalProjection(
  remote: SharedSession,
  endpoint?: string
): Promise<ChatSession> {
  const existing = await findLocalProjection(remote.id, remote.orgId, endpoint)
  if (existing) {
    await getDb().sessions.update(existing.id, {
      title: remote.title,
      // The server's reply mode and instructions over this machine's own
      // memory switch (ADR-0177).
      roomSettings: sharedRoomSettingsFromRemote(remote, existing.roomSettings),
      collaboration: {
        ...existing.collaboration!,
        policyRevision: remote.policyRevision,
      },
      // Paired devices pull rows past their `updatedAt` watermark.
      updatedAt: Math.max(existing.updatedAt, remote.updatedAt),
    })
    return (await getDb().sessions.get(existing.id))!
  }

  const row: ChatSession = {
    id: `shared:${sharedChatCacheKey(remote.orgId, remote.id, endpoint)}`,
    programmaticCreator: "shared-chat",
    projectId: remote.workspaceId,
    title: remote.title,
    kind: "direct",
    // Several people share this room: it starts with memory off (ADR-0177).
    ...initialRoomMemoryFields("shared"),
    roomSettings: sharedRoomSettingsFromRemote(remote, undefined),
    createdAt: remote.createdAt,
    updatedAt: remote.updatedAt,
    collaboration: {
      ...(endpoint ? { endpoint } : {}),
      orgId: remote.orgId,
      workspaceId: remote.workspaceId,
      sessionId: remote.id,
      policyRevision: remote.policyRevision,
      syncCursor: 0,
    },
  }
  await getDb().sessions.put(row)
  return row
}

async function projectEvents(
  localSession: ChatSession,
  remote: SharedSession,
  events: readonly SessionEvent[],
  cacheKey: string
): Promise<number> {
  const db = getDb()
  const projectId = localSession.projectId ?? remote.workspaceId
  let cursor = localSession.collaboration?.syncCursor ?? 0

  const tables = [db.sessions, db.messages, db.messageMediaRefs, db.collabChatAttachments]
  await db.transaction("rw", tables, async () => {
    const orderedEvents = [...events].sort((a, b) => a.sequence - b.sequence)
    const pendingRemoteIds = new Set<string>()
    let hasMutationTarget = false
    for (const event of orderedEvents) {
      if (event.sequence <= cursor) continue
      const payload = eventPayload(event)
      if (event.kind === "message.created") {
        pendingRemoteIds.add(payloadString(payload, "messageId") ?? event.id)
      } else if (event.kind === "message.corrected" || event.kind === "message.redacted") {
        const targetId = payloadString(payload, "targetMessageId")
        if (targetId) {
          pendingRemoteIds.add(targetId)
          hasMutationTarget = true
        }
      } else if (event.kind === "run.completed" || event.kind === "run.failed") {
        const targetId = payloadString(payload, "messageId")
        if (targetId) {
          pendingRemoteIds.add(targetId)
          hasMutationTarget = true
        }
      }
    }

    // Fetch only candidate existing messages referenced by incoming events
    // (both the local-author id and the projected remote id) instead of
    // decrypting the entire session transcript on every incremental pull.
    const messages = new Map<string, StoredMessage>()
    if (pendingRemoteIds.size > 0) {
      const candidateKeys = new Set<string>()
      for (const remoteId of pendingRemoteIds) {
        candidateKeys.add(remoteId)
        candidateKeys.add(sharedMessageLocalId(localSession.id, remoteId))
      }
      const existingRows = await db.messages.bulkGet([...candidateKeys])
      for (const message of existingRows) {
        if (!message || message.sessionId !== localSession.id) continue
        messages.set(message.collaboration?.remoteMessageId ?? message.id, message)
      }
      // Fallback for rare legacy rows whose local primary key matches neither
      // `remoteMessageId` nor `sharedMessageLocalId`.
      if (hasMutationTarget) {
        let missingTarget = false
        for (const remoteId of pendingRemoteIds) {
          if (!messages.has(remoteId)) {
            missingTarget = true
            break
          }
        }
        if (missingTarget) {
          const allSessionMessages = await db.messages
            .where("sessionId")
            .equals(localSession.id)
            .toArray()
          for (const message of allSessionMessages) {
            messages.set(message.collaboration?.remoteMessageId ?? message.id, message)
          }
        }
      }
    }
    const changedMessages = new Map<string, StoredMessage>()
    const staleReferenceIds = new Set<string>()
    const pendingMessages = new Map<string, StoredMessage>()
    const hasMessageWriteHooks = () =>
      db.messages.hook.creating.subscribers.some(isBatchSensitiveHookSubscriber) ||
      db.messages.hook.updating.subscribers.some(isBatchSensitiveHookSubscriber)
    const flushMessages = async () => {
      if (!pendingMessages.size) return
      if (hasMessageWriteHooks()) {
        // Plugins can query or modify rows inside a hook. Preserve their
        // per-write view of the transaction instead of batching callbacks.
        for (const message of pendingMessages.values()) await db.messages.put(message)
      } else {
        await db.messages.bulkPut([...pendingMessages.values()])
      }
      pendingMessages.clear()
    }
    // Buffer synchronously: yielding for each no-op enqueue can exhaust
    // Dexie's transaction scope before the next IndexedDB request.
    const writeMessage = (message: StoredMessage): Promise<void> | undefined => {
      // Never coalesce repeated IDs: account capture needs intermediate
      // fields (e.g. metadata subsequently removed by a redaction).
      if (pendingMessages.has(message.id)) return flushMessages().then(() => writeMessage(message))
      pendingMessages.set(message.id, message)
      // Bound the encryption middleware's per-request Promise.all as well
      // as the buffer, while retaining event order and every revision.
      if (pendingMessages.size >= 128 || hasMessageWriteHooks()) return flushMessages()
    }
    for (const event of orderedEvents) {
      if (
        event.sessionId !== remote.id ||
        !Number.isSafeInteger(event.sequence) ||
        event.sequence < 1
      ) {
        throw new Error("Invalid shared session event scope or sequence")
      }
      if (event.sequence <= cursor) continue
      if (event.sequence !== cursor + 1) throw new Error("Shared session event sequence gap")
      const payload = eventPayload(event)

      if (event.kind === "run.completed" || event.kind === "run.failed") {
        const targetId = payloadString(payload, "messageId")
        const target = targetId ? messages.get(targetId) : undefined
        const continuation = pickChatContinuationMetadata(payload.metadata)
        if (target?.role === "user" && continuation) {
          const projected = {
            ...target,
            metadata: mergeChatTurnMetadata(
              { ...target.metadata, ...continuation },
              target.metadata
            ),
          }
          const write = writeMessage(projected)
          if (write) await write
          messages.set(targetId!, projected)
          changedMessages.set(projected.id, projected)
        }
      } else if (event.kind === "message.created") {
        const remoteMessageId = payloadString(payload, "messageId") ?? event.id
        const prior = messages.get(remoteMessageId)
        const messageId = prior?.id ?? sharedMessageLocalId(localSession.id, remoteMessageId)
        const role = payloadRole(payload)
        const parts = payloadParts(payload)
        if (role && parts) {
          const author = payloadAuthor(payload, event.actor)
          const existing = prior
          if ((existing?.collaboration?.eventSequence ?? 0) < event.sequence) {
            const projected: StoredMessage = {
              id: messageId,
              sessionId: localSession.id,
              projectId,
              role,
              parts,
              senderId: author.id,
              senderKind:
                role === "assistant" ? "assistant" : role === "system" ? "system" : "user",
              createdAt: existing?.createdAt ?? payloadCreatedAt(payload, event.createdAt),
              metadata: payloadMessageMetadata(payload) ?? existing?.metadata,
              collaboration: {
                remoteMessageId,
                author,
                sourceEventId: event.id,
                eventSequence: event.sequence,
                version: existing?.collaboration?.version ?? 1,
              },
            }
            const write = writeMessage(projected)
            if (write) await write
            messages.set(remoteMessageId, projected)
            changedMessages.set(projected.id, projected)
            if (existing) staleReferenceIds.add(projected.id)
          }
        }
      } else if (event.kind === "message.corrected") {
        const targetId = payloadString(payload, "targetMessageId")
        const parts = payloadParts(payload)
        const target = targetId ? messages.get(targetId) : undefined
        if (target && parts && (target.collaboration?.eventSequence ?? 0) < event.sequence) {
          const projected: StoredMessage = {
            ...target,
            parts,
            metadata: payloadMessageMetadata(payload) ?? target.metadata,
            collaboration: {
              remoteMessageId: target.collaboration?.remoteMessageId ?? targetId,
              author: target.collaboration?.author ?? event.actor,
              sourceEventId: event.id,
              eventSequence: event.sequence,
              version: (target.collaboration?.version ?? 1) + 1,
            },
          }
          const write = writeMessage(projected)
          if (write) await write
          messages.set(targetId!, projected)
          changedMessages.set(projected.id, projected)
          staleReferenceIds.add(projected.id)
        }
      } else if (event.kind === "message.redacted") {
        const targetId = payloadString(payload, "targetMessageId")
        const target = targetId ? messages.get(targetId) : undefined
        if (target && (target.collaboration?.eventSequence ?? 0) < event.sequence) {
          // Redaction removes the shared content; the reference metadata
          // (`mentions`, `promptPreamble` — including the referenced
          // conversation's title) is part of that content, so it goes too.
          const { mentions: _m, promptPreamble: _p, ...restMeta } = target.metadata ?? {}
          const projected: StoredMessage = {
            ...target,
            parts: [],
            metadata: Object.keys(restMeta).length > 0 ? restMeta : undefined,
            collaboration: {
              remoteMessageId: target.collaboration?.remoteMessageId ?? targetId,
              author: target.collaboration?.author ?? event.actor,
              sourceEventId: event.id,
              eventSequence: event.sequence,
              version: (target.collaboration?.version ?? 1) + 1,
              redactedAt: event.createdAt,
              redactedBy: event.actor,
            },
          }
          const write = writeMessage(projected)
          if (write) await write
          messages.set(targetId!, projected)
          changedMessages.set(projected.id, projected)
          staleReferenceIds.add(projected.id)
        }
      }
      cursor = Math.max(cursor, event.sequence)
    }

    await flushMessages()
    await db.sessions.update(localSession.id, {
      collaboration: {
        ...(localSession.collaboration?.endpoint
          ? { endpoint: localSession.collaboration.endpoint }
          : {}),
        orgId: remote.orgId,
        workspaceId: remote.workspaceId,
        sessionId: remote.id,
        policyRevision: remote.policyRevision,
        syncCursor: cursor,
      },
      updatedAt: events.reduce(
        (at, event) => Math.max(at, event.createdAt),
        Math.max(localSession.updatedAt, remote.updatedAt)
      ),
    })
    // Same transaction as the placeholders: a message never waits for bytes
    // nothing remembers to fetch.
    const attachmentsByMessage = new Map<string, string[]>()
    for (const message of changedMessages.values()) {
      const attachmentIds = pendingAttachmentIds(message)
      if (attachmentIds.length || staleReferenceIds.has(message.id))
        attachmentsByMessage.set(message.id, attachmentIds)
    }
    await replaceCollabChatAttachments(cacheKey, remote.orgId, attachmentsByMessage)
    for (const messageId of staleReferenceIds) {
      await db.messageMediaRefs
        .where("messageId")
        .equals(messageId)
        .and((reference) => reference.sessionId === localSession.id)
        .delete()
    }
    const references = [...changedMessages.values()].flatMap((message) =>
      messageMediaRefRows(message.id, localSession.id, message.parts)
    )
    if (references.length) await db.messageMediaRefs.bulkPut(references)
  })
  return cursor
}

async function purgeLocalProjection(
  sharedSessionId: string,
  orgId?: string,
  endpoint?: string
): Promise<void> {
  const db = getDb()
  const local = await findLocalProjection(sharedSessionId, orgId, endpoint)
  if (!local) return
  const messageIds = await db.messages.where("sessionId").equals(local.id).primaryKeys()
  if (messageIds.length) {
    await db.messageMediaRefs
      .where("messageId")
      .anyOf(messageIds as string[])
      .delete()
    await recordTombstones("messages", messageIds as string[], Date.now(), undefined, db)
    await db.messages.bulkDelete(messageIds as string[])
    await removeSessionProjections(db, [local.id])
  }
  await recordTombstones("sessions", [local.id], Date.now(), undefined, db)
  await db.sessions.delete(local.id)
}

export async function purgeRevokedSharedSession(
  sharedSessionId: string,
  orgId?: string,
  endpoint?: string
): Promise<void> {
  const db = getDb()
  await db.transaction(
    "rw",
    [
      db.sessions,
      db.messages,
      db.messageMediaRefs,
      db.syncTombstones,
      ...searchProjectionStores(db),
      db.collabChatSessions,
      db.collabChatMemberships,
      db.collabChatEvents,
      db.collabChatInvites,
      db.collabChatApprovals,
      db.collabChatSyncStates,
      db.collabChatAttachments,
    ],
    async () => {
      await purgeCollabChatSession(sharedChatCacheKey(orgId ?? "", sharedSessionId, endpoint))
      await purgeLocalProjection(sharedSessionId, orgId, endpoint)
    }
  )
}

/**
 * List a workspace's rooms and cache the listing.
 *
 * A room this device holds that the listing no longer names is asked about by
 * itself: refused, it is removed; answered, the server moved it to another
 * workspace and it follows.
 */
export async function listAndCacheSharedSessions(
  client: SharedChatReader & Pick<CollabClient, "listSharedSessions">,
  orgId: string,
  workspaceId: string,
  options: SharedChatSyncOptions = {}
): Promise<ListedSharedSession[]> {
  assertSharedChatClientEnabled()
  const db = getDb()
  const answered = await client.listSharedSessions(orgId, workspaceId)
  assertCurrent(db, options.signal)
  if (answered.some((row) => row.orgId !== orgId || row.workspaceId !== workspaceId)) {
    throw new Error("Shared session list scope mismatch")
  }
  // The server shows an unfinished import to the person who started it, and a
  // room this device is still filling is open before its conversation is bound
  // to it. Neither is a conversation yet: the one it is made from still is.
  const filling = await listUnfinishedSharedRooms(orgId, client.baseUrl)
  const isUnfinished = (session: ListedSharedSession) =>
    session.status === "importing" || filling.has(session.id)
  const sessions = answered.filter((session) => !isUnfinished(session))
  const unfinished = new Set(answered.filter(isUnfinished).map((session) => session.id))
  const fetchedAt = Date.now()
  // Workspace slices from distinct endpoints must not replace each other.
  const scopeOrg = client.baseUrl ? sharedChatCacheKey(orgId, "", client.baseUrl) : orgId
  await replaceCollabChatSessions(
    scopeOrg,
    workspaceId,
    // `lastSequence` is what the server has, not what is cached here.
    sessions.map(({ lastSequence: _lastSequence, ...row }) => ({
      ...row,
      id: sharedChatCacheKey(orgId, row.id, client.baseUrl),
      orgId: scopeOrg,
      fetchedAt,
    }))
  )
  const visible = new Set(sessions.map((session) => session.id))
  const projections = await db.sessions
    .filter((row) => {
      const binding = row.collaboration
      return (
        binding?.orgId === orgId &&
        binding.workspaceId === workspaceId &&
        (binding.endpoint ?? "") === (client.baseUrl ?? "") &&
        !visible.has(binding.sessionId)
      )
    })
    .toArray()
  for (const projection of projections) {
    assertCurrent(db, options.signal)
    const { sessionId } = projection.collaboration!
    if (unfinished.has(sessionId)) {
      await purgeRevokedSharedSession(sessionId, orgId, client.baseUrl)
      continue
    }
    try {
      await syncSharedSession(client, orgId, sessionId, options)
    } catch (error) {
      if (options.signal?.aborted) throw error
      if (!isAccessRefusal(error)) console.warn("unlisted shared conversation unavailable", error)
    }
  }
  return sessions
}

/**
 * Forget every shared conversation of an org that refused this person.
 *
 * Dropping rooms one at a time needs an org that still answers: a listing the
 * room is missing from, or a refusal for the room itself. An org that refuses
 * the grant gives neither, and its transcripts stayed readable in the sidebar.
 */
export async function purgeRevokedOrgSharedSessions(
  orgId: string,
  endpoint?: string,
  assertCurrent?: () => void
): Promise<void> {
  assertCurrent?.()
  const db = getDb()
  const base = endpoint?.replace(/\/+$/, "")
  const sessionIds = new Set<string>()
  // A cache key names its endpoint; one that belongs to another is kept.
  const addKey = (key: string) => {
    if (!base) {
      sessionIds.add(key)
      return
    }
    try {
      const [keyEndpoint, keyOrg, sessionId] = JSON.parse(key) as string[]
      if (keyEndpoint === base && keyOrg === orgId && sessionId) sessionIds.add(sessionId)
    } catch {
      // Not an endpoint-scoped key: another plane's row, not this one's.
    }
  }
  const scopeOrg = base ? sharedChatCacheKey(orgId, "", base) : orgId
  for (const key of await db.collabChatSessions.where("orgId").equals(scopeOrg).primaryKeys())
    addKey(key)
  for (const key of await db.collabChatSyncStates.where("orgId").equals(orgId).primaryKeys())
    addKey(key)
  for (const projection of await listOrgProjections(orgId, endpoint))
    sessionIds.add(projection.collaboration!.sessionId)
  for (const sessionId of sessionIds) {
    assertCurrent?.()
    await purgeRevokedSharedSession(sessionId, orgId, endpoint)
  }
}

async function listOrgProjections(orgId: string, endpoint?: string): Promise<ChatSession[]> {
  return getDb()
    .sessions.filter(
      (row) =>
        row.collaboration?.orgId === orgId &&
        (row.collaboration.endpoint ?? "") === (endpoint ?? "")
    )
    .toArray()
}

/**
 * How long a room is trusted without asking about it. Its listing row says when
 * its events or settings changed, but not when a workspace seat changed what a
 * member of it may do.
 */
export const SHARED_SESSION_RECHECK_MS = 10 * 60_000

/** The last complete sync of each room in this process, by cache key. */
const checkedSessions = new Map<string, { settings: string; at: number }>()

function settingsOf(session: SharedSession): string {
  return JSON.stringify([
    session.title,
    session.status,
    session.revision,
    session.policyRevision,
    session.toolDetailRevision ?? null,
    session.roomSettingsRevision ?? null,
  ])
}

/**
 * Bring the shared conversations of one workspace up to date, reading only the
 * ones that changed.
 *
 * Also settles rooms no listing can: when this person's seat in a workspace is
 * gone its listing is refused, or its workspace leaves the directory, and a room
 * that is merely missing says nothing. Those are asked about one by one. A guest
 * of the conversation itself keeps it; a refusal removes it.
 */
export async function syncSharedSessionDirectory(
  client: SharedChatReader & Pick<CollabClient, "listSharedSessions">,
  orgId: string,
  workspaceId: string,
  options: SharedChatSyncOptions = {}
): Promise<void> {
  const db = getDb()
  let listed: ListedSharedSession[] = []
  let refused = false
  try {
    listed = await listAndCacheSharedSessions(client, orgId, workspaceId, options)
  } catch (error) {
    if (!isAccessRefusal(error)) throw error
    refused = true
  }
  assertCurrent(db, options.signal)
  const projections = new Map(
    (await listOrgProjections(orgId, client.baseUrl)).map((row) => [
      row.collaboration!.sessionId,
      row,
    ])
  )
  const checkedAt = (sessionId: string) =>
    checkedSessions.get(`${db.name}:${sharedChatCacheKey(orgId, sessionId, client.baseUrl)}`)
  const due: string[] = []
  const awaitingAttachments = await listCollabChatSessionsAwaitingAttachments(orgId)
  for (const session of listed) {
    const checked = checkedAt(session.id)
    const applied = projections.get(session.id)?.collaboration?.syncCursor
    const current =
      session.lastSequence !== undefined &&
      applied !== undefined &&
      applied >= session.lastSequence &&
      checked !== undefined &&
      checked.settings === settingsOf(session) &&
      Date.now() - checked.at < SHARED_SESSION_RECHECK_MS
    if (!current) due.push(session.id)
    else if (awaitingAttachments.has(sharedChatCacheKey(orgId, session.id, client.baseUrl)))
      startAttachmentDownloads(client, orgId, session.id)
  }
  const visible = new Set((await listCollabWorkspaces(orgId)).map((row) => row.id))
  const answered = new Set(listed.map((session) => session.id))
  for (const [sessionId, projection] of projections) {
    if (answered.has(sessionId)) continue
    const home = projection.collaboration!.workspaceId
    const unlisted = home === workspaceId ? refused : !visible.has(home)
    const checked = checkedAt(sessionId)
    if (unlisted && !(checked && Date.now() - checked.at < SHARED_SESSION_RECHECK_MS))
      due.push(sessionId)
  }
  for (const sessionId of due) {
    if (options.signal?.aborted) return
    try {
      // One revoked conversation must not starve the rest of the workspace.
      await syncSharedSession(client, orgId, sessionId, options)
    } catch (error) {
      if (!options.signal?.aborted) console.warn("shared chat session refresh unavailable", error)
    }
  }
}

const synchronizations = new Map<string, Promise<SharedChatSyncResult>>()

export function syncSharedSession(
  client: SharedChatReader,
  orgId: string,
  sharedSessionId: string,
  options: SharedChatSyncOptions = {}
): Promise<SharedChatSyncResult> {
  const db = getDb()
  const key = `${db.name}:${sharedChatCacheKey(orgId, sharedSessionId, client.baseUrl)}`
  const previous = synchronizations.get(key)
  const next = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(() => {
    assertCurrent(db, options.signal)
    return synchronize(client, orgId, sharedSessionId, options)
  })
  synchronizations.set(key, next)
  void next
    .finally(() => {
      if (synchronizations.get(key) === next) synchronizations.delete(key)
    })
    .catch(() => undefined)
  return next
}

/** What the service returns at most for one history request. */
const EVENT_PAGE_SIZE = 200

interface RoomPull {
  db: ReturnType<typeof getDb>
  key: string
  orgId: string
  endpoint?: string
  remote: SharedSession
  members: SessionMembership[]
  signal?: AbortSignal
}

/**
 * Store one page of events together with what it projects to and its cursor.
 * The first page also stores the room and its members, and makes the local row;
 * a later one answers null when that row was removed since.
 */
async function commitPage(
  pull: RoomPull,
  page: readonly SessionEvent[],
  localSessionId: string | undefined
): Promise<{ localSessionId: string; cursor: number } | null> {
  const { db, key, orgId, endpoint, remote } = pull
  const fetchedAt = Date.now()
  return db.transaction(
    "rw",
    [
      db.sessions,
      db.messages,
      db.messageMediaRefs,
      db.collabChatSessions,
      db.collabChatMemberships,
      db.collabChatEvents,
      db.collabChatAttachments,
      db.collabChatSyncStates,
    ],
    async () => {
      assertCurrent(db, pull.signal)
      const known = localSessionId === undefined ? undefined : await db.sessions.get(localSessionId)
      if (localSessionId !== undefined && !known) return null
      if (!known) {
        await putCollabChatSession({
          ...remote,
          id: key,
          orgId: endpoint ? sharedChatCacheKey(orgId, "", endpoint) : orgId,
          fetchedAt,
        })
        await replaceCollabChatMembers(
          orgId,
          key,
          pull.members.map((row) => ({ ...row, sessionId: key, orgId, fetchedAt }))
        )
      }
      await appendCollabChatEvents(
        page.map((event) => ({
          ...event,
          id: `${key}:event:${event.id}`,
          sessionId: key,
          orgId,
          fetchedAt,
        }))
      )
      const state = await db.collabChatSyncStates.get(key)
      if (!state?.redactionsScrubbed) await scrubCollabChatEvents(key)
      const local = known ?? (await ensureLocalProjection(remote, endpoint))
      const cursor = await projectEvents(local, remote, page, key)
      await putCollabChatSyncState({
        sessionId: key,
        orgId,
        lastSequence: cursor,
        policyRevision: remote.policyRevision,
        // The socket may have connected while the network pull was pending.
        connected: state?.connected ?? false,
        redactionsScrubbed: true,
        // A full page has more behind it: the room is not loaded yet.
        ...(state?.joined && page.length === EVENT_PAGE_SIZE ? { joined: state.joined } : {}),
        ...(state?.ended ? { ended: state.ended } : {}),
        updatedAt: fetchedAt,
      })
      assertCurrent(db, pull.signal)
      return { localSessionId: local.id, cursor }
    }
  )
}

/** Tell the rest of the app what a committed page brought. */
async function announceEvents(
  localSessionId: string,
  events: readonly SessionEvent[]
): Promise<void> {
  // Synced rows carry `metadata.mentions` now — reproject so the shared
  // transcript's citations reach the search text and mention-link indexes
  // like a locally written row's would.
  if (
    events.some(
      (event) =>
        event.kind === "message.created" ||
        event.kind === "message.corrected" ||
        event.kind === "message.redacted"
    )
  ) {
    markSessionDirty(localSessionId)
  }
  // The holder's side of a member's steer (ADR-0252 §5): a `run.steered`
  // for the run this device holds goes into its live turn, or queues its
  // message for the next run when that turn has closed its input.
  const steers = events.filter((event) => event.kind === "run.steered")
  if (steers.length > 0) {
    const { applySharedRunSteer } = await import("./shared-run-steer")
    for (const event of steers) {
      void applySharedRunSteer(localSessionId, event).catch(() => undefined)
    }
  }
  if (
    typeof window !== "undefined" &&
    events.some((event) => event.kind === "run.queued" || event.kind === "run.completed")
  ) {
    window.dispatchEvent(
      new CustomEvent("cognia:shared-queue-updated", { detail: { sessionId: localSessionId } })
    )
  }
}

/**
 * Pull a room, committing each page of events as it arrives: a long history is
 * readable from its first page, and a page that fails leaves the ones before it
 * applied for the next pull to go on from.
 */
async function synchronize(
  client: SharedChatReader,
  orgId: string,
  sharedSessionId: string,
  options: SharedChatSyncOptions
): Promise<SharedChatSyncResult> {
  assertSharedChatClientEnabled()
  const db = getDb()
  const endpoint = client.baseUrl
  const key = sharedChatCacheKey(orgId, sharedSessionId, endpoint)
  // Until this pull succeeds the room is not known to be current.
  checkedSessions.delete(`${db.name}:${key}`)
  // The projection is the authority for the applied cursor, including recovery
  // from older versions that advanced the event cache before projecting it.
  const projection = await findLocalProjection(sharedSessionId, orgId, endpoint)
  let applied = projection?.collaboration?.syncCursor ?? 0
  try {
    const remote = await client.getSharedSession(orgId, sharedSessionId)
    if (remote.id !== sharedSessionId || remote.orgId !== orgId)
      throw new Error("Shared session scope mismatch")
    const [members, firstPage] = await Promise.all([
      client.listSessionMembers(orgId, sharedSessionId),
      client.listSessionEvents(orgId, sharedSessionId, applied),
    ])
    assertCurrent(db, options.signal)
    if (members.some((member) => member.sessionId !== sharedSessionId))
      throw new Error("Shared member scope mismatch")
    // Before the first page, so what it brings is filed where the room is now.
    const relocation = projection
      ? await relocateSharedProjection(projection.id, remote.workspaceId)
      : "in-place"

    const pull: RoomPull = { db, key, orgId, endpoint, remote, members, signal: options.signal }
    const events: SessionEvent[] = []
    let localSessionId: string | undefined
    let page = firstPage
    for (let count = 1; ; count++) {
      const alreadyApplied = applied
      const committed = await commitPage(pull, page, localSessionId)
      // The person left the room, or its access ended, between two pages.
      if (!committed) throw new DOMException("Shared conversation was removed", "AbortError")
      localSessionId = committed.localSessionId
      applied = committed.cursor
      events.push(...page)
      startAttachmentDownloads(client, orgId, sharedSessionId)
      await announceEvents(
        localSessionId,
        page.filter((event) => event.sequence > alreadyApplied)
      )
      // Opening a stream is not proof that historical events were delivered, so
      // every page is drained here.
      if (page.length < EVENT_PAGE_SIZE) break
      if (count >= 10_000) throw new Error("Shared session history page limit exceeded")
      const after = page.at(-1)!.sequence
      page = await client.listSessionEvents(orgId, sharedSessionId, after)
      assertCurrent(db, options.signal)
      if (page.length && page[0].sequence <= after)
        throw new Error("Shared session history cursor did not advance")
    }
    if (relocation !== "postponed")
      checkedSessions.set(`${db.name}:${key}`, { settings: settingsOf(remote), at: Date.now() })
    return { session: remote, members, events, localSessionId, cursor: applied }
  } catch (error) {
    assertCurrent(db, options.signal)
    if (error instanceof DOMException && error.name === "AbortError") throw error
    if (error instanceof CollabError && error.isAccessLost) {
      await purgeRevokedSharedSession(sharedSessionId, orgId, endpoint)
    } else {
      const previous = await db.collabChatSyncStates.get(key)
      await putCollabChatSyncState({
        sessionId: key,
        orgId,
        lastSequence: applied,
        policyRevision: previous?.policyRevision ?? 0,
        connected: false,
        lastError: error instanceof Error ? error.message : String(error),
        ...(previous?.redactionsScrubbed ? { redactionsScrubbed: true } : {}),
        ...(previous?.joined ? { joined: previous.joined } : {}),
        ...(previous?.ended ? { ended: previous.ended } : {}),
        updatedAt: Date.now(),
      })
    }
    throw error
  }
}

/** Fetch what the applied messages still wait for, apart from the pull. */
function startAttachmentDownloads(
  client: SharedChatReader,
  orgId: string,
  sharedSessionId: string
): void {
  const { createSessionAttachmentDownloadTicket, downloadSessionAttachment } = client
  if (!createSessionAttachmentDownloadTicket || !downloadSessionAttachment) return
  fetchSharedAttachments(client as SharedAttachmentReader, orgId, sharedSessionId)
}

export interface SharedChatStreamController {
  readonly socket: PlatformWebSocket | null
  close(): void
}

export async function connectSharedSessionStream(
  client: SharedChatRealtimeClient,
  orgId: string,
  sharedSessionId: string,
  options: SharedChatSyncOptions = {}
): Promise<SharedChatStreamController> {
  assertSharedChatClientEnabled()
  const db = getDb()
  const key = sharedChatCacheKey(orgId, sharedSessionId, client.baseUrl)
  let stopped = false
  let socket: PlatformWebSocket | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let attempt = 0
  let connecting = false
  let generation = 0
  let refreshing = false
  let refreshRequested = false
  const abort = new AbortController()
  const syncOptions = { signal: abort.signal }

  const updateConnection = async (connected: boolean, lastError?: string) => {
    if (getDb() !== db) return
    // Update only connection fields atomically: a stale read/put could roll back
    // a concurrently committed cursor or recreate a revoked session's state.
    await db.collabChatSyncStates.update(key, { connected, lastError, updatedAt: Date.now() })
  }
  const schedule = () => {
    if (stopped || timer !== undefined) return
    const delay = Math.min(30_000, 500 * 2 ** Math.min(attempt++, 6)) * (0.8 + Math.random() * 0.4)
    timer = setTimeout(() => {
      timer = undefined
      void connect()
    }, delay)
  }
  const fail = async (error: unknown) => {
    if (stopped) return
    // A suspended org is retried like an outage: the room is still this person's
    // once the org is resumed.
    if (error instanceof CollabError && (error.status === 401 || error.isAccessLost)) {
      close()
      if (error.isAccessLost) {
        assertCurrent(db, options.signal)
        await purgeRevokedSharedSession(sharedSessionId, orgId, client.baseUrl)
      }
      return
    }
    if (socket) {
      ++generation
      void socket.close()
      socket = null
      // This close is ours, so `onClose` does not see it.
      endSharedLive(sharedSessionId)
    }
    await updateConnection(false, error instanceof Error ? error.message : String(error))
    schedule()
  }
  const refresh = () => {
    if (stopped) return
    refreshRequested = true
    if (refreshing || connecting) return
    refreshing = true
    void (async () => {
      try {
        // Notifications invalidate a cursor; they are not individual work items.
        // A pulse during a pull requires one trailing pull, never an unbounded queue.
        while (refreshRequested && !stopped && socket) {
          refreshRequested = false
          const pulled = await syncSharedSession(client, orgId, sharedSessionId, syncOptions)
          noteSharedLivePull(sharedSessionId, pulled.events)
        }
      } catch (error) {
        refreshRequested = false
        await fail(error)
      } finally {
        refreshing = false
      }
    })()
  }
  const connect = async () => {
    if (stopped || connecting) return
    connecting = true
    const currentGeneration = ++generation
    try {
      const initial = await syncSharedSession(client, orgId, sharedSessionId, syncOptions)
      noteSharedLivePull(sharedSessionId, initial.events)
      if (stopped) return
      let closedDuringOpen = false
      const opened = await client.openSessionStream(
        orgId,
        sharedSessionId,
        {
          onMessage: (data) => {
            if (currentGeneration !== generation) return
            // A live frame (ADR-0241) is drawn, never pulled; every stored
            // event still only means "pull".
            const message = readSharedSessionStreamMessage(data)
            if (message.kind === "live") publishSharedLiveFrame(sharedSessionId, message.frame)
            else if (message.kind === "event") {
              noteSharedLiveEvent(sharedSessionId, message.event)
              refresh()
            }
          },
          onClose: () => {
            if (stopped || currentGeneration !== generation) return
            closedDuringOpen = true
            socket = null
            endSharedLive(sharedSessionId)
            void updateConnection(false)
            schedule()
          },
        },
        { live: true }
      )
      if (stopped || closedDuringOpen || currentGeneration !== generation) {
        void opened.close()
        return
      }
      socket = opened
      // An event can commit after the first pull and before subscription.
      const caughtUp = await syncSharedSession(client, orgId, sharedSessionId, syncOptions)
      noteSharedLivePull(sharedSessionId, caughtUp.events)
      if (stopped || closedDuringOpen || currentGeneration !== generation || socket !== opened)
        return
      attempt = 0
      await updateConnection(true)
    } catch (error) {
      await fail(error)
    } finally {
      connecting = false
      if (socket && refreshRequested) refresh()
      // A retry timer can fire while the old catch-up still holds this guard.
      if (!stopped && !socket && timer === undefined) schedule()
    }
  }
  const recover = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (socket) refresh()
    else void connect()
  }
  function close() {
    if (stopped) return
    stopped = true
    refreshRequested = false
    abort.abort()
    ++generation
    if (timer !== undefined) clearTimeout(timer)
    void socket?.close()
    socket = null
    endSharedLive(sharedSessionId)
    options.signal?.removeEventListener("abort", close)
    if (typeof window !== "undefined") window.removeEventListener("online", recover)
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", recover)
    void updateConnection(false)
  }
  options.signal?.addEventListener("abort", close, { once: true })
  if (options.signal?.aborted) close()
  if (!stopped) {
    if (typeof window !== "undefined") window.addEventListener("online", recover)
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", recover)
    await connect()
  }
  return {
    get socket() {
      return socket
    },
    close,
  }
}
