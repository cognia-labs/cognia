/**
 * Which host's schedule the scheduler UI manages (spec 2026-08-16, decisions
 * 2 / 13 / 14 and grill Q29).
 *
 * Placement is HOST-OWNED: every host keeps its own `CogniaSchedulerDB` and
 * nothing hands tasks between hosts. What a client can choose is which of
 * the two reachable schedules it looks at:
 *
 *   - `local`  — this device's own schedule (the local scheduler ticks it);
 *   - `paired` — the schedule of the host this client is paired with / driving
 *     (a desktop driving a remote Cognia via ADR-0082, or a phone / cloud
 *     companion browser whose transport already points at the paired
 *     desktop or cognia-server), managed through the `scheduled_task_*` RPCs.
 *
 * Defaults: a companion prefers `paired` (the paired host is always-on; the
 * local webview schedule only ticks while the app is open); a desktop prefers
 * `paired` while it drives a remote host (its local scheduler is suspended in
 * that state); everything else is `local`. The preference is remembered per
 * device and can be flipped from the scheduler host bar.
 *
 * Pure leaf over `lib/platform` + `lib/tauri/transport-routing`; the data
 * source (`scheduler-data-source.ts`) and the store read
 * {@link getEffectiveSchedulerHostTarget}.
 */

import { detectHostProfile } from "@/lib/platform/capabilities"
import {
  isRemoteHostActive,
  getActiveRemoteTransport,
  getActiveRemoteEndpoint,
  subscribeActiveRemoteTransport,
} from "@/lib/tauri/transport-routing"
import type { ScheduledTask } from "@/types/scheduler"
import { onTransportChange, transport } from "@/lib/tauri/transport-instance"
import { loadCompanionConfig } from "@/lib/tauri/transport-companion"
import type { CapabilityId } from "@/lib/platform/capabilities"
import type { Platform } from "@/lib/platform/detect"
import { describeLocalSchedulerHost, type SchedulerHostDescriptor } from "./host-support"

export type SchedulerHostTarget = "local" | "paired"

export function isUnsupportedSchedulerAction(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "unsupported-on-remote"
}

const STORAGE_KEY = "cognia.scheduler.hostTarget.v1"

let preferred: SchedulerHostTarget | null | undefined
let managementRevision = 0
let lastManagedHost: string | undefined
const listeners = new Set<() => void>()

function readStoredPreference(): SchedulerHostTarget | null {
  try {
    if (typeof localStorage === "undefined") return null
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw === "local" || raw === "paired" ? raw : null
  } catch {
    return null
  }
}

function writeStoredPreference(target: SchedulerHostTarget | null): void {
  try {
    if (typeof localStorage === "undefined") return
    if (target) localStorage.setItem(STORAGE_KEY, target)
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Storage unavailable (private mode / quota) — preference stays in memory.
  }
}

/** True when a paired/remote host's schedule is reachable from this client. */
export function isPairedSchedulerHostAvailable(): boolean {
  if (isRemoteHostActive()) return true
  const profile = detectHostProfile()
  // The mobile profile describes the shell even before the user pairs it.
  // Only a selected pairing gives its companion transport a host to query.
  return (
    profile === "cloud-companion" ||
    (profile === "mobile-companion" && loadCompanionConfig() !== null)
  )
}

/** The default target for this client shape (see module docs). */
export function defaultSchedulerHostTarget(): SchedulerHostTarget {
  return isPairedSchedulerHostAvailable() ? "paired" : "local"
}

/** The user's remembered preference, or `null` when they never chose. */
export function getPreferredSchedulerHostTarget(): SchedulerHostTarget | null {
  if (preferred === undefined) preferred = readStoredPreference()
  return preferred
}

/** Remember (or clear with `null`) the preferred target and notify subscribers. */
export function setPreferredSchedulerHostTarget(target: SchedulerHostTarget | null): void {
  const previous = getEffectiveSchedulerHostTarget()
  preferred = target
  if (previous !== getEffectiveSchedulerHostTarget()) managementRevision++
  writeStoredPreference(target)
  for (const listener of listeners) listener()
}

/** On the way to the schedule by a link that is about one machine's: show that one. */
export function showScheduleOf(target: SchedulerHostTarget): void {
  if (getEffectiveSchedulerHostTarget() !== target) setPreferredSchedulerHostTarget(target)
}

export function schedulerManagementIdentity(): string {
  const host = pairedSchedulerHostIdentity()
  if (host !== lastManagedHost) {
    lastManagedHost = host
    managementRevision++
  }
  return `${managementRevision}:${host}`
}

/**
 * The target actually in effect: the preference when it is satisfiable,
 * else the default. A remembered `paired` silently degrades to `local` while
 * no paired host is reachable (and comes back when it is).
 */
export function getEffectiveSchedulerHostTarget(): SchedulerHostTarget {
  const wanted = getPreferredSchedulerHostTarget() ?? defaultSchedulerHostTarget()
  if (wanted === "paired" && !isPairedSchedulerHostAvailable()) return "local"
  return wanted
}

export function subscribeSchedulerHostTarget(listener: () => void): () => void {
  listeners.add(listener)
  let identity = pairedSchedulerHostIdentity()
  const changed = () => {
    const next = pairedSchedulerHostIdentity()
    if (identity === next) return
    identity = next
    listener()
  }
  const disconnect = onTransportChange(changed)
  if (typeof window !== "undefined")
    window.addEventListener("cognia:companion-config-changed", changed)
  return () => {
    listeners.delete(listener)
    disconnect()
    if (typeof window !== "undefined")
      window.removeEventListener("cognia:companion-config-changed", changed)
  }
}

export function subscribeSchedulerManagement(listener: () => void): () => void {
  const unsubscribeHost = subscribeSchedulerHostTarget(listener)
  const unsubscribeRemote = subscribeActiveRemoteTransport(() => listener())
  return () => {
    unsubscribeHost()
    unsubscribeRemote()
  }
}

/** Test seam. */
export function __resetSchedulerHostTargetForTesting(): void {
  preferred = undefined
  managementRevision++
  listeners.clear()
  writeStoredPreference(null)
}

// ── Describing the target host for the type picker ─────────────────────────

const PAIRED_HOST_CACHE_TTL_MS = 60_000
let lastTransport: object | undefined
let transportRevision = 0
export function pairedSchedulerHostIdentity(): string {
  const desktop = getActiveRemoteTransport()
  const current = desktop ?? transport
  if (current !== lastTransport) {
    lastTransport = current
    transportRevision++
  }
  const config = desktop ? null : loadCompanionConfig()
  return JSON.stringify([
    transportRevision,
    config?.accountId,
    config?.targetId,
    config?.deviceId,
    config?.baseUrl,
    config?.rendezvousId,
  ])
}

export function schedulerPairingKey(): string {
  if (getActiveRemoteTransport()) {
    const remote = getActiveRemoteEndpoint()
    if (!remote) return pairedSchedulerHostIdentity()
    return JSON.stringify([
      "desktop",
      remote.accountId,
      remote.remoteHost?.id ?? remote.baseUrl,
      remote.deviceId,
    ])
  }
  const config = loadCompanionConfig()
  if (!config) return pairedSchedulerHostIdentity()
  return JSON.stringify([
    "companion",
    config.accountId,
    config.targetId ?? config.rendezvousId ?? config.baseUrl,
    config.deviceId,
  ])
}

type PairedTaskListener = (tasks?: ScheduledTask[]) => void
const taskListeners = new Map<string, Set<PairedTaskListener>>()
export function subscribePairedTaskChanges(listener: PairedTaskListener) {
  const identity = pairedSchedulerHostIdentity()
  const group = taskListeners.get(identity) ?? new Set<PairedTaskListener>()
  taskListeners.set(identity, group)
  group.add(listener)
  return () => {
    group.delete(listener)
    if (!group.size) taskListeners.delete(identity)
  }
}
export function publishPairedTaskChanges(identity: string, tasks?: ScheduledTask[]) {
  for (const listener of taskListeners.get(identity) ?? []) listener(tasks)
}
let pairedHostCache: {
  at: number
  identity: ReturnType<typeof pairedSchedulerHostIdentity>
  request: Promise<SchedulerHostDescriptor>
} | null = null

interface HostCapabilitiesResponse {
  platform?: Platform
  capabilities?: CapabilityId[]
}

/**
 * Platform + capabilities of the host whose schedule `target` refers to.
 * `local` is the process baseline; `paired` asks the host through the
 * `host_capabilities` RPC (answered in TS on both the desktop and the brain,
 * so the answer is authoritative for that host).
 */
export async function describeSchedulerTargetHost(
  target: SchedulerHostTarget = getEffectiveSchedulerHostTarget(),
  deps: {
    call?: <T>(name: string, args?: Record<string, unknown>) => Promise<T>
    now?: () => number
  } = {}
): Promise<SchedulerHostDescriptor> {
  if (target === "local") return describeLocalSchedulerHost()
  const now = deps.now ?? Date.now
  const identity = pairedSchedulerHostIdentity()
  if (
    pairedHostCache &&
    pairedHostCache.identity === identity &&
    now() - pairedHostCache.at < PAIRED_HOST_CACHE_TTL_MS
  ) {
    return pairedHostCache.request
  }
  const call =
    deps.call ??
    (async <T>(name: string, args?: Record<string, unknown>) => {
      const { transport } = await import("@/lib/tauri")
      return transport.call<T>(name, args)
    })
  const request = call<HostCapabilitiesResponse>("host_capabilities").then(
    (response): SchedulerHostDescriptor => {
      if (
        (response?.platform !== "tauri" && response?.platform !== "headless") ||
        !Array.isArray(response.capabilities)
      ) {
        throw new Error("Missing scheduler host capabilities")
      }
      return { platform: response.platform, capabilities: response.capabilities }
    }
  )
  pairedHostCache = { at: now(), identity, request }
  try {
    return await request
  } catch (error) {
    if (pairedHostCache?.request === request) pairedHostCache = null
    throw error
  }
}

/** Test seam. */
export function __resetSchedulerTargetHostCacheForTesting(): void {
  pairedHostCache = null
}
