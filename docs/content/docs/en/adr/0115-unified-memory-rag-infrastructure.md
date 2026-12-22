---
title: "ADR-0115: Unified Memory and RAG Infrastructure"
description: One safe retrieval kernel and recoverable control plane shared by Memory, Twin, Project Knowledge, Knowledge Base, and External RAG.
---

# ADR-0115: Unified Memory and RAG Infrastructure

## Status

Accepted (2026-08-13). This is a Heavy ADR. Rollout is phased and each phase has an independent kill switch, compatibility boundary, validation gate, and rollback exercise.

Amended 2026-11-09 (§11, recovery semantics) and 2026-11-24 (§12, one retrieval entry with code as a domain; it replaces the compatibility paragraph of §3 and the External RAG domain).

## Context

Cognia has five retrieval domains: learned Memory, Digital Twin, Project Knowledge, Knowledge Base, and External RAG. They intentionally have different ownership, authorization, retention, review, and presentation semantics. They nevertheless duplicated query embedding, lexical search, vector fusion, retry behavior, indexing lifecycle, and diagnostics.

The duplication created security and reliability gaps:

- provider locality was sometimes inferred from the vector backend rather than the embedding provider;
- some chat and workflow paths embedded raw queries outside the PII boundary;
- vector failure could be indistinguishable from an empty corpus;
- Project, KB, and Twin indexing could delete the serving generation before replacement succeeded;
- Memory jobs collapsed no-output, skipped, and successful work into `completed`;
- traces and caches had no common content-free identity or retention policy;
- procedural findings could reach retrieval before explicit review;
- legacy governance defaults represented unknown values as known values.

The domains must not be merged into one entity model. Memory is governed learned state, Twin is a curated personal corpus, Project Knowledge follows workspace trust and source snapshots, KB has explicit source management, and External RAG is a compatibility bridge. They share infrastructure, not business identity.

## Decision

### 1. Canonical profile and provider locality

`RetrievalProfileV1` is the stable configuration boundary. It records the embedding provider/model, vector backend, query budget, expansion/rerank choices, and safety policy. Its canonical SHA-256 fingerprint is independent of object key order. A changed fingerprint requires a new index generation; it never mutates a serving generation in place.

Provider locality comes only from `@cognia/provider-embedding/embedding-catalog`. `native-local`, `local-openai`, and `browser` providers are local. Bedrock and hosted providers are remote even when the vector database is local.

### 2. One outbound embedding gateway

Every application-owned query/document embedding crosses `SafeEmbeddingGateway`.

- Remote providers always receive a redacted projection and fail closed if the post-redaction scanner still detects PII.
- A local provider receives original text only when the profile explicitly allows it; the default is still redaction.
- Cache identity is `provider:model:SHA256(safeText)`. Cache entries, results, jobs, and traces never contain the text.
- Empty, non-finite, or dimension-mismatched embeddings are rejected before vector search.

Query expansion, provider reranking, and the final assembled provider prompt must use the same locality/redaction/fail-closed rule. Retrieved data is always placed behind a data-only trust boundary.

### 3. One compositional retrieval kernel

`@cognia/rag` owns the only fusion and budget orchestration kernel. A request contains reader scope, eligible domains, query, budgets, optional precomputed safe embedding, and cancellation. Domain adapters own only authorization joins, source-specific scoring fields, encrypted content resolution, and UI mapping.

The kernel runs lexical retrieval regardless of vector availability. Vector absence, embedding failure, timeout, or dimension mismatch returns an explicit BM25 partial/degraded result with a machine-readable reason. It cannot masquerade as a normal empty result.

The old `RAGRuntime`, `RAGPipeline`, workflow node, plugin API, MCP, RPC, and companion contracts remain compatibility façades. They delegate into the profile/gateway/kernel/control-plane services without changing their public signature during the compatibility window.

> **Superseded 2026-11-24 by §12.** There is no compatibility window. `RAGRuntime`, `RAGPipeline` and the other uncalled modules are removed, and the old workflow, MCP and agent entries are replaced by the `retrieval_*` entry.

### 4. Content-free traces

`RetrievalTraceV1` stores only query hash, profile fingerprint, generation id, candidate/hit ids, component scores, exclusion reasons, cache state, budget, latency, and grounding counts. It forbids query text, content, paths, and user identifiers. Trace writes reject content-bearing field names.

Successful/no-output jobs and traces are retained for 30 days and capped at 20,000 rows per profile. Failures, quarantine, and safety events retain for 90 days. Content-free audit retains for 180 days.

### 5. Generation-based indexing

Each corpus/profile pair builds a new `IndexGeneration` through:

`staging → validating → active → retiring`, with `failed` as a terminal branch.

Validation records count, content hash, and vector dimension. A transaction changes the active pointer and retires the previous generation. A failed generation never changes the pointer. Cloud stores use a generation namespace or mandatory metadata filter. Project source snapshots advance only after activation.

### 6. Durable shared jobs

`RetrievalJob` and `MemoryJob` use:

`queued | running | retry_wait | succeeded | no_output | skipped | failed | cancelled`.

Claims are leased, heartbeated, attempt-bounded, deduplicated, cancellable, and recoverable after lease expiry. Retry scheduling uses exponential backoff. A terminal policy denial is `skipped`, an extractor with no durable result is `no_output`, and exhausted transient work is `failed`; none is reported as success.

Memory consolidation is serialized by profile + scope + namespace. Memory mutation, evidence attachment, and audit projection must commit atomically. Reconciliation detects orphan vectors, missing chunks, and invalid active pointers.

### 7. Memory governance and multi-agent isolation

Global `useMemory` and `learnFromChats` values are defaults. A session `inherit/on/off` override may enable or disable them. Hard gates remain `enabled`, temporary mode, agent operation/scope permissions, external-context policy, and `autoExtract`.

Automatic writes default to workspace when a project exists, otherwise global. Character, agent, branch, or path narrowing requires an explicit applicability rationale. Every read carries project, agent, Git branch, and normalized workspace-relative path.

User-authored and assistant/tool evidence carry distinct roles. Assistant output is never represented as a user assertion. Agent and external-agent findings start as private, untrusted inbound drafts. Shared Memory requires supervisor policy or explicit user promotion.

Unreviewed procedural rows migrate to `pending_instruction` and are never retrieved. Acceptance may promote them to verified instruction, disabled Skill, or Workflow using the existing inbound draft/materializer path.

Ranking uses relevance, recency, importance, confidence, provenance, feedback, staleness, review, and contamination. Expired, conflicted, quarantined, and pending procedural rows are hard-excluded.

### 8. Encryption and device keys

Canonical content, safe projections, evidence excerpts, and lexical segments persist only as `EncryptedContentEnvelopeV1`: AES-256-GCM with key id, random 96-bit IV, ciphertext, and AAD hash. A profile DEK is distinct from pairing/signing keys.

Each device generates a wrapping key in its native protection boundary: OS keyring on Desktop, SecureStorage on Mobile, configured secret store on Headless, and unlocked Browser Vault on Web. Locked Browser Vault is an explicit locked state; plaintext fallback is prohibited.

Sync transports ciphertext envelopes only. A client without the key protocol receives `upgrade_required`. Portable backup wraps the DEK using the existing backup passphrase/key. Plaintext export is a separate, confirmed, audited action.

### 9. Authorization, trust, and deletion

Source authorization and workspace trust are evaluated before scoring. Revocation immediately removes a source from eligibility, then retires its generation and asynchronously cascades vector/cache cleanup. Retrieved chunks carry trust and contamination. Prompt-injection-risk chunks are quarantined without altering canonical content.

Deletion cascades domain entity, source/chunk/evidence references, encrypted index/cache rows, and a sync tombstone. Tombstones remain until every known device acknowledges them, then at least 30 more days. Audit retains only content-free, de-identified events.

### 10. Grounding and compaction continuity

RAG answers produce claim-to-chunk support and exact offsets. Interactive chat annotates unsupported claims after streaming. Automation, external sends, and high-risk paths block or safely retry below their grounding threshold.

Compaction reuses working set, boundary, undo, and Optical Archive. `CompactionCheckpointV1` records goal, completed work, active state, decisions/rationale, evidence refs, blockers, next steps, constraints, do-not-repeat items, exact reinjection versions, and token counts. Resume/fork/model-switch deterministically re-injects policy, verified instruction, working set, selected Skills, and eligible Memory/RAG within budget.

### 11. Recovery semantics, made precise (2026-11-09 amendment)

A memory support audit (`docs/evidence/2026-11-08-memory-support-audit.md`)
reproduced jobs that reported failure as `no_output`, retried past their
budget, or wrote after their source was gone. §6 and §7 now mean:

- **A failure is not an empty result.** Turn extraction raises a typed
  `MemoryExtractionError` for a provider error, malformed output, or a
  consolidation failure, and the job takes the `retry_wait` path to `failed`.
  `no_output` is reserved for a model that found nothing and for the
  intentional gates (disabled, inbound provenance, not salient, PII-unsafe).
- **One attempt budget.** Every claim, whether fresh, a scheduled retry, or
  expired-lease recovery, consumes `attempt`; claim, reclaim and failure
  handling all stop at `maxAttempts`. A lease that expired but was not
  reclaimed may still settle: staleness is defined by the fencing epoch, and
  a stale epoch is refused.
- **Deduplication includes waiting jobs.** A same-key job in `retry_wait` is
  active, so the daily vector reconcile is not queued twice.
- **Hard gates are checked when a job runs, not when it was queued.**
  Text-writing kinds (turn extraction, session distillation, project mining,
  lifecycle sweep) skip under `enabled: false` or temporary mode. Vector
  reconcile only cleans up then, and claim revalidation (which only revokes
  support) still runs.
- **Canonical writes are fenced by their source.** A durable extraction
  re-checks, inside the transaction that writes memory, that its claim epoch
  is current, the job was not cancelled, and the session and the messages
  the extractor actually read still exist. A source deleted during the model
  call leaves no memory, evidence or vector. Evidence and audit commit with
  the mutation.
- **Vectors carry a receipt.** `Memory.vectorTextHash` is the hash of the
  text a vector was built from, written only after a successful upsert and
  cleared by every text change. Reconciliation re-embeds rows whose receipt
  is missing or stale (at most 500 per run, under the existing visibility
  and PII gates), so a failed upsert cannot leave an old embedding vouching
  for new text. The receipt certifies one device's index: account sync
  classifies it `local` and paired sync strips it from plaintext metadata.
- **Relevance has an absolute floor.** Vector hits with cosine ≤ 0 are
  dropped before fusion, and a hit found only by the vector leg cannot score
  above its raw cosine; rank normalization alone no longer lifts an
  unrelated singleton to relevance 1. Query expansion gates on the expanded
  query's meaningful terms, still rejecting stopword-only matches.

### 12. One retrieval entry, with code as a domain (2026-11-24 amendment)

A review of every retrieval path on 2026-11-24 found that §3 had not
happened. The plan is `docs/plans/2026-11-24-unified-retrieval-implementation.md`.

- **Only one path used the kernel.** `createRetrievalKernel` served the
  Knowledge Base lexical path and nothing else. Project Knowledge, Twin, the
  Knowledge Base vector path and External Bridge each ran their own loop.
  Between them they used five fusion weightings and three LLM rerankers.
- **The compatibility façades protected nothing.** Fourteen `@cognia/rag`
  modules (about 5,700 lines) had no caller, `RAGRuntime` and `RAGPipeline`
  among them.
- **Knowledge ingest depended on the Twin.** Project Knowledge and the
  Knowledge Base built their vector dependencies from the Twin runtime
  settings, gated on `workerEnabled`, which defaults to `false`. With default
  settings, workspace files were silently not ingested and Knowledge Base
  imports failed with "backend unavailable".
- **Code Wiki (`lib/wiki/`) indexed only this repository.** Its file filter
  was hard-wired to Cognia's own directories, it wrote an `embedding` field
  that nothing read, and five of its tables had no caller. It also rebuilt
  with regexes the import edges that Code Graph already extracts. The bundled
  RepoWiki plugin (ADR-0146) already covers human-readable repository wikis.
- **`vector_search` searched only its own writes.** It returned only what the
  agent had stored with `vector_add_document`, and it was off by default. It
  read its embedding settings from the plugin vector store
  (`stores/vector/vector-store.ts`), which saving the Twin runtime settings
  keeps in step.
- **Code Graph stood apart.** The sidecar's tree-sitter + SQLite FTS5 code
  index had no ADR and no shared entry with the document domains.

This amendment replaces the compatibility paragraph of §3 and the External
RAG domain:

1. **Domains.** The domains are `project`, `kb`, `twin`, `code` and `memory`.
   `external` is removed. External Bridge is a surface that serves the
   domains, not a corpus of its own.
2. **One pipeline.** Every domain retrieves through `createRetrievalKernel`.
   An adapter owns authorization, its lexical and vector candidates, content
   resolution and UI mapping. The kernel owns everything else, and each of
   these has exactly one implementation:
   - one RRF weighting;
   - the budget;
   - rerank;
   - corrective grading;
   - the trace and degrade reasons;
   - one hit and citation shape (`RetrievalHit`, `RetrievalCitation`).
3. **Code is a domain.** Its lexical leg is Code Graph's FTS5 search, run
   where the index lives: in the sidecar on the desktop, reached through a
   `feature_call` operation, and in-process in the CLI and Host.
   - **Markdown.** Code Graph also indexes the repository's Markdown, split by
     heading (a long section continues in parts cut between lines, and a
     search returns its best one), into the same FTS5 index. The domain builds
     no embeddings and no LLM-written articles.
   - **Navigation tools stay.** `codegraph_status`, `codegraph_node`,
     `codegraph_callers`, `codegraph_callees`, `codegraph_impact` and
     `codegraph_files` are dedicated tools, because walking the graph is not
     a ranking question.
   - **Opt in (ADR-0268 P4a, 2026-12-13).** Code Graph tools and
     automatic learning from chats default to off. Explicit preferences
     remain in effect. Standard mode keeps memory recall available.
   - **SQLite only.** SQLite is the only store. A corrupt or locked index is
     deleted and rebuilt once. If that also fails, the domain reports itself
     unavailable with the reason; it never switches to another ranking.
4. **Keyword-first ingest.** Every domain writes its lexical rows at ingest
   whether or not an embedding provider is configured. Vectors are added
   when one is. A profile change still starts a new generation (§1). The
   lexical index is cached per generation, not rebuilt per request.
5. **One configuration.** A `retrieval` module owns the shared settings and
   shows them on its own settings page:
   - embedding provider and model, vector backend, and their credentials;
   - rerank: lexical, AI SDK `rerank()` with a rerank model, or an LLM judge;
   - query expansion;
   - a shared topK and token budget.

   Twin, Project Knowledge, Knowledge Base and Memory all read it. Neither
   the Twin's own embedding override nor Memory's custom backend remains, and
   neither do the per-domain strategy selectors. The Twin worker toggle gates
   only Twin distillation. Each domain's on/off switch stays with its owner.
6. **When retrieval runs.**
   - **Project and Knowledge Base** are retrieved every turn into one prompt
     slot that shares one budget.
   - **Twin** stays in the identity slot, retrieved through the kernel.
   - **Code** is retrieved only when the agent asks.
   - **Memory** keeps its own slot. It also ranks its own hits: eligibility,
     stable keys, as-of history, per-type recency, source trust and belief
     stay in `@cognia/memory`. It joins the kernel as a member-ranked domain
     whose order the kernel keeps, fused by RRF with the other domains' when
     one search covers several. Memory's own LLM rerank and its `llmRerank`
     switch are removed; recall reranks with the shared reranker when the
     retrieval settings turn it on. A profile change re-embeds the memory
     vector collection.
7. **One agent entry.**
   - **Search.** `retrieval_search` takes `query`, `domains` and `topK`.
     Its domains are `project`, `kb`, `twin` and `code`.
   - **Reading.** `retrieval_list_sources`, `retrieval_read_outline`,
     `retrieval_read` and `retrieval_locate` read any document hit.
   - **Replaced tools.** These replace the `knowledge_*` readers and
     `codegraph_search`, `codegraph_context` and `codegraph_explore`.
   - **Twin text.** A Twin hit is always the redacted projection (ADR-0003
     §3), in the app and over MCP.
8. **The same entry everywhere.** It is available in:
   - the desktop runtimes;
   - the CLI;
   - engines reached through the tool host's `cognia-plugin-tools` server;
   - the External Bridge MCP server, which authorizes the domains with
     `retrieval:code`, `retrieval:project`, `retrieval:kb` and
     `retrieval:twin`. Enabling the bridge grants only code and project;
   - a workflow node, `retrieval.search`. Only this node can also search
     `memory`: personal memories and the run workspace's project records,
     read as the run under its trigger binding, optionally narrowed to one
     character and to memory types. It replaces `action.memory.recall`. The
     agent's `retrieval_search` and the External Bridge never search memory.
9. **Removed, with no compatibility layer.**
   - Code Wiki: `lib/wiki/` including Wiki Lint (ADR-0060 Phase 2), its
     tables, the `wiki-rebuild` and `wiki-lint` tasks, `wiki_search`,
     `wiki_read`, `rag_search`, and the `wiki:` and `rag:` scopes.
   - The `vector_*` agent tools. The vector store settings they read stay,
     because plugin `ctx.vector` uses them; they now follow the retrieval
     settings instead of the Twin settings.
   - The fourteen dead `@cognia/rag` modules.
   - The duplicated primitives: the Twin reranker, the corrective filter, the
     hand-written Cohere rerank, MMR and the adaptive reranker.
   - The Code Graph in-memory store.
   - The workflow nodes `knowledge.retrieve` and `action.twin.rag`.

   Indexes and configuration are rebuilt from the originals already stored.
   Nothing is migrated. The plugin `ctx.vector` namespace, RepoWiki, editor
   LSP, project text search and global search are unchanged.

Consequences:

- External Bridge has no retrieval tools between the removal phase and the
  phase that adds `retrieval_*`. This window was accepted.
- Memory moves onto the kernel last. It keeps its governance rules: retention
  never enters ranking (ADR-0202), and namespace isolation and review stay
  as they are.
- Real embedding providers are verified separately from the default keyword
  path.

## Storage and migration

Dexie v163 adds profiles, generations, active pointers, jobs, traces, encrypted content, tombstones, and a migration journal. Dexie v164 adds Memory governance indexes and migrates the job state model. Dexie v165 indexes derived RAG chunks by generation, v166 adds the shared rollout kill switch, and v167 indexes Memory updates for bounded Companion sync. Legacy confidence/expiry/staleness remains explicitly unknown. Legacy unreviewed procedural content becomes pending review.

Migration is journaled and resumable:

1. Add the schema.
2. Enable dual read. Compare the results.
3. Encrypt canonical content and lexical segments in bounded batches.
4. Backfill unknown governance fields without model inference.
5. Build new generations. Validate them.
6. Pass the quality gates.
7. Atomically switch reads and writes to the new generations.
8. Clear legacy plaintext only after verification.

Rollback changes only the active pointer and compatibility adapter. It never restores plaintext and never downgrades to a client that cannot decrypt the current envelope/key protocol. A single kill switch stops new-kernel reads, ingestion, and promotion while preserving decryption, export, deletion, reconciliation, and safe BM25 reads.

## Capacity and SLO

Desktop/Headless target 100,000 Memory history rows, 1,000,000 chunks, and 10 GB canonical content per profile. Web/Mobile use the same contracts with a bounded offline set and recent-hit cache; authenticated Desktop/Headless remains the online authority.

- hot BM25 p95 ≤ 150 ms;
- native hybrid p95 ≤ 500 ms;
- first context batch ≤ 700 ms;
- additional peak memory ≤ 512 MB;
- indexing never runs on the UI thread.

Timeout returns an explicit BM25 partial result.

## Consequences

Security and failure semantics are fixed once in shared infrastructure. Domain code becomes smaller but keeps its authorization and lifecycle ownership. Migration requires temporary dual storage and more control-plane rows. Encryption prevents ad-hoc IndexedDB inspection and makes key recovery/rotation part of product operation. Compatibility façades delay removal of duplicated public APIs until all surfaces prove parity.

## Verification

Required gates include locality and PII fail-closed tests, session override/scope tests, governance ranking/exclusion, job state and lease failure injection, generation switch failure, encryption/AAD/key rotation, revocation/deletion/tombstones, grounding, migration restart/rollback, fixed bilingual retrieval evals, scale/SLO tests, full coverage/type/lint/i18n/static-export/data-governance audits, plugin/companion contracts, build, and Web/Mobile/Tauri E2E.
