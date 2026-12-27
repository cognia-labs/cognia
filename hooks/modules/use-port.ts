// React reader for a capability port (`lib/modules/ports.ts`, ADR-0250 §14):
// the port's implementation once it has loaded, `null` when no active module
// provides it, and `undefined` while it is still loading. Mounting the hook
// starts the load.

"use client"

import { useEffect, useState, useSyncExternalStore } from "react"
import { loggers } from "@cognia/logging"
import { loadPort, readPort, subscribePorts, type PortId, type PortMap } from "@/lib/modules/ports"

export interface PortState<K extends PortId> {
  port: PortMap[K] | null | undefined
  /** Why the load failed, while the port is still missing; `null` otherwise. */
  error: unknown
}

/** `usePort` for a surface that says why a capability is missing. */
export function usePortState<K extends PortId>(id: K): PortState<K> {
  const port = useSyncExternalStore(
    subscribePorts,
    () => readPort(id),
    () => undefined
  )
  const [failure, setFailure] = useState<{ id: PortId; error: unknown } | null>(null)
  useEffect(() => {
    if (readPort(id) !== undefined) return
    let mounted = true
    loadPort(id).catch((error: unknown) => {
      loggers.app.warn("port failed to load", {
        port: id,
        err: error instanceof Error ? error.message : String(error),
      })
      if (mounted) setFailure({ id, error })
    })
    return () => {
      mounted = false
    }
  }, [id])
  return { port, error: port === undefined && failure?.id === id ? failure.error : null }
}

export function usePort<K extends PortId>(id: K): PortMap[K] | null | undefined {
  return usePortState(id).port
}
