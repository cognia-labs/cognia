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
import { initTaskScheduler, stopTaskScheduler } from "./task-scheduler"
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

// Host support & preflight diagnostics
export {
  assessScheduledExternalAgentReadiness,
  type ScheduledExternalAgentCheck,
  type ScheduledExternalAgentDiagnosticCode,
  type ScheduledExternalAgentReadiness,
  type ScheduledExternalAgentReadinessDeps,
  type ScheduledExternalAgentReadinessInput,
} from "./host-support"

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

/** Initialize the scheduler — register executors, start the loop. */
export async function initSchedulerSystem(driver?: SchedulerTimingDriver): Promise<void> {
  registerBuiltInExecutors()
  await initTaskScheduler(driver)
  const { installProviderDiagnosticsRefreshSchedule } =
    await import("@/lib/provider-diagnostics/refresh")
  await installProviderDiagnosticsRefreshSchedule()
  const { installConversationAutoArchiveSchedule } =
    await import("@/lib/chat/auto-archive-schedule")
  await installConversationAutoArchiveSchedule()
  const { installFilesTrashPurgeSchedule } =
    await import("@/lib/files-library/trash-purge-schedule")
  await installFilesTrashPurgeSchedule()
  const { installHarnessEvolutionSweepSchedule } = await import("@/lib/harness/runtime/background")
  await installHarnessEvolutionSweepSchedule()
  log.info("[Scheduler] Scheduler system initialized")
}

/** Stop the scheduler. */
export async function stopSchedulerSystem(): Promise<void> {
  stopTaskScheduler()
  log.info("[Scheduler] Scheduler system stopped")
}
