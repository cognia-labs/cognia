/**
 * Best-effort builders for the memory runtime's vector/embedding dependencies.
 *
 * Reuse: the embedding + vector-store backend comes from the shared retrieval
 * settings (`tryBuildRetrievalVectorDeps`), giving every retrieval domain—memory
 * included—one embedding model and one vector backend (ADR-0115). The Dexie
 * candidate/procedural functions come from `lib/db/memories`.
 *
 * Privacy gate (applied once in `resolveMemoryBackend`): embeddings are only
 * used when the configured provider is local (`transformersjs`) OR the user has
 * explicitly opted into cloud embedding (`memory.allowCloudEmbedding`).
 * Otherwise the runtime degrades to BM25-only and personal facts never leave
 * the machine. `memory.hybridEnabled === false` is a user-facing override that
 * forces the same BM25-only degradation even when a compliant backend exists
 * (it also disables the write-path vector sink).
 */

import type { Memory, MemoryConfig } from "@cognia/plugin-contract/types/memory/memory"
import type { ApplyMemoryContextDeps, MemoryReranker } from "@cognia/memory/retrieve"
import { createProviderEmbeddingAdapter } from "./provider-embedding-adapter"
import {
  tryBuildRetrievalReranker,
  tryBuildRetrievalVectorDeps,
  type RetrievalVectorDeps,
} from "@/lib/retrieval/runtime"
import { rerank } from "@/lib/retrieval/rerank"
import {
  listActiveForReader,
  listActiveProcedural,
  listHistoricalForReader,
} from "@/lib/db/memories"
import { createBedrockSidecarEmbeddingModel } from "@/lib/ai/providers/sidecar-models"
import type { EmbeddingConfig } from "@cognia/provider-embedding/embedding"
import { hasCurrentVector } from "@cognia/memory/retrieve"
import { isLocalEmbeddingProvider } from "@cognia/rag"
import { generateSafeEmbedding } from "@/lib/retrieval/safe-embedding"
import { hasNoLeakingPii } from "@cognia/redact"
import { getDb } from "@/lib/db/schema"
import { preparePairedHistory, preparePersonalHistory } from "@/lib/execution/personal-visibility"
import {
  mergePersonalMarks,
  type PersonalMarkV1,
} from "@cognia/plugin-contract/types/execution/acting-identity"
import type { PersonalHistoryMessage } from "@cognia/plugin-contract/types/execution/personal-visibility"

/** Single global collection for memory vectors. */
export const MEMORY_VECTOR_COLLECTION = "cognia_memory"
const VECTOR_READ_BATCH_SIZE = 256

/** Filter existing derived facts against canonical provenance before reranking or recall. */
export async function filterPersonalMemories(
  memories: readonly Memory[],
  sessionId?: string,
  executionRunId?: string
): Promise<Memory[]> {
  return (await readPersonalMemories(memories, sessionId, executionRunId)).memories
}

/**
 * Filter memories for a Host-stamped paired audience (ADR-0243).
 *
 * `"owner"` keeps owner-attributed rows while withholding foreign-person marks;
 * `"member"` (and any unknown role) has no personal reader, so personal-marked
 * and unproven owner-legacy memories are withheld while unmarked shared/project
 * rows remain visible when their source messages are unmarked.
 */
export async function filterPairedMemories(
  memories: readonly Memory[],
  pairedReader: unknown
): Promise<Memory[]> {
  if (!memories.length) return []
  const db = getDb()
  const sources = await collectMemorySources(db, memories)
  if (getDb() !== db) throw new Error("Personal memory database changed")
  const history = await preparePairedHistory(sources.messages, pairedReader)
  if (getDb() !== db) throw new Error("Personal memory database changed")
  return readableMemories(memories, sources, history.withheldMessageIds)
}

/** What has to be readable before a memory may be shown, and which memory rests on what. */
interface MemorySources {
  /** Each source once, however many memories rest on it; `id` is its key. */
  messages: PersonalHistoryMessage[]
  keysByMemory: Map<string, string[]>
}

/**
 * The marks behind a set of memories. Many memories come from one conversation,
 * so every message and every session is read once per call, never per memory.
 */
async function collectMemorySources(
  db: ReturnType<typeof getDb>,
  memories: readonly Memory[]
): Promise<MemorySources> {
  const sources: MemorySources = { messages: [], keysByMemory: new Map() }
  const added = new Set<string>()
  const rest = (memory: Memory, key: string, messages: () => PersonalHistoryMessage[]) => {
    const keys = sources.keysByMemory.get(memory.id) ?? []
    keys.push(key)
    sources.keysByMemory.set(memory.id, keys)
    if (added.has(key)) return
    added.add(key)
    sources.messages.push(...messages().map((message) => ({ ...message, id: key })))
  }
  const assumed = (person: PersonalMarkV1["person"]): PersonalHistoryMessage[] => [
    {
      id: "",
      metadata: { personalMarks: [{ person, source: "memory-provenance", markedAt: 0 }] },
    },
  ]

  const byMessage = memories.filter((memory) => memory.sourceMessageId)
  const messageIds = [...new Set(byMessage.map((memory) => memory.sourceMessageId!))]
  const sessionIds = [
    ...new Set(
      memories.flatMap((memory) =>
        memory.sourceSessionId && !memory.sourceMessageId ? [memory.sourceSessionId] : []
      )
    ),
  ]
  const [messageRows, sessionRows] = await Promise.all([
    messageIds.length ? db.messages.bulkGet(messageIds) : [],
    sessionIds.length ? db.messages.where("sessionId").anyOf(sessionIds).toArray() : [],
  ])
  const messageById = new Map(messageIds.map((id, index) => [id, messageRows[index]]))
  const messagesBySession = new Map<string, typeof sessionRows>()
  for (const row of sessionRows) {
    const rows = messagesBySession.get(row.sessionId) ?? []
    rows.push(row)
    messagesBySession.set(row.sessionId, rows)
  }

  for (const memory of memories) {
    const stored = memory as Memory & {
      personalMarks?: PersonalMarkV1[]
      metadata?: { personalMarks?: PersonalMarkV1[] }
    }
    const explicit = mergePersonalMarks(stored.personalMarks, stored.metadata?.personalMarks)
    if (explicit.length)
      rest(memory, `memory:${memory.id}`, () => [{ id: "", metadata: { personalMarks: explicit } }])

    const { sourceMessageId, sourceSessionId } = memory
    const message = sourceMessageId ? messageById.get(sourceMessageId) : undefined
    const history =
      sourceSessionId && !sourceMessageId ? messagesBySession.get(sourceSessionId) : undefined
    if (message && (!sourceSessionId || message.sessionId === sourceSessionId)) {
      rest(memory, `message:${message.id}`, () => [message])
    } else if (history) {
      rest(memory, `session:${sourceSessionId}`, () => history)
    } else if (sourceSessionId || sourceMessageId) {
      // A lost explicit reference cannot prove whose the memory is: closed.
      rest(memory, "unavailable", () =>
        assumed({ kind: "service", ref: "unavailable-memory-provenance" })
      )
    } else if (!explicit.length) {
      // Old derived rows without provenance belong to this Host's owner.
      rest(memory, "owner", () => assumed({ kind: "local-person" }))
    }
  }
  return sources
}

function readableMemories(
  memories: readonly Memory[],
  sources: MemorySources,
  withheldKeys: readonly string[]
): Memory[] {
  const withheld = new Set(withheldKeys)
  return memories.filter(
    (memory) => !sources.keysByMemory.get(memory.id)?.some((key) => withheld.has(key))
  )
}

async function readPersonalMemories(
  memories: readonly Memory[],
  sessionId?: string,
  executionRunId?: string
): Promise<{ memories: Memory[]; marks: Map<string, PersonalMarkV1[]> }> {
  if (!memories.length) return { memories: [], marks: new Map() }
  const db = getDb()
  const sources = await collectMemorySources(db, memories)
  if (getDb() !== db) throw new Error("Personal memory database changed")
  const history = await preparePersonalHistory(sessionId, sources.messages, {
    executionRunId,
    commitMarks: false,
  })
  if (getDb() !== db) throw new Error("Personal memory database changed")
  const marksByKey = new Map<string, PersonalMarkV1[]>()
  for (const message of history.messages) {
    const metadata = message.metadata as { personalMarks?: PersonalMarkV1[] } | undefined
    marksByKey.set(
      message.id,
      mergePersonalMarks(marksByKey.get(message.id), metadata?.personalMarks)
    )
  }
  const readable = readableMemories(memories, sources, history.withheldMessageIds)
  return {
    memories: readable,
    marks: new Map(
      readable.map((memory) => [
        memory.id,
        mergePersonalMarks(
          ...(sources.keysByMemory.get(memory.id) ?? []).map((key) => marksByKey.get(key))
        ),
      ])
    ),
  }
}

/** App-side receipt hook; pure memory assembly keeps its existing contract. */
export interface PersonalMemoryContextDeps extends ApplyMemoryContextDeps {
  markInjectedMemories?: (ids: readonly string[]) => Promise<void>
}

/** Carry the consuming Host identity through each candidate source ahead of model reranking. */
export function withPersonalMemoryVisibility(
  deps: ApplyMemoryContextDeps,
  sessionId?: string,
  executionRunId?: string
): PersonalMemoryContextDeps {
  const db = getDb()
  const sourceMarks = new Map<string, PersonalMarkV1[]>()
  const visible = async (memories: Memory[]) => {
    if (getDb() !== db) throw new Error("Personal memory database changed")
    const result = await readPersonalMemories(memories, sessionId, executionRunId)
    for (const [id, marks] of result.marks)
      sourceMarks.set(id, mergePersonalMarks(sourceMarks.get(id), marks))
    return result.memories
  }
  const markInjectedMemories = async (ids: readonly string[]) => {
    if (!ids.length) return
    if (getDb() !== db) throw new Error("Personal memory database changed")
    const missingIds = [...new Set(ids.filter((id) => !sourceMarks.has(id)))]
    if (missingIds.length > 0) {
      const rows = (await db.memories.bulkGet(missingIds)).filter(
        (row): row is Memory => row !== undefined
      )
      if (rows.length > 0) await visible(rows)
    }
    const marks = ids.flatMap((id) => sourceMarks.get(id) ?? [])
    if (!marks.length) return
    const { addPersonalMarksToRun } = await import("@/lib/execution/personal-marks")
    await addPersonalMarksToRun({ sessionId, executionRunId }, mergePersonalMarks(marks))
  }
  return {
    ...deps,
    markInjectedMemories,
    loadCandidates: async (reader) => visible(await deps.loadCandidates(reader)),
    loadProcedural: async (reader) => visible(await deps.loadProcedural(reader)),
    ...(deps.rerank
      ? {
          rerank: async (query, candidates, options) => {
            if (candidates.length < 2) return null
            if (!candidates.every((candidate) => hasNoLeakingPii(candidate.text))) {
              return null
            }
            try {
              await markInjectedMemories(candidates.map((candidate) => candidate.id))
            } catch {
              return null
            }
            return deps.rerank!(query, candidates, options)
          },
        }
      : {}),
    ...(deps.loadHistoricalCandidates
      ? {
          loadHistoricalCandidates: async (
            reader: Parameters<NonNullable<ApplyMemoryContextDeps["loadHistoricalCandidates"]>>[0]
          ) => visible(await deps.loadHistoricalCandidates!(reader)),
        }
      : {}),
  }
}

/** The vector search path a turn already built (`tryBuildRetrievalVectorDeps`). */
type PrebuiltVectorDeps = RetrievalVectorDeps

interface MemoryBackend {
  store: PrebuiltVectorDeps["store"]
  embedding: PrebuiltVectorDeps["embedding"]
  vectorBackend: NonNullable<PrebuiltVectorDeps["vectorBackend"]>
}

/** Why recall fell back to keyword-only search. */
export type MemoryRetrievalDegradeReason =
  /** The user turned `hybridEnabled` off — the only reason the old UI could show. */
  | "hybrid_disabled"
  /** No retrieval embedding/vector backend is configured at all. */
  | "no_backend"
  /** A vector store exists but exposes no `searchByEmbedding`. */
  | "store_unsupported"
  /** A cloud embedder is configured but `allowCloudEmbedding` is off (the default). */
  | "cloud_blocked"

/**
 * What memory recall will *actually* do right now — as opposed to what the
 * config claims. `hybridEnabled: true` is not enough: three further conditions
 * silently degrade recall to BM25-only, and `cloud_blocked` is the default
 * state for anyone whose embedder is not local.
 */
export type MemoryRetrievalMode =
  | { kind: "hybrid"; provider: string }
  | { kind: "bm25"; reason: MemoryRetrievalDegradeReason; provider?: string }
  | { kind: "off"; reason: "disabled" | "temporary" }

/**
 * Single source of truth for the privacy/capability gate: returns both the
 * usable backend (absent → BM25-only) and the reason, so the runtime and the
 * settings probe can never disagree about why recall degraded.
 *
 * `prebuiltVectorDeps`: when the caller already built the retrieval vector
 * search path this turn, pass it to skip a second build (a Dexie read + vector-client
 * construction). Falls back to building it when omitted.
 */
async function resolveMemoryBackendOutcome(
  config: MemoryConfig,
  prebuiltVectorDeps?: PrebuiltVectorDeps
): Promise<{ backend?: MemoryBackend; mode: MemoryRetrievalMode }> {
  if (!config.hybridEnabled) return { mode: { kind: "bm25", reason: "hybrid_disabled" } }
  const vectorDeps = prebuiltVectorDeps ?? (await tryBuildRetrievalVectorDeps())
  const store = vectorDeps?.store
  const embedding = vectorDeps?.embedding
  const vectorBackend = vectorDeps?.vectorBackend ?? "native"
  if (!store || !embedding) return { mode: { kind: "bm25", reason: "no_backend" } }
  const provider = String(embedding.provider)
  if (typeof store.searchByEmbedding !== "function") {
    return { mode: { kind: "bm25", reason: "store_unsupported", provider } }
  }
  if (!config.allowCloudEmbedding && !isLocalEmbeddingProvider(embedding.provider)) {
    return { mode: { kind: "bm25", reason: "cloud_blocked", provider } }
  }
  return { backend: { store, embedding, vectorBackend }, mode: { kind: "hybrid", provider } }
}

/**
 * Resolve the shared embedding + vector backend, applying the privacy gate
 * once. Returns `undefined` (→ BM25-only) when no usable, privacy-compliant
 * backend is available.
 */
async function resolveMemoryBackend(
  config: MemoryConfig,
  prebuiltVectorDeps?: PrebuiltVectorDeps
): Promise<MemoryBackend | undefined> {
  return (await resolveMemoryBackendOutcome(config, prebuiltVectorDeps)).backend
}

/**
 * Read-only probe for the settings UI: what recall does today, and why.
 *
 * Does no network I/O — `tryBuildRetrievalVectorDeps` reads settings and
 * constructs a client object, and the capability check is a `typeof` test.
 * Never throws; a failure to build the vector search path reads as `no_backend`.
 */
export async function describeMemoryRetrievalMode(
  config: MemoryConfig
): Promise<MemoryRetrievalMode> {
  if (!config.enabled) return { kind: "off", reason: "disabled" }
  if (config.temporary) return { kind: "off", reason: "temporary" }
  try {
    return (await resolveMemoryBackendOutcome(config)).mode
  } catch {
    return { kind: "bm25", reason: "no_backend" }
  }
}

/**
 * Memory recall's reranker: the retrieval settings' shared rerank pass,
 * the same model and prompt every retrieval domain uses, over the top of
 * memory's own ranking. `undefined` while reranking is off. The pass never
 * throws: a model failure, a timeout or a query or memory the PII gate
 * refuses all keep the local order.
 */
async function buildMemoryReranker(): Promise<MemoryReranker | undefined> {
  const reranker = await tryBuildRetrievalReranker()
  if (!reranker) return undefined
  return async (query, candidates, options) => {
    if (options?.signal?.aborted) return null
    const result = await rerank(
      query,
      candidates.map(({ id, text }) => ({ id, content: text, score: 0 })),
      { ...reranker, topK: candidates.length }
    )
    if (!result.reranked || options?.signal?.aborted) return null
    return new Map(result.candidates.map(({ id, score }) => [id, score]))
  }
}

export async function tryBuildMemoryDeps(
  config: MemoryConfig,
  prebuiltVectorDeps?: PrebuiltVectorDeps
): Promise<ApplyMemoryContextDeps | undefined> {
  // useMemory is resolved per session by resolveMemoryTurnPolicy. Building the
  // local dependency layer must not make a chat-level opt-in impossible.
  if (!config.enabled || config.temporary) return undefined

  // Recall reranks only when the retrieval settings enable reranking.
  const reranker = await buildMemoryReranker()
  const deps: ApplyMemoryContextDeps = {
    loadCandidates: (reader) => listActiveForReader(reader),
    loadProcedural: (reader) => listActiveProcedural(reader),
    loadHistoricalCandidates: (reader) => listHistoricalForReader(reader),
    defaults: {
      sessionRecallRouting: config.sessionRecallRouting === true,
      beliefRankingWeight: Math.max(0, config.beliefRankingWeight ?? 0),
      rerank: reranker !== undefined,
    },
    ...(reranker ? { rerank: reranker } : {}),
  }

  try {
    const backend = await resolveMemoryBackend(config, prebuiltVectorDeps)
    if (backend) {
      const baseEmbedConfig = backend.embedding as unknown as EmbeddingConfig
      const embedConfig: EmbeddingConfig = { ...baseEmbedConfig }
      if (
        embedConfig.provider === "amazon-bedrock" &&
        embedConfig.bedrock?.authMode === "default-chain"
      ) {
        embedConfig.bedrockModel = createBedrockSidecarEmbeddingModel({
          modelId: embedConfig.model || "amazon.titan-embed-text-v2:0",
          providerId: "bedrock",
          credentials: {
            protocol: "bedrock",
            bedrockAuthMode: "default-chain",
            region: embedConfig.bedrock.region,
            baseURL: embedConfig.bedrock.baseURL,
            profile: embedConfig.bedrock.profile,
            roleArn: embedConfig.bedrock.roleArn,
            roleSessionName: embedConfig.bedrock.roleSessionName,
          },
        })
      }
      const embeddingTransport = createProviderEmbeddingAdapter(embedConfig)
      deps.embed = async (text, options) => {
        options?.signal?.throwIfAborted()
        const result = await generateSafeEmbedding(text, {
          profileId: "memory",
          purpose: "query",
          embedding: embedConfig as EmbeddingConfig & {
            provider: PrebuiltVectorDeps["embedding"]["provider"]
          },
          vectorBackend: backend.vectorBackend,
          transport: options?.signal
            ? createProviderEmbeddingAdapter({ ...embedConfig, abortSignal: options.signal })
            : embeddingTransport,
        })
        options?.signal?.throwIfAborted()
        return result.embedding
      }
      deps.vectorSearch = async (vector, topK, plan) => {
        plan?.signal?.throwIfAborted()
        const scopedIds = plan?.vectorDocIds
        if (scopedIds === undefined) {
          // No plan: a legacy caller that did not compute an eligible corpus.
          // Global search is the documented behaviour for that shape — the
          // scoped path below is what the retriever uses.
          const hits = await backend.store.searchByEmbedding!(MEMORY_VECTOR_COLLECTION, vector, {
            limit: topK,
          })
          return hits.map((h) => ({ id: h.id, score: h.score }))
        }
        if (scopedIds.length === 0) return []
        // The plan is an allowlist of doc ids, but `PayloadFilter` matches on
        // payload metadata and the doc id is not a payload field — no
        // provider-side filter can express "only these ids". So the scoped
        // path fetches exactly the authorized vectors and scores them locally
        // rather than querying the global collection and post-filtering (the
        // starvation bug this replaces: unauthorized rows crowded the top-K
        // before the filter could run).
        const { cosineSimilarity } = await import("@cognia/provider-embedding/embedding-utils")
        // Read the whole eligible corpus without retaining its entire embedding
        // matrix. Keep only the best K scores between bounded backend requests.
        const best: { id: string; score: number }[] = []
        const ids = [...new Set(scopedIds)]
        for (let offset = 0; offset < ids.length; offset += VECTOR_READ_BATCH_SIZE) {
          plan?.signal?.throwIfAborted()
          const batch = ids.slice(offset, offset + VECTOR_READ_BATCH_SIZE)
          const allowed = new Set(batch)
          const docs = await backend.store.getDocuments(MEMORY_VECTOR_COLLECTION, batch)
          plan?.signal?.throwIfAborted()
          for (const doc of docs) {
            if (
              !allowed.delete(doc.id) ||
              !Array.isArray(doc.embedding) ||
              doc.embedding.length !== vector.length ||
              !doc.embedding.every(Number.isFinite)
            )
              continue
            const score = cosineSimilarity(vector, doc.embedding)
            if (Number.isFinite(score)) best.push({ id: doc.id, score })
          }
          best.sort((left, right) => right.score - left.score)
          best.splice(topK)
        }
        return best
      }
    }
  } catch {
    // Any backend failure → BM25-only (base deps already set).
  }

  return deps
}

export interface MemoryVectorReader {
  /**
   * Stored vectors for the given memories, keyed by MEMORY id. Rows without a
   * vector of their current text, or whose vector is empty / non-finite / of a different dimension
   * than the rest, are simply absent from the map.
   */
  getEmbeddings: (
    memories: readonly Pick<Memory, "id" | "vectorDocId" | "vectorTextHash">[]
  ) => Promise<Map<string, number[]>>
}

/**
 * Read-only access to stored memory vectors, for the maintenance passes that
 * compare memories with each other (lifecycle-sweep dedup, lint's suspected
 * contradictions). Same privacy gate as recall — `undefined` when embeddings
 * are unavailable or not allowed — and it never embeds anything: it reads what
 * the write path already stored, so it adds no provider traffic.
 */
export async function tryBuildMemoryVectorReader(
  config: MemoryConfig
): Promise<MemoryVectorReader | undefined> {
  if (!config.enabled || config.temporary) return undefined
  try {
    const backend = await resolveMemoryBackend(config)
    if (!backend || typeof backend.store.getDocuments !== "function") return undefined
    return {
      getEmbeddings: async (memories) => {
        const byDocId = new Map<string, string>()
        for (const memory of memories) {
          if (hasCurrentVector(memory)) byDocId.set(memory.vectorDocId, memory.id)
        }
        const valid: { memoryId: string; embedding: number[] }[] = []
        const docIds = [...byDocId.keys()]
        for (let offset = 0; offset < docIds.length; offset += VECTOR_READ_BATCH_SIZE) {
          const batch = docIds.slice(offset, offset + VECTOR_READ_BATCH_SIZE)
          const docs = await backend.store.getDocuments(MEMORY_VECTOR_COLLECTION, batch)
          for (const doc of docs) {
            const memoryId = byDocId.get(doc.id)
            const embedding = doc.embedding
            if (
              !memoryId ||
              !Array.isArray(embedding) ||
              embedding.length === 0 ||
              !embedding.every(Number.isFinite)
            )
              continue
            valid.push({ memoryId, embedding })
          }
        }
        // Vectors of a different dimension come from a different embedding
        // model (a provider switch mid-corpus) and cannot be compared. Keep the
        // majority dimension, so one stale vector cannot evict the rest by
        // happening to be read first.
        const counts = new Map<number, number>()
        for (const { embedding } of valid) {
          counts.set(embedding.length, (counts.get(embedding.length) ?? 0) + 1)
        }
        let dimension: number | undefined
        for (const [length, count] of counts) {
          if (dimension === undefined || count > counts.get(dimension)!) dimension = length
        }
        const out = new Map<string, number[]>()
        for (const { memoryId, embedding } of valid) {
          if (embedding.length === dimension) out.set(memoryId, embedding)
        }
        return out
      },
    }
  } catch {
    return undefined
  }
}

export interface MemoryVectorSink {
  /** Embed + upsert a memory's text into the vector collection under `id`. */
  upsert: (id: string, text: string) => Promise<void>
  /** Remove stale vector documents after forget/delete. */
  delete: (ids: string[]) => Promise<void>
  /**
   * Every doc id currently in the memory collection — powers vector-reconcile
   * orphan cleanup. Absent when the backend has no listing API (reconcile then
   * degrades to re-upserting missing docs only).
   */
  listIds?: () => Promise<string[]>
}

/**
 * Write-path vector sink: lets the extraction pipeline make new memories
 * semantically searchable. Returns `undefined` when embeddings are unavailable
 * (or privacy-gated) — the memory still persists to Dexie and is BM25-findable.
 */
export async function tryBuildMemoryVectorSink(
  config: MemoryConfig,
  options: { cleanupOnly?: boolean } = {}
): Promise<MemoryVectorSink | undefined> {
  if ((!config.enabled || config.temporary) && !options.cleanupOnly) return undefined
  try {
    const backend = await resolveMemoryBackend(config)
    if (!backend) return undefined
    const store = backend.store as unknown as {
      addDocuments?: (collection: string, docs: { id: string; content: string }[]) => Promise<void>
      deleteDocuments?: (collection: string, ids: string[]) => Promise<void>
      scrollDocuments?: (
        collection: string,
        options?: { offset?: number; limit?: number }
      ) => Promise<{ documents: Array<{ id: string }>; hasMore: boolean }>
    }
    if (!options.cleanupOnly && typeof store.addDocuments !== "function") return undefined
    const sink: MemoryVectorSink = {
      upsert: async (id, text) => {
        if (options.cleanupOnly) throw new Error("memory_vector_cleanup_only")
        if (!hasNoLeakingPii(text)) throw new Error("memory_vector_pii_blocked")
        await store.addDocuments!(MEMORY_VECTOR_COLLECTION, [{ id, content: text }])
      },
      delete: async (ids) => {
        if (ids.length === 0 || typeof store.deleteDocuments !== "function") return
        await store.deleteDocuments(MEMORY_VECTOR_COLLECTION, ids)
      },
    }
    if (typeof store.scrollDocuments === "function") {
      sink.listIds = async () => {
        const ids: string[] = []
        let offset = 0
        const limit = 500
        for (;;) {
          const page = await store.scrollDocuments!(MEMORY_VECTOR_COLLECTION, { offset, limit })
          for (const doc of page.documents) ids.push(doc.id)
          if (!page.hasMore || page.documents.length === 0) break
          offset += page.documents.length
        }
        return ids
      }
    }
    return sink
  } catch {
    return undefined
  }
}
