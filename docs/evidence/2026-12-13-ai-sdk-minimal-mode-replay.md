# AI SDK minimal mode verification, 2026-12-13

[Implementation plan](../plans/2026-12-13-ai-sdk-minimal-mode.md) · [Daily driver ledger, R2 and R3](./2026-12-06-coding-daily-driver.md)

P4a and P4b are implemented in the local checkout. P4c has **zero live samples**. No provider, model, endpoint or spending limit was approved for the four-way run. Standard stays the default. No conclusions about quality, cache hits or paid usage follow from the offline checks.

## G1 — first request

The opt-in test runs `resolveSendOptions` and passes the result to the real sidecar dispatcher with an offline stream. It captures the first step's active tools, resolves their schemas through the installed SDK and uses `cl100k_base` to count system text and the serialized array of tool names, descriptions and input schemas separately. The fixture fixes a POSIX workspace at `/proj`, an interactive coding thread, `gpt-4o-mini`, no selected persona and an available `ask_user`. It omits user text, the dynamic meter and provider-specific framing. These are local token estimates.

| Configuration                                    | System | Tool definitions |  Total | Active tools |
| ------------------------------------------------ | -----: | ---------------: | -----: | -----------: |
| Minimal, no project instructions                 |    279 |            1,378 |  1,657 |            8 |
| Standard direct thread                           |    437 |            3,122 |  3,559 |           12 |
| Unscoped resolver with automatic discovery       |    708 |            6,601 |  7,309 |           35 |
| Unscoped resolver with deferral disabled         |    508 |           15,283 | 15,791 |           72 |
| Minimal with this checkout's trusted `AGENTS.md` |  5,667 |            1,378 |  7,045 |            8 |

The controlled case meets 2,000 tokens and cuts 89.5% against the full table, 77.3% against automatic discovery and 53.4% against the new Standard thread. The full table is a controlled comparison in the current build. It is not a measurement of the historical release. **The unrestricted G1 target is unmet.** Trusted project instructions alone can exceed the cap. They and explicit character instructions remain in the request. The eight schemas include the two discovery tools, so deferred operations add no individual schema to this first call.

```sh
COGNIA_MEASURE_AI_SDK_PREFIX=1 pnpm test -- lib/claude/build-options.test.ts --runInBand -t 'measures the AI SDK static prefix'
```

## G2–G4 — local checks

- The renderer and adapter tests cover the host, OS-wrapped execution, container, microVM, desktop and scratch mappings, plan mode, restricted roots, explicit grants and denials, and the read-only channel boundary. Sandbox tools need a unique first-party owner and runtime binding. A deferred MCP denial is addressed to the original operation. These are policy and adapter fixtures. Physical VM isolation and native device handoff still need independent verification.
- The installed AI SDK's OpenAI chat adapter exchanged three requests with a local fixture. The first loaded only resident schemas, the next calls inspected and pruned a result, and the final snapshot retained the original. A separate test captures two serialized requests each from OpenAI Responses, OpenAI Chat Completions, Anthropic and Google. For the same folded history the request bodies match byte for byte after normalizing the changing meter tail. This verifies encoding locally. Both the composer and the session context panel read the 97% overflow guard from result usage instead of displaying the standard 83.5% threshold. Other tests cover eligible 400/422 rejection, partial responses, credential and effort errors, meter-off PII rejection, model changes and one recovery on context overflow. The 422 test checks the file on disk and three separate ledger reservations and outcomes. The write happens once.
- The meter is constructed separately for each model request. It uses published input, output and cache rates when available. The wire supports tiered rates if supplied. The current renderer supplies catalog base and cache rates. Neither a request-local tail nor the offline measurements establish provider cache-hit guarantees.
- The compiled CLI exercised both modes against a loopback endpoint, including tool execution and endpoint mismatch refusal. All seven packaged scenarios passed. Three PTY approvals ran for each of the OpenAI and Anthropic fixtures. The OS sandbox disallowed direct directory creation and file moves even with pinned tools. The same file operation succeeded through the sandboxed shell. A separate directory exercise verified the direct tools without the sandbox. Chromium ran `tests/e2e/web/ai-sdk-minimal-mode.spec.ts` against the static export. It checks disabled Minimal on standalone Web and a staged approval dialog. The desktop control was rendered with an isolated runtime snapshot. On 2026-12-13 low disk space interrupted the sandboxed Tauri debug build during Rust compilation. See the 2026-12-14 follow-up below for the later native launch. A native approval round trip and real external MCP services remain unverified.
- Independent local review covered runtime reachability, PII, translations, static export and co-located tests. The retained-session window and mixed-experiment findings have regression tests. The requested sandbox tier travels as diagnostic metadata independent of permission grants. Tests cover the Host OS label and the microVM diagnostic even with an empty tool list. The plugin contract needs a coordinated K2 authoring-kit release before distribution. No external repository or plugin mirror was changed for this work.

## G5 — matched replay protocol

Run the following offline checks before considering a paid run.

```sh
pnpm bench:coding-replay:test
node scripts/bench/coding-replay/run.mjs check
```

The first command exercises the grader and reporting logic. The second verified all ten parent commits and reference paths in this checkout. For the two Rust tasks the runner appends only the reference commit's final test module under `replay_reference_tests` and checks that the verifier ran it. The approval task states the helper signature required by that reference module. The reference implementation stays out of the candidate.

After approval, use the built CLI and an explicitly trusted disposable worktree root. Invoke `run.mjs run --lane cognia` separately with each pair below, holding `--experiment`, `--provider`, `--model`, `--endpoint`, `--worktree-root` and `--rounds 2` constant. Use a credential-free base URL or `provider-default`. The runner validates the effective deployment and workspace trust against the CLI result. The caller must control spending at the authorized endpoint.

To resume an interrupted experiment, keep the same arguments. The runner skips recorded trials, including failed verifications. It reserves each task, arm and round before dispatch, then publishes the result by renaming the reservation. An unfinished `.json.pending` file blocks another dispatch of that trial. Check the endpoint's usage and recover any complete result before deciding whether a repeat is necessary. Do not clear reservations automatically. Missing counters, zero total input and unknown prices leave G5 unverified even if a partial sum looks plausible.

| Engine           | Mode     | Tasks × rounds | Completed live |
| ---------------- | -------- | -------------: | -------------: |
| claude-agent-sdk | pure     |         10 × 2 |              0 |
| claude-agent-sdk | enhanced |         10 × 2 |              0 |
| ai-sdk           | enhanced |         10 × 2 |              0 |
| ai-sdk           | minimal  |         10 × 2 |              0 |

`run.mjs report --experiment <name>` compares matched task/round pairs. Duplicate or incomplete cells, mixed deployments, unverified identity and missing cost or input data cannot establish a pass. Costs marked `(est.)` use the local price catalog. They are estimates, not invoices. Total input includes fresh input, cache reads and cache creation once each. G5 requires at least 20% lower mean input **and** cost per task than AI SDK Standard, and a pass rate at least as high. Report both official-engine arms alongside the comparison. Keep tool-selection accuracy and actual cache metrics open until measured.

## Local verification boundaries

These results belong to the shared checkout on 2026-12-13. The combined Jest run enabled prefix measurement and used the local workspace worker. It excluded the packaged CLI suite, which ran separately.

| Check                                                     | Observed result                                                                                                                                                                                    |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host, contracts, CLI, UI and persistence                  | 3,619 tests passed across 76 Jest suites                                                                                                                                                           |
| Packaged CLI                                              | 7 of 7 scenarios passing in `cli/src/cli/coding-loop.bundle.test.ts` using loopback providers                                                                                                      |
| `pnpm sidecar:test`                                       | 3,642 passed, 11 skipped, 0 failed                                                                                                                                                                 |
| `pnpm bench:coding-replay:test` and the reference check   | 14 tests passed and all 10 reference tasks verified                                                                                                                                                |
| `pnpm test:e2e:build` and focused `pnpm test:e2e:changed` | 138 pages generated and one Chromium test passed in `tests/e2e/web/ai-sdk-minimal-mode.spec.ts`                                                                                                    |
| Packages and static checks                                | Package builds, plugin contract declarations, CLI and Sidecar type checks, docs type check, ESLint, settings sync, locale generation and static export checks passed                               |
| `pnpm typecheck`                                          | The root check reported theme props in `components/ai-elements/agent.tsx` and `components/common/structured-config-editor.test.tsx` outside this change                                            |
| `pnpm audit:colocated-tests`                              | Missing Rust tests in `crates/cognia-collab-server/src/store/directory.rs` and `src-tauri/src/pi_sessions.rs`                                                                                      |
| `pnpm audit:modules`                                      | Shared checkout has unresolved module ownership, dependency, API, table access and size issues. The report includes an unowned SSH workspace and missing dependencies for eval, media and workflow |
| `pnpm audit:sidecar-architecture`                         | Four findings in the hook handler index, code-index worker benchmark and Claude SDK conformance case                                                                                               |
| `pnpm audit:e2e-governance`                               | Runtime skip in `tests/e2e/share/public-share-view.spec.ts`                                                                                                                                        |
| `pnpm cognia-plugins:check`                               | Host ABI and the pinned authoring kit differ. The local plugin mirror also differs from the pinned v0.2.7 release. Coordinate K2 from a clean checkout before distribution                         |

## Follow-up verification, 2026-12-14

- A CLI session now rebuilds its AI SDK tools on the next turn after an acknowledged transition into or out of plan mode. The retained transcript survives the transition. The tests cover approval during a send, a refused mode change and a failed close followed by a retry.
- In the cache-write fixture the old estimate was $0.001290. Counting the flat total and its TTL breakdown only once gives $0.000915. Partial usage retains the reported counts and carries an incomplete marker through the CLI transcript. The meter withholds estimates when charges are unknown. Explicit zero output remains valid. Native and nested SDK counts both preserve cache reads.
- A 100-token hold previously allowed 100 tokens for the next request when the step lacked usage and the final result reported 80 input and 10 output. The next cap is now 10 for absent, empty, partial and complete step reports.
- The local Tauri debug build finished. The development renderer could not complete under disk pressure. Reusing that binary with the 2026-12-13 static export and a fresh sandbox reached onboarding in the real system webview. The debug bridge reported helper v3. The hidden webview's animation clock stopped and the first interaction timed out. Startup logs included an `installUuid` settings error and a scheduler error. Desktop switching, a native approval round trip and physical isolation remain unverified. The temporary binary and sandbox were removed after shutdown.

The prefix measurement was repeated with the same five results as on 2026-12-13. The four-arm experiment still has zero live samples. These checks do not establish savings on real tasks.

| Check                                    | Observed result on 2026-12-14                                                                                                                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host, contracts, CLI, UI and persistence | 3,696 tests passed across 79 Jest suites, with prefix measurement and the local workspace worker enabled                                                                                          |
| Packaged CLI                             | 7 scenarios passed against loopback providers. Both provider fixtures exercised three interactive approvals. A missing usage report in a four-request turn correctly marked the result incomplete |
| Replay                                   | 19 offline tests passed. All ten parent commits, reference paths and hidden test modules were checked                                                                                             |
| Sidecar                                  | 3,669 passed, 11 skipped, 0 failed. A file watcher test timed out on an earlier run, then passed in isolation and on the full rerun with two workers                                              |
| Builds and static checks                 | Package builds, plugin contract declarations, CLI and sidecar type checks, ESLint, co-located tests, locale generation and sorting checks, i18n lint and static export lint passed                |
| Root TypeScript                          | Five diagnostics outside this change. Two were in `lib/mcp/oauth-tauri.test.ts` and three were in `lib/scheduler/task-scheduler.test.ts`                                                          |
| Repository audits                        | Module boundaries and size, sidecar architecture, the public-share E2E skip and the plugin ABI and mirror checks remain open. No baselines or pins were changed                                   |
