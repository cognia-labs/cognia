/**
 * "What referenced this?" — the read side of `lib/db/mention-links.ts`.
 *
 * Grouped by conversation rather than returned flat, because that is the shape
 * of the answer people want: not "seventeen turns cited this memory" but "three
 * conversations did, and here is the first turn in each". The message id is
 * kept so the row can land on the exact turn via `jumpToSessionMessage`.
 *
 * Address a record the way its `ContextRef` does. A `@memory:` pick records
 * `{ kind: "entity", id: "memory:mem_1" }`, so an entity is addressed by
 * `entityBacklinkTarget("memory", "mem_1")` and a file by its relPath — the
 * helpers below are the only place that composition is spelled, so a caller
 * cannot half-remember it.
 */

import type { EntitySelectionKind } from "@cognia/plugin-contract/types/artifact/artifact"
import type { ContextRefKind } from "./types"

export interface BacklinkTarget {
  refKind: ContextRefKind
  refId: string
}

/** The five first-party record kinds all share the `entity` ref kind. */
export function entityBacklinkTarget(
  entityKind: EntitySelectionKind,
  recordId: string
): BacklinkTarget {
  return { refKind: "entity", refId: `${entityKind}:${recordId}` }
}

/** A conversation referenced as a whole (`@chat:`). */
export function sessionBacklinkTarget(sessionId: string): BacklinkTarget {
  return entityBacklinkTarget("session", sessionId)
}

export interface BacklinkGroup {
  sessionId: string
  /** Conversation title at read time, or the id when it has none. */
  sessionTitle: string
  /** Newest citing message in this conversation — where a jump lands. */
  messageId: string
  /** That message's timestamp; the list is ordered by it. */
  createdAt: number
  /** Turns in this conversation that cited the record. */
  count: number
}

export interface BacklinkSummary {
  /** Conversations that cited the record, newest citation first, at most the limit asked for. */
  groups: BacklinkGroup[]
  /** Every conversation that cited the record — what a count says, however many are listed. */
  conversations: number
  /** Total citing turns across all conversations. */
  total: number
}

export const EMPTY_BACKLINKS: BacklinkSummary = { groups: [], conversations: 0, total: 0 }

/**
 * Conversations citing one record.
 *
 * Excludes `excludeSessionId`, which is how the chat header avoids telling a
 * conversation that it references itself — a `@msg:` pick pointed at an earlier
 * turn of the same chat is a real citation, but it is not a BACKLINK in the
 * sense the badge means ("who else reached for this").
 *
 * Every citing row is read, then excluded and grouped, and only then is the
 * list cut to `limit` conversations. Cutting the rows first made the counts
 * describe whatever the newest 50 turns happened to be: one busy conversation
 * hid every other, and excluding the current one could leave "nothing" while
 * another conversation still cited the record.
 */
export async function loadBacklinks(
  target: BacklinkTarget,
  { excludeSessionId, limit = 50 }: { excludeSessionId?: string; limit?: number } = {}
): Promise<BacklinkSummary> {
  const { listMentionLinksFor } = await import("@/lib/db/mention-links")
  const { getDb } = await import("@/lib/db/schema")
  const rows = (await listMentionLinksFor(target.refKind, target.refId)).filter(
    (row) => row.sessionId !== excludeSessionId
  )
  if (rows.length === 0) return EMPTY_BACKLINKS

  // Rows arrive newest-first, so the first row per session is both the newest
  // citation and the one a jump should land on.
  const bySession = new Map<string, BacklinkGroup>()
  for (const row of rows) {
    const existing = bySession.get(row.sessionId)
    if (existing) {
      existing.count++
      continue
    }
    bySession.set(row.sessionId, {
      sessionId: row.sessionId,
      sessionTitle: row.sessionId,
      messageId: row.messageId,
      createdAt: row.createdAt,
      count: 1,
    })
  }

  const groups = [...bySession.values()]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, Math.max(0, limit))
  // One `bulkGet` for the titles of the listed groups rather than a read per
  // group — the same rule `lib/chat/search/engine.ts` follows for its hit
  // sessions.
  const sessions = await getDb().sessions.bulkGet(groups.map((group) => group.sessionId))
  for (const [index, session] of sessions.entries()) {
    // A citing session that no longer exists keeps its row: the count is still
    // true, and dropping it would silently under-report.
    if (session?.title) groups[index]!.sessionTitle = session.title
  }

  return { groups, conversations: bySession.size, total: rows.length }
}

/** A message of this conversation that other conversations cited. */
export interface CitedMessage {
  /** The cited message's id in this conversation. */
  messageId: string
  /** How the list names it: its speaker and the start of what it says. */
  title: string
  /** The conversations citing it, grouped as {@link loadBacklinks} groups them. */
  citedBy: BacklinkSummary
}

export interface MessageBacklinkSummary {
  /** Cited messages, newest citation first, at most the limit asked for. */
  messages: CitedMessage[]
  /** Every message of the conversation cited elsewhere. */
  cited: number
  /** Distinct turns elsewhere that cited any of them: a turn citing three counts once. */
  turns: number
  /** Distinct conversations those turns are in. */
  conversations: number
}

export const EMPTY_MESSAGE_BACKLINKS: MessageBacklinkSummary = {
  messages: [],
  cited: 0,
  turns: 0,
  conversations: 0,
}

/** The entity kinds whose ids name one message: `<kind>:<sessionId>#<messageId>`. */
const MESSAGE_KEYED_KINDS = ["message", "prompt"] as const

/** The message a `result:<messageId>:<part>` citation points into. */
function resultMessageId(refId: string): string | null {
  const id = refId.slice("result:".length)
  const at = id.lastIndexOf(":")
  return at > 0 ? id.slice(0, at) : null
}

/**
 * The messages of one conversation that other conversations cited, one by one.
 *
 * The header's conversation chip counts `@chat:` picks of the whole
 * conversation; a message picked with `@msg:`, its typed words with `@prompt:`
 * or one of its tool results with `^` is cited under its own key, so the
 * conversation it lives in showed none of it. Every such key is read here: the
 * `message` and `prompt` keys by their `<sessionId>#` prefix on the backlink
 * index, the `result` keys (which name only their message) by the conversation
 * their message is in.
 *
 * A turn that cited one message both whole and by its typed words cited it
 * once, and a turn that cited three messages of this conversation is one turn,
 * so citing turns are counted by message id, never by row. Citations from this
 * conversation itself are left out, as the conversation chip leaves them out.
 */
export async function loadMessageBacklinks(
  sessionId: string,
  { limit = 20 }: { limit?: number } = {}
): Promise<MessageBacklinkSummary> {
  const [{ getDb }, { MESSAGE_REF_SEPARATOR }, { messageMemberTitle }] = await Promise.all([
    import("@/lib/db/schema"),
    import("./message-reference"),
    import("@/lib/chat/selection/message-excerpt"),
  ])
  const db = getDb()
  const index = () => db.mentionLinks.where("[refKind+refId]")
  const range = (prefix: string) =>
    index()
      .between(["entity", prefix], ["entity", `${prefix}￿`], true, true)
      .toArray()

  const [keyed, results] = await Promise.all([
    Promise.all(
      MESSAGE_KEYED_KINDS.map((kind) => range(`${kind}:${sessionId}${MESSAGE_REF_SEPARATOR}`))
    ),
    range("result:"),
  ])

  // The cited message of each row, by kind.
  const cited: { row: (typeof results)[number]; messageId: string }[] = []
  for (const row of keyed.flat()) {
    const at = row.refId.indexOf(MESSAGE_REF_SEPARATOR)
    if (at >= 0) cited.push({ row, messageId: row.refId.slice(at + MESSAGE_REF_SEPARATOR.length) })
  }
  const resultTargets = new Map<string, (typeof results)[number][]>()
  for (const row of results) {
    const messageId = resultMessageId(row.refId)
    if (!messageId) continue
    const rows = resultTargets.get(messageId) ?? []
    rows.push(row)
    resultTargets.set(messageId, rows)
  }
  const resultIds = [...resultTargets.keys()]
  const resultOwners = await db.messages.bulkGet(resultIds)
  for (const [position, owner] of resultOwners.entries()) {
    if (owner?.sessionId !== sessionId) continue
    const messageId = resultIds[position]!
    for (const row of resultTargets.get(messageId)!) cited.push({ row, messageId })
  }

  // Newest citation first, so the first row per group is the one a jump lands on.
  const elsewhere = cited
    .filter(({ row }) => row.sessionId !== sessionId)
    .sort((a, b) => b.row.createdAt - a.row.createdAt)
  if (elsewhere.length === 0) return EMPTY_MESSAGE_BACKLINKS

  interface Citing {
    newestAt: number
    bySession: Map<string, BacklinkGroup & { turns: Set<string> }>
    turns: Set<string>
  }
  const byMessage = new Map<string, Citing>()
  const turns = new Set<string>()
  const conversations = new Set<string>()
  for (const { row, messageId } of elsewhere) {
    turns.add(row.messageId)
    conversations.add(row.sessionId)
    let entry = byMessage.get(messageId)
    if (!entry) {
      entry = { newestAt: row.createdAt, bySession: new Map(), turns: new Set() }
      byMessage.set(messageId, entry)
    }
    entry.turns.add(row.messageId)
    const group = entry.bySession.get(row.sessionId)
    if (group) {
      group.turns.add(row.messageId)
      group.count = group.turns.size
      continue
    }
    entry.bySession.set(row.sessionId, {
      sessionId: row.sessionId,
      sessionTitle: row.sessionId,
      messageId: row.messageId,
      createdAt: row.createdAt,
      count: 1,
      turns: new Set([row.messageId]),
    })
  }

  const listed = [...byMessage.entries()]
    .sort((a, b) => b[1].newestAt - a[1].newestAt)
    .slice(0, Math.max(0, limit))
  const citingSessionIds = [...new Set(listed.flatMap(([, entry]) => [...entry.bySession.keys()]))]
  const [rows, sessions] = await Promise.all([
    db.messages.bulkGet(listed.map(([messageId]) => messageId)),
    db.sessions.bulkGet(citingSessionIds),
  ])
  const titles = new Map<string, string>()
  for (const [position, session] of sessions.entries()) {
    if (session?.title) titles.set(citingSessionIds[position]!, session.title)
  }

  const messages = listed.map(([messageId, entry], position): CitedMessage => {
    const groups = [...entry.bySession.values()].map(({ turns: _turns, ...group }) => ({
      ...group,
      sessionTitle: titles.get(group.sessionId) ?? group.sessionTitle,
    }))
    return {
      messageId,
      title: messageMemberTitle(
        (rows[position] as Parameters<typeof messageMemberTitle>[0]) ?? null,
        messageId
      ),
      citedBy: { groups, conversations: groups.length, total: entry.turns.size },
    }
  })
  return {
    messages,
    cited: byMessage.size,
    turns: turns.size,
    conversations: conversations.size,
  }
}
