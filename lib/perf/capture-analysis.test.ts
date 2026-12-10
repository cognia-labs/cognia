import {
  PERF_WIRE_VERSION,
  type PerfFrame,
  type PerfSourceDescriptor,
  type PerfSourceKind,
} from "./backend/types"
import type { PerformanceBudgetProfile } from "./budget-service"
import type { PerformanceCaptureRow } from "./capture-types"
import {
  captureCadenceMs,
  compareCaptures,
  evaluateCaptureAgainstBudget,
  expectedIntervals,
  readDecodedCapture,
  type DecodedCapture,
} from "./capture-analysis"
import { CHAT_TURN_PHASES } from "./chat-turn-performance"
import { getPerfMetric, PERF_METRIC_SCHEMA_VERSION, PERF_METRICS } from "./metric-catalog"
import { LatencyHistogramBuilder } from "./histogram"

const readFramesMock = jest.fn()
const readMetadataMock = jest.fn()
jest.mock("./capture-portability", () => ({
  readPerformanceCaptureFrames: (...args: unknown[]) => readFramesMock(...args),
  readPerformanceCaptureMetadata: (...args: unknown[]) => readMetadataMock(...args),
}))

function frame(index: number, fps: number | null, overrides: Partial<PerfFrame> = {}): PerfFrame {
  return {
    wireVersion: PERF_WIRE_VERSION,
    sourceId: "renderer:doc",
    targetId: "t",
    routingGeneration: 0,
    hostInstanceId: "doc",
    samplingSessionId: "session",
    sequence: index + 1,
    requestedIntervalMs: 1000,
    actualIntervalMs: 1000,
    monotonicElapsedMs: 1000,
    wallStartMs: index * 1000,
    wallEndMs: (index + 1) * 1000,
    collectionDurationMs: 1,
    missedTicks: 0,
    flags: { reset: false, discontinuity: false, counterReset: false, sourceRestarted: false },
    processes: [],
    runtime: {
      workers: 0,
      aliveTasks: 0,
      globalQueueDepth: 0,
      blockingThreads: 0,
      blockingQueueDepth: 0,
      spawnedTasksCount: 0,
      budgetForcedYieldCount: 0,
      workerStealCount: 0,
      workerParkCount: 0,
      workerOverflowCount: 0,
      busyPct: 0,
      perWorkerBusyPct: [],
    },
    topSpans: [],
    systemMemory: null,
    managed: [],
    observations: { "renderer.fps": fps },
    ...overrides,
  }
}

function row(id: string, frames: number, overrides: Partial<PerformanceCaptureRow> = {}) {
  return {
    id,
    status: "ready",
    purpose: "capture",
    sourceKind: "renderer" as PerfSourceKind,
    sourceId: "renderer:doc",
    hostInstanceId: "doc",
    targetId: "t",
    routingGeneration: 0,
    wireVersion: 1,
    metricSchemaVersion: PERF_METRIC_SCHEMA_VERSION,
    capabilityBits: "",
    startedAt: 0,
    updatedAt: frames * 1000,
    stoppedAt: frames * 1000,
    pinned: 0,
    payloadBytes: 0,
    attachmentBytes: 0,
    frameCount: frames,
    gapCount: 0,
    environmentDigest: "env-a",
    ...overrides,
  } satisfies PerformanceCaptureRow
}

function capture(
  id: string,
  values: (number | null)[],
  overrides: Partial<PerformanceCaptureRow> = {},
  metadata: DecodedCapture["metadata"] = {
    source: {
      kind: overrides.sourceKind ?? "renderer",
      runtimeKind: "browser",
      build: { profile: "production" },
      capabilities: [
        "renderer.fps",
        "renderer.long-task",
        "renderer.resource",
        "renderer.event-timing",
        "renderer.loaf",
        "renderer.frame-timing",
        "renderer.app-operations",
        "renderer.chat-latency",
      ],
    } as PerfSourceDescriptor,
    requestedCadenceMs: 1000,
    environment: null,
    budget: null,
  }
): DecodedCapture {
  return {
    row: row(id, values.length, overrides),
    frames: values.map((value, index) => frame(index, value)),
    metadata,
  }
}

const fps = getPerfMetric("renderer.fps")!

function budget(overrides: Partial<PerformanceBudgetProfile> = {}): PerformanceBudgetProfile {
  return {
    id: "b",
    name: "Smooth",
    version: 1,
    immutable: true,
    metricId: "renderer.fps",
    metricDefinitionVersion: 1,
    unit: "fps",
    sourceKind: "renderer",
    metricSchemaVersion: PERF_METRIC_SCHEMA_VERSION,
    requestedCadenceMs: 1000,
    aggregation: "median",
    direction: "higher",
    warningThreshold: 50,
    failureThreshold: 30,
    applicability: { runtimeKinds: ["browser"], buildProfiles: ["production"] },
    comparisonWindow: "interval",
    createdAt: 0,
    ...overrides,
  }
}

const steady = (value: number, count = 20) => Array.from({ length: count }, () => value)

describe("capture analysis", () => {
  it("derives cadence from metadata, else frames, and expected intervals from duration", () => {
    const decoded = capture("a", steady(60, 5))
    expect(captureCadenceMs(decoded)).toBe(1000)
    expect(captureCadenceMs({ ...decoded, metadata: null })).toBe(1000)
    // 10 s at 1 s cadence, though only 5 frames arrived.
    expect(expectedIntervals({ ...decoded, row: { ...decoded.row, stoppedAt: 10_000 } })).toBe(10)
  })

  it("shows an older-schema capture's coverage as unknown and never gives it a verdict", () => {
    const old = capture("old", steady(60), { metricSchemaVersion: PERF_METRIC_SCHEMA_VERSION - 1 })
    expect(expectedIntervals(old)).toBeNull()
    const result = compareCaptures(old, capture("new", steady(60)), fps)
    expect(result.eligibility.eligible).toBe(false)
    expect(result.eligibility.reasons).toEqual(
      expect.arrayContaining(["coverage-unknown", "metric-schema-mismatch"])
    )
    // Even against a budget pinned to the old schema, the old capture has no denominator.
    expect(
      evaluateCaptureAgainstBudget(
        old,
        budget({ metricSchemaVersion: PERF_METRIC_SCHEMA_VERSION - 1 })
      )
    ).toMatchObject({ verdict: "insufficient-data", reason: "coverage-unknown" })
  })

  it("compares like-for-like captures and reports the statistics", () => {
    const result = compareCaptures(capture("a", steady(60)), capture("b", steady(45)), fps)
    expect(result.eligibility.eligible).toBe(true)
    expect(result.comparison.baseline.median).toBe(60)
    expect(result.comparison.candidate.median).toBe(45)
    expect(result.comparison.absoluteDelta).toBe(-15)
  })

  it("keeps the statistics but lists why a pair is not comparable", () => {
    const short = capture("a", steady(60, 5))
    const reloaded = capture("b", steady(45))
    reloaded.frames[10] = { ...reloaded.frames[10], hostInstanceId: "doc-2" }
    const otherEnv = { ...reloaded, row: { ...reloaded.row, environmentDigest: "env-b" } }
    const result = compareCaptures(short, otherEnv, fps)
    expect(result.eligibility.eligible).toBe(false)
    expect(result.eligibility.reasons).toEqual(
      expect.arrayContaining([
        "minimum-valid-intervals",
        "discontinuous-incarnation",
        "environment-mismatch",
      ])
    )
    expect(result.comparison.candidate.median).toBe(45)
    expect(
      compareCaptures(short, otherEnv, fps, { environmentMismatchAccepted: true }).eligibility
        .reasons
    ).not.toContain("environment-mismatch")
  })

  it("counts unmeasured intervals as invalid, not as zeros", () => {
    const gappy = capture("b", [...steady(45, 15), null, null, null, null, null])
    const result = compareCaptures(capture("a", steady(60)), gappy, fps)
    expect(result.candidate.validIntervals).toBe(15)
    expect(result.comparison.candidate.median).toBe(45)
    expect(result.eligibility.reasons).toContain("minimum-coverage")
  })

  describe("event metrics in quiet intervals (audit X12)", () => {
    const longTaskMax = getPerfMetric("renderer.long-task.max-ms")!
    // The 2026-11-27 browser run: 13 intervals, a long task in 6 of them.
    const browserRun: Record<number, number> = { 0: 320, 2: 760, 4: 410, 7: 980, 9: 260, 12: 540 }
    const longTasks = (id: string, count: number, maxByInterval: Record<number, number>) => {
      const decoded = capture(id, steady(60, count))
      decoded.frames = decoded.frames.map((item, index) => ({
        ...item,
        observations: {
          ...item.observations,
          "renderer.long-task.count": index in maxByInterval ? 1 : 0,
          "renderer.long-task.max.ms": maxByInterval[index] ?? null,
        },
      }))
      return decoded
    }

    it("covers every measured interval and reports the few samples as the reason", () => {
      const run = longTasks("a", 13, browserRun)
      const result = compareCaptures(run, longTasks("b", 13, browserRun), longTaskMax)
      // It used to read 6/13 valid (46%) and fail the coverage rule.
      expect(result.baseline).toMatchObject({
        validIntervals: 13,
        expectedIntervals: 13,
        samples: 6,
      })
      expect(result.eligibility).toMatchObject({
        eligible: false,
        reasons: ["minimum-samples"],
        baselineCoverage: 1,
      })
      // The statistics are over the intervals that had a long task.
      expect(result.comparison.baseline).toMatchObject({ count: 6, median: 475, p95: 925 })
      const verdict = evaluateCaptureAgainstBudget(
        run,
        budget({
          metricId: longTaskMax.id,
          metricDefinitionVersion: longTaskMax.definitionVersion,
          unit: "ms",
          requestedCadenceMs: 1000,
          direction: "lower",
          warningThreshold: 200,
          failureThreshold: 400,
        })
      )
      expect(verdict).toMatchObject({
        verdict: "insufficient-data",
        reason: "minimum-samples",
        samples: 6,
        validIntervals: 13,
      })
    })

    it("compares two quiet captures once each holds 10 samples", () => {
      const every = (count: number, step: number, ms: number) =>
        Object.fromEntries(
          Array.from({ length: count }, (_, index) => index)
            .filter((index) => index % step === 0)
            .map((index) => [index, ms])
        )
      // A long task in every other interval of 20: 10 samples, full coverage.
      const result = compareCaptures(
        longTasks("a", 20, every(20, 2, 80)),
        longTasks("b", 20, every(20, 2, 120)),
        longTaskMax
      )
      expect(result.eligibility).toMatchObject({ eligible: true, reasons: [] })
      expect(result.comparison.absoluteDelta).toBe(40)
    })

    it("counts chat-phase intervals without a turn as covered and merges only real turns", () => {
      const turn = PERF_METRICS.find(
        (metric) => metric.distribution === CHAT_TURN_PHASES.turn.distribution
      )!
      const histogram = (samples: number[]) => {
        const builder = new LatencyHistogramBuilder()
        for (const ms of samples) builder.record(ms)
        return builder.build()!
      }
      const chat = (id: string) => {
        const decoded = capture(id, steady(60))
        decoded.frames = decoded.frames.map((item, index) => ({
          ...item,
          observations: { ...item.observations, "renderer.user-timing.count": index < 4 ? 3 : 0 },
          // Four turns of 3 s in the first four intervals; the rest are quiet.
          ...(index < 4
            ? {
                distributions: { [CHAT_TURN_PHASES.turn.distribution]: histogram(steady(3000, 3)) },
              }
            : {}),
        }))
        return decoded
      }
      const result = compareCaptures(chat("a"), chat("b"), turn)
      expect(result.baseline).toMatchObject({ validIntervals: 20, samples: 12 })
      expect(result.eligibility).toMatchObject({ eligible: true, reasons: [] })
      expect(result.comparison.baseline.median).toBeGreaterThan(2500)
    })
  })

  it("merges interval histograms before reading a latency percentile (audit F06)", () => {
    const inputDelay = getPerfMetric("renderer.event.input-delay-p95-ms")!
    const histogram = (samples: number[]) => {
      const builder = new LatencyHistogramBuilder()
      for (const ms of samples) builder.record(ms)
      return builder.build()!
    }
    // 19 quiet intervals of 1 ms events and one interval with a single 1 s event.
    const latency = (id: string) => {
      const decoded = capture(id, steady(60))
      decoded.frames = decoded.frames.map((item, index) => ({
        ...item,
        distributions: {
          "renderer.event.input-delay.ms": histogram(index === 19 ? [1000] : steady(1, 100)),
        },
      }))
      return decoded
    }
    const result = compareCaptures(latency("a"), latency("b"), inputDelay)
    // A p95 of the 20 per-interval p95s would read ~51 ms; all 1901 events read 1 ms.
    expect(result.comparison.baseline).toMatchObject({
      count: 1901,
      mad: null,
      atLeast: false,
    })
    // Bucket midpoints: within the shared buckets' resolution of 1 ms.
    expect(result.comparison.baseline.p95).toBeCloseTo(1, 1)
    expect(result.comparison.baseline.median).toBeCloseTo(1, 1)
    expect(result.baseline.validIntervals).toBe(20)
    const verdict = evaluateCaptureAgainstBudget(
      latency("a"),
      budget({
        metricId: inputDelay.id,
        metricDefinitionVersion: inputDelay.definitionVersion,
        unit: "ms",
        aggregation: "p95",
        direction: "lower",
        warningThreshold: 50,
        failureThreshold: 100,
      })
    )
    expect(verdict.verdict).toBe("pass")
    expect(verdict.value).toBeCloseTo(1, 1)
  })

  it("returns pass / warn / fail against an applicable budget", () => {
    expect(evaluateCaptureAgainstBudget(capture("a", steady(58)), budget()).verdict).toBe("pass")
    expect(evaluateCaptureAgainstBudget(capture("a", steady(40)), budget()).verdict).toBe("warn")
    const fail = evaluateCaptureAgainstBudget(capture("a", steady(20)), budget())
    expect(fail).toMatchObject({ verdict: "fail", value: 20, validIntervals: 20 })
  })

  it("refuses a verdict on too little data, a mismatch or a foreign environment", () => {
    expect(evaluateCaptureAgainstBudget(capture("a", steady(58, 5)), budget())).toMatchObject({
      verdict: "insufficient-data",
      reason: "minimum-valid-intervals",
    })
    expect(
      evaluateCaptureAgainstBudget(capture("a", steady(58)), budget({ requestedCadenceMs: 2000 }))
    ).toMatchObject({ verdict: "incomparable", reason: "metadata-mismatch" })
    const devBudget = budget({
      applicability: { runtimeKinds: ["browser"], buildProfiles: ["development"] },
    })
    expect(evaluateCaptureAgainstBudget(capture("a", steady(58)), devBudget)).toMatchObject({
      verdict: "incomparable",
      reason: "environment-mismatch",
      environmentMatches: false,
    })
    expect(
      evaluateCaptureAgainstBudget(capture("a", steady(58)), devBudget, {
        environmentMismatchAccepted: true,
      }).verdict
    ).toBe("pass")
    expect(
      evaluateCaptureAgainstBudget(capture("a", steady(58)), budget({ metricId: "gone" }))
    ).toMatchObject({ verdict: "incomparable", reason: "unknown-metric" })
  })

  it("decodes a stored capture only when it exists and is ready", async () => {
    const stored = row("a", 3)
    const get = jest.fn(async (id: string) =>
      id === "a" ? stored : id === "recording" ? { ...stored, status: "recording" } : undefined
    )
    const db = { performanceCaptures: { get } } as never
    readFramesMock.mockResolvedValue([frame(0, 60)])
    readMetadataMock.mockResolvedValue(null)
    const input = { db, localAccountId: "acc", targetDatabase: "db", key: new Uint8Array(32) }
    await expect(readDecodedCapture({ ...input, captureId: "a" })).resolves.toEqual({
      row: stored,
      frames: [frame(0, 60)],
      metadata: null,
    })
    await expect(readDecodedCapture({ ...input, captureId: "missing" })).rejects.toThrow(
      "performance-capture-not-found"
    )
    await expect(readDecodedCapture({ ...input, captureId: "recording" })).rejects.toThrow(
      "performance-capture-not-ready"
    )
  })

  it("refuses comparison and budget pass when the capture source lacks required metric capabilities (audit UI24)", () => {
    const tokioBusy = getPerfMetric("host.runtime.busy-pct")!
    const nodeSource: PerfSourceDescriptor = {
      wireVersion: PERF_WIRE_VERSION,
      sourceId: "host:node",
      kind: "host",
      hostInstanceId: "node-1",
      runtimeKind: "node-headless",
      build: { version: "0.1.0", commit: null, profile: "production" },
      metricSchemaVersion: PERF_METRIC_SCHEMA_VERSION,
      capabilities: ["host.process.cpu", "host.process.memory", "node.cpu"],
      clock: { kind: "host-monotonic", originWallMs: 0 },
      connection: { state: "live", changedAtMs: 0, detail: null },
    }
    const nodeCapture = (id: string): DecodedCapture => ({
      row: row(id, 12, { sourceKind: "host", sourceId: "host:node", hostInstanceId: "node-1" }),
      frames: Array.from({ length: 12 }, (_, index) =>
        frame(index, null, { sourceId: "host:node", observations: {} })
      ),
      metadata: {
        source: nodeSource,
        requestedCadenceMs: 1000,
        environment: null,
        budget: null,
      },
    })
    const compared = compareCaptures(nodeCapture("a"), nodeCapture("b"), tokioBusy)
    expect(compared.eligibility.eligible).toBe(false)
    expect(compared.eligibility.reasons).toContain("unsupported-metric")
    expect(compared.eligibility.baselineCoverage).toBe(0)

    const verdict = evaluateCaptureAgainstBudget(
      nodeCapture("a"),
      budget({
        metricId: tokioBusy.id,
        unit: tokioBusy.unit,
        sourceKind: "host",
        direction: "lower",
        warningThreshold: 70,
        failureThreshold: 90,
        applicability: { runtimeKinds: ["node-headless"], buildProfiles: ["production"] },
      })
    )
    expect(verdict).toMatchObject({ verdict: "incomparable", reason: "unsupported-metric" })
  })
})
