/**
 * One memory engine: the retrieval state behind recall, and the two context
 * builders that read through it. Storage, models and the vector backend stay
 * with the caller and arrive per call through the deps interfaces.
 */

import {
  createMemoryRetriever,
  type MemoryRetriever,
  type MemoryRetrieverOptions,
} from "./retrieve/retriever"
import {
  applyMemoryContext,
  type ApplyMemoryContextInput,
  type ApplyMemoryContextResult,
} from "./runtime/apply-memory-context"
import {
  applyProjectContinuityContext,
  type ApplyProjectContinuityInput,
  type ApplyProjectContinuityResult,
} from "./runtime/project-continuity-context"

export type MemoryEngineOptions = MemoryRetrieverOptions

export interface MemoryEngine extends MemoryRetriever {
  /** Personal memory and standing instructions for one turn's system prompt. */
  applyContext(input: ApplyMemoryContextInput): Promise<ApplyMemoryContextResult>
  /** Facts observed about the project, rendered under their own heading. */
  applyProjectContinuity(input: ApplyProjectContinuityInput): Promise<ApplyProjectContinuityResult>
}

export function createMemoryEngine(options: MemoryEngineOptions = {}): MemoryEngine {
  const retriever = createMemoryRetriever(options)
  return {
    ...retriever,
    applyContext: (input) => applyMemoryContext(retriever, input),
    applyProjectContinuity: (input) => applyProjectContinuityContext(retriever, input),
  }
}
