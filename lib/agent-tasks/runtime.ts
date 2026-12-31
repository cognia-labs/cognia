import type { CancelExecutionOutcome } from "@cognia/plugin-contract/lib/scheduler/task-scheduler"
import type {
  CreateScheduledTaskInput,
  ScheduledTask,
  ScheduledTaskStatus,
  TaskExecution,
} from "@/types/scheduler"
import { nanoid } from "nanoid"
import { loggers } from "@cognia/logging"
import { formatErrorValue } from "@/lib/error/serialize-error"
import type { AgentTask } from "@/types/agent/agent-task"
import {
  addAgentTaskComment,
  agentTaskAttemptRunId,
  type AgentTaskMoveOptions,
  bindAgentTaskSchedule,
  getAgentTask,
  listAgentTaskAttempts,
  moveAgentTask,
  prepareNextAgentTaskAttempt,
  reconcileAgentTaskAttempts,
  requestAgentTaskPause,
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
  ContinueIssueWorkOutcome,
  IssueWorkDenial,
  JudgeResultDenial,
  JudgeResultOutcome,
  ResultVerdictInput,
} from "@/lib/issues/verdict"
import {
  isActiveIssueRunStatus,
  type IssueActor,
  type IssueRun,
  type WorkContinuationKind,
} from "@cognia/plugin-contract/types/issues/index"
import { AgentTaskDesktopError, assertDesktopFree, worksOnDesktop } from "./desktop"
import { guardAgentTaskMove, type AgentTaskMoveDenial } from "./state-machine"
import { assertTaskWindowOpen } from "./task-window"

export { hasOutstandingStart } from "./outstanding-start"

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

/** The agent has not stopped yet. The request stands, and the task follows once it has. */
export class AgentTaskStillRunningError extends Error {
  constructor() {
    super("The agent has not stopped yet")
    this.name = "AgentTaskStillRunningError"
  }
}

/** The run of an issue a failed or waiting task belonged to, when that run has ended. */
async function endedIssueRunOf(
  task: AgentTask | undefined,
  deps: Pick<AgentTaskRuntimeDeps, "getIssueRun">
): Promise<IssueRun | undefined> {
  if (!task || !(task.status === "failed" || task.nextAttempt)) return undefined
  const run = await deps.getIssueRun?.(task.id)
  return run && !isActiveIssueRunStatus(run.status) ? run : undefined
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
  getSchedule?: (
    scheduledTaskId: string
  ) => Promise<{ id: string; status?: ScheduledTaskStatus } | null | undefined>
  /** The newest issue run whose work this task is. */
  getIssueRun?: (taskId: string) => Promise<IssueRun | undefined>
  /** Start another run of the issue that goes on from this one. */
  continueIssueWork?: (input: {
    runId: string
    attemptId: string
    kind: WorkContinuationKind
    by: IssueActor
    confirmed?: true
    reason?: string
  }) => Promise<ContinueIssueWorkOutcome>
  prepareNext: typeof prepareNextAgentTaskAttempt
  requestPause: typeof requestAgentTaskPause
  /** Ask the run to stop. The attempt settles once it has. */
  stopExecution: (executionId: string, scheduledTaskId?: string) => Promise<CancelExecutionOutcome>
  /** Wait between two looks at a task that is stopping. */
  wait: (ms: number) => Promise<void>
  createTask: (input: CreateScheduledTaskInput) => Promise<{ id: string }>
  runTaskNow: (
    taskId: string,
    options?: Partial<TaskOccurrenceTarget & ManualRunCondition> & { onAccepted?: () => void }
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
  /** Whether the task works in a window of the desktop, which one task has at a time. */
  worksOnDesktop?: typeof worksOnDesktop
  /** Rejects with `AgentTaskDesktopError` while another task has it, or the window is gone. */
  assertDesktopReady?: (task: AgentTask) => Promise<void>
  /** The execution a start of the schedule waits as, until it gets a slot. */
  waitingStart?: (scheduledTaskId: string) => Promise<string | undefined>
  /** Let the Scheduler read the verdicts it has not told anybody of yet. */
  settleAcceptances?: () => Promise<void>
  reconcile: typeof reconcileAgentTaskAttempts
}

/** What the Scheduler said when it accepted an agent task's start. */
export interface AgentTaskStart {
  /** Absent when the issue the task belongs to started it. */
  executionId?: string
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
  if (task.scheduledTaskId) {
    // Somebody may have deleted it from the schedule list since the last attempt.
    const gone = deps.getSchedule && !(await deps.getSchedule(task.scheduledTaskId))
    if (!gone) return task.scheduledTaskId
  }

  const deterministicId = agentTaskScheduleId(task.id)
  let createdId: string | undefined
  let createdFresh = false

  if (deps.getSchedule) {
    const existing = await deps.getSchedule(deterministicId)
    if (existing?.id) createdId = existing.id
  }

  if (!createdId) {
    // A deleted schedule is made again for a start by hand. Its own time is over.
    const scheduledFor = task.scheduledTaskId ? undefined : task.scheduledFor
    const runAt = new Date(scheduledFor ?? deps.now() + 10 * 365 * 24 * 60 * 60 * 1_000)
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
          maxRuns: scheduledFor ? 1 : undefined,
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
  if (await endedIssueRunOf(current, { getIssueRun: issueRunOfTask })) {
    throw new AgentTaskIssueOwnedError()
  }
  const id = await ensureAgentTaskSchedule(task.id)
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
  const execution = await startInTurn(latest, deps, (onAccepted) =>
    deps.runTaskNow(scheduledTaskId, { ...expected, ...(onAccepted ? { onAccepted } : {}) })
  )
  if (!execution) {
    if (review) throw new AgentTaskRunChangedError()
    throw new Error("Agent task Scheduler execution did not start")
  }
  return execution
}

/**
 * Start a task because a person asked. Work an issue started belongs to that
 * issue's runs: once its run has ended, only a task that is to go on from an
 * earlier attempt can start here, as another run of the issue.
 */
export async function startAgentTaskNow(
  taskId: string,
  providedDeps?: AgentTaskRuntimeDeps
): Promise<AgentTaskStart> {
  const deps = providedDeps ?? defaultDeps()
  const task = await deps.getTask(taskId)
  const issueRun = await endedIssueRunOf(task, deps)
  if (!issueRun) return dispatchAgentTask(taskId, providedDeps)
  const next = task?.nextAttempt
  if (!next || !deps.continueIssueWork) throw new AgentTaskIssueOwnedError()
  const continued = await deps.continueIssueWork({ ...next, runId: issueRun.id })
  if (!continued.ok) throw new AgentTaskNotStartedError()
  return { status: continued.start }
}

/**
 * Hand a task to the Scheduler and return as soon as it accepted.
 *
 * `runAgentTaskNow` resolves with the SETTLED execution, which can take as
 * long as the task's timeout. A caller that only needs to know the task is
 * on its way (the issue run bridge, which owns the issue's column from the
 * moment the engine accepts) uses this instead and watches the task row for
 * the outcome.
 */
export async function dispatchAgentTask(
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
  // Asked again, it keeps its place in the queue.
  const waiting = await deps.waitingStart?.(scheduledTaskId)
  if (waiting) return { executionId: waiting, status: "queued" }
  return startInTurn(task, deps, () => deps.startTaskNow(scheduledTaskId))
}

/** Resolves once the last start of a desktop task was accepted or refused. */
let desktopStart: Promise<void> = Promise.resolve()

/**
 * Start a task. Those that need the desktop start one after the other, so that
 * two cannot both find it free. `onAccepted` lets the next one look, for a start
 * that answers only when the work is over.
 */
async function startInTurn<T>(
  task: AgentTask | undefined,
  deps: AgentTaskRuntimeDeps,
  start: (onAccepted?: () => void) => Promise<T>
): Promise<T> {
  if (!task || !(await deps.worksOnDesktop?.(task))) return start()
  const before = desktopStart
  let next = () => {}
  desktopStart = new Promise((resolve) => (next = resolve))
  try {
    await before
    await deps.assertDesktopReady?.(task)
    return await start(next)
  } finally {
    next()
  }
}

/** Take back a start that still waits for a slot. The task stays as it is. */
export async function withdrawAgentTaskStart(
  taskId: string,
  providedDeps?: AgentTaskRuntimeDeps
): Promise<void> {
  const deps = providedDeps ?? defaultDeps()
  const scheduleId = (await deps.getTask(taskId))?.scheduledTaskId
  const waiting = scheduleId && (await deps.waitingStart?.(scheduleId))
  if (waiting) await deps.stopExecution(waiting, scheduleId)
}

export interface ContinueAgentTaskInput {
  taskId: string
  /** The attempt the person had in front of them. */
  attemptId: string
  kind: WorkContinuationKind
  /** A person, or the agent that supervises the work (ADR-0288 §13). */
  by: IssueActor
  /** A person confirmed what the agent asked for. */
  confirmed?: true
  /** What has to change. Required to rework a result and to open accepted work again. */
  reason?: string
}

/** `not-started`: the decision is kept, and the task waits in pending for another start. */
export type ContinueAgentTaskDenial =
  | IssueWorkDenial
  | "not-started"
  /** It cannot use the desktop now. Nothing changed. */
  | AgentTaskDesktopError["reason"]
  /** The issue the work belongs to cannot run again right now. */
  | "issue-refused"

/**
 * Go on from an attempt: a paused or unfinished one, a result that is sent
 * back, or accepted work that is opened again (ADR-0288 §4, §8). Every time it
 * is another attempt, in the same conversation when that still exists.
 */
export async function continueAgentTask(
  input: ContinueAgentTaskInput,
  providedDeps?: AgentTaskRuntimeDeps
): Promise<
  | { ok: true; start: AgentTaskStart["status"] }
  /** `message` names the task in the way, or the application whose window is gone. */
  | { ok: false; reason: ContinueAgentTaskDenial; message?: string }
> {
  const deps = providedDeps ?? defaultDeps()
  const { taskId, ...how } = input
  const task = await deps.getTask(taskId)
  if (!task) return { ok: false, reason: "not-found" }
  const run = await deps.getIssueRun?.(taskId)
  // While that run is still going (its attempt is paused), the next attempt is part of it.
  if (run && !isActiveIssueRunStatus(run.status) && deps.continueIssueWork) {
    return deps.continueIssueWork({ ...how, runId: run.id })
  }
  try {
    await deps.assertDesktopReady?.(task)
  } catch (error) {
    if (error instanceof AgentTaskDesktopError) {
      return { ok: false, reason: error.reason, message: error.what }
    }
    throw error
  }
  const prepared = await deps.prepareNext(input)
  if (!prepared.ok) return prepared
  if (input.kind === "rework") await announceTaskVerdict(taskId)
  try {
    await resumeSchedule(task.scheduledTaskId, deps)
    return { ok: true, start: (await dispatchAgentTask(taskId, providedDeps)).status }
  } catch (error) {
    loggers.scheduler.warn("agent-tasks: the next attempt did not start", {
      taskId,
      error: formatErrorValue(error),
    })
    return { ok: false, reason: "not-started" }
  }
}

export type AgentTaskMessageDenial = "no-running-attempt" | "not-delivered"

/**
 * Say something to the agent while it works on a task (ADR-0288 §14). It goes
 * through the run's own control door, and is kept with the task only once the
 * agent's turn took it. What an assistant says is marked as its own, for the
 * agent and in the conversation, where it would read as the person's words.
 */
export async function messageAgentTask(
  taskId: string,
  text: string,
  by: IssueActor = { kind: "human" }
): Promise<{ ok: true; commentId: string } | { ok: false; reason: AgentTaskMessageDenial }> {
  const task = await getAgentTask(taskId)
  const attemptId = task?.activeAttemptId
  // One that is stopping has nobody left to read it.
  if (!attemptId || task.pauseRequestedAt !== undefined) {
    return { ok: false, reason: "no-running-attempt" }
  }
  const [{ executeRunControlCommand }, { getExecutionRun }, operator] = await Promise.all([
    import("@/lib/execution/run-control"),
    import("@/lib/db/execution-runs"),
    import("@/lib/execution/local-operator"),
  ])
  const run = await getExecutionRun(agentTaskAttemptRunId(attemptId))
  if (!run?.latestSnapshot?.allowedActions.includes("steer")) {
    return { ok: false, reason: "no-running-attempt" }
  }
  const commentId = `agent-task-comment:${nanoid()}`
  const assisted = by.kind === "agent"
  const actor = assisted ? operator.supervisingAgentActor(by.label) : operator.localConsoleActor()
  const sent = await executeRunControlCommand(
    {
      runId: run.id,
      action: "steer",
      steerMessage: assisted ? `The agent that gave you this task says:\n\n${text}` : text,
      idempotencyKey: `task-board:${run.id}:steer:${commentId}`,
      expectedRevision: run.currentRevision,
      actor,
    },
    { operatorIds: [actor.platformIdentityId!] }
  )
  if (!sent.accepted) return { ok: false, reason: "not-delivered" }
  await addAgentTaskComment(taskId, {
    id: commentId,
    author: assisted ? "agent" : "user",
    text,
    sentTo: "agent",
    attemptId,
  })
  return { ok: true, commentId }
}

/** Arm a paused schedule again. One whose time has passed only runs when asked. */
async function resumeSchedule(
  scheduleId: string | undefined,
  deps: AgentTaskRuntimeDeps
): Promise<void> {
  if (!scheduleId || (await deps.getSchedule?.(scheduleId))?.status !== "paused") return
  if (await deps.resumeTask(scheduleId)) return
  if ((await deps.getSchedule?.(scheduleId))?.status === "paused") {
    throw new AgentTaskScheduleActionError("resume")
  }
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
        // No `onAccepted`: the start was buffered, or it ended without running,
        // also as `failed` when this computer cannot run agents.
        if (execution?.status === "pending") {
          answer({ executionId: execution.id, status: "queued" })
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

/** How long a person's stop waits for the agent before it says it is still running. */
export const AGENT_TASK_STOP_WAIT_MS = 10_000
const STOP_LOOK_MS = 100

/**
 * Pause the attempt that runs (ADR-0288 §8): remember the request, stop its
 * run, and answer once the attempt has settled. It is `paused` only then. Work
 * that finished before the stop reached it keeps its own outcome, which is the
 * status answered.
 */
async function pauseRunningAttempt(
  task: AgentTask,
  deps: AgentTaskRuntimeDeps
): Promise<AgentTask["status"]> {
  const attemptId = task.activeAttemptId
  const settled = async () => {
    const now = await deps.getTask(task.id)
    return now && now.activeAttemptId === attemptId ? undefined : now
  }
  const attempt = attemptId && (await deps.requestPause(task.id, attemptId, deps.now()))
  if (!attempt) return (await settled())?.status ?? task.status
  const stop = attempt.schedulerExecutionId
    ? await deps.stopExecution(attempt.schedulerExecutionId, task.scheduledTaskId)
    : undefined
  const looks =
    stop?.cancelled || stop?.reason === "requested" ? AGENT_TASK_STOP_WAIT_MS / STOP_LOOK_MS : 0
  for (let look = 0; ; look += 1) {
    const now = await settled()
    if (now) return now.status
    if (look >= looks) break
    await deps.wait(STOP_LOOK_MS)
  }
  // No run holds it here. One that is gone is settled from its record.
  if (!stop?.cancelled) await reconcileAgentTaskRuntime(deps)
  const now = await settled()
  if (now) return now.status
  throw new AgentTaskStillRunningError()
}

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
    if (to === "paused") {
      if (
        scheduleId &&
        !(await deps.pauseTask(scheduleId)) &&
        // One whose time has passed starts nothing any more.
        (await deps.getSchedule?.(scheduleId))?.status !== "expired"
      ) {
        throw new AgentTaskScheduleActionError("pause")
      }
      if (task.activeAttemptId) {
        const now = await pauseRunningAttempt(task, deps)
        if (now === "paused" && targetIndex !== undefined) {
          await deps.moveTask(taskId, to, deps.now(), { targetIndex })
        }
        return now
      }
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
      if (!accepted && (await deps.getSchedule?.(scheduleId))?.status !== "expired") {
        throw new AgentTaskScheduleActionError("resume")
      }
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

/**
 * Tell what waits for a task's work that a person judged it (ADR-0288 §9). The
 * verdict stands whatever comes of this; the next start-up reads it again.
 */
export async function announceTaskVerdict(taskId: string): Promise<void> {
  try {
    const judged = (await listAgentTaskAttempts(taskId)).filter(({ verdict }) => verdict).at(-1)
    if (judged?.schedulerExecutionId) {
      await getTaskScheduler().settleAcceptance(judged.schedulerExecutionId)
    }
  } catch (error) {
    loggers.scheduler.error("agent-tasks: could not tell the Scheduler of a verdict", {
      taskId,
      error: formatErrorValue(error),
    })
  }
}

export async function reconcileAgentTaskRuntime(
  providedDeps?: AgentTaskRuntimeDeps
): Promise<{ interrupted: string[]; settled: string[] }> {
  const deps = providedDeps ?? defaultDeps()
  const reconciled = await deps.reconcile(async (executionId) => {
    const execution = await deps.getExecution(executionId)
    if (!execution) return null
    return {
      status: execution.status === "skipped" ? "cancelled" : execution.status,
      output: execution.output,
      error: execution.error,
      terminalReason: execution.terminalReason,
    }
  }, deps.now())
  await deps.settleAcceptances?.()
  return reconciled
}

async function issueRunOfTask(taskId: string): Promise<IssueRun | undefined> {
  const { getIssueRunByTarget } = await import("@/lib/db/issue-runs")
  return getIssueRunByTarget("agent-task", taskId)
}

/** A delete that ran out of its wait says so in words only the Scheduler writes. */
function stillRunning(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("scheduled_task_still_running")
}

function defaultDeps(): AgentTaskRuntimeDeps {
  const scheduler = getTaskScheduler()
  return {
    now: Date.now,
    getTask: getAgentTask,
    bindSchedule: bindAgentTaskSchedule,
    moveTask: moveAgentTask,
    getSchedule: (scheduledTaskId) => schedulerDb.getTask(scheduledTaskId),
    // A run the bridge has not read the end of yet is settled first.
    getIssueRun: async (taskId) => {
      const run = await issueRunOfTask(taskId)
      if (!run || !isActiveIssueRunStatus(run.status)) return run
      const { reconcileIssueRuns } = await import("@/lib/issues/run/registry")
      await reconcileIssueRuns()
      return issueRunOfTask(taskId)
    },
    continueIssueWork: async (input) => {
      const { continueIssueWork } = await import("@/lib/issues/verdict")
      return continueIssueWork(input)
    },
    prepareNext: prepareNextAgentTaskAttempt,
    requestPause: requestAgentTaskPause,
    stopExecution: (executionId, taskId) => scheduler.cancelExecution(executionId, taskId),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    createTask: (input) => scheduler.createTask(input),
    runTaskNow: (...args) => scheduler.runTaskNow(...args),
    startTaskNow: (taskId) => acceptedStart((id, opts) => scheduler.runTaskNow(id, opts), taskId),
    pauseTask: (taskId) => scheduler.pauseTask(taskId),
    pauseTaskIfIdle: (taskId) => scheduler.pauseTaskIfIdle(taskId),
    resumeTask: (taskId) => scheduler.resumeTask(taskId),
    deleteTask: async (taskId) => {
      try {
        return await scheduler.deleteTask(taskId, { confirmStop: true })
      } catch (error) {
        throw stillRunning(error) ? new AgentTaskStillRunningError() : error
      }
    },
    getExecution: (executionId) => schedulerDb.getExecution(executionId),
    worksOnDesktop,
    assertDesktopReady: async (task) => {
      await assertDesktopFree(task)
      await assertTaskWindowOpen(task)
    },
    waitingStart: async (id) => (await schedulerDb.getWaitingStarts([id])).get(id),
    settleAcceptances: () => scheduler.settleAcceptances(),
    reconcile: reconcileAgentTaskAttempts,
  }
}
