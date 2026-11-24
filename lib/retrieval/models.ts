/**
 * The chat models retrieval calls (ADR-0115 §12.2): the reranker's scorer and
 * the query-expansion writer are picked from the user's configured providers
 * on the retrieval settings page, not configured with their own keys.
 *
 * Both return `undefined` when nothing usable is picked, so the caller keeps
 * the key-free path (lexical rerank, heuristic expansion).
 */

import type { AppSettings } from "@cognia/agent-config-types"
import type { LanguageModel } from "ai"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import {
  createFeatureProviderModel,
  createProviderSettingsSnapshot,
  resolveFeatureProvider,
  type ProviderSettingsEntry,
  type RichCustomProviderEntry,
} from "@/lib/ai/provider-consumption"
import type { RetrievalModelChoice } from "@/types/retrieval/settings"

export const RETRIEVAL_RERANK_FEATURE = "retrieval-rerank"
export const RETRIEVAL_EXPANSION_FEATURE = "retrieval-query-expansion"

type UtilityLlmClient = NonNullable<ReturnType<typeof buildUtilityLlmClient>>

function picked(choice: RetrievalModelChoice | undefined): choice is RetrievalModelChoice & {
  providerOverride: string
} {
  return Boolean(choice?.providerOverride?.trim())
}

/**
 * The reranker's client: the picked model through the utility-model rail,
 * which resolves the provider's key and reserves and settles every call on
 * the utility ledger (ADR-0188 D27).
 */
export function buildRetrievalRerankClient(
  choice: RetrievalModelChoice | undefined,
  appSettings: AppSettings | null
): { client: UtilityLlmClient; providerId: string } | undefined {
  if (!picked(choice)) return undefined
  const client = buildUtilityLlmClient({
    session: null,
    appSettings,
    override: { providerOverride: choice.providerOverride, model: choice.model },
    featureId: RETRIEVAL_RERANK_FEATURE,
  })
  return client ? { client, providerId: choice.providerOverride } : undefined
}

/**
 * The expansion writer: an AI SDK model handle for the picked provider. The
 * expansion call itself runs through the caller's ledgered generation seam.
 */
export function buildRetrievalExpansionModel(
  choice: RetrievalModelChoice | undefined,
  appSettings: AppSettings | null
): { model: LanguageModel; providerId: string } | undefined {
  if (!picked(choice) || !appSettings) return undefined
  const resolution = resolveFeatureProvider(
    {
      featureId: RETRIEVAL_EXPANSION_FEATURE,
      routeProfile: "general-text",
      selectionMode: "explicit-provider",
      providerId: choice.providerOverride,
      fallbackMode: "none",
    },
    createProviderSettingsSnapshot({
      defaultProvider: appSettings.defaultProvider,
      providerSettings: appSettings.providerSettings as
        Record<string, ProviderSettingsEntry> | undefined,
      customProviders: appSettings.customProviders as RichCustomProviderEntry[] | undefined,
    })
  )
  if (resolution.kind !== "resolved") return undefined
  const model = choice.model?.trim() || resolution.model
  if (!model) return undefined
  return {
    model: createFeatureProviderModel({ ...resolution, model }) as LanguageModel,
    providerId: choice.providerOverride,
  }
}
