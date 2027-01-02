/**
 * How far each learner has got in a conversation (Dexie `learningProgress`),
 * and the job that takes it further (ADR-0283).
 *
 * A learner reads the messages after its position and nothing before it. The
 * position moves only once what they taught is saved, or once they are known
 * to teach nothing, so a failed model call leaves them for the next attempt.
 */

import Dexie from "dexie"
import type { UIMessage } from "ai"
import type { MemoryJob } from "@cognia/memory/types"
import { enqueueMemoryJob, type MemoryJobDraft } from "./memory-governance"
import { listRecentMessages, rowToUIMessage } from "./messages"
import { getDb } from "./schema"
import { uniqueIndexKeys } from "./unique-keys"

/**
 * One position per learner: each reads the conversation at its own time and
 * can fail on its own. `facts` runs after every turn, `episodes` once the
 * conversation goes quiet, `project` as its windows fill.
 */
export const LEARNING_KINDS = ["facts", "episodes", "project"] as const
export type LearningKind = (typeof LEARNING_KINDS)[number]

export interface LearningPosition {
  /** The last message handled. Null when the position is only a point in time. */
  lastMessageId: string | null
  /** When it was sent. Finds the nearest message still there once it is gone. */
  lastMessageAt: number
}

export interface LearningProgressRow extends LearningPosition {
  sessionId: string
  kind: LearningKind
  updatedAt: number
}

export async function listLearningProgress(
  sessionId: string
): Promise<Partial<Record<LearningKind, LearningProgressRow>>> {
  const rows = await getDb().learningProgress.where("sessionId").equals(sessionId).toArray()
  return Object.fromEntries(rows.map((row) => [row.kind, row]))
}

export async function getLearningProgress(
  sessionId: string,
  kind: LearningKind
): Promise<LearningProgressRow | undefined> {
  return getDb().learningProgress.get([sessionId, kind])
}

/** Where a learner starts in a conversation it has never read. Keeps an existing position. */
export async function startLearningProgress(
  sessionId: string,
  kind: LearningKind,
  position: LearningPosition,
  now: number = Date.now()
): Promise<void> {
  const table = getDb().learningProgress
  await getDb().transaction("rw", table, async () => {
    if (await table.get([sessionId, kind])) return
    await table.add({ sessionId, kind, ...position, updatedAt: now })
  })
}

/**
 * Move a learner past `message`. Never back, so a late job cannot undo a later
 * one. Call it inside the transaction that saves what the messages taught.
 */
export async function moveLearningProgress(
  sessionId: string,
  kind: LearningKind,
  message: { id: string; createdAt: number },
  now: number = Date.now()
): Promise<void> {
  const table = getDb().learningProgress
  await getDb().transaction("rw", table, async () => {
    const current = await table.get([sessionId, kind])
    if (current && current.lastMessageAt > message.createdAt) return
    await table.put({
      sessionId,
      kind,
      lastMessageId: message.id,
      lastMessageAt: message.createdAt,
      updatedAt: now,
    })
  })
}

/** Messages kept in front of a position: context for the window, and room to step back an answer. */
const LEAD_MESSAGES = 6
/** Enough to hold the last question and its answers when there is no position yet. */
const FIRST_READ_MESSAGES = 50

/**
 * The end of a conversation from just before `position`, oldest first. Without
 * a position, its most recent messages.
 */
export async function readLearningTail(
  sessionId: string,
  position: LearningPosition | undefined
): Promise<UIMessage[]> {
  if (!position) return listRecentMessages(sessionId, FIRST_READ_MESSAGES)
  const messages = getDb().messages.where("[sessionId+createdAt]")
  const [lead, rest] = await Promise.all([
    messages
      .between([sessionId, Dexie.minKey], [sessionId, position.lastMessageAt], true, false)
      .reverse()
      .limit(LEAD_MESSAGES)
      .toArray(),
    getDb()
      .messages.where("[sessionId+createdAt]")
      .between([sessionId, position.lastMessageAt], [sessionId, Dexie.maxKey])
      .toArray(),
  ])
  return [...lead.reverse(), ...rest].map(rowToUIMessage)
}

/** Whether `job`, still waiting, reads the same stretch `draft` continues. */
function continuesJob(job: MemoryJob, draft: MemoryJobDraft): boolean {
  if (job.kind !== draft.kind || job.runId || job.retryOfJobId) return false
  if (job.status !== "queued" && job.status !== "retry_wait") return false
  // Queued work is never rebound: a conversation that moved keeps the job that
  // names its old home, which then refuses to run.
  if (job.projectId !== draft.projectId || job.characterId !== draft.characterId) return false
  // Mining windows are cut at fixed points, so several wait side by side. The
  // other learners read everything after their position, so one job is enough.
  return (
    draft.kind !== "project-mining" ||
    job.checkpoint?.firstMessageId === draft.checkpoint?.firstMessageId
  )
}

/**
 * Queue a learner's next job to run at `dueAt`, or move the end of the one
 * already waiting. A running job keeps its window: what came later is the next
 * job's.
 */
export async function enqueueLearningJob(
  draft: MemoryJobDraft & { sessionId: string },
  dueAt: number
): Promise<MemoryJob> {
  const jobs = getDb().memoryJobs
  return getDb().transaction("rw", jobs, async () => {
    const waiting = (await jobs.where("sessionId").equals(draft.sessionId).toArray()).find((job) =>
      continuesJob(job, draft)
    )
    if (!waiting) {
      return enqueueMemoryJob({ ...draft, nextAttemptAt: dueAt }, { reuseCompleted: true })
    }
    const extended: MemoryJob = {
      ...waiting,
      ...draft,
      // A retry keeps the wait its failure earned.
      ...(waiting.status === "queued" ? { nextAttemptAt: dueAt } : {}),
    }
    await jobs.put(extended)
    return extended
  })
}

/** Drop the positions of conversations that are gone. */
export async function pruneLearningProgress(db = getDb()): Promise<number> {
  return db.transaction("rw", db.learningProgress, db.sessions, async () => {
    const sessionIds = (await uniqueIndexKeys(db.learningProgress.orderBy("sessionId"))) as string[]
    if (!sessionIds.length) return 0
    const alive = new Set(await db.sessions.where("id").anyOf(sessionIds).primaryKeys())
    return db.learningProgress
      .where("sessionId")
      .anyOf(sessionIds.filter((id) => !alive.has(id)))
      .delete()
  })
}
