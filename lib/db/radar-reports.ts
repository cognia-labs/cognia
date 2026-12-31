/**
 * CRUD layer for the `radarReports` Dexie table (v96) — Attention Radar
 * output. Written by `lib/radar/radar-runner.ts`; read by
 * Settings → Attention Radar through `useLiveQuery`.
 */

import Dexie, { type Table } from "dexie"
import type { RadarDismissal, RadarReport } from "@cognia/plugin-contract/types/radar/index"
import { activeDatabaseEpoch, activeDatabaseName, getDb } from "./schema"

export class RadarAccountChangedError extends Error {
  readonly code = "radar_account_changed"
  constructor(
    readonly expectedDatabase: string,
    readonly activeDatabase: string
  ) {
    super(`radar write for ${expectedDatabase} refused: ${activeDatabase} is active`)
    this.name = "RadarAccountChangedError"
  }
}

export interface RadarDatabaseGuard {
  expectDatabase?: string
  expectEpoch?: number
  /**
   * Checked in the transaction that stores the report, over `tables`: refuse to
   * persist (`return null`) when what it was written from was deleted or
   * changed, or may no longer be read. Its prose and proposals derive from that
   * and must not land in storage (B1).
   */
  stillHolds?: { tables: readonly Table[]; check: () => Promise<boolean> }
}

function assertRadarDatabase(db: { name: string }, guard?: RadarDatabaseGuard): void {
  if (!guard) return
  const currentName = db.name
  if (guard.expectDatabase !== undefined && currentName !== guard.expectDatabase) {
    throw new RadarAccountChangedError(guard.expectDatabase, currentName)
  }
  if (guard.expectEpoch !== undefined && activeDatabaseEpoch() !== guard.expectEpoch) {
    throw new RadarAccountChangedError(guard.expectDatabase ?? currentName, activeDatabaseName())
  }
}

/** Tells that two reports suggest the same thing; `null` for a suggestion like no other. */
export type RadarSuggestionKey = (report: RadarReport, actionIndex: number) => string | null

/** The actions the person has not said anything to. */
function undecidedActions(row: RadarReport): number[] {
  // A report without `suggestions` has one `pending` suggestion per action.
  if (row.suggestions === undefined) return row.actions.map((_, index) => index)
  return row.suggestions.flatMap((suggestion) =>
    suggestion.status === "pending" ? [suggestion.actionIndex] : []
  )
}

/**
 * Whether a report still leads somewhere: to an accepted commitment, or to an
 * undecided suggestion that no newer report made again. One that was made again
 * is listed and decided there.
 */
function isStillNeeded(
  row: RadarReport,
  newer: ReadonlyMap<string, { told: boolean }>,
  keyOf: RadarSuggestionKey
): boolean {
  if (row.suggestions?.some((suggestion) => suggestion.status === "accepted")) return true
  return undecidedActions(row).some((index) => {
    const again = newer.get(keyOf(row, index) ?? "")
    // Only the older report may know that the person was told of it.
    return !again || (row.toldAt !== undefined && !again.told)
  })
}

export async function saveRadarReport(
  report: RadarReport,
  guard?: RadarDatabaseGuard
): Promise<RadarReport | null> {
  if (guard) {
    assertRadarDatabase({ name: activeDatabaseName() }, guard)
  }
  const db = getDb()
  assertRadarDatabase(db, guard)
  const { stillHolds } = guard ?? {}
  return db.transaction("rw", [db.radarReports, ...(stillHolds?.tables ?? [])], async () => {
    assertRadarDatabase(db, guard)
    // `null`, so the caller can regenerate cleanly from what is left (B1).
    if (stillHolds && !(await stillHolds.check())) return null
    await db.radarReports.put(report)
    return report
  })
}

/** Note that the person knows of the report's suggestions, the first time they do. */
export async function markRadarReportTold(id: string, at = Date.now()): Promise<void> {
  await getDb()
    .radarReports.where("id")
    .equals(id)
    .filter((report) => report.toldAt === undefined)
    .modify({ toldAt: at })
}

export async function getRadarReport(id: string): Promise<RadarReport | undefined> {
  return getDb().radarReports.get(id)
}

/** Most-recent report for a scope, or undefined. */
export async function getLatestRadarReport(
  scope = "self",
  guard?: RadarDatabaseGuard
): Promise<RadarReport | undefined> {
  if (guard) {
    assertRadarDatabase({ name: activeDatabaseName() }, guard)
  }
  const db = getDb()
  assertRadarDatabase(db, guard)
  return db.radarReports
    .where("[scope+generatedAt]")
    .between([scope, Dexie.minKey], [scope, Dexie.maxKey])
    .last()
}

/** What the history picker shows of a report. */
export type RadarReportSummary = Pick<RadarReport, "id" | "generatedAt" | "verdict">

export interface RadarReportHistory {
  /** Newest first. */
  rows: RadarReportSummary[]
  /** How many reports are stored. */
  total: number
}

/**
 * The newest `limit` reports, as the history picker lists them. Reports with a
 * decision on them are kept for good, so the list is read a page at a time.
 */
export async function listRadarReportHistory(limit: number): Promise<RadarReportHistory> {
  const { radarReports } = getDb()
  const [rows, total] = await Promise.all([
    radarReports.orderBy("generatedAt").reverse().limit(limit).toArray(),
    radarReports.count(),
  ])
  return {
    rows: rows.map(({ id, generatedAt, verdict }) => ({ id, generatedAt, verdict })),
    total,
  }
}

/** A dismissal is forgotten after this long, or earlier when what it was about changes. */
const DISMISSAL_KEPT_MS = 180 * 86_400_000

/** The dismissals of reports about to go, with those `newest` keeps already. */
function carriedDismissals(
  newest: RadarReport,
  leaving: readonly RadarReport[],
  now: number
): RadarDismissal[] {
  const kept = new Map<string, number>()
  for (const report of [newest, ...leaving]) {
    for (const { key, at } of [
      ...(report.dismissals ?? []),
      ...(report === newest ? [] : (report.suggestions ?? [])).flatMap((row) =>
        row.status === "dismissed" && row.key ? [{ key: row.key, at: row.decidedAt ?? now }] : []
      ),
    ]) {
      if (now - at <= DISMISSAL_KEPT_MS) kept.set(key, Math.max(at, kept.get(key) ?? 0))
    }
  }
  return [...kept].map(([key, at]) => ({ key, at }))
}

/** Trim to the newest `keep` reports and those still needed (called after each write). */
export async function pruneRadarReports(
  keyOf: RadarSuggestionKey,
  keep = 20,
  guard?: RadarDatabaseGuard
): Promise<number> {
  if (guard) {
    assertRadarDatabase({ name: activeDatabaseName() }, guard)
  }
  const db = getDb()
  assertRadarDatabase(db, guard)
  return db.transaction("rw", db.radarReports, async () => {
    assertRadarDatabase(db, guard)
    const [newest, ...older] = await db.radarReports.orderBy("generatedAt").reverse().toArray()
    const newer = new Map<string, { told: boolean }>()
    const note = (row: RadarReport) => {
      for (const index of row.actions.keys()) {
        const key = keyOf(row, index)
        if (key !== null) {
          newer.set(key, { told: row.toldAt !== undefined || newer.get(key)?.told === true })
        }
      }
    }
    note(newest)
    const leaving = older.filter((row, index) => {
      if (index >= keep - 1 && !isStillNeeded(row, newer, keyOf)) return true
      note(row)
      return false
    })
    if (leaving.length === 0) return 0
    // The text of a report goes; that the person said no to something does not.
    const dismissals = carriedDismissals(newest, leaving, Date.now())
    if (dismissals.length > 0) await db.radarReports.update(newest.id, { dismissals })
    await db.radarReports.bulkDelete(leaving.map((row) => row.id))
    return leaving.length
  })
}
