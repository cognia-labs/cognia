import {
  PLUGIN_LATENCY_BOUNDS_MS,
  PLUGIN_LATENCY_BUCKET_COUNT,
  addLatencyBuckets,
  emptyLatencyBuckets,
  latencyBucketIndex,
  latencyPercentile,
  normalizeDurationMs,
} from "./latency"

describe("latency buckets", () => {
  it("are log-spaced from 5 ms to 60 s with one overflow bucket", () => {
    expect(PLUGIN_LATENCY_BOUNDS_MS[0]).toBe(5)
    expect(PLUGIN_LATENCY_BOUNDS_MS.at(-1)).toBe(60_000)
    expect(PLUGIN_LATENCY_BUCKET_COUNT).toBe(PLUGIN_LATENCY_BOUNDS_MS.length + 1)
    for (let index = 1; index < PLUGIN_LATENCY_BOUNDS_MS.length; index += 1) {
      const ratio = PLUGIN_LATENCY_BOUNDS_MS[index] / PLUGIN_LATENCY_BOUNDS_MS[index - 1]
      expect(ratio).toBeGreaterThan(1.3)
      expect(ratio).toBeLessThan(1.7)
    }
    expect(emptyLatencyBuckets()).toEqual(new Array(PLUGIN_LATENCY_BUCKET_COUNT).fill(0))
  })

  it.each([
    [0, 0],
    [4.99, 0],
    [5, 1],
    [7.9, 1],
    [8, 2],
    [999, 13],
    [1_000, 14],
    [59_999, 23],
    [60_000, 24],
    [Infinity, 24],
    [-3, 0],
    [Number.NaN, 0],
  ])("puts %p ms in bucket %p", (duration, index) => {
    expect(latencyBucketIndex(duration)).toBe(index)
  })

  it("normalizes negative and NaN durations to zero", () => {
    expect(normalizeDurationMs(-1)).toBe(0)
    expect(normalizeDurationMs(Number.NaN)).toBe(0)
    expect(normalizeDurationMs(12.5)).toBe(12.5)
  })

  it("adds histograms elementwise in place", () => {
    const target = [1, 2]
    expect(addLatencyBuckets(target, [1, 1, 3])).toBe(target)
    expect(target).toEqual([2, 3, 3])
  })
})

describe("latencyPercentile", () => {
  it("is null for an empty histogram", () => {
    expect(latencyPercentile(emptyLatencyBuckets(), 0.5)).toBeNull()
    expect(latencyPercentile([], 0.99)).toBeNull()
  })

  it("interpolates linearly inside the bucket the rank falls in", () => {
    const buckets = emptyLatencyBuckets()
    // 100 calls in the [90, 135) bucket.
    const index = latencyBucketIndex(100)
    buckets[index] = 100
    const lower = PLUGIN_LATENCY_BOUNDS_MS[index - 1]
    const upper = PLUGIN_LATENCY_BOUNDS_MS[index]
    expect(latencyPercentile(buckets, 0.5)).toBeCloseTo(lower + (upper - lower) * 0.5)
    expect(latencyPercentile(buckets, 0.99)).toBeCloseTo(lower + (upper - lower) * 0.99)
    expect(latencyPercentile(buckets, 0)).toBe(lower)
  })

  it("walks the cumulative counts across buckets", () => {
    const buckets = emptyLatencyBuckets()
    buckets[latencyBucketIndex(3)] = 50 // [0, 5)
    buckets[latencyBucketIndex(1_200)] = 40 // [1000, 1500)
    buckets[latencyBucketIndex(20_000)] = 10 // [17000, 25000)
    expect(latencyPercentile(buckets, 0.5)).toBeCloseTo(5)
    expect(latencyPercentile(buckets, 0.9)).toBeCloseTo(1_500)
    expect(latencyPercentile(buckets, 0.95)).toBeCloseTo(17_000 + 8_000 * 0.5)
    expect(latencyPercentile(buckets, 0.99)).toBeCloseTo(17_000 + 8_000 * 0.9)
  })

  it("reads a rank in the overflow bucket as 60 s and clamps the quantile", () => {
    const buckets = emptyLatencyBuckets()
    buckets[PLUGIN_LATENCY_BUCKET_COUNT - 1] = 3
    expect(latencyPercentile(buckets, 0.5)).toBe(60_000)
    expect(latencyPercentile([0, 4], 7)).toBe(8)
    expect(latencyPercentile([0, 4], -1)).toBe(5)
  })
})
