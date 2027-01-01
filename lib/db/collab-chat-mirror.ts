import { mergeCollabRows, replaceCollabRows, sameCollabRow } from "./collab-mirror-rows"
import { getDb } from "./schema"

/** Opaque local key: remote identifiers are never used as global Dexie keys. */
export function sharedChatCacheKey(orgId: string, sessionId: string, endpoint?: string): string {
  return endpoint ? JSON.stringify([endpoint.replace(/\/+$/, ""), orgId, sessionId]) : sessionId
}
import type {
  CollabChatApprovalMirrorRow,
  CollabChatAttachmentMirrorRow,
  CollabChatEventMirrorRow,
  CollabChatInviteMirrorRow,
  CollabChatMembershipMirrorRow,
  CollabChatSessionMirrorRow,
  CollabChatSyncStateRow,
} from "./collab-chat-mirror-types"

export async function replaceCollabChatSessions(
  orgId: string,
  workspaceId: string,
  rows: readonly CollabChatSessionMirrorRow[]
): Promise<void> {
  await replaceCollabRows(getDb().collabChatSessions, { orgId, workspaceId }, rows)
}

/** Store one session row, leaving an unchanged one alone. */
export async function putCollabChatSession(row: CollabChatSessionMirrorRow): Promise<void> {
  await mergeCollabRows(getDb().collabChatSessions, [row])
}

export async function listCollabChatSessions(
  orgId: string,
  workspaceId: string
): Promise<CollabChatSessionMirrorRow[]> {
  return getDb()
    .collabChatSessions.where("[orgId+workspaceId]")
    .equals([orgId, workspaceId])
    .toArray()
}

export async function replaceCollabChatMembers(
  orgId: string,
  sessionId: string,
  rows: readonly CollabChatMembershipMirrorRow[]
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.collabChatMemberships, async () => {
    const held = new Map(
      (await db.collabChatMemberships.where("sessionId").equals(sessionId).toArray()).map((row) => [
        row.userId,
        row,
      ])
    )
    const incoming = new Set(rows.map((row) => row.userId))
    const stale = [...held.keys()].filter((userId) => !incoming.has(userId))
    if (stale.length)
      await db.collabChatMemberships.bulkDelete(stale.map((userId) => [sessionId, userId]))
    const changed = rows
      .map((row) => ({ ...row, orgId }))
      .filter((row) => {
        const current = held.get(row.userId)
        return !current || !sameCollabRow(current, row)
      })
    if (changed.length) await db.collabChatMemberships.bulkPut(changed)
  })
}

function eventMessageId(
  row: CollabChatEventMirrorRow,
  key: "messageId" | "targetMessageId"
): string | undefined {
  const value = row.payload?.[key]
  return typeof value === "string" ? value : undefined
}

/**
 * An event as the server serves it once its message is redacted: who, when and
 * in what order stay, so the log still replays; the content is gone. The shape
 * is the server's own (`project_redacted_event` in the collaboration server), so
 * a rebuilt cache and a scrubbed one are the same.
 */
function withoutRedactedContent(
  row: CollabChatEventMirrorRow,
  redacted: ReadonlySet<string>
): CollabChatEventMirrorRow {
  const id = [eventMessageId(row, "messageId"), eventMessageId(row, "targetMessageId")].find(
    (candidate) => candidate !== undefined && redacted.has(candidate)
  )
  if (id === undefined || row.payload.redacted === true) return row
  return {
    ...row,
    payload:
      row.kind === "message.created"
        ? { messageId: id, redacted: true }
        : { targetMessageId: id, redacted: true },
  }
}

function redactionTargets(rows: readonly CollabChatEventMirrorRow[]): Set<string> {
  const targets = new Set<string>()
  for (const row of rows) {
    if (row.kind !== "message.redacted") continue
    const target = eventMessageId(row, "targetMessageId")
    if (target) targets.add(target)
  }
  return targets
}

/**
 * Cache received events of a session. Content a redaction withdrew does not stay
 * in the cache, whichever of the two arrived first.
 */
export async function appendCollabChatEvents(
  rows: readonly CollabChatEventMirrorRow[]
): Promise<void> {
  if (!rows.length) return
  const db = getDb()
  const bySession = new Map<string, CollabChatEventMirrorRow[]>()
  for (const row of rows) {
    const list = bySession.get(row.sessionId)
    if (list) list.push(row)
    else bySession.set(row.sessionId, [row])
  }
  await db.transaction("rw", db.collabChatEvents, async () => {
    for (const [sessionId, incoming] of bySession) {
      const redacted = redactionTargets(incoming)
      const [newest] = (await db.collabChatEvents
        .where("[sessionId+sequence]")
        .between([sessionId, -Infinity], [sessionId, Infinity])
        .reverse()
        .limit(1)
        .keys()) as unknown as [string, number][]
      // Reading a transcript decrypts it, so it is read only when it can matter:
      // a redaction arrived, or an event the cache may already have a redaction
      // for arrived again.
      if (newest && (redacted.size > 0 || incoming.some((row) => row.sequence <= newest[1]))) {
        const held = await db.collabChatEvents.where("sessionId").equals(sessionId).toArray()
        for (const target of redactionTargets(held)) redacted.add(target)
        await putScrubbed(held, redacted)
      }
      // Receipt is not application. Only the transaction that updates the
      // message projection may advance the durable sync cursor.
      await db.collabChatEvents.bulkPut(
        incoming.map((row) => withoutRedactedContent(row, redacted))
      )
    }
  })
}

async function putScrubbed(
  held: readonly CollabChatEventMirrorRow[],
  redacted: ReadonlySet<string>
): Promise<void> {
  if (redacted.size === 0) return
  const scrubbed = held
    .map((row) => withoutRedactedContent(row, redacted))
    .filter((row, index) => row !== held[index])
  if (scrubbed.length) await getDb().collabChatEvents.bulkPut(scrubbed)
}

/**
 * Remove withdrawn content from a session's cache as it stands. A cache filled
 * before `appendCollabChatEvents` did this still holds it, and nothing would
 * ever revisit those rows.
 */
export async function scrubCollabChatEvents(sessionId: string): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.collabChatEvents, async () => {
    const held = await db.collabChatEvents.where("sessionId").equals(sessionId).toArray()
    await putScrubbed(held, redactionTargets(held))
  })
}

export async function listCollabChatEvents(sessionId: string): Promise<CollabChatEventMirrorRow[]> {
  return getDb().collabChatEvents.where("sessionId").equals(sessionId).sortBy("sequence")
}

export async function purgeCollabChatSession(sessionId: string): Promise<void> {
  const db = getDb()
  await db.transaction(
    "rw",
    [
      db.collabChatSessions,
      db.collabChatMemberships,
      db.collabChatEvents,
      db.collabChatInvites,
      db.collabChatApprovals,
      db.collabChatSyncStates,
      db.collabChatAttachments,
    ],
    async () => {
      await Promise.all([
        db.collabChatSessions.delete(sessionId),
        db.collabChatMemberships.where("sessionId").equals(sessionId).delete(),
        db.collabChatEvents.where("sessionId").equals(sessionId).delete(),
        db.collabChatInvites.where("sessionId").equals(sessionId).delete(),
        db.collabChatApprovals.where("sessionId").equals(sessionId).delete(),
        db.collabChatSyncStates.delete(sessionId),
        db.collabChatAttachments.where("sessionId").equals(sessionId).delete(),
      ])
    }
  )
}

export async function putCollabChatSyncState(row: CollabChatSyncStateRow): Promise<void> {
  await getDb().collabChatSyncStates.put(row)
}

/** Note on a room's sync state how far this person got in joining or leaving it. */
export async function noteCollabChatMembership(
  sessionId: string,
  orgId: string,
  note: Pick<CollabChatSyncStateRow, "joined" | "ended">
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.collabChatSyncStates, async () => {
    const held = await db.collabChatSyncStates.get(sessionId)
    const {
      joined: _joined,
      ended: _ended,
      ...state
    } = held ?? {
      sessionId,
      orgId,
      lastSequence: 0,
      policyRevision: 0,
      connected: false,
    }
    await db.collabChatSyncStates.put({ ...state, ...note, updatedAt: Date.now() })
  })
}

/** Rooms this person joined that have not loaded on this device yet. */
export async function listUnloadedJoinedRooms(): Promise<CollabChatSyncStateRow[]> {
  return getDb()
    .collabChatSyncStates.filter((state) => state.joined !== undefined)
    .toArray()
}

/**
 * Record which attachments each of these messages still waits for. A message's
 * earlier rows are replaced: a correction or redaction may name others, or none.
 */
export async function replaceCollabChatAttachments(
  sessionId: string,
  orgId: string,
  attachmentsByMessage: ReadonlyMap<string, readonly string[]>
): Promise<void> {
  if (!attachmentsByMessage.size) return
  const db = getDb()
  const updatedAt = Date.now()
  await db.transaction("rw", db.collabChatAttachments, async () => {
    await db.collabChatAttachments
      .where("sessionId")
      .equals(sessionId)
      .and((row) => attachmentsByMessage.has(row.messageId))
      .delete()
    const rows = [...attachmentsByMessage].flatMap(([messageId, attachmentIds]) =>
      attachmentIds.map((attachmentId): CollabChatAttachmentMirrorRow => ({
        id: JSON.stringify([messageId, attachmentId]),
        sessionId,
        orgId,
        attachmentId,
        messageId,
        status: "pending",
        updatedAt,
      }))
    )
    if (rows.length) await db.collabChatAttachments.bulkPut(rows)
  })
}

export async function listCollabChatAttachments(
  sessionId: string
): Promise<CollabChatAttachmentMirrorRow[]> {
  return getDb().collabChatAttachments.where("sessionId").equals(sessionId).toArray()
}

/** The cache keys of an org's rooms with an attachment still to fetch. */
export async function listCollabChatSessionsAwaitingAttachments(
  orgId: string
): Promise<Set<string>> {
  const rows = await getDb().collabChatAttachments.where("orgId").equals(orgId).toArray()
  return new Set(rows.map((row) => row.sessionId))
}

export type {
  CollabChatApprovalMirrorRow,
  CollabChatAttachmentMirrorRow,
  CollabChatInviteMirrorRow,
  CollabChatSyncStateRow,
}
