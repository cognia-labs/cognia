/**
 * X / Twitter scraper.
 *
 * x.com is a JS-only, increasingly auth-walled SPA that returns no usable
 * article HTML. The community-standard workaround is the public FxTwitter API
 * (api.fxtwitter.com), which resolves a tweet id to structured JSON. Only the
 * public tweet id (already in the URL the model chose to fetch) is sent.
 */

import { RESPONSE_BYTE_CEILING } from "@cognia/web-search/operation-policy"
import {
  readBoundedPlatformText,
  type PlatformReadOutcome,
  type ReaderFetch,
  type ReaderResult,
} from "../types"

/** Pull the numeric status id from an x.com / twitter.com status URL pathname. */
export function extractTweetId(url: string): string | null {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    const isXHost =
      host === "x.com" ||
      host.endsWith(".x.com") ||
      host === "twitter.com" ||
      host.endsWith(".twitter.com")
    if (!isXHost) return null
    const m = /^\/(?:[^/]+\/)?status(?:es)?\/(\d+)(?:\/|$)/.exec(parsed.pathname)
    return m?.[1] ?? null
  } catch {
    return null
  }
}

function safeMediaUrl(raw: string | undefined): string | null {
  if (!raw) return null
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    return parsed.href.replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29"))
  } catch {
    return null
  }
}

interface FxTweetAuthor {
  name?: string
  screen_name?: string
}

interface FxTweetMedia {
  photos?: { url?: string }[]
  videos?: { url?: string }[]
}

interface FxTweet {
  text?: string
  author?: FxTweetAuthor
  url?: string
  created_at?: string
  media?: FxTweetMedia
  quote?: FxTweet
}

interface FxResponse {
  code?: number
  tweet?: FxTweet
}

function renderTweet(tweet: FxTweet, depth = 0): string {
  const lines: string[] = []
  const author = tweet.author
  if (author?.name || author?.screen_name) {
    const handle = author.screen_name ? ` (@${author.screen_name})` : ""
    lines.push(`**${author.name ?? author.screen_name}${handle}**`)
  }
  if (tweet.text) lines.push(tweet.text)
  const photos =
    tweet.media?.photos?.map((p) => safeMediaUrl(p.url)).filter((u): u is string => Boolean(u)) ??
    []
  const videos =
    tweet.media?.videos?.map((v) => safeMediaUrl(v.url)).filter((u): u is string => Boolean(u)) ??
    []
  for (const p of photos) lines.push(`![image](${p})`)
  for (const v of videos) lines.push(`[video](${v})`)
  // Quoted tweet — one level deep is enough; guard against pathological chains.
  if (tweet.quote && depth < 1) {
    const quoted = renderTweet(tweet.quote, depth + 1)
    if (quoted) lines.push("", "> " + quoted.split("\n").join("\n> "))
  }
  return lines.join("\n\n")
}

export async function readX(
  url: string,
  fetchImpl: ReaderFetch,
  signal?: AbortSignal,
  byteCeiling: number = RESPONSE_BYTE_CEILING,
  options: { transportManualRedirects?: boolean } = {}
): Promise<PlatformReadOutcome> {
  const id = extractTweetId(url)
  if (!id) {
    return {
      ok: false,
      reason: "unsupported-site",
      statusSource: "reader-service",
      error: "URL does not contain an X/Twitter status id",
    }
  }
  const page = await readBoundedPlatformText(`https://api.fxtwitter.com/status/${id}`, fetchImpl, {
    headers: { Accept: "application/json" },
    signal,
    byteCeiling,
    transportManualRedirects: options.transportManualRedirects,
    statusSource: "reader-service",
    label: "FxTwitter",
  })
  if (!page.ok) return page

  let data: FxResponse
  try {
    data = JSON.parse(page.text) as FxResponse
  } catch {
    return {
      ok: false,
      reason: "empty-content",
      status: page.status,
      statusSource: "reader-service",
      error: "FxTwitter returned invalid JSON",
    }
  }

  const tweet = data?.tweet
  const hasBody = Boolean(
    tweet &&
    (tweet.text?.trim() ||
      tweet.media?.photos?.some((p) => Boolean(safeMediaUrl(p.url))) ||
      tweet.media?.videos?.some((v) => Boolean(safeMediaUrl(v.url))) ||
      tweet.quote)
  )
  if (!tweet || !hasBody) {
    return {
      ok: false,
      reason: "empty-content",
      status: page.status,
      statusSource: "reader-service",
      error: "FxTwitter response contained no tweet content",
    }
  }

  const markdown = renderTweet(tweet).trim()
  if (!markdown) {
    return {
      ok: false,
      reason: "empty-content",
      status: page.status,
      statusSource: "reader-service",
      error: "FxTwitter tweet produced empty markdown",
    }
  }

  const author = tweet.author
  const title = author?.name
    ? `Tweet by ${author.name}${author.screen_name ? ` (@${author.screen_name})` : ""}`
    : "Tweet"

  return {
    ok: true,
    status: page.status,
    statusSource: "reader-service",
    result: { markdown, title, source: "x", url },
  }
}

export async function scrapeX(
  url: string,
  fetchImpl: ReaderFetch,
  signal?: AbortSignal,
  byteCeiling: number = RESPONSE_BYTE_CEILING
): Promise<ReaderResult | null> {
  try {
    const outcome = await readX(url, fetchImpl, signal, byteCeiling)
    return outcome.ok ? outcome.result : null
  } catch {
    return null
  }
}
