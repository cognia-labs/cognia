/**
 * Fetch-compatible buffered HTTP bridge for the Cognia desktop proxy policy.
 *
 * The renderer never decides direct-vs-proxy and never handles proxy
 * credentials. In Tauri every request crosses the native command, where the
 * initialized runtime policy applies bypass, authentication, and fail-closed
 * routing. Browser builds continue to use the browser's ordinary fetch.
 */

import { invoke } from "@tauri-apps/api/core"
import { evaluateFetchTarget } from "@cognia/network-guard"
import {
  decodeBase64Bytes,
  encodeBytesBase64,
  isBodylessResponse,
  readBytesBounded,
  ResponseTooLargeError,
} from "@cognia/web-search/bounded-response"
// Detection only. `@/lib/tauri` loads every transport, and this module sits
// under every web request, the public status page's included.
import { isTauri } from "@/lib/platform/detect"

interface ProxiedRequestInput {
  requestId: string
  admissionToken?: string
  url: string
  method: string
  headers?: Record<string, string>
  bodyBase64?: string
  timeoutMs?: number
  redirect: RequestRedirect
  blockPrivate?: boolean
  downloadPolicy?: BinaryDownloadPolicy
  maxResponseBytes?: number
  bypassProxy?: boolean
}

interface ProxiedRequestOutput {
  status: number
  url?: string
  bodyBase64: string
  headers: Record<string, string>
  /** Native elapsed ms until HTTP response headers arrived. */
  headersMs?: number
}

export interface ResponseTimingMeta {
  headersMs?: number
}

const responseTimingMeta = new WeakMap<Response, ResponseTimingMeta>()

export function setResponseTimingMeta(response: Response, meta: ResponseTimingMeta): void {
  if (
    typeof meta.headersMs === "number" &&
    Number.isFinite(meta.headersMs) &&
    meta.headersMs >= 0
  ) {
    responseTimingMeta.set(response, { headersMs: meta.headersMs })
  }
}

export function getResponseTimingMeta(response: Response): ResponseTimingMeta | undefined {
  return responseTimingMeta.get(response)
}

export interface ProxyFetchOptions extends RequestInit {
  /** Request timeout in milliseconds. */
  timeout?: number
  /** Enforce public targets. Desktop also verifies resolved IPs at the socket.
   * Browser Fetch cannot pin DNS, so it rejects automatic redirects instead. */
  blockPrivateHosts?: boolean
  /** Native-enforced, HTTPS/public-only, bounded binary download. */
  downloadPolicy?: BinaryDownloadPolicy
  /** Bound decoded response bytes before base64 IPC or browser-side buffering. */
  maxResponseBytes?: number
  /** Diagnostic bypass of the active desktop proxy (public targets only, N5). */
  bypassProxy?: boolean
}

export interface BinaryDownloadPolicy {
  allowedOrigins: readonly string[]
  maxBytes: number
}

function requestId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `proxy-${Date.now()}-${Math.random()}`
}

function abortError(): Error {
  if (typeof DOMException !== "undefined")
    return new DOMException("The operation was aborted", "AbortError")
  const error = new Error("The operation was aborted")
  error.name = "AbortError"
  return error
}

function timeoutError(): Error {
  if (typeof DOMException !== "undefined")
    return new DOMException("Request timed out", "TimeoutError")
  const error = new Error("Request timed out")
  error.name = "TimeoutError"
  return error
}

/**
 * HTTP statuses that MUST NOT carry a body. The `Response` constructor throws
 * a `TypeError` for any non-null body on these — and a zero-length
 * `ArrayBuffer` is still a body, so decoding an empty payload was enough to
 * blow up. The throw happened inside the try below and got rewrapped as an
 * opaque "Proxy request failed", pointing the reader at the network instead of
 * at the line above.
 *
 * This matters well beyond cosmetics: 304 is the whole point of an ETag
 * conditional request (`lib/github/pr-observe/fetch.ts`, and now the GitHub
 * issue mirror), and 204 is what GitHub's DELETE endpoints return. Both were
 * unreachable through this transport.
 */
function nullBodyFor(
  status: number,
  method: string,
  bodyBase64: string
): Uint8Array<ArrayBuffer> | null {
  if (isBodylessResponse({ status }, method)) return null
  return decodeBase64Bytes(bodyBase64)
}

export function headerRecord(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {}
  headers.forEach((value, key) => {
    if (key.toLowerCase() === "proxy-authorization") {
      throw new Error("Proxy-Authorization is reserved for the native proxy connector")
    }
    result[key] = value
  })
  return result
}

/**
 * Give a rebuilt `Response` the `url` and `redirected` the constructor cannot
 * take. `finalUrl` is the address the native side ended on.
 */
export function describeResponse(
  response: Response,
  requestUrl: string,
  finalUrl: string | undefined
): Response {
  if (!finalUrl) return response
  // A response URL never carries a fragment.
  const url = finalUrl.replace(/#.*$/, "")
  return Object.defineProperties(response, {
    url: { value: url },
    redirected: { value: url !== requestUrl.replace(/#.*$/, "") },
  })
}

/**
 * `source` with another body, and everything else it says: the address that
 * answered, whether it redirected, its type and the timing measured for it.
 * None of these can be passed to the `Response` constructor, so a wrapper that
 * calls it directly loses them.
 *
 * Chromium hands out a stream for a 204 as well, which the constructor refuses,
 * so a reply whose status allows no body never gets one here.
 */
export function responseWithBody(source: Response, body: BodyInit | null): Response {
  const bodyless = isBodylessResponse(source)
  if (bodyless && body instanceof ReadableStream) void body.cancel().catch(() => undefined)
  const copy = new Response(bodyless ? null : body, {
    status: source.status,
    statusText: source.statusText,
    headers: source.headers,
  })
  Object.defineProperties(copy, {
    url: { value: source.url },
    redirected: { value: source.redirected },
    type: { value: source.type },
  })
  const timing = getResponseTimingMeta(source)
  if (timing) setResponseTimingMeta(copy, timing)
  return copy
}

/** Consumes the body: `request` must be the bridge's own. */
export async function bodyBase64(request: Request): Promise<string | undefined> {
  if (request.method === "GET" || request.method === "HEAD") return undefined
  const bytes = new Uint8Array(await request.arrayBuffer())
  return bytes.length > 0 ? encodeBytesBase64(bytes) : undefined
}

async function tauriProxiedFetch(
  input: RequestInfo | URL,
  init: ProxyFetchOptions = {}
): Promise<Response> {
  const {
    timeout,
    blockPrivateHosts,
    downloadPolicy,
    maxResponseBytes,
    bypassProxy,
    ...requestInit
  } = init
  const request = new Request(input, requestInit)
  if (request.signal.aborted) throw request.signal.reason ?? abortError()
  const id = requestId()
  let admissionToken: string | undefined
  let settled = false
  const cancelNative = () => {
    if (!admissionToken) return
    void invoke("proxy_http_cancel", { requestId: id, admissionToken }).catch(() => undefined)
  }

  let rejectAborted: ((error: unknown) => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAborted = reject
  })
  const onAbort = () => {
    cancelNative()
    rejectAborted?.(request.signal.reason ?? abortError())
  }
  request.signal.addEventListener("abort", onAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => {
        cancelNative()
        reject(downloadPolicy ? new Error("download_timed_out") : timeoutError())
      },
      downloadPolicy
        ? Math.min(Math.max(timeout ?? 60_000, 1), 60_000)
        : Math.max(timeout ?? 30_000, 1)
    )
  })

  try {
    const encodedBody = await Promise.race([bodyBase64(request), aborted, deadline])
    const payload: ProxiedRequestInput = {
      requestId: id,
      url: request.url,
      method: request.method,
      headers: headerRecord(request.headers),
      bodyBase64: encodedBody,
      timeoutMs: timeout,
      redirect: request.redirect,
      ...(blockPrivateHosts ? { blockPrivate: true } : {}),
      ...(downloadPolicy ? { downloadPolicy } : {}),
      ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
      ...(bypassProxy ? { bypassProxy: true } : {}),
    }
    // Reserved before the request is sent, so a cancel that overtakes the
    // request still stops it.
    const preparation = invoke<string>("proxy_http_prepare", { requestId: id }).then((token) => {
      admissionToken = token
      // Aborted or timed out meanwhile: nobody is left to use the reservation.
      if (settled) cancelNative()
      return token
    })
    payload.admissionToken = await Promise.race([preparation, aborted, deadline])
    const native = invoke<ProxiedRequestOutput>("proxy_http_request", { input: payload })
    const result = await Promise.race([native, aborted, deadline])
    const responseHeaders = new Headers(result.headers)
    const response = new Response(nullBodyFor(result.status, request.method, result.bodyBase64), {
      status: result.status,
      headers: responseHeaders,
    })
    describeResponse(response, request.url, result.url)
    if (typeof result.headersMs === "number") {
      setResponseTimingMeta(response, { headersMs: result.headersMs })
    }
    return response
  } catch (error) {
    if (
      error !== null &&
      typeof error === "object" &&
      "name" in error &&
      (error.name === "AbortError" || error.name === "TimeoutError")
    ) {
      throw error
    }
    const message = error instanceof Error ? error.message : String(error)
    if (
      maxResponseBytes !== undefined &&
      message.includes("response body exceeds proxy bridge byte limit")
    ) {
      throw new ResponseTooLargeError(maxResponseBytes)
    }
    throw new Error(`Proxy request failed: ${message}`, { cause: error })
  } finally {
    settled = true
    if (timer !== undefined) clearTimeout(timer)
    request.signal.removeEventListener("abort", onAbort)
  }
}

/** Cancel on an oversized declared length as well as a streamed overflow. */
export async function readBrowserResponseBytes(response: Response, limit: number, method?: string) {
  try {
    return await readBytesBounded(response, limit, { method })
  } catch (error) {
    if (!response.body?.locked) await response.body?.cancel().catch(() => {})
    throw error
  }
}

async function browserFetch(
  input: RequestInfo | URL,
  init: ProxyFetchOptions = {}
): Promise<Response> {
  const {
    timeout,
    blockPrivateHosts,
    downloadPolicy,
    maxResponseBytes,
    bypassProxy: _bypassProxy,
    ...requestInit
  } = init
  if (downloadPolicy) throw new Error("download_policy_unsupported")
  const request = typeof Request !== "undefined" && input instanceof Request ? input : undefined
  if (blockPrivateHosts) {
    if (!evaluateFetchTarget(request?.url ?? String(input)).allowed)
      throw new Error("private_host_blocked")
    const redirect = requestInit.redirect ?? request?.redirect
    if (!redirect || redirect === "follow") requestInit.redirect = "error"
  }
  if (!timeout && maxResponseBytes === undefined) return fetch(input, requestInit)

  const method = requestInit.method ?? request?.method
  const signal = requestInit.signal === undefined ? request?.signal : requestInit.signal
  if (signal?.aborted) throw signal.reason ?? abortError()
  const timeoutController = timeout ? new AbortController() : undefined
  const timer = timeoutController
    ? setTimeout(() => timeoutController.abort(timeoutError()), timeout)
    : undefined
  let fetchSignal: AbortSignal | undefined = signal ?? undefined
  let detachFallback: (() => void) | undefined
  if (timeoutController) {
    if (signal) {
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
        // Keep caller `signal` live even when returning a streaming Response
        // after headers resolve and `timer` is cleared.
        fetchSignal = AbortSignal.any([signal, timeoutController.signal])
      } else {
        const combined = new AbortController()
        const onCallerAbort = () => combined.abort(signal.reason ?? abortError())
        const onTimeoutAbort = () =>
          combined.abort(timeoutController.signal.reason ?? timeoutError())
        signal.addEventListener("abort", onCallerAbort, { once: true })
        timeoutController.signal.addEventListener("abort", onTimeoutAbort, { once: true })
        detachFallback = () => {
          signal.removeEventListener("abort", onCallerAbort)
          timeoutController.signal.removeEventListener("abort", onTimeoutAbort)
        }
        fetchSignal = combined.signal
      }
    } else {
      fetchSignal = timeoutController.signal
    }
  }
  let returnedStreaming = false
  try {
    const response = await fetch(
      input,
      fetchSignal ? { ...requestInit, signal: fetchSignal } : requestInit
    )
    if (maxResponseBytes === undefined || response.body === null) {
      returnedStreaming = true
      return response
    }
    const bytes = await readBrowserResponseBytes(response, maxResponseBytes, method)
    if (fetchSignal?.aborted) throw fetchSignal.reason ?? abortError()
    const body = isBodylessResponse(response, method) ? null : (bytes as Uint8Array<ArrayBuffer>)
    return responseWithBody(response, body)
  } catch (error) {
    timeoutController?.abort()
    throw error
  } finally {
    clearTimeout(timer)
    if (!returnedStreaming) detachFallback?.()
  }
}

/** Create the canonical proxy-aware fetch implementation. */
export function createProxyFetch() {
  return async (input: RequestInfo | URL, init?: ProxyFetchOptions): Promise<Response> => {
    const limit = init?.maxResponseBytes
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0))
      throw new RangeError("invalid_response_byte_limit")
    if (!isTauri()) return browserFetch(input, init)
    return tauriProxiedFetch(input, init)
  }
}

export const proxyFetch = createProxyFetch()
export default proxyFetch
