/**
 * Scheduled-Task Bridge.
 *
 * Resolves `manifest.scheduledTasks[]` contributions on plugin enable. Each
 * def declares a `handler` name + a `trigger`. The bridge:
 *   1. Records the def in `scheduled-task-registry.ts` (count/diagnostics).
 *   2. Creates a real, firing `ScheduledTask` row (type `"plugin"`) in the
 *      scheduler's Dexie store, with `payload = { pluginId, handler }` so the
 *      plugin executor (`lib/scheduler/executors/plugin-executor.ts`) can
 *      resolve the registered handler (`${pluginId}:${handler}`) at fire time.
 *
 * Idempotent across restarts: before creating, the bridge checks for an
 * existing manifest task matching `(pluginId, manifestTaskId)` so the manager's
 * boot-time re-enable doesn't duplicate rows the scheduler already persisted.
 * A def whose trigger, timeout or retry changed since the row was written
 * re-arms that row instead of being skipped.
 *
 * Attribution: rows are created with `createdBy: { kind: "plugin", pluginId }`,
 * so the per-source quota counts them and `ctx.scheduler`'s ownership check can
 * read the owner off the row. They are deliberately NOT passed through the
 * write gate (`assertTaskWriteAllowed`). The user consented to these exact
 * tasks by installing and enabling a plugin whose manifest declares them, and
 * refusing one at the quota would leave the plugin half-registered with a
 * handler that never fires. They still occupy the plugin source's quota, so a
 * runtime `ctx.scheduler.createTask` is measured against them.
 *
 * Suspend pauses manifest clocks in place, preserving their execution history.
 * Runtime tasks are recreated by activate. Disable removes plugin-owned rows.
 *
 * The scheduler is injected (defaults to the live `getTaskScheduler()`) so the
 * bridge stays unit-testable without the Dexie/timer machinery.
 *
 * See ADR-0026 (plugin extension-point expansion).
 */

import type {
  PluginManifest,
  PluginScheduledTaskDef,
} from "@cognia/plugin-contract/types/plugin/plugin"
import type {
  CreateScheduledTaskInput,
  ScheduledTask,
  TaskExecutionConfig,
  UpdateScheduledTaskInput,
} from "@/types/scheduler"
import { toTaskTrigger } from "@cognia/plugin-sdk/api/scheduled-task"
import {
  matchesTaskPrecondition,
  taskPrecondition,
  type TaskPrecondition,
} from "@/lib/scheduler/lifecycle-plan"
import { SchedulerError } from "@/lib/scheduler/errors"
import type { CreateTaskOptions } from "@/lib/scheduler/task-scheduler"
import { scheduleUndoById } from "@/lib/plugin/core/lifecycle-state"
import type {
  PluginScheduleRegistration,
  ScheduleActivation,
  ScheduleEditRollback,
  ScheduleRegistrationUpdate,
  SuspendedSchedules,
} from "@/lib/plugin/core/lifecycle-state"
import { captureDatabaseScope } from "@/lib/db/schema"
import { isOwnedElsewhere } from "@/lib/placement/ownership"
import { withNamedLock } from "@/lib/locks/named-lock"

export { toTaskTrigger } from "@cognia/plugin-sdk/api/scheduled-task"
import { loggers } from "@/lib/plugin/core/logger"
import {
  beginScheduledTaskRegistration,
  commitScheduledTaskDefs,
  indexScheduledTaskDefs,
  registerScheduledTaskDefsForPlugin,
  rollbackScheduledTaskDefs,
  scheduledTaskRegistrationId,
  unregisterScheduledTaskDefsByPlugin,
} from "@/lib/plugin/scheduler/scheduled-task-registry"

/** The slice of the task scheduler the bridge needs. `getTaskScheduler()` satisfies it. */
export interface ScheduledTaskSchedulerPort {
  getAllTasks(
    type: "plugin",
    options?: { includePluginSuspension?: boolean; includePluginRegistration?: boolean }
  ): Promise<
    (ScheduledTask & {
      pluginSuspension?: string
      pluginRegistration?: PluginScheduleRegistration
    })[]
  >
  setPluginScheduleRegistration(
    registrationId: string,
    tasks: ScheduledTask[] | ScheduleRegistrationUpdate
  ): Promise<void>
  createTask(
    input: CreateScheduledTaskInput,
    options?: Pick<CreateTaskOptions, "quota">
  ): Promise<ScheduledTask>
  updateTask(
    taskId: string,
    input: UpdateScheduledTaskInput,
    options: TaskPrecondition & {
      replace?: boolean
      suspendForPlugin?: true
      onSaved?: (stamp: TaskPrecondition) => void
    }
  ): Promise<ScheduledTask | null>
  deleteTask(taskId: string, condition: TaskPrecondition): Promise<boolean>
  pauseTask(
    taskId: string,
    condition: TaskPrecondition & {
      suspendForPlugin?: boolean
      onPaused?: (revision: string) => void
    }
  ): Promise<boolean>
  resumeTask(
    taskId: string,
    condition: {
      expectedDefinitionRevision: string
      onResumed?: (stamp: TaskPrecondition) => void
      onPluginSuspended?: (stamp: TaskPrecondition) => void
      onExpired?: (stamp: TaskPrecondition) => void
    }
  ): Promise<boolean>
}

export interface ScheduledTaskBridgeOptions {
  scheduler?: ScheduledTaskSchedulerPort
  onCreated?: (taskId: string) => void
  activation?: ScheduleActivation
  onlyTaskIds?: ReadonlySet<string>
  resume?: SuspendedSchedules
  onSuspend?: (snapshot: SuspendedSchedules) => Promise<void>
}

export async function createTrackedPluginTask(
  scheduler: Pick<ScheduledTaskSchedulerPort, "createTask">,
  input: CreateScheduledTaskInput,
  onCreated?: (taskId: string) => void,
  options?: Pick<CreateTaskOptions, "quota">
): Promise<ScheduledTask> {
  let task: ScheduledTask
  try {
    task = await (options ? scheduler.createTask(input, options) : scheduler.createTask(input))
  } catch (error) {
    if (
      error instanceof SchedulerError &&
      error.code === "TASK_SAVED_NOT_SCHEDULED" &&
      typeof error.details?.taskId === "string"
    ) {
      onCreated?.(error.details.taskId)
    }
    throw error
  }
  onCreated?.(task.id)
  return task
}

export interface ScheduledTaskBridgeResult {
  /** Tasks newly created this call. */
  created: number
  /** Defs skipped because an equivalent task already existed. */
  skipped: number
  /** Existing tasks whose manifest trigger changed and were re-armed. */
  updated: number
  errors: Array<{ pluginId: string; taskName: string; message: string }>
}

const PLUGIN_TASK_TAG = (pluginId: string): string => `plugin:${pluginId}`

interface PluginTaskPayload {
  pluginId: string
  handler: string
  manifestTaskId: string
}

/**
 * The execution config a def asks for, in the scheduler's units. Only the
 * fields the def sets: an omitted `timeout` or `retry` keeps the scheduler's
 * defaults, as it always has.
 */
function configForDef(def: PluginScheduledTaskDef): Partial<TaskExecutionConfig> {
  return {
    ...(def.timeout ? { timeout: def.timeout * 1000 } : {}),
    ...(def.retry
      ? {
          maxRetries: Math.max(0, Math.floor(def.retry.maxAttempts)),
          retryDelay: Math.max(0, def.retry.delaySeconds) * 1000,
        }
      : {}),
  }
}

/** Whether a stored config already matches every field the def sets. */
function configMatches(
  stored: TaskExecutionConfig | undefined,
  wanted: Partial<TaskExecutionConfig>
): boolean {
  return Object.entries(wanted).every(
    ([key, value]) => stored?.[key as keyof TaskExecutionConfig] === value
  )
}

async function getScheduler(
  options: ScheduledTaskBridgeOptions
): Promise<ScheduledTaskSchedulerPort> {
  if (options.scheduler) return options.scheduler
  const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
  return getTaskScheduler()
}

function isPluginTaskFor(task: ScheduledTask, pluginId: string): boolean {
  if (task.type !== "plugin") return false
  if (task.createdBy && (task.createdBy.kind !== "plugin" || task.createdBy.pluginId !== pluginId))
    return false
  const payload = task.payload as unknown as Partial<PluginTaskPayload> | undefined
  return payload?.pluginId === pluginId
}

function ownsRegistration(
  registration: PluginScheduleRegistration,
  activation: ScheduleActivation
) {
  return (
    !!activation.registrationId && registration.pending?.at(-1)?.id === activation.registrationId
  )
}

function withScheduleLock<T>(
  pluginId: string,
  options: ScheduledTaskBridgeOptions,
  task: (assertCurrent: () => void) => Promise<T>
): Promise<T> {
  const scope = captureDatabaseScope()
  if (options.activation && options.activation.databaseName !== scope.databaseName) {
    throw new Error("Plugin activation belongs to another database")
  }
  return withNamedLock(
    `plugin-schedules:${scope.databaseName}:${pluginId}`,
    async (assertHeld) => {
      const assertCurrent = () => {
        assertHeld()
        scope.assertActive()
      }
      assertCurrent()
      return task(assertCurrent)
    },
    { mode: options.scheduler ? "in-process" : undefined, allowInProcess: true }
  )
}

async function restoreActivation(
  pluginId: string,
  activation: ScheduleActivation,
  scheduler: ScheduledTaskSchedulerPort,
  assertCurrent: () => void,
  onSuspend: ScheduledTaskBridgeOptions["onSuspend"]
) {
  const errors: ScheduledTaskBridgeResult["errors"] = []
  const { undo, suspended } = activation
  const currentId = scheduledTaskRegistrationId(pluginId)
  const superseded =
    activation.registrationId && currentId && activation.registrationId !== currentId
  const rows =
    undo.length || activation.registrationId
      ? await scheduler.getAllTasks("plugin", { includePluginRegistration: true })
      : []
  const current = new Map(rows.map((task) => [task.id, task]))
  if (activation.registrationId && !activation.restored) {
    const actions = scheduleUndoById(undo)
    for (const row of rows) {
      const receipt = row.pluginRegistration?.pending?.at(-1)
      if (receipt?.id === activation.registrationId && receipt.undo)
        actions.set(row.id, receipt.undo)
    }
    undo.splice(0, undo.length, ...actions.values())
    activation.restored = []
  }
  for (let i = undo.length - 1; i >= 0; i--) {
    assertCurrent()
    const action = undo[i]
    const row = current.get(action.id)
    const ownsClock = row?.pluginRegistration
      ? ownsRegistration(row.pluginRegistration, activation)
      : !superseded
    if (!ownsClock) {
      undo.splice(i, 1)
      continue
    }
    try {
      if (row && isPluginTaskFor(row, pluginId) && !isOwnedElsewhere(row.owner)) {
        if (action.createdAt !== undefined && action.createdAt !== row.createdAt?.getTime()) {
          undo.splice(i, 1)
          throw new Error(`Schedule changed during rollback: ${row.id}`)
        }
        const sameDefinition =
          action.kind !== "resume" &&
          action.createdAt !== undefined &&
          !!row.definitionRevision &&
          row.definitionRevision === action.written?.expectedDefinitionRevision
        let saved = true
        if (action.kind === "delete") {
          if (
            (sameDefinition || row.pluginRegistration) &&
            (row.runCount > 0 || row.humanRevision || !matchesTaskPrecondition(row, action.written))
          ) {
            if (row.status === "active") {
              saved = await scheduler.pauseTask(row.id, {
                ...taskPrecondition(row),
                suspendForPlugin: true,
                onPaused: (revision) => suspended.push([row.id, revision]),
              })
            }
          } else saved = await scheduler.deleteTask(row.id, action.written)
        } else if (action.kind === "resume") {
          let expired = false
          const resumed = await scheduler.resumeTask(row.id, {
            expectedDefinitionRevision: action.revision,
            onPluginSuspended: (stamp) => {
              action.revision = stamp.expectedDefinitionRevision!
            },
            onResumed: (written) => {
              activation.restored?.push([row.id, written])
              undo[i] = {
                kind: "edit",
                id: row.id,
                createdAt: action.createdAt,
                written,
                suspended: false,
                previous: {},
              }
            },
            onExpired: () => {
              expired = true
            },
          })
          saved = resumed || expired
        } else if (action.written) {
          const { binding, config, ...previous } = action.previous
          const changes: UpdateScheduledTaskInput = previous
          if (row.name !== action.appliedName) delete changes.name
          if (config) changes.config = { ...row.config, ...config }
          if (binding) {
            const payload: Record<string, unknown> = { ...row.payload }
            for (const key of ["handler", "manifestTaskId"] as const) {
              if (binding[key] === undefined) delete payload[key]
              else payload[key] = binding[key]
            }
            changes.payload = payload
          }
          const reverted = await scheduler.updateTask(row.id, changes, {
            ...(sameDefinition ? taskPrecondition(row) : action.written),
            replace: true,
            ...(action.suspended && { suspendForPlugin: true }),
            onSaved: (stamp) => {
              action.written = stamp
              activation.restored?.push([row.id, stamp])
            },
          })
          if (action.suspended && reverted?.status === "paused" && reverted.definitionRevision) {
            suspended.push([row.id, reverted.definitionRevision])
          }
          saved = !!reverted
        }
        if (!saved) {
          const revision =
            action.kind === "resume" ? action.revision : action.written?.expectedDefinitionRevision
          if (revision !== (row.definitionRevision ?? null)) undo.splice(i, 1)
          throw new Error(`Schedule changed during rollback: ${row.id}`)
        }
      }
      assertCurrent()
      undo.splice(i, 1)
    } catch (error) {
      errors.push({
        pluginId,
        taskName: row?.name ?? action.id,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  if (suspended.length && onSuspend) {
    assertCurrent()
    await onSuspend([...suspended])
    assertCurrent()
    suspended.length = 0
  }
  if (activation.registrationId && !errors.length) {
    assertCurrent()
    await scheduler.setPluginScheduleRegistration(activation.registrationId, {
      rollback: activation.registered ?? [],
      restored: new Map(activation.restored),
    })
    delete activation.restored
  }
  return errors
}

function manifestRowId(pluginId: string, sourceId: string): string {
  return `plugin-manifest:${encodeURIComponent(pluginId)}:${encodeURIComponent(sourceId)}`
}

function manifestRows(tasks: ScheduledTask[], pluginId: string) {
  const owned = new Map<string, ScheduledTask>()
  const legacy = new Map<string, ScheduledTask[]>()
  const surplus = new Set<ScheduledTask>()
  for (const task of tasks) {
    if (!isPluginTaskFor(task, pluginId)) continue
    const payload = task.payload as Record<string, unknown>
    if (typeof payload.manifestTaskId === "string") {
      const sourceId = payload.manifestTaskId
      if (!owned.has(sourceId) || task.id === manifestRowId(pluginId, sourceId))
        owned.set(sourceId, task)
      surplus.add(task)
    } else if (
      task.tags?.includes(PLUGIN_TASK_TAG(pluginId)) &&
      !("args" in payload) &&
      !("metadata" in payload) &&
      !("startImmediately" in payload)
    ) {
      const key = JSON.stringify([task.name, payload.handler])
      const matches = legacy.get(key) ?? []
      matches.push(task)
      legacy.set(key, matches)
      if (task.createdBy) surplus.add(task)
    }
  }
  return {
    owned,
    surplus,
    take(sourceId: string, def: PluginScheduledTaskDef) {
      const row = owned.get(sourceId) ?? legacy.get(JSON.stringify([def.name, def.handler]))?.pop()
      if (row) surplus.delete(row)
      return row
    },
  }
}

export async function registerScheduledTasksForPlugin(
  manifest: PluginManifest,
  options: ScheduledTaskBridgeOptions = {}
): Promise<ScheduledTaskBridgeResult> {
  const pluginId = manifest.id
  const result: ScheduledTaskBridgeResult = { created: 0, skipped: 0, updated: 0, errors: [] }
  let definitions: Map<string, PluginScheduledTaskDef>
  try {
    definitions = indexScheduledTaskDefs(manifest.scheduledTasks ?? [])
  } catch (error) {
    result.errors.push({
      pluginId,
      taskName: "",
      message: error instanceof Error ? error.message : String(error),
    })
    return result
  }
  return withScheduleLock(pluginId, options, async (assertCurrent) => {
    const scheduler = await getScheduler(options)
    assertCurrent()
    const tasks = await scheduler.getAllTasks("plugin", { includePluginSuspension: true })
    assertCurrent()
    const rows = manifestRows(tasks, pluginId)
    if (!manifest.scheduledTasks?.length && !manifest.capabilities?.includes("scheduler")) {
      for (const task of tasks) {
        if (task.createdBy?.kind === "plugin" && isPluginTaskFor(task, pluginId)) {
          rows.surplus.add(task)
        }
      }
    }
    const resume = new Map(options.resume)
    for (const task of tasks) {
      if (task.pluginSuspension) resume.set(task.id, task.pluginSuspension)
    }
    const toResume: Array<{ task: ScheduledTask; edit: ScheduleEditRollback }> = []
    const activation: ScheduleActivation = options.activation ?? {
      databaseName: captureDatabaseScope().databaseName,
      created: [],
      undo: [],
      suspended: [],
    }
    const registrationId = beginScheduledTaskRegistration(pluginId, activation.registrationId)
    activation.registrationId = registrationId
    const registered = new Set(activation.registered)
    const { undo } = activation
    const before = undo.length
      ? new Map(
          tasks
            .filter((task) => registered.has(task.id))
            .map((task) => [task.id, taskPrecondition(task)])
        )
      : undefined
    async function rollback() {
      assertCurrent()
      if (before) {
        activation.undo = Array.from(scheduleUndoById(undo, before).values())
        activation.restored = []
      }
      const errors = await restoreActivation(
        pluginId,
        activation,
        scheduler,
        assertCurrent,
        options.onSuspend
      )
      if (!errors.length) rollbackScheduledTaskDefs(pluginId, registrationId)
      result.errors.push(...errors)
      return result
    }
    const plans = Array.from(definitions, ([manifestTaskId, def]) => ({
      manifestTaskId,
      def,
      existing: rows.take(manifestTaskId, def),
    }))
    const adopted = plans.flatMap(({ existing }) => existing ?? []).concat([...rows.surplus])
    const additions: ScheduledTask[] = []
    async function claim(tasks: ScheduledTask[]) {
      if (!tasks.length) return
      assertCurrent()
      try {
        await scheduler.setPluginScheduleRegistration(registrationId, tasks)
        for (const task of tasks) registered.add(task.id)
        activation.registered = Array.from(registered)
      } catch (error) {
        result.errors.push({
          pluginId,
          taskName: "",
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    await claim(adopted.filter((row) => !isOwnedElsewhere(row.owner)))
    if (result.errors.length) return rollback()
    plans.sort((a, b) => Number(!!a.existing) - Number(!!b.existing))
    for (const { manifestTaskId, def, existing } of plans) {
      assertCurrent()
      if (result.errors.length && existing) break
      try {
        if (existing && isOwnedElsewhere(existing.owner)) {
          result.skipped++
          continue
        }
        const trigger = toTaskTrigger(def)
        const config = configForDef(def)
        const payload = {
          pluginId,
          handler: def.handler,
          manifestTaskId,
        } satisfies PluginTaskPayload
        if (existing) {
          const changes: UpdateScheduledTaskInput = {}
          if (existing.name !== def.name) changes.name = def.name
          const saved = existing.payload as Partial<PluginTaskPayload>
          if (saved.handler !== def.handler || saved.manifestTaskId !== manifestTaskId)
            changes.payload = { ...existing.payload, ...payload }
          if (JSON.stringify(existing.trigger) !== JSON.stringify(trigger))
            changes.trigger = trigger
          if (!configMatches(existing.config, config)) changes.config = config
          const revision = resume.get(existing.id)
          const restore =
            revision && existing.status === "paused" && existing.definitionRevision === revision
          const changed = Object.keys(changes).length > 0
          if (!changed && !restore) {
            result.skipped++
            continue
          }
          const edit: ScheduleEditRollback = {
            kind: "edit",
            id: existing.id,
            createdAt: existing.createdAt?.getTime(),
            appliedName: changes.name,
            suspended: !!restore,
            previous: {
              ...(changes.name && { name: existing.name }),
              ...(changes.trigger && { trigger: existing.trigger }),
              ...(changes.config &&
                existing.config && {
                  config: {
                    timeout: existing.config.timeout,
                    maxRetries: existing.config.maxRetries,
                    retryDelay: existing.config.retryDelay,
                  },
                }),
              ...(changes.payload && {
                binding: { handler: saved.handler, manifestTaskId: saved.manifestTaskId },
              }),
            },
          }
          undo.push(edit)
          let row = existing
          if (changed) {
            const savedTask = await scheduler.updateTask(existing.id, changes, {
              ...taskPrecondition(existing),
              ...(restore && { suspendForPlugin: true }),
              onSaved: (stamp) => {
                edit.written = stamp
              },
            })
            if (!savedTask) throw new Error("Manifest task changed or no longer exists")
            row = savedTask
            edit.written = taskPrecondition(row)
          }
          if (restore) toResume.push({ task: row, edit })
          result.updated++
        } else {
          const created = await createTrackedPluginTask(
            scheduler,
            {
              id: manifestRowId(pluginId, manifestTaskId),
              status: def.defaultEnabled === false ? "paused" : "active",
              name: def.name,
              description: def.description,
              type: "plugin",
              trigger,
              payload,
              tags: [PLUGIN_TASK_TAG(pluginId), ...(def.tags ?? [])],
              createdBy: { kind: "plugin", pluginId },
              ...(Object.keys(config).length > 0 ? { config } : {}),
            },
            options.onCreated
          )
          undo.push({
            kind: "delete",
            id: created.id,
            createdAt: created.createdAt?.getTime(),
            written: taskPrecondition(created),
          })
          activation.created = activation.created.filter((id) => id !== created.id)
          additions.push(created)
          result.created++
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        result.errors.push({ pluginId, taskName: def.name, message })
        loggers.manager.error(
          `[scheduled-task-bridge] failed to reconcile ${pluginId}:${def.name}`,
          err
        )
      }
    }
    if (result.errors.length) return rollback()
    await claim(additions)
    if (result.errors.length) return rollback()
    for (const task of rows.surplus) {
      if (task.status !== "active" || isOwnedElsewhere(task.owner)) continue
      assertCurrent()
      try {
        const paused = await scheduler.pauseTask(task.id, {
          ...taskPrecondition(task),
          suspendForPlugin: true,
          onPaused: (revision) => {
            undo.push({
              kind: "resume",
              id: task.id,
              createdAt: task.createdAt?.getTime(),
              revision,
            })
          },
        })
        if (!paused) {
          throw new Error(`Failed to retire scheduled task ${task.id}`)
        }
        result.updated++
      } catch (error) {
        result.errors.push({
          pluginId,
          taskName: task.name,
          message: error instanceof Error ? error.message : String(error),
        })
        return rollback()
      }
    }
    for (const { task, edit } of toResume) {
      assertCurrent()
      try {
        let expired = false
        const resumed = await scheduler.resumeTask(task.id, {
          expectedDefinitionRevision: task.definitionRevision!,
          onPluginSuspended: (stamp) => {
            edit.written = stamp
          },
          onResumed: (stamp) => {
            edit.written = stamp
            edit.previous.status = "paused"
          },
          onExpired: (stamp) => {
            expired = true
            edit.suspended = false
            if (edit.written) edit.written = stamp
          },
        })
        if (!resumed && !expired) {
          throw new Error(`Failed to resume scheduled task ${task.id}`)
        }
      } catch (error) {
        result.errors.push({
          pluginId,
          taskName: task.name,
          message: error instanceof Error ? error.message : String(error),
        })
        return rollback()
      }
    }
    assertCurrent()
    try {
      if (activation.registered?.length) {
        const publish = scheduleUndoById(undo, before)
        await scheduler.setPluginScheduleRegistration(
          registrationId,
          options.activation ? { publish } : { commit: activation.registered }
        )
        if (before) activation.undo = Array.from(publish.values())
      }
    } catch (error) {
      result.errors.push({
        pluginId,
        taskName: "",
        message: error instanceof Error ? error.message : String(error),
      })
      return rollback()
    }
    assertCurrent()
    registerScheduledTaskDefsForPlugin(pluginId, definitions, registrationId)
    if (!options.activation) commitScheduledTaskDefs(pluginId, registrationId)
    return result
  })
}

export async function commitScheduledTasksForPlugin(
  pluginId: string,
  options: ScheduledTaskBridgeOptions
): Promise<void> {
  const id = options.activation?.registrationId
  if (!id) return
  await withScheduleLock(pluginId, options, async (assertCurrent) => {
    const scheduler = await getScheduler(options)
    assertCurrent()
    await scheduler.setPluginScheduleRegistration(id, {
      commit: options.activation?.registered ?? [],
    })
    assertCurrent()
    commitScheduledTaskDefs(pluginId, id)
  })
}

export async function unregisterScheduledTasksForPlugin(
  pluginId: string,
  options: ScheduledTaskBridgeOptions = {}
): Promise<number> {
  return withScheduleLock(pluginId, options, async (assertCurrent) => {
    const { activation } = options
    const onlyTaskIds = activation ? new Set(activation.created) : options.onlyTaskIds
    if (onlyTaskIds?.size === 0 && !activation) return 0
    const scheduler = await getScheduler(options)
    assertCurrent()
    const rollbackErrors = activation
      ? await restoreActivation(pluginId, activation, scheduler, assertCurrent, options.onSuspend)
      : []
    const suspend = options.onSuspend && !activation
    const owned = (task: ScheduledTask & { pluginRegistration?: PluginScheduleRegistration }) =>
      isPluginTaskFor(task, pluginId) &&
      (!onlyTaskIds || onlyTaskIds.has(task.id)) &&
      (!activation ||
        !task.pluginRegistration ||
        ownsRegistration(task.pluginRegistration, activation))
    const projection = activation
      ? { includePluginRegistration: true }
      : { includePluginSuspension: true }
    assertCurrent()
    const tasks =
      onlyTaskIds?.size === 0
        ? []
        : (await scheduler.getAllTasks("plugin", projection)).filter(owned)
    const snapshot: SuspendedSchedules = []
    const suspended = suspend ? manifestRows(tasks, pluginId).surplus : new Set<ScheduledTask>()
    const failed = new Map<string, unknown>()
    const retired = new Set<string>()
    let deleted = 0
    for (const task of tasks) {
      assertCurrent()
      if (isOwnedElsewhere(task.owner)) continue
      try {
        if (suspended.has(task)) {
          if (task.status === "paused" && task.pluginSuspension) {
            snapshot.push([task.id, task.pluginSuspension])
          }
          if (task.status !== "active") continue
          const paused = await scheduler.pauseTask(task.id, {
            ...taskPrecondition(task),
            suspendForPlugin: true,
            onPaused: (revision) => snapshot.push([task.id, revision]),
          })
          if (!paused) failed.set(task.id, new Error(`Failed to suspend task ${task.id}`))
          continue
        }
        if (await scheduler.deleteTask(task.id, taskPrecondition(task))) {
          deleted++
          const sourceId = (task.payload as Partial<PluginTaskPayload>).manifestTaskId
          if (typeof sourceId === "string") retired.add(sourceId)
        } else failed.set(task.id, new Error(`Task ${task.id} is still scheduled`))
      } catch (error) {
        failed.set(task.id, error)
      }
    }
    assertCurrent()
    if (snapshot.length) {
      await options.onSuspend?.(snapshot)
      assertCurrent()
    }
    if (activation) activation.created = [...failed.keys()]
    else if (onlyTaskIds) unregisterScheduledTaskDefsByPlugin(pluginId, retired)
    if (failed.size) {
      const remaining = (await scheduler.getAllTasks("plugin", projection)).filter(
        (task) => owned(task) && failed.has(task.id)
      )
      if (remaining.length) {
        const errors = remaining.map((task) => failed.get(task.id))
        throw new AggregateError(
          errors,
          `Failed to ${suspend ? "suspend" : "delete"} ${remaining.length} schedule(s) for ${pluginId}: ${errors[0]}`
        )
      }
    }
    if (rollbackErrors.length) {
      throw new Error(rollbackErrors.map((error) => error.message).join(", "))
    }
    assertCurrent()
    if (activation?.registrationId) rollbackScheduledTaskDefs(pluginId, activation.registrationId)
    else if (!activation && !onlyTaskIds) unregisterScheduledTaskDefsByPlugin(pluginId)
    return deleted
  })
}
