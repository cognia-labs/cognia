/**
 * Per-provider read cache (ADR-0129).
 *
 * Most entity stores only offer `list*()` — a full table read. Wrapping that
 * read in a short-lived memo means a keystroke re-filters an in-memory array
 * instead of re-reading Dexie, and every cache is dropped together when the
 * dialog opens (`invalidateGlobalSearchCaches`) so a fresh session sees fresh
 * data. Concurrent callers share one in-flight promise.
 */

import { onActiveDatabaseChange } from "@/lib/db/schema"

const registry = new Set<{ clear(): void }>()

if (typeof onActiveDatabaseChange === "function") {
  onActiveDatabaseChange(() => {
    invalidateGlobalSearchCaches()
  })
}

export interface SearchCache<T> {
  get(): Promise<T>
  /** Synchronous peek: the last resolved value, or `undefined`. */
  peek(): T | undefined
  clear(): void
  /**
   * Clear it and leave the registry. For a cache whose owner is done with it —
   * a short-lived per-context cache — so the registry does not keep every one
   * ever made (and their loaders' closures) for the life of the tab.
   */
  dispose(): void
}

export interface SearchCacheOptions {
  /** Time a resolved value stays fresh. Default 15 s. */
  ttlMs?: number
  now?: () => number
}

export function createSearchCache<T>(
  loader: () => Promise<T>,
  { ttlMs = 15_000, now = Date.now }: SearchCacheOptions = {}
): SearchCache<T> {
  let value: T | undefined
  let resolvedAt = 0
  let inflight: Promise<T> | null = null
  // Bumped by every clear. A load started before a clear must not write its
  // (older) answer over the newer load's, whichever of the two settles last.
  let generation = 0

  const cache: SearchCache<T> = {
    async get() {
      if (value !== undefined && now() - resolvedAt < ttlMs) return value
      if (inflight) return inflight
      const started = generation
      const load: Promise<T> = loader()
        .then((next) => {
          if (generation === started) {
            value = next
            resolvedAt = now()
          }
          return next
        })
        .finally(() => {
          // Only its own slot: a load from before a clear must not drop the
          // newer one that is still running.
          if (inflight === load) inflight = null
        })
      inflight = load
      return load
    },
    peek() {
      return value !== undefined && now() - resolvedAt < ttlMs ? value : undefined
    },
    clear() {
      generation += 1
      value = undefined
      resolvedAt = 0
      inflight = null
    },
    dispose() {
      cache.clear()
      registry.delete(cache)
    },
  }
  registry.add(cache)
  return cache
}

/** Drop every provider cache — called when the dialog opens. */
export function invalidateGlobalSearchCaches(): void {
  for (const cache of registry) cache.clear()
}

/** Test-only: how many caches the registry holds. */
export function __globalSearchCacheCountForTesting(): number {
  return registry.size
}

/** Test-only: forget the caches created so far. */
export function __resetGlobalSearchCachesForTesting(): void {
  for (const cache of registry) cache.clear()
  registry.clear()
}
