/**
 * Shared hop-by-hop guarded HTTP redirect loop, blocked-target error detection,
 * final-URL sanitization, and abort-race helper for the Web Reader and sibling
 * URL fetchers (`configured-reader`, `types`, `jina`, `fetch-package`,
 * `fetch-preview`).
 *
 * Centralizing these guarantees ensures every manual redirect loop:
 * - follows ONLY Fetch Standard redirect statuses (301, 302, 303, 307, 308),
 * - rejects opaque redirects, credentialed redirects, and private/loopback hops,
 * - strips credential/Host/Referer headers on cross-origin hops,
 * - rewrites method/body per Fetch Standard §4.4 (301/302 POST→GET, 303→GET),
 * - maps socket/DNS private-IP rejections (`PrivateAddressError` / Tauri
 *   `block_private` refusals) to terminal `"blocked"` instead of fallback-eligible
 *   `"network"`.
 */

import { isResponseTooLarge } from "@cognia/web-search/bounded-response"
import { isTimeoutLike } from "@cognia/web-search/operation-policy"
import { evaluateFetchTarget, FetchTargetBlockedError } from "@/lib/web/fetch-guard"

/** Fetch Standard redirect statuses (§4.4 HTTP-redirect fetch). */
export const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

export function isRedirectStatus(status: number): boolean {
  return REDIRECT_STATUSES.has(status)
}

/**
 * Compare two URLs after WHATWG normalization (ignoring `#fragment`), so
 * canonicalization such as `https://example.com` vs `https://example.com/`
 * is not misreported as an HTTP redirect.
 */
export function sameNormalizedUrl(a: string, b: string): boolean {
  if (a === b) return true
  try {
    const ua = new URL(a)
    const ub = new URL(b)
    ua.hash = ""
    ub.hash = ""
    return ua.href === ub.href
  } catch {
    return false
  }
}

/** True when a URL carries embedded `user:pass@` credentials. */
export function isCredentialedUrl(url: URL): boolean {
  return Boolean(url.username || url.password)
}

const CREDENTIAL_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "cookie2",
  "www-authenticate",
  "referer",
  "host",
  "x-api-key",
  "api-key",
  "apikey",
  "api_key",
  "access-token",
  "access_token",
  "private-token",
])

const CREDENTIAL_HEADER_MARKER =
  /(?:auth|token|secret|key|session|cookie|password|signature|credential)/i

/**
 * Strip credential-bearing headers, `Host`, and `Referer` before following a
 * cross-origin redirect, mirroring Rust's `strip_credential_headers` in
 * `crates/cognia-net/src/guarded_http.rs`.
 */
export function stripCrossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => {
      const lower = name.toLowerCase()
      return !CREDENTIAL_HEADER_NAMES.has(lower) && !CREDENTIAL_HEADER_MARKER.test(lower)
    })
  )
}

/**
 * True when an error (or any `.cause` in its chain up to depth 8) represents
 * an SSRF / private-address block from:
 * - JS URL guard (`FetchTargetBlockedError`),
 * - CLI DNS-pinning lookup (`PrivateAddressError` / `code: "EPRIVATEADDRESS"`), or
 * - Tauri Rust `guarded_http` / `proxy_http_request` private-host refusal.
 *
 * These must ALWAYS be treated as terminal `"blocked"`, never as fallback-eligible
 * `"network"` (which would exfiltrate internal URLs to third-party readers).
 */
function isPrivateHostMessage(raw: string): boolean {
  const lower = raw.toLowerCase()
  if (
    lower.includes("private_host_blocked") ||
    lower.includes("resolves to a non-public address")
  ) {
    return true
  }
  // Rust `guarded_http.rs` uses the same prefix for transient NXDOMAIN / offline
  // DNS resolution failures (`(DNS resolution failed)` / `(DNS resolution timed out)`),
  // which are ordinary network errors rather than SSRF target blocks.
  if (
    lower.includes("refusing to fetch a private/loopback address") &&
    !lower.includes("(dns resolution failed)") &&
    !lower.includes("(dns resolution timed out)")
  ) {
    return true
  }
  return false
}

export function isBlockedTargetError(error: unknown): boolean {
  let cur: unknown = error
  for (let depth = 0; depth < 8 && cur != null; depth++) {
    if (cur instanceof FetchTargetBlockedError) return true
    if (typeof cur === "object") {
      const rec = cur as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown }
      if (rec.code === "EPRIVATEADDRESS" || rec.name === "PrivateAddressError") return true
      if (typeof rec.message === "string" && isPrivateHostMessage(rec.message)) {
        return true
      }
      cur = rec.cause
      continue
    }
    if (typeof cur === "string" && isPrivateHostMessage(cur)) {
      return true
    }
    break
  }
  return false
}

/**
 * Validate an untrusted `finalUrl` reported by a third-party reader service
 * (Jina `URL Source:`, TinyFish `final_url`, etc.) before surfacing it to the
 * caller or UI. Only returns a normalized `http:`/`https:`, non-credentialed,
 * guard-allowed URL that actually differs from `requestedUrl`.
 */
export function sanitizeReportedFinalUrl(
  candidate: string | undefined,
  requestedUrl: string,
  options: { allowPrivateHosts?: boolean } = {}
): string | undefined {
  if (!candidate || typeof candidate !== "string") return undefined
  try {
    const parsed = new URL(candidate.trim())
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
    if (isCredentialedUrl(parsed)) return undefined
    if (
      !evaluateFetchTarget(parsed.toString(), {
        allowPrivateHosts: options.allowPrivateHosts === true,
      }).allowed
    ) {
      return undefined
    }
    if (sameNormalizedUrl(parsed.toString(), requestedUrl)) return undefined
    return parsed.toString()
  } catch {
    return undefined
  }
}

/**
 * Race `promise` against an `AbortSignal`, suppressing unhandled rejections
 * if the signal fires before a hung promise settles and always detaching the
 * abort listener in `finally`.
 */
export async function raceWithAbortSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  promise.catch(() => {})
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    return await Promise.race([promise, aborted])
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}

export interface GuardedRedirectRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
}

export interface GuardedRedirectOptions {
  allowPrivateHosts?: boolean
  maxRedirects?: number
  transportManualRedirects?: boolean
  /** Optional prefix used in diagnostic messages (e.g. `"Jina Reader"`). */
  label?: string
  /** Optional extra fetch init properties forwarded on every hop (e.g. proxyFetch options). */
  extraInit?: Record<string, unknown>
}

export type GuardedRedirectResult =
  | { ok: true; response: Response; finalUrl: string }
  | { ok: false; reason: "blocked" | "timeout" | "too-large" | "network"; error: string }

const DEFAULT_MAX_REDIRECTS = 5

const ENTITY_HEADER_RE =
  /^(content-length|content-type|content-encoding|content-language|content-location|transfer-encoding)$/i

export async function fetchGuardedRedirects(
  request: GuardedRedirectRequest,
  fetchImpl: typeof fetch,
  options: GuardedRedirectOptions = {}
): Promise<GuardedRedirectResult> {
  const allowPrivateHosts = options.allowPrivateHosts === true
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  const prefix = options.label ? `${options.label} ` : ""

  let currentUrl = request.url
  let method = request.method ?? "GET"
  let body = request.body
  let hopHeaders = request.headers ? { ...request.headers } : undefined

  for (let hop = 0; ; hop++) {
    let res: Response
    try {
      const init: RequestInit & Record<string, unknown> = {
        ...(options.extraInit ?? {}),
        method,
        ...(hopHeaders ? { headers: hopHeaders } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
        redirect: "manual",
      }
      res = await fetchImpl(currentUrl, init)
    } catch (error) {
      if (request.signal?.aborted) throw error
      if (isResponseTooLarge(error)) {
        return { ok: false, reason: "too-large", error: error.message }
      }
      // Check blocked-target errors BEFORE `isTimeoutLike`: Rust's guarded
      // transport embeds the target URL in its private-host refusal message, so
      // a rebinding URL containing the word "timeout" must still fail closed as
      // terminal `"blocked"`, never fallback-eligible `"timeout"`.
      if (isBlockedTargetError(error)) {
        return {
          ok: false,
          reason: "blocked",
          error: error instanceof Error ? error.message : String(error),
        }
      }
      if (isTimeoutLike(error)) {
        return {
          ok: false,
          reason: "timeout",
          error: error instanceof Error ? error.message : String(error),
        }
      }
      // Only rethrow genuine AbortError instances when the caller's signal is
      // not aborted; transport network errors whose message happens to say
      // "aborted" (e.g. ECONNABORTED) belong in structured `"network"` failures.
      if (
        error !== null &&
        typeof error === "object" &&
        "name" in error &&
        (error as { name?: unknown }).name === "AbortError"
      ) {
        throw error
      }
      return {
        ok: false,
        reason: "network",
        error: error instanceof Error ? error.message : String(error),
      }
    }

    if (request.signal?.aborted) {
      await res.body?.cancel?.().catch(() => {})
      throw request.signal.reason ?? new DOMException("Aborted", "AbortError")
    }

    if (res.type === "opaqueredirect") {
      await res.body?.cancel?.().catch(() => {})
      return {
        ok: false,
        reason: "blocked",
        error: `${prefix}redirect target cannot be verified on this transport (opaque redirect); request was not replayed`,
      }
    }

    const location = isRedirectStatus(res.status) ? res.headers?.get?.("location") : null
    if (!location) {
      if (res.url && !sameNormalizedUrl(res.url, currentUrl)) {
        if (options.transportManualRedirects === false && !allowPrivateHosts) {
          await res.body?.cancel?.().catch(() => {})
          return {
            ok: false,
            reason: "blocked",
            error: `${prefix}transport followed redirect to ${res.url} without hop-by-hop verification`,
          }
        }
        let parsedFinal: URL | null = null
        try {
          parsedFinal = new URL(res.url)
        } catch {
          parsedFinal = null
        }
        if (parsedFinal && isCredentialedUrl(parsedFinal)) {
          await res.body?.cancel?.().catch(() => {})
          return {
            ok: false,
            reason: "blocked",
            error: `${prefix}redirect to a credentialed URL`,
          }
        }
        if (!evaluateFetchTarget(res.url, { allowPrivateHosts }).allowed) {
          await res.body?.cancel?.().catch(() => {})
          return {
            ok: false,
            reason: "blocked",
            error: `${prefix}redirected to a blocked target: ${res.url}`,
          }
        }
        return { ok: true, response: res, finalUrl: res.url }
      }
      return { ok: true, response: res, finalUrl: currentUrl }
    }

    await res.body?.cancel?.().catch(() => {})
    if (hop >= maxRedirects) {
      return { ok: false, reason: "blocked", error: `${prefix}too many redirects` }
    }

    let next: URL
    try {
      next = new URL(location, currentUrl)
    } catch {
      return { ok: false, reason: "blocked", error: `${prefix}redirect to an invalid URL` }
    }
    if (isCredentialedUrl(next)) {
      return { ok: false, reason: "blocked", error: `${prefix}redirect to a credentialed URL` }
    }
    if (!evaluateFetchTarget(next.toString(), { allowPrivateHosts }).allowed) {
      return {
        ok: false,
        reason: "blocked",
        error: `${prefix}redirected to a blocked target: ${next.toString()}`,
      }
    }

    if (hopHeaders && next.origin !== new URL(currentUrl).origin) {
      hopHeaders = stripCrossOriginHeaders(hopHeaders)
    }

    // Fetch Standard §4.4 (HTTP-redirect fetch):
    // - 301 / 302 rewrite POST → GET
    // - 303 rewrites any method other than GET / HEAD → GET
    // - 307 / 308 preserve both method and body
    if (
      ((res.status === 301 || res.status === 302) && method === "POST") ||
      (res.status === 303 && method !== "GET" && method !== "HEAD")
    ) {
      method = "GET"
      body = undefined
      if (hopHeaders) {
        hopHeaders = Object.fromEntries(
          Object.entries(hopHeaders).filter(([name]) => !ENTITY_HEADER_RE.test(name))
        )
      }
    }

    currentUrl = next.toString()
  }
}
