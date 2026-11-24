// The `retrieval-domain` collection port (ADR-0115 §12, ADR-0250 §14): one
// member per retrieval domain (workspace knowledge, knowledge bases, the
// Digital Twin; the code domain and memory join later). The `retrieval`
// module reads the members with `loadPortCollection("retrieval-domain")` and
// is the only reader, so no domain imports another and the retrieval module
// imports none of them.
//
// P2 uses it for one thing: when what the corpora are indexed with changes
// (embedding model or vector backend), every corpus is rebuilt from its stored
// originals. A member lists its corpora and rebuilds one on request; the
// retrieval module queues and drains the rebuilds (`lib/retrieval/reindex.ts`).

export type RetrievalDomainId = "project" | "kb" | "twin"

/** One rebuildable corpus: a workspace, a knowledge base, a twin. */
export interface RetrievalDomainCorpus {
  /** `${corpusPrefix}${id}`, e.g. `project:<projectId>`; unique across domains. */
  corpusId: string
}

export type RetrievalRebuildOutcome =
  /** The corpus was re-indexed from its originals. */
  | { status: "rebuilt"; sources: number; failed: number }
  /** The rebuild was handed to the domain's own worker (the twin's ingest queue). */
  | { status: "queued"; sources: number }
  /** The corpus no longer exists. */
  | { status: "gone" }

export interface RetrievalDomainPort {
  domain: RetrievalDomainId
  /** The prefix every corpus id of this domain starts with, `"<domain>:"`. */
  corpusPrefix: string
  /** Every corpus this domain holds. */
  listCorpora(): Promise<readonly RetrievalDomainCorpus[]>
  /**
   * Rebuild one corpus from its stored originals under the current retrieval
   * settings: keyword rows always, vectors when an embedding is configured.
   */
  rebuildCorpus(corpusId: string, signal: AbortSignal): Promise<RetrievalRebuildOutcome>
}

declare module "@/lib/modules/ports" {
  interface PortCollectionMap {
    "retrieval-domain": RetrievalDomainPort
  }
}
