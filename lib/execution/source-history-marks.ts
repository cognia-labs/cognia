/**
 * Whose content a conversation's stored history carries, for the text derived
 * from it: its title, its seed, a report about it.
 *
 * Answering that means reading every message and run of the conversation, and
 * a list asks it for every row. What the answer needs of a history is small, so
 * it is kept per conversation and read again only when that history changed.
 * The change clocks of `messages` and `executionRuns` say so: every write takes
 * the next revision in its own transaction, whoever made it. A deletion takes
 * none, so the number of rows is compared too.
 */
import type { ChatSession } from "@cognia/agent-config-types"
import {
  mergePersonalMarks,
  type PersonalMarkV1,
} from "@cognia/plugin-contract/types/execution/acting-identity"
import Dexie from "dexie"
import type { getDb } from "@/lib/db/schema"
import { personalMarkContextForSession } from "./personal-marks"

type Db = ReturnType<typeof getDb>

export interface SourceHistoryMarks {
  /** The marks its messages and runs carry themselves. */
  explicit: PersonalMarkV1[]
  /**
   * When the earliest message without a mark of its own was written. Such a
   * message counts as its bound person's where the conversation has one, which
   * is for the reader of this to decide: the binding is not part of the history.
   */
  unmarkedSince?: number
}

/** The reads of one projection. Conversations that share a source read it once. */
export interface SourceHistoryReads {
  readonly db: Db
  session(id: string): Promise<ChatSession | undefined>
  context(session: ChatSession | undefined): ReturnType<typeof personalMarkContextForSession>
  history(sessionId: string): Promise<SourceHistoryMarks>
}

interface KeptHistory {
  marks: SourceHistoryMarks
  messages: number
  runs: number
}

interface HistoryClocks {
  messages: number
  runs: number
}

interface KeptHistories {
  clocks: HistoryClocks
  sessions: Map<string, KeptHistory>
}

/** Past this many changed rows, finding whose they are costs more than reading again. */
const MAX_CHANGED_ROWS = 500

const keptByDb = new WeakMap<Db, KeptHistories>()

/** Bring what is kept up to the clocks as they are now, and return those. */
async function dropChangedHistories(db: Db, kept: KeptHistories): Promise<HistoryClocks> {
  const [messages, runs] = await Promise.all([
    db.messageSyncClock.get("singleton"),
    db.messageSyncClock.get("executionRuns"),
  ])
  const now: HistoryClocks = { messages: messages?.revision ?? 0, runs: runs?.revision ?? 0 }
  const seen = kept.clocks
  if (kept.sessions.size > 0) {
    // A clock that went back is another history under the same database.
    let known = now.messages >= seen.messages && now.runs >= seen.runs
    for (const [table, since, until] of [
      [db.messages, seen.messages, now.messages],
      [db.executionRuns, seen.runs, now.runs],
    ] as const) {
      if (!known || until === since) continue
      const changed: Array<{ sessionId?: string }> = await table
        .where("[syncRevision+id]")
        .above([since, Dexie.maxKey])
        .limit(MAX_CHANGED_ROWS + 1)
        .toArray()
      if (changed.length > MAX_CHANGED_ROWS) known = false
      for (const { sessionId } of changed) if (sessionId) kept.sessions.delete(sessionId)
    }
    if (!known) kept.sessions.clear()
  }
  // Another read may have moved on while this one was looking.
  if (kept.clocks === seen) kept.clocks = now
  return now
}

const sessionRows = (db: Db, table: "messages" | "executionRuns", sessionId: string) =>
  db.table(table).where("sessionId").equals(sessionId)

async function readHistory(db: Db, sessionId: string): Promise<KeptHistory> {
  const [stored, runs] = await Promise.all([
    db.messages.where("sessionId").equals(sessionId).toArray(),
    db.executionRuns.where("sessionId").equals(sessionId).toArray(),
  ])
  let unmarkedSince: number | undefined
  const explicit = runs.map((run) => run.personalMarks ?? [])
  for (const message of stored) {
    const metadata = message.metadata as
      { personalMarks?: PersonalMarkV1[]; personalMarkVersion?: unknown } | undefined
    if (metadata?.personalMarks?.length) explicit.push(metadata.personalMarks)
    else if (metadata?.personalMarkVersion !== 1)
      unmarkedSince = Math.min(unmarkedSince ?? Infinity, message.createdAt ?? 0)
  }
  return {
    marks: {
      explicit: mergePersonalMarks(...explicit),
      ...(unmarkedSince === undefined ? {} : { unmarkedSince }),
    },
    messages: stored.length,
    runs: runs.length,
  }
}

/**
 * Open the reads of one projection. `sessions` are rows the caller has just
 * read, so they are not looked up again.
 */
export async function openSourceHistoryReads(
  db: Db,
  sessions: readonly ChatSession[] = []
): Promise<SourceHistoryReads> {
  let kept = keptByDb.get(db)
  if (!kept) keptByDb.set(db, (kept = { clocks: { messages: 0, runs: 0 }, sessions: new Map() }))
  const store = kept
  const clocks = await dropChangedHistories(db, store)
  const isCurrent = () =>
    store.clocks.messages === clocks.messages && store.clocks.runs === clocks.runs

  const once = <T>(read: (key: string) => Promise<T>) => {
    const reads = new Map<string, Promise<T>>()
    return (key: string) => {
      let pending = reads.get(key)
      if (!pending) reads.set(key, (pending = read(key)))
      return pending
    }
  }
  const given = new Map(sessions.map((session) => [session.id, session]))
  const contexts = new Map<string, ReturnType<typeof personalMarkContextForSession>>()

  return {
    db,
    session: once(async (id) => given.get(id) ?? (await db.sessions.get(id))),
    context(session) {
      const binding = session?.platformBinding
      const key = binding ? JSON.stringify([binding.platform, binding.adapterId]) : ""
      let context = contexts.get(key)
      if (!context) contexts.set(key, (context = personalMarkContextForSession(db, session)))
      return context
    },
    history: once(async (sessionId) => {
      const known = store.sessions.get(sessionId)
      if (known) {
        const [messages, runs] = await Promise.all([
          sessionRows(db, "messages", sessionId).count(),
          sessionRows(db, "executionRuns", sessionId).count(),
        ])
        if (messages === known.messages && runs === known.runs) return known.marks
      }
      const read = await readHistory(db, sessionId)
      // Kept only under the clocks it was read after. Had they moved on, the
      // change that moved them was looked for before this was here to drop.
      if (isCurrent()) store.sessions.set(sessionId, read)
      return read.marks
    }),
  }
}
