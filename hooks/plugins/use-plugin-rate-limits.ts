"use client"

/**
 * Plugin rate limits for Governance and the plugin detail Data tab: every
 * limited operation with its limit and shipped default, and — given a plugin
 * — that plugin's live bucket levels.
 *
 * Follows the limiter: spending a token, changing a limit (here, in another
 * window, or from storage) re-renders, coalesced to one update per
 * {@link RATE_LIMIT_COALESCE_MS}. While any bucket is refilling, levels are
 * re-read every {@link RATE_LIMIT_REFILL_TICK_MS}; once all are full nothing
 * runs.
 */

import { useCallback, useMemo, useSyncExternalStore } from "react"

import {
  getPluginRateLimiter,
  listRateLimits,
  resetRateLimit,
  updateRateLimit,
  type RateLimitBucketState,
  type RateLimitConfig,
  type RateLimitEntry,
} from "@/lib/plugin/security/rate-limiter"

export const RATE_LIMIT_COALESCE_MS = 100
export const RATE_LIMIT_REFILL_TICK_MS = 1_000

export interface PluginRateLimitsSnapshot {
  limits: RateLimitEntry[]
  /** The plugin's bucket levels; `null` without a plugin. */
  buckets: RateLimitBucketState[] | null
}

export interface UsePluginRateLimitsResult extends PluginRateLimitsSnapshot {
  /** Save and apply a limit. Throws `RangeError` for an unknown key or an out-of-bounds value. */
  update: (key: string, config: RateLimitConfig) => void
  /** Go back to the shipped default for a key. */
  reset: (key: string) => void
}

/** A cached view of the limiter for one plugin, invalidated by its own timers. */
export class RateLimitView {
  private cached: PluginRateLimitsSnapshot | null = null

  constructor(private readonly pluginId: string | null) {}

  getSnapshot = (): PluginRateLimitsSnapshot => {
    this.cached ??= {
      limits: listRateLimits(),
      buckets: this.pluginId ? getPluginRateLimiter().snapshot(this.pluginId) : null,
    }
    return this.cached
  }

  subscribe = (onChange: () => void): (() => void) => {
    let coalesce: ReturnType<typeof setTimeout> | null = null
    let refill: ReturnType<typeof setTimeout> | null = null
    const refresh = () => {
      this.cached = null
      onChange()
      armRefill()
    }
    const armRefill = () => {
      if (refill) clearTimeout(refill)
      refill = null
      const refilling = this.getSnapshot().buckets?.some(
        (bucket) => bucket.tokens < bucket.capacity
      )
      if (!refilling) return
      refill = setTimeout(() => {
        refill = null
        refresh()
      }, RATE_LIMIT_REFILL_TICK_MS)
    }
    const unsubscribe = getPluginRateLimiter().subscribe(() => {
      if (coalesce) return
      coalesce = setTimeout(() => {
        coalesce = null
        refresh()
      }, RATE_LIMIT_COALESCE_MS)
    })
    armRefill()
    return () => {
      unsubscribe()
      if (coalesce) clearTimeout(coalesce)
      if (refill) clearTimeout(refill)
    }
  }
}

export function usePluginRateLimits(pluginId?: string | null): UsePluginRateLimitsResult {
  const view = useMemo(() => new RateLimitView(pluginId ?? null), [pluginId])
  const snapshot = useSyncExternalStore(view.subscribe, view.getSnapshot, view.getSnapshot)
  const update = useCallback((key: string, config: RateLimitConfig) => {
    updateRateLimit(key, config)
  }, [])
  const reset = useCallback((key: string) => {
    resetRateLimit(key)
  }, [])
  return useMemo(() => ({ ...snapshot, update, reset }), [snapshot, update, reset])
}
