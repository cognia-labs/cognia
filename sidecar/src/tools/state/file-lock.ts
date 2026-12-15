// Shared serialization for file edits, patches, notebooks and dependency manifests.
const chains = new Map<string, Promise<unknown>>()

/**
 * Run `fn` exclusively for `key` (a canonical file path). Chained FIFO.
 *
 * @template T
 * @param {string} key
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withFileLock<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  // Store a failure-swallowed tail so one error never poisons the next
  // waiter; garbage-collect the entry once our tail is still the latest.
  const tail = next
    .catch(() => {})
    .then(() => {
      if (chains.get(key) === tail) chains.delete(key)
    })
  chains.set(key, tail)
  return next
}

/**
 * Run `fn` exclusively across multiple canonical file keys. Keys are deduplicated
 * and sorted lexicographically before acquisition so overlapping multi-file
 * operations acquire locks in a single total order and cannot deadlock.
 */
export function withFileLocks<T>(keys: readonly string[], fn: () => T | Promise<T>): Promise<T> {
  const unique = [...new Set(keys)].sort()
  const acquire = (index: number): Promise<T> => {
    if (index >= unique.length) return Promise.resolve().then(fn)
    return withFileLock(unique[index]!, () => acquire(index + 1))
  }
  return acquire(0)
}
