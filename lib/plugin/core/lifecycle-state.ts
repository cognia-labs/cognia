import type { TaskPrecondition } from "@/lib/scheduler/lifecycle-plan"
import type { ScheduledTask, TaskExecutionConfig, TaskTrigger } from "@/types/scheduler"

export type SuspendedSchedules = Array<[taskId: string, revision: string]>
interface ActivationTask {
  id: string
  createdAt?: number
}

const MANIFEST_CONFIG_FIELDS = ["timeout", "maxRetries", "retryDelay"] as const

export function preservesPluginSchedule(
  task: Pick<ScheduledTask, "payload" | "config">,
  patch: Partial<ScheduledTask>
): boolean {
  if (["status", "trigger", "owner", "createdBy", "type"].some((key) => key in patch)) return false
  const config = patch.config
  if (config && MANIFEST_CONFIG_FIELDS.some((key) => task.config[key] !== config[key])) return false
  if (!("payload" in patch)) return true
  const before = task.payload as Record<string, unknown> | undefined
  const after = patch.payload as Record<string, unknown> | undefined
  return ["pluginId", "manifestTaskId", "handler"].every((key) => before?.[key] === after?.[key])
}

export interface ScheduleEditRollback extends ActivationTask {
  kind: "edit"
  written?: TaskPrecondition
  appliedName?: string
  suspended: boolean
  previous: {
    name?: string
    trigger?: TaskTrigger
    config?: Pick<TaskExecutionConfig, (typeof MANIFEST_CONFIG_FIELDS)[number]>
    binding?: { handler?: string; manifestTaskId?: string }
    status?: "active" | "paused"
  }
}

export type ScheduleUndo =
  | ScheduleEditRollback
  | (ActivationTask & { kind: "delete"; written: TaskPrecondition })
  | (ActivationTask & { kind: "resume"; revision: string })

export interface ScheduleActivation {
  databaseName: string
  registrationId?: string
  registered?: string[]
  created: string[]
  undo: ScheduleUndo[]
  restored?: Array<[string, TaskPrecondition]>
  suspended: SuspendedSchedules
}

interface PendingRegistration {
  id: string
  before: TaskPrecondition
  undo?: ScheduleUndo
}

export interface PluginScheduleRegistration {
  id: string
  previous?: string
  pending?: PendingRegistration[]
}

export type ScheduleRegistrationUpdate =
  | { commit: string[] }
  | { rollback: string[]; restored?: Map<string, TaskPrecondition> }
  | { publish: Map<string, ScheduleUndo> }

function rebaseUndo(
  action: ScheduleUndo,
  before: TaskPrecondition,
  after: TaskPrecondition
): ScheduleUndo | undefined {
  if (action.kind === "resume") {
    return action.revision === before.expectedDefinitionRevision && after.expectedDefinitionRevision
      ? { ...action, revision: after.expectedDefinitionRevision }
      : undefined
  }
  if (
    !action.written ||
    action.written.expectedDefinitionRevision !== before.expectedDefinitionRevision
  )
    return undefined
  const written =
    action.kind === "delete" && action.written.expectedUpdatedAt !== before.expectedUpdatedAt
      ? { ...after, expectedUpdatedAt: action.written.expectedUpdatedAt }
      : after
  return { ...action, written }
}

function mergeUndo(earlier: ScheduleUndo, later: PendingRegistration): ScheduleUndo {
  const action = later.undo
  if (!action || action.kind === "delete") return action ?? earlier
  const written =
    action.kind === "resume"
      ? { ...later.before, expectedDefinitionRevision: action.revision }
      : action.written
  if (!written) return earlier
  const previous = rebaseUndo(earlier, later.before, written)
  if (!previous) return action
  if (previous.kind === "delete") return previous
  return {
    id: action.id,
    createdAt: previous.createdAt,
    kind: "edit",
    written,
    suspended: previous.kind === "edit" && previous.suspended,
    appliedName:
      (action.kind === "edit" && action.appliedName) ||
      (previous.kind === "edit" ? previous.appliedName : undefined),
    previous: {
      ...(action.kind === "resume" ? { status: "active" as const } : action.previous),
      ...(previous.kind === "resume" ? { status: "active" as const } : previous.previous),
    },
  }
}

export function scheduleUndoById(
  undo: ScheduleUndo[],
  before?: Map<string, TaskPrecondition>
): Map<string, ScheduleUndo> {
  const actions = new Map<string, ScheduleUndo>()
  for (const action of undo) {
    const { id } = action
    const prior = actions.get(id)
    const observed = before?.get(id)
    actions.set(
      id,
      prior && observed ? mergeUndo(prior, { id, before: observed, undo: action }) : action
    )
  }
  return actions
}

export function rebasePendingSchedules(
  pending: PendingRegistration[],
  before: TaskPrecondition,
  after: TaskPrecondition
): void {
  for (let i = pending.length - 1; i >= 0; i--) {
    const entry = pending[i]
    if (entry.undo) {
      entry.undo = rebaseUndo(entry.undo, before, after) ?? entry.undo
      break
    }
    if (entry.before.expectedDefinitionRevision !== before.expectedDefinitionRevision) break
    entry.before = after
  }
}

export function settleScheduleRegistration(
  registration: PluginScheduleRegistration,
  id: string,
  taskId: string,
  update: ScheduleRegistrationUpdate
): PluginScheduleRegistration | undefined {
  const pending = registration.pending
  const index = pending?.findIndex((entry) => entry.id === id) ?? -1
  if (!pending || index < 0) return registration
  const entry = pending[index]
  if ("publish" in update) {
    entry.undo = update.publish.get(taskId)
    return registration
  }
  if ("commit" in update) {
    pending.splice(0, index + 1)
    registration.previous = id
  } else {
    pending.splice(index, 1)
    const later = pending[index]
    const restored = update.restored?.get(taskId)
    if (later) {
      if (entry.undo) later.undo = mergeUndo(entry.undo, later)
      later.before = entry.before
    } else if (restored) rebasePendingSchedules(pending, entry.before, restored)
  }
  if (!pending.length) return registration.previous ? { id: registration.previous } : undefined
  registration.id = pending.at(-1)!.id
  return registration
}

export type ScheduleCleanup = "all" | "suspend" | string[] | ScheduleActivation

export type PluginIntent = "auto" | "enabled" | "disabled"

export type PluginActualState =
  "inactive" | "activating" | "active" | "waiting" | "stopping" | "error" | "dirty"

export interface PluginDirtyDiagnostic {
  runtime: "frontend" | "node" | "python" | "wasm" | "vscode" | "native"
  reason: "timeout" | "error" | "unconfirmed"
  at: number
  message: string
  hostEpoch?: string
  runtimeGeneration?: string
  labels?: string[]
  scheduleCleanup?: ScheduleCleanup
}

/**
 * The package on disk was replaced and its runtime could not come back, so it
 * was left stopped (ADR-0258). Cleared once the plugin runs again, is switched
 * off, or the Host that recorded it has restarted.
 */
export interface PluginRestartRequired {
  at: number
  message: string
  hostEpoch: string
}

export interface PluginLifecycleRecord {
  intent: PluginIntent
  actual: PluginActualState
  revision: number
  generation?: number
  dirty?: PluginDirtyDiagnostic
  restartRequired?: PluginRestartRequired
  suspendedSchedules?: SuspendedSchedules
  lastError?: string
  updatedAt: number
}

export type PluginLifecyclePatch = Partial<
  Pick<
    PluginLifecycleRecord,
    | "intent"
    | "actual"
    | "generation"
    | "dirty"
    | "restartRequired"
    | "suspendedSchedules"
    | "lastError"
  >
>

export interface PluginLifecycleStateAdapter {
  read(pluginId: string): Promise<PluginLifecycleRecord>
  write(
    pluginId: string,
    expectedRevision: number,
    patch: PluginLifecyclePatch
  ): Promise<PluginLifecycleRecord>
  preload?(): Promise<void>
}

export class PluginLifecycleRevisionError extends Error {
  constructor(readonly pluginId: string) {
    super(`Plugin lifecycle state changed while updating ${pluginId}`)
    this.name = "PluginLifecycleRevisionError"
  }
}

/** Switches include live automatic activations without overwriting their restart policy. */
export function isPluginSwitchOn(row: {
  enabled?: boolean
  lifecycle?: Pick<PluginLifecycleRecord, "intent" | "actual">
}): boolean {
  if (!row.lifecycle) return row.enabled === true
  const { intent, actual } = row.lifecycle
  return (
    intent === "enabled" || (intent === "auto" && (actual === "active" || actual === "waiting"))
  )
}

export function deriveLegacyPluginIntent(input: {
  enabled?: boolean
  status?: string
}): PluginIntent {
  if (input.enabled === true) return "enabled"
  if (input.enabled === false && input.status === "disabled") return "disabled"
  return "auto"
}

function initialRecord(): PluginLifecycleRecord {
  return {
    intent: "auto",
    actual: "inactive",
    revision: 0,
    updatedAt: Date.now(),
  }
}

/** A field patched to `undefined` is removed, so the stored row does not keep the key. */
function dropClearedFields(next: PluginLifecycleRecord, patch: PluginLifecyclePatch): void {
  for (const field of ["dirty", "restartRequired", "suspendedSchedules", "lastError"] as const) {
    if (field in patch && patch[field] === undefined) delete next[field]
  }
}

export class InMemoryPluginLifecycleStateAdapter implements PluginLifecycleStateAdapter {
  private readonly records = new Map<string, PluginLifecycleRecord>()

  async read(pluginId: string): Promise<PluginLifecycleRecord> {
    return this.records.get(pluginId) ?? initialRecord()
  }

  async write(
    pluginId: string,
    expectedRevision: number,
    patch: PluginLifecyclePatch
  ): Promise<PluginLifecycleRecord> {
    const current = await this.read(pluginId)
    if (current.revision !== expectedRevision) {
      throw new PluginLifecycleRevisionError(pluginId)
    }
    const next: PluginLifecycleRecord = {
      ...current,
      ...patch,
      revision: current.revision + 1,
      updatedAt: Date.now(),
    }
    dropClearedFields(next, patch)
    this.records.set(pluginId, next)
    return next
  }
}

/**
 * Copies each saved record to `project`. The headless host keeps its records in
 * a file, but a paired device reads the plugin rows, so without the copy it
 * showed every running plugin as switched off. The record is saved by then: a
 * copy that fails leaves the row as it was.
 */
export function withProjectedLifecycle(
  adapter: PluginLifecycleStateAdapter,
  project: (pluginId: string, record: PluginLifecycleRecord) => Promise<void>
): PluginLifecycleStateAdapter {
  return {
    read: (pluginId) => adapter.read(pluginId),
    ...(adapter.preload ? { preload: () => adapter.preload!() } : {}),
    async write(pluginId, expectedRevision, patch) {
      const record = await adapter.write(pluginId, expectedRevision, patch)
      await project(pluginId, record).catch(() => undefined)
      return record
    },
  }
}

interface PersistentLifecycleRow {
  enabled?: boolean
  status?: string
  lifecycle?: PluginLifecycleRecord
}

export function createPersistentPluginLifecycleStateAdapter(deps: {
  readRow: (pluginId: string) => Promise<PersistentLifecycleRow | undefined>
  readAllRows?: () => Promise<Array<{ id: string } & PersistentLifecycleRow>>
  writeLifecycle: (pluginId: string, lifecycle: PluginLifecycleRecord) => Promise<void>
  compareAndWriteLifecycle?: (
    pluginId: string,
    expectedRevision: number,
    lifecycle: PluginLifecycleRecord
  ) => Promise<boolean>
}): PluginLifecycleStateAdapter {
  const cache = new Map<string, PluginLifecycleRecord>()
  const toRecord = (row: PersistentLifecycleRow | undefined): PluginLifecycleRecord => {
    if (row?.lifecycle) return row.lifecycle
    return {
      ...initialRecord(),
      intent: deriveLegacyPluginIntent(row ?? {}),
    }
  }
  const read = async (pluginId: string): Promise<PluginLifecycleRecord> => {
    const cached = cache.get(pluginId)
    if (cached) return cached
    const row = await deps.readRow(pluginId)
    const record = toRecord(row)
    cache.set(pluginId, record)
    return record
  }
  const preload = async (): Promise<void> => {
    if (!deps.readAllRows) return
    const rows = await deps.readAllRows()
    for (const row of rows) {
      cache.set(row.id, toRecord(row))
    }
  }
  return {
    read,
    preload,
    async write(pluginId, expectedRevision, patch) {
      const current = await read(pluginId)
      if (current.revision !== expectedRevision) {
        cache.delete(pluginId)
        throw new PluginLifecycleRevisionError(pluginId)
      }
      const next: PluginLifecycleRecord = {
        ...current,
        ...patch,
        revision: current.revision + 1,
        updatedAt: Date.now(),
      }
      dropClearedFields(next, patch)
      if (deps.compareAndWriteLifecycle) {
        const written = await deps.compareAndWriteLifecycle(pluginId, expectedRevision, next)
        if (!written) {
          cache.delete(pluginId)
          throw new PluginLifecycleRevisionError(pluginId)
        }
      } else {
        await deps.writeLifecycle(pluginId, next)
      }
      cache.set(pluginId, next)
      return next
    },
  }
}
