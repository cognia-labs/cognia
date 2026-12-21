/**
 * The persisted half of the plugin permission audit log.
 *
 * The permission guard keeps its latest entries in an in-memory ring
 * (`PermissionGuard.getAuditLog`); that ring is lost on reload and holds a
 * thousand entries. Every entry it records is also handed to this store,
 * which writes them to `pluginAuditLog` in batches — {@link AUDIT_FLUSH_DELAY_MS}
 * after the first unwritten entry, at once when {@link AUDIT_FLUSH_BATCH_SIZE}
 * pile up, and when the page is hidden. That is the dual write: the ring is
 * always written, the database whenever it can be. One loop writes, in
 * batches of {@link AUDIT_FLUSH_BATCH_SIZE}; entries that arrive meanwhile
 * only append. The backlog is capped at {@link MAX_PENDING_AUDIT_ROWS}, oldest
 * dropped first and counted. A failed write keeps its batch for the next
 * attempt, and a failed read answers from the ring instead, saying so in
 * `source`. Deleting a plugin's log waits for any write still carrying its
 * rows, so a discarded row is never written back.
 *
 * Retention (90 days, {@link PLUGIN_AUDIT_LOG_MAX_ROWS} rows) is enforced here
 * after writes, at most every {@link AUDIT_PRUNE_INTERVAL_MS}.
 */

import { loggers } from "@cognia/logging"
import {
  PLUGIN_AUDIT_LOG_MAX_ROWS,
  PLUGIN_AUDIT_LOG_RETENTION_DAYS,
  appendPluginAuditRows,
  countPluginAuditRows,
  deletePluginAuditRows,
  prunePluginAuditLog,
  queryPluginAuditRows,
  type PluginAuditLogFilter,
  type PluginAuditLogRow,
} from "@/lib/db/plugin-audit-log"
import type { PluginPermission } from "@cognia/plugin-contract/types/plugin/index"
import {
  getPermissionGuard,
  type PermissionAuditEntry,
  type PermissionGuard,
} from "./permission-guard"

export type { PluginAuditLogFilter, PluginAuditLogRow }

export const AUDIT_FLUSH_DELAY_MS = 1_000
export const AUDIT_FLUSH_BATCH_SIZE = 200
export const MAX_PENDING_AUDIT_ROWS = 5_000
export const AUDIT_PRUNE_INTERVAL_MS = 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

export interface PluginAuditLogQuery extends PluginAuditLogFilter {
  limit: number
  offset?: number
}

export interface PluginAuditLogPage {
  entries: PluginAuditLogRow[]
  /** `database` normally; `memory` when the database could not be read and the guard's ring answered. */
  source: "database" | "memory"
}

export interface AuditLogStoreDeps {
  append: (rows: readonly PluginAuditLogRow[]) => Promise<void>
  prune: (options: { before: number; maxRows: number }) => Promise<number>
  now: () => number
}

const defaultDeps: AuditLogStoreDeps = {
  append: appendPluginAuditRows,
  prune: prunePluginAuditLog,
  now: () => Date.now(),
}

let idSequence = 0

/** A row for a guard entry, with a fresh id. */
export function auditRowFromEntry(entry: PermissionAuditEntry): PluginAuditLogRow {
  idSequence = (idSequence + 1) % 1_679_616
  const random = Math.floor(Math.random() * 1_679_616)
  return {
    id: `${entry.timestamp.toString(36)}-${idSequence.toString(36).padStart(4, "0")}${random
      .toString(36)
      .padStart(4, "0")}`,
    pluginId: entry.pluginId,
    timestamp: entry.timestamp,
    permission: entry.permission,
    action: entry.action,
    allowed: entry.allowed,
    ...(entry.context !== undefined ? { context: entry.context } : {}),
  }
}

export class PluginAuditLogWriter {
  private pending: PluginAuditLogRow[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  /** The single write loop; while it runs, new rows only append to `pending`. */
  private draining: Promise<void> | null = null
  /** Plugins whose rows were discarded while a batch of theirs was being written. */
  private discardedInFlight: Set<string> | null = null
  private lastPruneAt = 0
  private failureStreak = 0
  private droppedTotal = 0
  private droppingSinceWrite = false

  constructor(private readonly deps: AuditLogStoreDeps = defaultDeps) {}

  enqueue(entry: PermissionAuditEntry): void {
    this.pending.push(auditRowFromEntry(entry))
    this.enforcePendingCap()
    if (this.pending.length >= AUDIT_FLUSH_BATCH_SIZE) this.startDraining()
    else this.schedule()
  }

  get pendingSize(): number {
    return this.pending.length
  }

  /** Rows dropped since start because the backlog passed {@link MAX_PENDING_AUDIT_ROWS}. */
  get droppedRows(): number {
    return this.droppedTotal
  }

  /**
   * Forget a plugin's unwritten rows before its stored rows are deleted.
   * Resolves once no write that still carries its earlier rows is running: a
   * batch already handed to the database either landed (and the caller's
   * delete then removes it) or failed (and is never queued again).
   */
  async discardPlugin(pluginId: string): Promise<void> {
    this.pending = this.pending.filter((row) => row.pluginId !== pluginId)
    if (!this.draining) return
    this.discardedInFlight?.add(pluginId)
    await this.draining
  }

  /** Write every pending row now, in batches, through one loop; never rejects. */
  async flush(): Promise<void> {
    this.clearTimer()
    this.startDraining()
    await this.draining
  }

  dispose(): void {
    this.clearTimer()
  }

  private startDraining(): void {
    if (this.draining || this.pending.length === 0) return
    this.clearTimer()
    this.draining = this.drain().finally(() => {
      this.draining = null
    })
  }

  private async drain(): Promise<void> {
    while (this.pending.length > 0) {
      const batch = this.pending.splice(0, AUDIT_FLUSH_BATCH_SIZE)
      if (!(await this.write(batch))) return
    }
  }

  /** True when the batch landed; false when it was queued again for a retry. */
  private async write(batch: PluginAuditLogRow[]): Promise<boolean> {
    const discarded = new Set<string>()
    this.discardedInFlight = discarded
    try {
      await this.deps.append(batch)
      this.failureStreak = 0
      this.droppingSinceWrite = false
    } catch (error) {
      this.failureStreak += 1
      // Older rows go back in front; a plugin discarded meanwhile loses them.
      this.pending = [...batch.filter((row) => !discarded.has(row.pluginId)), ...this.pending]
      const dropped = this.enforcePendingCap()
      if (this.failureStreak === 1 || dropped > 0) {
        loggers.plugin.warn("Plugin audit log write failed; the in-memory log still has them", {
          rows: batch.length,
          dropped,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      this.schedule()
      return false
    } finally {
      this.discardedInFlight = null
    }
    await this.pruneIfDue()
    return true
  }

  /** Keep at most {@link MAX_PENDING_AUDIT_ROWS}, dropping the oldest. Returns how many went. */
  private enforcePendingCap(): number {
    const dropped = this.pending.length - MAX_PENDING_AUDIT_ROWS
    if (dropped <= 0) return 0
    this.pending.splice(0, dropped)
    this.droppedTotal += dropped
    if (!this.droppingSinceWrite) {
      this.droppingSinceWrite = true
      loggers.plugin.warn("Plugin audit log backlog is full; dropping the oldest unwritten rows", {
        limit: MAX_PENDING_AUDIT_ROWS,
      })
    }
    return dropped
  }

  private async pruneIfDue(): Promise<void> {
    const now = this.deps.now()
    if (now - this.lastPruneAt < AUDIT_PRUNE_INTERVAL_MS) return
    this.lastPruneAt = now
    try {
      await this.deps.prune({
        before: now - PLUGIN_AUDIT_LOG_RETENTION_DAYS * DAY_MS,
        maxRows: PLUGIN_AUDIT_LOG_MAX_ROWS,
      })
    } catch (error) {
      loggers.plugin.warn("Plugin audit log prune failed; retrying after the next write", {
        error: error instanceof Error ? error.message : String(error),
      })
      this.lastPruneAt = 0
    }
  }

  private schedule(): void {
    if (this.timer || this.pending.length === 0) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, AUDIT_FLUSH_DELAY_MS)
    const handle = this.timer as unknown as { unref?: () => void }
    if (typeof handle.unref === "function") handle.unref()
  }

  private clearTimer(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = null
  }
}

let writer: PluginAuditLogWriter | null = null
let stopActive: (() => void) | null = null

export function getPluginAuditLogWriter(): PluginAuditLogWriter {
  writer ??= new PluginAuditLogWriter()
  return writer
}

/**
 * Write every guard audit entry through to the database from now on.
 * Idempotent; returns the stop function.
 */
export function startPluginAuditLogPersistence(
  guard: PermissionGuard = getPermissionGuard()
): () => void {
  if (stopActive) return stopActive
  const active = getPluginAuditLogWriter()
  guard.setAuditSink((entry) => active.enqueue(entry))
  const flushNow = () => void active.flush()
  const onVisibility = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") flushNow()
  }
  const hasWindow = typeof window !== "undefined" && typeof window.addEventListener === "function"
  const hasDocument =
    typeof document !== "undefined" && typeof document.addEventListener === "function"
  if (hasWindow) window.addEventListener("pagehide", flushNow)
  if (hasDocument) document.addEventListener("visibilitychange", onVisibility)
  stopActive = () => {
    guard.setAuditSink(null)
    if (hasWindow) window.removeEventListener("pagehide", flushNow)
    if (hasDocument) document.removeEventListener("visibilitychange", onVisibility)
    stopActive = null
  }
  return stopActive
}

/** Stop writing through and write what is pending. Safe when not started. */
export async function stopPluginAuditLogPersistence(): Promise<void> {
  stopActive?.()
  if (writer) await writer.flush()
}

function matchesFilter(entry: PermissionAuditEntry, filter: PluginAuditLogFilter): boolean {
  return (
    (filter.pluginId === undefined || entry.pluginId === filter.pluginId) &&
    (filter.permission === undefined || entry.permission === filter.permission) &&
    (filter.action === undefined || entry.action === filter.action) &&
    (filter.allowed === undefined || entry.allowed === filter.allowed) &&
    (filter.since === undefined || entry.timestamp >= filter.since) &&
    (filter.until === undefined || entry.timestamp < filter.until)
  )
}

/** The guard's ring, filtered, newest first, as rows. */
function memoryRows(filter: PluginAuditLogFilter): PluginAuditLogRow[] {
  return getPermissionGuard()
    .getAuditLog()
    .filter((entry) => matchesFilter(entry, filter))
    .reverse()
    .map((entry, index) => ({
      id: `memory-${entry.timestamp.toString(36)}-${index}`,
      pluginId: entry.pluginId,
      timestamp: entry.timestamp,
      permission: entry.permission,
      action: entry.action,
      allowed: entry.allowed,
      ...(entry.context !== undefined ? { context: entry.context } : {}),
    }))
}

function filterOnly(query: PluginAuditLogFilter): PluginAuditLogFilter {
  return {
    ...(query.pluginId !== undefined ? { pluginId: query.pluginId } : {}),
    ...(query.permission !== undefined ? { permission: query.permission } : {}),
    ...(query.action !== undefined ? { action: query.action } : {}),
    ...(query.allowed !== undefined ? { allowed: query.allowed } : {}),
    ...(query.since !== undefined ? { since: query.since } : {}),
    ...(query.until !== undefined ? { until: query.until } : {}),
  }
}

function reportReadFailure(error: unknown): void {
  loggers.plugin.warn("Plugin audit log read failed; answering from the in-memory log", {
    error: error instanceof Error ? error.message : String(error),
  })
}

/** One page of the persisted audit log, newest first. */
export async function queryPluginAuditLog(query: PluginAuditLogQuery): Promise<PluginAuditLogPage> {
  const filter = filterOnly(query)
  try {
    return {
      entries: await queryPluginAuditRows(filter, { limit: query.limit, offset: query.offset }),
      source: "database",
    }
  } catch (error) {
    reportReadFailure(error)
    const offset = Math.max(0, query.offset ?? 0)
    return {
      entries: memoryRows(filter).slice(offset, offset + Math.max(0, query.limit)),
      source: "memory",
    }
  }
}

/** How many persisted entries match (the ring's count when the database cannot be read). */
export async function countPluginAuditLog(
  filter: PluginAuditLogFilter
): Promise<{ total: number; source: "database" | "memory" }> {
  const only = filterOnly(filter)
  try {
    return { total: await countPluginAuditRows(only), source: "database" }
  } catch (error) {
    reportReadFailure(error)
    return { total: memoryRows(only).length, source: "memory" }
  }
}

/** Columns of the CSV export, matching the Governance view's earlier CSV. */
export const AUDIT_CSV_HEADER = "timestamp,pluginId,permission,action,allowed,context"

/**
 * One CSV cell (RFC 4180). A value with a comma, quote or line break is
 * quoted with inner quotes doubled; one that a spreadsheet would read as a
 * formula (leading `=`, `+`, `-`, `@`, tab or carriage return) is prefixed
 * with `'` so opening the export never runs it.
 */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
  return /[",\r\n]/.test(safe) || safe !== safe.trim() ? `"${safe.replace(/"/g, '""')}"` : safe
}

export function auditRowsToCsv(rows: readonly PluginAuditLogRow[]): string {
  const lines = rows.map((row) =>
    [
      new Date(row.timestamp).toISOString(),
      row.pluginId,
      row.permission,
      row.action,
      String(row.allowed),
      row.context ?? "",
    ]
      .map(csvCell)
      .join(",")
  )
  return [AUDIT_CSV_HEADER, ...lines].join("\r\n")
}

export function auditRowsToJson(rows: readonly PluginAuditLogRow[]): string {
  return JSON.stringify(
    rows.map((row) => ({
      timestamp: new Date(row.timestamp).toISOString(),
      pluginId: row.pluginId,
      permission: row.permission as PluginPermission,
      action: row.action,
      allowed: row.allowed,
      context: row.context ?? null,
    })),
    null,
    2
  )
}

/**
 * Every matching entry, newest first, as CSV or JSON text. Pending entries
 * are written first so the export includes the last second of activity.
 */
export async function exportPluginAuditLog(
  filter: PluginAuditLogFilter,
  format: "csv" | "json"
): Promise<string> {
  await writer?.flush()
  // One read: retention bounds the table, and an offset-paged read of a
  // filtered collection would rescan every earlier page.
  const { entries } = await queryPluginAuditLog({ ...filterOnly(filter), limit: Infinity })
  return format === "csv" ? auditRowsToCsv(entries) : auditRowsToJson(entries)
}

/** Forget a plugin's audit trail: its unwritten rows and its stored rows. */
export async function deletePluginAuditLog(pluginId: string): Promise<number> {
  await writer?.discardPlugin(pluginId)
  return deletePluginAuditRows(pluginId)
}

/** Test-only: drop the writer and detach from the guard. */
export function __resetPluginAuditLogStoreForTesting(): void {
  stopActive?.()
  writer?.dispose()
  writer = null
}
