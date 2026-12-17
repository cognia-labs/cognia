"use client"

/**
 * Pinned-fetch (P0.2) — HTTPS request helper that routes through the native
 * Capacitor HTTP plugin when available so we can trust the desktop server's
 * self-signed certificate.
 *
 * # Why this exists
 *
 * After M2.9 the companion server terminates HTTPS with a self-signed cert
 * (`crates/cognia-companion-connectivity/src/tls.rs`). The browser-level
 * `fetch` and `WebSocket` rely on the OS trust store, which won't accept that
 * cert.
 *
 * On Capacitor we use `@capacitor/core`'s `CapacitorHttp` plugin which runs
 * on the native HTTP stack. Stock Capacitor does not implement pinning;
 * a custom bridge must attest support before receiving pinning options.
 *
 * # Current trust model (honest)
 *
 * - **Web / dev** (`!isCapacitor`): uses the platform `fetch` — plain HTTP
 *   only, or HTTPS with OS trust. Cannot reach the desktop's self-signed
 *   cert; mobile dev runs against a separate dev server.
 * - **Capacitor LAN**: `serverTrustMode: "pinned"` plus the exact SHA-256
 *   SPKI fingerprint accepted during pairing. A native implementation that
 *   cannot enforce this contract must fail the request; self-signed trust
 *   without identity binding is never selected after pairing.
 * - **Capacitor tunnel** (cloudflared): `serverTrustMode: "default"`.
 *   Standard OS trust chain since Cloudflare issues a real cert.
 *
 * # WebSocket boundary
 *
 * Stock Capacitor does not provide SPKI-pinned WebSockets. A self-signed LAN
 * host therefore cannot be treated as WS-capable until a native transport
 * explicitly attests that it enforces the accepted fingerprint. Public-PKI
 * WSS remains available through the browser stack.
 */

// CapacitorHttp shim — types + runtime detector are owned by the
// connectivity layer so the LAN scanner, healthz probe, and this fetch
// wrapper all speak the same plugin shape.
import { isTauri } from "@/lib/platform/detect"
import {
  getCapacitorHttp,
  requestCapacitorHttp,
  serializeCapacitorRequestBody,
  decodeCapacitorResponseBody,
  waitForCapacitorResult,
  type CapacitorHttpPlugin,
  type CapacitorHttpRequest,
} from "@/lib/connectivity/capacitor-http"

/** Error code for a pinned request the native HTTP stack cannot enforce. */
export const NATIVE_SPKI_PINNING_UNAVAILABLE = "native_spki_pinning_unavailable"

/** Error code for a size-capped request the native HTTP stack cannot enforce. */
export const NATIVE_RESPONSE_BYTE_LIMIT_UNAVAILABLE = "native_response_byte_limit_unavailable"

/**
 * A pinned request was refused before it left the device because the native
 * HTTP transport cannot attest SPKI enforcement. Retrying the same request can
 * never succeed on this build; a caller that has another authenticated route
 * (the relay data lane, ADR-0170) should take it instead.
 */
export class NativePinningUnavailableError extends Error {
  override name = "NativePinningUnavailableError"
  readonly code = NATIVE_SPKI_PINNING_UNAVAILABLE

  constructor() {
    super(
      `${NATIVE_SPKI_PINNING_UNAVAILABLE}: the native HTTP transport cannot attest SPKI enforcement`
    )
  }
}

/**
 * A size-bounded request was refused before it left the device because stock
 * CapacitorHttp buffers and base64-encodes the entire response natively before
 * JS size limits can run.
 */
export class NativeResponseByteLimitUnavailableError extends Error {
  override name = "NativeResponseByteLimitUnavailableError"
  readonly code = NATIVE_RESPONSE_BYTE_LIMIT_UNAVAILABLE

  constructor() {
    super(
      `${NATIVE_RESPONSE_BYTE_LIMIT_UNAVAILABLE}: the native HTTP transport cannot attest response byte-limit enforcement`
    )
  }
}

/**
 * One attestation per plugin instance: what the native stack can enforce does
 * not change while the process runs, and asking costs a bridge round trip.
 */
const attestations = new WeakMap<
  CapacitorHttpPlugin,
  Promise<{ spkiPinning: boolean; responseByteLimit: boolean }>
>()

function readNativeSecurityCapabilities(
  cap: CapacitorHttpPlugin | null
): Promise<{ spkiPinning: boolean; responseByteLimit: boolean }> {
  if (!cap || typeof cap.getSecurityCapabilities !== "function") {
    return Promise.resolve({ spkiPinning: false, responseByteLimit: false })
  }
  const cached = attestations.get(cap)
  if (cached) return cached
  const attest = (async () => {
    try {
      const capabilities = await cap.getSecurityCapabilities!()
      return {
        spkiPinning: capabilities?.spkiPinning === true,
        responseByteLimit: capabilities?.responseByteLimit === true,
      }
    } catch {
      return { spkiPinning: false, responseByteLimit: false }
    }
  })()
  attestations.set(cap, attest)
  return attest
}

/**
 * Whether the native HTTP transport attests SPKI pinning.
 *
 * A Capacitor plugin proxy answers every property name with a function, so an
 * attestation method the native side never registered is not `undefined` — it
 * is a call that rejects with "not implemented on android". That rejection is
 * the answer "no", not an error to surface: the request it would have guarded
 * must fail closed exactly as if the method were absent.
 */
export function nativeSpkiPinningAttested(
  cap: CapacitorHttpPlugin | null = getCapacitorHttp()
): Promise<boolean> {
  return readNativeSecurityCapabilities(cap).then((caps) => caps.spkiPinning)
}

/**
 * Whether the native HTTP transport attests streaming response byte-limit
 * enforcement before buffering/encoding the response payload.
 */
export function nativeResponseByteLimitAttested(
  cap: CapacitorHttpPlugin | null = getCapacitorHttp()
): Promise<boolean> {
  return readNativeSecurityCapabilities(cap).then((caps) => caps.responseByteLimit)
}

/**
 * Whether `pinnedFetch` would send a request to `url` as a native pinned
 * request. Synchronous so a caller can skip the attestation round trip (and
 * its await) entirely off Capacitor, where nothing is ever pinned, and for
 * tunnel hosts, which present a publicly trusted certificate.
 */
export interface TrustModeOptions {
  /** Host-reported public-CA tunnel origin (e.g. named Cloudflared tunnel or Dev Tunnel). */
  tunnelBaseUrl?: string | null
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

/**
 * Whether `url` terminates TLS at a publicly trusted tunnel CA (ADR-0235):
 * - Quick Cloudflared tunnels (`*.trycloudflare.com`)
 * - Microsoft Dev Tunnels / VS Code Tunnels (`*.devtunnels.ms`)
 * - Any Host-reported `tunnelBaseUrl` (including custom-domain named Cloudflared tunnels)
 */
export function isPublicCaTunnelUrl(url: string, tunnelBaseUrl?: string | null): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "https:") return false
    if (/\.(?:trycloudflare\.com|devtunnels\.ms)$/i.test(parsed.hostname)) {
      return true
    }
    if (tunnelBaseUrl && sameOrigin(url, tunnelBaseUrl)) {
      return true
    }
  } catch {
    return false
  }
  return false
}

export function usesNativePinnedRoute(
  url: string,
  serverFingerprint: string | undefined,
  options?: TrustModeOptions
): boolean {
  if (!getCapacitorHttp()) return false
  return pickTrustMode(url, Boolean(serverFingerprint), options) === "pinned"
}

/**
 * Whether `pinnedFetch(url)` can add a non-safelisted request header without
 * the browser sending a CORS preflight first: the native HTTP stack has no
 * CORS at all, nor does a runtime with no document (a Node brain or CLI, whose
 * `fetch` never preflights), and a same-origin request is never preflighted.
 * Anything else (a browser or desktop webview calling another origin) depends
 * on the server's `Access-Control-Allow-Headers`, which an older server may
 * lack.
 */
export function sendsWithoutCorsPreflight(url: string): boolean {
  if (getCapacitorHttp()) return true
  // Every browsing context, window or worker, has a `location`; only a
  // runtime outside the browser has none.
  const scope = globalThis as { location?: { origin?: unknown } }
  if (scope.location === undefined) return true
  const documentOrigin = scope.location.origin
  if (typeof documentOrigin !== "string" || documentOrigin === "null") return false
  try {
    return new URL(url).origin === documentOrigin
  } catch {
    return false
  }
}

/**
 * True when a request to `url` would need SPKI pinning that this native build
 * cannot provide, so `pinnedFetch` is guaranteed to refuse it.
 */
export async function isPinnedRouteUnavailable(
  url: string,
  serverFingerprint: string | undefined,
  options?: TrustModeOptions
): Promise<boolean> {
  if (!usesNativePinnedRoute(url, serverFingerprint, options)) return false
  return !(await nativeSpkiPinningAttested())
}

export function pickTrustMode(
  url: string,
  hasPinnedFingerprint: boolean,
  options?: TrustModeOptions
): "default" | "self-signed" | "pinned" {
  // Public-CA tunnel hosts present a publicly trusted certificate — use OS CA validation.
  if (isPublicCaTunnelUrl(url, options?.tunnelBaseUrl)) {
    return "default"
  }
  return hasPinnedFingerprint ? "pinned" : "default"
}

export interface PinnedFetchInit extends Omit<RequestInit, "body"> {
  /** Remaining RPC deadline for the native HTTP hop. */
  timeoutMs?: number
  body?: BodyInit | null
  /** Ask the native bridge for base64 so raw media bytes survive serialization. */
  binaryResponse?: boolean
  /** Maximum response bytes the native transport must enforce before buffering. */
  maxResponseBytes?: number
  /** Pinned SHA-256 SPKI fingerprint (lower-case hex) from the pair payload. */
  serverFingerprint?: string
  /** Host-reported public-CA tunnel origin (ADR-0235) for trust-mode selection. */
  tunnelBaseUrl?: string | null
  /** Test seam for desktop Rust SPKI-pinned HTTP invocation. */
  desktopInvoke?: (
    cmd: string,
    args: Record<string, unknown>
  ) => Promise<DesktopPinnedFetchResponse>
}

export interface DesktopPinnedFetchResponse {
  status: number
  headers: Array<[string, string]>
  bodyBase64: string
}

function encodeBytesBase64(bytes: Uint8Array): string {
  let binary = ""
  const stride = 0x8000
  for (let i = 0; i < bytes.length; i += stride) {
    binary += String.fromCharCode(...bytes.subarray(i, i + stride))
  }
  return btoa(binary)
}

function decodeBase64Bytes(encoded: string): Uint8Array {
  if (!encoded) return new Uint8Array(0)
  const binary = atob(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function flattenHeaders(headers: HeadersInit | undefined): Array<[string, string]> {
  if (!headers) return []
  const pairs: Array<[string, string]> = []
  if (headers instanceof Headers) {
    headers.forEach((value, key) => pairs.push([key, value]))
  } else if (Array.isArray(headers)) {
    for (const [key, value] of headers) pairs.push([key, value])
  } else {
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined) pairs.push([key, String(value)])
    }
  }
  return pairs
}

async function serializeDesktopBody(
  url: string,
  init: PinnedFetchInit
): Promise<{ bodyBase64?: string; extraContentType?: string }> {
  const { body } = init
  if (body === undefined || body === null) return {}
  if (typeof body === "string") {
    return { bodyBase64: encodeBytesBase64(new TextEncoder().encode(body)) }
  }
  if (body instanceof ArrayBuffer) {
    return { bodyBase64: encodeBytesBase64(new Uint8Array(body)) }
  }
  if (ArrayBuffer.isView(body)) {
    return {
      bodyBase64: encodeBytesBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)),
    }
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    const buf = new Uint8Array(await body.arrayBuffer())
    return {
      bodyBase64: encodeBytesBase64(buf),
      ...(body.type ? { extraContentType: body.type } : {}),
    }
  }
  const req = new Request(url, { method: init.method ?? "POST", body })
  const buf = new Uint8Array(await req.arrayBuffer())
  return {
    bodyBase64: encodeBytesBase64(buf),
    ...(req.headers.get("content-type")
      ? { extraContentType: req.headers.get("content-type")! }
      : {}),
  }
}

async function desktopPinnedFetch(
  url: string,
  init: PinnedFetchInit,
  serverFingerprint: string
): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase()
  const headers = flattenHeaders(init.headers)
  const serialized = await serializeDesktopBody(url, init)
  if (
    serialized.extraContentType &&
    !headers.some(([name]) => name.toLowerCase() === "content-type")
  ) {
    headers.push(["content-type", serialized.extraContentType])
  }
  const invoke =
    init.desktopInvoke ??
    (async (cmd: string, args: Record<string, unknown>) => {
      const { localTransport } = await import("./transport-instance")
      return localTransport.call<DesktopPinnedFetchResponse>(cmd, args)
    })
  const resp = await waitForCapacitorResult(
    () =>
      invoke("companion_pinned_fetch", {
        request: {
          url,
          method,
          headers,
          ...(serialized.bodyBase64 !== undefined ? { bodyBase64: serialized.bodyBase64 } : {}),
          serverFingerprint,
          ...(init.maxResponseBytes !== undefined
            ? { maxResponseBytes: init.maxResponseBytes }
            : {}),
          timeoutMs: init.timeoutMs ?? 30_000,
        },
      }),
    { signal: init.signal, timeoutMs: init.timeoutMs ?? 30_000 }
  )
  if (init.redirect === "error" && [301, 302, 303, 307, 308].includes(resp.status))
    throw new TypeError("Redirect not allowed")
  const headerMap: Record<string, string> = Object.create(null)
  for (const [k, v] of resp.headers) {
    const name = k.toLowerCase()
    headerMap[name] = headerMap[name] === undefined ? v : headerMap[name] + ", " + v
  }
  const BODYLESS_STATUSES = new Set([101, 103, 204, 205, 304])
  const rawBytes =
    BODYLESS_STATUSES.has(resp.status) || method === "HEAD"
      ? new Uint8Array(0)
      : decodeBase64Bytes(resp.bodyBase64)
  if (init.maxResponseBytes !== undefined && rawBytes.byteLength > init.maxResponseBytes)
    throw new Error("Response exceeds byte limit")
  return buildResponseLike(
    resp.status,
    headerMap,
    init.binaryResponse ? rawBytes : new TextDecoder().decode(rawBytes),
    url
  )
}

/**
 * Fetch wrapper that enforces SPKI pinning on both Capacitor (`CapacitorHttp`)
 * and Desktop Tauri (Rust `companion_pinned_fetch` over `rustls`), uses system
 * CA validation for public-CA tunnels (quick/named Cloudflared & Dev Tunnels),
 * and falls through to platform `fetch` elsewhere.
 *
 * Returns a standard `Response` so the caller code shape is unchanged.
 */
export async function pinnedFetch(url: string, init: PinnedFetchInit = {}): Promise<Response> {
  if (init.signal?.aborted)
    throw init.signal.reason ?? new DOMException("Request aborted", "AbortError")
  const trustMode = pickTrustMode(url, Boolean(init.serverFingerprint), {
    tunnelBaseUrl: init.tunnelBaseUrl,
  })
  const cap = getCapacitorHttp()
  if (!cap) {
    // Desktop Tauri enforces SPKI pinning through the native Rust proxy rather
    // than silently stripping `serverFingerprint` to unpinned WebView `fetch()`.
    if (
      trustMode === "pinned" &&
      init.serverFingerprint &&
      /^https:\/\//i.test(url) &&
      (init.desktopInvoke !== undefined || isTauri())
    ) {
      return desktopPinnedFetch(url, init, init.serverFingerprint)
    }
    // Web / dev / public-CA tunnel path — strip non-standard options before
    // delegating to platform fetch, while honoring timeoutMs and maxResponseBytes.
    const {
      timeoutMs,
      serverFingerprint: _unused,
      binaryResponse: _binaryResponse,
      maxResponseBytes,
      tunnelBaseUrl: _tunnelBaseUrl,
      desktopInvoke: _desktopInvoke,
      ...standard
    } = init
    void _binaryResponse
    void _unused
    void _tunnelBaseUrl
    void _desktopInvoke
    const method = (standard.method ?? "GET").toUpperCase()
    let controller: AbortController | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let fetchSignal = standard.signal ?? undefined
    if (timeoutMs !== undefined && timeoutMs > 0) {
      controller = new AbortController()
      timer = setTimeout(
        () => controller!.abort(new DOMException("Request timed out", "TimeoutError")),
        timeoutMs
      )
      if (standard.signal) {
        if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
          fetchSignal = AbortSignal.any([standard.signal, controller.signal])
        } else {
          standard.signal.addEventListener(
            "abort",
            () => controller!.abort(standard.signal?.reason),
            { once: true }
          )
          fetchSignal = controller.signal
        }
      } else {
        fetchSignal = controller.signal
      }
    }
    try {
      const response = await fetch(url, {
        ...standard,
        ...(fetchSignal ? { signal: fetchSignal } : {}),
      })
      if (maxResponseBytes === undefined) return response
      const contentLengthHeader = response.headers?.get?.("content-length")
      if (contentLengthHeader) {
        const declared = Number(contentLengthHeader)
        if (Number.isFinite(declared) && declared > maxResponseBytes) {
          void response.body?.cancel?.().catch(() => undefined)
          throw new Error("Response exceeds byte limit")
        }
      }
      if (!response.body || typeof response.body.getReader !== "function") {
        const buf = new Uint8Array(await response.arrayBuffer())
        if (buf.byteLength > maxResponseBytes) throw new Error("Response exceeds byte limit")
        const bodyless =
          new Set([101, 103, 204, 205, 304]).has(response.status) || method === "HEAD"
        return new Response(bodyless ? null : buf, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        })
      }
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          total += value.byteLength
          if (total > maxResponseBytes) {
            await reader.cancel().catch(() => undefined)
            throw new Error("Response exceeds byte limit")
          }
          chunks.push(value)
        }
      } finally {
        reader.releaseLock()
      }
      const merged = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
      }
      const bodyless = new Set([101, 103, 204, 205, 304]).has(response.status) || method === "HEAD"
      return new Response(bodyless ? null : merged, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  const method = (init.method ?? "GET").toUpperCase() as CapacitorHttpRequest["method"]
  if (trustMode === "pinned") {
    const attested = await waitForCapacitorResult(() => nativeSpkiPinningAttested(cap), {
      signal: init.signal,
      timeoutMs: init.timeoutMs ?? 30_000,
    })
    if (!attested) throw new NativePinningUnavailableError()
  }
  if (init.maxResponseBytes !== undefined) {
    const boundedAttested = await waitForCapacitorResult(
      () => nativeResponseByteLimitAttested(cap),
      {
        signal: init.signal,
        timeoutMs: init.timeoutMs ?? 30_000,
      }
    )
    if (!boundedAttested) throw new NativeResponseByteLimitUnavailableError()
  }

  const body = await waitForCapacitorResult(
    () => serializeCapacitorRequestBody(new Request(url, init)),
    {
      signal: init.signal,
      timeoutMs: init.timeoutMs ?? 30_000,
    }
  )

  const disableRedirects = init.redirect === "manual" || init.redirect === "error"
  const resp = await requestCapacitorHttp(
    cap,
    {
      url,
      method,
      ...body,
      serverTrustMode: trustMode,
      ...(trustMode === "pinned" ? { serverFingerprint: init.serverFingerprint } : {}),
      ...(disableRedirects ? { disableRedirects: true } : {}),
      ...(init.maxResponseBytes !== undefined ? { maxResponseBytes: init.maxResponseBytes } : {}),
      responseType: init.binaryResponse ? "blob" : "text",
      connectTimeout: 30_000,
      readTimeout: init.timeoutMs ?? 30_000,
    },
    { signal: init.signal, timeoutMs: init.timeoutMs ?? 30_000 }
  )

  if (init.redirect === "error" && resp.status >= 300 && resp.status < 400) {
    throw new TypeError("Redirect not allowed")
  }

  return buildResponseLike(
    resp.status,
    resp.headers,
    decodeCapacitorResponseBody(resp, init.binaryResponse, method),
    resp.url || url
  )
}

/**
 * Build a `Response`-shaped object without depending on the global
 * `Response` constructor (jsdom doesn't ship it). Covers the subset of
 * `Response` that callers in this codebase actually use: `ok`, `status`,
 * `statusText`, `headers.get`, `text()`, `json()`.
 */
function buildResponseLike(
  status: number,
  headers: Record<string, string>,
  data: unknown,
  url = ""
): Response {
  let cachedText: string | undefined
  const readText = (): string => {
    if (cachedText === undefined) {
      cachedText =
        data === null
          ? ""
          : ArrayBuffer.isView(data)
            ? new TextDecoder().decode(data)
            : typeof data === "string"
              ? data
              : JSON.stringify(data)
    }
    return cachedText
  }
  let cachedBytes: ArrayBuffer | undefined
  const readBytes = (): ArrayBuffer => {
    if (!cachedBytes) {
      cachedBytes =
        data instanceof ArrayBuffer
          ? data
          : ArrayBuffer.isView(data)
            ? (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer)
            : new TextEncoder().encode(readText()).buffer
    }
    return cachedBytes
  }
  const lowerHeaders: Record<string, string> = Object.create(null)
  for (const [k, v] of Object.entries(headers)) {
    lowerHeaders[k.toLowerCase()] = v
  }
  const responseLike = {
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    url,
    headers: {
      get(name: string): string | null {
        return lowerHeaders[name.toLowerCase()] ?? null
      },
    },
    text: async () => readText(),
    json: async () => JSON.parse(readText()),
    arrayBuffer: async () => readBytes(),
  }
  return responseLike as unknown as Response
}
