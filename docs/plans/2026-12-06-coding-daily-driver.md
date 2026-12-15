# Cognia 编码日常主力分阶段实施计划

| 项目     | 内容                                                                                                                                                                                                                                                                                                                                             |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 状态     | 可评审草案，2026-12-06                                                                                                                                                                                                                                                                                                                           |
| 决策     | [ADR-0268 日常编码驱动官方 harness，经由一条收敛后的主循环](../content/docs/zh/adr/0268-daily-coding-drives-official-harnesses-through-one-converged-loop.md)                                                                                                                                                                                    |
| 相关计划 | [文件工作收敛计划](./2026-12-06-file-work-convergence.md)（ADR-0267），分工见下文；[Router+Fusion 投入日常编码循环](./2026-12-07-router-fusion-in-the-daily-loop.md)；[内置 Agent（`ai-sdk`）极简模式方案](./2026-12-13-ai-sdk-minimal-mode.md)（P4 扩展）；[前端路由入口拆分](./2026-12-03-frontend-route-entry-split.md)（WP0/WP7 与 P5 共用） |
| 来源     | 2026-12-06 的代码盘点（引擎接入、权限、任务/计划/委派、会话/定义/回退/压缩、设置、性能六组）和开源对照（t3code、Codex app、Claude Code、OpenCode、Cline、Kilo、Pi、Gemini CLI、Zed、Goose、Crush、Aider、OpenHands，链接见 ADR）；既有审计：内置 agent 长任务、工具/技能/MCP、外部 Agent SDK、性能与可观测、前端加载                             |
| 证据基线 | Cognia `2d66f7396c`                                                                                                                                                                                                                                                                                                                              |

Cognia 的编码 Agent 功能已经很多，但很难真正每天用起来。原因有三个：默认值不是为编码设计的；官方 harness 没有按它们本来的样子运行；同一个概念有多套实现，每条主路径都有分叉。本计划**先做功能，后做界面**：

- 让 Claude Code 和 Codex 作为一等引擎，按原生方式运行，并补上安全缺口；
- 补全审阅与交付的功能，入口放在现有位置；
- 把重复的概念各自收敛成一套，删掉四项确认不用的功能；
- 最后对不完善的现有界面做增强和补全，**侧栏入口不改**；
- 用真实提交回放和性能预算验收每个阶段。

## 已定决策

完整理由见 ADR-0268。

| 维度           | 决定                                                                                                                                                                                                                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 范围           | 编码主循环：项目 → 线程 → 工具调用 → 审批 → 看改动 → 提交/PR                                                                                                                                                                                                                                                           |
| 目标用户       | 开发者本人日常主力编码，替代 Claude Code / Codex CLI                                                                                                                                                                                                                                                                   |
| 分档原则       | 主路径打磨到位；非主路径收起（保留、默认关闭、移出默认上下文）；确认无用才删除                                                                                                                                                                                                                                         |
| 顺序           | 先功能后界面：P0 测量 → P1 引擎与安全 → P2 审阅交付 → P3 收敛与删除 → P4 自研 loop 瘦身 → P5 性能 → P6 现有界面增强                                                                                                                                                                                                    |
| 一等引擎       | Claude Code（Agent SDK 轨）+ Codex（app-server，改为默认预设）；ACP 路径和其他外部 Agent 为第二档；自研 ai-sdk loop 为精简后备                                                                                                                                                                                         |
| 选引擎         | 显式选择，不再按 provider id 推断；沿用现有的运行时选择器；新线程跟随该项目上次的引擎、模型、effort，首次优先本机已登录的 Claude Code                                                                                                                                                                                  |
| 账号通道       | 本机 Claude Code 登录、Anthropic 兼容端点、Codex 登录或 key、Anthropic API key 全部可用；一等引擎默认共享 `~/.claude`、`~/.codex`，可切换隔离                                                                                                                                                                          |
| 增强 / 纯净    | 增强（默认）：`claude_code` 预设提示词 + 追加、原生加载项目设置、去重复工具、不覆盖原生子 agent，保留 `ask_user`/A2UI/记忆召回/代码图。纯净：不加 Cognia 内容，加载用户级设置。设置里按引擎给默认，composer 现有的「更多」菜单里按线程覆盖                                                                             |
| 侧栏           | 本计划不改，保持 `issues`、`inbox`、`workflows`、`squads`；ADR-0267 F8 照常固定 `/files`                                                                                                                                                                                                                               |
| 功能入口       | 一键 PR、CI/评论回灌、项目动作放在现有位置（`CommitBox`、线程消息、命令面板和现有菜单），不新增布局                                                                                                                                                                                                                    |
| 审批           | composer 上方内联卡片（`PendingDecisionSurface`），删除桌面模态框和外部 Agent 对话框（随权限收敛在 P3 做）                                                                                                                                                                                                             |
| 工作副本       | 默认本地 checkout；worktree 用现有上下文栏一键切换，创建时跑 setup 脚本，分支可直接开 PR；同一 checkout 多线程运行时提示                                                                                                                                                                                               |
| 权限           | 四档（计划/询问/自动接受编辑/完全放权）+「自动审查」开关 + 一套“记住的批准” + 一个档位 lattice；Codex 主线程传档位；外部 Agent 补工作区信任和外发授权；新线程默认「自动接受编辑 + 自动审查」                                                                                                                           |
| 任务/计划/委派 | 一个任务列表一个面板；只有权限档的「计划」；每个引擎一种委派；`create_plan`/`update_plan` 默认关；Codex `plan_update` 进 Tasks、改用原生计划模式                                                                                                                                                                       |
| 会话/定义      | Dexie 唯一事实源 + `engineSession`；新线程由引擎、模型、effort、权限决定，可选配置档（Character）预填；引擎/组合选择存会话行                                                                                                                                                                                           |
| 回退/压缩      | 文件回退走账本（ADR-0267）；对话回退用引擎原生回滚；官方引擎只用原生压缩；自研 loop 只留 `hybrid` + `sliding-window`                                                                                                                                                                                                   |
| 删除           | 光学压缩、插件压缩策略 API、Best-of-N；Council/Ensemble 并入 Panel（Router+Fusion 保留，见 `2026-12-07-router-fusion-in-the-daily-loop.md`）                                                                                                                                                                           |
| 自研 loop      | 标准档（`enhanced`，默认）约 13 个核心工具 + 基础编码提示词（Prompt Center 自有槽位）；极简档（`minimal`，2026-12-13 增补，见 `2026-12-13-ai-sdk-minimal-mode.md`）：沙箱透明 L1 极简核 + L2 零前缀延迟发现 + 三根自控杠杆（无说教 Meter、放宽 `bash` 超时、`prune_context` + `overflow-only` 兜底）；CLI 共用同一核心 |
| 界面增强（P6） | 线程按状态分组 + 完成/稍后；composer 常驻用量和上下文表、其余控件收进「更多」；首启推迟登录、编码示例任务；设置 71 个分区 → 8 组（不改侧栏）；手机核心闭环补全                                                                                                                                                         |
| 性能           | 参考预算（热启 ≤1.5 s、冷启 ≤3 s、发送开销 p50 ≤300 ms、切回线程 ≤100 ms / 首开 ≤300 ms、长对话无 >50 ms 长任务），测完基线校准后写入 `budgets.json`                                                                                                                                                                   |
| 验收           | 约 10 个历史提交回放 + 同模型 CLI 对照 + 使用者摩擦日志；每阶段结束跑一次；每次运行前和使用者确认端点与模型                                                                                                                                                                                                            |
| 执行           | Claude 直接实现；安全和跨层改动交独立审查子代理（Codex 恢复后可做对抗审查）；需要磁盘时只清理 `target/debug/incremental`、`docs/.next`、`docs/out`                                                                                                                                                                     |
| 范围外         | 浏览器 standalone 引擎、机器人/IM、squads、工作流、定时任务、目标（保持可用，不打磨）；侧栏入口；不新增遥测                                                                                                                                                                                                            |

## 与 ADR-0267 文件工作计划的分工

| 能力                                         | 归属                      | 本计划的依赖                                                                   |
| -------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------ |
| 「改动」标签、diff 来源、逐文件/逐块撤销     | ADR-0267 F2、F3           | P2 的 Commit & PR 放在共用的 `CommitBox` 里                                    |
| 「回到这里」对话框、删除 SDK checkpoint      | ADR-0267 F2               | P2 的无损对话回退接在这个对话框下面                                            |
| diff 行评论、攒批发送                        | ADR-0267 F7               | 不重复实现                                                                     |
| 侧栏固定 `/files`                            | ADR-0267 F8 第 1 步       | 本计划不改侧栏；F8 第 1 步照常把 `/files` 加进固定项（使用者 2026-12-06 确认） |
| 一键 PR、CI/评论回灌、项目动作、无损对话回退 | 本计划 P2                 | ADR-0267 F2/F3 先落地更顺，但 `CommitBox` 改动可先行                           |
| Best-of-N 补写改动记录                       | ADR-0267 F2 第 5 步中作废 | Best-of-N 在 P3 删除                                                           |

两份计划共用一个工作树，碰到同一文件时（`chat-dock-panels.tsx`、`turn-changes-card.tsx`、`restore-point-dialog.tsx`）按 CLAUDE.md Rule 8 只提交自己的改动。

## 阶段总览

| 阶段 | 内容                           | 依赖                    | 退出条件                                                                                                                                     |
| ---- | ------------------------------ | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| P0   | 测量先行                       | 无                      | 埋点产出；回放基准能端到端跑通；现状基线写入证据账本                                                                                         |
| P1   | 引擎正确性与安全               | P0                      | 两个安全缺口关闭；显式引擎和 `engineSession`；四种账号通道；app-server 默认；增强/纯净模式；回放子集通过                                     |
| P2   | 审阅与交付（入口放现有位置）   | P1；ADR-0267 F2/F3 更顺 | Commit & PR、CI/评论回灌、项目动作、worktree 默认本地与一键切换、无损对话回退可用                                                            |
| P3   | 收敛与删除                     | P1                      | 权限四档与存储、内联审批、任务/计划/委派、会话定义、压缩收敛完成；四项功能删除                                                               |
| P4   | 自研 loop 瘦身与极简模式       | P3（任务跟踪先收敛）    | P4a 标准 13 核 + 基础编码提示词 + CLI 同步；P4b `ai-sdk` `minimal` 极简模式与三杠杆（`2026-12-13-ai-sdk-minimal-mode.md`）；P4c 4 路回放验收 |
| P5   | 性能专项                       | P0 的埋点               | 四项指标达到校准后的预算，写入 `budgets.json`                                                                                                |
| P6   | 现有界面增强与补全（不改侧栏） | P1–P3                   | 线程状态分组与完成/稍后、composer 常驻表、首启、设置 8 组、手机核心闭环可用；走查通过                                                        |

每个阶段单独提交。面向用户的阶段（P1–P6）各附一个 changeset（`cognia-next`；P1、P3 含行为变更，按 minor）。每个阶段结束跑一次回放基准，并汇总摩擦日志。阶段内改变行为的部分，同时修订相关 ADR（P1：0090、0217、0065；P3：0045、0137、0063、0188、0230；P4：0115 代码图默认值）。

## 复用正本

新代码优先复用下列已有实现，不另写：

| 需要的能力         | 复用                                                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| 性能埋点           | `lib/perf/chat-turn-performance.ts`、`lib/perf/operation-performance.ts`、`lib/boot/boot-progress.ts`                      |
| 真实桌面驱动       | `scripts/tauri/agent-debug-client.mjs`（`tauri-agent-debug` skill）                                                        |
| 证据账本           | `evidence-driven-dev` skill 的 `docs/evidence/` 账本和 `ledger.mjs`                                                        |
| 引擎选择入口       | 现有的 `components/agent/mode/runtime-selector.tsx`（composer 里的运行时选择器）                                           |
| 内联审批           | `components/chat/decisions/pending-decision-surface.tsx`（手机端 `approval-card.tsx` 已在用）                              |
| 线程运行状态       | `lib/chat/aggregate-run-state.ts`、`lib/chat/conversation-grouping.ts`                                                     |
| 通知               | `hooks/chat/use-session-notifications.ts`                                                                                  |
| 开 PR              | `lib/github/pull-request-create.ts` 的 `openPullRequestOnce` + `lib/github/repository-access.ts` 的 `createResolveOctokit` |
| CI / PR 评论观察   | `lib/github/pr-observe/`、`lib/db/session-pr-observations.ts`                                                              |
| 项目动作与 setup   | `lib/project-environment/executor.ts`（`executeProjectEnvironment`、`resolveEnvironmentScript`）                           |
| 本机登录发现       | `lib/subscription/anthropic/discovery.ts`、`lib/ai/agent/external/config/env-builder.ts`                                   |
| Codex 计划转任务   | `lib/tasks/task-view.ts` 的 `acpEntriesToTaskItems`（目前只有测试调用）                                                    |
| 引擎原生回滚       | SDK `resumeSessionAt`（`claude-agent-sdk-options.ts`）、Codex `rollbackSession`（`app-server-client.ts`）                  |
| 设置视图           | `stores/settings/view.ts` 的 `defineSettingsView`、`lib/settings/section-keys.ts`                                          |
| 基础编码提示词蓝本 | `lib/agent/prompts/cli-base.ts`                                                                                            |

## plugin-contract 与 authoring kit 批次

`packages/plugin-contract` 和 `packages/plugin-sdk` 的改动会使 authoring kit 的 pin 失效，需要按 CLAUDE.md 从干净 checkout 重建、在 cognia-plugins 发布并更新 `authoring-kit.lock.json`。按批次合并，尽量减少次数：

| 批次 | 阶段   | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| K1   | P1     | `engineSession` 取代 7 个会话字段；档位 lattice 相关类型；`claude-agent-sdk-options` 的预设提示词和 settingSources 选项                                                                                                                                                                                                                                                                                                                                                               |
| K2   | P3、P4 | 删除 `alwaysAllowTools`、`agentPermissions.autoApprove`、`commandRules` 等键；`routerFusion` 删除死键并改默认值（Router+Fusion 计划 R1、R7）；`planSettings` 默认值；`subagentNesting` 文档；删除插件压缩策略 API；`DEFAULT_BUILTIN_TOOLS` 默认值；**P4b 增补：`EngineMode` 扩展 `"minimal"`、`AppSettings.aiSdkRuntime`、`SendOptions`（`runtimeMeter`/`bashMaxTimeoutMs`/`contextPruneEnabled`/`compaction.trigger: "overflow-only"`）**。P3 与 P4 相隔不久时合成一次，否则拆成两次 |
| K3   | P6     | `SettingsSectionId` 联合类型；`openSettings(tab)` 类型。同步发 cognia-plugins 版本，更新插件里的设置深链（config-governance → prompts，playwright-mcp / stagehand-mcp → mcp）                                                                                                                                                                                                                                                                                                         |

## P0　测量先行

现状：

- `lib/boot/boot-progress.ts` 的启动里程碑只存在内存里，不发 mark；没有 `composer-ready`，原生进程启动和渲染进程 `timeOrigin` 之间没有关联。
- `lib/perf/chat-turn-performance.ts` 记录 submit → admission → dispatch → 首个 chunk → 首个可见文本，但 dispatch 没有分段；外部 Agent 的 dispatch 标记过早（性能审计 UI25）。
- 没有切换线程的指标（UI03），没有 sidecar spawn → ready 的计时（`crates/cognia-sidecar/src/supervisor.rs` 只有 30 s 超时）。
- 内置 agent 的唯一质量基线是 ai-sdk 轨 6 个短任务（`docs/evidence/2026-11-18-builtin-agent-runtime-long-run-audit.md` X3）。

做法：

1. **埋点**，全部复用现有 perf 模块，带同目录单测：
   - 启动里程碑转成 `performance.measure`；新增 `app:composer-ready`；恢复门每个探针记录耗时（`hooks/recovery/use-recovery-gate.ts`）。
   - `chat:switch`：点击 → 尾部可见 → 完整历史，区分首次打开和再次打开。
   - dispatch 分段：`resolveSendOptions` 各段、每个上下文贡献、历史读取、`desktop.settingsGet()` IPC；修正外部 Agent 的 dispatch 标记。
   - Rust：sidecar spawn → ready 计时。
2. **回放基准框架**，放在 `scripts/bench/coding-replay/`：
   - 任务清单（JSON）：参照提交、父提交、任务描述、验证命令、预计范围。
   - 运行器：在临时 `git worktree` 里检出父提交，通过 agent-debug 客户端驱动真实桌面完成任务，跑验证命令，收集指标；同一任务再用对应 CLI 在同一模型上跑一次。
   - 一次只保留一个回放 worktree，跑完删除（磁盘约 12 GB）。
   - 运行器自身配 `node --test` 测试。
3. **证据账本** `docs/evidence/2026-12-xx-coding-daily-driver.md`：现状基线、每阶段回放结果、摩擦日志汇总、残余风险。摩擦日志模板放在同目录。
4. **跑现状基线**：选好约 10 个任务（标准见「回放基准协议」），在当前 `dev` 上跑一遍。运行前和使用者确认端点与模型。

测试：埋点单测；运行器 `node --test`；在两个任务上端到端跑通。

## P1　引擎正确性与安全

### 1. 先关安全缺口

- **Codex 主线程传权限档位。** `hooks/chat/agent-chat-external-turn.ts:342-366` 目前只在 side-chat 传；主线程改为传会话档位，经 `adaptPermissionMode` 适配。
- **外部 Agent 原生调用补工作区信任和外发授权。** 外部原生审批经 `chat-decision-bridge` 进入共享队列，在这里接入 `lib/workspace/trust-gate.ts` 和 `lib/policy/action-review/` 的 chokepoint，与 SDK 轨的 PreToolUse 行为一致。
- **一个档位 lattice。** 在 `packages/agent-contracts` 定义一个 meet，取代 `AUTHORITY_RANK`（`packages/plugin-contract/src/types/agent-config/agent-composition.ts`）、`MODE_RANK`（`packages/agent-runtime-kit/src/permission-modes.ts`）、`PERMISSION_MODE_RANK`（`lib/settings/permission-mode-escalation.ts`）和 ACP 的 `moreRestrictivePermissionMode`；删除 `PermissionMode` 的重复联合类型。配对 Host 上的 `claude_set_mode` 夹取同步改用它。

### 2. 显式引擎与 `engineSession`

- 会话行新增 `engineSession { engine, nativeId, storage, generation }`，取代 `sdkSessionId`、`sdkSessionStorage`、`forkedFromSdkSessionId`、`externalAgentSession`、`externalAgentGatewaySessions`、`runtimeTranscript*`（`packages/plugin-contract/src/types/agent-config/index.ts:2882-2932`）。字段不建索引，不需要 schema 升级。账号同步把它标为 local 字段（`lib/account-sync/data/tables.ts`），HostState 快照带上它。
- 引擎和组合的选择从 `stores/agent/agent-runtime-store.ts` 的 localStorage 挪到会话行。
- 删除 `lib/ai/agent/execution/legacy-mapping.ts` 的 provider 推断；选择入口沿用 composer 现有的运行时选择器；新线程默认值改为“该项目上次的引擎、模型、effort”，首次优先本机已登录的 Claude Code。
- 按不留兼容层原则，旧字段直接删除，不写迁移。

### 3. 四种账号通道

- **Anthropic API key 进 Claude Code 轨。** `lib/ai/agent/execution/account-environment.ts` 在没有订阅账号和 CC Switch 时，读取 provider 设置里的 Anthropic key，写入 `ANTHROPIC_API_KEY`，不再抛 `SubscriptionAccountResolutionError`。
- **Anthropic 兼容端点进 Claude Code 轨。** 说 Anthropic 协议的端点直接写 `ANTHROPIC_BASE_URL`；只说 OpenAI 协议的端点经本地网关转换（`build-options.ts:5970-6026` 的现有路径）。去掉 `experimentalAnthropicDeploymentAgentSdk` 开关（`feature-flags.ts:37`）和 `components/settings/provider/deployment-agent-sdk-card.tsx` 的开关门槛。
- 删除 `build-options.ts` 里关于父进程 `ANTHROPIC_API_KEY` 回退的过期注释（约 2010、2567 行）。
- **共享本机登录。** Claude Code 和 Codex 预设的新配置默认 `stateIsolation: "shared"`（`lib/ai/agent/external/config/host-config-service.ts:253-260`），SDK 轨在共享模式下复用 `~/.claude` 登录；设置里可切换隔离。

### 4. Codex 默认走 app-server

- `lib/ai/agent/external/ecosystem-adapters.ts:663-676` 和 `packages/agent-codex/src/manifest.ts` 的 ecosystem 顺序改为 app-server 优先；迁移提示创建 app-server 连接。`codex-acp` 留作第二档。

### 5. 增强与纯净模式

- **Claude Code 增强模式：**
  - `sidecar/src/runtimes/claude-agent-sdk/system-prompt.ts` 改为 `{ type: "preset", preset: "claude_code", append }`；
  - 受信任工作区里 `settingSources` 取 `["project", "local"]`（`sdk-options.ts`），同时停止 Cognia 自己注入项目说明文件（`build-options.ts:2647-2683`），避免重复；
  - SDK 轨不再提供 `git_*`、`file_search`、`content_search`（`sidecar/src/runtimes/claude-agent-sdk/tool-surface.ts`）；
  - 不再把 `general-purpose`、`Explore`、`Plan` 放进 `opts.agents`（`build-options.ts:4908-4945`），也不再在顶层强塞 `dispatch_agent`（`build-options.ts:1123-1166`）；
  - 保留 `ask_user`、A2UI、记忆召回、代码图。
- **Claude Code 纯净模式：** 不追加任何 Cognia 内容，不挂 Cognia 工具，`settingSources` 取 `["user", "project", "local"]`。
- **Codex：** 增强模式下 `developerInstructions` 只追加一小段 GUI 说明（`app-server-client.ts:1103-1107`）；纯净模式不追加。
- **开关位置：** 引擎默认值放在现有的引擎设置里，按线程覆盖放在 composer 现有的「更多」菜单里，存到会话行。

测试：

- 安全：Codex 主线程档位、外部原生调用的信任与外发授权、lattice 的全组合表（含 `dontAsk`）。
- 引擎：选轨不再依赖 provider、`engineSession` 读写与同步分类、默认值跟随上次。
- 账号：四种通道各一条用例；共享与隔离。
- 增强/纯净：预设提示词、settingSources、工具面、子 agent 注入，sidecar 侧 `node --test`。
- 回放：两个引擎各跑 3 个任务。

## P2　审阅与交付（入口放现有位置）

1. **Commit & PR。** 在现有的 `components/source-control/commit-box.tsx` 里增加「提交并开 PR」：提交、推送，再调用 `openPullRequestOnce`（幂等，复用已有的开放 PR），标题和描述由现有的 AI 提交信息能力生成。GitHub 认证走 `createResolveOctokit`。`CommitBox` 是共用组件，ADR-0267 F3 的「改动」标签落地后自动带上。
2. **CI 结果和 PR 评论回灌。** 复用 `lib/github/pr-observe/` 和 `lib/db/session-pr-observations.ts`（项目协调的 PR watch 已在用），把线程所开 PR 的 CI 失败和评审评论作为线程消息呈现，一键交给 agent（进入排队或插话）。
3. **项目动作。** 读取项目声明的动作（运行、测试、预览），注册到命令面板和线程现有的菜单里，调用 `executeProjectEnvironment`，输出进终端 dock。不新增线程头部按钮。
4. **worktree 默认本地、一键切换。**
   - `lib/chat/start-session.ts` 的默认 `requestedLocation` 从 `managedWorktree` 改为 `local`，项目和声明式配置的显式选择仍优先。
   - 沿用 composer 上下文栏（`components/chat/composer/context-bar.tsx`）现有的 worktree 选项；创建 worktree 时运行 setup 脚本。
   - 同一 checkout 上有多个运行中线程时，按 `aggregate-run-state` 给出提示。
5. **无损对话回退。** 接在 ADR-0267 F2 的「回到这里」对话框下面：
   - Claude Code：`resumeSessionAt` / fork；
   - Codex：`thread/rollback` / fork；
   - 两者都更新 `engineSession.generation`，不再走 `hooks/chat/agent-chat-send-options.ts:262-307` 的纯文本重灌；
   - 其他引擎保持文本重灌，并按 Rule 7 在类型、UI、测试三处标明。

测试：PR 幂等和失败恢复、回灌消息、项目动作、默认本地与 worktree 切换、两个引擎的无损回退（sidecar 和 agent-codex 侧都有测试）。手机端不做 PR、项目动作和行评论。

## P3　收敛与删除

### 1. 权限与审批

- composer 权限芯片显示四档；组合权限写同一个字段。
- 「自动审查」合并 `auto` 档和 `agentPermissions.autoApprove`：Claude Code 在模型支持时用原生 auto 分类器，否则和其他引擎一样运行 Cognia 审查器（`lib/ai/agent/execution/permissions/auto-mode*.ts`），外部 Agent 不再只在 auto 档才审查（`agent-chat-external-turn.ts:1149`）。
- 「记住的批准」：`alwaysAllowTools`、`commandRules`、`sessionBypass` 并入 `toolRules`，作用域为本会话或全局，并翻译成外部 Agent 的 `allow_always`；删除渲染进程的 `allowListRef`（`hooks/chat/use-agent-chat-controller.ts`）。按不留兼容层原则，旧键直接删除，已记住的批准需要重新批准一次。
- **内联审批：** composer 上方停靠 `PendingDecisionSurface`，取代 `components/chat/tool-approval-dialog.tsx`（`chat-session-gates.tsx:42` 挂载）；删除 `components/agent/external-agent/tool-approval-dialog.tsx`，外部 Agent 管理页和会话面板改用同一个内联面；attention 面板保持为汇总入口。
- 第二档不动：`dontAsk`、无人值守 profile、IM/机器人上限、risk→ceremony。

### 2. 任务、计划、委派

按下面的顺序做，保证 ai-sdk loop 任何时候都只有一个任务概念：

1. `create_plan`/`update_plan` 默认关闭，设置里可开启（`planSettings.agentAuthoring`）。
2. `exit_plan_mode` 只在计划档提供（`sidecar/src/tools/builtin/registry.ts`）；agent 模式 `plan` 变成纯别名，不再叠加自己的提示词。
3. 删除 ai-sdk 核心里的 `Task*` 和 `sidecar/src/tools/state/tasks.ts`（Tasks 面板仍解析 Claude Code 原生的 `Task*`），更新 `builtin-tools-data.json`、`CORE_TOOL_NAMES`、`cli/src/tui/state/reducer.ts` 等固定名单。
4. Codex `plan_update` 经 `acpEntriesToTaskItems` 进 Tasks 面板；之后删除 `ExternalAgentPlan`（`components/agent/external-agent/session-panel.tsx`）。
5. Codex 改用原生计划模式，计划项进 ExitPlanMode 同款审批卡（先核对 app-server 的协议）。
6. `spawn_agent` 渲染为子 agent 卡片。
7. headless 运行要么接入计划捕获，要么关闭计划工具，不能“确认了却什么都没写”。

AgentPlan 中心、`/plan`、工作流计划节点、目标子目标、squad 任务、`spawn_thread`/`spawn_task` 保持第二档。

### 3. 会话与定义

- 官方引擎下隐藏组合和提示词预设芯片；子 agent 模板（`stores/agent/subagent-runtime-store/`）并入内置目录。
- Character 作为配置档预填引擎、模型、effort、权限。
- 删除 `agentCanonicalSessions`（`lib/db/agent-canonical-sessions.ts`，只写不读）。

### 4. 压缩

- 官方引擎隐藏策略设置，只传阈值。
- ai-sdk 压缩器只留 `hybrid` 和 `sliding-window`，删除其余策略（`sidecar/src/context/strategies.ts`、`components/settings/conversation/compaction-settings.tsx`、`components/settings/character/compaction-override.tsx`）。

### 5. 删除三项功能，Router+Fusion 投入使用

- **光学压缩：** `sidecar/src/context/optical/`、`lib/db/optical-archives.ts`、`lib/chat/optical-archive-persist.ts`、Dexie `opticalArchives`。
- **插件压缩策略 API：** `packages/plugin-sdk/src/define/define-compaction-strategy.ts` 及宿主侧接线（批次 K2）。
- **Fusion、Council、Ensemble（2026-12-07 改定）：** 盘点后使用者决定保留 Router+Fusion，让 Cascade/Panel 在 Claude Code 和 Codex 线程上运行；Council 与 Ensemble 并入 Panel，删除独立实现；死代码删除，保留部分都要真实可用。分阶段计划见 `docs/plans/2026-12-07-router-fusion-in-the-daily-loop.md`（R0–R8），ADR-0268 §11 与 ADR-0188 已写修订。
- **Best-of-N：** `lib/best-of-n/`、Dexie `bestOfNRuns`、dock 面板 `best-of-n`（`lib/shell/workbench-panels.ts`）、composer 芯片、BestOfN 恢复初始化器。

删除的 Dexie 表按 `dexie-migration` skill 设为 `null` 并提升 `CURRENT_SCHEMA_VERSION`，更新 `CORE_TABLE_NAMES` 和 `pnpm db:governance:write`。CLAUDE.md 子系统表删掉「Optical compaction」一行；ADR-0063、ADR-0230 标为被取代，ADR-0188 写修订（保留并投入使用，见上）。被删文件从 `scripts/gates/colocated-test-baseline.json` 中移除。

测试：权限四档映射与自动审查、记住的批准的两种作用域和外部翻译、内联审批、任务/计划/委派各引擎的工具面、删除后的 `pnpm audit:modules` 和 `pnpm audit:colocated-tests`。

## P4　自研 loop 瘦身与极简模式

P4 拆分为三个子阶段（详细技术契约、沙箱兼容矩阵与验收标准见 [`2026-12-13-ai-sdk-minimal-mode.md`](./2026-12-13-ai-sdk-minimal-mode.md)）：

### P4a　标准模式（`enhanced`）瘦身

1. **默认工具集**改为 `read`、`write`、`edit`、`bash`（含后台运行和读取输出）、`grep`、`glob`、`web_fetch`、`web_search`、`ask_user`、`TodoWrite`、`dispatch_agent`、`skill`、`exit_plan_mode`（只在计划档），修改 `DEFAULT_BUILTIN_TOOLS`（批次 K2）、`sidecar/src/tools/builtin/registry.ts`、`lib/settings/builtin-tools-data.json`。
2. **改为按需：** `git_*`、其余文件扩展、environment、Monitor、代码图（`builtinTools.codeGraph` 默认值改为关，ADR-0115 修订）、scheduler（交互式聊天里默认不挂）、artifact/canvas 及可视化提示段、`create_plan`/`update_plan`、每轮后的记忆抽取（`learnFromChats` 默认关，召回保留）。按需加载走 skill、tool search 或设置。
3. **基础编码提示词：** 以 `lib/agent/prompts/cli-base.ts` 为蓝本，作为 Prompt Center 的自有槽位（`definePrompt`，模块 `prompts` 贡献），App 和 CLI 共用。
4. **CLI 同步：** `cli/src/tui/commands/builtins.ts` 的固定名单、`cli/src/tui/state/reducer.ts`。
5. **复测工具选择准确率**（`docs/evidence/2026-11-28-agent-runtime-tools-skills-mcp-audit.md` X3），作为瘦身前后的对比。

### P4b　`ai-sdk` 极简模式（`engineMode: "minimal"`）与三根自控杠杆

1. **合约与解析（并入批次 K2，0 Dexie 迁移）：** `packages/agent-contracts/src/engine-mode.ts` 扩展 `EngineMode = "enhanced" | "pure" | "minimal"` 及按引擎校验 `supportedEngineModes`；新增 `AppSettings.aiSdkRuntime` 与 `SendOptions` 字段（`runtimeMeter`、`bashMaxTimeoutMs`、`contextPruneEnabled`、`compaction.trigger: "overflow-only"`）；新增 `lib/claude/ai-sdk-engine-mode.ts` 与 Prompt Center 自有槽位 `ai-sdk.minimal.runtime`（保留选中非默认 Character 的 `systemPrompt` 与受信任目录 `AGENTS.md`/`CLAUDE.md`）。
2. **L1/L2 沙箱感知工具面：** L1 常驻 `bash` + `read`/`edit`/`write`（4 档沙箱与 `scratchWorkspace` 自动映射 `sandbox_*`，Plan/未信任目录自动补只读 `grep`/`glob`）+ `ask_user` + `prune_context`（+ 按需 `ToolSearch`/`call_deferred_tool`）；扩展内置分类（含 `bash_output`/`kill_shell`/`list_shells`）与用户 MCP Server 全部经 `toolSearchMode: "on"` 零前缀按需发现。
3. **Sidecar 三根杠杆：**
   - `sidecar/src/shared/runtime-meter.ts`：Per-Step 无说教资源 Meter（每次请求单独构造临时尾部消息，仅 `minimal` 默认开、`enhanced` 可选）；
   - `sidecar/src/tools/builtin/core-files/bash.ts`：`minimal` 默认超时上限放宽到 60 分钟（最高可配 24h，始终受 `RunBudgetGuard.deadlineAt` 与 Cancel 强杀兜底）并改为表面感知的工具描述；
   - `sidecar/src/context/projection-prune.ts`：受控 LLM 投影裁剪工具 `prune_context`（不篡改 Dexie/UI/审计原文，仅在符合条件且尚无输出的 400/422 上回滚并重试一次），配合 `overflow-only` 保底摘要与 UI 轻量裁剪提示。
4. **UI、i18n 与同步：** `useThreadEngineMode` / `EngineModeSelect` 在 `ai-sdk` 主线程显示「标准 / 极简」（浏览器独立端等无 shell 宿主显式禁用并提示）；设置页补充 `ai-sdk` 运行时卡片；中英双语 i18n 与 CLI 同步。

### P4c　4 路真题回放验证

2026-12-13 已实现 P4a、P4b 和四路回放工具。[本地验证记录](../evidence/2026-12-13-ai-sdk-minimal-mode-replay.md)区分了受控前缀与真实项目指令，P4c 的真实模型回放仍待授权。

测试：工具面、7 沙箱环境矩阵、提示词槽位、按需加载、Meter 缓存稳定性、`prune_context` 回滚与 `overflow-only` 兜底、CLI 名单；使用 `scripts/bench/coding-replay` 跑 4 路对照（Claude Code `pure`/`enhanced` vs `ai-sdk` `enhanced`/`minimal`）并产出证据账本。

## P5　性能专项

按 `optimize-cognia-performance` skill：先登记对比方案，用同一个端到端指标比较改前改后，达标就保留，否则回滚。与前端路由入口拆分计划的 WP0 基线和 WP7 旅程共用，不另建一套。

| 杠杆                                                                                                                                                                                   | 指标 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| sidecar 启动时先画外壳，`agent_start` 移出首屏关键路径（ADR-0260 仍拦住初始化器）                                                                                                      | 启动 |
| 恢复探针变轻：只读探针并行；计数代替整表读取（`plugins.toArray()`、`listWorkflows`）；checkpoint IPC 批量                                                                              | 启动 |
| 生产环境改用按需的 `main` 启动配置（`lib/boot/capabilities.ts:35`，探针 `lib/boot/startup-probe.ts` 已有），定时和连接器后台工作照常运行                                               | 启动 |
| 再次打开线程先比对廉价的修订号，不再全量 `listMessages`（`hooks/chat/use-sessions.ts`）                                                                                                | 切换 |
| 发送路径：编码线程收紧上下文贡献超时；按会话缓存不变部分（skills 清单、MCP 映射、computer-use 档）；去掉每次发送的全量历史读取（`agent-chat-send-options.ts:179`）和 `settingsGet` IPC | 发送 |
| 默认编码引擎在会话打开或空闲时 SDK 预热（`claude-agent-sdk/index.ts:155-216`）                                                                                                         | 发送 |
| 首屏 bundle：status bar 的 recharts、`CanvasBridgeProvider` 里的 Monaco loader、静态闭包里的 IDE manifest 校验器                                                                       | 启动 |

测量通道：

- 埋点和 sidecar 直跑：不占磁盘。
- `next build` 静态导出：约 3–5 GB。
- Tauri debug 包：约 9 GB+，需要时清理 `target/debug/incremental`（5.6 GB）和 `docs/.next` + `docs/out`（1.3 GB），不碰 `.next`、`.cache`。

退出条件：四项指标达到校准后的预算，写入 `scripts/ci/report/budgets.json`，先警告模式运行。

## P6　现有界面增强与补全（不改侧栏）

只对现有界面里不完善的地方做增强和补全，不改导航和侧栏入口。

1. **线程状态分组与完成/稍后。**
   - 在 `lib/chat/conversation-grouping.ts` 里，项目分组下再按 `aggregate-run-state` 的状态分「需要你处理 / 进行中 / 已完成」。
   - settle 和 snooze 存在会话行上；如果需要索引，按 `dexie-migration` skill 处理，先问使用者，不做 `upgrade()` 回填。
   - snooze 到点复用通知中心提醒。
2. **composer。** `components/chat/composer/bottom-toolbar.tsx` 常驻引擎、模型、effort、权限、附件、上下文表、额度表（额度复用订阅用量）；其余控件收进现有的「更多」。Best-of-N 的控件已在 P3 随功能删除；融合选择器保留在官方引擎线程上（Router+Fusion 计划 R4）。
3. **首启。**
   - `components/account/cloud-sign-in-gate.tsx` 不再在首启拦截，改为功能需要时提示。
   - `lib/onboarding/steps.ts` 改为：检测本机 Claude Code / Codex 登录 → 选项目文件夹（`components/onboarding/workspace-setup.tsx` 从可选的一行改为正式步骤，可跳过进入临时工作区）→ 编码示例任务（替换 `lib/onboarding/starter-cards.ts` 的三张卡）。
4. **设置 8 组。**
   - 改 `components/settings/settings-nav-config.ts` 和各 `module.ui.ts` 的 `group`/`after`（`insertModuleSections` 要求锚点在同组）；新增「高级」分组和 i18n。
   - 合并分区时合并各自的键列表；约 77 个无主键在这一步归属到分区（`lib/settings/section-keys.ts`，`section-keys.test.ts` 会拦重复认领）。
   - 和独立页面重复的分区只留配置项，否则改为链接。
   - 分区 id 直接改名，同步更新斜杠命令（`lib/slash-commands/builtin.ts`、`actions/billing.ts`）、onboarding 引导（`lib/onboarding/tour-payload.ts`）、文档中的 `section=` 链接、e2e 用例、`SETTINGS_SEARCH_KEYWORDS`、`FILL_HEIGHT_SECTIONS`、各分区 URL 参数；插件里的深链随 K3 的 cognia-plugins 版本更新。
   - 手机端 `components/mobile/me/me-entries.ts` 按同样分组；`tests/e2e/mobile/me-settings.spec.ts` 的行 id 同步。
5. **手机核心闭环。**
   - 线程列表（`components/mobile/shell/mobile-channel-list.tsx`）同样的状态分组和完成/稍后。
   - 内联审批沿用 `approval-card.tsx`；排队/插话沿用现有 composer。
   - 新建线程的引擎、模型、effort、权限（`components/chat/new-chat-execution-picker.tsx`）。
   - Tasks 面板、只读改动摘要（随 ADR-0267 F3 的紧凑 `ChangesView`）、用量和上下文表。

测试：每个改动组件配同目录测试；i18n 键放在 `i18n/messages/{en,zh-CN}/` 拆分源后运行 `pnpm i18n:build` 和 `pnpm lint:i18n`；E2E 覆盖首启、线程分组（桌面静态构建 + 手机）。走查：桌面和手机各跑一次「新建线程 → 审批 → 看改动 → 完成」。

## 回放基准协议

- **选题：** 从 `dev` 历史中挑约 10 个提交，覆盖前端组件、`lib/` 逻辑、sidecar、Rust crate，以及修复和小功能两类。每个提交需要：改动范围清楚、带可运行的测试、不依赖网络或密钥、单个任务一小时内可完成。
- **任务描述：** 从提交信息和关联账本条目改写成“用户会怎么说”的描述，不泄露实现细节。
- **流程：** 每个任务在临时 worktree 中检出父提交 → 桌面里新建线程，用选定的引擎和模型完成 → 运行验证命令 → 记录指标 → 同模型在对应 CLI 中再做一次 → 删除 worktree。
- **指标：** 验证命令是否通过；与参照提交的差异是否在范围内（人工评审）；人工介入次数（审批、纠正、重试）；耗时；token 与花费。
- **记录：** 写入证据账本，每阶段一节，并附摩擦日志摘要。
- **确认：** 每次运行前和使用者确认端点与模型。

## 风险与待验证

- **Router+Fusion 投入使用。** 盘点已完成，使用者选择保留并让融合跑在官方引擎上；引擎角色后端的真实订阅与 Codex 冒烟见 `2026-12-07-router-fusion-in-the-daily-loop.md`。
- **原生 auto 分类器与第三方模型。** 经兼容端点运行非 Claude 模型时，SDK 原生 auto 可能不可用，需要回退到 Cognia 审查器；P3 实测。
- **增强模式的提示词与项目设置叠加。** 原生加载 `CLAUDE.md` 后要确认 Cognia 不再重复注入，P1 用回放任务核对。
- **Codex 原生计划模式。** 需要先核对当前 app-server 版本的协议字段，P3 第 5 步前完成。
- **kit 重新发布。** 每个批次都要从干净 checkout 重建；本机磁盘紧张，可能需要先清理允许的缓存。
- **共享工作树。** 与 ADR-0267 计划及其他会话同时改同一批文件，提交前检查暂存区，只提交自己的改动。
- **回放基准的稳定性。** 模型输出有随机性，同一任务至少跑两次再下结论；端点登录可能过期，需要使用者手动处理。
- **逐文件撤销与重叠运行**依赖 ADR-0255 §5，由 ADR-0267 F2 处理。

## 待使用者确认的事项

| 时点       | 事项                                              |
| ---------- | ------------------------------------------------- |
| 每次回放前 | 端点与模型                                        |
| P3 开始前  | Router+Fusion 盘点结果及删除边界（已定：保留）    |
| P6         | 若线程 settle/snooze 需要 Dexie 索引，schema 方案 |
| 需要磁盘时 | 只清理已允许的两类缓存，其余先问                  |

## 范围外

- 侧栏入口（ADR-0267 F8 固定 `/files` 除外）。
- 浏览器 standalone 引擎、机器人/IM、squads、工作流、定时任务、目标：保持可用，不打磨。
- ADR-0267 负责的文件工作能力：改动标签、账本回滚、行评论、Open in、`/files` 与分享。
- 新增使用遥测。
- 提示词预设并入 Character（以后单独发版）。
