/**
 * Storage retention sweeper — the upper-bound time window for otherwise
 * unbounded Dexie tables.
 *
 * Several tables self-cap with an LRU ring buffer (audit logs, telemetry), but
 * `agentTraces` has neither a cap nor a scheduled prune: its `pruneOlderThan`
 * helper existed yet had no production caller, so spans accumulated forever and
 * every read fell back to a full-table scan justified by a "low thousands of
 * rows" assumption nothing enforced. This module enforces it.
 *
 * Mirrors `lib/automation/audit-retention.ts`:
 *  - `pruneRetainedTables(days)` — one-shot prune of every {@link RetentionTarget}
 *    older than `now() - days`. `days <= 0` means "keep everything". Returns the
 *    per-target removed counts so a diagnostics surface can show how hard
 *    retention is cutting.
 *  - `startStorageRetentionSweeper()` — boot-time wiring: an initial prune plus a
 *    daily `setInterval`, returning an unsubscribe handle. Each sweep re-reads
 *    the live `storageRetention.traceRetentionDays` so a Settings change takes
 *    effect on the next sweep. Never throws.
 */

import { pruneOlderThan as pruneAgentTraces } from "@/lib/db/agent-traces"
import { pruneActionReviewReceipts } from "@/lib/db/action-review-receipts"
import { deleteExpiredEvalArtifacts } from "@/lib/db/eval-lab"
import { purgeOcrCacheOlderThan } from "@/lib/db/ocr-results"
import { pruneExpiredWorkSubmissionPayloads } from "@/lib/db/work-submissions"
import { recoverEvalQueueOnStartup } from "@/lib/ai/eval/recovery"
import { pruneTombstones } from "@/lib/db/tombstones"
import { getSettings, DEFAULTS } from "@/lib/db/settings"
import { centralRetentionExecutorIds, policyForTable } from "@/lib/data-governance/table-catalog"
import { pruneWorkflowRunHistoryTiered } from "@/lib/workflow/runs/run-retention"
import { pruneOnlineEvalData } from "@/lib/db/eval-online"
import { pruneMemoryGovernanceData } from "@/lib/db/memory-governance"
import { pruneRetrievalControlData } from "@/lib/db/retrieval-control"
import { pruneSettledVideoJobs } from "@/lib/db/media-generation-jobs"
import { purgeOrphanedSessionSideChats } from "@/lib/db/session-aside-orphans"
import { pruneNotificationDelivery } from "@/lib/db/notification-delivery-retention"
import { pruneBehaviorEvents } from "@/lib/db/behavior-events"
import { getBehaviorTelemetrySettings } from "@/lib/telemetry/events/settings"
import { getDb } from "@/lib/db/schema"
import { uniqueIndexKeys } from "@/lib/db/unique-keys"
import { pruneSessionUsageOlderThan } from "@/lib/db/session-usage"
import { pruneProviderCostOlderThan } from "@/lib/db/provider-cost-daily"
import { resolvePreferences } from "@/lib/notifications/preferences"
import {
  SITE_ARTIFACT_GC_DEFAULTS,
  collectUnreferencedSiteArtifacts,
} from "@/lib/sites/artifact-gc"

const MS_PER_DAY = 86_400_000
/** Re-sweep cadence — once per day matches the resolution of `traceRetentionDays`. */
export const RETENTION_SWEEP_INTERVAL_MS = MS_PER_DAY

export type Unsubscribe = () => void

/** A prunable table: `prune` deletes every row older than the absolute epoch
 * cutoff and returns the count removed. */
export interface RetentionTarget {
  id: string
  policy?: "configured-window" | "row-expiry"
  prune: (cutoffEpochMs: number) => Promise<number | RetentionOutcome>
}

export type RetentionStatus =
  "completed" | "completed-no-work" | "partial" | "blocked" | "off" | "failed" | "unknown"
export type RetentionReason =
  | "settings-unavailable"
  | "configured-off"
  | "prune-failed"
  | "file-delete-failed"
  | "file-metadata-unknown"
  | "vault-locked"
  | "cleanup-pending"
  | "unsupported-host"
export interface RetentionOutcome {
  removed: number
  status: RetentionStatus
  reason?: RetentionReason
  failed?: number
  stages?: Array<Omit<RetentionResult, "stages">>
}

function completed(removed: number): RetentionOutcome {
  return { removed, status: removed > 0 ? "completed" : "completed-no-work" }
}

/** The tables the sweeper manages. Extensible — add a `{ id, prune }` entry to
 * bring another unbounded table under the same time-window policy. */
/**
 * How long a SETTLED online-eval work item is kept so a "skipped for budget"
 * decision can still be explained. Shorter than the table's declared window,
 * which bounds the unsettled rows and is therefore the outer bound the
 * governance catalog records.
 */
const SETTLED_QUEUE_RETENTION_DAYS = 7

const RETENTION_EXECUTORS: Record<string, Omit<RetentionTarget, "id">> = {
  // Each receipt carries its own expiry, stamped at write time; the sweep only
  // deletes past it. Without this entry the prune had no caller, and the only
  // bound on the table was its row cap.
  actionReviewReceipts: {
    policy: "row-expiry",
    prune: async () => completed(await pruneActionReviewReceipts()),
  },
  usageHistory: {
    policy: "row-expiry",
    prune: async () => {
      const db = getDb()
      const now = Date.now()
      // Raw events use an exact epoch cutoff; daily rollups retain the entire
      // boundary local day. Neither ledger receipts nor today's budget is rebuilt.
      // Both indexed prunes commit together or both retry on the next daily sweep.
      return db.transaction("rw", db.sessionUsage, db.providerCostDaily, async () => {
        const assertCurrent = () => {
          if (getDb() !== db) throw new Error("retention_owner_changed")
        }
        assertCurrent()
        const usage = await pruneSessionUsageOlderThan(
          policyForTable("sessionUsage")?.retentionPolicy.days ?? 90,
          now
        )
        assertCurrent()
        const cost = await pruneProviderCostOlderThan(
          policyForTable("providerCostDaily")?.retentionPolicy.days ?? 90,
          now
        )
        assertCurrent()
        return usage + cost
      })
    },
  },
  managedDesktopDeletion: {
    policy: "row-expiry",
    prune: async () => {
      const { retryManagedDesktopResultDeletions } =
        await import("@/lib/automation/managed-desktop-result-deletion")
      const report = { blocked: 0, failed: 0 }
      const removed = await retryManagedDesktopResultDeletions(report)
      if (report.blocked) return { removed, status: "blocked", reason: "vault-locked" }
      if (report.failed)
        return {
          removed,
          status: removed ? "partial" : "blocked",
          reason: "cleanup-pending",
          failed: report.failed,
        }
      return completed(removed)
    },
  },
  syncTombstones: {
    policy: "row-expiry",
    prune: () => pruneTombstones(),
  },
  // ADR-0115's memory and retrieval control planes. Both prune functions were
  // written, tested, and then never called from anywhere, so `memoryJobs`,
  // `memoryAuditEvents`, `retrievalJobs` and `retrievalTraces` grew without
  // bound. Their windows are internal policy (30 days for a clean outcome, 90
  // for a failure, 180 for audit, plus row caps), not the user's trace slider,
  // so they compute their own cutoffs and this is `row-expiry`.
  memoryGovernance: {
    policy: "row-expiry",
    prune: async () => {
      const report = await pruneMemoryGovernanceData(Date.now())
      return report.jobsDeleted + report.auditsDeleted + report.orphanEvidenceDeleted
    },
  },
  // ADR-0205: failed / cancelled / timed-out video jobs, 30 days after they
  // settle. The window is the catalog's, not the user's trace slider.
  mediaGenerationJobs: {
    policy: "row-expiry",
    prune: async () => {
      // A workflow job's video is a file under AppData; it goes with its row.
      const { removeAppDataFile } = await import("@/lib/tauri/app-data-files")
      const rowReport = { failed: 0 }
      const pruned = await pruneSettledVideoJobs(
        Date.now() -
          (policyForTable("mediaGenerationJobs")?.retentionPolicy.days ?? 30) * MS_PER_DAY,
        removeAppDataFile,
        rowReport
      )
      // Then the video files no row accounts for: a dropped database's, an
      // orphan whose removal failed, a crash's staging copy. A file sweep that
      // fails must not report the row prune as failed.
      const { sweepVideoAppData } = await import("@/lib/ai/media/video-jobs/app-data-sweep")
      const stages: NonNullable<RetentionOutcome["stages"]> = [
        {
          id: "rows",
          ...completed(pruned),
          ...(rowReport.failed
            ? ({
                status: "partial",
                reason: "file-delete-failed",
                failed: rowReport.failed,
              } as const)
            : {}),
        },
      ]
      const fileReport = { failed: 0, unknown: 0, skipped: false, removed: 0 }
      try {
        const files = await sweepVideoAppData(undefined, fileReport)
        const removed = files.databaseDirectories + files.orphanVideos + files.staleStagingCopies
        stages.push({
          id: "files",
          ...completed(removed),
          ...(fileReport.skipped
            ? ({ status: "off", reason: "unsupported-host" } as const)
            : fileReport.failed
              ? ({
                  status: "partial",
                  reason: "file-delete-failed",
                  failed: fileReport.failed,
                } as const)
              : fileReport.unknown
                ? ({ status: "unknown", reason: "file-metadata-unknown" } as const)
                : {}),
        })
      } catch {
        stages.push({
          id: "files",
          removed: fileReport.removed,
          status: fileReport.removed ? "partial" : "failed",
          reason: "prune-failed",
        })
      }
      const removed = stages.reduce((total, stage) => total + stage.removed, 0)
      const incomplete = stages.find((stage) =>
        ["partial", "failed", "unknown"].includes(stage.status)
      )
      return {
        ...completed(removed),
        stages,
        ...(incomplete ? ({ status: "partial", reason: incomplete.reason } as const) : {}),
      }
    },
  },
  retrievalControl: {
    policy: "row-expiry",
    prune: async () => {
      const report = await pruneRetrievalControlData(Date.now())
      return report.jobsDeleted + report.tracesDeleted
    },
  },
  // Sites build archives (ADR-0084). The cutoff carries the configured window;
  // the reference rules — serving deployments, the rollback target, anything
  // behind an unfinished operation — are the collector's own and are not
  // negotiable by a setting.
  siteArtifacts: {
    policy: "configured-window",
    prune: async (cutoff) => {
      const now = Date.now()
      const report = await collectUnreferencedSiteArtifacts({
        now,
        keepDays: Math.max(0, (now - cutoff) / MS_PER_DAY),
        keepReadyVersionsPerSite: SITE_ARTIFACT_GC_DEFAULTS.keepReadyVersionsPerSite,
      })
      return report.deletedDigests.length
    },
  },
  agentTraces: {
    policy: "configured-window",
    prune: (cutoff) => pruneAgentTraces(cutoff),
  },
  // Local behavior events follow the user's behavior-telemetry retention policy
  // even when collection is disabled or idle (audit F03).
  behaviorEvents: {
    policy: "row-expiry",
    prune: async () => {
      const settings = await getSettings()
      const policy = settings.behaviorTelemetry ?? getBehaviorTelemetrySettings()
      return pruneBehaviorEvents({
        maxAgeDays: policy.retentionDays,
        maxEntries: policy.maxStoredEvents,
      })
    },
  },
  // Notification V2's delivery ledger (ADR-0190) follows the inbox's own
  // window, read live so a Settings change lands on the next sweep. `0` keeps
  // everything, the same as it does for the inbox.
  notificationDelivery: {
    policy: "row-expiry",
    prune: async () => {
      const maxAgeMs = await readNotificationRetentionMs()
      if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0)
        return { removed: 0, status: "off", reason: "configured-off" }
      const now = Date.now()
      const report = await pruneNotificationDelivery({ cutoff: now - maxAgeMs, now })
      return (
        report.intentsCompacted +
        report.attemptsDeleted +
        report.timersDeleted +
        report.aggregateMembersDeleted +
        report.publicationsDeleted
      )
    },
  },
  evalArtifacts: {
    policy: "row-expiry",
    prune: async () => {
      const removed = await deleteExpiredEvalArtifacts()
      return removed.samplesDeleted + removed.assetsDeleted
    },
  },
  ocrResults: {
    policy: "configured-window",
    prune: (cutoff) => {
      const now = Date.now()
      return purgeOcrCacheOlderThan(Math.max(0, now - cutoff), now)
    },
  },
  // Frozen submission input/context expire on their own `expiresAt`, not the
  // user's trace window: a replay must stay possible for the full retention
  // period regardless of how aggressively traces are pruned.
  workSubmissions: {
    policy: "row-expiry",
    prune: () => pruneExpiredWorkSubmissionPayloads(Date.now()),
  },
  workflowAppData: {
    policy: "row-expiry",
    prune: async () =>
      (await import("@/lib/workflow/apps/retention-service")).pruneExpiredWorkflowAppData(
        Date.now()
      ),
  },
  // Online-evaluation bookkeeping. Each of the three tables has its
  // own window, and the windows are READ FROM THE CATALOG rather than restated
  // here — a constant copied out of a policy is a constant that drifts from it.
  evalOnline: {
    policy: "row-expiry",
    prune: () => {
      const now = Date.now()
      const windowFor = (table: string, fallbackDays: number) =>
        now - (policyForTable(table)?.retentionPolicy.days ?? fallbackDays) * MS_PER_DAY
      return pruneOnlineEvalData({
        observationsBefore: windowFor("evalObservations", 90),
        // Settled rows go early; the catalog declares the table's outer bound,
        // which is the abandonment window, so the settled window is derived
        // from it rather than restated as a second constant.
        queueBefore: now - SETTLED_QUEUE_RETENTION_DAYS * MS_PER_DAY,
        budgetBefore: windowFor("evalOnlineBudget", 90),
        // Stranded work — enqueued on a device whose worker never came back.
        abandonedBefore: windowFor("evalOnlineQueue", 30),
      })
    },
  },
  // High-growth runtime event logs & settled execution histories. Windows come
  // from the governance catalog; active/pending/queued rows are spared.
  runtimeEvents: {
    policy: "row-expiry",
    prune: () => pruneRuntimeEventTables(Date.now()),
  },
  // Settled HostState action receipts older than the retention window. Rows
  // with pending dispatch, broadcast, summary, or aside-retirement obligations
  // are never pruned.
  hostStateActions: {
    policy: "row-expiry",
    prune: () => pruneSettledHostStateActions(Date.now()),
  },
}

const RUNTIME_EVENTS_CHUNK = 200

/**
 * Prune expired rows across the 6 high-growth runtime event tables using
 * indexed range queries and catalog-declared TTLs. Exported for unit tests.
 */
export async function pruneRuntimeEventTables(now: number = Date.now()): Promise<number> {
  const db = getDb()
  const cutoffFor = (table: string, fallbackDays: number) =>
    now - (policyForTable(table)?.retentionPolicy.days ?? fallbackDays) * MS_PER_DAY

  let removed = 0
  // 1. executionRunEvents (indexed `ts`)
  removed += await db.executionRunEvents
    .where("ts")
    .below(cutoffFor("executionRunEvents", 60))
    .delete()

  // 2. workflowRunEvents (tiered per-outcome retention, Gap 4: spares active
  //    runs and pending waitpoints, stamps `prunedAt` on preserved summaries)
  const tieredWorkflowPrune = await pruneWorkflowRunHistoryTiered(now)
  removed += tieredWorkflowPrune.removedEvents

  // 3. agentTeamTrajectory (indexed `createdAt`)
  removed += await db.agentTeamTrajectory
    .where("createdAt")
    .below(cutoffFor("agentTeamTrajectory", 60))
    .delete()

  // 4. a2uiEventHistory (indexed `timestamp`)
  removed += await db.a2uiEventHistory
    .where("timestamp")
    .below(cutoffFor("a2uiEventHistory", 30))
    .delete()

  // 5. integrationEvents (indexed `receivedAt`; spare rows awaiting projection)
  removed += await db.integrationEvents
    .where("receivedAt")
    .below(cutoffFor("integrationEvents", 30))
    .filter((row) => row.projectionState !== "pending")
    .delete()

  // 6. scheduledTaskRuns (indexed ISO string `startedAt`; spare active/queued)
  const taskRunCutoffIso = new Date(cutoffFor("scheduledTaskRuns", 60)).toISOString()
  removed += await db.scheduledTaskRuns
    .where("startedAt")
    .below(taskRunCutoffIso)
    .filter((row) => row.status !== "running" && row.dispatch !== "queued")
    .delete()

  return removed
}

/**
 * Prune settled `hostStateActions` receipts older than the catalog retention
 * window (default 30 days). Rows with pending dispatch, broadcast, summary, or
 * aside-context retirement work are retained.
 */
export async function pruneSettledHostStateActions(now: number = Date.now()): Promise<number> {
  const db = getDb()
  const days = policyForTable("hostStateActions")?.retentionPolicy.days ?? 30
  const cutoff = now - days * MS_PER_DAY
  const { hostStateActionHasPendingWork } = await import("@/lib/sync/host-state-store")
  return db.hostStateActions
    .where("updatedAt")
    .below(cutoff)
    .filter((row) => !hostStateActionHasPendingWork(row))
    .delete()
}

/**
 * Periodic key-only orphan GC for `messageMedia`. Uses index keys only so no
 * image Blobs are read into memory, and re-verifies `messageMediaRefs` inside
 * a short read-write transaction per chunk to avoid racing concurrent uploads.
 */
export async function pruneOrphanedMessageMedia(
  now: number = Date.now(),
  graceMs: number = 60_000
): Promise<number> {
  const db = getDb()
  const cutoff = now - Math.max(0, graceMs)
  const [referencedHashes, candidateHashes] = await Promise.all([
    uniqueIndexKeys(db.messageMediaRefs.orderBy("hash")),
    db.messageMedia.where("createdAt").below(cutoff).primaryKeys(),
  ])
  const referenced = new Set(referencedHashes as string[])
  const orphans = (candidateHashes as string[]).filter((hash) => !referenced.has(hash))
  if (orphans.length === 0) return 0

  let removed = 0
  for (let i = 0; i < orphans.length; i += RUNTIME_EVENTS_CHUNK) {
    const chunk = orphans.slice(i, i + RUNTIME_EVENTS_CHUNK)
    removed += await db.transaction("rw", db.messageMedia, db.messageMediaRefs, async () => {
      const live = new Set(
        (await uniqueIndexKeys(db.messageMediaRefs.where("hash").anyOf(chunk))) as string[]
      )
      const doomed = chunk.filter((hash) => !live.has(hash))
      if (doomed.length === 0) return 0
      await db.messageMedia.bulkDelete(doomed)
      return doomed.length
    })
  }
  return removed
}

/** The inbox's retention window, which the delivery ledger shares. */
async function readNotificationRetentionMs(): Promise<number> {
  const settings = await getSettings()
  return resolvePreferences(settings.notificationPreferences).retentionMaxAgeMs
}

function governedRetentionTargets(): RetentionTarget[] {
  return centralRetentionExecutorIds().map((id) => {
    const executor = RETENTION_EXECUTORS[id]
    if (!executor) throw new Error(`Missing central retention executor: ${id}`)
    return { id, ...executor }
  })
}

export const RETENTION_TARGETS: RetentionTarget[] = governedRetentionTargets()

export interface RetentionResult extends RetentionOutcome {
  id: string
}

export interface RetentionSnapshot {
  completedAt: number
  results: RetentionResult[]
}
const snapshots = new WeakMap<object, RetentionSnapshot>()
/** Last sweep in this runtime/owner only. Restart/another window has unknown evidence. */
export function getStorageRetentionSnapshot(): RetentionSnapshot | null {
  return snapshots.get(getDb()) ?? null
}

export type RetentionDaysByTarget = Readonly<Record<string, number>>

/**
 * Prune configured-window targets older than `now() - days`; `days <= 0`
 * disables only those targets. Independently expiring rows still run so a
 * trace "keep forever" preference cannot retain expired eval artifacts. Each
 * target is isolated: one failure does not abort the remaining executors.
 */
export async function pruneRetainedTables(
  days: number,
  targets: RetentionTarget[] = RETENTION_TARGETS,
  retentionDaysByTarget: RetentionDaysByTarget = {}
): Promise<RetentionResult[]> {
  const db = getDb()
  const out: RetentionResult[] = []
  for (const target of targets) {
    if (getDb() !== db) break
    const policy = target.policy ?? "configured-window"
    let cutoff = Date.now()
    if (policy === "configured-window") {
      const targetDays = retentionDaysByTarget[target.id] ?? days
      if (!Number.isFinite(targetDays) || targetDays <= 0) {
        out.push({ id: target.id, removed: 0, status: "off", reason: "configured-off" })
        continue
      }
      cutoff -= targetDays * MS_PER_DAY
    }
    try {
      const removed = await target.prune(cutoff)
      out.push({ id: target.id, ...(typeof removed === "number" ? completed(removed) : removed) })
    } catch {
      console.warn(`storage retention prune failed for ${target.id}`)
      out.push({ id: target.id, removed: 0, status: "failed", reason: "prune-failed" })
    }
  }
  return out
}

interface RetentionWindows {
  traceRetentionDays: number
  ocrCacheTtlDays: number
}

function defaultRetentionWindows(): RetentionWindows {
  return {
    traceRetentionDays: DEFAULTS.storageRetention?.traceRetentionDays ?? 30,
    ocrCacheTtlDays: DEFAULTS.ocrSettings?.cacheTtlDays ?? 30,
  }
}

async function readRetentionWindows(): Promise<RetentionWindows> {
  const settings = await getSettings()
  const defaults = defaultRetentionWindows()
  return {
    traceRetentionDays:
      settings.storageRetention?.traceRetentionDays ?? defaults.traceRetentionDays,
    ocrCacheTtlDays: settings.ocrSettings?.cacheTtlDays ?? defaults.ocrCacheTtlDays,
  }
}

async function sweepOnce(): Promise<void> {
  const db = getDb()
  let windows: RetentionWindows
  try {
    windows = await readRetentionWindows()
  } catch {
    if (getDb() === db)
      snapshots.set(db, {
        completedAt: Date.now(),
        results: [{ id: "settings", removed: 0, status: "failed", reason: "settings-unavailable" }],
      })
    return
  }
  if (getDb() !== db) return
  const results = await pruneRetainedTables(windows.traceRetentionDays, RETENTION_TARGETS, {
    ocrResults: windows.ocrCacheTtlDays,
  })
  // Referential, not time-windowed, so it is not a governed target: a side
  // chat has no age limit, only a conversation it belongs to.
  if (getDb() !== db) return
  try {
    const removed = await purgeOrphanedSessionSideChats()
    results.push({ id: "sessionSideChats", ...completed(removed) })
  } catch {
    results.push({ id: "sessionSideChats", removed: 0, status: "failed", reason: "prune-failed" })
  }
  if (getDb() !== db) return
  try {
    const removed = await pruneOrphanedMessageMedia()
    results.push({ id: "messageMediaOrphans", ...completed(removed) })
  } catch {
    results.push({
      id: "messageMediaOrphans",
      removed: 0,
      status: "failed",
      reason: "prune-failed",
    })
  }
  if (getDb() === db) snapshots.set(db, { completedAt: Date.now(), results })
}

/**
 * Run an initial prune and schedule a recurring one every 24h. Returns an
 * `Unsubscribe` that cancels the timer. Never throws — a failed sweep is logged
 * and the timer keeps running for the next window.
 */
async function startSweeperForDatabase(db: ReturnType<typeof getDb>): Promise<Unsubscribe> {
  await recoverEvalQueueOnStartup().catch((err) =>
    console.warn("evaluation queue recovery failed", err)
  )
  if (getDb() !== db) return () => undefined
  await sweepOnce().catch((err) => console.warn("storage retention sweep failed", err))
  if (getDb() !== db) return () => undefined
  const id = setInterval(() => {
    if (getDb() !== db) return
    return sweepOnce().catch(() => console.warn("storage retention sweep failed"))
  }, RETENTION_SWEEP_INTERVAL_MS)
  return () => clearInterval(id)
}

const sweepers = new WeakMap<
  ReturnType<typeof getDb>,
  { users: number; ready: Promise<Unsubscribe> }
>()

/** Share recovery and the timer per database, with one release per consumer. */
export async function startStorageRetentionSweeper(): Promise<Unsubscribe> {
  const db = getDb()
  let shared = sweepers.get(db)
  if (!shared) {
    shared = { users: 0, ready: startSweeperForDatabase(db) }
    sweepers.set(db, shared)
  }
  shared.users++
  const entry = shared
  const dispose = await entry.ready
  let released = false
  return () => {
    if (released) return
    released = true
    if (--entry.users === 0) {
      dispose()
      sweepers.delete(db)
    }
  }
}
