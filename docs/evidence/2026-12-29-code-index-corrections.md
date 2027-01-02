# Evidence ledger: Code index corrected in place

- Status: verified on macOS arm64; Linux and Windows open
- Lane: deep
- Created: 2026-12-29
- Updated: 2026-12-29
- Related: ADR-0282 (`docs/content/docs/en/adr/0282-the-code-index-becomes-a-library-others-can-embed.md`), plan `docs/plans/2026-12-29-code-index-library.md` (WP3, WP4, WP5 and CI32). WP1 (CI01–CI03) landed before, in ddde8d462d.

## Original request

> 开始完整实现，注意先完成不影响其他正在修改文件的修改

The engine was corrected where it is, in `sidecar/src/services/code-graph`. The move to `packages/code-index` (WP2) touches the root manifest, the root lockfile and the workspace file, which other work was changing at the time.

## What changed

- **Targets.** A file's rows describe that file alone. A relation that leaves it is stored as a module, an export name and a path of members, and is followed when a question asks (`graph.ts`). Nothing is chosen by name any more. A relation that cannot be followed is reported apart, with the reason.
- **Updates.** A question waits only for paths a tool reported or the watcher named. Everything else is compared in the background.
- **Thread.** The whole index runs in its own thread (`index-worker.ts`): building, committing and answering. Before, only writing did, and a read from a cold disk could hold the session thread for up to 6 s.
- **Module resolution.** `get-tsconfig` reads the configuration and `enhanced-resolve` finds the file. The plan named `oxc-resolver`; its native file broke the packaged builds and would have had to ship for each platform in four distributions.
- **Retrieval.** Code hits keep the index's order. Notes say what an answer may be missing. `retrieval_search` takes a `code` filter.

## Accuracy

`node scripts/eval/benchmarks/code-index-accuracy.mjs`, 3,073 TypeScript files of this repository at `017d1fff4f`, checked against the TypeScript compiler.

| Calls                         |  Total |  Right | Wrong target | Not linked |
| ----------------------------- | -----: | -----: | -----------: | ---------: |
| Named import, all             | 37,287 | 37,287 |            0 |          0 |
| Named import, production code |  7,420 |  7,420 |            0 |          0 |
| Through an alias (`@/`)       |    721 |    721 |            0 |          0 |
| Import renamed                |    113 |    113 |            0 |          0 |
| Members (`store.get()`)       |  9,146 |  7,637 |            0 |      1,509 |

- The bar is 0 wrong and at most 0.1% missing for named imports. The comparison in the ADR counted 878 wrong and 502 missing of 37,914; it included test helpers outside this sample, so the totals differ.
- The 1,509 members are not linked because their receiver's type is not written down. They are reported as uncertain.
- The resolver alone was compared with TypeScript's own `resolveModuleName` over the imports of all TypeScript files in the working tree: 167,899 imports, no difference. It resolves the 175,351 imports of the repository in 3.7 s.
- This says nothing about dynamic calls, Python or Rust.

## Time and memory

`node scripts/eval/benchmarks/code-index-workers.mjs <directory>`, 272 files, median of 3 rounds after one warm-up. Apple M4 Pro, load average about 17. "Held up" is the longest delay of a 5 ms timer in the thread that asks.

| Runtime | Extraction threads | First question | Same question | After a reported edit of 26 files | After an edit only the watcher saw | Held up | Peak memory |
| ------- | -----------------: | -------------: | ------------: | --------------------------------: | ---------------------------------: | ------: | ----------: |
| Node    |                  0 |       1,250 ms |        5.6 ms |                             93 ms |                              12 ms |  7.3 ms |      687 MB |
| Node    |                  2 |       1,365 ms |        4.2 ms |                             81 ms |                               9 ms |  4.6 ms |      770 MB |
| Bun     |                  0 |       1,239 ms |        4.2 ms |                            100 ms |                              12 ms |  2.4 ms |      468 MB |
| Bun     |                  2 |       1,108 ms |        4.8 ms |                            141 ms |                              18 ms |  3.2 ms |      648 MB |

- Memory is that of the whole process with the benchmark in it.
- Extraction threads were removed afterwards. They were an experiment, off by default, and no packaged build could start them. On the 3,073 files a build took 12.5 and 16.3 s without them and 13.5 and 10.0 s with them, which is within the noise, for about 170 MB more.
- The whole repository (37,696 files, once): build 200 s, 535 MB on disk, questions 0.3–92 ms, held up 2 ms at most. Comparing everything after a restart took 11–16 s on a busy disk, in the background.

## Built-in SQLite

`node:sqlite` replaced `better-sqlite3` and `bun:sqlite` after the measurements above, so one binding serves Node and Bun.

- **Accuracy.** Same result for every row of the table above.
- **Cost.** Both bindings built the index of the 272 files in turn, 8 rounds each: 1,179 ms of CPU time with `better-sqlite3`, 1,204 ms with `node:sqlite`. A lookup by key went from about 2 to 3.4 µs.
- **A trap.** `run()` in `node:sqlite` also reads the last inserted row's number and throws when a JavaScript number cannot hold it. Deleting from an FTS5 table leaves such a number, so indexing a changed file again failed. Statements that write now read numbers as `BigInt`. `store.test.ts` fails without that.
- **Compiled executable.** A Bun 1.4.5 executable of the same engine and worker entries, run outside the repository with an empty environment, built an index in its own thread and answered from an edit.
- **Left.** `cli/package.json` still declares `better-sqlite3` as an optional dependency, and the root workspace file still allows its build. Nothing loads it. Both go with the root lockfile.

## Audit items

| Items            | Result                                                                                                                                                     | Shown by                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| CI04–CI08, CI26  | Fixed. Imports, aliases, re-exports, scopes and types decide the target; calls, renders, references, types, bases, imports and exports are kept apart      | `graph.test.ts`, `extract-typescript.test.ts`, accuracy benchmark |
| CI09, CI11, CI30 | Fixed. Uncertain relations, files not up to date, files left out and files read in part are part of every answer                                           | `tools.test.ts`, `coverage.test.ts`, `code-search.test.ts`        |
| CI10             | Fixed. The index's order is kept; other domains are fused by rank                                                                                          | `code-domain.test.ts`, `search.test.ts`                           |
| CI12             | Fixed. A grammar that does not load is not recorded as a result                                                                                            | `index-writer.test.ts`                                            |
| CI13, CI14, CI16 | Fixed. With nothing reported, a question reads no file and lists no directory; a new file changes no other file's rows                                     | `index-service.test.ts`, `index-writer.test.ts`                   |
| CI15             | Fixed. A build under way answers from what is there and says so                                                                                            | `index-service.test.ts`                                           |
| CI17             | Fixed. Status counts files only; the file list has pages                                                                                                   | `tools.test.ts`, `store.test.ts`                                  |
| CI18             | Fixed. Candidates and snippets are made in the index's thread, and candidates are looked up as they are needed                                             | `index-worker.test.ts`, `search.test.ts`                          |
| CI19, CI20       | Fixed. A replaced index file is noticed on both sides; one question sees one state                                                                         | `index-service.test.ts`, `store.test.ts`                          |
| CI21             | Fixed. A watcher that ends makes the next question compare again                                                                                           | `index-service.test.ts`, `watcher.test.ts`                        |
| CI22–CI24        | Fixed. Recovered syntax marks the file, arrow functions keep their documentation and modifiers, places have columns                                        | `extractor.test.ts`, `extract-typescript.test.ts`                 |
| CI27             | Fixed. Ignore files count as git counts them; links and credentials are never read                                                                         | `source-files.test.ts`                                            |
| CI28, CI29, CI31 | Fixed. Words inside Chinese text and identifiers are found, a long section answers with the part that matched, an error of the full-text index is an error | `search-text.test.ts`, `code-search.test.ts`                      |
| CI32             | Fixed. The benchmark takes its files from git and measures the index as a host uses it, with thread and watcher                                            | `code-index-workers.test.mjs`                                     |
| CI33             | Fixed. Default, on, off, no directory and each host are tested; the default stays off                                                                      | `code-domain.test.ts`                                             |
| CI34             | Fixed. A cancelled search stops waiting and working; a shared build goes on                                                                                | `index-worker.test.ts`, `code-search-backend.test.ts`             |
| CI35             | Fixed. Two first builds run at a time; indexes over the limit close when their work ends                                                                   | `code-search.test.ts`                                             |
| CI37             | Fixed. `retrieval_search` limits code by path, language, kind and tests before hits are chosen                                                             | `agent-tools.test.ts`, `store.test.ts`                            |
| CI25             | Out of scope. Python and Rust are marked as partly followed, and an empty relation list in them says so                                                    | `tools.test.ts`                                                   |

## Open

- **Linux and Windows.** The watcher's Linux path (one watch per directory) ran against a fake file system only; its real-event test runs on Linux.
- **Distributions.** The npm layout was started from a staged directory and answered a search with the index in its own thread. The desktop bundle, the full Bun release and the Host archive were not built again after this change. The last two cannot be at present: they stage the native agent bridges, whose sources changed since `sidecar/native-agents/pins.json` was written.
- **An agent's real use.** Whether Code Graph helps an agent is the evaluation of WP7.
