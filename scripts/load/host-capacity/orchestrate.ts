/**
 * One Host capacity run (ADR-0259 §9, §11): open arrivals by the scenario's
 * stages, each sent by its sender through a transport, while the Host's
 * `/metrics` is read before the run, on a sampling cadence, at every stage
 * end and after the drain.
 *
 * The cross-check compares the runner's own counts with the Host's between
 * consecutive readings at the stage ends, the drain and the whole run. Both
 * sides are cumulative counters read at the same moment, so a window is a
 * pair of deltas; the runner's are taken when the Host's answer arrives.
 *
 * Everything that waits goes through the scheduler clock, so tests drive a
 * run in virtual time.
 */
import {
  planArrivals,
  runArrivals,
  type PlannedArrival,
  type SchedulerClock,
  type StageCounts,
} from "../lib/arrival.ts"
import type { Observation } from "../lib/report.ts"
import type { HostChatTurnWorkload, Scenario } from "../lib/scenario.ts"
import { countsDelta, type ContainerUsage, type HostCounts, type HostGauges } from "./metrics.ts"
import { createSenderPicker, type Sender } from "./senders.ts"
import type { RefusalReason, Tally } from "./turns.ts"
import { crossCheckWindow, type CrossCheckWindow } from "./verdict.ts"

/** What the runner saw of one sent turn. */
export interface SentTurn {
  observation: Observation
  /** Set when the Host refused the send with a 429 or an overloaded 503. */
  refusal?: { reason: RefusalReason; retryAfter: boolean; latencyMs: number }
  /** Set when the send was answered with another non-200 status. */
  unexpectedStatus?: number
}

export interface Settlement {
  duplicateSettles: number
  lostAfterAdmission: number
  lateSettles: number
  eventStreamReconnects: number
  resyncs: number
  /** Sends whose answer never arrived (the connection broke). */
  unansweredSends: number
  /** Of those, the ones the Host went on to end. */
  unansweredEnded: number
  /** Each reconnect's time from the socket closing to the Host confirming the subscription again, ms. */
  resumeMs: number[]
}

export interface CapacityTransport {
  /**
   * Send one turn and wait for its end or the scenario's timeout. Never
   * throws: every failure is an outcome. Ends and refusals go to `tally` as
   * they arrive, late ones included.
   */
  send(sender: Sender, arrival: PlannedArrival, sentAtMs: number): Promise<SentTurn>
  /** Sends that have not ended yet, a lost answer's included: what the drain waits for. */
  openTurns(): number
  /** Settlement facts so far; read once the drain is over. */
  settlement(): Settlement
  readonly tally: Tally
}

export type HostReading =
  { ok: true; counts: HostCounts; gauges: HostGauges } | { ok: false; error: string }

export interface HostProbe {
  read(): Promise<HostReading>
  /** cAdvisor's view of the Host's container, when the run has a Prometheus. */
  container?: () => Promise<ContainerUsage>
}

export interface GaugeSample {
  atMs: number
  stageIndex: number
  gauges: HostGauges | null
  container: ContainerUsage | null
}

export interface ArrivalResult {
  arrival: PlannedArrival
  sender: Sender
  /** Null for a dropped arrival. */
  sent: SentTurn | null
}

export interface CapacityRun {
  /** Run-clock ms at which the first stage began. */
  originMs: number
  stages: StageCounts[]
  /** One per planned arrival, in plan order. */
  results: ArrivalResult[]
  windows: CrossCheckWindow[]
  samples: GaugeSample[]
  settlement: Settlement
  /** The first few errors a transport threw (a transport bug: it should not throw). */
  transportErrors: string[]
  /** First stage start to the end of the drain. */
  durationMs: number
}

export interface RunCapacityOptions {
  scenario: Scenario & { workload: HostChatTurnWorkload }
  senders: readonly Sender[]
  clock: SchedulerClock
  transport: CapacityTransport
  probe: HostProbe
  /** Gauges are read this often while the stages run, besides at every stage end. */
  sampleEveryMs: number
  /** How long the drain waits for admitted turns past their timeout to end late. */
  drainGraceMs: number
  toleranceShare: number
  toleranceAbsolute: number
  /**
   * The weak network: `enter(i)` shapes the link for stage `i` (stage 0's
   * before the baseline reading, the others at their start), `leave()`
   * clears it when the stages end, before the drain. Neither throws.
   */
  network?: { enter(stageIndex: number): Promise<void>; leave(): Promise<void> }
}

interface Reading {
  atMs: number
  host: HostReading
  runner: HostCounts
  unanswered: number
}

/** The run-clock times at which each stage ends, from the first stage's start. */
export function stageEnds(scenario: Scenario, originMs: number): number[] {
  const ends: number[] = []
  let at = originMs
  for (const stage of scenario.stages) {
    at += stage.durationMs
    ends.push(at)
  }
  return ends
}

/**
 * When the Host is read while the stages run: every `sampleEveryMs` and at
 * every stage end, in time order, each with the stage it belongs to. A
 * stage's end reading belongs to the stage that ended.
 */
export function readingSchedule(
  ends: readonly number[],
  originMs: number,
  sampleEveryMs: number
): Array<{ atMs: number; stageIndex: number; stageEnd: boolean }> {
  const points: Array<{ atMs: number; stageIndex: number; stageEnd: boolean }> = []
  let stageStart = originMs
  for (const [stageIndex, end] of ends.entries()) {
    if (sampleEveryMs > 0) {
      for (let at = stageStart + sampleEveryMs; at < end; at += sampleEveryMs) {
        points.push({ atMs: at, stageIndex, stageEnd: false })
      }
    }
    points.push({ atMs: end, stageIndex, stageEnd: true })
    stageStart = end
  }
  return points
}

function transportFailure(lagMs: number): SentTurn {
  return {
    observation: {
      outcome: "transport-error",
      status: null,
      admitted: false,
      sendLagMs: lagMs,
      interTextMs: [],
    },
  }
}

/** At most this many transport errors are kept for the summary; the outcomes count them all. */
const KEPT_TRANSPORT_ERRORS = 10

export async function runCapacity(options: RunCapacityOptions): Promise<CapacityRun> {
  const { scenario, clock, transport, probe } = options
  const pick = createSenderPicker(options.senders, scenario.seed)
  const read = async (): Promise<Reading> => {
    const host = await probe.read()
    return {
      atMs: clock.now(),
      host,
      runner: transport.tally.snapshot(),
      unanswered: transport.tally.unanswered(),
    }
  }

  await options.network?.enter(0)
  const baseline = await read()
  const originMs = clock.now()
  const ends = stageEnds(scenario, originMs)
  const results: ArrivalResult[] = []
  const lags = new Map<number, number>()
  const transportErrors: string[] = []

  function* arrivals(): Generator<PlannedArrival> {
    for (const arrival of planArrivals(scenario)) {
      const shifted = { ...arrival, atMs: arrival.atMs + originMs }
      results[arrival.index] = { arrival: shifted, sender: pick(arrival.index), sent: null }
      yield shifted
    }
  }

  const stageReadings: Reading[] = []
  const samples: GaugeSample[] = []
  const sampling = (async () => {
    for (const point of readingSchedule(ends, originMs, options.sampleEveryMs)) {
      await clock.sleepUntil(point.atMs)
      const [reading, container] = await Promise.all([
        read(),
        probe.container ? probe.container() : Promise.resolve(null),
      ])
      samples.push({
        atMs: reading.atMs,
        stageIndex: point.stageIndex,
        gauges: reading.host.ok ? reading.host.gauges : null,
        container,
      })
      if (point.stageEnd) stageReadings.push(reading)
    }
  })()

  const shaping = (async () => {
    if (!options.network) return
    let start = originMs
    for (const [index, stage] of scenario.stages.entries()) {
      if (index > 0) {
        await clock.sleepUntil(start)
        await options.network.enter(index)
      }
      start += stage.durationMs
    }
    await clock.sleepUntil(start)
    await options.network.leave()
  })()

  const stages = await runArrivals<SentTurn>({
    arrivals: arrivals(),
    stageCount: scenario.stages.length,
    maxInFlight: scenario.maxInFlight,
    clock,
    send: (arrival, sentAtMs) => transport.send(results[arrival.index].sender, arrival, sentAtMs),
    onSent: (arrival, lagMs) => lags.set(arrival.index, lagMs),
    onSettled: (arrival, result) => {
      results[arrival.index].sent = result.ok
        ? result.value
        : transportFailure(lags.get(arrival.index) ?? 0)
      if (!result.ok && transportErrors.length < KEPT_TRANSPORT_ERRORS) {
        transportErrors.push(
          result.error instanceof Error ? result.error.message : String(result.error)
        )
      }
    },
  })
  await Promise.all([sampling, shaping])

  // The drain: admitted turns past their timeout may still end, late.
  if (transport.openTurns() > 0 && options.drainGraceMs > 0) {
    await clock.sleepUntil(clock.now() + options.drainGraceMs)
  }
  const final = await read()

  const window = (
    name: string,
    from: Reading,
    to: Reading,
    toleranceAbsolute: number
  ): CrossCheckWindow => {
    const hostError = !from.host.ok ? from.host.error : !to.host.ok ? to.host.error : undefined
    return crossCheckWindow({
      name,
      fromMs: Math.max(0, from.atMs - originMs),
      toMs: Math.max(0, to.atMs - originMs),
      runner: countsDelta(to.runner, from.runner),
      host: from.host.ok && to.host.ok ? countsDelta(to.host.counts, from.host.counts) : null,
      unanswered: transport.tally.possibleRefusals(from.unanswered, to.unanswered),
      ...(hostError === undefined ? {} : { hostError }),
      toleranceShare: options.toleranceShare,
      toleranceAbsolute,
    })
  }
  const windows: CrossCheckWindow[] = []
  let previous = baseline
  for (const [index, reading] of stageReadings.entries()) {
    windows.push(
      window(`stage ${scenario.stages[index].name}`, previous, reading, options.toleranceAbsolute)
    )
    previous = reading
  }
  windows.push(window("drain", previous, final, 0))
  windows.push(window("run", baseline, final, 0))

  return {
    originMs,
    stages,
    results,
    windows,
    samples,
    settlement: transport.settlement(),
    transportErrors,
    durationMs: Math.max(0, final.atMs - originMs),
  }
}
