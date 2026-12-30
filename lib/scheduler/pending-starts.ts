/**
 * What a task still owes, kept on the task row's host-only `pendingStarts`
 * column (`DBScheduledTask.pendingStarts`) so it outlives the process that made
 * the promise. Three kinds of start that have not begun, and one that has:
 *
 * - A **slot claim** is written by `claimTaskSlot` in the same transaction that
 *   advances the cursor and spends the run budget. Before it existed, a process
 *   that stopped between that commit and the execution row lost the slot: the
 *   cursor had moved past it, so neither a restart nor the missed-run sweep
 *   would ever run it.
 * - A **retry** is written when a failed attempt schedules its next one. The
 *   timer that runs it is in memory; the entry is what lets a restarted
 *   scheduler arm it again instead of forgetting it.
 * - A **queued start** waits for the task's running execution to end.
 * - A **followed run** is written when an execution hands its work to a run that
 *   lives on without it. A restarted scheduler waits for that same run again.
 *
 * An entry for a start is consumed in the transaction that writes the row its
 * start produced (`SchedulerDatabase.createExecution`), whether that start ran
 * or was settled without running. A start that has begun is therefore never
 * replayed by a restart: its row says how far it got. A followed run stays
 * reserved until the workflow ends, even after cancellation was requested.
 */
import type { Table } from "dexie"
import { z } from "zod"
import type { DBScheduledTask, DBTaskExecution } from "@/lib/db/scheduled-task-types"
import type {
  ScheduledTask,
  TaskExecutionTerminalReason,
  TaskExecutionTriggerSource,
} from "@/types/scheduler"
import { isOwnedElsewhere, parseStoredItemOwner } from "@/lib/placement/ownership"
import {
  isManualTrigger,
  isSlotOutsideCatchupWindow,
  resolveMissedRunPolicy,
} from "./runtime-policy"

/** Default retention TTL for durably queued starts across a restart (1 hour). */
export const DEFAULT_QUEUED_START_TTL_MS = 60 * 60_000

/** Upper bound on serialized `payloadOverride` size stored inside `pendingStarts`. */
export const MAX_DURABLE_PAYLOAD_OVERRIDE_BYTES = 16_384

const payloadSchema = z.record(z.string(), z.json())

const VALID_TRIGGER_SOURCES: ReadonlySet<string> = new Set<TaskExecutionTriggerSource>([
  "schedule",
  "run-now",
  "retry",
  "event",
  "dependency",
  "catch-up",
  "remote",
  "backfill",
])

/** A slot claimed with its cursor whose start has not begun. */
export interface PendingSlotClaim {
  kind: "slot"
  runRevision?: string
  definitionRevision?: string | null
  /** The slot's occurrence id, which the start's row will carry. */
  executionId: string
  scheduledFor: Date
  triggerSource: "schedule" | "catch-up"
  /** A catch-up replay leaves the cursor to the sweep that claimed it. */
  deferNextRunUpdate?: boolean
  claimedAt: Date
  nextRunAt?: Date
}

/** A retry a failed attempt scheduled and that has not begun. */
export interface TaskCause {
  rootExecutionId: string
  ancestors: readonly string[]
}

export interface PendingRetry {
  kind: "retry"
  runRevision?: string
  definitionRevision?: string | null
  /** Chosen when the retry is scheduled, so the run it becomes is known. */
  executionId: string
  failedExecutionId: string
  /** Execution id of attempt 0 in this logical occurrence / retry chain. */
  originExecutionId?: string
  originRunRevision?: string
  /** Original scheduled slot of attempt 0 when schedule-bound. */
  scheduledFor?: Date
  /** The retry's own attempt number (the failed one's plus one). */
  attempt: number
  availableAt: Date
  scheduledSlotClaimed?: boolean
  deferNextRunUpdate?: boolean
  /** Bounded JSON-serializable payload override the failed attempt ran with. */
  cause?: TaskCause
  payloadOverride?: Record<string, unknown>
}

const followedNotificationSchema = z.object({
  onComplete: z.boolean(),
  onError: z.boolean(),
  channels: z.array(z.string()),
  imTargetId: z.string().nullable(),
  webhookTargetId: z.string().nullable(),
})
export type FollowedNotification = z.infer<typeof followedNotificationSchema>

/** An execution whose outcome is that of a run it admitted. */
export interface PendingFollowedRun {
  kind: "follow"
  drainingStatus?: "cancelled" | "failed"
  runRevision?: string
  definitionRevision?: string | null
  notification?: FollowedNotification
  executionId: string
  /** The admitted run. It is waited for, never admitted again. */
  runId: string
  triggerSource: TaskExecutionTriggerSource
  startedAt: Date
  attempt: number
  originExecutionId?: string
  originRunRevision?: string
  scheduledFor?: Date
  scheduledSlotClaimed?: boolean
  deferNextRunUpdate?: boolean
  /** Bounded JSON-serializable payload override the execution runs with. */
  cause?: TaskCause
  payloadOverride?: Record<string, unknown>
  /** The override could not be kept, so nothing can repeat this work after a restart. */
  finalAttempt?: boolean
}

/** A buffered start (manual, event, backfill, etc.) persisted so it survives a restart. */
export interface PendingQueuedStart {
  overLimitApproved?: true
  kind: "queued"
  runRevision?: string
  definitionRevision?: string | null
  /** Placeholder execution id, reused when the start runs or settles. */
  executionId: string
  triggerSource: TaskExecutionTriggerSource
  queuedAt: Date
  /** After this instant, recovery skips the start with `queue-expired`. */
  expiresAt: Date
  deadlineAt?: Date
  scheduledFor?: Date
  deferNextRunUpdate?: boolean
  /** Bounded JSON-serializable payload override carried with this queued start. */
  cause?: TaskCause
  payloadOverride?: Record<string, unknown>
}

export type PendingStart = PendingSlotClaim | PendingRetry | PendingQueuedStart | PendingFollowedRun

/**
 * Entries kept per task. Every entry is consumed by the start it names, so a
 * task never comes near this; the bound only keeps a defect from growing a
 * row without limit. The oldest entries go first.
 */
export const MAX_PENDING_STARTS = 200

interface StoredSlotClaim {
  kind: "slot"
  runRevision?: string
  definitionRevision?: string | null
  executionId: string
  scheduledFor: string
  triggerSource: "schedule" | "catch-up"
  deferNextRunUpdate?: boolean
  claimedAt: string
  nextRunAt?: string
}

interface StoredRetry {
  kind: "retry"
  runRevision?: string
  definitionRevision?: string | null
  executionId: string
  failedExecutionId: string
  originExecutionId?: string
  originRunRevision?: string
  scheduledFor?: string
  attempt: number
  availableAt: string
  scheduledSlotClaimed?: boolean
  deferNextRunUpdate?: boolean
  cause?: TaskCause
  payloadOverride?: Record<string, unknown>
}

interface StoredFollowedRun {
  kind: "follow"
  drainingStatus?: PendingFollowedRun["drainingStatus"]
  runRevision?: string
  definitionRevision?: string | null
  notification?: FollowedNotification
  executionId: string
  runId: string
  triggerSource: TaskExecutionTriggerSource
  startedAt: string
  attempt: number
  originExecutionId?: string
  originRunRevision?: string
  scheduledFor?: string
  scheduledSlotClaimed?: boolean
  deferNextRunUpdate?: boolean
  cause?: TaskCause
  payloadOverride?: Record<string, unknown>
  finalAttempt?: boolean
}

interface StoredQueuedStart {
  overLimitApproved?: true
  kind: "queued"
  runRevision?: string
  definitionRevision?: string | null
  executionId: string
  triggerSource: TaskExecutionTriggerSource
  queuedAt: string
  expiresAt: string
  deadlineAt?: string
  scheduledFor?: string
  deferNextRunUpdate?: boolean
  cause?: TaskCause
  payloadOverride?: Record<string, unknown>
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * The override as a stored entry can hold it: a JSON copy within
 * `MAX_DURABLE_PAYLOAD_OVERRIDE_BYTES`, or `null` when it cannot be kept as it is.
 */
export function durablePayloadOverride(
  override: Record<string, unknown>
): Record<string, unknown> | null {
  try {
    const json = JSON.stringify(override)
    if (new TextEncoder().encode(json).byteLength > MAX_DURABLE_PAYLOAD_OVERRIDE_BYTES) return null
    const copy = payloadSchema.safeParse(override)
    return copy.success ? copy.data : null
  } catch {
    return null
  }
}

/**
 * Build a durable `PendingQueuedStart` when its optional `payloadOverride` is
 * JSON-serializable within `MAX_DURABLE_PAYLOAD_OVERRIDE_BYTES`. Returns `null`
 * if the override cannot be persisted faithfully, so callers fall back to an
 * ephemeral placeholder instead of replaying with missing arguments.
 */
export function buildPendingQueuedStart(input: {
  overLimitApproved?: boolean
  runRevision?: string
  task: ScheduledTask
  executionId: string
  triggerSource: TaskExecutionTriggerSource
  queuedAt: Date
  deadlineAt?: Date
  scheduledFor?: Date
  deferNextRunUpdate?: boolean
  cause?: TaskCause
  payloadOverride?: Record<string, unknown>
}): PendingQueuedStart | null {
  const clonedOverride = input.payloadOverride
    ? durablePayloadOverride(input.payloadOverride)
    : undefined
  if (clonedOverride === null) return null
  const retentionMs =
    typeof input.task.config.queueRetentionMs === "number" &&
    Number.isFinite(input.task.config.queueRetentionMs) &&
    input.task.config.queueRetentionMs > 0
      ? input.task.config.queueRetentionMs
      : DEFAULT_QUEUED_START_TTL_MS
  return {
    kind: "queued",
    runRevision: input.runRevision,
    definitionRevision: input.task.definitionRevision ?? null,
    executionId: input.executionId,
    triggerSource: input.triggerSource,
    queuedAt: input.queuedAt,
    ...(input.overLimitApproved && { overLimitApproved: true }),
    expiresAt: new Date(input.queuedAt.getTime() + retentionMs),
    ...(input.deadlineAt && { deadlineAt: input.deadlineAt }),
    ...(input.scheduledFor ? { scheduledFor: input.scheduledFor } : {}),
    ...(input.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
    ...(input.cause && { cause: input.cause }),
    ...(clonedOverride ? { payloadOverride: clonedOverride } : {}),
  }
}

function isDate(value: Date): boolean {
  return !Number.isNaN(value.getTime())
}

function parseEntry(raw: unknown): PendingStart | null {
  if (!raw || typeof raw !== "object") return null
  const entry = raw as {
    kind?: unknown
    executionId?: unknown
    scheduledFor?: unknown
    triggerSource?: unknown
    deferNextRunUpdate?: unknown
    claimedAt?: unknown
    nextRunAt?: unknown
    failedExecutionId?: unknown
    originExecutionId?: unknown
    originRunRevision?: unknown
    attempt?: unknown
    availableAt?: unknown
    definitionRevision?: unknown
    scheduledSlotClaimed?: unknown
    queuedAt?: unknown
    overLimitApproved?: unknown
    deadlineAt?: unknown
    runRevision?: unknown
    expiresAt?: unknown
    cause?: TaskCause
    payloadOverride?: unknown
    runId?: unknown
    startedAt?: unknown
    notification?: unknown
    drainingStatus?: unknown
    finalAttempt?: unknown
  }
  if (
    entry.cause &&
    (typeof entry.cause.rootExecutionId !== "string" ||
      !Array.isArray(entry.cause.ancestors) ||
      entry.cause.ancestors.some((id) => typeof id !== "string"))
  )
    return null
  if (typeof entry.executionId !== "string" || entry.executionId.length === 0) return null
  const revision =
    typeof entry.runRevision === "string" && entry.runRevision
      ? { runRevision: entry.runRevision }
      : undefined
  if (entry.kind === "slot") {
    if (entry.triggerSource !== "schedule" && entry.triggerSource !== "catch-up") return null
    const scheduledFor = new Date(String(entry.scheduledFor))
    const claimedAt = new Date(String(entry.claimedAt))
    const nextRunAt = typeof entry.nextRunAt === "string" ? new Date(entry.nextRunAt) : undefined
    if (!isDate(scheduledFor) || !isDate(claimedAt) || (nextRunAt && !isDate(nextRunAt)))
      return null
    return {
      kind: "slot",
      ...revision,
      ...(typeof entry.definitionRevision === "string" || entry.definitionRevision === null
        ? { definitionRevision: entry.definitionRevision }
        : {}),
      executionId: entry.executionId,
      scheduledFor,
      triggerSource: entry.triggerSource,
      ...(entry.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
      claimedAt,
      ...(nextRunAt && { nextRunAt }),
    }
  }
  const origin =
    typeof entry.originExecutionId === "string" && entry.originExecutionId
      ? {
          originExecutionId: entry.originExecutionId,
          ...(typeof entry.originRunRevision === "string" &&
            entry.originRunRevision && {
              originRunRevision: entry.originRunRevision,
            }),
        }
      : undefined
  if (entry.kind === "retry") {
    const availableAt = new Date(String(entry.availableAt))
    const scheduledFor =
      typeof entry.scheduledFor === "string" ? new Date(entry.scheduledFor) : undefined
    if (
      typeof entry.failedExecutionId !== "string" ||
      typeof entry.attempt !== "number" ||
      !Number.isInteger(entry.attempt) ||
      entry.attempt < 1 ||
      !isDate(availableAt) ||
      (scheduledFor !== undefined && !isDate(scheduledFor)) ||
      (entry.payloadOverride !== undefined && !isPlainRecord(entry.payloadOverride))
    ) {
      return null
    }
    return {
      kind: "retry",
      ...revision,
      ...(typeof entry.definitionRevision === "string" || entry.definitionRevision === null
        ? { definitionRevision: entry.definitionRevision }
        : {}),
      executionId: entry.executionId,
      failedExecutionId: entry.failedExecutionId,
      ...origin,
      ...(scheduledFor ? { scheduledFor } : {}),
      attempt: entry.attempt,
      availableAt,
      ...(entry.scheduledSlotClaimed ? { scheduledSlotClaimed: true } : {}),
      ...(entry.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
      ...(entry.cause && { cause: entry.cause }),
      ...(entry.payloadOverride ? { payloadOverride: entry.payloadOverride } : {}),
    }
  }
  if (entry.kind === "follow") {
    const startedAt = new Date(String(entry.startedAt))
    const scheduledFor =
      typeof entry.scheduledFor === "string" ? new Date(entry.scheduledFor) : undefined
    if (
      typeof entry.runId !== "string" ||
      entry.runId.length === 0 ||
      typeof entry.triggerSource !== "string" ||
      !VALID_TRIGGER_SOURCES.has(entry.triggerSource) ||
      typeof entry.attempt !== "number" ||
      !Number.isInteger(entry.attempt) ||
      entry.attempt < 0 ||
      !isDate(startedAt) ||
      (scheduledFor !== undefined && !isDate(scheduledFor)) ||
      (entry.payloadOverride !== undefined && !isPlainRecord(entry.payloadOverride))
    ) {
      return null
    }
    const notification = followedNotificationSchema.safeParse(entry.notification)
    return {
      kind: "follow",
      ...revision,
      ...(entry.drainingStatus === "cancelled" || entry.drainingStatus === "failed"
        ? { drainingStatus: entry.drainingStatus }
        : {}),
      ...(typeof entry.definitionRevision === "string" || entry.definitionRevision === null
        ? { definitionRevision: entry.definitionRevision }
        : {}),
      ...(notification.success && { notification: notification.data }),
      executionId: entry.executionId,
      runId: entry.runId,
      triggerSource: entry.triggerSource as TaskExecutionTriggerSource,
      startedAt,
      attempt: entry.attempt,
      ...origin,
      ...(scheduledFor ? { scheduledFor } : {}),
      ...(entry.scheduledSlotClaimed ? { scheduledSlotClaimed: true } : {}),
      ...(entry.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
      ...(entry.cause && { cause: entry.cause }),
      ...(entry.payloadOverride ? { payloadOverride: entry.payloadOverride } : {}),
      ...(entry.finalAttempt ? { finalAttempt: true } : {}),
    }
  }
  if (entry.kind === "queued") {
    if (
      typeof entry.triggerSource !== "string" ||
      !VALID_TRIGGER_SOURCES.has(entry.triggerSource)
    ) {
      return null
    }
    const queuedAt = new Date(String(entry.queuedAt))
    const expiresAt = new Date(String(entry.expiresAt))
    const deadlineAt = typeof entry.deadlineAt === "string" ? new Date(entry.deadlineAt) : undefined
    const scheduledFor =
      typeof entry.scheduledFor === "string" ? new Date(entry.scheduledFor) : undefined
    if (
      !isDate(queuedAt) ||
      !isDate(expiresAt) ||
      (entry.deadlineAt !== undefined && (!deadlineAt || !isDate(deadlineAt))) ||
      (scheduledFor !== undefined && !isDate(scheduledFor)) ||
      (entry.payloadOverride !== undefined && !isPlainRecord(entry.payloadOverride))
    ) {
      return null
    }
    return {
      kind: "queued",
      ...revision,
      ...(typeof entry.definitionRevision === "string" || entry.definitionRevision === null
        ? { definitionRevision: entry.definitionRevision }
        : {}),
      executionId: entry.executionId,
      triggerSource: entry.triggerSource as TaskExecutionTriggerSource,
      queuedAt,
      expiresAt,
      ...(entry.overLimitApproved === true && { overLimitApproved: true }),
      ...(deadlineAt && { deadlineAt }),
      ...(scheduledFor ? { scheduledFor } : {}),
      ...(entry.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
      ...(entry.cause && { cause: entry.cause }),
      ...(entry.payloadOverride ? { payloadOverride: entry.payloadOverride } : {}),
    }
  }
  return null
}

/** The entries a stored column holds. Unreadable entries are dropped. */
export function parsePendingStarts(raw: string | undefined): PendingStart[] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  return parsed.map(parseEntry).filter((entry): entry is PendingStart => entry !== null)
}

export async function assertSchedulesReplaceable(
  rows: readonly DBScheduledTask[],
  runs: Table<DBTaskExecution, string>,
  scope: "all" | "matching"
) {
  if (scope === "matching" && !rows.length) return
  if (
    rows.some(
      (row) =>
        row.promotion || row.contactLease || isOwnedElsewhere(parseStoredItemOwner(row.owner))
    )
  ) {
    throw new Error("Remove system scheduling or take back remote tasks before replacing them")
  }
  const states = ["pending", "running", "draining"]
  const live =
    scope === "all"
      ? runs.where("status").anyOf(states)
      : runs
          .where("[taskId+status]")
          .anyOf(rows.flatMap(({ id }) => states.map((status) => [id, status])))
  if (
    rows.some(
      (row) => row.pendingManualCharges?.length || parsePendingStarts(row.pendingStarts).length
    ) ||
    (await live.first())
  ) {
    throw new Error("Wait for active and queued tasks before replacing them")
  }
}

/** The column for these entries; `undefined` (no column) when there are none. */
export function serializePendingStarts(starts: readonly PendingStart[]): string | undefined {
  if (starts.length === 0) return undefined
  const stored: Array<StoredSlotClaim | StoredRetry | StoredQueuedStart | StoredFollowedRun> =
    starts.slice(-MAX_PENDING_STARTS).map((start) => {
      if (start.kind === "slot") {
        return {
          kind: "slot",
          runRevision: start.runRevision,
          definitionRevision: start.definitionRevision,
          executionId: start.executionId,
          scheduledFor: start.scheduledFor.toISOString(),
          triggerSource: start.triggerSource,
          ...(start.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
          claimedAt: start.claimedAt.toISOString(),
          nextRunAt: start.nextRunAt?.toISOString(),
        }
      }
      if (start.kind === "retry") {
        return {
          kind: "retry",
          runRevision: start.runRevision,
          definitionRevision: start.definitionRevision,
          executionId: start.executionId,
          failedExecutionId: start.failedExecutionId,
          originExecutionId: start.originExecutionId,
          originRunRevision: start.originRunRevision,
          ...(start.scheduledFor ? { scheduledFor: start.scheduledFor.toISOString() } : {}),
          attempt: start.attempt,
          availableAt: start.availableAt.toISOString(),
          ...(start.scheduledSlotClaimed ? { scheduledSlotClaimed: true } : {}),
          ...(start.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
          ...(start.cause && { cause: start.cause }),
          ...(start.payloadOverride ? { payloadOverride: start.payloadOverride } : {}),
        }
      }
      if (start.kind === "follow") {
        return {
          kind: "follow",
          drainingStatus: start.drainingStatus,
          runRevision: start.runRevision,
          notification: start.notification,
          definitionRevision: start.definitionRevision,
          executionId: start.executionId,
          runId: start.runId,
          triggerSource: start.triggerSource,
          startedAt: start.startedAt.toISOString(),
          attempt: start.attempt,
          originExecutionId: start.originExecutionId,
          originRunRevision: start.originRunRevision,
          ...(start.scheduledFor ? { scheduledFor: start.scheduledFor.toISOString() } : {}),
          ...(start.scheduledSlotClaimed ? { scheduledSlotClaimed: true } : {}),
          ...(start.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
          ...(start.cause && { cause: start.cause }),
          ...(start.payloadOverride ? { payloadOverride: start.payloadOverride } : {}),
          ...(start.finalAttempt ? { finalAttempt: true } : {}),
        }
      }
      return {
        kind: "queued",
        runRevision: start.runRevision,
        definitionRevision: start.definitionRevision,
        executionId: start.executionId,
        triggerSource: start.triggerSource,
        queuedAt: start.queuedAt.toISOString(),
        overLimitApproved: start.overLimitApproved,
        expiresAt: start.expiresAt.toISOString(),
        ...(start.deadlineAt && { deadlineAt: start.deadlineAt.toISOString() }),
        ...(start.scheduledFor ? { scheduledFor: start.scheduledFor.toISOString() } : {}),
        ...(start.deferNextRunUpdate ? { deferNextRunUpdate: true } : {}),
        ...(start.cause && { cause: start.cause }),
        ...(start.payloadOverride ? { payloadOverride: start.payloadOverride } : {}),
      }
    })
  return JSON.stringify(stored)
}

/** The column with `start` added, replacing an entry for the same execution. */
export function withPendingStart(raw: string | undefined, start: PendingStart): string | undefined {
  const kept = parsePendingStarts(raw).filter((entry) => entry.executionId !== start.executionId)
  return serializePendingStarts([...kept, start])
}

/** The column without the entries `drop` selects. */
export function withoutPendingStarts(
  raw: string | undefined,
  drop: (start: PendingStart) => boolean
): string | undefined {
  const entries = parsePendingStarts(raw)
  const kept = entries.filter((entry) => !drop(entry))
  return kept.length === entries.length ? raw : serializePendingStarts(kept)
}

export type RecoveredSlotDecision =
  | { run: true }
  | {
      run: false
      terminalReason: Extract<
        TaskExecutionTerminalReason,
        "missed-run-skipped" | "catchup-window-expired"
      >
      message: string
    }

/**
 * What a claimed slot that never began becomes when the scheduler starts again.
 *
 * Exactly what it would have become had it simply been missed. A slot whose
 * next one has not come yet runs, as an overdue slot armed on boot does. A
 * slot the schedule has since moved past is a backlog, and the task's missed
 * run policy decides: skipped unless `runMissedOnStartup`, and skipped when
 * it is older than `catchupWindowMs`.
 */
export function decideRecoveredSlot(input: {
  task: ScheduledTask
  claim: PendingSlotClaim
  now: Date
  /** The slot after a given one, under the task's trigger. */
  nextAfter: (slot: Date) => Date | undefined
}): RecoveredSlotDecision {
  const { task, claim, now } = input
  const following = input.nextAfter(claim.scheduledFor)
  if (!following || following.getTime() > now.getTime()) return { run: true }
  if (resolveMissedRunPolicy(task.config) === "skip") {
    return {
      run: false,
      terminalReason: "missed-run-skipped",
      message:
        "Skipped: this slot was claimed but had not started when the scheduler stopped, and the task does not run missed slots",
    }
  }
  if (
    isSlotOutsideCatchupWindow(
      claim.scheduledFor,
      now,
      task.config.catchupWindowMs,
      task.trigger.jitterMs
    )
  ) {
    return {
      run: false,
      terminalReason: "catchup-window-expired",
      message: `Skipped: this slot was claimed but had not started when the scheduler stopped, and it is older than the catch-up window (${task.config.catchupWindowMs}ms)`,
    }
  }
  return { run: true }
}

export type RecoveredQueuedDecision =
  | { run: true }
  | {
      run: false
      terminalReason: Extract<TaskExecutionTerminalReason, "queue-expired">
      message: string
    }

/**
 * Decide whether a durably queued start recovered after a restart is still
 * fresh enough to run, or has outlived its queue retention TTL.
 */
export function decideRecoveredQueuedStart(input: {
  queued: PendingQueuedStart
  now: Date
}): RecoveredQueuedDecision {
  if (input.now.getTime() > input.queued.expiresAt.getTime()) {
    return {
      run: false,
      terminalReason: "queue-expired",
      message: `Skipped: queued start expired at ${input.queued.expiresAt.toISOString()} before the scheduler resumed`,
    }
  }
  return { run: true }
}

export function matchesDeadlineDelivery(
  task: { status: string; lastTerminalReason?: string; lastTerminalAt?: string | Date },
  source: TaskExecutionTriggerSource | undefined,
  deadlineAt: Date | undefined
): boolean {
  const at = task.lastTerminalAt
  return (
    source === "schedule" &&
    task.status === "expired" &&
    task.lastTerminalReason === "ended" &&
    !!deadlineAt &&
    (typeof at === "string" ? at : at?.toISOString()) === deadlineAt.toISOString()
  )
}

export function canRunQueuedStart(
  task: ScheduledTask,
  start: Pick<PendingQueuedStart, "definitionRevision" | "triggerSource" | "deadlineAt">
): boolean {
  if (isOwnedElsewhere(task.owner)) return false
  if (start.definitionRevision === undefined) return !start.deadlineAt && task.status === "active"
  if (start.definitionRevision !== (task.definitionRevision ?? null)) return false
  if (start.deadlineAt) return matchesDeadlineDelivery(task, start.triggerSource, start.deadlineAt)
  return task.status === "active" || isManualTrigger(start.triggerSource)
}

/**
 * The terminal reason for a start that will not begin because its task stopped
 * taking runs first: paused, disabled, expired, moved to another host or
 * deleted. Named after why the task stopped, so the run history reads the
 * same as the task's own state.
 */
export function withdrawnStartReason(task: ScheduledTask | null): TaskExecutionTerminalReason {
  if (!task) return "user-cancelled"
  if (isOwnedElsewhere(task.owner)) return "owned-elsewhere"
  if (task.status === "expired") {
    return task.lastTerminalReason === "max-runs-reached" ||
      task.lastTerminalReason === "once-expired"
      ? task.lastTerminalReason
      : "ended"
  }
  if (
    task.status === "paused" &&
    (task.lastTerminalReason === "auto-paused" || task.lastTerminalReason === "condition-met")
  )
    return task.lastTerminalReason
  return "user-cancelled"
}
