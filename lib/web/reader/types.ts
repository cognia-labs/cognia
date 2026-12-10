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
  readBodyBounded,
  readBytesBounded,
} from "@cognia/web-search/bounded-response"
import {
  isAbortLike,
  isTimeoutLike,
  RESPONSE_BYTE_CEILING,
} from "@cognia/web-search/operation-policy"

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
        "unsupported-site" | "http-error" | "too-large" | "empty-content" | "network" | "timeout"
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

const ERROR_BODY_SNIPPET_BYTES = 8 * 1024

export type BoundedPlatformResponse =
  | { ok: true; text: string; bytesUsed: number; status: number; finalUrl?: string }
  | Extract<PlatformReadOutcome, { ok: false }>

/**
 * Shared bounded GET helper for site scrapers (YouTube, WeChat, FxTwitter).
 * Enforces the same decoded-byte ceiling as direct/Jina reads, preserves HTTP
 * status codes instead of collapsing them to empty content, and lets caller
 * aborts propagate cleanly.
 */
export async function readBoundedPlatformText(
  url: string,
  fetchImpl: ReaderFetch,
  options: {
    headers?: Record<string, string>
    signal?: AbortSignal
    byteCeiling?: number
    statusSource: "origin" | "reader-service"
    label: string
  }
): Promise<BoundedPlatformResponse> {
  const ceiling = options.byteCeiling ?? RESPONSE_BYTE_CEILING
  let res: Response
  try {
    res = await fetchImpl(url, {
      method: "GET",
      ...(options.headers ? { headers: options.headers } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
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

  if (!res.ok) {
    let bodySnippet: string | undefined
    try {
      bodySnippet = await readBodyBounded(res, Math.min(ceiling, ERROR_BODY_SNIPPET_BYTES))
    } catch {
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
      ...(res.url ? { finalUrl: res.url } : {}),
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
    return {
      ok: false,
      reason: "network",
      status: res.status,
      statusSource: options.statusSource,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
