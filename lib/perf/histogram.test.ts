import {
  DISTRIBUTION_BIN_COUNT,
  HISTOGRAM_UPPER_BOUNDS_US,
  LatencyHistogramBuilder,
  distributionBins,
  histogramBucketIndex,
  histogramQuantile,
  mergeHistograms,
} from "./histogram"

function histogramOf(samplesMs: number[]) {
  const builder = new LatencyHistogramBuilder()
  for (const ms of samplesMs) builder.record(ms)
  return builder.build()
}

describe("shared histogram contract", () => {
  it("follows the bound rule the Rust registry also checks", () => {
    expect(HISTOGRAM_UPPER_BOUNDS_US[0]).toBe(1)
    for (let i = 1; i < HISTOGRAM_UPPER_BOUNDS_US.length; i++) {
      const prev = HISTOGRAM_UPPER_BOUNDS_US[i - 1]
      expect(HISTOGRAM_UPPER_BOUNDS_US[i]).toBe(Math.max(prev + 1, Math.ceil((prev * 11) / 10)))
    }
    const fourHoursUs = 4 * 3600 * 1e6
    expect(HISTOGRAM_UPPER_BOUNDS_US.at(-1)).toBeGreaterThanOrEqual(fourHoursUs)
    expect(HISTOGRAM_UPPER_BOUNDS_US.at(-2)).toBeLessThan(fourHoursUs)
  })

  it("indexes values by the first bound above them", () => {
    expect(histogramBucketIndex(0)).toBe(0)
    expect(histogramBucketIndex(0.5)).toBe(0)
    expect(histogramBucketIndex(1)).toBe(1)
    expect(histogramBucketIndex(11)).toBe(histogramBucketIndex(12.9))
    expect(histogramBucketIndex(13)).toBe(histogramBucketIndex(12) + 1)
    expect(histogramBucketIndex(Number.MAX_SAFE_INTEGER)).toBe(HISTOGRAM_UPPER_BOUNDS_US.length)
  })
})

describe("LatencyHistogramBuilder", () => {
  it("returns null until something is recorded and ignores invalid samples", () => {
    const builder = new LatencyHistogramBuilder()
    builder.record(Number.NaN)
    builder.record(-1)
    expect(builder.build()).toBeNull()
    builder.record(2)
    expect(builder.build()).toMatchObject({ count: 1, minMs: 2, maxMs: 2 })
    builder.reset()
    expect(builder.count).toBe(0)
  })
})

describe("histogramQuantile", () => {
  it("reports a single-valued distribution exactly", () => {
    expect(histogramQuantile(histogramOf([42, 42, 42]), 0.95)).toEqual({
      valueMs: 42,
      atLeast: false,
    })
  })

  it("keeps 20 s, 60 s and 120 s distinct (audit A06)", () => {
    const values = [20_000, 60_000, 120_000].map(
      (ms) => histogramQuantile(histogramOf([ms * 0.9, ms]), 0.95)?.valueMs
    )
    expect(new Set(values).size).toBe(3)
    expect(values[2]).toBe(120_000)
  })

  it("stays within about 5% of the true value above 100 µs", () => {
    for (const ms of [0.15, 1, 37, 2_500, 900_000]) {
      const value = histogramQuantile(histogramOf([ms, ms * 4]), 0.5)!.valueMs
      expect(Math.abs(value - ms) / ms).toBeLessThanOrEqual(0.051)
    }
  })

  it("marks an overflow quantile as a lower bound", () => {
    const quantile = histogramQuantile(histogramOf([5 * 3600 * 1000]), 0.95)
    expect(quantile).toEqual({
      valueMs: HISTOGRAM_UPPER_BOUNDS_US.at(-1)! / 1000,
      atLeast: true,
    })
  })

  it("returns null for an empty distribution", () => {
    expect(histogramQuantile(null, 0.95)).toBeNull()
  })
})

describe("mergeHistograms", () => {
  it("reads the percentile of all events, not of per-window percentiles (audit F06)", () => {
    const windows = Array.from({ length: 9 }, () => histogramOf(new Array(100).fill(1)))
    windows.push(histogramOf([1000]))
    const merged = mergeHistograms(windows)
    expect(merged?.count).toBe(901)
    expect(histogramQuantile(merged, 0.95)?.valueMs).toBeCloseTo(1, 1)
    expect(merged?.maxMs).toBe(1000)
  })

  it("skips empty inputs and returns null when nothing remains", () => {
    expect(mergeHistograms([null, undefined])).toBeNull()
  })

  it("refuses a bucket that is not one of the contract's", () => {
    expect(() =>
      mergeHistograms([
        { count: 1, minMs: 1, maxMs: 1, buckets: [{ lowerUs: 1000, upperUs: 2000, count: 1 }] },
      ])
    ).toThrow(/not a shared contract bucket/)
  })
})

describe("distributionBins", () => {
  it("re-bins shared buckets onto one log2 axis and keeps every count", () => {
    const histogram = histogramOf([0.0005, 1, 1, 40, 5 * 3600 * 1000])!
    const bins = distributionBins(histogram.buckets)
    expect(bins).toHaveLength(DISTRIBUTION_BIN_COUNT)
    expect(bins.reduce((a, b) => a + b, 0)).toBe(5)
    expect(bins[0]).toBe(1)
    expect(bins[DISTRIBUTION_BIN_COUNT - 1]).toBe(1)
  })
})
