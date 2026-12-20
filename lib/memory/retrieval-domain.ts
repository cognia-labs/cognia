/**
 * Long-term memory as a `retrieval-domain` member (ADR-0115 §12, P6).
 *
 * Memory keeps its own ranking: the eligibility and stable-key rules,
 * as-of history, per-type recency, source trust and belief weighting of
 * `retrieveMemoriesWithOutcome`. It hands the kernel its hits already ranked,
 * and the kernel keeps that order (fused with the other domains' ranking when
 * a step searches several). Reranking follows the retrieval settings.
 *
 * Only a workflow `retrieval.search` step reads memory here: the scope
 * names the run, whose trigger binding governs the read exactly as every other
 * memory reader's does; the run's workspace adds its workspace memories and
 * project records. A conversation's `retrieval_*` tools and the External Bridge
 * never see this domain: memory reaches a conversation through its own prompt
 * slot. Every hit is re-checked against the read authorization, and the run is
 * marked with the personal content it read.
 *
 * Rebuild: memory is one corpus, its vector collection, rebuilt from the
 * memories themselves when the retrieval profile changes.
 */

import { createContextManager } from "@cognia/rag/context-manager"
import type { ContextTurnContext } from "@/lib/modules/manifest-types"
import { RetrievalDomainUnavailableError } from "@/lib/retrieval/domain-errors"
import { resolveMemoryConfig, type Memory } from "@cognia/plugin-contract/types/memory/memory"
import type {
  RetrievalDomainPortBase,
  RetrievalScopeMap,
  RetrievalSearchRow,
  RetrievalToolHitSource,
} from "@/types/modules/ports/retrieval-domain"

/** Memory is one corpus: its vector collection. */
export const MEMORY_CORPUS_ID = "memory:vectors"

const tokens = createContextManager({ maxTokens: Number.MAX_SAFE_INTEGER })

function rowOf(memory: Memory, score: number): RetrievalSearchRow {
  return {
    id: memory.id,
    sourceId: memory.id,
    keywordText: memory.text,
    content: memory.text,
    tokenCount: Math.max(1, tokens.estimateTokens(memory.text)),
    citation: {
      sourceRevision: `v${memory.version}`,
      startOffset: 0,
      endOffset: memory.text.length,
    },
    score,
  }
}

/** Why the read cannot answer, as a step reports it under `degraded`. */
const DENIED: Record<string, string> = {
  disabled: "long-term memory is off",
  temporary: "memory is in temporary mode",
  policy_denied: "the run's memory policy does not allow recall",
}

export const port: RetrievalDomainPortBase<"memory"> = {
  domain: "memory",
  corpusPrefix: "memory:",

  async listCorpora() {
    return [{ corpusId: MEMORY_CORPUS_ID }]
  },

  async rebuildCorpus(corpusId, signal) {
    if (corpusId !== MEMORY_CORPUS_ID) return { status: "gone" }
    const { rebuildMemoryVectors } = await import("./lifecycle/rebuild-vectors")
    return rebuildMemoryVectors(signal)
  },

  async searchRows(scope, signal, request) {
    const query = request?.query.trim() ?? ""
    const topK = request?.topK ?? 0
    if (!query || topK <= 0) return { rows: [], generationKey: "memory:none", ranked: true }
    const [
      { authorizeMemoryRead, narrowReaderToCaller },
      { workflowCaller },
      { getSettings },
      { tryBuildMemoryDeps, withPersonalMemoryVisibility },
      { retrieveMemoriesWithOutcome },
    ] = await Promise.all([
      import("./api/read-memory"),
      import("./api/caller"),
      import("@/lib/db/settings"),
      import("./runtime/build-deps"),
      import("./retrieve/retriever"),
    ])
    // The run's trigger binding supplies the governing persona and session;
    // `characterId` only narrows the namespace read.
    const authorized = await authorizeMemoryRead({
      ...workflowCaller(scope.workflowRunId),
      ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
      ...(scope.policyCharacterId ? { policyCharacterId: scope.policyCharacterId } : {}),
      ...(scope.projectId ? { policyProjectId: scope.projectId } : {}),
    })
    if (!authorized.ok) throw new RetrievalDomainUnavailableError(DENIED[authorized.reason]!)
    const { read } = authorized
    const reader = narrowReaderToCaller(
      {
        ...(scope.characterId ? { characterId: scope.characterId } : {}),
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
      },
      authorized.caller
    )
    if (!reader)
      throw new RetrievalDomainUnavailableError(
        "the memory namespace is outside the run's authorization"
      )
    const config = resolveMemoryConfig((await getSettings().catch(() => undefined))?.memory)
    const baseDeps = await tryBuildMemoryDeps(config)
    if (!baseDeps) throw new RetrievalDomainUnavailableError("memory is unavailable")
    // The execution run carries the verified reader, inherited identity
    // included; node params and trigger payloads cannot establish a person.
    const visible = withPersonalMemoryVisibility(baseDeps, undefined, scope.executionRunId)
    const outcome = await retrieveMemoriesWithOutcome(
      {
        queryText: query,
        reader,
        topK,
        relevanceFloor: config.relevanceFloor,
        ...(scope.types?.length ? { types: [...scope.types] } : {}),
        enableQueryExpansion: config.enableQueryExpansion,
        recencyHalfLifeDays: config.decayHalfLifeDays,
        ...(signal ? { signal } : {}),
      },
      {
        ...visible,
        loadCandidates: async (candidateReader) =>
          (await visible.loadCandidates(candidateReader)).filter((memory) =>
            read.isAuthorized(memory)
          ),
      }
    )
    const hits = outcome.hits.filter(({ memory }) => read.isAuthorized(memory))
    await visible.markInjectedMemories?.(hits.map(({ memory }) => memory.id))
    return {
      rows: hits.map(({ memory, score }) => rowOf(memory, score)),
      generationKey: "memory:ranked",
      ranked: true,
      ...(outcome.reasons.length > 0
        ? { reasons: [...new Set(outcome.reasons.map((reason) => reason.code))] }
        : {}),
    }
  },

  tools: {
    // Set only by a workflow step's selection; a conversation never has it.
    scope: (ctx: ContextTurnContext): RetrievalScopeMap["memory"] | null =>
      ctx.hostDeps.memoryRead ?? null,
    async describe(hits) {
      const { getMemory } = await import("@/lib/db/memories")
      const named = new Map<string, RetrievalToolHitSource>()
      for (const { row } of hits) {
        // A memory forgotten since the search is left out.
        const memory = await getMemory(row.id)
        if (!memory || memory.status !== "active") continue
        named.set(row.id, {
          source: memory.id,
          title: `Memory (${memory.type})`,
          details: {
            type: memory.type,
            scope: memory.scope,
            importance: memory.importance,
          },
        })
      }
      return named
    },
  },
}
