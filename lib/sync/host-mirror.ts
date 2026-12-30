import { loggers } from "@cognia/logging"
import type { PlaneHealthSource } from "@/lib/companion/host-link"
import type { Transport } from "@/lib/tauri/transport-types"
import { remoteEventResyncCoordinator } from "@/lib/tauri/resync-coordinator"
import {
  installBehindTableRetry,
  installEventDrivenSync,
  installForegroundSync,
  installNetworkSync,
  installWorkflowRunStatusSync,
  recoverMirror,
} from "./companion-sync"
import { installHostStateSyncForTarget, type InstalledHostStateSync } from "./host-state-service"

export interface HostMirrorScope {
  accountId: string
  runtimeTargetId: string
}

/** Owns one uninterrupted grant to a Host namespace, across link retries. */
export function openHostMirror(
  transport: Transport,
  planes: PlaneHealthSource,
  scope?: HostMirrorScope
) {
  const controller = new AbortController()
  const { signal } = controller
  const cleanup: Array<() => void> = []
  let hostState: InstalledHostStateSync | undefined
  let listening = false
  let background: Promise<void> | undefined

  const refresh = async () => {
    if (signal.aborted) return
    if (scope) {
      if (hostState) {
        await hostState.resync()
      } else {
        const installed = await installHostStateSyncForTarget({ transport, ...scope, signal })
        if (signal.aborted) {
          installed.stop()
          return
        }
        hostState = installed
        cleanup.push(() => installed.stop())
        cleanup.push(
          remoteEventResyncCoordinator.register("host-state", () => installed.resync(), {
            owner: transport,
          })
        )
      }
    }
    if (listening || signal.aborted) return
    // Subscribe before the first table read. Otherwise a stream invalidation
    // can advance the cursor without reaching the mirror.
    cleanup.push(
      remoteEventResyncCoordinator.register("*", () => recoverMirror({ signal }), {
        owner: transport,
      })
    )
    cleanup.push(installEventDrivenSync({ signal }))
    cleanup.push(installWorkflowRunStatusSync({ signal }))
    cleanup.push(
      installBehindTableRetry({ signal, canPull: () => planes.getPlaneHealth().rpc === "ready" })
    )
    listening = true
  }

  const installBackground = async () => {
    cleanup.push(installForegroundSync({ signal }))
    const stop = await installNetworkSync({ signal })
    if (signal.aborted) stop()
    else cleanup.push(stop)
  }

  return {
    signal,
    matches: (next?: HostMirrorScope) =>
      scope?.accountId === next?.accountId && scope?.runtimeTargetId === next?.runtimeTargetId,
    refresh,
    startBackground: () => (background ??= installBackground()),
    stop() {
      controller.abort()
      for (const remove of cleanup.splice(0)) {
        try {
          remove()
        } catch (error) {
          loggers.sync.warn("Host mirror subscription cleanup failed", { error })
        }
      }
    },
  }
}
