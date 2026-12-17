# Review repairs for sync, SSH, plugins, CLI and automation

- Status: verifying
- Lane: standard
- Created: 2026-12-17
- Updated: 2026-12-17
- Related: ADR-0082, ADR-0198, ADR-0250

## Original request

> 使用 subagent 并行复核并修复上述所有 P1 和 P2 问题，补充回归测试，修复后再独立审查一轮，注意保留其他会话的并发修改。

## Knowledge

| ID  | Statement                                                                                                     | State    | Basis                                                                  | Depends on |
| --- | ------------------------------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------- | ---------- |
| O1  | Interrupted work could lose a user's changes or reuse an obsolete account, window or search policy.           | Verified | Regression failures on macOS, 2026-12-17, detailed below               | -          |
| O2  | The installed npm returns a map keyed by package name. The previous kit reader indexed an array.              | Verified | Local npm 12.2.3 pack fixture and failed SDK archive build, 2026-12-17 | -          |
| C1  | The working tree contains other sessions' staged files and overlapping edits. Plugin publication is deferred. | Observed | Shared Git status and local-only authorization, 2026-12-17             | -          |
| G1  | Repair the 21 review findings and verify each affected boundary locally.                                      | Agreed   | Original request, 2026-12-17                                           | C1         |

## Problem frame

Exercise failure and recovery paths with real Git repositories, controlled clocks, browser interactions, typed fixtures and the built kit. Keep the shared index and remote repositories unchanged. The status below covers the local changes under review on 2026-12-17.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                                      |
| ------------ | ------ | -------------------------------------------------------------------------------- |
| scale        | high   | Multiple TypeScript projects, a Rust crate and a portable plugin kit             |
| technical    | high   | Worktree ownership, interrupted publication and asynchronous account transitions |
| coupling     | high   | Shared CLI loaders, provider settings and runtime tool admission                 |
| requirement  | low    | Review IDs and local publication boundary established                            |
| verification | high   | Native desktop, external services and remote SSH require separate environments   |
| risk         | high   | Incorrect recovery can remove work or allow an unintended action                 |

## Risks

| ID  | Risk (impact)                                      | Severity | Source                | Claim                                                                                | Refuted by                                                                     |
| --- | -------------------------------------------------- | -------- | --------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| R1  | Loss of remote work                                | high     | F01–F03               | Cleanup requires exact ownership and terminal state. Recovery respects live holders. | A colliding run is claimed or a published tip becomes prepared                 |
| R2  | Stale, missing or misrouted user data              | high     | F04–F07, F10–F15, F18 | Incomplete work stays pending, replies stay scoped and local drafts survive.         | A partial list replaces a mirror, a stale account dispatches or a draft resets |
| R3  | Tool or process runs outside its intended lifetime | high     | F09, F16–F17, F19–F21 | Shutdown, cancellation, viewport selection and window admission remain bounded.      | Orphan worker, hidden match, expired target or widened permissions             |
| R4  | Inconsistent plugin artifacts                      | high     | F08                   | A local kit with the live Host ABI installs independently.                           | Digest mismatch or independent plugin build failure                            |
| R5  | Cross-session integration failures                 | medium   | C1                    | Shared project checks remain usable.                                                 | Root type errors or workflow contract failures                                 |

## Verification obligations

| ID  | Risk           | Method                                                               | Independence   | Evidence                                                                                                                                                    | Coverage                                                                                                          | Status |
| --- | -------------- | -------------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------ |
| V1  | R1             | SSH workspace, Git host, team runtime, footer and module Jest suites | tool           | 163 tests plus 9 manifest tests passed                                                                                                                      | Real temporary Git repositories over a local shell, simulated SSH loss                                            | passed |
| V2  | R2             | Focused Jest runs including the search cache and agent tool bridge   | tool           | 12 suites, 372 passed, 1 skipped                                                                                                                            | Includes late account changes, fake IndexedDB, partial server pages and jsdom                                     | passed |
| V3  | R2             | Chromium component probe for F18                                     | real-env       | English Env field retained staging through Shift+Tab, Enter, Space. Focus returned to Collapse. Chinese denial reason survived expansion.                   | Real dock and form components, fixture session and delivery adapters                                              | passed |
| V4  | R3             | CLI RPC, installer, patch layout and DocumentViewer Jest suites      | tool           | 77 passed, including real Ink rendering at 20, 40, 80 and 160 columns                                                                                       | POSIX subprocess, no Windows host                                                                                 | passed |
| V5  | R3             | Window, inspector, composer and dispatch tests                       | tool           | 10 Jest suites, 901 passed, 1 skipped. 28 Rust worker and background tests passed with tauri-host.                                                          | Fake clocks and native code paths without a live Accessibility target                                             | passed |
| V6  | R4             | Build, verify and bootstrap kit, run independent authoring proof     | tool           | 16 manifest files verified, 59 runtime exports, 410 typechecked plugin files, 105 helper tests passed, Python wheel imported, 80 frontend packages produced | Isolated checkout with current Host inputs. SheetJS archive supplied locally after checking the lockfile SHA-512. | passed |
| V7  | R1, R2, R3, R4 | Three separate reviewers checked repaired paths                      | fresh-reviewer | Follow-up tests and rechecks covered the cases in D2 and D3                                                                                                 | Code inspection, intercepted HTTP, controlled timers and a CLI build in memory                                    | passed |
| V8  | R5             | Root TypeScript and extra CLI release contract run                   | tool           | Four TypeScript diagnostics outside the repair hunks. 9 of 10 additional CLI contract tests passed.                                                         | See X1 and X2                                                                                                     | failed |
| V9  | R4, R5         | Repository gates and Node tests                                      | tool           | Plugin pin, module ownership, co-located tests, locale checks and scoped lint passed. 20 plugin and shared bundler tests passed.                            | Local gate runs with concurrent edits present                                                                     | passed |

## Decisions

| ID  | Date       | Decision                                                                                                                                       | Action    | Based on | Reversal trigger                                                         |
| --- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------- | -------- | ------------------------------------------------------------------------ |
| D1  | 2026-12-17 | Rebuild the kit in an isolated checkout, accept both npm archive shapes and prepare a local file lock.                                         | implement | O2, C1   | Host ABI or npm archive format changes                                   |
| D2  | 2026-12-17 | Exercise marker collisions, lost publication replies, overlapping retries, partition forwarding and caller options hidden by primary defaults. | harden    | O1, G1   | A previously failing sequence can be reproduced again                    |
| D3  | 2026-12-17 | Retain dock focus and share CSS asset exclusions across Ink and CLI binary builds.                                                             | harden    | G1       | A keyboard toggle loses focus or the CLI tries to resolve browser images |

## Residual risks

| ID  | Residual                                                                                | From       | Why still open                                                                                                            | Next action                                                                                     | Status   |
| --- | --------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | -------- |
| X1  | Root typecheck has four errors                                                          | V8         | Concurrent plugin attachment test mock, SubAgent.sessionId and two Dexie.Transaction annotations outside the repair hunks | Recheck after the owning sessions reconcile their edits                                         | open     |
| X2  | Additional release test expects a literal v7 tag                                        | V8         | scripts/build/cli-bun-contract.test.mjs checks for a tag while release.yml pins the action by commit with a v7 comment    | Update the release contract separately, preserving the pinned action                            | open     |
| X3  | No end-to-end remote SSH, live macOS Accessibility, Tauri shell or external model check | R1, R2, R3 | Local fixtures isolate failure conditions                                                                                 | Validate on controlled release hosts before deployment                                          | open     |
| X4  | Publication deferred                                                                    | R4         | User requested local preparation only                                                                                     | Revalidate the final committed Host ABI before publishing and pin the actual publication commit | accepted |

## Outcome

| ID  | Signal                                                                   | How / when measured                                                      | Result                                                                                                    | Status |
| --- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ------ |
| M1  | Recovery and dispatch regressions are reproducible and pass after repair | Focused suites and independent rechecks on 2026-12-17                    | All 21 reviewed cases covered locally, including follow-up counterexamples                                | met    |
| M2  | Local kit matches the Host                                               | Bootstrap, independent proof and pnpm cognia-plugins:check on 2026-12-17 | Kit 6f650f6b79afb6881bba98794c0766ad2db1d5c804db5ca1159f682fca2f7cd4 validated against the working inputs | met    |
