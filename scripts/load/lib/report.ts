/**
 * Builds the windows of an LD1 load report (`protocol/load/report.schema.json`)
 * from a Node runner's observations, with the same semantics as the gateway
 * bench (`crates/cognia-gateway/benches/support/{load_report,latency}.rs`):
 *
 * - every latency is a histogram on `protocol/perf-histogram-buckets.json`;
 *   a quantile is the midpoint of the bucket it falls in, clamped to the
 *   observed min and max, or the overflow bucket's lower bound flagged
 *   `atLeast`;
 * - send lag covers every sent arrival, admission wait the admitted ones, and
 *   every other distribution completed requests only;
 * - goodput counts completed requests within both of the scenario's
 *   thresholds;
 * - a run whose generator dropped too many arrivals or sent them too late is
 *   invalid: it measured itself.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import type { StageCounts } from "./arrival.ts"
import type { Scenario } from "./scenario.ts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")

/** Exclusive upper bounds of the finite buckets, µs, ascending. */
export const BUCKET_UPPER_BOUNDS_US: readonly number[] = (() => {
  const table = JSON.parse(
    readFileSync(path.join(REPO_ROOT, "protocol/perf-histogram-buckets.json"), "utf8")
  ) as { unit: string; upperBounds: number[] }
  if (table.unit !== "us") throw new Error(`bucket table unit is ${table.unit}, expected us`)
  return table.upperBounds
})()

export type Outcome =
  | "completed"
  | "non-success-status"
  | "empty-body"
  | "missing-terminal-event"
  | "stream-error"
  | "invalid-body"
  | "transport-error"
  | "rejected-capacity"
  | "rejected-rate-limit"
  | "rejected-quota"
  | "timeout"

export interface Quantile {
  us: number
  atLeast: boolean
}

export interface LatencyBucket {
  lowerUs: number
  upperUs: number | null
  count: number
}

export interface Latency {
  count: number
  minUs: number | null
  maxUs: number | null
  p50: Quantile | null
  p95: Quantile | null
  p99: Quantile | null
  buckets: LatencyBucket[]
}

/** Index of the bucket holding `us`; the overflow bucket is the last. */
function bucketIndex(us: number): number {
  let lo = 0
  let hi = BUCKET_UPPER_BOUNDS_US.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (BUCKET_UPPER_BOUNDS_US[mid] <= us) lo = mid + 1
    else hi = mid
  }
  return lo
}

function bucketRange(index: number): [number, number | null] {
  return [
    index === 0 ? 0 : BUCKET_UPPER_BOUNDS_US[index - 1],
    index === BUCKET_UPPER_BOUNDS_US.length ? null : BUCKET_UPPER_BOUNDS_US[index],
  ]
}

export class LatencyRecorder {
  private readonly counts = new Map<number, number>()
  private total = 0
  private min = 0
  private max = 0

  recordUs(micros: number): void {
    const us = Math.max(0, micros)
    const index = bucketIndex(Math.round(us))
    this.counts.set(index, (this.counts.get(index) ?? 0) + 1)
    if (this.total === 0) {
      this.min = us
      this.max = us
    } else {
      this.min = Math.min(this.min, us)
      this.max = Math.max(this.max, us)
    }
    this.total += 1
  }

  recordMs(ms: number): void {
    this.recordUs(ms * 1000)
  }

  get count(): number {
    return this.total
  }

  quantile(q: number): Quantile | null {
    if (this.total === 0) return null
    const target = Math.max(1, Math.ceil(Math.min(1, Math.max(0, q)) * this.total))
    let cumulative = 0
    for (const index of [...this.counts.keys()].sort((a, b) => a - b)) {
      cumulative += this.counts.get(index) ?? 0
      if (cumulative < target) continue
      const [lower, upper] = bucketRange(index)
      if (upper === null) return { us: lower, atLeast: true }
      return { us: Math.min(this.max, Math.max(this.min, (lower + upper) / 2)), atLeast: false }
    }
    throw new Error("bucket counts do not add up to the total")
  }

  summary(): Latency {
    const has = this.total > 0
    return {
      count: this.total,
      minUs: has ? this.min : null,
      maxUs: has ? this.max : null,
      p50: this.quantile(0.5),
      p95: this.quantile(0.95),
      p99: this.quantile(0.99),
      buckets: [...this.counts.entries()]
        .sort(([a], [b]) => a - b)
        .map(([index, count]) => {
          const [lowerUs, upperUs] = bucketRange(index)
          return { lowerUs, upperUs, count }
        }),
    }
  }

  /** Absent, not zero, without samples: nothing completed. */
  summaryOrNull(): Latency | null {
    return this.total > 0 ? this.summary() : null
  }
}

/** What a runner saw of one sent arrival. */
export interface Observation {
  outcome: Outcome
  /** The HTTP status of the request that asked for admission; null when none came back. */
  status: number | null
  /** The system under test accepted it for work. */
  admitted: boolean
  sendLagMs: number
  admissionMs?: number
  firstByteMs?: number
  firstTextMs?: number
  interTextMs: number[]
  completionMs?: number
}

export interface Window {
  counts: { planned: number; sent: number; dropped: number; admitted: number; completed: number }
  outcomes: Partial<Record<Outcome, number>>
  statuses: Record<string, number>
  sendLagUs: Latency
  firstByteUs: Latency | null
  firstTextUs: Latency | null
  interTextUs: Latency | null
  completionUs: Latency | null
  admissionWaitUs?: Latency | null
  completedPerSecond: number
  goodputPerSecond: number
  peakInFlight: number
}

export interface WindowOptions {
  goodput: Scenario["goodput"]
  durationMs: number
  /** Report admission wait (the Host runner does; the gateway bench does not). */
  admissionWait: boolean
}

/** Whether a completed observation is within the goodput thresholds. */
export function isGood(observation: Observation, goodput: Scenario["goodput"]): boolean {
  return (
    observation.outcome === "completed" &&
    observation.firstTextMs !== undefined &&
    observation.firstTextMs <= goodput.maxFirstTextMs &&
    observation.completionMs !== undefined &&
    observation.completionMs <= goodput.maxCompletionMs
  )
}

export function buildWindow(
  counts: StageCounts,
  observations: readonly Observation[],
  options: WindowOptions
): Window {
  const sendLag = new LatencyRecorder()
  const admission = new LatencyRecorder()
  const firstByte = new LatencyRecorder()
  const firstText = new LatencyRecorder()
  const interText = new LatencyRecorder()
  const completion = new LatencyRecorder()
  const outcomes: Partial<Record<Outcome, number>> = {}
  const statuses: Record<string, number> = {}
  let admitted = 0
  let completed = 0
  let good = 0
  for (const observation of observations) {
    sendLag.recordMs(observation.sendLagMs)
    outcomes[observation.outcome] = (outcomes[observation.outcome] ?? 0) + 1
    if (observation.status !== null && observation.status !== 200) {
      const key = String(observation.status)
      statuses[key] = (statuses[key] ?? 0) + 1
    }
    if (observation.admitted) {
      admitted += 1
      if (observation.admissionMs !== undefined) admission.recordMs(observation.admissionMs)
    }
    if (observation.outcome !== "completed") continue
    completed += 1
    if (observation.firstByteMs !== undefined) firstByte.recordMs(observation.firstByteMs)
    if (observation.firstTextMs !== undefined) firstText.recordMs(observation.firstTextMs)
    for (const gap of observation.interTextMs) interText.recordMs(gap)
    if (observation.completionMs !== undefined) completion.recordMs(observation.completionMs)
    if (isGood(observation, options.goodput)) good += 1
  }
  const seconds = options.durationMs / 1000
  const perSecond = (count: number) => (seconds > 0 ? count / seconds : 0)
  return {
    counts: {
      planned: counts.planned,
      sent: counts.sent,
      dropped: counts.dropped,
      admitted,
      completed,
    },
    outcomes,
    statuses,
    sendLagUs: sendLag.summary(),
    firstByteUs: firstByte.summaryOrNull(),
    firstTextUs: firstText.summaryOrNull(),
    interTextUs: interText.summaryOrNull(),
    completionUs: completion.summaryOrNull(),
    ...(options.admissionWait ? { admissionWaitUs: admission.summaryOrNull() } : {}),
    completedPerSecond: perSecond(completed),
    goodputPerSecond: perSecond(good),
    peakInFlight: counts.peakInFlight,
  }
}

/** The stage counts of several stages together. */
export function sumCounts(stages: readonly StageCounts[]): StageCounts {
  return stages.reduce(
    (sum, stage) => ({
      planned: sum.planned + stage.planned,
      sent: sum.sent + stage.sent,
      dropped: sum.dropped + stage.dropped,
      peakInFlight: Math.max(sum.peakInFlight, stage.peakInFlight),
    }),
    { planned: 0, sent: 0, dropped: 0, peakInFlight: 0 }
  )
}

/** Why the run measured the generator, empty when it did not (§9). */
export function generatorInvalidReasons(scenario: Scenario, total: Window): string[] {
  const reasons: string[] = []
  const { maxDroppedShare, maxSendLagP99Ms } = scenario.validity
  if (total.counts.planned > 0) {
    const share = total.counts.dropped / total.counts.planned
    if (share >= maxDroppedShare) {
      reasons.push(
        `the generator dropped ${total.counts.dropped} of ${total.counts.planned} planned arrivals (${(share * 100).toFixed(2)}%, limit ${(maxDroppedShare * 100).toFixed(2)}%)`
      )
    }
  }
  const p99 = total.sendLagUs.p99
  if (p99) {
    const limitUs = maxSendLagP99Ms * 1000
    if (p99.us > limitUs || (p99.atLeast && p99.us >= limitUs)) {
      reasons.push(
        `send lag p99 ${p99.atLeast ? "≥ " : ""}${(p99.us / 1000).toFixed(1)} ms exceeds ${maxSendLagP99Ms} ms`
      )
    }
  }
  return reasons
}

export interface Environment {
  os: string
  osVersion: string | null
  arch: string
  cpuModel: string | null
  logicalCpus: number
  totalMemoryBytes: number | null
}

/** Node's names to the ones the Rust runner reports (`std::env::consts`). */
const OS_NAMES: Record<string, string> = { darwin: "macos", win32: "windows" }
const ARCH_NAMES: Record<string, string> = { arm64: "aarch64", x64: "x86_64", ia32: "x86" }

/** This machine's identity, the fields ADR-0035 compares on. */
export function environment(): Environment {
  const cpus = os.cpus()
  const model = cpus[0]?.model?.trim()
  const memory = os.totalmem()
  return {
    os: OS_NAMES[process.platform] ?? process.platform,
    osVersion: os.version() || null,
    arch: ARCH_NAMES[process.arch] ?? process.arch,
    cpuModel: model ? model : null,
    logicalCpus: Math.max(1, os.availableParallelism()),
    totalMemoryBytes: memory > 0 ? memory : null,
  }
}

/** The commit this checkout is at, when git can say. */
export function headCommit(cwd = REPO_ROOT): string | null {
  try {
    const commit = execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    return commit || null
  } catch {
    return null
  }
}
