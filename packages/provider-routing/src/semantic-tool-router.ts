/**
 * Semantic tool router (semantic-router analog).
 *
 * Embeds the user's query and scores every candidate plugin tool by MAX
 * cosine similarity against its route utterances (persisted
 * `toolRoutes` rows when present, the tool's own name+description
 * otherwise). `pruneToolsSemantica` keeps the top-K scoring tools above
 * the threshold plus pinned tools.
 *
 * Reliability contract: this module must NEVER block or fail a send —
 * any error (embedding engine unavailable, Dexie unreachable) returns
 * `null`, which callers treat as "skip pruning, expose everything".
 *
 * Default embedding engine: local transformers.js MiniLM — no API key,
 * fully offline; settings can point at any configured engine instead.
 */

import {
  DEFAULT_SEMANTIC_EMBEDDING,
  type SemanticToolRoutingSettings,
  type ToolRouteRecord,
} from "./routing-types"
import {
  getProviderRoutingRuntimeAdapters,
  type SemanticToolRouterRuntimeDeps,
} from "./runtime-adapters"

export interface SemanticToolCandidate {
  name: string
  description?: string
  pluginId?: string
}

export interface SemanticPruneResult {
  kept: SemanticToolCandidate[]
  prunedCount: number
  /** Tool name → similarity score (debug/UI surfacing). */
  scores: Record<string, number>
}

export { DEFAULT_SEMANTIC_EMBEDDING }

type RouterDeps = SemanticToolRouterRuntimeDeps

let depsOverride: RouterDeps | null = null

/** Test-only deps injection (pass null to restore defaults). */
export function __setSemanticToolRouterDepsForTesting(deps: RouterDeps | null): void {
  depsOverride = deps
}

/** Utterance vectors are only comparable within one embedding space. */
const vectorCache = new Map<string, number[]>()
const VECTOR_CACHE_CAP = 2000

function cacheKey(model: string, text: string): string {
  return `${model}|${text}`
}

function rememberVector(model: string, text: string, vector: number[]): void {
  if (vectorCache.size >= VECTOR_CACHE_CAP) {
    // Drop the oldest entry (Map preserves insertion order).
    const first = vectorCache.keys().next().value
    if (first !== undefined) vectorCache.delete(first)
  }
  vectorCache.set(cacheKey(model, text), vector)
}

/** Test-only: drop the in-memory vector cache. */
export function __resetSemanticVectorCacheForTesting(): void {
  vectorCache.clear()
}

/** The utterances scoring a candidate: its route rows or name+description. */
function utterancesFor(
  candidate: SemanticToolCandidate,
  byTool: Map<string, ToolRouteRecord>,
  byPlugin: Map<string, ToolRouteRecord>
): { texts: string[]; record?: ToolRouteRecord } {
  const toolRoute = byTool.get(candidate.name)
  if (toolRoute && toolRoute.utterances.length > 0) {
    return { texts: toolRoute.utterances, record: toolRoute }
  }
  const pluginRoute = candidate.pluginId ? byPlugin.get(candidate.pluginId) : undefined
  if (pluginRoute && pluginRoute.utterances.length > 0) {
    return { texts: pluginRoute.utterances, record: pluginRoute }
  }
  const derived = [candidate.name.replace(/[_-]+/g, " "), candidate.description ?? ""]
    .filter((t) => t.trim().length > 0)
    .map((t) => t.slice(0, 500))
  return { texts: derived }
}

export interface SemanticPruneInput {
  /** The user's query (recent prompt text). */
  query: string
  candidates: SemanticToolCandidate[]
  settings: SemanticToolRoutingSettings
  signal?: AbortSignal
}

/**
 * Score candidates against the query and pick the survivors. Returns
 * `null` whenever pruning should be skipped (no query, embedding engine
 * unavailable, fewer candidates than topK, any error).
 */
export async function pruneToolsSemantica(
  input: SemanticPruneInput
): Promise<SemanticPruneResult | null> {
  const { query, candidates, settings } = input
  if (!query.trim() || candidates.length === 0) return null
  const topK = Math.max(1, settings.topK)
  if (candidates.length <= topK) return null

  const deps = depsOverride ?? getProviderRoutingRuntimeAdapters().semanticToolRouterDeps
  if (!deps || input.signal?.aborted) return null
  // This optional step runs before the first token. Release the caller even
  // when an offline worker or an IndexedDB request cannot be interrupted.
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const cancelled = new Promise<null>((resolve) =>
    controller.signal.addEventListener("abort", () => resolve(null), { once: true })
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  input.signal?.addEventListener("abort", cancel, { once: true })
  try {
    // An immediate first send can race the settings-triggered dev compile.
    // Bound that wait separately. Database, worker and network work must
    // always stay inside the original 1.5 s budget, including on cold starts.
    if (deps.prepare) {
      timer = setTimeout(cancel, 5000)
      const provider = (settings.embedding ?? DEFAULT_SEMANTIC_EMBEDDING).provider
      await Promise.race([deps.prepare(provider), cancelled])
      if (controller.signal.aborted) return null
      clearTimeout(timer)
    }
    timer = setTimeout(cancel, 1500)
    return await Promise.race([scoreTools(input, topK, controller.signal, deps), cancelled])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    input.signal?.removeEventListener("abort", cancel)
  }
}

async function scoreTools(
  { query, candidates, settings }: SemanticPruneInput,
  topK: number,
  signal: AbortSignal,
  deps: RouterDeps
): Promise<SemanticPruneResult | null> {
  const embeddingConfig = settings.embedding ?? DEFAULT_SEMANTIC_EMBEDDING
  const space = JSON.stringify([
    embeddingConfig.provider,
    embeddingConfig.model,
    settings.embedding?.dimensions,
  ])

  // Route lookup maps (tool-level beats plugin-level).
  const routes = await deps.listRoutes()
  if (signal.aborted) return null
  const byTool = new Map(routes.filter((r) => r.kind === "tool").map((r) => [r.refId, r]))
  const byPlugin = new Map(routes.filter((r) => r.kind === "plugin").map((r) => [r.refId, r]))

  // Collect every text that still needs a vector (cache + persisted
  // route embeddings count as hits), then batch-embed the misses.
  const perCandidate = candidates.map((candidate) => ({
    candidate,
    ...utterancesFor(candidate, byTool, byPlugin),
  }))
  const missing = new Set<string>()
  const updates = new Map<string, { texts: string[]; version: string }>()
  const loaded = new Set<string>()
  for (const { texts, record } of perCandidate) {
    if (record && loaded.has(record.id)) continue
    if (record) {
      loaded.add(record.id)
      const version = JSON.stringify([space, texts])
      if (record.embeddingModel === version && record.embeddings?.length === texts.length) {
        record.embeddings.forEach((vector, i) => rememberVector(space, texts[i], vector))
        continue
      }
      updates.set(record.id, { texts, version })
    }
    for (const text of texts) {
      if (!vectorCache.has(cacheKey(space, text))) missing.add(text)
    }
  }

  // The query is never stored. Both inputs use the same embedding task.
  const [[queryVector, ...vectors], { calculateSimilarity }] = await Promise.all([
    deps.embed([query.slice(0, 2000), ...missing], {
      ...embeddingConfig,
      abortSignal: signal,
    }),
    import("@cognia/vector/embedding"),
  ])
  if (
    signal.aborted ||
    !queryVector?.length ||
    vectors.length !== missing.size ||
    vectors.some((vector) => vector.length !== queryVector.length)
  )
    return null
  let i = 0
  for (const text of missing) rememberVector(space, text, vectors[i++])

  for (const [id, { texts, version }] of updates) {
    const values = texts.map((text) => vectorCache.get(cacheKey(space, text)))
    if (values.every((vector): vector is number[] => vector !== undefined))
      void Promise.resolve(deps.cacheRouteEmbeddings(id, values, version)).catch(() => {})
  }

  // Score: max cosine across the candidate's utterance vectors.
  const scores: Record<string, number> = {}
  const scored = perCandidate.map(({ candidate, texts, record }) => {
    let best = -1
    for (const text of texts) {
      const vector = vectorCache.get(cacheKey(space, text))
      if (!vector) continue
      const similarity = calculateSimilarity(queryVector, vector)
      if (similarity > best) best = similarity
    }
    scores[candidate.name] = best
    const floor = record?.threshold ?? settings.threshold
    return { candidate, score: best, passes: best >= floor }
  })

  const pinned = new Set(settings.pinnedTools)
  const passing = scored
    .filter((s) => s.passes && !pinned.has(s.candidate.name))
    .sort((a, b) => b.score - a.score)
  // Nothing related at all → keep a small score-ordered safety floor so
  // the agent is never stranded with zero plugin tools.
  const ranked =
    passing.length > 0
      ? passing
      : [...scored]
          .filter((s) => !pinned.has(s.candidate.name))
          .sort((a, b) => b.score - a.score)
          .slice(0, Math.min(3, topK))

  const keep = new Set<string>(settings.pinnedTools)
  for (const { candidate } of ranked.slice(0, topK)) {
    keep.add(candidate.name)
  }

  const kept = candidates.filter((candidate) => keep.has(candidate.name))
  if (kept.length === candidates.length) return null
  return { kept, prunedCount: candidates.length - kept.length, scores }
}
