/** @jest-environment jsdom */

import type { PluginTelemetryDelta } from "@/lib/db/plugin-telemetry"
import { latencyBucketIndex, emptyLatencyBuckets } from "./latency"
import {
  getPluginTelemetry,
  listPluginUsageSummaries,
  summarizePluginTelemetry,
  summarizePluginUsage,
  telemetryWindow,
} from "./query"
import {
  HOUR_MS,
  TELEMETRY_RETENTION_DAYS,
  __resetPluginTelemetryForTesting,
  getPluginTelemetryRecorder,
} from "./recorder"

jest.mock("@/lib/db/plugin-telemetry", () => ({
  listPluginTelemetryRows: jest.fn(async () => []),
  listTelemetryRowsSince: jest.fn(async () => []),
  mergePluginTelemetryDeltas: jest.fn(async () => undefined),
  prunePluginTelemetry: jest.fn(async () => 0),
}))
import { listPluginTelemetryRows, listTelemetryRowsSince } from "@/lib/db/plugin-telemetry"

// Expectations are built with local-time `Date` constructors, so they hold in
// whatever zone the runner uses (with a whole-hour offset).
afterEach(() => __resetPluginTelemetryForTesting())

function histogramAt(durationMs: number, count: number): number[] {
  const buckets = emptyLatencyBuckets()
  buckets[latencyBucketIndex(durationMs)] = count
  return buckets
}

function record(
  hourStart: number,
  overrides: Partial<PluginTelemetryDelta> = {}
): PluginTelemetryDelta {
  return {
    pluginId: "p",
    hourStart,
    channel: "tool",
    name: "run",
    calls: 1,
    failures: 0,
    totalMs: 10,
    latencyBuckets: histogramAt(10, overrides.calls ?? 1),
    ...overrides,
  }
}

describe("telemetryWindow", () => {
  const now = new Date(2026, 11, 18, 14, 25).getTime() // local time

  it("24h: 24 hourly buckets ending with the current hour", () => {
    const window = telemetryWindow("24h", now)
    expect(window.bucketStarts).toHaveLength(24)
    expect(window.end).toBe(new Date(2026, 11, 18, 15).getTime())
    expect(window.start).toBe(new Date(2026, 11, 17, 15).getTime())
    expect(window.bucketStarts[1] - window.bucketStarts[0]).toBe(HOUR_MS)
  })

  it("7d: 28 six-hour buckets on the local 00/06/12/18 grid", () => {
    const window = telemetryWindow("7d", now)
    expect(window.bucketStarts).toHaveLength(28)
    expect(window.bucketStarts.at(-1)).toBe(new Date(2026, 11, 18, 12).getTime())
    expect(window.end).toBe(new Date(2026, 11, 18, 18).getTime())
    expect(window.start).toBe(new Date(2026, 11, 11, 18).getTime())
  })

  it("30d: 30 local days ending today, each as long as that local day", () => {
    const window = telemetryWindow("30d", new Date(2026, 2, 20, 9).getTime())
    expect(window.bucketStarts).toHaveLength(30)
    expect(window.end).toBe(new Date(2026, 2, 21).getTime())
    expect(window.bucketStarts.at(-1)).toBe(new Date(2026, 2, 20).getTime())
    // Every bucket is one local day: 23 or 25 hours across a DST change.
    for (let index = 0; index < 29; index += 1) {
      const start = new Date(window.bucketStarts[index])
      const next = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1)
      expect(window.bucketStarts[index + 1]).toBe(next.getTime())
    }
  })
})

describe("summarizePluginTelemetry", () => {
  const now = new Date(2026, 11, 18, 14, 25).getTime()
  const window = telemetryWindow("24h", now)

  it("bins records into the series and totals, with percentiles and the previous window", () => {
    const summary = summarizePluginTelemetry(
      "p",
      "24h",
      [
        record(window.bucketStarts[0], { calls: 4, failures: 1, totalMs: 40 }),
        record(window.bucketStarts[23], {
          calls: 6,
          totalMs: 6_000,
          latencyBuckets: histogramAt(1_200, 6),
        }),
        record(window.bucketStarts[23], {
          channel: "api",
          name: "storage.get",
          calls: 10,
          totalMs: 20,
          latencyBuckets: histogramAt(2, 10),
        }),
        // Previous window, and outside both.
        record(window.start - HOUR_MS, { calls: 7 }),
        record(window.start - 30 * HOUR_MS, { calls: 100 }),
      ],
      now
    )

    expect(summary.start).toBe(window.start)
    expect(summary.end).toBe(window.end)
    expect(summary.series).toHaveLength(24)
    expect(summary.series[0]).toEqual({ start: window.bucketStarts[0], calls: 4, failures: 1 })
    expect(summary.series[23]).toEqual({ start: window.bucketStarts[23], calls: 16, failures: 0 })
    expect(summary.totals).toMatchObject({
      calls: 20,
      failures: 1,
      successRate: 19 / 20,
      avgMs: 6_060 / 20,
      previousCalls: 7,
    })
    // 10 calls < 5 ms, 4 in [8, 12), 6 in [1000, 1500): the median sits in the first bucket.
    expect(summary.totals.p50).toBeCloseTo(5)
    expect(summary.totals.p90).toBeGreaterThanOrEqual(1_000)
    expect(summary.totals.p99).toBeLessThanOrEqual(1_500)
    // Equal calls: ordered by name.
    expect(summary.byName).toEqual([
      expect.objectContaining({ channel: "tool", name: "run", calls: 10, failures: 1, share: 0.5 }),
      expect.objectContaining({ channel: "api", name: "storage.get", calls: 10, share: 0.5 }),
    ])
  })

  it("reports null rates and percentiles for an idle window", () => {
    const summary = summarizePluginTelemetry("p", "7d", [], now)
    expect(summary.series).toHaveLength(28)
    expect(summary.series.every((point) => point.calls === 0)).toBe(true)
    expect(summary.totals).toEqual({
      calls: 0,
      failures: 0,
      successRate: null,
      avgMs: null,
      p50: null,
      p90: null,
      p95: null,
      p99: null,
      previousCalls: 0,
    })
    expect(summary.byName).toEqual([])
  })
})

describe("the window before (U07)", () => {
  const now = new Date(2026, 11, 18, 14, 25).getTime()
  const DAY = 24 * HOUR_MS

  // One call a day for the 60 days before `now`, then the 30-day prune.
  const daily = Array.from({ length: 60 }, (_, day) => record(floorDay(now - (day + 1) * DAY)))
  function floorDay(at: number): number {
    const date = new Date(at)
    date.setHours(12, 0, 0, 0)
    return date.getTime()
  }
  const pruned = daily.filter((row) => row.hourStart >= now - TELEMETRY_RETENTION_DAYS * DAY)

  it.each([
    ["24h", 1],
    ["7d", 7],
  ] as const)(
    "compares %s with the window before, which telemetry still keeps",
    (range, expected) => {
      expect(summarizePluginTelemetry("p", range, daily, now).totals.previousCalls).toBe(expected)
      expect(summarizePluginTelemetry("p", range, pruned, now).totals.previousCalls).toBe(expected)
    }
  )

  it("does not call the 30 days before the last 30 zero once they are pruned", () => {
    // The window ends today, which had no call yet: the 29 days before it count.
    expect(summarizePluginTelemetry("p", "30d", daily, now).totals).toMatchObject({
      calls: 29,
      previousCalls: null,
    })
    expect(summarizePluginTelemetry("p", "30d", pruned, now).totals).toMatchObject({
      calls: 29,
      previousCalls: null,
    })
  })
})

describe("getPluginTelemetry", () => {
  it("reads the window and the window before it, and counts unflushed calls", async () => {
    const now = new Date(2026, 11, 18, 14, 25).getTime()
    const window = telemetryWindow("24h", now)
    jest
      .mocked(listPluginTelemetryRows)
      .mockResolvedValueOnce([
        { id: "x", updatedAt: 0, ...record(window.bucketStarts[5], { calls: 2 }) },
      ])
    getPluginTelemetryRecorder().record({
      pluginId: "p",
      channel: "tool",
      name: "run",
      durationMs: 5,
      ok: false,
      at: now,
    })
    getPluginTelemetryRecorder().record({
      pluginId: "other",
      channel: "tool",
      name: "run",
      durationMs: 5,
      ok: true,
      at: now,
    })

    const summary = await getPluginTelemetry("p", "24h", now)

    expect(listPluginTelemetryRows).toHaveBeenCalledWith(
      "p",
      window.start - (window.end - window.start),
      window.end
    )
    expect(summary.totals).toMatchObject({ calls: 3, failures: 1 })
    expect(summary.series[23]).toMatchObject({ calls: 1, failures: 1 })
  })
})

describe("plugin usage summaries", () => {
  it("folds rows per plugin and channel since a time, busiest first", () => {
    expect(
      summarizePluginUsage(
        [
          record(10, { pluginId: "a", calls: 2, failures: 1 }),
          record(20, { pluginId: "a", channel: "command", calls: 1 }),
          record(30, { pluginId: "b", channel: "api", calls: 9 }),
          record(1, { pluginId: "c", calls: 50 }),
          record(40, { pluginId: "d", calls: 0 }),
        ],
        5
      )
    ).toEqual([
      {
        pluginId: "b",
        calls: 9,
        failures: 0,
        byChannel: { tool: 0, api: 9, command: 0 },
        lastActiveHour: 30,
      },
      {
        pluginId: "a",
        calls: 3,
        failures: 1,
        byChannel: { tool: 2, api: 0, command: 1 },
        lastActiveHour: 20,
      },
    ])
  })

  it("reads every plugin's rows since the window start plus unflushed calls", async () => {
    const now = new Date(2026, 11, 18, 14, 25).getTime()
    jest
      .mocked(listTelemetryRowsSince)
      .mockResolvedValueOnce([
        { id: "x", updatedAt: 0, ...record(now - HOUR_MS, { pluginId: "a" }) },
      ])
    getPluginTelemetryRecorder().record({
      pluginId: "a",
      channel: "command",
      name: "go",
      durationMs: 1,
      ok: true,
      at: now,
    })
    const usage = await listPluginUsageSummaries("30d", now)
    expect(listTelemetryRowsSince).toHaveBeenCalledWith(telemetryWindow("30d", now).start)
    expect(usage).toEqual([
      expect.objectContaining({
        pluginId: "a",
        calls: 2,
        byChannel: { tool: 1, api: 0, command: 1 },
      }),
    ])
  })
})
