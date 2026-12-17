/**
 * Search Type Router
 *
 * The single mapping from (provider, search type, engine, controls) to the
 * adapter call that actually runs. Everything a UI badge, a validator or the
 * executor claims about a provider is derived from {@link ADAPTERS} here, so an
 * advertised specialization is always one the adapter implements.
 *
 * An explicit request this mapping cannot serve — a search type the provider
 * has no adapter for, an engine it does not list, or a mandatory safe-search
 * level it cannot enforce at the wire — fails with a
 * {@link SearchCapabilityError} BEFORE any network I/O. It is never silently
 * downgraded to general search.
 */

import {
  DEEPSEEK_QUERY_MAX_CHARS,
  getEnabledProviders,
  GOOGLE_AI_DEFAULT_MODEL,
  isProviderRetired,
  SEARCH_PROVIDERS,
  SEARXNG_ENGINE_PATTERN,
  TINYFISH_QUERY_MAX_CHARS,
  type SafeSearchLevel,
  type SearchOptions,
  type SearchProviderSettings,
  type SearchProviderType,
  type SearchResponse,
  type SearchType,
} from "./types"
import { stripUndefined } from "./strip-undefined"
import { normalizeSearchDomain } from "./search-constants"
import { recencyStartIso } from "./providers/_shared"

import {
  searchWithBrave,
  searchNewsWithBrave,
  searchImagesWithBrave,
  searchVideosWithBrave,
} from "./providers/brave"
import {
  searchWithGoogle,
  searchImagesWithGoogle,
  type GoogleSearchOptions,
} from "./providers/google"
import {
  searchWithSearchAPI,
  searchNewsWithSearchAPI,
  searchImagesWithSearchAPI,
  searchScholarWithSearchAPI,
  type SearchAPIEngine,
} from "./providers/searchapi"
import {
  searchWithSerpAPI,
  searchNewsWithSerpAPI,
  searchImagesWithSerpAPI,
  type SerpAPIEngine,
} from "./providers/serpapi"
import {
  searchWithSerper,
  searchNewsWithSerper,
  searchImagesWithSerper,
  searchVideosWithSerper,
  searchScholarWithSerper,
} from "./providers/serper"
import { searchWithExa } from "./providers/exa"
import { searchWithTavily, type TavilySearchOptions } from "./providers/tavily"
import { searchWithPerplexity } from "./providers/perplexity"
import { searchWithGoogleAI } from "./providers/google-ai"
import { searchWithDeepSeek } from "./providers/deepseek"
import { searchWithTinyFish } from "./providers/tinyfish"
import { searchWithSearXNG } from "./providers/searxng"
import { log } from "./log"

export type SearchTypeRouterOptions = SearchOptions

type RoutedSearchFunction = (
  query: string,
  settings: SearchProviderSettings,
  options: SearchOptions
) => Promise<SearchResponse>

/** Which optional request controls an adapter carries to the vendor. */
interface AdapterControls {
  recency: boolean
  country: boolean
  language: boolean
  /** Native include/exclude domain filter (the host filters results either way). */
  domains: boolean
}

interface AdapterEntry {
  types: { general: RoutedSearchFunction } & Partial<Record<SearchType, RoutedSearchFunction>>
  /**
   * Safe-search levels the adapter can enforce at the wire. A level absent
   * here is honoured only as advisory (disclosed as degraded); a mandatory
   * level absent here makes the provider ineligible.
   */
  safeSearch: readonly SafeSearchLevel[]
  /** `general` searches accept a provider-scoped engine. */
  engines: boolean
  /** Multi-engine SERP providers whose wire controls apply only on Google engines. */
  controlsGoogleEngineOnly?: boolean
  /** Vendor maximum query length in Unicode characters, when bounded. */
  maxQueryChars?: number
  controls: AdapterControls
}

const NONE: AdapterControls = { recency: false, country: false, language: false, domains: false }

/** Map the canonical level onto Google-family `safe=active|off` (active filters explicit results). */
function googleSafe(level: SafeSearchLevel | undefined): "active" | "off" {
  return level === "off" ? "off" : "active"
}

const ADAPTERS: Record<SearchProviderType, AdapterEntry> = {
  brave: {
    types: {
      general: (q, s, o) => searchWithBrave(q, s.apiKey, withBraveSafe(o)),
      news: (q, s, o) => searchNewsWithBrave(q, s.apiKey, withBraveSafe(o)),
      // Brave image search accepts only off|strict; moderate is enforced as strict.
      images: (q, s, o) =>
        searchImagesWithBrave(q, s.apiKey, {
          ...o,
          safesearch: o.safeSearch === "off" ? "off" : "strict",
        }),
      videos: (q, s, o) => searchVideosWithBrave(q, s.apiKey, withBraveSafe(o)),
    },
    safeSearch: ["off", "moderate", "strict"],
    engines: false,
    controls: { recency: true, country: true, language: true, domains: false },
  },
  // Retired 2025-08-11. Kept so stored records stay typed; never executed.
  bing: {
    types: {
      general: async () => {
        throw new SearchCapabilityError("bing", "retired", "Bing Web Search API was retired")
      },
    },
    safeSearch: [],
    engines: false,
    controls: NONE,
  },
  google: {
    types: {
      general: (q, s, o) => searchWithGoogle(q, s.apiKey, buildGoogleOptions(s, o)),
      images: (q, s, o) => searchImagesWithGoogle(q, s.apiKey, buildGoogleOptions(s, o)),
    },
    safeSearch: ["off", "moderate", "strict"],
    engines: false,
    controls: { recency: true, country: true, language: true, domains: false },
  },
  "google-ai": {
    types: {
      general: (q, s, o) =>
        searchWithGoogleAI(q, s.apiKey, {
          ...o,
          model: s.model?.trim() || GOOGLE_AI_DEFAULT_MODEL,
        }),
    },
    safeSearch: [],
    engines: false,
    controls: NONE,
  },
  searchapi: {
    types: {
      general: (q, s, o) => {
        const engine = resolveEngine("searchapi", s, o) as SearchAPIEngine
        return searchWithSearchAPI(q, s.apiKey, {
          ...o,
          engine,
          // Only default safeSearch on Google general search; avoid injecting a
          // synthetic safeSearch onto non-Google engines when caller omitted it.
          ...(o.safeSearch !== undefined
            ? { safeSearch: o.safeSearch }
            : engine === "google"
              ? { safeSearch: "moderate" }
              : {}),
        })
      },
      news: (q, s, o) => searchNewsWithSearchAPI(q, s.apiKey, withoutEngine(o)),
      images: (q, s, o) => searchImagesWithSearchAPI(q, s.apiKey, withoutEngine(o)),
      academic: (q, s, o) => searchScholarWithSearchAPI(q, s.apiKey, withoutEngine(o)),
    },
    safeSearch: ["off", "moderate", "strict"],
    engines: true,
    controlsGoogleEngineOnly: true,
    controls: { recency: true, country: true, language: true, domains: false },
  },
  serper: {
    types: {
      general: (q, s, o) => searchWithSerper(q, s.apiKey, o),
      news: (q, s, o) => searchNewsWithSerper(q, s.apiKey, o),
      images: (q, s, o) => searchImagesWithSerper(q, s.apiKey, o),
      videos: (q, s, o) => searchVideosWithSerper(q, s.apiKey, o),
      academic: (q, s, o) => searchScholarWithSerper(q, s.apiKey, o),
    },
    safeSearch: [],
    engines: false,
    controls: { recency: true, country: true, language: true, domains: false },
  },
  serpapi: {
    types: {
      general: (q, s, o) => {
        const engine = resolveEngine("serpapi", s, o) as SerpAPIEngine
        return searchWithSerpAPI(q, s.apiKey, {
          ...o,
          engine,
          ...(o.safeSearch !== undefined
            ? { safeSearch: o.safeSearch === "off" ? "off" : "active" }
            : engine === "google"
              ? { safeSearch: "active" }
              : {}),
        })
      },
      news: (q, s, o) =>
        searchNewsWithSerpAPI(q, s.apiKey, {
          ...withoutEngine(o),
          safeSearch: googleSafe(o.safeSearch),
        }),
      images: (q, s, o) =>
        searchImagesWithSerpAPI(q, s.apiKey, {
          ...withoutEngine(o),
          safeSearch: googleSafe(o.safeSearch),
        }),
    },
    safeSearch: ["off", "moderate", "strict"],
    engines: true,
    controlsGoogleEngineOnly: true,
    controls: { recency: true, country: true, language: true, domains: false },
  },
  exa: {
    types: {
      general: (q, s, o) => searchWithExa(q, s.apiKey, withExaRecency(o)),
      news: (q, s, o) => searchWithExa(q, s.apiKey, { ...withExaRecency(o), category: "news" }),
      academic: (q, s, o) =>
        searchWithExa(q, s.apiKey, { ...withExaRecency(o), category: "research paper" }),
    },
    safeSearch: [],
    engines: false,
    controls: { recency: true, country: false, language: false, domains: true },
  },
  tavily: {
    types: {
      general: (q, s, o) => searchWithTavily(q, s.apiKey, normalizeTavilyOptions(o, "general")),
      news: (q, s, o) => searchWithTavily(q, s.apiKey, normalizeTavilyOptions(o, "news")),
    },
    // `safe_search: true` filters adult content; moderate is enforced as that.
    safeSearch: ["off", "moderate", "strict"],
    engines: false,
    controls: { recency: true, country: false, language: false, domains: true },
  },
  perplexity: {
    types: {
      general: (q, s, o) => searchWithPerplexity(q, s.apiKey, o),
    },
    safeSearch: [],
    engines: false,
    controls: { recency: true, country: true, language: true, domains: true },
  },
  deepseek: {
    types: {
      general: (q, s, o) => searchWithDeepSeek(q, s.apiKey, o),
    },
    safeSearch: [],
    engines: false,
    maxQueryChars: DEEPSEEK_QUERY_MAX_CHARS,
    // Carried as `after:` / `lang:` / `site:` query operators.
    controls: { recency: true, country: false, language: true, domains: true },
  },
  tinyfish: {
    types: {
      general: (q, s, o) => searchWithTinyFish(q, s.apiKey, o),
      news: (q, s, o) => searchWithTinyFish(q, s.apiKey, o),
      academic: (q, s, o) => searchWithTinyFish(q, s.apiKey, o),
    },
    safeSearch: [],
    engines: false,
    maxQueryChars: TINYFISH_QUERY_MAX_CHARS,
    controls: { recency: true, country: false, language: true, domains: true },
  },
  searxng: {
    types: {
      general: (q, s, o) => searchWithSearXNG(q, s, o, "general"),
      news: (q, s, o) => searchWithSearXNG(q, s, o, "news"),
      images: (q, s, o) => searchWithSearXNG(q, s, o, "images"),
      videos: (q, s, o) => searchWithSearXNG(q, s, o, "videos"),
      academic: (q, s, o) => searchWithSearXNG(q, s, o, "academic"),
    },
    safeSearch: ["off", "moderate", "strict"],
    engines: true,
    controls: { recency: true, country: false, language: true, domains: false },
  },
}

/** Why a provider cannot serve a request; raised before any network I/O. */
export type SearchCapabilityReason =
  | "retired"
  | "missing-config"
  | "unsupported-type"
  | "unsupported-engine"
  | "safe-search-unenforceable"
  | "query-too-long"
  | "unknown-provider"

export class SearchCapabilityError extends Error {
  readonly provider: SearchProviderType
  readonly reason: SearchCapabilityReason
  constructor(provider: SearchProviderType, reason: SearchCapabilityReason, message: string) {
    super(message)
    this.name = "SearchCapabilityError"
    this.provider = provider
    this.reason = reason
  }
}

export function isSearchCapabilityError(error: unknown): error is SearchCapabilityError {
  return error instanceof SearchCapabilityError
}

/** What one provider's adapter really supports — the source for badges and validation. */
export interface EffectiveSearchCapabilities {
  provider: SearchProviderType
  types: SearchType[]
  safeSearch: readonly SafeSearchLevel[]
  engines: readonly { id: string; label: string }[]
  /** Free-form engine names (SearXNG instances define their own engine set). */
  freeFormEngines: boolean
  controls: AdapterControls
  answer: boolean
  rawContent: boolean
}

const ALL_TYPES: SearchType[] = ["general", "news", "academic", "images", "videos"]

export function getEffectiveSearchCapabilities(
  provider: SearchProviderType
): EffectiveSearchCapabilities | null {
  const entry = ADAPTERS[provider]
  const config = SEARCH_PROVIDERS[provider]
  if (!entry || !config) return null
  return {
    provider,
    types: ALL_TYPES.filter((t) => Boolean(entry.types[t])),
    safeSearch: entry.safeSearch,
    engines: entry.engines ? (config.engines ?? []) : [],
    freeFormEngines: entry.engines && config.integration === "self-hosted",
    controls: entry.controls,
    answer: config.features.aiAnswer,
    rawContent: config.features.contentExtraction,
  }
}

/** True when `level` must be enforced at the wire rather than honoured best-effort. */
export function isSafeSearchMandatory(
  options: Pick<SearchOptions, "safeSearch" | "safeSearchRequired">
): boolean {
  if (options.safeSearch === "strict") return true
  return options.safeSearch === "moderate" && options.safeSearchRequired === true
}

/** The engine a request resolves to for `provider`, or `undefined` for single-engine providers. */
export function resolveEngine(
  provider: SearchProviderType,
  settings: Pick<SearchProviderSettings, "engine"> | undefined,
  options: Pick<SearchOptions, "engine">
): string | undefined {
  const entry = ADAPTERS[provider]
  if (!entry?.engines) return undefined
  return (
    options.engine?.trim() ||
    settings?.engine?.trim() ||
    SEARCH_PROVIDERS[provider]?.defaultEngine ||
    undefined
  )
}

/**
 * Check one provider against one effective request, without I/O. Returns the
 * capability error the request would raise, or `null` when it is servable.
 */
export function checkProviderEligibility(
  provider: SearchProviderType,
  settings: Pick<SearchProviderSettings, "engine"> | undefined,
  options: SearchOptions,
  query?: string
): SearchCapabilityError | null {
  const entry = ADAPTERS[provider]
  if (!entry || !SEARCH_PROVIDERS[provider]) {
    return new SearchCapabilityError(provider, "unknown-provider", `Unknown provider: ${provider}`)
  }
  if (isProviderRetired(provider)) {
    return new SearchCapabilityError(
      provider,
      "retired",
      `${SEARCH_PROVIDERS[provider].name} has been retired by its vendor and cannot run`
    )
  }
  if (query !== undefined && entry.maxQueryChars !== undefined) {
    const len = [...query.trim()].length
    if (len > entry.maxQueryChars) {
      return new SearchCapabilityError(
        provider,
        "query-too-long",
        `${SEARCH_PROVIDERS[provider].name} accepts queries up to ${entry.maxQueryChars} characters (got ${len})`
      )
    }
  }
  const searchType = options.searchType ?? "general"
  if (!entry.types[searchType]) {
    return new SearchCapabilityError(
      provider,
      "unsupported-type",
      `${SEARCH_PROVIDERS[provider].name} does not support ${searchType} search`
    )
  }
  const engine = options.engine?.trim() || settings?.engine?.trim()
  if (engine) {
    const config = SEARCH_PROVIDERS[provider]
    const supported = !entry.engines
      ? false
      : config.integration === "self-hosted"
        ? SEARXNG_ENGINE_PATTERN.test(engine)
        : searchType === "general" && Boolean(config.engines?.some((e) => e.id === engine))
    // A non-general type on an engine-capable SERP provider runs on its fixed
    // vertical (Google News/Images/Scholar); only the default engine matches it.
    const defaultOnly =
      entry.engines &&
      config.integration !== "self-hosted" &&
      searchType !== "general" &&
      engine === config.defaultEngine
    if (!supported && !defaultOnly) {
      return new SearchCapabilityError(
        provider,
        "unsupported-engine",
        `${config.name} cannot serve engine "${engine}" for ${searchType} search`
      )
    }
  }
  const effectiveEngine = resolveEngine(provider, settings, options)
  const nonGoogleSerp =
    entry.controlsGoogleEngineOnly === true &&
    searchType === "general" &&
    Boolean(effectiveEngine && effectiveEngine !== "google")
  const searchApiNoSafeVertical =
    provider === "searchapi" && (searchType === "news" || searchType === "academic")
  const effectiveSafeSearch = nonGoogleSerp || searchApiNoSafeVertical ? [] : entry.safeSearch
  if (isSafeSearchMandatory(options) && !effectiveSafeSearch.includes(options.safeSearch!)) {
    return new SearchCapabilityError(
      provider,
      "safe-search-unenforceable",
      `${SEARCH_PROVIDERS[provider].name} cannot enforce ${options.safeSearch} safe search` +
        (nonGoogleSerp
          ? ` on engine "${effectiveEngine}"`
          : searchApiNoSafeVertical
            ? ` for ${searchType} search`
            : "")
    )
  }
  return null
}

/** Advisory controls the adapter cannot carry for this request. */
export function degradedControlsFor(
  provider: SearchProviderType,
  options: SearchOptions,
  settings?: Pick<SearchProviderSettings, "engine">
): NonNullable<NonNullable<SearchResponse["diagnostics"]>["degradedControls"]> {
  const entry = ADAPTERS[provider]
  if (!entry) return []
  const searchType = options.searchType ?? "general"
  const effectiveEngine = resolveEngine(provider, settings, options)
  const nonGoogleSerp =
    entry.controlsGoogleEngineOnly === true &&
    searchType === "general" &&
    Boolean(effectiveEngine && effectiveEngine !== "google")
  const searchApiNoSafeVertical =
    provider === "searchapi" && (searchType === "news" || searchType === "academic")
  const effectiveSafeSearch = nonGoogleSerp || searchApiNoSafeVertical ? [] : entry.safeSearch
  const effectiveControls: AdapterControls = nonGoogleSerp
    ? { recency: false, country: false, language: false, domains: entry.controls.domains }
    : {
        ...entry.controls,
        ...(provider === "searchapi" && searchType === "academic"
          ? { recency: false, country: false }
          : {}),
        ...(provider === "brave" && searchType === "images"
          ? { recency: false, language: false }
          : {}),
        ...(provider === "brave" && searchType === "videos" ? { recency: false } : {}),
        ...(provider === "tinyfish" && searchType === "academic" ? { recency: false } : {}),
      }
  const degraded: NonNullable<NonNullable<SearchResponse["diagnostics"]>["degradedControls"]> = []
  if (options.safeSearch && !effectiveSafeSearch.includes(options.safeSearch))
    degraded.push("safeSearch")
  if (options.recency && options.recency !== "any" && !effectiveControls.recency)
    degraded.push("recency")
  if (options.country && !effectiveControls.country) degraded.push("country")
  if (options.language && !effectiveControls.language) degraded.push("language")
  return degraded
}

function withoutEngine(options: SearchOptions): Omit<SearchOptions, "engine"> {
  const { engine: _engine, ...rest } = options
  return rest
}

function withBraveSafe<T extends SearchOptions>(options: T): T & { safesearch: SafeSearchLevel } {
  return { ...options, safesearch: options.safeSearch ?? "moderate" }
}

function withExaRecency(options: SearchOptions): SearchOptions & { startPublishedDate?: string } {
  const startPublishedDate = recencyStartIso(options.recency)
  return startPublishedDate ? { ...options, startPublishedDate } : options
}

function normalizeTavilyOptions(
  options: SearchOptions,
  topic: "general" | "news"
): TavilySearchOptions {
  const includeRawContent = options.includeRawContent === true ? "text" : options.includeRawContent
  return { ...options, includeRawContent, topic }
}

function buildGoogleOptions(
  settings: SearchProviderSettings,
  options?: SearchOptions
): GoogleSearchOptions {
  const cx = settings.cx?.trim()
  if (!cx) {
    throw new SearchCapabilityError(
      "google",
      "missing-config",
      "Google Custom Search Engine ID (cx) is required"
    )
  }

  // Google CSE supports a single `siteSearch` host natively (multi-domain
  // lists remain enforced host-side, so `ADAPTERS.google.controls.domains`
  // intentionally stays `false`). Normalize and deduplicate before checking.
  const normalizedIncludes = [
    ...new Set(
      (options?.includeDomains ?? [])
        .map(normalizeSearchDomain)
        .filter((d): d is string => d !== null)
    ),
  ]
  const normalizedExcludes = [
    ...new Set(
      (options?.excludeDomains ?? [])
        .map(normalizeSearchDomain)
        .filter((d): d is string => d !== null)
    ),
  ]
  let siteSearch: string | undefined
  let siteSearchFilter: "i" | "e" | undefined
  if (normalizedIncludes.length === 1) {
    siteSearch = normalizedIncludes[0]
    siteSearchFilter = "i"
  } else if (normalizedIncludes.length === 0 && normalizedExcludes.length === 1) {
    siteSearch = normalizedExcludes[0]
    siteSearchFilter = "e"
  }

  return {
    cx,
    maxResults: options?.maxResults,
    country: options?.country,
    language: options?.language,
    recency: options?.recency,
    ...(siteSearch ? { siteSearch, siteSearchFilter } : {}),
    safe: googleSafe(options?.safeSearch),
    signal: options?.signal,
  }
}

export function getProvidersForType(searchType: SearchType): SearchProviderType[] {
  return (Object.keys(ADAPTERS) as SearchProviderType[]).filter(
    (provider) => !isProviderRetired(provider) && Boolean(ADAPTERS[provider].types[searchType])
  )
}

export function providerSupportsType(
  provider: SearchProviderType,
  searchType: SearchType
): boolean {
  const entry = ADAPTERS[provider]
  if (!entry || isProviderRetired(provider)) return false
  return Boolean(entry.types[searchType])
}

/**
 * The highest-priority enabled provider whose adapter implements `searchType`,
 * or `null`. Never substitutes a provider that would run general search for a
 * specialized request.
 */
export function getBestProviderForType(
  searchType: SearchType,
  providerSettings: Partial<Record<SearchProviderType, SearchProviderSettings>>
): SearchProviderType | null {
  for (const settings of getEnabledProviders(providerSettings)) {
    if (providerSupportsType(settings.providerId, searchType)) {
      return settings.providerId
    }
  }
  return null
}

export async function routeSearch(
  query: string,
  provider: SearchProviderType,
  settings: SearchProviderSettings,
  options: SearchTypeRouterOptions = {}
): Promise<SearchResponse> {
  // Same precedence ladder as `search()` — explicit `undefined` fields in the
  // call-time options must not clobber the provider's `defaultOptions`.
  const mergedOptions: SearchTypeRouterOptions = {
    ...stripUndefined(settings.defaultOptions || {}),
    ...stripUndefined(options),
  }
  const searchType = mergedOptions.searchType || "general"

  const ineligible = checkProviderEligibility(provider, settings, mergedOptions, query)
  if (ineligible) throw ineligible

  const entry = ADAPTERS[provider]
  const searchFn = entry.types[searchType] ?? entry.types.general
  log.debug(`Routing ${searchType} search to ${provider}`)

  const response = await searchFn(query, settings, mergedOptions)
  // Static capability gaps plus whatever the adapter itself could not apply.
  const degraded = [
    ...new Set([
      ...(response.diagnostics?.degradedControls ?? []),
      ...degradedControlsFor(provider, mergedOptions, settings),
    ]),
  ]
  const engine = resolveEngine(provider, settings, mergedOptions)
  return {
    ...response,
    searchType,
    ...(engine && searchType === "general" ? { engine } : {}),
    ...(degraded.length > 0
      ? { diagnostics: { ...(response.diagnostics ?? {}), degradedControls: degraded } }
      : {}),
  }
}
