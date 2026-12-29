# @cognia/memory

Framework-agnostic **long-term memory core** for Cognia — extracted from `lib/memory/` (ADR-0069).

This package holds the **dependency-injected, pure-algorithmic** half of the memory subsystem. It has
**zero `@/` app imports**: every DB / LLM / settings coupling is supplied by the caller through the deps
interfaces below. The app-side composition roots (`lib/memory/api/*`, `runtime/build-deps.ts`,
`lifecycle/*`, `write/*`, `external/*`) construct those deps from Dexie + the twin embedding backend and
call into this package.

## Entries

| Import                     | Holds                                                                  |
| -------------------------- | ---------------------------------------------------------------------- |
| `@cognia/memory`           | `createMemoryEngine()`, the turn policy, list filters and the wire row |
| `@cognia/memory/types`     | records, config, governance rows and the LLM port                      |
| `@cognia/memory/retrieve`  | ranking, eligibility and prompt assembly                               |
| `@cognia/memory/write`     | extraction, consolidation, import and the sensitivity gates            |
| `@cognia/memory/lifecycle` | belief, revisions, decay, compaction and lint                          |
| `@cognia/memory/eval`      | the labeled retrieval and end-to-end evals                             |

Deeper paths are not part of the package: `pnpm audit:package-boundaries` rejects them. An engine
instance owns its lexical-index cache and in-flight vector lookups; the host passes one vector work
budget to every engine it creates (`lib/memory/runtime/engine.ts`).

## What's here

- `extract/` — LLM extraction of durable user facts (`extractMemories(input, client)`)
- `consolidate/` — LLM-judged ADD/UPDATE/DELETE/CONFLICT/NOOP consolidation (`ConsolidateDeps`)
- `retrieve/` — hybrid BM25 + vector retrieval (`createMemoryRetriever().retrieve(input, MemoryRetrieverDeps)`) + scoring
- `forget/` — recency decay
- `control-plane/` — injection policy + contamination classification
- `runtime/apply-memory-context.ts` — the read-runtime system-prompt section builder (`ApplyMemoryContextDeps`)
- `procedural.ts`, `history-filter.ts`, `api/wire.ts` (external-surface row projection)
- `types/` — the `Memory` / governance type contracts and the provider-agnostic `LlmClient` contract

## Consumers

Resolved **from source** in dev/test/build via root `tsconfig.json` paths + `jest.config.ts`
moduleNameMapper (never from `dist`). `dist` is produced by `tsup` only to prove standalone compilation.
