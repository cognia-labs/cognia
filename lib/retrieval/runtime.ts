/**
 * The retrieval runtime (ADR-0115 §12.4): the adapters every retrieval domain
 * and its ingest share, built from the retrieval settings alone. It replaces
 * the Twin runtime builder in retrieval and never looks at the Twin worker
 * switch, which only gates Twin distillation.
 *
 * Keyword retrieval needs nothing from here. The vector leg needs a ready
 * embedding model and a complete vector backend; without them `vector` is
 * absent and `vectorUnavailable` says why, and every domain keeps indexing
 * and searching by keyword. The reranker and the query expansion come from
 * the models picked on the retrieval page, each with a key-free fallback.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import { createVectorStore, type IVectorStore } from "@cognia/vector/store"
import type { TwinRuntimeDepsForBuild } from "@/types/modules/ports/retrieval-runtime"
import type { RetrievalSettings } from "@/types/retrieval/settings"
import { isRetrievalEmbeddingReady } from "./embedding-readiness"
import { createLlmRerankScorer, lexicalRerankScorer } from "./rerank"
import { getRetrievalSettings } from "./settings-store"
import { deriveRetrievalVectorStoreConfig } from "./vector-store-config"

/** The vector leg's adapters, in the shape the send resolver and the domains take. */
export type RetrievalVectorDeps = TwinRuntimeDepsForBuild

export type RetrievalVectorUnavailableReason =
  /** No embedding model with its key / base URL: keyword only. */
  | "embedding-not-configured"
  /** The chosen vector backend lacks its URL, index or address. */
  | "incomplete-storage"
  /** Building the store client threw. */
  | "adapter-unavailable"

export interface RetrievalRuntime {
  settings: RetrievalSettings
  /** Present when vectors can be written and searched. */
  vector?: RetrievalVectorDeps
  /** Why `vector` is absent. */
  vectorUnavailable?: { reason: RetrievalVectorUnavailableReason; error?: string }
  /**
   * The configured store reached without embedding credentials, for deleting
   * vectors a corpus no longer needs. Absent while the backend is incomplete.
   */
  cleanupStore?: IVectorStore
  /** The rerank pass, when enabled. Also carried on `vector`. */
  reranker?: RetrievalVectorDeps["reranker"]
}

export interface BuildRetrievalRuntimeInput {
  /** Settings already read this turn; read from the row when omitted. */
  settings?: RetrievalSettings
  /** App settings for the picked models' providers; read when omitted. */
  appSettings?: AppSettings | null
}

export async function buildRetrievalRuntime(
  input: BuildRetrievalRuntimeInput = {}
): Promise<RetrievalRuntime> {
  const settings = input.settings ?? (await getRetrievalSettings())
  const appSettings = input.appSettings !== undefined ? input.appSettings : await readAppSettings()
  const reranker = await buildReranker(settings, appSettings)
  const cleanupStore = buildCleanupStore(settings)
  const runtime: RetrievalRuntime = {
    settings,
    ...(cleanupStore ? { cleanupStore } : {}),
    ...(reranker ? { reranker } : {}),
  }

  if (!isRetrievalEmbeddingReady(settings.embedding)) {
    return { ...runtime, vectorUnavailable: { reason: "embedding-not-configured" } }
  }
  const storeConfig = deriveRetrievalVectorStoreConfig(settings)
  if (!storeConfig) return { ...runtime, vectorUnavailable: { reason: "incomplete-storage" } }
  let store: IVectorStore
  try {
    store = createVectorStore(storeConfig)
  } catch (error) {
    return {
      ...runtime,
      vectorUnavailable: {
        reason: "adapter-unavailable",
        error: error instanceof Error ? error.message : String(error),
      },
    }
  }
  const expansion = await buildExpansion(settings, appSettings)
  return {
    ...runtime,
    vector: {
      store,
      embedding: settings.embedding,
      vectorBackend: settings.storage.vectorBackend,
      ...(reranker ? { reranker } : {}),
      ...(expansion ? { expansion } : {}),
    },
  }
}

/**
 * The vector adapters a turn injects, or `undefined` while the vector leg is
 * not configured (or the settings cannot be read). Never throws.
 */
export async function tryBuildRetrievalVectorDeps(): Promise<RetrievalVectorDeps | undefined> {
  try {
    return (await buildRetrievalRuntime()).vector
  } catch {
    return undefined
  }
}

/**
 * The rerank pass the retrieval settings turn on, for a domain that ranks its
 * own hits and reranks them itself (memory, D34): `undefined` while reranking
 * is off or the settings cannot be read. Never throws.
 */
export async function tryBuildRetrievalReranker(): Promise<RetrievalVectorDeps["reranker"]> {
  try {
    return await buildReranker(await getRetrievalSettings(), await readAppSettings())
  } catch {
    return undefined
  }
}

async function readAppSettings(): Promise<AppSettings | null> {
  try {
    const { getSettings } = await import("@/lib/db/settings")
    return (await getSettings()) ?? null
  } catch {
    return null
  }
}

function buildCleanupStore(settings: RetrievalSettings): IVectorStore | undefined {
  const config = deriveRetrievalVectorStoreConfig(settings, { requireEmbeddingCredentials: false })
  if (!config) return undefined
  try {
    return createVectorStore(config)
  } catch {
    return undefined
  }
}

/**
 * The rerank pass, or `undefined` when reranking is off. A picked model
 * scores the whole pool in one call; without one (or when its provider cannot
 * be resolved) the key-free lexical scorer runs instead of silently dropping
 * the pass the user turned on.
 */
async function buildReranker(
  settings: RetrievalSettings,
  appSettings: AppSettings | null
): Promise<RetrievalVectorDeps["reranker"]> {
  if (!settings.reranker.enabled) return undefined
  const choice = settings.reranker.model
  const llm = choice?.providerOverride?.trim()
    ? (await import("./models")).buildRetrievalRerankClient(choice, appSettings)
    : undefined
  if (!llm) return { model: "lexical", overFetch: 3, scorer: lexicalRerankScorer }
  return {
    model: settings.reranker.model?.model ?? llm.providerId,
    // A wider pool for the model to choose from; one batched call re-ranks it.
    overFetch: 5,
    // A network round-trip: allow more than the 1.5 s local default.
    timeoutMs: 8000,
    batchScorer: createLlmRerankScorer(llm.client),
  }
}

/**
 * The LLM expansion leg, or `undefined` when expansion is off or no model is
 * picked; heuristic synonym expansion still runs per domain without it.
 */
async function buildExpansion(
  settings: RetrievalSettings,
  appSettings: AppSettings | null
): Promise<RetrievalVectorDeps["expansion"]> {
  const qe = settings.queryExpansion
  if (!qe.enabled || !qe.model?.providerOverride?.trim()) return undefined
  const { buildRetrievalExpansionModel } = await import("./models")
  const built = buildRetrievalExpansionModel(qe.model, appSettings)
  if (!built) return undefined
  return { model: built.model, providerId: built.providerId, strategy: qe.strategy }
}
