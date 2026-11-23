import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"
import { setImmediate as nextMacrotask } from "node:timers/promises"

import {
  planArrivals,
  runArrivals,
  stageExpectedArrivals,
  stageMeanRate,
  stageOffsets,
  stageTimeOfCount,
  type PlannedArrival,
  type SchedulerClock,
} from "./arrival.ts"
import { loadScenario, PROTOCOL_LOAD_DIR, type Scenario, type Stage } from "./scenario.ts"

const flat = (ratePerSecond: number, durationMs: number): Stage => ({
  name: "flat",
  durationMs,
  ratePerSecond,
  judged: true,
})

function scenarioWith(stages: Stage[], process: "constant" | "poisson", seed = 1): Scenario {
  return {
    name: "unit",
    description: "unit",
    seed,
    arrival: { process },
    maxInFlight: 1,
    requestTimeoutMs: 1000,
    validity: { maxDroppedShare: 0.01, maxSendLagP99Ms: 50 },
    goodput: { maxFirstTextMs: 1, maxCompletionMs: 1 },
    provider: {
      profile: "synthetic-fast",
      faults: {
        rateLimitShare: 0,
        serverErrorShare: 0,
        cutShare: 0,
        stallShare: 0,
        retryAfterSeconds: 0,
      },
    },
    workload: {
      kind: "gateway-request",
      path: "streaming-openai",
      requestBytes: 256,
      maxTokens: 1,
      gateway: {
        rateLimitPerMin: 1,
        maxConcurrentPerKey: 0,
        maxConcurrentPerUpstreamKey: 0,
        concurrencyWaitMs: 0,
      },
    },
    stages,
  }
}

const never = () => {
  throw new Error("a constant process draws no random numbers")
}

test("a flat constant stage plans rate × duration arrivals, each mid-interval", () => {
  const offsets = [...stageOffsets(flat(50, 2000), "constant", never)]
  assert.equal(offsets.length, 100)
  assert.ok(Math.abs(offsets[0] - 10) < 1e-9)
  for (let i = 1; i < offsets.length; i += 1) {
    assert.ok(Math.abs(offsets[i] - offsets[i - 1] - 20) < 1e-9)
  }
  assert.ok(offsets.at(-1)! < 2000)
})

// The same literals are pinned in crates/cognia-gateway/tests/arrival_contract.rs:
// the constant process plans identical times in both runners. (A Poisson plan
// agrees only in distribution: the PRNGs differ.)
test("the constant plan matches the Rust runner", () => {
  const ramp: Stage = { ...flat(100, 1000), rampFromPerSecond: 20 }
  const offsets = [...stageOffsets(ramp, "constant", never)]
  assert.equal(offsets.length, 60)
  const pinned: Array<[number, number]> = [
    [0, 23.861278752583054],
    [1, 66.22776601683793],
    [2, 103.55339059327376],
    [58, 984.9089035228469],
    [59, 994.9899597988732],
  ]
  for (const [index, atMs] of pinned) {
    assert.ok(Math.abs(offsets[index] - atMs) < 1e-9, `${index}: ${offsets[index]}`)
  }

  const { scenario } = loadScenario(path.join(PROTOCOL_LOAD_DIR, "scenarios/gateway-overload.json"))
  const plan = [...planArrivals(scenario)]
  const perStage = scenario.stages.map(
    (_, stage) => plan.filter((arrival) => arrival.stageIndex === stage).length
  )
  assert.deepEqual(perStage, [300, 12000, 600])
  assert.deepEqual([plan[0].atMs, plan[1].atMs, plan.at(-1)!.atMs], [50, 150, 149950])
})

test("a ramp from zero plans its integral and packs arrivals toward the end", () => {
  const stage: Stage = { ...flat(100, 1000), rampFromPerSecond: 0 }
  assert.equal(stageExpectedArrivals(stage), 50)
  assert.equal(stageMeanRate(stage), 50)
  const offsets = [...stageOffsets(stage, "constant", never)]
  assert.equal(offsets.length, 50)
  const firstGap = offsets[1] - offsets[0]
  const lastGap = offsets.at(-1)! - offsets.at(-2)!
  assert.ok(lastGap < firstGap / 4, `gaps shrink as the rate rises: ${firstGap} → ${lastGap}`)
})

test("a ramp down keeps every arrival inside the stage", () => {
  const stage: Stage = { ...flat(0, 1000), rampFromPerSecond: 100 }
  const offsets = [...stageOffsets(stage, "constant", never)]
  assert.equal(offsets.length, 50)
  assert.ok(offsets.at(-1)! <= 1000)
  assert.ok(offsets[1] - offsets[0] < offsets.at(-1)! - offsets.at(-2)!)
})

test("the inverse cumulative count answers null past the stage", () => {
  assert.equal(stageTimeOfCount(0, 10, 10, 1000), 0)
  assert.ok(Math.abs(stageTimeOfCount(5, 10, 10, 1000)! - 500) < 1e-9)
  assert.equal(stageTimeOfCount(10.5, 10, 10, 1000), null)
  assert.equal(stageTimeOfCount(1, 0, 0, 1000), null)
  assert.equal(stageTimeOfCount(60, 100, 0, 1000), null)
})

test("a zero-rate stage plans nothing", () => {
  assert.deepEqual([...stageOffsets(flat(0, 5000), "constant", never)], [])
  assert.deepEqual([...stageOffsets(flat(0, 5000), "poisson", Math.random)], [])
})

test("a poisson stage plans about rate × duration with ascending times", () => {
  const arrivals = [...planArrivals(scenarioWith([flat(100, 10_000)], "poisson", 42))]
  // Mean 1000, σ ≈ 31.6: four sigma either way.
  assert.ok(Math.abs(arrivals.length - 1000) < 127, `planned ${arrivals.length}`)
  for (let i = 1; i < arrivals.length; i += 1) {
    assert.ok(arrivals[i].atMs >= arrivals[i - 1].atMs)
  }
  assert.ok(arrivals.at(-1)!.atMs <= 10_000)
})

test("the same seed plans the same arrivals", () => {
  const a = [...planArrivals(scenarioWith([flat(20, 3000)], "poisson", 9))]
  const b = [...planArrivals(scenarioWith([flat(20, 3000)], "poisson", 9))]
  const c = [...planArrivals(scenarioWith([flat(20, 3000)], "poisson", 10))]
  assert.deepEqual(a, b)
  assert.notDeepEqual(a, c)
})

test("stages follow each other and number their arrivals across the run", () => {
  const arrivals = [
    ...planArrivals(
      scenarioWith([flat(10, 1000), { ...flat(20, 500), name: "second" }], "constant")
    ),
  ]
  assert.equal(arrivals.length, 20)
  assert.deepEqual(
    arrivals.map((arrival) => arrival.index),
    arrivals.map((_, index) => index)
  )
  const second = arrivals.filter((arrival) => arrival.stageIndex === 1)
  assert.equal(second.length, 10)
  assert.ok(second.every((arrival) => arrival.atMs >= 1000 && arrival.atMs < 1500))
})

/** Virtual time: jumping to a time settles every send due by then. */
function virtualClock() {
  let now = 0
  const due: Array<{ at: number; resolve: () => void }> = []
  const clock: SchedulerClock = {
    now: () => now,
    async sleepUntil(atMs) {
      now = Math.max(now, atMs)
      for (const entry of due.filter((item) => item.at <= now)) {
        due.splice(due.indexOf(entry), 1)
        entry.resolve()
      }
      // Let settled sends free their slots before the next arrival.
      await nextMacrotask()
    },
  }
  const serviceFor = (ms: number) =>
    new Promise<void>((resolve) => {
      due.push({ at: now + ms, resolve })
    })
  return { clock, serviceFor, drain: () => due.splice(0).forEach((entry) => entry.resolve()) }
}

const at = (atMs: number, index: number, stageIndex = 0): PlannedArrival => ({
  index,
  stageIndex,
  atMs,
})

test("an arrival with no free slot is dropped, never queued or sent late", async () => {
  const { clock, serviceFor, drain } = virtualClock()
  const sent: Array<{ index: number; lagMs: number }> = []
  const dropped: number[] = []
  const run = runArrivals({
    arrivals: [at(0, 0), at(10, 1), at(20, 2), at(60, 3)],
    stageCount: 1,
    maxInFlight: 1,
    clock,
    send: () => serviceFor(50),
    onSent: (arrival, lagMs) => sent.push({ index: arrival.index, lagMs }),
    onDropped: (arrival) => dropped.push(arrival.index),
  })
  setTimeout(drain, 50)
  const [counts] = await run
  assert.deepEqual(dropped, [1, 2])
  // The slot freed at 50 ms, so the arrival at 60 ms went out on time.
  assert.deepEqual(sent, [
    { index: 0, lagMs: 0 },
    { index: 3, lagMs: 0 },
  ])
  assert.deepEqual(counts, { planned: 4, sent: 2, dropped: 2, peakInFlight: 1 })
})

test("send lag is the actual minus the planned send time", async () => {
  let now = 0
  const lags: number[] = []
  const clock: SchedulerClock = {
    now: () => now,
    async sleepUntil(atMs) {
      // A scheduler that wakes 7 ms late.
      now = Math.max(now, atMs) + 7
    },
  }
  await runArrivals({
    arrivals: [at(0, 0), at(100, 1)],
    stageCount: 1,
    maxInFlight: 10,
    clock,
    send: async () => undefined,
    onSent: (_, lagMs) => lags.push(lagMs),
  })
  assert.deepEqual(lags, [7, 7])
})

test("a throwing send settles as an error and frees its slot", async () => {
  const { clock } = virtualClock()
  const results: boolean[] = []
  const [counts] = await runArrivals({
    arrivals: [at(0, 0), at(5, 1)],
    stageCount: 1,
    maxInFlight: 1,
    clock,
    send: async (arrival) => {
      if (arrival.index === 0) throw new Error("refused")
      return "ok"
    },
    onSettled: (_, result) => results.push(result.ok),
  })
  assert.deepEqual(results, [false, true])
  assert.equal(counts.dropped, 0)
})

test("counts land in each arrival's own stage", async () => {
  const { clock } = virtualClock()
  const counts = await runArrivals({
    arrivals: [at(0, 0, 0), at(1, 1, 1), at(2, 2, 1)],
    stageCount: 2,
    maxInFlight: 5,
    clock,
    send: async () => undefined,
  })
  assert.deepEqual(
    counts.map((stage) => stage.planned),
    [1, 2]
  )
})
