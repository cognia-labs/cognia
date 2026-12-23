"use client"

/**
 * Reactive hook over `NetworkSnapshotV1` (N9).
 *
 * Subscribes to `@capacitor/network` / `window` online-offline transitions and
 * refreshes native interface / tunnel / DNS / system-proxy metadata on mount,
 * proxy-apply events, and manual refresh calls. `loader` is held in a ref so
 * inline functions never cause subscription churn.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import {
  gatherNetworkSnapshot,
  isBrowserOnline,
  type NetworkSnapshotV1,
} from "@/lib/network/network-snapshot"
import { onNetworkPathChange } from "@/lib/network/proxy-events"

export interface UseNetworkSnapshotResult {
  loading: boolean
  snapshot: NetworkSnapshotV1
  refresh: () => Promise<void>
}

function initialSnapshot(): NetworkSnapshotV1 {
  const connected = isBrowserOnline()
  return {
    schemaVersion: 1,
    capturedAt: 0,
    connected,
    reachability: connected ? "unknown" : "offline",
    connectionType: connected ? "unknown" : "none",
    metered: false,
    saveData: false,
    interfaces: [],
    activeTunnels: [],
    systemProxy: null,
  }
}

export function useNetworkSnapshot(options?: {
  probeOk?: boolean | null
  loader?: () => Promise<NetworkSnapshotV1>
}): UseNetworkSnapshotResult {
  const probeOk = options?.probeOk
  const loaderRef = useRef(options?.loader)
  /** The newest read. An older one that ends later describes an earlier network. */
  const newest = useRef(0)

  const [loading, setLoading] = useState(true)
  const [snapshot, setSnapshot] = useState<NetworkSnapshotV1>(initialSnapshot)

  useEffect(() => {
    loaderRef.current = options?.loader
  }, [options?.loader])

  const refresh = useCallback(async () => {
    const own = ++newest.current
    const next = await (loaderRef.current ?? (() => gatherNetworkSnapshot({ probeOk })))().catch(
      () => null
    )
    if (own !== newest.current) return
    // A failed read keeps the previous snapshot.
    if (next) setSnapshot(next)
    setLoading(false)
  }, [probeOk])

  useEffect(() => {
    void refresh()
    const stop = onNetworkPathChange(() => void refresh())
    return () => {
      stop()
      newest.current += 1
    }
  }, [refresh])

  return { loading, snapshot, refresh }
}
