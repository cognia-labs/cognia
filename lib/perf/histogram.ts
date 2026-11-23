/**
 * Shared latency histogram (ADR-0035).
 *
 * The bucket bounds come from `protocol/perf-histogram-buckets.json`, the same
 * table the Rust span registry (`crates/cognia-instrument`) uses, so a renderer
 * capture bucket and a Hotspots bucket cover the same interval. Windows are
 * merged bucket by bucket and the percentile is read from the merged counts —
 * never a percentile of per-window percentiles.
 */

import CONTRACT from "@/protocol/perf-histogram-buckets.json"
import type { PerfHistogram, PerfHistogramBucket } from "@/lib/perf/backend/types"

/** Exclusive upper bounds (µs) of every finite bucket, ascending. */
export const HISTOGRAM_UPPER_BOUNDS_US: readonly number[] = CONTRACT.upperBounds

const OVERFLOW_INDEX = HISTOGRAM_UPPER_BOUNDS_US.length

/** Index of the bucket holding `micros`; the overflow bucket is the last index. */
export function histogramBucketIndex(micros: number): number {
  let lo = 0
  let hi = OVERFLOW_INDEX
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (HISTOGRAM_UPPER_BOUNDS_US[mid] <= micros) lo = mid + 1
    else hi = mid
  }
  return lo
}

function bucketAt(index: number, count: number): PerfHistogramBucket {
  return {
    lowerUs: index === 0 ? 0 : HISTOGRAM_UPPER_BOUNDS_US[index - 1],
    upperUs: index === OVERFLOW_INDEX ? null : HISTOGRAM_UPPER_BOUNDS_US[index],
    count,
  }
}

/** Index of a self-describing bucket, or a thrown error when its range is not
 * one of the contract's (a bucket from a different bound table). */
function indexOfBucket(bucket: PerfHistogramBucket): number {
  const index = histogramBucketIndex(bucket.lowerUs)
  const expected = bucketAt(index, bucket.count)
  if (expected.lowerUs !== bucket.lowerUs || expected.upperUs !== bucket.upperUs) {
    throw new Error(
      `Histogram bucket [${bucket.lowerUs}, ${bucket.upperUs}) is not a shared contract bucket`
    )
  }
  return index
}

/**
 * What one sub-collector contributes to a frame: scalar observations plus the
 * latency distributions measured in the interval (absent key = nothing
 * measured, never an empty histogram).
 */
export interface IntervalCollection {
  observations: Record<string, number | null>
  distributions: Record<string, PerfHistogram>
}

/** Accumulates millisecond samples into the shared buckets. */
export class LatencyHistogramBuilder {
  private readonly counts = new Map<number, number>()
  private total = 0
  private min = Number.POSITIVE_INFINITY
  private max = Number.NEGATIVE_INFINITY

  record(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return
    const index = histogramBucketIndex(ms * 1000)
    this.counts.set(index, (this.counts.get(index) ?? 0) + 1)
    this.total += 1
    if (ms < this.min) this.min = ms
    if (ms > this.max) this.max = ms
  }

  get count(): number {
    return this.total
  }

  /** The accumulated distribution, or `null` when nothing was recorded. */
  build(): PerfHistogram | null {
    if (this.total === 0) return null
    return {
      count: this.total,
      minMs: this.min,
      maxMs: this.max,
      buckets: [...this.counts.entries()]
        .sort(([a], [b]) => a - b)
        .map(([index, count]) => bucketAt(index, count)),
    }
  }

  /** Build the distribution into `target[key]` (when non-empty) and reset. */
  drainInto(target: Record<string, PerfHistogram>, key: string): void {
    const histogram = this.build()
    if (histogram) target[key] = histogram
    this.reset()
  }

  reset(): void {
    this.counts.clear()
    this.total = 0
    this.min = Number.POSITIVE_INFINITY
    this.max = Number.NEGATIVE_INFINITY
  }
}

/** Merge distributions bucket by bucket; `null` when every input is empty. */
export function mergeHistograms(
  histograms: readonly (PerfHistogram | null | undefined)[]
): PerfHistogram | null {
  const counts = new Map<number, number>()
  let total = 0
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const histogram of histograms) {
    if (!histogram || histogram.count === 0) continue
    for (const bucket of histogram.buckets) {
      const index = indexOfBucket(bucket)
      counts.set(index, (counts.get(index) ?? 0) + bucket.count)
    }
    total += histogram.count
    min = Math.min(min, histogram.minMs)
    max = Math.max(max, histogram.maxMs)
  }
  if (total === 0) return null
  return {
    count: total,
    minMs: min,
    maxMs: max,
    buckets: [...counts.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, count]) => bucketAt(index, count)),
  }
}

export interface HistogramQuantile {
  valueMs: number
  /** The quantile fell in the overflow bucket: `valueMs` is a lower bound. */
  atLeast: boolean
}

/**
 * Approximate quantile (`q` in `[0, 1]`): the midpoint of the bucket the
 * quantile falls into, clamped to the observed min/max. Mirrors
 * `Histogram::percentile` in `crates/cognia-instrument`.
 */
export function histogramQuantile(
  histogram: PerfHistogram | null | undefined,
  q: number
): HistogramQuantile | null {
  if (!histogram || histogram.count === 0) return null
  const target = Math.max(1, Math.ceil(Math.min(1, Math.max(0, q)) * histogram.count))
  let cumulative = 0
  for (const bucket of histogram.buckets) {
    cumulative += bucket.count
    if (cumulative < target) continue
    if (bucket.upperUs === null) return { valueMs: bucket.lowerUs / 1000, atLeast: true }
    const midpointMs = (bucket.lowerUs + bucket.upperUs) / 2000
    return {
      valueMs: Math.min(histogram.maxMs, Math.max(histogram.minMs, midpointMs)),
      atLeast: false,
    }
  }
  throw new Error("Histogram bucket counts do not add up to its count")
}

/**
 * Bars in the Hotspots distribution sparkbar: one per power of two of µs. 35
 * bins reach the overflow bucket's lower bound (~2^33.8 µs).
 */
export const DISTRIBUTION_BIN_COUNT = 35

/**
 * Re-bin shared buckets into `DISTRIBUTION_BIN_COUNT` log2 display bins (bin 0
 * holds sub-µs values, bin `k` lower bounds in `[2^(k-1), 2^k)` µs), so every
 * row of the table draws the same axis.
 */
export function distributionBins(buckets: readonly PerfHistogramBucket[]): number[] {
  const bins = new Array<number>(DISTRIBUTION_BIN_COUNT).fill(0)
  for (const bucket of buckets) {
    const bin =
      bucket.lowerUs < 1
        ? 0
        : Math.min(DISTRIBUTION_BIN_COUNT - 1, Math.floor(Math.log2(bucket.lowerUs)) + 1)
    bins[bin] += bucket.count
  }
  return bins
}
