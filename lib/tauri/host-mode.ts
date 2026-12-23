"use client"

import { listen } from "@tauri-apps/api/event"

import { localTransport } from "@/lib/tauri/transport-instance"

import { isTauri } from "@/lib/tauri"
import { isAutostartEnabled, setAutostart } from "@/lib/tauri/autostart"
import { getCloseBehavior, setCloseBehavior, type CloseBehavior } from "@/lib/tauri/close-behavior"
import { safeUnlisten } from "@/lib/tauri/safe-unlisten"

/** Rust's `HOST_MODE_CHANGED_EVENT`: read the status again. */
export const HOST_MODE_CHANGED_EVENT = "host-mode://changed"

/**
 * The desktop's always-on host mode (ADR-0224).
 *
 * In host mode this desktop is the machine the account's bots, connectors and
 * scheduled tasks run on while the user is away: it holds a system wake
 * assertion, launches hidden at login, and its close button always goes to the
 * tray (the tray's Quit still exits).
 *
 * Rust owns the flag (`host-mode.json` in the app config dir,
 * `src-tauri/src/window_behavior.rs`): a login launch must decide to stay
 * hidden and to hold the machine awake before any renderer exists. That also
 * makes it device-local by construction; it is not an `AppSettings` field and
 * never syncs.
 *
 * Mirrors `HostModeStatus` in `window_behavior.rs`.
 */
export interface HostModeStatus {
  /** The persisted mode. */
  enabled: boolean
  /**
   * This process was a login launch in host mode and must not reveal the main
   * window at boot. Fixed for the life of the process.
   */
  bootHidden: boolean
  /** Whether the OS keep-awake assertion is currently active (#10). */
  wakeAssertionActive?: boolean
  /** Platform error when OS sleep prevention failed to install or dropped (#10). */
  wakeAssertionError?: string | null
}

export const HOST_MODE_OFF: HostModeStatus = Object.freeze({ enabled: false, bootHidden: false })

let snapshot: HostModeStatus = HOST_MODE_OFF
let loaded = false
let pending: Promise<HostModeStatus> | null = null
let toggleQueue: Promise<unknown> = Promise.resolve()
/** Monotonically incremented whenever a write starts or settles so a stale in-flight read can never overwrite a newer write (#5). */
let writeRevision = 0
const listeners = new Set<() => void>()

function enqueueHostModeWrite<T>(operation: () => Promise<T>): Promise<T> {
  const result = toggleQueue.then(operation)
  toggleQueue = result.catch(() => undefined)
  return result
}

function publish(next: HostModeStatus): HostModeStatus {
  const firstRead = !loaded
  loaded = true
  const changed =
    next.enabled !== snapshot.enabled ||
    next.bootHidden !== snapshot.bootHidden ||
    next.wakeAssertionActive !== snapshot.wakeAssertionActive ||
    next.wakeAssertionError !== snapshot.wakeAssertionError
  if (changed) snapshot = next
  // The first read is news even when it says "off": readers waiting on
  // `hostModeLoaded` must hear it.
  if (changed || firstRead) for (const listener of listeners) listener()
  return snapshot
}

/** The last known status. `HOST_MODE_OFF` until the first read lands. */
export function readHostMode(): HostModeStatus {
  return snapshot
}

/** Whether the status has been read from Rust at least once. */
export function hostModeLoaded(): boolean {
  return loaded
}

export function subscribeHostMode(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Read the status from Rust. Concurrent callers share one request, serialized
 * after any in-flight `setHostMode` write so an optimistic Rust flag is never
 * observed mid-toggle before OS autostart succeeds. Outside the desktop
 * shell the mode does not exist and reads as off.
 */
export function refreshHostMode(): Promise<HostModeStatus> {
  if (!isTauri()) return Promise.resolve(publish(HOST_MODE_OFF))
  if (pending) return pending
  const request = toggleQueue
    .then(async () => {
      const readRevision = writeRevision
      const next = await localTransport.call<HostModeStatus>("host_mode_get")
      if (writeRevision !== readRevision) {
        return snapshot
      }
      return publish(next)
    })
    .finally(() => {
      if (pending === request) pending = null
    })
  pending = request
  return request
}

/**
 * Read the status now and again whenever Rust says it changed: the wake hold is
 * installed after boot and the OS can drop it at any time. Listens before the
 * first read, so a change in between is not lost. Returns the stop function.
 */
export function followHostMode(): () => void {
  const refresh = () => void refreshHostMode().catch(() => undefined)
  if (!isTauri()) {
    refresh()
    return () => undefined
  }
  let stopped = false
  const listening = listen(HOST_MODE_CHANGED_EVENT, refresh).catch(() => undefined)
  void listening.then(() => {
    if (!stopped) refresh()
  })
  return () => {
    stopped = true
    void listening.then((unlisten) => unlisten && safeUnlisten(unlisten))
  }
}

/**
 * Turn the mode on or off. Turning it on also registers launch at login and
 * sets the close button to the tray, so the stored preference matches what the
 * host does; turning it off leaves both as they are, since the user may still
 * want them.
 *
 * Enabling is serialized and compensating — if OS login-item registration
 * or close-behavior persistence fails, Host Mode is rolled back on Rust and
 * never published as enabled, keeping the switch truthful to actual OS state.
 */
export async function setHostMode(enabled: boolean): Promise<HostModeStatus> {
  if (!isTauri()) return publish(HOST_MODE_OFF)
  // Invalidate any in-flight pre-write read immediately so a late response
  // from an earlier `refreshHostMode()` cannot overwrite this write (#5), and
  // future `refreshHostMode()` calls wait behind this write instead of joining
  // a stale in-flight read.
  writeRevision += 1
  pending = null
  return enqueueHostModeWrite(async () => {
    writeRevision += 1
    const previousStatus = loaded ? snapshot : null
    const wasAutostart = enabled
      ? await (typeof isAutostartEnabled === "function"
          ? isAutostartEnabled().catch(() => null)
          : Promise.resolve(null))
      : null
    const previousCloseBehavior: CloseBehavior | null = enabled
      ? await (typeof getCloseBehavior === "function"
          ? getCloseBehavior().catch(() => null)
          : Promise.resolve(null))
      : null

    const next = await localTransport.call<HostModeStatus>("host_mode_set", { enabled })
    if (!enabled) {
      writeRevision += 1
      return publish(next)
    }

    let autostartApplied = false
    try {
      await setAutostart(true)
      autostartApplied = true
      await setCloseBehavior("tray")
      writeRevision += 1
      return publish(next)
    } catch (err) {
      // Compensate partial writes so Rust `host-mode.json` and the UI switch do
      // not stay enabled when the OS rejected autostart or tray configuration.
      if (autostartApplied && wasAutostart === false) {
        await setAutostart(false).catch(() => undefined)
      }
      if (autostartApplied && previousCloseBehavior && previousCloseBehavior !== "tray") {
        await setCloseBehavior(previousCloseBehavior).catch(() => undefined)
      }
      const restoreEnabled = previousStatus?.enabled ?? false
      try {
        const rolledBack = await localTransport.call<HostModeStatus>("host_mode_set", {
          enabled: restoreEnabled,
        })
        writeRevision += 1
        publish(rolledBack)
      } catch {
        // If compensation itself fails, re-read Rust's authoritative flag so
        // listeners reflect what is actually persisted rather than guessing.
        await localTransport
          .call<HostModeStatus>("host_mode_get")
          .then((actual) => {
            writeRevision += 1
            return publish(actual)
          })
          .catch(() => undefined)
      }
      throw err
    }
  })
}

/** Test-only: forget the cached status. */
export function __resetHostModeForTests(): void {
  snapshot = HOST_MODE_OFF
  loaded = false
  pending = null
  toggleQueue = Promise.resolve()
  writeRevision = 0
  listeners.clear()
}
