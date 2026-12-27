import { fetchModels as fetchCLIProxyAPIModels } from "./cliproxyapi"
import { createLocalProviderService } from "./local-provider-service"
import { listModels as listOpenRouterModels, parseModelPricing } from "./openrouter"
import {
  isDecisionOnlyModel,
  type LocalModelInfo,
  type LocalProviderName,
  type ModelConfig,
  type ModelPricing,
} from "@cognia/provider-types"
import { proxyFetch } from "./runtime-adapters"

// The three pure vocabulary types moved to `@cognia/provider-types`
// (`model-discovery-types.ts`) so the operation contract can name them.
// Re-exported here so every existing call site keeps its import path.
export type {
  ProviderModelCandidate,
  ProviderModelFreshness,
  ProviderModelSource,
} from "@cognia/provider-types"
import type {
  ProviderModelCandidate,
  ProviderModelFreshness,
  ProviderModelSource,
} from "@cognia/provider-types"

export interface DiscoveredProviderModel extends ModelConfig {
  source: ProviderModelSource
  freshness: ProviderModelFreshness
  mergedSources: ProviderModelSource[]
  provider?: string
  /** Fields supplied by a source before compatibility display defaults were applied. */
  knownFields?: string[]
}

export interface ProviderModelDiscoverySnapshot {
  providerId: string
  models: DiscoveredProviderModel[]
  remoteLastFetchedAt?: number
}

interface DiscoveredModelStateLike {
  discoveredModels?: ProviderModelCandidate[]
  discoveredModelsLastFetched?: number
}

interface CustomProviderModelStateLike extends DiscoveredModelStateLike {
  customModels?: string[]
  customModelMetadata?: Record<
    string,
    Partial<ProviderModelCandidate> & {
      capabilities?: {
        vision?: boolean
        functionCalling?: boolean
        streaming?: boolean
      }
    }
  >
}

function candidateToModelConfig(candidate: ProviderModelCandidate): ModelConfig {
  const decisionOnly = isDecisionOnlyModel(candidate)
  return {
    id: candidate.id,
    name: candidate.name || candidate.id,
    status: candidate.status,
    replacementModelId: candidate.replacementModelId,
    retiredAt: candidate.retiredAt,
    contextLength: candidate.contextLength ?? 0,
    maxInputTokens: candidate.maxInputTokens,
    maxOutputTokens: candidate.maxOutputTokens,
    supportsTools: candidate.supportsTools ?? !decisionOnly,
    supportsVision: candidate.supportsVision ?? false,
    supportsAudio: candidate.supportsAudio ?? false,
    supportsVideo: candidate.supportsVideo ?? false,
    supportsStreaming: candidate.supportsStreaming ?? !decisionOnly,
    supportsReasoning: candidate.supportsReasoning,
    supportsTemperature: candidate.supportsTemperature,
    supportsImageGeneration: candidate.supportsImageGeneration,
    supportsEmbedding: candidate.supportsEmbedding,
    supportsStructuredOutput: candidate.supportsStructuredOutput,
    supportsDecisions: candidate.supportsDecisions,
    supportedEndpoints: candidate.supportedEndpoints,
    pricing:
      candidate.pricing?.promptPer1M !== undefined &&
      candidate.pricing?.completionPer1M !== undefined
        ? {
            promptPer1M: candidate.pricing.promptPer1M,
            completionPer1M: candidate.pricing.completionPer1M,
            cachedInputPer1M: candidate.pricing?.cachedInputPer1M,
            cacheCreationPer1M: candidate.pricing?.cacheCreationPer1M,
            batchInputPer1M: candidate.pricing?.batchInputPer1M,
            batchOutputPer1M: candidate.pricing?.batchOutputPer1M,
            audioInputPer1M: candidate.pricing?.audioInputPer1M,
            audioOutputPer1M: candidate.pricing?.audioOutputPer1M,
            currency: candidate.pricing?.currency,
          }
        : undefined,
  }
}

function mergeSources(
  current: ProviderModelSource[],
  next: ProviderModelSource
): ProviderModelSource[] {
  return current.includes(next) ? current : [...current, next]
}

/**
 * How long a live model listing counts as fresh. Past it the list is still
 * shown, but labelled stale so the UI offers a refresh instead of presenting
 * an old engine's or account's inventory as current.
 */
export const REMOTE_MODEL_FRESHNESS_TTL_MS = 24 * 60 * 60 * 1000

function sourceFreshness(
  source: ProviderModelSource,
  remoteLastFetchedAt: number | undefined,
  now: number
): ProviderModelFreshness {
  if (source === "remote-discovered") {
    if (!remoteLastFetchedAt || remoteLastFetchedAt <= 0) return "stale"
    // A timestamp from the future (clock skew) is not evidence of freshness.
    if (remoteLastFetchedAt > now) return "stale"
    return now - remoteLastFetchedAt <= REMOTE_MODEL_FRESHNESS_TTL_MS ? "fresh" : "stale"
  }

  return "static"
}

function getRemoteDiscoveredModels(
  state?: DiscoveredModelStateLike
): ProviderModelCandidate[] | undefined {
  return state?.discoveredModels?.map((model) => ({ ...model }))
}

function getUserCuratedModels(
  provider?: CustomProviderModelStateLike
): ProviderModelCandidate[] | undefined {
  if (!provider) return undefined

  const metadata = provider.customModelMetadata || {}
  const sourceModelIds = provider.customModels?.length
    ? provider.customModels
    : Object.keys(metadata)

  if (sourceModelIds.length === 0) return undefined

  return sourceModelIds.map((modelId) => {
    const modelMetadata = metadata[modelId]
    return {
      ...modelMetadata,
      id: modelId,
      supportsTools: modelMetadata?.supportsTools ?? modelMetadata?.capabilities?.functionCalling,
      supportsVision: modelMetadata?.supportsVision ?? modelMetadata?.capabilities?.vision,
      supportsStreaming: modelMetadata?.supportsStreaming ?? modelMetadata?.capabilities?.streaming,
    }
  })
}

const PRICING_KEYS = [
  "promptPer1M",
  "completionPer1M",
  "cachedInputPer1M",
  "cacheCreationPer1M",
  "batchInputPer1M",
  "batchOutputPer1M",
  "audioInputPer1M",
  "audioOutputPer1M",
  "currency",
] as const

/**
 * Field-level merge of two pricing records under the layered-authority rule.
 * Exported so settings views (comparison/cost) enrich catalog pricing with
 * models.dev through the SAME precedence + full field set instead of
 * hand-rolling a partial copy that silently drops cache/batch/audio fields.
 */
export function mergePricing(
  existing: ModelConfig["pricing"],
  incoming: ModelConfig["pricing"],
  overwrite: boolean
): ModelConfig["pricing"] {
  if (!existing) return incoming
  if (!incoming) return existing
  const out: ModelPricing = { ...existing }
  for (const key of PRICING_KEYS) {
    const inc = incoming[key]
    if (inc === undefined) continue
    if (overwrite || out[key] === undefined) {
      // Each key is assigned from the matching key, so the value type lines up.
      out[key] = inc as never
    }
  }
  return out
}

/**
 * Field-level merge realizing the layered-authority precedence. `overwrite`
 * sources (catalog-static base, models-dev, user-curated) replace defined
 * fields; fill-missing sources (remote-discovered) only populate gaps — so a
 * bare `/v1/models` entry can add a new model id without clobbering the pricing
 * or capabilities models.dev already supplied.
 */
function mergeModelConfig(
  existing: ProviderModelCandidate,
  incoming: ProviderModelCandidate,
  overwrite: boolean
): ProviderModelCandidate {
  const out: ProviderModelCandidate = { ...existing }
  for (const key of Object.keys(incoming) as (keyof ProviderModelCandidate)[]) {
    if (key === "pricing" || key === "id") continue
    const inc = incoming[key]
    if (inc === undefined) continue
    if (overwrite || out[key] === undefined) {
      out[key] = inc as never
    }
  }
  if (incoming.pricing) {
    out.pricing = { ...existing.pricing }
    for (const key of PRICING_KEYS) {
      const value = incoming.pricing[key]
      if (value !== undefined && (overwrite || out.pricing[key] === undefined)) {
        out.pricing[key] = value as never
      }
    }
  }
  return out
}

export function buildProviderModelDiscoverySnapshot(input: {
  providerId: string
  catalogModels?: ProviderModelCandidate[]
  modelsDevModels?: ProviderModelCandidate[]
  remoteModels?: ProviderModelCandidate[]
  remoteLastFetchedAt?: number
  userCuratedModels?: ProviderModelCandidate[]
  /** Subscription APIs return account-specific limits and entitlements. */
  remoteOverridesCatalog?: boolean
  /** Clock for the freshness window; injectable for tests. */
  now?: number
}): ProviderModelDiscoverySnapshot {
  const now = input.now ?? Date.now()
  const merged = new Map<
    string,
    ProviderModelCandidate & {
      source: ProviderModelSource
      freshness: ProviderModelFreshness
      mergedSources: ProviderModelSource[]
    }
  >()

  const applyModels = (
    models: ProviderModelCandidate[] | undefined,
    source: ProviderModelSource,
    overwrite: boolean
  ) => {
    for (const model of models || []) {
      const existing = merged.get(model.id)
      if (!existing) {
        merged.set(model.id, {
          ...model,
          source,
          freshness: sourceFreshness(source, input.remoteLastFetchedAt, now),
          mergedSources: [source],
          provider: model.provider,
        })
        continue
      }

      merged.set(model.id, {
        ...mergeModelConfig(existing, model, overwrite),
        // A fill-only pass (overwrite=false, i.e. live /v1/models) may add data
        // to a higher-authority model but must not relabel its provenance —
        // otherwise a models.dev-authoritative model that also appears in the
        // live list gets stamped "remote-discovered" and can flip to a "stale"
        // badge. `mergedSources` still records every contributing source.
        source: overwrite ? source : existing.source,
        freshness: overwrite
          ? sourceFreshness(source, input.remoteLastFetchedAt, now)
          : existing.freshness,
        mergedSources: mergeSources(existing.mergedSources, source),
        provider: (overwrite ? model.provider : existing.provider) ?? existing.provider,
      })
    }
  }

  // Layered authority: static is the base; models.dev wins model-level fields;
  // live /v1/models only fills gaps + adds new ids; user-curated is explicit.
  applyModels(input.catalogModels, "catalog-static", true)
  applyModels(input.modelsDevModels, "models-dev", true)
  applyModels(input.remoteModels, "remote-discovered", input.remoteOverridesCatalog ?? false)
  applyModels(input.userCuratedModels, "user-curated", true)

  return {
    providerId: input.providerId,
    // Defaults belong at the output boundary: applying them before merging
    // turns unknown capabilities into false/true and blocks remote metadata.
    models: Array.from(merged.values(), (model) => ({
      ...candidateToModelConfig(model),
      source: model.source,
      freshness: model.freshness,
      mergedSources: model.mergedSources,
      provider: model.provider,
      knownFields: Object.entries(model)
        .filter(
          ([key, value]) =>
            value !== undefined && !["source", "freshness", "mergedSources"].includes(key)
        )
        .map(([key]) => key),
    })),
    remoteLastFetchedAt: input.remoteLastFetchedAt,
  }
}

export function buildBuiltInProviderModelDiscoverySnapshot(input: {
  providerId: string
  catalogModels?: ProviderModelCandidate[]
  modelsDevModels?: ProviderModelCandidate[]
  settings?: DiscoveredModelStateLike
}): ProviderModelDiscoverySnapshot {
  return buildProviderModelDiscoverySnapshot({
    providerId: input.providerId,
    catalogModels: input.catalogModels,
    modelsDevModels: input.modelsDevModels,
    remoteModels: getRemoteDiscoveredModels(input.settings),
    remoteLastFetchedAt: input.settings?.discoveredModelsLastFetched,
  })
}

export function buildCustomProviderModelDiscoverySnapshot(input: {
  providerId: string
  provider?: CustomProviderModelStateLike
}): ProviderModelDiscoverySnapshot {
  return buildProviderModelDiscoverySnapshot({
    providerId: input.providerId,
    remoteModels: getRemoteDiscoveredModels(input.provider),
    remoteLastFetchedAt: input.provider?.discoveredModelsLastFetched,
    userCuratedModels: getUserCuratedModels(input.provider),
  })
}

/**
 * Ids of models that answer no chat request, by the names their vendors give
 * them. A `/models` listing mixes them in and seldom says what a model is for,
 * so without this a chat could run on a speech or image model.
 */
const EMBEDDING_MODEL_IDS = [
  /embed/i,
  /(^|[/:_-])(bge|gte|all-minilm|multilingual-e5|e5-(small|base|large|mistral))([-_:.]|$)/i,
]
const RERANK_MODEL_ID = /rerank/i
const NON_CHAT_MODEL_IDS = [
  ...EMBEDDING_MODEL_IDS,
  RERANK_MODEL_ID,
  /(^|[/:_-])whisper([-_:.]|$)/i,
  /(^|[/:_-])tts([-_:.]|\d|$)/i,
  /transcribe/i,
  /moderation/i,
  /realtime/i,
  /(^|[/:])(dall-e|gpt-image|chatgpt-image|imagen|veo|sora)([-_:.\d]|$)/i,
  /(^|[/:])(stable-diffusion|flux)([-_:.\d]|$)/i,
  /(^|[/:])(babbage-002|davinci-002|gpt-3\.5-turbo-instruct(-\d+)?)$/i,
]

/** Whether an id can name a chat model. Unknown names count as one. */
export function isChatModelId(modelId: string): boolean {
  return !NON_CHAT_MODEL_IDS.some((pattern) => pattern.test(modelId))
}

/** Whether an id is one of the names embedding models go by. */
export function isEmbeddingModelId(modelId: string): boolean {
  return (
    !RERANK_MODEL_ID.test(modelId) && EMBEDDING_MODEL_IDS.some((pattern) => pattern.test(modelId))
  )
}

export async function discoverOpenRouterModels(apiKey?: string): Promise<ProviderModelCandidate[]> {
  const models = await listOpenRouterModels(apiKey)
  return models.map((model) => {
    const { architecture, supported_parameters: parameters } = model
    // `modality` is the older form, "text+image->text".
    const [legacyInput, legacyOutput] = architecture?.modality?.split("->") ?? []
    const input = architecture?.input_modalities ?? legacyInput?.split("+")
    const output = architecture?.output_modalities ?? legacyOutput?.split("+")
    return {
      id: model.id,
      name: model.name || model.id,
      provider: model.id.split("/")[0],
      contextLength: model.context_length,
      maxOutputTokens:
        model.top_provider?.max_completion_tokens ?? model.per_request_limits?.completion_tokens,
      supportsTools: parameters?.includes("tools"),
      supportsReasoning: parameters?.includes("reasoning"),
      supportsStructuredOutput: parameters?.includes("structured_outputs"),
      supportsVision: input?.includes("image"),
      supportsAudio: input?.includes("audio"),
      supportsVideo: input?.includes("video"),
      supportsImageGeneration: output?.includes("image"),
      pricing: parseModelPricing(model),
    }
  })
}

export async function discoverCLIProxyAPIModels(input: {
  apiKey: string
  baseURL?: string
}): Promise<ProviderModelCandidate[]> {
  const models = await fetchCLIProxyAPIModels(input.apiKey, input.baseURL)
  return models.map((model) => ({
    id: model.id,
    name: model.name || model.id,
    provider: model.provider,
    contextLength: model.contextLength,
  }))
}

export async function discoverLocalProviderModels(
  providerId: LocalProviderName,
  baseURL?: string,
  auth?: { apiKey?: string; customHeaders?: Record<string, string> }
): Promise<ProviderModelCandidate[]> {
  // The listing must authenticate exactly like the connection test that
  // preceded it; an engine behind a key or a header-auth proxy answers 401
  // to a bare request.
  const service = createLocalProviderService(providerId, {
    baseUrl: baseURL,
    apiKey: auth?.apiKey,
    customHeaders: auth?.customHeaders,
  })
  return (await service.listModels()).map(localModelCandidate)
}

/**
 * A model an engine lists. The engine names it and says little else. An
 * embedding model stays in the list, marked, so that no chat offers it.
 */
export function localModelCandidate(model: LocalModelInfo): ProviderModelCandidate {
  return {
    id: model.id,
    name: model.id,
    provider: model.owned_by,
    contextLength: model.context_length,
    ...(isChatModelId(model.id) ? {} : { supportsEmbedding: true }),
  }
}

/**
 * Asks `<base URL>/models`, with the headers a chat sends. The connection test
 * and the chat take the base URL as given, so listing must not add a `/v1` to
 * it: a gateway under another path would pass the test and list nothing.
 */
export async function discoverOpenAICompatibleModels(input: {
  baseURL: string
  apiKey?: string
  /** Static transport headers; they win over the key-derived one, as in a chat. */
  customHeaders?: Record<string, string>
  signal?: AbortSignal
}): Promise<ProviderModelCandidate[]> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : {}),
    ...input.customHeaders,
  }

  const response = await proxyFetch(`${input.baseURL.trim().replace(/\/+$/, "")}/models`, {
    method: "GET",
    headers,
    ...(input.signal ? { signal: input.signal } : {}),
  })

  if (!response.ok) {
    // HTTP/2 answers carry no status text.
    throw new Error(`Failed to fetch models: ${response.status} ${response.statusText}`.trimEnd())
  }

  return parseProviderModelsWire(await response.json())
}

function wireRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Read shared OpenAI/Anthropic model metadata without inventing capabilities. */
export function parseProviderModelWire(value: unknown): ProviderModelCandidate {
  if (!wireRecord(value) || typeof value.id !== "string" || !value.id.trim()) {
    throw new Error("Provider returned an invalid model identifier")
  }
  const model: ProviderModelCandidate = { id: value.id }
  const text = (key: string): string | undefined => {
    const field = value[key]
    if (field === undefined || field === null) return undefined
    if (typeof field !== "string") throw new Error(`Provider returned invalid model ${key}`)
    return field || undefined
  }
  const number = (key: string): number | undefined => {
    const field = value[key]
    if (field === undefined || field === null) return undefined
    if (typeof field !== "number" || !Number.isSafeInteger(field) || field < 0) {
      throw new Error(`Provider returned invalid model ${key}`)
    }
    return field
  }
  model.name = text("display_name") ?? text("name")
  model.provider = text("owned_by")
  model.maxInputTokens =
    number("max_input_tokens") ?? number("input_token_limit") ?? number("inputTokenLimit")
  model.contextLength = number("context_length") ?? model.maxInputTokens
  model.maxOutputTokens =
    number("max_output_tokens") ??
    number("output_token_limit") ??
    number("outputTokenLimit") ??
    number("max_tokens")
  const capabilityFields: Record<
    | "supportsTools"
    | "supportsVision"
    | "supportsAudio"
    | "supportsVideo"
    | "supportsStreaming"
    | "supportsReasoning"
    | "supportsImageGeneration"
    | "supportsEmbedding"
    | "supportsStructuredOutput",
    readonly [string, string, string?]
  > = {
    supportsTools: ["supports_tools", "tool_use"],
    supportsVision: ["supports_vision", "image_input", "supports_image_in"],
    supportsAudio: ["supports_audio", "audio_input"],
    supportsVideo: ["supports_video", "video_input", "supports_video_in"],
    supportsStreaming: ["supports_streaming", "streaming"],
    supportsReasoning: ["supports_reasoning", "thinking"],
    supportsImageGeneration: ["supports_image_generation", "image_generation"],
    supportsEmbedding: ["supports_embedding", "embedding"],
    supportsStructuredOutput: ["supports_structured_output", "structured_outputs"],
  }
  const looseBooleanAliases: Partial<Record<keyof typeof capabilityFields, string>> = {
    supportsVision: "multimodal",
    supportsStreaming: "is_stream",
  }
  for (const [key, [field, capability, alias]] of Object.entries(capabilityFields)) {
    const nested = wireRecord(value.capabilities) ? value.capabilities[capability] : undefined
    let flag =
      value[field] ??
      (alias ? value[alias] : undefined) ??
      (wireRecord(nested) ? nested.supported : undefined)
    if (flag === undefined || flag === null) {
      const looseAlias = looseBooleanAliases[key as keyof typeof capabilityFields]
      if (looseAlias && typeof value[looseAlias] === "boolean") {
        flag = value[looseAlias]
      }
    }
    if (flag === undefined || flag === null) continue
    if (typeof flag !== "boolean") throw new Error(`Provider returned invalid model ${field}`)
    model[key as keyof typeof capabilityFields] = flag
  }
  const rawEndpoints = value.supported_endpoints ?? value.supportedEndpoints
  if (rawEndpoints !== undefined && rawEndpoints !== null) {
    if (!Array.isArray(rawEndpoints)) {
      throw new Error("Provider returned invalid model supported_endpoints")
    }
    const endpoints = rawEndpoints
      .map((entry) => {
        if (typeof entry !== "string") {
          throw new Error("Provider returned invalid model supported_endpoints")
        }
        return entry.trim()
      })
      .filter(Boolean)
    if (endpoints.length > 0) {
      model.supportedEndpoints = endpoints
      if (endpoints.some((ep) => /\/(?:systemone|decisions)$/i.test(ep.replace(/\/+$/, "")))) {
        model.supportsDecisions = true
      }
    }
  }
  return model
}

export function parseProviderModelsWire(value: unknown): ProviderModelCandidate[] {
  if (!wireRecord(value) || !Array.isArray(value.data)) {
    throw new Error("Provider returned an invalid models list")
  }
  return value.data.map(parseProviderModelWire)
}
