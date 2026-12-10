/**
 * Merge source frames into capture-cadence frames (ADR-0035, audit F02).
 *
 * Sources sample at their own cadence — the Renderer at 1 s, a Host at its
 * fastest lease — and a capture may ask for a slower one. Keeping every
 * n-th frame threw away the frames in between (a long-task spike in a
 * dropped second vanished) and then counted them as missing. Instead the
 * frames of one capture interval are merged: counts summed, peaks and
 * memory high-water marks kept, rates time-weighted, cumulative counters
 * and descriptive fields taken from the last frame, latency histograms
 * merged. A window short of source frames records the shortfall as missed
 * ticks, so an intentional merge stays a valid interval and a real loss
 * does not.
 */

import type {
  PerfFrame,
  PerfFrameFlags,
  PerfHistogram,
  ProcessSample,
  RuntimeSample,
} from "./backend/types"
import { mergeHistograms } from "./histogram"

export type ObservationMerge = "sum" | "max" | "mean" | "last"

/**
 * How each observation key combines across the frames of one interval.
 * Every key a collector emits is listed; an unknown key (a newer source)
 * falls back to `last`, the value a single-frame sample would have shown.
 */
export const OBSERVATION_MERGE: Readonly<Record<string, ObservationMerge>> = {
  "renderer.resource.count": "sum",
  "renderer.resource.observable-bytes.count": "sum",
  "renderer.resource.transfer.bytes": "sum",
  "renderer.event.count": "sum",
  "renderer.loaf.count": "sum",
  "renderer.loaf.blocking.ms": "sum",
  "renderer.loaf.render.ms": "sum",
  "renderer.loaf.app.count": "sum",
  "renderer.loaf.plugin.count": "sum",
  "renderer.loaf.third-party.count": "sum",
  "renderer.operation.count": "sum",
  "renderer.operation.success.count": "sum",
  "renderer.operation.error.count": "sum",
  "renderer.operation.cancelled.count": "sum",
  "renderer.operation.inflight.count": "max",
  "renderer.operation.dropped.count": "sum",
  "renderer.operation.dropped.active-cap.count": "sum",
  "renderer.operation.timing-omitted.count": "sum",
  "renderer.operation.startup.count": "sum",
  "renderer.operation.storage.count": "sum",
  "renderer.operation.transport.count": "sum",
  "renderer.operation.network.count": "sum",
  "renderer.host-turn.dropped.count": "sum",
  "renderer.host-turn.dropped.report.count": "sum",
  "renderer.host-turn.dropped.inflight.count": "sum",
  "renderer.host-turn.dropped.dispatch.count": "sum",
  "renderer.long-task.count": "sum",
  "renderer.long-task.total-ms": "sum",
  "renderer.long-task.max.ms": "max",
  "renderer.long-task.blocking.ms": "sum",
  "renderer.main-thread-blocked.pct": "mean",
  "renderer.user-timing.count": "sum",
  "renderer.fps": "mean",
  "renderer.js-heap.used.bytes": "max",
  "renderer.js-heap.limit.bytes": "last",
  "renderer.js-heap.utilization.pct": "max",
  "renderer.slow-frame.count": "sum",
  "node.cpu.utilization.pct": "mean",
  "node.memory.rss.bytes": "max",
  "node.heap.total.bytes": "max",
  "node.heap.used.bytes": "max",
  "node.memory.external.bytes": "max",
  "node.memory.array-buffers.bytes": "max",
  "node.event-loop.utilization.pct": "mean",
  "node.event-loop.delay.p95.ms": "max",
}

function weight(frame: PerfFrame): number {
  return Math.max(0, frame.actualIntervalMs)
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

/**
 * Combine one series of per-frame values; `null` when no frame measured it.
 * When `requireComplete` is true (continuous rate observations such as FPS or
 * CPU utilization), a merged window with any unmeasured sub-frame returns
 * `null` instead of presenting a partially measured interval as 100% covered
 * (audit UI24).
 */
function combine(
  rule: ObservationMerge,
  values: readonly { value: number | null | undefined; weight: number }[],
  requireComplete = false
): number | null {
  const measured = values.filter((item): item is { value: number; weight: number } =>
    finite(item.value)
  )
  if (measured.length === 0) return null
  if (requireComplete && measured.length < values.length) return null
  switch (rule) {
    case "sum":
      return measured.reduce((total, item) => total + item.value, 0)
    case "max":
      return Math.max(...measured.map((item) => item.value))
    case "last":
      return measured.at(-1)!.value
    case "mean": {
      const totalWeight = measured.reduce((total, item) => total + item.weight, 0)
      if (totalWeight <= 0) {
        return measured.reduce((total, item) => total + item.value, 0) / measured.length
      }
      return measured.reduce((total, item) => total + item.value * item.weight, 0) / totalWeight
    }
  }
}

function mergeObservations(frames: readonly PerfFrame[]): Record<string, number | null> {
  const keys = new Set(frames.flatMap((frame) => Object.keys(frame.observations ?? {})))
  const merged: Record<string, number | null> = {}
  for (const key of keys) {
    const rule = OBSERVATION_MERGE[key] ?? "last"
    merged[key] = combine(
      rule,
      frames.map((frame) => ({ value: frame.observations?.[key], weight: weight(frame) })),
      rule === "mean"
    )
  }
  return merged
}

function mergeDistributions(frames: readonly PerfFrame[]): Record<string, PerfHistogram> {
  const keys = new Set(frames.flatMap((frame) => Object.keys(frame.distributions ?? {})))
  const merged: Record<string, PerfHistogram> = {}
  for (const key of keys) {
    const histogram = mergeHistograms(frames.map((frame) => frame.distributions?.[key]))
    if (histogram) merged[key] = histogram
  }
  return merged
}

function processKey(process: ProcessSample): string {
  return `${process.pid}:${process.incarnation ?? ""}`
}

/** Rates are time-weighted over the frames a process appears in; memory keeps its peak. */
function mergeProcesses(frames: readonly PerfFrame[]): ProcessSample[] {
  const order: string[] = []
  const appearances = new Map<string, { process: ProcessSample; weight: number }[]>()
  for (const frame of frames) {
    for (const process of frame.processes) {
      const key = processKey(process)
      if (!appearances.has(key)) {
        appearances.set(key, [])
        order.push(key)
      }
      appearances.get(key)!.push({ process, weight: weight(frame) })
    }
  }
  return order.map((key) => {
    const seen = appearances.get(key)!
    const rate = (field: "cpuPct" | "cpuPctRaw" | "diskReadBps" | "diskWriteBps") =>
      combine(
        "mean",
        seen.map((item) => ({ value: item.process[field], weight: item.weight }))
      ) ?? 0
    return {
      ...seen.at(-1)!.process,
      cpuPct: rate("cpuPct"),
      cpuPctRaw: rate("cpuPctRaw"),
      diskReadBps: rate("diskReadBps"),
      diskWriteBps: rate("diskWriteBps"),
      memBytes: Math.max(...seen.map((item) => item.process.memBytes)),
    }
  })
}

/** Gauges keep their high-water mark, busy shares are time-weighted, counters are cumulative. */
function mergeRuntime(frames: readonly PerfFrame[]): RuntimeSample {
  const last = frames.at(-1)!.runtime
  const series = (pick: (runtime: RuntimeSample) => number) =>
    frames.map((frame) => ({ value: pick(frame.runtime), weight: weight(frame) }))
  const peak = (pick: (runtime: RuntimeSample) => number) => combine("max", series(pick)) ?? 0
  return {
    ...last,
    aliveTasks: peak((runtime) => runtime.aliveTasks),
    globalQueueDepth: peak((runtime) => runtime.globalQueueDepth),
    blockingThreads: peak((runtime) => runtime.blockingThreads),
    blockingQueueDepth: peak((runtime) => runtime.blockingQueueDepth),
    busyPct:
      combine(
        "mean",
        series((runtime) => runtime.busyPct)
      ) ?? 0,
    perWorkerBusyPct: last.perWorkerBusyPct.map(
      (_, worker) =>
        combine(
          "mean",
          frames.map((frame) => ({
            value: frame.runtime.perWorkerBusyPct[worker],
            weight: weight(frame),
          }))
        ) ?? 0
    ),
  }
}

function mergeFlags(frames: readonly PerfFrame[]): PerfFrameFlags {
  return {
    reset: frames.some((frame) => frame.flags.reset),
    discontinuity: frames.some((frame) => frame.flags.discontinuity),
    counterReset: frames.some((frame) => frame.flags.counterReset),
    sourceRestarted: frames.some((frame) => frame.flags.sourceRestarted),
  }
}

function sourceFrames(frame: PerfFrame): number {
  return frame.sourceFrameCount ?? 1
}

/**
 * Merge the source frames of one capture interval. `cadenceMs` is the
 * capture's interval; when the frames cover less of it than their own
 * sampling interval implies, the shortfall is added to `missedTicks`.
 */
export function mergeFrameWindow(frames: readonly PerfFrame[], cadenceMs: number): PerfFrame {
  if (frames.length === 0) throw new Error("A frame window needs at least one frame")
  const first = frames[0]
  const last = frames.at(-1)!
  const sourceCount = frames.reduce((total, frame) => total + sourceFrames(frame), 0)
  const coveredMs = frames.reduce((total, frame) => total + weight(frame), 0)
  const sourceIntervalMs = coveredMs / sourceCount
  const expected = sourceIntervalMs > 0 ? Math.round(cadenceMs / sourceIntervalMs) : sourceCount
  // Descriptive fields, cumulative span stats and managed processes come
  // from the last frame (`...last`).
  return {
    ...last,
    requestedIntervalMs: cadenceMs,
    actualIntervalMs: coveredMs,
    monotonicElapsedMs: frames.reduce((total, frame) => total + frame.monotonicElapsedMs, 0),
    wallStartMs: first.wallStartMs,
    wallEndMs: last.wallEndMs,
    collectionDurationMs: frames.reduce((total, frame) => total + frame.collectionDurationMs, 0),
    missedTicks:
      frames.reduce((total, frame) => total + frame.missedTicks, 0) +
      Math.max(0, expected - sourceCount),
    flags: mergeFlags(frames),
    processes: mergeProcesses(frames),
    runtime: mergeRuntime(frames),
    systemMemory: last.systemMemory
      ? {
          totalBytes: last.systemMemory.totalBytes,
          usedBytes: Math.max(...frames.map((frame) => frame.systemMemory?.usedBytes ?? 0)),
        }
      : null,
    observations: mergeObservations(frames),
    distributions: mergeDistributions(frames),
    sourceFrameCount: sourceCount,
  }
}

/**
 * Accumulates source frames and emits one merged frame per capture
 * interval. A window closes once its frames cover the cadence to within
 * half a source interval, so a source sampling at the capture cadence (with
 * jitter) still yields one frame per interval.
 */
export class PerfFrameAggregator {
  private window: PerfFrame[] = []

  constructor(private readonly cadenceMs: number) {}

  /** Add a source frame; returns the merged frame when it closes an interval. */
  push(frame: PerfFrame): PerfFrame | null {
    this.window.push(frame)
    const coveredMs = this.window.reduce((total, item) => total + weight(item), 0)
    const sourceCount = this.window.reduce((total, item) => total + sourceFrames(item), 0)
    const halfSourceMs = coveredMs / sourceCount / 2
    if (coveredMs + halfSourceMs < this.cadenceMs) return null
    return this.flush()
  }

  /** Emit whatever the open window holds (a partial interval), or `null`. */
  flush(): PerfFrame | null {
    if (this.window.length === 0) return null
    const merged = mergeFrameWindow(this.window, this.cadenceMs)
    this.window = []
    return merged
  }
}
