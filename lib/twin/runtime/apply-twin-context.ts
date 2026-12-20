/**
 * Runtime entry point — given a twin-bound `Character` and the latest user
 * message, retrieve RAG context + style few-shot and assemble the final
 * `SendOptions.systemPrompt`. The twin module's identity section
 * (`../context.ts`) calls it for every send; the CLI bridge, plugin context
 * providers, teammates and workflow nodes call it directly.
 *
 * Retrieval runs on the shared kernel (`@/lib/retrieval/search`) over the
 * twin's `retrieval-domain` member: keyword search always, vector search when
 * a vector search path is configured, the configured reranker, and the twin's
 * query-expansion and corrective-grading opt-ins (ADR-0115). Hits contain only
 * the chunks' redacted text. A twin whose index was built with another
 * embedding model is searched by keyword until it is rebuilt.
 */

import type { RagEmbeddingProvider } from "@cognia/provider-embedding/embedding-catalog"
import type { BedrockConnectionSettings } from "@cognia/provider-types"
import { generateSafeEmbedding } from "@/lib/retrieval/safe-embedding"
import { generateEmbedding as generateVectorEmbedding } from "@cognia/vector/embedding"
import { backfillStyleSampleEmbeddings, getTwinProfile } from "@/lib/db/twin-profile"
import type { Character } from "@cognia/agent-config-types"
import type {
  RetrievedTwinChunk,
  StyleSample,
  TwinSettings,
  VectorBackend,
} from "@cognia/plugin-contract/types/twin/index"
import { DEFAULT_TWIN_SETTINGS } from "@cognia/plugin-contract/types/twin/index"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import { formatCitations, type Citation } from "@cognia/rag/citation-formatter"
import {
  buildRetrievalRuntime,
  type RetrievalRuntime,
  type RetrievalVectorDeps,
} from "@/lib/retrieval/runtime"
import { searchRetrieval, type RetrievalSearchResult } from "@/lib/retrieval/search"
import { applySystemPromptTemplate, type AppliedTemplate } from "./system-prompt-template"
import { selectFewShotSamples } from "./few-shot-selector"
import { describeTwinIndexMismatch } from "./twin-embedding"
import { loadTwinEmbeddingPlan, type TwinEmbeddingPlan } from "./twin-embedding-status"
import { loadPromptOverrideSnapshot } from "@/lib/prompts/snapshot"
import { retrievedTwinChunks } from "../retrieval-domain"

export interface TwinRuntimeEmbeddingConfig {
  provider: RagEmbeddingProvider
  model: string
  apiKey: string
  baseURL?: string
  bedrock?: BedrockConnectionSettings
}

function embed(text: string, config: TwinRuntimeEmbeddingConfig, vectorBackend: VectorBackend) {
  return generateSafeEmbedding(text, {
    profileId: "twin",
    purpose: "query",
    embedding: config,
    vectorBackend,
    transport: async (safeText) =>
      (await generateVectorEmbedding(safeText, config, config.apiKey)).embedding,
  })
}

/**
 * A vector search path the caller already resolved: the retrieval runtime's adapters,
 * its reranker possibly wrapped for personal visibility.
 */
export type ApplyTwinContextDeps = RetrievalVectorDeps

/** Wraps the reranker the search uses (the send resolver's personal-visibility guard). */
export type TwinRerankerGuard = (
  reranker: ApplyTwinContextDeps["reranker"]
) => ApplyTwinContextDeps["reranker"]

export interface ApplyTwinContextInput {
  character: Character
  /** The latest user-message text. */
  userMessage: string
  /**
   * Optional pre-embedded query vector. Team chat passes this in once per
   * turn so all twin-bound members share a single embed call. When provided,
   * the runtime skips `generateEmbedding(userMessage)`. It is never used
   * against a stale index (rebuild-required).
   */
  precomputedQueryEmbedding?: number[]
  /**
   * Optional session id for the chat that triggered the lookup. Used only
   * by the plugin-event hook (`onRAGContextRetrieved`) to scope dispatched
   * sources. When omitted, the runtime falls back to `twin:<twinId>`.
   */
  sessionId?: string
  /**
   * The caller's vector search path. Absent → the runtime the retrieval settings
   * build: keyword only without an embedding, vectors with one.
   */
  deps?: ApplyTwinContextDeps
  /** The retrieval runtime already built this turn; built when absent. */
  runtime?: RetrievalRuntime
  /** Applied to whichever reranker the search ends up with. */
  guardReranker?: TwinRerankerGuard
  /**
   * Resolves the twin's recorded index against the embedding. Defaults to
   * `loadTwinEmbeddingPlan` (reads the Twin row); injectable for tests.
   */
  resolveTwinEmbedding?: (
    twinId: string,
    embedding: TwinRuntimeEmbeddingConfig
  ) => Promise<TwinEmbeddingPlan>
}

/**
 * Retrieved-chunk envelope surfaced to the chat UI so it can emit a Twin-RAG
 * SourcesPart alongside the assistant message. Mirrors the internal shape
 * used by `applySystemPromptTemplate`.
 */
export type ApplyTwinContextRetrievedChunk = RetrievedTwinChunk

export interface ApplyTwinContextResult {
  /** The applied template + metadata. `null` when the character is not
   *  twin-bound and no work was done. */
  applied: AppliedTemplate | null
  /** True when retrieval answered worse than the twin's corpus allows (a
   *  stale index searched by keyword only, a failed vector collection or
   *  expansion, an unreadable profile). The caller surfaces this in the UI
   *  so users know their answer may lack retrieved material. */
  degraded: boolean
  /** Reason for degradation, if any. */
  degradedReason?: string
  /**
   * RAG chunks used to build the system prompt. Empty when RAG is disabled
   * or the retrieval pass degraded. Exposed for the chat layer so it can
   * emit a Twin-RAG SourcesPart alongside the assistant message.
   */
  retrievedChunks: ApplyTwinContextRetrievedChunk[]
  /**
   * Style samples actually selected by `selectFewShotSamples` for this turn.
   * Empty when style few-shot is disabled, the profile has no samples, or
   * the embedding pass degraded. The chat layer surfaces these alongside
   * `retrievedChunks` so the user can see what shaped the reply.
   */
  selectedStyleSamples: StyleSample[]
  /**
   * Formatted source citations for the retrieved chunks. Present only when the
   * character has `enableCitations` on. Metadata only — never alters the
   * assembled system prompt (so the model's output is unaffected).
   */
  citations?: Citation[]
}

function settingsFor(character: Character): TwinSettings {
  const s = character.twinSettings
  return {
    enableRag: s?.enableRag ?? DEFAULT_TWIN_SETTINGS.enableRag,
    ragTopK: s?.ragTopK ?? DEFAULT_TWIN_SETTINGS.ragTopK,
    enableStyleFewShot: s?.enableStyleFewShot ?? DEFAULT_TWIN_SETTINGS.enableStyleFewShot,
    styleSamplesK: s?.styleSamplesK ?? DEFAULT_TWIN_SETTINGS.styleSamplesK,
    enableQueryExpansion: s?.enableQueryExpansion ?? DEFAULT_TWIN_SETTINGS.enableQueryExpansion,
    enableCorrectiveFilter:
      s?.enableCorrectiveFilter ?? DEFAULT_TWIN_SETTINGS.enableCorrectiveFilter,
    correctiveMinKeep: s?.correctiveMinKeep ?? DEFAULT_TWIN_SETTINGS.correctiveMinKeep,
    enableCitations: s?.enableCitations ?? DEFAULT_TWIN_SETTINGS.enableCitations,
    citationStyle: s?.citationStyle ?? DEFAULT_TWIN_SETTINGS.citationStyle,
  }
}

// In-flight style-embedding backfills, keyed by twinId. Prevents a burst of
// chat turns from each kicking off a redundant backfill for the same twin.
const styleBackfillInFlight = new Map<string, Promise<unknown>>()

/**
 * Fire-and-forget lazy backfill of `StyleSample.embedding`. The cosine
 * few-shot path only activates once EVERY sample has an embedding; distill
 * embeds new samples inline, but legacy profiles, per-sample embed failures,
 * and manually-added samples leave gaps. When we spot a gap (and the query
 * embedding succeeded, so the provider is reachable), we kick off a backfill
 * in the background: THIS turn still uses the query-aware token-overlap
 * fallback, and subsequent turns pick up the persisted embeddings. Never
 * blocks the send and never throws.
 */
function maybeBackfillStyleEmbeddings(
  twinId: string,
  samples: StyleSample[],
  embedding: TwinRuntimeEmbeddingConfig,
  vectorBackend: VectorBackend
): void {
  const hasGap = samples.some((s) => !(Array.isArray(s.embedding) && s.embedding.length > 0))
  if (!hasGap || styleBackfillInFlight.has(twinId)) return
  const task = backfillStyleSampleEmbeddings(twinId, (summary) =>
    embed(summary, embedding, vectorBackend).then((r) => r.embedding)
  )
    .catch(() => {
      // Swallow — a transient embed/DB failure just means we retry next turn.
    })
    .finally(() => {
      styleBackfillInFlight.delete(twinId)
    })
  styleBackfillInFlight.set(twinId, task)
}

/** Test hook — await any in-flight style-embedding backfills. */
export async function __flushStyleBackfills(): Promise<void> {
  await Promise.all([...styleBackfillInFlight.values()])
}

/**
 * Main entry point. Always returns — never throws — so a runtime hiccup
 * in the twin pipeline cannot break the chat send. Callers should treat
 * `result.applied === null` as "fall back to the character's plain
 * systemPrompt".
 */
export async function applyTwinContext(
  input: ApplyTwinContextInput
): Promise<ApplyTwinContextResult> {
  const { character, userMessage } = input
  if (!character.twinId) {
    return { applied: null, degraded: false, retrievedChunks: [], selectedStyleSamples: [] }
  }
  const twinId = character.twinId
  const settings = settingsFor(character)

  let degraded = false
  let degradedReason: string | undefined
  const degrade = (reason: string) => {
    degraded = true
    degradedReason ??= reason
  }

  // Load the profile defensively. getTwinProfile is documented as "never
  // throws", but a Dexie failure (db locked / corrupt / quota exceeded) would
  // otherwise propagate straight out of applyTwinContext and break its OWN
  // never-throws contract. Degrade here instead so the guarantee is real.
  let profile: Awaited<ReturnType<typeof getTwinProfile>>
  try {
    profile = await getTwinProfile(twinId)
  } catch (err) {
    profile = undefined
    degrade(
      err instanceof Error ? `profile-load-failed: ${err.message}` : "profile-load-failed: unknown"
    )
  }

  let runtime: RetrievalRuntime | undefined
  try {
    runtime = await resolveRuntime(input)
  } catch (err) {
    // Unreadable retrieval settings: the persona still speaks, without RAG.
    degrade(
      err instanceof Error ? `runtime-unavailable: ${err.message}` : "runtime-unavailable: unknown"
    )
  }
  const vector = runtime?.vector

  // A twin index built with another embedding model cannot be searched by
  // vector until it is rebuilt; its keyword rows still answer, and style
  // samples embedded by that model must not be compared with this query.
  let styleCosineUsable = Boolean(vector)
  let searchRuntime: RetrievalRuntime | undefined = runtime
  if (vector) {
    try {
      const plan = await (input.resolveTwinEmbedding ?? loadTwinEmbeddingPlan)(
        twinId,
        vector.embedding
      )
      if (plan.rebuildRequired && plan.index) {
        styleCosineUsable = false
        searchRuntime = keywordOnly(runtime!)
        degrade(describeTwinIndexMismatch(vector.embedding, plan.index))
      }
    } catch {
      // Unreadable row: search as before, behind the dimension guard.
    }
  }

  // One query embedding for the vector search and the style few-shot. The
  // caller's precomputed vector was embedded with the same model; it is never
  // used against a stale index.
  let queryEmbedding: number[] | null = null
  if (styleCosineUsable && vector && (settings.enableRag || settings.enableStyleFewShot)) {
    if (input.precomputedQueryEmbedding) queryEmbedding = input.precomputedQueryEmbedding
    else {
      try {
        queryEmbedding = (
          await embed(userMessage, vector.embedding, vector.vectorBackend ?? "native")
        ).embedding
      } catch (err) {
        degrade(err instanceof Error ? `embed-failed: ${err.message}` : "embed-failed: unknown")
      }
    }
  }

  let retrievedChunks: RetrievedTwinChunk[] = []
  if (settings.enableRag && searchRuntime) {
    // Without a query vector (the embed failed) the search runs by keyword.
    if (searchRuntime.vector && !queryEmbedding) searchRuntime = keywordOnly(searchRuntime)
    try {
      const result = await searchRetrieval({
        query: userMessage,
        scopes: { twin: { twinId } },
        topK: settings.ragTopK,
        ...(queryEmbedding ? { precomputedEmbedding: queryEmbedding } : {}),
        expansion: settings.enableQueryExpansion,
        ...(settings.enableCorrectiveFilter
          ? { corrective: { minKeep: settings.correctiveMinKeep ?? 1 } }
          : {}),
        promptScope: { agentId: character.id },
        runtime: searchRuntime,
      })
      const reason = searchDegradedReason(result)
      if (reason) degrade(reason)
      retrievedChunks = await retrievedTwinChunks(result.hits)
    } catch (err) {
      degrade(err instanceof Error ? `retrieve-failed: ${err.message}` : "retrieve-failed: unknown")
    }
  }

  // Style few-shot — pure in-memory pass over the profile. We pass a SPARSE
  // per-sample embedding array (the sample's `embedding` or null): the selector
  // scores each sample by cosine when it has an embedding and falls back to
  // token-overlap only for the gaps. A single un-embedded sample therefore no
  // longer drags the whole profile onto the lossy path. We still kick off a
  // background backfill so the remaining gaps light up cosine on a later turn.
  if (
    settings.enableStyleFewShot &&
    vector &&
    styleCosineUsable &&
    profile &&
    profile.styleSamples.length > 0 &&
    queryEmbedding
  ) {
    maybeBackfillStyleEmbeddings(
      twinId,
      profile.styleSamples,
      vector.embedding,
      vector.vectorBackend ?? "native"
    )
  }
  // Without a usable query vector (no embedding, a stale index, a failed
  // embed) style few-shot runs on the query-aware token-overlap path (every
  // sample embedding passed as null), so the persona keeps its voice.
  const styleSamples =
    settings.enableStyleFewShot && profile
      ? selectFewShotSamples({
          queryEmbedding: styleCosineUsable && queryEmbedding ? queryEmbedding : [],
          samples: profile.styleSamples,
          sampleEmbeddings: profile.styleSamples.map((s) =>
            styleCosineUsable && Array.isArray(s.embedding) && s.embedding.length > 0
              ? s.embedding
              : null
          ),
          queryText: userMessage,
          topK: settings.styleSamplesK,
        }).map((s) => s.sample)
      : []

  // The template scaffolding resolves against the twin's character (ADR-0236);
  // an unreadable snapshot means the shipped scaffolding, never a failed turn.
  const promptSnapshot = await loadPromptOverrideSnapshot().catch(() => null)
  const applied = applySystemPromptTemplate({
    promptContext: { agentId: character.id },
    promptSnapshot,
    baseSystemPrompt: character.systemPrompt,
    twinName: character.name || twinId,
    voiceSummary: profile?.voiceSummary,
    entities: profile?.entities ?? [],
    playbooks: profile?.playbooks ?? [],
    decisions: profile?.decisions ?? [],
    retrievedChunks,
    styleSamples,
  })

  // Plugin host: announce the retrieved chunks so plugins observing
  // `onRAGContextRetrieved` can react (e.g. surface citations). Skip when
  // RAG was disabled for this character — empty payloads add noise.
  if (settings.enableRag && retrievedChunks.length > 0) {
    const sessionId = input.sessionId ?? `twin:${twinId}`
    getPluginEventHooks().dispatchRAGContextRetrieved(
      sessionId,
      retrievedChunks.map((rc) => ({
        id: rc.chunk.vectorDocId,
        content: rc.chunk.contentRedacted,
        score: rc.score,
      }))
    )
  }

  // Optional citations for the Twin-RAG SourcesPart — metadata only. Built
  // from the SAME final chunk set, so it never diverges from the prompt (which
  // it does not touch: `applySystemPromptTemplate` above is unchanged).
  const citations =
    settings.enableCitations && retrievedChunks.length > 0
      ? formatCitations(
          retrievedChunks.map((rc) => ({
            id: rc.chunk.vectorDocId,
            content: rc.chunk.contentRedacted,
            rerankScore: rc.score,
            metadata: {
              title: rc.sourceTitle,
              source: rc.sourceTitle ?? rc.chunk.sourceId,
            },
          })),
          { style: settings.citationStyle ?? "simple", includeRelevanceScore: true }
        ).citations
      : undefined

  return {
    applied,
    degraded,
    degradedReason,
    retrievedChunks,
    selectedStyleSamples: styleSamples,
    ...(citations ? { citations } : {}),
  }
}

/** The caller's vector search path over the settings' runtime, with the caller's reranker guard. */
async function resolveRuntime(input: ApplyTwinContextInput): Promise<RetrievalRuntime> {
  const base = input.runtime ?? (await buildRetrievalRuntime())
  const { deps } = input
  const chosen = deps ? deps.reranker : base.reranker
  const reranker = input.guardReranker ? input.guardReranker(chosen) : chosen
  const vector = deps
    ? {
        store: deps.store,
        embedding: deps.embedding,
        vectorBackend: deps.vectorBackend ?? "native",
        ...(deps.expansion ? { expansion: deps.expansion } : {}),
      }
    : base.vector
  return {
    settings: base.settings,
    ...(vector
      ? { vector }
      : base.vectorUnavailable
        ? { vectorUnavailable: base.vectorUnavailable }
        : {}),
    ...(reranker ? { reranker } : {}),
  }
}

function keywordOnly(runtime: RetrievalRuntime): RetrievalRuntime {
  const { vector: _vector, ...rest } = runtime
  return rest
}

/** The inject log's reason for a search that answered worse than the corpus allows. */
function searchDegradedReason(result: RetrievalSearchResult): string | undefined {
  const failure = result.vectorFailures[0]
  if (failure) return `${failure.reason}: ${failure.collection}`
  if (result.failedDomains.length > 0) return "retrieve-failed: twin chunks unreadable"
  if (result.expansion === "pii-skip") return "expansion-pii-skip"
  if (result.expansion === "failed") return "expansion-failed"
  if (result.degraded) return `retrieve-degraded: ${result.reasons.join(", ") || "unknown"}`
  return undefined
}
