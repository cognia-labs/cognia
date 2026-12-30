// Plugin scheduled-task definition registry.
//
// Tracks the `manifest.scheduledTasks[]` definitions a plugin contributes, so
// the plugins UI can surface a count/diagnostics and the bridge has a fast
// per-plugin lookup. This is the DEFINITION metadata store — the actual
// firing `ScheduledTask` rows live in the scheduler's Dexie store, created by
// `lib/plugin/bridge/scheduled-task-bridge.ts`. The runtime HANDLER functions
// (keyed `${pluginId}:${handler}`) live in `scheduler-plugin-executor.ts`.
//
// In-memory only (font-registry pattern); cleared on plugin disable.

import type { PluginScheduledTaskDef } from "@cognia/plugin-contract/types/plugin/plugin"
import { nanoid } from "nanoid"
import { onActiveDatabaseChange } from "@/lib/db/schema"

export interface RegisteredScheduledTask {
  pluginId: string
  def: PluginScheduledTaskDef
}

interface RegistrationSnapshot {
  id: string
  entries: ReadonlyMap<string, PluginScheduledTaskDef>
  committed?: boolean
}

const registrations = new Map<string, RegistrationSnapshot[]>()
const listeners = new Set<() => void>()
let snapshot: RegisteredScheduledTask[] | null = null
let stopWatching: (() => void) | undefined

function emit(): void {
  snapshot = null
  for (const fn of listeners) {
    try {
      fn()
    } catch (err) {
      console.warn("Scheduled-task registry listener threw:", err)
    }
  }
}

export function indexScheduledTaskDefs(defs: readonly PluginScheduledTaskDef[]) {
  const indexed = new Map<string, PluginScheduledTaskDef>()
  for (const def of defs) {
    if (!def.name?.trim()) continue
    const id = (def.id ?? def.name).trim()
    if (!id) throw new Error("Empty scheduled task ID")
    if (indexed.has(id)) throw new Error(`Duplicate scheduled task ID: ${id}`)
    indexed.set(id, def)
  }
  return indexed
}

function setRegistrations(pluginId: string, active: RegistrationSnapshot[]): void {
  stopWatching ??= onActiveDatabaseChange(() => {
    registrations.clear()
    emit()
  })
  registrations.set(pluginId, active)
}

function currentRegistration(pluginId: string, registrationId?: string) {
  const current = registrations.get(pluginId)?.at(-1)
  if (registrationId && current?.id !== registrationId)
    throw new Error("A newer plugin registration replaced this activation")
  return current
}

export function beginScheduledTaskRegistration(pluginId: string, registrationId?: string): string {
  const current = currentRegistration(pluginId, registrationId)
  if (registrationId) return registrationId
  const id = nanoid()
  const entries = current?.entries ?? new Map<string, PluginScheduledTaskDef>()
  const active = registrations.get(pluginId) ?? []
  active.push({ id, entries })
  setRegistrations(pluginId, active)
  return id
}

/** Register every scheduled-task definition a plugin contributes. Replaces the plugin's prior set. */
export function registerScheduledTaskDefsForPlugin(
  pluginId: string,
  defs: readonly PluginScheduledTaskDef[] | Map<string, PluginScheduledTaskDef>,
  registrationId?: string
): number {
  const entries = defs instanceof Map ? defs : indexScheduledTaskDefs(defs)
  const current = currentRegistration(pluginId, registrationId)
  if (registrationId && current) current.entries = entries
  else setRegistrations(pluginId, [{ id: nanoid(), entries, committed: true }])
  emit()
  return entries.size
}

export function scheduledTaskRegistrationId(pluginId: string): string | undefined {
  return currentRegistration(pluginId)?.id
}

export function commitScheduledTaskDefs(pluginId: string, registrationId: string): void {
  const active = registrations.get(pluginId)
  const index = active?.findIndex(({ id }) => id === registrationId) ?? -1
  if (!active || index < 0) return
  active[index].committed = true
  active.splice(0, index)
}

export function rollbackScheduledTaskDefs(pluginId: string, registrationId: string): void {
  const active = registrations.get(pluginId)
  const index = active?.findIndex(({ id }) => id === registrationId) ?? -1
  if (!active || index < 0 || active[index].committed) return
  active.splice(index, 1)
  if (!active.length) registrations.delete(pluginId)
  if (index === active.length) emit()
}

export function unregisterScheduledTaskDefsByPlugin(
  pluginId: string,
  onlySourceIds?: ReadonlySet<string>
): number {
  const current = currentRegistration(pluginId)
  if (!current) return 0
  const kept = onlySourceIds ? new Map(current.entries) : new Map<string, PluginScheduledTaskDef>()
  if (onlySourceIds) {
    for (const id of onlySourceIds) kept.delete(id)
    if (kept.size === current.entries.size) return 0
  }
  const removed = current.entries.size - kept.size
  if (kept.size) registrations.set(pluginId, [{ id: nanoid(), entries: kept, committed: true }])
  else registrations.delete(pluginId)
  if (removed > 0) emit()
  return removed
}

/** Snapshot of every registered scheduled-task definition. Stable until next mutation. */
export function listScheduledTaskDefs(): RegisteredScheduledTask[] {
  if (!snapshot)
    snapshot = Array.from(registrations).flatMap(([pluginId, active]) =>
      Array.from(active.at(-1)!.entries.values(), (def) => ({ pluginId, def }))
    )
  return snapshot
}

export function subscribeScheduledTaskDefs(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Exposed for tests. */
export function __resetScheduledTaskRegistryForTesting(): void {
  stopWatching?.()
  stopWatching = undefined
  registrations.clear()
  listeners.clear()
  snapshot = null
}
