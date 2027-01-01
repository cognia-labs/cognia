/**
 * Task Scheduler Service
 * Core service for managing scheduled tasks execution
 */

import {
  initialTaskRevisions,
  matchesRunRevision,
  matchesTaskVersion,
  reviewedTaskVersion,
  taskActionTarget,
  type TaskOccurrenceTarget,
} from "./task-revision"
import {
  manualRunException,
  matchesManualRunCondition,
  type ManualRunCondition,
} from "./sources/app-task-mapper"
import { holdExecutionClock, startExecutionClock } from "./execution-clock"
import { SCHEDULER_STOPPED_REASON, provideFollowedRunHost } from "./followed-run"
import { isDeliveryUncertainError } from "./delivery-errors"
import { nanoid } from "nanoid"
import { NamedLockUnavailable, withNamedLock, type NamedLockOptions } from "@/lib/locks/named-lock"
import {
  type ScheduledTask,
  type TaskChannelDeliveryRecord,
  type TaskExecution,
  type TaskExecutionLog,
  type TaskExecutionConfig,
  type TaskTrigger,
  type CreateScheduledTaskInput,
  type UpdateScheduledTaskInput,
  type ScheduledTaskStatus,
  type ScheduledTaskProvenance,
  type TaskExecutionTriggerSource,
  type TaskExecutionTerminalReason,
  type TaskExecutionDeliverySummary,
  type TaskExecutorResult,
  type TaskCause,
  type TaskEventOutcome,
  DEFAULT_EXECUTION_CONFIG,
  DEFAULT_NOTIFICATION_CONFIG,
  isRetryableTerminalReason,
} from "@/types/scheduler"
import { getAgentTaskPriorities, getExecutionVerdict } from "@/lib/db/agent-tasks"
import {
  assertTaskTypeSupportedOnHost,
  DEPRECATED_TASK_TYPES,
  describeUnsupportedTaskType,
  getTaskTypeHostSupport,
  isDeprecatedTaskType,
} from "./host-support"
import { endInterruptedScheduledRuns } from "./execution-run"
import { authorizationAfterEdit, localAuthorization } from "./local-authorization"
import type { LocalPersonRun } from "@/lib/execution/acting-authority"
import { decideConcurrencyAdmission, resolveConcurrencyLimit } from "./concurrency-limit"
import { orderWaitingStarts } from "./waiting-order"
import { CONTACT_LOST_TERMINAL_REASON, contactLeaseLapsed } from "./contact-lease"
import {
  archivedWorkspaceOfTask,
  archivedWorkspaceSkipMessage,
  taskNamesWorkspace,
  WORKSPACE_ARCHIVED_TERMINAL_REASON,
} from "./archived-workspace-gate"
import { describeOverrun, selectOverrunJobs, taskRuntimeLimitMs } from "./process-reaper"
import { loadSchedulerPolicy, taskQuotaFor, type TaskWriteSource } from "./write-authority"
import {
  activationTiming,
  calculateNextRunTime,
  getRawNextRunAfter,
  nextAfterOverride,
  scheduleHasEnded,
  regularSlot,
  intervalAnchor,
  pausePlan,
  resumePlan,
  sameTaskDefinition,
  sameTaskRevision,
  skipExcludedDates,
  taskPrecondition,
  matchesTaskPrecondition,
  type TaskPrecondition,
} from "./lifecycle-plan"
import { ADAPTER_DISABLED_PRESENCE_TAG } from "./connection-task-orphans"
import { removedChatPause } from "./im-push-orphans"
import {
  enumerateBackfillSlots,
  selectBackfillSlot,
  type BackfillCandidate,
  type BackfillRange,
  type BackfillSlot,
} from "./backfill"
import {
  schedulerDb,
  beginSchedulerAdmission,
  finishSchedulerAdmission,
  EXECUTION_LEASE_MS,
  type BufferedStartOptions,
  type BlockedStartReason,
  type ExecutionAdmission,
  type SchedulerDatabase,
  type TaskRunCounts,
  type TaskDeletionConditions,
  isSchedulerOverlapConflictError,
} from "./scheduler-db"

// IndexedDB serializes stores, not keys. Bound the number of stores across request IDs.
const REQUEST_STORES = Array.from({ length: 64 }, (_, index) => `requests-${index}`)

function schedulerLockOptions(
  operation: "admission" | "resend" | "mirror" | "reap",
  lock: string
): NamedLockOptions {
  const tryOnce = operation === "resend" || operation === "reap"
  return {
    allowInProcess: true,
    databaseName: `cognia-scheduler-${operation}`,
    stores: REQUEST_STORES,
    storeName: REQUEST_STORES[parseInt(fnv1a32(lock), 16) % REQUEST_STORES.length],
    waitMs: 3 * CANCEL_PREVIOUS_EXIT_TIMEOUT_MS,
    isolateByName: tryOnce ? "reservation" : false,
    ifAvailable: tryOnce ? true : undefined,
  }
}

const MANUAL_REVIEW_CHANGED = {
  status: "skipped",
  terminalReason: "manual-review-changed",
} as const

async function manualRunReceipt(home: SchedulerDatabase, run: TaskExecution | null) {
  if (run?.status === "pending" || run?.status === "running") {
    if (!home.isActive()) return null
    const receipt = await home.getExecution(run.id, {
      expectedTaskId: run.taskId,
      includePendingStarts: true,
      receiptOnly: true,
    })
    if (!home.isActive() || receipt?.runRevision !== run.runRevision) return null
    run = receipt
  }
  return run?.status === MANUAL_REVIEW_CHANGED.status &&
    run.terminalReason === MANUAL_REVIEW_CHANGED.terminalReason
    ? null
    : run
}

interface RunTaskNowOptions extends Partial<TaskOccurrenceTarget>, ManualRunCondition {
  triggerSource?: TaskExecutionTriggerSource
  requestId?: string
  /** Merged over the row's payload for this one run, as an event fire's is. */
  payload?: Record<string, unknown>
  /**
   * Called with the execution row as soon as the run has started, before
   * it settles. The returned promise still resolves with the settled row;
   * this is for a caller that has to hand back an execution id now
   * without waiting for the work, which can take as long as the task's
   * timeout. Not called for a start that ended without running (skipped
   * or buffered): the returned promise already answers those right away.
   */
  onAccepted?: (execution: TaskExecution) => void
}

interface TaskDeleteOptions extends Partial<TaskOccurrenceTarget> {
  confirmStop?: boolean
  stopTimeoutMs?: number
  expectedRunStats?: TaskRunCounts
  requireMissingAdapterId?: string
  expectedAdapterId?: string
}

function isSchedulerDatabaseMovedError(error: unknown): boolean {
  return error instanceof Error && error.name === "SchedulerDatabaseMovedError"
}

export { isDeliveryUncertainError }
import { registerPendingAccountWriteFlusher } from "@/lib/accounts/pending-write-flush"
import { unlessAborted } from "@/lib/utils/abort"
import {
  bootReplayAllowed,
  reportHeldBootReplays,
  whenBootReplayAllowed,
} from "@/lib/runtime/boot-replay"
import { publishTopic } from "@/lib/runtime/topics"
import {
  checkRunConditions,
  isConditionSkip,
  omitUndecided,
  UNDECIDED_CHECKS_BEFORE_NOTICE,
} from "./run-conditions"
import {
  applyJitter,
  evaluateMonitorOutcome,
  fnv1a32,
  isAtMaxRuns,
  isDeferredFire,
  isPastEndAt,
  normalizeMissedRunConfig,
  isSlotMissed,
  planMissedRunSlots,
  summarizeMissedRuns,
  type PlanMissedRunSlotsInput,
  slotWindowEndMs,
  isSlotOutsideCatchupWindow,
  isExpiredScheduledStart,
  isManualTrigger,
  withoutHostPlacement,
  startBudget,
  startPastDeadline,
  TIMER_LATENESS_GRACE_MS,
  resolveMissedRunPolicy,
  resolveOverlapPolicy,
  wakeupRule,
  type MissedRunSlotPlan,
} from "./runtime-policy"
import { reconcileMaintenanceNotifications } from "./managed-tasks"
import { awaitsAcceptance, deliveryChannelKey, mergeDeliverySummary } from "./delivery-status"
import { matchesScheduledActionTarget, scheduledActionTarget } from "./notification-commands"
import {
  deliverTaskNotification,
  resolveImTargetId,
  captureFollowedNotification,
  resumeFollowedNotification,
  notifyTaskEvent,
  type TaskEventType,
} from "./notification-integration"
import {
  isRetiredMaintenanceTask,
  isSilentMaintenanceType,
  SILENT_MAINTENANCE_NOTIFICATION,
} from "./maintenance-tasks"
import { completionOutcomeOf, emitSchedulerEvent, TASK_COMPLETED_EVENT } from "./event-integration"
import { SchedulerError } from "./errors"
import type { ScheduleRegistrationUpdate } from "@/lib/plugin/core/lifecycle-state"
import {
  deferPluginTask,
  isPluginRuntimeStarting,
  type PluginTaskWake,
  subscribePluginRuntimeReady,
} from "@/lib/plugin/lifecycle/runtime-state"
import { recordPhase, summarizePhases } from "./execution-phases"
import {
  PREWARM_TIMEOUT_MS,
  getTaskPrewarmer,
  parsePrewarmAlarmId,
  planPrewarmAt,
  prewarmAlarmId,
} from "./prewarm"
import { hasTaskExecutorOwner, loadTaskExecutorOwner } from "./executor-owners"
import { executionChannelName } from "./tab-lock"
import { RendererTimingDriver } from "./timing/renderer-driver"
import { RustDaemonTimingDriver } from "./timing/rust-daemon-driver"
import { MAX_TIMEOUT_MS, NodeTimingDriver } from "./timing/node-driver"
import { WallClockTimers } from "./timing/wall-clock-timers"
import { detectPlatform } from "@/lib/platform/detect"
import { authorityHostLiveness } from "@/lib/placement/authority-host"
import {
  readExecutionAuthorityConfig,
  resolveExecutionAuthority,
  subscribeExecutionAuthorityConfig,
  type AuthorityDecision as ExecutionAuthorityDecision,
} from "@/lib/placement/authority"
import {
  assertRunsHere,
  isOwnedElsewhere,
  resolveItemTimingAuthority,
} from "@/lib/placement/ownership"
import type {
  ItemContactGuard,
  ItemOwner,
  ItemOwnerRemoteHost,
} from "@cognia/plugin-contract/types/placement/item-owner"
import {
  payloadWithTrustedProvenance,
  readScheduleProvenance,
  withoutScheduleProvenance,
  type ImScheduleProvenance,
} from "./schedule-provenance"
import type { LeaderAwareTimingDriver, SchedulerTimingDriver } from "@/types/scheduler"
import { loggers } from "@cognia/logging"
import { getPluginEventHooks, getPluginLifecycleHooks } from "@/lib/plugin/messaging/hooks-system"
import {
  applyTaskEdit,
  buildTaskEditPatch,
  keepsTaskCursor,
  sameTaskCadence,
  sameTaskTrigger,
} from "./task-edit"
import { normalizeTaskTrigger } from "./trigger-normalizer"
import { parseTaskImport, type TaskVersion } from "./task-import"

export interface CreateTaskOptions {
  intervalLoop?: import("@/types/loop").Loop
  /** The IM origin, from the host-side `/schedule` handler only. */
  imScheduleProvenance?: ImScheduleProvenance
  /** The local person is creating this task themselves (`local-authorization.ts`). */
  localAuthorization?: LocalPersonRun
  /** Whose task limit this create takes a place in. Unset for the app's own tasks. */
  quota?: TaskWriteSource
}

function scheduledTaskHookSummary(task: ScheduledTask) {
  return {
    id: task.id,
    name: task.name,
    type: task.type,
    trigger: task.trigger,
    ...(task.type === "plugin" && typeof task.payload?.pluginId === "string"
      ? { pluginId: task.payload.pluginId }
      : {}),
    ...(task.type === "plugin" && typeof task.payload?.handler === "string"
      ? { handler: task.payload.handler }
      : {}),
  }
}

export interface UpdateTaskOptions extends Partial<TaskPrecondition> {
  onSaved?: (stamp: TaskPrecondition) => void
  suspendForPlugin?: true
  replace?: boolean
  /** Who is writing; only `"user"` advances `humanRevision`. */
  source?: TaskWriteSource
  /** The local person is making this edit themselves (`local-authorization.ts`). */
  localAuthorization?: LocalPersonRun
}

/**
 * Drop a housekeeping interval's hold on the event loop.
 *
 * `unref` exists on Node timer handles only; browsers return a number, so this
 * is a no-op there. Without it, a Node host that boots the scheduler — the CLI
 * with `--plugin-tools`, the supervised brain — can never exit: the one-shot
 * `cognia-agent run` finished its turn and then hung on these two timers
 * forever. Long-lived hosts keep the loop alive through their own server
 * socket or TUI input, so the intervals still fire there; the per-task alarms
 * in `timing/node-driver.ts` are unref'd for exactly the same reason.
 */
function unrefTimer(handle: ReturnType<typeof setInterval> | null): void {
  ;(handle as unknown as { unref?: () => void } | null)?.unref?.()
}

function renewExecutionAdmission(
  home: SchedulerDatabase,
  executionId: string,
  admissionId: string
) {
  const refresh = (parked?: boolean) => {
    if (!home.isActive()) return
    void home
      .refreshAdmission(executionId, admissionId, parked)
      .catch((error) => log.warn("Could not renew scheduler execution", error))
  }
  const lease = setInterval(() => refresh(), EXECUTION_LEASE_MS / 3)
  unrefTimer(lease)
  return { lease, refresh }
}

import { normalizeConversationalTaskPayload } from "./conversational-task-authoring"
import {
  assertResolvedScheduleTargetRunsUnattended,
  assertScheduleTargetRunsUnattended,
} from "./ssh-workspace-schedule"
import { resolveCatchupDefaults } from "./catchup-policy"
import { defaultMaxRetries, taskRetryDelay } from "./retry-policy"
import { latestElapsedSlot, overrideThroughMs, scheduledOccurrenceExecutionId } from "./occurrence"
import {
  buildPendingQueuedStart,
  canRunQueuedStart,
  decideRecoveredQueuedStart,
  decideRecoveredSlot,
  durablePayloadOverride,
  serializePendingStarts,
  withdrawnStartReason,
  type PendingFollowedRun,
  type PendingStart,
  type PendingRetry,
  type PendingSlotClaim,
} from "./pending-starts"
import {
  detectSystemSchedulerPlatform,
  promoteToSystemTask,
  promotionWindowConflict,
  normalizedSystemTaskId,
  matchesPromotionAction,
  sameMirrorIdentity,
  type MirrorIdentity,
  promotionTokenMatches,
  type SystemSchedulerPlatform,
} from "./promote-to-system"
import type {
  CreateSystemTaskInput,
  SystemTask,
  TaskOperationResponse,
} from "@cognia/plugin-contract/types/scheduler/system-scheduler"
import { goalOutcome, isTerminalGoalStatus } from "@cognia/plugin-contract/types/goal"
import type { CancelExecutionOutcome } from "@cognia/plugin-contract/lib/scheduler/task-scheduler"
export type { CancelExecutionOutcome } from "@cognia/plugin-contract/lib/scheduler/task-scheduler"

type SettledExecutionParams = {
  /** Reuse an id a caller already holds; a fresh one otherwise. */
  id?: string
  runRevision?: string
  status: TaskExecution["status"]
  triggerSource: TaskExecutionTriggerSource
  scheduledFor?: Date
  backfillBatchId?: string
  terminalReason: string
  message: string
  retryAttempt?: number
}

export type ResendNotificationOutcome =
  | {
      ok: true
      delivery: NonNullable<TaskExecution["delivery"]>
      attemptDelivery?: TaskExecution["delivery"]
    }
  | {
      ok: false
      reason:
        "not-found" | "still-running" | "no-channels" | "delivery-failed" | "unsupported-on-remote"
      delivery?: TaskExecution["delivery"]
      attemptDelivery?: TaskExecution["delivery"]
      error?: string
      /** Why no channel sent anything, as a `scheduler.delivery.reasons` key. */
      skipReason?: string
    }

// Logger
const log = loggers.scheduler
const activeResends = new Map<string, Promise<ResendNotificationOutcome>>()

// Task executor registry
export type TaskExecutor = (
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal
) => Promise<TaskExecutorResult>

const executors: Map<string, TaskExecutor> = new Map()

type MirrorRegistration = Partial<
  Pick<SystemTask, "action" | "registration_revision" | "registration_identity" | "metadata_state">
> & { status: string }

type ReviewedRegistration = { expectedRegistrationRevision?: string }

export type PromotionReceipt = MirrorIdentity &
  Pick<NonNullable<ScheduledTask["promotion"]>, "backend"> & {
    registrationRevision?: string
  }

function matchesMirrorRegistration(
  taskId: string,
  mirror: MirrorIdentity,
  observed: MirrorRegistration | undefined,
  expectedRevision?: string
) {
  if (expectedRevision !== undefined && expectedRevision !== observed?.registration_revision)
    return false
  if (
    mirror.registrationIdentity !== undefined
      ? mirror.registrationIdentity !== observed?.registration_identity
      : observed?.metadata_state === "degraded"
  )
    return false
  if (!observed?.action)
    return (
      observed?.registration_revision === undefined && observed?.registration_identity === undefined
    )
  return matchesPromotionAction(taskId, mirror.token, observed.action)
}

function sameMirrorIntent(current: ScheduledTask, expected: ScheduledTask) {
  return (
    sameTaskRevision(current, expected) &&
    sameMirrorIdentity(current.promotion, expected.promotion) &&
    current.status === expected.status &&
    current.promotion?.pendingRegistrationRevision ===
      expected.promotion?.pendingRegistrationRevision &&
    current.promotion?.desiredEnabled === expected.promotion?.desiredEnabled
  )
}

function canKeepMirror(
  taskId: string,
  mirror: MirrorIdentity,
  observed: MirrorRegistration | null | undefined
) {
  return (
    observed !== null &&
    (!observed || ["enabled", "running", "disabled"].includes(observed.status)) &&
    matchesMirrorRegistration(taskId, mirror, observed)
  )
}

/**
 * The OS-scheduler operations promotion needs. Defaults to
 * `lib/native/system-scheduler` (Tauri commands); injectable so tests and
 * non-desktop hosts never touch IPC.
 */
export interface PromotionSystemSchedulerPort {
  createSystemTask(
    input: CreateSystemTaskInput,
    confirmed?: boolean
  ): Promise<TaskOperationResponse>
  listSystemTasks?(): Promise<(MirrorRegistration & { id: string })[]>
  getSystemTask?(systemTaskId: string): Promise<MirrorRegistration | null>
  deleteSystemTask(systemTaskId: string, expectedRevision?: string): Promise<boolean>
  enableSystemTask(systemTaskId: string, expectedRevision?: string): Promise<boolean>
  disableSystemTask(systemTaskId: string, expectedRevision?: string): Promise<boolean>
  getSchedulerCapabilities(): Promise<{ available: boolean; backend: string }>
}

export type PromoteTaskResult =
  | { status: "promoted"; task: ScheduledTask; systemTaskId: string }
  | {
      status: "confirmation_required"
      confirmationId: string
      input: CreateSystemTaskInput
      token: string
    }
  | { status: "not_promotable"; reason: string }
  | { status: "unavailable"; reason: string }
  | { status: "error"; reason: string }

async function loadNativeSystemScheduler(): Promise<PromotionSystemSchedulerPort> {
  const native = await import("@/lib/native/system-scheduler")
  return {
    createSystemTask: (input, confirmed) => native.createSystemTask(input, confirmed),
    listSystemTasks: () => native.listSystemTasks(),
    getSystemTask: (id) => native.getSystemTask(id),
    deleteSystemTask: native.deleteSystemTask,
    enableSystemTask: native.enableSystemTask,
    disableSystemTask: native.disableSystemTask,
    getSchedulerCapabilities: () => native.getSchedulerCapabilities(),
  }
}

/**
 * Listeners resolved when a specific task type gains an executor. Used by the
 * boot registration grace: subsystems register their executors from their
 * own boot chunk (connectors → `integrations`, scheduler → `workflow-automation`),
 * so a persisted `connection:*` task can come due before its executor exists.
 * Instead of failing immediately the scheduler waits (bounded) for this event.
 */
const executorRegistrationListeners: Map<string, Set<() => void>> = new Map()

/**
 * How long after scheduler start a due task may wait for its executor to be
 * registered before failing with `EXECUTOR_NOT_FOUND`. Sized for the slowest
 * deferred boot chunk on a cold desktop start; after the window the failure
 * is real (an unregistered custom/plugin handler) and must surface.
 */
export const EXECUTOR_REGISTRATION_GRACE_MS = 60_000

/**
 * Register a task executor for a specific task type
 */
export function registerTaskExecutor(taskType: string, executor: TaskExecutor): void {
  executors.set(taskType, executor)
  log.info(`Registered executor for task type: ${taskType}`)
  const waiters = executorRegistrationListeners.get(taskType)
  if (waiters) {
    executorRegistrationListeners.delete(taskType)
    for (const resolve of waiters) resolve()
  }
}

/**
 * Unregister a task executor
 */
export function unregisterTaskExecutor(taskType: string): void {
  executors.delete(taskType)
  log.info(`Unregistered executor for task type: ${taskType}`)
}

/**
 * What an event fire gate answers. `payload` is merged over the task's own
 * payload (after the `event` envelope) for the execution this fire starts.
 */
export type EventFireVerdict =
  { fire: true; payload?: Record<string, unknown> } | { fire: false; reason: string }

/** The event as `triggerEventTask` received it. */
export interface EventFireInput {
  type: string
  source?: string
  data?: Record<string, unknown>
}

/**
 * Decides, BEFORE an execution exists, whether an event may fire a task of
 * one type.
 *
 * `eventType` + `eventSource` are the only match the scheduler performs
 * itself. A subsystem whose rules filter further (who caused the event, what
 * state the world is in now, whether the event is the task's own echo) used to
 * have only one place to say no: inside its executor, after the scheduler had
 * already written an execution row and charged the fire against `maxRuns`. A
 * "wait until every child is done" rule then spent its budget on every child
 * that was not the last one. A gate answers first, so a non-matching event
 * leaves no row and costs nothing.
 *
 * A gate may persist state of its own (a held input) but must not execute
 * the task's work; that is the executor's job and has to be recorded.
 */
export type EventFireGate = (
  task: ScheduledTask,
  event: EventFireInput,
  isCurrent: () => boolean
) => Promise<EventFireVerdict>

const eventFireGates: Map<string, EventFireGate> = new Map()

/** Register the fire gate for a task type. Last write wins, like executors. */
export function registerEventFireGate(taskType: string, gate: EventFireGate): void {
  eventFireGates.set(taskType, gate)
}

export function unregisterEventFireGate(taskType: string): void {
  eventFireGates.delete(taskType)
}

/**
 * Called once a task of one type has expired (`endAt` passed or `maxRuns`
 * consumed), after the row says so. For a subsystem whose rules promise
 * something AT their deadline (an issue wakeup that wakes its assignee when
 * the wait runs out); the expiry itself is the scheduler's and has already
 * happened. A handler that throws is logged: it cannot un-expire the task.
 */
export type TaskExpiryHandler = (
  task: ScheduledTask,
  reason: "ended" | "max-runs-reached"
) => Promise<void | { payload: Record<string, unknown> }>

const taskExpiryHandlers: Map<string, TaskExpiryHandler> = new Map()

/** Register the expiry handler for a task type. Last write wins, like executors. */
export function registerTaskExpiryHandler(taskType: string, handler: TaskExpiryHandler): void {
  taskExpiryHandlers.set(taskType, handler)
}

export function unregisterTaskExpiryHandler(taskType: string): void {
  taskExpiryHandlers.delete(taskType)
}

/**
 * One execution row reaching a state the scheduler records: a run starting
 * (`running`), a run settling (`completed` / `failed` / `cancelled`), or a
 * start that ended without running (`skipped`). A buffered start's `pending`
 * placeholder is never announced, because it is not a row yet; the run it
 * becomes is.
 *
 * `execution` is a snapshot. The scheduler keeps mutating its own object while
 * the run goes on, and a listener holding that object would see a `running`
 * event's row turn into the settled one under it.
 */
export interface TaskExecutionLifecycleEvent {
  task: ScheduledTask
  execution: TaskExecution
}

export type TaskExecutionListener = (event: TaskExecutionLifecycleEvent) => void

const executionListeners: Set<TaskExecutionListener> = new Set()

/**
 * Observe every execution state the scheduler writes, in this process.
 *
 * The `cognia-scheduler-executions` BroadcastChannel already carries the same
 * moments, but it cannot serve an in-process consumer: a channel object never
 * receives its own posts, and a headless Node host may have no
 * BroadcastChannel at all. The plugin scheduler API's `onExecution` needs an
 * answer in exactly those places, so this is a plain listener set that every
 * scheduler instance publishes to. Module level rather than per instance,
 * because `initTaskScheduler(driver)` replaces the singleton and a subscriber
 * must not silently go deaf when that happens.
 *
 * A listener that throws is logged and skipped. It cannot fail the run whose
 * state it was told about.
 */
export function subscribeToTaskExecutions(listener: TaskExecutionListener): () => void {
  executionListeners.add(listener)
  return () => {
    executionListeners.delete(listener)
  }
}

function publishExecutionEvent(task: ScheduledTask, execution: TaskExecution): void {
  if (executionListeners.size === 0) return
  const snapshot: TaskExecution = {
    ...execution,
    logs: [...execution.logs],
    ...(execution.phases ? { phases: [...execution.phases] } : {}),
  }
  for (const listener of Array.from(executionListeners)) {
    try {
      listener({ task, execution: snapshot })
    } catch (error) {
      log.warn("A task execution listener threw", {
        taskId: task.id,
        executionId: execution.id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

/**
 * Check whether a task executor is currently registered for a task type.
 */
export function hasTaskExecutor(taskType: string): boolean {
  return executors.has(taskType)
}

/**
 * Resolve when an executor for `taskType` is registered, or after `timeoutMs`
 * (whichever first). Aborting `signal` also resolves early. Returns whether an
 * executor is present afterwards.
 */
export function waitForTaskExecutor(
  taskType: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<boolean> {
  if (executors.has(taskType)) return Promise.resolve(true)
  if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", settle)
      const waiters = executorRegistrationListeners.get(taskType)
      waiters?.delete(settle)
      if (waiters && waiters.size === 0) executorRegistrationListeners.delete(taskType)
      resolve(executors.has(taskType))
    }
    const timer = setTimeout(settle, timeoutMs)
    let waiters = executorRegistrationListeners.get(taskType)
    if (!waiters) {
      waiters = new Set()
      executorRegistrationListeners.set(taskType, waiters)
    }
    waiters.add(settle)
    signal?.addEventListener("abort", settle, { once: true })
  })
}

/** Imported statuses are kept, except a value no build of this app ever wrote. */
function importedTaskStatus(status: unknown): ScheduledTaskStatus {
  return status === "active" || status === "paused" || status === "disabled" || status === "expired"
    ? status
    : "paused"
}

/** `projectId` is a soft key onto the main database's `projects` table. */
async function projectExistsHere(projectId: string): Promise<boolean> {
  const { getDb } = await import("@/lib/db/schema")
  return (await getDb().projects.get(projectId)) !== undefined
}

const RETRY_PREFIX = "retry:"
const TASK_PREFIX = "task:"

function taskAlarmId(taskId: string): string {
  return taskId.startsWith(TASK_PREFIX) ||
    taskId.startsWith(RETRY_PREFIX) ||
    parsePrewarmAlarmId(taskId) !== null
    ? TASK_PREFIX + taskId
    : taskId
}

/**
 * Pick the timing driver for the local host:
 *
 *   - `tauri`    → Rust alarm daemon (fires while minimized to the tray);
 *   - `headless` → Node timers — the brain is one always-on process, the sole
 *                  authority for its own SchedulerDB (no tab-lock, no drift poll);
 *   - `web` / `mobile` → renderer timers + multi-tab leader election.
 *
 * Exported so tests pin the mapping; `createTaskScheduler(driver)` bypasses it.
 */
export function resolveDefaultTimingDriver(): SchedulerTimingDriver {
  switch (detectPlatform()) {
    case "tauri":
      return new RustDaemonTimingDriver()
    case "headless":
      return new NodeTimingDriver()
    default:
      return new RendererTimingDriver()
  }
}

/**
 * Task Scheduler class
 */

/**
 * How long a read of the concurrency cap stays good for. Short enough that
 * lowering the ceiling on a thrashing machine takes effect while the user is
 * still watching, long enough that a burst of fires is one settings read.
 */
const CONCURRENCY_CAP_TTL_MS = 30_000

/**
 * How long a `cancel-previous` start waits for the run it cancelled to stop.
 *
 * The replacement starts only once the displaced executor has returned, not
 * when its wrapper gave up on it: until then it may still be doing the work,
 * and starting a second copy beside it is what the policy exists to prevent
 * (and, at a host cap of one, what the cap forbids). An executor that honours
 * its abort signal returns well inside this. One that does not is left
 * running, and the replacement is recorded as skipped rather than started
 * next to it.
 */
export const CANCEL_PREVIOUS_EXIT_TIMEOUT_MS = 10_000

export type ExecutionStatusEvent = {
  type: "execution-update"
  taskId: string
  executionId: string
  status: TaskExecution["status"]
  taskName: string
  duration?: number
  error?: string
  /** Keeps internal upkeep out of pet activity/speech without hiding execution history. */
  silentMaintenance?: boolean
}

/**
 * A request to stop a run, addressed to whichever context is actually running
 * it. Only the tab holding the timing lock has the `AbortController`, so a
 * cancel clicked in a second window has to travel to it.
 */
export type ExecutionCancelRequest = {
  type: "execution-cancel-request"
  executionId: string
  expectedTaskId: string
  target:
    | { admissionId: string; reason: "task-deleted" | "overlap-cancelled" | "user-cancelled" }
    | { queuedRevision: string | null; runRevision?: string }
}

type ExecutionControl = { controller: AbortController; admissionId?: string; runRevision?: string }

type AlarmActivation =
  (TaskPrecondition & { prepared: true; resumeAtMs?: number }) | { prepared: false; id: string }
type TimingChange =
  | {
      taskId: string
      retryId?: string
      queued?: boolean
      activation?: AlarmActivation
    }
  | { replacedIds: string[] }
type AlarmChange = TimingChange & { type: "alarm-change"; requestId: string }
type SchedulerChannelMessage =
  | ExecutionStatusEvent
  | ExecutionCancelRequest
  | AlarmChange
  | { type: "alarm-confirmation"; requestId: string; error?: string }

interface ExecuteTaskContext extends ManualRunCondition {
  deadlineAt?: Date
  expectedNextRunAt?: string | null
  recoveryAttempts?: number
  runRevision?: string
  backfill?: { candidate: BackfillCandidate; batchId: string }
  recovering?: boolean
  buffered?: { start: QueuedStart; receipt: TaskExecution }
  triggerSource?: TaskExecutionTriggerSource
  scheduledFor?: Date
  originExecutionId?: string
  originRunRevision?: string
  deferNextRunUpdate?: boolean
  scheduledSlotClaimed?: boolean
  /**
   * The (jittered) instant the timing driver was armed for. Present only for
   * alarm fires; it anchors the `fire-delay` phase, which is how late the
   * alarm and any buffering made the run relative to when it was due to start.
   */
  armedAtMs?: number
  /**
   * Use this id for the row this start produces, whatever it turns out to be:
   * the running execution, a skipped row, or the placeholder of a buffered
   * start (and later the run it drains into). Set when a caller was already
   * handed the id, so the id it holds always names a row that exists or will.
   */
  executionId?: string
  /**
   * What this one start merged over the row's payload (a run-now's arguments,
   * an event's envelope). Kept apart from the merged task so a buffered start
   * can re-apply it to the row it reloads when it drains, instead of running
   * with the stored payload and silently dropping it.
   */
  cause?: TaskCause
  payloadOverride?: Record<string, unknown>
  /**
   * Goes on with an execution an earlier process left waiting for a run
   * (`followed-run.ts`) instead of starting one: it was let in then, so nothing
   * here may refuse, buffer or announce it again.
   */
  followed?: {
    runId: string
    execution: TaskExecution
    finalAttempt?: boolean
    imTargetId?: string | null
    definitionRevision?: string | null
  }
  /** Called once with the execution as soon as the scheduler has decided what this start is. */
  onAccepted?: (execution: TaskExecution) => void
  /**
   * The scheduler database pinned to the account database this start began
   * in (`SchedulerDatabase.pinned`). Set by `executeTask`, so a switch while
   * it looks the slot up cannot move the run into the next account.
   */
  home?: SchedulerDatabase
}

/** `task` as the start that merged `override` over its payload runs it. */
function withPayloadOverride(
  task: ScheduledTask,
  override: Record<string, unknown> | undefined
): ScheduledTask {
  return override ? { ...task, payload: { ...task.payload, ...override } } : task
}

/** How each settled status is told. A skipped run did nothing to tell about. */
const EXECUTION_OUTCOMES: Partial<Record<TaskExecution["status"], TaskEventOutcome>> = {
  completed: "success",
  failed: "failure",
  cancelled: "cancelled",
}

type TaskDrain = { task: ScheduledTask; reason: "task-deleted" | "owned-elsewhere" }

/** A buffered start waiting for the running execution to finish (queue-one / queue-all). */
interface QueuedStart {
  overLimitApproved?: boolean
  deadlineAt?: Date
  recoveryAttempts?: number
  runRevision?: string
  persisted?: Promise<TaskExecution>
  durable?: boolean
  claiming?: boolean
  drainRequested?: boolean
  recovering?: boolean
  definitionRevision?: string | null
  triggerSource: TaskExecutionTriggerSource
  scheduledFor?: Date
  deferNextRunUpdate?: boolean
  scheduledSlotClaimed?: boolean
  armedAtMs?: number
  /** The placeholder's id, reused by the run (or skipped row) this start becomes. */
  executionId: string
  /** When it began to wait. A restart does not send it to the back. */
  queuedAt: Date
  /** The board task it starts, whose priority says how urgent it is. */
  agentTaskId?: string
  /** See `ExecuteTaskContext.payloadOverride`. */
  cause?: TaskCause
  payloadOverride?: Record<string, unknown>
  /** Pinned account database this buffered start belongs to. */
  home?: SchedulerDatabase
}

/** The board task a schedule belongs to. Its card waits for a slot, whatever its overlap policy. */
function boardTaskOf(task: ScheduledTask): string | undefined {
  const id: unknown = task.type === "agent" ? task.payload?.agentTaskId : undefined
  return typeof id === "string" ? id : undefined
}

function needsLocalAlarm(task: ScheduledTask) {
  return task.trigger.type !== "event" || !!task.endAt
}

function isSpentOnce(task: ScheduledTask): boolean {
  return (
    task.trigger.type === "once" &&
    !task.nextRunAt &&
    !!task.trigger.runAt &&
    task.trigger.runAt.getTime() <= Date.now()
  )
}

interface TaskAlarm {
  canonicalMs: number
  fireAtMs: number
  registeredAtMs: number
  definitionRevision?: string
}

interface SchedulingPass {
  home: SchedulerDatabase
  version: number
  current: () => boolean
}

interface RetryStart {
  retry: PendingRetry
  home: SchedulerDatabase
  lifecycleVersion: number
  taskLifecycleVersion: number
  state: "waiting" | "releasing" | "ready" | "dispatching"
}

const MAX_BOOT_RECOVERY_RETRIES = 5

class TaskSchedulerImpl {
  /** Ids currently armed in the timing driver (mirrors driver state for getStatus). */
  private armedTaskIds: Set<string> = new Set()
  private readonly failedAlarms = new Map<string, TaskAlarm | undefined>()
  private readonly failedSlotTaskIds = new Set<string>()
  /** Canonical (un-jittered) armed slot per task — `scheduledFor` always uses this. */
  private armedSlots = new Map<string, TaskAlarm>()
  /** Prewarm alarms armed per task id (see `./prewarm`), mirroring driver state. */
  private armedPrewarms: Map<string, number> = new Map()
  /** Prewarms in flight, aborted when their task is unscheduled or the scheduler stops. */
  private prewarmControllers: Map<string, AbortController> = new Map()
  /** Tasks currently draining for migration fence or confirmed deletion; blocks new starts (W02). */
  private stoppingTasks = new Map<string, TaskDrain>()
  /** Running executions per task (executionId → execution); >1 entry under "allow". */
  private runningByTask: Map<string, Map<string, TaskExecution>> = new Map()
  /**
   * Settled executions whose underlying executor promise has not yet returned
   * (e.g., manual cancel or timeout while the downstream agent is still winding
   * down). Held until `executorWork` settles so subsequent triggers cannot
   * overlap still-running work.
   */
  private drainingByTask: Map<string, Set<string>> = new Map()
  /** Abort controllers per running execution (cancel-previous + timeout share them). */
  private executionControllers = new Map<string, ExecutionControl>()
  /**
   * Settles once an execution has let go of everything it holds: its row is
   * no longer counted as running AND its executor has returned. A timed-out or
   * cancelled run stops being counted as soon as its wrapper gives up, but an
   * executor that ignores the signal is still working; `cancel-previous` waits
   * on this, not on the count.
   */
  private executionReleases: Map<string, Promise<void>> = new Map()
  /** Bumped by every `cancel-previous` start, so only the newest one proceeds. */
  private replacementEpochs: Map<string, number> = new Map()
  /** Buffered starts per task for the queue-one / queue-all overlap policies. */
  private queues: Map<string, QueuedStart[]> = new Map()
  /**
   * Slot occurrences a start is deciding on right now (see `executeTask`).
   * Held from before the row lookup until the start is running, buffered or
   * recorded, so two fires of one slot cannot both miss each other.
   */
  private occurrenceClaims: Set<string> = new Set()
  private readonly interruptedSlots = new Map<
    string,
    { taskId: string; runRevision?: string; attempts: number }
  >()
  private readonly retryChains = new Map<string, Map<string, RetryStart>>()
  /** One replay pipeline per task and lifecycle; minute polls may overlap slow work. */
  private catchupVersions = new Map<string, number>()
  private readonly armedRetries = new Map<string, RetryStart>()
  private readonly retryTimers = new WallClockTimers(MAX_TIMEOUT_MS)
  /** Invalidates async work from an older pause/delete lifecycle for one task. */
  private taskLifecycleVersions: Map<string, number> = new Map()
  private isInitialized = false
  /** Shared by concurrent early callers so the timing driver starts once. */
  private initializationPromise: Promise<void> | null = null
  /** Invalidates async initialization work when stop() begins a new lifecycle. */
  private lifecycleVersion = 0
  private leadershipVersion = 0
  /** Becomes true immediately after driver.start(), before boot tasks are armed. */
  private driverReady = false
  /** Epoch-ms when the driver started; anchors the executor-registration grace. */
  private startedAtMs = 0
  /** Guards the one-shot recovery of pending starts per start-up (`recoverPendingStarts`). */
  private pendingStartsRecovered = false
  /**
   * Boot replays are held (ADR-0260 §4). A task with a start accepted before
   * the restart is neither armed nor caught up until the gate opens, because
   * its starts must be recovered before it is armed (`scheduleAllActiveTasks`).
   * A recurring task that would replay missed slots waits the same way. Every
   * other task is armed and fires as usual.
   */
  private heldStartTasks = new Set<string>()
  private readonly pluginBootTasks = new Map<string, Map<string, PluginTaskWake | undefined>>()
  private stopWaitingForPlugins?: () => void
  private heldCatchUpTasks = new Map<
    string,
    { task: ScheduledTask; home: SchedulerDatabase; version: number } | undefined
  >()
  private pendingStartsWaiting = false
  private catchUpWaiting = false
  private deprecatedTasksSwept = false
  /** Guards the one-shot orphaned `connection:*` sweep per process. */
  private connectionOrphansSwept = false
  /** Guards the one-shot boot reconcile so multiple authority transitions in a
   * single process don't re-cancel executions repeatedly. Set only after a
   * successful scan so transient DB errors can be retried boundedly (#6). */
  private staleExecutionsReconciled = false
  private staleReconcileAttempts = 0
  private pendingStartRecoveryAttempts = 0
  /** Execution ids created by THIS process while boot reconcile is still pending. */
  private postBootExecutionIds = new Set<string>()
  private bootRecoveryInFlight: Promise<void> | null = null
  private taskWorkspacesBackfilled = false
  private checkInterval: ReturnType<typeof setInterval> | null = null
  private cleanupInterval: ReturnType<typeof setInterval> | null = null
  private leaderUnsubscribe: (() => void) | null = null
  private visibilityHandler: (() => void) | null = null
  private executionChannel: BroadcastChannel | null = null
  /**
   * Pluggable timing source. Resolved on `initialize()` by host platform —
   * Rust alarm daemon (Tauri desktop), Node timers (headless Node backend), renderer
   * timers + tab-lock (web / mobile) — unless a driver was injected via
   * `createTaskScheduler(driver)` for tests. See `resolveDefaultTimingDriver`.
   */
  private driver: SchedulerTimingDriver | null
  /** Injectable randomness source for deterministic jitter in tests. */
  private rng: () => number

  private suspended: boolean

  constructor(
    driver?: SchedulerTimingDriver,
    opts: { rng?: () => number; suspended?: boolean } = {}
  ) {
    this.suspended = opts.suspended ?? false
    this.driver = driver ?? null
    this.rng = opts.rng ?? Math.random
    this.retryTimers.onDue((taskId, fireAtMs) => {
      void this.handleRetryDue(taskId, fireAtMs, this.lifecycleVersion).catch((error) =>
        log.error("Retry timer failed", error)
      )
    })
  }

  /** Whether any execution of this task is currently running or still draining. */
  private isTaskRunning(taskId: string): boolean {
    return (
      (this.runningByTask.get(taskId)?.size ?? 0) > 0 ||
      (this.drainingByTask.get(taskId)?.size ?? 0) > 0
    )
  }

  private trackRunning(execution: TaskExecution): void {
    let perTask = this.runningByTask.get(execution.taskId)
    if (!perTask) {
      perTask = new Map()
      this.runningByTask.set(execution.taskId, perTask)
    }
    perTask.set(execution.id, execution)
  }

  private untrackRunning(execution: TaskExecution): void {
    this.parkedExecutions.delete(execution.id)
    const perTask = this.runningByTask.get(execution.taskId)
    if (!perTask) return
    perTask.delete(execution.id)
    if (perTask.size === 0) this.runningByTask.delete(execution.taskId)
  }

  private trackDraining(taskId: string, executionId: string): void {
    let perTask = this.drainingByTask.get(taskId)
    if (!perTask) {
      perTask = new Set()
      this.drainingByTask.set(taskId, perTask)
    }
    perTask.add(executionId)
  }

  private untrackDraining(taskId: string, executionId: string): void {
    const perTask = this.drainingByTask.get(taskId)
    if (!perTask) return
    perTask.delete(executionId)
    if (perTask.size === 0) this.drainingByTask.delete(taskId)
  }

  /** Executions running or still draining across every task (host cap & idle count). */
  private totalRunning(): number {
    let total = 0
    for (const perTask of this.runningByTask.values()) total += perTask.size
    for (const perTask of this.drainingByTask.values()) total += perTask.size
    return total
  }

  /**
   * Executions whose followed run stands still (`FollowedRunHost.park`). They
   * keep their task busy and hold no slot of the host's ceiling: a run waiting
   * for a person may wait for days.
   */
  private parkedExecutions = new Set<string>()
  private stopListeningToReleases?: () => void
  private alarmRequests = new Map<string, (error?: string) => void>()

  private async notifyTimingLeader(
    change: TimingChange,
    requireConfirmation = false
  ): Promise<void> {
    const channel = this.executionChannel
    const driver = this.driver
    if (!driver?.supportsLeaderElection || (driver as LeaderAwareTimingDriver).isLeader()) return
    if (!channel) {
      if (requireConfirmation)
        throw new Error("No channel to confirm the alarm with the timing leader")
      return
    }
    const requestId = nanoid()
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: string) => {
        clearTimeout(timer)
        this.alarmRequests.delete(requestId)
        if (error) reject(new Error(error))
        else resolve()
      }
      const timer = setTimeout(() => finish("Timing leader did not confirm the alarm"), 2000)
      this.alarmRequests.set(requestId, finish)
      try {
        channel.postMessage({ type: "alarm-change", requestId, ...change } satisfies AlarmChange)
      } catch (error) {
        finish(String(error))
      }
    })
  }

  private async syncActivationAlarm(
    task: ScheduledTask,
    version: number,
    activation: AlarmActivation
  ): Promise<void> {
    if (!this.driverReady && !this.suspended) await this.initialize()
    if (this.suspended || !this.driverReady || version !== this.lifecycleVersion)
      throw new Error("The scheduler changed during activation")
    if (
      this.driver?.supportsLeaderElection &&
      !(this.driver as LeaderAwareTimingDriver).isLeader()
    ) {
      return this.notifyTimingLeader({ taskId: task.id, activation }, true)
    }
    if (!activation.prepared) {
      const due = task.trigger.type === "event" ? task.endAt : task.nextRunAt
      const arm = this.armedSlots.get(task.id)
      if (arm && this.armedTaskIds.has(task.id) && arm.canonicalMs === due?.getTime()) {
        arm.definitionRevision = task.definitionRevision
        return
      }
      if (due && due.getTime() <= Date.now()) {
        await this.handleTaskDue(task.id, arm?.fireAtMs ?? due.getTime(), version)
        return
      }
    }
    const resumeAtMs = activation.prepared ? activation.resumeAtMs : undefined
    const schedule =
      resumeAtMs === undefined ? task : { ...task, ...resumePlan(task, new Date(resumeAtMs)) }
    await this.scheduleTask({ ...schedule, status: "active" }, version)
    if (
      !this.armedTaskIds.has(task.id) ||
      this.armedSlots.get(task.id)?.definitionRevision !== task.definitionRevision
    )
      throw new Error("The alarm was not registered")
  }

  private async activateWithAlarm(
    task: ScheduledTask,
    { home, version, current }: SchedulingPass,
    resume?: {
      at: Date
      plan: Partial<ScheduledTask>
      onPluginSuspended?: (stamp: TaskPrecondition) => void
    }
  ): Promise<ScheduledTask | null> {
    const id = nanoid()
    let active: ScheduledTask | null = null
    try {
      await this.syncActivationAlarm(task, version, {
        ...taskActionTarget(task),
        prepared: true,
        resumeAtMs: resume?.at.getTime(),
      })
      active = await home.mutateTask(
        task.id,
        (stored) =>
          current() && stored.status === "paused" && sameTaskRevision(stored, task)
            ? (resume?.plan ?? { status: "active" })
            : null,
        { beginAlarmActivation: id }
      )
    } finally {
      if (!active && current()) {
        const arm = this.armedSlots.get(task.id)
        if (arm && arm.definitionRevision === task.definitionRevision) this.unscheduleTask(task.id)
        await this.notifyTimingLeader({ taskId: task.id })
      }
    }
    if (!active) return null
    const due = active.nextRunAt?.getTime()
    try {
      const saved = current() ? await home.getTask(task.id, id) : null
      if (!current()) throw new Error("The scheduler changed during activation")
      if (!saved || saved.status !== "active") return saved
      await this.syncActivationAlarm(saved, version, { prepared: false, id })
      if (!current()) throw new Error("The scheduler changed during activation")
      return await home.getTask(task.id, id)
    } catch (error) {
      if (home.isActive()) {
        const paused = await home.mutateTask(
          task.id,
          (stored) => {
            if (stored.status !== "active" || stored.nextRunAt?.getTime() !== due) return null
            const pause = pausePlan(stored)
            if (
              !pause ||
              !resume ||
              task.lastTerminalReason !== "auto-paused" ||
              stored.lastTerminalAt
            )
              return pause
            return {
              ...pause,
              consecutiveFailures: task.consecutiveFailures,
              lastTerminalReason: task.lastTerminalReason,
              lastTerminalAt: task.lastTerminalAt,
            }
          },
          { expectedAlarmActivation: id, suspendForPlugin: !!resume?.onPluginSuspended }
        )
        if (paused && home.isActive()) resume?.onPluginSuspended?.(taskPrecondition(paused))
        if (paused && current()) {
          this.unscheduleTask(task.id)
          await this.notifyTimingLeader({ taskId: task.id })
        }
      }
      throw error
    }
  }

  private schedulingPass(version: number): SchedulingPass {
    const home = schedulerDb.pinned()
    return { home, version, current: () => version === this.lifecycleVersion && home.isActive() }
  }

  private async applyAlarmChange(message: AlarmChange, version: number): Promise<void> {
    const pass = this.schedulingPass(version)
    const { home } = pass
    const leader = () =>
      pass.current() &&
      this.driver?.supportsLeaderElection === true &&
      (this.driver as LeaderAwareTimingDriver).isLeader()
    if (!leader()) return
    const { requestId } = message
    try {
      if ("replacedIds" in message) {
        await this.reconcileRemovedTasks(home, message.replacedIds, leader)
      } else if (message.queued) {
        await this.collectBufferedStarts(pass, message.taskId)
      } else if (message.retryId) {
        const [row] = await home.listTasksWithPendingStarts(message.taskId)
        const retry = row?.pending.find(
          (start) => start.kind === "retry" && start.executionId === message.retryId
        )
        if (!leader()) return
        if (retry?.kind === "retry") await this.recoverPendingRetry(row.task, retry, pass)
      } else {
        const { taskId } = message
        const { activation } = message
        const observed = this.observeTaskRuntime(taskId)
        const task = await home.getTask(
          taskId,
          activation?.prepared === false ? activation.id : undefined
        )
        if (!leader()) return
        if (!observed()) {
          if (activation) throw new Error("The saved task changed before scheduling")
          return
        }
        if (activation) {
          if (activation.prepared) {
            if (task?.status !== "paused" || !matchesTaskPrecondition(task, activation)) {
              throw new Error("The saved task changed before scheduling")
            }
            await this.syncActivationAlarm(task, version, activation)
          } else if (task?.status === "active") {
            await this.syncActivationAlarm(task, version, activation)
          }
        } else if (task?.status === "active") {
          this.unscheduleTask(taskId)
          this.retireSupersededStarts(task)
          await this.scheduleTask(task, version)
        } else {
          this.unscheduleTask(taskId)
          this.invalidateTaskLifecycle(taskId)
          this.clearTaskRetries(taskId)
          this.dropQueuedStarts(taskId)
        }
      }
      if (leader())
        this.executionChannel?.postMessage({
          type: "alarm-confirmation",
          requestId,
        } satisfies SchedulerChannelMessage)
    } catch (error) {
      if (leader())
        this.executionChannel?.postMessage({
          type: "alarm-confirmation",
          requestId,
          error: String(error),
        } satisfies SchedulerChannelMessage)
    }
  }

  /** What the host's execution ceiling is measured against. */
  private occupiedSlots(): number {
    return this.totalRunning() - this.parkedExecutions.size
  }

  private parkExecution(
    executionId: string,
    signal: AbortSignal,
    refresh: (parked: boolean) => void
  ): () => void {
    if (signal.aborted) return () => undefined
    const releaseClock = holdExecutionClock(signal)
    this.parkedExecutions.add(executionId)
    refresh(true)
    // One slot came free, as at the end of an execution.
    this.drainQueuedStart()
    // The run may come back while every slot is taken. It is going by then, so
    // the ceiling is over by one until something ends.
    return () => {
      this.parkedExecutions.delete(executionId)
      refresh(false)
      releaseClock()
    }
  }

  /** Number of scheduled executions currently running or draining on this host. */
  getActiveWorkCount(): number {
    return this.totalRunning()
  }

  // A settings read can wait indefinitely for the account DB. One slot keeps
  // dispatch live without exceeding any valid policy before its first read.
  private concurrencyCap = 1
  private concurrencyCapReadAtMs = 0
  private concurrencyCapRefresh: Promise<void> | null = null

  private refreshConcurrencyCap(): void {
    // One refresh in flight at a time. A burst of fires must not queue a burst
    // of settings reads behind each other.
    if (this.concurrencyCapRefresh) return
    const version = this.lifecycleVersion
    this.concurrencyCapRefresh = loadSchedulerPolicy()
      .then((policy) => {
        if (this.lifecycleVersion !== version) return
        const previous = this.concurrencyCap
        this.concurrencyCap = resolveConcurrencyLimit(policy.maxConcurrentExecutions)
        this.concurrencyCapReadAtMs = Date.now()
        if (this.concurrencyCap > previous) this.drainQueuedStart()
      })
      .catch((err) => {
        if (this.lifecycleVersion !== version) return
        // Keep the last known cap rather than failing open or shut. Stamp the
        // clock anyway so a settings store that is permanently unavailable is
        // retried on the interval instead of on every single fire.
        this.concurrencyCapReadAtMs = Date.now()
        log.warn("Could not read the scheduler concurrency policy, keeping the last cap:", err)
      })
      .finally(() => {
        if (this.lifecycleVersion === version) this.concurrencyCapRefresh = null
      })
  }

  /** The cap to enforce right now, refreshing it in the background when stale. */
  private currentConcurrencyCap(): number {
    if (Date.now() - this.concurrencyCapReadAtMs >= CONCURRENCY_CAP_TTL_MS) {
      this.refreshConcurrencyCap()
    }
    return this.concurrencyCap
  }

  /**
   * True when this instance may arm and fire this task.
   *
   * Three gates, in order. The driver's own leader election wins when it has
   * one — a tab lock or an alarm daemon knows better than any cross-host
   * config. Then the task's own owner (ADR-0224): a placeholder for a task
   * that moved to a paired host never fires here, and a task pinned here
   * fires whatever the global authority says. Only an unpinned task defers to
   * the configured execution authority (ADR-0128 decision 6, revised), whose
   * answer used to be an unconditional `true`, so two desktops signed into
   * the same account each armed the same cron and each fired it.
   * Unconfigured still means self-authority, so a single-machine install is
   * unchanged.
   */
  private isTimingAuthorityFor(task: Pick<ScheduledTask, "owner">): boolean {
    if (this.suspended) return false
    const driver = this.driver
    if (driver?.supportsLeaderElection && !(driver as LeaderAwareTimingDriver).isLeader()) {
      return false
    }
    const decision = resolveItemTimingAuthority(task.owner, () => this.resolveHostAuthority())
    if (decision.ownedElsewhere) return false
    if (decision.degraded && decision.authorityHostId) {
      // The work runs here, but the divergence from what was configured has to
      // be visible — a team whose cron silently stopped moving is the outcome
      // this prevents. Audited once per episode, not once per tick.
      void this.announceDegradedAuthority(decision.authorityHostId, decision.unreachableForMs)
    }
    return decision.isAuthority
  }

  /** Cached so a per-tick authority check does not re-read storage each time. */
  private authorityAnnouncedFor: string | null = null
  /** Whether unpinned tasks were this host's to fire when they were last armed. */
  private armedAsHostAuthority: boolean | null = null
  /** Passes over every active task still arming them; see `isArmedAsJudged`. */
  private armingPasses = 0
  private authorityQuestion: Promise<void> | null = null
  private stopFollowingAuthority: (() => void) | null = null

  private resolveHostAuthority(): ExecutionAuthorityDecision {
    try {
      const config = readExecutionAuthorityConfig()
      if (!config.hostId) return { isAuthority: true, degraded: false, authorityHostId: null }
      const decision = resolveExecutionAuthority({
        config,
        authorityLiveness: authorityHostLiveness(config.hostId),
        now: Date.now(),
      })
      if (decision.unconfirmed) this.askAuthority(config.hostId)
      return decision
    } catch {
      // A broken authority config must never stop every schedule on this host.
      return { isAuthority: true, degraded: false, authorityHostId: null }
    }
  }

  /**
   * Ask an authority nobody has heard from whether it is there, then act on
   * the answer. The slots that came due meanwhile were left alone, so a miss
   * arms and fires them here.
   */
  private askAuthority(hostId: string): void {
    this.authorityQuestion ??= import("@/lib/remote-host/liveness")
      .then(({ probeHostLiveness }) => probeHostLiveness(hostId))
      .then(() => this.followHostAuthority())
      .catch((error) => log.warn("Could not ask the timing authority:", error))
      .finally(() => {
        this.authorityQuestion = null
      })
  }

  /** Rearm when who fires unpinned tasks is no longer who it was when they were armed. */
  private async followHostAuthority(): Promise<void> {
    if (this.armedAsHostAuthority === null) return
    if (this.resolveHostAuthority().isAuthority === this.armedAsHostAuthority) return
    await this.reconcileTimingAuthority()
  }

  /**
   * Whether "has no timer" still means "was missed". It does not while a pass
   * is arming, nor between an authority's miss and the pass that answers it: a
   * slot this host just inherited has no timer yet and is about to get one.
   */
  private isArmedAsJudged(): boolean {
    if (this.armingPasses > 0) return false
    return this.resolveHostAuthority().isAuthority === this.armedAsHostAuthority
  }

  private async announceDegradedAuthority(
    authorityHostId: string,
    unreachableForMs: number | undefined
  ): Promise<void> {
    if (this.authorityAnnouncedFor === authorityHostId) return
    this.authorityAnnouncedFor = authorityHostId
    try {
      const { recordPlacementDegraded } = await import("@/lib/placement/degraded-audit")
      await recordPlacementDegraded({
        reason: unreachableForMs === undefined ? "authority_unknown" : "authority_unreachable",
        authorityHostId,
        ...(unreachableForMs !== undefined ? { unreachableForMs } : {}),
        at: Date.now(),
      })
    } catch {
      // Best-effort; the schedule already runs.
    }
  }

  /**
   * Initialize the scheduler
   */
  async initialize(): Promise<void> {
    this.suspended = false
    if (this.isInitialized) return
    if (this.initializationPromise) return this.initializationPromise

    const version = this.lifecycleVersion
    const initializationPromise = this.initializeOnce(version)
    this.initializationPromise = initializationPromise
    try {
      await initializationPromise
    } finally {
      if (this.initializationPromise === initializationPromise) {
        this.initializationPromise = null
      }
    }
  }

  private async initializeOnce(version: number): Promise<void> {
    const { home, current } = this.schedulingPass(version)
    const stillInitializing = () => {
      if (version !== this.lifecycleVersion) return false
      if (home.isActive()) return true
      this.stop()
      return false
    }
    log.info("Initializing task scheduler...")

    try {
      this.refreshConcurrencyCap()
      // Resolve the timing driver for this host (see resolveDefaultTimingDriver).
      if (!this.driver) {
        this.driver = resolveDefaultTimingDriver()
      }
      const driver = this.driver

      const answerTaskAlarm = (alarmId: string, firedAtMs: number) => {
        const taskId = alarmId.startsWith(TASK_PREFIX) ? alarmId.slice(TASK_PREFIX.length) : alarmId
        void this.handleTaskDue(taskId, firedAtMs, version).catch((error) =>
          log.error(`Error handling due task ${taskId}:`, error)
        )
      }
      if (driver instanceof RustDaemonTimingDriver) {
        driver.onRestoreFailure((alarmId, firedAtMs) => {
          if (version !== this.lifecycleVersion || alarmId.startsWith(RETRY_PREFIX)) return
          const prewarmId = parsePrewarmAlarmId(alarmId)
          if (prewarmId !== null) {
            if (this.armedPrewarms.get(prewarmId) === firedAtMs)
              this.armedPrewarms.delete(prewarmId)
            return
          }
          answerTaskAlarm(alarmId, firedAtMs)
        })
      }
      driver.onDue((alarmId, firedAtMs) => {
        const prewarmTaskId = parsePrewarmAlarmId(alarmId)
        if (prewarmTaskId !== null) {
          if (this.armedPrewarms.get(prewarmTaskId) !== firedAtMs) return
          void this.handlePrewarmDue(prewarmTaskId, version).catch((error) =>
            log.error(`Error handling prewarm for ${prewarmTaskId}:`, error)
          )
          return
        }
        if (alarmId.startsWith(RETRY_PREFIX)) {
          const retryTaskId = alarmId.slice(RETRY_PREFIX.length)
          void this.handleRetryDue(retryTaskId, firedAtMs, version).catch((error) =>
            log.error(`Error handling due retry for ${retryTaskId}:`, error)
          )
          return
        }
        answerTaskAlarm(alarmId, firedAtMs)
      })
      await driver.start()
      if (!stillInitializing()) return
      this.driverReady = true
      this.startedAtMs = Date.now()

      if (driver.supportsLeaderElection) {
        // Renderer: only the leader tab arms/executes. Subscribe to leadership
        // changes to (re)arm or disarm all tasks.
        const leaderAware = driver as LeaderAwareTimingDriver
        let ownsClock = leaderAware.isLeader()
        this.leaderUnsubscribe = leaderAware.onLeaderChange((isLeader) => {
          if (version !== this.lifecycleVersion || isLeader === ownsClock) return
          ownsClock = isLeader
          this.leadershipVersion++
          if (isLeader) {
            log.info("This tab became leader — scheduling all active tasks")
            this.pendingStartsRecovered = false
            this.pendingStartRecoveryAttempts = 0
            this.scheduleAllActiveTasks(version).catch((err) => {
              log.error("Error scheduling tasks after becoming leader:", err)
            })
          } else {
            log.info("This tab lost leadership — unscheduling all tasks")
            this.unscheduleAllTasks()
          }
        })
        if (leaderAware.isLeader()) {
          await this.scheduleAllActiveTasks(version)
        }
      } else {
        // Rust daemon: single native process is the sole authority.
        await this.scheduleAllActiveTasks(version)
      }
      if (!stillInitializing()) return

      // Start periodic check for missed tasks (belt-and-suspenders in both
      // modes — the executeTask concurrency guard prevents double-fire).
      this.startPeriodicCheck()

      this.stopFollowingAuthority ??= subscribeExecutionAuthorityConfig(() => {
        void this.reconcileTimingAuthority().catch((error) =>
          log.error("Error applying the timing authority:", error)
        )
      })

      // Start auto-cleanup for old executions (runs every 24 hours)
      this.startAutoCleanup()

      // Initialize BroadcastChannel for real-time execution status updates
      try {
        this.executionChannel = new BroadcastChannel(executionChannelName(home.accountScope))
        // Node's BroadcastChannel refs the event loop on its own, so this
        // status fan-out alone kept `cognia-agent run --plugin-tools` alive
        // forever once a plugin registered a scheduled task. Same reasoning as
        // `unrefTimer` above; browsers have no `unref`.
        ;(this.executionChannel as { unref?: () => void }).unref?.()
        // The channel was write-only until cancellation needed to travel the
        // other way. Only the context holding the timing lock runs executions,
        // so a cancel clicked anywhere else has to be delivered to it. Every
        // context ignores an id it does not own, which makes the broadcast
        // self-addressing without a routing table.
        this.executionChannel.onmessage = (event: MessageEvent<SchedulerChannelMessage>) => {
          if (!current()) return
          const message = event.data
          if (message?.type === "alarm-change") {
            void this.applyAlarmChange(message, version)
            return
          }
          if (message?.type === "alarm-confirmation") {
            this.alarmRequests.get(message.requestId)?.(message.error)
            return
          }
          if (
            message?.type === "execution-update" &&
            message.status !== "running" &&
            message.status !== "pending"
          ) {
            if (message.status === "cancelled")
              this.finishPendingRetry(message.taskId, message.executionId)
            if (this.queues.size || this.retryChains.size) this.drainQueuedStart()
            return
          }
          if (message?.type !== "execution-cancel-request") return
          if (!message.target || !this.ownsStart(message.executionId, message.expectedTaskId))
            return
          const target = message.target
          if ("admissionId" in target) {
            const control = this.executionControllers.get(message.executionId)
            if (control?.admissionId === target.admissionId) control.controller.abort(target.reason)
          } else {
            const control = this.executionControllers.get(message.executionId)
            if (target.runRevision !== undefined && control?.runRevision === target.runRevision) {
              control.controller.abort("user-cancelled")
              return
            }
            const queued = this.queues
              .get(message.expectedTaskId)
              ?.find((row) => row.executionId === message.executionId)
            if (!queued || (queued.definitionRevision ?? null) !== target.queuedRevision) return
            void this.withdrawQueuedStart(message.executionId, target.runRevision ?? null).catch(
              (error) =>
                log.warn(`Could not withdraw buffered start ${message.executionId}:`, error)
            )
          }
        }
      } catch {
        log.warn("BroadcastChannel not available for execution status updates")
      }

      // Visibility-aware catch-up only matters when renderer timers can be
      // throttled on a hidden tab; the Rust daemon fires regardless.
      if (driver.supportsLeaderElection && typeof document !== "undefined") {
        const leaderAware = driver as LeaderAwareTimingDriver
        this.visibilityHandler = () => {
          if (!document.hidden && leaderAware.isLeader()) {
            log.debug("Tab became visible — checking for missed tasks")
            this.checkMissedTasks().catch((err) => {
              log.error("Error checking missed tasks on visibility change:", err)
            })
          }
        }
        document.addEventListener("visibilitychange", this.visibilityHandler)
      }

      if (!this.executionChannel) {
        this.stopListeningToReleases = subscribeToTaskExecutions(({ execution }) => {
          if (
            execution.status !== "pending" &&
            execution.status !== "running" &&
            (this.queues.size > 0 || this.retryChains.size > 0)
          )
            this.drainQueuedStart()
        })
      }
      this.isInitialized = true
      publishTopic("scheduler.readiness", { initialized: true })
      log.info("Task scheduler initialized successfully")
    } catch (error) {
      if (version !== this.lifecycleVersion) return
      this.stop()
      log.error("Failed to initialize task scheduler:", error)
      throw SchedulerError.initFailed(
        error instanceof Error ? error.message : String(error),
        error instanceof Error ? error : undefined
      )
    }
  }

  /**
   * Run (or boundedly retry after a transient DB error) the boot stale-execution
   * sweep and pending-start recovery. Flags flip to `true` only after a scan
   * succeeds, and subsequent periodic ticks retry up to `MAX_BOOT_RECOVERY_RETRIES`
   * while excluding executions created by this process (#6).
   */
  private async runBootRecoveryIfNeeded(pass: SchedulingPass): Promise<void> {
    const { home, current } = pass
    if (this.bootRecoveryInFlight) {
      await this.bootRecoveryInFlight
      return
    }
    const run = (async () => {
      if (!current()) return
      if (
        !this.staleExecutionsReconciled &&
        this.staleReconcileAttempts < MAX_BOOT_RECOVERY_RETRIES
      ) {
        this.staleReconcileAttempts += 1
        try {
          const releasedTasks = new Set<string>()
          const interrupted = new Set<string>()
          const reconciled = await home.interruptStaleExecutions(new Date(), {
            excludeExecutionIds: this.postBootExecutionIds,
            releasedTasks,
            interrupted,
          })
          if (interrupted.size > 0) {
            const { endInterruptedGoals } = await import("./executors/goal-executor")
            await endInterruptedGoals(interrupted).catch((err) =>
              log.warn("Could not settle the goals of interrupted runs", { err })
            )
            await endInterruptedScheduledRuns(interrupted).catch((err) =>
              log.warn("Could not end the Host runs of interrupted runs", { err })
            )
          }
          if (current()) {
            for (const id of releasedTasks) {
              if (!this.armedSlots.has(id) && !this.failedAlarms.has(id))
                this.failedAlarms.set(id, undefined)
            }
            this.staleExecutionsReconciled = true
            this.postBootExecutionIds.clear()
          }
          if (reconciled > 0) {
            log.info(`Reconciled ${reconciled} stale scheduler execution(s) on boot`)
          }
        } catch (err) {
          log.error(
            `Failed to reconcile stale executions on boot (attempt ${this.staleReconcileAttempts}/${MAX_BOOT_RECOVERY_RETRIES}):`,
            err
          )
        }
      }
      if (!current()) return

      if (
        !this.pendingStartsRecovered &&
        this.pendingStartRecoveryAttempts < MAX_BOOT_RECOVERY_RETRIES
      ) {
        if (!bootReplayAllowed()) {
          try {
            await this.holdPendingStarts(pass)
          } catch (err) {
            log.error("Failed to hold pending scheduled starts on boot:", err)
          }
        } else {
          this.pendingStartRecoveryAttempts += 1
          try {
            const allRecovered = await this.recoverPendingStarts(pass)
            if (allRecovered && current()) {
              this.pendingStartsRecovered = true
              this.pendingStartRecoveryAttempts = 0
            }
          } catch (err) {
            log.error(
              `Failed to recover pending scheduled starts on boot (attempt ${this.pendingStartRecoveryAttempts}/${MAX_BOOT_RECOVERY_RETRIES}):`,
              err
            )
          }
        }
      }
    })()
    this.bootRecoveryInFlight = run
    try {
      await run
    } finally {
      if (this.bootRecoveryInFlight === run) {
        this.bootRecoveryInFlight = null
      }
    }
  }

  /**
   * Schedule all active tasks (called on init and when becoming leader)
   */
  private async scheduleAllActiveTasks(version: number = this.lifecycleVersion): Promise<void> {
    if (version !== this.lifecycleVersion) return
    this.armingPasses++
    try {
      await this.armActiveTasks(version)
    } finally {
      this.armingPasses--
    }
  }

  private async armActiveTasks(version: number): Promise<void> {
    const pass = this.schedulingPass(version)
    const { home, current } = pass
    this.armedAsHostAuthority = this.resolveHostAuthority().isAuthority
    // Boot reconcile & pending-start recovery (retried on subsequent ticks if
    // a transient DB error hits during boot; see `runBootRecoveryIfNeeded`).
    await this.runBootRecoveryIfNeeded(pass)
    if (!current()) return

    // Stamp the owning workspace onto rows written before scheduler v5. Here
    // rather than in the Dexie upgrade hook: the answer lives in the MAIN
    // database, and reaching across instances from inside an upgrade
    // transaction is how you get a deadlock. Best-effort — an unattributed
    // schedule still fires, it just shows in every workspace.
    if (!this.taskWorkspacesBackfilled) {
      try {
        const { backfillSessionWorkspace } = await import("./task-workspace-binding")
        const stamped = await home.backfillTaskWorkspaces(backfillSessionWorkspace)
        if (current()) this.taskWorkspacesBackfilled = true
        if (stamped > 0) log.info(`Bound ${stamped} scheduled task(s) to their workspace`)
      } catch (err) {
        log.error("Failed to backfill scheduled-task workspaces on boot:", err)
      }
      if (!current()) return
    }

    // Deprecated task types (`sync`, `ai-generation`) have no executor: park
    // them instead of letting them fire into EXECUTOR_NOT_FOUND every slot.
    if (!this.deprecatedTasksSwept) {
      try {
        const paused = await this.pauseDeprecatedTasks(pass)
        if (current()) this.deprecatedTasksSwept = true
        if (paused > 0) log.warn(`Paused ${paused} scheduled task(s) with a deprecated type`)
      } catch (err) {
        log.error("Failed to sweep deprecated-type tasks on boot:", err)
      }
      if (!current()) return
    }

    // `connection:*` tasks bind one adapter instance in their payload, but
    // their executors live in the `integrations` boot bundle — which is only
    // mounted while an adapter is enabled. A task whose adapter row is gone
    // can never execute again; left armed it fires into EXECUTOR_NOT_FOUND
    // on every retry, forever. Reap it here so orphaned rows written before
    // the adapter-removal cascade existed are cleaned too.
    if (!this.connectionOrphansSwept) {
      try {
        const { reapOrphanedConnectionTasks } = await import("./connection-task-orphans")
        if (!current()) return
        const reaped = await reapOrphanedConnectionTasks(this)
        if (current()) this.connectionOrphansSwept = true
        if (reaped.length > 0) {
          log.warn(
            `Deleted ${reaped.length} connector task(s) bound to removed adapters: ${reaped.join(", ")}`
          )
        }
      } catch (err) {
        log.error("Failed to sweep orphaned connector tasks on boot:", err)
      }
      if (!current()) return
    }

    await reconcileMaintenanceNotifications(this, current)
    if (!current()) return

    // Reading the list and registering its alarms can span a concurrent edit or fire.
    const versions = new Map(this.taskLifecycleVersions)
    const alarms = new Map(this.armedSlots)
    const tasks = await home.getTasksByStatus("active")
    if (!current()) return
    const inactive =
      this.systemSchedulerPort || detectPlatform() === "tauri"
        ? await home.getInactivePromotedTasks()
        : []
    if (!current()) return
    for (const task of [...tasks, ...inactive]) {
      if (task.promotion && this.isTimingAuthorityFor(task))
        this.mirrorWatches.set(task.id, Symbol())
    }
    await this.reconcileOsMirrors(version)
    log.info(`Found ${tasks.length} active tasks to schedule`)
    for (const task of tasks) {
      if (!current()) return
      if (
        this.heldStartTasks.has(task.id) ||
        this.taskLifecycleVersions.get(task.id) !== versions.get(task.id) ||
        this.armedSlots.get(task.id) !== alarms.get(task.id) ||
        (alarms.has(task.id) && !this.armedTaskIds.has(task.id))
      )
        continue
      await this.armStoredTask(task, version)
    }
  }

  private async armStoredTask(
    task: ScheduledTask,
    version: number,
    restore?: TaskAlarm
  ): Promise<void> {
    try {
      await this.scheduleTask(task, version, undefined, restore)
    } catch (error) {
      if (version !== this.lifecycleVersion || isSchedulerDatabaseMovedError(error)) return
      if (!this.failedAlarms.has(task.id) && !this.armedSlots.has(task.id))
        this.failedAlarms.set(task.id, restore)
      log.error(`Scheduling ${task.id} failed`, error)
    }
  }

  /**
   * Leave every task with a start accepted before the restart unarmed until
   * boot replays may run, then recover those starts and arm the tasks as a
   * new authority would.
   */
  private async holdPendingStarts({ home, current, version }: SchedulingPass): Promise<void> {
    const rows = await home.listTasksWithPendingStarts()
    if (!current()) return
    if (rows.length === 0) {
      this.pendingStartsRecovered = true
      return
    }
    for (const { task } of rows) this.heldStartTasks.add(task.id)
    if (this.pendingStartsWaiting) return
    this.pendingStartsWaiting = true
    const held = rows.reduce((count, row) => count + row.pending.length, 0)
    log.info(`Holding ${held} pending scheduled start(s) until boot replays may run`)
    void whenBootReplayAllowed("scheduler-pending-start", () => held).then(() => {
      if (!current()) return
      this.pendingStartsWaiting = false
      this.heldStartTasks.clear()
      if (!this.driverReady) return
      this.scheduleAllActiveTasks(version).catch((err) =>
        log.error("Error scheduling held tasks after boot replays resumed:", err)
      )
    })
  }

  private replayHeldWake(task: PluginTaskWake, version: number): void {
    void this.answerDueSlot(task.id, task.nextRunAt?.getTime(), undefined, version, {
      token: task.promotion?.token,
      held: task,
    }).catch((error) => log.error("Unable to replay a held OS wake", error))
  }

  /** Hold a recurring task's missed-slot replay until boot replays may run. */
  private holdCatchUp(task: ScheduledTask, version: number): void {
    this.heldCatchUpTasks.set(
      task.id,
      task.promotion ? { task, version, home: schedulerDb.pinned() } : undefined
    )
    reportHeldBootReplays("scheduler-catch-up", this.heldCatchUpTasks.size)
    if (this.catchUpWaiting) return
    this.catchUpWaiting = true
    void whenBootReplayAllowed("scheduler-catch-up", () => this.heldCatchUpTasks.size).then(() => {
      this.catchUpWaiting = false
      const held = [...this.heldCatchUpTasks.values()]
      this.heldCatchUpTasks.clear()
      if (!this.driverReady) return
      for (const wake of held) {
        if (!wake || !wake.home.isActive() || wake.version !== this.lifecycleVersion) continue
        this.replayHeldWake(wake.task, wake.version)
      }
      if (held.includes(undefined))
        this.checkMissedTasks().catch((err) =>
          log.error("Error catching up held tasks after boot replays resumed:", err)
        )
    })
  }

  /**
   * Answer every start the task rows say was accepted and never began
   * (`pending-starts.ts`): a slot claimed with its cursor, a retry scheduled
   * by a failed attempt. A row that actually dispatched to its executor means
   * the start began, so it is never repeated here; only work that never reached
   * its executor is. An execution that handed its outcome to a run goes on
   * waiting for that run. Returns `true` when every entry was handled without
   * error.
   */
  private async collectBufferedStarts(pass: SchedulingPass, taskId?: string): Promise<void> {
    if (!bootReplayAllowed()) return
    const { home, current } = pass
    if (!taskId && this.interruptedSlots.size) await this.recoverInterruptedSlots(pass)
    if (!current()) return
    const rows = await home.listBufferedStarts(taskId)
    for (const { task, pending } of rows) {
      if (!current()) return
      if (!this.isTimingAuthorityFor(task)) continue
      for (const start of pending) {
        if (!current()) return
        if (this.executionControllers.has(start.executionId)) continue
        if (start.kind === "retry") {
          if (!this.retryChains.get(task.id)?.has(start.executionId))
            await this.recoverPendingRetry(task, start, pass)
        }
      }
      await this.recoverQueuedStarts(task, pending, pass)
    }
  }

  private async recoverPendingStarts(pass: SchedulingPass): Promise<boolean> {
    const { home, current } = pass
    const rows = await home.listTasksWithPendingStarts()
    let allSucceeded = true
    // These began before the restart, so they come back before anything their
    // tasks' overlap policies would hold against them.
    for (const { task, pending } of rows) {
      for (const start of pending) {
        if (start.kind !== "follow") continue
        if (!current()) return false
        try {
          await this.recoverFollowedRun(task, start, pass)
        } catch (error) {
          allSucceeded = false
          log.error(`Could not go on following run ${start.runId}:`, error)
        }
      }
    }
    for (const { task, pending } of rows) {
      for (const start of pending) {
        if (!current()) return false
        if (
          this.executionControllers.has(start.executionId) ||
          this.queues.get(task.id)?.some((queued) => queued.executionId === start.executionId)
        )
          continue
        try {
          if (start.kind === "retry") await this.recoverPendingRetry(task, start, pass)
          else if (start.kind === "slot") await this.recoverClaimedSlot(task, start, pass)
        } catch (error) {
          allSucceeded = false
          log.error(`Could not recover the pending start ${start.executionId}:`, error)
        }
      }
      if (current()) {
        try {
          await this.recoverQueuedStarts(task, pending, pass, true)
        } catch (error) {
          allSucceeded = false
          log.error(`Could not recover queued starts for ${task.name}:`, error)
        }
      }
    }
    return allSucceeded
  }

  private discardRecoveredStart(home: SchedulerDatabase, taskId: string, original: PendingStart) {
    return home.removePendingStarts(
      taskId,
      (entry) =>
        entry.executionId === original.executionId &&
        entry.kind === original.kind &&
        serializePendingStarts([entry]) === serializePendingStarts([original])
    )
  }

  private async needsRecovery(
    pass: SchedulingPass,
    taskId: string,
    original: PendingStart
  ): Promise<boolean> {
    if (!pass.current()) return false
    const dispatched = await pass.home.hasDispatchedExecution(original.executionId, taskId)
    if (!pass.current()) return false
    if (!dispatched) return true
    await this.discardRecoveredStart(pass.home, taskId, original)
    return false
  }

  /**
   * Recover durably queued starts (`kind: "queued"`) in FIFO order after a
   * restart, re-verifying task eligibility, host ownership, timing authority,
   * retention TTL, and lifecycle bounds before re-enqueueing them into the live
   * drain loop under their original execution ids.
   */
  private async recoverQueuedStarts(
    task: ScheduledTask,
    pending: readonly PendingStart[],
    pass: SchedulingPass,
    recovering = false
  ): Promise<void> {
    const { home, current } = pass
    const now = new Date()
    const eligible: QueuedStart[] = []
    let taskExpiredReason: "max-runs-reached" | "ended" | null = null

    const known = new Set(this.queues.get(task.id)?.map((start) => start.executionId))
    for (const queued of pending) {
      if (
        queued.kind !== "queued" ||
        known.has(queued.executionId) ||
        (!recovering && this.executionControllers.has(queued.executionId))
      )
        continue
      if (!(await this.needsRecovery(pass, task.id, queued))) continue
      if (!canRunQueuedStart(task, queued)) {
        await this.createSettledExecution(
          task,
          {
            id: queued.executionId,
            runRevision: queued.runRevision,
            status: "cancelled",
            triggerSource: queued.triggerSource,
            scheduledFor: queued.scheduledFor,
            terminalReason: withdrawnStartReason(task),
            message:
              "Not started: the task stopped taking runs here before this queued start resumed",
          },
          home
        )
        continue
      }
      if (!this.isTimingAuthorityFor(task)) {
        // Another host/tab currently holds timing authority; keep the durable
        // queued entries intact until authority returns here.
        return
      }
      const ttlDecision = decideRecoveredQueuedStart({ queued, now })
      if (!ttlDecision.run) {
        await this.createSkippedExecution(
          task,
          {
            id: queued.executionId,
            runRevision: queued.runRevision,
            triggerSource: queued.triggerSource,
            scheduledFor: queued.scheduledFor,
            terminalReason: ttlDecision.terminalReason,
            message: ttlDecision.message,
          },
          home
        )
        continue
      }
      if (
        !isManualTrigger(queued.triggerSource) &&
        !queued.deadlineAt &&
        (isPastEndAt(task, now) || isAtMaxRuns(task))
      ) {
        taskExpiredReason = isAtMaxRuns(task) ? "max-runs-reached" : "ended"
        await this.createSettledExecution(
          task,
          {
            id: queued.executionId,
            runRevision: queued.runRevision,
            status: "cancelled",
            triggerSource: queued.triggerSource,
            scheduledFor: queued.scheduledFor,
            terminalReason: taskExpiredReason,
            message:
              "Not started: the task reached its lifecycle limit before this queued start resumed",
          },
          home
        )
        continue
      }
      eligible.push({
        runRevision: queued.runRevision,
        durable: true,
        overLimitApproved: queued.overLimitApproved,
        deadlineAt: queued.deadlineAt,
        recovering,
        definitionRevision: task.definitionRevision ?? null,
        triggerSource: queued.triggerSource,
        scheduledFor: queued.scheduledFor,
        deferNextRunUpdate: queued.deferNextRunUpdate,
        executionId: queued.executionId,
        queuedAt: queued.queuedAt,
        agentTaskId: boardTaskOf(task),
        ...(queued.cause && { cause: queued.cause }),
        ...(queued.payloadOverride ? { payloadOverride: queued.payloadOverride } : {}),
        home,
      })
    }

    if (taskExpiredReason) {
      await this.expireTask(task, taskExpiredReason, home)
      return
    }
    if (eligible.length === 0 || !current()) return

    // Honor `queue-one` if multiple durable entries survived recovery: newest wins.
    let toEnqueue = eligible
    if (resolveOverlapPolicy(task.config) === "queue-one" && eligible.length > 1) {
      const displaced = eligible.slice(0, -1)
      toEnqueue = [eligible[eligible.length - 1]]
      for (const old of displaced) {
        await this.createSkippedExecution(
          task,
          {
            id: old.executionId,
            runRevision: old.runRevision,
            triggerSource: old.triggerSource,
            scheduledFor: old.scheduledFor,
            terminalReason: "overlap-skipped",
            message: "Skipped: displaced by a newer queued start (queue-one)",
          },
          home
        )
      }
    }

    if (!current()) return
    const existingQueue = this.queues.get(task.id) ?? []
    const existingIds = new Set(existingQueue.map((entry) => entry.executionId))
    const merged = [
      ...existingQueue,
      ...toEnqueue.filter((entry) => !existingIds.has(entry.executionId)),
    ]
    if (existingQueue.length) {
      const order = new Map(pending.map((entry, index) => [entry.executionId, index]))
      merged.sort(
        (a, b) =>
          (order.get(a.executionId) ?? order.size) - (order.get(b.executionId) ?? order.size)
      )
    }
    if (merged.length > 0) {
      log.info(
        `Re-queueing ${merged.length} durable buffered start(s) for ${task.name} after restart`
      )
      this.queues.set(task.id, merged)
      this.drainQueuedStart()
    }
  }

  /** Whether this host still runs a task's work: active, here, and its timing authority. */
  private takesRunsHere(task: ScheduledTask): boolean {
    return (
      task.status === "active" && !isOwnedElsewhere(task.owner) && this.isTimingAuthorityFor(task)
    )
  }

  /**
   * Wait again for the run an execution handed its outcome to. Which state its
   * task is in now does not matter: the run was let in before the restart, and
   * its end is still this execution's end.
   */
  private async recoverFollowedRun(
    task: ScheduledTask,
    start: PendingFollowedRun,
    { home, current: isCurrent }: SchedulingPass
  ): Promise<void> {
    const { executionId } = start
    const current = this.executionControllers.get(executionId)?.controller
    if (current && !current.signal.aborted) return
    // Another tab or host holds the authority; the entry waits for it.
    if (!this.isTimingAuthorityFor(task)) return
    // This process stopped following it a moment ago and is still letting go.
    if (current && !(await this.awaitReleased([executionId], CANCEL_PREVIOUS_EXIT_TIMEOUT_MS))) {
      throw new Error(`Execution ${executionId} has not let go of run ${start.runId}`)
    }
    if (!isCurrent()) return
    const execution = await home.getExecution(executionId, {
      includePendingStarts: true,
      expectedTaskId: task.id,
    })
    if (!isCurrent()) return
    if (execution?.taskType === "workflow" && start.drainingStatus) {
      void this.recoverWorkflowDrain(task, start, execution, home, isCurrent).catch((error) => {
        if (home.isActive())
          log.error(`Error draining workflow ${start.runId} of ${task.name}:`, error)
      })
      return
    }
    if (!execution || (execution.status !== "running" && execution.status !== "pending")) {
      await this.discardRecoveredStart(home, task.id, start)
      return
    }
    log.info(`Following run ${start.runId} of ${task.name} again after a restart`)
    const notification = await resumeFollowedNotification(task, start.notification)
    if (!isCurrent() || !this.isTimingAuthorityFor(task)) return
    const original = {
      ...task,
      name: execution.taskName,
      notification,
      payload: execution.input ?? task.payload,
    }
    void this.executeTask(withPayloadOverride(original, start.payloadOverride), start.attempt, {
      triggerSource: start.triggerSource,
      ...(start.scheduledFor ? { scheduledFor: start.scheduledFor } : {}),
      ...(start.originExecutionId ? { originExecutionId: start.originExecutionId } : {}),
      ...(start.originRunRevision ? { originRunRevision: start.originRunRevision } : {}),
      ...(start.scheduledSlotClaimed ? { scheduledSlotClaimed: true } : {}),
      ...(start.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
      ...(start.cause && { cause: start.cause }),
      ...(start.payloadOverride ? { payloadOverride: start.payloadOverride } : {}),
      executionId,
      followed: {
        runId: start.runId,
        execution,
        finalAttempt:
          start.finalAttempt || start.definitionRevision !== (task.definitionRevision ?? null),
        imTargetId: start.notification?.imTargetId,
        definitionRevision: start.definitionRevision,
      },
      home,
    }).catch((error) => {
      if (!isSchedulerDatabaseMovedError(error)) {
        log.error(`Error while following run ${start.runId} of ${task.name}:`, error)
      }
    })
  }

  private async recoverWorkflowDrain(
    task: ScheduledTask,
    start: PendingFollowedRun,
    execution: TaskExecution,
    home: SchedulerDatabase,
    current: () => boolean
  ): Promise<void> {
    const { waitForWorkflowDrain } = await import("./executors/workflow-executor")
    const isCurrent = () => current() && this.isTimingAuthorityFor(task)
    if (!isCurrent()) return
    const id = await beginSchedulerAdmission()
    let lease: ReturnType<typeof setInterval> | undefined
    try {
      const claimed = await home.updateExecution(execution, {
        resume: { runId: start.runId, id, isCurrent },
        draining: true,
      })
      if (!claimed || !home.isActive()) return
      lease = renewExecutionAdmission(home, execution.id, id).lease
      await waitForWorkflowDrain(start.runId)
      if (!home.isActive()) return
      await home.releaseDrainingExecution(execution.id, id)
      if (current()) this.drainQueuedStart()
    } finally {
      if (lease) clearInterval(lease)
      finishSchedulerAdmission(id)
    }
  }

  /** Arm a scheduled retry again, at its time or at once if that has passed. */
  private async recoverPendingRetry(
    task: ScheduledTask,
    retry: PendingRetry,
    pass: SchedulingPass
  ): Promise<void> {
    if (!(await this.needsRecovery(pass, task.id, retry))) return
    const { home } = pass
    if (task.status !== "active" || isOwnedElsewhere(task.owner)) {
      await this.createSettledExecution(
        task,
        {
          id: retry.executionId,
          runRevision: retry.runRevision,
          status: "cancelled",
          triggerSource: "retry",
          retryAttempt: retry.attempt,
          scheduledFor: retry.scheduledFor ?? retry.availableAt,
          terminalReason: task.status === "active" ? "owned-elsewhere" : withdrawnStartReason(task),
          message:
            "Not started: the task stopped taking runs here before this scheduled retry began",
        },
        home
      )
      return
    }
    if (!this.isTimingAuthorityFor(task)) {
      // Another tab/host temporarily holds execution authority: keep the
      // durable pending entry intact for whoever holds or regains authority.
      return
    }
    log.info(`Re-arming retry ${retry.attempt} of ${task.name} after a restart`)
    await this.scheduleRetry(task, retry, pass.version, this.getTaskLifecycleVersion(task.id), home)
  }

  private deferInterruptedSlot(
    taskId: string,
    executionId: string,
    runRevision?: string,
    attempts = 0
  ) {
    if (attempts >= MAX_BOOT_RECOVERY_RETRIES) {
      this.failedSlotTaskIds.add(taskId)
      return
    }
    this.interruptedSlots.set(executionId, { taskId, runRevision, attempts: attempts + 1 })
  }

  private async recoverInterruptedSlots(pass: SchedulingPass): Promise<void> {
    for (const [executionId, failed] of [...this.interruptedSlots]) {
      if (!pass.current()) return
      if (this.interruptedSlots.get(executionId) !== failed) continue
      this.interruptedSlots.delete(executionId)
      const { taskId, runRevision, attempts } = failed
      try {
        const [row] = await pass.home.listTasksWithPendingStarts(taskId)
        const claim = row?.pending.find(
          (start) =>
            start.kind === "slot" &&
            start.executionId === executionId &&
            start.runRevision === runRevision
        )
        if (claim?.kind === "slot" && !this.ownsStart(executionId, taskId))
          await this.recoverClaimedSlot(row.task, claim, pass, attempts)
      } catch (error) {
        if (pass.current()) this.deferInterruptedSlot(taskId, executionId, runRevision, attempts)
        log.error(`Could not recover interrupted slot ${executionId}`, error)
      }
    }
  }

  /**
   * Run, skip or withdraw a slot that was claimed and never began, deciding
   * exactly as a missed slot is decided (`decideRecoveredSlot`).
   */
  private async recoverClaimedSlot(
    task: ScheduledTask,
    claim: PendingSlotClaim,
    pass: SchedulingPass,
    attempts = 0
  ): Promise<void> {
    if (!(await this.needsRecovery(pass, task.id, claim))) return
    const { home } = pass
    if (
      task.status !== "active" ||
      isOwnedElsewhere(task.owner) ||
      (claim.definitionRevision !== undefined &&
        claim.definitionRevision !== (task.definitionRevision ?? null))
    ) {
      await this.createSettledExecution(
        task,
        {
          id: claim.executionId,
          runRevision: claim.runRevision,
          status: "cancelled",
          triggerSource: claim.triggerSource,
          scheduledFor: claim.scheduledFor,
          terminalReason: withdrawnStartReason(task),
          message: "Not started: the task stopped taking runs here before this claimed slot began",
        },
        home
      )
      return
    }
    if (!this.isTimingAuthorityFor(task) || this.deferPluginStart(task)) return
    if (isPastEndAt(task, new Date())) {
      await this.createSettledExecution(
        task,
        {
          id: claim.executionId,
          runRevision: claim.runRevision,
          status: "cancelled",
          triggerSource: claim.triggerSource,
          scheduledFor: claim.scheduledFor,
          terminalReason: "ended",
          message: "The schedule ended before the reserved start was dispatched",
        },
        home
      )
      await this.expireTask(task, "ended", home)
      return
    }
    const decision = decideRecoveredSlot({
      task,
      claim,
      now: new Date(),
      nextAfter: (slot) => this.getNextRunAfter(task.trigger, slot),
    })
    if (!decision.run) {
      await this.createSkippedExecution(
        task,
        {
          id: claim.executionId,
          runRevision: claim.runRevision,
          triggerSource: claim.triggerSource,
          scheduledFor: claim.scheduledFor,
          terminalReason: decision.terminalReason,
          message: decision.message,
        },
        home
      )
      // The claim spent the run budget and the cursor; settle the bounds as a
      // finished run of the slot would.
      await this.finalizeClaimedScheduledRun(task, home)
      return
    }
    log.info(
      `Starting ${task.name}'s claimed slot ${claim.scheduledFor.toISOString()} after a restart`
    )
    // Dispatch without holding up `initialize()` on long-running executors.
    void this.executeTask(task, 0, {
      home,
      recovering: true,
      recoveryAttempts: attempts,
      executionId: claim.executionId,
      runRevision: claim.runRevision,
      triggerSource: claim.triggerSource,
      scheduledFor: claim.scheduledFor,
      scheduledSlotClaimed: true,
      ...(claim.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
    }).catch((err) => {
      if (pass.current())
        this.deferInterruptedSlot(task.id, claim.executionId, claim.runRevision, attempts)
      log.error(`Error executing recovered claimed slot for ${task.name}:`, err)
    })
  }

  /**
   * Pause every still-active task whose type is in `DEPRECATED_TASK_TYPES`
   * and record one `deprecated-type` execution row per task so the detail
   * view can explain what happened. Idempotent: paused rows are left alone.
   * Returns the number of tasks paused.
   */
  private async pauseDeprecatedTasks({ home, current }: SchedulingPass): Promise<number> {
    let paused = 0
    for (const type of DEPRECATED_TASK_TYPES) {
      if (!current()) break
      const rows = await home.getTasksByType(type)
      for (const task of rows) {
        if (!current()) return paused
        if (task.status !== "active") continue
        const receipt = this.settledExecution(task, {
          status: "skipped",
          triggerSource: "schedule",
          terminalReason: "deprecated-type",
          message: `Task type "${task.type}" is deprecated and has no executor; the task was paused. Recreate it as a "chat" task or delete it.`,
        })
        const parked = await home.mutateTask(
          task.id,
          (stored) =>
            current() &&
            stored.status === "active" &&
            stored.type === type &&
            sameTaskDefinition(stored, task)
              ? {
                  status: "paused",
                  nextRunAt: undefined,
                  ...(stored.promotion
                    ? { promotion: { ...stored.promotion, desiredEnabled: false } }
                    : {}),
                  lastTerminalReason: "deprecated-type",
                  lastTerminalAt: receipt.startedAt,
                  updatedAt: receipt.startedAt,
                }
              : null,
          { receipt }
        )
        if (!parked || !current()) continue
        this.broadcastExecutionStatus(parked, receipt)
        paused += 1
      }
    }
    return paused
  }

  /**
   * Unschedule all tasks (called when losing leadership)
   */
  private unscheduleAllTasks(): void {
    for (const taskId of Array.from(this.armedTaskIds)) {
      this.unscheduleTask(taskId)
    }
    for (const taskId of Array.from(this.armedRetries.keys())) {
      this.disarmRetry(taskId)
    }
    this.retryChains.clear()
    for (const [taskId, queue] of this.queues) {
      const local = queue.filter((start) => !start.durable && !start.scheduledSlotClaimed)
      if (local.length) this.queues.set(taskId, local)
      else this.queues.delete(taskId)
    }
  }

  /**
   * Re-evaluate the configured execution authority and arm or stand down.
   *
   * `scheduleTask` consults the authority when it arms, so a *new* task always
   * lands on the right host. Tasks armed before the operator handed authority
   * elsewhere were already in the driver, and nothing disarmed them — the host
   * that just stood down would still fire the next occurrence. The scheduler
   * calls this itself whenever the config changes, on any surface and in any
   * window, and when the authority stops or starts answering; the fire-time
   * gate in `handleTaskDue` is the backstop for a driver we cannot disarm.
   */
  async reconcileTimingAuthority(): Promise<void> {
    this.authorityAnnouncedFor = null
    if (!this.driver || !this.driverReady) return
    // Per task since ADR-0224: a task pinned here stays armed when the global
    // authority moves away, and a placeholder is never armed at all.
    const { home, current, version } = this.schedulingPass(this.lifecycleVersion)
    for (const id of new Set([...this.armedTaskIds, ...this.retryChains.keys()])) {
      const observed = this.observeTaskRuntime(id)
      const retries = this.retryChains.get(id)
      const task = await home.getTask(id)
      if (!current()) return
      if (!observed() || (task && this.isTimingAuthorityFor(task))) continue
      if (this.armedTaskIds.has(id)) this.unscheduleTask(id)
      if (retries && this.retryChains.get(id) === retries) this.clearTaskRetries(id)
    }
    this.pendingStartsRecovered = false
    this.pendingStartRecoveryAttempts = 0
    await this.scheduleAllActiveTasks(version)
  }

  /**
   * Handle a task becoming due (fired by the timing driver). Resolves the
   * latest task row and runs it through the same execution path as before.
   * `firedAtMs` is the originally-armed slot so interval cadence stays stable.
   */
  private async handleTaskDue(taskId: string, firedAtMs: number, version: number): Promise<void> {
    if (version !== this.lifecycleVersion) return
    const armed = this.armedSlots.get(taskId)
    // A queued native event belongs to the arm that emitted it. Never let an
    // old delivery consume or relabel a replacement arm (including jitter).
    if (armed && armed.fireAtMs !== firedAtMs) return
    this.armedTaskIds.delete(taskId)
    try {
      await this.answerDueSlot(taskId, armed?.canonicalMs ?? firedAtMs, firedAtMs, version)
    } catch (error) {
      if (armed && this.armedSlots.get(taskId) === armed && !isSchedulerDatabaseMovedError(error))
        this.failedAlarms.set(taskId, armed)
      throw error
    } finally {
      // Kept until the slot is claimed or handed on, so a sweep in between does
      // not take it for a missed one. A re-arm has replaced it already.
      if (this.armedSlots.get(taskId) === armed) this.armedSlots.delete(taskId)
    }
  }

  private async answerDueSlot(
    taskId: string,
    canonicalMs: number | undefined,
    firedAtMs: number | undefined,
    version: number,
    wake?: { token?: string; held?: PluginTaskWake }
  ): Promise<TaskExecution | undefined> {
    const taskVersion = this.getTaskLifecycleVersion(taskId)
    const home = schedulerDb.pinned()
    const isCurrent = () =>
      home.isActive() &&
      version === this.lifecycleVersion &&
      taskVersion === this.getTaskLifecycleVersion(taskId)
    const task = await home.getTask(taskId)
    if (!isCurrent() || !task || !this.takesRunsHere(task)) return
    if (wake) {
      if (!task.promotion || !promotionTokenMatches(task.promotion.token, wake.token)) return
      const held = wake.held
      if (
        held &&
        (held.createdAt.getTime() !== task.createdAt.getTime() ||
          held.definitionRevision !== task.definitionRevision ||
          !sameMirrorIdentity(held.promotion, task.promotion) ||
          canonicalMs !== task.nextRunAt?.getTime())
      )
        return
      canonicalMs = (
        task.nextRunAt ?? (task.trigger.type === "once" ? task.trigger.runAt : undefined)
      )?.getTime()
    } else if (task.promotion) return
    const now = new Date()
    // Lifecycle bounds are checked before consuming the persisted slot so an
    // expired task records its terminal state without advancing the schedule.
    if ((await this.expireDueTask(home, task, now)) || !isCurrent()) return
    const restoreAlarm = async (row: ScheduledTask) => {
      const arm = this.armedSlots.get(taskId)
      if (arm && arm.fireAtMs === firedAtMs && !this.armedTaskIds.has(taskId) && isCurrent())
        await this.scheduleTask(row, version, taskVersion, arm)
    }
    if (!wake && firedAtMs !== undefined && firedAtMs > Date.now()) {
      await restoreAlarm(task)
      return
    }
    // An event task is armed only to expire at its `endAt` (`scheduleTask`);
    // its work runs when its event arrives. Woken early (the bound moved
    // later since it was armed), it re-arms for the bound it has now.
    if (task.trigger.type === "event") {
      await this.scheduleTask(task)
      return
    }
    if (canonicalMs === undefined || (wake && canonicalMs > now.getTime())) return
    if (
      this.deferPluginStart(
        task,
        wake && {
          id: task.id,
          createdAt: task.createdAt,
          definitionRevision: task.definitionRevision,
          promotion: task.promotion,
          nextRunAt: task.nextRunAt,
        }
      )
    )
      return
    const scheduledFor = new Date(canonicalMs)
    const nextRunAt = this.computeNextAfterSlot(task, scheduledFor)
    // Claiming a missed slot would run what the policy may drop and persist a
    // possibly already-past `nextRunAt`, which the driver re-arms with a zero
    // delay, replaying a backlog in a tight loop. Hand the whole window to the
    // missed-run policy instead: it honors runMissedOnStartup / maxMissedRuns /
    // catchupWindowMs and lands on the first *future* slot in a single step.
    if (
      (task.trigger.type === "interval" || task.trigger.type === "cron") &&
      this.isRecurringSlotMissed(task, scheduledFor, now)
    ) {
      return this.reconcileMissedRecurringTask(task, now, version)
    }
    const occurrenceId = scheduledOccurrenceExecutionId({
      taskId,
      triggerSource: "schedule",
      scheduledFor,
    })
    const runRevision = nanoid()
    const claimedTask = await home.claimTaskSlot(
      taskId,
      scheduledFor,
      nextRunAt,
      occurrenceId
        ? {
            executionId: occurrenceId,
            runRevision,
            triggerSource: "schedule",
            expected: task,
            notBeforeMs: firedAtMs ?? canonicalMs,
          }
        : undefined
    )
    if (!claimedTask) {
      if (!wake && isCurrent() && this.armedSlots.has(taskId)) {
        const pending = await home.getTask(taskId)
        if (pending?.nextRunAt?.getTime() === canonicalMs && this.takesRunsHere(pending))
          await restoreAlarm(pending)
      }
      return
    }
    const armingNext = !!claimedTask.nextRunAt && isCurrent()
    if (armingNext) {
      try {
        await this.scheduleTask(claimedTask, version)
      } catch (error) {
        // The current slot is already reserved. A failed future alarm must
        // not discard its work; the minute sweep can recover the next slot.
        log.error(`Failed to arm next slot for ${claimedTask.name}:`, error)
      }
    }
    if (!isCurrent()) {
      if (occurrenceId)
        await this.withdrawClaimedSlot(home, claimedTask, {
          runRevision,
          executionId: occurrenceId,
          triggerSource: "schedule",
          scheduledFor,
          version,
          release: armingNext,
        })
      return
    }
    if (this.deferPluginStart(claimedTask)) return
    const run = this.executeTask(claimedTask, 0, {
      home,
      runRevision,
      triggerSource: "schedule",
      scheduledFor,
      scheduledSlotClaimed: true,
      armedAtMs: firedAtMs,
    })
    if (wake) return run
    void run.catch((err) => {
      log.error(`Error executing scheduled task ${claimedTask.name}:`, err)
    })
  }

  /**
   * Start periodic check for tasks that might have been missed
   */
  private startPeriodicCheck(): void {
    // Check every minute for any missed tasks
    this.checkInterval = setInterval(() => {
      this.checkMissedTasks().catch((err) => {
        log.error("Error checking missed tasks:", err)
      })
      // Same minute cadence as the missed-task check. The Host keeps the limit
      // to the second, so a tighter sweep would only bring its history row
      // forward.
      this.reapOverrunProcesses().catch((err) => {
        log.error("Error reaping overrun processes:", err)
      })
    }, 60000)
    unrefTimer(this.checkInterval)
  }

  /**
   * Write down which processes the Host stopped at their limit, and stop those
   * that it does not know a limit of: they were started before their task got
   * one, or got a lower one.
   *
   * The whole sweep is skipped unless some task actually sets a limit, so a
   * schedule that never opted in pays one indexed read and no supervisor call.
   */
  private async reapOverrunProcesses(): Promise<void> {
    if (!this.ownsTimingDriver()) return
    const pass = this.schedulingPass(this.lifecycleVersion)
    const authority = this.leadershipVersion
    const current = () =>
      pass.current() && authority === this.leadershipVersion && this.ownsTimingDriver()
    const commandTasks = await pass.home.getTasksByType("background-command")
    if (!current()) return
    const limited = commandTasks.filter(
      (task) => taskRuntimeLimitMs(task) !== undefined && this.isTimingAuthorityFor(task)
    )
    if (limited.length === 0) return
    const lock = `scheduler:reap:${pass.home.accountScope}`
    try {
      await withNamedLock(
        lock,
        () => this.stopOverruns(limited, pass.home, current),
        schedulerLockOptions("reap", lock)
      )
    } catch (error) {
      if (!(error instanceof NamedLockUnavailable)) throw error
    }
  }

  private ownsTimingDriver(): boolean {
    return (
      this.driverReady &&
      (!this.driver?.supportsLeaderElection || (this.driver as LeaderAwareTimingDriver).isLeader())
    )
  }

  private async stopOverruns(
    limited: ScheduledTask[],
    home: SchedulerDatabase,
    current: () => boolean
  ): Promise<void> {
    if (!current()) return
    // One supervisor read for the whole sweep, filtered here against every
    // limited task, rather than one read per task.
    const { killTaskJob } = await import("./task-processes")
    const { listBackgroundJobs } = await import("@/lib/jobs/background-jobs")
    const jobs = await listBackgroundJobs().catch(() => null)
    // A host with no supervisor has nothing to reap and must not be retried
    // per task. Distinguished from an empty list only to skip the work.
    if (jobs === null) return

    const nowMs = Date.now()
    const overrun = selectOverrunJobs({
      jobs,
      tasks: limited,
      databaseName: home.accountScope,
      nowMs,
      // Far less than the history keeps, or a row it dropped would come back.
      stoppedSinceMs: nowMs - 24 * 60 * 60 * 1000,
    })

    if (!overrun.length) return
    const reviewed = new Map(limited.map((task) => [task.id, task]))
    for (const job of overrun) {
      if (!current()) return
      const id = `runtime-exceeded:${job.jobId}`
      if (await home.getExecution(id, { expectedTaskId: job.taskId })) continue
      const task = await home.getTask(job.taskId)
      if (!current()) return
      const selected = reviewed.get(job.taskId)
      if (
        !task ||
        !selected ||
        task.createdAt.getTime() !== selected.createdAt.getTime() ||
        task.processRevision !== selected.processRevision ||
        !this.isTimingAuthorityFor(task)
      )
        continue
      if (job.limitMs !== undefined) {
        if (!sameTaskDefinition(task, selected) || taskRuntimeLimitMs(task) !== job.limitMs) {
          continue
        }
        try {
          const receipt = await killTaskJob(job.jobId)
          if (receipt.status !== "killed" || receipt.stopInitiated !== true) {
            if (receipt.status !== "exited" && receipt.stopInitiated !== false)
              log.warn(`No confirmed stop for ${job.jobId}: ${receipt.status}`)
            continue
          }
        } catch (err) {
          log.error(`Could not kill overrun job ${job.jobId}:`, err)
          continue
        }
        if (!home.isActive()) return
        log.warn(`Killed ${job.jobId} for task ${job.taskName}: ${describeOverrun(job)}`)
      }
      // Recorded against the task, because the execution that spawned this
      // process settled long ago and the run history is where a user looks to
      // find out what happened overnight. The supervisor's own row ages out.
      try {
        const receipt = this.settledExecution(task, {
          id,
          status: "cancelled",
          triggerSource: "schedule",
          terminalReason: "runtime-exceeded",
          message: describeOverrun(job),
        })
        await home.createExecution(receipt, { expectedProcessOwner: task })
        if (home.isActive()) this.broadcastExecutionStatus(task, receipt)
      } catch (error) {
        if (!(error instanceof Error && error.name === "SchedulerStartWithdrawn")) throw error
      }
    }
  }

  /**
   * Start auto-cleanup for old execution records
   * Runs every 24 hours to clean up executions older than 30 days
   */
  private startAutoCleanup(): void {
    const CLEANUP_INTERVAL = 24 * 60 * 60 * 1000 // 24 hours
    const MAX_AGE_DAYS = 30

    // Run initial cleanup
    this.cleanupOldExecutions(MAX_AGE_DAYS).catch((err) => {
      log.error("Error in initial cleanup:", err)
    })

    // Schedule periodic cleanup
    this.cleanupInterval = setInterval(() => {
      this.cleanupOldExecutions(MAX_AGE_DAYS).catch((err) => {
        log.error("Error in auto-cleanup:", err)
      })
    }, CLEANUP_INTERVAL)
    unrefTimer(this.cleanupInterval)
  }

  /**
   * Clean up old execution records
   */
  private async cleanupOldExecutions(maxAgeDays: number): Promise<void> {
    try {
      const deleted = await schedulerDb.cleanupOldExecutions(maxAgeDays)
      if (deleted > 0) {
        log.info(`Auto-cleanup: Removed ${deleted} old execution records`)
      }
    } catch (error) {
      log.error("Failed to cleanup old executions:", error)
    }
  }

  /**
   * Check and run any missed tasks
   */
  private async checkMissedTasks(): Promise<void> {
    const pass = this.schedulingPass(this.lifecycleVersion)
    const { home, current, version } = pass
    if (!this.ownsTimingDriver()) return
    const abandoned = this.staleExecutionsReconciled && (await home.hasAbandonedExecutions())
    if (!current()) return
    if (abandoned) {
      this.staleExecutionsReconciled = false
      this.staleReconcileAttempts = 0
      this.pendingStartsRecovered = false
      this.pendingStartRecoveryAttempts = 0
    }
    // Retry any boot recovery scan that hit a transient DB error during init (#6).
    if (!this.staleExecutionsReconciled || !this.pendingStartsRecovered) {
      await this.runBootRecoveryIfNeeded(pass)
      if (!current() || !this.driverReady) return
    }
    // Before judging anything missed: a slot this host left to the authority is
    // armed again when it takes over, not expired for having no timer.
    await this.followHostAuthority()
    if (!current() || !this.driverReady) return
    await this.reconcileOsMirrors(version)
    if (!current() || !this.driverReady) return
    for (const [id, failed] of [...this.failedAlarms]) {
      const observed = this.observeTaskRuntime(id)
      const task = await home.getTask(id)
      if (!current()) return
      if (!observed() || this.failedAlarms.get(id) !== failed || !this.failedAlarms.delete(id))
        continue
      if (!task || !this.takesRunsHere(task)) continue
      const restore =
        failed &&
        failed.definitionRevision === task.definitionRevision &&
        failed.canonicalMs === task.nextRunAt?.getTime()
          ? failed
          : undefined
      if (
        task.trigger.type === "once" &&
        task.nextRunAt &&
        !this.withinAlarmRecovery(task, restore)
      )
        continue
      await this.armStoredTask(task, version, restore)
    }
    await this.collectBufferedStarts(pass)
    if (!current()) return
    this.drainQueuedStart()
    const tasks = await home.getOverdueActiveTasks(new Date())
    const width = Math.min(
      tasks.length,
      Math.max(1, this.currentConcurrencyCap() - this.occupiedSlots())
    )
    let index = 0
    const worker = async () => {
      while (index < tasks.length) {
        if (!current() || !this.driverReady || !this.isArmedAsJudged()) return
        const task = tasks[index++]
        if (
          !task.nextRunAt ||
          task.promotion ||
          !this.isTimingAuthorityFor(task) ||
          this.heldStartTasks.has(task.id)
        )
          continue
        if (this.deferPluginStart(task)) continue
        const now = new Date()
        const alarm = this.armedSlots.get(task.id)
        const timerHolds = alarm?.canonicalMs === task.nextRunAt.getTime()
        if (timerHolds && !this.armedTaskIds.has(task.id)) continue
        try {
          if (isPastEndAt(task, now)) {
            await this.expireTask(task, "ended", home)
          } else if (task.trigger.type === "once") {
            if (isAtMaxRuns(task)) {
              await this.expireTask(task, "max-runs-reached", home)
              continue
            }
            if (timerHolds || this.failedAlarms.has(task.id)) {
              if (
                this.withinAlarmRecovery(task, timerHolds ? alarm : this.failedAlarms.get(task.id))
              )
                continue
            }
            await this.expireMissedOneTimeTask(task, task.nextRunAt, home)
          } else if (task.trigger.type === "cron" || task.trigger.type === "interval") {
            if (slotWindowEndMs(task.nextRunAt, task.trigger.jitterMs) >= now.getTime()) continue
            if (!this.isRecurringSlotMissed(task, task.nextRunAt, now)) {
              if (!timerHolds) {
                const observed = this.observeTaskRuntime(task.id)
                const latest = await home.getTask(task.id)
                if (
                  current() &&
                  observed() &&
                  latest &&
                  sameTaskDefinition(latest, task) &&
                  latest.nextRunAt?.getTime() === task.nextRunAt.getTime() &&
                  this.takesRunsHere(latest)
                )
                  await this.scheduleTask(latest, version)
              }
              continue
            }
            await this.reconcileMissedRecurringTask(task, now, version)
          }
        } catch (error) {
          if (!current()) return
          log.error(`Could not reconcile missed runs for ${task.id}`, error)
        }
      }
    }
    await Promise.all(Array.from({ length: width }, worker))
  }

  private withinAlarmRecovery(task: ScheduledTask, alarm?: TaskAlarm): boolean {
    if (!task.nextRunAt) return false
    const due = alarm
      ? Math.max(alarm.registeredAtMs, alarm.fireAtMs)
      : slotWindowEndMs(task.nextRunAt, task.trigger.jitterMs)
    return Date.now() <= due + TIMER_LATENESS_GRACE_MS
  }

  private isRecurringSlotMissed(task: ScheduledTask, slot: Date, now: Date): boolean {
    if (isSlotOutsideCatchupWindow(slot, now, task.config.catchupWindowMs, task.trigger.jitterMs))
      return true
    return isSlotMissed({
      slot,
      nextSlot: this.computeNextAfterSlot(task, slot),
      jitterMs: task.trigger.jitterMs,
      now,
      clockStartedAtMs: task.promotion?.promotedAt.getTime() ?? this.startedAtMs,
    })
  }

  /**
   * Select fresh eligible slots according to the task's missed-run policy. A
   * slot still inside its jitter window can run normally, so it is the next
   * slot rather than a missed one.
   */
  private collectMissedRunSlots(
    task: ScheduledTask,
    at: Date
  ): MissedRunSlotPlan & { live?: Date } {
    const now = new Date(at.getTime() - (slotWindowEndMs(at, task.trigger.jitterMs) - at.getTime()))
    const cursor = task.nextRunAt
    if (!cursor) {
      return {
        dueSlots: [],
        expiredSlots: [],
        coalescedSlots: [],
        skippedSlots: [],
        overflowSlots: [],
        nextFutureSlot: this.calculateNextRunTime(task, { fromDate: now }),
      }
    }
    const trigger = task.trigger
    const after = (from: Date, at: Date) => this.computeNextAfterSlot(task, from, at)
    const latestSlotAtOrBefore = (from: Date, at: Date) =>
      latestElapsedSlot({
        nextRunAt: from,
        now: at,
        trigger,
        intervalAnchorMs: task.intervalAnchorMs ?? task.createdAt.getTime(),
      })
    const alarm = this.armedSlots.get(task.id)
    const registeredAt =
      task.promotion?.promotedAt.getTime() ??
      (alarm?.canonicalMs === cursor.getTime() ? alarm.registeredAtMs : undefined)
    let live: Date | undefined
    if (registeredAt !== undefined && registeredAt < now.getTime()) {
      const latest = latestSlotAtOrBefore(cursor, now)
      if (
        latest &&
        latest > cursor &&
        registeredAt < latest.getTime() &&
        !this.isRecurringSlotMissed(task, latest, at)
      )
        live = latest
    }
    const input: PlanMissedRunSlotsInput = {
      firstMissedSlot: cursor,
      now,
      ...(live && { lastMissedAt: new Date(Math.min(now.getTime(), live.getTime() - 1)) }),
      policy: resolveMissedRunPolicy(task.config),
      catchupWindowMs: task.config.catchupWindowMs,
      maxMissedRuns: task.config.maxMissedRuns,
      nextSlotAfter: (slot) => this.computeNextAfterSlot(task, slot),
      latestSlotAtOrBefore,
      jumpToCutoff: (from, cutoffMs) => after(from, new Date(cutoffMs - 1)),
      jumpPastNow: after,
    }
    const plan = planMissedRunSlots(input)
    return { ...plan, live, summary: summarizeMissedRuns(input, plan, trigger) }
  }

  private async reconcileMissedRecurringTask(
    task: ScheduledTask,
    now: Date,
    version: number = this.lifecycleVersion
  ): Promise<TaskExecution | undefined> {
    if (!task.nextRunAt || this.catchupVersions.get(task.id) === version) return
    // The arm that led here may be older than the row: its slot was already
    // answered and the row waits for a later one.
    if (slotWindowEndMs(task.nextRunAt, task.trigger.jitterMs) > now.getTime()) return
    const missedRunPolicy = resolveMissedRunPolicy(task.config)
    // Replaying missed slots is a boot replay (ADR-0260 §4); skipping them is
    // not, so a task that would only skip goes on to its next slot now.
    if (missedRunPolicy !== "skip" && !bootReplayAllowed()) {
      this.holdCatchUp(task, version)
      return
    }
    this.catchupVersions.set(task.id, version)
    try {
      const home = schedulerDb.pinned()
      const taskVersion = this.getTaskLifecycleVersion(task.id)
      const isCurrent = () =>
        home.isActive() &&
        version === this.lifecycleVersion &&
        taskVersion === this.getTaskLifecycleVersion(task.id) &&
        (this.driverReady || !!task.promotion)
      const { dueSlots, expiredSlots, coalescedSlots, nextFutureSlot, summary, live } =
        this.collectMissedRunSlots(task, now)
      for (const slot of expiredSlots) {
        if (!isCurrent()) return
        await this.createSkippedExecution(
          task,
          {
            triggerSource: "catch-up",
            scheduledFor: slot,
            terminalReason: "catchup-window-expired",
            message: `Skipped: missed slot older than the catch-up window (${task.config.catchupWindowMs}ms)`,
          },
          home
        )
      }
      for (const slot of coalescedSlots) {
        if (!isCurrent()) return
        await this.createSkippedExecution(
          task,
          {
            triggerSource: "catch-up",
            scheduledFor: slot,
            terminalReason: "missed-run-coalesced",
            message: dueSlots[0]
              ? `Coalesced into the latest missed slot (${dueSlots[0].toISOString()}) by policy`
              : "Coalesced into the latest missed slot by policy",
          },
          home
        )
      }
      if (!isCurrent()) return
      if (missedRunPolicy === "skip" || dueSlots.length === 0) {
        const terminalReason =
          expiredSlots.length > 0 && dueSlots.length === 0
            ? "catchup-window-expired"
            : "missed-run-skipped"
        if (terminalReason === "missed-run-skipped") {
          await this.createSkippedExecution(
            task,
            {
              triggerSource: "catch-up",
              scheduledFor: task.nextRunAt,
              terminalReason,
              message: "Skipped missed run reconciliation by policy",
            },
            home
          )
        }
        if (!live) {
          if (!isCurrent() || !this.isTimingAuthorityFor(task)) return
          const advanced = await home.advanceTaskSchedule(
            task.id,
            task.nextRunAt,
            nextFutureSlot,
            terminalReason,
            nextFutureSlot ? "active" : "expired",
            task,
            undefined,
            summary
          )
          if (advanced && isCurrent() && this.isTimingAuthorityFor(advanced)) {
            await this.scheduleTask(advanced, version)
          }
          return
        }
      }
      const slots = live ? [...dueSlots, live] : dueSlots
      let result: TaskExecution | undefined
      let expectedRunAt: Date | undefined = task.nextRunAt
      for (let index = 0; index < slots.length; index += 1) {
        if (!isCurrent() || !expectedRunAt) return
        const latest = await home.getTask(task.id)
        if (
          !isCurrent() ||
          !latest ||
          latest.status !== "active" ||
          !sameMirrorIdentity(latest.promotion, task.promotion) ||
          latest.definitionRevision !== task.definitionRevision ||
          latest.nextRunAt?.getTime() !== expectedRunAt.getTime() ||
          !this.isTimingAuthorityFor(latest)
        )
          return
        if (isPastEndAt(latest, new Date()) || isAtMaxRuns(latest)) {
          await this.expireTask(latest, isAtMaxRuns(latest) ? "max-runs-reached" : "ended", home)
          return
        }
        const slot = slots[index]
        const triggerSource = slot === live ? "schedule" : "catch-up"
        const nextRunAt =
          slot === live
            ? this.computeNextAfterSlot(latest, slot)
            : (slots[index + 1] ?? nextFutureSlot)
        const occurrenceId = scheduledOccurrenceExecutionId({
          taskId: task.id,
          triggerSource,
          scheduledFor: slot,
        })
        const runRevision = nanoid()
        const claimed = await home.claimTaskSlot(
          task.id,
          expectedRunAt,
          nextRunAt,
          occurrenceId
            ? {
                expected: latest,
                notBeforeMs: slot.getTime(),
                missedSummary: index === 0 ? summary : undefined,
                executionId: occurrenceId,
                runRevision,
                triggerSource,
                deferNextRunUpdate: true,
                scheduledFor: slot,
              }
            : undefined
        )
        if (!claimed) {
          if (isCurrent() && Date.now() < slot.getTime()) {
            const pending = await home.getTask(task.id)
            if (
              pending &&
              isCurrent() &&
              !this.armedTaskIds.has(task.id) &&
              pending.nextRunAt?.getTime() === expectedRunAt.getTime() &&
              sameTaskDefinition(pending, latest) &&
              this.takesRunsHere(pending) &&
              this.isTimingAuthorityFor(pending)
            )
              await this.scheduleTask(pending, version, taskVersion, this.armedSlots.get(task.id))
          }
          return
        }
        if (!isCurrent() || !this.isTimingAuthorityFor(claimed)) {
          if (occurrenceId && home.isActive()) {
            await this.withdrawClaimedSlot(home, claimed, {
              runRevision,
              executionId: occurrenceId,
              triggerSource,
              scheduledFor: slot,
              version,
            })
          }
          return
        }
        if (this.deferPluginStart(claimed)) return
        try {
          result = await this.executeTask(claimed, 0, {
            runRevision,
            triggerSource,
            scheduledFor: slot,
            deferNextRunUpdate: true,
            scheduledSlotClaimed: true,
            home,
          })
        } catch (error) {
          if (!isCurrent() || isSchedulerDatabaseMovedError(error)) return
          throw error
        }
        if (!isCurrent()) return
        expectedRunAt =
          result?.terminalReason === "catchup-window-expired" ||
          result?.terminalReason === "dependencies-unmet" ||
          isConditionSkip(result?.terminalReason)
            ? nextRunAt
            : claimed.nextRunAt
      }
      const latest = await home.getTask(task.id)
      if (
        latest &&
        isCurrent() &&
        latest.status === "active" &&
        latest.nextRunAt?.getTime() === expectedRunAt?.getTime() &&
        this.isTimingAuthorityFor(latest)
      ) {
        await this.scheduleTask(latest, version)
      }
      return result
    } catch (error) {
      if (isSchedulerDatabaseMovedError(error)) return
      throw error
    } finally {
      if (this.catchupVersions.get(task.id) === version) this.catchupVersions.delete(task.id)
    }
  }

  private async expireDueTask(
    home: SchedulerDatabase,
    task: ScheduledTask,
    now: Date
  ): Promise<boolean> {
    if (isPastEndAt(task, now) || isAtMaxRuns(task)) {
      await this.expireTask(task, isAtMaxRuns(task) ? "max-runs-reached" : "ended", home)
      return true
    }
    if (task.promotion && task.trigger.type === "once") {
      const slot = task.nextRunAt ?? (task.runCount === 0 ? task.trigger.runAt : undefined)
      if (slot && now.getTime() > slot.getTime() + TIMER_LATENESS_GRACE_MS) {
        await this.expireMissedOneTimeTask(task, slot, home)
        return true
      }
    }
    return false
  }

  private async expireMissedOneTimeTask(
    task: ScheduledTask,
    slot: Date,
    home: SchedulerDatabase
  ): Promise<void> {
    const isCurrent = this.observeTaskLifecycle(task.id, home)
    const receipt = this.settledExecution(task, {
      id: scheduledOccurrenceExecutionId({
        taskId: task.id,
        triggerSource: "catch-up",
        scheduledFor: slot,
      }),
      status: "skipped",
      triggerSource: "catch-up",
      scheduledFor: slot,
      terminalReason: "once-expired",
      message: "One-time task expired before execution",
    })
    const expired = await home.advanceTaskSchedule(
      task.id,
      slot,
      undefined,
      "once-expired",
      "expired",
      task,
      { receipt, isCurrent }
    )
    if (!expired || !isCurrent()) return
    this.unscheduleTask(task.id)
    if (expired.promotion && !(await this.disableExpiredMirror(expired, home, isCurrent))) return
    this.broadcastExecutionStatus(expired, receipt)
  }

  private async disableExpiredMirror(
    expired: ScheduledTask,
    home: SchedulerDatabase,
    current: () => boolean
  ): Promise<boolean> {
    await this.syncPromotedOsTaskEnabled(expired, false, home)
    if (!current()) return false
    const latest = await home.getTask(expired.id)
    return current() && latest?.status === "expired" && sameTaskDefinition(latest, expired)
  }

  /**
   * Settle a slot this host claimed and will not start, so its pending claim
   * is answered now rather than at the next start-up. A scheduler that has
   * stopped since leaves it alone: the claim is exactly what the next
   * start-up decides (`recoverPendingStarts`).
   */
  private async withdrawClaimedSlot(
    home: SchedulerDatabase,
    task: ScheduledTask,
    claim: Pick<
      PendingSlotClaim,
      "executionId" | "runRevision" | "triggerSource" | "scheduledFor"
    > & { version: number; release?: boolean }
  ): Promise<void> {
    const current = () => home.isActive() && claim.version === this.lifecycleVersion
    if (!current()) return
    const latest = await home.getTask(task.id)
    if (!latest || !current()) return
    const receipt = this.settledExecution(latest, {
      id: claim.executionId,
      runRevision: claim.runRevision,
      status: "cancelled",
      triggerSource: claim.triggerSource,
      scheduledFor: claim.scheduledFor,
      terminalReason:
        isOwnedElsewhere(latest.owner) || !this.isTimingAuthorityFor(latest)
          ? "owned-elsewhere"
          : withdrawnStartReason(latest),
      message: "Not started: the task changed or stopped taking runs after this slot was claimed",
    })
    const settled = await home.settlePendingStart(latest, receipt, {
      kind: "slot",
      definitionRevision: task.definitionRevision ?? null,
      current,
      release: claim.release,
    })
    if (settled && !claim.release) await this.finishSettledExecution(latest, receipt, home)
  }

  /**
   * Stop the scheduler
   */
  stop(): void {
    log.info("Stopping task scheduler...")
    this.suspended = true
    this.lifecycleVersion += 1
    this.initializationPromise = null
    this.concurrencyCap = 1
    this.concurrencyCapReadAtMs = 0
    this.concurrencyCapRefresh = null

    for (const { controller } of this.executionControllers.values()) {
      controller.abort("scheduler-stopped")
    }
    for (const controller of this.prewarmControllers.values()) {
      controller.abort("scheduler-stopped")
    }
    this.prewarmControllers.clear()
    for (const taskId of [...this.armedRetries.keys()]) this.disarmRetry(taskId)
    this.retryChains.clear()
    this.stoppingTasks.clear()
    this.queues.clear()
    // Do NOT clear `drainingByTask` or `executionReleases` on stop —
    // an executor ignoring abort may still be executing in JS, and its own
    // `.then()` removes both entries once the work actually exits. If the
    // scheduler restarts before it exits, `cancel-previous` must still wait on it.

    // Unsubscribe leader-change listener (renderer driver only)
    if (this.leaderUnsubscribe) {
      this.leaderUnsubscribe()
      this.leaderUnsubscribe = null
    }

    // Remove visibility handler
    if (this.visibilityHandler && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.visibilityHandler)
      this.visibilityHandler = null
    }

    for (const finish of this.alarmRequests.values()) finish("Scheduler stopped")
    this.stopListeningToReleases?.()
    this.stopListeningToReleases = undefined
    this.stopFollowingAuthority?.()
    this.stopFollowingAuthority = null
    this.armedAsHostAuthority = null

    // Tear down the timing driver (clears its timers / leader election /
    // event listener) and forget armed ids.
    this.driver?.stop()
    this.armedTaskIds.clear()
    this.armedSlots.clear()
    this.failedAlarms.clear()
    this.failedSlotTaskIds.clear()
    this.mirrorWatches.clear()
    this.armedPrewarms.clear()
    this.armedRetries.clear()

    // Clear periodic check
    if (this.checkInterval) {
      clearInterval(this.checkInterval)
      this.checkInterval = null
    }

    // Clear auto-cleanup
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval)
      this.cleanupInterval = null
    }

    // Close execution channel
    try {
      this.executionChannel?.close()
    } catch {
      /* ignore */
    }
    this.executionChannel = null

    this.isInitialized = false
    publishTopic("scheduler.readiness", { initialized: false })
    this.driverReady = false
    // A stop → start cycle is a fresh boot; reconcile orphaned executions again.
    this.staleExecutionsReconciled = false
    this.deprecatedTasksSwept = false
    this.pendingStartsRecovered = false
    this.staleReconcileAttempts = 0
    this.pendingStartRecoveryAttempts = 0
    this.postBootExecutionIds.clear()
    this.bootRecoveryInFlight = null
    this.pendingStartsWaiting = false
    this.heldStartTasks.clear()
    this.interruptedSlots.clear()
    this.heldCatchUpTasks.clear()
    this.stopWaitingForPlugins?.()
    this.stopWaitingForPlugins = undefined
    this.pluginBootTasks.clear()
    log.info("Task scheduler stopped")
  }

  /**
   * Announce an execution state change: to other contexts over the
   * BroadcastChannel, and to in-process listeners (`subscribeToTaskExecutions`).
   */
  private broadcastExecutionStatus(task: ScheduledTask, execution: TaskExecution): void {
    publishExecutionEvent(task, execution)
    try {
      this.executionChannel?.postMessage({
        type: "execution-update",
        taskId: execution.taskId,
        executionId: execution.id,
        status: execution.status,
        taskName: execution.taskName,
        duration: execution.duration,
        error: execution.error,
        silentMaintenance: isSilentMaintenanceType(task.type),
      } satisfies ExecutionStatusEvent)
    } catch {
      /* channel closed or unavailable */
    }
  }

  /**
   * Create a new scheduled task
   */
  /**
   * Create a task.
   *
   * `options.imScheduleProvenance` is the only way to give a task an IM
   * origin; a provenance inside `input.payload` is dropped
   * (`./schedule-provenance.ts`).
   */
  async createTask(
    input: CreateScheduledTaskInput,
    options: CreateTaskOptions = {}
  ): Promise<ScheduledTask> {
    const { home, current, version } = this.schedulingPass(this.lifecycleVersion)
    if (isDeprecatedTaskType(input.type)) {
      throw SchedulerError.deprecatedTaskType(input.type)
    }
    const now = new Date()
    const normalizedTrigger = normalizeTaskTrigger(input.trigger, { now })
    // A conversation in a lightweight SSH workspace runs only while this
    // desktop holds its connection: no task may target one.
    await assertScheduleTargetRunsUnattended(input.payload)
    const quota = await taskQuotaFor(options.quota)

    // Catch-up defaults sit BETWEEN the global defaults and the caller's config,
    // so what a missed slot does follows from the task type unless the author
    // said otherwise. Only reached here: existing rows keep their stored config.
    const baseConfig: TaskExecutionConfig = {
      ...DEFAULT_EXECUTION_CONFIG,
      maxRetries: defaultMaxRetries(input.type),
      ...resolveCatchupDefaults(input.type),
    }
    const config: TaskExecutionConfig = {
      ...baseConfig,
      ...input.config,
      ...normalizeMissedRunConfig(baseConfig, input.config),
    }

    // A schedule belongs to the work it was set up for.
    //
    // `SchedulerDataSource` resolves this for anything created through the UI,
    // including the "whatever workspace is on screen" fallback. But the
    // workflow node (`action.scheduler.task.create`) and an interval `/loop`
    // reach this method directly, so that left exactly the two automated
    // creators — the ones a user is least likely to audit — writing
    // unattributed rows that then show in every workspace.
    //
    // Here the CREATING CONVERSATION is the only source consulted, never the
    // active workspace: a background creator must inherit the workspace it is
    // working in, not whatever the user happens to be looking at. Skipped
    // entirely when there is no session to ask, so this layer's independence
    // from the main database costs nothing on the common path.
    // Skipped when the caller already asked (`workspaceResolved`): the UI
    // boundary resolves first, and repeating its lookup here paid a second
    // main-database round trip under the same timeout for an answer that was
    // already known to be empty.
    let projectId = input.projectId
    if (!projectId && !input.workspaceResolved && input.createdBy?.sessionId) {
      const { resolveTaskWorkspace } = await import("./task-workspace-binding")
      projectId = await resolveTaskWorkspace(input, { activeWorkspace: async () => null })
    }

    const task: ScheduledTask = {
      id: input.id ?? nanoid(),
      ...initialTaskRevisions(input.type, nanoid()),
      name: input.name,
      description: input.description,
      type: input.type,
      trigger: normalizedTrigger,
      ...(normalizedTrigger.type === "interval" && { intervalAnchorMs: now.getTime() }),
      payload: normalizeConversationalTaskPayload(
        input.type,
        payloadWithTrustedProvenance(input.payload, options.imScheduleProvenance)
      ),
      config: {
        ...config,
        maxMissedRuns: Math.max(0, config.maxMissedRuns ?? 1),
      },
      notification: {
        ...(isSilentMaintenanceType(input.type)
          ? SILENT_MAINTENANCE_NOTIFICATION
          : DEFAULT_NOTIFICATION_CONFIG),
        ...input.notification,
      },
      status: input.status ?? "active",
      createdBy: input.createdBy ?? { kind: "user" },
      ...localAuthorization(options.localAuthorization),
      projectId,
      tags: input.tags,
      endAt: input.endAt,
      onSuccessTaskIds: input.onSuccessTaskIds,
      onFailureTaskIds: input.onFailureTaskIds,
      runCount: 0,
      successCount: 0,
      failureCount: 0,
      createdAt: now,
      updatedAt: now,
    }

    if (task.status === "active") {
      const immediate =
        task.type === "plugin" &&
        task.trigger.type === "interval" &&
        task.payload?.startImmediately === true
      if (immediate && !task.trigger.nextRunOverride) task.nextRunAt = now
      else Object.assign(task, activationTiming(task, now))
    }

    // Save, then arm. A create that reports failure must leave no runnable row
    // behind: its caller retries with a new id, and the next start would arm
    // both. So an arm failure undoes the write, and the create hook announces
    // the task only once it stands.
    if (!current()) {
      throw SchedulerError.executionCancelled(task.name, "scheduler-stopped")
    }
    await home.createTask(
      task,
      options.intervalLoop,
      input.id === undefined ? "generated" : "assigned",
      quota
    )
    if (!current()) return task
    if (input.id !== undefined) {
      this.invalidateTaskLifecycle(task.id)
      this.retireSupersededStarts(task)
    }
    const announce = () => {
      if (current())
        void getPluginEventHooks().dispatchScheduledTaskCreate(scheduledTaskHookSummary(task))
    }
    log.info(`Created task: ${task.name} (${task.id})`)

    if (task.status === "active") {
      try {
        await this.scheduleTask(task, version)
      } catch (armError) {
        if (!current()) {
          throw SchedulerError.taskSavedNotScheduled(task.id, task.name, armError)
        }
        let undone: boolean
        try {
          undone = await this.removeTask(
            task.id,
            { announce: false, ...taskPrecondition(task) },
            home
          )
        } catch (undoError) {
          log.error(`Could not undo the create of ${task.name} (${task.id})`, undoError)
          // It stays saved and active, so the next start arms it. Say so: a
          // caller told "failed" would create it a second time.
          announce()
          throw SchedulerError.taskSavedNotScheduled(task.id, task.name, armError)
        }
        if (!undone) {
          if (!current()) throw SchedulerError.taskSavedNotScheduled(task.id, task.name, armError)
          throw new SchedulerError(
            "SCHEDULE_FAILED",
            `Task "${task.name}" changed during scheduling. Refresh before trying again.`,
            { taskId: task.id, taskName: task.name },
            armError instanceof Error ? armError : undefined
          )
        }
        log.warn(`Undid the create of ${task.name} (${task.id}): it could not be scheduled`, {
          error: String(armError),
        })
        throw SchedulerError.scheduleFailed(task.name, armError)
      }
    }

    announce()
    return task
  }

  /**
   * Update an existing task.
   *
   * `options.source` says who is writing. Only `"user"`, a person in the UI or
   * on a paired device, advances `humanRevision`, which is the task's
   * instruction epoch for the outbound policy engine (ADR-0239): an agent or
   * plugin edit must not look like a new instruction from the user. The
   * payload's IM provenance is never written here; the stored one is kept.
   */
  async updateTask(
    taskId: string,
    input: UpdateScheduledTaskInput,
    options: UpdateTaskOptions = {}
  ): Promise<ScheduledTask | null> {
    const version = this.lifecycleVersion
    const home = schedulerDb.pinned()
    const task = await home.getTask(taskId)
    const isCurrent = () => home.isActive() && version === this.lifecycleVersion
    if (!task || !isCurrent() || !matchesTaskPrecondition(task, options)) return null
    assertRunsHere("scheduled-task", task.owner)
    const now = new Date()
    const edits = applyTaskEdit(task, input, options.replace)
    if (
      isRetiredMaintenanceTask(task) &&
      ((edits.status !== undefined && edits.status !== "disabled") ||
        ("tags" in edits && !isRetiredMaintenanceTask(edits)))
    ) {
      throw new SchedulerError(
        "RETIRED_MAINTENANCE_TASK",
        "Retired maintenance tasks cannot be reactivated",
        { taskId }
      )
    }
    if (edits.trigger) {
      const trigger = edits.trigger
      const sameCadence = sameTaskCadence(trigger, task.trigger)
      if (!sameCadence && !input.trigger?.nextRunOverride) delete trigger.nextRunOverride
      if (!sameCadence)
        edits.intervalAnchorMs = trigger.type === "interval" ? now.getTime() : undefined
      if (!sameTaskTrigger(task.trigger, trigger))
        edits.trigger = normalizeTaskTrigger(trigger, { now })
      else delete edits.trigger
    }
    if (input.payload) {
      const payload = options.replace
        ? payloadWithTrustedProvenance(input.payload, readScheduleProvenance(task) ?? undefined)
        : { ...task.payload, ...withoutScheduleProvenance(input.payload) }
      edits.payload = normalizeConversationalTaskPayload(task.type, payload)
      await assertScheduleTargetRunsUnattended(edits.payload)
    }
    if (edits.config) {
      if (
        input.config?.missedRunPolicy !== undefined ||
        input.config?.runMissedOnStartup !== undefined
      ) {
        Object.assign(edits.config, normalizeMissedRunConfig(task.config, input.config))
      }
      if (edits.config.maxMissedRuns !== undefined)
        edits.config.maxMissedRuns = Math.max(0, edits.config.maxMissedRuns)
    }
    for (const key of Object.keys(edits) as (keyof ScheduledTask)[]) {
      if (JSON.stringify(task[key]) === JSON.stringify(edits[key])) delete edits[key]
    }
    if (!isCurrent()) return null
    const changedTiming = !!edits.trigger || "status" in edits || "endAt" in edits
    const updatedTask = await this.editTaskTiming(
      home,
      task,
      version,
      changedTiming,
      (current) => {
        if (!matchesTaskPrecondition(current, options)) return null
        if (!isCurrent() || !sameTaskDefinition(current, task)) return null
        assertRunsHere("scheduled-task", current.owner)
        const next = { ...edits }
        if (current.type === "issue-wakeup" && next.payload)
          next.payload = wakeupRule(next.payload, current.payload)
        if (options.source === "user") next.humanRevision = (current.humanRevision ?? 0) + 1
        Object.assign(next, authorizationAfterEdit(current, next, options.localAuthorization))
        const updated = { ...current, ...next }
        if (
          !changedTiming &&
          current.promotion &&
          updated.config.catchupWindowMs !== current.config.catchupWindowMs
        ) {
          const conflict = promotionWindowConflict(updated)
          if (conflict) throw SchedulerError.invalidTrigger(conflict, { taskId })
        }
        if (next.trigger && !keepsTaskCursor(current.trigger, next.trigger)) {
          Object.assign(next, activationTiming(updated, now))
        } else if (next.status === "active" && current.status === "paused") {
          Object.assign(next, resumePlan({ ...updated, status: "paused" }, now))
        }
        return next
      },
      options.suspendForPlugin
    )
    if (!updatedTask || !isCurrent()) return updatedTask
    options.onSaved?.(taskPrecondition(updatedTask))
    const affectsExecution = !sameTaskDefinition(task, updatedTask)
    if (affectsExecution) {
      this.invalidateTaskLifecycle(taskId)
      this.clearTaskRetries(taskId)
      this.dropQueuedStarts(taskId)
    }
    void getPluginEventHooks().dispatchScheduledTaskUpdate(scheduledTaskHookSummary(updatedTask), {
      ...input,
    })
    if (changedTiming) this.unscheduleTask(taskId)
    else if (affectsExecution) {
      const arm = this.armedSlots.get(taskId)
      if (arm && arm.definitionRevision === task.definitionRevision)
        arm.definitionRevision = updatedTask.definitionRevision
    }
    if (updatedTask.status !== "active" && affectsExecution) {
      await this.notifyTimingLeader({ taskId })
    } else if (
      updatedTask.status === "active" &&
      (changedTiming || "config" in edits || !this.armedTaskIds.has(taskId))
    ) {
      await this.scheduleTask(updatedTask, version)
    }
    return updatedTask
  }

  /**
   * Delete a task
   */
  async deleteTask(taskId: string, options: TaskDeleteOptions = {}): Promise<boolean> {
    return this.removeTask(taskId, { announce: true, ...options })
  }

  /**
   * Disarm a task, stop its runs and drop its row. `announce: false` is the
   * create undo: the create hook never announced that task, so neither does
   * its removal. When `confirmStop` is true (remote host take-back), waits for
   * active executions to settle before removing the row so the caller does not
   * resume a second copy while the old execution is still running (W02).
   */
  private async removeTask(
    taskId: string,
    options: TaskDeleteOptions & { announce: boolean },
    home = schedulerDb.pinned()
  ): Promise<boolean> {
    const version = this.lifecycleVersion
    const taskVersion = this.getTaskLifecycleVersion(taskId)
    const current = () => home.isActive() && version === this.lifecycleVersion
    const observed = this.observeTaskRuntime(taskId)
    const existing = await home.getTask(taskId)
    if (!existing || !current() || !observed() || !matchesTaskPrecondition(existing, options))
      return false
    const stop: TaskDrain | undefined =
      options.confirmStop || options.expectedRunStats !== undefined
        ? { task: existing, reason: "task-deleted" }
        : undefined
    let mirrorRemoved = false
    let deleted = false
    try {
      const drained =
        stop &&
        (await this.drainTaskExecutions(
          stop,
          options.stopTimeoutMs ?? CANCEL_PREVIOUS_EXIT_TIMEOUT_MS
        ))
      if (version !== this.lifecycleVersion || !home.isActive()) return false
      const latest = stop ? await home.getTask(taskId) : existing
      if (!latest || !sameTaskDefinition(latest, existing)) return false
      if (
        !matchesTaskPrecondition(latest, options) &&
        (!drained ||
          latest.humanRevision !== existing.humanRevision ||
          latest.nextRunAt?.getTime() !== existing.nextRunAt?.getTime() ||
          JSON.stringify(latest.promotion) !== JSON.stringify(existing.promotion) ||
          Object.keys(buildTaskEditPatch(existing, latest)).length > 0)
      )
        return false
      const conditions = {
        expectedUpdatedAt: latest.updatedAt.toISOString(),
        expectedNextRunAt: options.expectedNextRunAt,
        expectedTask: latest,
        requireIdle: Boolean(stop),
        onRetired: (executionId: string, admissionId: string) => {
          if (!current()) return
          const control = this.executionControllers.get(executionId)
          if (control?.admissionId === admissionId) control.controller.abort("task-deleted")
          else
            this.requestPeerCancellation(taskId, executionId, {
              admissionId,
              reason: "task-deleted",
            })
        },
        requireMissingAdapterId: options.requireMissingAdapterId,
        expectedAdapterId: options.expectedAdapterId,
      }
      if (latest.promotion) {
        assertRunsHere("scheduled-task", latest.owner)
        mirrorRemoved = await this.removeTaskMirror(home, latest, version, {
          expectedRunStats: options.expectedRunStats,
          conditions,
        })
        if (!mirrorRemoved) return false
      }
      if (version !== this.lifecycleVersion || !home.isActive()) return false
      const retiring = Array.from(
        this.runningByTask.get(taskId)?.keys() ?? [],
        (id) => this.executionControllers.get(id)?.controller
      )
      deleted = await home.deleteTask(taskId, options.expectedRunStats, conditions)
      if (!deleted || !current()) return deleted
      for (const controller of retiring) controller?.abort("task-deleted")
      await this.reconcileRemovedTasks(home, [taskId], current)
      if (!current()) return true
      if (options.announce) void getPluginEventHooks().dispatchScheduledTaskDelete(taskId)
      await this.notifyTimingLeader({ replacedIds: [taskId] })
      return true
    } finally {
      if (stop) this.releaseDrain(stop)
      if (!deleted && home.isActive()) {
        if (mirrorRemoved) await this.restoreLocalTimer(home, existing, version, "removed")
        else if (stop && version === this.lifecycleVersion)
          await this.rearmAfterFailedDrain(home, taskId, version, taskVersion)
      }
    }
  }

  private observeTaskLifecycle(
    id: string,
    home: SchedulerDatabase,
    version = this.lifecycleVersion,
    taskVersion = this.getTaskLifecycleVersion(id)
  ) {
    return () =>
      home.isActive() &&
      version === this.lifecycleVersion &&
      taskVersion === this.getTaskLifecycleVersion(id)
  }

  private observeTaskRuntime(id: string) {
    const version = this.getTaskLifecycleVersion(id)
    const arm = this.armedSlots.get(id)
    const running = this.runningByTask.get(id)
    const starts = running && new Set(running.values())
    return () => {
      if (this.getTaskLifecycleVersion(id) !== version || this.armedSlots.get(id) !== arm)
        return false
      for (const run of this.runningByTask.get(id)?.values() ?? [])
        if (!starts?.has(run)) return false
      return true
    }
  }

  private async reconcileRemovedTasks(
    home: SchedulerDatabase,
    ids: string[],
    current: () => boolean
  ): Promise<void> {
    // A stable id may already belong to another task when a commit or a peer message arrives.
    const observed = ids.map((id) => this.observeTaskRuntime(id))
    const revisions = await home.getTaskRevisions(ids)
    if (!current()) return
    for (const [index, id] of ids.entries()) {
      if (!observed[index]()) continue
      const revision = revisions.get(id)
      if (revision !== undefined) {
        const arm = this.armedSlots.get(id)
        if (arm && (arm.definitionRevision ?? null) !== revision) this.unscheduleTask(id)
        this.retireSupersededStarts({ id, definitionRevision: revision ?? undefined })
        continue
      }
      this.mirrorWatches.delete(id)
      this.invalidateTaskLifecycle(id)
      this.unscheduleTask(id)
      this.clearTaskRetries(id)
      this.dropQueuedStarts(id)
    }
  }

  private readonly mirrorWatches = new Map<string, symbol>()
  private systemSchedulerPort: PromotionSystemSchedulerPort | null = null

  setSystemSchedulerPort(port: PromotionSystemSchedulerPort | null): void {
    this.systemSchedulerPort = port
  }

  /**
   * Promote a task to the OS scheduler ("wake + delegate", see
   * `promote-to-system.ts`). On success the task row records the promotion
   * and the app-level trigger is disarmed. When the OS backend asks for a
   * confirmation (elevation / risk), the caller re-invokes with `confirmed`.
   */
  async promoteTask(
    taskId: string,
    options: {
      platform?: SystemSchedulerPlatform
      confirmed?: boolean
      token?: string
      isCurrentHost?: () => boolean
      expectedTask?: ScheduledTask
    } = {}
  ): Promise<PromoteTaskResult> {
    const version = this.lifecycleVersion
    const home = schedulerDb.pinned()
    const taskVersion = this.getTaskLifecycleVersion(taskId)
    const isCurrent = () =>
      options.isCurrentHost?.() !== false &&
      home.isActive() &&
      version === this.lifecycleVersion &&
      taskVersion === this.getTaskLifecycleVersion(taskId)
    let task = await home.getTask(taskId)
    if (
      !isCurrent() ||
      (task && options.expectedTask && !sameTaskRevision(task, options.expectedTask))
    )
      return { status: "error", reason: "Task changed during OS promotion" }
    if (!task) return { status: "error", reason: `Task not found: ${taskId}` }
    if (isOwnedElsewhere(task.owner)) {
      return { status: "error", reason: `This task runs on ${task.owner.hostLabel}` }
    }
    const port = this.systemSchedulerPort ?? (await loadNativeSystemScheduler())
    if (task.promotion) {
      try {
        const mirror = await port.getSystemTask?.(task.promotion.systemTaskId)
        if (!isCurrent()) return { status: "error", reason: "Task changed during OS promotion" }
        if (canKeepMirror(taskId, task.promotion, mirror)) {
          if (mirror) {
            const live = await home.getTask(taskId)
            if (
              !live ||
              !isCurrent() ||
              !sameTaskRevision(live, task) ||
              !sameMirrorIdentity(live.promotion, task.promotion)
            )
              return { status: "error", reason: "Task changed during OS promotion" }
            if (live.status === "active" && (await this.expireDueTask(home, live, new Date())))
              return { status: "not_promotable", reason: "The schedule has expired" }
            const synced = await this.reconcileOsTaskState(home, live, mirror)
            const updated = await home.getTask(taskId)
            if (
              !synced ||
              !isCurrent() ||
              !updated ||
              !sameMirrorIdentity(updated.promotion, task.promotion)
            )
              return {
                status: "error",
                reason: updated?.promotion?.syncError ?? "The OS registration changed",
              }
            return { status: "promoted", task: updated, systemTaskId: task.promotion.systemTaskId }
          }
          if (task.promotion.syncError) return { status: "error", reason: task.promotion.syncError }
          return { status: "promoted", task, systemTaskId: task.promotion.systemTaskId }
        }
        task = await this.restoreLocalTimer(home, task, version, "observed")
        if (mirror) return { status: "error", reason: "The OS registration changed" }
        if (!task || !isCurrent())
          return { status: "error", reason: "Task changed during OS promotion" }
      } catch (error) {
        return { status: "error", reason: String(error) }
      }
    }
    let capabilities: { available: boolean; backend: string; supported_actions?: string[] }
    try {
      capabilities = await port.getSchedulerCapabilities()
    } catch (err) {
      return { status: "unavailable", reason: err instanceof Error ? err.message : String(err) }
    }
    if (!capabilities.available) {
      return { status: "unavailable", reason: "The OS scheduler is not available on this host." }
    }
    // Wake-and-delegate needs the backend to open the `cognia://` wake URL.
    // Backends that report their action set must include `open_url`; a report
    // without the field predates the capability and is assumed to support it.
    if (
      Array.isArray(capabilities.supported_actions) &&
      !capabilities.supported_actions.includes("open_url")
    ) {
      return {
        status: "unavailable",
        reason: `The ${capabilities.backend} scheduler backend cannot open wake-up URLs.`,
      }
    }
    if (!isCurrent()) return { status: "error", reason: "Task changed during OS promotion" }
    const platform = options.platform ?? detectSystemSchedulerPlatform(capabilities.backend)
    const mapped = promoteToSystemTask(task, platform, { token: options.token })
    if (!mapped.promotable || !mapped.input || !mapped.token) {
      return { status: "not_promotable", reason: mapped.reason ?? "Task cannot be promoted." }
    }
    let response: TaskOperationResponse
    try {
      response = await port.createSystemTask(mapped.input, options.confirmed === true)
    } catch (err) {
      return { status: "error", reason: err instanceof Error ? err.message : String(err) }
    }
    if (response.status === "confirmation_required") {
      return {
        status: "confirmation_required",
        confirmationId: response.confirmation.confirmation_id,
        input: mapped.input,
        token: mapped.token,
      }
    }
    if (response.status !== "success") {
      return { status: "error", reason: response.message }
    }
    const promotion = {
      systemTaskId: response.task.id,
      registrationRevision: response.task.registration_revision,
      registrationIdentity: response.task.registration_identity,
      token: mapped.token,
      backend: capabilities.backend,
    }
    try {
      const promoted = await this.commitPromotion(home, taskId, promotion, task, isCurrent)
      if (!promoted)
        return { status: "error", reason: "Task changed during OS promotion; OS task removed" }
      return { status: "promoted", task: promoted, systemTaskId: response.task.id }
    } catch (error) {
      return { status: "error", reason: error instanceof Error ? error.message : String(error) }
    }
  }

  async recordPromotion(
    taskId: string,
    promotion: PromotionReceipt,
    expectedTask?: ScheduledTask,
    isCurrentHost: () => boolean = () => true
  ): Promise<ScheduledTask | null> {
    const home = schedulerDb.pinned()
    const version = this.lifecycleVersion
    const taskVersion = this.getTaskLifecycleVersion(taskId)
    return this.commitPromotion(
      home,
      taskId,
      promotion,
      expectedTask,
      () =>
        isCurrentHost() &&
        home.isActive() &&
        version === this.lifecycleVersion &&
        taskVersion === this.getTaskLifecycleVersion(taskId)
    )
  }

  private async commitPromotion(
    home: SchedulerDatabase,
    taskId: string,
    { registrationRevision, ...promotion }: PromotionReceipt,
    expectedTask: ScheduledTask | undefined,
    isCurrent: () => boolean
  ): Promise<ScheduledTask | null> {
    let promoted: ScheduledTask | null = null
    let failure: unknown
    try {
      const task = isCurrent() ? await home.getTask(taskId) : null
      if (task && sameMirrorIdentity(task.promotion, promotion) && isCurrent()) return task
      if (
        task &&
        !task.promotion &&
        !isOwnedElsewhere(task.owner) &&
        isCurrent() &&
        (!expectedTask || sameTaskRevision(task, expectedTask))
      ) {
        const enabled = task.status === "active"
        promoted = await home.setTaskPromotion(
          taskId,
          {
            ...promotion,
            promotedAt: new Date(),
            desiredEnabled: enabled,
            confirmedEnabled: enabled,
          },
          (current) =>
            isCurrent() &&
            !current.promotion &&
            current.status === task.status &&
            sameTaskRevision(current, task)
        )
      }
    } catch (error) {
      failure = error
    }
    if (promoted && isCurrent()) {
      this.mirrorWatches.set(taskId, Symbol())
      this.unscheduleTask(taskId)
      await this.notifyTimingLeader({ taskId })
      return promoted
    }
    try {
      const port = this.systemSchedulerPort ?? (await loadNativeSystemScheduler())
      const observed = await port.getSystemTask?.(promotion.systemTaskId)
      if (
        observed !== null &&
        matchesMirrorRegistration(taskId, promotion, observed, registrationRevision)
      )
        await this.removeOsMirror(promotion.systemTaskId, port, observed?.registration_revision)
      if (promoted) await this.restoreLocalTimer(home, promoted, this.lifecycleVersion, "removed")
    } catch (error) {
      throw new Error(`Promotion failed; remove orphan OS task ${promotion.systemTaskId}`, {
        cause: error,
      })
    }
    if (failure)
      throw new Error("Promotion persistence failed; OS task removed", { cause: failure })
    return null
  }

  private async removeTaskMirror(
    home: SchedulerDatabase,
    task: ScheduledTask,
    version: number,
    {
      expectedRunStats,
      conditions,
      expectedRegistrationRevision,
      isCurrentHost,
    }: ReviewedRegistration & {
      expectedRunStats?: TaskRunCounts
      conditions?: TaskDeletionConditions
      isCurrentHost?: () => boolean
    } = {}
  ): Promise<boolean> {
    const mirror = task.promotion
    if (!mirror) return false
    const port = this.systemSchedulerPort ?? (await loadNativeSystemScheduler())
    const observed = await port.getSystemTask?.(mirror.systemTaskId)
    if (
      observed === null
        ? expectedRegistrationRevision !== undefined
        : !matchesMirrorRegistration(task.id, mirror, observed, expectedRegistrationRevision)
    )
      return false
    const accepted = await home.canRemoveTaskMirror(task, expectedRunStats, conditions)
    if (
      !accepted ||
      !home.isActive() ||
      this.lifecycleVersion !== version ||
      isCurrentHost?.() === false
    )
      return false
    if (observed !== null)
      await this.removeOsMirror(mirror.systemTaskId, port, observed?.registration_revision)
    return true
  }

  private async removeOsMirror(
    id: string,
    port: PromotionSystemSchedulerPort,
    revision?: string
  ): Promise<void> {
    try {
      if (await port.deleteSystemTask(id, ...(revision === undefined ? [] : [revision]))) return
      throw new Error("The operating system did not remove the task")
    } catch (error) {
      if ((await port.getSystemTask?.(id)) !== null) throw error
    }
  }

  private async editTaskTiming(
    home: SchedulerDatabase,
    task: ScheduledTask,
    version: number,
    changesTiming: boolean,
    edit: (current: ScheduledTask) => Partial<ScheduledTask> | null,
    suspendForPlugin?: true
  ): Promise<ScheduledTask | null> {
    const intent = { suspendForPlugin }
    if (!changesTiming) return home.mutateTask(task.id, edit, intent)
    const mirror = task.promotion
    if (mirror && !(await this.removeTaskMirror(home, task, version))) return null
    let updated: ScheduledTask | null = null
    try {
      updated = await home.mutateTask(
        task.id,
        (current) => {
          if (
            !home.isActive() ||
            version !== this.lifecycleVersion ||
            !sameTaskDefinition(current, task) ||
            (mirror ? !sameMirrorIdentity(current.promotion, mirror) : current.promotion)
          )
            return null
          const patch = edit(current)
          return mirror && patch ? { ...patch, promotion: undefined } : patch
        },
        intent
      )
      if (updated && mirror) this.mirrorWatches.delete(task.id)
      return updated
    } finally {
      if (mirror && !updated) await this.restoreLocalTimer(home, task, version, "removed")
    }
  }

  private async restoreLocalTimer(
    home: SchedulerDatabase,
    task: ScheduledTask,
    version: number,
    reason: "observed" | "removed"
  ): Promise<ScheduledTask | null> {
    const mirror = task.promotion
    if (!mirror) return task
    const restored = await home.mutateTask(task.id, (current) => {
      const matches =
        reason === "observed"
          ? sameMirrorIntent(current, task)
          : sameMirrorIdentity(current.promotion, mirror)
      if (!matches) return null
      if (current.status === "paused" && current.promotion?.desiredEnabled) {
        return { ...resumePlan(current, new Date()), promotion: undefined }
      }
      return {
        promotion: undefined,
        nextRunAt:
          current.nextRunAt ??
          (current.status === "active"
            ? (current.trigger.nextRunOverride?.runAt ??
              this.calculateNextRunTime(current, { fromDate: new Date() }))
            : undefined),
      }
    })
    if (restored && home.isActive() && version === this.lifecycleVersion) {
      this.mirrorWatches.delete(task.id)
      if (restored.status === "active") await this.armStoredTask(restored, version)
    }
    return restored
  }

  async unpromoteTask(
    taskId: string,
    condition?: TaskPrecondition & ReviewedRegistration,
    isCurrentHost: () => boolean = () => true
  ): Promise<ScheduledTask | null> {
    const home = schedulerDb.pinned()
    const version = this.lifecycleVersion
    const task = await home.getTask(taskId)
    if (!task || version !== this.lifecycleVersion || !home.isActive()) return null
    if (condition && !matchesTaskPrecondition(task, condition)) return null
    if (!task.promotion) return condition ? null : task
    assertRunsHere("scheduled-task", task.owner)
    if (
      !(await this.removeTaskMirror(home, task, version, {
        expectedRegistrationRevision: condition?.expectedRegistrationRevision,
        isCurrentHost,
      }))
    )
      return null
    return this.restoreLocalTimer(home, task, version, "removed")
  }

  private async reconcileOsTaskState(
    home: SchedulerDatabase,
    task: ScheduledTask,
    observed: MirrorRegistration
  ): Promise<boolean> {
    const mirror = task.promotion!
    if (mirror.pendingRegistrationRevision !== undefined && !observed.registration_revision)
      return false
    const pendingResume = task.status === "paused" && mirror.desiredEnabled === true
    const enabled =
      task.status === "active" ||
      (pendingResume && resumePlan(task, new Date())?.status === "active")
    if (enabled !== (observed.status !== "disabled")) {
      if (
        mirror.pendingRegistrationRevision !== undefined &&
        mirror.pendingRegistrationRevision !== observed.registration_revision
      )
        return false
      return this.syncPromotedOsTaskEnabled(task, enabled, home, observed)
    }
    if (
      pendingResume ||
      mirror.syncError ||
      mirror.confirmedEnabled !== enabled ||
      mirror.desiredEnabled !== enabled
    )
      return this.recordOsTaskState(home, task, enabled)
    return true
  }

  private async reconcileOsMirrors(version: number): Promise<void> {
    if (!this.mirrorWatches.size) return
    const home = schedulerDb.pinned()
    const watches = [...this.mirrorWatches]
    let tasks: Map<string, ScheduledTask>
    let port: PromotionSystemSchedulerPort
    try {
      tasks = await home.getTasksByIds(watches.map(([id]) => id))
      port = this.systemSchedulerPort ?? (await loadNativeSystemScheduler())
    } catch (error) {
      log.error("Cannot read OS mirror state", error)
      return
    }
    if (version !== this.lifecycleVersion || !home.isActive()) return
    let registrations: Map<string, MirrorRegistration> | undefined
    if (port.listSystemTasks) {
      try {
        registrations = new Map(
          (await port.listSystemTasks()).map((row) => [normalizedSystemTaskId(row.id), row])
        )
      } catch (error) {
        log.error("Cannot reconcile OS registrations", error)
      }
    }
    for (const [id, watch] of watches) {
      if (version !== this.lifecycleVersion || !home.isActive()) return
      if (this.mirrorWatches.get(id) !== watch) continue
      try {
        const task = tasks.get(id)
        if (!task?.promotion || !this.isTimingAuthorityFor(task)) {
          this.mirrorWatches.delete(id)
          continue
        }
        if (task.status === "active" && (await this.expireDueTask(home, task, new Date()))) continue
        const mirror = task.promotion
        const observed =
          registrations?.get(normalizedSystemTaskId(mirror.systemTaskId)) ??
          (await port.getSystemTask?.(mirror.systemTaskId))
        if (version !== this.lifecycleVersion || !home.isActive()) return
        if (!canKeepMirror(task.id, mirror, observed)) {
          await this.restoreLocalTimer(home, task, version, "observed")
        } else if (observed) await this.reconcileOsTaskState(home, task, observed)
      } catch (error) {
        log.error(`Unable to reconcile OS schedule for ${id}`, error)
      }
    }
  }

  /**
   * Entry point for the desktop deep-link handler: run a promoted task iff the
   * presented token matches the stored promotion token. Returns `null` when the
   * task is unknown, not promoted, or the token does not match — the caller
   * then only navigates.
   */
  async runPromotedTask(taskId: string, token: string | undefined): Promise<TaskExecution | null> {
    return (
      (await this.answerDueSlot(taskId, undefined, undefined, this.lifecycleVersion, { token })) ??
      null
    )
  }

  /** Get task by ID. */
  async getTask(taskId: string): Promise<ScheduledTask | null> {
    return schedulerDb.getTask(taskId)
  }

  private deferPluginStart(task: ScheduledTask, wake?: PluginTaskWake): boolean {
    if (task.type !== "plugin" || typeof task.payload?.pluginId !== "string") return false
    const pluginId = task.payload.pluginId
    if (deferPluginTask(pluginId, task.id, wake)) return true
    if (!isPluginRuntimeStarting()) return false
    const tasks =
      this.pluginBootTasks.get(pluginId) ?? new Map<string, PluginTaskWake | undefined>()
    tasks.set(task.id, wake ?? tasks.get(task.id))
    this.pluginBootTasks.set(pluginId, tasks)
    if (!this.stopWaitingForPlugins) {
      const pass = this.schedulingPass(this.lifecycleVersion)
      this.stopWaitingForPlugins = subscribePluginRuntimeReady(() => {
        this.stopWaitingForPlugins?.()
        this.stopWaitingForPlugins = undefined
        const held = [...this.pluginBootTasks]
        this.pluginBootTasks.clear()
        if (!pass.current()) return
        for (const [id, pending] of held) void this.releasePluginTasks(id, pending)
      })
    }
    return true
  }

  async releasePluginTasks(
    pluginId: string,
    missed: ReadonlyMap<string, PluginTaskWake | undefined>
  ): Promise<void> {
    const pass = this.schedulingPass(this.lifecycleVersion)
    for (const [taskId, wake] of missed) {
      if (!pass.current()) return
      try {
        const [row] = await pass.home.listTasksWithPendingStarts(taskId)
        const task = row?.task ?? (await pass.home.getTask(taskId))
        if (!pass.current()) return
        if (
          task?.type !== "plugin" ||
          task.payload?.pluginId !== pluginId ||
          isOwnedElsewhere(task.owner) ||
          !this.isTimingAuthorityFor(task) ||
          this.deferPluginStart(task, wake)
        )
          continue
        const active = task.status === "active"
        if (active && wake) this.replayHeldWake(wake, pass.version)
        if (this.heldStartTasks.has(taskId)) continue
        if (row) {
          const releasing = row.pending
            .filter((start) => start.kind !== "follow")
            .map((start) => this.executionReleases.get(start.executionId))
            .filter((release) => release !== undefined)
          if (releasing.length) {
            void Promise.all(releasing).then(() => {
              if (pass.current())
                void this.releasePluginTasks(pluginId, new Map([[taskId, undefined]]))
            })
            continue
          }
          for (const start of row.pending) {
            if (active && start.kind === "slot" && !this.ownsStart(start.executionId, task.id))
              await this.recoverClaimedSlot(task, start, pass)
          }
          await this.recoverQueuedStarts(task, row.pending, pass)
        }
        if (!pass.current()) return
        if ((active && this.retryChains.has(taskId)) || this.queues.has(taskId))
          this.drainQueuedStart()
        if (active && task.nextRunAt && !this.armedTaskIds.has(taskId))
          await this.armStoredTask(task, pass.version)
      } catch (error) {
        if (!pass.current()) return
        this.pendingStartsRecovered = false
        if (!this.failedAlarms.has(taskId)) this.failedAlarms.set(taskId, undefined)
        log.error(`Could not resume scheduled plugin task ${taskId}`, error)
      }
    }
  }

  async setPluginScheduleRegistration(
    registrationId: string,
    tasks: ScheduledTask[] | ScheduleRegistrationUpdate
  ): Promise<void> {
    return schedulerDb.pinned().setPluginScheduleRegistration(registrationId, tasks)
  }

  /**
   * Get all tasks
   */
  async getAllTasks(
    type?: ScheduledTask["type"],
    options?: { includePluginSuspension?: boolean; includePluginRegistration?: boolean }
  ): Promise<ScheduledTask[]> {
    return type === undefined
      ? schedulerDb.getAllTasks()
      : schedulerDb.getTasksByType(type, options)
  }

  /** Compensate a failed admission without disarming an accepted execution. */
  async pauseTaskIfIdle(taskId: string): Promise<boolean> {
    if (this.isTaskRunning(taskId) || (this.queues.get(taskId)?.length ?? 0) > 0) return false
    // No await between this owner-side check and pauseTask's invalidation.
    return this.pauseTask(taskId)
  }

  private async reviewedMirror(
    task: ScheduledTask | null,
    expectedRevision: string
  ): Promise<MirrorRegistration | null> {
    if (!task?.promotion) return null
    const port = this.systemSchedulerPort ?? (await loadNativeSystemScheduler())
    const registration = await port.getSystemTask?.(task.promotion.systemTaskId)
    return registration &&
      matchesMirrorRegistration(task.id, task.promotion, registration, expectedRevision)
      ? registration
      : null
  }

  async pauseTask(
    taskId: string,
    condition?: Partial<TaskPrecondition> &
      ReviewedRegistration & {
        expectedUpdatedAt: string
        disabledAdapterId?: string
        removedConversationKey?: string
        suspendForPlugin?: boolean
        pauseTerminal?: Required<Pick<ScheduledTask, "lastTerminalReason" | "lastTerminalAt">>
        onPaused?: (revision: string, stamp: TaskPrecondition) => void
      }
  ): Promise<boolean> {
    const home = schedulerDb.pinned()
    const version = this.lifecycleVersion
    const reviewed =
      condition?.expectedRegistrationRevision === undefined
        ? undefined
        : await this.reviewedMirror(
            await home.getTask(taskId),
            condition.expectedRegistrationRevision
          )
    if (reviewed === null || !home.isActive() || version !== this.lifecycleVersion) return false
    let previous: ScheduledTask | undefined
    const task = await home.mutateTask(
      taskId,
      (current) => {
        if (version !== this.lifecycleVersion || !home.isActive()) return null
        if (condition && !matchesTaskPrecondition(current, condition)) return null
        previous = current
        const patch = pausePlan(current)
        if (patch && condition?.removedConversationKey !== undefined) {
          const removed = removedChatPause(current, condition.removedConversationKey)
          if (!removed) return null
          Object.assign(patch, removed)
        }
        if (patch && condition?.pauseTerminal) {
          patch.lastTerminalReason = condition.pauseTerminal.lastTerminalReason
          patch.lastTerminalAt = condition.pauseTerminal.lastTerminalAt
        }
        if (patch && condition?.disabledAdapterId !== undefined)
          patch.tags = [...new Set([...(current.tags ?? []), ADAPTER_DISABLED_PRESENCE_TAG])]
        if (patch && current.promotion)
          patch.promotion = {
            ...current.promotion,
            desiredEnabled: false,
            pendingRegistrationRevision: reviewed?.registration_revision,
          }
        return patch
      },
      condition
    )
    if (!task || !previous || version !== this.lifecycleVersion || !home.isActive()) return false
    this.invalidateTaskLifecycle(taskId)
    this.unscheduleTask(taskId)
    this.clearTaskRetries(taskId)
    this.dropQueuedStarts(taskId)
    if (previous.status !== "paused") void getPluginEventHooks().dispatchScheduledTaskPause(taskId)
    log.info(`Paused task: ${task.name} (${taskId})`)
    // Mirror the pause onto the OS timer so a promoted task stops waking the app.
    condition?.onPaused?.(task.definitionRevision!, taskPrecondition(task))
    const confirmed =
      !task.promotion || (await this.syncPromotedOsTaskEnabled(task, false, home, reviewed))
    await this.notifyTimingLeader({ taskId })
    return confirmed
  }

  private async syncPromotedOsTaskEnabled(
    task: ScheduledTask,
    enabled: boolean,
    home = schedulerDb.pinned(),
    reviewed?: MirrorRegistration
  ): Promise<boolean> {
    const mirror = task.promotion
    if (!mirror) return true
    if (!home.isActive()) return false
    this.mirrorWatches.set(task.id, Symbol())
    const lock = JSON.stringify([
      "scheduler-mirror",
      home.accountScope,
      normalizedSystemTaskId(mirror.systemTaskId),
    ])
    let error: string | undefined
    try {
      const applied = await withNamedLock(
        lock,
        async (assertHeld) => {
          const port = this.systemSchedulerPort ?? (await loadNativeSystemScheduler())
          const observed = reviewed ?? (await port.getSystemTask?.(mirror.systemTaskId))
          const current = await home.getTask(task.id)
          if (!current || !home.isActive() || !sameMirrorIntent(current, task)) return null
          if (
            observed === null ||
            !matchesMirrorRegistration(
              task.id,
              mirror,
              observed,
              mirror.pendingRegistrationRevision
            )
          )
            return "The OS registration changed"
          const revision = observed?.registration_revision
          const args: [string, string?] =
            revision === undefined ? [mirror.systemTaskId] : [mirror.systemTaskId, revision]
          assertHeld()
          const ok = enabled
            ? await port.enableSystemTask(...args)
            : await port.disableSystemTask(...args)
          if (!ok)
            return enabled
              ? "OS scheduler did not enable the task"
              : "OS scheduler did not disable the task"
        },
        schedulerLockOptions("mirror", lock)
      )
      if (applied === null) return false
      error = applied
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
    }
    if (!home.isActive()) return false
    if (error) log.error(`OS task ${task.id} change failed`, error)
    return this.recordOsTaskState(home, task, enabled, error)
  }

  private async recordOsTaskState(
    home: SchedulerDatabase,
    task: ScheduledTask,
    enabled: boolean,
    syncError?: string
  ): Promise<boolean> {
    const mirror = task.promotion!
    const updated = await home.mutateTask(task.id, (current) => {
      if (!home.isActive() || !sameMirrorIntent(current, task)) return null
      const resume =
        current.status === "paused" && mirror.desiredEnabled === true
          ? resumePlan(current, new Date())
          : undefined
      const transition =
        resume?.status === "expired" || (enabled && !syncError) ? resume : undefined
      const promotion = {
        ...current.promotion!,
        desiredEnabled: transition?.status === "expired" ? false : enabled,
        confirmedEnabled: syncError ? current.promotion?.confirmedEnabled : enabled,
        pendingRegistrationRevision: syncError ? mirror.pendingRegistrationRevision : undefined,
        syncError,
      }
      return { ...transition, promotion }
    })
    return !!updated && !syncError && (updated.status === "active") === enabled
  }

  async resumeTask(
    taskId: string,
    condition?: Partial<TaskPrecondition> &
      ReviewedRegistration & {
        expectedDefinitionRevision: string | null
        onResumed?: (stamp: TaskPrecondition) => void
        onPluginSuspended?: (stamp: TaskPrecondition) => void
        onExpired?: (stamp: TaskPrecondition) => void
      },
    options: Pick<UpdateTaskOptions, "localAuthorization"> = {}
  ): Promise<boolean> {
    const pass = this.schedulingPass(this.lifecycleVersion)
    const { home, current } = pass
    let paused = await home.getTask(taskId)
    if (!paused || !current() || (condition && !matchesTaskPrecondition(paused, condition)))
      return false
    if (options.localAuthorization && paused.status === "paused" && !paused.authorizedBy) {
      // Before it is armed, so a run due at once already acts for the person.
      const reviewedTask = paused
      paused = await home.mutateTask(taskId, (stored) =>
        current() && sameTaskRevision(stored, reviewedTask)
          ? { ...localAuthorization(options.localAuthorization), updatedAt: stored.updatedAt }
          : null
      )
      if (!paused || !current()) return false
    }
    const reviewed =
      condition?.expectedRegistrationRevision === undefined
        ? undefined
        : await this.reviewedMirror(paused, condition.expectedRegistrationRevision)
    if (reviewed === null || !current()) return false
    const at = new Date()
    const plan = resumePlan(paused, at)
    if (!plan) return false
    let task: ScheduledTask | null
    if (
      !this.suspended &&
      plan.status === "active" &&
      !paused.promotion &&
      needsLocalAlarm(paused)
    ) {
      task = await this.activateWithAlarm(paused, pass, {
        at,
        plan,
        onPluginSuspended: condition?.onPluginSuspended,
      })
    } else {
      task = await home.mutateTask(taskId, (stored) => {
        if (!current() || !sameTaskRevision(stored, paused)) return null
        if (!stored.promotion || plan.status !== "active") return plan
        return {
          promotion: {
            ...stored.promotion,
            desiredEnabled: true,
            pendingRegistrationRevision: reviewed?.registration_revision,
          },
        }
      })
    }
    if (!task || !current()) return false
    if (task.status === "expired") {
      condition?.onExpired?.(taskPrecondition(task))
      return false
    }
    if (task.promotion && task.status === "paused") {
      if (!(await this.syncPromotedOsTaskEnabled(task, true, home, reviewed))) return false
      task = await home.getTask(taskId)
    }
    if (!task || task.status !== "active" || !current()) return false
    condition?.onResumed?.(taskPrecondition(task))
    void getPluginEventHooks().dispatchScheduledTaskResume(taskId)
    log.info(`Resumed task: ${task.name} (${taskId})`)
    return true
  }

  private async mutateContact(
    taskId: string,
    change: (task: ScheduledTask) => Partial<ScheduledTask> | null
  ): Promise<ScheduledTask | null> {
    const { home, current } = this.schedulingPass(this.lifecycleVersion)
    try {
      const updated = await home.mutateTask(taskId, (task) => (current() ? change(task) : null))
      return current() ? updated : null
    } catch (error) {
      if (isSchedulerDatabaseMovedError(error)) return null
      throw error
    }
  }

  /**
   * Set, renew or clear (`null`) the contact lease of a task a device moved
   * here (ADR-0275). Only the move that brought it may; `false` when this host
   * holds no such task. Not an edit: nothing is rearmed or announced.
   *
   * `sentAt` orders the device's own requests. A renewal overtaken by a change
   * of window must not put the old one back, so it is answered as held and
   * changes nothing.
   */
  async setContactLease(
    taskId: string,
    operationId: string,
    windowMs: number | null,
    sentAt?: number
  ): Promise<boolean> {
    const updated = await this.mutateContact(taskId, (current) => {
      const { provenance, contactLease } = current
      if (provenance?.kind !== "migration" || provenance.operationId !== operationId) return null
      if (sentAt !== undefined && sentAt < (contactLease?.sentAt ?? 0)) {
        return { updatedAt: current.updatedAt }
      }
      return {
        contactLease: {
          windowMs,
          renewedAt: Date.now(),
          ...(sentAt === undefined ? {} : { sentAt }),
        },
        updatedAt: current.updatedAt,
      }
    })
    return updated !== null
  }

  /**
   * Change what this device knows of that lease on its placeholder, in one
   * transaction with the check that the move still stands. Answers the owner
   * as written, or `null` when the task is no longer the host's.
   */
  async updateContactGuard(
    taskId: string,
    operationId: string,
    change: (guard: ItemContactGuard | undefined) => ItemContactGuard | undefined
  ): Promise<ItemOwnerRemoteHost | null> {
    const updated = await this.mutateContact(taskId, (current) => {
      if (!isOwnedElsewhere(current.owner) || current.owner.operationId !== operationId) return null
      const { contactGuard, ...owner } = current.owner
      const next = change(contactGuard)
      return {
        owner: next ? { ...owner, contactGuard: next } : owner,
        updatedAt: current.updatedAt,
      }
    })
    return isOwnedElsewhere(updated?.owner) ? updated.owner : null
  }

  /**
   * Record who runs a task (ADR-0224) and bring its local arming in line.
   *
   * The one writer of `owner`. `updateTask` refuses a placeholder, so this is
   * also the only way out of one:
   *
   *   * moving to a paired host fences the local row: disarmed, retries and
   *     queued starts dropped, status `disabled`. The host runs it now.
   *   * clearing the owner or pinning it here (take-back, manual pin) restores
   *     `options.status` and arms the task if that status is active.
   *
   * A task promoted to the OS scheduler cannot move: the promotion is this
   * machine's timer, and the migration preflight reports it as machine-bound.
   */
  async setTaskOwner(
    taskId: string,
    owner: ItemOwner | undefined,
    options: {
      status?: ScheduledTaskStatus
      stopTimeoutMs?: number
      /** Shared by offline restoration and every later attempt to finish it. */
      takeBackOperationId?: string
      timing?: Pick<ScheduledTask, "trigger" | "nextRunAt" | "intervalAnchorMs">
      runStats?: {
        runCount: number
        successCount: number
        failureCount: number
        lastRunAt?: Date
      }
    } = {}
  ): Promise<ScheduledTask | null> {
    const version = this.lifecycleVersion
    const taskVersion = this.getTaskLifecycleVersion(taskId)
    const home = schedulerDb.pinned()
    const observed = this.observeTaskRuntime(taskId)
    const task = await home.getTask(taskId)
    const stillHere = () =>
      home.isActive() &&
      version === this.lifecycleVersion &&
      taskVersion === this.getTaskLifecycleVersion(taskId)
    if (!task || !stillHere() || !observed()) return null
    if (isRetiredMaintenanceTask(task) && options.status && options.status !== "disabled") {
      throw new SchedulerError(
        "RETIRED_MAINTENANCE_TASK",
        "Retired maintenance tasks cannot be reactivated",
        { taskId }
      )
    }
    const now = new Date()
    if (isOwnedElsewhere(owner)) {
      if (task.promotion) {
        throw new Error(
          `scheduled_task_promoted: "${task.name}" is promoted to this machine's OS scheduler; unpromote it before moving it`
        )
      }
      if (isOwnedElsewhere(task.owner) && task.owner.operationId !== owner.operationId) {
        throw new Error(
          `ownership_conflict: "${task.name}" is already owned by ${task.owner.hostLabel} (${task.owner.operationId})`
        )
      }
      // Reversible drain phase: hold the per-task barrier and confirm all
      // in-flight local executions settle BEFORE clearing retries/queues,
      // bumping lifecycle version, or committing the remote fence (W02).
      let committed = false
      const stop: TaskDrain = { task, reason: "owned-elsewhere" }
      try {
        await this.drainTaskExecutions(
          stop,
          options.stopTimeoutMs ?? CANCEL_PREVIOUS_EXIT_TIMEOUT_MS
        )
        const fenced = await home.mutateTask(
          taskId,
          (current) => {
            if (!stillHere() || !sameTaskDefinition(current, task) || current.promotion) return null
            if (
              isOwnedElsewhere(current.owner) &&
              current.owner.operationId !== owner.operationId
            ) {
              throw new Error(
                `ownership_conflict: "${current.name}" is already owned by ${current.owner.hostLabel} (${current.owner.operationId})`
              )
            }
            return {
              owner,
              status: "disabled",
              nextRunAt: undefined,
              ...(!isOwnedElsewhere(current.owner) &&
                current.nextRunAt && {
                  takeBackLedger: {
                    operationId: owner.operationId,
                    runCount: current.runCount,
                    successCount: current.successCount,
                    failureCount: current.failureCount,
                    nextRunAtMs: current.nextRunAt.getTime(),
                  },
                }),
              updatedAt: now,
            }
          },
          { requireIdle: true }
        )
        if (!fenced) return null
        committed = true
        if (!stillHere()) return fenced
        this.invalidateTaskLifecycle(taskId)
        this.clearTaskRetries(taskId)
        this.dropQueuedStarts(taskId)
        void getPluginEventHooks().dispatchScheduledTaskUpdate(scheduledTaskHookSummary(fenced), {
          owner,
          status: fenced.status,
        })
        await this.notifyTimingLeader({ taskId })
        log.info(`Task ${task.name} now runs on ${owner.hostLabel}`)
        return fenced
      } finally {
        this.releaseDrain(stop)
        if (!committed && stillHere())
          await this.rearmAfterFailedDrain(home, taskId, version, taskVersion)
      }
    }

    // Disarm first either way: the new owner may change whether this machine
    // is the one allowed to fire it.
    const next = await home.mutateTask(taskId, (current, ledger) => {
      if (!stillHere() || !sameTaskDefinition(current, task) || current.promotion) return null
      const requestedStatus = options.status ?? current.status
      // On offline restoration, the fenced counters are shared history. Once
      // both copies can run, add only remote increments since that checkpoint.
      // A stale or replayed snapshot must never lower the checkpoint.
      const operationId = options.takeBackOperationId
      const baseline = ledger && ledger.operationId === operationId ? ledger : current
      const merged = (key: "runCount" | "successCount" | "failureCount") => {
        const included = baseline[key] ?? 0
        const remote = Math.max(included, options.runStats?.[key] ?? 0)
        return { remote, total: (current[key] ?? 0) + (remote - included) }
      }
      const runs = merged("runCount")
      const successes = merged("successCount")
      const failures = merged("failureCount")
      const incomingLastRunAt = options.runStats?.lastRunAt
        ? new Date(options.runStats.lastRunAt)
        : undefined
      const validIncomingLastRunAt =
        incomingLastRunAt && !Number.isNaN(incomingLastRunAt.getTime())
          ? incomingLastRunAt
          : undefined
      const mergedLastRunAt =
        validIncomingLastRunAt &&
        (!current.lastRunAt ||
          validIncomingLastRunAt.getTime() > new Date(current.lastRunAt).getTime())
          ? validIncomingLastRunAt
          : current.lastRunAt
      const exhaustedMaxRuns =
        current.config?.maxRuns !== undefined &&
        current.config.maxRuns > 0 &&
        runs.total >= current.config.maxRuns
      const effectiveStatus: ScheduledTaskStatus = exhaustedMaxRuns ? "expired" : requestedStatus
      const timing = isOwnedElsewhere(current.owner) ? options.timing : undefined
      const changes = timing && {
        trigger:
          current.trigger.type === "once"
            ? { ...current.trigger, runAt: timing.trigger.runAt }
            : { ...current.trigger, nextRunOverride: timing.trigger.nextRunOverride },
        ...(timing.intervalAnchorMs !== undefined && { intervalAnchorMs: timing.intervalAnchorMs }),
      }
      const cursor = timing
        ? timing.nextRunAt
        : isOwnedElsewhere(current.owner) &&
            ledger?.operationId === current.owner.operationId &&
            ledger.nextRunAtMs !== undefined
          ? new Date(ledger.nextRunAtMs)
          : current.nextRunAt
      const scheduleBasis = {
        ...current,
        ...changes,
        nextRunAt: cursor,
        lastRunAt: mergedLastRunAt,
      }
      return {
        owner,
        ...changes,
        status: effectiveStatus,
        ...(operationId
          ? {
              takeBackLedger: {
                operationId,
                runCount: runs.remote,
                successCount: successes.remote,
                failureCount: failures.remote,
              },
            }
          : {}),
        ...(options.runStats
          ? {
              runCount: runs.total,
              successCount: successes.total,
              failureCount: failures.total,
              ...(mergedLastRunAt ? { lastRunAt: mergedLastRunAt } : {}),
            }
          : {}),
        ...(effectiveStatus === "active"
          ? activationTiming(scheduleBasis, now, cursor)
          : { nextRunAt: effectiveStatus === "paused" ? cursor : undefined }),
        updatedAt: now,
      }
    })
    if (!next || !stillHere()) return next
    this.unscheduleTask(taskId)
    if (next.status !== "active") {
      this.invalidateTaskLifecycle(taskId)
      this.clearTaskRetries(taskId)
      this.dropQueuedStarts(taskId)
    }
    void getPluginEventHooks().dispatchScheduledTaskUpdate(scheduledTaskHookSummary(next), {
      owner,
      status: next.status,
    })
    if (next.status === "active") await this.scheduleTask(next)
    return next
  }

  /**
   * Run a task immediately
   */
  async runTaskNow(taskId: string, opts: RunTaskNowOptions = {}): Promise<TaskExecution | null> {
    const home = schedulerDb.pinned()
    const requestedAt = Date.now()
    if (!opts.requestId)
      return manualRunReceipt(home, await this.startManualRun(home, taskId, opts, requestedAt))
    const executionId = `manual-${opts.requestId}`
    const lock = JSON.stringify(["scheduler-run", home.accountScope, executionId])
    const { result } = await withNamedLock(
      lock,
      async () => {
        let release!: () => void
        const dispatched = new Promise<void>((resolve) => {
          release = resolve
        })
        const result = this.startManualRun(
          home,
          taskId,
          {
            ...opts,
            onAccepted: (run) => {
              release()
              opts.onAccepted?.(run)
            },
          },
          requestedAt,
          executionId
        )
        await Promise.race([dispatched, result])
        return { result }
      },
      schedulerLockOptions("admission", lock)
    )
    return manualRunReceipt(home, await result)
  }

  private async startManualRun(
    home: SchedulerDatabase,
    taskId: string,
    opts: RunTaskNowOptions,
    requestedAt: number,
    executionId?: string
  ): Promise<TaskExecution | null> {
    if (!home.isActive()) return null
    const existing = executionId
      ? await home.getExecution(executionId, { includePendingStarts: true, receiptTaskId: taskId })
      : null
    if (!home.isActive()) return null
    const task = await home.getTask(taskId)
    if (!home.isActive()) return null
    if (!task) {
      log.warn(`Task not found for immediate run: ${taskId}`)
      return null
    }
    const { expectedCreatedAt, expectedDefinitionRevision } = opts
    if (!matchesTaskPrecondition(task, { expectedCreatedAt })) return null
    if (
      expectedDefinitionRevision !== undefined &&
      expectedDefinitionRevision !== (task.definitionRevision ?? null)
    ) {
      if (!executionId || task.status !== "expired") return null
      assertRunsHere("scheduled-task", task.owner)
      const receipt = await home.getExpiredRunReceipt(task, executionId, expectedDefinitionRevision)
      return home.isActive() ? receipt : null
    }
    assertRunsHere("scheduled-task", task.owner)

    if (existing) return existing.taskId === taskId ? existing : null
    if (!matchesTaskPrecondition(task, opts) || this.deferPluginStart(task)) return null
    const triggerSource = opts.triggerSource ?? "run-now"
    const expectedManualException =
      opts.expectedManualException !== undefined
        ? opts.expectedManualException
        : isManualTrigger(triggerSource)
          ? (manualRunException(task, requestedAt) ?? null)
          : undefined
    if (!matchesManualRunCondition(task, expectedManualException)) return null
    const run = withPayloadOverride(task, opts.payload)
    return this.executeTask(run, 0, {
      triggerSource,
      expectedManualException,
      expectedNextRunAt: opts.expectedNextRunAt,
      deferNextRunUpdate: true,
      executionId,
      home,
      ...(opts.payload ? { payloadOverride: opts.payload } : {}),
      ...(opts.onAccepted ? { onAccepted: opts.onAccepted } : {}),
    })
  }

  /**
   * Stop a running execution.
   *
   * Until this existed the only ways to end a run early were to delete its task
   * or to stop the scheduler, and the panel's one cancel button reached plugin
   * runs alone through the plugin executor's private controller. Everything
   * else the scheduler can start, including an agent turn and a spawned OS
   * process, ran to completion or timeout with no way to intervene.
   *
   * The abort is routed through the same `executionControllers` map that
   * `cancel-previous` and the execution timeout already use, so a cancelled run
   * settles through the ordinary `catch`. It becomes `status: "cancelled"` with
   * `terminalReason: "user-cancelled"`, its executor sees the abort signal, and
   * its `finally` frees the concurrency slot and drains a buffered start. There
   * is no second teardown path to keep in step.
   *
   * A run this context does not own is not settled from here. Writing
   * "cancelled" over a row whose execution is alive in another tab would be a
   * lie the scheduler tells about its own state, and the row would then be
   * settled a second time when the real run ends. The request is broadcast
   * instead, and the owner answers.
   */
  async cancelExecution(
    executionId: string,
    expectedTaskId?: string,
    expectedRunRevision?: string | null
  ): Promise<CancelExecutionOutcome> {
    const home = schedulerDb.pinned()
    const control = this.executionControllers.get(executionId)
    if (
      expectedTaskId !== undefined &&
      (control || this.getQueuedStartTaskId(executionId)) &&
      !this.ownsStart(executionId, expectedTaskId)
    ) {
      return { cancelled: false, reason: "task-mismatch" }
    }
    if (control) {
      if (!matchesRunRevision(control.runRevision, expectedRunRevision))
        return { cancelled: false, reason: "not-found" }
      control.controller.abort("user-cancelled")
      log.info(`Execution ${executionId} cancelled on request`)
      return { cancelled: true }
    }

    // A start the overlap policy or the concurrency cap is holding has no
    // controller yet, only a queue entry (and its pending row). Withdrawing it
    // is the cancel: the entry leaves the queue and its row is settled
    // cancelled under the same id, so the id resolves to what happened.
    if (await this.withdrawQueuedStart(executionId, expectedRunRevision)) return { cancelled: true }

    const { execution, admissionId, queuedRevision } = await home.getCancellationTarget(executionId)
    if (
      !execution ||
      !home.isActive() ||
      !matchesRunRevision(execution.runRevision, expectedRunRevision)
    )
      return { cancelled: false, reason: "not-found" }
    if (expectedTaskId !== undefined && execution.taskId !== expectedTaskId)
      return { cancelled: false, reason: "task-mismatch" }
    if (execution.status === "pending" && execution.triggerSource === "retry") {
      const cancelled = await home.cancelPendingRetry(
        execution.taskId,
        executionId,
        "user-cancelled",
        execution.runRevision ?? null
      )
      if (cancelled) {
        this.finishPendingRetry(execution.taskId, executionId)
        const task = await home.getTask(execution.taskId)
        if (task && home.isActive()) {
          this.broadcastExecutionStatus(task, cancelled)
          if (!task.nextRunAt) await this.finalizeClaimedScheduledRun(task, home, "user-cancelled")
        }
        return { cancelled: true }
      }
    }
    if (execution.status !== "running" && execution.status !== "pending") {
      return { cancelled: false, reason: "already-settled", status: execution.status }
    }

    const target: ExecutionCancelRequest["target"] | undefined = admissionId
      ? { admissionId, reason: "user-cancelled" }
      : queuedRevision !== undefined
        ? { queuedRevision, runRevision: execution.runRevision }
        : undefined
    return {
      cancelled: false,
      reason:
        target && this.requestPeerCancellation(execution.taskId, executionId, target)
          ? "requested"
          : "not-owned-here",
    }
  }

  private requestPeerCancellation(
    expectedTaskId: string,
    executionId: string,
    target: ExecutionCancelRequest["target"]
  ): boolean {
    if (!this.executionChannel) return false
    try {
      this.executionChannel.postMessage({
        type: "execution-cancel-request",
        executionId,
        expectedTaskId,
        target,
      } satisfies ExecutionCancelRequest)
      return true
    } catch {
      return false
    }
  }

  private ownsStart(executionId: string, expectedTaskId: string): boolean {
    return (
      this.runningByTask.get(expectedTaskId)?.has(executionId) === true ||
      this.getQueuedStartTaskId(executionId) === expectedTaskId
    )
  }

  private async withdrawQueuedStart(
    executionId: string,
    expectedRunRevision?: string | null
  ): Promise<boolean> {
    for (const [taskId, queue] of this.queues) {
      const index = queue.findIndex((start) => start.executionId === executionId)
      if (index < 0) continue
      if (!matchesRunRevision(queue[index].runRevision, expectedRunRevision)) return false
      const start = queue[index]
      const db = start.home ?? schedulerDb
      if (!db.isActive()) return false
      if (start.persisted && (await start.persisted).status !== "pending") return false
      const task = await db.getTask(taskId).catch((error) => {
        if (isSchedulerDatabaseMovedError(error)) return null
        throw error
      })
      if (!task || !db.isActive()) return false
      const receipt = this.settledExecution(task, {
        id: executionId,
        runRevision: start.runRevision,
        status: "cancelled",
        triggerSource: start.triggerSource,
        scheduledFor: start.scheduledFor,
        terminalReason: "user-cancelled",
        message: "Cancelled before it started: the buffered start was withdrawn",
      })
      const settled = await db.settlePendingStart(task, receipt, { kind: "queued" })
      this.removeBufferedStart(taskId, start)
      if (index === 0 && queue.length) this.drainQueuedStart()
      if (!settled) {
        const active = this.executionControllers.get(executionId)
        if (!start.runRevision || active?.runRevision !== start.runRevision) return false
        active.controller.abort("user-cancelled")
        return true
      }
      await this.finishSettledExecution(task, receipt, db)
      log.info(`Buffered start ${executionId} withdrawn on request`)
      return true
    }
    return false
  }

  /**
   * The task a buffered start belongs to, when `executionId` names one that
   * is still waiting in this context's queue. Its pending row says the same,
   * but this answers without a database read and for a buffered claimed slot,
   * which has no row until it runs.
   */
  getQueuedStartTaskId(executionId: string): string | undefined {
    return this.getQueuedStartTarget(executionId)?.taskId
  }

  getQueuedStartTarget(executionId: string) {
    for (const [taskId, queue] of this.queues) {
      const start = queue.find((entry) => entry.executionId === executionId)
      if (start) return { taskId, runRevision: start.runRevision }
    }
    return undefined
  }

  async resendExecutionNotification(
    executionId: string,
    options: { failedOnly?: boolean; expectedTaskId?: string; expectedRunRevision?: string } = {}
  ): Promise<ResendNotificationOutcome> {
    const home = schedulerDb.pinned()
    const execution = await home.getExecution(executionId, {
      expectedTaskId: options.expectedTaskId,
    })
    if (
      !home.isActive() ||
      !execution ||
      (options.expectedRunRevision !== undefined &&
        execution.runRevision !== options.expectedRunRevision)
    )
      return { ok: false, reason: "not-found" }
    if (execution.status === "running" || execution.status === "pending") {
      return { ok: false, reason: "still-running" }
    }
    const failedOnly = options.failedOnly !== false
    const lock = JSON.stringify([
      "scheduler-resend",
      home.accountScope,
      execution.taskId,
      execution.id,
    ])
    const key = JSON.stringify([lock, home.accountEpoch, execution.runRevision, failedOnly])
    const existing = activeResends.get(key)
    if (existing) return existing
    const action = withNamedLock(
      lock,
      async (assertHeld) => this.resendStoredDelivery(home, execution, failedOnly, assertHeld),
      schedulerLockOptions("resend", lock)
    )
      .catch((error): ResendNotificationOutcome => {
        if (error instanceof NamedLockUnavailable) {
          return { ok: false, reason: "delivery-failed", skipReason: "resend-in-progress" }
        }
        if (!home.isActive() || isSchedulerDatabaseMovedError(error))
          return { ok: false, reason: "not-found" }
        throw error
      })
      .finally(() => activeResends.delete(key))
    activeResends.set(key, action)
    return action
  }

  private async resendStoredDelivery(
    home: SchedulerDatabase,
    initial: TaskExecution,
    failedOnly: boolean,
    assertHeld: () => void
  ): Promise<ResendNotificationOutcome> {
    const readCurrentDelivery = async () => {
      const snapshot = await home.readDeliverySnapshot(initial)
      assertHeld()
      if (
        !home.isActive() ||
        !snapshot ||
        snapshot.task.type !== initial.taskType ||
        snapshot.execution.taskType !== initial.taskType ||
        snapshot.execution.status !== initial.status ||
        snapshot.execution.runRevision !== initial.runRevision ||
        snapshot.execution.startedAt.getTime() !== initial.startedAt.getTime()
      )
        return null
      return snapshot
    }
    const snapshot = await readCurrentDelivery()
    if (!snapshot) return { ok: false, reason: "not-found" }
    const { task: current, execution } = snapshot
    if (isOwnedElsewhere(current.owner)) return { ok: false, reason: "unsupported-on-remote" }
    if (execution.delivery?.resendCount !== initial.delivery?.resendCount)
      return { ok: false, reason: "delivery-failed", skipReason: "resend-in-progress" }
    const delivery = execution.delivery
    const groups = new Map<TaskEventType, Set<string>>()
    const eligible = (task: ScheduledTask, row: TaskChannelDeliveryRecord) => {
      const { channels, onStart, onComplete, onError, onProgress } = task.notification
      if (
        task.type === "radar-report" &&
        row.eventType === "complete" &&
        (row.channel === "desktop" || row.channel === "toast")
      )
        return true
      if (!channels?.includes(row.channel) || channels.includes("none")) return false
      switch (row.eventType) {
        case "start":
          return onStart
        case "complete":
          return onComplete
        case "progress":
          return onProgress
        case "error":
        case "needs-approval":
          return onError
        case "auto-paused":
          return true
      }
    }
    for (const row of delivery?.channels ?? []) {
      if (row.channel === "none" || (failedOnly && row.status !== "failed")) continue
      if (!eligible(current, row)) continue
      const group = groups.get(row.eventType) ?? new Set<string>()
      group.add(deliveryChannelKey(row))
      groups.set(row.eventType, group)
    }
    if (!groups.size) {
      const changed = delivery?.channels.some((row) => row.status === "failed")
      return {
        ok: false,
        reason: "no-channels",
        delivery,
        skipReason: changed
          ? "target-changed"
          : failedOnly
            ? "no-failed-channels"
            : "notifications-disabled",
      }
    }
    const readResendTargets = async (group: ReadonlySet<string>) => {
      const live = await readCurrentDelivery()
      if (
        !live?.execution.delivery ||
        live.task.createdAt.getTime() !== current.createdAt.getTime() ||
        live.execution.delivery.resendCount !== delivery?.resendCount
      )
        return { reason: "not-found" } as const
      if (isOwnedElsewhere(live.task.owner)) return { reason: "unsupported-on-remote" } as const
      const task = { ...live.task, name: execution.taskName }
      const candidates = live.execution.delivery.channels.filter(
        (row) => group.has(deliveryChannelKey(row)) && eligible(task, row)
      )
      const rows = failedOnly ? candidates.filter((row) => row.status === "failed") : candidates
      return { task, rows, candidates }
    }
    let attempt: TaskExecutionDeliverySummary | undefined
    for (const [event, group] of groups) {
      const radar =
        current.type === "radar-report" && event === "complete"
          ? await import("./executors/radar-report-executor")
          : undefined
      const targets = await readResendTargets(group)
      if (targets.reason) {
        if (attempt && targets.reason === "unsupported-on-remote") break
        return { ok: false, reason: targets.reason }
      }
      const { task, rows } = targets
      if (!rows.length) continue
      const channels = [...new Set(rows.map((row) => row.channel))]
      let summary: TaskExecutionDeliverySummary | null = null
      if (radar) {
        summary = await radar.resendRadarNotice(
          execution,
          channels.filter((channel) => channel === "desktop" || channel === "toast")
        )
      } else {
        const expectedTargets = rows.map(({ channel, targetId }) => ({ channel, targetId }))
        summary = await deliverTaskNotification(task, execution, event, {
          channels,
          expectedTargets,
          readResendTargets: async () => {
            const active = await readResendTargets(group)
            return active.reason ? null : active
          },
        })
      }
      if (summary) attempt = mergeDeliverySummary(attempt, summary)
    }
    if (!attempt) return { ok: false, reason: "no-channels", delivery }
    if (!home.isActive()) return { ok: false, reason: "not-found" }
    assertHeld()
    const accepted = (summary: TaskExecutionDeliverySummary) =>
      summary.status === "delivered" || summary.status === "queued"
    const recorded = await home.commitNotificationDelivery(current, execution, attempt, (summary) =>
      this.createLog(
        accepted(summary) ? "info" : "warn",
        `Resent notification (${summary.channels.map((row) => row.channel).join(", ")}): ${summary.status}`
      )
    )
    if (!recorded || !home.isActive()) return { ok: false, reason: "not-found" }
    publishExecutionEvent(current, recorded.execution)
    const { attemptDelivery, delivery: merged } = recorded
    if (accepted(attemptDelivery)) return { ok: true, delivery: merged, attemptDelivery }
    const error = attemptDelivery.channels.find((row) => row.status === "failed")?.error
    const skipReason =
      attemptDelivery.status === "skipped"
        ? attemptDelivery.channels.find((row) => row.reason)?.reason
        : undefined
    return {
      ok: false,
      reason: "delivery-failed",
      delivery: merged,
      attemptDelivery,
      ...(error && { error }),
      ...(skipReason && { skipReason }),
    }
  }

  /**
   * Get task executions
   */
  async getTaskExecutions(taskId: string, limit: number = 50): Promise<TaskExecution[]> {
    return schedulerDb.getTaskExecutions(taskId, limit)
  }

  private async planBackfill(
    home: SchedulerDatabase,
    initialTask: ScheduledTask,
    range: BackfillRange
  ): Promise<BackfillCandidate[]> {
    assertRunsHere("scheduled-task", initialTask.owner)
    const expected = range.expectedTask
    if (expected && !matchesTaskVersion(reviewedTaskVersion(initialTask), expected)) {
      throw SchedulerError.invalidTrigger("backfill_task_changed")
    }
    if (initialTask.status === "disabled") return []
    if (isRetiredMaintenanceTask(initialTask)) {
      throw new SchedulerError("RETIRED_MAINTENANCE_TASK", "Retired maintenance tasks cannot run", {
        taskId: initialTask.id,
      })
    }
    if (isDeprecatedTaskType(initialTask.type)) {
      throw SchedulerError.deprecatedTaskType(initialTask.type)
    }
    if (initialTask.trigger.type !== "cron" && initialTask.trigger.type !== "interval") {
      throw SchedulerError.invalidTrigger("backfill_unsupported_trigger", {
        triggerType: initialTask.trigger.type,
      })
    }

    if (range.end.getTime() > Date.now() || range.start.getTime() > Date.now()) {
      throw SchedulerError.invalidTrigger("backfill_future_slots")
    }
    const slots = enumerateBackfillSlots(initialTask, range.start, range.end)
    return home.backfillCandidates(initialTask.id, slots)
  }

  async previewBackfill(taskId: string, range: BackfillRange): Promise<BackfillSlot[]> {
    const home = schedulerDb.pinned()
    const task = await home.getTask(taskId)
    if (!task) throw SchedulerError.taskNotFound(taskId)
    const candidates = await this.planBackfill(home, task, range)
    return candidates.map(({ scheduledFor, status }) => ({ scheduledFor, status }))
  }

  /** Backfill preserves the active cursor. Workers share the original account and task revision. */
  async backfillTask(taskId: string, range: BackfillRange): Promise<TaskExecution[]> {
    const home = schedulerDb.pinned()
    const version = this.lifecycleVersion
    const taskVersion = this.getTaskLifecycleVersion(taskId)
    const current = () =>
      home.isActive() &&
      this.lifecycleVersion === version &&
      this.getTaskLifecycleVersion(taskId) === taskVersion
    const initial = await home.getTask(taskId)
    if (!current()) return []
    if (!initial) throw SchedulerError.taskNotFound(taskId)
    const slots = (await this.planBackfill(home, initial, range)).filter((slot) =>
      selectBackfillSlot(slot, range.reprocess)
    )
    const batchId = nanoid()
    const executions = new Array<TaskExecution | undefined>(slots.length)
    const width =
      resolveOverlapPolicy(initial.config) === "allow"
        ? Math.min(range.concurrency ?? 1, this.currentConcurrencyCap(), slots.length)
        : 1
    let next = 0
    const worker = async () => {
      while (current() && next < slots.length) {
        const index = next++
        const candidate = slots[index]
        try {
          const latest = await home.getTask(taskId)
          if (
            !current() ||
            !latest ||
            latest.definitionRevision !== initial.definitionRevision ||
            latest.status !== initial.status ||
            latest.createdAt.getTime() !== initial.createdAt.getTime() ||
            isOwnedElsewhere(latest.owner) ||
            isRetiredMaintenanceTask(latest) ||
            isDeprecatedTaskType(latest.type) ||
            (latest.trigger.type !== "cron" && latest.trigger.type !== "interval")
          )
            return
          if (isAtMaxRuns(latest)) {
            if (latest.status === "active") await this.expireTask(latest, "max-runs-reached", home)
            return
          }
          const result = await this.executeTask(latest, 0, {
            triggerSource: "backfill",
            scheduledFor: candidate.scheduledFor,
            backfill: { batchId, candidate },
            deferNextRunUpdate: true,
            home,
          })
          if (result.terminalReason !== "backfill-slot-changed") executions[index] = result
        } catch (error) {
          if (
            isSchedulerDatabaseMovedError(error) ||
            !current() ||
            (error instanceof SchedulerError && error.code === "EXECUTION_CANCELLED")
          )
            return
          next = slots.length
          throw error
        }
      }
    }
    const workers = await Promise.allSettled(Array.from({ length: width }, worker))
    for (const outcome of workers) if (outcome.status === "rejected") throw outcome.reason
    return executions.filter((row): row is TaskExecution => !!row)
  }

  /**
   * Skip only the next scheduled occurrence of an active recurring task without
   * mutating its underlying cron or interval cadence. Records a `"skipped"`
   * execution row with `terminalReason: "occurrence-skipped"` and re-arms the
   * following slot (respecting `excludedDates`).
   */
  async skipNextOccurrence(
    taskId: string,
    target?: TaskOccurrenceTarget
  ): Promise<ScheduledTask | null> {
    const home = schedulerDb.pinned()
    const version = this.lifecycleVersion
    if (!home.isActive()) return null
    const task = await home.getTask(taskId)
    if (!home.isActive() || version !== this.lifecycleVersion) return null
    if (!task || (target && !matchesTaskPrecondition(task, target))) return null
    assertRunsHere("scheduled-task", task.owner)
    if (isRetiredMaintenanceTask(task)) {
      throw new SchedulerError("RETIRED_MAINTENANCE_TASK", "Retired maintenance tasks cannot run", {
        taskId: task.id,
      })
    }
    if (task.status !== "active") {
      throw SchedulerError.invalidTrigger("Only active recurring tasks can skip the next run", {
        taskId: task.id,
        status: task.status,
      })
    }
    if ((task.trigger.type !== "cron" && task.trigger.type !== "interval") || !task.nextRunAt) {
      throw SchedulerError.invalidTrigger(
        "Skipping the next occurrence is supported for recurring cron and interval schedules only",
        { taskId: task.id, triggerType: task.trigger.type }
      )
    }

    const skippedSlot = task.nextRunAt
    const followingSlot = this.computeNextAfterSlot(task, skippedSlot)
    const now = new Date()

    const updated = await this.editTaskTiming(home, task, version, true, (current) => {
      if (target && !matchesTaskPrecondition(current, target)) return null
      if (current.status !== "active" || current.nextRunAt?.getTime() !== skippedSlot.getTime()) {
        return null
      }
      const nextTrigger = current.trigger.nextRunOverride
        ? { ...current.trigger, nextRunOverride: undefined }
        : current.trigger
      return {
        ...(nextTrigger !== current.trigger ? { trigger: nextTrigger } : {}),
        nextRunAt: followingSlot,
        ...(!followingSlot && { status: "expired" as const }),
        lastTerminalReason: "occurrence-skipped",
        lastTerminalAt: now,
        updatedAt: now,
      }
    })
    if (!updated || !home.isActive() || version !== this.lifecycleVersion) return null
    if (!sameTaskDefinition(updated, task)) {
      this.invalidateTaskLifecycle(taskId)
      this.retireSupersededStarts(updated)
    }
    this.unscheduleTask(taskId)

    await this.createSkippedExecution(
      updated,
      {
        triggerSource: "schedule",
        scheduledFor: skippedSlot,
        terminalReason: "occurrence-skipped",
        message: `Skipped next scheduled occurrence (${skippedSlot.toISOString()})`,
      },
      home
    )

    if (updated.nextRunAt && home.isActive() && version === this.lifecycleVersion) {
      await this.scheduleTask(updated, version)
    }
    log.info(`Skipped next occurrence of ${updated.name}: ${skippedSlot.toISOString()}`)
    return updated
  }

  /**
   * Reschedule ONLY the next occurrence of an active task to `runAt` without
   * altering its recurring cron expression or interval. Once the overridden
   * slot runs (or is skipped), regular cadence resumes automatically.
   */
  async rescheduleNextOccurrence(
    taskId: string,
    runAt: Date,
    target?: TaskOccurrenceTarget
  ): Promise<ScheduledTask | null> {
    const targetDate = runAt instanceof Date ? runAt : new Date(runAt)
    const isFutureSlot = () => targetDate.getTime() > overrideThroughMs(Date.now())
    if (!isFutureSlot()) {
      throw SchedulerError.invalidTrigger("Rescheduled run time must be in a future second", {
        taskId,
        field: "runAt",
      })
    }

    const home = schedulerDb.pinned()
    const version = this.lifecycleVersion
    if (!home.isActive()) return null
    const task = await home.getTask(taskId)
    if (!home.isActive() || version !== this.lifecycleVersion) return null
    if (!task || (target && !matchesTaskPrecondition(task, target))) return null
    assertRunsHere("scheduled-task", task.owner)
    if (isRetiredMaintenanceTask(task)) {
      throw new SchedulerError("RETIRED_MAINTENANCE_TASK", "Retired maintenance tasks cannot run", {
        taskId: task.id,
      })
    }
    if (task.status !== "active") {
      throw SchedulerError.invalidTrigger("Only active tasks can reschedule the next run", {
        taskId: task.id,
        status: task.status,
      })
    }
    if (isPastEndAt(task, targetDate)) {
      throw SchedulerError.invalidTrigger("Rescheduled run time must be before endAt", {
        taskId: task.id,
        field: "runAt",
      })
    }
    if (task.trigger.type === "event") {
      throw SchedulerError.invalidTrigger("Event-triggered tasks do not have a scheduled slot", {
        taskId: task.id,
        triggerType: task.trigger.type,
      })
    }

    const now = new Date()
    const updated = await this.editTaskTiming(home, task, version, true, (current) => {
      if (target && !matchesTaskPrecondition(current, target)) return null
      if (current.status !== "active" || !isFutureSlot()) return null
      if (current.trigger.type === "once") {
        return {
          trigger: { ...current.trigger, runAt: targetDate },
          nextRunAt: targetDate,
          updatedAt: now,
        }
      }
      const replacesSlot = regularSlot(current)
      return {
        trigger: {
          ...current.trigger,
          nextRunOverride: {
            runAt: targetDate,
            ...(replacesSlot ? { replacesSlot } : {}),
          },
        },
        nextRunAt: targetDate,
        updatedAt: now,
      }
    })
    if (!updated || !home.isActive() || version !== this.lifecycleVersion) return null
    if (!sameTaskDefinition(updated, task)) {
      this.invalidateTaskLifecycle(taskId)
      this.retireSupersededStarts(updated)
    }
    this.unscheduleTask(taskId)

    if (home.isActive() && version === this.lifecycleVersion) {
      await this.scheduleTask(updated, version)
    }
    log.info(`Rescheduled next occurrence of ${updated.name} to ${targetDate.toISOString()}`)
    return updated
  }

  /**
   * Schedule a task for execution by arming the timing driver at its next-run
   * instant. The driver (renderer timers or the Rust alarm daemon) invokes
   * `handleTaskDue` when the instant elapses; overdue instants fire promptly.
   */
  private async scheduleTask(
    task: ScheduledTask,
    expectedVersion?: number,
    expectedTaskVersion?: number,
    restore?: TaskAlarm
  ): Promise<void> {
    const version = expectedVersion ?? this.lifecycleVersion
    const taskVersion = expectedTaskVersion ?? this.getTaskLifecycleVersion(task.id)
    const isCurrent = () =>
      version === this.lifecycleVersion && taskVersion === this.getTaskLifecycleVersion(task.id)
    if (!isCurrent()) return
    if (this.suspended || this.drainFor(task)) return
    if (task.status !== "active") return
    if (isRetiredMaintenanceTask(task)) return
    // An event task has no slot to arm, but a bounded one has a deadline: arm
    // that, so it expires when its `endAt` passes rather than whenever the
    // next event happens to arrive (which may be never).
    if (!needsLocalAlarm(task)) return
    // Promoted to the OS scheduler: the OS timer wakes the app and the
    // deep-link handler runs the task — arming it here too would double-fire.
    if (task.promotion) return

    // Lazy lifecycle check: never arm a task that has crossed its bounds unless
    // an already-claimed slot is still finishing its retry chain (`finalizeClaimedScheduledRun`
    // / `updateNextRunTime` expires it once the retry chain settles).
    if (
      isSpentOnce(task) &&
      task.lastTerminalReason !== "wakeup-deferred" &&
      !this.retryChains.has(task.id)
    ) {
      await this.finalizeClaimedScheduledRun(
        task,
        schedulerDb.pinned(),
        task.lastTerminalReason ?? "once-expired"
      )
      return
    }
    if (
      !this.retryChains.has(task.id) &&
      (scheduleHasEnded(task, new Date()) || isAtMaxRuns(task))
    ) {
      await this.expireTask(
        task,
        isAtMaxRuns(task) ? "max-runs-reached" : "ended",
        schedulerDb.pinned()
      )
      return
    }

    // A one-shot with no slot left is waiting to deliver what it deferred
    // (`keepDeferredOneTimeTask`): like an event task, only its deadline is due.
    const nextRun =
      task.trigger.type === "event"
        ? task.endAt
        : task.nextRunAt ||
          this.calculateNextRunTime(task) ||
          (task.trigger.type === "once" ? task.endAt : undefined)
    if (!nextRun) {
      if (!this.retryChains.has(task.id)) {
        log.warn(`Could not calculate next run time for task: ${task.name}`)
      }
      return
    }

    let driver = this.driver
    if (!driver || !this.driverReady) {
      if (!isCurrent()) return
      // Lifecycle writes can legitimately arrive before React/headless startup
      // mounts the scheduler initializer (notably plugin activation). Start it
      // here. The boot sweep normally arms the persisted task; if its read view
      // missed the concurrent write, continue below and arm it directly.
      await this.initialize()
      if (!isCurrent()) return
      if (this.armedTaskIds.has(task.id)) return
      driver = this.driver
    }
    if (!isCurrent()) return
    if (!driver || !this.driverReady) return
    if (!this.isTimingAuthorityFor(task)) {
      await this.notifyTimingLeader({ taskId: task.id }, true)
      return
    }

    const canonicalMs = nextRun.getTime()
    const original =
      restore?.canonicalMs === canonicalMs && restore.definitionRevision === task.definitionRevision
        ? restore
        : undefined
    const armedAtMs =
      original?.fireAtMs ?? applyJitter(canonicalMs, task.trigger.jitterMs, this.rng)
    const arm = {
      canonicalMs,
      fireAtMs: armedAtMs,
      registeredAtMs: original?.registeredAtMs ?? Date.now(),
      definitionRevision: task.definitionRevision,
    }
    this.armedTaskIds.add(task.id)
    this.armedSlots.set(task.id, arm)
    try {
      await driver.arm(taskAlarmId(task.id), armedAtMs)
      if (this.armedSlots.get(task.id) === arm) this.failedAlarms.delete(task.id)
    } catch (error) {
      if (this.armedSlots.get(task.id) === arm) {
        this.armedTaskIds.delete(task.id)
        this.armedSlots.delete(task.id)
        this.failedAlarms.set(task.id, arm)
      }
      throw error
    }
    if (!isCurrent()) return
    // An event task's alarm is its deadline, not a run: nothing to warm.
    if (task.trigger.type !== "event") await this.armPrewarm(driver, task, armedAtMs)

    log.debug(`Scheduled task ${task.name} for ${nextRun.toISOString()}`)
  }

  /**
   * Arm (or clear) the prewarm alarm for a task armed to fire at `armedAtMs`.
   * Only task types with something to warm get one: a registered prewarmer,
   * or an executor that is not loaded yet but has an owner that can load it.
   */
  private async armPrewarm(
    driver: SchedulerTimingDriver,
    task: ScheduledTask,
    armedAtMs: number
  ): Promise<void> {
    const hasWork =
      // Whether it will run at all is only known when it is due.
      !task.config.conditions?.length &&
      (getTaskPrewarmer(task.type) !== undefined ||
        (!executors.has(task.type) && hasTaskExecutorOwner(task.type)))
    const prewarmAt = hasWork ? planPrewarmAt(armedAtMs, Date.now()) : null
    if (prewarmAt === null) {
      this.disarmPrewarm(task.id)
      return
    }
    this.armedPrewarms.set(task.id, prewarmAt)
    try {
      await driver.arm(prewarmAlarmId(task.id), prewarmAt)
    } catch (error) {
      if (this.armedPrewarms.get(task.id) === prewarmAt) this.armedPrewarms.delete(task.id)
      log.warn(`Failed to arm optional prewarm for ${task.name}:`, { error })
    }
  }

  private disarmPrewarm(taskId: string): void {
    if (this.armedPrewarms.delete(taskId)) {
      void Promise.resolve(this.driver?.disarm(prewarmAlarmId(taskId))).catch((error) =>
        log.error(`Failed to disarm prewarm for ${taskId}:`, error)
      )
    }
    const inFlight = this.prewarmControllers.get(taskId)
    if (inFlight) {
      inFlight.abort("prewarm-cancelled")
      this.prewarmControllers.delete(taskId)
    }
  }

  /**
   * Warm a task that is about to come due. Never records an execution and
   * never throws: whatever it does not finish, the run does itself.
   */
  private async handlePrewarmDue(taskId: string, version: number): Promise<void> {
    if (version !== this.lifecycleVersion) return
    const taskVersion = this.getTaskLifecycleVersion(taskId)
    this.armedPrewarms.delete(taskId)
    const task = await schedulerDb.getTask(taskId).catch(() => null)
    if (
      version !== this.lifecycleVersion ||
      taskVersion !== this.getTaskLifecycleVersion(taskId) ||
      this.armedPrewarms.has(taskId)
    )
      return
    if (!task || task.status !== "active" || task.promotion) return
    if (!this.isTimingAuthorityFor(task)) return

    this.prewarmControllers.get(taskId)?.abort("prewarm-superseded")
    const controller = new AbortController()
    this.prewarmControllers.set(taskId, controller)
    const timer = setTimeout(() => controller.abort("prewarm-timeout"), PREWARM_TIMEOUT_MS)
    unrefTimer(timer)
    const startedAt = Date.now()
    try {
      if (!executors.has(task.type) && hasTaskExecutorOwner(task.type)) {
        await loadTaskExecutorOwner(task.type)
      }
      const prewarmer = getTaskPrewarmer(task.type)
      if (prewarmer && !controller.signal.aborted) {
        await prewarmer(task, controller.signal)
      }
      log.debug(`Prewarmed ${task.name} in ${Date.now() - startedAt}ms`)
    } catch (err) {
      log.debug(`Prewarm for ${task.name} did not complete; the run will do the work`, {
        err: String(err),
      })
    } finally {
      clearTimeout(timer)
      if (this.prewarmControllers.get(taskId) === controller) {
        this.prewarmControllers.delete(taskId)
      }
    }
  }

  /**
   * Unschedule a task
   */
  private unscheduleTask(taskId: string): void {
    this.failedAlarms.delete(taskId)
    this.failedSlotTaskIds.delete(taskId)
    if (this.armedTaskIds.delete(taskId)) {
      log.debug(`Unscheduled task: ${taskId}`)
    }
    this.armedSlots.delete(taskId)
    void Promise.resolve(this.driver?.disarm(taskAlarmId(taskId))).catch((error) =>
      log.error(`Failed to disarm task ${taskId}:`, error)
    )
    this.disarmPrewarm(taskId)
  }

  private disarmRetry(taskId: string): void {
    if (this.armedRetries.delete(taskId)) {
      this.retryTimers.disarm(taskId)
      void Promise.resolve(this.driver?.disarm(RETRY_PREFIX + taskId)).catch((error) =>
        log.error(`Failed to disarm retry for ${taskId}:`, error)
      )
    }
  }

  /**
   * Expire a task that crossed a lifecycle bound (`endAt` passed or `maxRuns`
   * consumed). Mirrors `expireMissedOneTimeTask` minus the skipped-execution
   * record — nothing was due; the schedule simply ended.
   */
  private async expireTask(
    task: ScheduledTask,
    reason: "ended" | "max-runs-reached",
    db: SchedulerDatabase
  ): Promise<void> {
    const isCurrent = this.observeTaskLifecycle(task.id, db)
    const now = new Date()
    // The bound is checked again against the row as it is now. The caller read
    // it a moment ago, and a pause or an edit that raised `maxRuns` since then
    // must win over an expiry decided on the older row.
    let settledReason = reason
    const expired = await db.mutateTask(
      task.id,
      (current) => {
        if (!isCurrent() || !sameTaskDefinition(current, task) || current.status !== "active")
          return null
        if (isAtMaxRuns(current)) settledReason = "max-runs-reached"
        else if (scheduleHasEnded(current, now)) settledReason = "ended"
        else return null
        return {
          status: "expired",
          nextRunAt: undefined,
          lastTerminalReason: settledReason,
          lastTerminalAt: now,
          updatedAt: now,
        }
      },
      { afterReservations: reason === "max-runs-reached" && !isPastEndAt(task, now) }
    )
    if (!expired || !isCurrent()) return
    this.unscheduleTask(task.id)
    if (expired.promotion && !(await this.disableExpiredMirror(expired, db, isCurrent))) return
    this.dropQueuedStarts(task.id)
    void this.notifyTimingLeader({ taskId: task.id }).catch((error) =>
      log.warn("Could not notify the timing leader of expiry", error)
    )
    log.info(`Task ${task.name} expired (${settledReason})`)
    const handler = taskExpiryHandlers.get(task.type)
    if (handler) {
      try {
        const delivery = await handler(expired, settledReason)
        if (delivery && settledReason === "ended" && isCurrent()) {
          await this.executeTask(withPayloadOverride(expired, delivery.payload), 0, {
            home: db,
            triggerSource: "schedule",
            deadlineAt: now,
            payloadOverride: delivery.payload,
            deferNextRunUpdate: true,
          })
        }
      } catch (error) {
        log.error(`Expiry handler for "${task.type}" threw on task ${task.name}`, error)
      }
    }
  }

  /**
   * Execute a task
   */
  private async executeTask(
    task: ScheduledTask,
    retryAttempt: number = 0,
    context: ExecuteTaskContext = {}
  ): Promise<TaskExecution> {
    // An automatic fire of a slot is that slot's one start on this host
    // (ADR-0224). Its row is named after the slot, so a second fire of the
    // same slot (the catch-up path and a late alarm, an OS wake and a
    // restart) finds the first one instead of running again.
    const version = this.lifecycleVersion
    const taskVersion = this.getTaskLifecycleVersion(task.id)
    // The run belongs to the account database the task was read from, the
    // one active now. Everything it writes goes there or nowhere.
    const home = context.home ?? schedulerDb.pinned()
    if (this.suspended || !home.isActive()) {
      throw SchedulerError.executionCancelled(task.name, "scheduler-stopped")
    }
    context = { ...context, home }
    const occurrenceId = context.executionId
      ? undefined
      : scheduledOccurrenceExecutionId({
          taskId: task.id,
          triggerSource: context.triggerSource ?? (retryAttempt > 0 ? "retry" : "schedule"),
          rootExecutionId: context.cause?.rootExecutionId,
          ...(context.scheduledFor ? { scheduledFor: context.scheduledFor } : {}),
        })
    const dispatch = async (start: ExecuteTaskContext) => {
      const result = await this.startTask(task, retryAttempt, start)
      if (
        start.scheduledSlotClaimed &&
        start.scheduledFor &&
        (start.triggerSource === "schedule" || start.triggerSource === "catch-up") &&
        result.status === "cancelled" &&
        result.terminalReason === "user-cancelled" &&
        this.isTimingAuthorityFor(task)
      ) {
        await this.withdrawClaimedSlot(home, task, {
          executionId: result.id,
          runRevision: start.runRevision,
          triggerSource: start.triggerSource,
          scheduledFor: start.scheduledFor,
          version,
        })
      }
      return result
    }
    if (!occurrenceId) return dispatch(context)
    const live = this.liveOccurrence(task, occurrenceId)
    if (live) {
      log.info(
        `Task ${task.name}: occurrence already started (${occurrenceId}); not starting it again`
      )
      return live
    }
    this.occurrenceClaims.add(occurrenceId)
    try {
      const recorded = await home.getExecution(occurrenceId, { expectedTaskId: task.id })
      if (
        !home.isActive() ||
        version !== this.lifecycleVersion ||
        taskVersion !== this.getTaskLifecycleVersion(task.id)
      ) {
        // A slot this fire claimed is answered here when only the task
        // changed; a stopped scheduler leaves it to the next start-up.
        if (context.scheduledSlotClaimed && !recorded && home.isActive()) {
          await this.withdrawClaimedSlot(home, task, {
            runRevision: context.runRevision,
            executionId: occurrenceId,
            triggerSource: context.triggerSource === "catch-up" ? "catch-up" : "schedule",
            scheduledFor: context.scheduledFor ?? new Date(),
            version,
          })
        }
        throw SchedulerError.executionCancelled(
          task.name,
          !home.isActive() || version !== this.lifecycleVersion
            ? "scheduler-stopped"
            : "user-cancelled"
        )
      }
      if (recorded?.id === occurrenceId && recorded.taskId === task.id) {
        log.info(
          `Task ${task.name}: occurrence already ran (${occurrenceId}); not running it again`
        )
        // A claim on a slot that another path already ran is answered by
        // that row.
        if (context.scheduledSlotClaimed) {
          await home
            .removePendingStarts(
              task.id,
              (start) =>
                start.kind === "slot" &&
                start.executionId === occurrenceId &&
                start.runRevision === context.runRevision
            )
            .catch((error) => log.warn(`Could not clear the claim on ${occurrenceId}:`, error))
        }
        return recorded
      }
      return await dispatch({ ...context, executionId: occurrenceId })
    } catch (error) {
      if (context.scheduledSlotClaimed && home.isActive() && version === this.lifecycleVersion)
        this.deferInterruptedSlot(task.id, occurrenceId, context.runRevision)
      throw error
    } finally {
      this.occurrenceClaims.delete(occurrenceId)
    }
  }

  /**
   * The start already holding a slot occurrence on this host: running,
   * buffered, or still deciding. `undefined` when nothing holds it.
   */
  private liveOccurrence(task: ScheduledTask, occurrenceId: string): TaskExecution | undefined {
    const running = this.runningByTask.get(task.id)?.get(occurrenceId)
    if (running) return running
    const queued = this.queues.get(task.id)?.find((start) => start.executionId === occurrenceId)
    if (queued) return this.createQueuedPlaceholderExecution(task, occurrenceId, queued)
    if (!this.occurrenceClaims.has(occurrenceId)) return undefined
    return {
      id: occurrenceId,
      taskId: task.id,
      taskName: task.name,
      taskType: task.type,
      status: "pending",
      retryAttempt: 0,
      startedAt: new Date(),
      logs: [this.createLog("info", "This occurrence is already being started")],
    }
  }

  private async startTask(
    task: ScheduledTask,
    retryAttempt: number,
    context: ExecuteTaskContext
  ): Promise<TaskExecution> {
    if (isRetiredMaintenanceTask(task)) {
      throw new SchedulerError("RETIRED_MAINTENANCE_TASK", "Retired maintenance tasks cannot run", {
        taskId: task.id,
      })
    }
    const executionLifecycleVersion = this.lifecycleVersion
    const leadershipVersion = this.leadershipVersion
    const taskLifecycleVersion = this.getTaskLifecycleVersion(task.id)
    const executionId = context.executionId ?? nanoid()
    const { followed } = context
    const runRevision =
      followed?.execution.runRevision ??
      context.buffered?.receipt.runRevision ??
      context.runRevision ??
      nanoid()
    const admittedRevision = followed
      ? followed.definitionRevision
      : (task.definitionRevision ?? null)
    const actionTarget =
      admittedRevision === (task.definitionRevision ?? null) ? scheduledActionTarget(task) : null
    const startTime = followed?.execution.startedAt ?? new Date()
    const triggerSource = context.triggerSource ?? (retryAttempt > 0 ? "retry" : "schedule")
    // Everything this run records goes to the account database it started in,
    // or nowhere: a switch or a lock while it runs must not land its outcome,
    // its statistics or its follow-ups in the next account. The pinned facade
    // refuses the writes themselves; `atHome` is asked before every step, so a
    // run that lost its database settles nothing and says so once. Its row,
    // left `running` there, is settled `interrupted-on-restart` when that
    // account's scheduler next starts (`interruptStaleExecutions`).
    const db = context.home ?? schedulerDb.pinned()
    if (!db.isActive()) {
      throw SchedulerError.executionCancelled(task.name, "scheduler-stopped")
    }
    let leftHome = false
    const atHome = (): boolean => {
      if (leftHome) return false
      if (db.isActive()) return true
      leftHome = true
      log.warn(
        `Task ${task.name} (${executionId}): its account database closed while it ran. Its outcome is not recorded; the run is settled when that account's scheduler next starts`
      )
      return false
    }
    let releaseSwitch: (() => void) | undefined
    const holdSwitch = () => {
      releaseSwitch ??= this.holdAccountSwitch()
    }
    const attempt = {
      id: executionId,
      runRevision,
      triggerSource,
      scheduledFor: context.scheduledFor,
      ...(context.backfill && { backfillBatchId: context.backfill.batchId }),
      retryAttempt,
    }
    const skip = (reason: Pick<SettledExecutionParams, "terminalReason" | "message">) =>
      this.createSkippedExecution(task, { ...attempt, ...reason }, db)
    this.assertNotDraining(task)
    // Every run path ends here, so a placeholder for a task that moved to a
    // paired host (ADR-0224) is refused here once, whichever path asked: a
    // retry armed before the move, a workflow node, a chained follow-up. The
    // fire paths are already gated; this is the backstop, and it leaves a row
    // so the refusal is visible rather than silent.
    if (!followed && isOwnedElsewhere(task.owner)) {
      log.warn(`Not running ${task.name} here: it runs on ${task.owner.hostLabel}`)
      return skip({
        terminalReason: "owned-elsewhere",
        message: `Skipped: this task runs on ${task.owner.hostLabel}`,
      })
    }
    // A task moved here pauses while its device is out of contact (ADR-0275).
    // Read again: a start armed earlier holds the lease as it was then. A
    // person asking for this run on this host is contact enough.
    if (!followed && triggerSource !== "run-now") {
      const { contactLease } = (await db.getTask(task.id)) ?? task
      if (contactLeaseLapsed(contactLease, Date.now())) {
        log.warn(`Not running ${task.name}: its device has been out of contact too long`)
        return skip({
          terminalReason: CONTACT_LOST_TERMINAL_REASON,
          message: "Skipped: the device this task was moved from has been out of contact",
        })
      }
    }
    // An archived workspace starts no new run, whichever path asked.
    // Skipped, not failed: a failure counts toward auto-pause, and restoring
    // the workspace must be all it takes to run again.
    const archivedWorkspace =
      !followed && taskNamesWorkspace(task) ? await archivedWorkspaceOfTask(task) : null
    if (archivedWorkspace) {
      log.warn(`Not running ${task.name}: its workspace ${archivedWorkspace.id} is archived`)
      return skip({
        terminalReason: WORKSPACE_ARCHIVED_TERMINAL_REASON,
        message: archivedWorkspaceSkipMessage(archivedWorkspace),
      })
    }
    const isRetryExecution = triggerSource === "retry"
    const needsClock =
      triggerSource === "schedule" ||
      triggerSource === "catch-up" ||
      isRetryExecution ||
      (context.buffered?.start.durable === true && this.driver?.supportsLeaderElection === true)
    const ownsClock = () =>
      leadershipVersion === this.leadershipVersion && this.isTimingAuthorityFor(task)
    const finishBlocked = async (receipt: TaskExecution): Promise<TaskExecution> => {
      if (
        context.scheduledSlotClaimed &&
        !context.deferNextRunUpdate &&
        !task.nextRunAt &&
        ownsClock()
      ) {
        const restored = await db.getTask(task.id)
        if (restored?.nextRunAt && sameTaskDefinition(restored, task) && ownsClock()) {
          await this.settleQuietly(receipt, "arm the restored slot", () =>
            this.scheduleTask(restored, executionLifecycleVersion, taskLifecycleVersion)
          )
        }
      }
      if (atHome() && executionLifecycleVersion === this.lifecycleVersion)
        this.broadcastExecutionStatus(task, receipt)
      return receipt
    }
    const startConditions = {
      backfill: context.backfill?.candidate,
      causal: !!context.cause,
      deadlineAt: context.deadlineAt,
      expectedNextRunAt: context.expectedNextRunAt,
      expectedManualException: context.expectedManualException,
      requiresPending: !!context.buffered || isRetryExecution,
      overLimitApproved: context.buffered?.start.overLimitApproved,
      reserved: context.scheduledSlotClaimed,
      task,
    }
    const skipBlocked = (
      reason: BlockedStartReason,
      message = reason === "dependencies-unmet"
        ? "Waiting for the remaining dependencies"
        : "The scheduled slot is outside the catch-up window"
    ) =>
      db.skipBlockedStart(
        this.settledExecution(task, {
          ...attempt,
          status: "skipped",
          terminalReason: reason,
          message,
        }),
        {
          ...startConditions,
          isCurrent: () =>
            atHome() &&
            executionLifecycleVersion === this.lifecycleVersion &&
            taskLifecycleVersion === this.getTaskLifecycleVersion(task.id) &&
            (!needsClock || ownsClock()),
        },
        reason
      )
    const checkDependencies = async () => {
      const blocked = await skipBlocked("dependencies-unmet")
      return !blocked || blocked.terminalReason === "backfill-slot-changed"
        ? blocked
        : finishBlocked(blocked)
    }
    if (!followed && task.trigger.dependsOn?.length) {
      const blocked = await checkDependencies()
      if (blocked) return blocked
    }
    // Asked before the run takes a place, a workspace or a model, and again
    // when a start that waited in line has its turn.
    let observedCommit: string | undefined
    if (!followed && task.config.conditions?.length) {
      const { conditionState } = (await db.getTask(task.id)) ?? task
      const asked =
        !isManualTrigger(triggerSource) && triggerSource !== "backfill" && !isRetryExecution
      const check = await checkRunConditions({ ...task, conditionState }, { asked })
      observedCommit = check.observedCommit
      if (check.skip) {
        const { reason, message } = check.skip
        const blocked = await skipBlocked(reason, message)
        if (blocked) {
          await this.settleQuietly(blocked, "record the condition check", () =>
            this.recordConditionCheck(task, blocked, db)
          )
          if (!task.nextRunAt && context.scheduledSlotClaimed)
            await this.finalizeClaimedScheduledRun(task, db, blocked.terminalReason)
          return finishBlocked(blocked)
        }
      } else if (asked && conditionState?.undecided) {
        await this.settleConditionCheck(task, db)
      }
    }
    const waitForRetryCapacity = (): TaskExecution => ({
      ...this.createQueuedPlaceholderExecution(task, executionId, {
        ...context,
        executionId,
        triggerSource,
        queuedAt: new Date(),
      }),
      retryAttempt,
      originExecutionId: context.originExecutionId,
      originRunRevision: context.originRunRevision,
    })
    // Overlap policy: decide what happens when this start collides with a
    // running execution (or an active retry chain, which is a continuation of
    // the same logical run).
    const configuredOverlap = resolveOverlapPolicy(task.config)
    const overlapPolicy =
      context.backfill && configuredOverlap !== "allow" ? "skip" : configuredOverlap
    const onBoard = boardTaskOf(task) !== undefined
    const buffer = (blockedBy: "overlap" | "concurrency") =>
      this.bufferStart(task, executionId, {
        deadlineAt: context.deadlineAt,
        expectedNextRunAt: context.expectedNextRunAt,
        expectedManualException: context.expectedManualException,
        runRevision,
        overlapPolicy: overlapPolicy === "queue-one" || onBoard ? "queue-one" : "queue-all",
        triggerSource,
        retryAttempt,
        scheduledFor: context.scheduledFor,
        deferNextRunUpdate: context.deferNextRunUpdate,
        scheduledSlotClaimed: context.scheduledSlotClaimed,
        recoveryAttempts: context.recoveryAttempts,
        armedAtMs: context.armedAtMs,
        cause: context.cause,
        payloadOverride: context.payloadOverride,
        blockedBy,
        home: db,
      })
    // Bound cross-instance liveness to task timeout + 60s grace so
    // an abandoned row from a crashed peer instance cannot permanently DoS skip.
    const maxLiveAgeMs =
      Math.max(task.config.timeout || DEFAULT_EXECUTION_CONFIG.timeout, 10_000) + 60_000
    const replacing = !followed && overlapPolicy === "cancel-previous"
    const observed = replacing ? this.observeTaskRuntime(task.id) : undefined
    const readReplacement = () =>
      db.getReplacementTargets(task, maxLiveAgeMs, context.expectedNextRunAt)
    const canReplace = () =>
      atHome() &&
      executionLifecycleVersion === this.lifecycleVersion &&
      (!needsClock || ownsClock()) &&
      observed?.()
    let replacement = replacing ? await readReplacement() : undefined
    if (replacement === null || (replacing && !canReplace()))
      throw SchedulerError.executionCancelled(
        task.name,
        atHome() && executionLifecycleVersion === this.lifecycleVersion
          ? "overlap-cancelled"
          : "scheduler-stopped"
      )
    const hooks = getPluginEventHooks()
    let hasPreRunGate = !followed && hooks.hasAnyHook("onScheduledTaskBeforeRun")
    if (
      replacement &&
      hasPreRunGate &&
      !context.buffered &&
      !isRetryExecution &&
      !this.retryChains.has(task.id) &&
      (this.isTaskRunning(task.id) || replacement.targets.size > 0)
    ) {
      const previous = replacement.targets
      const allowed = await hooks.dispatchScheduledTaskBeforeRun(task.id, executionId)
      hasPreRunGate = false
      if (canReplace() && allowed && task.trigger.dependsOn?.length) {
        const blocked = await checkDependencies()
        if (blocked) return blocked
      }
      replacement = canReplace() ? await readReplacement() : null
      if (
        !replacement ||
        !canReplace() ||
        [...replacement.targets].some(
          ([id, admission]) => !previous.has(id) || previous.get(id) !== admission
        )
      ) {
        return this.settledExecution(task, {
          ...attempt,
          status: "cancelled",
          terminalReason: "overlap-cancelled",
          message: "The task or the execution to replace changed while awaiting plugin approval",
        })
      }
      if (!allowed)
        return skip({
          terminalReason: "plugin-vetoed",
          message: "A plugin denied the scheduled task before execution",
        })
      this.assertNotDraining(task)
    }
    const retryBlocked = this.retryChains.has(task.id) && !isRetryExecution
    if (
      replacement &&
      !matchesManualRunCondition(task, context.expectedManualException, replacement)
    )
      return this.settledExecution(task, {
        ...attempt,
        ...MANUAL_REVIEW_CHANGED,
        message: "The manual run needs a new review before replacing an active execution",
      })
    const targets = replacement?.targets
    const remoteLiveIds = targets
      ? [...targets.keys()].filter((id) => id !== executionId)
      : !followed && overlapPolicy !== "allow" && !this.isTaskRunning(task.id)
        ? (await db.listLiveTaskExecutionIds(task.id, maxLiveAgeMs)).filter(
            (id) => id !== executionId
          )
        : []
    if (
      context.buffered &&
      (this.queues.get(task.id)?.[0] !== context.buffered.start || (needsClock && !ownsClock()))
    )
      return context.buffered.receipt
    if (!followed && isExpiredScheduledStart(task, attempt, new Date())) {
      const blocked = await skipBlocked("catchup-window-expired")
      if (blocked) return finishBlocked(blocked)
    }
    if (
      !followed &&
      overlapPolicy !== "allow" &&
      (this.isTaskRunning(task.id) || remoteLiveIds.length > 0 || retryBlocked)
    ) {
      if (isRetryExecution) return waitForRetryCapacity()
      if (context.buffered) return context.buffered.receipt
      switch (overlapPolicy) {
        case "queue-one":
        case "queue-all": {
          return buffer("overlap")
        }
        case "cancel-previous": {
          if (retryBlocked) {
            // A pending retry timer cannot be aborted safely — treat as skip.
            log.warn(`Task ${task.name} execution skipped due to retry-chain-active`)
            return skip({
              terminalReason: "retry-chain-active",
              message: "Skipped: retry chain is still active for this task",
            })
          }
          if (startPastDeadline(task, triggerSource, context.deadlineAt))
            return skip({ terminalReason: "ended", message: "Skipped: the task has ended" })
          if (
            replacement &&
            startBudget(startConditions, triggerSource, replacement.runCount) === "exhausted"
          )
            return skip({
              terminalReason: "max-runs-reached",
              message: "Skipped: run limit reached",
            })
          if (
            replacement?.pendingCharges &&
            startBudget(
              startConditions,
              triggerSource,
              replacement.runCount + replacement.pendingCharges
            ) === "exhausted"
          )
            return skip({
              terminalReason: "overlap-skipped",
              message: "Another start is committing the last available run",
            })
          const perTask = this.runningByTask.get(task.id)
          for (const id of perTask?.keys() ?? []) {
            const admissionId = this.executionControllers.get(id)?.admissionId
            if (!admissionId || targets?.get(id) !== admissionId)
              return skip({
                terminalReason: "overlap-skipped",
                message: "An execution was not part of the replacement snapshot",
              })
          }
          const draining = this.drainingByTask.get(task.id)
          const localDisplaced = Array.from(
            new Set([...(perTask?.keys() ?? []), ...(draining ?? [])])
          )
          const freed = localDisplaced.filter((id) => !this.parkedExecutions.has(id)).length
          const projected = decideConcurrencyAdmission({
            runningCount: Math.max(this.occupiedSlots() - freed, replacement?.otherOccupied ?? 0),
            limit: this.currentConcurrencyCap(),
            overlapPolicy,
          })
          if (!projected.admit && projected.disposition === "drop")
            return skip({ terminalReason: "concurrency-blocked", message: projected.message })
          // Wait for local, draining and peer executions to release their slots before admission.
          const epoch = (this.replacementEpochs.get(task.id) ?? 0) + 1
          this.replacementEpochs.set(task.id, epoch)
          for (const runningId of localDisplaced) {
            this.executionControllers.get(runningId)?.controller.abort("overlap-cancelled")
          }
          const localSet = new Set(localDisplaced)
          const remoteDisplaced = remoteLiveIds.filter((id) => !localSet.has(id))
          for (const id of remoteDisplaced) {
            const admissionId = targets?.get(id)
            if (admissionId)
              this.requestPeerCancellation(task.id, id, {
                admissionId,
                reason: "overlap-cancelled",
              })
          }
          const localStopped = await this.awaitReleased(
            localDisplaced,
            CANCEL_PREVIOUS_EXIT_TIMEOUT_MS
          )
          const remoteStopped =
            localStopped && remoteDisplaced.length > 0
              ? await this.awaitRemoteReleased(
                  task.id,
                  remoteDisplaced,
                  CANCEL_PREVIOUS_EXIT_TIMEOUT_MS,
                  db
                )
              : localStopped
          const stopped = localStopped && remoteStopped
          if (!atHome() || executionLifecycleVersion !== this.lifecycleVersion) {
            throw SchedulerError.executionCancelled(task.name, "scheduler-stopped")
          }
          if (this.replacementEpochs.get(task.id) !== epoch) {
            // A newer start of this task arrived while this one waited. The
            // newest start is the one `cancel-previous` keeps.
            return skip({
              terminalReason: "overlap-skipped",
              message: "Skipped: a newer start replaced this one before it began (cancel-previous)",
            })
          }
          if (!stopped) {
            log.warn(
              `Task ${task.name}: the cancelled execution did not stop; not starting another`
            )
            return skip({
              terminalReason: "overlap-skipped",
              message: `Skipped: the previous execution did not stop within ${Math.round(
                CANCEL_PREVIOUS_EXIT_TIMEOUT_MS / 1000
              )}s of being cancelled (cancel-previous)`,
            })
          }
          break
        }
        case "skip":
        default: {
          const terminalReason = retryBlocked ? "retry-chain-active" : "overlap-skipped"
          log.warn(`Task ${task.name} execution skipped due to ${terminalReason}`)
          return skip({
            terminalReason,
            message:
              terminalReason === "retry-chain-active"
                ? "Skipped: retry chain is still active for this task"
                : "Skipped: concurrent execution not allowed (overlap policy: skip)",
          })
        }
      }
    }

    // Recheck actual capacity after any displaced executions have released their slots.
    // An idle host cannot be over its own ceiling, because `resolveConcurrencyLimit`
    // never answers less than 1. Checking that first keeps the settings read off
    // the overwhelmingly common path, where this fire is the only thing running.
    const runningCount = this.occupiedSlots()
    const concurrencyCap = this.currentConcurrencyCap()
    const admission = decideConcurrencyAdmission({
      runningCount,
      limit: concurrencyCap,
      overlapPolicy: onBoard ? "queue-one" : overlapPolicy,
    })
    if (!followed && !admission.admit) {
      if (isRetryExecution) return waitForRetryCapacity()
      if (context.buffered) return context.buffered.receipt
      if (onBoard && this.queues.has(task.id)) {
        // The one that waits keeps its place.
        return skip({
          terminalReason: "overlap-skipped",
          message: "Skipped: this task already waits for a free slot",
        })
      }
      if (admission.disposition === "buffer") {
        // The task asked to queue, so the fire waits for a slot rather than
        // being lost. `drainQueuedStart` is capacity-aware, and a completing
        // run on any task drains whatever is waiting.
        return buffer("concurrency")
      }
      log.warn(`Task ${task.name} start blocked: host concurrency cap (${concurrencyCap}) reached`)
      return skip({ terminalReason: "concurrency-blocked", message: admission.message })
    }

    this.assertNotDraining(task)
    const manualStart = !followed && isManualTrigger(triggerSource)
    const notifyAfterDispatch = manualStart && !context.buffered
    // Reserve the host/task slot while a bounded plugin pre-run gate is pending.
    const originExecutionId =
      context.originExecutionId ?? (retryAttempt === 0 ? executionId : undefined)
    const originRunRevision =
      context.originRunRevision ?? (retryAttempt === 0 && !followed ? runRevision : undefined)
    const execution: TaskExecution = {
      ...attempt,
      taskId: task.id,
      taskName: task.name,
      taskType: task.type,
      status: hasPreRunGate || manualStart ? "pending" : "running",
      monitorRevision: task.monitorRevision,
      ...(observedCommit ? { observedCommit } : {}),
      input: task.payload,
      ...(originExecutionId ? { originExecutionId } : {}),
      ...(originRunRevision ? { originRunRevision } : {}),
      cause: {
        rootExecutionId: context.cause?.rootExecutionId ?? originExecutionId ?? executionId,
        ancestors: [...(context.cause?.ancestors ?? []), task.id],
      },
      startedAt: startTime,
      logs: [this.createLog("info", `Starting task execution (attempt ${retryAttempt + 1})`)],
      ...(followed
        ? {
            ...followed.execution,
            runRevision: followed.execution.runRevision,
            status: "running" as const,
            logs: [
              ...followed.execution.logs,
              this.createLog(
                "info",
                `Waiting for run ${followed.runId} again after the scheduler restarted`
              ),
            ],
          }
        : {}),
    }
    if (context.armedAtMs !== undefined) {
      recordPhase(execution, "fire-delay", context.armedAtMs, startTime.getTime())
    }

    let shouldRetry = false
    let followOnDrain: PendingFollowedRun | undefined
    let registeringFollow: Promise<boolean> | undefined
    let followedRunId = followed?.runId
    let reservedRunId: string | undefined
    // Nothing more is recorded here: the next start-up waits for the followed
    // run again, or another tab recorded its end first.
    let leftToOthers = false
    const leftForNextStart = () =>
      (followedRunId !== undefined ||
        reservedRunId !== undefined ||
        registeringFollow !== undefined) &&
      controller.signal.reason === SCHEDULER_STOPPED_REASON
    // An edit or a pause calls off a start. A run that is already going is past that.
    const calledOff = () =>
      !followed && taskLifecycleVersion !== this.getTaskLifecycleVersion(task.id)

    let resumedId: string | undefined
    if (followed) {
      const id = await beginSchedulerAdmission()
      const isCurrent = () =>
        executionLifecycleVersion === this.lifecycleVersion && atHome() && ownsClock()
      try {
        const resumed = await db.updateExecution(execution, {
          resume: { runId: followed.runId, id, isCurrent },
        })
        if (!resumed || !isCurrent()) return execution
        resumedId = id
      } finally {
        if (!resumedId) finishSchedulerAdmission(id)
      }
    }

    const controller = new AbortController()
    const current = () => executionLifecycleVersion === this.lifecycleVersion && atHome()
    const canStart = () => current() && !controller.signal.aborted && !calledOff()
    const startCancellation = () =>
      controller.signal.aborted
        ? this.abortErrorFor(controller, task.config.timeout)
        : SchedulerError.executionCancelled(
            task.id,
            current() ? "user-cancelled" : "scheduler-stopped"
          )
    const assertCanStart = () => {
      if (!canStart()) throw startCancellation()
    }
    let lifecycleHooks: ReturnType<typeof getPluginLifecycleHooks> | undefined
    const dispatchSettlement = () => {
      if (!current() || execution.status === "cancelled") return
      try {
        const hooks = followed ? getPluginLifecycleHooks() : lifecycleHooks
        if (execution.status === "completed") {
          hooks?.dispatchOnScheduledTaskComplete(task.id, executionId, {
            success: true,
            output: execution.output,
          })
        } else if (execution.status === "failed") {
          hooks?.dispatchOnScheduledTaskError(
            task.id,
            executionId,
            execution.terminalReason === "needs-approval"
              ? SchedulerError.needsApproval(task.name, execution.error ?? "", execution.output)
              : new Error(execution.error || "Unknown error")
          )
        }
      } catch {
        /* plugin system may not be initialized */
      }
    }
    const control: ExecutionControl = { controller, runRevision: execution.runRevision }
    this.executionControllers.set(executionId, control)
    if (!this.staleExecutionsReconciled) {
      this.postBootExecutionIds.add(executionId)
    }
    this.trackRunning(execution)
    let executorWork: Promise<unknown> | undefined
    let executorWorkSettled = false
    const isDraining = () =>
      registeringFollow !== undefined || (executorWork !== undefined && !executorWorkSettled)
    let scriptOutput: TaskExecution["output"]
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    this.executionReleases.set(executionId, released)
    let dispatchCommitted = Boolean(followed)
    let executorInvoked = Boolean(followed)
    let sourceAtSettlement = task
    const claim: ExecutionAdmission = {
      ...startConditions,
      isCurrent: needsClock ? ownsClock : undefined,
      shouldDefer: task.type === "plugin" ? () => this.deferPluginStart(task) : undefined,
      id: resumedId ?? (await beginSchedulerAdmission()),
      limit: concurrencyCap,
      recovering:
        context.recovering ||
        (context.buffered?.start.recovering && this.driver?.supportsLeaderElection),
    }
    control.admissionId = claim.id
    let budgetReserved = context.scheduledSlotClaimed === true
    let lease: ReturnType<typeof setInterval> | undefined
    let createExecutionError: unknown
    try {
      if (!followed) {
        const options = { preDispatch: true, admission: claim }
        if (overlapPolicy === "allow") await db.createExecution(execution, options)
        else await db.createExclusiveExecution(execution, { ...options, maxLiveAgeMs })
      }
    } catch (error) {
      if (isSchedulerOverlapConflictError(error)) {
        // Admission lost to a run outside the original replacement snapshot.
        finishSchedulerAdmission(claim.id)
        this.untrackRunning(execution)
        this.executionControllers.delete(executionId)
        release()
        if (this.executionReleases.get(executionId) === released) {
          this.executionReleases.delete(executionId)
        }
        if (isRetryExecution) return waitForRetryCapacity()
        if (context.buffered) return context.buffered.receipt
        if (overlapPolicy === "queue-one" || overlapPolicy === "queue-all") {
          return buffer(error.conflict === "capacity" ? "concurrency" : "overlap")
        }
        return skip({
          terminalReason:
            error.conflict === "capacity"
              ? "concurrency-blocked"
              : error.conflict === "retry"
                ? "retry-chain-active"
                : "overlap-skipped",
          message:
            error.conflict === "capacity"
              ? "Host concurrency limit reached"
              : error.conflict === "retry"
                ? "Skipped: retry chain is still active for this task"
                : overlapPolicy === "cancel-previous"
                  ? "Skipped: another instance started this task concurrently (cancel-previous)"
                  : "Skipped: concurrent execution not allowed (overlap policy: skip)",
        })
      } else {
        createExecutionError = error
      }
    }
    if (context.buffered) this.removeBufferedStart(task.id, context.buffered.start)
    /** Turn a failed attempt into a scheduled retry, when the task has one left. */
    const retryInput = context.payloadOverride
      ? durablePayloadOverride(context.payloadOverride)
      : undefined
    const retryUnavailable = () => {
      execution.terminalReason = "retry-unavailable"
      delete execution.retryScheduledAt
    }
    const prepareRetry = (): PendingRetry | undefined => {
      if (
        !executorInvoked ||
        retryAttempt >= task.config.maxRetries ||
        taskLifecycleVersion !== this.getTaskLifecycleVersion(task.id)
      ) {
        return undefined
      }
      if (retryInput === null || followed?.finalAttempt) {
        retryUnavailable()
        execution.logs.push(this.createLog("warn", "Cannot preserve the original inputs for retry"))
        return undefined
      }
      const availableAt = new Date(Date.now() + this.calculateRetryDelay(task.config, retryAttempt))
      execution.retryScheduledAt = availableAt
      execution.terminalReason = "retry-scheduled"
      return {
        kind: "retry",
        definitionRevision: task.definitionRevision ?? null,
        executionId: nanoid(),
        runRevision: nanoid(),
        failedExecutionId: executionId,
        originExecutionId: originExecutionId ?? executionId,
        originRunRevision: execution.originRunRevision,
        ...(context.scheduledFor ? { scheduledFor: context.scheduledFor } : {}),
        attempt: retryAttempt + 1,
        availableAt,
        ...(budgetReserved ? { scheduledSlotClaimed: true } : {}),
        ...(context.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
        ...(context.cause && { cause: context.cause }),
        ...(retryInput && { payloadOverride: retryInput }),
      }
    }
    /**
     * Record the retry, or for a followed run its end and the retry in one
     * write, before anything is counted or announced, then arm the retry. False
     * when this scheduler has nothing more to record about the execution.
     */
    const recordOutcome = async (retry: PendingRetry | undefined): Promise<boolean> => {
      if (!dispatchCommitted) {
        const settled =
          (!needsClock || ownsClock()) &&
          (await db.updateExecution(execution, { admissionId: claim.id }))
        if (!settled) {
          leftToOthers = true
          return false
        }
      }
      if (followedRunId || retry) {
        const saved = await this.settleQuietly(
          execution,
          followedRunId ? "record the end of the run it followed" : "record the scheduled retry",
          async () => {
            if (followedRunId) {
              const outcome = await db.settleFollowedExecution(execution, retry, {
                admissionId: claim.id,
                draining: isDraining(),
              })
              leftToOthers = outcome === "superseded"
              if (outcome === "retry-withdrawn") {
                retryUnavailable()
                retry = undefined
              }
            } else if (retry)
              await db.addPendingStart(execution.taskId, retry, {
                execution,
                admissionId: claim.id,
              })
            return true
          }
        )
        if (leftToOthers || !atHome()) return false
        if (!saved) {
          if (retry) retryUnavailable()
          return true
        }
      }
      if (!atHome()) return false
      const scheduledRetry = retry
      if (scheduledRetry) {
        shouldRetry = true
        execution.logs.push(
          this.createLog(
            "info",
            `Scheduled retry ${scheduledRetry.attempt}/${task.config.maxRetries} for ${scheduledRetry.availableAt.toISOString()}`
          )
        )
        await this.settleQuietly(execution, "arm the scheduled retry", () =>
          this.isTimingAuthorityFor(task)
            ? this.scheduleRetry(
                task,
                scheduledRetry,
                executionLifecycleVersion,
                taskLifecycleVersion,
                db
              )
            : this.notifyTimingLeader({ taskId: task.id, retryId: scheduledRetry.executionId })
        )
      }
      return true
    }
    const releasesBudget = () => budgetReserved && manualStart && !executorInvoked
    const recordStats = () =>
      this.settleQuietly(execution, "update the task's statistics", () =>
        this.updateTaskStats(
          task,
          execution,
          releasesBudget()
            ? "release"
            : budgetReserved
              ? "reserved"
              : executorInvoked
                ? "dispatched"
                : "not-dispatched",
          db,
          claim.id
        )
      )
    let imTargetId = followed?.imTargetId
    const notifyRun = (row: ScheduledTask, event: TaskEventType) => {
      if (
        !actionTarget ||
        !matchesScheduledActionTarget(task, actionTarget) ||
        !sameTaskDefinition(row, sourceAtSettlement)
      )
        return notifyTaskEvent(row, execution, event, { imTargetId, actionTarget })
      return imTargetId === undefined
        ? notifyTaskEvent(row, execution, event)
        : notifyTaskEvent(row, execution, event, { imTargetId })
    }
    const notifyFailure = async (committed: ScheduledTask | null | undefined) => {
      if (!committed || !current() || shouldRetry || execution.status !== "failed") return
      const autoPaused = committed.lastTerminalReason === "auto-paused"
      if (!autoPaused && !committed.notification.onError) return
      const event = autoPaused
        ? "auto-paused"
        : execution.terminalReason === "needs-approval"
          ? "needs-approval"
          : "error"
      await this.settleQuietly(execution, "send the failure notification", () =>
        notifyRun(committed, event)
      )
    }
    try {
      if (createExecutionError !== undefined) {
        leftToOthers = true
        if (
          createExecutionError instanceof Error &&
          createExecutionError.name === "SchedulerManualReviewChanged"
        )
          return { ...execution, ...MANUAL_REVIEW_CHANGED }
        if (
          createExecutionError instanceof Error &&
          createExecutionError.name === "BackfillSlotChanged"
        ) {
          return { ...execution, status: "skipped", terminalReason: "backfill-slot-changed" }
        }
        if (
          createExecutionError instanceof Error &&
          (createExecutionError.name === "ConstraintError" ||
            createExecutionError.name === "SchedulerStartWithdrawn")
        ) {
          const existing = await db.getExecution(executionId)
          if (existing?.taskId === task.id) return existing
          execution.status = "cancelled"
          execution.terminalReason = "user-cancelled"
          return execution
        }
        throw createExecutionError
      }
      const renewal = renewExecutionAdmission(db, executionId, claim.id)
      lease = renewal.lease
      const allowed =
        !hasPreRunGate ||
        (canStart() && (await hooks.dispatchScheduledTaskBeforeRun(task.id, executionId)))
      if (leftForNextStart()) {
        leftToOthers = true
        return execution
      }
      const stale = !canStart()
      if (!allowed || stale) {
        execution.status = stale ? "cancelled" : "skipped"
        execution.terminalReason = stale
          ? this.getTerminalReasonFromError(startCancellation())
          : "plugin-vetoed"
        execution.completedAt = new Date()
        execution.duration = execution.completedAt.getTime() - startTime.getTime()
        execution.logs.push(
          this.createLog(
            "info",
            stale
              ? "Task changed or was cancelled while plugin approval was pending"
              : "A plugin denied the scheduled task before execution"
          )
        )
        return execution
      }
      if (!manualStart) execution.status = "running"
      if (hasPreRunGate) {
        const approved = await db.updateExecution(execution, {
          preDispatch: true,
          admissionId: claim.id,
        })
        if (!approved) {
          leftToOthers = true
          if (!current()) return execution
          return (await db.getExecution(executionId, { expectedTaskId: task.id })) ?? execution
        }
        assertCanStart()
      }
      if (needsClock && !followed && !ownsClock()) {
        leftToOthers = true
        return execution
      }
      if (!manualStart) this.broadcastExecutionStatus(task, execution)

      if (
        !followed &&
        task.notification.channels?.includes("im") &&
        !task.notification.imTarget?.conversationKey?.trim() &&
        canStart()
      ) {
        imTargetId = await resolveImTargetId(task)
      }
      const announce =
        !followed &&
        task.notification.onStart &&
        canStart() &&
        (await db.claimStartNotification(executionId, claim))
      if (
        announce &&
        !notifyAfterDispatch &&
        canStart() &&
        !startPastDeadline(task, triggerSource, context.deadlineAt) &&
        !isExpiredScheduledStart(task, execution, new Date())
      )
        await notifyRun(task, "start")

      log.info(`Executing task: ${task.name} (execution: ${executionId})`)

      // Get executor. Subsystems register their executors from their own boot
      // chunk, so shortly after scheduler start a persisted task can come due
      // before its executor exists — wait (bounded) instead of failing.
      let executor = executors.get(task.type)
      const executorLoadStartedAt = Date.now()
      const executorWasRegistered = executor !== undefined
      // A type with a declared owner is loaded rather than waited for: the boot
      // that registers it may never run in this context (`executor-owners.ts`).
      if (!executor && hasTaskExecutorOwner(task.type)) {
        try {
          await loadTaskExecutorOwner(task.type)
        } catch (error) {
          execution.logs.push(
            this.createLog(
              "warn",
              `Loading the executor for "${task.type}" failed: ${
                error instanceof Error ? error.message : String(error)
              }`
            )
          )
        }
        executor = executors.get(task.type)
      }
      if (!executor) {
        const graceRemaining = this.startedAtMs + EXECUTOR_REGISTRATION_GRACE_MS - Date.now()
        if (graceRemaining > 0 && !isDeprecatedTaskType(task.type)) {
          execution.logs.push(
            this.createLog(
              "info",
              `No executor registered for "${task.type}" yet — waiting up to ${Math.ceil(graceRemaining / 1000)}s for boot registration`
            )
          )
          await waitForTaskExecutor(task.type, graceRemaining, controller.signal)
          executor = executors.get(task.type)
        }
      }
      // Only a lookup that had to load or wait is a phase worth showing; an
      // executor already registered costs a map read.
      if (!executorWasRegistered) {
        recordPhase(execution, "executor-load", executorLoadStartedAt, Date.now())
      }
      if (!executor) {
        throw SchedulerError.executorNotFound(task.type)
      }

      // Central host gate (ADR-0128 §1). Executors are supposed to call
      // `assertTaskTypeSupportedOnHost` themselves, but a type that declares a
      // requirement in `TASK_TYPE_HOST_REQUIREMENTS` and whose executor forgets
      // used to fail with a bare Error indistinguishable from a bug — `plan`,
      // `agent-team`, `background-command` and `monitor` all did. Checking here
      // too means the structured `unsupported-on-host` row cannot be skipped by
      // a future executor, and costs one table lookup per fire.
      const refusedByHost = assertTaskTypeSupportedOnHost(task.type)
      const workflowNotification =
        task.type === "workflow" && !followed && !refusedByHost && atHome()
          ? await captureFollowedNotification(task, imTargetId)
          : undefined

      // Commit the dispatch boundary right before invoking the executor so a
      // crash anywhere above (plugin gate, start notification, executor chunk
      // load, or boot-registration wait) leaves the claimed slot recoverable
      // instead of permanently cancelled without ever running (#12).
      if (!refusedByHost && !followed) {
        assertCanStart()
        execution.status = "running"
        const dispatch = await db.markExecutionDispatched(execution, claim)
        if (dispatch === "deferred") {
          leftToOthers = true
          execution.status = "pending"
          return execution
        }
        if (dispatch === "superseded") {
          leftToOthers = true
          return (await db.getExecution(executionId)) ?? execution
        }
        if (typeof dispatch === "object") {
          leftToOthers = true
          return finishBlocked(dispatch.blocked)
        }
        if (dispatch === "manual-review-changed") {
          Object.assign(execution, MANUAL_REVIEW_CHANGED, { completedAt: new Date() })
          return execution
        }
        if (dispatch === "withdrawn" || dispatch === "exhausted") {
          execution.status = dispatch === "withdrawn" ? "cancelled" : "skipped"
          execution.terminalReason =
            dispatch === "exhausted" ? "max-runs-reached" : "user-cancelled"
          execution.completedAt = new Date()
          return execution
        }
        dispatchCommitted = true
        budgetReserved ||= dispatch === "reserved"
        if (manualStart && canStart()) this.broadcastExecutionStatus(task, execution)
        if (context.onAccepted && canStart()) context.onAccepted(execution)
        if (announce && notifyAfterDispatch && canStart()) {
          await this.settleQuietly(execution, "send the start notification", () =>
            notifyRun(task, "start")
          )
          if (execution.delivery && current()) {
            const saved = await this.settleQuietly(execution, "record the start notification", () =>
              db.updateExecution(execution, { admissionId: claim.id })
            )
            if (saved === false) {
              leftToOthers = true
              return (await db.getExecution(executionId, { expectedTaskId: task.id })) ?? execution
            }
          }
        }
      }

      const manualAdmission =
        manualStart && !refusedByHost
          ? { ...claim, isCurrent: () => canStart() && (!needsClock || ownsClock()) }
          : undefined
      if (manualAdmission && ((announce && notifyAfterDispatch) || context.onAccepted)) {
        assertCanStart()
        if (!(await db.confirmManualStart(executionId, manualAdmission, "announce"))) {
          throw startCancellation()
        }
      }

      // Dispatch plugin hook for task start
      if (!followed) {
        assertCanStart()
        try {
          const started = getPluginLifecycleHooks()
          started.dispatchOnScheduledTaskStart(task.id, executionId)
          lifecycleHooks = started
        } catch {
          /* plugin system may not be initialized */
        }
      }

      const registerFollow = async (runId: string) => {
        const start: PendingFollowedRun = {
          kind: "follow",
          runRevision,
          definitionRevision: admittedRevision,
          executionId,
          runId,
          triggerSource,
          startedAt: startTime,
          attempt: retryAttempt,
          ...(originExecutionId ? { originExecutionId } : {}),
          ...(originRunRevision ? { originRunRevision } : {}),
          ...(context.scheduledFor ? { scheduledFor: context.scheduledFor } : {}),
          ...(budgetReserved ? { scheduledSlotClaimed: true } : {}),
          ...(context.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
          ...(context.cause && { cause: context.cause }),
          ...(retryInput && { payloadOverride: retryInput }),
          ...(retryInput === null && { finalAttempt: true }),
        }
        if (task.type === "workflow") followOnDrain = start
        const notification =
          workflowNotification ?? (await captureFollowedNotification(task, imTargetId))
        if (controller.signal.aborted && !leftForNextStart()) return false
        await db.addPendingStart(
          task.id,
          { ...start, notification },
          { execution, admissionId: claim.id }
        )
        return true
      }
      provideFollowedRunHost(controller.signal, {
        get runId() {
          return followedRunId ?? reservedRunId
        },
        ...(workflowNotification && {
          reserve: async (runId: string) => {
            if (!(await registerFollow(runId))) {
              throw SchedulerError.executionCancelled(task.id, controller.signal.reason)
            }
            reservedRunId = runId
          },
        }),
        follow: async (runId) => {
          if (followed) return followed.runId === runId
          if (reservedRunId === runId) {
            followedRunId = runId
            return true
          }
          try {
            registeringFollow = registerFollow(runId)
            if (!(await registeringFollow)) return false
            followedRunId = runId
            return true
          } catch (error) {
            log.warn(`Task ${task.name}: could not record the run ${runId} it waits for:`, {
              error: String(error),
            })
            return false
          } finally {
            registeringFollow = undefined
          }
        },
        park: () => this.parkExecution(executionId, controller.signal, renewal.refresh),
      })

      if (manualAdmission && budgetReserved) {
        assertCanStart()
        if (!(await db.confirmManualStart(executionId, manualAdmission, "invoke"))) {
          throw startCancellation()
        }
      }

      // Execute with timeout (controller is shared with cancel-previous aborts)
      const result: TaskExecutorResult =
        refusedByHost ??
        (await this.executeWithTimeout(
          (signal) => {
            if (!current() || calledOff()) throw startCancellation()
            executorInvoked = true
            const work = executor(task, execution, signal)
            executorWork = work
            void work.then(
              (answer) => {
                if (task.type === "script") scriptOutput = answer.output
                executorWorkSettled = true
              },
              () => {
                executorWorkSettled = true
              }
            )
            return work
          },
          task.config.timeout,
          controller,
          !!followed && !leftForNextStart()
        ))

      // An executor that honours its abort signal answers with a failure once
      // it has stopped. That failure is the cancellation (or the timeout), not
      // a fault of its own: settled as one, so a run displaced by
      // `cancel-previous` or cancelled by the user is never retried. A run that
      // finished its work anyway still reports what it did.
      if (!result.success && controller.signal.aborted) {
        throw this.abortErrorFor(controller, task.config.timeout)
      }
      // The executor has answered; from here the run records what it did.
      holdSwitch()

      // Update execution
      execution.status = result.success
        ? "completed"
        : result.terminalReason === "user-cancelled"
          ? "cancelled"
          : "failed"
      execution.output = result.output
      if (result.acceptance) execution.acceptance = result.acceptance
      if (result.delivery)
        execution.delivery = mergeDeliverySummary(execution.delivery, result.delivery)
      const errorMessage =
        result.error ||
        (execution.status === "cancelled"
          ? SchedulerError.executionCancelled(task.name, "user-cancelled").message
          : "Executor returned unsuccessful result")
      execution.error = result.success ? undefined : errorMessage
      execution.completedAt = new Date()
      execution.duration = execution.completedAt.getTime() - startTime.getTime()
      execution.terminalReason =
        result.terminalReason ?? (result.success ? "completed" : "executor-failure")
      // An unattended turn that stopped at a permission wall. Not a crash: it
      // is waiting on a person, and a retry would replay the same turn into
      // the same wall. It still settles `failed` (the work was not done), but
      // it is announced, handed to plugins and retried differently below.
      const needsApproval =
        execution.status === "failed" && execution.terminalReason === "needs-approval"
      if (execution.status === "cancelled") {
        execution.logs.push(this.createLog("warn", errorMessage))
      } else if (needsApproval) {
        execution.logs.push(this.createLog("warn", `Task needs approval: ${execution.error}`))
      } else if (execution.status === "failed") {
        execution.logs.push(this.createLog("error", `Task failed: ${execution.error}`))
      } else {
        execution.logs.push(this.createLog("info", "Task completed successfully"))
      }

      if (!atHome()) return execution

      const retryable =
        execution.status === "failed" &&
        result.retryable !== false &&
        isRetryableTerminalReason(result.terminalReason)
      if (execution.status === "failed" && retryAttempt < task.config.maxRetries && !retryable) {
        execution.logs.push(
          this.createLog(
            "info",
            result.retryable === false
              ? "Not retrying: this work must not be done a second time"
              : `Not retrying: a "${execution.terminalReason}" run would end the same way again`
          )
        )
      }

      // Decide the retry BEFORE the stats write, as the thrown-error path does:
      // `updateTaskStats` counts a failure toward `consecutiveFailures` (and
      // auto-pause) only when it does not see `retry-scheduled`, so a retried
      // attempt must carry that reason by the time the stats are written.
      if (!(await recordOutcome(retryable ? prepareRetry() : undefined))) return execution

      // The executor has answered. Everything from here records that answer,
      // and a failure to record it must never reach the `catch` below: that
      // path is for a run that did not finish, and it retries, which would run
      // an executor that already succeeded (or already failed and scheduled
      // its retry) a second time.
      const settlement = await recordStats()
      if (!current()) return execution
      if (settlement?.stoppedSource) sourceAtSettlement = settlement.task
      const notificationTask = settlement?.task
      if (result.success && notificationTask?.notification.onComplete) {
        const committed = notificationTask
        if (settlement?.shouldNotify === false) {
          const nowMs = Date.now()
          execution.delivery = mergeDeliverySummary(execution.delivery, {
            status: "skipped",
            eventType: "complete",
            updatedAt: nowMs,
            channels: [
              {
                channel: "none",
                status: "skipped",
                eventType: "complete",
                attempts: 0,
                attemptedAt: nowMs,
                reason: "unchanged",
              },
            ],
          })
          execution.logs.push(
            this.createLog("info", "Completion notification suppressed: output unchanged")
          )
        } else {
          await this.settleQuietly(execution, "send the completion notification", () =>
            notifyRun(committed, "complete")
          )
        }
      } else {
        await notifyFailure(notificationTask)
      }
      if (!atHome()) return execution

      log.info(
        `Task ${task.name} ${needsApproval ? "needs approval" : execution.status} in ${execution.duration}ms`
      )
    } catch (error) {
      if (leftForNextStart() || leftToOthers) {
        leftToOthers = true
        if (createExecutionError !== undefined) throw createExecutionError
        return execution
      }
      const errorMessage = error instanceof Error ? error.message : String(error)
      const isCancelled = error instanceof SchedulerError && error.code === "EXECUTION_CANCELLED"

      execution.status = isCancelled ? "cancelled" : "failed"
      execution.error = errorMessage
      execution.completedAt = new Date()
      execution.duration = execution.completedAt.getTime() - startTime.getTime()
      execution.terminalReason = this.getTerminalReasonFromError(error)
      execution.logs.push(
        isCancelled
          ? this.createLog("warn", errorMessage)
          : this.createLog("error", `Execution error: ${errorMessage}`)
      )
      holdSwitch()

      if (isCancelled) log.info(`Task ${task.name} cancelled: ${errorMessage}`)
      else log.error(`Task ${task.name} failed with error:`, error)
      if (!atHome()) return execution

      // Handle retry with exponential backoff + jitter.
      // Timeouts, overlap-cancellations, and non-retryable terminal reasons
      // (such as uncertain downstream delivery) are terminal — never retried.
      const isTimeout = error instanceof SchedulerError && error.code === "EXECUTION_TIMEOUT"
      const retryable =
        !isTimeout && !isCancelled && isRetryableTerminalReason(execution.terminalReason)
      if (!(await recordOutcome(retryable ? prepareRetry() : undefined))) return execution

      if (!atHome()) return execution
      const notificationTask = await recordStats()
      if (notificationTask?.stoppedSource) sourceAtSettlement = notificationTask.task
      await notifyFailure(notificationTask?.task)
    } finally {
      holdSwitch()
      try {
        const timing = summarizePhases(execution.phases)
        if (timing) execution.logs.push(this.createLog("info", `Timing: ${timing}`))
        this.untrackRunning(execution)
        this.executionControllers.delete(executionId)
        // Released when the executor itself has returned too, which for one that
        // ignored its abort signal is later than now. Keep it in `drainingByTask`
        // until it exits so a fresh trigger cannot overlap still-running work.
        if (scriptOutput) execution.output = scriptOutput
        const stillDraining = isDraining()
        if (stillDraining) {
          this.trackDraining(task.id, executionId)
        }
        const persisted = (async () => {
          if (leftToOthers || !atHome()) return false
          return db.updateExecution(execution, {
            admissionId: claim.id,
            draining: stillDraining,
            followOnDrain: stillDraining ? followOnDrain : undefined,
          })
        })().catch((error) => {
          log.error(`Could not record the outcome of ${task.name} (${executionId}):`, error)
          return false
        })
        void Promise.allSettled([executorWork, persisted, registeringFollow]).then(
          async ([, outcome]) => {
            if (lease) clearInterval(lease)
            const recorded = outcome.status === "fulfilled" && outcome.value
            if ((stillDraining || !recorded) && atHome() && !leftToOthers) {
              await db
                .releaseDrainingExecution(executionId, claim.id, scriptOutput)
                .catch((error) => log.warn("Could not release scheduler execution", error))
              if (recorded && executionLifecycleVersion === this.lifecycleVersion)
                this.broadcastExecutionStatus(task, execution)
            }
            if (stillDraining) this.untrackDraining(task.id, executionId)
            finishSchedulerAdmission(claim.id)
            release()
            if (this.executionReleases.get(executionId) === released) {
              this.executionReleases.delete(executionId)
            }
            if (stillDraining && executionLifecycleVersion === this.lifecycleVersion && atHome()) {
              this.drainQueuedStart()
            }
          }
        )
        const recorded = await persisted
        if (current() && recorded) {
          dispatchSettlement()
          if (current()) this.broadcastExecutionStatus(task, execution)
        }
        if (current() && (!recorded || shouldRetry)) this.drainQueuedStart()
        if (current() && recorded && !shouldRetry) {
          const latest = await this.settleQuietly(
            execution,
            "check the settled task definition",
            () => db.getTask(task.id)
          )
          const publish = latest && sameTaskDefinition(latest, sourceAtSettlement) && current()
          // The settle chokepoint: the row is committed, retries are excluded,
          // and every task type and every terminal status passes through here.
          if (execution.acceptance === "pending") {
            // They may have decided before this row was there to say it waits.
            void this.settleAcceptance(executionId).catch((error) =>
              log.error("Could not read the verdict on a run:", error)
            )
          } else if (publish) {
            this.announceOutcome(task, execution, db, executionLifecycleVersion)
          }

          try {
            if (task.trigger.type === "once" && isDeferredFire(task, execution)) {
              await this.keepDeferredOneTimeTask(
                task,
                db,
                executionLifecycleVersion,
                taskLifecycleVersion
              )
            } else if (context.scheduledSlotClaimed) {
              if (publish) await this.finalizeClaimedScheduledRun(task, db)
            } else {
              const referenceDate = execution.scheduledFor ?? execution.startedAt
              await this.updateNextRunTime(
                task,
                {
                  fromDate: referenceDate,
                  intervalBase: referenceDate,
                  preserveCursor: context.deferNextRunUpdate,
                  releasedBudget: releasesBudget(),
                },
                db,
                executionLifecycleVersion,
                taskLifecycleVersion
              )
            }
          } catch (error) {
            // The minute sweep re-reads the row and arms whatever is due.
            log.error(`Could not advance the schedule of ${task.name} after a run:`, error)
          }

          // Drain one buffered start (queue-one / queue-all). A retry chain is a
          // continuation of the same logical run, so draining waits for it.
          if (current()) this.drainQueuedStart()
        }
      } finally {
        releaseSwitch?.()
      }
    }

    return execution
  }

  private drainFor(task: ScheduledTask): TaskDrain | undefined {
    const stop = this.stoppingTasks.get(task.id)
    return stop && sameTaskDefinition(stop.task, task) ? stop : undefined
  }

  private assertNotDraining(task: ScheduledTask): void {
    const stop = this.drainFor(task)
    if (stop) throw SchedulerError.executionCancelled(task.name, stop.reason)
  }

  private releaseDrain(stop: TaskDrain): void {
    const id = stop.task.id
    if (this.stoppingTasks.get(id) === stop) this.stoppingTasks.delete(id)
  }

  private async drainTaskExecutions(stop: TaskDrain, timeoutMs: number): Promise<boolean> {
    const { task, reason } = stop
    this.assertNotDraining(task)
    this.stoppingTasks.set(task.id, stop)
    this.unscheduleTask(task.id)
    const running = [...(this.runningByTask.get(task.id)?.keys() ?? [])]
    const active = [...running, ...(this.drainingByTask.get(task.id) ?? [])]
    for (const id of running) this.executionControllers.get(id)?.controller.abort(reason)
    if (!(await this.awaitReleased(active, timeoutMs))) {
      throw new Error(`scheduled_task_still_running: task ${task.id} did not stop in time`)
    }
    return active.length > 0
  }

  private async rearmAfterFailedDrain(
    home: SchedulerDatabase,
    taskId: string,
    version: number,
    taskVersion: number
  ): Promise<void> {
    // A concurrent pause, transfer or account switch takes precedence over recovery.
    const latest = home.isActive() ? await home.getTask(taskId) : null
    if (latest && home.isActive() && this.takesRunsHere(latest)) {
      await this.scheduleTask(latest, version, taskVersion)
    }
  }

  /**
   * Wait until each execution has stopped (see `executionReleases`), for at
   * most `timeoutMs`. True when all of them stopped in time.
   */
  private async awaitReleased(executionIds: string[], timeoutMs: number): Promise<boolean> {
    const pending = executionIds
      .map((id) => this.executionReleases.get(id))
      .filter((release): release is Promise<void> => release !== undefined)
    if (pending.length === 0) return true
    let timer: ReturnType<typeof setTimeout> | null = null
    const timedOut = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs)
      unrefTimer(timer)
    })
    try {
      return await Promise.race([Promise.all(pending).then(() => true as const), timedOut])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * Run one step of recording a settled run, keeping its failure out of the
   * run's own outcome. The failure is logged and noted on the execution so the
   * run history says what did not get recorded.
   */
  private async settleQuietly<T>(
    execution: TaskExecution,
    what: string,
    step: () => Promise<T>
  ): Promise<T | undefined> {
    try {
      return await step()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.error(`Task ${execution.taskName}: could not ${what}:`, error)
      execution.logs.push(this.createLog("warn", `Could not ${what}: ${message}`))
      return undefined
    }
  }

  /**
   * Hold account switches and locks while a run records its outcome.
   *
   * Registered as a pending account write (`lib/accounts/pending-write-flush.ts`):
   * a switch or a lock first waits for every registered writer, within one
   * budget they share, so a run that answered just before it records its
   * outcome in its own account instead of losing it. Only the recording is
   * waited for, never the executor: a run still working when the switch comes
   * is settled by its account's next start-up (`interruptStaleExecutions`).
   * Returns the release, called once the run has recorded all it will.
   */
  private holdAccountSwitch(): () => void {
    let release!: () => void
    const recorded = new Promise<void>((resolve) => {
      release = resolve
    })
    const unregister = registerPendingAccountWriteFlusher((signal) =>
      // Past the budget the switch goes ahead without this run, whose pinned
      // database then refuses whatever it still tries to write.
      unlessAborted(recorded, signal).catch(() => undefined)
    )
    return () => {
      unregister()
      release()
    }
  }

  private async scheduleRetry(
    task: ScheduledTask,
    retry: PendingRetry,
    lifecycleVersion: number,
    taskLifecycleVersion: number,
    home: SchedulerDatabase
  ): Promise<void> {
    if (
      !home.isActive() ||
      lifecycleVersion !== this.lifecycleVersion ||
      taskLifecycleVersion !== this.getTaskLifecycleVersion(task.id) ||
      !this.isTimingAuthorityFor(task)
    )
      return
    const entries = this.retryChains.get(task.id) ?? new Map<string, RetryStart>()
    if (entries.has(retry.executionId)) return
    entries.set(retry.executionId, {
      retry,
      home,
      lifecycleVersion,
      taskLifecycleVersion,
      state: "waiting",
    })
    this.retryChains.set(task.id, entries)
    await this.armNextRetry(task.id)
  }

  private async armNextRetry(taskId: string): Promise<void> {
    const entries = this.retryChains.get(taskId)
    const upcoming =
      entries &&
      [...entries.values()]
        .filter((entry) => entry.state === "waiting")
        .sort((a, b) => a.retry.availableAt.getTime() - b.retry.availableAt.getTime())[0]
    if (this.armedRetries.get(taskId) === upcoming) return
    this.disarmRetry(taskId)
    if (!upcoming) return
    const fireAtMs = upcoming.retry.availableAt.getTime()
    this.armedRetries.set(taskId, upcoming)
    this.retryTimers.arm(taskId, fireAtMs)
    if (!this.driverReady || !this.driver) return
    try {
      await this.driver.arm(RETRY_PREFIX + taskId, fireAtMs)
    } catch (error) {
      log.warn(`Timing driver could not arm retry for ${taskId}; falling back to timer`, { error })
    }
  }

  private async handleRetryDue(taskId: string, firedAtMs: number, version: number): Promise<void> {
    if (version !== this.lifecycleVersion) return
    const start = this.armedRetries.get(taskId)
    if (!start || start.retry.availableAt.getTime() !== firedAtMs) return
    this.disarmRetry(taskId)
    start.state = "releasing"
    await this.armNextRetry(taskId)
    await this.executionReleases.get(start.retry.failedExecutionId)
    if (this.retryChains.get(taskId)?.get(start.retry.executionId) !== start) return
    start.state = "ready"
    this.drainQueuedStart()
  }

  private finishPendingRetry(taskId: string, executionId: string): void {
    const entries = this.retryChains.get(taskId)
    if (!entries?.delete(executionId)) return
    if (!entries.size) this.retryChains.delete(taskId)
    void this.armNextRetry(taskId)
    this.drainQueuedStart()
  }

  private async dispatchRetry(taskId: string, start: RetryStart): Promise<"deferred" | void> {
    const { retry, home, lifecycleVersion, taskLifecycleVersion } = start
    const active = () =>
      home.isActive() &&
      lifecycleVersion === this.lifecycleVersion &&
      taskLifecycleVersion === this.getTaskLifecycleVersion(taskId) &&
      this.retryChains.get(taskId)?.get(retry.executionId) === start
    start.state = "dispatching"
    try {
      const task = await home.getTask(taskId)
      if (!active() || !task || !this.isTimingAuthorityFor(task)) return
      if (this.deferPluginStart(task)) {
        start.state = "ready"
        return "deferred"
      }
      if (
        task.status !== "active" ||
        isPastEndAt(task, new Date()) ||
        (retry.definitionRevision !== undefined &&
          retry.definitionRevision !== (task.definitionRevision ?? null))
      ) {
        const ended = isPastEndAt(task, new Date())
        await home.cancelPendingRetry(
          taskId,
          retry.executionId,
          ended ? "ended" : "user-cancelled",
          retry.runRevision ?? null
        )
        if (ended) await this.expireTask(task, "ended", home)
        return
      }
      const result = await this.executeTask(
        withPayloadOverride(task, retry.payloadOverride),
        retry.attempt,
        {
          home,
          triggerSource: "retry",
          scheduledFor: retry.scheduledFor ?? retry.availableAt,
          originExecutionId: retry.originExecutionId ?? retry.failedExecutionId,
          originRunRevision: retry.originRunRevision,
          deferNextRunUpdate: retry.deferNextRunUpdate,
          scheduledSlotClaimed: retry.scheduledSlotClaimed,
          armedAtMs: retry.availableAt.getTime(),
          executionId: retry.executionId,
          runRevision: retry.runRevision,
          cause: retry.cause,
          payloadOverride: retry.payloadOverride,
        }
      )
      if (result.status === "pending" && active()) {
        start.state = "ready"
        return
      }
    } catch (error) {
      if (active()) {
        this.pendingStartsRecovered = false
        log.error(`Could not dispatch retry ${retry.executionId}`, error)
      }
    } finally {
      if (
        start.state === "dispatching" &&
        this.retryChains.get(taskId)?.get(retry.executionId) === start
      ) {
        this.finishPendingRetry(taskId, retry.executionId)
      }
    }
  }

  private getTaskLifecycleVersion(taskId: string): number {
    return this.taskLifecycleVersions.get(taskId) ?? 0
  }

  private invalidateTaskLifecycle(taskId: string): void {
    this.taskLifecycleVersions.set(taskId, this.getTaskLifecycleVersion(taskId) + 1)
  }

  private dropQueuedStarts(taskId: string): void {
    this.queues.delete(taskId)
  }

  private retireSupersededStarts(task: Pick<ScheduledTask, "id" | "definitionRevision">): void {
    const queue = this.queues.get(task.id)
    if (queue?.length && queue[0].definitionRevision !== (task.definitionRevision ?? null))
      this.dropQueuedStarts(task.id)
    const entries = this.retryChains.get(task.id)
    if (!entries) return
    for (const { retry } of entries.values()) {
      if (
        retry.definitionRevision !== undefined &&
        retry.definitionRevision !== (task.definitionRevision ?? null)
      ) {
        this.finishPendingRetry(task.id, retry.executionId)
      }
    }
  }

  private clearTaskRetries(taskId: string): void {
    this.disarmRetry(taskId)
    this.retryChains.delete(taskId)
  }

  /**
   * Put a start into the task's buffer instead of running it now.
   *
   * Shared by the two things that can hold a start back: the task's own overlap
   * policy (this task is already running) and the host's execution cap (someone
   * else is). They differ only in why, so they share the queue, the overflow
   * rule and the placeholder, and diverge on the terminal reason written for a
   * start the buffer could not take. Keeping them on one implementation is the
   * point. Two buffers would be two answers to "what is waiting to run".
   */
  private async bufferStart(
    task: ScheduledTask,
    executionId: string,
    options: ManualRunCondition & {
      runRevision: string
      deadlineAt?: Date
      expectedNextRunAt?: string | null
      recoveryAttempts?: number
      overlapPolicy: "queue-one" | "queue-all"
      triggerSource: TaskExecutionTriggerSource
      retryAttempt: number
      scheduledFor?: Date
      deferNextRunUpdate?: boolean
      scheduledSlotClaimed?: boolean
      armedAtMs?: number
      cause?: TaskCause
      payloadOverride?: Record<string, unknown>
      blockedBy: "overlap" | "concurrency"
      home?: SchedulerDatabase
    }
  ): Promise<TaskExecution> {
    const { overlapPolicy, triggerSource, retryAttempt, blockedBy } = options
    const db = options.home ?? schedulerDb.pinned()
    if (!db.isActive()) {
      throw SchedulerError.executionCancelled(task.name, "scheduler-stopped")
    }
    // A start the buffer cannot take is reported under the reason it was held
    // for, so run history separates "this task was busy" from "the host was".
    const overflowReason: TaskExecutionTerminalReason =
      blockedBy === "concurrency" ? "concurrency-blocked" : "overlap-skipped"
    const queue = this.queues.get(task.id) ?? []
    const queuedStart: QueuedStart = {
      overLimitApproved: options.expectedManualException?.limit,
      deadlineAt: options.deadlineAt,
      runRevision: options.runRevision,
      definitionRevision: task.definitionRevision ?? null,
      triggerSource,
      scheduledFor: options.scheduledFor,
      deferNextRunUpdate: options.deferNextRunUpdate,
      scheduledSlotClaimed: options.scheduledSlotClaimed,
      recoveryAttempts: options.recoveryAttempts,
      ...(options.armedAtMs !== undefined ? { armedAtMs: options.armedAtMs } : {}),
      executionId,
      queuedAt: new Date(),
      agentTaskId: boardTaskOf(task),
      ...(options.cause && { cause: options.cause }),
      ...(options.payloadOverride ? { payloadOverride: options.payloadOverride } : {}),
      home: db,
    }

    queue.push(queuedStart)
    this.queues.set(task.id, queue)
    const limit = Math.max(
      1,
      task.config.maxQueueSize ?? DEFAULT_EXECUTION_CONFIG.maxQueueSize ?? 10
    )
    const decide = (waiting: TaskExecution[]) => {
      if (overlapPolicy === "queue-one")
        return waiting.map((previous) =>
          this.settledExecution(task, {
            id: previous.id,
            runRevision: previous.runRevision,
            status: "skipped",
            triggerSource: previous.triggerSource ?? triggerSource,
            scheduledFor: previous.scheduledFor,
            terminalReason: "overlap-skipped",
            message: "Skipped: displaced by a newer buffered start (queue-one)",
          })
        )
      if (waiting.length < limit) return []
      return [
        this.settledExecution(task, {
          id: executionId,
          runRevision: queuedStart.runRevision,
          status: "skipped",
          triggerSource,
          scheduledFor: options.scheduledFor,
          terminalReason: overflowReason,
          message: `Skipped: start buffer full (queue-all, max ${limit})`,
          retryAttempt,
        }),
      ]
    }
    queuedStart.persisted = this.persistBufferedStart(task, queuedStart, db, {
      decide,
      expectedNextRunAt: options.expectedNextRunAt,
      expectedManualException: options.expectedManualException,
    })
    try {
      return await queuedStart.persisted
    } catch (error) {
      this.removeBufferedStart(task.id, queuedStart)
      throw error
    }
  }

  private removeBufferedStart(taskId: string, start: QueuedStart) {
    const queue = this.queues.get(taskId)
    if (!queue) return
    const index = queue.indexOf(start)
    if (index >= 0) queue.splice(index, 1)
    if (!queue.length) this.queues.delete(taskId)
  }

  private async persistBufferedStart(
    task: ScheduledTask,
    queued: QueuedStart,
    db: SchedulerDatabase,
    options: BufferedStartOptions
  ): Promise<TaskExecution> {
    const { executionId } = queued
    const placeholder = this.createQueuedPlaceholderExecution(task, executionId, queued)
    const pending = queued.scheduledSlotClaimed
      ? undefined
      : (buildPendingQueuedStart({
          task,
          overLimitApproved: queued.overLimitApproved,
          runRevision: queued.runRevision,
          executionId,
          triggerSource: queued.triggerSource,
          queuedAt: placeholder.startedAt,
          deadlineAt: queued.deadlineAt,
          scheduledFor: queued.scheduledFor,
          deferNextRunUpdate: queued.deferNextRunUpdate,
          cause: queued.cause,
          payloadOverride: queued.payloadOverride,
        }) ?? undefined)
    queued.durable = !!pending
    const skipped = await db.recordBufferedStart(placeholder, pending, task, options)
    if (!skipped || !db.isActive()) {
      this.removeBufferedStart(task.id, queued)
      return {
        ...placeholder,
        ...(!skipped && options.expectedManualException !== undefined
          ? MANUAL_REVIEW_CHANGED
          : { status: "cancelled" as const, terminalReason: "user-cancelled" }),
        completedAt: new Date(),
      }
    }
    for (const receipt of skipped) {
      const displaced = this.queues.get(task.id)?.find((entry) => entry.executionId === receipt.id)
      if (displaced) this.removeBufferedStart(task.id, displaced)
      this.broadcastExecutionStatus(task, receipt)
      if (receipt.id === executionId) {
        if (queued.scheduledSlotClaimed && !task.nextRunAt)
          await this.finalizeClaimedScheduledRun(task, db, receipt.terminalReason)
        return receipt
      }
    }
    if (
      pending &&
      this.driver?.supportsLeaderElection &&
      !(this.driver as LeaderAwareTimingDriver).isLeader()
    ) {
      this.removeBufferedStart(task.id, queued)
      try {
        await this.notifyTimingLeader({ taskId: task.id, queued: true })
      } catch (error) {
        log.warn("The timing leader will recover the persisted queue on its next sweep", {
          error: String(error),
        })
      }
    }
    return placeholder
  }

  private drainQueuedStart(): void {
    void this.drainOneBufferedStart().catch((err) => {
      log.error("Error draining a buffered start after a slot came free:", err)
    })
  }

  /** Leave the head in place until admission commits. Capacity and overlap are shared across pages. */
  private async drainOneBufferedStart(): Promise<void> {
    if (!this.queues.size && !this.retryChains.size) return

    if (this.occupiedSlots() >= this.currentConcurrencyCap()) return

    // Slots that starts ahead of the next one are about to take.
    let promised = 0
    for (const { taskId } of await this.startsInTurn()) {
      if (this.isTaskRunning(taskId)) continue
      const retries = this.retryChains.get(taskId)
      if (retries) {
        const next = [...retries.values()].find((start) => start.state === "ready")
        if (!next) continue
        if ((await this.dispatchRetry(taskId, next)) === "deferred") continue
        return
      }
      const next = this.queues.get(taskId)?.[0]
      if (!next) continue
      if (next.claiming) {
        next.drainRequested = true
        if (!this.executionControllers.has(next.executionId)) promised += 1
        if (this.occupiedSlots() + promised >= this.currentConcurrencyCap()) return
        continue
      }
      next.claiming = true
      next.drainRequested = false
      let waiting = false
      const version = this.lifecycleVersion
      const db = next.home ?? schedulerDb.pinned()
      try {
        if (!db.isActive()) continue
        if (next.persisted && (await next.persisted).status !== "pending") continue
        if (this.queues.get(taskId)?.[0] !== next) continue
        const latest = await db.getTask(taskId)
        if (version !== this.lifecycleVersion || !db.isActive()) return
        if (!latest || !canRunQueuedStart(latest, next)) continue
        const current = await db.getExecution(next.executionId, {
          includePendingStarts: true,
          expectedTaskId: taskId,
        })
        if (!db.isActive() || version !== this.lifecycleVersion) return
        if (this.queues.get(taskId)?.[0] !== next) continue
        if (
          !current ||
          current.taskId !== taskId ||
          (next.runRevision !== undefined && next.runRevision !== current.runRevision) ||
          (current.status !== "pending" && !(next.recovering && current.status === "running"))
        )
          continue
        if (
          this.isTaskRunning(taskId) ||
          this.retryChains.has(taskId) ||
          this.deferPluginStart(latest)
        ) {
          waiting = true
          continue
        }
        const result = await this.executeTask(
          withPayloadOverride(latest, next.payloadOverride),
          0,
          {
            buffered: { start: next, receipt: current },
            deadlineAt: next.deadlineAt,
            triggerSource: next.triggerSource,
            scheduledFor: next.scheduledFor,
            deferNextRunUpdate: next.deferNextRunUpdate,
            scheduledSlotClaimed: next.scheduledSlotClaimed,
            armedAtMs: next.armedAtMs,
            executionId: next.executionId,
            cause: next.cause,
            payloadOverride: next.payloadOverride,
            home: db,
          }
        )
        waiting = result === current
        if (!waiting) return
      } catch (error) {
        if (next.scheduledSlotClaimed && version === this.lifecycleVersion && db.isActive())
          this.deferInterruptedSlot(
            taskId,
            next.executionId,
            next.runRevision,
            next.recoveryAttempts
          )
        throw error
      } finally {
        next.claiming = false
        let again = next.drainRequested
        if (!waiting && this.queues.get(taskId)?.[0] === next) {
          this.removeBufferedStart(taskId, next)
          again ||= this.queues.has(taskId)
        }
        if (again) this.drainQueuedStart()
      }
    }
  }

  /** The tasks with a start that waits, in the order they get the free slot. */
  private async startsInTurn(): Promise<{ taskId: string }[]> {
    const waiting: { taskId: string; since: number; agentTaskId?: string }[] = []
    for (const [taskId, [head]] of this.queues) {
      // A retry chain goes on before anything new of the same task starts.
      if (head && !this.retryChains.has(taskId))
        waiting.push({ taskId, since: head.queuedAt.getTime(), agentTaskId: head.agentTaskId })
    }
    for (const [taskId, starts] of this.retryChains) {
      const ready = [...starts.values()].find((start) => start.state === "ready")
      if (ready) waiting.push({ taskId, since: ready.retry.availableAt.getTime() })
    }
    if (waiting.length < 2) return waiting
    const board = waiting.flatMap(({ agentTaskId }) => (agentTaskId ? [agentTaskId] : []))
    const priorities = board.length ? await getAgentTaskPriorities(board) : undefined
    return orderWaitingStarts(
      waiting.map((start) => ({
        ...start,
        priority: start.agentTaskId ? priorities?.get(start.agentTaskId) : undefined,
      })),
      Date.now()
    )
  }

  /**
   * The pending execution a buffered start is answered with. `persistBufferedStart`
   * writes it as the start's placeholder row; the run (or the row of a start
   * dropped before it ran) replaces it under the same id.
   */
  private createQueuedPlaceholderExecution(
    task: ScheduledTask,
    executionId: string,
    queued: QueuedStart
  ): TaskExecution {
    return {
      id: executionId,
      runRevision: queued.runRevision,
      taskId: task.id,
      taskName: task.name,
      taskType: task.type,
      status: "pending",
      retryAttempt: 0,
      triggerSource: queued.triggerSource,
      scheduledFor: queued.scheduledFor,
      startedAt: queued.queuedAt,
      logs: [
        this.createLog(
          "info",
          "Start buffered by overlap policy; it will run when the current execution finishes"
        ),
      ],
    }
  }

  /**
   * Execute a function with timeout using AbortController. The controller may
   * be externally owned (per-execution) so the `cancel-previous` overlap
   * policy can abort a running execution; the abort reason distinguishes a
   * timeout from an overlap cancellation.
   */
  private async executeWithTimeout<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number,
    controller: AbortController = new AbortController(),
    resuming = false
  ): Promise<T> {
    // Pausable: an unattended turn parked on a person holds it (ADR-0224).
    const clock = startExecutionClock(controller, timeoutMs)
    const abortError = () => this.abortErrorFor(controller, timeoutMs)

    try {
      if (controller.signal.aborted && !resuming) {
        throw abortError()
      }
      const result = await Promise.race([
        new Promise<never>((_resolve, reject) => {
          const stop = () => reject(abortError())
          if (controller.signal.aborted) stop()
          else controller.signal.addEventListener("abort", stop, { once: true })
        }),
        fn(controller.signal),
      ])
      return result
    } finally {
      clock.clear()
    }
  }

  /** The error an aborted execution settles with, named after why it was aborted. */
  private abortErrorFor(controller: AbortController, timeoutMs: number): SchedulerError {
    const reason = controller.signal.reason
    switch (reason) {
      case "overlap-cancelled":
      case "scheduler-stopped":
      case "task-deleted":
      case "owned-elsewhere":
      case "user-cancelled":
        return SchedulerError.executionCancelled("task", reason)
      default:
        return SchedulerError.executionTimeout("task", timeoutMs)
    }
  }

  /**
   * Update task statistics after execution
   */
  private async updateTaskStats(
    task: ScheduledTask,
    execution: TaskExecution,
    budget: "reserved" | "release" | "dispatched" | "not-dispatched" = "dispatched",
    db: SchedulerDatabase = schedulerDb,
    statsAdmissionId?: string
  ): Promise<{ task: ScheduledTask; shouldNotify: boolean; stoppedSource: boolean } | null> {
    // Counted against the row as it is at write time, inside one transaction:
    // two runs settling together both count, a later slot's reservation is
    // never rolled back, and a status somebody else set (a pause, an expiry)
    // is never overwritten. Deletion is terminal: no row, nothing written.
    let autoPaused = false
    let conditionStopped = false
    let sameDefinition = false
    let shouldNotify = true
    const updatedTask = await db.mutateTask(
      task.id,
      (current) => {
        if (current.createdAt.getTime() !== task.createdAt.getTime()) return null
        if (budget === "release") return { runCount: current.runCount - 1 }
        if (current.monitorRevision !== execution.monitorRevision) return null
        sameDefinition = sameTaskDefinition(current, task)
        autoPaused = false
        const updates: Partial<ScheduledTask> = {
          lastRunAt: execution.startedAt,
          lastTerminalReason: execution.terminalReason,
          lastTerminalAt: execution.completedAt ?? new Date(),
          updatedAt: new Date(),
        }
        // Scheduled slots reserve their run budget inside `claimTaskSlot` before
        // execution. Completion and retry attempts must not consume it again.
        if (isDeferredFire(current, execution)) {
          // The run that delivers it is the one that counts, and must find room.
          if (budget === "reserved") updates.runCount = Math.max(0, current.runCount - 1)
          return updates
        }
        if (budget === "dispatched" && execution.retryAttempt === 0)
          updates.runCount = current.runCount + 1
        // Work that waits to be accepted has been done on these commits too.
        if (
          execution.observedCommit &&
          (execution.status === "completed" || awaitsAcceptance(execution))
        )
          updates.conditionState = {
            ...current.conditionState,
            seenCommit: execution.observedCommit,
          }
        if (execution.status === "completed") {
          updates.successCount = current.successCount + 1
          updates.lastError = undefined
          updates.consecutiveFailures = 0
          if (current.notification.notifyOnlyOnChange || current.config.stopCondition) {
            const outcome = evaluateMonitorOutcome({
              task: current,
              output: execution.output,
              now: execution.completedAt,
            })
            updates.monitorState = outcome.nextMonitorState
            shouldNotify = outcome.shouldNotify
            if (outcome.stopTriggered && current.status === "active") {
              conditionStopped = true
              updates.status = "paused"
              updates.nextRunAt = undefined
              updates.lastTerminalReason = "condition-met"
            }
          }
        } else if (awaitsAcceptance(execution)) {
          // The work is done and waits for the person to accept it. Counted as a
          // failure, a few unread results would pause the task for being broken.
          updates.lastError = undefined
          updates.consecutiveFailures = 0
        } else if (execution.status === "failed") {
          updates.failureCount = current.failureCount + 1
          updates.lastError = execution.error
          // A retry chain counts as ONE logical failure: only the terminal attempt
          // (no further retry scheduled) increments the consecutive counter.
          if (execution.terminalReason !== "retry-scheduled") {
            const consecutive = (current.consecutiveFailures ?? 0) + 1
            updates.consecutiveFailures = consecutive
            const threshold = current.config.pauseAfterConsecutiveFailures
            // Only an active task auto-pauses; one the user paused or that
            // expired meanwhile keeps the status it has.
            if (
              current.status === "active" &&
              typeof threshold === "number" &&
              threshold > 0 &&
              consecutive >= threshold
            ) {
              autoPaused = true
              updates.status = "paused"
              updates.lastTerminalReason = "auto-paused"
              updates.nextRunAt = undefined
            }
          }
        }
        if ((conditionStopped || autoPaused) && current.promotion) {
          updates.promotion = { ...current.promotion, desiredEnabled: false }
        }
        return updates
      },
      {
        statsExecutionId: execution.id,
        statsAdmissionId,
        ...(budget === "release" && { refundManualChargeFor: task }),
      }
    )
    if (!updatedTask || !db.isActive()) return null
    if (autoPaused || conditionStopped) {
      this.invalidateTaskLifecycle(task.id)
      this.unscheduleTask(task.id)
      this.clearTaskRetries(task.id)
      this.dropQueuedStarts(task.id)
      if (conditionStopped)
        execution.logs.push(
          this.createLog("info", "Stop condition satisfied; task paused automatically")
        )
      else
        log.warn(
          `Task ${task.name} auto-paused after ${updatedTask.consecutiveFailures} consecutive failures`
        )
      if (updatedTask.promotion) await this.syncPromotedOsTaskEnabled(updatedTask, false, db)
    }
    const initial = task.notification
    const current = updatedTask.notification
    const channels = initial.channels?.filter((channel) => {
      if (
        initial.channels?.includes("none") ||
        !current.channels?.includes(channel) ||
        current.channels.includes("none")
      )
        return false
      if (channel === "im")
        return initial.imTarget?.conversationKey === current.imTarget?.conversationKey
      if (channel === "webhook") return initial.webhookUrl === current.webhookUrl
      return true
    })
    const notification = {
      ...current,
      channels,
      onComplete: initial.onComplete && current.onComplete,
      onError: initial.onError && current.onError,
    }
    return {
      task: { ...updatedTask, name: task.name, notification },
      shouldNotify,
      stoppedSource: sameDefinition && (autoPaused || conditionStopped),
    }
  }

  /**
   * Update the next run time for a task and reschedule
   */
  private async updateNextRunTime(
    task: ScheduledTask,
    options: {
      fromDate?: Date
      intervalBase?: Date
      preserveCursor?: boolean
      releasedBudget?: boolean
    } = {},
    db: SchedulerDatabase,
    expectedVersion?: number,
    expectedTaskVersion?: number
  ): Promise<void> {
    const isCurrent = this.observeTaskLifecycle(task.id, db, expectedVersion, expectedTaskVersion)
    // Re-fetch the latest row: `task` may be a pre-execution snapshot.
    const latest = await db.getTask(task.id)
    if (!latest || !isCurrent() || !sameTaskDefinition(latest, task)) return

    // Lifecycle bounds: a task that just consumed its maxRuns budget (or whose
    // endAt passed) expires instead of re-arming.
    if (
      latest.status === "active" &&
      (scheduleHasEnded(latest, new Date()) || isAtMaxRuns(latest))
    ) {
      await this.expireTask(latest, isAtMaxRuns(latest) ? "max-runs-reached" : "ended", db)
      return
    }

    if (options.preserveCursor) {
      if (isSpentOnce(latest)) {
        await this.finalizeClaimedScheduledRun(task, db)
      } else if (
        options.releasedBudget &&
        latest.nextRunAt &&
        !this.armedTaskIds.has(task.id) &&
        (latest.trigger.type !== "once" || this.withinAlarmRecovery(latest))
      ) {
        await this.scheduleTask(latest, expectedVersion, expectedTaskVersion)
      }
      return
    }

    // Only the cursor (or a one-shot's expiry) is written, and only while the
    // task is still active: a task paused while this run settled stays paused,
    // and `resumeTask` computes its next slot when it is resumed.
    const written = await db.mutateTask(task.id, (current) => {
      if (!isCurrent() || current.status !== "active" || !sameTaskDefinition(current, task))
        return null
      const nextRunAt = this.calculateNextRunTime(current, options)
      if (nextRunAt) return { nextRunAt }
      if (current.trigger.type === "once" || current.trigger.type === "interval")
        return { status: "expired", nextRunAt: undefined }
      return null
    })
    if (written?.status === "active" && written.nextRunAt && isCurrent()) {
      await this.scheduleTask(written, expectedVersion, expectedTaskVersion)
    }
  }

  /**
   * A normal due event advances nextRunAt before execution through the DB
   * claim transaction. Completion must therefore only enforce terminal
   * lifecycle rules; recalculating from the old slot could move a task
   * backwards after a later overlapping slot has already been claimed.
   */
  private async finalizeClaimedScheduledRun(
    task: ScheduledTask,
    db: SchedulerDatabase = schedulerDb.pinned(),
    reason?: ScheduledTask["lastTerminalReason"]
  ): Promise<void> {
    const isCurrent = this.observeTaskLifecycle(task.id, db)
    const latest = await db.getTask(task.id)
    if (!isCurrent() || latest?.status !== "active" || !sameTaskDefinition(latest, task)) return
    const consumedLastSlot = (row: ScheduledTask) =>
      row.trigger.type === "once"
        ? !row.nextRunAt && row.trigger.runAt?.getTime() === task.trigger.runAt?.getTime()
        : row.trigger.type === "interval" && !row.nextRunAt && !isAtMaxRuns(row)
    if (consumedLastSlot(latest)) {
      const terminal = reason ?? (latest.trigger.type === "interval" ? "ended" : undefined)
      // An executor may have re-armed its one-shot subscription while running.
      // Completing the claimed old slot must not expire that new slot. Decided
      // again inside the write, so a pause or a re-arm that lands after the
      // read above is not overwritten.
      const expired = await db.mutateTask(
        task.id,
        (current) =>
          isCurrent() &&
          current.status === "active" &&
          sameTaskDefinition(current, task) &&
          consumedLastSlot(current)
            ? {
                status: "expired",
                nextRunAt: undefined,
                ...(terminal && { lastTerminalReason: terminal, lastTerminalAt: new Date() }),
              }
            : null,
        { afterReservations: true }
      )
      if (expired?.promotion && isCurrent())
        await this.syncPromotedOsTaskEnabled(expired, false, db)
      return
    }
    if (scheduleHasEnded(latest, new Date()) || isAtMaxRuns(latest)) {
      await this.expireTask(latest, isAtMaxRuns(latest) ? "max-runs-reached" : "ended", db)
    }
  }

  /**
   * A one-shot whose executor kept its work for later: the slot is spent but
   * the task is not, so it stays active for the run that delivers it, or until
   * its deadline.
   */
  private async keepDeferredOneTimeTask(
    task: ScheduledTask,
    db: SchedulerDatabase,
    expectedVersion?: number,
    expectedTaskVersion?: number
  ): Promise<void> {
    const isCurrent = this.observeTaskLifecycle(task.id, db, expectedVersion, expectedTaskVersion)
    const latest = await db.getTask(task.id)
    if (!isCurrent() || latest?.status !== "active" || !sameTaskDefinition(latest, task)) return
    if (isPastEndAt(latest, new Date())) await this.expireTask(latest, "ended", db)
    else if (latest.endAt) {
      await this.scheduleTask(latest, expectedVersion, expectedTaskVersion)
    }
  }

  /**
   * Compute the regular slot following `scheduledFor`, restoring the recurring
   * cadence cleanly when `scheduledFor` was a one-shot `nextRunOverride`.
   */
  private computeNextAfterSlot(
    task: ScheduledTask,
    scheduledFor: Date,
    through?: Date
  ): Date | undefined {
    const override = task.trigger.nextRunOverride
    if (override?.runAt.getTime() === scheduledFor.getTime())
      return nextAfterOverride(task, override, through ?? scheduledFor)
    return this.getNextRunAfter(task.trigger, through ?? scheduledFor, through && scheduledFor)
  }

  /**
   * Calculate the next run time for a task
   */
  private calculateNextRunTime(
    task: ScheduledTask,
    options: { fromDate?: Date; intervalBase?: Date } = {}
  ): Date | undefined {
    return calculateNextRunTime(task, options)
  }

  private getNextRunAfter(
    trigger: TaskTrigger,
    reference: Date,
    scheduleAnchor?: Date
  ): Date | undefined {
    return skipExcludedDates(trigger, getRawNextRunAfter(trigger, reference, scheduleAnchor))
  }

  private skipExcludedDates(trigger: TaskTrigger, candidate: Date | undefined): Date | undefined {
    return skipExcludedDates(trigger, candidate)
  }

  /**
   * Calculate retry delay using exponential backoff with jitter
   * Formula: min(baseDelay * 2^attempt + random_jitter, maxDelay)
   */
  private calculateRetryDelay(config: TaskExecutionConfig, attempt: number): number {
    return taskRetryDelay(config, attempt, this.rng)
  }

  /**
   * Create a log entry
   */
  private createLog(
    level: TaskExecutionLog["level"],
    message: string,
    data?: unknown
  ): TaskExecutionLog {
    return {
      id: nanoid(),
      timestamp: new Date(),
      level,
      message,
      data,
    }
  }

  /**
   * Wait until peer-instance executions sharing the same account database leave
   * live (`running` / non-queued `pending`) state, for at most `timeoutMs`.
   */
  private async awaitRemoteReleased(
    taskId: string,
    remoteIds: string[],
    timeoutMs: number,
    db: SchedulerDatabase
  ): Promise<boolean> {
    if (remoteIds.length === 0) return true
    const watched = new Set(remoteIds)
    const deadline = Date.now() + timeoutMs
    while (true) {
      if (!db.isActive()) return false
      const live = await db.listLiveTaskExecutionIds(taskId).catch((error) => {
        log.warn("Could not confirm the previous execution stopped", error)
        return null
      })
      if (!live) return false
      if (!live.some((id) => watched.has(id))) return true
      const remaining = deadline - Date.now()
      if (remaining <= 0) return false
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(50, remaining))
        unrefTimer(timer)
      })
    }
  }

  private getTerminalReasonFromError(error: unknown): string {
    if (isDeliveryUncertainError(error)) {
      return "delivery-uncertain"
    }
    if (error instanceof SchedulerError && error.code === "EXECUTION_TIMEOUT") {
      return "execution-timeout"
    }
    if (error instanceof SchedulerError && error.code === "EXECUTION_CANCELLED") {
      if (error.details?.reason === "scheduler-stopped") return "scheduler-stopped"
      if (error.details?.reason === "task-deleted") return "task-deleted"
      if (error.details?.reason === "owned-elsewhere") return "owned-elsewhere"
      if (error.details?.reason === "user-cancelled") return "user-cancelled"
      return "overlap-cancelled"
    }
    if (error instanceof SchedulerError && error.code === "EXECUTOR_NOT_FOUND") {
      return "executor-not-found"
    }
    return "execution-error"
  }

  private createSkippedExecution(
    task: ScheduledTask,
    params: Omit<SettledExecutionParams, "status">,
    db: SchedulerDatabase = schedulerDb
  ): Promise<TaskExecution> {
    return this.createSettledExecution(task, { ...params, status: "skipped" }, db)
  }

  /** A check that gave an answer starts the count of unreadable ones again. */
  private settleConditionCheck(task: ScheduledTask, db: SchedulerDatabase) {
    return db.mutateTask(task.id, ({ conditionState }) =>
      conditionState?.undecided ? { conditionState: omitUndecided(conditionState) } : null
    )
  }

  /**
   * Count the starts in a row whose conditions could not be read, and tell the
   * person once the count shows it is not a passing fault.
   */
  private async recordConditionCheck(
    task: ScheduledTask,
    receipt: TaskExecution,
    db: SchedulerDatabase
  ): Promise<void> {
    if (
      receipt.terminalReason !== "condition-unknown" &&
      receipt.terminalReason !== "condition-timeout"
    ) {
      await this.settleConditionCheck(task, db)
      return
    }
    const updated = await db.mutateTask(task.id, (current) => ({
      conditionState: {
        ...current.conditionState,
        undecided: (current.conditionState?.undecided ?? 0) + 1,
      },
    }))
    if (updated?.conditionState?.undecided === UNDECIDED_CHECKS_BEFORE_NOTICE && db.isActive())
      await notifyTaskEvent(updated, receipt, "conditions-unreadable")
  }

  /**
   * Write a row for something that ended without an execution of its own.
   *
   * Task statistics are deliberately untouched: none of these ran the
   * executor, so counting them as runs would move the success rate for
   * something the task never did.
   */
  private async createSettledExecution(
    task: ScheduledTask,
    params: SettledExecutionParams,
    db: SchedulerDatabase = schedulerDb
  ): Promise<TaskExecution> {
    const receipt = this.settledExecution(task, params)
    await db.createExecution(receipt, { expectedTask: task })
    return this.finishSettledExecution(task, receipt, db)
  }

  private async finishSettledExecution(
    task: ScheduledTask,
    receipt: TaskExecution,
    db: SchedulerDatabase
  ): Promise<TaskExecution> {
    if (
      task.status === "active" &&
      !task.nextRunAt &&
      (receipt.triggerSource === "schedule" ||
        receipt.triggerSource === "catch-up" ||
        receipt.triggerSource === "retry" ||
        (isManualTrigger(receipt.triggerSource) &&
          (isAtMaxRuns(task) ||
            (isSpentOnce(task) &&
              task.runCount > 0 &&
              task.lastTerminalReason !== "wakeup-deferred"))))
    ) {
      await this.finalizeClaimedScheduledRun(task, db, receipt.terminalReason)
    }
    if (db.isActive()) this.broadcastExecutionStatus(task, receipt)
    return receipt
  }

  private settledExecution(task: ScheduledTask, params: SettledExecutionParams): TaskExecution {
    const now = new Date()
    return {
      id: params.id ?? nanoid(),
      runRevision: params.runRevision,
      taskId: task.id,
      taskName: task.name,
      taskType: task.type,
      status: params.status,
      retryAttempt: params.retryAttempt ?? 0,
      triggerSource: params.triggerSource,
      scheduledFor: params.scheduledFor,
      ...(params.backfillBatchId && { backfillBatchId: params.backfillBatchId }),
      terminalReason: params.terminalReason,
      startedAt: now,
      completedAt: now,
      duration: 0,
      logs: [this.createLog("info", params.message)],
    }
  }

  /**
   * Read what a person decided about the work a run did (ADR-0288 §9), and tell
   * what follows the run, once. Work sent back for another attempt has not
   * ended, so nothing hears of it: that attempt is a run of its own. False
   * while nobody decided, and when the run was not waiting for anybody.
   */
  async settleAcceptance(executionId: string): Promise<boolean> {
    const home = schedulerDb.pinned()
    const version = this.lifecycleVersion
    const current = () => home.isActive() && version === this.lifecycleVersion
    const decision = await this.decisionOn(await home.getExecution(executionId))
    if (!decision || !current()) return false
    const execution = await home.settleAcceptance(
      executionId,
      decision === "success" ? "accepted" : "rejected"
    )
    if (!execution) return false
    const task = current() ? await home.getTask(execution.taskId) : undefined
    if (!task || !current()) return true
    this.broadcastExecutionStatus(task, execution)
    if (decision !== "rework") {
      this.announceOutcome(
        task,
        // The run did its work. What follows hears how that work was received.
        decision === "success"
          ? execution
          : {
              ...execution,
              status: decision === "failure" ? "failed" : "cancelled",
              terminalReason: "result-rejected",
            },
        home,
        version
      )
    }
    return true
  }

  /** What a person decided about a run's work, where that is kept: on the board task or the goal. */
  private async decisionOn(
    execution: TaskExecution | null
  ): Promise<TaskEventOutcome | "rework" | undefined> {
    if (execution?.acceptance !== "pending") return undefined
    const goalId = execution.output?.goalId
    if (typeof goalId === "string") {
      const { getGoal } = await import("@/lib/db/goals")
      const goal = await getGoal(goalId)
      // Sent back with changes, it goes on, and may ask again.
      return goal && isTerminalGoalStatus(goal.status) ? goalOutcome(goal.status) : undefined
    }
    const verdict = await getExecutionVerdict(execution.id)
    if (!verdict) return undefined
    if (verdict.outcome === "rework") return "rework"
    return verdict.outcome === "accepted" ? "success" : "failure"
  }

  /** Settle the runs whose verdict was given while no scheduler was there to hear it. */
  async settleAcceptances(): Promise<void> {
    for (const executionId of await schedulerDb.pinned().listRunsAwaitingAcceptance()) {
      await this.settleAcceptance(executionId)
    }
  }

  /** Tell everything that follows a run how it ended: events, linked tasks and workflows. */
  private announceOutcome(
    task: ScheduledTask,
    execution: TaskExecution,
    home: SchedulerDatabase,
    version: number
  ): void {
    const cause = execution.cause ?? {
      rootExecutionId: execution.originExecutionId ?? execution.id,
      ancestors: [task.id],
    }
    const outcome = EXECUTION_OUTCOMES[execution.status]
    if (outcome) this.emitCompletion(task, execution, outcome, cause)
    if (outcome === "success" || outcome === "failure") {
      void this.triggerDependentTasks(task, outcome, cause, home, version).catch((error) =>
        log.error("Failed to trigger dependent tasks:", error)
      )
    }
    // `trigger.scheduler.taskCompleted`. The events cannot stand in for it:
    // they collapse the task type into a hard-coded subset.
    void import("./task-completion-linkage")
      .then(({ dispatchScheduledTaskSettled }) =>
        home.isActive() && this.lifecycleVersion === version
          ? dispatchScheduledTaskSettled(task, execution)
          : undefined
      )
      .catch((err) => {
        log.warn?.("Failed to fan a settled task out to workflows:", err)
      })
  }

  /**
   * A goal, a Squad and a plan announce their own end, with this chain, since
   * they can go on after the run that started them. The scheduler announces the
   * task, and the kinds of work nobody else does.
   */
  private emitCompletion(
    task: ScheduledTask,
    execution: TaskExecution,
    outcome: TaskEventOutcome,
    cause: TaskCause
  ): void {
    const data = {
      taskId: task.id,
      taskName: task.name,
      executionId: execution.id,
      rootExecutionId: cause.rootExecutionId,
      outcome,
      ...(execution.output !== undefined ? { output: execution.output } : {}),
    }
    const failed = (error: unknown) => log.error("Failed to emit post-execution event:", error)
    void emitSchedulerEvent(TASK_COMPLETED_EVENT, data, task.id, cause.ancestors).catch(failed)
    const type = `${task.type}:completed` as const
    if (
      type === "workflow:completed" ||
      type === "agent:completed" ||
      type === "backup:completed"
    ) {
      void emitSchedulerEvent(type, data, task.type, cause.ancestors).catch(failed)
    }
  }

  private async triggerDependentTasks(
    source: ScheduledTask,
    outcome: "success" | "failure",
    cause: TaskCause,
    home: SchedulerDatabase,
    version: number
  ): Promise<void> {
    const targets = new Map<string, ScheduledTask>()
    const current = () => home.isActive() && this.lifecycleVersion === version
    if (outcome === "success") {
      for (const task of await home.getTasksByStatus("active")) {
        if (task.trigger.dependsOn?.includes(source.id)) targets.set(task.id, task)
      }
    }
    const forward = outcome === "success" ? source.onSuccessTaskIds : source.onFailureTaskIds
    for (const id of forward ?? []) {
      if (!current()) return
      if (targets.has(id) || cause.ancestors.includes(id)) continue
      const task = await home.getTask(id)
      if (task?.status === "active") targets.set(id, task)
    }
    for (const task of targets.values()) {
      if (!current()) return
      if (cause.ancestors.includes(task.id) || isOwnedElsewhere(task.owner)) continue
      if (
        !forward?.includes(task.id) &&
        task.trigger.dependsOn?.length &&
        !(await home.hasFreshDependencies(task))
      )
        continue
      if (!current()) return
      void this.executeTask(task, 0, {
        triggerSource: "dependency",
        cause,
        home,
        deferNextRunUpdate: true,
      }).catch((error) => log.error(`Error executing dependent task ${task.name}:`, error))
    }
  }

  /**
   * Trigger an event-based task
   */
  async triggerEventTask(
    eventType: string,
    eventSource?: string,
    payload?: Record<string, unknown>,
    lineage?: readonly string[]
  ): Promise<void> {
    const cause =
      lineage && typeof payload?.rootExecutionId === "string"
        ? { rootExecutionId: payload.rootExecutionId, ancestors: lineage }
        : undefined
    await this.fireEventTasks(eventType, eventSource, payload, { cause })
  }

  /**
   * `triggerEventTask` with a scope and a count: fire only the matching active
   * event tasks `options.filter` accepts, and answer how many were started.
   *
   * A separate method rather than a new return value on `triggerEventTask`,
   * because that one is also the `scheduled_task_emit_event` RPC, whose output
   * shape is declared as `null` to the companion contract. The plugin
   * scheduler API's `emitEvent` uses the filter to fire a plugin's OWN tasks
   * only, through exactly the same deadline, `maxRuns`, fire-gate and payload
   * rules every other event obeys.
   *
   * "Fired" counts the starts handed to the executor path, including ones the
   * task's overlap policy then buffers or skips: those are recorded as rows
   * of their own. A task the filter rejects, an event source that does not
   * match, an expired bound and a gate refusal are not counted.
   */
  async fireEventTasks(
    eventType: string,
    eventSource?: string,
    payload?: Record<string, unknown>,
    options: { filter?: (task: ScheduledTask) => boolean; cause?: TaskCause } = {}
  ): Promise<number> {
    if (this.suspended) return 0
    const home = schedulerDb.pinned()
    const version = this.lifecycleVersion
    const eventTasks = await home.getActiveEventTasks(eventType)
    const outcome = completionOutcomeOf(eventType, payload)
    const matchesEvent = (task: ScheduledTask) =>
      task.trigger.type === "event" &&
      task.trigger.eventType === eventType &&
      (outcome === undefined || (task.trigger.outcomes ?? ["success"]).includes(outcome)) &&
      (!task.trigger.eventSource || task.trigger.eventSource === eventSource)
    let fired = 0

    for (const task of eventTasks) {
      if (options.cause?.ancestors.includes(task.id)) continue
      if (!home.isActive() || version !== this.lifecycleVersion) break
      if (options.filter && !options.filter(task)) continue
      if (this.deferPluginStart(task)) continue
      if (matchesEvent(task)) {
        if (isOwnedElsewhere(task.owner)) {
          const placeholder = await home.getTask(task.id)
          if (!home.isActive() || version !== this.lifecycleVersion) break
          if (
            placeholder &&
            sameTaskDefinition(placeholder, task) &&
            isOwnedElsewhere(placeholder.owner) &&
            matchesEvent(placeholder)
          ) {
            await this.createSkippedExecution(
              placeholder,
              {
                id: nanoid(),
                triggerSource: "event",
                terminalReason: "owned-elsewhere",
                message: "This task runs on another host",
                retryAttempt: 0,
              },
              home
            )
          }
          continue
        }
        // The deadline timer may not have run (another host held the timing
        // authority, the app was closed across it): an event is never the one
        // that fires a task past its bounds.
        if (isPastEndAt(task, new Date()) || isAtMaxRuns(task)) {
          await this.expireTask(task, isAtMaxRuns(task) ? "max-runs-reached" : "ended", home)
          continue
        }
        const event = {
          type: eventType,
          ...(eventSource !== undefined ? { source: eventSource } : {}),
          ...(payload !== undefined ? { data: payload } : {}),
        }
        const isCurrent = this.observeTaskLifecycle(task.id, home, version)
        const verdict = await this.askEventFireGate(task, event, isCurrent)
        if (!verdict.fire) {
          log.debug(`Event ${eventType} did not fire task ${task.name}: ${verdict.reason}`)
          continue
        }
        if (!isCurrent()) continue
        const current = await home.getTask(task.id)
        if (
          !isCurrent() ||
          !current ||
          current.status !== "active" ||
          isOwnedElsewhere(current.owner) ||
          !sameTaskDefinition(current, task) ||
          !matchesEvent(current) ||
          this.deferPluginStart(current) ||
          isPastEndAt(current, new Date()) ||
          isAtMaxRuns(current)
        )
          continue
        log.info(`Event ${eventType} triggered task: ${task.name}`)

        // Merge event payload with task payload
        const eventOverride: Record<string, unknown> = {
          event,
          ...(verdict.payload ?? {}),
        }
        const taskWithPayload = withPayloadOverride(current, eventOverride)

        fired += 1
        this.executeTask(taskWithPayload, 0, {
          triggerSource: "event",
          home,
          cause: options.cause,
          payloadOverride: eventOverride,
        }).catch((err) => {
          log.error(`Error executing event-triggered task ${task.name}:`, err)
        })
      }
    }
    return fired
  }

  /**
   * The gate's verdict for one event fire (`registerEventFireGate`). A gate
   * is registered by the same module as its executor, so a type whose
   * executor is not loaded yet but has a declared owner loads that owner
   * first; a type with no gate fires as before. A gate that throws does not
   * fire: it could not tell us the event matched.
   */
  private async askEventFireGate(
    task: ScheduledTask,
    event: EventFireInput,
    isCurrent: () => boolean
  ): Promise<EventFireVerdict> {
    if (
      !eventFireGates.has(task.type) &&
      !executors.has(task.type) &&
      hasTaskExecutorOwner(task.type)
    ) {
      try {
        await loadTaskExecutorOwner(task.type)
      } catch (error) {
        log.warn(`Loading the owner of "${task.type}" for its fire gate failed`, {
          error: error instanceof Error ? error.message : String(error),
        })
        return { fire: false, reason: "gate-error" }
      }
    }
    if (!isCurrent()) return { fire: false, reason: "task-changed" }
    const gate = eventFireGates.get(task.type)
    if (!gate) return { fire: true }
    try {
      return await gate(task, event, isCurrent)
    } catch (error) {
      log.error(`Fire gate for "${task.type}" threw on task ${task.name}`, error)
      return { fire: false, reason: "gate-error" }
    }
  }

  /**
   * Export all tasks as a JSON-serializable object (excludes execution history)
   */
  async exportTasks(
    taskIds?: string[]
  ): Promise<{ version: number; exportedAt: string; tasks: ScheduledTask[] }> {
    let tasks: ScheduledTask[]
    if (taskIds && taskIds.length > 0) {
      const allTasks = await schedulerDb.getAllTasks()
      tasks = allTasks.filter((t) => taskIds.includes(t.id))
    } else {
      tasks = await schedulerDb.getAllTasks()
    }

    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      tasks: tasks.map(({ processRevision: _processRevision, ...portable }) => portable),
    }
  }

  /**
   * Import tasks from an exported JSON object.
   *
   * What arrives is a definition from another place, so what belonged to that
   * place stays behind (ADR-0224): an OS-scheduler promotion is that
   * machine's timer, and an owner is that machine's answer to "who runs it".
   * A task keeps its status, so a paused task does not come back running. A
   * type this host cannot run, or a workspace it does not have, is refused
   * with the reason rather than stored to fail every slot.
   *
   * @param mode 'merge' keeps existing tasks (so replaying an import is a
   *   no-op per task id), 'replace' deletes all before import
   */
  async importTasks(
    data: { version: number; tasks: ScheduledTask[] },
    mode: "merge" | "replace" = "merge",
    options: {
      provenance?: Omit<ScheduledTaskProvenance, "at">
      expectedTaskVersions?: TaskVersion[]
    } = {}
  ): Promise<{ imported: number; skipped: number; errors: string[] }> {
    const result = { imported: 0, skipped: 0, errors: [] as string[] }

    const home = schedulerDb.pinned()
    const version = this.lifecycleVersion
    const current = () => home.isActive() && version === this.lifecycleVersion
    let tasks: ScheduledTask[]
    try {
      tasks = parseTaskImport(data, "commit").tasks
      if (!tasks.length && mode === "replace")
        throw new Error("Cannot replace tasks with an empty import")
    } catch (error) {
      result.errors.push(...(error instanceof Error ? error.message : String(error)).split("\n"))
      result.skipped = Array.isArray(data?.tasks) ? data.tasks.length : 0
      return result
    }
    const provenance: ScheduledTaskProvenance = {
      kind: options.provenance?.kind ?? "import",
      at: Date.now(),
      operationId: options.provenance?.operationId ?? nanoid(),
      ...(options.provenance?.sourceLabel && { sourceLabel: options.provenance.sourceLabel }),
    }
    const isMigration = provenance.kind === "migration"
    const prepared: ScheduledTask[] = []
    for (const task of tasks) {
      if (!current()) break
      try {
        if (isDeprecatedTaskType(task.type)) {
          result.errors.push(`Skipped "${task.name}": the ${task.type} task type is deprecated`)
          result.skipped++
          continue
        }
        const support = getTaskTypeHostSupport(task.type)
        if (!support.supported) {
          result.errors.push(
            `Skipped "${task.name}": ${describeUnsupportedTaskType(task.type, support)}`
          )
          result.skipped++
          continue
        }
        if (task.projectId && !(await projectExistsHere(task.projectId))) {
          result.errors.push(
            `Skipped "${task.name}": its workspace (${task.projectId}) does not exist on this host`
          )
          result.skipped++
          continue
        }

        const {
          humanRevision: _humanRevision,
          authorizedBy: _authorizedBy,
          consecutiveFailures: _failures,
          monitorState: _monitorState,
          monitorRevision: _monitorRevision,
          conditionState: _conditionState,
          missedSummary: _missedSummary,
          ...portable
        } = withoutHostPlacement(task)
        const nonNegInt = (value: unknown): number => {
          const n = Number(value)
          return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
        }
        const migratedRunCount = isMigration ? nonNegInt(task.runCount) : 0
        const migratedSuccessCount = isMigration ? nonNegInt(task.successCount) : 0
        const migratedFailureCount = isMigration ? nonNegInt(task.failureCount) : 0
        const parsedMigratedLastRunAt =
          isMigration && task.lastRunAt ? new Date(task.lastRunAt) : undefined
        const migratedLastRunAt =
          parsedMigratedLastRunAt && !Number.isNaN(parsedMigratedLastRunAt.getTime())
            ? parsedMigratedLastRunAt
            : undefined
        const maxRunsExhausted =
          isMigration &&
          task.config?.maxRuns !== undefined &&
          task.config.maxRuns > 0 &&
          migratedRunCount >= task.config.maxRuns
        const importedTask: ScheduledTask = {
          ...portable,
          ...initialTaskRevisions(task.type, nanoid()),
          payload: withoutScheduleProvenance(task.payload),
          config: {
            ...DEFAULT_EXECUTION_CONFIG,
            ...task.config,
            maxRetries: task.config?.maxRetries ?? defaultMaxRetries(task.type),
            maxMissedRuns: Math.max(
              0,
              task.config?.maxMissedRuns ?? DEFAULT_EXECUTION_CONFIG.maxMissedRuns ?? 1
            ),
          },
          notification: {
            ...DEFAULT_NOTIFICATION_CONFIG,
            ...task.notification,
          },
          createdAt: new Date(task.createdAt),
          updatedAt: new Date(),
          lastRunAt: migratedLastRunAt,
          nextRunAt: undefined,
          runCount: migratedRunCount,
          successCount: migratedSuccessCount,
          failureCount: migratedFailureCount,
          lastError: undefined,
          lastTerminalReason: undefined,
          lastTerminalAt: undefined,
          status: maxRunsExhausted ? "expired" : importedTaskStatus(task.status),
          provenance,
        }

        if (importedTask.trigger.type === "interval")
          importedTask.intervalAnchorMs = intervalAnchor(task).getTime()
        const now = new Date()
        const recurring =
          importedTask.trigger.type === "interval" || importedTask.trigger.type === "cron"
        if (
          importedTask.status === "paused" &&
          recurring &&
          !importedTask.trigger.nextRunOverride &&
          task.nextRunAt &&
          task.nextRunAt > now
        ) {
          const regular = this.calculateNextRunTime(importedTask, { fromDate: now })
          if (regular?.getTime() !== task.nextRunAt.getTime())
            importedTask.nextRunAt = task.nextRunAt
        }
        if (importedTask.status === "active") {
          Object.assign(importedTask, activationTiming(importedTask, now, task.nextRunAt))
          if (
            importedTask.endAt &&
            (importedTask.endAt <= now ||
              (importedTask.nextRunAt && importedTask.nextRunAt >= importedTask.endAt))
          ) {
            importedTask.status = "expired"
            importedTask.nextRunAt = undefined
            importedTask.lastTerminalAt = now
            importedTask.lastTerminalReason = "ended"
          }
        }
        assertResolvedScheduleTargetRunsUnattended(importedTask.payload)
        prepared.push(importedTask)
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        result.errors.push(`Failed to import task "${task.name}": ${msg}`)
        result.skipped++
      }
    }
    if (!current()) {
      result.errors.push("The scheduler changed during import")
      result.skipped = tasks.length
      return result
    }
    if (prepared.length === 0 || (mode === "replace" && result.errors.length)) {
      result.skipped = tasks.length
      return result
    }
    const needsAlarm = new Set<string>()
    const rows = prepared.map((task) => {
      if (task.status !== "active" || !needsLocalAlarm(task)) return task
      needsAlarm.add(task.id)
      return { ...task, status: "paused" as const }
    })
    let committed: Awaited<ReturnType<SchedulerDatabase["commitTaskImport"]>>
    try {
      committed = await home.commitTaskImport(
        { tasks: rows, needsAlarm, current },
        mode,
        options.expectedTaskVersions
      )
    } catch (error) {
      result.errors.push(error instanceof Error ? error.message : String(error))
      result.skipped = tasks.length
      return result
    }
    result.imported = committed.inserted.length
    result.skipped = tasks.length - result.imported
    if (!current()) {
      result.errors.push("The scheduler changed. Imported tasks awaiting alarms were saved paused.")
      return result
    }
    if (committed.removed.length) {
      try {
        await this.reconcileRemovedTasks(home, committed.removed, current)
        if (current()) {
          for (const id of committed.removed)
            void getPluginEventHooks().dispatchScheduledTaskDelete(id)
          await this.notifyTimingLeader({ replacedIds: committed.removed })
        }
      } catch (error) {
        result.errors.push(`The timing leader did not confirm replacement: ${String(error)}`)
      }
    }
    for (const task of committed.inserted) {
      if (!current()) {
        result.errors.push(
          "The scheduler changed. Imported tasks awaiting alarms were saved paused."
        )
        break
      }
      let saved = task
      if (needsAlarm.has(task.id)) {
        try {
          const active = await this.activateWithAlarm(task, { home, version, current })
          if (!active) throw new Error("The saved task changed before activation")
          saved = active
        } catch (error) {
          const paused = current() && (await home.getTask(task.id))?.status === "paused"
          result.errors.push(
            `Saved "${task.name}"${paused ? " paused" : ""}, scheduling failed: ${error instanceof Error ? error.message : String(error)}`
          )
        }
      }
      if (current()) {
        void getPluginEventHooks().dispatchScheduledTaskCreate(scheduledTaskHookSummary(saved))
      }
    }

    log.info(
      `Import complete: ${result.imported} imported, ${result.skipped} skipped, ${result.errors.length} errors`
    )
    return result
  }

  /**
   * Get scheduler status
   */
  getStatus(): {
    initialized: boolean
    scheduledCount: number
    runningCount: number
    failedTaskIds: string[]
  } {
    let runningCount = 0
    for (const perTask of this.runningByTask.values()) {
      runningCount += perTask.size
    }
    const scheduledIds = new Set<string>(this.armedTaskIds)
    for (const taskId of this.armedRetries.keys()) scheduledIds.add(taskId)
    for (const taskId of this.retryChains.keys()) scheduledIds.add(taskId)
    return {
      initialized: this.isInitialized,
      scheduledCount: scheduledIds.size,
      failedTaskIds: [...new Set([...this.failedAlarms.keys(), ...this.failedSlotTaskIds])],
      runningCount,
    }
  }
}

// Singleton instance
let schedulerInstance: TaskSchedulerImpl | null = null

/**
 * Create a new task scheduler instance (factory pattern).
 * Useful for testing or creating isolated scheduler instances.
 */
export function createTaskScheduler(
  driver?: SchedulerTimingDriver,
  opts: { rng?: () => number } = {}
): TaskSchedulerImpl {
  return new TaskSchedulerImpl(driver, opts)
}

/**
 * Get the task scheduler singleton instance.
 * Creates one if it doesn't exist yet.
 */
export function getTaskScheduler(): TaskSchedulerImpl {
  if (!schedulerInstance) {
    schedulerInstance = createTaskScheduler()
  }
  return schedulerInstance
}

/**
 * Initialize the task scheduler
 */
export async function initTaskScheduler(driver?: SchedulerTimingDriver): Promise<void> {
  if (driver) {
    schedulerInstance?.stop()
    schedulerInstance = createTaskScheduler(driver)
  }
  const scheduler = getTaskScheduler()
  await scheduler.initialize()
}

/**
 * Stop the task scheduler
 */
export function stopTaskScheduler(): void {
  schedulerInstance?.stop()
  schedulerInstance = new TaskSchedulerImpl(undefined, { suspended: true })
}

export { TaskSchedulerImpl }
