// Standalone (BYOK) web search → cited answer — framework-agnostic core.
//
// The multi-provider search runs client-side (`./search-service::search` →
// direct fetch to Tavily/Exa/…) and the answer synthesis runs on a model the
// HOST resolves and injects (`StandaloneAnswerDeps`, ADR-0068 E2's
// `{ model, fetch }` seam). In the app the binding is
// `lib/search/standalone-answer.ts`: it reads the settings store for the
// search-provider keys + result cap, and builds the model via
// `resolveStandaloneProvider` + `createFeatureProviderModel` with
// `getStreamingFetch()` / `browserDirectHeaders()` so the transport behavior
// is exactly the BYOK chat engine's. Other shells (CLI, sidecar) can inject
// their own config/model without touching this module.

import { generateText } from "ai"
import type { LanguageModel } from "ai"

import { generateThroughSeam, modelIdOf, type GenerationSeam } from "./generation-seam"
import { search } from "./search-service"
import { verifySource } from "./source-verification"
import { getEnabledProviders } from "./types"
import type {
  CredibilityLevel,
  SearchDiagnostics,
  SearchProviderSettings,
  SearchProviderType,
  SearchRecency,
  SearchResult,
  SearchType,
  SourceVerificationSettings,
} from "./types"

/** Stable, i18n-mappable failure codes surfaced to the UI. */
export type StandaloneSearchErrorCode =
  | "empty-query"
  | "web-disabled"
  | "no-search-provider"
  | "no-model-provider"
  | "search-failed"
  | "answer-failed"

export class StandaloneSearchError extends Error {
  readonly code: StandaloneSearchErrorCode
  constructor(code: StandaloneSearchErrorCode, message: string) {
    super(message)
    this.name = "StandaloneSearchError"
    this.code = code
  }
}

export interface StandaloneSearchAnswer {
  query: string
  /** Synthesized (or provider-native) cited answer; omitted when neither exists. */
  answer?: string
  sources: SearchResult[]
  /** Search provider that produced the sources. */
  provider: SearchProviderType
  /** Search latency in milliseconds when reported by the provider. */
  responseTime?: number
  /** Search vertical executed by the provider. */
  searchType?: SearchType
  /** Advisory controls ignored by the serving provider. */
  degradedControls?: SearchDiagnostics["degradedControls"]
  /** Present when the provider's native answer was cleared by policy. */
  answerCleared?: SearchDiagnostics["answerCleared"]
  /**
   * Domain-heuristic credibility badge per source (aligned with `sources`),
   * populated only when source verification badges are enabled.
   */
  sourceCredibility?: CredibilityLevel[]
  /**
   * True when no BYOK model provider is configured, so the answer (if any)
   * is the search provider's own summary rather than a model synthesis. The
   * UI uses this to nudge the user toward adding a model key.
   */
  modelUnavailable?: boolean
}

export interface RunStandaloneSearchParams {
  query: string
  signal?: AbortSignal
  /** Overrides the host-configured max results. */
  maxResults?: number
  /** Optional specialized search vertical (`general`, `news`, `academic`, …). */
  searchType?: SearchType
  /** Optional time-range filter (`day`, `week`, `month`, `year`, `any`). */
  recency?: SearchRecency
  /** Test seam — inject a fake search. */
  searchImpl?: typeof search
  /** Test seam — inject a fake `generateText`. */
  generateTextImpl?: typeof generateText
}

/**
 * Host-injected dependencies (ADR-0068 E2). Both are read lazily per call so
 * the host's live config (e.g. a settings store) is always current.
 */
export interface StandaloneAnswerDeps {
  /** Search-provider settings + default result cap and host flags. */
  getConfig: () => {
    providerSettings: Partial<Record<SearchProviderType, SearchProviderSettings>> | undefined
    /** Global web-tools kill switch (`webTools.enabled`). Defaults to `true`. */
    webToolsEnabled?: boolean
    maxResults?: number
    /** Respect persisted fallback setting; defaults to `true` when omitted. */
    fallbackEnabled?: boolean
    /** Respect persisted provider-answer setting; defaults to `true` when omitted. */
    includeAnswer?: boolean
    /** Max extra attempts per provider on a transient failure. Default 2. */
    maxRetries?: number
    /** Source verification settings used for optional credibility badges. */
    sourceVerification?: SourceVerificationSettings
  }
  /**
   * Resolve the BYOK answer-synthesis model (transport/fetch/headers already
   * bound by the host), or `null` when no model provider is configured — the
   * caller then falls back to the search provider's own answer.
   */
  resolveModel: () => LanguageModel | null
  /**
   * Resolve the generation seam for the synthesis call `resolveModel` just
   * returned a model for (ADR-0188 D27). Called once, only after a model
   * resolved. The host returns its ledgered seam when its Router + Fusion
   * surface is on, and `undefined` otherwise; absent or `undefined`, the model
   * is called directly, exactly as before. See `./generation-seam.ts`.
   */
  resolveGenerate?: () => GenerationSeam | undefined
  /** Host PII redactor applied to every user/source string sent to the answer model. */
  sanitizeText?: (text: string) => string
  /**
   * Host PII gate asserting no leaking PII remains after redaction before the
   * outbound LLM call. Returns `false` to block the call fail-closed.
   */
  assertNoLeakingPii?: (text: string) => boolean
  /** Host framing for third-party source text (for example, prompt-injection warnings). */
  wrapUntrustedContent?: (text: string) => string
  /**
   * The answer model's system prompt; defaults to
   * {@link STANDALONE_ANSWER_SYSTEM_PROMPT}. A host that lets the user
   * customize the wording resolves it per call and passes it here.
   */
  systemPrompt?: string
}

export interface StandaloneAnswerPromptGuards {
  sanitizeText?: (text: string) => string
  wrapUntrustedContent?: (text: string) => string
}

/** Default number of sources pulled per query when settings don't specify one. */
const DEFAULT_MAX_RESULTS = 8
/** Cap the per-source content fed to the model so the prompt stays bounded. */
const SOURCE_CONTENT_MAX = 1500

/** The answer model's shipped system prompt. */
export const STANDALONE_ANSWER_SYSTEM_PROMPT =
  "You are a precise research assistant. Answer the user's question using ONLY the " +
  "numbered web sources provided. Cite every claim with bracketed source numbers like " +
  "[1] or [2][3]. If the sources do not contain the answer, say so plainly. Be concise " +
  "and do not invent sources or facts."

/** Build the grounding prompt from the numbered search results. */
export function buildAnswerPrompt(
  query: string,
  results: SearchResult[],
  guards: StandaloneAnswerPromptGuards = {}
): string {
  const blocks = results.map((r, i) => {
    const body = (r.content ?? "").slice(0, SOURCE_CONTENT_MAX)
    return `[${i + 1}] ${r.title}\nURL: ${r.url}\n${body}`.trim()
  })
  const sanitize = guards.sanitizeText ?? ((text: string) => text)
  const sanitizedQuery = sanitize(query)
  const sanitizedSources = sanitize(blocks.join("\n\n"))
  const framedSources = guards.wrapUntrustedContent
    ? guards.wrapUntrustedContent(sanitizedSources)
    : sanitizedSources
  return `Question: ${sanitizedQuery}\n\nSources:\n${framedSources}`
}

/**
 * Run a standalone web search and synthesize a cited answer. Throws a
 * `StandaloneSearchError` (with a stable `code`) for every failure mode so the
 * surface can render a localized message. Aborts propagate to the caller.
 */
export async function runStandaloneSearchAnswer(
  params: RunStandaloneSearchParams,
  deps: StandaloneAnswerDeps
): Promise<StandaloneSearchAnswer> {
  const query = params.query.trim()
  if (!query) {
    throw new StandaloneSearchError("empty-query", "Enter a question to search.")
  }

  const config = deps.getConfig()
  if (config.webToolsEnabled === false) {
    throw new StandaloneSearchError("web-disabled", "Web tools are disabled in Settings.")
  }
  const providerSettings = config.providerSettings
  if (!providerSettings || getEnabledProviders(providerSettings).length === 0) {
    throw new StandaloneSearchError(
      "no-search-provider",
      "No web-search provider is enabled. Add a search API key first."
    )
  }

  const runSearch = params.searchImpl ?? search
  const maxResults = params.maxResults ?? config.maxResults ?? DEFAULT_MAX_RESULTS

  let response
  try {
    response = await runSearch(query, {
      providerSettings,
      maxResults,
      includeAnswer: config.includeAnswer ?? true,
      fallbackEnabled: config.fallbackEnabled ?? true,
      maxRetries: config.maxRetries,
      ...(params.searchType ? { searchType: params.searchType } : {}),
      ...(params.recency ? { recency: params.recency } : {}),
      ...(params.signal ? { abortSignal: params.signal, signal: params.signal } : {}),
    })
  } catch (err) {
    if (params.signal?.aborted) throw err
    throw new StandaloneSearchError(
      "search-failed",
      err instanceof Error ? err.message : String(err)
    )
  }

  const sources = response.results ?? []
  const sv = config.sourceVerification
  const sourceCredibility =
    sv?.enabled && sv.showVerificationBadges && sv.mode !== "disabled" && sources.length > 0
      ? sources.map(
          (source) =>
            verifySource(source.url, { trustedDomains: sv.trustedDomains }).credibilityLevel
        )
      : undefined
  const responseMeta: Pick<
    StandaloneSearchAnswer,
    "responseTime" | "searchType" | "degradedControls" | "answerCleared" | "sourceCredibility"
  > = {
    ...(typeof response.responseTime === "number" ? { responseTime: response.responseTime } : {}),
    ...(response.searchType ? { searchType: response.searchType } : {}),
    ...(response.diagnostics?.degradedControls?.length
      ? { degradedControls: response.diagnostics.degradedControls }
      : {}),
    ...(response.diagnostics?.answerCleared
      ? { answerCleared: response.diagnostics.answerCleared }
      : {}),
    ...(sourceCredibility ? { sourceCredibility } : {}),
  }
  const model = deps.resolveModel()

  // No BYOK model provider: still return the sources plus any answer the search
  // provider itself produced (Tavily/Exa/Brave can include one).
  if (!model) {
    return {
      query,
      answer: response.answer,
      sources,
      provider: response.provider,
      ...responseMeta,
      modelUnavailable: true,
    }
  }

  // With sources but a configured model, synthesize a grounded, cited answer.
  params.signal?.throwIfAborted()
  try {
    const generate = params.generateTextImpl ?? generateText
    const system = deps.systemPrompt ?? STANDALONE_ANSWER_SYSTEM_PROMPT
    const prompt = buildAnswerPrompt(query, sources, {
      sanitizeText: deps.sanitizeText,
      wrapUntrustedContent: deps.wrapUntrustedContent,
    })
    if (
      deps.assertNoLeakingPii &&
      (!deps.assertNoLeakingPii(prompt) || !deps.assertNoLeakingPii(system))
    ) {
      throw new Error("Standalone answer blocked: sensitive data remains after redaction")
    }
    const text = await generateThroughSeam(
      deps.resolveGenerate?.(),
      {
        stage: "web-search.standalone-answer",
        modelId: modelIdOf(model),
        prompt,
        system,
        ...(params.signal ? { abortSignal: params.signal } : {}),
      },
      (overrides) =>
        generate({
          model,
          system,
          prompt,
          abortSignal: params.signal,
          ...overrides,
        })
    )
    return {
      query,
      answer: text.trim() || response.answer,
      sources,
      provider: response.provider,
      ...responseMeta,
    }
  } catch (err) {
    if (params.signal?.aborted) throw err
    throw new StandaloneSearchError(
      "answer-failed",
      err instanceof Error ? err.message : String(err)
    )
  }
}
