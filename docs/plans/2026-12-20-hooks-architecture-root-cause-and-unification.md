# Cognia Hooks 系统深度根因复盘与跨 Agent 统一架构演进方案

- **日期**：2026-12-20
- **状态**：Proposed（待架构评审与决策拍板）
- **深度等级**：Heavy（横跨 Next.js 前端、共享 TS 内核、Node Sidecar、Rust/Tauri Host、CLI、外部 Agent 协议、Plugin 系统、Companion/多端同步与安全边界）
- **关联文档**：[ADR-0040 Hooks mechanism completion](../content/docs/en/adr/0040-hooks-mechanism-completion.md) · [ADR-0250 Headless kernel](../content/docs/en/adr/0250-the-runtime-is-a-headless-kernel-the-desktop-embeds.md) · [2026-11-24 Agent Hooks 审计](../evidence/2026-11-24-agent-hooks-gap-audit.md) · [2026-11-24 整改计划](./2026-11-24-agent-hooks-remediation.md)

> **证据分级约定**：文中事实严格区分三类状态——**Confirmed**（已在 2026-12-20 当前仓库源码与配置中逐行核实）、**Inferred**（基于已核实源码推导的运行时影响）、**Open**（需评审拍板的产品/架构决策）。

---

## 执行摘要（Executive Summary）

- **结论先行**：Cognia 的 Hooks **底层执行内核已经很扎实**（共享内核 `@cognia/hooks-kernel`、10 份跨 Runner 一致性契约 JSON、35 事件能力表、PII 脱敏门禁、模型预算预留池、9 方言插件转换器均已落地），但系统仍持续暴露严重的跨 Agent 混乱、双重执行、安全逃逸与管理碎片化问题。**根因不在零散功能缺失，而在 5 个底层结构性错位**。
- **核心问题（已实锤）**：
  1. **宿主身份寄生**：将 Cognia 多 Agent 平台的 Hook 真相直接寄存在别家厂商的 `~/.claude/settings.json` 中，已在当前代码里造成 **Desktop 端 Fleet 自中毒与 `PermissionRequest` 20 秒长轮询自锁**、**默认 `enhanced` / `pure` Engine Mode 下 Cognia 扩展语义与 PII 门禁静默失效**、**外部 Claude Code 静默双重执行**、**Desktop 与 CLI 配置源分叉**。
  2. **执行平面倒挂（违背 ADR-0250）+ 四套拦截系统并存**：System A（2,372 行 Renderer 插件钩子）、System B（`settings.json` 35 事件引擎）、System C（Semantic Interceptors & Chat Middleware）与 System D（外部 Agent 原生钩子 + Fleet）叠加在同一次调用上；且 System A/C 与 `{ type: "plugin" }` 依赖 Sidecar 反向回调本地浏览器 Renderer（`claude_plugin_hook_response` 仍为 `target: "client"` / `Internal`），导致 Headless、远端配对 Host、移动端、CLI 下全线悬空。
  3. **外部 Agent 仅做外围旁路代理**：14 个外部协议的 `rewrite` 全为 0、`inject` 仅支持 `UserPromptSubmit`，与 Fleet 深入原生入口的架构背道而驰且互相踩踏。
  4. **缺少宿主中立 IR 与 Runtime Shim**：现有 `lib/plugin/convert/hook-dialects.ts` 仅锁在插件转换器里、以 Claude Schema 为中心且未接通 `hooks/tool-kinds.json`，更缺少脚本 stdin/stdout 协议转译 Shim。
  5. **实体归属与信任粒度落后**：Hooks 无法归属 Account / Character / Subagent / Skill / `AgentCapabilityGrantV1`，仍锁死在桌面单机全局文件；仅做目录路径信任而非内容哈希信任；且 TS `packages/hooks-kernel/src/http.ts` 裸调 `fetch()` 丢失了 Rust `webhook.rs` 已有的 SSRF / 禁重定向 / 1 MiB 响应体防护。
- **目标架构与收益**：建立 **Cognia Canonical Hook Store（唯一事实源）+ 宿主中立 IR + 多宿主双向投影同步（对标 `lib/mcp/agent-config-sync.ts`）+ 轻量 Runtime Contract Shim + Headless Host 统一执行管线**，配合 **内容哈希级信任与 Agent/Skill 局部作用域**。先通过 Phase 0 立即止血 5 个实锤高危缺陷，再分 Phase 1–3 平滑收敛。
- **需评审拍板**：见文末 `Q1–Q6`（Canonical 存储载体、`.cognia/config.json` 去留、Runtime Shim 形态、外部 Claude Code/Engine Mode 单一所有权策略、System A 收缩边界、内容哈希信任重审体验）。

---

## 一、现状资产全景盘点：Cognia 已经实现了什么（Confirmed）

在谈重构之前，必须先厘清当前已经完成且值得保留复用的高质量底座，避免重复造轮子：

| 子系统 / 模块                      | 当前已落地资产（Confirmed）                                                                                                                                                                                                                                                                                                                  | 权威源码路径                                                                                                                                                          |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **共享执行内核与双端对齐**         | TS 共享内核（Sidecar Claude SDK、AI SDK、CLI 共用）+ Rust 兼容执行器；由 **10 份 JSON 契约/一致性夹具**锁定行为（matcher、失败契约、runner 超时与进程组强杀、source 合并、稳定 Entry ID、plugin root 转义、工作区信任、tool-kinds、codex 事件、builtin lockstep）。                                                                          | `packages/hooks-kernel/src/*`<br>`crates/cognia-hooks/src/*`<br>`hooks/*.json`（10 份）                                                                               |
| **事件与处理器目录**               | **35 个生命周期事件**（对齐 `claude-agent-sdk@0.3.352`，已含 `Interrupt`、`PreSkillShellCommand`）、**6 种 Handler**（`command`、`http`(+旧`webhook`)、`mcp_tool`、`prompt`、`agent`、`plugin`）。AI SDK 接入 **9 个事件**；外部 Agent 14 协议接入 Host Bridge 10 事件。                                                                     | `lib/ai/agent/execution/hooks/event-catalog.ts`<br>`lib/ai/agent/execution/hooks/entry-point-effects.ts`<br>`protocol/agent-capabilities.json`                        |
| **6 层作用域合并与失败契约**       | `managed → user → project → local → plugin → builtin` 按事件叠加去重；OS 级 `managed-settings.json` / `managed-settings.d/*.json` 防可写提权；`policyClass` 由来源推导；支持 `failClosed: true`、`onFailure: "block"` 与 handler 级 `if` 权限条件（`Bash(git push*)`、`WebFetch(domain:...)`）；并行执行 + `deny > ask > allow` 确定性折叠。 | `packages/hooks-kernel/src/layers.ts`<br>`packages/hooks-kernel/src/matcher.ts`<br>`packages/hooks-kernel/src/run-groups.ts`<br>`crates/cognia-hooks/src/sources.rs`  |
| **跨 Agent 语义抽象**              | `hooks/tool-kinds.json` 定义 **9 类 ACP 工具语义**（`read`/`edit`/`delete`/`move`/`search`/`execute`/`think`/`fetch`/`other`）与 **54 个原生工具名映射**；支持 `HookGroup.toolKinds` 与 `HookGroup.agents`（9 种 `HookAgentKind` + `agent_ref`）。                                                                                           | `hooks/tool-kinds.json`<br>`packages/hooks-kernel/src/tool-kind.ts`<br>`lib/ai/agent/execution/hooks/types.ts`                                                        |
| **安全与成本边界**                 | 全链路出站与诊断 PII 脱敏（`gateHookPayload` / `piiSafeHookDecision`）；模型型 Hook 并发预留池（`hold-pool.ts`，默认 $0.25 + 回合 token 预算池）与深度 1 防递归；`mcp_tool` 直连 MCP 不经模型；字段级 CAS 原子写入（`patch_claude_settings`）；Desktop/CLI 共用 `~/.cognia/trusted-folders.json`。                                           | `packages/hooks-kernel/src/outbound.ts`<br>`sidecar/src/shared/hold-pool.ts`<br>`sidecar/src/hooks/native-executor.ts`<br>`crates/cognia-hooks/src/settings_patch.rs` |
| **内置保护型 Hooks**               | 精简为 **4 条 / 3 个脚本**（全部默认关闭）：`pii-safety-guard`（prompt + tool）、`tool-provenance-guard`、`command-auth-gate`（基于 `toolKinds: "execute"`）。                                                                                                                                                                               | `hooks/builtin-hooks.lockstep.json`<br>`hooks/builtin/*.mjs`                                                                                                          |
| **能力呈现与条目级审计**           | Settings 内 `HookEventReach`（按入口展示 `deny`/`ask`/`rewrite`/`inject`/`observe`）、`HookPreviewPanel`（有效条目 + 样例 JSON 静态仿真）、`HookCoverageNote`（明示 3 个未覆盖表面：`petProactive`/`radar`/`completionRail`）；每条 entry 生成 FNV-1a 稳定 ID `hk_...`，落 `plugin-hook` trace span。                                        | `components/settings/hooks/*`<br>`packages/hooks-kernel/src/entry-audit.ts`<br>`crates/cognia-hooks/src/audit.rs`                                                     |
| **隐藏在插件转换器内的方言转换器** | 支持 **9 种宿主方言双向转换**（`claude-code`、`codex`、`gemini-cli`、`cursor`、`factory-droid`、`qoder`、`codebuddy`、`auggie`、`openhands`），含 `groups`/`flat` 结构转换与 s/ms 超时换算。**目前仅用于插件包转换，未接入日常 Hook 管理与跨 Agent 同步**。                                                                                  | `lib/plugin/convert/hook-dialects.ts`<br>`lib/plugin/convert/platform-bundles.ts`                                                                                     |

---

## 二、五大底层根因深度拆解（Confirmed & Inferred）

### 根因一：宿主身份寄生——把多 Agent 平台真相寄存在 `~/.claude/settings.json`

Cognia 将所有内置/外部/桌面/CLI 生命周期 Hook 的持久化层直接绑定到 `~/.claude/settings.json`（及项目 `.claude/settings(.local).json`）。当 **独立终端 Claude Code、Cognia 内置 Claude SDK、Cognia AI SDK、Cognia 外部 Agent 桥、Cognia Fleet 监听转发器** 五方共用同一份文件时，产生 4 个无法靠打补丁根治的结构性冲突：

1. **【Confirmed · P0】Desktop 端 Fleet 自中毒与 `PermissionRequest` 20 秒自锁**
   - `lib/fleet/claude-code-hooks.ts:55–79` 将 13 个事件（含 `PermissionRequest` `mode: "wait"`、`timeout: 30`）写入 `~/.claude/settings.json`，指向 `~/.cognia/agent-monitor/claude-hook.sh`。
   - CLI 在 `cli/src/hooks/load-hooks.ts:194` 实现了 `withoutFleetHookGroups()` 主动剥离这些条目；但 **Desktop Rust（`crates/cognia-hooks/src/sources.rs`、`crates/cognia-hooks/src/lib.rs`）与 Sidecar 均未过滤 Fleet 组**。
   - 同时，`crates/cognia-fleet/src/install.rs:144–178` 生成的 `claude-hook.sh` 未检查任何防重入环境变量，直接 POST `{"agent":"claude-code", ...}` 到 `https://127.0.0.1:$PORT/api/fleet/hook`；`crates/cognia-fleet/src/registry.rs:676` 照单全收并注册为 `"claude-code"` 会话。
   - **Inferred 影响**：只要桌面用户开启 Fleet Claude Code 集成，桌面端运行的内置 Claude SDK、AI SDK、外部 Codex/Pi/OpenCode、Goal Judge、Squads 都会执行 `claude-hook.sh` 冒充 Claude Code 上报 Fleet；且外部 Agent 走 `gateExternalAgentPermission` → `fireAgentHook("PermissionRequest")` 时会触发 `claude-hook.sh PermissionRequest wait`，在 Cognia 自己的权限闸门里白等 Fleet 岛 20 秒直至超时！

2. **【Confirmed · P0】默认 `enhanced` / `pure` Engine Mode 导致 Cognia 扩展语义与安全门禁静默失效**
   - `packages/agent-contracts/src/engine-mode.ts:9` 定义 `DEFAULT_ENGINE_MODE = "enhanced"`；`lib/claude/engine-mode-options.ts:60–65` 在可信目录下为 `enhanced` 生成 `settingSources = ["project", "local"]`，为 `pure` 生成 `["user", "project", "local"]`。
   - `sidecar/src/runtimes/claude-agent-sdk/sdk-options.ts:567–581` 的 `hooksWithoutNativeLayers()` 会将上述层从 `sendOptions.hooks` 中**直接剔除**，交由 Claude Code CLI 进程自行读取执行。
   - **后果**：CLI 原生执行时**完全不认识** Cognia 扩展的 `HookGroup.agents`、`HookGroup.toolKinds`、`failClosed`、`type: "plugin"`，同时绕过 Cognia 的 `gateHookPayload` PII 脱敏、`personalEgressFenced`、运行中撤销信任（`workspaceTrust.check`）与 `hk_` 条目审计。

3. **【Confirmed · P1】外部 Claude Code 双重执行 & 外部 Codex 双法典并发分裂**
   - `packages/agent-claude-code/src/manifest.ts:35,127` 中，外部 `claude-code` 预设默认 `defaultStateIsolation: "shared"`（共用 `~/.claude/settings.json`），`nativeManagedSettings: true` 仅跳过启动拒签检查。
   - `lib/ai/agent/external/manager.ts`（`admitPrompt`、`gateExternalAgentPermission`、`observeExternalAgentEvent`）**并未为外部 Claude Code 跳过 Host Bridge**。于是 Claude Code 内部跑一遍 `~/.claude/settings.json` + `.claude/settings.json`，Cognia Rust `run_agent_hook` 再跑一遍完全相同的规则。
   - 外部 Codex 则是 Codex 进程自己跑 `~/.codex/hooks.json`，Cognia Rust 同时跑 `~/.claude/settings.json`，两套规则互不感知、无法统一查看或冲突检测。

4. **【Confirmed · P1】Desktop 与 CLI 配置文件源分叉**
   - CLI（`cli/src/hooks/load-hooks.ts:227–245`）读 `~/.cognia/config.json` + `<cwd>/.cognia/config.json` + `.claude/settings(.local).json`；Desktop Rust（`crates/cognia-hooks/src/sources.rs:927–953`）只读 `.claude/settings(.local).json`。用户在 CLI `/hooks` 按 `Ctrl+E` 编辑 `.cognia/config.json` 写的规则在桌面端完全静默不生效。

---

### 根因二：执行平面倒挂（违背 ADR-0250）+ 四套拦截系统并存

同一条 Agent 回合在当前架构中横跨 **4 套彼此独立的拦截机制**：

| 体系                                                  | 所在进程与核心文件                                                                                                                                            | 触发方式与覆盖范围                                                                           | 核心结构矛盾                                                                                          |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **System A**：插件进程内 Hooks                        | **Browser Renderer**<br>`lib/plugin/messaging/hooks-system.ts`（2,372 行，双单例 `PluginLifecycleHooks` + `PluginEventHooks`）                                | `dispatchUserPromptSubmit` / `dispatchPreToolUse` / `dispatchPostToolUse` 等                 | 与 System B 重叠事件但两套命名与权限；强绑本地桌面 UI 进程。                                          |
| **System B**：Settings 生命周期 Hooks                 | **Sidecar / Rust Host / CLI**<br>`packages/hooks-kernel` + `crates/cognia-hooks`                                                                              | 35 事件（Claude SDK）/ 9 事件（AI SDK）/ 10 事件（External Host Bridge）                     | 其中 `{ type: "plugin" }` 与 `onPreCompact` 仍需经 `plugin_hook_exec` 反向回调 Renderer。             |
| **System C**：Semantic Interceptors & Chat Middleware | **Sidecar ↔ Browser Renderer**<br>`sidecar/src/hooks/semantic-consumers.ts`<br>`lib/plugin/interceptors/`<br>`lib/plugin/messaging/chat-middleware/runner.ts` | `model.request.invoke`、`model.stream.transform`、`agent.turn.decide`、`tool.result.project` | 借道 `plugin_hook_exec`（`PLUGIN_HOOK_BROADCAST = "*"`）回调 Renderer；Headless / Remote 下无法路由。 |
| **System D**：外部 Agent 原生 Hooks & Fleet           | **各外部 Agent 进程**<br>`claude-hook.sh` / `codex-hook.sh` / `cognia-fleet.js`                                                                               | Claude Code / Codex / OpenCode V2 / Pi / Cursor / Gemini 原生机制                            | 与 System B 各自为战，甚至争夺 `~/.claude/settings.json`。                                            |

**最致命的架构倒挂（Confirmed）**：

- `lib/platform/host-feature-manifest.ts:691` 明确注释：`plugin_hook_exec` 未暴露给远端 Host，因为 `claude_plugin_hook_response` 仍是 `target: "client"`、`transports: &[CommandTransport::Internal]`（`crates/cognia-companion-contract/src/generated/known_commands.rs:282`）。
- 这意味着**执行内核（Sidecar/Host）要靠“桌面浏览器窗口在线且在本机”才能执行插件级 Hook 与语义拦截器**——直接违背 ADR-0250 的 Headless Kernel 原则。一旦进入 `cognia-server`、云端部署、配对远端 Host、移动端、关窗后台调度/Bot 或 CLI 模式，所有依赖 Renderer 的拦截点全部失效或退化。

---

### 根因三：外部 Agent 仅停留在“外围旁路代理”，与原生执行面脱节

- **Confirmed**：`protocol/agent-capabilities.json` 中全部 **14 个外部协议**仅靠 `agent-hooks.ts` 监听 RPC/ACP 事件：
  - `rewrite`：**14/14 全为空**（既不能改写工具入参，也不能脱敏/改写工具结果）；
  - `inject`：**14/14 仅限 `UserPromptSubmit`**（`SessionStart`/`PreToolUse`/`PostToolUse` 注入均无效，只能画一条 `observed` 聊天气泡）；
  - `PreToolUse` 阻断仅对 3 个 `forceable` 协议（Pi、OpenCode V2、OpenClaude）靠 `hookChecks` 强制全量弹窗再自动放行实现，额外引入 RPC 往返；其余 11 个协议在有受管策略时直接被 `managed_hook_unenforceable` 拒绝启动。
- **结构浪费**：Pi 已有握手的 Cognia extension（`packages/agent-pi`），OpenCode V2 已有服务端 JS plugin（`crates/cognia-fleet/src/opencode.rs`），Codex 原生有 14 事件 `hooks.json`——Cognia 已经进入这些原生扩展面做 Fleet 监听，却没有把用户的 Cognia Hooks 向下编译/桥接进去。

---

### 根因四：缺少宿主中立 IR 与 Runtime Shim，“通用转化”无法落地

`lib/plugin/convert/hook-dialects.ts` 目前有 4 个结构性瓶颈导致无法承担“通用转化”：

1. **以 Claude Schema 为中心而非中立 IR**：Codex 的 `PreModelRequest`/`PostModelRequest`、Gemini 的 `BeforeModel`/`AfterModel`/`BeforeToolSelection`/`sequential: true`、Cursor 的专用文件/Shell/MCP 钩子、Copilot 的 `bash`/`powershell` 入口都无法在中心模型表达，只能直接 hard-block。
2. **与 `hooks/tool-kinds.json` 割裂**：仓库已经维护了 9 类语义 + 54 个原生工具名映射，但 `hook-dialects.ts` 对非 Claude 宿主只要 matcher 不是 `*` 就一刀切阻断；导出时也未处理 `toolKinds`、`if`、`onFailure` 字段。
3. **宿主生态覆盖缺口**：`PLUGIN_ECOSYSTEMS` 有 16 个生态，`HOOK_DIALECTS` 仅覆盖 9 个，缺失 **GitHub Copilot CLI**（`platform-bundles.ts:238` 直接 hard-block）、**Windsurf Cascade**、**OpenCode V2**、**Pi** 等。
4. **只转配置壳、不转脚本契约**：不同宿主的 `stdin` 字段名（snake_case vs camelCase）、`stdout` 决策 JSON（Claude `hookSpecificOutput.permissionDecision` vs Cursor `permission` vs Gemini JSON）和环境变量各不相同。没有轻量 **Runtime Contract Shim**，单靠转换配置文件永远无法让一份用户脚本真正“写一次、到处跑”。

---

### 根因五：实体归属模型、信任粒度与安全边界持续漂移

1. **管理入口 7 处碎片化**：Settings → Hooks（写死 Claude capability）、Settings → Fleet（3 套独立监听写入器）、Settings → Agents → Codex 状态卡（只读 `refreshHooks`）、Extension Inventory（只读 5 宿主插件包）、CLI `/hooks`（多读 `.cognia/config.json`）、System A 插件代码（UI 看不到也选不到 `pluginId`/`hookId`）、移动端 `/me/hooks`（仅静态内置列表，因 `claude-settings.ts` 走 raw `invoke` 被 `settings-nav-config.ts:452` 硬锁 `profiles: ["desktop"]`）。
2. **对比自身 MCP / Skills 严重滞后**：MCP（`lib/mcp/agent-config-sync.ts`）与 Skills（`lib/skills/sync.ts`）均已是 **Cognia 唯一事实源 + 多 Agent 投影同步 + 漂移检测 + 双向导入**；而 Hooks 连 `lib/settings-import/adapters/codex.ts` 都不读 `~/.codex/hooks.json`，也不参与 `lib/account-sync/`。
3. **Agent / Skill / Run 粒度缺失**：Hooks 不归属 Character / Subagent / Skill / `AgentCapabilityGrantV1`（ADR-0198），反过来在全局文件里靠正则 `agents: "teammate|..."` 反查；`lib/agents/markdown-agents.ts:233` 明确丢弃 Claude Code 子 Agent frontmatter 的 `hooks:`，`lib/skills/` 亦不支持 `SKILL.md` 的 `hooks:`。
4. **目录级信任存在供应链漏洞**：`trusted-folders.json` 只信任文件夹路径。一旦仓库被信任，后续 `git pull` 或切分支修改 `.claude/settings.json` 或仓库内脚本内容会零确认直接执行（对比 Codex 按内容哈希审核、对比 Cognia 自己的 `workspaceApprovals.approvedConfigDigest`）。
5. **双实现漂移（Confirmed 代码缺陷）**：
   - **【P1 安全】TS 侧 HTTP Hook 缺失 SSRF / 禁重定向 / 响应体上限**：Rust `crates/cognia-hooks/src/webhook.rs:76–88` 使用 `send_pinned_public` + `PublicRedirects::None` + 1 MiB 上限；但 TS `packages/hooks-kernel/src/http.ts:47` 直接裸调 `fetch(url, init)`（已核查 `sidecar/src/platform/net/fetch-interceptor.ts` 仅做代理路由和 Anthropic 限流头采集，不做 SSRF/重定向/体上限防护）。且缺少 Claude Code 2026 的 `allowedHttpHookUrls` 与 `allowedEnvVars`（Token 被迫明文写进 `settings.json`）。
   - **【P2 脱节】`if` 与 `onFailure` 未接通 UI 与预览**：12-19 提交 `7824f28ad6` 已在内核和 Rust 落地 `handler.if` 与 `onFailure: "block"`，但 `HookHandlerForm` 无编辑控件，`crates/cognia-hooks/src/settings.rs:74–90` 的 `preview_settings` 未序列化 `if_condition`，导致 `HookPreviewPanel` 对带 `if` 的规则误报 `match`。
   - **【P2 漂移】`Interrupt` 映射滞后**：`event-catalog.ts` 已新增 `Interrupt`，但 `hooks/codex-hook-events.json`、`runtime-capabilities.ts`、`hook-dialects.ts` 仍将其标为 `cognia: null`。
   - **【P2 休眠】6 个高频上游字段未实现**：`DORMANT_HOOK_HANDLER_FIELDS` 仍含 `args`、`statusMessage`、`once`、`asyncRewake`、`shell`、`allowedEnvVars`；同时缺少单条 Hook 真实 Dry-Run 试跑、Hook 专属执行历史面板与开箱即用工作流模板。

---

## 三、与业内最佳实践全景对比（2025–2026）

| 维度                        | 业内标杆实践                                                                                                                              | Cognia 当前状态                                                                                                       | 差距判定                        |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| **跨 Agent 工具语义抽象**   | 各家绑定自有工具名（Claude `Bash` / Codex `shell` / Gemini `run_shell_command` / Cursor `Shell`）                                         | 已抽象 ACP 9 类 `toolKinds` + 54 工具映射，一套规则守所有 Agent Shell                                                 | **Cognia 领先**                 |
| **能力事实表与诚实降级**    | 多数工具无跨协议能力矩阵                                                                                                                  | 唯一真源 `protocol/agent-capabilities.json` + `HookEventReach` + 受管不可强制即拒启                                   | **Cognia 领先**                 |
| **出站 PII 与模型成本治理** | 少有系统内置深度 PII 审查与嵌套模型并发预算预留                                                                                           | 全链路 PII 脱敏 + `hold-pool` 并发预留 + 深度 1 防递归；**但 TS HTTP 缺 SSRF/重定向/体上限与 URL/Env 白名单**         | **内核领先，HTTP 治理落后**     |
| **信任与供应链安全**        | **Codex**：按每条 Hook **内容哈希**做 Review & Trust，脚本变更自动失效重审；**Claude Code**：OS Managed + MDM/HKLM                        | 仅目录路径级信任（`trusted-folders.json`）+ OS Managed（无内容哈希、无 MDM/HKLM）                                     | **落后于 Codex**                |
| **细粒度匹配与执行控制**    | **Claude Code**：`if`、`once`、`statusMessage`、`asyncRewake`、`allowedEnvVars`；**Gemini**：`sequential: true`；**Cursor**：`failClosed` | 已有 `if`、`failClosed`、`onFailure`、`async`；缺 `once`/`statusMessage`/`asyncRewake`/`sequential`；UI/预览漏接 `if` | **内核追平，UI 与进阶字段落后** |
| **模型调用级扩展点**        | **Gemini CLI**：`BeforeModel`/`AfterModel`/`BeforeToolSelection`；**Codex**：`PreModelRequest`/`PostModelRequest`                         | 仅有 `PreModelSwitch`/`PostModelSwitch`（切模型，非每次请求）                                                         | **落后于 Gemini / Codex**       |
| **局部作用域 Hooks**        | **Claude Code**：`.claude/agents/*.md` 与 `SKILL.md` frontmatter `hooks:`                                                                 | `markdown-agents.ts` 明确忽略 `hooks`；`SKILL.md` 不支持；Character/Grant 无 Hook 绑定                                | **落后于 Claude Code**          |
| **可观测与调试闭环**        | **Gemini CLI**：`/hooks panel` 看实时耗时与最近错误；**Claude Code**：`/hooks` 按来源分层展示                                             | 有 `hk_` 稳定 ID 与静态匹配仿真；缺真实 Dry-Run 试跑与 Settings 内最近执行面板                                        | **中上，缺调试闭环**            |
| **跨宿主统一管理与转化**    | 尚无行业统一标准，但 Cursor/Copilot/Droid 均已向 Claude 语义靠拢                                                                          | 寄生于 `~/.claude/settings.json`，导致自中毒与双跑；有 9 方言插件转换器但未做成“独立 IR + 多宿主投影 + Runtime Shim”  | **有底座但架构未贯通**          |

---

## 四、优化前后核心架构对比（Before vs After）

### 4.1 架构拓扑对比

#### 优化前（现状）：寄生存储 + 执行面倒挂 + 多头并发冲突

```mermaid
flowchart TB
    subgraph Storage["寄生真相层（多方抢写）"]
        CS["~/.claude/settings.json\n混塞 Cognia 专有字段 + Fleet 脚本"]
        CX["~/.codex/hooks.json\nCodex 独立规则 + Fleet 脚本"]
        CC["~/.cognia/config.json\n仅 CLI 读，Desktop 忽略"]
    end

    subgraph Runtime["四套割裂执行面 & 倒挂依赖"]
        UI["Desktop Browser Renderer\nSystem A (2372行) + System C 拦截器\n(Headless/Remote/Mobile 不可达!)"]
        SC["Sidecar\nClaude SDK (enhanced 剥离 project/local 回 CLI!)\n+ AI SDK + HTTP 裸 fetch (无 SSRF!)"]
        RS["Desktop Rust cognia-hooks\n未过滤 Fleet claude-hook.sh!"]
        EXT["外部 Claude Code / Codex\n原生跑一遍 + Rust 再跑一遍!"]
        FL["Fleet Ingress (/api/fleet/hook)\n收到 Cognia 自己触发的 claude-hook.sh\nPermissionRequest 自锁 20s!"]
    end

    CS --> RS
    CS --> SC
    CS --> EXT
    CC -.->|"Desktop 不读"| RS
    RS -->|"未剥离 Fleet"| FL
    SC <-->|"plugin_hook_exec 倒挂回调\n仅限本机 Desktop client"| UI
    RS -->|"Host Bridge 双跑"| EXT
    CX --> EXT
    CX --> FL
```

> **图 1 结论**：寄生 `~/.claude/settings.json` 与执行面反向依赖浏览器 Renderer，直接制造了 Fleet 自中毒、Engine Mode 策略逃逸、外部 Claude Code 双跑和 Headless/远端全线悬空四个结构性闭环缺陷。

#### 优化后（目标架构）：唯一事实源 + 中立 IR + 多宿主投影 + Headless 统一管线

```mermaid
flowchart TB
    subgraph SoT["Cognia Canonical Hook Store（唯一事实源）"]
        IR["Host-Neutral Canonical Hook IR\nManaged > Account/Host > Workspace(内容哈希) > Agent/Skill/Grant"]
    end

    subgraph Headless["Headless Host Execution Kernel（对齐 ADR-0250，全端一致）"]
        PIPE["单一有序管线：Guard -> Transform -> Observe\n统一 PII + HTTP SSRF/白名单 + 内容哈希信任 + hk_ 审计"]
        P_HOST["Host 内插件运行时\n(无 Renderer 反向依赖)"]
        PIPE --> P_HOST
    end

    subgraph Compiler["通用转换编译器 + 轻量 Runtime Shim"]
        DIAL["@cognia/hooks-dialects\n接入 tool-kinds.json 语义编译\n覆盖 Claude/Codex/Cursor/Gemini/Copilot/OpenCode/Pi"]
        SHIM["cognia hook-shim\n统一 stdin/stdout/env 协议转译\n内置防重入标记 COGNIA_HOOK_RUNNER"]
    end

    subgraph Targets["多宿主投影目标 & 导入源（对标 MCP Sync）"]
        T1["~/.claude/settings.json\n(纯净无污染 + 漂移检测)"]
        T2["~/.codex/hooks.json\n(原生映射含 Interrupt)"]
        T3[".cursor/hooks.json / .gemini / .github/hooks"]
        T4["OpenCode V2 Plugin / Pi Extension\n(原生深度接管 + Fleet 统一管理)"]
    end

    UI2["全端管理面：Desktop / CLI / Paired Web & Mobile\n(走 Host Transport Seam，只做配置与纯 UI 观察)"]

    UI2 <-->|"Host RPC"| SoT
    SoT --> PIPE
    SoT --> DIAL
    DIAL --> SHIM
    DIAL <-->|"双向投影 / 有损差异预览 / 反向导入"| T1
    DIAL <--> T2
    DIAL <--> T3
    DIAL <--> T4
    PIPE -->|"Single Execution Owner\n按会话隔离不双跑"| T1
```

> **图 2 结论**：将存储真相、语义转换、原生投影与 Headless 执行彻底解耦后，Cognia 在所有端与所有 Agent 上拥有唯一的策略所有权、可审计的转换边界与零倒挂依赖。

---

### 4.2 十二维度优化前后详细对比

| #   | 对比维度                                     | 优化前（当前现状）                                                                                                 | 优化后（目标架构）                                                                                                                                                                                     | 核心收益                                                                   |
| --- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| 1   | **配置真相源（SoT）**                        | 寄生在 `~/.claude/settings.json`，混写 Cognia 专有扩展字段；Desktop 与 CLI 读的文件集不一致                        | **Cognia Canonical Hook Store** 为唯一事实源；外部宿主文件退化为受管理的双向投影目标与导入源                                                                                                           | 消除厂商耦合、彻底解决 Desktop/CLI 分叉与专有字段污染                      |
| 2   | **Fleet 与用户 Hooks 关系**                  | Fleet 往 `~/.claude/settings.json` 塞 `claude-hook.sh`；Desktop Rust 未过滤，导致自身所有 Agent 自中毒并长轮询 20s | Fleet 转发器显式隔离并带防重入环境变量；Rust 与 CLI 共用过滤逻辑；外部原生扩展统一由编译器协调写入                                                                                                     | 彻底消灭幽灵 Fleet 会话与 20 秒权限卡顿                                    |
| 3   | **Single Execution Owner（防双跑与防逃逸）** | `enhanced`/`pure` 剥离给 CLI 导致 Cognia 语义/PII/审计失效；外部 Claude Code 共享文件静默跑两遍                    | 每个会话明确唯一执行归属：原生层由纯净投影承载，Cognia 专有规则（`agents`/`toolKinds`/`plugin`/PII）强制留在本机内核或通过隔离配置目录运行，绝不静默降级或双跑                                         | 安全边界在所有模式与所有外部 Agent 上 100% 一致                            |
| 4   | **拦截架构与 Headless 兼容性**               | 4 套系统（System A/B/C/D）叠罗汉；插件 Hook 与语义拦截器反向依赖本地 Browser Renderer，Headless/Remote/Mobile 失效 | 拦截/改写逻辑全部收敛入 **Headless Host Kernel 单一有序管线**（`Guard → Transform → Observe`）；Renderer System A 收缩为纯 UI 观察者                                                                   | 全面对齐 ADR-0250，Desktop/CLI/Headless/Mobile 行为完全一致                |
| 5   | **通用转化与中立 IR**                        | 仅藏在插件转换器中（9 方言、以 Claude Schema 为中心、未接 `tool-kinds.json`、缺 Copilot/OpenCode/Pi）              | 独立 `@cognia/hooks-dialects` + **宿主中立 IR**，接通 `tool-kinds.json` 语义编译，支持 12+ 宿主双向转换与有损差异预览                                                                                  | 真正实现“一套规则编译到多 Agent”，阻断率大幅下降                           |
| 6   | **跨宿主脚本运行时契约**                     | 只转 JSON 不转脚本契约，仅发 warning，脚本换 Agent 即因 stdin/stdout 字段不同而失效                                | 可选轻量 **Runtime Shim**（`cognia hook-shim --dialect <host>`）在边界完成 stdin/stdout/env 实时翻译                                                                                                   | 同一份用户 Hook 脚本无需改写即可跨 Claude/Codex/Cursor/Gemini/Copilot 运行 |
| 7   | **外部 Agent 控制深度**                      | 14 个外部协议全走外围旁路，`rewrite` 为 0、`inject` 仅限 Prompt                                                    | 保留外围 Host Bridge 兜底，同时对 Codex / OpenCode V2 / Pi / Claude Code 等具备原生扩展面的 Agent 支持深度编译接管                                                                                     | 释放 `PostToolUse` 改写、`PreCompact`、工具前强控制等原生能力              |
| 8   | **实体归属与作用域**                         | 全局单文件平铺，靠正则 `agents` 反查；Character / Subagent / Skill / `AgentCapabilityGrantV1` 均无一等绑定         | 清晰的 5 级归属树：`Managed → Host/Account → Workspace → Agent/Subagent/Skill → Run Grant`；原生解析 `.md` / `SKILL.md` 的 `hooks:` frontmatter                                                        | “不同用户 / 不同 Agent”管理彻底清晰，与权限系统同构                        |
| 9   | **信任与供应链安全**                         | 仅目录路径信任（`trusted-folders.json`），仓库内脚本被 `git pull` 篡改零告警直接执行                               | **目录信任 + Hook 配置/脚本 SHA-256 内容哈希审批**（对标 Codex，复用 `workspaceApprovals` 摘要模式），内容一变自动挂起待重审                                                                           | 彻底堵死仓库协作中的 Hook 供应链投毒                                       |
| 10  | **HTTP Hook 安全治理**                       | Rust 有 SSRF/禁重定向/1 MiB 限制，TS `http.ts` 裸调 `fetch()` 全缺失；无 URL/Env 白名单，密钥明文落盘              | TS 与 Rust 双端对齐 SSRF 阻断、`redirect: "error"`、1 MiB 响应体上限；落地 `allowedHttpHookUrls` 与 `allowedEnvVars` 环境变量插值                                                                      | 消灭内网 SSRF、响应体 OOM 与配置文件明文密钥泄露                           |
| 11  | **跨端管理与账号同步**                       | `claude-settings` 锁死桌面 `invoke`，移动端只能看静态内置清单；`account-sync` 不同步 Hook                          | 迁移至 **Host Transport Seam**，配对 Web/Mobile 可直接管理远端 Execution Host Hooks；支持用户级非敏感策略选择性云同步（带本机确认门）                                                                  | 多设备协作不再断层                                                         |
| 12  | **日常开发与调试体验**                       | 7 处分散入口；`if`/`onFailure` 缺 UI 且预览误报；缺真实 Dry-Run 与执行历史；`Interrupt` 漂移；6 字段休眠           | Settings → Hooks 统一工作台（宿主视图切换 + 投影漂移条 + System A 插件列表 + `if`/`onFailure` 编辑 + 单条真实 Dry-Run + 最近执行审计面板 + 常用工作流模板）；补齐 `once`/`statusMessage`/`asyncRewake` | 从“黑盒盲配”变成“所见即所得、可验证可回溯”                                 |

---

### 4.3 典型场景走查：优化前 vs 优化后

1. **场景 A：用户开启了 Fleet 监控，同时在桌面端使用外部 Codex 和内置 AI SDK 写代码**
   - **优化前**：Desktop Rust 读 `~/.claude/settings.json` 时把 Fleet 的 `claude-hook.sh` 也带了进去 → AI SDK 和外部 Codex 每次工具/权限事件都执行 `claude-hook.sh` → Fleet 里冒出虚假的 `"claude-code"` 会话 → 外部 Codex 弹权限时卡在 `PermissionRequest` 等 Fleet 20 秒超时。
   - **优化后**：Fleet 转发器与用户策略隔离，且 `claude-hook.sh` 检测到 `COGNIA_HOOK_RUNNER=1` 立即 `exit 0`；外部 Codex 只走统一编译后的策略或明确归属的桥接，零串扰、零 20 秒卡顿。
2. **场景 B：团队制定一条“禁止 `git push --force` 并拦截敏感凭据”的 Hook，希望同时覆盖 Cognia 内置、Claude Code、Codex、Cursor 和 Gemini CLI**
   - **优化前**：在 Cognia 配在 `~/.claude/settings.json`，切到 `enhanced` 模式时 `toolKinds: "execute"` 被 Claude Code CLI 静默忽略；用户在终端开 Codex / Cursor / Gemini CLI 时完全不生效，想导出却被 `hook-dialects.ts` 因非通配 matcher 直接 block。
   - **优化后**：在 Canonical Store 写一条语义规则（`toolKinds: "execute"` + `if: "Bash(git push*)"` 或命令参数守卫）→ 编译器基于 `hooks/tool-kinds.json` 自动投影：Claude Code 产出 `Bash` 规则、Codex 产出 `shell|local_shell`、Cursor 产出 `beforeShellExecution` + Runtime Shim、Gemini 产出 `run_shell_command` + Runtime Shim；漂移横幅实时追踪各宿主文件是否同步。
3. **场景 C：Headless `cognia-server` 上跑自动化 Bot / 手机配对远端桌面执行任务**
   - **优化前**：手机端打不开 Hooks 设置只能看静态列表；远端跑 Turn 时凡是触发 `{ type: "plugin" }` 或 `agent.turn.decide` 语义拦截器，因无本地 Desktop Renderer 应答 `claude_plugin_hook_response`，全部超时失效。
   - **优化后**：手机端通过 Host Transport 直接管理远端 Host 的 Hooks；所有拦截器与插件钩子在 Headless Host Kernel 内闭环执行，无桌面窗口照样严格生效。

---

## 五、关键技术设计契约与方案选型（Alternatives & Rationale）

### 5.1 Canonical Hook IR 核心模型设计

中立 IR 从 Claude 格式解耦，覆盖业内主流语义超集，采用显式版本号 `schemaVersion: 1`：

```ts
export interface CanonicalHookRule {
  id: string // 稳定 UUID，不再仅依赖位置
  name?: string
  enabled: boolean
  scope:
    | { kind: "managed"; origin: string }
    | { kind: "account" }
    | { kind: "host" }
    | { kind: "workspace"; root: string; contentDigest: string }
    | { kind: "agent"; agentId: string }
    | { kind: "skill"; skillId: string }
  // 超集事件：含既有 35 事件 + 规划扩展 ModelRequestBefore / ModelRequestAfter / ToolSelectionBefore
  event: CanonicalHookEvent
  match: {
    toolKinds?: HookToolKind[] // 一等语义（hooks/tool-kinds.json）
    toolNames?: string[] // 原生工具名精确/正则
    if?: string // 权限规则语法，如 "Bash(git push*)"
    agentKinds?: HookAgentKind[]
    agentRefs?: string[]
  }
  execution: {
    order: "parallel" | "sequential" // 兼容 Gemini sequential
    once?: boolean // 每会话仅执行一次
    async?: boolean
    asyncRewake?: boolean
    timeoutSec?: number
    statusMessage?: string
    failurePolicy: "fail-open" | "fail-closed" // managed 强制 fail-closed
  }
  handler:
    | { type: "command"; command: string; shell?: "bash" | "powershell"; useShim?: boolean }
    | { type: "http"; url: string; headers?: Record<string, string>; allowedEnvVars?: string[] }
    | { type: "mcp_tool"; server: string; tool: string; input?: Record<string, unknown> }
    | { type: "prompt"; prompt: string; model?: string }
    | { type: "agent"; prompt: string; model?: string; allowedTools?: string[] }
    | { type: "host_plugin"; pluginId: string; hookId: string }
  // 多宿主投影开关（对标 MCP Server 的 appsEnabled）
  projections?: Partial<Record<HookTargetHostId, boolean>>
}
```

### 5.2 架构关键选型对比（Why this / Why not alternatives）

| 决策点                                | 备选方案 A（不推荐）                                                         | 推荐方案 B                                                                                          | 选择理由与权衡                                                                                                                                                       |
| ------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **真相源存储**                        | 继续把 `~/.claude/settings.json` 当主存储，给 Cognia 扩展加前缀/注释逃避冲突 | **独立 Canonical Store（Host 持久化 + 可选 Account Sync）+ 双向投影到各宿主文件**                   | 方案 A 永远无法根治 Engine Mode 逃逸、Fleet 冲突、多宿主投影与移动端管理；方案 B 复用仓库已验证成熟的 MCP Sync（`lib/mcp/agent-config-sync.ts`）心智与漂移检测模式。 |
| **跨宿主脚本兼容**                    | 要求用户按不同 Agent 手写多份脚本，转换器仅发 warning                        | **配置编译 + 可选轻量 Runtime Shim（`cognia hook-shim`）**                                          | 仅转配置无法解决 stdin/stdout 契约差异；Shim 默认按需启用（当目标宿主 `claudeContract === false` 且用户勾选跨宿主投影时包裹命令），对原生兼容宿主零额外开销。        |
| **System A（Renderer 插件钩子）处理** | 一次性推倒删除 System A，强迫所有插件重写                                    | **分界收敛：拦截/安全/工具/模型类钩子迁入 Host Kernel 管线；UI/面板/宠物/通知类保留为纯观测订阅**   | 避免破坏现有大量纯 UI 插件生态，同时立刻切断 `Sidecar → Renderer` 的倒挂硬依赖，符合 ADR-0250。                                                                      |
| **项目级 Hook 信任模型**              | 维持仅目录路径级 `trusted-folders.json`                                      | **目录信任（准入门）+ 规则与本地脚本 SHA-256 摘要（执行门）**                                       | 仅靠目录信任无法防御 `git pull`/PR 夹带 Hook 篡改；复用现有 `workspaceApprovals` 摘要审批体验，仅在内容变化时弹一次增量审核，兼顾安全与不扰民。                      |
| **TS / Rust 双执行器治理**            | 把 Rust `cognia-hooks` 全部删掉改调 Node                                     | **保留双执行器但共享同一份 Security/Contract Conformance Suite（新增 HTTP 安全与 Fleet 过滤夹具）** | Rust 侧承担无 Node 依赖的宿主机同步命令、Worktree 与桌面轻量路径；通过补齐 Conformance 夹具锁死两端 SSRF、过滤与预览行为，避免推倒重来的风险。                       |

---

## 六、分阶段实施路线与验收门禁

为避免一次性大爆炸重构，拆为 **4 个可独立验收、可随时回滚的阶段**：

| 阶段                                                     | 核心交付范围                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 退出验收标准（Verification）                                                                                                                                                                                                                                                                                                                   | 回滚边界                                                                                                  |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **Phase 0：紧急止血**<br>（优先，独立小 PR 逐个落地）    | 1. Desktop Rust `crates/cognia-hooks/src/sources.rs` 补齐 `withoutFleetHookGroups` + `claude-hook.sh` 增加 `COGNIA_HOOK_RUNNER` 防重入。<br>2. 修复外部 `claude-code` 双重执行（明确隔离或跳过重复层）与 `hooksWithoutNativeLayers` 对含 Cognia 扩展字段/PII 敏感组的保护策略。<br>3. `packages/hooks-kernel/src/http.ts` 补齐 SSRF（私网/回环拦截）、`redirect: "error"`、1 MiB body 上限及 `allowedHttpHookUrls` / `allowedEnvVars`。<br>4. 对齐 Desktop/CLI `.cognia/config.json` 策略；在 `HookHandlerForm` 和 `preview_settings`/`HookPreviewPanel` 接通 `if` 与 `onFailure`；修复 `Interrupt` 在 `codex-hook-events.json` / `hook-dialects.ts` / `runtime-capabilities.ts` 的映射。 | - Rust + Jest 回归测试覆盖 Fleet 过滤、`claude-hook.sh` 防重入、外部 Claude Code 触发计数 = 1、TS HTTP 命中 `127.0.0.1`/302/超 1 MiB 全部阻断。<br>- `HookPreviewPanel` 对 `if: "Bash(git push*)"` 样例精准区分 match/unmatched。<br>- `pnpm test`、`pnpm sidecar:test`、`cargo test -p cognia-hooks -p cognia-fleet`、`pnpm typecheck` 全绿。 | 每个子项独立提交，互不依赖，单 commit 可直接回退，无数据 schema 变更。                                    |
| **Phase 1：通用转化升级与 Canonical Store + 多宿主投影** | 1. 抽离 `@cognia/hooks-dialects`（接入 `hooks/tool-kinds.json` 语义翻译、补齐 Copilot CLI / Windsurf 等方言、支持 `toolKinds`/`if`/`onFailure` 降级规则与有损报告）。<br>2. 实现轻量 `cognia hook-shim` 协议转译器（Claude ↔ Cursor / Gemini / Copilot）。<br>3. 落地 **Canonical Hook Store + Hook Sync Coordinator**（对标 `lib/mcp/agent-config-sync.ts`）：支持投影写入 Claude / Codex / Cursor / Gemini / Copilot，带漂移检测与反向导入（补齐 `settings-import` 读取 `~/.codex/hooks.json`、Cursor、Gemini）。<br>4. 迁移 `claude-settings` / Hook Store 读写到 **Host Transport Seam**，解开移动端与配对 Web 管理限制；收敛 Settings → Hooks 为统一多宿主管理工作台。               | - 双向往返 + 语义工具编译单测覆盖全部方言；Shim 在隔离夹具下实测 Cursor/Gemini/Copilot stdin/stdout 正确转换。<br>- 投影写入不破坏目标文件内第三方 Foreign Hooks（原子写 + 冲突保护 + 漂移横幅）。<br>- 配对 Web/Mobile 端可读写 Execution Host Hooks；i18n (`en`/`zh-CN`) + `pnpm lint:i18n` + `pnpm lint:static-export` 全绿。               | 通过独立存储文件与显式开关启用投影；关闭投影后原有 `~/.claude/settings.json` 读写路径保持可用。           |
| **Phase 2：Headless Kernel 管线统一（对齐 ADR-0250）**   | 1. 将所有影响执行的插件钩子与 Semantic Interceptors 收敛至 Host/Sidecar 统一有序管线（`Guard → Transform → Observe`），解耦本地 Renderer 反向依赖。<br>2. 对 OpenCode V2（server plugin）与 Pi（Cognia extension）打通原生深度桥接，把用户策略与 Fleet 统一编译注入。<br>3. 补齐 `once`、`statusMessage`、`asyncRewake` 与 `sequential` 执行控制；在 Settings → Hooks 内落地**单条 Hook 真实 Dry-Run 试跑**与**最近执行审计面板**。                                                                                                                                                                                                                                                       | - Headless `cognia-server` 无桌面窗口环境下，插件 Hook 与语义拦截器端到端测试通过。<br>- OpenCode V2 / Pi 实机夹具验证 `PostToolUse` 改写与 `PreToolUse` 原生拦截生效。<br>- 审计面板可按 `hk_` ID 回溯每次触发的完整阶段、耗时、来源与真实效果。                                                                                              | 按入口逐步切换，保留原观测事件兼容直至全部内置/一等插件迁移完成。                                         |
| **Phase 3：内容哈希信任、局部作用域与生态模板**          | 1. 引入项目 Hook 配置及引用脚本的 **SHA-256 内容哈希审批**（扩展 `workspaceApprovals`），文件内容变更自动挂起待审核。<br>2. 支持 Character / Subagent（`.cognia/agents/*.md` & `.claude/agents/*.md`）/ `SKILL.md` 的 `hooks:` frontmatter，以及 `AgentCapabilityGrantV1` 的 per-run Hook 策略声明。<br>3. 视业务需要扩展模型调用级事件（`PreModelRequest` / `PostModelRequest` / `BeforeToolSelection`）与高频工作流模板库（改后自动 lint/typecheck、Stop 前测试门禁、压缩交接、失败通知）。                                                                                                                                                                                             | - 对抗性测试覆盖：已信任仓库内 `git checkout` 篡改 hook 脚本即被阻断待重审；软链逃逸拒绝。<br>- 子 Agent / Skill 作用域 Hook 仅在其激活期间生效，退出即卸载。<br>- `pnpm audit:modules`、`pnpm audit:rust-architecture`、`pnpm audit:sidecar-architecture`、`pnpm audit:colocated-tests` 全绿。                                                | 内容哈希审批提供显式迁移提示；frontmatter `hooks:` 增量启用，不影响既有无 hooks 字段的 Agent/Skill 文件。 |

---

## 七、明确的非目标（Non-Goals）

- **不实现企业级 MDM / Windows HKLM / 组织服务端动态下发策略**（沿用 ADR-0040 D01 边界，保持本地 OS `managed-settings.json`）。
- **不试图无损转换任意黑盒二进制/复杂脚本的内部业务语义**（通用转化覆盖配置结构、事件、语义工具名与标准 stdin/stdout/env 协议契约；超出部分必须显式报告 blocking 或 degraded，绝不静默伪造成功）。
- **不在第一阶段删除 System A 的纯 UI 插件事件**（仅剥离其对执行安全面的阻断/改写耦合）。
- **不把未验证可阻断的外部协议包装成“强阻断”**（继续严守 `protocol/agent-capabilities.json` 的诚实能力声明）。

---

## 八、待团队拍板决策（Open Decisions）

| ID     | 决策议题                                                                  | 备选方案                                                                                                                                                                                                         | 推荐选项与理由                                                                                                                                                                                                                      |
| ------ | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Q1** | Canonical Hook Store 持久化载体选型                                       | A. Host 本地 JSON 文件（`~/.cognia/hooks.json`，与 CLI/Headless 天然共享，另加 Account Sync 投影）<br>B. Dexie 数据库为主存储，下发同步到 Host                                                                   | **推荐 A**。Hooks 是 Host 执行边界（含离线 CLI 与 Headless Server），与 `~/.cognia/trusted-folders.json` 一样归 Host 文件所有，配对端通过 Host Transport 读写，避免再重演当年“Dexie ↔ Rust 镜像异步漂移”的老坑（见 ADR-0040 D07）。 |
| **Q2** | `.cognia/config.json` 中的 `hooks` 键去留                                 | A. Phase 0 立即让 Desktop Rust 也读取 `.cognia/config.json`<br>B. Phase 1 切到 `~/.cognia/hooks.json` 后统一废弃两端的 `config.json.hooks`（CLI 仅迁移提示）                                                     | **推荐 A → B 过渡**：Phase 0 先补齐 Desktop 读取或 CLI 警告以消灭静默分叉，Phase 1 统一收敛到 `~/.cognia/hooks.json`。                                                                                                              |
| **Q3** | `enhanced` / `pure` Engine Mode 下遇到 Cognia 专有字段或 PII 门禁时的行为 | A. 凡含 Cognia 扩展字段（`agents`/`toolKinds`/`failClosed`/`plugin`）或出站 `http` 的组，强制由 Cognia Sidecar 执行而非剥离给 CLI<br>B. `pure` 模式完全遵循原生 Claude Code，直接忽略 Cognia 扩展并在 UI 明示    | **推荐 A（用于 `enhanced` 默认模式）+ B（用于显式选择 `pure` 纯净模式）**。默认模式绝不能静默丢失安全与 PII 承诺。                                                                                                                  |
| **Q4** | 外部 `claude-code` 预设双跑消解方式                                       | A. 为外部 `claude-code` 的 `user`/`project`/`local` 层跳过 Host Bridge，只保留 Host 侧 `plugin`/`builtin`（或由隔离 `CLAUDE_CONFIG_DIR` 托管）<br>B. 强制所有外部 `claude-code` 会话启用独立 `CLAUDE_CONFIG_DIR` | **推荐 A（保留 `defaultStateIsolation: "shared"` 用户登录态，同时在 Host Bridge 侧精准跳过已由外部 Claude Code 原生执行的层，避免双跑且不破坏登录态）**。                                                                           |
| **Q5** | Runtime Shim 的交付形态                                                   | A. 复用已随安装包/CLI 分发的 `cognia` 二进制子命令 `cognia hook-shim --dialect <host>`<br>B. 为每个投影目标生成独立 `.mjs` 脚本                                                                                  | **推荐 A（CLI/Desktop 安装包内置子命令）+ 无二进制环境回退生成独立自包含 `.mjs`**，兼顾零维护升级与脱离 Cognia 独立运行能力。                                                                                                       |
| **Q6** | 项目 Hook 内容哈希审批的交互粒度                                          | A. 按整个项目 Hook 清单 + 所有本地引用脚本的组合摘要统一审一次<br>B. 按每条 Hook 逐条独立审核（类 Codex）                                                                                                        | **推荐 A 为默认视图（降低首次打开项目的弹窗疲劳），详情展开支持逐条拒绝/放行（兼顾 B 的精细度）**。                                                                                                                                 |

---

## 九、评审记录与待办（Review & TODOs）

### 评审记录

| 评审维度                                         | 评审角色                 | 状态    | 备注                                       |
| ------------------------------------------------ | ------------------------ | ------- | ------------------------------------------ |
| 执行内核与安全边界（SSRF / Fleet / 双跑 / 信任） | Runtime / Security Owner | Pending | 需确认 Q3、Q4 及 Phase 0 修复优先级        |
| Canonical IR、方言转换与多宿主投影               | Agent Ecosystem Owner    | Pending | 需确认 Q1、Q5 与 MCP Sync 复用边界         |
| Headless 收敛与多端 Transport                    | Platform / Kernel Owner  | Pending | 需确认 ADR-0250 对齐与 System A 迁移窗口   |
| 设置页统一工作台与移动端体验                     | Frontend / UX Owner      | Pending | 需确认 Settings → Hooks 信息架构与 Q6 交互 |

### 跟进 TODO

| 编号 | 事项                                                                                                | 负责角色                         | 目标日期（ISO） |
| ---- | --------------------------------------------------------------------------------------------------- | -------------------------------- | --------------- |
| T1   | 拍板 Q1–Q6 并回写 ADR-0040 修订（或新立 ADR）                                                       | Architecture Owner               | 2026-12-23      |
| T2   | 交付 Phase 0（Fleet 过滤、外部 Claude Code 去重、TS HTTP SSRF、`if`/预览/`Interrupt` 对齐）         | Runtime / Security Owner         | 2026-12-27      |
| T3   | 交付 Phase 1（`@cognia/hooks-dialects` + Runtime Shim + Canonical Store 投影同步 + Host Transport） | Agent Ecosystem & Frontend Owner | 2027-01-10      |
| T4   | 交付 Phase 2（Headless 管线统一 + OpenCode V2/Pi 原生桥接 + Dry-Run 与审计面板）                    | Platform / Kernel Owner          | 2027-01-24      |
| T5   | 交付 Phase 3（内容哈希信任 + Agent/Skill frontmatter `hooks:` + 模板库）                            | Security & Ecosystem Owner       | 2027-02-07      |

---

## 十、源码证据索引（Sources）

- **共享内核与 HTTP 安全差异**：`packages/hooks-kernel/src/http.ts`、`packages/hooks-kernel/src/layers.ts`、`packages/hooks-kernel/src/matcher.ts`、`packages/hooks-kernel/src/run-groups.ts`、`sidecar/src/platform/net/fetch-interceptor.ts`、`crates/cognia-hooks/src/webhook.rs`
- **Fleet 自中毒与防重入缺失**：`lib/fleet/claude-code-hooks.ts`、`crates/cognia-fleet/src/install.rs`、`crates/cognia-fleet/src/routes.rs`、`crates/cognia-fleet/src/registry.rs`、`cli/src/hooks/load-hooks.ts`、`crates/cognia-hooks/src/sources.rs`
- **Engine Mode 剥离与外部 Claude Code 双跑**：`packages/agent-contracts/src/engine-mode.ts`、`lib/claude/engine-mode-options.ts`、`sidecar/src/runtimes/claude-agent-sdk/sdk-options.ts`、`sidecar/src/runtimes/claude-agent-sdk/options.ts`、`packages/agent-claude-code/src/manifest.ts`、`lib/ai/agent/external/manager.ts`、`lib/ai/agent/external/agent-hooks.ts`
- **执行面倒挂与 4 套系统**：`lib/plugin/messaging/hooks-system.ts`、`lib/plugin/messaging/agent-hook-ipc.ts`、`sidecar/src/hooks/semantic-consumers.ts`、`lib/platform/host-feature-manifest.ts`、`crates/cognia-companion-contract/src/generated/known_commands.rs`
- **通用转化、能力表与同步对标**：`lib/plugin/convert/hook-dialects.ts`、`lib/plugin/convert/platform-bundles.ts`、`lib/plugin/convert/delivery.ts`、`hooks/tool-kinds.json`、`hooks/codex-hook-events.json`、`protocol/agent-capabilities.json`、`lib/mcp/agent-config-sync.ts`、`lib/skills/sync.ts`、`lib/settings-import/adapters/codex.ts`
- **UI、预览、跨端与 Agent 作用域**：`components/settings/hooks/hooks-section.tsx`、`components/settings/hooks/hook-handler-form.tsx`、`components/settings/hooks/hook-preview.tsx`、`crates/cognia-hooks/src/settings.rs`、`components/settings/settings-nav-config.ts`、`app/(app)/me/hooks/page.tsx`、`lib/agents/markdown-agents.ts`
