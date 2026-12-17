/**
 * URL → `RawSource` fetcher for the twin ingest pipeline.
 *
 * Stages a remote document (article / docs page / Markdown gist / …) as a twin
 * source. Extraction quality now goes through the shared web reader
 * (`lib/web/reader/*`): a per-platform scraper (WeChat / X / YouTube) when the
 * host matches, otherwise a generic fetch with cheerio readable-text
 * extraction, and an optional Jina Reader fallback for JS-rendered pages.
 *
 * The `fetchImpl` is injectable so the caller can pass a CORS-free fetch
 * (`createProxyFetch()` on Tauri, `pinnedFetch` on Capacitor); it defaults to
 * the global `fetch` (browser CORS applies).
 *
 * Returns clean text/Markdown + a heuristic title + a content-type hint. The
 * caller (source uploader) decides which `TwinSourceFormat` to assign.
 */

import { parseHTML } from "@cognia/document/parsers/html-parser"
import { isPrivateOrLocalHost } from "@cognia/network-guard"
import { createOperationDeadline } from "@cognia/web-search/operation-policy"
import { platformReaderFor, readPlatform } from "@/lib/web/reader/dispatch"
import { readViaJina } from "@/lib/web/reader/jina"
import { readBoundedPlatformText } from "@/lib/web/reader/types"
import type { PlatformRequestInit } from "@/lib/network/platform-fetch"
import { assertFetchTargetAllowed } from "@/lib/web/fetch-guard"

const HTTP_TIMEOUT_MS = 30_000
/** Below this many extracted chars an HTML page is treated as locally unreadable. */
const MIN_LOCAL_EXTRACT = 200

export interface FetchedUrl {
  url: string
  title: string
  contentType: string
  text: string
}

export interface FetchUrlOptions {
  /** CORS-free fetch (e.g. `createProxyFetch()` / `pinnedFetch`). Defaults to global fetch. */
  fetchImpl?: typeof fetch
  /** Abort signal; when omitted a 30 s timeout is applied internally. */
  signal?: AbortSignal
  /** Enable the Jina Reader fallback for thin HTML extraction. Default false. */
  jinaFallback?: boolean
  /** Allow third-party reader APIs such as FxTwitter for X/Twitter URLs. Defaults to `jinaFallback`. */
  allowThirdPartyReaders?: boolean
  /** Allow private/loopback/link-local targets (SSRF guard opt-out). Default false. */
  allowPrivateHosts?: boolean
  /** Whether the transport honors `redirect: "manual"`. Defaults to `false`. */
  transportManualRedirects?: boolean
}

function deriveTitleFromUrl(url: string): string {
  try {
    const u = new URL(url)
    const last = u.pathname.split("/").filter(Boolean).pop()
    if (last) return decodeURIComponent(last)
    return u.hostname
  } catch {
    return url
  }
}

/**
 * Fetch a single URL. Throws on network / non-2xx errors so the caller
 * can surface a meaningful message — silent failures are a footgun in
 * batch import flows.
 */
function isPrivateHostUrl(raw: string | undefined): boolean {
  if (!raw) return false
  try {
    return isPrivateOrLocalHost(new URL(raw).hostname)
  } catch {
    return true
  }
}

export async function fetchUrlAsRawSource(
  url: string,
  opts: FetchUrlOptions = {}
): Promise<FetchedUrl> {
  const transport = opts.fetchImpl ?? fetch
  const directFetchImpl: typeof fetch = (input, init) => {
    const options: PlatformRequestInit = { ...init, blockPrivateHosts: !opts.allowPrivateHosts }
    return transport(input, options)
  }
  // External/platform readers (WeChat, YouTube, FxTwitter, Jina) ALWAYS enforce
  // public-only egress regardless of `allowPrivateHosts`.
  const publicOnlyFetchImpl: typeof fetch = (input, init) => {
    const options: PlatformRequestInit = { ...init, blockPrivateHosts: true }
    return transport(input, options)
  }

  // 0. SSRF guard — reject non-http(s) schemes and private/loopback targets
  //    before any network is touched (throws; caller surfaces the message).
  assertFetchTargetAllowed(url, { allowPrivateHosts: opts.allowPrivateHosts })

  const deadline = createOperationDeadline(HTTP_TIMEOUT_MS, opts.signal)
  const signal = deadline.signal
  try {
    // 1. Platform scraper: origin-only scrapers (WeChat / YouTube) run directly;
    //    third-party FxTwitter only runs when third-party readers are explicitly opted in.
    const manualRedirects = opts.transportManualRedirects ?? false
    const platformReader = platformReaderFor(url)
    const allowThirdParty = opts.allowThirdPartyReaders ?? opts.jinaFallback === true
    if (platformReader === "platform" || (platformReader === "fxtwitter" && allowThirdParty)) {
      try {
        const scraped = await readPlatform(url, publicOnlyFetchImpl, signal, undefined, {
          transportManualRedirects: manualRedirects,
        })
        if (scraped.ok && scraped.result.markdown.trim()) {
          return {
            url,
            title: scraped.result.title || deriveTitleFromUrl(url),
            contentType: "text/markdown",
            text: scraped.result.markdown,
          }
        }
      } catch (error) {
        if (signal.aborted) throw error
        // Fall through to the generic path.
      }
    }

    // 2. Generic fetch.
    let contentType = ""
    const result = await readBoundedPlatformText(
      url,
      async (input, init) => {
        const response = await directFetchImpl(input, init)
        contentType = response.headers.get("content-type") ?? ""
        return response
      },
      {
        signal,
        statusSource: "origin",
        label: "Twin import",
        allowPrivateHosts: opts.allowPrivateHosts === true,
        transportManualRedirects: manualRedirects,
      }
    )
    if (!result.ok) throw new Error(result.error)
    const raw = result.text
    const isHtml = contentType.toLowerCase().includes("html")

    let text = raw
    let title: string | null = null
    if (isHtml) {
      try {
        const parsed = await parseHTML(raw, { includeLinks: false, includeImages: false })
        const extracted = parsed.text?.trim()
        if (extracted) text = extracted
        if (parsed.title?.trim()) title = parsed.title.trim()
      } catch {
        // Keep the raw body.
      }
    }

    // 3. Jina Reader fallback (opt-in) for JS-rendered PUBLIC pages cheerio can't read.
    //    Private/local targets (initial OR post-redirect) are never forwarded to Jina.
    const isPrivateTarget = isPrivateHostUrl(url) || isPrivateHostUrl(result.finalUrl)
    if (!isPrivateTarget && opts.jinaFallback && isHtml && text.trim().length < MIN_LOCAL_EXTRACT) {
      try {
        const jina = await readViaJina(url, publicOnlyFetchImpl, signal, undefined, {
          transportManualRedirects: manualRedirects,
        })
        if (jina.ok && jina.result.markdown.trim().length > text.trim().length) {
          text = jina.result.markdown
          if (jina.result.title) title = jina.result.title
        }
      } catch (error) {
        if (signal.aborted) throw error
        // Keep local extraction.
      }
    }

    return {
      url,
      title: title || deriveTitleFromUrl(url),
      contentType,
      text,
    }
  } finally {
    deadline.dispose()
  }
}

/**
 * Pick a sensible `TwinSourceFormat` based on the response content type.
 * Returns "markdown" by default — most user input is already markdown-
 * friendly text and downstream chunking degrades gracefully.
 */
export function pickFormatForUrl(contentType: string): "html" | "markdown" {
  if (contentType.toLowerCase().includes("html")) return "html"
  return "markdown"
}
