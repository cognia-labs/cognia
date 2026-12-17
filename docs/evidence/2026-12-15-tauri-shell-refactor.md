# Evidence ledger: tauri shell refactor

- Status: verifying
- Lane: standard
- Created: 2026-12-15
- Updated: 2026-12-15
- Related: ADR-0196, ADR-0261, ADR-0067, local baseline 403678f195f7

## Original request

> 按照你的建议，帮我分阶段完整重构 src-tauri，先修复发现的问题，再下沉业务逻辑、拆分大文件，确保现有功能不受影响，补齐测试并验证。

## Knowledge

| ID  | Statement                                                                                                                          | State    | Basis                                                                         | Depends on |
| --- | ---------------------------------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------- | ---------- |
| O1  | The desktop app started at 74,297 Rust lines and 1,413 command registrations.                                                      | Observed | Local source count and handler parser on 2026-12-15                           | -          |
| O2  | The boot order fixture missed region_picker. The Artifact Apps build flag could expose creation without its four desktop commands. | Verified | Failing boot test, command audit and five failing renderer tests before fixes | -          |
| O3  | Two direct keyring dependencies bypassed the shared error type.                                                                    | Verified | Rust architecture baseline and Cargo manifests                                | -          |
| H1  | Existing crates can own portable decisions without changing application IPC.                                                       | Verified | ADR-0196, source comparison and library tests                                 | O1         |
| G1  | Keep desktop behavior and registration paths while reducing host responsibilities.                                                 | Agreed   | User request on 2026-12-15                                                    | -          |

## Problem frame

Resolve the startup, dependency and command drift first (O2, O3). Move portable rules and their tests to their existing owners, then separate the CLI routes (H1). Preserve the setup order, permissions, renderer contracts, CLI URLs and desktop runtime effects (G1). Activating a new Artifact Apps install lifecycle is outside this refactor.

## Implementation and rollback boundaries

The baseline includes tests, comments and blank lines. The working copy count includes new files even before staging. The original architecture gate read only tracked paths. Since P7 it also includes new, non-ignored files. An independent recursive count and the gate agree on the resulting shell. P0–P3 record the earlier intermediate states. P5 compares the entry files only.

| Phase | Original owner                  | Current owner and boundary                                                                                                                                                                                   | Before                         | After      |
| ----- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ | ---------- |
| P0    | Desktop assembly                | Startup includes region_picker, restore checks follow the setup hook. Artifact App installation requires the complete local contract. Secrets owns KeychainError.                                            | 2 direct dependency exceptions | 0          |
| P1    | `src-tauri/src/browser/`        | `cognia-local-browser` owns staging, download policy, pending extensions. Desktop retains dialogs, native webviews and event routing.                                                                        | 10,774                         | 9,328      |
| P1    | `subscription/commands.rs`      | `cognia-subscription` owns provider dispatch, vault mutations and projections. Desktop retains locking around read-modify-write, state and sidecar orchestration.                                            | 2,377                          | 1,556      |
| P1    | `selection_toolbar.rs`          | `cognia-automation` owns gestures, placement and OCR selection. Desktop retains its timers, native input, windows and focus.                                                                                 | 4,586                          | 3,377      |
| P2    | `cli_bridge/handlers.rs`        | Four children handle state, handoff, install and reload. `cognia-plugin-runtime` owns package operations, reload proof, recovery and request validation. Counts include the children.                        | 2,905                          | 1,283      |
| P2    | `perf/` and `process_registry/` | Optional `cognia-observability/perf-host` owns leases, measurements, process DTOs and trace reads. Desktop supplies the application build identity, process collection, trace directory and events.          | 3,361                          | 1,450      |
| P3    | Companion output tests          | Explicit registrations for the response shape of every dispatched command. Producer and older reader requirements checked separately.                                                                        | 948 arms                       | 1,045 arms |
| P4    | Parallel desktop tests          | Release the managed journal lock when its owner drops. Verify that the fixture answers its first inspection before testing watchdogs. Separate global crash-record writes and process-wide proxy publishers. | Intermittent failures          | See V10    |
| P5    | `selection_toolbar.rs`          | Keep commands in `selection_toolbar/mod.rs`. Split native capture, key handling and window lifetime. The automation crate owns `SelectionToolbarAction`, including launch-target decisions.                  | 3,377                          | 1,882      |
| P5    | `process_registry/mod.rs`       | Keep child collection and teardown in the coordinator and row conversion in `rows.rs`.                                                                                                                       | 1,121                          | 518        |
| P5    | `subscription/commands.rs`      | Keep state and IPC together and move the authenticated transport into `commands/http.rs`.                                                                                                                    | 1,556                          | 1,183      |
| P6    | Local installation              | The plugin runtime reads preview manifests. Workers own bundle extraction, staging, installation and the success event. HTTP and Tauri keep their original wire payloads.                                    | Caller could block             | See V10    |
| P7    | Source discovery                | All three gates share a working-tree inventory. RPC and invoke discovery use the same Rust roots. The selection toolbar changes from a file to a directory in the existing allowlist.                        | 69 entries                     | 69 entries |

The first native run reproduced a sandbox-only path failure on this machine. The system refused the nested A2UI socket with `path must be shorter than SUN_LEN`. The Unix agent-debug adapter now tries a short endpoint inside the same private sandbox when the normal name does not fit. Normal desktop paths and Windows named pipes keep their original names. Stale socket cleanup leaves ordinary files alone.

Each extraction should be reversed together with its adapter, crate exports and tests. Keep the CLI HTTP routes, Tauri handler paths and permissions stable. No database migration is required. Changes remain in the shared working copy.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                                                   |
| ------------ | ------ | --------------------------------------------------------------------------------------------- |
| scale        | high   | Desktop host and seven Rust libraries plus renderer callers and two response schema libraries |
| technical    | high   | Async sampling, native window events, persistent state and plugin lifecycle                   |
| coupling     | high   | IPC names, JSON field casing, routes and dependency features                                  |
| requirement  | low    | Follow the agreed module map, preserve behavior                                               |
| verification | high   | OS integrations require platform and device checks                                            |
| risk         | high   | Account switches and plugin changes must retain their previous semantics                      |

## Risks

| ID  | Risk (impact)                                                          | Severity | Source            | Claim                                                                              | Refuted by                                                                                  |
| --- | ---------------------------------------------------------------------- | -------- | ----------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| R1  | Desktop IPC or startup order drifts                                    | high     | O2                | All previous registrations and real boot stages remain                             | Name or signature change, missing permission or ordering mismatch                           |
| R2  | Moving business rules changes results or makes default clients heavier | high     | ADR-0196          | Existing behavior travels with tests and optional dependencies stay optional       | Regression in a library or host test, runtime library in default diagnostics                |
| R3  | Dormant install can be invoked without native support                  | medium   | ADR-0261          | Release flags require the entire desktop command contract                          | Creation reaches IPC on an incomplete build                                                 |
| R4  | Native integration differs from isolated tests                         | high     | Platform adapters | Desktop windows, file dialogs and startup still work on supported systems          | A real flow fails on an affected platform                                                   |
| R5  | Response schema diverges from actual serialization                     | high     | ADR-0175          | Published response schema remains unchanged and adapters produce compatible output | An unmatched arm, wrong JSON type, missing variant or unsupported grant version on the wire |
| R6  | Unrelated shared changes obscure the regression signal                 | medium   | Shared checkout   | Changed paths are clean under scoped checks                                        | Diagnostic on a changed line or newly missing co-located test                               |

## Verification obligations

| ID  | Risk       | Method                                                | Independence | Evidence                                                                                                                                                                                                                                                                                                                                                    | Coverage                                                                                                                             | Status |
| --- | ---------- | ----------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| V1  | R1         | Static gates, registration comparison and boot test   | tool         | All 1,413 handler names exactly match the before snapshot and all-app-commands.toml. All 537 shell-defined command signatures match HEAD. Boot and restore tests passed.                                                                                                                                                                                    | Registration, permission list, command arguments and 30 startup steps                                                                | passed |
| V2  | R2         | Host and library regression suites and feature review | tool         | Across eight packages the P0–P3 serial runs total 4,367 passed, 0 failed, 16 ignored. The desktop suite also passed in parallel (973 passed, 1 ignored). Both macOS sandbox integration tests ran without the fallback skips. All 31 perf-host sampling and trace tests passed independently. All seven libraries have Tauri-free default dependency trees. | macOS arm64, desktop host features, no duplicate count for nested test processes                                                     | passed |
| V3  | R3         | Renderer tests and command contract                   | tool         | 193 Jest suites, 2,163 passed. The final manifest and permission assertion passed in the 13-test flag suite.                                                                                                                                                                                                                                                | Artifact Apps, browser clients, selection, CLI bridge, performance and subscriptions                                                 | passed |
| V4  | R4         | Native checks                                         | real-env     | Two isolated macOS launches of the real desktop app. The second connected to the 102-byte sandbox socket returned by `a2ui_bridge_runtime_paths`. Browser queries, download preference change and restoration, selection status, provider discovery, process and trace lists, snapshot, lease open, renewal, two ordered frames and closure passed.         | Native fixture in WKWebView, helper v3. Cross-platform flows remain open in X1                                                       | passed |
| V5  | R1, R2, R3 | Independent review                                    | subagent     | Read-only Rust, wiring and test audits traced the adapters. Follow-up added cleanup coverage, overlapping-null rejection and preview version enforcement.                                                                                                                                                                                                   | Host wiring, tests and schema integrity                                                                                              | passed |
| V6  | R5         | Compare the schema registry and real serialization    | tool         | `pnpm companion-api:check`, 1,045 remote commands and 119 routes. All 8 focused sandbox and workspace tests passed including the originally failing unsupported-version assertion.                                                                                                                                                                          | Published schema unchanged. 155 derived responses and 890 manually declared roots                                                    | passed |
| V7  | R6         | Check formatting and lint on changed paths            | tool         | ESLint and Prettier passed on the changed Artifact App files. Rustfmt comparison against HEAD found 43 clean files and 6 with only pre-existing formatting differences. No new identity findings in the changed paths.                                                                                                                                      | Source paths in this change                                                                                                          | passed |
| V8  | R6         | Run repository-wide checks                            | tool         | The follow-up found 32 TypeScript diagnostics in CLI, agent settings and plugin tests, one lint error in the sidecar and two warnings in CLI TUI. Module direction still reports three plugin imports of share. The identity check reports 18 invalid or stale exceptions.                                                                                  | All reported paths are outside this change. No exceptions added                                                                      | failed |
| V9  | R2         | Run targeted default-feature tests                    | tool         | 233 passed and 0 failed. Automation 54, local browser 43, observability 15, plugin runtime 27, secrets 5, subscription 67 and terminal 22.                                                                                                                                                                                                                  | Default library features, counted separately from the desktop runs                                                                   | passed |
| V10 | R1, R2     | Parallel Rust runs and regression tests               | tool         | At 12 test threads five packages passed 3,577 tests with no failures and 16 existing ignores. The journal, worker thread, cancellation and focus branch checks failed before the corresponding changes and passed afterward.                                                                                                                                | Library targets on macOS. The earlier intermittent loopback failure is tracked in X4                                                 | passed |
| V11 | R1, R3     | Gate tests and affected renderer tests                | tool         | All 121 architecture, RPC and invoke tests passed. The two Jest selections passed 1,596 and 133 cases respectively. Deep Rust architecture passed for all 72 packages with no baseline findings.                                                                                                                                                            | No new colocated-test gaps. Existing IPC names, permissions and signatures match.                                                    | passed |
| V12 | R1, R2     | Follow-up review                                      | subagent     | The reviewers checked 50 directly affected command signatures, module reachability, test retention and comments. Two functional findings led to the event-delivery and panel fixes. The second review identified process-wide proxy side effects and reuse of a focusable Windows overlay.                                                                  | The tests publishing a non-default policy now run in isolated processes and a reused Windows window resets activation before reveal. | passed |
| V13 | R1, R4     | P8 desktop smoke with the full renderer               | real-env     | Agent-debug v3 reported ready in the sandbox. The main Cognia page finished loading. Plugin preview, installation, refusal of a changed manifest, browser preferences and restoration, selection status, provider list, A2UI socket, managed processes, traces and a full sampling lease passed. The log confirms graceful cleanup.                         | macOS development build on an isolated port. No hardware permissions or production accounts changed.                                 | passed |

## Decisions

| ID  | Date       | Decision                                                                                                                                | Action    | Based on | Reversal trigger                                            |
| --- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------- | --------- | -------- | ----------------------------------------------------------- |
| D1  | 2026-12-15 | Preserve existing command paths and delegate through small host adapters.                                                               | implement | O1, H1   | Registration drift or incompatible serialization            |
| D2  | 2026-12-15 | Require complete local command metadata for installation. Keep cleanup callable.                                                        | harden    | O2       | A full native lifecycle ships with compatible commands      |
| D3  | 2026-12-15 | Reuse the secrets crate error type and remove both baseline exceptions.                                                                 | implement | O3       | Keychain integration changes on a supported platform        |
| D4  | 2026-12-15 | Keep the published response schema. Check current writers against the optional fields older hosts may omit. Refuse non-V1 grant output. | harden    | O1       | A new response contract explicitly supports another version |

## Residual risks

| ID  | Residual                         | From | Why still open                                                                                                                                                                                                                                | Next action                                                                                                             | Status |
| --- | -------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------ |
| X1  | Cross-platform smoke             | R4   | The macOS test now covers the real renderer and native IPC. It used a disposable home and a development build.                                                                                                                                | Exercise native dialogs, subscription changes with a real Keychain, multiple displays, signed builds, Windows and Linux | open   |
| X2  | Full repository gates            | V8   | CLI, agent settings, sidecar, plugin and identity checks report issues outside this change                                                                                                                                                    | Resolve them in their owning modules and repeat the four checks                                                         | open   |
| X3  | Parallel timing and shared state | R2   | Parallel and repeated focused suites passed with explicit journal unlock, fixture readiness and isolated global state.                                                                                                                        | Keep the lifecycle deadlines and the regression tests in CI                                                             | closed |
| X4  | Intermittent loopback response   | V10  | The local-browser test `probe_reads_title_and_rejects_non_http` returned None once in a full run and also failed in isolation. The same binary then passed 30 rounds of 10 dev-server tests and the final full run. The cause is unconfirmed. | Record connect and response timings on a reproducing machine. Keep the production timeout and assertions unchanged      | open   |

## Outcome

| ID  | Signal                                    | How / when measured                                      | Result                                                                                                                                      | Status |
| --- | ----------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| M1  | Smaller desktop host with stable contract | Count all Rust files including new modules on 2026-12-15 | 74,297 → 67,496 lines including tests across 147 Rust files. The entry count is still 69. The unchanged advisory threshold is 67,656 lines. | met    |

## P0–P3 reproduction

Run from the workspace root. The desktop selection enables the same host features as the application. The initial eight-package run passed 4,365 tests. After the A2UI change the desktop, local browser and observability suites were rebuilt and passed 973, 146 and 421 tests respectively. The totals use the latest result for each package, omit nested Rust test processes and exclude repeated focused runs. A source-level comparison of the changed Rust files found 475 named test declarations before the moves and 510 after. The old passive Keychain test now exercises both the missing and denied branches.

```sh
cargo test --manifest-path src-tauri/Cargo.toml -p cognia-next -p cognia-subscription -p cognia-automation -p cognia-plugin-runtime -p cognia-terminal -p cognia-secrets -p cognia-observability -p cognia-local-browser --lib --no-fail-fast --locked -j 3 -- --test-threads=1
cargo test --manifest-path src-tauri/Cargo.toml -p cognia-next -p cognia-observability -p cognia-local-browser --lib --locked --no-fail-fast -j 2 --config 'profile.test.package.cognia-next.incremental=false' -- --test-threads=1
cargo test --manifest-path src-tauri/Cargo.toml -p cognia-next -p cognia-observability -p cognia-local-browser --test sandbox_integration --locked --no-fail-fast -j 1 --config 'profile.test.package.cognia-next.incremental=false' -- --test-threads=1 --nocapture
cargo test --locked --offline -p cognia-observability --features perf-host --lib -j 2 -- perf:: --test-threads=1
CARGO_INCREMENTAL=0 cargo test --locked --offline --lib -j 3 --no-fail-fast -p cognia-automation -p cognia-local-browser -p cognia-plugin-runtime -p cognia-subscription -p cognia-terminal -p cognia-secrets -p cognia-observability -- --test-threads=1 automation::selection:: local_files:: extensions::pending:: local_package:: dev_reload:: vault:: active:: provider:: keychain_access:: terminal_host_service:: trace_context:: writer::
pnpm test -- lib/artifact-app/ components/artifact-app/ lib/perf/ lib/tauri/selection-toolbar.test.ts components/selection-toolbar/ components/providers/initializers/selection-toolbar lib/browser/downloads-client.test.ts lib/browser/extensions-client.test.ts lib/browser/local-client.test.ts lib/browser/local-chromium-engine.test.ts components/browser/extensions/browser-extensions-panel.test.tsx --runInBand
pnpm test -- lib/subscription/ components/subscription/ lib/tauri/command-descriptors.test.ts lib/cli-bridge/ lib/plugin/hot-reload --runInBand
pnpm audit:rust-architecture:deep
pnpm audit:command-parity
pnpm audit:invoke-arg-parity
pnpm audit:companion-command-manifest
pnpm audit:colocated-tests
pnpm companion-api:check
```

The architecture check covers 72 workspace packages. For each affected library, `cargo tree --locked --offline -e normal -p <package>` excludes Tauri with default features. The default observability graph also excludes Tokio, sysinfo and cognia-instrument. The optional `perf-host` adds the sampling stack without Tauri.

The published Companion schema stayed unchanged. For nullable unions the checks distinguish one accepted null branch from overlapping alternatives. Preview grants can only be emitted as V1. Serializing a stored record with an unsupported version now fails instead of producing an invalid V1 response. No stored records were rewritten.

### Native verification on 2026-12-15

```sh
CARGO_BUILD_JOBS=3 CARGO_INCREMENTAL=0 COGNIA_SKIP_CLI_BUILD=1 pnpm tauri:debug:agent --sandbox --no-watch --native-smoke
pnpm tauri:debug:agent:status
node scripts/tauri/agent-debug.mjs snapshot --include-text
```

For both runs the launcher confirmed the requested home, the main window and helper version 3. The page contained “Native automation verification”. Using the repository's `connectTauriPage`, read browser state and extensions, toggle `askWhereToSave`, check the directory and restore the setting in a finally block. Use a synthetic local account for `subscription_list_provider_ids` with interaction disabled. Open a local 500 ms lease, renew it and compare the first two returned sequences. Close it in a finally block and check the active list. Connect to the Unix socket returned by `a2ui_bridge_runtime_paths`. The second run verified all of these checks together.

Stop the owned process with `pnpm tauri:debug:agent:stop`. Both runs stopped cleanly. Temporary build products for the isolated checks were removed after verifying their provenance. The debug page does not send the full renderer's ready signal, so the fallback window-show timer fired. The launch used the pinned plugin release and skipped rebuilding the optional author CLI. This verifies the development host and its native calls. It does not cover the packaged release, the first-run UI, interactive OS approvals or real provider credentials.

### Follow-up on 2026-12-15

This phase started with the uncommitted P0–P3 changes in place. Comparing entry files measures their responsibilities. Whole-tree totals include every new child module, the tests and documentation comments. The total dropped from 67,577 to 67,496 during this phase. Relative to the original 74,297 the reduction is 6,801 lines. The five-package run below supersedes the earlier results for those packages. Totals from overlapping runs must not be added.

| Package               | Passed | Ignored |
| --------------------- | -----: | ------: |
| cognia-automation     |  1,199 |      14 |
| cognia-local-browser  |    146 |       0 |
| cognia-next           |    970 |       1 |
| cognia-observability  |    421 |       0 |
| cognia-plugin-runtime |    841 |       1 |
| Total                 |  3,577 |      16 |

The 16 existing ignores cover 11 Docker cases, three macOS cases requiring live input, Accessibility or Screen Recording, one schema writer and one optional runtime download. Docker was unavailable and this work did not change device permissions, download the optional runtime or regenerate published schemas. No new tests were ignored.

- P4. With a duplicate file descriptor still live, dropping the journal owner previously made the next open return `managed_desktop_journal_in_use`. Explicit unlock now releases ownership while a second live owner is still refused. A new temporary executable took 3.52 seconds to start once and 0.02 seconds when warm. The Lume fixture checks its initial JSON before starting the original two- and four-second deadlines. All 75 lifecycle and journal cases passed three rounds with 16 threads. The 12 retention cases passed 80 rounds with 12 threads. Global prune writers are serialized in tests. A separate parallel desktop run failed the download-slot assertion while other tests published process-wide proxy settings. Four policy-changing cases now run in their own child processes. Four further rounds of 17 related tests passed.
- P5. Eight selection action tests moved with the enum into the automation crate. The command paths, public re-export and payload tags remain stable. The toolbar checks the native panel lifecycle only on macOS. Other platforms still validate the candidate, generation and toggle sequence. A reused Windows window regains its non-activating style before reveal. The focus predicate was tested on macOS using each branch, with no Windows or Linux GUI claim.
- P6. The first worker test found identical caller and installer thread IDs. A separate cancellation harness reproduced a missed notification when the waiter was dropped. Bundle, directory, unpacked and cogpack installers now send their existing success event immediately after a successful commit on the worker. A rejected installation never emits. Tests check cancellation, propagation of failure, warnings, source labels, the reviewed id, manifest, file inventory and file or directory preview.
- P7. The old shell gate counted one line in a three-line Git fixture. The old invoke check then failed on `selection_toolbar::selection_toolbar_start` during an unstaged file-to-directory move. A shared Git inventory now counts tracked and non-ignored local Rust sources once and omits deleted files. No threshold or command baseline was relaxed.

```sh
cargo test --manifest-path src-tauri/Cargo.toml -p cognia-next -p cognia-observability -p cognia-local-browser -p cognia-automation -p cognia-plugin-runtime --lib --locked --no-fail-fast -j 2 --config 'profile.test.package.cognia-next.incremental=false' --config 'profile.test.package.cognia-plugin-runtime.incremental=false' -- --test-threads=12
pnpm test -- lib/tauri/selection-toolbar.test.ts lib/subscription/ components/subscription/ lib/cli-bridge/ lib/plugin/hot-reload components/selection-toolbar/ components/providers/initializers/selection-toolbar components/settings/shortcuts-section.test.tsx lib/selection/ lib/tauri/command-descriptors.test.ts --runInBand
pnpm test -- lib/plugin/local/ lib/plugin/distribution/seed-bundled-plugins.test.ts hooks/plugins/use-cli-bridge-events.test.ts lib/perf/backend/ --runInBand
node --test scripts/gates/check-invoke-arg-parity.test.mjs scripts/gates/check-rpc-semantic-parity.test.mjs scripts/gates/check-rust-architecture.test.mjs
pnpm audit:rpc-semantic-parity
```

The final test logs are local to `.cache/tauri-followup-20261215/`. The published Companion schema is unchanged. Repository-wide failures are tracked in V8. Rustfmt flagged the same three pre-existing hunks in `managed/journal.rs` as in the saved original. Their added and removed lines match exactly. The other 19 Rust files reviewed for this phase passed the formatting check.

### P8 full renderer on macOS

A separate project already occupied port 3000. A temporary copy of the launcher and debug overlay in `.cache/tauri-followup-20261215/` pointed to `127.0.0.1:58653` and skipped the command that frees the default port. The original listener remained active. The build used three jobs with incremental compilation disabled and skipped the separate CLI build. The tracked Tauri configuration was left alone. With the cold page taking longer than the initial navigation, the agent-debug client navigated the sandbox's main window to its own development origin again. The full page returned HTTP 200 and the main snapshot reported title Cognia, ready state complete and 47 nodes. The development bundle emitted a warning that the Mistral dependency could not resolve `livekit-client`. That integration was not exercised.

The installer check first verified that the host's plugin directory belonged to this sandbox. It previewed both a manifest file and its directory, installed an inert test package, then changed the manifest version while submitting the earlier review. The second install refused the mismatch and the on-disk manifest stayed unchanged. The browser preference was restored and the two ordered performance frames were followed by a successful lease close. The owned launcher stopped successfully. Its log includes `graceful app cleanup complete` and the alternate port was released. Build cleanup was limited to outputs created by these checks.

Local evidence includes `final-full.log`, `proxy-final.log`, `lume-parallel.log`, `prune-green.log`, `main-snapshot.json`, `plugin-check.log` and `native-check.log` under the verification directory. The test-only fixture and logs remain local. The interactive file tree indexes 226 project files and 8,154 on-disk files, including ignored outputs. Its registration lines and all 69 module links were checked. A DOM test exercised all six views, command filtering and navigation, file search and the text-tree links.

## Desktop debug memory follow-up · 2026-12-15

The original Agent debug override selected Webpack. Local development now shares the Rspack compiler and on-demand imports between the browser and desktop. In two fresh sandboxes on a 48 GiB M4 Pro, the final frontend compiled 11,492 and 11,449 browser modules through startup. The earlier desktop configuration compiled 17,994. These counts include repeated builds.

| Configuration in the agent-debug harness | Time to navigation | Next peak RSS | Dev server tree peak RSS | Native tree peak RSS |
| ---------------------------------------- | -----------------: | ------------: | -----------------------: | -------------------: |
| Webpack override, navigation retried     |            178.4 s |     11.93 GiB |                12.16 GiB |              391 MiB |
| Original desktop Rspack, successful run  |             29.6 s |      7.77 GiB |                 8.41 GiB |              546 MiB |
| Rebuilt app, concurrent build            |             44.2 s |      4.31 GiB |                 4.84 GiB |              438 MiB |
| Rebuilt app, repeat                      |             28.9 s |      4.65 GiB |                 5.28 GiB |              541 MiB |

Each run started a new dev server and full WKWebView on 127.0.0.1 port 58653 with prepared assets, no Rust watch and no persistent compiler cache. Sample the process trees every second until 45 seconds after the main navigation appears. The Next column takes the highest RSS in the server tree. The tree includes that process, and its peak may occur at a different time. WebKit XPC services, preparation and Rust compilation are outside these measurements. The 40–45% drop against desktop Rspack and 61–64% drop against Webpack describe this machine. Timing varied with competing builds and the first final run exceeded the 20% timing tolerance. An earlier 10-minute run included concurrent edits and reloads. Its last 10 seconds had median Next RSS of 3.62 GiB.

One early Rspack launch crashed in the compiler. On-demand compilation alone still peaked at 9.89 GiB while fresh pet initialization rejected a settings write. After the identity fix, interim starts peaked at 4.66 and 4.20 GiB. Further checks exposed a detached stylesheet and stale chunk names during navigation. One trial stopped on low disk space. In the rebuilt app, the main, pet and region-picker windows loaded. A draft survived applying and reverting a live CSS rule, opening Search, entering Settings and returning to the conversation in the same document. Including these interactions raised Next peak RSS to 5.54 GiB.

### Crash monitor

During the Settings check before the Rust change, the child running `--crash-monitor` reached 4.25 GiB sampled RSS. macOS `sample` separately reported a 6.7G physical footprint and a stack in `ClientConn::recv` growing a byte vector. The [minidumper 0.11 receiver](https://docs.rs/minidumper/0.11.0/src/minidumper/ipc/server.rs.html) reads an entire payload with one vectored receive. A short read can leave JSON bytes where the next length is expected. The stack identified the allocation site. The exact partial read was not traced.

The child now receives snapshots over a separate pipe with complete reads and a 1 MiB frame limit. Truncated, malformed or oversized updates preserve the last complete snapshot. The crash handler retains its independent dump connection. The monitor peaked at 23.0 MiB RSS in both rebuilt starts, including the interaction run with 32 extra 128 KiB updates through native IPC. A separate parent and child exercise made 512 writes totaling 123,493,888 bytes, peaked at 15.8 MiB in the child and verified its exit. No real crash was induced.

Local records are under `.cache/desktop-memory-20261215/`. The comparison uses `w.json`, `r2.json`, `walk.native.log`, `monitor.sample.log`, `complete.json`, `repeat.json` and `probe-rss.json`. See [the development guide](../development/CI_CD.md) for the compiler switches and measurement commands. Keep samples local because they can include machine paths and session details.

### Verification scope

- `cargo test --manifest-path src-tauri/Cargo.toml --lib` passed 971 tests with one ignored schema generator. `cargo test -p cognia-observability --features desktop-host --lib` passed 426 tests.
- The focused Jest run passed 387 tests across ten suites. Node passed 191 tests and skipped seven Windows-specific cases. Scoped ESLint, Rust formatting, Rust architecture, static export, colocated tests, i18n and changeset validation passed.
- The repository-wide type check reported 36 errors in the CLI, external bridge and plugin tests or implementation. Lint reported two TUI hook warnings. The module audit flagged three plugin imports of `share`. These findings were outside the changed files.
- The renderer still logged ResizeObserver, React script-tag and Tauri callback warnings. The Settings build reported the optional Mistral `livekit-client` dependency. The sandbox navigation succeeded through the search result. Synthetic Escape did not reliably dismiss Search in an earlier run.
- The signed local debug build was exercised on macOS. Low free space limited Rust tests to the library suites. Release packaging, other operating systems, a full production export and an actual native fault remain unverified.

## Secondary WebView lifetimes · 2026-12-15

The desktop build uses nine auxiliary pages under `app/(window)`. The public entry audit now checks these entry points for accidental imports of the main runtime. The dock and screen copilot also use scoped message catalogs and skip the main startup watchdog. The lightweight layout shares the same theme, settings and error providers with the fallback route.

| Window                  | When to release                                                                                  | What a reopen does                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Usage dock              | Explicit close                                                                                   | Rebuild and restore placement. Close ends the hover monitor.                                             |
| Screen copilot          | Session close or controller disposal                                                             | Rebuild from the main controller. A late open cannot start a stale draft.                                |
| Pet popup               | 15 seconds after dismissal, or together with pet destruction                                     | Reuse within the grace period. Each hide replaces the previous timer's authority.                        |
| Tray panel              | 30 seconds after native blur or explicit hide                                                    | Reuse until expiry, then recreate at the current monitor and anchor.                                     |
| Island                  | Two seconds after explicit close, except while a reply, question choice or submission is pending | Stop hover polling. Keep pending input in the live renderer. Fullscreen and tuck behavior are unchanged. |
| Region picker           | Preference disabled, after cancellation and any outstanding pointer release                      | Keep the startup prewarm while enabled. Never prewarm on the system-portal path.                         |
| Selection toolbar       | Stop or failed startup                                                                           | Regular selection dismissals keep the enabled toolbar ready.                                             |
| Pet sprite and recorder | Existing owner policy                                                                            | A temporary sprite hide remains reversible. Recording lifecycle stays with the recorder.                 |

The host serializes native destruction with builds and checks the hide generation before reclaiming a window. It detaches the macOS panel before destruction and waits for Tauri to release the label. A queued reopen waits for removal. Island reports one boolean. No text or answer content is sent to this lifecycle command. This guards mounted rows only. It adds no durable draft storage and preserves the existing transient form resets in the tray and pet menu.

### Measurements

Local Apple Silicon macOS, signed Wry debug builds, Rspack, port 58653, isolated home per run. Each stage sums only mapped WebContent PIDs for each of ten samples one second apart, then takes the median. A pair of short CPU pulses per page, outside the sample intervals, identified each process. Verify the document identity, visibility and PID lifetimes around transitions. The default launch sample starts at least 45 seconds after navigation becomes usable. The final sample waits past both idle timers. Measurements exclude the GPU, network service, Rust app, compiler and development server.

| WebContent group                        | Physical MiB before | Physical MiB after | RSS MiB before | RSS MiB after |
| --------------------------------------- | ------------------: | -----------------: | -------------: | ------------: |
| Default launch, all                     |              1326.1 |              911.6 |         1234.4 |        2414.9 |
| Default launch, auxiliary only          |               506.4 |              250.7 |          650.9 |         719.9 |
| Picker preference disabled, hidden only |               257.1 |                0.0 |          270.7 |           0.0 |
| Dock and copilot both open, all         |              2007.9 |             1120.1 |         3470.6 |        2999.0 |
| Four panels closed, all                 |              2586.7 |              912.0 |         3515.0 |        2380.2 |
| Four panels closed, hidden only         |              1531.4 |              104.4 |         2342.1 |         309.2 |

The four closed labels and their original processes disappeared. The only remaining hidden page was the enabled region picker. The post-close hidden differences exceeded 100 MiB and twice the larger within-stage median absolute deviation in both metrics. The physical measure comes from `footprint --noCategories -f bytes`, field `phys_footprint`. The primary RSS series comes from `ps`. The two measures differ sharply on launch. Main WebContent RSS alone rose from 584 to 1695 MiB. There is no demonstrated reduction in startup RSS or total system memory. A single run of each configuration, different window histories, OS memory pressure, other work in the checkout and hot reloads limit attribution. The reported dispersion describes samples within a run.

Development server startup maximum single-process RSS was 4.63 GiB before and 4.67 GiB after. Navigation took 30.2 and 32.0 seconds. At navigation plus 45 seconds the server measured 3.16 and 4.50 GiB and the native app 345 and 437 MiB. An intermediate version reached 8.34 GiB because the new group missed the existing development SSR optimization. The development server now compiles the transparent loading state in the window SSR layer. The browser still receives the original pages. The static export does not use this rule.

### Reproduction and limits

In a fresh dedicated desktop debug sandbox with the default pet enabled, run `pnpm tauri:debug:agent --sandbox --no-watch`, wait until the main screen and pet are ready, then run `node scripts/tauri/overlay-lifecycle.mjs`. Stop the dedicated session with `pnpm tauri:debug:agent:stop`. The script checks renderer readiness, window removal, picker preference restoration, island pending-state retention, two popup dismissals with overlapping deadlines, tray expiry and main document continuity. A popup can lose focus during the test, so its identity and survival across the older deadline are the invariant. The script does not collect memory or capture the screen.

For this checkout the normal port was occupied. The local runner launched the same agent-debug binary directly with an isolated dev URL and prepared assets. Logs, mapped PIDs and ten-sample data are under `.cache/desktop-memory-20261215/`. Compare `wk1-initial-baseline`, `wk1-initial-disablePicker`, `wk1-optional-warm` and `wk1-full-closePopup` with `wk4-initial-baseline`, `wk4-verified-disablePicker`, `wk4-optional-warm` and `wk4-full-warm`. The native regression script passed. With routes already compiled, dock readiness took 448–517 ms and copilot readiness took 447–480 ms. A separate paired teardown check destroyed the pet with its popup, reopened the sprite and verified the old popup did not return.

- A separate sandbox cold launch (`wk5`) started with the picker disabled. After the 45-second warmup only the main and pet windows existed. Enabling the picker created one hidden WebView with a physical footprint of 112.9 MiB. Both disable checks removed it, including a rapid re-enable followed by disable. The dedicated debug processes were stopped and their temporary sandbox homes removed after testing.
- 979 desktop library tests passed. One schema generator was ignored. The generated command-table test passed separately. The manifest, generated API, entry closure, static export audit, scoped ESLint, changeset, test colocation and Rust architecture gates passed. The Rust app-shell line budget remains advisory and exceeded.
- 638 focused Jest cases across 41 suites and 37 Node checks passed. The broader surface contract suite still reports `/share/import` as unclassified. The root type check reports 35 errors outside the changed files. The module audit reports three plugin-to-share edges, command grammar reports 93 findings outside the island change, the headless registry reports existing initializer drift and the translation lint reports missing logging detail keys. No baselines were loosened.
- The 300 ms picker target was not timed. There was no actual capture, live provider call, selection monitoring with accessibility grants, release packaging, Windows or Linux run. The native island check sends the pending flag directly. Row behavior and controller disposal have separate Jest coverage.

## Main WebView and desktop development server · 2026-12-15

The recovery probe now reads the actual plugin rows before loading the manifest validator and IDE schema. Explicit preload still loads both registries. The empty home page defers session and message link handlers until a matching URL arrives. Desktop Rspack development bundles share root-alias import helpers across async chunks. The feature chunks remain lazy.

### Cold launches

Two runs per configuration on the same M4 Pro, macOS 26.5, with the same signed debug executable, port 58653 and prepared assets. Each run started a new dev server and an isolated empty account with the default pet and region picker. Sampling started after navigation plus 45 seconds. Two CPU pulses per page identified WebContent PIDs outside the sample intervals. The table gives medians of ten samples at one-second intervals and median absolute deviation (MAD) for physical footprint. Server peak covers startup through the 45-second mark. The main JS total counts local emitted bytes for registered Rspack chunk IDs. It does not measure network traffic or resident memory.

| Run      | Main physical MiB (MAD) | Main RSS MiB | Main JS MiB | Chunks | Server peak GiB | Server at +45s GiB | Navigation s |
| -------- | ----------------------: | -----------: | ----------: | -----: | --------------: | -----------------: | -----------: |
| Before A |             710.1 (0.0) |       1542.0 |      132.52 |   1219 |            4.77 |               4.74 |         27.1 |
| Before B |            587.3 (14.9) |       1549.6 |      132.52 |   1219 |            4.83 |               4.52 |         27.0 |
| After F  |             617.4 (0.5) |       1359.6 |      108.56 |    887 |            4.74 |               4.24 |         24.5 |
| After G  |             476.1 (1.6) |       1189.7 |      108.56 |    887 |            4.42 |               4.27 |         37.2 |

Pair medians fell 15.7% for main physical footprint and 17.5% for main RSS. JS fell 18.1% and registered chunks fell 27.2%. Intermediate runs C and D with just the recovery change loaded 118.46 MiB. E with deferred session links loaded 108.74 MiB in 1220 chunks. The shared helpers primarily reduced chunk count. Server peak fell 4.6%, below the 10% target. Median navigation increased from 27.05 to 30.85 seconds. Two runs, OS pressure, other activity in the checkout and a slow second launch limit generalization. These measurements precede the pet popup fix. They do not establish a production, whole-machine or startup-speed improvement.

Local measurement inputs and scripts are in `.cache/desktop-memory-20261215/`. Run `python3 .cache/desktop-memory-20261215/main_table.py` against the retained local data. The main window kept its draft and document through a live stylesheet update and reversal, search and a Settings round trip. From the home page, missing-session links consumed their parameters and preserved an unrelated tab. A missing-message link returned to the root. Attempts from Settings during development reloads remained on Settings, so the link checks cover the home page only. The overlay lifecycle script passed on G, including popup reuse across overlapping hide timers, subsequent reclamation, pending island retention and main document continuity.

### Desktop pet popup regression

The default isolated pet had no soul. A context-menu activation on the sprite opened `pet-popup`. Before the fix the enabled Clean action reached the main controller, which refused it with `not-hatched`. The refusal bubble was outside the panel. The popup also queried a local profile for cooldowns even though only the main window owns the encrypted profile. The panel now offers the main hatch screen for eggs, keeps talk and window controls available and uses the main-window snapshot for care deadlines. Idle countdowns stop.

After the fix, opening the hatch screen led to the real Hatch button in Settings. With a hatched sandbox pet, Feed, Play, Pet, Sleep, Clean and Treat raised XP from 0 to 16 and displayed bond from 0 to 21. The controls entered cooldown and became available again. Bare Send raised XP to 18. Focus start/end and Appearance reached the main window. After idle destruction a new popup received the current snapshot and Feed raised XP from 18 to 21. Click-through dismissed the popup and Hide hid the sprite. The native session exited, released the port and removed its temporary home. No existing account was used.

The agent-debug bridge activated controls in macOS Wry. The screen was locked, and native screenshot capture reported `capture region falls outside every monitor`. All button centers hit their DOM controls. Physical mouse delivery, focus under an unlocked desktop and actual OS click-through remain unverified. Settings compilation emitted an optional Mistral `livekit-client` warning. The popup route returned HTTP 200 and the debug log showed no native panic.

The focused checks passed 1146 Jest tests across 28 suites and 40 Node tests. Scoped ESLint, test colocation, static export imports, public entry closure, translation generation consistency, key parity, translation order and changeset validation passed. Existing refusal tests log React act warnings. Full type checking, zero-warning lint and module direction checks remain blocked outside these edits. No production package was built in this pass.

### Unlocked macOS mouse and focus verification · 2026-12-15

The follow-up used a fresh local sandbox with the signed Tauri debug binary and current frontend. macOS delivered Quartz right and left mouse events through the window server. The Tauri bridge observed the sprite and popup in WKWebView, recorded `isTrusted`, focus, visibility, actions and profile updates, and set up the isolated test state. The main Settings Hatch step used the bridge. A single test character and Escape were sent to the sandbox process only. No message text was sent to a model.

The default desktop overlay has `clickThrough: true` in `packages/plugin-contract/src/types/agent-config/pet-settings.ts`. With that setting, a visible sprite could have another window underneath as the actual input target. Initial right-clicks produced no sprite context menu. After disabling click-through in the sandbox, the sprite received a trusted right-button `contextmenu`. This explains a missing menu. It does not establish a cause for unresponsive buttons inside an already open menu.

| Check                                     | Observed result                                                                                                                                                                                                                                                                                            |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First click with Cognia in the background | The native popup held key status before the web document had focus. The first mouse down focused the document, followed by mouse up and a trusted click. The action ran once.                                                                                                                              |
| Text and dismissal                        | The first click focused the textarea. One character appeared, and Escape hid the panel. Clicking outside on the main window also hid it and returned focus to main.                                                                                                                                        |
| Six care actions                          | Each button delivered a trusted click and one corresponding interaction. XP moved from 2 to 18 across the six actions.                                                                                                                                                                                     |
| Rapid reopen                              | Feed, outside click, reopen and Play used the same native popup ID. XP moved from 18 to 21 to 25. Appearance opened the requested tab.                                                                                                                                                                     |
| Main hidden and popup reclaimed           | A new popup accepted Feed with main hidden. XP moved from 25 to 28. Open Pet Settings restored main and selected the pet page.                                                                                                                                                                             |
| Other controls                            | Focus started and ended. Bare Send invoked the template response. Click-through changed the saved flag to true. After resetting that flag in the sandbox, a fresh popup accepted Treat, raised XP from 30 to 33 and displayed its ten-second cooldown. Hide then disabled the sprite and hid both windows. |

The test covered the center and right edge of the primary display. It did not reproduce lost first clicks in an open popup or establish behavior in the user's existing account, across every Space, or on other platforms. The optional Mistral dependency warning recurred. The native log contained one IMK wake-up diagnostic. Text input still succeeded, and no panic was observed. The app reported graceful cleanup, released the port and removed the test home. No production input policy or preference default was changed.

Local traces in `.cache/desktop-memory-20261215/` include `nativeOS5.log`, `nativeCare.log`, `nativeReopen.log`, `nativeFocus4.log`, `nativeHidden.log`, `nativePass.log` and `nativeHide.log`. Native window captures include `clickEgg.png`, `clickAfter.png` and `nativeClick-1797335139372.png`.
