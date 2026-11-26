/**
 * The pieces of an OTLP/HTTP exporter that do not depend on the signal: how a
 * receiver's answer is read, when a request is worth retrying, how long to
 * wait, and how queued work is drained. `OtlpHttpTransport` (traces) and
 * `OtlpLogTransport` (logs) both use it, so the two cannot drift apart on the
 * part of the protocol they share.
 *
 * https://opentelemetry.io/docs/specs/otlp/#otlphttp-response
 */

export type OtlpSignal = "traces" | "logs"

/**
 * What one request achieved.
 *
 * - `accepted`   every item was taken (a 2xx with no rejection count).
 * - `partial`    a 2xx whose `partialSuccess` names rejected items. Per the
 *                spec the client MUST NOT retry them.
 * - `transient`  a status the spec lists as retryable.
 * - `permanent`  any other status; retrying the same payload cannot help.
 */
export type OtlpExportOutcome =
  | { kind: "accepted"; status: number }
  | { kind: "partial"; status: number; rejected: number; message: string }
  | { kind: "transient"; status: number; retryAfter: string | null }
  | { kind: "permanent"; status: number; message: string }

/** The rejection counter the receiver fills in, per signal. */
const REJECTED_FIELD: Record<OtlpSignal, { camel: string; snake: string }> = {
  traces: { camel: "rejectedSpans", snake: "rejected_spans" },
  logs: { camel: "rejectedLogRecords", snake: "rejected_log_records" },
}

/** Error bodies are kept only as a short diagnostic, never as a payload. */
const MAX_DIAGNOSTIC_CHARS = 512

/**
 * OTLP/HTTP's retryable responses (429, 502, 503, 504) plus 408, which a
 * proxy in front of the receiver returns for the same transient reason.
 */
export function isRetryableOtlpStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504
}

/**
 * Classify a receiver response. Reads the body only for a 2xx (where it may
 * carry `partialSuccess`) or a permanent failure (where it explains why).
 */
export async function readOtlpExportOutcome(
  response: Response,
  signal: OtlpSignal
): Promise<OtlpExportOutcome> {
  const status = response.status
  if (response.ok) {
    const body = await readBodyText(response)
    // A 2xx is an acknowledgement only when it comes from an OTLP receiver. A
    // reverse proxy, captive portal or SPA fallback answers a mistyped
    // endpoint with `200` and an HTML page; counting that as delivered showed
    // the destination healthy while nothing arrived anywhere (audit A06).
    if (isMarkupAnswer(response, body)) {
      return { kind: "permanent", status, message: NOT_AN_OTLP_RECEIVER }
    }
    const partial = parsePartialSuccess(body, signal)
    if (partial && partial.rejected > 0) {
      return { kind: "partial", status, rejected: partial.rejected, message: partial.message }
    }
    return { kind: "accepted", status }
  }
  if (isRetryableOtlpStatus(status)) {
    return { kind: "transient", status, retryAfter: response.headers.get("Retry-After") }
  }
  const detail = (await readBodyText(response)).trim().slice(0, MAX_DIAGNOSTIC_CHARS)
  return { kind: "permanent", status, message: detail }
}

/** Diagnostic for a 2xx whose body is a web page rather than an OTLP response. */
export const NOT_AN_OTLP_RECEIVER =
  "the endpoint answered with an HTML page, not an OTLP response; check the endpoint URL"

/**
 * Whether a 2xx answer is markup. An OTLP receiver answers a JSON export with
 * an `Export*ServiceResponse` in JSON (the spec requires the response to use
 * the request's content type), and a non-conforming one with an empty body;
 * neither starts with `<` nor declares `text/html`. Other unparseable bodies
 * stay accepted, as in the reference exporters: a receiver that mislabels a
 * protobuf answer has still taken the request.
 */
function isMarkupAnswer(response: Response, body: string): boolean {
  const contentType = response.headers?.get?.("content-type") ?? ""
  if (/\btext\/html\b|\bapplication\/xhtml\+xml\b/i.test(contentType)) return true
  return body.trimStart().startsWith("<")
}

async function readBodyText(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch {
    return ""
  }
}

/**
 * `ExportTraceServiceResponse` / `ExportLogsServiceResponse` in the proto3 JSON
 * mapping. int64 counters arrive as strings or numbers; both field spellings
 * are legal input.
 */
function parsePartialSuccess(
  body: string,
  signal: OtlpSignal
): { rejected: number; message: string } | null {
  if (!body.trim()) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object") return null
  const record = parsed as Record<string, unknown>
  const partial = record.partialSuccess ?? record.partial_success
  if (!partial || typeof partial !== "object") return null
  const fields = partial as Record<string, unknown>
  const field = REJECTED_FIELD[signal]
  const rawCount = fields[field.camel] ?? fields[field.snake]
  const rejected =
    typeof rawCount === "number"
      ? rawCount
      : typeof rawCount === "string" && /^\d+$/.test(rawCount)
        ? Number(rawCount)
        : 0
  const rawMessage = fields.errorMessage ?? fields.error_message
  const message =
    typeof rawMessage === "string" ? rawMessage.trim().slice(0, MAX_DIAGNOSTIC_CHARS) : ""
  return { rejected: Number.isFinite(rejected) && rejected > 0 ? Math.floor(rejected) : 0, message }
}

export function jitteredBackoffMs(attempt: number, baseMs: number, random: () => number): number {
  const ceiling = Math.min(30_000, baseMs * 2 ** attempt)
  return Math.max(1, Math.ceil(ceiling * (0.5 + Math.min(1, Math.max(0, random())) * 0.5)))
}

/** Honour a receiver's `Retry-After` (seconds or HTTP date), capped at 30 s. */
export function retryDelayMs(
  retryAfter: string | null,
  attempt: number,
  baseMs: number,
  random: () => number,
  now: () => number = Date.now
): number {
  if (retryAfter) {
    const seconds = Number(retryAfter)
    const parsed = Number.isFinite(seconds) ? seconds * 1_000 : Date.parse(retryAfter) - now()
    if (Number.isFinite(parsed) && parsed > 0) return Math.min(30_000, Math.ceil(parsed))
  }
  return jitteredBackoffMs(attempt, baseMs, random)
}

/**
 * Runs `drain` with at most one invocation in flight. `request()` only raises
 * a flag while a drain is running, so a burst of N pushes costs one drain, not
 * N queued promises. The returned promise settles once a drain pass that
 * started after the request has finished, so `await request()` still means
 * "everything queued before this call has been attempted".
 *
 * `drain` must not throw; exporters record their own failures.
 */
export class SingleDrain {
  private running: Promise<void> | null = null
  private requested = false

  constructor(private readonly drain: () => Promise<void>) {}

  request(): Promise<void> {
    this.requested = true
    if (!this.running) this.running = this.loop()
    return this.running
  }

  get active(): boolean {
    return this.running !== null
  }

  private async loop(): Promise<void> {
    // Yield once so `running` is assigned before any drain code runs; a drain
    // that pushes (and so calls `request()`) re-entrantly then joins this loop.
    await Promise.resolve()
    try {
      while (this.requested) {
        this.requested = false
        await this.drain()
      }
    } finally {
      // Cleared in the same turn as the final `requested` check: a request
      // arriving after that check starts a fresh loop instead of joining one
      // that has already decided to stop.
      this.running = null
    }
  }
}

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

/**
 * Wait `ms`, or less when `signal` aborts. An exporter passes the signal of its
 * current destination, so a discard (consent withdrawn, destination switched)
 * ends an old destination's `Retry-After` wait at once instead of holding the
 * single drain — and with it the new destination's queue — for up to 30 s.
 */
export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener("abort", done, { once: true })
  })
}

/**
 * Run an injected sleep but settle as soon as `signal` aborts, even when the
 * injected implementation ignores the signal.
 */
export function abortableSleep(
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined
): Promise<void> {
  if (!signal) return sleep(ms)
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done)
      resolve()
    }
    signal.addEventListener("abort", done, { once: true })
    sleep(ms, signal).then(done, done)
  })
}

/** Queue identity: an endpoint change is a destination change even with no fingerprint. */
export function destinationKey(endpoint: string, fingerprint: string): string {
  return `${endpoint}\u0000${fingerprint}`
}
