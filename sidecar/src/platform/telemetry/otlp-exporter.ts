// The sidecar's OTLP/HTTP JSON span exporter, used for every remote
// destination (generic OTLP, PostHog, Langfuse).
//
// It is the OpenTelemetry exporter stack with one piece swapped: the
// exporter is `OTLPExporterBase` over `createOtlpNetworkExportDelegate`
// (`@opentelemetry/otlp-exporter-base`), serializing with the official
// `JsonTraceSerializer`, exactly as `OTLPTraceExporter` is built; only the
// `IExporterTransport` is ours. The HTTP exporter's own transport cannot keep
// two promises this one does:
//
// - **Withdrawal stops sending.** Its `RetryingTransport` retries a 429/5xx
//   inside the transport, after the processor in front of it was shut down,
//   so a destination the user turned off could still receive a retry seconds
//   after the sidecar reported it inactive. `abort()` cancels the request on
//   the wire and every pending retry; nothing is sent afterwards.
// - **A 2xx is not always delivery.** An OTLP receiver can accept a request
//   and refuse part of it (`partialSuccess.rejectedSpans`), and a proxy or a
//   login page answers HTML with status 200. The stock stack reports both as
//   success and only mentions the first to a diagnostic logger the sidecar
//   never installs. Here both are counted and reported.
//
// Why the delegate keeps those promises (checked against the installed
// 0.222.0 source): it never issues a request or a retry itself; every byte
// goes out through `transport.send`, which looks at the abort signal before
// each attempt and passes it to `fetch`. `timeoutMillis` is only handed to
// `send` (the deadline is enforced here). `forceFlush`/`shutdown` await the
// pending `send` promises, which settle at once on abort. The delegate's
// partial-success handler only logs to `diag`, so the transport reads the
// answer itself and returns no body for the delegate to parse twice.
//
// Requests go out through `globalThis.fetch`, which the sidecar routes through
// the user's proxy (`platform/net/fetch-interceptor.ts`).

import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base"
import {
  ExporterMetrics,
  OTLPExporterBase,
  createOtlpNetworkExportDelegate,
  type ExportResponse,
  type IExporterTransport,
} from "@opentelemetry/otlp-exporter-base"
import {
  JsonTraceSerializer,
  TraceExporterMetricsHelper,
  type IExportTraceServiceResponse,
  type ISerializer,
} from "@opentelemetry/otlp-transformer"
import { hasNoLeakingPiiDeep } from "@cognia/redact"

type ExportCallback = Parameters<SpanExporter["export"]>[1]

/** OTel `ExportResultCode.SUCCESS`; inlined so the result shape needs no runtime import. */
const EXPORT_SUCCESS = 0

/** The OTel exporter's defaults, kept so retry behaviour is unchanged where it was correct. */
export const DEFAULT_EXPORT_TIMEOUT_MS = 10_000
/** The delegate's default cap on concurrent exports (`getSharedConfigurationDefaults`). */
const CONCURRENCY_LIMIT = 30
const MAX_ATTEMPTS = 6
const INITIAL_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 5_000
const BACKOFF_MULTIPLIER = 1.5
const JITTER = 0.2
/** The OTel exporter's response cap. */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const RETRYABLE_STATUS: ReadonlySet<number> = new Set([429, 502, 503, 504])
/** `OTEL_COMPONENT_TYPE_VALUE_OTLP_HTTP_SPAN_EXPORTER`, the component the SDK's own metrics name. */
const COMPONENT_TYPE = "otlp_http_span_exporter"

/** What happened to the spans handed to one destination, in spans. */
export interface DeliveryCounts {
  /** Taken by the receiver. */
  accepted: number
  /** Refused by the receiver inside a 2xx answer (OTLP partial success). */
  rejected: number
  /** Never accepted: HTTP errors, HTML answers, timeouts, retries exhausted. */
  failed: number
  /** Dropped because the destination was withdrawn before they were delivered. */
  discarded: number
}

export interface DeliveryIssue {
  destination: string
  kind: "rejected" | "failed"
  spans: number
  /** Status code or a short, PII-checked reason. Never a response body. */
  detail: string
}

export interface OtlpJsonSpanExporterOptions {
  /** Destination name as `telemetry_applied` reports it (`otlp`, `posthog:managed`, `langfuse`). */
  destination: string
  url: string
  headers: Record<string, string>
  /** Budget for one batch, retries included. */
  timeoutMillis?: number
  onIssue?: (issue: DeliveryIssue) => void
  /** Test seams. */
  fetchImpl?: typeof fetch
  random?: () => number
}

type Attempt =
  | { kind: "delivered"; rejected: number; detail: string }
  | { kind: "failed"; detail: string }
  | { kind: "retryable"; detail: string; retryAfterMs?: number }
  | { kind: "aborted" }

/**
 * The `IExporterTransport`: an abortable `fetch` with the OTel exporter's
 * retry policy (backoff with jitter, `Retry-After`), that reads what a 2xx
 * answer says and keeps the per-destination delivery counts.
 */
class AbortableFetchTransport implements IExporterTransport {
  private readonly destination: string
  private readonly url: string
  private readonly headers: Record<string, string>
  private readonly onIssue: ((issue: DeliveryIssue) => void) | undefined
  private readonly fetchImpl: typeof fetch | undefined
  private readonly random: () => number
  /** Spans in each serialized request, recorded by the serializer the delegate calls. */
  private readonly spanCounts: WeakMap<Uint8Array, number>
  private readonly controller = new AbortController()
  private stopped = false
  private sending = 0
  readonly totals: DeliveryCounts = { accepted: 0, rejected: 0, failed: 0, discarded: 0 }

  constructor(options: OtlpJsonSpanExporterOptions, spanCounts: WeakMap<Uint8Array, number>) {
    this.destination = options.destination
    this.url = options.url
    this.headers = options.headers
    this.onIssue = options.onIssue
    this.fetchImpl = options.fetchImpl
    this.random = options.random ?? Math.random
    this.spanCounts = spanCounts
  }

  get aborted(): boolean {
    return this.controller.signal.aborted
  }

  get inFlight(): number {
    return this.sending
  }

  abort(): void {
    if (!this.controller.signal.aborted) this.controller.abort()
  }

  async send(data: Uint8Array, timeoutMillis: number): Promise<ExportResponse> {
    const count = this.spanCounts.get(data) ?? 0
    this.spanCounts.delete(data)
    if (this.aborted) return this.settleDiscarded(count)
    if (this.stopped) return this.settleFailed(count, "exporter is shut down")
    this.sending += 1
    try {
      return await this.deliver(data, count, timeoutMillis)
    } catch {
      return this.settleFailed(count, "export failed unexpectedly")
    } finally {
      this.sending -= 1
    }
  }

  shutdown(): void {
    this.stopped = true
  }

  /** The delegate refused a batch before handing it over (its concurrency limit). */
  refuse(count: number, error: Error | undefined): void {
    this.settleFailed(count, error?.message?.slice(0, 160) || "export refused")
  }

  /** A batch handed over after the withdrawal: dropped without a request. */
  discard(count: number): void {
    this.settleDiscarded(count)
  }

  private async deliver(
    data: Uint8Array,
    count: number,
    timeoutMillis: number
  ): Promise<ExportResponse> {
    const deadline = Date.now() + timeoutMillis
    let backoff = INITIAL_BACKOFF_MS
    for (let attempt = 1; ; attempt += 1) {
      if (this.aborted) return this.settleDiscarded(count)
      const remaining = deadline - Date.now()
      if (remaining <= 0) return this.settleFailed(count, "export timed out")
      const outcome = await this.attempt(data, remaining)
      if (outcome.kind === "aborted") return this.settleDiscarded(count)
      if (outcome.kind === "delivered") return this.settleDelivered(count, outcome)
      if (outcome.kind === "failed") return this.settleFailed(count, outcome.detail)
      if (attempt >= MAX_ATTEMPTS) return this.settleFailed(count, outcome.detail)
      const computed = Math.min(backoff * (1 + (this.random() * 2 - 1) * JITTER), MAX_BACKOFF_MS)
      backoff *= BACKOFF_MULTIPLIER
      const wait = Math.max(0, outcome.retryAfterMs ?? computed)
      if (wait > deadline - Date.now()) return this.settleFailed(count, outcome.detail)
      if (!(await this.sleep(wait))) return this.settleDiscarded(count)
    }
  }

  private async attempt(body: Uint8Array, remainingMs: number): Promise<Attempt> {
    const timeout = AbortSignal.timeout(remainingMs)
    const signal = AbortSignal.any([this.controller.signal, timeout])
    let response: Response
    try {
      response = await (this.fetchImpl ?? globalThis.fetch)(this.url, {
        method: "POST",
        headers: { ...this.headers, "content-type": "application/json" },
        body,
        signal,
      })
    } catch {
      if (this.aborted) return { kind: "aborted" }
      return {
        kind: "retryable",
        detail: timeout.aborted ? "request timed out" : "network error",
      }
    }
    let text: string
    try {
      text = await readBounded(response, signal)
    } catch {
      if (this.aborted) return { kind: "aborted" }
      // The answer could not be read; a 2xx status still means the receiver took it.
      return response.ok
        ? { kind: "delivered", rejected: 0, detail: "" }
        : { kind: "retryable", detail: `HTTP ${response.status}` }
    }
    if (response.ok) return interpretAccepted(response, text)
    if (RETRYABLE_STATUS.has(response.status)) {
      return {
        kind: "retryable",
        detail: `HTTP ${response.status}`,
        retryAfterMs: retryAfterMs(response.headers.get("retry-after")),
      }
    }
    return { kind: "failed", detail: `HTTP ${response.status}` }
  }

  /** Resolves true after `ms`, or false as soon as the destination is withdrawn. */
  private sleep(ms: number): Promise<boolean> {
    const signal = this.controller.signal
    if (signal.aborted) return Promise.resolve(false)
    return new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(timer)
        resolve(false)
      }
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort)
        resolve(true)
      }, ms)
      signal.addEventListener("abort", onAbort, { once: true })
    })
  }

  private settleDelivered(
    count: number,
    outcome: Extract<Attempt, { kind: "delivered" }>
  ): ExportResponse {
    const rejected = Math.min(count, outcome.rejected)
    this.totals.accepted += count - rejected
    if (rejected > 0) {
      this.totals.rejected += rejected
      this.report({ kind: "rejected", spans: rejected, detail: outcome.detail })
    }
    // OTLP forbids retrying a partial success, so the batch counts as sent.
    return { status: "success" }
  }

  private settleFailed(count: number, detail: string): ExportResponse {
    this.totals.failed += count
    this.report({ kind: "failed", spans: count, detail })
    return { status: "failure", error: new Error(`${this.destination}: ${detail}`) }
  }

  /** Acknowledged and dropped, the way the swap's gate treats a withdrawn destination. */
  private settleDiscarded(count: number): ExportResponse {
    this.totals.discarded += count
    return { status: "success" }
  }

  private report(issue: Omit<DeliveryIssue, "destination">): void {
    try {
      this.onIssue?.({ destination: this.destination, ...issue })
    } catch {
      // Reporting is best-effort; it must never change what was delivered.
    }
  }
}

export class OtlpJsonSpanExporter extends OTLPExporterBase<ReadableSpan[]> {
  readonly destination: string
  private readonly transport: AbortableFetchTransport

  constructor(options: OtlpJsonSpanExporterOptions) {
    const spanCounts = new WeakMap<Uint8Array, number>()
    // The official serializer, noting how many spans each request carries so
    // the transport can count deliveries in spans. A serialization failure is
    // "nothing to send" to the delegate, never an exception in the processor.
    const serializer: ISerializer<ReadableSpan[], IExportTraceServiceResponse> = {
      serializeRequest(spans) {
        let bytes: Uint8Array | undefined
        try {
          bytes = JsonTraceSerializer.serializeRequest(spans)
        } catch {
          bytes = undefined
        }
        if (bytes) spanCounts.set(bytes, spans.length)
        return bytes
      },
      deserializeResponse: (data) => JsonTraceSerializer.deserializeResponse(data),
    }
    const transport = new AbortableFetchTransport(options, spanCounts)
    super(
      createOtlpNetworkExportDelegate(
        {
          timeoutMillis: options.timeoutMillis ?? DEFAULT_EXPORT_TIMEOUT_MS,
          concurrencyLimit: CONCURRENCY_LIMIT,
          compression: "none",
        },
        serializer,
        // No meter provider: the SDK's self-observability metrics stay a no-op.
        new ExporterMetrics<ReadableSpan[]>({
          componentType: COMPONENT_TYPE,
          metricsHelper: TraceExporterMetricsHelper,
          url: options.url,
          meterProvider: undefined,
          responseAttributesFromError: () => ({}),
        }),
        transport
      )
    )
    this.destination = options.destination
    this.transport = transport
  }

  /** Cumulative counts for this destination. */
  get delivery(): DeliveryCounts {
    return { ...this.transport.totals }
  }

  /** Batches being sent. */
  get inFlight(): number {
    return this.transport.inFlight
  }

  /**
   * The destination was withdrawn: cancel the request on the wire and every
   * retry, and drop whatever is handed over from now on.
   */
  abort(): void {
    this.transport.abort()
  }

  override export(spans: ReadableSpan[], resultCallback: ExportCallback): void {
    if (this.transport.aborted) {
      this.transport.discard(spans.length)
      resultCallback({ code: EXPORT_SUCCESS })
      return
    }
    if (spans.length === 0) {
      resultCallback({ code: EXPORT_SUCCESS })
      return
    }
    // The delegate answers synchronously only when it refuses a batch before
    // handing it to the transport (its concurrency limit, nothing to send);
    // every transport result arrives on a later tick. Count those refusals,
    // or the spans would vanish from the delivery counts.
    let synchronous = true
    super.export(spans, (result) => {
      if (synchronous && result.code !== EXPORT_SUCCESS) {
        this.transport.refuse(spans.length, result.error)
      }
      resultCallback(result)
    })
    synchronous = false
  }
}

/** A 2xx answer: an OTLP response (maybe a partial success), an empty body, or not OTLP at all. */
function interpretAccepted(response: Response, text: string): Attempt {
  const body = text.trim()
  if (body.length === 0) return { kind: "delivered", rejected: 0, detail: "" }
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
  if (contentType.includes("text/html") || /^<(?:!doctype|html|head|body)\b/i.test(body)) {
    // A proxy, a captive portal or a single-page app answered instead of the
    // receiver. Nothing says the spans arrived.
    return { kind: "failed", detail: `HTTP ${response.status} answered with HTML, not OTLP` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    // Not JSON and not HTML: a receiver that acknowledges with plain text.
    return { kind: "delivered", rejected: 0, detail: "" }
  }
  const partial =
    parsed && typeof parsed === "object"
      ? (parsed as { partialSuccess?: unknown }).partialSuccess
      : undefined
  if (!partial || typeof partial !== "object") return { kind: "delivered", rejected: 0, detail: "" }
  const raw = (partial as { rejectedSpans?: unknown }).rejectedSpans
  // int64 travels as a string in OTLP/JSON.
  const rejected = typeof raw === "string" ? Number.parseInt(raw, 10) : Number(raw)
  if (!Number.isFinite(rejected) || rejected <= 0) {
    return { kind: "delivered", rejected: 0, detail: "" }
  }
  const message = (partial as { errorMessage?: unknown }).errorMessage
  const safeMessage =
    typeof message === "string" && message.length > 0 && hasNoLeakingPiiDeep(message)
      ? `: ${message.slice(0, 160)}`
      : ""
  return {
    kind: "delivered",
    rejected: Math.floor(rejected),
    detail: `receiver rejected ${Math.floor(rejected)} span(s)${safeMessage}`,
  }
}

async function readBounded(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body) return ""
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  const onAbort = () => void reader.cancel().catch(() => {})
  signal.addEventListener("abort", onAbort, { once: true })
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {})
        throw new Error("response body exceeded the size limit")
      }
      chunks.push(value)
    }
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

/** `Retry-After` as seconds or an HTTP date, in milliseconds. */
export function retryAfterMs(value: string | null): number | undefined {
  if (value == null) return undefined
  const seconds = Number.parseInt(value, 10)
  if (Number.isInteger(seconds)) return Math.max(0, seconds * 1000)
  const at = new Date(value).getTime()
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined
}
