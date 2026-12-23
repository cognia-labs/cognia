"use client"

/**
 * Platform-routed `fetch` for a user-configured, self-hosted origin.
 *
 * Lifted out of `lib/server-ops/transport.ts` when the diagnostic service
 * console needed the identical routing. The problem is not specific to either
 * subsystem: any host the *user* names — an Ops Controller, a self-hosted
 * diagnostic service — is unreachable from the WebView on every shell, and for
 * a different reason each time.
 *
 *   - **Tauri desktop** — `tauri.conf.json`'s `connect-src` allowlists a fixed
 *     set of origins and a user-entered host is never on it, so a renderer
 *     `fetch` is blocked by CSP before it reaches the network. Requests go
 *     through `createProxyFetch` (the native `proxy_http_request` bridge),
 *     which also applies the desktop proxy policy. `connectorsHttpRequest`
 *     would work too, but carries a 5 req/s per-host token bucket sized for
 *     chat platforms — enough to throttle a fan-out refresh.
 *   - **Capacitor mobile** — the WebView origin is `capacitor://`, and a
 *     self-hosted server sends no CORS headers, so `CapacitorHttp.request` is
 *     the only path. Same reasoning as `lib/webdav/transport.ts`.
 *   - **Web** — an ordinary browser `fetch`, which reaches the host only if it
 *     opts into CORS. [`platformFetchKind`] reports `"browser"` so a caller can
 *     say as much in the UI instead of failing opaquely.
 *
 * This module owns **request/response** routing only. Anything that needs a
 * body which never ends — an SSE stream — cannot use it, because two of the
 * three transports are buffered and resolve on the last byte. Those callers
 * need a dedicated native command; see `supportsLiveOperationEvents`.
 */

import {
  getCapacitorHttp,
  requestCapacitorHttp,
  serializeCapacitorRequestBody,
  decodeCapacitorResponseBody,
  requestBudget,
  waitForCapacitorResult,
} from "@/lib/connectivity/capacitor-http"
import {
  createProxyFetch,
  getResponseTimingMeta,
  setResponseTimingMeta,
} from "@/lib/network/proxy-fetch"
import type { BinaryDownloadPolicy } from "@/lib/network/proxy-fetch"
import { detectPlatform } from "@/lib/platform/detect"
import {
  beginOperation,
  isAbortLikeError,
  recordOperationDuration,
  type OperationFinishOptions,
  type OperationFinisher,
  type OperationName,
  type OperationOutcome,
} from "@/lib/perf/operation-performance"

export type PlatformFetchKind = "tauri" | "capacitor" | "browser"

/**
 * Per-call options the native transports honor on top of `RequestInit`. A
 * plain browser `fetch` ignores both.
 */
export interface PlatformRequestInit extends RequestInit {
  /**
   * Whole-request timeout in ms for the native transports. Default 30 s —
   * fine for API calls, too short for downloading a media file.
   */
  timeout?: number
  /**
   * The response body is bytes, not text. The Capacitor bridge only carries
   * strings, so it must be asked for base64 up front; reading a video as text
   * corrupts it. Desktop and browser read bytes either way.
   */
  binaryResponse?: boolean
  /**
   * Ask the desktop proxy to refuse loopback / private-network targets,
   * including ones reached through a redirect. Only the Tauri transport can
   * enforce it; the caller still runs `assertFetchTargetAllowed` up front.
   */
  blockPrivateHosts?: boolean
  /** Only a capability-checked desktop host can enforce this policy. */
  downloadPolicy?: BinaryDownloadPolicy
  /**
   * Maximum response body byte budget enforced natively by transports that
   * support it (e.g. Tauri `proxy_http_request`).
   */
  maxResponseBytes?: number
}

/** A `fetch`-compatible function. Narrower than `typeof fetch` on purpose. */
export type PlatformFetch = (
  input: RequestInfo | URL,
  init?: PlatformRequestInit
) => Promise<Response>

/** Thrown when the shell has no usable transport at all. */
export class PlatformFetchUnavailableError extends Error {
  constructor(message = "No HTTP transport is available in this shell") {
    super(message)
    this.name = "PlatformFetchUnavailableError"
  }
}

/** Which transport this shell will use for user-configured hosts. */
export function platformFetchKind(): PlatformFetchKind {
  const platform = detectPlatform()
  if (platform === "tauri") return "tauri"
  // `detectPlatform` reports `mobile` for the Capacitor shell, but the native
  // HTTP plugin is what actually decides whether the CORS-free path exists —
  // a mobile web build has the former without the latter.
  if (platform === "mobile" && getCapacitorHttp()) return "capacitor"
  return "browser"
}

/**
 * Whether this shell can reach a host that does not serve CORS headers.
 *
 * False only in the browser, where the request is at the mercy of the target's
 * own CORS policy. Callers use it to explain a failure up front rather than
 * after a network error with no body.
 */
export function reachesNonCorsHosts(): boolean {
  return platformFetchKind() !== "browser"
}

/**
 * `fetch` over `CapacitorHttp`.
 *
 * Binary request bodies are base64-encoded and flagged, because the native
 * bridge only carries strings: without that, an artifact upload would arrive
 * as the string `"[object ArrayBuffer]"`. Responses are read as text unless
 * the caller sets `binaryResponse`, in which case the bridge returns base64
 * and it is decoded back into bytes.
 */
async function capacitorFetch(
  input: RequestInfo | URL,
  init?: PlatformRequestInit
): Promise<Response> {
  if (init?.downloadPolicy) throw new PlatformFetchUnavailableError("download_policy_unsupported")
  const plugin = getCapacitorHttp()
  if (!plugin) throw new PlatformFetchUnavailableError("CapacitorHttp is unavailable")
  const request = new Request(input, init)
  if (request.signal.aborted) throw request.signal.reason
  const remaining = requestBudget(init?.timeout ?? DEFAULT_TIMEOUT_MS)
  const body = await waitForCapacitorResult(() => serializeCapacitorRequestBody(request), {
    signal: request.signal,
    timeoutMs: remaining(),
  })
  const redirectMode = init?.redirect ?? request.redirect
  const disableRedirects = redirectMode === "manual" || redirectMode === "error"
  const timeoutMs = remaining()
  const response = await requestCapacitorHttp(
    plugin,
    {
      url: request.url,
      method: request.method as CapacitorMethod,
      ...body,
      // Text, not json: error and success bodies are both JSON here, but a
      // native auto-parse would hand back an object the `Response` constructor
      // cannot take, and every caller parses either way. `blob` makes both
      // native stacks answer with base64.
      responseType: init?.binaryResponse ? "blob" : "text",
      ...(disableRedirects ? { disableRedirects: true } : {}),
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
    },
    { signal: request.signal, timeoutMs }
  )
  if (redirectMode === "error" && response.status >= 300 && response.status < 400) {
    throw new TypeError(`Failed to fetch: redirect mode is error (HTTP ${response.status})`)
  }
  const built = new Response(
    decodeCapacitorResponseBody(response, init?.binaryResponse, request.method),
    {
      status: response.status,
      headers: response.headers,
    }
  )
  if (typeof response.url === "string" && response.url) {
    Object.defineProperty(built, "url", { value: response.url })
  }
  const nativeHeadersMs = (response as { headersMs?: unknown }).headersMs
  if (typeof nativeHeadersMs === "number") {
    setResponseTimingMeta(built, { headersMs: nativeHeadersMs })
  }
  return built
}

const DEFAULT_TIMEOUT_MS = 30_000

type CapacitorMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS"

/**
 * The `fetch` implementation this shell should use for a user-configured host.
 *
 * Injectable dependencies exist so tests can pin a transport without a shell;
 * production passes nothing.
 */
const NULL_BODY_HTTP_STATUSES: ReadonlySet<number> = new Set([101, 103, 204, 205, 304])

/**
 * Classify HTTP response status for transport timing:
 * 2xx and 3xx (including 304 Not Modified and manual redirects) are not HTTP errors;
 * status < 200 or >= 400 are errors.
 */
export function classifyHttpResponseOutcome(
  response: Pick<Response, "status"> & { type?: ResponseType }
): OperationOutcome {
  if (response.type === "opaqueredirect") return "success"
  return response.status >= 200 && response.status < 400 ? "success" : "error"
}

function requestMethodOf(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase()
  if (typeof Request !== "undefined" && input instanceof Request) return input.method.toUpperCase()
  return "GET"
}

const abandonedBodyRegistry =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry<() => void>((cleanup) => {
        try {
          cleanup()
        } catch {
          /* Best-effort diagnostic cleanup. */
        }
      })
    : null

function wrapStreamingResponseBody(
  response: Response,
  statusOutcome: OperationOutcome,
  finishBody: OperationFinisher,
  signal?: AbortSignal | null
): Response {
  const body = response.body
  if (!body || typeof body.getReader !== "function" || typeof ReadableStream !== "function") {
    finishBody(statusOutcome)
    return response
  }
  if (signal?.aborted) {
    finishBody("cancelled")
    return response
  }
  const unregisterToken = {}
  let settled = false
  const settle = (outcome: OperationOutcome, finishOptions?: OperationFinishOptions) => {
    if (settled) return
    settled = true
    abandonedBodyRegistry?.unregister(unregisterToken)
    signal?.removeEventListener("abort", onAbort)
    try {
      finishBody(outcome, finishOptions)
    } catch {
      /* Instrumentation is best effort. */
    }
  }
  const onAbort = () => settle("cancelled")
  signal?.addEventListener("abort", onAbort, { once: true })

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  const queuingStrategy: QueuingStrategy<Uint8Array> =
    typeof CountQueuingStrategy === "function"
      ? new CountQueuingStrategy({ highWaterMark: 0 })
      : { highWaterMark: 0 }
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          reader ??= body.getReader()
          const { done, value } = await reader.read()
          if (done) {
            settle(statusOutcome)
            controller.close()
            return
          }
          if (value !== undefined) controller.enqueue(value)
        } catch (error) {
          settle(isAbortLikeError(error) ? "cancelled" : "error")
          controller.error(error)
        }
      },
      async cancel(reason) {
        settle("cancelled")
        try {
          if (reader) {
            await reader.cancel(reason)
          } else if (typeof body.cancel === "function") {
            await body.cancel(reason)
          }
        } catch {
          /* Preserve caller cancellation semantics. */
        }
      },
    },
    queuingStrategy
  )

  let wrapped: Response
  try {
    wrapped = new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  } catch {
    settle(statusOutcome)
    return response
  }
  if (response.url) {
    try {
      Object.defineProperty(wrapped, "url", { value: response.url })
    } catch {
      /* Non-configurable in some test polyfills. */
    }
  }
  if (response.redirected) {
    try {
      Object.defineProperty(wrapped, "redirected", { value: true })
    } catch {
      /* Non-configurable in some test polyfills. */
    }
  }
  // Register on `stream` (not `wrapped`) so dropping the Response wrapper while
  // holding `res.body.getReader()` never settles an active stream prematurely,
  // and omit the arbitrary GC lag from latency samples when abandoned.
  abandonedBodyRegistry?.register(
    stream,
    () => settle("cancelled", { omitDuration: true }),
    unregisterToken
  )
  return wrapped
}

/**
 * Measure an HTTP fetch with separated response-headers and body-complete boundaries.
 *
 * - Streaming paths (`buffered: false`, e.g. browser fetch, streaming fetch, provider fetch):
 *   records `headersOp` when headers arrive and `bodyOp` when the response body finishes reading,
 *   errors mid-body, or is cancelled. When collection is disabled, returns the original `Response`
 *   untouched with zero stream-wrapping overhead.
 * - Buffered native bridges (`buffered: true`, e.g. Tauri proxy / CapacitorHttp):
 *   records `bodyOp` on bridge completion (body fully read) and records `headersOp` whenever the
 *   native bridge reports a real `headersMs` measurement.
 */
interface InstrumentedFetchMeta {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  raw: Function
  buffered: boolean
  reportsHeadersTiming: boolean
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
const instrumentedFetchMeta = new WeakMap<Function, InstrumentedFetchMeta>()

/**
 * Unwrap an `instrumentHttpFetch`-wrapped function back to its underlying raw
 * transport while preserving `buffered` and `reportsHeadersTiming` metadata so
 * higher-level wrappers (e.g. `network.provider.*`) never double-count
 * `network.stream.*` or `network.{browser,tauri,capacitor}.*`.
 */
export function unwrapInstrumentedFetch<
  TInit extends RequestInit = RequestInit,
  TFetch extends (input: RequestInfo | URL, init?: TInit) => Promise<Response> = (
    input: RequestInfo | URL,
    init?: TInit
  ) => Promise<Response>,
>(
  fn: TFetch
): {
  fetch: TFetch
  buffered: boolean
  reportsHeadersTiming: boolean
} {
  let current: unknown = fn
  let buffered = false
  let reportsHeadersTiming = true
  const seen = new Set<unknown>()
  while (typeof current === "function" && !seen.has(current)) {
    seen.add(current)
    const meta = instrumentedFetchMeta.get(current)
    if (!meta) break
    buffered = meta.buffered
    reportsHeadersTiming = meta.reportsHeadersTiming
    current = meta.raw
  }
  return {
    fetch: current as TFetch,
    buffered,
    reportsHeadersTiming,
  }
}

export function instrumentHttpFetch<TInit extends RequestInit = RequestInit>(
  headersOp: OperationName,
  bodyOp: OperationName,
  implementation: (input: RequestInfo | URL, init?: TInit) => Promise<Response>,
  options: { buffered: boolean; reportsHeadersTiming?: boolean }
): (input: RequestInfo | URL, init?: TInit) => Promise<Response> {
  const reportsHeadersTiming = options.reportsHeadersTiming ?? !options.buffered
  const wrapped = (input: RequestInfo | URL, init?: TInit): Promise<Response> => {
    const finishBody = beginOperation(bodyOp)
    const finishHeaders = options.buffered ? null : beginOperation(headersOp)
    if (!finishBody && !finishHeaders) {
      return implementation(input, init)
    }
    let promise: Promise<Response>
    try {
      promise = implementation(input, init)
    } catch (error) {
      const outcome: OperationOutcome = isAbortLikeError(error) ? "cancelled" : "error"
      if (options.buffered) {
        if (reportsHeadersTiming) recordOperationDuration(headersOp, null, outcome)
      } else {
        finishHeaders?.(outcome)
      }
      finishBody?.(outcome)
      throw error
    }
    return promise.then(
      (response) => {
        const statusOutcome = classifyHttpResponseOutcome(response)
        if (options.buffered) {
          const meta = getResponseTimingMeta(response)
          if (meta?.headersMs !== undefined) {
            recordOperationDuration(headersOp, meta.headersMs, statusOutcome)
          }
          finishBody?.(statusOutcome)
          return response
        }
        finishHeaders?.(statusOutcome)
        if (!finishBody) return response
        const method = requestMethodOf(input, init)
        if (
          method === "HEAD" ||
          response.type === "opaqueredirect" ||
          NULL_BODY_HTTP_STATUSES.has(response.status) ||
          response.body == null
        ) {
          finishBody(statusOutcome)
          return response
        }
        const signal =
          init?.signal ??
          (typeof Request !== "undefined" && input instanceof Request ? input.signal : undefined)
        return wrapStreamingResponseBody(response, statusOutcome, finishBody, signal)
      },
      (error) => {
        const outcome: OperationOutcome = isAbortLikeError(error) ? "cancelled" : "error"
        if (options.buffered) {
          if (reportsHeadersTiming) recordOperationDuration(headersOp, null, outcome)
        } else {
          finishHeaders?.(outcome)
        }
        finishBody?.(outcome)
        throw error
      }
    )
  }
  instrumentedFetchMeta.set(wrapped, {
    raw: implementation,
    buffered: options.buffered,
    reportsHeadersTiming,
  })
  return wrapped
}

export function createPlatformFetch(
  deps: {
    kind?: PlatformFetchKind
    capacitor?: PlatformFetch
    proxied?: PlatformFetch
    browser?: PlatformFetch
  } = {}
): PlatformFetch {
  const kind = deps.kind ?? platformFetchKind()
  const implementation = selectPlatformFetch(kind, deps)
  // Align cross-shell timing boundaries:
  // - `network.<kind>.headers`: headers arrival (Browser direct; Tauri native proxy reports `headersMs`;
  //   CapacitorHttp currently buffers without reporting headers timing, so avoid error-only skew).
  // - `network.<kind>.fetch`: response body read complete across all three shells
  return instrumentHttpFetch(`network.${kind}.headers`, `network.${kind}.fetch`, implementation, {
    buffered: kind !== "browser",
    reportsHeadersTiming: kind !== "capacitor",
  })
}

function selectPlatformFetch(
  kind: PlatformFetchKind,
  deps: { capacitor?: PlatformFetch; proxied?: PlatformFetch; browser?: PlatformFetch }
): PlatformFetch {
  switch (kind) {
    case "capacitor":
      return deps.capacitor ?? capacitorFetch
    case "tauri": {
      if (deps.proxied) return deps.proxied
      // Wrapped rather than returned directly: `createProxyFetch` accepts its
      // own `ProxyFetchOptions` init, which is narrower than `RequestInit` and
      // so not assignable to `PlatformFetch` under `strictFunctionTypes`.
      // `timeout` carries straight through to the native `timeout_ms`; the
      // bridge returns bytes regardless, so `binaryResponse` is dropped.
      const proxied = createProxyFetch()
      return (input, init) => {
        if (!init) return proxied(input)
        const { binaryResponse: _binary, ...rest } = init
        return proxied(input, rest)
      }
    }
    default:
      return (
        deps.browser ??
        ((input, init) => {
          if (!init) return fetch(input)
          if (init.downloadPolicy)
            return Promise.reject(new PlatformFetchUnavailableError("download_policy_unsupported"))
          const {
            timeout: _timeout,
            binaryResponse: _binary,
            blockPrivateHosts: _blockPrivate,
            downloadPolicy: _downloadPolicy,
            maxResponseBytes: _maxResponseBytes,
            ...rest
          } = init
          return fetch(input, rest)
        })
      )
  }
}
