/**
 * Renderer-side performance telemetry collector for browser and WebView shells.
 *
 * Samples User Timing measures, long tasks, heap readings, and operation
 * latency histograms on demand, publishing normalized `PerfFrame` snapshots
 * to subscribed diagnostics sinks.
 */

import { APP_VERSION } from "@/lib/app-version"
import {
  PERF_WIRE_VERSION,
  type PerfFrame,
  type PerfHistogram,
  type PerfLeasePurpose,
  type PerfSourceDescriptor,
} from "./backend/types"
import { clearMeasuresByName, PERF_NAMESPACE } from "./perf-marker"
import { LatencyHistogramBuilder } from "./histogram"
import { CHAT_TURN_PHASES } from "./chat-turn-performance"
import { CHAT_SWITCH_MEASURES } from "./chat-switch-performance"
import { PERF_METRIC_SCHEMA_VERSION } from "./metric-catalog"
import { detectPlatform, type Platform } from "@/lib/platform/detect"
import {
  createRendererDiagnostics,
  getRendererDiagnostics,
  type RendererDiagnostics,
} from "./renderer-diagnostics"

import {
  getOperationPerformanceRecorder,
  type OperationPerformanceRecorder,
} from "./operation-performance"
/** Snapshot of failed/dropped `host_turn_observe` deliveries since boot. */
export interface HostTurnReportDropCounts {
  report: number
  inFlight: number
  dispatch: number
  byReason: Record<string, number>
}

const EMPTY_HOST_TURN_DROPS: HostTurnReportDropCounts = {
  report: 0,
  inFlight: 0,
  dispatch: 0,
  byReason: {},
}

let hostTurnDropCountsProvider: (() => HostTurnReportDropCounts) | null = null

/** Register the Host turn drop-counter reader (keeps `perf` foundation free of `sync` imports). */
export function registerHostTurnReportDropCountsProvider(
  provider: (() => HostTurnReportDropCounts) | null
): void {
  hostTurnDropCountsProvider = provider
}

function readRegisteredHostTurnDrops(): HostTurnReportDropCounts {
  return hostTurnDropCountsProvider ? hostTurnDropCountsProvider() : EMPTY_HOST_TURN_DROPS
}

const MAX_ENTRIES_PER_NAME = 60

/**
 * Chat-turn measures (`lib/perf/chat-turn-performance.ts`) are written for
 * this collector alone, so it clears each name from the User Timing buffer
 * once ingested (audit F06). Left there, a long session kept every one —
 * 10,000 after 2,000 turns — and each new subscription scanned them all.
 * Other `workflow-ai:` measures (React commits in dev) stay for DevTools and
 * the render benchmarks that read the timeline.
 */
const DRAINED_TURN_OUTCOME_PREFIX = `${PERF_NAMESPACE}chat:turn:`
const DRAINED_COMMAND_DEDUPE = `${PERF_NAMESPACE}chat:command-dedupe`

/**
 * The distribution each chat phase / thread-switch measure feeds (audit F01, N1):
 * a capture keeps every turn and switch latency distribution, and ONLY measures
 * captured here (plus outcome/dedupe markers) are cleared from the User Timing
 * buffer so `chat:dispatch:*` segments remain readable by DevTools and harnesses.
 */
const CHAT_PHASE_DISTRIBUTIONS: ReadonlyMap<string, string> = new Map([
  ...Object.values(CHAT_TURN_PHASES).map(
    ({ measure, distribution }) => [`${PERF_NAMESPACE}${measure}`, distribution] as const
  ),
  [
    `${PERF_NAMESPACE}${CHAT_SWITCH_MEASURES.firstOpenTail}`,
    "renderer.chat.switch-first-open-tail.ms",
  ],
  [
    `${PERF_NAMESPACE}${CHAT_SWITCH_MEASURES.firstOpenFull}`,
    "renderer.chat.switch-first-open-full.ms",
  ],
  [
    `${PERF_NAMESPACE}${CHAT_SWITCH_MEASURES.reopenVisible}`,
    "renderer.chat.switch-reopen-visible.ms",
  ],
  [`${PERF_NAMESPACE}${CHAT_SWITCH_MEASURES.reopenFull}`, "renderer.chat.switch-reopen-full.ms"],
])

function isDrainedMeasureName(name: string): boolean {
  return (
    CHAT_PHASE_DISTRIBUTIONS.has(name) ||
    name === DRAINED_COMMAND_DEDUPE ||
    name.startsWith(DRAINED_TURN_OUTCOME_PREFIX)
  )
}

/** The Renderer's runtime kind is its shell: a plain browser or a native WebView. */
function rendererRuntimeKind(platform: Platform): PerfSourceDescriptor["runtimeKind"] {
  if (platform === "tauri") return "tauri-webview"
  if (platform === "mobile") return "capacitor-webview"
  return "browser"
}

/**
 * The fields {@link RendererPerformanceCollector.ingestPerformanceEntries}
 * actually reads. Narrower than the DOM's `PerformanceEntry` on purpose: a real
 * entry satisfies it, and a caller (or a test) with a plain object no longer has
 * to fabricate `toJSON` and the rest of an interface nothing here touches.
 */
export interface PerformanceEntryLike {
  name: string
  entryType: string
  duration: number
  startTime: number
}

/**
 * The timer seams, declared as the single call shape this class uses rather
 * than as the full overloaded `typeof globalThis.setInterval`. The globals
 * remain assignable; a test stub finally is too.
 */
export type IntervalScheduler = (
  handler: () => void,
  timeoutMs: number
) => ReturnType<typeof setInterval>
export type IntervalCanceller = (handle: ReturnType<typeof setInterval>) => void

export interface RendererMeasurementEntry {
  name: string
  duration: number
  startTime: number
}

interface Demand {
  id: string
  purpose: PerfLeasePurpose
  cadenceMs: number
}

/** `performance.memory` — Chromium-only, absent in WebKit (Tauri on macOS, iOS). */
export interface RendererHeapReading {
  usedJSHeapSize: number
  jsHeapSizeLimit: number
}

interface RendererCollectorDependencies {
  documentId?: string
  timeOrigin?: number
  now?: () => number
  wallNow?: () => number
  setInterval?: IntervalScheduler
  clearInterval?: IntervalCanceller
  /** Frame-callback seam for FPS. `null` = the engine has none (no FPS capability). */
  requestAnimationFrame?: ((callback: () => void) => number) | null
  cancelAnimationFrame?: (handle: number) => void
  /** `null` = the engine exposes no heap reading (no js-heap capability). */
  readHeap?: (() => RendererHeapReading | null) | null
  /** `PerformanceObserver.supportedEntryTypes`; long tasks are Chromium-only. */
  supportedEntryTypes?: readonly string[]
  /** Measures already on the global timeline when sampling starts. */
  bufferedMeasures?: () => ArrayLike<PerformanceEntryLike>
  /** Clears one measure name off the global timeline; defaults to `performance.clearMeasures`. */
  clearMeasures?: (name: string) => void
  /** A hidden document gets no frame callbacks, so its FPS is unmeasured, not 0. */
  isHidden?: () => boolean
  subscribeVisibility?: (listener: () => void) => () => void
  diagnostics?: RendererDiagnostics
  /** Explicit injection keeps isolated collectors from draining the shared recorder. */
  operations?: Pick<OperationPerformanceRecorder, "collectInterval" | "resetInterval">
  /** The shell this document runs in; defaults to `detectPlatform()`. */
  platform?: () => Platform
  /** Seam for Host turn telemetry drop counters; defaults to `hostTurnReportDropCounts`. */
  readHostTurnDrops?: () => HostTurnReportDropCounts
}

function defaultRequestAnimationFrame(): ((callback: () => void) => number) | null {
  if (typeof requestAnimationFrame !== "function") return null
  return (callback) => requestAnimationFrame(() => callback())
}

function defaultReadHeap(): (() => RendererHeapReading | null) | null {
  if (typeof performance === "undefined") return null
  const memory = (performance as Performance & { memory?: RendererHeapReading }).memory
  if (!memory || typeof memory.usedJSHeapSize !== "number") return null
  return () => {
    const current = (performance as Performance & { memory?: RendererHeapReading }).memory
    // Read the fields by name: `MemoryInfo` exposes them as prototype getters,
    // so a spread copies nothing and the heap read as "not measured".
    return current
      ? { usedJSHeapSize: current.usedJSHeapSize, jsHeapSizeLimit: current.jsHeapSizeLimit }
      : null
  }
}

function defaultSupportedEntryTypes(): readonly string[] {
  if (typeof PerformanceObserver === "undefined") return []
  return PerformanceObserver.supportedEntryTypes ?? []
}

function defaultBufferedMeasures(): ArrayLike<PerformanceEntryLike> {
  if (typeof performance === "undefined" || typeof performance.getEntriesByType !== "function") {
    return []
  }
  return performance.getEntriesByType("measure")
}

function randomId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

function defaultDocumentId(): string {
  if (typeof window === "undefined") return "server"
  const slot = window as typeof window & { __COGNIA_PERF_DOCUMENT_ID__?: string }
  slot.__COGNIA_PERF_DOCUMENT_ID__ ??= randomId()
  return slot.__COGNIA_PERF_DOCUMENT_ID__
}

/** Collects renderer timing, heap, and long-task metrics and emits periodic `PerfFrame` snapshots. */
export class RendererPerformanceCollector {
  readonly source: PerfSourceDescriptor
  private readonly measurements = new Map<string, RendererMeasurementEntry[]>()
  private pendingLongTasks = { count: 0, totalMs: 0, maxMs: 0, blockingMs: 0 }
  private pendingUserTimingCount = 0
  private readonly demands = new Map<string, Demand>()
  private readonly listeners = new Set<(frame: PerfFrame) => void>()
  private readonly now: () => number
  private readonly wallNow: () => number
  private readonly schedule: IntervalScheduler
  private readonly cancel: IntervalCanceller
  private timer: ReturnType<typeof setInterval> | null = null
  private timerCadenceMs = 0
  private targetId = "web-standalone"
  private routingGeneration = 0
  private samplingSessionId = randomId()
  private sequence = 0
  private lastMonotonicMs: number
  private observer: PerformanceObserver | null = null
  private readonly requestFrame: ((callback: () => void) => number) | null
  private readonly cancelFrame: (handle: number) => void
  private readonly readHeap: (() => RendererHeapReading | null) | null
  private readonly bufferedMeasures: () => ArrayLike<PerformanceEntryLike>
  private readonly clearMeasures: (name: string) => void
  private readonly isHidden: () => boolean
  private readonly subscribeVisibility: (listener: () => void) => () => void
  private readonly diagnostics: RendererDiagnostics
  private readonly operations: RendererCollectorDependencies["operations"]
  private readonly readHostTurnDrops: () => HostTurnReportDropCounts
  private lastHostTurnDrops = { report: 0, inFlight: 0, dispatch: 0 }
  private releaseDiagnostics: (() => void) | null = null
  private unsubscribeDiagnostics: (() => void) | null = null
  private unsubscribeVisibility: (() => void) | null = null
  private previousFrameMs: number | null = null
  private readonly frameGaps = new LatencyHistogramBuilder()
  /** Chat phase latencies observed live in the current interval, by distribution key. */
  private readonly chatPhases = new Map<string, LatencyHistogramBuilder>()
  private slowFrames = 0
  private intervalHadHidden = false
  private frameHandle: number | null = null
  private frameGeneration = 0
  private framesInInterval = 0
  /**
   * Measures that ended at or before this time are already accounted for:
   * the observer delivered them, the last seed read them, or the HUD cleared
   * them. A seed reads only the ones that ended later. This relies on a
   * measure being written when it ends, as the chat-turn writer and
   * `<PerfBoundary>` both do.
   */
  private accountedThroughMs = Number.NEGATIVE_INFINITY

  constructor(dependencies: RendererCollectorDependencies = {}) {
    const documentId = dependencies.documentId ?? defaultDocumentId()
    const timeOrigin =
      dependencies.timeOrigin ??
      (typeof performance === "undefined" ? Date.now() : performance.timeOrigin)
    this.now = dependencies.now ?? (() => performance.now())
    this.wallNow = dependencies.wallNow ?? (() => Date.now())
    this.schedule = dependencies.setInterval ?? globalThis.setInterval.bind(globalThis)
    this.cancel = dependencies.clearInterval ?? globalThis.clearInterval.bind(globalThis)
    this.lastMonotonicMs = this.now()
    this.requestFrame =
      dependencies.requestAnimationFrame === undefined
        ? defaultRequestAnimationFrame()
        : dependencies.requestAnimationFrame
    this.cancelFrame =
      dependencies.cancelAnimationFrame ??
      ((handle) => {
        if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle)
      })
    this.readHeap = dependencies.readHeap === undefined ? defaultReadHeap() : dependencies.readHeap
    this.bufferedMeasures = dependencies.bufferedMeasures ?? defaultBufferedMeasures
    this.clearMeasures = dependencies.clearMeasures ?? clearMeasuresByName
    this.isHidden =
      dependencies.isHidden ??
      (() => typeof document !== "undefined" && document.visibilityState === "hidden")
    this.subscribeVisibility =
      dependencies.subscribeVisibility ??
      ((listener) => {
        if (typeof document === "undefined") return () => {}
        document.addEventListener("visibilitychange", listener)
        return () => document.removeEventListener("visibilitychange", listener)
      })
    this.diagnostics =
      dependencies.diagnostics ??
      createRendererDiagnostics({
        supportedEntryTypes: dependencies.supportedEntryTypes,
        supportsFrames: Boolean(this.requestFrame),
      })
    this.operations = typeof window !== "undefined" ? dependencies.operations : undefined
    this.readHostTurnDrops = dependencies.readHostTurnDrops ?? readRegisteredHostTurnDrops
    const initialDrops = this.readHostTurnDrops()
    this.lastHostTurnDrops = {
      report: initialDrops.report,
      inFlight: initialDrops.inFlight,
      dispatch: initialDrops.dispatch,
    }
    const supportedEntryTypes = dependencies.supportedEntryTypes ?? defaultSupportedEntryTypes()
    // Advertise only what this engine can measure. The list used to be fixed,
    // so WebKit (no long tasks, no heap) claimed metrics it always reported
    // as zero, and "renderer.fps" was claimed with nothing measuring it.
    const capabilities = [
      ...(this.requestFrame ? ["renderer.fps"] : []),
      ...(supportedEntryTypes.includes("longtask") ? ["renderer.long-task"] : []),
      "renderer.user-timing",
      "renderer.chat-latency",
      ...(this.readHeap ? ["renderer.js-heap"] : []),
      ...this.diagnostics.capabilities,
      ...(this.operations ? ["renderer.app-operations"] : []),
    ]
    this.source = {
      wireVersion: PERF_WIRE_VERSION,
      sourceId: `renderer:${documentId}`,
      kind: "renderer",
      hostInstanceId: documentId,
      runtimeKind: rendererRuntimeKind((dependencies.platform ?? detectPlatform)()),
      build: {
        version: APP_VERSION,
        commit: process.env.NEXT_PUBLIC_GIT_COMMIT || null,
        profile:
          process.env.NEXT_PUBLIC_COGNIA_PROFILE_BUILD === "1"
            ? "profiling"
            : process.env.NODE_ENV === "production"
              ? "production"
              : "development",
      },
      metricSchemaVersion: PERF_METRIC_SCHEMA_VERSION,
      capabilities,
      clock: { kind: "performance-time-origin", originWallMs: timeOrigin },
      connection: { state: "live", changedAtMs: this.wallNow(), detail: null },
    }
  }

  setScope(scope: { targetId: string; routingGeneration: number }): void {
    if (scope.targetId === this.targetId && scope.routingGeneration === this.routingGeneration)
      return
    this.targetId = scope.targetId
    this.routingGeneration = scope.routingGeneration
    this.samplingSessionId = randomId()
    this.sequence = 0
    this.resetWindowState(true)
  }

  openDemand(input: { purpose: PerfLeasePurpose; cadenceMs: number }): string {
    const id = randomId()
    const hadDemands = this.demands.size > 0
    // Local cumulative operation history survives panel demand. Its idle
    // completions must not be attributed to a new live/capture interval.
    if (!hadDemands) this.operations?.resetInterval()
    this.demands.set(id, { id, purpose: input.purpose, cadenceMs: Math.max(250, input.cadenceMs) })
    // Starting a capture resets the active window and restarts the interval
    // timer even at the same cadence so pre-capture samples cannot bleed into
    // the capture's first frame (audit UI23).
    this.reconcileSampling(input.purpose === "capture" && hadDemands)
    return id
  }

  closeDemand(id: string): void {
    this.demands.delete(id)
    this.reconcileSampling()
  }

  subscribe(listener: (frame: PerfFrame) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getMeasurements(): ReadonlyMap<string, RendererMeasurementEntry[]> {
    return this.measurements
  }

  /**
   * Drop every retained measurement.
   *
   * Exists so the HUD's "clear" button has something to call. It used to cast
   * the `ReadonlyMap` from `getMeasurements()` to a mutable `Map` and clear it
   * through that handle, which worked only because the two share one object —
   * a lie the type system stopped accepting.
   */
  clearMeasurements(): void {
    this.measurements.clear()
    this.accountedThroughMs = Math.max(this.accountedThroughMs, this.now())
  }

  ingestPerformanceEntries(entries: ArrayLike<PerformanceEntryLike>): boolean {
    let changed = false
    const drained = new Set<string>()
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]
      if (!entry.name.startsWith(PERF_NAMESPACE) && entry.entryType !== "longtask") continue
      if (entry.entryType === "measure" && isDrainedMeasureName(entry.name)) {
        drained.add(entry.name)
      }
      if (
        !Number.isFinite(entry.duration) ||
        entry.duration < 0 ||
        !Number.isFinite(entry.startTime) ||
        entry.startTime < 0
      )
        continue
      const name = entry.entryType === "longtask" ? "renderer:long-task" : entry.name
      if (entry.entryType === "longtask") {
        this.pendingLongTasks.count++
        this.pendingLongTasks.totalMs += entry.duration
        this.pendingLongTasks.maxMs = Math.max(this.pendingLongTasks.maxMs, entry.duration)
        this.pendingLongTasks.blockingMs += Math.max(0, entry.duration - 50)
      } else {
        this.pendingUserTimingCount++
        const distribution = CHAT_PHASE_DISTRIBUTIONS.get(entry.name)
        if (distribution) {
          let builder = this.chatPhases.get(distribution)
          if (!builder) {
            builder = new LatencyHistogramBuilder()
            this.chatPhases.set(distribution, builder)
          }
          builder.record(entry.duration)
        }
      }
      const measurement = { name, duration: entry.duration, startTime: entry.startTime }
      this.appendMeasurement(this.measurements, measurement)
      changed = true
    }
    for (const name of drained) this.clearMeasures(name)
    return changed
  }

  collectNow(): PerfFrame {
    const started = this.now()
    const requestedIntervalMs = this.fastestCadence()
    const actualIntervalMs = Math.max(0, started - this.lastMonotonicMs)
    this.lastMonotonicMs = started
    const wallEndMs = this.wallNow()
    const longTasks = this.pendingLongTasks
    const userTimingCount = this.pendingUserTimingCount
    this.resetIntervalTotals()
    const longTaskTotalMs = longTasks.totalMs
    const measuresLongTasks = this.source.capabilities.includes("renderer.long-task")
    const frames = this.framesInInterval
    this.framesInInterval = 0
    const heap = this.readHeap?.() ?? null
    const frameTiming =
      this.diagnostics.isEnabled("frames") &&
      this.demands.size > 0 &&
      !this.isHidden() &&
      !this.intervalHadHidden
    const diagnostics = this.diagnostics.collectInterval()
    const operations = this.operations?.collectInterval()
    const distributions: Record<string, PerfHistogram> = {
      ...diagnostics.distributions,
      ...operations?.distributions,
    }
    const frameGapsMeasured = frameTiming && this.frameGaps.count > 0
    if (frameTiming) this.frameGaps.drainInto(distributions, "renderer.frame-gap.ms")
    for (const [key, builder] of this.chatPhases) builder.drainInto(distributions, key)
    const observations: Record<string, number | null> = {
      ...diagnostics.observations,
      ...operations?.observations,
      "renderer.long-task.count": measuresLongTasks ? longTasks.count : null,
      "renderer.long-task.total-ms": measuresLongTasks ? longTaskTotalMs : null,
      "renderer.long-task.max.ms":
        measuresLongTasks && longTasks.count > 0 ? longTasks.maxMs : null,
      "renderer.long-task.blocking.ms": measuresLongTasks ? longTasks.blockingMs : null,
      // Share of the interval the main thread spent inside long tasks (>50 ms
      // each). A long task can straddle the boundary, so it is clamped.
      "renderer.main-thread-blocked.pct":
        measuresLongTasks && actualIntervalMs > 0
          ? Math.min(100, (longTaskTotalMs / actualIntervalMs) * 100)
          : null,
      "renderer.user-timing.count": userTimingCount,
      // Frame callbacks stop while the document is hidden; that interval did
      // not measure FPS, it did not render at 0 FPS.
      "renderer.fps":
        this.requestFrame && actualIntervalMs > 0 && !this.isHidden() && !this.intervalHadHidden
          ? (frames * 1000) / actualIntervalMs
          : null,
      "renderer.js-heap.used.bytes": heap ? heap.usedJSHeapSize : null,
      "renderer.js-heap.limit.bytes": heap ? heap.jsHeapSizeLimit : null,
      "renderer.js-heap.utilization.pct":
        heap &&
        Number.isFinite(heap.usedJSHeapSize) &&
        heap.usedJSHeapSize >= 0 &&
        Number.isFinite(heap.jsHeapSizeLimit) &&
        heap.jsHeapSizeLimit > 0
          ? Math.min(100, (heap.usedJSHeapSize / heap.jsHeapSizeLimit) * 100)
          : null,
      "renderer.slow-frame.count": frameGapsMeasured ? this.slowFrames : null,
      ...this.drainHostTurnDropObservations(),
    }
    this.frameGaps.reset()
    this.slowFrames = 0
    this.intervalHadHidden = this.isHidden()
    const collectionDurationMs = Math.max(0, this.now() - started)
    const missedTicks =
      requestedIntervalMs > 0
        ? Math.max(0, Math.floor(actualIntervalMs / requestedIntervalMs) - 1)
        : 0
    this.sequence += 1
    return {
      wireVersion: PERF_WIRE_VERSION,
      sourceId: this.source.sourceId,
      targetId: this.targetId,
      routingGeneration: this.routingGeneration,
      hostInstanceId: this.source.hostInstanceId,
      samplingSessionId: this.samplingSessionId,
      sequence: this.sequence,
      requestedIntervalMs,
      actualIntervalMs,
      monotonicElapsedMs: actualIntervalMs,
      wallStartMs: wallEndMs - actualIntervalMs,
      wallEndMs,
      collectionDurationMs,
      missedTicks,
      flags: {
        reset: this.sequence === 1,
        discontinuity: false,
        counterReset: false,
        sourceRestarted: this.sequence === 1,
      },
      processes: [],
      runtime: {
        workers: 0,
        aliveTasks: 0,
        globalQueueDepth: 0,
        blockingThreads: 0,
        blockingQueueDepth: 0,
        spawnedTasksCount: 0,
        budgetForcedYieldCount: 0,
        workerStealCount: 0,
        workerParkCount: 0,
        workerOverflowCount: 0,
        busyPct: 0,
        perWorkerBusyPct: [],
      },
      topSpans: [],
      systemMemory: null,
      managed: [],
      observations,
      distributions,
    }
  }

  private fastestCadence(): number {
    return Math.min(...[...this.demands.values()].map((demand) => demand.cadenceMs), 1000)
  }

  private resetIntervalTotals(): void {
    this.pendingLongTasks = { count: 0, totalMs: 0, maxMs: 0, blockingMs: 0 }
    this.pendingUserTimingCount = 0
  }

  /**
   * Reset all interval accumulators, rAF frame counts, queued observer entries,
   * and the interval clock together on scope/cadence/capture transitions (audit UI23).
   */
  private resetWindowState(includeOperations: boolean): void {
    const queued = this.observer?.takeRecords()
    if (queued && queued.length > 0) {
      // Clear drained chat measures from the User Timing buffer without
      // polluting the new window's interval totals (audit UI23/N1).
      for (let index = 0; index < queued.length; index += 1) {
        const entry = queued[index]
        if (entry.entryType === "measure" && isDrainedMeasureName(entry.name)) {
          this.clearMeasures(entry.name)
        }
      }
    }
    this.lastMonotonicMs = this.now()
    this.framesInInterval = 0
    this.intervalHadHidden = this.isHidden()
    this.resetIntervalTotals()
    this.resetChatPhases()
    this.resetFrameGaps()
    this.diagnostics.resetInterval()
    if (includeOperations) this.operations?.resetInterval()
    const currentDrops = this.readHostTurnDrops()
    this.lastHostTurnDrops = {
      report: currentDrops.report,
      inFlight: currentDrops.inFlight,
      dispatch: currentDrops.dispatch,
    }
  }

  private drainHostTurnDropObservations(): Record<string, number> {
    const current = this.readHostTurnDrops()
    const delta = (curr: number, prev: number) => (curr >= prev ? curr - prev : curr)
    const report = delta(current.report, this.lastHostTurnDrops.report)
    const inFlight = delta(current.inFlight, this.lastHostTurnDrops.inFlight)
    const dispatch = delta(current.dispatch, this.lastHostTurnDrops.dispatch)
    this.lastHostTurnDrops = {
      report: current.report,
      inFlight: current.inFlight,
      dispatch: current.dispatch,
    }
    return {
      "renderer.host-turn.dropped.count": report + inFlight + dispatch,
      "renderer.host-turn.dropped.report.count": report,
      "renderer.host-turn.dropped.inflight.count": inFlight,
      "renderer.host-turn.dropped.dispatch.count": dispatch,
    }
  }

  private resetChatPhases(): void {
    for (const builder of this.chatPhases.values()) builder.reset()
  }

  private appendMeasurement(
    target: Map<string, RendererMeasurementEntry[]>,
    measurement: RendererMeasurementEntry
  ): void {
    const values = target.get(measurement.name) ?? []
    values.push(measurement)
    if (values.length > MAX_ENTRIES_PER_NAME) {
      values.splice(0, values.length - MAX_ENTRIES_PER_NAME)
    }
    target.set(measurement.name, values)
  }

  private reconcileSampling(restartWindow = false): void {
    const cadence = this.fastestCadence()
    if (this.demands.size === 0) {
      if (this.timer !== null) this.cancel(this.timer)
      this.timer = null
      this.timerCadenceMs = 0
      if (this.observer) {
        // Entries the observer queued but has not delivered yet would be lost
        // with it, and the cursor below keeps the next seed from reading them.
        this.ingestPerformanceEntries(this.observer.takeRecords())
        this.observer.disconnect()
        this.observer = null
        this.accountedThroughMs = Math.max(this.accountedThroughMs, this.now())
      }
      this.stopFrameLoop()
      this.resetIntervalTotals()
      this.resetChatPhases()
      this.releaseDiagnostics?.()
      this.releaseDiagnostics = null
      this.unsubscribeDiagnostics?.()
      this.unsubscribeDiagnostics = null
      this.unsubscribeVisibility?.()
      this.unsubscribeVisibility = null
      return
    }
    if (!this.releaseDiagnostics) {
      this.releaseDiagnostics = this.diagnostics.acquire()
      let enabled = this.diagnostics.isEnabled("frames")
      this.unsubscribeDiagnostics = this.diagnostics.subscribe(() => {
        const next = this.diagnostics.isEnabled("frames")
        if (next !== enabled) this.resetFrameGaps()
        enabled = next
      })
      this.intervalHadHidden = this.isHidden()
      this.unsubscribeVisibility = this.subscribeVisibility(() => {
        this.resetFrameGaps()
        this.intervalHadHidden = true
      })
    }
    this.ensureObserver()
    this.startFrameLoop()
    if (this.timer !== null && this.timerCadenceMs === cadence && !restartWindow) return
    const hadTimer = this.timer !== null
    if (this.timer !== null) this.cancel(this.timer)
    this.timerCadenceMs = cadence
    const hasCaptureDemand = [...this.demands.values()].some((d) => d.purpose === "capture")
    if (restartWindow) {
      // A new capture started while live sampling was already running: discard
      // pre-capture accumulators and rAFs so capture frame 1 starts cleanly (audit UI23).
      this.resetWindowState(false)
    } else if (hadTimer) {
      if (hasCaptureDemand) {
        // Active capture running while a live demand changed cadence: emit the
        // accumulated partial window to listeners instead of creating a silent
        // gap before restarting the timer at the new cadence (audit UI23).
        const partial = this.collectNow()
        for (const listener of this.listeners) listener(partial)
      } else {
        this.resetWindowState(false)
      }
    } else {
      this.lastMonotonicMs = this.now()
    }
    this.timer = this.schedule(() => {
      const frame = this.collectNow()
      for (const listener of this.listeners) listener(frame)
    }, cadence)
  }

  /** Counts frame callbacks only while someone is sampling. */
  private startFrameLoop(): void {
    const request = this.requestFrame
    if (!request || this.frameHandle !== null) return
    this.framesInInterval = 0
    const generation = ++this.frameGeneration
    const tick = () => {
      if (generation !== this.frameGeneration || this.demands.size === 0) return
      this.framesInInterval += 1
      if (this.diagnostics.isEnabled("frames") && !this.isHidden()) {
        const now = this.now()
        if (this.previousFrameMs !== null) {
          const gap = now - this.previousFrameMs
          if (Number.isFinite(gap) && gap >= 0) {
            this.frameGaps.record(gap)
            if (gap > 50) this.slowFrames++
          }
        }
        this.previousFrameMs = now
      } else {
        this.resetFrameGaps()
      }
      this.frameHandle = request(tick)
    }
    this.frameHandle = request(tick)
  }

  private stopFrameLoop(): void {
    this.frameGeneration++
    if (this.frameHandle !== null) this.cancelFrame(this.frameHandle)
    this.frameHandle = null
    this.framesInInterval = 0
    this.resetFrameGaps()
  }

  private resetFrameGaps(): void {
    this.previousFrameMs = null
    this.frameGaps.reset()
    this.slowFrames = 0
  }

  /**
   * Pull in measures written before sampling began — the observer only sees
   * entries created after it subscribes, so a chat turn finished before
   * `/performance` opened was invisible to it. Seeded entries go to the
   * retained history only: they belong to no live interval.
   */
  private seedBufferedMeasures(): void {
    const entries = this.bufferedMeasures()
    const touched = new Set<string>()
    const drained = new Set<string>()
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]
      if (entry.entryType !== "measure" || !entry.name.startsWith(PERF_NAMESPACE)) continue
      if (isDrainedMeasureName(entry.name)) drained.add(entry.name)
      // Delivered live, read by an earlier seed, or cleared.
      if (entry.startTime + entry.duration <= this.accountedThroughMs) continue
      const retained = this.measurements.get(entry.name) ?? []
      // Older than everything a full history keeps: it would be evicted at once.
      if (retained.length >= MAX_ENTRIES_PER_NAME && entry.startTime < retained[0].startTime) {
        continue
      }
      this.appendMeasurement(this.measurements, {
        name: entry.name,
        duration: entry.duration,
        startTime: entry.startTime,
      })
      touched.add(entry.name)
    }
    // Seeds can predate live entries; keep each history chronological so the
    // bound keeps evicting the oldest.
    for (const name of touched) {
      const values = this.measurements.get(name)
      if (!values) continue
      values.sort((left, right) => left.startTime - right.startTime)
      if (values.length > MAX_ENTRIES_PER_NAME) {
        values.splice(0, values.length - MAX_ENTRIES_PER_NAME)
      }
    }
    for (const name of drained) this.clearMeasures(name)
    this.accountedThroughMs = Math.max(this.accountedThroughMs, this.now())
  }

  private ensureObserver(): void {
    if (this.observer) return
    this.seedBufferedMeasures()
    if (typeof PerformanceObserver === "undefined") return
    this.observer = new PerformanceObserver((list) =>
      this.ingestPerformanceEntries(list.getEntries())
    )
    try {
      this.observer.observe({ entryTypes: ["measure", "longtask"] })
    } catch {
      try {
        this.observer.observe({ entryTypes: ["measure"] })
      } catch {
        this.observer.disconnect()
        this.observer = null
      }
    }
  }
}

/** Create an isolated {@link RendererPerformanceCollector} with optional test dependencies. */
export function createRendererCollector(
  dependencies: RendererCollectorDependencies = {}
): RendererPerformanceCollector {
  return new RendererPerformanceCollector(dependencies)
}

let sharedCollector: RendererPerformanceCollector | null = null

/** Return the singleton renderer performance collector for the current window. */
export function getRendererPerformanceCollector(): RendererPerformanceCollector {
  sharedCollector ??= createRendererCollector({
    diagnostics: getRendererDiagnostics(),
    operations: typeof window !== "undefined" ? getOperationPerformanceRecorder() : undefined,
  })
  return sharedCollector
}

export const __test__ = { MAX_ENTRIES_PER_NAME }
