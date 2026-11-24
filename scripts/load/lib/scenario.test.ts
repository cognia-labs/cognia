import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import {
  LoadContractError,
  PROTOCOL_LOAD_DIR,
  loadScenario,
  parseProviderProfile,
  parseScenario,
  validateReportShape,
} from "./scenario.ts"

const quickFile = path.join(PROTOCOL_LOAD_DIR, "scenarios/gateway-quick.json")
const quick = () => JSON.parse(readFileSync(quickFile, "utf8"))
const fastProfile = () =>
  JSON.parse(
    readFileSync(path.join(PROTOCOL_LOAD_DIR, "provider-profiles/synthetic-fast.json"), "utf8")
  )

function problemsOf(run: () => unknown): string[] {
  try {
    run()
  } catch (error) {
    assert.ok(error instanceof LoadContractError, String(error))
    return error.problems
  }
  assert.fail("expected a LoadContractError")
}

test("a committed scenario loads with the profile it names", () => {
  const loaded = loadScenario(quickFile)
  assert.equal(loaded.scenario.name, "gateway-quick")
  assert.equal(loaded.profile.name, "synthetic-fast")
  assert.equal(loaded.profile.source.kind, "synthetic")
  assert.ok(loaded.bytes.length > 0)
})

test("an unknown field is refused", () => {
  const problems = problemsOf(() => parseScenario({ ...quick(), burst: {} }))
  assert.ok(
    problems.some((problem) => problem.includes("additional properties")),
    problems.join()
  )
})

test("a stage name used twice is refused", () => {
  const scenario = quick()
  scenario.stages[1].name = scenario.stages[0].name
  assert.deepEqual(
    problemsOf(() => parseScenario(scenario)),
    ['stage "warmup" is named twice']
  )
})

test("fault shares above 1 are refused", () => {
  const scenario = quick()
  scenario.provider.faults.rateLimitShare = 0.6
  scenario.provider.faults.stallShare = 0.5
  const [problem] = problemsOf(() => parseScenario(scenario))
  assert.match(problem, /fault shares sum to 1\.1/)
})

test("a scenario with no judged stage is refused", () => {
  const scenario = quick()
  for (const stage of scenario.stages) stage.judged = false
  assert.deepEqual(
    problemsOf(() => parseScenario(scenario)),
    ["no stage is judged"]
  )
})

test("a missing provider profile is named", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "load-contract-"))
  mkdirSync(path.join(dir, "provider-profiles"))
  const file = path.join(dir, "scenario.json")
  writeFileSync(file, JSON.stringify(quick()))
  assert.deepEqual(
    problemsOf(() => loadScenario(file, dir)),
    ['provider profile "synthetic-fast" does not exist']
  )
})

test("a profile whose file name and own name differ is refused", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "load-contract-"))
  mkdirSync(path.join(dir, "provider-profiles"))
  writeFileSync(
    path.join(dir, "provider-profiles/synthetic-fast.json"),
    JSON.stringify({ ...fastProfile(), name: "other" })
  )
  const file = path.join(dir, "scenario.json")
  writeFileSync(file, JSON.stringify(quick()))
  assert.deepEqual(
    problemsOf(() => loadScenario(file, dir)),
    ['names itself "other", not "synthetic-fast"']
  )
})

test("profile buckets must ascend without overlapping", () => {
  const profile = fastProfile()
  profile.interTokenUs.buckets = [
    { lower: 100, upper: 500, count: 1 },
    { lower: 400, upper: 900, count: 1 },
    { lower: 900, upper: 900, count: 1 },
  ]
  assert.deepEqual(
    problemsOf(() => parseProviderProfile(profile)),
    [
      "interTokenUs.buckets[1] overlaps or precedes the bucket before it",
      "interTokenUs.buckets[2] has upper ≤ lower",
    ]
  )
})

test("a calibrated profile needs where and when it was measured", () => {
  const profile = { ...fastProfile(), source: { kind: "calibrated", model: "m" } }
  assert.ok(problemsOf(() => parseProviderProfile(profile)).length > 0)
  const complete = {
    ...fastProfile(),
    source: {
      kind: "calibrated",
      endpoint: "http://127.0.0.1:8787/v1",
      model: "m",
      turns: 50,
      measuredAt: "2026-11-23T10:00:00Z",
    },
  }
  assert.equal(parseProviderProfile(complete).source.kind, "calibrated")
  const badDate = { ...complete, source: { ...complete.source, measuredAt: "yesterday" } }
  assert.ok(problemsOf(() => parseProviderProfile(badDate)).length > 0)
})

const emptyLatency = {
  count: 0,
  minUs: null,
  maxUs: null,
  p50: null,
  p95: null,
  p99: null,
  buckets: [],
}
const window = {
  counts: { planned: 2, sent: 2, dropped: 0, admitted: 2, completed: 1 },
  outcomes: { completed: 1, "rejected-capacity": 1 },
  statuses: { "429": 1 },
  sendLagUs: {
    count: 2,
    minUs: 10,
    maxUs: 30,
    p50: { us: 10, atLeast: false },
    p95: { us: 30, atLeast: false },
    p99: { us: 30, atLeast: false },
    buckets: [
      { lowerUs: 10, upperUs: 11, count: 1 },
      { lowerUs: 30, upperUs: 33, count: 1 },
    ],
  },
  firstByteUs: null,
  firstTextUs: emptyLatency,
  interTextUs: null,
  completionUs: null,
  completedPerSecond: 0.5,
  goodputPerSecond: 0.5,
  peakInFlight: 2,
}
const report = {
  scenario: quick(),
  scenarioDigest: "a".repeat(64),
  providerProfile: { name: "synthetic-fast", source: "synthetic" },
  runner: { kind: "gateway-bench", commit: null, colocated: true, buildProfile: "dev" },
  environment: {
    os: "macos",
    osVersion: null,
    arch: "aarch64",
    cpuModel: null,
    logicalCpus: 8,
    totalMemoryBytes: null,
  },
  startedAt: "2026-11-23T10:00:00Z",
  finishedAt: "2026-11-23T10:00:02Z",
  valid: true,
  invalidReasons: [],
  stages: [
    { ...window, name: "steady", judged: true, durationMs: 2000, meanPlannedRatePerSecond: 1 },
  ],
  total: window,
}

test("the report schema accepts a complete report", () => {
  assert.equal(validateReportShape(report), true, JSON.stringify(validateReportShape.errors))
})

test("the report schema refuses unknown outcomes and stray stage fields", () => {
  assert.equal(validateReportShape({ ...report, total: { ...window, outcomes: { ok: 1 } } }), false)
  assert.equal(
    validateReportShape({ ...report, stages: [{ ...report.stages[0], extra: true }] }),
    false
  )
  assert.equal(validateReportShape({ ...report, total: { ...window, name: "total" } }), false)
})

test("only a Host capacity report carries the Host section, and it must", () => {
  const hostRunner = { ...report.runner, kind: "host-capacity" }
  assert.equal(validateReportShape({ ...report, runner: hostRunner }), false)
  assert.equal(validateReportShape({ ...report, host: {} }), false)
})

test("a Host workload needs unique sender groups", () => {
  const scenario = JSON.parse(
    readFileSync(path.join(PROTOCOL_LOAD_DIR, "scenarios/host-fairness.json"), "utf8")
  )
  assert.equal(parseScenario(scenario).workload.kind, "host-chat-turn")
  scenario.workload.senders[1].group = scenario.workload.senders[0].group
  assert.deepEqual(
    problemsOf(() => parseScenario(scenario)),
    ['sender group "heavy" is named twice']
  )
  scenario.workload.senders = []
  assert.ok(problemsOf(() => parseScenario(scenario)).some((problem) => /senders/.test(problem)))
})

test("a network profile names unique toxics, real stages, and only on a Host scenario", () => {
  const weak = () =>
    JSON.parse(
      readFileSync(path.join(PROTOCOL_LOAD_DIR, "scenarios/host-weak-network.json"), "utf8")
    )
  const parsed = parseScenario(weak())
  assert.deepEqual(
    parsed.network?.toxics.map((toxic) => toxic.kind),
    ["latency", "latency", "bandwidth", "reset", "timeout"]
  )
  const twice = weak()
  twice.network.toxics[1].name = twice.network.toxics[0].name
  twice.network.toxics[2].stages = ["nowhere"]
  assert.deepEqual(
    problemsOf(() => parseScenario(twice)),
    ['toxic "slow-up" is named twice', 'toxic "narrow" names no stage "nowhere"']
  )
  // Each kind carries its own attributes and no other's.
  const crossed = weak()
  crossed.network.toxics[2].latencyMs = 5
  assert.ok(problemsOf(() => parseScenario(crossed)).length > 0)
  const unbounded = weak()
  unbounded.network.toxics[3].toxicity = 0
  assert.ok(problemsOf(() => parseScenario(unbounded)).length > 0)
  // The gateway bench runs in process: there is no network to shape.
  const gateway = { ...quick(), network: weak().network }
  assert.ok(
    problemsOf(() => parseScenario(gateway)).includes("/network boolean schema is false"),
    problemsOf(() => parseScenario(gateway)).join()
  )
})
