import { captureDatabaseScope } from "@/lib/db/schema"
import { getTwinSource, deleteTwinSource } from "@/lib/db/twin-sources"
import { listTwinChunksBySource, listTwinChunksByTwin } from "@/lib/db/twin-chunks"
import { getTwin, deleteTwin, resetTwinEmbeddingIndex, type DeleteTwinResult } from "@/lib/db/twins"
import { cancelJob, listActiveJobsByTwin } from "@/lib/db/twin-jobs"
import { syncTwinCronToScheduler } from "@/lib/twin/cron/cron-bridge"
import { buildRetrievalRuntime } from "@/lib/retrieval/runtime"
import { vectorCollectionName } from "@/lib/twin/ingest/persist"
import type { IVectorStore } from "@cognia/vector/store"
import { loadPort } from "@/lib/modules/ports"
import { enqueueIngestJob } from "@/lib/twin/ingest/enqueue"
import type { RagEmbeddingProvider } from "@cognia/provider-embedding/embedding-catalog"

export type TwinLifecycleStage =
  "scheduler" | "runtime-adapter" | "vector-store" | "memory" | "database"

export type TwinLifecycleResult<T> =
  | { ok: true; removed: boolean; value?: T }
  | { ok: false; removed: false; stage: TwinLifecycleStage; error: string }

interface TwinLifecycleDeps {
  /** The retrieval runtime: its cleanup store reaches vectors without embedding keys. */
  getRetrieval: () => ReturnType<typeof buildRetrievalRuntime>
  getSource: typeof getTwinSource
  listSourceChunks: typeof listTwinChunksBySource
  deleteSourceRows: typeof deleteTwinSource
  getTwin: typeof getTwin
  listTwinChunks: typeof listTwinChunksByTwin
  listActiveJobs: typeof listActiveJobsByTwin
  cancelJob: typeof cancelJob
  syncCron: typeof syncTwinCronToScheduler
  invalidateMemories: (twinId: string) => Promise<number>
  deleteTwinRows: typeof deleteTwin
  resetIndexRows: typeof resetTwinEmbeddingIndex
  enqueueIngest: typeof enqueueIngestJob
}

const defaultDeps: TwinLifecycleDeps = {
  getRetrieval: () => buildRetrievalRuntime(),
  getSource: getTwinSource,
  listSourceChunks: listTwinChunksBySource,
  deleteSourceRows: deleteTwinSource,
  getTwin,
  listTwinChunks: listTwinChunksByTwin,
  listActiveJobs: listActiveJobsByTwin,
  cancelJob,
  syncCron: syncTwinCronToScheduler,
  // The memory module retires the twin's namespace; without it there is none.
  invalidateMemories: async (twinId) => {
    const scope = captureDatabaseScope()
    const memory = await loadPort("memory-namespaces")
    scope.assertActive()
    return memory?.invalidateTwinNamespace(twinId) ?? 0
  },
  deleteTwinRows: deleteTwin,
  resetIndexRows: resetTwinEmbeddingIndex,
  enqueueIngest: enqueueIngestJob,
}

/**
 * The store to retire vectors from, when one is configured. Local deletion is
 * authoritative (as for knowledge bases): with no store configured — a
 * keyword-only twin, or a backend the user removed — the rows go and any old
 * vectors stay in a store nothing reaches any more.
 */
async function resolveStore(
  deps: TwinLifecycleDeps
): Promise<TwinLifecycleResult<IVectorStore | undefined>> {
  try {
    const runtime = await deps.getRetrieval()
    return { ok: true, removed: false, value: runtime.cleanupStore }
  } catch (error) {
    return {
      ok: false,
      removed: false,
      stage: "runtime-adapter",
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export async function removeTwinSource(
  sourceId: string,
  deps: TwinLifecycleDeps = defaultDeps
): Promise<TwinLifecycleResult<void>> {
  const source = await deps.getSource(sourceId)
  if (!source) return { ok: true, removed: false }
  const chunks = await deps.listSourceChunks(sourceId)
  const storeResult = chunks.length > 0 ? await resolveStore(deps) : undefined
  if (storeResult && !storeResult.ok) return storeResult
  if (storeResult?.value) {
    const byCollection = new Map<string, string[]>()
    for (const chunk of chunks) {
      const ids = byCollection.get(chunk.vectorCollection) ?? []
      ids.push(chunk.vectorDocId)
      byCollection.set(chunk.vectorCollection, ids)
    }
    try {
      for (const [collection, ids] of byCollection) {
        await storeResult.value.deleteDocuments(collection, ids)
      }
    } catch (error) {
      return {
        ok: false,
        removed: false,
        stage: "vector-store",
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
  try {
    await deps.deleteSourceRows(sourceId)
    return { ok: true, removed: true }
  } catch (error) {
    return {
      ok: false,
      removed: false,
      stage: "database",
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export async function removeTwin(
  twinId: string,
  deps: TwinLifecycleDeps = defaultDeps
): Promise<TwinLifecycleResult<DeleteTwinResult>> {
  const scope = captureDatabaseScope()
  let stage: TwinLifecycleStage = "database"
  try {
    if (!(await deps.getTwin(twinId))) return { ok: true, removed: false }
    scope.assertActive()
    stage = "scheduler"
    const activeJobs = await deps.listActiveJobs(twinId)
    scope.assertActive()
    await Promise.all(activeJobs.map((job) => deps.cancelJob(job.id, "twin deleted")))
    scope.assertActive()
    await deps.syncCron(twinId, undefined)
    scope.assertActive()

    stage = "database"
    const chunks = await deps.listTwinChunks(twinId)
    scope.assertActive()
    const storeResult = await resolveStore(deps)
    if (!storeResult.ok) return storeResult
    stage = "vector-store"
    if (storeResult.value) {
      const collections = new Set(chunks.map((chunk) => chunk.vectorCollection))
      collections.add(vectorCollectionName(twinId))
      for (const collection of collections) {
        scope.assertActive()
        await storeResult.value.deleteCollection(collection)
      }
    }

    stage = "memory"
    scope.assertActive()
    await deps.invalidateMemories(twinId)
    stage = "database"
    scope.assertActive()
    const value = await deps.deleteTwinRows(twinId, { skipExternalCleanup: true })
    return { ok: true, removed: true, value }
  } catch (error) {
    return {
      ok: false,
      removed: false,
      stage,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export type TwinRebuildStage = "runtime-adapter" | "scheduler" | "vector-store" | "database"

export interface RebuildTwinIndexValue {
  /** The queued re-ingest job; absent when the twin has no live sources. */
  jobId?: string
  sourceIds: string[]
  droppedCollections: string[]
  cancelledJobIds: string[]
  chunksRemoved: number
  /** The embedding the rebuild will index with; absent for a keyword-only rebuild. */
  embedding?: { provider: RagEmbeddingProvider; model: string }
}

export type RebuildTwinIndexResult =
  | { ok: true; rebuilt: boolean; value?: RebuildTwinIndexValue }
  | { ok: false; rebuilt: false; stage: TwinRebuildStage; error: string }

function rebuildFailure(stage: TwinRebuildStage, error: unknown): RebuildTwinIndexResult {
  return {
    ok: false,
    rebuilt: false,
    stage,
    error: error instanceof Error ? error.message : String(error),
  }
}

/**
 * Rebuild a twin's index from its sources under the CURRENT retrieval
 * settings: keyword rows always, vectors when an embedding is configured.
 * A retrieval profile change runs it for every twin (`./retrieval-domain.ts`).
 * Mirrors the knowledge-base rebuild, adapted to the twin's single fixed
 * collection name:
 *
 *   1. Pre-flight — read the retrieval runtime. Nothing is destroyed when it
 *      cannot be read.
 *   2. Stop queued / running / paused ingest jobs so none writes into the
 *      index being torn down. Distill jobs are left alone.
 *   3. Drop every vector collection the twin's chunks point at (plus the
 *      default `cognia_twin_{id}`), so a model with another dimension can
 *      recreate it. Skipped when no store is configured: those vectors are
 *      unreachable either way.
 *   4. `resetTwinEmbeddingIndex` — delete chunk rows, reset live sources to
 *      `pending`, drop cached style-sample vectors, clear `embeddingIndex`.
 *   5. Queue one ingest job over those sources. The worker indexes them and,
 *      with an embedding, records the new `embeddingIndex`.
 *
 * Between step 3 and the end of step 5 the twin has no index; retrieval
 * degrades to "no twin RAG" exactly as it does for an empty twin.
 */
export async function rebuildTwinIndex(
  twinId: string,
  deps: TwinLifecycleDeps = defaultDeps
): Promise<RebuildTwinIndexResult> {
  if (!(await deps.getTwin(twinId))) return { ok: true, rebuilt: false }

  let store: IVectorStore | undefined
  let embedding: RebuildTwinIndexValue["embedding"]
  try {
    const runtime = await deps.getRetrieval()
    store = runtime.cleanupStore
    if (runtime.vector)
      embedding = {
        provider: runtime.vector.embedding.provider,
        model: runtime.vector.embedding.model,
      }
  } catch (error) {
    return rebuildFailure("runtime-adapter", error)
  }

  const cancelledJobIds: string[] = []
  try {
    const active = await deps.listActiveJobs(twinId)
    for (const job of active) {
      if (job.kind !== "ingest") continue
      await deps.cancelJob(job.id, "twin index rebuild")
      cancelledJobIds.push(job.id)
    }
  } catch (error) {
    return rebuildFailure("scheduler", error)
  }

  const collections = new Set<string>([vectorCollectionName(twinId)])
  try {
    for (const chunk of await deps.listTwinChunks(twinId)) collections.add(chunk.vectorCollection)
    if (store) for (const collection of collections) await store.deleteCollection(collection)
  } catch (error) {
    return rebuildFailure("vector-store", error)
  }

  let reset: Awaited<ReturnType<typeof resetTwinEmbeddingIndex>>
  try {
    reset = await deps.resetIndexRows(twinId)
  } catch (error) {
    return rebuildFailure("database", error)
  }

  let jobId: string | undefined
  if (reset.sourceIds.length > 0) {
    try {
      jobId = (await deps.enqueueIngest({ twinId, sourceIds: reset.sourceIds })).id
    } catch (error) {
      return rebuildFailure("database", error)
    }
  }

  return {
    ok: true,
    rebuilt: true,
    value: {
      ...(jobId ? { jobId } : {}),
      sourceIds: reset.sourceIds,
      droppedCollections: store ? [...collections] : [],
      cancelledJobIds,
      chunksRemoved: reset.chunks,
      ...(embedding ? { embedding } : {}),
    },
  }
}
