/**
 * What an assistant can do about a board task (ADR-0288 §13): read it as it
 * stands, see which requests it takes now, and carry one out. The
 * `agent_task.*` tools and the live voice call (ADR-0290 §2) share it. Who may
 * ask, and when a person has to agree, is theirs to settle first.
 */

import type { IssueActor } from "@cognia/plugin-contract/types/issues/index"
import type { AgentTask, AgentTaskAttempt } from "@/types/agent/agent-task"
import type { AgentTaskGesture, AgentTaskGestureOutcome } from "./dispatch"

/** A board task as it stands. */
export interface BoardTask {
  task: AgentTask
  /** From first to latest. */
  attempts: readonly AgentTaskAttempt[]
  /** Its start waits for a free slot. */
  queued: boolean
}

export async function readBoardTask(taskId: string): Promise<BoardTask | undefined> {
  const { getAgentTask, listAgentTaskAttempts } = await import("@/lib/db/agent-tasks")
  const task = await getAgentTask(taskId)
  if (!task) return undefined
  const queued =
    task.status === "pending" && (await (await import("./runtime")).hasOutstandingStart(task))
  return { task, attempts: await listAgentTaskAttempts(taskId), queued }
}

export type AgentTaskRequestKind = "stop" | "steer" | "retry" | "rework"

/** What an assistant can do about a task as it stands. */
export function openRequests({ task, attempts, queued }: BoardTask): AgentTaskRequestKind[] {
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

/** `withdraw`: take back a start that still waits for a slot. */
export type AssistantRequest = Exclude<AgentTaskGesture, { kind: "judge" }> | "withdraw"

/** Stop the agent. The work so far is kept and can go on later. */
export function stopRequest({ queued }: Pick<BoardTask, "queued">): AssistantRequest {
  return queued ? "withdraw" : { kind: "move", to: "paused" }
}

/** Another attempt that goes on from one that stopped or failed. */
export function retryRequest(
  { task }: BoardTask,
  attemptId: string,
  note?: string
): AssistantRequest {
  // Decided earlier, and the start that should have followed did not happen.
  const waiting = task.status === "pending" && task.nextAttempt
  if (waiting && !note) return { kind: "start" }
  return {
    kind: "continue",
    as: waiting ? waiting.kind : "continue",
    attemptId,
    ...(note ? { reason: note } : {}),
  }
}

/** Send a result back with what has to change. */
export function reworkRequest(attemptId: string, reason: string): AssistantRequest {
  return { kind: "continue", as: "rework", attemptId, reason }
}

/** Do it, as the assistant that was asked to. */
export async function carryOut(
  taskId: string,
  request: AssistantRequest,
  asked: { by: IssueActor; confirmed?: boolean }
): Promise<AgentTaskGestureOutcome> {
  if (request === "withdraw") {
    await (await import("./runtime")).withdrawAgentTaskStart(taskId)
    return { ok: true }
  }
  const { performAssistantGesture } = await import("./dispatch")
  return performAssistantGesture({ taskId, gesture: request, ...asked })
}
