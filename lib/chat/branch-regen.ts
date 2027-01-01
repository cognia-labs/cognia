import type { UIMessage } from "ai"
import { replyOwnerOf } from "@/lib/chat/branch-visibility"

/**
 * Non-destructive regenerate support, shared by direct chat and team chat.
 *
 * Regenerating a turn keeps the prior assistant replies as *branches*: every
 * assistant message after the user anchor is stamped with a `branchGroupId` +
 * `branchIndex`, and `selectVisibleMessages` (stores/chat) then shows exactly
 * one message per group with a BranchNavigator to flip between siblings.
 *
 * Direct chat uses a single group per anchor (one reply per turn). A team
 * turn produces N replies — one (or more, e.g. supervisor rounds) per member
 * — so team groups are keyed per `(anchor, senderId, occurrence)` via
 * {@link teamBranchGroupId}; otherwise the one-visible-per-group rule would
 * collapse the whole team turn into a single bubble.
 */

interface BranchMeta {
  branchGroupId?: string
  branchIndex?: number
  branchOwnerId?: string
  [key: string]: unknown
}

export interface TagBranchSiblingsResult {
  /** The whole history, with the anchor's replies tagged. */
  merged: UIMessage[]
  /** Per group: the branchIndex the NEXT (regenerated) reply should take. */
  nextIndexByGroup: Map<string, number>
}

/**
 * Stamp the replies under the question at `anchorIdx` with branch metadata.
 * Prior tags are preserved (only missing fields are filled in).
 *
 * A reply is an assistant row that belongs to this question: it hangs where the
 * question's replies hang, and no later question of the same path comes before
 * it. Everything else keeps its place and its row, because nothing the turn
 * writes replaces it: a compaction marker, a finished video's card, a command's
 * result, and every row of another version of an earlier question.
 *
 * `groupIdOf` maps a sibling to its branch group and may be stateful (team
 * chat closes over a per-member occurrence counter).
 */
export function tagBranchSiblings(
  messages: readonly UIMessage[],
  anchorIdx: number,
  groupIdOf: (m: UIMessage) => string
): TagBranchSiblingsResult {
  const anchor = messages[anchorIdx]
  const owner = anchor ? replyOwnerOf(anchor) : undefined
  const nextIndexByGroup = new Map<string, number>()
  let answered = false

  const merged = messages.map((m, i) => {
    if (i <= anchorIdx || answered) return m
    const meta = ((m as { metadata?: BranchMeta }).metadata ?? {}) as BranchMeta
    if (meta.branchOwnerId !== owner) return m
    if (m.role === "user") {
      answered = true
      return m
    }
    if (m.role !== "assistant") return m
    const group = typeof meta.branchGroupId === "string" ? meta.branchGroupId : groupIdOf(m)
    const fallbackIndex = nextIndexByGroup.get(group) ?? 0
    const index = typeof meta.branchIndex === "number" ? meta.branchIndex : fallbackIndex
    nextIndexByGroup.set(group, Math.max(fallbackIndex, index + 1))
    return {
      ...m,
      metadata: { ...meta, branchGroupId: group, branchIndex: index },
    } as UIMessage
  })

  return { merged, nextIndexByGroup }
}

/**
 * Branch-group key for one member's k-th reply within a regenerated team
 * turn. Each distinct message position after the anchor gets its own group so
 * supervisor multi-round turns don't hide their earlier round.
 */
export function teamBranchGroupId(anchorId: string, senderId: string, occurrence: number): string {
  return `${anchorId}::${senderId}::${occurrence}`
}

/** Branch-group key for the variants of an edited user message. */
export function editBranchGroupId(originalMessageId: string): string {
  return `edit::${originalMessageId}`
}

export interface TagEditSiblingResult {
  /** The full history with the original tagged and its tail re-parented. */
  merged: UIMessage[]
  /** Group the original and its replacement share. */
  groupId: string
  /** `branchIndex` the replacement should take. */
  nextIndex: number
  /** What the original hangs off, which its replacement hangs off too. */
  ownerId: string | undefined
}

/**
 * Turn an in-place edit of a user message into a non-destructive branch.
 *
 * Editing used to delete from the edited message on — the original
 * question and every reply under it were deleted from Dexie outright, so
 * "reword the question" was an irreversible way to lose the thread. Regenerate
 * already kept its alternatives; this brings editing in line.
 *
 * Two stamps do it:
 *   • the original user message joins a sibling group, so the replacement can
 *     be flipped between via the BranchNavigator;
 *   • what follows it on its own path is stamped `branchOwnerId = <original
 *     id>`, so `visibleThread` hides that tail whenever the original is not the
 *     selected sibling.
 *
 * The same path means the same owner. A later row with another owner hangs off
 * another fork (a nested edit, or a different version of an earlier question),
 * and a row of this group is an alternative to the original. Neither is its
 * tail.
 */
export function tagEditSibling(
  messages: readonly UIMessage[],
  editedIdx: number
): TagEditSiblingResult {
  const original = messages[editedIdx]
  const meta = ((original as { metadata?: BranchMeta }).metadata ?? {}) as BranchMeta
  const groupId =
    typeof meta.branchGroupId === "string" ? meta.branchGroupId : editBranchGroupId(original.id)

  // Highest index already used in this group — a message may be edited many
  // times, and each variant needs its own slot.
  let maxIndex = -1
  for (const m of messages) {
    const mm = ((m as { metadata?: BranchMeta }).metadata ?? {}) as BranchMeta
    if (mm.branchGroupId === groupId) maxIndex = Math.max(maxIndex, mm.branchIndex ?? 0)
  }
  const originalIndex =
    typeof meta.branchIndex === "number" ? meta.branchIndex : Math.max(maxIndex, 0)

  const merged = messages.map((m, i) => {
    if (i < editedIdx) return m
    const mm = ((m as { metadata?: BranchMeta }).metadata ?? {}) as BranchMeta
    if (i === editedIdx) {
      return {
        ...m,
        metadata: { ...mm, branchGroupId: groupId, branchIndex: originalIndex },
      } as UIMessage
    }
    if (mm.branchOwnerId !== meta.branchOwnerId || mm.branchGroupId === groupId) return m
    return { ...m, metadata: { ...mm, branchOwnerId: original.id } } as UIMessage
  })

  return {
    merged,
    groupId,
    nextIndex: Math.max(maxIndex, originalIndex) + 1,
    ownerId: meta.branchOwnerId,
  }
}

/** senderId a team assistant message was stamped with, or "assistant". */
export function senderIdOf(m: UIMessage): string {
  const meta = (m as { metadata?: Record<string, unknown> }).metadata
  return typeof meta?.senderId === "string" ? meta.senderId : "assistant"
}
