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
 * Losses are never silent: `flush` reports what it could not write, and an
 * export states its range and the matching entries it lacks, in the file and
 * to its caller. Only this window's writer is known: losses from before it
 * started, or in another window, are not.
 *
 * Retention: every write keeps the table at `PLUGIN_AUDIT_LOG_MAX_ROWS` rows;
 * entries older than 90 days go after a write, at most every
 * {@link AUDIT_PRUNE_INTERVAL_MS}.
 */

import { loggers } from "@cognia/logging"
import { registerPendingAccountWriteFlusher } from "@/lib/accounts/pending-write-flush"
import {
  PLUGIN_AUDIT_LOG_RETENTION_DAYS,
  PLUGIN_AUDIT_READ_CHUNK,
  appendPluginAuditRows,
  countPluginAuditRows,
  deletePluginAuditRows,
  listPluginAuditFacets,
  loadPluginAuditRows,
  prunePluginAuditLog,
  queryPluginAuditRows,
  snapshotPluginAuditRows,
  type PluginAuditFacets,
  type PluginAuditLogFilter,
  type PluginAuditLogRow,
} from "@/lib/db/plugin-audit-log"
import {
  getPermissionGuard,
  type PermissionAuditEntry,
  type PermissionGuard,
} from "./permission-guard"

export type { PluginAuditFacets, PluginAuditLogFilter, PluginAuditLogRow }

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
  prune: (options: { before: number }) => Promise<number>
  now: () => number
}

/** What a flush left behind. */
export interface AuditFlushOutcome {
  /** Entries stored while the flush ran. */
  written: number
  /** Entries still waiting to be stored; above zero when the write failed. */
  pending: number
  /** Entries dropped from a full backlog since the writer started. */
  dropped: number
  /** Why the waiting entries could not be written, or null when none wait. */
  error: string | null
}

type AuditEntryKind = Pick<PluginAuditLogRow, "pluginId" | "permission" | "action" | "allowed">

/** Dropped entries of one kind: enough to tell which filters miss them, at a bounded size. */
interface DroppedAuditEntries extends AuditEntryKind {
  count: number
  oldest: number
  newest: number
}

const defaultDeps: AuditLogStoreDeps = {
  append: (rows) => appendPluginAuditRows(rows),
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
  /** When this writer began recording; it knows of no earlier loss. */
  readonly startedAt: number
  private pending: PluginAuditLogRow[] = []
  /** The batch handed to the database, until it lands or is queued again. */
  private writing: PluginAuditLogRow[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  /** The single write loop; while it runs, new rows only append to `pending`. */
  private draining: Promise<void> | null = null
  /** Plugins whose rows were discarded while a batch of theirs was being written. */
  private discardedInFlight: Set<string> | null = null
  private lastPruneAt = 0
  private failureStreak = 0
  private writtenTotal = 0
  private lastError: string | null = null
  private dropped = new Map<string, DroppedAuditEntries>()
  private droppingSinceWrite = false

  constructor(private readonly deps: AuditLogStoreDeps = defaultDeps) {
    this.startedAt = deps.now()
  }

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
    let total = 0
    for (const kind of this.dropped.values()) total += kind.count
    return total
  }

  /**
   * Entries matching `filter` this writer knows are not stored: the rows still
   * queued or being written, and how many were dropped (at most: entries of one
   * kind are counted together, so a time window may count some just outside it).
   */
  unstored(filter: PluginAuditLogFilter): { rows: PluginAuditLogRow[]; dropped: number } {
    let dropped = 0
    for (const kind of this.dropped.values()) {
      if (
        matchesKind(kind, filter) &&
        (filter.since === undefined || kind.newest >= filter.since) &&
        (filter.until === undefined || kind.oldest < filter.until)
      ) {
        dropped += kind.count
      }
    }
    return {
      rows: [...this.writing, ...this.pending].filter((row) => matchesFilter(row, filter)),
      dropped,
    }
  }

  /**
   * Forget a plugin's unwritten rows before its stored rows are deleted.
   * Resolves once no write that still carries its earlier rows is running: a
   * batch already handed to the database either landed (and the caller's
   * delete then removes it) or failed (and is never queued again).
   */
  async discardPlugin(pluginId: string): Promise<void> {
    this.pending = this.pending.filter((row) => row.pluginId !== pluginId)
    for (const [key, kind] of this.dropped) {
      if (kind.pluginId === pluginId) this.dropped.delete(key)
    }
    if (!this.draining) return
    this.discardedInFlight?.add(pluginId)
    await this.draining
  }

  /** Write every pending row now, in batches, through one loop; never rejects. */
  async flush(): Promise<AuditFlushOutcome> {
    const writtenBefore = this.writtenTotal
    this.clearTimer()
    this.startDraining()
    await this.draining
    const pending = this.pending.length + this.writing.length
    return {
      written: this.writtenTotal - writtenBefore,
      pending,
      dropped: this.droppedRows,
      error: pending > 0 ? this.lastError : null,
    }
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
    this.writing = batch
    try {
      await this.deps.append(batch)
      this.writing = []
      this.writtenTotal += batch.length
      this.lastError = null
      this.failureStreak = 0
      this.droppingSinceWrite = false
    } catch (error) {
      this.failureStreak += 1
      this.lastError = error instanceof Error ? error.message : String(error)
      this.writing = []
      // Older rows go back in front; a plugin discarded meanwhile loses them.
      this.pending = [...batch.filter((row) => !discarded.has(row.pluginId)), ...this.pending]
      const dropped = this.enforcePendingCap()
      if (this.failureStreak === 1 || dropped > 0) {
        loggers.plugin.warn("Plugin audit log write failed; the in-memory log still has them", {
          rows: batch.length,
          dropped,
          error: this.lastError,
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
    for (const row of this.pending.splice(0, dropped)) this.countDropped(row)
    if (!this.droppingSinceWrite) {
      this.droppingSinceWrite = true
      loggers.plugin.warn("Plugin audit log backlog is full; dropping the oldest unwritten rows", {
        limit: MAX_PENDING_AUDIT_ROWS,
      })
    }
    return dropped
  }

  private countDropped(row: PluginAuditLogRow): void {
    const { pluginId, permission, action, allowed, timestamp } = row
    const key = JSON.stringify([pluginId, permission, action, allowed])
    const kind = this.dropped.get(key)
    if (!kind) {
      this.dropped.set(key, {
        pluginId,
        permission,
        action,
        allowed,
        count: 1,
        oldest: timestamp,
        newest: timestamp,
      })
      return
    }
    kind.count += 1
    kind.oldest = Math.min(kind.oldest, timestamp)
    kind.newest = Math.max(kind.newest, timestamp)
  }

  private async pruneIfDue(): Promise<void> {
    const now = this.deps.now()
    if (now - this.lastPruneAt < AUDIT_PRUNE_INTERVAL_MS) return
    this.lastPruneAt = now
    try {
      await this.deps.prune({ before: now - PLUGIN_AUDIT_LOG_RETENTION_DAYS * DAY_MS })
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
  const unregister = registerPendingAccountWriteFlusher(async () => {
    const outcome = await active.flush()
    if (outcome.pending) throw new Error(outcome.error ?? "Plugin audit rows remain pending.")
  })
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
    unregister()
    guard.setAuditSink(null)
    if (hasWindow) window.removeEventListener("pagehide", flushNow)
    if (hasDocument) document.removeEventListener("visibilitychange", onVisibility)
    stopActive = null
  }
  return stopActive
}

/**
 * Stop writing through and write what is pending. Safe when not started. The
 * writer retires with its counts: the runtime started next may belong to
 * another account, whose log must not receive or answer for these entries.
 */
export async function stopPluginAuditLogPersistence(): Promise<void> {
  stopActive?.()
  const retired = writer
  writer = null
  if (!retired) return
  const outcome = await retired.flush()
  retired.dispose()
  if (outcome.pending > 0) {
    loggers.plugin.warn("Plugin audit log stopped with entries it could not store", { ...outcome })
  }
}

function matchesKind(entry: AuditEntryKind, filter: PluginAuditLogFilter): boolean {
  return (
    (filter.pluginId === undefined || entry.pluginId === filter.pluginId) &&
    (filter.permission === undefined || entry.permission === filter.permission) &&
    (filter.action === undefined || entry.action === filter.action) &&
    (filter.allowed === undefined || entry.allowed === filter.allowed)
  )
}

function matchesFilter(
  entry: AuditEntryKind & { timestamp: number },
  filter: PluginAuditLogFilter
): boolean {
  return (
    matchesKind(entry, filter) &&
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

/**
 * The plugins and permissions the log can be filtered by: the stored rows'
 * (the ring's when the database cannot be read).
 */
export async function queryPluginAuditFacets(): Promise<
  PluginAuditFacets & { source: "database" | "memory" }
> {
  try {
    return { ...(await listPluginAuditFacets()), source: "database" }
  } catch (error) {
    reportReadFailure(error)
    const rows = memoryRows({})
    return {
      pluginIds: [...new Set(rows.map((row) => row.pluginId))].sort(),
      permissions: [...new Set(rows.map((row) => row.permission))].sort(),
      source: "memory",
    }
  }
}

/**
 * What an export covers and what it lacks. Written into the file (CSV: as JSON
 * in the `context` cell of the first row, whose action is `export`; JSON: as
 * `export`) and returned with it.
 */
export interface PluginAuditExportSummary {
  exportedAt: string
  /** `memory` when the stored log could not be read: only this session's latest entries. */
  source: "database" | "memory"
  filter: Omit<PluginAuditLogFilter, "since" | "until">
  /**
   * The time the file accounts for, both ends included. It starts where the
   * filter does, or at the oldest entry retention still keeps; null when there
   * is no such entry.
   */
  range: { from: string | null; to: string }
  entries: number
  /** False when an entry of the range is known to be missing, or the source is `memory`. */
  complete: boolean
  /** Matching entries known to be missing; null when the source is `memory`. */
  missing: {
    /** Dropped from a full backlog before they could be stored. */
    dropped: number
    /** Recorded but not stored yet; a later export has them once they are. */
    pending: number
    /**
     * Deleted (retention, an uninstall) while the export was being written; at
     * most, since a deleted row's action and outcome can no longer be checked.
     */
    removed: number
  } | null
  /** Losses are known for this window, since it began recording; null when it does not record. */
  lossesKnownSince: string | null
}

export interface PluginAuditExport {
  file: Blob
  summary: PluginAuditExportSummary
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

function csvRecord(cells: readonly string[]): string {
  return cells.map(csvCell).join(",")
}

function auditRowToCsv(row: PluginAuditLogRow): string {
  return csvRecord([
    new Date(row.timestamp).toISOString(),
    row.pluginId,
    row.permission,
    row.action,
    String(row.allowed),
    row.context ?? "",
  ])
}

function auditRowToJson(row: PluginAuditLogRow): string {
  return JSON.stringify({
    timestamp: new Date(row.timestamp).toISOString(),
    pluginId: row.pluginId,
    permission: row.permission,
    action: row.action,
    allowed: row.allowed,
    context: row.context ?? null,
  })
}

const AUDIT_EXPORT_FORMATS = {
  csv: {
    type: "text/csv;charset=utf-8",
    row: auditRowToCsv,
    before: "\r\n",
    between: "\r\n",
    head: (summary: PluginAuditExportSummary) =>
      `${AUDIT_CSV_HEADER}\r\n${csvRecord([
        summary.exportedAt,
        "",
        "",
        "export",
        "",
        JSON.stringify(summary),
      ])}`,
    tail: "",
  },
  json: {
    type: "application/json",
    row: auditRowToJson,
    before: "\n",
    between: ",\n",
    head: (summary: PluginAuditExportSummary) =>
      `{"export":${JSON.stringify(summary)},\n"entries":[`,
    tail: "\n]}\n",
  },
} as const

/** Collects an export's rows as Blobs, so the text of earlier chunks need not stay on the heap. */
class AuditExportBody {
  private readonly chunks: Blob[] = []
  entries = 0

  constructor(private readonly format: "csv" | "json") {}

  add(rows: readonly PluginAuditLogRow[]): void {
    if (rows.length === 0) return
    const { row, before, between } = AUDIT_EXPORT_FORMATS[this.format]
    const lead = this.entries === 0 ? before : between
    this.chunks.push(new Blob([lead + rows.map(row).join(between)]))
    this.entries += rows.length
  }

  finish(summary: PluginAuditExportSummary): PluginAuditExport {
    const { type, head, tail } = AUDIT_EXPORT_FORMATS[this.format]
    return { file: new Blob([head(summary), ...this.chunks, tail], { type }), summary }
  }
}

const isoTime = (timestamp: number) => new Date(timestamp).toISOString()

type ExportFilter = PluginAuditLogFilter & { until: number }

function exportRange(
  { since, until }: ExportFilter,
  oldest: number | null
): PluginAuditExportSummary["range"] {
  const from = oldest === null ? null : Math.max(since ?? -Infinity, oldest)
  return {
    from: from === null || from >= until ? null : isoTime(from),
    to: isoTime(until - 1),
  }
}

async function exportStoredEntries(
  filter: ExportFilter,
  format: "csv" | "json",
  exportedAt: number
): Promise<PluginAuditExport> {
  // Taken together with `exportedAt`, before the first await: every entry this
  // window recorded until now is then stored, or among these.
  const unstored = writer?.unstored(filter)
  const { ids, oldestStored } = await snapshotPluginAuditRows(filter)
  const covered = new Set(unstored?.rows.length ? ids : [])
  const pending = unstored?.rows.filter((row) => !covered.has(row.id)).length ?? 0
  const body = new AuditExportBody(format)
  let removed = 0
  for (let at = 0; at < ids.length; at += PLUGIN_AUDIT_READ_CHUNK) {
    const chunk = await loadPluginAuditRows(ids.slice(at, at + PLUGIN_AUDIT_READ_CHUNK), filter)
    body.add(chunk.rows)
    removed += chunk.removed
  }
  const { since: _since, until: _until, ...rest } = filter
  const dropped = unstored?.dropped ?? 0
  return body.finish({
    exportedAt: isoTime(exportedAt),
    source: "database",
    filter: rest,
    range: exportRange(filter, oldestStored),
    entries: body.entries,
    complete: dropped + pending + removed === 0,
    missing: { dropped, pending, removed },
    lossesKnownSince: writer ? isoTime(writer.startedAt) : null,
  })
}

function exportMemoryEntries(
  filter: ExportFilter,
  format: "csv" | "json",
  exportedAt: number
): PluginAuditExport {
  const rows = memoryRows(filter)
  const body = new AuditExportBody(format)
  body.add(rows)
  const { since: _since, until: _until, ...rest } = filter
  return body.finish({
    exportedAt: isoTime(exportedAt),
    source: "memory",
    filter: rest,
    range: exportRange(filter, rows.at(-1)?.timestamp ?? null),
    entries: body.entries,
    complete: false,
    missing: null,
    lossesKnownSince: writer ? isoTime(writer.startedAt) : null,
  })
}

/**
 * Every matching entry, newest first, as a CSV or JSON file, with what it
 * covers. Pending entries are written first so the export includes the last
 * second of activity. The rows are fixed when the export starts and loaded in
 * chunks, so entries recorded meanwhile are left for the next export.
 */
export async function exportPluginAuditLog(
  filter: PluginAuditLogFilter,
  format: "csv" | "json"
): Promise<PluginAuditExport> {
  await writer?.flush()
  const exportedAt = Date.now()
  const bounded = {
    ...filterOnly(filter),
    until: Math.min(filter.until ?? Infinity, exportedAt + 1),
  }
  try {
    return await exportStoredEntries(bounded, format, exportedAt)
  } catch (error) {
    reportReadFailure(error)
    return exportMemoryEntries(bounded, format, exportedAt)
  }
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
