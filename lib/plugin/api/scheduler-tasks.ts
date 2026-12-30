/**
 * Plugin-facing view of the USER's scheduled tasks.
 *
 * `ctx.scheduler` (`PluginSchedulerAPI`) is a different thing: it owns tasks a
 * plugin creates for ITSELF, addressed by a plugin handler name. It cannot
 * reach the tasks a *user* owns — the `/scheduler` list, whose rows carry a
 * `ScheduledTaskType` (`chat` / `agent` / `skill` / `goal` / `plan` / …) rather
 * than a handler — and it does not expose the `SchedulerPermissionPolicy` that
 * decides whether an agent may create one at all.
 *
 * This module is that surface, published to authors as
 * `@cognia/plugin-sdk/api/scheduled-task`. The task functions are thin
 * pass-throughs to the renderer scheduler store and to the scheduler data
 * source, which own the scheduler-host binding (this device's schedule or a
 * paired host's); the policy is read through the write gate's own loader
 * (`lib/scheduler/write-authority.ts`), so neither is re-derived here.
 *
 * Every write passes the write gate, and every write is attributed. The
 * surface is bound to the calling plugin (`createUserSchedulerAPI(pluginId)`),
 * and a write may be made as that plugin (`{ kind: "plugin" }`, the default)
 * or on behalf of an agent using the plugin's tools
 * (`{ kind: "agent", sessionId }`). It may never be made as `"user"` or
 * `"system"`: the gate exempts the user entirely, so a plugin claiming to be
 * the user would walk past every setting the user has, and `"system"` is not
 * a writer a plugin can be. `createdBy.pluginId` is always overwritten with
 * the caller's id, so one plugin cannot charge its writes to another.
 *
 * The store and the scheduler are imported lazily on purpose. A plugin that
 * never touches the scheduler should not drag the scheduler system into its
 * module graph, and the agent tool that does call these runs long after boot.
 */

import { runPersonalEgressOperation } from "@/lib/execution/personal-egress"
import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import type {
  CreateScheduledTaskInput,
  ScheduledTask,
  ScheduledTaskCreator,
  SchedulerPermissionPolicy,
  TaskExecution,
  UpdateScheduledTaskInput,
} from "@/types/scheduler"
import type { CancelExecutionOutcome } from "@/lib/scheduler/task-scheduler"
import type {
  PluginSchedulerExecutionPage,
  PluginSchedulerRunOptions,
  PluginSchedulerWriteOptions,
  PluginUpcomingRun,
  PluginUserSchedulerAPI,
} from "@cognia/plugin-contract/lib/plugin/api/scheduler-tasks"
export type {
  PluginSchedulerActor,
  PluginSchedulerExecutionPage,
  PluginSchedulerRunOptions,
  PluginSchedulerWriteOptions,
  PluginUpcomingRun,
  PluginUserSchedulerAPI,
} from "@cognia/plugin-contract/lib/plugin/api/scheduler-tasks"

import { activeDatabaseEpoch } from "@/lib/db/schema"
import { getRuntimeTargetContextRevision } from "@/lib/runtime/runtime-target-context"
import {
  schedulerManagementIdentity,
  describeSchedulerTargetHost,
} from "@/lib/scheduler/scheduler-host-target"
import { taskActionTarget, taskOccurrenceTarget } from "@/lib/scheduler/task-revision"
import type { SchedulerDataSource } from "@/lib/scheduler/scheduler-data-source"
import { isHeadlessHost } from "@/lib/platform/detect"

type SchedulerWriter = Pick<
  ReturnType<typeof import("@/stores/scheduler/scheduler-store").useSchedulerStore.getState>,
  | "createTask"
  | "updateTask"
  | "deleteTask"
  | "pauseTask"
  | "resumeTask"
  | "runTaskNow"
  | "cancelExecution"
>

async function store(source: SchedulerDataSource): Promise<SchedulerWriter> {
  if (isHeadlessHost()) {
    return {
      createTask: (input, beforeDispatch) => source.createTask(input, beforeDispatch),
      updateTask: (taskId, input, options) => source.updateTask(taskId, input, undefined, options),
      deleteTask: (taskId, beforeDispatch, target, mode) =>
        source.deleteTask(taskId, undefined, beforeDispatch, target, mode),
      pauseTask: (taskId, target) => source.pauseTask(taskId, undefined, target),
      resumeTask: (taskId, target) => source.resumeTask(taskId, undefined, target),
      runTaskNow: (taskId, options, beforeDispatch) =>
        source.runTaskNow(taskId, options, beforeDispatch),
      cancelExecution: (executionId, expectedTaskId, _local, revision) =>
        source.cancelExecution(executionId, expectedTaskId, revision),
    }
  }
  const { useSchedulerStore } = await import("@/stores/scheduler/scheduler-store")
  return useSchedulerStore.getState()
}

export function createUserSchedulerAPI(pluginId: string): PluginUserSchedulerAPI {
  return {
    bindTarget: async () => (await writeTarget()).token,
    getPolicy: (target) => readTarget(target, getSchedulerPermissionPolicy),
    listTasks: listUserScheduledTasks,
    getTask: getUserScheduledTask,
    createTask: (input, options) => createUserScheduledTask(pluginId, input, options),
    updateTask: (taskId, input, options) =>
      updateUserScheduledTask(pluginId, taskId, input, options),
    deleteTask: (taskId, options) => deleteUserScheduledTask(pluginId, taskId, options),
    pauseTask: (taskId, options) => pauseUserScheduledTask(pluginId, taskId, options),
    resumeTask: (taskId, options) => resumeUserScheduledTask(pluginId, taskId, options),
    runTaskNow: (taskId, options) => runUserScheduledTaskNow(pluginId, taskId, options),
    listExecutions: listUserTaskExecutions,
    getExecution: getUserTaskExecution,
    cancelExecution: (executionId, options) =>
      cancelUserTaskExecution(pluginId, executionId, options),
    getUpcoming: getUserUpcomingRuns,
  }
}

// =============================================================================
// Attribution & the write gate
// =============================================================================

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function refusedAttribution(kind: unknown): Error {
  return new Error(
    `A plugin may write to the schedule as itself ("plugin") or for an agent using its tools ("agent"), not as "${String(kind)}". Writes made as the user bypass the scheduler permission policy, so they can only come from the user.`
  )
}

/** The gate's view of an actor, refusing any attribution a plugin may not claim. */
function resolveActor(actor: unknown): { source: "plugin" | "agent"; sessionId?: string } {
  if (actor === undefined) return { source: "plugin" }
  if (!isRecord(actor)) throw new Error("options.actor must be an object with a kind")
  if (actor.kind === "plugin") return { source: "plugin" }
  if (actor.kind === "agent") {
    if (actor.sessionId !== undefined && typeof actor.sessionId !== "string") {
      throw new Error("options.actor.sessionId must be a string")
    }
    return { source: "agent", ...(actor.sessionId ? { sessionId: actor.sessionId } : {}) }
  }
  throw refusedAttribution(actor.kind)
}

/**
 * The creator recorded on a new row: the kind the caller asked for, if a
 * plugin may claim it, always stamped with the calling plugin's id.
 */
function resolveCreator(pluginId: string, creator: unknown): ScheduledTaskCreator {
  if (creator === undefined) return { kind: "plugin", pluginId }
  if (!isRecord(creator)) throw new Error("createdBy must be an object with a kind")
  const actor = resolveActor({ kind: creator.kind, sessionId: creator.sessionId })
  return {
    kind: actor.source,
    pluginId,
    ...(actor.sessionId ? { sessionId: actor.sessionId } : {}),
  }
}

let currentTarget:
  | {
      source: SchedulerDataSource
      key: string
      token: string
    }
  | undefined

async function readTarget<T>(
  expected: string | undefined,
  read: (source: SchedulerDataSource) => Promise<T>
): Promise<T> {
  const target = await writeTarget(expected)
  target.assertCurrent()
  const value = await read(target.source)
  target.assertCurrent()
  return value
}

function scheduleIdentity() {
  return JSON.stringify([
    activeDatabaseEpoch(),
    getRuntimeTargetContextRevision(),
    schedulerManagementIdentity(),
  ])
}

async function writeTarget(expected?: string) {
  const identity = scheduleIdentity()
  const { getSchedulerDataSource } = await import("@/lib/scheduler/scheduler-data-source")
  if (identity !== scheduleIdentity()) throw new Error("Scheduler host changed before loading")
  const source = getSchedulerDataSource()
  const host = source.host
  const key = identity + ":" + host
  if (currentTarget?.source !== source || currentTarget.key !== key) {
    currentTarget = { source, key, token: globalThis.crypto.randomUUID() }
  }
  const { token } = currentTarget
  const assertCurrent = (signal?: AbortSignal) => {
    signal?.throwIfAborted()
    if (
      (expected !== undefined && expected !== token) ||
      currentTarget?.token !== token ||
      identity !== scheduleIdentity() ||
      getSchedulerDataSource() !== source ||
      source.host !== host
    )
      throw new Error("Scheduler host changed before the write")
  }
  assertCurrent()
  return {
    token,
    source,
    assertCurrent,
    async authorize(request: import("@/lib/scheduler/write-authority").TaskWriteRequest) {
      assertCurrent()
      const { assertTaskWriteAllowed } = await import("@/lib/scheduler/write-authority")
      const descriptor = host === "remote" ? await describeSchedulerTargetHost("paired") : undefined
      assertCurrent()
      await assertTaskWriteAllowed(descriptor ? { ...request, host: descriptor } : request)
    },
    async dispatch<T>(
      signal: AbortSignal | undefined,
      invoke: (state: SchedulerWriter, beforeDispatch: () => void) => Promise<T>
    ) {
      const state = await store(source)
      const beforeDispatch = () => assertCurrent(signal)
      beforeDispatch()
      return invoke(state, beforeDispatch)
    },
  }
}

/**
 * Pass the gate for a write to an EXISTING task, or throw its refusal.
 *
 * `operation: "mutate"` because the per-source quota bounds how many tasks a
 * writer may own, not whether it may act on one; the rest still applies: an
 * agent is refused while "Allow agents to manage scheduled tasks" is off, a
 * `script` task is refused while script tasks are off, a type this host
 * cannot run is refused, and a type on the confirmation list is refused
 * because this caller cannot ask the user.
 */
async function mutationTarget(
  pluginId: string,
  taskId: string,
  options?: PluginSchedulerWriteOptions,
  boundTarget?: Awaited<ReturnType<typeof writeTarget>>
) {
  const actor = resolveActor(options?.actor)
  if (typeof taskId !== "string" || taskId.length === 0) return null
  const target = boundTarget ?? (await writeTarget(options?.target))
  target.assertCurrent(options?.signal)
  const task = await target.source.getTask(taskId)
  target.assertCurrent(options?.signal)
  if (!task) return null
  await target.authorize({
    taskType: task.type,
    source: actor.source,
    operation: "mutate",
    pluginId,
    ...(actor.sessionId ? { sessionId: actor.sessionId } : {}),
  })
  return { ...target, task, actor: actor.source }
}

/**
 * Dates a non-TypeScript caller (a Python plugin, anything that crossed a JSON
 * boundary) can only send as strings. The scheduler compares them as `Date`s,
 * so they are revived here rather than stored as strings that every bound
 * check would then misread.
 */
function reviveDate(value: unknown, field: string): Date {
  const date = value instanceof Date ? value : new Date(value as string)
  if (Number.isNaN(date.getTime())) throw new Error(`${field} must be a valid date`)
  return date
}

function reviveTriggerDates<T extends { runAt?: unknown }>(trigger: T): T {
  return trigger.runAt !== undefined
    ? { ...trigger, runAt: reviveDate(trigger.runAt, "trigger.runAt") }
    : trigger
}

// =============================================================================
// Reads
// =============================================================================

/**
 * The user's current scheduler permission policy — `agentToolsEnabled`,
 * `agentAutoCreate`, `scriptTasksEnabled`, `confirmationRequired`,
 * `maxTasksPerSource`.
 *
 * Read from `AppSettings` at call time through the same loader the write gate
 * uses (`loadSchedulerPolicy`), NOT from the scheduler store. The store serves
 * `DEFAULT_PERMISSION_POLICY` until something hydrates it, and that default has
 * `agentToolsEnabled: true` — so a plugin tool asking a fresh renderer "may
 * agents manage the schedule?" got "yes" even after the user had switched it
 * off. A plugin exposing agent tools gates EVERY action on this answer.
 */
export async function getSchedulerPermissionPolicy(): Promise<SchedulerPermissionPolicy> {
  const { loadSchedulerPolicy } = await import("@/lib/scheduler/write-authority")
  return loadSchedulerPolicy()
}

/** Read the bound schedule independently of the renderer's current filters. */
export async function listUserScheduledTasks(target?: string): Promise<ScheduledTask[]> {
  return readTarget(target, (source) => source.listTasks())
}

/** One task, from whichever schedule the app is bound to. Null when it does not exist. */
export async function getUserScheduledTask(
  taskId: string,
  target?: string
): Promise<ScheduledTask | null> {
  if (typeof taskId !== "string" || taskId.length === 0) return null
  return readTarget(target, (source) => source.getTask(taskId))
}

export async function getUserTaskExecution(executionId: string): Promise<TaskExecution | null> {
  if (typeof executionId !== "string" || executionId.length === 0) return null
  return readTarget(undefined, (source) => source.getExecution(executionId))
}

/** A task's runs, newest first, one page at a time. */
export async function listUserTaskExecutions(
  taskId: string,
  page: PluginSchedulerExecutionPage = {}
): Promise<TaskExecution[]> {
  if (typeof taskId !== "string" || taskId.length === 0) return []
  const limit = page.limit ?? 50
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new Error("limit must be an integer from 1 to 200")
  }
  const before =
    page.before !== undefined ? reviveDate(page.before, "before").toISOString() : undefined
  if (page.beforeId !== undefined) {
    if (!before || typeof page.beforeId !== "string" || !page.beforeId)
      throw new Error("beforeId requires before and a nonempty execution id")
    return readTarget(undefined, (source) =>
      source.getTaskExecutions(taskId, limit, before, undefined, page.beforeId)
    )
  }
  return readTarget(undefined, (source) => source.getTaskExecutions(taskId, limit, before))
}

/**
 * The next fire times of one task, or of every active task merged in time
 * order, projected from their triggers through the same expansion the
 * scheduler panel's calendar uses. Paused, disabled and expired tasks have no
 * future runs; an `event` task has no schedule to project.
 */
export async function getUserUpcomingRuns(
  taskId?: string,
  count: number = 10
): Promise<PluginUpcomingRun[]> {
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    throw new Error("count must be an integer from 1 to 100")
  }
  return readTarget(undefined, async (source) => {
    const tasks =
      taskId !== undefined
        ? [await source.getTask(taskId)].filter((task): task is ScheduledTask => task !== null)
        : await source.listTasks({ statuses: ["active"] })
    const { projectTaskFireTimes } = await import("@/lib/scheduler/upcoming-occurrences")
    const from = new Date()
    const runs: PluginUpcomingRun[] = []
    for (const task of tasks) {
      if (task.status !== "active") continue
      for (const at of projectTaskFireTimes(task, count, from)) {
        runs.push({ taskId: task.id, taskName: task.name, taskType: task.type, at })
      }
    }
    runs.sort((a, b) => a.at.getTime() - b.at.getTime() || a.taskId.localeCompare(b.taskId))
    return runs.slice(0, count)
  })
}

// =============================================================================
// Writes
// =============================================================================

/**
 * Create a task on the user's schedule.
 *
 * The policy is ENFORCED here, not merely documented. This function used to
 * carry a comment telling plugin authors they "MUST consult" the policy first
 * while doing nothing to make that true, which meant a plugin could put
 * anything on the user's schedule regardless of what they had configured.
 *
 * A write that needs the user's confirmation is refused rather than performed:
 * a plugin has no confirmation surface here, and deciding on the user's behalf
 * is the thing the setting exists to prevent. The thrown message names the
 * scheduler panel as the place to do it instead.
 *
 * Returns `null` when the store refuses the write. Throws when the POLICY
 * refuses it, or when the input claims an attribution a plugin may not make,
 * because a plugin author needs to know the difference between "that did not
 * persist" and "the user does not permit this".
 */
export async function createUserScheduledTask(
  pluginId: string,
  input: CreateScheduledTaskInput,
  options?: { signal?: AbortSignal; target?: string }
): Promise<ScheduledTask | null> {
  if (!isRecord(input as unknown)) throw new Error("createTask needs an input object")
  const createdBy = resolveCreator(pluginId, input.createdBy)
  const target = await writeTarget(options?.target)
  await target.authorize({
    taskType: input.type,
    source: createdBy.kind as "plugin" | "agent",
    sessionId: createdBy.sessionId,
    pluginId,
  })
  return target.dispatch(options?.signal, (state, beforeDispatch) =>
    state.createTask(
      {
        ...input,
        trigger: isRecord(input.trigger) ? reviveTriggerDates(input.trigger) : input.trigger,
        ...(input.endAt !== undefined ? { endAt: reviveDate(input.endAt, "endAt") } : {}),
        createdBy,
      },
      beforeDispatch
    )
  )
}

/**
 * Amend a task. Null when no task has that id (or the store refused the
 * write); throws when the policy refuses it.
 */
export async function updateUserScheduledTask(
  pluginId: string,
  taskId: string,
  input: UpdateScheduledTaskInput,
  options?: PluginSchedulerWriteOptions
): Promise<ScheduledTask | null> {
  if (!isRecord(input as unknown)) throw new Error("updateTask needs an input object")
  const target = await mutationTarget(pluginId, taskId, options)
  if (!target) return null
  return target.dispatch(options?.signal, (state) =>
    state.updateTask(
      taskId,
      {
        ...input,
        ...(isRecord(input.trigger) ? { trigger: reviveTriggerDates(input.trigger) } : {}),
        ...(input.endAt !== undefined && input.endAt !== null
          ? { endAt: reviveDate(input.endAt, "endAt") }
          : {}),
      },
      { ...taskActionTarget(target.task), source: target.actor }
    )
  )
}

/** Delete a task. False when no task with that id exists; throws when the policy refuses. */
export async function deleteUserScheduledTask(
  pluginId: string,
  taskId: string,
  options?: PluginSchedulerWriteOptions
): Promise<boolean> {
  const target = await mutationTarget(pluginId, taskId, options)
  if (!target) return false
  return target.dispatch(options?.signal, (state, beforeDispatch) =>
    state.deleteTask(taskId, beforeDispatch, taskActionTarget(target.task), "unattended")
  )
}

/** Pause a task. False when it does not exist or could not be paused; throws when refused. */
export async function pauseUserScheduledTask(
  pluginId: string,
  taskId: string,
  options?: PluginSchedulerWriteOptions
): Promise<boolean> {
  const target = await mutationTarget(pluginId, taskId, options)
  if (!target) return false
  return target.dispatch(options?.signal, (state) =>
    state.pauseTask(taskId, taskActionTarget(target.task))
  )
}

/** Resume a paused task. False when it does not exist or was not paused; throws when refused. */
export async function resumeUserScheduledTask(
  pluginId: string,
  taskId: string,
  options?: PluginSchedulerWriteOptions
): Promise<boolean> {
  const target = await mutationTarget(pluginId, taskId, options)
  if (!target) return false
  return target.dispatch(options?.signal, (state) =>
    state.resumeTask(taskId, taskActionTarget(target.task))
  )
}

/**
 * Run a task immediately, out of band from its trigger. `triggerSource`
 * defaults to `"run-now"` so the execution history distinguishes a manual /
 * agent-driven run from one the scheduler fired. Null when the task does not
 * exist; throws when the policy refuses.
 */
export async function runUserScheduledTaskNow(
  pluginId: string,
  taskId: string,
  options: PluginSchedulerRunOptions = {}
): Promise<TaskExecution | null> {
  const source = pluginExecutionContext(pluginId) ?? {}
  const target = await mutationTarget(pluginId, taskId, options)
  if (!target) return null
  return runPersonalEgressOperation(source, () =>
    target.dispatch(options.signal, (state, beforeDispatch) =>
      state.runTaskNow(
        taskId,
        {
          triggerSource: options.triggerSource ?? "run-now",
          target: taskOccurrenceTarget(target.task),
        },
        beforeDispatch
      )
    )
  )
}

/**
 * Stop a run, answering the scheduler's own outcome (`cancelled`, or why not:
 * `not-found`, `already-settled`, `requested` of the context that owns it,
 * `not-owned-here`, `unsupported-on-remote`).
 *
 * A start the overlap policy is still holding has no row yet; on this
 * device's schedule its task is read from the scheduler's queue, so it can be
 * withdrawn like any run.
 */
export async function cancelUserTaskExecution(
  pluginId: string,
  executionId: string,
  options?: PluginSchedulerWriteOptions
): Promise<CancelExecutionOutcome> {
  resolveActor(options?.actor)
  if (typeof executionId !== "string" || !executionId)
    return { cancelled: false, reason: "not-found" }
  const target = await writeTarget(options?.target)
  target.assertCurrent(options?.signal)
  const execution = await target.source.getExecution(executionId)
  target.assertCurrent(options?.signal)
  if (execution && execution.status !== "running" && execution.status !== "pending") {
    return { cancelled: false, reason: "already-settled", status: execution.status }
  }
  let start: Pick<TaskExecution, "taskId" | "runRevision"> | undefined = execution ?? undefined
  if (!start && target.source.host === "local") {
    const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    target.assertCurrent(options?.signal)
    start = getTaskScheduler().getQueuedStartTarget(executionId)
  }
  if (!start) return { cancelled: false, reason: "not-found" }
  const { taskId, runRevision } = start
  if (!(await mutationTarget(pluginId, taskId, options, target)))
    return { cancelled: false, reason: "not-found" }
  return target.dispatch(options?.signal, (state) =>
    state.cancelExecution(executionId, taskId, undefined, runRevision ?? null)
  )
}
