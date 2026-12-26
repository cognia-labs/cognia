---
title: "0268 — Daily coding drives the official harnesses through one converged loop"
description: "Cognia's coding agent has most of the features mature coding-agent GUIs ship, yet it is hard to use for real work. The defaults were not built for coding, the official harnesses are not run as themselves, and the same concept is implemented several times, so every main path forks. Claude Code (Agent SDK rail) and Codex (app-server) become the first-class engines, chosen explicitly and reusing the person's local logins; Cognia's own loop becomes a slim fallback. Each official engine runs enhanced (native prompt plus a short append) or pure. Functional work comes first; existing surfaces on the desktop and the phone's core loop are then enhanced where they fall short, and this work leaves the navigation rail alone. Permissions, task tracking, plans, delegation, session state, rewind and compaction each converge to one model. Optical compaction, the plugin compaction-strategy API and Best-of-N are deleted; Council and Ensemble fold into Router + Fusion's Panel, which, with Cascade, runs on the official engines. Settings shrink from 71 sections to 8 groups. Startup and thread switching get budgets. Every phase is accepted by replaying real commits against the same model's CLI."
---

# ADR 0268 — Daily coding drives the official harnesses through one converged loop

**Status:** Accepted — partially implemented (2026-12-13): plan phases P0–P3 have landed (see the Implementation record); P4a and P4b are implemented locally. P4c awaits a confirmed replay deployment. P5 and P6 are pending. Amended by [ADR-0270](./0270-the-home-starts-a-new-task-and-every-entry-has-one-place): the default pins stay `scheduler`, `plugins`, `squads`, `inbox` (changed in `48bcf8f23a`), and the status grouping of §4 is built as a live band above Pinned (needs you, working) with mark-handled and snooze, not as a grouping axis.
**Date:** 2026-12-06

**Related:**
- [ADR-0267](./0267-file-work-happens-beside-the-conversation-and-each-capability-has-one-home): file work. It owns the Changes tab, the ledger revert, the Restore-to-here dialog and batched review comments. This ADR builds on those and does not repeat them; §6 lists the split.
- [ADR-0090](./0090-unified-agent-execution-and-gateway-compatibility): unified execution. The provider-id rail rule it preserved is replaced by an explicit engine choice.
- [ADR-0217](./0217-agent-integrations-are-packages-behind-host-ports) and [ADR-0216](./0216-each-agent-configuration-keeps-its-own-state): agent packages and per-configuration state. Codex's default preset and the first-class engines' default state isolation change.
- [ADR-0065](./0065-agent-workspace-confinement-and-permission-unification) and [ADR-0198](./0198-a-runs-capabilities-are-granted-not-patched): permissions and capability grants. One mode lattice and one remembered-approvals store replace the parallel ones.
- [ADR-0045](./0045-unified-plan-execution-hub) and [ADR-0137](./0137-delegation-runtime): the plan hub and delegation. Both stay as tier-2 orchestration; the coding path keeps one tracker, one plan mode and one delegation per engine.
- [ADR-0220](./0220-agents-console-and-builder) and [ADR-0199](./0199-an-agent-variant-follows-its-base): Characters and variants, which become the optional profile of a new thread.
- [ADR-0063](./0063-optical-context-compaction): superseded; optical compaction is deleted.
- [ADR-0230](./0230-best-of-n-attempts-share-a-frozen-base): superseded; Best-of-N is deleted.
- [ADR-0188](./0188-a-routed-turn-spends-only-what-its-ledger-reserved): revised. Router + Fusion stays; Cascade and Panel gain Claude Code and Codex role backends, Council and Ensemble fold into Panel, and its dead parts are deleted (plan `docs/plans/2026-12-07-router-fusion-in-the-daily-loop.md`).
- [ADR-0260](./0260-a-crash-looping-host-boots-safe-and-skips-the-suspect-before-it-loads) and [ADR-0259](./0259-a-journey-is-judged-by-its-field-slo-and-capacity-by-an-open-arrival-rate): the safe-boot recovery gate that currently holds first paint, and the journey SLO work the performance budgets join.
- [ADR-0236](./0236-built-in-prompts-are-owned-slots-behind-one-prompt-center): the Prompt Center, where the built-in loop's base coding prompt becomes an owned slot.
- [ADR-0250](./0250-the-runtime-is-a-headless-kernel-the-desktop-embeds) §14: where module code, settings sections and tools go.

**Evidence:** plan `docs/plans/2026-12-06-coding-daily-driver.md`. Code facts below were checked on `dev` at `2d66f7396c`. Earlier audits: `docs/evidence/2026-11-18-builtin-agent-runtime-long-run-audit.md`, `docs/evidence/2026-11-28-agent-runtime-tools-skills-mcp-audit.md`, `docs/evidence/2026-12-01-external-agent-sdk-support-audit.md`, `docs/evidence/2026-11-23-performance-observability-load-audit.md`, `docs/evidence/2026-12-01-frontend-loading-and-bundle-audit.md`. Open-source comparisons were read on 2026-12-06 from each project's repository and documentation, linked inline.

## Context

### The goal

The person who builds Cognia wants to use it every day as their main coding agent, instead of the Claude Code and Codex CLIs, in a repository the size of this one. Today they do not. The complaint is that features have piled up while real use stays hard.

### What mature tools do

- **t3code** ([repo](https://github.com/pingdotgg/t3code), [architecture](https://github.com/pingdotgg/t3code/blob/main/docs/internals/01_architecture.md)) does not build an agent. It drives `codex app-server` and the Claude Agent SDK, maps each provider's native permission modes, plan mode, approvals and checkpoints into one GUI, and keeps state on a server that thin clients read. Its AGENTS.md asks contributors to "fight for the smallest model" and treats performance as a non-negotiable. Users praise worktree-per-thread, queue vs steer, settle/snooze and turn-scoped diffs; they complain about latency against the raw CLI ([#695](https://github.com/pingdotgg/t3code/issues/695)) and a hidden context meter ([#9352](https://github.com/pingdotgg/t3code/issues/9352)).
- **The table stakes** across t3code, the Codex app ([docs](https://openai.com/index/introducing-the-codex-app/)), Claude Code desktop ([docs](https://code.claude.com/docs/en/desktop)) and Conductor ([docs](https://www.conductor.build/docs)): a project → thread sidebar with live status, one-click worktrees with setup scripts, turn and branch diffs with line comments sent back to the agent, commit → push → PR → CI in the thread, checkpoints, permission modes including Plan with inline approvals, queue vs steer, a terminal and project actions, model/effort pickers with usage and context meters.
- **Harnesses are getting smaller.** Claude Code dropped default Glob/Grep and TodoWrite ([tools reference](https://code.claude.com/docs/en/tools-reference)); Codex removed `/undo` ([#8819](https://github.com/openai/codex/issues/8819)); Kilo dropped its Orchestrator and Memory Bank ([migration](https://github.com/Kilo-Org/kilo/blob/dev/packages/opencode/src/kilocode/docs/migration.md)); Cline consolidated to about eleven tools ([SDK tools](https://docs.cline.bot/sdk/tools)); Pi ships four tools under a 1k-token prompt ([post](https://mariozechner.at/posts/2025-11-30-pi-coding-agent/)). The ICLR 2026 Terminal-Bench paper found a one-tool harness matching Claude Code with Opus 4.5 on a fraction of the tokens, and concluded that model choice matters more than scaffold ([paper](https://proceedings.iclr.cc/paper_files/paper/2026/file/444a3737adaee10d86ad2ef5f74468e6-Paper-Conference.pdf)). A harness earns its keep on safety and UX: sandboxing, classifier-reviewed autonomy ([Anthropic](https://www.anthropic.com/engineering/claude-code-auto-mode)), compaction driven by real token counts, loop breakers.

### Cognia already has most of the features

Worktrees per thread, a per-turn change card with Undo (`components/chat/turn-changes-card.tsx`), an integrated terminal (`components/terminal/terminal-dock.tsx`), plan mode, commit and push in the dock review (`components/source-control/commit-box.tsx`), queue vs steer (ADR-0252 §5) and finish/approval notifications (`hooks/chat/use-session-notifications.ts`) all exist. Missing on the main path: a one-click PR (`openPullRequestOnce` in `lib/github/pull-request-create.ts` has no UI caller), project actions in the thread (`lib/project-environment/executor.ts` is reachable only from `/workspace` and the session sheet), status groups and settle in the sidebar (`lib/chat/aggregate-run-state.ts` drives only badges), and a non-modal approval (`components/chat/tool-approval-dialog.tsx` blocks the whole chat).

### The official harnesses are not run as themselves

- **Claude Code.** The rail is picked by provider id: `anthropic` goes to the Agent SDK, anything else to Cognia's own loop (`lib/ai/agent/execution/legacy-mapping.ts:30-31`; an empty default provider falls back to `anthropic`, `lib/claude/build-options.ts:2014-2021`). On the SDK rail Cognia's prompt replaces Claude Code's (`{type:"custom"}` in `sidecar/src/runtimes/claude-agent-sdk/system-prompt.ts`, `options.ts:387-391`); `settingSources` is empty unless opted in (`sdk-options.ts`), so `~/.claude` and the project's `.claude` settings, skills, agents and hooks are not loaded natively; `git_*`, `file_search`, `content_search` and the code-graph tools ride along beside the native Bash/Grep/Glob (`DEFAULT_BUILTIN_TOOLS`, `packages/plugin-contract/src/types/agent-config/index.ts:262`); and Cognia's own `general-purpose`, `Explore` and `Plan` subagents are put into `opts.agents` under Claude Code's built-in names (`lib/agent/builtin-catalog/catalog.ts:52-58`).
- **Accounts.** The SDK rail takes credentials only from a Cognia subscription account, a CC Switch relay or a gateway ticket behind an off-by-default flag (`lib/ai/agent/execution/account-environment.ts`, `feature-flags.ts:37`). An Anthropic API key saved in provider settings is read only by the ai-sdk loop (`sidecar/src/runtimes/ai-sdk/index.ts:424`). An Anthropic-compatible endpoint configured as a custom provider lands on the ai-sdk loop. External agents default to isolated state (`lib/ai/agent/external/config/host-config-service.ts:253-260`), so the person's existing CLI logins are invisible.
- **Codex.** The richer `app-server` client exists (`packages/agent-codex/src/app-server-client.ts`: steer, resume, rollback, model list), but the default preset runs `codex-acp` (`lib/ai/agent/external/ecosystem-adapters.ts:663-676`). Plan mode is emulated with a read-only sandbox, `plan_update` never reaches the chat Tasks panel (`lib/ai/agent/external/session/event-to-parts.ts`), and `spawn_agent` renders as a generic tool card.

### The defaults were not built for coding

- **No base coding prompt on the app** (`lib/prompts/base-selection.ts`); only the CLI has one (`lib/agent/prompts/cli-base.ts`).
- **A default ai-sdk turn offers 58 built-in tools** (about 10k tokens of schema) plus module tools, three overlapping trackers (TodoWrite, `Task*`, `create_plan`/`update_plan`), nine scheduler tools, nine artifact/canvas tools, and an after-turn memory extraction call.
- **The rail pins** `issues`, `inbox`, `workflows`, `squads` (`DEFAULT_PINNED_IDS`, `packages/plugin-contract/src/types/shell/sidebar.ts`); source control, runs and conversations sit in More. The composer toolbar carries about fourteen controls (`components/chat/composer/bottom-toolbar.tsx`). First run asks for a cloud sign-in before showing anything, and its starter cards are read-folder, OCR and summarize-web (`lib/onboarding/starter-cards.ts`). Settings have 71 sections; about 77 non-secret keys belong to no section (`lib/settings/section-keys.ts`), so they get no reset or diff.

### One concept, many implementations

| Concept | Implementations today |
|---|---|
| "May this call run without asking?" | 6-mode union plus two copies (`lib/settings/permission-mode-escalation.ts`, `AcpPermissionMode`), composition authority, `toolRules` + legacy `commandRules` + module consent, `alwaysAllowTools` (checked in the sidecar and again in the renderer), `sessionBypass`, two different "auto"s, external per-agent lists; four rank tables that order `dontAsk` differently |
| Approval UI | desktop modal, a separate 443-line external-agent dialog (`components/agent/external-agent/tool-approval-dialog.tsx`), the mobile inline card over `PendingDecisionSurface` |
| Task tracking and plans | TodoWrite, `Task*`, `create_plan`/`update_plan`, the AgentPlan hub, `exit_plan_mode`, permission-mode plan, agent-mode plan, a built-in Plan subagent, goal subgoals, squad tasks |
| Delegation | SDK Task, `dispatch_agent` (offered beside SDK Task in plan mode, `build-options.ts:1163` and `:4908`), Codex `spawn_agent`, `spawn_task`, `spawn_thread`, `team_delegate`, background agents, skill fork, Router Fusion, Council, Ensemble, Best-of-N |
| Engine resume state | seven session fields (`index.ts:2882-2932`); the engine and composition choice live in localStorage only (`stores/agent/agent-runtime-store.ts`), so other devices and paired clients cannot see them |
| Agent definition | Character + variant, 11 agent modes, composition presets, 12 prompt presets, built-in catalog, `.cognia/agents`, subagent templates, squad teammates, bots, twin |
| Rewind | per-turn ledger undo, edit-as-branch, branch, truncate, SDK checkpoint (two off-by-default flags), CLI `/rewind`, compaction undo |
| Compaction | SDK native, Codex native, the ai-sdk compactor with six strategies including optical, a plugin strategy API no first-party plugin uses |

After an edit, regenerate or branch, the native resume id is dropped and history is re-seeded as text (`hooks/chat/agent-chat-send-options.ts:262-307`), losing tool calls, although SDK `resumeSessionAt` and Codex `thread/rollback` exist with no caller.

### Two security gaps on the external lanes

Codex main turns receive no session permission mode (only side-chat turns do, `hooks/chat/agent-chat-external-turn.ts:342-366`), so the composer's permission chip governs only Cognia-projected tools there. Workspace trust and outbound authorization are not applied to external agents' native calls.

### Slow paths nobody has timed

On the desktop the recovery gate holds the whole UI, composer included, until the sidecar has spawned and handshaken, after reading all plugins and listing all workflows (`hooks/recovery/use-recovery-gate.ts`, `lib/recovery/default-probes.ts`). Production boots every capability group eagerly (`lib/boot/capabilities.ts:35`). Revisiting a thread re-reads its full history (`hooks/chat/use-sessions.ts`). `resolveSendOptions` spans about 4,600 lines with 135 awaits, and memory recall and retrieval may each wait up to 15 s untimed. SDK prewarm is off. There is no composer-ready or thread-switch metric.

### No evidence of real use

The only quality baseline is the ai-sdk rail on six short tasks with one model and approvals bypassed. The Claude SDK rail, Codex, the desktop shell, long runs, compaction and tool selection in a 65–120-tool catalog have never been measured.

## Decision

### 1. The official harnesses are the primary engines, chosen explicitly

Claude Code through the Agent SDK rail and Codex through `app-server` are the first-class engines: approvals, plan mode, rewind, the Tasks panel, usage and context meters are finished for both. `app-server` becomes Codex's default preset; the ACP paths and every other external agent stay usable as tier 2. Cognia's own ai-sdk loop is a slim fallback for models neither official harness serves.

The engine is an explicit choice on the thread, no longer inferred from a provider id. A new thread follows the engine, model and effort last used in that project; the first time, it picks a locally logged-in engine, Claude Code first.

### 2. Each engine runs in scoped modes (official engines: enhanced / pure; built-in `ai-sdk`: standard / minimal)

- **Enhanced (default).** Claude Code runs on the `claude_code` preset prompt with Cognia's sections appended, never replaced. Project-level `CLAUDE.md`, skills and agents load natively in trusted workspaces, and Cognia stops injecting its own copy. Tools that duplicate native ones (`git_*`, `file_search`, `content_search`) and the shadowing built-in subagents are not offered. Cognia-only capabilities stay: `ask_user`, A2UI, memory recall, the code graph. Codex runs on its own instructions and `~/.codex` configuration with a short appended section.
- **Pure (official engines).** Nothing of Cognia's is added, and user-level `~/.claude` settings load too, so behaviour matches the CLI.
- **Minimal (built-in `ai-sdk` engine, amended 2026-12-13, see `docs/plans/2026-12-13-ai-sdk-minimal-mode.md`).** Reuses the same `ChatSession.engineMode` slot by extending `EngineMode` to `"enhanced" | "pure" | "minimal"` with lane-scoped options (`enhanced`/`pure` on official engines; `enhanced`/`minimal` on `ai-sdk`, labelled Standard / Minimal in UI). `minimal` targets frontier reasoning models by stripping auto-retrieved context and workflow prescriptions down to a sandbox-transparent L1 core, zero-prefix L2 deferred discovery, and three model-controlled runtime levers (§12).

The default is set per engine in Settings and can be overridden per thread from the composer's More menu.

### 3. Every account channel works, and local logins are shared by default

All four channels work on the first-class engines: the local Claude Code login, any Anthropic-compatible endpoint (CC Switch, proxies, third-party vendors), a Codex ChatGPT login or key, and an Anthropic API key. First-class engines reuse `~/.claude` and `~/.codex` by default; isolation stays available per configuration.

### 4. Existing surfaces are enhanced where they fall short; the rail stays

Functional work comes first (§1–§3, §5–§12, §14). The surface items below are enhancements and completions of what exists, done afterwards; none of them changes the navigation.

- **Rail.** This work does not change the default pinned set (`issues`, `inbox`, `workflows`, `squads`); ADR-0267 still adds Files to it.
- **Threads** are grouped by project, then by status: needs you, working, done. A thread can be settled or snoozed.
- **Composer.** Engine, model, effort, permission, attachments, and the context and quota meters stay visible; everything else moves into More.
- **First run.** Cloud sign-in waits until a feature needs it. Onboarding detects local Claude Code and Codex logins, asks for a project folder (skippable into a scratch workspace) and offers coding starter tasks.
- **Approvals** render inline above the composer on `PendingDecisionSurface`, never as a modal. The external-agent dialog is deleted.
- **The phone and paired clients** get the same core loop: status groups with settle/snooze, inline approvals, queue and steer, the four new-thread controls, the Tasks panel, a read-only per-turn change summary, and the meters. Diff comments, project actions and PR creation stay desktop-only.

### 5. Threads work in the local checkout; a worktree is one click

New threads edit the current checkout. A worktree is a one-click choice in the composer; creating one runs the project's setup script, and its branch opens a PR directly. Several running threads on one checkout get a warning.

### 6. Review and ship complete the loop, split with ADR-0267

ADR-0267 owns the Changes tab, the ledger as the only revert core, the Restore-to-here dialog, line comments sent in a batch, and deleting the SDK checkpoint. This ADR adds:

- **Commit & PR** in `CommitBox`, on `openPullRequestOnce`, with AI-written messages. Because `CommitBox` is the Changes tab's commit surface, the action appears wherever the tab does.
- **CI results and PR review comments** flowing back into the thread for the agent, on `lib/github/pr-observe`.
- **Project actions** (run, test, preview), on the project-environment executor, reachable from existing entries: the command palette and the thread's existing menus. CI results arrive as thread messages.

Each of these lands in an existing place; no new layout is introduced for them.
- **Lossless conversation rewind** under ADR-0267's dialog: SDK `resumeSessionAt`/fork and Codex `thread/rollback`/fork instead of the text re-seed, which remains only for engines without native rollback.

ADR-0267's plan to give Best-of-N runs turn records is dropped, because Best-of-N is deleted (§11).

### 7. One permission model

- **One control with four levels:** Plan, Ask, Accept edits, Full access. They map onto Claude Code's native `permissionMode`, Codex's sandbox and approval policy (passed on main turns too), and the ai-sdk ladder. Composition authority writes the same field. `dontAsk` stays programmatic, for unattended runs.
- **One Auto-review toggle** replaces both the `auto` mode and `agentPermissions.autoApprove`. On Claude Code it maps to the native auto classifier where the model supports it; elsewhere Cognia's reviewer runs, the same way on every engine.
- **One remembered-approvals store:** target-scoped rules with a session or global scope. `alwaysAllowTools`, `commandRules` and `sessionBypass` fold into `toolRules`, which is also translated into an external agent's `allow_always`.
- **One mode lattice** replaces the four rank tables.
- **Underneath, independent of the level:** workspace trust, outbound authorization, sandbox and confinement, and run authority, now applied to external agents' native calls too.
- **New coding threads default to Accept edits with Auto-review on.**
- Unattended profiles, IM and bot ceilings, and risk-to-ceremony stay as they are (tier 2).

### 8. One task tracker, one plan mode, one delegation per engine

- **Tracking.** One task list in the Tasks panel. Claude Code supplies native TodoWrite/`Task*`; Codex's `plan_update` is wired in through `acpEntriesToTaskItems`; the ai-sdk loop keeps only TodoWrite. `create_plan`/`update_plan` default off.
- **Plan mode** is only the permission level. Claude Code uses native plan mode with the existing ExitPlanMode approval card; Codex uses its native plan mode and its plan item gets the same card; the ai-sdk loop offers `exit_plan_mode` only in Plan. Agent mode `plan` becomes a pure alias.
- **Delegation.** Claude Code uses native Task only; Codex uses native `spawn_agent`, drawn as a subagent card; the ai-sdk loop uses `dispatch_agent`.
- The AgentPlan hub, `/plan`, workflow plan nodes, goal subgoals, squad tasks, `spawn_thread` and `spawn_task` stay as tier-2 orchestration.

### 9. One session truth; a thread is engine, model, effort and permission

- Dexie `sessions`/`messages` is the single source of truth per thread. The engine's own transcript (SDK JSONL, Codex thread) is its working memory, pointed at by one `engineSession { engine, nativeId, storage, generation }` field that replaces the seven scattered ones. HostState, list projections and run journals stay projections. `agentCanonicalSessions`, written and never read, is dropped.
- A new thread is four controls: engine, model, effort, permission. A Character (with variant) is the optional profile that pre-fills them.
- The engine and composition choice move from localStorage onto the session row, so other devices and paired clients see them.
- With an official engine, the composition and prompt-preset chips are hidden; they stay for the ai-sdk loop. Subagent templates fold into the built-in catalog. The legacy agent modes stay only as a mapping. Folding prompt presets into Character is a later, separate release.
- Bots, the twin, squad teammates and org person-agents keep their own definitions (tier 2).

### 10. Rewind and compaction

- **Rewind.** Files revert through the task-workspace ledger for every engine (ADR-0267). Conversation rewind uses the engine's native rollback (§6). CLI `/rewind` stays in the CLI.
- **Compaction.** Official engines use only their native compaction; Cognia passes the threshold and hides strategy settings for them. The ai-sdk loop keeps one compactor with `hybrid` and `sliding-window`; amended 2026-12-13: `ai-sdk` minimal mode (`engineMode: "minimal"`) defaults to `trigger: "overflow-only"` (no fixed-threshold auto-summary; `hybrid` runs only as a last-resort overflow fallback) while letting the model curate its own LLM-view projection via `prune_context`.

### 11. Three features are deleted, and Router + Fusion is put to work

The person who uses Cognia confirmed they never use these; the repository has no usage telemetry, so their word is the evidence:

- **Optical compaction** (`sidecar/src/context/optical/`, Dexie `opticalArchives`, ADR-0063).
- **The plugin compaction-strategy API** (`packages/plugin-sdk/src/define/define-compaction-strategy.ts`), which no first-party plugin uses.
- **Best-of-N** (`lib/best-of-n/`, Dexie `bestOfNRuns`, its dock panel and composer chip, ADR-0230).

Dropped Dexie tables are set to `null` with a version bump, without `upgrade()` backfills. No compatibility layer is kept.

This section first deleted Fusion, Council and Ensemble too. When the boundary was inventoried (2026-12-07), the person chose to keep Router + Fusion and put it into the daily loop instead (plan `docs/plans/2026-12-07-router-fusion-in-the-daily-loop.md`, ADR-0188's revision):

- **Cascade and Panel run on the official engines.** A role can be a Claude Code or Codex deployment. Each role call is one read-only turn in the thread's directory through the thread's account channel, so no API key has to sit in the renderer and Panel members can read the code. The chat's fusion picker shows on Claude Code and Codex threads, a fusion answer joins the engine's conversation as lane memory, and the role aliases default to the engine's own tiers.
- **Council and Ensemble fold into Panel.** `/council`, the Squad auto-compose option and the workflow nodes start Panel runs, sharing its ledger, aliases and run records; `lib/ai/council/` and `lib/ai/ensemble/` are deleted. The 100-question eval that scored a single model above serial and parallel fusion (`docs/evidence/2026-11-20-delegation-moa-gap-audit.md`) is why Panel stays a choice and Direct stays the default.
- **Dead parts are deleted, kept parts are reachable.** Whatever never runs (never-selected actions, never-matching rules, unread state) goes; whatever stays gets an entry where the person works and a default that works without setup. Acceptance profiles, which changeset checks, Agent Team checks and delegations read, are approved on the workspace's Environments tab without a Router + Fusion switch.

### 12. The built-in loop gets slim — plus a minimal mode

The ai-sdk loop's standard (`engineMode: "enhanced"`, default) tool set is about thirteen tools: `read`, `write`, `edit`, `bash` (with background runs and output reads), `grep`, `glob`, `web_fetch`, `web_search`, `ask_user`, `TodoWrite`, `dispatch_agent`, `skill`, and `exit_plan_mode` only in Plan. It gains a base coding system prompt modelled on the CLI's `cli-base`, as an owned Prompt Center slot. Everything else loads on demand through skills, tool search or Settings: `git_*`, the remaining file extras, environment, Monitor, the code-graph tools, scheduler, artifact/canvas and the visual-output section, `create_plan`/`update_plan`, and after-turn memory extraction (recall stays). The CLI shares the same core.

**Amendment (2026-12-13, `ai-sdk` minimal mode, plan `docs/plans/2026-12-13-ai-sdk-minimal-mode.md`):** Phase P4 also adds `engineMode: "minimal"` for `ai-sdk` (default stays `enhanced`, configured via `AppSettings.aiSdkRuntime` and per-thread `ChatSession.engineMode`, bundled into contract batch K2 with zero Dexie migration):

- **Sandbox-transparent L1 resident core:** `bash` + `read`/`edit`/`write` (transparently mapped to `cognia-sandboxed-tools`'s `sandbox_*` under `container`/`microvm`/`cua-desktop`/`scratchWorkspace`, and auto-promoting read-only `grep`/`glob` in Plan mode or `workspaceRestricted` so the agent is never blinded) + `ask_user` + `prune_context` (+ `ToolSearch`/`call_deferred_tool` when any L2 tool exists). All sandboxing, approvals, workspace trust, file checkpoints and PII redaction remain intact while removing "prefer dedicated tools over bash" anchoring rules.
- **Zero-prefix L2 deferred discovery:** User-enabled extra built-in categories (including `bash_output`/`kill_shell`/`list_shells`, `git_*`, `lsp_*`, `codegraph_*`, `web_*`) and configured MCP servers stay reachable behind `toolSearchMode: "on"` with zero Turn-1 schema prefix cost.
- **Minimal prompt head:** New owned Prompt Center slot `ai-sdk.minimal.runtime` (runtime instructions) + the selected non-default Character's `systemPrompt` + trusted-workspace `AGENTS.md`/`CLAUDE.md` + 1–2 lines of cwd/sandbox facts; skips auto-retrieved `memory`/`continuity`/`retrieval`/`project-goal`, Persona embellishments, A2UI/Canvas visual guidance and `COMPACT_HANDOFF_PROMPT`.
- **Three model-controlled runtime levers:** (1) per-step facts-only Runtime Meter (one request-local tail rebuilt from canonical history; default on in `minimal`, optional in `enhanced`); (2) widened model-chosen `bash` timeout ceiling (`minimal` default 60 min, configurable up to 24 h, always clamped by `RunBudgetGuard.deadlineAt` and Cancel process-group kill); (3) controlled model-view context pruning via `prune_context` (mutates only the LLM projection without touching Dexie/UI/audit history, restores the last accepted projection and retries once on an eligible pre-output 400/422, paired with `overflow-only` last-resort compaction and a lightweight UI prune notice).

A thread override survives a change to the default. The Host can suspend Minimal with `aiSdkRuntime.minimalDisabled`, which also overrides existing threads on the next send. For the measured prefix and the limits of offline verification, see `docs/evidence/2026-12-13-ai-sdk-minimal-mode-replay.md`.

### 13. Settings shrink to eight groups

71 sections become 27 primary sections in eight groups plus 14 collapsed under Advanced: Coding agent (Engines & accounts, Models, New thread & profiles, Permissions & approvals, Tools & extensions, Delegation), Projects (Projects & worktrees with project actions, Terminal, Editor), Chat, Appearance, Account, Integrations & automation, System, Advanced. Sections that duplicate a standalone page (skills, plugins, goals, workflows, discover, squads, agent packs) keep only real configuration and otherwise become a link. Every non-secret key belongs to a section. Section ids are renamed outright and every reference updates; no aliases are kept. The phone's `/me` settings use the same groups.

### 14. Performance is a feature

Reference budgets on Apple Silicon, calibrated after a measured baseline and then written into `scripts/ci/report/budgets.json`:

| Metric | Budget |
|---|---|
| Launch → composer editable | warm ≤ 1.5 s, cold ≤ 3 s |
| Submit → engine dispatch, Cognia's share | p50 ≤ 300 ms |
| Thread switch → tail visible | revisit ≤ 100 ms, first open ≤ 300 ms |
| 1,000-message transcript scroll | no long task over 50 ms |

The levers, each measured before and after: paint the shell while the sidecar starts (ADR-0260 still holds initializers), cheap and parallel recovery probes, the on-demand boot profile in production, no full re-read on revisit, caching the stable parts of send options with tighter contribution deadlines in coding threads, and SDK prewarm for the default coding engine.

### 15. Acceptance replays real commits

About ten past fixes and small features from this repository are replayed: the task statement is given at the parent commit, and the real commit and its tests are the reference. Each run records success, interventions, wall time and tokens, against the same model in the matching CLI. The runs drive the real desktop shell. The person keeps a daily friction log. Every phase ends with a replay run; the endpoint and model for each run are confirmed with the person first.

### 16. Tiers and scope

The main coding path is finished; everything else is demoted (kept, off by default, out of the default context and the pinned surfaces) and deleted only with evidence. Out of scope and kept working without polish: the browser standalone engine, bots and IM, squads, workflows, scheduled tasks and goals. Future tier-2 deletions are the person's call at periodic reviews; no telemetry is added.

## Consequences

- The provider-id rail rule goes away; threads carry an explicit engine in `engineSession`.
- Claude Code turns change behaviour: native prompt, native project settings, fewer tools, native subagents. Pure mode makes Cognia's additions fully optional.
- Codex defaults to `app-server`. First-class engines read the person's local logins.
- Codex main turns become governed by the permission level, and external native calls by workspace trust and outbound authorization. Some runs that went through silently will now ask or be refused.
- `AppSettings` keys, the permission-mode types, the settings section id union and the plugin SDK change in `packages/plugin-contract` and `packages/plugin-sdk`. Each batch needs an authoring-kit rebuild and repin; the plan groups them to keep the count low.
- Dexie drops `opticalArchives`, `bestOfNRuns` and `agentCanonicalSessions`, with a schema bump. Router + Fusion keeps its own database.
- Settings ids change; docs, slash commands, the onboarding tour, e2e specs and first-party plugins (through a cognia-plugins release) update together.
- The default context of a coding turn shrinks; capabilities that were always present now load on demand.

## Alternatives rejected

- **Making the ai-sdk loop the primary engine and matching Claude Code feature for feature.** The official harnesses already have that parity and keep improving; benchmarks put model choice above scaffold.
- **Routing everything through ACP.** One generic implementation, but Codex would lose steer, rollback and model listing.
- **Keeping Cognia's replacement prompt as the only mode.** Claude Code's tuned prompt and native project settings are lost, and behaviour diverges from the CLI.
- **Pure mode only.** It would drop capabilities the person uses daily (`ask_user`, A2UI, memory, code graph).
- **Inferring the engine from the provider id.** Anthropic-compatible endpoints and API keys land on the wrong engine, and the choice cannot follow the thread across devices.
- **Worktree by default.** In a repository this size every worktree reinstalls dependencies; peers default to the local checkout too.
- **Only patching the security gaps and leaving the permission stores.** Users keep meeting two "auto"s and three scopes of "allow always".
- **A dedicated "coding mode" profile beside the current layout.** Two layouts to maintain, and the default stays wrong.
- **Re-pinning the rail to coding entries now.** The person chose to keep the navigation unchanged while the functional work lands.
- **Relying on tool search alone to tame the tool list.** The default turn still carries trackers, scheduler and artifact tools it does not need.
- **Keeping retired settings ids as aliases.** The repository removes compatibility layers during the dev phase.
- **Usage telemetry to decide deletions.** It would be a new feature, and peers were burned by telemetry defaults ([t3code #4123](https://github.com/pingdotgg/t3code/issues/4123)).

## Implementation record

Phases follow the plan (`docs/plans/2026-12-06-coding-daily-driver.md`).

- **P0, measurement** (76038aa525). Boot, thread switch and send segments are timed (`boot:*`, `app:composer-ready`, `chat:dispatch:*`), and `scripts/bench/coding-replay` replays ten dev commits in the app or the engine's own CLI. No replay has run yet: each run needs an endpoint and a model the person confirms.
- **P1, permission lattice** (248fc2a99c). One order (`plan < dontAsk < default < acceptEdits < auto < bypassPermissions`) in `@cognia/agent-contracts/permission-lattice` replaces four rank tables. External agents receive the session's mode on main turns, run read-only in a restricted workspace and plan their `gh` writes through the outbound chokepoint (§7).
- **P1, `engineSession`** (0b98b69326). One pointer on the row replaces the seven engine-conversation fields; account sync keeps it local (§9).
- **P1, explicit engine** (§1, §9). `AgentRuntimeRef` names its builtin engine (`claude-agent-sdk` or `ai-sdk`) and the selector offers one row per engine. The provider no longer picks the rail: `runtimeFromLegacy` is gone, the send path passes the thread's engine to `resolveSendOptions`, and a routing fallback keeps it, skipping candidates Claude Code cannot reach without a new gateway lease. Claude Code on a provider other than Anthropic always runs through a gateway route ticket, so the per-deployment `experimentalAgentSdk` opt-in, its settings card and the `experimentalAnthropicDeploymentAgentSdk` flag are deleted. Surfaces without a thread (bots, workflow nodes, scheduled tasks, the CLI backend) use `defaultEngineForProvider`.
  - The lane and the composition live on the row (`ChatSession.runtimeRef`, `composition`), written through `lib/agent/session-runtime-choice.ts`; the runtime store keeps only a cache and the device's defaults. A new thread starts on its workspace's last pick, else the device's, else the first-run detection that prefers a signed-in Claude Code.
  - A paired client's engine or mode pick reaches the Host's row as the HostState intent `session.runtime`. A local agent or Host configuration names a process relative to the device that picked it, so table sync keeps it on that device (`deviceLane` in `lib/sync/handlers/sessions.ts`), and account sync keeps both fields local.
- **P1, account channels** (§3). The Claude Code process inherits no credential from the sidecar, so every channel reaches it through the turn's env. With no subscription account and no CC Switch relay, the Anthropic key saved with the provider is used (`anthropicProviderKeyEnv` in `lib/ai/agent/execution/account-environment.ts`). A provider whose endpoint speaks Anthropic's protocol is called directly with its key and root URL (`claudeCodeEndpointEnv`, `claudeCodeBaseURL`); only the other providers go through the gateway. First-run detection counts the same keys. The Claude Code and Codex launch descriptors declare `defaultStateIsolation: "shared"`, so a new configuration of either runs on the person's existing sign-in; other engines still start isolated (ADR-0216), and each configuration can switch.
- **P1, Codex on app-server** (§1). The Codex package lists `codex-app-server` first, so a migration offers it and the ecosystem is named after it. The recommendation (`resolvePreferredCodexExecutablePresetId`) is the app-server unless only the `codex-acp` adapter is installed, which stays the second route. The documented-only "Official Codex CLI" surface, which said Cognia could not launch the official CLI, is removed: the app-server surface is that CLI.
- **P1, enhanced and pure** (§2). `EngineMode` (`@cognia/agent-contracts/engine-mode`) is `enhanced` or `pure`; a thread's pick (`ChatSession.engineMode`) wins over the engine's default (`claudeCodeRuntime.engineMode`, a Codex configuration's `codexOptions.engineMode`), and the default is enhanced. The pick travels to a paired Host inside `session.runtime` and syncs with the account.
  - Claude Code: only a person's main thread runs in a mode (support, side chats, team, workflow-editor, embedded and subagent sessions and dispatched children keep Cognia's own prompt). The resolver marks the turn (`lib/claude/engine-mode-options.ts`) and asks for the mode's settings layers: enhanced the project's, pure the user's as well, the project's only for a trusted cwd. The sidecar admits them (cwd inside a trusted root, `.claude/skills` and `.claude/plugins` inside trusted roots, otherwise dropped with a warning), runs the Host's hooks only from the layers it did not load, and puts the prompt on the `claude_code` preset: enhanced appends Cognia's whole prompt unrecorded (`snapshot: false`, the tail changes every turn), pure sends the preset alone. The dynamic-boundary marker no longer reaches a preset's append as text.
  - Enhanced leaves out `git_*`, `file_search` and `content_search`, skips the directories holding `CLAUDE.md` in Cognia's instruction discovery, keeps Cognia's MCP registry strict, and no longer forces `dispatch_agent` in plan mode (the native Task tool and its Explore and Plan agents delegate). No direct-chat subagent used Claude Code's built-in names any more, so none had to move. Pure adds no prompt, context contribution, instruction file, subagent, plugin tool or Cognia server, and lets the CLI find its own MCP servers.
  - Codex: a chat thread's turn is marked (`threadTurn`), and the integration's `threadSystemPrompt` replaces the thread prompt: enhanced sends a short note about the app, pure sends nothing. Other runs (commit messages, teammates) keep their prompt. A Host configuration's thread turn applies the same rule on the client from the configuration the Host reports.
  - Defaults are set in Settings (the Claude Code runtime card, a Codex configuration's options); a thread overrides from the composer's More menu, all through one `EngineModeSelect`.
- **P2, the checkout by default.** A new conversation runs in the checkout unless the workspace's remembered choice or the repository's approved `.cognia/workspace.json` picks a worktree (`DEFAULT_EXECUTION_LOCATION`); the new-chat picker starts from that declared location and base, which it used to override, and its worktree token warns when other conversations already run in the same checkout. Setup still runs on the first turn in a worktree, as before.
- **P2, pull requests and their feedback.** The desktop commit box commits, pushes and opens the branch's pull request into the trunk through `openPullRequestOnce` (`openBranchPullRequest`, with a human receipt), titled by the commit message. The pull request pointer moved from a project thread to every conversation (`ChatSession.pullRequest`), so the project threads' PR watch (`ThreadPrWatch`) follows any conversation that opened one, restores it after a restart and drops it on merge or close. A project thread whose project auto-fixes still gets the nudge as its next message; every other conversation holds the PII-gated nudge as pending feedback, which a card at the end of its transcript (`chat.footer`) shows with the pull request's state and actions, and sends to the agent as the person's message (queued or steered) or dismisses.
- **P2, project actions.** The actions a workspace's enabled environments declare are offered in ⌘K (the terminal module's `project-actions-search` provider) and in the composer's More menu, and run against the conversation's worktree or checkout (`lib/terminal/project-actions.ts`), else the workspace's primary checkout. An action runs live in a new terminal tab titled by its name, with the environment's variables and the Host OS's script. An action whose environment references keyring secrets runs through `executeProjectEnvironment` instead, because only the Host may resolve those secrets, and its captured result is reported when it ends; a terminal tab cannot receive them without the secrets passing through the renderer. While it runs, a message and the menu offer to stop it (ADR-0147, 2026-12-26 amendment).
- **P2, lossless rewind.** An edit or a regenerate no longer replays the kept turns to Claude Code or Codex as text when their own conversation still holds them. Each reply records where its engine wrote it (`metadata.engineEntry`: the turn's last Claude Code chain entry, or the Codex turn id carried by the `done` event), and the thread's pointer lists the conversations that held exactly the thread's transcript (`EngineSession.rewindable`: begun on an empty thread or as such a cut, cleared by any destructive edit, kept by the rewind's own fence). When every kept reply came from one of them (`planNativeRewind` in `lib/chat/native-rewind.ts`), Claude Code resumes the conversation that wrote the last kept reply as a fork cut at that entry (`resumeSessionAt`), after checking it still has it, and Codex forks its thread through the last kept turn; both bump `engineSession.generation`. Anything else falls back to the earlier path: Cognia's own loop is rebuilt from the saved messages, and every other engine, or a reply from a conversation that cannot be cut, gets the kept turns as text. The "Restore to here" dialog says which of the three a rewind will be (`ConversationRewind`).
- **P3, compaction converged** (§10, §11). Cognia's own loop compacts with `hybrid` or `sliding-window` only (`sidecar/src/context/strategies.ts`; a stored older method plans as `hybrid`). Optical compaction is deleted with its frame renderer, archive persistence, the `opticalArchives` table (dropped at Dexie v273) and the frame viewer on the compaction boundary; ADR-0063 is superseded. The plugin compaction-strategy API is gone end to end: the `compaction-strategy` capability, `compactionStrategies` manifest field and `chat.compaction-strategy` point, the host registry, `defineCompactionStrategy` and the Python `CompactionStrategyDef`, and `PreCompactResult.customStrategy`. Claude Code compacts natively and takes only what it can honour: the switch (`DISABLE_AUTO_COMPACT`) and a threshold the person set (`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`; the built-in default is never sent, `fractionIsDefault`), plus the tool-result cap and compact instructions it already read. The settings card says who reads what: shared rows on top, the loop's method and knobs in their own group; an agent's override shows only the rows that reach its runtime (`compactionControlsFor`). Codex and other external agents compact by their own rules.
- **P3, Best-of-N deleted** (§11). The feature never reached a release. Gone: `lib/best-of-n/`, its comparison dock panel, composer chip and start dialog, `/best-of-n`, `cognia-agent best-of-n` and the CLI bridge route `/api/dev/best-of-n/{action}`, the recovery initializer, the `ctx.team` methods `startBestOfN`, `getBestOfN`, `listBestOfN` and `cancelBestOfN`, the `best-of-n` run kind and its run-estimate surface, the eight `best_of_n_*` Host commands and their schemas, and the Host ledger in `cognia-task-workspace` together with its winner guards on changeset capture and integration. `task-workspaces.sqlite` drops `best_of_n_groups` and `best_of_n_candidates` when it opens; Dexie drops the `bestOfNRuns` mirror at v274, and Companion sync no longer serves it. ADR-0230 is superseded.
- **P3, canonical-session headers deleted** (§9). `agentCanonicalSessions` was written by every codec import and by the Host state store's session import, and read by nothing. The table is dropped at Dexie v275 with its accessors; an import still folds each conversion's loss report into the fidelity report it returns.
- **P3, official-engine threads drop the composition** (§9). On a Claude Code or Codex thread the composer hides the composition and prompt-preset chips (a bound Squad keeps the composition chip, the only way to unbind it), and the send resolver ignores the session's stored composition on a Claude Code engine-mode turn (`sessionCompositionHidden` in `lib/claude/build-options.ts`): no mode prompt, tool set, model override or authority. A caller-owned selection (a connector's config stack, a bot) or an explicit mode still applies. Such a reply carries no composition stamp. `useThreadEngineMode` offers Claude Code modes only on a person's own thread, as the resolver does.
- **P3, acceptance profiles on the workspace** (§11). The approval list for a repository's acceptance profiles moved from the Router + Fusion settings, where it hid behind the master switch, to the workspace's Environments tab (`components/workspace/workspace-acceptance-profiles.tsx`). Changeset checks, Agent Team checks and delegations read the same approvals, so approving one needs no Router + Fusion switch.
