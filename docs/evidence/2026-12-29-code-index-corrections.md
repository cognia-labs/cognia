# Evidence ledger: Code index corrected in place

- Status: the library is verified on macOS, Linux and Windows; the host distributions on macOS arm64 only
- Lane: deep
- Created: 2026-12-29
- Updated: 2027-01-02
- Related: ADR-0282 (`docs/content/docs/en/adr/0282-the-code-index-becomes-a-library-others-can-embed.md`), plan `docs/plans/2026-12-29-code-index-library.md` (WP3, WP4, WP5 and CI32). WP1 (CI01–CI03) landed before, in ddde8d462d.

## Original request

> 开始完整实现，注意先完成不影响其他正在修改文件的修改

The engine was corrected where it was, in `sidecar/src/services/code-graph`, and moved to `packages/code-index` afterwards: the move touches the root manifest, the root lockfile and the workspace file, which other work was changing at the time. Since 2027-01-02 it is the npm package `@cognia/code-index`; `packages/code-index` is gone, and its tests and benchmarks are in the public repository. Commands below that name the old directory ran before that.

## What changed

- **Targets.** A file's rows describe that file alone. A relation that leaves it is stored as a module, an export name and a path of members, and is followed when a question asks (`graph.ts`). Nothing is chosen by name any more. A relation that cannot be followed is reported apart, with the reason.
- **Updates.** A question waits only for paths a tool reported or the watcher named. Everything else is compared in the background.
- **Thread.** The whole index runs in its own thread (`threaded-index.ts`): building, committing and answering. Before, only writing did, and a read from a cold disk could hold the session thread for up to 6 s.
- **Module resolution.** `get-tsconfig` reads the configuration and `enhanced-resolve` finds the file. The plan named `oxc-resolver`; its native file broke the packaged builds and would have had to ship for each platform in four distributions.
- **Retrieval.** Code hits keep the index's order. Notes say what an answer may be missing. `retrieval_search` takes a `code` filter.

## Accuracy

`node packages/code-index/bench/accuracy.mjs`, 3,073 TypeScript files of this repository at `017d1fff4f`, checked against the TypeScript compiler.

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

`node packages/code-index/bench/cost.mjs <directory>`, 272 files, median of 3 rounds after one warm-up. Apple M4 Pro, load average about 17. "Held up" is the longest delay of a 5 ms timer in the thread that asks.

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
- **Gone.** The dependency left the CLI, the workspace file and both lockfiles with the move below.

## The package

The engine became `packages/code-index`. What is Cognia's stayed in `sidecar/src/services/code-graph`: which directory is the root, the sandbox, protected paths, one index per repository and process, and the wording of notes.

- **Accuracy.** Same result for every row of the table above.
- **Protected paths.** The engine no longer knows them. The host turns its list into ignore rules and passes them as `exclude`. A test has git apply these rules to the same files as `isSecretPath` and compares. A root that is itself protected is now refused; before, it gave an empty index.
- **Letter case.** Ignore rules compare names as the file system does. Before, they ignored case on Linux too.
- **Defects found by running the built package.** The bundler had cut `node:sqlite` to `sqlite`, which does not exist. And a process that awaited `close()` and had nothing else to do ended before it settled, with exit code 13. Both are fixed; the second has a test.
- **First build on Bun.** Measured again after the move, a first build of the 272 files took 5 to 12 s on Bun and 1.2 s on Node, with the same CPU time and with the engine before the move as well. The process was waiting for files to open: security software on this machine looks at each one, and `realpathSync`, which Bun implements by opening the file, was called for every file. Links are now found with `lstat`, and up to 8 files are read ahead of the one being parsed. In alternating runs Bun went from 6.4, 6.7 and 5.1 s to 3.6, 2.2 and 2.2 s; Node stayed at 1.1 to 1.2 s.
- **Compiled executable.** A Bun 1.4.5 executable of the sidecar's probe and the package's worker entry, run outside the repository, answered in its own thread. Without the grammars beside it, it names the missing file. The release check asks the same probe, which used to check only the parser.

## Built distributions

Checked on 2027-01-02 on macOS arm64, before the move to npm and again after it. Each host ran outside the repository and was asked through its own protocol for a symbol, for a Markdown section, and for a symbol written after the first answer. All three came back, and the process had one `code-index` thread.

| Distribution      | How it was made                                                                                    | Where the index is                                           |
| ----------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Bun release, slim | `build-cli-bun.mjs --variant slim`, with a debug launcher standing in for the three native helpers | Compiled in, thread included; grammars beside the executable |
| Desktop sidecar   | `stageTauriSidecar` into an empty directory, started with Node                                     | Compiled in; thread and grammars in `code-index/`            |
| npm package       | `stageNpmSidecar`, with the packages it declares installed by `npm install --omit=optional`        | The installed package, which finds its thread and grammars   |

`bundle-sidecar.test.mjs` asks the host and the in-process entry of the CLI the same in both layouts. The release probe answers `ok`, and fails with the file's name when the TypeScript grammar is taken away.

## The npm package

`pnpm test:pack` in [`cognia-labs/cognia-code-index`](https://github.com/cognia-labs/cognia-code-index) packs the package, installs the tarball in an empty project, checks the types of a program that uses it, and runs one that searches, follows callers, edits a file and closes the index. The tarball has 0.7 MB; installed with its dependencies it takes 16 MB.

The repository is public and 0.1.0 is on npm since 2027-01-02, tagged `v0.1.0`. The [CI run of that commit](https://github.com/cognia-labs/cognia-code-index/actions/runs/53281673881) passed the library's tests, the engine's tests under `bun test` and the pack test on Ubuntu, macOS and Windows, each with Node 24 and 26 and with Bun 1.4.4 and 1.5.0. Installed from npm, it also answered on a Mac with Node 26 and Bun 1.4.5 and on a Windows machine with Node 24.

Cognia takes that version. Bundled hosts compile the thread from `index-thread.ts`, and the grammars are copied from the package. The published CLI depends on the package instead of carrying 5.8 MB of grammars, and no longer declares the four packages that only the index uses.

Running it elsewhere found these defects:

- **A path in other letters.** The root kept the spelling it was given, while reported files and the database got the one on the disk. Opened as `c:\Repo`, or as `/users/me/repo` on macOS, the index stayed in memory as if it were behind a link, and reported changes were lost. The registry of open indexes could also open one repository twice. Both now use the spelling of the disk; a test fails without that.
- **The thread's entry given as a `URL`.** The types allow it, but a `URL` cannot cross to a thread, so the index ran in the asking thread instead.
- **Memory.** On Node 24 the first build of the 272 files took 3.8 GB. V8 optimises functions that run a lot, and a grammar's lexer is one function of up to 190 kB. In a container host with 2 GB the process was killed. Grammars are now compiled once, without that step: the time to parse rises by a tenth, the whole build's does not change measurably.

  | Peak memory of a first build | Before   | After  |
  | ---------------------------- | -------- | ------ |
  | Node 24.24                   | 3,807 MB | 361 MB |
  | Node 26.15                   | 641 MB   | 359 MB |

  Medians of 3 and 4 runs on macOS. Bun does not use V8 and did not change. A test reads V8's own list of what it compiled.

- **A test that depended on time.** One test called a question off 20 ms after asking, before the thread had started on Node 24, and then waited for ever. It now waits for the thread.
- **The licence.** pnpm adds the workspace's licence file to a package that has none. The public repository carries its own, Apache-2.0.

## Audit items

| Items            | Result                                                                                                                                                     | Shown by                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| CI04–CI08, CI26  | Fixed. Imports, aliases, re-exports, scopes and types decide the target; calls, renders, references, types, bases, imports and exports are kept apart      | `graph.test.ts`, `extract-typescript.test.ts`, accuracy benchmark |
| CI09, CI11, CI30 | Fixed. Uncertain relations, files not up to date, files left out and files read in part are part of every answer                                           | `tools.test.ts`, `notes.test.ts`, `code-search.test.ts`           |
| CI10             | Fixed. The index's order is kept; other domains are fused by rank                                                                                          | `code-domain.test.ts`, `search.test.ts`                           |
| CI12             | Fixed. A grammar that does not load is not recorded as a result                                                                                            | `index-writer.test.ts`                                            |
| CI13, CI14, CI16 | Fixed. With nothing reported, a question reads no file and lists no directory; a new file changes no other file's rows                                     | `index-service.test.ts`, `index-writer.test.ts`                   |
| CI15             | Fixed. A build under way answers from what is there and says so                                                                                            | `index-service.test.ts`                                           |
| CI17             | Fixed. Status counts files only; the file list has pages                                                                                                   | `tools.test.ts`, `store.test.ts`                                  |
| CI18             | Fixed. Candidates and snippets are made in the index's thread, and candidates are looked up as they are needed                                             | `threaded-index.test.ts`, `search.test.ts`                        |
| CI19, CI20       | Fixed. A replaced index file is noticed on both sides; one question sees one state                                                                         | `index-service.test.ts`, `store.test.ts`                          |
| CI21             | Fixed. A watcher that ends makes the next question compare again                                                                                           | `index-service.test.ts`, `watcher.test.ts`                        |
| CI22–CI24        | Fixed. Recovered syntax marks the file, arrow functions keep their documentation and modifiers, places have columns                                        | `extractor.test.ts`, `extract-typescript.test.ts`                 |
| CI27             | Fixed. Ignore files count as git counts them; links and credentials are never read                                                                         | `source-files.test.ts`                                            |
| CI28, CI29, CI31 | Fixed. Words inside Chinese text and identifiers are found, a long section answers with the part that matched, an error of the full-text index is an error | `search-text.test.ts`, `code-search.test.ts`                      |
| CI32             | Fixed. The benchmark takes its files from git and measures the index as a host uses it, with thread and watcher                                            | `bench/cost.test.mjs`                                             |
| CI33             | Fixed. Default, on, off, no directory and each host are tested; the default stays off                                                                      | `code-domain.test.ts`                                             |
| CI34             | Fixed. A cancelled search stops waiting and working; a shared build goes on                                                                                | `threaded-index.test.ts`, `code-search-backend.test.ts`           |
| CI35             | Fixed. Two first builds run at a time; indexes over the limit close when their work ends                                                                   | `code-search.test.ts`                                             |
| CI37             | Fixed. `retrieval_search` limits code by path, language, kind and tests before hits are chosen                                                             | `agent-tools.test.ts`, `store.test.ts`                            |
| CI25             | Out of scope. Python and Rust are marked as partly followed, and an empty relation list in them says so                                                    | `tools.test.ts`                                                   |

## Open

- **Hosts on Linux and Windows.** The library ran there; no Cognia distribution did.
- **Whole packages.** The npm check installed the packed sidecar with the packages it needs, not the whole `@cognia/agent-cli` tarball. The signed Host archive and the Docker image were not built; the archive holds the same executable as the Bun release above.
- **An agent's real use.** Whether Code Graph helps an agent is the evaluation of WP7.
