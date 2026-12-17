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
import { isTimeoutLike, RESPONSE_BYTE_CEILING } from "@cognia/web-search/operation-policy"
import {
  fetchGuardedRedirects,
  isBlockedTargetError,
  isCredentialedUrl,
  sameNormalizedUrl,
  stripCrossOriginHeaders,
} from "./guarded-http"

export { isCredentialedUrl, sameNormalizedUrl, stripCrossOriginHeaders }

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

function isNamedAbortError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  )
}

const ERROR_BODY_SNIPPET_BYTES = 8 * 1024
const MAX_PLATFORM_REDIRECTS = 5

export type BoundedPlatformResponse =
  | { ok: true; text: string; bytesUsed: number; status: number; finalUrl?: string }
  | Extract<PlatformReadOutcome, { ok: false }>

/**
 * Shared bounded GET helper for site scrapers (YouTube, WeChat, FxTwitter).
 * Follows redirects manually hop-by-hop under the same target guard as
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
    allowPrivateHosts?: boolean
    transportManualRedirects?: boolean
    statusSource: "origin" | "reader-service"
    label: string
  }
): Promise<BoundedPlatformResponse> {
  const ceiling = options.byteCeiling ?? RESPONSE_BYTE_CEILING
  const fetched = await fetchGuardedRedirects(
    {
      url,
      method: "GET",
      headers: options.headers,
      signal: options.signal,
    },
    fetchImpl,
    {
      allowPrivateHosts: options.allowPrivateHosts === true,
      maxRedirects: MAX_PLATFORM_REDIRECTS,
      transportManualRedirects: options.transportManualRedirects,
      label: options.label,
    }
  )
  if (!fetched.ok) {
    return {
      ok: false,
      reason: fetched.reason,
      statusSource: options.statusSource,
      error: fetched.error,
    }
  }
  const { response: res, finalUrl } = fetched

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
      if (isBlockedTargetError(error)) {
        return {
          ok: false,
          reason: "blocked",
          status: res.status,
          statusSource: options.statusSource,
          error: error instanceof Error ? error.message : String(error),
        }
      }
      if (isTimeoutLike(error)) {
        return {
          ok: false,
          reason: "timeout",
          status: res.status,
          statusSource: options.statusSource,
          error: error instanceof Error ? error.message : String(error),
        }
      }
      if (isNamedAbortError(error)) throw error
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
    if (isResponseTooLarge(error)) {
      return {
        ok: false,
        reason: "too-large",
        status: res.status,
        statusSource: options.statusSource,
        error: error.message,
      }
    }
    if (isBlockedTargetError(error)) {
      return {
        ok: false,
        reason: "blocked",
        status: res.status,
        statusSource: options.statusSource,
        error: error instanceof Error ? error.message : String(error),
      }
    }
    if (isTimeoutLike(error)) {
      return {
        ok: false,
        reason: "timeout",
        status: res.status,
        statusSource: options.statusSource,
        error: error instanceof Error ? error.message : String(error),
      }
    }
    if (isNamedAbortError(error)) throw error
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
