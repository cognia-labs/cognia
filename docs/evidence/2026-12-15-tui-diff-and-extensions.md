# Evidence ledger: TUI diff and companion extensions

- Status: verifying
- Lane: deep
- Created: 2026-12-15
- Updated: 2026-12-16
- Related: [Plan](../plans/2026-12-15-tui-diff-upgrade-and-companion-extensions.md)

## Original request

> Implement the reviewed plan, reusing existing components and skill mechanisms. Verify the actual terminal-browser 0.19.0 release with an external agent and fix discovered problems.

## Knowledge

| ID  | Statement                                                                               | State    | Basis                                                 | Depends on |
| --- | --------------------------------------------------------------------------------------- | -------- | ----------------------------------------------------- | ---------- |
| O1  | The CLI already seeds disk skills from the panel and mention providers.                 | Verified | c945a28799, skill-controller.ts, mention/providers.ts | -          |
| O2  | The original plugin browser lost presets and an empty install lacked an add form.       | Verified | plugin-controller.test.ts, two new failing cases      | -          |
| O3  | Large edits previously lost alignment beyond the LCS cutoff.                            | Verified | markdown/diff.ts and the 502-line test                | -          |
| G1  | Preserve the existing commands, share UI and gate preview access and semantic analysis. | Agreed   | Reviewed plan and user confirmation 2026-12-15        | -          |

## Problem frame

Keep original Git evidence visible and reuse the current CLI interaction and tool approval paths. A3 is a feasibility experiment. No live changes to installed tools or provider credentials.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                |
| ------------ | ------ | ---------------------------------------------------------- |
| scale        | high   | TUI, shared skill libraries, CLI runtime and packaging     |
| technical    | high   | terminal capabilities and independent syntax runtimes      |
| coupling     | high   | shared menu, dispatch, permission and persistence          |
| requirement  | low    | reviewed six phases                                        |
| verification | high   | display servers, different terminal versions and providers |
| risk         | high   | installer and preview side effects                         |

## Risks

| ID  | Risk (impact)                              | Severity | Source | Claim                                           | Refuted by                           |
| --- | ------------------------------------------ | -------- | ------ | ----------------------------------------------- | ------------------------------------ |
| R1  | Lost patch data                            | high     | D1–D6  | Source and scope stay aligned                   | Unequal round trip                   |
| R2  | Larger distribution                        | high     | D7     | Reject candidate beyond budget                  | More than 6000000 additional bytes   |
| R3  | Wrong installation or duplicate activation | high     | E1–E5  | Explicit selection, pinned members and recovery | Wrong source or overwritten settings |
| R4  | Wrong browser target                       | high     | E6     | Fail closed on stale authorization              | A different tab receives an action   |

## Verification obligations

| ID  | Risk       | Method                                                                                     | Independence | Evidence                                                                                                                                                                                                            | Coverage                                                                                              | Status  |
| --- | ---------- | ------------------------------------------------------------------------------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------- |
| V1  | R1         | Rendering, real Git and PTY tests                                                          | tool         | Regression reproduced on the initial cutoff. A temporary Git repository showed whitespace changes disappear and return on successive w presses. Seven real Shiki grammars round-tripped text in two themes offline. | Scope, alignment, long lines and navigation                                                           | passed  |
| V2  | R2         | Isolated dependency and fixture measurement                                                | tool         | The package alone needs 21,477,674 bytes. The rename fixture produced edited.                                                                                                                                       | Five grammars, rapid cancellation, distribution size and operation labels                             | failed  |
| V3  | R3         | Installer, discovery, marketplace and packaged entry tests                                 | tool         | An isolated CLI home exposed the imported skill in /skill list. Two reviews raced on cancellation before the fix. Retry now waits for the disk result.                                                              | Directory identity, explicit activation, local registry, pinned install, partial failure and recovery | passed  |
| V4  | R4         | Run the generated dispatcher and the external tool host against the same approval callback | tool         | Each snapshot required two approvals. A missing foreground turn, stale binding or rejected request returned no content. URL history check passed through the shipped entry.                                         | Real dispatch, simulated browser, protocol projections and cancellation                               | passed  |
| V5  | R4         | Bundled CLI, terminal-browser 0.19.0 and authenticated Pi under tmux                       | real-env     | The first turn produced Saved IVORY in the screenshot and the response. Rejection, cancellation, tab replacement, reload, ambiguity and disabled tools were exercised.                                              | macOS arm64, real split and page actions with Pi RPC                                                  | passed  |
| V6  | R1, R3, R4 | Repository and packaging gates                                                             | tool         | Feature and shipped entry suites passed. Cross-repository gates still have failures listed below.                                                                                                                   | Build matrix and shared repository                                                                    | failed  |
| V7  | R3, R4     | Check a display client, additional protocols and system installation                       | real-env     | The detached tmux test had no attached graphics client. The global installation was left at 0.13.4. Other backends have protocol tests only.                                                                        | Physical graphics, other backends and installer side effects                                          | blocked |

## Decisions

| ID  | Date       | Decision                                                                 | Action    | Based on   | Reversal trigger                                           |
| --- | ---------- | ------------------------------------------------------------------------ | --------- | ---------- | ---------------------------------------------------------- |
| D1  | 2026-12-15 | Reuse discovery and catalog UI                                           | implement | O1, O2, G1 | Missing capability                                         |
| D2  | 2026-12-15 | Isolate semantic runtime before choosing integration                     | spike     | G1         | All gates pass                                             |
| D3  | 2026-12-16 | Keep shared Myers and conservative same-file movement marks              | implement | O3, V1     | Measurably better alignment with acceptable CPU and size   |
| D4  | 2026-12-16 | Keep semantic rendering out of the shipping CLI                          | stop      | V2         | Release packages and operation fixtures pass every A3 gate |
| D5  | 2026-12-16 | Require explicit opt-in and a fresh per-call decision for bound previews | harden    | G1, V4     | A supported browser can no longer bind the exact page      |

## Residual risks

| ID  | Residual                        | From | Why still open                                                                        | Next action                                                                                                      | Status |
| --- | ------------------------------- | ---- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------ |
| X1  | Semantic accuracy and packaging | V2   | The candidate fails both gates. Production has no semantic dependency or shortcut.    | Retest smaller packaging and rename semantics before enabling any semantic view.                                 | open   |
| X2  | Unverified live capabilities    | V7   | The page screenshot cannot establish terminal graphics. Pi results cover one backend. | Verify rendering on an attached terminal and run the same approval and cancellation cases on each other backend. | open   |
| X3  | Release readiness               | V6   | Independent build, module and golden checks remain red.                               | Recheck the named gates after their owning subsystems are green and validate each packaged variant.              | open   |

## Outcome

| ID  | Signal                                     | How / when measured                        | Result                                                                                     | Status  |
| --- | ------------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------ | ------- |
| M1  | Review and discovery available in TUI      | PTY and shipped Node entry on 2026-12-16   | Real Git, bundled registry, companion panel and network refusal verified                   | met     |
| M2  | Semantic release candidate fits the gate   | Offline spike on 2026-12-15 and 2026-12-16 | Candidate rejected                                                                         | not-met |
| M3  | Preview control with a real external agent | Pi RPC and DeepSeek on 2026-12-16          | Two runs with IVORY produced byte-identical PNGs. Disabled controls remained off on retry. | met     |

## Measurements

The benchmarks ran on macOS arm64 with Node.js. Benchmarks used isolated packages outside the production dependency graph. Timings are single-machine observations under concurrent load.

### A1 engine comparison

The [shared diff](../../lib/artifacts/diff.ts) feeds [one pairing layer](../../cli/src/tui/components/diff-engine.ts). The comparison ran two warm-ups and ten timed iterations and reports the lower median in milliseconds. The isolated minified esbuild imports were 14,491 bytes for shared code (5,998 gzip) and 71,192 bytes for [vscode-diff 3.0.1](https://registry.npmjs.org/vscode-diff/3.0.1) (19,348 gzip). These sizes describe the two benchmark imports only.

| Sample                            | Shared | Candidate | Observed behavior                                                                  |
| --------------------------------- | -----: | --------: | ---------------------------------------------------------------------------------- |
| Leading insertion and three edits |  0.214 |     0.341 | Shared pairs 1→2, 2→3, 3→4. Unrelated and duplicate fixtures have no forced pairs. |
| 502 lines with a common middle    |  0.184 |    27.038 | Both identify four changed sides.                                                  |
| Unique three-line move            |  0.008 |     0.415 | Shared marks three destination rows, candidate reports one range.                  |
| TypeScript, 1,047 to 1,144 lines  | 12.971 |    52.265 | 341 vs 345 changed sides. Three candidate moves were not independently verified.   |
| Rust, 1,807 to 1,811 lines        |  1.549 |     5.942 | Ten changed sides each.                                                            |

The snapshots came from `cli/src/tui/runtime/plugin-controller.ts` around `098bd62aed1e` and `crates/cognia-gateway/src/task_lease.rs` around `67b02e42450d`. The real offline Shiki check disabled fetch and checked exact text and multiple colors in both themes for TypeScript, TSX, JavaScript, JSX, Rust, Python and Go.

### A3 feasibility

[sem-jiff 0.2.6](https://registry.npmjs.org/@plannotator/sem-jiff/0.2.6) ran in isolated workers with fetch disabled, local runtime and grammar resolution, no second opinion, a 700 ms inner budget and an 800 ms termination timer. Cold / warm / warm results in milliseconds were TypeScript 351 / 295 / 208, Rust 247 / 188 / 177, TSX 40 / 1 / 1, Go 34 / 1 / 1 and Python 30 / 1 / 1. Only TypeScript and Rust used the large real changes. Switching five times at 45 ms intervals terminated four workers and only generation five returned a result (533 ms total).

- Unique moves, edits during moves, formatting and reordering were classified. Extraction also reported a deletion, inlining also reported an addition, and a standalone rename was classified as an edit.
- Selected WASM copies totaled 4,847,514 bytes. The unmodified npm package exceeds the 6,000,000-byte ceiling by 15,477,674 bytes before dependencies. The isolated dependency set including web-tree-sitter, @vscode/diff and diff totaled 27,223,591 unpacked bytes. This is a dependency measurement. No per-variant shipping size or package download saving is claimed.
- There is no production semantic loader. Existing code search and the sidecar parser stay on their existing runtime. No semantic folds are applied to the original Git patch.

### B1–B3 verification

The CLI still uses [the disk scanner](../../cli/src/skill/discover-skills.ts) and [skill state](../../cli/src/skill/skill-state.ts). The marketplace and setup paths reconcile the selected real directory and database ID through [installed-skill](../../cli/src/skill/installed-skill.ts). Tests exercised shadowing, disabled external roots, exact reviewed snapshots, rollbacks, revoked approval and retry. The read-only anonymous skills.sh sample returned 46 search hits for agent-browser. The reviewed skill contained one file and its assessment was medium risk. It was not installed.

Both browser tools now use the same local marketplace lookup and scanner. The [companion test](../../cli/src/tui/runtime/companion-tools.test.ts) reproduced a local terminal-browser Skill showing as externally disabled. With the fix it is available for import while an overriding project Skill still wins. Setup conflict checks separately inspect the [upstream installation destinations](https://github.com/zenbu-labs/terminal-browser/blob/v0.19.0/cli/src/setup.ts), resolving relative overrides from the child process working directory.

[The extension PTY scenarios](../../cli/src/tui/pty/conversation-extensions.test.ts) exercised English at 100 columns, Chinese at 55 columns and an offline Git fixture. [The packaged entry](../../cli/src/cli/entry.bundle.test.ts) opened the bundled registry and a local HTML preview panel in an isolated home. The default network policy rejected an external URL and the marker did not appear in persisted files checked by the harness.

[Approval integration](../../cli/src/tui/runtime/preview-agent.test.ts) used an actual local sandbox session, the configured plugin handler and external host executor with a simulated browser. Browser identity, active tab and exact target must survive revalidation. The permission overlay disallows permanent grants. The Pi, Claude Code and Codex command tests supply tool host snapshots. They cannot establish end-to-end provider or native pane support.

A manual preview executes only `open`. It still warns about first-run setup. Browser inventory is reserved for an explicit Agent request after setup and version checks. The UI waits for the host to confirm registration. When the [upstream tab record](https://github.com/zenbu-labs/terminal-browser/blob/v0.19.0/cli/src/instances.ts) includes `timeOrigin`, a changed or missing value revokes the binding. Without an initial timestamp, a reload that retains all other identifiers cannot be distinguished.

The packaged CLI previously displayed a generic approval with a permanent option before the page-specific decision. The [terminal manifest](../../lib/terminal/module.ts) now forwards a bound request to the [interactive handler](../../cli/src/tui/runtime/preview-agent.ts) without the redundant generic prompt. Policy and sandbox checks still apply. In three real PTY runs the bundled CLI discovered the deferred tool and reached the handler through the sidecar. Enter rejected the read with no action, declining disclosure kept the snapshot local, and approving both steps returned the snapshot to the local model fixture. The browser executable was simulated. The test checks the target, cleanup command and absence of a permanent choice.

### Native Pi verification on 2026-12-16

The test used the built Node CLI in an isolated workspace on macOS arm64, tmux 3.8a, the [official terminal-browser 0.19.0 release](https://github.com/zenbu-labs/terminal-browser/releases/tag/v0.19.0) with its bundled agent-browser 0.38.1, and [Pi RPC](https://pi.dev/docs/rpc) 1.10.0. The verified macOS arm64 archive SHA-256 was `ea489bb64aa1b90edbe32b263e8f7ecc9da0e0fda38e200aa7efdb3c436b6e34`. The local Aiden endpoint returned `ECONNREFUSED 127.0.0.1:8787`, so the live turns used Pi's configured `deepseek/deepseek-flash` provider. The prompts and pages contained synthetic test data. No credentials were copied into the evidence.

A detached tmux server created the actual right pane. Only the test server used `PIXEL_SKIP_GRAPHICS_CHECK=1` and graphics passthrough. Electron rendered the document and saved screenshots. No GUI client was attached to verify the pixels displayed by Ghostty. Setup ran in the test home with Skill installation declined. The installed terminal-browser remained at 0.13.4.

**Reproduction.** In an isolated CLI home and workspace, create an HTML page with a distinctive heading, a textbox labelled `Proof` and a `Save` button that changes the heading to `Saved` followed by the field value. Start the bundled CLI with `--backend pi-rpc`. Before the first prompt, run `/preview --agent index.html` and confirm the page and opt-in. Ask Pi to use only `terminal_browser_action`, read the heading, fill `IVORY`, refresh the snapshot, click Save, save a screenshot and read the result. Do not give Pi the initial heading. Inspect each permission prompt, the six tool responses and the saved file.

| Check                    | Observed result                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First turn and repeat    | The session opened at zero model tokens. Three snapshots, one fill, one click and one screenshot required six action decisions and three independent text disclosure decisions. Every prompt defaulted to Deny. The first heading was `SAFFRON-QUARTZ`. The final heading and local PNG showed `Saved IVORY`. The rebuilt CLI reproduced the same PNG. A separate run produced `Saved OLIVE`. |
| Refusal and cancellation | Enter denied the initial read. Declining disclosure returned no text. Esc during a read stopped the turn. Pi reported the preview unavailable on the next turn. A fresh user opt-in restored access to the original heading.                                                                                                                                                                  |
| Binding                  | Approving `terminal_browser_open` for a second workspace page returned `AMBER-PINE` on the next read. A click on two identically named buttons was refused. Changing the active tab or reloading the same URL while approval was pending invalidated the request.                                                                                                                             |
| Disabled tools           | With both browser tools disabled in the disposable config, the initial preview and the retry on the running host both showed manual mode.                                                                                                                                                                                                                                                     |
| Cleanup                  | All six remaining browser instances belonged to the test workspace. Scoped shutdown left zero instances. The test CLI processes, tmux server, workspace and temporary binaries were removed.                                                                                                                                                                                                  |

**Fixes driven by the live run.** [The controller](../../cli/src/tui/runtime/preview-controller.ts) passes the XDG data and cache roots to the companion so pane creation and inventory share a registry. [The panel](../../cli/src/tui/components/CompanionTools.tsx) preserves the requested target during detection. [The external session](../../cli/src/agent/external-agent-session.ts) reuses MCP initialization before the first prompt and rechecks the filtered action list on retry. [The broker](../../cli/src/agent/tool-host/broker.ts) suppresses the redundant permanent approval choice only for a bound terminal contribution. Explicit policy decisions still apply.

With the [0.19.0 action launcher](https://github.com/zenbu-labs/terminal-browser/blob/v0.19.0/cli/src/action.ts), a subsequent fill or click failed with `Unknown ref`, even when the cleanup command was omitted. The [host](../../cli/src/tui/runtime/preview-agent.ts) now records structured snapshot references only after disclosure approval, shows the name and proposed value, then rechecks the same reference, role, unique name and page after the action is approved. It uses an exact role and name lookup on the bound target. It refuses changed, ambiguous and unnamed elements. No script execution or fallback to the active tab is exposed.

**Local evidence.** The ignored folder `.cache/tui-diff-20261215/native019/` holds filtered PTY output (`pi-first-turn.txt`, `pi-final.txt`, `pi-proof.txt`, `pi-switch.txt`, `pi-cancel.txt`, `pi-disabled.txt`) and two inspected 2016 × 1352 screenshots. The SHA-256 of `pi-first-turn.png` was `e79beaa0782fc53cddbb52cd345247cfb7864335deaf15123cd1901dbbded3a0`. The SHA-256 of `pi-live-preview.png` was `218e266fef1a1035a92e79a59b87a6a4bf6384ffbed9c9e8ed1e4651e5360be9`.

### Gate results

- After native testing on 2026-12-16, 2,344 tests passed in 74 focused suites. The two affected PTY suites passed 16/16 and the packaged Node entry passed 21/21. Repository lint, co-located tests and bilingual message checks passed. CLI, root and sidecar type checks passed on rerun after the shared workspace changed outside this task.
- Before native testing on 2026-12-16, the run passed 2,202 tests in 72 focused suites, including the companion lookup and tool contribution tests. CLI, repository and sidecar type checks, repository lint, scoped ESLint and Prettier passed. The latest module audit still reported the three squads imports below.
- The earlier 71 focused suites (2,174 tests), full PTY lane (13 suites, 77 tests) and packaged Node entry (18 tests) passed. CLI and root type checks, lint, bilingual message build and parity, static export and co-located test gates passed. `pnpm test:changed --listTests` selected 8,477 files in the shared tree. The full changed suite was not run.
- After consolidating the install lock key and scanner identity in `diskSkillIdentity`, the six relevant suites passed 86/86, including a new identity regression. The packaged registry and preview test, the three extension PTY scenarios, both type checks and lint passed again. After the approval changes and test timer cleanup, all 21 shipped-entry tests and 16 tests in the two affected PTY suites passed. The full shipped-entry run exited without a delayed-exit warning.
- `pnpm audit:modules` reported three imports of `lib/terminal/ssh-workspace-git.ts` from squads. This change exports only the preview API in that module.
- `pnpm test:build` failed four packaged coding-loop cases and three Markdown cases. The headless plugin guard rejected logger.info on cognia-sandboxed-tools, leaving sandbox_write unavailable. [The platform resolver](../../lib/plugin/contracts/governed-context.ts) classifies CLI as headless and the [plugin contract](../../packages/plugin-contract/contract/catalog.json) lists logger support for web, desktop and mobile. The contract and plugin mirror were left unchanged. The Markdown test bundle lacks a loader for KaTeX fonts. The dedicated shipped entry suite passed separately.
- `pnpm scripts:test:build` reported 734 passed, 8 skipped and 6 failed. The failures cover signing order, two desktop Pi resource checks, DB shim exports, native bridge pins and the plugin compiler's require binding.
- `pnpm sidecar:test` reported 3,704 passed, 11 skipped and one failed. The surface golden expects a country prefix that the current redactor replaces along with the phone number. The dedicated code-graph parser tests passed 9/9.
- The npm, Bun full/slim, Node/pkg, Agent Host, Tauri and mobile release matrix has not been certified. The temporary tools used for V5 were removed. No system installation, credential change or publishing step was performed.
