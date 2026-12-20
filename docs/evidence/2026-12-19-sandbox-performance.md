# Evidence ledger: sandbox performance

- Status: verifying
- Lane: standard
- Created: 2026-12-19
- Updated: 2026-12-19
- Related: [Plan](../plans/2026-12-19-sandbox-performance.md), [baseline study](../research/sandbox-performance-2026-12-19.md)

## Original request

> 那你结合调研结果和业内最佳实践，制定一个完整的沙箱性能优化方案，然后按优先级逐项落地，做好真实环境下的性能对比和回归验证。

## Knowledge

| ID  | Statement                                                                                     | State       | Basis                                                                                         | Depends on |
| --- | --------------------------------------------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------- | ---------- |
| O1  | Confined Python kept writing after Stop.                                                      | Verified    | Local readiness and late-write markers, 10/10, 2026-12-19                                     | -          |
| O2  | Idle input missed a fresh proof.                                                              | Verified    | Loopback WebSocket, static fixture, same day                                                  | -          |
| O3  | Concurrent JSX callers duplicate work.                                                        | Verified    | 8 posts for identical input in Chrome 151                                                     | -          |
| O4  | Large CLI text transfers use JSON byte arrays.                                                | Verified    | 1 MiB of z requires 4.2 MB on the wire                                                        | -          |
| H1  | Runtime-scoped daemon queries reduce warm discovery costs as unrelated containers accumulate. | Verified    | Two live Docker samples at 16 owned containers                                                | -          |
| H2  | One event loop cuts isolated command latency by at least 5%.                                  | Invalidated | Two independent 50-pair serial runs gave 3.0% and 2.0% wall-time reductions, below the target | -          |
| G1  | Eliminate work after Stop and recover idle interaction.                                       | Agreed      | Original request and plan                                                                     | O1, O2     |
| G2  | Reduce repeat work and time to useful feedback under the same isolation policy.               | Agreed      | Original request and plan                                                                     | O3, O4     |

## Problem frame

G1 requires terminal cleanup and control proofs. For G2 measure first output independently of completion and retain all admission checks. The study distinguishes measured local costs from conditional remote costs.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                   |
| ------------ | ------ | ------------------------------------------------------------- |
| scale        | medium | Interactive calls and local bursts to 16 helpers              |
| technical    | high   | OS-dependent process lifecycle, streams and ownership         |
| coupling     | high   | Native protocol, plugin dispatch and UI share a call boundary |
| requirement  | medium | End-user workload distribution is unknown                     |
| verification | high   | Several hosts need native integration                         |
| risk         | high   | Misrouting could weaken confinement or deliver stale input    |

## Risks

| ID  | Risk (impact)                                           | Severity | Source | Claim                                                                                  | Refuted by                                                               |
| --- | ------------------------------------------------------- | -------- | ------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| R1  | Stop acknowledges live work                             | high     | O1     | Cancelling a matching run stops supervised children and releases registration          | Late write, live child, duplicate terminal result                        |
| R2  | Controller starves or receives stale evidence           | high     | O2     | Idle capture wakes only for authorized activity, proofs stay single use                | Timeout, replay, observer refresh                                        |
| R3  | Faster discovery selects a different runtime            | high     | H1     | Labels, uniqueness, readiness, stopped and exceptional routes retain their checks      | Wrong owner or key, accepted duplicate or failed health                  |
| R4  | Protocol optimization corrupts output or executes twice | high     | O4     | Preserve old helpers, refusal, limits, Unicode, final authoritative result and privacy | Replay, extra bytes, forged progress, credential disclosure              |
| R5  | Preview cache aliases sources or retains failures       | medium   | O3     | Share only pending identical work, release on error and reset                          | Wrong output, repeated failure without retry                             |
| R6  | Misleading metrics or regressions elsewhere             | medium   | H2     | Separate observed latency, child time and readiness, verify cross-module integration   | Zero short durations, queue double counted, changed-path compile failure |

## Verification obligations

| ID  | Risk                   | Method                                                            | Independence | Evidence                                                                                                        | Coverage                                     | Status  |
| --- | ---------------------- | ----------------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------- |
| V1  | R1                     | Real Python and child-process regression                          | real-env     | stop/before.log and stop/final.log, 10/10 prevented late writes                                                 | macOS kernel and Python, excludes Tauri UI   | passed  |
| V2  | R2                     | Loopback Host, bridge, decoding, hook and controller replay tests | real-env     | input/ trace, four accepted after intervention                                                                  | Static JPEG and RPC fixture                  | passed  |
| V3  | R3                     | Paired Bollard discovery and two exec calls                       | real-env     | container/proxy and proxy-replicate, 40 pairs each per population                                               | Live Colima, fixture supervisor              | passed  |
| V4  | R4, R6                 | Helper tests plus mixed-version transfers                         | real-env     | shell/final/client.json, shell/mixed.log, shell/final-rust.log. Legacy and modern helpers returned exact bytes. | macOS release executables                    | passed  |
| V5  | R5                     | Worker traffic and equivalent compiled output                     | real-env     | jsx/before/jsx.json and jsx/final/jsx.json, 20 rounds each                                                      | Chrome 151, no full-page paint               | passed  |
| V6  | R1, R2, R3, R4, R5, R6 | Focused suites, audits and gates                                  | tool         | final-jest.log, 307 passed. Rust and native checks detailed below.                                              | Local changed paths                          | passed  |
| V7  | R6                     | Repository-wide quality gates                                     | tool         | typecheck-final.log, lint.log, lint:i18n.log and audit:colocated-tests.log                                      | Failures outside the scope of these changes  | failed  |
| V8  | R1, R6                 | Native webview through the two real command macros                | real-env     | native/ipc/launch.log, successful run, 4 stopped, duplicate stops refused, timeout 124                          | Tauri 2.12.2 WKWebView with an isolated page | passed  |
| V9  | R1, R6                 | Full application test build                                       | tool         | native/tauri.log, stopped with 1162 MiB free                                                                    | Full application smoke unavailable           | blocked |

## Decisions

| ID  | Date       | Decision                                                                            | Action     | Based on   | Reversal trigger                                                                 |
| --- | ---------- | ----------------------------------------------------------------------------------- | ---------- | ---------- | -------------------------------------------------------------------------------- |
| D1  | 2026-12-19 | Fix cancellation and wake active streams before tuning throughput.                  | implement  | O1, O2     | Native lifecycle or authorization regression                                     |
| D2  | 2026-12-19 | Share pure compilation, scope daemon discovery and negotiate text before execution. | implement  | O3, O4, H1 | Results diverge or a compatibility check fails                                   |
| D3  | 2026-12-19 | Retain per-command isolation, test startup cost separately.                         | experiment | G2         | Evidence of material remaining cost and a verified process-isolation alternative |

## Residual risks

| ID  | Residual                                                      | From       | Why still open                                                              | Next action                                                                                | Status |
| --- | ------------------------------------------------------------- | ---------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------ |
| X1  | Windows, Linux, managed remote and physical display paths     | R1, R2, R3 | Distinct runtime and hardware                                               | Run target-host cancellation and idle screen acceptance before release there               | open   |
| X2  | Cross-checkout failures                                       | V7         | Plugin, account, prototype and other concurrent files                       | Re-run global gates after those changes settle                                             | open   |
| X3  | Full Cognia webview, bootstrap and production ACL integration | V9         | Insufficient local disk for the full Tauri graph                            | Use the full desktop CI build and exercise Canvas and an adjacent page                     | open   |
| X4  | WSL guest descendants                                         | R1         | The Windows side can reap wsl.exe but does not get a guest teardown receipt | Exercise a delayed write and process-tree check in Windows with WSL before releasing there | open   |

## Outcome

| ID  | Signal                                    | How / when measured                    | Result                                                                  | Status  |
| --- | ----------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------- | ------- |
| M1  | Stop and idle control                     | Python and local WebSocket, 2026-12-19 | 0 to 10 successful stops, 1 to 4 accepted keys                          | met     |
| M2  | Warm Docker and JSX                       | Live Docker and browser, 2026-12-19    | Approximately 30% faster two-exec fixture at 16 and 8 to 1 Worker posts | met     |
| M3  | CLI output and transfer                   | Paired release helpers, 2026-12-19     | First activity 344.82 to 31.34 ms. 1 MiB text write 62.30 to 45.23 ms.  | met     |
| M4  | Short-command wall time at least 5% lower | 50 alternating pairs of eight, twice   | 3.0% and 2.0%, CPU time about 9% lower                                  | not-met |

## Measurement notes

2026-12-19, Apple M4 Pro, macOS 26.5.2, 48 GB, AC power. The working tree was shared. The comparison started at 6c132b60c4. Other commits advanced HEAD to 7824f28ad6 without changing any of the measured sources. The isolated helper binaries were built with Cargo release mode and the lockfile. All times below are milliseconds. P95 is a descriptive nearest rank, equal to the maximum for the ten-stop experiment. No production percentile is inferred. Report a speed improvement only when the median difference exceeds twice the larger median absolute deviation (MAD). The same-machine paired trials alternate order, except the browser and Stop baselines, which were recorded before the edits.

### Correctness and responsiveness

- **Stop**. One warmup per arm, then ten interpreters writing readiness and completion markers separated by 350 ms. Before, the ten requests returned false and every later write landed. After, all ten were accepted, returned 130 and left no completion marker. Stop to terminal result was 355.5 to 2 ms with p95 380 to 11. The bare control median stayed at 1. This measures time until work was stopped, not acceleration of Python. Forked writer, cancellation before spawn, blocked stdin, duplicate IDs, timeout and rerun ownership have dedicated checks. Bare Python now also uses the per-stream 1,000,000 byte cap and truncation marker.
- **IPC**. A small hidden macOS Tauri 2.12.2 WebView loaded a local page and invoked the real Canvas Rust source with its command macros. Both runs got exact normal output, four successful stops with partial stdout and exit 130, four rejected duplicate stops and an expiry with exit 124. The final run measured 3 ms for each Stop acknowledgement plus result. The extra IPC harness used the installed Tauri libraries and its own configuration. The full application test build did not finish.
- **Desktop**. A static 805-byte JPEG, an idle interval and four keys 100 ms apart went through the native Rust host, local WebSocket, stream decoder and production hook with a fixture RPC adapter. Before, acquisition took 1,864 ms and three keys timed out at 5,001 ms each. After, three runs accepted 12/12 with waits of 0–2 ms. Adding 30 ms to the RPC acknowledgement still accepted 12/12 with waits of 32–172 ms. One JPEG per run, then headers only. A separate two-WebSocket registry test sent four keys to a computer-server fixture and rejected all four proof replays. Authorization, generation and fence remain mandatory.
- **Preview**. Chrome 151, local Babel Worker, 5,445-character source, eight calls, two warmups and 20 samples per case. Concurrent posts fell from eight to one, median 28.55 to 3.65, MAD 0.55 to 0.55 and p95 31.50 to 4.90. Serial control 4.00 to 3.45, within noise. All outputs matched. The intermediate run before reset hardening measured 3.75. Rendering the full page was outside the timed interval.

### Docker

Colima, Docker Server 29.5.2, ARM64, local Debian bookworm-slim. Four warmup pairs then 40 alternating pairs per row, repeated with newly created fixtures. The extra commands check PID 1 and the fixture key, then echo a known result. This includes actual Docker exec traffic. It excludes image pulls, admission, production sandboxd and Agent startup. The real discovery test is opt-in and requires isolated, labeled containers. Each round removed all 17 test containers. After four rounds all 68 were gone. Colima was stopped again and the CLI context remained default.

| Workload                         | First trial, median | Replication, median | Replication, p95 |
| -------------------------------- | ------------------: | ------------------: | ---------------: |
| Discover, 1 owned                |         4.14 → 3.37 |         4.34 → 3.55 |      5.83 → 5.60 |
| Discover, 16 owned               |        21.11 → 3.31 |        20.57 → 3.72 |     32.42 → 7.16 |
| Discover and two execs, 1 owned  |       47.22 → 47.23 |       45.82 → 44.29 |    53.99 → 59.96 |
| Discover and two execs, 16 owned |       64.42 → 44.84 |       62.87 → 44.09 |    89.47 → 68.07 |

At 16 owned containers both two-exec trials were faster in 39/40 pairs. With one owned container, discovery alone narrowly missed the noise gate on the first trial. The combined path was inconclusive both times and p95 rose in both trials (first 59.45 → 61.19). No single-container speed claim. The running state only removes an inspect in eligible cases. A failed health check never authorizes a command.

Six local span names cover total, prepare, slot_wait, command, discovery and ready under sandbox.task or sandbox.runtime. Slot wait, discovery and readiness fall inside preparation. The command timer begins after exec setup. Do not add these nested spans to total or combine them with the existing Agent receipt queue duration.

### CLI

The original Node executor used the same byte conversion applied by the old session router. The treatment used the current executor and original text. The client interval starts before encoding and ends with the parsed result, excluding file readback. Both arms verified the output and read back written files. Two warmups precede 24 pairs, or 12 for the sleep workload. Negotiation is lazy and shared by that executor, so these are warm client numbers.

| Workload                      | First trial, median | Final rerun, median | Final rerun, MAD | Final rerun, p95 |
| ----------------------------- | ------------------: | ------------------: | ---------------: | ---------------: |
| Short marker                  |       35.08 → 31.27 |       27.27 → 27.38 |      2.70 → 3.41 |    44.75 → 45.36 |
| 4 KiB write                   |       37.86 → 37.36 |       40.75 → 29.62 |      6.53 → 2.23 |    51.88 → 50.55 |
| 1 MiB write                   |       63.18 → 35.04 |       62.30 → 45.23 |      6.22 → 3.45 |    77.98 → 51.02 |
| First activity                |      341.01 → 28.12 |      344.82 → 31.34 |      4.74 → 5.21 |   353.98 → 36.85 |
| Completion after 300 ms sleep |     341.01 → 344.99 |     344.82 → 347.77 |      4.74 → 4.32 |  353.98 → 359.82 |

The one-shot helper can report one fixed first-output event. It streams no child content. Only an unambiguous local invocation with a host run and tool ID publishes a journal update. Silent commands still produce only the final result. There was no material completion gain for the sleep workload or reliable gain at 4 KiB. The separate helper-only 1 MiB ASCII request shrank from 4,195,023 to 1,049,296 bytes. Short results with zero wire duration fell from 30/30 to 0/30. Timeout units remain integer seconds.

Helper-only burst medians for 1/4/8/16 simultaneous commands, 30 pairs, were 28.15/38.48/47.26/72.22 before and 28.91/37.00/45.50/67.28 after. All were within the noise gate. Eight sequential calls had a noisy p95 increase from 315 to 368 during the mixed workload. Isolated replications with 50 pairs each saw p95 239.37 → 234.92 and 231.69 → 231.48. Final median 219.91 → 215.43 was below the 5% goal and within noise. Child CPU time for the eight calls, including the helper, fell from 162.68 to 148.10. Keep the simpler event loop for that CPU reduction. Preserve per-command isolation. No pooled mutable shell, increased concurrency or speculative warm instances were introduced.

## Regression checks and rerun guide

Run from the checkout with its locked toolchain. The benchmark evidence folder accompanies this report in the local session. No captured command output or identifiers are exported as telemetry.

- Build the helper with `cargo build --locked --release -p cognia-exec-sandbox --bin cognia-sandbox-exec`. Set `COGNIA_SANDBOX_EXEC` to its absolute path for the Node suites. Run `pnpm test -- cli/src/runtime/sandbox/os-sandbox-exec.test.ts lib/sandbox/session-runtime.test.ts lib/sandbox/os-exec-bridge.test.ts lib/plugin/api/sandbox-api.test.ts lib/artifacts/react-runtime-loader.test.ts lib/native/code-execution-strategy.test.ts hooks/canvas/use-code-execution.test.ts hooks/automation/use-sandbox-desktop.test.ts hooks/automation/use-sandbox-desktop-stream.test.ts lib/remote-desktop/native-stream.test.ts lib/remote-desktop/frames.test.ts lib/automation/sandbox-client.test.ts --runInBand`. Final run 307 passed, 12 suites. Separately the Canvas panel and side-panel suites passed alongside their hooks. The old helper passed the large Unicode, NUL and malformed UTF-16 round-trip through the new client.
- `cargo test -p cognia-exec-sandbox --lib --bins` passed 266 tests. The standalone Python handler harness passed 11. `cargo test -p cognia-remote-desktop --lib` passed 135. `cargo test -p cognia-automation --lib cua_sandbox` passed 381, ignored 11, followed by four focused passes including the new registry loopback test. `cargo test -p cognia-external-agent --features container-exec --lib container_backend` passed 67 and ignored one. `cargo test -p cognia-sandbox-pool --features docker --lib docker::` passed 183 and ignored five. The real engine test among those five was exercised separately. These counts overlap reruns.
- To reproduce discovery use an isolated Docker engine, one running runtime labeled for the test deployment and key, and a duplicate key assigned to a stopped and a running container. Use the labeled fixture driver in container/engine-proxy.py with the Docker-feature test executable. It sets the COGNIA_TEST_RUNTIME variables for `docker::persistent::tests::real_engine_filtered_runtime_discovery`. Use shell/final/client.mjs and shell/final/serial.py with both binaries under the corresponding before and after build folders. For the baseline Node source use the pre-change revision. The browser fixture bundles the actual transform loader and serves public/artifact-runtime on loopback.
- Preflight found tests beside all modified sources. It prompted the reset-before-first-post test, the real child acknowledgement test, and moving Windows fallback taskkill off the async thread. Rust formatting matched on changed lines, with prior unrelated formatting left alone. Changed-file ESLint, whitespace, static export, Rust architecture and locale sorting passed.
- The last broad TypeScript run reported 97 diagnostics outside the changed files, starting with `cli/src/tui/runtime/plugin-controller.ts(1199,26): error TS2339: Property 'description' does not exist on type 'RecommendedMarketplaceSource'.` Global ESLint returned six unrelated warnings, locale lint found 24 missing references, and the co-located audit listed eight unrelated plugin source files. No baseline was relaxed. The isolated full Tauri build was stopped before exhausting disk. The actual app window, full release bundle, live remote providers, Windows/WSL and native Linux backend remain outside this acceptance.
