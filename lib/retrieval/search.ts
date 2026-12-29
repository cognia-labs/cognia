/**
 * The one retrieval search (ADR-0115 §12): every domain the caller names is
 * searched in one pass of the shared kernel (`@cognia/rag/retrieval-kernel`).
 *
 * - **Rows.** Each domain's `retrieval-domain` member hands over the rows of
 *   its scope (active generation, already authorized). Ids are namespaced by
 *   domain, so a workspace chunk and a knowledge-base chunk never collide.
 * - **Keyword.** One BM25 index over the union of the rows, so scores compare
 *   across domains. It is cached by the domains' generation keys; a turn over
 *   unchanged corpora does not tokenize them again. With query expansion on,
 *   the keyword query gets heuristic synonyms.
 * - **Vector.** Only with a ready embedding model and vector backend. Each
 *   collection is checked against the query's dimensions first; one built with
 *   another model is skipped and reported, the others still answer. With an
 *   expansion model picked, a hypothetical answer (HyDE) or step-back query is
 *   embedded and searched too, and the two rankings are fused. The expansion
 *   call runs through the ledgered generation seam, and never with a query
 *   that leaks PII.
 * - **Rank and budget.** The kernel fuses the lanes (RRF), the configured
 *   reranker re-scores the pool, the kernel keeps the top-K within the token
 *   budget, and the heuristic grader can drop what stays weak.
 * - **Member-ranked domains.** A domain whose ranking is its own (memory,
 *   D33; code, ADR-0282) hands over its hits best first. Searched alone, its
 *   order and scores stand; searched with others, its ranking and the kernel's
 *   are fused (RRF) before the top-K and the token budget are taken.
 *
 * Keyword-only is a configured mode, not a degradation: without an embedding
 * the result is not marked degraded for the missing vector leg.
 */

import { BM25Index, reciprocalRankFusion } from "@cognia/rag/hybrid-search"
import { buildExpandedKeywordQuery } from "@cognia/rag/keyword-expansion"
import { generateHypotheticalAnswer, generateStepBackQuery } from "@cognia/rag/query-expansion"
import {
  createRetrievalKernel,
  isDegradingRetrievalReason,
  type RetrievalCandidate,
  type RetrievalDegradeCode,
  type RetrievalHit,
} from "@cognia/rag/retrieval-kernel"
import {
  createRetrievalProfile,
  fingerprintRetrievalProfile,
  sha256Hex,
} from "@cognia/rag/retrieval-profile"
import { hasNoLeakingPii } from "@cognia/redact"
import type { GenerationSeam } from "@cognia/provider-embedding/generation-seam"
import type { LanguageModel } from "ai"
import {
  EmbeddingDimensionMismatchError,
  ensureCollectionDimensionCompatible,
} from "@cognia/vector/dimension-guard"
import { loadExpansionPromptRenderers } from "@/lib/ai/retrieval/expansion-prompts"
import { resolveLedgeredGenerationSeam } from "@/lib/ai/ledgered-generation-seam"
import { isRetrievalKillSwitchEngaged } from "@/lib/db/retrieval-control"
import { loadPortCollection } from "@/lib/modules/ports"
import { currentRouterFusionGateSettings } from "@/lib/router-fusion/gate/current-settings"
import { routerFusionGate } from "@/lib/router-fusion/gate/feature-gate"
import type {
  RetrievalDomainId,
  RetrievalDomainPort,
  RetrievalScopeMap,
  RetrievalSearchRow,
  RetrievalVectorFailure,
} from "@/types/modules/ports/retrieval-domain"
import { filterByGrade } from "./corrective"
import { domainFailureReason } from "./domain-errors"
import { rerank } from "./rerank"
import { buildRetrievalRuntime, type RetrievalRuntime } from "./runtime"
import { generateSafeEmbedding } from "./safe-embedding"

/** The scopes a search reads; a domain that is absent is not searched. */
export type RetrievalSearchScopes = { [D in RetrievalDomainId]?: RetrievalScopeMap[D] }

export interface SearchRetrievalInput {
  query: string
  scopes: RetrievalSearchScopes
  /** The most hits returned. */
  topK: number
  /** The most tokens the hits may take together; unlimited when absent. */
  tokenBudget?: number
  /** The turn's query vector, embedded with the retrieval embedding model. */
  precomputedEmbedding?: readonly number[]
  /** Run query expansion when the retrieval settings turn it on. Default true. */
  expansion?: boolean
  /** Drop hits the heuristic grader finds weak, never below `minKeep`. */
  corrective?: { minKeep: number }
  /** Leaves a row out before it is scored for the prompt (a PII check, say). */
  keepRow?: (domain: RetrievalDomainId, row: RetrievalSearchRow) => boolean
  /** Whose Prompt Center overrides the expansion wording follows, and which workspace it bills. */
  promptScope?: { workspaceId?: string; agentId?: string }
  /** The runtime already built this turn; built from the retrieval settings when absent. */
  runtime?: RetrievalRuntime
  signal?: AbortSignal
}

export interface RetrievalSearchHit {
  domain: RetrievalDomainId
  row: RetrievalSearchRow
  score: number
  lexicalScore?: number
  vectorScore?: number
  rerankScore?: number
}

export interface RetrievalSearchResult {
  /** In rank order, within `topK` and the token budget. */
  hits: RetrievalSearchHit[]
  /** True when the answer is worse than the corpus allows. */
  degraded: boolean
  reasons: RetrievalDegradeCode[]
  /** Collections the vector leg could not use. */
  vectorFailures: RetrievalVectorFailure[]
  /** Domains whose rows could not be read; the others still answered. */
  failedDomains: RetrievalDomainId[]
  /** Why each failed domain could not answer, in `failedDomains` order. */
  domainFailures: Array<{ domain: RetrievalDomainId; reason: string }>
  budget: { limit: number; used: number; truncated: boolean }
  /** What happened to the LLM expansion leg, when it was asked for. */
  expansion?: "applied" | "pii-skip" | "failed"
  /** Why a member-ranked domain's own ranking is worse than its corpus allows. */
  memberReasons?: Array<{ domain: RetrievalDomainId; reason: RetrievalDegradeCode }>
  /** What a domain says its rows may be missing, hits or not. */
  domainNotes?: Array<{ domain: RetrievalDomainId; note: string }>
}

const EMPTY_RESULT = (limit: number): RetrievalSearchResult => ({
  hits: [],
  degraded: false,
  reasons: [],
  vectorFailures: [],
  failedDomains: [],
  domainFailures: [],
  budget: { limit, used: 0, truncated: false },
})

interface DomainRows {
  domain: RetrievalDomainId
  rows: readonly RetrievalSearchRow[]
  generationKey: string
  ranked?: true
  reasons?: readonly RetrievalDegradeCode[]
  notes?: readonly string[]
}

/** A keyword index over a union of domain rows, keyed by `domain:id`. */
interface KeywordIndex {
  key: string
  index: BM25Index
}

const MAX_CACHED_INDEXES = 6
const indexCache = new Map<string, KeywordIndex>()

function rowKey(domain: RetrievalDomainId, id: string): string {
  return `${domain}:${id}`
}

function keywordIndexFor(sets: readonly DomainRows[]): BM25Index {
  const key = sets.map((set) => `${set.domain}=${set.generationKey}`).join("|")
  const cached = indexCache.get(key)
  if (cached) {
    indexCache.delete(key)
    indexCache.set(key, cached)
    return cached.index
  }
  const index = new BM25Index()
  for (const set of sets)
    for (const row of set.rows) index.addDocument(rowKey(set.domain, row.id), row.keywordText)
  indexCache.set(key, { key, index })
  while (indexCache.size > MAX_CACHED_INDEXES) {
    const oldest = indexCache.keys().next().value
    if (oldest === undefined) break
    indexCache.delete(oldest)
  }
  return index
}

/** Test hook: drop the cached keyword indexes. */
export function __resetRetrievalSearchCache(): void {
  indexCache.clear()
}

/** How many candidates a domain that searches its own index hands over per hit kept. */
const CANDIDATES_PER_HIT = 4
const MIN_CANDIDATES = 20

async function loadDomainRows(
  scopes: RetrievalSearchScopes,
  signal: AbortSignal | undefined,
  request: { query: string; candidates: number; topK: number }
): Promise<{
  sets: DomainRows[]
  failed: Array<{ domain: RetrievalDomainId; reason: string }>
}> {
  const requested = (Object.keys(scopes) as RetrievalDomainId[]).filter((d) => scopes[d])
  if (requested.length === 0) return { sets: [], failed: [] }
  const { members } = await loadPortCollection("retrieval-domain")
  const byDomain = new Map<RetrievalDomainId, RetrievalDomainPort>(
    members.map(({ port }) => [port.domain, port])
  )
  const sets: DomainRows[] = []
  const failed: Array<{ domain: RetrievalDomainId; reason: string }> = []
  await Promise.all(
    requested.map(async (domain) => {
      const member = byDomain.get(domain)
      if (!member) {
        failed.push({ domain, reason: "not-installed" })
        return
      }
      try {
        const scope = scopes[domain] as never
        const { rows, generationKey, ranked, reasons, notes } = await member.searchRows(
          scope,
          signal,
          request
        )
        sets.push({
          domain,
          rows,
          generationKey,
          ...(ranked ? { ranked } : {}),
          ...(reasons?.length ? { reasons } : {}),
          ...(notes?.length ? { notes } : {}),
        })
      } catch (error) {
        failed.push({ domain, reason: domainFailureReason(error) })
      }
    })
  )
  // A stable order keeps the cache key and the tie-breaks deterministic.
  sets.sort((a, b) => a.domain.localeCompare(b.domain))
  return { sets, failed: failed.sort((a, b) => a.domain.localeCompare(b.domain)) }
}

/** The ledgered seam for the expansion call, or `undefined` while `utilityLedger` is off. */
async function expansionSeam(
  providerId: string,
  workspaceId: string | undefined
): Promise<GenerationSeam | undefined> {
  let settings: Awaited<ReturnType<typeof currentRouterFusionGateSettings>>
  try {
    settings = await currentRouterFusionGateSettings()
  } catch {
    // An unreadable switch never turns Router + Fusion on.
    return undefined
  }
  if (routerFusionGate(settings, "utilityLedger") !== "on") return undefined
  const { RETRIEVAL_EXPANSION_FEATURE } = await import("./models")
  return resolveLedgeredGenerationSeam({
    surface: "utilityLedger",
    settings,
    resolveBinding: async () => ({
      origin: "utility",
      featureId: RETRIEVAL_EXPANSION_FEATURE,
      providerId,
      workspaceId: workspaceId ?? null,
    }),
  })
}

export async function searchRetrieval(input: SearchRetrievalInput): Promise<RetrievalSearchResult> {
  const query = input.query.trim()
  const topK = Math.max(0, Math.floor(input.topK))
  const tokenLimit =
    input.tokenBudget === undefined
      ? Number.MAX_SAFE_INTEGER
      : Number.isFinite(input.tokenBudget)
        ? Math.max(0, Math.floor(input.tokenBudget))
        : 0
  if (!query || topK === 0 || tokenLimit === 0) return EMPTY_RESULT(tokenLimit)

  const [runtime, loaded] = await Promise.all([
    input.runtime ?? buildRetrievalRuntime(),
    loadDomainRows(input.scopes, input.signal, {
      query,
      candidates: Math.max(MIN_CANDIDATES, topK * CANDIDATES_PER_HIT),
      topK,
    }),
  ])
  const domainNotes = loaded.sets.flatMap(({ domain, notes }) =>
    (notes ?? []).map((note) => ({ domain, note }))
  )
  const result = await rankRows(input, { query, topK, tokenLimit, runtime, loaded })
  return domainNotes.length > 0 ? { ...result, domainNotes } : result
}

/** Rank the rows the domains handed over, and take the top-K within the token budget. */
async function rankRows(
  input: SearchRetrievalInput,
  pass: {
    query: string
    topK: number
    tokenLimit: number
    runtime: RetrievalRuntime
    loaded: Awaited<ReturnType<typeof loadDomainRows>>
  }
): Promise<RetrievalSearchResult> {
  const { query, topK, tokenLimit, runtime, loaded } = pass
  const failedDomains = loaded.failed.map((failure) => failure.domain)
  // A member-ranked domain's own reasons count even when it found nothing.
  const byMember = loaded.sets.flatMap((set) =>
    (set.reasons ?? []).map((reason) => ({ domain: set.domain, reason }))
  )
  const memberReasons = [...new Set(byMember.map((entry) => entry.reason))]
  const sets = loaded.sets.filter((set) => set.rows.length > 0)
  const kernelSets = sets.filter((set) => !set.ranked)
  const rankedSets = sets.filter((set) => set.ranked)
  const empty = EMPTY_RESULT(tokenLimit)
  if (sets.length === 0) {
    const degraded =
      loaded.failed.length > 0 || memberReasons.some((code) => isDegradingRetrievalReason(code))
    return degraded || memberReasons.length > 0
      ? {
          ...empty,
          degraded,
          reasons: memberReasons,
          failedDomains,
          domainFailures: loaded.failed,
          ...(byMember.length > 0 ? { memberReasons: byMember } : {}),
        }
      : empty
  }
  const scored =
    kernelSets.length > 0
      ? await kernelSearch(input, { query, topK, tokenLimit, runtime, sets: kernelSets })
      : undefined
  if (!loaded.sets.some((set) => set.ranked))
    return {
      ...scored!,
      degraded: scored!.degraded || loaded.failed.length > 0,
      failedDomains,
      domainFailures: loaded.failed,
    }
  const fused = fuseMemberRanked({
    scored,
    rankedSets,
    keepRow: input.keepRow,
    topK,
    tokenLimit,
    memberReasons,
    failed: loaded.failed,
  })
  return byMember.length > 0 ? { ...fused, memberReasons: byMember } : fused
}

/**
 * Member-ranked domains (D33) joined with the kernel's own pass: one ranking
 * per domain (or the kernel's for the rest), fused when there are several,
 * then the top-K within the token budget.
 */
function fuseMemberRanked(input: {
  scored: Omit<RetrievalSearchResult, "failedDomains" | "domainFailures"> | undefined
  rankedSets: readonly DomainRows[]
  keepRow: SearchRetrievalInput["keepRow"]
  topK: number
  tokenLimit: number
  memberReasons: readonly RetrievalDegradeCode[]
  failed: ReadonlyArray<{ domain: RetrievalDomainId; reason: string }>
}): RetrievalSearchResult {
  const { scored, rankedSets, keepRow, topK, tokenLimit } = input
  const byKey = new Map<string, RetrievalSearchHit>()
  const rankings: Array<Array<{ id: string; score: number }>> = []
  if (scored && scored.hits.length > 0) {
    rankings.push(
      scored.hits.map((hit) => {
        const key = rowKey(hit.domain, hit.row.id)
        byKey.set(key, hit)
        return { id: key, score: hit.score }
      })
    )
  }
  for (const set of rankedSets) {
    const rows = keepRow ? set.rows.filter((row) => keepRow(set.domain, row)) : set.rows
    rankings.push(
      rows.slice(0, topK).map((row) => {
        const key = rowKey(set.domain, row.id)
        const score = row.score ?? 0
        byKey.set(key, { domain: set.domain, row, score })
        return { id: key, score }
      })
    )
  }
  const order = rankings.length === 1 ? rankings[0]! : reciprocalRankFusion(rankings)
  const reasons = new Set<RetrievalDegradeCode>([
    ...(scored?.reasons ?? []),
    ...input.memberReasons,
  ])
  const hits: RetrievalSearchHit[] = []
  let used = 0
  for (const { id, score } of order.slice(0, topK)) {
    const hit = byKey.get(id)!
    const tokens = Math.max(1, Math.ceil(hit.row.tokenCount))
    if (used + tokens > tokenLimit) {
      reasons.add("token_budget_exhausted")
      continue
    }
    used += tokens
    hits.push(rankings.length === 1 ? hit : { ...hit, score })
  }
  const codes = [...reasons]
  return {
    hits,
    degraded:
      (scored?.degraded ?? false) ||
      input.failed.length > 0 ||
      input.memberReasons.some((code) => isDegradingRetrievalReason(code)),
    reasons: codes,
    vectorFailures: scored?.vectorFailures ?? [],
    failedDomains: input.failed.map((failure) => failure.domain),
    domainFailures: [...input.failed],
    budget: { limit: tokenLimit, used, truncated: reasons.has("token_budget_exhausted") },
    ...(scored?.expansion ? { expansion: scored.expansion } : {}),
  }
}

/** The kernel's own pass over the domains it scores: keyword, vector, fusion, rerank, budget. */
async function kernelSearch(
  input: SearchRetrievalInput,
  pass: {
    query: string
    topK: number
    tokenLimit: number
    runtime: RetrievalRuntime
    sets: readonly DomainRows[]
  }
): Promise<Omit<RetrievalSearchResult, "failedDomains" | "domainFailures">> {
  const { query, topK, tokenLimit, runtime, sets } = pass
  const rowByKey = new Map<string, { domain: RetrievalDomainId; row: RetrievalSearchRow }>()
  const domainsByCollection = new Map<string, RetrievalDomainId>()
  for (const set of sets) {
    for (const row of set.rows) {
      rowByKey.set(rowKey(set.domain, row.id), { domain: set.domain, row })
      if (row.vectorCollection) domainsByCollection.set(row.vectorCollection, set.domain)
    }
  }

  const settings = runtime.settings
  const vector = runtime.vector
  const expand = input.expansion !== false && settings.queryExpansion.enabled
  const keywordQuery = expand ? buildExpandedKeywordQuery(query) : query
  const index = keywordIndexFor(sets)
  const domains = sets.map((set) => set.domain)
  const profile = createRetrievalProfile({
    id: `retrieval:${domains.join("+")}`,
    embedding: { provider: settings.embedding.provider, model: settings.embedding.model },
    vector: { backend: settings.storage.vectorBackend },
    budgets: { topK, tokenBudget: tokenLimit },
  })
  const vectorFailures: RetrievalVectorFailure[] = []
  let expansion: RetrievalSearchResult["expansion"]

  const candidate = (key: string, score: number): RetrievalCandidate => {
    const entry = rowByKey.get(key)!
    return { id: key, sourceId: entry.row.sourceId, domain: entry.domain, score }
  }

  /** Search every collection the rows live in; a mismatched one is skipped and reported. */
  const searchCollections = async (
    embedding: readonly number[],
    limit: number
  ): Promise<Array<{ id: string; score: number }>> => {
    if (!vector?.store.searchByEmbedding) return []
    const hits: Array<{ id: string; score: number }> = []
    for (const [collection, domain] of domainsByCollection) {
      try {
        await ensureCollectionDimensionCompatible(vector.store, collection, embedding.length, {
          provider: vector.embedding.provider,
          model: vector.embedding.model,
        })
        for (const hit of await vector.store.searchByEmbedding(collection, [...embedding], {
          limit,
        })) {
          const key = rowKey(domain, hit.id)
          if (rowByKey.has(key)) hits.push({ id: key, score: hit.score })
        }
      } catch (error) {
        if (!vectorFailures.some((failure) => failure.collection === collection))
          vectorFailures.push({
            domain,
            collection,
            reason:
              error instanceof EmbeddingDimensionMismatchError
                ? "dimension-mismatch"
                : "retrieve-failed",
          })
      }
    }
    if (hits.length === 0 && vectorFailures.length === domainsByCollection.size)
      throw new Error("no vector collection could be searched")
    return hits.sort((a, b) => b.score - a.score)
  }

  const embedText = async (text: string) =>
    generateSafeEmbedding(text, {
      profileId: profile.id,
      purpose: "query",
      embedding: vector!.embedding,
      vectorBackend: vector!.vectorBackend ?? "native",
    })

  /** The LLM expansion leg's ranking, or `null` when it does not run. */
  const expandedRanking = async (limit: number) => {
    if (!expand || !vector?.expansion) return null
    if (!hasNoLeakingPii(query)) {
      expansion = "pii-skip"
      return null
    }
    try {
      const generate = await expansionSeam(
        vector.expansion.providerId,
        input.promptScope?.workspaceId
      )
      const renderers = await loadExpansionPromptRenderers(input.promptScope ?? {})
      const options = { ...(generate ? { generate } : {}) }
      const expanded =
        vector.expansion.strategy === "stepback"
          ? await generateStepBackQuery(query, vector.expansion.model as LanguageModel, {
              ...options,
              renderPrompt: renderers.stepBack,
            })
          : await generateHypotheticalAnswer(query, vector.expansion.model as LanguageModel, {
              ...options,
              renderPrompt: renderers.hyde,
            })
      if (!expanded.trim()) return null
      const ranking = await searchCollections((await embedText(expanded)).embedding, limit)
      expansion = "applied"
      return ranking
    } catch {
      expansion = "failed"
      return null
    }
  }

  const kernel = createRetrievalKernel({
    profile,
    profileFingerprint: await fingerprintRetrievalProfile(profile),
    generationId: sets.map((set) => `${set.domain}=${set.generationKey}`).join("|"),
    killSwitchEngaged: isRetrievalKillSwitchEngaged,
    lexicalSearch: async (_query, _request, limit) =>
      index.search(keywordQuery, limit).map((hit) => candidate(hit.id, hit.score)),
    ...(vector && domainsByCollection.size > 0
      ? {
          embedQuery: async (text: string) => {
            const result = await embedText(text)
            return { embedding: result.embedding, safeTextHash: result.safeTextHash }
          },
          vectorSearch: async (embedding: number[], _request: unknown, limit: number) => {
            const primary = await searchCollections(embedding, limit)
            const extra = await expandedRanking(limit)
            // The original query dominates the expanded one.
            const ranking = extra?.length
              ? reciprocalRankFusion([primary, extra], [0.6, 0.4], 60)
              : primary
            return ranking.map((hit) => candidate(hit.id, hit.score))
          },
        }
      : {}),
    checkEligibility: ({ id }) => {
      const entry = rowByKey.get(id)
      if (!entry) return { eligible: false, reason: "unknown-row" }
      if (input.keepRow && !input.keepRow(entry.domain, entry.row))
        return { eligible: false, reason: "kept-out" }
      return { eligible: true }
    },
    resolveContent: async (candidates) =>
      candidates.flatMap(({ id }) => {
        const entry = rowByKey.get(id)
        return entry
          ? [
              {
                id,
                sourceId: entry.row.sourceId,
                domain: entry.domain,
                content: entry.row.content,
                tokenCount: Math.max(1, Math.ceil(entry.row.tokenCount)),
                trust: "untrusted" as const,
                citation: entry.row.citation,
              },
            ]
          : []
      }),
    ...(runtime.reranker
      ? {
          rerank: async (text: string, hits: RetrievalHit[]) => {
            const result = await rerank(
              text,
              hits.map((hit) => ({ id: hit.id, content: hit.content, score: hit.score })),
              { ...runtime.reranker!, topK: hits.length }
            )
            return result.candidates.map(({ id, score }) => ({ id, score }))
          },
        }
      : {}),
  })

  const result = await kernel.retrieve({
    query,
    reader: {},
    domains,
    topK,
    tokenBudget: tokenLimit,
    ...(input.precomputedEmbedding?.length
      ? {
          precomputedEmbedding: {
            embedding: [...input.precomputedEmbedding],
            safeTextHash: await sha256Hex(query),
          },
        }
      : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  })

  let hits = result.hits
  if (input.corrective && hits.length > 0) {
    const kept = await filterByGrade(query, hits, { minKeep: input.corrective.minKeep })
    const keptIds = new Set(kept.map((hit) => hit.id))
    hits = hits.filter((hit) => keptIds.has(hit.id))
  }

  const reasons = [...new Set(result.reasons.map((reason) => reason.code))]
  // Without a configured vector leg, or a corpus with no vectors yet (indexed
  // by keyword before an embedding was set, its rebuild still queued),
  // keyword-only is the mode, not a fault.
  const vectorLeg = Boolean(vector) && domainsByCollection.size > 0
  const degrading = reasons.filter(
    (code) => isDegradingRetrievalReason(code) && !(code === "vector_not_configured" && !vectorLeg)
  )
  const used = hits.reduce((sum, hit) => sum + hit.tokenCount, 0)
  return {
    hits: hits.map((hit) => ({
      domain: rowByKey.get(hit.id)!.domain,
      row: rowByKey.get(hit.id)!.row,
      score: hit.rerankScore ?? hit.score,
      ...(hit.lexicalScore !== undefined ? { lexicalScore: hit.lexicalScore } : {}),
      ...(hit.vectorScore !== undefined ? { vectorScore: hit.vectorScore } : {}),
      ...(hit.rerankScore !== undefined ? { rerankScore: hit.rerankScore } : {}),
    })),
    degraded: degrading.length > 0 || vectorFailures.length > 0 || expansion === "failed",
    reasons,
    vectorFailures,
    budget: {
      limit: tokenLimit,
      used,
      truncated: reasons.includes("token_budget_exhausted"),
    },
    ...(expansion ? { expansion } : {}),
  }
}
