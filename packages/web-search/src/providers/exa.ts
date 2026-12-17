/**
 * Exa Search Provider
 * Neural search engine with semantic understanding.
 *
 * Requests snippet highlights by default so search results always carry usable
 * content, and requests page text when `includeRawContent` is set.
 */

import type { SearchOptions, SearchResponse, SearchResult } from "../types"
import { exaFetch } from "../proxy-search-fetch"
import { assertProviderOk, clampMaxResults } from "./_shared"

const EXA_API_URL = "https://api.exa.ai/search"

export interface ExaSearchOptions extends SearchOptions {
  type?: "neural" | "keyword" | "auto"
  useAutoprompt?: boolean
  category?: string
  includeText?: string[]
  excludeText?: string[]
  startPublishedDate?: string
  endPublishedDate?: string
  startCrawlDate?: string
  endCrawlDate?: string
  contents?: {
    text?: boolean | { maxCharacters?: number; includeHtmlTags?: boolean }
    highlights?: boolean | { numSentences?: number; highlightsPerUrl?: number }
    summary?: boolean | { query?: string }
  }
}

interface ExaResult {
  title: string
  url: string
  id: string
  score?: number
  publishedDate?: string
  author?: string
  text?: string
  highlights?: string[]
  summary?: string
}

interface ExaResponse {
  requestId?: string
  resolvedSearchType?: string
  results?: ExaResult[]
  autopromptString?: string
}

/**
 * Search the web using Exa API
 */
export async function searchWithExa(
  query: string,
  apiKey: string,
  options: ExaSearchOptions = {}
): Promise<SearchResponse> {
  const {
    maxResults,
    type = "auto",
    useAutoprompt = true,
    includeDomains,
    excludeDomains,
    includeText,
    excludeText,
    startPublishedDate,
    endPublishedDate,
    startCrawlDate,
    endCrawlDate,
    includeRawContent,
    contents,
    category,
  } = options

  if (!apiKey) {
    throw new Error("Exa API key is required")
  }

  const startTime = Date.now()
  const wantRawContent = Boolean(includeRawContent)
  const effectiveContents =
    contents ?? (wantRawContent ? { highlights: true, text: true } : { highlights: true })

  const requestBody: Record<string, unknown> = {
    query,
    type,
    numResults: clampMaxResults(maxResults, 10, 100),
    useAutoprompt,
    contents: effectiveContents,
  }

  if (includeDomains && includeDomains.length > 0) requestBody.includeDomains = includeDomains
  if (excludeDomains && excludeDomains.length > 0) requestBody.excludeDomains = excludeDomains
  if (includeText && includeText.length > 0) requestBody.includeText = includeText
  if (excludeText && excludeText.length > 0) requestBody.excludeText = excludeText
  if (startPublishedDate) requestBody.startPublishedDate = startPublishedDate
  if (endPublishedDate) requestBody.endPublishedDate = endPublishedDate
  if (startCrawlDate) requestBody.startCrawlDate = startCrawlDate
  if (endCrawlDate) requestBody.endCrawlDate = endCrawlDate
  if (category) requestBody.category = category

  const response = await exaFetch(EXA_API_URL, {
    method: "POST",
    signal: options.signal,
    headers: {
      "x-api-key": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(requestBody),
  })
  await assertProviderOk("Exa", response)

  const data: ExaResponse = await response.json()

  const results: SearchResult[] = (data.results ?? []).map((result) => {
    let content = result.text || ""
    if (result.highlights && result.highlights.length > 0) {
      content = result.highlights.join(" ... ")
    }
    if (result.summary) {
      content = result.summary
    }

    return {
      title: result.title,
      url: result.url,
      content,
      score: result.score || 0,
      publishedDate: result.publishedDate,
      source: result.author,
      ...(wantRawContent && typeof result.text === "string" && result.text
        ? { rawContent: result.text }
        : {}),
    }
  })

  return {
    provider: "exa",
    query,
    results,
    responseTime: Date.now() - startTime,
    totalResults: results.length,
  }
}

interface ExaContentsResponse {
  results?: Array<{ url: string; title?: string; text?: string; publishedDate?: string }>
  statuses?: Array<{
    id: string
    status: "success" | "error"
    error?: { tag?: string; httpStatusCode?: number | null } | null
  }>
}

export type ExaReadOutcome =
  | { ok: true; title?: string; text: string; publishedDate?: string }
  | { ok: false; tag: string; httpStatusCode?: number }

/**
 * Read exactly one URL through Exa `/contents`. Per-URL failures arrive in
 * `statuses[]` under HTTP 200 (e.g. `CRAWL_NOT_FOUND`, `CRAWL_HTTP_403`,
 * `CRAWL_TIMEOUT`) and return `{ ok: false }`; a request-level failure throws
 * {@link ProviderHttpError}.
 */
export async function readWithExa(
  url: string,
  apiKey: string,
  options: { signal?: AbortSignal; maxCharacters?: number; livecrawlTimeoutMs?: number } = {}
): Promise<ExaReadOutcome> {
  if (!apiKey) throw new Error("Exa API key is required")
  const body: Record<string, unknown> = {
    urls: [url],
    text: options.maxCharacters ? { maxCharacters: options.maxCharacters } : true,
  }
  if (options.livecrawlTimeoutMs) {
    body.livecrawlTimeout = Math.min(90_000, Math.max(1, Math.floor(options.livecrawlTimeoutMs)))
  }
  const response = await exaFetch("https://api.exa.ai/contents", {
    method: "POST",
    signal: options.signal,
    headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  await assertProviderOk("Exa", response)

  const data = (await response.json()) as ExaContentsResponse
  const status = data.statuses?.find((s) => s.id === url) ?? data.statuses?.[0]
  if (status?.status === "error") {
    return {
      ok: false,
      tag: status.error?.tag ?? "CRAWL_UNKNOWN_ERROR",
      ...(typeof status.error?.httpStatusCode === "number"
        ? { httpStatusCode: status.error.httpStatusCode }
        : {}),
    }
  }
  const result = data.results?.[0]
  if (!result?.text?.trim()) return { ok: false, tag: "EMPTY_CONTENT" }
  return {
    ok: true,
    text: result.text,
    ...(result.title ? { title: result.title } : {}),
    ...(result.publishedDate ? { publishedDate: result.publishedDate } : {}),
  }
}

/**
 * Test Exa API connection
 */
export async function testExaConnection(apiKey: string): Promise<boolean> {
  try {
    await searchWithExa("test", apiKey, { maxResults: 1 })
    return true
  } catch {
    return false
  }
}
