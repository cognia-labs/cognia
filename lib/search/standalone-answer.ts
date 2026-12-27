// Standalone (BYOK) web search → cited answer — app binding (ADR-0068 E2).
//
// The framework-agnostic pipeline lives in `@cognia/web-search`; this module
// keeps the historical `@/lib/search/standalone-answer` specifier stable and
// supplies the app's `StandaloneAnswerDeps`:
//  - config from the settings store (search-provider keys + result cap);
//  - the answer-synthesis model `resolveBackgroundConnection` picks (the app
//    default pair, under the data policy), through the standalone transport the
//    BYOK chat engine uses: `createFeatureProviderModel` with
//    `getStreamingFetch()` (native WebView fetch, bypasses CapacitorHttp
//    buffering) and `browserDirectHeaders()` (the Anthropic browser-direct
//    CORS opt-in);
//  - the synthesis call's generation seam: with Router + Fusion's
//    `utilityLedger` surface on, the call is reserved and settled on the
//    CallLedger (`lib/ai/ledgered-generation-seam.ts`, ADR-0188 D27). Off, no
//    seam is injected and the call is exactly what it was.

// Side-effect: registers the settings-store usage reporter with the package
// core. The core's search() (which this pipeline calls internally) records
// per-provider usage through that seam, so a session whose only search
// surface is /search must still load the registration.
import "./search-service"

import {
  runStandaloneSearchAnswer as runStandaloneSearchAnswerCore,
  type RunStandaloneSearchParams,
  type StandaloneSearchAnswer,
} from "@cognia/web-search/standalone-answer"

import { ledgeredGenerationSeam } from "@/lib/ai/ledgered-generation-seam"
import { createFeatureProviderModel } from "@/lib/ai/provider-consumption"
import { announceBackgroundBilling, resolveBackgroundConnection } from "@/lib/ai/background-model"
import { browserDirectHeaders, getStreamingFetch } from "@/lib/runtime/streaming-fetch"
import { searchWithAppSettings } from "./configured-search"
import { hasNoLeakingPii, redactText } from "@cognia/redact"
import { wrapUntrustedContent } from "@/lib/web/untrusted-content"
import { currentWebScope } from "@/lib/web/web-scope"
import { useSettingsStore } from "@/stores/settings"
import { resolvePromptAsync } from "@/lib/prompts/resolve"
import { STANDALONE_SEARCH_ANSWER_PROMPT } from "./standalone-answer-prompt"

export {
  StandaloneSearchError,
  buildAnswerPrompt,
  type RunStandaloneSearchParams,
  type StandaloneAnswerDeps,
  type StandaloneSearchAnswer,
  type StandaloneSearchErrorCode,
} from "@cognia/web-search/standalone-answer"

/** The utility-ledger feature id of the answer synthesis; the package appends its stage. */
export const STANDALONE_SEARCH_ANSWER_FEATURE = "standalone-search-answer"

/**
 * Run a standalone web search and synthesize a cited answer with the app's
 * settings-store config and BYOK model resolution. Same contract as the core:
 * throws `StandaloneSearchError` with a stable `code` for every failure mode.
 */
export async function runStandaloneSearchAnswer(
  params: RunStandaloneSearchParams
): Promise<StandaloneSearchAnswer> {
  const systemPrompt = (await resolvePromptAsync(STANDALONE_SEARCH_ANSWER_PROMPT)).text
  // The caller may have given up while the prompt resolved.
  params.signal?.throwIfAborted()
  // The provider `resolveModel` resolved for this call, so the ledger prices the
  // very deployment the synthesis runs on. Scoped to this one call.
  let resolvedProviderId: string | null = null
  const scope = currentWebScope()
  return runStandaloneSearchAnswerCore(
    {
      ...params,
      searchImpl:
        params.searchImpl ??
        ((query, options) => {
          // Strip host-default maxResults / includeAnswer from the caller rung
          // unless explicitly requested on `params.maxResults`, so per-provider
          // `defaultOptions` inside `searchWithAppSettings` still outrank them.
          const {
            maxResults: _defaultMax,
            includeAnswer: _defaultIncludeAnswer,
            ...restOptions
          } = options ?? {}
          return searchWithAppSettings(query, {
            options: {
              ...restOptions,
              ...(params.maxResults !== undefined ? { maxResults: params.maxResults } : {}),
            },
            ...(params.signal ? { signal: params.signal } : {}),
            scope,
            activeScope: currentWebScope,
          })
        }),
    },
    {
      getConfig: () => {
        const settings = useSettingsStore.getState().settings
        return {
          providerSettings: settings?.searchProviders,
          webToolsEnabled: settings?.webTools?.enabled !== false,
          maxResults: settings?.searchMaxResults,
          fallbackEnabled: settings?.searchFallbackEnabled,
          includeAnswer: settings?.defaultIncludeAnswer,
          maxRetries: settings?.searchMaxRetries,
          sourceVerification: settings?.sourceVerificationSettings,
        }
      },
      resolveModel: () => {
        const connection = resolveBackgroundConnection({
          settings: useSettingsStore.getState().settings,
          featureId: STANDALONE_SEARCH_ANSWER_FEATURE,
        })
        if (connection.kind === "refused") return null
        announceBackgroundBilling(connection)
        resolvedProviderId = connection.providerId
        return createFeatureProviderModel(connection, {
          fetch: getStreamingFetch(),
          headers: browserDirectHeaders(connection.protocol),
        })
      },
      resolveGenerate: () =>
        resolvedProviderId === null
          ? undefined
          : ledgeredGenerationSeam({
              binding: {
                surface: "utilityLedger",
                origin: "utility",
                featureId: STANDALONE_SEARCH_ANSWER_FEATURE,
                providerId: resolvedProviderId,
                workspaceId: null,
              },
              settings: useSettingsStore.getState().settings,
            }),
      sanitizeText: (text) => redactText(text).redacted,
      assertNoLeakingPii: hasNoLeakingPii,
      wrapUntrustedContent,
      systemPrompt,
    }
  )
}
