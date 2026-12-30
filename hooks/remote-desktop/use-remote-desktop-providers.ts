import { useEffect, useMemo, useState, useSyncExternalStore } from "react"

import {
  getSettledRuntimeTargetRevision,
  subscribeRuntimeTargetTransitions,
} from "@/lib/runtime/runtime-target-lifecycle"
import { ensureBootCapability } from "@/lib/boot/capabilities"

import {
  listRemoteDesktopProviders,
  subscribeRemoteDesktopProviders,
} from "@/lib/remote-desktop/provider-registry"

/** Live list of registered remote desktop providers (ADR-0234 §3). */
export function useRemoteDesktopProviders(active = true) {
  const targetRevision = useSyncExternalStore(
    subscribeRuntimeTargetTransitions,
    getSettledRuntimeTargetRevision,
    () => 0
  )
  const request = useMemo(
    () => (active && targetRevision !== null ? { targetRevision } : null),
    [active, targetRevision]
  )
  const [result, setResult] = useState<{
    request: { targetRevision: number }
    failed: boolean
  } | null>(null)
  const providers = useSyncExternalStore(
    subscribeRemoteDesktopProviders,
    listRemoteDesktopProviders,
    listRemoteDesktopProviders
  )

  useEffect(() => {
    if (!request) return
    let mounted = true
    const current = () => mounted && getSettledRuntimeTargetRevision() === request.targetRevision
    let release: (() => void) | undefined
    async function activate() {
      await ensureBootCapability("plugin-runtime")
      if (!current()) return
      const { getPluginManager } = await import("@/lib/plugin/core/manager")
      if (!current()) return
      const manager = getPluginManager()
      release = manager.retainActivationViews("onView:remote-desktop")
      await manager.handleActivationEvent("onView:remote-desktop")
    }
    const finish = (failed: boolean) => {
      if (current()) setResult({ request, failed })
    }
    void activate().then(
      () => finish(false),
      () => finish(true)
    )
    return () => {
      mounted = false
      release?.()
    }
  }, [request])

  return {
    providers,
    loading: active && result?.request !== request,
    failed: result?.request === request && result.failed,
  }
}
