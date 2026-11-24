import assert from "node:assert/strict"
import test from "node:test"

import {
  BUCKET_UPPER_BOUNDS_US,
  LatencyRecorder,
  buildWindow,
  environment,
  generatorInvalidReasons,
  sumCounts,
  type Observation,
} from "./report.ts"
import type { Scenario } from "./scenario.ts"

const goodput = { maxFirstTextMs: 100, maxCompletionMs: 1000 }

test("a quantile is its bucket's midpoint, clamped to what was observed", () => {
  const recorder = new LatencyRecorder()
  assert.equal(recorder.quantile(0.5), null)
  assert.equal(recorder.summaryOrNull(), null)
  // One sample: every quantile is the sample itself (the clamp).
  recorder.recordUs(1234)
  assert.deepEqual(recorder.quantile(0.99), { us: 1234, atLeast: false })
  for (const us of [10, 20, 30, 40, 50, 60, 70, 80, 90]) recorder.recordUs(us)
  const summary = recorder.summary()
  assert.equal(summary.count, 10)
  assert.equal(summary.minUs, 10)
  assert.equal(summary.maxUs, 1234)
  assert.equal(
    summary.buckets.reduce((sum, bucket) => sum + bucket.count, 0),
    10
  )
  // Nearest rank: the 5th of 10 is 50 µs; its bucket's midpoint is near it.
  const p50 = summary.p50!
  const bucket = summary.buckets.find(
    (item) => item.lowerUs <= 50 && 50 < (item.upperUs ?? Infinity)
  )!
  assert.equal(p50.us, (bucket.lowerUs + bucket.upperUs!) / 2)
  assert.equal(p50.atLeast, false)
})

test("a value past the last bound lands in the overflow bucket and reads as at least", () => {
  const recorder = new LatencyRecorder()
  const last = BUCKET_UPPER_BOUNDS_US.at(-1)!
  recorder.recordUs(last * 3)
  assert.deepEqual(recorder.quantile(0.5), { us: last, atLeast: true })
  assert.deepEqual(recorder.summary().buckets, [{ lowerUs: last, upperUs: null, count: 1 }])
  recorder.recordUs(-5)
  assert.equal(recorder.summary().minUs, 0)
})

const counts = { planned: 5, sent: 4, dropped: 1, peakInFlight: 3 }
const observations: Observation[] = [
  {
    outcome: "completed",
    status: 200,
    admitted: true,
    sendLagMs: 1,
    admissionMs: 5,
    firstByteMs: 20,
    firstTextMs: 50,
    interTextMs: [3, 4],
    completionMs: 400,
  },
  {
    // Completed, but its first text came too late for goodput.
    outcome: "completed",
    status: 200,
    admitted: true,
    sendLagMs: 2,
    admissionMs: 6,
    firstTextMs: 500,
    interTextMs: [],
    completionMs: 600,
  },
  { outcome: "rejected-rate-limit", status: 429, admitted: false, sendLagMs: 1, interTextMs: [] },
  {
    outcome: "stream-error",
    status: 200,
    admitted: true,
    sendLagMs: 3,
    admissionMs: 7,
    interTextMs: [9],
    completionMs: 900,
  },
]

test("a window counts outcomes and non-200 statuses, and times completed turns only", () => {
  const window = buildWindow(counts, observations, {
    goodput,
    durationMs: 2000,
    admissionWait: true,
  })
  assert.deepEqual(window.counts, { planned: 5, sent: 4, dropped: 1, admitted: 3, completed: 2 })
  assert.deepEqual(window.outcomes, {
    completed: 2,
    "rejected-rate-limit": 1,
    "stream-error": 1,
  })
  assert.deepEqual(window.statuses, { "429": 1 })
  assert.equal(window.sendLagUs.count, 4)
  assert.equal(window.admissionWaitUs?.count, 3)
  assert.equal(window.firstByteUs?.count, 1)
  assert.equal(window.firstTextUs?.count, 2)
  // The failed turn's gap is not a completed turn's.
  assert.equal(window.interTextUs?.count, 2)
  assert.equal(window.completionUs?.count, 2)
  assert.equal(window.completedPerSecond, 1)
  assert.equal(window.goodputPerSecond, 0.5)
  assert.equal(window.peakInFlight, 3)
})

test("the gateway's windows carry no admission wait and an empty window has no distributions", () => {
  const window = buildWindow({ planned: 0, sent: 0, dropped: 0, peakInFlight: 0 }, [], {
    goodput,
    durationMs: 1000,
    admissionWait: false,
  })
  assert.equal("admissionWaitUs" in window, false)
  assert.equal(window.firstTextUs, null)
  assert.equal(window.sendLagUs.count, 0)
  assert.equal(window.goodputPerSecond, 0)
})

test("stage counts add up and keep the highest peak", () => {
  assert.deepEqual(sumCounts([counts, { planned: 2, sent: 2, dropped: 0, peakInFlight: 7 }]), {
    planned: 7,
    sent: 6,
    dropped: 1,
    peakInFlight: 7,
  })
})

test("a run that dropped too much or sent too late measured its generator", () => {
  const scenario = { validity: { maxDroppedShare: 0.01, maxSendLagP99Ms: 50 } } as Scenario
  const fine = buildWindow(
    { planned: 200, sent: 200, dropped: 0, peakInFlight: 1 },
    Array.from({ length: 200 }, () => ({ ...observations[0], sendLagMs: 2 })),
    { goodput, durationMs: 1000, admissionWait: true }
  )
  assert.deepEqual(generatorInvalidReasons(scenario, fine), [])
  const late = buildWindow(
    { planned: 100, sent: 98, dropped: 2, peakInFlight: 1 },
    Array.from({ length: 98 }, () => ({ ...observations[0], sendLagMs: 200 })),
    { goodput, durationMs: 1000, admissionWait: true }
  )
  const reasons = generatorInvalidReasons(scenario, late)
  assert.equal(reasons.length, 2)
  assert.match(reasons[0], /dropped 2 of 100 planned arrivals \(2\.00%, limit 1\.00%\)/)
  assert.match(reasons[1], /send lag p99 .* ms exceeds 50 ms/)
})

test("the environment uses the Rust runner's names", () => {
  const identity = environment()
  assert.ok(!["darwin", "win32"].includes(identity.os))
  assert.ok(!["arm64", "x64"].includes(identity.arch))
  assert.ok(identity.logicalCpus >= 1)
})
