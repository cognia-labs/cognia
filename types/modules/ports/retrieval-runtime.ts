// The `retrieval-runtime` capability port (ADR-0115 §12, ADR-0250 §14): how
// the kernel reaches the retrieval module's shared adapters without importing
// a module. The send paths (the agent executor, chat rooms, plugin context
// providers) ask it for the vector search path a turn injects and embed queries
// through it. The `retrieval` module provides it.

import type { TwinRuntimeDepsForBuild } from "@/lib/claude/build-options"

export interface RetrievalQueryEmbeddingInput {
  /** The profile the embedding cache and PII gate key on, e.g. `project:<id>`. */
  profileId: string
  purpose: "query"
  embedding: TwinRuntimeDepsForBuild["embedding"]
  vectorBackend: NonNullable<TwinRuntimeDepsForBuild["vectorBackend"]>
}

export interface RetrievalRuntimePort {
  /**
   * The vector adapters a turn injects, or `undefined` while no embedding
   * model and vector backend are configured. Never throws.
   */
  vectorDeps(): Promise<TwinRuntimeDepsForBuild | undefined>
  /** Embed a query through the PII gate and the embedding cache. */
  embedQuery(text: string, input: RetrievalQueryEmbeddingInput): Promise<{ embedding: number[] }>
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "retrieval-runtime": RetrievalRuntimePort
  }
}
