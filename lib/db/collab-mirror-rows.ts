/**
 * Writing a page of server rows into one of the collaboration mirrors
 * (`collabIssues`, `collabPlans`, `collabRuns`) without rewriting the rows that
 * did not change.
 *
 * Every write to a mirror wakes the live queries that read it, and a refresh
 * mostly returns what the mirror already holds. Putting those rows back anyway
 * re-encrypted, re-read and re-rendered the whole list for one changed issue.
 *
 * Mechanical module: no network, no gating.
 */

import type { Table } from "dexie"

/** What every mirrored collaboration row carries. */
export interface CollabMirrorRow {
  id: string
  orgId: string
  workspaceId: string
  /** When this client fetched the row. Not a fact about the row itself. */
  fetchedAt: number
}

export interface CollabMirrorScope {
  orgId: string
  /** Narrows to one workspace. An empty string is a workspace id, not "all". */
  workspaceId?: string
}

/** Bodies are read for comparison a slice at a time, not a whole org at once. */
const COMPARE_CHUNK = 500

/**
 * Whether two rows say the same thing. `fetchedAt` is ignored: a row that was
 * only fetched again is the same row. Values are plain JSON off the wire; a
 * difference in nested key order reads as a change, which costs one write.
 */
export function sameCollabRow<T extends { fetchedAt: number }>(left: T, right: T): boolean {
  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (key === "fetchedAt" || Object.is(a[key], b[key])) continue
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) return false
  }
  return true
}

/** Add or update rows; the ones that say nothing new are left alone. */
export async function mergeCollabRows<T extends CollabMirrorRow>(
  table: Table<T, string>,
  rows: readonly T[]
): Promise<void> {
  if (rows.length === 0) return
  await table.db.transaction("rw", table, async () => {
    for (let at = 0; at < rows.length; at += COMPARE_CHUNK) {
      const chunk = rows.slice(at, at + COMPARE_CHUNK)
      const held = await table.bulkGet(chunk.map((row) => row.id))
      const changed = chunk.filter((row, index) => {
        const current = held[index]
        return !current || !sameCollabRow(current, row)
      })
      if (changed.length > 0) await table.bulkPut(changed)
    }
  })
}

/**
 * Make `scope` hold exactly `rows`. The server's answer IS the set: a row it
 * stopped listing was removed or is no longer this person's to see. Scoped, so
 * one org (or one workspace) never deletes another's.
 */
export async function replaceCollabRows<T extends CollabMirrorRow>(
  table: Table<T, string>,
  scope: CollabMirrorScope,
  rows: readonly T[]
): Promise<void> {
  await table.db.transaction("rw", table, async () => {
    // Stale detection needs identities, not decrypted bodies.
    const existing = await (
      scope.workspaceId !== undefined
        ? table.where("[orgId+workspaceId]").equals([scope.orgId, scope.workspaceId])
        : table.where("orgId").equals(scope.orgId)
    ).primaryKeys()
    const incoming = new Set(rows.map((row) => row.id))
    const stale = existing.filter((id) => !incoming.has(id))
    if (stale.length > 0) await table.bulkDelete(stale)
    await mergeCollabRows(table, rows)
  })
}
