import type { CreateScheduledTaskInput, ScheduledTask, TaskExecution } from "@/types/scheduler"
import { loggers } from "@cognia/logging"
import { formatErrorValue } from "@/lib/error/serialize-error"
import type { AgentTask } from "@/types/agent/agent-task"
import {
  type AgentTaskMoveOptions,
  bindAgentTaskSchedule,
  getAgentTask,
  moveAgentTask,
  reconcileAgentTaskAttempts,
} from "@/lib/db/agent-tasks"
import { getTaskScheduler } from "@/lib/scheduler/task-scheduler"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { captureDatabaseScope, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import {
  manualRunException,
  type ManualRunCondition,
  matchesManualRunException,
  type ManualRunException,
} from "@/lib/scheduler/sources/app-task-mapper"
import { taskOccurrenceTarget, type TaskOccurrenceTarget } from "@/lib/scheduler/task-revision"
import type {
  JudgeResultDenial,
  JudgeResultOutcome,
  ResultVerdictInput,
} from "@/lib/issues/verdict"
import { isActiveIssueRunStatus } from "@cognia/plugin-contract/types/issues/index"
import { guardAgentTaskMove, type AgentTaskMoveDenial } from "./state-machine"

/** A person-initiated move the guard refused, carrying the guard's reason. */
export class AgentTaskMoveDeniedError extends Error {
  readonly reason: AgentTaskMoveDenial

  constructor(reason: AgentTaskMoveDenial) {
    super(`Agent task move denied: ${reason}`)
    this.name = "AgentTaskMoveDeniedError"
    this.reason = reason
  }
}

/** The Scheduler took the start and ran nothing. */
export class AgentTaskNotStartedError extends Error {
  constructor() {
    super("Agent task Scheduler execution did not start")
    this.name = "AgentTaskNotStartedError"
  }
}

/** The task cannot be started from the status it is in. */
export class AgentTaskStartDeniedError extends Error {
  constructor(readonly status: AgentTask["status"]) {
    super(`Agent task cannot start while ${status}`)
    this.name = "AgentTaskStartDeniedError"
  }
}

/**
 * The task was the work of an issue's run that has ended. Another attempt here
 * would never reach the issue, so the person runs the issue again.
 */
export class AgentTaskIssueOwnedError extends Error {
  constructor() {
    super("The issue run this task belonged to has ended")
    this.name = "AgentTaskIssueOwnedError"
  }
}

async function assertNotIssueOwned(
  task: AgentTask | undefined,
  deps: Pick<AgentTaskRuntimeDeps, "issueRunEnded">
): Promise<void> {
  if (task?.status === "failed" && (await deps.issueRunEnded?.(task.id))) {
    throw new AgentTaskIssueOwnedError()
  }
}

function assertStartable(task: AgentTask | undefined): void {
  if (task && task.status !== "pending" && task.status !== "failed") {
    throw new AgentTaskStartDeniedError(task.status)
  }
}

export interface AgentTaskRuntimeDeps {
  now: () => number
  getTask: (taskId: string) => Promise<AgentTask | undefined>
  bindSchedule: (taskId: string, scheduledTaskId: string, now: number) => Promise<unknown>
  moveTask: (
    taskId: string,
    status: AgentTask["status"],
    now: number,
    options?: AgentTaskMoveOptions
  ) => Promise<unknown>
  /** Optional lookup for an already-created deterministic schedule (crash/race recovery). */
  getSchedule?: (scheduledTaskId: string) => Promise<{ id: string } | null | undefined>
  /** Whether an issue run started this task and has ended. */
  issueRunEnded?: (taskId: string) => Promise<boolean>
  createTask: (input: CreateScheduledTaskInput) => Promise<{ id: string }>
  runTaskNow: (
    taskId: string,
    expected?: TaskOccurrenceTarget & ManualRunCondition
  ) => Promise<unknown>
  /**
   * Start the scheduled task and resolve once the Scheduler accepted it —
   * running, or buffered behind a running execution — with no wait for the
   * work. Rejects when the start ended without running (skipped) or the
   * Scheduler refused.
   */
  startTaskNow: (taskId: string) => Promise<AgentTaskStart>
  pauseTask: (taskId: string) => Promise<boolean>
  pauseTaskIfIdle: (taskId: string) => Promise<boolean>
  resumeTask: (taskId: string) => Promise<boolean>
  /**
   * Stop the schedule's runs, wait for them to exit, then remove it. Rejects
   * when a run is still going after the Scheduler's wait, leaving it in place.
   */
  deleteTask: (taskId: string) => Promise<boolean>
  getExecution: (executionId: string) => Promise<TaskExecution | null>
  reconcile: typeof reconcileAgentTaskAttempts
}

/** What the Scheduler said when it accepted an agent task's start. */
export interface AgentTaskStart {
  executionId: string
  /** `running` when it started now, `queued` when buffered behind another run. */
  status: "running" | "queued"
}

/** Deterministic Scheduler task id for an AgentTask so retries/races converge on one row. */
export function agentTaskScheduleId(taskId: string): string {
  return `agent-task-schedule:${taskId}`
}

const defaultInflightScheduleEnsures = new Map<string, Promise<string>>()
const depsInflightScheduleEnsures = new WeakMap<
  AgentTaskRuntimeDeps,
  Map<string, Promise<string>>
>()
const defaultPendingStopIntent = new Map<string, "cancelled" | "paused">()
const depsPendingStopIntent = new WeakMap<
  AgentTaskRuntimeDeps,
  Map<string, "cancelled" | "paused">
>()

function inflightMapFor(providedDeps?: AgentTaskRuntimeDeps): Map<string, Promise<string>> {
  if (!providedDeps) return defaultInflightScheduleEnsures
  let map = depsInflightScheduleEnsures.get(providedDeps)
  if (!map) {
    map = new Map<string, Promise<string>>()
    depsInflightScheduleEnsures.set(providedDeps, map)
  }
  return map
}

function stopIntentMapFor(
  providedDeps?: AgentTaskRuntimeDeps
): Map<string, "cancelled" | "paused"> {
  if (!providedDeps) return defaultPendingStopIntent
  let map = depsPendingStopIntent.get(providedDeps)
  if (!map) {
    map = new Map<string, "cancelled" | "paused">()
    depsPendingStopIntent.set(providedDeps, map)
  }
  return map
}

async function ensureAgentTaskScheduleInner(
  taskId: string,
  deps: AgentTaskRuntimeDeps
): Promise<string> {
  const task = await deps.getTask(taskId)
  if (!task) throw new Error("Agent task not found")
  if (task.status === "cancelled" || task.status === "completed") {
    throw new AgentTaskStartDeniedError(task.status)
  }
  if (task.scheduledTaskId) return task.scheduledTaskId

  const deterministicId = agentTaskScheduleId(task.id)
  let createdId: string | undefined
  let createdFresh = false

  if (deps.getSchedule) {
    const existing = await deps.getSchedule(deterministicId)
    if (existing?.id) createdId = existing.id
  }

  if (!createdId) {
    const runAt = new Date(task.scheduledFor ?? deps.now() + 10 * 365 * 24 * 60 * 60 * 1_000)
    const projectId =
      task.projectId?.trim() || task.executionContext?.projectId?.trim() || undefined
    try {
      const scheduled = await deps.createTask({
        id: deterministicId,
        name: task.title,
        description: task.description,
        type: "agent",
        trigger: { type: "once", runAt },
        ...(projectId ? { projectId } : {}),
        workspaceResolved: true,
        payload: {
          prompt: task.description || task.title,
          characterId: task.agentId,
          agentTaskId: task.id,
          sessionTitle: task.title,
          ...(task.parentRunId ? { parentRunId: task.parentRunId } : {}),
          ...(task.executionContext ? { executionContext: task.executionContext } : {}),
        },
        config: {
          overlapPolicy: "skip",
          allowConcurrent: false,
          maxRuns: task.scheduledFor ? 1 : undefined,
          // A retry sends the whole instruction again, whatever the failed run
          // already did, and starts work after the task was reported failed.
          maxRetries: 0,
        },
        createdBy: { kind: "agent" },
        tags: ["agent-task", task.agentId, ...task.tags],
      })
      createdId = scheduled.id
      createdFresh = true
    } catch (error) {
      // A racing caller or a prior attempt that died before `bindSchedule`
      // may already have created the deterministic schedule row.
      const recovered =
        (await deps.getTask(taskId))?.scheduledTaskId ??
        (deps.getSchedule ? (await deps.getSchedule(deterministicId))?.id : undefined)
      if (!recovered) throw error
      createdId = recovered
    }
  }

  let winningId: string
  let refreshedAfterBind: AgentTask | undefined
  try {
    const bound = await deps.bindSchedule(task.id, createdId, deps.now())
    if (bound === null) {
      // Task became cancelled/completed while createTask was in flight: delete
      // the schedule so no active Scheduler row leaks onto a terminal task.
      await deps.deleteTask(createdId).catch((cleanupErr: unknown) => {
        loggers.scheduler.warn(
          "agent-tasks: failed to clean up orphaned schedule after terminal task",
          {
            taskId,
            scheduleId: createdId,
            error: formatErrorValue(cleanupErr),
          }
        )
      })
      throw new Error("Agent task ended before its schedule was bound")
    }
    if (typeof bound === "string" && bound.length > 0) {
      winningId = bound
      refreshedAfterBind = await deps.getTask(taskId)
    } else {
      refreshedAfterBind = await deps.getTask(taskId)
      if (
        refreshedAfterBind &&
        (refreshedAfterBind.status === "cancelled" || refreshedAfterBind.status === "completed")
      ) {
        await deps.deleteTask(createdId).catch((cleanupErr: unknown) => {
          loggers.scheduler.warn("agent-tasks: failed to clean up schedule after status race", {
            taskId,
            scheduleId: createdId,
            error: formatErrorValue(cleanupErr),
          })
        })
        throw new Error(`Agent task became ${refreshedAfterBind.status} before its schedule bound`)
      }
      winningId = refreshedAfterBind?.scheduledTaskId || createdId
    }
  } catch (error) {
    if (createdFresh) {
      await deps.deleteTask(createdId).catch((cleanupErr: unknown) => {
        loggers.scheduler.warn("agent-tasks: failed to roll back newly created schedule", {
          taskId,
          scheduleId: createdId,
          error: formatErrorValue(cleanupErr),
        })
      })
    }
    throw error
  }

  if (createdFresh && winningId !== createdId) {
    // Lost a cross-process bind race against another schedule id: delete our
    // orphan so cancel/pause on the task's bound schedule reaches every run.
    await deps.deleteTask(createdId).catch((cleanupErr: unknown) => {
      loggers.scheduler.warn("agent-tasks: failed to delete losing race schedule", {
        taskId,
        scheduleId: createdId,
        error: formatErrorValue(cleanupErr),
      })
    })
  }

  if (refreshedAfterBind?.status === "paused") {
    await deps.pauseTask(winningId).catch((pauseErr: unknown) => {
      loggers.scheduler.warn("agent-tasks: failed to mirror paused status onto schedule", {
        taskId,
        scheduleId: winningId,
        error: formatErrorValue(pauseErr),
      })
    })
  }

  return winningId
}

export async function ensureAgentTaskSchedule(
  taskId: string,
  providedDeps?: AgentTaskRuntimeDeps
): Promise<string> {
  const inflight = inflightMapFor(providedDeps)
  const pending = inflight.get(taskId)
  if (pending) return pending
  const deps = providedDeps ?? defaultDeps()
  const work = ensureAgentTaskScheduleInner(taskId, deps).finally(() => {
    if (inflight.get(taskId) === work) inflight.delete(taskId)
  })
  inflight.set(taskId, work)
  return work
}

export class AgentTaskRunChangedError extends Error {}

export interface AgentTaskRunReview {
  task: AgentTask
  schedule: ScheduledTask
  scope: DatabaseScopeSnapshot
  exception?: ManualRunException
}

function sameAgentTask(task: AgentTask, current: AgentTask | undefined) {
  return (
    current?.id === task.id &&
    current.agentId === task.agentId &&
    current.createdAt === task.createdAt &&
    current.scheduledFor === task.scheduledFor &&
    current.revision === task.revision
  )
}

function isUnscheduledPlaceholder(task: AgentTask, schedule: ScheduledTask, at: number) {
  return (
    task.scheduledFor === undefined &&
    schedule.trigger.type === "once" &&
    schedule.trigger.runAt !== undefined &&
    schedule.trigger.runAt.getTime() > at &&
    !schedule.trigger.nextRunOverride &&
    !schedule.endAt &&
    !schedule.config.maxRuns
  )
}

export async function reviewAgentTaskRun(task: AgentTask): Promise<AgentTaskRunReview> {
  const scope = captureDatabaseScope()
  const current = await getAgentTask(task.id)
  if (
    !scope.isActive() ||
    !sameAgentTask(task, current) ||
    current?.scheduledTaskId !== task.scheduledTaskId
  )
    throw new AgentTaskRunChangedError()
  await assertNotIssueOwned(current, { issueRunEnded })
  const id = task.scheduledTaskId ?? (await ensureAgentTaskSchedule(task.id))
  if (!scope.isActive()) throw new AgentTaskRunChangedError()
  const schedule = await schedulerDb.getTask(id)
  if (
    !scope.isActive() ||
    !schedule ||
    schedule.type !== "agent" ||
    schedule.payload?.agentTaskId !== task.id ||
    schedule.payload.characterId !== task.agentId
  )
    throw new AgentTaskRunChangedError()
  const now = Date.now()
  return {
    task,
    scope,
    schedule,
    exception: isUnscheduledPlaceholder(task, schedule, now)
      ? undefined
      : manualRunException(schedule, now),
  }
}

export async function runAgentTaskNow(
  target: string | AgentTaskRunReview,
  providedDeps?: AgentTaskRuntimeDeps
): Promise<unknown> {
  const taskId = typeof target === "string" ? target : target.task.id
  const review = typeof target === "string" ? undefined : target
  if (review && !review.scope.isActive()) throw new AgentTaskRunChangedError()
  // Pass `providedDeps` unmodified so production calls share the module-level
  // singleflight map rather than keying on a fresh `defaultDeps()` literal (R1-H1).
  const scheduledTaskId =
    review?.schedule.id ?? (await ensureAgentTaskSchedule(taskId, providedDeps))
  const pendingStop = stopIntentMapFor(providedDeps).get(taskId)
  if (pendingStop) {
    throw new Error(`Agent task cannot start while ${pendingStop}`)
  }
  const deps = providedDeps ?? defaultDeps()
  const latest = await deps.getTask(taskId)
  let expected: (TaskOccurrenceTarget & ManualRunCondition) | undefined
  if (review) {
    const now = deps.now()
    if (
      !review.scope.isActive() ||
      !sameAgentTask(review.task, latest) ||
      latest?.scheduledTaskId !== scheduledTaskId
    ) {
      throw new AgentTaskRunChangedError()
    }
    const placeholder = isUnscheduledPlaceholder(latest, review.schedule, now)
    if (!placeholder && !matchesManualRunException(review.schedule, review.exception, now)) {
      throw new AgentTaskRunChangedError()
    }
    expected = {
      ...taskOccurrenceTarget(review.schedule),
      expectedManualException:
        (placeholder ? manualRunException(review.schedule, now) : review.exception) ?? null,
    }
  }
  assertStartable(latest)
  const execution = expected
    ? await deps.runTaskNow(scheduledTaskId, expected)
    : await deps.runTaskNow(scheduledTaskId)
  if (!execution) {
    if (review) throw new AgentTaskRunChangedError()
    throw new Error("Agent task Scheduler execution did not start")
  }
  return execution
}

/**
 * Start an agent task and return as soon as the Scheduler accepted it.
 *
 * `runAgentTaskNow` resolves with the SETTLED execution, which can take as
 * long as the task's timeout. A caller that only needs to know the task is
 * on its way (the issue run bridge, which owns the issue's column from the
 * moment the engine accepts) uses this instead and watches the task row for
 * the outcome.
 */
export async function startAgentTaskNow(
  taskId: string,
  providedDeps?: AgentTaskRuntimeDeps
): Promise<AgentTaskStart> {
  const scheduledTaskId = await ensureAgentTaskSchedule(taskId, providedDeps)
  const pendingStop = stopIntentMapFor(providedDeps).get(taskId)
  if (pendingStop) {
    throw new Error(`Agent task cannot start while ${pendingStop}`)
  }
  const deps = providedDeps ?? defaultDeps()
  const task = await deps.getTask(taskId)
  assertStartable(task)
  await assertNotIssueOwned(task, deps)
  return deps.startTaskNow(scheduledTaskId)
}

/**
 * Bridge the Scheduler's settle-time `runTaskNow` to an accept-time answer
 * through its `onAccepted` hook. Exported for its own test.
 */
export function acceptedStart(
  runTaskNow: (
    taskId: string,
    opts: { onAccepted: (execution: TaskExecution) => void }
  ) => Promise<TaskExecution | null>,
  taskId: string
): Promise<AgentTaskStart> {
  return new Promise<AgentTaskStart>((resolve, reject) => {
    let answered = false
    const answer = (start: AgentTaskStart) => {
      if (answered) return
      answered = true
      resolve(start)
    }
    runTaskNow(taskId, {
      onAccepted: (execution) => answer({ executionId: execution.id, status: "running" }),
    })
      .then((execution) => {
        if (answered) return
        // No `onAccepted`: the start ended without running, or it was buffered.
        if (execution && execution.status === "pending") {
          answer({ executionId: execution.id, status: "queued" })
          return
        }
        if (execution && execution.status !== "skipped") {
          answer({ executionId: execution.id, status: "running" })
          return
        }
        answered = true
        reject(new AgentTaskNotStartedError())
      })
      .catch((error: unknown) => {
        if (answered) return
        answered = true
        reject(error)
      })
  })
}

/**
 * Load the task and refuse before any side effect when a person may not move
 * it to `to` from where it is NOW, so a stale button or a phone acting on an
 * old snapshot never pauses or deletes a Scheduler task and then fails the
 * status write.
 */
async function loadMovableTask(
  taskId: string,
  to: AgentTask["status"],
  deps: AgentTaskRuntimeDeps
): Promise<AgentTask> {
  const task = await deps.getTask(taskId)
  if (!task) throw new Error("Agent task not found")
  const verdict = guardAgentTaskMove(task.status, to)
  if (!verdict.allowed) throw new AgentTaskMoveDeniedError(verdict.reason)
  return task
}

export async function pauseAgentTask(
  taskId: string,
  providedDeps?: AgentTaskRuntimeDeps
): Promise<AgentTask["status"]> {
  return applyAgentTaskMove(taskId, "paused", providedDeps)
}

export async function resumeAgentTask(
  taskId: string,
  providedDeps?: AgentTaskRuntimeDeps
): Promise<AgentTask["status"]> {
  return applyAgentTaskMove(taskId, "pending", providedDeps)
}

export async function cancelAgentTask(
  taskId: string,
  providedDeps?: AgentTaskRuntimeDeps
): Promise<AgentTask["status"]> {
  return applyAgentTaskMove(taskId, "cancelled", providedDeps)
}

export type AgentTaskVerdictDenial = JudgeResultDenial

/**
 * Judge the result a task's attempt handed back. The issue the task ran for,
 * when it has one, is settled by the same verdict (ADR-0288 §3). Loaded when
 * used: the issue engine starts its tasks through this file.
 */
export async function judgeAgentTaskResult(
  input: ResultVerdictInput & { taskId: string; attemptId: string }
): Promise<JudgeResultOutcome> {
  const { judgeTaskResult } = await import("@/lib/issues/verdict")
  return judgeTaskResult(input)
}

export class AgentTaskScheduleActionError extends Error {
  constructor(readonly action: "pause" | "resume" | "cancel") {
    super(`Agent task Scheduler refused to ${action}`)
    this.name = "AgentTaskScheduleActionError"
  }
}

/**
 * One move door for the board, verdict buttons and paired clients. Scheduler
 * refusal cannot change the card's status. Placement is committed with status.
 * Answers the status the task has now: not `to` when its work ended before a
 * cancel reached it.
 */
export async function applyAgentTaskMove(
  taskId: string,
  to: AgentTask["status"],
  providedDeps?: AgentTaskRuntimeDeps,
  targetIndex?: number
): Promise<AgentTask["status"]> {
  // If schedule creation is currently in flight for this task, record our
  // stop intent immediately (so any racing `startAgentTaskNow` refuses to fire
  // once `ensureAgentTaskSchedule` finishes) and wait for the bind so we
  // delete/pause the newly bound schedule cleanly (R1-H2).
  const stopIntents = stopIntentMapFor(providedDeps)
  const recordedStop = to === "cancelled" || to === "paused"
  if (recordedStop) {
    stopIntents.set(taskId, to)
  }
  try {
    if (recordedStop) {
      const pendingEnsure = inflightMapFor(providedDeps).get(taskId)
      if (pendingEnsure) await pendingEnsure.catch(() => undefined)
    }
    const deps = providedDeps ?? defaultDeps()
    const task = await loadMovableTask(taskId, to, deps)
    if (task.status === to) return to
    const scheduleId = task.scheduledTaskId
    const resuming = to === "pending" && task.status === "paused" && scheduleId !== undefined
    if (scheduleId && to === "paused" && !(await deps.pauseTask(scheduleId))) {
      throw new AgentTaskScheduleActionError("pause")
    }
    if (scheduleId && to === "cancelled") {
      if (!(await deps.deleteTask(scheduleId))) {
        // A schedule an earlier attempt already removed leaves nothing to stop.
        const gone = deps.getSchedule && !(await deps.getSchedule(scheduleId))
        if (!gone) throw new AgentTaskScheduleActionError("cancel")
      }
      // The run settled its own task on the way out. One that finished first
      // keeps its outcome; there is nothing left to cancel.
      const ended = await deps.getTask(taskId)
      if (ended && !guardAgentTaskMove(ended.status, to).allowed) return ended.status
    }
    if (resuming) {
      const compensate = async (error: unknown): Promise<never> => {
        // Only disarm a failed handoff that is still paused. Never stop a new run.
        if ((await deps.getTask(taskId))?.status === "paused") {
          try {
            await deps.pauseTaskIfIdle(scheduleId)
          } catch (compensationError) {
            throw new AggregateError(
              [error, compensationError],
              "Agent task resume compensation failed"
            )
          }
        }
        throw error
      }
      let accepted: boolean
      try {
        accepted = await deps.resumeTask(scheduleId)
      } catch (error) {
        return compensate(error)
      }
      if (!accepted) throw new AgentTaskScheduleActionError("resume")
      try {
        await deps.moveTask(taskId, to, deps.now(), {
          expectedStatus: "paused",
          ...(targetIndex === undefined ? {} : { targetIndex }),
        })
      } catch (error) {
        return compensate(error)
      }
      return to
    }
    if (targetIndex === undefined) await deps.moveTask(taskId, to, deps.now())
    else await deps.moveTask(taskId, to, deps.now(), { targetIndex })
    return to
  } finally {
    if (recordedStop && stopIntents.get(taskId) === to) {
      stopIntents.delete(taskId)
    }
  }
}

export function reconcileAgentTaskRuntime(
  providedDeps?: AgentTaskRuntimeDeps
): Promise<{ interrupted: string[]; settled: string[] }> {
  const deps = providedDeps ?? defaultDeps()
  return deps.reconcile(async (executionId) => {
    const execution = await deps.getExecution(executionId)
    if (!execution) return null
    return {
      status: execution.status === "skipped" ? "cancelled" : execution.status,
      output: execution.output,
      error: execution.error,
    }
  }, deps.now())
}

async function issueRunEnded(taskId: string): Promise<boolean> {
  const { getIssueRunByTarget } = await import("@/lib/db/issue-runs")
  const run = await getIssueRunByTarget("agent-task", taskId)
  return run !== undefined && !isActiveIssueRunStatus(run.status)
}

function defaultDeps(): AgentTaskRuntimeDeps {
  const scheduler = getTaskScheduler()
  return {
    now: Date.now,
    getTask: getAgentTask,
    bindSchedule: bindAgentTaskSchedule,
    moveTask: moveAgentTask,
    getSchedule: (scheduledTaskId) => schedulerDb.getTask(scheduledTaskId),
    issueRunEnded,
    createTask: (input) => scheduler.createTask(input),
    runTaskNow: (...args) => scheduler.runTaskNow(...args),
    startTaskNow: (taskId) => acceptedStart((id, opts) => scheduler.runTaskNow(id, opts), taskId),
    pauseTask: (taskId) => scheduler.pauseTask(taskId),
    pauseTaskIfIdle: (taskId) => scheduler.pauseTaskIfIdle(taskId),
    resumeTask: (taskId) => scheduler.resumeTask(taskId),
    deleteTask: (taskId) => scheduler.deleteTask(taskId, { confirmStop: true }),
    getExecution: (executionId) => schedulerDb.getExecution(executionId),
    reconcile: reconcileAgentTaskAttempts,
  }
}
