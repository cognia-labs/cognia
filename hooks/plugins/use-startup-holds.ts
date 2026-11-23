"use client"

import { useCallback, useEffect, useState, useSyncExternalStore } from "react"

import type { StartupStatus } from "@cognia/logging/startup-policy"
import { getPluginManager } from "@/lib/plugin/core/manager"
import type { AdmissionVerdict } from "@/lib/plugin/core/startup-admission"
import {
  describeStartupHold,
  startupHoldRequest,
  type StartupHoldAction,
  type StartupHoldView,
} from "@/lib/plugin/core/startup-hold-view"
import { applyStartupPolicy, getStartupStatus } from "@/lib/tauri/recovery"
import type { PluginSource } from "@/types/plugin"

/**
 * The startup policy as the plugin page shows it (ADR-0260): one shared read
 * of `recovery_startup_get` for every card and detail view, refreshed after an
 * admin's change. `null` off the desktop, where there is no policy.
 */
interface HoldsSnapshot {
  status: StartupStatus | null
  loaded: boolean
}

let snapshot: HoldsSnapshot = { status: null, loaded: false }
let inFlight: Promise<void> | null = null
const listeners = new Set<() => void>()

function publish(next: HoldsSnapshot) {
  snapshot = next
  for (const listener of listeners) listener()
}

function load(): Promise<void> {
  inFlight ??= getStartupStatus()
    .then((status) => publish({ status, loaded: true }))
    .catch(() => publish({ status: null, loaded: true }))
    .finally(() => {
      inFlight = null
    })
  return inFlight
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Test seam: forget the shared read. */
export function __resetStartupHoldsForTesting() {
  snapshot = { status: null, loaded: false }
  inFlight = null
  listeners.clear()
}

const ADMITTED: AdmissionVerdict = { admitted: true, isolate: false }

/** This boot's verdict, which a policy change never alters mid-start. */
/** A plugin as the plugin page holds it: the installed row's identity. */
export interface StartupHoldSubject {
  id: string
  version?: string
  source: string
}

function currentVerdict(plugin: StartupHoldSubject) {
  try {
    // A source this build does not know is not `builtin`: a user plugin.
    return getPluginManager().startupVerdict({
      manifest: { id: plugin.id },
      source: plugin.source as PluginSource,
    })
  } catch {
    // No manager yet (or none on this host): nothing was held by it.
    return ADMITTED
  }
}

export interface StartupHoldsState {
  /** Whether this host keeps a startup policy (the desktop). */
  available: boolean
  viewFor(plugin: StartupHoldSubject): StartupHoldView
  act(action: StartupHoldAction, plugin: StartupHoldSubject): Promise<boolean>
  pending: boolean
  /** The last failed change, as the native side reported it. */
  error: string | null
}

export function useStartupHolds(): StartupHoldsState {
  const current = useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => snapshot
  )
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!current.loaded) void load()
  }, [current.loaded])

  const viewFor = useCallback<StartupHoldsState["viewFor"]>(
    (plugin) =>
      describeStartupHold({
        verdict: currentVerdict(plugin),
        policy: current.status?.policy?.plugins[plugin.id],
        installedVersion: plugin.version,
      }),
    [current.status]
  )

  const act = useCallback<StartupHoldsState["act"]>(
    async (action, plugin) => {
      setPending(true)
      setError(null)
      try {
        await applyStartupPolicy(
          startupHoldRequest(action, { id: plugin.id, version: plugin.version }),
          current.status?.policy?.revision
        )
        return true
      } catch (cause) {
        setError(String(cause))
        return false
      } finally {
        await load()
        setPending(false)
      }
    },
    [current.status]
  )

  return { available: current.status !== null, viewFor, act, pending, error }
}
