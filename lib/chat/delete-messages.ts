/**
 * Deleting messages where the conversation lives.
 *
 * On this device's own conversations that is the local database. A paired
 * client holds a copy of its Host's: a delete made only here would come back
 * with the next sync, so the Host goes first and only what it confirmed is
 * deleted here.
 */

import { deleteMessage } from "@/lib/ai/agent/execution/sidecar-client"
import type { MessageRemovalPlan } from "@/lib/chat/thread-removal"
import {
  deleteStoredMessage,
  deleteStoredMessages,
  readThreadTruncation,
  truncateThread,
  type ThreadTruncation,
} from "@/lib/db/messages"
import { isPairedWorkspaceClient } from "@/lib/workspace/project-writes"

export type ThreadDeletion =
  | ThreadTruncation
  /** The Host stopped answering. `ids` are gone everywhere; `left` messages are still there. */
  | { status: "partial"; ids: string[]; left: number; error: unknown }

/** The Host does not hold the row, so there is nothing left to delete there. */
function isGone(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "SESSION_NOT_FOUND"
}

/**
 * One request per message, newest first: wherever it stops, what is left is the
 * conversation as it was up to that point.
 */
async function deleteOnHost(
  sessionId: string,
  ids: readonly string[]
): Promise<{ deleted: string[]; error?: unknown }> {
  if (!isPairedWorkspaceClient()) return { deleted: [...ids] }
  const deleted: string[] = []
  for (const id of ids.toReversed()) {
    try {
      await deleteMessage(sessionId, id)
    } catch (error) {
      if (!isGone(error)) return { deleted, error }
    }
    deleted.push(id)
  }
  return { deleted }
}

/**
 * Delete one message. Throws with nothing deleted here when the Host did not do
 * it, or when this device could not.
 */
export async function deleteOneMessage(
  sessionId: string,
  messageId: string
): Promise<MessageRemovalPlan> {
  const { error } = await deleteOnHost(sessionId, [messageId])
  if (error !== undefined) throw error
  return (await deleteStoredMessage(messageId)) ?? { ids: [messageId], adopt: [] }
}

/**
 * Delete from `anchorId` to the end of the thread shown, when that is still
 * exactly `reviewedIds`.
 */
export async function deleteThreadFrom(input: {
  sessionId: string
  anchorId: string
  /** The versions the person is looking at. */
  picks: Record<string, string>
  reviewedIds: readonly string[]
}): Promise<ThreadDeletion> {
  const { sessionId, anchorId, picks, reviewedIds } = input
  if (!isPairedWorkspaceClient()) return truncateThread(sessionId, anchorId, picks, reviewedIds)
  const plan = await readThreadTruncation(sessionId, anchorId, picks)
  if (!plan) return { status: "missing" }
  if (plan.ids.join() !== reviewedIds.join()) return { status: "changed", plan }
  const { deleted, error } = await deleteOnHost(sessionId, plan.ids)
  await deleteStoredMessages(sessionId, deleted)
  return error === undefined
    ? { status: "deleted", ids: deleted }
    : { status: "partial", ids: deleted, left: plan.ids.length - deleted.length, error }
}
