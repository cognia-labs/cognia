import { breakdownBy } from "./breakdown"
import { costSeries, windowKpis } from "./aggregate-series"
import { applyFilters } from "./filters"
import { makeSpan } from "./fixtures"
import { rollupTraces } from "./trace-rollup"
import { customRange } from "./time-range"
import { projectWindow, tracesToComplete } from "./window-projection"

const usage = { inputTokens: 100, outputTokens: 20, cacheCreationTokens: 0, cacheReadTokens: 0 }

/** A turn root owning $0.50, and a provider mirror of the same measurement. */
function ownedMeasurement(rootStart = 100, mirrorStart = 120) {
  const root = makeSpan({
    traceId: "t",
    spanId: "root",
    operationName: "invoke_agent",
    startTime: rootStart,
    usage,
    costUsdEstimate: 0.5,
    metadata: { providerId: "abstract" },
  })
  const mirror = makeSpan({
    traceId: "t",
    spanId: "mirror",
    parentSpanId: "root",
    startTime: mirrorStart,
    usage,
    costUsdEstimate: 0.5,
    metadata: { accountingParentSpanId: "root", providerId: "provider-b" },
  })
  return { root, mirror }
}

describe("window-projection", () => {
  describe("tracesToComplete", () => {
    it("completes every trace a filtered read touched", () => {
      const { root, mirror } = ownedMeasurement()
      expect(tracesToComplete([mirror, root], true)).toEqual(["t"])
    })

    it("completes only the traces a window or cap cut, without a filter", () => {
      const { root, mirror } = ownedMeasurement()
      const whole = makeSpan({ traceId: "whole", spanId: "w", operationName: "invoke_agent" })
      expect(tracesToComplete([root, mirror, whole], false)).toEqual([])
      // The owner is outside the read: the mirror's trace was cut.
      expect(tracesToComplete([mirror, whole], false)).toEqual(["t"])
    })
  })

  // Audit A10: filtering or windowing before attribution resurrected the cost
  // of a mirror whose owner had been cut away.
  it("keeps a filtered mirror at the $0 the full breakdown gave it", () => {
    const { root, mirror } = ownedMeasurement()
    const full = Object.fromEntries(
      breakdownBy([root, mirror], "provider").map((row) => [row.key, row.costUsd])
    )
    expect(full["provider-b"]).toBe(0)
    const read = applyFilters([root, mirror], { provider: ["provider-b"] })
    expect(windowKpis(read, customRange(0, 300)).totalCost).toBe(0.5)

    const projected = projectWindow({
      read,
      completion: [root, mirror],
      range: customRange(0, 300),
    })
    expect(projected.spans.map((span) => span.spanId)).toEqual(["mirror"])
    expect(windowKpis(projected.spans, customRange(0, 300), projected.turns).totalCost).toBe(0)
  })

  it("counts an owned cost once across two adjacent windows", () => {
    const { root, mirror } = ownedMeasurement(100, 150)
    const first = customRange(0, 110)
    const second = customRange(111, 300)
    const before = projectWindow({ read: [root], completion: [], range: first })
    const after = projectWindow({ read: [mirror], completion: [root, mirror], range: second })
    const total = (projection: ReturnType<typeof projectWindow>, range: typeof first) =>
      costSeries(projection.spans, range, 50).points.reduce(
        (sum, point) => sum + (point.costUsd ?? 0),
        0
      )
    expect(total(before, first) + total(after, second)).toBe(0.5)
    // The turn belongs to the window its root started in, and only to it.
    expect(before.turns.map((turn) => turn.traceId)).toEqual(["t"])
    expect(after.turns).toEqual([])
  })

  it("keeps the turn of a trace whose filter kept only a child", () => {
    const { root, mirror } = ownedMeasurement()
    const range = customRange(0, 300)
    const projected = projectWindow({ read: [mirror], completion: [root, mirror], range })
    expect(rollupTraces(projected.spans).map((row) => row.traceId)).toEqual(["t"])
    expect(windowKpis(projected.spans, range, projected.turns).turns.succeeded).toBe(1)
  })

  it("prefers the stored copy of a completed trace", () => {
    const { root } = ownedMeasurement()
    const stale = { ...root, status: "pending" as const }
    const projected = projectWindow({
      read: [stale],
      completion: [root],
      range: customRange(0, 300),
    })
    expect(projected.spans[0].status).toBe(root.status)
  })
})
