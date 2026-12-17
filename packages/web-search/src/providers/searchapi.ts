/**
 * SearchAPI.io Provider
 * Multi-engine aggregator (Google, Bing, Baidu, Yandex, DuckDuckGo).
 *
 * Auth rides in the `Authorization: Bearer` header rather than `?api_key=`.
 * Wire parameters follow each SearchAPI engine's documented schema:
 * - `google`: `gl`, `hl`, `location`, `google_domain`, `safe=active|off`, `time_period`, `num`, `page`
 * - `google_news`: `gl`, `hl`, `location`, `time_period`, `num`, `page` (no `safe`)
 * - `google_images`: `gl`, `hl`, `location`, `safe=active|off`, `time_period`, `page` (returns `images[]`)
 * - `google_scholar`: `hl`, `num`, `page` (no `safe`, `gl`, `time_period`)
 * - non-Google engines (`bing`, `baidu`, `yandex`, `duckduckgo`): query only + client-side slice
 */

import type {
  SearchDiagnostics,
  SearchOptions,
  SearchRecency,
  SearchResponse,
  SearchResult,
  SearchImage,
} from "../types"
import { searchApiFetch } from "../proxy-search-fetch"
import { assertProviderOk, clampMaxResults, rankScore } from "./_shared"

const SEARCHAPI_URL = "https://www.searchapi.io/api/v1/search"

export type SearchAPIEngine =
  | "google"
  | "google_news"
  | "google_images"
  | "google_videos"
  | "google_scholar"
  | "bing"
  | "bing_news"
  | "bing_images"
  | "baidu"
  | "yandex"
  | "duckduckgo"

export interface SearchAPIOptions extends Omit<SearchOptions, "safeSearch"> {
  engine?: SearchAPIEngine
  location?: string
  googleDomain?: string
  /** Accepts the unified levels and the legacy boolean adapter option. */
  safeSearch?: SearchOptions["safeSearch"] | boolean
  page?: number
}

const SEARCHAPI_TIME_PERIOD: Partial<Record<SearchRecency, string>> = {
  day: "last_day",
  week: "last_week",
  month: "last_month",
  year: "last_year",
}

function isSafeSearchActive(safeSearch: SearchAPIOptions["safeSearch"]): boolean {
  if (safeSearch === undefined) return true
  return safeSearch !== false && safeSearch !== "off"
}

interface SearchAPIOrganicResult {
  position?: number
  title: string
  link: string
  snippet?: string
  date?: string
  source?: string
  favicon?: string
  thumbnail?: string
}

interface SearchAPIImageResult {
  position?: number
  title?: string
  link?: string
  thumbnail?: string
  original?: string | { link?: string; width?: number; height?: number }
  source?: string | { name?: string; link?: string }
  width?: number
  height?: number
}

interface SearchAPINewsResult {
  position?: number
  title: string
  link: string
  snippet?: string
  date?: string
  source?: string
  thumbnail?: string
}

interface SearchAPIResponse {
  search_information?: {
    total_results?: number
    time_taken_displayed?: number
  }
  organic_results?: SearchAPIOrganicResult[]
  /** SearchAPI `/docs/google-images` returns top-level `images`. */
  images?: SearchAPIImageResult[]
  /** Legacy/fallback key kept for backwards compatibility with older mocks/responses. */
  image_results?: SearchAPIImageResult[]
  news_results?: SearchAPINewsResult[]
  ai_overview?: {
    text: string
    sources?: Array<{ title: string; link: string }>
  }
  answer_box?: {
    type: string
    answer?: string
    snippet?: string
    title?: string
    link?: string
  }
}

/**
 * Search using SearchAPI.io
 */
export async function searchWithSearchAPI(
  query: string,
  apiKey: string,
  options: SearchAPIOptions = {}
): Promise<SearchResponse> {
  const {
    maxResults,
    engine = "google",
    country,
    language,
    recency,
    location,
    googleDomain,
    safeSearch,
    page = 1,
  } = options

  if (!apiKey) {
    throw new Error("SearchAPI API key is required")
  }

  const startTime = Date.now()
  const limit = clampMaxResults(maxResults, 10, 100)
  const isGoogleWeb = engine === "google"
  const isGoogleNews = engine === "google_news"
  const isGoogleImages = engine === "google_images"
  const isGoogleScholar = engine === "google_scholar"
  const isGoogleFamily = isGoogleWeb || isGoogleNews || isGoogleImages || isGoogleScholar
  const degradedControls: NonNullable<SearchDiagnostics["degradedControls"]> = []

  const params = new URLSearchParams({
    engine,
    q: query,
  })

  if (isGoogleFamily) {
    if (!isGoogleImages) params.append("num", String(limit))
    params.append("page", String(Math.max(1, Math.floor(page))))
    if (language) params.append("hl", language)
    if (location && !isGoogleScholar) params.append("location", location)
    if (googleDomain && isGoogleWeb) params.append("google_domain", googleDomain)

    if (!isGoogleScholar) {
      if (country) params.append("gl", country)
      const timePeriod = recency ? SEARCHAPI_TIME_PERIOD[recency] : undefined
      if (timePeriod) params.append("time_period", timePeriod)
    } else {
      if (country) degradedControls.push("country")
      if (recency && recency !== "any") degradedControls.push("recency")
    }

    if (isGoogleWeb || isGoogleImages) {
      if (safeSearch !== undefined || isGoogleWeb) {
        params.append("safe", isSafeSearchActive(safeSearch) ? "active" : "off")
      }
    } else if (safeSearch !== undefined) {
      degradedControls.push("safeSearch")
    }
  } else {
    if (country) degradedControls.push("country")
    if (language) degradedControls.push("language")
    if (recency && recency !== "any") degradedControls.push("recency")
    if (safeSearch !== undefined) degradedControls.push("safeSearch")
  }

  const response = await searchApiFetch(`${SEARCHAPI_URL}?${params.toString()}`, {
    method: "GET",
    signal: options.signal,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
  })
  await assertProviderOk("SearchAPI", response)

  const data: SearchAPIResponse = await response.json()

  let results: SearchResult[] = []
  let images: SearchImage[] | undefined
  let answer: string | undefined

  if (data.organic_results) {
    results = data.organic_results.map((result, index) => ({
      title: result.title,
      url: result.link,
      content: result.snippet ?? "",
      score: rankScore(result.position, index),
      publishedDate: result.date,
      source: result.source,
      favicon: result.favicon,
      thumbnail: result.thumbnail,
    }))
  }

  if (data.news_results && engine.includes("news")) {
    results = data.news_results.map((result, index) => ({
      title: result.title,
      url: result.link,
      content: result.snippet ?? "",
      score: rankScore(result.position, index),
      publishedDate: result.date,
      source: result.source,
      thumbnail: result.thumbnail,
    }))
  }

  const rawImages = data.images ?? data.image_results
  if (rawImages && engine.includes("images")) {
    images = rawImages
      .map((result): SearchImage | null => {
        const originalObj = typeof result.original === "object" ? result.original : undefined
        const url =
          (typeof result.original === "string" ? result.original : originalObj?.link) ??
          result.link ??
          ""
        if (!url) return null
        return {
          url,
          ...(result.thumbnail ? { thumbnailUrl: result.thumbnail } : {}),
          ...(result.title ? { title: result.title } : {}),
          ...(typeof (result.width ?? originalObj?.width) === "number"
            ? { width: result.width ?? originalObj?.width }
            : {}),
          ...(typeof (result.height ?? originalObj?.height) === "number"
            ? { height: result.height ?? originalObj?.height }
            : {}),
        }
      })
      .filter((img): img is SearchImage => img !== null)
      .slice(0, limit)
  }

  if (data.ai_overview?.text) {
    answer = data.ai_overview.text
  } else if (data.answer_box?.answer) {
    answer = data.answer_box.answer
  } else if (data.answer_box?.snippet) {
    answer = data.answer_box.snippet
  }

  if (results.length > limit) {
    results = results.slice(0, limit)
  }

  return {
    provider: "searchapi",
    query,
    answer,
    results,
    images,
    responseTime: Date.now() - startTime,
    totalResults: data.search_information?.total_results,
    ...(degradedControls.length > 0 ? { diagnostics: { degradedControls } } : {}),
  }
}

export async function searchNewsWithSearchAPI(
  query: string,
  apiKey: string,
  options: Omit<SearchAPIOptions, "engine"> = {}
): Promise<SearchResponse> {
  return searchWithSearchAPI(query, apiKey, { ...options, engine: "google_news" })
}

export async function searchImagesWithSearchAPI(
  query: string,
  apiKey: string,
  options: Omit<SearchAPIOptions, "engine"> = {}
): Promise<SearchResponse> {
  return searchWithSearchAPI(query, apiKey, { ...options, engine: "google_images" })
}

export async function searchScholarWithSearchAPI(
  query: string,
  apiKey: string,
  options: Omit<SearchAPIOptions, "engine"> = {}
): Promise<SearchResponse> {
  return searchWithSearchAPI(query, apiKey, { ...options, engine: "google_scholar" })
}

export async function testSearchAPIConnection(apiKey: string): Promise<boolean> {
  try {
    await searchWithSearchAPI("test", apiKey, { maxResults: 1 })
    return true
  } catch {
    return false
  }
}
