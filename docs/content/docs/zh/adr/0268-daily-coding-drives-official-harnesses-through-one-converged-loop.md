---
title: "0268 — 日常编码驱动官方 harness，经由一条收敛后的主循环"
description: "Cognia 的编码 Agent 已经具备成熟编码 GUI 的大部分功能，却很难真正投入日常使用：默认值不是为编码设计的，官方 harness 没有按它们本来的样子运行，同一个概念有多套实现，每条主路径都有分叉。Claude Code（Agent SDK 轨）和 Codex（app-server）成为一等引擎，由用户显式选择，默认复用本机登录；Cognia 自研 loop 降为精简后备。每个官方引擎可选增强模式（原生提示词加一小段追加）或纯净模式。先做功能；之后对桌面和手机核心闭环里不完善的现有界面做增强和补全，这项工作不改导航侧栏。权限、任务跟踪、计划、委派、会话状态、回退和压缩各自收敛为一套模型。删除光学压缩、插件压缩策略 API 和 Best-of-N；Council 与 Ensemble 并入 Router + Fusion 的 Panel，Panel 和 Cascade 改为也能在官方引擎上运行。设置从 71 个分区收成 8 组。启动和切换线程有性能预算。每个阶段用真实提交回放、对照同模型的 CLI 来验收。"
---

# ADR 0268 — 日常编码驱动官方 harness，经由一条收敛后的主循环

**状态：** 已接受——部分实现（2026-12-13）：计划阶段 P0–P3 已落地（见「实施记录」），P4a、P4b 已在本地实现，P4c 等待确认回放环境，P5、P6 待实施；由 [ADR-0270](./0270-the-home-starts-a-new-task-and-every-entry-has-one-place) 修订：默认置顶保持 `scheduler`、`plugins`、`squads`、`inbox`（在 `48bcf8f23a` 中改动）；§4 的按状态分组做成置顶上方的实时区（需要你、进行中），支持标记已处理和稍后提醒，而不是一种分组方式。
**日期：** 2026-12-06

**相关：**
- [ADR-0267](./0267-file-work-happens-beside-the-conversation-and-each-capability-has-one-home)：文件工作。它负责「改动」标签、账本回滚、「回到这里」对话框和批量审阅评论。本 ADR 建立在这些之上，不重复实现；分工见 §6。
- [ADR-0090](./0090-unified-agent-execution-and-gateway-compatibility)：统一执行。它保留的“按 provider id 选轨”规则，改为显式选择引擎。
- [ADR-0217](./0217-agent-integrations-are-packages-behind-host-ports) 和 [ADR-0216](./0216-each-agent-configuration-keeps-its-own-state)：Agent 包与按配置保存的状态。Codex 的默认预设和一等引擎的默认隔离方式改变。
- [ADR-0065](./0065-agent-workspace-confinement-and-permission-unification) 和 [ADR-0198](./0198-a-runs-capabilities-are-granted-not-patched)：权限与能力授予。一套档位 lattice 和一套“记住的批准”取代并行的多套实现。
- [ADR-0045](./0045-unified-plan-execution-hub) 和 [ADR-0137](./0137-delegation-runtime)：计划中心与委派。两者保留为第二档编排能力；编码主路径只保留一个任务跟踪、一个计划模式，每个引擎一种委派。
- [ADR-0220](./0220-agents-console-and-builder) 和 [ADR-0199](./0199-an-agent-variant-follows-its-base)：Character 和变体，成为新线程可选的配置档。
- [ADR-0063](./0063-optical-context-compaction)：被取代，光学压缩删除。
- [ADR-0230](./0230-best-of-n-attempts-share-a-frozen-base)：被取代，Best-of-N 删除。
- [ADR-0188](./0188-a-routed-turn-spends-only-what-its-ledger-reserved)：已修订。Router + Fusion 保留；Cascade 和 Panel 增加 Claude Code 与 Codex 角色后端，Council 与 Ensemble 并入 Panel，死代码删除（计划 `docs/plans/2026-12-07-router-fusion-in-the-daily-loop.md`）。
- [ADR-0260](./0260-a-crash-looping-host-boots-safe-and-skips-the-suspect-before-it-loads) 和 [ADR-0259](./0259-a-journey-is-judged-by-its-field-slo-and-capacity-by-an-open-arrival-rate)：目前挡住首屏的安全启动恢复门，以及性能预算要并入的旅程 SLO 工作。
- [ADR-0236](./0236-built-in-prompts-are-owned-slots-behind-one-prompt-center)：Prompt Center，自研 loop 的基础编码提示词成为其中一个自有槽位。
- [ADR-0250](./0250-the-runtime-is-a-headless-kernel-the-desktop-embeds) §14：模块代码、设置分区和工具放在哪里。

**证据：** 计划 `docs/plans/2026-12-06-coding-daily-driver.md`。下文代码事实在 `dev` 的 `2d66f7396c` 上核对。此前的审计：`docs/evidence/2026-11-18-builtin-agent-runtime-long-run-audit.md`、`docs/evidence/2026-11-28-agent-runtime-tools-skills-mcp-audit.md`、`docs/evidence/2026-12-01-external-agent-sdk-support-audit.md`、`docs/evidence/2026-11-23-performance-observability-load-audit.md`、`docs/evidence/2026-12-01-frontend-loading-and-bundle-audit.md`。开源对照于 2026-12-06 阅读各项目的仓库和文档，链接见正文。

## 背景

### 目标

Cognia 的开发者希望在本仓库这样规模的代码库里，每天用它作为主力编码 Agent，替代 Claude Code 和 Codex CLI。目前做不到。问题是功能越堆越多，真正用起来却很难。

### 成熟工具怎么做

- **t3code**（[仓库](https://github.com/pingdotgg/t3code)、[架构文档](https://github.com/pingdotgg/t3code/blob/main/docs/internals/01_architecture.md)）自己不做 agent。它驱动 `codex app-server` 和 Claude Agent SDK，把各家原生的权限模式、计划模式、审批和 checkpoint 映射进同一个 GUI，状态放在 server 上由薄客户端读取。它的 AGENTS.md 要求贡献者“fight for the smallest model”，并把性能列为不可妥协项。用户称赞每线程一个 worktree、排队与插话、settle/snooze、按 turn 划定的 diff；抱怨比裸 CLI 慢（[#695](https://github.com/pingdotgg/t3code/issues/695)）、上下文表默认隐藏（[#9352](https://github.com/pingdotgg/t3code/issues/9352)）。
- **及格线**：t3code、Codex app（[文档](https://openai.com/index/introducing-the-codex-app/)）、Claude Code 桌面版（[文档](https://code.claude.com/docs/en/desktop)）和 Conductor（[文档](https://www.conductor.build/docs)）共有的能力：项目 → 线程侧栏并显示实时状态；一键 worktree 并跑 setup 脚本；按 turn 和分支看 diff，行评论发回给 agent；在线程里完成 commit → push → PR → CI；checkpoint；含计划档的权限模式和内联审批；排队与插话；终端和项目动作；模型/effort 选择器，以及用量表和上下文表。
- **harness 在做减法。** Claude Code 去掉了默认的 Glob/Grep 和 TodoWrite（[工具参考](https://code.claude.com/docs/en/tools-reference)）；Codex 删掉了 `/undo`（[#8819](https://github.com/openai/codex/issues/8819)）；Kilo 删掉了 Orchestrator 和 Memory Bank（[迁移说明](https://github.com/Kilo-Org/kilo/blob/dev/packages/opencode/src/kilocode/docs/migration.md)）；Cline 收敛到约 11 个工具（[SDK 工具](https://docs.cline.bot/sdk/tools)）；Pi 只有 4 个工具、提示词不到 1k token（[文章](https://mariozechner.at/posts/2025-11-30-pi-coding-agent/)）。ICLR 2026 的 Terminal-Bench 论文发现，在 Opus 4.5 上单工具 harness 用一小部分 token 就打平了 Claude Code，结论是模型选择比 scaffold 更重要（[论文](https://proceedings.iclr.cc/paper_files/paper/2026/file/444a3737adaee10d86ad2ef5f74468e6-Paper-Conference.pdf)）。harness 的价值在安全和体验：沙箱、分类器审查的自主执行（[Anthropic](https://www.anthropic.com/engineering/claude-code-auto-mode)）、按真实 token 数触发的压缩、循环熔断。

### Cognia 已经有大部分功能

每线程 worktree、每轮改动卡片和撤销（`components/chat/turn-changes-card.tsx`）、集成终端（`components/terminal/terminal-dock.tsx`）、计划模式、dock 审阅里的 commit 和 push（`components/source-control/commit-box.tsx`）、排队与插话（ADR-0252 §5）、完成和待审批通知（`hooks/chat/use-session-notifications.ts`）都已存在。主路径上缺的是：一键开 PR（`lib/github/pull-request-create.ts` 的 `openPullRequestOnce` 没有任何 UI 调用）、线程里的项目动作（`lib/project-environment/executor.ts` 只能从 `/workspace` 和会话设置面板进入）、侧栏的状态分组和 settle（`lib/chat/aggregate-run-state.ts` 只驱动角标）、非模态审批（`components/chat/tool-approval-dialog.tsx` 会挡住整个聊天）。

### 官方 harness 没有按它们本来的样子运行

- **Claude Code。** 选轨看 provider id：`anthropic` 走 Agent SDK，其他都走 Cognia 自研 loop（`lib/ai/agent/execution/legacy-mapping.ts:30-31`；默认 provider 为空时回落到 `anthropic`，`lib/claude/build-options.ts:2014-2021`）。在 SDK 轨上，Cognia 的提示词替换了 Claude Code 的提示词（`sidecar/src/runtimes/claude-agent-sdk/system-prompt.ts` 中的 `{type:"custom"}`，`options.ts:387-391`）；`settingSources` 默认为空（`sdk-options.ts`），所以 `~/.claude` 和项目 `.claude` 下的设置、skills、agents、hooks 都不会原生加载；`git_*`、`file_search`、`content_search` 和代码图工具与原生 Bash/Grep/Glob 并排挂着（`DEFAULT_BUILTIN_TOOLS`，`packages/plugin-contract/src/types/agent-config/index.ts:262`）；Cognia 自己的 `general-purpose`、`Explore`、`Plan` 子 agent 用 Claude Code 内置子 agent 的同名放进 `opts.agents`（`lib/agent/builtin-catalog/catalog.ts:52-58`）。
- **账号。** SDK 轨只从三处取凭据：Cognia 订阅账号、CC Switch 中转，或一个默认关闭的开关后面的网关票据（`lib/ai/agent/execution/account-environment.ts`、`feature-flags.ts:37`）。provider 设置里保存的 Anthropic API key 只有 ai-sdk loop 读取（`sidecar/src/runtimes/ai-sdk/index.ts:424`）。作为自定义 provider 配置的 Anthropic 兼容端点会落到 ai-sdk loop。外部 Agent 默认隔离状态（`lib/ai/agent/external/config/host-config-service.ts:253-260`），本机已有的 CLI 登录看不到。
- **Codex。** 能力更全的 `app-server` 客户端已经存在（`packages/agent-codex/src/app-server-client.ts`：插话、续接、回滚、模型列表），但默认预设走的是 `codex-acp`（`lib/ai/agent/external/ecosystem-adapters.ts:663-676`）。计划模式用只读沙箱模拟；`plan_update` 进不了聊天的 Tasks 面板（`lib/ai/agent/external/session/event-to-parts.ts`）；`spawn_agent` 只渲染成普通工具卡片。

### 默认值不是为编码设计的

- **App 侧没有基础编码提示词**（`lib/prompts/base-selection.ts`），只有 CLI 有（`lib/agent/prompts/cli-base.ts`）。
- **默认的 ai-sdk turn 提供 58 个内置工具**（schema 约 10k token），外加模块工具、三套重叠的任务跟踪（TodoWrite、`Task*`、`create_plan`/`update_plan`）、9 个 scheduler 工具、9 个 artifact/canvas 工具，以及每轮结束后的一次记忆抽取调用。
- **侧栏默认固定** `issues`、`inbox`、`workflows`、`squads`（`DEFAULT_PINNED_IDS`，`packages/plugin-contract/src/types/shell/sidebar.ts`），源代码管理、运行、会话都在“更多”里。composer 工具栏约 14 个控件（`components/chat/composer/bottom-toolbar.tsx`）。首次启动在展示任何东西之前先要求登录云账号，三个示例任务是读文件夹、OCR 和总结网页（`lib/onboarding/starter-cards.ts`）。设置有 71 个分区；约 77 个非密钥设置键不属于任何分区（`lib/settings/section-keys.ts`），无法重置，也不进变更对比。

### 一个概念，多套实现

| 概念 | 现有实现 |
|---|---|
| “这次调用要不要问？” | 6 档联合类型及两份副本（`lib/settings/permission-mode-escalation.ts`、`AcpPermissionMode`）、组合权限、`toolRules` + 旧的 `commandRules` + 模块同意声明、`alwaysAllowTools`（sidecar 检查一次，渲染进程再查一次）、`sessionBypass`、两种不同的 “auto”、外部 Agent 各自的名单；四张档位排序表对 `dontAsk` 的排法互不一致 |
| 审批界面 | 桌面模态框、一套单独的 443 行外部 Agent 对话框（`components/agent/external-agent/tool-approval-dialog.tsx`）、手机端基于 `PendingDecisionSurface` 的内联卡片 |
| 任务跟踪与计划 | TodoWrite、`Task*`、`create_plan`/`update_plan`、AgentPlan 中心、`exit_plan_mode`、权限档计划、agent 模式计划、内置 Plan 子 agent、目标子目标、squad 任务 |
| 委派 | SDK Task、`dispatch_agent`（计划模式下与 SDK Task 同时提供，`build-options.ts:1163` 和 `:4908`）、Codex `spawn_agent`、`spawn_task`、`spawn_thread`、`team_delegate`、后台 agent、skill fork、Router Fusion、Council、Ensemble、Best-of-N |
| 引擎续接状态 | 会话上的 7 个字段（`index.ts:2882-2932`）；引擎和组合的选择只存在 localStorage（`stores/agent/agent-runtime-store.ts`），其他设备和配对客户端看不到 |
| agent 定义 | Character + 变体、11 个 agent 模式、组合预设、12 个提示词预设、内置目录、`.cognia/agents`、子 agent 模板、squad 队员、机器人、分身 |
| 回退 | 每轮账本撤销、编辑为分支、分支、截断、SDK checkpoint（两个默认关闭的开关）、CLI `/rewind`、压缩撤销 |
| 压缩 | SDK 原生、Codex 原生、ai-sdk 压缩器的 6 种策略（含光学压缩）、一套没有任何一方插件使用的插件策略 API |

编辑、重新生成或分支之后，原生续接 id 被丢弃，历史以纯文本重新灌入（`hooks/chat/agent-chat-send-options.ts:262-307`），工具调用随之丢失；而 SDK 的 `resumeSessionAt` 和 Codex 的 `thread/rollback` 都已存在，只是没有调用方。

### 外部 Agent 路径上的两个安全缺口

Codex 主线程拿不到会话权限档位（只有 side-chat 会传，`hooks/chat/agent-chat-external-turn.ts:342-366`），所以 composer 上的权限芯片在那里只管得到 Cognia 投射的工具。工作区信任和外发授权也没有作用到外部 Agent 的原生调用上。

### 没人计时的慢路径

桌面端的恢复门会挡住整个界面（包括 composer），直到 sidecar 启动并完成握手，此前还要读取全部插件、列出全部工作流（`hooks/recovery/use-recovery-gate.ts`、`lib/recovery/default-probes.ts`）。生产环境一次性启动全部能力组（`lib/boot/capabilities.ts:35`）。切回线程会重新全量读取历史（`hooks/chat/use-sessions.ts`）。`resolveSendOptions` 约 4,600 行、135 个 await，记忆召回和检索各自最多可等 15 秒且不计时。SDK 预热默认关闭。没有“到可输入”或“切换线程”的指标。

### 没有真实使用的证据

唯一的质量基线是 ai-sdk 轨上的 6 个短任务，单一模型，跳过审批。Claude SDK 轨、Codex、桌面外壳、长任务、压缩，以及 65–120 个工具时的工具选择准确率都从未测过。

## 决策

### 1. 官方 harness 是主力引擎，由用户显式选择

Claude Code（经 Agent SDK 轨）和 Codex（经 `app-server`）是一等引擎：审批、计划模式、回退、Tasks 面板、用量表和上下文表在两者上都做完整。`app-server` 成为 Codex 的默认预设；ACP 路径和其他外部 Agent 保持可用，作为第二档。Cognia 自研 ai-sdk loop 是精简后备，服务两个官方 harness 都不支持的模型。

引擎是线程上的显式选择，不再从 provider id 推断。新线程沿用该项目上次使用的引擎、模型和 effort；第一次则选本机已登录的引擎，优先 Claude Code。

### 2. 每个引擎按运行模式分档（官方引擎：增强 / 纯净；自研 `ai-sdk`：标准 / 极简）

- **增强（默认）。** Claude Code 使用 `claude_code` 预设提示词，Cognia 的内容只追加、不替换。在受信任的工作区里原生加载项目级 `CLAUDE.md`、skills 和 agents，Cognia 不再注入自己的副本。不再提供与原生工具重复的工具（`git_*`、`file_search`、`content_search`），也不再用同名子 agent 覆盖原生子 agent。保留 Cognia 独有的能力：`ask_user`、A2UI、记忆召回、代码图。Codex 使用自身的指令和 `~/.codex` 配置，外加一小段追加说明。
- **纯净（官方引擎）。** 不加任何 Cognia 的内容，并加载用户级 `~/.claude` 设置，行为与 CLI 一致。
- **极简（自研 `ai-sdk` 引擎，2026-12-13 修订，见 `docs/plans/2026-12-13-ai-sdk-minimal-mode.md`）。** 复用同一个 `ChatSession.engineMode` 槽位，将 `EngineMode` 扩展为 `"enhanced" | "pure" | "minimal"` 并按引擎约束可选值（官方引擎仅选 `enhanced`/`pure`，`ai-sdk` 仅选 `enhanced`/`minimal`，在 UI 显示为「标准 / 极简」）。`minimal` 面向前沿推理模型，剥离自动上下文检索与流程说教，收敛为沙箱透明映射的 L1 极简常驻核 + L2 零前缀延迟工具发现 + 三根模型自控杠杆（详见 §12）。

默认模式在设置里按引擎设定，可以在 composer 的“更多”菜单里按线程覆盖。

### 3. 所有账号通道都能用，默认共享本机登录

四种通道在一等引擎上都能用：本机 Claude Code 登录、任意 Anthropic 兼容端点（CC Switch、代理、第三方厂商）、Codex 的 ChatGPT 登录或 key、Anthropic API key。一等引擎默认复用 `~/.claude` 和 `~/.codex`；每个配置仍可切换为隔离。

### 4. 对不完善的现有界面做增强，侧栏不动

功能性工作先做（§1–§3、§5–§12、§14）。下面的界面项都是对现有界面的增强和补全，放在之后做，都不改动导航。

- **侧栏。** 这项工作不改默认固定项（`issues`、`inbox`、`workflows`、`squads`）；ADR-0267 仍会把文件加进去。
- **线程**先按项目分组，再按状态分组：需要你处理、进行中、已完成。线程可以标记完成（settle）或稍后提醒（snooze）。
- **composer** 常驻引擎、模型、effort、权限、附件，以及上下文表和额度表；其余收进“更多”。
- **首次启动。** 云账号登录推迟到某个功能需要时再提示。onboarding 检测本机的 Claude Code 和 Codex 登录，让用户选项目文件夹（可跳过，进入临时工作区），再给出编码类示例任务。
- **审批**在 composer 上方基于 `PendingDecisionSurface` 内联显示，不再用模态框。外部 Agent 的对话框删除。
- **手机端和配对客户端**获得同样的核心闭环：状态分组和完成/稍后、内联审批、排队与插话、新建线程的四个控件、Tasks 面板、只读的每轮改动摘要、用量和上下文表。diff 行评论、项目动作和开 PR 只在桌面提供。

### 5. 线程默认在本地 checkout 工作，worktree 一键可选

新线程直接修改当前 checkout。worktree 是 composer 里的一键选项；创建时运行项目的 setup 脚本，它的分支可以直接开 PR。同一个 checkout 上有多个运行中的线程时给出提示。

### 6. 审阅与交付补全闭环，与 ADR-0267 分工

ADR-0267 负责「改动」标签、以账本作为唯一回滚核心、「回到这里」对话框、行评论攒批发送，以及删除 SDK checkpoint。本 ADR 补充：

- **Commit & PR**：放在 `CommitBox` 里，基于 `openPullRequestOnce`，提交信息和 PR 描述由 AI 生成。`CommitBox` 是「改动」标签的提交入口，所以「改动」标签出现在哪里，这个动作就出现在哪里。
- **CI 结果和 PR 评审评论**回到线程里交给 agent，基于 `lib/github/pr-observe`。
- **项目动作**（运行、测试、预览）基于 project-environment 执行器，从现有入口触达：命令面板和线程现有的菜单。CI 结果以线程消息的形式到达。

这些功能都放在现有位置，不为它们新增布局。
- **无损对话回退**：在 ADR-0267 的对话框下面，用 SDK 的 `resumeSessionAt`/fork 和 Codex 的 `thread/rollback`/fork 取代纯文本重灌；纯文本重灌只留给没有原生回滚的引擎。

ADR-0267 计划中“为 Best-of-N 运行补写改动记录”一项作废，因为 Best-of-N 已删除（§11）。

### 7. 一套权限模型

- **一个四档开关：** 计划、询问、自动接受编辑、完全放权。分别映射到 Claude Code 原生的 `permissionMode`、Codex 的沙箱和审批策略（主线程也传），以及 ai-sdk 的 ladder。组合权限写同一个字段。`dontAsk` 只留给程序使用，服务无人值守运行。
- **一个“自动审查”开关**同时取代 `auto` 档和 `agentPermissions.autoApprove`。在 Claude Code 上，模型支持时映射到原生 auto 分类器；其他情况运行 Cognia 的审查器，所有引擎行为一致。
- **一套“记住的批准”：** 按目标的规则，作用域为本会话或全局。`alwaysAllowTools`、`commandRules` 和 `sessionBypass` 并入 `toolRules`，并同步翻译成外部 Agent 的 `allow_always`。
- **一个档位 lattice** 取代四张排序表。
- **底层与档位无关的保护：** 工作区信任、外发授权、沙箱与隔离、run authority，现在也作用到外部 Agent 的原生调用上。
- **新编码线程默认“自动接受编辑”，并开启自动审查。**
- 无人值守 profile、IM 和机器人的上限、risk→ceremony 保持不变（第二档）。

### 8. 一个任务跟踪、一个计划模式，每个引擎一种委派

- **任务跟踪：** Tasks 面板里只有一个任务列表。Claude Code 提供原生 TodoWrite/`Task*`；Codex 的 `plan_update` 经 `acpEntriesToTaskItems` 接入；ai-sdk loop 只保留 TodoWrite。`create_plan`/`update_plan` 默认关闭。
- **计划模式**只有权限档里的“计划”。Claude Code 用原生计划模式和现有的 ExitPlanMode 审批卡；Codex 改用原生计划模式，它的计划项进同一种审批卡；ai-sdk loop 只在计划档提供 `exit_plan_mode`。agent 模式里的 `plan` 变成纯别名。
- **委派：** Claude Code 只用原生 Task；Codex 用原生 `spawn_agent`，渲染为子 agent 卡片；ai-sdk loop 用 `dispatch_agent`。
- AgentPlan 中心、`/plan`、工作流计划节点、目标子目标、squad 任务、`spawn_thread` 和 `spawn_task` 保留为第二档编排能力。

### 9. 会话只有一个事实源；线程由引擎、模型、effort、权限决定

- Dexie 的 `sessions`/`messages` 是每个线程唯一的事实源。引擎自己的记录（SDK JSONL、Codex thread）是它的工作记忆，由一个 `engineSession { engine, nativeId, storage, generation }` 字段指向，取代散落的 7 个字段。HostState、列表投影和运行日志仍是投影。只写不读的 `agentCanonicalSessions` 删除。
- 新线程由四个控件决定：引擎、模型、effort、权限。Character（含变体）是可选的配置档，选中后预填这四项。
- 引擎和组合的选择从 localStorage 挪到会话行上，其他设备和配对客户端都能看到。
- 使用官方引擎时隐藏组合和提示词预设芯片，ai-sdk loop 保留。子 agent 模板并入内置目录。旧的 agent 模式只保留映射。提示词预设并入 Character 以后单独发版。
- 机器人、分身、squad 队员和组织 person-agent 保留各自的定义（第二档）。

### 10. 回退与压缩

- **回退。** 文件回退对所有引擎都走任务工作区账本（ADR-0267）。对话回退用引擎原生的回滚（§6）。CLI `/rewind` 留在 CLI。
- **压缩。** 官方引擎只用原生压缩，Cognia 只传阈值，并对它们隐藏策略设置。ai-sdk loop 保留一个压缩器，只留 `hybrid` 和 `sliding-window`；2026-12-13 修订：`ai-sdk` 极简模式（`engineMode: "minimal"`）默认使用 `trigger: "overflow-only"`（关闭固定阈值自动摘要，仅超窗时执行一次 `hybrid` 保底摘要），改由模型通过受控投影工具 `prune_context` 自主整理上下文。

### 11. 删除三项功能，Router + Fusion 投入使用

Cognia 的使用者确认从不使用以下功能；仓库没有使用遥测，所以以使用者的确认为证据：

- **光学压缩**（`sidecar/src/context/optical/`、Dexie `opticalArchives`、ADR-0063）。
- **插件压缩策略 API**（`packages/plugin-sdk/src/define/define-compaction-strategy.ts`），没有任何一方插件使用。
- **Best-of-N**（`lib/best-of-n/`、Dexie `bestOfNRuns`、它的 dock 面板和 composer 芯片、ADR-0230）。

删除的 Dexie 表设为 `null` 并提升版本号，不做 `upgrade()` 回填。不保留兼容层。

本节最初还要删除 Fusion、Council 和 Ensemble。2026-12-07 盘点边界时，使用者决定保留 Router + Fusion，并把它投入日常循环（计划 `docs/plans/2026-12-07-router-fusion-in-the-daily-loop.md`，见 ADR-0188 的修订）：

- **Cascade 和 Panel 在官方引擎上运行。** 角色可以是 Claude Code 或 Codex 部署。每次角色调用是一个只读回合，在线程的目录里、经线程的账号通道运行，因此渲染进程不需要持有 API key，Panel 成员也能真实查看代码。聊天的融合选择器在 Claude Code 和 Codex 线程上显示；融合答案作为 lane memory 进入引擎会话；角色别名默认对应引擎自己的档位。
- **Council 和 Ensemble 并入 Panel。** `/council`、Squad 自动编排选项和工作流节点改为发起 Panel 运行，共用它的账本、别名和运行记录；删除 `lib/ai/council/` 和 `lib/ai/ensemble/`。100 题评测中单模型得分高于串行和并行融合（`docs/evidence/2026-11-20-delegation-moa-gap-audit.md`），所以 Panel 只是可选项，默认仍是 Direct。
- **死代码删除，保留的部分都可用。** 永远不会运行的部分（永不选中的动作、永不匹配的规则、无人读取的状态）删除；保留的部分在使用者实际工作的地方有入口，默认值不需配置就能用。验收配置被变更检查、Agent Team 检查和委派读取，现在在工作区的「环境」页审批，不再需要 Router + Fusion 开关。

### 12. 自研 loop 瘦身与极简模式

ai-sdk loop 的标准模式（`engineMode: "enhanced"`，默认）工具集约 13 个：`read`、`write`、`edit`、`bash`（含后台运行和读取输出）、`grep`、`glob`、`web_fetch`、`web_search`、`ask_user`、`TodoWrite`、`dispatch_agent`、`skill`，以及只在计划档提供的 `exit_plan_mode`。增加一份以 CLI 的 `cli-base` 为蓝本的基础编码系统提示词，作为 Prompt Center 的一个自有槽位。其余都按需加载（skill、tool search 或设置）：`git_*`、其余文件扩展工具、environment、Monitor、代码图工具、scheduler、artifact/canvas 及可视化输出段、`create_plan`/`update_plan`、每轮后的记忆抽取（召回保留）。CLI 共用同一套核心。

**2026-12-13 修订（`ai-sdk` 极简模式，计划 `docs/plans/2026-12-13-ai-sdk-minimal-mode.md`）：** 在 P4 中同步为 `ai-sdk` 增加 `engineMode: "minimal"`（默认仍为 `enhanced`，经 `AppSettings.aiSdkRuntime` 与单线程 `ChatSession.engineMode` 切换，契约变更并入 K2 批次，零 Dexie 迁移）：

- **L1 沙箱透明极简常驻核**：`bash` + `read`/`edit`/`write`（在 `container`/`microvm`/`cua-desktop`/`scratchWorkspace` 下自动映射为 `cognia-sandboxed-tools` 的 `sandbox_*`；在 `plan` 档或未信任工作区自动提升只读 `grep`/`glob` 防止致盲）+ `ask_user` + `prune_context`（+ 存在 L2 时挂载 `ToolSearch`/`call_deferred_tool`）。完整保留沙箱、权限审批、工作区信任、file-checkpoint 与 PII 闸门，并移除“优先专用工具/禁 bash”锚定规则。
- **L2 零前缀按需发现**：用户已启用的扩展内置分类（含 `bash_output`/`kill_shell`/`list_shells`、`git_*`、`lsp_*`、`codegraph_*`、`web_*` 等）及自定义 MCP Server 强制进入 `toolSearchMode: "on"` 延迟池，Turn 1 零常驻前缀税。
- **最小提示词头**：Prompt Center 新自有槽位 `ai-sdk.minimal.runtime`（运行说明）+ 选中非默认 Character 的 `systemPrompt` + 受信任工作区 `AGENTS.md`/`CLAUDE.md` + 1–2 行工作目录/沙箱事实；跳过自动记忆/RAG/目标检索、Persona 修饰段、A2UI/Canvas 视觉提示段与 `COMPACT_HANDOFF_PROMPT`。
- **三根模型自控杠杆**：1）Per-Step 无说教资源 Meter（每次请求从原始历史重新构造一条临时尾部消息，仅 `minimal` 默认开、`enhanced` 可选）；2）放宽 `bash` 模型自定超时上限（`minimal` 默认 60 分钟、最高可配 24 小时，始终受 `RunBudgetGuard.deadlineAt` 与 Cancel 约束）；3）受控模型投影裁剪 `prune_context`（只改发往 LLM 的内存投影、不篡改 Dexie/UI/审计原文，输出前遇到符合条件的 400/422 时恢复上一次已接受的投影并重试一次，配合 `overflow-only` 兜底摘要与 UI 轻量裁剪提示）。

修改默认档位会保留线程的显式选择。Host 可通过 `aiSdkRuntime.minimalDisabled` 暂停极简模式，下一轮起也会覆盖已有线程的选择。静态前缀测量结果和离线验证范围见 `docs/evidence/2026-12-13-ai-sdk-minimal-mode-replay.md`。

### 13. 设置收成八组

71 个分区变为 8 组共 27 个主分区，另有 14 个折叠在“高级”里：编码 Agent（引擎与账号、模型、新线程与配置档、权限与审批、工具与扩展、委派）、项目（项目与 worktree（含项目动作）、终端、编辑器）、聊天、外观、账号、集成与自动化、系统、高级。和独立页面重复的分区（技能、插件、目标、工作流、发现、squads、Agent 包）只保留真正的配置项，否则改为一个链接。每个非密钥设置键都归属一个分区。分区 id 直接改名，所有引用一起更新，不保留别名。手机端 `/me` 设置使用同样的分组。

### 14. 性能是一项功能

以下为 Apple Silicon 上的参考预算，测出基线后校准，再写入 `scripts/ci/report/budgets.json`：

| 指标 | 预算 |
|---|---|
| 启动 → composer 可输入 | 热启动 ≤ 1.5 s，冷启动 ≤ 3 s |
| 提交 → 交给引擎，Cognia 侧开销 | p50 ≤ 300 ms |
| 切换线程 → 尾部可见 | 再次打开 ≤ 100 ms，首次打开 ≤ 300 ms |
| 1,000 条消息的对话滚动 | 没有超过 50 ms 的长任务 |

各项杠杆都在改动前后测量：sidecar 启动时先画出外壳（ADR-0260 仍然拦住初始化器）、恢复探针变轻并并行、生产环境按需启动能力组、切回线程不再全量重读、缓存发送参数中不变的部分并收紧编码线程里上下文贡献的超时、为默认编码引擎开启 SDK 预热。

### 15. 用真实提交回放来验收

从本仓库挑约 10 个过去的修复和小功能做回放：在父提交上给出任务描述，以真实提交及其测试为参照。每次运行记录成功与否、人工介入次数、耗时和 token，并与对应 CLI 在同一模型上的结果对照。运行驱动真实的桌面外壳。使用者每天记一份摩擦日志。每个阶段结束都跑一次回放；每次运行的端点和模型先和使用者确认。

### 16. 分档与范围

编码主路径做到完整；其余降级（保留、默认关闭、移出默认上下文和固定入口），只有在有证据时才删除。范围外、保持可用但不打磨：浏览器 standalone 引擎、机器人和 IM、squads、工作流、定时任务、目标。第二档功能今后删不删，由使用者定期复核决定，不新增遥测。

## 后果

- 按 provider id 选轨的规则取消；线程在 `engineSession` 里带着显式的引擎。
- Claude Code turn 的行为会变：原生提示词、原生项目设置、更少的工具、原生子 agent。纯净模式让 Cognia 的附加内容完全可选。
- Codex 默认走 `app-server`。一等引擎读取使用者的本机登录。
- Codex 主线程开始受权限档位约束，外部原生调用开始受工作区信任和外发授权约束。一些过去静默通过的运行现在会询问或被拒绝。
- `AppSettings` 设置键、权限档位类型、设置分区 id 联合类型和插件 SDK 都在 `packages/plugin-contract` 和 `packages/plugin-sdk` 里改动。每一批都需要重建并重新固定 authoring kit；计划把它们合并，尽量减少次数。
- Dexie 删除 `opticalArchives`、`bestOfNRuns` 和 `agentCanonicalSessions`，并提升 schema 版本。Router + Fusion 保留自己的数据库。
- 设置分区 id 改变；文档、斜杠命令、onboarding 引导、e2e 用例和一方插件（经 cognia-plugins 发版）一起更新。
- 编码 turn 的默认上下文变小；过去一直存在的能力改为按需加载。

## 被否决的方案

- **以 ai-sdk loop 为主力引擎，逐项追平 Claude Code。** 官方 harness 已经具备这些能力并在持续改进；基准结果显示模型选择比 scaffold 更重要。
- **全部走 ACP。** 换来一套通用实现，但 Codex 会失去插话、回滚和模型列表。
- **只保留 Cognia 替换式提示词这一种模式。** 会丢掉 Claude Code 调校过的提示词和原生项目设置，行为与 CLI 不一致。
- **只保留纯净模式。** 会丢掉使用者每天在用的能力（`ask_user`、A2UI、记忆、代码图）。
- **继续从 provider id 推断引擎。** Anthropic 兼容端点和 API key 会落到错误的引擎上，选择也无法随线程跨设备。
- **默认使用 worktree。** 这种规模的仓库，每个 worktree 都要重装依赖；同类工具也默认用本地 checkout。
- **只补安全缺口，保留多套权限存储。** 用户仍会遇到两种 “auto” 和三种作用域的“总是允许”。
- **在现有布局旁边加一个“编码模式”。** 要维护两套布局，而且默认值仍然不对。
- **现在就把侧栏改成编码入口。** 使用者选择在功能性工作落地期间保持导航不变。
- **只靠 tool search 管住工具列表。** 默认 turn 仍然带着不需要的任务跟踪、scheduler 和 artifact 工具。
- **保留旧的设置分区 id 作为别名。** 开发阶段本仓库不保留兼容层。
- **用使用遥测来决定删除。** 这本身就是新增功能，而且同类工具在遥测默认值上吃过亏（[t3code #4123](https://github.com/pingdotgg/t3code/issues/4123)）。

## 实施记录

各阶段按计划推进（`docs/plans/2026-12-06-coding-daily-driver.md`）。

- **P0，度量**（76038aa525）。启动、切换线程和发送的各段都有计时（`boot:*`、`app:composer-ready`、`chat:dispatch:*`），`scripts/bench/coding-replay` 可以在应用里或引擎自己的 CLI 里回放十个 dev 提交。回放尚未运行：每次都要使用者确认端点和模型。
- **P1，权限 lattice**（248fc2a99c）。`@cognia/agent-contracts/permission-lattice` 用一个顺序（`plan < dontAsk < default < acceptEdits < auto < bypassPermissions`）取代四张排序表。外部代理的主线程也收到会话的模式，在受限工作区只读运行，`gh` 写操作走外发授权的同一个关口（§7）。
- **P1，`engineSession`**（0b98b69326）。会话行上的一个指针取代七个引擎会话字段，账号同步把它留在本机（§9）。
- **P1，显式引擎**（§1、§9）。`AgentRuntimeRef` 写明内置引擎（`claude-agent-sdk` 或 `ai-sdk`），选择器每个引擎一行。provider 不再决定走哪条轨：`runtimeFromLegacy` 已删除，发送路径把线程的引擎交给 `resolveSendOptions`，路由回退也保持引擎不变，跳过 Claude Code 没有新 gateway 租约就到不了的候选。Claude Code 使用 Anthropic 以外的 provider 时一律走 gateway 路由 ticket，所以按 deployment 的 `experimentalAgentSdk` 开关、它的设置卡片和 `experimentalAnthropicDeploymentAgentSdk` 都已删除。没有线程的入口（bot、工作流节点、定时任务、CLI 后端）使用 `defaultEngineForProvider`。
  - 轨道和组合存在会话行上（`ChatSession.runtimeRef`、`composition`），统一经 `lib/agent/session-runtime-choice.ts` 写入；运行时 store 只留缓存和本机默认值。新线程沿用所在工作区上次的选择，其次是本机的选择，再其次是首次运行检测（优先已登录的 Claude Code）。
  - 配对客户端选的引擎或模式通过 HostState 意图 `session.runtime` 写到 Host 的会话行。本机代理或 Host 配置指向的是做选择那台设备上的进程，所以表同步把它留在那台设备上（`lib/sync/handlers/sessions.ts` 的 `deviceLane`），账号同步也把这两个字段留在本机。
- **P1，账号通道**（§3）。Claude Code 进程不继承 sidecar 的任何凭据，所以每种通道都经本轮的 env 送达。没有订阅账号、也没有 CC Switch 中继时，使用 provider 设置里保存的 Anthropic key（`lib/ai/agent/execution/account-environment.ts` 的 `anthropicProviderKeyEnv`）。端点说 Anthropic 协议的 provider 直接用它的 key 和根 URL 调用（`claudeCodeEndpointEnv`、`claudeCodeBaseURL`），只有其他 provider 经 gateway。首次运行检测按同样的 key 判断。Claude Code 和 Codex 的启动描述声明 `defaultStateIsolation: "shared"`，二者的新配置沿用使用者已有的登录；其他引擎仍默认隔离（ADR-0216），每个配置都可以切换。
- **P1，Codex 走 app-server**（§1）。Codex 包把 `codex-app-server` 排在第一，迁移时推荐创建它，生态的显示名也取它。推荐逻辑（`resolvePreferredCodexExecutablePresetId`）默认 app-server，只有在仅安装了 `codex-acp` 适配器时才用后者，它保留为第二条路径。删除了只作文档展示的「Official Codex CLI」入口，它声称 Cognia 无法启动官方 CLI；app-server 入口就是这个 CLI。
- **P1，增强与纯净**（§2）。`EngineMode`（`@cognia/agent-contracts/engine-mode`）取 `enhanced` 或 `pure`；线程自己的选择（`ChatSession.engineMode`）优先于引擎默认值（`claudeCodeRuntime.engineMode`、Codex 配置的 `codexOptions.engineMode`），默认是增强。线程的选择随 `session.runtime` 带到配对的 Host，并随账号同步。
  - Claude Code：只有用户的主线程按模式运行（支持会话、侧边对话、团队、工作流编辑器、嵌入和子 agent 会话以及被派发的子任务仍用 Cognia 自己的提示词）。发送选项解析给本轮打上模式（`lib/claude/engine-mode-options.ts`），并请求该模式的设置层：增强请求项目层，纯净再加用户层，项目层只在工作目录受信任时请求。sidecar 负责准入（工作目录在受信任根目录内，`.claude/skills` 与 `.claude/plugins` 不越出受信任根目录，否则丢弃并给出警告），只运行它没有原生加载的那些层的 Host hooks，并把提示词放到 `claude_code` 预设上：增强把 Cognia 的完整提示词追加在后面且不录制（`snapshot: false`，尾部每轮都变），纯净只发预设。动态分界标记不再以文字形式出现在预设的追加内容里。
  - 增强模式去掉 `git_*`、`file_search` 和 `content_search`，Cognia 的说明文件发现跳过含有 `CLAUDE.md` 的目录，MCP 仍只用 Cognia 的注册表，plan 模式不再强制提供 `dispatch_agent`（由原生 Task 工具及其 Explore、Plan 子 agent 负责委派）。直接对话里已经没有子 agent 占用 Claude Code 内置名称，因此无需迁移。纯净模式不加任何提示词、上下文贡献、说明文件、子 agent、插件工具或 Cognia 服务器，MCP 服务器交给 CLI 自己发现。
  - Codex：聊天线程的一轮会被标记（`threadTurn`），由集成的 `threadSystemPrompt` 替换线程提示词：增强只发一小段关于应用的说明，纯净什么都不发。其他运行（提交信息、团队成员）保留原提示词。经由 Host 配置运行的线程，在客户端按 Host 报告的配置套用同一规则。
  - 默认值在设置里配置（Claude Code 运行时卡片、Codex 配置的选项）；线程可以在输入框的「更多」菜单里单独覆盖，三处共用同一个 `EngineModeSelect`。
- **P2，默认在仓库目录中运行。** 新对话默认直接在仓库目录中运行，除非工作区记住的选择或仓库已批准的 `.cognia/workspace.json` 指定了工作树（`DEFAULT_EXECUTION_LOCATION`）；新建对话选择器从声明的位置和基线开始（以前会覆盖它们），工作树选项在同一仓库目录里已有其他对话运行时给出提示。工作树中的 setup 仍在第一轮运行，与以前相同。
- **P2，拉取请求及其反馈。** 桌面端的提交框可以提交、推送，并通过 `openPullRequestOnce` 为当前分支向主干创建拉取请求（`openBranchPullRequest`，附带人工回执），标题取自提交信息。拉取请求指针从项目线程移到了每个对话上（`ChatSession.pullRequest`），因此项目线程原有的 PR 监视（`ThreadPrWatch`）会跟踪任何创建了拉取请求的对话，重启后恢复，合并或关闭后停止。开启自动修复的项目线程仍把提醒作为下一条消息收到；其他对话把经过 PII 闸门的提醒保存为待处理反馈，在对话末尾的卡片（`chat.footer`）里连同拉取请求的状态和操作一起显示，可以作为用户自己的消息交给 Agent（排队或插话），也可以忽略。
- **P2，项目动作。** 工作区中已启用环境声明的动作会出现在 ⌘K（终端模块的 `project-actions-search` 提供者）和输入框的「更多」菜单里，在对话的工作树或仓库目录中运行（`lib/terminal/project-actions.ts`），没有对话时在工作区的主仓库目录中运行。动作在一个以其名称命名的新终端标签页中实时运行，带上环境变量，并选用 Host 操作系统对应的脚本。如果动作所在的环境引用了密钥环中的机密，则改由 `executeProjectEnvironment` 运行，因为只有 Host 可以解析这些机密，结束后报告捕获的结果；终端标签页要拿到这些机密，就必须让机密经过渲染进程。运行期间会有一条提示，提示和菜单都可以停止它（ADR-0147，2026-12-26 修订）。
- **P2，无损回退。** 编辑或重新生成时，如果 Claude Code 或 Codex 自己的会话仍保留着要保留的轮次，就不再把这些轮次以文本形式重新交给它。每条回复都记录了引擎把它写在哪里（`metadata.engineEntry`：本轮最后一个 Claude Code 链条目，或 `done` 事件携带的 Codex 轮次 id），对话指针列出完全持有本对话记录的那些会话（`EngineSession.rewindable`：从空对话开始或由这样的截断产生，任何破坏性编辑都会清空它，回退自身的隔离会保留它）。当每条保留的回复都来自其中之一时（`lib/chat/native-rewind.ts` 中的 `planNativeRewind`），Claude Code 会先确认它仍有该会话，再把写下最后一条保留回复的会话作为分支恢复，并在那个条目处截断（`resumeSessionAt`）；Codex 则把它的线程分叉到最后一个保留的轮次为止；两者都会更新 `engineSession.generation`。其他情况沿用原有路径：Cognia 自己的循环从保存的消息重建，其他所有引擎，或来自无法截断的会话的回复，都以文本形式收到保留的轮次。「回到这里」对话框会说明这次回退属于三种中的哪一种（`ConversationRewind`）。
- **P3，压缩收敛**（§10、§11）。Cognia 自有 loop 只用 `hybrid` 或 `sliding-window` 压缩（`sidecar/src/context/strategies.ts`；存量的旧方式按 `hybrid` 规划）。光学压缩连同图像帧渲染器、归档持久化、`opticalArchives` 表（Dexie v273 删除）和压缩边界上的图像帧查看器一起删除，ADR-0063 被取代。插件压缩策略 API 整条删除：`compaction-strategy` 能力、`compactionStrategies` manifest 字段和 `chat.compaction-strategy` 扩展点、宿主注册表、`defineCompactionStrategy` 与 Python `CompactionStrategyDef`，以及 `PreCompactResult.customStrategy`。Claude Code 原生压缩，只接收它能遵守的设置：开关（`DISABLE_AUTO_COMPACT`）和用户设置的阈值（`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`；内置默认值从不发送，见 `fractionIsDefault`），以及它原本就读取的工具结果上限和压缩指令。设置卡片标明谁读取什么：共享的行在上，loop 的方式和参数单独成组；Agent 的覆盖只显示能作用于其运行时的行（`compactionControlsFor`）。Codex 等外部 Agent 按自己的规则压缩。
- **P3，删除 Best-of-N**（§11）。该功能从未进入正式发布。已删除：`lib/best-of-n/`、对比 dock 面板、输入框芯片与启动对话框、`/best-of-n`、`cognia-agent best-of-n` 及 CLI bridge 路由 `/api/dev/best-of-n/{action}`、恢复初始化器、`ctx.team` 的 `startBestOfN`、`getBestOfN`、`listBestOfN`、`cancelBestOfN`、`best-of-n` 运行类型及其运行预估入口、八个 `best_of_n_*` Host 命令及其 schema，以及 `cognia-task-workspace` 中的 Host 账本和它在 changeset 采集与集成上的胜者守卫。`task-workspaces.sqlite` 打开时删除 `best_of_n_groups` 与 `best_of_n_candidates`；Dexie 在 v274 删除 `bestOfNRuns` 镜像，Companion sync 不再提供该表。ADR-0230 已被取代。
- **P3，删除 canonical 会话 header**（§9）。`agentCanonicalSessions` 由每次带 codec 的导入和 Host 状态存储的会话导入写入，却从未被读取。该表连同访问函数在 Dexie v275 删除；导入仍把每次转换的损失报告汇入它返回的保真度报告。
- **P3，官方引擎线程不再使用组合**（§9）。在 Claude Code 或 Codex 线程上，输入框隐藏组合与提示词预设芯片（绑定了 Squad 时仍显示组合芯片，那是解绑的唯一入口）；发送解析在 Claude Code 引擎模式回合中忽略会话保存的组合（`lib/claude/build-options.ts` 的 `sessionCompositionHidden`）：不加模式提示词、工具集、模型覆盖或权限。调用方自带的选择（连接器配置栈、机器人）或显式模式仍然生效。这类回复不再带组合标记。`useThreadEngineMode` 与解析一致，只在个人自己的线程上提供 Claude Code 模式。
- **P3，验收配置归入工作区**（§11）。仓库验收配置的审批列表从 Router + Fusion 设置（藏在总开关后面）移到工作区的「环境」页（`components/workspace/workspace-acceptance-profiles.tsx`）。变更检查、Agent Team 检查和委派读取同一份审批，因此审批不再需要任何 Router + Fusion 开关。
