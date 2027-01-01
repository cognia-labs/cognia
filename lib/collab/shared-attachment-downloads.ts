/**
 * Fetch the attachments a shared conversation named, apart from its messages.
 *
 * The sync stores a message with a pending placeholder and one ledger row per
 * attachment in the same transaction. This works the ledger off: it downloads,
 * then puts the part back into the message, unless a correction or redaction
 * took the placeholder away meanwhile. A failed download keeps its ledger row,
 * so the next try (here, or after the next sync or restart) goes on from it and
 * the conversation itself never waits.
 */

import type { StoredMessage } from "@cognia/agent-config-types"
import { normalizeStoredMessageMedia } from "@/lib/chat/media/normalize-message-media"
import { markSessionDirty } from "@/lib/chat/search/indexer"
import {
  listCollabChatAttachments,
  sharedChatCacheKey,
  type CollabChatAttachmentMirrorRow,
} from "@/lib/db/collab-chat-mirror"
import { messageMediaRefRows } from "@/lib/db/message-media-refs"
import { getDb } from "@/lib/db/schema"
import type { CollabClient } from "./client"
import { isSharedAttachmentPendingPart } from "./shared-attachment-part"
import { resolveSharedAttachmentParts } from "./shared-chat-conversion"

type MessagePart = StoredMessage["parts"][number]

export type SharedAttachmentReader = { readonly baseUrl?: string } & Pick<
  CollabClient,
  "createSessionAttachmentDownloadTicket" | "downloadSessionAttachment"
>

/** Waits between passes. After the last one the room's next sync starts over. */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]
const PARALLEL_DOWNLOADS = 4

interface RoomDownloads {
  client: SharedAttachmentReader
  readonly db: ReturnType<typeof getDb>
  readonly orgId: string
  readonly sharedSessionId: string
  readonly cacheKey: string
  retries: number
  /** Asked for again while a pass was running. */
  requested: boolean
  timer?: ReturnType<typeof setTimeout>
  pass: Promise<void>
}

const rooms = new Map<string, RoomDownloads>()

/**
 * Fetch what the room's ledger still names, in the background. Asking again
 * while a retry waits starts it at once: a sync that just got through says the
 * server is reachable.
 */
export function fetchSharedAttachments(
  client: SharedAttachmentReader,
  orgId: string,
  sharedSessionId: string
): void {
  const db = getDb()
  const cacheKey = sharedChatCacheKey(orgId, sharedSessionId, client.baseUrl)
  const key = `${db.name}:${cacheKey}`
  const running = rooms.get(key)
  if (running) {
    running.client = client
    running.retries = 0
    if (running.timer === undefined) running.requested = true
    else void startPass(key, running)
    return
  }
  const room: RoomDownloads = {
    client,
    db,
    orgId,
    sharedSessionId,
    cacheKey,
    retries: 0,
    requested: false,
    pass: Promise.resolve(),
  }
  rooms.set(key, room)
  void startPass(key, room)
}

function startPass(key: string, room: RoomDownloads): Promise<void> {
  clearTimeout(room.timer)
  room.timer = undefined
  room.requested = false
  room.pass = (async () => {
    const left = await downloadPending(room).catch((error: unknown) => {
      console.warn("shared attachment download stopped", error)
      return 0
    })
    if (getDb() !== room.db) {
      rooms.delete(key)
      return
    }
    if (room.requested) return startPass(key, room)
    if (left === 0 || room.retries >= RETRY_DELAYS_MS.length) {
      rooms.delete(key)
      return
    }
    room.timer = setTimeout(() => void startPass(key, room), RETRY_DELAYS_MS[room.retries++])
    // A Node host must be able to exit while an attachment is still missing.
    ;(room.timer as { unref?: () => void }).unref?.()
  })()
  return room.pass
}

/** One try for every ledger row. Answers how many are still missing. */
async function downloadPending(room: RoomDownloads): Promise<number> {
  if (getDb() !== room.db) return 0
  const rows = await listCollabChatAttachments(room.cacheKey)
  const changedSessions = new Set<string>()
  let left = 0
  for (let index = 0; index < rows.length; index += PARALLEL_DOWNLOADS) {
    if (getDb() !== room.db) return 0
    await Promise.all(
      rows.slice(index, index + PARALLEL_DOWNLOADS).map(async (row) => {
        try {
          const localSessionId = await downloadOne(room, row)
          if (localSessionId) changedSessions.add(localSessionId)
        } catch {
          // Offline, a storage fault, or bytes that do not match: the row stays
          // in the ledger and is tried again.
          left += 1
        }
      })
    )
  }
  for (const localSessionId of changedSessions) {
    markSessionDirty(localSessionId)
    const { useChatStore } = await import("@/stores/chat")
    const chat = useChatStore.getState()
    if (chat.sessions[localSessionId]) chat.requestSessionMessagesReload(localSessionId)
  }
  return left
}

/** The local session whose message got its attachment, if one still wanted it. */
async function downloadOne(
  room: RoomDownloads,
  row: CollabChatAttachmentMirrorRow
): Promise<string | undefined> {
  const { db } = room
  const waiting = await db.messages.get(row.messageId)
  const pending = waiting?.parts.find((part) => holdsAttachment(part, row.attachmentId))
  if (!waiting || !isSharedAttachmentPendingPart(pending)) {
    await db.collabChatAttachments.delete(row.id)
    return undefined
  }
  const resolved = await resolveSharedAttachmentParts(
    room.client,
    room.orgId,
    room.sharedSessionId,
    [pending.data.file as unknown as MessagePart]
  )
  const normalized = await normalizeStoredMessageMedia({ ...waiting, parts: resolved })
  return db.transaction(
    "rw",
    [db.sessions, db.messages, db.messageMediaRefs, db.collabChatAttachments],
    async () => {
      await db.collabChatAttachments.delete(row.id)
      const message = await db.messages.get(row.messageId)
      if (!message?.parts.some((part) => holdsAttachment(part, row.attachmentId))) return undefined
      const parts = message.parts.map((part) =>
        holdsAttachment(part, row.attachmentId) ? normalized.parts[0] : part
      )
      await db.messages.update(message.id, { parts })
      const references = messageMediaRefRows(message.id, message.sessionId, parts)
      if (references.length) await db.messageMediaRefs.bulkPut(references)
      return message.sessionId
    }
  )
}

function holdsAttachment(part: unknown, attachmentId: string): boolean {
  return isSharedAttachmentPendingPart(part) && part.data.attachmentId === attachmentId
}

/** Until every room's current pass is over; a waiting retry does not count. */
export async function sharedAttachmentPassesForTesting(): Promise<void> {
  await Promise.all([...rooms.values()].map((room) => room.pass))
}
