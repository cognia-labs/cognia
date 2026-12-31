/**
 * TypeScript mirrors of the Rust `perf` subsystem's serde structs
 * (`src-tauri/src/perf/`). Field names are camelCase to match the Rust
 * `#[serde(rename_all = "camelCase")]` attributes.
 *
 * This is the contract behind the Task-Manager-style `/performance` panel.
 */

/** Role of a process in the app's process tree (matches Rust `ProcessRole`). */
export type ProcessRole = "main" | "sidecar" | "child"

export type PerfSourceKind = "renderer" | "host"

/**
 * What produced a source's measurements: the Renderer in a plain browser or
 * in the Tauri / Capacitor WebView, or a Host's Rust or Node runtime.
 */
export type PerfRuntimeKind =
  "browser" | "tauri-webview" | "capacitor-webview" | "tauri-rust" | "node-headless"

export type PerfConnectionState = "connecting" | "live" | "stale" | "error" | "unsupported"

export type PerfLeasePurpose = "live" | "capture"

export type PerfGapReason =
  | "sequence-gap"
  | "source-reset"
  | "clock-discontinuity"
  | "transport-disconnected"
  | "target-switched"
  | "lease-expired"
  | "buffer-overrun"
  | "collection-error"

export interface PerfSourceDescriptor {
  wireVersion: typeof PERF_WIRE_VERSION
  sourceId: string
  kind: PerfSourceKind
  hostInstanceId: string
  runtimeKind: PerfRuntimeKind
  build: {
    version: string
    commit: string | null
    profile: "production" | "profiling" | "development"
  }
  metricSchemaVersion: number
  capabilities: string[]
  clock: {
    kind: "performance-time-origin" | "host-monotonic"
    originWallMs: number
  }
  connection: {
    state: PerfConnectionState
    changedAtMs: number
    detail: string | null
  }
}

export interface PerfLease {
  wireVersion: typeof PERF_WIRE_VERSION
  leaseId: string
  clientId: string
  deviceId: string
  targetId: string
  routingGeneration: number
  sourceId: string | null
  purpose: PerfLeasePurpose
  requestedCadenceMs: number
  samplingSessionId: string
  openedAtMs: number
  heartbeatAtMs: number
  expiresAtMs: number
}

export interface PerfFrameFlags {
  reset: boolean
  discontinuity: boolean
  counterReset: boolean
  sourceRestarted: boolean
}

export interface PerfGap {
  reason: PerfGapReason
  sourceId: string
  samplingSessionId: string
  sequenceStart: number | null
  sequenceEnd: number | null
  wallStartMs: number
  wallEndMs: number
  recoverable: boolean
  clockUncertaintyMs: number | null
  detail: string | null
}

/** One process row sampled from the tree. */
export interface ProcessSample {
  pid: number
  parentPid: number | null
  name: string
  role: ProcessRole
  /** CPU normalized to 0–100 across all logical cores. */
  cpuPct: number
  /** Raw sysinfo CPU (sum across cores; can exceed 100). */
  cpuPctRaw: number
  memBytes: number
  diskReadBps: number
  diskWriteBps: number
  /** Seconds the process has been running. */
  runSecs: number
  /** Stable incarnation changes when a PID is reused or a process restarts. */
  incarnation?: string
}

/** Point-in-time Tokio runtime snapshot. */
export interface RuntimeSample {
  workers: number
  aliveTasks: number
  globalQueueDepth: number
  blockingThreads: number
  blockingQueueDepth: number
  spawnedTasksCount: number
  budgetForcedYieldCount: number
  /** Cumulative tasks stolen by workers from siblings (sum across workers). */
  workerStealCount: number
  /** Cumulative times workers parked waiting for work (sum across workers). */
  workerParkCount: number
  /** Cumulative times a worker's local queue overflowed to the global queue. */
  workerOverflowCount: number
  /** Mean worker busy % over the interval (0–100). */
  busyPct: number
  /** Per-worker busy % over the interval. */
  perWorkerBusyPct: number[]
}

/**
 * One non-empty bucket of the shared latency histogram
 * (`protocol/perf-histogram-buckets.json`). It carries its own range, so a
 * reader never needs the bound table: `[lowerUs, upperUs)` in microseconds,
 * with `upperUs: null` marking the overflow bucket.
 */
export interface PerfHistogramBucket {
  lowerUs: number
  upperUs: number | null
  count: number
}

/** A latency distribution over the shared buckets, mergeable across windows. */
export interface PerfHistogram {
  count: number
  minMs: number
  maxMs: number
  /** Non-empty buckets, lowest first. */
  buckets: PerfHistogramBucket[]
}

/** Aggregated stats for one instrumented span (Hotspots table row). */
export interface SpanSnapshot {
  name: string
  count: number
  errorCount: number
  totalMs: number
  avgMs: number
  minMs: number
  maxMs: number
  p50Ms: number
  p95Ms: number
  /** `true` when p50 fell in the overflow bucket: the value is a lower bound. */
  p50AtLeast: boolean
  /** `true` when p95 fell in the overflow bucket: the value is a lower bound. */
  p95AtLeast: boolean
  lastTsMs: number
  /** Non-empty latency buckets, lowest first. */
  buckets: PerfHistogramBucket[]
}

/** System-level memory snapshot for the pressure gauge. */
export interface SystemMemory {
  totalBytes: number
  usedBytes: number
}

/** The cognia subsystem that owns a managed process (matches Rust `ManagedSubsystem`). */
export type ManagedSubsystem =
  | "externalAgent"
  | "chatSidecar"
  | "acpTerminal"
  | "headlessTerminal"
  | "mcpServer"
  | "codeServer"
  | "pluginHost"
  | "tunnel"
  | "backgroundJob"
  /** The local Chromium runtime (ADR-0201), a singleton on a loopback port. */
  | "localBrowser"
  /**
   * Live file sharing (ADR-0222): the WebDAV and SFTP listeners (in-process,
   * no pid of their own) and the cloudflared child fronting WebDAV.
   */
  | "fileShare"

/**
 * Normalized lifecycle state of a managed process (matches Rust
 * `ManagedStatus`). One that is `unconfirmed` was told to stop, by this run of
 * the app or an earlier one, and nobody knows whether it has.
 */
export type ManagedStatus =
  "starting" | "running" | "stopping" | "stopped" | "error" | "unconfirmed"

/** A lifecycle action requestable on a managed process (matches Rust `ManagedControlAction`). */
export type ManagedControlAction = "kill" | "restart"

/**
 * One cognia-spawned child process attributed to its owning subsystem
 * (matches Rust `ManagedProcess`). Joined to {@link ProcessSample} by `pid`
 * for live CPU/memory in the performance panel's Managed Processes tab.
 */
export interface ManagedProcess {
  subsystem: ManagedSubsystem
  /** Logical id within the subsystem (used to route control actions). */
  id: string
  /** Process/command identifier (not a translatable label). */
  name: string
  pid: number | null
  status: ManagedStatus
  canKill: boolean
  canRestart: boolean
  detail: string | null
  owner?: string
  incarnation?: string
  supportedActions?: ManagedControlAction[]
  alive?: boolean
}

/** The measurements one performance frame carries. */
export interface PerfSample {
  processes: ProcessSample[]
  runtime: RuntimeSample
  topSpans: SpanSnapshot[]
  systemMemory: SystemMemory | null
  /** cognia-spawned child processes attributed to their owning subsystem. */
  managed: ManagedProcess[]
}

/** Versioned frame used by local Renderer and selected-host streams. */
export interface PerfFrame extends PerfSample {
  wireVersion: typeof PERF_WIRE_VERSION
  sourceId: string
  targetId: string
  routingGeneration: number
  hostInstanceId: string
  samplingSessionId: string
  /** Present on lease-targeted host events; absent on shared Renderer frames. */
  leaseId?: string
  sequence: number
  requestedIntervalMs: number
  actualIntervalMs: number
  monotonicElapsedMs: number
  wallStartMs: number
  wallEndMs: number
  collectionDurationMs: number
  missedTicks: number
  flags: PerfFrameFlags
  observations?: Record<string, number | null>
  /**
   * Latency distributions measured in this frame (e.g.
   * `renderer.event.input-delay.ms`). An absent key means nothing was
   * measured. Readers merge them across frames before taking a percentile,
   * never a percentile of per-frame percentiles.
   */
  distributions?: Record<string, PerfHistogram>
  /**
   * Source frames merged into this one when a capture records at a slower
   * cadence than the source samples (counts summed, peaks kept, histograms
   * merged). Absent on frames straight from a source, which count as one.
   */
  sourceFrameCount?: number
}

/** Initial pull payload from `perf_snapshot`. */
export interface PerfSnapshot {
  wireVersion: typeof PERF_WIRE_VERSION
  frames: PerfFrame[]
  oldestSequence: number | null
  latestSequence: number | null
  sources: PerfSourceDescriptor[]
  leases: PerfLease[]
  gaps: PerfGap[]
  running: boolean
  intervalMs: number
}

/** A dial9 flight-recorder trace file on disk. */
export interface TraceFile {
  traceId: string
  sizeBytes: number
  modifiedMs: number | null
}

/** Static host + build details (mirrors `crash::system_info::SystemDetails`). */
export interface SystemDetails {
  os: string
  osVersion: string | null
  kernelVersion: string | null
  arch: string
  family: string
  hostname: string | null
  cpu: string | null
  cpuCount: number
  totalMemoryBytes: number
  usedMemoryBytes: number
  appVersion: string
  tauriVersion: string
  profile: string
  enabledFeatures: string[]
}

export const PERF_WIRE_VERSION = 1 as const

export type PerfLeaseRejectionCode =
  | "cadence-too-fast"
  | "device-purpose-limit"
  | "host-lease-limit"
  | "rate-limited"
  | "target-mismatch"
  | "routing-generation-mismatch"
  | "unsupported"
  | "permission-denied"

export interface PerfOpenLeaseRequest {
  clientId: string
  deviceId: string
  targetId: string
  routingGeneration: number
  purpose: PerfLeasePurpose
  requestedCadenceMs: number
  sourceId?: string
}

export type PerfOpenLeaseResult =
  | { accepted: true; lease: PerfLease; source: PerfSourceDescriptor }
  | { accepted: false; code: PerfLeaseRejectionCode; detail: string }

export interface TraceHandle {
  handleId: string
  traceId: string
  sizeBytes: number
  sha256: string
  chunkBytes: number
  expiresAtMs: number
}

export interface TraceChunk {
  offset: number
  nextOffset: number
  dataBase64: string
  chunkSha256: string
  eof: boolean
  finalSha256: string | null
}
