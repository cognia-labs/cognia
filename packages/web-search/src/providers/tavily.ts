/**
 * Tavily Search Provider
 * AI-optimized search engine with answer generation.
 *
 * Auth uses the documented `Authorization: Bearer` header
 * (https://docs.tavily.com), so the key never rides inside a JSON body or URL.
 */

import type {
  SearchImage,
  SearchOptions,
  SearchRecency,
  SearchResponse,
  SearchResult,
} from "../types"
import { tavilyFetch } from "../proxy-search-fetch"
import { assertProviderOk, clampMaxResults } from "./_shared"

const TAVILY_SEARCH_URL = "https://api.tavily.com/search"
const TAVILY_EXTRACT_URL = "https://api.tavily.com/extract"

export interface TavilySearchOptions extends Omit<SearchOptions, "includeRawContent"> {
  includeRawContent?: false | "text" | "markdown"
  /** Tavily's vertical: `news` searches news sources. */
  topic?: "general" | "news"
}

interface TavilyApiResult {
  title: string
  url: string
  content: string
  score: number
  published_date?: string
  raw_content?: string | null
}

interface TavilyApiResponse {
  query: string
  answer?: string
  results: TavilyApiResult[]
  images?: Array<string | { url: string; description?: string }>
  response_time?: number
}

interface TavilyExtractResult {
  url: string
  raw_content?: string
  images?: string[]
}

interface TavilyExtractResponse {
  results?: TavilyExtractResult[]
  failed_results?: Array<{ url: string; error: string }>
}

const TIME_RANGE: Partial<Record<SearchRecency, string>> = {
  day: "day",
  week: "week",
  month: "month",
  year: "year",
}

function authHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }
}

/**
 * Search the web using Tavily API
 */
export async function searchWithTavily(
  query: string,
  apiKey: string,
  options: TavilySearchOptions = {}
): Promise<SearchResponse> {
  const {
    maxResults,
    searchDepth = "basic",
    includeAnswer = true,
    includeRawContent = false,
    includeDomains,
    excludeDomains,
    recency,
    safeSearch,
    topic = "general",
  } = options

  if (!apiKey) {
    throw new Error("Tavily API key is required")
  }

  const startTime = Date.now()
  const requestBody: Record<string, unknown> = {
    query,
    topic,
    max_results: clampMaxResults(maxResults, 5, 20),
    search_depth: searchDepth === "deep" ? "advanced" : searchDepth,
    include_answer: includeAnswer,
    include_raw_content: includeRawContent,
  }
  if (includeDomains?.length) requestBody.include_domains = includeDomains
  if (excludeDomains?.length) requestBody.exclude_domains = excludeDomains
  const timeRange = recency ? TIME_RANGE[recency] : undefined
  if (timeRange) requestBody.time_range = timeRange
  // `safe_search` is a boolean filter; moderate and strict both turn it on.
  if (safeSearch) requestBody.safe_search = safeSearch !== "off"

  const response = await tavilyFetch(TAVILY_SEARCH_URL, {
    method: "POST",
    signal: options.signal,
    headers: authHeaders(apiKey),
    body: JSON.stringify(requestBody),
  })
  await assertProviderOk("Tavily", response)

  const data: TavilyApiResponse = await response.json()

  const results: SearchResult[] = (data.results ?? []).map((result) => ({
    title: result.title,
    url: result.url,
    content: result.content ?? "",
    score: result.score,
    publishedDate: result.published_date,
    ...(includeRawContent && typeof result.raw_content === "string" && result.raw_content
      ? { rawContent: result.raw_content }
      : {}),
  }))
  const images: SearchImage[] = (data.images ?? [])
    .map((image) =>
      typeof image === "string"
        ? { url: image }
        : { url: image.url, ...(image.description ? { title: image.description } : {}) }
    )
    .filter((image) => typeof image.url === "string" && image.url !== "")

  return {
    provider: "tavily",
    query,
    answer: data.answer,
    results,
    ...(images.length > 0 ? { images } : {}),
    responseTime: Date.now() - startTime,
  }
}

export type TavilyExtractOutcome =
  { ok: true; markdown: string; images?: string[] } | { ok: false; error: string }

/**
 * Read exactly one URL through Tavily Extract as Markdown. A per-URL failure
 * (`failed_results`, or an empty `results` under HTTP 200) returns
 * `{ ok: false }`; a request-level failure throws {@link ProviderHttpError}.
 */
export async function extractWithTavily(
  url: string,
  apiKey: string,
  options: { signal?: AbortSignal; timeoutSeconds?: number } = {}
): Promise<TavilyExtractOutcome> {
  if (!apiKey) throw new Error("Tavily API key is required")
  const body: Record<string, unknown> = { urls: [url], format: "markdown", extract_depth: "basic" }
  if (options.timeoutSeconds) {
    body.timeout = Math.min(60, Math.max(1, Math.floor(options.timeoutSeconds)))
  }
  const response = await tavilyFetch(TAVILY_EXTRACT_URL, {
    method: "POST",
    signal: options.signal,
    headers: authHeaders(apiKey),
    body: JSON.stringify(body),
  })
  await assertProviderOk("Tavily", response)

  const data: TavilyExtractResponse = await response.json()
  const failed = data.failed_results?.[0]
  if (failed) return { ok: false, error: failed.error || "extract failed" }
  const result = data.results?.[0]
  if (!result?.raw_content?.trim()) return { ok: false, error: "empty_content" }
  return {
    ok: true,
    markdown: result.raw_content,
    ...(result.images?.length ? { images: result.images } : {}),
  }
}

/**
 * Test Tavily API connection
 */
export async function testTavilyConnection(apiKey: string): Promise<boolean> {
  try {
    await searchWithTavily("test", apiKey, { maxResults: 1 })
    return true
  } catch {
    return false
  }
}
