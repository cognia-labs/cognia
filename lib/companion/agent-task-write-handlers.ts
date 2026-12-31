import { nanoid } from "nanoid"
import { addAgentTaskComment, getAgentTask } from "@/lib/db/agent-tasks"
import { AgentTaskDesktopError } from "@/lib/agent-tasks/desktop"
import {
  AgentTaskIssueOwnedError,
  AgentTaskStartDeniedError,
  AgentTaskStillRunningError,
  applyAgentTaskMove,
  cancelAgentTask,
  continueAgentTask,
  judgeAgentTaskResult,
  messageAgentTask,
  pauseAgentTask,
  resumeAgentTask,
  startAgentTaskNow,
  type AgentTaskMessageDenial,
  type AgentTaskVerdictDenial,
  type ContinueAgentTaskDenial,
} from "@/lib/agent-tasks/runtime"
import type { WorkContinuationKind } from "@cognia/plugin-contract/types/issues/index"
import { isAgentTaskVerdictMove } from "@/lib/agent-tasks/state-machine"
import type { AgentTask, AgentTaskStatus } from "@/types/agent/agent-task"

export type AgentTaskCommandReason =
  | "invalid-payload"
  | "invalid-status"
  | "task-not-found"
  | "transition-denied"
  /** The Scheduler did not accept the start. */
  | "start-refused"
  /** The task cannot start from its status, named in `status`. */
  | "not-startable"
  /** Its issue's run has ended, so only the issue can start the work again. */
  | "issue-owned"
  /** The work ended before the stop reached it, with the outcome in `status`. */
  | "ended-first"
  /** The agent has not stopped yet. The request stands. */
  | "still-running"
  /** A verdict that names no attempt. The client has to show the result first. */
  | "attempt-required"
  | AgentTaskVerdictDenial
  | ContinueAgentTaskDenial
  | AgentTaskMessageDenial

export interface AgentTaskCommandResult {
  ok: boolean
  reason?: AgentTaskCommandReason
  status?: AgentTaskStatus
  executionId?: string
  /** `queued`: accepted, and waiting behind another run. */
  start?: "running" | "queued"
  commentId?: string
}

const CONTINUATIONS: ReadonlySet<string> = new Set<WorkContinuationKind>([
  "continue",
  "rework",
  "reopen",
])

const REMOTE_MOVE_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "in_progress",
  "paused",
  "completed",
  "failed",
  "cancelled",
])

function readString(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key]
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}

async function resolveScopedTask(payload: Record<string, unknown>) {
  const agentId = readString(payload, "agentId")
  const taskId = readString(payload, "taskId")
  if (!agentId || !taskId) return { error: "invalid-payload" as const }
  const task = await getAgentTask(taskId)
  if (!task || task.agentId !== agentId) return { error: "task-not-found" as const }
  return { task }
}

async function runMove(
  payload: Record<string, unknown>,
  to: AgentTaskStatus,
  move: (taskId: string) => Promise<AgentTaskStatus>
): Promise<AgentTaskCommandResult> {
  const resolved = await resolveScopedTask(payload)
  if ("error" in resolved) return { ok: false, reason: resolved.error }
  try {
    const status = await move(resolved.task.id)
    return status === to ? { ok: true } : { ok: false, reason: "ended-first", status }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof AgentTaskStillRunningError ? "still-running" : "transition-denied",
    }
  }
}

export async function handleAgentTaskStart(
  payload: Record<string, unknown>
): Promise<AgentTaskCommandResult> {
  const resolved = await resolveScopedTask(payload)
  if ("error" in resolved) return { ok: false, reason: resolved.error }
  try {
    // Answers at acceptance. The run itself can take as long as its timeout.
    const start = await startAgentTaskNow(resolved.task.id)
    return { ok: true, executionId: start.executionId, start: start.status }
  } catch (error) {
    if (error instanceof AgentTaskIssueOwnedError) return { ok: false, reason: "issue-owned" }
    if (error instanceof AgentTaskDesktopError) return { ok: false, reason: error.reason }
    return error instanceof AgentTaskStartDeniedError
      ? { ok: false, reason: "not-startable", status: error.status }
      : { ok: false, reason: "start-refused" }
  }
}

export function handleAgentTaskPause(
  payload: Record<string, unknown>
): Promise<AgentTaskCommandResult> {
  return runMove(payload, "paused", pauseAgentTask)
}

export function handleAgentTaskResume(
  payload: Record<string, unknown>
): Promise<AgentTaskCommandResult> {
  return runMove(payload, "pending", resumeAgentTask)
}

export function handleAgentTaskCancel(
  payload: Record<string, unknown>
): Promise<AgentTaskCommandResult> {
  return runMove(payload, "cancelled", cancelAgentTask)
}

export async function handleAgentTaskComment(
  payload: Record<string, unknown>
): Promise<AgentTaskCommandResult> {
  const resolved = await resolveScopedTask(payload)
  if ("error" in resolved) return { ok: false, reason: resolved.error }
  const text = readString(payload, "text")
  const sendTo = readString(payload, "sendTo")
  if (!text || (sendTo && sendTo !== "agent" && sendTo !== "next")) {
    return { ok: false, reason: "invalid-payload" }
  }
  if (sendTo === "agent") return messageAgentTask(resolved.task.id, text)
  const commentId = `agent-task-comment:${nanoid()}`
  try {
    await addAgentTaskComment(resolved.task.id, {
      id: commentId,
      author: "user",
      text,
      ...(sendTo ? { sentTo: "next" as const } : {}),
    })
    return { ok: true, commentId }
  } catch {
    return { ok: false, reason: "transition-denied" }
  }
}

export async function handleAgentTaskMove(
  payload: Record<string, unknown>
): Promise<AgentTaskCommandResult> {
  const resolved = await resolveScopedTask(payload)
  if ("error" in resolved) return { ok: false, reason: resolved.error }
  const to = readString(payload, "to")
  if (!to || !REMOTE_MOVE_STATUSES.has(to)) return { ok: false, reason: "invalid-status" }
  if (to === "completed" || to === "failed") return judge(resolved.task, to, payload)
  if (to === "in_progress") return goOn(resolved.task, payload)
  // Through the runtime, so a move to paused / cancelled / pending pauses,
  // deletes or resumes the Scheduler task exactly as the board does.
  return runMove(payload, to as AgentTaskStatus, (taskId) =>
    applyAgentTaskMove(taskId, to as AgentTaskStatus)
  )
}

/** Going on from the attempt the person had open on a paired device (ADR-0288 §4, §8). */
async function goOn(
  task: AgentTask,
  payload: Record<string, unknown>
): Promise<AgentTaskCommandResult> {
  const attemptId = readString(payload, "attemptId")
  const kind = readString(payload, "continuation")
  if (!attemptId) return { ok: false, reason: "attempt-required" }
  if (!kind || !CONTINUATIONS.has(kind)) return { ok: false, reason: "invalid-payload" }
  const reason = readString(payload, "reason")
  const next = await continueAgentTask({
    taskId: task.id,
    attemptId,
    kind: kind as WorkContinuationKind,
    // The device plane admits this command only with a person's approval on it.
    by: { kind: "human" },
    ...(reason ? { reason } : {}),
  })
  return next.ok ? next : { ok: false, reason: next.reason }
}

/** A verdict from a paired device, about the attempt the person had open there. */
async function judge(
  task: AgentTask,
  to: "completed" | "failed",
  payload: Record<string, unknown>
): Promise<AgentTaskCommandResult> {
  const attemptId = readString(payload, "attemptId")
  if (!attemptId) {
    return {
      ok: false,
      reason: isAgentTaskVerdictMove(task.status, to) ? "attempt-required" : "transition-denied",
    }
  }
  const reason = readString(payload, "reason")
  const judged = await judgeAgentTaskResult({
    taskId: task.id,
    attemptId,
    outcome: to === "completed" ? "accepted" : "ended",
    // The device plane admits this command only with a person's approval on it.
    by: { kind: "human" },
    ...(reason ? { reason } : {}),
  })
  return judged.ok ? { ok: true } : { ok: false, reason: judged.reason }
}
