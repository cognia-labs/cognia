import {
  bucketSpans,
  costSeries,
  countTurnOutcomes,
  errorRateSeries,
  latencyPercentileSeries,
  logicalTurns,
  requestRateSeries,
  tokenSeries,
  turnOutcome,
  windowKpis,
} from "./aggregate-series"
import { customRange, pickBucketMs } from "./time-range"
import { makeSpan } from "./fixtures"

/** The root span of an agent turn — the only kind of root the turn measures count. */
function agentRoot(partial: Parameters<typeof makeSpan>[0] = {}) {
  return makeSpan({ operationName: "invoke_agent", ...partial })
}

/** A turn: a root span and its children, all in one trace. */
function turn(
  traceId: string,
  root: Parameters<typeof makeSpan>[0],
  children: Parameters<typeof makeSpan>[0][] = []
) {
  const rootSpan = makeSpan({
    operationName: "invoke_agent",
    ...root,
    traceId,
    spanId: `${traceId}-root`,
  })
  return [
    rootSpan,
    ...children.map((child, index) =>
      makeSpan({
        startTime: rootSpan.startTime + index + 1,
        ...child,
        traceId,
        spanId: `${traceId}-child-${index}`,
        parentSpanId: rootSpan.spanId,
      })
    ),
  ]
}

describe("aggregate-series", () => {
  it("deduplicates mirrored measurements before bucketing and excludes unknown latency from quantiles", () => {
    const root = agentRoot({
      spanId: "r",
      traceId: "t",
      startTime: 100,
      durationMs: 100,
      costUsdEstimate: 1,
    })
    const mirror = makeSpan({
      spanId: "m",
      traceId: "t",
      startTime: 1100,
      durationMs: 0,
      costUsdEstimate: 1,
      metadata: { accountingParentSpanId: "r", latencyKnown: false },
    })
    expect(
      costSeries([root, mirror], customRange(0, 2000), 1000).points.map((point) => point.costUsd)
    ).toEqual([1, 0])
    expect(logicalTurns([root, mirror])).toHaveLength(1)
    expect(latencyPercentileSeries([root, mirror], customRange(0, 2000), 2000).points[0].p50).toBe(
      100
    )
  })

  // 3 buckets of 1s each: [0,1000), [1000,2000), [2000,3000]
  const range = customRange(0, 3000)
  const bucketMs = 1000

  const spans = [
    agentRoot({ startTime: 100, durationMs: 50, costUsdEstimate: 0.01 }),
    agentRoot({ startTime: 200, durationMs: 150, costUsdEstimate: 0.02, errorMessage: "x" }),
    agentRoot({ startTime: 2500, durationMs: 300, costUsdEstimate: 0.05 }),
  ]

  describe("bucketSpans", () => {
    it("aligns spans to fixed boundaries", () => {
      const buckets = bucketSpans(spans, range, bucketMs)
      expect(buckets.map((bucket) => bucket.length)).toEqual([2, 0, 1])
    })

    it("puts a span at the inclusive end in the last bucket and skips out-of-range spans", () => {
      expect(bucketSpans([makeSpan({ startTime: 3000 })], range, bucketMs)[2]).toHaveLength(1)
      const buckets = bucketSpans([makeSpan({ startTime: 99_999 })], range, bucketMs)
      expect(buckets.every((b) => b.length === 0)).toBe(true)
    })
  })

  describe("costSeries", () => {
    it("sums cost per bucket and emits empty buckets as 0", () => {
      const s = costSeries(spans, range, bucketMs)
      expect(s.points.map((p) => p.costUsd)).toEqual([0.03, 0, 0.05])
      expect(s.points[0].t).toBe(0)
    })
  })

  describe("tokenSeries", () => {
    it("splits tokens by class", () => {
      const withTokens = [
        makeSpan({
          startTime: 100,
          usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 3, cacheCreationTokens: 1 },
        }),
      ]
      const s = tokenSeries(withTokens, range, bucketMs)
      expect(s.points[0]).toMatchObject({ input: 10, output: 4, cacheRead: 3, cacheCreation: 1 })
      expect(s.points[1]).toMatchObject({ input: 0, output: 0 })
    })
  })

  describe("logical turns", () => {
    it("counts a turn with three child spans once (audit F07)", () => {
      const withChildren = turn("t1", { startTime: 100, durationMs: 900 }, [
        { operationName: "chat", durationMs: 400 },
        { operationName: "execute_tool", toolName: "Read", errorMessage: "denied" },
        { operationName: "execute_tool", toolName: "Edit", durationMs: 5 },
      ])
      expect(logicalTurns(withChildren)).toHaveLength(1)
      expect(requestRateSeries(withChildren, range, bucketMs).points[0].count).toBe(1)
      // A failed tool inside a turn that succeeded does not fail the turn.
      expect(errorRateSeries(withChildren, range, bucketMs).points[0]).toMatchObject({
        errors: 0,
        total: 1,
        errorRate: 0,
      })
      expect(latencyPercentileSeries(withChildren, range, bucketMs).points[0].p95).toBe(900)
      expect(windowKpis(withChildren, range)).toMatchObject({
        totalSpans: 4,
        toolCalls: 2,
        toolFailures: 1,
        turns: { succeeded: 1, failed: 0 },
      })
    })

    it("reads each outcome off the root span", () => {
      expect(turnOutcome(makeSpan({ status: "pending" }))).toBe("pending")
      expect(turnOutcome(makeSpan({ status: "incomplete" }))).toBe("incomplete")
      expect(turnOutcome(makeSpan({ finishReasons: ["interrupted"] }))).toBe("cancelled")
      expect(turnOutcome(makeSpan({ errorType: "turn_error" }))).toBe("failed")
      expect(turnOutcome(makeSpan({ status: "error" }))).toBe("failed")
      expect(turnOutcome(makeSpan({ finishReasons: ["end_turn"] }))).toBe("succeeded")
    })

    // Audit F02: any parentless span used to be a turn, so one successful chat
    // turn beside one failed standalone retrieval read as 2 turns, 50% failed.
    it("counts only agent-turn roots, not standalone operations", () => {
      const window = [
        ...turn("chat", { startTime: 100 }),
        makeSpan({
          traceId: "rag",
          operationName: "retrieval",
          surface: "retrieval",
          startTime: 200,
          errorType: "RetrievalError",
          status: "error",
        }),
        makeSpan({
          traceId: "mcp",
          operationName: "execute_tool",
          surface: "mcp",
          startTime: 300,
          status: "error",
        }),
        makeSpan({
          traceId: "wf",
          operationName: "invoke_workflow",
          surface: "workflow",
          startTime: 400,
        }),
        makeSpan({ traceId: "title", operationName: "chat", startTime: 500 }),
      ]
      expect(logicalTurns(window).map((t) => t.traceId)).toEqual(["chat"])
      expect(windowKpis(window, range)).toMatchObject({
        errorRate: 0,
        turns: { succeeded: 1, failed: 0 },
      })
      expect(requestRateSeries(window, range, bucketMs).points[0].count).toBe(1)
    })

    it("does not count Squad review or recovery bookkeeping as a turn", () => {
      const bookkeeping = [
        agentRoot({ traceId: "review", metadata: { role: "squad-review" } }),
        agentRoot({ traceId: "recovery", metadata: { role: "squad-recovery" } }),
      ]
      expect(logicalTurns(bookkeeping)).toEqual([])
      expect(logicalTurns([agentRoot({ metadata: { role: "squad-run" } })])).toHaveLength(1)
    })

    it("accepts the turns of the complete traces when the spans were narrowed", () => {
      const whole = turn("t", { startTime: 100, errorType: "x" }, [
        { operationName: "execute_tool" },
      ])
      const childOnly = whole.slice(1)
      const turns = logicalTurns(whole)
      expect(windowKpis(childOnly, range).turns.failed).toBe(0)
      expect(windowKpis(childOnly, range, turns).turns.failed).toBe(1)
      expect(errorRateSeries(childOnly, range, bucketMs, turns).points[0].errors).toBe(1)
    })

    it("leaves a trace whose root started before the window to that window", () => {
      const children = [makeSpan({ traceId: "old", parentSpanId: "old-root", startTime: 500 })]
      expect(logicalTurns(children)).toEqual([])
    })

    it("keeps unknown latency out of the distribution but in the error denominator (audit A02)", () => {
      const unknown = agentRoot({
        startTime: 100,
        durationMs: 0,
        errorType: "provider_error",
        metadata: { latencyKnown: false },
      })
      const known = agentRoot({ startTime: 200, durationMs: 800 })
      const kpis = windowKpis([unknown, known], range)
      expect(kpis.errorRate).toBe(0.5)
      expect(kpis.p95LatencyMs).toBe(800)
    })
  })

  describe("requestRateSeries", () => {
    it("reports turn count and per-second rate", () => {
      const s = requestRateSeries(spans, range, bucketMs)
      expect(s.points[0].count).toBe(2)
      expect(s.points[0].perSec).toBe(2) // 2 turns / 1s
    })

    it("divides the partial last bucket by the time it covers (audit A09)", () => {
      // One turn a second for 61 minutes, in 5-minute buckets: the last
      // bucket covers 60 s.
      const window = customRange(0, 61 * 60_000)
      const perSecond = Array.from({ length: 61 * 60 }, (_, index) =>
        agentRoot({ startTime: index * 1000 })
      )
      const bucket = pickBucketMs(window)
      expect(bucket).toBe(300_000)
      const wide = requestRateSeries(perSecond, window, bucket)
      expect(wide.points.at(-1)).toMatchObject({ count: 60, perSec: 1 })
      expect(wide.points[0]).toMatchObject({ count: 300, perSec: 1 })
    })
  })

  describe("errorRateSeries", () => {
    it("computes the failed share of settled turns, null where none settled", () => {
      const s = errorRateSeries(spans, range, bucketMs)
      expect(s.points[0]).toMatchObject({ errors: 1, total: 2, errorRate: 0.5 })
      expect(s.points[1].errorRate).toBeNull()
      expect(s.points[2].errorRate).toBe(0)
    })

    it("has no error rate for a bucket of only running, unfinished or cancelled turns (audit A08)", () => {
      const unsettled = [
        agentRoot({ startTime: 100, status: "pending" }),
        agentRoot({ startTime: 200, status: "incomplete" }),
        agentRoot({ startTime: 300, finishReasons: ["interrupted"] }),
      ]
      expect(errorRateSeries(unsettled, range, bucketMs).points[0]).toMatchObject({
        errors: 0,
        total: 0,
        errorRate: null,
      })
      expect(latencyPercentileSeries(unsettled, range, bucketMs).points[0].p95).toBeNull()
    })
  })

  describe("latencyPercentileSeries", () => {
    it("emits percentiles per bucket and null when empty", () => {
      const s = latencyPercentileSeries(spans, range, bucketMs)
      expect(s.points[0].p50).toBe(100) // median of [50,150]
      expect(s.points[1].p50).toBeNull()
      expect(s.points[2].p95).toBe(300)
    })
  })

  describe("windowKpis", () => {
    it("aggregates headline numbers", () => {
      const k = windowKpis(spans, range)
      expect(k.totalSpans).toBe(3)
      expect(k.totalCost).toBeCloseTo(0.08, 5)
      expect(k.errorRate).toBeCloseTo(1 / 3, 5)
      expect(k.p95LatencyMs).toBeGreaterThan(0)
      expect(k.turns).toEqual({ succeeded: 2, failed: 1, cancelled: 0, pending: 0, incomplete: 0 })
    })

    it("has no error rate or latency for an empty window", () => {
      const k = windowKpis([], range)
      expect(k).toMatchObject({ totalSpans: 0, totalCost: 0, errorRate: null, cacheHitRate: 0 })
      expect(k.p95LatencyMs).toBeNull()
    })

    it("never reads a window of pending and incomplete turns as 0% errors at 0 ms (audit A08)", () => {
      const unsettled = turn("t-pending", { startTime: 100, status: "pending" }, [
        { operationName: "execute_tool", status: "pending" },
      ]).concat(
        turn("t-reaped", { startTime: 200, status: "incomplete" }, [
          { operationName: "execute_tool", status: "incomplete" },
        ])
      )
      const k = windowKpis(unsettled, range)
      expect(k.errorRate).toBeNull()
      expect(k.p95LatencyMs).toBeNull()
      expect(k.turns).toMatchObject({ pending: 1, incomplete: 1 })
      // A tool still running, or reaped, is not a tool call yet.
      expect(k.toolCalls).toBe(0)
    })

    it("counts turns per minute, not spans", () => {
      const twoTurns = [
        ...turn("a", { startTime: 100 }, [{}, {}]),
        ...turn("b", { startTime: 200 }),
      ]
      expect(windowKpis(twoTurns, customRange(0, 60_000)).reqPerMin).toBe(2)
    })

    it("computes cache hit rate", () => {
      const s = [
        makeSpan({
          startTime: 100,
          usage: { inputTokens: 30, outputTokens: 0, cacheReadTokens: 10, cacheCreationTokens: 0 },
        }),
      ]
      const k = windowKpis(s, range)
      expect(k.cacheHitRate).toBeCloseTo(10 / 40, 5)
    })
  })

  it("counts outcomes for any set of turns", () => {
    const turns = logicalTurns([
      agentRoot({ startTime: 1 }),
      agentRoot({ startTime: 2, errorType: "x" }),
      agentRoot({ startTime: 3, status: "pending" }),
    ])
    expect(countTurnOutcomes(turns)).toEqual({
      succeeded: 1,
      failed: 1,
      cancelled: 0,
      pending: 1,
      incomplete: 0,
    })
  })
})
