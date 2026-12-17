/**
 * Memory read runtime — mirrors `lib/twin/runtime/apply-twin-context.ts`:
 * best-effort, dependency-injected, and **never throws** (a failure degrades to
 * an empty section, exactly like the Twin runtime). Assembles a system-prompt
 * section that COEXISTS with the Twin section (Twin = persona, Memory = durable
 * user facts) and is appended to `baseSystem` by `resolveSendOptions` — it never
 * replaces it.
 *
 * Retrieval reuses `retrieveMemories` (which itself reuses the RAG BM25 +
 * fusion). Procedural assembly reuses `assembleProceduralBlock`. Twin-overlap
 * dedupe drops memories whose text is already covered by the current turn's Twin
 * chunks, so the two sections don't repeat each other against the token budget.
 */

import type {
  Memory,
  MemoryEvidenceState,
  MemoryReaderContext,
  MemoryReviewStatus,
  MemoryType,
} from "../types/memory"
import {
  applyStableKeyPrecedence,
  retrieveMemoriesWithOutcome,
  isMemoryEligibleForRetrieval,
  type MemoryRetrieverDeps,
} from "../retrieve/retriever"
import { memoryRuntimeDegraded } from "../control-plane/retrieval-telemetry"
import { assembleProceduralContext } from "../procedural"
import { buildMemoryContextSnapshot, type MemoryContextSnapshot } from "../types/context-snapshot"
import { createContextManager } from "@cognia/rag/context-manager"
import { hasNoLeakingPii } from "@cognia/redact"
import {
  MEMORY_RECALL_PREAMBLE,
  PROCEDURAL_PRECEDENCE_NOTE,
  RECALL_HEADING,
} from "./recall-framing"

export interface ApplyMemoryContextDeps extends MemoryRetrieverDeps {
  /** All active procedural memories for the reader (global + character). */
  loadProcedural: (reader?: MemoryReaderContext | string) => Promise<Memory[]>
}

export interface ApplyMemoryContextInput {
  userMessage: string
  characterId?: string
  reader?: MemoryReaderContext
  topK: number
  signal?: AbortSignal
  vectorTimeoutMs?: number
  relevanceFloor: number
  /** Shared budget for semantic, episodic, and procedural learned memory. */
  maxTokens?: number
  /** Current turn's Twin chunk texts, for overlap dedupe. */
  twinChunkTexts?: string[]
  proceduralMaxTokens?: number
  /**
   * Query embedding already computed for this turn (e.g. for twin RAG). Passed
   * through to the retriever's vector search path so the same query isn't re-embedded.
   */
  precomputedQueryEmbedding?: number[]
  /** Heuristic synonym expansion of the memory BM25 keyword leg. Off by default. */
  enableQueryExpansion?: boolean
  /** Base recency half-life (days), from `MemoryConfig.decayHalfLifeDays`. */
  recencyHalfLifeDays?: number
  /** `MemoryConfig.sessionRecallRouting`. */
  sessionRecallRouting?: boolean
  /** `MemoryConfig.beliefRankingWeight`. */
  beliefRankingWeight?: number
  /** Rerank the recall; only effective when `deps.rerank` is wired (the retrieval settings turn it on). */
  rerank?: boolean
  /** Clock override for the snapshot's createdAt/expiresAt (tests). */
  now?: number
  deps: ApplyMemoryContextDeps
}

export interface AppliedMemory {
  id: string
  type: MemoryType
  text: string
  score: number
  relevance: number
  /** Row version at read time — the snapshot binds deliveries to it. */
  version?: number
  evidenceState: MemoryEvidenceState
  reviewStatus: MemoryReviewStatus
}

export interface ApplyMemoryContextResult {
  /** Section to append to the system prompt, or null when nothing to inject. */
  systemPromptSection: string | null
  retrievedMemories: AppliedMemory[]
  proceduralCount: number
  withheldCount: number
  budget: { limit: number; used: number; truncated: boolean }
  degraded: boolean
  /**
   * Delivery receipt for this pass (`"prepared"`). The host upgrades it to
   * `"delivered"` when the section actually lands on the wire.
   */
  snapshot: MemoryContextSnapshot
}

export { MEMORY_RECALL_PREAMBLE, PROCEDURAL_PRECEDENCE_NOTE, RECALL_HEADING }

const RECALLED_TYPES: MemoryType[] = ["semantic", "episodic"]

function normalizeForOverlap(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim()
}

/** Drop a recalled memory whose text is subsumed by any Twin chunk (either direction). */
function overlapsTwin(memoryText: string, twinChunkTexts: string[]): boolean {
  const m = normalizeForOverlap(memoryText)
  if (!m) return false
  for (const chunk of twinChunkTexts) {
    const c = normalizeForOverlap(chunk)
    if (c && (c.includes(m) || m.includes(c))) return true
  }
  return false
}

export async function applyMemoryContext(
  input: ApplyMemoryContextInput
): Promise<ApplyMemoryContextResult> {
  const query = input.userMessage.trim()
  const maxTokens = Number.isFinite(input.maxTokens)
    ? Math.max(0, Math.floor(input.maxTokens!))
    : 900
  const tokenCounter = createContextManager({ maxTokens })
  const reader = input.reader ?? (input.characterId ? { characterId: input.characterId } : {})
  const now = input.now ?? Date.now()
  // Every outcome — empty, degraded, or delivered — carries the receipt, so a
  // turn that injected nothing still leaves a falsifiable record.
  const snapshotFor = (
    sectionText: string,
    refs: Array<{ id: string; version?: number }>,
    budget: { limit: number; used: number; truncated: boolean },
    degraded: boolean
  ) =>
    buildMemoryContextSnapshot({
      reader,
      memoryRefs: refs.map((m) => ({ id: m.id, version: m.version })),
      sectionText,
      budget,
      degraded,
      now,
    })
  try {
    // One candidate read serves recall AND the stable-key resolution of the
    // procedural block, so both sections agree on which same-key row won.
    let sharedCandidates: Promise<Memory[]> | undefined
    const loadSharedCandidates = () =>
      (sharedCandidates ??= Promise.resolve().then(() => input.deps.loadCandidates(reader)))
    const recallDeps: ApplyMemoryContextDeps = {
      ...input.deps,
      loadCandidates: () => loadSharedCandidates(),
    }
    const [recallResult, proceduralResult] = await Promise.allSettled([
      Promise.resolve().then(() =>
        query
          ? retrieveMemoriesWithOutcome(
              {
                queryText: query,
                signal: input.signal,
                vectorTimeoutMs: input.vectorTimeoutMs,
                reader,
                topK: input.topK,
                relevanceFloor: input.relevanceFloor,
                types: RECALLED_TYPES,
                // THE guard for this section. Without it, the day project mining
                // stamps its first claim, every claim also renders under
                // "What you remember about the user" — silently, with no error and
                // no failing test, in a first-person voice that reads as though the
                // user personally told the agent a fact about their own repo.
                claimFilter: "personal-only",
                precomputedQueryEmbedding: input.precomputedQueryEmbedding,
                enableQueryExpansion: input.enableQueryExpansion,
                recencyHalfLifeDays: input.recencyHalfLifeDays,
                sessionRecallRouting: input.sessionRecallRouting,
                beliefRankingWeight: input.beliefRankingWeight,
                rerank: input.rerank,
                now,
              },
              recallDeps
            )
          : null
      ),
      Promise.resolve().then(() => input.deps.loadProcedural(reader)),
    ])

    const retrieved = recallResult.status === "fulfilled" ? (recallResult.value?.hits ?? []) : []
    const proceduralAll = proceduralResult.status === "fulfilled" ? proceduralResult.value : []
    const degraded =
      recallResult.status === "rejected" ||
      proceduralResult.status === "rejected" ||
      (recallResult.status === "fulfilled" &&
        memoryRuntimeDegraded(recallResult.value?.reasons ?? []))
    const twinTexts = input.twinChunkTexts ?? []
    const unsafeRecalledCount = retrieved.filter((r) => !hasNoLeakingPii(r.memory.text)).length
    const recalledCandidates = retrieved
      .filter((r) => hasNoLeakingPii(r.memory.text))
      .filter((r) => !overlapsTwin(r.memory.text, twinTexts))
      .map<AppliedMemory>((r) => ({
        id: r.memory.id,
        type: r.memory.type,
        text: r.memory.text,
        score: r.score,
        relevance: r.relevance,
        version: r.memory.version,
        evidenceState: r.memory.evidenceState ?? "legacy",
        reviewStatus: r.memory.reviewStatus ?? "unreviewed",
      }))

    const proceduralLimit = Number.isFinite(input.proceduralMaxTokens)
      ? Math.max(0, input.proceduralMaxTokens!)
      : 600
    const proceduralBudget = Math.min(proceduralLimit, Math.floor(maxTokens * 0.4))
    const eligibleProcedural = proceduralAll.filter((memory) =>
      isMemoryEligibleForRetrieval(memory, now)
    )
    // Key precedence after eligibility: an unverified, expired or quarantined
    // narrow instruction must not hide the broader one it would override. It
    // is resolved over every eligible row the reader can see, not procedural
    // rows alone, the same set recall resolved over: a narrower same-key fact
    // overrides a broader instruction and vice versa, so only one layer of a
    // key reaches the prompt. A PII-bearing winner is still the user's
    // override, so it keeps its key and is only withheld from the prompt.
    let keyScope: Memory[] = []
    try {
      keyScope = (await loadSharedCandidates()).filter((memory) =>
        isMemoryEligibleForRetrieval(memory, now)
      )
    } catch {
      // Recall already reports the failed read as degraded; resolve the
      // procedural block among its own rows.
    }
    const inScope = new Set(keyScope.map((memory) => memory.id))
    const winnerIds = new Set(
      applyStableKeyPrecedence([
        ...keyScope,
        ...eligibleProcedural.filter((memory) => !inScope.has(memory.id)),
      ]).map((memory) => memory.id)
    )
    const keyWinners = eligibleProcedural.filter((memory) => winnerIds.has(memory.id))
    const safeProcedural = keyWinners.filter((memory) => hasNoLeakingPii(memory.text))
    const withheldProceduralCount =
      proceduralAll.length - eligibleProcedural.length + (keyWinners.length - safeProcedural.length)
    const procedural = assembleProceduralContext(safeProcedural, {
      maxTokens: proceduralBudget,
      preamble: PROCEDURAL_PRECEDENCE_NOTE,
    })
    const proceduralBlock = procedural.text
    const proceduralCount = procedural.memories.length
    const activeProceduralCount = safeProcedural.filter(
      (memory) => memory.type === "procedural"
    ).length
    const render = (memories: AppliedMemory[]) =>
      [
        memories.length
          ? `${RECALL_HEADING}\n${MEMORY_RECALL_PREAMBLE}\n${memories.map((m) => `- ${m.text}`).join("\n")}`
          : null,
        proceduralBlock,
      ]
        .filter(Boolean)
        .join("\n\n")
    const recalled: AppliedMemory[] = []
    for (const memory of recalledCandidates) {
      if (tokenCounter.estimateTokens(render([...recalled, memory])) > maxTokens) continue
      recalled.push(memory)
    }

    const systemPromptSection = render(recalled) || null
    const used = tokenCounter.estimateTokens(systemPromptSection ?? "")
    const withheldCount =
      unsafeRecalledCount +
      withheldProceduralCount +
      recalledCandidates.length -
      recalled.length +
      activeProceduralCount -
      proceduralCount
    const budget = { limit: maxTokens, used, truncated: withheldCount > 0 }
    return {
      systemPromptSection,
      retrievedMemories: recalled,
      proceduralCount,
      withheldCount,
      budget,
      degraded,
      snapshot: snapshotFor(
        systemPromptSection ?? "",
        [...recalled, ...procedural.memories],
        budget,
        degraded
      ),
    }
  } catch {
    const budget = { limit: maxTokens, used: 0, truncated: false }
    return {
      systemPromptSection: null,
      retrievedMemories: [],
      proceduralCount: 0,
      withheldCount: 0,
      budget,
      degraded: true,
      snapshot: snapshotFor("", [], budget, true),
    }
  }
}
