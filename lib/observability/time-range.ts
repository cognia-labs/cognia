/**
 * Time-range model for the observability dashboard.
 *
 * Generalizes the `windowToSince` switch that was inline in
 * `components/logging/agent-trace-stats-bar.tsx` into a reusable
 * relative-preset / absolute-custom range with Grafana-style bucket sizing.
 *
 * Pure module — no Dexie, no React. `now` is always injectable so tests are
 * deterministic (the project bans `Date.now()` in some contexts; here it's
 * the default-arg only).
 */

/** Grafana-style relative window presets. */
export type RangePreset = "5m" | "15m" | "1h" | "6h" | "24h" | "7d" | "30d"

/** Resolved absolute window. `preset === "custom"` means user-pinned bounds. */
export interface TimeRange {
  since: number
  until: number
  preset: RangePreset | "custom"
}

const PRESET_MS: Record<RangePreset, number> = {
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "6h": 6 * 60 * 60_000,
  "24h": 24 * 60 * 60_000,
  "7d": 7 * 24 * 60 * 60_000,
  "30d": 30 * 24 * 60 * 60_000,
}

/** Ordered preset list for rendering the picker. */
export const RANGE_PRESETS: readonly RangePreset[] = [
  "5m",
  "15m",
  "1h",
  "6h",
  "24h",
  "7d",
  "30d",
] as const

/** Window length in ms for a preset. */
export function presetDurationMs(preset: RangePreset): number {
  return PRESET_MS[preset]
}

/** Resolve a relative preset to absolute bounds ending at `now`. */
export function resolveRange(preset: RangePreset, now: number = Date.now()): TimeRange {
  return { since: now - PRESET_MS[preset], until: now, preset }
}

/** Build a pinned absolute range. Bounds are normalized so `since <= until`. */
export function customRange(since: number, until: number): TimeRange {
  const lo = Math.min(since, until)
  const hi = Math.max(since, until)
  return { since: lo, until: hi, preset: "custom" }
}

/**
 * Resolve the dashboard's persisted control state into an absolute range.
 * Relative presets slide with `now`; a "custom" preset with both bounds set
 * is frozen. A "custom" preset missing a bound falls back to the 1h preset.
 */
export function resolveControlsRange(
  preset: RangePreset | "custom",
  customSince: number | null,
  customUntil: number | null,
  now: number = Date.now()
): TimeRange {
  if (preset === "custom") {
    if (typeof customSince === "number" && typeof customUntil === "number") {
      return customRange(customSince, customUntil)
    }
    return resolveRange("1h", now)
  }
  return resolveRange(preset, now)
}

// Bucket sizes (ms) the picker snaps to, smallest → largest.
const BUCKET_STEPS_MS: readonly number[] = [
  1_000, // 1s
  5_000, // 5s
  10_000, // 10s
  30_000, // 30s
  60_000, // 1m
  300_000, // 5m
  900_000, // 15m
  3_600_000, // 1h
  21_600_000, // 6h
  86_400_000, // 1d
]

const DAY_MS = 86_400_000

/** The most buckets one chart draws; {@link pickBucketMs} never asks for more. */
export const MAX_BUCKETS = 1000

/**
 * Pick a bucket size that yields roughly `targetBuckets` buckets across the
 * range, snapped to a human-friendly step. Past the largest step it widens in
 * whole days, so a long custom range still covers its whole span — capping
 * the bucket count instead silently dropped the newest data (audit A09).
 * Always returns a positive ms.
 */
export function pickBucketMs(range: TimeRange, targetBuckets = 60): number {
  const span = Math.max(1, range.until - range.since)
  const target = Math.min(MAX_BUCKETS - 1, Math.max(1, targetBuckets))
  const ideal = span / target
  for (const step of BUCKET_STEPS_MS) {
    if (step >= ideal) return step
  }
  return Math.ceil(ideal / DAY_MS) * DAY_MS
}

/**
 * Bucket start boundaries spanning the whole range, aligned to `since`; the
 * last bucket may be partial and ends at `until`. Assign a time with
 * {@link bucketIndex}. A bucket size that would need more than
 * {@link MAX_BUCKETS} is a caller bug (use {@link pickBucketMs}), refused
 * rather than drawn without its newest buckets.
 */
export function bucketBoundaries(range: TimeRange, bucketMs: number): number[] {
  const safeBucket = Math.max(1, Math.floor(bucketMs))
  const span = Math.max(0, range.until - range.since)
  const count = Math.max(1, Math.ceil(span / safeBucket))
  if (count > MAX_BUCKETS) {
    throw new RangeError(`bucket size ${safeBucket} ms needs ${count} buckets`)
  }
  const out: number[] = []
  for (let i = 0; i < count; i++) out.push(range.since + i * safeBucket)
  return out
}

/**
 * The bucket `time` falls in, or `-1` outside `[since, until]`. The range is
 * inclusive of `until`, which belongs to the last bucket, not to a 1 ms
 * bucket of its own.
 */
export function bucketIndex(range: TimeRange, bucketMs: number, time: number): number {
  if (time < range.since || time > range.until) return -1
  const safeBucket = Math.max(1, Math.floor(bucketMs))
  const count = Math.max(1, Math.ceil(Math.max(0, range.until - range.since) / safeBucket))
  return Math.min(count - 1, Math.floor((time - range.since) / safeBucket))
}

/**
 * True when `since` / `until` describe a usable absolute window: both finite
 * and strictly ordered. The picker's Apply button gates on this — it used to
 * accept a reversed or zero-width pair and `customRange` silently swapped the
 * bounds, so a typo in "From" produced a different window than the one typed.
 */
export function isValidCustomRange(since: number | null, until: number | null): boolean {
  return (
    typeof since === "number" &&
    typeof until === "number" &&
    Number.isFinite(since) &&
    Number.isFinite(until) &&
    since < until
  )
}

/**
 * The absolute window one time-series point stands for, as the INCLUSIVE
 * `[since, until]` pair a window read (`queryByWindow`) and a pinned custom
 * range take — so the Explore list a chart click drills into shows exactly the
 * traces that point counted.
 *
 * A bucket holds `[t, t + bucketMs)` ({@link bucketIndex}), so its inclusive
 * end is `t + bucketMs - 1`: ending at `t + bucketMs` pulled in the span that
 * opened the NEXT bucket (audit A11). The last bucket is the exception — it
 * holds `until` itself — and ends exactly at the range's `until`, never past
 * it. A caller that omits `range` gets the full bucket.
 */
export function bucketWindow(
  bucketStart: number,
  bucketMs: number,
  range?: Pick<TimeRange, "until">
): { since: number; until: number } {
  const size = Math.max(1, Math.floor(bucketMs))
  const end = bucketStart + size
  if (range && end >= range.until) {
    return { since: bucketStart, until: Math.max(bucketStart, range.until) }
  }
  return { since: bucketStart, until: end - 1 }
}

/**
 * The time one bucket actually covers, in ms: the full size except for the
 * partial last bucket. A rate divides by this — dividing a 60 s tail by its
 * nominal 300 s drew 1/s as 0.2/s (audit A09).
 */
export function bucketWidthMs(
  bucketStart: number,
  bucketMs: number,
  range: Pick<TimeRange, "until">
): number {
  const size = Math.max(1, Math.floor(bucketMs))
  return Math.max(1, Math.min(bucketStart + size, range.until) - bucketStart)
}

/** Above this, a chart's time axis must say WHICH day each tick is on. */
export const MULTI_DAY_RANGE_MS = 86_400_000

/**
 * `Intl.DateTimeFormat` options for a time axis spanning `rangeMs`. A 7-day
 * window labelled only "14:00 … 14:00 … 14:00" is unreadable — every tick
 * repeats — so past {@link MULTI_DAY_RANGE_MS} the label carries the date, and
 * past a week only the date (hours stop meaning anything at that density).
 */
export type AxisTimeFormat = Pick<Intl.DateTimeFormatOptions, "month" | "day" | "hour" | "minute">

export function axisTimeFormat(rangeMs: number): AxisTimeFormat {
  if (rangeMs > 7 * MULTI_DAY_RANGE_MS) return { month: "short", day: "numeric" }
  if (rangeMs > MULTI_DAY_RANGE_MS) {
    return { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }
  }
  return { hour: "2-digit", minute: "2-digit" }
}
