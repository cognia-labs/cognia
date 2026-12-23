import { subscribe as subscribeCapacitorNetwork } from "@/lib/capacitor/network"

/** Renderer-local signal emitted only after Rust atomically applies proxy policy. */
export const NETWORK_PROXY_APPLIED_EVENT = "cognia:network-proxy-applied"

export function notifyNetworkProxyApplied(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(NETWORK_PROXY_APPLIED_EVENT))
  }
}

/**
 * Told when requests start to take another path: this device's connection
 * changed (Capacitor and web), or the proxy policy did. What was measured
 * before describes the old path.
 */
export function onNetworkPathChange(listener: () => void): () => void {
  let active = true
  let stopTransitions: (() => void) | undefined
  const run = () => {
    if (active) listener()
  }
  window.addEventListener(NETWORK_PROXY_APPLIED_EVENT, run)
  void subscribeCapacitorNetwork(run).then((stop) => {
    if (active) stopTransitions = stop
    else stop()
  })
  return () => {
    active = false
    stopTransitions?.()
    window.removeEventListener(NETWORK_PROXY_APPLIED_EVENT, run)
  }
}
