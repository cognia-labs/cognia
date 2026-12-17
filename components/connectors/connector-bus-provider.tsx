"use client"

/**
 * React lifecycle host for the shared IM connector runtime bootstrap.
 *
 * The full boot sequence (scheduler executors, WebSocket cleanup, adapter boot
 * loop, PII-gated inbound route handler, outbound runner, and periodic sweeps)
 * lives in `lib/connectors/bootstrap/install-connector-runtime.ts` so the
 * headless Node backend runs the exact same bootstrap (ADR-0059); this component
 * binds that installer to the React lifecycle.
 *
 * Runtime ownership rules:
 * - No-op in web mode (the installer defaults to gating on `isTauri()`).
 * - Deferred while connected to a remote Cognia host (`isRemoteHostActive()`,
 *   ADR-0082): the remote host owns the connector runtime, so running a second
 *   copy locally would cause duplicate inbound events and duplicate replies.
 *   Local connectors shut down when remote routing activates and resume when
 *   routing returns to local.
 * - Lease loss recovery (ADR-0131): if another local process (such as a headless
 *   backend) claims the runtime lease, the installer tears down automatically.
 *   This provider retries on a bounded backoff (`RUNTIME_RECLAIM_BACKOFF_MS`) so
 *   the desktop reclaims ownership once the peer releases the lease and resumes
 *   in-flight durable inbound jobs.
 */

import { useEffect } from "react"
import { installConnectorRuntime } from "@/lib/connectors/bootstrap/install-connector-runtime"
import { isRemoteHostActive, subscribeActiveRemoteTransport } from "@/lib/tauri/transport-routing"

/**
 * Backoff schedule (in ms) between lease reclaim attempts after losing runtime
 * ownership. Starts fast for brief peer handoffs and caps at 5 minutes so a
 * deployment intentionally owned by a headless backend is not hammered.
 */
export const RUNTIME_RECLAIM_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000] as const

export interface ConnectorBusProviderProps {
  children?: React.ReactNode
  /** Injectable runtime installer override for tests (defaults to `installConnectorRuntime`). */
  install?: typeof installConnectorRuntime
  /** Injectable retry timer override for tests (defaults to `setTimeout`). */
  scheduleRetry?: (run: () => void, delayMs: number) => () => void
}

const defaultScheduleRetry = (run: () => void, delayMs: number): (() => void) => {
  const handle = setTimeout(run, delayMs)
  return () => clearTimeout(handle)
}

export function ConnectorBusProvider({
  children,
  install = installConnectorRuntime,
  scheduleRetry = defaultScheduleRetry,
}: ConnectorBusProviderProps) {
  useEffect(() => {
    let dispose: (() => void) | undefined
    let cancelRetry: (() => void) | undefined
    let attempt = 0
    let unmounted = false
    let generation = 0

    const clearRetry = () => {
      cancelRetry?.()
      cancelRetry = undefined
    }

    /**
     * The installer released the runtime because a peer took the lease. Arm a
     * backoff and try again — but only while routing is still local, since an
     * activated remote host means we are *meant* to have no runtime.
     */
    const onRuntimeReleased = (installedGeneration: number) => {
      if (unmounted || isRemoteHostActive() || installedGeneration !== generation) return
      dispose = undefined
      clearRetry()
      const delay =
        RUNTIME_RECLAIM_BACKOFF_MS[Math.min(attempt, RUNTIME_RECLAIM_BACKOFF_MS.length - 1)]
      attempt += 1
      cancelRetry = scheduleRetry(() => {
        if (installedGeneration !== generation) return
        cancelRetry = undefined
        if (unmounted || isRemoteHostActive()) return
        boot()
      }, delay)
    }

    const boot = () => {
      // `installConnectorRuntime` is safe to call when another context already
      // owns the lock — it simply does not boot a second runtime.
      if (dispose) return
      const installedGeneration = ++generation
      const notifyReleased = () => onRuntimeReleased(installedGeneration)
      dispose = install({ onRuntimeReleased: notifyReleased, onRuntimeBusy: notifyReleased })
    }

    // Own the local runtime only while routing locally; defer to the remote
    // brain otherwise. Re-evaluated on every active-host switch.
    const sync = () => {
      if (isRemoteHostActive()) {
        generation += 1
        clearRetry()
        dispose?.()
        dispose = undefined
      } else {
        // Routing came back to local — start the backoff ladder fresh so a
        // later lease loss retries promptly rather than at five minutes.
        attempt = 0
        boot()
      }
    }
    sync()
    const unsubscribe = subscribeActiveRemoteTransport(sync)
    return () => {
      unmounted = true
      unsubscribe()
      clearRetry()
      dispose?.()
    }
  }, [install, scheduleRetry])

  return <>{children}</>
}
