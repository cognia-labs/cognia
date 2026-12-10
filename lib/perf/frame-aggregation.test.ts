import { PERF_WIRE_VERSION, type PerfFrame, type ProcessSample } from "./backend/types"
import { OBSERVATION_MERGE, PerfFrameAggregator, mergeFrameWindow } from "./frame-aggregation"
import { LatencyHistogramBuilder } from "./histogram"

function frame(index: number, overrides: Partial<PerfFrame> = {}): PerfFrame {
  return {
    wireVersion: PERF_WIRE_VERSION,
    sourceId: "renderer:doc",
    targetId: "t",
    routingGeneration: 0,
    hostInstanceId: "doc",
    samplingSessionId: "s",
    sequence: index + 1,
    requestedIntervalMs: 1000,
    actualIntervalMs: 1000,
    monotonicElapsedMs: 1000,
    wallStartMs: index * 1000,
    wallEndMs: (index + 1) * 1000,
    collectionDurationMs: 2,
    missedTicks: 0,
    flags: { reset: false, discontinuity: false, counterReset: false, sourceRestarted: false },
    processes: [],
    runtime: {
      workers: 2,
      aliveTasks: 1,
      globalQueueDepth: 0,
      blockingThreads: 0,
      blockingQueueDepth: 0,
      spawnedTasksCount: index,
      budgetForcedYieldCount: 0,
      workerStealCount: index,
      workerParkCount: 0,
      workerOverflowCount: 0,
      busyPct: 0,
      perWorkerBusyPct: [0, 0],
    },
    topSpans: [],
    systemMemory: null,
    managed: [],
    observations: {},
    ...overrides,
  }
}

function histogram(samples: number[]) {
  const builder = new LatencyHistogramBuilder()
  for (const ms of samples) builder.record(ms)
  return builder.build()!
}

function process(overrides: Partial<ProcessSample>): ProcessSample {
  return {
    pid: 10,
    parentPid: null,
    name: "cognia",
    role: "main",
    cpuPct: 0,
    cpuPctRaw: 0,
    memBytes: 0,
    diskReadBps: 0,
    diskWriteBps: 0,
    runSecs: 0,
    incarnation: "10:1",
    ...overrides,
  }
}

describe("PerfFrameAggregator", () => {
  it("keeps every long-task spike when a 2 s capture reads 1 s frames (audit F02)", () => {
    const aggregator = new PerfFrameAggregator(2000)
    const counts = [1, 10, 1, 10, 1]
    const emitted = counts.flatMap((count, index) => {
      const merged = aggregator.push(
        frame(index, {
          observations: {
            "renderer.long-task.count": count,
            "renderer.long-task.max.ms": count * 10,
          },
        })
      )
      return merged ? [merged] : []
    })
    const tail = aggregator.flush()
    expect(emitted.map((item) => item.observations?.["renderer.long-task.count"])).toEqual([11, 11])
    expect(emitted.map((item) => item.observations?.["renderer.long-task.max.ms"])).toEqual([
      100, 100,
    ])
    // An intentional merge is a complete, valid interval — not two missing frames.
    expect(emitted.map((item) => [item.sourceFrameCount, item.missedTicks])).toEqual([
      [2, 0],
      [2, 0],
    ])
    expect(emitted[0]).toMatchObject({
      requestedIntervalMs: 2000,
      actualIntervalMs: 2000,
      wallStartMs: 0,
      wallEndMs: 2000,
      sequence: 2,
    })
    // The last second is kept, and its missing half is recorded as a missed tick.
    expect(tail).toMatchObject({ sourceFrameCount: 1, missedTicks: 1 })
    expect(tail?.observations?.["renderer.long-task.count"]).toBe(1)
    expect(aggregator.flush()).toBeNull()
  })

  it("emits one frame per interval when the source already samples at the capture cadence", () => {
    const aggregator = new PerfFrameAggregator(2000)
    const out = [0, 1, 2].map((index) =>
      aggregator.push(frame(index, { requestedIntervalMs: 2000, actualIntervalMs: 1990 }))
    )
    expect(out.every((item) => item?.sourceFrameCount === 1 && item.missedTicks === 0)).toBe(true)
  })
})

describe("mergeFrameWindow", () => {
  it("combines observations by their declared rule and falls back to the last value", () => {
    const merged = mergeFrameWindow(
      [
        frame(0, {
          actualIntervalMs: 1000,
          observations: {
            "renderer.fps": 60,
            "renderer.js-heap.used.bytes": 300,
            "renderer.operation.inflight.count": 4,
            "future.metric": 1,
            "renderer.resource.count": null,
          },
        }),
        frame(1, {
          actualIntervalMs: 3000,
          observations: {
            "renderer.fps": 20,
            "renderer.js-heap.used.bytes": 100,
            "renderer.operation.inflight.count": 0,
            "future.metric": 2,
            "renderer.resource.count": null,
          },
        }),
      ],
      4000
    )
    expect(merged.observations).toEqual({
      "renderer.fps": 30,
      "renderer.js-heap.used.bytes": 300,
      "renderer.operation.inflight.count": 4,
      "future.metric": 2,
      "renderer.resource.count": null,
    })
    expect(OBSERVATION_MERGE["future.metric"]).toBeUndefined()
  })

  it("merges latency histograms instead of keeping one frame's", () => {
    const merged = mergeFrameWindow(
      [
        frame(0, { distributions: { "renderer.event.input-delay.ms": histogram([1, 1]) } }),
        frame(1, { distributions: { "renderer.event.input-delay.ms": histogram([500]) } }),
        frame(2),
      ],
      3000
    )
    expect(merged.distributions?.["renderer.event.input-delay.ms"]).toMatchObject({
      count: 3,
      minMs: 1,
      maxMs: 500,
    })
  })

  it("time-weights process rates, keeps the memory peak and the last cumulative counters", () => {
    const merged = mergeFrameWindow(
      [
        frame(0, {
          sourceId: "host:h",
          processes: [process({ cpuPct: 10, cpuPctRaw: 80, memBytes: 900, runSecs: 1 })],
          runtime: {
            ...frame(0).runtime,
            busyPct: 10,
            globalQueueDepth: 7,
            perWorkerBusyPct: [0, 20],
          },
          systemMemory: { totalBytes: 1000, usedBytes: 800 },
        }),
        frame(1, {
          sourceId: "host:h",
          processes: [
            process({ cpuPct: 30, cpuPctRaw: 240, memBytes: 500, runSecs: 2 }),
            process({ pid: 11, incarnation: "11:1", cpuPct: 5 }),
          ],
          runtime: {
            ...frame(1).runtime,
            busyPct: 30,
            globalQueueDepth: 1,
            perWorkerBusyPct: [10, 40],
          },
          systemMemory: { totalBytes: 1000, usedBytes: 400 },
        }),
      ],
      2000
    )
    expect(merged.processes).toEqual([
      process({ cpuPct: 20, cpuPctRaw: 160, memBytes: 900, runSecs: 2 }),
      process({ pid: 11, incarnation: "11:1", cpuPct: 5 }),
    ])
    expect(merged.runtime).toMatchObject({
      busyPct: 20,
      globalQueueDepth: 7,
      perWorkerBusyPct: [5, 30],
      spawnedTasksCount: 1,
      workerStealCount: 1,
    })
    expect(merged.systemMemory).toEqual({ totalBytes: 1000, usedBytes: 800 })
  })

  it("carries source missed ticks and any reset or discontinuity into the merged interval", () => {
    const merged = mergeFrameWindow(
      [
        frame(0, { missedTicks: 1 }),
        frame(1, {
          flags: { reset: false, discontinuity: true, counterReset: false, sourceRestarted: false },
        }),
      ],
      2000
    )
    expect(merged.missedTicks).toBe(1)
    expect(merged.flags.discontinuity).toBe(true)
  })

  it("rejects an empty window", () => {
    expect(() => mergeFrameWindow([], 1000)).toThrow(/at least one frame/)
  })

  it("returns null for continuous mean metrics when any merged sub-frame is unmeasured (audit UI24)", () => {
    const merged = mergeFrameWindow(
      [
        frame(0, { actualIntervalMs: 1000, observations: { "renderer.fps": 60 } }),
        frame(1, { actualIntervalMs: 1000, observations: { "renderer.fps": null } }),
      ],
      2000
    )
    expect(merged.observations?.["renderer.fps"]).toBeNull()
  })

  it("sums unified operation counts, drop reasons, timing-omitted, and host-turn drop observations (F04, F07, F09)", () => {
    const merged = mergeFrameWindow(
      [
        frame(0, {
          observations: {
            "renderer.operation.count": 5,
            "renderer.operation.success.count": 3,
            "renderer.operation.cancelled.count": 1,
            "renderer.operation.dropped.active-cap.count": 2,
            "renderer.operation.timing-omitted.count": 2,
            "renderer.operation.network.count": 4,
            "renderer.host-turn.dropped.count": 1,
            "renderer.host-turn.dropped.dispatch.count": 1,
          },
        }),
        frame(1, {
          observations: {
            "renderer.operation.count": 4,
            "renderer.operation.success.count": 2,
            "renderer.operation.cancelled.count": 2,
            "renderer.operation.dropped.active-cap.count": 1,
            "renderer.operation.timing-omitted.count": 1,
            "renderer.operation.network.count": 3,
            "renderer.host-turn.dropped.count": 2,
            "renderer.host-turn.dropped.report.count": 2,
          },
        }),
      ],
      2000
    )
    expect(merged.observations).toMatchObject({
      "renderer.operation.count": 9,
      "renderer.operation.success.count": 5,
      "renderer.operation.cancelled.count": 3,
      "renderer.operation.dropped.active-cap.count": 3,
      "renderer.operation.timing-omitted.count": 3,
      "renderer.operation.network.count": 7,
      "renderer.host-turn.dropped.count": 3,
      "renderer.host-turn.dropped.report.count": 2,
      "renderer.host-turn.dropped.dispatch.count": 1,
    })
  })
})
