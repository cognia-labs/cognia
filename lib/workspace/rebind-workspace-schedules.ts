/**
 * Settle a removed workspace's schedules: decide what happens to each one
 * before anything is removed, show it in the confirm, then apply it task by
 * task with a result for every one.
 *
 * Schedules live in the scheduler's own store, outside `PROJECT_SCOPED_TABLES`,
 * so removing a workspace used to leave every schedule it owned pointing at an
 * id that no longer existed. `taskVisibleInWorkspace` only lets an UNBOUND task
 * through, so those rows were hidden from every workspace at once: still
 * firing, never listed, uncorrectable.
 *
 * What happens to a task follows the removal mode:
 * - detach: a task the workspace owns moves to the fallback workspace, the same
 *   place the conversations landed, so a schedule stays next to the
 *   conversation it posts into. Its conversations keep their ids, so nothing
 *   it posts into goes away.
 * - delete-data: a task that posts into one of the workspace's conversations
 *   (`payload.sessionId`) is paused and loses that conversation: the
 *   conversation is deleted, and a schedule left enabled on it would fail at
 *   every fire with "Session not found". Whatever workspace owns it. A
 *   task the workspace owns that starts its own conversations is unbound,
 *   because an unbound schedule is listed in every workspace, which is where
 *   the user can see it and decide. Deleting a schedule is not a side effect
 *   this dialog promises.
 *
 * An archived workspace starts no run of a task that names it (its own binding,
 * its frozen execution context or the conversation it posts into,
 * `lib/scheduler/archived-workspace-gate.ts`). Where its contents land is not
 * archived, so those tasks are paused by the same write that takes the
 * workspace from them (`hold`): removing the workspace must not be what starts
 * them again.
 *
 * A Bot's schedules are the Bot's: it writes them from its own triggers, and
 * they go where it goes (`removed-workspace-automation.ts`). They are in no plan.
 *
 * Either way a task that froze an execution binding naming the removed
 * workspace (`payload.executionContext`, migrated rows) loses it too, as the
 * workspace's conversations lose theirs in `detachProjectContents`. A chat
 * run resolves its owning workspace from that binding before the task's own
 * `projectId`, so leaving it would keep every fire attributed to a workspace
 * that no longer exists.
 *
 * A task moved to an always-on Host is a placeholder here (`owner.kind ===
 * "remote-host"`): a record of where the task went. The Host runs it against
 * its own copy of the workspace, which this removal does not touch, and
 * `updateTask` refuses to edit a placeholder. It is reported, never written,
 * and never interrupts the rest. A task that vanished between the plan
 * and the write is reported as such, not counted as settled.
 *
 * The plan is shown and kept (a removal can be resumed days later), so it says
 * what was going to happen, never what may still be written. Each write is
 * decided from the task as it is now: one pointed at another workspace or
 * another conversation meanwhile is left running where it was sent.
 *
 * The writes go through `TaskScheduler.updateTask`, the path the task detail
 * panel uses, so `null` means "unbind" exactly the way it does there, and the
 * payload is merged, so only the named fields change.
 */

import type { ScheduledTask, UpdateScheduledTaskInput } from "@/types/scheduler"
import type { ProjectRemovalMode } from "@/lib/db/project-scope"
import { isOwnedElsewhere } from "@/lib/placement/ownership"

type RebindableTask = Pick<
  ScheduledTask,
  "id" | "name" | "type" | "projectId" | "owner" | "status"
> & {
  payload?: ScheduledTask["payload"]
}

/** What the removal does to one task, as the confirm lists it. `hold` only pauses it. */
export type ScheduleRebindAction = "move" | "unbind" | "pause" | "clear-binding" | "hold"

export interface ScheduleRebindStep {
  taskId: string
  name: string
  action: ScheduleRebindAction
  /** A placeholder of a task that runs on another Host: reported, never written. */
  remote: boolean
  /** Active, but stopped by the archived workspace: paused so that it stays stopped. */
  hold?: true
  /** The workspace's conversation a held task posts into, which alone may be what held it. */
  sessionId?: string
}

/** The workspace being removed, as far as its schedules are concerned. */
export type RemovedWorkspace = { id: string; isArchived?: boolean }

export type ScheduleRebindOutcome =
  /** Written as planned. */
  | "settled"
  /** Runs on another Host against its own copy of the workspace; left as it is. */
  | "remote"
  /** Gone before it could be written. */
  | "missing"
  /** Pointed somewhere else since the plan was made; its new target is left alone. */
  | "retargeted"

export interface ScheduleRebindResult extends ScheduleRebindStep {
  outcome: ScheduleRebindOutcome
}

export interface RebindWorkspaceSchedulesDeps {
  listTasks: () => Promise<RebindableTask[]>
  getTask: (taskId: string) => Promise<RebindableTask | null | undefined>
  updateTask: (
    taskId: string,
    input: Pick<UpdateScheduledTaskInput, "projectId" | "payload" | "status">
  ) => Promise<unknown>
  /** Whether a conversation is still there once the contents are settled. */
  sessionExists: (sessionId: string) => Promise<boolean>
}

function payloadOf(task: RebindableTask): {
  sessionId?: unknown
  executionContext?: { projectId?: unknown }
} {
  return (task.payload ?? {}) as { sessionId?: unknown; executionContext?: { projectId?: unknown } }
}

/** Whether the task's frozen execution binding names `projectId`. */
function bindingNames(task: RebindableTask, projectId: string): boolean {
  return payloadOf(task).executionContext?.projectId === projectId
}

async function defaultDeps(): Promise<RebindWorkspaceSchedulesDeps> {
  const [{ schedulerDb }, { getTaskScheduler }, { getDb }] = await Promise.all([
    import("@/lib/scheduler/scheduler-db"),
    import("@/lib/scheduler/task-scheduler"),
    import("@/lib/db/schema"),
  ])
  return {
    listTasks: () => schedulerDb.getAllTasks(),
    getTask: (taskId) => schedulerDb.getTask(taskId),
    updateTask: (taskId, input) => getTaskScheduler().updateTask(taskId, input),
    sessionExists: async (sessionId) => (await getDb().sessions.get(sessionId)) !== undefined,
  }
}

/**
 * Decide what removing `workspace` in `mode` does to each schedule.
 * `sessionIds` are the workspace's conversations (read before the removal
 * deletes them). Tasks the removal does not touch are not listed.
 */
export async function planWorkspaceScheduleRebind(
  workspace: RemovedWorkspace,
  mode: ProjectRemovalMode,
  sessionIds: readonly string[],
  deps?: Pick<RebindWorkspaceSchedulesDeps, "listTasks">
): Promise<ScheduleRebindStep[]> {
  const { listTasks } = deps ?? (await defaultDeps())
  return scheduleSteps(await listTasks(), workspace, mode, new Set(sessionIds))
}

/** Both choices in a single confirmation use exactly the same task snapshot. */
export async function previewWorkspaceSchedules(
  workspace: RemovedWorkspace,
  sessionIds: readonly string[],
  deps?: Pick<RebindWorkspaceSchedulesDeps, "listTasks">
) {
  const { listTasks } = deps ?? (await defaultDeps())
  const tasks = await listTasks()
  const conversations = new Set(sessionIds)
  return {
    detach: scheduleSteps(tasks, workspace, "detach", conversations),
    "delete-data": scheduleSteps(tasks, workspace, "delete-data", conversations),
  }
}

/** Whether two plans do the same to the same schedules, whatever those are called now. */
export function sameSchedulePlan(
  a: readonly ScheduleRebindStep[],
  b: readonly ScheduleRebindStep[]
): boolean {
  const keys = (steps: readonly ScheduleRebindStep[]) =>
    steps.map((s) => JSON.stringify([s.taskId, s.action, s.remote, s.hold === true])).sort()
  return JSON.stringify(keys(a)) === JSON.stringify(keys(b))
}

function scheduleSteps(
  tasks: RebindableTask[],
  { id: projectId, isArchived }: RemovedWorkspace,
  mode: ProjectRemovalMode,
  conversations: ReadonlySet<string>
): ScheduleRebindStep[] {
  const steps: ScheduleRebindStep[] = []
  for (const task of tasks) {
    if (task.type === "bot") continue
    const owned = task.projectId === projectId
    const sessionId = payloadOf(task).sessionId
    const postsHere = typeof sessionId === "string" && conversations.has(sessionId)
    const bound = bindingNames(task, projectId)
    let action: ScheduleRebindAction | null = null
    if (mode === "delete-data" && postsHere) action = "pause"
    else if (owned) action = mode === "detach" ? "move" : "unbind"
    else if (bound) action = "clear-binding"
    const hold = isArchived === true && task.status === "active" && (owned || bound || postsHere)
    if (!action && hold) action = "hold"
    if (!action) continue
    steps.push({
      taskId: task.id,
      name: task.name,
      action,
      remote: isOwnedElsewhere(task.owner),
      ...(hold ? { hold, ...(postsHere ? { sessionId } : {}) } : {}),
    })
  }
  return steps
}

/**
 * The write a task still needs, from what it names now. Empty when it no longer
 * names the workspace or a conversation it was held for and, for a pause, when
 * the conversation it posts into is one the removal did not delete.
 */
function updateFor(
  step: ScheduleRebindStep,
  task: RebindableTask,
  fromProjectId: string,
  toProjectId: string | null,
  conversationGone: boolean
): Pick<UpdateScheduledTaskInput, "projectId" | "payload" | "status"> {
  const payload: Record<string, unknown> = {}
  if (bindingNames(task, fromProjectId)) payload.executionContext = undefined
  const silenced = step.action === "pause" && conversationGone
  if (silenced) payload.sessionId = undefined
  const owned = task.projectId === fromProjectId
  const stillHeld =
    step.hold === true &&
    (owned ||
      "executionContext" in payload ||
      (step.sessionId !== undefined && payloadOf(task).sessionId === step.sessionId))
  return {
    ...(owned ? { projectId: step.action === "move" ? toProjectId : null } : {}),
    ...(Object.keys(payload).length > 0
      ? { payload: payload as UpdateScheduledTaskInput["payload"] }
      : {}),
    // Only a running schedule is paused: a disabled or expired one stays so.
    ...((silenced || stillHeld) && task.status === "active" ? { status: "paused" as const } : {}),
  }
}

/** Whether the task was sent somewhere the plan did not intend. */
function wasRetargeted(
  step: ScheduleRebindStep,
  task: RebindableTask,
  fromProjectId: string,
  toProjectId: string | null,
  conversationGone: boolean
): boolean {
  if (step.action === "pause") {
    return typeof payloadOf(task).sessionId === "string" && !conversationGone
  }
  if (step.action === "hold") return payloadOf(task).sessionId !== step.sessionId
  if (step.action === "clear-binding") return false
  const landing = step.action === "move" ? toProjectId : null
  const projectId = task.projectId ?? null
  return projectId !== fromProjectId && projectId !== landing
}

/**
 * Apply a plan from {@link planWorkspaceScheduleRebind}. Every step gets a
 * result. A placeholder of a remote task and a task that vanished are reported
 * and skipped; a failed write of a local task throws, so the caller keeps the
 * workspace row and the user can retry (a step already written is a no-op the
 * next time: its task no longer names the workspace).
 */
export async function applyWorkspaceScheduleRebind(
  steps: readonly ScheduleRebindStep[],
  fromProjectId: string,
  toProjectId: string | null,
  deps?: RebindWorkspaceSchedulesDeps,
  scope?: { assertActive(): void }
): Promise<ScheduleRebindResult[]> {
  const { getTask, updateTask, sessionExists } = deps ?? (await defaultDeps())
  const results: ScheduleRebindResult[] = []
  for (const step of steps) {
    scope?.assertActive()
    const task = await getTask(step.taskId)
    if (!task) {
      results.push({ ...step, outcome: "missing" })
      continue
    }
    if (isOwnedElsewhere(task.owner)) {
      results.push({ ...step, remote: true, outcome: "remote" })
      continue
    }
    const sessionId = payloadOf(task).sessionId
    const conversationGone = typeof sessionId === "string" && !(await sessionExists(sessionId))
    const target = [step, task, fromProjectId, toProjectId, conversationGone] as const
    const input = updateFor(...target)
    if (Object.keys(input).length > 0) {
      scope?.assertActive()
      const updated = await updateTask(step.taskId, input)
      if (!updated) {
        // `updateTask` answers null for a task that is gone, and for one whose
        // lifecycle moved while the write was pending. Only the first is
        // settled; the second is a failure the retry takes again.
        if (!(await getTask(step.taskId))) {
          results.push({ ...step, outcome: "missing" })
          continue
        }
        throw new Error(`Schedule ${step.taskId} changed while the workspace was being removed`)
      }
    }
    results.push({ ...step, outcome: wasRetargeted(...target) ? "retargeted" : "settled" })
  }
  return results
}
