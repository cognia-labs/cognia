import { runLogEgress, stripLogEgressSources } from "../context"
/**
 * Remote Transport
 * Ships logs to remote endpoints with batching, durable retry queue, and health telemetry.
 */

import type {
  StructuredLogEntry,
  Transport,
  TransportDiagnosticEvent,
  TransportHealthSnapshot,
  LogLevel,
} from "../types"
import { recordDrop, type LogDropReason } from "../types/transport"
import { createRemoteRetryQueueStore, type RemoteRetryQueueStore } from "./remote-retry-queue-store"

/**
 * Remote transport options
 */
export interface RemoteTransportOptions {
  /** Remote endpoint URL */
  endpoint: string
  /** Batch size before sending */
  batchSize?: number
  /** Flush interval in milliseconds */
  flushInterval?: number
  /** Maximum retry attempts */
  maxRetries?: number
  /** Retry delay in milliseconds */
  retryDelay?: number
  /** Request timeout in milliseconds */
  timeout?: number
  /** Transform entries before sending */
  transform?: (entries: StructuredLogEntry[]) => unknown
  /** Dominating privacy gate applied to the final serialized request body. */
  privacyPredicate: (serializedBody: string) => boolean
  /** Durable retry queue max entries */
  maxQueueEntries?: number
  /** Durable retry queue max serialized bytes */
  maxQueueBytes?: number
  /** Diagnostics emission cooldown for identical codes */
  diagnosticRateLimitMs?: number
  /** Optional diagnostic event emitter */
  diagnosticEmitter?: (event: TransportDiagnosticEvent) => void
  /** Optional custom queue store (primarily for testing) */
  queueStore?: RemoteRetryQueueStore
  /** Platform-owned sender (Rust Host on Tauri, credentialless Collector on web/mobile). */
  fetchImpl?: typeof fetch
}

const DEFAULT_OPTIONS: Omit<
  Required<
    Pick<
      RemoteTransportOptions,
      | "batchSize"
      | "flushInterval"
      | "maxRetries"
      | "retryDelay"
      | "timeout"
      | "maxQueueEntries"
      | "maxQueueBytes"
      | "diagnosticRateLimitMs"
    >
  >,
  never
> = {
  batchSize: 50,
  flushInterval: 5000,
  maxRetries: 3,
  retryDelay: 1000,
  timeout: 10000,
  maxQueueEntries: 5000,
  maxQueueBytes: 10 * 1024 * 1024,
  diagnosticRateLimitMs: 2000,
}

/**
 * Remote transport implementation
 */
export class RemoteTransport implements Transport {
  name = "remote"
  private readonly options: RemoteTransportOptions & typeof DEFAULT_OPTIONS
  private readonly queueStore: RemoteRetryQueueStore
  private readonly fetchImpl: typeof fetch
  private readonly diagnosticCooldown = new Map<string, number>()
  private readonly ready: Promise<void>

  private buffer: StructuredLogEntry[] = []
  private flushTimer: ReturnType<typeof setInterval> | null = null
  // Node 26 ships a global `navigator` WITHOUT `onLine`; the old
  // `typeof navigator === "undefined"` check therefore yielded `undefined` and
  // the transport started up permanently "offline" in CLI/sidecar/headless runs.
  private isOnline = typeof navigator?.onLine === "boolean" ? navigator.onLine : true
  private handleOnline: (() => void) | null = null
  private handleOffline: (() => void) | null = null
  private health: TransportHealthSnapshot = {
    transport: "remote",
    status: this.isOnline ? "healthy" : "offline",
    queueDepth: 0,
    retryCount: 0,
    droppedEntries: 0,
    droppedByReason: {},
    withheldEntries: 0,
    updatedAt: new Date().toISOString(),
  }
  private hasPendingRecovery = false
  /**
   * Set by {@link discardPending}. The transport's endpoint is fixed for its
   * lifetime, so a withdrawn consent or a replaced destination retires it:
   * nothing it holds may leave afterwards, not even through `close()`.
   */
  private retired = false
  /** Bumped by a discard; an in-flight send or retry wait checks it. */
  private discardEpoch = 0
  private discardSignal = new AbortController()
  private readonly activeControllers = new Set<AbortController>()
  /** The endpoint this transport was built for; fixed for its lifetime. */
  get endpoint(): string {
    return this.options.endpoint
  }

  /** A withdrawal's queue clear still running; `close()` waits for it. */
  private pendingQueueClear: Promise<void> | null = null

  constructor(options: RemoteTransportOptions) {
    this.options = {
      ...DEFAULT_OPTIONS,
      ...options,
    }

    this.queueStore =
      options.queueStore ||
      createRemoteRetryQueueStore({
        maxEntries: this.options.maxQueueEntries,
        maxBytes: this.options.maxQueueBytes,
      })
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))

    this.queueStore.updateLimits({
      maxEntries: this.options.maxQueueEntries,
      maxBytes: this.options.maxQueueBytes,
    })

    this.ready = this.initialize()
    this.startFlushTimer()
    this.setupOnlineListener()
  }

  /**
   * Setup online/offline listener
   */
  private setupOnlineListener(): void {
    if (typeof window === "undefined") {
      return
    }

    this.handleOnline = () => {
      this.isOnline = true
      this.updateHealth()
      void this.flushRetryQueue()
    }

    this.handleOffline = () => {
      this.isOnline = false
      this.updateHealth()
      this.emitDiagnostic(
        "logger.remote.offline",
        "Remote transport is offline; new batches will be queued for retry.",
        "warn"
      )
    }

    window.addEventListener("online", this.handleOnline)
    window.addEventListener("offline", this.handleOffline)
  }

  /**
   * Start flush timer
   */
  private startFlushTimer(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer)
    }
    this.flushTimer = setInterval(() => {
      void this.flush()
    }, this.options.flushInterval)
  }

  private async initialize(): Promise<void> {
    try {
      const stats = await this.queueStore.getStats()
      this.updateHealth({
        queueDepth: stats.entryCount,
      })
      if (stats.entryCount > 0) {
        this.hasPendingRecovery = true
      }
      if (this.isOnline && stats.entryCount > 0) {
        await this.flushRetryQueue()
      }
    } catch (error) {
      this.emitDiagnostic(
        "logger.remote.queue_init_failed",
        "Failed to initialize remote retry queue.",
        "warn",
        {
          error: String(error),
        }
      )
    }
  }

  private updateHealth(partial?: Partial<TransportHealthSnapshot>): void {
    const next: TransportHealthSnapshot = {
      ...this.health,
      ...(partial || {}),
      status: this.resolveStatus(partial),
      updatedAt: new Date().toISOString(),
    }
    this.health = next
  }

  private resolveStatus(
    partial?: Partial<TransportHealthSnapshot>
  ): TransportHealthSnapshot["status"] {
    const queueDepth = partial?.queueDepth ?? this.health.queueDepth
    const retryCount = partial?.retryCount ?? this.health.retryCount
    if (!this.isOnline) {
      return "offline"
    }
    if (queueDepth > 0 || retryCount > 0) {
      return "degraded"
    }
    return "healthy"
  }

  private shouldEmitDiagnostic(code: string): boolean {
    const now = Date.now()
    const cooldown = Math.max(250, this.options.diagnosticRateLimitMs)
    const last = this.diagnosticCooldown.get(code)
    if (typeof last === "number" && now - last < cooldown) {
      return false
    }
    this.diagnosticCooldown.set(code, now)
    if (this.diagnosticCooldown.size > 200) {
      for (const [key, ts] of this.diagnosticCooldown.entries()) {
        if (now - ts > 5 * 60_000) {
          this.diagnosticCooldown.delete(key)
        }
      }
    }
    return true
  }

  private emitDiagnostic(
    code: string,
    message: string,
    level: LogLevel = "warn",
    data?: Record<string, unknown>
  ): void {
    if (!this.shouldEmitDiagnostic(code)) {
      return
    }

    this.options.diagnosticEmitter?.({
      code,
      message,
      level,
      data,
      sourceTransport: this.name,
    })
  }

  /**
   * Log entry to buffer
   */
  log(entry: StructuredLogEntry): void {
    if (this.retired) {
      this.recordDropped("shutdown-discarded", 1)
      return
    }
    this.buffer.push(entry)

    if (this.buffer.length >= this.options.batchSize) {
      void this.flush()
    }
  }

  /**
   * Flush buffer to remote
   */
  async flush(): Promise<void> {
    await this.ready
    if (this.retired) return

    await this.flushRetryQueue()

    if (this.buffer.length === 0) {
      return
    }

    const entries = [...this.buffer]
    this.buffer = []
    await this.send(entries, 0, { alreadyPersisted: false })
  }

  /**
   * Send entries to remote with retry
   */
  private async send(
    entries: StructuredLogEntry[],
    attempt = 0,
    options: { alreadyPersisted: boolean },
    epoch = this.discardEpoch
  ): Promise<boolean> {
    if (!entries.length) {
      return true
    }
    // Abandoned by a discard, which already accounted for these entries.
    if (this.retired || epoch !== this.discardEpoch) return true

    if (!this.isOnline) {
      if (!options.alreadyPersisted) {
        await this.enqueueForRetry(entries, "offline")
      }
      return false
    }

    try {
      // What the egress policy let through. The rest stays on the device on
      // purpose: counted as withheld, never as a drop and never as delivered.
      let admittedCount = entries.length
      let policySent = false
      const response = await runLogEgress(entries, async (admitted) => {
        policySent = true
        admittedCount = admitted.length
        const serializedBody = this.serializeSafely(stripLogEgressSources(admitted))
        if (serializedBody === null) return undefined
        const controller = new AbortController()
        this.activeControllers.add(controller)
        const timeoutId = setTimeout(() => controller.abort(), this.options.timeout)
        try {
          return await this.fetchImpl(this.options.endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: serializedBody,
            signal: controller.signal,
          })
        } finally {
          clearTimeout(timeoutId)
          this.activeControllers.delete(controller)
        }
      })
      if (epoch !== this.discardEpoch) return true
      if (!response) {
        // Either the policy withheld everything, or the admitted entries all
        // failed the privacy gate (`serializeSafely` counted those).
        this.recordWithheld(policySent ? entries.length - admittedCount : entries.length)
        return true
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`)
      }

      this.recordWithheld(entries.length - admittedCount)
      this.onSendSuccess()
      return true
    } catch (error) {
      if (epoch !== this.discardEpoch) return true
      const maxRetries = this.options.maxRetries

      if (attempt < maxRetries) {
        const delay = this.options.retryDelay * Math.pow(2, attempt)
        await waitUnlessAborted(delay, this.discardSignal.signal)
        return this.send(entries, attempt + 1, options, epoch)
      }

      this.onSendFailure(error)
      if (!options.alreadyPersisted) {
        await this.enqueueForRetry(entries, "send-failed", error)
      }
      return false
    }
  }

  private onSendSuccess(): void {
    this.updateHealth({
      lastSuccessAt: new Date().toISOString(),
      lastError: undefined,
    })
  }

  /**
   * Serialize `entries` for the wire, or `null` when nothing survives the gate.
   *
   * The whole batch is checked first, which is one pass and the only cost while
   * nothing is leaking. Only when that fails is the offender worth isolating:
   * a single log line carrying an email address must not take up to `batchSize`
   * unrelated, PII-free entries down with it — and the batch is then permanently
   * deleted from the durable queue, so those entries would be gone for good.
   * `OtlpLogTransport` keeps the clean entries the same way.
   */
  private serializeSafely(entries: StructuredLogEntry[]): string | null {
    const serialize = (rows: StructuredLogEntry[]): string =>
      JSON.stringify(this.options.transform ? this.options.transform(rows) : rows)
    const isSafe = (candidate: string): boolean => {
      try {
        return this.options.privacyPredicate(candidate)
      } catch {
        // A broken gate must fail closed.
        return false
      }
    }

    const whole = serialize(entries)
    if (isSafe(whole)) return whole
    if (entries.length === 1) {
      this.onPrivacyRejected(1)
      return null
    }

    const safeEntries = entries.filter((entry) => isSafe(serialize([entry])))
    const rejected = entries.length - safeEntries.length
    if (rejected > 0) this.onPrivacyRejected(rejected)
    if (safeEntries.length === 0) return null

    // A pattern that only appears once the survivors are joined back together
    // still has to fail closed.
    const remainder = serialize(safeEntries)
    if (isSafe(remainder)) return remainder
    this.onPrivacyRejected(safeEntries.length)
    return null
  }

  /** The only way this transport loses entries, so total and reasons agree. */
  private recordDropped(reason: LogDropReason, count: number): void {
    if (!Number.isFinite(count) || count <= 0) return
    const droppedByReason = { ...(this.health.droppedByReason ?? {}) }
    recordDrop(droppedByReason, reason, count)
    this.updateHealth({
      droppedEntries: this.health.droppedEntries + count,
      droppedByReason,
    })
  }

  private recordWithheld(count: number): void {
    if (!Number.isFinite(count) || count <= 0) return
    this.updateHealth({ withheldEntries: (this.health.withheldEntries ?? 0) + count })
  }

  private onPrivacyRejected(entryCount: number): void {
    this.recordDropped("entry-rejected", entryCount)
    this.updateHealth({
      lastFailureAt: new Date().toISOString(),
      lastError: "Remote log payload rejected by privacy gate",
    })
    this.emitDiagnostic(
      "logger.remote.privacy_rejected",
      "Rejected remote logs at the outbound privacy gate.",
      "warn",
      { droppedEntries: entryCount }
    )
  }

  private onSendFailure(error: unknown): void {
    this.updateHealth({
      retryCount: this.health.retryCount + 1,
      lastFailureAt: new Date().toISOString(),
      lastError: String(error),
    })

    this.hasPendingRecovery = true
    this.emitDiagnostic(
      "logger.remote.send_failed",
      "Failed to send remote logs after retries.",
      "error",
      {
        error: String(error),
        retryCount: this.health.retryCount,
        queueDepth: this.health.queueDepth,
      }
    )
  }

  private async enqueueForRetry(
    entries: StructuredLogEntry[],
    reason: "offline" | "send-failed",
    error?: unknown
  ): Promise<void> {
    try {
      const result = await this.queueStore.enqueueBatch(entries, this.options.endpoint)
      this.updateHealth({
        queueDepth: result.stats.entryCount,
      })

      this.hasPendingRecovery = true

      if (result.droppedEntries > 0) {
        this.recordDropped("overflow-evicted", result.droppedEntries)

        this.emitDiagnostic(
          "logger.remote.queue_overflow",
          "Dropped queued remote logs due to retry queue capacity limits.",
          "warn",
          {
            droppedEntries: result.droppedEntries,
            droppedBatches: result.droppedBatches,
            maxQueueEntries: this.options.maxQueueEntries,
            maxQueueBytes: this.options.maxQueueBytes,
          }
        )
      }

      if (reason === "offline") {
        this.emitDiagnostic(
          "logger.remote.queued_offline",
          "Queued remote logs while offline.",
          "info",
          {
            queuedEntries: entries.length,
            queueDepth: result.stats.entryCount,
          }
        )
      } else {
        this.emitDiagnostic(
          "logger.remote.queued_after_failure",
          "Queued remote logs after send failures.",
          "warn",
          {
            queuedEntries: entries.length,
            queueDepth: result.stats.entryCount,
            error: String(error),
          }
        )
      }
    } catch (queueError) {
      this.emitDiagnostic(
        "logger.remote.queue_write_failed",
        "Failed to persist remote retry batch.",
        "error",
        {
          reason,
          error: String(queueError),
        }
      )
    }
  }

  /**
   * Flush retry queue when back online
   */
  private async flushRetryQueue(): Promise<void> {
    if (!this.isOnline || this.retired) {
      return
    }

    const batches = await this.queueStore.listBatches()
    if (!batches.length) {
      this.updateHealth({ queueDepth: 0 })
      return
    }

    for (const batch of batches) {
      if (this.retired) return
      // The queue outlives the transport (it is on disk), so a transport built
      // for a new endpoint finds the old endpoint's batches. Delivering them
      // here would hand one receiver's logs to another: they are abandoned as
      // `destination-changed` instead (the OTLP queues' rule, audit A03/A07).
      if (batch.destination !== this.options.endpoint) {
        await this.queueStore.deleteBatch(batch.id)
        this.recordDropped("destination-changed", batch.entries.length)
        const stats = await this.queueStore.getStats()
        this.updateHealth({ queueDepth: stats.entryCount })
        this.emitDiagnostic(
          "logger.remote.queue_destination_changed",
          "Discarded queued remote logs collected for a different endpoint.",
          "warn",
          { droppedEntries: batch.entries.length }
        )
        continue
      }
      const success = await this.send(batch.entries, 0, { alreadyPersisted: true })
      // A discard during the send owns this batch now: consent withdrawal
      // clears the queue and counts it, a destination change leaves it for
      // the next transport to abandon. Deleting it here would lose it silently.
      if (this.retired) return
      if (!success) {
        const stats = await this.queueStore.getStats()
        this.updateHealth({ queueDepth: stats.entryCount })
        return
      }

      await this.queueStore.deleteBatch(batch.id)
      const stats = await this.queueStore.getStats()
      this.updateHealth({ queueDepth: stats.entryCount })
    }

    if (this.hasPendingRecovery) {
      this.hasPendingRecovery = false
      this.updateHealth({ retryCount: 0 })
      this.emitDiagnostic(
        "logger.remote.recovered",
        "Remote transport recovered and drained queued logs.",
        "info",
        {
          queueDepth: this.health.queueDepth,
        }
      )
    }
  }

  /**
   * Get pending count
   */
  getPendingCount(): number {
    return this.buffer.length + this.health.queueDepth
  }

  getHealth(): TransportHealthSnapshot {
    return {
      ...this.health,
      droppedByReason: { ...(this.health.droppedByReason ?? {}) },
      updatedAt: new Date().toISOString(),
    }
  }

  /**
   * Stop sending for good. `close()` alone flushes, which after a withdrawn
   * consent is exactly the send the user just refused.
   *
   * - Consent withdrawn (`shutdown-discarded`, the default): the buffer and the
   *   persisted retry queue are both dropped, so nothing collected under the
   *   old consent leaves later — not on close, not on the next launch.
   * - Destination replaced (`destination-changed`): the buffer is dropped; the
   *   persisted batches stay for the next transport, which abandons every one
   *   not collected for its own endpoint when it drains.
   *
   * The request on the wire is aborted and a pending retry wait ends at once.
   */
  async discardPending(
    reason: Extract<
      LogDropReason,
      "shutdown-discarded" | "destination-changed"
    > = "shutdown-discarded"
  ): Promise<void> {
    this.retired = true
    this.discardEpoch += 1
    this.discardSignal.abort()
    this.discardSignal = new AbortController()
    for (const controller of this.activeControllers) controller.abort()
    this.activeControllers.clear()
    const buffered = this.buffer.length
    this.buffer = []
    this.recordDropped(reason, buffered)
    if (reason !== "shutdown-discarded") return
    const clearing = this.clearPersistedQueue(reason)
    this.pendingQueueClear = clearing
    await clearing
  }

  /**
   * The withdrawal's persisted half. `close()` waits for it: the registry
   * closes a removed transport right after discarding it, and closing the
   * store first made the clear fail, leaving the queue for the next transport.
   */
  private async clearPersistedQueue(
    reason: Extract<LogDropReason, "shutdown-discarded">
  ): Promise<void> {
    try {
      await this.ready
      const stats = await this.queueStore.getStats()
      await this.queueStore.clear()
      this.recordDropped(reason, stats.entryCount)
      this.updateHealth({ queueDepth: 0 })
    } catch (error) {
      this.emitDiagnostic(
        "logger.remote.queue_clear_failed",
        "Failed to clear the remote retry queue after consent was withdrawn.",
        "error",
        { error: String(error) }
      )
    }
  }

  /**
   * Close transport
   */
  async close(): Promise<void> {
    await this.flush()

    if (this.flushTimer) {
      clearInterval(this.flushTimer)
      this.flushTimer = null
    }

    if (typeof window !== "undefined") {
      if (this.handleOnline) {
        window.removeEventListener("online", this.handleOnline)
      }
      if (this.handleOffline) {
        window.removeEventListener("offline", this.handleOffline)
      }
    }

    if (this.pendingQueueClear) await this.pendingQueueClear
    await this.queueStore.close()
  }
}

/** Sleep `ms`, or less when `signal` aborts (a discard ends a retry wait). */
function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener("abort", done, { once: true })
  })
}

/**
 * Create remote transport
 */
export function createRemoteTransport(options: RemoteTransportOptions): RemoteTransport {
  return new RemoteTransport(options)
}

/**
 * Sentry-compatible transform
 */
export function sentryTransform(entries: StructuredLogEntry[]): unknown {
  return entries.map((entry) => ({
    level: entry.level === "fatal" ? "fatal" : entry.level,
    message: entry.message,
    timestamp: entry.timestamp,
    extra: {
      module: entry.module,
      traceId: entry.traceId,
      sessionId: entry.sessionId,
      ...entry.data,
    },
    tags: {
      module: entry.module,
      ...(entry.tags?.reduce((acc, tag) => ({ ...acc, [tag]: true }), {}) || {}),
    },
  }))
}

/**
 * Loggly-compatible transform
 */
export function logglyTransform(entries: StructuredLogEntry[]): unknown {
  return entries.map((entry) => ({
    level: entry.level,
    message: entry.message,
    timestamp: entry.timestamp,
    tag: entry.module,
    traceId: entry.traceId,
    sessionId: entry.sessionId,
    data: entry.data,
  }))
}
