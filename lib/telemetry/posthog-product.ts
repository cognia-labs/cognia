/**
 * PostHog product-analytics sink for behavior events (ADR-0074 / ADR-0102).
 *
 * The events this module ships are *manual captures* — no autocapture, no
 * pageviews, no session recording, no person profiles, no feature flags. That
 * is exactly PostHog's documented batch capture API, so this talks to
 * `POST {host}/batch/` directly instead of embedding `posthog-js`.
 *
 * The direct-HTTP shape is not an optimisation, it is a correctness
 * requirement: in the Tauri shell the renderer's CSP (`connect-src` in
 * `src-tauri/tauri.conf.json`) only allows `'self'`, the IPC origin and two
 * pinned hosts, so any SDK that opens its own XHR/fetch to PostHog is silently
 * blocked. Every outbound HTTP request in this app goes through Rust, and so does this
 * one — `bootstrap.ts` injects `postJson` accordingly (Rust `reqwest` on
 * desktop, `fetch` on web/mobile).
 *
 * Wire format mirrors `@posthog/core`'s stateless batch sender:
 *   { api_key, sent_at, batch: [{ event, distinct_id, timestamp, uuid, properties }] }
 */

import type {
  BehaviorEventDeliveryOptions,
  BehaviorEventEnvelope,
  BehaviorEventExporter,
} from "@/lib/telemetry/events/track-event"
import type { BehaviorTelemetryCategory } from "@/lib/telemetry/events/settings"
import type { TransportHealthSnapshot } from "@/types/logging"
import { hasNoLeakingPii } from "@cognia/redact"
import { recordDrop, type LogDropCounts, type LogDropReason } from "@cognia/logging/types/transport"

export interface PostHogDestination {
  enabled: boolean
  host: string
  projectToken: string
}

/** Injected transport. Rejects when the destination did not accept the batch. */
export type PostHogPostJson = (url: string, body: string, signal?: AbortSignal) => Promise<void>

export interface BuildPostHogProductExportersOptions {
  installationId: string
  appVersion: string
  runtime: string
  managed: PostHogDestination
  byo: PostHogDestination
  postJson?: PostHogPostJson
  /**
   * Gate the destination on `destinations.remote` instead of its own switch.
   *
   * The renderer has a per-destination consent toggle in Settings, so its
   * PostHog exporters carry their own permission and this stays off. A host
   * with no such UI — the headless Node backend, configured entirely from env — has
   * only the account-wide remote-destination consent to honour, and must not
   * treat an operator's env var as the user's permission to send off-device.
   */
  requiresRemoteConsent?: boolean
  /** Events buffered before an eager flush. */
  batchSize?: number
  /** Idle delay before a partial batch is flushed. `0` flushes synchronously. */
  flushIntervalMs?: number
  /** Hard cap on the pending queue; the oldest events are dropped past it. */
  maxQueuedEvents?: number
  /** Hard UTF-8 byte limit for one serialized `/batch/` request. */
  maxBatchBytes?: number
  /** Retries after the initial request for network, 408, 429, and 5xx failures. */
  maxRetries?: number
  /** Base delay for exponential retry backoff. */
  retryBaseMs?: number
  /** Per-attempt request deadline in milliseconds (`0` disables timeout). */
  requestTimeoutMs?: number
  /** Test seam for retry timing. */
  sleepImpl?: (ms: number) => Promise<void>
}

const DEFAULT_BATCH_SIZE = 20
const DEFAULT_FLUSH_INTERVAL_MS = 2_000
const DEFAULT_MAX_QUEUED_EVENTS = 200
const DEFAULT_MAX_BATCH_BYTES = 19 * 1024 * 1024
const DEFAULT_MAX_RETRIES = 3
const DEFAULT_RETRY_BASE_MS = 500
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000

/**
 * Attribute names that could denote user-authored payload. A backstop under the
 * reviewed catalog, mirroring the sidecar's span-attribute gate.
 */
const CONTENT_ATTRIBUTE_PATTERN =
  /(?:prompt|completion|content|system|schema|argument|result|input|output|message|exception|stack|error|body|file|path|url|referrer)/i

/**
 * …but a name ending in one of these denotes a classifier or a measure, never
 * the payload itself. Without this carve-out the substring match above silently
 * ate `errorType`, `errorCode` and `resultCount` — so `chat.turn.failed` and
 * `workflow.run.failed` reached PostHog carrying no failure reason at all,
 * which is the one thing those events exist to report.
 */
const CLASSIFIER_SUFFIX_PATTERN = /(?:type|code|count|length|id|ms|tokens|bytes)$/i

export function isContentAttributeName(key: string): boolean {
  return CONTENT_ATTRIBUTE_PATTERN.test(key) && !CLASSIFIER_SUFFIX_PATTERN.test(key)
}

interface PostHogWireEvent {
  event: string
  distinct_id: string
  timestamp: string
  uuid: string
  properties: Record<string, unknown>
}

interface QueuedEvent {
  category: BehaviorTelemetryCategory
  signal?: AbortSignal
  wire: PostHogWireEvent
  resolve: () => void
  reject: (error: Error) => void
}

export function normalizePostHogOrigin(host: string): string | null {
  try {
    const url = new URL(host)
    if (url.protocol !== "https:" && url.protocol !== "http:") return null
    if (url.username || url.password) return null
    return url.origin
  } catch {
    return null
  }
}

const POSTHOG_PUBLIC_PROJECT_TOKEN_RE = /^phc_[A-Za-z0-9_-]+$/

export function isValidPostHogProject(host: string, projectToken: string): boolean {
  const token = projectToken.trim()
  return normalizePostHogOrigin(host) !== null && POSTHOG_PUBLIC_PROJECT_TOKEN_RE.test(token)
}

function isValidPostHogDistinctId(value: string): boolean {
  return value.trim().length > 0 && value.length <= 200 && hasNoLeakingPii(value)
}

function isValidDestination(destination: PostHogDestination): boolean {
  return destination.enabled && isValidPostHogProject(destination.host, destination.projectToken)
}

/** PostHog's batch capture endpoint for a host. Empty when the host is unusable. */
export function postHogCaptureEndpoint(host: string): string {
  const origin = normalizePostHogOrigin(host)
  return origin ? `${origin}/batch/` : ""
}

function randomEventId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 14)}`
}

/**
 * Project one behavior envelope onto PostHog properties.
 *
 * Everything the app contributes is namespaced `cognia.*`; the `$`-prefixed
 * keys are PostHog's own ingestion controls. `$process_person_profile: false`
 * keeps the install anonymous (no person row), `$geoip_disable: true` is the
 * documented way to stop server-side IP enrichment.
 */
const RESERVED_POSTHOG_ENVELOPE_KEYS = new Set([
  "schema_version",
  "category",
  "runtime",
  "app_version",
  "identity_scope",
  "sample_rate",
])

export function buildPostHogEventProperties(
  event: BehaviorEventEnvelope,
  options: Pick<BuildPostHogProductExportersOptions, "appVersion" | "runtime">
): Record<string, unknown> {
  const sampleRate =
    typeof event.sampleRate === "number" &&
    Number.isFinite(event.sampleRate) &&
    event.sampleRate >= 0 &&
    event.sampleRate <= 1
      ? event.sampleRate
      : 1
  const properties: Record<string, unknown> = {
    "cognia.schema_version": 1,
    "cognia.category": event.category,
    "cognia.runtime": options.runtime,
    "cognia.app_version": options.appVersion,
    // PostHog `distinct_id` is an anonymous per-installation identifier
    // (ADR-0074), never a cross-device person/account id. Carry both the
    // identity scope and effective sample rate so dashboards do not conflate
    // installations with users or ignore sampling differences across sinks.
    "cognia.identity_scope": "installation",
    "cognia.sample_rate": sampleRate,
    $lib: "cognia",
    $lib_version: options.appVersion,
    $process_person_profile: false,
    $geoip_disable: true,
  }
  for (const [key, value] of Object.entries(event.attributes)) {
    if (isContentAttributeName(key)) continue
    // Never let an event attribute (e.g. `agent.execution.resolved.runtime`)
    // overwrite reserved shell/envelope metadata such as `cognia.runtime`.
    const targetKey = RESERVED_POSTHOG_ENVELOPE_KEYS.has(key)
      ? `cognia.event_${key}`
      : `cognia.${key}`
    properties[targetKey] = value
  }
  return properties
}

class PostHogBatchExporter implements BehaviorEventExporter {
  readonly id: string
  readonly requiresRemoteConsent: boolean
  private readonly endpoint: string
  private readonly projectToken: string
  private readonly options: Required<
    Pick<
      BuildPostHogProductExportersOptions,
      | "installationId"
      | "appVersion"
      | "runtime"
      | "batchSize"
      | "flushIntervalMs"
      | "maxBatchBytes"
    >
  > & { maxQueuedEvents: number; maxRetries: number; retryBaseMs: number; requestTimeoutMs: number }
  private readonly postJson: PostHogPostJson
  private readonly sleepImpl: (ms: number) => Promise<void>
  private queue: QueuedEvent[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private closed = false
  private discardEpoch = 0
  private flushChain: Promise<void> = Promise.resolve()
  private inFlightCount = 0
  private lastSuccessAt: string | undefined
  private lastFailureAt: string | undefined
  private lastError: string | undefined
  private droppedEntries = 0
  /** The same losses, attributed — see `LOG_DROP_REASONS`. */
  private droppedByReason: LogDropCounts = {}

  /**
   * The ONLY way this transport loses an entry. Keeping the total and the
   * per-reason breakdown in one place is what makes them agree — two
   * separate `+=` sites is how they drift.
   */
  private recordDropped(reason: LogDropReason, count: number): void {
    if (!Number.isFinite(count) || count <= 0) return
    this.droppedEntries += count
    recordDrop(this.droppedByReason, reason, count)
  }

  private retryCount = 0
  private discardReason = new Error("PostHog consent was withdrawn")
  private readonly categoryDiscardEpochs = new Map<BehaviorTelemetryCategory, number>()
  private readonly categoryDiscardReasons = new Map<BehaviorTelemetryCategory, Error>()
  private readonly activeControllers = new Map<AbortController, BehaviorTelemetryCategory>()
  private readonly flushOnPageHide: (() => void) | null

  constructor(
    id: "managed" | "byo",
    destination: PostHogDestination,
    options: BuildPostHogProductExportersOptions
  ) {
    this.id = `posthog-${id}`
    this.requiresRemoteConsent = options.requiresRemoteConsent === true
    this.endpoint = postHogCaptureEndpoint(destination.host)
    this.projectToken = destination.projectToken.trim()
    this.options = {
      installationId: options.installationId,
      appVersion: options.appVersion,
      runtime: options.runtime,
      batchSize: options.batchSize ?? DEFAULT_BATCH_SIZE,
      flushIntervalMs: options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS,
      maxQueuedEvents: options.maxQueuedEvents ?? DEFAULT_MAX_QUEUED_EVENTS,
      maxBatchBytes: options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES,
      maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
      retryBaseMs: options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS,
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    }
    this.postJson =
      options.postJson ??
      (async (url, body, signal) => {
        const response = await globalThis.fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          keepalive: true,
          signal,
        })
        if (!response.ok) {
          throw new Error(`PostHog capture failed with ${response.status}`)
        }
      })
    this.sleepImpl =
      options.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    // Without this the last events of a session die in the buffer. `keepalive`
    // on the web fetch lets the request outlive the document; on desktop the
    // Rust transport is already out-of-process.
    // `typeof window` is not the test: the headless Node backend shims `window` onto
    // the bare Node global (lib/headless/node-indexeddb.ts), which has no
    // `addEventListener`. Probe the method itself.
    const canListen = typeof window !== "undefined" && typeof window.addEventListener === "function"
    this.flushOnPageHide = canListen
      ? () => {
          void this.flush()
        }
      : null
    if (this.flushOnPageHide) window.addEventListener("pagehide", this.flushOnPageHide)
  }

  export(event: BehaviorEventEnvelope, options?: BehaviorEventDeliveryOptions): Promise<void> {
    const signal = options?.signal
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (this.closed) return Promise.reject(new Error("PostHog destination is closed"))
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.queue.indexOf(item)
        if (index < 0) return
        this.queue.splice(index, 1)
        this.recordDropped("shutdown-discarded", 1)
        item.reject(signal?.reason)
      }
      const cleanup = () => signal?.removeEventListener("abort", onAbort)
      const item: QueuedEvent = {
        category: event.category,
        signal,
        wire: {
          event: event.name,
          distinct_id: this.options.installationId,
          timestamp: new Date(event.at).toISOString(),
          uuid: randomEventId(),
          properties: buildPostHogEventProperties(event, this.options),
        },
        resolve: () => {
          cleanup()
          resolve()
        },
        reject: (error) => {
          cleanup()
          reject(error)
        },
      }
      this.queue.push(item)
      signal?.addEventListener("abort", onAbort, { once: true })
      while (this.queue.length > this.options.maxQueuedEvents) {
        const dropped = this.queue.shift()
        if (dropped) {
          this.recordDropped("overflow-evicted", 1)
          this.lastFailureAt = new Date().toISOString()
          this.lastError = "PostHog queue overflow"
          dropped.reject(new Error(this.lastError))
        }
      }
      if (
        options?.flushImmediately ||
        this.queue.length >= this.options.batchSize ||
        this.options.flushIntervalMs <= 0
      ) {
        void this.flush()
        return
      }
      this.timer ??= setTimeout(() => {
        this.timer = null
        void this.flush()
      }, this.options.flushIntervalMs)
    })
  }

  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const next = this.flushChain.then(() => this.flushQueuedBatches())
    this.flushChain = next.catch(() => {})
    return next
  }

  private async flushQueuedBatches(): Promise<void> {
    while (this.queue.length > 0) await this.flushNextBatch()
  }

  private categoryEpoch(category: BehaviorTelemetryCategory): number {
    return this.categoryDiscardEpochs.get(category) ?? 0
  }

  private discardReasonFor(
    batchEpoch: number,
    category: BehaviorTelemetryCategory,
    categoryEpoch: number
  ): Error | null {
    if (batchEpoch !== this.discardEpoch) return this.discardReason
    if (categoryEpoch !== this.categoryEpoch(category)) {
      return (
        this.categoryDiscardReasons.get(category) ??
        new Error(`PostHog ${category} category consent was withdrawn`)
      )
    }
    return null
  }

  private async flushNextBatch(): Promise<void> {
    // Never share a request with another cancellation scope or telemetry
    // category: revoking one metric or one category must not abort
    // unrelated authorized analytics events in the same queue.
    const signal = this.queue[0]?.signal
    const category = this.queue[0]?.category
    if (!category) return
    const boundary = this.queue.findIndex(
      (item) => item.signal !== signal || item.category !== category
    )
    const count = boundary < 0 ? this.options.batchSize : Math.min(boundary, this.options.batchSize)
    const batch = this.queue.splice(0, count)
    if (batch.length === 0) return
    this.inFlightCount = batch.length
    const batchEpoch = this.discardEpoch
    const batchCategoryEpoch = this.categoryEpoch(category)
    try {
      await this.deliverBatch(batch, batchEpoch, category, batchCategoryEpoch)
    } finally {
      if (batchEpoch === this.discardEpoch) this.inFlightCount = 0
    }
  }

  private async deliverBatch(
    batch: QueuedEvent[],
    batchEpoch: number,
    category: BehaviorTelemetryCategory,
    batchCategoryEpoch: number
  ): Promise<void> {
    const preDiscard = this.discardReasonFor(batchEpoch, category, batchCategoryEpoch)
    if (preDiscard) {
      this.rejectBatch(batch, preDiscard, batchEpoch, category, batchCategoryEpoch)
      return
    }
    const signal = batch[0]?.signal
    if (signal?.aborted) {
      const abortError =
        signal.reason instanceof Error
          ? signal.reason
          : new Error(String(signal.reason ?? "PostHog export aborted"))
      this.rejectBatch(batch, abortError, batchEpoch, category, batchCategoryEpoch)
      return
    }
    const sentAt = new Date().toISOString()
    const wireEvents = batch.map((item) => item.wire)
    const body = JSON.stringify({
      api_key: this.projectToken,
      sent_at: sentAt,
      batch: wireEvents,
    })
    if (utf8ByteLength(body) > this.options.maxBatchBytes) {
      if (batch.length > 1) {
        const midpoint = Math.ceil(batch.length / 2)
        await this.deliverBatch(batch.slice(0, midpoint), batchEpoch, category, batchCategoryEpoch)
        await this.deliverBatch(batch.slice(midpoint), batchEpoch, category, batchCategoryEpoch)
        return
      }
      this.rejectBatch(
        batch,
        new Error(`PostHog payload exceeds ${this.options.maxBatchBytes} byte limit`),
        batchEpoch,
        category,
        batchCategoryEpoch
      )
      return
    }
    // Scan the event payload without the validated public `phc_` project token
    // envelope (`api_key`), which otherwise trips the generic >=20-char secret
    // hint rule and blocks real PostHog project tokens. Event
    // properties, distinct_id, and names still pass through the full scanner.
    const scannablePayload = JSON.stringify({ sent_at: sentAt, batch: wireEvents })
    if (!hasNoLeakingPii(scannablePayload)) {
      this.rejectBatch(
        batch,
        new Error("PostHog payload rejected by privacy gate"),
        batchEpoch,
        category,
        batchCategoryEpoch
      )
      return
    }
    let failure: Error | null = null
    let shouldSplit = false
    for (let attempt = 0; attempt <= this.options.maxRetries; attempt++) {
      const revoked = this.discardReasonFor(batchEpoch, category, batchCategoryEpoch)
      if (revoked) {
        failure = revoked
        break
      }
      const controller = new AbortController()
      this.activeControllers.set(controller, category)
      const onAbort = () => controller.abort(signal?.reason)
      signal?.addEventListener("abort", onAbort, { once: true })
      if (signal?.aborted) onAbort()
      let timeoutId: ReturnType<typeof setTimeout> | null = null
      const clearAttemptTimeout = () => {
        if (timeoutId !== null) {
          clearTimeout(timeoutId)
          timeoutId = null
        }
      }
      if (this.options.requestTimeoutMs > 0) {
        const timeoutMs = this.options.requestTimeoutMs
        timeoutId = setTimeout(() => {
          timeoutId = null
          controller.abort(new Error(`PostHog capture timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      }
      try {
        if (controller.signal.aborted) throw controller.signal.reason
        await abortable(this.postJson(this.endpoint, body, controller.signal), controller.signal)
        clearAttemptTimeout()
        const postRevoked = this.discardReasonFor(batchEpoch, category, batchCategoryEpoch)
        if (postRevoked) {
          failure = postRevoked
          break
        }
        if (signal?.aborted) {
          failure = signal.reason
          break
        }
        this.lastSuccessAt = new Date().toISOString()
        this.lastError = undefined
        this.inFlightCount = Math.max(0, this.inFlightCount - batch.length)
        for (const item of batch) item.resolve()
        return
      } catch (error) {
        clearAttemptTimeout()
        failure = error instanceof Error ? error : new Error(String(error))
        const catchRevoked = this.discardReasonFor(batchEpoch, category, batchCategoryEpoch)
        if (catchRevoked) {
          failure = catchRevoked
          break
        }
        if (signal?.aborted) break
        if (postHogFailureStatus(failure) === 413 && batch.length > 1) {
          shouldSplit = true
          break
        }
        if (attempt >= this.options.maxRetries || !isRetryablePostHogFailure(failure)) {
          break
        }
        const backoffController = new AbortController()
        this.activeControllers.set(backoffController, category)
        const onBackoffAbort = () => backoffController.abort(signal?.reason)
        signal?.addEventListener("abort", onBackoffAbort, { once: true })
        if (signal?.aborted) onBackoffAbort()
        try {
          this.retryCount += 1
          await abortable(
            this.sleepImpl(Math.min(30_000, this.options.retryBaseMs * 2 ** attempt)),
            backoffController.signal
          )
        } catch (error) {
          failure =
            this.discardReasonFor(batchEpoch, category, batchCategoryEpoch) ??
            (error instanceof Error ? error : new Error(String(error)))
          break
        } finally {
          signal?.removeEventListener("abort", onBackoffAbort)
          this.activeControllers.delete(backoffController)
        }
      } finally {
        clearAttemptTimeout()
        signal?.removeEventListener("abort", onAbort)
        this.activeControllers.delete(controller)
      }
    }
    if (shouldSplit) {
      const midpoint = Math.ceil(batch.length / 2)
      await this.deliverBatch(batch.slice(0, midpoint), batchEpoch, category, batchCategoryEpoch)
      await this.deliverBatch(batch.slice(midpoint), batchEpoch, category, batchCategoryEpoch)
      return
    }
    // Best-effort telemetry: retry transient failures, then drop rather than
    // back-pressure the app or retain analytics after consent changes.
    this.rejectBatch(
      batch,
      failure ?? new Error("PostHog capture failed"),
      batchEpoch,
      category,
      batchCategoryEpoch
    )
  }

  private rejectBatch(
    batch: QueuedEvent[],
    failure: Error,
    batchEpoch: number,
    category: BehaviorTelemetryCategory,
    batchCategoryEpoch: number
  ): void {
    const globalRevoked = batchEpoch !== this.discardEpoch
    const categoryRevoked = !globalRevoked && batchCategoryEpoch !== this.categoryEpoch(category)
    const reason = globalRevoked
      ? this.discardReason
      : categoryRevoked
        ? (this.categoryDiscardReasons.get(category) ?? failure)
        : failure
    if (!globalRevoked) {
      this.inFlightCount = Math.max(0, this.inFlightCount - batch.length)
      this.recordDropped(categoryRevoked ? "shutdown-discarded" : "ship-failed", batch.length)
      // Intentional category opt-out is not a transport failure; keep health
      // clean instead of flipping the destination to `"degraded"`.
      if (!categoryRevoked) {
        this.lastFailureAt = new Date().toISOString()
        this.lastError = reason.message
      }
    }
    for (const item of batch) item.reject(reason)
  }

  /** True once close or shutdown ran; a closed exporter can never send again. */
  get isClosed(): boolean {
    return this.closed
  }

  getHealth(): TransportHealthSnapshot {
    const queueDepth = this.queue.length + this.inFlightCount
    return {
      transport: this.id,
      status: this.lastError || queueDepth > 0 ? "degraded" : "healthy",
      queueDepth,
      retryCount: this.retryCount,
      droppedEntries: this.droppedEntries,
      droppedByReason: { ...this.droppedByReason },
      lastSuccessAt: this.lastSuccessAt,
      lastFailureAt: this.lastFailureAt,
      lastError: this.lastError,
      updatedAt: new Date().toISOString(),
    }
  }

  /** Consent withdrawal: stop the timer and drop everything still queued. */
  close(): void {
    this.closed = true
    this.stopTimerAndListener()
    this.dropQueuedEvents(new Error("PostHog destination is closed"))
  }

  /** Consent withdrawal: discard this epoch (or one category) while keeping the config reusable. */
  discardPending(filter?: { category?: BehaviorTelemetryCategory }): void {
    if (filter?.category) {
      this.dropCategoryEvents(
        filter.category,
        new Error(`PostHog ${filter.category} category consent was withdrawn`)
      )
      return
    }
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.dropQueuedEvents(new Error("PostHog consent was withdrawn"))
  }

  /** Normal runtime teardown: stop accepting events and drain queued batches. */
  async shutdown(): Promise<void> {
    this.closed = true
    this.stopTimerAndListener()
    await this.flush()
  }

  private stopTimerAndListener(): void {
    if (this.flushOnPageHide) window.removeEventListener("pagehide", this.flushOnPageHide)
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private dropCategoryEvents(category: BehaviorTelemetryCategory, reason: Error): void {
    this.categoryDiscardReasons.set(category, reason)
    this.categoryDiscardEpochs.set(category, this.categoryEpoch(category) + 1)
    const retained: QueuedEvent[] = []
    const dropped: QueuedEvent[] = []
    for (const item of this.queue) {
      if (item.category === category) dropped.push(item)
      else retained.push(item)
    }
    this.queue = retained
    if (retained.length === 0 && this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (dropped.length > 0) {
      this.recordDropped("shutdown-discarded", dropped.length)
      for (const item of dropped) item.reject(reason)
    }
    for (const [controller, controllerCategory] of this.activeControllers) {
      if (controllerCategory !== category) continue
      controller.abort(reason)
      this.activeControllers.delete(controller)
    }
  }

  private dropQueuedEvents(reason: Error): void {
    this.discardReason = reason
    this.discardEpoch += 1
    const dropped = this.queue
    this.queue = []
    this.recordDropped("shutdown-discarded", dropped.length + this.inFlightCount)
    this.inFlightCount = 0
    for (const controller of this.activeControllers.keys()) controller.abort(reason)
    this.activeControllers.clear()
    if (dropped.length > 0) {
      this.lastFailureAt = new Date().toISOString()
      this.lastError = reason.message
    }
    for (const item of dropped) item.reject(reason)
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

function isRetryablePostHogFailure(error: Error): boolean {
  const status = postHogFailureStatus(error)
  return status === null || status === 408 || status === 429 || status >= 500
}

function postHogFailureStatus(error: Error): number | null {
  const explicitStatus = (error as Error & { status?: unknown }).status
  const status =
    typeof explicitStatus === "number"
      ? explicitStatus
      : Number(error.message.match(/\b([45]\d{2})\b/)?.[1] ?? Number.NaN)
  return Number.isFinite(status) ? status : null
}

/**
 * Live exporters, keyed by everything that changes their wire output or
 * delivery contract.
 *
 * `applyTransportSettings()` runs on every settings save, not only when the
 * PostHog config changed. Rebuilding the exporter each time would drop the
 * pending batch (and, under the old SDK integration, permanently opt the shared
 * client out), so an unchanged destination keeps its instance.
 */
const liveExporters = new Map<string, PostHogBatchExporter>()

function destinationKey(
  id: "managed" | "byo",
  destination: PostHogDestination,
  options: BuildPostHogProductExportersOptions
): string {
  return [
    id,
    normalizePostHogOrigin(destination.host),
    destination.projectToken.trim(),
    options.installationId,
    options.appVersion,
    options.runtime,
    options.requiresRemoteConsent === true ? "remote-consent" : "own-consent",
    options.batchSize ?? DEFAULT_BATCH_SIZE,
    options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS,
    options.maxQueuedEvents ?? DEFAULT_MAX_QUEUED_EVENTS,
    options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES,
    options.maxRetries ?? DEFAULT_MAX_RETRIES,
    options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS,
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  ].join("|")
}

export function buildPostHogProductExporters(
  options: BuildPostHogProductExportersOptions
): BehaviorEventExporter[] {
  const wanted = new Map<string, { id: "managed" | "byo"; destination: PostHogDestination }>()
  if (isValidPostHogDistinctId(options.installationId)) {
    for (const id of ["managed", "byo"] as const) {
      const destination = options[id]
      if (!isValidDestination(destination)) continue
      wanted.set(destinationKey(id, destination, options), { id, destination })
    }
  }
  for (const [key, exporter] of liveExporters) {
    if (wanted.has(key)) continue
    exporter.close()
    liveExporters.delete(key)
  }
  return [...wanted].map(([key, { id, destination }]) => {
    const existing = liveExporters.get(key)
    // A closed instance can never export again. It reaches this map when a
    // host tears its destinations down and starts them back up in the same
    // process — the headless Node backend's runtime lifecycle, and every test that
    // exercises it — so reusing one would silently discard every later event.
    if (existing && !existing.isClosed) return existing
    const created = new PostHogBatchExporter(id, destination, options)
    liveExporters.set(key, created)
    return created
  })
}

/** Test seam — drops the process-wide exporter registry. */
export function resetPostHogProductExporters(): void {
  for (const exporter of liveExporters.values()) exporter.close()
  liveExporters.clear()
}
