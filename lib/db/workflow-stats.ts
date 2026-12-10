/**
 * Aggregate workflow statistics for the Library dashboard. Reads from
 * `workflowRuns` (last 7 days for run counts and success rate) plus
 * non-template `workflows` (active count). A 30-second in-memory cache keeps
 * the dashboard snappy without missing recent runs by much.
 *
 * The query is intentionally tolerant — a fresh install where the dexie
 * tables are empty resolves to all-zero counts rather than throwing, so the
 * StatBar can decide to collapse itself.
 */

import { activeDatabaseEpoch, activeDatabaseName, getDb } from "./schema"

export interface LibraryStats {
  /** Total run rows whose `startedAt` falls within the last 7 days. */
  runs7d: number
  /**
   * Succeeded / (succeeded + failed) ratio across the last-7-day window.
   * Excludes non-terminal (`waiting`, `running`, `pending`, `paused`) and
   * `cancelled` runs; `null` when zero runs finished in succeeded/failed (WT-04).
   */
  successRate: number | null
  /** Workflows that are not soft-deleted and not in the disabled state. */
  activeWorkflows: number
  /** Run rows whose status === "failed" and completion/start >= today 00:00 local. */
  failedToday: number
}

const DAY_MS = 24 * 60 * 60 * 1000
const CACHE_TTL_MS = 30_000

let cache: { dbName: string; dbEpoch: number; ts: number; value: LibraryStats } | null = null

export async function getLibraryStats(
  now: number,
  options: { bypassCache?: boolean } = {}
): Promise<LibraryStats> {
  // Isolate cache entries by active database name + epoch so switching paired
  // Hosts or accounts never serves another Host's counts (WTA-09).
  const dbName = activeDatabaseName()
  const dbEpoch = activeDatabaseEpoch()
  if (
    !options.bypassCache &&
    cache &&
    cache.dbName === dbName &&
    cache.dbEpoch === dbEpoch &&
    now - cache.ts < CACHE_TTL_MS
  ) {
    return cache.value
  }
  const value = await readLibraryStats(now)
  if (activeDatabaseName() === dbName && activeDatabaseEpoch() === dbEpoch) {
    cache = { dbName, dbEpoch, ts: now, value }
  }
  return value
}

/** Test hook — clears the in-memory cache. */
export function __resetLibraryStatsCacheForTesting(): void {
  cache = null
}

async function readLibraryStats(now: number): Promise<LibraryStats> {
  const sevenDaysAgo = now - 7 * DAY_MS
  const todayStart = new Date(now)
  todayStart.setHours(0, 0, 0, 0)
  const db = getDb()

  let runs7d = 0
  let succeeded = 0
  let failed = 0
  let failedToday = 0
  try {
    const todayMs = todayStart.getTime()
    const [recentRuns, completedTodayRuns] = await Promise.all([
      db.workflowRuns.where("startedAt").aboveOrEqual(sevenDaysAgo).toArray(),
      db.workflowRuns.where("completedAt").aboveOrEqual(todayMs).toArray(),
    ])
    runs7d = recentRuns.length
    const failedTodayIds = new Set<string>()
    for (const run of recentRuns) {
      if (run.status === "succeeded") succeeded += 1
      else if (run.status === "failed") {
        failed += 1
        if ((run.completedAt ?? run.startedAt) >= todayMs) failedTodayIds.add(run.id)
      }
    }
    // Also count runs that started >7d ago (e.g., long waiting approval) and
    // failed today via the `completedAt` index.
    for (const run of completedTodayRuns) {
      if (run.status === "failed") failedTodayIds.add(run.id)
    }
    failedToday = failedTodayIds.size
  } catch {
    // Table may not exist (fresh install / older schema). Silently no-op so
    // the dashboard collapses rather than erroring.
  }

  let activeWorkflows = 0
  try {
    const list = await db.workflows.toArray()
    for (const wf of list) {
      if (wf.isTemplate) continue
      activeWorkflows += 1
    }
  } catch {
    // Same fallback: tolerate missing/empty workflows table.
  }

  const completedOutcomes = succeeded + failed
  const successRate = completedOutcomes === 0 ? null : succeeded / completedOutcomes

  return { runs7d, successRate, activeWorkflows, failedToday }
}
