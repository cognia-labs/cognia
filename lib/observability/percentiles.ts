/**
 * Percentile helpers over raw latency arrays.
 *
 * The Rust perf registry uses a streaming log-bucket histogram because it
 * can't hold every sample; here we have the full `durationMs` array per
 * bucket in memory (low-thousands cardinality), so a sort + nearest-rank with
 * linear interpolation is both exact and cheap.
 */

/**
 * Percentile of an ascending-sorted array. `p` ∈ [0, 1]. Empty → `null`: no
 * samples is no data, never a 0 ms latency (audit A08). Uses the
 * linear-interpolation ("type 7") method, matching NumPy / Excel PERCENTILE.
 */
export function percentile(sortedAsc: readonly number[], p: number): number | null {
  const n = sortedAsc.length
  if (n === 0) return null
  if (n === 1) return sortedAsc[0]
  const clamped = Math.min(1, Math.max(0, p))
  const rank = clamped * (n - 1)
  const lo = Math.floor(rank)
  const hi = Math.ceil(rank)
  if (lo === hi) return sortedAsc[lo]
  const frac = rank - lo
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * frac
}

/**
 * Compute several percentiles from an unsorted array with a single sort.
 * Returns one value per entry in `ps` (same order), or `null` when there are
 * no values at all.
 */
export function percentilesOf(values: readonly number[], ps: readonly number[]): number[] | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return ps.map((p) => percentile(sorted, p) as number)
}
