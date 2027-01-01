/**
 * Which rows a person's delete removes.
 *
 * Decided here once, for the dialog that asks, the transaction that writes and
 * the phone that mirrors it to its host. A conversation is a tree (see
 * `branch-visibility.ts`), so neither "every later row" nor "this one row" is
 * the answer: the first takes other versions of the question with it, the
 * second leaves replies with nothing to hang off, which then show under a
 * version they do not belong to.
 *
 * Pure over the session's rows in transcript order.
 */

import { branchMeta, visibleThread, type BranchedMessage } from "./branch-visibility"

export interface ThreadTruncationPlan {
  /** Every row to delete, in transcript order. */
  ids: string[]
  /** Those of them the reader sees, in the order shown. */
  visibleIds: string[]
  /** Another version of the first removed message stays, and takes its place. */
  otherVersionRemains: boolean
}

export interface MessageRemovalPlan {
  /** Every row to delete, in transcript order. */
  ids: string[]
  /** Rows that hung off the message and now hang off what it hung off. */
  adopt: { id: string; ownerId: string | undefined }[]
}

/** `seeds` and every row that hangs off one of them, in transcript order. */
function withSubtrees(rows: readonly BranchedMessage[], seeds: Iterable<string>): string[] {
  const children = new Map<string, string[]>()
  for (const row of rows) {
    const { branchOwnerId } = branchMeta(row)
    if (branchOwnerId === undefined) continue
    const list = children.get(branchOwnerId)
    if (list) list.push(row.id)
    else children.set(branchOwnerId, [row.id])
  }
  const removed = new Set<string>()
  const queue = [...seeds]
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (removed.has(id)) continue
    removed.add(id)
    queue.push(...(children.get(id) ?? []))
  }
  return rows.filter((row) => removed.has(row.id)).map((row) => row.id)
}

/**
 * Delete from `anchorId` to the end of the thread the reader is on, or what
 * follows it when `inclusive` is false.
 *
 * A message after the anchor goes with all its versions, since none of them can
 * be reached without it. The anchor's own other versions stay: they are
 * alternatives to it, not something that came after. `null` when the anchor is
 * not on the thread shown, where "from here" means nothing.
 */
export function planThreadTruncation(
  rows: readonly BranchedMessage[],
  activeBranchByGroup: Record<string, string>,
  anchorId: string,
  { inclusive = true }: { inclusive?: boolean } = {}
): ThreadTruncationPlan | null {
  const visible = visibleThread(rows, activeBranchByGroup)
  const at = visible.findIndex((row) => row.id === anchorId)
  if (at < 0) return null
  const cut = visible.slice(inclusive ? at : at + 1)
  const groups = new Set<string>()
  for (const row of inclusive ? cut.slice(1) : cut) {
    const { branchGroupId } = branchMeta(row)
    if (branchGroupId !== undefined) groups.add(branchGroupId)
  }
  const seeds = new Set(cut.map((row) => row.id))
  for (const row of rows) {
    const { branchGroupId } = branchMeta(row)
    if (branchGroupId !== undefined && groups.has(branchGroupId)) seeds.add(row.id)
  }
  const ids = withSubtrees(rows, seeds)
  const removed = new Set(ids)
  const anchorGroup = branchMeta(visible[at]).branchGroupId
  return {
    ids,
    visibleIds: cut.map((row) => row.id),
    otherVersionRemains:
      inclusive &&
      anchorGroup !== undefined &&
      rows.some((row) => !removed.has(row.id) && branchMeta(row).branchGroupId === anchorGroup),
  }
}

/**
 * Delete one message.
 *
 * One version of several takes its own continuation with it, since nothing else
 * leads there. The only version leaves its continuation in the thread, hanging
 * off whatever the message itself hung off. `null` when the row is gone.
 */
export function planMessageRemoval(
  rows: readonly BranchedMessage[],
  messageId: string
): MessageRemovalPlan | null {
  const message = rows.find((row) => row.id === messageId)
  if (!message) return null
  const { branchGroupId, branchOwnerId } = branchMeta(message)
  const hasOtherVersion =
    branchGroupId !== undefined &&
    rows.some((row) => row.id !== messageId && branchMeta(row).branchGroupId === branchGroupId)
  if (hasOtherVersion) return { ids: withSubtrees(rows, [messageId]), adopt: [] }
  return {
    ids: [messageId],
    adopt: rows
      .filter((row) => branchMeta(row).branchOwnerId === messageId)
      .map((row) => ({ id: row.id, ownerId: branchOwnerId })),
  }
}

/**
 * What cutting the thread after `afterMessageId` removes; everything when no
 * message is named. `null` when the thread shown does not hold it.
 */
export function idsCutAfter(
  rows: readonly BranchedMessage[],
  picks: Record<string, string>,
  afterMessageId: string | undefined
): string[] | null {
  if (!afterMessageId) return rows.map((row) => row.id)
  return planThreadTruncation(rows, picks, afterMessageId, { inclusive: false })?.ids ?? null
}

/** `messages` without what `plan` removed, and with what it re-parented. */
export function withoutRemoved<T extends BranchedMessage>(
  messages: readonly T[],
  { ids, adopt }: MessageRemovalPlan
): T[] {
  const removed = new Set(ids)
  const owners = new Map(adopt.map(({ id, ownerId }) => [id, ownerId]))
  return messages
    .filter((message) => !removed.has(message.id))
    .map((message) => {
      if (!owners.has(message.id)) return message
      const ownerId = owners.get(message.id)
      const { branchOwnerId: _removed, ...metadata } = branchMeta(message)
      return {
        ...message,
        metadata: { ...metadata, ...(ownerId !== undefined ? { branchOwnerId: ownerId } : {}) },
      }
    })
}
