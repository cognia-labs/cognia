/**
 * A teammate's change to its run's plan: tasks added, tasks dropped (ADR-0278).
 *
 * Pure. The request names tasks by id or title; `planChange` resolves every
 * name against the plan as it is now, refuses what the plan cannot take, and
 * says which limits the change goes beyond. Within them the Host applies it at
 * once; beyond them a person decides, and the same function runs again on the
 * plan of that moment before anything is written.
 */

import { z } from "zod"
import type { AgentTeamTask, CreateTaskInput } from "@cognia/plugin-contract/types/agent/agent-team"
import type {
  SquadPlanChange,
  SquadPlanChangeTask,
  SquadPlanLimit,
} from "@cognia/plugin-contract/types/execution/run"

import { planReplanAdditions, type PlannedReplanTask } from "../durable/replan-plan"
import { addedByRunMetadata } from "../squad/task-scope"
import { validateTeamTaskGraph } from "../synthesize-workflow"
import { isNotStarted, planVersionOf } from "./task-board"

export const MAX_ADDED_TASKS_PER_CHANGE = 5
/** The plan of one run stops growing here, whatever its budget. */
export const MAX_RUN_TASKS = 128

/** `AgentTeamTask.metadata` key naming the change that added or dropped the task. */
export const PLAN_CHANGE_KEY = "planChangeId"

const planChangeRequestSchema = z.object({
  planVersion: z.string().min(1),
  reason: z.string().trim().min(1),
  add: z
    .array(
      z.object({
        title: z.string().trim().min(1),
        description: z.string().trim().min(1),
        expectedOutput: z.string().optional(),
        stage: z.string().optional(),
        dependsOn: z.array(z.string()).default([]),
        blocks: z.array(z.string()).default([]),
        access: z.enum(["read", "write"]).optional(),
      })
    )
    .default([]),
  drop: z.array(z.string()).default([]),
})

export interface PlanScope {
  /** Every task of the run, whatever its status. */
  tasks: readonly AgentTeamTask[]
  memberId: string
  /** The task the proposer works on. */
  taskId?: string
  /** What that task may do; new tasks default to it. */
  memberAccess: "read" | "write"
  budget: { used: number; limit: number }
}

/** A change whose every name is an existing task or one it adds. */
export interface ResolvedPlanChange {
  add: Array<PlannedReplanTask & { access: "read" | "write" }>
  dropIds: string[]
  /** Existing tasks that wait for something else afterwards. */
  waits: Array<{ taskId: string; keep: string[]; added: number[] }>
}

export type PlanChangeResult =
  | { ok: true; change: Omit<SquadPlanChange, "id" | "byName">; resolved: ResolvedPlanChange }
  | { ok: false; issues: string[]; stale?: true }

const ENDED = new Set(["completed", "cancelled", "failed", "review"])

/** Average spent on a task that ran, for what the open ones will likely cost. */
function expectedUse(scope: PlanScope, openTasks: number): number | undefined {
  const ran = scope.tasks.filter((task) => ENDED.has(task.status) && task.startedAt).length
  if (ran === 0) return undefined
  return scope.budget.used + (scope.budget.used / ran) * openTasks
}

/** Check and resolve a request made on the plan version the member read. */
export function planChangeRequest(raw: unknown, scope: PlanScope): PlanChangeResult {
  const parsed = planChangeRequestSchema.safeParse(raw)
  if (!parsed.success)
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
    }
  const { planVersion, reason, add, drop } = parsed.data
  if (planVersion !== planVersionOf(scope.tasks))
    return {
      ok: false,
      stale: true,
      issues: ["the plan changed since you read it; read this version and decide again"],
    }
  return planChange(
    {
      reason,
      add: add.map((task) => ({ ...task, access: task.access ?? scope.memberAccess })),
      drop,
    },
    scope
  )
}

/** Check and resolve a change against the plan as it is now. */
export function planChange(
  request: { reason: string; add: SquadPlanChangeTask[]; drop: string[] },
  scope: PlanScope
): PlanChangeResult {
  const issues: string[] = []
  const byId = new Map(scope.tasks.map((task) => [task.id, task]))
  const find = (ref: string): AgentTeamTask | undefined => {
    const exact = byId.get(ref.trim())
    if (exact) return exact
    const named = scope.tasks.filter(
      (task) => task.title.trim() === ref.trim() && task.status !== "cancelled"
    )
    if (named.length > 1) issues.push(`several tasks are called "${ref}"; use the id`)
    return named.length === 1 ? named[0] : undefined
  }

  if (request.add.length === 0 && request.drop.length === 0) issues.push("the change is empty")
  if (request.add.length > MAX_ADDED_TASKS_PER_CHANGE)
    issues.push(`at most ${MAX_ADDED_TASKS_PER_CHANGE} new tasks at a time`)
  if (scope.tasks.length + request.add.length > MAX_RUN_TASKS)
    issues.push(`a run holds at most ${MAX_RUN_TASKS} tasks`)

  const dropped = new Map<string, AgentTeamTask>()
  for (const ref of request.drop) {
    const task = find(ref)
    if (!task) issues.push(`"${ref}" is no task of this run`)
    else if (!isNotStarted(task)) issues.push(`"${task.title}" already started or ended`)
    else if (task.status === "claimed" && task.claimedBy !== scope.memberId)
      issues.push(`"${task.title}" is held by another member; ask them first`)
    else dropped.set(task.id, task)
  }

  const live = scope.tasks.filter((task) => task.status !== "cancelled" && !dropped.has(task.id))
  for (const task of request.add)
    if (live.some((row) => !ENDED.has(row.status) && row.title.trim() === task.title.trim()))
      issues.push(`the plan already has a task called "${task.title}"`)

  const planned = planReplanAdditions(
    {
      action: request.add.length > 0 ? "inject" : "continue",
      reasoning: request.reason,
      newTasks: request.add,
      newMembers: [],
      cancelTaskIds: [],
      reorderTaskIds: [],
    },
    {
      tasks: live.filter((task) => task.status !== "failed"),
      isFinished: (id) => byId.get(id)?.status === "completed",
      members: [],
      canAddTasks: true,
      canRecruit: false,
      maxInjected: MAX_ADDED_TASKS_PER_CHANGE,
    }
  )
  if (!planned.ok) issues.push(...planned.issues)
  // Prerequisites first. Each row carries the very task it was planned from.
  const added = (planned.ok ? planned.additions.tasks : []).map((row) => {
    const { access, blocks } = row.task as SquadPlanChangeTask
    return { ...row, access, blocks }
  })

  const extraWaits = new Map<string, number[]>()
  added.forEach(({ task, blocks }, index) => {
    for (const ref of blocks) {
      const target = find(ref)
      if (!target || dropped.has(target.id))
        issues.push(`"${task.title}" blocks "${ref}", which is no open task`)
      else if (!isNotStarted(target))
        issues.push(`"${target.title}" already started, so it cannot wait for "${task.title}"`)
      else extraWaits.set(target.id, [...(extraWaits.get(target.id) ?? []), index])
    }
  })

  const waits: ResolvedPlanChange["waits"] = []
  for (const task of live) {
    if (!isNotStarted(task)) continue
    const keep = task.dependencies.filter((id) => !dropped.has(id))
    const newWaits = extraWaits.get(task.id) ?? []
    if (keep.length < task.dependencies.length && newWaits.length === 0) {
      const lost = task.dependencies.flatMap((id) => dropped.get(id)?.title ?? [])
      issues.push(
        `"${task.title}" waits for "${lost.join('", "')}"; add a task that blocks it instead`
      )
    }
    if (keep.length < task.dependencies.length || newWaits.length > 0)
      waits.push({ taskId: task.id, keep, added: newWaits })
  }
  if (issues.length > 0) return { ok: false, issues }

  const resolved: ResolvedPlanChange = { add: added, dropIds: [...dropped.keys()], waits }
  try {
    checkGraph(live, resolved)
  } catch {
    return { ok: false, issues: ["the tasks would wait for each other in a circle"] }
  }

  const beyond: SquadPlanLimit[] = []
  const open = live.filter((task) => !ENDED.has(task.status)).length + added.length
  const expected = added.length > 0 ? expectedUse(scope, open) : undefined
  if (expected !== undefined && expected > scope.budget.limit) beyond.push("budget")
  if (scope.memberAccess === "read" && added.some((task) => task.access === "write"))
    beyond.push("write_access")

  return {
    ok: true,
    resolved,
    change: {
      byId: scope.memberId,
      ...(scope.taskId ? { taskId: scope.taskId } : {}),
      reason: request.reason,
      add: request.add,
      titles: Object.fromEntries(
        request.add
          .flatMap((task) => [...task.dependsOn, ...task.blocks])
          .flatMap((ref) => {
            const task = byId.get(ref.trim())
            return task ? [[ref, task.title]] : []
          })
      ),
      drop: [...dropped.values()].map((task) => ({ id: task.id, title: task.title })),
      beyond,
    },
  }
}

function checkGraph(live: readonly AgentTeamTask[], change: ResolvedPlanChange): void {
  const done = new Set(live.filter((task) => task.status === "completed").map((task) => task.id))
  const addedId = (index: number) => `added:${index}`
  const waits = new Map(change.waits.map((row) => [row.taskId, row]))
  const rows = live
    .filter((task) => !done.has(task.id))
    .map((task) => {
      const wait = waits.get(task.id)
      return wait ? { ...task, dependencies: [...wait.keep, ...wait.added.map(addedId)] } : task
    })
  const known = new Set(rows.map((task) => task.id))
  const added = change.add.map(
    (task, index) =>
      ({
        id: addedId(index),
        dependencies: task.dependencies.map((dep) =>
          "id" in dep ? dep.id : addedId(dep.proposed)
        ),
      }) as AgentTeamTask
  )
  if (rows.length + added.length === 0) return
  // A dependency outside the run's own tasks is somebody else's finished work.
  const outside = rows.flatMap((task) => task.dependencies.filter((id) => !known.has(id)))
  validateTeamTaskGraph([...rows, ...added], new Set([...done, ...outside]))
}

/** Where a change is written. Every call is synchronous, so the change is one step. */
export interface PlanWriter {
  addTask(input: CreateTaskInput): AgentTeamTask
  updateTask(taskId: string, updates: Partial<AgentTeamTask>): void
}

export interface ApplyPlanChangeInput {
  runId: string
  teamId: string
  changeId: string
  change: ResolvedPlanChange
  tasks: readonly AgentTeamTask[]
  /** The proposer's repository, where the tasks it adds work too. */
  repositoryId?: string
}

/** Write a resolved change to the board; returns the tasks it added. */
export function applyPlanChange(input: ApplyPlanChangeInput, writer: PlanWriter): AgentTeamTask[] {
  const { change, changeId } = input
  const byId = new Map(input.tasks.map((task) => [task.id, task]))
  const added: AgentTeamTask[] = []
  for (const { task, dependencies, access } of change.add)
    added.push(
      writer.addTask({
        teamId: input.teamId,
        title: task.title,
        description: task.description,
        ...(task.stage ? { stage: task.stage } : {}),
        ...(task.expectedOutput ? { expectedOutput: task.expectedOutput } : {}),
        dependencies: dependencies.map((dep) => ("id" in dep ? dep.id : added[dep.proposed]!.id)),
        metadata: {
          ...addedByRunMetadata(input.runId),
          [PLAN_CHANGE_KEY]: changeId,
          access,
          ...(input.repositoryId ? { repositoryId: input.repositoryId } : {}),
        },
      })
    )
  for (const { taskId, keep, added: waits } of change.waits)
    writer.updateTask(taskId, {
      dependencies: [...keep, ...waits.map((index) => added[index]!.id)],
    })
  for (const taskId of change.dropIds)
    writer.updateTask(taskId, {
      status: "cancelled",
      completedAt: new Date(),
      claimedBy: undefined,
      offer: undefined,
      metadata: { ...byId.get(taskId)?.metadata, [PLAN_CHANGE_KEY]: changeId },
    })
  return added
}

/** Whether a change already reached the board, on this leg or an earlier one. */
export function isPlanChangeApplied(tasks: readonly AgentTeamTask[], changeId: string): boolean {
  return tasks.some((task) => task.metadata?.[PLAN_CHANGE_KEY] === changeId)
}
