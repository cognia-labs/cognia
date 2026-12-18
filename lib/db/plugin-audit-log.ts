// Persisted plugin permission audit log (`pluginAuditLog`, Dexie v281).
//
// The permission guard keeps the latest entries in an in-memory ring; every
// entry is also written here, in batches, by
// `lib/plugin/security/audit-log-store.ts`, which is what Governance pages,
// filters and exports. Rows are encrypted at rest in an account database
// (the catalog classifies the table `encrypted-content`), so their key is a
// minted string rather than an auto-increment the middleware cannot bind.
// Retention: 90 days, and at most `PLUGIN_AUDIT_LOG_MAX_ROWS` rows.

import Dexie, { type Collection } from "dexie"
import { getDb } from "./schema"

export type PluginAuditAction = "check" | "grant" | "deny" | "revoke" | "request"

export interface PluginAuditLogRow {
  /** `${timestamp base36}-${random}`: sortable enough to read, unique per entry. */
  id: string
  pluginId: string
  /** When the guard recorded the entry (ms). */
  timestamp: number
  permission: string
  action: PluginAuditAction
  allowed: boolean
  /** Host-sanitized action context, when the caller gave one. */
  context?: string
}

export interface PluginAuditLogFilter {
  pluginId?: string
  permission?: string
  action?: PluginAuditAction
  allowed?: boolean
  /** Inclusive lower bound on `timestamp` (ms). */
  since?: number
  /** Exclusive upper bound on `timestamp` (ms). */
  until?: number
}

/** Days an audit row is kept. */
export const PLUGIN_AUDIT_LOG_RETENTION_DAYS = 90
/** Rows kept at most, newest first. */
export const PLUGIN_AUDIT_LOG_MAX_ROWS = 50_000

export async function appendPluginAuditRows(rows: readonly PluginAuditLogRow[]): Promise<void> {
  if (rows.length === 0) return
  await getDb().pluginAuditLog.bulkPut([...rows])
}

/** Newest-first collection for a filter: the narrowest index, then a row predicate. */
function filteredCollection(filter: PluginAuditLogFilter): Collection<PluginAuditLogRow, string> {
  const table = getDb().pluginAuditLog
  const since = filter.since ?? -Infinity
  const until = filter.until ?? Infinity
  const ranged = filter.pluginId
    ? table
        .where("[pluginId+timestamp]")
        .between(
          [filter.pluginId, filter.since ?? Dexie.minKey],
          [filter.pluginId, filter.until ?? Dexie.maxKey],
          true,
          filter.until === undefined
        )
    : table.where("timestamp").between(since, until, true, false)
  const newestFirst = ranged.reverse()
  if (
    filter.permission === undefined &&
    filter.action === undefined &&
    filter.allowed === undefined
  ) {
    return newestFirst
  }
  return newestFirst.filter(
    (row) =>
      (filter.permission === undefined || row.permission === filter.permission) &&
      (filter.action === undefined || row.action === filter.action) &&
      (filter.allowed === undefined || row.allowed === filter.allowed)
  )
}

/** One page of matching rows, newest first. */
export async function queryPluginAuditRows(
  filter: PluginAuditLogFilter,
  page: { limit: number; offset?: number }
): Promise<PluginAuditLogRow[]> {
  if (page.limit <= 0) return []
  return filteredCollection(filter)
    .offset(Math.max(0, page.offset ?? 0))
    .limit(page.limit)
    .toArray()
}

export async function countPluginAuditRows(filter: PluginAuditLogFilter): Promise<number> {
  return filteredCollection(filter).count()
}

/**
 * Drop rows older than `before`, then the oldest rows past `maxRows`.
 * Returns the count removed.
 */
export async function prunePluginAuditLog(options: {
  before: number
  maxRows: number
}): Promise<number> {
  const db = getDb()
  return db.transaction("rw", db.pluginAuditLog, async () => {
    const expired = await db.pluginAuditLog.where("timestamp").below(options.before).delete()
    const excess = (await db.pluginAuditLog.count()) - options.maxRows
    if (excess <= 0) return expired
    const oldest = await db.pluginAuditLog.orderBy("timestamp").limit(excess).primaryKeys()
    await db.pluginAuditLog.bulkDelete(oldest)
    return expired + oldest.length
  })
}

/** Delete every row of one plugin (uninstall with data). Returns the count removed. */
export async function deletePluginAuditRows(pluginId: string): Promise<number> {
  return getDb().pluginAuditLog.where("pluginId").equals(pluginId).delete()
}
