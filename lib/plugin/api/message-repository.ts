/**
 * Plugin-facing Dexie bridge.
 *
 * The plugin Session API was drafted against a `content`-based message
 * shape; cognia-next stores messages as `StoredMessage` (with `parts`).
 * Rather than splitting the plugin runtime in two, this module gives
 * plugins a small, classic CRUD surface (`messageRepository`).
 *
 * Translation rules:
 *   StoredMessage  → UIMessage  (read):  parts[0].text  → content
 *   UIMessage      → StoredMessage (write):  content  → parts: [{type:'text', text}]
 *
 * Plugins that want richer parts-based interaction can read the
 * underlying `db.messages` table directly; the repository is a
 * convenience for the common case.
 */

import Dexie from "dexie"

import { isPendingPersonalMetadata, personalMessageMetadata } from "@/lib/execution/personal-marks"
import { isTauri } from "@/lib/platform/detect"
import type { StoredMessage } from "@cognia/agent-config-types"
import type { UIMessage } from "@cognia/plugin-contract/types/plugin/_compat"
import type { MessageQueryOptions } from "@cognia/plugin-contract/types/plugin/plugin"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { markSessionDirty } from "@/lib/chat/search/indexer"
import {
  deleteStoredMessage,
  invalidatePersistSnapshot,
  refreshSessionLastMessageInTransaction,
} from "@/lib/db/messages"
import { assertSessionWritable } from "@/lib/chat/session-write-guard"
import { stripPromptPreambleFromParts } from "@/lib/chat/prompt-preamble"
import {
  invalidateTranscriptRuntime,
  withTranscriptRuntimeLock,
} from "@/lib/chat/transcript/revision-events"

/**
 * Best-effort extract a single text string from a parts-based message.
 * Concatenates all `text` parts; non-text parts are silently dropped.
 */
function partsToContent(parts: StoredMessage["parts"]): string {
  if (!Array.isArray(parts)) return ""
  // A plugin reading a message gets what its author wrote; the composer's
  // context envelope is the app's framing for the model, not message content.
  return stripPromptPreambleFromParts(parts)
    .map((p) => {
      const part = p as { type?: string; text?: string }
      if (part?.type === "text" && typeof part.text === "string") return part.text
      return ""
    })
    .join("")
}

function contentToParts(content: string): StoredMessage["parts"] {
  // The `parts` union is constrained by `ai.UIMessage`; a single text
  // part is universally valid.
  return [{ type: "text", text: content }] as unknown as StoredMessage["parts"]
}

function storedToPlugin(row: StoredMessage): UIMessage {
  const meta = row.metadata ?? {}
  return {
    ...row,
    content: partsToContent(row.parts),
    attachments: Array.isArray((meta as { attachments?: unknown }).attachments)
      ? ((meta as { attachments?: UIMessage["attachments"] }).attachments ?? undefined)
      : undefined,
    tokens: (meta as { tokens?: UIMessage["tokens"] }).tokens,
    branchId:
      typeof (meta as { branchId?: unknown }).branchId === "string"
        ? (meta as { branchId: string }).branchId
        : undefined,
  }
}

function pluginToStored(sessionId: string, msg: UIMessage): StoredMessage {
  // Prefer caller-provided `parts`; fall back to wrapping `content`.
  const parts = msg.parts && msg.parts.length > 0 ? msg.parts : contentToParts(msg.content ?? "")
  const meta: Record<string, unknown> = { ...(msg.metadata ?? {}) }
  if (msg.attachments) meta.attachments = msg.attachments
  if (msg.tokens) meta.tokens = msg.tokens
  if (msg.branchId) meta.branchId = msg.branchId
  return {
    id: msg.id,
    sessionId,
    role: msg.role,
    parts,
    senderId: msg.senderId,
    senderKind: msg.senderKind,
    metadata: Object.keys(meta).length > 0 ? meta : undefined,
    createdAt: normalizeTimestamp((msg as { createdAt?: unknown }).createdAt),
  }
}

function normalizeTimestamp(value: unknown): number {
  if (typeof value === "number") return value
  if (value instanceof Date) return value.getTime()
  return Date.now()
}

/**
 * Phase A3 — broadcast a message mutation to companion WebSocket subscribers
 * (mobile). Uses a lazy import of `@tauri-apps/api/event` so the web build
 * stays decoupled from Tauri at the type level. Failures are swallowed:
 * the database write has already succeeded and we never want a broadcast
 * hiccup to surface as a Dexie error.
 */
async function emitMessageEvent(
  kind: "added" | "updated" | "deleted",
  payload: { sessionId: string; messageId: string; updates?: Record<string, unknown> }
): Promise<void> {
  if (!isTauri()) return
  try {
    const moduleId = "@tauri-apps/api/event"
    const mod = (await import(/* webpackIgnore: true */ moduleId)) as {
      emit: (event: string, payload: unknown) => Promise<void>
    }
    await mod.emit(`claude://message-${kind}`, payload)
  } catch {
    // Tauri unavailable or transport hiccup — best effort.
  }
}

const WALK_PAGE_SIZE = 500

function notFound(kind: "Session" | "Message", id: string): DOMException {
  return new DOMException(`${kind} "${id}" not found`, "NotFoundError")
}

export const messageRepository = {
  /**
   * A session's messages, oldest first. Messages of one millisecond are ordered
   * by id, which is how the index holds them, so a page never repeats or skips
   * one. `branchId` matches `metadata.branchId`; an untagged message is on the
   * `default` branch.
   */
  async getBySessionId(sessionId: string, options: MessageQueryOptions = {}): Promise<UIMessage[]> {
    const { branchId, afterId, beforeId, limit, offset } = options
    const { messages } = getDb()
    return messages.db.transaction("r", messages, async () => {
      const cursor = async (id: string): Promise<StoredMessage> => {
        const row = await messages.get(id)
        if (row?.sessionId === sessionId) return row
        throw new Error(`Message "${id}" is not in session "${sessionId}"`)
      }
      const after = afterId === undefined ? undefined : await cursor(afterId)
      const before = beforeId === undefined ? undefined : await cursor(beforeId)
      const compare = (row: StoredMessage, to: StoredMessage) =>
        row.createdAt - to.createdAt || (row.id < to.id ? -1 : row.id > to.id ? 1 : 0)
      // Only a page that ends at `beforeId` is read backwards.
      const backwards = before !== undefined && after === undefined
      let page = messages
        .where("[sessionId+createdAt]")
        .between(
          [sessionId, after?.createdAt ?? Dexie.minKey],
          [sessionId, before?.createdAt ?? Dexie.maxKey],
          true,
          true
        )
        .filter((row) => {
          if (after && compare(row, after) <= 0) return false
          if (before && compare(row, before) >= 0) return false
          if (!branchId) return true
          const tag = (row.metadata as { branchId?: unknown } | undefined)?.branchId
          return (typeof tag === "string" ? tag : "default") === branchId
        })
      if (backwards) page = page.reverse()
      if (offset) page = page.offset(offset)
      if (limit !== undefined) page = page.limit(limit)
      const rows = await page.toArray()
      return (backwards ? rows.reverse() : rows).map(storedToPlugin)
    })
  },

  /** Visit every message oldest first, a page at a time, as one consistent read. */
  async forEach(sessionId: string, visit: (message: UIMessage) => void): Promise<void> {
    const { messages } = getDb()
    await messages.db.transaction("r", messages, async () => {
      let afterId: string | undefined
      for (;;) {
        const page = await messageRepository.getBySessionId(sessionId, {
          limit: WALK_PAGE_SIZE,
          ...(afterId === undefined ? {} : { afterId }),
        })
        page.forEach(visit)
        if (page.length < WALK_PAGE_SIZE) return
        afterId = page.at(-1)!.id
      }
    })
  },

  /**
   * The session's messages now, and again after each commit that changed them: a
   * transaction of any size is one read, and one that is rolled back is none.
   * Nothing is delivered after the returned function is called, or to another
   * account's database.
   */
  observe(
    sessionId: string,
    onMessages: (messages: UIMessage[]) => void,
    onError: (error: unknown) => void
  ): () => void {
    const scope = captureDatabaseScope()
    const subscription = Dexie.liveQuery(() =>
      scope.isActive() ? messageRepository.getBySessionId(sessionId) : undefined
    ).subscribe({
      next: (messages) => {
        if (messages && scope.isActive()) onMessages(messages)
      },
      error: onError,
    })
    return () => subscription.unsubscribe()
  },

  async create(sessionId: string, message: UIMessage): Promise<UIMessage> {
    const row = pluginToStored(sessionId, message)
    const db = getDb()
    await db.transaction("rw", db.messages, db.sessions, async () => {
      const session = await db.sessions.get(sessionId)
      if (!session) throw notFound("Session", sessionId)
      assertSessionWritable(session, "send-message")
      const existing = await db.messages.get(row.id)
      const incoming = { ...row.metadata }
      delete incoming.personalMarkVersion
      const marked = personalMessageMetadata(row.id, incoming, existing?.metadata, {
        rowExists: !!existing,
      })
      row.metadata = isPendingPersonalMetadata(marked) ? await Dexie.waitFor(marked) : marked
      if (!existing && session.platformBinding)
        row.metadata = { ...row.metadata, personalMarkVersion: 1 }
      await db.messages.put(row)
      await refreshSessionLastMessageInTransaction(db, sessionId)
    })
    markSessionDirty(sessionId)
    invalidatePersistSnapshot(sessionId)
    void emitMessageEvent("added", { sessionId, messageId: message.id })
    return storedToPlugin(row)
  },

  /** Rejects with `NotFoundError` when the message is not there to be changed. */
  async update(messageId: string, updates: Partial<UIMessage>): Promise<void> {
    const dexie = getDb()
    const existing = await dexie.messages.get(messageId)
    if (!existing) throw notFound("Message", messageId)
    assertSessionWritable(await dexie.sessions.get(existing.sessionId), "send-message")

    const patch: Partial<StoredMessage> = {}
    if (updates.role !== undefined) patch.role = updates.role
    if (updates.parts !== undefined) {
      patch.parts = updates.parts
    } else if (updates.content !== undefined) {
      patch.parts = contentToParts(updates.content)
    }
    if (updates.senderId !== undefined) patch.senderId = updates.senderId
    if (updates.senderKind !== undefined) patch.senderKind = updates.senderKind
    const persistUpdate = () =>
      dexie.transaction("rw", dexie.messages, dexie.sessions, async () => {
        // Invalidation can await the engine. Keep provenance added by another
        // writer during that wait by reading it in the final write transaction.
        const current = await dexie.messages.get(messageId)
        if (current?.sessionId !== existing.sessionId) throw notFound("Message", messageId)
        const meta: Record<string, unknown> = { ...current.metadata }
        if (updates.attachments !== undefined) meta.attachments = updates.attachments
        if (updates.tokens !== undefined) meta.tokens = updates.tokens
        if (updates.branchId !== undefined) meta.branchId = updates.branchId
        const marked = personalMessageMetadata(messageId, meta, current.metadata, {
          rowExists: true,
        })
        patch.metadata = isPendingPersonalMetadata(marked) ? await Dexie.waitFor(marked) : marked
        await dexie.messages.update(messageId, patch)
        if (patch.parts) await refreshSessionLastMessageInTransaction(dexie, existing.sessionId)
      })

    if (
      updates.role !== undefined ||
      updates.parts !== undefined ||
      updates.content !== undefined
    ) {
      await withTranscriptRuntimeLock(existing.sessionId, async () => {
        await invalidateTranscriptRuntime(existing.sessionId)
        await persistUpdate()
      })
    } else {
      await persistUpdate()
    }
    invalidatePersistSnapshot(existing.sessionId)
    void emitMessageEvent("updated", {
      sessionId: existing.sessionId,
      messageId,
      updates: updates as Record<string, unknown>,
    })
  },

  /** Whether the message was there to delete. */
  async delete(messageId: string): Promise<boolean> {
    const existing = await getDb().messages.get(messageId)
    if (!existing || !(await deleteStoredMessage(messageId))) return false
    void emitMessageEvent("deleted", {
      sessionId: existing.sessionId,
      messageId,
    })
    return true
  },
}
