/**
 * Digital Twin system-prompt context contribution (ADR-0250): replaces the
 * base system prompt for twin-bound agents so the agent responds using the
 * person's distilled knowledge, style, and playbooks.
 *
 * Execution behavior:
 * - Placed in the `identity` slot so it replaces (rather than appends to) the
 *   agent's default base system prompt and omits the standard persona section.
 * - Retrieved chunks and style few-shot examples are returned under
 *   `cacheSplit.dynamic` so prompt-cache optimization keeps the static prefix
 *   cacheable across turns.
 * - Runs before other context contributions and exposes its redacted chunk
 *   texts via `ctx.kernelRetrieval.identityTexts` so memory recall skips
 *   duplicate excerpts.
 * - Active only when the agent has a `twinId` and a non-empty `hostDeps.twinQuery`
 *   (withheld by the send resolver when personal history access is disallowed).
 * - Searches twin chunks via the shared retrieval kernel using either the
 *   caller-supplied vector search path (`hostDeps.twin`) or retrieval settings
 *   (falling back to keyword-only when no embedding model is configured),
 *   wrapping the reranker with `hostDeps.twinRerankerGuard` for personal
 *   visibility filtering.
 * - Never throws: PII-leaking output is dropped locally (and rechecked by the
 *   kernel PII gate), timeouts count as failures, and every attempt is logged
 *   to the twin injection log shown in Settings.
 */

import { hasNoLeakingPiiDeep } from "@cognia/redact"
import type { TwinRuntimeDepsForBuild } from "@/types/modules/ports/retrieval-runtime"
import type { ContextContribution } from "@/lib/modules/manifest-types"
import { estimateFallbackTokens } from "@/lib/ai/tokens/fallback-estimator"
import type { TwinIdentitySources } from "@/types/twin/context-sources"

declare module "@/lib/modules/manifest-types" {
  interface ContextHostDepsMap {
    /** Caller-resolved vector search dependencies for twin retrieval, when available. */
    twin: TwinRuntimeDepsForBuild
    /** Wraps the twin reranker so personal chunks are scored only when visibility allows. */
    twinRerankerGuard: (
      reranker: TwinRuntimeDepsForBuild["reranker"]
    ) => TwinRuntimeDepsForBuild["reranker"]
    /** Turn query text used for twin retrieval; skipped when absent or blank. */
    twinQuery: string
    /** Invocation source recorded in the twin injection log (chat, team, workflow, connector). */
    twinInjectSource: string
  }
}

/** Maximum wall-clock duration allowed by the kernel for twin identity retrieval. */
export const TWIN_IDENTITY_DEADLINE_MS = 15_000
/**
 * Internal timeout slightly shorter than `TWIN_IDENTITY_DEADLINE_MS` so the
 * injection log records timeouts before the kernel discards the late result.
 */
const TWIN_RETRIEVAL_BUDGET_MS = TWIN_IDENTITY_DEADLINE_MS - 1_000

class TwinRetrievalTimeout extends Error {
  constructor() {
    super(`twin retrieval took longer than ${TWIN_RETRIEVAL_BUDGET_MS} ms`)
  }
}

function withinBudget<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const budget = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TwinRetrievalTimeout()), TWIN_RETRIEVAL_BUDGET_MS)
  })
  return Promise.race([work, budget]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

export const contributions: readonly ContextContribution[] = [
  {
    id: "identity",
    cache: "turn",
    slot: "identity",
    deadlineMs: TWIN_IDENTITY_DEADLINE_MS,
    produce: async (ctx) => {
      const character = ctx.agent
      const twinId = character?.twinId
      const deps = ctx.hostDeps.twin
      const guardReranker = ctx.hostDeps.twinRerankerGuard
      const query = ctx.hostDeps.twinQuery
      if (!character || !twinId || !query?.trim()) return null
      const [{ applyTwinContext }, { recordTwinInject }] = await Promise.all([
        import("./runtime/apply-twin-context"),
        import("./runtime/inject-log"),
      ])
      const source = ctx.hostDeps.twinInjectSource ?? "chat"
      const startedAt = Date.now()
      let result: Awaited<ReturnType<typeof applyTwinContext>>
      try {
        result = await withinBudget(
          applyTwinContext({
            character,
            userMessage: query,
            ...(ctx.query.embedding ? { precomputedQueryEmbedding: [...ctx.query.embedding] } : {}),
            ...(deps ? { deps } : {}),
            ...(guardReranker ? { guardReranker } : {}),
            ...(ctx.session?.id ? { sessionId: ctx.session.id } : {}),
          })
        )
      } catch (error) {
        if (!(error instanceof TwinRetrievalTimeout)) throw error
        // A retrieval past its budget counts as a failure: the base prompt stays.
        await recordTwinInject({
          ts: Date.now(),
          twinId,
          source,
          applied: false,
          degraded: true,
          degradedReason: "timeout",
          chunkCount: 0,
          styleSampleCount: 0,
          tokensApprox: 0,
          durationMs: Date.now() - startedAt,
          ...(ctx.session?.id ? { sessionId: ctx.session.id } : {}),
        })
        return null
      }
      const applied = result.applied
      const blocked = Boolean(
        applied &&
        !hasNoLeakingPiiDeep(applied.cacheSegments ?? { systemPrompt: applied.systemPrompt })
      )
      // Recorded before the section is placed; diagnostic only, so a logging
      // slip never undoes the identity.
      await recordTwinInject({
        ts: Date.now(),
        twinId,
        source,
        applied: Boolean(applied && !blocked),
        degraded: blocked || (result.degraded ?? false),
        degradedReason: blocked ? "prompt-pii-blocked" : (result.degradedReason ?? null),
        chunkCount: result.retrievedChunks?.length ?? 0,
        styleSampleCount: result.selectedStyleSamples?.length ?? 0,
        tokensApprox: applied && !blocked ? estimateFallbackTokens(applied.systemPrompt) : 0,
        durationMs: Date.now() - startedAt,
        chunkIds: result.retrievedChunks.map(({ chunk }) => chunk.id),
        chunkScores: result.retrievedChunks.map((chunk) => chunk.score),
        styleSampleIds: result.selectedStyleSamples.map((sample) => sample.id),
        ...(ctx.session?.id ? { sessionId: ctx.session.id } : {}),
      }).catch(() => undefined)
      // A prompt that leaks PII shapes nothing: no identity, no sources.
      if (blocked) return null
      // Always reported when the runtime ran with something to show (even
      // degraded), so the UI can say the reply skipped retrieval.
      const reported =
        result.retrievedChunks.length > 0 ||
        result.selectedStyleSamples.length > 0 ||
        result.degraded
      const sources: TwinIdentitySources = {
        twinId,
        retrievedChunks: result.retrievedChunks,
        selectedStyleSamples: result.selectedStyleSamples.map((sample) => ({
          id: sample.id,
          contextLabel: sample.contextLabel,
          summary: sample.summary,
          tone: sample.tone,
        })),
        degraded: result.degraded,
        ...(result.citations ? { citations: result.citations } : {}),
      }
      return {
        text: applied?.systemPrompt ?? "",
        ...(applied?.cacheSegments ? { cacheSplit: applied.cacheSegments } : {}),
        handoff: result.retrievedChunks.map(({ chunk }) => chunk.contentRedacted),
        ...(reported ? { sources } : {}),
      }
    },
  },
]
