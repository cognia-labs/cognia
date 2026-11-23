import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  NO_FAULTS,
  binSamples,
  calibratedProfile,
  cutAfter,
  drawFrom,
  endpointWithoutSecrets,
  formatProfile,
  planRequest,
  planTokens,
  profileNameFor,
} from "./profile.ts"
import { PROTOCOL_LOAD_DIR, parseProviderProfile, type ProviderProfile } from "./scenario.ts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const bounds: number[] = JSON.parse(
  readFileSync(path.join(REPO_ROOT, "protocol/perf-histogram-buckets.json"), "utf8")
).upperBounds
const chatProfile = (): ProviderProfile =>
  JSON.parse(
    readFileSync(path.join(PROTOCOL_LOAD_DIR, "provider-profiles/synthetic-chat.json"), "utf8")
  )

test("a draw picks a bucket by its count and a value inside it, as the Rust stub", () => {
  const distribution = {
    buckets: [
      { lower: 0, upper: 10, count: 1 },
      { lower: 10, upper: 30, count: 3 },
    ],
  }
  assert.equal(drawFrom(distribution, 0, 0), 0)
  assert.equal(drawFrom(distribution, 0.24, 0.5), 5)
  assert.equal(drawFrom(distribution, 0.25, 0), 10)
  assert.equal(drawFrom(distribution, 0.999, 0.5), 20)
})

test("a plan is a pure function of seed and request order", () => {
  const profile = chatProfile()
  assert.deepEqual(planRequest(profile, NO_FAULTS, 7, 3), planRequest(profile, NO_FAULTS, 7, 3))
  assert.notDeepEqual(planRequest(profile, NO_FAULTS, 7, 3), planRequest(profile, NO_FAULTS, 7, 4))
  assert.notDeepEqual(planRequest(profile, NO_FAULTS, 7, 3), planRequest(profile, NO_FAULTS, 8, 3))
})

/** Share of `values` in each of `distribution`'s buckets. */
function shares(values: number[], profile: ProviderProfile["firstTokenUs"]): number[] {
  return profile.buckets.map(
    (bucket) =>
      values.filter((value) => value >= bucket.lower && value < bucket.upper).length / values.length
  )
}

test("plans follow the profile's distributions", () => {
  const profile = chatProfile()
  const plans = Array.from({ length: 20_000 }, (_, request) =>
    planRequest(profile, NO_FAULTS, 42, request)
  )
  for (const [field, values] of [
    ["firstTokenUs", plans.map((plan) => plan.firstTokenUs)],
    ["interTokenUs", plans.flatMap((plan) => plan.gapsUs)],
  ] as const) {
    const total = profile[field].buckets.reduce((sum, bucket) => sum + bucket.count, 0)
    const measured = shares(values, profile[field])
    for (const [index, bucket] of profile[field].buckets.entries()) {
      assert.ok(
        Math.abs(measured[index] - bucket.count / total) < 0.015,
        `${field} bucket ${index}: ${measured[index]} vs ${bucket.count / total}`
      )
    }
  }
  const lengths = plans.map(planTokens)
  assert.ok(lengths.every((tokens) => tokens >= 20 && tokens <= 400))
  const mean = lengths.reduce((sum, tokens) => sum + tokens, 0) / lengths.length
  // (30·40 + 50·130 + 20·300) / 100 = 137.
  assert.ok(Math.abs(mean - 137) < 3, `mean length ${mean}`)
})

test("fault shares choose the answer and every answer keeps its timing", () => {
  const faults = {
    rateLimitShare: 0.1,
    serverErrorShare: 0.05,
    cutShare: 0.2,
    stallShare: 0.05,
    retryAfterSeconds: 2,
  }
  const plans = Array.from({ length: 20_000 }, (_, request) =>
    planRequest(chatProfile(), faults, 1, request)
  )
  const share = (answer: string) =>
    plans.filter((plan) => plan.answer === answer).length / plans.length
  assert.ok(Math.abs(share("rate-limit") - 0.1) < 0.01)
  assert.ok(Math.abs(share("server-error") - 0.05) < 0.01)
  assert.ok(Math.abs(share("cut") - 0.2) < 0.01)
  assert.ok(Math.abs(share("stall") - 0.05) < 0.01)
  assert.ok(Math.abs(share("normal") - 0.6) < 0.015)
  assert.equal(cutAfter({ answer: "cut", firstTokenUs: 0, gapsUs: [1, 1, 1, 1] }), 3)
  assert.equal(cutAfter({ answer: "cut", firstTokenUs: 0, gapsUs: [] }), 1)
})

test("samples bin onto the shared bucket bounds", () => {
  assert.deepEqual(binSamples([0, 0.5, 5, 5, 100, 1059, 1060], bounds), [
    { lower: 0, upper: 1, count: 2 },
    { lower: 5, upper: 6, count: 2 },
    { lower: 94, upper: 104, count: 1 },
    { lower: 963, upper: 1060, count: 1 },
    { lower: 1060, upper: 1166, count: 1 },
  ])
  const last = bounds[bounds.length - 1]
  assert.deepEqual(binSamples([last, last + 10.2], bounds), [
    { lower: last, upper: last + 12, count: 2 },
  ])
  assert.throws(() => binSamples([], bounds), /no samples/)
  assert.throws(() => binSamples([-1], bounds), /non-negative/)
})

test("a calibrated profile validates and its file round-trips", () => {
  const profile = calibratedProfile(
    {
      name: "fixture-model",
      endpoint: "http://user:secret@127.0.0.1:8787/v1/?key=abc#x",
      model: "fixture",
      measuredAt: "2026-11-23T10:00:00.000Z",
      firstTokenUs: [210_000, 380_000, 520_000],
      interTokenUs: [12_000, 14_000, 15_500, 40_000],
      outputTokens: [3, 1, 2],
    },
    bounds
  )
  assert.deepEqual(profile.source, {
    kind: "calibrated",
    endpoint: "http://127.0.0.1:8787/v1",
    model: "fixture",
    turns: 3,
    measuredAt: "2026-11-23T10:00:00.000Z",
  })
  const text = formatProfile(profile)
  parseProviderProfile(JSON.parse(text))
  const { $schema, ...rest } = JSON.parse(text) as ProviderProfile & { $schema: string }
  assert.equal($schema, "../provider-profile.schema.json")
  assert.deepEqual(rest, profile)
  assert.ok(text.endsWith("}\n"))
  assert.match(text, /\n {6}\{ "lower": \d+, "upper": \d+, "count": \d+ \}/)
})

test("turns of one delta still give a gap distribution", () => {
  const profile = calibratedProfile(
    {
      name: "one-delta",
      endpoint: "http://127.0.0.1/v1",
      model: "m",
      measuredAt: "2026-11-23T10:00:00.000Z",
      firstTokenUs: [1000],
      interTokenUs: [],
      outputTokens: [1],
    },
    bounds
  )
  assert.deepEqual(profile.interTokenUs.buckets, [{ lower: 0, upper: 1, count: 1 }])
  parseProviderProfile(JSON.parse(formatProfile(profile)))
})

test("names and endpoints are made safe to commit", () => {
  assert.equal(profileNameFor("ark-deepseek-v4.1-flash"), "ark-deepseek-v4-1-flash")
  assert.equal(profileNameFor("Org/Model_X"), "org-model-x")
  assert.throws(() => profileNameFor("..."), /no profile name/)
  assert.match(profileNameFor("a".repeat(80)), /^[a-z0-9][a-z0-9-]{0,63}$/)
  assert.equal(
    endpointWithoutSecrets("https://k:v@api.example.com/v1?t=1"),
    "https://api.example.com/v1"
  )
})
