/**
 * Jina Reader fallback (https://r.jina.ai).
 *
 * `r.jina.ai/<url>` proxy-renders a page (executing JS) and returns clean
 * Markdown. We use it ONLY as a fallback when local cheerio extraction came
 * back empty/too thin (a JS-rendered SPA) — never for every fetch — so the
 * common case never leaves the machine and only pages the local parser can't
 * read are proxied. The `url` the model already chose to fetch is all that is
 * sent.
 */

import {
  isResponseTooLarge,
  isUnsupportedCharset,
  readBodyBounded,
} from "@cognia/web-search/bounded-response"
import { isTimeoutLike, RESPONSE_BYTE_CEILING } from "@cognia/web-search/operation-policy"
import {
  fetchGuardedRedirects,
  isBlockedTargetError,
  sanitizeReportedFinalUrl,
} from "./guarded-http"
import type { ReaderFetch, ReaderResult } from "./types"

const JINA_ENDPOINT = "https://r.jina.ai/"
const MAX_JINA_REDIRECTS = 5

/**
 * Read a URL through Jina Reader. Returns `null` (never throws) on any
 * failure so the caller can fall back to whatever local extraction it has.
 */
export async function fetchViaJina(
  url: string,
  fetchImpl: ReaderFetch,
  signal?: AbortSignal,
  byteCeiling: number = RESPONSE_BYTE_CEILING
): Promise<ReaderResult | null> {
  try {
    const outcome = await readViaJina(url, fetchImpl, signal, byteCeiling)
    return outcome.ok ? outcome.result : null
  } catch {
    return null
  }
}

export type JinaReadOutcome =
  { ok: true; result: ReaderResult; status: number } | { ok: false; status?: number; error: string }

/**
 * Status-preserving form of {@link fetchViaJina} for the configured Reader:
 * reports the Jina service status (a reader-service status, never the
 * origin's), validates that stripped Markdown content is actually non-empty,
 * and lets a caller abort propagate instead of collapsing it to `null`.
 */
export async function readViaJina(
  url: string,
  fetchImpl: ReaderFetch,
  signal?: AbortSignal,
  byteCeiling: number = RESPONSE_BYTE_CEILING,
  options: { transportManualRedirects?: boolean } = {}
): Promise<JinaReadOutcome> {
  const fetched = await fetchGuardedRedirects(
    {
      url: `${JINA_ENDPOINT}${url.trim()}`,
      method: "GET",
      headers: { "X-Return-Format": "markdown", Accept: "text/plain" },
      signal,
    },
    fetchImpl,
    {
      allowPrivateHosts: false,
      maxRedirects: MAX_JINA_REDIRECTS,
      transportManualRedirects: options.transportManualRedirects,
      label: "Jina Reader",
    }
  )
  if (!fetched.ok) {
    if (fetched.reason === "too-large") return { ok: false, error: "too_large" }
    if (fetched.reason === "timeout") return { ok: false, error: "timeout" }
    if (fetched.reason === "blocked") {
      return { ok: false, error: `blocked_redirect: ${fetched.error}` }
    }
    return { ok: false, error: fetched.error }
  }
  const res = fetched.response
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {})
    return { ok: false, status: res.status, error: `Jina Reader returned ${res.status}` }
  }
  let body: string
  try {
    // Same decoded-byte ceiling as a direct read: a reader service must not
    // be buffered whole before the output caps apply.
    body = (await readBodyBounded(res, byteCeiling)).trim()
  } catch (error) {
    if (signal?.aborted) throw error
    if (isResponseTooLarge(error)) return { ok: false, status: res.status, error: "too_large" }
    if (isBlockedTargetError(error)) {
      return {
        ok: false,
        status: res.status,
        error: `blocked_redirect: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (isTimeoutLike(error)) return { ok: false, status: res.status, error: "timeout" }
    if (
      error !== null &&
      typeof error === "object" &&
      "name" in error &&
      (error as { name?: unknown }).name === "AbortError"
    ) {
      throw error
    }
    if (isUnsupportedCharset(error)) {
      return { ok: false, status: res.status, error: "unsupported_content" }
    }
    return {
      ok: false,
      status: res.status,
      error: error instanceof Error ? error.message : String(error),
    }
  }
  if (!body) return { ok: false, status: res.status, error: "empty_content" }
  const parsed = parseJinaBody(body, url)
  if (!parsed.markdown.trim()) {
    return { ok: false, status: res.status, error: "empty_content" }
  }
  return { ok: true, result: parsed, status: res.status }
}

/**
 * Jina prefixes its Markdown with a small header:
 *
 *   Title: <title>
 *   URL Source: <url>
 *   Markdown Content:
 *   <markdown…>
 *
 * Strip the header into `title` + body; if the markers are absent, treat the
 * whole payload as Markdown.
 */
const JINA_METADATA_LINE = /^(?:Title|URL Source|Published Time|Warning):/i
const JINA_MARKDOWN_MARKER = /^Markdown Content:[ \t]*(.*)$/i

function extractJinaHeaderAndMarkdown(body: string): {
  headerLines: string[]
  markdown: string
} {
  const lines = body.split(/\r?\n/)
  let i = 0
  let hasMetadata = false
  while (i < lines.length) {
    const line = lines[i]
    const markerMatch = JINA_MARKDOWN_MARKER.exec(line)
    if (markerMatch) {
      if (hasMetadata || i === 0) {
        const inlineAfterMarker = markerMatch[1]?.trim() ?? ""
        const rest = lines.slice(i + 1).join("\n")
        const markdown = inlineAfterMarker
          ? rest
            ? `${inlineAfterMarker}\n${rest}`
            : inlineAfterMarker
          : rest
        return { headerLines: lines.slice(0, i), markdown: markdown.trim() }
      }
      break
    }
    if (line.trim() === "") {
      i += 1
      continue
    }
    if (JINA_METADATA_LINE.test(line)) {
      hasMetadata = true
      i += 1
      continue
    }
    break
  }

  // Metadata-only or markerless Jina header prefix (both Title and URL Source
  // present in the leading header block before any body lines).
  const leadingHeader = lines.slice(0, i)
  const hasTitle = leadingHeader.some((line) => /^Title:\s*/i.test(line))
  const hasUrlSource = leadingHeader.some((line) => /^URL Source:\s*/i.test(line))
  if (hasTitle && hasUrlSource) {
    return { headerLines: leadingHeader, markdown: lines.slice(i).join("\n").trim() }
  }

  return { headerLines: [], markdown: body }
}

export function parseJinaBody(body: string, url: string): ReaderResult {
  const { headerLines, markdown } = extractJinaHeaderAndMarkdown(body)
  let title: string | undefined
  let rawSourceUrl: string | undefined
  for (const line of headerLines) {
    if (title === undefined) {
      const m = /^Title:\s*(.+)$/i.exec(line)
      if (m?.[1]?.trim()) title = m[1].trim()
    }
    if (rawSourceUrl === undefined) {
      const m = /^URL Source:\s*(\S+)$/i.exec(line)
      if (m?.[1]?.trim()) rawSourceUrl = m[1].trim()
    }
  }
  const finalUrl = sanitizeReportedFinalUrl(rawSourceUrl, url)
  return {
    markdown,
    ...(title ? { title } : {}),
    ...(finalUrl ? { finalUrl } : {}),
    source: "jina",
    url,
  }
}
