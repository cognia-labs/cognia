/**
 * Plugin Rate Limiter
 *
 * Token-bucket based rate limits for plugin API operations. Limits are per
 * operation key (`network:fetch`, `fs:write`, …) and apply to every plugin;
 * each plugin has its own bucket per key. The person can change a key's
 * capacity and refill rate in Governance; those overrides persist in the
 * plugin-policy storage (`cognia.plugins.rate-limits`, beside the governance
 * flags in `cognia.plugins.policy`), are applied when the limiter is created,
 * on every change, and when another window changes them.
 *
 * Why that storage: the limiter enforces on this device's runtime, the other
 * plugin governance flags already live there, it is readable synchronously so
 * the first call after boot is limited correctly, and it needs no settings
 * key claim (the plugin runtime has no module manifest to claim one in) or
 * Dexie table.
 */

import { policyStorage } from "@/lib/plugin/core/plugins-policy-storage"

export interface RateLimitConfig {
  capacity: number
  refillPerSecond: number
}

/** A key's bucket level for one plugin, as of the moment it was read. */
export interface RateLimitBucketState {
  key: string
  capacity: number
  /** Tokens available now (fractional while refilling). */
  tokens: number
  refillPerSecond: number
  /** Share of the bucket spent (0 full … 1 empty). */
  utilization: number
}

/** A key's limit, its shipped default, and whether the person overrode it. */
export interface RateLimitEntry extends RateLimitConfig {
  key: string
  defaultCapacity: number
  defaultRefillPerSecond: number
  overridden: boolean
}

/** Storage key of the person's overrides. */
export const RATE_LIMIT_OVERRIDES_STORAGE_KEY = "cognia.plugins.rate-limits"
/** Bounds an override must stay within. */
export const RATE_LIMIT_BOUNDS = {
  capacity: { min: 1, max: 10_000 },
  refillPerSecond: { min: 0.001, max: 1_000 },
} as const

export class RateLimitError extends Error {
  public readonly pluginId: string
  public readonly operation: string

  constructor(pluginId: string, operation: string) {
    super(`Rate limit exceeded for ${operation}`)
    this.name = "RateLimitError"
    this.pluginId = pluginId
    this.operation = operation
  }
}

interface TokenBucket {
  tokens: number
  lastRefill: number
}

export const DEFAULT_RATE_LIMITS: Record<string, RateLimitConfig> = {
  "network:fetch": { capacity: 60, refillPerSecond: 1 },
  "network:search": { capacity: 30, refillPerSecond: 0.5 },
  "network:download": { capacity: 20, refillPerSecond: 0.3 },
  "network:upload": { capacity: 20, refillPerSecond: 0.3 },
  "fs:read": { capacity: 120, refillPerSecond: 2 },
  "fs:write": { capacity: 60, refillPerSecond: 1 },
  "fs:delete": { capacity: 30, refillPerSecond: 0.5 },
  "shell:execute": { capacity: 10, refillPerSecond: 0.2 },
  "process:spawn": { capacity: 5, refillPerSecond: 0.1 },
  // Starting again is how a plugin finds a process that runs already, so this
  // only stops a loop. New processes are limited by their number per plugin.
  "process:persistent": { capacity: 20, refillPerSecond: 0.5 },
  // One read of a discovery source can take several calls, one per page or
  // per repository.
  "endpoint:program": { capacity: 60, refillPerSecond: 1 },
  "endpoint:http": { capacity: 120, refillPerSecond: 2 },
  "endpoint:mcp": { capacity: 120, refillPerSecond: 2 },
  "db:query": { capacity: 120, refillPerSecond: 2 },
  "db:execute": { capacity: 60, refillPerSecond: 1 },
  "clipboard:read": { capacity: 60, refillPerSecond: 1 },
  "clipboard:write": { capacity: 60, refillPerSecond: 1 },
  "python:call": { capacity: 30, refillPerSecond: 0.5 },
  "python:eval": { capacity: 10, refillPerSecond: 0.2 },
  "python:import": { capacity: 10, refillPerSecond: 0.2 },
  "ui:notification": { capacity: 30, refillPerSecond: 0.5 },
  // Three a day are shown; this only keeps a loop from asking all day.
  "pet:deliver": { capacity: 10, refillPerSecond: 0.02 },
  // Model calls spend the user's paid quota, and there is no budget ceiling
  // anywhere else in the plugin API — the `ai:chat` permission is a yes/no, not
  // an allowance. WASM api-version 0.2 made this the first path where sandboxed
  // guest code can drive that spend in a loop, so the bucket is the only thing
  // between a runaway plugin and the user's bill. Sized like the other
  // expensive-and-irreversible operations (`shell:execute`, `python:eval`):
  // a burst of 20, then roughly one call every five seconds.
  "ai:chat": { capacity: 20, refillPerSecond: 0.2 },
  "ai:embed": { capacity: 20, refillPerSecond: 0.2 },
}

export class PluginRateLimiter {
  private limits: Record<string, RateLimitConfig>
  private readonly defaults: Record<string, RateLimitConfig>
  private buckets: Map<string, Map<string, TokenBucket>> = new Map()
  private listeners = new Set<() => void>()

  constructor(limits: Record<string, RateLimitConfig> = DEFAULT_RATE_LIMITS) {
    this.limits = { ...limits }
    this.defaults = { ...limits }
  }

  check(pluginId: string, operation: string): void {
    const limit = this.limits[operation]
    if (!limit) return

    const bucket = this.getBucket(pluginId, operation, limit)
    this.refill(bucket, limit)

    if (bucket.tokens < 1) {
      throw new RateLimitError(pluginId, operation)
    }

    bucket.tokens -= 1
    this.notify()
  }

  /**
   * Change one key's limit. Live buckets keep their level, clamped to the new
   * capacity, so lowering a limit takes effect on the next call.
   */
  setLimit(operation: string, config: RateLimitConfig): void {
    this.limits = { ...this.limits, [operation]: { ...config } }
    for (const pluginBuckets of this.buckets.values()) {
      const bucket = pluginBuckets.get(operation)
      if (bucket) bucket.tokens = Math.min(bucket.tokens, config.capacity)
    }
    this.notify()
  }

  /** Put one key back to the limit the limiter was created with. */
  resetLimit(operation: string): void {
    const shipped = this.defaults[operation]
    if (shipped) this.setLimit(operation, shipped)
  }

  getLimit(operation: string): RateLimitConfig | undefined {
    return this.limits[operation]
  }

  getDefaultLimit(operation: string): RateLimitConfig | undefined {
    return this.defaults[operation]
  }

  /** Every limited key and its current limit, sorted by key. */
  listLimits(): Array<RateLimitConfig & { key: string }> {
    return Object.entries(this.limits)
      .map(([key, limit]) => ({ key, ...limit }))
      .sort((a, b) => a.key.localeCompare(b.key))
  }

  /**
   * Every key's bucket level for `pluginId` now, refill included. A key the
   * plugin never used reads full. Read-only: no bucket is created or moved.
   */
  snapshot(pluginId: string, now: number = Date.now()): RateLimitBucketState[] {
    const pluginBuckets = this.buckets.get(pluginId)
    return this.listLimits().map(({ key, capacity, refillPerSecond }) => {
      const bucket = pluginBuckets?.get(key)
      const elapsed = bucket ? Math.max(0, (now - bucket.lastRefill) / 1000) : 0
      const tokens = bucket
        ? Math.min(capacity, bucket.tokens + elapsed * refillPerSecond)
        : capacity
      const utilization =
        capacity > 0 ? Math.min(1, Math.max(0, (capacity - tokens) / capacity)) : 0
      return { key, capacity, tokens, refillPerSecond, utilization }
    })
  }

  /** Observe bucket spending and limit changes. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  reset(pluginId?: string): void {
    if (!pluginId) {
      this.buckets.clear()
    } else {
      this.buckets.delete(pluginId)
    }
    this.notify()
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // An observer never breaks enforcement.
      }
    }
  }

  private getBucket(pluginId: string, operation: string, config: RateLimitConfig): TokenBucket {
    let pluginBuckets = this.buckets.get(pluginId)
    if (!pluginBuckets) {
      pluginBuckets = new Map()
      this.buckets.set(pluginId, pluginBuckets)
    }

    let bucket = pluginBuckets.get(operation)
    if (!bucket) {
      bucket = { tokens: config.capacity, lastRefill: Date.now() }
      pluginBuckets.set(operation, bucket)
    }

    return bucket
  }

  private refill(bucket: TokenBucket, config: RateLimitConfig): void {
    const now = Date.now()
    const elapsedSeconds = (now - bucket.lastRefill) / 1000
    if (elapsedSeconds <= 0) return

    const refillTokens = elapsedSeconds * config.refillPerSecond
    bucket.tokens = Math.min(config.capacity, bucket.tokens + refillTokens)
    bucket.lastRefill = now
  }
}

// =============================================================================
// Persisted overrides
// =============================================================================

function isValidConfig(value: unknown): value is RateLimitConfig {
  if (!value || typeof value !== "object") return false
  const { capacity, refillPerSecond } = value as Record<string, unknown>
  return (
    typeof capacity === "number" &&
    Number.isInteger(capacity) &&
    capacity >= RATE_LIMIT_BOUNDS.capacity.min &&
    capacity <= RATE_LIMIT_BOUNDS.capacity.max &&
    typeof refillPerSecond === "number" &&
    Number.isFinite(refillPerSecond) &&
    refillPerSecond >= RATE_LIMIT_BOUNDS.refillPerSecond.min &&
    refillPerSecond <= RATE_LIMIT_BOUNDS.refillPerSecond.max
  )
}

/**
 * The person's saved overrides, keyed by operation. Unknown keys and values
 * out of bounds are dropped, so a hand-edited or stale entry cannot disable a
 * limit.
 */
export function readRateLimitOverrides(): Record<string, RateLimitConfig> {
  let raw: string | null | undefined
  try {
    raw = policyStorage()?.getItem(RATE_LIMIT_OVERRIDES_STORAGE_KEY)
  } catch {
    return {}
  }
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  const overrides: Record<string, RateLimitConfig> = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (!Object.hasOwn(DEFAULT_RATE_LIMITS, key) || !isValidConfig(value)) continue
    overrides[key] = { capacity: value.capacity, refillPerSecond: value.refillPerSecond }
  }
  return overrides
}

function writeRateLimitOverrides(overrides: Record<string, RateLimitConfig>): void {
  const storage = policyStorage()
  if (!storage) throw new Error("Plugin policy storage is unavailable on this host")
  if (Object.keys(overrides).length === 0) storage.removeItem(RATE_LIMIT_OVERRIDES_STORAGE_KEY)
  else storage.setItem(RATE_LIMIT_OVERRIDES_STORAGE_KEY, JSON.stringify(overrides))
}

/** Set every key to its default, then lay the saved overrides over it. */
function applyOverrides(limiter: PluginRateLimiter): void {
  const overrides = readRateLimitOverrides()
  for (const key of Object.keys(DEFAULT_RATE_LIMITS)) {
    const override = overrides[key]
    const current = limiter.getLimit(key)
    const target = override ?? limiter.getDefaultLimit(key)
    if (!target) continue
    if (current?.capacity === target.capacity && current.refillPerSecond === target.refillPerSecond)
      continue
    limiter.setLimit(key, target)
  }
}

let rateLimiterInstance: PluginRateLimiter | null = null
let detachStorageListener: (() => void) | null = null

/**
 * The shared limiter. Created with the shipped defaults and the person's
 * saved overrides on top; later override changes in this or another window
 * are applied to it.
 */
export function getPluginRateLimiter(
  limits: Record<string, RateLimitConfig> = DEFAULT_RATE_LIMITS
): PluginRateLimiter {
  if (!rateLimiterInstance) {
    const limiter = new PluginRateLimiter(limits)
    rateLimiterInstance = limiter
    applyOverrides(limiter)
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const onStorage = (event: StorageEvent) => {
        if (event.key === null || event.key === RATE_LIMIT_OVERRIDES_STORAGE_KEY) {
          applyOverrides(limiter)
        }
      }
      window.addEventListener("storage", onStorage)
      detachStorageListener = () => window.removeEventListener("storage", onStorage)
    }
  }
  return rateLimiterInstance
}

export function resetPluginRateLimiter(): void {
  detachStorageListener?.()
  detachStorageListener = null
  rateLimiterInstance = null
}

/** Every limited key with its current limit and default. */
export function listRateLimits(): RateLimitEntry[] {
  const limiter = getPluginRateLimiter()
  const overrides = readRateLimitOverrides()
  return limiter.listLimits().map((limit) => {
    const shipped = limiter.getDefaultLimit(limit.key) ?? limit
    return {
      ...limit,
      defaultCapacity: shipped.capacity,
      defaultRefillPerSecond: shipped.refillPerSecond,
      overridden: Object.hasOwn(overrides, limit.key),
    }
  })
}

/**
 * Save and apply the person's limit for one key. Throws a `RangeError` for an
 * unknown key or a value outside {@link RATE_LIMIT_BOUNDS}, and an `Error`
 * when this host has no plugin-policy storage; nothing changes in either case.
 */
export function updateRateLimit(key: string, config: RateLimitConfig): void {
  if (!Object.hasOwn(DEFAULT_RATE_LIMITS, key)) {
    throw new RangeError(`Unknown rate-limit key "${key}"`)
  }
  if (!isValidConfig(config)) {
    throw new RangeError(
      `Rate limit for "${key}" must have an integer capacity of ${RATE_LIMIT_BOUNDS.capacity.min}–${RATE_LIMIT_BOUNDS.capacity.max} and a refill of ${RATE_LIMIT_BOUNDS.refillPerSecond.min}–${RATE_LIMIT_BOUNDS.refillPerSecond.max} per second`
    )
  }
  const overrides = readRateLimitOverrides()
  overrides[key] = { capacity: config.capacity, refillPerSecond: config.refillPerSecond }
  writeRateLimitOverrides(overrides)
  getPluginRateLimiter().setLimit(key, overrides[key])
}

/** Drop the person's limit for one key and go back to the shipped default. */
export function resetRateLimit(key: string): void {
  if (!Object.hasOwn(DEFAULT_RATE_LIMITS, key)) {
    throw new RangeError(`Unknown rate-limit key "${key}"`)
  }
  const overrides = readRateLimitOverrides()
  delete overrides[key]
  writeRateLimitOverrides(overrides)
  getPluginRateLimiter().resetLimit(key)
}
