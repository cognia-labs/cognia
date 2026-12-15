# Evidence ledger: coding daily driver

- Status: building
- Lane: deep
- Created: 2026-12-06
- Updated: 2026-12-14
- Related: [ADR-0268](../content/docs/en/adr/0268-daily-coding-drives-official-harnesses-through-one-converged-loop.md), [plan](../plans/2026-12-06-coding-daily-driver.md), commit 1507ec6d14, replay harness `scripts/bench/coding-replay/`, friction log [template](./2026-12-06-coding-daily-driver-friction-log.md)

<!--
Edit by hand; keep the table shapes, because `ledger.mjs check` parses them.
Status: exploring | building | verifying | closed
Lane:   standard | deep
IDs are unique across the whole file. Depends-on / Risk / From cells take
comma-separated IDs. Use "-" for an empty cell.
-->

## Original request

> 继续实现，完整的实现，注意同时清理死代码之类的，除非遇到不可能解决的问题，不然不要问我，直接全部完成

## Knowledge

<!--
Prefix → kind: O observation · H hypothesis · G goal/outcome · C constraint
· A assumption · Q open question.
State (O/H/A/C): Observed | Hypothesized | Verified | Contested | Unknown | Invalidated
State (G):       Proposed | Agreed | Revised
State (Q):       Open | Answered
Basis: where it comes from + scope + date, e.g. "sidecar log 2026-10-21, macOS only".
-->

| ID  | Statement                                                                                                                                                                                                                                                                                                                                                                                                                                                            | State        | Basis                                                                                                                                                                                                                                                                                                                                                                                               | Depends on |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| G1  | The developer uses Cognia as the daily driver for coding instead of the Claude Code and Codex CLIs                                                                                                                                                                                                                                                                                                                                                                   | Agreed       | ADR-0268, grill 2026-12-06                                                                                                                                                                                                                                                                                                                                                                          | -          |
| G2  | Each phase is judged by the same replay set and budgets: warm start ≤1.5 s, cold ≤3 s, send overhead p50 ≤300 ms, reopen a thread ≤100 ms, first open ≤300 ms, no long task over 50 ms                                                                                                                                                                                                                                                                               | Agreed       | ADR-0268 §14, calibrated after the baseline                                                                                                                                                                                                                                                                                                                                                         | G1         |
| O1  | Before P0, boot milestones lived only in memory, there was no composer-ready instant, no thread-switch timing, dispatch had one undivided measure, external agents marked dispatch before their history and session-link preparation, and the sidecar's spawn → ready was not timed                                                                                                                                                                                  | Observed     | code at 1507ec6d14: `lib/boot/boot-progress.ts`, `lib/perf/chat-turn-performance.ts`, `hooks/chat/agent-chat-external-turn.ts:656`, `crates/cognia-sidecar/src/supervisor.rs`                                                                                                                                                                                                                       | -          |
| O2  | P0 instruments all of them on the existing perf path: `boot:<milestone>`, `boot:recovery:<group>`, `boot:recovery-checkpoint:<group>`, the sidecar's spawn → ready as a native log line the harness reads (`sidecar ready <n> ms after spawn`), `app:composer-ready`, `chat:switch:{first-open,reopen}:*`, `chat:dispatch:{history-read,resolve-send-options,settings-get,context:<module.id>}`; the external dispatch mark moved to the call that reaches the agent | Verified     | unit tests: `lib/perf/app-timing.test.ts`, `lib/perf/chat-switch-performance.test.ts`, `lib/boot/boot-progress.test.ts`, `lib/recovery/probes.test.ts`, `lib/recovery/default-probes.test.ts`, `context-contributions.test.ts`, `composer-box.test.tsx`, `chat-store.test.ts`, `use-sessions.test.ts`; `cargo test -p cognia-sidecar --lib -- ready_measures sidecar_status` (3 passed), 2026-12-06 | O1         |
| O3  | The replay harness validates its 10 tasks (frontend 1, lib 5, sidecar 2, Rust 2), and every scoped source and hidden test exists at its reference commit                                                                                                                                                                                                                                                                                                             | Verified     | `pnpm bench:coding-replay:test` (11 passed); `git cat-file -e <commit>:<path>` for every path, 2026-12-06                                                                                                                                                                                                                                                                                           | -          |
| O4  | Free disk space was 4–13 GB during P0 and the volume filled once mid-session; a desktop debug build needs about 9 GB and each replay worktree several GB more                                                                                                                                                                                                                                                                                                        | Observed     | `df -h`, ENOSPC 2026-12-06                                                                                                                                                                                                                                                                                                                                                                          | -          |
| C1  | Every replay run uses an endpoint and model the person confirmed first. The harness has no defaults for either                                                                                                                                                                                                                                                                                                                                                       | Verified     | plan §回放基准协议; `parseRunOptions` refuses a run without `--model` and `--endpoint`                                                                                                                                                                                                                                                                                                              | -          |
| H1  | The desktop lane's locators (New chat, `Message`, Send, Stop, Allow) and the deep-link event drive a thread end to end                                                                                                                                                                                                                                                                                                                                               | Hypothesized | written against `components/chat/composer/composer-box.tsx`, `hooks/system/use-tauri-events.ts`, `scripts/tauri/AGENT_DEBUG.md`; not yet run against a live desktop                                                                                                                                                                                                                                 | O4         |
| Q1  | What the baseline numbers are on `dev` before P1                                                                                                                                                                                                                                                                                                                                                                                                                     | Open         | needs C1 and a desktop build (O4)                                                                                                                                                                                                                                                                                                                                                                   | C1, O4     |
| O5  | The minimal prefix measures 1,657 tokens without project instructions and 7,045 with the trusted checkout instructions                                                                                                                                                                                                                                                                                                                                               | Observed     | [P4 measurement and limits](./2026-12-13-ai-sdk-minimal-mode-replay.md), 2026-12-13                                                                                                                                                                                                                                                                                                                 | -          |

## Problem frame

Cognia's coding agent has many features but is hard to use every day (G1). The plan works functional changes first (P1–P5) and existing surfaces last (P6), and judges every phase by replaying real commits against the same-model CLI and by the budgets in G2. P0 builds the measuring instruments: the timeline measures (O2) and the replay harness (O3). Real replay runs and the desktop budget readings are out of this round's frame until an endpoint and model are confirmed (C1) and disk allows a desktop build (O4); they are recorded as open obligations rather than guessed.

## Complexity profile

<!-- Rating: low | medium | high | unknown. "unknown" is a valid answer; say what
would resolve it. Never sum these into a score. -->

| Dimension    | Rating | Why / what would resolve it                                                                 |
| ------------ | ------ | ------------------------------------------------------------------------------------------- |
| scale        | high   | Seven phases across renderer, sidecar, Rust, packages and the CLI                           |
| technical    | medium | Official harness options and app-server protocol details per engine                         |
| coupling     | high   | Permissions, sessions and tasks are read by many subsystems; shared tree with ADR-0267 work |
| requirement  | low    | Decisions are settled in ADR-0268                                                           |
| verification | high   | Real replays need confirmed endpoints, logins and a desktop build (O4, C1)                  |
| risk         | medium | Security gaps (P1) and deletions (P3) change behaviour users rely on                        |

## Risks

<!-- ID prefix R. Severity: low | medium | high. Source: how the risk was found (catalog,
ADR-NNNN, git history, lens:STRIDE, reviewer, incident memory, …). Claim: the
property the design promises. Refuted by: the observation that would prove the
claim false. -->

| ID  | Risk (impact)                                                                                                    | Severity | Source             | Claim                                                                                                                          | Refuted by                                                                  |
| --- | ---------------------------------------------------------------------------------------------------------------- | -------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| R1  | A new measure costs the path it measures (extra awaits, allocation per send)                                     | low      | ADR-0268 §14       | Each measure is one `performance.measure` written after the step; no step waits on it                                          | a send-path profile showing the timing helpers as a measurable share        |
| R2  | The replay result is mistaken for a pass when hidden tests were not overlaid or the wrong commit was checked out | medium   | plan §回放基准协议 | The harness checks out `<commit>^`, overlays the reference tests after the agent stops, and records the commit in every result | a result whose recorded commit or verify commands do not match the task     |
| R3  | A smaller tool surface could bypass policy or damage retained history                                            | high     | ADR-0268 §12       | Deferral preserves policy and pruning only changes requests                                                                    | A denied call executes, or a snapshot contains a meter or a replaced result |

## Verification obligations

<!-- ID prefix V. Risk: the R id(s) this obligation discharges.
Independence: self | subagent | fresh-reviewer | tool | other-model | human | real-env
Status: planned | passed | failed | blocked | waived
Evidence: command + result excerpt, commit, or artifact path — not "should pass".
Coverage: which conditions the evidence covers (and which it does not). -->

| ID  | Risk   | Method                                                                                           | Independence | Evidence                                                                                     | Coverage                                                                            | Status  |
| --- | ------ | ------------------------------------------------------------------------------------------------ | ------------ | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------- |
| V1  | R1     | Unit tests of every measure writer and its call site                                             | tool         | O2 test list, 2026-12-06                                                                     | names, spans and once-only rules; not the runtime cost                              | passed  |
| V2  | R2     | `node --test` of the harness logic                                                               | tool         | `pnpm bench:coding-replay:test` 11/11                                                        | task validation, CLI commands, metric parsing, scope review, report; not a live run | passed  |
| V3  | R2     | Two tasks end to end on both lanes                                                               | real-env     | -                                                                                            | needs C1 and a desktop build                                                        | blocked |
| V4  | R1     | Baseline of every G2 budget on `dev`                                                             | real-env     | -                                                                                            | needs a desktop build                                                               | blocked |
| V5  | R3     | Dispatcher, SDK adapter, retained-loop and tool policy tests                                     | tool         | [P4 evidence](./2026-12-13-ai-sdk-minimal-mode-replay.md)                                    | Offline provider responses and policy fixtures                                      | passed  |
| V6  | R2, R3 | Match two rounds on four engines and modes                                                       | real-env     | -                                                                                            | Needs deployment and spend authorization under C1                                   | blocked |
| V7  | R2     | Verify references, deployment matching, experiment separation, interruption recovery and scoring | tool         | `pnpm bench:coding-replay:test` 19 passed and `run.mjs check` verified all ten tasks         | Offline grader, resume and input checks                                             | passed  |
| V8  | R3     | Check plan transitions, cache pricing, missing usage and request limits                          | tool         | [P4 follow-up](./2026-12-13-ai-sdk-minimal-mode-replay.md#follow-up-verification-2026-12-14) | Retained sessions, loopback CLI and sidecar tests                                   | passed  |

## Decisions

<!-- ID prefix D. Based on: only the IDs this decision ASSUMES still hold (if one is
later Invalidated, the decision reopens). Name ruled-out hypotheses in the
Decision text, not here.
Action: implement | spike | diagnose | experiment | harden | escalate | scope-down | stop | ship
Reversal trigger: the new evidence that would reopen this decision. -->

| ID  | Date       | Decision                                                                                                                                                                        | Action    | Based on | Reversal trigger                                                                                           |
| --- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| D1  | 2026-12-06 | Grade non-Rust tasks with the reference commit's tests overlaid after the agent stops; grade Rust tasks (tests in the same file) with the agent's own tests plus a scope review | implement | O3       | a Rust task whose reference tests can be separated cleanly                                                 |
| D2  | 2026-12-06 | Proceed with P1 on code-level evidence while the baseline waits for a confirmed endpoint and disk (Q1)                                                                          | implement | C1, O4   | the person asks for the baseline before any behaviour change                                               |
| D3  | 2026-12-13 | Supersede D1 for both Rust tasks by appending only the reference test module under a fresh name. Keep enhanced as default pending replay                                        | implement | O3, O5   | A fixture no longer has an independent final test module or the comparison supports revisiting the default |

## Residual risks

<!-- ID prefix X. From: the R / V / H / M ids this residual comes from.
What is still not known or not verified after this round. No invented
percentages. Status: open | accepted | closed. "accepted" needs the user. -->

| ID  | Residual                                                             | From   | Why still open                                                                                                    | Next action                                                        | Status |
| --- | -------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------ |
| X1  | The desktop lane has not completed a live task                       | H1, V3 | The Tauri sandbox reached onboarding on 2026-12-14. Its hidden webview stopped advancing frames. C1 remains open. | Repeat with a visible window and run two tasks after authorization | open   |
| X2  | No baseline numbers exist for G2                                     | V4, Q1 | same as X1                                                                                                        | run the baseline before P5 calibrates `budgets.json`               | open   |
| X3  | Cost, cache hit rate and task quality in minimal mode remain unknown | V6     | No confirmed deployment or budget                                                                                 | Obtain authorization and compare one complete matched experiment   | open   |

## Outcome

<!-- ID prefix M. Signals that the ORIGINAL problem improved (validation, not verification).
Status: pending | met | not-met | not-measurable -->

| ID  | Signal                                                              | How / when measured            | Result | Status  |
| --- | ------------------------------------------------------------------- | ------------------------------ | ------ | ------- |
| M1  | Replay pass rate in the app is at least the CLI's on the same model | end of every phase             | -      | pending |
| M2  | The friction log shrinks phase over phase                           | friction log summary per phase | -      | pending |
