/**
 * CRUD layer for the `radarReports` Dexie table (v96) — Attention Radar
 * output. Written by `lib/radar/radar-runner.ts`; read by
 * Settings → Attention Radar through `useLiveQuery`.
 */

import Dexie from "dexie"
import { isMemoryEligibleForRetrieval } from "@cognia/memory/retrieve/retriever"
import type { RadarReport } from "@cognia/plugin-contract/types/radar/index"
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
   * Re-verify `report.sources` inside the commit transaction (B1): refuse to
   * persist (`return null`) when any verified memory or capture source was
   * deleted, tombstoned, or rendered ineligible while the model ran, so prose
   * (`verdict`, `atAGlance`, `infoDiet`, `subconscious`, `blindSpots`) and
   * proposals derived from forgotten data never land in storage.
   */
  verifyLiveSources?: boolean
  now?: number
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

function hasRetainedSuggestion(row: RadarReport): boolean {
  if (row.suggestions !== undefined) {
    return row.suggestions.some((suggestion) => suggestion.status !== "dismissed")
  }
  // A report without `suggestions` has one `pending` suggestion per action.
  return row.actions.length > 0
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
  if (!guard?.verifyLiveSources || !report.sources || report.sources.length === 0) {
    await db.transaction("rw", db.radarReports, async () => {
      assertRadarDatabase(db, guard)
      await db.radarReports.put(report)
    })
    return report
  }

  const now = guard.now ?? Date.now()
  return db.transaction(
    "rw",
    [db.radarReports, db.memories, db.syncTombstones, db.capturedItems],
    async () => {
      assertRadarDatabase(db, guard)
      const sources = report.sources ?? []
      const memoryIds = sources.filter((s) => s.source === "memory").map((s) => s.id)
      const captureIds = sources.filter((s) => s.source === "capture").map((s) => s.id)
      const [memoryRows, tombstoneRows, captureRows] = await Promise.all([
        memoryIds.length > 0 ? db.memories.bulkGet(memoryIds) : Promise.resolve([]),
        memoryIds.length > 0
          ? db.syncTombstones.bulkGet(memoryIds.map((id): ["memories", string] => ["memories", id]))
          : Promise.resolve([]),
        captureIds.length > 0 ? db.capturedItems.bulkGet(captureIds) : Promise.resolve([]),
      ])

      const liveMemoryIds = new Set<string>()
      memoryIds.forEach((id, idx) => {
        const mem = memoryRows[idx]
        const tombstoned = tombstoneRows[idx] !== undefined
        if (mem && !tombstoned && isMemoryEligibleForRetrieval(mem, now)) {
          liveMemoryIds.add(id)
        }
      })
      const liveCaptureIds = new Set<string>()
      captureIds.forEach((id, idx) => {
        if (captureRows[idx] !== undefined) {
          liveCaptureIds.add(id)
        }
      })

      const allSourcesSurvive = sources.every((source) =>
        source.source === "memory"
          ? liveMemoryIds.has(source.id)
          : source.source === "capture"
            ? liveCaptureIds.has(source.id)
            : true
      )

      // Any deleted, tombstoned, or ineligible source taints free-text fields
      // (`verdict`, `atAGlance`, `infoDiet`, `subconscious`, `blindSpots`) and
      // action proposals generated from that corpus. Discard at commit (`null`)
      // so the caller can regenerate cleanly from surviving sources alone (B1).
      if (!allSourcesSurvive) {
        return null
      }

      await db.radarReports.put(report)
      return report
    }
  )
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

/** Trim to the newest `keep` reports (called after each write). */
export async function pruneRadarReports(keep = 20, guard?: RadarDatabaseGuard): Promise<number> {
  if (guard) {
    assertRadarDatabase({ name: activeDatabaseName() }, guard)
  }
  const db = getDb()
  assertRadarDatabase(db, guard)
  return db.transaction("rw", db.radarReports, async () => {
    assertRadarDatabase(db, guard)
    const rows = await db.radarReports.orderBy("generatedAt").reverse().offset(keep).toArray()
    // Decisions and accepted commitments remain reachable after newer reports,
    // including legacy reports whose actions synthesize pending suggestions.
    const ids = rows.filter((row) => !hasRetainedSuggestion(row)).map((row) => row.id)
    if (ids.length === 0) return 0
    await db.radarReports.bulkDelete(ids as string[])
    return ids.length
  })
}
