/**
 * Latency histogram math for plugin telemetry.
 *
 * A row cannot keep every duration it saw, and percentiles do not add up
 * across rows, so each row keeps a count per fixed latency bucket instead.
 * Histograms of any rows (hours, handlers, windows) sum elementwise, and a
 * percentile is read back from the summed histogram by interpolating inside
 * the bucket the rank falls in. The bounds grow by ×1.5 from 5 ms to 60 s,
 * which keeps the error of an interpolated percentile within one bucket's
 * width — about a third of the value — anywhere in that range.
 */

/** Upper bounds (exclusive, ms) of every bucket but the last, which holds everything ≥ 60 s. */
export const PLUGIN_LATENCY_BOUNDS_MS: readonly number[] = [
  5, 8, 12, 18, 27, 40, 60, 90, 135, 200, 300, 450, 675, 1_000, 1_500, 2_250, 3_400, 5_000, 7_500,
  11_000, 17_000, 25_000, 38_000, 60_000,
]

/** Buckets per histogram: one per bound plus the overflow bucket. */
export const PLUGIN_LATENCY_BUCKET_COUNT = PLUGIN_LATENCY_BOUNDS_MS.length + 1

/** A duration as recorded: finite, non-negative milliseconds. */
export function normalizeDurationMs(durationMs: number): number {
  if (Number.isNaN(durationMs) || durationMs < 0) return 0
  return durationMs
}

/** Index of the bucket a duration falls in. */
export function latencyBucketIndex(durationMs: number): number {
  const value = normalizeDurationMs(durationMs)
  let low = 0
  let high = PLUGIN_LATENCY_BOUNDS_MS.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (value < PLUGIN_LATENCY_BOUNDS_MS[mid]) high = mid
    else low = mid + 1
  }
  return low
}

export function emptyLatencyBuckets(): number[] {
  return new Array<number>(PLUGIN_LATENCY_BUCKET_COUNT).fill(0)
}

/** Add `source` into `target` elementwise (in place); returns `target`. */
export function addLatencyBuckets(target: number[], source: readonly number[]): number[] {
  for (let index = 0; index < source.length; index += 1) {
    target[index] = (target[index] ?? 0) + (source[index] ?? 0)
  }
  return target
}

/**
 * The `quantile` (0–1) of a histogram, interpolated linearly inside the
 * bucket the rank falls in, or `null` when the histogram is empty. A rank in
 * the overflow bucket reads as 60 s: the histogram knows only that the call
 * took at least that long.
 */
export function latencyPercentile(buckets: readonly number[], quantile: number): number | null {
  let total = 0
  for (const count of buckets) total += count > 0 ? count : 0
  if (total === 0) return null
  const q = Math.min(1, Math.max(0, quantile))
  const rank = q * total
  let before = 0
  for (let index = 0; index < buckets.length; index += 1) {
    const count = buckets[index] > 0 ? buckets[index] : 0
    if (count === 0) continue
    if (before + count >= rank) {
      const lower = index === 0 ? 0 : PLUGIN_LATENCY_BOUNDS_MS[index - 1]
      if (index >= PLUGIN_LATENCY_BOUNDS_MS.length) return lower
      const upper = PLUGIN_LATENCY_BOUNDS_MS[index]
      const fraction = Math.max(0, rank - before) / count
      return lower + (upper - lower) * fraction
    }
    before += count
  }
  return PLUGIN_LATENCY_BOUNDS_MS[PLUGIN_LATENCY_BOUNDS_MS.length - 1]
}
