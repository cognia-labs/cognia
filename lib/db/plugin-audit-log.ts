// Persisted plugin permission audit log (`pluginAuditLog`, Dexie v281).
//
// The permission guard keeps the latest entries in an in-memory ring; every
// entry is also written here, in batches, by
// `lib/plugin/security/audit-log-store.ts`, which is what Governance pages,
// filters and exports. Rows are encrypted at rest in an account database
// (the catalog classifies the table `encrypted-content`), so their key is a
// minted string rather than an auto-increment the middleware cannot bind.
// Retention: at most `PLUGIN_AUDIT_LOG_MAX_ROWS` rows, enforced by every write,
// and `PLUGIN_AUDIT_LOG_RETENTION_DAYS` days, enforced by `prunePluginAuditLog`.
//
// Reads pick primary keys from the indexes first and load only the rows they
// return: loading a row costs a decryption. `action` and `allowed` are in no
// index, so a filter on them has to load the rows the other fields leave.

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
/** Rows loaded at once by a read that walks many of them. */
export const PLUGIN_AUDIT_READ_CHUNK = 500
/**
 * Entries whose keys a page looks at before it looks at the whole window. The
 * first pages are filled by recent entries unless the match is rare.
 */
const NEAR_WINDOW = 1_000

/**
 * Write rows and drop the oldest past `maxRows`, in one transaction. The size
 * is the store's own count inside that transaction, so it stays right when
 * another window writes or rows are deleted.
 */
export async function appendPluginAuditRows(
  rows: readonly PluginAuditLogRow[],
  maxRows: number = PLUGIN_AUDIT_LOG_MAX_ROWS
): Promise<void> {
  if (rows.length === 0) return
  const db = getDb()
  await db.transaction("rw", db.pluginAuditLog, async () => {
    await db.pluginAuditLog.bulkPut([...rows])
    const excess = (await db.pluginAuditLog.count()) - maxRows
    if (excess <= 0) return
    const oldest = await db.pluginAuditLog.orderBy("timestamp").limit(excess).primaryKeys()
    await db.pluginAuditLog.bulkDelete(oldest)
  })
}

/** The rows of the filter's plugin and time window, oldest first, on one index. */
function windowCollection(filter: PluginAuditLogFilter): Collection<PluginAuditLogRow, string> {
  const table = getDb().pluginAuditLog
  if (filter.pluginId === undefined) {
    return table
      .where("timestamp")
      .between(filter.since ?? -Infinity, filter.until ?? Infinity, true, false)
  }
  return table
    .where("[pluginId+timestamp]")
    .between(
      [filter.pluginId, filter.since ?? Dexie.minKey],
      [filter.pluginId, filter.until ?? Dexie.maxKey],
      true,
      filter.until === undefined
    )
}

/** The part of the filter no index covers, or null when the indexes answer all of it. */
function rowPredicate(filter: PluginAuditLogFilter): ((row: PluginAuditLogRow) => boolean) | null {
  const { action, allowed } = filter
  if (action === undefined && allowed === undefined) return null
  return (row) =>
    (action === undefined || row.action === action) &&
    (allowed === undefined || row.allowed === allowed)
}

/**
 * Primary keys of the rows matching the indexed fields, newest first; rows
 * with one timestamp come in descending key order, as a reverse index walk
 * returns them. With `newest`, only that many entries of the window are
 * looked at, and `whole` says whether that was all of them.
 */
async function indexedKeys(
  filter: PluginAuditLogFilter,
  newest?: number
): Promise<{ keys: string[]; whole: boolean }> {
  const window = windowCollection(filter)
  // All keys forwards is one request; backwards may take one cursor step per key.
  const inWindow =
    newest === undefined
      ? [...(await window.primaryKeys())].reverse()
      : await window.reverse().limit(newest).primaryKeys()
  const whole = newest === undefined || inWindow.length < newest
  if (filter.permission === undefined) return { keys: inWindow, whole }
  const permitted = new Set(
    await getDb().pluginAuditLog.where("permission").equals(filter.permission).primaryKeys()
  )
  return { keys: inWindow.filter((key) => permitted.has(key)), whole }
}

/**
 * The rows behind `ids` that match the filter's unindexed fields, in `ids`
 * order, and how many of the ids are no longer stored.
 */
export async function loadPluginAuditRows(
  ids: readonly string[],
  filter: PluginAuditLogFilter = {}
): Promise<{ rows: PluginAuditLogRow[]; removed: number }> {
  const stored = (await getDb().pluginAuditLog.bulkGet([...ids])).filter((row) => row !== undefined)
  const matches = rowPredicate(filter)
  return {
    rows: matches ? stored.filter(matches) : stored,
    removed: ids.length - stored.length,
  }
}

/** The first `count` rows of `keys` that match the filter's unindexed fields. */
async function firstMatchingRows(
  keys: readonly string[],
  filter: PluginAuditLogFilter,
  count: number
): Promise<PluginAuditLogRow[]> {
  const matching: PluginAuditLogRow[] = []
  let size = Math.min(count, PLUGIN_AUDIT_READ_CHUNK)
  for (let at = 0; at < keys.length && matching.length < count;) {
    matching.push(...(await loadPluginAuditRows(keys.slice(at, at + size), filter)).rows)
    at += size
    size = Math.min(size * 2, PLUGIN_AUDIT_READ_CHUNK)
  }
  return matching.slice(0, count)
}

/** One page of matching rows, newest first. */
export async function queryPluginAuditRows(
  filter: PluginAuditLogFilter,
  page: { limit: number; offset?: number }
): Promise<PluginAuditLogRow[]> {
  if (page.limit <= 0) return []
  const offset = Math.max(0, page.offset ?? 0)
  const end = offset + page.limit
  const unindexed = rowPredicate(filter) !== null
  if (!unindexed && filter.permission === undefined) {
    return windowCollection(filter).reverse().offset(offset).limit(page.limit).toArray()
  }
  for (const newest of [NEAR_WINDOW, undefined]) {
    const { keys, whole } = await indexedKeys(filter, newest)
    if (!whole && keys.length < end) continue
    if (!unindexed) return (await loadPluginAuditRows(keys.slice(offset, end))).rows
    const matching = await firstMatchingRows(keys, filter, end)
    if (whole || matching.length === end) return matching.slice(offset)
  }
  return []
}

export async function countPluginAuditRows(filter: PluginAuditLogFilter): Promise<number> {
  const table = getDb().pluginAuditLog
  const matches = rowPredicate(filter)
  if (matches) {
    const { keys } = await indexedKeys(filter)
    // Loading by key costs several times a range read, so read the table
    // through when the window leaves a good part of it.
    if (keys.length * 4 >= (await table.count())) return countByScan(filter, matches)
    let total = 0
    for (let at = 0; at < keys.length; at += PLUGIN_AUDIT_READ_CHUNK) {
      const chunk = keys.slice(at, at + PLUGIN_AUDIT_READ_CHUNK)
      total += (await loadPluginAuditRows(chunk, filter)).rows.length
    }
    return total
  }
  if (filter.permission === undefined) return windowCollection(filter).count()
  const windowed =
    filter.pluginId !== undefined || filter.since !== undefined || filter.until !== undefined
  return windowed
    ? (await indexedKeys(filter)).keys.length
    : table.where("permission").equals(filter.permission).count()
}

async function countByScan(
  filter: PluginAuditLogFilter,
  matches: (row: PluginAuditLogRow) => boolean
): Promise<number> {
  const table = getDb().pluginAuditLog
  let total = 0
  let last: string | undefined
  for (;;) {
    const rest = last === undefined ? table.toCollection() : table.where(":id").above(last)
    const rows = await rest.limit(PLUGIN_AUDIT_READ_CHUNK).toArray()
    for (const row of rows) {
      if (
        matches(row) &&
        (filter.pluginId === undefined || row.pluginId === filter.pluginId) &&
        (filter.permission === undefined || row.permission === filter.permission) &&
        (filter.since === undefined || row.timestamp >= filter.since) &&
        (filter.until === undefined || row.timestamp < filter.until)
      ) {
        total += 1
      }
    }
    if (rows.length < PLUGIN_AUDIT_READ_CHUNK) return total
    last = rows[rows.length - 1].id
  }
}

/** The rows a filter covers at one moment, to be loaded piece by piece. */
export interface PluginAuditSnapshot {
  /** Matching rows, newest first, before the unindexed fields are checked. */
  ids: string[]
  /** The oldest entry of the whole stored log; retention keeps nothing earlier. */
  oldestStored: number | null
}

/**
 * Fix what an export covers. Loading its ids with {@link loadPluginAuditRows}
 * never repeats or skips a row, whatever is written or deleted meanwhile.
 */
export async function snapshotPluginAuditRows(
  filter: PluginAuditLogFilter
): Promise<PluginAuditSnapshot> {
  const db = getDb()
  return db.transaction("r", db.pluginAuditLog, async () => {
    const [oldest] = await db.pluginAuditLog.orderBy("timestamp").limit(1).keys()
    return {
      ids: (await indexedKeys(filter)).keys,
      oldestStored: typeof oldest === "number" ? oldest : null,
    }
  })
}

/** What the stored log can be filtered by. */
export interface PluginAuditFacets {
  /** Every plugin with a stored row, sorted. */
  pluginIds: string[]
  /** Every permission with a stored row, sorted. */
  permissions: string[]
}

/**
 * An index's distinct keys, one lookup each. `uniqueKeys()` walks the whole
 * index in WebKit (0.4 s for 50,000 rows, on every live refresh).
 */
async function distinctKeys(index: "pluginId" | "permission"): Promise<string[]> {
  const table = getDb().pluginAuditLog
  const found: string[] = []
  let rest = table.orderBy(index)
  for (;;) {
    const [key] = await rest.limit(1).keys()
    if (key === undefined) return found
    found.push(String(key))
    rest = table.where(index).above(key)
  }
}

/** The distinct plugins and permissions of the stored rows, from their indexes. */
export async function listPluginAuditFacets(): Promise<PluginAuditFacets> {
  const [pluginIds, permissions] = await Promise.all([
    distinctKeys("pluginId"),
    distinctKeys("permission"),
  ])
  return { pluginIds, permissions }
}

/** Drop rows older than `before`. Returns the count removed. */
export async function prunePluginAuditLog(options: { before: number }): Promise<number> {
  return getDb().pluginAuditLog.where("timestamp").below(options.before).delete()
}

/** Delete every row of one plugin (uninstall with data). Returns the count removed. */
export async function deletePluginAuditRows(pluginId: string): Promise<number> {
  return getDb().pluginAuditLog.where("pluginId").equals(pluginId).delete()
}
