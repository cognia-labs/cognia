/**
 * Trigger registry — tracks plugin-contributed trigger sources.
 *
 * Built-in triggers (cron / webhook / connector.inbound / chat.message /
 * manual) are wired directly through `webhook-bridge.ts` /
 * `trigger-bridge.ts`. This registry is solely for plugin-contributed
 * triggers (`PluginTriggerDef`) and runs the equivalent listener
 * machinery as `lib/workflow/nodes/registry.ts` so the editor sidebar +
 * catalog can hot-merge them on plugin enable / disable.
 */

import type {
  PluginTriggerDef,
  PluginTriggerHandle,
  PluginTriggerStartContext,
} from "../../../types/plugin/plugin-workflow"

/** A live trigger instance (one per workflow that binds a plugin trigger). */
export interface TriggerInstanceHandle extends PluginTriggerHandle {
  /** Plugin-prefixed kind, e.g. `trigger.myplugin.cronEx`. */
  kind: string
  /** Workflow this instance feeds. */
  workflowId: string
  /** Exact workflow trigger-node root this source feeds. */
  triggerId: string
  /** Stable authored-param signature used to avoid unnecessary restarts. */
  paramsSignature: string
  /** Every caller gets the same stop, which gives the source ten seconds. */
  stop(): Promise<void>
}

export interface TriggerRegistration {
  /** Plugin-prefixed kind. */
  kind: string
  typeVersion: number
  pluginId: string
  def: PluginTriggerDef
  /**
   * Live instances spawned from this registration, keyed by
   * `workflowId::triggerId`. One workflow may contain multiple nodes of the
   * same plugin trigger kind; each binding gets its own exact-root instance.
   */
  instances: Map<string, TriggerInstanceHandle>
}

export type TriggerRegistryEventType = "register" | "unregister" | "instances"

export interface TriggerRegistryEvent {
  type: TriggerRegistryEventType
  kind: string
  typeVersion: number
  pluginId: string
}

export type TriggerRegistryListener = (event: TriggerRegistryEvent) => void

const registry = new Map<string, TriggerRegistration>()

const listeners = new Set<TriggerRegistryListener>()

const instanceStartGenerations = new Map<string, number>()

/** Sources that were told to stop and have not finished. Never rejects. */
const stoppingInstances = new Map<string, Promise<void>>()

/** How long a source may take to stop. Past it nobody waits for it any more. */
export const PLUGIN_TRIGGER_STOP_TIMEOUT_MS = 10_000

async function stopInTime(handle: PluginTriggerHandle): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`stop() took longer than ${PLUGIN_TRIGGER_STOP_TIMEOUT_MS / 1000} s`)),
      PLUGIN_TRIGGER_STOP_TIMEOUT_MS
    )
  })
  try {
    await Promise.race([(async () => handle.stop())(), late])
  } finally {
    clearTimeout(timer)
  }
}

function emit(event: TriggerRegistryEvent): void {
  queueMicrotask(() => {
    for (const fn of listeners) {
      try {
        fn(event)
      } catch (err) {
        console.warn("Trigger registry listener threw:", err)
      }
    }
  })
}

/**
 * Register a plugin trigger. The caller is responsible for kind prefixing
 * — the plugin context wrapper does this automatically. Re-registering the
 * same (kind, version) tuple is idempotent for the registration itself,
 * but does NOT restart already-running instances.
 */
export function registerPluginTrigger(reg: TriggerRegistration): void {
  const key = `${reg.kind}@${reg.typeVersion}`
  const previous = registry.get(key)
  if (previous && previous !== reg) {
    // Preserve already-running bindings across a same-version hot reload.
    // Future restarts use the new definition; current sources remain live.
    reg.instances = previous.instances
  }
  registry.set(key, reg)
  emit({
    type: "register",
    kind: reg.kind,
    typeVersion: reg.typeVersion,
    pluginId: reg.pluginId,
  })
}

/**
 * Unregister a plugin trigger. Stops every live instance before clearing
 * the registration so the source is fully torn down. Idempotent.
 */
export async function unregisterPluginTrigger(kind: string, typeVersion: number): Promise<void> {
  const k = `${kind}@${typeVersion}`
  const reg = registry.get(k)
  if (!reg) return
  // Remove ownership before awaiting stop() so any in-flight start observes
  // the registration replacement/removal and tears its just-created source
  // down instead of publishing an orphan handle.
  registry.delete(k)
  // Publish ownership removal before awaiting live stop handlers. The
  // lifecycle subscriber uses this event to abort cooperative starts that
  // have not produced a handle yet; waiting until teardown completed could
  // otherwise leave unregister blocked behind the very start it must cancel.
  emit({ type: "unregister", kind, typeVersion, pluginId: reg.pluginId })
  // Stop all live instances. Wrap each in try/catch so one bad teardown
  // doesn't strand the others.
  await Promise.all(
    [...reg.instances.values()].map(async (handle) => {
      try {
        await handle.stop()
      } catch (err) {
        console.warn(`Plugin trigger ${kind} stop() threw:`, err)
      }
    })
  )
  reg.instances.clear()
}

export function getPluginTrigger(
  kind: string,
  typeVersion: number
): TriggerRegistration | undefined {
  return registry.get(`${kind}@${typeVersion}`)
}

export function listPluginTriggers(): TriggerRegistration[] {
  return [...registry.values()]
}

/**
 * Spin up an instance of a plugin trigger for the given workflow, once the one
 * it replaces has stopped. The instance handle is tracked on the registration
 * so a later `unregisterPluginTrigger` can stop it. `undefined` when the start
 * was overtaken: called off through `ctx.signal`, or by a newer start, or by
 * another definition of the trigger.
 */
export async function startPluginTriggerInstance(
  kind: string,
  typeVersion: number,
  ctx: PluginTriggerStartContext
): Promise<TriggerInstanceHandle | undefined> {
  const reg = getPluginTrigger(kind, typeVersion)
  if (!reg) return undefined
  const key = pluginTriggerInstanceKey(ctx.workflowId, ctx.triggerId)
  const startKey = `${kind}@${typeVersion}::${key}`
  const generation = (instanceStartGenerations.get(startKey) ?? 0) + 1
  instanceStartGenerations.set(startKey, generation)
  const overtaken = () =>
    ctx.signal.aborted ||
    instanceStartGenerations.get(startKey) !== generation ||
    getPluginTrigger(kind, typeVersion) !== reg
  // How it ends is for whoever stops it to report; a new source starts anyway.
  reg.instances
    .get(key)
    ?.stop()
    .catch(() => undefined)
  await stoppingInstances.get(startKey)
  if (overtaken()) return undefined
  const handle = await reg.def.start(ctx)
  if (overtaken()) {
    await stopInTime(handle).catch((err) =>
      console.warn(`Plugin trigger ${kind} stop() failed:`, err)
    )
    return undefined
  }
  let stopping: Promise<void> | undefined
  const wrapped: TriggerInstanceHandle = {
    kind: reg.kind,
    workflowId: ctx.workflowId,
    triggerId: ctx.triggerId,
    paramsSignature: stableParamsSignature(ctx.params),
    stop: () => {
      if (stopping) return stopping
      // Off the list first: a source that takes its time to stop must not pass
      // for the live one.
      if (reg.instances.get(key) === wrapped) {
        reg.instances.delete(key)
        emit({
          type: "instances",
          kind: reg.kind,
          typeVersion: reg.typeVersion,
          pluginId: reg.pluginId,
        })
      }
      stopping = stopInTime(handle)
      const settled = stopping
        .catch(() => undefined)
        .then(() => {
          if (stoppingInstances.get(startKey) === settled) stoppingInstances.delete(startKey)
        })
      stoppingInstances.set(startKey, settled)
      return stopping
    },
  }
  reg.instances.set(key, wrapped)
  // Whoever calls the source off after it was started, and before it is known
  // to have been, still ends it.
  ctx.signal.addEventListener("abort", () => void wrapped.stop().catch(() => undefined), {
    once: true,
  })
  emit({
    type: "instances",
    kind: reg.kind,
    typeVersion: reg.typeVersion,
    pluginId: reg.pluginId,
  })
  return wrapped
}

export async function stopPluginTriggerInstance(
  kind: string,
  typeVersion: number,
  workflowId: string,
  triggerId: string
): Promise<void> {
  await getPluginTrigger(kind, typeVersion)
    ?.instances.get(pluginTriggerInstanceKey(workflowId, triggerId))
    ?.stop()
}

export function pluginTriggerInstanceKey(workflowId: string, triggerId: string): string {
  return `${workflowId}::${triggerId}`
}

export function stableParamsSignature(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined"
  if (Array.isArray(value)) return `[${value.map(stableParamsSignature).join(",")}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, nested]) => `${JSON.stringify(key)}:${stableParamsSignature(nested)}`)
    .join(",")}}`
}

export function subscribePluginTriggerRegistry(fn: TriggerRegistryListener): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-(pluginId, kind, workflowId) mute flag. Surfaced in the plugin
// detail Triggers sub-tab; consulted by `dispatchPluginTrigger` before
// fanning out. Persisted to localStorage on every mutation so the
// preference survives reloads.
// ─────────────────────────────────────────────────────────────────────────────

const MUTE_STORAGE_KEY = "cognia.plugin.trigger.mute"

const muted = new Set<string>()

const muteListeners = new Set<() => void>()

let muteHydrated = false

function muteKey(pluginId: string, kind: string, workflowId: string): string {
  return `${pluginId}::${kind}::${workflowId}`
}

function hydrateMutesIfNeeded(): void {
  if (muteHydrated) return
  muteHydrated = true
  if (typeof window === "undefined") return
  try {
    const raw = window.localStorage.getItem(MUTE_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      for (const key of parsed) if (typeof key === "string") muted.add(key)
    }
  } catch {
    // corrupt storage — ignore
  }
}

function persistMutes(): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(MUTE_STORAGE_KEY, JSON.stringify([...muted]))
  } catch {
    // quota / disabled — silently skip
  }
}

function notifyMutes(): void {
  for (const fn of muteListeners) {
    try {
      fn()
    } catch {
      // listener crashed — keep going
    }
  }
}

export function setTriggerMuted(
  pluginId: string,
  kind: string,
  workflowId: string,
  isMuted: boolean
): void {
  hydrateMutesIfNeeded()
  const key = muteKey(pluginId, kind, workflowId)
  const before = muted.has(key)
  if (isMuted) muted.add(key)
  else muted.delete(key)
  if (muted.has(key) !== before) {
    persistMutes()
    notifyMutes()
  }
}

export function isTriggerMuted(pluginId: string, kind: string, workflowId: string): boolean {
  hydrateMutesIfNeeded()
  return muted.has(muteKey(pluginId, kind, workflowId))
}

export function subscribeTriggerMuteChanges(fn: () => void): () => void {
  muteListeners.add(fn)
  return () => {
    muteListeners.delete(fn)
  }
}

/** Test-only — wipe the mute set + storage. */
export function __resetTriggerMutesForTesting(): void {
  muted.clear()
  muteHydrated = true // skip hydration after reset
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(MUTE_STORAGE_KEY)
    } catch {
      // ignore
    }
  }
}

/** Test-only. Production code should never call this. */
export function __resetTriggerRegistryForTesting(): void {
  registry.clear()
  listeners.clear()
  instanceStartGenerations.clear()
  stoppingInstances.clear()
}
