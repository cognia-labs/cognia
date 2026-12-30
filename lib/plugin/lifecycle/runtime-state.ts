/**
 * The runtime state a package operation (update, rollback, replacement) must
 * hand back once it is done with the package underneath a plugin.
 *
 * Every such operation stops the plugin before it touches the package and
 * brings it back afterwards. Bringing it back with a blanket enable turns a
 * plugin that was only loaded, or idle-suspended, into a fully active one; and
 * an operation that fails before the package changed must put back exactly
 * what was running, not leave it stopped. Both need one record of what was
 * live, taken before teardown, and one way to return to it.
 */

import {
  invalidateBootCapability,
  isBootCapabilityReady,
  markBootCapabilityReady,
  subscribeBootCapabilities,
} from "@/lib/boot/capabilities"
import type { DatabaseScopeSnapshot } from "@/lib/db/schema"
import type { ScheduledTask } from "@/types/scheduler"
import { detectPlatform, isCliHost } from "@/lib/platform/detect"
import type { PluginGraphOperationOptions } from "@/lib/plugin/core/lifecycle-coordinator"
import type { PluginStatus } from "@cognia/plugin-contract/types/plugin/index"

let managedHeadless = false

export function setHeadlessPluginRuntimeReady(ready: boolean): void {
  managedHeadless = true
  if (ready) markBootCapabilityReady("plugin-runtime")
  else invalidateBootCapability("plugin-runtime")
}

export function isPluginRuntimeStarting(): boolean {
  if (isBootCapabilityReady("plugin-runtime")) return false
  if (managedHeadless) return true
  const platform = detectPlatform()
  return (
    platform === "tauri" ||
    (platform !== "headless" &&
      typeof window !== "undefined" &&
      window.__cogniaPluginRuntimeReady === false &&
      !isCliHost())
  )
}

export function subscribePluginRuntimeReady(listener: () => void): () => void {
  let ready = isBootCapabilityReady("plugin-runtime")
  return subscribeBootCapabilities(() => {
    const next = isBootCapabilityReady("plugin-runtime")
    if (next === ready) return
    ready = next
    if (ready) listener()
  })
}

/** What was live before teardown, in the terms the lifecycle can restore. */
export type RuntimeResumeState = "enabled" | "suspended" | "loaded" | "stopped"

/**
 * Classify a store status. A transition in progress counts as its target:
 * the lifecycle lock serializes it ahead of the teardown that follows.
 */
export function runtimeResumeStateOf(
  status: PluginStatus | string | undefined
): RuntimeResumeState {
  switch (status) {
    case "enabled":
    case "enabling":
      return "enabled"
    case "suspended":
      return "suspended"
    case "loaded":
    case "loading":
      return "loaded"
    default:
      return "stopped"
  }
}

export interface RuntimeStopOptions extends PluginGraphOperationOptions {
  temporary?: boolean
}

export type PluginTaskWake = Pick<
  ScheduledTask,
  "id" | "createdAt" | "definitionRevision" | "promotion" | "nextRunAt"
>

type DetachedRuntime = {
  scope: Pick<DatabaseScopeSnapshot, "isActive">
  hadSchedules: boolean
  skillAttachments: ReadonlyMap<string, ReadonlySet<string>>
  deferredTasks: Map<string, PluginTaskWake | undefined>
  release: AbortController
}

const detachedRuntimes = new Map<string, DetachedRuntime>()

function detachedRuntime(pluginId: string) {
  const entry = detachedRuntimes.get(pluginId)
  if (!entry || entry.scope.isActive()) return entry
  detachedRuntimes.delete(pluginId)
  entry.release.abort()
}

export function detachPluginRuntimeWork(
  pluginId: string,
  scope: DetachedRuntime["scope"],
  hadSchedules: boolean,
  skillAttachments: DetachedRuntime["skillAttachments"] = new Map()
): void {
  const previous = detachedRuntime(pluginId)
  detachedRuntimes.set(pluginId, {
    scope,
    hadSchedules: hadSchedules || !!previous?.hadSchedules,
    skillAttachments: previous?.skillAttachments ?? skillAttachments,
    deferredTasks: previous?.deferredTasks ?? new Map(),
    release: previous?.release ?? new AbortController(),
  })
}

export function detachedSkillAttachments(pluginId: string) {
  return detachedRuntime(pluginId)?.skillAttachments
}

export function isPluginRuntimeDetached(pluginId: string): boolean {
  return !!detachedRuntime(pluginId)
}

export function waitForPluginReattachment(
  pluginId: string,
  signal: AbortSignal
): Promise<void> | undefined {
  const runtime = detachedRuntime(pluginId)
  if (!runtime) return
  const released = AbortSignal.any([signal, runtime.release.signal])
  return new Promise<void>((resolve) => {
    if (released.aborted) resolve()
    else released.addEventListener("abort", () => resolve(), { once: true })
  })
}

export function hasDetachedPluginSchedules(pluginId: string): boolean {
  return !!detachedRuntime(pluginId)?.hadSchedules
}

export function deferPluginTask(pluginId: string, taskId: string, wake?: PluginTaskWake): boolean {
  const runtime = detachedRuntime(pluginId)
  if (!runtime) return false
  runtime.deferredTasks.set(taskId, wake ?? runtime.deferredTasks.get(taskId))
  return true
}

export function releasePluginRuntimeWork(
  pluginId: string
): ReadonlyMap<string, PluginTaskWake | undefined> | undefined {
  const runtime = detachedRuntime(pluginId)
  detachedRuntimes.delete(pluginId)
  runtime?.release.abort()
  return runtime?.deferredTasks
}

/** The lifecycle methods these helpers drive; `PluginManager` satisfies it. */
export interface RuntimeStateOwner {
  statusOf?(pluginId: string): string | undefined
  getPlugin?(pluginId: string): { status: string } | undefined
  enablePlugin(
    pluginId: string,
    reason?: string,
    options?: PluginGraphOperationOptions
  ): Promise<void>
  disablePlugin(pluginId: string, reason?: string, options?: RuntimeStopOptions): Promise<void>
  suspendPlugin(
    pluginId: string,
    reason?: string,
    options?: PluginGraphOperationOptions
  ): Promise<void>
  loadPlugin(pluginId: string): Promise<void>
  unloadPlugin(pluginId: string, options?: RuntimeStopOptions): Promise<void>
}

/** Stop whatever `state` says is running, so the package can be replaced. */
export async function quiesceRuntime(
  owner: RuntimeStateOwner,
  pluginId: string,
  state: RuntimeResumeState,
  reason: string
): Promise<void> {
  if (state === "stopped") return
  if (state === "enabled" || state === "suspended")
    await owner.disablePlugin(pluginId, reason, { temporary: true })
  await owner.unloadPlugin(pluginId, { temporary: true })
}

/** Bring a stopped plugin back to `state`, through the normal lifecycle. */
export async function restoreRuntimeState(
  owner: RuntimeStateOwner,
  pluginId: string,
  state: RuntimeResumeState,
  reason: string
): Promise<void> {
  switch (state) {
    case "enabled":
      await owner.enablePlugin(pluginId, reason)
      break
    case "suspended":
      // A suspended plugin is enabled in intent; suspension tears its
      // contributions down again, as the idle sweep would have.
      await owner.enablePlugin(pluginId, reason)
      await owner.suspendPlugin(pluginId, reason)
      break
    case "loaded":
      await owner.loadPlugin(pluginId)
      break
    case "stopped":
      return
  }
  if (owner.statusOf || owner.getPlugin) {
    const status = owner.statusOf ? owner.statusOf(pluginId) : owner.getPlugin?.(pluginId)?.status
    if (status !== state) {
      throw new Error(`Plugin ${pluginId} did not restore ${state} runtime (status: ${status})`)
    }
  }
}

const ACTIVE_LIFECYCLE_STATES = new Set(["active", "activating", "stopping", "dirty"])
const LIVE_PLUGIN_STATUSES = new Set([
  "loading",
  "loaded",
  "enabling",
  "enabled",
  "disabling",
  "suspended",
])

export interface PluginRuntimeStopProbe {
  statusOf(pluginId: string): PluginStatus | string | undefined
  getPluginLifecycleState?(pluginId: string): Promise<{ actual?: string }>
  hasUnresolvedActivationResources?(pluginId: string): boolean
  hasActiveActivationLease?(pluginId: string): boolean
}

/**
 * True only when the plugin has neither live store status, an active/dirty
 * lifecycle state, nor unresolved activation resources or leases.
 */
export async function isPluginRuntimeStopped(
  probe: PluginRuntimeStopProbe,
  pluginId: string
): Promise<boolean> {
  if (probe.hasUnresolvedActivationResources?.(pluginId)) return false
  if (probe.hasActiveActivationLease?.(pluginId)) return false
  const lifecycle = await probe.getPluginLifecycleState?.(pluginId)
  if (lifecycle?.actual && ACTIVE_LIFECYCLE_STATES.has(lifecycle.actual)) return false
  const status = probe.statusOf(pluginId)
  if (status && LIVE_PLUGIN_STATUSES.has(status)) return false
  return true
}
