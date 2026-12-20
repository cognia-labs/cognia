import {
  PERF_WIRE_VERSION,
  type PerfFrame,
  type PerfLease,
  type PerfOpenLeaseRequest,
  type PerfOpenLeaseResult,
  type PerfSnapshot,
  type PerfSourceDescriptor,
  type RuntimeSample,
} from "./backend/types"
import type { PerformanceHostAdapter } from "./host-adapter"
import { PERF_METRIC_SCHEMA_VERSION } from "./metric-catalog"

const MIN_CADENCE_MS = 500
const MAX_CADENCE_MS = 10_000
const LEASE_TTL_MS = 15_000
const MAX_LEASES = 16
const OPEN_RATE_LIMIT_MS = 100
const RING_CAPACITY = 120

interface NodeCounters {
  cpuUserMicros: number
  cpuSystemMicros: number
  rssBytes: number
  heapTotalBytes: number
  heapUsedBytes: number
  externalBytes: number
  arrayBuffersBytes: number
  eventLoopUtilization: number | null
  eventLoopDelayP95Ms: number | null
}

export interface NodePerformanceProvider {
  nowWallMs(): number
  nowMonotonicMs(): number
  /** Logical CPUs of the machine; normalized CPU divides by it, as the Rust sampler does. */
  readonly logicalCpuCount: number
  /**
   * When the measured process started (wall ms), read once. The incarnation
   * is built from it, so it changes only when the process does, never with
   * clock adjustments between two samples (audit F05).
   */
  readonly processStartedAtWallMs: number
  collect(): Promise<NodeCounters>
  /** Expensive observers run only while at least one sampling lease is held. */
  setActive?(active: boolean): void
  dispose?(): void
}

export interface NodePerformanceEventSink {
  emit(deviceId: string, frame: PerfFrame): Promise<void> | void
}

interface LeaseState {
  lease: PerfLease
  deliveredSequences: number[]
}

const EMPTY_RUNTIME: RuntimeSample = {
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
}

function id(prefix: string): string {
  return `${prefix}:${crypto.randomUUID()}`
}

export class NodePerformanceHost implements PerformanceHostAdapter {
  private readonly leases = new Map<string, LeaseState>()
  private readonly lastOpenByDevice = new Map<string, number>()
  private readonly lastRenewByDevice = new Map<string, number>()
  private readonly frames: PerfFrame[] = []
  private readonly source: PerfSourceDescriptor
  private timer: ReturnType<typeof setTimeout> | null = null
  private samplingSessionId = id("session")
  private sequence = 0
  private targetId = ""
  private routingGeneration = 0
  private previousCounters: NodeCounters | null = null
  private previousMonotonicMs = 0
  private activeCadenceMs = 0
  private collecting = false

  constructor(
    private readonly provider: NodePerformanceProvider,
    private readonly sink: NodePerformanceEventSink,
    build: PerfSourceDescriptor["build"] = {
      version: "unknown",
      commit: null,
      profile: process.env.NODE_ENV === "production" ? "production" : "development",
    }
  ) {
    const now = provider.nowWallMs()
    const hostInstanceId = id("node-host")
    this.source = {
      wireVersion: PERF_WIRE_VERSION,
      sourceId: `host:${hostInstanceId}`,
      kind: "host",
      hostInstanceId,
      runtimeKind: "node-headless",
      build,
      metricSchemaVersion: PERF_METRIC_SCHEMA_VERSION,
      // No `host.system-memory-utilization`: this host reports its own
      // process, and its frames carry no system memory (audit F05).
      capabilities: [
        "host.processes",
        "host.system-details",
        "runtime.node",
        "runtime.node-heap",
        "runtime.node-event-loop",
        "host.managed-workers",
      ],
      clock: { kind: "host-monotonic", originWallMs: now - provider.nowMonotonicMs() },
      connection: { state: "live", changedAtMs: now, detail: null },
    }
  }

  async open(input: PerfOpenLeaseRequest): Promise<PerfOpenLeaseResult> {
    const now = this.provider.nowWallMs()
    this.expire(now)
    if (input.requestedCadenceMs < MIN_CADENCE_MS) {
      return this.reject("cadence-too-fast", "remote cadence must be at least 500 ms")
    }
    if (input.requestedCadenceMs > MAX_CADENCE_MS) {
      return this.reject("unsupported", "requested cadence exceeds 10000 ms")
    }
    // Same rule as the Rust sampler (`crates/cognia-observability/src/perf/sampler.rs`): a client
    // re-opening a purpose it already holds has lost track of that lease, and it
    // is reclaimed in place rather than refused. Device AND client must match,
    // so only the caller's own lease can ever be displaced; the device id of a
    // remote caller is the authenticated one `host-dispatch` stamps.
    const superseded = [...this.leases.values()]
      .filter(
        ({ lease }) =>
          lease.deviceId === input.deviceId &&
          lease.purpose === input.purpose &&
          lease.clientId === input.clientId
      )
      .map(({ lease }) => lease.leaseId)
    const others = this.leases.size - superseded.length
    if (others >= MAX_LEASES) {
      return this.reject("host-lease-limit", "host lease limit reached")
    }
    if (
      [...this.leases.values()].some(
        ({ lease }) =>
          !superseded.includes(lease.leaseId) &&
          lease.deviceId === input.deviceId &&
          lease.purpose === input.purpose
      )
    ) {
      return this.reject("device-purpose-limit", "device already owns this lease purpose")
    }
    const lastOpen = this.lastOpenByDevice.get(input.deviceId)
    if (lastOpen !== undefined && now - lastOpen < OPEN_RATE_LIMIT_MS) {
      return this.reject("rate-limited", "lease open is rate limited")
    }
    this.lastOpenByDevice.set(input.deviceId, now)
    if (others === 0) {
      const continuesSession =
        superseded.length > 0 &&
        this.targetId === input.targetId &&
        this.routingGeneration === input.routingGeneration
      if (!continuesSession) {
        this.targetId = input.targetId
        this.routingGeneration = input.routingGeneration
        this.samplingSessionId = id("session")
        this.sequence = 0
        this.previousCounters = null
        this.frames.length = 0
      }
    } else if (this.targetId !== input.targetId) {
      return this.reject("target-mismatch", "active leases bind another target")
    } else if (this.routingGeneration !== input.routingGeneration) {
      return this.reject(
        "routing-generation-mismatch",
        "active leases bind another routing generation"
      )
    }
    // After every refusal: a refused re-open keeps the lease the client had.
    for (const leaseId of superseded) this.leases.delete(leaseId)
    const lease: PerfLease = {
      wireVersion: PERF_WIRE_VERSION,
      leaseId: id("lease"),
      clientId: input.clientId,
      deviceId: input.deviceId,
      targetId: input.targetId,
      routingGeneration: input.routingGeneration,
      sourceId: input.sourceId ?? null,
      purpose: input.purpose,
      requestedCadenceMs: input.requestedCadenceMs,
      samplingSessionId: this.samplingSessionId,
      openedAtMs: now,
      heartbeatAtMs: now,
      expiresAtMs: now + LEASE_TTL_MS,
    }
    this.leases.set(lease.leaseId, {
      lease,
      deliveredSequences: [],
    })
    this.ensureLoop()
    return { accepted: true, lease, source: this.source }
  }

  async renew(leaseId: string, deviceId?: string): Promise<void> {
    const now = this.provider.nowWallMs()
    this.expire(now)
    const state = this.leases.get(leaseId)
    if (!state) throw new Error("lease-expired")
    this.assertOwner(state, deviceId)
    const lastRenew = this.lastRenewByDevice.get(state.lease.deviceId)
    if (lastRenew !== undefined && now - lastRenew < OPEN_RATE_LIMIT_MS) {
      throw new Error("rate-limited")
    }
    this.lastRenewByDevice.set(state.lease.deviceId, now)
    state.lease = { ...state.lease, heartbeatAtMs: now, expiresAtMs: now + LEASE_TTL_MS }
  }

  async close(leaseId: string, deviceId?: string): Promise<void> {
    const state = this.requireLease(leaseId, deviceId)
    this.leases.delete(state.lease.leaseId)
    if (this.leases.size === 0) this.cancelLoop()
  }

  async snapshot(leaseId: string, deviceId?: string): Promise<PerfSnapshot> {
    const state = this.requireLease(leaseId, deviceId)
    const sequences = new Set(state.deliveredSequences)
    const frames = this.frames.filter((frame) => sequences.has(frame.sequence))
    return {
      wireVersion: PERF_WIRE_VERSION,
      frames,
      oldestSequence: frames.at(0)?.sequence ?? null,
      latestSequence: frames.at(-1)?.sequence ?? null,
      sources: [this.source],
      leases: [state.lease],
      gaps: [],
      running: true,
      intervalMs: state.lease.requestedCadenceMs,
    }
  }

  async readObservations(
    leaseId: string,
    afterSequence?: number,
    deviceId?: string
  ): Promise<PerfFrame[]> {
    const snapshot = await this.snapshot(leaseId, deviceId)
    return snapshot.frames.filter(
      (frame) => afterSequence === undefined || frame.sequence > afterSequence
    )
  }

  async stop(): Promise<void> {
    this.leases.clear()
    this.cancelLoop()
    this.provider.dispose?.()
  }

  private reject(code: Exclude<PerfOpenLeaseResult, { accepted: true }>["code"], detail: string) {
    return { accepted: false as const, code, detail }
  }

  private requireLease(leaseId: string, deviceId?: string): LeaseState {
    this.expire(this.provider.nowWallMs())
    const state = this.leases.get(leaseId)
    if (!state) throw new Error("lease-expired")
    this.assertOwner(state, deviceId)
    return state
  }

  private assertOwner(state: LeaseState, deviceId?: string): void {
    if (deviceId !== undefined && state.lease.deviceId !== deviceId) {
      throw new Error("permission-denied")
    }
  }

  private expire(now: number): void {
    for (const [leaseId, state] of this.leases) {
      if (state.lease.expiresAtMs <= now) this.leases.delete(leaseId)
    }
    if (this.leases.size === 0) this.cancelLoop()
  }

  private fastestCadence(): number {
    return Math.min(...[...this.leases.values()].map(({ lease }) => lease.requestedCadenceMs))
  }

  private ensureLoop(): void {
    this.provider.setActive?.(this.leases.size > 0)
    if (this.timer || this.collecting) return
    this.activeCadenceMs = this.fastestCadence()
    this.previousMonotonicMs = this.provider.nowMonotonicMs()
    this.timer = setTimeout(() => void this.tick(), this.activeCadenceMs)
  }

  private cancelLoop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.previousCounters = null
    this.provider.setActive?.(false)
  }

  private async tick(): Promise<void> {
    this.timer = null
    if (this.collecting || this.leases.size === 0) return
    this.collecting = true
    try {
      const started = this.provider.nowMonotonicMs()
      const counters = await this.provider.collect()
      const wallEndMs = this.provider.nowWallMs()
      const ended = this.provider.nowMonotonicMs()
      const elapsedMs = Math.max(1, started - this.previousMonotonicMs)
      const cadence = this.fastestCadence()
      const cadenceChanged = this.activeCadenceMs !== cadence
      const previous = cadenceChanged ? null : this.previousCounters
      this.activeCadenceMs = cadence
      this.previousMonotonicMs = started
      this.previousCounters = counters
      const cpuMicros = previous
        ? Math.max(
            0,
            counters.cpuUserMicros +
              counters.cpuSystemMicros -
              previous.cpuUserMicros -
              previous.cpuSystemMicros
          )
        : 0
      // The Rust sampler's convention: raw is the share of one core and passes
      // 100 when the process keeps several busy; normalized divides by the
      // machine's logical CPUs.
      const cpuPctRaw = previous ? (cpuMicros / (elapsedMs * 1000)) * 100 : 0
      const cpuPct = Math.min(100, cpuPctRaw / Math.max(1, this.provider.logicalCpuCount))
      const sequence = ++this.sequence
      const frame: PerfFrame = {
        wireVersion: PERF_WIRE_VERSION,
        sourceId: this.source.sourceId,
        targetId: this.targetId,
        routingGeneration: this.routingGeneration,
        hostInstanceId: this.source.hostInstanceId,
        samplingSessionId: this.samplingSessionId,
        sequence,
        requestedIntervalMs: cadence,
        actualIntervalMs: elapsedMs,
        monotonicElapsedMs: elapsedMs,
        wallStartMs: wallEndMs - elapsedMs,
        wallEndMs,
        collectionDurationMs: Math.max(0, ended - started),
        missedTicks: Math.max(0, Math.floor(elapsedMs / cadence) - 1),
        flags: {
          reset: !previous,
          discontinuity: false,
          counterReset: !previous,
          sourceRestarted: sequence === 1,
        },
        processes: [
          {
            pid: process.pid,
            parentPid: process.ppid || null,
            name: "cognia-agent",
            role: "main",
            cpuPct,
            cpuPctRaw,
            memBytes: counters.rssBytes,
            diskReadBps: 0,
            diskWriteBps: 0,
            runSecs: process.uptime(),
            incarnation: `${process.pid}:${this.provider.processStartedAtWallMs}`,
          },
        ],
        runtime: EMPTY_RUNTIME,
        topSpans: [],
        systemMemory: null,
        managed: [],
        observations: {
          "node.cpu.utilization.pct": previous ? cpuPct : null,
          "node.memory.rss.bytes": counters.rssBytes,
          "node.heap.total.bytes": counters.heapTotalBytes,
          "node.heap.used.bytes": counters.heapUsedBytes,
          "node.memory.external.bytes": counters.externalBytes,
          "node.memory.array-buffers.bytes": counters.arrayBuffersBytes,
          "node.event-loop.utilization.pct":
            counters.eventLoopUtilization === null ? null : counters.eventLoopUtilization * 100,
          "node.event-loop.delay.p95.ms": counters.eventLoopDelayP95Ms,
        },
      }
      this.frames.push(frame)
      if (this.frames.length > RING_CAPACITY) this.frames.shift()
      const oldest = this.frames.at(0)?.sequence ?? sequence
      // Every lease gets every frame, at the cadence the host sampled it
      // (its fastest lease). A slower lease merges frames into its own
      // interval on the recording side; skipping the ones in between lost
      // their peaks (audit F02).
      for (const state of this.leases.values()) {
        state.deliveredSequences.push(sequence)
        state.deliveredSequences = state.deliveredSequences.filter((value) => value >= oldest)
        await this.sink.emit(state.lease.deviceId, { ...frame, leaseId: state.lease.leaseId })
      }
    } finally {
      this.collecting = false
      this.expire(this.provider.nowWallMs())
      if (this.leases.size > 0) {
        this.timer = setTimeout(() => void this.tick(), this.fastestCadence())
      }
    }
  }
}

export async function createNativeNodePerformanceProvider(): Promise<NodePerformanceProvider> {
  // Loaded on demand by the headless performance runtime.
  const [{ monitorEventLoopDelay, performance: nodePerformance }, os] = await Promise.all([
    // static-export-exempt: Headless Node host event loop counters.
    import("node:perf_hooks"),
    // static-export-exempt: Headless Node host CPU normalization.
    import("node:os"),
  ])
  const histogram = monitorEventLoopDelay({ resolution: 20 })
  let active = false
  let priorEventLoop = nodePerformance.eventLoopUtilization()
  return {
    nowWallMs: Date.now,
    nowMonotonicMs: () => nodePerformance.now(),
    logicalCpuCount: os.availableParallelism(),
    processStartedAtWallMs: Math.round(Date.now() - process.uptime() * 1000),
    setActive: (next) => {
      if (next === active) return
      active = next
      histogram.reset()
      priorEventLoop = nodePerformance.eventLoopUtilization()
      if (active) histogram.enable()
      else histogram.disable()
    },
    collect: async () => {
      const cpu = process.cpuUsage()
      const memory = process.memoryUsage()
      const eventLoop = nodePerformance.eventLoopUtilization(priorEventLoop)
      priorEventLoop = nodePerformance.eventLoopUtilization()
      const delayP95 = histogram.percentile(95) / 1_000_000
      histogram.reset()
      return {
        cpuUserMicros: cpu.user,
        cpuSystemMicros: cpu.system,
        rssBytes: memory.rss,
        heapTotalBytes: memory.heapTotal,
        heapUsedBytes: memory.heapUsed,
        externalBytes: memory.external,
        arrayBuffersBytes: memory.arrayBuffers,
        eventLoopUtilization: eventLoop.utilization,
        eventLoopDelayP95Ms: Number.isFinite(delayP95) ? delayP95 : null,
      }
    },
    dispose: () => histogram.disable(),
  }
}
