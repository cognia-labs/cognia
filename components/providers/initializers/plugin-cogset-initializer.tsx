"use client"

import { useEffect } from "react"
import { loggers } from "@cognia/logging"

import {
  getPluginRuntimeRevision,
  usePluginRuntimeRevision,
} from "@/hooks/plugins/use-plugin-runtime-revision"
import { registerRuntimeTargetCleanup } from "@/lib/runtime/runtime-target-lifecycle"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import { useAccountStore } from "@/stores/account/account-store"

/**
 * Starts cogsets on a host that owns its plugin runtime (ADR-0209).
 *
 * Waits for `plugin-runtime` to be ready, because the Default cogset is built
 * from what discovery left enabled, and a reconciliation needs the manager.
 * Then, per unlocked account: create the Default cogset once, keep the applied
 * cogset in step with manual toggles and settings edits, and follow the
 * effective cogset (workspace binding, global choice, session override).
 *
 * A mirrored client runs none of this: it has no runtime to reconcile, and its
 * cogset tables are the host's, synced down.
 */
export function PluginCogsetInitializer() {
  const revision = usePluginRuntimeRevision()
  const localAccountId = useAccountStore((state) => state.unlockedAccountId)

  useEffect(() => {
    if (revision === null || !localAccountId || isMirroredPluginClient()) return
    let cancelled = false
    const current = () =>
      !cancelled &&
      getPluginRuntimeRevision() === revision &&
      useAccountStore.getState().unlockedAccountId === localAccountId &&
      !isMirroredPluginClient()
    const assertCurrent = () => {
      if (!current()) throw new DOMException("Cogset owner changed", "AbortError")
    }
    const stops: Array<() => Promise<void>> = []
    const stopStarted = () =>
      stops
        .splice(0)
        .reverse()
        .map((stop) => stop())
    const starting = (async () => {
      try {
        const [
          { ensureDefaultCogsetOnHost },
          { startDefaultCogsetWriteThrough },
          { startDefaultCogsetFollower },
        ] = await Promise.all([
          import("@/lib/plugin/cogset/bootstrap-default"),
          import("@/lib/plugin/cogset/write-through"),
          import("@/lib/plugin/cogset/follower"),
        ])
        assertCurrent()
        await ensureDefaultCogsetOnHost(assertCurrent)
        assertCurrent()
        stops.push((await startDefaultCogsetWriteThrough(assertCurrent)).stop)
        assertCurrent()
        stops.push((await startDefaultCogsetFollower(assertCurrent)).stop)
        assertCurrent()
      } catch (error) {
        await Promise.all(stopStarted())
        if (current()) {
          loggers.plugin.warn("cogsets failed to start", {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    })()

    let draining: Promise<void> | undefined
    const unregister = registerRuntimeTargetCleanup(stop)
    function stop() {
      cancelled = true
      draining ??= Promise.all([starting, ...stopStarted()]).then(() => unregister())
      return draining
    }
    return () => {
      void stop()
    }
  }, [revision, localAccountId])

  return null
}

export default PluginCogsetInitializer
