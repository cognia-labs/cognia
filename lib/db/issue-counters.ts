/**
 * Monotonic issue-number allocation — Dexie table `issueCounters` (v170).
 *
 * This repo had NO sequential-identifier precedent before the tracker: every
 * primary key is an opaque nanoid/uuid, and the only counters that existed
 * were in-memory and session-scoped. So this is built from scratch, and the
 * only durable atomicity primitive available is a Dexie `rw` transaction.
 *
 * That transaction is not optional. A read-modify-write outside one collides
 * the moment the app is open in two windows/tabs (or a desktop window plus the
 * tray panel), handing two different issues the same `MERC-4`. The identifier
 * is denormalized onto the issue row and shared into commits and chat, so a
 * duplicate is effectively unrecoverable.
 *
 * Callers inside a larger `rw` transaction get transaction nesting for free
 * provided `issueCounters` is in their scope — Dexie joins the parent rather
 * than opening a second one.
 */

import type { IssueCounter } from "@cognia/plugin-contract/types/issues/index"
import { getDb } from "./schema"

/**
 * The counter row that remembers how far a deleted project's key had counted.
 * Keyed by the KEY, not a container id (`iprj_…`), so the two never collide.
 */
function retiredKeyScope(key: string): string {
  return `key:${key.toUpperCase()}`
}

/**
 * Hand out the next number for an issue-project, creating the counter on
 * first use. Numbers start at 1 and are never reused, including after the
 * issue holding a number is deleted — identifiers must stay stable references.
 *
 * A container reusing the key of a deleted one continues that key's numbering
 * (`retireIssueKey`) instead of starting at 1 again: `MERC-1` was printed into
 * commits, chat and PR bodies, and handing it to another issue would make
 * every old link open the wrong work. Pass `key` so a first allocation can
 * find that watermark.
 */
export async function allocateIssueNumber(issueProjectId: string, key?: string): Promise<number> {
  const db = getDb()
  return db.transaction("rw", db.issueCounters, async () => {
    const existing = await db.issueCounters.get(issueProjectId)
    const retired = !existing && key ? await db.issueCounters.get(retiredKeyScope(key)) : undefined
    const next = existing?.next ?? retired?.next ?? 1
    const row: IssueCounter = { scopeId: issueProjectId, next: next + 1 }
    await db.issueCounters.put(row)
    return next
  })
}

/**
 * Raise the watermark so it sits above `observed`. Used when importing issues
 * that already carry numbers (a restored backup, or a future GitHub adoption
 * path) so subsequent local allocations cannot collide with them.
 */
export async function ensureIssueNumberAbove(
  issueProjectId: string,
  observed: number
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.issueCounters, async () => {
    const existing = await db.issueCounters.get(issueProjectId)
    const current = existing?.next ?? 1
    if (current > observed) return
    await db.issueCounters.put({ scopeId: issueProjectId, next: observed + 1 })
  })
}

/**
 * Drop a deleted project's counter, keeping how far its key had counted so a
 * later project with the same key continues past every number already
 * printed (see `allocateIssueNumber`). Runs inside the deleting transaction,
 * which must include `issueCounters`.
 */
export async function retireIssueCounter(
  issueProjectId: string,
  key: string,
  db = getDb()
): Promise<void> {
  const counter = await db.issueCounters.get(issueProjectId)
  if (counter) {
    const scopeId = retiredKeyScope(key)
    const retired = await db.issueCounters.get(scopeId)
    if (!retired || retired.next < counter.next) {
      await db.issueCounters.put({ scopeId, next: counter.next })
    }
  }
  await db.issueCounters.delete(issueProjectId)
}
