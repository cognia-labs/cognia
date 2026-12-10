import { getBehaviorTelemetrySettings } from "@/lib/telemetry/events/settings"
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

async function applyRetentionInTransaction(
  table: ReturnType<typeof getDb>["behaviorEvents"],
  retention: BehaviorEventRetention,
  now: number
): Promise<number> {
  const maxAgeDays = Math.max(1, retention.maxAgeDays)
  const cutoff = now - maxAgeDays * MS_PER_DAY
  let removed = await table.where("at").below(cutoff).delete()

  // Also honor stricter per-row expiry windows stamped at write time (audit F03).
  removed += await table
    .filter((row) => typeof row.expiresAt === "number" && row.expiresAt <= now)
    .delete()

  const maxEntries = Math.max(1, Math.floor(retention.maxEntries))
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
  now: number = Date.now()
): Promise<number> {
  const effective = retention ?? defaultBehaviorEventRetention()
  const table = getDb().behaviorEvents
  return table.db.transaction("rw", table, () => applyRetentionInTransaction(table, effective, now))
}

export async function appendBehaviorEvent(
  draft: BehaviorEventDraft,
  retention?: BehaviorEventRetention
): Promise<BehaviorEventRow> {
  const now = Date.now()
  const at = draft.at ?? now
  const expiresAt =
    draft.expiresAt ?? (retention ? at + Math.max(1, retention.maxAgeDays) * MS_PER_DAY : undefined)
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
    await applyRetentionInTransaction(table, retention, now)
  })
  return row
}

export async function listBehaviorEvents(
  limit = 1000,
  retention?: BehaviorEventRetention
): Promise<BehaviorEventRow[]> {
  await pruneBehaviorEvents(retention)
  const query = getDb().behaviorEvents.orderBy("at").reverse()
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
