/**
 * Bounded Map-backed LRU cache with optional per-entry TTL.
 *
 * Refreshes recency on `get()` and evicts the least-recently-used entry when
 * `maxEntries` is exceeded.
 */

export interface LruCacheOptions {
  maxEntries: number
  ttlMs?: number
  now?: () => number
}

interface CacheEntry<V> {
  value: V
  expiresAt?: number
}

export class LruCache<K, V> {
  private readonly entries = new Map<K, CacheEntry<V>>()
  private readonly maxEntries: number
  private readonly ttlMs: number | undefined
  private readonly now: () => number

  constructor(options: LruCacheOptions) {
    if (!Number.isInteger(options.maxEntries) || options.maxEntries < 1) {
      throw new RangeError("LruCache maxEntries must be a positive integer")
    }
    if (options.ttlMs !== undefined && (!Number.isFinite(options.ttlMs) || options.ttlMs <= 0)) {
      throw new RangeError("LruCache ttlMs must be a positive finite number")
    }
    this.maxEntries = options.maxEntries
    this.ttlMs = options.ttlMs
    this.now = options.now ?? Date.now
  }

  get size(): number {
    return this.entries.size
  }

  get(key: K): V | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt !== undefined && entry.expiresAt <= this.now()) {
      this.entries.delete(key)
      return undefined
    }
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  has(key: K): boolean {
    const entry = this.entries.get(key)
    if (!entry) return false
    if (entry.expiresAt !== undefined && entry.expiresAt <= this.now()) {
      this.entries.delete(key)
      return false
    }
    return true
  }

  set(key: K, value: V): this {
    if (this.entries.has(key)) {
      this.entries.delete(key)
    }
    const expiresAt = this.ttlMs !== undefined ? this.now() + this.ttlMs : undefined
    this.entries.set(key, expiresAt !== undefined ? { value, expiresAt } : { value })
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next()
      if (oldest.done) break
      this.entries.delete(oldest.value)
    }
    return this
  }

  delete(key: K): boolean {
    return this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }
}
