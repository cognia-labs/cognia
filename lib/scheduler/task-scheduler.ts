/**
 * Task Scheduler Service
 * Core service for managing scheduled tasks execution
 */

import { holdExecutionClock, startExecutionClock } from "./execution-clock"
import { SCHEDULER_STOPPED_REASON, provideFollowedRunHost } from "./followed-run"
import { isDeliveryUncertainError } from "./delivery-errors"
import { nanoid } from "nanoid"
import { computeBackoffDelay } from "@cognia/primitives"
import {
  type ScheduledTask,
  type NotificationChannel,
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
  DEFAULT_EXECUTION_CONFIG,
  DEFAULT_NOTIFICATION_CONFIG,
  isRetryableTerminalReason,
} from "@/types/scheduler"
import {
  assertTaskTypeSupportedOnHost,
  DEPRECATED_TASK_TYPES,
  describeUnsupportedTaskType,
  getTaskTypeHostSupport,
  isDeprecatedTaskType,
} from "./host-support"
import { decideConcurrencyAdmission, resolveConcurrencyLimit } from "./concurrency-limit"
import { CONTACT_LOST_TERMINAL_REASON, contactLeaseLapsed } from "./contact-lease"
import {
  archivedWorkspaceOfTask,
  archivedWorkspaceSkipMessage,
  taskNamesWorkspace,
  WORKSPACE_ARCHIVED_TERMINAL_REASON,
} from "./archived-workspace-gate"
import { describeOverrun, selectOverrunJobs, taskRuntimeLimitMs } from "./process-reaper"
import { authorizationAfterEdit, localAuthorization } from "./local-authorization"
import type { LocalPersonRun } from "@/lib/execution/acting-authority"
import { loadSchedulerPolicy, type TaskWriteSource } from "./write-authority"
import { getNextCronTime, getPreviousCronTime } from "./cron-parser"
import { enumerateBackfillSlots } from "./backfill"
import { schedulerDb, type SchedulerDatabase, type TaskRunCounts } from "./scheduler-db"

interface TaskDeleteOptions {
  confirmStop?: boolean
  stopTimeoutMs?: number
  expectedRunStats?: TaskRunCounts
}

function isSchedulerDatabaseMovedError(error: unknown): boolean {
  return error instanceof Error && error.name === "SchedulerDatabaseMovedError"
}

function isSchedulerOverlapConflictError(error: unknown): boolean {
  return error instanceof Error && error.name === "SchedulerOverlapConflictError"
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
  advancePastExcludedDates,
  applyJitter,
  evaluateMonitorOutcome,
  isAtMaxRuns,
  isDeferredFire,
  isPastEndAt,
  normalizeMissedRunConfig,
  isSlotMissed,
  planMissedRunSlots,
  slotWindowEndMs,
  resolveMissedRunPolicy,
  resolveOverlapPolicy,
  type MissedRunSlotPlan,
  type MonitorEvaluationResult,
} from "./runtime-policy"
import { reconcileMaintenanceNotifications } from "./managed-tasks"
import {
  deliverTaskNotification,
  mergeDeliverySummary,
  notifyTaskEvent,
  type TaskEventType,
} from "./notification-integration"
import {
  isRetiredMaintenanceTask,
  isSilentMaintenanceType,
  SILENT_MAINTENANCE_NOTIFICATION,
} from "./maintenance-tasks"
import { emitSchedulerEvent } from "./event-integration"
import { SchedulerError } from "./errors"
import { recordPhase, summarizePhases } from "./execution-phases"
import {
  PREWARM_TIMEOUT_MS,
  getTaskPrewarmer,
  parsePrewarmAlarmId,
  planPrewarmAt,
  prewarmAlarmId,
} from "./prewarm"
import { hasTaskExecutorOwner, loadTaskExecutorOwner } from "./executor-owners"
import { RendererTimingDriver } from "./timing/renderer-driver"
import { RustDaemonTimingDriver } from "./timing/rust-daemon-driver"
import { NodeTimingDriver } from "./timing/node-driver"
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
  withoutScheduleProvenance,
  type ImScheduleProvenance,
} from "./schedule-provenance"
import type { LeaderAwareTimingDriver, SchedulerTimingDriver } from "@/types/scheduler"
import { loggers } from "@cognia/logging"
import { getPluginEventHooks, getPluginLifecycleHooks } from "@/lib/plugin/messaging/hooks-system"
import { normalizeTaskTrigger } from "./trigger-normalizer"

export interface CreateTaskOptions {
  /** The IM origin, from the host-side `/schedule` handler only. */
  imScheduleProvenance?: ImScheduleProvenance
  /** The local person is creating this task themselves (`local-authorization.ts`). */
  localAuthorization?: LocalPersonRun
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

export interface UpdateTaskOptions {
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
import { normalizeConversationalTaskPayload } from "./conversational-task-authoring"
import { assertScheduleTargetRunsUnattended } from "./ssh-workspace-schedule"
import { resolveCatchupDefaults } from "./catchup-policy"
import { defaultMaxRetries } from "./retry-policy"
import { latestElapsedSlot, scheduledOccurrenceExecutionId } from "./occurrence"
import {
  buildPendingQueuedStart,
  decideRecoveredQueuedStart,
  decideRecoveredSlot,
  durablePayloadOverride,
  durableRetry,
  withdrawnStartReason,
  type PendingFollowedRun,
  type PendingQueuedStart,
  type PendingRetry,
  type PendingSlotClaim,
} from "./pending-starts"
import {
  promoteToSystemTask,
  promotionTokenMatches,
  type SystemSchedulerPlatform,
} from "./promote-to-system"
import type {
  CreateSystemTaskInput,
  TaskOperationResponse,
} from "@cognia/plugin-contract/types/scheduler/system-scheduler"
import type { CancelExecutionOutcome } from "@cognia/plugin-contract/lib/scheduler/task-scheduler"
export type { CancelExecutionOutcome } from "@cognia/plugin-contract/lib/scheduler/task-scheduler"

export type ResendNotificationOutcome =
  | {
      ok: true
      delivery: NonNullable<TaskExecution["delivery"]>
    }
  | {
      ok: false
      reason:
        "not-found" | "still-running" | "no-channels" | "delivery-failed" | "unsupported-on-remote"
      delivery?: TaskExecution["delivery"]
      error?: string
      /** Why no channel sent anything, as a `scheduler.delivery.reasons` key. */
      skipReason?: string
    }

// Logger
const log = loggers.scheduler

/** Whether a goal run finished its work and left the result for the person to accept. */
function awaitsAcceptance(execution: Pick<TaskExecution, "terminalReason" | "output">): boolean {
  return (
    execution.terminalReason === "needs-approval" && execution.output?.awaitingAcceptance === true
  )
}

// Task executor registry
export type TaskExecutor = (
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal
) => Promise<TaskExecutorResult>

const executors: Map<string, TaskExecutor> = new Map()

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
  deleteSystemTask(systemTaskId: string): Promise<boolean>
  enableSystemTask(systemTaskId: string): Promise<boolean>
  disableSystemTask(systemTaskId: string): Promise<boolean>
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
    deleteSystemTask: (id) => native.deleteSystemTask(id),
    enableSystemTask: (id) => native.enableSystemTask(id),
    disableSystemTask: (id) => native.disableSystemTask(id),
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
  event: EventFireInput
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
) => Promise<void>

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
const EXECUTION_CHANNEL_NAME = "cognia-scheduler-executions"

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
}

type SchedulerChannelMessage = ExecutionStatusEvent | ExecutionCancelRequest

interface ExecuteTaskContext {
  triggerSource?: TaskExecutionTriggerSource
  scheduledFor?: Date
  originExecutionId?: string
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
  payloadOverride?: Record<string, unknown>
  /**
   * Goes on with an execution an earlier process left waiting for a run
   * (`followed-run.ts`) instead of starting one: it was let in then, so nothing
   * here may refuse, buffer or announce it again.
   */
  followed?: { runId: string; execution: TaskExecution; finalAttempt?: boolean }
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

type TaskDrainReason = "task-deleted" | "owned-elsewhere"

/**
 * What becomes of buffered starts when their task stops taking runs: each is
 * settled `cancelled` with this reason and message. `"deleted"` writes
 * nothing, because the task's rows were deleted with it.
 */
type QueueDropDisposition = "deleted" | { reason: TaskExecutionTerminalReason; message: string }

/** A buffered start waiting for the running execution to finish (queue-one / queue-all). */
interface QueuedStart {
  triggerSource: TaskExecutionTriggerSource
  scheduledFor?: Date
  deferNextRunUpdate?: boolean
  scheduledSlotClaimed?: boolean
  armedAtMs?: number
  /** The placeholder's id, reused by the run (or skipped row) this start becomes. */
  executionId: string
  /** See `ExecuteTaskContext.payloadOverride`. */
  payloadOverride?: Record<string, unknown>
  /** Pinned account database this buffered start belongs to. */
  home?: SchedulerDatabase
}

class TaskSchedulerImpl {
  /** Ids currently armed in the timing driver (mirrors driver state for getStatus). */
  private armedTaskIds: Set<string> = new Set()
  /** Canonical (un-jittered) armed slot per task — `scheduledFor` always uses this. */
  private armedSlots = new Map<string, { canonicalMs: number; fireAtMs: number }>()
  /** Prewarm alarms armed per task id (see `./prewarm`), mirroring driver state. */
  private armedPrewarms: Map<string, number> = new Map()
  /** Prewarms in flight, aborted when their task is unscheduled or the scheduler stops. */
  private prewarmControllers: Map<string, AbortController> = new Map()
  /** Tasks currently draining for migration fence or confirmed deletion; blocks new starts (W02). */
  private stoppingTasks = new Map<string, TaskDrainReason>()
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
  private executionControllers: Map<string, AbortController> = new Map()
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
   * Bumped whenever a task's whole buffer is dropped (pause, delete, expiry,
   * auto-pause, a move to another host). A start the drain already took out
   * of the buffer is no longer in it to be dropped, so it compares this
   * across its row read instead.
   */
  private queueEpochs: Map<string, number> = new Map()
  /** Why each task's buffer was last dropped, for a start the drain was holding. */
  private queueDrops: Map<string, QueueDropDisposition> = new Map()
  /**
   * Slot occurrences a start is deciding on right now (see `executeTask`).
   * Held from before the row lookup until the start is running, buffered or
   * recorded, so two fires of one slot cannot both miss each other.
   */
  private occurrenceClaims: Set<string> = new Set()
  private retryChains: Set<string> = new Set()
  /** One replay pipeline per task and lifecycle; minute polls may overlap slow work. */
  private catchupVersions = new Map<string, number>()
  /** Retry timers must not outlive pause/delete/stop lifecycle transitions. */
  private retryTimers: Map<string, Set<ReturnType<typeof setTimeout>>> = new Map()
  /** Retries armed in the timing driver, keyed by taskId (`retry:<taskId>`). */
  private armedRetries: Map<
    string,
    {
      fireAtMs: number
      retry: PendingRetry
      lifecycleVersion: number
      taskLifecycleVersion: number
      timer?: ReturnType<typeof setTimeout>
      consume: () => boolean
    }
  > = new Map()
  /** Invalidates async work from an older pause/delete lifecycle for one task. */
  private taskLifecycleVersions: Map<string, number> = new Map()
  private isInitialized = false
  /** Shared by concurrent early callers so the timing driver starts once. */
  private initializationPromise: Promise<void> | null = null
  /** Invalidates async initialization work when stop() begins a new lifecycle. */
  private lifecycleVersion = 0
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
  private heldCatchUpTasks = new Set<string>()
  private pendingStartsWaiting = false
  private catchUpWaiting = false
  /** Guards the one-shot deprecated-type sweep per process (see `pauseDeprecatedTasks`). */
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

  constructor(driver?: SchedulerTimingDriver, opts: { rng?: () => number } = {}) {
    this.driver = driver ?? null
    this.rng = opts.rng ?? Math.random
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

  /** What the host's execution ceiling is measured against. */
  private occupiedSlots(): number {
    return this.totalRunning() - this.parkedExecutions.size
  }

  private parkExecution(executionId: string, signal: AbortSignal): () => void {
    if (signal.aborted) return () => undefined
    const releaseClock = holdExecutionClock(signal)
    this.parkedExecutions.add(executionId)
    // One slot came free, as at the end of an execution.
    this.drainQueuedStart()
    // The run may come back while every slot is taken. It is going by then, so
    // the ceiling is over by one until something ends.
    return () => {
      this.parkedExecutions.delete(executionId)
      releaseClock()
    }
  }

  /** Number of scheduled executions currently running or draining on this host. */
  getActiveWorkCount(): number {
    return this.totalRunning()
  }

  /**
   * The host's execution ceiling, kept fresh in the background.
   *
   * Read synchronously on the dispatch path, which is the whole design. The
   * first version of this awaited `loadSchedulerPolicy()` inline, and the
   * settings read does not always answer: in a host with no account database
   * resolved it never settles at all, which turned an unavailable setting into
   * a scheduler that stopped dispatching. A ceiling on how much may run is not
   * worth blocking the thing it governs.
   *
   * So the cap is a field, seeded with the shipped default, refreshed on
   * initialize and whenever a dispatch finds it stale. This is a deliberate
   * departure from `write-authority.ts`, which reads the policy at check time
   * and must: that gate decides whether an agent may write to the user's
   * schedule, where a stale permissive answer is a real failure. This one
   * decides how many things run at once, where being one refresh interval
   * behind costs a little scheduling accuracy and nothing else.
   */
  private concurrencyCap = resolveConcurrencyLimit(undefined)
  private concurrencyCapReadAtMs = 0
  private concurrencyCapRefresh: Promise<void> | null = null

  private refreshConcurrencyCap(): void {
    // One refresh in flight at a time. A burst of fires must not queue a burst
    // of settings reads behind each other.
    if (this.concurrencyCapRefresh) return
    this.concurrencyCapRefresh = loadSchedulerPolicy()
      .then((policy) => {
        this.concurrencyCap = resolveConcurrencyLimit(policy.maxConcurrentExecutions)
        this.concurrencyCapReadAtMs = Date.now()
      })
      .catch((err) => {
        // Keep the last known cap rather than failing open or shut. Stamp the
        // clock anyway so a settings store that is permanently unavailable is
        // retried on the interval instead of on every single fire.
        this.concurrencyCapReadAtMs = Date.now()
        log.warn("Could not read the scheduler concurrency policy, keeping the last cap:", err)
      })
      .finally(() => {
        this.concurrencyCapRefresh = null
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
    log.info("Initializing task scheduler...")

    try {
      // Resolve the timing driver for this host (see resolveDefaultTimingDriver).
      if (!this.driver) {
        this.driver = resolveDefaultTimingDriver()
      }
      const driver = this.driver

      // A task becomes due → execute it through the normal pipeline. A prewarm
      // alarm shares the driver under its own id; only one this instance armed
      // is routed as a prewarm, so a task id that merely looks like one still
      // fires as a task.
      driver.onDue((alarmId, firedAtMs) => {
        const prewarmTaskId = parsePrewarmAlarmId(alarmId)
        if (prewarmTaskId !== null && this.armedPrewarms.has(prewarmTaskId)) {
          void this.handlePrewarmDue(prewarmTaskId, version).catch((error) =>
            log.error(`Error handling prewarm for ${prewarmTaskId}:`, error)
          )
          return
        }
        if (alarmId.startsWith("retry:")) {
          const retryTaskId = alarmId.slice("retry:".length)
          if (this.armedRetries.has(retryTaskId)) {
            void this.handleRetryDue(retryTaskId, firedAtMs, version).catch((error) =>
              log.error(`Error handling due retry for ${retryTaskId}:`, error)
            )
            return
          }
        }
        void this.handleTaskDue(alarmId, firedAtMs, version).catch((error) =>
          log.error(`Error handling due task ${alarmId}:`, error)
        )
      })
      await driver.start()
      if (version !== this.lifecycleVersion) {
        driver.stop()
        return
      }
      this.driverReady = true
      this.startedAtMs = Date.now()

      if (driver.supportsLeaderElection) {
        // Renderer: only the leader tab arms/executes. Subscribe to leadership
        // changes to (re)arm or disarm all tasks.
        const leaderAware = driver as LeaderAwareTimingDriver
        this.leaderUnsubscribe = leaderAware.onLeaderChange((isLeader) => {
          if (version !== this.lifecycleVersion) return
          if (isLeader) {
            log.info("This tab became leader — scheduling all active tasks")
            this.pendingStartsRecovered = false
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
      if (version !== this.lifecycleVersion) {
        driver.stop()
        return
      }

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

      // Warm the execution cap before anything can be dispatched, so the first
      // fires of a session are governed by the user's number rather than by the
      // seeded default. Deliberately not awaited: boot must not wait on it.
      this.refreshConcurrencyCap()

      // Initialize BroadcastChannel for real-time execution status updates
      try {
        this.executionChannel = new BroadcastChannel(EXECUTION_CHANNEL_NAME)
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
          const message = event.data
          if (message?.type !== "execution-cancel-request") return
          const controller = this.executionControllers.get(message.executionId)
          if (!controller) {
            // A buffered start held here has a pending row the asking context
            // can see, so it was told the request went out; withdraw it.
            void this.withdrawQueuedStart(message.executionId).catch((error) =>
              log.warn(`Could not withdraw buffered start ${message.executionId}:`, error)
            )
            return
          }
          log.info(`Execution ${message.executionId} cancelled on request from another context`)
          controller.abort("user-cancelled")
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

      this.isInitialized = true
      publishTopic("scheduler.readiness", { initialized: true })
      log.info("Task scheduler initialized successfully")
    } catch (error) {
      if (version !== this.lifecycleVersion) {
        this.driver?.stop()
        return
      }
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
  private async runBootRecoveryIfNeeded(version: number): Promise<void> {
    if (this.bootRecoveryInFlight) {
      await this.bootRecoveryInFlight
      return
    }
    const MAX_BOOT_RECOVERY_RETRIES = 5
    const run = (async () => {
      if (version !== this.lifecycleVersion) return
      if (
        !this.staleExecutionsReconciled &&
        this.staleReconcileAttempts < MAX_BOOT_RECOVERY_RETRIES
      ) {
        this.staleReconcileAttempts += 1
        try {
          const reconciled = await schedulerDb.interruptStaleExecutions(new Date(), {
            excludeExecutionIds: this.postBootExecutionIds,
          })
          if (version === this.lifecycleVersion) {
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
      if (version !== this.lifecycleVersion) return

      if (
        !this.pendingStartsRecovered &&
        this.pendingStartRecoveryAttempts < MAX_BOOT_RECOVERY_RETRIES
      ) {
        if (!bootReplayAllowed()) {
          try {
            await this.holdPendingStarts()
          } catch (err) {
            log.error("Failed to hold pending scheduled starts on boot:", err)
          }
        } else {
          this.pendingStartRecoveryAttempts += 1
          try {
            const allRecovered = await this.recoverPendingStarts(version)
            if (allRecovered && version === this.lifecycleVersion) {
              this.pendingStartsRecovered = true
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
    this.armedAsHostAuthority = this.resolveHostAuthority().isAuthority
    // Boot reconcile & pending-start recovery (retried on subsequent ticks if
    // a transient DB error hits during boot; see `runBootRecoveryIfNeeded`).
    await this.runBootRecoveryIfNeeded(version)
    if (version !== this.lifecycleVersion) return

    // Stamp the owning workspace onto rows written before scheduler v5. Here
    // rather than in the Dexie upgrade hook: the answer lives in the MAIN
    // database, and reaching across instances from inside an upgrade
    // transaction is how you get a deadlock. Best-effort — an unattributed
    // schedule still fires, it just shows in every workspace.
    if (!this.taskWorkspacesBackfilled) {
      try {
        const { backfillSessionWorkspace } = await import("./task-workspace-binding")
        const stamped = await schedulerDb.backfillTaskWorkspaces(backfillSessionWorkspace)
        if (version === this.lifecycleVersion) this.taskWorkspacesBackfilled = true
        if (stamped > 0) log.info(`Bound ${stamped} scheduled task(s) to their workspace`)
      } catch (err) {
        log.error("Failed to backfill scheduled-task workspaces on boot:", err)
      }
      if (version !== this.lifecycleVersion) return
    }

    // Deprecated task types (`sync`, `ai-generation`) have no executor: park
    // them instead of letting them fire into EXECUTOR_NOT_FOUND every slot.
    if (!this.deprecatedTasksSwept) {
      try {
        const paused = await this.pauseDeprecatedTasks()
        if (version === this.lifecycleVersion) this.deprecatedTasksSwept = true
        if (paused > 0) log.warn(`Paused ${paused} scheduled task(s) with a deprecated type`)
      } catch (err) {
        log.error("Failed to sweep deprecated-type tasks on boot:", err)
      }
      if (version !== this.lifecycleVersion) return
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
        const reaped = await reapOrphanedConnectionTasks(this)
        if (version === this.lifecycleVersion) this.connectionOrphansSwept = true
        if (reaped.length > 0) {
          log.warn(
            `Deleted ${reaped.length} connector task(s) bound to removed adapters: ${reaped.join(", ")}`
          )
        }
      } catch (err) {
        log.error("Failed to sweep orphaned connector tasks on boot:", err)
      }
      if (version !== this.lifecycleVersion) return
    }

    await reconcileMaintenanceNotifications(this, () => version === this.lifecycleVersion)
    if (version !== this.lifecycleVersion) return

    const tasks = await schedulerDb.getTasksByStatus("active")
    if (version !== this.lifecycleVersion) return
    log.info(`Found ${tasks.length} active tasks to schedule`)
    for (const task of tasks) {
      if (version !== this.lifecycleVersion) return
      if (this.heldStartTasks.has(task.id)) continue
      await this.scheduleTask(task, version)
    }
  }

  /**
   * Leave every task with a start accepted before the restart unarmed until
   * boot replays may run, then recover those starts and arm the tasks as a
   * new authority would.
   */
  private async holdPendingStarts(): Promise<void> {
    const rows = await schedulerDb.listTasksWithPendingStarts()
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
      this.pendingStartsWaiting = false
      this.heldStartTasks.clear()
      if (!this.driverReady) return
      this.scheduleAllActiveTasks(this.lifecycleVersion).catch((err) =>
        log.error("Error scheduling held tasks after boot replays resumed:", err)
      )
    })
  }

  /** Hold a recurring task's missed-slot replay until boot replays may run. */
  private holdCatchUp(taskId: string): void {
    this.heldCatchUpTasks.add(taskId)
    reportHeldBootReplays("scheduler-catch-up", this.heldCatchUpTasks.size)
    if (this.catchUpWaiting) return
    this.catchUpWaiting = true
    void whenBootReplayAllowed("scheduler-catch-up", () => this.heldCatchUpTasks.size).then(() => {
      this.catchUpWaiting = false
      this.heldCatchUpTasks.clear()
      if (!this.driverReady) return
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
  private async recoverPendingStarts(version: number): Promise<boolean> {
    const rows = await schedulerDb.listTasksWithPendingStarts()
    let allSucceeded = true
    // These began before the restart, so they come back before anything their
    // tasks' overlap policies would hold against them.
    for (const { task, pending } of rows) {
      for (const start of pending) {
        if (start.kind !== "follow") continue
        if (version !== this.lifecycleVersion) return false
        try {
          await this.recoverFollowedRun(task, start, version)
        } catch (error) {
          allSucceeded = false
          log.error(`Could not go on following run ${start.runId}:`, error)
        }
      }
    }
    for (const { task, pending } of rows) {
      const queuedStarts: PendingQueuedStart[] = []
      for (const start of pending) {
        if (version !== this.lifecycleVersion) return false
        try {
          if (start.kind === "retry") await this.recoverPendingRetry(task, start, version)
          else if (start.kind === "slot") await this.recoverClaimedSlot(task, start, version)
          else if (start.kind === "queued") queuedStarts.push(start)
        } catch (error) {
          allSucceeded = false
          log.error(`Could not recover the pending start ${start.executionId}:`, error)
        }
      }
      if (queuedStarts.length > 0 && version === this.lifecycleVersion) {
        try {
          await this.recoverQueuedStarts(task, queuedStarts, version)
        } catch (error) {
          allSucceeded = false
          log.error(`Could not recover queued starts for ${task.name}:`, error)
        }
      }
    }
    return allSucceeded
  }

  /**
   * Recover durably queued starts (`kind: "queued"`) in FIFO order after a
   * restart, re-verifying task eligibility, host ownership, timing authority,
   * retention TTL, and lifecycle bounds before re-enqueueing them into the live
   * drain loop under their original execution ids.
   */
  private async recoverQueuedStarts(
    task: ScheduledTask,
    queuedStarts: readonly PendingQueuedStart[],
    version: number
  ): Promise<void> {
    const home = schedulerDb.pinned()
    const now = new Date()
    const eligible: QueuedStart[] = []
    let taskExpiredReason: "max-runs-reached" | "ended" | null = null

    for (const queued of queuedStarts) {
      if (version !== this.lifecycleVersion || !home.isActive()) return
      const alreadyDispatched =
        typeof home.hasDispatchedExecution === "function"
          ? await home.hasDispatchedExecution(queued.executionId)
          : await home
              .getExecution(queued.executionId)
              .then((e) => Boolean(e && e.status !== "pending"))
      if (alreadyDispatched) {
        await home.removePendingStarts(task.id, (start) => start.executionId === queued.executionId)
        continue
      }
      if (task.status !== "active" || isOwnedElsewhere(task.owner)) {
        await this.createSettledExecution(
          task,
          {
            id: queued.executionId,
            status: "cancelled",
            triggerSource: queued.triggerSource,
            scheduledFor: queued.scheduledFor,
            terminalReason:
              task.status === "active" ? "owned-elsewhere" : withdrawnStartReason(task),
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
            triggerSource: queued.triggerSource,
            scheduledFor: queued.scheduledFor,
            terminalReason: ttlDecision.terminalReason,
            message: ttlDecision.message,
          },
          home
        )
        continue
      }
      if (isPastEndAt(task, now) || isAtMaxRuns(task)) {
        taskExpiredReason = isAtMaxRuns(task) ? "max-runs-reached" : "ended"
        await this.createSettledExecution(
          task,
          {
            id: queued.executionId,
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
        triggerSource: queued.triggerSource,
        scheduledFor: queued.scheduledFor,
        deferNextRunUpdate: queued.deferNextRunUpdate,
        executionId: queued.executionId,
        ...(queued.payloadOverride ? { payloadOverride: queued.payloadOverride } : {}),
        home,
      })
    }

    if (taskExpiredReason) {
      await this.expireTask(task, taskExpiredReason, home)
      return
    }
    if (eligible.length === 0 || version !== this.lifecycleVersion || !home.isActive()) return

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
            triggerSource: old.triggerSource,
            scheduledFor: old.scheduledFor,
            terminalReason: "overlap-skipped",
            message: "Skipped: displaced by a newer queued start (queue-one)",
          },
          home
        )
      }
    }

    const existingQueue = this.queues.get(task.id) ?? []
    const existingIds = new Set(existingQueue.map((entry) => entry.executionId))
    const merged = [
      ...existingQueue,
      ...toEnqueue.filter((entry) => !existingIds.has(entry.executionId)),
    ]
    if (merged.length > 0) {
      log.info(
        `Re-queueing ${merged.length} durable buffered start(s) for ${task.name} after restart`
      )
      this.queues.set(task.id, merged)
      this.drainQueuedStart(task.id)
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
    version: number
  ): Promise<void> {
    const { executionId } = start
    const current = this.executionControllers.get(executionId)
    if (current && !current.signal.aborted) return
    // Another tab or host holds the authority; the entry waits for it.
    if (!this.isTimingAuthorityFor(task)) return
    // This process stopped following it a moment ago and is still letting go.
    if (current && !(await this.awaitReleased([executionId], CANCEL_PREVIOUS_EXIT_TIMEOUT_MS))) {
      throw new Error(`Execution ${executionId} has not let go of run ${start.runId}`)
    }
    const home = schedulerDb.pinned()
    const execution = await home.getExecution(executionId, { includePendingStarts: true })
    if (version !== this.lifecycleVersion || !home.isActive()) return
    if (!execution || (execution.status !== "running" && execution.status !== "pending")) {
      await home.removePendingStarts(task.id, (entry) => entry.executionId === executionId)
      return
    }
    log.info(`Following run ${start.runId} of ${task.name} again after a restart`)
    void this.executeTask(withPayloadOverride(task, start.payloadOverride), start.attempt, {
      triggerSource: start.triggerSource,
      ...(start.scheduledFor ? { scheduledFor: start.scheduledFor } : {}),
      ...(start.originExecutionId ? { originExecutionId: start.originExecutionId } : {}),
      ...(start.scheduledSlotClaimed ? { scheduledSlotClaimed: true } : {}),
      ...(start.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
      ...(start.payloadOverride ? { payloadOverride: start.payloadOverride } : {}),
      executionId,
      followed: {
        runId: start.runId,
        execution,
        ...(start.finalAttempt ? { finalAttempt: true } : {}),
      },
      home,
    }).catch((error) => {
      if (!isSchedulerDatabaseMovedError(error)) {
        log.error(`Error while following run ${start.runId} of ${task.name}:`, error)
      }
    })
  }

  /** Arm a scheduled retry again, at its time or at once if that has passed. */
  private async recoverPendingRetry(
    task: ScheduledTask,
    retry: PendingRetry,
    version: number
  ): Promise<void> {
    const alreadyDispatched =
      typeof schedulerDb.hasDispatchedExecution === "function"
        ? await schedulerDb.hasDispatchedExecution(retry.executionId)
        : Boolean(await schedulerDb.getExecution(retry.executionId))
    if (alreadyDispatched) {
      await schedulerDb.removePendingStarts(
        task.id,
        (start) => start.executionId === retry.executionId
      )
      return
    }
    if (version !== this.lifecycleVersion) return
    if (task.status !== "active" || isOwnedElsewhere(task.owner)) {
      await this.createSettledExecution(task, {
        id: retry.executionId,
        status: "cancelled",
        triggerSource: "retry",
        retryAttempt: retry.attempt,
        scheduledFor: retry.scheduledFor ?? retry.availableAt,
        terminalReason: task.status === "active" ? "owned-elsewhere" : withdrawnStartReason(task),
        message: "Not started: the task stopped taking runs here before this scheduled retry began",
      })
      return
    }
    if (!this.isTimingAuthorityFor(task)) {
      // Another tab/host temporarily holds execution authority: keep the
      // durable pending entry intact for whoever holds or regains authority.
      return
    }
    log.info(`Re-arming retry ${retry.attempt} of ${task.name} after a restart`)
    this.retryChains.add(task.id)
    await this.scheduleRetry(task, retry, version, this.getTaskLifecycleVersion(task.id))
  }

  /**
   * Run, skip or withdraw a slot that was claimed and never began, deciding
   * exactly as a missed slot is decided (`decideRecoveredSlot`).
   */
  private async recoverClaimedSlot(
    task: ScheduledTask,
    claim: PendingSlotClaim,
    version: number
  ): Promise<void> {
    const alreadyDispatched =
      typeof schedulerDb.hasDispatchedExecution === "function"
        ? await schedulerDb.hasDispatchedExecution(claim.executionId)
        : Boolean(await schedulerDb.getExecution(claim.executionId))
    if (alreadyDispatched) {
      // Its start reached its executor (or settled terminally); the claim only outlived it.
      await schedulerDb.removePendingStarts(
        task.id,
        (start) => start.executionId === claim.executionId
      )
      return
    }
    if (version !== this.lifecycleVersion) return
    if (task.status !== "active" || isOwnedElsewhere(task.owner)) {
      await this.createSettledExecution(task, {
        id: claim.executionId,
        status: "cancelled",
        triggerSource: claim.triggerSource,
        scheduledFor: claim.scheduledFor,
        terminalReason: task.status === "active" ? "owned-elsewhere" : withdrawnStartReason(task),
        message: "Not started: the task stopped taking runs here before this claimed slot began",
      })
      return
    }
    if (!this.isTimingAuthorityFor(task)) {
      return
    }
    const decision = decideRecoveredSlot({
      task,
      claim,
      now: new Date(),
      nextAfter: (slot) => this.getNextRunAfter(task.trigger, slot),
    })
    if (!decision.run) {
      await this.createSkippedExecution(task, {
        id: claim.executionId,
        triggerSource: claim.triggerSource,
        scheduledFor: claim.scheduledFor,
        terminalReason: decision.terminalReason,
        message: decision.message,
      })
      // The claim spent the run budget and the cursor; settle the bounds as a
      // finished run of the slot would.
      await this.finalizeClaimedScheduledRun(task)
      return
    }
    log.info(
      `Starting ${task.name}'s claimed slot ${claim.scheduledFor.toISOString()} after a restart`
    )
    // Dispatch without holding up `initialize()` on long-running executors.
    void this.executeTask(task, 0, {
      executionId: claim.executionId,
      triggerSource: claim.triggerSource,
      scheduledFor: claim.scheduledFor,
      scheduledSlotClaimed: true,
      ...(claim.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
    }).catch((err) => {
      log.error(`Error executing recovered claimed slot for ${task.name}:`, err)
    })
  }

  /**
   * Pause every still-active task whose type is in `DEPRECATED_TASK_TYPES`
   * and record one `deprecated-type` execution row per task so the detail
   * view can explain what happened. Idempotent: paused rows are left alone.
   * Returns the number of tasks paused.
   */
  private async pauseDeprecatedTasks(): Promise<number> {
    let paused = 0
    for (const type of DEPRECATED_TASK_TYPES) {
      const rows = await schedulerDb.getTasksByType(type)
      for (const task of rows) {
        if (task.status !== "active") continue
        const now = new Date()
        const parked = await schedulerDb.mutateTask(task.id, (current) =>
          current.status === "active"
            ? {
                status: "paused",
                nextRunAt: undefined,
                lastTerminalReason: "deprecated-type",
                lastTerminalAt: now,
                updatedAt: now,
              }
            : null
        )
        if (!parked) continue
        this.unscheduleTask(task.id)
        await this.createSkippedExecution(task, {
          triggerSource: "schedule",
          terminalReason: "deprecated-type",
          message: `Task type "${task.type}" is deprecated and has no executor; the task was paused. Recreate it as a "chat" task or delete it.`,
        })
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
    for (const timers of this.retryTimers.values()) {
      for (const timer of timers) clearTimeout(timer)
    }
    this.retryTimers.clear()
    this.retryChains.clear()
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
    for (const taskId of Array.from(this.armedTaskIds)) {
      const task = await schedulerDb.getTask(taskId).catch(() => null)
      if (!task || !this.isTimingAuthorityFor(task)) this.unscheduleTask(taskId)
    }
    await this.scheduleAllActiveTasks()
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
    } finally {
      // Kept until the slot is claimed or handed on, so a sweep in between does
      // not take it for a missed one. A re-arm has replaced it already.
      if (this.armedSlots.get(taskId) === armed) this.armedSlots.delete(taskId)
    }
  }

  private async answerDueSlot(
    taskId: string,
    canonicalMs: number,
    firedAtMs: number,
    version: number
  ): Promise<void> {
    const taskVersion = this.getTaskLifecycleVersion(taskId)
    const isCurrent = () =>
      version === this.lifecycleVersion && taskVersion === this.getTaskLifecycleVersion(taskId)
    const task = await schedulerDb.getTask(taskId)
    if (!isCurrent()) return
    if (!task || task.status !== "active") return
    // A slot armed before the operator handed timing to another host must not
    // fire here. The occurrence is not consumed and `nextRunAt` is not advanced:
    // the authority owns this occurrence, and rewriting the schedule from a host
    // that stood down would desynchronise the two.
    if (!this.isTimingAuthorityFor(task)) {
      log.debug(`Skipping ${task.name}: another host holds the execution authority`)
      return
    }
    const now = new Date()
    // Lifecycle bounds are checked before consuming the persisted slot so an
    // expired task records its terminal state without advancing the schedule.
    if (isPastEndAt(task, now) || isAtMaxRuns(task)) {
      await this.expireTask(task, isAtMaxRuns(task) ? "max-runs-reached" : "ended")
      return
    }
    // An event task is armed only to expire at its `endAt` (`scheduleTask`);
    // its work runs when its event arrives. Woken early (the bound moved
    // later since it was armed), it re-arms for the bound it has now.
    if (task.trigger.type === "event") {
      await this.scheduleTask(task)
      return
    }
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
      await this.reconcileMissedRecurringTask(task, now, version)
      return
    }
    const occurrenceId = scheduledOccurrenceExecutionId({
      taskId,
      triggerSource: "schedule",
      scheduledFor,
    })
    const claimedTask = await schedulerDb.claimTaskSlot(
      taskId,
      scheduledFor,
      nextRunAt,
      occurrenceId ? { executionId: occurrenceId, triggerSource: "schedule" } : undefined
    )
    if (claimedTask && occurrenceId && !isCurrent()) {
      await this.withdrawClaimedSlot(taskId, {
        executionId: occurrenceId,
        triggerSource: "schedule",
        scheduledFor,
        version,
      })
      return
    }
    if (!isCurrent()) return
    if (!claimedTask) return
    if (claimedTask.nextRunAt) {
      try {
        await this.scheduleTask(claimedTask, version)
      } catch (error) {
        // The current slot is already reserved. A failed future alarm must
        // not discard its work; the minute sweep can recover the next slot.
        log.error(`Failed to arm next slot for ${claimedTask.name}:`, error)
      }
    }
    if (!isCurrent()) return
    this.executeTask(claimedTask, 0, {
      triggerSource: "schedule",
      scheduledFor,
      scheduledSlotClaimed: true,
      armedAtMs: firedAtMs,
    }).catch((err) => {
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
      // Same minute cadence as the missed-task check. A runaway process is
      // measured in minutes and hours, so a tighter sweep would only cost a
      // supervisor round trip to be told nothing changed.
      this.reapOverrunProcesses().catch((err) => {
        log.error("Error reaping overrun processes:", err)
      })
    }, 60000)
    unrefTimer(this.checkInterval)
  }

  /**
   * Kill spawned processes that have outlived their task's `maxRuntimeMs`.
   *
   * Nothing else could. `executeWithTimeout` bounds the EXECUTION, which for a
   * `background-command` settled the moment the process was spawned, and the
   * jobs supervisor caps how MANY jobs may run but never how long. Before this
   * the only thing that ended a runaway was quitting the app.
   *
   * The whole sweep is skipped unless some task actually sets a limit, so a
   * schedule that never opted in pays one indexed read and no supervisor call.
   */
  private async reapOverrunProcesses(): Promise<void> {
    const commandTasks = await schedulerDb.getTasksByType("background-command")
    const limited = commandTasks.filter((task) => taskRuntimeLimitMs(task) !== undefined)
    if (limited.length === 0) return

    // One supervisor read for the whole sweep, filtered here against every
    // limited task, rather than one read per task.
    const { killTaskJob } = await import("./task-processes")
    const { listBackgroundJobs } = await import("@/lib/jobs/background-jobs")
    const jobs = await listBackgroundJobs().catch(() => null)
    // A host with no supervisor has nothing to reap and must not be retried
    // per task. Distinguished from an empty list only to skip the work.
    if (jobs === null) return

    const overrun = selectOverrunJobs({
      jobs,
      tasksById: new Map(limited.map((task) => [task.id, task])),
      nowMs: Date.now(),
    })

    for (const job of overrun) {
      try {
        await killTaskJob(job.jobId)
      } catch (err) {
        log.error(`Could not kill overrun job ${job.jobId}:`, err)
        continue
      }
      const task = limited.find((candidate) => candidate.id === job.taskId)
      if (!task) continue
      log.warn(`Killed ${job.jobId} for task ${job.taskName}: ${describeOverrun(job)}`)
      // Recorded against the task, because the execution that spawned this
      // process settled long ago and the run history is where a user looks to
      // find out what happened overnight. The supervisor's own row ages out.
      await this.createSettledExecution(task, {
        status: "cancelled",
        triggerSource: "schedule",
        terminalReason: "runtime-exceeded",
        message: describeOverrun(job),
      })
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
    const version = this.lifecycleVersion
    if (!this.driverReady) return
    // Retry any boot recovery scan that hit a transient DB error during init (#6).
    if (!this.staleExecutionsReconciled || !this.pendingStartsRecovered) {
      await this.runBootRecoveryIfNeeded(version)
      if (version !== this.lifecycleVersion || !this.driverReady) return
    }
    // Before judging anything missed: a slot this host left to the authority is
    // armed again when it takes over, not expired for having no timer.
    await this.followHostAuthority()
    if (version !== this.lifecycleVersion || !this.driverReady) return
    const now = new Date()
    const tasks = await schedulerDb.getOverdueActiveTasks(now)
    for (const task of tasks) {
      if (version !== this.lifecycleVersion || !this.driverReady) return
      // The next sweep judges what is left, once the timers match who fires them.
      if (!this.isArmedAsJudged()) return
      if (!task.nextRunAt || task.promotion || !this.isTimingAuthorityFor(task)) continue
      // Its starts are recovered before it is touched; see `holdPendingStarts`.
      if (this.heldStartTasks.has(task.id)) continue
      // `nextRunAt` is the slot, not the moment its timer fires: jitter fires it
      // later, and a slot whose timer is just being answered is not missed.
      const timerHolds = this.armedSlots.get(task.id)?.canonicalMs === task.nextRunAt.getTime()
      if (task.trigger.type === "once") {
        if (!timerHolds) await this.expireMissedOneTimeTask(task)
      } else if (task.trigger.type === "cron" || task.trigger.type === "interval") {
        const windowOpen = slotWindowEndMs(task.nextRunAt, task.trigger.jitterMs) >= now.getTime()
        if (windowOpen) continue
        if (timerHolds && !this.isRecurringSlotMissed(task, task.nextRunAt, now)) continue
        await this.reconcileMissedRecurringTask(task, now, version)
      }
    }
  }

  /** Whether `slot` goes to the missed-run policy instead of running (`isSlotMissed`). */
  private isRecurringSlotMissed(task: ScheduledTask, slot: Date, now: Date): boolean {
    return isSlotMissed({
      slot,
      nextSlot: this.computeNextAfterSlot(task, slot),
      jitterMs: task.trigger.jitterMs,
      now,
      clockStartedAtMs: this.startedAtMs,
    })
  }

  /**
   * Select fresh eligible slots according to the task's missed-run policy. A
   * slot still inside its jitter window can run normally, so it is the next
   * slot rather than a missed one.
   */
  private collectMissedRunSlots(task: ScheduledTask, at: Date): MissedRunSlotPlan {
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
    const hasExcludedDates = (trigger.excludedDates?.length ?? 0) > 0
    const intervalMs =
      trigger.type === "interval" && trigger.intervalMs && trigger.intervalMs > 0
        ? trigger.intervalMs
        : undefined
    return planMissedRunSlots({
      firstMissedSlot: cursor,
      now,
      policy: resolveMissedRunPolicy(task.config),
      catchupWindowMs: task.config.catchupWindowMs,
      maxMissedRuns: task.config.maxMissedRuns,
      nextSlotAfter: (slot) => this.computeNextAfterSlot(task, slot),
      latestSlotAtOrBefore:
        hasExcludedDates || trigger.nextRunOverride
          ? undefined
          : (from, at) => {
              if (intervalMs) {
                const steps = Math.floor((at.getTime() - from.getTime()) / intervalMs)
                return steps >= 0 ? new Date(from.getTime() + steps * intervalMs) : undefined
              }
              if (trigger.type === "cron" && trigger.cronExpression) {
                return (
                  getPreviousCronTime(trigger.cronExpression, at, trigger.timezone) ?? undefined
                )
              }
              return undefined
            },
      jumpToCutoff:
        intervalMs && !trigger.nextRunOverride
          ? (from, cutoffMs) => {
              const steps = Math.ceil((cutoffMs - from.getTime()) / intervalMs)
              const candidate = new Date(from.getTime() + steps * intervalMs)
              return this.skipExcludedDates(trigger, candidate)
            }
          : undefined,
      jumpPastNow:
        intervalMs && !trigger.nextRunOverride
          ? (from, at) => {
              const steps = Math.floor((at.getTime() - from.getTime()) / intervalMs) + 1
              const candidate = new Date(from.getTime() + steps * intervalMs)
              return this.skipExcludedDates(trigger, candidate)
            }
          : undefined,
    })
  }

  private async reconcileMissedRecurringTask(
    task: ScheduledTask,
    now: Date,
    version: number = this.lifecycleVersion
  ): Promise<void> {
    if (!task.nextRunAt || this.catchupVersions.get(task.id) === version) return
    // The arm that led here may be older than the row: its slot was already
    // answered and the row waits for a later one.
    if (slotWindowEndMs(task.nextRunAt, task.trigger.jitterMs) > now.getTime()) return
    const missedRunPolicy = resolveMissedRunPolicy(task.config)
    // Replaying missed slots is a boot replay (ADR-0260 §4); skipping them is
    // not, so a task that would only skip goes on to its next slot now.
    if (missedRunPolicy !== "skip" && !bootReplayAllowed()) {
      this.holdCatchUp(task.id)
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
        this.driverReady
      const { dueSlots, expiredSlots, coalescedSlots, nextFutureSlot } = this.collectMissedRunSlots(
        task,
        now
      )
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
        if (!isCurrent() || !this.isTimingAuthorityFor(task)) return
        const advanced = await home.advanceTaskSchedule(
          task.id,
          task.nextRunAt,
          nextFutureSlot,
          terminalReason
        )
        if (advanced && isCurrent() && this.isTimingAuthorityFor(advanced)) {
          await this.scheduleTask(advanced, version)
        }
        return
      }
      let expectedRunAt: Date | undefined = task.nextRunAt
      for (let index = 0; index < dueSlots.length; index += 1) {
        if (!isCurrent() || !expectedRunAt) return
        const latest = await home.getTask(task.id)
        if (
          !isCurrent() ||
          !latest ||
          latest.status !== "active" ||
          latest.promotion ||
          latest.nextRunAt?.getTime() !== expectedRunAt.getTime() ||
          !this.isTimingAuthorityFor(latest)
        )
          return
        if (isPastEndAt(latest, new Date()) || isAtMaxRuns(latest)) {
          await this.expireTask(latest, isAtMaxRuns(latest) ? "max-runs-reached" : "ended", home)
          return
        }
        const nextRunAt = dueSlots[index + 1] ?? nextFutureSlot
        const occurrenceId = scheduledOccurrenceExecutionId({
          taskId: task.id,
          triggerSource: "catch-up",
          scheduledFor: dueSlots[index],
        })
        const claimed = await home.claimTaskSlot(
          task.id,
          expectedRunAt,
          nextRunAt,
          occurrenceId
            ? {
                executionId: occurrenceId,
                triggerSource: "catch-up",
                deferNextRunUpdate: true,
                scheduledFor: dueSlots[index],
              }
            : undefined
        )
        if (!claimed) return
        if (!isCurrent() || !this.isTimingAuthorityFor(claimed)) {
          if (occurrenceId && home.isActive()) {
            await this.withdrawClaimedSlot(task.id, {
              executionId: occurrenceId,
              triggerSource: "catch-up",
              scheduledFor: dueSlots[index],
              version,
            })
          }
          return
        }
        try {
          await this.executeTask(claimed, 0, {
            triggerSource: "catch-up",
            scheduledFor: dueSlots[index],
            deferNextRunUpdate: true,
            scheduledSlotClaimed: true,
            home,
          })
        } catch (error) {
          if (!isCurrent() || isSchedulerDatabaseMovedError(error)) return
          throw error
        }
        if (!isCurrent()) return
        expectedRunAt = claimed.nextRunAt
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
    } catch (error) {
      if (isSchedulerDatabaseMovedError(error)) return
      throw error
    } finally {
      if (this.catchupVersions.get(task.id) === version) this.catchupVersions.delete(task.id)
    }
  }

  private async expireMissedOneTimeTask(task: ScheduledTask): Promise<void> {
    if (!task.nextRunAt) return
    const version = this.lifecycleVersion
    const taskVersion = this.getTaskLifecycleVersion(task.id)
    const isCurrent = () =>
      version === this.lifecycleVersion && taskVersion === this.getTaskLifecycleVersion(task.id)
    await this.createSkippedExecution(task, {
      triggerSource: "catch-up",
      scheduledFor: task.nextRunAt,
      terminalReason: "once-expired",
      message: "One-time task expired before execution",
    })

    if (!isCurrent()) return
    const expired = await schedulerDb.advanceTaskSchedule(
      task.id,
      task.nextRunAt,
      undefined,
      "once-expired",
      "expired"
    )
    if (expired && isCurrent()) this.unscheduleTask(task.id)
  }

  /**
   * Settle a slot this host claimed and will not start, so its pending claim
   * is answered now rather than at the next start-up. A scheduler that has
   * stopped since leaves it alone: the claim is exactly what the next
   * start-up decides (`recoverPendingStarts`).
   */
  private async withdrawClaimedSlot(
    taskId: string,
    claim: {
      executionId: string
      triggerSource: "schedule" | "catch-up"
      scheduledFor: Date
      version: number
    }
  ): Promise<void> {
    if (claim.version !== this.lifecycleVersion) return
    const latest = await schedulerDb.getTask(taskId).catch(() => null)
    // Deleted: its rows and its claims went with it.
    if (!latest) return
    try {
      await this.createSettledExecution(latest, {
        id: claim.executionId,
        status: "cancelled",
        triggerSource: claim.triggerSource,
        scheduledFor: claim.scheduledFor,
        terminalReason: isOwnedElsewhere(latest.owner)
          ? "owned-elsewhere"
          : !this.isTimingAuthorityFor(latest)
            ? "owned-elsewhere"
            : withdrawnStartReason(latest),
        message: "Not started: the task changed or stopped taking runs after this slot was claimed",
      })
    } catch (error) {
      // The start wrote its own row first; that row is the answer.
      log.debug(`Claimed slot ${claim.executionId} already has a row`, { error: String(error) })
    }
  }

  /**
   * Stop the scheduler
   */
  stop(): void {
    log.info("Stopping task scheduler...")
    this.lifecycleVersion += 1
    this.initializationPromise = null

    for (const controller of this.executionControllers.values()) {
      controller.abort("scheduler-stopped")
    }
    for (const controller of this.prewarmControllers.values()) {
      controller.abort("scheduler-stopped")
    }
    this.prewarmControllers.clear()
    for (const timers of this.retryTimers.values()) {
      for (const timer of timers) clearTimeout(timer)
    }
    this.retryTimers.clear()
    this.retryChains.clear()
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

    this.stopFollowingAuthority?.()
    this.stopFollowingAuthority = null
    this.armedAsHostAuthority = null

    // Tear down the timing driver (clears its timers / leader election /
    // event listener) and forget armed ids.
    this.driver?.stop()
    this.armedTaskIds.clear()
    this.armedSlots.clear()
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
    this.pendingStartsRecovered = false
    this.staleReconcileAttempts = 0
    this.pendingStartRecoveryAttempts = 0
    this.postBootExecutionIds.clear()
    this.bootRecoveryInFlight = null
    this.heldStartTasks.clear()
    this.heldCatchUpTasks.clear()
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
    if (isDeprecatedTaskType(input.type)) {
      throw SchedulerError.deprecatedTaskType(input.type)
    }
    const now = new Date()
    const normalizedTrigger = normalizeTaskTrigger(input.trigger, { now })
    // A conversation in a lightweight SSH workspace runs only while this
    // desktop holds its connection: no task may target one.
    await assertScheduleTargetRunsUnattended(input.payload)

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
      name: input.name,
      description: input.description,
      type: input.type,
      trigger: normalizedTrigger,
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
      status: "active",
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

    task.nextRunAt = this.calculateNextRunTime(task, { fromDate: now })

    // Save, then arm. A create that reports failure must leave no runnable row
    // behind: its caller retries with a new id, and the next start would arm
    // both. So an arm failure undoes the write, and the create hook announces
    // the task only once it stands.
    await schedulerDb.createTask(task)
    log.info(`Created task: ${task.name} (${task.id})`)

    if (task.status === "active") {
      try {
        await this.scheduleTask(task)
      } catch (armError) {
        try {
          await this.removeTask(task.id, { announce: false })
        } catch (undoError) {
          log.error(`Could not undo the create of ${task.name} (${task.id})`, undoError)
          // It stays saved and active, so the next start arms it. Say so: a
          // caller told "failed" would create it a second time.
          void getPluginEventHooks().dispatchScheduledTaskCreate(scheduledTaskHookSummary(task))
          throw SchedulerError.taskSavedNotScheduled(task.id, task.name, armError)
        }
        log.warn(`Undid the create of ${task.name} (${task.id}): it could not be scheduled`, {
          error: String(armError),
        })
        throw SchedulerError.scheduleFailed(task.name, armError)
      }
    }

    void getPluginEventHooks().dispatchScheduledTaskCreate(scheduledTaskHookSummary(task))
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
    if (
      input.trigger ||
      input.config ||
      input.payload ||
      input.notification ||
      input.projectId !== undefined ||
      input.onSuccessTaskIds !== undefined ||
      input.onFailureTaskIds !== undefined ||
      input.endAt !== undefined ||
      (input.status !== undefined && input.status !== "active")
    ) {
      this.invalidateTaskLifecycle(taskId)
      // A pending retry would be dropped by the lifecycle check when its timer
      // fires; cancel it now so a restart in between cannot revive it either.
      this.clearTaskRetries(taskId)
    }
    if (input.status !== undefined && input.status !== "active") {
      this.unscheduleTask(taskId)
      this.clearTaskRetries(taskId)
      this.dropQueuedStarts(taskId, {
        reason: "user-cancelled",
        message: `Not started: the task was set to ${input.status} before this buffered start ran`,
      })
    }
    const task = await schedulerDb.getTask(taskId)
    if (version !== this.lifecycleVersion) return null
    if (!task) {
      log.warn(`Task not found: ${taskId}`)
      return null
    }
    // A placeholder is a record of where the task went, not a definition: an
    // edit here would not reach the host, and re-activating it would run the
    // same task on two machines. Ownership changes go through `setTaskOwner`.
    // (The disarm above is a no-op for a placeholder, which is never armed.)
    assertRunsHere("scheduled-task", task.owner)

    const now = new Date()
    if (
      isRetiredMaintenanceTask(task) &&
      ((input.status !== undefined && input.status !== "disabled") ||
        (input.tags !== undefined && !isRetiredMaintenanceTask({ tags: input.tags })))
    ) {
      throw new SchedulerError(
        "RETIRED_MAINTENANCE_TASK",
        "Retired maintenance tasks cannot be reactivated",
        { taskId }
      )
    }
    const mergedTrigger: TaskTrigger = {
      ...task.trigger,
      ...(input.trigger ?? {}),
      ...(input.trigger && input.trigger.nextRunOverride === undefined
        ? { nextRunOverride: undefined }
        : {}),
    }
    const normalizedTrigger = input.trigger
      ? normalizeTaskTrigger(mergedTrigger, { now })
      : task.trigger

    // Refuse a payload that cannot run before anything is written. The write
    // below merges it again, over the payload as it is at that moment.
    if (input.payload) {
      const nextPayload = {
        ...(task.payload || {}),
        ...withoutScheduleProvenance(input.payload),
      }
      normalizeConversationalTaskPayload(task.type, nextPayload)
      await assertScheduleTargetRunsUnattended(nextPayload)
    }

    // The fields this edit sets. Only these are written, merged against the
    // row as it is at write time: a run settling meanwhile keeps its counters,
    // and inputs an issue wakeup held meanwhile stay in the payload.
    const updatedTask = await schedulerDb.mutateTask(taskId, (current) => {
      const next: Partial<ScheduledTask> = {
        ...(input.name !== undefined && { name: input.name }),
        ...(input.description !== undefined && { description: input.description }),
        ...(input.trigger && { trigger: normalizedTrigger }),
        ...(input.payload && {
          payload: normalizeConversationalTaskPayload(current.type, {
            ...(current.payload || {}),
            ...withoutScheduleProvenance(input.payload),
          }),
        }),
        ...(input.config && {
          config: {
            ...current.config,
            ...input.config,
            ...normalizeMissedRunConfig(current.config, input.config),
            maxMissedRuns: Math.max(
              0,
              input.config.maxMissedRuns ??
                current.config.maxMissedRuns ??
                DEFAULT_EXECUTION_CONFIG.maxMissedRuns ??
                1
            ),
          },
        }),
        ...(input.notification && {
          notification: { ...current.notification, ...input.notification },
        }),
        ...(input.status !== undefined && { status: input.status }),
        ...(input.tags !== undefined && { tags: input.tags }),
        // endAt: null clears the bound, undefined leaves it untouched
        ...(input.endAt !== undefined && { endAt: input.endAt ?? undefined }),
        // Same convention for the owning workspace: null un-binds the schedule
        // (it belongs to every workspace again), undefined leaves it alone.
        ...(input.projectId !== undefined && { projectId: input.projectId ?? undefined }),
        ...(input.onSuccessTaskIds !== undefined && { onSuccessTaskIds: input.onSuccessTaskIds }),
        ...(input.onFailureTaskIds !== undefined && { onFailureTaskIds: input.onFailureTaskIds }),
        ...(options.source === "user" && { humanRevision: (current.humanRevision ?? 0) + 1 }),
        updatedAt: now,
      }
      Object.assign(next, authorizationAfterEdit(current, next, options.localAuthorization))
      // Recalculate next run time if trigger changed
      if (input.trigger) {
        next.nextRunAt = this.calculateNextRunTime({ ...current, ...next }, { fromDate: now })
      }
      return next
    })
    if (!updatedTask) {
      log.warn(`Task deleted while it was being updated: ${taskId}`)
      return null
    }
    void getPluginEventHooks().dispatchScheduledTaskUpdate(scheduledTaskHookSummary(updatedTask), {
      ...input,
    })
    if (version !== this.lifecycleVersion) return updatedTask
    log.info(`Updated task: ${updatedTask.name} (${taskId})`)

    // Reschedule
    this.unscheduleTask(taskId)
    if (updatedTask.status !== "active") {
      this.clearTaskRetries(taskId)
      this.dropQueuedStarts(taskId, {
        reason: "user-cancelled",
        message: `Not started: the task was set to ${updatedTask.status} before this buffered start ran`,
      })
    }
    if (updatedTask.status === "active") {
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
    options: TaskDeleteOptions & { announce: boolean }
  ): Promise<boolean> {
    const confirmStop = options.confirmStop || options.expectedRunStats !== undefined
    const home = confirmStop ? schedulerDb.pinned() : schedulerDb
    if (confirmStop) {
      const version = this.lifecycleVersion
      const taskVersion = this.getTaskLifecycleVersion(taskId)
      // Reversible drain phase: block new starts and confirm all running/draining
      // executions settle BEFORE irreversibly clearing retries/queues or deleting (W02).
      try {
        await this.drainTaskExecutions(
          home,
          taskId,
          "task-deleted",
          options.stopTimeoutMs ?? CANCEL_PREVIOUS_EXIT_TIMEOUT_MS
        )
        // Preserve retries and queues until the database confirms the same
        // counters the receiving machine durably recorded.
        let deleted: boolean
        try {
          deleted = await this.finalizeTaskRemoval(
            home,
            taskId,
            options.announce,
            options.expectedRunStats
          )
        } catch (error) {
          await this.rearmAfterFailedDrain(home, taskId, version, taskVersion)
          throw error
        }
        this.invalidateTaskLifecycle(taskId)
        this.clearTaskRetries(taskId)
        this.dropQueuedStarts(taskId, "deleted")
        return deleted
      } finally {
        this.stoppingTasks.delete(taskId)
      }
    }
    this.invalidateTaskLifecycle(taskId)
    this.unscheduleTask(taskId)
    this.clearTaskRetries(taskId)
    this.dropQueuedStarts(taskId, "deleted")
    const running = this.runningByTask.get(taskId)
    for (const executionId of running ? Array.from(running.keys()) : []) {
      this.executionControllers.get(executionId)?.abort("task-deleted")
    }
    return this.finalizeTaskRemoval(home, taskId, options.announce)
  }

  private async finalizeTaskRemoval(
    home: SchedulerDatabase,
    taskId: string,
    announce: boolean,
    expectedRunStats?: TaskRunCounts
  ): Promise<boolean> {
    const existing = await home.getTask(taskId)
    const deleted = expectedRunStats
      ? await home.deleteTask(taskId, expectedRunStats)
      : await home.deleteTask(taskId)
    if (deleted) {
      if (announce) void getPluginEventHooks().dispatchScheduledTaskDelete(taskId)
      log.info(`Deleted task: ${taskId}`)
      if (existing?.promotion) {
        // Best effort: an orphaned OS timer would keep waking the app for a
        // task that no longer exists.
        try {
          const port = this.systemSchedulerPort ?? (await loadNativeSystemScheduler())
          await port.deleteSystemTask(existing.promotion.systemTaskId)
        } catch (err) {
          log.warn(`Failed to remove the OS task for deleted task ${taskId}`, {
            err: String(err),
          })
        }
      }
    }
    return deleted
  }

  // ── OS promotion (desktop only) ─────────────────────────────────────────

  /** Test / host seam for the OS scheduler port. */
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
    options: { platform?: SystemSchedulerPlatform; confirmed?: boolean; token?: string } = {}
  ): Promise<PromoteTaskResult> {
    const version = this.lifecycleVersion
    const taskVersion = this.getTaskLifecycleVersion(taskId)
    const isCurrent = () =>
      version === this.lifecycleVersion && taskVersion === this.getTaskLifecycleVersion(taskId)
    const task = await schedulerDb.getTask(taskId)
    if (!isCurrent()) return { status: "error", reason: "Task changed during OS promotion" }
    if (!task) return { status: "error", reason: `Task not found: ${taskId}` }
    if (isOwnedElsewhere(task.owner)) {
      return { status: "error", reason: `This task runs on ${task.owner.hostLabel}` }
    }
    if (task.promotion) {
      return { status: "promoted", task, systemTaskId: task.promotion.systemTaskId }
    }
    const port = this.systemSchedulerPort ?? (await loadNativeSystemScheduler())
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
    const mapped = promoteToSystemTask(task, options.platform, { token: options.token })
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
      token: mapped.token,
      promotedAt: new Date(),
      backend: capabilities.backend,
    }
    let promoted: ScheduledTask | null
    try {
      promoted = await schedulerDb.setTaskPromotion(
        taskId,
        promotion,
        (current) =>
          isCurrent() &&
          !current.promotion &&
          current.status === task.status &&
          current.updatedAt.getTime() === task.updatedAt.getTime()
      )
    } catch {
      try {
        await this.rollbackOsPromotion(taskId, promotion, port)
      } catch {
        return {
          status: "error",
          reason: `Promotion persistence failed; remove orphan OS task ${promotion.systemTaskId}`,
        }
      }
      return { status: "error", reason: "Promotion persistence failed; OS task removed" }
    }
    if (!promoted || !isCurrent()) {
      try {
        await this.rollbackOsPromotion(taskId, promotion, port)
      } catch {
        return {
          status: "error",
          reason: `Task changed; remove orphan OS task ${promotion.systemTaskId}`,
        }
      }
      return { status: "error", reason: "Task changed during OS promotion; OS task removed" }
    }
    // The OS timer owns the cadence from here on.
    this.unscheduleTask(taskId)
    log.info(`Promoted task ${task.name} (${taskId}) to the OS scheduler as ${response.task.id}`)
    return { status: "promoted", task: promoted, systemTaskId: response.task.id }
  }

  /**
   * Record a promotion whose OS task was created out-of-band (after the user
   * confirmed an elevation prompt via `useSystemScheduler`). Same effect as a
   * successful `promoteTask`.
   */
  async recordPromotion(
    taskId: string,
    promotion: { systemTaskId: string; token: string; backend?: string }
  ): Promise<ScheduledTask | null> {
    const version = this.lifecycleVersion
    const taskVersion = this.getTaskLifecycleVersion(taskId)
    const isCurrent = () =>
      version === this.lifecycleVersion && taskVersion === this.getTaskLifecycleVersion(taskId)
    const task = await schedulerDb.getTask(taskId)
    if (!task) return null
    const record = { ...promotion, promotedAt: new Date() }
    let promoted: ScheduledTask | null
    try {
      promoted = await schedulerDb.setTaskPromotion(
        taskId,
        record,
        (current) =>
          isCurrent() &&
          !current.promotion &&
          current.status === task.status &&
          current.updatedAt.getTime() === task.updatedAt.getTime()
      )
    } catch (error) {
      const port = this.systemSchedulerPort ?? (await loadNativeSystemScheduler())
      await this.rollbackOsPromotion(taskId, record, port)
      throw error
    }
    if (!promoted || !isCurrent()) {
      const port = this.systemSchedulerPort ?? (await loadNativeSystemScheduler())
      await this.rollbackOsPromotion(taskId, record, port)
      return null
    }
    this.unscheduleTask(taskId)
    return promoted
  }

  private async rollbackOsPromotion(
    taskId: string,
    promotion: NonNullable<ScheduledTask["promotion"]>,
    port: PromotionSystemSchedulerPort
  ): Promise<void> {
    let failure: unknown
    try {
      if (!(await port.deleteSystemTask(promotion.systemTaskId)))
        throw new Error("OS task removal refused")
    } catch (error) {
      failure = error
    }
    try {
      await schedulerDb.setTaskPromotion(
        taskId,
        undefined,
        (current) =>
          current.promotion?.systemTaskId === promotion.systemTaskId &&
          current.promotion?.token === promotion.token
      )
    } catch (error) {
      failure ??= error
    }
    if (failure) throw failure
  }

  /**
   * Remove the OS task and hand the cadence back to the app scheduler.
   * Missing OS tasks (already deleted by the user in the OS UI) are tolerated.
   */
  async unpromoteTask(taskId: string): Promise<ScheduledTask | null> {
    const task = await schedulerDb.getTask(taskId)
    if (!task) return null
    if (!task.promotion) return task
    const port = this.systemSchedulerPort ?? (await loadNativeSystemScheduler())
    try {
      await port.deleteSystemTask(task.promotion.systemTaskId)
    } catch (err) {
      log.warn(`OS task ${task.promotion.systemTaskId} could not be deleted while un-promoting`, {
        err: String(err),
      })
    }
    const now = new Date()
    const restored = await schedulerDb.mutateTask(taskId, (current) => ({
      promotion: undefined,
      nextRunAt:
        current.status === "active"
          ? this.calculateNextRunTime(current, { fromDate: now })
          : undefined,
      updatedAt: now,
    }))
    if (!restored) return null
    if (restored.status === "active") await this.scheduleTask(restored)
    log.info(`Un-promoted task ${task.name} (${taskId}); app scheduler owns it again`)
    return restored
  }

  /**
   * Entry point for the desktop deep-link handler: run a promoted task iff the
   * presented token matches the stored promotion token. Returns `null` when the
   * task is unknown, not promoted, or the token does not match — the caller
   * then only navigates.
   */
  async runPromotedTask(taskId: string, token: string | undefined): Promise<TaskExecution | null> {
    const version = this.lifecycleVersion
    const taskVersion = this.getTaskLifecycleVersion(taskId)
    const task = await schedulerDb.getTask(taskId)
    if (version !== this.lifecycleVersion || taskVersion !== this.getTaskLifecycleVersion(taskId))
      return null
    if (!task?.promotion) return null
    if (!promotionTokenMatches(task.promotion.token, token)) {
      log.warn(`Rejected promoted-task wake for ${taskId}: token mismatch`)
      return null
    }
    if (task.status !== "active") {
      log.info(`Ignored promoted-task wake for ${taskId}: task is ${task.status}`)
      return null
    }
    // The OS timer fired for a slot; name the run after that slot, not the
    // moment the wake reached us (ADR-0224). A wake late by hours, or a
    // second wake for the same slot, still belongs to the same occurrence.
    // Promotion retains the canonical head even though the app timer is
    // disarmed. Older one-shot rows lost it; their trigger is authoritative.
    const now = new Date()
    const head = task.trigger.type === "once" ? task.trigger.runAt : task.nextRunAt
    if (head && head.getTime() > now.getTime()) return null
    const slot = latestElapsedSlot({
      nextRunAt: head,
      now,
      next: (after) => this.getNextRunAfter(task.trigger, after),
    })
    return this.executeTask(task, 0, { triggerSource: "schedule", scheduledFor: slot ?? now })
  }

  /**
   * Get a task by ID
   */
  async getTask(taskId: string): Promise<ScheduledTask | null> {
    return schedulerDb.getTask(taskId)
  }

  /**
   * Get all tasks
   */
  async getAllTasks(): Promise<ScheduledTask[]> {
    return schedulerDb.getAllTasks()
  }

  /** Compensate a failed admission without disarming an accepted execution. */
  async pauseTaskIfIdle(taskId: string): Promise<boolean> {
    if (this.isTaskRunning(taskId) || (this.queues.get(taskId)?.length ?? 0) > 0) return false
    // No await between this owner-side check and pauseTask's invalidation.
    return this.pauseTask(taskId)
  }

  /**
   * Pause a task
   */
  async pauseTask(taskId: string): Promise<boolean> {
    // Invalidate first: a running execution can settle while the database read
    // below is pending, and must not recreate a retry after pause has begun.
    this.invalidateTaskLifecycle(taskId)
    this.unscheduleTask(taskId)
    this.clearTaskRetries(taskId)
    this.dropQueuedStarts(taskId, {
      reason: "user-cancelled",
      message: "Not started: the task was paused before this buffered start ran",
    })
    let previous: ScheduledTask | undefined
    const task = await schedulerDb.mutateTask(taskId, (current) => {
      previous = current
      // A placeholder stays `disabled`: pausing it would let `resumeTask` reach
      // it later through the paused branch.
      if (isOwnedElsewhere(current.owner)) return null
      if (isRetiredMaintenanceTask(current)) return null
      return { status: "paused" }
    })
    if (!task || !previous) return false
    if (previous.status !== "paused") void getPluginEventHooks().dispatchScheduledTaskPause(taskId)
    log.info(`Paused task: ${task.name} (${taskId})`)
    // Mirror the pause onto the OS timer so a promoted task stops waking the app.
    if (task.promotion) await this.syncPromotedOsTaskEnabled(task, false)
    return true
  }

  /** Best-effort enable/disable of the OS task behind a promoted app task. */
  private async syncPromotedOsTaskEnabled(task: ScheduledTask, enabled: boolean): Promise<void> {
    if (!task.promotion) return
    try {
      const port = this.systemSchedulerPort ?? (await loadNativeSystemScheduler())
      if (enabled) await port.enableSystemTask(task.promotion.systemTaskId)
      else await port.disableSystemTask(task.promotion.systemTaskId)
    } catch (err) {
      log.warn(`Failed to ${enabled ? "enable" : "disable"} the OS task for ${task.id}`, {
        err: String(err),
      })
    }
  }

  /**
   * Resume a task
   */
  async resumeTask(
    taskId: string,
    options: Pick<UpdateTaskOptions, "localAuthorization"> = {}
  ): Promise<boolean> {
    const task = await schedulerDb.getTask(taskId)
    if (!task) return false
    assertRunsHere("scheduled-task", task.owner)
    if (task.status !== "paused") return false
    if (isRetiredMaintenanceTask(task)) return false
    if (isDeprecatedTaskType(task.type)) {
      throw SchedulerError.deprecatedTaskType(task.type)
    }

    const now = new Date()
    const updatedTask = await schedulerDb.mutateTask(taskId, (current) => {
      if (current.status !== "paused") return null
      const activeOverride =
        current.trigger.nextRunOverride && current.trigger.nextRunOverride.runAt > now
          ? current.trigger.nextRunOverride
          : undefined
      const cleanedTrigger =
        current.trigger.nextRunOverride && !activeOverride
          ? { ...current.trigger, nextRunOverride: undefined }
          : current.trigger
      return {
        status: "active",
        ...localAuthorization(options.localAuthorization),
        ...(cleanedTrigger !== current.trigger ? { trigger: cleanedTrigger } : {}),
        nextRunAt: activeOverride
          ? activeOverride.runAt
          : this.calculateNextRunTime({ ...current, trigger: cleanedTrigger }, { fromDate: now }),
      }
    })
    if (!updatedTask) return false
    await this.scheduleTask(updatedTask)
    void getPluginEventHooks().dispatchScheduledTaskResume(taskId)
    if (task.promotion) await this.syncPromotedOsTaskEnabled(task, true)
    log.info(`Resumed task: ${task.name} (${taskId})`)
    return true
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
    const updated = await schedulerDb.mutateTask(taskId, (current) => {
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
    const updated = await schedulerDb.mutateTask(taskId, (current) => {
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
      runStats?: {
        runCount: number
        successCount: number
        failureCount: number
        lastRunAt?: Date
      }
    } = {}
  ): Promise<ScheduledTask | null> {
    const home = schedulerDb.pinned()
    const task = await home.getTask(taskId)
    if (!task) return null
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
      try {
        await this.drainTaskExecutions(
          home,
          taskId,
          "owned-elsewhere",
          options.stopTimeoutMs ?? CANCEL_PREVIOUS_EXIT_TIMEOUT_MS
        )
        this.invalidateTaskLifecycle(taskId)
        this.clearTaskRetries(taskId)
        this.dropQueuedStarts(taskId, {
          reason: "owned-elsewhere",
          message: `Not started: the task moved to ${owner.hostLabel} before this buffered start ran`,
        })
        const fenced = await home.mutateTask(taskId, (current) => {
          if (isOwnedElsewhere(current.owner) && current.owner.operationId !== owner.operationId) {
            throw new Error(
              `ownership_conflict: "${current.name}" is already owned by ${current.owner.hostLabel} (${current.owner.operationId})`
            )
          }
          return {
            owner,
            status: "disabled",
            nextRunAt: undefined,
            updatedAt: now,
          }
        })
        if (!fenced) return null
        void getPluginEventHooks().dispatchScheduledTaskUpdate(scheduledTaskHookSummary(fenced), {
          owner,
          status: fenced.status,
        })
        log.info(`Task ${task.name} now runs on ${owner.hostLabel}`)
        return fenced
      } finally {
        this.stoppingTasks.delete(taskId)
      }
    }

    // Disarm first either way: the new owner may change whether this machine
    // is the one allowed to fire it.
    this.unscheduleTask(taskId)
    const next = await home.mutateTask(taskId, (current, ledger) => {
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
      const scheduleBasis = mergedLastRunAt ? { ...current, lastRunAt: mergedLastRunAt } : current
      return {
        owner,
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
        nextRunAt:
          effectiveStatus === "active"
            ? this.calculateNextRunTime(scheduleBasis, { fromDate: now })
            : undefined,
        updatedAt: now,
      }
    })
    if (!next) return null
    if (next.status !== "active") {
      this.invalidateTaskLifecycle(taskId)
      this.clearTaskRetries(taskId)
      this.dropQueuedStarts(taskId, {
        reason: "user-cancelled",
        message: `Not started: the task was set to ${next.status} before this buffered start ran`,
      })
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
  async runTaskNow(
    taskId: string,
    opts: {
      triggerSource?: TaskExecutionTriggerSource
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
    } = {}
  ): Promise<TaskExecution | null> {
    const home = schedulerDb.pinned()
    const task = await home.getTask(taskId)
    if (!home.isActive()) return null
    if (!task) {
      log.warn(`Task not found for immediate run: ${taskId}`)
      return null
    }
    assertRunsHere("scheduled-task", task.owner)

    const run = opts.payload ? { ...task, payload: { ...task.payload, ...opts.payload } } : task
    return this.executeTask(run, 0, {
      triggerSource: opts.triggerSource ?? "run-now",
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
  async cancelExecution(executionId: string): Promise<CancelExecutionOutcome> {
    const controller = this.executionControllers.get(executionId)
    if (controller) {
      controller.abort("user-cancelled")
      log.info(`Execution ${executionId} cancelled on request`)
      return { cancelled: true }
    }

    // A start the overlap policy or the concurrency cap is holding has no
    // controller yet, only a queue entry (and its pending row). Withdrawing it
    // is the cancel: the entry leaves the queue and its row is settled
    // cancelled under the same id, so the id resolves to what happened.
    if (await this.withdrawQueuedStart(executionId)) return { cancelled: true }

    const execution = await schedulerDb.getExecution(executionId, { includePendingStarts: true })
    if (!execution) return { cancelled: false, reason: "not-found" }
    if (execution.status !== "running" && execution.status !== "pending") {
      return { cancelled: false, reason: "already-settled", status: execution.status }
    }

    // The row says running and this context has no controller for it, so the
    // run belongs to another tab. Ask its owner rather than guessing.
    if (this.executionChannel) {
      try {
        this.executionChannel.postMessage({
          type: "execution-cancel-request",
          executionId,
        } satisfies ExecutionCancelRequest)
        return { cancelled: false, reason: "requested" }
      } catch {
        // Channel closed. Fall through to the honest refusal.
      }
    }
    return { cancelled: false, reason: "not-owned-here" }
  }

  /** Take one buffered start out of its queue and settle it cancelled. */
  private async withdrawQueuedStart(executionId: string): Promise<boolean> {
    for (const [taskId, queue] of this.queues) {
      const index = queue.findIndex((start) => start.executionId === executionId)
      if (index < 0) continue
      const [start] = queue.splice(index, 1)
      if (queue.length === 0) this.queues.delete(taskId)
      const db = start.home ?? schedulerDb
      if (!db.isActive()) return true
      const task = await db.getTask(taskId).catch((error) => {
        if (isSchedulerDatabaseMovedError(error)) return null
        throw error
      })
      if (task && db.isActive()) {
        await this.createSettledExecution(
          task,
          {
            id: executionId,
            status: "cancelled",
            triggerSource: start.triggerSource,
            scheduledFor: start.scheduledFor,
            terminalReason: "user-cancelled",
            message: "Cancelled before it started: the buffered start was withdrawn",
          },
          db
        )
      }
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
    for (const [taskId, queue] of this.queues) {
      if (queue.some((start) => start.executionId === executionId)) return taskId
    }
    return undefined
  }

  /**
   * Resend the notification for an already-settled execution WITHOUT re-running
   * its task executor. When `failedOnly` is true (default) and the execution
   * already recorded failed channels, only those failed channels are retried;
   * otherwise all configured channels are re-delivered.
   */
  async resendExecutionNotification(
    executionId: string,
    options: { failedOnly?: boolean } = {}
  ): Promise<ResendNotificationOutcome> {
    const home = schedulerDb.pinned()
    if (!home.isActive()) {
      return { ok: false, reason: "not-found" }
    }
    const execution = await home.getExecution(executionId)
    if (!home.isActive() || !execution) {
      return { ok: false, reason: "not-found" }
    }
    if (execution.status === "running" || execution.status === "pending") {
      return { ok: false, reason: "still-running" }
    }
    const task = await home.getTask(execution.taskId)
    if (!home.isActive() || !task) {
      return { ok: false, reason: "not-found" }
    }
    let summary: TaskExecutionDeliverySummary | null = null
    if (task.type === "radar-report") {
      // Such a run announces its report itself, so the same notice goes out again.
      const { resendRadarNotice } = await import("./executors/radar-report-executor")
      summary = await resendRadarNotice(execution)
    }
    if (!summary) {
      const configured: NotificationChannel[] = (task.notification.channels ?? []).filter(
        (ch) => ch !== "none"
      )
      if (configured.length === 0) {
        return { ok: false, reason: "no-channels" }
      }
      const failedChannels =
        execution.delivery?.channels
          .filter((record) => record.status === "failed" && configured.includes(record.channel))
          .map((record) => record.channel) ?? []
      const targetChannels =
        options.failedOnly !== false && failedChannels.length > 0 ? failedChannels : configured

      const eventType: TaskEventType =
        execution.delivery?.eventType ??
        (execution.status === "completed"
          ? "complete"
          : execution.terminalReason === "needs-approval"
            ? "needs-approval"
            : execution.terminalReason === "auto-paused"
              ? "auto-paused"
              : "error")

      summary = await deliverTaskNotification(task, execution, eventType, {
        channels: targetChannels,
      })
    }
    if (!home.isActive()) {
      return { ok: false, reason: "not-found" }
    }
    const merged = mergeDeliverySummary(execution.delivery, summary, true)
    const updated: TaskExecution = {
      ...execution,
      delivery: merged,
      logs: [
        ...execution.logs,
        this.createLog(
          merged.status === "delivered" || merged.status === "queued" ? "info" : "warn",
          `Resent notification (${summary.channels.map((row) => row.channel).join(", ")}): ${merged.status}`
        ),
      ],
    }
    await home.updateExecution(updated)
    publishExecutionEvent(task, updated)

    if (merged.status === "delivered" || merged.status === "queued") {
      return { ok: true, delivery: merged }
    }
    const firstError = merged.channels.find((c) => c.status === "failed")?.error
    const skipReason =
      merged.status === "skipped" ? merged.channels.find((c) => c.reason)?.reason : undefined
    return {
      ok: false,
      reason: "delivery-failed",
      delivery: merged,
      ...(firstError ? { error: firstError } : {}),
      ...(skipReason ? { skipReason } : {}),
    }
  }

  /**
   * Get task executions
   */
  async getTaskExecutions(taskId: string, limit: number = 50): Promise<TaskExecution[]> {
    return schedulerDb.getTaskExecutions(taskId, limit)
  }

  /**
   * Manually re-run the past schedule slots of a cron/interval task inside
   * [start, end] (Temporal backfill semantics). Slots execute sequentially,
   * oldest first, with `triggerSource: "backfill"` and the slot as
   * `scheduledFor`; the live `nextRunAt` cadence is never touched
   * (`deferNextRunUpdate`). Runs go through the task's normal overlap policy,
   * so a live fire mid-backfill is governed uniformly.
   *
   * The entire batch is pinned to the originating account database (name and
   * activation epoch), scheduler lifecycle version, task lifecycle version,
   * and host ownership. Every slot re-verifies those boundaries against a
   * fresh row before starting so an account switch/lock, scheduler stop, task
   * delete, host migration, mid-batch pause, or `maxRuns` exhaustion halts
   * remaining slots cleanly while still permitting explicit backfill of a task
   * that was already paused when the batch began.
   */
  async backfillTask(taskId: string, range: { start: Date; end: Date }): Promise<TaskExecution[]> {
    const home = schedulerDb.pinned()
    const version = this.lifecycleVersion
    const taskVersion = this.getTaskLifecycleVersion(taskId)
    const initialTask = await home.getTask(taskId)
    if (!home.isActive() || version !== this.lifecycleVersion) {
      return []
    }
    if (!initialTask) {
      throw SchedulerError.taskNotFound(taskId)
    }
    assertRunsHere("scheduled-task", initialTask.owner)
    if (isRetiredMaintenanceTask(initialTask)) {
      throw new SchedulerError("RETIRED_MAINTENANCE_TASK", "Retired maintenance tasks cannot run", {
        taskId: initialTask.id,
      })
    }
    if (isDeprecatedTaskType(initialTask.type)) {
      throw SchedulerError.deprecatedTaskType(initialTask.type)
    }
    if (initialTask.trigger.type !== "cron" && initialTask.trigger.type !== "interval") {
      throw SchedulerError.invalidTrigger("Backfill supports cron and interval triggers only", {
        triggerType: initialTask.trigger.type,
      })
    }

    const allowPaused = initialTask.status === "paused"
    const slots = enumerateBackfillSlots(initialTask, range.start, range.end)
    log.info(`Backfilling task ${initialTask.name}: ${slots.length} slot(s) in range`)

    const executions: TaskExecution[] = []
    for (let index = 0; index < slots.length; index += 1) {
      const slot = slots[index]
      if (!home.isActive() || version !== this.lifecycleVersion) {
        log.info(
          `Stopping backfill for ${initialTask.name}: originating account or scheduler lifecycle ended`
        )
        break
      }

      let latest: ScheduledTask | null
      if (index === 0) {
        latest = initialTask
      } else {
        try {
          latest = await home.getTask(taskId)
        } catch (error) {
          if (isSchedulerDatabaseMovedError(error) || !home.isActive()) {
            log.info(`Stopping backfill for ${initialTask.name}: account database moved`)
            break
          }
          throw error
        }
      }
      // A transfer can be draining the previous slot before it writes the new owner.
      if (
        !home.isActive() ||
        version !== this.lifecycleVersion ||
        taskVersion !== this.getTaskLifecycleVersion(taskId)
      ) {
        break
      }
      if (!latest) {
        log.info(`Stopping backfill for ${initialTask.name}: task was deleted`)
        break
      }
      if (isOwnedElsewhere(latest.owner)) {
        log.info(`Stopping backfill for ${latest.name}: task moved to ${latest.owner.hostLabel}`)
        break
      }
      if (isRetiredMaintenanceTask(latest) || isDeprecatedTaskType(latest.type)) {
        log.info(`Stopping backfill for ${latest.name}: task type is no longer runnable`)
        break
      }
      if (latest.status === "disabled") {
        log.info(`Stopping backfill for ${latest.name}: task is disabled`)
        break
      }
      if (latest.status === "paused" && !allowPaused) {
        log.info(`Stopping backfill for ${latest.name}: task was paused`)
        break
      }
      if (isAtMaxRuns(latest)) {
        if (latest.status === "active") {
          await this.expireTask(latest, "max-runs-reached", home).catch((err) => {
            if (!isSchedulerDatabaseMovedError(err)) {
              log.warn(`Failed to expire ${latest.name} after maxRuns during backfill:`, err)
            }
          })
        }
        log.info(`Stopping backfill for ${latest.name}: maxRuns quota reached`)
        break
      }
      if (latest.status === "expired" && initialTask.status !== "expired") {
        log.info(`Stopping backfill for ${latest.name}: task expired`)
        break
      }
      if (latest.trigger.type !== "cron" && latest.trigger.type !== "interval") {
        log.info(`Stopping backfill for ${latest.name}: trigger is no longer recurring`)
        break
      }

      try {
        const execution = await this.executeTask(latest, 0, {
          triggerSource: "backfill",
          scheduledFor: slot,
          deferNextRunUpdate: true,
          home,
        })
        executions.push(execution)
      } catch (error) {
        if (
          isSchedulerDatabaseMovedError(error) ||
          !home.isActive() ||
          version !== this.lifecycleVersion ||
          (error instanceof SchedulerError && error.code === "EXECUTION_CANCELLED")
        ) {
          log.info(`Stopping backfill for ${latest.name}: execution cancelled or scope closed`)
          break
        }
        throw error
      }
    }
    return executions
  }

  /**
   * Skip only the next scheduled occurrence of an active recurring task without
   * mutating its underlying cron or interval cadence. Records a `"skipped"`
   * execution row with `terminalReason: "occurrence-skipped"` and re-arms the
   * following slot (respecting `excludedDates`).
   */
  async skipNextOccurrence(taskId: string): Promise<ScheduledTask | null> {
    const home = schedulerDb.pinned()
    const version = this.lifecycleVersion
    if (!home.isActive()) return null
    const task = await home.getTask(taskId)
    if (!home.isActive() || version !== this.lifecycleVersion) return null
    if (!task) return null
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

    this.invalidateTaskLifecycle(taskId)
    this.unscheduleTask(taskId)

    const updated = await home.mutateTask(taskId, (current) => {
      if (current.status !== "active" || current.nextRunAt?.getTime() !== skippedSlot.getTime()) {
        return null
      }
      const nextTrigger = current.trigger.nextRunOverride
        ? { ...current.trigger, nextRunOverride: undefined }
        : current.trigger
      return {
        ...(nextTrigger !== current.trigger ? { trigger: nextTrigger } : {}),
        nextRunAt: followingSlot,
        lastTerminalReason: "occurrence-skipped",
        lastTerminalAt: now,
        updatedAt: now,
      }
    })
    if (!updated || !home.isActive() || version !== this.lifecycleVersion) return null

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
  async rescheduleNextOccurrence(taskId: string, runAt: Date): Promise<ScheduledTask | null> {
    const targetDate = runAt instanceof Date ? runAt : new Date(runAt)
    if (Number.isNaN(targetDate.getTime()) || targetDate.getTime() <= Date.now()) {
      throw SchedulerError.invalidTrigger("Rescheduled run time must be in the future", {
        taskId,
        field: "runAt",
      })
    }

    const home = schedulerDb.pinned()
    const version = this.lifecycleVersion
    if (!home.isActive()) return null
    const task = await home.getTask(taskId)
    if (!home.isActive() || version !== this.lifecycleVersion) return null
    if (!task) return null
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
    if (task.trigger.type === "event") {
      throw SchedulerError.invalidTrigger("Event-triggered tasks do not have a scheduled slot", {
        taskId: task.id,
        triggerType: task.trigger.type,
      })
    }

    const now = new Date()
    this.invalidateTaskLifecycle(taskId)
    this.unscheduleTask(taskId)

    const updated = await home.mutateTask(taskId, (current) => {
      if (current.status !== "active") return null
      if (current.trigger.type === "once") {
        return {
          trigger: { ...current.trigger, runAt: targetDate },
          nextRunAt: targetDate,
          updatedAt: now,
        }
      }
      const replacesSlot = current.trigger.nextRunOverride?.replacesSlot ?? current.nextRunAt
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
    expectedTaskVersion?: number
  ): Promise<void> {
    const version = expectedVersion ?? this.lifecycleVersion
    const taskVersion = expectedTaskVersion ?? this.getTaskLifecycleVersion(task.id)
    const isCurrent = () =>
      version === this.lifecycleVersion && taskVersion === this.getTaskLifecycleVersion(task.id)
    if (!isCurrent()) return
    if (this.stoppingTasks.has(task.id)) return
    if (task.status !== "active") return
    if (isRetiredMaintenanceTask(task)) return
    // An event task has no slot to arm, but a bounded one has a deadline: arm
    // that, so it expires when its `endAt` passes rather than whenever the
    // next event happens to arrive (which may be never).
    if (task.trigger.type === "event" && !task.endAt) return
    // Promoted to the OS scheduler: the OS timer wakes the app and the
    // deep-link handler runs the task — arming it here too would double-fire.
    if (task.promotion) return

    // Lazy lifecycle check: never arm a task that has crossed its bounds unless
    // an already-claimed slot is still finishing its retry chain (`finalizeClaimedScheduledRun`
    // / `updateNextRunTime` expires it once the retry chain settles).
    if (!this.retryChains.has(task.id) && (isPastEndAt(task, new Date()) || isAtMaxRuns(task))) {
      await this.expireTask(task, isAtMaxRuns(task) ? "max-runs-reached" : "ended")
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
    if (!driver || !this.driverReady || !this.isTimingAuthorityFor(task)) return

    const canonicalMs = nextRun.getTime()
    const armedAtMs = applyJitter(canonicalMs, task.trigger.jitterMs, this.rng)
    const arm = { canonicalMs, fireAtMs: armedAtMs }
    this.armedTaskIds.add(task.id)
    this.armedSlots.set(task.id, arm)
    try {
      await driver.arm(task.id, armedAtMs)
    } catch (error) {
      if (this.armedSlots.get(task.id) === arm) {
        this.armedTaskIds.delete(task.id)
        this.armedSlots.delete(task.id)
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
      getTaskPrewarmer(task.type) !== undefined ||
      (!executors.has(task.type) && hasTaskExecutorOwner(task.type))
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
    this.armedPrewarms.delete(taskId)
    const task = await schedulerDb.getTask(taskId).catch(() => null)
    if (version !== this.lifecycleVersion) return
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
    if (this.armedTaskIds.delete(taskId)) {
      log.debug(`Unscheduled task: ${taskId}`)
    }
    this.armedSlots.delete(taskId)
    void Promise.resolve(this.driver?.disarm(taskId)).catch((error) =>
      log.error(`Failed to disarm task ${taskId}:`, error)
    )
    this.disarmPrewarm(taskId)
  }

  private disarmRetry(taskId: string): void {
    if (this.armedRetries.delete(taskId)) {
      void Promise.resolve(this.driver?.disarm(`retry:${taskId}`)).catch((error) =>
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
    db: SchedulerDatabase = schedulerDb
  ): Promise<void> {
    const now = new Date()
    // The bound is checked again against the row as it is now. The caller read
    // it a moment ago, and a pause or an edit that raised `maxRuns` since then
    // must win over an expiry decided on the older row.
    let settledReason = reason
    const expired = await db.mutateTask(task.id, (current) => {
      if (current.status !== "active") return null
      if (isAtMaxRuns(current)) settledReason = "max-runs-reached"
      else if (isPastEndAt(current, now)) settledReason = "ended"
      else return null
      return {
        status: "expired",
        nextRunAt: undefined,
        lastTerminalReason: settledReason,
        lastTerminalAt: now,
        updatedAt: now,
      }
    })
    if (!expired || !db.isActive()) return
    this.unscheduleTask(task.id)
    this.dropQueuedStarts(task.id, {
      reason: settledReason,
      message: `Not started: the task expired (${settledReason}) before this buffered start ran`,
    })
    log.info(`Task ${task.name} expired (${settledReason})`)
    const handler = taskExpiryHandlers.get(task.type)
    if (handler) {
      try {
        await handler(expired, settledReason)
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
    if (!home.isActive()) {
      throw SchedulerError.executionCancelled(task.name, "scheduler-stopped")
    }
    context = { ...context, home }
    const occurrenceId = context.executionId
      ? undefined
      : scheduledOccurrenceExecutionId({
          taskId: task.id,
          triggerSource: context.triggerSource ?? (retryAttempt > 0 ? "retry" : "schedule"),
          ...(context.scheduledFor ? { scheduledFor: context.scheduledFor } : {}),
        })
    if (!occurrenceId) return this.startTask(task, retryAttempt, context)
    const live = this.liveOccurrence(task, occurrenceId)
    if (live) {
      log.info(`Task ${task.name}: slot already started (${occurrenceId}); not starting it again`)
      return live
    }
    this.occurrenceClaims.add(occurrenceId)
    try {
      const recorded = await home.getExecution(occurrenceId)
      if (
        !home.isActive() ||
        version !== this.lifecycleVersion ||
        taskVersion !== this.getTaskLifecycleVersion(task.id)
      ) {
        // A slot this fire claimed is answered here when only the task
        // changed; a stopped scheduler leaves it to the next start-up.
        if (context.scheduledSlotClaimed && !recorded && home.isActive()) {
          await this.withdrawClaimedSlot(task.id, {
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
        log.info(`Task ${task.name}: slot already ran (${occurrenceId}); not running it again`)
        // A claim on a slot that another path already ran is answered by
        // that row.
        if (context.scheduledSlotClaimed) {
          await home
            .removePendingStarts(task.id, (start) => start.executionId === occurrenceId)
            .catch((error) => log.warn(`Could not clear the claim on ${occurrenceId}:`, error))
        }
        return recorded
      }
      return await this.startTask(task, retryAttempt, { ...context, executionId: occurrenceId })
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
      logs: [this.createLog("info", "This slot is already being started")],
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
    const taskLifecycleVersion = this.getTaskLifecycleVersion(task.id)
    const executionId = context.executionId ?? nanoid()
    const { followed } = context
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
    const stoppingReason = this.stoppingTasks.get(task.id)
    if (stoppingReason) throw SchedulerError.executionCancelled(task.name, stoppingReason)

    // Every run path ends here, so a placeholder for a task that moved to a
    // paired host (ADR-0224) is refused here once, whichever path asked: a
    // retry armed before the move, a workflow node, a chained follow-up. The
    // fire paths are already gated; this is the backstop, and it leaves a row
    // so the refusal is visible rather than silent.
    if (!followed && isOwnedElsewhere(task.owner)) {
      log.warn(`Not running ${task.name} here: it runs on ${task.owner.hostLabel}`)
      return this.createSkippedExecution(
        task,
        {
          id: executionId,
          triggerSource,
          scheduledFor: context.scheduledFor,
          terminalReason: "owned-elsewhere",
          message: `Skipped: this task runs on ${task.owner.hostLabel}`,
          retryAttempt,
        },
        db
      )
    }
    // A task moved here pauses while its device is out of contact (ADR-0275).
    // Read again: a start armed earlier holds the lease as it was then. A
    // person asking for this run on this host is contact enough.
    if (!followed && triggerSource !== "run-now") {
      const { contactLease } = (await db.getTask(task.id)) ?? task
      if (contactLeaseLapsed(contactLease, Date.now())) {
        log.warn(`Not running ${task.name}: its device has been out of contact too long`)
        return this.createSkippedExecution(
          task,
          {
            id: executionId,
            triggerSource,
            scheduledFor: context.scheduledFor,
            terminalReason: CONTACT_LOST_TERMINAL_REASON,
            message: "Skipped: the device this task was moved from has been out of contact",
            retryAttempt,
          },
          db
        )
      }
    }
    // An archived workspace starts no new run, whichever path asked.
    // Skipped, not failed: a failure counts toward auto-pause, and restoring
    // the workspace must be all it takes to run again.
    const archivedWorkspace =
      !followed && taskNamesWorkspace(task) ? await archivedWorkspaceOfTask(task) : null
    if (archivedWorkspace) {
      log.warn(`Not running ${task.name}: its workspace ${archivedWorkspace.id} is archived`)
      return this.createSkippedExecution(
        task,
        {
          id: executionId,
          triggerSource,
          scheduledFor: context.scheduledFor,
          terminalReason: WORKSPACE_ARCHIVED_TERMINAL_REASON,
          message: archivedWorkspaceSkipMessage(archivedWorkspace),
          retryAttempt,
        },
        db
      )
    }
    const isRetryExecution = triggerSource === "retry"
    const retryChainActive = this.retryChains.has(task.id)

    // Overlap policy: decide what happens when this start collides with a
    // running execution (or an active retry chain, which is a continuation of
    // the same logical run).
    const overlapPolicy = resolveOverlapPolicy(task.config)
    const retryBlocked = retryChainActive && !isRetryExecution
    // Bound cross-instance liveness to task timeout + 60s grace so
    // an abandoned row from a crashed peer instance cannot permanently DoS skip.
    const maxLiveAgeMs =
      Math.max(task.config.timeout || DEFAULT_EXECUTION_CONFIG.timeout, 10_000) + 60_000
    const remoteLiveIds =
      !followed &&
      overlapPolicy !== "allow" &&
      !this.isTaskRunning(task.id) &&
      typeof db.listLiveTaskExecutionIds === "function"
        ? (await db.listLiveTaskExecutionIds(task.id, maxLiveAgeMs)).filter(
            (id) => id !== executionId
          )
        : []
    if (
      !followed &&
      overlapPolicy !== "allow" &&
      (this.isTaskRunning(task.id) || remoteLiveIds.length > 0 || retryBlocked)
    ) {
      switch (overlapPolicy) {
        case "queue-one":
        case "queue-all": {
          return this.bufferStart(task, executionId, {
            overlapPolicy,
            triggerSource,
            retryAttempt,
            scheduledFor: context.scheduledFor,
            deferNextRunUpdate: context.deferNextRunUpdate,
            scheduledSlotClaimed: context.scheduledSlotClaimed,
            armedAtMs: context.armedAtMs,
            payloadOverride: context.payloadOverride,
            blockedBy: "overlap",
            home: db,
          })
        }
        case "cancel-previous": {
          if (retryBlocked) {
            // A pending retry timer cannot be aborted safely — treat as skip.
            log.warn(`Task ${task.name} execution skipped due to retry-chain-active`)
            return this.createSkippedExecution(
              task,
              {
                id: executionId,
                triggerSource,
                scheduledFor: context.scheduledFor,
                terminalReason: "retry-chain-active",
                message: "Skipped: retry chain is still active for this task",
                retryAttempt,
              },
              db
            )
          }
          // Abort every running execution of this task, wait for them to
          // actually stop (including already-cancelled runs still draining, A3,
          // and peer-instance runs sharing the account DB, A11), then go on to
          // the host cap with the slot they held given back.
          const epoch = (this.replacementEpochs.get(task.id) ?? 0) + 1
          this.replacementEpochs.set(task.id, epoch)
          const perTask = this.runningByTask.get(task.id)
          const draining = this.drainingByTask.get(task.id)
          const localDisplaced = Array.from(
            new Set([...(perTask?.keys() ?? []), ...(draining ?? [])])
          )
          for (const runningId of localDisplaced) {
            this.executionControllers.get(runningId)?.abort("overlap-cancelled")
          }
          const localSet = new Set(localDisplaced)
          const remoteDisplaced = remoteLiveIds.filter((id) => !localSet.has(id))
          if (remoteDisplaced.length > 0 && this.executionChannel) {
            for (const remoteId of remoteDisplaced) {
              try {
                this.executionChannel.postMessage({
                  type: "execution-cancel-request",
                  executionId: remoteId,
                } satisfies ExecutionCancelRequest)
              } catch {
                // Channel closed — wait loop below will time out honestly.
              }
            }
          }
          log.info(`Task ${task.name}: cancelled previous execution(s) (cancel-previous)`)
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
            return this.createSkippedExecution(
              task,
              {
                id: executionId,
                triggerSource,
                scheduledFor: context.scheduledFor,
                terminalReason: "overlap-skipped",
                message:
                  "Skipped: a newer start replaced this one before it began (cancel-previous)",
                retryAttempt,
              },
              db
            )
          }
          if (!stopped) {
            log.warn(
              `Task ${task.name}: the cancelled execution did not stop; not starting another`
            )
            return this.createSkippedExecution(
              task,
              {
                id: executionId,
                triggerSource,
                scheduledFor: context.scheduledFor,
                terminalReason: "overlap-skipped",
                message: `Skipped: the previous execution did not stop within ${Math.round(
                  CANCEL_PREVIOUS_EXIT_TIMEOUT_MS / 1000
                )}s of being cancelled (cancel-previous)`,
                retryAttempt,
              },
              db
            )
          }
          break
        }
        case "skip":
        default: {
          const terminalReason = retryBlocked ? "retry-chain-active" : "overlap-skipped"
          log.warn(`Task ${task.name} execution skipped due to ${terminalReason}`)
          return this.createSkippedExecution(
            task,
            {
              id: executionId,
              triggerSource,
              scheduledFor: context.scheduledFor,
              terminalReason,
              message:
                terminalReason === "retry-chain-active"
                  ? "Skipped: retry chain is still active for this task"
                  : "Skipped: concurrent execution not allowed (overlap policy: skip)",
              retryAttempt,
            },
            db
          )
        }
      }
    }

    // Host execution cap. Runs AFTER the per-task overlap policy on purpose:
    // `cancel-previous` frees its own slot by aborting the run it collided
    // with, so asking the cap first would block a start that is about to take a
    // slot it already owns. The overlap policy is about this task, the cap is
    // about the host, and the narrower question is answered first.
    // An idle host cannot be over its own ceiling, because `resolveConcurrencyLimit`
    // never answers less than 1. Checking that first keeps the settings read off
    // the overwhelmingly common path, where this fire is the only thing running.
    const runningCount = this.occupiedSlots()
    const concurrencyCap = this.currentConcurrencyCap()
    const admission = decideConcurrencyAdmission({
      runningCount,
      limit: concurrencyCap,
      overlapPolicy,
    })
    if (!followed && !admission.admit) {
      if (admission.disposition === "buffer") {
        // The task asked to queue, so the fire waits for a slot rather than
        // being lost. `drainQueuedStart` is capacity-aware, and a completing
        // run on any task drains whatever is waiting.
        return this.bufferStart(task, executionId, {
          overlapPolicy: overlapPolicy === "queue-one" ? "queue-one" : "queue-all",
          triggerSource,
          retryAttempt,
          scheduledFor: context.scheduledFor,
          deferNextRunUpdate: context.deferNextRunUpdate,
          scheduledSlotClaimed: context.scheduledSlotClaimed,
          armedAtMs: context.armedAtMs,
          payloadOverride: context.payloadOverride,
          blockedBy: "concurrency",
          home: db,
        })
      }
      log.warn(`Task ${task.name} start blocked: host concurrency cap (${concurrencyCap}) reached`)
      return this.createSkippedExecution(
        task,
        {
          id: executionId,
          triggerSource,
          scheduledFor: context.scheduledFor,
          terminalReason: "concurrency-blocked",
          message: admission.message,
          retryAttempt,
        },
        db
      )
    }

    const hooks = getPluginEventHooks()
    const hasPreRunGate = !followed && hooks.hasAnyHook("onScheduledTaskBeforeRun")
    // Reserve the host/task slot while a bounded plugin pre-run gate is pending.
    const originExecutionId =
      context.originExecutionId ?? (retryAttempt === 0 ? executionId : undefined)
    const execution: TaskExecution = {
      id: executionId,
      taskId: task.id,
      taskName: task.name,
      taskType: task.type,
      status: hasPreRunGate ? "pending" : "running",
      input: task.payload,
      retryAttempt,
      ...(originExecutionId ? { originExecutionId } : {}),
      scheduledFor: context.scheduledFor,
      triggerSource,
      startedAt: startTime,
      logs: [this.createLog("info", `Starting task execution (attempt ${retryAttempt + 1})`)],
      ...(followed
        ? {
            input: followed.execution.input ?? task.payload,
            ...(followed.execution.phases ? { phases: followed.execution.phases } : {}),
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
    // The run whose end is this execution's end, once there is one.
    let followedRunId = followed?.runId
    // Nothing more is recorded here: the next start-up waits for the followed
    // run again, or another tab recorded its end first.
    let leftToOthers = false
    const leftForNextStart = () =>
      followedRunId !== undefined && controller.signal.reason === SCHEDULER_STOPPED_REASON
    // An edit or a pause calls off a start. A run that is already going is past that.
    const calledOff = () =>
      !followed && taskLifecycleVersion !== this.getTaskLifecycleVersion(task.id)

    const controller = new AbortController()
    this.executionControllers.set(executionId, controller)
    if (!this.staleExecutionsReconciled) {
      this.postBootExecutionIds.add(executionId)
    }
    this.trackRunning(execution)
    let executorWork: Promise<unknown> | undefined
    let executorWorkSettled = false
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    this.executionReleases.set(executionId, released)
    const supportsPreDispatch = typeof db.markExecutionDispatched === "function"
    let createExecutionError: unknown
    try {
      if (followed) {
        await db.updateExecution(execution)
      } else if (overlapPolicy !== "allow" && typeof db.createExclusiveExecution === "function") {
        await db.createExclusiveExecution(execution, {
          maxLiveAgeMs,
          ...(supportsPreDispatch ? { preDispatch: true } : {}),
        })
      } else if (supportsPreDispatch) {
        await db.createExecution(execution, { preDispatch: true })
      } else {
        await db.createExecution(execution)
      }
    } catch (error) {
      if (isSchedulerOverlapConflictError(error)) {
        // Under `cancel-previous`, if two instances raced past the
        // initial probe simultaneously, request cancellation of the winning peer
        // execution, wait for it to release, and retry exclusive admission once.
        let admittedAfterRetry = false
        if (
          overlapPolicy === "cancel-previous" &&
          typeof db.createExclusiveExecution === "function"
        ) {
          const conflictingId = (error as { conflictingExecutionId?: string })
            .conflictingExecutionId
          if (conflictingId && this.executionChannel) {
            try {
              this.executionChannel.postMessage({
                type: "execution-cancel-request",
                executionId: conflictingId,
              } satisfies ExecutionCancelRequest)
            } catch {
              // Channel closed; wait below will time out honestly.
            }
          }
          const stopped = conflictingId
            ? await this.awaitRemoteReleased(
                task.id,
                [conflictingId],
                CANCEL_PREVIOUS_EXIT_TIMEOUT_MS,
                db
              )
            : false
          if (stopped && atHome() && executionLifecycleVersion === this.lifecycleVersion) {
            try {
              await db.createExclusiveExecution(execution, {
                maxLiveAgeMs,
                ...(supportsPreDispatch ? { preDispatch: true } : {}),
              })
              admittedAfterRetry = true
            } catch (retryErr) {
              if (!isSchedulerOverlapConflictError(retryErr)) {
                createExecutionError = retryErr
              }
            }
          }
        }
        if (!admittedAfterRetry && createExecutionError === undefined) {
          this.untrackRunning(execution)
          this.executionControllers.delete(executionId)
          release()
          if (this.executionReleases.get(executionId) === released) {
            this.executionReleases.delete(executionId)
          }
          if (overlapPolicy === "queue-one" || overlapPolicy === "queue-all") {
            return this.bufferStart(task, executionId, {
              overlapPolicy,
              triggerSource,
              retryAttempt,
              scheduledFor: context.scheduledFor,
              deferNextRunUpdate: context.deferNextRunUpdate,
              scheduledSlotClaimed: context.scheduledSlotClaimed,
              armedAtMs: context.armedAtMs,
              payloadOverride: context.payloadOverride,
              blockedBy: "overlap",
              home: db,
            })
          }
          return this.createSkippedExecution(
            task,
            {
              id: executionId,
              triggerSource,
              scheduledFor: context.scheduledFor,
              terminalReason: "overlap-skipped",
              message:
                overlapPolicy === "cancel-previous"
                  ? "Skipped: another instance started this task concurrently (cancel-previous)"
                  : "Skipped: concurrent execution not allowed (overlap policy: skip)",
              retryAttempt,
            },
            db
          )
        }
      } else {
        createExecutionError = error
      }
    }
    /** Turn a failed attempt into a scheduled retry, when the task has one left. */
    const prepareRetry = (): PendingRetry | undefined => {
      if (
        retryAttempt >= task.config.maxRetries ||
        followed?.finalAttempt ||
        taskLifecycleVersion !== this.getTaskLifecycleVersion(task.id)
      ) {
        return undefined
      }
      const delay = this.calculateRetryDelay(task.config, retryAttempt)
      const availableAt = new Date(Date.now() + delay)
      shouldRetry = true
      execution.retryScheduledAt = availableAt
      execution.terminalReason = "retry-scheduled"
      execution.logs.push(
        this.createLog(
          "info",
          `Scheduling retry ${retryAttempt + 1}/${task.config.maxRetries} in ${Math.round(delay / 1000)}s`
        )
      )
      this.retryChains.add(task.id)
      return {
        kind: "retry",
        executionId: nanoid(),
        failedExecutionId: executionId,
        originExecutionId: originExecutionId ?? executionId,
        ...(context.scheduledFor ? { scheduledFor: context.scheduledFor } : {}),
        attempt: retryAttempt + 1,
        availableAt,
        ...(context.scheduledSlotClaimed ? { scheduledSlotClaimed: true } : {}),
        ...(context.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
        ...(context.payloadOverride ? { payloadOverride: context.payloadOverride } : {}),
      }
    }
    /**
     * Record the retry, or for a followed run its end and the retry in one
     * write, before anything is counted or announced, then arm the retry. False
     * when this scheduler has nothing more to record about the execution.
     */
    const recordOutcome = async (retry: PendingRetry | undefined): Promise<boolean> => {
      const kept = retry ? durableRetry(retry) : undefined
      if (followedRunId) {
        await this.settleQuietly(execution, "record the end of the run it followed", async () => {
          leftToOthers = !(await db.settleFollowedExecution(execution, kept))
        })
      } else if (kept) {
        await this.persistPendingRetry(execution, kept, db)
      }
      // Armed only for the account that recorded it.
      if (leftToOthers || !atHome()) return false
      if (retry) {
        await this.scheduleRetry(task, retry, executionLifecycleVersion, taskLifecycleVersion)
      }
      return true
    }
    try {
      if (createExecutionError !== undefined) throw createExecutionError
      const allowed =
        !hasPreRunGate || (await hooks.dispatchScheduledTaskBeforeRun(task.id, executionId))
      if (leftForNextStart()) {
        leftToOthers = true
        return execution
      }
      const stale =
        !atHome() ||
        controller.signal.aborted ||
        executionLifecycleVersion !== this.lifecycleVersion ||
        calledOff()
      if (!allowed || stale) {
        execution.status = stale ? "cancelled" : "skipped"
        execution.terminalReason = !atHome()
          ? "scheduler-stopped"
          : stale
            ? "user-cancelled"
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
      execution.status = "running"
      if (hasPreRunGate) {
        if (supportsPreDispatch) await db.updateExecution(execution, { preDispatch: true })
        else await db.updateExecution(execution)
      }
      this.broadcastExecutionStatus(task, execution)
      context.onAccepted?.(execution)

      // Notify start
      if (!followed && task.notification.onStart && atHome()) {
        await notifyTaskEvent(task, execution, "start")
      }

      // Dispatch plugin hook for task start
      if (!followed) {
        try {
          getPluginLifecycleHooks().dispatchOnScheduledTaskStart(task.id, executionId)
        } catch {
          /* plugin system may not be initialized */
        }
      }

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

      // Commit the dispatch boundary right before invoking the executor so a
      // crash anywhere above (plugin gate, start notification, executor chunk
      // load, or boot-registration wait) leaves the claimed slot recoverable
      // instead of permanently cancelled without ever running (#12).
      if (!refusedByHost && supportsPreDispatch && !followed) {
        if (
          !atHome() ||
          controller.signal.aborted ||
          executionLifecycleVersion !== this.lifecycleVersion ||
          taskLifecycleVersion !== this.getTaskLifecycleVersion(task.id)
        ) {
          throw SchedulerError.executionCancelled(
            task.id,
            !atHome() || executionLifecycleVersion !== this.lifecycleVersion
              ? "scheduler-stopped"
              : "user-cancelled"
          )
        }
        await db.markExecutionDispatched(execution)
      }

      provideFollowedRunHost(controller.signal, {
        ...(followed ? { runId: followed.runId } : {}),
        follow: async (runId) => {
          // Set first: a stop that lands during the write finds the record too.
          followedRunId = runId
          const override = context.payloadOverride
            ? durablePayloadOverride(context.payloadOverride)
            : undefined
          try {
            await db.addPendingStart(task.id, {
              kind: "follow",
              executionId,
              runId,
              triggerSource,
              startedAt: startTime,
              attempt: retryAttempt,
              ...(originExecutionId ? { originExecutionId } : {}),
              ...(context.scheduledFor ? { scheduledFor: context.scheduledFor } : {}),
              ...(context.scheduledSlotClaimed ? { scheduledSlotClaimed: true } : {}),
              ...(context.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
              ...(override ? { payloadOverride: override } : {}),
              ...(override === null ? { finalAttempt: true } : {}),
            })
          } catch (error) {
            followedRunId = undefined
            log.warn(`Task ${task.name}: could not record the run ${runId} it waits for:`, {
              error: String(error),
            })
            return false
          }
          return true
        },
        park: () => this.parkExecution(executionId, controller.signal),
      })

      // Execute with timeout (controller is shared with cancel-previous aborts)
      const result: TaskExecutorResult =
        refusedByHost ??
        (await this.executeWithTimeout(
          (signal) => {
            if (!atHome() || executionLifecycleVersion !== this.lifecycleVersion || calledOff()) {
              throw SchedulerError.executionCancelled(
                task.id,
                !atHome() || executionLifecycleVersion !== this.lifecycleVersion
                  ? "scheduler-stopped"
                  : "user-cancelled"
              )
            }
            const work = executor(task, execution, signal)
            executorWork = work
            void work.then(
              () => {
                executorWorkSettled = true
              },
              () => {
                executorWorkSettled = true
              }
            )
            return work
          },
          task.config.timeout,
          controller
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
      if (result.delivery) execution.delivery = result.delivery
      execution.error = result.success
        ? undefined
        : result.error || "Executor returned unsuccessful result"
      execution.completedAt = new Date()
      execution.duration = execution.completedAt.getTime() - startTime.getTime()
      execution.terminalReason =
        result.terminalReason ?? (result.success ? "completed" : "executor-failure")
      // An unattended turn that stopped at a permission wall. Not a crash: it
      // is waiting on a person, and a retry would replay the same turn into
      // the same wall. It still settles `failed` (the work was not done), but
      // it is announced, handed to plugins and retried differently below.
      const needsApproval = !result.success && execution.terminalReason === "needs-approval"
      execution.logs.push(
        this.createLog(
          result.success ? "info" : needsApproval ? "warn" : "error",
          result.success
            ? "Task completed successfully"
            : needsApproval
              ? `Task needs approval: ${execution.error}`
              : `Task failed: ${execution.error}`
        )
      )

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
      await this.settleQuietly(execution, "update the task's statistics", () =>
        this.updateTaskStats(task, execution, context.scheduledSlotClaimed === true, db)
      )
      if (!atHome()) return execution

      // Condition monitoring (notify-only-on-change digest & declarative stop
      // condition) runs after stats are recorded so the latest monitorState is
      // persisted before notifying or auto-pausing.
      let monitorOutcome: MonitorEvaluationResult | null = null
      let conditionStopped = false
      if (result.success && (task.notification.notifyOnlyOnChange || task.config.stopCondition)) {
        await this.settleQuietly(execution, "evaluate task monitor conditions", async () => {
          const currentRow = (await db.getTask(task.id)) ?? task
          monitorOutcome = evaluateMonitorOutcome({
            task: currentRow,
            output: result.output,
            now: execution.completedAt ?? new Date(),
          })
          const evaluated = monitorOutcome
          const pausedAt = execution.completedAt ?? new Date()
          await db.mutateTask(task.id, (current) => {
            const updates: Partial<ScheduledTask> = {
              monitorState: evaluated.nextMonitorState,
              updatedAt: pausedAt,
            }
            if (evaluated.stopTriggered && current.status === "active") {
              conditionStopped = true
              updates.status = "paused"
              updates.nextRunAt = undefined
              updates.lastTerminalReason = "condition-met"
              updates.lastTerminalAt = pausedAt
            }
            return updates
          })
          if (conditionStopped) {
            this.invalidateTaskLifecycle(task.id)
            this.unscheduleTask(task.id)
            this.dropQueuedStarts(task.id, {
              reason: "condition-met",
              message:
                "Not started: the task's stop condition was met before this buffered start ran",
            })
            execution.logs.push(
              this.createLog("info", "Stop condition satisfied; task paused automatically")
            )
            if (currentRow.promotion) {
              await this.syncPromotedOsTaskEnabled(currentRow, false)
            }
          }
        })
      }
      if (!atHome()) return execution

      // Notify completion and persist delivery ledger separately from execution outcome.
      if (result.success && task.notification.onComplete) {
        if (monitorOutcome && !(monitorOutcome as MonitorEvaluationResult).shouldNotify) {
          const nowMs = Date.now()
          execution.delivery = {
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
          }
          execution.logs.push(
            this.createLog("info", "Completion notification suppressed: output unchanged")
          )
          await this.settleQuietly(execution, "record suppressed delivery state", async () => {
            if (atHome()) await db.updateExecution(execution)
          })
        } else {
          await this.settleQuietly(execution, "send the completion notification", async () => {
            await notifyTaskEvent(task, execution, "complete")
            if (execution.delivery && atHome()) {
              await db.updateExecution(execution)
            }
          })
        }
      } else if (execution.status === "failed" && !shouldRetry && task.notification.onError) {
        await this.settleQuietly(execution, "send the failure notification", async () => {
          await notifyTaskEvent(task, execution, needsApproval ? "needs-approval" : "error")
          if (execution.delivery && atHome()) {
            await db.updateExecution(execution)
          }
        })
      }
      if (!atHome()) return execution

      // Emit scheduler events for event-triggered task chaining
      const eventType = result.success ? (`${task.type}:completed` as const) : undefined
      if (eventType) {
        emitSchedulerEvent(
          eventType === "workflow:completed" ||
            eventType === "agent:completed" ||
            eventType === "backup:completed" ||
            eventType === "sync:completed" ||
            eventType === "goal:completed" ||
            eventType === "agent-team:completed" ||
            eventType === "plan:completed"
            ? eventType
            : "custom",
          {
            taskId: task.id,
            taskName: task.name,
            executionId: execution.id,
            output: result.output,
          },
          task.type
        ).catch((err) => log.error("Failed to emit post-execution event:", err))
      }

      // Dispatch plugin hooks for completion/failure
      try {
        if (result.success) {
          getPluginLifecycleHooks().dispatchOnScheduledTaskComplete(task.id, executionId, {
            success: true,
            output: result.output,
          })
        } else {
          getPluginLifecycleHooks().dispatchOnScheduledTaskError(
            task.id,
            executionId,
            needsApproval
              ? SchedulerError.needsApproval(task.name, execution.error ?? "", result.output)
              : new Error(execution.error || "Unknown error")
          )
        }
      } catch {
        /* plugin system may not be initialized */
      }

      log.info(
        `Task ${task.name} ${result.success ? "completed" : needsApproval ? "needs approval" : "failed"} in ${execution.duration}ms`
      )

      // Trigger dependent tasks on success
      if (result.success) {
        this.triggerDependentTasks(task, "success").catch((err) => {
          log.error("Failed to trigger dependent tasks:", err)
        })
      }
    } catch (error) {
      if (leftForNextStart()) {
        leftToOthers = true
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
        this.createLog(isCancelled ? "warn" : "error", `Execution error: ${errorMessage}`)
      )
      holdSwitch()

      log.error(`Task ${task.name} failed with error:`, error)
      if (!atHome()) return execution

      // Handle retry with exponential backoff + jitter.
      // Timeouts, overlap-cancellations, and non-retryable terminal reasons
      // (such as uncertain downstream delivery) are terminal — never retried.
      const isTimeout = error instanceof SchedulerError && error.code === "EXECUTION_TIMEOUT"
      const retryable =
        !isTimeout && !isCancelled && isRetryableTerminalReason(execution.terminalReason)
      if (!(await recordOutcome(retryable ? prepareRetry() : undefined))) return execution

      // Dispatch plugin hook for error
      try {
        getPluginLifecycleHooks().dispatchOnScheduledTaskError(
          task.id,
          executionId,
          new Error(errorMessage)
        )
      } catch {
        /* plugin system may not be initialized */
      }

      // Notify error, once per chain of attempts.
      if (task.notification.onError && !shouldRetry) {
        await this.settleQuietly(execution, "send the failure notification", async () => {
          await notifyTaskEvent(task, execution, "error")
          if (execution.delivery && atHome()) {
            await db.updateExecution(execution)
          }
        })
      }
      if (!atHome()) return execution

      await this.settleQuietly(execution, "update the task's statistics", () =>
        this.updateTaskStats(task, execution, context.scheduledSlotClaimed === true, db)
      )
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
        const stillDraining = executorWork !== undefined && !executorWorkSettled
        if (stillDraining) {
          this.trackDraining(task.id, executionId)
        }
        void Promise.resolve(executorWork)
          .catch(() => undefined)
          .then(() => {
            if (stillDraining) {
              this.untrackDraining(task.id, executionId)
            }
            release()
            if (this.executionReleases.get(executionId) === released) {
              this.executionReleases.delete(executionId)
            }
            if (
              stillDraining &&
              !shouldRetry &&
              executionLifecycleVersion === this.lifecycleVersion &&
              atHome()
            ) {
              this.drainQueuedStart(task.id)
            }
          })
        if (leftToOthers || !atHome()) {
          this.retryChains.delete(task.id)
          if (executionLifecycleVersion === this.lifecycleVersion && atHome()) {
            this.drainQueuedStart(task.id)
          }
          return execution
        }
        try {
          await db.updateExecution(execution)
        } catch (error) {
          // The run is over whatever its row says. Keep settling it: the next
          // slot, the drain and the follow-ups below must not wait on a write
          // that failed. A row left `running` is reconciled on the next boot.
          log.error(`Could not record the outcome of ${task.name} (${executionId}):`, error)
        }
        if (atHome()) this.broadcastExecutionStatus(task, execution)

        if (!shouldRetry) {
          this.retryChains.delete(task.id)

          if (executionLifecycleVersion !== this.lifecycleVersion || !atHome()) {
            return execution
          }

          // Forward failure chain fires only on a *terminal* failure (cancelled
          // runs were displaced, not failed — they trigger nothing).
          if (execution.status === "failed") {
            this.triggerDependentTasks(task, "failure").catch((err) => {
              log.error("Failed to trigger failure-chain tasks:", err)
            })
          }

          // Workflow fan-out for `trigger.scheduler.taskCompleted`. This is the
          // settle chokepoint: the row is committed, retries are excluded, and
          // every task type and every terminal status passes through here.
          // `emitSchedulerEvent` cannot stand in for it, because that one fires
          // only on success and collapses the type into a hard-coded subset, so
          // a failed task emits nothing at all.
          void import("./task-completion-linkage")
            .then(({ dispatchScheduledTaskSettled }) =>
              atHome() ? dispatchScheduledTaskSettled(task, execution) : undefined
            )
            .catch((err) => {
              log.warn?.("Failed to fan a settled task out to workflows:", err)
            })

          try {
            if (task.trigger.type === "once" && isDeferredFire(task, execution)) {
              await this.keepDeferredOneTimeTask(
                task,
                db,
                executionLifecycleVersion,
                taskLifecycleVersion
              )
            } else if (context.scheduledSlotClaimed) {
              await this.finalizeClaimedScheduledRun(task, db)
            } else if (!context.deferNextRunUpdate) {
              const referenceDate = execution.scheduledFor ?? execution.startedAt
              await this.updateNextRunTime(
                task,
                { fromDate: referenceDate, intervalBase: referenceDate },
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
          if (atHome()) this.drainQueuedStart(task.id)
        }
      } finally {
        releaseSwitch?.()
      }
    }

    return execution
  }

  /**
   * Abort all running/draining executions for `taskId` and loop until none
   * remain (while `stoppingTasks` blocks new starts), bounded by `timeoutMs`.
   * On timeout, re-arms the timer cleanly because retries, queues, and
   * `taskLifecycleVersion` were left untouched (W02).
   */
  private async drainTaskExecutions(
    home: SchedulerDatabase,
    taskId: string,
    abortReason: TaskDrainReason,
    timeoutMs: number
  ): Promise<void> {
    this.stoppingTasks.set(taskId, abortReason)
    this.unscheduleTask(taskId)
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const activeIds = new Set<string>()
      const running = this.runningByTask.get(taskId)
      for (const executionId of running ? Array.from(running.keys()) : []) {
        activeIds.add(executionId)
        this.executionControllers.get(executionId)?.abort(abortReason)
      }
      for (const executionId of this.drainingByTask.get(taskId) ?? []) {
        activeIds.add(executionId)
      }
      if (activeIds.size === 0) return
      const remaining = Math.max(0, deadline - Date.now())
      await this.confirmTaskStopped(home, taskId, activeIds, remaining)
    }
  }

  /** A failed handoff or deletion leaves the original owner responsible for future slots. */
  private async confirmTaskStopped(
    home: SchedulerDatabase,
    taskId: string,
    activeIds: Set<string>,
    timeoutMs: number
  ): Promise<void> {
    const version = this.lifecycleVersion
    const taskVersion = this.getTaskLifecycleVersion(taskId)
    if (await this.awaitReleased([...activeIds], timeoutMs)) return
    await this.rearmAfterFailedDrain(home, taskId, version, taskVersion)
    throw new Error(`scheduled_task_still_running: task ${taskId} did not stop in time`)
  }

  private async rearmAfterFailedDrain(
    home: SchedulerDatabase,
    taskId: string,
    version: number,
    taskVersion: number
  ): Promise<void> {
    // Release the draining barrier before deciding whether to re-arm so a
    // still-active local task resumes cleanly while paused/transferred tasks stay disarmed.
    this.stoppingTasks.delete(taskId)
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
  private async settleQuietly(
    execution: TaskExecution,
    what: string,
    step: () => Promise<unknown>
  ): Promise<void> {
    try {
      await step()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.error(`Task ${execution.taskName}: could not ${what}:`, error)
      execution.logs.push(this.createLog("warn", `Could not ${what}: ${message}`))
    }
  }

  /**
   * Record a scheduled retry on its task, so a restart before it runs arms it
   * again (`recoverPendingStarts`). The in-memory timer still runs it in this
   * process; a failure to record it costs only the restart guarantee.
   */
  private async persistPendingRetry(
    execution: TaskExecution,
    retry: PendingRetry,
    db: SchedulerDatabase = schedulerDb
  ): Promise<void> {
    await this.settleQuietly(execution, "record the scheduled retry", () =>
      db.addPendingStart(execution.taskId, retry)
    )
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

  /** Forget a scheduled retry that will not run. */
  private forgetPendingRetry(taskId: string, executionId: string): void {
    void schedulerDb
      .removePendingStarts(taskId, (start) => start.executionId === executionId)
      .catch((error) => log.warn(`Could not forget the retry ${executionId} of ${taskId}:`, error))
  }

  /** Start one scheduled retry of `task`, with the arguments the failed attempt had. */
  private runRetry(task: ScheduledTask, retry: PendingRetry, armedAtMs?: number) {
    return this.executeTask(withPayloadOverride(task, retry.payloadOverride), retry.attempt, {
      triggerSource: "retry",
      scheduledFor: retry.scheduledFor ?? retry.availableAt,
      originExecutionId: retry.originExecutionId ?? retry.failedExecutionId,
      deferNextRunUpdate: retry.deferNextRunUpdate,
      scheduledSlotClaimed: retry.scheduledSlotClaimed,
      ...(armedAtMs !== undefined ? { armedAtMs } : {}),
      executionId: retry.executionId,
      ...(retry.payloadOverride ? { payloadOverride: retry.payloadOverride } : {}),
    })
  }

  private async scheduleRetry(
    task: ScheduledTask,
    retry: PendingRetry,
    lifecycleVersion: number,
    taskLifecycleVersion: number
  ): Promise<void> {
    const { executionId } = retry
    const fireRetry = () => {
      // A stopped scheduler keeps the retry for the next start-up.
      if (lifecycleVersion !== this.lifecycleVersion) {
        this.retryChains.delete(task.id)
        return
      }
      if (taskLifecycleVersion !== this.getTaskLifecycleVersion(task.id)) {
        this.retryChains.delete(task.id)
        this.forgetPendingRetry(task.id, executionId)
        return
      }

      void schedulerDb
        .getTask(task.id)
        .then((latest) => {
          if (lifecycleVersion !== this.lifecycleVersion) {
            this.retryChains.delete(task.id)
            return
          }
          if (
            !latest ||
            latest.status !== "active" ||
            taskLifecycleVersion !== this.getTaskLifecycleVersion(task.id)
          ) {
            this.retryChains.delete(task.id)
            if (latest) this.forgetPendingRetry(task.id, executionId)
            return
          }
          if (!this.isTimingAuthorityFor(latest)) {
            this.retryChains.delete(task.id)
            return
          }
          return this.runRetry(latest, retry)
        })
        .catch((err) => {
          this.retryChains.delete(task.id)
          log.error(`Retry failed for task ${task.name}:`, err)
        })
    }

    let consumed = false
    const consume = (): boolean => {
      if (consumed) return false
      consumed = true
      return true
    }

    const timer = setTimeout(
      () => {
        const timers = this.retryTimers.get(task.id)
        timers?.delete(timer)
        if (timers?.size === 0) this.retryTimers.delete(task.id)
        if (this.armedRetries.get(task.id)?.retry.executionId === executionId) {
          this.disarmRetry(task.id)
        }
        if (!consume()) return
        fireRetry()
      },
      Math.max(0, retry.availableAt.getTime() - Date.now())
    )
    unrefTimer(timer as unknown as ReturnType<typeof setInterval>)

    const timers = this.retryTimers.get(task.id) ?? new Set()
    timers.add(timer)
    this.retryTimers.set(task.id, timers)

    const driver = this.driver
    if (driver && this.driverReady && this.isTimingAuthorityFor(task)) {
      const fireAtMs = retry.availableAt.getTime()
      const entry = { fireAtMs, retry, lifecycleVersion, taskLifecycleVersion, timer, consume }
      this.armedRetries.set(task.id, entry)
      try {
        await driver.arm(`retry:${task.id}`, fireAtMs)
      } catch (error) {
        if (this.armedRetries.get(task.id) === entry) {
          this.armedRetries.delete(task.id)
        }
        log.warn(`Timing driver could not arm retry for ${task.name}; falling back to timer:`, {
          error,
        })
      }
    }
  }

  private async handleRetryDue(taskId: string, firedAtMs: number, version: number): Promise<void> {
    if (version !== this.lifecycleVersion) return
    const armed = this.armedRetries.get(taskId)
    if (!armed || armed.fireAtMs !== firedAtMs) return
    this.armedRetries.delete(taskId)
    if (armed.timer) {
      clearTimeout(armed.timer)
      const timers = this.retryTimers.get(taskId)
      timers?.delete(armed.timer)
      if (timers?.size === 0) this.retryTimers.delete(taskId)
    }
    if (!armed.consume()) return

    if (armed.lifecycleVersion !== this.lifecycleVersion) {
      this.retryChains.delete(taskId)
      return
    }
    if (armed.taskLifecycleVersion !== this.getTaskLifecycleVersion(taskId)) {
      this.retryChains.delete(taskId)
      this.forgetPendingRetry(taskId, armed.retry.executionId)
      return
    }

    const latest = await schedulerDb.getTask(taskId)
    if (version !== this.lifecycleVersion || armed.lifecycleVersion !== this.lifecycleVersion) {
      this.retryChains.delete(taskId)
      return
    }
    if (
      !latest ||
      latest.status !== "active" ||
      armed.taskLifecycleVersion !== this.getTaskLifecycleVersion(taskId)
    ) {
      this.retryChains.delete(taskId)
      if (latest) this.forgetPendingRetry(taskId, armed.retry.executionId)
      return
    }
    if (!this.isTimingAuthorityFor(latest)) {
      this.retryChains.delete(taskId)
      return
    }

    try {
      await this.runRetry(latest, armed.retry, firedAtMs)
    } catch (err) {
      this.retryChains.delete(taskId)
      log.error(`Retry failed for task ${latest.name}:`, err)
    }
  }

  private getTaskLifecycleVersion(taskId: string): number {
    return this.taskLifecycleVersions.get(taskId) ?? 0
  }

  private invalidateTaskLifecycle(taskId: string): void {
    this.taskLifecycleVersions.set(taskId, this.getTaskLifecycleVersion(taskId) + 1)
  }

  /**
   * Drop every start buffered for a task, including one the drain is holding,
   * and settle each one's row under `disposition`. A deleted task's rows went
   * with it, so nothing is written for one.
   */
  private dropQueuedStarts(taskId: string, disposition: QueueDropDisposition): void {
    this.queueEpochs.set(taskId, (this.queueEpochs.get(taskId) ?? 0) + 1)
    this.queueDrops.set(taskId, disposition)
    const dropped = this.queues.get(taskId) ?? []
    this.queues.delete(taskId)
    if (dropped.length > 0) void this.settleDroppedStarts(taskId, dropped, disposition)
    // Also drop/settle any durable queued starts persisted on the task row
    // that were not yet loaded into memory (e.g. paused while boot replay held).
    if (disposition !== "deleted") {
      const droppedIds = new Set(dropped.map((entry) => entry.executionId))
      void this.settleUnloadedDurableQueuedStarts(taskId, droppedIds, disposition)
    }
  }

  private async settleUnloadedDurableQueuedStarts(
    taskId: string,
    alreadySettledIds: ReadonlySet<string>,
    disposition: Exclude<QueueDropDisposition, "deleted">
  ): Promise<void> {
    const home = schedulerDb.pinned()
    if (!home.isActive()) return
    try {
      const rows = await home.listTasksWithPendingStarts()
      const match = rows.find((row) => row.task.id === taskId)
      if (!match) return
      const leftover = match.pending.filter(
        (start): start is PendingQueuedStart =>
          start.kind === "queued" && !alreadySettledIds.has(start.executionId)
      )
      for (const start of leftover) {
        if (!home.isActive()) return
        await this.createSettledExecution(
          match.task,
          {
            id: start.executionId,
            status: "cancelled",
            triggerSource: start.triggerSource,
            scheduledFor: start.scheduledFor,
            terminalReason: disposition.reason,
            message: disposition.message,
          },
          home
        )
      }
    } catch (error) {
      if (!isSchedulerDatabaseMovedError(error)) {
        log.warn(`Could not settle durable queued starts of ${taskId}:`, {
          error: String(error),
        })
      }
    }
  }

  /** Write what became of starts that left a buffer without running. */
  private async settleDroppedStarts(
    taskId: string,
    starts: readonly QueuedStart[],
    disposition: QueueDropDisposition
  ): Promise<void> {
    if (disposition === "deleted") return
    for (const start of starts) {
      const db = start.home ?? schedulerDb
      if (!db.isActive()) continue
      const task = await db.getTask(taskId).catch(() => null)
      if (!task || !db.isActive()) continue
      try {
        await this.createSettledExecution(
          task,
          {
            id: start.executionId,
            status: "cancelled",
            triggerSource: start.triggerSource,
            scheduledFor: start.scheduledFor,
            terminalReason: disposition.reason,
            message: disposition.message,
          },
          db
        )
      } catch (error) {
        log.warn(`Could not settle the dropped start ${start.executionId}:`, {
          error: String(error),
        })
      }
    }
  }

  /**
   * Cancel a task's scheduled retries, in memory and on its row, so a restart
   * does not bring back a retry a pause or an edit already called off.
   */
  private clearTaskRetries(taskId: string): void {
    this.disarmRetry(taskId)
    const timers = this.retryTimers.get(taskId)
    if (timers) {
      for (const timer of timers) clearTimeout(timer)
      this.retryTimers.delete(taskId)
    }
    this.retryChains.delete(taskId)
    void schedulerDb
      .removePendingStarts(taskId, (start) => start.kind === "retry")
      .catch((error) => log.warn(`Could not cancel the scheduled retries of ${taskId}:`, error))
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
    options: {
      overlapPolicy: "queue-one" | "queue-all"
      triggerSource: TaskExecutionTriggerSource
      retryAttempt: number
      scheduledFor?: Date
      deferNextRunUpdate?: boolean
      scheduledSlotClaimed?: boolean
      armedAtMs?: number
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
      triggerSource,
      scheduledFor: options.scheduledFor,
      deferNextRunUpdate: options.deferNextRunUpdate,
      scheduledSlotClaimed: options.scheduledSlotClaimed,
      ...(options.armedAtMs !== undefined ? { armedAtMs: options.armedAtMs } : {}),
      executionId,
      ...(options.payloadOverride ? { payloadOverride: options.payloadOverride } : {}),
      home: db,
    }

    if (overlapPolicy === "queue-one") {
      // Newest wins: any displaced pending start is dropped as skipped. The
      // buffer is replaced before anything is awaited, so starts arriving
      // together each displace exactly what was there when they arrived:
      // every displaced start is recorded once, and none is overwritten
      // without a record.
      this.queues.set(task.id, [queuedStart])
      for (const displaced of queue) {
        const displacedDb = displaced.home ?? db
        if (!displacedDb.isActive()) continue
        // The displaced start's placeholder id was handed to whoever asked for
        // it, so its skipped row reuses that id: the caller's id resolves to a
        // row that says what happened, rather than to nothing.
        await this.createSkippedExecution(
          task,
          {
            id: displaced.executionId,
            triggerSource: displaced.triggerSource,
            scheduledFor: displaced.scheduledFor,
            terminalReason: "overlap-skipped",
            message: "Skipped: displaced by a newer buffered start (queue-one)",
          },
          displacedDb
        )
      }
      log.debug(`Task ${task.name} start buffered (queue-one, blocked by ${blockedBy})`)
      return this.persistBufferedStart(task, executionId, queuedStart, db)
    }

    const maxQueueSize = Math.max(
      1,
      task.config.maxQueueSize ?? DEFAULT_EXECUTION_CONFIG.maxQueueSize ?? 10
    )
    if (queue.length >= maxQueueSize) {
      log.warn(`Task ${task.name} start dropped: queue full (${maxQueueSize})`)
      return this.createSkippedExecution(
        task,
        {
          id: executionId,
          triggerSource,
          scheduledFor: options.scheduledFor,
          terminalReason: overflowReason,
          message: `Skipped: start buffer full (queue-all, max ${maxQueueSize})`,
          retryAttempt,
        },
        db
      )
    }

    queue.push(queuedStart)
    this.queues.set(task.id, queue)
    log.debug(
      `Task ${task.name} start buffered (queue-all, ${queue.length} pending, blocked by ${blockedBy})`
    )
    return this.persistBufferedStart(task, executionId, queuedStart, db)
  }

  /**
   * The placeholder a buffered start is answered with, written as a row so its
   * id resolves at once and a restart can say what became of it. A claimed
   * slot is not written here: its claim is already durable on the task, and a
   * restart decides it by the task's missed-run policy instead
   * (`recoverPendingStarts`).
   */
  private async persistBufferedStart(
    task: ScheduledTask,
    executionId: string,
    queued: QueuedStart,
    db: SchedulerDatabase = schedulerDb
  ): Promise<TaskExecution> {
    const placeholder = this.createQueuedPlaceholderExecution(task, executionId, queued)
    if (!queued.scheduledSlotClaimed && db.isActive()) {
      const pendingQueued = buildPendingQueuedStart({
        task,
        executionId,
        triggerSource: queued.triggerSource,
        queuedAt: placeholder.startedAt,
        scheduledFor: queued.scheduledFor,
        deferNextRunUpdate: queued.deferNextRunUpdate,
        payloadOverride: queued.payloadOverride,
      })
      try {
        await db.recordBufferedStart(placeholder, pendingQueued ?? undefined)
      } catch (error) {
        // The start still waits in memory; only its durable record is missing.
        log.warn(`Could not record the buffered start ${executionId} of ${task.name}:`, {
          error: String(error),
        })
      }
    }
    return placeholder
  }

  /**
   * Pop and run the FIFO head of a task's buffered-start queue. Each drained
   * run drains the next on its own completion (via its `finally`).
   */
  private drainQueuedStart(finishedTaskId?: string): void {
    void this.drainOneBufferedStart(finishedTaskId).catch((err) => {
      log.error("Error draining a buffered start after a slot came free:", err)
    })
  }

  /**
   * Release exactly one buffered start, now that a slot has just been freed.
   *
   * One per completion is the whole concurrency argument. A completion frees
   * exactly one execution slot, so releasing exactly one buffered start can
   * never exceed the cap, and it needs no reservation counter to be correct.
   * A loop that released "as many as capacity allows" would race itself:
   * `executeTask` is async and does not call `trackRunning` until it has read
   * the policy, so a second iteration would still see the old running count and
   * over-admit. Each released run drains the next when it finishes, so a queue
   * still empties at exactly the rate the host can absorb.
   *
   * The task that just finished is offered first, because its buffered starts
   * were waiting on it specifically and FIFO within a task is what `queue-all`
   * promises. Other tasks follow, because under the host cap a start can now be
   * buffered while its own task is idle, waiting on somebody else's execution.
   * Before this existed, such a start had nothing that would ever release it.
   *
   * A task that is currently running is skipped rather than started. Its buffer
   * exists precisely because its overlap policy says not to run it twice, and
   * `allow` never buffers, so a running task is never a legal drain target.
   *
   * Known and accepted: raising the cap at runtime does not immediately release
   * the extra starts it just permitted. They wait for the next completion. The
   * alternative is a poller for a case that resolves itself.
   */
  private async drainOneBufferedStart(finishedTaskId?: string): Promise<void> {
    if (this.queues.size === 0) return

    if (this.occupiedSlots() >= this.currentConcurrencyCap()) return

    const candidates =
      finishedTaskId !== undefined
        ? [finishedTaskId, ...Array.from(this.queues.keys()).filter((id) => id !== finishedTaskId)]
        : Array.from(this.queues.keys())

    for (const taskId of candidates) {
      if (this.retryChains.has(taskId)) continue
      if (this.isTaskRunning(taskId)) continue

      const queue = this.queues.get(taskId)
      if (!queue || queue.length === 0) {
        this.queues.delete(taskId)
        continue
      }

      const next = queue.shift()!
      if (queue.length === 0) this.queues.delete(taskId)

      const db = next.home ?? schedulerDb.pinned()
      if (!db.isActive()) continue

      // This start has left the buffer, so a pause, delete, expiry or stop that
      // lands during the row read below cannot drop it the way it drops the
      // starts still waiting. Both are compared after the read instead.
      const version = this.lifecycleVersion
      const epoch = this.queueEpochs.get(taskId) ?? 0
      const latest = await db.getTask(taskId).catch((err) => {
        if (!isSchedulerDatabaseMovedError(err)) {
          log.error(`Error loading task ${taskId} for its buffered start:`, err)
        }
        return undefined
      })
      if (version !== this.lifecycleVersion || !db.isActive()) return
      if (epoch !== (this.queueEpochs.get(taskId) ?? 0)) {
        // Dropped with the rest of its buffer; settled the same way.
        void this.settleDroppedStarts(taskId, [next], this.queueDrops.get(taskId) ?? "deleted")
        continue
      }
      // A task deleted while its start sat in the buffer drops that start and
      // moves on to the next candidate, rather than consuming the freed slot.
      if (!latest) continue
      // Another start of this task began during the read (the task was idle,
      // so it was admitted directly). Running this one too would break the
      // overlap policy the buffer exists for: it goes back to the head of the
      // buffer and drains when that run finishes. Under `queue-one` a newer
      // start buffered meanwhile has already displaced it.
      if (this.isTaskRunning(taskId) || this.retryChains.has(taskId)) {
        const waiting = this.queues.get(taskId) ?? []
        if (resolveOverlapPolicy(latest.config) === "queue-one" && waiting.length > 0) {
          await this.createSkippedExecution(
            latest,
            {
              id: next.executionId,
              triggerSource: next.triggerSource,
              scheduledFor: next.scheduledFor,
              terminalReason: "overlap-skipped",
              message: "Skipped: displaced by a newer buffered start (queue-one)",
            },
            db
          )
        } else {
          this.queues.set(taskId, [next, ...waiting])
        }
        continue
      }

      // The row is reloaded so the run sees edits made while it waited, and the
      // start's own override is laid back over it: a buffered run-now keeps its
      // arguments and a buffered event fire keeps its event.
      void this.executeTask(withPayloadOverride(latest, next.payloadOverride), 0, {
        triggerSource: next.triggerSource,
        scheduledFor: next.scheduledFor,
        deferNextRunUpdate: next.deferNextRunUpdate,
        scheduledSlotClaimed: next.scheduledSlotClaimed,
        armedAtMs: next.armedAtMs,
        executionId: next.executionId,
        payloadOverride: next.payloadOverride,
        home: db,
      }).catch((err) => {
        if (!isSchedulerDatabaseMovedError(err)) {
          log.error(`Error executing buffered start for task ${taskId}:`, err)
        }
      })
      return
    }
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
    const now = new Date()
    return {
      id: executionId,
      taskId: task.id,
      taskName: task.name,
      taskType: task.type,
      status: "pending",
      retryAttempt: 0,
      triggerSource: queued.triggerSource,
      scheduledFor: queued.scheduledFor,
      startedAt: now,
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
    controller: AbortController = new AbortController()
  ): Promise<T> {
    // Pausable: an unattended turn parked on a person holds it (ADR-0224).
    const clock = startExecutionClock(controller, timeoutMs)
    const abortError = () => this.abortErrorFor(controller, timeoutMs)

    try {
      if (controller.signal.aborted) {
        throw abortError()
      }
      const result = await Promise.race([
        fn(controller.signal),
        new Promise<never>((_resolve, reject) => {
          controller.signal.addEventListener("abort", () => reject(abortError()), { once: true })
        }),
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
    runBudgetReserved: boolean = false,
    db: SchedulerDatabase = schedulerDb
  ): Promise<void> {
    // Counted against the row as it is at write time, inside one transaction:
    // two runs settling together both count, a later slot's reservation is
    // never rolled back, and a status somebody else set (a pause, an expiry)
    // is never overwritten. Deletion is terminal: no row, nothing written.
    let autoPaused = false
    const updatedTask = await db.mutateTask(task.id, (current) => {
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
        if (runBudgetReserved) updates.runCount = Math.max(0, current.runCount - 1)
        return updates
      }
      if (!runBudgetReserved) updates.runCount = current.runCount + 1
      if (execution.status === "completed") {
        updates.successCount = current.successCount + 1
        updates.lastError = undefined
        updates.consecutiveFailures = 0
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
          }
        }
      }
      return updates
    })
    if (!updatedTask || !db.isActive()) return

    if (autoPaused) {
      this.unscheduleTask(task.id)
      this.dropQueuedStarts(task.id, {
        reason: "auto-paused",
        message:
          "Not started: the task was paused after repeated failures before this buffered start ran",
      })
      log.warn(
        `Task ${task.name} auto-paused after ${updatedTask.consecutiveFailures} consecutive failures`
      )
      await notifyTaskEvent(updatedTask, execution, "auto-paused")
    }
  }

  /**
   * Update the next run time for a task and reschedule
   */
  private async updateNextRunTime(
    task: ScheduledTask,
    options: { fromDate?: Date; intervalBase?: Date } = {},
    db: SchedulerDatabase = schedulerDb,
    expectedVersion?: number,
    expectedTaskVersion?: number
  ): Promise<void> {
    // Re-fetch the latest row: `task` may be a pre-execution snapshot.
    const latest = await db.getTask(task.id)
    if (!latest) return

    // Lifecycle bounds: a task that just consumed its maxRuns budget (or whose
    // endAt passed) expires instead of re-arming.
    if (latest.status === "active" && (isPastEndAt(latest, new Date()) || isAtMaxRuns(latest))) {
      await this.expireTask(latest, isAtMaxRuns(latest) ? "max-runs-reached" : "ended", db)
      return
    }

    // Only the cursor (or a one-shot's expiry) is written, and only while the
    // task is still active: a task paused while this run settled stays paused,
    // and `resumeTask` computes its next slot when it is resumed.
    const written = await db.mutateTask(task.id, (current) => {
      if (current.status !== "active") return null
      const nextRunAt = this.calculateNextRunTime(current, options)
      if (nextRunAt) return { nextRunAt }
      // One-time task completed, mark as expired
      if (current.trigger.type === "once") return { status: "expired", nextRunAt: undefined }
      return null
    })
    if (written?.status === "active" && written.nextRunAt && db.isActive()) {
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
    db: SchedulerDatabase = schedulerDb
  ): Promise<void> {
    const latest = await db.getTask(task.id)
    if (!latest || latest.status !== "active") return
    if (latest.trigger.type === "once") {
      // An executor may have re-armed its one-shot subscription while running.
      // Completing the claimed old slot must not expire that new slot. Decided
      // again inside the write, so a pause or a re-arm that lands after the
      // read above is not overwritten.
      await db.mutateTask(task.id, (current) =>
        current.status === "active" &&
        current.trigger.type === "once" &&
        current.trigger.runAt?.getTime() === task.trigger.runAt?.getTime()
          ? { status: "expired", nextRunAt: undefined }
          : null
      )
      return
    }
    if (isPastEndAt(latest, new Date()) || isAtMaxRuns(latest)) {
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
    const latest = await db.getTask(task.id)
    if (!latest || latest.status !== "active") return
    if (isPastEndAt(latest, new Date())) await this.expireTask(latest, "ended", db)
    else if (latest.endAt && db.isActive()) {
      await this.scheduleTask(latest, expectedVersion, expectedTaskVersion)
    }
  }

  /**
   * Compute the regular slot following `scheduledFor`, restoring the recurring
   * cadence cleanly when `scheduledFor` was a one-shot `nextRunOverride`.
   */
  private computeNextAfterSlot(task: ScheduledTask, scheduledFor: Date): Date | undefined {
    const override = task.trigger.nextRunOverride
    if (override && override.runAt.getTime() === scheduledFor.getTime()) {
      const regularBase =
        override.replacesSlot && override.replacesSlot.getTime() > scheduledFor.getTime()
          ? override.replacesSlot
          : scheduledFor
      return this.calculateNextRunTime(
        { ...task, trigger: { ...task.trigger, nextRunOverride: undefined } },
        {
          fromDate: regularBase,
          ...(override.replacesSlot ? { intervalBase: override.replacesSlot } : {}),
        }
      )
    }
    return this.getNextRunAfter(task.trigger, scheduledFor)
  }

  /**
   * Calculate the next run time for a task
   */
  private calculateNextRunTime(
    task: ScheduledTask,
    options: { fromDate?: Date; intervalBase?: Date } = {}
  ): Date | undefined {
    const trigger = task.trigger
    const now = options.fromDate ?? new Date()

    switch (trigger.type) {
      case "cron":
        if (trigger.cronExpression) {
          const candidate =
            getNextCronTime(trigger.cronExpression, now, trigger.timezone) || undefined
          return this.skipExcludedDates(trigger, candidate)
        }
        break

      case "interval":
        if (trigger.intervalMs && trigger.intervalMs > 0) {
          const baseTime = options.intervalBase || task.lastRunAt || task.createdAt
          let candidate: Date
          if (!baseTime) {
            candidate = new Date(now.getTime() + trigger.intervalMs)
          } else if (baseTime.getTime() >= now.getTime()) {
            candidate = new Date(baseTime.getTime() + trigger.intervalMs)
          } else {
            const elapsed = now.getTime() - baseTime.getTime()
            const intervalsElapsed = Math.floor(elapsed / trigger.intervalMs) + 1
            candidate = new Date(baseTime.getTime() + intervalsElapsed * trigger.intervalMs)
          }
          return this.skipExcludedDates(trigger, candidate)
        }
        break

      case "once":
        if (trigger.runAt && trigger.runAt > now) {
          return trigger.runAt
        }
        break

      case "event":
        // Event-based tasks don't have a scheduled time
        return undefined
    }

    return undefined
  }

  private getRawNextRunAfter(trigger: TaskTrigger, reference: Date): Date | undefined {
    switch (trigger.type) {
      case "cron":
        return trigger.cronExpression
          ? getNextCronTime(trigger.cronExpression, reference, trigger.timezone) || undefined
          : undefined
      case "interval":
        return trigger.intervalMs && trigger.intervalMs > 0
          ? new Date(reference.getTime() + trigger.intervalMs)
          : undefined
      case "once":
        return trigger.runAt && trigger.runAt > reference ? trigger.runAt : undefined
      case "event":
        return undefined
      default:
        return undefined
    }
  }

  private getNextRunAfter(trigger: TaskTrigger, reference: Date): Date | undefined {
    const candidate = this.getRawNextRunAfter(trigger, reference)
    return this.skipExcludedDates(trigger, candidate)
  }

  /** Move a recurring slot off its excluded dates, staying on the schedule's own grid. */
  private skipExcludedDates(trigger: TaskTrigger, candidate: Date | undefined): Date | undefined {
    if (trigger.type !== "cron" && trigger.type !== "interval") return candidate
    return advancePastExcludedDates(
      candidate,
      (notBefore, excludedSlot) => {
        if (trigger.type === "cron") {
          return this.getRawNextRunAfter(trigger, new Date(notBefore.getTime() - 1))
        }
        const intervalMs = trigger.intervalMs
        if (!intervalMs || intervalMs <= 0) return undefined
        const steps = Math.ceil((notBefore.getTime() - excludedSlot.getTime()) / intervalMs)
        return new Date(excludedSlot.getTime() + steps * intervalMs)
      },
      trigger.excludedDates,
      trigger.timezone
    )
  }

  /**
   * Calculate retry delay using exponential backoff with jitter
   * Formula: min(baseDelay * 2^attempt + random_jitter, maxDelay)
   */
  private calculateRetryDelay(config: TaskExecutionConfig, attempt: number): number {
    return computeBackoffDelay(attempt, {
      baseDelayMs: config.retryDelay,
      maxDelayMs: config.maxRetryDelay || 60000,
      // 0-25% of the exponential delay, to prevent thundering herd.
      jitter: { kind: "ratio", ratio: 0.25, rng: this.rng },
    })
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
    if (remoteIds.length === 0 || typeof db.listLiveTaskExecutionIds !== "function") return true
    const watched = new Set(remoteIds)
    const deadline = Date.now() + timeoutMs
    while (true) {
      if (!db.isActive()) return false
      const live = await db.listLiveTaskExecutionIds(taskId).catch(() => [] as string[])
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
    params: {
      /** Reuse an id a caller already holds; a fresh one otherwise. */
      id?: string
      triggerSource: TaskExecutionTriggerSource
      scheduledFor?: Date
      terminalReason: string
      message: string
      retryAttempt?: number
    },
    db: SchedulerDatabase = schedulerDb
  ): Promise<TaskExecution> {
    return this.createSettledExecution(task, { ...params, status: "skipped" }, db)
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
    params: {
      id?: string
      status: TaskExecution["status"]
      triggerSource: TaskExecutionTriggerSource
      scheduledFor?: Date
      terminalReason: string
      message: string
      retryAttempt?: number
    },
    db: SchedulerDatabase = schedulerDb
  ): Promise<TaskExecution> {
    const now = new Date()
    const skippedExecution: TaskExecution = {
      id: params.id ?? nanoid(),
      taskId: task.id,
      taskName: task.name,
      taskType: task.type,
      status: params.status,
      retryAttempt: params.retryAttempt ?? 0,
      triggerSource: params.triggerSource,
      scheduledFor: params.scheduledFor,
      terminalReason: params.terminalReason,
      startedAt: now,
      completedAt: now,
      duration: 0,
      logs: [this.createLog("info", params.message)],
    }
    await db.createExecution(skippedExecution)
    if (db.isActive()) this.broadcastExecutionStatus(task, skippedExecution)
    return skippedExecution
  }

  /** Track task IDs currently being triggered via dependency chain to detect cycles */
  private dependencyChainVisited: Set<string> = new Set()

  /**
   * Trigger tasks chained to the finished task.
   *
   * - `success`: inverse `dependsOn` dependents (success-gated AND-join,
   *   unchanged behavior) plus the forward `onSuccessTaskIds` list.
   * - `failure`: the forward `onFailureTaskIds` list only.
   *
   * Forward chains are fire-and-forget (no AND-join). Both directions share
   * the cycle guard so a task appearing on multiple edges fires once.
   */
  private async triggerDependentTasks(
    sourceTask: ScheduledTask,
    outcome: "success" | "failure"
  ): Promise<void> {
    const sourceTaskId = sourceTask.id
    // Cycle detection: if this task is already in the chain, abort
    if (this.dependencyChainVisited.has(sourceTaskId)) {
      log.warn(`Dependency cycle detected at task ${sourceTaskId}, aborting chain`)
      return
    }

    this.dependencyChainVisited.add(sourceTaskId)

    try {
      const firedTaskIds = new Set<string>()

      if (outcome === "success") {
        const activeTasks = await schedulerDb.getTasksByStatus("active")
        const dependentTasks = activeTasks.filter(
          (t) => t.trigger.dependsOn && t.trigger.dependsOn.includes(sourceTaskId)
        )

        for (const depTask of dependentTasks) {
          // Skip if this dependent task is already in the chain (another cycle check)
          if (this.dependencyChainVisited.has(depTask.id)) {
            log.warn(`Skipping task "${depTask.name}" to prevent dependency cycle`)
            continue
          }

          const allDepsComplete = await this.checkAllDependenciesComplete(depTask)
          if (allDepsComplete) {
            log.info(`All dependencies met for task "${depTask.name}", triggering execution`)
            firedTaskIds.add(depTask.id)
            this.executeTask(depTask, 0, { triggerSource: "dependency" }).catch((err) => {
              log.error(`Error executing dependent task ${depTask.name}:`, err)
            })
          }
        }
      }

      const forwardIds =
        outcome === "success" ? sourceTask.onSuccessTaskIds : sourceTask.onFailureTaskIds
      for (const targetId of forwardIds ?? []) {
        if (firedTaskIds.has(targetId)) continue
        if (this.dependencyChainVisited.has(targetId)) {
          log.warn(`Skipping forward-chain target ${targetId} to prevent dependency cycle`)
          continue
        }
        const target = await schedulerDb.getTask(targetId)
        if (!target) {
          log.warn(`Forward-chain target ${targetId} not found, skipping`)
          continue
        }
        if (target.status !== "active") {
          log.warn(`Forward-chain target "${target.name}" is ${target.status}, skipping`)
          continue
        }
        log.info(`Forward ${outcome} chain firing task "${target.name}"`)
        firedTaskIds.add(targetId)
        this.executeTask(target, 0, { triggerSource: "dependency" }).catch((err) => {
          log.error(`Error executing forward-chain task ${target.name}:`, err)
        })
      }
    } catch (error) {
      log.error("Error checking dependent tasks:", error)
    } finally {
      this.dependencyChainVisited.delete(sourceTaskId)
    }
  }

  /**
   * Check if all dependency tasks have completed successfully (most recent execution)
   */
  private async checkAllDependenciesComplete(task: ScheduledTask): Promise<boolean> {
    const deps = task.trigger.dependsOn
    if (!deps || deps.length === 0) return true

    for (const depTaskId of deps) {
      const depTask = await schedulerDb.getTask(depTaskId)
      if (!depTask) return false
      if (!depTask.lastRunAt) return false

      const executions = await schedulerDb.getTaskExecutions(depTaskId, 1)
      if (executions.length === 0) return false

      const lastExec = executions[0]
      if (lastExec.status !== "completed") return false
    }
    return true
  }

  /**
   * Trigger an event-based task
   */
  async triggerEventTask(
    eventType: string,
    eventSource?: string,
    payload?: Record<string, unknown>
  ): Promise<void> {
    await this.fireEventTasks(eventType, eventSource, payload)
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
    options: { filter?: (task: ScheduledTask) => boolean } = {}
  ): Promise<number> {
    // Use targeted query instead of loading all tasks
    const eventTasks = await schedulerDb.getActiveEventTasks(eventType)
    let fired = 0

    for (const task of eventTasks) {
      if (options.filter && !options.filter(task)) continue
      if (!task.trigger.eventSource || task.trigger.eventSource === eventSource) {
        // The deadline timer may not have run (another host held the timing
        // authority, the app was closed across it): an event is never the one
        // that fires a task past its bounds.
        if (isPastEndAt(task, new Date()) || isAtMaxRuns(task)) {
          await this.expireTask(task, isAtMaxRuns(task) ? "max-runs-reached" : "ended")
          continue
        }
        const verdict = await this.askEventFireGate(task, {
          type: eventType,
          ...(eventSource !== undefined ? { source: eventSource } : {}),
          ...(payload !== undefined ? { data: payload } : {}),
        })
        if (!verdict.fire) {
          log.debug(`Event ${eventType} did not fire task ${task.name}: ${verdict.reason}`)
          continue
        }
        log.info(`Event ${eventType} triggered task: ${task.name}`)

        // Merge event payload with task payload
        const eventOverride: Record<string, unknown> = {
          event: { type: eventType, source: eventSource, data: payload },
          ...(verdict.payload ?? {}),
        }
        const taskWithPayload = { ...task, payload: { ...task.payload, ...eventOverride } }

        fired += 1
        this.executeTask(taskWithPayload, 0, {
          triggerSource: "event",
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
    event: EventFireInput
  ): Promise<EventFireVerdict> {
    if (
      !eventFireGates.has(task.type) &&
      !executors.has(task.type) &&
      hasTaskExecutorOwner(task.type)
    ) {
      await loadTaskExecutorOwner(task.type).catch((error) => {
        log.warn(`Loading the owner of "${task.type}" for its fire gate failed`, {
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }
    const gate = eventFireGates.get(task.type)
    if (!gate) return { fire: true }
    try {
      return await gate(task, event)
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
      tasks,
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
    options: { provenance?: Omit<ScheduledTaskProvenance, "at"> } = {}
  ): Promise<{ imported: number; skipped: number; errors: string[] }> {
    const result = { imported: 0, skipped: 0, errors: [] as string[] }

    if (!data?.version || !Array.isArray(data.tasks)) {
      result.errors.push("Invalid import format: missing version or tasks array")
      return result
    }

    if (mode === "replace") {
      const existingTasks = await schedulerDb.getAllTasks()
      for (const task of existingTasks) {
        await this.deleteTask(task.id)
      }
    }

    for (const task of data.tasks) {
      try {
        if (!task.name || !task.type || !task.trigger) {
          result.errors.push(`Skipped invalid task: ${task.name || task.id || "unknown"}`)
          result.skipped++
          continue
        }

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

        if (mode === "merge") {
          const existing = await schedulerDb.getTask(task.id)
          if (existing) {
            result.skipped++
            continue
          }
        }

        // Neither travels: see the method comment. Nor does the IM origin or
        // the human revision: a file can claim any conversation, and the
        // imported task starts its own instruction history here.
        const {
          promotion: _promotion,
          owner: _owner,
          humanRevision: _humanRevision,
          authorizedBy: _authorizedBy,
          contactLease: _contactLease,
          ...portable
        } = task
        const isMigration = options.provenance?.kind === "migration"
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
          trigger: normalizeTaskTrigger(task.trigger, { now: new Date() }),
          payload: normalizeConversationalTaskPayload(
            task.type,
            withoutScheduleProvenance(task.payload)
          ),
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
          provenance: {
            kind: options.provenance?.kind ?? "import",
            at: Date.now(),
            ...(options.provenance?.sourceLabel
              ? { sourceLabel: options.provenance.sourceLabel }
              : {}),
            ...(options.provenance?.operationId
              ? { operationId: options.provenance.operationId }
              : {}),
          },
        }

        importedTask.nextRunAt =
          importedTask.status === "active"
            ? this.calculateNextRunTime(importedTask, { fromDate: new Date() })
            : undefined
        await assertScheduleTargetRunsUnattended(importedTask.payload)
        await schedulerDb.createTask(importedTask)
        void getPluginEventHooks().dispatchScheduledTaskCreate(
          scheduledTaskHookSummary(importedTask)
        )

        if (importedTask.status === "active" && this.isTimingAuthorityFor(importedTask)) {
          await this.scheduleTask(importedTask)
        }

        result.imported++
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        result.errors.push(`Failed to import task "${task.name}": ${msg}`)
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
  getStatus(): { initialized: boolean; scheduledCount: number; runningCount: number } {
    let runningCount = 0
    for (const perTask of this.runningByTask.values()) {
      runningCount += perTask.size
    }
    const scheduledIds = new Set<string>(this.armedTaskIds)
    for (const taskId of this.armedRetries.keys()) scheduledIds.add(taskId)
    for (const taskId of this.retryTimers.keys()) scheduledIds.add(taskId)
    return {
      initialized: this.isInitialized,
      scheduledCount: scheduledIds.size,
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
  if (schedulerInstance) {
    schedulerInstance.stop()
    schedulerInstance = null
  }
}

export { TaskSchedulerImpl }
