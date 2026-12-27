/**
 * The models of one provider as its settings page shows them: what the provider
 * offers with nothing switched off, what the user switched on that it no longer
 * lists, and what only the public catalog says it has.
 *
 * The first part is the routing catalog's own answer, so this page and the
 * pickers cannot disagree about what "every model" means.
 */

import {
  getCachedModelsDevCatalog,
  resolveProviderModelLifecycle,
} from "@cognia/provider-core/providers/models-dev-sync"
import { isEmbeddingModelId } from "@cognia/provider-core/providers/model-discovery"
import { getCachedOpenRouterCatalog } from "@cognia/provider-core/providers/openrouter-catalog-sync"
import type { ModelsDevCatalogModel } from "@cognia/provider-core/providers/models-dev"
import {
  getEmbeddingProviderDescriptor,
  isRagEmbeddingProvider,
} from "@cognia/provider-embedding/embedding-catalog"
import {
  listProviderModels,
  offeredModelIds,
  resolveModelMetadata,
  type ProviderModelMetadata,
  type ProviderModelSources,
} from "@cognia/provider-routing/provider-model-catalog"
import { isModelLifecycleAllowed, type ModelLifecycle } from "@cognia/provider-types/model-catalog"
import {
  isChatModel,
  type CustomProviderSettings,
  type UserProviderSettings,
} from "@cognia/provider-types/provider"

import { resolveModelDisplayName } from "@/lib/ai/model-options"

import { MODEL_CAPABILITY_ORDER, type ModelCapabilityId } from "./model-capability-icons"

export interface ManagedModel {
  id: string
  name: string
  /**
   * `listed`: the provider offers it. `unlisted`: only the user's settings name
   * it. `public`: only the public catalog does, so this key may not have it.
   */
  origin: "listed" | "unlisted" | "public"
  /** The user added it to a built-in provider by its id. The provider does not list it. */
  added?: boolean
  /** It answers chat requests and is still open to new work. */
  usable: boolean
  /** What is known about it. An absent field is unknown, not "no". */
  metadata: ProviderModelMetadata
  /** Lifecycle word worth a badge. Absent for an ordinary current model. */
  status?: string
  /** Descriptive fields only the public catalog has. */
  catalog?: ModelsDevCatalogModel
}

export type ProviderSettingsRow = UserProviderSettings | CustomProviderSettings

const isCustomRow = (row: ProviderSettingsRow | undefined): row is CustomProviderSettings =>
  row !== undefined && "isCustom" in row && row.isCustom === true

function sourcesOf(providerId: string, row: ProviderSettingsRow | undefined): ProviderModelSources {
  if (!row) return {}
  return isCustomRow(row) ? { customProviders: [row] } : { providerSettings: { [providerId]: row } }
}

/** Every model of one provider, the listed ones first and in catalog order. */
export function listManagedModels(
  providerId: string,
  row: ProviderSettingsRow | undefined
): ManagedModel[] {
  // The default model is offered because settings name it, listed or not, so it
  // has to step aside for the question whether the provider lists it.
  const everything = row && {
    ...row,
    defaultModel: "",
    enabledModels: undefined,
    allModelsDisabled: undefined,
  }
  const sources = sourcesOf(providerId, everything)
  // A custom provider's ids are all typed in, and its own form edits them.
  const typed = row && !isCustomRow(row) ? row.customModels : undefined
  const ownIds = typed?.length
    ? new Set(offeredModelIds(providerId, { ...everything, customModels: undefined }))
    : undefined
  const publicModels = getCachedModelsDevCatalog()?.providers[providerId]?.models ?? []
  const publicById = new Map(publicModels.map((model) => [model.id, model]))

  const describe = (
    id: string,
    origin: ManagedModel["origin"],
    metadata: ProviderModelMetadata,
    lifecycle: ModelLifecycle
  ): ManagedModel => {
    const catalog = publicById.get(id)
    // The public catalog's word is the finer one: "beta" and not just "preview".
    const status = lifecycle === "active" ? undefined : (catalog?.status ?? lifecycle)
    return {
      id,
      name: resolveModelDisplayName(
        providerId,
        id,
        sources.providerSettings,
        sources.customProviders
      ),
      origin,
      ...(typed?.includes(id) && !ownIds?.has(id) ? { added: true } : {}),
      usable: isChatModel(metadata) && isModelLifecycleAllowed(lifecycle, "new"),
      metadata,
      ...(status ? { status } : {}),
      ...(catalog ? { catalog } : {}),
    }
  }

  const listed = listProviderModels(providerId, sources)
  const models = listed.map((model) =>
    describe(model.modelId, "listed", model.metadata, model.lifecycle.lifecycle)
  )
  const seen = new Set(models.map((model) => model.id))
  // The catalog leaves out what no chat can use, unless settings name it.
  const listedIds = new Set(offeredModelIds(providerId, everything))
  const add = (id: string | undefined, origin: ManagedModel["origin"]) => {
    if (!id || seen.has(id)) return
    const metadata = resolveModelMetadata(providerId, id, sources)
    const { lifecycle } = resolveProviderModelLifecycle(providerId, id)
    const model = describe(id, origin, metadata, lifecycle)
    if (origin === "public" && !model.usable) return
    seen.add(id)
    models.push(model)
  }
  for (const id of [row?.defaultModel, ...(row?.enabledModels ?? [])]) {
    add(id, id && listedIds.has(id) ? "listed" : "unlisted")
  }
  for (const model of publicModels) add(model.id, "public")
  return models
}

/** What a picker for one provider's models needs to know about each. */
export type PickableModel = Pick<ManagedModel, "id" | "name" | "metadata"> &
  Partial<Pick<ManagedModel, "origin">>

export interface EmbeddingModel extends PickableModel {
  /** False when nothing says what kind of model it is. */
  known: boolean
}

/**
 * What an embedding request to one provider can name, its usual model first. A
 * saved list has only the models that chat, so the public catalog's count here
 * too. A listed model nobody knows anything about comes last: a gateway or an
 * Azure deployment can have any name.
 */
export function listEmbeddingModels(
  providerId: string,
  row: ProviderSettingsRow | undefined
): EmbeddingModel[] {
  const sources = sourcesOf(providerId, row)
  const offered = offeredModelIds(
    providerId,
    row && { ...row, enabledModels: undefined, allModelsDisabled: undefined }
  )
  const shipped = isRagEmbeddingProvider(providerId)
    ? getEmbeddingProviderDescriptor(providerId).defaultModel
    : undefined
  // Ollama lists what is installed, and a name without a tag means ":latest".
  const usual =
    providerId === "ollama" && row?.discoveredModels?.length
      ? offered.find((id) => id === shipped || id === `${shipped}:latest`)
      : shipped
  const ids = new Set([
    ...(usual ? [usual] : []),
    ...offered,
    ...(getCachedModelsDevCatalog()?.providers[providerId]?.models ?? []).map(({ id }) => id),
  ])
  const models = [...ids].flatMap((id) => {
    const metadata = resolveModelMetadata(providerId, id, sources)
    const known = id === usual || (metadata.supportsEmbedding ?? isEmbeddingModelId(id))
    const unheardOf = Object.values(metadata).every((value) => value === undefined)
    if (!known && !(unheardOf && offered.includes(id))) return []
    const { lifecycle } = resolveProviderModelLifecycle(providerId, id)
    if (!isModelLifecycleAllowed(lifecycle, "new")) return []
    const name = resolveModelDisplayName(
      providerId,
      id,
      sources.providerSettings,
      sources.customProviders
    )
    return [{ id, name, metadata, known }]
  })
  return [...models.filter(({ known }) => known), ...models.filter(({ known }) => !known)]
}

const LIFECYCLE_LABELS = [
  "beta",
  "preview",
  "experimental",
  "deprecated",
  "retired",
  "legacy",
  "sunset",
] as const

/** `providers.modelsTab.lifecycle.*` key of a status, or undefined for a word without one. */
export const lifecycleLabel = (status: string | undefined) =>
  LIFECYCLE_LABELS.find((label) => label === status?.toLowerCase())

/** Where the listed models come from, for the line that says how far to trust them. */
export type ModelListSource =
  /** The provider's answer for this key. */
  | { kind: "provider"; checkedAt?: number }
  /** The provider's list for everybody. */
  | { kind: "provider-public"; checkedAt?: number }
  /** Ids the user typed in. */
  | { kind: "typed" }
  /** The catalog shipped with the app. Nobody asked the provider. */
  | { kind: "catalog" }

export function modelListSource(
  providerId: string,
  row: ProviderSettingsRow | undefined
): ModelListSource {
  const openRouter = providerId === "openrouter" ? getCachedOpenRouterCatalog() : null
  if (openRouter?.models.length) {
    return { kind: "provider-public", checkedAt: openRouter.fetchedAt }
  }
  if (row?.discoveredModels?.length) {
    return { kind: "provider", checkedAt: row.discoveredModelsLastFetched }
  }
  return isCustomRow(row) ? { kind: "typed" } : { kind: "catalog" }
}

const CAPABILITY_FIELDS = {
  tools: "supportsTools",
  vision: "supportsVision",
  reasoning: "supportsReasoning",
  streaming: "supportsStreaming",
  structured: "supportsStructuredOutput",
  audio: "supportsAudio",
  video: "supportsVideo",
  "image-gen": "supportsImageGeneration",
  embedding: "supportsEmbedding",
} as const satisfies Partial<Record<ModelCapabilityId, keyof ProviderModelMetadata>>

/** Whether the model can do this: yes, no, or undefined when nobody says. */
export function modelCapability(
  model: Pick<ManagedModel, "metadata" | "catalog">,
  capability: ModelCapabilityId
): boolean | undefined {
  if (capability === "attachment") return model.catalog?.supportsAttachment
  if (capability === "interleaved") return model.catalog?.supportsInterleaved
  return model.metadata[CAPABILITY_FIELDS[capability]]
}

/** What the model is known to be able to do, in the order the icons use. */
export const knownCapabilities = (
  model: Pick<ManagedModel, "metadata" | "catalog">
): ModelCapabilityId[] =>
  MODEL_CAPABILITY_ORDER.filter((capability) => modelCapability(model, capability) === true)
