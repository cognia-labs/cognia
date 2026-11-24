/**
 * The scored document the package's downstream steps share: retrieval
 * grading, guardrails, citation formatting and context assembly.
 *
 * Ranking itself is not here. The host ranks every domain once, on the shared
 * retrieval kernel (`lib/retrieval/rerank.ts`, ADR-0115 §12); this package only
 * reads the order and score it produced.
 */

export interface RerankResult {
  id: string
  content: string
  metadata?: Record<string, unknown>
  originalScore?: number
  rerankScore: number
  relevanceExplanation?: string
}
