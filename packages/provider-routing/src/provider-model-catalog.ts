/**
 * The one answer to "which models does this provider offer, and what is known
 * about each". Pickers, Auto, aliases, comparison and the Gateway snapshot all
 * read it, so a model a person can pick is a model the router can plan.
 *
 * Membership and metadata are separate questions. Settings decide membership
 * ({@link offeredModelIds}). Discovery and the catalogs describe a model and
 * never add one to a list the user restricted.
 */

import {
  getCachedOpenRouterCatalogModels,
  liveProviderModels,
} from "@cognia/provider-core/providers/openrouter-catalog-sync"
import {
  getCatalogModelMetadata,
  resolveProviderModelLifecycle,
} from "@cognia/provider-core/providers/models-dev-sync"
import { getProviderCatalogRevision } from "@cognia/provider-core/providers/catalog-revision"
import { resolveRowModelPricingUsd } from "@cognia/provider-core/providers/model-pricing"
import { isLocalProviderName } from "@cognia/provider-types/local-provider"
import {
  isModelLifecycleAllowed,
  type ModelLifecycleInfo,
} from "@cognia/provider-types/model-catalog"
import {
  findModelById,
  getAllProviders,
  isChatModel,
  type CustomProviderSettings,
  type ProviderModelDiscoveryEntry,
  type UserProviderSettings,
} from "@cognia/provider-types/provider"

export type ProviderModelMetadata = Omit<
  ProviderModelDiscoveryEntry,
  "id" | "name" | "provider" | "knownFields" | "status" | "replacementModelId" | "retiredAt"
>

/** The settings a catalog is derived from. */
export interface ProviderModelSources {
  providerSettings?: Readonly<Record<string, UserProviderSettings | undefined>>
  customProviders?: readonly CustomProviderSettings[]
}

export interface ProviderModel {
  providerId: string
  modelId: string
  metadata: ProviderModelMetadata
  lifecycle: ModelLifecycleInfo
  /** Named by the user's settings, not only listed by the provider. */
  pinned: boolean
  /** Its lifecycle still allows new work. */
  selectable: boolean
}

export interface ProviderModelGroup {
  providerId: string
  providerName: string
  models: readonly ProviderModel[]
}

type ProviderRow = Partial<UserProviderSettings> & Partial<CustomProviderSettings>

function lifecycleOf(providerId: string, modelId: string, row?: ProviderRow): ModelLifecycleInfo {
  return resolveProviderModelLifecycle(
    providerId,
    modelId,
    findModelById(row?.discoveredModels, modelId)?.status,
    findModelById(getAllProviders()[providerId]?.models, modelId)?.status,
    providerId === "openrouter"
      ? findModelById(getCachedOpenRouterCatalogModels(), modelId)?.status
      : undefined
  )
}

/** Lifecycle of one model, from settings, the catalogs and live discovery. */
export function resolveModelLifecycleInfo(
  providerId: string,
  modelId: string,
  sources: ProviderModelSources = {}
): ModelLifecycleInfo {
  return lifecycleOf(providerId, modelId, findProviderRow(providerId, sources))
}

// ---- Membership ------------------------------------------------------------

/** The curated models of a built-in or plugin provider, default first. */
export function catalogModelIds(providerId: string): string[] {
  const config = getAllProviders()[providerId]
  if (!config) return []
  const ids = new Set<string>()
  if (config.defaultModel) ids.add(config.defaultModel)
  for (const model of config.models ?? []) ids.add(model.id)
  return [...ids].filter((id) =>
    isModelLifecycleAllowed(lifecycleOf(providerId, id).lifecycle, "new")
  )
}

/** Model ids the user typed in for a provider, default first. */
export function customProviderModelIds(
  row: Pick<ProviderRow, "defaultModel" | "customModels" | "models">
): string[] {
  const ids = new Set<string>()
  if (row.defaultModel) ids.add(row.defaultModel)
  for (const id of [...(row.customModels ?? []), ...(row.models ?? [])]) if (id) ids.add(id)
  return [...ids]
}

/** Whether the user limited this provider to a set of models. */
export function isModelSetRestricted(
  row: Pick<ProviderRow, "enabledModels" | "allModelsDisabled"> | undefined
): boolean {
  return Boolean(row?.allModelsDisabled || row?.enabledModels?.length)
}

/**
 * The models a provider offers.
 *
 * A non-empty `enabledModels` is the exact set, plus the provider's own default
 * model. `allModelsDisabled` is the empty set, which an empty list cannot say
 * because rows written before it existed use that for "every model".
 *
 * Unrestricted, a provider offers what it is known to have: the ids the user
 * typed, then its live list. The curated catalog stands in while there is no
 * live list. A local engine serves only what was installed in it, so its
 * catalog (sample names) is used only when nothing else is known.
 */
export function offeredModelIds(providerId: string, row: ProviderRow | undefined): string[] {
  if (row?.allModelsDisabled) return []
  if (row?.enabledModels?.length) {
    return [...new Set([...row.enabledModels, ...(row.defaultModel ? [row.defaultModel] : [])])]
  }
  const ids = new Set(customProviderModelIds(row ?? {}))
  const live = liveProviderModels(providerId, row)
  for (const model of live) if (model?.id) ids.add(model.id)
  if (live.length === 0 && (ids.size === 0 || !isLocalProviderName(providerId))) {
    for (const id of catalogModelIds(providerId)) ids.add(id)
  }
  return [...ids]
}

// ---- Metadata --------------------------------------------------------------

const METADATA_FIELDS = [
  "contextLength",
  "maxInputTokens",
  "maxOutputTokens",
  "supportsTools",
  "supportsVision",
  "supportsAudio",
  "supportsVideo",
  "supportsStreaming",
  "supportsReasoning",
  "supportsTemperature",
  "supportsImageGeneration",
  "supportsEmbedding",
  "supportsStructuredOutput",
  "supportsDecisions",
  "supportedEndpoints",
] as const satisfies readonly Exclude<keyof ProviderModelMetadata, "pricing">[]

const TOKEN_FIELDS: ReadonlySet<string> = new Set([
  "contextLength",
  "maxInputTokens",
  "maxOutputTokens",
])

function computeMetadata(
  providerId: string,
  modelId: string,
  row: ProviderRow | undefined
): ProviderModelMetadata {
  const declared = row?.customModelMetadata?.[modelId]
  const curated: (ProviderModelMetadata & { knownFields?: string[] }) | undefined = declared && {
    ...declared,
    supportsTools: declared.supportsTools ?? declared.capabilities?.functionCalling,
    supportsVision: declared.supportsVision ?? declared.capabilities?.vision,
    supportsStreaming: declared.supportsStreaming ?? declared.capabilities?.streaming,
  }
  const synced = getCatalogModelMetadata(providerId, modelId)
  const live = findModelById(liveProviderModels(providerId, row), modelId)
  // Later wins. The user's own values beat discovery, except on a subscription,
  // where the declaration is a default and discovery describes this account.
  // Reviewed bundled values beat an older persisted catalog revision.
  const layers = [
    synced,
    findModelById(getAllProviders()[providerId]?.models, modelId),
    ...(row?.subscription ? [curated, live] : [live, curated]),
  ]
  const result: ProviderModelMetadata = {}
  for (const layer of layers) {
    if (!layer) continue
    const known = "knownFields" in layer ? layer.knownFields : undefined
    for (const field of METADATA_FIELDS) {
      const value = (layer as ProviderModelMetadata)[field]
      if (value === undefined || (known && !known.includes(field))) continue
      if (TOKEN_FIELDS.has(field) && !(Number.isSafeInteger(value) && (value as number) > 0)) {
        continue
      }
      Object.assign(result, { [field]: value })
    }
  }
  const pricing = resolveRowModelPricingUsd(providerId, modelId, row, (_provider, id) =>
    id === modelId ? synced?.pricing : getCatalogModelMetadata(providerId, id)?.pricing
  )
  if (pricing) result.pricing = pricing
  return result
}

// ---- Derived state, kept per settings row -----------------------------------

interface RowState {
  providerId: string
  revision: number
  metadata: Map<string, ProviderModelMetadata>
  models?: readonly ProviderModel[]
  byId?: ReadonlyMap<string, ProviderModel>
}

const rowStates = new WeakMap<ProviderRow, RowState>()

/** Rows for providers settings do not mention (the implicit Anthropic row). */
const implicitRows = new Map<string, ProviderRow>()

function implicitRow(providerId: string): ProviderRow {
  let row = implicitRows.get(providerId)
  if (!row) implicitRows.set(providerId, (row = { providerId }))
  return row
}

/**
 * Settings rows are immutable, so everything derived from one is valid until
 * the row is replaced or a catalog outside settings moves.
 */
function stateFor(providerId: string, row: ProviderRow): RowState {
  const revision = getProviderCatalogRevision()
  const existing = rowStates.get(row)
  if (existing && existing.revision === revision && existing.providerId === providerId) {
    return existing
  }
  const state: RowState = { providerId, revision, metadata: new Map() }
  rowStates.set(row, state)
  return state
}

export function findCustomProvider(
  providerId: string,
  sources: ProviderModelSources
): CustomProviderSettings | undefined {
  return sources.customProviders?.find((provider) => provider.id === providerId)
}

function findProviderRow(
  providerId: string,
  sources: ProviderModelSources
): ProviderRow | undefined {
  return findCustomProvider(providerId, sources) ?? sources.providerSettings?.[providerId]
}

function rowMetadata(providerId: string, modelId: string, row: ProviderRow): ProviderModelMetadata {
  const { metadata } = stateFor(providerId, row)
  let value = metadata.get(modelId)
  if (!value) metadata.set(modelId, (value = computeMetadata(providerId, modelId, row)))
  return value
}

/**
 * What is known about one model, whether or not the provider offers it. A field
 * nothing declares is absent, which means unknown and not "no".
 */
export function resolveModelMetadata(
  providerId: string,
  modelId: string,
  sources: ProviderModelSources = {}
): ProviderModelMetadata {
  return rowMetadata(
    providerId,
    modelId,
    findProviderRow(providerId, sources) ?? implicitRow(providerId)
  )
}

function rowModels(providerId: string, row: ProviderRow): readonly ProviderModel[] {
  const state = stateFor(providerId, row)
  if (state.models) return state.models
  const pins = new Set([
    ...(row.enabledModels ?? []),
    ...customProviderModelIds({ defaultModel: row.defaultModel, customModels: row.customModels }),
  ])
  const models: ProviderModel[] = []
  for (const modelId of offeredModelIds(providerId, row)) {
    const metadata = rowMetadata(providerId, modelId, row)
    const lifecycle = lifecycleOf(providerId, modelId, row)
    const selectable = isModelLifecycleAllowed(lifecycle.lifecycle, "new")
    const pinned = pins.has(modelId)
    // A retired model stays only where the user named it, so the choice can be
    // explained. The same goes for one that answers no chat request.
    if (!pinned && (!selectable || !isChatModel(metadata))) continue
    models.push({ providerId, modelId, metadata, lifecycle, pinned, selectable })
  }
  state.models = models
  return models
}

/** The models one provider offers under these settings. */
export function listProviderModels(
  providerId: string,
  sources: ProviderModelSources
): readonly ProviderModel[] {
  return rowModels(providerId, findProviderRow(providerId, sources) ?? implicitRow(providerId))
}

/** One offered model, or undefined when the provider does not offer it. */
export function findProviderModel(
  providerId: string,
  modelId: string,
  sources: ProviderModelSources
): ProviderModel | undefined {
  const row = findProviderRow(providerId, sources) ?? implicitRow(providerId)
  const models = rowModels(providerId, row)
  const state = stateFor(providerId, row)
  state.byId ??= new Map(models.map((model) => [model.modelId, model]))
  return state.byId.get(modelId)
}

/**
 * Whether the user turned this model off: they limited the provider to a set of
 * models and left it out. A model an open provider does not list is unknown,
 * not off.
 */
export function isModelTurnedOff(
  providerId: string,
  modelId: string,
  sources: ProviderModelSources
): boolean {
  return (
    isModelSetRestricted(findProviderRow(providerId, sources)) &&
    !findProviderModel(providerId, modelId, sources)
  )
}

/**
 * Whether Auto and background work may pick this model on their own: the
 * provider offers it and the user did not keep it out of Auto. A person can
 * still pick one that is only kept out of Auto, and an alias they wrote may
 * still name it.
 */
export function isAutoCandidate(
  { providerId, modelId }: Pick<ProviderModel, "providerId" | "modelId">,
  sources: ProviderModelSources
): boolean {
  return (
    !findProviderRow(providerId, sources)?.autoExcludedModels?.includes(modelId) &&
    !isModelTurnedOff(providerId, modelId, sources) &&
    isChatModel(resolveModelMetadata(providerId, modelId, sources))
  )
}

/**
 * Ids of the providers these settings switch on, built-ins first.
 *
 * Anthropic counts without a row: the desktop runtime signs in on its own. A
 * plugin's row outlives the plugin, so it counts only while the plugin is
 * loaded. Whether a provider can run is a different question; see the host's
 * availability resolver.
 */
export function listEnabledProviderIds(sources: ProviderModelSources): string[] {
  const catalog = getAllProviders()
  const settings = sources.providerSettings ?? {}
  const ids: string[] = settings.anthropic ? [] : ["anthropic"]
  for (const [providerId, row] of Object.entries(settings)) {
    if (!row || row.enabled === false) continue
    if (providerId.includes(":") && !catalog[providerId]) continue
    ids.push(providerId)
  }
  for (const provider of sources.customProviders ?? []) {
    if (provider.enabled !== false && !ids.includes(provider.id)) ids.push(provider.id)
  }
  return ids
}

/** Every switched-on provider with the models it offers. */
export function listProviderModelGroups(sources: ProviderModelSources): ProviderModelGroup[] {
  return listEnabledProviderIds(sources).map((providerId) => ({
    providerId,
    providerName: providerDisplayName(providerId, sources),
    models: listProviderModels(providerId, sources),
  }))
}

export function providerDisplayName(providerId: string, sources: ProviderModelSources): string {
  return (
    findCustomProvider(providerId, sources)?.name ??
    getAllProviders()[providerId]?.name ??
    providerId
  )
}

/**
 * The switched-on provider that serves a model saved without one: the first
 * preferred provider that offers it, else the first of all that does. One that
 * is known to lack its key or account (`needsSetup`) comes after all others.
 * Undefined when none offers it, as for an alias or an id nobody lists.
 */
export function findProviderOffering(
  modelId: string,
  preferred: readonly (string | null | undefined)[],
  sources: ProviderModelSources,
  needsSetup?: ReadonlySet<string>
): string | undefined {
  const enabled = listEnabledProviderIds(sources)
  const offers = (providerId: string) =>
    findProviderModel(providerId, modelId, sources) !== undefined
  const candidates = [
    ...preferred.filter((id): id is string => !!id && enabled.includes(id)),
    ...enabled,
  ]
  return (
    candidates.find((providerId) => !needsSetup?.has(providerId) && offers(providerId)) ??
    (needsSetup?.size ? candidates.find(offers) : undefined)
  )
}
