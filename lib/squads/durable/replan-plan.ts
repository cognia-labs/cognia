/**
 * What a re-plan decision adds, with every reference in it resolved.
 *
 * The lead names tasks and members it is only just proposing, so they have no
 * id yet: `dependsOn` may hold a title and `assignedTo` a name. Each one must
 * mean exactly one thing. A dependency that means nothing would let its task
 * start without the work it waits for, and an assignee that means nothing
 * would hand specialist work to whoever is free, so either refuses the
 * decision and says why. The lead gets that answer with its retry.
 */
import {
  replanDecisionSchema,
  type ReplanDecision,
  type ReplanNewMember,
  type ReplanNewTask,
} from "../gates/replan-schema"

export interface ReplanScope {
  /** The remaining tasks and the ones that just ran. */
  tasks: ReadonlyArray<{ id: string; title: string }>
  /** A task of an earlier wave that finished, which `tasks` does not list. */
  isFinished: (taskId: string) => boolean
  /** Members who can take a task now. */
  members: ReadonlyArray<{ id: string; name: string }>
  canAddTasks: boolean
  canRecruit: boolean
  /** The most tasks, and the most members, one checkpoint may add. */
  maxInjected: number
}

/** An existing row, or the position of one this decision proposes. */
export type ReplanRef = { id: string } | { proposed: number }

export interface PlannedReplanTask {
  task: ReplanNewTask
  assignee?: ReplanRef
  /** Proposed ones are positions in `ReplanAdditions.tasks`, always earlier. */
  dependencies: ReplanRef[]
}

export interface ReplanAdditions {
  members: ReplanNewMember[]
  /** Prerequisites first. */
  tasks: PlannedReplanTask[]
}

export type ReplanAdditionsResult =
  { ok: true; additions: ReplanAdditions } | { ok: false; issues: string[] }

const same = (a: string, b: string) => a.trim() === b.trim()

/** `null` when it means nothing, `"ambiguous"` when it means more than one thing. */
function resolveRef(
  raw: string,
  existing: ReadonlyArray<{ id: string; label: string }>,
  proposed: readonly string[]
): ReplanRef | "ambiguous" | null {
  const ref = raw.trim()
  if (existing.some((row) => row.id === ref)) return { id: ref }
  const matches: ReplanRef[] = [
    ...existing.filter((row) => same(row.label, ref)).map((row) => ({ id: row.id })),
    ...proposed.flatMap((label, index) => (same(label, ref) ? [{ proposed: index }] : [])),
  ]
  if (matches.length > 1) return "ambiguous"
  return matches[0] ?? null
}

/** Positions of `tasks`, prerequisites first, or null when they wait on each other. */
function prerequisitesFirst(tasks: readonly PlannedReplanTask[]): number[] | null {
  const order: number[] = []
  const placed = new Set<number>()
  while (order.length < tasks.length) {
    const next = tasks.findIndex(
      (task, index) =>
        !placed.has(index) &&
        task.dependencies.every((dep) => !("proposed" in dep) || placed.has(dep.proposed))
    )
    if (next === -1) return null
    placed.add(next)
    order.push(next)
  }
  return order
}

export function planReplanAdditions(
  decision: ReplanDecision,
  scope: ReplanScope
): ReplanAdditionsResult {
  const { newTasks, newMembers } = decision
  if (newTasks.length === 0 && newMembers.length === 0) {
    return { ok: true, additions: { members: [], tasks: [] } }
  }
  const issues: string[] = []
  if (decision.action !== "inject" && decision.action !== "recruit") {
    issues.push(
      `newTasks and newMembers only go with "inject" or "recruit", not with "${decision.action}"`
    )
  }
  if (newTasks.length > 0 && !scope.canAddTasks) issues.push("this run cannot add tasks")
  if (newMembers.length > 0 && !scope.canRecruit) issues.push("this run cannot recruit members")
  for (const [name, list] of [
    ["newTasks", newTasks],
    ["newMembers", newMembers],
  ] as const) {
    if (list.length > scope.maxInjected) {
      issues.push(`${name}: at most ${scope.maxInjected} at a time, got ${list.length}`)
    }
  }

  const taskRows = scope.tasks.map((task) => ({ id: task.id, label: task.title }))
  const memberRows = scope.members.map((member) => ({ id: member.id, label: member.name }))
  const titles = newTasks.map((task) => task.title)
  const names = newMembers.map((member) => member.name)

  const planned = newTasks.map((task): PlannedReplanTask => {
    const dependencies: ReplanRef[] = []
    for (const raw of task.dependsOn) {
      const ref = scope.isFinished(raw) ? { id: raw } : resolveRef(raw, taskRows, titles)
      if (ref === null) {
        issues.push(`task "${task.title}" depends on "${raw}", which is no task of this run`)
      } else if (ref === "ambiguous") {
        issues.push(`task "${task.title}" depends on "${raw}", which several tasks are called`)
      } else dependencies.push(ref)
    }
    if (!task.assignedTo?.trim()) return { task, dependencies }
    const assignee = resolveRef(task.assignedTo, memberRows, names)
    if (assignee !== null && assignee !== "ambiguous") return { task, assignee, dependencies }
    issues.push(
      assignee === null
        ? `task "${task.title}" is assigned to "${task.assignedTo}", who is not a member or in newMembers`
        : `task "${task.title}" is assigned to "${task.assignedTo}", which several members are called`
    )
    return { task, dependencies }
  })

  const order = prerequisitesFirst(planned)
  if (!order) issues.push("newTasks wait on each other")
  if (issues.length > 0 || !order) return { ok: false, issues }

  const position = new Map(order.map((from, to) => [from, to]))
  return {
    ok: true,
    additions: {
      members: newMembers,
      tasks: order.map((index) => ({
        ...planned[index]!,
        dependencies: planned[index]!.dependencies.map((dep) =>
          "proposed" in dep ? { proposed: position.get(dep.proposed)! } : dep
        ),
      })),
    },
  }
}

/** The decision schema, refusing what `scope` cannot carry out. */
export function replanDecisionSchemaFor(scope: ReplanScope) {
  return replanDecisionSchema.superRefine((decision, ctx) => {
    const result = planReplanAdditions(decision, scope)
    if (result.ok) return
    for (const message of result.issues) ctx.addIssue({ code: "custom", message })
  })
}
