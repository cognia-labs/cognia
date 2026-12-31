/**
 * What is still open and waits on the person: overdue conversations, drafts to
 * approve, stalled goals, scheduled tasks that failed and board tasks whose
 * dependency will never finish. Results nobody judged are listed in
 * `lib/issues/waiting-results.ts`.
 *
 * One reading of "open", shared by the Needs me list and the Attention Radar,
 * so the two never disagree about whether something was dealt with. Every query
 * goes through an index: it costs what is open, not what the person ever had.
 */

import Dexie from "dexie"

import type { Goal, GoalStatus } from "@cognia/plugin-contract/types/goal"
import type { ConnectorDraftRow, ConversationOverrideRow } from "./connector-types"
import { isOverdue } from "./conversation-overrides"
import type { DBScheduledTask } from "./scheduled-task-types"
import { getDb } from "./schema"

/** A goal in one of these goes no further until the person acts. */
export const STALLED_GOAL_STATUSES: ReadonlySet<GoalStatus> = new Set<GoalStatus>([
  "paused",
  "budget_limited",
  "turn_limited",
  "timed_out",
])

/** When the next conversation goes over its reply time. */
export async function nextConversationDeadline(now: number): Promise<number | undefined> {
  const next = await getDb().conversationOverrides.where("nextResponseDueAt").above(now).first()
  return next?.nextResponseDueAt
}

export async function listOverdueConversations(now: number): Promise<ConversationOverrideRow[]> {
  const rows = await getDb().conversationOverrides.where("nextResponseDueAt").below(now).toArray()
  return rows.filter((row) => isOverdue(row, now))
}

export function isOpenDraft(draft: ConnectorDraftRow, now: number): boolean {
  return draft.status === "pending" && !(draft.expiresAt !== undefined && draft.expiresAt <= now)
}

export async function listOpenDrafts(now: number): Promise<ConnectorDraftRow[]> {
  const rows = await getDb().connectorDrafts.where("status").equals("pending").toArray()
  return rows.filter((draft) => isOpenDraft(draft, now))
}

/** One of the above, or a resumed goal that goes on only from the person's next message. */
export function isStalledGoal(goal: Pick<Goal, "status" | "awaitingInstruction">): boolean {
  return (
    STALLED_GOAL_STATUSES.has(goal.status) ||
    (goal.status === "active" && goal.awaitingInstruction === true)
  )
}

export async function listStalledGoals(): Promise<Goal[]> {
  return getDb()
    .chatGoals.where("status")
    .anyOf([...STALLED_GOAL_STATUSES, "active"])
    .filter(isStalledGoal)
    .toArray()
}

type TaskOutcome = Pick<
  DBScheduledTask,
  "id" | "type" | "status" | "consecutiveFailures" | "lastTerminalReason"
>

/** Whether the task's last word is a failure. One a later run made good is not. */
function endsInFailure(task: TaskOutcome): boolean {
  return task.status === "error" || (task.consecutiveFailures ?? 0) > 0
}

/**
 * A task that runs a goal hands the work over to it: the goal is what waits,
 * is accepted, resumed or dropped. The task's own "failed" is only how that run
 * ended, and says nothing once the goal exists.
 */
async function handedToGoal(task: TaskOutcome): Promise<boolean> {
  if (task.type !== "goal") return false
  // Only a goal that exists can be waiting for the person.
  if (awaitsApproval(task)) return true
  try {
    const last = await getDb()
      .scheduledTaskRuns.where("[taskId+startedAt]")
      .between([task.id, Dexie.minKey], [task.id, Dexie.maxKey])
      .last()
    return Boolean(goalIdOf(last?.output))
  } catch {
    // A run that cannot be read does not hide the task, nor any other one.
    return false
  }
}

/** Of `tasks`, those that failed and wait on the person themselves. One run is read at a time. */
export async function selectFailedTasks<T extends TaskOutcome>(tasks: readonly T[]): Promise<T[]> {
  const waiting: T[] = []
  for (const task of tasks) {
    if (endsInFailure(task) && !(await handedToGoal(task))) waiting.push(task)
  }
  return waiting
}

function goalIdOf(output: unknown): string | undefined {
  let value = output
  if (typeof value === "string") {
    try {
      value = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  const goalId = (value as { goalId?: unknown } | null | undefined)?.goalId
  return typeof goalId === "string" && goalId ? goalId : undefined
}

/** When the task row last changed, epoch ms. */
export function taskUpdatedAt(task: { updatedAt: Date | string | number }): number {
  const at = new Date(task.updatedAt).getTime()
  return Number.isNaN(at) ? 0 : at
}

export async function listFailedTasks(): Promise<DBScheduledTask[]> {
  const db = getDb()
  const [inError, everFailed] = await Promise.all([
    db.scheduledTasks.where("status").equals("error").toArray(),
    db.scheduledTasks.where("failureCount").above(0).toArray(),
  ])
  const candidates = new Map([...inError, ...everFailed].map((task) => [task.id, task]))
  return selectFailedTasks([...candidates.values()])
}

/** A board task held up by a dependency that can no longer finish. */
export interface StuckAgentTask {
  id: string
  agentId: string
  title: string
  updatedAt: number
  /** The cancelled dependency, or `null` when its task was deleted. */
  waitsFor: { title: string } | null
}

/**
 * Blocked board tasks that stay blocked until somebody removes the dependency
 * or cancels the task. One whose dependency can still finish is not listed.
 */
export async function listStuckAgentTasks(): Promise<StuckAgentTask[]> {
  const db = getDb()
  const blocked = await db.agentTasks.where("status").equals("blocked").toArray()
  const ids = [...new Set(blocked.flatMap((task) => task.dependencies))]
  const rows = await db.agentTasks.bulkGet(ids)
  const dependencies = new Map(ids.map((id, index) => [id, rows[index]]))
  return blocked.flatMap((task) => {
    const dead = task.dependencies.find((id) => {
      const dependency = dependencies.get(id)
      return !dependency || dependency.status === "cancelled"
    })
    if (dead === undefined) return []
    const dependency = dependencies.get(dead)
    return [
      {
        id: task.id,
        agentId: task.agentId,
        title: task.title,
        updatedAt: task.updatedAt,
        waitsFor: dependency ? { title: dependency.title } : null,
      },
    ]
  })
}

export type ObligationKind = "draft" | "sla" | "goal" | "task"

/** Whether the task stopped for want of an approver rather than broke. */
export function awaitsApproval(task: Pick<DBScheduledTask, "lastTerminalReason">): boolean {
  return task.lastTerminalReason === "needs-approval"
}

/** The reference a report keeps of an obligation: its kind and the row's own id. */
export function obligationRef(kind: ObligationKind, id: string): string {
  return `${kind}:${id}`
}

export type OpenObligation =
  | { kind: "draft"; row: ConnectorDraftRow }
  | { kind: "sla"; row: ConversationOverrideRow }
  | { kind: "goal"; row: Goal }
  | { kind: "task"; row: DBScheduledTask }

/**
 * The obligation behind a stored reference, or `null` once it is settled.
 * A read that fails throws: "could not look" is not "done".
 */
export async function readOpenObligation(ref: string, now: number): Promise<OpenObligation | null> {
  const split = ref.indexOf(":")
  const kind = ref.slice(0, split) as ObligationKind
  const id = ref.slice(split + 1)
  const db = getDb()
  switch (kind) {
    case "draft": {
      const row = await db.connectorDrafts.get(id)
      return row && isOpenDraft(row, now) ? { kind, row } : null
    }
    case "sla": {
      const row = await db.conversationOverrides.get(id)
      return row && isOverdue(row, now) ? { kind, row } : null
    }
    case "goal": {
      const row = await db.chatGoals.get(id)
      return row && isStalledGoal(row) ? { kind, row } : null
    }
    case "task": {
      const row = await db.scheduledTasks.get(id)
      return row && (await selectFailedTasks([row])).length > 0 ? { kind, row } : null
    }
    default:
      return null
  }
}
