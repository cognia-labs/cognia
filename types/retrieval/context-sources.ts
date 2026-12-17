// The retrieval module's entry in `ContextSourcesMap` (ADR-0250 §14 `context`
// amendment): what the turn's automatic retrieval (the `retrieval` prompt
// slot) reports for the UI. Kept apart from `types/retrieval/settings.ts` so
// the augmentation of a host module never reaches a declaration that shared
// code imports.

import type { RetrievalDegradeCode } from "@cognia/rag/retrieval-kernel"
import type { RetrievalDomainSourcesMap } from "@/types/modules/ports/retrieval-domain"

/**
 * `SendOptions.contextSources["retrieval.search"]`: one ranking over the
 * workspace knowledge and the agent's knowledge bases, under one budget.
 * Each domain reports its excerpts in its own shape; a domain with no hits
 * this turn is absent.
 */
export interface RetrievalSearchSources extends Partial<RetrievalDomainSourcesMap> {
  /** The shared budget and what the excerpts took of it. */
  budget: { limit: number; used: number; truncated: boolean }
  /** True when the answer is worse than the corpus allows (vector search path down, say). */
  degraded: boolean
  /** Why the search was partial or degraded, in kernel terms. */
  reasons: RetrievalDegradeCode[]
}

declare module "@/lib/modules/manifest-types" {
  interface ContextSourcesMap {
    "retrieval.search": RetrievalSearchSources
  }
}
