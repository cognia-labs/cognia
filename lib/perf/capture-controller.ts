import { loadOrCreateAccountArtifactKey } from "@/lib/ai/eval/artifact-crypto"
import { getDb, type CogniaDB } from "@/lib/db/schema"
import { getActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import { useAccountStore } from "@/stores/account/account-store"
import {
  perfCloseLease,
  perfLeaseSnapshot,
  perfOpenLease,
  perfReadSystemDetails,
  perfRenewLease,
  subscribePerfFrame,
} from "./backend/commands"
import type { PerfFrame, PerfGap, PerfSourceKind } from "./backend/types"
import type { PerfCaptureStopReason } from "./capture-types"
import {
  getActivePerformanceCaptureCoordinator,
  type PerformanceCaptureSession,
} from "./capture-service"
import { PerfFrameAggregator } from "./frame-aggregation"
import { PerformanceQuotaManager } from "./quota"
import { getRendererPerformanceCollector } from "./renderer-collector"
import {
  subscribePerformanceSecurityBarrier,
  getPerformanceSecurityGeneration,
  assertPerformanceSecurityGeneration,
} from "./security-generation"
import {
  resolveExecutionAssociation,
  type PerformanceExecutionContext,
} from "./execution-correlation"
import { readRendererEnvironment } from "./environment-identity"

const HEARTBEAT_MS = 5_000

export interface StartPerformanceCaptureInput {
  sourceKind: PerfSourceKind
  cadenceMs: number
  durationMs?: number
  execution?: PerformanceExecutionContext
}

export interface PerformanceCaptureControllerState {
  captureId: string | null
  sourceKind: PerfSourceKind | null
  targetId: string | null
  startedAt: number | null
  active: boolean
  gapCount: number
  error: string | null
}

interface CaptureControllerDependencies {
  getDb(): CogniaDB
  getScope(): ReturnType<typeof getActiveRuntimeTargetContext>
  getAccountId(): string | null
  loadKey(localAccountId: string): Promise<Uint8Array>
  createQuota(): PerformanceQuotaManager
  coordinator(): Pick<ReturnType<typeof getActivePerformanceCaptureCoordinator>, "start" | "stop">
  now(): number
}

const DEFAULT_STATE: PerformanceCaptureControllerState = {
  captureId: null,
  sourceKind: null,
  targetId: null,
  startedAt: null,
  active: false,
  gapCount: 0,
  error: null,
}

export class PerformanceCaptureController {
  private state: PerformanceCaptureControllerState = DEFAULT_STATE
  private readonly listeners = new Set<(state: PerformanceCaptureControllerState) => void>()
  private unsubscribeFrames: (() => void) | null = null
  private closeDemand: (() => void) | null = null
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private leaseId: string | null = null
  private session: PerformanceCaptureSession | null = null
  private starting = false
  private quota: PerformanceQuotaManager | null = null
  private writeQueue: Promise<void> = Promise.resolve()
  private lastSamplingSessionId: string | null = null
  private lastSequence: number | null = null
  private localAccountId: string | null = null
  private expectedSourceId: string | null = null
  private expectedHostInstanceId: string | null = null
  /** Merges source frames into capture-cadence frames (audit F02). */
  private aggregator: PerfFrameAggregator | null = null
  /** Set while `stop` drains: frames arriving after it are outside the capture. */
  private stopping = false
  private drained = false
  private readonly unsubscribeSecurity: () => void

  constructor(
    private readonly dependencies: CaptureControllerDependencies = {
      getDb,
      getScope: getActiveRuntimeTargetContext,
      getAccountId: () => useAccountStore.getState().unlockedAccountId,
      loadKey: (localAccountId) => loadOrCreateAccountArtifactKey(localAccountId, "performance"),
      createQuota: () => new PerformanceQuotaManager(),
      coordinator: getActivePerformanceCaptureCoordinator,
      now: Date.now,
    }
  ) {
    this.unsubscribeSecurity = subscribePerformanceSecurityBarrier((event) => {
      if (!this.state.active || event.accountId !== this.localAccountId) return
      this.completeSession(`account-locked:${event.accountId}`)
    })
  }

  get snapshot(): PerformanceCaptureControllerState {
    // useSyncExternalStore requires referential stability until publish replaces
    // the state object. Consumers receive a read-only conventionally-owned view.
    return this.state
  }

  subscribe(listener: (state: PerformanceCaptureControllerState) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async start(input: StartPerformanceCaptureInput): Promise<string> {
    if (this.starting || this.state.active || this.session)
      throw new Error("performance-capture-already-active")
    this.starting = true
    try {
      return await this.startCapture(input)
    } catch (error) {
      this.teardownDemand()
      this.quota?.close()
      this.quota = null
      this.localAccountId = null
      throw error
    } finally {
      this.starting = false
    }
  }

  private async startCapture(input: StartPerformanceCaptureInput): Promise<string> {
    if (this.state.active || this.session) throw new Error("performance-capture-already-active")
    if (!Number.isSafeInteger(input.cadenceMs) || input.cadenceMs < 500) {
      throw new Error("performance-capture-cadence-invalid")
    }
    const scope = this.dependencies.getScope()
    const localAccountId = scope?.accountId ?? this.dependencies.getAccountId()
    if (!localAccountId) throw new Error("performance-capture-account-locked")
    if (this.dependencies.getAccountId() !== localAccountId) {
      throw new Error("performance-capture-account-locked")
    }
    const targetId = scope?.targetId ?? "web-standalone"
    const routingGeneration = scope?.routingGeneration ?? 0
    const db = this.dependencies.getDb()
    const securityGeneration = getPerformanceSecurityGeneration()
    const assertStartScope = () => {
      assertPerformanceSecurityGeneration(securityGeneration)
      const currentScope = this.dependencies.getScope()
      if (
        this.dependencies.getAccountId() !== localAccountId ||
        (currentScope?.accountId ?? localAccountId) !== localAccountId
      )
        throw new Error("performance-capture-account-locked")
      if (
        (currentScope?.targetId ?? "web-standalone") !== targetId ||
        (currentScope?.routingGeneration ?? 0) !== routingGeneration ||
        this.dependencies.getDb().name !== db.name
      )
        throw new Error("performance-capture-target-mismatch")
    }
    const execution = input.execution
      ? await resolveExecutionAssociation(db, input.execution)
      : null
    assertStartScope()
    if (input.execution && !execution?.active)
      throw new Error("performance-capture-execution-inactive")
    const key = await this.dependencies.loadKey(localAccountId)
    assertStartScope()
    const quota = this.dependencies.createQuota()
    this.quota = quota
    this.localAccountId = localAccountId
    let source = getRendererPerformanceCollector().source
    let environmentSnapshot: unknown = null
    const bufferedFrames: PerfFrame[] = []
    let snapshotFrames: PerfFrame[] = []
    const liveHostFrames: PerfFrame[] = []

    if (input.sourceKind === "renderer") {
      const collector = getRendererPerformanceCollector()
      collector.setScope({ targetId, routingGeneration })
      source = collector.source
      const demandId = collector.openDemand({ purpose: "capture", cadenceMs: input.cadenceMs })
      this.closeDemand = () => collector.closeDemand(demandId)
      this.unsubscribeFrames = collector.subscribe((frame) => {
        if (!this.session) bufferedFrames.push(frame)
        else this.queueFrame(frame)
      })
      environmentSnapshot = readRendererEnvironment()
    } else {
      // Buffer live frames throughout startup (including the async coordinator
      // start window) and filter strictly by the opened lease id once known,
      // then merge and deduplicate against the lease snapshot right before
      // replay so no startup frames are dropped (audit UI21).
      this.unsubscribeFrames = subscribePerfFrame((frame) => {
        if (this.leaseId) {
          if (frame.leaseId && frame.leaseId !== this.leaseId) return
          if (!this.session) liveHostFrames.push(frame)
          else this.queueFrame(frame)
        } else if (frame.leaseId) {
          liveHostFrames.push(frame)
        }
      })
      const opened = await perfOpenLease({
        clientId: `capture:${crypto.randomUUID()}`,
        deviceId: source.hostInstanceId,
        targetId,
        routingGeneration,
        purpose: "capture",
        requestedCadenceMs: input.cadenceMs,
        sourceId: source.sourceId,
      })
      if (!opened.accepted) {
        this.teardownDemand()
        throw new Error(`${opened.code}:${opened.detail}`)
      }
      this.leaseId = opened.lease.leaseId
      source = opened.source
      environmentSnapshot = await perfReadSystemDetails()
      const snapshot = await perfLeaseSnapshot(opened.lease.leaseId)
      snapshotFrames = snapshot.frames
      this.heartbeat = setInterval(() => {
        if (!this.leaseId) return
        void perfRenewLease(this.leaseId).catch(() => void this.stop("remote-timeout"))
      }, HEARTBEAT_MS)
    }

    try {
      assertStartScope()
      this.session = await this.dependencies.coordinator().start({
        accountId: localAccountId,
        targetDatabase: db.name,
        targetId,
        routingGeneration,
        source,
        requestedCadenceMs: input.cadenceMs,
        environmentSnapshot,
        executionAssociation: execution?.association,
        key,
        db,
        quota,
        durationMs: input.durationMs,
        onBeforeStop: () => this.drainPendingFrames(),
        onDemandEnd: () => this.endDemand(),
        onStopped: (error) => this.completeSession(error?.message ?? this.state.error),
      })
      try {
        assertStartScope()
      } catch (error) {
        await this.dependencies
          .coordinator()
          .stop("target-switched")
          .catch(() => undefined)
        this.session = null
        throw error
      }
    } catch (error) {
      this.teardownDemand()
      quota.close()
      this.quota = null
      throw error
    }
    this.expectedSourceId = source.sourceId
    this.expectedHostInstanceId = source.hostInstanceId
    this.aggregator = new PerfFrameAggregator(input.cadenceMs)
    this.stopping = false
    this.drained = false
    this.lastSamplingSessionId = null
    this.lastSequence = null
    this.publish({
      captureId: this.session.id,
      sourceKind: input.sourceKind,
      targetId,
      startedAt: this.dependencies.now(),
      active: true,
      gapCount: 0,
      error: null,
    })
    if (input.sourceKind !== "renderer") {
      const deduped = new Map<string, PerfFrame>()
      const sessionEarliestMs = new Map<string, number>()
      const recordStartupFrame = (frame: PerfFrame) => {
        if (this.leaseId && frame.leaseId && frame.leaseId !== this.leaseId) return
        const key = `${frame.samplingSessionId}\u0000${frame.sequence}`
        if (!deduped.has(key)) deduped.set(key, frame)
        const prev = sessionEarliestMs.get(frame.samplingSessionId)
        if (prev === undefined || frame.wallStartMs < prev) {
          sessionEarliestMs.set(frame.samplingSessionId, frame.wallStartMs)
        }
      }
      for (const frame of snapshotFrames) recordStartupFrame(frame)
      for (const frame of liveHostFrames) recordStartupFrame(frame)
      bufferedFrames.push(
        ...[...deduped.values()].sort((a, b) => {
          const sa = sessionEarliestMs.get(a.samplingSessionId) ?? 0
          const sb = sessionEarliestMs.get(b.samplingSessionId) ?? 0
          if (sa !== sb) return sa - sb
          if (a.samplingSessionId !== b.samplingSessionId) {
            return a.wallStartMs - b.wallStartMs
          }
          return a.sequence - b.sequence
        })
      )
    }
    for (const frame of bufferedFrames) this.queueFrame(frame)
    return this.session.id
  }

  /**
   * Stop in an order that keeps every accepted frame (audit F03): stop taking
   * frames, write the open partial interval, drain the write queue, and only
   * then close the session.
   */
  private async drainPendingFrames(): Promise<void> {
    if (this.drained) {
      await this.writeQueue
      return
    }
    this.drained = true
    this.stopping = true
    this.unsubscribeFrames?.()
    this.unsubscribeFrames = null
    const session = this.session
    const partial = this.aggregator?.flush() ?? null
    if (session && partial) this.enqueueWrite(session, null, partial)
    await this.writeQueue
  }

  async stop(reason: PerfCaptureStopReason = "manual") {
    await this.drainPendingFrames()
    await this.dependencies.coordinator().stop(reason)
    this.completeSession()
  }

  dispose(): void {
    this.teardownDemand()
    this.unsubscribeSecurity()
    this.listeners.clear()
  }

  private queueFrame(frame: PerfFrame): void {
    const session = this.session
    const aggregator = this.aggregator
    if (!session || !aggregator || !this.state.active || this.stopping) return
    if (
      frame.sourceId !== this.expectedSourceId ||
      frame.hostInstanceId !== this.expectedHostInstanceId ||
      (this.leaseId && frame.leaseId && frame.leaseId !== this.leaseId)
    ) {
      return
    }
    // Reject duplicate or out-of-order sequences within the same sampling session (audit UI21).
    if (
      this.lastSamplingSessionId === frame.samplingSessionId &&
      this.lastSequence !== null &&
      frame.sequence <= this.lastSequence
    ) {
      return
    }
    const currentScope = this.dependencies.getScope()
    if (
      frame.targetId !== this.state.targetId ||
      frame.routingGeneration !== (currentScope?.routingGeneration ?? 0)
    ) {
      void this.stop("target-switched")
      return
    }
    // A gap is judged on source sequences; the interval it interrupts is
    // written as it stands (its shortfall becomes missed ticks) before it.
    const gap = this.sequenceGap(frame)
    if (gap) this.enqueueWrite(session, gap, aggregator.flush())
    const merged = aggregator.push(frame)
    if (merged) this.enqueueWrite(session, null, merged)
  }

  private enqueueWrite(
    session: PerformanceCaptureSession,
    gap: PerfGap | null,
    frame: PerfFrame | null
  ): void {
    this.writeQueue = this.writeQueue
      .then(async () => {
        if (frame) await session.append(frame)
        if (gap) {
          await session.appendGap(gap)
          this.publish({ ...this.state, gapCount: this.state.gapCount + 1 })
        }
      })
      .catch((error: unknown) => {
        this.publish({
          ...this.state,
          error: error instanceof Error ? error.message : String(error),
        })
      })
  }

  private sequenceGap(frame: PerfFrame): PerfGap | null {
    const sameSession = this.lastSamplingSessionId === frame.samplingSessionId
    const previous = sameSession ? this.lastSequence : null
    this.lastSamplingSessionId = frame.samplingSessionId
    this.lastSequence = frame.sequence
    if (previous === null || frame.sequence <= previous + 1) return null
    return {
      reason: "sequence-gap",
      sourceId: frame.sourceId,
      samplingSessionId: frame.samplingSessionId,
      sequenceStart: previous + 1,
      sequenceEnd: frame.sequence - 1,
      wallStartMs: frame.wallStartMs,
      wallEndMs: frame.wallEndMs,
      recoverable: false,
      clockUncertaintyMs: frame.actualIntervalMs,
      detail: "capture stream skipped one or more source sequences",
    }
  }

  private teardownDemand(): void {
    this.unsubscribeFrames?.()
    this.unsubscribeFrames = null
    this.closeDemand?.()
    this.closeDemand = null
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    if (this.leaseId) void perfCloseLease(this.leaseId)
    this.leaseId = null
  }

  private completeSession(error: string | null = this.state.error): void {
    this.session = null
    this.endDemand(error)
    this.quota?.close()
    this.quota = null
    this.localAccountId = null
    this.expectedSourceId = null
    this.expectedHostInstanceId = null
    this.aggregator = null
  }

  private endDemand(error: string | null = this.state.error): void {
    this.teardownDemand()
    if (this.state.active || this.state.error !== error) {
      this.publish({ ...this.state, active: false, error })
    }
  }

  private publish(state: PerformanceCaptureControllerState): void {
    this.state = state
    for (const listener of this.listeners) listener(this.snapshot)
  }
}

let controller: PerformanceCaptureController | null = null

export function getPerformanceCaptureController(): PerformanceCaptureController {
  controller ??= new PerformanceCaptureController()
  return controller
}
