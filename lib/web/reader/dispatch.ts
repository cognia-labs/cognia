/**
 * Hostname → platform-scraper routing for the web reader.
 *
 * `readPlatform` returns a typed {@link PlatformReadOutcome} that preserves HTTP
 * failures, decoded-byte ceiling rejections and abort propagation for the
 * configured Reader. `scrapePlatform` wraps it as `ReaderResult | null` for
 * best-effort callers (such as twin URL ingest).
 */

import { RESPONSE_BYTE_CEILING } from "@cognia/web-search/operation-policy"
import { readWeChat } from "./platform-scrapers/wechat"
import { extractTweetId, readX } from "./platform-scrapers/x-twitter"
import { extractVideoId, readYouTube } from "./platform-scrapers/youtube"
import {
  safeHostname,
  type PlatformReadOutcome,
  type ReaderFetch,
  type ReaderResult,
} from "./types"

function isHost(host: string, base: string): boolean {
  return host === base || host.endsWith(`.${base}`)
}

/**
 * Which Reader a URL's platform scraper belongs to: `platform` for scrapers
 * that read the origin site itself (WeChat, YouTube), `fxtwitter` for X posts,
 * which go to the third-party FxTwitter API. `null` when no scraper applies.
 */
export function platformReaderFor(url: string): "platform" | "fxtwitter" | null {
  const host = safeHostname(url)
  if (!host) return null
  if (isHost(host, "mp.weixin.qq.com")) return "platform"
  if (isHost(host, "youtube.com") || isHost(host, "youtu.be")) {
    return extractVideoId(url) ? "platform" : null
  }
  if (isHost(host, "x.com") || isHost(host, "twitter.com")) {
    return extractTweetId(url) ? "fxtwitter" : null
  }
  return null
}

/**
 * Route a URL to its platform reader, preserving typed failure reasons, HTTP
 * statuses, byte ceilings and caller aborts.
 */
export async function readPlatform(
  url: string,
  fetchImpl: ReaderFetch,
  signal?: AbortSignal,
  byteCeiling: number = RESPONSE_BYTE_CEILING,
  options: { transportManualRedirects?: boolean } = {}
): Promise<PlatformReadOutcome> {
  const host = safeHostname(url)
  if (!host) {
    return { ok: false, reason: "unsupported-site", error: "invalid URL" }
  }
  if (isHost(host, "mp.weixin.qq.com")) {
    return readWeChat(url, fetchImpl, signal, byteCeiling, options)
  }
  if (isHost(host, "x.com") || isHost(host, "twitter.com")) {
    return readX(url, fetchImpl, signal, byteCeiling, options)
  }
  if (isHost(host, "youtube.com") || isHost(host, "youtu.be")) {
    return readYouTube(url, fetchImpl, signal, byteCeiling, options)
  }
  return { ok: false, reason: "unsupported-site", error: "no platform reader handles this host" }
}

/**
 * Best-effort wrapper over {@link readPlatform} returning `null` on any failure
 * or when no scraper applies (never throws).
 */
export async function scrapePlatform(
  url: string,
  fetchImpl: ReaderFetch,
  signal?: AbortSignal,
  byteCeiling: number = RESPONSE_BYTE_CEILING
): Promise<ReaderResult | null> {
  try {
    const outcome = await readPlatform(url, fetchImpl, signal, byteCeiling)
    return outcome.ok ? outcome.result : null
  } catch {
    return null
  }
}
