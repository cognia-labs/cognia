/**
 * Unified cross-shell network status & snapshot primitives (N9).
 *
 * Replaces 27+ ad-hoc `navigator.onLine` checks with a single foundation-layer
 * source of truth combining:
 *   - `@capacitor/network` (mobile Wi-Fi / cellular / none) + web events
 *   - Network Information API (`navigator.connection` `saveData` / `type` /
 *     `effectiveType`) for metered-connection hints
 *   - Native Tauri `readNetworkCounters()` (physical NICs, LAN IPs, active
 *     TUN/VPN tunnels, DNS servers, and OS system proxy)
 *   - Verified reachability state (`online-verified` | `online-degraded` |
 *     `offline` | `unknown`) so a "LAN up, internet/proxy broken" false-online
 *     condition is explicitly represented.
 */

import {
  getStatus as getCapacitorNetworkStatus,
  type ConnectionType,
  type NetworkStatus,
} from "@/lib/capacitor/network"
import {
  readNetworkCounters,
  type ActiveTunnel,
  type InterfaceCounters,
} from "@/lib/network/net-meter"
import { isTauri } from "@/lib/platform/detect"
import type { SystemProxySnapshot } from "@/types/network/proxy"

export type NetworkReachabilityState = "online-verified" | "online-degraded" | "offline" | "unknown"

export interface NetworkInformationHint {
  saveData?: boolean
  effectiveType?: string
  type?: string
}

const METERED_TYPES = new Set(["cellular", "wimax"])
const SLOW_EFFECTIVE_TYPES = new Set(["slow-2g", "2g"])

/**
 * Canonical synchronous online check (N9).
 *
 * Safe in Node 26 (where `globalThis.navigator` exists without `onLine`) and
 * SSR: only treats `false` as offline.
 */
export function isBrowserOnline(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.onLine === "boolean"
    ? navigator.onLine
    : true
}

/** Canonical synchronous offline predicate (inverse of `isBrowserOnline`). */
export function isBrowserOffline(): boolean {
  return !isBrowserOnline()
}

/** Read the Chromium Network Information API subset when exposed by the shell. */
export function readNetworkInformationHint(): NetworkInformationHint | null {
  if (typeof navigator === "undefined") return null
  const nav = navigator as Navigator & {
    connection?: NetworkInformationHint
    mozConnection?: NetworkInformationHint
    webkitConnection?: NetworkInformationHint
  }
  return nav.connection ?? nav.mozConnection ?? nav.webkitConnection ?? null
}

/** Whether the current connection is metered (cellular/save-data/slow 2G). */
export function isConnectionMetered(
  connectionType?: ConnectionType,
  hint: NetworkInformationHint | null = readNetworkInformationHint()
): boolean {
  if (connectionType === "cellular") return true
  if (!hint) return false
  if (hint.saveData === true) return true
  if (typeof hint.type === "string" && METERED_TYPES.has(hint.type.toLowerCase())) return true
  if (
    typeof hint.effectiveType === "string" &&
    SLOW_EFFECTIVE_TYPES.has(hint.effectiveType.toLowerCase())
  ) {
    return true
  }
  return false
}

export interface NetworkSnapshotV1 {
  schemaVersion: 1
  capturedAt: number
  connected: boolean
  reachability: NetworkReachabilityState
  connectionType: ConnectionType
  effectiveType?: string
  metered: boolean
  saveData: boolean
  interfaces: InterfaceCounters[]
  activeTunnels: ActiveTunnel[]
  /** `null` where the platform does not say; absent where nothing was asked. */
  dnsServers?: string[] | null
  systemProxy: SystemProxySnapshot | null
}

/** Derive 3-state reachability from shell link flag + optional latest probe. */
export function resolveReachability(
  connected: boolean,
  probeOk?: boolean | null
): NetworkReachabilityState {
  if (!connected) return "offline"
  if (probeOk === true) return "online-verified"
  if (probeOk === false) return "online-degraded"
  return "unknown"
}

export interface GatherNetworkSnapshotOptions {
  /** Latest connectivity probe outcome when known (true = verified, false = degraded). */
  probeOk?: boolean | null
  /** Test seam for `@capacitor/network` status reader. */
  statusReader?: () => Promise<NetworkStatus>
  /** Test seam for Tauri `readNetworkCounters`. */
  countersReader?: () => Promise<{
    interfaces: InterfaceCounters[]
    activeTunnels?: ActiveTunnel[]
    primaryInterface?: string
    dnsServers?: string[]
    systemProxy?: SystemProxySnapshot | null
  } | null>
}

async function defaultStatusReader(): Promise<NetworkStatus> {
  const outcome = await getCapacitorNetworkStatus()
  if (outcome.kind === "ok" || outcome.kind === "fallback") return outcome.status
  const connected = isBrowserOnline()
  return { connected, connectionType: connected ? "unknown" : "none" }
}

async function defaultCountersReader() {
  if (!isTauri()) return null
  try {
    return await readNetworkCounters()
  } catch {
    return null
  }
}

/** Gather a unified point-in-time `NetworkSnapshotV1` across any shell. */
export async function gatherNetworkSnapshot(
  options: GatherNetworkSnapshotOptions = {}
): Promise<NetworkSnapshotV1> {
  const [status, counters] = await Promise.all([
    (options.statusReader ?? defaultStatusReader)(),
    (options.countersReader ?? defaultCountersReader)(),
  ])
  const hint = readNetworkInformationHint()
  // Only the interface in use says what the connection is; an idle Wi-Fi card
  // beside a wired link, or a tunnel over either, does not.
  const primary = counters?.interfaces.find((iface) => iface.name === counters.primaryInterface)
  const inferredType: ConnectionType =
    status.connectionType !== "unknown" || !status.connected
      ? status.connectionType
      : primary?.kind === "wifi" || primary?.kind === "cellular"
        ? primary.kind
        : "unknown"

  return {
    schemaVersion: 1,
    capturedAt: Date.now(),
    connected: status.connected,
    reachability: resolveReachability(status.connected, options.probeOk),
    connectionType: inferredType,
    effectiveType: typeof hint?.effectiveType === "string" ? hint.effectiveType : undefined,
    metered: isConnectionMetered(inferredType, hint),
    saveData: hint?.saveData === true,
    interfaces: counters?.interfaces ?? [],
    activeTunnels: counters?.activeTunnels ?? [],
    ...(counters ? { dnsServers: counters.dnsServers ?? null } : {}),
    systemProxy: counters?.systemProxy ?? null,
  }
}
