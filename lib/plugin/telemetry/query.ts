/**
 * The read half of plugin telemetry: the plugin detail Data tab's numbers.
 *
 * A window is 24 hourly buckets (`24h`), 28 six-hour buckets (`7d`) or 30
 * daily buckets (`30d`), ending with the bucket that holds `now`. Six-hour and
 * daily buckets follow the local clock (00/06/12/18 h, midnight), stepped
 * with local date arithmetic so a daylight-saving day is 23 or 25 hours long
 * rather than shifting every later bucket; each boundary is floored to the
 * epoch hour the stored rows are keyed by, which only moves it in a time zone
 * with a sub-hour offset.
 *
 * Results include deltas the recorder has not flushed yet, so a call made a
 * second ago is already counted.
 */

import {
  listPluginTelemetryRows,
  listTelemetryRowsSince,
  type PluginTelemetryChannel,
  type PluginTelemetryDelta,
} from "@/lib/db/plugin-telemetry"
import { addLatencyBuckets, emptyLatencyBuckets, latencyPercentile } from "./latency"
import { HOUR_MS, TELEMETRY_RETENTION_DAYS, getPluginTelemetryRecorder } from "./recorder"

export { TELEMETRY_RETENTION_DAYS }

export type PluginTelemetryRange = "24h" | "7d" | "30d"

export const PLUGIN_TELEMETRY_RANGES: readonly PluginTelemetryRange[] = ["24h", "7d", "30d"]

export interface PluginTelemetrySeriesPoint {
  /** Bucket start (ms). */
  start: number
  calls: number
  failures: number
}

export interface PluginTelemetryTotals {
  calls: number
  failures: number
  /** `(calls - failures) / calls`; `null` with no calls. */
  successRate: number | null
  /** Mean duration (ms); `null` with no calls. */
  avgMs: number | null
  p50: number | null
  p90: number | null
  p95: number | null
  p99: number | null
  /**
   * Calls in the window of the same length right before this one; `null` when
   * that window reaches past what telemetry keeps ({@link TELEMETRY_RETENTION_DAYS}),
   * so its calls are no longer known and no comparison can be made.
   */
  previousCalls: number | null
}

export interface PluginTelemetryByName {
  channel: PluginTelemetryChannel
  name: string
  calls: number
  failures: number
  /** This handler's share of the window's calls (0–1). */
  share: number
  p50: number | null
}

export interface PluginTelemetrySummary {
  pluginId: string
  range: PluginTelemetryRange
  /** Window start (ms, inclusive). */
  start: number
  /** Window end (ms, exclusive). */
  end: number
  series: PluginTelemetrySeriesPoint[]
  totals: PluginTelemetryTotals
  byName: PluginTelemetryByName[]
}

/** Rows and pending deltas share this shape. */
type TelemetryRecord = Pick<
  PluginTelemetryDelta,
  "hourStart" | "channel" | "name" | "calls" | "failures" | "totalMs" | "latencyBuckets"
>

export interface TelemetryWindow {
  start: number
  end: number
  /** Ascending bucket starts; bucket `i` ends at `bucketStarts[i + 1]` or `end`. */
  bucketStarts: number[]
}

function floorHour(at: number): number {
  return Math.floor(at / HOUR_MS) * HOUR_MS
}

/** The buckets of a window ending with the bucket that holds `now`. */
export function telemetryWindow(range: PluginTelemetryRange, now: number): TelemetryWindow {
  if (range === "24h") {
    const end = floorHour(now) + HOUR_MS
    const bucketStarts = Array.from({ length: 24 }, (_, index) => end - (24 - index) * HOUR_MS)
    return { start: bucketStarts[0], end, bucketStarts }
  }
  const boundary = new Date(now)
  boundary.setMinutes(0, 0, 0)
  const count = range === "7d" ? 28 : 30
  const step = (date: Date, direction: 1 | -1) => {
    if (range === "7d") date.setHours(date.getHours() + 6 * direction)
    else date.setDate(date.getDate() + direction)
  }
  if (range === "7d") boundary.setHours(Math.floor(boundary.getHours() / 6) * 6)
  else boundary.setHours(0)
  const cursor = new Date(boundary.getTime())
  step(cursor, 1)
  const end = floorHour(cursor.getTime())
  const starts: number[] = []
  const back = new Date(boundary.getTime())
  for (let index = 0; index < count; index += 1) {
    starts.push(floorHour(back.getTime()))
    step(back, -1)
  }
  starts.reverse()
  return { start: starts[0], end, bucketStarts: starts }
}

function bucketIndexOf(bucketStarts: readonly number[], at: number): number {
  let low = 0
  let high = bucketStarts.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (bucketStarts[mid] <= at) low = mid
    else high = mid - 1
  }
  return low
}

/** Summarize the records of one plugin for a window. Pure. */
export function summarizePluginTelemetry(
  pluginId: string,
  range: PluginTelemetryRange,
  records: readonly TelemetryRecord[],
  now: number
): PluginTelemetrySummary {
  const window = telemetryWindow(range, now)
  const length = window.end - window.start
  const previousStart = window.start - length
  const series = window.bucketStarts.map((start) => ({ start, calls: 0, failures: 0 }))
  const histogram = emptyLatencyBuckets()
  const byName = new Map<
    string,
    {
      channel: PluginTelemetryChannel
      name: string
      calls: number
      failures: number
      buckets: number[]
    }
  >()
  let calls = 0
  let failures = 0
  let totalMs = 0
  let previousCalls = 0

  for (const record of records) {
    if (record.hourStart >= previousStart && record.hourStart < window.start) {
      previousCalls += record.calls
      continue
    }
    if (record.hourStart < window.start || record.hourStart >= window.end) continue
    const point = series[bucketIndexOf(window.bucketStarts, record.hourStart)]
    point.calls += record.calls
    point.failures += record.failures
    calls += record.calls
    failures += record.failures
    totalMs += record.totalMs
    addLatencyBuckets(histogram, record.latencyBuckets)
    const key = `${record.channel}\u0000${record.name}`
    let entry = byName.get(key)
    if (!entry) {
      entry = {
        channel: record.channel,
        name: record.name,
        calls: 0,
        failures: 0,
        buckets: emptyLatencyBuckets(),
      }
      byName.set(key, entry)
    }
    entry.calls += record.calls
    entry.failures += record.failures
    addLatencyBuckets(entry.buckets, record.latencyBuckets)
  }

  return {
    pluginId,
    range,
    start: window.start,
    end: window.end,
    series,
    totals: {
      calls,
      failures,
      successRate: calls === 0 ? null : (calls - failures) / calls,
      avgMs: calls === 0 ? null : totalMs / calls,
      p50: latencyPercentile(histogram, 0.5),
      p90: latencyPercentile(histogram, 0.9),
      p95: latencyPercentile(histogram, 0.95),
      p99: latencyPercentile(histogram, 0.99),
      previousCalls:
        previousStart >= now - TELEMETRY_RETENTION_DAYS * 24 * HOUR_MS ? previousCalls : null,
    },
    byName: Array.from(byName.values())
      .map((entry) => ({
        channel: entry.channel,
        name: entry.name,
        calls: entry.calls,
        failures: entry.failures,
        share: calls === 0 ? 0 : entry.calls / calls,
        p50: latencyPercentile(entry.buckets, 0.5),
      }))
      .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)),
  }
}

/** A plugin's telemetry for one window, stored rows plus unflushed calls. */
export async function getPluginTelemetry(
  pluginId: string,
  range: PluginTelemetryRange,
  now: number = Date.now()
): Promise<PluginTelemetrySummary> {
  const window = telemetryWindow(range, now)
  const previousStart = window.start - (window.end - window.start)
  const rows = await listPluginTelemetryRows(pluginId, previousStart, window.end)
  const pending = getPluginTelemetryRecorder().pendingFor(pluginId)
  return summarizePluginTelemetry(pluginId, range, [...rows, ...pending], now)
}

/** One plugin's usage over a window, for recommendations and overviews. */
export interface PluginUsageSummary {
  pluginId: string
  calls: number
  failures: number
  /** Calls per channel. */
  byChannel: Record<PluginTelemetryChannel, number>
  /** Start of the latest hour with a call (ms). */
  lastActiveHour: number
}

/** Fold telemetry records of many plugins into per-plugin usage. Pure. */
export function summarizePluginUsage(
  records: ReadonlyArray<
    Pick<PluginTelemetryDelta, "pluginId" | "hourStart" | "channel" | "calls" | "failures">
  >,
  since: number
): PluginUsageSummary[] {
  const byPlugin = new Map<string, PluginUsageSummary>()
  for (const record of records) {
    if (record.hourStart < since || record.calls <= 0) continue
    let entry = byPlugin.get(record.pluginId)
    if (!entry) {
      entry = {
        pluginId: record.pluginId,
        calls: 0,
        failures: 0,
        byChannel: { tool: 0, api: 0, command: 0 },
        lastActiveHour: record.hourStart,
      }
      byPlugin.set(record.pluginId, entry)
    }
    entry.calls += record.calls
    entry.failures += record.failures
    entry.byChannel[record.channel] += record.calls
    if (record.hourStart > entry.lastActiveHour) entry.lastActiveHour = record.hourStart
  }
  return Array.from(byPlugin.values()).sort(
    (a, b) => b.calls - a.calls || a.pluginId.localeCompare(b.pluginId)
  )
}

/** Every plugin's usage over a window, stored rows plus unflushed calls. */
export async function listPluginUsageSummaries(
  range: PluginTelemetryRange = "30d",
  now: number = Date.now()
): Promise<PluginUsageSummary[]> {
  const { start } = telemetryWindow(range, now)
  const rows = await listTelemetryRowsSince(start)
  return summarizePluginUsage([...rows, ...getPluginTelemetryRecorder().pendingAll()], start)
}
