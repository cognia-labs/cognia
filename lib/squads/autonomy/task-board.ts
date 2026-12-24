/**
 * Who holds a Squad's task that has not started, and how it changes hands
 * (ADR-0278).
 *
 * Pure rules over board rows: each returns the fields to write or the reason
 * it refuses. The board store is synchronous, so reading a row, asking here and
 * writing the answer in one tick is atomic. Starting a task stays with the
 * scheduler (`claimTaskForDispatch`): holding one only decides who does it.
 */

import { sha256Hex } from "@cognia/agent-contracts/session-operations"
import type { AgentTeamTask, TeamTaskStatus } from "@cognia/plugin-contract/types/agent/agent-team"

const NOT_STARTED: ReadonlySet<TeamTaskStatus> = new Set(["pending", "claimed", "blocked"])

/** The plan still holds it and nobody works on it. */
export function isNotStarted(task: Pick<AgentTeamTask, "status">): boolean {
  return NOT_STARTED.has(task.status)
}

/** The member who will do it, by its own claim or by the plan. */
export function holderOf(
  task: Pick<AgentTeamTask, "status" | "claimedBy" | "assignedTo">
): string | undefined {
  return task.status === "claimed" ? (task.claimedBy ?? task.assignedTo) : task.assignedTo
}

export type TaskRefusal =
  "not_found" | "already_started" | "held_by_other" | "holds_another" | "not_holder" | "no_offer"

export type TaskMove =
  | { ok: true; patch: Partial<AgentTeamTask> }
  | { ok: false; reason: TaskRefusal; holderId?: string; taskId?: string }

type Board = readonly AgentTeamTask[]

function openTask(
  tasks: Board,
  taskId: string
): { ok: true; task: AgentTeamTask } | { ok: false; reason: TaskRefusal } {
  const task = tasks.find((row) => row.id === taskId)
  if (!task) return { ok: false, reason: "not_found" }
  return isNotStarted(task) ? { ok: true, task } : { ok: false, reason: "already_started" }
}

const heldBy = (memberId: string): Partial<AgentTeamTask> => ({
  status: "claimed",
  claimedBy: memberId,
  assignedTo: memberId,
  offer: undefined,
})

/**
 * A member takes a task nobody holds. It may still wait for others. One at a
 * time, so nobody keeps the rest of the board from the members who are free.
 */
export function claimTask(tasks: Board, taskId: string, memberId: string): TaskMove {
  const found = openTask(tasks, taskId)
  if (!found.ok) return found
  const holderId = holderOf(found.task)
  if (holderId && holderId !== memberId) return { ok: false, reason: "held_by_other", holderId }
  const other = tasks.find(
    (task) => task.id !== taskId && task.status === "claimed" && task.claimedBy === memberId
  )
  if (other) return { ok: false, reason: "holds_another", taskId: other.id }
  return { ok: true, patch: heldBy(memberId) }
}

/**
 * Its holder asks another member to take it. It stays the holder's until then,
 * and an offer nobody answers never holds it up: starting the task ends it.
 */
export function offerTask(
  tasks: Board,
  input: { taskId: string; fromId: string; toId: string }
): TaskMove {
  const found = openTask(tasks, input.taskId)
  if (!found.ok) return found
  const holderId = holderOf(found.task)
  if (holderId !== input.fromId) return { ok: false, reason: "not_holder", holderId }
  return {
    ok: true,
    patch: { offer: { fromId: input.fromId, toId: input.toId } },
  }
}

/** The other member takes the offered task, or leaves it with its holder. */
export function answerOffer(
  tasks: Board,
  input: { taskId: string; memberId: string; accept: boolean }
): TaskMove & { fromId?: string } {
  const found = openTask(tasks, input.taskId)
  if (!found.ok) return found
  const { offer } = found.task
  if (offer?.toId !== input.memberId) return { ok: false, reason: "no_offer" }
  return {
    ok: true,
    fromId: offer.fromId,
    patch: input.accept ? heldBy(input.memberId) : { offer: undefined },
  }
}

const heldByPlan = (task: AgentTeamTask, assignedTo?: string): Partial<AgentTeamTask> => ({
  status: task.status === "claimed" ? "pending" : task.status,
  claimedBy: undefined,
  assignedTo,
  offer: undefined,
})

/** Its holder puts it back for anyone to take. */
export function releaseTask(tasks: Board, taskId: string, memberId: string): TaskMove {
  const found = openTask(tasks, taskId)
  if (!found.ok) return found
  const holderId = holderOf(found.task)
  if (holderId !== memberId) return { ok: false, reason: "not_holder", holderId }
  return { ok: true, patch: heldByPlan(found.task) }
}

/** A person decides who does it, over any claim or offer. */
export function giveTask(tasks: Board, taskId: string, memberId: string): TaskMove {
  const found = openTask(tasks, taskId)
  if (!found.ok) return found
  return { ok: true, patch: heldByPlan(found.task, memberId) }
}

/**
 * Names the shape of the plan: which tasks it has and what each waits for. A
 * member that proposes a change says which shape it read, so a change made on
 * an outdated plan is refused instead of applied to another one.
 */
export function planVersionOf(tasks: Board): string {
  return sha256Hex(
    tasks
      .filter((task) => task.status !== "cancelled")
      .map((task) => `${task.id}<${[...task.dependencies].sort().join(",")}`)
      .sort()
      .join(";")
  ).slice(0, 12)
}
