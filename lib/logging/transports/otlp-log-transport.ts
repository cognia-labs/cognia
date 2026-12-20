import { runLogEgress } from "@cognia/logging/context"
import {
  structuredLogEntriesToOtlpLogs,
  type OtlpLogResourceMetadata,
} from "@cognia/logging/otlp-log-record"
import { recordDrop, type LogDropCounts, type LogDropReason } from "@cognia/logging/types/transport"
import { hasNoLeakingPiiInOtlp } from "./otlp-http-transport"
import {
  SingleDrain,
  abortableSleep,
  defaultSleep,
  destinationKey,
  readOtlpExportOutcome,
  retryDelayMs,
  utf8ByteLength,
} from "./otlp-export-core"
import type { StructuredLogEntry, Transport, TransportHealthSnapshot } from "@/types/logging"
import { AGENT_TRACE_SPAN_KIND } from "@cognia/plugin-contract/types/agent-trace/span"

/**
 * OTLP Logs exporter. Shares its receiver contract with the trace exporter
 * through `otlp-export-core`: `partialSuccess` rejections are dropped as
 * `partially-rejected` (never retried), one drain runs at a time, and the
 * queue is bound to one destination (endpoint + `destinationFingerprint`).
 */
export interface OtlpLogTransportOptions {
  endpoint: string
  /** Credential identity of the destination; see `OtlpHttpTransportOptions`. */
  destinationFingerprint?: string
  resource?: OtlpLogResourceMetadata
  bufferSize?: number
  maxQueueEntries?: number
  flushInterval?: number
  maxRetries?: number
  retryBaseMs?: number
  requestTimeoutMs?: number
  maxRequestBytes?: number
  /** Platform-owned sender selected by the Host/Collector egress policy. */
  fetchImpl: typeof fetch
  /** Backoff sleep. The signal aborts when the queue is discarded. */
  sleepImpl?: (milliseconds: number, signal?: AbortSignal) => Promise<void>
  randomImpl?: () => number
}

const DEFAULT_OPTIONS = {
  bufferSize: 50,
  maxQueueEntries: 5_000,
  flushInterval: 5_000,
  maxRetries: 3,
  retryBaseMs: 500,
  requestTimeoutMs: 10_000,
  maxRequestBytes: 4 * 1024 * 1024,
} as const

export class OtlpLogTransport implements Transport {
  readonly name = "otlp-logs"
  private options: Required<
    Omit<OtlpLogTransportOptions, "fetchImpl" | "sleepImpl" | "randomImpl" | "resource">
  > & {
    resource: OtlpLogResourceMetadata
  }
  private fetchImpl: typeof fetch
  private sleepImpl: (milliseconds: number, signal?: AbortSignal) => Promise<void>
  private randomImpl: () => number
  private buffer: StructuredLogEntry[] = []
  private flushTimer: ReturnType<typeof setInterval> | null = null
  private readonly drain = new SingleDrain(() => this.flushQueuedBatches())
  private readonly activeControllers = new Set<AbortController>()
  /**
   * Aborted, and replaced, by every discard: a retry wait for the abandoned
   * destination must not hold the drain the new destination's queue needs.
   */
  private discardSignal: AbortController | null = newAbortController()
  /** Entries of the batch being exported that no outcome has settled yet. */
  private inFlightCount = 0
  private closed = false
  /**
   * Bumped by {@link discardPending}. Every in-flight step re-checks it, so a
   * batch whose consent was withdrawn mid-retry is abandoned instead of being
   * POSTed after the toggle went off. Mirrors `OtlpHttpTransport`.
   */
  private discardEpoch = 0
  private retryCount = 0
  private permanentFailures = 0
  private transientFailures = 0
  private droppedEntries = 0
  private droppedByReason: LogDropCounts = {}
  /** Entries the egress policy kept on the device; see `withheldEntries`. */
  private withheldEntries = 0
  private lastSuccessAt: string | undefined
  private lastFailureAt: string | undefined
  private lastError: string | undefined

  constructor(options: OtlpLogTransportOptions) {
    this.options = {
      endpoint: options.endpoint ?? "",
      destinationFingerprint: options.destinationFingerprint ?? "",
      resource: options.resource ?? { serviceName: "cognia-renderer" },
      bufferSize: positiveInteger(options.bufferSize, DEFAULT_OPTIONS.bufferSize),
      maxQueueEntries: positiveInteger(options.maxQueueEntries, DEFAULT_OPTIONS.maxQueueEntries),
      flushInterval: nonNegative(options.flushInterval, DEFAULT_OPTIONS.flushInterval),
      maxRetries: nonNegative(options.maxRetries, DEFAULT_OPTIONS.maxRetries),
      retryBaseMs: nonNegative(options.retryBaseMs, DEFAULT_OPTIONS.retryBaseMs),
      requestTimeoutMs: nonNegative(options.requestTimeoutMs, DEFAULT_OPTIONS.requestTimeoutMs),
      maxRequestBytes: positiveInteger(options.maxRequestBytes, DEFAULT_OPTIONS.maxRequestBytes),
    }
    if (typeof options.fetchImpl !== "function") {
      throw new Error("OTLP Logs transport requires a platform-owned sender")
    }
    this.fetchImpl = options.fetchImpl
    this.sleepImpl = options.sleepImpl ?? defaultSleep
    this.randomImpl = options.randomImpl ?? Math.random
    this.startFlushTimer()
  }

  updateOptions(patch: Partial<OtlpLogTransportOptions>): void {
    const nextEndpoint = typeof patch.endpoint === "string" ? patch.endpoint : this.options.endpoint
    const nextFingerprint =
      typeof patch.destinationFingerprint === "string"
        ? patch.destinationFingerprint
        : this.options.destinationFingerprint
    if (
      destinationKey(nextEndpoint, nextFingerprint) !==
      destinationKey(this.options.endpoint, this.options.destinationFingerprint)
    ) {
      this.discardPending("destination-changed")
    }
    this.options.endpoint = nextEndpoint
    this.options.destinationFingerprint = nextFingerprint
    if (patch.resource) this.options.resource = patch.resource
    if (patch.bufferSize !== undefined)
      this.options.bufferSize = positiveInteger(patch.bufferSize, this.options.bufferSize)
    if (patch.maxQueueEntries !== undefined)
      this.options.maxQueueEntries = positiveInteger(
        patch.maxQueueEntries,
        this.options.maxQueueEntries
      )
    if (patch.flushInterval !== undefined) {
      this.options.flushInterval = nonNegative(patch.flushInterval, this.options.flushInterval)
      this.startFlushTimer()
    }
    if (patch.maxRetries !== undefined)
      this.options.maxRetries = nonNegative(patch.maxRetries, this.options.maxRetries)
    if (patch.retryBaseMs !== undefined)
      this.options.retryBaseMs = nonNegative(patch.retryBaseMs, this.options.retryBaseMs)
    if (patch.requestTimeoutMs !== undefined)
      this.options.requestTimeoutMs = nonNegative(
        patch.requestTimeoutMs,
        this.options.requestTimeoutMs
      )
    if (patch.maxRequestBytes !== undefined)
      this.options.maxRequestBytes = positiveInteger(
        patch.maxRequestBytes,
        this.options.maxRequestBytes
      )
    if (patch.fetchImpl) this.fetchImpl = patch.fetchImpl
    if (patch.sleepImpl) this.sleepImpl = patch.sleepImpl
    if (patch.randomImpl) this.randomImpl = patch.randomImpl
  }

  log(entry: StructuredLogEntry): void {
    if (isSyntheticAgentTrace(entry)) return
    if (this.closed) {
      this.recordDropped("shutdown-discarded", 1)
      return
    }
    if (!this.options.endpoint) return
    if (this.buffer.length >= this.options.maxQueueEntries) {
      this.buffer.shift()
      this.recordDropped("overflow-evicted", 1)
    }
    this.buffer.push(entry)
    if (this.buffer.length >= this.options.bufferSize) void this.flush()
  }

  /** Settles once everything queued before the call has been attempted. */
  flush(): Promise<void> {
    return this.drain.request()
  }

  /**
   * Drop buffered and in-flight entries without sending them and abort the
   * request on the wire (consent withdrawal, or `destination-changed`).
   */
  discardPending(
    reason: Extract<
      LogDropReason,
      "shutdown-discarded" | "destination-changed"
    > = "shutdown-discarded"
  ): void {
    this.recordDropped(reason, this.buffer.length + this.inFlightCount)
    this.buffer = []
    this.inFlightCount = 0
    this.discardEpoch += 1
    for (const controller of this.activeControllers) controller.abort()
    this.activeControllers.clear()
    this.discardSignal?.abort()
    this.discardSignal = newAbortController()
  }

  getPendingCount(): number {
    return this.buffer.length + this.inFlightCount
  }

  getHealth(): TransportHealthSnapshot {
    return {
      transport: this.name,
      status: !this.options.endpoint || this.lastError ? "degraded" : "healthy",
      queueDepth: this.getPendingCount(),
      retryCount: this.retryCount,
      droppedEntries: this.droppedEntries,
      droppedByReason: { ...this.droppedByReason },
      permanentFailures: this.permanentFailures,
      transientFailures: this.transientFailures,
      withheldEntries: this.withheldEntries,
      lastSuccessAt: this.lastSuccessAt,
      lastFailureAt: this.lastFailureAt,
      lastError: this.lastError,
      updatedAt: new Date().toISOString(),
    }
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.flushTimer) clearInterval(this.flushTimer)
    this.flushTimer = null
    await this.flush()
  }

  private async flushQueuedBatches(): Promise<void> {
    while (this.buffer.length > 0) {
      const batch = this.buffer.splice(0, this.options.bufferSize)
      const batchEpoch = this.discardEpoch
      this.inFlightCount = batch.length
      try {
        await this.exportBatch(batch, batchEpoch)
      } catch (error) {
        // A serializer bug must not wedge the drain. What no outcome settled
        // yet is lost and said so; chunks already delivered stay delivered.
        if (batchEpoch === this.discardEpoch) {
          this.recordDropped("entry-rejected", this.inFlightCount)
          this.lastFailureAt = new Date().toISOString()
          this.lastError = error instanceof Error ? error.message : String(error)
        }
      } finally {
        if (batchEpoch === this.discardEpoch) this.inFlightCount = 0
      }
    }
  }

  /**
   * ONE serialization and ONE structural privacy scan for the batch, which is what every
   * flush costs while nothing is leaking. Per-entry scanning cost N+1 full OTLP
   * serializations per flush on the renderer's log path; the offender is only
   * worth isolating once the batch has actually failed the gate, and halving
   * does that in log(N) passes while still shipping the clean entries beside it.
   */
  private async exportBatch(batch: StructuredLogEntry[], batchEpoch: number): Promise<void> {
    if (batchEpoch !== this.discardEpoch || batch.length === 0) return

    const payload = structuredLogEntriesToOtlpLogs(batch, this.options.resource)
    if (!hasNoLeakingPiiInOtlp(payload)) {
      if (batch.length === 1) {
        this.recordDropped("entry-rejected", 1)
        this.settleInFlight(1, batchEpoch)
        this.lastFailureAt = new Date().toISOString()
        this.lastError = "OTLP log payload rejected by privacy gate"
        return
      }
      await this.splitBatch(batch, batchEpoch)
      return
    }

    const body = JSON.stringify(payload)
    if (utf8ByteLength(body) > this.options.maxRequestBytes) {
      if (batch.length > 1) {
        await this.splitBatch(batch, batchEpoch)
        return
      }
      this.recordDropped("entry-rejected", 1)
      this.settleInFlight(1, batchEpoch)
      this.lastFailureAt = new Date().toISOString()
      this.lastError = `OTLP log payload exceeds ${this.options.maxRequestBytes} byte limit`
      return
    }
    await this.exportPayload(batch, body, batchEpoch)
  }

  private async splitBatch(batch: StructuredLogEntry[], batchEpoch: number): Promise<void> {
    const midpoint = Math.ceil(batch.length / 2)
    await this.exportBatch(batch.slice(0, midpoint), batchEpoch)
    await this.exportBatch(batch.slice(midpoint), batchEpoch)
  }

  private async exportPayload(
    batch: StructuredLogEntry[],
    body: string,
    batchEpoch: number
  ): Promise<void> {
    let lastError: Error | undefined
    // What the egress policy let through on the latest attempt. The policy is
    // re-consulted per attempt (a fence can close between retries), so the
    // final accounting uses the attempt that ended the batch.
    let admittedCount = batch.length
    for (let attempt = 0; attempt <= this.options.maxRetries; attempt += 1) {
      // Re-checked per attempt: the whole point is that a discard during a
      // multi-second backoff stops the next POST.
      if (batchEpoch !== this.discardEpoch) return
      const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined
      if (controller) this.activeControllers.add(controller)
      const timeout =
        controller && this.options.requestTimeoutMs > 0
          ? setTimeout(() => controller.abort(), this.options.requestTimeoutMs)
          : undefined
      let retryAfter: string | null = null
      try {
        admittedCount = batch.length
        let privacyRejected = false
        let sent = false
        const response = await runLogEgress(batch, async (admitted) => {
          admittedCount = admitted.length
          const nextBody =
            admitted.length === batch.length
              ? body
              : JSON.stringify(structuredLogEntriesToOtlpLogs(admitted, this.options.resource))
          if (!hasNoLeakingPiiInOtlp(JSON.parse(nextBody))) {
            privacyRejected = true
            return undefined
          }
          sent = true
          return this.fetchImpl(this.options.endpoint, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: nextBody,
            signal: controller?.signal,
          })
        })
        if (batchEpoch !== this.discardEpoch) return
        if (!response) {
          // Nothing went out. Either the policy kept the batch on the device
          // (withheld — by design, not a loss) or the subset it admitted
          // failed the privacy gate once re-serialized (a rejection). Both
          // used to return here uncounted, which read as a healthy delivery.
          if (privacyRejected) {
            this.recordWithheld(batch.length - admittedCount)
            this.recordDropped("entry-rejected", admittedCount)
            this.lastFailureAt = new Date().toISOString()
            this.lastError = "OTLP log payload rejected by privacy gate"
          } else {
            this.recordWithheld(sent ? batch.length - admittedCount : batch.length)
          }
          this.settleInFlight(batch.length, batchEpoch)
          return
        }
        const outcome = await readOtlpExportOutcome(response, "logs")
        if (batchEpoch !== this.discardEpoch) return
        if (outcome.kind === "accepted") {
          this.recordWithheld(batch.length - admittedCount)
          this.settleInFlight(batch.length, batchEpoch)
          this.lastSuccessAt = new Date().toISOString()
          this.lastError = undefined
          return
        }
        if (outcome.kind === "partial") {
          this.recordWithheld(batch.length - admittedCount)
          this.settleInFlight(batch.length, batchEpoch)
          this.recordPartialRejection(admittedCount, outcome.rejected, outcome.message)
          return
        }
        if (outcome.kind === "permanent") {
          this.permanentFailures += 1
          lastError = new Error(
            outcome.message
              ? `OTLP Logs rejected with ${outcome.status}: ${outcome.message}`
              : `OTLP Logs rejected with ${outcome.status}`
          )
          break
        }
        this.transientFailures += 1
        retryAfter = outcome.retryAfter
        lastError = new Error(`OTLP Logs rejected with ${outcome.status}`)
      } catch (error) {
        if (batchEpoch !== this.discardEpoch) return
        this.transientFailures += 1
        lastError = error instanceof Error ? error : new Error(String(error))
      } finally {
        if (timeout) clearTimeout(timeout)
        if (controller) this.activeControllers.delete(controller)
      }
      if (attempt < this.options.maxRetries) {
        this.retryCount += 1
        await abortableSleep(
          this.sleepImpl,
          retryDelayMs(retryAfter, attempt, this.options.retryBaseMs, this.randomImpl),
          this.discardSignal?.signal
        )
      }
    }

    if (batchEpoch !== this.discardEpoch) return
    // Only what the policy admitted was attempted; the rest never left.
    this.recordWithheld(batch.length - admittedCount)
    this.recordDropped("ship-failed", admittedCount)
    this.settleInFlight(batch.length, batchEpoch)
    this.lastFailureAt = new Date().toISOString()
    this.lastError = lastError?.message ?? "OTLP Logs export failed"
  }

  /**
   * `count` entries of the current batch reached an outcome. A split batch
   * settles chunk by chunk, so a discard counts as `destination-changed` only
   * what was still unsettled — not a chunk the old receiver already accepted.
   */
  private settleInFlight(count: number, batchEpoch: number): void {
    if (batchEpoch !== this.discardEpoch) return
    this.inFlightCount = Math.max(0, this.inFlightCount - count)
  }

  private recordWithheld(count: number): void {
    if (Number.isFinite(count) && count > 0) this.withheldEntries += count
  }

  /** See `OtlpHttpTransport.recordPartialRejection`; never retried. */
  private recordPartialRejection(sent: number, rejected: number, message: string): void {
    const now = new Date().toISOString()
    const dropped = Math.min(sent, rejected)
    this.recordDropped("partially-rejected", dropped)
    this.permanentFailures += 1
    if (dropped < sent) this.lastSuccessAt = now
    this.lastFailureAt = now
    this.lastError = message
      ? `OTLP Logs receiver rejected ${dropped} of ${sent} records: ${message}`
      : `OTLP Logs receiver rejected ${dropped} of ${sent} records`
  }

  private recordDropped(reason: LogDropReason, count: number): void {
    if (!Number.isFinite(count) || count <= 0) return
    this.droppedEntries += count
    recordDrop(this.droppedByReason, reason, count)
  }

  private startFlushTimer(): void {
    if (this.flushTimer) clearInterval(this.flushTimer)
    this.flushTimer =
      this.options.flushInterval > 0
        ? setInterval(() => void this.flush(), this.options.flushInterval)
        : null
  }
}

function newAbortController(): AbortController | null {
  return typeof AbortController !== "undefined" ? new AbortController() : null
}

function isSyntheticAgentTrace(entry: StructuredLogEntry): boolean {
  return entry.data?.kind === AGENT_TRACE_SPAN_KIND
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback
}

function nonNegative(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback
}

export function createOtlpLogTransport(options: OtlpLogTransportOptions): OtlpLogTransport {
  return new OtlpLogTransport(options)
}
