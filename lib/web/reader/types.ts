/**
 * Shared types and bounded-HTTP helpers for the web reader (`lib/web/reader/*`).
 *
 * The reader upgrades `web_fetch` / twin URL ingest from a shallow cheerio text
 * dump to clean Markdown, via (1) per-platform scrapers keyed off the hostname
 * and (2) a Jina Reader fallback for JS-rendered pages the local parser can't
 * see. Every network call is done through an INJECTED `fetchImpl` so the same
 * pure module works on the renderer (CORS-free via `proxy_http_request`), on
 * Capacitor (native `CapacitorHttp`), and in tests (a stub).
 */

import {
  decodeResponseBytes,
  isResponseTooLarge,
  isUnsupportedCharset,
  readBodyPrefixBounded,
  readBytesBounded,
} from "@cognia/web-search/bounded-response"
import {
  isAbortLike,
  isTimeoutLike,
  RESPONSE_BYTE_CEILING,
} from "@cognia/web-search/operation-policy"
import { evaluateFetchTarget } from "@/lib/web/fetch-guard"

/** Injectable fetch — same shape as the global `fetch`. */
export type ReaderFetch = typeof fetch

/** Where a reader result came from — surfaced for observability + tests. */
export type ReaderSource = "wechat" | "x" | "youtube" | "jina"

export interface ReaderResult {
  /** Clean Markdown body of the page. */
  markdown: string
  /** Best-effort page/article title. */
  title?: string
  /** Which reader produced this. */
  source: ReaderSource
  /** The original URL that was read. */
  url: string
  /** Resolved destination URL when the reader reports a redirect. */
  finalUrl?: string
}

export type PlatformReadOutcome =
  | {
      ok: true
      result: ReaderResult
      status: number
      statusSource: "origin" | "reader-service"
      finalUrl?: string
    }
  | {
      ok: false
      reason:
        | "unsupported-site"
        | "http-error"
        | "too-large"
        | "empty-content"
        | "network"
        | "timeout"
        | "blocked"
        | "unsupported-content"
      status?: number
      statusSource?: "origin" | "reader-service"
      bodySnippet?: string
      error: string
    }

/** Parse a hostname from a URL, returning null on malformed input. */
export function safeHostname(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return null
  }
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

const ERROR_BODY_SNIPPET_BYTES = 8 * 1024
const MAX_PLATFORM_REDIRECTS = 5

export type BoundedPlatformResponse =
  | { ok: true; text: string; bytesUsed: number; status: number; finalUrl?: string }
  | Extract<PlatformReadOutcome, { ok: false }>

/**
 * Shared bounded GET helper for site scrapers (YouTube, WeChat, FxTwitter).
 * Follows redirects manually hop-by-hop under the same public-target guard as
 * direct reads, enforces the shared decoded-byte ceiling, preserves HTTP
 * status codes (with bounded error snippets even on large error pages), and
 * lets caller aborts propagate cleanly.
 */
export async function readBoundedPlatformText(
  url: string,
  fetchImpl: ReaderFetch,
  options: {
    headers?: Record<string, string>
    signal?: AbortSignal
    byteCeiling?: number
    transportManualRedirects?: boolean
    statusSource: "origin" | "reader-service"
    label: string
  }
): Promise<BoundedPlatformResponse> {
  const ceiling = options.byteCeiling ?? RESPONSE_BYTE_CEILING
  let currentUrl = url
  let hopHeaders = options.headers ? { ...options.headers } : undefined
  let res!: Response
  let finalUrl = url

  for (let hop = 0; ; hop++) {
    try {
      res = await fetchImpl(currentUrl, {
        method: "GET",
        ...(hopHeaders ? { headers: hopHeaders } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        redirect: "manual",
      })
    } catch (error) {
      if (options.signal?.aborted) throw error
      if (isTimeoutLike(error)) {
        return {
          ok: false,
          reason: "timeout",
          statusSource: options.statusSource,
          error: error instanceof Error ? error.message : String(error),
        }
      }
      if (isAbortLike(error)) throw error
      if (isResponseTooLarge(error)) {
        return {
          ok: false,
          reason: "too-large",
          statusSource: options.statusSource,
          error: error.message,
        }
      }
      return {
        ok: false,
        reason: "network",
        statusSource: options.statusSource,
        error: error instanceof Error ? error.message : String(error),
      }
    }

    if (options.signal?.aborted) {
      await res.body?.cancel?.().catch(() => {})
      throw options.signal.reason ?? new DOMException("Aborted", "AbortError")
    }

    if (res.type === "opaqueredirect") {
      await res.body?.cancel?.().catch(() => {})
      return {
        ok: false,
        reason: "blocked",
        statusSource: options.statusSource,
        error: `${options.label} redirect target cannot be verified on this transport (opaque redirect)`,
      }
    }

    const location = res.status >= 300 && res.status < 400 ? res.headers?.get?.("location") : null
    if (!location) {
      if (res.url && !sameNormalizedUrl(res.url, currentUrl)) {
        if (options.transportManualRedirects === false) {
          await res.body?.cancel?.().catch(() => {})
          return {
            ok: false,
            reason: "blocked",
            statusSource: options.statusSource,
            error: `${options.label} transport followed redirect to ${res.url} without hop-by-hop verification`,
          }
        }
        if (!evaluateFetchTarget(res.url, { allowPrivateHosts: false }).allowed) {
          await res.body?.cancel?.().catch(() => {})
          return {
            ok: false,
            reason: "blocked",
            statusSource: options.statusSource,
            error: `${options.label} redirected to a blocked target: ${res.url}`,
          }
        }
        finalUrl = res.url
      } else {
        finalUrl = currentUrl
      }
      break
    }

    await res.body?.cancel?.().catch(() => {})
    if (hop >= MAX_PLATFORM_REDIRECTS) {
      return {
        ok: false,
        reason: "blocked",
        statusSource: options.statusSource,
        error: `${options.label} exceeded redirect limit`,
      }
    }
    let next: URL
    try {
      next = new URL(location, currentUrl)
    } catch {
      return {
        ok: false,
        reason: "blocked",
        statusSource: options.statusSource,
        error: `${options.label} redirected to an invalid URL`,
      }
    }
    if (isCredentialedUrl(next)) {
      return {
        ok: false,
        reason: "blocked",
        statusSource: options.statusSource,
        error: `${options.label} redirected to a credentialed URL`,
      }
    }
    if (!evaluateFetchTarget(next.toString(), { allowPrivateHosts: false }).allowed) {
      return {
        ok: false,
        reason: "blocked",
        statusSource: options.statusSource,
        error: `${options.label} redirected to a blocked target: ${next.toString()}`,
      }
    }
    if (hopHeaders && next.origin !== new URL(currentUrl).origin) {
      hopHeaders = stripCrossOriginHeaders(hopHeaders)
    }
    currentUrl = next.toString()
  }

  if (!res.ok) {
    let bodySnippet: string | undefined
    try {
      // Read up to the snippet budget as a prefix without throwing on large
      // error pages (e.g. >8 KiB Cloudflare 403 challenges), so anti-bot and
      // auth classifiers still receive leading HTML markers.
      bodySnippet = await readBodyPrefixBounded(res, Math.min(ceiling, ERROR_BODY_SNIPPET_BYTES), {
        ceiling,
      })
    } catch (error) {
      if (options.signal?.aborted) throw error
      if (isTimeoutLike(error)) {
        return {
          ok: false,
          reason: "timeout",
          status: res.status,
          statusSource: options.statusSource,
          error: error instanceof Error ? error.message : String(error),
        }
      }
      if (isAbortLike(error)) throw error
      // Best-effort snippet for anti-bot / auth classification; never mask the HTTP status.
    }
    return {
      ok: false,
      reason: "http-error",
      status: res.status,
      statusSource: options.statusSource,
      ...(bodySnippet ? { bodySnippet } : {}),
      error: `${options.label} returned HTTP ${res.status}`,
    }
  }

  try {
    const bytes = await readBytesBounded(res, ceiling, { method: "GET" })
    const contentType = res.headers?.get?.("content-type") ?? ""
    const text = decodeResponseBytes(bytes, contentType, { sniffHtmlMeta: true }).text
    return {
      ok: true,
      text,
      bytesUsed: bytes.byteLength,
      status: res.status,
      ...(!sameNormalizedUrl(finalUrl, url) ? { finalUrl } : {}),
    }
  } catch (error) {
    if (options.signal?.aborted) throw error
    if (isTimeoutLike(error)) {
      return {
        ok: false,
        reason: "timeout",
        status: res.status,
        statusSource: options.statusSource,
        error: error instanceof Error ? error.message : String(error),
      }
    }
    if (isAbortLike(error)) throw error
    if (isResponseTooLarge(error)) {
      return {
        ok: false,
        reason: "too-large",
        status: res.status,
        statusSource: options.statusSource,
        error: error.message,
      }
    }
    if (isUnsupportedCharset(error)) {
      return {
        ok: false,
        reason: "unsupported-content",
        status: res.status,
        statusSource: options.statusSource,
        error: error.message,
      }
    }
    return {
      ok: false,
      reason: "network",
      status: res.status,
      statusSource: options.statusSource,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
