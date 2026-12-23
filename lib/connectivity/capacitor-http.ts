"use client"

/**
 * Shared CapacitorHttp helper for the connectivity layer.
 *
 * `CapacitorHttp` has a fetch/XHR interceptor that rewrites URLs to
 * `/_capacitor_http_interceptor_?u=...`. When the mobile app is loaded
 * via `server.url` (dev mode), those rewritten URLs land on the Next.js
 * dev server and 404 because they never reach the native bridge. Calling
 * `CapacitorHttp.request()` directly avoids the interceptor entirely.
 *
 * Both `lan-scanner.ts` (whoami probe) and `healthz.ts` use the same
 * primitive so a single place owns the bypass and request lifecycle.
 * Stock CapacitorHttp uses OS certificate trust; custom pinning requires
 * explicit native capability attestation at its caller.
 */

import { decodeBase64Bytes, encodeBytesBase64 } from "@cognia/web-search/bounded-response"

export interface CapacitorHttpResponse {
  data: unknown
  status: number
  headers: Record<string, string>
  url: string
  /** Set by Android CapacitorHttp when reading from HttpURLConnection.getErrorStream(). */
  error?: boolean
}

export interface CapacitorHttpRequest {
  url: string
  // WebDAV verbs (PROPFIND/MKCOL/COPY) are passed straight to the native HTTP
  // stack (OkHttp / URLSession), which accepts arbitrary method tokens.
  method?:
    "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS" | "PROPFIND" | "MKCOL" | "COPY"
  headers?: Record<string, string>
  params?: Record<string, string>
  data?: unknown
  dataType?: "file" | "formData"
  /** Custom bridge extension. Stock CapacitorHttp does not implement it. */
  serverTrustMode?: "default" | "self-signed" | "pinned"
  /** SHA-256 SPKI fingerprint required when serverTrustMode is `pinned`. */
  serverFingerprint?: string
  /** Read timeout in ms. */
  readTimeout?: number
  /** Connect timeout in ms. */
  connectTimeout?: number
  responseType?: "text" | "json" | "blob" | "arraybuffer" | "document"
  /** Disable automatic native HTTP redirects (supported by CapacitorHttp). */
  disableRedirects?: boolean
  /**
   * Custom bridge extension: maximum response bytes the native stack may buffer
   * before aborting the transfer. Stock CapacitorHttp does not enforce this and
   * must never be assumed to honor it without explicit capability attestation.
   */
  maxResponseBytes?: number
}

/**
 * One time budget for every step of a request: what is left of `timeoutMs`,
 * in whole milliseconds.
 */
export function requestBudget(timeoutMs: number): () => number {
  const end = performance.now() + timeoutMs
  return () => Math.max(0, Math.ceil(end - performance.now()))
}

/**
 * Cancel the JS wait and discard late results. A step whose time is already
 * used up never starts. Stock CapacitorHttp cannot cancel native I/O, so a
 * request that was sent may still take effect on the server; connect/read
 * timeouts bound how long it runs on.
 */
export function waitForCapacitorResult<T>(
  start: () => Promise<T>,
  options: { signal?: AbortSignal | null; timeoutMs?: number } = {}
): Promise<T> {
  const { signal, timeoutMs } = options
  const abortReason = () => signal?.reason ?? new DOMException("Request aborted", "AbortError")
  const timedOut = () => new DOMException("Request timed out", "TimeoutError")
  if (signal?.aborted) return Promise.reject(abortReason())
  if (timeoutMs !== undefined && timeoutMs <= 0) return Promise.reject(timedOut())
  return new Promise((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (error: boolean, value: unknown) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      if (error) reject(value)
      else resolve(value as T)
    }
    const onAbort = () => finish(true, abortReason())
    signal?.addEventListener("abort", onAbort, { once: true })
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => finish(true, timedOut()), timeoutMs)
    }
    try {
      start().then(
        (value) => finish(false, value),
        (error) => finish(true, error)
      )
    } catch (error) {
      finish(true, error)
    }
  })
}

export function requestCapacitorHttp(
  cap: CapacitorHttpPlugin,
  request: CapacitorHttpRequest,
  options: { signal?: AbortSignal | null; timeoutMs?: number } = {}
): Promise<CapacitorHttpResponse> {
  return waitForCapacitorResult(() => cap.request(request), options)
}

export interface CapacitorHttpPlugin {
  request(req: CapacitorHttpRequest): Promise<CapacitorHttpResponse>
  /**
   * Custom native bridge attestation. Stock CapacitorHttp does not implement
   * SPKI pinning or native response byte ceilings and must never be treated as
   * if it did merely because it ignores unknown request fields.
   */
  getSecurityCapabilities?(): Promise<{ spkiPinning: boolean; responseByteLimit?: boolean }>
}

export function getCapacitorHttp(): CapacitorHttpPlugin | null {
  if (typeof globalThis === "undefined") return null
  const w = globalThis as unknown as {
    Capacitor?: {
      isNativePlatform?: () => boolean
      Plugins?: { CapacitorHttp?: CapacitorHttpPlugin }
    }
  }
  if (!w.Capacitor?.isNativePlatform?.()) return null
  return w.Capacitor.Plugins?.CapacitorHttp ?? null
}

/**
 * Drive a GET request through CapacitorHttp with a bounded timeout +
 * caller-cancellable abort signal. Returns a normalised shape that
 * mirrors enough of `Response` for the connectivity layer's consumers.
 *
 * Returns `null` when the request fails for any reason (timeout, abort,
 * TLS rejection, network unreachable). Callers fall through to their
 * usual non-Capacitor path.
 */
export async function capacitorHttpGet(
  cap: CapacitorHttpPlugin,
  url: string,
  opts: {
    signal: AbortSignal
    timeoutMs: number
  }
): Promise<{ status: number; data: unknown } | null> {
  const { signal, timeoutMs } = opts
  try {
    const resp = await requestCapacitorHttp(
      cap,
      {
        url,
        method: "GET",
        connectTimeout: timeoutMs,
        readTimeout: timeoutMs,
        responseType: "text",
      },
      { signal, timeoutMs }
    )
    return { status: resp.status, data: resp.data }
  } catch {
    return null
  }
}

/**
 * Merge two AbortSignals into one. Prefers the platform `AbortSignal.any`
 * (Node 20.3+, recent browsers); falls back to the local signal in
 * environments without it, since every caller in this module also
 * checks `parent.aborted` between operations.
 *
 * Centralised here so `lan-scanner.ts` + `healthz.ts` share one
 * implementation instead of two near-identical copies.
 */
export function combineAbortSignals(parent: AbortSignal, local: AbortSignal): AbortSignal {
  type AbortSignalCtor = typeof AbortSignal & {
    any?: (signals: readonly AbortSignal[]) => AbortSignal
  }
  const ctor = AbortSignal as AbortSignalCtor
  if (typeof ctor.any === "function") {
    return ctor.any([parent, local])
  }
  // Fallback for iOS 16–17.3 WKWebView where AbortSignal.any is unavailable:
  // wire both signals onto a fresh controller so parent cancellation is never dropped.
  const combined = new AbortController()
  if (parent.aborted) {
    combined.abort(parent.reason)
    return combined.signal
  }
  if (local.aborted) {
    combined.abort(local.reason)
    return combined.signal
  }
  const onParent = () => {
    local.removeEventListener("abort", onLocal)
    combined.abort(parent.reason)
  }
  const onLocal = () => {
    parent.removeEventListener("abort", onParent)
    combined.abort(local.reason)
  }
  parent.addEventListener("abort", onParent, { once: true })
  local.addEventListener("abort", onLocal, { once: true })
  return combined.signal
}

/** Serialize a Fetch body once, including multipart boundaries and typed-array slices. */
export async function serializeCapacitorRequestBody(request: Request): Promise<{
  headers: Record<string, string>
  data?: string
  dataType?: "file"
}> {
  const headers: Record<string, string> = {}
  request.headers.forEach((value, key) => {
    headers[key] = value
  })
  if (request.body === null) return { headers }
  const contentType = (headers["content-type"] ?? "").toLowerCase()
  if (contentType.startsWith("text/") || contentType.includes("json")) {
    return { headers, data: await request.text() }
  }
  if (!contentType) headers["content-type"] = "application/octet-stream"
  const data = encodeBytesBase64(new Uint8Array(await request.arrayBuffer()))
  return { headers, data, dataType: "file" }
}

/** Native JSON responses are parsed even when blob was requested. */
export function decodeCapacitorResponseBody(
  response: Pick<CapacitorHttpResponse, "status" | "headers" | "data" | "error">,
  binaryResponse = false,
  method = "GET"
): string | Uint8Array<ArrayBuffer> | null {
  if (method === "HEAD" || [101, 103, 204, 205, 304].includes(response.status)) return null
  const contentType =
    Object.entries(response.headers).find(([key]) => key.toLowerCase() === "content-type")?.[1] ??
    ""
  const isNativeJson = contentType.toLowerCase().includes("application/json")
  if (binaryResponse && typeof response.data === "string") {
    // Android CapacitorHttp reads errorStream as plain text (not base64) and
    // sets `error: true` even when responseType is "blob". Return it verbatim
    // instead of throwing from atob().
    if (response.error === true) return response.data
    if (isNativeJson) {
      if (response.data === "") return ""
      // Stock @capacitor/android checks `contentType.contains("application/json")`
      // case-sensitively, so mixed-case `Application/JSON` falls through to base64
      // under responseType "blob". Decode it back to raw bytes only when it
      // decodes to valid JSON text (so iOS native-parsed JSON strings are kept).
      if (!contentType.includes("application/json")) {
        try {
          const bytes = decodeBase64Bytes(response.data)
          const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
          JSON.parse(text)
          return bytes
        } catch {
          return JSON.stringify(response.data)
        }
      }
      return JSON.stringify(response.data)
    }
    try {
      return decodeBase64Bytes(response.data)
    } catch {
      if (response.status >= 400) return response.data
      throw new Error("CapacitorHttp returned invalid base64 for binaryResponse")
    }
  }
  if (isNativeJson) {
    if (typeof response.data === "string") return response.data
    return JSON.stringify(response.data ?? null)
  }
  return typeof response.data === "string" ? response.data : JSON.stringify(response.data ?? null)
}
