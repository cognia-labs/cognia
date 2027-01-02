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
 *
 * One pass reads its policy from and deletes from one database. An account
 * switch cancels it (ADR-0289).
 */

import { pruneOlderThan as pruneAgentTraces } from "@/lib/db/agent-traces"
import { pruneActionReviewReceipts } from "@/lib/db/action-review-receipts"
import { deleteExpiredEvalArtifacts } from "@/lib/db/eval-lab"
import { purgeOcrCacheOlderThan } from "@/lib/db/ocr-results"
import { pruneExpiredWorkSubmissionPayloads } from "@/lib/db/work-submissions"
import { recoverUnownedEvalQueue } from "@/lib/ai/eval/recovery"
import { pruneTombstones } from "@/lib/db/tombstones"
import { getSettings, DEFAULTS } from "@/lib/db/settings"
import { centralRetentionExecutorIds, policyForTable } from "@/lib/data-governance/table-catalog"
import { pruneWorkflowRunHistoryTiered } from "@/lib/workflow/runs/run-retention"
import { pruneOnlineEvalData } from "@/lib/db/eval-online"
import { pruneLearningProgress } from "@/lib/db/learning-progress"
import { pruneMemoryGovernanceData } from "@/lib/db/memory-governance"
import { pruneIntegrationEvents } from "@/lib/db/integrations"
import { pruneRetrievalControlData } from "@/lib/db/retrieval-control"
import { sweepSiteArtifacts } from "@/lib/db/sites"
import { pruneSettledVideoJobs } from "@/lib/db/media-generation-jobs"
import { purgeOrphanedSessionSideChats } from "@/lib/db/session-aside-orphans"
import { pruneNotificationDelivery } from "@/lib/db/notification-delivery-retention"
import { pruneBehaviorEvents } from "@/lib/db/behavior-events"
import { getBehaviorTelemetrySettings } from "@/lib/telemetry/events/settings"
import { activeDatabaseName, getDb, runBackgroundRetention, type CogniaDB } from "@/lib/db/schema"
import { hostStateActionHasPendingWork } from "@/lib/db/host-state-actions"
import { sweepUnreferencedMessageMedia } from "@/lib/db/message-media-refs"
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

/**
 * The one database a pass works on, from the first policy it reads to the last
 * row it deletes. A target takes it from here and never calls `getDb()`: after
 * an await that can be another account, with another window.
 */
export interface RetentionScope {
  db: CogniaDB
  /** Throws once another account, or another connection, is the open one. */
  assertActive(): void
}

/** A prunable table: `prune` deletes every row older than the absolute epoch
 * cutoff and returns the count removed. */
export interface RetentionTarget {
  id: string
  policy?: "configured-window" | "row-expiry"
  prune: (cutoffEpochMs: number, scope: RetentionScope) => Promise<number | RetentionOutcome>
}

export type RetentionStatus =
  | "completed"
  | "completed-no-work"
  | "partial"
  | "blocked"
  | "off"
  | "failed"
  | "cancelled"
  | "unknown"
export type RetentionReason =
  | "database-changed"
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

function retentionScope(db: CogniaDB): RetentionScope {
  let connection = db.backendDB()
  return {
    db,
    assertActive() {
      const current = db.backendDB()
      if (getDb() !== db || (connection && current !== connection)) {
        throw new Error("retention_owner_changed")
      }
      connection ??= current
    },
  }
}

function resumeRetention<T>(scope: RetentionScope, run: () => Promise<T>): Promise<T> {
  scope.assertActive()
  return runBackgroundRetention(scope.db, run)
}

function completed(removed: number): RetentionOutcome {
  return { removed, status: removed > 0 ? "completed" : "completed-no-work" }
}

/**
 * Remove the generated-video files no row accounts for: a dropped database's, an
 * orphan whose removal failed, a crash's staging copy. Reports a failure rather
 * than throwing it.
 */
export async function pruneUnownedVideoFiles(
  db = getDb()
): Promise<Omit<RetentionResult, "stages">> {
  const report = { failed: 0, unknown: 0, skipped: false, removed: 0 }
  try {
    const { sweepVideoAppData } = await import("@/lib/ai/media/video-jobs/app-data-sweep")
    const files = await sweepVideoAppData(undefined, report, db)
    const removed = files.databaseDirectories + files.orphanVideos + files.staleStagingCopies
    return {
      id: "files",
      ...completed(removed),
      ...(report.skipped
        ? ({ status: "off", reason: "unsupported-host" } as const)
        : report.failed
          ? ({ status: "partial", reason: "file-delete-failed", failed: report.failed } as const)
          : report.unknown
            ? ({ status: "unknown", reason: "file-metadata-unknown" } as const)
            : {}),
    }
  } catch {
    return {
      id: "files",
      removed: report.removed,
      status: report.removed ? "partial" : "failed",
      reason: "prune-failed",
    }
  }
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
    prune: async (_cutoff, { db }) => completed(await pruneActionReviewReceipts(Date.now(), db)),
  },
  usageHistory: {
    policy: "row-expiry",
    prune: async (_cutoff, { db, assertActive }) => {
      const now = Date.now()
      // Raw events use an exact epoch cutoff; daily rollups retain the entire
      // boundary local day. Neither ledger receipts nor today's budget is rebuilt.
      // Both indexed prunes commit together or both retry on the next daily sweep.
      return db.transaction("rw", db.sessionUsage, db.providerCostDaily, async () => {
        assertActive()
        const usage = await pruneSessionUsageOlderThan(
          policyForTable("sessionUsage")?.retentionPolicy.days ?? 90,
          now,
          db
        )
        assertActive()
        const cost = await pruneProviderCostOlderThan(
          policyForTable("providerCostDaily")?.retentionPolicy.days ?? 90,
          now,
          db
        )
        assertActive()
        return usage + cost
      })
    },
  },
  managedDesktopDeletion: {
    policy: "row-expiry",
    prune: async (_cutoff, scope) => {
      const { retryManagedDesktopResultDeletions } =
        await import("@/lib/automation/managed-desktop-result-deletion")
      const report = { blocked: 0, failed: 0 }
      const removed = await resumeRetention(scope, () =>
        retryManagedDesktopResultDeletions(report, scope.db)
      )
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
    prune: (_cutoff, { db }) => pruneTombstones(undefined, undefined, db),
  },
  // ADR-0115's memory and retrieval control planes. Both prune functions were
  // written, tested, and then never called from anywhere, so `memoryJobs`,
  // `memoryAuditEvents`, `retrievalJobs` and `retrievalTraces` grew without
  // bound. Their windows are internal policy (30 days for a clean outcome, 90
  // for a failure, 180 for audit, plus row caps), not the user's trace slider,
  // so they compute their own cutoffs and this is `row-expiry`.
  memoryGovernance: {
    policy: "row-expiry",
    prune: async (_cutoff, scope) => {
      const report = await pruneMemoryGovernanceData(Date.now(), undefined, scope.db)
      const positions = await resumeRetention(scope, () => pruneLearningProgress(scope.db))
      return report.jobsDeleted + report.auditsDeleted + report.orphanEvidenceDeleted + positions
    },
  },
  // ADR-0205: failed / cancelled / timed-out video jobs, 30 days after they
  // settle. The window is the catalog's, not the user's trace slider.
  mediaGenerationJobs: {
    policy: "row-expiry",
    prune: async (_cutoff, scope) => {
      const { db, assertActive } = scope
      // A workflow job's video is a file under AppData; it goes with its row.
      const { removeAppDataFile } = await import("@/lib/tauri/app-data-files")
      const rowReport = { failed: 0 }
      const pruned = await resumeRetention(scope, () =>
        pruneSettledVideoJobs(
          Date.now() -
            (policyForTable("mediaGenerationJobs")?.retentionPolicy.days ?? 30) * MS_PER_DAY,
          async (path) => {
            assertActive()
            await removeAppDataFile(path)
          },
          rowReport,
          db
        )
      )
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
      // A file sweep that fails must not report the row prune as failed.
      assertActive()
      stages.push(await pruneUnownedVideoFiles(db))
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
    prune: async (_cutoff, { db }) => {
      const report = await pruneRetrievalControlData(Date.now(), undefined, db)
      return report.jobsDeleted + report.tracesDeleted
    },
  },
  // Sites build archives (ADR-0084). The cutoff carries the configured window;
  // the reference rules — serving deployments, the rollback target, anything
  // behind an unfinished operation — are the collector's own and are not
  // negotiable by a setting.
  siteArtifacts: {
    policy: "configured-window",
    prune: async (cutoff, { db }) => {
      const now = Date.now()
      const report = await collectUnreferencedSiteArtifacts(
        {
          now,
          keepDays: Math.max(0, (now - cutoff) / MS_PER_DAY),
          keepReadyVersionsPerSite: SITE_ARTIFACT_GC_DEFAULTS.keepReadyVersionsPerSite,
        },
        { sweep: (decide, at) => sweepSiteArtifacts(decide, at, db) }
      )
      return report.deletedDigests.length
    },
  },
  agentTraces: {
    policy: "configured-window",
    prune: (cutoff, { db }) => pruneAgentTraces(cutoff, db),
  },
  // Local behavior events follow the user's behavior-telemetry retention policy
  // even when collection is disabled or idle (audit F03).
  behaviorEvents: {
    policy: "row-expiry",
    prune: async (_cutoff, scope) => {
      const settings = await getSettings(scope)
      const policy = settings.behaviorTelemetry ?? getBehaviorTelemetrySettings()
      return resumeRetention(scope, () =>
        pruneBehaviorEvents(
          { maxAgeDays: policy.retentionDays, maxEntries: policy.maxStoredEvents },
          Date.now(),
          scope.db
        )
      )
    },
  },
  // Notification V2's delivery ledger (ADR-0190) follows the inbox's own
  // window, read live so a Settings change lands on the next sweep. `0` keeps
  // everything, the same as it does for the inbox.
  notificationDelivery: {
    policy: "row-expiry",
    prune: async (_cutoff, scope) => {
      const maxAgeMs = await readNotificationRetentionMs(scope)
      if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0)
        return { removed: 0, status: "off", reason: "configured-off" }
      const now = Date.now()
      const report = await resumeRetention(scope, () =>
        pruneNotificationDelivery({
          db: scope.db,
          cutoff: now - maxAgeMs,
          now,
        })
      )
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
    prune: async (_cutoff, { db }) => {
      const removed = await deleteExpiredEvalArtifacts(Date.now(), db)
      return removed.samplesDeleted + removed.assetsDeleted
    },
  },
  ocrResults: {
    policy: "configured-window",
    prune: (cutoff, { db }) => {
      const now = Date.now()
      return purgeOcrCacheOlderThan(Math.max(0, now - cutoff), now, db)
    },
  },
  // Frozen submission input/context expire on their own `expiresAt`, not the
  // user's trace window: a replay must stay possible for the full retention
  // period regardless of how aggressively traces are pruned.
  workSubmissions: {
    policy: "row-expiry",
    prune: (_cutoff, { db }) => pruneExpiredWorkSubmissionPayloads(Date.now(), db),
  },
  workflowAppData: {
    policy: "row-expiry",
    prune: async (_cutoff, scope) => {
      const { pruneExpiredWorkflowAppData } = await import("@/lib/workflow/apps/retention-service")
      return resumeRetention(scope, () => pruneExpiredWorkflowAppData(Date.now(), scope))
    },
  },
  // Online-evaluation bookkeeping. Each of the three tables has its
  // own window, and the windows are READ FROM THE CATALOG rather than restated
  // here — a constant copied out of a policy is a constant that drifts from it.
  evalOnline: {
    policy: "row-expiry",
    prune: (_cutoff, { db }) => {
      const now = Date.now()
      const windowFor = (table: string, fallbackDays: number) =>
        now - (policyForTable(table)?.retentionPolicy.days ?? fallbackDays) * MS_PER_DAY
      return pruneOnlineEvalData(
        {
          observationsBefore: windowFor("evalObservations", 90),
          // Settled rows go early; the catalog declares the table's outer bound,
          // which is the abandonment window, so the settled window is derived
          // from it rather than restated as a second constant.
          queueBefore: now - SETTLED_QUEUE_RETENTION_DAYS * MS_PER_DAY,
          budgetBefore: windowFor("evalOnlineBudget", 90),
          // Stranded work — enqueued on a device whose worker never came back.
          abandonedBefore: windowFor("evalOnlineQueue", 30),
        },
        db
      )
    },
  },
  // High-growth runtime event logs & settled execution histories. Windows come
  // from the governance catalog; active/pending/queued rows are spared.
  runtimeEvents: {
    policy: "row-expiry",
    prune: (_cutoff, { db }) => pruneRuntimeEventTables(Date.now(), db),
  },
  // Settled HostState action receipts older than the retention window. Rows
  // with pending dispatch, broadcast, summary, or aside-retirement obligations
  // are never pruned.
  hostStateActions: {
    policy: "row-expiry",
    prune: (_cutoff, { db }) => pruneSettledHostStateActions(Date.now(), db),
  },
}

/**
 * Prune expired rows across the 7 high-growth runtime event tables using
 * indexed range queries and catalog-declared TTLs. Exported for unit tests.
 */
export async function pruneRuntimeEventTables(
  now: number = Date.now(),
  db = getDb()
): Promise<number> {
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
  const tieredWorkflowPrune = await pruneWorkflowRunHistoryTiered(now, db)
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

  // 5. integrationEvents (what is still owed or can be retried stays)
  removed += await pruneIntegrationEvents(now, db)

  // 6. scheduledTaskRuns (indexed ISO string `startedAt`; spare active/queued)
  const taskRunCutoffIso = new Date(cutoffFor("scheduledTaskRuns", 60)).toISOString()
  removed += await db.scheduledTaskRuns
    .where("startedAt")
    .below(taskRunCutoffIso)
    .filter((row) => row.status !== "running" && row.dispatch !== "queued")
    .delete()

  // 7. runModelCalls (indexed `at`)
  removed += await db.runModelCalls.where("at").below(cutoffFor("runModelCalls", 60)).delete()

  return removed
}

/**
 * Prune settled `hostStateActions` receipts older than the catalog retention
 * window (default 30 days). Rows with pending dispatch, broadcast, summary, or
 * aside-context retirement work are retained.
 */
export async function pruneSettledHostStateActions(
  now: number = Date.now(),
  db = getDb()
): Promise<number> {
  const days = policyForTable("hostStateActions")?.retentionPolicy.days ?? 30
  const cutoff = now - days * MS_PER_DAY
  return db.hostStateActions
    .where("updatedAt")
    .below(cutoff)
    .filter((row) => !hostStateActionHasPendingWork(row))
    .delete()
}

/** The inbox's retention window, which the delivery ledger shares. */
async function readNotificationRetentionMs(scope: RetentionScope): Promise<number> {
  const settings = await getSettings(scope)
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
/** By database name, so evidence survives a reopen under the same name. */
const snapshots = new Map<string, RetentionSnapshot>()
/** Last sweep in this runtime/owner only. Restart/another window has unknown evidence. */
export function getStorageRetentionSnapshot(): RetentionSnapshot | null {
  return snapshots.get(activeDatabaseName()) ?? null
}

export type RetentionDaysByTarget = Readonly<Record<string, number>>

function isActive(scope: RetentionScope): boolean {
  try {
    scope.assertActive()
    return true
  } catch {
    return false
  }
}

function cancelled(id: string, removed = 0): RetentionResult {
  return { id, removed, status: "cancelled", reason: "database-changed" }
}

/**
 * Prune configured-window targets older than `now() - days`; `days <= 0`
 * disables only those targets. Independently expiring rows still run so a
 * trace "keep forever" preference cannot retain expired eval artifacts. Each
 * target is isolated: one failure does not abort the remaining executors. Only
 * another account, or another connection, ends the pass: the target it reached
 * is reported as cancelled and the ones after it are not started.
 */
export async function pruneRetainedTables(
  days: number,
  targets: RetentionTarget[] = RETENTION_TARGETS,
  retentionDaysByTarget: RetentionDaysByTarget = {},
  scope: RetentionScope = retentionScope(getDb())
): Promise<RetentionResult[]> {
  const out: RetentionResult[] = []
  for (const target of targets) {
    if (!isActive(scope)) {
      out.push(cancelled(target.id))
      break
    }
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
    let outcome: RetentionOutcome | undefined
    try {
      const removed = await runBackgroundRetention(scope.db, () => target.prune(cutoff, scope))
      outcome = typeof removed === "number" ? completed(removed) : removed
    } catch {
      // The old connection closes with the account, so a cancelled target
      // usually ends up here as well.
    }
    if (!isActive(scope)) {
      out.push(cancelled(target.id, outcome?.removed))
      break
    }
    if (!outcome) {
      console.warn(`storage retention prune failed for ${target.id}`)
      outcome = { removed: 0, status: "failed", reason: "prune-failed" }
    }
    out.push({ id: target.id, ...outcome })
  }
  return out
}

/**
 * Referential, not time-windowed, so these are no governed targets: a side chat
 * has no age limit, only a conversation it belongs to, and an image only the
 * messages that show it.
 */
const REFERENTIAL_TARGETS: RetentionTarget[] = [
  {
    id: "sessionSideChats",
    policy: "row-expiry",
    prune: (_cutoff, scope) => purgeOrphanedSessionSideChats(scope),
  },
  {
    id: "messageMediaOrphans",
    policy: "row-expiry",
    prune: (_cutoff, { db }) => sweepUnreferencedMessageMedia({ db }),
  },
]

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

async function readRetentionWindows(scope: RetentionScope): Promise<RetentionWindows> {
  const settings = await getSettings(scope)
  const defaults = defaultRetentionWindows()
  return {
    traceRetentionDays:
      settings.storageRetention?.traceRetentionDays ?? defaults.traceRetentionDays,
    ocrCacheTtlDays: settings.ocrSettings?.cacheTtlDays ?? defaults.ocrCacheTtlDays,
  }
}

async function sweepOnce(db: CogniaDB): Promise<void> {
  const scope = retentionScope(db)
  let results: RetentionResult[]
  try {
    const windows = await readRetentionWindows(scope)
    results = await pruneRetainedTables(
      windows.traceRetentionDays,
      [...RETENTION_TARGETS, ...REFERENTIAL_TARGETS],
      { ocrResults: windows.ocrCacheTtlDays },
      scope
    )
  } catch {
    results = [
      isActive(scope)
        ? { id: "settings", removed: 0, status: "failed", reason: "settings-unavailable" }
        : cancelled("settings"),
    ]
  }
  snapshots.set(db.name, { completedAt: Date.now(), results })
}

/** How often one pass starts over because its connection was replaced. */
const MAX_REOPENS_PER_PASS = 3

/** One pass over the database `name`, on the connection it has now. */
async function sweepDatabase(name: string): Promise<void> {
  for (let reopens = 0; reopens <= MAX_REOPENS_PER_PASS; reopens++) {
    // Another account has its own sweeper and its own policy.
    if (activeDatabaseName() !== name) return
    const db = getDb()
    await sweepOnce(db)
    if (getDb() === db) return
    // Another window made this one close the database, to upgrade it. The rest
    // of the pass is still to do, on the connection that replaced it.
  }
}

interface Sweeper {
  users: number
  ready: Promise<void>
  timer?: ReturnType<typeof setInterval>
}

/**
 * By database name: the same database opened again is a new object, and a
 * sweeper tied to the old one would run every day and do nothing.
 */
const sweepers = new Map<string, Sweeper>()

/**
 * Recover evaluations, run an initial prune and schedule a recurring one every
 * 24h. A failed sweep is logged and the timer keeps running for the next window.
 */
async function startSweeper(name: string, sweeper: Sweeper): Promise<void> {
  const sweep = () =>
    sweepDatabase(name).catch((err) => console.warn("storage retention sweep failed", err))
  await recoverUnownedEvalQueue(retentionScope(getDb())).catch((err) =>
    console.warn("evaluation queue recovery failed", err)
  )
  await sweep()
  sweeper.timer = setInterval(sweep, RETENTION_SWEEP_INTERVAL_MS)
}

/**
 * Keep the open account's database within its retention windows. Consumers of
 * one database share the recovery and the timer; each gets its own release.
 * Never throws.
 */
export async function startStorageRetentionSweeper(): Promise<Unsubscribe> {
  const name = activeDatabaseName()
  let sweeper = sweepers.get(name)
  if (!sweeper) {
    sweeper = { users: 0, ready: Promise.resolve() }
    sweepers.set(name, sweeper)
    sweeper.ready = startSweeper(name, sweeper)
  }
  const shared = sweeper
  shared.users++
  await shared.ready
  let released = false
  return () => {
    if (released) return
    released = true
    if (--shared.users > 0) return
    clearInterval(shared.timer)
    sweepers.delete(name)
  }
}
