/**
 * Scheduler persistence.
 *
 * The two stores live in the ACCOUNT database (`CogniaDB`, schema v219) as
 * `scheduledTasks` / `scheduledTaskRuns`. They used to be a standalone Dexie
 * database named `CogniaSchedulerDB`, which meant a schedule was shared across
 * accounts, stored its prompts and webhook URLs in the clear, sat outside the
 * data-governance catalog, and was silently absent from every backup. Folding
 * it into the account database fixes all four at once.
 *
 * What did NOT change is placement: ADR-0128 decision 6 says every host keeps
 * its own schedule and nothing hands tasks between hosts. The account database
 * is still local to its host, and `scheduler-host-target.ts` still routes a
 * client to a paired host over `scheduled_task_*` RPCs. Account scoping and
 * host placement are different axes.
 *
 * `SchedulerDatabase` survives as a facade over that database so the ~60 call
 * sites keep their method surface. It is deliberately NOT a Dexie subclass any
 * more, so anything that needs raw Dexie behaviour has to ask for it here (see
 * `transaction`) rather than reaching through a table handle.
 */

import { sanitizeScheduledOutboundPayload } from "@cognia/a2ui-core/segment-sanitize"
import Dexie from "dexie"
import type { EntityTable } from "dexie"
import type {
  ScheduledTask,
  ScheduledTaskType,
  TaskExecution,
  ScheduledTaskStatus,
  TaskFilter,
  TaskStatistics,
  TaskExecutionPhase,
} from "@/types/scheduler"
import { isTaskExecutionPhaseName } from "@cognia/plugin-contract/types/scheduler/execution-phases"
import type { DBScheduledTask, DBTaskExecution } from "@/lib/db/scheduled-task-types"
import { activeDatabaseEpoch, activeDatabaseName, getDb } from "@/lib/db/schema"
import { parseStoredItemOwner } from "@/lib/placement/ownership"
import { parseStoredContactLease } from "./contact-lease"
import { acceptsWorkspaceMove } from "@/lib/workspace/workspace-removal"
import { loggers } from "@cognia/logging"
import {
  parsePendingStarts,
  withPendingStart,
  withoutPendingStarts,
  type PendingQueuedStart,
  type PendingRetry,
  type PendingSlotClaim,
  type PendingStart,
} from "./pending-starts"

const log = loggers.app

export type TaskRunCounts = Pick<ScheduledTask, "runCount" | "successCount" | "failureCount">

/**
 * Scheduler tables a headless host deliberately does NOT snapshot.
 *
 * `cli/src/db/bootstrap.ts` snapshots Dexie to a JSON file and every mutation
 * schedules a re-dump, so a high-churn table makes the snapshot cost grow with
 * uptime. `scheduledTasks` is low-churn configuration and MUST survive a
 * restart. Without it a `cognia serve` brain reboots with an empty schedule and
 * silently stops firing. `scheduledTaskRuns` is append-heavy history the brain
 * does not need across restarts: failures are already durable in
 * `connectorAudit` and the Notification Center, and `interruptStaleExecutions()`
 * has nothing to reconcile when the table starts empty.
 *
 * Work the scheduler has accepted but not begun does NOT live in the runs
 * table for exactly this reason: claimed slots and scheduled retries are kept
 * on the task row (`DBScheduledTask.pendingStarts`), so a brain restart still
 * runs them. What a brain restart does lose is the placeholder row of a start
 * buffered behind a running one (`recordBufferedStart`), which elsewhere a
 * restart settles as `interrupted-on-restart`; there it leaves no row at all.
 *
 * This is intentional dormancy, so it is labelled on all three axes: here at
 * the type, in the snapshot source that consumes it, and pinned by
 * `scheduler-db.test.ts` / `bootstrap.test.ts`. Do not "fix" it by adding the
 * runs table to the snapshot. Measure the flush cost first (see W3.1).
 *
 * Since v219 these are tables of the ACCOUNT database, so the exclusion is
 * applied to the primary snapshot source rather than to a second database.
 */
export const SCHEDULER_SNAPSHOT_EXCLUDED_TABLES: readonly string[] = ["scheduledTaskRuns"]

/**
 * Thrown by `createExecution(..., { disallowOverlap: true })` when another live
 * scheduler instance sharing the account database already holds a running or
 * non-queued pending execution for the same task.
 */
export class SchedulerOverlapConflictError extends Error {
  readonly conflictingExecutionId: string

  constructor(taskId: string, conflictingExecutionId: string) {
    super(`Task ${taskId} already has a live execution (${conflictingExecutionId})`)
    this.name = "SchedulerOverlapConflictError"
    this.conflictingExecutionId = conflictingExecutionId
  }
}

export function isSchedulerOverlapConflictError(
  error: unknown
): error is SchedulerOverlapConflictError {
  return (
    error instanceof SchedulerOverlapConflictError ||
    (error instanceof Error && error.name === "SchedulerOverlapConflictError")
  )
}

/** Max compact execution receipts retained on each persisted task row. */
const MAX_RECENT_RUN_RECEIPTS = 16
const MAX_RECEIPT_ERROR_CHARS = 512

interface CompactRunReceipt {
  id: string
  status: TaskExecution["status"]
  retryAttempt: number
  originExecutionId?: string
  duration?: number
  scheduledFor?: string
  triggerSource?: TaskExecution["triggerSource"]
  terminalReason?: string
  retryScheduledAt?: string
  startedAt: string
  completedAt?: string
  error?: string
  delivery?: TaskExecution["delivery"]
  /** True while the row was persisted before its executor was invoked (`dispatch: "starting"`). */
  preDispatch?: true
}

function parseRunReceipts(raw: string | undefined): CompactRunReceipt[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (entry): entry is CompactRunReceipt =>
        Boolean(entry) &&
        typeof entry === "object" &&
        typeof (entry as { id?: unknown }).id === "string" &&
        typeof (entry as { status?: unknown }).status === "string" &&
        typeof (entry as { startedAt?: unknown }).startedAt === "string"
    )
  } catch {
    return []
  }
}

function toCompactRunReceipt(
  execution: TaskExecution,
  options?: { preDispatch?: boolean }
): CompactRunReceipt {
  const trimmedError =
    execution.error && execution.error.length > MAX_RECEIPT_ERROR_CHARS
      ? execution.error.slice(0, MAX_RECEIPT_ERROR_CHARS)
      : execution.error
  return {
    id: execution.id,
    status: execution.status,
    retryAttempt: execution.retryAttempt,
    ...(execution.originExecutionId ? { originExecutionId: execution.originExecutionId } : {}),
    ...(execution.duration !== undefined ? { duration: execution.duration } : {}),
    ...(execution.scheduledFor ? { scheduledFor: execution.scheduledFor.toISOString() } : {}),
    ...(execution.triggerSource ? { triggerSource: execution.triggerSource } : {}),
    ...(execution.terminalReason ? { terminalReason: execution.terminalReason } : {}),
    ...(execution.retryScheduledAt
      ? { retryScheduledAt: execution.retryScheduledAt.toISOString() }
      : {}),
    startedAt: execution.startedAt.toISOString(),
    ...(execution.completedAt ? { completedAt: execution.completedAt.toISOString() } : {}),
    ...(trimmedError !== undefined ? { error: trimmedError } : {}),
    ...(execution.delivery ? { delivery: execution.delivery } : {}),
    ...(options?.preDispatch ? { preDispatch: true as const } : {}),
  }
}

function upsertRunReceipt(
  raw: string | undefined,
  execution: TaskExecution,
  options?: { preDispatch?: boolean }
): string {
  const existing = parseRunReceipts(raw).filter((entry) => entry.id !== execution.id)
  existing.push(toCompactRunReceipt(execution, options))
  const bounded =
    existing.length > MAX_RECENT_RUN_RECEIPTS
      ? existing.slice(existing.length - MAX_RECENT_RUN_RECEIPTS)
      : existing
  return JSON.stringify(bounded)
}

function materializeReceipt(task: DBScheduledTask, receipt: CompactRunReceipt): TaskExecution {
  return {
    id: receipt.id,
    taskId: task.id,
    taskName: task.name,
    taskType: task.type as ScheduledTaskType,
    status: receipt.status,
    retryAttempt: receipt.retryAttempt ?? 0,
    ...(receipt.originExecutionId ? { originExecutionId: receipt.originExecutionId } : {}),
    ...(receipt.duration !== undefined ? { duration: receipt.duration } : {}),
    ...(receipt.scheduledFor ? { scheduledFor: new Date(receipt.scheduledFor) } : {}),
    ...(receipt.triggerSource ? { triggerSource: receipt.triggerSource } : {}),
    ...(receipt.terminalReason ? { terminalReason: receipt.terminalReason } : {}),
    ...(receipt.retryScheduledAt ? { retryScheduledAt: new Date(receipt.retryScheduledAt) } : {}),
    startedAt: new Date(receipt.startedAt),
    ...(receipt.completedAt ? { completedAt: new Date(receipt.completedAt) } : {}),
    ...(receipt.error !== undefined ? { error: receipt.error } : {}),
    ...(receipt.delivery ? { delivery: receipt.delivery } : {}),
    logs: [],
  }
}

function materializePendingStart(task: DBScheduledTask, start: PendingStart): TaskExecution {
  const scheduledFor =
    start.kind === "retry" ? (start.scheduledFor ?? start.availableAt) : start.scheduledFor
  const isAttempt = start.kind === "retry" || start.kind === "follow"
  return {
    id: start.executionId,
    taskId: task.id,
    taskName: task.name,
    taskType: task.type as ScheduledTaskType,
    status: start.kind === "follow" ? "running" : "pending",
    retryAttempt: isAttempt ? start.attempt : 0,
    ...(isAttempt && start.originExecutionId ? { originExecutionId: start.originExecutionId } : {}),
    ...(scheduledFor ? { scheduledFor } : {}),
    triggerSource: start.kind === "retry" ? "retry" : start.triggerSource,
    startedAt:
      start.kind === "queued"
        ? start.queuedAt
        : start.kind === "retry"
          ? start.availableAt
          : start.kind === "follow"
            ? start.startedAt
            : start.scheduledFor,
    logs: [],
  }
}

/**
 * Thrown by a pinned facade ({@link SchedulerDatabase.pinned}) when the account
 * database it was pinned to is no longer the active one. Nothing was read or
 * written: the database the work belongs to is closed, and the one open now
 * belongs to another account.
 */
export class SchedulerDatabaseMovedError extends Error {
  readonly databaseName: string

  constructor(databaseName: string) {
    super(`The account database ${databaseName} is no longer the active one`)
    this.name = "SchedulerDatabaseMovedError"
    this.databaseName = databaseName
  }
}

/**
 * Facade over the account database's two scheduler stores.
 *
 * Not a Dexie subclass. `tasks` / `executions` are getters that resolve
 * `getDb()` on every access rather than capturing a handle, because the active
 * account database is swapped wholesale on account switch and lock
 * (`activateAccountDatabase` / `closeCachedDb` in `lib/db/schema.ts`). A
 * captured handle would keep serving the previous account's rows.
 *
 * Resolving on every access is also what makes a late write dangerous: work
 * that began in one account and finishes after a switch would land in the
 * next account's database. Work that outlives a moment (a run, from its start
 * to its settlement) writes through {@link SchedulerDatabase.pinned}, which
 * refuses every access once its database is no longer the active one. The
 * check runs at each table access, inside transactions too, so a switch in
 * the middle of one aborts it rather than finishing it elsewhere.
 *
 * Both getters are `private`: a caller outside this module that reaches for a
 * raw table handle bypasses the (de)serialization below and would read the
 * stored shape, not a `ScheduledTask`. Use the methods, or add one.
 */
class SchedulerDatabase {
  /** The account database this facade is pinned to; none follows the active one. */
  private readonly pinnedTo: string | undefined
  /**
   * The activation epoch captured when pinned. Bumped on every account switch
   * or lock, so locking and re-unlocking the same account does not reactivate
   * work from the previous unlocked session.
   */
  private readonly pinnedEpoch: number | undefined

  constructor(pinnedTo?: string, pinnedEpoch?: number) {
    this.pinnedTo = pinnedTo
    this.pinnedEpoch = pinnedEpoch
  }

  /**
   * A facade bound to `databaseName` and its activation epoch (the active one
   * by default): it serves that database while that activation stays current
   * and throws {@link SchedulerDatabaseMovedError} after a switch or lock.
   */
  pinned(
    databaseName: string = activeDatabaseName(),
    databaseEpoch: number | undefined = databaseName === activeDatabaseName()
      ? activeDatabaseEpoch()
      : undefined
  ): SchedulerDatabase {
    return new SchedulerDatabase(databaseName, databaseEpoch)
  }

  /** Whether this facade serves its database now: always, unless pinned to one no longer active. */
  isActive(): boolean {
    if (this.pinnedTo === undefined) return true
    if (activeDatabaseName() !== this.pinnedTo) return false
    if (this.pinnedEpoch !== undefined && activeDatabaseEpoch() !== this.pinnedEpoch) return false
    return true
  }

  private db(): ReturnType<typeof getDb> {
    const pinned = this.pinnedTo
    if (pinned !== undefined && !this.isActive()) {
      throw new SchedulerDatabaseMovedError(pinned)
    }
    return getDb()
  }

  private get tasks(): EntityTable<DBScheduledTask, "id"> {
    return this.db().scheduledTasks as unknown as EntityTable<DBScheduledTask, "id">
  }

  private get executions(): EntityTable<DBTaskExecution, "id"> {
    return this.db().scheduledTaskRuns as unknown as EntityTable<DBTaskExecution, "id">
  }

  /**
   * Delegate to the account database's transaction.
   *
   * The three internal callers open `rw` over both scheduler stores. Now that
   * the stores are tables of the SAME Dexie instance, that transaction is a
   * genuine one rather than two databases updated in sequence, so a failed
   * `deleteTask` can no longer leave executions orphaned behind a deleted task.
   */
  private transaction<T>(
    mode: "r" | "rw",
    tables: unknown,
    scope: () => PromiseLike<T> | T
  ): PromiseLike<T> {
    return this.db().transaction(
      mode as "rw",
      tables as Parameters<ReturnType<typeof getDb>["transaction"]>[1],
      scope as () => Promise<T>
    ) as PromiseLike<T>
  }

  /**
   * Raw stored rows, for callers that only need a cheap shape-agnostic read.
   *
   * `lib/boot/startup-probe.ts` wants "is anything scheduled, and is any of it
   * active" and nothing else. Running every row through `deserializeTask` for
   * that would parse six JSON blobs per task during boot.
   */
  async listStoredTasks(): Promise<DBScheduledTask[]> {
    return this.tasks.toArray()
  }

  // ========== Task Operations ==========

  /**
   * Create a new task
   */
  async createTask(task: ScheduledTask): Promise<void> {
    await this.tasks.add(serializeTask(task))
  }

  /**
   * Update an existing task with a whole row.
   *
   * Only for a row the caller owns outright (an import, a test seed). Anything
   * that changes a LIVE task goes through {@link mutateTask}: a whole row
   * written back from an earlier read undoes whatever landed in between, which
   * is how a completing run used to resume a task the user had just paused and
   * how two completions used to count as one.
   */
  async updateTask(task: ScheduledTask): Promise<void> {
    await this.tasks.update(task.id, serializeTask(task))
  }

  /**
   * Change some fields of one task, decided against the row as it is now.
   *
   * `mutate` sees the current row inside a read-write transaction and returns
   * the fields to change, or `null` to change nothing. Only those fields (and
   * `updatedAt`) are written, so a counter, a status or a cursor another writer
   * changed is never rolled back to what an older read saw. `mutate` must be
   * synchronous: awaiting anything that is not this table would commit the
   * transaction under it. Returns the row as written, or `null` when the task
   * does not exist or `mutate` declined.
   */
  async mutateTask(
    taskId: string,
    mutate: (
      current: ScheduledTask,
      ledger: DBScheduledTask["takeBackLedger"]
    ) => (Partial<ScheduledTask> & Pick<DBScheduledTask, "takeBackLedger">) | null
  ): Promise<ScheduledTask | null> {
    const db = this.db()
    return this.transaction("rw", [this.tasks, db.projects], async () => {
      const stored = await this.tasks.get(taskId)
      if (!stored) return null
      const current = safeDeserializeTask(stored)
      if (!current) return null
      const mutation = mutate(current, stored.takeBackLedger)
      if (!mutation) return null
      // Commit the watermark and counters together. The watermark is private
      // scheduler state and must never travel in a returned or exported task.
      const { takeBackLedger, ...patch } = mutation
      if (patch.projectId && patch.projectId !== current.projectId) {
        const target = await db.projects.get(patch.projectId)
        if (!acceptsWorkspaceMove(target))
          throw new Error(`Workspace ${patch.projectId} is unavailable`)
      }
      const updated: ScheduledTask = { ...current, ...patch, id: taskId }
      if (patch.updatedAt === undefined) updated.updatedAt = new Date()
      const serialized = serializeTask(updated)
      const changes: Record<string, unknown> = { updatedAt: serialized.updatedAt }
      if ("takeBackLedger" in mutation) changes.takeBackLedger = takeBackLedger
      for (const field of Object.keys(patch) as (keyof ScheduledTask)[]) {
        if (field === "id") continue
        for (const column of TASK_FIELD_COLUMNS[field] ?? [field]) {
          // An `undefined` value removes the column, as the absent key of a
          // whole-row write would.
          changes[column] = serialized[column as keyof DBScheduledTask]
        }
      }
      await this.tasks.update(taskId, changes as Partial<DBScheduledTask>)
      return updated
    })
  }

  /** Atomically patch only promotion metadata, preserving live task state. */
  async setTaskPromotion(
    taskId: string,
    promotion: ScheduledTask["promotion"],
    accepts: (current: ScheduledTask) => boolean
  ): Promise<ScheduledTask | null> {
    return this.transaction("rw", [this.tasks], async () => {
      const stored = await this.tasks.get(taskId)
      if (!stored) return null
      const current = safeDeserializeTask(stored)
      if (!current) return null
      if (!accepts(current)) return null
      const updated = { ...current, promotion, updatedAt: new Date() }
      const serialized = serializeTask(updated)
      await this.tasks.update(taskId, {
        promotion: serialized.promotion,
        updatedAt: serialized.updatedAt,
      })
      return updated
    })
  }

  /** Compare and delete in one transaction so a run cannot settle between them. */
  async deleteTask(taskId: string, expectedRunStats?: TaskRunCounts): Promise<boolean> {
    return this.transaction("rw", [this.tasks, this.executions], async () => {
      const task = await this.tasks.get(taskId)
      if (!task) return false
      if (expectedRunStats) {
        if (
          task.runCount !== expectedRunStats.runCount ||
          task.successCount !== expectedRunStats.successCount ||
          task.failureCount !== expectedRunStats.failureCount
        ) {
          throw new Error(`scheduled_task_ledger_changed: refresh the run counts for ${taskId}`)
        }
        // Another scheduler sharing the database may still own an execution
        // that the receiving instance cannot drain itself.
        if ((await this.listLiveTaskExecutionIds(taskId)).length) {
          throw new Error(`scheduled_task_still_running: task ${taskId} is still active`)
        }
      }
      await Promise.all([
        this.executions.where("taskId").equals(taskId).delete(),
        this.tasks.delete(taskId),
      ])
      return true
    })
  }

  /**
   * Get a task by ID
   */
  async getTask(taskId: string): Promise<ScheduledTask | null> {
    const dbTask = await this.tasks.get(taskId)
    return dbTask ? safeDeserializeTask(dbTask) : null
  }

  /**
   * Atomically claim one persisted schedule slot and advance the task to its
   * next slot. The transaction also reserves one run from `maxRuns` before any
   * execution starts, so a short interval cannot admit several overlapping
   * runs against the same remaining budget. Exactly one renderer/process
   * callback can win for a given `(taskId, expectedRunAt)` pair.
   *
   * With `claim`, the slot is also recorded as a pending start on the task
   * (`pending-starts.ts`) in the same write, so the work the cursor just moved
   * past stays known until the row of its start is written, even if this
   * process stops first.
   */
  async claimTaskSlot(
    taskId: string,
    expectedRunAt: Date,
    nextRunAt?: Date,
    claim?: Pick<PendingSlotClaim, "executionId" | "triggerSource" | "deferNextRunUpdate"> & {
      /**
       * Effective occurrence slot being executed when catch-up skipped expired
       * or coalesced slots ahead of `expectedRunAt`. Defaults to `expectedRunAt`.
       */
      scheduledFor?: Date
    }
  ): Promise<ScheduledTask | null> {
    return this.transaction("rw", this.tasks, async () => {
      const dbTask = await this.tasks.get(taskId)
      if (
        !dbTask ||
        dbTask.status !== "active" ||
        dbTask.nextRunAt !== expectedRunAt.toISOString()
      ) {
        return null
      }

      const task = safeDeserializeTask(dbTask)
      if (!task?.config) return null
      const maxRuns = task.config.maxRuns
      if (typeof maxRuns === "number" && maxRuns > 0 && dbTask.runCount >= maxRuns) {
        return null
      }
      const runCount = dbTask.runCount + 1
      const exhaustedBudget = typeof maxRuns === "number" && maxRuns > 0 && runCount >= maxRuns
      const now = new Date()
      const triggerJson = clearConsumedNextRunOverride(dbTask.trigger, expectedRunAt.toISOString())
      const claimed: DBScheduledTask = {
        ...dbTask,
        trigger: triggerJson,
        runCount,
        // Do not expose another slot once this reservation consumes the final
        // budget. The in-flight run finalizes the task as expired.
        nextRunAt: exhaustedBudget ? undefined : nextRunAt?.toISOString(),
        updatedAt: now.toISOString(),
        ...(claim
          ? {
              pendingStarts: withPendingStart(dbTask.pendingStarts, {
                kind: "slot",
                executionId: claim.executionId,
                scheduledFor: claim.scheduledFor ?? expectedRunAt,
                triggerSource: claim.triggerSource,
                ...(claim.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
                claimedAt: now,
              }),
            }
          : {}),
      }
      const taskResult = safeDeserializeTask(claimed)
      if (!taskResult) return null
      await this.tasks.put(claimed)
      return taskResult
    })
  }

  /** Advance or expire a persisted slot without overwriting concurrent edits or recreating a deleted task. */
  async advanceTaskSchedule(
    taskId: string,
    expectedRunAt: Date,
    nextRunAt: Date | undefined,
    terminalReason?: ScheduledTask["lastTerminalReason"],
    status: "active" | "expired" = "active"
  ): Promise<ScheduledTask | null> {
    return this.transaction("rw", this.tasks, async () => {
      const row = await this.tasks.get(taskId)
      if (!row || row.status !== "active" || row.nextRunAt !== expectedRunAt.toISOString()) {
        return null
      }
      const now = new Date().toISOString()
      const updated: DBScheduledTask = {
        ...row,
        trigger: clearConsumedNextRunOverride(row.trigger, expectedRunAt.toISOString()),
        status,
        nextRunAt: nextRunAt?.toISOString(),
        updatedAt: now,
        ...(terminalReason ? { lastTerminalReason: terminalReason, lastTerminalAt: now } : {}),
      }
      const taskResult = safeDeserializeTask(updated)
      if (!taskResult) return null
      await this.tasks.put(updated)
      return taskResult
    })
  }

  /**
   * Get all tasks
   */
  async getAllTasks(): Promise<ScheduledTask[]> {
    const dbTasks = await this.tasks.toArray()
    return dbTasks.map(safeDeserializeTask).filter((t): t is ScheduledTask => t !== null)
  }

  /**
   * Get tasks by status
   */
  async getTasksByStatus(status: ScheduledTaskStatus): Promise<ScheduledTask[]> {
    const dbTasks = await this.tasks.where("status").equals(status).toArray()
    return dbTasks.map(safeDeserializeTask).filter((t): t is ScheduledTask => t !== null)
  }

  /**
   * Get tasks by type (any status). Backed by the `type` index.
   */
  async getTasksByType(type: ScheduledTaskType): Promise<ScheduledTask[]> {
    const dbTasks = await this.tasks.where("type").equals(type).toArray()
    return dbTasks.map(safeDeserializeTask).filter((t): t is ScheduledTask => t !== null)
  }

  /**
   * Get tasks whose type starts with `prefix` (any status). Backed by the
   * `type` index — `where("type").startsWith` is a range scan, not a table
   * scan. The connector orphan sweeps use it to reach every `connection:*`
   * type without enumerating them.
   */
  async getTasksByTypePrefix(prefix: string): Promise<ScheduledTask[]> {
    const dbTasks = await this.tasks.where("type").startsWith(prefix).toArray()
    return dbTasks.map(safeDeserializeTask).filter((t): t is ScheduledTask => t !== null)
  }

  /**
   * Get tasks with filters
   */
  async getFilteredTasks(filter: TaskFilter): Promise<ScheduledTask[]> {
    let collection = this.tasks.toCollection()

    // Apply filters
    if (filter.statuses && filter.statuses.length > 0) {
      collection = this.tasks.where("status").anyOf(filter.statuses)
    }

    const dbTasks = await collection.toArray()
    let tasks = dbTasks.map(safeDeserializeTask).filter((t): t is ScheduledTask => t !== null)

    // Filter by workspace. A task with no workspace passes every filter: it
    // is unattributed, not foreign, and hiding it would make a schedule that
    // predates the column invisible in every workspace at once.
    if (filter.projectId) {
      tasks = tasks.filter((t) => !t.projectId || t.projectId === filter.projectId)
    }

    // Filter by types
    if (filter.types && filter.types.length > 0) {
      tasks = tasks.filter((t) => filter.types!.includes(t.type))
    }

    // Filter by tags
    if (filter.tags && filter.tags.length > 0) {
      tasks = tasks.filter((t) => t.tags && filter.tags!.some((tag) => t.tags!.includes(tag)))
    }

    // Filter by search
    if (filter.search) {
      const searchLower = filter.search.toLowerCase()
      tasks = tasks.filter(
        (t) =>
          t.name.toLowerCase().includes(searchLower) ||
          t.description?.toLowerCase().includes(searchLower)
      )
    }

    return tasks
  }

  /**
   * Tasks owned by one workspace, plus the unattributed ones.
   *
   * One full read rather than an index query beside it: the unattributed half
   * cannot be indexed (IndexedDB has no index for "absent"), so the table is
   * being scanned regardless and the `projectId` index would only fetch the
   * owned rows a second time. The index still earns its keep for `[projectId+
   * status]` lookups that do not need the unattributed half.
   */
  async getTasksByProject(projectId: string): Promise<ScheduledTask[]> {
    const rows = await this.tasks.toArray()
    return rows
      .filter((row) => !row.projectId || row.projectId === projectId)
      .map(safeDeserializeTask)
      .filter((t): t is ScheduledTask => t !== null)
  }

  /**
   * Stamp the owning workspace onto rows written before scheduler v5.
   *
   * Resolve legacy rows once. New tasks and moves write workspaceResolved
   * with the binding, including when the user chooses every workspace.
   *
   * A row whose creator names no session is LEFT ALONE. Stamping it with
   * whatever workspace happened to be active at upgrade time would silently
   * rebind someone's schedule to the wrong repository — for a user with five
   * workspaces it would be wrong four times out of five. Unattributed rows show
   * up everywhere instead, which is visible and correctable.
   *
   * Returns how many rows it stamped. Idempotent.
   */
  async backfillTaskWorkspaces(
    resolveSessionWorkspace: (sessionId: string) => Promise<string | null | undefined>
  ): Promise<number> {
    const db = this.pinnedTo === undefined ? this.pinned() : this
    const unresolved = (row: DBScheduledTask) => !row.projectId && !row.workspaceResolved
    const rows = await db.tasks.filter(unresolved).toArray()
    let stamped = 0
    for (const row of rows) {
      const sessionId = safeDeserializeTask(row)?.createdBy?.sessionId
      if (!sessionId) continue
      let projectId: string | null | undefined
      try {
        projectId = await resolveSessionWorkspace(sessionId)
      } catch {
        // Retry a failed read at next boot. An unbound session is a final answer.
        continue
      }
      // A user move during the lookup wins, even if it cleared projectId.
      const changed = await db.tasks
        .where("id")
        .equals(row.id)
        .filter(unresolved)
        .modify({ workspaceResolved: true, projectId: projectId ?? undefined })
      if (projectId) stamped += changed
    }
    return stamped
  }

  /** Get active event-triggered tasks, optionally filtered by eventType. */
  async getActiveEventTasks(eventType?: string): Promise<ScheduledTask[]> {
    const collection = eventType
      ? this.tasks.where("[status+eventType]").equals(["active", eventType])
      : this.tasks
          .where("[status+eventType]")
          // Empty string is the persisted sentinel for non-event triggers.
          // Excluding the lower bound reads only active event rows.
          .between(["active", ""], ["active", Dexie.maxKey], false, true)
    const dbTasks = await collection.toArray()
    return dbTasks.map(safeDeserializeTask).filter((t): t is ScheduledTask => t !== null)
  }

  /**
   * Active tasks whose nextRunAt is already due (<= now) — used by the
   * missed-task sweep. Uses the `[status+nextRunAt]` compound index instead
   * of fetching every active task and filtering in JS; safe because
   * `nextRunAt` is stored as a fixed-width ISO-8601 string, so lexicographic
   * ordering matches chronological ordering. Tasks with no `nextRunAt` are
   * naturally excluded — a compound-index entry requires every key part.
   */
  async getOverdueActiveTasks(now: Date = new Date()): Promise<ScheduledTask[]> {
    const nowIso = now.toISOString()
    const dbTasks = await this.tasks
      .where("[status+nextRunAt]")
      .between(["active", ""], ["active", nowIso], true, true)
      .toArray()
    return dbTasks.map(safeDeserializeTask).filter((t): t is ScheduledTask => t !== null)
  }

  /**
   * Get upcoming tasks
   */
  async getUpcomingTasks(limit: number = 10): Promise<ScheduledTask[]> {
    const now = new Date().toISOString()
    // Uses the existing `[status+nextRunAt]` compound index (`schema.ts`) to
    // read at most `limit` active upcoming rows in chronological order without
    // scanning or sorting every active task.
    const dbTasks = await this.tasks
      .where("[status+nextRunAt]")
      .between(["active", now], ["active", "\uffff"], false, true)
      .limit(limit)
      .toArray()

    return dbTasks.map(safeDeserializeTask).filter((t): t is ScheduledTask => t !== null)
  }

  // ========== Execution Operations ==========

  /**
   * Return the IDs of currently live (`running` or non-queued `pending`)
   * executions of `taskId` in the shared account database.
   *
   * When `maxLiveAgeMs` is provided, rows whose `startedAt` is older than
   * `now - maxLiveAgeMs` are treated as stale/crashed so an abandoned row from
   * a crashed peer instance cannot permanently DoS `overlapPolicy: "skip"` (R-13).
   */
  async listLiveTaskExecutionIds(taskId: string, maxLiveAgeMs?: number): Promise<string[]> {
    const cutoffMs =
      maxLiveAgeMs !== undefined && maxLiveAgeMs > 0 ? Date.now() - maxLiveAgeMs : undefined
    const rows = await this.executions
      .where("taskId")
      .equals(taskId)
      .filter((row) => {
        if ((row.status !== "running" && row.status !== "pending") || row.dispatch === "queued") {
          return false
        }
        if (cutoffMs !== undefined) {
          const startedMs = Date.parse(row.startedAt)
          if (!Number.isNaN(startedMs) && startedMs < cutoffMs) return false
        }
        return true
      })
      .toArray()
    return rows.map((row) => row.id)
  }

  /**
   * Like `createExecution`, but atomically refuses to insert a live start when
   * another live (`running` or non-queued `pending`) execution already exists
   * for the same task in this shared account database.
   */
  async createExclusiveExecution(
    execution: TaskExecution,
    options?: { maxLiveAgeMs?: number; preDispatch?: boolean }
  ): Promise<void> {
    return this.createExecution(execution, {
      disallowOverlap: true,
      ...(options?.maxLiveAgeMs !== undefined ? { maxLiveAgeMs: options.maxLiveAgeMs } : {}),
      ...(options?.preDispatch ? { preDispatch: true } : {}),
    })
  }

  /**
   * Create the row a start produced: the run that began, or the row of a start
   * settled without running (skipped, cancelled, refused).
   *
   * It may replace only a pre-dispatch placeholder with the same id
   * (`"queued"` from `recordBufferedStart` or `"starting"` from a crash before
   * executor dispatch); any other existing row is refused, as a plain insert
   * would be. When `options.preDispatch` is true, the row is written with
   * `dispatch: "starting"` and the durable `pendingStarts` entry is retained
   * until `markExecutionDispatched` commits right before invoking the executor,
   * eliminating the crash window between row creation and execution start (#12).
   * Otherwise it consumes the matching `pendingStarts` entry in the same
   * transaction.
   *
   * When `options.disallowOverlap` is true and the row represents a live start
   * (`running` or `pending`), the transaction also checks for any other live
   * execution of the same task across scheduler instances sharing this DB.
   */
  async createExecution(
    execution: TaskExecution,
    options?: { disallowOverlap?: boolean; maxLiveAgeMs?: number; preDispatch?: boolean }
  ): Promise<void> {
    const cutoffMs =
      options?.maxLiveAgeMs !== undefined && options.maxLiveAgeMs > 0
        ? Date.now() - options.maxLiveAgeMs
        : undefined
    const isLive = execution.status === "running" || execution.status === "pending"
    const preDispatch = options?.preDispatch === true && isLive
    await this.transaction("rw", [this.tasks, this.executions], async () => {
      const existing = await this.executions.get(execution.id)
      if (existing && existing.dispatch !== "queued" && existing.dispatch !== "starting") {
        // What a plain insert of a taken key raises.
        throw Object.assign(new Error(`Execution ${execution.id} already exists`), {
          name: "ConstraintError",
        })
      }
      if (options?.disallowOverlap && isLive) {
        const conflicting = await this.executions
          .where("taskId")
          .equals(execution.taskId)
          .filter((row) => {
            if (
              row.id === execution.id ||
              (row.status !== "running" && row.status !== "pending") ||
              row.dispatch === "queued"
            ) {
              return false
            }
            if (cutoffMs !== undefined) {
              const startedMs = Date.parse(row.startedAt)
              if (!Number.isNaN(startedMs) && startedMs < cutoffMs) return false
            }
            return true
          })
          .first()
        if (conflicting) {
          throw new SchedulerOverlapConflictError(execution.taskId, conflicting.id)
        }
      }
      const serialized = serializeExecution(execution)
      await this.executions.put(preDispatch ? { ...serialized, dispatch: "starting" } : serialized)
      const task = await this.tasks.get(execution.taskId)
      if (task) {
        const patch: Partial<DBScheduledTask> = {
          recentRunReceipts: upsertRunReceipt(task.recentRunReceipts, execution, { preDispatch }),
        }
        if (!preDispatch && task.pendingStarts) {
          const remaining = withoutPendingStarts(
            task.pendingStarts,
            (start) => start.executionId === execution.id
          )
          if (remaining !== task.pendingStarts) {
            patch.pendingStarts = remaining
          }
        }
        await this.tasks.update(execution.taskId, patch)
      }
    })
  }

  /**
   * Commit the point of no return immediately before invoking a task's
   * executor: clears `dispatch: "starting"` on the execution row, marks its
   * compact receipt as dispatched, and removes the matching `pendingStarts`
   * entry on the task row in one transaction (#12).
   */
  async markExecutionDispatched(execution: TaskExecution): Promise<void> {
    await this.transaction("rw", [this.tasks, this.executions], async () => {
      const serialized = serializeExecution(execution)
      delete serialized.dispatch
      await this.executions.put(serialized)
      const task = await this.tasks.get(execution.taskId)
      if (task) {
        const patch: Partial<DBScheduledTask> = {
          recentRunReceipts: upsertRunReceipt(task.recentRunReceipts, execution),
        }
        if (task.pendingStarts) {
          const remaining = withoutPendingStarts(
            task.pendingStarts,
            (start) => start.executionId === execution.id
          )
          if (remaining !== task.pendingStarts) {
            patch.pendingStarts = remaining
          }
        }
        await this.tasks.update(execution.taskId, patch)
      }
    })
  }

  /**
   * Whether `executionId` has already crossed the executor-dispatch boundary
   * (or settled into a terminal status). Pre-start placeholders (`"queued"` or
   * `"starting"` / `preDispatch: true`) return `false` so boot recovery can
   * still execute a claimed slot or retry after a pre-dispatch crash (#12).
   */
  async hasDispatchedExecution(executionId: string): Promise<boolean> {
    const dbExecution = await this.executions.get(executionId)
    if (dbExecution) {
      return dbExecution.dispatch !== "queued" && dbExecution.dispatch !== "starting"
    }
    const tasks = await this.tasks
      .filter((row) => Boolean(row.recentRunReceipts))
      .toArray()
      .catch(() => [] as DBScheduledTask[])
    for (const task of tasks) {
      const receipt = parseRunReceipts(task.recentRunReceipts).find(
        (entry) => entry.id === executionId
      )
      if (receipt) return receipt.preDispatch !== true
    }
    return false
  }

  /**
   * Write the placeholder row of a start an overlap policy or the host cap is
   * holding back, so the id its caller was handed names a row at once. When
   * `pending` is provided, also writes the durable `PendingQueuedStart` entry
   * onto `task.pendingStarts` in the same transaction so a restart recovers it
   * (`recoverPendingStarts`) instead of cancelling it as interrupted.
   *
   * Does nothing when a row with that id already exists (the start may already
   * have run).
   */
  async recordBufferedStart(execution: TaskExecution, pending?: PendingQueuedStart): Promise<void> {
    await this.transaction("rw", [this.tasks, this.executions], async () => {
      if (await this.executions.get(execution.id)) return
      await this.executions.add({ ...serializeExecution(execution), dispatch: "queued" })
      if (pending) {
        const task = await this.tasks.get(execution.taskId)
        if (task) {
          await this.tasks.update(execution.taskId, {
            pendingStarts: withPendingStart(task.pendingStarts, pending),
          })
        }
      }
    })
  }

  // ========== Pending starts (claimed slots, scheduled retries) ==========

  /** Record a start promised for a task, replacing one with the same id. */
  async addPendingStart(taskId: string, start: PendingStart): Promise<void> {
    await this.transaction("rw", [this.tasks], async () => {
      const row = await this.tasks.get(taskId)
      if (!row) return
      await this.tasks.update(taskId, { pendingStarts: withPendingStart(row.pendingStarts, start) })
    })
  }

  /** Forget the pending starts of a task that `drop` selects. */
  async removePendingStarts(taskId: string, drop: (start: PendingStart) => boolean): Promise<void> {
    await this.transaction("rw", [this.tasks], async () => {
      const row = await this.tasks.get(taskId)
      if (!row?.pendingStarts) return
      const remaining = withoutPendingStarts(row.pendingStarts, drop)
      if (remaining !== row.pendingStarts) {
        await this.tasks.update(taskId, { pendingStarts: remaining })
      }
    })
  }

  /** Every task that has pending starts, with them. Read once at start-up. */
  async listTasksWithPendingStarts(): Promise<
    Array<{ task: ScheduledTask; pending: PendingStart[] }>
  > {
    const rows = await this.tasks.filter((row) => Boolean(row.pendingStarts)).toArray()
    return rows.flatMap((row) => {
      const task = safeDeserializeTask(row)
      const pending = parsePendingStarts(row.pendingStarts)
      return task && pending.length > 0 ? [{ task, pending }] : []
    })
  }

  /**
   * Update an execution record
   */
  async updateExecution(
    execution: TaskExecution,
    options?: { preDispatch?: boolean }
  ): Promise<void> {
    const isLive = execution.status === "running" || execution.status === "pending"
    const preDispatch = options?.preDispatch === true && isLive
    await this.transaction("rw", [this.tasks, this.executions], async () => {
      const serialized = serializeExecution(execution)
      await this.executions.put(preDispatch ? { ...serialized, dispatch: "starting" } : serialized)
      const task = await this.tasks.get(execution.taskId)
      if (task) {
        const patch: Partial<DBScheduledTask> = {
          recentRunReceipts: upsertRunReceipt(task.recentRunReceipts, execution, { preDispatch }),
        }
        if (!isLive && task.pendingStarts) {
          const remaining = withoutPendingStarts(
            task.pendingStarts,
            (start) => start.executionId === execution.id
          )
          if (remaining !== task.pendingStarts) {
            patch.pendingStarts = remaining
          }
        }
        await this.tasks.update(execution.taskId, patch)
      }
    })
  }

  /**
   * Record how an execution that follows a run ended, together with the retry
   * that takes over from it, if any. False when the execution's `follow` entry
   * is gone: its end was recorded already (another tab followed the same run)
   * or its task was deleted, and nothing about it may be counted or announced
   * again.
   */
  async settleFollowedExecution(execution: TaskExecution, retry?: PendingRetry): Promise<boolean> {
    return this.transaction("rw", [this.tasks, this.executions], async () => {
      const task = await this.tasks.get(execution.taskId)
      const isEntry = (start: PendingStart) =>
        start.kind === "follow" && start.executionId === execution.id
      if (!task || !parsePendingStarts(task.pendingStarts).some(isEntry)) return false
      const remaining = withoutPendingStarts(task.pendingStarts, isEntry)
      await this.executions.put(serializeExecution(execution))
      await this.tasks.update(execution.taskId, {
        recentRunReceipts: upsertRunReceipt(task.recentRunReceipts, execution),
        pendingStarts: retry ? withPendingStart(remaining, retry) : remaining,
      })
      return true
    })
  }

  /**
   * Get executions for a task with efficient pagination
   * @param beforeStartedAt - cursor for pagination: only return executions started before this ISO string
   */
  async getTaskExecutions(
    taskId: string,
    limit: number = 50,
    beforeStartedAt?: string
  ): Promise<TaskExecution[]> {
    const collection = this.executions.where("[taskId+startedAt]").between(
      [taskId, Dexie.minKey],
      [taskId, beforeStartedAt || Dexie.maxKey],
      true,
      !beforeStartedAt // inclusive upper bound only when no cursor
    )

    const dbExecutions = await collection.reverse().limit(limit).toArray()
    const results = dbExecutions
      .map(safeDeserializeExecution)
      .filter((e): e is TaskExecution => e !== null)

    // Merge durable compact receipts from the task row when `scheduledTaskRuns`
    // is missing them (for example after a headless restart, A5).
    const task = await this.tasks.get(taskId).catch(() => undefined)
    if (task?.recentRunReceipts) {
      const seen = new Set(results.map((e) => e.id))
      const extras = parseRunReceipts(task.recentRunReceipts)
        .filter(
          (receipt) =>
            !seen.has(receipt.id) && (!beforeStartedAt || receipt.startedAt < beforeStartedAt)
        )
        .map((receipt) => materializeReceipt(task, receipt))
      if (extras.length > 0) {
        results.push(...extras)
        results.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
        if (results.length > limit) results.length = limit
      }
    }

    return results
  }

  /**
   * Get recent executions across all tasks
   */
  async getRecentExecutions(limit: number = 50): Promise<TaskExecution[]> {
    const dbExecutions = await this.executions.orderBy("startedAt").reverse().limit(limit).toArray()
    const results = dbExecutions
      .map(safeDeserializeExecution)
      .filter((e): e is TaskExecution => e !== null)

    const seen = new Set(results.map((e) => e.id))
    const tasksWithReceipts = await this.tasks
      .filter((row) => Boolean(row.recentRunReceipts))
      .toArray()
      .catch(() => [] as DBScheduledTask[])
    let added = false
    for (const task of tasksWithReceipts) {
      for (const receipt of parseRunReceipts(task.recentRunReceipts)) {
        if (seen.has(receipt.id)) continue
        seen.add(receipt.id)
        results.push(materializeReceipt(task, receipt))
        added = true
      }
    }
    if (added) {
      results.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
      if (results.length > limit) results.length = limit
    }

    return results
  }

  /** Get recent executions whose persisted task type belongs to one source. */
  async getRecentExecutionsMatching(
    ownsTaskType: (taskType: string) => boolean,
    limit: number = 50
  ): Promise<TaskExecution[]> {
    const dbExecutions = await this.executions
      .orderBy("startedAt")
      .reverse()
      .filter((execution) => ownsTaskType(execution.taskType))
      .limit(limit)
      .toArray()
    const results = dbExecutions
      .map(safeDeserializeExecution)
      .filter((execution): execution is TaskExecution => execution !== null)

    const seen = new Set(results.map((e) => e.id))
    const tasksWithReceipts = await this.tasks
      .filter((row) => Boolean(row.recentRunReceipts) && ownsTaskType(row.type))
      .toArray()
      .catch(() => [] as DBScheduledTask[])
    let added = false
    for (const task of tasksWithReceipts) {
      for (const receipt of parseRunReceipts(task.recentRunReceipts)) {
        if (seen.has(receipt.id)) continue
        seen.add(receipt.id)
        results.push(materializeReceipt(task, receipt))
        added = true
      }
    }
    if (added) {
      results.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
      if (results.length > limit) results.length = limit
    }
    return results
  }

  /**
   * Get every execution started at or after `sinceIso` whose persisted task
   * type belongs to one source, newest first — avoids truncating windowed
   * dashboards like the 14-day outcome strip (WTA-07).
   */
  async getExecutionsSinceMatching(
    ownsTaskType: (taskType: string) => boolean,
    sinceIso: string
  ): Promise<TaskExecution[]> {
    const dbExecutions = await this.executions
      .where("startedAt")
      .aboveOrEqual(sinceIso)
      .reverse()
      .filter((execution) => ownsTaskType(execution.taskType))
      .toArray()
    const results = dbExecutions
      .map(safeDeserializeExecution)
      .filter((execution): execution is TaskExecution => execution !== null)

    const seen = new Set(results.map((e) => e.id))
    const tasksWithReceipts = await this.tasks
      .filter((row) => Boolean(row.recentRunReceipts) && ownsTaskType(row.type))
      .toArray()
      .catch(() => [] as DBScheduledTask[])
    let added = false
    for (const task of tasksWithReceipts) {
      for (const receipt of parseRunReceipts(task.recentRunReceipts)) {
        if (seen.has(receipt.id) || receipt.startedAt < sinceIso) continue
        seen.add(receipt.id)
        results.push(materializeReceipt(task, receipt))
        added = true
      }
    }
    if (added) {
      results.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
    }
    return results
  }

  /**
   * Get execution by ID.
   *
   * Falls back to bounded compact receipts persisted on `scheduledTasks` so
   * post-restart lookups by `executionId` still succeed on headless Hosts where
   * `scheduledTaskRuns` is excluded from durability snapshots. When
   * `includePendingStarts` is true, also materializes unstarted queued/claimed/
   * retry entries from `task.pendingStarts` before re-admission.
   */
  async getExecution(
    executionId: string,
    options?: { includePendingStarts?: boolean }
  ): Promise<TaskExecution | null> {
    const dbExecution = await this.executions.get(executionId)
    if (dbExecution) return safeDeserializeExecution(dbExecution)

    const tasks = await this.tasks
      .filter(
        (row) =>
          Boolean(row.recentRunReceipts) ||
          (options?.includePendingStarts === true && Boolean(row.pendingStarts))
      )
      .toArray()
      .catch(() => [] as DBScheduledTask[])
    for (const task of tasks) {
      const receipt = parseRunReceipts(task.recentRunReceipts).find(
        (entry) => entry.id === executionId
      )
      if (receipt) return materializeReceipt(task, receipt)
    }
    if (options?.includePendingStarts) {
      for (const task of tasks) {
        const pending = parsePendingStarts(task.pendingStarts).find(
          (entry) => entry.executionId === executionId
        )
        if (pending) return materializePendingStart(task, pending)
      }
    }
    return null
  }

  /**
   * Delete old executions
   */
  async cleanupOldExecutions(maxAgeDays: number): Promise<number> {
    const cutoffDate = new Date()
    cutoffDate.setDate(cutoffDate.getDate() - maxAgeDays)
    const cutoffStr = cutoffDate.toISOString()

    // Use indexed startedAt for efficient range query
    const oldIds = await this.executions.where("startedAt").below(cutoffStr).primaryKeys()

    if (oldIds.length > 0) {
      await this.executions.bulkDelete(oldIds)
    }

    // Keep compact receipts on task rows bounded by the same retention cutoff.
    const tasksWithReceipts = await this.tasks
      .filter((row) => Boolean(row.recentRunReceipts))
      .toArray()
    for (const task of tasksWithReceipts) {
      const receipts = parseRunReceipts(task.recentRunReceipts)
      const kept = receipts.filter((receipt) => receipt.startedAt >= cutoffStr)
      if (kept.length !== receipts.length) {
        await this.tasks.update(task.id, {
          recentRunReceipts: kept.length > 0 ? JSON.stringify(kept) : undefined,
        })
      }
    }

    return oldIds.length
  }

  /**
   * Boot reconciliation: atomically flip orphaned `running` / `pending`
   * executions to `cancelled` inside a single read-write transaction over
   * `[tasks, executions]`. Running inside one transaction and conditionally
   * checking each row's current status ensures a concurrent writer transitioning
   * a row to `completed` / `failed` / `skipped` / `cancelled` can never be
   * overwritten by a stale snapshot (#3).
   *
   * Pre-dispatch rows backed by a durable `PendingStart` (`dispatch: "queued"`
   * or `dispatch: "starting"`) are preserved so `recoverPendingStarts` can
   * resume or settle them cleanly (#12). So is an execution that follows a run
   * outliving it: recovery waits for that run again. Any id in `excludeExecutionIds` (live
   * runs started by this process before a retried boot sweep completes) is also
   * left untouched (#6).
   *
   * Returns the number of rows reconciled.
   */
  async interruptStaleExecutions(
    now: Date = new Date(),
    options?: { excludeExecutionIds?: ReadonlySet<string> }
  ): Promise<number> {
    const nowIso = now.toISOString()
    const excluded = options?.excludeExecutionIds
    return this.transaction("rw", [this.tasks, this.executions], async () => {
      const durableQueuedIds = new Set<string>()
      const durablePendingIds = new Set<string>()
      const followedIds = new Set<string>()
      const tasksWithPending = await this.tasks
        .filter((row) => Boolean(row.pendingStarts))
        .toArray()
      for (const row of tasksWithPending) {
        for (const start of parsePendingStarts(row.pendingStarts)) {
          durablePendingIds.add(start.executionId)
          if (start.kind === "queued") durableQueuedIds.add(start.executionId)
          if (start.kind === "follow") followedIds.add(start.executionId)
        }
      }

      const stale = await this.executions.where("status").anyOf("running", "pending").toArray()
      const reconciledIds = new Set<string>()
      const terminalExecutionIds = new Set<string>()

      for (const entry of stale) {
        if (excluded?.has(entry.id) || followedIds.has(entry.id)) continue
        if (
          entry.status === "pending" &&
          entry.dispatch === "queued" &&
          durableQueuedIds.has(entry.id)
        ) {
          continue
        }
        if (entry.dispatch === "starting" && durablePendingIds.has(entry.id)) {
          continue
        }
        // Re-check the current row inside the transaction before writing so no
        // stale snapshot can clobber a terminal transition (#3).
        const current = await this.executions.get(entry.id)
        if (!current) continue
        if (current.status !== "running" && current.status !== "pending") {
          terminalExecutionIds.add(current.id)
          continue
        }
        if (
          (current.status === "pending" &&
            current.dispatch === "queued" &&
            durableQueuedIds.has(current.id)) ||
          (current.dispatch === "starting" && durablePendingIds.has(current.id))
        ) {
          continue
        }
        reconciledIds.add(current.id)
        await this.executions.put({
          ...current,
          status: "cancelled" as const,
          terminalReason: "interrupted-on-restart" as const,
          error: current.error ?? "Interrupted by app restart",
          completedAt: current.completedAt ?? nowIso,
          dispatch: undefined,
        })
      }

      // Reconcile persisted compact receipts in the same transaction so a
      // headless Host reboot (where `scheduledTaskRuns` starts empty) reports
      // interrupted runs honestly without racing concurrent receipt writes.
      const tasksWithReceipts = await this.tasks
        .filter((row) => Boolean(row.recentRunReceipts))
        .toArray()
      for (const task of tasksWithReceipts) {
        const receipts = parseRunReceipts(task.recentRunReceipts)
        let changed = false
        const updated: CompactRunReceipt[] = []
        for (const receipt of receipts) {
          if (
            (receipt.status === "running" || receipt.status === "pending") &&
            !excluded?.has(receipt.id) &&
            !durableQueuedIds.has(receipt.id) &&
            !followedIds.has(receipt.id) &&
            !(receipt.preDispatch === true && durablePendingIds.has(receipt.id)) &&
            !terminalExecutionIds.has(receipt.id)
          ) {
            const liveRow = await this.executions.get(receipt.id)
            if (liveRow && liveRow.status !== "running" && liveRow.status !== "pending") {
              updated.push(receipt)
              continue
            }
            changed = true
            reconciledIds.add(receipt.id)
            const nextReceipt: CompactRunReceipt = {
              ...receipt,
              status: "cancelled" as const,
              terminalReason: "interrupted-on-restart" as const,
              error: receipt.error ?? "Interrupted by app restart",
              completedAt: receipt.completedAt ?? nowIso,
            }
            delete nextReceipt.preDispatch
            updated.push(nextReceipt)
          } else {
            updated.push(receipt)
          }
        }
        if (changed) {
          await this.tasks.update(task.id, { recentRunReceipts: JSON.stringify(updated) })
        }
      }

      return reconciledIds.size
    })
  }

  // ========== Statistics ==========

  /**
   * Get task statistics — uses indexed counts to avoid loading all records into memory
   */
  async getStatistics(): Promise<TaskStatistics> {
    const now = new Date().toISOString()

    // Use indexed count queries instead of loading full arrays
    const [
      totalTasks,
      activeTaskCount,
      pausedTaskCount,
      totalExecutions,
      successfulCount,
      failedCount,
    ] = await Promise.all([
      this.tasks.count(),
      this.tasks.where("status").equals("active").count(),
      this.tasks.where("status").equals("paused").count(),
      this.executions.count(),
      this.executions.where("status").equals("completed").count(),
      this.executions.where("status").equals("failed").count(),
    ])

    // Count upcoming tasks using compound index
    const upcomingCount = await this.tasks
      .where("status")
      .equals("active")
      .filter((t) => t.nextRunAt !== undefined && t.nextRunAt > now)
      .count()

    // Calculate average duration — only load durations, not full records
    let averageDuration = 0
    let durationCount = 0
    let durationSum = 0
    await this.executions
      .where("status")
      .equals("completed")
      .each((e) => {
        if (e.duration !== undefined) {
          durationSum += e.duration
          durationCount++
        }
      })
    if (durationCount > 0) {
      averageDuration = Math.round(durationSum / durationCount)
    }

    return {
      totalTasks,
      activeTasks: activeTaskCount,
      pausedTasks: pausedTaskCount,
      totalExecutions,
      successfulExecutions: successfulCount,
      failedExecutions: failedCount,
      averageDuration,
      upcomingExecutions: upcomingCount,
    }
  }

  /**
   * Clear all data (for testing/reset)
   */
  async clearAll(): Promise<void> {
    await this.transaction("rw", [this.tasks, this.executions], () =>
      this.tasks
        .clear()
        .then(() => this.executions.clear())
        .then(() => undefined)
    )
  }
}

// ========== Serialization Helpers ==========

/**
 * Task fields that `serializeTask` stores in more than one column. Every other
 * field is stored under its own name. `mutateTask` writes each column of a
 * field it changes, so the denormalized index columns never drift from the
 * blob they mirror.
 */
const TASK_FIELD_COLUMNS: Partial<Record<keyof ScheduledTask, readonly string[]>> = {
  trigger: ["trigger", "eventType"],
  createdBy: ["createdBy", "createdBySource"],
  projectId: ["projectId", "workspaceResolved"],
}

function clearConsumedNextRunOverride(triggerJson: string, expectedRunAtIso: string): string {
  try {
    const parsed = JSON.parse(triggerJson) as Record<string, unknown>
    const override = parsed.nextRunOverride as { runAt?: unknown } | undefined
    if (!override || override.runAt !== expectedRunAtIso) return triggerJson
    delete parsed.nextRunOverride
    return JSON.stringify(parsed)
  } catch {
    return triggerJson
  }
}

function serializeNextRunOverride(
  override: ScheduledTask["trigger"]["nextRunOverride"]
): { runAt: string; replacesSlot?: string } | undefined {
  if (!override) return undefined
  return {
    runAt: override.runAt.toISOString(),
    ...(override.replacesSlot ? { replacesSlot: override.replacesSlot.toISOString() } : {}),
  }
}

function deserializeNextRunOverride(
  raw: unknown
): ScheduledTask["trigger"]["nextRunOverride"] | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const obj = raw as { runAt?: unknown; replacesSlot?: unknown }
  if (typeof obj.runAt !== "string") return undefined
  const runAt = new Date(obj.runAt)
  if (Number.isNaN(runAt.getTime())) return undefined
  const replacesSlot = typeof obj.replacesSlot === "string" ? new Date(obj.replacesSlot) : undefined
  return {
    runAt,
    ...(replacesSlot && !Number.isNaN(replacesSlot.getTime()) ? { replacesSlot } : {}),
  }
}

function deserializeMonitorState(serialized: string): ScheduledTask["monitorState"] | undefined {
  try {
    const raw = JSON.parse(serialized) as Record<string, unknown>
    if (!raw || typeof raw !== "object") return undefined
    return {
      ...(typeof raw.lastOutputDigest === "string"
        ? { lastOutputDigest: raw.lastOutputDigest }
        : {}),
      ...(typeof raw.lastOutputPreview === "string"
        ? { lastOutputPreview: raw.lastOutputPreview }
        : {}),
      ...(typeof raw.lastChanged === "boolean" ? { lastChanged: raw.lastChanged } : {}),
      ...(typeof raw.lastChangedAt === "number" ? { lastChangedAt: raw.lastChangedAt } : {}),
      ...(typeof raw.lastCheckedAt === "number" ? { lastCheckedAt: raw.lastCheckedAt } : {}),
      ...(typeof raw.stopConditionMatches === "number"
        ? { stopConditionMatches: raw.stopConditionMatches }
        : {}),
    }
  } catch {
    return undefined
  }
}

function serializeTask(task: ScheduledTask): DBScheduledTask {
  return {
    id: task.id,
    name: task.name,
    description: task.description,
    type: task.type,
    trigger: JSON.stringify({
      ...task.trigger,
      runAt: task.trigger.runAt?.toISOString(),
      nextRunOverride: serializeNextRunOverride(task.trigger.nextRunOverride),
    }),
    eventType: task.trigger.type === "event" ? (task.trigger.eventType ?? "") : "",
    payload:
      task.payload !== undefined
        ? JSON.stringify(sanitizeScheduledOutboundPayload(task.payload))
        : undefined,
    config: JSON.stringify(task.config),
    notification: JSON.stringify(task.notification),
    monitorState: task.monitorState ? JSON.stringify(task.monitorState) : undefined,
    createdBy: JSON.stringify(task.createdBy ?? { kind: "user" }),
    // Denormalized so `[createdBySource+status]` can answer a per-source quota
    // without decrypting `createdBy` on every row. Defaults to "user" for the
    // same reason the blob above does.
    createdBySource: task.createdBy?.kind ?? "user",
    projectId: task.projectId,
    workspaceResolved: true,
    status: task.status,
    tags: task.tags ? JSON.stringify(task.tags) : undefined,
    endAt: task.endAt?.toISOString(),
    promotion: task.promotion
      ? JSON.stringify({ ...task.promotion, promotedAt: task.promotion.promotedAt.toISOString() })
      : undefined,
    owner: task.owner ? JSON.stringify(task.owner) : undefined,
    provenance: task.provenance ? JSON.stringify(task.provenance) : undefined,
    contactLease: task.contactLease ? JSON.stringify(task.contactLease) : undefined,
    onSuccessTaskIds: task.onSuccessTaskIds ? JSON.stringify(task.onSuccessTaskIds) : undefined,
    onFailureTaskIds: task.onFailureTaskIds ? JSON.stringify(task.onFailureTaskIds) : undefined,
    consecutiveFailures: task.consecutiveFailures,
    humanRevision: task.humanRevision,
    authorizedBy: task.authorizedBy?.kind,
    lastRunAt: task.lastRunAt?.toISOString(),
    nextRunAt: task.nextRunAt?.toISOString(),
    runCount: task.runCount,
    successCount: task.successCount,
    failureCount: task.failureCount,
    lastError: task.lastError,
    lastTerminalReason: task.lastTerminalReason,
    lastTerminalAt: task.lastTerminalAt?.toISOString(),
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
  }
}

function deserializePromotion(serialized: string): ScheduledTask["promotion"] | undefined {
  try {
    const raw = JSON.parse(serialized) as {
      systemTaskId?: unknown
      token?: unknown
      promotedAt?: unknown
      backend?: unknown
    }
    if (typeof raw.systemTaskId !== "string" || typeof raw.token !== "string") return undefined
    const promotedAt = typeof raw.promotedAt === "string" ? new Date(raw.promotedAt) : new Date(0)
    return {
      systemTaskId: raw.systemTaskId,
      token: raw.token,
      promotedAt: Number.isNaN(promotedAt.getTime()) ? new Date(0) : promotedAt,
      backend: typeof raw.backend === "string" ? raw.backend : undefined,
    }
  } catch {
    return undefined
  }
}

function deserializeProvenance(serialized: string): ScheduledTask["provenance"] {
  try {
    const raw = JSON.parse(serialized) as Record<string, unknown>
    if (raw.kind !== "import" && raw.kind !== "migration") return undefined
    if (typeof raw.at !== "number") return undefined
    return {
      kind: raw.kind,
      at: raw.at,
      ...(typeof raw.sourceLabel === "string" ? { sourceLabel: raw.sourceLabel } : {}),
      ...(typeof raw.operationId === "string" ? { operationId: raw.operationId } : {}),
    }
  } catch {
    return undefined
  }
}

function deserializeTask(dbTask: DBScheduledTask): ScheduledTask {
  const trigger = JSON.parse(dbTask.trigger)
  const config = JSON.parse(dbTask.config) as ScheduledTask["config"]
  // Load-time migration: derive overlapPolicy from the legacy boolean for
  // tasks persisted before the policy field existed. Idempotent — an
  // explicit policy is never clobbered. Persists on the task's next update.
  if (config.overlapPolicy === undefined) {
    config.overlapPolicy = config.allowConcurrent ? "allow" : "skip"
  }
  return {
    id: dbTask.id,
    name: dbTask.name,
    description: dbTask.description,
    type: dbTask.type as ScheduledTask["type"],
    trigger: {
      ...trigger,
      runAt: trigger.runAt ? new Date(trigger.runAt) : undefined,
      nextRunOverride: deserializeNextRunOverride(trigger.nextRunOverride),
    },
    payload: dbTask.payload !== undefined ? JSON.parse(dbTask.payload) : undefined,
    config,
    notification: JSON.parse(dbTask.notification),
    monitorState: dbTask.monitorState ? deserializeMonitorState(dbTask.monitorState) : undefined,
    createdBy: dbTask.createdBy ? JSON.parse(dbTask.createdBy) : { kind: "user" },
    projectId: dbTask.projectId,
    status: dbTask.status as ScheduledTask["status"],
    tags: dbTask.tags ? JSON.parse(dbTask.tags) : undefined,
    endAt: dbTask.endAt ? new Date(dbTask.endAt) : undefined,
    promotion: dbTask.promotion ? deserializePromotion(dbTask.promotion) : undefined,
    owner: parseStoredItemOwner(dbTask.owner),
    provenance: dbTask.provenance ? deserializeProvenance(dbTask.provenance) : undefined,
    contactLease: parseStoredContactLease(dbTask.contactLease),
    onSuccessTaskIds: dbTask.onSuccessTaskIds ? JSON.parse(dbTask.onSuccessTaskIds) : undefined,
    onFailureTaskIds: dbTask.onFailureTaskIds ? JSON.parse(dbTask.onFailureTaskIds) : undefined,
    consecutiveFailures: dbTask.consecutiveFailures,
    humanRevision: dbTask.humanRevision,
    authorizedBy: dbTask.authorizedBy === "local-person" ? { kind: "local-person" } : undefined,
    lastRunAt: dbTask.lastRunAt ? new Date(dbTask.lastRunAt) : undefined,
    nextRunAt: dbTask.nextRunAt ? new Date(dbTask.nextRunAt) : undefined,
    runCount: dbTask.runCount,
    successCount: dbTask.successCount,
    failureCount: dbTask.failureCount,
    lastError: dbTask.lastError,
    lastTerminalReason: dbTask.lastTerminalReason,
    lastTerminalAt: dbTask.lastTerminalAt ? new Date(dbTask.lastTerminalAt) : undefined,
    createdAt: new Date(dbTask.createdAt),
    updatedAt: new Date(dbTask.updatedAt),
  }
}

function safeDeserializeTask(dbTask: DBScheduledTask): ScheduledTask | null {
  try {
    return deserializeTask(dbTask)
  } catch (error) {
    log.warn(
      `Failed to deserialize task ${dbTask.id}: ${error instanceof Error ? error.message : String(error)}`
    )
    return null
  }
}

function serializeExecution(execution: TaskExecution): DBTaskExecution {
  return {
    id: execution.id,
    taskId: execution.taskId,
    taskName: execution.taskName,
    taskType: execution.taskType,
    status: execution.status,
    input: execution.input
      ? JSON.stringify(sanitizeScheduledOutboundPayload(execution.input))
      : undefined,
    output: execution.output ? JSON.stringify(execution.output) : undefined,
    error: execution.error,
    retryAttempt: execution.retryAttempt,
    ...(execution.originExecutionId ? { originExecutionId: execution.originExecutionId } : {}),
    duration: execution.duration,
    scheduledFor: execution.scheduledFor?.toISOString(),
    triggerSource: execution.triggerSource,
    terminalReason: execution.terminalReason,
    retryScheduledAt: execution.retryScheduledAt?.toISOString(),
    startedAt: execution.startedAt.toISOString(),
    completedAt: execution.completedAt?.toISOString(),
    logs: JSON.stringify(
      execution.logs.map((log) => ({
        ...log,
        timestamp: log.timestamp.toISOString(),
      }))
    ),
    ...(execution.phases && execution.phases.length > 0
      ? { phases: JSON.stringify(execution.phases) }
      : {}),
    ...(execution.delivery ? { delivery: JSON.stringify(execution.delivery) } : {}),
  }
}

function deserializeExecution(dbExecution: DBTaskExecution): TaskExecution {
  const logs = JSON.parse(dbExecution.logs)
  return {
    id: dbExecution.id,
    taskId: dbExecution.taskId,
    taskName: dbExecution.taskName,
    taskType: dbExecution.taskType as TaskExecution["taskType"],
    status: dbExecution.status as TaskExecution["status"],
    input: dbExecution.input ? JSON.parse(dbExecution.input) : undefined,
    output: dbExecution.output ? JSON.parse(dbExecution.output) : undefined,
    error: dbExecution.error,
    retryAttempt: dbExecution.retryAttempt,
    ...(dbExecution.originExecutionId ? { originExecutionId: dbExecution.originExecutionId } : {}),
    duration: dbExecution.duration,
    scheduledFor: dbExecution.scheduledFor ? new Date(dbExecution.scheduledFor) : undefined,
    triggerSource: dbExecution.triggerSource as TaskExecution["triggerSource"],
    terminalReason: dbExecution.terminalReason,
    retryScheduledAt: dbExecution.retryScheduledAt
      ? new Date(dbExecution.retryScheduledAt)
      : undefined,
    startedAt: new Date(dbExecution.startedAt),
    completedAt: dbExecution.completedAt ? new Date(dbExecution.completedAt) : undefined,
    logs: logs.map((entry: Record<string, unknown>) => ({
      ...entry,
      timestamp: new Date(entry.timestamp as string),
    })),
    ...deserializePhases(dbExecution.phases),
    ...deserializeDelivery(dbExecution.delivery),
  }
}

function deserializeDelivery(raw: string | undefined): { delivery?: TaskExecution["delivery"] } {
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as { channels?: unknown }).channels)
  ) {
    return {}
  }
  const candidate = parsed as NonNullable<TaskExecution["delivery"]>
  if (
    candidate.status !== "delivered" &&
    candidate.status !== "partial" &&
    candidate.status !== "failed" &&
    candidate.status !== "skipped"
  ) {
    return {}
  }
  return { delivery: candidate }
}

/**
 * Phases are advisory. A malformed or partially unknown list drops the entries
 * it cannot read instead of failing the whole execution row, which would hide
 * the run from its history.
 */
function deserializePhases(raw: string | undefined): { phases?: TaskExecutionPhase[] } {
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!Array.isArray(parsed)) return {}
  const phases = parsed.filter(
    (entry): entry is TaskExecutionPhase =>
      typeof entry === "object" &&
      entry !== null &&
      isTaskExecutionPhaseName((entry as TaskExecutionPhase).name) &&
      Number.isFinite((entry as TaskExecutionPhase).startOffsetMs) &&
      Number.isFinite((entry as TaskExecutionPhase).durationMs)
  )
  return phases.length > 0 ? { phases } : {}
}

function safeDeserializeExecution(dbExecution: DBTaskExecution): TaskExecution | null {
  try {
    return deserializeExecution(dbExecution)
  } catch (error) {
    log.warn(
      `Failed to deserialize execution ${dbExecution.id}: ${error instanceof Error ? error.message : String(error)}`
    )
    return null
  }
}

/**
 * The facade that follows the active account database. Stateless, so a single
 * module-level value is safe even though the database underneath it is
 * swapped on account switch. Pin it (`schedulerDb.pinned()`) for work that
 * must not follow a switch.
 */
export const schedulerDb = new SchedulerDatabase()

export { SchedulerDatabase }
