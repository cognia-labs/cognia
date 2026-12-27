/**
 * What one provider edit writes to the settings row.
 *
 * Every function here is pure: it gets the row as it is now and returns the
 * keys to change, so the settings store can run it inside the save queue
 * (`saveSettings((current) => …)`). An edit computed earlier would write back
 * whatever another edit changed in between.
 *
 * Six facts follow from a provider's row and are settled in the same write,
 * by {@link settle} alone:
 *   - the app default pair. It is cleared when its provider is switched off or
 *     removed. While it names the provider's own default model it moves with
 *     that model, and it never keeps a model the provider stopped offering. A
 *     different model chosen for the app stays as chosen.
 *   - the tier aliases the user never edited.
 *   - a discovered model list, which belongs to one endpoint and account.
 *   - a key's refusal, which belongs to that key at that address.
 *   - a model chosen for the app or for one feature by an alias. An edit that
 *     leaves the alias nowhere to go clears the choice, or the alias would be
 *     sent as the id of a model. Nothing picks a successor.
 *   - an active CC Switch relay, which stands in for Anthropic's key, address
 *     and headers until one of them is edited.
 */

import type { AppSettings, UtilityModelConfig } from "@cognia/agent-config-types"
import {
  findProviderModel,
  listEnabledProviderIds,
  type ProviderModelSources,
} from "@cognia/provider-routing/provider-model-catalog"
import type { ModelMapping, RoutingConfig } from "@cognia/provider-types/model-mapping"
import { isUntouchedTier } from "@cognia/provider-routing/default-mappings"
import {
  getAllProviders,
  type CustomProviderSettings,
  type UserProviderSettings,
} from "@cognia/provider-types/provider"

import { resolveSyncedDefaultModelForProvider } from "@/lib/ai/model-options"
import { withoutCcswitchRelay } from "@/lib/ai/providers/ccswitch-relay-env"
import { aliasesFollowHost } from "@/lib/ai/routing/alias-authority"
import { currentTierMappings } from "@/lib/ai/routing/default-tiers"
import { sameSettingsValue } from "@/lib/db/settings-merge"

/** The keys an edit writes, or null when there is nothing to write. */
export type SettingsEdit = Partial<Omit<AppSettings, "id">>

/**
 * A change to one row: its fields, or a function that works them out from the
 * row as it is now. The function returns null when there is nothing to write,
 * for example a result that belongs to a configuration the row no longer has.
 */
export type RowPatch<Row> = Partial<Row> | ((row: Row | undefined) => Partial<Row> | null)

function resolvePatch<Row>(patch: RowPatch<Row>, row: Row | undefined): Partial<Row> | null {
  return typeof patch === "function" ? patch(row) : patch
}

// ---- What was learned about a connection ------------------------------------

/** Where a row's requests go and what they carry beside its keys. */
function endpointIdentity(row: Partial<UserProviderSettings>): string {
  return JSON.stringify({
    baseURL: row.baseURL?.trim() ?? "",
    customHeaders: Object.entries(row.customHeaders ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    apiProtocol: row.apiProtocol ?? "",
    apiFlavor: row.apiFlavor ?? "",
    bedrock: row.bedrock
      ? {
          authMode: row.bedrock.authMode,
          region: row.bedrock.region ?? "",
          baseURL: row.bedrock.baseURL ?? "",
          apiKey: row.bedrock.apiKey ?? "",
          accessKeyId: row.bedrock.accessKeyId ?? "",
          profile: row.bedrock.profile ?? "",
          roleArn: row.bedrock.roleArn ?? "",
        }
      : null,
  })
}

function discoveryIdentity(row: Partial<UserProviderSettings>): string {
  return JSON.stringify([endpointIdentity(row), row.apiKey ?? "", row.apiKeys ?? []])
}

/**
 * A refusal belongs to one key at one address. It goes when the key leaves the
 * row or the address changes.
 */
function dropStaleRefusals<T extends Partial<UserProviderSettings>>(
  previous: Partial<UserProviderSettings> | undefined,
  next: T
): T {
  const usage = Object.entries(next.apiKeyUsageStats ?? {})
  if (!previous || !usage.some(([, { refusedAt }]) => refusedAt !== undefined)) return next
  const moved = endpointIdentity(previous) !== endpointIdentity(next)
  const keys = new Set([next.apiKey, ...(next.apiKeys ?? [])].map((key) => key?.trim()))
  const apiKeyUsageStats = Object.fromEntries(
    usage.map(([key, stats]) => {
      const { refusedAt: _refusedAt, ...rest } = stats
      return [key, moved || !keys.has(key) ? rest : stats]
    })
  )
  return { ...next, apiKeyUsageStats }
}

/**
 * A discovered model list belongs to the endpoint and account that produced
 * it. When a write changes either, the old list (and its fetch stamp) would
 * keep presenting another engine's or account's inventory as current, so it
 * is dropped unless the same write supplies a fresh one.
 */
function dropStaleDiscoveredModels<T extends Partial<UserProviderSettings>>(
  previous: Partial<UserProviderSettings> | undefined,
  next: T,
  patch: Partial<UserProviderSettings>
): T {
  if (!previous) return next
  if ("discoveredModels" in patch || "discoveredModelsLastFetched" in patch) return next
  if (next.discoveredModels === undefined && next.discoveredModelsLastFetched === undefined) {
    return next
  }
  if (discoveryIdentity(previous) === discoveryIdentity(next)) return next
  const cleared = { ...next }
  delete cleared.discoveredModels
  delete cleared.discoveredModelsLastFetched
  return cleared
}

// ---- Consequences ----------------------------------------------------------

type EditedRow = Partial<UserProviderSettings> & Partial<CustomProviderSettings>

/** Fields that decide which models a provider offers. */
const MODEL_FIELDS = [
  "defaultModel",
  "customModels",
  "models",
  "enabledModels",
  "allModelsDisabled",
  "discoveredModels",
] as const satisfies readonly (keyof CustomProviderSettings)[]

/** Fields that decide which providers and models the tier aliases can use. */
const TIER_FIELDS = [
  ...MODEL_FIELDS,
  "enabled",
  "apiKey",
  "apiKeys",
  "baseURL",
  "customHeaders",
  "bedrock",
  "customModelMetadata",
  "autoExcludedModels",
] as const satisfies readonly (keyof CustomProviderSettings)[]

function providerRow(sources: ProviderModelSources, providerId: string): EditedRow | undefined {
  return (
    sources.customProviders?.find((provider) => provider.id === providerId) ??
    sources.providerSettings?.[providerId]
  )
}

function ownDefaultModel(sources: ProviderModelSources, providerId: string): string | undefined {
  return (
    providerRow(sources, providerId)?.defaultModel || getAllProviders()[providerId]?.defaultModel
  )
}

/** An alias (or Auto) is routed; no provider's model list decides about it. */
function isRoutedName(settings: AppSettings, model: string): boolean {
  return (
    model === "auto" ||
    (settings.modelMappings ?? []).some(({ alias }) => alias.toLowerCase() === model.toLowerCase())
  )
}

function defaultPairAfter(
  current: AppSettings,
  next: AppSettings,
  providerId: string,
  patch: EditedRow
): SettingsEdit {
  // A paired client shares the default with its Host, which runs it on its own
  // connection, whatever changes in the row here.
  if (current.defaultProvider !== providerId || aliasesFollowHost(current)) return {}
  // Which provider comes next is the user's choice; until then the only one
  // that is ready stands in, in memory.
  if (patch.enabled === false) return { defaultProvider: undefined, defaultModel: undefined }

  const model = current.defaultModel
  if (!model) return patch.defaultModel ? { defaultModel: patch.defaultModel } : {}
  // An empty discovery is a refresh that found nothing or a list being dropped,
  // not the provider withdrawing its models.
  const changesModels = MODEL_FIELDS.some(
    (field) =>
      field in patch && (field !== "discoveredModels" || Boolean(patch.discoveredModels?.length))
  )
  if (!changesModels || isRoutedName(current, model)) return {}

  const wanted =
    model === ownDefaultModel(current, providerId) ? ownDefaultModel(next, providerId) : model
  const decision = resolveSyncedDefaultModelForProvider(
    providerId,
    wanted,
    next.providerSettings,
    next.customProviders
  )
  const settled =
    decision.action === "set" ? decision.model : decision.action === "clear" ? undefined : wanted
  return settled === model ? {} : { defaultModel: settled }
}

/** `edit` with the tier aliases the user never edited brought up to it. */
export function withCurrentTiers(current: AppSettings, edit: SettingsEdit): SettingsEdit {
  const next: AppSettings = { ...current, ...edit }
  const modelMappings = currentTierMappings(next)
  return modelMappings === next.modelMappings ? edit : { ...edit, modelMappings }
}

/** The end of the relay when an edit gives Anthropic another connection. */
function relayAfter(
  current: AppSettings,
  edit: SettingsEdit,
  providerId: string
): SettingsEdit | null {
  if (providerId !== "anthropic" || !edit.providerSettings) return null
  const before = discoveryIdentity(current.providerSettings?.anthropic ?? {})
  const after = discoveryIdentity(edit.providerSettings.anthropic ?? {})
  return before === after ? null : withoutCcswitchRelay(current)
}

function settle(
  current: AppSettings,
  edit: SettingsEdit,
  providerId: string,
  patch: EditedRow
): SettingsEdit {
  const settled = {
    ...edit,
    ...relayAfter(current, edit, providerId),
    ...defaultPairAfter(current, { ...current, ...edit }, providerId, patch),
  }
  return withoutLostChoices(
    current,
    TIER_FIELDS.some((field) => field in patch) ? withCurrentTiers(current, settled) : settled
  )
}

// ---- Rows ------------------------------------------------------------------

/**
 * What a provider without a row is. A first write must not change whether it is
 * on: Anthropic runs on the host's own sign-in before it has a row.
 */
function unwrittenRow(current: AppSettings, providerId: string): UserProviderSettings {
  return {
    providerId,
    enabled: listEnabledProviderIds(current).includes(providerId),
    defaultModel: "",
  }
}

/** Merge a patch into a built-in or plugin provider's row. */
export function patchProvider(
  current: AppSettings,
  providerId: string,
  patch: RowPatch<UserProviderSettings>
): SettingsEdit | null {
  const previous = current.providerSettings?.[providerId]
  const fields = resolvePatch(patch, previous)
  if (!fields) return null
  const row: UserProviderSettings = {
    ...(previous ?? unwrittenRow(current, providerId)),
    ...fields,
    providerId,
  }
  return settle(
    current,
    {
      providerSettings: {
        ...current.providerSettings,
        [providerId]: dropStaleRefusals(previous, dropStaleDiscoveredModels(previous, row, fields)),
      },
    },
    providerId,
    fields
  )
}

/** A whole row in place of the stored one, as the patch it amounts to. */
function replacement(previous: EditedRow | undefined, row: EditedRow): EditedRow {
  return {
    ...Object.fromEntries(Object.keys(previous ?? {}).map((field) => [field, undefined])),
    ...row,
  }
}

/** Put a whole row in place of a built-in or plugin provider's stored one. */
export function putProvider(
  current: AppSettings,
  providerId: string,
  fields: Partial<UserProviderSettings>
): SettingsEdit {
  const row = { ...unwrittenRow(current, providerId), ...fields, providerId }
  return settle(
    current,
    { providerSettings: { ...current.providerSettings, [providerId]: row } },
    providerId,
    replacement(current.providerSettings?.[providerId], row)
  )
}

/**
 * `name` / `models` are aliases of `customName` / `customModels` that the
 * profile projection and older readers consume, while the dialog edits the
 * canonical fields. Keep both in step on every write. A patch that only names
 * an alias still reaches the canonical field.
 */
function syncCustomProviderAliases(
  row: CustomProviderSettings,
  patch: Partial<CustomProviderSettings>
): CustomProviderSettings {
  const next = { ...row }
  if (patch.customName === undefined && patch.name !== undefined) next.customName = patch.name
  if (patch.customModels === undefined && patch.models !== undefined) {
    next.customModels = patch.models
  }
  if (typeof next.customName === "string") next.name = next.customName
  if (Array.isArray(next.customModels)) next.models = next.customModels
  return next
}

/**
 * Merge a patch into a custom provider's row. Null when the provider is gone:
 * a late result must not bring a removed provider back.
 */
export function patchCustomProvider(
  current: AppSettings,
  providerId: string,
  patch: RowPatch<CustomProviderSettings>
): SettingsEdit | null {
  const previous = current.customProviders?.find((provider) => provider.id === providerId)
  if (!previous) return null
  const fields = resolvePatch(patch, previous)
  if (!fields) return null
  const row = dropStaleRefusals(
    previous,
    dropStaleDiscoveredModels(
      previous,
      syncCustomProviderAliases({ ...previous, ...fields, id: providerId, isCustom: true }, fields),
      fields
    )
  )
  return settle(
    current,
    {
      customProviders: current.customProviders!.map((provider) =>
        provider === previous ? row : provider
      ),
    },
    providerId,
    fields
  )
}

/** Add a custom provider, or replace the row that has its id. */
export function putCustomProvider(
  current: AppSettings,
  provider: CustomProviderSettings
): SettingsEdit {
  const list = current.customProviders ?? []
  const previous = list.find(({ id }) => id === provider.id)
  const row = syncCustomProviderAliases(provider, {})
  return settle(
    current,
    {
      customProviders: previous
        ? list.map((entry) => (entry === previous ? row : entry))
        : [...list, row],
    },
    provider.id,
    replacement(previous, row)
  )
}

/** Make a provider the app default, with a model it offers. */
export function chooseDefaultProvider(current: AppSettings, providerId: string): SettingsEdit {
  const decision = resolveSyncedDefaultModelForProvider(
    providerId,
    current.defaultModel,
    current.providerSettings,
    current.customProviders
  )
  return {
    defaultProvider: providerId,
    ...(decision.action === "keep"
      ? {}
      : { defaultModel: decision.action === "set" ? decision.model : undefined }),
  }
}

// ---- Model choices ---------------------------------------------------------

/** One block of the row with an edit applied; a block that was never written stays absent. */
function edited<K extends keyof SettingsEdit>(
  current: AppSettings,
  key: K,
  edit: (value: NonNullable<AppSettings[K]>) => AppSettings[K]
): SettingsEdit {
  const value = current[key]
  if (value === undefined || value === null) return {}
  const changed: SettingsEdit = {}
  changed[key] = edit(value as NonNullable<AppSettings[K]>)
  return changed
}

interface ModelChoice {
  providerId?: string
  model?: string
}

const nameKey = (alias: string) => alias.trim().toLowerCase()

/** The aliases there are, and the ones with a provider that is switched on. */
function aliasNames(settings: AppSettings): { all: Set<string>; routed: Set<string> } {
  const enabled = new Set(listEnabledProviderIds(settings))
  const [all, routed] = [new Set<string>(), new Set<string>()]
  for (const { alias, enabled: on, providers } of settings.modelMappings ?? []) {
    all.add(nameKey(alias))
    if (on && providers.some(({ providerId }) => enabled.has(providerId)))
      routed.add(nameKey(alias))
  }
  return { all, routed }
}

/**
 * Which model choices an edit took the ground from, or null when it did so to
 * none: the ones on a custom provider that is gone, and the ones by an alias
 * that is gone or whose last provider was switched off. A paired client's
 * aliases are its Host's: they still run there, whatever is switched off here.
 */
export function lostModelChoices(
  before: AppSettings,
  after: AppSettings
): ((choice: ModelChoice) => boolean) | null {
  const kept = new Set(after.customProviders?.map(({ id }) => id))
  const gone = new Set((before.customProviders ?? []).map(({ id }) => id))
  for (const id of kept) gone.delete(id)

  const [was, is] = [aliasNames(before), aliasNames(after)]
  const emptied = new Set(
    aliasesFollowHost(after)
      ? []
      : [...was.all].filter(
          (name) => !is.routed.has(name) && (was.routed.has(name) || !is.all.has(name))
        )
  )
  if (gone.size === 0 && emptied.size === 0) return null
  return ({ providerId, model }) => {
    if (providerId !== undefined && gone.has(providerId)) return true
    if (model === undefined || !emptied.has(nameKey(model))) return false
    // A provider that offers a model of the alias's name runs that model.
    return !providerId || !findProviderModel(providerId, model, before)
  }
}

/** The features' own model choices without the lost ones, which go back to the chat default. */
function featureChoicesWithout(
  current: AppSettings,
  lost: (choice: ModelChoice) => boolean
): SettingsEdit {
  const utility = <T extends UtilityModelConfig>(config: T | undefined): T | undefined =>
    config && lost({ providerId: config.providerOverride, model: config.model })
      ? { ...config, providerOverride: undefined, model: undefined }
      : config
  return {
    ...edited(current, "conversationTitle", utility),
    ...edited(current, "conversationTimeline", (timeline) => ({
      ...timeline,
      labelSummary: utility(timeline.labelSummary),
    })),
    ...edited(current, "composerAssistance", (assistance) => ({
      ...assistance,
      model: utility(assistance.model),
    })),
    ...edited(current, "agentPermissions", (permissions) => ({
      ...permissions,
      ...(permissions.autoApprove
        ? {
            autoApprove: {
              ...permissions.autoApprove,
              judgeModel: utility(permissions.autoApprove.judgeModel),
            },
          }
        : {}),
    })),
    ...edited(current, "gitSettings", (git) => ({
      ...git,
      commitMessageAI: utility(git.commitMessageAI)!,
      reviewAI: utility(git.reviewAI),
      explainAI: utility(git.explainAI),
    })),
    ...edited(current, "compaction", (compaction) => {
      const { provider, model } = compaction.compressionModel ?? {}
      return lost({ providerId: provider, model })
        ? {
            ...compaction,
            compressionModel: {
              ...compaction.compressionModel,
              provider: undefined,
              model: undefined,
            },
          }
        : compaction
    }),
    ...edited(current, "harnessEvolution", (evolution) => ({
      ...evolution,
      ...(evolution.models
        ? {
            models: Object.fromEntries(
              Object.entries(evolution.models).filter(([, choice]) => !choice || !lost(choice))
            ),
          }
        : {}),
    })),
    ...edited(current, "evalSettings", (evaluation) =>
      lost({ providerId: evaluation.judgeProvider, model: evaluation.judgeModel })
        ? { ...evaluation, judgeProvider: undefined, judgeModel: undefined }
        : evaluation
    ),
    // Without an entry the agent starts on its own models.
    ...edited(current, "externalAgentModelDefaults", (defaults) =>
      Object.fromEntries(
        Object.entries(defaults).filter(
          ([, choice]) =>
            choice.kind !== "cognia" ||
            !lost({ providerId: choice.binding.providerId, model: choice.binding.modelId })
        )
      )
    ),
  }
}

/** `edit` with every model choice cleared that it leaves nothing to run on. */
export function withoutLostChoices(current: AppSettings, edit: SettingsEdit): SettingsEdit {
  const next: AppSettings = { ...current, ...edit }
  const lost = lostModelChoices(current, next)
  if (!lost) return edit
  const cleared = Object.entries(featureChoicesWithout(next, lost)).filter(
    ([key, value]) => !sameSettingsValue(value, next[key as keyof AppSettings])
  )
  return {
    ...edit,
    ...(lost({ providerId: next.defaultProvider, model: next.defaultModel }) && {
      defaultProvider: undefined,
      defaultModel: undefined,
    }),
    ...Object.fromEntries(cleared),
  }
}

// ---- Removal ---------------------------------------------------------------

function without<Id extends string>(ids: readonly Id[] | undefined, providerId: string): Id[] {
  return (ids ?? []).filter((id) => id !== providerId)
}

function withoutKey<T extends Record<string, unknown>>(
  map: T | undefined,
  providerId: string
): T | undefined {
  if (!map || !(providerId in map)) return map
  const { [providerId]: _removed, ...rest } = map
  return rest as T
}

/** An alias goes with its last model. A default tier stays, and fills again with the next provider. */
function mappingsWithout(mappings: readonly ModelMapping[], providerId: string): ModelMapping[] {
  const keep = (entry: { providerId: string }) => entry.providerId !== providerId
  return mappings
    .map((mapping) => ({
      ...mapping,
      providers: mapping.providers.filter(keep),
      ...(mapping.specialFallbacks
        ? {
            specialFallbacks: {
              contextWindowExceeded: mapping.specialFallbacks.contextWindowExceeded?.filter(keep),
              contentPolicy: mapping.specialFallbacks.contentPolicy?.filter(keep),
            },
          }
        : {}),
    }))
    .filter((mapping) => mapping.providers.length > 0 || isUntouchedTier(mapping))
}

function routingConfigWithout(config: RoutingConfig, providerId: string): RoutingConfig {
  return {
    ...config,
    providerConstraints: (config.providerConstraints ?? []).filter(
      (constraint) => constraint.providerId !== providerId
    ),
  }
}

function namedModelWithout<T extends { providerId?: string } | { provider?: string }>(
  model: T | undefined,
  providerId: string
): T | undefined {
  if (!model) return model
  const named = "providerId" in model ? model.providerId : (model as { provider?: string }).provider
  return named === providerId ? undefined : model
}

/**
 * Every setting that names a provider, without it, except the model choices
 * {@link withoutLostChoices} clears. Another provider added later under the same
 * id must not inherit an exclusion, a limit, a budget or a data grant it was
 * never given.
 */
function referencesRemoved(current: AppSettings, providerId: string): SettingsEdit {
  return {
    ...(aliasesFollowHost(current)
      ? {}
      : edited(current, "modelMappings", (list) => mappingsWithout(list, providerId))),
    ...edited(current, "routingConfig", (config) => routingConfigWithout(config, providerId)),
    ...edited(current, "routingPresets", (presets) => ({
      ...presets,
      customPresets: (presets.customPresets ?? []).map((preset) => ({
        ...preset,
        mappings: preset.mappings.map((mapping) => ({
          ...mapping,
          providers: mapping.providers.filter((entry) => entry.providerId !== providerId),
        })),
      })),
      preActivationSnapshot: presets.preActivationSnapshot && {
        ...presets.preActivationSnapshot,
        mappings: mappingsWithout(presets.preActivationSnapshot.mappings, providerId),
        routingConfig: routingConfigWithout(
          presets.preActivationSnapshot.routingConfig,
          providerId
        ),
      },
    })),
    ...edited(current, "autoRouting", (auto) => ({
      ...auto,
      preferredProviders: without(auto.preferredProviders, providerId),
      excludedProviders: without(auto.excludedProviders, providerId),
      fallbackProvider: auto.fallbackProvider === providerId ? undefined : auto.fallbackProvider,
      routerModel: namedModelWithout(auto.routerModel, providerId),
      dataPolicy: {
        ...auto.dataPolicy,
        // An allow list stays a list: emptied, it allows nothing.
        ...(auto.dataPolicy?.allowedProviderIds
          ? { allowedProviderIds: without(auto.dataPolicy.allowedProviderIds, providerId) }
          : {}),
        ...(auto.dataPolicy?.excludedProviderIds
          ? { excludedProviderIds: without(auto.dataPolicy.excludedProviderIds, providerId) }
          : {}),
      },
    })),
    ...edited(current, "difficultyRouting", (difficulty) => ({
      ...difficulty,
      weakModel: namedModelWithout(difficulty.weakModel, providerId),
      strongModel: namedModelWithout(difficulty.strongModel, providerId),
    })),
    ...edited(current, "routerFusion", (fusion) => ({
      ...fusion,
      restrictedGrantProviderIds: without(fusion.restrictedGrantProviderIds, providerId),
      llmClassifier:
        fusion.llmClassifier?.routerProviderId === providerId
          ? { ...fusion.llmClassifier, routerProviderId: undefined, routerModelId: undefined }
          : fusion.llmClassifier,
      actionOverrides: Object.fromEntries(
        Object.entries(fusion.actionOverrides ?? {}).map(([action, override]) => [
          action,
          override.roles
            ? {
                ...override,
                roles: Object.fromEntries(
                  Object.entries(override.roles).filter(
                    ([, deployment]) => !deployment.startsWith(`${providerId}::`)
                  )
                ),
              }
            : override,
        ])
      ),
    })),
    ...edited(current, "knowledgeReading", (reading) =>
      reading.summaryProviderId === providerId
        ? { ...reading, summaryProviderId: undefined }
        : reading
    ),
    ...edited(current, "videoGeneration", (video) =>
      video.providerId === providerId
        ? { ...video, providerId: undefined, model: undefined }
        : video
    ),
    ...edited(current, "dictation", (dictation) =>
      dictation.providerId === providerId
        ? {
            ...dictation,
            providerId: undefined,
            modelId: undefined,
            // The consent named this provider's endpoint.
            allowUpload: false,
            uploadBinding: undefined,
          }
        : dictation
    ),
    ...edited(current, "defaultAccountIds", (accounts) => withoutKey(accounts, providerId)),
    ...edited(current, "costBudget", (budget) => ({
      ...budget,
      perProviderDailyUsd: withoutKey(budget.perProviderDailyUsd, providerId),
      perProviderMonthlyUsd: withoutKey(budget.perProviderMonthlyUsd, providerId),
    })),
    ...edited(current, "providerDiagnostics", (diagnostics) => ({
      ...diagnostics,
      primaryBalanceSourceByProvider:
        withoutKey(diagnostics.primaryBalanceSourceByProvider, providerId) ?? {},
    })),
    ...edited(current, "providerUIPreferences", (preferences) => ({
      ...preferences,
      selectedProviderId:
        preferences.selectedProviderId === providerId ? undefined : preferences.selectedProviderId,
      comparisonModelKeys: preferences.comparisonModelKeys?.filter(
        (key) => !key.startsWith(`${providerId}:`)
      ),
    })),
  }
}

/** Remove a custom provider together with everything in settings that names it. */
export function removeCustomProvider(
  current: AppSettings,
  providerId: string
): SettingsEdit | null {
  const list = current.customProviders ?? []
  if (!list.some(({ id }) => id === providerId)) return null
  return settle(
    current,
    {
      ...referencesRemoved(current, providerId),
      customProviders: list.filter(({ id }) => id !== providerId),
    },
    providerId,
    { enabled: false }
  )
}
