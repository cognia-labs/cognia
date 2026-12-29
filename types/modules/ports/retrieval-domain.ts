// The `retrieval-domain` collection port (ADR-0115 §12, ADR-0250 §14): one
// member per retrieval domain (workspace knowledge, knowledge bases, the
// Digital Twin, code and long-term memory). The `retrieval`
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
//   domain), adds the vector search path when an embedding is configured, reranks and
//   budgets them. A domain whose ranking is its own hands over its hits already
//   ranked; the kernel keeps that order and fuses it with the other domains'
//   ranking. Memory does (recency, source trust, belief, the stable-key and
//   as-of rules, D33), and so does code, which is too large to hand over whole
//   and whose index weighs names against text (ADR-0282).
// - **Turn injection.** A member that joins the turn's automatic retrieval
//   (the `retrieval` prompt slot) says which scope the turn reads and how its
//   hits are labelled in the prompt and reported for the UI.
// - **Tools.** The retrieval module's `retrieval_*` tools ask each
//   member which scope a run's tools may search, how a hit is named and cited
//   in a tool result, and, for a domain whose sources can be read
//   progressively, for a reader over that scope.

import type { RetrievalCitation } from "@cognia/rag/retrieval-kernel"
import type { CodeGraphSearchRequest } from "@cognia/agent-config-types"
import type { RetrievalDegradeCode } from "@cognia/rag/retrieval-kernel"
import type { ContextTurnContext } from "@/lib/modules/manifest-types"
import type { AgentKnowledgeRetrievalSources, KnowledgeBaseSource } from "@/types/knowledge-base"
import type { ProjectKnowledgeRetrievalSources } from "@/types/project-knowledge"
import type { MemoryType } from "@cognia/plugin-contract/types/memory/memory"
import type { RetrievalDomainId } from "@/types/retrieval/domain"

export type { RetrievalDomainId }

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

/** Limits a code search before its best hits are chosen; what is absent does not limit it. */
export interface RetrievalCodeFilter {
  /** Files or directories, relative to the repository's root. */
  paths?: readonly string[]
  languages?: readonly string[]
  /** Symbol kinds, or `section` for Markdown. */
  kinds?: readonly string[]
  /** False leaves out test files. */
  tests?: boolean
}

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
  /**
   * A session's repository, through its Code Graph index: symbols and
   * Markdown sections. Searched only when an agent calls a tool.
   */
  code: {
    /** The session's working directory; the index is its repository's. */
    cwd: string
    /** The session's process sandbox, when it has one: the index stays inside it. */
    sandbox: CodeGraphSearchRequest["sandbox"] | null
    filter?: RetrievalCodeFilter
  }
  /**
   * One workflow run's read of long-term memory: personal memories and
   * the run workspace's project records, as far as the run may read them.
   * Only a workflow step selects it; the agent's `retrieval_*` tools never
   * search memory, which has its own prompt slot.
   */
  memory: {
    /** The run that reads; its trigger binding governs what it may read. */
    workflowRunId: string
    /** The run's execution run, which carries its verified reader and its personal marks. */
    executionRunId: string
    /** The trigger binding's session, when the run has one. */
    sessionId?: string
    /** The trigger binding's persona, whose memory policy governs the read. */
    policyCharacterId?: string
    /** Narrow the read to one character's namespace. */
    characterId?: string
    /** The run's workspace: its workspace memories and project records. */
    projectId?: string
    /** Only these memory types; every recalled type when absent. */
    types?: readonly MemoryType[]
  }
}

/** What a search asks a domain for, beyond its scope. */
export interface RetrievalSearchRowsRequest {
  /** The search's query, as the caller wrote it. */
  query: string
  /**
   * The most candidates a domain that searches its own index, without ranking
   * its rows, should hand over. A domain that hands over its whole scope
   * ignores the request; one that searches its own index hands over nothing
   * without it.
   */
  candidates: number
  /**
   * The most hits the search keeps. A domain that ranks its own rows hands
   * over at most this many.
   */
  topK: number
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
  /** The member's own score, in its own scale, when it ranks its rows (`ranked`). */
  score?: number
}

export interface RetrievalDomainRows {
  rows: readonly RetrievalSearchRow[]
  /**
   * Changes whenever the rows can: the keyword index built over them is cached
   * under it, so a turn over an unchanged corpus does not tokenize it again.
   */
  generationKey: string
  /**
   * The rows are the member's hits, best first, each with its `score`: the
   * kernel keeps this order instead of scoring them.
   */
  ranked?: true
  /** Why the member's own ranking is worse than its corpus allows (a vector search path timed out). */
  reasons?: readonly RetrievalDegradeCode[]
  /** What the rows may be missing and what to do about it, for the reader of the answer. */
  notes?: readonly string[]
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

/** Where a tool hit came from, as a tool result names it. */
export interface RetrievalToolHitSource {
  /**
   * The source a reading tool takes (`retrieval_read_outline`, `retrieval_read`,
   * `retrieval_locate`): a knowledge-base document, a workspace file, a twin
   * source, a repository file.
   */
  source: string
  /** A human-readable name; left out when it would leak PII. */
  title?: string
  /** Domain details a model needs to cite or follow the hit (lines, node kind, …). */
  details?: Readonly<Record<string, unknown>>
}

/** The run's reading budget, shared by every domain's reader (calls and characters). */
export interface RetrievalReadingBudget {
  /** Count one call; throws `RetrievalReadingError("call_budget_exhausted")` past the limit. */
  consumeCall(): void
  /** Characters still readable this run. */
  remainingChars(): number
  /** Debit characters read. */
  debitChars(count: number): void
  /** The per-call cap on characters returned. */
  readonly maxReadChars: number
  /** The most outline nodes one call returns. */
  readonly maxOutlineNodes: number
  /** What a result reports of the budget. */
  report(): { calls: number; maxCalls: number; readChars: number; totalReadChars: number }
}

/** A range a reading tool asks for: a hit, a section, pages or characters. */
export interface RetrievalReadRequest {
  signal?: AbortSignal
  source: string
  /** A hit id from `retrieval_search`: reads (or locates) that excerpt. */
  hit?: string
  /** Pin the revision a previous answer named. */
  generationId?: string
  documentVersion?: string
  sectionId?: string
  pageStart?: number
  pageEnd?: number
  charStart?: number
  charEnd?: number
  maxChars?: number
}

/**
 * Progressive reads over what one run's scope may read. Every call goes
 * through the run's budget; a refused read throws a `RetrievalReadingError`
 * (`@cognia/rag/reading-errors`) whose code the tool reports.
 */
export interface RetrievalDomainReader {
  listSources(request: {
    signal?: AbortSignal
    query?: string
    offset?: number
    limit?: number
  }): Promise<object>
  readOutline(request: {
    signal?: AbortSignal
    source: string
    generationId?: string
    offset?: number
    limit?: number
  }): Promise<object>
  read(request: RetrievalReadRequest): Promise<object>
  locate(request: RetrievalReadRequest): Promise<object>
}

/**
 * Wraps the rerank pass a search runs when a domain's rows are among those
 * scored, returning the same shape (a personal-visibility guard, say).
 */
export type RetrievalRerankerGuard = <R>(reranker: R) => R

/** A domain's part in the `retrieval_*` tools. */
export interface RetrievalDomainTools<D extends RetrievalDomainId> {
  /**
   * The scope this run's tools search and read; `null` when the domain sits
   * the run out (nothing bound, switched off), or the reason it cannot answer
   * here (no working directory, say).
   */
  scope(ctx: ContextTurnContext): RetrievalScopeMap[D] | { unavailable: string } | null
  /** Name and cite each kept hit for a tool result, by row id; a hit left out is not returned. */
  describe(
    hits: readonly RetrievalDomainHit[],
    scope: RetrievalScopeMap[D]
  ): Promise<ReadonlyMap<string, RetrievalToolHitSource>>
  /**
   * A reader over `scope` for one run, sharing its budget; absent (or `null`)
   * when the domain is searched only, or reading is off for this run.
   */
  reader?(
    scope: RetrievalScopeMap[D],
    ctx: ContextTurnContext,
    budget: RetrievalReadingBudget
  ): RetrievalDomainReader | null
  /** Session-stable guidance for this domain's hits, added to the tools' instructions. */
  guidance?: string
  /** How a search that scores this domain's rows must wrap its reranker this run. */
  rerankerGuard?(ctx: ContextTurnContext): RetrievalRerankerGuard | undefined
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
  /**
   * The rows a search over `scope` may score: the active generation,
   * authorized. A domain that cannot answer throws; a
   * `RetrievalDomainUnavailableError` (`lib/retrieval/domain-errors.ts`) says
   * why, and the search reports that reason.
   */
  searchRows(
    scope: RetrievalScopeMap[D],
    signal?: AbortSignal,
    request?: RetrievalSearchRowsRequest
  ): Promise<RetrievalDomainRows>
  /** Its part in the `retrieval_*` tools; absent: the tools never search it. */
  tools?: RetrievalDomainTools<D>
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
  | RetrievalDomainPortBase<"code">
  | RetrievalDomainPortBase<"memory">

// A workflow run's memory read. Only the external selection the
// `retrieval.search` node searches through sets it, so a conversation's
// `retrieval_*` tools and the External Bridge never reach memory.
declare module "@/lib/modules/manifest-types" {
  interface ContextHostDepsMap {
    memoryRead: RetrievalScopeMap["memory"]
  }
}

declare module "@/lib/modules/ports" {
  interface PortCollectionMap {
    "retrieval-domain": RetrievalDomainPort
  }
}
