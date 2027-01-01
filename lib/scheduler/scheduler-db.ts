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
import Dexie, { RangeSet, type ObservabilitySet } from "dexie"
import { hasBrowserWindow, hostLockManager, webLockClaims } from "@/lib/locks/ownership-claims"
import { SchedulerError } from "./errors"
import type { TaskQuota } from "./write-authority"
import { newestRunFirst, applyRunDelta, selectRunWindow, RunSnapshotPages } from "./run-snapshot"
import {
  changesTaskDefinition,
  isExpiredScheduledStart,
  isManualTrigger,
  reconcileManualCharges,
  startBudget,
  startPastDeadline,
} from "./runtime-policy"
import type { BackfillCandidate } from "./backfill"
import { isConditionSkip, omitUndecided, type ConditionSkipReason } from "./run-conditions"
import { unifiedKindForTaskType } from "@/types/scheduler/unified"
import { nanoid } from "nanoid"
import type { EntityTable, Collection, Table } from "dexie"
import type {
  ChatLikeTaskPayload,
  ScheduledTask,
  ScheduledTaskType,
  TaskExecution,
  TaskExecutionDeliverySummary,
  TaskExecutionLog,
  ScheduledTaskStatus,
  TaskFilter,
  TaskStatistics,
  TaskExecutionPhase,
  TaskCause,
} from "@/types/scheduler"
import { isTaskExecutionPhaseName } from "@cognia/plugin-contract/types/scheduler/execution-phases"
import type { DBScheduledTask, DBTaskExecution } from "@/lib/db/scheduled-task-types"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { withEnvironmentChoice } from "@/lib/db/environment-ownership-upgrade"
import { taskPrecondition } from "./lifecycle-plan"
import {
  preservesPluginSchedule,
  rebasePendingSchedules,
  settleScheduleRegistration,
  type ScheduleRegistrationUpdate,
} from "@/lib/plugin/core/lifecycle-state"
import {
  type CompactRunReceipt,
  amendDelivery,
  deserializeDelivery,
  linkQueuedDelivery,
  mergeDeliverySummary,
  reconcileQueuedChannels,
  parseRunReceipts,
  queuedJobIds,
  settledDelivery,
  syncQueuedDelivery,
} from "@/lib/db/scheduled-delivery"
import type { Loop } from "@/types/loop"
import { registerLoop, retireIntervalLoops, syncIntervalLoop } from "@/lib/db/loops"
import {
  activeDatabaseEpoch,
  activeDatabaseName,
  getDb,
  onActiveDatabaseChange,
} from "@/lib/db/schema"
import { assertAcyclicTaskChanges } from "./dependency-graph"
import { normalizedSystemTaskId, sameMirrorIdentity } from "./promote-to-system"
import type { TaskVersion } from "./task-import"
import type { BotTaskPayload } from "./executors/bot-executor"
import { assertResolvedScheduleTargetRunsUnattended } from "./ssh-workspace-schedule"
import { matchesManualRunCondition, type ManualRunCondition } from "./sources/app-task-mapper"
import { matchesRunRevision, matchesTaskVersion } from "./task-revision"
import { isOwnedElsewhere, parseStoredItemOwner } from "@/lib/placement/ownership"
import { parseStoredContactLease } from "./contact-lease"
import { acceptsWorkspaceMove } from "@/lib/workspace/workspace-removal"
import { loggers } from "@cognia/logging"
import {
  assertSchedulesReplaceable,
  matchesDeadlineDelivery,
  parsePendingStarts,
  serializePendingStarts,
  withPendingStart,
  withdrawnStartReason,
  withoutPendingStarts,
  type PendingFollowedRun,
  type PendingQueuedStart,
  type PendingRetry,
  type PendingSlotClaim,
  type PendingStart,
} from "./pending-starts"

const log = loggers.app

export const EXECUTION_LEASE_MS = 120_000
const runtimeId = nanoid()
const activeAdmissions = new Map<string, (() => void) | undefined>()

interface CachedRunWindow {
  limit: number
  since?: number
  runs: TaskExecution[]
  receipts: Set<string>
  cutoff: Record<ReturnType<typeof unifiedKindForTaskType>, number>
  firstDroppable: number
  deliveries?: Promise<TaskExecution[]>
}

class RunChanges {
  window?: CachedRunWindow
  systemOwners?: ReadonlyMap<string, string | null>
  rows = new Set<string>()
  tasks = new Set<string>()
  pages = new RunSnapshotPages()
  generation = 0
  constructor(readonly db: ReturnType<typeof getDb>) {}

  observe = (parts: ObservabilitySet) => {
    if (parts.all) {
      this.generation++
      this.window = undefined
      this.systemOwners = undefined
      this.rows.clear()
      this.tasks.clear()
      return
    }
    const queue = `idb://${this.db.name}/${this.db.outboundQueue.name}/`
    if (this.window && (parts[queue] || parts[queue + ":dels"])) this.window.deliveries = undefined
    for (const [table, keys] of [
      [this.db.scheduledTaskRuns, this.rows],
      [this.db.scheduledTasks, this.tasks],
    ] as const) {
      const part = `idb://${this.db.name}/${table.name}/`
      for (const path of [part, part + ":dels"]) {
        const tree = parts[path]
        if (!tree) continue
        this.generation++
        if (keys === this.tasks) this.systemOwners = undefined
        if (!this.window) continue
        for (const { from, to } of RangeSet(tree)) {
          if (typeof from !== "string" || from !== to || keys.size >= 512) {
            this.window = undefined
            break
          }
          keys.add(from)
        }
      }
    }
  }
}

let changes: RunChanges | undefined
function historyFor(db: ReturnType<typeof getDb>) {
  if (changes?.db === db) return changes
  if (!changes) {
    const unsubscribe = onActiveDatabaseChange(() => {
      unsubscribe()
      if (changes) Dexie.on.storagemutated.unsubscribe(changes.observe)
      changes = undefined
    })
  } else Dexie.on.storagemutated.unsubscribe(changes.observe)
  changes = new RunChanges(db)
  Dexie.on("storagemutated", changes.observe)
  return changes
}

function admissionLocks() {
  const manager = hasBrowserWindow() && hostLockManager()
  return manager && typeof manager.query === "function"
    ? webLockClaims(manager, "cognia:scheduler:run:")
    : undefined
}

export async function beginSchedulerAdmission(): Promise<string> {
  const id = `${runtimeId}:${nanoid()}`
  const release = await admissionLocks()
    ?.hold(id)
    .catch((error) => {
      log.warn("Could not hold the scheduler execution lock", error)
      return undefined
    })
  activeAdmissions.set(id, release)
  return id
}

export function finishSchedulerAdmission(id: string): void {
  activeAdmissions.get(id)?.()
  activeAdmissions.delete(id)
}

async function expiredPeerOwners(rows: DBTaskExecution[], now: number) {
  if (
    !rows.some(
      (row) =>
        row.admissionId &&
        !row.admissionId.startsWith(runtimeId + ":") &&
        row.leaseUntil !== undefined &&
        row.leaseUntil <= now
    )
  )
    return null
  const locks = admissionLocks()
  if (!locks) return null
  return Dexie.waitFor(locks.held())
}

function leaseActive(
  row: DBTaskExecution,
  now: number,
  owners: ReadonlySet<string> | null
): boolean {
  if (row.admissionId?.startsWith(runtimeId + ":")) return activeAdmissions.has(row.admissionId)
  return (row.leaseUntil ?? 0) > now || !!(row.admissionId && owners?.has(row.admissionId))
}

export interface ExecutionReadOptions {
  includePendingStarts?: boolean
  expectedTaskId?: string
  receiptTaskId?: string
  receiptOnly?: boolean
}

export interface BufferedStartOptions extends ManualRunCondition {
  decide?: (waiting: TaskExecution[]) => TaskExecution[]
  expectedNextRunAt?: string | null
}

/** Why an admitted start ends without running. It gives its run and slot back. */
export type BlockedStartReason =
  "dependencies-unmet" | "catchup-window-expired" | ConditionSkipReason

interface ExecutionStart extends ManualRunCondition {
  backfill?: BackfillCandidate
  task: ScheduledTask
  causal?: boolean
  deadlineAt?: Date
  expectedNextRunAt?: string | null
  requiresPending?: boolean
  overLimitApproved?: boolean
  reserved?: boolean
  isCurrent?: () => boolean
}

export interface ExecutionAdmission extends ExecutionStart {
  shouldDefer?: () => boolean
  id: string
  limit: number
  recovering?: boolean
}

type ExecutionWriteOptions = {
  disallowOverlap?: boolean
  maxLiveAgeMs?: number
  preDispatch?: boolean
  admission?: ExecutionAdmission
  expectedTask?: ScheduledTask
  expectedProcessOwner?: Pick<ScheduledTask, "id" | "createdAt" | "processRevision">
}

function matchesStoredTask(
  row: DBScheduledTask,
  task: ScheduledTask,
  expectedNextRunAt?: string | null
) {
  return (
    (expectedNextRunAt === undefined || (row.nextRunAt ?? null) === expectedNextRunAt) &&
    row.definitionRevision === task.definitionRevision &&
    row.createdAt === task.createdAt.toISOString()
  )
}

function canScheduleRetry(row: DBScheduledTask, retry: PendingRetry) {
  return (
    row.status === "active" &&
    (retry.definitionRevision === undefined ||
      (row.definitionRevision ?? null) === retry.definitionRevision)
  )
}

function storedRunProgress(row: DBScheduledTask) {
  return { status: row.status as ScheduledTaskStatus, runCount: row.runCount }
}

function matchesDefinition(
  row: DBScheduledTask,
  task: ScheduledTask,
  expectedNextRunAt?: string | null,
  expectedManualException?: ManualRunCondition["expectedManualException"]
) {
  return (
    matchesStoredTask(row, task, expectedNextRunAt) &&
    !isOwnedElsewhere(parseStoredItemOwner(row.owner)) &&
    matchesManualRunCondition(task, expectedManualException, storedRunProgress(row))
  )
}

function bindPendingRevision(
  start: PendingStart,
  run: Pick<DBTaskExecution, "id" | "runRevision" | "retryAttempt" | "triggerSource">
) {
  if (
    start.kind === "follow" ||
    start.executionId !== run.id ||
    start.runRevision !== undefined ||
    run.runRevision === undefined
  )
    return false
  if (
    start.kind === "retry"
      ? run.triggerSource !== "retry" || start.attempt !== run.retryAttempt
      : start.triggerSource !== run.triggerSource
  )
    return false
  start.runRevision = run.runRevision
  return true
}

function ownsPendingStart(
  task: DBScheduledTask | undefined,
  existing: DBTaskExecution | undefined,
  execution: TaskExecution,
  required = false
) {
  if (!matchesRunRevision(execution.runRevision, existing?.runRevision)) return false
  const start = parsePendingStarts(task?.pendingStarts).find(
    (entry) => entry.executionId === execution.id
  )
  if (!start) return !required || !!existing
  return start.kind === "follow"
    ? matchesFollow(start, execution)
    : matchesRunRevision(execution.runRevision, start.runRevision)
}

function ownsReservedSlot(row: DBScheduledTask, execution: TaskExecution) {
  if (execution.triggerSource !== "schedule" && execution.triggerSource !== "catch-up") return true
  return parsePendingStarts(row.pendingStarts).some(
    (start) =>
      start.kind === "slot" &&
      start.executionId === execution.id &&
      start.triggerSource === execution.triggerSource &&
      start.scheduledFor.getTime() === execution.scheduledFor?.getTime() &&
      (start.definitionRevision === undefined ||
        start.definitionRevision === (row.definitionRevision ?? null)) &&
      (start.runRevision === undefined || start.runRevision === execution.runRevision)
  )
}

const releasedAdmission = {
  admissionId: undefined,
  leaseUntil: undefined,
  parked: undefined,
} as const

function withoutManualCharge(charges: string[], id: string) {
  const remaining = charges.filter((entry) => entry !== id)
  return remaining.length ? remaining : undefined
}

function automaticDependencies(task: ScheduledTask, execution: TaskExecution) {
  const source = execution.triggerSource
  if (isManualTrigger(source) || source === "retry") return
  return task.trigger.dependsOn
}

function admissionRefusal(
  row: DBScheduledTask,
  admission: ExecutionStart,
  execution: TaskExecution
): "withdrawn" | "manual-review-changed" | undefined {
  if (!matchesDefinition(row, admission.task, admission.expectedNextRunAt)) return "withdrawn"
  if (
    !matchesManualRunCondition(
      admission.task,
      admission.expectedManualException,
      storedRunProgress(row)
    )
  )
    return "manual-review-changed"
  if (admission.deadlineAt)
    return matchesDeadlineDelivery(row, execution.triggerSource, admission.deadlineAt)
      ? undefined
      : "withdrawn"
  if (admission.reserved && !ownsReservedSlot(row, execution)) return "withdrawn"
  if (isManualTrigger(execution.triggerSource) || execution.triggerSource === "backfill") return
  return row.status === "active" && !startPastDeadline(admission.task, execution.triggerSource)
    ? undefined
    : "withdrawn"
}

function matchesSlot(row: DBScheduledTask, at: Date, task?: ScheduledTask) {
  if (row.nextRunAt) return row.nextRunAt === at.toISOString()
  return (
    task?.promotion &&
    task.trigger.type === "once" &&
    !row.runCount &&
    task.trigger.runAt?.getTime() === at.getTime()
  )
}

function matchesMirror(row: DBScheduledTask, expected: ScheduledTask) {
  const promotion = row.promotion ? deserializePromotion(row.promotion) : undefined
  return sameMirrorIdentity(promotion, expected.promotion)
}

function matchesSchedule(row: DBScheduledTask, expected?: ScheduledTask): boolean {
  if (!expected) return true
  return (
    matchesDefinition(row, expected) &&
    (!row.endAt || Date.parse(row.endAt) > Date.now()) &&
    matchesMirror(row, expected)
  )
}

function matchesExecution(row: DBTaskExecution, execution: TaskExecution): boolean {
  return (
    row.drainingStatus !== "deleted" &&
    row.taskId === execution.taskId &&
    row.runRevision === execution.runRevision &&
    row.startedAt === execution.startedAt.toISOString()
  )
}

function pendingFollow(starts: PendingStart[], exceptExecutionId?: string) {
  return starts.find((start) => start.kind === "follow" && start.executionId !== exceptExecutionId)
}

function matchesFollow(start: PendingStart, execution: TaskExecution, runId?: string): boolean {
  return (
    start.kind === "follow" &&
    start.executionId === execution.id &&
    matchesRunRevision(execution.runRevision, start.runRevision) &&
    start.startedAt.getTime() === execution.startedAt.getTime() &&
    (runId === undefined || start.runId === runId)
  )
}

function pendingAfterSettlement(
  raw: string | undefined,
  execution: TaskExecution,
  draining = false,
  followOnDrain?: PendingFollowedRun
): string | undefined {
  if (
    draining &&
    execution.taskType === "workflow" &&
    (execution.status === "cancelled" || execution.status === "failed")
  ) {
    const follow =
      parsePendingStarts(raw).find((start) => matchesFollow(start, execution)) ?? followOnDrain
    if (follow?.kind === "follow") {
      if (follow.drainingStatus === execution.status) return raw
      return withPendingStart(raw, { ...follow, drainingStatus: execution.status })
    }
  }
  return withoutPendingStarts(raw, (start) => start.executionId === execution.id)
}

export type TaskRunCounts = Pick<ScheduledTask, "runCount" | "successCount" | "failureCount">

export interface TaskDeletionConditions {
  expectedNextRunAt?: string | null
  requireIdle?: boolean
  onRetired?: (executionId: string, admissionId: string) => void
  expectedUpdatedAt?: string
  expectedTask?: ScheduledTask
  requireMissingAdapterId?: string
  expectedAdapterId?: string
}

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

  constructor(
    taskId: string,
    conflictingExecutionId: string,
    readonly conflict: "overlap" | "capacity" | "retry" = "overlap"
  ) {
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

function scriptExitStatus(output: NonNullable<TaskExecution["output"]>): TaskExecution["output"] {
  const status: Record<string, number | boolean | string> = {}
  for (const key of ["exit_code", "duration_ms"]) {
    if (typeof output[key] === "number") status[key] = output[key]
  }
  if (typeof output.job_id === "string") status.job_id = output.job_id
  for (const key of [
    "exit_unknown",
    "cancelled",
    "timed_out",
    "supervision_failed",
    "stdout_truncated",
    "stderr_truncated",
  ]) {
    if (typeof output[key] === "boolean") status[key] = output[key]
  }
  return Object.keys(status).length ? status : undefined
}

function compactEffectStatus(execution: TaskExecution): TaskExecution["output"] {
  const status = effectStatus(execution)
  // A restart reads it to say that an agent may have worked (`interruption`).
  return execution.output?.promptSent === true ? { ...status, promptSent: true } : status
}

/** What an interrupted run is settled with: an instruction that was sent may have been acted on. */
function interruption(
  output: TaskExecution["output"],
  error: string | undefined
): Pick<TaskExecution, "terminalReason" | "error"> {
  return output?.promptSent === true
    ? {
        terminalReason: "delivery-uncertain",
        error: error ?? "Interrupted by app restart after the instruction was sent",
      }
    : {
        terminalReason: "interrupted-on-restart",
        error: error ?? "Interrupted by app restart",
      }
}

function effectStatus({ taskType, output }: TaskExecution): TaskExecution["output"] {
  if (!output) return
  if (taskType === "script") return scriptExitStatus(output)
  if (taskType === "radar-report") {
    if (typeof output.reportId === "string") return { reportId: output.reportId }
    if (output.reason === "all-clear") return { reason: output.reason }
  }
  if (taskType === "external-agent" && output.agentDispatched === true) {
    const capture = output.workspaceCapture
    return {
      agentDispatched: true,
      ...(capture === "pending" || capture === "ready" || capture === "failed"
        ? { workspaceCapture: capture }
        : {}),
    }
  }
  if (taskType !== "backup")
    return output.awaitingAcceptance === true
      ? {
          awaitingAcceptance: true,
          // The goal is what the person decides about.
          ...(typeof output.goalId === "string" ? { goalId: output.goalId } : {}),
        }
      : undefined
  const flags: Record<string, unknown> = {}
  for (const [destination, result] of Object.entries(output)) {
    if (!result || typeof result !== "object" || !("status" in result)) continue
    const status = result.status
    if (status === "success" || status === "receipt-unknown" || status === "upload-uncertain") {
      flags[destination] = { status }
    }
  }
  return Object.keys(flags).length ? flags : undefined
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
    taskName: execution.taskName,
    taskType: execution.taskType,
    runRevision: execution.runRevision,
    monitorRevision: execution.monitorRevision,
    status: execution.status,
    retryAttempt: execution.retryAttempt,
    ...(execution.originExecutionId ? { originExecutionId: execution.originExecutionId } : {}),
    ...(execution.originRunRevision ? { originRunRevision: execution.originRunRevision } : {}),
    ...(execution.backfillBatchId && { backfillBatchId: execution.backfillBatchId }),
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
    output: compactEffectStatus(execution),
    ...(execution.acceptance ? { acceptance: execution.acceptance } : {}),
    // Needed again when the person has decided, which can be after a restart.
    ...(execution.acceptance === "pending" && execution.cause ? { cause: execution.cause } : {}),
    ...(options?.preDispatch ? { preDispatch: true as const } : {}),
  }
}

function upsertRunReceipt(
  raw: string | undefined,
  execution: TaskExecution,
  options?: { preDispatch?: boolean; replaces?: string }
): string {
  const existing = parseRunReceipts(raw).filter(
    (entry) => entry.id !== (options?.replaces ?? execution.id)
  )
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
    taskName: receipt.taskName ?? task.name,
    taskType: receipt.taskType ?? (task.type as ScheduledTaskType),
    runRevision: receipt.runRevision,
    monitorRevision: receipt.monitorRevision,
    status: receipt.status,
    retryAttempt: receipt.retryAttempt ?? 0,
    ...(receipt.originExecutionId ? { originExecutionId: receipt.originExecutionId } : {}),
    ...(receipt.originRunRevision ? { originRunRevision: receipt.originRunRevision } : {}),
    ...(receipt.backfillBatchId && { backfillBatchId: receipt.backfillBatchId }),
    ...(receipt.duration !== undefined ? { duration: receipt.duration } : {}),
    ...(receipt.scheduledFor ? { scheduledFor: new Date(receipt.scheduledFor) } : {}),
    ...(receipt.triggerSource ? { triggerSource: receipt.triggerSource } : {}),
    ...(receipt.terminalReason ? { terminalReason: receipt.terminalReason } : {}),
    ...(receipt.retryScheduledAt ? { retryScheduledAt: new Date(receipt.retryScheduledAt) } : {}),
    startedAt: new Date(receipt.startedAt),
    ...(receipt.completedAt ? { completedAt: new Date(receipt.completedAt) } : {}),
    ...(receipt.error !== undefined ? { error: receipt.error } : {}),
    ...(receipt.delivery ? { delivery: receipt.delivery } : {}),
    ...(receipt.output ? { output: receipt.output } : {}),
    ...(receipt.acceptance ? { acceptance: receipt.acceptance } : {}),
    ...(receipt.cause ? { cause: receipt.cause } : {}),
    logs: [],
  }
}

function materializePendingStart(task: DBScheduledTask, start: PendingStart): TaskExecution {
  const scheduledFor =
    start.kind === "retry" ? (start.scheduledFor ?? start.availableAt) : start.scheduledFor
  const isAttempt = start.kind === "retry" || start.kind === "follow"
  return {
    id: start.executionId,
    runRevision: start.runRevision,
    taskId: task.id,
    taskName: task.name,
    taskType: task.type as ScheduledTaskType,
    status: start.kind === "follow" ? (start.drainingStatus ?? "running") : "pending",
    retryAttempt: isAttempt ? start.attempt : 0,
    ...(isAttempt && start.originExecutionId ? { originExecutionId: start.originExecutionId } : {}),
    ...(isAttempt && start.originRunRevision ? { originRunRevision: start.originRunRevision } : {}),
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
 * The account database owning a pinned operation or open transaction is no
 * longer active. A transaction that observes this error rolls back its writes.
 */
export class SchedulerDatabaseMovedError extends Error {
  readonly databaseName: string

  constructor(databaseName: string) {
    super(`The account database ${databaseName} is no longer the active one`)
    this.name = "SchedulerDatabaseMovedError"
    this.databaseName = databaseName
  }
}

function invalidTaskReference(task: ScheduledTask): Error {
  return new Error(`Invalid task reference in "${task.name}"`)
}

const sessionTaskTypes = new Set<ScheduledTaskType>(["chat", "agent", "skill", "goal"])

async function importRowsById<Row extends { id: string }>(
  table: Table<Row, string>,
  ids: unknown[]
): Promise<Map<string, Row>> {
  const keys = new Set(ids.filter((id): id is string => typeof id === "string" && !!id))
  const rows = new Map<string, Row>()
  if (keys.size) {
    for (const row of await table.bulkGet([...keys])) {
      if (row) rows.set(row.id, row)
    }
  }
  return rows
}

async function prepareImportTargets(
  database: () => ReturnType<typeof getDb>,
  tasks: ScheduledTask[]
) {
  const db = database()
  const accountId = getActiveAccountId()
  const types = new Set(tasks.map((task) => task.type))
  const sessions = tasks.some(
    ({ type, payload }) => sessionTaskTypes.has(type) && payload?.sessionId
  )
  const characters =
    sessions || types.has("agent") || types.has("goal") || types.has("connection:scheduled:digest")
  const participants =
    characters &&
    tasks.some(
      ({ type, payload }) =>
        (typeof payload?.characterId === "string" &&
          payload.characterId.startsWith("vscode-chat:")) ||
        (sessionTaskTypes.has(type) && type !== "agent" && payload?.sessionId)
    )
  const characterSource = characters && import("@/lib/db/characters")
  const [agents, vscode, skills, bots, localAdapters, workflow] = await Promise.all([
    characterSource,
    characterSource &&
      participants &&
      characterSource.then(({ listDeclaredParticipantCharacters }) =>
        listDeclaredParticipantCharacters()
      ),
    types.has("skill") &&
      Promise.all([
        import("./executors/owning-workspace"),
        import("@/lib/plugin/registries/skill-registry"),
      ]),
    types.has("bot") &&
      import("./executors/bot-executor").then(({ prepareBotTargetCheck }) =>
        prepareBotTargetCheck()
      ),
    tasks.some((task) => task.type.startsWith("connection:") && task.payload?.adapterId) &&
      import("./connection-task-orphans").then(({ adapterRowsAreLocal }) => adapterRowsAreLocal()),
    types.has("workflow") &&
      import("./executors/workflow-executor").then(({ prepareWorkflowTargetCheck }) =>
        prepareWorkflowTargetCheck(db, accountId)
      ),
  ])
  const tables = [
    ...(sessions ? [db.sessions] : []),
    ...(sessions || tasks.some(({ type, payload }) => sessionTaskTypes.has(type) && payload?.teamId)
      ? [db.teams]
      : []),
    ...(agents ? [db.characters] : []),
    ...(skills ? [db.skills] : []),
    ...(bots ? [db.botInstallations, db.botDefinitions] : []),
    ...(localAdapters ? [db.adapterInstances] : []),
    ...(types.has("agent-team") ? [db.agentTeams] : []),
    ...(types.has("plan") ? [db.agentPlans] : []),
    ...(types.has("issue-wakeup") ? [db.issues] : []),
    ...(types.has("twin") ? [db.twins, db.twinSources] : []),
    ...(workflow ? [db.workflowDeployments, db.workflowVersions] : []),
  ]

  async function validate(inserted: ScheduledTask[], projects: Set<string>) {
    const botTasks = new Map<ScheduledTask, BotTaskPayload>()
    const sessionIds: unknown[] = []
    const sourceIds: unknown[] = []
    for (const task of inserted) {
      const { type, payload } = task
      if (sessionTaskTypes.has(type)) sessionIds.push(payload?.sessionId)
      if (type === "bot") {
        const { installationId, triggerId } = payload as BotTaskPayload
        botTasks.set(task, { installationId: installationId.trim(), triggerId: triggerId.trim() })
      }
      if (type === "twin" && payload?.kind === "ingest" && Array.isArray(payload.sourceIds)) {
        for (const id of payload.sourceIds) sourceIds.push(id)
      }
    }
    const [threads, installations, sources] = await Promise.all([
      importRowsById(db.sessions, sessionIds),
      importRowsById(
        db.botInstallations,
        [...botTasks.values()].map((task) => task.installationId)
      ),
      importRowsById(db.twinSources, sourceIds),
    ])
    const definitions = await importRowsById(
      db.botDefinitions,
      [...installations.values()]
        .filter((installation) => installation.definitionSource !== "plugin")
        .map((installation) => installation.definitionId)
    )
    type Target =
      "teams" | "agentTeams" | "agentPlans" | "issues" | "twins" | "adapterInstances" | "characters"
    const refs = new Map<Target, Map<string, ScheduledTask>>()
    const skillRefs = new Map<string | null, Map<string, ScheduledTask>>()
    function reference(target: Target, id: unknown, task: ScheduledTask) {
      if (typeof id !== "string" || !id) return
      const ids = refs.get(target) ?? new Map<string, ScheduledTask>()
      ids.set(id, task)
      refs.set(target, ids)
    }
    for (const task of inserted) {
      const { type, payload } = task
      if (sessionTaskTypes.has(type)) {
        const input = (payload ?? {}) as Partial<ChatLikeTaskPayload>
        const thread = input.sessionId ? threads.get(input.sessionId) : undefined
        if (input.sessionId && !thread) throw invalidTaskReference(task)
        if (thread) assertResolvedScheduleTargetRunsUnattended(payload, thread.executionContext)
        const characterId = type === "agent" || type === "goal" ? payload?.characterId : undefined
        reference("characters", characterId ?? thread?.characterId, task)
        if (thread?.kind === "team") reference("teams", thread.teamId, task)
        if (!thread && type !== "goal") reference("teams", input.teamId, task)
        const contextProject = type !== "goal" ? input.executionContext?.projectId : undefined
        const projectId = contextProject ?? (thread ? thread.projectId : task.projectId) ?? null
        if (projectId) projects.add(projectId)
        if (type === "skill" && typeof payload?.skillId === "string") {
          const ids = skillRefs.get(projectId) ?? new Map<string, ScheduledTask>()
          ids.set(payload.skillId, task)
          skillRefs.set(projectId, ids)
        }
      }
      if (type === "agent-team") reference("agentTeams", payload?.teamId, task)
      if (type === "plan") reference("agentPlans", payload?.planId, task)
      if (type === "issue-wakeup") reference("issues", payload?.issueId, task)
      if (type === "connection:scheduled:digest")
        reference("characters", payload?.characterId, task)
      if (localAdapters && type.startsWith("connection:"))
        reference("adapterInstances", payload?.adapterId, task)
      if (type === "twin") {
        reference("twins", payload?.twinId, task)
        if (payload?.kind === "ingest" && Array.isArray(payload.sourceIds)) {
          for (const sourceId of payload.sourceIds) {
            if (sources.get(sourceId)?.twinId !== payload.twinId) throw invalidTaskReference(task)
          }
        }
      }
    }
    if (bots) {
      for (const [task, { installationId, triggerId }] of botTasks) {
        const installation = installations.get(installationId)
        if (!installation || !bots(installation, definitions, triggerId))
          throw invalidTaskReference(task)
      }
    }
    if (projects.size && (await db.projects.bulkGet([...projects])).some((project) => !project)) {
      throw new Error("A referenced workspace no longer exists")
    }
    for (const [target, ids] of refs) {
      const keys = [...ids.keys()]
      if (target === "characters" && agents) {
        const rows = await agents.listCharactersByIds(
          keys.filter((id) => !id.startsWith("vscode-chat:")),
          database()
        )
        for (const row of rows) ids.delete(row.id)
        if (vscode) for (const row of vscode) ids.delete(row.id)
      } else {
        for (const id of await db[target].where(":id").anyOf(keys).primaryKeys()) ids.delete(id)
      }
      for (const task of ids.values()) throw invalidTaskReference(task)
    }
    if (skills) {
      const [{ listAvailableTaskSkillIds }, { getSkill }] = skills
      for (const [projectId, ids] of skillRefs) {
        const available = await listAvailableTaskSkillIds(
          [...ids.keys()],
          projectId,
          getSkill,
          database()
        )
        for (const [id, task] of ids) if (!available.has(id)) throw invalidTaskReference(task)
      }
    }
    if (workflow) {
      for (const task of inserted) {
        if (task.type === "workflow" && !(await workflow(task))) throw invalidTaskReference(task)
      }
    }
  }
  return { tables, validate }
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
  get accountScope(): string {
    return this.pinnedTo ?? activeDatabaseName()
  }
  get accountEpoch(): number {
    return this.pinnedEpoch ?? activeDatabaseEpoch()
  }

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
    const db = getDb()
    const owner = Dexie.currentTransaction?.db
    // Accessing a different database would open a separate transaction that
    // survives rollback of the one that selected the rows.
    if (owner && owner !== db) throw new SchedulerDatabaseMovedError(owner.name)
    return db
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

  async readTaskHistory<T>(read: () => Promise<T>): Promise<T> {
    const tables = [this.tasks, this.executions]
    const snapshot = Dexie.currentTransaction
    if (
      snapshot?.mode === "readonly" &&
      tables.every((table) => snapshot.storeNames.includes(table.name))
    ) {
      return read()
    }
    return this.transaction("r", tables, async () => read())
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
  async createTask(
    task: ScheduledTask,
    intervalLoop?: Loop,
    idSource: "assigned" | "generated" = "assigned",
    quota?: TaskQuota
  ): Promise<void> {
    const checkLinks =
      idSource === "assigned" ||
      task.trigger.dependsOn?.length ||
      task.onSuccessTaskIds?.length ||
      task.onFailureTaskIds?.length
    const add = async () => {
      if (quota) {
        const owned = await this.tasks.where("createdBySource").equals(quota.source).count()
        if (owned >= quota.limit) {
          throw SchedulerError.taskQuotaReached(quota.source, owned, quota.limit)
        }
      }
      if (checkLinks) assertAcyclicTaskChanges(await this.getAllTasks(), [task])
      await this.tasks.add(serializeTask(task))
    }
    if (intervalLoop) {
      if (
        task.type !== "chat" ||
        task.trigger.type !== "interval" ||
        task.payload?.sessionId !== intervalLoop.sessionId ||
        task.projectId !== intervalLoop.projectId
      )
        throw new Error("Interval task and loop ownership must match")
      if (!task.nextRunAt || !task.endAt || task.nextRunAt >= task.endAt)
        throw new Error("Loop interval leaves no runnable slot before expiry")
      const db = this.db()
      await this.transaction("rw", [this.tasks, db.loops, db.loopEvents, db.sessions], async () => {
        const session = await db.sessions.get(intervalLoop.sessionId)
        if (session?.projectId && session.projectId !== intervalLoop.projectId)
          throw new Error("The loop session changed workspace")
        await add()
        await registerLoop(db, { ...intervalLoop, scheduledTaskId: task.id })
      })
      return
    }
    if (checkLinks || quota) await this.transaction("rw", this.tasks, add)
    else await add()
  }

  async commitTaskImport(
    {
      tasks,
      needsAlarm,
      current: schedulerCurrent,
    }: { tasks: ScheduledTask[]; needsAlarm: ReadonlySet<string>; current?: () => boolean },
    mode: "merge" | "replace",
    expected?: TaskVersion[]
  ): Promise<{ inserted: ScheduledTask[]; removed: string[] }> {
    const home = this.pinnedTo === undefined ? this.pinned() : this
    const db = home.db()
    const targets = await prepareImportTargets(() => home.db(), tasks)
    const rows = tasks.map(serializeTask)
    return home.transaction(
      "rw",
      [home.tasks, home.executions, db.projects, db.loops, ...targets.tables],
      async () => {
        const replacing = mode === "replace"
        const removed: string[] = []
        const existing = new Set<string>()
        const current = await home.tasks.toArray()
        if (expected) {
          const versions = new Map(expected.map((version) => [version.id, version]))
          if (
            versions.size !== current.length ||
            expected.length !== current.length ||
            current.some((row) => {
              const version = versions.get(row.id)
              return !version || !matchesTaskVersion(row, version)
            })
          ) {
            throw new Error("Tasks changed since preview. Review the replacement again.")
          }
        }
        if (replacing) {
          await assertSchedulesReplaceable(current, db.scheduledTaskRuns, "all")
          removed.push(...current.map((row) => row.id))
        } else {
          for (const row of current) existing.add(row.id)
        }
        const inserted = tasks.filter((task) => !existing.has(task.id))
        const ids = new Set([...existing, ...inserted.map((task) => task.id)])
        const projects = new Set<string>()
        for (const task of inserted) {
          if (task.projectId) projects.add(task.projectId)
          for (const refs of [
            task.trigger.dependsOn,
            task.onSuccessTaskIds,
            task.onFailureTaskIds,
          ]) {
            if (!refs) continue
            if (!Array.isArray(refs) || refs.some((id) => !ids.has(id) || id === task.id)) {
              throw invalidTaskReference(task)
            }
          }
        }
        if (inserted.length) {
          const retained = replacing
            ? []
            : current
                .map(safeDeserializeTask)
                .filter((task): task is ScheduledTask => task !== null)
          assertAcyclicTaskChanges(retained, inserted)
        }
        await targets.validate(inserted, projects)
        const deadlines = inserted.filter(
          (task) => needsAlarm.has(task.id) && task.trigger.type === "once"
        )
        const checkCommit = () => {
          if (schedulerCurrent?.() === false) throw new Error("The scheduler changed during import")
          if (!home.isActive()) throw new SchedulerDatabaseMovedError(home.accountScope)
          const now = Date.now()
          const late = deadlines.find((task) => !task.nextRunAt || task.nextRunAt.getTime() <= now)
          if (late)
            throw new Error(
              `Failed to import task "${late.name}": one-shot time elapsed during import`
            )
        }
        checkCommit()
        if (replacing) {
          await retireIntervalLoops(home.db())
          await home.executions.clear()
          await home.tasks.clear()
        }
        await home.tasks.bulkAdd(rows.filter((row) => !existing.has(row.id)))
        checkCommit()
        return { inserted, removed }
      }
    )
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
    const columns = serializeTask(task)
    await this.tasks.update(task.id, (row) => {
      Object.assign(row, columns)
      delete row.alarmActivation
    })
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
    ) => (Partial<ScheduledTask> & Pick<DBScheduledTask, "takeBackLedger">) | null,
    options: {
      requireIdle?: boolean
      afterReservations?: boolean
      statsExecutionId?: string
      statsAdmissionId?: string
      refundManualChargeFor?: ScheduledTask
      beginAlarmActivation?: string
      expectedAlarmActivation?: string
      disabledAdapterId?: string
      suspendForPlugin?: boolean
      receipt?: TaskExecution
    } = {}
  ): Promise<ScheduledTask | null> {
    const db = this.db()
    const tables = [
      this.tasks,
      db.projects,
      db.loops,
      ...(options.disabledAdapterId !== undefined ? [db.adapterInstances] : []),
    ]
    return this.transaction("rw", [...tables, this.executions], async () => {
      const stored = await this.tasks.get(taskId)
      if (
        !stored ||
        (options.expectedAlarmActivation !== undefined &&
          stored.alarmActivation !== options.expectedAlarmActivation)
      )
        return null
      if (options.statsExecutionId) {
        const run = await this.executions.get(options.statsExecutionId)
        if (
          !run ||
          run.drainingStatus === "deleted" ||
          run.taskId !== taskId ||
          run.statsApplied ||
          (options.statsAdmissionId && run.admissionId !== options.statsAdmissionId) ||
          (options.refundManualChargeFor &&
            !matchesStoredTask(stored, options.refundManualChargeFor) &&
            !(
              options.statsAdmissionId &&
              stored.pendingManualCharges?.includes(options.statsAdmissionId)
            ))
        )
          return null
      }
      if (options.requireIdle) await this.requireIdle(stored)
      const current = safeDeserializeTask(stored)
      if (!current) return null
      if (options.afterReservations) {
        if (parsePendingStarts(stored.pendingStarts).some((start) => start.kind !== "queued"))
          return null
        const live = await this.liveExecutions(taskId)
        if (live.some((run) => run.status !== "draining" && run.dispatch !== "starting"))
          return null
      }
      if (options.disabledAdapterId !== undefined) {
        if (
          current.type !== "connection:presence:refresh" ||
          current.status !== "active" ||
          current.payload?.adapterId !== options.disabledAdapterId ||
          isOwnedElsewhere(current.owner)
        )
          return null
        const adapter = await db.adapterInstances.get(options.disabledAdapterId)
        if (adapter?.enabled !== false || isOwnedElsewhere(adapter.owner)) return null
      }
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
      updated.updatedAt = new Date(
        Math.max((patch.updatedAt ?? new Date()).getTime(), current.updatedAt.getTime() + 1)
      )
      if (
        updated.type === "chat" &&
        ["status", "lastRunAt", "trigger", "config", "payload", "projectId", "endAt"].some(
          (key) => key in patch
        )
      ) {
        const loopProject = await syncIntervalLoop(db, taskId, updated, "lastRunAt" in patch)
        if (loopProject && !updated.projectId) {
          updated.projectId = loopProject
          if (current.projectId === loopProject) delete patch.projectId
          else patch.projectId = loopProject
        }
      }
      const changedDependencies =
        JSON.stringify(current.trigger.dependsOn) !== JSON.stringify(updated.trigger.dependsOn)
      if (changedDependencies || "onSuccessTaskIds" in patch || "onFailureTaskIds" in patch) {
        assertAcyclicTaskChanges(await this.getAllTasks(), [updated])
      }
      const definingChange = changesTaskDefinition(current, patch)
      if (definingChange) updated.definitionRevision = nanoid()
      const monitorChanged =
        (definingChange &&
          "payload" in patch &&
          JSON.stringify(updated.payload) !== JSON.stringify(current.payload)) ||
        updated.projectId !== current.projectId ||
        updated.notification.notifyOnlyOnChange !== current.notification.notifyOnlyOnChange ||
        JSON.stringify(updated.config.stopCondition) !==
          JSON.stringify(current.config.stopCondition)
      if (monitorChanged) {
        updated.monitorRevision = nanoid()
        updated.monitorState = undefined
      }
      // Another workspace is another repository. Other conditions on the same
      // one start counting unreadable checks afresh.
      const conditionState =
        updated.projectId !== current.projectId
          ? undefined
          : JSON.stringify(updated.config.conditions) !== JSON.stringify(current.config.conditions)
            ? omitUndecided(updated.conditionState)
            : updated.conditionState
      const forgetsCondition = conditionState !== updated.conditionState
      updated.conditionState = conditionState
      const serialized = serializeTask(updated)
      const changes: Record<string, unknown> = { updatedAt: serialized.updatedAt }
      if (options.beginAlarmActivation) changes.alarmActivation = options.beginAlarmActivation
      else if (
        stored.alarmActivation &&
        (("status" in patch && patch.status !== "expired") ||
          "trigger" in patch ||
          "endAt" in patch ||
          "owner" in patch ||
          "promotion" in patch)
      )
        changes.alarmActivation = undefined
      if (definingChange) {
        changes.definitionRevision = updated.definitionRevision
        changes.expiredFromRevision =
          current.status === "active" && patch.status === "expired"
            ? (current.definitionRevision ?? null)
            : undefined
        const preservesManifest =
          current.type === "plugin" && preservesPluginSchedule(current, patch)
        if (preservesManifest && stored.pluginRegistration?.pending) {
          rebasePendingSchedules(
            stored.pluginRegistration.pending,
            taskPrecondition(current),
            taskPrecondition(updated)
          )
          changes.pluginRegistration = stored.pluginRegistration
        }
        if (
          options.suspendForPlugin &&
          current.type === "plugin" &&
          (current.status === "active" || current.status === "paused") &&
          updated.status === "paused"
        ) {
          changes.pluginSuspension = updated.definitionRevision
        } else if (stored.pluginSuspension) {
          changes.pluginSuspension =
            preservesManifest && stored.pluginSuspension === current.definitionRevision
              ? updated.definitionRevision
              : undefined
        }
        await this.withdrawStarts(stored, updated, changes)
      }
      if (monitorChanged) {
        changes.monitorRevision = updated.monitorRevision
        changes.monitorState = undefined
      }
      if (forgetsCondition) changes.conditionState = serialized.conditionState
      if (options.statsExecutionId) {
        await this.executions.update(options.statsExecutionId, { statsApplied: true })
        if (
          options.statsAdmissionId &&
          stored.pendingManualCharges?.includes(options.statsAdmissionId)
        )
          changes.pendingManualCharges = withoutManualCharge(
            stored.pendingManualCharges,
            options.statsAdmissionId
          )
      }
      if (changedDependencies) changes.consumedDependencies = undefined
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
      if (options.receipt) await this.createExecution(options.receipt, { expectedTask: updated })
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
      const updated = {
        ...current,
        promotion,
        updatedAt: new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1)),
      }
      const serialized = serializeTask(updated)
      await this.tasks.update(taskId, {
        promotion: serialized.promotion,
        alarmActivation: undefined,
        updatedAt: serialized.updatedAt,
      })
      return updated
    })
  }

  private deletionTables(conditions: TaskDeletionConditions) {
    const db = this.db()
    const adapterId = conditions.requireMissingAdapterId ?? conditions.expectedAdapterId
    return [
      this.tasks,
      this.executions,
      db.loops,
      ...(adapterId !== undefined ? [db.adapterInstances] : []),
    ]
  }

  private async requireIdle(task: DBScheduledTask): Promise<void> {
    if (
      pendingFollow(parsePendingStarts(task.pendingStarts)) ||
      (await this.listLiveTaskExecutionIds(task.id)).length
    )
      throw new Error(`scheduled_task_still_running: task ${task.id} is still active`)
  }

  private async deletionTarget(
    taskId: string,
    expectedRunStats: TaskRunCounts | undefined,
    conditions: TaskDeletionConditions
  ) {
    const db = this.db()
    const adapterId = conditions.requireMissingAdapterId ?? conditions.expectedAdapterId
    const task = await this.tasks.get(taskId)
    if (!task) return null
    if (conditions.expectedUpdatedAt && task.updatedAt !== conditions.expectedUpdatedAt) return null
    if (
      conditions.expectedTask &&
      !matchesStoredTask(task, conditions.expectedTask, conditions.expectedNextRunAt)
    )
      return null
    if (adapterId !== undefined) {
      const current = safeDeserializeTask(task)
      if (
        !current?.type.startsWith("connection:") ||
        current.payload?.adapterId !== adapterId ||
        isOwnedElsewhere(current.owner) ||
        (conditions.requireMissingAdapterId !== undefined &&
          (await db.adapterInstances.get(adapterId)))
      )
        return null
    }
    if (expectedRunStats) {
      if (
        task.runCount !== expectedRunStats.runCount ||
        task.successCount !== expectedRunStats.successCount ||
        task.failureCount !== expectedRunStats.failureCount
      ) {
        throw new Error(`scheduled_task_ledger_changed: refresh the run counts for ${taskId}`)
      }
    }
    if (conditions.requireIdle || expectedRunStats) await this.requireIdle(task)
    return task
  }

  async canRemoveTaskMirror(
    expected: ScheduledTask,
    expectedRunStats?: TaskRunCounts,
    conditions: TaskDeletionConditions = {}
  ): Promise<boolean> {
    return this.transaction("r", this.deletionTables(conditions), async () => {
      const row = await this.deletionTarget(expected.id, expectedRunStats, {
        ...conditions,
        expectedTask: expected,
        expectedUpdatedAt: expected.updatedAt.toISOString(),
      })
      return (
        !!row &&
        !isOwnedElsewhere(parseStoredItemOwner(row.owner)) &&
        row.nextRunAt === expected.nextRunAt?.toISOString() &&
        matchesMirror(row, expected)
      )
    })
  }

  /** Compare and delete in one transaction so a run cannot settle between them. */
  async deleteTask(
    taskId: string,
    expectedRunStats?: TaskRunCounts,
    conditions: TaskDeletionConditions = {}
  ): Promise<boolean> {
    const db = this.db()
    const retired = await this.transaction("rw", this.deletionTables(conditions), async () => {
      const task = await this.deletionTarget(taskId, expectedRunStats, conditions)
      if (!task) return null
      if (task.type === "chat") await syncIntervalLoop(db, taskId)
      const retiring = (await this.liveExecutions(taskId)).filter(
        (row) => row.admissionId && !row.dispatch
      )
      await Promise.all([
        this.executions.where("taskId").equals(taskId).delete(),
        this.tasks.delete(taskId),
      ])
      if (retiring.length)
        await this.executions.bulkAdd(
          retiring.map(({ id, startedAt, admissionId, leaseUntil }) => ({
            id,
            taskId,
            startedAt,
            admissionId,
            leaseUntil,
            taskName: "",
            taskType: "",
            retryAttempt: 0,
            logs: "[]",
            status: "draining",
            drainingStatus: "deleted",
          }))
        )
      return retiring
    })
    if (!retired) return false
    for (const row of retired) conditions.onRetired?.(row.id, row.admissionId!)
    return true
  }

  async getTasksByIds(ids: string[]): Promise<Map<string, ScheduledTask>> {
    const tasks = new Map<string, ScheduledTask>()
    for (const row of await this.tasks.bulkGet(ids)) {
      const task = row && safeDeserializeTask(row)
      if (task) tasks.set(task.id, task)
    }
    return tasks
  }

  async getTaskRevisions(ids: string[]): Promise<Map<string, string | null>> {
    const current = new Map<string, string | null>()
    for (const row of await this.tasks.bulkGet(ids)) {
      if (row) current.set(row.id, row.definitionRevision ?? null)
    }
    return current
  }

  /**
   * Get a task by ID
   */
  async getTask(taskId: string, alarmActivation?: string): Promise<ScheduledTask | null> {
    const row = await this.tasks.get(taskId)
    if (!row || (alarmActivation !== undefined && row.alarmActivation !== alarmActivation))
      return null
    return safeDeserializeTask(row)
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
    claim?: Pick<
      PendingSlotClaim,
      "executionId" | "runRevision" | "triggerSource" | "deferNextRunUpdate"
    > & {
      /**
       * Effective occurrence slot being executed when catch-up skipped expired
       * or coalesced slots ahead of `expectedRunAt`. Defaults to `expectedRunAt`.
       */
      scheduledFor?: Date
      notBeforeMs?: number
      expected?: ScheduledTask
      missedSummary?: ScheduledTask["missedSummary"]
    }
  ): Promise<ScheduledTask | null> {
    return this.transaction("rw", this.tasks, async () => {
      const dbTask = await this.tasks.get(taskId)
      if (!dbTask || dbTask.status !== "active" || !matchesSchedule(dbTask, claim?.expected))
        return null
      const task = safeDeserializeTask(dbTask)
      if (!task?.config) return null
      if (!matchesSlot(dbTask, expectedRunAt, task)) return null
      const maxRuns = task.config.maxRuns
      if (typeof maxRuns === "number" && maxRuns > 0 && dbTask.runCount >= maxRuns) {
        return null
      }
      const now = new Date()
      if (claim?.notBeforeMs !== undefined && now.getTime() < claim.notBeforeMs) return null
      const runCount = dbTask.runCount + 1
      const exhaustedBudget = typeof maxRuns === "number" && maxRuns > 0 && runCount >= maxRuns
      const triggerJson = clearConsumedNextRunOverride(dbTask.trigger, expectedRunAt.toISOString())
      const claimed: DBScheduledTask = {
        ...dbTask,
        trigger: triggerJson,
        ...(claim?.missedSummary && { missedSummary: claim.missedSummary }),
        runCount,
        // Do not expose another slot once this reservation consumes the final
        // budget. The in-flight run finalizes the task as expired.
        nextRunAt: exhaustedBudget ? undefined : nextRunAt?.toISOString(),
        updatedAt: now.toISOString(),
        ...(claim
          ? {
              pendingStarts: withPendingStart(dbTask.pendingStarts, {
                kind: "slot",
                runRevision: claim.runRevision,
                definitionRevision: dbTask.definitionRevision ?? null,
                executionId: claim.executionId,
                scheduledFor: claim.scheduledFor ?? expectedRunAt,
                triggerSource: claim.triggerSource,
                ...(claim.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
                claimedAt: now,
                ...(exhaustedBudget && { nextRunAt }),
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
    status: "active" | "expired" = "active",
    expected?: ScheduledTask,
    expiration?: { receipt: TaskExecution; isCurrent: () => boolean },
    missedSummary?: ScheduledTask["missedSummary"]
  ): Promise<ScheduledTask | null> {
    const db = this.db()
    return this.transaction("rw", [this.tasks, this.executions, db.loops], async () => {
      const row = await this.tasks.get(taskId)
      if (
        !row ||
        row.status !== "active" ||
        !matchesSlot(row, expectedRunAt, expected) ||
        (expiration && expected && row.runCount !== expected.runCount) ||
        !matchesSchedule(row, expected)
      ) {
        return null
      }
      const now = new Date().toISOString()
      const updated: DBScheduledTask = {
        ...row,
        trigger: clearConsumedNextRunOverride(row.trigger, expectedRunAt.toISOString()),
        ...(missedSummary && { missedSummary }),
        status,
        nextRunAt: nextRunAt?.toISOString(),
        updatedAt: now,
        ...(terminalReason ? { lastTerminalReason: terminalReason, lastTerminalAt: now } : {}),
      }
      const taskResult = safeDeserializeTask(updated)
      if (!taskResult || (expiration && !expiration.isCurrent())) return null
      if (taskResult.type === "chat" && status === "expired") {
        const loopProject = await syncIntervalLoop(db, taskId, taskResult)
        if (loopProject && !taskResult.projectId) {
          updated.projectId = loopProject
          updated.workspaceResolved = true
          taskResult.projectId = loopProject
        }
      }
      await this.tasks.put(updated)
      if (expiration) await this.createExecution(expiration.receipt)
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

  async getSystemTaskOwners({ cached = false } = {}): Promise<ReadonlyMap<string, string | null>> {
    const changes = historyFor(this.db())
    if (cached && changes.systemOwners) return changes.systemOwners
    const generation = changes.generation
    const owners = new Map<string, string | null>()
    const rows = await this.tasks.toArray()
    for (const row of rows) {
      if (!row.promotion || isOwnedElsewhere(parseStoredItemOwner(row.owner))) continue
      const promotion = deserializePromotion(row.promotion)
      if (!promotion) continue
      const id = normalizedSystemTaskId(promotion.systemTaskId)
      owners.set(id, owners.has(id) ? null : row.id)
    }
    if (generation === changes.generation) changes.systemOwners = owners
    return owners
  }

  /**
   * Get tasks by status
   */
  async getInactivePromotedTasks(): Promise<ScheduledTask[]> {
    const rows = await this.tasks
      .where("status")
      .anyOf("paused", "expired", "disabled")
      .filter((row) => !!row.promotion)
      .toArray()
    return rows.flatMap((row) => safeDeserializeTask(row) ?? [])
  }

  async getTasksByStatus(status: ScheduledTaskStatus): Promise<ScheduledTask[]> {
    const dbTasks = await this.tasks.where("status").equals(status).toArray()
    return dbTasks.map(safeDeserializeTask).filter((t): t is ScheduledTask => t !== null)
  }

  async setPluginScheduleRegistration(
    registrationId: string,
    tasks: ScheduledTask[] | ScheduleRegistrationUpdate
  ): Promise<void> {
    if (!Array.isArray(tasks)) {
      const ids =
        "publish" in tasks
          ? [...tasks.publish.keys()]
          : "commit" in tasks
            ? tasks.commit
            : tasks.rollback
      if (!ids.length) return
      await this.tasks
        .where("id")
        .anyOf(ids)
        .filter(
          (row) =>
            row.type === "plugin" &&
            row.pluginRegistration?.pending?.some((entry) => entry.id === registrationId) ===
              true &&
            row.createdBySource === "plugin" &&
            !isOwnedElsewhere(parseStoredItemOwner(row.owner))
        )
        .modify((row) => {
          const next = settleScheduleRegistration(
            row.pluginRegistration!,
            registrationId,
            row.id,
            tasks
          )
          if (next) row.pluginRegistration = next
          else delete row.pluginRegistration
        })
      return
    }
    if (!tasks.length) return
    await this.transaction("rw", this.tasks, async () => {
      const rows = await this.tasks.bulkGet(tasks.map((task) => task.id))
      const writes: DBScheduledTask[] = []
      for (const [index, task] of tasks.entries()) {
        const row = rows[index]
        if (
          !row ||
          row.type !== "plugin" ||
          row.createdBySource !== "plugin" ||
          !matchesDefinition(row, task) ||
          task.createdBy?.kind !== "plugin" ||
          row.createdBy !== JSON.stringify(task.createdBy)
        ) {
          throw new Error(`Plugin schedule changed during registration: ${task.id}`)
        }
        const current = row.pluginRegistration
        if (current?.id !== registrationId) {
          const pending = current?.pending ?? []
          const previous = current?.pending ? current.previous : current?.id
          pending.push({ id: registrationId, before: taskPrecondition(task) })
          row.pluginRegistration = { id: registrationId, previous, pending }
          writes.push(row)
        }
      }
      if (writes.length) await this.tasks.bulkPut(writes)
    })
  }

  /**
   * Get tasks by type (any status). Backed by the `type` index.
   */
  async getTasksByType(
    type: ScheduledTaskType,
    options?: { includePluginSuspension?: boolean; includePluginRegistration?: boolean }
  ): Promise<(ScheduledTask & Pick<DBScheduledTask, "pluginSuspension" | "pluginRegistration">)[]> {
    const dbTasks = await this.tasks.where("type").equals(type).toArray()
    return dbTasks.flatMap((row) => {
      const task = safeDeserializeTask(row)
      if (!task) return []
      if (type !== "plugin" || !options) return [task]
      return [
        {
          ...task,
          ...(options.includePluginRegistration &&
            row.pluginRegistration && {
              pluginRegistration: row.pluginRegistration,
            }),
          ...(options.includePluginSuspension &&
            row.pluginSuspension &&
            row.pluginSuspension === task.definitionRevision && {
              pluginSuspension: row.pluginSuspension,
            }),
        },
      ]
    })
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
    const { statuses = [], types = [], tags = [], projectId } = filter
    const search = filter.search?.toLowerCase()
    // Status and type are the indexed columns. The rest is compared on the rows
    // they leave, in one read instead of a cursor, and only what matches is parsed.
    const rows =
      statuses.length > 0 && types.length > 0
        ? this.tasks
            .where("[status+type]")
            .anyOf(statuses.flatMap((status) => types.map((type) => [status, type])))
        : statuses.length > 0
          ? this.tasks.where("status").anyOf(statuses)
          : types.length > 0
            ? this.tasks.where("type").anyOf(types)
            : this.tasks.toCollection()
    const matching = (await rows.toArray()).filter(
      (row) =>
        // A task with no workspace passes every filter: it is unattributed,
        // not foreign, and hiding it would make a schedule that predates the
        // column invisible in every workspace at once.
        (!projectId || !row.projectId || row.projectId === projectId) &&
        (!search ||
          row.name.toLowerCase().includes(search) ||
          (row.description?.toLowerCase().includes(search) ?? false))
    )
    return matching
      .map(safeDeserializeTask)
      .filter((task): task is ScheduledTask => task !== null)
      .filter((task) => tags.length === 0 || tags.some((tag) => task.tags?.includes(tag)))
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

  /** Of these tasks, the ones with a start that has not begun, each with the id it runs under. */
  async getWaitingStarts(taskIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const rows = await this.tasks.bulkGet([...taskIds])
    return new Map(
      rows.flatMap((row) => {
        const start = parsePendingStarts(row?.pendingStarts).find(({ kind }) => kind !== "follow")
        return row && start ? [[row.id, start.executionId] as const] : []
      })
    )
  }

  /**
   * Return the IDs of currently live (`running` or non-queued `pending`)
   * executions of `taskId` in the shared account database.
   *
   * When `maxLiveAgeMs` is provided, rows whose `startedAt` is older than
   * `now - maxLiveAgeMs` are treated as stale/crashed so an abandoned row from
   * a crashed peer instance cannot permanently DoS `overlapPolicy: "skip"` (R-13).
   */
  async listLiveTaskExecutionIds(taskId: string, maxLiveAgeMs?: number): Promise<string[]> {
    const rows = await this.liveExecutions(taskId, maxLiveAgeMs)
    return rows.map((row) => row.id)
  }

  async getReplacementTargets(
    task: ScheduledTask,
    maxLiveAgeMs: number,
    expectedNextRunAt?: string | null
  ) {
    return this.readTaskHistory(async () => {
      const row = await this.tasks.get(task.id)
      if (!row || !matchesDefinition(row, task, expectedNextRunAt)) return null
      const active = await this.liveExecutions(undefined, maxLiveAgeMs)
      const live = active.filter((run) => run.taskId === task.id)
      return {
        ...storedRunProgress(row),
        otherOccupied: active.filter((run) => run.taskId !== task.id && !run.parked).length,
        pendingCharges: live.filter(
          (run) =>
            run.dispatch === "starting" && startBudget({ task }, run.triggerSource, 0) === "reserve"
        ).length,
        targets: new Map(live.map((run) => [run.id, run.admissionId])),
      }
    })
  }

  private async liveExecutions(taskId?: string, maxLiveAgeMs?: number) {
    const now = Date.now()
    const states = ["running", "pending", "draining"]
    const candidates =
      taskId === undefined
        ? this.executions.where("status").anyOf(states)
        : this.executions.where("[taskId+status]").anyOf(states.map((status) => [taskId, status]))
    const rows = await candidates.filter((row) => row.dispatch !== "queued").toArray()
    const owners = await expiredPeerOwners(rows, now)
    return rows.filter((row) => {
      if (row.leaseUntil !== undefined) return leaseActive(row, now, owners)
      return !maxLiveAgeMs || maxLiveAgeMs <= 0 || Date.parse(row.startedAt) >= now - maxLiveAgeMs
    })
  }

  async refreshAdmission(
    executionId: string,
    admissionId: string,
    parked?: boolean
  ): Promise<void> {
    await this.transaction("rw", this.executions, async () => {
      const row = await this.executions.get(executionId)
      if (row?.admissionId !== admissionId || row.leaseUntil === undefined) return
      await this.executions.update(executionId, {
        leaseUntil: Date.now() + EXECUTION_LEASE_MS,
        ...(parked !== undefined && { parked }),
      })
    })
  }

  private async finishDraining(
    row: DBTaskExecution,
    scriptOutput?: TaskExecution["output"]
  ): Promise<void> {
    if (row.drainingStatus === "deleted") {
      await this.executions.delete(row.id)
      return
    }
    await this.executions.update(row.id, {
      status: row.drainingStatus,
      drainingStatus: undefined,
      leaseUntil: undefined,
      parked: undefined,
      ...(scriptOutput && { output: JSON.stringify(scriptOutput) }),
    })
    if (row.taskType === "workflow") {
      const task = await this.tasks.get(row.taskId)
      if (task?.pendingStarts) {
        const pendingStarts = withoutPendingStarts(
          task.pendingStarts,
          (entry) =>
            entry.kind === "follow" &&
            entry.drainingStatus === row.drainingStatus &&
            entry.executionId === row.id &&
            matchesRunRevision(row.runRevision, entry.runRevision) &&
            entry.startedAt.toISOString() === row.startedAt
        )
        if (pendingStarts !== task.pendingStarts)
          await this.tasks.update(row.taskId, { pendingStarts })
      }
    }
    if (!scriptOutput) return
    const task = await this.tasks.get(row.taskId)
    const receipts = parseRunReceipts(task?.recentRunReceipts)
    const receipt = receipts.find((candidate) => candidate.id === row.id)
    if (!receipt) return
    receipt.output = scriptExitStatus(scriptOutput)
    await this.tasks.update(row.taskId, { recentRunReceipts: JSON.stringify(receipts) })
  }

  async releaseDrainingExecution(
    executionId: string,
    admissionId: string,
    scriptOutput?: TaskExecution["output"]
  ): Promise<void> {
    await this.transaction("rw", [this.tasks, this.executions], async () => {
      const row = await this.executions.get(executionId)
      if (row?.admissionId !== admissionId || !row.drainingStatus) return
      await this.finishDraining(row, scriptOutput)
    })
  }

  /**
   * Like `createExecution`, but atomically refuses to insert a live start when
   * another live (`running` or non-queued `pending`) execution already exists
   * for the same task in this shared account database.
   */
  async createExclusiveExecution(
    execution: TaskExecution,
    options?: ExecutionWriteOptions
  ): Promise<void> {
    return this.createExecution(execution, { ...options, disallowOverlap: true })
  }

  private async matchesBackfill(taskId: string, expected: BackfillCandidate): Promise<boolean> {
    const [latest] = await this.backfillCandidates(taskId, [expected.scheduledFor])
    return (
      !!latest &&
      latest.status !== "running" &&
      latest.status === expected.status &&
      latest.latestExecutionId === expected.latestExecutionId
    )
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
  async createExecution(execution: TaskExecution, options?: ExecutionWriteOptions): Promise<void> {
    const admission = options?.admission
    const isLive = execution.status === "running" || execution.status === "pending"
    const preDispatch = options?.preDispatch === true && isLive
    await this.transaction("rw", this.executionWriteTables(execution), async () => {
      const existing = await this.executions.get(execution.id)
      if (existing && existing.dispatch !== "queued" && existing.dispatch !== "starting") {
        // What a plain insert of a taken key raises.
        throw Object.assign(new Error(`Execution ${execution.id} already exists`), {
          name: "ConstraintError",
        })
      }
      const task = await this.tasks.get(execution.taskId)
      if (existing && existing.taskId !== execution.taskId)
        throw new Error("Execution id belongs to another task")
      const processOwner = options?.expectedProcessOwner
      if (
        !ownsPendingStart(task, existing, execution, admission?.requiresPending) ||
        (options?.expectedTask && (!task || !matchesStoredTask(task, options.expectedTask))) ||
        (processOwner &&
          (!task ||
            task.id !== processOwner.id ||
            task.createdAt !== processOwner.createdAt.toISOString() ||
            task.processRevision !== processOwner.processRevision))
      ) {
        throw Object.assign(new Error("The run no longer belongs to this task"), {
          name: "SchedulerStartWithdrawn",
        })
      }
      if (admission) {
        const refusal = task ? admissionRefusal(task, admission, execution) : "withdrawn"
        if (
          refusal ||
          (existing?.dispatch === "starting" && existing.admissionId && !admission.recovering)
        ) {
          throw Object.assign(new Error("The start no longer belongs to this scheduler"), {
            name:
              refusal === "manual-review-changed"
                ? "SchedulerManualReviewChanged"
                : "SchedulerStartWithdrawn",
          })
        }
      }
      if (
        admission?.backfill &&
        !(await this.matchesBackfill(execution.taskId, admission.backfill))
      ) {
        throw Object.assign(new Error("The backfill slot changed"), {
          name: "BackfillSlotChanged",
        })
      }
      if (isLive && (options?.disallowOverlap || admission)) {
        const pending =
          options?.disallowOverlap && task?.pendingStarts
            ? parsePendingStarts(task.pendingStarts)
            : []
        if (pending.length && execution.triggerSource !== "retry") {
          const retry = pending.find((start) => start.kind === "retry")
          if (retry)
            throw new SchedulerOverlapConflictError(execution.taskId, retry.executionId, "retry")
          const policy = admission?.task.config.overlapPolicy
          if (policy === "queue-all" || policy === "queue-one") {
            const head = pending.find(
              (start) => start.kind === "queued" || start.executionId === execution.id
            )
            if (head && head.executionId !== execution.id)
              throw new SchedulerOverlapConflictError(execution.taskId, head.executionId)
          }
        }
        const live = (
          await this.liveExecutions(admission ? undefined : execution.taskId, options?.maxLiveAgeMs)
        ).filter((row) => row.id !== execution.id)
        const conflicting = live.find(
          (row) =>
            row.taskId === execution.taskId &&
            (options?.disallowOverlap || row.drainingStatus === "deleted")
        )
        if (conflicting) throw new SchedulerOverlapConflictError(execution.taskId, conflicting.id)
        const followed = pendingFollow(pending, execution.id)
        if (followed)
          throw new SchedulerOverlapConflictError(execution.taskId, followed.executionId)
        if (admission && live.filter((row) => !row.parked).length >= admission.limit) {
          throw new SchedulerOverlapConflictError(execution.taskId, live[0].id, "capacity")
        }
      }
      if (admission?.isCurrent && !admission.isCurrent()) {
        throw Object.assign(new Error("Timing authority changed before admission"), {
          name: "SchedulerStartWithdrawn",
        })
      }
      const serialized = serializeExecution(execution)
      await this.executions.put({
        ...serialized,
        ...(preDispatch && {
          dispatch: "starting" as const,
          startNotificationClaimed: existing?.startNotificationClaimed,
        }),
        ...(admission && {
          admissionId: admission.id,
          leaseUntil: Date.now() + EXECUTION_LEASE_MS,
        }),
      })
      if (task) {
        await linkQueuedDelivery(this.db(), execution)
        const patch: Partial<DBScheduledTask> = {
          recentRunReceipts: upsertRunReceipt(task.recentRunReceipts, execution, { preDispatch }),
        }
        if (preDispatch && task.pendingStarts) {
          const starts = parsePendingStarts(task.pendingStarts)
          if (starts.some((start) => bindPendingRevision(start, execution)))
            patch.pendingStarts = serializePendingStarts(starts)
        } else if (task.pendingStarts) {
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
   * Record what a person decided about the work of a run that waits for it.
   * The run, or `null` when it does not wait: already decided, or not there.
   */
  async settleAcceptance(
    executionId: string,
    acceptance: "accepted" | "rejected"
  ): Promise<TaskExecution | null> {
    return this.transaction("rw", [this.tasks, this.executions], async () => {
      const row = await this.executions.get(executionId)
      const task =
        (row && (await this.tasks.get(row.taskId))) ??
        (await this.tasks
          .filter((candidate) =>
            parseRunReceipts(candidate.recentRunReceipts).some(({ id }) => id === executionId)
          )
          .first())
      const receipts = parseRunReceipts(task?.recentRunReceipts)
      const receipt = receipts.find(({ id }) => id === executionId)
      if ((row?.acceptance ?? receipt?.acceptance) !== "pending") return null
      // A goal that waits for a person has not reached its end, so its run is
      // kept as unfinished until they accept it.
      const decided =
        acceptance === "accepted"
          ? { acceptance, status: "completed" as const, terminalReason: "completed" as const }
          : { acceptance }
      const cleared = acceptance === "accepted" ? { error: undefined } : {}
      if (row) await this.executions.update(executionId, { ...decided, ...cleared })
      if (task && receipt) {
        Object.assign(receipt, decided, cleared)
        await this.tasks.update(task.id, {
          recentRunReceipts: JSON.stringify(receipts),
          // The task says how its last run ended, and that is no longer a question.
          ...(acceptance === "accepted" && receipts.at(-1) === receipt
            ? { lastTerminalReason: "completed" }
            : {}),
        })
      }
      const settled = row
        ? deserializeExecution({ ...row, ...decided, ...cleared })
        : task && receipt && materializeReceipt(task, receipt)
      return settled || null
    })
  }

  /** The runs whose result waits for a person, as far as each task remembers its runs. */
  async listRunsAwaitingAcceptance(): Promise<string[]> {
    const tasks = await this.tasks.toArray()
    return tasks.flatMap((task) =>
      parseRunReceipts(task.recentRunReceipts)
        .filter(({ acceptance }) => acceptance === "pending")
        .map(({ id }) => id)
    )
  }

  private async freshDependencyBatch(
    task: DBScheduledTask,
    ids: string[]
  ): Promise<Record<string, string> | null> {
    const parents = await this.tasks.bulkGet(ids)
    const entries: [string, string][] = []
    for (const parent of parents) {
      if (!parent) return null
      const latest = parseRunReceipts(parent.recentRunReceipts).at(-1)
      if (
        latest?.status !== "completed" ||
        (latest.acceptance && latest.acceptance !== "accepted") ||
        latest.monitorRevision !== parent.monitorRevision ||
        task.consumedDependencies?.[parent.id] === latest.id
      )
        return null
      entries.push([parent.id, latest.id])
    }
    return Object.fromEntries(entries)
  }

  async hasFreshDependencies(task: ScheduledTask): Promise<boolean> {
    const ids = task.trigger.dependsOn
    if (!ids?.length) return true
    const row = await this.tasks.get(task.id)
    return Boolean(row && (await this.freshDependencyBatch(row, ids)))
  }

  private async writeDispatch(
    task: DBScheduledTask | undefined,
    execution: TaskExecution,
    admission: ExecutionStart | undefined,
    {
      skipped,
      reserve,
      manualAdmissionId,
      consumed,
    }: {
      skipped?: BlockedStartReason
      reserve?: boolean
      manualAdmissionId?: string
      consumed?: Record<string, string> | null
    }
  ): Promise<TaskExecution> {
    const now = new Date()
    const slot = execution.scheduledFor
    const expired = skipped === "catchup-window-expired"
    const conditional = isConditionSkip(skipped)
    // A blocked parent join is an attempt. The same root can become eligible
    // when the final parent commits, so only a dispatched run keeps that ID,
    // or one whose conditions were asked: that root has had its answer.
    const id = skipped && !conditional && admission?.causal ? nanoid() : execution.id
    const receipt: TaskExecution = skipped
      ? {
          ...execution,
          id,
          ...(execution.originExecutionId === execution.id && { originExecutionId: id }),
          status: "skipped",
          terminalReason: skipped,
          completedAt: now,
        }
      : execution
    if (skipped) {
      if (id !== execution.id) await this.executions.delete(execution.id)
      await this.executions.put(serializeExecution(receipt))
    } else {
      await this.executions.update(execution.id, {
        ...serializeExecution(receipt),
        dispatch: undefined,
      })
    }
    if (task) {
      await linkQueuedDelivery(this.db(), receipt)
      const patch: Partial<DBScheduledTask> = {
        recentRunReceipts: upsertRunReceipt(task.recentRunReceipts, receipt, {
          replaces: execution.id,
        }),
      }
      const summary = task.missedSummary
      if (
        slot &&
        execution.triggerSource === "catch-up" &&
        (!skipped || expired) &&
        summary &&
        slot.getTime() >= (summary.startAt ?? 0) &&
        slot.getTime() <= (summary.endAt ?? summary.at)
      ) {
        patch.missedSummary = {
          ...summary,
          at: now.getTime(),
          skippedCount: Math.max(0, summary.skippedCount - 1),
          ...(expired
            ? {
                expiredCount: summary.expiredCount + 1,
                reason: "catchup-window-expired" as const,
              }
            : { replayedCount: summary.replayedCount + 1 }),
        }
      }
      if (skipped && admission?.reserved) {
        const claim = parsePendingStarts(task.pendingStarts).find(
          (start) => start.executionId === execution.id
        )
        if (claim?.kind === "slot") {
          patch.runCount = task.runCount - 1
          if (!task.nextRunAt && claim.nextRunAt) patch.nextRunAt = claim.nextRunAt.toISOString()
        }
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
      if (reserve && !skipped) {
        patch.runCount = task.runCount + 1
        if (manualAdmissionId)
          patch.pendingManualCharges = [...(task.pendingManualCharges ?? []), manualAdmissionId]
      }
      if (consumed && (!skipped || conditional)) patch.consumedDependencies = consumed
      await this.tasks.update(execution.taskId, patch)
    }
    return receipt
  }

  async skipBlockedStart(
    execution: TaskExecution,
    admission: ExecutionStart,
    reason: BlockedStartReason
  ): Promise<TaskExecution | undefined> {
    const ids = automaticDependencies(admission.task, execution)
    if (reason === "dependencies-unmet" && !ids?.length) return
    return this.transaction("rw", this.executionWriteTables(execution), async () => {
      const task = await this.tasks.get(execution.taskId)
      if (
        reason === "dependencies-unmet" &&
        task &&
        ids &&
        (await this.freshDependencyBatch(task, ids))
      )
        return
      if (
        admission.backfill &&
        !(await this.matchesBackfill(execution.taskId, admission.backfill))
      ) {
        return { ...execution, terminalReason: "backfill-slot-changed" }
      }
      const existing = await this.executions.get(execution.id)
      if (
        !task ||
        admissionRefusal(task, admission, execution) ||
        (existing && existing.taskId !== execution.taskId) ||
        !ownsPendingStart(task, existing, execution, admission.requiresPending) ||
        (admission.isCurrent && !admission.isCurrent())
      ) {
        throw Object.assign(new Error("The run no longer belongs to this task"), {
          name: "SchedulerStartWithdrawn",
        })
      }
      if (existing && existing.dispatch !== "queued") return deserializeExecution(existing)
      const consumed =
        isConditionSkip(reason) && ids?.length
          ? await this.freshDependencyBatch(task, ids)
          : undefined
      return this.writeDispatch(task, execution, admission, { skipped: reason, consumed })
    })
  }

  private async requeueUndispatchedExecution(executionId: string): Promise<void> {
    await this.executions.update(executionId, {
      status: "pending",
      dispatch: "queued",
      ...releasedAdmission,
    })
  }

  async confirmManualStart(
    executionId: string,
    admission: ExecutionAdmission,
    phase: "announce" | "invoke"
  ): Promise<boolean> {
    const mode = phase === "invoke" ? "rw" : "r"
    return this.transaction(mode, [this.tasks, this.executions], async () => {
      const [task, run] = await Promise.all([
        this.tasks.get(admission.task.id),
        this.executions.get(executionId),
      ])
      if (
        !task ||
        !matchesDefinition(task, admission.task) ||
        run?.taskId !== task.id ||
        run.admissionId !== admission.id ||
        run.status !== "running" ||
        (admission.isCurrent && !admission.isCurrent())
      )
        return false
      if (phase === "invoke") {
        if (!task.pendingManualCharges?.includes(admission.id)) return false
        await this.tasks.update(task.id, {
          pendingManualCharges: withoutManualCharge(task.pendingManualCharges, admission.id),
        })
      }
      return true
    })
  }

  async claimStartNotification(
    executionId: string,
    admission: ExecutionAdmission
  ): Promise<boolean> {
    return this.transaction("rw", [this.tasks, this.executions], async () => {
      const row = await this.executions.get(executionId)
      if (
        row?.dispatch !== "starting" ||
        row.admissionId !== admission.id ||
        row.startNotificationClaimed
      )
        return false
      const task = await this.tasks.get(row.taskId)
      if (
        !task ||
        !matchesDefinition(
          task,
          admission.task,
          admission.expectedNextRunAt,
          admission.expectedManualException
        ) ||
        startBudget(admission, row.triggerSource, task.runCount) === "exhausted" ||
        startPastDeadline(admission.task, row.triggerSource, admission.deadlineAt) ||
        (admission.isCurrent && !admission.isCurrent()) ||
        admission.shouldDefer?.()
      )
        return false
      await this.executions.update(executionId, { startNotificationClaimed: true })
      return true
    })
  }

  /**
   * Commit the point of no return immediately before invoking a task's
   * executor: clears `dispatch: "starting"` on the execution row, marks its
   * compact receipt as dispatched, and removes the matching `pendingStarts`
   * entry on the task row in one transaction (#12).
   */
  async markExecutionDispatched(
    execution: TaskExecution,
    admission?: ExecutionAdmission
  ): Promise<
    | "dispatched"
    | "deferred"
    | "reserved"
    | "superseded"
    | "withdrawn"
    | "manual-review-changed"
    | "exhausted"
    | { blocked: TaskExecution }
  > {
    return this.transaction("rw", this.executionWriteTables(execution), async () => {
      const existing = await this.executions.get(execution.id)
      if (
        !existing ||
        existing.taskId !== execution.taskId ||
        existing.dispatch !== "starting" ||
        existing.admissionId !== admission?.id ||
        existing.runRevision !== execution.runRevision
      )
        return "superseded"
      const task = await this.tasks.get(execution.taskId)
      if (!ownsPendingStart(task, existing, execution)) return "withdrawn"
      if (admission) {
        if (!task) return "withdrawn"
        const refusal = admissionRefusal(task, admission, execution)
        if (refusal) return refusal
      }
      const budget =
        task && admission
          ? startBudget(admission, execution.triggerSource, task.runCount)
          : "uncharged"
      if (budget === "exhausted") return "exhausted"
      const deps = admission && automaticDependencies(admission.task, execution)
      const consumed =
        task && deps?.length ? await this.freshDependencyBatch(task, deps) : undefined
      const expired = admission && isExpiredScheduledStart(admission.task, execution, new Date())
      const skipped = expired
        ? "catchup-window-expired"
        : consumed === null
          ? "dependencies-unmet"
          : undefined
      if (admission?.isCurrent && !admission.isCurrent()) return "superseded"
      if (admission?.shouldDefer?.()) {
        const resumable = parsePendingStarts(task?.pendingStarts).some(
          (start) => start.executionId === execution.id && start.kind !== "follow"
        )
        if (!resumable) return "withdrawn"
        await this.requeueUndispatchedExecution(execution.id)
        return "deferred"
      }
      if (task) syncQueuedDelivery(execution, existing, task)
      const receipt = await this.writeDispatch(task, execution, admission, {
        skipped,
        reserve: budget === "reserve",
        manualAdmissionId: isManualTrigger(execution.triggerSource) ? admission?.id : undefined,
        consumed,
      })
      if (skipped) return { blocked: receipt }
      return budget === "reserve" ? "reserved" : "dispatched"
    })
  }

  async checkpointExecution(
    execution: TaskExecution,
    output: Record<string, unknown>
  ): Promise<boolean> {
    return this.transaction("rw", [this.tasks, this.executions], async () => {
      const current = await this.executions.get(execution.id)
      if (
        current?.status !== "running" ||
        current.dispatch ||
        !matchesExecution(current, execution)
      ) {
        return false
      }
      const task = await this.tasks.get(current.taskId)
      if (!task) return false
      syncQueuedDelivery(execution, current, task)
      await this.executions.update(execution.id, { output: JSON.stringify(output) })
      await this.tasks.update(current.taskId, {
        recentRunReceipts: upsertRunReceipt(task.recentRunReceipts, { ...execution, output }),
      })
      return true
    })
  }

  /**
   * Whether `executionId` has already crossed the executor-dispatch boundary
   * (or settled into a terminal status). Pre-start placeholders (`"queued"` or
   * `"starting"` / `preDispatch: true`) return `false` so boot recovery can
   * still execute a claimed slot or retry after a pre-dispatch crash (#12).
   */
  async hasDispatchedExecution(executionId: string, taskId: string): Promise<boolean> {
    const row = await this.executions.get(executionId)
    if (row)
      return row.taskId === taskId && row.dispatch !== "queued" && row.dispatch !== "starting"
    const task = await this.tasks.get(taskId)
    const receipt = parseRunReceipts(task?.recentRunReceipts).find(
      (entry) => entry.id === executionId
    )
    return !!receipt && !receipt.preDispatch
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
  async recordBufferedStart(
    execution: TaskExecution,
    pending?: PendingQueuedStart,
    expected?: ScheduledTask,
    { decide, expectedNextRunAt, expectedManualException }: BufferedStartOptions = {}
  ): Promise<TaskExecution[] | null> {
    return this.transaction("rw", [this.tasks, this.executions], async () => {
      const task = await this.tasks.get(execution.taskId)
      if (!task) return null
      if (!pending && !ownsReservedSlot(task, execution)) return null
      const existing = await this.executions.get(execution.id)
      if (!ownsPendingStart(task, existing, execution)) return null
      if (existing)
        return existing.taskId === execution.taskId && existing.dispatch === "queued" ? [] : null
      const skipped = decide ? decide(await this.waitingStarts(task, execution.id)) : []
      if (
        expected &&
        !matchesDefinition(task, expected, expectedNextRunAt, expectedManualException)
      )
        return null
      for (const receipt of skipped) await this.createExecution(receipt)
      if (skipped.some((row) => row.id === execution.id)) return skipped
      await this.executions.add({ ...serializeExecution(execution), dispatch: "queued" })
      if (pending) {
        const current = skipped.length ? await this.tasks.get(task.id) : task
        await this.tasks.update(execution.taskId, {
          pendingStarts: withPendingStart(current!.pendingStarts, pending),
        })
      }
      return skipped
    })
  }

  private async waitingStarts(task: DBScheduledTask, incomingId: string): Promise<TaskExecution[]> {
    const waiting = (await this.queuedExecutions(task.id)).map(deserializeExecution)
    const pending = parsePendingStarts(task.pendingStarts).filter(
      (start) => start.kind === "queued" && start.executionId !== incomingId
    )
    if (!pending.length) return waiting
    const rows = await this.executions.bulkGet(pending.map((start) => start.executionId))
    pending.forEach((start, index) => {
      if (!rows[index]) waiting.push(materializePendingStart(task, start))
    })
    return waiting
  }

  private queuedExecutions(taskId: string) {
    return this.executions
      .where("[taskId+status]")
      .equals([taskId, "pending"])
      .filter((row) => row.dispatch === "queued" && row.triggerSource !== "retry")
      .toArray()
  }

  private async withdrawStarts(
    stored: DBScheduledTask,
    updated: ScheduledTask,
    changes: Partial<DBScheduledTask>
  ): Promise<void> {
    const pending = parsePendingStarts(stored.pendingStarts)
    const withdrawn = new Map<string, TaskExecution>()
    const terminalReason = withdrawnStartReason(updated)
    const now = new Date()
    for (const start of pending) {
      if (start.kind === "follow" || start.kind === "slot") continue
      withdrawn.set(start.executionId, materializePendingStart(stored, start))
    }
    const queued = await this.queuedExecutions(stored.id)
    for (const row of queued) {
      if (!withdrawn.has(row.id)) withdrawn.set(row.id, deserializeExecution(row))
    }
    if (!withdrawn.size) return
    const rows = await this.executions.bulkGet([...withdrawn.keys()])
    const cancelled: DBTaskExecution[] = []
    let receipts = stored.recentRunReceipts
    let index = 0
    for (const start of withdrawn.values()) {
      const row = rows[index++]
      if (row && (!row.dispatch || row.taskId !== stored.id)) continue
      const receipt: TaskExecution = {
        ...start,
        startedAt: now,
        completedAt: now,
        duration: 0,
        status: "cancelled",
        terminalReason,
      }
      cancelled.push(serializeExecution(receipt))
      receipts = upsertRunReceipt(receipts, receipt)
    }
    if (cancelled.length) await this.executions.bulkPut(cancelled)
    changes.recentRunReceipts = receipts
    changes.pendingStarts = withoutPendingStarts(stored.pendingStarts, (start) =>
      withdrawn.has(start.executionId)
    )
  }

  private async enqueueRetry(task: DBScheduledTask, retry: PendingRetry) {
    const execution = materializePendingStart(task, retry)
    execution.startedAt = new Date()
    await this.executions.add({ ...serializeExecution(execution), dispatch: "queued" })
  }

  async addPendingStart(
    taskId: string,
    start: PendingStart,
    source?: { execution: TaskExecution; admissionId: string }
  ): Promise<void> {
    await this.transaction("rw", [this.tasks, this.executions], async () => {
      const row = await this.tasks.get(taskId)
      const priorId =
        source?.execution.id ?? (start.kind === "follow" ? start.executionId : undefined)
      const prior = priorId ? await this.executions.get(priorId) : undefined
      if (
        !row ||
        (start.kind === "retry" && !canScheduleRetry(row, start)) ||
        (source &&
          (!prior ||
            prior.admissionId !== source.admissionId ||
            !matchesExecution(prior, source.execution))) ||
        (start.kind === "follow" &&
          (prior?.status !== "running" ||
            prior.dispatch ||
            prior.taskId !== taskId ||
            prior.id !== start.executionId ||
            prior.startedAt !== start.startedAt.toISOString() ||
            prior.runRevision !== start.runRevision ||
            (!source && prior.admissionId !== undefined)))
      ) {
        throw Object.assign(new Error("The start no longer belongs to this scheduler"), {
          name: "SchedulerStartWithdrawn",
        })
      }
      if (start.kind === "retry") await this.enqueueRetry(row, start)
      await this.tasks.update(taskId, { pendingStarts: withPendingStart(row.pendingStarts, start) })
    })
  }

  async settlePendingStart(
    task: ScheduledTask,
    receipt: TaskExecution,
    target:
      | { kind: "queued" }
      | {
          kind: "slot"
          definitionRevision: string | null
          current: () => boolean
          release?: boolean
        }
  ): Promise<boolean> {
    return this.transaction("rw", this.executionWriteTables(receipt), async () => {
      const stored = await this.tasks.get(task.id)
      if (!stored || !matchesStoredTask(stored, task)) return false
      const row = await this.executions.get(receipt.id)
      if (target.kind === "slot") {
        if (
          row ||
          !target.current() ||
          !parsePendingStarts(stored.pendingStarts).some(
            (entry) =>
              entry.kind === "slot" &&
              entry.executionId === receipt.id &&
              entry.runRevision === receipt.runRevision &&
              entry.definitionRevision === target.definitionRevision &&
              entry.scheduledFor.getTime() === receipt.scheduledFor?.getTime() &&
              entry.triggerSource === receipt.triggerSource
          )
        )
          return false
        if (target.release) {
          await this.tasks.update(task.id, {
            runCount: stored.runCount - 1,
            pendingStarts: withoutPendingStarts(
              stored.pendingStarts,
              (start) => start.executionId === receipt.id
            ),
          })
          return true
        }
      } else if (row) {
        if (
          row.taskId !== task.id ||
          row.dispatch !== "queued" ||
          row.runRevision !== receipt.runRevision
        )
          return false
      } else if (
        !parsePendingStarts(stored.pendingStarts).some(
          (entry) =>
            entry.kind === "queued" &&
            entry.executionId === receipt.id &&
            entry.runRevision === receipt.runRevision
        )
      )
        return false
      await this.createExecution(receipt, { expectedTask: task })
      return true
    })
  }

  async cancelPendingRetry(
    taskId: string,
    executionId: string,
    reason: "user-cancelled" | "ended" = "user-cancelled",
    expectedRunRevision?: string | null
  ): Promise<TaskExecution | null> {
    return this.transaction("rw", [this.tasks, this.executions], async () => {
      const task = await this.tasks.get(taskId)
      if (!task) return null
      const retry = parsePendingStarts(task.pendingStarts).find(
        (start) => start.kind === "retry" && start.executionId === executionId
      )
      if (retry?.kind !== "retry" || !matchesRunRevision(retry.runRevision, expectedRunRevision))
        return null
      const current = await this.executions.get(executionId)
      if (
        current &&
        (!current.dispatch ||
          current.taskId !== taskId ||
          current.runRevision !== retry.runRevision)
      )
        return null
      const now = new Date()
      const cancelled: TaskExecution = {
        ...materializePendingStart(task, retry),
        startedAt: now,
        completedAt: now,
        status: "cancelled",
        duration: 0,
        terminalReason: reason,
      }
      await this.createExecution(cancelled)
      return cancelled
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
  async listTasksWithPendingStarts(
    taskId?: string
  ): Promise<Array<{ task: ScheduledTask; pending: PendingStart[] }>> {
    const rows =
      taskId === undefined
        ? await this.tasks.filter((row) => Boolean(row.pendingStarts)).toArray()
        : await this.tasks.where("id").equals(taskId).toArray()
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
    options?: {
      preDispatch?: boolean
      admissionId?: string
      draining?: boolean
      followOnDrain?: PendingFollowedRun
      resume?: { runId: string; id: string; isCurrent: () => boolean }
    }
  ): Promise<boolean> {
    const isLive = execution.status === "running" || execution.status === "pending"
    const preDispatch = options?.preDispatch === true && isLive
    return this.transaction("rw", this.executionWriteTables(execution), async () => {
      const current = await this.executions.get(execution.id)
      if (options?.admissionId && current?.admissionId !== options.admissionId) return false
      if (current && !matchesExecution(current, execution)) return false
      if (isLive && current && current.status !== "running" && current.status !== "pending")
        return false
      const task = await this.tasks.get(execution.taskId)
      if (!task) return false
      const resume = options?.resume
      if (resume) {
        if (
          !parsePendingStarts(task.pendingStarts).some(
            (start) =>
              start.kind === "follow" &&
              start.drainingStatus === (options?.draining ? execution.status : undefined) &&
              matchesFollow(start, execution, resume.runId)
          )
        )
          return false
        if (current?.admissionId) {
          const now = Date.now()
          if (leaseActive(current, now, await expiredPeerOwners([current], now))) return false
        }
        if (!resume.isCurrent()) return false
      } else if (!current) return false
      syncQueuedDelivery(execution, current, task)
      const serialized = serializeExecutionUpdate(execution, current, options?.draining)
      if (resume) {
        serialized.admissionId = resume.id
        serialized.leaseUntil = Date.now() + EXECUTION_LEASE_MS
        serialized.parked = undefined
      } else if (preDispatch) {
        serialized.startNotificationClaimed = current?.startNotificationClaimed
      }
      await this.executions.put(preDispatch ? { ...serialized, dispatch: "starting" } : serialized)
      await linkQueuedDelivery(this.db(), execution)
      const patch: Partial<DBScheduledTask> = {
        recentRunReceipts: upsertRunReceipt(task.recentRunReceipts, execution, { preDispatch }),
      }
      if (!isLive && (task.pendingStarts || options?.followOnDrain)) {
        const remaining = pendingAfterSettlement(
          task.pendingStarts,
          execution,
          options?.draining,
          options?.followOnDrain
        )
        if (remaining !== task.pendingStarts) patch.pendingStarts = remaining
      }
      await this.tasks.update(execution.taskId, patch)
      return true
    })
  }

  private executionWriteTables(execution: TaskExecution) {
    return [
      this.tasks,
      this.executions,
      ...(queuedJobIds(execution.delivery).length ? [this.db().outboundQueue] : []),
    ]
  }

  async resolveExecutionDeliveries(runs: TaskExecution[]): Promise<TaskExecution[]> {
    const ids = new Set<string>()
    const queued: number[] = []
    for (let index = 0; index < runs.length; index++) {
      const delivery = runs[index].delivery
      if (!delivery) continue
      const keys = queuedJobIds(delivery)
      if (keys.length) queued.push(index)
      for (const id of keys) ids.add(id)
    }
    if (!ids.size) return runs
    const { readOutboundDeliveryJobs } = await import("@/lib/db/outbound-jobs")
    const jobs = await readOutboundDeliveryJobs([...ids], this.db())
    let result = runs
    for (const index of queued) {
      const run = runs[index]
      const summary = settledDelivery(run.delivery!, jobs)
      if (summary.channels.every((channel, i) => channel === run.delivery!.channels[i])) continue
      if (result === runs) result = runs.slice()
      result[index] = { ...run, delivery: summary }
    }
    return result
  }

  async readDeliverySnapshot(
    delivery: TaskExecutionDeliverySummary
  ): Promise<TaskExecutionDeliverySummary>
  async readDeliverySnapshot(
    run: Pick<TaskExecution, "taskId" | "id">
  ): Promise<{ task: ScheduledTask; execution: TaskExecution } | null>
  async readDeliverySnapshot(
    source: TaskExecutionDeliverySummary | Pick<TaskExecution, "taskId" | "id">
  ) {
    const { readOutboundDeliveryJobs } = await import("@/lib/db/outbound-jobs")
    const db = this.db()
    const resolve = async (delivery: TaskExecutionDeliverySummary) => {
      const ids = queuedJobIds(delivery)
      return ids.length
        ? settledDelivery(delivery, await readOutboundDeliveryJobs(ids, db))
        : delivery
    }
    if ("channels" in source) return resolve(source)
    return db.transaction(
      "r",
      [db.scheduledTasks, db.scheduledTaskRuns, db.outboundQueue],
      async () => {
        const [task, execution] = await Promise.all([
          this.getTask(source.taskId),
          this.getExecution(source.id, { expectedTaskId: source.taskId }),
        ])
        if (!task || !execution) return null
        if (execution.delivery) execution.delivery = await resolve(execution.delivery)
        return { task, execution }
      }
    )
  }

  async commitNotificationDelivery(
    expectedTask: ScheduledTask,
    expectedRun: TaskExecution,
    attempt: TaskExecutionDeliverySummary,
    logAttempt: (outcome: TaskExecutionDeliverySummary) => TaskExecutionLog
  ) {
    const { readOutboundDeliveryJobs } = await import("@/lib/db/outbound-jobs")
    const db = this.db()
    return db.transaction(
      "rw",
      [db.scheduledTasks, db.scheduledTaskRuns, db.outboundQueue],
      async () => {
        let attemptDelivery = attempt
        const execution = await amendDelivery(
          db,
          { taskId: expectedTask.id, executionId: expectedRun.id },
          async ({ run: stored, task }) => {
            const run =
              "taskId" in stored
                ? safeDeserializeExecution(stored)
                : materializeReceipt(task, stored)
            if (
              !run ||
              task.type !== expectedTask.type ||
              task.createdAt !== expectedTask.createdAt.toISOString() ||
              run.status !== expectedRun.status ||
              run.runRevision !== expectedRun.runRevision ||
              run.startedAt.getTime() !== expectedRun.startedAt.getTime() ||
              run.delivery?.resendCount !== expectedRun.delivery?.resendCount
            )
              return null
            const jobs = await readOutboundDeliveryJobs(
              [...new Set([...queuedJobIds(run.delivery), ...queuedJobIds(attempt)])],
              db
            )
            const prior = run.delivery && settledDelivery(run.delivery, jobs)
            attemptDelivery = settledDelivery(
              reconcileQueuedChannels(attempt, prior, expectedRun.delivery),
              jobs
            )
            return {
              ...run,
              delivery: mergeDeliverySummary(prior, attemptDelivery, true, expectedRun.delivery),
              logs: [...run.logs, logAttempt(attemptDelivery)],
            }
          }
        )
        return execution?.delivery
          ? { execution, delivery: execution.delivery, attemptDelivery }
          : null
      }
    )
  }

  /**
   * Record how an execution that follows a run ended, together with the retry
   * that takes over from it, if any. Superseded when the execution's `follow` entry
   * is gone: its end was recorded already (another tab followed the same run)
   * or its task was deleted, and nothing about it may be counted or announced
   * again.
   */
  async settleFollowedExecution(
    execution: TaskExecution,
    retry?: PendingRetry,
    owner?: { admissionId: string; draining: boolean }
  ): Promise<"settled" | "superseded" | "retry-withdrawn"> {
    return this.transaction("rw", this.executionWriteTables(execution), async () => {
      const task = await this.tasks.get(execution.taskId)
      const isEntry = (start: PendingStart) => matchesFollow(start, execution)
      if (!task || !parsePendingStarts(task.pendingStarts).some(isEntry)) return "superseded"
      const remaining = pendingAfterSettlement(task.pendingStarts, execution, owner?.draining)
      const row = await this.executions.get(execution.id)
      if (row && (!matchesExecution(row, execution) || row.admissionId !== owner?.admissionId))
        return "superseded"
      syncQueuedDelivery(execution, row, task)
      const withdrawn = retry && !canScheduleRetry(task, retry)
      if (withdrawn) {
        execution = {
          ...execution,
          terminalReason: "retry-unavailable",
          retryScheduledAt: undefined,
        }
        retry = undefined
      }
      await linkQueuedDelivery(this.db(), execution)
      await this.executions.put(serializeExecutionUpdate(execution, row, owner?.draining))
      if (retry) await this.enqueueRetry(task, retry)
      await this.tasks.update(execution.taskId, {
        recentRunReceipts: upsertRunReceipt(task.recentRunReceipts, execution),
        pendingStarts: retry ? withPendingStart(remaining, retry) : remaining,
      })
      return withdrawn ? "retry-withdrawn" : "settled"
    })
  }

  async backfillCandidates(taskId: string, slots: Date[]): Promise<BackfillCandidate[]> {
    if (!slots.length) return []
    return this.readTaskHistory(async () => {
      const task = await this.tasks.get(taskId)
      if (!task) return []
      const start = slots[0].toISOString()
      const end = slots[slots.length - 1].toISOString()
      const rows = await this.executions
        .where("[taskId+scheduledFor]")
        .between([taskId, start], [taskId, end], true, true)
        .toArray()
      const byTime = new Map<string, BackfillCandidate & { time: number }>()
      const remember = (id: string, at: string | undefined, status: string, time: number) => {
        if (!at || at < start || at > end || status === "skipped") return
        const current = byTime.get(at)
        const running = status === "running" || status === "pending" || status === "draining"
        if (current && (current.status === "running" || (!running && current.time > time))) return
        byTime.set(at, {
          scheduledFor: new Date(at),
          status: running ? "running" : status === "completed" ? "completed" : "failed",
          time,
          latestExecutionId: id,
        })
      }
      const seen = new Set<string>()
      for (const row of rows) {
        seen.add(row.id)
        remember(row.id, row.scheduledFor, row.status, Date.parse(row.completedAt ?? row.startedAt))
      }
      for (const row of parseRunReceipts(task.recentRunReceipts)) {
        if (!seen.has(row.id))
          remember(
            row.id,
            row.scheduledFor,
            row.status,
            Date.parse(row.completedAt ?? row.startedAt)
          )
      }
      for (const pending of parsePendingStarts(task.pendingStarts)) {
        remember(pending.executionId, pending.scheduledFor?.toISOString(), "pending", 0)
      }
      // The automatic clock owns the cursor and its backlog until it advances them.
      const cursor =
        task.status === "active" && task.nextRunAt ? Date.parse(task.nextRunAt) : undefined
      return slots.map((scheduledFor) => {
        const row = byTime.get(scheduledFor.toISOString())
        return {
          scheduledFor,
          status:
            cursor !== undefined && scheduledFor.getTime() >= cursor
              ? "running"
              : (row?.status ?? "missing"),
          latestExecutionId: row?.latestExecutionId,
        }
      })
    })
  }

  getTaskExecutions(
    taskId: string,
    limit = 50,
    beforeStartedAt?: string,
    beforeId?: string
  ): Promise<TaskExecution[]> {
    return this.readRunPage({ taskId, limit, beforeStartedAt, beforeId })
  }

  getRecentExecutions(
    limit = 50,
    beforeStartedAt?: string,
    beforeId?: string,
    sinceIso?: string
  ): Promise<TaskExecution[]> {
    return this.readRunPage({ limit, beforeStartedAt, beforeId, sinceIso })
  }

  getRecentExecutionsMatching(
    ownsTaskType: (taskType: string) => boolean,
    limit = 50
  ): Promise<TaskExecution[]> {
    return this.readRunPage({ limit, ownsTaskType })
  }

  getExecutionsSinceMatching(
    ownsTaskType: (taskType: string) => boolean,
    sinceIso: string
  ): Promise<TaskExecution[]> {
    return this.readRunPage({ sinceIso, ownsTaskType })
  }

  private async readRunPage({
    taskId,
    limit,
    beforeStartedAt,
    beforeId,
    sinceIso,
    ownsTaskType,
  }: {
    taskId?: string
    limit?: number
    beforeStartedAt?: string
    beforeId?: string
    sinceIso?: string
    ownsTaskType?: (taskType: string) => boolean
  }): Promise<TaskExecution[]> {
    if (limit !== undefined && limit <= 0) return []
    return this.readTaskHistory(async () => {
      const lower = sinceIso ?? Dexie.minKey
      const upper = beforeStartedAt ?? Dexie.maxKey
      const includeUpper = !beforeStartedAt || !!beforeId
      const eligible = (row: { startedAt: string; id: string }) =>
        (!sinceIso || row.startedAt >= sinceIso) &&
        (!beforeStartedAt ||
          row.startedAt < beforeStartedAt ||
          (row.startedAt === beforeStartedAt && !!beforeId && row.id < beforeId))
      let page =
        taskId !== undefined
          ? this.executions
              .where("[taskId+startedAt]")
              .between([taskId, lower], [taskId, upper], true, includeUpper)
          : this.executions.where("startedAt").between(lower, upper, true, includeUpper)
      if (ownsTaskType || beforeId)
        page = page.filter((row) => (!ownsTaskType || ownsTaskType(row.taskType)) && eligible(row))
      const runs = await readVisibleRuns(page.reverse(), limit)
      await this.mergeRunReceipts(runs, eligible, taskId, ownsTaskType)
      runs.sort(newestRunFirst)
      return limit === undefined ? runs : runs.slice(0, limit)
    })
  }

  private async mergeRunReceipts(
    runs: TaskExecution[],
    eligible: (row: { startedAt: string; id: string }) => boolean,
    taskId?: string,
    ownsTaskType?: (taskType: string) => boolean
  ): Promise<void> {
    const tasks = taskId !== undefined ? [await this.tasks.get(taskId)] : await this.tasks.toArray()
    const seen = new Set(runs.map((run) => run.id))
    for (const task of tasks) {
      if (!task?.recentRunReceipts || (ownsTaskType && !ownsTaskType(task.type))) continue
      for (const receipt of parseRunReceipts(task.recentRunReceipts)) {
        if (!eligible(receipt) || seen.has(receipt.id)) continue
        seen.add(receipt.id)
        runs.push(materializeReceipt(task, receipt))
      }
    }
  }

  async getRunSnapshot(limit: number, since?: number): Promise<TaskExecution[]> {
    const feed = historyFor(this.db())
    return this.readTaskHistory(async () => {
      await Promise.all([this.tasks.count(), this.executions.count()])
      const cached = feed.window
      const generation = feed.generation
      let runs: TaskExecution[] | undefined
      let receipts = new Set<string>()
      if (cached && cached.limit === limit && (since ?? Infinity) >= (cached.since ?? Infinity)) {
        if (!feed.rows.size && !feed.tasks.size && (since ?? Infinity) <= cached.firstDroppable)
          return cached.runs
        runs = await this.readRunChanges(cached, feed)
        if (runs) receipts = cached.receipts
      }
      if (!runs) {
        const loaded = await this.readRunWindow(limit, since)
        const rowCount = loaded.length
        await this.mergeRunReceipts(loaded, () => true)
        receipts = new Set(loaded.slice(rowCount).map((run) => run.id))
        runs = loaded.sort(newestRunFirst)
      }
      const selected = selectRunWindow(runs, limit, since)
      if (feed.generation === generation) {
        const counts = { app: 0, plugin: 0, connector: 0 }
        const cutoff = { app: -Infinity, plugin: -Infinity, connector: -Infinity }
        let firstDroppable = Infinity
        for (const row of selected) {
          const kind = unifiedKindForTaskType(row.taskType)
          if (++counts[kind] === limit)
            cutoff[kind] = Math.min(row.startedAt.getTime(), since ?? Infinity)
          if (counts[kind] > limit) firstDroppable = row.startedAt.getTime()
        }
        feed.window = { limit, since, runs: selected, receipts, firstDroppable, cutoff }
        feed.rows.clear()
        feed.tasks.clear()
      }
      return selected
    })
  }

  private async readRunChanges(
    window: CachedRunWindow,
    feed: RunChanges
  ): Promise<TaskExecution[] | undefined> {
    const [runs, tasks] = await Promise.all([
      this.executions.bulkGet([...feed.rows]),
      this.tasks.bulkGet([...feed.tasks]),
    ])
    const updates: TaskExecution[] = []
    const known = new Map(window.runs.map((run) => [run.id, run]))
    for (const row of runs) {
      const run = row && safeDeserializeExecution(row)
      if (!run) return undefined
      const old = known.get(run.id)
      if (old && (run.taskType !== old.taskType || run.startedAt < old.startedAt)) return undefined
      updates.push(run)
      known.set(run.id, run)
    }
    for (const task of tasks) {
      if (
        !task ||
        (window.receipts.size &&
          window.runs.some((run) => run.taskId === task.id && window.receipts.has(run.id)))
      )
        return undefined
      for (const receipt of parseRunReceipts(task.recentRunReceipts)) {
        const kind = unifiedKindForTaskType(receipt.taskType ?? task.type)
        if (!known.has(receipt.id) && Date.parse(receipt.startedAt) >= window.cutoff[kind])
          return undefined
      }
    }
    return applyRunDelta(window.runs, updates)
  }

  async runSnapshotPage(limit: number, since?: number, revision?: string, offset?: number) {
    const feed = historyFor(this.db())
    if (offset !== undefined && revision) return feed.pages.continue(revision, offset)
    const rows = await this.getRunSnapshot(limit, since)
    const window = feed.window
    if (!window || window.runs !== rows)
      return feed.pages.begin(await this.resolveExecutionDeliveries(rows), revision)
    const deliveries = (window.deliveries ??= this.resolveExecutionDeliveries(rows))
    try {
      return feed.pages.begin(await deliveries, revision)
    } catch (error) {
      if (window.deliveries === deliveries) window.deliveries = undefined
      throw error
    }
  }

  private async readRunWindow(limit: number, since?: number) {
    const cutoff = since === undefined ? undefined : new Date(since).toISOString()
    const runs: TaskExecution[] = []
    const counts = { app: 0, plugin: 0, connector: 0 }
    if (cutoff) {
      const rows = await this.executions.where("startedAt").aboveOrEqual(cutoff).toArray()
      for (const row of rows) {
        const execution = safeDeserializeExecution(row)
        if (!execution) continue
        runs.push(execution)
        counts[unifiedKindForTaskType(execution.taskType)] += 1
      }
    }
    if (Object.values(counts).some((count) => count < limit)) {
      const types = await this.executions.orderBy("taskType").uniqueKeys()
      await Promise.all(
        types.map(async (key) => {
          const type = String(key)
          const remaining = limit - counts[unifiedKindForTaskType(type)]
          if (remaining <= 0) return
          const prior = this.executions
            .where("[taskType+startedAt]")
            .between([type, Dexie.minKey], [type, cutoff ?? Dexie.maxKey], true, false)
            .reverse()
          runs.push(...(await readVisibleRuns(prior, remaining)))
        })
      )
    }
    return runs
  }

  async getExpiredRunReceipt(
    task: ScheduledTask,
    executionId: string,
    revision: string | null
  ): Promise<TaskExecution | null> {
    return this.readTaskHistory(async () => {
      const stored = await this.tasks.get(task.id)
      if (!stored || !matchesStoredTask(stored, task) || stored.expiredFromRevision !== revision)
        return null
      return this.getExecution(executionId, { expectedTaskId: task.id })
    })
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
    options?: ExecutionReadOptions
  ): Promise<TaskExecution | null> {
    return this.readTaskHistory(async () => {
      const dbExecution = await this.executions.get(executionId)
      if (options?.receiptOnly && dbExecution?.dispatch === "starting") return null
      if (dbExecution)
        return options?.expectedTaskId !== undefined &&
          options.expectedTaskId !== dbExecution.taskId
          ? null
          : safeDeserializeExecution(dbExecution)
      return this.getTaskReceipt(executionId, {
        expectedTaskId: options?.expectedTaskId ?? options?.receiptTaskId,
        includePendingStarts: options?.includePendingStarts,
        receiptOnly: options?.receiptOnly,
      })
    })
  }

  async getCancellationTarget(executionId: string): Promise<{
    execution: TaskExecution | null
    admissionId?: string
    queuedRevision?: string | null
  }> {
    return this.readTaskHistory(async () => {
      const row = await this.executions.get(executionId)
      const execution = row
        ? safeDeserializeExecution(row)
        : await this.getTaskReceipt(executionId, { includePendingStarts: true })
      if (!row?.admissionId && execution?.status === "pending") {
        const task = await this.tasks.get(execution.taskId)
        if (task) return { execution, queuedRevision: task.definitionRevision ?? null }
      }
      return { execution, admissionId: row?.admissionId }
    })
  }

  private async getTaskReceipt(
    executionId: string,
    options?: Omit<ExecutionReadOptions, "receiptTaskId">
  ): Promise<TaskExecution | null> {
    const tasks =
      options?.expectedTaskId !== undefined
        ? await this.tasks.where(":id").equals(options.expectedTaskId).toArray()
        : await this.tasks
            .filter(
              (row) =>
                Boolean(row.recentRunReceipts) ||
                (options?.includePendingStarts === true && Boolean(row.pendingStarts))
            )
            .toArray()
    for (const task of tasks) {
      const receipt = parseRunReceipts(task.recentRunReceipts).find(
        (entry) => entry.id === executionId
      )
      if (receipt)
        return options?.receiptOnly && receipt.preDispatch
          ? null
          : materializeReceipt(task, receipt)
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
    const terminal = (status: string) =>
      status === "completed" ||
      status === "cancelled" ||
      status === "failed" ||
      status === "skipped"
    return this.transaction("rw", [this.executions, this.tasks], async () => {
      const oldIds = await this.executions
        .where("startedAt")
        .below(cutoffStr)
        .filter((row) => terminal(row.status))
        .primaryKeys()
      const removed = new Set(oldIds)
      if (oldIds.length) await this.executions.bulkDelete(oldIds)
      await this.tasks
        .filter((row) => !!row.recentRunReceipts)
        .modify(function (row) {
          const receipts = parseRunReceipts(row.recentRunReceipts)
          const kept = receipts.filter(
            (receipt) =>
              !removed.has(receipt.id) &&
              (receipt.startedAt >= cutoffStr || !terminal(receipt.status))
          )
          if (kept.length === receipts.length) return false
          row.recentRunReceipts = kept.length ? JSON.stringify(kept) : undefined
        })
      return oldIds.length
    })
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
  async listBufferedStarts(taskId?: string) {
    return this.readTaskHistory(async () => {
      const rows = await this.executions
        .where("status")
        .equals("pending")
        .filter((row) => row.dispatch === "queued" && (!taskId || taskId === row.taskId))
        .toArray()
      if (!rows.length) return []
      const waiting = new Set(rows.map((row) => row.id))
      const tasks = await this.tasks.bulkGet([...new Set(rows.map((row) => row.taskId))])
      return tasks.flatMap((row) => {
        if (!row) return []
        const pending = parsePendingStarts(row.pendingStarts).filter(
          (entry): entry is PendingQueuedStart | PendingRetry =>
            (entry.kind === "queued" || entry.kind === "retry") && waiting.has(entry.executionId)
        )
        const task = safeDeserializeTask(row)
        return task && pending.length ? [{ task, pending }] : []
      })
    })
  }

  async hasAbandonedExecutions(): Promise<boolean> {
    const now = Date.now()
    const candidates = await this.executions
      .where("status")
      .anyOf("running", "pending", "draining")
      .filter(
        (row) =>
          row.dispatch !== "queued" && row.leaseUntil !== undefined && !leaseActive(row, now, null)
      )
      .toArray()
    const owners = await expiredPeerOwners(candidates, now)
    return candidates.some((row) => !leaseActive(row, now, owners))
  }

  async interruptStaleExecutions(
    now: Date = new Date(),
    options?: {
      excludeExecutionIds?: ReadonlySet<string>
      releasedTasks?: Set<string>
      /** Filled with the runs found cut off. */
      interrupted?: Set<string>
    }
  ): Promise<number> {
    const nowIso = now.toISOString()
    const excluded = options?.excludeExecutionIds
    return this.transaction("rw", [this.tasks, this.executions], async () => {
      const durableQueuedIds = new Set<string>()
      const reusableStarts = new Set<string>()
      const durablePendingIds = new Set<string>()
      const followedIds = new Set<string>()
      const tasksWithPending = await this.tasks
        .filter((row) => Boolean(row.pendingStarts))
        .toArray()
      const stale = await this.executions
        .where("status")
        .anyOf("running", "pending", "draining")
        .toArray()
      const placeholders = new Map(stale.filter((row) => row.dispatch).map((row) => [row.id, row]))
      for (const row of tasksWithPending) {
        const starts = parsePendingStarts(row.pendingStarts)
        let rebound = false
        for (const start of starts) {
          const run = placeholders.get(start.executionId)
          if (run?.taskId === row.id && bindPendingRevision(start, run)) rebound = true
          durablePendingIds.add(start.executionId)
          if (start.kind === "queued") durableQueuedIds.add(start.executionId)
          if (start.kind === "queued" || start.kind === "retry")
            reusableStarts.add(start.executionId)
          if (start.kind === "follow") followedIds.add(start.executionId)
        }
        if (rebound)
          await this.tasks.update(row.id, { pendingStarts: serializePendingStarts(starts) })
      }

      const reconciledIds = new Set<string>()
      const heldAdmissions = new Set<string>()
      const owners = await expiredPeerOwners(stale, now.getTime())

      for (const entry of stale) {
        if (
          excluded?.has(entry.id) ||
          followedIds.has(entry.id) ||
          leaseActive(entry, now.getTime(), owners)
        ) {
          if (entry.admissionId) heldAdmissions.add(entry.admissionId)
          continue
        }
        if (entry.drainingStatus) {
          await this.finishDraining(entry)
          continue
        }
        if (entry.dispatch && durablePendingIds.has(entry.id)) {
          if (entry.dispatch === "starting" && reusableStarts.has(entry.id))
            await this.requeueUndispatchedExecution(entry.id)
          continue
        }
        const current = entry
        reconciledIds.add(current.id)
        options?.interrupted?.add(current.id)
        await this.executions.put({
          ...current,
          ...releasedAdmission,
          status: "cancelled" as const,
          ...interruption(deserializeExecution(current).output, current.error),
          completedAt: current.completedAt ?? nowIso,
          dispatch: undefined,
        })
      }

      // Reconcile persisted compact receipts in the same transaction so a
      // headless Host reboot (where `scheduledTaskRuns` starts empty) reports
      // interrupted runs honestly without racing concurrent receipt writes.
      const tasksWithReceipts = await this.tasks
        .filter((row) => Boolean(row.recentRunReceipts || row.pendingManualCharges))
        .toArray()
      for (const task of tasksWithReceipts) {
        if (task.pendingManualCharges) {
          const reconciled = reconcileManualCharges(task, heldAdmissions)
          if (reconciled.pendingManualCharges?.length !== task.pendingManualCharges.length) {
            await this.tasks.update(task.id, reconciled)
            options?.releasedTasks?.add(task.id)
          }
        }
        const receipts = parseRunReceipts(task.recentRunReceipts)
        let changed = false
        const updated: CompactRunReceipt[] = []
        for (const receipt of receipts) {
          if (
            (receipt.status === "running" || receipt.status === "pending") &&
            !excluded?.has(receipt.id) &&
            !durableQueuedIds.has(receipt.id) &&
            !followedIds.has(receipt.id) &&
            !(receipt.preDispatch === true && durablePendingIds.has(receipt.id))
          ) {
            const liveRow = await this.executions.get(receipt.id)
            if (
              liveRow &&
              liveRow.status !== "running" &&
              liveRow.status !== "pending" &&
              !liveRow.drainingStatus
            ) {
              updated.push(toCompactRunReceipt(deserializeExecution(liveRow)))
              changed = true
              continue
            }
            if (
              liveRow &&
              (leaseActive(liveRow, now.getTime(), owners) || liveRow.drainingStatus)
            ) {
              updated.push(receipt)
              continue
            }
            changed = true
            reconciledIds.add(receipt.id)
            const nextReceipt: CompactRunReceipt = {
              ...receipt,
              status: "cancelled" as const,
              ...interruption(receipt.output, receipt.error),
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
    return this.readTaskHistory(async () => {
      const now = new Date().toISOString()

      // Use indexed count queries instead of loading full arrays
      const [
        totalTasks,
        activeTaskCount,
        pausedTaskCount,
        totalExecutions,
        deletedExecutions,
        successfulCount,
        failedCount,
      ] = await Promise.all([
        this.tasks.count(),
        this.tasks.where("status").equals("active").count(),
        this.tasks.where("status").equals("paused").count(),
        this.executions.count(),
        this.executions
          .where("status")
          .equals("draining")
          .filter((row) => row.drainingStatus === "deleted")
          .count(),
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
        totalExecutions: totalExecutions - deletedExecutions,
        successfulExecutions: successfulCount,
        failedExecutions: failedCount,
        averageDuration,
        upcomingExecutions: upcomingCount,
      }
    })
  }

  /**
   * Clear all data (for testing/reset)
   */
  async clearAll(): Promise<void> {
    const db = this.db()
    await this.transaction("rw", [this.tasks, this.executions, db.loops], async () => {
      await retireIntervalLoops(db)
      await this.tasks.clear()
      await this.executions.clear()
    })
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

function deserializeConditionState(serialized: string): ScheduledTask["conditionState"] {
  try {
    const raw = JSON.parse(serialized) as Record<string, unknown> | null
    return {
      ...(typeof raw?.seenCommit === "string" ? { seenCommit: raw.seenCommit } : {}),
      ...(typeof raw?.undecided === "number" ? { undecided: raw.undecided } : {}),
    }
  } catch {
    return undefined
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
    missedSummary: task.missedSummary,
    monitorRevision: task.monitorRevision,
    monitorState: task.monitorState ? JSON.stringify(task.monitorState) : undefined,
    conditionState: task.conditionState ? JSON.stringify(task.conditionState) : undefined,
    createdBy: JSON.stringify(task.createdBy ?? { kind: "user" }),
    // Denormalized so `[createdBySource+status]` can answer a per-source quota
    // without decrypting `createdBy` on every row. Defaults to "user" for the
    // same reason the blob above does.
    createdBySource: task.createdBy?.kind ?? "user",
    projectId: task.projectId,
    workspaceResolved: true,
    status: task.status,
    definitionRevision: task.definitionRevision,
    processRevision: task.processRevision,
    intervalAnchorMs: task.intervalAnchorMs,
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
      registrationIdentity?: unknown
      pendingRegistrationRevision?: unknown
      desiredEnabled?: unknown
      confirmedEnabled?: unknown
      syncError?: unknown
      backend?: unknown
    }
    if (typeof raw.systemTaskId !== "string" || typeof raw.token !== "string") return undefined
    const promotedAt = typeof raw.promotedAt === "string" ? new Date(raw.promotedAt) : new Date(0)
    return {
      systemTaskId:
        raw.backend === "systemd" && /^Cognia_[A-Za-z0-9_-]+$/.test(raw.systemTaskId)
          ? normalizedSystemTaskId(raw.systemTaskId)
          : raw.systemTaskId,
      registrationIdentity:
        typeof raw.registrationIdentity === "string" ? raw.registrationIdentity : undefined,
      pendingRegistrationRevision:
        typeof raw.pendingRegistrationRevision === "string"
          ? raw.pendingRegistrationRevision
          : undefined,
      desiredEnabled: typeof raw.desiredEnabled === "boolean" ? raw.desiredEnabled : undefined,
      confirmedEnabled:
        typeof raw.confirmedEnabled === "boolean" ? raw.confirmedEnabled : undefined,
      syncError: typeof raw.syncError === "string" ? raw.syncError : undefined,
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
    payload:
      dbTask.payload !== undefined ? withEnvironmentChoice(JSON.parse(dbTask.payload)) : undefined,
    config,
    notification: JSON.parse(dbTask.notification),
    missedSummary: dbTask.missedSummary,
    monitorRevision: dbTask.monitorRevision,
    monitorState: dbTask.monitorState ? deserializeMonitorState(dbTask.monitorState) : undefined,
    ...(dbTask.conditionState && {
      conditionState: deserializeConditionState(dbTask.conditionState),
    }),
    createdBy: dbTask.createdBy ? JSON.parse(dbTask.createdBy) : { kind: "user" },
    projectId: dbTask.projectId,
    ...storedRunProgress(dbTask),
    ...(dbTask.definitionRevision && { definitionRevision: dbTask.definitionRevision }),
    ...(dbTask.processRevision && { processRevision: dbTask.processRevision }),
    ...(dbTask.intervalAnchorMs !== undefined && { intervalAnchorMs: dbTask.intervalAnchorMs }),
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

function serializeExecutionUpdate(
  execution: TaskExecution,
  current: DBTaskExecution | undefined,
  draining = false
): DBTaskExecution {
  const row = serializeExecution(execution)
  if (current?.statsApplied) row.statsApplied = true
  if (current?.admissionId) row.admissionId = current.admissionId
  if (draining) {
    row.status = "draining"
    row.drainingStatus = execution.status
    row.leaseUntil = current?.leaseUntil
  } else if (
    current?.admissionId &&
    (execution.status === "running" || execution.status === "pending")
  ) {
    row.leaseUntil = current.leaseUntil
    row.parked = current.parked
  }
  return row
}

function serializeExecution(execution: TaskExecution): DBTaskExecution {
  return {
    id: execution.id,
    taskId: execution.taskId,
    taskName: execution.taskName,
    taskType: execution.taskType,
    runRevision: execution.runRevision,
    monitorRevision: execution.monitorRevision,
    status: execution.status,
    input: execution.input
      ? JSON.stringify(sanitizeScheduledOutboundPayload(execution.input))
      : undefined,
    output: execution.output ? JSON.stringify(execution.output) : undefined,
    error: execution.error,
    retryAttempt: execution.retryAttempt,
    ...(execution.originExecutionId ? { originExecutionId: execution.originExecutionId } : {}),
    ...(execution.originRunRevision ? { originRunRevision: execution.originRunRevision } : {}),
    ...(execution.backfillBatchId && { backfillBatchId: execution.backfillBatchId }),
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
    ...(execution.cause ? { cause: JSON.stringify(execution.cause) } : {}),
    ...(execution.acceptance ? { acceptance: execution.acceptance } : {}),
    ...(execution.observedCommit ? { observedCommit: execution.observedCommit } : {}),
  }
}

function deserializeExecution(dbExecution: DBTaskExecution): TaskExecution {
  const logs = JSON.parse(dbExecution.logs)
  return {
    id: dbExecution.id,
    taskId: dbExecution.taskId,
    taskName: dbExecution.taskName,
    taskType: dbExecution.taskType as TaskExecution["taskType"],
    runRevision: dbExecution.runRevision,
    monitorRevision: dbExecution.monitorRevision,
    status: (dbExecution.drainingStatus ?? dbExecution.status) as TaskExecution["status"],
    input: dbExecution.input ? JSON.parse(dbExecution.input) : undefined,
    output: dbExecution.output ? JSON.parse(dbExecution.output) : undefined,
    error: dbExecution.error,
    retryAttempt: dbExecution.retryAttempt,
    ...(dbExecution.originExecutionId ? { originExecutionId: dbExecution.originExecutionId } : {}),
    ...(dbExecution.originRunRevision ? { originRunRevision: dbExecution.originRunRevision } : {}),
    ...(dbExecution.backfillBatchId && { backfillBatchId: dbExecution.backfillBatchId }),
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
    ...deserializeCause(dbExecution.cause),
    ...(dbExecution.acceptance
      ? { acceptance: dbExecution.acceptance as TaskExecution["acceptance"] }
      : {}),
    ...(dbExecution.observedCommit ? { observedCommit: dbExecution.observedCommit } : {}),
  }
}

function deserializeCause(raw: string | undefined): { cause?: TaskCause } {
  if (!raw) return {}
  try {
    const cause = JSON.parse(raw) as Partial<TaskCause>
    return typeof cause.rootExecutionId === "string" && Array.isArray(cause.ancestors)
      ? { cause: { rootExecutionId: cause.rootExecutionId, ancestors: cause.ancestors } }
      : {}
  } catch {
    return {}
  }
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

async function readVisibleRuns<Insert>(
  page: Collection<DBTaskExecution, string, Insert>,
  limit?: number
) {
  const runs: TaskExecution[] = []
  let offset = 0
  while (limit === undefined || runs.length < limit) {
    const remaining = limit === undefined ? undefined : limit - runs.length
    const rows = await (
      remaining === undefined ? page : page.clone().offset(offset).limit(remaining)
    ).toArray()
    for (const row of rows) {
      const visible = safeDeserializeExecution(row)
      if (visible) runs.push(visible)
    }
    if (remaining === undefined || rows.length < remaining) break
    offset += rows.length
  }
  return runs
}

function safeDeserializeExecution(dbExecution: DBTaskExecution): TaskExecution | null {
  if (dbExecution.drainingStatus === "deleted") return null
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
