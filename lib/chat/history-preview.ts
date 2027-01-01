/**
 * The newest slice of a long conversation, shown while its full history loads.
 *
 * Opening a conversation reads every row it has — tool outputs and all — before
 * anything renders, so a long agent session sat on the loader for as long as
 * IndexedDB took to clone megabytes of history. Most of that history is far
 * above the fold. A tail read (`listRecentMessages`) walks the index backwards
 * and stops after a screenful, so it lands long before the full read: the pane
 * draws the tail at once, and the full history slides in above it when it
 * arrives (the list keeps the reader's place; `MessageList` anchors prepends).
 *
 * The preview is NOT the conversation. It lives outside the chat store on
 * purpose: `messages` there is what persistence diffs against, and a write
 * built on a 30-message tail would delete every older row. So a preview is
 * read-only by construction, and anything that would write the transcript —
 * a send, a regenerate, an edit, a compact — waits for the full history first
 * ({@link waitForFullHistory}). That wait is normally shorter than the time it
 * takes to type a reply.
 */

import type { UIMessage } from "ai"

import { branchMeta, isBranched, visibleThread } from "./branch-visibility"

/** Messages in a preview: comfortably more than one screen. */
export const HISTORY_PREVIEW_TAIL = 30

/**
 * Conversations at or below this many messages skip the preview: the full read
 * is about as fast as the tail read, and a two-step load would only add a
 * second render. Matches the list's virtualization threshold, so a previewed
 * conversation is always one the list virtualizes.
 */
export const HISTORY_PREVIEW_MIN_TOTAL = 40

export interface HistoryPreview {
  /** The newest messages of the thread shown, oldest first (`visibleTail`). */
  messages: UIMessage[]
  /** How many messages the full history has. */
  total: number
}

/**
 * The rows of `tail` the full history will show. `tail` is the newest rows
 * stored, with no gap.
 *
 * On a forked conversation the answer can lie above the tail: a follow-up hangs
 * off an edited question, and which version of that question is shown decides
 * whether the follow-up is. `readRows` fetches the questions asked about, by
 * id. `null` when even that does not settle it, which takes the full history.
 */
export async function visibleTail(
  tail: UIMessage[],
  picks: Record<string, string>,
  readRows: (ids: string[]) => Promise<UIMessage[]>
): Promise<UIMessage[] | null> {
  if (!tail.some(isBranched)) return tail
  const inTail = new Set(tail.map((row) => row.id))
  const known = new Map(tail.map((row) => [row.id, row]))
  const asked = new Set(inTail)
  const above: UIMessage[] = []
  for (;;) {
    const wanted = new Set<string>()
    for (const row of known.values()) {
      const { branchGroupId, branchOwnerId } = branchMeta(row)
      for (const id of [branchOwnerId, branchGroupId && picks[branchGroupId]])
        if (id && !asked.has(id)) wanted.add(id)
    }
    if (wanted.size === 0) break
    for (const id of wanted) asked.add(id)
    for (const row of await readRows([...wanted])) {
      known.set(row.id, row)
      above.push(row)
    }
  }
  // With no pick the newest version is shown. A later one than these may sit
  // between them and the tail, unless the tail itself holds one.
  const settled = new Set<string | undefined>()
  for (const row of tail) settled.add(branchMeta(row).branchGroupId)
  for (const row of above) {
    const { branchGroupId } = branchMeta(row)
    if (branchGroupId && !settled.has(branchGroupId) && !known.has(picks[branchGroupId]))
      return null
  }
  const timeOf = (row: UIMessage) => (row.metadata as { createdAt?: number }).createdAt ?? 0
  const rows = [...above.sort((left, right) => timeOf(left) - timeOf(right)), ...tail]
  return visibleThread(rows, picks).filter((row) => inTail.has(row.id))
}

const previews = new Map<string, HistoryPreview>()
const listeners = new Map<string, Set<() => void>>()
type HistoryResult = "published" | "cancelled" | "failed"
const waiters = new Map<string, Array<(result: HistoryResult) => void>>()

export function getHistoryPreview(sessionId: string | null | undefined): HistoryPreview | null {
  return sessionId ? (previews.get(sessionId) ?? null) : null
}

/** Show `preview` for `sessionId` until its full history is published. */
export function setHistoryPreview(sessionId: string, preview: HistoryPreview): void {
  if (previews.has(sessionId)) clearHistoryPreview(sessionId, "cancelled")
  previews.set(sessionId, preview)
  notify(sessionId)
}

/**
 * The full history was published (or failed, or was superseded): drop the
 * preview and release everything waiting on it.
 */
export function clearHistoryPreview(sessionId: string, result: HistoryResult = "published"): void {
  const had = previews.delete(sessionId)
  const pending = waiters.get(sessionId)
  waiters.delete(sessionId)
  pending?.forEach((resolve) => resolve(result))
  if (had) notify(sessionId)
}

/** Drop every preview — a Host / database switch invalidates all of them. */
export function clearAllHistoryPreviews(): void {
  for (const sessionId of previews.keys()) clearHistoryPreview(sessionId, "cancelled")
}

export function subscribeHistoryPreview(sessionId: string, listener: () => void): () => void {
  let set = listeners.get(sessionId)
  if (!set) {
    set = new Set()
    listeners.set(sessionId, set)
  }
  set.add(listener)
  return () => {
    const current = listeners.get(sessionId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) listeners.delete(sessionId)
  }
}

/**
 * Report how the preview ended. Only a successful publication permits writes.
 */
export function waitForFullHistory(sessionId: string | null | undefined): Promise<HistoryResult> {
  if (!sessionId || !previews.has(sessionId)) return Promise.resolve("published")
  return new Promise((resolve) => {
    const pending = waiters.get(sessionId) ?? []
    pending.push(resolve)
    waiters.set(sessionId, pending)
  })
}

/**
 * Run `action` once `sessionId` shows its full history: right now, in the
 * same call, when no preview is up (the normal case, and what callers that
 * test or sequence their own effects rely on), otherwise when it is replaced.
 */
export function whenFullHistory<T, C = undefined>(
  sessionId: string | null | undefined,
  action: () => T,
  cancelled?: C
): T | Promise<Awaited<T> | C | undefined> {
  if (!sessionId || !previews.has(sessionId)) return action()
  return waitForFullHistory(sessionId).then((result) =>
    result === "published" ? (action() as Awaited<T>) : cancelled
  )
}

function notify(sessionId: string): void {
  listeners.get(sessionId)?.forEach((listener) => listener())
}
