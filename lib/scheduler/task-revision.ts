import type { ScheduledTask, TaskExecution } from "@/types/scheduler"
import type { SchedulerDatabase } from "./scheduler-db"
import type { TaskVersion } from "./task-wire"

export function initialTaskRevisions(type: string, definitionRevision: string) {
  const processRevision =
    type === "background-command" || type === "monitor" ? definitionRevision : undefined
  return { definitionRevision, processRevision }
}

export function reviewedTaskVersion(task: ScheduledTask): TaskVersion {
  return {
    id: task.id,
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
    definitionRevision: task.definitionRevision,
  }
}

export function matchesTaskVersion(current: TaskVersion, expected: TaskVersion): boolean {
  return (
    current.id === expected.id &&
    (expected.createdAt === undefined || current.createdAt === expected.createdAt) &&
    current.updatedAt === expected.updatedAt &&
    current.definitionRevision === expected.definitionRevision
  )
}

type TaskStamp = Pick<ScheduledTask, "updatedAt" | "definitionRevision">
export function taskPrecondition(task: TaskStamp) {
  return {
    expectedUpdatedAt: task.updatedAt.toISOString(),
    expectedDefinitionRevision: task.definitionRevision ?? null,
  }
}
export type TaskPrecondition = ReturnType<typeof taskPrecondition> & { expectedCreatedAt?: string }

export function matchesTaskPrecondition(
  task: TaskStamp & Partial<Pick<ScheduledTask, "createdAt" | "nextRunAt">>,
  expected: Partial<TaskOccurrenceTarget>
) {
  return (
    (expected.expectedNextRunAt === undefined ||
      (task.nextRunAt?.toISOString() ?? null) === expected.expectedNextRunAt) &&
    (expected.expectedCreatedAt === undefined ||
      task.createdAt?.toISOString() === expected.expectedCreatedAt) &&
    (expected.expectedUpdatedAt === undefined ||
      task.updatedAt.toISOString() === expected.expectedUpdatedAt) &&
    (expected.expectedDefinitionRevision === undefined ||
      (task.definitionRevision ?? null) === expected.expectedDefinitionRevision)
  )
}

export function sameTaskDefinition(task: ScheduledTask, expected: ScheduledTask): boolean {
  return (
    task.id === expected.id &&
    task.createdAt.getTime() === expected.createdAt.getTime() &&
    task.definitionRevision === expected.definitionRevision
  )
}

export function sameTaskRevision(task: ScheduledTask, expected: ScheduledTask): boolean {
  return (
    sameTaskDefinition(task, expected) && task.updatedAt.getTime() === expected.updatedAt.getTime()
  )
}

export type TaskActionTarget = Required<TaskPrecondition>

export function taskActionTarget(task: ScheduledTask): TaskActionTarget {
  return { ...taskPrecondition(task), expectedCreatedAt: task.createdAt.toISOString() }
}

export function taskOccurrenceTarget(task: ScheduledTask) {
  return { ...taskActionTarget(task), expectedNextRunAt: task.nextRunAt?.toISOString() ?? null }
}

export type TaskOccurrenceTarget = ReturnType<typeof taskOccurrenceTarget>

export function sameActionDefinition(left?: TaskActionTarget, right?: TaskActionTarget): boolean {
  return (
    left?.expectedCreatedAt === right?.expectedCreatedAt &&
    left?.expectedDefinitionRevision === right?.expectedDefinitionRevision
  )
}

export function sameActionTarget(left?: TaskActionTarget, right?: TaskActionTarget): boolean {
  return sameActionDefinition(left, right) && left?.expectedUpdatedAt === right?.expectedUpdatedAt
}

export function matchesRunRevision(
  actual: string | undefined,
  expected: string | null | undefined
): boolean {
  return expected === undefined || (actual ?? null) === expected
}

export function retryChainRevision(
  execution: Pick<TaskExecution, "retryAttempt" | "runRevision" | "originRunRevision">
): string | undefined {
  return (
    execution.originRunRevision ??
    (execution.retryAttempt === 0 ? execution.runRevision : undefined)
  )
}

export function belongsToRetryChain(run: TaskExecution, execution: TaskExecution): boolean {
  return (
    run.id !== execution.id &&
    run.taskId === execution.taskId &&
    (run.originExecutionId ?? run.id) === (execution.originExecutionId ?? execution.id) &&
    retryChainRevision(run) === retryChainRevision(execution)
  )
}

export async function readRetryAttempts(
  home: Pick<SchedulerDatabase, "getExecution" | "getTaskExecutions">,
  execution: TaskExecution,
  signal: AbortSignal
) {
  const { taskId, retryAttempt, originExecutionId } = execution
  const attempts: TaskExecution[] = []
  if (!originExecutionId || !retryAttempt) return { attempts, complete: retryAttempt === 0 }
  if (retryAttempt === 1) {
    const root = await home.getExecution(originExecutionId, { expectedTaskId: taskId })
    if (root && root.retryAttempt === 0 && belongsToRetryChain(root, execution)) attempts.push(root)
    return { attempts, complete: attempts.length === 1 }
  }
  const pageSize = 50
  const observed = new Set<number>()
  let cursor: TaskExecution | undefined
  while (observed.size < retryAttempt) {
    signal.throwIfAborted()
    const page = await home.getTaskExecutions(
      taskId,
      pageSize,
      cursor?.startedAt.toISOString(),
      cursor?.id
    )
    for (const run of page) {
      if (run.retryAttempt >= retryAttempt || !belongsToRetryChain(run, execution)) continue
      observed.add(run.retryAttempt)
      attempts.push(run)
    }
    if (page.length < pageSize) break
    cursor = page.at(-1)
  }
  return { attempts, complete: observed.size === retryAttempt }
}
