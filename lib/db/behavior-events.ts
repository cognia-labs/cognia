import {
  DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
  getBehaviorTelemetrySettings,
} from "@/lib/telemetry/events/settings"
import { getDb } from "./schema"
import type { BehaviorEventRow } from "./behavior-event-types"

const MS_PER_DAY = 24 * 60 * 60 * 1000

export type BehaviorEventDraft = Omit<BehaviorEventRow, "id" | "at"> &
  Partial<Pick<BehaviorEventRow, "id" | "at">>

export interface BehaviorEventRetention {
  maxEntries: number
  maxAgeDays: number
}

function defaultBehaviorEventRetention(): BehaviorEventRetention {
  const settings = getBehaviorTelemetrySettings()
  return {
    maxEntries: settings.maxStoredEvents,
    maxAgeDays: settings.retentionDays,
  }
}

function sanitizeMaxAgeDays(value: number): number {
  return Number.isFinite(value)
    ? Math.max(1, value)
    : DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.retentionDays
}

function sanitizeMaxEntries(value: number): number {
  return Number.isFinite(value)
    ? Math.max(1, Math.floor(value))
    : DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.maxStoredEvents
}

async function applyRetentionInTransaction(
  table: ReturnType<typeof getDb>["behaviorEvents"],
  retention: BehaviorEventRetention,
  now: number,
  options: { scanPerRowExpiry?: boolean } = {}
): Promise<number> {
  const maxAgeDays = sanitizeMaxAgeDays(retention.maxAgeDays)
  const cutoff = now - maxAgeDays * MS_PER_DAY
  let removed = await table.where("at").below(cutoff).delete()

  // Scan per-row `expiresAt` on read/export/central-sweep boundaries (not every
  // hot-path append) so rows stamped with a stricter prior window still expire
  // without an unindexed full-table scan per event write (audit F03).
  if (options.scanPerRowExpiry) {
    removed += await table
      .filter((row) => typeof row.expiresAt === "number" && row.expiresAt <= now)
      .delete()
  }

  const maxEntries = sanitizeMaxEntries(retention.maxEntries)
  const overflow = (await table.count()) - maxEntries
  if (overflow > 0) {
    const oldestIds = (await table.orderBy("at").limit(overflow).primaryKeys()) as string[]
    await table.bulkDelete(oldestIds)
    removed += oldestIds.length
  }
  return removed
}

/**
 * Prune expired and overflow local behavior events without requiring a new
 * event write (audit F03). Called by read/export boundaries, retention setting
 * updates, and the central storage-retention sweeper.
 */
export async function pruneBehaviorEvents(
  retention?: BehaviorEventRetention,
  now: number = Date.now(),
  db = getDb()
): Promise<number> {
  const effective = retention ?? defaultBehaviorEventRetention()
  const table = db.behaviorEvents
  return table.db.transaction("rw", table, () =>
    applyRetentionInTransaction(table, effective, now, { scanPerRowExpiry: true })
  )
}

export async function appendBehaviorEvent(
  draft: BehaviorEventDraft,
  retention?: BehaviorEventRetention
): Promise<BehaviorEventRow> {
  const now = Date.now()
  const at = draft.at ?? now
  const expiresAt =
    draft.expiresAt ??
    (retention ? at + sanitizeMaxAgeDays(retention.maxAgeDays) * MS_PER_DAY : undefined)
  const row: BehaviorEventRow = {
    id: draft.id ?? crypto.randomUUID(),
    eventName: draft.eventName,
    at,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    sessionId: draft.sessionId,
    attributes: draft.attributes,
  }
  const table = getDb().behaviorEvents
  await table.db.transaction("rw", table, async () => {
    await table.add(row)
    if (!retention) return
    await applyRetentionInTransaction(table, retention, now, { scanPerRowExpiry: false })
  })
  return row
}

export async function listBehaviorEvents(
  limit = 1000,
  retention?: BehaviorEventRetention
): Promise<BehaviorEventRow[]> {
  const db = getDb()
  await pruneBehaviorEvents(retention, Date.now(), db)
  const query = db.behaviorEvents.orderBy("at").reverse()
  return limit > 0 ? query.limit(limit).toArray() : query.toArray()
}

export type BehaviorEventExportFormat = "json" | "csv"

function csvCell(value: unknown): string {
  const text = value == null ? "" : String(value)
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export async function exportBehaviorEvents(
  format: BehaviorEventExportFormat = "json",
  retention?: BehaviorEventRetention
): Promise<string> {
  const rows = await listBehaviorEvents(0, retention)
  if (format === "json") {
    const publicRows = rows.map(({ expiresAt: _expiresAt, ...rest }) => rest)
    return JSON.stringify(publicRows, null, 2)
  }

  const header = ["id", "eventName", "at", "sessionId", "attributes"]
  const lines = rows.map((row) =>
    [row.id, row.eventName, row.at, row.sessionId, JSON.stringify(row.attributes)]
      .map(csvCell)
      .join(",")
  )
  return [header.join(","), ...lines].join("\r\n") + "\r\n"
}

export async function clearBehaviorEvents(): Promise<void> {
  await getDb().behaviorEvents.clear()
}
