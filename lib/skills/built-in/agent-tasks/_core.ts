/**
 * What the `agent_task.*` tools share (ADR-0288 §13): which tasks an assistant
 * sees, which of them are its own, and when a person has to agree.
 *
 *   - It sees every board task of its workspace.
 *   - It acts without asking on the tasks this conversation started. For any
 *     other task the ordinary confirmation of a write applies.
 *   - After {@link UNATTENDED_REWORK_LIMIT} reworks in a row without a person,
 *     the next one is confirmed by a person, own task or not.
 *   - There is no tool that accepts or ends a result.
 */

import { z } from "zod"

import type { AgentTask, AgentTaskAttempt } from "@/types/agent/agent-task"
import type {
  AgentTaskGesture,
  AgentTaskGestureDenial,
  AgentTaskGestureOutcome,
} from "@/lib/agent-tasks/dispatch"
import type { AgentTaskWriteVerb } from "../_shared/agent-task-tools"
import { buildConfirmSurface } from "../_shared/confirm-surface"
import { dispatcherOf, resolveIssueActor, resolveWorkspaceId } from "../issues/_core"
import type { BuiltInSkillContext, BuiltInSkillReview } from "../types"

export const AGENT_TASK_FAMILY = "agent_task"

export const taskIdSchema = z
  .string()
  .trim()
  .min(1)
  .describe("Board task id, as returned by agent_task_list.")

export const attemptIdSchema = z
  .string()
  .trim()
  .min(1)
  .describe(
    "Id of the attempt you read, from agent_task_get. Refused when a newer attempt has replaced it."
  )

type Caller = Pick<
  BuiltInSkillContext,
  "sessionId" | "executionRunId" | "projectId" | "outboundAuthorization"
>

/** Whether this conversation started the task. */
export function isOwnTask(task: Pick<AgentTask, "dispatchedBy">, ctx: Caller): boolean {
  const caller = dispatcherOf(ctx)
  return caller !== undefined && task.dispatchedBy?.sessionId === caller.sessionId
}

/** A board task as it stands. */
export interface BoardTask {
  task: AgentTask
  /** From first to latest. */
  attempts: readonly AgentTaskAttempt[]
  /** Its start waits for a free slot. */
  queued: boolean
}

/** A task of this conversation's workspace. */
export async function resolveBoardTask(taskId: string, ctx: Caller): Promise<BoardTask> {
  const [workspaceId, { getAgentTask, listAgentTaskAttempts }] = await Promise.all([
    resolveWorkspaceId(ctx),
    import("@/lib/db/agent-tasks"),
  ])
  const task = await getAgentTask(taskId)
  if (!task) throw new Error(`No board task ${taskId}. Use agent_task_list first.`)
  if (task.projectId !== workspaceId) {
    throw new Error(`Board task ${taskId} belongs to another workspace`)
  }
  const queued =
    task.status === "pending" &&
    (await (await import("@/lib/agent-tasks/runtime")).hasOutstandingStart(task))
  return { task, attempts: await listAgentTaskAttempts(taskId), queued }
}

/** `withdraw`: take back a start that still waits for a slot. */
type AssistantRequest = Exclude<AgentTaskGesture, { kind: "judge" }> | "withdraw"

/** What one of the tools is about to do to a task it has read. */
interface TaskRequest {
  taskId: string
  /** Throws when the task cannot take this, so nobody is asked to agree to it. */
  request: (board: BoardTask) => AssistantRequest
  title: string
  summary: string
  details?: ReadonlyArray<{ label: string; value: string }>
  /** It sends a result back. */
  rework?: true
}

/** What the person agrees to: this task, as it stood at this attempt. */
function targetOf(task: AgentTask): string {
  return `${task.id}#${task.latestAttemptId ?? task.latestAttemptNo}`
}

export async function reviewTaskRequest(
  request: TaskRequest,
  ctx: BuiltInSkillContext
): Promise<BuiltInSkillReview> {
  const { isHostCopy } = await import("@/lib/execution/dispatch-transport")
  if (isHostCopy()) {
    throw new Error(
      "The board is kept on another computer, and only that one can change its tasks."
    )
  }
  const board = await resolveBoardTask(request.taskId, ctx)
  const { task, attempts } = board
  request.request(board)
  const { UNATTENDED_REWORK_LIMIT, unattendedReworks } = await import("@/lib/db/agent-tasks")
  const reworks = request.rework ? unattendedReworks(attempts) : 0
  const limited = reworks >= UNATTENDED_REWORK_LIMIT
  return {
    confirmationTarget: targetOf(task),
    ...(limited
      ? { confirmation: "each-time" as const }
      : isOwnTask(task, ctx)
        ? { confirmation: "none" as const }
        : {}),
    hitlSurface: () =>
      buildConfirmSurface({
        surfaceId: `sfc_agent_task_${Date.now().toString(36)}`,
        title: request.title,
        summary: request.summary,
        details: [
          { label: "Task", value: task.title },
          ...(request.details ?? []),
          ...(limited
            ? [{ label: "Sent back by the assistant", value: `${reworks} times in a row` }]
            : []),
        ],
      }),
  }
}

/**
 * Carry the request out, on the task the review saw. What a person agreed to
 * for one attempt never reaches the next one.
 */
export async function performTaskRequest(
  { taskId, request }: Pick<TaskRequest, "taskId" | "request">,
  ctx: BuiltInSkillContext
) {
  const board = await resolveBoardTask(taskId, ctx)
  const { task } = board
  if (ctx.confirmationTarget !== targetOf(task)) {
    throw new Error("The task went on to another attempt meanwhile. Read it again first.")
  }
  const gesture = request(board)
  if (gesture === "withdraw") {
    await (await import("@/lib/agent-tasks/runtime")).withdrawAgentTaskStart(taskId)
    return { status: "done" as const, taskId }
  }
  const [{ performAssistantGesture }, by] = await Promise.all([
    import("@/lib/agent-tasks/dispatch"),
    resolveIssueActor(ctx),
  ])
  ctx.invocationScope?.assertActive()
  const outcome = await performAssistantGesture({
    taskId: task.id,
    gesture,
    by,
    confirmed: ctx.humanConfirmed === true,
  })
  return reportOf(taskId, outcome)
}

/** What the model should know about a refusal it can do something about. */
const ADVICE: Partial<Record<AgentTaskGestureDenial, string>> = {
  expired: "A newer attempt or a decision came first. Read the task again with agent_task_get.",
  "person-required":
    "A person has to agree to this. Tell the user what is wrong with the result and let them decide.",
  "delivery-owned": "This work is judged together with its delivery.",
  "issue-owned": "The issue run it belonged to has ended. Start the issue again with issue_run.",
  "issue-refused": "Its issue cannot run now. issue_get says why.",
  "assignee-changed": "The issue has another assignee now. Start it again with issue_run.",
  "still-running": "The agent was told to stop and has not stopped yet. Read the task in a moment.",
  "ended-first": "The work ended before the stop reached it. Read its result with agent_task_get.",
  "no-running-attempt":
    "Nobody is working on it now. Use when: next, agent_task_retry or agent_task_rework.",
  "not-started":
    "The decision is kept, but the next attempt did not start. agent_task_retry starts it.",
}

/** A refusal is an answer the model should pass on, not an error to try again. */
function reportOf(taskId: string, outcome: AgentTaskGestureOutcome) {
  if (outcome.ok) {
    return { status: "done" as const, taskId, ...(outcome.start ? { start: outcome.start } : {}) }
  }
  const advice = ADVICE[outcome.reason]
  return {
    status: "refused" as const,
    taskId,
    reason: outcome.reason,
    ...(outcome.status ? { taskStatus: outcome.status } : {}),
    ...(advice ? { message: advice } : outcome.message ? { message: outcome.message } : {}),
  }
}

/** What an assistant can do about a task as it stands. */
export function openRequests({ task, attempts, queued }: BoardTask): AgentTaskWriteVerb[] {
  const latest = attempts.at(-1)
  switch (task.status) {
    case "in_progress":
      return task.pauseRequestedAt === undefined ? ["steer", "stop"] : []
    case "paused":
    case "failed":
      return ["retry"]
    case "pending":
      // The first start is a person's (ADR-0288 §11).
      return queued ? ["stop"] : task.nextAttempt ? ["retry"] : []
    case "review":
    case "completed":
      return latest && !latest.verdict && !task.parentRunId ? ["rework"] : []
    default:
      return []
  }
}

/** Refuse what the task cannot take, before anybody is asked about it. */
export function assertOpen(
  request: AgentTaskWriteVerb,
  board: BoardTask,
  attemptId?: string
): void {
  const { task } = board
  const latest = board.attempts.at(-1)
  if (attemptId && latest && latest.id !== attemptId) {
    throw new Error(
      `Attempt ${attemptId} is not the latest one of board task ${task.id}. Read it again with agent_task_get.`
    )
  }
  if (openRequests(board).includes(request)) return
  const why =
    request === "rework" && task.parentRunId
      ? " and judged together with its delivery"
      : request === "rework" && latest?.verdict
        ? " and its result was already decided"
        : ""
  throw new Error(
    `Board task ${task.id} is ${task.status}${why}, so agent_task_${request} does not apply to it.`
  )
}

export interface TaskSummary {
  id: string
  title: string
  status: AgentTask["status"]
  priority: AgentTask["priority"]
  agent: { id: string; name?: string }
  /** Started from this conversation: the tools act on it without asking the user. */
  startedHere: boolean
  attempts: number
  /** A person has to decide on its result. */
  waitsForPerson: boolean
  /** Why a person is asked. */
  askedBecause?: readonly string[]
  resultPreview?: string
  error?: string
  tags?: readonly string[]
  updatedAt: string
}

export function summariseTask(task: AgentTask, agentName: string | undefined, ctx: Caller) {
  const summary: TaskSummary = {
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    agent: { id: task.agentId, ...(agentName ? { name: agentName } : {}) },
    startedHere: isOwnTask(task, ctx),
    attempts: task.latestAttemptNo,
    waitsForPerson: task.status === "review",
    ...(task.status === "review" && task.review?.asked
      ? { askedBecause: task.review.reasons }
      : {}),
    ...(task.resultPreview ? { resultPreview: task.resultPreview } : {}),
    ...(task.status === "failed" && task.lastErrorCode ? { error: task.lastErrorCode } : {}),
    ...(task.tags.length ? { tags: task.tags } : {}),
    updatedAt: new Date(task.updatedAt).toISOString(),
  }
  return summary
}

/** The names of the agents behind these tasks. One that was deleted has none. */
export async function agentNames(
  tasks: readonly AgentTask[]
): Promise<ReadonlyMap<string, string>> {
  const { resolveCharacterById } = await import("@/lib/db/characters")
  const ids = [...new Set(tasks.map((task) => task.agentId))]
  const rows = await Promise.all(ids.map((id) => resolveCharacterById(id).catch(() => undefined)))
  return new Map(rows.flatMap((row) => (row ? [[row.id, row.name] as const] : [])))
}
