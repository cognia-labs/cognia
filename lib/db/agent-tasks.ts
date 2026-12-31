import Dexie from "dexie"
import { nanoid } from "nanoid"
import type {
  AgentTask,
  AgentTaskApprovalPolicy,
  AgentTaskAttempt,
  AgentTaskComment,
  AgentTaskContinuation,
  AgentTaskPriority,
  AgentTaskStatus,
} from "@/types/agent/agent-task"
import { deriveDependencyStatus, guardAgentTaskMove } from "@/lib/agent-tasks/state-machine"
import { sortAgentTaskColumn } from "@/lib/agent-tasks/board-model"
import {
  attemptErrorCode,
  readAttemptResult,
  RESULT_VERDICT_REASON_MAX,
  resultPreviewOf,
} from "@/lib/agent-tasks/attempt-result"
import { reviewOf, type AttemptRecord } from "@/lib/agent-tasks/attempt-review"
import type {
  IssueActor,
  ResultVerdict,
  ResultVerdictOutcome,
  WorkContinuationKind,
} from "@cognia/plugin-contract/types/issues/index"
import { loggers } from "@cognia/logging"
import { getExecutionRun, listExecutionRunEvents } from "./execution-runs"
import { getDb } from "./schema"

const log = loggers.store

const MAX_COMMENTS = 100
const MAX_COMMENT_CHARS = 4_000

export interface CreateAgentTaskInput {
  id?: string
  agentId: string
  projectId?: string
  title: string
  description: string
  priority?: AgentTaskPriority
  dependencies?: string[]
  tags?: string[]
  order?: number
  approvalPolicy?: AgentTaskApprovalPolicy
  scheduledFor?: number
  /** The run every attempt runs under as a child (ADR-0264 §5). */
  parentRunId?: string
  /** Where the attempts run (a delivery's isolated workspace). */
  executionContext?: AgentTask["executionContext"]
  /** The conversation the first attempt runs in. */
  conversationId?: string
  /** The assistant's conversation that asked for the work (ADR-0288 §13). */
  dispatchedBy?: AgentTask["dispatchedBy"]
  now?: number
}

/** A form takes its task's id up front, so pressing create again cannot make a second task. */
export function newAgentTaskId(): string {
  return `agent-task:${nanoid()}`
}

/**
 * Create a task. Creating again with the `id` of a task that exists answers
 * that task unchanged, so submitting one form twice makes one card.
 */
export async function createAgentTask(input: CreateAgentTaskInput): Promise<AgentTask> {
  return getDb().transaction("rw", getDb().agentTasks, async () => {
    const existing = input.id ? await getDb().agentTasks.get(input.id) : undefined
    if (!existing) return addAgentTask(input)
    if (existing.agentId !== input.agentId) throw new Error("Agent task id is already taken")
    return existing
  })
}

async function addAgentTask(input: CreateAgentTaskInput): Promise<AgentTask> {
  const now = input.now ?? Date.now()
  const dependencies = [...new Set(input.dependencies ?? [])]
  const dependencyRows = await getDb().agentTasks.bulkGet(dependencies)
  if (dependencyRows.some((row) => row && row.agentId !== input.agentId)) {
    throw new Error("Agent task dependencies must belong to the same Agent")
  }
  if (dependencyRows.some((row) => row?.status === "cancelled")) {
    throw new Error("Agent task dependencies must not be cancelled")
  }
  const status = deriveDependencyStatus(
    "pending",
    dependencyRows.map((row) => row?.status ?? "pending")
  )
  const task: AgentTask = {
    id: input.id ?? newAgentTaskId(),
    agentId: input.agentId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    title: input.title.trim(),
    description: input.description.trim(),
    status,
    priority: input.priority ?? "normal",
    dependencies,
    tags: [...new Set(input.tags ?? [])],
    order: input.order ?? 0,
    approvalPolicy: input.approvalPolicy ?? "on-risk",
    ...(input.scheduledFor ? { scheduledFor: input.scheduledFor } : {}),
    ...(input.parentRunId?.trim() ? { parentRunId: input.parentRunId.trim() } : {}),
    ...(input.executionContext ? { executionContext: input.executionContext } : {}),
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    ...(input.dispatchedBy ? { dispatchedBy: input.dispatchedBy } : {}),
    latestAttemptNo: 0,
    comments: [],
    createdAt: now,
    updatedAt: now,
    revision: 1,
  }
  if (!task.title) throw new Error("Agent task title is required")
  await getDb().agentTasks.add(task)
  return task
}

export function getAgentTask(id: string): Promise<AgentTask | undefined> {
  return getDb().agentTasks.get(id)
}

export async function listAgentTasks(agentId: string): Promise<AgentTask[]> {
  return getDb().agentTasks.where("agentId").equals(agentId).sortBy("updatedAt")
}

/**
 * Every task stamped with the workspace id — feeds the issue board's
 * `agent-task` federated source. Rows created before tasks carried
 * `projectId` are (correctly) not workspace-scoped and are not returned.
 */
export async function listAgentTasksByProject(projectId: string): Promise<AgentTask[]> {
  return getDb().agentTasks.where("projectId").equals(projectId).sortBy("updatedAt")
}

/** The tasks an assistant started from this conversation, first to latest. */
export async function listAgentTasksStartedFrom(sessionId: string): Promise<AgentTask[]> {
  const tasks = await getDb()
    .agentTasks.filter((task) => task.dispatchedBy?.sessionId === sessionId)
    .toArray()
  return tasks.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

export function getAgentTaskAttempt(id: string): Promise<AgentTaskAttempt | undefined> {
  return getDb().agentTaskAttempts.get(id)
}

export function listAgentTaskAttempts(taskId: string): Promise<AgentTaskAttempt[]> {
  return getDb().agentTaskAttempts.where("taskId").equals(taskId).sortBy("attemptNo")
}

/**
 * Atomically bind a Scheduler task id onto an AgentTask if none is bound yet.
 * Returns the winning `scheduledTaskId` (the existing one if a concurrent
 * caller already bound one, otherwise `scheduledTaskId`), or `null` when the
 * task became terminal (`cancelled` / `completed`) before binding so the
 * caller can immediately delete the orphaned schedule (R1-H2).
 */
export async function bindAgentTaskSchedule(
  taskId: string,
  scheduledTaskId: string,
  now = Date.now()
): Promise<string | null> {
  return getDb().transaction("rw", getDb().agentTasks, async () => {
    const task = await getDb().agentTasks.get(taskId)
    if (!task) throw new Error("Agent task not found")
    if (task.scheduledTaskId) return task.scheduledTaskId
    if (task.status === "cancelled" || task.status === "completed") return null
    await getDb().agentTasks.update(taskId, {
      scheduledTaskId,
      updatedAt: now,
    })
    return scheduledTaskId
  })
}

/** Unblock what waited for a task that just completed. */
async function releaseDependents(done: Pick<AgentTask, "id" | "agentId">, now: number) {
  const waiting = await getDb()
    .agentTasks.where("[agentId+status]")
    .equals([done.agentId, "blocked"])
    .filter((task) => task.dependencies.includes(done.id))
    .toArray()
  for (const task of waiting) await refreshBlocked(task, now)
}

/** Make tasks nobody started yet wait again for one that was opened again. */
async function holdDependents(reopened: Pick<AgentTask, "id" | "agentId">, now: number) {
  const ready = await getDb()
    .agentTasks.where("[agentId+status]")
    .equals([reopened.agentId, "pending"])
    .filter((task) => task.dependencies.includes(reopened.id))
    .toArray()
  for (const task of ready) await refreshBlocked(task, now)
}

/**
 * Put a task whose dependencies changed in the column they give it. Only one
 * nobody has started yet moves.
 */
async function refreshBlocked(task: AgentTask, now: number): Promise<AgentTask> {
  const rows = await getDb().agentTasks.bulkGet(task.dependencies)
  const status = deriveDependencyStatus(
    task.status,
    rows.map((row) => row?.status ?? "pending")
  )
  if (status === task.status) return task
  const next: AgentTask = { ...task, status, updatedAt: now, revision: task.revision + 1 }
  await getDb().agentTasks.put(next)
  return next
}

/**
 * Stop waiting for `dependencyId`: the way out when it was cancelled or is no
 * longer needed. The task moves to pending when that was the last thing in its
 * way; a person still starts it (ADR-0288 §11).
 */
export async function removeAgentTaskDependency(
  taskId: string,
  dependencyId: string,
  now = Date.now()
): Promise<AgentTask> {
  return getDb().transaction("rw", getDb().agentTasks, async () => {
    const task = await getDb().agentTasks.get(taskId)
    if (!task) throw new Error("Agent task not found")
    if (!task.dependencies.includes(dependencyId)) return task
    const next: AgentTask = {
      ...task,
      dependencies: task.dependencies.filter((id) => id !== dependencyId),
      updatedAt: now,
      revision: task.revision + 1,
    }
    await getDb().agentTasks.put(next)
    return refreshBlocked(next, now)
  })
}

export interface AgentTaskMoveOptions {
  targetIndex?: number
  /** A resumed Scheduler may have already advanced the task. Never rewind it. */
  expectedStatus?: AgentTaskStatus
}

export async function moveAgentTask(
  taskId: string,
  to: AgentTaskStatus,
  now = Date.now(),
  options: AgentTaskMoveOptions = {}
): Promise<AgentTask> {
  return getDb().transaction("rw", getDb().agentTasks, getDb().agentTaskAttempts, async () => {
    const task = await getDb().agentTasks.get(taskId)
    if (!task) throw new Error("Agent task not found")
    if (options.expectedStatus !== undefined && task.status !== options.expectedStatus) return task
    const verdict = guardAgentTaskMove(task.status, to)
    if (!verdict.allowed) throw new Error(`Agent task move denied: ${verdict.reason}`)
    if (task.status === to && options.targetIndex === undefined) return task

    if (task.activeAttemptId && (to === "paused" || to === "cancelled")) {
      await getDb().agentTaskAttempts.update(task.activeAttemptId, {
        status: to,
        completedAt: now,
        updatedAt: now,
      })
    }
    const next: AgentTask = {
      ...task,
      status: to,
      activeAttemptId: undefined,
      pauseRequestedAt: undefined,
      ...(to === "paused" && task.activeAttemptId
        ? { nextAttempt: continuationOf(task.activeAttemptId, now) }
        : to === "cancelled"
          ? { nextAttempt: undefined }
          : {}),
      updatedAt: now,
      revision: task.revision + 1,
    }
    if (options.targetIndex === undefined) {
      await getDb().agentTasks.put(next)
      return next
    }
    const column = sortAgentTaskColumn(
      (await getDb().agentTasks.where("agentId").equals(task.agentId).toArray()).filter(
        (row) => row.status === to && row.id !== taskId
      )
    )
    const index = Math.max(0, Math.min(options.targetIndex, column.length))
    const placed = { ...next, order: index }
    column.splice(index, 0, placed)
    await getDb().agentTasks.bulkPut(
      column.flatMap((row, order) => {
        if (row.id === taskId) return [placed]
        return row.order === order
          ? []
          : [{ ...row, order, updatedAt: now, revision: row.revision + 1 }]
      })
    )
    return placed
  })
}

/** What a paused attempt leaves for the next one: go on in its conversation. */
function continuationOf(attemptId: string, at: number): AgentTaskContinuation {
  return { attemptId, kind: "continue", by: { kind: "human" }, at }
}

/**
 * Remember that a person asked the running attempt to pause, before anything
 * stops it: whoever settles the attempt then knows a pause from a cancel, also
 * after a restart. Answers the attempt, or `undefined` when it is not the
 * running one any more.
 */
export async function requestAgentTaskPause(
  taskId: string,
  attemptId: string,
  now = Date.now()
): Promise<AgentTaskAttempt | undefined> {
  return getDb().transaction("rw", getDb().agentTasks, getDb().agentTaskAttempts, async () => {
    const task = await getDb().agentTasks.get(taskId)
    if (task?.activeAttemptId !== attemptId) return undefined
    if (task.pauseRequestedAt === undefined) {
      await getDb().agentTasks.put({
        ...task,
        pauseRequestedAt: now,
        updatedAt: now,
        revision: task.revision + 1,
      })
    }
    return getDb().agentTaskAttempts.get(attemptId)
  })
}

/**
 * Persist a same-column reorder: the board computes the renumbered `order`
 * of every card that moved (`reorderAgentTaskColumn`), and this writes them
 * in one transaction. Every task must exist and belong to one Agent, so a
 * stale board can never shuffle another Agent's column.
 */
export async function reorderAgentTasks(
  changes: ReadonlyArray<{ id: string; order: number }>,
  now = Date.now()
): Promise<void> {
  if (changes.length === 0) return
  await getDb().transaction("rw", getDb().agentTasks, async () => {
    const rows = await getDb().agentTasks.bulkGet(changes.map((change) => change.id))
    const next: AgentTask[] = []
    rows.forEach((row, index) => {
      if (!row) throw new Error("Agent task not found")
      next.push({ ...row, order: changes[index].order, updatedAt: now, revision: row.revision + 1 })
    })
    if (new Set(next.map((row) => row.agentId)).size > 1) {
      throw new Error("Agent task reorder must stay within one Agent")
    }
    if (new Set(next.map((row) => row.status)).size > 1) {
      throw new Error("Agent task reorder must stay within one column")
    }
    await getDb().agentTasks.bulkPut(next)
  })
}

export async function addAgentTaskComment(
  taskId: string,
  comment: Omit<AgentTaskComment, "createdAt">,
  now = Date.now()
): Promise<AgentTaskComment> {
  const row: AgentTaskComment = {
    ...comment,
    text: comment.text.trim().slice(0, MAX_COMMENT_CHARS),
    createdAt: now,
  }
  if (!row.text) throw new Error("Agent task comment is required")
  await getDb().transaction("rw", getDb().agentTasks, async () => {
    const task = await getDb().agentTasks.get(taskId)
    if (!task) throw new Error("Agent task not found")
    await getDb().agentTasks.put({
      ...task,
      comments: [...task.comments, row].slice(-MAX_COMMENTS),
      updatedAt: now,
      revision: task.revision + 1,
    })
  })
  return row
}

/**
 * The execution run an attempt runs as (ADR-0288 §1). It follows from the
 * attempt's id, so the attempt names its run before the run is written, and a
 * start that is tried again finds the same one.
 */
export function agentTaskAttemptRunId(attemptId: string): string {
  return `execution:${attemptId}`
}

export async function beginAgentTaskAttempt(
  taskId: string,
  input: {
    id?: string
    sessionId?: string
    /** The Scheduler execution that runs this attempt; recovery settles it from there. */
    schedulerExecutionId?: string
    now?: number
  } = {}
): Promise<AgentTaskAttempt> {
  const now = input.now ?? Date.now()
  return getDb().transaction("rw", getDb().agentTasks, getDb().agentTaskAttempts, async () => {
    const task = await getDb().agentTasks.get(taskId)
    if (!task) throw new Error("Agent task not found")
    if (task.activeAttemptId || task.status === "in_progress") {
      throw new Error("Agent task is already running")
    }
    if (!["pending", "blocked", "failed"].includes(task.status)) {
      throw new Error(`Agent task cannot start from ${task.status}`)
    }
    const dependencyRows = await getDb().agentTasks.bulkGet(task.dependencies)
    const dependencyStatuses = dependencyRows.map((row) => row?.status ?? "pending")
    if (!dependencyStatuses.every((status) => status === "completed")) {
      if (task.status !== "blocked") {
        await getDb().agentTasks.put({
          ...task,
          status: "blocked",
          updatedAt: now,
          revision: task.revision + 1,
        })
      }
      throw new Error("Agent task dependencies are not complete")
    }
    const attemptNo = task.latestAttemptNo + 1
    const attemptId = input.id ?? `agent-task-attempt:${nanoid()}`
    const attempt: AgentTaskAttempt = {
      id: attemptId,
      taskId,
      agentId: task.agentId,
      attemptNo,
      status: "running",
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.schedulerExecutionId ? { schedulerExecutionId: input.schedulerExecutionId } : {}),
      executionRunId: agentTaskAttemptRunId(attemptId),
      ...(task.nextAttempt ? { continues: task.nextAttempt } : {}),
      createdAt: now,
      startedAt: now,
      updatedAt: now,
    }
    await getDb().agentTaskAttempts.add(attempt)
    await getDb().agentTasks.put({
      ...task,
      status: "in_progress",
      activeAttemptId: attempt.id,
      nextAttempt: undefined,
      latestAttemptNo: attemptNo,
      latestAttemptId: attempt.id,
      lastErrorCode: undefined,
      comments: task.comments.map((comment) =>
        comment.sentTo === "next" && !comment.attemptId
          ? { ...comment, attemptId: attempt.id }
          : comment
      ),
      updatedAt: now,
      revision: task.revision + 1,
    })
    return attempt
  })
}

/** Record where an attempt runs: its conversation as soon as there is one, its model once chosen. */
export async function placeAgentTaskAttempt(
  attemptId: string,
  place: Pick<AgentTaskAttempt, "sessionId" | "model" | "providerId" | "continues">,
  now = Date.now()
): Promise<void> {
  const changed = await getDb().agentTaskAttempts.update(attemptId, { ...place, updatedAt: now })
  if (!changed) throw new Error("Agent task attempt not found")
}

/** The run an attempt ran as. Absent when it ran as none, or it cannot be read. */
async function attemptRecord(attempt: AgentTaskAttempt): Promise<AttemptRecord | undefined> {
  if (!attempt.executionRunId) return undefined
  try {
    const run = await getExecutionRun(attempt.executionRunId)
    if (!run) return undefined
    return { status: run.status, events: await listExecutionRunEvents(run.id) }
  } catch (error) {
    log.warn("Agent task: could not read the run of an attempt", {
      attemptId: attempt.id,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

/** Whether an issue started this task, and so a person accepts what comes of it. */
async function isIssueWork(taskId: string): Promise<boolean> {
  return (await getDb().issueRuns.where("targetId").equals(taskId).count()) > 0
}

/** What decides whether a person is asked about the result of `attemptId` (ADR-0288 §5). */
async function reviewInputOf(attemptId: string): Promise<{
  record?: AttemptRecord
  forIssue?: boolean
}> {
  const attempt = await getDb().agentTaskAttempts.get(attemptId)
  const task = attempt && (await getDb().agentTasks.get(attempt.taskId))
  if (!attempt || !task || task.approvalPolicy !== "on-risk" || task.parentRunId) return {}
  const [record, forIssue] = await Promise.all([attemptRecord(attempt), isIssueWork(task.id)])
  return { ...(record ? { record } : {}), forIssue }
}

export async function settleAgentTaskAttempt(
  attemptId: string,
  input: {
    status: "completed" | "failed" | "cancelled"
    result?: string
    errorCode?: string
    errorMessage?: string
    /** How the turn ended; see `AgentTaskAttempt.finishReason`. */
    finishReason?: string
    /**
     * No agent was sent anything. What the attempt was to go on from, and the
     * instructions it took over, wait for the next one again.
     */
    unsent?: boolean
    now?: number
  }
): Promise<AgentTaskAttempt> {
  const now = input.now ?? Date.now()
  // The run has ended, so what it recorded is read before the task is locked.
  const found = input.status === "completed" ? await reviewInputOf(attemptId) : {}
  return getDb().transaction("rw", getDb().agentTasks, getDb().agentTaskAttempts, async () => {
    const attempt = await getDb().agentTaskAttempts.get(attemptId)
    if (!attempt) throw new Error("Agent task attempt not found")
    const task = await getDb().agentTasks.get(attempt.taskId)
    if (!task) throw new Error("Agent task not found")
    if (attempt.status !== "running" && attempt.status !== "queued") return attempt

    const review =
      input.status === "completed"
        ? reviewOf(task, {
            ...found,
            ...(input.finishReason ? { finishReason: input.finishReason } : {}),
          })
        : undefined
    // The stop a person asked for as a pause. Work that finished first stands.
    const paused = input.status === "cancelled" && task.pauseRequestedAt !== undefined
    const status = review?.asked ? "review" : paused ? "paused" : input.status
    const failed = status === "failed"
    const sessionId = attempt.sessionId ?? readAttemptResult(input.result).sessionId
    const settled: AgentTaskAttempt = {
      ...attempt,
      status,
      ...(sessionId ? { sessionId } : {}),
      ...(input.result !== undefined ? { result: input.result } : {}),
      ...(!paused && input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
      ...(!paused && input.errorMessage !== undefined ? { errorMessage: input.errorMessage } : {}),
      ...(input.finishReason !== undefined ? { finishReason: input.finishReason } : {}),
      ...(input.unsent ? { unsent: true as const } : {}),
      ...(review ? { review } : {}),
      completedAt: now,
      updatedAt: now,
    }
    await getDb().agentTaskAttempts.put(settled)
    await getDb().agentTasks.put({
      ...task,
      status,
      activeAttemptId: undefined,
      pauseRequestedAt: undefined,
      resultPreview: resultPreviewOf(input.result),
      review,
      ...(input.unsent && (failed || paused)
        ? unsentWork(task, attempt)
        : paused
          ? { nextAttempt: continuationOf(attempt.id, now) }
          : {}),
      ...(failed && input.errorCode !== undefined ? { lastErrorCode: input.errorCode } : {}),
      updatedAt: now,
      revision: task.revision + 1,
    })
    if (status === "completed") await releaseDependents(task, now)
    return settled
  })
}

/** What an attempt that sent nothing hands back for the next one. */
function unsentWork(
  task: AgentTask,
  attempt: AgentTaskAttempt
): Pick<AgentTask, "comments" | "nextAttempt"> {
  const { newConversation: _newConversation, ...continues } = attempt.continues ?? {}
  return {
    comments: task.comments.map((comment) => {
      if (comment.sentTo !== "next" || comment.attemptId !== attempt.id) return comment
      const { attemptId: _attemptId, ...waiting } = comment
      return waiting
    }),
    ...(attempt.continues ? { nextAttempt: continues as AgentTaskContinuation } : {}),
  }
}

export interface JudgeAgentTaskAttemptInput {
  taskId: string
  /** The attempt whose result the person had in front of them. */
  attemptId: string
  /** `rework` starts another attempt: see {@link prepareNextAgentTaskAttempt}. */
  outcome: Exclude<ResultVerdictOutcome, "rework">
  by: IssueActor
  reason?: string
  now?: number
}

/**
 * Why a verdict was not written. `expired`: that attempt no longer waits for
 * one, because another verdict or a newer attempt came first.
 */
export type ResultVerdictDenial = "not-found" | "expired" | "reason-required" | "person-required"

export type JudgeAgentTaskAttemptResult =
  | { ok: true; attempt: AgentTaskAttempt; task: AgentTask }
  | { ok: false; reason: ResultVerdictDenial }

/**
 * The verdict to store, or why this request cannot be one. Shared by every
 * engine. An agent can only send a result back; whether it may do that once
 * more is {@link prepareNextAgentTaskAttempt}'s to say.
 */
export function resultVerdictOf(
  input: { outcome: ResultVerdictOutcome; by: IssueActor; confirmed?: true; reason?: string },
  now: number
): { ok: true; verdict: ResultVerdict } | { ok: false; reason: ResultVerdictDenial } {
  if (input.by.kind !== "human" && !(input.by.kind === "agent" && input.outcome === "rework")) {
    return { ok: false, reason: "person-required" }
  }
  const reason = resultReasonOf(input.reason)
  if (input.outcome !== "accepted" && !reason) return { ok: false, reason: "reason-required" }
  return {
    ok: true,
    verdict: {
      outcome: input.outcome,
      by: input.by,
      ...(input.confirmed ? { confirmed: true } : {}),
      at: now,
      ...(reason ? { reason } : {}),
    },
  }
}

/** How often an assistant may send work back in a row before a person looks (ADR-0288 §13). */
export const UNATTENDED_REWORK_LIMIT = 2

/**
 * How many times in a row an assistant sent this work back by itself. A rework
 * a person asked for or confirmed starts the count again, and so does an
 * acceptance. Attempts that only went on or failed change nothing.
 */
export function unattendedReworks(attempts: readonly Pick<AgentTaskAttempt, "verdict">[]): number {
  let count = 0
  for (const { verdict } of [...attempts].reverse()) {
    if (!verdict) continue
    if (verdict.outcome !== "rework" || verdict.by.kind === "human" || verdict.confirmed) break
    count += 1
  }
  return count
}

/** A reason as it is stored, or nothing when it says nothing. */
export function resultReasonOf(reason: string | undefined): string | undefined {
  return reason?.trim().slice(0, RESULT_VERDICT_REASON_MAX) || undefined
}

/**
 * Write a person's verdict on one attempt, and the task's column with it
 * (ADR-0288 §3). Whether that attempt still waits is decided inside the
 * transaction, so a late or doubled answer can never reach another attempt.
 * Repeating the verdict that stands answers it again and writes nothing.
 *
 * Issue-born work is judged through `lib/issues/verdict.ts`, which writes the
 * issue's side in the same transaction.
 */
export async function judgeAgentTaskAttempt(
  input: JudgeAgentTaskAttemptInput
): Promise<JudgeAgentTaskAttemptResult> {
  const now = input.now ?? Date.now()
  const decided = resultVerdictOf(input, now)
  if (!decided.ok) return decided
  return getDb().transaction("rw", getDb().agentTasks, getDb().agentTaskAttempts, async () => {
    const task = await getDb().agentTasks.get(input.taskId)
    const attempt = await getDb().agentTaskAttempts.get(input.attemptId)
    if (!task || !attempt || attempt.taskId !== task.id) {
      return { ok: false, reason: "not-found" } as const
    }
    if (attempt.verdict?.outcome === input.outcome) return { ok: true, attempt, task } as const
    if (
      attempt.verdict ||
      attempt.status !== "review" ||
      attempt.attemptNo !== task.latestAttemptNo ||
      task.status !== "review"
    ) {
      return { ok: false, reason: "expired" } as const
    }
    const status = input.outcome === "accepted" ? "completed" : "failed"
    const judged: AgentTaskAttempt = {
      ...attempt,
      status,
      verdict: decided.verdict,
      updatedAt: now,
    }
    const next: AgentTask = { ...task, status, updatedAt: now, revision: task.revision + 1 }
    await getDb().agentTaskAttempts.put(judged)
    await getDb().agentTasks.put(next)
    if (status === "completed") await releaseDependents(next, now)
    return { ok: true, attempt: judged, task: next } as const
  })
}

/** The column a task is in when a person can make it go on this way. */
const CONTINUED_FROM: Readonly<Record<WorkContinuationKind, readonly AgentTaskStatus[]>> = {
  continue: ["paused", "failed"],
  // A task that asks nobody has completed while its issue still asks a person.
  rework: ["review", "completed"],
  reopen: ["completed"],
}

export interface PrepareNextAgentTaskAttemptInput {
  taskId: string
  /** The attempt the person had in front of them. */
  attemptId: string
  kind: WorkContinuationKind
  /** A person, or the agent that supervises the work. That one never opens accepted work again. */
  by: IssueActor
  /** A person confirmed what the agent asked for. */
  confirmed?: true
  /** Required to rework a result and to open accepted work again. */
  reason?: string
  now?: number
}

/**
 * Make a task ready to go on from one of its attempts (ADR-0288 §4, §8). It
 * goes to pending with what the next attempt has to know, so a start that is
 * refused after this loses nothing and can be pressed again. Sending a result
 * back also writes the verdict on the attempt, in the same transaction and
 * under the same rule as {@link judgeAgentTaskAttempt}: only the latest
 * attempt, and only while it waits. An agent that already sent the work back
 * {@link UNATTENDED_REWORK_LIMIT} times in a row needs a person's confirmation.
 *
 * Issue-born work whose run has ended goes through `lib/issues/verdict.ts`,
 * which starts another run of the issue.
 */
export async function prepareNextAgentTaskAttempt(
  input: PrepareNextAgentTaskAttemptInput
): Promise<
  | Extract<JudgeAgentTaskAttemptResult, { ok: true }>
  | { ok: false; reason: ResultVerdictDenial | "delivery-owned" }
> {
  const now = input.now ?? Date.now()
  const assisted = input.by.kind !== "human"
  if (assisted && (input.by.kind !== "agent" || input.kind === "reopen")) {
    return { ok: false, reason: "person-required" }
  }
  const asked = { by: input.by, ...(input.confirmed ? { confirmed: true as const } : {}), at: now }
  const reason = resultReasonOf(input.reason)
  if (input.kind !== "continue" && !reason) return { ok: false, reason: "reason-required" }
  return getDb().transaction("rw", getDb().agentTasks, getDb().agentTaskAttempts, async () => {
    const task = await getDb().agentTasks.get(input.taskId)
    const attempt = await getDb().agentTaskAttempts.get(input.attemptId)
    if (!task || !attempt || attempt.taskId !== task.id) {
      return { ok: false, reason: "not-found" } as const
    }
    const waiting = task.nextAttempt
    const go = async (judged: AgentTaskAttempt) => {
      // An attempt that sent nothing left what it was asked waiting. It still is.
      const kept = waiting && (waiting.attemptId === attempt.id || attempt.unsent) ? waiting : null
      const said = [...new Set([kept?.reason, reason])].filter(Boolean).join("\n\n")
      const nextAttempt: AgentTaskContinuation = {
        attemptId: kept?.attemptId ?? attempt.id,
        kind: kept?.kind ?? input.kind,
        // An assistant that starts it again repeats a decision, it did not make it.
        ...(assisted && kept && (kept.kind !== "continue" || kept.reason)
          ? { by: kept.by, ...(kept.confirmed ? { confirmed: true as const } : {}), at: kept.at }
          : asked),
        ...(said ? { reason: said } : {}),
      }
      const next: AgentTask = {
        ...task,
        status: "pending",
        nextAttempt,
        updatedAt: now,
        revision: task.revision + 1,
      }
      await getDb().agentTasks.put(next)
      if (task.status === "completed") await holdDependents(next, now)
      return { ok: true, attempt: judged, task: next } as const
    }
    // Already decided, and the start that followed did not happen.
    if (
      waiting?.attemptId === attempt.id &&
      waiting.kind === input.kind &&
      (task.status === "pending" || task.status === "failed")
    ) {
      return go(attempt)
    }
    if (
      attempt.attemptNo !== task.latestAttemptNo ||
      !CONTINUED_FROM[input.kind].includes(task.status)
    ) {
      return { ok: false, reason: "expired" } as const
    }
    // Work under a delivery is judged with that delivery (ADR-0288 §5).
    if (task.parentRunId && input.kind !== "continue") {
      return { ok: false, reason: "delivery-owned" } as const
    }
    if (input.kind !== "rework") return go(attempt)
    if (attempt.verdict) return { ok: false, reason: "expired" } as const
    if (
      assisted &&
      !input.confirmed &&
      unattendedReworks(await listAgentTaskAttempts(task.id)) >= UNATTENDED_REWORK_LIMIT
    ) {
      return { ok: false, reason: "person-required" } as const
    }
    const judged: AgentTaskAttempt = {
      ...attempt,
      status: "failed",
      verdict: { outcome: "rework", ...asked, ...(reason ? { reason } : {}) },
      updatedAt: now,
    }
    await getDb().agentTaskAttempts.put(judged)
    return go(judged)
  })
}

/** The attempt whose result waits for a person, if there is one. */
export async function getAttemptInReview(taskId: string): Promise<AgentTaskAttempt | undefined> {
  const latest = await getDb()
    .agentTaskAttempts.where("[taskId+attemptNo]")
    .between([taskId, Dexie.minKey], [taskId, Dexie.maxKey])
    .last()
  return latest?.status === "review" ? latest : undefined
}

/** How urgent each of these tasks is. One that is gone has no answer. */
export async function getAgentTaskPriorities(
  taskIds: readonly string[]
): Promise<ReadonlyMap<string, AgentTaskPriority>> {
  const rows = await getDb().agentTasks.bulkGet([...taskIds])
  return new Map(rows.flatMap((row) => (row ? [[row.id, row.priority] as const] : [])))
}

/** What a person decided about the result a scheduled run handed back, once they have. */
export async function getExecutionVerdict(
  schedulerExecutionId: string
): Promise<AgentTaskAttempt["verdict"]> {
  const attempt = await getDb()
    .agentTaskAttempts.where("schedulerExecutionId")
    .equals(schedulerExecutionId)
    .last()
  return attempt?.verdict
}

type ReconciledExecution = {
  status: "pending" | "running" | "completed" | "failed" | "cancelled"
  output?: Record<string, unknown>
  error?: string
  /** The Scheduler's reason. A run it cancelled for a restart was not called off. */
  terminalReason?: string
}

/** Reasons a restart settles a run with that nobody called off. */
const INTERRUPTED_REASONS: ReadonlySet<string> = new Set([
  "interrupted-on-restart",
  "delivery-uncertain",
])

/**
 * Settle the attempts a stopped app left open from what the Scheduler knows of
 * their executions. One a restart interrupted leaves its task `failed`: whether
 * to run it again is for a person to decide, and nothing sends it again.
 */
export async function reconcileAgentTaskAttempts(
  resolveExecution: (executionId: string) => Promise<ReconciledExecution | null>,
  now = Date.now()
): Promise<{ interrupted: string[]; settled: string[] }> {
  const active = await getDb()
    .agentTaskAttempts.where("status")
    .anyOf(["queued", "running"])
    .toArray()
  const interrupted: string[] = []
  const settled: string[] = []
  for (const attempt of active) {
    const execution = attempt.schedulerExecutionId
      ? await resolveExecution(attempt.schedulerExecutionId)
      : null
    const reason = execution?.terminalReason
    if (
      !execution ||
      (execution.status === "cancelled" && reason && INTERRUPTED_REASONS.has(reason))
    ) {
      const cause = {
        errorCode: execution ? attemptErrorCode(reason) : "execution_missing",
        ...(execution?.error ? { errorMessage: execution.error } : {}),
      }
      const unsent = reason === "interrupted-on-restart"
      if (await markAttemptInterrupted(attempt.id, cause, now, unsent)) {
        interrupted.push(attempt.id)
      }
    } else if (execution.status === "completed") {
      await settleAgentTaskAttempt(attempt.id, {
        status: "completed",
        result: execution.output ? JSON.stringify(execution.output) : undefined,
        now,
      })
      settled.push(attempt.id)
    } else if (execution.status === "failed" || execution.status === "cancelled") {
      await settleAgentTaskAttempt(attempt.id, {
        status: execution.status,
        // The executor's own output: a result the attempt could not keep is in it.
        ...(execution.status === "failed" && execution.output
          ? { result: JSON.stringify(execution.output) }
          : {}),
        errorCode: reason ? attemptErrorCode(reason) : `scheduler_${execution.status}`,
        errorMessage: execution.error,
        now,
      })
      settled.push(attempt.id)
    }
  }
  await releaseSatisfiedTasks(now)
  return { interrupted, settled }
}

/** Blocked cards whose dependencies finished without telling them. */
async function releaseSatisfiedTasks(now: number): Promise<void> {
  await getDb().transaction("rw", getDb().agentTasks, async () => {
    const blocked = await getDb().agentTasks.where("status").equals("blocked").toArray()
    for (const task of blocked) await refreshBlocked(task, now)
  })
}

/**
 * End an attempt whose execution is gone or was cut off. The row is read again here: the
 * attempt may have settled while the caller looked its execution up, and that
 * outcome stands.
 */
async function markAttemptInterrupted(
  attemptId: string,
  cause: Pick<AgentTaskAttempt, "errorCode" | "errorMessage">,
  now: number,
  unsent: boolean
): Promise<boolean> {
  return getDb().transaction("rw", getDb().agentTasks, getDb().agentTaskAttempts, async () => {
    const attempt = await getDb().agentTaskAttempts.get(attemptId)
    if (!attempt || (attempt.status !== "running" && attempt.status !== "queued")) return false
    const task = await getDb().agentTasks.get(attempt.taskId)
    const current = task?.activeAttemptId === attempt.id ? task : undefined
    // The app closed while the stop was on its way. Nothing of it runs any more.
    const paused = current?.pauseRequestedAt !== undefined
    await getDb().agentTaskAttempts.put({
      ...attempt,
      status: paused ? "paused" : "interrupted",
      ...(paused ? {} : cause),
      ...(unsent ? { unsent: true as const } : {}),
      completedAt: now,
      updatedAt: now,
    })
    if (current) {
      await getDb().agentTasks.put({
        ...current,
        status: paused ? "paused" : "failed",
        activeAttemptId: undefined,
        pauseRequestedAt: undefined,
        ...(unsent
          ? unsentWork(current, attempt)
          : paused
            ? { nextAttempt: continuationOf(attempt.id, now) }
            : {}),
        ...(!paused && cause.errorCode ? { lastErrorCode: cause.errorCode } : {}),
        updatedAt: now,
        revision: current.revision + 1,
      })
    }
    return true
  })
}
