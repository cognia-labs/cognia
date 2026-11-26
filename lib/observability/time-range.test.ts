import {
  MULTI_DAY_RANGE_MS,
  RANGE_PRESETS,
  axisTimeFormat,
  MAX_BUCKETS,
  bucketBoundaries,
  bucketIndex,
  bucketWidthMs,
  bucketWindow,
  isValidCustomRange,
  customRange,
  pickBucketMs,
  presetDurationMs,
  resolveControlsRange,
  resolveRange,
} from "./time-range"

describe("time-range", () => {
  const NOW = 1_700_000_000_000

  it("exposes all presets in order", () => {
    expect(RANGE_PRESETS).toEqual(["5m", "15m", "1h", "6h", "24h", "7d", "30d"])
  })

  it("resolves relative presets ending at now", () => {
    const r = resolveRange("1h", NOW)
    expect(r.until).toBe(NOW)
    expect(r.since).toBe(NOW - 60 * 60_000)
    expect(r.preset).toBe("1h")
  })

  it("uses Date.now() when now is omitted", () => {
    const before = Date.now()
    const r = resolveRange("5m")
    expect(r.until).toBeGreaterThanOrEqual(before)
    expect(r.until - r.since).toBe(presetDurationMs("5m"))
  })

  it("maps each preset to its duration", () => {
    expect(presetDurationMs("5m")).toBe(300_000)
    expect(presetDurationMs("30d")).toBe(30 * 24 * 60 * 60_000)
  })

  it("normalizes custom range bounds regardless of order", () => {
    expect(customRange(200, 100)).toEqual({ since: 100, until: 200, preset: "custom" })
    expect(customRange(100, 200)).toEqual({ since: 100, until: 200, preset: "custom" })
  })

  describe("pickBucketMs", () => {
    it("snaps a 1h window to ~1m buckets for ~60 buckets", () => {
      const r = resolveRange("1h", NOW)
      expect(pickBucketMs(r)).toBe(60_000)
    })

    it("snaps a 5m window to a small step", () => {
      const r = resolveRange("5m", NOW)
      expect(pickBucketMs(r)).toBe(5_000)
    })

    it("widens in whole days past the largest step", () => {
      const day = 86_400_000
      expect(pickBucketMs(customRange(0, 30 * day))).toBe(day)
      expect(pickBucketMs(customRange(0, 365 * day))).toBe(7 * day)
    })

    it("covers a 1,100-day window with buckets instead of dropping its newest days (audit A09)", () => {
      const range = customRange(0, 1_100 * 86_400_000)
      const bucket = pickBucketMs(range)
      const boundaries = bucketBoundaries(range, bucket)
      expect(boundaries.length).toBeLessThanOrEqual(MAX_BUCKETS)
      // The last second of the window lands in the last bucket.
      expect(bucketIndex(range, bucket, range.until - 1_000)).toBe(boundaries.length - 1)
      expect(boundaries.at(-1)! + bucket).toBeGreaterThanOrEqual(range.until)
    })

    it("guards against zero-length ranges", () => {
      const r = customRange(NOW, NOW)
      expect(pickBucketMs(r)).toBeGreaterThan(0)
    })

    it("honors a custom target bucket count", () => {
      const r = resolveRange("1h", NOW)
      // Fewer target buckets → larger bucket size.
      expect(pickBucketMs(r, 10)).toBeGreaterThan(pickBucketMs(r, 60))
    })
  })

  describe("bucketBoundaries", () => {
    it("produces aligned, ascending boundaries covering the range", () => {
      expect(bucketBoundaries(customRange(1000, 4000), 1000)).toEqual([1000, 2000, 3000])
      // A partial last bucket.
      expect(bucketBoundaries(customRange(1000, 4500), 1000)).toEqual([1000, 2000, 3000, 4000])
    })

    it("returns at least one boundary for a zero-length range", () => {
      const r = customRange(500, 500)
      expect(bucketBoundaries(r, 1000)).toEqual([500])
    })

    it("refuses a bucket size that needs more buckets than a chart draws", () => {
      expect(() => bucketBoundaries(customRange(0, 10_000_000), 1)).toThrow(RangeError)
    })

    it("guards a non-positive bucket size", () => {
      const r = customRange(0, 3)
      expect(bucketBoundaries(r, 0)).toEqual([0, 1, 2])
    })
  })

  describe("bucketIndex", () => {
    const range = customRange(1000, 4000)
    it("assigns a time to its bucket and `until` to the last one", () => {
      expect(bucketIndex(range, 1000, 1000)).toBe(0)
      expect(bucketIndex(range, 1000, 2999)).toBe(1)
      expect(bucketIndex(range, 1000, 4000)).toBe(2)
    })
    it("puts times outside the range in no bucket", () => {
      expect(bucketIndex(range, 1000, 999)).toBe(-1)
      expect(bucketIndex(range, 1000, 4001)).toBe(-1)
    })
  })

  describe("bucketWidthMs", () => {
    it("is the full size except for the partial last bucket", () => {
      const range = customRange(0, 3_660_000)
      expect(bucketWidthMs(0, 300_000, range)).toBe(300_000)
      expect(bucketWidthMs(3_600_000, 300_000, range)).toBe(60_000)
    })
  })

  describe("resolveControlsRange", () => {
    it("slides relative presets with now", () => {
      const r = resolveControlsRange("1h", null, null, NOW)
      expect(r).toEqual({ since: NOW - 3_600_000, until: NOW, preset: "1h" })
    })

    it("freezes a complete custom range", () => {
      const r = resolveControlsRange("custom", 100, 200, NOW)
      expect(r).toEqual({ since: 100, until: 200, preset: "custom" })
    })

    it("falls back to 1h when custom bounds are incomplete", () => {
      const r = resolveControlsRange("custom", 100, null, NOW)
      expect(r.preset).toBe("1h")
      expect(r.until).toBe(NOW)
    })
  })

  describe("isValidCustomRange", () => {
    it("accepts a finite, strictly ordered pair", () => {
      expect(isValidCustomRange(100, 200)).toBe(true)
    })

    it("rejects reversed, zero-width, missing and non-finite bounds", () => {
      expect(isValidCustomRange(200, 100)).toBe(false)
      expect(isValidCustomRange(100, 100)).toBe(false)
      expect(isValidCustomRange(null, 100)).toBe(false)
      expect(isValidCustomRange(100, null)).toBe(false)
      expect(isValidCustomRange(Number.NaN, 100)).toBe(false)
      expect(isValidCustomRange(100, Number.POSITIVE_INFINITY)).toBe(false)
    })
  })

  describe("bucketWindow", () => {
    // Inclusive bounds, like the window read a drill runs. Audit A11: ending a
    // bucket at `t + size` pulled in the span that opened the next bucket.
    it("spans one bucket from its start, ending before the next bucket opens", () => {
      expect(bucketWindow(1_000, 500)).toEqual({ since: 1_000, until: 1_499 })
      expect(bucketWindow(1_000, 500, { until: 3_000 })).toEqual({ since: 1_000, until: 1_499 })
    })

    it("ends the last bucket exactly at the range, never past it", () => {
      expect(bucketWindow(1_000, 500, { until: 1_200 })).toEqual({ since: 1_000, until: 1_200 })
      // The range's `until` belongs to the last bucket (`bucketIndex`).
      expect(bucketWindow(1_000, 500, { until: 1_500 })).toEqual({ since: 1_000, until: 1_500 })
    })

    it("agrees with bucketIndex on every boundary", () => {
      const range = customRange(0, 2_000)
      for (const start of [0, 1_000]) {
        const window = bucketWindow(start, 1_000, range)
        for (const time of [window.since, window.until]) {
          expect(bucketIndex(range, 1_000, time)).toBe(start / 1_000)
        }
      }
    })

    it("never returns a window that starts after it ends", () => {
      expect(bucketWindow(1_000, 0)).toEqual({ since: 1_000, until: 1_000 })
      expect(bucketWindow(1_000, 500, { until: 900 })).toEqual({ since: 1_000, until: 1_000 })
    })
  })

  describe("axisTimeFormat", () => {
    it("is time-of-day within a day", () => {
      expect(axisTimeFormat(MULTI_DAY_RANGE_MS)).toEqual({ hour: "2-digit", minute: "2-digit" })
    })

    it("adds the date past 24h", () => {
      expect(axisTimeFormat(MULTI_DAY_RANGE_MS + 1)).toMatchObject({
        month: "short",
        day: "numeric",
        hour: "2-digit",
      })
    })

    it("drops the time past a week", () => {
      expect(axisTimeFormat(30 * MULTI_DAY_RANGE_MS)).toEqual({ month: "short", day: "numeric" })
    })
  })
})
