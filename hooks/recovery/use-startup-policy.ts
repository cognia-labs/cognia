"use client"

import { useCallback, useEffect, useState, useSyncExternalStore } from "react"

import type {
  StartupDecision,
  StartupPolicyRequest,
  StartupStatus,
} from "@cognia/logging/startup-policy"
import { bootReplayGate } from "@/lib/recovery/startup-actions"
import { publishTopic } from "@/lib/runtime/topics"
import { isTauri } from "@/lib/tauri"
import { applyStartupPolicy, getStartupStatus, resetStartupPolicy } from "@/lib/tauri/recovery"

/**
 * The startup policy as the renderer shows it (ADR-0260): one shared read of
 * `recovery_startup_get` for the diagnostics shell, the safe-boot banner and
 * the plugin page, re-read after every change any of them makes. `status` is
 * `null` off the desktop, where there is no policy.
 *
 * Every read also publishes the boot replay gate (`recovery.boot`, ADR-0260
 * §4) on the desktop, so a change made here, in the CLI or in the tray reaches
 * the waiting replay entries on the next read. Off the desktop nothing is
 * published, and replays run.
 */
interface Snapshot {
  status: StartupStatus | null
  loaded: boolean
  /** The decision this start's plugin boot claimed, once it has. */
  claimed: StartupDecision | null
}

let snapshot: Snapshot = { status: null, loaded: false, claimed: null }
let inFlight: Promise<void> | null = null
const listeners = new Set<() => void>()

function publish(next: Snapshot) {
  snapshot = next
  if (isTauri()) publishTopic("recovery.boot", bootReplayGate(next.status, resumeBootReplays))
  for (const listener of listeners) listener()
}

/**
 * "Resume automatic tasks" for a reader of the gate (a page's paused notice):
 * release the held replays against the revision shown, then read again so the
 * gate opens. Resolves whether the release applied.
 */
async function resumeBootReplays(): Promise<boolean> {
  try {
    await applyStartupPolicy({ action: "resumeReplays" }, snapshot.status?.policy?.revision)
    return true
  } catch {
    return false
  } finally {
    await refreshStartupPolicy()
  }
}

/** Read the policy again; concurrent callers share one read. */
export function refreshStartupPolicy(): Promise<void> {
  inFlight ??= getStartupStatus()
    .then((status) => publish({ ...snapshot, status, loaded: true }))
    .catch(() => publish({ ...snapshot, status: null, loaded: true }))
    .finally(() => {
      inFlight = null
    })
  return inFlight
}

/**
 * The plugin runtime claimed this start's decision. Surfaces that say what
 * this start held read it here: a policy change never alters it mid-start,
 * while `status.decision` already shows what the next start would do.
 */
export function recordClaimedStartupDecision(decision: StartupDecision) {
  publish({ ...snapshot, claimed: decision })
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Test seam: forget the shared read. */
export function __resetStartupPolicyForTesting() {
  snapshot = { status: null, loaded: false, claimed: null }
  inFlight = null
  listeners.clear()
}

export interface StartupPolicyState {
  status: StartupStatus | null
  /** The decision this start's plugin boot acted on; `null` until it claims one. */
  claimed: StartupDecision | null
  /** Whether this host keeps a startup policy (the desktop). */
  available: boolean
  /** Apply a request against the revision shown. Resolves whether it applied. */
  apply(request: StartupPolicyRequest): Promise<boolean>
  /** Move an untrusted policy aside. Resolves whether it moved. */
  reset(): Promise<boolean>
  pending: boolean
  /** The last refused change, as the native side reported it. */
  error: string | null
}

export function useStartupPolicy(): StartupPolicyState {
  const current = useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => snapshot
  )
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!current.loaded) void refreshStartupPolicy()
  }, [current.loaded])

  const run = useCallback(async (change: () => Promise<unknown>) => {
    setPending(true)
    setError(null)
    try {
      await change()
      return true
    } catch (cause) {
      setError(String(cause))
      return false
    } finally {
      await refreshStartupPolicy()
      setPending(false)
    }
  }, [])

  const apply = useCallback(
    (request: StartupPolicyRequest) =>
      run(() => applyStartupPolicy(request, current.status?.policy?.revision)),
    [run, current.status]
  )
  const reset = useCallback(() => run(() => resetStartupPolicy()), [run])

  return {
    status: current.status,
    claimed: current.claimed,
    available: current.status !== null,
    apply,
    reset,
    pending,
    error,
  }
}
