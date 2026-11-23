/**
 * Open-arrival planning and scheduling (ADR-0259 §9).
 *
 * Arrivals are planned by time from the scenario's stages, never by when an
 * earlier request finished. An arrival that finds every generator slot busy
 * is dropped and counted: it is never sent late. The time between the planned
 * and the actual send is recorded as send lag, so a run can tell when it
 * measured the generator. The gateway bench's scheduler
 * (`crates/cognia-gateway/benches/support/arrival.rs`) uses the same math.
 */
import { createSeededRandom } from "../../../packages/eval-core/src/seeded-random.ts"
import type { ArrivalProcess, Scenario, Stage } from "./scenario.ts"

export interface PlannedArrival {
  /** 0-based across the whole run. */
  index: number
  stageIndex: number
  /** Planned send time, in milliseconds from the start of the run. */
  atMs: number
}

/**
 * The time (ms from the stage start) at which a stage has planned `count`
 * arrivals, when its rate changes linearly from `fromPerSecond` to
 * `toPerSecond` over `durationMs`; `null` when the stage never reaches it.
 *
 * The cumulative count is Λ(t) = a·t + k·t² with a the start rate and
 * k = (b − a) / 2T. Solving Λ(t) = n in the form 2n / (a + √(a² + 4kn)) stays
 * exact for a flat rate (k = 0) and a ramp from zero (a = 0).
 */
export function stageTimeOfCount(
  count: number,
  fromPerSecond: number,
  toPerSecond: number,
  durationMs: number
): number | null {
  if (count <= 0) return 0
  const a = fromPerSecond / 1000
  const b = toPerSecond / 1000
  const k = (b - a) / (2 * durationMs)
  const discriminant = a * a + 4 * k * count
  if (discriminant < 0) return null
  const denominator = a + Math.sqrt(discriminant)
  if (denominator <= 0) return null
  const t = (2 * count) / denominator
  return t <= durationMs ? t : null
}

/** Arrivals a stage plans on average: the integral of its rate. */
export function stageExpectedArrivals(stage: Stage): number {
  const from = stage.rampFromPerSecond ?? stage.ratePerSecond
  return (((from + stage.ratePerSecond) / 2) * stage.durationMs) / 1000
}

/** The stage's mean planned rate, per second. */
export function stageMeanRate(stage: Stage): number {
  return ((stage.rampFromPerSecond ?? stage.ratePerSecond) + stage.ratePerSecond) / 2
}

/**
 * One stage's planned offsets (ms from its start), ascending.
 *
 * Constant: the k-th arrival (0-based) lands where Λ reaches k + ½, so a flat
 * stage of rate r and length T plans r·T arrivals spaced 1/r apart, each in the
 * middle of its interval, and stages never double up at a boundary.
 * Poisson: unit-rate exponential gaps mapped through Λ⁻¹ (time rescaling), so
 * the count is Poisson with mean Λ(T) and the gaps follow the ramp.
 */
export function* stageOffsets(
  stage: Stage,
  process: ArrivalProcess,
  random: () => number
): Generator<number> {
  const from = stage.rampFromPerSecond ?? stage.ratePerSecond
  if (process === "constant") {
    for (let k = 0; ; k += 1) {
      const t = stageTimeOfCount(k + 0.5, from, stage.ratePerSecond, stage.durationMs)
      if (t === null) return
      yield t
    }
  }
  let cumulative = 0
  for (;;) {
    cumulative += -Math.log(1 - random())
    const t = stageTimeOfCount(cumulative, from, stage.ratePerSecond, stage.durationMs)
    if (t === null) return
    yield t
  }
}

/** Every planned arrival of a scenario, in time order. */
export function* planArrivals(scenario: Scenario): Generator<PlannedArrival> {
  const random = createSeededRandom(scenario.seed)
  let stageStartMs = 0
  let index = 0
  for (const [stageIndex, stage] of scenario.stages.entries()) {
    for (const offset of stageOffsets(stage, scenario.arrival.process, random)) {
      yield { index, stageIndex, atMs: stageStartMs + offset }
      index += 1
    }
    stageStartMs += stage.durationMs
  }
}

export interface SchedulerClock {
  /** Milliseconds since the run started. */
  now(): number
  /** Resolves once `now()` has reached `atMs`; at once when it already has. */
  sleepUntil(atMs: number): Promise<void>
}

/** Wall-clock scheduler time from `performance.now()`, starting at 0. */
export function realClock(): SchedulerClock {
  const origin = performance.now()
  const now = () => performance.now() - origin
  return {
    now,
    sleepUntil: (atMs) => {
      const wait = atMs - now()
      return wait <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, wait))
    },
  }
}

export type SendResult<T> = { ok: true; value: T } | { ok: false; error: unknown }

export interface StageCounts {
  planned: number
  sent: number
  dropped: number
  peakInFlight: number
}

export interface RunArrivalsOptions<T> {
  arrivals: Iterable<PlannedArrival>
  stageCount: number
  maxInFlight: number
  clock: SchedulerClock
  /** Sends one arrival. It should not throw; a throw is reported as an error result. */
  send: (arrival: PlannedArrival, sentAtMs: number) => Promise<T>
  onSent?: (arrival: PlannedArrival, lagMs: number) => void
  onDropped?: (arrival: PlannedArrival) => void
  onSettled?: (arrival: PlannedArrival, result: SendResult<T>) => void
}

/**
 * Sends every planned arrival at its time while a generator slot is free, and
 * drops it otherwise. Resolves when every sent request has settled.
 */
export async function runArrivals<T>(options: RunArrivalsOptions<T>): Promise<StageCounts[]> {
  const counts: StageCounts[] = Array.from({ length: options.stageCount }, () => ({
    planned: 0,
    sent: 0,
    dropped: 0,
    peakInFlight: 0,
  }))
  const inFlight = new Set<Promise<void>>()
  for (const arrival of options.arrivals) {
    await options.clock.sleepUntil(arrival.atMs)
    const stage = counts[arrival.stageIndex]
    stage.planned += 1
    if (inFlight.size >= options.maxInFlight) {
      stage.dropped += 1
      options.onDropped?.(arrival)
      continue
    }
    const sentAtMs = options.clock.now()
    stage.sent += 1
    options.onSent?.(arrival, Math.max(0, sentAtMs - arrival.atMs))
    const settled = (async () => {
      let result: SendResult<T>
      try {
        result = { ok: true, value: await options.send(arrival, sentAtMs) }
      } catch (error) {
        result = { ok: false, error }
      }
      options.onSettled?.(arrival, result)
    })()
    const tracked = settled.finally(() => inFlight.delete(tracked))
    inFlight.add(tracked)
    stage.peakInFlight = Math.max(stage.peakInFlight, inFlight.size)
  }
  await Promise.all(inFlight)
  return counts
}
