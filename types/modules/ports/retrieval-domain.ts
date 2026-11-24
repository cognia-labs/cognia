// The `retrieval-domain` collection port (ADR-0115 §12, ADR-0250 §14): one
// member per retrieval domain (workspace knowledge, knowledge bases, the
// Digital Twin; the code domain and memory join later). The `retrieval`
// module reads the members with `loadPortCollection("retrieval-domain")` and
// is the only reader, so no domain imports another and the retrieval module
// imports none of them.
//
// A member does three things:
//
// - **Rebuild.** When what the corpora are indexed with changes (embedding
//   model or vector backend), every corpus is rebuilt from its stored
//   originals. A member lists its corpora and rebuilds one on request; the
//   retrieval module queues and drains the rebuilds (`lib/retrieval/reindex.ts`).
// - **Search.** Retrieval runs on one kernel (`lib/retrieval/search.ts`). A
//   member hands it the searchable rows of a scope, already authorized; the
//   kernel scores them by keyword (one BM25 index over every requested
//   domain), adds the vector leg when an embedding is configured, reranks and
//   budgets them.
// - **Turn injection.** A member that joins the turn's automatic retrieval
//   (the `retrieval` prompt slot) says which scope the turn reads and how its
//   hits are labelled in the prompt and reported for the UI.

import type { RetrievalCitation } from "@cognia/rag/retrieval-kernel"
import type { ContextTurnContext } from "@/lib/modules/manifest-types"
import type { AgentKnowledgeRetrievalSources, KnowledgeBaseSource } from "@/types/knowledge-base"
import type { ProjectKnowledgeRetrievalSources } from "@/types/project-knowledge"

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

/** What a search reads in each domain. */
export interface RetrievalScopeMap {
  /** A workspace's knowledge files; only files still in the workspace are searched. */
  project: {
    projectId: string
    fileIds: readonly string[]
    /** `KnowledgeFile.id` → display name, for labels and citations. */
    fileNames: Readonly<Record<string, string>>
  }
  /** Knowledge bases the run may read, each at its active (or pinned) revision. */
  kb: {
    knowledgeBaseIds: readonly string[]
    /** Pinned revisions per knowledge base; the active revision when absent. */
    revisionBindings?: Readonly<Record<string, readonly string[]>>
    /** Document-level authorization; a source it refuses is never scored. */
    authorizeSource?: (source: KnowledgeBaseSource) => boolean
  }
  /** One twin's corpus; hits carry the redacted text only. */
  twin: { twinId: string }
}

/** One searchable chunk, in the shape every domain hands the kernel. */
export interface RetrievalSearchRow {
  /** Unique within its domain: the chunk's vector document id. */
  id: string
  sourceId: string
  /** The text keyword search scores; the redacted copy when the domain keeps one. */
  keywordText: string
  /** The text a hit carries into the prompt and the sources. */
  content: string
  tokenCount: number
  /** The collection this row's vector lives in, when it has one. */
  vectorCollection?: string
  citation: RetrievalCitation
}

export interface RetrievalDomainRows {
  rows: readonly RetrievalSearchRow[]
  /**
   * Changes whenever the rows can: the keyword index built over them is cached
   * under it, so a turn over an unchanged corpus does not tokenize it again.
   */
  generationKey: string
}

/** A row the kernel kept, with its final score. */
export interface RetrievalDomainHit {
  row: RetrievalSearchRow
  score: number
}

/** A vector collection the search could not use this turn. */
export interface RetrievalVectorFailure {
  domain: RetrievalDomainId
  collection: string
  reason: "dimension-mismatch" | "retrieve-failed"
}

/** What each domain reports for the UI under `contextSources["retrieval.search"]`. */
export interface RetrievalDomainSourcesMap {
  project: ProjectKnowledgeRetrievalSources
  kb: AgentKnowledgeRetrievalSources
}

export type RetrievalInjectedDomainId = keyof RetrievalDomainSourcesMap

export interface RetrievalDomainPresentation<D extends RetrievalInjectedDomainId> {
  /**
   * Each kept hit's label in the prompt, by row id. A hit without a label is
   * left out of the prompt (its label would leak PII, say).
   */
  labels: ReadonlyMap<string, string>
  sources: RetrievalDomainSourcesMap[D]
}

export interface RetrievalDomainPortBase<D extends RetrievalDomainId> {
  domain: D
  /** The prefix every corpus id of this domain starts with, `"<domain>:"`. */
  corpusPrefix: string
  /** Every corpus this domain holds. */
  listCorpora(): Promise<readonly RetrievalDomainCorpus[]>
  /**
   * Rebuild one corpus from its stored originals under the current retrieval
   * settings: keyword rows always, vectors when an embedding is configured.
   */
  rebuildCorpus(corpusId: string, signal: AbortSignal): Promise<RetrievalRebuildOutcome>
  /** The rows a search over `scope` may score: the active generation, authorized. */
  searchRows(scope: RetrievalScopeMap[D], signal?: AbortSignal): Promise<RetrievalDomainRows>
}

/** A domain that joins the turn's automatic retrieval (the `retrieval` slot). */
export interface RetrievalInjectedDomainPort<
  D extends RetrievalInjectedDomainId,
> extends RetrievalDomainPortBase<D> {
  /** The scope this turn reads, or `null` when the domain sits this turn out. */
  turnScope(ctx: ContextTurnContext): RetrievalScopeMap[D] | null
  /** Label the kept hits for the prompt and build what the UI reports. */
  present(
    hits: readonly RetrievalDomainHit[],
    scope: RetrievalScopeMap[D],
    context: {
      failures: readonly RetrievalVectorFailure[]
      degraded: boolean
      /** The shared budget and what the turn's excerpts took of it. */
      budget: { limit: number; used: number; truncated: boolean }
    }
  ): Promise<RetrievalDomainPresentation<D>>
}

export type RetrievalDomainPort =
  | RetrievalInjectedDomainPort<"project">
  | RetrievalInjectedDomainPort<"kb">
  | RetrievalDomainPortBase<"twin">

declare module "@/lib/modules/ports" {
  interface PortCollectionMap {
    "retrieval-domain": RetrievalDomainPort
  }
}
