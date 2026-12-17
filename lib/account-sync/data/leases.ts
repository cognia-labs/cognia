/**
 * Multi-host execution leases for Account Sync (tiered fail-closed policy).
 *
 * Ensures shared resources with external side effects (IM connectors, bots,
 * OAuth token refreshes, compaction, unpinned shared schedules) run on at most
 * one active host at a time, while allowing device-pinned or single-host tasks
 * to remain available during transient network outages.
 *
 * Resource identifiers are HMAC-hashed with a space-scoped subkey derived from
 * the current key-rotation epoch before crossing the wire so the sync service
 * never sees concrete bot, connector, or task names.
 */

import { hkdf, hmacSha256, toBase64Url, utf8, type FoldedRegistry } from "@cognia/sync-protocol"

import type { DeviceKeys } from "@/lib/account-sync/crypto"
import { SyncApiError, type SyncApi } from "@/lib/account-sync/sync-api"

export const LEASE_TTL_MS = 30_000
export const LEASE_RENEW_INTERVAL_MS = 10_000

export type LeasePolicyKind = "strict" | "local-resilient"

export type LeaseResourceKind =
  | "connector"
  | "bot"
  | "oauth_refresh"
  | "compaction"
  | "schedule:shared"
  | "schedule:local"
  | "conversation:local"

export type LeaseLossReason = "lease_lost" | "expired" | "offline" | "competing_host" | "released"

export interface LeasePolicyInput {
  kind: LeaseResourceKind
  selfDeviceId: string
  pinnedDeviceId?: string
  registry: FoldedRegistry
}

const STRICT_RESOURCE_KINDS: ReadonlySet<LeaseResourceKind> = new Set([
  "connector",
  "bot",
  "oauth_refresh",
  "compaction",
  "schedule:shared",
])

/**
 * True when the verified device registry contains no OTHER active writable
 * host (desktop / headless). Web and mobile devices do not compete for
 * background host leases.
 */
export function hasNoCompetingWritableHost(
  registry: FoldedRegistry,
  selfDeviceId: string
): boolean {
  for (const device of Object.values(registry.state.devices)) {
    if (device.deviceId === selfDeviceId) continue
    if (device.status !== "active") continue
    if (device.platform === "desktop" || (device.platform as string) === "headless") {
      return false
    }
  }
  return true
}

/**
 * Q7 Tiered Fail-Closed classification:
 * - External side-effect & shared resources (`connector`, `bot`, `oauth_refresh`,
 *   `compaction`, `schedule:shared`) are ALWAYS `strict` fail-closed.
 * - Local scheduled tasks & local conversations are `local-resilient` ONLY when
 *   explicitly pinned to this device or when no competing writable host exists.
 */
export function classifyLeasePolicy(input: LeasePolicyInput): LeasePolicyKind {
  if (STRICT_RESOURCE_KINDS.has(input.kind)) return "strict"
  if (input.pinnedDeviceId === input.selfDeviceId) return "local-resilient"
  if (hasNoCompetingWritableHost(input.registry, input.selfDeviceId)) return "local-resilient"
  return "strict"
}

/**
 * Derive an opaque, privacy-preserving `resourceHash` so the sync Durable
 * Object arbitrates leases without seeing human-readable resource names.
 */
export async function hashLeaseResource(
  epochKey: Uint8Array,
  spaceId: string,
  kind: LeaseResourceKind,
  resourceId: string
): Promise<string> {
  const leaseKey = await hkdf(epochKey, utf8(spaceId), utf8("cognia-lease-v1"), 32)
  const digest = await hmacSha256(leaseKey, utf8(`${kind}:${resourceId}`))
  return toBase64Url(digest)
}

export interface ExecutionLeaseRequest {
  kind: LeaseResourceKind
  resourceId: string
  pinnedDeviceId?: string
  onLost?: (reason: LeaseLossReason) => void
}

export type ExecutionLeaseAcquisition =
  | {
      acquired: true
      mode: "server" | "local-fallback"
      generation: number
      expiresAt: number | null
      release: () => Promise<void>
    }
  | {
      acquired: false
      reason: "lease_held" | "offline" | "unsupported" | "error"
      holderDeviceId?: string
      expiresAt?: number
    }

export interface ExecutionLeaseManagerDeps {
  api: SyncApi
  device: DeviceKeys
  spaceId: string
  getRegistry: () => FoldedRegistry
  getEpochKey: () => Uint8Array
  now?: () => number
  ttlMs?: number
  renewIntervalMs?: number
}

interface ActiveLeaseEntry {
  key: string
  kind: LeaseResourceKind
  resourceId: string
  resourceHash: string
  pinnedDeviceId?: string
  mode: "server" | "local-fallback"
  generation: number
  expiresAt: number | null
  timer: ReturnType<typeof setInterval> | null
  onLost?: (reason: LeaseLossReason) => void
  released: boolean
}

export interface ExecutionLeaseManager {
  acquire(request: ExecutionLeaseRequest): Promise<ExecutionLeaseAcquisition>
  isHeld(kind: LeaseResourceKind, resourceId: string): boolean
  modeOf(kind: LeaseResourceKind, resourceId: string): "server" | "local-fallback" | null
  onRegistryUpdated(registry: FoldedRegistry): void
  release(kind: LeaseResourceKind, resourceId: string): Promise<void>
  stopAll(): Promise<void>
}

function isTransientNetworkError(error: unknown): boolean {
  return error instanceof SyncApiError && (error.code === "network" || error.code === "server")
}

function isUnsupportedEndpointError(error: unknown): boolean {
  return error instanceof SyncApiError && (error.status === 404 || error.status === 501)
}

export function createExecutionLeaseManager(
  deps: ExecutionLeaseManagerDeps
): ExecutionLeaseManager {
  const now = deps.now ?? Date.now
  const ttlMs = deps.ttlMs ?? LEASE_TTL_MS
  const renewIntervalMs = deps.renewIntervalMs ?? LEASE_RENEW_INTERVAL_MS
  const active = new Map<string, ActiveLeaseEntry>()

  const keyOf = (kind: LeaseResourceKind, resourceId: string) => `${kind}:${resourceId}`

  const revokeEntry = (entry: ActiveLeaseEntry, reason: LeaseLossReason): void => {
    if (entry.released) return
    entry.released = true
    if (entry.timer) clearInterval(entry.timer)
    entry.timer = null
    active.delete(entry.key)
    entry.onLost?.(reason)
  }

  const startHeartbeat = (entry: ActiveLeaseEntry): void => {
    if (entry.timer) clearInterval(entry.timer)
    entry.timer = setInterval(() => {
      void tickRenew(entry)
    }, renewIntervalMs)
  }

  const tickRenew = async (entry: ActiveLeaseEntry): Promise<void> => {
    if (entry.released) return
    const policy = classifyLeasePolicy({
      kind: entry.kind,
      selfDeviceId: deps.device.deviceId,
      pinnedDeviceId: entry.pinnedDeviceId,
      registry: deps.getRegistry(),
    })

    if (entry.mode === "local-fallback") {
      if (policy === "strict") {
        revokeEntry(entry, "competing_host")
        return
      }
      // Attempt to re-register online lease once connectivity returns.
      try {
        const result = await deps.api.acquireLease(deps.device, {
          resourceHash: entry.resourceHash,
          holderDeviceId: deps.device.deviceId,
          ttlMs,
          ...(entry.pinnedDeviceId ? { pinnedDeviceId: entry.pinnedDeviceId } : {}),
        })
        if (entry.released) return
        entry.mode = "server"
        entry.generation = result.generation
        entry.expiresAt = result.expiresAt
      } catch (error) {
        if (
          error instanceof SyncApiError &&
          (error.code === "lease_held" || error.code === "lease_lost")
        ) {
          revokeEntry(entry, "lease_lost")
        }
      }
      return
    }

    try {
      const renewed = await deps.api.renewLease(deps.device, {
        resourceHash: entry.resourceHash,
        holderDeviceId: deps.device.deviceId,
        generation: entry.generation,
        ttlMs,
      })
      if (entry.released) return
      entry.generation = renewed.generation
      entry.expiresAt = renewed.expiresAt
    } catch (error) {
      if (entry.released) return
      if (error instanceof SyncApiError && error.code === "lease_lost") {
        revokeEntry(entry, "lease_lost")
        return
      }
      const pastExpiry = entry.expiresAt !== null && now() >= entry.expiresAt
      if (pastExpiry) {
        if (policy === "local-resilient" && isTransientNetworkError(error)) {
          entry.mode = "local-fallback"
          entry.expiresAt = null
          return
        }
        revokeEntry(entry, isTransientNetworkError(error) ? "offline" : "expired")
      }
    }
  }

  const releaseEntry = async (entry: ActiveLeaseEntry): Promise<void> => {
    if (entry.released) return
    entry.released = true
    if (entry.timer) clearInterval(entry.timer)
    entry.timer = null
    active.delete(entry.key)
    if (entry.mode === "server") {
      await deps.api
        .releaseLease(deps.device, {
          resourceHash: entry.resourceHash,
          holderDeviceId: deps.device.deviceId,
          generation: entry.generation,
        })
        .catch(() => undefined)
    }
  }

  return {
    async acquire(request) {
      const key = keyOf(request.kind, request.resourceId)
      const existing = active.get(key)
      if (existing && !existing.released) {
        return {
          acquired: true,
          mode: existing.mode,
          generation: existing.generation,
          expiresAt: existing.expiresAt,
          release: () => releaseEntry(existing),
        }
      }
      const resourceHash = await hashLeaseResource(
        deps.getEpochKey(),
        deps.spaceId,
        request.kind,
        request.resourceId
      )
      const policy = classifyLeasePolicy({
        kind: request.kind,
        selfDeviceId: deps.device.deviceId,
        pinnedDeviceId: request.pinnedDeviceId,
        registry: deps.getRegistry(),
      })

      try {
        const result = await deps.api.acquireLease(deps.device, {
          resourceHash,
          holderDeviceId: deps.device.deviceId,
          ttlMs,
          ...(request.pinnedDeviceId ? { pinnedDeviceId: request.pinnedDeviceId } : {}),
        })
        const entry: ActiveLeaseEntry = {
          key,
          kind: request.kind,
          resourceId: request.resourceId,
          resourceHash,
          pinnedDeviceId: request.pinnedDeviceId,
          mode: "server",
          generation: result.generation,
          expiresAt: result.expiresAt,
          timer: null,
          onLost: request.onLost,
          released: false,
        }
        active.set(key, entry)
        startHeartbeat(entry)
        return {
          acquired: true,
          mode: "server",
          generation: result.generation,
          expiresAt: result.expiresAt,
          release: () => releaseEntry(entry),
        }
      } catch (error) {
        if (error instanceof SyncApiError && error.code === "lease_held") {
          return {
            acquired: false,
            reason: "lease_held",
            ...(typeof error.details.holderDeviceId === "string"
              ? { holderDeviceId: error.details.holderDeviceId }
              : {}),
            ...(typeof error.details.expiresAt === "number"
              ? { expiresAt: error.details.expiresAt }
              : {}),
          }
        }
        if (isUnsupportedEndpointError(error)) {
          if (policy === "local-resilient") {
            const entry: ActiveLeaseEntry = {
              key,
              kind: request.kind,
              resourceId: request.resourceId,
              resourceHash,
              pinnedDeviceId: request.pinnedDeviceId,
              mode: "local-fallback",
              generation: 0,
              expiresAt: null,
              timer: null,
              onLost: request.onLost,
              released: false,
            }
            active.set(key, entry)
            return {
              acquired: true,
              mode: "local-fallback",
              generation: 0,
              expiresAt: null,
              release: () => releaseEntry(entry),
            }
          }
          return { acquired: false, reason: "unsupported" }
        }
        if (isTransientNetworkError(error)) {
          if (policy === "local-resilient") {
            const entry: ActiveLeaseEntry = {
              key,
              kind: request.kind,
              resourceId: request.resourceId,
              resourceHash,
              pinnedDeviceId: request.pinnedDeviceId,
              mode: "local-fallback",
              generation: 0,
              expiresAt: null,
              timer: null,
              onLost: request.onLost,
              released: false,
            }
            active.set(key, entry)
            startHeartbeat(entry)
            return {
              acquired: true,
              mode: "local-fallback",
              generation: 0,
              expiresAt: null,
              release: () => releaseEntry(entry),
            }
          }
          return { acquired: false, reason: "offline" }
        }
        return { acquired: false, reason: "error" }
      }
    },

    isHeld(kind, resourceId) {
      const entry = active.get(keyOf(kind, resourceId))
      return Boolean(entry && !entry.released)
    },

    modeOf(kind, resourceId) {
      const entry = active.get(keyOf(kind, resourceId))
      return entry && !entry.released ? entry.mode : null
    },

    onRegistryUpdated(registry) {
      for (const entry of [...active.values()]) {
        if (entry.mode !== "local-fallback") continue
        const nextPolicy = classifyLeasePolicy({
          kind: entry.kind,
          selfDeviceId: deps.device.deviceId,
          pinnedDeviceId: entry.pinnedDeviceId,
          registry,
        })
        if (nextPolicy === "strict") {
          revokeEntry(entry, "competing_host")
        }
      }
    },

    async release(kind, resourceId) {
      const entry = active.get(keyOf(kind, resourceId))
      if (entry) await releaseEntry(entry)
    },

    async stopAll() {
      await Promise.all([...active.values()].map((entry) => releaseEntry(entry)))
    },
  }
}
