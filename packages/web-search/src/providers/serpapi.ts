/**
 * SerpAPI Provider
 * Multi-engine SERP API (Google, Bing, Yahoo, Yandex, Baidu, DuckDuckGo).
 *
 * Uses each engine's required query parameter (`p` for Yahoo, `text` for
 * Yandex, `q` otherwise) and sends Google-only filters (`gl`, `hl`, `tbs`,
 * `safe`, `google_domain`, `tbm`) only on Google searches.
 */

import type {
  SearchDiagnostics,
  SearchOptions,
  SearchResponse,
  SearchResult,
  SearchImage,
} from "../types"
import { serpApiFetch } from "../proxy-search-fetch"
import { assertProviderOk, clampMaxResults, rankScore, recencyToGoogleTbs } from "./_shared"

const SERPAPI_URL = "https://serpapi.com/search.json"

export type SerpAPIEngine = "google" | "bing" | "yahoo" | "yandex" | "baidu" | "duckduckgo"

export interface SerpAPIOptions extends Omit<SearchOptions, "safeSearch"> {
  engine?: SerpAPIEngine
  location?: string
  googleDomain?: string
  /** Accepts the unified levels and SerpAPI's legacy native spelling. */
  safeSearch?: SearchOptions["safeSearch"] | "active"
  tbm?: "nws" | "isch" | "vid" | "bks" | "shop"
  start?: number
}

function mapSafeSearch(safeSearch: SerpAPIOptions["safeSearch"]): "active" | "off" {
  if (safeSearch === "off") return "off"
  return "active"
}

function queryParamForEngine(engine: SerpAPIEngine): string {
  if (engine === "yahoo") return "p"
  if (engine === "yandex") return "text"
  return "q"
}

interface SerpAPIOrganicResult {
  position?: number
  title: string
  link: string
  snippet: string
  date?: string
  source?: string
  favicon?: string
  thumbnail?: string
}

interface SerpAPIImageResult {
  position?: number
  title: string
  link: string
  thumbnail: string
  original: string
  source?: string
}

interface SerpAPINewsResult {
  position?: number
  title: string
  link: string
  snippet: string
  date?: string
  source?: string
  thumbnail?: string
}

interface SerpAPIResponse {
  search_information?: {
    total_results?: number
    time_taken_displayed?: number
    organic_results_state?: string
  }
  organic_results?: SerpAPIOrganicResult[]
  images_results?: SerpAPIImageResult[]
  news_results?: SerpAPINewsResult[]
  answer_box?: {
    type: string
    answer?: string
    snippet?: string
    snippet_highlighted_words?: string[]
    title?: string
    link?: string
  }
  knowledge_graph?: {
    title?: string
    description?: string
    source?: { name: string; link: string }
  }
}

export async function searchWithSerpAPI(
  query: string,
  apiKey: string,
  options: SerpAPIOptions = {}
): Promise<SearchResponse> {
  const {
    maxResults,
    engine = "google",
    country,
    language,
    recency,
    location,
    googleDomain = "google.com",
    safeSearch,
    tbm,
    start = 0,
  } = options

  if (!apiKey) {
    throw new Error("SerpAPI API key is required")
  }

  const startTime = Date.now()
  const isGoogle = engine === "google"
  const degradedControls: NonNullable<SearchDiagnostics["degradedControls"]> = []

  // SerpAPI's GET endpoint requires `api_key` in the query string.
  const params = new URLSearchParams({
    engine,
    [queryParamForEngine(engine)]: query,
    api_key: apiKey,
  })

  if (isGoogle) {
    params.append("num", String(clampMaxResults(maxResults, 10, 100)))
    params.append("start", String(Math.max(0, Math.floor(start))))
    params.append("safe", mapSafeSearch(safeSearch))
    if (country) params.append("gl", country)
    if (language) params.append("hl", language)
    if (location) params.append("location", location)
    if (googleDomain) params.append("google_domain", googleDomain)
    if (tbm) params.append("tbm", tbm)
    const tbs = recencyToGoogleTbs(recency)
    if (tbs) params.append("tbs", tbs)
  } else {
    if (country) degradedControls.push("country")
    if (language) degradedControls.push("language")
    if (recency && recency !== "any") degradedControls.push("recency")
    if (safeSearch !== undefined) degradedControls.push("safeSearch")
  }

  const response = await serpApiFetch(`${SERPAPI_URL}?${params.toString()}`, {
    method: "GET",
    signal: options.signal,
  })
  await assertProviderOk("SerpAPI", response)

  const data: SerpAPIResponse = await response.json()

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

  if (data.news_results) {
    const newsResults = data.news_results.map((result, index) => ({
      title: result.title,
      url: result.link,
      content: result.snippet ?? "",
      score: rankScore(result.position, index),
      publishedDate: result.date,
      source: result.source,
      thumbnail: result.thumbnail,
    }))
    results = [...results, ...newsResults]
  }

  if (data.images_results) {
    images = data.images_results.map((result) => ({
      url: result.original,
      thumbnailUrl: result.thumbnail,
      title: result.title,
    }))
  }

  if (data.answer_box?.answer) {
    answer = data.answer_box.answer
  } else if (data.answer_box?.snippet) {
    answer = data.answer_box.snippet
  } else if (data.knowledge_graph?.description) {
    answer = data.knowledge_graph.description
  }

  const limit = clampMaxResults(maxResults, 10, 100)
  if (!isGoogle && results.length > limit) {
    results = results.slice(0, limit)
  }

  return {
    provider: "serpapi",
    query,
    answer,
    results,
    images,
    responseTime: Date.now() - startTime,
    totalResults: data.search_information?.total_results,
    ...(degradedControls.length > 0 ? { diagnostics: { degradedControls } } : {}),
  }
}

export async function searchNewsWithSerpAPI(
  query: string,
  apiKey: string,
  options: Omit<SerpAPIOptions, "tbm"> = {}
): Promise<SearchResponse> {
  return searchWithSerpAPI(query, apiKey, { ...options, tbm: "nws" })
}

export async function searchImagesWithSerpAPI(
  query: string,
  apiKey: string,
  options: Omit<SerpAPIOptions, "tbm"> = {}
): Promise<SearchResponse> {
  return searchWithSerpAPI(query, apiKey, { ...options, tbm: "isch" })
}

export async function testSerpAPIConnection(apiKey: string): Promise<boolean> {
  try {
    await searchWithSerpAPI("test", apiKey, { maxResults: 1 })
    return true
  } catch {
    return false
  }
}
