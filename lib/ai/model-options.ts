/**
 * What the app shows of the provider model catalog: rows for the pickers with
 * names a person reads, and which providers can run on this device.
 *
 * Which models a provider offers and what they can do is answered by
 * `@cognia/provider-routing/provider-model-catalog`, for these rows and for the
 * router alike.
 */

import { liveProviderModels } from "@cognia/provider-core/providers/openrouter-catalog-sync"
import { findModelById, getAllProviders } from "@cognia/provider-types/provider"
import type { AppSettings } from "@cognia/agent-config-types"
import { getModelDisplayName } from "@/lib/ai/icons"
import { getRuntimeSnapshot, isMemberOnPartition } from "@/lib/runtime/runtime-snapshot-store"
import {
  evaluateBuiltInProviderCompleteness,
  evaluateCustomProviderCompleteness,
  getProviderRequirements,
} from "@cognia/provider-core/providers/completeness"
import { getProviderCatalogRevision } from "@cognia/provider-core/providers/catalog-revision"
import { isVendorEndpoint } from "@cognia/provider-core/providers/endpoint-origin"
import type { ModelLifecycle, ModelLifecycleInfo } from "@cognia/provider-types/model-catalog"
import { findEnabledMapping } from "@cognia/provider-routing/alias-resolver"
import {
  catalogModelIds,
  findProviderModel,
  findProviderOffering,
  listEnabledProviderIds,
  listProviderModelGroups,
  listProviderModels,
  resolveModelLifecycleInfo,
  resolveModelMetadata,
  type ProviderModel,
  type ProviderModelMetadata,
  type ProviderModelSources,
} from "@cognia/provider-routing/provider-model-catalog"
import { isBuiltInProviderId } from "@cognia/provider-types/built-in-provider-catalog"
import {
  remoteHostKeyedProviders,
  withRemoteHostKeyedProviders,
} from "@/lib/host-secrets/remote-host-keys"
import { isExternalAgentProviderId } from "@/lib/ai/agent/external/session/agent-provider-id"
import { hostProviderKey } from "@/lib/host-secrets/provider-key-store"
import { getSubscriptionProvider } from "@/lib/subscription/core/provider-registry"

export { catalogModelIds }

export interface ModelOption extends ProviderModelMetadata {
  lifecycle?: ModelLifecycle
  disabled?: boolean
  replacementModelId?: string
  providerId: string
  /** Human-readable provider name (e.g. "Anthropic"), not the raw id. */
  providerName: string
  modelId: string
  /** Human-readable model name (e.g. "Claude Sonnet 4.5"); falls back to the id. */
  modelName: string
}

/** Lifecycle of one model, shared by the GUI and CLI model lists. */
export function resolveModelLifecycle(
  providerId: string,
  modelId: string,
  providerSettings?: ProviderModelSources["providerSettings"],
  customProviders?: ProviderModelSources["customProviders"]
): ModelLifecycleInfo {
  return resolveModelLifecycleInfo(providerId, modelId, { providerSettings, customProviders })
}

/**
 * What is known about a model without a request: context window, capability
 * flags, price. Empty when nothing is known, and empty without a provider.
 */
export function resolveModelMeta(
  providerId: string | undefined,
  modelId: string,
  providerSettings?: ProviderModelSources["providerSettings"],
  customProviders?: ProviderModelSources["customProviders"]
): ProviderModelMetadata {
  if (!providerId) return {}
  return resolveModelMetadata(providerId, modelId, { providerSettings, customProviders })
}

/** An org deployment's model names, by provider then model id. */
export type OrgModelNames = Readonly<Record<string, Readonly<Record<string, string>>>>

/**
 * The names the member's org deployment gives the models it serves, when this
 * device is a member on their person partition; `null` anywhere else.
 */
export function memberOrgModelNames(): OrgModelNames | null {
  const host = getRuntimeSnapshot().host
  return isMemberOnPartition() ? (host?.personAgents?.modelNames ?? null) : null
}

/**
 * The one model-name resolver (ADR-0253): a model id to its human-readable
 * display name from the synchronously-available metadata, preferring the most
 * authoritative source: the org deployment's name for a model it serves a
 * member (`orgNames`, by default the member's partition's), then the user's
 * custom-provider metadata, then the built-in `PROVIDERS` catalog, then the
 * user's live `/v1/models` discovery, then the curated alias table in
 * `lib/ai/icons.ts` (which itself falls back to the raw id). Provider-scoped so
 * a model id is resolved against the provider it belongs to.
 */
export function resolveModelDisplayName(
  providerId: string | undefined,
  modelId: string,
  providerSettings?: ProviderModelSources["providerSettings"],
  customProviders?: ProviderModelSources["customProviders"],
  orgNames: OrgModelNames | null = memberOrgModelNames()
): string {
  const catalog = getAllProviders()
  const orgName = providerId ? orgNames?.[providerId]?.[modelId]?.trim() : undefined
  if (orgName) return orgName
  if (providerId) {
    const cp = customProviders?.find((c) => c.id === providerId)
    const live = findModelById(
      liveProviderModels(providerId, cp ?? providerSettings?.[providerId]),
      modelId
    )?.name
    if (!isBuiltInProviderId(providerId) && (!cp || cp.subscription) && live) return live
    const known =
      cp?.customModelMetadata?.[modelId]?.name ??
      findModelById(catalog[providerId]?.models, modelId)?.name ??
      live
    if (known) return known
  } else {
    // No provider to scope by (a character or session that follows the global
    // default): a built-in catalog id still has exactly one friendly name, and
    // dated ids like `claude-haiku-4-5-20251001` are absent from the alias
    // table below, so without this scan the raw id reached the UI.
    for (const provider of Object.values(catalog)) {
      const name = findModelById(provider?.models, modelId)?.name
      if (name) return name
    }
  }
  return getModelDisplayName(modelId)
}

/**
 * The shortest label that still names a model, for a chip with room for a
 * handful of characters (the composer's model chip on a phone).
 *
 * A friendly name spends its first word on the vendor ("Claude Sonnet 4.6",
 * OpenRouter's "Anthropic: Claude Sonnet 4.5"), so an ellipsis at ten
 * characters kept exactly the part that does not tell two models apart:
 * every Anthropic model read "Claude S…". This drops what is shared and keeps
 * what differs:
 *
 *  - a `Vendor: ` prefix;
 *  - the directory of a raw routed id (`anthropic/claude-sonnet-4` → its last
 *    segment);
 *  - the leading `Claude` family word, which every Anthropic model carries,
 *    whose tier word ("Sonnet", "Haiku", "Opus") is the actual name.
 *
 * Other vendors' names are left whole: in "GPT-5" or "Gemini 2.5 Pro" the
 * first word IS the model family, and "2.5 Pro" alone would name nothing. The
 * full name stays the chip's title and accessible name.
 */
export function compactModelLabel(name: string): string {
  let label = name.trim()
  const vendorColon = label.indexOf(": ")
  if (vendorColon > 0 && vendorColon < label.length - 2) label = label.slice(vendorColon + 2)
  if (!/\s/.test(label) && label.includes("/")) {
    const last = label.slice(label.lastIndexOf("/") + 1)
    if (last) label = last
  }
  const withoutFamily = label.replace(/^claude[\s-]+/i, "")
  return withoutFamily.length > 0 ? withoutFamily : label
}

/**
 * Resolve the per-model context-window length (in tokens) from explicitly
 * declared metadata, in the same authoritative order the model picker uses
 * ({@link resolveModelMeta}): the user's custom-provider model metadata first,
 * then live-discovered models, then the built-in `PROVIDERS` catalog. Returns
 * `undefined` only when no catalog knows the model, so the caller falls back to
 * the curated pattern table in `lib/usage/context-usage.ts`.
 *
 * Consulting the built-in catalog here is what keeps the context indicator (and
 * the `/cost` / `/context` diagnostics) in lock-step with the picker: both now
 * read a built-in model's window from the catalog, so a model like `gpt-5.4`
 * (1M in the catalog, but unmatched by the regex table → 200k default) is sized
 * identically in both places instead of disagreeing.
 */
export function resolveModelContextLength(
  modelId: string | undefined,
  providerId: string | undefined,
  providerSettings?: ProviderModelSources["providerSettings"],
  customProviders?: ProviderModelSources["customProviders"]
): number | undefined {
  if (!modelId || !providerId) return undefined
  return resolveModelMeta(providerId, modelId, providerSettings, customProviders).contextLength
}

/** Known output cap for the actual selected model, including account-specific discovery. */
export function resolveModelMaxOutputTokens(
  modelId: string | undefined,
  providerId: string | undefined,
  providerSettings?: ProviderModelSources["providerSettings"],
  customProviders?: ProviderModelSources["customProviders"]
): number | undefined {
  if (!modelId || !providerId) return undefined
  return resolveModelMeta(providerId, modelId, providerSettings, customProviders).maxOutputTokens
}

/** Whether a provider offers a model and lets a person pick it. */
function offers(providerId: string, modelId: string | undefined, sources: ProviderModelSources) {
  return (
    modelId !== undefined && findProviderModel(providerId, modelId, sources)?.selectable === true
  )
}

/**
 * The model a provider runs when nobody names one: its own default, then the
 * catalog's, then its first model. A default that is not offered is skipped: a
 * local engine's catalog names models nobody installed.
 */
function defaultModelOf(providerId: string, sources: ProviderModelSources): string | undefined {
  const row =
    sources.customProviders?.find((provider) => provider.id === providerId) ??
    sources.providerSettings?.[providerId]
  return (
    [row?.defaultModel, getAllProviders()[providerId]?.defaultModel].find((model) =>
      offers(providerId, model, sources)
    ) ?? listProviderModels(providerId, sources).find((candidate) => candidate.selectable)?.modelId
  )
}

/**
 * The model to run on a provider of Cognia's own engine, built-in or custom:
 * the one that was named, else the provider's default.
 */
export function resolveModelForBuiltInProvider(
  providerId: string | undefined,
  explicitModel: string | undefined,
  providerSettings: ProviderModelSources["providerSettings"],
  customProviders: ProviderModelSources["customProviders"]
): string | undefined {
  return (
    explicitModel?.trim() ||
    (providerId ? defaultModelOf(providerId, { providerSettings, customProviders }) : undefined)
  )
}

export type SyncedDefaultModelDecision =
  { action: "keep" } | { action: "set"; model: string } | { action: "clear" }

/**
 * How `AppSettings.defaultModel` must change when `defaultProvider` becomes
 * `providerId`, so the pair never names a model the provider does not offer.
 */
export function resolveSyncedDefaultModelForProvider(
  providerId: string,
  currentDefaultModel: string | undefined,
  providerSettings: ProviderModelSources["providerSettings"],
  customProviders: ProviderModelSources["customProviders"]
): SyncedDefaultModelDecision {
  const sources = { providerSettings, customProviders }
  if (offers(providerId, currentDefaultModel, sources)) return { action: "keep" }
  const model = defaultModelOf(providerId, sources)
  if (model) return { action: "set", model }
  return currentDefaultModel ? { action: "clear" } : { action: "keep" }
}

export interface SessionModelPatch {
  model: string | undefined
  providerOverride?: string
  accountId?: string
}

/**
 * The session columns for a chosen model: the model, the provider that serves
 * it, and the provider login only while the new provider uses the same one.
 *
 * `nextProvider` is the provider the user picked the model under. Without it
 * (a prompt preset, the session settings sheet) the id is looked up. No model
 * unpins the conversation.
 */
export function buildCoherentSessionModelPatch(input: {
  nextModel: string | undefined
  nextProvider?: string
  session: { providerOverride?: string; accountId?: string }
  settings?: Pick<
    AppSettings,
    "providerSettings" | "customProviders" | "defaultProvider" | "modelMappings"
  > | null
  /** Provider the conversation runs on without a pick, when not the app default. */
  inheritedProvider?: string
  /**
   * Leave a model nobody lists on the conversation's provider. For names an
   * engine understands and no catalog lists, like Claude Code's `sonnet`.
   */
  keepsProviderOfUnlisted?: boolean
}): SessionModelPatch {
  const model = input.nextModel?.trim() || undefined
  const { session, settings, nextProvider } = input
  const account = session.accountId ? { accountId: undefined } : {}
  const routed =
    !model ||
    model === "auto" ||
    (!nextProvider && findEnabledMapping(model, settings?.modelMappings) !== undefined)
  if (routed) return { model, providerOverride: undefined, ...account }

  const ownProvider = (provider: string | undefined) =>
    isExternalAgentProviderId(provider) ? undefined : provider
  const current = ownProvider(session.providerOverride)
  const inherited = input.inheritedProvider ?? ownProvider(settings?.defaultProvider)
  const provider =
    nextProvider ??
    findProviderOffering(model, [current, inherited], settings ?? {}) ??
    (input.keepsProviderOfUnlisted ? (current ?? inherited) : undefined)
  // Nobody lists this id. Keeping the old provider would pair it with a model
  // that provider never offered.
  if (!provider) return { model, providerOverride: undefined, ...account }
  const login = (id: string) => getSubscriptionProvider(id, settings?.customProviders)?.id
  const sameLogin = login(provider) === login(current ?? inherited ?? "anthropic")
  return { model, providerOverride: provider, ...(sameLogin ? {} : account) }
}

function toModelOption(
  model: ProviderModel,
  providerName: string,
  providerSettings: ProviderModelSources["providerSettings"],
  customProviders: ProviderModelSources["customProviders"]
): ModelOption {
  const { providerId, modelId } = model
  return {
    providerId,
    providerName,
    modelId,
    modelName: resolveModelDisplayName(providerId, modelId, providerSettings, customProviders),
    ...model.metadata,
    lifecycle: model.lifecycle.lifecycle,
    disabled: !model.selectable,
    replacementModelId: model.lifecycle.replacementModelId,
  }
}

let collected: { key: readonly unknown[]; options: ModelOption[] } | null = null

/**
 * Every model of the switched-on providers as picker rows, built-ins first. The
 * composer mounts several readers of this list, so the last result is kept
 * until an input changes. Callers must not write to it.
 *
 * A provider the driven `/pair` Host holds a sealed key for (`hostKeyed`,
 * ADR-0224) is listed too when this device has no key of its own for it:
 * the Host fills its key into the turn.
 */
export function collectModelOptions(
  providerSettings: ProviderModelSources["providerSettings"],
  customProviders: ProviderModelSources["customProviders"],
  hostKeyed: ReadonlySet<string> = remoteHostKeyedProviders()
): ModelOption[] {
  const key = [
    providerSettings,
    customProviders,
    hostKeyed,
    getProviderCatalogRevision(),
    memberOrgModelNames(),
  ]
  if (collected && key.every((part, index) => part === collected!.key[index])) {
    return collected.options
  }
  const settings = withRemoteHostKeyedProviders(providerSettings, hostKeyed)
  const sources = { providerSettings: settings, customProviders }
  const options = listProviderModelGroups(sources).flatMap(
    ({ providerId, providerName, models }) => {
      // Only retired models left: show one that works next to them. The saved
      // choice itself is never rewritten.
      const [recommended] =
        models.length > 0 && !models.some((model) => model.selectable)
          ? catalogModelIds(providerId)
          : []
      const rows = recommended
        ? [
            ...models,
            {
              providerId,
              modelId: recommended,
              metadata: resolveModelMetadata(providerId, recommended, sources),
              lifecycle: resolveModelLifecycleInfo(providerId, recommended, sources),
              pinned: false,
              selectable: true,
            },
          ]
        : models
      return rows.map((model) => toModelOption(model, providerName, settings, customProviders))
    }
  )
  collected = { key, options }
  return options
}

export type ProviderAvailabilityStatus = "ready" | "needs_setup" | "unknown"
export type ProviderAvailabilitySource = "account" | "catalog" | "host" | "local"
export type ProviderAvailabilityReason =
  | "missing_credential"
  | "missing_base_url"
  | "invalid_base_url"
  | "host_keyed"
  | "subscription_account"
  | "local_provider"

export interface ProviderAvailability {
  status: ProviderAvailabilityStatus
  source: ProviderAvailabilitySource
  reason?: ProviderAvailabilityReason
  /** True when the provider's listed models come only from the bundled static catalog fallback. */
  catalogFallback?: boolean
}

/** What a device knows about accounts and keys that live outside the settings. */
export interface ProviderSignIns {
  /**
   * Whether an account is active, by subscription provider id. An id without
   * an entry has no answer yet, unless `complete` says this is every account.
   */
  accounts: Readonly<Record<string, boolean>>
  complete?: boolean
  /** Whether the agent host holds an Anthropic key or login. Null: no answer. */
  anthropicHost: boolean | null
}

export interface ProviderAvailabilityContext extends ProviderModelSources {
  hostKeyed?: ReadonlySet<string>
  /** Absent: nothing was asked, so an account may still exist. */
  signIns?: ProviderSignIns
  /** Whether an active CC Switch relay supplies the Anthropic key. */
  ccSwitchKeyed?: boolean
}

function guardCodeToReason(
  code?: string
): Extract<
  ProviderAvailabilityReason,
  "missing_credential" | "missing_base_url" | "invalid_base_url"
> {
  if (code === "missing_base_url") return "missing_base_url"
  if (code === "invalid_base_url") return "invalid_base_url"
  return "missing_credential"
}

/**
 * Whether a request to this provider has what it needs to be sent: a key or an
 * account, and an address. A key can come from the settings, the paired Host,
 * this Host's sealed store or CC Switch, and an account from `signIns`.
 */
export function resolveProviderAvailability(
  providerId: string,
  ctx: ProviderAvailabilityContext
): ProviderAvailability {
  const custom = ctx.customProviders?.find((provider) => provider.id === providerId)
  const row = custom ?? ctx.providerSettings?.[providerId]
  const hasAccountModels = Boolean(
    row?.enabledModels?.length || liveProviderModels(providerId, row).length > 0
  )
  const listing = {
    source: hasAccountModels || custom ? ("account" as const) : ("catalog" as const),
    catalogFallback: !custom && !hasAccountModels,
  }
  if ((ctx.hostKeyed ?? remoteHostKeyedProviders()).has(providerId)) {
    return { ...listing, status: "ready", source: "host", reason: "host_keyed" }
  }

  const sealedKey = isVendorEndpoint(providerId, row?.baseURL)
    ? hostProviderKey(providerId)
    : undefined
  const keyedRow = sealedKey ? { ...row, apiKey: sealedKey } : row
  const evaluated = custom
    ? evaluateCustomProviderCompleteness(keyedRow, null)
    : evaluateBuiltInProviderCompleteness(providerId, keyedRow, null)
  const { enable } = evaluated.eligibility
  const requirements = getProviderRequirements(providerId)
  if (!custom && (requirements.isLocal || !requirements.requiresCredential)) {
    return enable.allowed
      ? { ...listing, status: "ready", source: "local", reason: "local_provider" }
      : {
          ...listing,
          status: "needs_setup",
          source: "local",
          reason: guardCodeToReason(enable.code),
        }
  }

  const ccSwitchKey = providerId === "anthropic" && ctx.ccSwitchKeyed === true
  if (evaluated.hasCredential || ccSwitchKey) {
    const needsAddress = custom !== undefined || requirements.requiresBaseUrl
    return needsAddress && !enable.allowed && !ccSwitchKey
      ? { ...listing, status: "needs_setup", reason: guardCodeToReason(enable.code) }
      : { ...listing, status: "ready" }
  }

  const definition = getSubscriptionProvider(providerId, ctx.customProviders)
  const signedIn = definition
    ? (ctx.signIns?.accounts[definition.id] ?? (ctx.signIns?.complete ? false : null))
    : false
  const anthropicHost = providerId === "anthropic" ? (ctx.signIns?.anthropicHost ?? null) : false
  if (signedIn || anthropicHost) {
    return { ...listing, status: "ready", source: "account", reason: "subscription_account" }
  }
  return signedIn === null || anthropicHost === null
    ? { ...listing, status: "unknown" }
    : { ...listing, status: "needs_setup", reason: "missing_credential" }
}

export interface DerivedDefault {
  /** The provider to run on when no default is saved and only this one can run. */
  soleEligibleDefault: { provider: string; model: string | undefined } | null
  /**
   * Whether a turn that names nothing can run: on the only ready provider, else
   * on Anthropic. False also when several others are ready, since choosing
   * between them is the user's. Null while that hangs on an open sign-in question.
   */
  unsetDefaultRuns: boolean | null
  /** Some provider is known to run here, so a missing default only needs a choice. */
  anyReady: boolean
  /** Switched-on providers known to lack a key, an account or an address. */
  needsSetup: ReadonlySet<string>
}

/**
 * What an unset default means on this device. The answer is never saved: the
 * default syncs between devices and the sign-ins behind it do not.
 */
export function resolveDerivedDefault(ctx: ProviderAvailabilityContext): DerivedDefault {
  const sources = {
    providerSettings: withRemoteHostKeyedProviders(
      ctx.providerSettings,
      ctx.hostKeyed ?? remoteHostKeyedProviders()
    ),
    customProviders: ctx.customProviders,
  }
  const ready: string[] = []
  const unknown: string[] = []
  const needsSetup = new Set<string>()
  for (const providerId of listEnabledProviderIds(sources)) {
    const { status } = resolveProviderAvailability(providerId, ctx)
    if (status === "needs_setup") {
      needsSetup.add(providerId)
      continue
    }
    if (!listProviderModels(providerId, sources).some((model) => model.selectable)) continue
    ;(status === "unknown" ? unknown : ready).push(providerId)
  }
  const [provider] = ready
  const only = ready.length === 1 && unknown.length === 0
  const open = unknown.includes("anthropic") || (ready.length <= 1 && unknown.length > 0)
  return {
    // "The only one" cannot be said while another may turn out to be ready.
    soleEligibleDefault: only
      ? {
          provider,
          model: defaultModelOf(provider, sources),
        }
      : null,
    unsetDefaultRuns: only || ready.includes("anthropic") ? true : open ? null : false,
    anyReady: ready.length > 0,
    needsSetup,
  }
}
