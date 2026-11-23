import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"

import { evaluate, main, PROFILES, validateResult, withBaseline } from "./check-pro-ide-perf.mjs"

const run = (overrides = {}) => ({
  platform: "linux-x64",
  profile: "managed",
  codeServer: "4.128.0",
  coldReadinessMs: 3000,
  idleRssMb: 600,
  emptyRpcP95Ms: 2,
  relayOverheadP95Ms: 5,
  relayFailedSamples: 0,
  eventLoss: 0,
  samples: { emptyRpc: 200, relayOverhead: 100, eventBurst: 200 },
  ...overrides,
})
const baselines = withBaseline({}, run())

describe("regression gates: at most 20% and at most the absolute cap", () => {
  test("a run at its baseline passes every gate", () => {
    assert.deepEqual(evaluate(run(), baselines).failures, [])
  })

  test("20% of a 3 s readiness is 600 ms: 3.6 s passes, 3.7 s fails", () => {
    assert.deepEqual(evaluate(run({ coldReadinessMs: 3600 }), baselines).failures, [])
    assert.match(
      evaluate(run({ coldReadinessMs: 3700 }), baselines).failures[0],
      /cold readiness regressed by 700/
    )
  })

  test("a slow baseline does not buy more than 2 s", () => {
    const slow = withBaseline({}, run({ coldReadinessMs: 20_000 }))
    // 20% would be 4 s; the cap is 2 s.
    assert.equal(evaluate(run({ coldReadinessMs: 22_500 }), slow).failures.length, 1)
    assert.deepEqual(evaluate(run({ coldReadinessMs: 21_900 }), slow).failures, [])
  })

  test("idle RSS is capped at 150 MiB of growth", () => {
    const big = withBaseline({}, run({ idleRssMb: 1400 }))
    assert.match(evaluate(run({ idleRssMb: 1600 }), big).failures[0], /idle RSS regressed by 200/)
    assert.deepEqual(evaluate(run({ idleRssMb: 1500 }), big).failures, [])
  })

  test("getting faster is never a failure", () => {
    assert.deepEqual(evaluate(run({ coldReadinessMs: 100, idleRssMb: 10 }), baselines).failures, [])
  })

  test("each profile is compared with its own baseline", () => {
    const native = run({ profile: "native", coldReadinessMs: 9000 })
    const both = withBaseline(baselines, native)
    assert.deepEqual(evaluate(native, both).failures, [])
    assert.equal(evaluate(run({ coldReadinessMs: 9000 }), both).failures.length, 1)
  })
})

describe("absolute gates", () => {
  test("a 600 s cold start and 50,000 MiB idle fail on a platform with no baseline (audit F14)", () => {
    const { failures, lines } = evaluate(
      run({ coldReadinessMs: 600_000, idleRssMb: 50_000, emptyRpcP95Ms: 1, relayOverheadP95Ms: 1 }),
      {}
    )
    assert.deepEqual(failures, [
      "cold readiness 600000 ms exceeds 60000 ms",
      "idle RSS 50000 MiB exceeds 2048 MiB",
    ])
    assert.ok(lines.some((line) => line.startsWith("n/a  cold readiness regression")))
  })

  test("RPC p95 above 30 ms and relay p95 above 75 ms fail with or without a baseline", () => {
    const { failures } = evaluate(run({ emptyRpcP95Ms: 31, relayOverheadP95Ms: 76 }), {})
    assert.equal(failures.length, 2)
    assert.match(failures[0], /empty broker RPC p95 31 ms exceeds 30/)
    assert.match(failures[1], /relay overhead p95 76 ms exceeds 75/)
  })

  test("100 fast relay 503s fail even though their overhead is negative (audit A11)", () => {
    const fastFailures = run({ relayOverheadP95Ms: -6, relayFailedSamples: 100 })
    assert.deepEqual(validateResult(fastFailures), [])
    assert.deepEqual(evaluate(fastFailures, baselines).failures, [
      "relay samples failed 100 samples exceeds 0 samples",
    ])
  })
})

describe("event loss", () => {
  test("a single lost lifecycle event fails, and an old result without the count is rejected", () => {
    assert.match(
      evaluate(run({ eventLoss: 1 }), baselines).failures[0],
      /lifecycle events lost 1 events exceeds 0/
    )
    const { eventLoss: _dropped, ...old } = run()
    assert.deepEqual(validateResult(old), ["eventLoss is missing or not a non-negative number"])
  })
})

describe("a result with no matching baseline", () => {
  test("is not evaluable against one, says why, and does not fail", () => {
    const other = evaluate(run({ platform: "darwin-arm64" }), baselines)
    assert.deepEqual(other.failures, [])
    assert.ok(
      other.lines.some((line) => line.includes("not evaluable: no darwin-arm64 managed baseline"))
    )
    const upgraded = evaluate(run({ codeServer: "4.129.0", coldReadinessMs: 9000 }), baselines)
    assert.deepEqual(upgraded.failures, [])
    assert.ok(upgraded.lines.some((line) => line.includes("is for code-server 4.128.0")))
  })
})

describe("the result files", () => {
  test("every field must be present and every sample count positive", () => {
    assert.deepEqual(validateResult(run()), [])
    assert.deepEqual(
      validateResult(run({ idleRssMb: -1, platform: "", samples: { emptyRpc: 200 } })),
      [
        "result has no platform",
        "idleRssMb is missing or not a non-negative number",
        "no relayOverhead samples",
        "no eventBurst samples",
      ]
    )
    assert.deepEqual(validateResult(run({ profile: "other", codeServer: "" })), [
      "result has no known profile",
      "result has no code-server version",
    ])
    assert.deepEqual(validateResult(null), ["result is not an object"])
  })

  const write = (dir, profile, result) =>
    writeFileSync(join(dir, `${profile}.json`), JSON.stringify(result))

  test("a profile with no result fails, and so does a file holding another profile", () => {
    const dir = mkdtempSync(join(tmpdir(), "pro-ide-perf-"))
    const log = []
    write(dir, "managed", run({ platform: "test-only" }))
    assert.equal(
      main(["--results", dir], (line) => log.push(line)),
      1
    )
    assert.ok(
      log.some((line) => /native\.json not found: the native profile took no samples/.test(line))
    )
    write(dir, "native", run({ platform: "test-only" }))
    log.length = 0
    assert.equal(
      main(["--results", dir], (line) => log.push(line)),
      1
    )
    assert.ok(log.some((line) => line.includes("holds the managed profile")))
  })

  test("both profiles passing without a baseline pass the gate", () => {
    const dir = mkdtempSync(join(tmpdir(), "pro-ide-perf-"))
    for (const profile of PROFILES) write(dir, profile, run({ platform: "test-only", profile }))
    const log = []
    assert.equal(
      main(["--results", dir], (line) => log.push(line)),
      0
    )
    assert.ok(
      log.some((line) => line.includes("test-only, native, code-server 4.128.0; 200 emptyRpc"))
    )
  })

  test("a recorded baseline keeps the other platforms and profiles", () => {
    const recorded = withBaseline(
      { "darwin-arm64": { managed: { codeServer: "4.128.0", coldReadinessMs: 1, idleRssMb: 1 } } },
      run()
    )
    assert.deepEqual(Object.keys(recorded).sort(), ["darwin-arm64", "linux-x64"])
    assert.deepEqual(recorded["linux-x64"], {
      managed: { codeServer: "4.128.0", coldReadinessMs: 3000, idleRssMb: 600 },
    })
    const withNative = withBaseline(recorded, run({ profile: "native" }))
    assert.deepEqual(Object.keys(withNative["linux-x64"]).sort(), ["managed", "native"])
  })
})
