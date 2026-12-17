/**
 * WeChat Official Account (mp.weixin.qq.com) article scraper.
 *
 * WeChat articles place the real article body inside `#js_content` and the title in
 * `#activity-name`; the surrounding page is boilerplate the generic extractor
 * mangles. We fetch the origin HTML directly under the shared decoded-byte
 * ceiling, pull those two nodes, and convert the body to Markdown with the
 * shared `htmlToMarkdown` walker.
 */

import { htmlToMarkdown } from "@cognia/document/parsers/html-parser"
import { RESPONSE_BYTE_CEILING } from "@cognia/web-search/operation-policy"
import {
  readBoundedPlatformText,
  type PlatformReadOutcome,
  type ReaderFetch,
  type ReaderResult,
} from "../types"

const WECHAT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"

export async function readWeChat(
  url: string,
  fetchImpl: ReaderFetch,
  signal?: AbortSignal,
  byteCeiling: number = RESPONSE_BYTE_CEILING,
  options: { transportManualRedirects?: boolean } = {}
): Promise<PlatformReadOutcome> {
  const page = await readBoundedPlatformText(url, fetchImpl, {
    headers: { "User-Agent": WECHAT_USER_AGENT },
    signal,
    byteCeiling,
    transportManualRedirects: options.transportManualRedirects,
    statusSource: "origin",
    label: "WeChat",
  })
  if (!page.ok) return page
  if (!page.text) {
    return {
      ok: false,
      reason: "empty-content",
      status: page.status,
      statusSource: "origin",
      error: "WeChat page returned an empty body",
    }
  }

  const cheerio = await import("cheerio")
  const $ = cheerio.load(page.text)

  const title =
    $("#activity-name").text().trim() ||
    $('meta[property="og:title"]').attr("content")?.trim() ||
    $("title").text().trim() ||
    undefined

  const content = $("#js_content")
  if (content.length === 0) {
    return {
      ok: false,
      reason: "empty-content",
      status: page.status,
      statusSource: "origin",
      error: "WeChat article body (#js_content) was not present",
    }
  }
  const inner = content.html()
  if (!inner) {
    return {
      ok: false,
      reason: "empty-content",
      status: page.status,
      statusSource: "origin",
      error: "WeChat article body was empty",
    }
  }

  const markdown = (await htmlToMarkdown(inner)).trim()
  if (!markdown) {
    return {
      ok: false,
      reason: "empty-content",
      status: page.status,
      statusSource: "origin",
      error: "WeChat article produced no readable markdown",
    }
  }

  return {
    ok: true,
    status: page.status,
    statusSource: "origin",
    ...(page.finalUrl ? { finalUrl: page.finalUrl } : {}),
    result: {
      markdown,
      ...(title ? { title } : {}),
      source: "wechat",
      url,
    },
  }
}

export async function scrapeWeChat(
  url: string,
  fetchImpl: ReaderFetch,
  signal?: AbortSignal,
  byteCeiling: number = RESPONSE_BYTE_CEILING
): Promise<ReaderResult | null> {
  try {
    const outcome = await readWeChat(url, fetchImpl, signal, byteCeiling)
    return outcome.ok ? outcome.result : null
  } catch {
    return null
  }
}
