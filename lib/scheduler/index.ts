/**
 * Scheduler module barrel — public surface used by hooks/UI/store.
 *
 * Executor coverage and per-host support are declared in
 * `./host-support.ts` (`TASK_TYPE_HOST_REQUIREMENTS`, `DEPRECATED_TASK_TYPES`);
 * `./executors/index.ts` registers the built-in executors, whose types
 * `./executor-owners.ts` lists (`BUILT_IN_EXECUTOR_TASK_TYPES`);
 * `./executor-owners.ts` names the module that owns each type's executor, the
 * built-ins included, and the scheduler loads it on demand when one of its
 * tasks comes due before `initSchedulerSystem` ran.
 */

import { loggers } from "@cognia/logging"
import {
  captureDatabaseScope,
  LEGACY_COGNIA_DB_NAME,
  onActiveDatabaseChange,
  type DatabaseScopeSnapshot,
} from "@/lib/db/schema"
import { getTaskScheduler, initTaskScheduler, stopTaskScheduler } from "./task-scheduler"
import { registerBuiltInExecutors } from "./executors"
import type { SchedulerTimingDriver } from "@/types/scheduler"

const log = loggers.scheduler

// Core scheduler
export {
  getTaskScheduler,
  createTaskScheduler,
  initTaskScheduler,
  stopTaskScheduler,
  registerTaskExecutor,
  unregisterTaskExecutor,
  hasTaskExecutor,
  type ExecutionStatusEvent,
} from "./task-scheduler"

// Cron parser utilities
export {
  parseCronExpression,
  validateCronExpression,
  getNextCronTime,
  getNextCronTimes,
  describeCronExpression,
  formatCronExpression,
  matchesCronExpression,
} from "./cron-parser"

// Backfill (slot enumeration and outcome summary are reused by the UI and store)
export {
  type BackfillRange,
  type BackfillSlot,
  selectBackfillSlot,
  enumerateBackfillSlots,
  summarizeBackfillExecutions,
  emptyBackfillSummary,
  BACKFILL_MAX_SLOTS,
  type BackfillSummary,
} from "./backfill"

// Runtime policy helpers
export {
  resolveOverlapPolicy,
  resolveMissedRunPolicy,
  normalizeMissedRunConfig,
  planMissedRunSlots,
  applyJitter,
  isPastEndAt,
  isAtMaxRuns,
  isSlotOutsideCatchupWindow,
  validateExcludedDates,
  normalizeExcludedDates,
  formatDateKeyInTimezone,
  isExcludedDate,
  advancePastExcludedDates,
  computeOutputDigest,
  matchesStopConditionPattern,
  evaluateMonitorOutcome,
} from "./runtime-policy"

// Trigger normalization and validation
export { normalizeTaskTrigger, isValidTimezone } from "./trigger-normalizer"
export {
  createScheduledAgentTaskDraft,
  createScheduledChatTaskDraft,
  normalizeConversationalTaskPayload,
  type ConversationalTaskDraft,
} from "./conversational-task-authoring"

// Database
export { schedulerDb, SchedulerDatabase } from "./scheduler-db"

// Host & pre-submission readiness
export {
  assessScheduledExternalAgentReadiness,
  type ScheduledExternalAgentCheck,
  type ScheduledExternalAgentDiagnosticCode,
  type ScheduledExternalAgentReadiness,
  type ScheduledExternalAgentReadinessDeps,
  type ScheduledExternalAgentReadinessInput,
} from "./host-support"

// Notifications
export {
  deliverTaskNotification,
  mergeDeliverySummary,
  notifyTaskEvent,
  testNotificationChannel,
} from "./notification-integration"

// Executors
export {
  registerBuiltInExecutors,
  executeChatTask,
  executeAgentTask,
  executeSkillTask,
  executeScriptTask,
  executePluginTask,
  executeBackupTask,
  executeCustomTask,
} from "./executors"
export {
  cancelPluginTaskExecution,
  getActivePluginTaskCount,
  isPluginTaskExecutionActive,
} from "./executors/plugin-executor"

// Script Executor
export {
  executeScript,
  validateScript,
  getScriptTemplate,
  getSupportedLanguages,
} from "./script-executor"

// Errors
export { SchedulerError, type SchedulerErrorCode } from "./errors"

// Tab lock
export {
  isLeaderTab,
  startLeaderElection,
  stopLeaderElection,
  onLeaderChange,
  getTabId,
} from "./tab-lock"

// Format utilities
export { formatDuration, formatRelativeTime, formatNextRun } from "./format-utils"

// Event Integration
export {
  emitSchedulerEvent,
  createEventData,
  isValidEventType,
  type SchedulerEventType,
  type SchedulerEventData,
} from "./event-integration"

const maintenanceInstallers = {
  "provider-diagnostics-refresh": () =>
    import("@/lib/provider-diagnostics/refresh").then(
      (m) => m.installProviderDiagnosticsRefreshSchedule
    ),
  "conversation-auto-archive": () =>
    import("@/lib/chat/auto-archive-schedule").then(
      (m) => m.installConversationAutoArchiveSchedule
    ),
  "files-trash-purge": () =>
    import("@/lib/files-library/trash-purge-schedule").then(
      (m) => m.installFilesTrashPurgeSchedule
    ),
  "harness-evolution-sweep": () =>
    import("@/lib/harness/runtime/background").then((m) => m.installHarnessEvolutionSweepSchedule),
  "radar-report": () =>
    import("./executors/radar-report-executor").then((m) => m.reconcileRadarTask),
}

type MaintenanceId = keyof typeof maintenanceInstallers

export interface SchedulerSystemHealth {
  status: "running" | "degraded" | "stopped"
  failedTaskIds: string[]
  maintenance: Partial<Record<MaintenanceId, "installed" | "failed">>
}

interface SchedulerSession {
  scope: DatabaseScopeSnapshot
  unsubscribe: () => void
  maintenance: SchedulerSystemHealth["maintenance"]
  pending?: Promise<SchedulerSystemHealth>
}

let session: SchedulerSession | undefined
let resumeOnRefresh = false

function stopped(): SchedulerSystemHealth {
  return { status: "stopped", failedTaskIds: [], maintenance: {} }
}

async function installMaintenance(active: SchedulerSession): Promise<SchedulerSystemHealth> {
  if (session !== active || !active.scope.isActive()) return stopped()
  const scheduler = getTaskScheduler()
  const isCurrent = () =>
    session === active && active.scope.isActive() && scheduler.getStatus().initialized
  if (!isCurrent()) return stopped()
  const ids = Object.keys(maintenanceInstallers) as MaintenanceId[]
  await Promise.all(
    ids.map(async (id) => {
      if (active.maintenance[id] === "installed") return
      try {
        const install = await maintenanceInstallers[id]()
        if (!isCurrent()) return
        await install(isCurrent)
        if (!isCurrent()) return
        active.maintenance[id] = "installed"
      } catch (error) {
        if (!isCurrent()) return
        active.maintenance[id] = "failed"
        log.error("scheduler.maintenance.installFailed", { id, error })
      }
    })
  )
  if (!isCurrent()) return stopped()
  const core = scheduler.getStatus()
  const degraded =
    core.failedTaskIds.length > 0 || ids.some((id) => active.maintenance[id] === "failed")
  return {
    status: degraded ? "degraded" : "running",
    failedTaskIds: core.failedTaskIds,
    maintenance: { ...active.maintenance },
  }
}

function trackHealth(active: SchedulerSession, operation: Promise<SchedulerSystemHealth>) {
  active.pending = operation.finally(() => {
    active.pending = undefined
  })
  return active.pending
}

export function refreshSchedulerSystem(): Promise<SchedulerSystemHealth> {
  const active = session
  if (!active) return resumeOnRefresh ? initSchedulerSystem() : Promise.resolve(stopped())
  return active.pending ?? trackHealth(active, installMaintenance(active))
}

async function startScheduler(active: SchedulerSession, driver?: SchedulerTimingDriver) {
  try {
    registerBuiltInExecutors()
    await initTaskScheduler(driver)
  } catch (error) {
    if (session !== active) return stopped()
    stopSchedulerSystem()
    throw error
  }
  return installMaintenance(active)
}

export function initSchedulerSystem(
  driver?: SchedulerTimingDriver
): Promise<SchedulerSystemHealth> {
  if (session) return refreshSchedulerSystem()
  const scope = captureDatabaseScope()
  if (scope.databaseEpoch > 0 && scope.databaseName === LEGACY_COGNIA_DB_NAME) {
    return Promise.resolve(stopped())
  }
  const active: SchedulerSession = {
    scope,
    maintenance: {},
    unsubscribe: onActiveDatabaseChange(() => {
      if (session !== active) return
      releaseSchedulerSession(true)
    }),
  }
  session = active
  resumeOnRefresh = false
  return trackHealth(active, startScheduler(active, driver))
}

function releaseSchedulerSession(resume: boolean): void {
  session?.unsubscribe()
  session = undefined
  resumeOnRefresh = resume
  stopTaskScheduler()
}

export function stopSchedulerSystem(): void {
  releaseSchedulerSession(false)
  log.info("[Scheduler] Scheduler system stopped")
}
