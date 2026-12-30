/**
 * App-source adapter: wraps the scheduler for the schedule the page currently
 * MANAGES into the unified source contract.
 *
 * This is the cognia-next "native" scheduler — chat / agent / skill /
 * external-agent / script / custom / plugin / backup tasks.
 *
 * ## Which host's tasks this emits (ADR-0128 §6)
 *
 * `SchedulerHostBar` lets the user pick whether this page reads and writes
 * *this device's* schedule or the *paired / remote host's*. That choice lives
 * in `scheduler-host-target.ts` and is resolved into a backend by
 * `getSchedulerDataSource()`. Every read and write below goes through it:
 *
 *   - `local`  → Dexie `liveQuery` over `scheduler-db` + `getTaskScheduler()`,
 *                exactly as before (push-based, no polling).
 *   - `paired` → the `scheduled_task_*` RPCs. There is no change feed across
 *                the companion transport, so `subscribe` polls at
 *                {@link REMOTE_TASK_POLL_INTERVAL_MS} and re-reads immediately
 *                after any write this source performs.
 *
 * The subscription re-attaches when the target flips
 * (`subscribeSchedulerHostTarget`), so switching hosts swaps the whole list
 * without a page reload. Before this, the sidebar / calendar / facet counts
 * always rendered the LOCAL rows while the detail pane, pause and run-now
 * (which go through the store) already followed the target — the two halves
 * of the page disagreed the moment a paired host was selected.
 *
 * The other four unified kinds (backup / workflow / system / connector) have
 * no cross-host RPC and are always this device's; `SchedulerHostBar` says so
 * while a paired schedule is being managed.
 */

import Dexie from "dexie"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { getTaskScheduler } from "@/lib/scheduler/task-scheduler"
import {
  getSchedulerDataSource,
  readLocalSchedulerRuns,
  type SchedulerDataSource,
} from "@/lib/scheduler/scheduler-data-source"
import { subscribeActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import {
  getRuntimeTargetContextRevision,
  subscribeRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import {
  schedulerManagementIdentity,
  subscribeSchedulerHostTarget,
  subscribePairedTaskChanges,
} from "@/lib/scheduler/scheduler-host-target"
import type {
  CreateScheduledTaskInput,
  ScheduledTask,
  TaskExecution,
  TaskExecutionTriggerSource,
  UpdateScheduledTaskInput,
} from "@/types/scheduler"
import { unifiedKindForTaskType, type UnifiedScheduledItem } from "@/types/scheduler/unified"
import type { TaskActionTarget } from "../task-revision"
import { toUnified } from "./app-task-mapper"
export { toUnified }
import { requireSourceOutcome, sourceRunOutcome } from "./outcome"
import { startSourcePoll } from "./source-poll"
import type {
  ItemActionArgs,
  ScheduledItemSource,
  ScheduledItemSourceObserver,
  ScheduledItemSubscription,
} from "./types"
import { filterRunsByKind, taskExecutionKind, toUnifiedFromTaskExecution } from "./run-mappers"

/**
 * Tasks owned by the connector subsystem live in the same Dexie table as
 * app tasks but belong under the `connector` kind in the unified UI. Skip
 * them so they don't appear twice.
 */
function isAppOwnedTask(task: ScheduledTask): boolean {
  return unifiedKindForTaskType(task.type) === "app"
}

function isPluginOwnedTask(task: ScheduledTask): boolean {
  return unifiedKindForTaskType(task.type) === "plugin"
}

/**
 * Minimal slice of `getTaskScheduler()` we depend on — narrows the surface so
 * tests can inject a mock without recreating the entire singleton. The real
 * scheduler matches this contract directly.
 */
export interface AppSourceScheduler {
  createTask(input: CreateScheduledTaskInput): Promise<ScheduledTask>
  updateTask(taskId: string, input: UpdateScheduledTaskInput): Promise<ScheduledTask | null>
  deleteTask(...args: ItemActionArgs): Promise<boolean>
  pauseTask(...args: ItemActionArgs): Promise<boolean>
  resumeTask(...args: ItemActionArgs): Promise<boolean>
  runTaskNow(
    taskId: string,
    opts?: Partial<TaskActionTarget> & { triggerSource?: TaskExecutionTriggerSource }
  ): Promise<unknown>
}

export interface AppSourceDb {
  getAllTasks(): Promise<ScheduledTask[]>
  getTask(taskId: string): Promise<ScheduledTask | null>
  getRecentExecutions?(limit: number): Promise<import("@/types/scheduler").TaskExecution[]>
  getRecentExecutionsMatching?(
    ownsTaskType: (taskType: string) => boolean,
    limit: number
  ): Promise<import("@/types/scheduler").TaskExecution[]>
  getExecutionsSinceMatching?(
    ownsTaskType: (taskType: string) => boolean,
    sinceIso: string
  ): Promise<import("@/types/scheduler").TaskExecution[]>
}

export interface RawSourceObserver<T> {
  next(items: T): void
  error?(err: unknown): void
}

export interface RawSourceSubscription {
  unsubscribe(): void
}

export interface RawObservable<T> {
  subscribe(observer: RawSourceObserver<T>): RawSourceSubscription
}

export interface AppSourceDeps {
  scheduler?: AppSourceScheduler
  db?: AppSourceDb
  /**
   * Replace the live-subscription factory. In production this is `liveQuery`
   * from Dexie; tests pass a stub that yields whatever the test wants.
   *
   * Only used while the LOCAL schedule is managed — a paired host has no
   * change feed and is polled instead.
   */
  observe?: (querier: () => Promise<ScheduledTask[]>) => RawObservable<ScheduledTask[]>
  /**
   * Resolve the backend for the schedule the page manages. Defaults to
   * `getSchedulerDataSource()`; only its `host` discriminator and the remote
   * methods are used — the local path still goes through `scheduler` / `db`
   * above so injected test doubles keep working.
   */
  dataSource?: () => SchedulerDataSource
  /** Subscribe to host-target flips. Defaults to `subscribeSchedulerHostTarget`. */
  onHostTargetChange?: (listener: () => void) => () => void
  /** Poll cadence while a paired schedule is managed. */
  remotePollIntervalMs?: number
}

/**
 * How often the paired host's task list is re-read. The companion transport
 * has no change feed for `scheduled_task_*`, and every write this source
 * performs re-reads immediately, so this only has to catch changes made
 * elsewhere (the host's own fires, another client). Deliberately slower than
 * the run poll: a task row changes far less often than its executions.
 */
export const REMOTE_TASK_POLL_INTERVAL_MS = 30_000

/**
 * The reads + writes one unified task source needs, resolved per call against
 * whichever host the page currently manages.
 */
interface TaskSourceBackend {
  readonly host: "local" | "remote"
  listTasks(): Promise<ScheduledTask[]>
  getTask(taskId: string): Promise<ScheduledTask | null>
  listRuns(
    limit: number,
    ownsExecution: (taskType: string) => boolean,
    since?: number
  ): Promise<TaskExecution[]>
  createTask(input: CreateScheduledTaskInput): Promise<ScheduledTask>
  updateTask(taskId: string, input: UpdateScheduledTaskInput): Promise<unknown>
  deleteTask(...args: ItemActionArgs): Promise<unknown>
  pauseTask(...args: ItemActionArgs): Promise<unknown>
  resumeTask(...args: ItemActionArgs): Promise<unknown>
  runTaskNow(...args: ItemActionArgs): Promise<unknown>
}

function localBackend(scheduler: () => AppSourceScheduler, db?: AppSourceDb): TaskSourceBackend {
  return {
    host: "local",
    listTasks: () => (db ?? schedulerDb).getAllTasks(),
    getTask: (taskId) => (db ?? schedulerDb).getTask(taskId),
    listRuns: (limit, ownsExecution, since) => {
      if (since !== undefined && db?.getExecutionsSinceMatching)
        return db.getExecutionsSinceMatching(ownsExecution, new Date(since).toISOString())
      if (db?.getRecentExecutionsMatching)
        return db.getRecentExecutionsMatching(ownsExecution, limit)
      return readLocalSchedulerRuns((home) =>
        since === undefined
          ? home.getRecentExecutionsMatching(ownsExecution, limit)
          : home.getExecutionsSinceMatching(ownsExecution, new Date(since).toISOString())
      )
    },
    createTask: (input) => scheduler().createTask(input),
    updateTask: (taskId, input) => scheduler().updateTask(taskId, input),
    deleteTask: (...args) => scheduler().deleteTask(...args),
    pauseTask: (...args) => scheduler().pauseTask(...args),
    resumeTask: (...args) => scheduler().resumeTask(...args),
    runTaskNow: (...args) => scheduler().runTaskNow(...args),
  }
}

function remoteBackend(source: SchedulerDataSource): TaskSourceBackend {
  return {
    host: "remote",
    listTasks: () => source.listTasks(),
    getTask: (taskId) => source.getTask(taskId),
    listRuns: async (limit, ownsExecution, since) => {
      if (since === undefined) return source.getRecentExecutionsMatching(ownsExecution, limit)
      const window = await source.getExecutionsSince(new Date(since))
      return window.filter((row) => ownsExecution(row.taskType))
    },
    createTask: (input) => source.createTask(input),
    updateTask: (taskId, input) => source.updateTask(taskId, input),
    deleteTask: (taskId, target) => source.deleteTask(taskId, undefined, undefined, target),
    pauseTask: (taskId, target) => source.pauseTask(taskId, undefined, target),
    resumeTask: (taskId, target) => source.resumeTask(taskId, undefined, target),
    runTaskNow: (taskId, target) => source.runTaskNow(taskId, { triggerSource: "run-now", target }),
  }
}

export async function readLocalTaskRuns(limit: number, since?: number) {
  const rows = await readLocalSchedulerRuns((home) => home.getRunSnapshot(limit, since))
  return rows.map(toUnifiedFromTaskExecution)
}

type SnapshotReader = NonNullable<ScheduledItemSource["sharedTaskRuns"]>
const pairedReaders = new WeakMap<SchedulerDataSource, SnapshotReader>()

function sharedTaskReader(source: SchedulerDataSource): SnapshotReader | undefined {
  if (source.host === "local") return readLocalTaskRuns
  if (!source.getRunSnapshot) return
  let read = pairedReaders.get(source)
  if (!read) {
    const snapshot = source.getRunSnapshot.bind(source)
    const mapped = new WeakMap<TaskExecution[], Awaited<ReturnType<SnapshotReader>>>()
    read = async (limit, since) => {
      const rows = await snapshot(limit, since)
      let runs = mapped.get(rows)
      if (!runs) {
        runs = rows.map(toUnifiedFromTaskExecution)
        mapped.set(rows, runs)
      }
      return runs
    }
    pairedReaders.set(source, read)
  }
  return read
}

export function createAppSource(
  deps: AppSourceDeps = {}
): ScheduledItemSource<CreateScheduledTaskInput, UpdateScheduledTaskInput> {
  return createTaskSource("app", isAppOwnedTask, deps)
}

/** Real plugin tasks share SchedulerDB and the TaskScheduler lifecycle. */
export function createPluginTaskSource(
  deps: AppSourceDeps = {}
): ScheduledItemSource<CreateScheduledTaskInput, UpdateScheduledTaskInput> {
  return createTaskSource("plugin", isPluginOwnedTask, deps)
}

function createTaskSource(
  kind: "app" | "plugin",
  ownsTask: (task: ScheduledTask) => boolean,
  deps: AppSourceDeps
): ScheduledItemSource<CreateScheduledTaskInput, UpdateScheduledTaskInput> {
  const local = localBackend(() => deps.scheduler ?? getTaskScheduler(), deps.db)
  // `Dexie.liveQuery`, not a named `liveQuery` import: dexie's CJS build makes
  // `liveQuery` non-enumerable, so SWC's wildcard interop drops it the moment a
  // module also imports the `Dexie` default. See `lib/db/outbound-jobs.ts`.
  const observe = deps.observe ?? ((querier) => Dexie.liveQuery(querier))
  const resolveDataSource = deps.dataSource ?? getSchedulerDataSource
  const onHostTargetChange = deps.onHostTargetChange ?? subscribeSchedulerHostTarget
  const remotePollIntervalMs = deps.remotePollIntervalMs ?? REMOTE_TASK_POLL_INTERVAL_MS

  /**
   * Resolve the backend for the schedule currently managed. Re-resolved on
   * every call so a host switch takes effect without recreating the source
   * (the registry holds one instance for the process lifetime).
   */
  function backend(): TaskSourceBackend {
    const dataSource = resolveDataSource()
    return dataSource.host === "remote" ? remoteBackend(dataSource) : local
  }

  const remoteRefreshers = new Map<() => void, string>()
  function remoteTarget() {
    return `${getRuntimeTargetContextRevision()}:${schedulerManagementIdentity()}`
  }

  async function write<T>(operation: (active: TaskSourceBackend) => Promise<T>) {
    const active = backend()
    if (active.host === "local") return operation(active)
    const target = remoteTarget()
    const result = await operation(active)
    for (const [refresh, current] of remoteRefreshers) {
      if (current === target) refresh()
    }
    return result
  }

  return {
    kind,
    get sharedRunsLive() {
      return resolveDataSource().host === "local"
    },
    get sharedTaskRuns() {
      return deps.db ? undefined : sharedTaskReader(resolveDataSource())
    },

    subscribe(observer: ScheduledItemSourceObserver): ScheduledItemSubscription {
      let disposed = false
      let detach: (() => void) | null = null

      let generation = 0
      const attach = () => {
        const revision = ++generation
        detach?.()
        detach = null
        if (disposed) return
        const active = backend()
        observer.loading?.()
        const emit = (tasks: ScheduledTask[]) => {
          if (disposed || generation !== revision) return
          observer.next(tasks.filter(ownsTask).map(toUnified))
        }
        const fail = (err: unknown) => {
          if (disposed || generation !== revision) return
          observer.error?.(err)
        }

        if (active.host === "local") {
          const sub = observe(() => active.listTasks()).subscribe({
            next: emit,
            error: fail,
          })
          detach = () => sub.unsubscribe()
          return
        }

        const target = remoteTarget()
        const poll = startSourcePoll({
          intervalMs: remotePollIntervalMs,
          read: active.listTasks,
          next: emit,
          error: fail,
        })
        const offWrites = subscribePairedTaskChanges((tasks) => {
          if (tasks) poll.publish(tasks)
          else poll.refresh()
        })
        remoteRefreshers.set(poll.refresh, target)
        detach = () => {
          offWrites()
          poll.unsubscribe()
          remoteRefreshers.delete(poll.refresh)
        }
      }

      const offTargetChange = onHostTargetChange(attach)
      const offRemoteChange = subscribeActiveRemoteTransport(attach)
      const offContextChange = subscribeRuntimeTargetContext(attach)
      attach()

      return {
        unsubscribe: () => {
          disposed = true
          offTargetChange()
          offRemoteChange()
          offContextChange()
          detach?.()
          detach = null
        },
      }
    },

    async list(): Promise<UnifiedScheduledItem[]> {
      const tasks = await backend().listTasks()
      return tasks.filter(ownsTask).map(toUnified)
    },

    async listRuns(limit, options) {
      const ownsExecution = (taskType: string) => taskExecutionKind(taskType) === kind
      const executions = await backend().listRuns(limit, ownsExecution, options?.since)
      const runs = executions.map(toUnifiedFromTaskExecution)
      return filterRunsByKind(runs, kind)
    },

    async get(sourceId: string): Promise<UnifiedScheduledItem | undefined> {
      const task = await backend().getTask(sourceId)
      if (!task) return undefined
      if (!ownsTask(task)) return undefined
      return toUnified(task)
    },

    async create(input: CreateScheduledTaskInput): Promise<UnifiedScheduledItem> {
      const task = await write((active) => active.createTask(input))
      return toUnified(task)
    },

    async update(sourceId: string, input: UpdateScheduledTaskInput): Promise<void> {
      const result = await write((active) => active.updateTask(sourceId, input))
      requireSourceOutcome(result, `Scheduled task ${sourceId} was not found.`)
    },

    async delete(...args: ItemActionArgs): Promise<void> {
      const [sourceId] = args
      const result = await write((active) => active.deleteTask(...args))
      requireSourceOutcome(result, `Scheduled task ${sourceId} was not found.`)
    },

    async pause(...args: ItemActionArgs): Promise<void> {
      const [sourceId] = args
      const result = await write((active) => active.pauseTask(...args))
      requireSourceOutcome(result, `Scheduled task ${sourceId} could not be paused.`)
    },

    async resume(...args: ItemActionArgs): Promise<void> {
      const [sourceId] = args
      const result = await write((active) => active.resumeTask(...args))
      requireSourceOutcome(result, `Scheduled task ${sourceId} could not be resumed.`)
    },

    async runNow(...args: ItemActionArgs) {
      const [sourceId] = args
      const result = await write((active) => active.runTaskNow(...args))
      requireSourceOutcome(result, `Scheduled task ${sourceId} was not found.`)
      return sourceRunOutcome(result)
    },
  }
}

/**
 * Map an internal `ScheduledTask` row to the unified shape. Exported so the
 * adapter test can assert on the conversion without a Dexie roundtrip.
 */
