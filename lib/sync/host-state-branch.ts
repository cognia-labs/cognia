/**
 * The Host side of `message.enqueue.branch` (`HostStateMessageBranch`): a
 * paired device regenerates or edits a turn with the desktop's branch
 * semantics (`lib/chat/branch-regen.ts`), so nothing it replaces is deleted.
 *
 * Pure over the session's stored rows. The HostState store checks and writes
 * the branch in its commit transaction; the dispatcher reads the same rows
 * again to arm the reply (`lib/chat/branch-arming.ts`), which survives a Host
 * restart between the two because nothing here lives in memory.
 */

import type { UIMessage } from "ai"
import type { StoredMessage } from "@cognia/agent-config-types"
import type { HostStateMessageBranch } from "@cognia/agent-config-types/host-state"
import { tagBranchSiblings, tagEditSibling } from "@/lib/chat/branch-regen"
import { picksShowing, replyOwnerOf, visibleThread } from "@/lib/chat/branch-visibility"
import type { BranchReplyArm } from "@/lib/chat/branch-arming"
import { markTurnAdmission } from "@/lib/chat/turn-admission"

export interface BranchIntent {
  messageId: string
  branch: HostStateMessageBranch
}

export interface BranchRejection {
  code: string
  message: string
}

interface BranchMeta {
  branchGroupId?: unknown
  branchIndex?: unknown
}

function metaOf(row: StoredMessage): BranchMeta {
  return (row.metadata ?? {}) as BranchMeta
}

function asMessages(rows: readonly StoredMessage[]): UIMessage[] {
  return rows as unknown as UIMessage[]
}

function asRows(messages: readonly UIMessage[]): StoredMessage[] {
  return messages as unknown as StoredMessage[]
}

/**
 * The last question of the version of the thread `messageId` is on. The Host
 * may be showing another version, which has nothing to say about this one.
 */
function lastQuestionBeside(
  rows: readonly StoredMessage[],
  picks: Record<string, string>,
  messageId: string
): StoredMessage | undefined {
  return visibleThread(rows, picksShowing(rows, picks, messageId)).findLast(
    (row) => row.role === "user"
  )
}

/**
 * Why the Host cannot take this branch, or `null`. `rows` are the session's
 * messages in `createdAt` order, `picks` the versions the Host shows.
 */
export function hostStateBranchRejection(
  rows: readonly StoredMessage[],
  picks: Record<string, string>,
  intent: BranchIntent
): BranchRejection | null {
  if (intent.branch.kind === "regenerate") {
    const anchor = lastQuestionBeside(rows, picks, intent.messageId)
    if (!anchor) {
      return { code: "host_state_message_not_found", message: "There is no turn to regenerate." }
    }
    // Another device sent a turn since, or the turn was deleted: regenerating
    // would answer a question that is no longer the last one.
    return anchor.id === intent.messageId
      ? null
      : {
          code: "host_state_regenerate_anchor_moved",
          message: "The conversation moved on since this was pressed.",
        }
  }
  const editsMessageId = intent.branch.editsMessageId
  const original = rows.find((row) => row.id === editsMessageId)
  if (!original || original.role !== "user") {
    return { code: "host_state_message_not_found", message: "The edited message was not found." }
  }
  return null
}

export interface RegenerateBranchPlan {
  /** Rows whose metadata changed: the anchor and the replies under it. */
  upserts: StoredMessage[]
  groupId: string
  /** The Host's picks, turned to the version regenerated and its new reply. */
  picks: Record<string, string>
}

/**
 * Make every reply under the anchor a sibling of the one the turn will add.
 * The anchor's failure or wait mark goes: re-running the turn is its retry.
 */
export function planRegenerateBranch(
  rows: readonly StoredMessage[],
  picks: Record<string, string>,
  anchorId: string
): RegenerateBranchPlan | null {
  const anchorIndex = rows.findIndex((row) => row.id === anchorId)
  if (anchorIndex < 0 || lastQuestionBeside(rows, picks, anchorId)?.id !== anchorId) return null
  const { merged } = tagBranchSiblings(asMessages(rows), anchorIndex, () => anchorId)
  const marked = asRows(markTurnAdmission(merged, anchorId, null))
  return {
    upserts: marked.filter((row, index) => !sameMetadata(rows[index], row)),
    groupId: anchorId,
    picks: withoutGroup(picksShowing(rows, picks, anchorId), anchorId),
  }
}

export interface EditBranchPlan {
  /** The original, now a sibling, and the replies it keeps. */
  upserts: StoredMessage[]
  groupId: string
  /** The `branchIndex` the replacement takes. */
  index: number
  /** What the original hangs off, which its replacement hangs off too. */
  ownerId?: string
  /** The Host's picks, turned to the version edited and its replacement. */
  picks: Record<string, string>
}

/** With no pick, a group shows its newest sibling: the one a branch just added. */
function withoutGroup(picks: Record<string, string>, groupId: string): Record<string, string> {
  const { [groupId]: _picked, ...rest } = picks
  return rest
}

/** Make the original a sibling of its replacement and hang its replies off it. */
export function planEditBranch(
  rows: readonly StoredMessage[],
  picks: Record<string, string>,
  editsMessageId: string
): EditBranchPlan | null {
  const editedIndex = rows.findIndex((row) => row.id === editsMessageId)
  if (editedIndex < 0 || rows[editedIndex].role !== "user") return null
  const { merged, groupId, nextIndex, ownerId } = tagEditSibling(asMessages(rows), editedIndex)
  const tagged = asRows(merged)
  return {
    upserts: tagged.filter((row, index) => !sameMetadata(rows[index], row)),
    groupId,
    index: nextIndex,
    ...(ownerId !== undefined ? { ownerId } : {}),
    picks: withoutGroup(picksShowing(rows, picks, editsMessageId), groupId),
  }
}

function sameMetadata(left: StoredMessage, right: StoredMessage): boolean {
  return JSON.stringify(left.metadata ?? {}) === JSON.stringify(right.metadata ?? {})
}

/**
 * What the reply to `messageId` must be stamped with, read from rows the store
 * already branched. Every reply hangs where its question's replies hang; a
 * regenerate's takes the group's next slot too.
 */
export function hostStateBranchReplyArm(
  rows: readonly StoredMessage[],
  { messageId, branch }: { messageId: string; branch?: HostStateMessageBranch }
): Omit<BranchReplyArm, "turnId"> {
  const question = rows.find((row) => row.id === messageId)
  const owner = question ? replyOwnerOf(question) : undefined
  const owned = owner !== undefined ? { owner } : {}
  if (branch?.kind !== "regenerate") return owned
  let next = 0
  for (const row of rows) {
    const meta = metaOf(row)
    if (meta.branchGroupId !== messageId) continue
    const index = typeof meta.branchIndex === "number" ? meta.branchIndex : 0
    next = Math.max(next, index + 1)
  }
  return { tag: { groupId: messageId, index: next }, ...owned }
}
