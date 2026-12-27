import { subscribe as subscribeCapacitorNetwork } from "@/lib/capacitor/network"

/** Renderer-local signal emitted only after Rust atomically applies proxy policy. */
export const NETWORK_PROXY_APPLIED_EVENT = "cognia:network-proxy-applied"

/** Emitted when Rust refused a policy, which blocks every new request. */
export const NETWORK_PROXY_REFUSED_EVENT = "cognia:network-proxy-refused"

export function notifyNetworkProxyApplied(): void {
  notify(NETWORK_PROXY_APPLIED_EVENT)
}

export function notifyNetworkProxyRefused(): void {
  notify(NETWORK_PROXY_REFUSED_EVENT)
}

function notify(name: string): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(name))
}

/** Told when the native side has another policy, or none it accepts. */
export function onProxyPolicyChange(listener: () => void): () => void {
  window.addEventListener(NETWORK_PROXY_APPLIED_EVENT, listener)
  window.addEventListener(NETWORK_PROXY_REFUSED_EVENT, listener)
  return () => {
    window.removeEventListener(NETWORK_PROXY_APPLIED_EVENT, listener)
    window.removeEventListener(NETWORK_PROXY_REFUSED_EVENT, listener)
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
  const stopPolicy = onProxyPolicyChange(run)
  void subscribeCapacitorNetwork(run).then((stop) => {
    if (active) stopTransitions = stop
    else stop()
  })
  return () => {
    active = false
    stopTransitions?.()
    stopPolicy()
  }
}
