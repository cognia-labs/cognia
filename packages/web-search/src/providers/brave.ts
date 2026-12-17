/**
 * Brave Search Provider
 * Brave Search API - Privacy-focused search engine
 * https://brave.com/search/api/
 */

import type {
  SearchDiagnostics,
  SearchOptions,
  SearchResponse,
  SearchResult,
  SearchImage,
  SearchRecency,
} from "../types"
import { braveFetch } from "../proxy-search-fetch"
import { assertProviderOk, clampMaxResults, rankScore } from "./_shared"

const BRAVE_SEARCH_URL = "https://api.search.brave.com/res/v1/web/search"
const BRAVE_NEWS_URL = "https://api.search.brave.com/res/v1/news/search"
const BRAVE_IMAGES_URL = "https://api.search.brave.com/res/v1/images/search"
const BRAVE_VIDEOS_URL = "https://api.search.brave.com/res/v1/videos/search"

/** Brave Web/News/Videos accept `count` 1..20 (higher values return HTTP 422). */
const BRAVE_MAX_COUNT = 20

export interface BraveSearchOptions extends SearchOptions {
  safesearch?: "off" | "moderate" | "strict"
  freshness?: "pd" | "pw" | "pm" | "py" | "none"
  textDecorations?: boolean
  spellcheck?: boolean
  goggles?: string[]
  units?: "metric" | "imperial"
  extraSnippets?: boolean
  summary?: boolean
}

interface BraveWebResult {
  title: string
  url: string
  is_source_local: boolean
  is_source_both: boolean
  description: string
  page_age?: string
  page_fetched?: string
  profile?: { name: string; url: string; long_name: string; img: string }
  language?: string
  family_friendly?: boolean
  type?: string
  subtype?: string
  meta_url?: {
    scheme: string
    netloc: string
    hostname: string
    favicon: string
    path: string
  }
  thumbnail?: {
    src: string
    height?: number
    width?: number
    bg_color?: string
    original?: string
    logo?: boolean
    duplicated?: boolean
    theme?: string
  }
  extra_snippets?: string[]
}

interface BraveNewsResult {
  title: string
  url: string
  description: string
  age?: string
  page_age?: string
  meta_url?: {
    scheme: string
    netloc: string
    hostname: string
    favicon: string
    path: string
  }
  thumbnail?: { src: string; height?: number; width?: number }
  source?: string
}

interface BraveImageResult {
  title: string
  url: string
  source: string
  page_fetched?: string
  thumbnail?: { src: string; height?: number; width?: number }
  properties?: { url: string; height?: number; width?: number; format?: string }
}

interface BraveVideoResult {
  title: string
  url: string
  description?: string
  age?: string
  page_age?: string
  meta_url?: {
    scheme: string
    netloc: string
    hostname: string
    favicon: string
    path: string
  }
  thumbnail?: { src: string; height?: number; width?: number }
  video?: {
    duration?: string
    views?: string
    creator?: string
    publisher?: string
    requires_subscription?: boolean
  }
}

interface BraveSearchResponse {
  type?: string
  web?: {
    type?: string
    results?: BraveWebResult[]
    family_friendly?: boolean
  }
  news?: { type?: string; results?: BraveNewsResult[] }
  videos?: { type?: string; results?: BraveVideoResult[] }
  infobox?: {
    type?: string
    title?: string
    url?: string
    description?: string
    long_desc?: string
  }
}

interface BraveImagesResponse {
  type?: string
  results?: BraveImageResult[]
}

function mapRecencyToFreshness(recency?: SearchRecency): string | undefined {
  if (!recency || recency === "any") return undefined
  const mapping: Record<SearchRecency, string> = {
    day: "pd",
    week: "pw",
    month: "pm",
    year: "py",
    any: "none",
  }
  return mapping[recency]
}

export async function searchWithBrave(
  query: string,
  apiKey: string,
  options: BraveSearchOptions = {}
): Promise<SearchResponse> {
  const {
    maxResults,
    country,
    language,
    recency,
    safesearch = "moderate",
    textDecorations = false,
    spellcheck = true,
    extraSnippets = false,
    summary = false,
  } = options

  if (!apiKey) {
    throw new Error("Brave API key is required")
  }

  const startTime = Date.now()

  const params = new URLSearchParams({
    q: query,
    count: String(clampMaxResults(maxResults, 10, BRAVE_MAX_COUNT)),
    safesearch,
    text_decorations: textDecorations.toString(),
    spellcheck: spellcheck.toString(),
    extra_snippets: extraSnippets.toString(),
    summary: summary.toString(),
  })

  if (country) params.append("country", country)
  if (language) {
    params.append("search_lang", language)
    params.append("ui_lang", language)
  }

  const freshness = mapRecencyToFreshness(recency)
  if (freshness) params.append("freshness", freshness)

  const response = await braveFetch(`${BRAVE_SEARCH_URL}?${params.toString()}`, {
    method: "GET",
    signal: options.signal,
    headers: {
      Accept: "application/json",
      "Accept-Encoding": "gzip",
      "X-Subscription-Token": apiKey,
    },
  })
  await assertProviderOk("Brave", response)

  const data: BraveSearchResponse = await response.json()

  const results: SearchResult[] = (data.web?.results ?? []).map((result, index) => ({
    title: result.title,
    url: result.url,
    content: result.description ?? "",
    score: rankScore(index, index, false),
    publishedDate: result.page_age,
    source: result.meta_url?.hostname,
    favicon: result.meta_url?.favicon,
    thumbnail: result.thumbnail?.src,
  }))

  let answer: string | undefined
  if (data.infobox?.description) {
    answer = data.infobox.long_desc || data.infobox.description
  }

  return {
    provider: "brave",
    query,
    answer,
    results,
    responseTime: Date.now() - startTime,
  }
}

export async function searchNewsWithBrave(
  query: string,
  apiKey: string,
  options: BraveSearchOptions = {}
): Promise<SearchResponse> {
  const {
    maxResults,
    country,
    language,
    recency,
    safesearch = "moderate",
    spellcheck = true,
  } = options

  if (!apiKey) {
    throw new Error("Brave API key is required")
  }

  const startTime = Date.now()

  const params = new URLSearchParams({
    q: query,
    count: String(clampMaxResults(maxResults, 10, BRAVE_MAX_COUNT)),
    safesearch,
    spellcheck: spellcheck.toString(),
  })

  if (country) params.append("country", country)
  if (language) params.append("search_lang", language)

  const freshness = mapRecencyToFreshness(recency)
  if (freshness) params.append("freshness", freshness)

  const response = await braveFetch(`${BRAVE_NEWS_URL}?${params.toString()}`, {
    method: "GET",
    signal: options.signal,
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": apiKey,
    },
  })
  await assertProviderOk("Brave News", response)

  const data: BraveSearchResponse = await response.json()

  const results: SearchResult[] = (data.news?.results ?? []).map((result, index) => ({
    title: result.title,
    url: result.url,
    content: result.description ?? "",
    score: rankScore(index, index, false),
    publishedDate: result.page_age || result.age,
    source: result.source || result.meta_url?.hostname,
    favicon: result.meta_url?.favicon,
    thumbnail: result.thumbnail?.src,
  }))

  return {
    provider: "brave",
    query,
    results,
    responseTime: Date.now() - startTime,
  }
}

export async function searchImagesWithBrave(
  query: string,
  apiKey: string,
  options: BraveSearchOptions = {}
): Promise<SearchResponse> {
  const {
    maxResults,
    country,
    language,
    recency,
    safesearch = "strict",
    spellcheck = true,
  } = options

  if (!apiKey) {
    throw new Error("Brave API key is required")
  }

  const startTime = Date.now()
  // Brave Images accepts only `off` or `strict` (rejecting `moderate`).
  const imageSafe = safesearch === "off" ? "off" : "strict"

  const params = new URLSearchParams({
    q: query,
    count: String(clampMaxResults(maxResults, 10, BRAVE_MAX_COUNT)),
    safesearch: imageSafe,
    spellcheck: spellcheck.toString(),
  })

  if (country) params.append("country", country)

  const response = await braveFetch(`${BRAVE_IMAGES_URL}?${params.toString()}`, {
    method: "GET",
    signal: options.signal,
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": apiKey,
    },
  })
  await assertProviderOk("Brave Images", response)

  const data: BraveImagesResponse = await response.json()

  const images: SearchImage[] = (data.results ?? []).map((result) => ({
    url: result.properties?.url || result.url,
    thumbnailUrl: result.thumbnail?.src,
    title: result.title,
    width: result.properties?.width,
    height: result.properties?.height,
  }))

  const degradedControls: NonNullable<SearchDiagnostics["degradedControls"]> = []
  if (recency && recency !== "any") degradedControls.push("recency")
  if (language) degradedControls.push("language")

  return {
    provider: "brave",
    query,
    results: [],
    images,
    responseTime: Date.now() - startTime,
    ...(degradedControls.length > 0 ? { diagnostics: { degradedControls } } : {}),
  }
}

export async function searchVideosWithBrave(
  query: string,
  apiKey: string,
  options: BraveSearchOptions = {}
): Promise<SearchResponse> {
  const {
    maxResults,
    country,
    language,
    recency,
    safesearch = "moderate",
    spellcheck = true,
  } = options

  if (!apiKey) {
    throw new Error("Brave API key is required")
  }

  const startTime = Date.now()

  const params = new URLSearchParams({
    q: query,
    count: String(clampMaxResults(maxResults, 10, BRAVE_MAX_COUNT)),
    safesearch,
    spellcheck: spellcheck.toString(),
  })

  if (country) params.append("country", country)
  if (language) params.append("search_lang", language)

  const response = await braveFetch(`${BRAVE_VIDEOS_URL}?${params.toString()}`, {
    method: "GET",
    signal: options.signal,
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": apiKey,
    },
  })
  await assertProviderOk("Brave Videos", response)

  const data: BraveSearchResponse = await response.json()

  const results: SearchResult[] = (data.videos?.results ?? []).map((result, index) => ({
    title: result.title,
    url: result.url,
    content: result.description || "",
    score: rankScore(index, index, false),
    publishedDate: result.page_age || result.age,
    source: result.video?.publisher || result.meta_url?.hostname,
    thumbnail: result.thumbnail?.src,
  }))

  const degradedControls: NonNullable<SearchDiagnostics["degradedControls"]> = []
  if (recency && recency !== "any") degradedControls.push("recency")

  return {
    provider: "brave",
    query,
    results,
    responseTime: Date.now() - startTime,
    ...(degradedControls.length > 0 ? { diagnostics: { degradedControls } } : {}),
  }
}

export async function testBraveConnection(apiKey: string): Promise<boolean> {
  try {
    await searchWithBrave("test", apiKey, { maxResults: 1 })
    return true
  } catch {
    return false
  }
}
