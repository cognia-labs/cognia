---
title: "0282 — The code index becomes a library others can embed"
description: "The Code Graph engine leaves the sidecar and becomes @cognia/code-index, an Apache-2.0 library that other products can embed. It is corrected inside this repository first and moves to its own repository when it meets a measured accuracy bar. CodeGraph serves as a comparison, not as a dependency. Code Graph stays off by default until an evaluation shows that it helps."
---

# ADR 0282 — The code index becomes a library others can embed

**Status:** Accepted (2026-12-29), being built. `docs/plans/2026-12-29-code-index-library.md` is the plan and records what is done.
**Date:** 2026-12-29
**Amends:** [ADR-0115](./0115-unified-memory-rag-infrastructure) §12 decision 3 (where the code engine lives, what a navigation tool may state as a fact, and a seventh navigation tool)
**Related:** [ADR-0268](./0268-daily-coding-drives-official-harnesses-through-one-converged-loop) (Code Graph is off by default, prompts stay small)

## Context

The engine in `sidecar/src/services/code-graph` has 21 source files and about 5,100 lines. The question was whether it should become its own library, and whether [CodeGraph](https://github.com/colbymchenry/codegraph), whose schema it was ported from, could replace it.

**The call graph is often wrong.** Both engines indexed the same 3,111 TypeScript files of this repository at `017d1fff4f`. The TypeScript compiler then checked every direct call of a named import that resolves to a function in another file of the sample.

| Result                 | Cognia | CodeGraph 1.6.7 |
| ---------------------- | -----: | --------------: |
| Calls checked          | 37,914 |          37,914 |
| Right file and name    | 36,534 |          37,910 |
| Wrong file             |    878 |               0 |
| No matching call edge  |    502 |               4 |

- The cause is one rule. `resolver-pass.ts` picks a target by name: the same file first, then exported symbols, then alphabetical order. It never reads the import.
- 57% of all call edges had more than one candidate. The tools show the chosen one as a plain result.
- The sample covers only this kind of call. It says nothing about methods, dynamic calls, Python or Rust.

**CodeGraph does not fit as a dependency.**
- Its package for one platform is 278 to 310 MB. The library part of it is about 178 MB.
- It declares Node `>=20 <25`. Cognia requires Node 26.
- A host cannot pass in which files to index. Exclusions are read from a `codegraph.json` in the user's repository, and the index is always a folder directly under the project root.
- It does not index Markdown, which the code domain searches together with symbols.
- Its source has about 235,000 lines, 110,000 of them for resolving symbols, and one person wrote most of it. A fork could not keep up.

**The engine is almost free of the host.** It imports three small file system helpers and one LSP helper from the sidecar, and nothing from `@cognia/*`. A package built from it installed and ran on its own under Node and Bun.

**Its native dependency is not needed.** The engine is the only code that loads `better-sqlite3` at run time (26 MB). `node:sqlite` ran the same kind of full-text index in a worker thread on Node 24 and 26, on Bun 1.4.5 and in a compiled Bun executable. Node 22 works too, but prints an experimental warning.

## Decision

1. **The engine becomes a public library for products that embed code search.** Its name is `@cognia/code-index`, its repository `cognia-labs/cognia-code-index`. It ships an ES module and types. It has no command line tool and no MCP server.
2. **The library is licensed Apache-2.0.** The rest of Cognia stays AGPL-3.0. Parts ported from CodeGraph keep its MIT notice.
3. **It is corrected here first and moves afterwards.** The engine becomes `packages/code-index`, because the corrections change the engine and the retrieval tools together. It moves once decision 5 is met, and Cognia then uses a pinned npm version.
4. **CodeGraph is a comparison, never a dependency.** The accuracy check may run it. Shipped code does not load it, and users are not asked to install it.
5. **The first release has a measured bar for TypeScript and JavaScript.** On the compiler check above, no call may point to a wrong file, and at most 0.1% may lack an edge. Each of those must be reported as uncertain. Python and Rust keep search and definitions, and their call results say that coverage is partial.
6. **A guess is never shown as a fact.** Callers, callees and impact list and count only relations backed by an import, a scope or a declaration. Uncertain ones are reported apart, with their number and a few candidates. An empty answer therefore says whether it is reliable.
7. **A query waits only for changes it knows about.** Known changes are the paths the host reports and the events of the file watcher. A query waits up to about one second for them, then answers and names the files that are not up to date. Without known changes it answers at once and does not scan the repository. A full comparison runs at start, after a lost watcher event and when ignore rules change.
8. **The host decides what may be read and where the index lives.** It passes the root, the file rules and the cache location, all as serializable data, because the writer runs in a worker thread. Authorization, secret paths, sandbox scope, settings, sessions and ranking across domains stay in Cognia.
9. **The library uses built-in SQLite and supports Node 24 or later and Bun.** `better-sqlite3` leaves the sidecar, the CLI and the build scripts. Module resolution comes from existing libraries, `get-tsconfig` and `enhanced-resolve`, not from our own code. Both are plain JavaScript, so the library has no native file. (Changed on 2026-12-29: this was `oxc-resolver`, whose native file would have to ship for every platform in each distribution.)
10. **Code Graph stays off by default until it proves useful.** The same model does the same tasks with and without the index. The default changes only when no fewer tasks succeed, more navigation questions are answered correctly, and tokens or tool rounds fall by at least 15%.
11. **Three abilities follow the first release, one at a time.** Each gets its own release and its own evaluation, in this order:
    - **Related tests** become part of `codegraph_impact`. They come from static relations and only suggest an order. They never claim that other tests can be skipped.
    - **Checking uncertain relations** is a parameter of the callers and impact tools. The library defines the interface and Cognia answers with its language service. It starts only when the agent asks.
    - **A repository map** is the one new tool, `codegraph_map`. It is never added to the prompt automatically.
12. **Releases are made by hand on a local machine.** Continuous integration only tests. An automated release needs a separate decision.

## Consequences

- An agent can tell "nothing calls this" from "this could not be determined". Many callers that are listed today will move to the uncertain group, because they were guesses.
- Cognia keeps its own resolver. For TypeScript and JavaScript it has to cover aliases, workspace packages, re-exports, JSX and functions passed as values. Other languages stay behind CodeGraph.
- After the move, a change to both the engine and a tool needs a release and a version update. That is why the move comes after the corrections.
- A public library brings a stable interface, a changelog and issues from other people.
- Resolving in JavaScript costs about 4 s over the 175,000 imports of this repository, against 1.4 s with `oxc-resolver`. That is 2% of its first build.
- Existing index files are rebuilt once. The index is a derived cache, so nothing is migrated.
- The npm organization `cognia` does not appear to exist yet. If the name cannot be registered, decision 1 needs another package name.

## Alternatives considered

- **Use the CodeGraph SDK as the engine.** Rejected for the size, the supported Node versions, the missing control over files and the missing Markdown. Its results stay the reference to measure against.
- **Fork the TypeScript, Python and Rust parts of CodeGraph.** Rejected: the resolver is too large to maintain and changes too often to merge.
- **Remove the engine and leave code navigation to MCP servers that users install.** Rejected: the code domain would lose the shared search over code and Markdown and the control over which files are read.
- **Keep the engine as an internal package for good.** This would be enough if only Cognia used it. Rejected because the library is meant for other products too.
- **Create the repository first and correct it there.** Rejected: most corrections change both sides, and each would need a release before Cognia could use it.
- **Rewrite the engine in Rust, or add vector search.** Rejected for now: neither fixes a wrong target or an index that is updated too broadly.
