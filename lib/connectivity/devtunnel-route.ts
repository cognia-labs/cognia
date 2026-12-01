"use client"

/**
 * Host Dev Tunnel route management (ADR-0235 §4–§5 / D1.5).
 *
 * Publishes or clears a Host's fallback public-CA tunnel origin
 * (`https://<tunnelId>-<port>.<cluster>.devtunnels.ms`) via owner-gated
 * `host.admin` RPCs (`companion_tunnel_route_{get,set,clear}`), which persist
 * into `tunnel-ingress.json` and feed `companion_endpoints.tunnelBaseUrl`.
 */

import { openRemoteHostTarget, type RemoteHostTargetDeps } from "@/lib/remote-host/target-transport"

export const DEFAULT_TUNNEL_INGRESS_PORT = 27896

export interface HostTunnelRouteConfig {
  enabled: boolean
  port: number
  publishedUrl?: string | null
}

export interface DevTunnelBinding {
  provider: "github" | "microsoft"
  accountRef: string
  clusterId: string
  tunnelId: string
  label?: string
  ingressPort: number
}

/** Construct a validated `https://<tunnelId>-<port>.<cluster>.devtunnels.ms` URL. */
export function buildDevTunnelPortUrl(
  tunnelId: string,
  clusterId: string,
  port: number = DEFAULT_TUNNEL_INGRESS_PORT
): string {
  const tid = tunnelId.trim()
  const cid = clusterId.trim().toLowerCase()
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$/.test(tid)) {
    throw new Error("Invalid Dev Tunnel id")
  }
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(cid)) {
    throw new Error("Invalid Dev Tunnel cluster id")
  }
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("Invalid Dev Tunnel port")
  }
  return `https://${tid}-${port}.${cid}.devtunnels.ms`
}

export function isDevTunnelUrl(raw: string | null | undefined): boolean {
  if (!raw) return false
  try {
    const parsed = new URL(raw.trim())
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase().endsWith(".devtunnels.ms") &&
      !parsed.username &&
      !parsed.password
    )
  } catch {
    return false
  }
}

export async function getHostTunnelRoute(
  hostRef: string,
  deps?: RemoteHostTargetDeps
): Promise<HostTunnelRouteConfig> {
  const target = await openRemoteHostTarget(hostRef, deps)
  try {
    return await target.transport.call<HostTunnelRouteConfig>("companion_tunnel_route_get", {})
  } finally {
    target.close()
  }
}

export async function setHostTunnelRoute(
  hostRef: string,
  input: { publishedUrl: string; enableIngress?: boolean; port?: number },
  deps?: RemoteHostTargetDeps
): Promise<HostTunnelRouteConfig> {
  const target = await openRemoteHostTarget(hostRef, deps)
  try {
    return await target.transport.call<HostTunnelRouteConfig>("companion_tunnel_route_set", {
      publishedUrl: input.publishedUrl,
      ...(input.enableIngress !== undefined ? { enableIngress: input.enableIngress } : {}),
      ...(input.port !== undefined ? { port: input.port } : {}),
    })
  } finally {
    target.close()
  }
}

export async function clearHostTunnelRoute(
  hostRef: string,
  deps?: RemoteHostTargetDeps
): Promise<HostTunnelRouteConfig> {
  const target = await openRemoteHostTarget(hostRef, deps)
  try {
    return await target.transport.call<HostTunnelRouteConfig>("companion_tunnel_route_clear", {})
  } finally {
    target.close()
  }
}
