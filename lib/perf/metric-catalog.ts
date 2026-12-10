/**
 * The one list of metrics `/performance` can chart, compare and budget.
 *
 * Every source advertises the capabilities it actually measures
 * (`PerfSourceDescriptor.capabilities`). A metric is shown only when its
 * source advertises the capability behind it, so a missing measurement is an
 * absent tile rather than a flat zero line (ADR-0035, "unsupported metrics are
 * absent, not zero"). Before this catalog the overview read five Tokio /
 * process fields off whichever history it was handed: on web and mobile, and
 * on the Node host, every one of them was a structural zero the frame builder
 * fills in, and the panel charted them as if they were measured.
 *
 * The same entries drive capture comparison and budgets, so a budget's
 * `metricId` / `metricDefinitionVersion` / `unit` mean exactly what the
 * overview tile with that id shows.
 */

import type {
  PerfFrame,
  PerfHistogram,
  PerfSourceDescriptor,
  PerfSourceKind,
} from "./backend/types"
import { CHAT_TURN_PHASES } from "./chat-turn-performance"
import type { MetricInterval } from "./comparison"
import { histogramQuantile } from "./histogram"
import {
  formatBytes,
  formatBytesPerSec,
  formatCount,
  formatMs,
  formatPercent,
} from "./backend/format"

export type PerfMetricUnit = "percent" | "bytes" | "bytes-per-second" | "count" | "ms" | "fps"

export type PerfMetricId =
  | "host.main.cpu-pct"
  | "host.main.memory-bytes"
  | "host.disk.bytes-per-second"
  | "host.runtime.busy-pct"
  | "host.runtime.alive-tasks"
  | "node.event-loop.utilization-pct"
  | "node.event-loop.delay-p95-ms"
  | "node.heap.used-bytes"
  | "renderer.fps"
  | "renderer.main-thread-blocked-pct"
  | "renderer.long-task.count"
  | "renderer.js-heap.used-bytes"
  | "renderer.long-task.max-ms"
  | "renderer.long-task.blocking-ms"
  | "renderer.js-heap.utilization-pct"
  | "renderer.frame-gap-p95-ms"
  | "renderer.slow-frame.count"
  | "renderer.resource.count"
  | "renderer.resource.duration-p95-ms"
  | "renderer.resource.transfer-bytes"
  | "renderer.event.count"
  | "renderer.event.input-delay-p95-ms"
  | "renderer.event.processing-p95-ms"
  | "renderer.operation.count"
  | "renderer.operation.duration-p95-ms"
  | "renderer.operation.success.count"
  | "renderer.operation.error.count"
  | "renderer.operation.cancelled.count"
  | "renderer.operation.inflight.count"
  | "renderer.operation.dropped.count"
  | "renderer.operation.dropped.active-cap.count"
  | "renderer.operation.timing-omitted.count"
  | "renderer.operation.network.count"
  | "renderer.operation.network.duration-p95-ms"
  | "renderer.operation.transport.count"
  | "renderer.operation.transport.duration-p95-ms"
  | "renderer.operation.storage.count"
  | "renderer.operation.storage.duration-p95-ms"
  | "renderer.operation.startup.count"
  | "renderer.operation.startup.duration-p95-ms"
  | "renderer.operation.success.duration-p95-ms"
  | "renderer.operation.error.duration-p95-ms"
  | "renderer.operation.cancelled.duration-p95-ms"
  | "renderer.host-turn.dropped.count"
  | "renderer.host-turn.dropped.report.count"
  | "renderer.host-turn.dropped.inflight.count"
  | "renderer.host-turn.dropped.dispatch.count"
  | "renderer.chat.admission-p95-ms"
  | "renderer.chat.dispatch-p95-ms"
  | "renderer.chat.first-chunk-p95-ms"
  | "renderer.chat.first-visible-text-p95-ms"
  | "renderer.chat.response-stream-p95-ms"
  | "renderer.chat.persistence-p95-ms"
  | "renderer.chat.turn-p95-ms"
  | "renderer.event.presentation-delay-p95-ms"
  | "renderer.interaction.duration-p95-ms"
  | "renderer.loaf.count"
  | "renderer.loaf.blocking-ms"
  | "renderer.chat.switch-first-open-full-p95-ms"
  | "renderer.chat.switch-reopen-visible-p95-ms"

export interface PerfMetricDefinition {
  id: PerfMetricId
  /** `performance.metrics.<labelKey>` / `performance.metricDescriptions.<labelKey>`. */
  labelKey: string
  /** Bumped whenever {@link extract} changes meaning; budgets pin it. */
  definitionVersion: number
  sourceKind: PerfSourceKind
  unit: PerfMetricUnit
  /** Which way is better — budgets and comparison verdicts read it. */
  direction: "lower" | "higher"
  /** Fixed chart ceiling (percentages); omitted for an auto axis. */
  max?: number
  /** Warning line drawn on the chart. */
  threshold?: number
  /** Every capability listed must be advertised by the source. */
  requires: readonly string[]
  /** Runtime kinds that measure it, when a capability alone is not enough. */
  runtimeKinds?: readonly PerfSourceDescriptor["runtimeKind"][]
  /** `null` = not measured in this frame (a gap in the series, not a zero). */
  extract: (frame: PerfFrame) => number | null
  /**
   * For a latency percentile: the `PerfFrame.distributions` key it reads.
   * `extract` charts the frame's own percentile; comparisons and budgets
   * merge the histograms of every valid frame and read the median / p95 of
   * all events, never a percentile of per-frame percentiles.
   */
  distribution?: string
  /**
   * For a metric that has a value only when an event happened (the longest
   * long task, a latency percentile): the `PerfFrame.observations` key whose
   * presence says the interval measured those events. An interval measured
   * without an event has no value yet still counts toward coverage; it just
   * adds no sample. Without the key, no value means "not measured", which
   * made two quiet, healthy captures fall below 90% coverage on every such
   * metric (audit X12).
   */
  measuredBy?: string
}

function mainProcess(frame: PerfFrame) {
  return frame.processes.find((process) => process.role === "main") ?? null
}

function observation(frame: PerfFrame, key: string): number | null {
  const value = frame.observations?.[key]
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

/** The frame's histogram for `key`, or `null` when it measured nothing. */
export function frameDistribution(frame: PerfFrame, key: string): PerfHistogram | null {
  return frame.distributions?.[key] ?? null
}

/**
 * A per-frame latency percentile read from the frame's own histogram.
 * `measuredBy` names the observation that is present in every interval that
 * measured these events, with or without one (see `measuredBy`).
 */
function percentileOf(key: string, quantile: number, measuredBy?: string) {
  return {
    distribution: key,
    ...(measuredBy ? { measuredBy } : {}),
    extract: (frame: PerfFrame) =>
      histogramQuantile(frameDistribution(frame, key), quantile)?.valueMs ?? null,
  }
}

/** Chat phases come from user timing, which every Renderer frame counts. */
const CHAT_PHASES_MEASURED_BY = "renderer.user-timing.count"

export const PERF_METRICS: readonly PerfMetricDefinition[] = [
  {
    id: "host.main.cpu-pct",
    labelKey: "cpu",
    definitionVersion: 1,
    sourceKind: "host",
    unit: "percent",
    direction: "lower",
    max: 100,
    threshold: 80,
    requires: ["host.processes"],
    extract: (frame) => mainProcess(frame)?.cpuPct ?? null,
  },
  {
    id: "host.main.memory-bytes",
    labelKey: "memory",
    definitionVersion: 1,
    sourceKind: "host",
    unit: "bytes",
    direction: "lower",
    requires: ["host.processes"],
    extract: (frame) => mainProcess(frame)?.memBytes ?? null,
  },
  {
    id: "host.disk.bytes-per-second",
    labelKey: "diskIo",
    definitionVersion: 1,
    sourceKind: "host",
    unit: "bytes-per-second",
    direction: "lower",
    requires: ["host.processes"],
    // The Node host reports a single process with hard-coded zero disk rates;
    // only the Rust sampler derives disk throughput from the OS.
    runtimeKinds: ["tauri-rust"],
    extract: (frame) =>
      frame.processes.length === 0
        ? null
        : frame.processes.reduce((sum, p) => sum + p.diskReadBps + p.diskWriteBps, 0),
  },
  {
    id: "host.runtime.busy-pct",
    labelKey: "runtimeBusy",
    definitionVersion: 1,
    sourceKind: "host",
    unit: "percent",
    direction: "lower",
    max: 100,
    threshold: 80,
    requires: ["runtime.tokio"],
    extract: (frame) => frame.runtime.busyPct,
  },
  {
    id: "host.runtime.alive-tasks",
    labelKey: "tasks",
    definitionVersion: 1,
    sourceKind: "host",
    unit: "count",
    direction: "lower",
    requires: ["runtime.tokio"],
    extract: (frame) => frame.runtime.aliveTasks,
  },
  {
    id: "node.event-loop.utilization-pct",
    labelKey: "eventLoopUtilization",
    definitionVersion: 1,
    sourceKind: "host",
    unit: "percent",
    direction: "lower",
    max: 100,
    threshold: 80,
    requires: ["runtime.node-event-loop"],
    extract: (frame) => observation(frame, "node.event-loop.utilization.pct"),
  },
  {
    id: "node.event-loop.delay-p95-ms",
    labelKey: "eventLoopDelay",
    definitionVersion: 1,
    sourceKind: "host",
    unit: "ms",
    direction: "lower",
    requires: ["runtime.node-event-loop"],
    extract: (frame) => observation(frame, "node.event-loop.delay.p95.ms"),
  },
  {
    id: "node.heap.used-bytes",
    labelKey: "nodeHeap",
    definitionVersion: 1,
    sourceKind: "host",
    unit: "bytes",
    direction: "lower",
    requires: ["runtime.node-heap"],
    extract: (frame) => observation(frame, "node.heap.used.bytes"),
  },
  {
    id: "renderer.fps",
    labelKey: "fps",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "fps",
    direction: "higher",
    requires: ["renderer.fps"],
    extract: (frame) => observation(frame, "renderer.fps"),
  },
  {
    id: "renderer.main-thread-blocked-pct",
    labelKey: "mainThreadBlocked",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "percent",
    direction: "lower",
    max: 100,
    threshold: 50,
    requires: ["renderer.long-task"],
    extract: (frame) => observation(frame, "renderer.main-thread-blocked.pct"),
  },
  {
    id: "renderer.long-task.count",
    labelKey: "longTasks",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.long-task"],
    extract: (frame) => observation(frame, "renderer.long-task.count"),
  },
  {
    id: "renderer.js-heap.used-bytes",
    labelKey: "jsHeap",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "bytes",
    direction: "lower",
    requires: ["renderer.js-heap"],
    extract: (frame) => observation(frame, "renderer.js-heap.used.bytes"),
  },
  {
    id: "renderer.long-task.max-ms",
    labelKey: "longTaskMax",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.long-task"],
    // No long task in the interval: measured, no sample.
    measuredBy: "renderer.long-task.count",
    extract: (frame) => observation(frame, "renderer.long-task.max.ms"),
  },
  {
    id: "renderer.long-task.blocking-ms",
    labelKey: "longTaskBlocking",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.long-task"],
    extract: (frame) => observation(frame, "renderer.long-task.blocking.ms"),
  },
  {
    id: "renderer.js-heap.utilization-pct",
    labelKey: "heapUtilization",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "percent",
    direction: "lower",
    max: 100,
    requires: ["renderer.js-heap"],
    extract: (frame) => observation(frame, "renderer.js-heap.utilization.pct"),
  },
  {
    id: "renderer.frame-gap-p95-ms",
    labelKey: "frameGapP95",
    definitionVersion: 2,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.frame-timing"],
    ...percentileOf("renderer.frame-gap.ms", 0.95),
  },
  {
    id: "renderer.slow-frame.count",
    labelKey: "slowFrames",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.frame-timing"],
    extract: (frame) => observation(frame, "renderer.slow-frame.count"),
  },
  {
    id: "renderer.resource.count",
    labelKey: "resourceCount",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.resource"],
    extract: (frame) => observation(frame, "renderer.resource.count"),
  },
  {
    id: "renderer.resource.duration-p95-ms",
    labelKey: "resourceDurationP95",
    definitionVersion: 2,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.resource"],
    ...percentileOf("renderer.resource.duration.ms", 0.95, "renderer.resource.count"),
  },
  {
    id: "renderer.resource.transfer-bytes",
    labelKey: "resourceTransfer",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "bytes",
    direction: "lower",
    requires: ["renderer.resource"],
    extract: (frame) => observation(frame, "renderer.resource.transfer.bytes"),
  },
  {
    id: "renderer.event.count",
    labelKey: "eventCount",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.event-timing"],
    extract: (frame) => observation(frame, "renderer.event.count"),
  },
  {
    id: "renderer.event.input-delay-p95-ms",
    labelKey: "inputDelayP95",
    definitionVersion: 2,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.event-timing"],
    ...percentileOf("renderer.event.input-delay.ms", 0.95, "renderer.event.count"),
  },
  {
    id: "renderer.event.processing-p95-ms",
    labelKey: "eventProcessingP95",
    definitionVersion: 2,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.event-timing"],
    ...percentileOf("renderer.event.processing.ms", 0.95, "renderer.event.count"),
  },
  {
    id: "renderer.operation.count",
    labelKey: "operationCount",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.app-operations"],
    extract: (frame) => observation(frame, "renderer.operation.count"),
  },
  {
    id: "renderer.operation.duration-p95-ms",
    labelKey: "operationDurationP95",
    definitionVersion: 2,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.app-operations"],
    ...percentileOf("renderer.operation.duration.ms", 0.95, "renderer.operation.count"),
  },
  {
    id: "renderer.operation.success.count",
    labelKey: "operationSuccess",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.app-operations"],
    extract: (frame) => observation(frame, "renderer.operation.success.count"),
  },
  {
    id: "renderer.operation.error.count",
    labelKey: "operationErrors",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.app-operations"],
    extract: (frame) => observation(frame, "renderer.operation.error.count"),
  },
  {
    id: "renderer.operation.cancelled.count",
    labelKey: "operationCancelled",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.app-operations"],
    extract: (frame) => observation(frame, "renderer.operation.cancelled.count"),
  },
  {
    id: "renderer.operation.inflight.count",
    labelKey: "operationInFlight",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.app-operations"],
    extract: (frame) => observation(frame, "renderer.operation.inflight.count"),
  },
  {
    id: "renderer.operation.dropped.count",
    labelKey: "operationDropped",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.app-operations"],
    extract: (frame) => observation(frame, "renderer.operation.dropped.count"),
  },
  {
    id: "renderer.operation.dropped.active-cap.count",
    labelKey: "operationDroppedActiveCap",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.app-operations"],
    extract: (frame) => observation(frame, "renderer.operation.dropped.active-cap.count"),
  },
  {
    id: "renderer.operation.timing-omitted.count",
    labelKey: "operationTimingOmitted",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.app-operations"],
    extract: (frame) => observation(frame, "renderer.operation.timing-omitted.count"),
  },
  {
    id: "renderer.operation.network.count",
    labelKey: "operationNetworkCount",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.app-operations"],
    extract: (frame) => observation(frame, "renderer.operation.network.count"),
  },
  {
    id: "renderer.operation.network.duration-p95-ms",
    labelKey: "operationNetworkDurationP95",
    definitionVersion: 2,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.app-operations"],
    ...percentileOf(
      "renderer.operation.network.duration.ms",
      0.95,
      "renderer.operation.network.count"
    ),
  },
  {
    id: "renderer.operation.transport.count",
    labelKey: "operationTransportCount",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.app-operations"],
    extract: (frame) => observation(frame, "renderer.operation.transport.count"),
  },
  {
    id: "renderer.operation.transport.duration-p95-ms",
    labelKey: "operationTransportDurationP95",
    definitionVersion: 2,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.app-operations"],
    ...percentileOf(
      "renderer.operation.transport.duration.ms",
      0.95,
      "renderer.operation.transport.count"
    ),
  },
  {
    id: "renderer.operation.storage.count",
    labelKey: "operationStorageCount",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.app-operations"],
    extract: (frame) => observation(frame, "renderer.operation.storage.count"),
  },
  {
    id: "renderer.operation.storage.duration-p95-ms",
    labelKey: "operationStorageDurationP95",
    definitionVersion: 2,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.app-operations"],
    ...percentileOf(
      "renderer.operation.storage.duration.ms",
      0.95,
      "renderer.operation.storage.count"
    ),
  },
  {
    id: "renderer.operation.startup.count",
    labelKey: "operationStartupCount",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.app-operations"],
    extract: (frame) => observation(frame, "renderer.operation.startup.count"),
  },
  {
    id: "renderer.operation.startup.duration-p95-ms",
    labelKey: "operationStartupDurationP95",
    definitionVersion: 2,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.app-operations"],
    ...percentileOf(
      "renderer.operation.startup.duration.ms",
      0.95,
      "renderer.operation.startup.count"
    ),
  },
  {
    id: "renderer.operation.success.duration-p95-ms",
    labelKey: "operationSuccessDurationP95",
    definitionVersion: 2,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.app-operations"],
    ...percentileOf(
      "renderer.operation.success.duration.ms",
      0.95,
      "renderer.operation.success.count"
    ),
  },
  {
    id: "renderer.operation.error.duration-p95-ms",
    labelKey: "operationErrorDurationP95",
    definitionVersion: 2,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.app-operations"],
    ...percentileOf("renderer.operation.error.duration.ms", 0.95, "renderer.operation.error.count"),
  },
  {
    id: "renderer.operation.cancelled.duration-p95-ms",
    labelKey: "operationCancelledDurationP95",
    definitionVersion: 2,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.app-operations"],
    ...percentileOf(
      "renderer.operation.cancelled.duration.ms",
      0.95,
      "renderer.operation.cancelled.count"
    ),
  },
  {
    id: "renderer.host-turn.dropped.count",
    labelKey: "hostTurnDropped",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.chat-latency"],
    extract: (frame) => observation(frame, "renderer.host-turn.dropped.count"),
  },
  {
    id: "renderer.host-turn.dropped.report.count",
    labelKey: "hostTurnDroppedReport",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.chat-latency"],
    extract: (frame) => observation(frame, "renderer.host-turn.dropped.report.count"),
  },
  {
    id: "renderer.host-turn.dropped.inflight.count",
    labelKey: "hostTurnDroppedInFlight",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.chat-latency"],
    extract: (frame) => observation(frame, "renderer.host-turn.dropped.inflight.count"),
  },
  {
    id: "renderer.host-turn.dropped.dispatch.count",
    labelKey: "hostTurnDroppedDispatch",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.chat-latency"],
    extract: (frame) => observation(frame, "renderer.host-turn.dropped.dispatch.count"),
  },
  // Chat-turn phases (ADR-0127, audit F01), one distribution each.
  {
    id: "renderer.chat.admission-p95-ms",
    labelKey: "chatAdmissionP95",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.chat-latency"],
    ...percentileOf(CHAT_TURN_PHASES.admission.distribution, 0.95, CHAT_PHASES_MEASURED_BY),
  },
  {
    id: "renderer.chat.dispatch-p95-ms",
    labelKey: "chatDispatchP95",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.chat-latency"],
    ...percentileOf(CHAT_TURN_PHASES.dispatch.distribution, 0.95, CHAT_PHASES_MEASURED_BY),
  },
  {
    id: "renderer.chat.first-chunk-p95-ms",
    labelKey: "chatFirstChunkP95",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.chat-latency"],
    ...percentileOf(CHAT_TURN_PHASES.firstChunk.distribution, 0.95, CHAT_PHASES_MEASURED_BY),
  },
  {
    id: "renderer.chat.first-visible-text-p95-ms",
    labelKey: "chatFirstVisibleTextP95",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.chat-latency"],
    ...percentileOf(CHAT_TURN_PHASES.firstVisibleText.distribution, 0.95, CHAT_PHASES_MEASURED_BY),
  },
  {
    id: "renderer.chat.response-stream-p95-ms",
    labelKey: "chatResponseStreamP95",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.chat-latency"],
    ...percentileOf(CHAT_TURN_PHASES.responseStream.distribution, 0.95, CHAT_PHASES_MEASURED_BY),
  },
  {
    id: "renderer.chat.persistence-p95-ms",
    labelKey: "chatPersistenceP95",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.chat-latency"],
    ...percentileOf(CHAT_TURN_PHASES.persistence.distribution, 0.95, CHAT_PHASES_MEASURED_BY),
  },
  {
    id: "renderer.chat.turn-p95-ms",
    labelKey: "chatTurnP95",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.chat-latency"],
    ...percentileOf(CHAT_TURN_PHASES.turn.distribution, 0.95, CHAT_PHASES_MEASURED_BY),
  },
  {
    id: "renderer.event.presentation-delay-p95-ms",
    labelKey: "eventPresentationDelayP95",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.event-timing"],
    ...percentileOf("renderer.event.presentation-delay.ms", 0.95, "renderer.event.count"),
  },
  {
    id: "renderer.interaction.duration-p95-ms",
    labelKey: "interactionDurationP95",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.event-timing"],
    ...percentileOf("renderer.interaction.duration.ms", 0.95, "renderer.event.count"),
  },
  {
    id: "renderer.loaf.count",
    labelKey: "loafCount",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "count",
    direction: "lower",
    requires: ["renderer.loaf"],
    extract: (frame) => observation(frame, "renderer.loaf.count"),
  },
  {
    id: "renderer.loaf.blocking-ms",
    labelKey: "loafBlockingMs",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.loaf"],
    extract: (frame) => observation(frame, "renderer.loaf.blocking.ms"),
  },
  {
    id: "renderer.chat.switch-first-open-full-p95-ms",
    labelKey: "chatSwitchFirstOpenP95",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.chat-latency"],
    ...percentileOf("renderer.chat.switch-first-open-full.ms", 0.95, CHAT_PHASES_MEASURED_BY),
  },
  {
    id: "renderer.chat.switch-reopen-visible-p95-ms",
    labelKey: "chatSwitchReopenP95",
    definitionVersion: 1,
    sourceKind: "renderer",
    unit: "ms",
    direction: "lower",
    requires: ["renderer.chat-latency"],
    ...percentileOf("renderer.chat.switch-reopen-visible.ms", 0.95, CHAT_PHASES_MEASURED_BY),
  },
]

const BY_ID = new Map(PERF_METRICS.map((metric) => [metric.id, metric]))

export function getPerfMetric(id: string): PerfMetricDefinition | null {
  return BY_ID.get(id as PerfMetricId) ?? null
}

export function isPerfMetricId(id: string): id is PerfMetricId {
  return BY_ID.has(id as PerfMetricId)
}

/** Does `source` measure `metric`? */
export function sourceSupportsMetric(
  source: Pick<PerfSourceDescriptor, "kind" | "capabilities" | "runtimeKind">,
  metric: PerfMetricDefinition
): boolean {
  if (source.kind !== metric.sourceKind) return false
  if (metric.runtimeKinds && !metric.runtimeKinds.includes(source.runtimeKind)) return false
  return metric.requires.every((capability) => source.capabilities.includes(capability))
}

/** The catalog entries a source measures, in catalog order. */
export function metricsForSource(
  source: Pick<PerfSourceDescriptor, "kind" | "capabilities" | "runtimeKind"> | null | undefined
): PerfMetricDefinition[] {
  if (!source) return []
  return PERF_METRICS.filter((metric) => sourceSupportsMetric(source, metric))
}

/** Every catalog entry for a source kind, for choosing a metric before any source is known. */
export function metricsForSourceKind(kind: PerfSourceKind): PerfMetricDefinition[] {
  return PERF_METRICS.filter((metric) => metric.sourceKind === kind)
}

/** One value per frame, `null` where the frame did not measure it. */
export function metricSeries(frames: readonly PerfFrame[], metric: PerfMetricDefinition) {
  return frames.map((frame) => metric.extract(frame))
}

/**
 * A frame is a valid comparison interval only when nothing about it makes its
 * delta untrustworthy: a reset, a discontinuity, a counter reset, or missed
 * ticks inside it (ADR-0035, "one value per valid interval").
 */
export function isValidInterval(frame: PerfFrame): boolean {
  return (
    !frame.flags.reset &&
    !frame.flags.discontinuity &&
    !frame.flags.counterReset &&
    frame.missedTicks === 0
  )
}

/**
 * One interval per frame. It is valid when the frame is trustworthy and
 * measured the metric: it has a value, or, for an event metric, the
 * `measuredBy` observation says it watched for events and none happened. Such
 * an interval counts toward coverage with `value: null`, so it adds no sample.
 */
export function metricIntervals(
  frames: readonly PerfFrame[],
  metric: PerfMetricDefinition
): MetricInterval[] {
  return frames.map((frame) => {
    const value = metric.extract(frame)
    const measured =
      value !== null ||
      (metric.measuredBy !== undefined && observation(frame, metric.measuredBy) !== null)
    return { value, valid: isValidInterval(frame) && measured }
  })
}

export interface MetricSeriesSummary {
  latest: number | null
  peak: number | null
  average: number | null
  /** Frames that measured the metric. */
  samples: number
}

export function summarizeSeries(points: readonly (number | null)[]): MetricSeriesSummary {
  const last = points.at(-1)
  const latest = typeof last === "number" && Number.isFinite(last) ? last : null
  let peak: number | null = null
  let sum = 0
  let samples = 0
  for (const point of points) {
    if (point === null || !Number.isFinite(point)) continue
    peak = peak === null ? point : Math.max(peak, point)
    sum += point
    samples += 1
  }
  return { latest, peak, average: samples > 0 ? sum / samples : null, samples }
}

/**
 * Unit-aware value formatting. Unit symbols (`%`, `MB`, `fps`) are not
 * translated, matching the rest of `lib/perf/backend/format.ts`.
 */
export function formatPerfMetricValue(unit: PerfMetricUnit, value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—"
  switch (unit) {
    case "percent":
      return formatPercent(value)
    case "bytes":
      return formatBytes(value)
    case "bytes-per-second":
      return formatBytesPerSec(value)
    case "count":
      return formatCount(value)
    case "ms":
      return formatMs(value)
    case "fps":
      return `${Math.round(Math.max(0, value))} fps`
  }
}

/**
 * Metric schema version every current source publishes
 * (`PerfSourceDescriptor.metricSchemaVersion`: the Renderer, the Node host
 * and the Rust sampler, which mirrors this constant). Budgets and capture
 * comparison pin it so a schema change makes old captures and budgets
 * incomparable instead of silently reinterpreted.
 *
 * 2 (2026-11-23): captures merge source frames into the requested interval
 * (`sourceFrameCount`), latency percentiles are histograms, the environment
 * identity excludes volatile state and the build, Renderer runtime kinds
 * name the shell, and the Node host reports CPU the Rust way (raw per core,
 * normalized per machine) under a stable incarnation. Captures recorded at 1
 * have no trustworthy coverage denominator and compare with nothing recorded
 * at 2.
 */
export const PERF_METRIC_SCHEMA_VERSION = 2

/**
 * Input scale for entering a threshold in a form: bytes are typed in MB
 * (binary), everything else in its own unit. `toUnit(fromUnit(x)) === x`.
 */
export function thresholdInputScale(unit: PerfMetricUnit): number {
  return unit === "bytes" || unit === "bytes-per-second" ? 1024 * 1024 : 1
}
