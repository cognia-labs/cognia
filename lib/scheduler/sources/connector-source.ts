/**
 * Connector-source adapter — surfaces the proactive-outbound subsystem
 * (`lib/connectors/scheduled-outbound.ts`) as unified scheduler items.
 *
 * The connector subsystem persists two flavours of scheduled work:
 *
 *   1. `connection:scheduled:digest` — periodic AI-driven digest tasks that
 *      live in the same scheduler-db `tasks` table as native app tasks. We
 *      surface each one as its own `connector` unified item so users can
 *      pause / resume / delete / run them from the scheduler page.
 *
 *   2. `connection:outbound:send` — one-shot outbound delivery tasks. There
 *      can be hundreds per day; surfacing each one as a unified row would
 *      flood the sidebar. Instead, we expose a single synthetic rollup row
 *      `connector:outbound:queue` whose metadata reads the outbound-queue
 *      Dexie table's live `count()` and the recent `connectorAudit` rows.
 *
 * The `app-source.ts` adapter excludes rows whose `type` starts with
 * `CONNECTOR_TASK_TYPE_PREFIX` so connector jobs are not double-listed
 * under both "app" and "connector".
 *
 * Capabilities:
 *   - digest items: read + pause + resume + delete + runNow + edit (via
 *     the underlying scheduler-db CRUD, same as app-source)
 *   - outbound rollup: read-only (no actions surfaced). Manipulating the
 *     runner master switch from the scheduler page is out of scope for
 *     this pass — operators can still inspect queue length + recent
 *     delivery audit through the detail view.
 */

import Dexie from "dexie"
import type { ConnectorAuditRow } from "@/lib/db/connector-types"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { getTaskScheduler } from "@/lib/scheduler/task-scheduler"
import { getDb } from "@/lib/db/schema"
import { connectionsHref } from "@/lib/settings/deep-link"
import type { ScheduledTask, UpdateScheduledTaskInput } from "@/types/scheduler"
import { toUnified } from "./app-task-mapper"
import { readLocalTaskRuns, type AppSourceScheduler } from "./app-source"
import { makeUnifiedId, type UnifiedScheduledItem } from "@/types/scheduler/unified"
import { requireSourceOutcome, sourceRunOutcome } from "./outcome"
import type {
  ItemActionArgs,
  ScheduledItemSource,
  ScheduledItemSourceObserver,
  ScheduledItemSubscription,
} from "./types"
import { filterRunsByKind, toUnifiedFromAudit, toUnifiedFromTaskExecution } from "./run-mappers"

/**
 * Task-type prefix that distinguishes connector-owned scheduler rows from
 * generic app tasks. Exported so `app-source.ts` can apply the inverse
 * filter without duplicating the constant.
 */
export const CONNECTOR_TASK_TYPE_PREFIX = "connection:"

/** Task type identifying a periodic digest job. */
export const CONNECTOR_DIGEST_TYPE = "connection:scheduled:digest"

/**
 * Stable sourceId of the synthetic outbound-queue rollup. The unifiedId
 * is `connector:outbound:queue`.
 */
export const CONNECTOR_QUEUE_SOURCE_ID = "outbound:queue"

/**
 * The rollup's trigger, for display only: nothing emits it, and the row is
 * read-only. Labelled under `scheduler.eventTypePresets`.
 */
export const CONNECTOR_OUTBOUND_EVENT = "connector:outbound"

export type ConnectorSourceScheduler = Omit<AppSourceScheduler, "createTask">

export interface ConnectorSourceDb {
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

export interface OutboundQueueProbe {
  /** Resolves to the current pending outbound count. */
  count(): Promise<number>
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

export interface ConnectorSourceDeps {
  scheduler?: ConnectorSourceScheduler
  db?: ConnectorSourceDb
  /**
   * Probe for the outbound-queue table. Default reads
   * `getDb().outboundQueue.count()`. Tests inject a stub.
   */
  outboundQueueProbe?: OutboundQueueProbe
  /**
   * Replace the live-subscription factory. Default is `liveQuery` (Dexie).
   */
  observe?: (querier: () => Promise<ScheduledTask[]>) => RawObservable<ScheduledTask[]>
  /**
   * Replace the queue-count live observer. Default polls
   * `outboundQueueProbe.count()` via `liveQuery`.
   */
  observeQueueCount?: (querier: () => Promise<number>) => RawObservable<number>
  listAuditRuns?: (
    limit: number,
    options?: import("./types").ListRunsOptions
  ) => Promise<ConnectorAuditRow[]>
}

function isOutboundAudit(row: ConnectorAuditRow) {
  return (
    row.kind.startsWith("outbound.") ||
    row.kind.startsWith("delivery.") ||
    row.kind.startsWith("broadcast.")
  )
}

export function createConnectorSource(
  deps: ConnectorSourceDeps = {}
): ScheduledItemSource<never, UpdateScheduledTaskInput> {
  const scheduler = () => deps.scheduler ?? getTaskScheduler()
  const db = deps.db ?? schedulerDb
  const queueProbe: OutboundQueueProbe = deps.outboundQueueProbe ?? {
    count: () => getDb().outboundQueue.count(),
  }
  // `Dexie.liveQuery`, not a named `liveQuery` import: dexie's CJS build makes
  // `liveQuery` non-enumerable, so SWC's wildcard interop drops it the moment a
  // module also imports the `Dexie` default. See `lib/db/outbound-jobs.ts`.
  const observe = deps.observe ?? ((querier) => Dexie.liveQuery(querier))
  const observeQueueCount = deps.observeQueueCount ?? ((querier) => Dexie.liveQuery(querier))
  const listAuditRuns = async (limit: number, options?: import("./types").ListRunsOptions) => {
    if (deps.listAuditRuns) {
      const rows = await (options ? deps.listAuditRuns(limit, options) : deps.listAuditRuns(limit))
      return rows.filter(isOutboundAudit)
    }
    const audit = getDb().connectorAudit
    if (options?.since !== undefined) {
      return audit
        .where("at")
        .aboveOrEqual(options.since)
        .reverse()
        .filter(isOutboundAudit)
        .toArray()
    }
    return audit.orderBy("at").reverse().filter(isOutboundAudit).limit(limit).toArray()
  }

  /**
   * Compose the unified list: connector digest items + the queue rollup row.
   * Tasks whose `type` doesn't start with `connection:` are ignored (they
   * belong to the app source).
   */
  async function buildItems(): Promise<UnifiedScheduledItem[]> {
    const [allTasks, queueLength] = await Promise.all([db.getAllTasks(), queueProbe.count()])
    const digests = allTasks
      .filter((t) => t.type.startsWith(CONNECTOR_TASK_TYPE_PREFIX))
      .map((t) => toUnifiedConnectorDigest(t))
    return [...digests, toUnifiedOutboundQueue(queueLength)]
  }

  return {
    kind: "connector",
    sharedTaskRuns: deps.db ? undefined : readLocalTaskRuns,
    liveRuns: !deps.listAuditRuns,
    async listExtraRuns(limit, options) {
      return (await listAuditRuns(limit, options)).map(toUnifiedFromAudit)
    },

    subscribe(observer: ScheduledItemSourceObserver): ScheduledItemSubscription {
      let latestTasks: ScheduledTask[] | undefined
      let latestQueueLen: number | undefined
      const emit = (): void => {
        if (!latestTasks || latestQueueLen === undefined) return
        const digests = latestTasks
          .filter((t) => t.type.startsWith(CONNECTOR_TASK_TYPE_PREFIX))
          .map((t) => toUnifiedConnectorDigest(t))
        observer.next([...digests, toUnifiedOutboundQueue(latestQueueLen)])
      }

      const taskSub = observe(() => db.getAllTasks()).subscribe({
        next: (tasks: ScheduledTask[]) => {
          latestTasks = tasks
          emit()
        },
        error: (err: unknown) => {
          latestTasks = undefined
          observer.error?.(err)
        },
      })
      const queueSub = observeQueueCount(() => queueProbe.count()).subscribe({
        next: (count: number) => {
          latestQueueLen = count
          emit()
        },
        error: (err: unknown) => {
          latestQueueLen = undefined
          observer.error?.(err)
        },
      })

      return {
        unsubscribe: () => {
          taskSub.unsubscribe()
          queueSub.unsubscribe()
        },
      }
    },

    async list(): Promise<UnifiedScheduledItem[]> {
      return buildItems()
    },

    async listRuns(limit, options) {
      const ownsConnector = (taskType: string) => taskType.startsWith(CONNECTOR_TASK_TYPE_PREFIX)
      const since = options?.since
      const executionsPromise =
        since !== undefined
          ? db.getExecutionsSinceMatching
            ? db.getExecutionsSinceMatching(ownsConnector, new Date(since).toISOString())
            : !db.getRecentExecutionsMatching
              ? schedulerDb.getExecutionsSinceMatching(ownsConnector, new Date(since).toISOString())
              : db.getRecentExecutionsMatching(ownsConnector, limit)
          : (db.getRecentExecutionsMatching?.(ownsConnector, limit) ??
            schedulerDb.getRecentExecutionsMatching(ownsConnector, limit))
      const auditPromise =
        options !== undefined ? listAuditRuns(limit, options) : listAuditRuns(limit)
      const [executions, auditRows] = await Promise.all([executionsPromise, auditPromise])
      const merged = [
        ...filterRunsByKind(executions.map(toUnifiedFromTaskExecution), "connector"),
        ...auditRows.map(toUnifiedFromAudit),
      ].sort((a, b) => b.startedAt - a.startedAt)
      if (since !== undefined) {
        return merged.filter((run) => run.startedAt >= since)
      }
      return merged.slice(0, limit)
    },

    async get(sourceId: string): Promise<UnifiedScheduledItem | undefined> {
      if (sourceId === CONNECTOR_QUEUE_SOURCE_ID) {
        const queueLength = await queueProbe.count()
        return toUnifiedOutboundQueue(queueLength)
      }
      const task = await db.getTask(sourceId)
      if (!task) return undefined
      if (!task.type.startsWith(CONNECTOR_TASK_TYPE_PREFIX)) return undefined
      return toUnifiedConnectorDigest(task)
    },

    create(): Promise<UnifiedScheduledItem> {
      return Promise.reject(
        new Error(
          "Connector job creation is not supported here — schedule a digest from the conversation override settings."
        )
      )
    },

    async update(sourceId: string, input: UpdateScheduledTaskInput): Promise<void> {
      if (sourceId === CONNECTOR_QUEUE_SOURCE_ID) return
      requireSourceOutcome(
        await scheduler().updateTask(sourceId, input),
        `Scheduled task ${sourceId} was not found.`
      )
    },

    async delete(...args: ItemActionArgs): Promise<void> {
      const [sourceId] = args
      if (sourceId === CONNECTOR_QUEUE_SOURCE_ID) return
      requireSourceOutcome(
        await scheduler().deleteTask(...args),
        `Scheduled task ${sourceId} was not found.`
      )
    },

    async pause(...args: ItemActionArgs): Promise<void> {
      const [sourceId] = args
      if (sourceId === CONNECTOR_QUEUE_SOURCE_ID) return
      requireSourceOutcome(
        await scheduler().pauseTask(...args),
        `Scheduled task ${sourceId} could not be paused.`
      )
    },

    async resume(...args: ItemActionArgs): Promise<void> {
      const [sourceId] = args
      if (sourceId === CONNECTOR_QUEUE_SOURCE_ID) return
      requireSourceOutcome(
        await scheduler().resumeTask(...args),
        `Scheduled task ${sourceId} could not be resumed.`
      )
    },

    async runNow(...args: ItemActionArgs) {
      const [sourceId] = args
      if (sourceId === CONNECTOR_QUEUE_SOURCE_ID) return
      const result = await scheduler().runTaskNow(...args)
      requireSourceOutcome(result, `Scheduled task ${sourceId} was not found.`)
      return sourceRunOutcome(result)
    },
  }
}

/**
 * Map a `connection:scheduled:digest` (or any `connection:*`) row to the
 * unified shape. Exported so tests can assert on the mapping without a
 * Dexie roundtrip.
 */
export function toUnifiedConnectorDigest(task: ScheduledTask): UnifiedScheduledItem {
  return { ...toUnified(task), description: task.description ?? task.type }
}

/**
 * Build the synthetic outbound-queue rollup row. The displayed name embeds
 * the live queue length so the sidebar surface communicates pressure at a
 * glance.
 */
export function toUnifiedOutboundQueue(queueLength: number): UnifiedScheduledItem {
  return {
    unifiedId: makeUnifiedId("connector", CONNECTOR_QUEUE_SOURCE_ID),
    kind: "connector",
    sourceId: CONNECTOR_QUEUE_SOURCE_ID,
    name: `Outbound queue (${queueLength})`,
    nameKey: "unifiedNames.outboundQueue",
    nameValues: { count: queueLength },
    description: "Connector outbound delivery queue",
    descriptionKey: "unifiedNames.outboundQueueDescription",
    status: queueLength > 0 ? "active" : "unknown",
    // A colon id so the trigger column reads its preset label ("When a
    // message is queued to send"). The dotted "outbound.queue" could not be a
    // message key, so the row printed the raw id.
    triggerSummary: { type: "event", eventType: CONNECTOR_OUTBOUND_EVENT },
    origin: {
      tableName: "outboundQueue",
      // `connectionsHref` owns the param spelling: the hand-written
      // `connTab` was read by nothing, so this landed on Overview.
      deepLinkHref: connectionsHref({ tab: "outbound" }),
    },
    capabilities: { runNow: false, pause: false, edit: false, delete: false },
  }
}
