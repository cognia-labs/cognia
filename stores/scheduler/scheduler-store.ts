/**
 * Scheduler Store
 * Zustand store for managing scheduler state in the UI
 */

import { create } from "zustand"
import { persist } from "zustand/middleware"
import { persistCoalescedLocalStorage } from "@/stores/persist-storage"
import type {
  ScheduledTask,
  TaskExecution,
  CreateScheduledTaskInput,
  UpdateScheduledTaskInput,
  TaskFilter,
  TaskStatistics,
  SchedulerPermissionPolicy,
} from "@/types/scheduler"
import { DEFAULT_PERMISSION_POLICY } from "@/types/scheduler"
import type { SchedulerSystemHealth } from "@/lib/scheduler"
import {
  captureDatabaseScope,
  activeDatabaseEpoch,
  activeDatabaseName,
  LEGACY_COGNIA_DB_NAME,
  onActiveDatabaseChange,
} from "@/lib/db/schema"
import { saveSettings } from "@/lib/db/settings"
import type { ScheduledItemKind } from "@/types/scheduler/unified"
import type { UnifiedStatusFilter } from "@/lib/scheduler/unified-filter"
import {
  reviewedTaskVersion,
  type TaskActionTarget,
  type TaskOccurrenceTarget,
} from "@/lib/scheduler/task-revision"
import { getRuntimeTargetContextRevision } from "@/lib/runtime/runtime-target-context"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { SchedulerApprovalCancelledError } from "@/lib/scheduler/errors"
import { parseTaskImport, type TaskVersion } from "@/lib/scheduler/task-import"
import {
  getSchedulerDataSource,
  localDataSource,
  type SchedulerDataSource,
  type ScheduledResendOptions,
  type ScheduledRunRequest,
  type DeleteInteraction,
} from "@/lib/scheduler/scheduler-data-source"
import {
  summarizeBackfillExecutions,
  type BackfillSummary,
  type BackfillRange,
  type BackfillSlot,
} from "@/lib/scheduler/backfill"
import type {
  CancelExecutionOutcome,
  PromotionReceipt,
  ResendNotificationOutcome,
  UpdateTaskOptions,
} from "@/lib/scheduler/task-scheduler"
import { isRemoteHostActive, subscribeActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import {
  subscribeSchedulerHostTarget,
  pairedSchedulerHostIdentity,
  schedulerManagementIdentity,
  publishPairedTaskChanges,
  describeSchedulerTargetHost,
  isUnsupportedSchedulerAction,
} from "@/lib/scheduler/scheduler-host-target"
import {
  cancelPluginTaskExecution,
  isPluginTaskExecutionActive,
} from "@/lib/scheduler/executors/plugin-executor"
import { loggers } from "@cognia/logging"

const log = loggers.store

// Deduplication guard for concurrent initialize() calls
let initPromise: Promise<void> | null = null
// Invalidates an async initialize() when the runtime is stopped before it settles.
let initializationGeneration = 0

// Deduplication guard for concurrent refreshAll() calls
let refreshPromise: Promise<void> | null = null
let refreshQueued = false
let schedulerRoutingUnsubscribe: (() => void) | null = null
let schedulerTargetUnsubscribe: (() => void) | null = null
let schedulerDatabaseUnsubscribe: (() => void) | null = null
let needsRuntimeRebind = false
let historyRequest = 0
let taskListRequest = 0
let selectionRevision = 0
let policySave: Promise<void> | undefined

function invalidateHost(resetRuntime = false): void {
  if (resetRuntime) policySave = undefined
  refreshPromise = null
  refreshQueued = false
  historyRequest++
  selectionRevision++
  useSchedulerStore.setState((state) => ({
    ...(resetRuntime
      ? {
          isInitialized: false,
          schedulerHealth: null,
          schedulerStatus: "idle" as const,
          permissionPolicy: DEFAULT_PERMISSION_POLICY,
        }
      : {}),
    hostRevision: state.hostRevision + 1,
    selectedTaskId: null,
    selectedTaskSource: undefined,
    multiSelection: [],
    tasks: [],
    executions: [],
    historyReloadDepth: 0,
    historyStatus: "idle",
    historyMoreStatus: "idle",
    executionsCursor: null,
    hasMoreExecutions: false,
    statistics: null,
    isLoading: false,
    error: null,
  }))
}

function invalidateSchedulerRuntime(): void {
  initializationGeneration++
  initPromise = null
  needsRuntimeRebind = true
  invalidateHost(true)
}

function teardownSchedulerSubscriptions(): void {
  schedulerDatabaseUnsubscribe?.()
  schedulerDatabaseUnsubscribe = null
  needsRuntimeRebind = false
  schedulerRoutingUnsubscribe?.()
  schedulerRoutingUnsubscribe = null
  schedulerTargetUnsubscribe?.()
  schedulerTargetUnsubscribe = null
}

// Scheduler system status
export type SchedulerStatus = "idle" | SchedulerSystemHealth["status"]

function runtimeState(schedulerHealth: SchedulerSystemHealth | null) {
  return {
    schedulerHealth,
    schedulerStatus: schedulerHealth?.status ?? ("idle" as const),
    isInitialized: schedulerHealth?.status !== "stopped",
  }
}

/** The unified list's filter. See `listFilter` on the state. */
export interface SchedulerListFilter {
  search: string
  status: UnifiedStatusFilter
  kinds: ScheduledItemKind[]
  loopOnly: boolean
}

export const DEFAULT_SCHEDULER_LIST_FILTER: SchedulerListFilter = Object.freeze({
  search: "",
  status: "all",
  kinds: [],
  loopOnly: false,
}) as SchedulerListFilter

export interface TaskImportPreview {
  data: ReturnType<typeof parseTaskImport>
  isCurrent: () => boolean
  host: "local" | "remote"
  replacements?: (TaskVersion & { name: string })[]
}

interface SchedulerState {
  hostRevision: number
  // Data
  tasks: ScheduledTask[]
  executions: TaskExecution[]
  historyReloadDepth: number
  historyStatus: "idle" | "loading" | "ready" | "error"
  historyMoreStatus: "idle" | "loading" | "error"
  statistics: TaskStatistics | null

  // UI State
  selectedTaskId: string | null
  selectedTaskSource?: "connector"
  /**
   * Multi-select set for the unified scheduler page's bulk-action toolbar.
   * Persisted as `string[]` (Zustand persist middleware can't round-trip
   * `Set`s through JSON); the API surface still uses Set-like semantics via
   * helper actions.
   */
  multiSelection: string[]
  filter: TaskFilter
  /**
   * The unified list's own filter (ADR-0179 §2): search, status bucket, the
   * pinned kinds and the `/loop` toggle. Persisted, and shared by `/scheduler`
   * and `/me/scheduler`, which used to keep a copy each in component state
   * and so could not agree on a count. `kinds` is an array because the
   * persist middleware cannot round-trip a `Set`.
   */
  listFilter: SchedulerListFilter
  isLoading: boolean
  error: string | null
  hasMoreExecutions: boolean
  executionsCursor: string | null

  // System State
  schedulerStatus: SchedulerStatus
  schedulerHealth: SchedulerSystemHealth | null

  // Settings
  isInitialized: boolean
  autoRefreshInterval: number // in seconds, 0 = disabled
  permissionPolicy: SchedulerPermissionPolicy
}

interface SchedulerActions {
  // Task CRUD
  createTask: (
    input: CreateScheduledTaskInput,
    beforeDispatch?: () => void
  ) => Promise<ScheduledTask | null>
  /** `options.source: "user"` marks a person's edit (see `TaskScheduler.updateTask`). */
  updateTask: (
    taskId: string,
    input: UpdateScheduledTaskInput,
    options?: UpdateTaskOptions
  ) => Promise<ScheduledTask | null>
  deleteTask: (
    taskId: string,
    beforeDispatch?: () => void,
    target?: TaskActionTarget,
    interaction?: DeleteInteraction
  ) => Promise<boolean>

  // Task Actions
  pauseTask: (taskId: string, target?: TaskActionTarget) => Promise<boolean>
  /** `options.source: "user"` marks a person turning it on; plugins call this too. */
  resumeTask: (
    taskId: string,
    target?: TaskActionTarget,
    options?: { source?: "user" }
  ) => Promise<boolean>
  /**
   * OS promotion (desktop, local schedule only). See
   * `lib/scheduler/promote-to-system.ts` for the wake+delegate contract.
   */
  promoteTask: (
    taskId: string,
    opts?: { confirmed?: boolean; token?: string; expectedTask?: ScheduledTask }
  ) => Promise<import("@/lib/scheduler/task-scheduler").PromoteTaskResult>
  /** Record a promotion after an out-of-band OS confirmation completed. */
  recordPromotion: (
    taskId: string,
    promotion: PromotionReceipt,
    expectedTask?: ScheduledTask,
    reviewedHost?: () => boolean
  ) => Promise<boolean>
  unpromoteTask: (taskId: string, target?: TaskActionTarget) => Promise<boolean>
  runTaskNow: (
    taskId: string,
    opts?: Omit<ScheduledRunRequest, "taskType">,
    beforeDispatch?: () => void
  ) => Promise<TaskExecution | null>
  /** Re-run past schedule slots in [start, end]; resolves with per-status outcome counts. */
  previewBackfill: (taskId: string, range: BackfillRange) => Promise<BackfillSlot[]>
  backfillTask: (taskId: string, range: BackfillRange) => Promise<BackfillSummary>
  /** Skip only the next scheduled occurrence of an active recurring task. */
  skipNextOccurrence: (
    taskId: string,
    target?: TaskOccurrenceTarget
  ) => Promise<ScheduledTask | null>
  /** Reschedule only the next occurrence of an active task without changing its cadence. */
  rescheduleNextOccurrence: (
    taskId: string,
    runAt: Date,
    target?: TaskOccurrenceTarget
  ) => Promise<ScheduledTask | null>

  // Data Loading
  loadTasks: () => Promise<void>
  loadTaskExecutions: (taskId: string) => Promise<void>
  loadMoreExecutions: () => Promise<void>
  loadStatistics: () => Promise<void>
  refreshAll: () => Promise<void>

  // Bulk Operations

  // Import/Export
  exportTasks: (taskIds?: string[]) => Promise<string>
  previewTaskImport: (json: string, mode?: "merge" | "replace") => Promise<TaskImportPreview>
  importTasks: (
    preview: TaskImportPreview
  ) => Promise<{ imported: number; skipped: number; errors: string[] }>

  // Clone
  cloneTask: (taskId: string) => Promise<CreateScheduledTaskInput | null>

  // Maintenance
  cleanupOldExecutions: (maxAgeDays?: number) => Promise<number>

  /**
   * Stop a running execution of any task type.
   *
   * The one cancel surface the panels call. A plugin run still ends through
   * the plugin executor's own controller; every other type goes through the
   * scheduler's abort controller.
   */
  cancelExecution: (
    executionId: string,
    expectedTaskId?: string,
    local?: boolean,
    expectedRunRevision?: string | null
  ) => Promise<CancelExecutionOutcome>
  resendExecutionNotification: (
    executionId: string,
    options?: ScheduledResendOptions,
    local?: boolean
  ) => Promise<ResendNotificationOutcome>

  // Permission Management
  /** Hydrate {@link permissionPolicy} from `AppSettings`. Idempotent. */
  loadPermissionPolicy: () => Promise<void>
  updatePermissionPolicy: (update: Partial<SchedulerPermissionPolicy>) => void
  // There is deliberately no `checkPermission` here. The one that used to live
  // on this store had zero production callers while carrying tests, which made
  // an unenforced policy look verified. Enforcement is
  // `lib/scheduler/write-authority.ts`, which every write path calls, counts
  // per source off an index, and can answer "needs confirmation" as well as
  // yes/no.

  // System Status
  setSchedulerStatus: (status: SchedulerStatus) => void
  /**
   * Seconds between background refreshes of the app-scheduler slices; `0`
   * disables the poll. Persisted since the store shipped and read by
   * `useScheduler`, but there was no way to change it — Settings → Scheduled
   * tasks now owns the control.
   */
  setAutoRefreshInterval: (seconds: number) => void

  // UI Actions
  selectTask: (taskId: string | null, source?: "connector") => void
  setFilter: (filter: Partial<TaskFilter>) => void
  clearFilter: () => void
  /** Merge into the unified list filter. */
  setListFilter: (patch: Partial<SchedulerListFilter>) => void
  /** Pin or unpin one kind. */
  toggleListKind: (kind: ScheduledItemKind) => void
  /** Back to every item: no search, every status, every kind, loops included. */
  resetListFilter: () => void
  /** Toggle the unifiedId in/out of the multi-select set. */
  toggleMultiSelection: (unifiedId: string) => void
  /** Clear the multi-select set. */
  clearMultiSelection: () => void
  /** Replace the multi-select set wholesale (used by 'select all'). */
  setMultiSelection: (unifiedIds: string[]) => void
  setError: (error: string | null) => void
  clearError: () => void

  // Initialization
  initialize: () => Promise<void>

  // Reset
  reset: () => void
}

type SchedulerStore = SchedulerState & SchedulerActions

const initialState: SchedulerState = {
  hostRevision: 0,
  tasks: [],
  executions: [],
  historyReloadDepth: 0,
  historyStatus: "idle",
  historyMoreStatus: "idle",
  statistics: null,
  selectedTaskId: null,
  multiSelection: [],
  filter: {},
  listFilter: DEFAULT_SCHEDULER_LIST_FILTER,
  isLoading: false,
  error: null,
  hasMoreExecutions: true,
  executionsCursor: null,
  schedulerStatus: "idle",
  schedulerHealth: null,
  isInitialized: false,
  autoRefreshInterval: 60,
  permissionPolicy: DEFAULT_PERMISSION_POLICY,
}

const EXECUTIONS_PAGE_SIZE = 50

function refreshAfterWrite(): Promise<void> {
  if (refreshPromise) refreshQueued = true
  return useSchedulerStore.getState().refreshAll()
}

function captureSchedulerHost(): () => boolean {
  const home = captureDatabaseScope()
  const { hostRevision } = useSchedulerStore.getState()
  const target = schedulerManagementIdentity()
  const context = getRuntimeTargetContextRevision()
  return () =>
    home.isActive() &&
    useSchedulerStore.getState().hostRevision === hostRevision &&
    getRuntimeTargetContextRevision() === context &&
    schedulerManagementIdentity() === target
}

function capturePromotionHost(reviewedHost?: () => boolean): () => boolean {
  const isCurrent = captureSchedulerHost()
  return () =>
    (reviewedHost?.() ?? true) &&
    isCurrent() &&
    getSchedulerDataSource().host === "local" &&
    !isRemoteHostActive()
}

function invalidateHistory() {
  historyRequest++
  selectionRevision++
  useSchedulerStore.setState(({ executions, historyReloadDepth, selectedTaskId }) => ({
    historyReloadDepth: Math.max(historyReloadDepth, executions.length),
    historyStatus: selectedTaskId ? "loading" : "idle",
    historyMoreStatus: "idle",
    executions: [],
    executionsCursor: null,
    hasMoreExecutions: false,
  }))
}

async function refreshTaskRows(source: SchedulerDataSource) {
  const request = ++taskListRequest
  const { getState: get, setState: set } = useSchedulerStore
  const { filter, hostRevision } = get()
  const identity = source.host === "remote" ? pairedSchedulerHostIdentity() : undefined
  const current = () =>
    request === taskListRequest &&
    get().hostRevision === hostRevision &&
    filter === get().filter &&
    (identity === undefined || identity === pairedSchedulerHostIdentity())
  let tasks: ScheduledTask[]
  try {
    tasks = await source.listTasks(filter)
  } catch (error) {
    if (current()) throw error
    return
  }
  if (!current()) return
  set({ tasks: sortTasksBySchedulerPriority(tasks) })
  if (identity !== undefined)
    publishPairedTaskChanges(identity, Object.keys(filter).length ? undefined : tasks)
}

function runPrecedes(a: TaskExecution, b: TaskExecution) {
  const delta = a.startedAt.getTime() - b.startedAt.getTime()
  return delta > 0 || (delta === 0 && a.id > b.id)
}

type TaskMutation =
  | "update task"
  | "delete task"
  | "pause task"
  | "resume task"
  | "run task"
  | "skip next occurrence"
  | "reschedule next occurrence"

async function mutateTask<T extends ScheduledTask | TaskExecution | boolean | null>(
  taskId: string,
  action: TaskMutation,
  fallback: T,
  invoke: (source: SchedulerDataSource, type?: string) => Promise<T>,
  beforeDispatch?: () => void,
  requestId?: string
): Promise<T> {
  const { getState: get, setState: set } = useSchedulerStore
  const { hostRevision, tasks } = get()
  const source = getSchedulerDataSource()
  const busy = action !== "pause task" && action !== "resume task"
  set(busy ? { isLoading: true, error: null } : { error: null })
  try {
    beforeDispatch?.()
    const result = await invoke(source, tasks.find((task) => task.id === taskId)?.type)
    if (hostRevision !== get().hostRevision) return result
    if (result) {
      const { selectedTaskId, selectedTaskSource, selectTask } = get()
      if (action === "delete task" && selectedTaskId === taskId && !selectedTaskSource)
        selectTask(null)
      await refreshAfterWrite()
    } else {
      const message =
        action === "pause task"
          ? "could not be paused"
          : action === "resume task"
            ? "could not be resumed"
            : "was not found"
      set({ error: `Scheduled task ${taskId} ${message}.` })
    }
    return result
  } catch (error) {
    if (
      beforeDispatch ||
      error instanceof SchedulerApprovalCancelledError ||
      (requestId && source.host === "remote")
    )
      throw error
    if (hostRevision !== get().hostRevision) return fallback
    if (isUnsupportedSchedulerAction(error)) throw error
    set({ error: error instanceof Error ? error.message : `Failed to ${action}` })
    log.error(`SchedulerStore: Failed to ${action}`, error as Error)
    return fallback
  } finally {
    if (busy && hostRevision === get().hostRevision) set({ isLoading: false })
  }
}

function sortTasksBySchedulerPriority(tasks: ScheduledTask[]): ScheduledTask[] {
  return [...tasks].sort((a, b) => {
    if (a.status === "active" && b.status !== "active") return -1
    if (a.status !== "active" && b.status === "active") return 1
    if (a.nextRunAt && b.nextRunAt) {
      return a.nextRunAt.getTime() - b.nextRunAt.getTime()
    }
    if (a.nextRunAt) return -1
    if (b.nextRunAt) return 1
    return 0
  })
}

export const useSchedulerStore = create<SchedulerStore>()(
  persist(
    (set, get) => ({
      ...initialState,

      // ========== Task CRUD ==========

      createTask: async (input, beforeDispatch) => {
        const { hostRevision } = get()
        const isCurrent = captureSchedulerHost()
        const source = getSchedulerDataSource()
        let dispatched = false
        set({ isLoading: true, error: null })
        try {
          // The policy gate. Everything reaching this store from an agent, a
          // plugin, or a subsystem passes here; a person in the UI is never
          // gated. `createdBy` defaults to `{ kind: "user" }` in the
          // serializer, and the same default applies to the question of who is
          // asking, so an unattributed write is treated as the user's own.
          const { authorizeTaskWrite, verdictNeedsConfirmation } =
            await import("@/lib/scheduler/write-authority")
          const creator = input.createdBy
          const verdict = await authorizeTaskWrite({
            taskType: input.type,
            host:
              source.host === "remote" ? await describeSchedulerTargetHost("paired") : undefined,
            source: creator?.kind ?? "user",
            sessionId: creator?.sessionId,
            pluginId: creator?.pluginId,
          })
          beforeDispatch?.()
          if (!isCurrent()) return null
          if (!verdict.allowed || verdictNeedsConfirmation(verdict)) {
            if (beforeDispatch) {
              throw Object.assign(new Error(verdict.message), {
                code: "TASK_WRITE_REFUSED",
                reason: verdict.reason,
              })
            }
            set({ error: verdict.message })
            log.warn("SchedulerStore: create refused by policy", {
              type: input.type,
              reason: verdict.reason,
            })
            return null
          }

          dispatched = true
          const task = await source.createTask(
            input,
            beforeDispatch,
            (creator?.kind ?? "user") === "user" ? LOCAL_PERSON_RUN : undefined
          )
          if (task && isCurrent()) await refreshAfterWrite()
          return task
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError") throw error
          if (!isCurrent()) {
            if (beforeDispatch) throw error
            return null
          }
          const errorMessage = error instanceof Error ? error.message : "Failed to create task"
          log.error("SchedulerStore: Create task failed", error as Error)
          // A failed create can still have left its row: the scheduler says so
          // (`TASK_SAVED_NOT_SCHEDULED`) when it could not undo it. Show the
          // schedule as it is, so nobody adds the same task again.
          if (dispatched) await refreshAfterWrite()
          if (isCurrent()) set({ error: errorMessage })
          if (beforeDispatch) throw error
          return null
        } finally {
          if (hostRevision === get().hostRevision) set({ isLoading: false })
        }
      },

      updateTask: (taskId, input, options) =>
        mutateTask(taskId, "update task", null, (source, type) =>
          source.updateTask(
            taskId,
            input,
            type,
            options?.source === "user"
              ? { ...options, localAuthorization: LOCAL_PERSON_RUN }
              : options
          )
        ),
      deleteTask: (taskId, beforeDispatch, target, interaction) =>
        mutateTask(
          taskId,
          "delete task",
          false,
          (source, type) => source.deleteTask(taskId, type, beforeDispatch, target, interaction),
          beforeDispatch
        ),
      pauseTask: (taskId, target) =>
        mutateTask(taskId, "pause task", false, (source, type) =>
          source.pauseTask(taskId, type, target)
        ),
      resumeTask: (taskId, target, options) =>
        mutateTask(taskId, "resume task", false, (source, type) =>
          source.resumeTask(
            taskId,
            type,
            target,
            options?.source === "user" ? LOCAL_PERSON_RUN : undefined
          )
        ),

      promoteTask: async (taskId, opts) => {
        // Promotion binds an OS timer on THIS machine to a task in THIS
        // machine's schedule; a remote host's schedule cannot be promoted from here.
        const isCurrentHost = capturePromotionHost()
        if (!isCurrentHost()) {
          return {
            status: "unavailable",
            reason: "Promotion is only available for this device's own schedule.",
          }
        }
        try {
          const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
          if (!isCurrentHost()) return { status: "unavailable", reason: "Scheduler host changed" }
          const result = await getTaskScheduler().promoteTask(taskId, { ...opts, isCurrentHost })
          if (isCurrentHost() && result.status === "promoted") await refreshAfterWrite()
          return result
        } catch (error) {
          log.error("SchedulerStore: Promote task failed", error as Error)
          return {
            status: "error",
            reason: error instanceof Error ? error.message : String(error),
          }
        }
      },

      recordPromotion: async (taskId, promotion, expectedTask, reviewedHost) => {
        const isCurrentHost = capturePromotionHost(reviewedHost)
        if (!reviewedHost && !isCurrentHost()) return false
        try {
          const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
          const task = await getTaskScheduler().recordPromotion(
            taskId,
            promotion,
            expectedTask,
            isCurrentHost
          )
          if (!task || !isCurrentHost()) return false
          await refreshAfterWrite()
          return isCurrentHost()
        } catch (error) {
          log.error("SchedulerStore: Record promotion failed", error as Error)
          return false
        }
      },

      unpromoteTask: async (taskId, target) => {
        const isCurrentHost = capturePromotionHost()
        if (!isCurrentHost()) return false
        try {
          const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
          if (!isCurrentHost()) return false
          const task = await getTaskScheduler().unpromoteTask(taskId, target, isCurrentHost)
          if (!task || !isCurrentHost()) return false
          await refreshAfterWrite()
          return isCurrentHost()
        } catch (error) {
          log.error("SchedulerStore: Un-promote task failed", error as Error)
          return false
        }
      },

      runTaskNow: (taskId, opts, beforeDispatch) =>
        mutateTask(
          taskId,
          "run task",
          null,
          (source, taskType) => source.runTaskNow(taskId, { ...opts, taskType }, beforeDispatch),
          beforeDispatch,
          opts?.requestId
        ),

      previewBackfill: (taskId, range) => getSchedulerDataSource().previewBackfill(taskId, range),
      backfillTask: async (taskId, range) => {
        const { hostRevision } = get()
        set({ isLoading: true, error: null })
        try {
          const executions = await getSchedulerDataSource().backfillTask(taskId, range)
          if (hostRevision === get().hostRevision && executions.length > 0) {
            await refreshAfterWrite()
          }
          return summarizeBackfillExecutions(executions)
        } catch (error) {
          if (error instanceof SchedulerApprovalCancelledError) throw error
          const errorMessage = error instanceof Error ? error.message : "Failed to backfill task"
          if (hostRevision === get().hostRevision) set({ error: errorMessage })
          log.error("SchedulerStore: Backfill failed", error as Error)
          throw error
        } finally {
          if (hostRevision === get().hostRevision) set({ isLoading: false })
        }
      },

      skipNextOccurrence: (taskId, target) =>
        mutateTask(taskId, "skip next occurrence", null, (source) =>
          source.skipNextOccurrence(taskId, target)
        ),
      rescheduleNextOccurrence: (taskId, runAt, target) =>
        mutateTask(taskId, "reschedule next occurrence", null, (source) =>
          source.rescheduleNextOccurrence(taskId, runAt, target)
        ),

      // ========== Data Loading ==========

      loadTasks: async () => {
        const { hostRevision } = get()
        try {
          await refreshTaskRows(getSchedulerDataSource())
        } catch (error) {
          if (get().hostRevision !== hostRevision) return
          log.error("SchedulerStore: Load tasks failed", error as Error)
          set({ error: "Failed to load tasks" })
        }
      },

      loadTaskExecutions: async (taskId) => {
        const { selectedTaskId, selectedTaskSource, tasks, executions, historyReloadDepth } = get()
        if (selectedTaskId && taskId !== selectedTaskId) return
        const request = ++historyRequest
        const isCurrent = () =>
          request === historyRequest && selectedTaskId === get().selectedTaskId
        set({ historyStatus: "loading" })
        const head = executions[0]?.taskId === taskId ? executions[0] : undefined
        const source =
          selectedTaskSource === "connector" ? localDataSource : getSchedulerDataSource()
        const taskType =
          selectedTaskSource === "connector"
            ? undefined
            : tasks.find((task) => task.id === taskId)?.type
        const fresh: TaskExecution[] = []
        try {
          for (;;) {
            const cursor = fresh.at(-1)
            const page = await source.getTaskExecutions(
              taskId,
              EXECUTIONS_PAGE_SIZE,
              cursor?.startedAt.toISOString(),
              taskType,
              cursor?.id
            )
            if (!isCurrent()) return
            const rows = page.filter((row) => row.taskId === taskId)
            const tail = rows.at(-1)
            if (cursor && tail && !runPrecedes(cursor, tail))
              throw new Error("Execution history cursor did not advance")
            fresh.push(...rows)
            const full = rows.length === EXECUTIONS_PAGE_SIZE
            if (full && fresh.length < historyReloadDepth) continue
            if (full && head && tail) {
              if (runPrecedes(tail, head)) continue
              const retained = get().executions.filter(
                (run) => run.taskId === taskId && runPrecedes(tail, run)
              )
              if (retained.length) {
                set({ executions: [...fresh, ...retained], historyStatus: "ready" })
                return
              }
            }
            const cursorTime = tail?.startedAt.toISOString() ?? null
            const samePage =
              full &&
              get().executionsCursor === cursorTime &&
              get().executions.at(-1)?.id === tail?.id
            set({
              executions: fresh,
              historyReloadDepth: 0,
              historyStatus: "ready",
              historyMoreStatus: samePage ? get().historyMoreStatus : "idle",
              hasMoreExecutions: full,
              executionsCursor: cursorTime,
            })
            return
          }
        } catch (error) {
          if (!isCurrent()) return
          set({ historyStatus: "error" })
          log.error("SchedulerStore: Load executions failed", error as Error)
        }
      },

      loadMoreExecutions: async () => {
        const {
          selectedTaskId,
          selectedTaskSource,
          executionsCursor,
          hasMoreExecutions,
          tasks,
          executions,
          historyMoreStatus,
        } = get()
        if (
          !selectedTaskId ||
          !executionsCursor ||
          !hasMoreExecutions ||
          historyMoreStatus === "loading"
        )
          return
        const revision = selectionRevision
        const beforeId = executions.at(-1)?.id
        const isCurrent = () =>
          revision === selectionRevision &&
          get().selectedTaskId === selectedTaskId &&
          get().executionsCursor === executionsCursor &&
          get().executions.at(-1)?.id === beforeId
        set({ historyMoreStatus: "loading" })
        try {
          const source =
            selectedTaskSource === "connector" ? localDataSource : getSchedulerDataSource()
          const page = await source.getTaskExecutions(
            selectedTaskId,
            EXECUTIONS_PAGE_SIZE,
            executionsCursor,
            selectedTaskSource === "connector"
              ? undefined
              : tasks.find((task) => task.id === selectedTaskId)?.type,
            beforeId
          )
          if (!isCurrent()) return
          const rows = page.filter((run) => run.taskId === selectedTaskId)
          set({
            executions: [...get().executions, ...rows],
            historyMoreStatus: "idle",
            hasMoreExecutions: rows.length === EXECUTIONS_PAGE_SIZE,
            executionsCursor: rows.at(-1)?.startedAt.toISOString() ?? null,
          })
        } catch (error) {
          if (!isCurrent()) return
          set({ historyMoreStatus: "error" })
          if (isUnsupportedSchedulerAction(error)) throw error
          log.error("SchedulerStore: Load more executions failed", error as Error)
        }
      },

      loadStatistics: async () => {
        const { hostRevision } = get()
        try {
          const statistics = await getSchedulerDataSource().getStatistics()
          if (hostRevision === get().hostRevision) set({ statistics })
        } catch (error) {
          log.error("SchedulerStore: Load statistics failed", error as Error)
        }
      },

      refreshAll: async () => {
        if (needsRuntimeRebind)
          return get()
            .initialize()
            .catch(() => {})
        if (refreshPromise) return refreshPromise
        const { filter, selectedTaskId, hostRevision, schedulerHealth, isInitialized } = get()
        const source = getSchedulerDataSource()
        refreshPromise = (async () => {
          set({ isLoading: true })
          try {
            const [, statistics, health] = await Promise.all([
              refreshTaskRows(source),
              source.getStatistics(),
              isInitialized && schedulerHealth
                ? import("@/lib/scheduler").then((m) =>
                    get().hostRevision === hostRevision &&
                    get().schedulerHealth === schedulerHealth &&
                    !isRemoteHostActive()
                      ? m.refreshSchedulerSystem()
                      : undefined
                  )
                : undefined,
              selectedTaskId ? get().loadTaskExecutions(selectedTaskId) : undefined,
            ])
            if (get().hostRevision !== hostRevision || get().filter !== filter) return
            set({
              statistics,
              isLoading: false,
              ...(health && get().schedulerHealth === schedulerHealth ? runtimeState(health) : {}),
            })
          } catch (error) {
            if (get().hostRevision !== hostRevision) return
            log.error("SchedulerStore: Refresh all failed", error as Error)
            set({ error: "Failed to refresh scheduler data", isLoading: false })
          } finally {
            if (get().hostRevision === hostRevision) {
              refreshPromise = null
              if (refreshQueued) {
                refreshQueued = false
                await get().refreshAll()
              }
            }
          }
        })()

        return refreshPromise
      },

      // ========== UI Actions ==========

      selectTask: (taskId, selectedTaskSource) => {
        selectionRevision++
        historyRequest++
        set({
          selectedTaskId: taskId,
          selectedTaskSource,
          executions: [],
          historyReloadDepth: 0,
          historyStatus: taskId ? "loading" : "idle",
          historyMoreStatus: "idle",
          executionsCursor: null,
          hasMoreExecutions: false,
        })
        if (taskId) void get().loadTaskExecutions(taskId)
      },

      setFilter: (filter) => {
        set((state) => ({
          filter: { ...state.filter, ...filter },
        }))
        if (refreshPromise) refreshQueued = true
        else void get().refreshAll()
      },

      clearFilter: () => {
        set({ filter: {} })
        if (refreshPromise) refreshQueued = true
        else void get().refreshAll()
      },

      setListFilter: (patch) => {
        set((state) => ({ listFilter: { ...state.listFilter, ...patch } }))
      },

      toggleListKind: (kind) => {
        set((state) => {
          const kinds = state.listFilter.kinds.includes(kind)
            ? state.listFilter.kinds.filter((k) => k !== kind)
            : [...state.listFilter.kinds, kind]
          return { listFilter: { ...state.listFilter, kinds } }
        })
      },

      resetListFilter: () => {
        set({ listFilter: DEFAULT_SCHEDULER_LIST_FILTER })
      },

      toggleMultiSelection: (unifiedId: string) => {
        const current = get().multiSelection
        const next = current.includes(unifiedId)
          ? current.filter((id) => id !== unifiedId)
          : [...current, unifiedId]
        set({ multiSelection: next })
      },

      clearMultiSelection: () => {
        set((state) => (state.multiSelection.length === 0 ? state : { multiSelection: [] }))
      },

      setMultiSelection: (unifiedIds: string[]) => {
        // Dedup while preserving insertion order
        set({ multiSelection: Array.from(new Set(unifiedIds)) })
      },

      setError: (error) => {
        set({ error })
      },

      clearError: () => {
        set({ error: null })
      },

      // ========== Bulk Operations ==========

      // ========== Import/Export ==========

      exportTasks: async (taskIds) => {
        const { hostRevision } = get()
        try {
          const data = await getSchedulerDataSource().exportTasks(taskIds)
          if (hostRevision !== get().hostRevision) throw new Error("Scheduler host changed")
          return JSON.stringify(data, null, 2)
        } catch (error) {
          log.error("SchedulerStore: Export tasks failed", error as Error)
          if (hostRevision === get().hostRevision) set({ error: "Failed to export tasks" })
          throw error
        }
      },

      previewTaskImport: async (json, mode = "merge") => {
        const data = parseTaskImport(json)
        const source = getSchedulerDataSource()
        const isCurrent = captureSchedulerHost()
        const replacements =
          mode === "replace"
            ? (await source.listTasks()).map((task) => ({
                ...reviewedTaskVersion(task),
                name: task.name,
              }))
            : undefined
        if (!isCurrent()) throw new Error("Scheduler host changed")
        return { data, isCurrent, host: source.host, replacements }
      },

      importTasks: async ({ data, isCurrent, host, replacements }) => {
        const source = getSchedulerDataSource()
        const { hostRevision } = get()
        if (!isCurrent() || source.host !== host) {
          return { imported: 0, skipped: 0, errors: ["Scheduler host changed"] }
        }
        set({ isLoading: true, error: null })
        try {
          const result = replacements
            ? await source.importTasks(
                data,
                "replace",
                replacements.map(({ name: _name, ...version }) => version)
              )
            : await source.importTasks(data, "merge")
          if (result.imported > 0 && isCurrent()) {
            if (replacements) invalidateHistory()
            await refreshAfterWrite()
          }
          if (result.errors.length > 0 && isCurrent()) {
            set({ error: `Import completed with ${result.errors.length} error(s)` })
          }
          return result
        } catch (error) {
          if (
            error instanceof SchedulerApprovalCancelledError ||
            isUnsupportedSchedulerAction(error)
          )
            throw error
          const msg = error instanceof Error ? error.message : "Failed to import tasks"
          log.error("SchedulerStore: Import tasks failed", error as Error)
          if (isCurrent()) set({ error: msg })
          return { imported: 0, skipped: 0, errors: [msg] }
        } finally {
          if (hostRevision === get().hostRevision) set({ isLoading: false })
        }
      },

      // ========== Clone ==========

      cloneTask: async (taskId) => {
        const { hostRevision } = get()
        try {
          const source = getSchedulerDataSource()
          const originalTask = await source.getTask(taskId)
          if (hostRevision !== get().hostRevision) return null
          if (!originalTask) {
            set({ error: "Task not found" })
            return null
          }
          const trigger = { ...originalTask.trigger }
          delete trigger.nextRunOverride
          return {
            status: "paused",
            workspaceResolved: true,
            projectId: originalTask.projectId,
            endAt: originalTask.endAt,
            onSuccessTaskIds: originalTask.onSuccessTaskIds,
            onFailureTaskIds: originalTask.onFailureTaskIds,
            name: `${originalTask.name} (Copy)`,
            description: originalTask.description,
            type: originalTask.type,
            trigger,
            payload: originalTask.payload,
            config: originalTask.config,
            notification: originalTask.notification,
            tags: originalTask.tags,
          }
        } catch (error) {
          log.error("SchedulerStore: Clone task failed", error as Error)
          if (hostRevision === get().hostRevision) set({ error: "Failed to clone task" })
          return null
        }
      },

      // ========== Maintenance ==========

      cleanupOldExecutions: async (maxAgeDays = 30) => {
        const { hostRevision } = get()
        set({ error: null })
        try {
          const deleted = await getSchedulerDataSource().cleanupOldExecutions(maxAgeDays)
          if (hostRevision === get().hostRevision && deleted > 0) {
            log.info(`SchedulerStore: Cleaned up ${deleted} old executions`)
            invalidateHistory()
            await refreshAfterWrite()
          }
          return deleted
        } catch (error) {
          // Rethrown: `0` is also "nothing was old enough", and the caller
          // reports the count, so a failure must not read as a clean result.
          if (hostRevision === get().hostRevision)
            set({ error: error instanceof Error ? error.message : "Failed to clean up old runs" })
          log.error("SchedulerStore: Cleanup old executions failed", error as Error)
          throw error
        }
      },

      // ========== Execution Control ==========

      cancelExecution: async (executionId, expectedTaskId, local, expectedRunRevision) => {
        const source = local ? localDataSource : getSchedulerDataSource()
        // A plugin run is held by the plugin executor rather than by the
        // scheduler's controller map, so it is tried first. Asking the
        // scheduler about it would answer "not-owned-here" for a run this
        // process can in fact stop.
        if (
          expectedTaskId === undefined &&
          expectedRunRevision === undefined &&
          source.host === "local" &&
          isPluginTaskExecutionActive(executionId)
        ) {
          const stopped = cancelPluginTaskExecution(executionId)
          if (stopped) return { cancelled: true }
        }
        try {
          const outcome = await source.cancelExecution(
            executionId,
            expectedTaskId,
            expectedRunRevision
          )
          if (outcome.cancelled) {
            // The run settles itself through its own `finally`. Reloading the
            // selected task's page is what puts the settled row in front of the
            // user without waiting for the next poll.
            const { selectedTaskId } = get()
            if (selectedTaskId) await get().loadTaskExecutions(selectedTaskId)
          }
          return outcome
        } catch (error) {
          log.error("SchedulerStore: Cancel execution failed", error as Error)
          return { cancelled: false, reason: "not-found" }
        }
      },

      resendExecutionNotification: async (executionId, options, local) => {
        try {
          const source = local ? localDataSource : getSchedulerDataSource()
          const outcome = await source.resendExecutionNotification(executionId, options)
          const { selectedTaskId } = get()
          if (selectedTaskId) await get().loadTaskExecutions(selectedTaskId)
          return outcome
        } catch (error) {
          if (error instanceof SchedulerApprovalCancelledError) throw error
          log.error("SchedulerStore: Resend notification failed", error as Error)
          return {
            ok: false,
            reason: "delivery-failed",
            error: error instanceof Error ? error.message : String(error),
          }
        }
      },

      // ========== Permission Management ==========

      /**
       * Hydrate the policy from the account database for DISPLAY.
       *
       * Deliberately not called from `initialize`: this store's copy is what
       * the settings card renders, and the enforcement path
       * (`lib/scheduler/write-authority.ts`) reads `AppSettings` directly at
       * check time instead. That keeps a long-lived tab from enforcing a stale
       * policy, and keeps a Dexie read out of the scheduler's boot ordering.
       *
       * Until it resolves the store serves `DEFAULT_PERMISSION_POLICY`, which
       * is the restrictive answer (`agentAutoCreate: false`).
       */
      loadPermissionPolicy: async () => {
        if (policySave) return policySave
        const home = captureDatabaseScope()
        const displayed = get().permissionPolicy
        const { loadSchedulerPolicy } = await import("@/lib/scheduler/write-authority")
        if (!home.isActive()) return
        const permissionPolicy = await loadSchedulerPolicy()
        if (home.isActive() && get().permissionPolicy === displayed) set({ permissionPolicy })
      },

      updatePermissionPolicy: (update) => {
        const home = captureDatabaseScope()
        const write = saveSettings(({ schedulerPermissionPolicy }) => ({
          schedulerPermissionPolicy: {
            ...DEFAULT_PERMISSION_POLICY,
            ...schedulerPermissionPolicy,
            ...update,
          },
        })).then(
          (settings) => {
            if (write !== policySave) return
            policySave = undefined
            if (!home.isActive()) return
            set({
              permissionPolicy: settings.schedulerPermissionPolicy ?? DEFAULT_PERMISSION_POLICY,
            })
          },
          (error) => {
            if (write !== policySave) return
            policySave = undefined
            if (!home.isActive()) return
            log.error("scheduler.permissionPolicy.persistFailed", { error })
            void get().loadPermissionPolicy()
          }
        )
        policySave = write
        set({ permissionPolicy: { ...get().permissionPolicy, ...update } })
      },

      // ========== System Status ==========

      setSchedulerStatus: (status) => {
        if (status === "stopped") {
          initializationGeneration += 1
          initPromise = null
          teardownSchedulerSubscriptions()
          set({
            schedulerStatus: status,
            schedulerHealth: null,
            isInitialized: false,
            isLoading: false,
          })
          return
        }
        set({ schedulerStatus: status })
      },

      setAutoRefreshInterval: (seconds) => {
        // Clamped rather than validated: the only caller is a numeric input,
        // and a 1-second poll over Dexie + a paired-host RPC is a footgun.
        const clamped = Number.isFinite(seconds)
          ? Math.max(0, Math.min(3600, Math.round(seconds)))
          : 0
        set({ autoRefreshInterval: clamped })
      },

      // ========== Initialization ==========

      initialize: async () => {
        if (get().isInitialized) return

        // Deduplicate concurrent calls (SchedulerInitializer + useScheduler may both call)
        if (initPromise) return initPromise
        schedulerDatabaseUnsubscribe ??= onActiveDatabaseChange(invalidateSchedulerRuntime)
        schedulerTargetUnsubscribe ??= subscribeSchedulerHostTarget(() => {
          if (!needsRuntimeRebind) {
            if (!get().isInitialized && !initPromise) return
            invalidateHost()
          }
          void get().refreshAll()
        })
        if (activeDatabaseEpoch() > 0 && activeDatabaseName() === LEGACY_COGNIA_DB_NAME) {
          needsRuntimeRebind = true
          return
        }

        const generation = initializationGeneration
        const currentPromise = (async () => {
          set({ isLoading: true, error: null })
          try {
            const { initSchedulerSystem, stopSchedulerSystem } = await import("@/lib/scheduler")
            if (generation !== initializationGeneration) return
            const remote = isRemoteHostActive()
            if (!schedulerRoutingUnsubscribe) {
              schedulerRoutingUnsubscribe = subscribeActiveRemoteTransport(() => {
                if (isRemoteHostActive()) stopSchedulerSystem()
                invalidateSchedulerRuntime()
                void get().refreshAll()
              })
              if (remote) stopSchedulerSystem()
            }
            const health = remote ? null : await initSchedulerSystem()
            if (generation !== initializationGeneration) return

            // Load initial data
            needsRuntimeRebind = false
            await get().refreshAll()
            if (generation !== initializationGeneration) return

            if (remote !== isRemoteHostActive()) {
              if (!remote) stopSchedulerSystem()
              invalidateSchedulerRuntime()
              return get().initialize()
            }
            set(runtimeState(health))
          } catch (error) {
            if (generation !== initializationGeneration) return
            teardownSchedulerSubscriptions()
            log.error("SchedulerStore: Initialization failed", error as Error)
            set({
              error: "Failed to initialize scheduler",
              schedulerStatus: "stopped",
              isInitialized: false,
              schedulerHealth: null,
            })
            throw error
          } finally {
            if (generation === initializationGeneration) {
              set({ isLoading: false })
            }
          }
        })()
        initPromise = currentPromise

        try {
          await currentPromise
        } finally {
          if (initPromise === currentPromise) {
            initPromise = null
          }
        }
      },

      // ========== Reset ==========

      reset: () => {
        policySave = undefined
        initializationGeneration += 1
        initPromise = null
        teardownSchedulerSubscriptions()
        invalidateHost()
        set({ ...initialState, hostRevision: get().hostRevision })
      },
    }),
    {
      name: "cognia-scheduler",
      storage: persistCoalescedLocalStorage({ skipShallowEqual: true }),
      // `permissionPolicy` is deliberately absent. It is a rule about what
      // agents and plugins may do on the user's behalf, so it belongs inside
      // the account (encrypted, backed up, per-account) rather than in this
      // machine's localStorage, where every account shared one copy. It lives
      // in `AppSettings.schedulerPermissionPolicy` and is hydrated by
      // `loadPermissionPolicy`. What stays here is view state.
      partialize: (state) => ({
        autoRefreshInterval: state.autoRefreshInterval,
        filter: state.filter,
        listFilter: state.listFilter,
      }),
      // A persisted `listFilter` from before a field existed is merged over
      // the defaults, so a new axis reads as "unset" rather than `undefined`.
      merge: (persisted, current) => {
        const stored = (persisted ?? {}) as Partial<SchedulerState>
        return {
          ...current,
          ...stored,
          listFilter: { ...DEFAULT_SCHEDULER_LIST_FILTER, ...(stored.listFilter ?? {}) },
        }
      },
    }
  )
)

// ========== Selectors ==========

export const selectTasks = (state: SchedulerStore) => state.tasks
export const selectExecutions = (state: SchedulerStore) => state.executions
export const selectStatistics = (state: SchedulerStore) => state.statistics
export const selectSelectedTaskId = (state: SchedulerStore) => state.selectedTaskId
export const selectFilter = (state: SchedulerStore) => state.filter
export const selectIsLoading = (state: SchedulerStore) => state.isLoading
export const selectError = (state: SchedulerStore) => state.error
export const selectIsInitialized = (state: SchedulerStore) => state.isInitialized

export const selectSelectedTask = (state: SchedulerStore): ScheduledTask | undefined =>
  state.selectedTaskSource === "connector"
    ? undefined
    : state.tasks.find((t) => t.id === state.selectedTaskId)

export const selectSchedulerStatus = (state: SchedulerStore): SchedulerStatus =>
  state.schedulerStatus
