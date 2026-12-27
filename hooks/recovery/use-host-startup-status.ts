"use client"

import { useEffect, useSyncExternalStore } from "react"

import {
  HOST_STARTUP_CHANGED_EVENT,
  HostStartupUnavailableError,
  readHostStartupStatus,
  type HostStartupStatus,
  type HostStartupUnavailableReason,
} from "@/lib/recovery/host-startup-status"
import { remoteEventResyncCoordinator } from "@/lib/tauri/resync-coordinator"
import { onTransportChange, transport } from "@/lib/tauri/transport-instance"

/**
 * A paired client's shared read of its Host's start (ADR-0260 §8): one
 * `recovery_startup_status` read for every plugin card, detail notice and
 * page notice, read again whenever the Host says its start changed
 * (`recovery://startup-changed`), the link comes back, an event gap is
 * resynced, or the transport is replaced. Read-only: nothing here changes the
 * Host's policy.
 *
 * Off a paired client (`enabled` false) nothing is read or subscribed, and
 * the plugin page reads the desktop's own policy instead.
 */
interface Snapshot {
  status: HostStartupStatus | null
  loaded: boolean
  /** Why the Host cannot report its start, when it said so. */
  unavailable: HostStartupUnavailableReason | null
  /** The last read failed to reach the Host. */
  error: string | null
}

const EMPTY: Snapshot = { status: null, loaded: false, unavailable: null, error: null }

let snapshot: Snapshot = EMPTY
let inFlight: Promise<void> | null = null
const listeners = new Set<() => void>()
let detachWatchers: (() => void) | null = null

function publish(next: Snapshot) {
  snapshot = next
  for (const listener of listeners) listener()
}

/** Read the Host's start again; concurrent callers share one read. */
export function refreshHostStartupStatus(): Promise<void> {
  inFlight ??= readHostStartupStatus(transport)
    .then((status) => publish({ status, loaded: true, unavailable: null, error: null }))
    .catch((error: unknown) => {
      if (error instanceof HostStartupUnavailableError) {
        publish({ status: null, loaded: true, unavailable: error.reason, error: null })
        return
      }
      // Unreachable: keep what was last read, and say the read failed.
      publish({ ...snapshot, loaded: true, error: String(error) })
    })
    .finally(() => {
      inFlight = null
    })
  return inFlight
}

interface ConnectionStateSource {
  onConnectionStateChange?: (handler: (state: string) => void) => () => void
}

/** Re-read on every reason the shown start may be stale. */
function watch(): () => void {
  let detachTransport: (() => void) | null = null
  const bind = () => {
    detachTransport?.()
    const current = transport
    const detachEvent = current.subscribe(HOST_STARTUP_CHANGED_EVENT, () => {
      void refreshHostStartupStatus()
    })
    // A Host that restarted while the link was down published its change to
    // no one: read again once the link is back.
    const source = current as unknown as ConnectionStateSource
    let wasConnected = true
    const detachState =
      typeof source.onConnectionStateChange === "function"
        ? source.onConnectionStateChange((state) => {
            const connected = state === "connected"
            if (connected && !wasConnected) void refreshHostStartupStatus()
            wasConnected = connected
          })
        : null
    detachTransport = () => {
      detachEvent()
      detachState?.()
    }
  }
  bind()
  const detachSwap = onTransportChange(() => {
    bind()
    void refreshHostStartupStatus()
  })
  let detachResync: (() => void) | null = null
  try {
    detachResync = remoteEventResyncCoordinator.register("recovery", refreshHostStartupStatus, {
      optional: true,
    })
  } catch {
    // Another reader owns the domain's resync; the change event still reaches us.
  }
  return () => {
    detachTransport?.()
    detachSwap()
    detachResync?.()
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (listeners.size === 1) detachWatchers = watch()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      detachWatchers?.()
      detachWatchers = null
    }
  }
}

const subscribeNothing = () => () => {}
const read = () => snapshot

/** Test seam: forget the shared read and its watchers. */
export function __resetHostStartupStatusForTesting() {
  detachWatchers?.()
  detachWatchers = null
  snapshot = EMPTY
  inFlight = null
  listeners.clear()
}

export interface HostStartupStatusState {
  status: HostStartupStatus | null
  loaded: boolean
  unavailable: HostStartupUnavailableReason | null
  error: string | null
}

export function useHostStartupStatus(enabled: boolean): HostStartupStatusState {
  const current = useSyncExternalStore(enabled ? subscribe : subscribeNothing, read, read)

  useEffect(() => {
    if (enabled && !current.loaded) void refreshHostStartupStatus()
  }, [enabled, current.loaded])

  if (!enabled) return EMPTY
  return current
}
