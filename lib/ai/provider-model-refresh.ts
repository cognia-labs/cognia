/**
 * "Refresh models" in provider settings: ask the provider which models this key
 * can use, and report what came of it. Where the provider cannot be asked, only
 * the public catalog is updated, and the answer says that too.
 *
 * A refusal by the provider is thrown, so the page can show the reason instead
 * of an old list that looks new.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import {
  buildProviderVerificationFingerprint,
  getActiveCredential,
} from "@cognia/provider-core/providers/completeness"
import { discoverMagpieModels } from "@cognia/provider-core/providers/magpie"
import { isChatModelId } from "@cognia/provider-core/providers/model-discovery"
import { offeredModelIds } from "@cognia/provider-routing/provider-model-catalog"
import type { ProviderModelCandidate } from "@cognia/provider-types"
import { getBuiltInProviderCatalogEntry } from "@cognia/provider-types/built-in-provider-catalog"
import type { UserProviderSettings } from "@cognia/provider-types/provider"

import { resolveBackgroundConnection } from "@/lib/ai/background-model"
import { fetchProviderListing } from "@/lib/ai/operations/handlers/discovery"
import {
  createProviderSettingsSnapshot,
  type ProviderSettingsEntry,
  type ResolvedProvider,
  type RichCustomProviderEntry,
} from "@/lib/ai/provider-resolution"
import { syncModelsDevCatalog } from "@/lib/ai/providers/models-dev-sync"
import { syncOpenRouterCatalog } from "@/lib/ai/providers/openrouter-catalog-sync"
import { resolveSubscriptionProviderCredential } from "@/lib/ai/providers/provider-attempt-options"
import {
  discoverSubscriptionModels,
  SubscriptionModelDiscoveryError,
} from "@/lib/subscription/core/model-discovery"
import { getSubscriptionProvider } from "@/lib/subscription/core/provider-registry"
import { useSettingsStore } from "@/stores/settings"

export type ModelRefresh =
  /** The provider answered. `added` counts models it did not have before. */
  | { kind: "listed"; added: number }
  /** It publishes no list, or nothing on this device can sign in to it. */
  | { kind: "not-asked"; reason: "no-list" | "no-sign-in"; catalogUpdated: boolean }
  /** The connection changed meanwhile, so the answer describes another one. */
  | { kind: "superseded" }

/** The connection resolver wants a model. A list request names none. */
const NO_MODEL = "(model list)"

/** The connection a row describes. Its default model is not a part of that. */
const connectionOf = (row: UserProviderSettings | undefined) =>
  buildProviderVerificationFingerprint(row && { ...row, defaultModel: "" })

function rowOf(providerId: string, settings: AppSettings | null | undefined) {
  const custom = settings?.customProviders?.find((provider) => provider.id === providerId)
  return { custom, row: custom ?? settings?.providerSettings?.[providerId] }
}

/** A provider may be looked at before it is switched on. */
function switchedOn(providerId: string, settings: AppSettings): AppSettings {
  const { custom, row } = rowOf(providerId, settings)
  if (!row || row.enabled) return settings
  return custom
    ? {
        ...settings,
        customProviders: settings.customProviders?.map((provider) =>
          provider === custom ? { ...provider, enabled: true } : provider
        ),
      }
    : {
        ...settings,
        providerSettings: {
          ...settings.providerSettings,
          [providerId]: { ...row, enabled: true },
        },
      }
}

/** What the provider's own row signs in with, for a call from this device. */
function ownConnection(providerId: string, settings: AppSettings): ResolvedProvider | undefined {
  const connection = resolveBackgroundConnection({
    settings: switchedOn(providerId, settings),
    override: { provider: providerId, model: NO_MODEL },
    featureId: "settings.models",
  })
  return connection.kind === "resolved" ? connection : undefined
}

/** The account signed in to the provider, whose key is not in its row. */
async function accountConnection(
  providerId: string,
  settings: AppSettings
): Promise<ResolvedProvider | undefined> {
  // A ChatGPT sign-in reaches Codex's own backend, which has no model list.
  if (getSubscriptionProvider(providerId)?.authMode === "codex-oauth") return undefined
  const account = await resolveSubscriptionProviderCredential(providerId, settings)
  if (!account) return undefined
  const { custom, row } = rowOf(providerId, settings)
  return {
    ...account,
    kind: "resolved",
    providerId,
    protocol: (account.protocol ??
      row?.apiProtocol ??
      getBuiltInProviderCatalogEntry(providerId)?.protocol ??
      "openai") as ResolvedProvider["protocol"],
    model: NO_MODEL,
    isCustomProvider: Boolean(custom),
    useProxy: false,
  }
}

export async function refreshProviderModels(
  providerId: string,
  signal: AbortSignal
): Promise<ModelRefresh> {
  const store = useSettingsStore.getState
  // A key typed a moment ago is still on its way into settings.
  await store().providerEditsSettled()
  signal.throwIfAborted()
  const settings = store().settings
  if (!settings) return { kind: "superseded" }
  const { custom, row } = rowOf(providerId, settings)
  const before = new Set(
    offeredModelIds(providerId, {
      ...row,
      enabledModels: undefined,
      allModelsDisabled: undefined,
    })
  )
  const countNew = (models: readonly { id: string }[]) =>
    models.filter((model) => !before.has(model.id)).length

  const save = async (
    models: ProviderModelCandidate[],
    also?: (row: UserProviderSettings | undefined) => Partial<UserProviderSettings>
  ): Promise<ModelRefresh> => {
    signal.throwIfAborted()
    let written = false
    const patch = (current: UserProviderSettings | undefined) => {
      if (connectionOf(current) !== connectionOf(row)) return null
      written = true
      return {
        discoveredModels: models,
        discoveredModelsLastFetched: Date.now(),
        ...also?.(current),
      }
    }
    await (custom
      ? store().updateCustomProvider(providerId, patch)
      : store().setProviderConfig(providerId, patch))
    return written ? { kind: "listed", added: countNew(models) } : { kind: "superseded" }
  }

  const subscription = getSubscriptionProvider(providerId)
  if (subscription?.source === "plugin") {
    try {
      const listing = await discoverSubscriptionModels({ definition: subscription, signal })
      return listing.source === "remote-discovered"
        ? await save(listing.models)
        : { kind: "not-asked", reason: "no-list", catalogUpdated: false }
    } catch (error) {
      if (error instanceof SubscriptionModelDiscoveryError && error.code === "credentialsRequired")
        return { kind: "not-asked", reason: "no-sign-in", catalogUpdated: false }
      throw error
    }
  }
  if (providerId === "openrouter") {
    // The same list for everybody, so no key goes with the request.
    const { models } = await syncOpenRouterCatalog()
    return { kind: "listed", added: countNew(models) }
  }
  if (providerId === "magpie") {
    const { models } = await discoverMagpieModels({
      baseURL: row?.baseURL,
      apiKey: getActiveCredential(row) || undefined,
      signal,
    })
    // The gateway serves what is running in it, so a default it lost cannot run.
    return save(models, (current) =>
      models.length === 0 || models.some((model) => model.id === current?.defaultModel)
        ? {}
        : { defaultModel: models[0].id }
    )
  }

  const notAsked = async (reason: "no-list" | "no-sign-in"): Promise<ModelRefresh> => {
    await syncModelsDevCatalog()
    return { kind: "not-asked", reason, catalogUpdated: true }
  }
  const own = ownConnection(providerId, settings)
  const connection = own ?? (await accountConnection(providerId, settings))
  if (!connection) return notAsked("no-sign-in")
  // AWS lists models to a signed request only.
  if (connection.bedrock?.authMode === "api-key") return notAsked("no-list")
  const listing = await fetchProviderListing({
    provider: connection,
    settings: createProviderSettingsSnapshot({
      defaultProvider: undefined,
      providerSettings: settings.providerSettings as
        Record<string, ProviderSettingsEntry> | undefined,
      customProviders: settings.customProviders as RichCustomProviderEntry[] | undefined,
    }),
    signal,
  })
  if (!listing?.length) return notAsked("no-list")
  if (!own) {
    // An account can be switched while the request runs, and no row says so.
    const now = await accountConnection(providerId, store().settings ?? settings)
    if (now?.apiKey !== connection.apiKey || now?.baseURL !== connection.baseURL) {
      return { kind: "superseded" }
    }
  }
  return save(listing.filter((model) => isChatModelId(model.id)))
}
