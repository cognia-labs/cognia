/**
 * Guarded moves for single-agent durable tasks (the agents console's task
 * board, ADR-0220, and a paired phone's `agent_task_move`).
 *
 * Ownership model behind the rules:
 *   - `blocked` is dependency-derived (`deriveDependencyStatus`). Nobody drags a
 *     card into it; a person leaves it by dropping a dependency
 *     (`removeAgentTaskDependency`) or by cancelling the task.
 *   - Only the runtime enters `in_progress` and `review`: a run starts through
 *     the Scheduler, never by dragging a card.
 *   - A person may stop work at any time: `in_progress → paused | cancelled`,
 *     `paused → pending | cancelled`. These carry Scheduler side effects, so
 *     every person-initiated move goes through `applyAgentTaskMove`
 *     (`lib/agent-tasks/runtime.ts`), never straight to `moveAgentTask`. A
 *     pause becomes `paused` only once the agent has stopped.
 *   - `review` is left only by a person's verdict on the attempt they saw
 *     (`judgeAgentTaskAttempt`, ADR-0288 §3). A move names no attempt, so it is
 *     answered `verdict-required`.
 *   - `failed → pending` retries and `failed → cancelled` gives up. `cancelled`
 *     is terminal, and no move leaves `completed`.
 *   - Going on from an attempt is not a move either: it names that attempt and
 *     why (`prepareNextAgentTaskAttempt`), which is also the one way to open a
 *     completed task again.
 *
 * The rules are data (`AGENT_TASK_MOVE_RULES`) evaluated by the shared engine
 * in `lib/board/move-guard.ts`. They differ from the Squad board's and the
 * Issue tracker's on purpose: a Squad locks its active columns while the team
 * runs, an issue tracker lets its user go anywhere.
 */

import type { AgentTaskStatus } from "@/types/agent/agent-task"
import { allowedTargets, canMove, defineMoveRules, type MoveVerdict } from "@/lib/board/move-guard"

export type AgentTaskMoveDenial =
  "dependency-owned" | "runtime-owned" | "verdict-required" | "illegal-transition"
export type AgentTaskMoveVerdict = MoveVerdict<AgentTaskMoveDenial>

export const AGENT_TASK_MOVE_RULES = defineMoveRules<AgentTaskStatus, AgentTaskMoveDenial>({
  statuses: [
    "pending",
    "blocked",
    "in_progress",
    "review",
    "paused",
    "completed",
    "failed",
    "cancelled",
  ],
  runtimeEntered: { statuses: ["in_progress", "review"], reason: "runtime-owned" },
  humanMoves: {
    pending: ["cancelled"],
    blocked: ["cancelled"],
    in_progress: ["paused", "cancelled"],
    review: [],
    paused: ["pending", "cancelled"],
    completed: [],
    failed: ["pending", "cancelled"],
    cancelled: [],
  },
  illegal: "illegal-transition",
})

export function guardAgentTaskMove(
  from: AgentTaskStatus,
  to: AgentTaskStatus
): AgentTaskMoveVerdict {
  const verdict = canMove(AGENT_TASK_MOVE_RULES, from, to, undefined)
  if (verdict.allowed) return verdict
  if (from === "blocked" || to === "blocked") return { allowed: false, reason: "dependency-owned" }
  return isAgentTaskVerdictMove(from, to) ? { allowed: false, reason: "verdict-required" } : verdict
}

/** Whether going `from` → `to` is a decision about a result rather than a move. */
export function isAgentTaskVerdictMove(from: AgentTaskStatus, to: AgentTaskStatus): boolean {
  return from === "review" && (to === "completed" || to === "failed")
}

/** Every status a task in `status` may be moved to by a person, in board order. */
export function allowedAgentTaskMoves(status: AgentTaskStatus): AgentTaskStatus[] {
  return allowedTargets(AGENT_TASK_MOVE_RULES, status, undefined)
}

export function deriveDependencyStatus(
  current: AgentTaskStatus,
  dependencyStatuses: readonly AgentTaskStatus[]
): AgentTaskStatus {
  if (current !== "pending" && current !== "blocked") return current
  return dependencyStatuses.every((status) => status === "completed") ? "pending" : "blocked"
}
