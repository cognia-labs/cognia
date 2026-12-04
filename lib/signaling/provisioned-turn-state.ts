"use client"

/**
 * Latest short-lived TURN credentials minted by the host provisioner.
 *
 * The provider configuration and its long-lived secret remain host-only.
 * Desktop sync reads this snapshot and mirrors only the resulting ephemeral
 * ICE servers to paired clients, along with their expiry timestamp so stale
 * credentials are dropped once expired (F26).
 */
export interface ProvisionedTurnSnapshot {
  servers: RTCIceServer[]
  updatedAt: number
  /** Unix ms when these ephemeral credentials expire, or `null` when absent. */
  expiresAt: number | null
  /** True when the last provisioned batch has passed `expiresAt`. */
  expired: boolean
}

let snapshot: ProvisionedTurnSnapshot = {
  servers: [],
  updatedAt: 0,
  expiresAt: null,
  expired: false,
}

function cloneServers(servers: readonly RTCIceServer[]): RTCIceServer[] {
  return servers.map((server) => ({
    ...server,
    urls: Array.isArray(server.urls) ? [...server.urls] : server.urls,
  }))
}

export function publishProvisionedTurnServers(
  servers: readonly RTCIceServer[],
  now = Date.now(),
  expiresAt: number | null = null,
  expired = false
): void {
  snapshot = {
    servers: cloneServers(servers),
    updatedAt: Math.max(snapshot.updatedAt + 1, now),
    expiresAt: servers.length > 0 ? expiresAt : null,
    expired,
  }
}

export function getProvisionedTurnSnapshot(now = Date.now()): ProvisionedTurnSnapshot {
  if (snapshot.expiresAt !== null && now >= snapshot.expiresAt) {
    return {
      servers: [],
      updatedAt: Math.max(snapshot.updatedAt, snapshot.expiresAt),
      expiresAt: snapshot.expiresAt,
      expired: true,
    }
  }
  return {
    servers: cloneServers(snapshot.servers),
    updatedAt: snapshot.updatedAt,
    expiresAt: snapshot.expiresAt,
    expired: snapshot.expired,
  }
}

export function resetProvisionedTurnServersForTests(): void {
  snapshot = { servers: [], updatedAt: 0, expiresAt: null, expired: false }
}
