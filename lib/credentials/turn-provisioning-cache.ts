"use client"

/**
 * Rotation cache for ephemeral TURN credentials. ADR-0021.
 *
 * Wraps `provisionIceServers` in a self-rescheduling loop: provision once
 * immediately, hand the servers to `onRefresh`, then re-provision at ~80%
 * of the credential TTL so the live `RTCConfiguration` never serves an
 * expired relay credential. On a provider error the last-good credentials
 * are retained ONLY until their `expiresAt`; once expired they are evicted and
 * `onRefresh([], { expiresAt: null, expired: true })` fires so neither the
 * Host nor paired clients keep distributing expired TURN credentials (F26).
 */

import { provisionIceServers, type ProvisionResult } from "./turn-provisioning"
import type { TurnProviderConfig } from "@cognia/agent-config-types"

export interface ProvisionRefreshMeta {
  /** Unix ms when the current batch expires, or `null` when empty/expired. */
  expiresAt: number | null
  /** True when previously cached credentials expired before renewal succeeded. */
  expired?: boolean
}

export interface ProvisionerHandle {
  /** Latest non-expired provisioned ICE servers; `[]` before first success or after expiry. */
  current(): RTCIceServer[]
  /** Expiry timestamp (ms) of the current batch, or `null` when empty/expired. */
  expiresAt(): number | null
  /** Stop the loop, cancel pending timers, and ignore late callbacks. */
  stop(): void
}

export interface StartProvisionerOptions {
  provider: TurnProviderConfig
  /** Called with the fresh ICE servers (or `[]` upon expiry) on state changes. */
  onRefresh: (iceServers: RTCIceServer[], meta?: ProvisionRefreshMeta) => void
  fetchImpl?: typeof fetch
  nowMs?: () => number
  setTimeoutImpl?: typeof setTimeout
  clearTimeoutImpl?: typeof clearTimeout
  /** Fraction of the TTL after which to refresh. Default 0.8. */
  refreshFraction?: number
  /** Backoff floor / ceiling for retry-after-error. Defaults 5s / 5min. */
  minBackoffMs?: number
  maxBackoffMs?: number
  /** Test seam — defaults to `provisionIceServers`. */
  provisionImpl?: typeof provisionIceServers
}

export function startTurnProvisioner(opts: StartProvisionerOptions): ProvisionerHandle {
  const now = opts.nowMs ?? Date.now
  const setT = opts.setTimeoutImpl ?? setTimeout
  const clearT = opts.clearTimeoutImpl ?? clearTimeout
  const refreshFraction = opts.refreshFraction ?? 0.8
  const minBackoff = opts.minBackoffMs ?? 5_000
  const maxBackoff = opts.maxBackoffMs ?? 300_000
  const provision = opts.provisionImpl ?? provisionIceServers

  let stopped = false
  let cached: RTCIceServer[] = []
  let cachedExpiresAt: number | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let expiryTimer: ReturnType<typeof setTimeout> | null = null
  let backoff = minBackoff

  const clearExpiryTimer = (): void => {
    if (expiryTimer !== null) {
      clearT(expiryTimer)
      expiryTimer = null
    }
  }

  const evictIfExpired = (notify: boolean): boolean => {
    if (cachedExpiresAt === null || now() < cachedExpiresAt) return false
    const hadServers = cached.length > 0
    cached = []
    cachedExpiresAt = null
    clearExpiryTimer()
    if (notify && hadServers && !stopped) {
      opts.onRefresh([], { expiresAt: null, expired: true })
    }
    return true
  }

  const scheduleExpiry = (expiresAt: number): void => {
    clearExpiryTimer()
    if (stopped) return
    const remaining = expiresAt - now()
    if (remaining <= 0) {
      evictIfExpired(true)
      return
    }
    expiryTimer = setT(() => {
      expiryTimer = null
      evictIfExpired(true)
    }, remaining)
  }

  const schedule = (ms: number): void => {
    if (stopped) return
    timer = setT(
      () => {
        void refresh()
      },
      Math.max(1_000, ms)
    )
  }

  const refresh = async (): Promise<void> => {
    if (stopped) return
    let result: ProvisionResult
    try {
      result = await provision(opts.provider, { fetchImpl: opts.fetchImpl, nowMs: now })
    } catch {
      if (stopped) return
      // Keep last-good `cached` only while unexpired; evict immediately once
      // `expiresAt` passes, or arm an expiry timer if backoff outlasts TTL (F26).
      if (!evictIfExpired(true) && cachedExpiresAt !== null) {
        scheduleExpiry(cachedExpiresAt)
      }
      const delay = backoff
      backoff = Math.min(maxBackoff, backoff * 2)
      schedule(delay)
      return
    }
    if (stopped) return
    if (result.expiresAt <= now()) {
      cached = []
      cachedExpiresAt = null
      clearExpiryTimer()
      opts.onRefresh([], { expiresAt: null, expired: true })
      const delay = backoff
      backoff = Math.min(maxBackoff, backoff * 2)
      schedule(delay)
      return
    }
    clearExpiryTimer()
    cached = result.iceServers
    cachedExpiresAt = result.expiresAt
    backoff = minBackoff
    opts.onRefresh(result.iceServers, { expiresAt: result.expiresAt, expired: false })
    const remaining = result.expiresAt - now()
    const refreshDelay = Math.max(1_000, remaining * refreshFraction)
    if (refreshDelay >= remaining) {
      scheduleExpiry(result.expiresAt)
    }
    schedule(refreshDelay)
  }

  void refresh()

  return {
    current: () => {
      if (cachedExpiresAt !== null && now() >= cachedExpiresAt) {
        return []
      }
      return cached
    },
    expiresAt: () => {
      if (cachedExpiresAt !== null && now() >= cachedExpiresAt) return null
      return cachedExpiresAt
    },
    stop: () => {
      stopped = true
      if (timer !== null) {
        clearT(timer)
        timer = null
      }
      clearExpiryTimer()
    },
  }
}
