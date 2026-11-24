/**
 * Provider latency profiles (ADR-0259 §10, §11): drawing from one, planning a
 * stub request with it, and building one from measured turns.
 *
 * The draws follow the gateway bench's provider stub
 * (`crates/cognia-gateway/benches/support/upstream.rs`, `plan_request`): the
 * same order (fault, first token, length, then each gap), the same fault
 * semantics, a bucket chosen by its count and a value uniform inside it. The
 * generator differs (mulberry32 here, `StdRng` there), so the two sides agree
 * in distribution, not draw for draw.
 *
 * Pure: no file system and no `import.meta`, so the Jest-run smoke fixture
 * imports it as well as the Node-run load scripts.
 */
import { createSeededRandom } from "../../../packages/eval-core/src/seeded-random.ts"
import type { DistributionBucket, ProviderFaults, ProviderProfile } from "./scenario.ts"

export interface Distribution {
  buckets: DistributionBucket[]
}

/** A draw: a bucket chosen by its count, then a value uniform inside it.
 * `pick` and `within` are two uniform draws in `[0, 1)`. */
export function drawFrom(distribution: Distribution, pick: number, within: number): number {
  const total = distribution.buckets.reduce((sum, bucket) => sum + bucket.count, 0)
  let target = pick * total
  for (const bucket of distribution.buckets) {
    if (target < bucket.count) return bucket.lower + within * (bucket.upper - bucket.lower)
    target -= bucket.count
  }
  const last = distribution.buckets[distribution.buckets.length - 1]
  return last.lower + within * (last.upper - last.lower)
}

export type StubAnswer = "normal" | "rate-limit" | "server-error" | "cut" | "stall"

/** One request's draws. */
export interface RequestPlan {
  answer: StubAnswer
  firstTokenUs: number
  /** One gap before each text delta after the first. */
  gapsUs: number[]
}

/** Text deltas the plan sends: the first, then one after each gap. */
export function planTokens(plan: RequestPlan): number {
  return plan.gapsUs.length + 1
}

/** Text deltas a cut answer sends before its connection breaks, as the
 * Rust stub's `cut_after`. */
export function cutAfter(plan: RequestPlan): number {
  return Math.ceil(planTokens(plan) / 2)
}

/** No faults: every request answers normally. */
export const NO_FAULTS: ProviderFaults = {
  rateLimitShare: 0,
  serverErrorShare: 0,
  cutShare: 0,
  stallShare: 0,
  retryAfterSeconds: 1,
}

/** murmur3's 32-bit finalizer: spreads (seed, request) over the generator's
 * seed space, so requests' streams do not start one draw apart. Runners use it
 * for any per-request draw that must not depend on iteration order. */
export function mixSeed(seed: number, request: number): number {
  let value = (seed ^ Math.imul(request + 1, 0x9e3779b1)) >>> 0
  value = Math.imul(value ^ (value >>> 16), 0x85ebca6b)
  value = Math.imul(value ^ (value >>> 13), 0xc2b2ae35)
  return (value ^ (value >>> 16)) >>> 0
}

/** The draws for the `request`-th request (0-based) a stub receives. One
 * generator per request, so concurrent requests cannot reorder each other's
 * draws. */
export function planRequest(
  profile: ProviderProfile,
  faults: ProviderFaults,
  seed: number,
  request: number
): RequestPlan {
  const random = createSeededRandom(mixSeed(seed, request))
  const fault = random()
  let threshold = 0
  let answer: StubAnswer = "normal"
  for (const [share, candidate] of [
    [faults.rateLimitShare, "rate-limit"],
    [faults.serverErrorShare, "server-error"],
    [faults.cutShare, "cut"],
    [faults.stallShare, "stall"],
  ] as const) {
    threshold += share
    if (fault < threshold) {
      answer = candidate
      break
    }
  }
  const firstTokenUs = drawFrom(profile.firstTokenUs, random(), random())
  const tokens = Math.max(1, Math.round(drawFrom(profile.outputTokens, random(), random())))
  const gapsUs = Array.from({ length: tokens - 1 }, () =>
    drawFrom(profile.interTokenUs, random(), random())
  )
  return { answer, firstTokenUs, gapsUs }
}

/**
 * Bins samples onto the shared bucket table (`protocol/perf-histogram-buckets.json`):
 * bucket 0 is `[0, upperBounds[0])`, bucket i is `[upperBounds[i-1], upperBounds[i])`.
 * Only non-empty buckets are kept, ascending. A sample at or past the last
 * bound lands in `[last bound, largest sample + 1)`: the table's overflow
 * bucket has no upper bound to write.
 */
export function binSamples(samples: number[], upperBounds: number[]): DistributionBucket[] {
  if (samples.length === 0) throw new Error("no samples to bin")
  if (upperBounds.length === 0) throw new Error("no bucket bounds")
  const counts = new Map<number, number>()
  let overflow = 0
  let largest = 0
  for (const sample of samples) {
    if (!Number.isFinite(sample) || sample < 0) {
      throw new Error(`sample ${sample} is not a finite, non-negative number`)
    }
    // First bound above the sample, by binary search.
    let low = 0
    let high = upperBounds.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (sample < upperBounds[middle]) high = middle
      else low = middle + 1
    }
    if (low === upperBounds.length) {
      overflow += 1
      largest = Math.max(largest, sample)
    } else {
      counts.set(low, (counts.get(low) ?? 0) + 1)
    }
  }
  const buckets = [...counts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, count]) => ({
      lower: index === 0 ? 0 : upperBounds[index - 1],
      upper: upperBounds[index],
      count,
    }))
  if (overflow > 0) {
    const lower = upperBounds[upperBounds.length - 1]
    buckets.push({ lower, upper: Math.max(lower, Math.ceil(largest)) + 1, count: overflow })
  }
  return buckets
}

/** Where turns went, without credentials, query or fragment: what a
 * calibrated profile's `source.endpoint` records. */
export function endpointWithoutSecrets(url: string): string {
  const parsed = new URL(url)
  parsed.username = ""
  parsed.password = ""
  parsed.search = ""
  parsed.hash = ""
  return parsed.toString().replace(/\/$/, "")
}

/** A profile name (`^[a-z0-9][a-z0-9-]{0,63}$`) derived from a model id. */
export function profileNameFor(model: string): string {
  const name = model
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "")
  if (!name) throw new Error(`model "${model}" gives no profile name; pass one`)
  return name
}

export interface MeasuredTurns {
  name: string
  endpoint: string
  model: string
  measuredAt: string
  /** Per turn: request sent → first text delta, µs. */
  firstTokenUs: number[]
  /** Every gap between consecutive text deltas of a turn, µs. */
  interTokenUs: number[]
  /** Per turn: text deltas. */
  outputTokens: number[]
}

/** A calibrated profile from measured turns, on the shared bucket bounds. */
export function calibratedProfile(turns: MeasuredTurns, upperBounds: number[]): ProviderProfile {
  if (turns.firstTokenUs.length !== turns.outputTokens.length) {
    throw new Error("every turn needs its first-token time and its length")
  }
  return {
    name: turns.name,
    source: {
      kind: "calibrated",
      endpoint: endpointWithoutSecrets(turns.endpoint),
      model: turns.model,
      turns: turns.outputTokens.length,
      measuredAt: turns.measuredAt,
    },
    firstTokenUs: { buckets: binSamples(turns.firstTokenUs, upperBounds) },
    // A turn of one delta has no gap; a profile still needs a gap
    // distribution, so all-single-delta turns give one zero-length gap.
    interTokenUs: {
      buckets: binSamples(turns.interTokenUs.length ? turns.interTokenUs : [0], upperBounds),
    },
    outputTokens: { buckets: binSamples(turns.outputTokens, upperBounds) },
  }
}

/** The profile file's text: the committed profiles' layout, one bucket per
 * line, so a recalibration diffs bucket by bucket. */
export function formatProfile(profile: ProviderProfile): string {
  const distribution = (key: "firstTokenUs" | "interTokenUs" | "outputTokens") =>
    [
      `  "${key}": {`,
      `    "buckets": [`,
      profile[key].buckets
        .map(
          (bucket) =>
            `      { "lower": ${bucket.lower}, "upper": ${bucket.upper}, "count": ${bucket.count} }`
        )
        .join(",\n"),
      `    ]`,
      `  }`,
    ].join("\n")
  const source = JSON.stringify(profile.source, null, 2).replace(/\n/g, "\n  ")
  return [
    `{`,
    `  "$schema": "../provider-profile.schema.json",`,
    `  "name": ${JSON.stringify(profile.name)},`,
    `  "source": ${source},`,
    `${distribution("firstTokenUs")},`,
    `${distribution("interTokenUs")},`,
    `${distribution("outputTokens")}`,
    `}`,
    ``,
  ].join("\n")
}
