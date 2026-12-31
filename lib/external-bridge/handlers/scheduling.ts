/**
 * Agent-facing scheduler tools.
 *
 * These are withheld from chat builds unless the conversation explicitly opts
 * in. Once present, writes remain provenance-scoped: an agent session can list
 * and cancel only tasks carrying its own `{ kind: "agent", sessionId }`
 * creator record.
 */

import { isTauri } from "@/lib/tauri"
import { captureDatabaseScope } from "@/lib/db/schema"
import { proxyToRenderer } from "@/lib/external-bridge/orchestration-proxy-client"
import { getTaskScheduler } from "@/lib/scheduler/task-scheduler"
import { taskActionTarget } from "@/lib/scheduler/task-revision"
import { assertAgentMayRead, assertTaskWriteAllowed } from "@/lib/scheduler/write-authority"
import { MAX_INTERVAL_MS, MIN_INTERVAL_MS } from "@/lib/loop/interval"
import type { CreateScheduledTaskInput, ScheduledTask } from "@/types/scheduler"

export interface ScheduleTaskInput {
  sessionId: string
  prompt: string
  name?: string
  intervalMs?: number
  cronExpression?: string
  timezone?: string
}

export interface ScheduleTaskOutput {
  ok: boolean
  task?: {
    id: string
    name: string
    status: ScheduledTask["status"]
    nextRunAt?: string
  }
  error?: string
}

export interface ListScheduledTasksInput {
  sessionId: string
}

export interface ListScheduledTasksOutput {
  ok: boolean
  tasks?: Array<{
    id: string
    name: string
    status: ScheduledTask["status"]
    trigger: ScheduledTask["trigger"]
    nextRunAt?: string
    lastError?: string
  }>
  error?: string
}

export interface CancelScheduledTaskInput {
  sessionId: string
  taskId: string
}

export interface CancelScheduledTaskOutput {
  ok: boolean
  cancelled?: boolean
  error?: string
}

type SchedulerPort = Pick<
  ReturnType<typeof getTaskScheduler>,
  "createTask" | "getTask" | "getAllTasks" | "deleteTask"
>

interface SchedulingDeps {
  assertCurrent?: () => void
  scheduler?: SchedulerPort
  getSession?: (sessionId: string) => Promise<
    | {
        id: string
        characterId?: string
        projectId?: string | null
        platformBinding?: { adapterId?: string; conversationKey?: string }
      }
    | undefined
  >
}

export function captureScheduleRequest(signal?: AbortSignal, scope = captureDatabaseScope()) {
  return {
    signal,
    assertCurrent() {
      signal?.throwIfAborted()
      if (!scope.isActive()) throw new Error("The scheduler account changed")
    },
  }
}

function isOwnedByAgentSession(task: ScheduledTask, sessionId: string): boolean {
  return task.createdBy?.kind === "agent" && task.createdBy.sessionId === sessionId
}

function summarizeTask(task: ScheduledTask): NonNullable<ScheduleTaskOutput["task"]> {
  return {
    id: task.id,
    name: task.name,
    status: task.status,
    ...(task.nextRunAt ? { nextRunAt: task.nextRunAt.toISOString() } : {}),
  }
}

function taskName(input: ScheduleTaskInput): string {
  const compact = (input.name?.trim() || input.prompt.trim()).replace(/\s+/g, " ")
  return compact.length <= 72 ? compact : `${compact.slice(0, 71)}…`
}

function buildTrigger(input: ScheduleTaskInput): CreateScheduledTaskInput["trigger"] | string {
  const hasInterval = input.intervalMs !== undefined
  const hasCron = Boolean(input.cronExpression?.trim())
  if (hasInterval === hasCron) {
    return "schedule_task requires exactly one of intervalMs or cronExpression"
  }
  if (hasInterval) {
    if (
      !Number.isFinite(input.intervalMs) ||
      !Number.isInteger(input.intervalMs) ||
      input.intervalMs! < MIN_INTERVAL_MS ||
      input.intervalMs! > MAX_INTERVAL_MS
    ) {
      return `intervalMs must be an integer between ${MIN_INTERVAL_MS} and ${MAX_INTERVAL_MS}`
    }
    return { type: "interval", intervalMs: input.intervalMs }
  }
  return {
    type: "cron",
    cronExpression: input.cronExpression!.trim(),
    ...(input.timezone?.trim() ? { timezone: input.timezone.trim() } : {}),
  }
}

async function resolveSession(
  sessionId: string,
  deps: SchedulingDeps
): Promise<
  | {
      id: string
      characterId?: string
      projectId?: string | null
      platformBinding?: { adapterId?: string; conversationKey?: string }
    }
  | undefined
> {
  if (deps.getSession) return deps.getSession(sessionId)
  const { getSession } = await import("@/lib/db/sessions")
  return getSession(sessionId)
}

export async function scheduleTask(
  input: ScheduleTaskInput,
  request = captureScheduleRequest()
): Promise<ScheduleTaskOutput> {
  if (isTauri()) return scheduleTaskCore(input, request)
  return proxyToRenderer<ScheduleTaskOutput>("schedule_task", { ...input }, request.signal)
}

export async function scheduleTaskCore(
  input: ScheduleTaskInput,
  deps: SchedulingDeps = {}
): Promise<ScheduleTaskOutput> {
  if (!input.sessionId?.trim() || !input.prompt?.trim()) {
    return { ok: false, error: "schedule_task requires non-empty sessionId and prompt" }
  }
  const trigger = buildTrigger(input)
  if (typeof trigger === "string") return { ok: false, error: trigger }

  try {
    const assertCurrent = deps.assertCurrent ?? captureScheduleRequest().assertCurrent
    assertCurrent()
    const session = await resolveSession(input.sessionId, deps)
    assertCurrent()
    if (!session) return { ok: false, error: `session not found: ${input.sessionId}` }
    const binding = session.platformBinding
    const isImBound = Boolean(binding?.adapterId && binding?.conversationKey)

    const taskType = isImBound ? "connection:scheduled:digest" : "chat"
    await assertTaskWriteAllowed({ taskType, source: "agent", sessionId: input.sessionId })
    assertCurrent()
    const task = await (deps.scheduler ?? getTaskScheduler()).createTask(
      {
        name: taskName(input),
        description: `Created by agent session ${input.sessionId}`,
        type: taskType,
        trigger,
        payload: isImBound
          ? {
              adapterId: binding!.adapterId!,
              conversationKey: binding!.conversationKey!,
              characterId: session.characterId ?? "",
              prompt: input.prompt.trim(),
              sessionId: session.id,
              projectId: session.projectId ?? null,
            }
          : { sessionId: input.sessionId, prompt: input.prompt.trim() },
        createdBy: { kind: "agent", sessionId: input.sessionId },
        notification: isImBound
          ? {
              onStart: false,
              onComplete: false,
              onError: true,
              channels: ["im"],
              imTarget: { conversationKey: binding!.conversationKey! },
            }
          : undefined,
        tags: ["agent-created"],
      },
      { quota: "agent" }
    )
    return { ok: true, task: summarizeTask(task) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function listScheduledTasks(
  input: ListScheduledTasksInput,
  request = captureScheduleRequest()
): Promise<ListScheduledTasksOutput> {
  if (isTauri()) return listScheduledTasksCore(input, request)
  return proxyToRenderer<ListScheduledTasksOutput>(
    "list_scheduled_tasks",
    { ...input },
    request.signal
  )
}

export async function listScheduledTasksCore(
  input: ListScheduledTasksInput,
  deps: SchedulingDeps = {}
): Promise<ListScheduledTasksOutput> {
  if (!input.sessionId?.trim()) {
    return { ok: false, error: "list_scheduled_tasks requires a non-empty sessionId" }
  }
  try {
    const assertCurrent = deps.assertCurrent ?? captureScheduleRequest().assertCurrent
    assertCurrent()
    await assertAgentMayRead()
    assertCurrent()
    const rows = await (deps.scheduler ?? getTaskScheduler()).getAllTasks()
    assertCurrent()
    const tasks = rows
      .filter((task) => isOwnedByAgentSession(task, input.sessionId))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((task) => ({
        id: task.id,
        name: task.name,
        status: task.status,
        trigger: task.trigger,
        ...(task.nextRunAt ? { nextRunAt: task.nextRunAt.toISOString() } : {}),
        ...(task.lastError ? { lastError: task.lastError } : {}),
      }))
    return { ok: true, tasks }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function cancelScheduledTask(
  input: CancelScheduledTaskInput,
  request = captureScheduleRequest()
): Promise<CancelScheduledTaskOutput> {
  if (isTauri()) return cancelScheduledTaskCore(input, request)
  return proxyToRenderer<CancelScheduledTaskOutput>(
    "cancel_scheduled_task",
    { ...input },
    request.signal
  )
}

export async function cancelScheduledTaskCore(
  input: CancelScheduledTaskInput,
  deps: SchedulingDeps = {}
): Promise<CancelScheduledTaskOutput> {
  if (!input.sessionId?.trim() || !input.taskId?.trim()) {
    return {
      ok: false,
      error: "cancel_scheduled_task requires non-empty sessionId and taskId",
    }
  }
  try {
    const assertCurrent = deps.assertCurrent ?? captureScheduleRequest().assertCurrent
    assertCurrent()
    const scheduler = deps.scheduler ?? getTaskScheduler()
    const task = await scheduler.getTask(input.taskId)
    assertCurrent()
    if (!task) return { ok: false, error: `task not found: ${input.taskId}` }
    if (!isOwnedByAgentSession(task, input.sessionId)) {
      return { ok: false, error: "task is not owned by this agent session" }
    }
    const target = taskActionTarget(task)
    await assertTaskWriteAllowed({
      taskType: task.type,
      source: "agent",
      sessionId: input.sessionId,
      operation: "mutate",
    })
    assertCurrent()
    return { ok: true, cancelled: await scheduler.deleteTask(task.id, target) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
