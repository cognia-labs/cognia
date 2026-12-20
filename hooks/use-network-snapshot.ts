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
  subscribeNetworkTransitions,
  type NetworkSnapshotV1,
} from "@/lib/network/network-snapshot"
import { NETWORK_PROXY_APPLIED_EVENT } from "@/lib/network/proxy-events"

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
    dnsServers: [],
    systemProxy: null,
  }
}

export function useNetworkSnapshot(options?: {
  probeOk?: boolean | null
  loader?: () => Promise<NetworkSnapshotV1>
}): UseNetworkSnapshotResult {
  const probeOk = options?.probeOk
  const loaderRef = useRef(options?.loader)
  const mountedRef = useRef(true)

  const [loading, setLoading] = useState(true)
  const [snapshot, setSnapshot] = useState<NetworkSnapshotV1>(initialSnapshot)

  useEffect(() => {
    loaderRef.current = options?.loader
  }, [options?.loader])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(async () => {
    try {
      const next = loaderRef.current
        ? await loaderRef.current()
        : await gatherNetworkSnapshot({ probeOk })
      if (mountedRef.current) setSnapshot(next)
    } catch {
      /* retain previous snapshot */
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [probeOk])

  useEffect(() => {
    let cancelled = false
    let unsub: (() => void) | null = null

    const run = async () => {
      try {
        const next = loaderRef.current
          ? await loaderRef.current()
          : await gatherNetworkSnapshot({ probeOk })
        if (!cancelled) {
          setSnapshot(next)
          setLoading(false)
        }
      } catch {
        if (!cancelled) setLoading(false)
      }
    }

    void run()

    void subscribeNetworkTransitions(() => {
      if (!cancelled) void run()
    }).then((fn) => {
      if (cancelled) {
        try {
          fn()
        } catch {
          /* ignore */
        }
      } else {
        unsub = fn
      }
    })

    const onProxyApplied = () => {
      if (!cancelled) void run()
    }
    if (typeof window !== "undefined") {
      window.addEventListener(NETWORK_PROXY_APPLIED_EVENT, onProxyApplied)
    }

    return () => {
      cancelled = true
      try {
        unsub?.()
      } catch {
        /* ignore */
      }
      if (typeof window !== "undefined") {
        window.removeEventListener(NETWORK_PROXY_APPLIED_EVENT, onProxyApplied)
      }
    }
  }, [probeOk])

  return { loading, snapshot, refresh }
}
