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
import {
  isAbortLike,
  isTimeoutLike,
  RESPONSE_BYTE_CEILING,
} from "@cognia/web-search/operation-policy"
import { evaluateFetchTarget } from "@/lib/web/fetch-guard"
import { isCredentialedUrl, sameNormalizedUrl, type ReaderFetch, type ReaderResult } from "./types"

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
  let currentUrl = `${JINA_ENDPOINT}${url}`
  let res!: Response
  for (let hop = 0; ; hop++) {
    try {
      res = await fetchImpl(currentUrl, {
        method: "GET",
        headers: { "X-Return-Format": "markdown", Accept: "text/plain" },
        ...(signal ? { signal } : {}),
        redirect: "manual",
      })
    } catch (error) {
      if (signal?.aborted) throw error
      if (isResponseTooLarge(error)) return { ok: false, error: "too_large" }
      if (isTimeoutLike(error)) return { ok: false, error: "timeout" }
      if (isAbortLike(error)) throw error
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    if (signal?.aborted) {
      await res.body?.cancel?.().catch(() => {})
      throw signal.reason ?? new DOMException("Aborted", "AbortError")
    }
    if (res.type === "opaqueredirect") {
      await res.body?.cancel?.().catch(() => {})
      return { ok: false, error: "blocked_redirect: opaque redirect from Jina Reader" }
    }
    const location = res.status >= 300 && res.status < 400 ? res.headers?.get?.("location") : null
    if (!location) {
      if (res.url && !sameNormalizedUrl(res.url, currentUrl)) {
        if (options.transportManualRedirects === false) {
          await res.body?.cancel?.().catch(() => {})
          return {
            ok: false,
            error: `blocked_redirect: transport followed redirect to ${res.url} without hop verification`,
          }
        }
        if (!evaluateFetchTarget(res.url, { allowPrivateHosts: false }).allowed) {
          await res.body?.cancel?.().catch(() => {})
          return { ok: false, error: `blocked_redirect: ${res.url}` }
        }
      }
      break
    }
    await res.body?.cancel?.().catch(() => {})
    if (hop >= MAX_JINA_REDIRECTS) {
      return { ok: false, error: "blocked_redirect: too many redirects" }
    }
    let next: URL
    try {
      next = new URL(location, currentUrl)
    } catch {
      return { ok: false, error: "blocked_redirect: invalid redirect URL" }
    }
    if (isCredentialedUrl(next)) {
      return { ok: false, error: "blocked_redirect: credentialed URL" }
    }
    if (!evaluateFetchTarget(next.toString(), { allowPrivateHosts: false }).allowed) {
      return { ok: false, error: `blocked_redirect: ${next.toString()}` }
    }
    currentUrl = next.toString()
  }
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
    if (isTimeoutLike(error)) return { ok: false, status: res.status, error: "timeout" }
    if (isAbortLike(error)) throw error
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
  let finalUrl: string | undefined
  if (rawSourceUrl) {
    try {
      const parsedSource = new URL(rawSourceUrl)
      if (
        (parsedSource.protocol === "http:" || parsedSource.protocol === "https:") &&
        !isCredentialedUrl(parsedSource) &&
        evaluateFetchTarget(parsedSource.toString(), { allowPrivateHosts: false }).allowed &&
        !sameNormalizedUrl(parsedSource.toString(), url)
      ) {
        finalUrl = parsedSource.toString()
      }
    } catch {
      // Ignore malformed URL Source lines.
    }
  }
  return {
    markdown,
    ...(title ? { title } : {}),
    ...(finalUrl ? { finalUrl } : {}),
    source: "jina",
    url,
  }
}
