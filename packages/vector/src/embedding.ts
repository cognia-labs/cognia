/**
 * Embedding Service - unified provider adapter for vector and RAG chains.
 */

import {
  generateEmbedding as generateAiEmbedding,
  generateEmbeddings as generateAiEmbeddings,
  cosineSimilarity as cosineSimilarityAi,
} from "@cognia/provider-embedding/embedding"
import {
  RAG_EMBEDDING_PROVIDERS,
  getEmbeddingProviderDescriptor,
  embeddingProviderRequiresApiKey as catalogRequiresApiKey,
  type RagEmbeddingProvider,
} from "@cognia/provider-embedding/embedding-catalog"
import type {
  BedrockConnectionSettings,
  ProviderName,
  UserProviderSettings,
} from "@cognia/provider-types"
import {
  getBuiltInProviderDefaultBaseURL,
  getBuiltInProviderSettingsBaseURL,
} from "@cognia/provider-types/built-in-provider-catalog"
import { pooledCredential } from "@cognia/provider-types/provider-secrets"
import { getVectorRuntimeAdapters } from "./runtime-adapters"
import type { TransformersErrorCode } from "@cognia/transformers-runtime"

/**
 * Selectable embedding provider for the vector / RAG path. Aliases the
 * canonical catalog union so the adapter, the Twin types, and the settings
 * store all reference ONE list (previously redeclared and drifting).
 */
export type EmbeddingProvider = RagEmbeddingProvider

export interface EmbeddingModelConfig {
  provider: EmbeddingProvider
  model: string
  abortSignal?: AbortSignal
  purpose?: "document" | "query"
  dimensions?: number
  /** Base URL for local engines (ollama/lmstudio/…) and proxy overrides. */
  baseURL?: string
  /** Extra request headers the endpoint asks for. */
  headers?: Record<string, string>
  bedrock?: BedrockConnectionSettings
}

export const DEFAULT_EMBEDDING_MODELS = Object.fromEntries(
  RAG_EMBEDDING_PROVIDERS.map((id) => {
    const descriptor = getEmbeddingProviderDescriptor(id)
    return [
      id,
      { provider: id, model: descriptor.defaultModel, dimensions: descriptor.defaultDimensions },
    ]
  })
) as Record<EmbeddingProvider, EmbeddingModelConfig>

export interface EmbeddingResult {
  embedding: number[]
  model: string
  provider: EmbeddingProvider
  usage?: { tokens: number }
}

export interface BatchEmbeddingResult {
  embeddings: number[][]
  model: string
  provider: EmbeddingProvider
  usage?: { tokens: number }
}

export const TRANSFORMERS_RUNTIME_ERROR_CODE: TransformersErrorCode = "runtime_unavailable"
export const TRANSFORMERS_RUNTIME_ERROR_MESSAGE =
  "Transformers.js embeddings require a browser runtime with Web Workers. Use a cloud embedding provider or run this flow in the browser."

// Maps an embedding provider to the chat-provider row it shares its connection
// with. voyage and transformersjs have none.
const PROVIDER_MAP: Partial<Record<EmbeddingProvider, ProviderName>> = {
  openai: "openai",
  google: "google",
  cohere: "cohere",
  mistral: "mistral",
  ollama: "ollama",
  lmstudio: "lmstudio",
  llamacpp: "llamacpp",
  vllm: "vllm",
  localai: "localai",
  jan: "jan",
  "amazon-bedrock": "bedrock",
}

export class EmbeddingProviderRuntimeError extends Error {
  readonly code: TransformersErrorCode

  constructor(message: string, code: TransformersErrorCode = TRANSFORMERS_RUNTIME_ERROR_CODE) {
    super(message)
    this.name = "EmbeddingProviderRuntimeError"
    this.code = code
  }
}

export function embeddingProviderRequiresApiKey(provider: EmbeddingProvider): boolean {
  return catalogRequiresApiKey(provider)
}

type EmbeddingRow = Pick<
  UserProviderSettings,
  "apiKey" | "apiKeys" | "currentKeyIndex" | "baseURL" | "customHeaders" | "bedrock"
>

/**
 * The connection an embedding provider shares with its chat-provider row. The
 * key always comes with the address and headers it belongs to, so a relay's key
 * never reaches the vendor. An unset address stays unset, and the catalog's
 * chat address counts as one: the embedding SDKs know their own, which is not
 * always the same (Cohere).
 */
export function embeddingConnection(
  provider: EmbeddingProvider,
  rows: Record<string, Partial<EmbeddingRow> | undefined>
): { apiKey: string } & Pick<EmbeddingModelConfig, "baseURL" | "headers" | "bedrock"> {
  const rowId = PROVIDER_MAP[provider]
  const row = rowId ? rows[rowId] : undefined
  const bedrock = provider === "amazon-bedrock" ? row?.bedrock : undefined
  return {
    apiKey:
      (bedrock?.authMode === "api-key" && bedrock.apiKey) ||
      row?.apiKey?.trim() ||
      pooledCredential(row) ||
      "",
    baseURL: ownAddress(rowId, row?.baseURL),
    headers: row?.customHeaders,
    bedrock,
  }
}

/** The address the user gave a row, or nothing when it is the one the catalog ships. */
function ownAddress(rowId: ProviderName | undefined, stored: string | undefined) {
  const address = stored?.trim()
  if (!rowId || !address) return undefined
  const bare = (url: string | undefined) => url?.replace(/\/+$/, "")
  const shipped = [
    getBuiltInProviderDefaultBaseURL(rowId),
    getBuiltInProviderSettingsBaseURL(rowId),
  ].map(bare)
  return shipped.includes(bare(address)) ? undefined : address
}

export function isTransformersRuntimeAvailable(): boolean {
  return typeof window !== "undefined" && typeof Worker !== "undefined"
}

export function assertEmbeddingProviderRuntimeAvailable(provider: EmbeddingProvider): void {
  if (provider === "transformersjs" && !isTransformersRuntimeAvailable()) {
    throw new EmbeddingProviderRuntimeError(TRANSFORMERS_RUNTIME_ERROR_MESSAGE)
  }
}

export function isTransformersRuntimeUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false
  }

  const maybeCode = "code" in error ? String((error as { code?: unknown }).code || "") : ""
  const maybeMessage =
    "message" in error ? String((error as { message?: unknown }).message || "") : String(error)

  return (
    maybeCode === TRANSFORMERS_RUNTIME_ERROR_CODE ||
    maybeMessage.includes(TRANSFORMERS_RUNTIME_ERROR_MESSAGE)
  )
}

function assertEmbeddingExecutionInput(config: EmbeddingModelConfig, apiKey: string): void {
  config.abortSignal?.throwIfAborted()
  assertEmbeddingProviderRuntimeAvailable(config.provider)

  if (embeddingProviderRequiresApiKey(config.provider) && !apiKey) {
    throw new Error(`Embedding provider ${config.provider} requires an API key`)
  }
}

async function sdkEmbeddingConfig(config: EmbeddingModelConfig, apiKey: string) {
  return {
    provider: config.provider,
    model: config.model,
    apiKey,
    dimensions: config.dimensions,
    baseURL: config.baseURL,
    headers: config.headers,
    bedrock: config.bedrock,
    abortSignal: config.abortSignal,
    providerOptions:
      config.provider === "cohere"
        ? {
            cohere: {
              inputType:
                config.purpose === "document"
                  ? ("search_document" as const)
                  : ("search_query" as const),
            },
          }
        : undefined,
    bedrockModel:
      config.provider === "amazon-bedrock" && config.bedrock?.authMode === "default-chain"
        ? await getVectorRuntimeAdapters().createBedrockEmbeddingModel({
            modelId: config.model,
            bedrock: config.bedrock,
          })
        : undefined,
  }
}

/**
 * Generate embedding for a single text.
 */
export async function generateEmbedding(
  text: string,
  config: EmbeddingModelConfig,
  apiKey: string
): Promise<EmbeddingResult> {
  assertEmbeddingExecutionInput(config, apiKey)

  if (config.provider === "transformersjs") {
    const { getTransformersManager } = await import("@cognia/transformers-runtime")
    const manager = getTransformersManager()
    const result = await manager.generateEmbedding(text, config.model, {
      signal: config.abortSignal,
    })
    if (config.dimensions !== undefined && result.embedding.length !== config.dimensions) {
      throw new Error(`Local embedding dimensions do not match the requested ${config.dimensions}`)
    }
    return {
      embedding: result.embedding,
      model: config.model,
      provider: config.provider,
    }
  }

  const result = await generateAiEmbedding(text, await sdkEmbeddingConfig(config, apiKey))

  return {
    embedding: result.embedding,
    model: config.model,
    provider: config.provider,
    ...(result.usage ? { usage: result.usage } : {}),
  }
}

/**
 * Generate embeddings for multiple texts.
 */
export async function generateEmbeddings(
  texts: string[],
  config: EmbeddingModelConfig,
  apiKey: string
): Promise<BatchEmbeddingResult> {
  assertEmbeddingExecutionInput(config, apiKey)

  if (config.provider === "transformersjs") {
    const { getTransformersManager } = await import("@cognia/transformers-runtime")
    const manager = getTransformersManager()
    const result = await manager.generateEmbeddings(texts, config.model, {
      signal: config.abortSignal,
    })
    if (
      config.dimensions !== undefined &&
      result.embeddings.some((row) => row.length !== config.dimensions)
    ) {
      throw new Error(`Local embedding dimensions do not match the requested ${config.dimensions}`)
    }
    return {
      embeddings: result.embeddings,
      model: config.model,
      provider: config.provider,
    }
  }

  const result = await generateAiEmbeddings(texts, await sdkEmbeddingConfig(config, apiKey))

  return {
    embeddings: result.embeddings,
    model: config.model,
    provider: config.provider,
    ...(result.usage ? { usage: result.usage } : {}),
  }
}

/**
 * Calculate cosine similarity between two embeddings.
 */
export function calculateSimilarity(a: number[], b: number[]): number {
  return cosineSimilarityAi(a, b)
}

/**
 * Normalize text for embedding (clean whitespace, etc.).
 */
export function normalizeTextForEmbedding(text: string): string {
  return text.replace(/\s+/g, " ").replace(/\n+/g, " ").trim()
}
