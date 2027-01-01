import assert from "node:assert/strict"
import test from "node:test"

import type { PlannedArrival, SchedulerClock } from "../lib/arrival.ts"
import type { Environment } from "../lib/report.ts"
import {
  validateReportShape,
  type HostChatTurnWorkload,
  type ProviderProfile,
  type Scenario,
} from "../lib/scenario.ts"
import { buildHostReport, renderSummary } from "./host-report.ts"
import type { HostCounts } from "./metrics.ts"
import {
  readingSchedule,
  runCapacity,
  stageEnds,
  type CapacityTransport,
  type HostProbe,
  type SentTurn,
} from "./orchestrate.ts"
import { expandSenders, type Sender } from "./senders.ts"
import { Tally } from "./turns.ts"

/**
 * Discrete-event time: whenever every task is waiting, the clock jumps to the
 * earliest wake-up and wakes everything due by then.
 */
function discreteClock() {
  let now = 0
  const waiters: Array<{ at: number; resolve: () => void }> = []
  const clock: SchedulerClock = {
    now: () => now,
    sleepUntil(atMs) {
      if (atMs <= now) return Promise.resolve()
      return new Promise((resolve) => waiters.push({ at: atMs, resolve }))
    },
  }
  async function run<T>(promise: Promise<T>): Promise<T> {
    let settled = false
    promise.then(
      () => (settled = true),
      () => (settled = true)
    )
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve))
      if (settled) return promise
      if (waiters.length === 0)
        throw new Error("every task is waiting on something other than time")
      now = Math.min(...waiters.map((waiter) => waiter.at))
      for (const waiter of waiters.filter((item) => item.at <= now)) {
        waiters.splice(waiters.indexOf(waiter), 1)
        waiter.resolve()
      }
    }
  }
  return { clock, run }
}

type HostScenario = Scenario & { workload: HostChatTurnWorkload }

function scenario(overrides: Partial<HostScenario> = {}): HostScenario {
  return {
    name: "host-test",
    description: "test",
    seed: 7,
    arrival: { process: "constant" },
    maxInFlight: 64,
    requestTimeoutMs: 1000,
    validity: { maxDroppedShare: 0.01, maxSendLagP99Ms: 50 },
    goodput: { maxFirstTextMs: 50, maxCompletionMs: 150 },
    provider: {
      profile: "synthetic-fast",
      faults: {
        rateLimitShare: 0,
        serverErrorShare: 0,
        cutShare: 0,
        stallShare: 0,
        retryAfterSeconds: 1,
      },
    },
    workload: {
      kind: "host-chat-turn",
      mode: "persons",
      conversation: "per-turn",
      promptBytes: 64,
      model: { provider: "openai", model: "stub" },
      senders: [
        { group: "a", count: 1, weight: 1 },
        { group: "b", count: 2, weight: 3 },
      ],
    },
    stages: [
      { name: "warmup", durationMs: 1000, ratePerSecond: 10, judged: false },
      { name: "steady", durationMs: 2000, ratePerSecond: 20, judged: true },
    ],
    ...overrides,
  }
}

/**
 * A Host that takes `serviceMs` per turn, refuses every `refuseEvery`th send
 * with a 429, and answers sender `slow` after the timeout.
 */
function fakeHost(
  clock: SchedulerClock,
  options: { serviceMs?: number; refuseEvery?: number; slow?: string } = {}
) {
  const tally = new Tally()
  let open = 0
  let late = 0
  const sent: Array<{ sender: string; atMs: number }> = []
  const transport: CapacityTransport = {
    tally,
    openTurns: () => open,
    settlement: () => ({
      duplicateSettles: 0,
      lostAfterAdmission: open,
      lateSettles: late,
      eventStreamReconnects: 0,
      resyncs: 0,
      unansweredSends: 0,
      unansweredEnded: 0,
      resumeMs: [40, 60],
    }),
    async send(sender: Sender, arrival: PlannedArrival, sentAtMs: number): Promise<SentTurn> {
      sent.push({ sender: sender.name, atMs: sentAtMs })
      const sendLagMs = sentAtMs - arrival.atMs
      if (options.refuseEvery && arrival.index % options.refuseEvery === 0) {
        await clock.sleepUntil(sentAtMs + 2)
        tally.refused("rate-limited")
        return {
          observation: {
            outcome: "rejected-rate-limit",
            status: 429,
            admitted: false,
            sendLagMs,
            interTextMs: [],
          },
          refusal: { reason: "rate-limited", retryAfter: arrival.index % 2 === 0, latencyMs: 2 },
        }
      }
      await clock.sleepUntil(sentAtMs + 5)
      open += 1
      const serviceMs = sender.name === options.slow ? 1500 : (options.serviceMs ?? 100)
      const end = (async () => {
        await clock.sleepUntil(sentAtMs + serviceMs)
        open -= 1
        tally.ended("completed")
      })()
      const done = await Promise.race([
        end.then(() => true),
        clock.sleepUntil(sentAtMs + 1000).then(() => false),
      ])
      const base = { status: 200, admitted: true, sendLagMs, admissionMs: 5 }
      if (!done) {
        void end.then(() => (late += 1))
        return { observation: { ...base, outcome: "timeout", interTextMs: [] } }
      }
      return {
        observation: {
          ...base,
          outcome: "completed",
          firstByteMs: 10,
          firstTextMs: 20,
          interTextMs: [5, 5],
          completionMs: serviceMs,
        },
      }
    },
  }
  return { transport, sent }
}

/** A Host whose counters are the runner's own, skewed by `skew`, and unreadable when `down` says. */
function probeOf(
  transport: CapacityTransport,
  options: { skew?: (counts: HostCounts) => HostCounts; down?: (call: number) => boolean } = {}
): HostProbe & { calls: () => number } {
  let calls = 0
  return {
    calls: () => calls,
    async read() {
      calls += 1
      if (options.down?.(calls)) return { ok: false, error: "connection refused" }
      const counts = transport.tally.snapshot()
      return {
        ok: true,
        counts: options.skew ? options.skew(counts) : counts,
        gauges: {
          rpcInFlight: transport.openTurns(),
          brainRssBytes: 100 + calls,
          personBrainsRunning: 3,
          personBrainRssBytes: null,
        },
      }
    },
  }
}

const options = {
  sampleEveryMs: 500,
  drainGraceMs: 2000,
  toleranceShare: 0.01,
  toleranceAbsolute: 3,
}

const profile = {
  name: "synthetic-fast",
  source: { kind: "synthetic", note: "test" },
} as unknown as ProviderProfile

const environment: Environment = {
  os: "linux",
  osVersion: null,
  arch: "x86_64",
  cpuModel: null,
  logicalCpus: 4,
  totalMemoryBytes: null,
}

function report(run: Awaited<ReturnType<typeof runCapacity>>, value: HostScenario) {
  return buildHostReport(run, value, expandSenders(value.workload), {
    scenarioBytes: Buffer.from(JSON.stringify(value)),
    profile,
    commit: null,
    colocated: true,
    buildProfile: "dev",
    startedAt: new Date(0),
    finishedAt: new Date(4000),
    url: "https://localhost:27890",
    providerStub: "scenario",
    server: { version: "1.2.3", catalogHash: null },
    toleranceShare: 0.01,
    toleranceAbsolute: 3,
    environment,
  })
}

test("the Host is read on a cadence and at every stage end, each reading in its stage", () => {
  assert.deepEqual(stageEnds(scenario(), 100), [1100, 3100])
  assert.deepEqual(readingSchedule([1000, 3000], 0, 800), [
    { atMs: 800, stageIndex: 0, stageEnd: false },
    { atMs: 1000, stageIndex: 0, stageEnd: true },
    { atMs: 1800, stageIndex: 1, stageEnd: false },
    { atMs: 2600, stageIndex: 1, stageEnd: false },
    { atMs: 3000, stageIndex: 1, stageEnd: true },
  ])
  assert.deepEqual(readingSchedule([1000], 0, 0), [{ atMs: 1000, stageIndex: 0, stageEnd: true }])
})

test("a run sends every arrival on time, reads the Host at each stage end, and agrees with it", async () => {
  const { clock, run } = discreteClock()
  const value = scenario()
  const { transport, sent } = fakeHost(clock, { refuseEvery: 10 })
  const probe = probeOf(transport)
  const result = await run(
    runCapacity({
      scenario: value,
      senders: expandSenders(value.workload),
      clock,
      transport,
      probe,
      ...options,
    })
  )
  // 10 + 40 constant arrivals; every one sent on time to a sender.
  assert.equal(result.results.length, 50)
  assert.equal(sent.length, 50)
  assert.deepEqual(
    result.stages.map((stage) => [stage.planned, stage.sent, stage.dropped]),
    [
      [10, 10, 0],
      [40, 40, 0],
    ]
  )
  assert.ok(result.results.every((item) => item.sent?.observation.sendLagMs === 0))
  assert.deepEqual(
    result.windows.map((window) => [window.name, window.agrees]),
    [
      ["stage warmup", true],
      ["stage steady", true],
      ["drain", true],
      ["run", true],
    ]
  )
  const whole = result.windows.at(-1)!
  // Arrival 0, 10, 20, 30, 40 were refused.
  assert.deepEqual(whole.runner, {
    completed: 45,
    failed: 0,
    cancelled: 0,
    rateLimited: 5,
    quotaExceeded: 0,
    capacity: 0,
  })
  assert.equal(whole.fromMs, 0)
  // Baseline, samples at 500/1500/2000/2500, both stage ends, the end of the drain.
  assert.equal(probe.calls(), 8)
  assert.deepEqual(
    result.samples.map((sample) => [sample.atMs, sample.stageIndex]),
    [
      [500, 0],
      [1000, 0],
      [1500, 1],
      [2000, 1],
      [2500, 1],
      [3000, 1],
    ]
  )
  // The last turn was sent at 2975 and ended at 3075: the drain did not wait for nothing.
  assert.equal(result.durationMs, 3075)

  const built = report(result, value)
  assert.ok(validateReportShape(built), JSON.stringify(validateReportShape.errors))
  assert.equal(built.valid, true)
  assert.deepEqual(built.invalidReasons, [])
  assert.equal(built.stages[1].counts.completed, 36)
  assert.equal(built.host.refusals.count, 5)
  assert.equal(built.host.refusals.withoutRetryAfter, 0)
  assert.deepEqual(built.host.refusals.unexpected, {})
  // Senders and fairness cover the judged stage only.
  assert.equal(
    built.host.senders.reduce((sum, sender) => sum + sender.planned, 0),
    40
  )
  assert.equal(built.host.stages[1].samples, 4)
  assert.equal(built.host.stages[0].personBrainsRunningMax, 3)
  assert.equal(built.host.stages[0].personBrainRssBytesMax, null)
  assert.equal(built.host.stages[0].containerCpuCoresMax, null)
  const summary = renderSummary(built)
  assert.match(summary, /^# Host capacity: host-test/)
  assert.match(summary, /Verdict: \*\*valid\*\* · colocated/)
  assert.match(summary, /\| run \| 45\/45 \| 0\/0 \| 0\/0 \| 5\/5 \| 0\/0 \| 0\/0 \| yes \|/)
})

test("counts that disagree with the Host's past 1% make the run invalid", async () => {
  const { clock, run } = discreteClock()
  const value = scenario()
  const { transport } = fakeHost(clock)
  // The Host counts one completion in ten less than the runner saw.
  const probe = probeOf(transport, {
    skew: (counts) => ({ ...counts, completed: Math.floor(counts.completed * 0.9) }),
  })
  const result = await run(
    runCapacity({
      scenario: value,
      senders: expandSenders(value.workload),
      clock,
      transport,
      probe,
      ...options,
    })
  )
  const built = report(result, value)
  assert.ok(validateReportShape(built), JSON.stringify(validateReportShape.errors))
  assert.equal(built.valid, false)
  // Warmup: 10 vs 9, inside the stage slack of 3; the steady stage and the run are not.
  assert.deepEqual(
    result.windows.map((window) => [window.name, window.agrees]),
    [
      ["stage warmup", true],
      ["stage steady", false],
      ["drain", true],
      ["run", false],
    ]
  )
  assert.deepEqual(built.invalidReasons, [
    "cross-check stage steady: completed turns: the runner saw 39, the Host counted 35 (allowed difference 3)",
    "cross-check run: completed turns: the runner saw 50, the Host counted 45 (allowed difference 0.5)",
  ])
})

test("a run with one lost answer lets the Host count one refusal more, not one in each bucket", async () => {
  const outcome = async (taken: boolean, extra: Partial<HostCounts>) => {
    const { clock, run } = discreteClock()
    const value = scenario()
    const { transport } = fakeHost(clock)
    const send = transport.send.bind(transport)
    let lost = false
    transport.send = (sender, arrival, sentAtMs) => {
      if (arrival.index === 15) {
        transport.tally.answerLost(() => taken)
        lost = true
      }
      return send(sender, arrival, sentAtMs)
    }
    const probe = probeOf(transport, {
      skew: (counts) => (lost ? { ...counts, ...extra } : counts),
    })
    const result = await run(
      runCapacity({
        scenario: value,
        senders: expandSenders(value.workload),
        clock,
        transport,
        probe,
        ...options,
      })
    )
    const whole = result.windows.at(-1)!
    return { agrees: whole.agrees, unanswered: whole.unansweredSends }
  }
  assert.deepEqual(await outcome(false, { capacity: 1 }), { agrees: true, unanswered: 1 })
  assert.deepEqual(await outcome(false, { capacity: 1, rateLimited: 1 }), {
    agrees: false,
    unanswered: 1,
  })
  // The Host took the send, so nobody refused it.
  assert.deepEqual(await outcome(true, { capacity: 1 }), { agrees: false, unanswered: 0 })
})

test("a window the Host's metrics missed makes the run invalid", async () => {
  const { clock, run } = discreteClock()
  const value = scenario()
  const { transport } = fakeHost(clock)
  // The third reading is the warmup's end (after the 500 ms sample).
  const probe = probeOf(transport, { down: (call) => call === 3 })
  const result = await run(
    runCapacity({
      scenario: value,
      senders: expandSenders(value.workload),
      clock,
      transport,
      probe,
      ...options,
    })
  )
  const built = report(result, value)
  assert.equal(built.valid, false)
  assert.deepEqual(
    result.windows.filter((window) => !window.agrees).map((window) => window.name),
    ["stage warmup", "stage steady"]
  )
  assert.equal(result.windows[0].host, null)
  assert.match(
    built.invalidReasons[0],
    /stage warmup: the Host's metrics could not be read \(connection refused\)/
  )
  // The gauges of that reading are missing, the others are not.
  assert.equal(result.samples[1].gauges, null)
  assert.ok(result.samples[0].gauges)
})

test("a generator without slots drops arrivals, and the run measured itself", async () => {
  const { clock, run } = discreteClock()
  const value = scenario({ maxInFlight: 1 })
  const { transport } = fakeHost(clock, { serviceMs: 70 })
  const probe = probeOf(transport)
  const result = await run(
    runCapacity({
      scenario: value,
      senders: expandSenders(value.workload),
      clock,
      transport,
      probe,
      ...options,
    })
  )
  const built = report(result, value)
  assert.ok(validateReportShape(built), JSON.stringify(validateReportShape.errors))
  // One slot and 70 ms per turn: the warmup's arrivals, 100 ms apart, all fit; the
  // steady stage's, 50 ms apart, find the slot taken every other time.
  assert.deepEqual(
    result.stages.map((stage) => stage.dropped),
    [0, 20]
  )
  assert.equal(built.valid, false)
  assert.match(
    built.invalidReasons[0],
    /the generator dropped 20 of 50 planned arrivals \(40\.00%, limit 1\.00%\)/
  )
  // A dropped arrival counts as planned for its sender, never as sent.
  const planned = built.host.senders.reduce((sum, sender) => sum + sender.planned, 0)
  const sentCount = built.host.senders.reduce((sum, sender) => sum + sender.sent, 0)
  assert.deepEqual([planned, sentCount], [40, 20])
})

test("a sender the Host serves late shows in fairness, and the drain waits for its late ends", async () => {
  const { clock, run } = discreteClock()
  const value = scenario()
  const { transport } = fakeHost(clock, { slow: "a-1" })
  const probe = probeOf(transport)
  const result = await run(
    runCapacity({
      scenario: value,
      senders: expandSenders(value.workload),
      clock,
      transport,
      probe,
      ...options,
    })
  )
  const built = report(result, value)
  assert.ok(validateReportShape(built), JSON.stringify(validateReportShape.errors))
  const slow = built.host.senders.find((sender) => sender.name === "a-1")!
  assert.ok(slow.planned > 0)
  assert.equal(slow.completed, 0)
  assert.equal(
    built.total.outcomes.timeout,
    result.results.filter((item) => item.sender.name === "a-1").length
  )
  // Every late end landed before the drain closed, so the Host and the runner agree.
  assert.equal(result.settlement.lostAfterAdmission, 0)
  assert.equal(result.settlement.lateSettles, built.total.outcomes.timeout)
  assert.equal(built.valid, true)
  const groupA = built.host.fairness.groups.find((group) => group.group === "a")!
  assert.equal(groupA.servedShareMax, 0)
  const groupB = built.host.fairness.groups.find((group) => group.group === "b")!
  assert.equal(groupB.servedShareMin, 1)
  assert.ok(built.host.fairness.jainIndex! < 1)
})

test("the network is shaped for each stage at its start and cleared before the drain", async () => {
  const { clock, run } = discreteClock()
  const value = scenario()
  const { transport } = fakeHost(clock)
  const probe = probeOf(transport)
  const calls: Array<[string, number]> = []
  const result = await run(
    runCapacity({
      scenario: value,
      senders: expandSenders(value.workload),
      clock,
      transport,
      probe,
      ...options,
      network: {
        async enter(index) {
          // Stage 0 is shaped before the baseline reading.
          calls.push([`enter ${index}`, clock.now()])
        },
        async leave() {
          calls.push(["leave", clock.now()])
        },
      },
    })
  )
  assert.deepEqual(calls, [
    ["enter 0", 0],
    ["enter 1", 1000],
    ["leave", 3000],
  ])
  const built = buildHostReport(result, value, expandSenders(value.workload), {
    scenarioBytes: Buffer.from("{}"),
    profile,
    commit: null,
    colocated: false,
    buildProfile: "release",
    startedAt: new Date(0),
    finishedAt: new Date(4000),
    url: "https://host.test",
    providerStub: "scenario",
    server: { version: null, catalogHash: null },
    toleranceShare: 0.01,
    toleranceAbsolute: 3,
    environment,
    network: {
      toxiproxy: "http://toxiproxy:8474",
      proxy: { name: "cognia-host", listen: "0.0.0.0:27990", upstream: "cognia-server:27890" },
      stages: [
        { name: "warmup", toxics: [], appliedAtMs: 0 },
        { name: "steady", toxics: ["slow"], appliedAtMs: 1012 },
      ],
      problems: ["stage steady: adding slow failed (POST /proxies/cognia-host/toxics → 400: no)"],
    },
  })
  assert.ok(validateReportShape(built), JSON.stringify(validateReportShape.errors))
  assert.deepEqual(
    built.host.network?.stages.map((stage) => stage.appliedLagMs),
    [0, 12]
  )
  assert.equal(built.valid, false)
  assert.deepEqual(built.invalidReasons, [
    "network profile: stage steady: adding slow failed (POST /proxies/cognia-host/toxics → 400: no)",
  ])
  // The fake transport resumed twice, after 40 and 60 ms.
  assert.equal(built.host.settlement.resumeUs?.count, 2)
  const summary = renderSummary(built)
  assert.match(summary, /## Network/)
  assert.match(summary, /\| steady \| slow \| 12 ms \|/)
})
