# 内置 Agent（`ai-sdk`）极简模式技术方案（ADR-0268 P4 扩展）

| 字段                | 值                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **状态**            | P4a、P4b 已在本地实现，P4c 真实回放待授权。[验证记录](../evidence/2026-12-13-ai-sdk-minimal-mode-replay.md)列出 G1 测量范围与未验收项                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **日期**            | 2026-12-13                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **分支 / 基线**     | `dev` @ `28dc2fdb9b`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **涉及层级**        | `packages/agent-contracts`、`packages/plugin-contract`、`lib/claude`、`lib/prompts`、`lib/agent`、`lib/usage`、`sidecar/`、`components/`、`i18n/`、`cli/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **关联决策 / 计划** | [ADR-0268](../content/docs/zh/adr/0268-daily-coding-drives-official-harnesses-through-one-converged-loop.md)（P1–P3 已落地，P4 验证中）、[2026-12-06-coding-daily-driver.md](./2026-12-06-coding-daily-driver.md)、[ADR-0117](../content/docs/zh/adr/0117-composed-agent-modes-and-creator.md)、[ADR-0198](../content/docs/zh/adr/0198-a-runs-capabilities-are-granted-not-patched.md)、[ADR-0236](../content/docs/zh/adr/0236-built-in-prompts-are-owned-slots-behind-one-prompt-center.md)、[ADR-0243](../content/docs/zh/adr/0243-a-run-acts-for-someone-and-says-who.md)、[ADR-0267](../content/docs/zh/adr/0267-file-work-happens-beside-the-conversation-and-each-capability-has-one-home.md) |
| **参考外部研究**    | Microsoft Research _Freehand: The Bitter Lesson Comes to Agent Harnesses_（`arXiv:2612.02442v2`，`microsoft/FreeHand` `v0.1.5`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **提案深度**        | Heavy（跨 4 层、涉及公开合约 `plugin-contract` 批次 K2、侧车 wire 协议、多级沙箱边界与安全模型）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **证据状态**        | 代码事实均于 2026-12-13 在当前工作树核实（标注 `Confirmed`）；性能与成本收益预期标为 `Hypothesis`，由 `scripts/bench/coding-replay` 实测裁决                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **安全 / 隐私影响** | **中（边界不变，执行面收敛）**：完整保留沙箱（4 档 `SandboxShellTier`）、Workspace Confinement、Workspace Trust、Permission Lattice、PII 出站闸门（`hasNoLeakingPii`）与 `RunBudgetGuard`；不开放磁盘会话文件直写                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

---

## 执行摘要（Executive Summary）

- **做什么**：在现有 `EngineMode` 槽位（`ChatSession.engineMode`）上为内置自研引擎 `ai-sdk` 新增 **`minimal`（极简）模式**，并入 **ADR-0268 P4（含同一 authoring-kit 批次 K2）** 交付。极简模式把 `ai-sdk` 从"重提示词 + 多工具规则引导 + 黑盒阈值压缩"收敛为 **"极简常驻核（含沙箱透明映射）+ 其余内置工具/MCP 零前缀延迟发现 + 三根模型自控杠杆"**。
- **为什么现在做**：
  1. 微软 Freehand 论文（191 轮跨 5 基准评测 + 消融实验）给出强实证：对前沿推理模型，冗长工作流提示词、20+ 细碎工具锚定、运行时说教提醒与写死超时会显著压低得分（−2.5~5.1 pp）并推高 45%–67% 成本；而在弱模型上传统预设仍是有效拐杖。
  2. Cognia 现有的 `engineMode: "pure"`（ADR-0268 §2）仅作用于 Claude Code / Codex 官方引擎，效果是"去掉 Cognia 叠层、还原官方 CLI"——但官方 CLI 本身仍带 8.5K–15.1K 静态前缀和 20+ 工具；`ai-sdk` 目前没有任何精简运行档位。
  3. ADR-0268 P0–P3 刚完成，**P4（自研 loop 瘦身）与契约批次 K2 尚未落地**，此时将极简模式合并规划进 P4，可做到 **0 次额外 Dexie 迁移、0 次额外 authoring-kit 发版**。
- **核心架构判断（回答"内置工具与沙箱怎么处理"）**：Cognia 不能照搬 Freehand 论文的"无沙箱裸奔单 `bash`"，否则会破坏 `container`/`microvm`/`cua-desktop`/`scratchWorkspace` 沙箱替换、`plan` 档与未信任工作区（`workspaceRestricted`）的只读生存能力、`file-checkpoint` 文件回滚及多模态看图。本方案采用 **「L1 极简常驻核 + 沙箱自动替换 + L2 全量内置工具/MCP 零前缀延迟发现 + L3 剥离提示词/上下文叠层」**，同时让 `bash` / `sandbox_bash` 获得完整脚本自由（绝不写"优先用专用工具禁 bash"的规则）。
- **三根首批自控杠杆**：
  1. **Per-Step 无说教资源 Meter**（每步重建请求尾部，避免历史累积）；
  2. **放宽 `bash` 模型自定超时**（默认 10 分钟 → 极简模式 60 分钟，可配至 24 小时，受 `RunBudgetGuard.deadlineAt` 硬上限兜底）；
  3. **受控的模型自主上下文投影裁剪（`prune_context`）**（只改发往 LLM 的 Model Projection，永不篡改 Dexie/UI/审计原文，支持 provider 400/422 自动回滚至 `lastGoodOverlay`，保留现有 `hybrid` 压缩作为最后一道溢出兜底）。
- **已拍板决策**：全部 8 项设计细节（`Q1–Q8`）已于 2026-12-13 逐项确认，详见文末 §12 决策定稿表。

---

## 2026-12-13 实施说明

以下背景与对照数据保留设计时基线。当前实现中，桌面「引擎与安装」的 AI SDK 设置卡管理默认档位、暂停、计量和前台命令超时。内置 AI SDK 的直接会话可在输入框「更多」选择标准或极简。CLI 可使用 `--engine ai-sdk --engine-mode minimal`。配对端通过 Host 协商会话模式，Host 持有全局策略。独立 Web 与无可用 Host 的客户端明确显示限制。接力前检查目标设备能力。

极简的静态前缀在受控环境为 1,657 tokens。保留当前仓库的受信任指令后为 7,045 tokens，G1 的绝对上限无法普遍保证。G5 和工具选择准确率仍需真实回放。详见[离线验证与回放协议](../evidence/2026-12-13-ai-sdk-minimal-mode-replay.md)。

## 1. 背景、目标与非目标

### 1.1 SCQA 问题界定

- **Situation（现状，`Confirmed`）**：
  - Cognia 内置两条 sidecar 引擎轨：`claude-agent-sdk` 和 `ai-sdk`（`lib/ai/agent/runtime-catalog/types.ts`）。
  - ADR-0268 P1 已为官方引擎（Claude Code、Codex）落地 `EngineMode = "enhanced" | "pure"`（`packages/agent-contracts/src/engine-mode.ts`），并在 `ChatSession.engineMode` 上持久化与跨设备同步（`lib/account-sync/data/tables.ts:174`、`lib/sync/host-state-store.ts:2021`）。
  - `ai-sdk` 当前在 `lib/settings/builtin-tools-data.json` 挂有 **12 个分类、81 个内置工具**；`sidecar/src/policy/tool-search.ts` 中 `resolveToolSearchMode` 默认为 `"off"`；`lib/claude/build-options.ts` 叠入角色、persona、harness、workspace 指令、4 个上下文槽位（`project-goal`/`memory`/`continuity`/`retrieval`）、模式段、技能段、A2UI 段与 `COMPACT_HANDOFF_PROMPT`。
  - `sidecar/src/tools/builtin/core-files/bash.ts` 将前台命令上限写死在 `MAX_TIMEOUT_MS = 600_000`（10 分钟）；`sidecar/src/context/strategies.ts` 仅支持宿主按固定比例（`AUTO_COMPACT_FRACTION = 0.835`）强制触发的 `hybrid` / `sliding-window` 压缩。
- **Complication（冲突）**：
  - 当用户在 `ai-sdk` 上使用前沿推理模型（GPT-6 / Claude Opus / Gemini 4 / DeepSeek 推理模型等）处理复杂编码、数据处理或长耗时构建任务时，重静态前缀、工具锚定规则、固定 10 分钟超时和黑盒阈值压缩既浪费 token，又妨碍模型自行编排脚本与按子任务边界清理上下文。
  - 同时，如果粗暴照搬 Freehand 删除所有内置工具并取消沙箱，会立即在 Cognia 的 4 档沙箱（`os`/`container`/`microvm`/`cua-desktop` + `scratchWorkspace`）、`plan` 档、`workspaceRestricted`（未信任目录）、文件级撤销和 Web/Mobile 端上出现功能断裂或安全退化。
- **Question（核心问题）**：如何在**不破坏 Cognia 安全边界、多级沙箱与跨端架构**的前提下，让内置 `ai-sdk` 引擎在前沿模型上获得 Freehand 范式的能力与成本收益，并与 ADR-0268 P4 的瘦身计划无缝合流？
- **Answer（结论）**：在 `ChatSession.engineMode` 槽位扩展 `"minimal"` 档位（仅对 `ai-sdk` 呈现为「标准 / 极简」），构建 **"L1 沙箱感知极简常驻核 + L2 强制延迟发现 + L3 零预设噪音 Prompt + 三根可审计模型自控杠杆"** 的完整闭环，并用 `scripts/bench/coding-replay` 实测验收。

### 1.2 可度量目标与验收映射

| 目标 ID | 目标描述                                           | 量化验收标准                                                                                                                                                                                                                                                                                |
| ------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **G1**  | 显著压缩 `ai-sdk` 极简模式的静态上下文税           | 开启 `minimal` 后，Turn 1 静态前缀（system prompt + 常驻工具 schema）≤ **2,000 tokens**（相对当前 `ai-sdk` 默认全量表面下降 ≥ 80%）                                                                                                                                                         |
| **G2**  | 100% 兼容 Cognia 全量安全边界与 4 档沙箱           | 在 `os`（`builtinProcessSandbox`）、`container`、`microvm`、`cua-desktop`、`scratchWorkspace`、`workspaceRestricted`、`plan` 权限档及 IM 只读会话下均无工具致盲、无绕过审批、无沙箱逃逸（单测 + 集成矩阵全绿）                                                                              |
| **G3**  | 零前缀代价保留用户已配内置工具与 MCP               | 极简模式下用户配置的 MCP Server 与 L2 内置分类通过 `ToolSearch` + `call_deferred_tool` 均可发现并正常走权限闸门与钩子执行，Turn 1 不增加其 schema token                                                                                                                                     |
| **G4**  | 三根自控杠杆端到端可用且可恢复                     | 1）Runtime Meter 每步尾部更新且前缀字节 100% 稳定（Prompt Cache 命中不退化）；2）`bash` 支持最高 `bashMaxTimeoutMs` 且严格受 `RunBudgetGuard.deadlineAt` 与 `Cancel` 截断；3）`prune_context` 可按 id 折叠大输出/图片，provider 报 400/422 时自动回滚到 `lastGoodOverlay` 且不改 Dexie 原文 |
| **G5**  | 用真实本仓库提交验证成本与质量收益（`Hypothesis`） | `scripts/bench/coding-replay` 10 任务回放中，前沿模型上 `ai-sdk (minimal)` 较 `ai-sdk (enhanced)` 单任务平均输入 token / 费用下降 ≥ 20%，通过率不低于 `enhanced`（并记录与 Claude Code `pure` 的对照数据）                                                                                  |

### 1.3 非目标与延期项

- **明确不支持（Non-goals）**：
  - **不移除审批或内置沙箱**：极简模式绝不等同于 `bypassPermissions`；权限档位（`plan` / `default` / `acceptEdits` / `bypassPermissions`）仍完全独立控制。
  - **不向模型开放直接编辑 Dexie / 磁盘 `transcript.json`**：持久化事实源与审计日志永不由模型直接改写。
  - **不修改官方引擎（Claude Code / Codex）的 `pure` 语义**：官方引擎仍只有 `enhanced` / `pure`，不新增第三种模式。
  - **不在本次范围内把外部 `freehand acp` 接入与本方案强耦合**：外部 `freehand acp` 预设可在 `ecosystem-adapters.ts` 作为独立小 PR 交付，用作对照基线，不阻塞本方案。
- **延后但保持兼容（Deferred）**：
  - 基于模型能力的自动推荐/自动切换极简模式（先让用户显式切换并在 UI 注明"推荐前沿推理模型"，收集回放数据后再定自动推荐策略）；
  - 浏览器独立引擎（无 Host sidecar）上的极简模式（受限于无本地 shell，见 §6.3 平台矩阵，先显式禁用并提示原因）；
  - `lib/harness/` 的"去拐杖（Prune）"自动演进算子（另立后续提案）。

---

## 2. 现有系统与代码证据（Confirmed）

以下关键事实均在 `dev` @ `28dc2fdb9b` 核实：

| 子系统                 | 归属文件 / 符号                                                                                                                                                          | 当前行为                                                                                                                                                                                                                                                                            | 本方案约束                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 引擎模式契约           | `packages/agent-contracts/src/engine-mode.ts` (`EngineMode`, `ENGINE_MODES`, `resolveEngineMode`)                                                                        | 仅 `"enhanced" \| "pure"`；`isEngineMode` 对未知值返回 `false` 并回退默认值                                                                                                                                                                                                         | 天然向前安全；扩展为 `"enhanced" \| "pure" \| "minimal"` 需同步 `plugin-contract`（合入批次 K2）                                 |
| 会话持久化与同步       | `lib/agent/session-runtime-choice.ts`、`lib/account-sync/data/tables.ts:174`、`lib/sync/host-state-store.ts:2021`                                                        | `ChatSession.engineMode` 已是非索引可选字符串列，随 `session.runtime` 同步到配对 Host 并参与账号同步                                                                                                                                                                                | **无需 Dexie schema 迁移与版本 bump**                                                                                            |
| 模式解析与 UI          | `lib/claude/engine-mode-options.ts`、`components/chat/composer/thread-engine-mode-control.tsx`、`components/agent/mode/engine-mode-select.tsx`                           | `useThreadEngineMode` 仅对 `claude-agent-sdk` 和 `codex-app-server` 返回非空，对 `ai-sdk` 返回 `null`                                                                                                                                                                               | 扩展至 `ai-sdk` 主线程即可直接复用 composer「更多」菜单与 `EngineModeSelect`                                                     |
| 沙箱与工具替换         | `lib/claude/build-options.ts:3972,4440-4630`、`lib/sandbox/binding.ts`                                                                                                   | `shellTier === "os"` 且有 `builtinProcessSandbox` 时，内置 `bash` 走 OS 沙箱；`container`/`microvm`/`cua-desktop`/`scratchWorkspace` 时，拒绝宿主 `bash`/`edit`/`write`，改由 `cognia-sandboxed-tools` 插件提供 `sandbox_bash`/`sandbox_edit`/`sandbox_write`/`sandbox_text_editor` | 极简模式**必须感知 `sandboxEnabled` / `shellTier` / `scratchWorkspace`**，自动把 L1 槽位映射到对应沙箱工具                       |
| 内置工具注册与延迟加载 | `sidecar/src/tools/builtin/registry.ts`、`sidecar/src/tools/adapters/ai-sdk.ts`、`sidecar/src/tools/adapters/ai-sdk-tool-search.ts`、`sidecar/src/policy/tool-search.ts` | 81 个内置工具；已有保 KV Cache 的 3 种延迟加载策略（`native-anthropic` / `native-openai` / `static-proxy`），但默认 `toolSearchMode = "off"`                                                                                                                                        | 极简模式强制 `toolSearchMode = "on"`，只需指定 `alwaysLoadTools` 即可零侵入复用全部延迟发现与权限链路                            |
| `bash` 执行与落盘      | `sidecar/src/tools/builtin/core-files/bash.ts`、`sidecar/src/tools/state/bash-spill.ts`、`sidecar/src/shared/text/recoverable-ref.ts`                                    | `DEFAULT_TIMEOUT_MS = 120_000`、`MAX_TIMEOUT_MS = 600_000`；超 30K 字符输出自动落盘并带首行 `formatRecoverableRef`；`bashToolDescription` 硬编码提及 `bash_output` 和 `terminal_repl_*`                                                                                             | 放宽 `maxTimeoutMs` 并按实际可见工具动态生成 `bashToolDescription`；`prune_context` 可直接复用 spill 恢复引用                    |
| Step 级尾部注入与预算  | `sidecar/src/shared/verification-budget.ts` (`withVerificationFeedback`)、`sidecar/src/runtimes/common/run-budget.ts` (`RunBudgetGuard`)                                 | `withVerificationFeedback` 通过 `WeakSet<ModelMessage>` 替换尾部临时消息保持前缀稳定；`RunBudgetGuard` 持有 `deadlineAt` 与 token 预算                                                                                                                                              | 保留预算反馈，Meter 按单次请求重建，缓存命中率由回放测量                                                                         |
| 定价单一事实源         | `lib/usage/pricing.ts` (`resolveModelPricingUsd`)                                                                                                                        | 6 层优先级合并，含 787 模型离线兜底表与缓存读写费率                                                                                                                                                                                                                                 | 在 `resolveSendOptions` 解析后通过 `SendOptions.runtimeMeter.pricingPerToken` 传给 sidecar（遵守 sidecar 不 import `lib/` 边界） |
| 压缩与工具配对         | `sidecar/src/runtimes/ai-sdk/compaction.ts`、`sidecar/src/context/strategies.ts`、`sidecar/src/context/tool-message-pairing.ts`                                          | 固定 `AUTO_COMPACT_FRACTION = 0.835` 触发 `hybrid`/`sliding-window`；`pairSafeSplitBefore` 保护 tool call/result 配对                                                                                                                                                               | 新增 `overflow-only` 触发档；`prune_context` 复用配对保护保证永不产生孤立 `tool_use_id`                                          |

---

## 3. 核心设计方案与架构选型

### 3.1 总体架构与控制流

结论：**所有"极简"决策在 `resolveSendOptions` 统一判定并固化为显式 `SendOptions` 契约字段，sidecar 按契约执行，宿主安全与沙箱闸门零妥协。**

```mermaid
flowchart LR
  subgraph Renderer["Renderer / CLI (resolveSendOptions)"]
    S["ChatSession.engineMode<br/>+ AppSettings.aiSdkRuntime"] --> M["resolveAiSdkEngineMode()"]
    M -->|"minimal"| P["Prompt Center:<br/>ai-sdk.minimal.runtime<br/>(~250 words)"]
    M -->|"skip auto context"| CC["collectContextContributions([])"]
    M -->|"resolve rates"| PR["resolveModelPricingUsd()<br/>-> runtimeMeter.pricingPerToken"]
    SB["SandboxSessionBinding<br/>(os/container/microvm/cua/scratch)"] --> TS["computeMinimalToolSurface()<br/>L1 沙箱透明映射 + L2 forced ToolSearch"]
    P & CC & PR & TS --> SO["SendOptions<br/>(engineMode='minimal', toolSearchMode='on',<br/>alwaysLoadTools, bashMaxTimeoutMs,<br/>runtimeMeter, compaction.trigger='overflow-only')"]
  end

  subgraph Sidecar["Node Sidecar (runtimes/ai-sdk)"]
    SO --> BT["buildAiSdkTools()<br/>L1 Resident + L2 Deferred<br/>+ PermissionGate + Sandbox"]
    SO --> PO["PruneOverlay Manager<br/>(Model Projection ≠ Canonical History)"]
    SO --> RM["Request projection:<br/>appendRuntimeMeter() + ToolSearch<br/>(one request-local tail)"]
    BT & PO & RM --> LOOP["streamText() Leg Loop<br/>+ RunBudgetGuard"]
    LOOP -->|"400/422 after prune"| REV["Auto-revert to lastGoodOverlay<br/>+ retry once"]
    LOOP -->|"context_length_exceeded"| OF["Last-Resort Overflow Compaction<br/>(existing hybrid compactor)"]
  end

  LOOP -->|"Unmodified Canonical Events"| UI["Dexie / UI / Audit / Rewind"]
```

_一句话结论：Renderer 负责模式判定、沙箱工具映射与定价注入，Sidecar 负责保缓存的 Meter 注入、受控投影裁剪与自动回滚，Canonical 会话历史与权限沙箱边界全程不受侵入。_

---

### 3.2 内置工具与沙箱的精确处理方案（核心设计）

针对"既要极简低税，又要可靠支持内置工具与多级沙箱"的需求，将 `ai-sdk` `minimal` 模式的工具面清晰划分为 **L1 / L2 / L3 三层**，并由纯函数 `resolveAiSdkMinimalSurface()`（放于 `lib/claude/ai-sdk-engine-mode.ts`）统一推导：

#### (1) L1：常驻极简核（Turn 1 直接发送，仅 ~5–7 个工具）

| 能力槽位                  | 普通本地 / `os` 沙箱（有 `builtinProcessSandbox`）                                                | `container` / `microvm` / `cua-desktop` / `scratchWorkspace`                                            | `plan` 档 / `workspaceRestricted` / IM 只读会话                     | 设计目的                                                                                                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Shell 执行**            | `bash`（OS 沙箱下自动走 `sandboxedProcessTarget`，`workspaceConfinement` 下受根目录与凭据硬拦截） | **`sandbox_bash`**（由 `cognia-sandboxed-tools` 提供；宿主 `bash` 照旧 deny）                           | _由现有权限闸门 deny_                                               | 保留模型自写脚本批处理、管道过滤、长任务自定超时的核心杠杆                                                                                                              |
| **只读文件 / 多模态回读** | `read`（支持 `offset/limit` 50KB 限流、图片多模态、PDF 抽取、回读 `bash-spill` 落盘大文件）       | `sandbox_text_editor`（或允许的只读沙箱读工具；`scratchWorkspace` 下严格限定 `cognia-sandboxed-tools`） | `read`（外加自动提升 `grep` / `glob` 为 L1 常驻，因 `bash` 被拒！） | **1）Plan 档和未信任目录永不致盲；2）受控多模态看图（无需裸改 `transcript.json`）；3）安全回读截断的 bash 大日志**                                                      |
| **受控文件编辑**          | `edit`、`write`（若 `os` 沙箱策略要求 `sandbox_edit`/`sandbox_write`，自动映射后者）              | `sandbox_edit`、`sandbox_write`                                                                         | _由现有权限闸门 deny_                                               | 保住 `file-checkpoint` 写入前快照（`/rewind` 与 ADR-0267 改动账本）与 `assertNotSecretEscape`；**但 Prompt 中绝不写"禁 bash 改文件"的教条**，批量重构允许模型自由用脚本 |
| **人机澄清**              | `ask_user`（仅交互聊天线程；headless / unattended 自动省略）                                      | `ask_user`                                                                                              | `ask_user`                                                          | 交互产品必备最小宿主胶水                                                                                                                                                |
| **上下文自管理**          | `prune_context`（纯内存投影操作，`requiresApproval: false`）                                      | `prune_context`                                                                                         | `prune_context`                                                     | 落实 Freehand 模型自主记忆管理                                                                                                                                          |
| **L2 按需发现**           | `ToolSearch` + `call_deferred_tool`（**仅当存在 ≥1 个可用 L2 工具时挂载**）                       | 同左                                                                                                    | 同左（仅暴露当前权限允许的只读 L2 工具）                            | 0 常驻前缀税保留所有内置分类、用户 MCP 与插件工具                                                                                                                       |

> **关键设计细节 — 消除工具锚定（Tool Anchoring）**：
>
> - `read` / `edit` / `write` 虽在 L1 常驻以保障沙箱替换、只读安全与文件撤销，但极简模式的系统提示词明确声明：**"`bash` 与文件工具均可按任务效率自由选用；批量处理、过滤大文件、自动化检查可直接编写脚本在 `bash` 中完成"**，彻底去掉传统 harness 的 "Always prefer dedicated tools over bash" 硬规矩。
> - `bashToolDescription()` 改为接收 `{ hasBashOutput, hasTerminalRepl, maxTimeoutMs }`，在极简模式下**不再提及未常驻的 `terminal_repl_*` 或 `bash_output`**，并清晰告知当前会话允许的 `timeout` 上限与后台 `run_in_background`（`notify: "on_exit"`）能力。

#### (2) L2：全量内置工具、MCP 与 Skills 的零前缀延迟发现

- **不再粗暴隐藏用户配置的能力**：用户开启的 `git_*`、`lsp_*`、`codegraph_*`、`ast_grep_*`、`web_search`、`web_fetch`、`bash_output`/`kill_shell`、`terminal_repl_*`、**自定义 MCP servers**、以及**插件工具**，在 `minimal` 模式下**默认全部进入 L2 延迟池**（`toolSearchMode: "on"`，除 L1 清单外均不设 `alwaysLoad`）。
- **静态前缀零抖动**：
  - Anthropic 直连走 `native-anthropic`（`deferLoading: true`）；
  - OpenAI Responses 直连走 `native-openai`（`deferLoading: true`）；
  - 其余全部 Provider 走 Cognia 现成的 `static-proxy`（顶层 `activeTools` 永远锁定为 `[...L1, ToolSearch, call_deferred_tool]`，发现后的 schema 仅作为 tool result 出现在对话尾部，KV Prompt Cache 100% 保持温热）。
- **Skills 处理**：受信任工作区中启用的 Skill 只在首条上下文附带极短的 `name + 一行触发摘要` 目录（或放入 `ToolSearch` 发现 `load_skill`），绝不预灌全文。
- **用户显式覆盖（尊崇单向收紧原则）**：Character / CapabilityGrant 的 `allowedTools` / `disallowedTools` 仍通过 `finalizeToolSurface` 在最终阶段收紧（`minimal` 永远不会授予超出权限格或 CapabilityGrant 的工具）。

#### (3) L3：极简模式剥离的预设噪音与保留项

进入 `ai-sdk` `minimal` 模式后，`resolveSendOptions` 主动跳过以下叠加层（与 `claudeCodeMode === "pure"` 对齐）：

1. **跳过自动上下文贡献检索**：`collectContextContributions(..., [])` 不拉取 `project-goal`、`memory` 自动召回、`continuity`、`retrieval` RAG、twin 注入（零 2 秒检索延迟 + 零上下文膨胀）；
2. **跳过行为说教与产品壳提示段**：不拼装 `personaSection`（语气/性格装饰段）、`modeSection`、A2UI 渲染指南、Artifact/Canvas 视觉路由提示、`COMPACT_HANDOFF_PROMPT`；
3. **保留最小事实头 + 显式绑定的角色提示词（已定稿 Q4）**：
   - Prompt Center 新自有槽位 **`ai-sdk.minimal.runtime`**（约 220–260 词纯运行机制描述，可在 Prompt Center 查看/定制）；
   - **选中 Character 的 `systemPrompt`**（当线程显式绑定了非默认角色且其 `systemPrompt` 非空时原样保留在运行说明之后，避免自定义专业角色在极简模式下丢失用户要求的领域约束）；
   - 受信任工作区的项目说明文件（`AGENTS.md` / `CLAUDE.md`，仅当 `cwdIsTrusted` 为真且未关闭）；
   - 1–2 行当前运行环境事实（工作目录、当前沙箱类型及是否允许联网、可用 MCP server 名称清单——纯事实，零教条）。

---

### 3.3 关键设计决策与备选方案对比

| 决策项                         | 推荐方案                                                                                                                                                                              | 备选方案                                                                                                   | 推荐理由                                                                                                                                                    | 代价 / 权衡                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **D1. 模式枚举与槽位**         | 复用 `ChatSession.engineMode`，扩展 `EngineMode = "enhanced" \| "pure" \| "minimal"`，按引擎通过 `supportedEngineModes(lane)` 限制可选值                                              | A) 复用 `"pure"` 两值不改枚举<br>B) 新增独立字段 `ChatSession.aiSdkMode`<br>C) 放进 `ToolPresentationMode` | 避免 `"pure"` 在不同引擎上语义相反（"还原重官方 CLI" vs "极简 Freehand"）；复用同步/UI/存储路径，零 Dexie 迁移；契约扩展随 ADR-0268 K2 批次一次发完         | 需更新 `agent-contracts`、`plugin-contract` 与 `EngineModeSelect` 的按引擎选项过滤                               |
| **D2. L1 工具面构成**          | `bash`（或 `sandbox_bash`）+ `read`/`edit`/`write`（或 `sandbox_*`）+ `ask_user` + `prune_context` + 按需 `ToolSearch`/`call_deferred_tool`；且 Plan/受限态自动提升只读 `grep`/`glob` | A) 严格单 `bash`（论文原版）<br>B) 保留 ADR-0268 P4 全部 13 个工具                                         | 单 `bash` 在 Plan 档/未信任工作区/非 OS 沙箱会致盲或丢文件回滚与看图能力；保留 5–7 个核心工具同时去掉"禁 bash"锚定，静态前缀仅 ~1.4K tokens，兼顾效率与安全 | 比严格单 `bash` 多约 ~0.8K–1.0K 静态前缀 tokens（远低于官方 harness 的 8.5K–15.1K）                              |
| **D3. 上下文自管理机制**       | 新增受控内存投影工具 `prune_context`（操作 `PruneOverlay`，不改 Canonical 历史）+ `lastGoodOverlay` 自动回滚                                                                          | A) 直接把 `transcript.json` 暴露给 `bash` 编辑<br>B) 仅依赖现有 83.5% 自动压缩                             | 方案 A 破坏 Dexie 事实源、多端同步、审计日志与 PII 边界且在容器沙箱下跨宿主路径复杂；方案 B 无法获得长任务 5%–18%（极端 58%）的按子任务精准裁剪省钱收益     | 需在 `ai-sdk` 维护一套 `PruneOverlay` 状态并做好 tool-pair 不变量单测                                            |
| **D4. 压缩触发策略**           | `minimal` 默认 `compaction.trigger = "overflow-only"`（关闭固定阈值自动摘要，仅超窗/服务端报 overflow 时执行一次 `hybrid` 保底摘要）                                                  | A) 保持默认 83.5% 自动压缩<br>B) 完全关闭压缩，超窗直接报错                                                | 保持 83.5% 会抢在模型自行整理前打断任务；完全关闭会让不主动裁剪的小模型或极端任务直接失败（Freehand `v0.1.5` 也刚补了 last-resort summary）                 | 需明确区分手动 `/compact`、用户强制开阈值压缩、与 `overflow-only` 三种状态                                       |
| **D5. Runtime Meter 注入方式** | 每个模型调用从原始历史重建投影，再合入一条临时尾部消息                                                                                                                                | A) 拼进 `systemPrompt` / `dynamicSystemPrompt`<br>B) 拼进每条 `tool_result` 正文                           | 方案 A 破坏前缀或增加 `system` 块；方案 B 会永久残留在历史消息里反复被重发付费；每个请求单独构造尾部消息，避免 SDK 多步续用时重复注入。缓存收益需实测       | 需要确保在 `streamText` 多步内部、跨 leg、以及 provider 不允许末尾连续 user message 时正确合并/格式化（见 §4.3） |

---

## 4. 契约、接口与数据模型

### 4.1 共享合约扩展（合入 ADR-0268 批次 K2）

#### (1) `packages/agent-contracts/src/engine-mode.ts`（及 `plugin-contract` re-export）

```ts
export type EngineMode = "enhanced" | "pure" | "minimal"
export const ENGINE_MODES: readonly EngineMode[] = Object.freeze(["enhanced", "pure", "minimal"])

export type EngineModeLane = "claude-agent-sdk" | "codex-app-server" | "ai-sdk"

export function supportedEngineModes(lane: EngineModeLane): readonly EngineMode[] {
  return lane === "ai-sdk" ? ["enhanced", "minimal"] : ["enhanced", "pure"]
}

export function resolveEngineModeForLane(
  lane: EngineModeLane,
  threadMode: unknown,
  engineDefault: unknown
): EngineMode {
  const allowed = supportedEngineModes(lane)
  if (isEngineMode(threadMode) && allowed.includes(threadMode)) return threadMode
  if (isEngineMode(engineDefault) && allowed.includes(engineDefault)) return engineDefault
  return DEFAULT_ENGINE_MODE // "enhanced"
}
```

- **兼容性**：老版本客户端/同步报文仍可解析 `"enhanced"` / `"pure"`；老客户端收到 `"minimal"` 时现有 `isEngineMode` 返回 `false` 自动回退 `"enhanced"`（向前安全）。切引擎时自动落回目标引擎合法值，杜绝 `"pure"` 串入 `ai-sdk` 或 `"minimal"` 串入 Claude Code。

#### (2) `AppSettings.aiSdkRuntime`（`packages/plugin-contract/src/types/agent-config/index.ts`）

```ts
export interface AiSdkRuntimePreferences {
  /** Default mode for new direct threads on the built-in ai-sdk engine. Default: "enhanced". */
  engineMode?: Extract<EngineMode, "enhanced" | "minimal">
  /** Host override that also suspends per-thread selections on the next turn. */
  minimalDisabled?: boolean
  /** Whether to inject the per-step resource meter on ai-sdk turns. Default: true in minimal, false in enhanced. */
  runtimeMeterEnabled?: boolean
  /** Upper bound (ms) the model may request for bash.timeout. Clamped to [1_000, 86_400_000]. Default: 3_600_000 in minimal, 600_000 in enhanced. */
  bashMaxTimeoutMs?: number
}
```

- 挂于 `AppSettings.aiSdkRuntime?: AiSdkRuntimePreferences`（与 `claudeCodeRuntime` 并列，纳入设置分区「编码 Agent → 引擎与账号」）。

#### (3) `SendOptions` 与 Sidecar Wire（`packages/plugin-contract` + `sidecar/src/shared/wire/inbound.ts`）

```ts
export interface RuntimeMeterPricingPerToken {
  inputUsd: number
  cachedInputUsd?: number
  cacheWriteUsd?: number
  outputUsd: number
  /** Optional long-context tier threshold & rates when the provider applies step pricing. */
  longContextAbove?: number
  long?: {
    inputUsd: number
    cachedInputUsd?: number
    cacheWriteUsd?: number
    outputUsd: number
  }
}

export interface RuntimeMeterOptions {
  enabled: boolean
  /** Resolved by renderer via lib/usage/pricing.ts:resolveModelPricingUsd; omitted when unknown. */
  pricingPerToken?: RuntimeMeterPricingPerToken
  /** Context window size in tokens for percentage display. */
  contextWindow?: number
  /** Suppress prescriptive rules on verificationBudget feedback when true (default true in minimal). */
  factsOnly?: boolean
}
```

在 `SendOptions` & sidecar `InboundSendOptions` 中增加：

- `runtimeMeter?: RuntimeMeterOptions`
- `bashMaxTimeoutMs?: number`（范围 `[1_000, 86_400_000]`，非法值在 wire 入口校验拒绝或钳位并记 warn）
- `contextPruneEnabled?: boolean`（`minimal` 默认 `true`，`enhanced` 默认 `false`）
- `compaction.trigger` 新增枚举值 `"overflow-only"`（保持 `"token-threshold" | "manual" | "message-count" | "overflow-only"`）

### 4.2 Prompt Center 新自有槽位：`ai-sdk.minimal.runtime`

- 位置：`lib/agent/prompts/ai-sdk.ts`，经 `definePrompt` 注册进 `lib/prompts/catalog.ts`（遵循 ADR-0236）。
- 正文约束（~220–260 词，纯描述、零工作流说教、按实际工具面做模板变量填充）：
  - 说明循环机制（发送对话 → 执行工具 → 返回结果；无工具调用的回复结束本轮）；
  - 说明工具面与自由度（可执行任意符合当前权限与沙箱边界的 shell 命令/脚本，可自定单次 `timeout` 或后台运行；批量探索/过滤/校验可自由写脚本，不必受限于逐行调用专用工具；如有更多内置工具或 MCP，可通过 `ToolSearch` 按需发现）；
  - 说明 `prune_context` 记忆杠杆（当旧输出、大日志或已看完的截图不再需要时，可用 `prune_context` 查看大块条目并将其折叠为简洁结论，完整 bash 落盘日志仍保留在磁盘路径中可随时回读）；
  - 说明底部 `[meter]` 状态行含义（仅作状态反馈，不规定行动规则）。

### 4.3 Runtime Meter 实现契约（`sidecar/src/shared/runtime-meter.ts`）

- **状态追踪**：在 `sidecar/src/runtimes/ai-sdk/index.ts` 的会话闭包内维护单调累加器：
  - `turnIndex`、`stepIndex`、`turnStartedAtMs`
  - `lastContextTokens`（来自上一步 `usage.inputTokens ?? usage.promptTokens`，首步可用 `estimateTokens(conversation)` 标注 `~`）
  - `cumInputTokens`、`cumCachedTokens`、`cumCacheWriteTokens`、`cumOutputTokens`
  - `cumCostUsd`（仅当 `runtimeMeter.pricingPerToken` 存在时按 `input/cached/cacheWrite/output` 精确累加；缺失时 `costKnown = false`，隐藏 `$` 段，绝不展示 `$0.00` 误导模型！）
- **尾插与 Provider 角色兼容**：
  - 每次 `streamText` 仅执行一步，从原始历史重新投影。Meter 不进入会话快照，不依赖 SDK 在跨步或跨请求时保留对象标识；
  - 若 `messages` 末尾已经是 `role: "user"`（例如 Turn 1 首步），将该 meter 行作为最后一个 text part 合并进该 user message（而非连续发出两条 `role: "user"`，避免 Anthropic / Gemini 某些严格端点报相邻同角色消息错误！）；
  - 若末尾是 `role: "tool"` 或 `role: "assistant"`，追加一条轻量 `{ role: "user", content: meterLine }`（与现有 `withVerificationFeedback` 行为一致，并保持历史前缀逐字节稳定）。
- **与 `verificationBudget` 融合**：若该 turn 同时带有 `verificationBudget`，将 `remaining Xs / allowance Ys` 追加到同一行 `[meter]` 末尾；当 `runtimeMeter.factsOnly === true`（极简模式默认）时，不再附加 4 句指令性说教。

### 4.4 `prune_context` 工具与 `PruneOverlay` 状态机（`sidecar/src/context/projection-prune.ts`）

#### 工具 Schema

```ts
const pruneContextShape = {
  action: z.enum(["inspect", "prune"]),
  /** For action="inspect": max top entries by estimated tokens (default 12, max 30). */
  top_n: z.number().int().min(1).max(30).optional(),
  /** For action="prune": entries to fold/replace in model projection. */
  targets: z
    .array(
      z.object({
        id: z
          .string()
          .min(1)
          .describe("Stable entry id from inspect (e.g. tool_call_id or msg_idx)."),
        summary: z
          .string()
          .min(1)
          .max(1200)
          .describe("Concise replacement summary preserving key facts, paths, or conclusions."),
      })
    )
    .min(1)
    .max(30)
    .optional(),
}
```

#### 核心不变量与状态机

```mermaid
stateDiagram-v2
  [*] --> Clean: Session start (overlay = empty)
  Clean --> PendingValidation: Model calls prune_context(action='prune')<br/>[save lastGoodOverlay, apply to projection]
  PendingValidation --> Accepted: Next LLM call succeeds<br/>[promote overlay -> lastGoodOverlay]
  PendingValidation --> Reverted: Pre-output HTTP 400/422<br/>(exclude auth, policy, effort and overflow)<br/>[restore lastGoodOverlay, inject harness note, retry once]
  Reverted --> Clean: Retry succeeds
  Accepted --> PendingValidation: Subsequent prune_context
  Accepted --> ResetByCompaction: Last-resort overflow compaction or manual /compact<br/>[clear overlay, compact canonical projection]
  ResetByCompaction --> Clean
```

仅在新投影尚未产生输出且符合协议拒收条件时自动回滚并重试一次。鉴权、权限、推理强度、取消和上下文溢出按各自路径处理。已执行的工具不会因投影重试而再次执行。

- **不可裁剪硬约束（防协议错误与防丢失关键状态）**：
  1. 永不裁剪 `role === "system"` 消息；
  2. 永不裁剪当前正在执行的 turn 中的最新用户消息及尚未完成的 tool call；
  3. 裁剪 `tool` 结果时**保留 `toolCallId` 和 `toolName` 配对骨架**，仅将 `output` 替换为 `[pruned by model] <summary>`（若原 output 首行含 `formatRecoverableRef` 的磁盘落盘路径，自动附加 `Full output still at: <path>`）；
  4. 裁剪含图片的用户/工具消息时，仅移除 image/file data payload 保留模型给的 `summary` 占位文本，不删除配对消息壳；
  5. `prune_context` 自己的 tool result 保持极短（仅返回 `pruned N entries: estimated ~X -> ~Y tokens (-Z%)`），避免管理动作本身占上下文；
  6. 发射专用观测事件 `context_pruned`：UI 在消息流中插入一行**轻量裁剪提示**（如「模型已整理上下文：48.2K → 16.4K tokens（-66%）」）并同步回落底部上下文进度条，**绝不删除或修改 UI 聊天流里的任何原始消息卡片**（已定稿 Q7）。

---

## 5. 异常路径、并发、恢复与兼容性

| 场景                                                | 处理方式                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **长超时 `bash` 遇到用户点击 Stop / Cancel**        | `processSignal` 触发现有 `signalForegroundGroup` + `GROUP_KILL` 强杀整个进程组，无论 `timeout` 设为 10 分钟还是 24 小时均在 `KILL_GRACE_MS` 内终止，无僵尸子进程                                                                                                                                                                                                                                                                                                   |
| **`bash.timeout` 超过 `RunBudgetGuard.deadlineAt`** | 实际超时钳位为 `Math.min(requested, effectiveMaxTimeoutMs, remainingDeadlineMs)`，并在超时输出尾部标明是否因运行总时限终止                                                                                                                                                                                                                                                                                                                                         |
| **`prune_context` 传入不存在或受保护的 `id`**       | 原子跳过非法项并返回逐项 `applied` / `rejected (reason)` 清单，不抛未捕获异常、不中断 turn                                                                                                                                                                                                                                                                                                                                                                         |
| **裁剪后 Provider 返回 HTTP 400 / 422**             | 若 `prunePendingValidation === true` 且非认证/effort/overflow 错误，自动恢复 `lastGoodOverlay`，写入一条 `[runtime] context prune reverted` 提示并**至多自动重试 1 次**（防无限循环）                                                                                                                                                                                                                                                                              |
| **极简模式下模型始终不裁剪导致真要超窗**            | 触发 `compaction.trigger === "overflow-only"` 的 Last-Resort 兜底：捕获 `context_length_exceeded` / 上下文溢出错误（或单步估算硬逼近 `0.97 × window`），调用现有 `hybrid` 压缩器总结一次并继续本轮；若仍失败才返回 `context_full`（单轮至多兜底 1 次）                                                                                                                                                                                                             |
| **中断后恢复 / 切模型 / 对话回退（Rewind）**        | 1）切模型时（如 Anthropic → OpenAI）保留 Canonical 历史并清除内存 `PruneOverlay`（或按稳定 `toolCallId` 重建有效映射）；2）对话回退截断 `conversation` 时同步清理已失效索引的 `PruneOverlay` 条目；3）进程崩溃重启从 Dexie 恢复时以 Canonical 历史为真值，安全无损                                                                                                                                                                                                 |
| **多端与平台差异**                                  | • **Desktop (Tauri) / CLI / 配对 Mobile & Web（连 Host sidecar）**：完整支持 `minimal` 模式。<br>• **浏览器 Standalone / 未配对 Mobile（无本地或远程 shell）**：无 `bash` 执行宿主，UI 中 `minimal` 选项显式禁用并提示「需要桌面、CLI 或已配对主机」（遵循 Working Rule 7，绝不静默降级）。<br>• **原生 Windows**：`bash` 经现有 `activeShellDescriptor()` 自动用 PowerShell / cmd.exe 并注入 `syntaxHint`，极简模式提示词使用宿主 shell 名称而非写死 POSIX `bash` |
| **旧版本客户端 / 账号同步 / 导出导入**              | `lib/chat/import-handoff-session.ts`、`lib/sync/host-state-store.ts` 同步更新 `isEngineMode` 校验；旧客户端见到 `"minimal"` 自动安全回退 `"enhanced"`                                                                                                                                                                                                                                                                                                              |

---

## 6. 安全、隐私与权限分析

| 威胁 / 边界                                          | 现有护城河                                                                                       | 极简模式下的保障措施                                                                                                                                                                        |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **恶意仓库 Prompt Injection 经 `bash` 执行破坏命令** | Permission Lattice（4 档审批）、Workspace Trust、`ast-scan.ts` 危险链拦截、Workspace Confinement | 极简模式**零放宽审批**；`AGENTS.md`/`CLAUDE.md` 仅在 `cwdIsTrusted === true` 时加载；未信任工作区自动走 `workspaceRestricted` 拒绝所有写/执行工具（并保底提供只读 L1 `read`/`grep`/`glob`） |
| **沙箱逃逸（容器 / microVM / CUA / Scratch）**       | `lib/sandbox/session-runtime.ts`、`cognia-sandboxed-tools`、`builtinProcessSandbox`              | `minimal` 工具映射严格位于沙箱替换**之内**，绝不重新打开已被 `disallowedTools` 拒绝的宿主 `bash`/`edit`/`write`；`sandbox_bash` 超时同样受沙箱策略与 `RunBudgetGuard` 上限约束              |
| **凭据与环境变量泄露**                               | `sandboxedProcessEnv`（strip `*KEY*`/`*SECRET*`/`*TOKEN*`）、`assertNotSecretEscape`             | 全部保留；`prune_context` 只能操作当前已发给模型的消息，无文件读取能力，不可能读出宿主机密钥                                                                                                |
| **PII 外泄**                                         | `hasNoLeakingPii`（`packages/redact/src/index.ts`）                                              | 极简模式的系统提示词、`AGENTS.md`、Meter 行与 `prune_context` 摘要均经现有出站管道与 PII 闸门                                                                                               |
| **模型通过 `prune_context` 伪造或抹除审计证据**      | Dexie Canonical 记录、`canonical-log.ts`、工具执行审计跨度                                       | `prune_context` 只修改发往 LLM 的内存投影，**永不修改 Dexie、UI 历史、工具调用审计日志或 `step-spans`**；每次裁剪本身额外记一条结构化审计事件                                               |
| **长超时 `bash` 造成资源耗尽 / 挂死**                | `RunBudgetGuard`、前景进程组跟踪、`AbortSignal`                                                  | 超时受 `min(requested, bashMaxTimeoutMs, remainingDeadlineMs)` 约束；Cancel / 会话关闭强杀整个进程组                                                                                        |

---

## 7. 可观测性设计

| 信号名                                | 类型                               | 归属模块                                    | 维度（低基数，严禁放用户正文）                                                                 | 运维 / 调试用途                                                           |
| ------------------------------------- | ---------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `ai_sdk.engine_mode.resolved`         | 结构化日志 + turn metadata         | `lib/claude/ai-sdk-engine-mode.ts`          | `engineMode`, `sandboxTier`, `residentToolCount`, `deferredToolCount`, `staticPrefixEstTokens` | 确认极简模式静态前缀是否达标（G1）及沙箱工具是否正确映射（G2）            |
| `ai_sdk.runtime_meter.injected`       | debug trace                        | `sidecar/src/shared/runtime-meter.ts`       | `step`, `contextPctBucket`, `cacheHitRatioBucket`, `costKnown`                                 | 验证 Meter 正常工作且不破坏 Prompt Cache 命中率                           |
| `context_pruned`                      | Sidecar → Renderer 事件 + 审计日志 | `sidecar/src/context/projection-prune.ts`   | `sessionId`, `turnId`, `prunedCount`, `estTokensBefore`, `estTokensAfter`                      | 驱动 UI 上下文进度条回落反馈与长任务省费归因                              |
| `ai_sdk.context_prune.reverted`       | warn 日志 + 计数器                 | `sidecar/src/runtimes/ai-sdk/index.ts`      | `provider`, `httpStatus`                                                                       | 监控 Provider 兼容异常；若某 Provider 回滚率 > 1%，触发排查其消息校验差异 |
| `ai_sdk.compaction.overflow_fallback` | info 日志 + compaction 指标        | `sidecar/src/runtimes/ai-sdk/compaction.ts` | `engineMode`, `modelFamily`, `succeeded`                                                       | 评估极简模式下模型自主裁剪是否有效避免触达溢出兜底                        |

---

## 8. 迁移、灰度与回滚

- **数据迁移**：**无需任何 Dexie schema 变更、无 backfill**（`ChatSession.engineMode` 列与同步通道已在 P1 建好；`AppSettings.aiSdkRuntime` 为可选 JSON 字段，缺省回落 `{ engineMode: "enhanced" }`）。
- **契约与 Authoring-Kit 协调**：将 `EngineMode`、 `AiSdkRuntimePreferences` 与 `SendOptions` 扩展**合并进 ADR-0268 既定的 K2 批次**（与 P3/P4 共享一次 `packages/plugin-contract` + `cognia-plugins` authoring-kit 同步），不新增额外发布批次。
- **默认值与安全推出**：
  - 首批上线默认 `aiSdkRuntime.engineMode = "enhanced"`（工具常驻集合、代码图工具与聊天自动学习的默认值按 P4a 调整），用户可在设置页或单线程 composer「更多」菜单显式切到「极简」；
  - `runtimeMeter` 在 `minimal` 下默认开、在 `enhanced` 下默认关（可在设置独立开关）；
  - 暂停开关 `aiSdkRuntime.minimalDisabled = true` 从下一轮起覆盖线程选择。仅修改默认档位时保留线程选择。
- **回滚影响**：若需完整回滚代码，已存有 `engineMode: "minimal"` 的历史会话行会被旧版 `isEngineMode()` 自动识别为缺省并无感回退 `"enhanced"`，**零数据损坏、零历史对话丢失**。

---

## 9. 验证与验收计划

### 9.1 单元测试与集成测试（同目录 `*.test.ts(x)`）

| 测试文件（co-located）                                                                                               | 覆盖的 Given / When / Then 契约                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/agent-contracts/src/engine-mode.test.ts`                                                                   | `supportedEngineModes` 按 lane 返回正确子集；从 Claude Code `pure` 切到 `ai-sdk` 时 `resolveEngineModeForLane` 回退 `enhanced` 而非泄漏 `pure`                                                                                                                                 |
| `lib/claude/ai-sdk-engine-mode.test.ts`                                                                              | 覆盖全部 7 种环境矩阵（普通 / `os` sandbox / `container` / `microvm` / `cua-desktop` / `scratchWorkspace` / `workspaceRestricted` + `plan` 档）的 L1/L2 工具映射、上下文贡献跳过、`bashMaxTimeoutMs` 与定价透传                                                                |
| `sidecar/src/shared/runtime-meter.test.ts`                                                                           | 1）多步迭代中前缀历史字节 100% 不变（每次请求重新投影）；2）末尾已为 `user` 消息时不产生连续两条 `user`；3）未知定价隐藏 `$` 字段；4）与 `verificationBudget` 合并且 `factsOnly` 去说教                                                                                        |
| `sidecar/src/tools/builtin/core-files/bash.test.ts`                                                                  | 1）自定义 `maxTimeoutMs` 生效且非法值被拒绝；2）实际超时被 `RunBudgetGuard.deadlineAt` 钳位；3）`bashToolDescription` 不提及未挂载工具；4）Cancel 立即杀进程组                                                                                                                 |
| `sidecar/src/context/projection-prune.test.ts`                                                                       | 1）`inspect` 按估算 token 降序返回大块条目；2）`prune` 保留 `toolCallId` 配对骨架与 `formatRecoverableRef` 路径；3）拒绝裁剪 `system` 与当前活跃轮；4）Canonical 数组原封不动                                                                                                  |
| `sidecar/src/runtimes/ai-sdk/index.minimal.test.ts`                                                                  | 端到端侧车回归：1）`prune_context` 后模拟 provider 返回 HTTP 400 → 自动回滚至 `lastGoodOverlay` 并重试成功；2）`overflow-only` 在 85% 占用时不触发压缩、在模拟 `context_length_exceeded` 时触发一次兜底摘要；3）L2 工具经 `ToolSearch` + `call_deferred_tool` 通过权限闸门执行 |
| `components/chat/composer/thread-engine-mode-control.test.tsx` & `components/agent/mode/engine-mode-select.test.tsx` | `ai-sdk` 线程显示「标准 / 极简」、官方引擎仍显示「增强 / 纯净」、无 shell 宿主（浏览器独立端）禁用并带本地化提示                                                                                                                                                               |

### 9.2 真实编码回放基准（`scripts/bench/coding-replay`）

使用仓库已落地的 `scripts/bench/coding-replay/run.mjs`（10 个本仓库真实历史提交，每组至少跑 2 轮，确认端点与模型后执行）做 **4 路对照**：

1. `claude-agent-sdk` (`pure`) — 原生官方一派基线
2. `claude-agent-sdk` (`enhanced`) — Cognia 增强官方基线
3. `ai-sdk` (`enhanced`，P4a 13 工具瘦身后) — Cognia 标准自研循环基线
4. `ai-sdk` (`minimal`，P4b 极简模式 + 三杠杆) — 本方案实验组

记录指标：官方测试通过率、单任务 USD 成本、累计输入 token 与 Prompt Cache 命中率、`prune_context` 触发次数、端到端耗时、人工介入次数，结果写入 `docs/evidence/2026-12-13-ai-sdk-minimal-mode-replay.md`。

### 9.3 仓库必过门禁命令

```bash
# 窄范围单测
pnpm test -- packages/agent-contracts/src/engine-mode.test.ts lib/claude/ai-sdk-engine-mode.test.ts components/chat/composer/thread-engine-mode-control.test.tsx
pnpm sidecar:test && pnpm sidecar:typecheck && pnpm audit:sidecar-architecture

# 包构建（改动 agent-contracts / plugin-contract 后必跑）
pnpm build:packages

# i18n 与前端静态导出 / 架构门禁
pnpm i18n:build && pnpm i18n:build:check && pnpm lint:i18n
pnpm typecheck && pnpm lint && pnpm lint:static-export
pnpm audit:colocated-tests && pnpm audit:modules

# E2E（桌面静态构建走查新建 ai-sdk 线程 -> 切极简模式 -> 工具调用 -> 审批）
pnpm test:e2e:changed
```

---

## 10. 分阶段工作计划（融入 ADR-0268 P4）

| 阶段      | 工作包                                                                                                                                                                                                                                                           | 依赖     | 责任角色           | 独立验收标准                                                                |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------ | --------------------------------------------------------------------------- |
| **P4.0**  | **决定落盘（已完成，2026-12-13）**：拍板 `Q1–Q8`，修订 ADR-0268（中英文）与 `docs/plans/2026-12-06-coding-daily-driver.md` P4 章节                                                                                                                               | 评审通过 | Tech Lead          | ADR-0268 中英文双语修订完成，`pnpm --filter docs typecheck` 通过            |
| **P4a**   | **原有 P4 自研 loop 瘦身**：`ai-sdk` 默认（`enhanced`）工具收敛到 ~13 核 + 基础编码提示词槽位 + CLI 同步                                                                                                                                                         | P4.0     | Agent Runtime Eng  | 原 P4 测试与工具选择准确率复测通过                                          |
| **P4b-1** | **合约与解析层（合入 K2 批次）**：扩展 `EngineMode`、`AiSdkRuntimePreferences`、`SendOptions`（`runtimeMeter`/`bashMaxTimeoutMs`/`contextPruneEnabled`/`overflow-only`）；新增 `lib/claude/ai-sdk-engine-mode.ts` 与 Prompt Center 槽位 `ai-sdk.minimal.runtime` | P4a      | Core Platform Eng  | `pnpm build:packages`、`typecheck`、7 沙箱环境矩阵单测全绿                  |
| **P4b-2** | **Sidecar 三根杠杆**：实现 `runtime-meter.ts`、`bash.ts` 可配置超时上限与动态描述、`projection-prune.ts`（`prune_context` + `lastGoodOverlay` 回滚）及 `overflow-only` 压缩触发                                                                                  | P4b-1    | Sidecar Eng        | `pnpm sidecar:test`、`sidecar:typecheck`、`audit:sidecar-architecture` 全绿 |
| **P4b-3** | **UI、同步、i18n 与 CLI**：扩展 `useThreadEngineMode` / `EngineModeSelect`（按引擎展示「标准 / 极简」）、设置页 `ai-sdk` 运行时卡片、上下文裁剪反馈、中英双语 i18n、CLI 开关与 changeset                                                                         | P4b-2    | Frontend / CLI Eng | 同目录组件测试、`lint:i18n`、`lint:static-export`、桌面冒烟走查通过         |
| **P4c**   | **真题回放验证**：运行 `scripts/bench/coding-replay` 4 路对照，产出证据账本并决定后续默认策略（是否把 Meter 下放 `enhanced`、是否推荐前沿模型使用 `minimal`）                                                                                                    | P4b-3    | Eval / Runtime Eng | 证据账本落盘，验证 G1 & G5 指标                                             |

---

## 11. 风险与缓解

| 风险                                                                                     | 影响                    | 概率 | 缓解措施                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------- | ----------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **中低档 / 本地小模型误开极简模式导致质量下降**（Freehand 论文证实弱模型上反转 −5~7 pp） | 用户感觉内置 Agent 变笨 | 中   | 默认保持 `enhanced`；极简模式说明明确标注「面向前沿推理模型，小模型建议使用标准模式」；保留 `overflow-only` 兜底摘要                                                                                                                      |
| **`prune_context` 频繁修改靠前消息导致 Prompt Cache 命中率下降**                         | 短/中任务费用反升       | 中   | 提示词与工具说明建议仅在子任务结束或日志/图片超过数千 token 时批量裁剪；通过 `ai_sdk.runtime_meter.injected` 观测缓存命中率并在 P4c 回放实测                                                                                              |
| **某兼容端点拒绝编辑后的工具结果或末尾 user Meter 消息**                                 | 单步 HTTP 400           | 中   | `lastGoodOverlay` 自动无感回滚 + Meter 合并相邻 user 消息；覆盖 Anthropic/OpenAI/Gemini/OpenAI-Chat 四协议单测                                                                                                                            |
| **与并发工作树中其他会话的 K2 / `build-options.ts` 改动冲突**                            | 合并冲突或误带文件      | 高   | 严格按 `concurrent-tree-safety` 与 Working Rule 8 执行，拆小模块（新增 `lib/claude/ai-sdk-engine-mode.ts`、`sidecar/src/shared/runtime-meter.ts`、`sidecar/src/context/projection-prune.ts`），把对 `build-options.ts` 的改动压到最小接缝 |

---

## 12. 决策定稿记录（Decisions Locked, 2026-12-13）

以下 8 项细节均已由使用者通过交互评审逐条拍板确认：

| 编号   | 决策项                      | 定稿方案                                                                                                                             | 关键约束 / 备注                                                                                                                                                  |
| ------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Q1** | 模式枚举契约                | **扩展三值 `EngineMode = "enhanced" \| "pure" \| "minimal"`**                                                                        | 官方引擎仅开放 `enhanced`/`pure`（增强/纯净）；`ai-sdk` 仅开放 `enhanced`/`minimal`（标准/极简）；合入既定 K2 批次，0 次 Dexie 迁移                              |
| **Q2** | L1 常驻工具面               | **`bash` + `read`/`edit`/`write` + `ask_user` + `prune_context`（+ 按需 `ToolSearch`）**                                             | 4 档沙箱与 `scratchWorkspace` 自动透明映射 `sandbox_bash`/`sandbox_edit`/`sandbox_write`；Plan 档与未信任目录自动提升只读 `grep`/`glob`；彻底去掉「禁 bash」规则 |
| **Q3** | L2 内置扩展与 MCP           | **全量进 L2 经 `ToolSearch` + `call_deferred_tool` 零前缀按需发现**                                                                  | Turn 1 零常驻 schema 税，调用时完整经过权限闸门、Workspace Confinement 与钩子                                                                                    |
| **Q4** | 提示词与上下文保留          | **`ai-sdk.minimal.runtime`（~250 词）+ 选中 Character 的 `systemPrompt` + 受信任目录 `AGENTS.md`/`CLAUDE.md` + 1–2 行环境/沙箱事实** | 仍跳过 `memory`/`continuity`/`retrieval`/`project-goal` 自动检索、Persona 装饰段、A2UI/Canvas 视觉提示段与 `COMPACT_HANDOFF_PROMPT`                              |
| **Q5** | Runtime Meter 默认范围      | **仅 `minimal` 默认开启，`enhanced` 作为设置可选项**                                                                                 | 请求级尾部投影保持静态前缀稳定，未知定价隐藏 `$` 字段，`minimal` 下剥离 `verificationBudget` 说教文案                                                            |
| **Q6** | `bash` 超时与后台工具       | **`minimal` 默认上限 60 分钟（最高可配 24h）；`bash_output`/`kill_shell`/`list_shells` 进 L2**                                       | 始终受 `RunBudgetGuard.deadlineAt` 与 Cancel 进程组强杀约束；后台默认依赖 `notify: "on_exit"` 自动回调                                                           |
| **Q7** | `prune_context` 与压缩 / UI | **`minimal` 默认 `compaction.trigger = "overflow-only"` + UI 轻量裁剪提示**                                                          | 真超窗触发一次 `hybrid` 保底摘要；UI 显示一行轻量裁剪回落提示且不删任何原始消息卡片；400/422 自动回滚至 `lastGoodOverlay`                                        |
| **Q8** | 落地节奏                    | **先完成方案定稿与 ADR-0268 / P4 文档修订，待使用者下达指令后再启动编码**                                                            | 不阻塞后续独立小 PR 接入外部 `freehand acp` 对照预设                                                                                                             |

---

## 13. 评审记录与行动项

### 评审记录

| 日期       | 评审人 / 角色                 | 结论         | 备注                                           |
| ---------- | ----------------------------- | ------------ | ---------------------------------------------- |
| 2026-12-13 | 使用者（Product / Tech Lead） | **Approved** | Q1–Q8 全部逐项拍板确认，随后已收到完整实施指令 |

### 待办事项（TODOs）

| 编号 | 事项                                                                             | 责任角色                               | 截止日期（DDL） | 状态                                                                                                   |
| ---- | -------------------------------------------------------------------------------- | -------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------ |
| T1   | 逐项拍板 Q1–Q8 设计细节                                                          | Product / Tech Lead                    | 2026-12-13      | Done                                                                                                   |
| T2   | 修订 ADR-0268（中英文）与 `docs/plans/2026-12-06-coding-daily-driver.md` P4 章节 | Tech Lead                              | 2026-12-13      | Done                                                                                                   |
| T3   | 按指令启动 P4a + P4b 编码、同目录单测、i18n 与 K2 契约包构建                     | Agent Runtime / Sidecar / Frontend Eng | 2026-12-20      | 本地实现与测试已完成，K2 对外发布待协调                                                                |
| T4   | 运行 `scripts/bench/coding-replay` 4 路回放并提交证据账本                        | Eval / Runtime Eng                     | 2026-12-22      | [离线证据已记录](../evidence/2026-12-13-ai-sdk-minimal-mode-replay.md)，真实模型、端点和费用上限待确认 |

---

## 14. 参考证据与源码路径

- ADR-0268 与原计划：`docs/content/docs/zh/adr/0268-daily-coding-drives-official-harnesses-through-one-converged-loop.md`、`docs/plans/2026-12-06-coding-daily-driver.md`
- 引擎模式与会话选择：`packages/agent-contracts/src/engine-mode.ts`、`lib/claude/engine-mode-options.ts`、`lib/agent/session-runtime-choice.ts`、`components/chat/composer/thread-engine-mode-control.tsx`、`components/agent/mode/engine-mode-select.tsx`
- 沙箱与发送选项解析：`lib/claude/build-options.ts`、`lib/claude/ai-sdk-engine-mode.ts`、`lib/sandbox/binding.ts`、`lib/sandbox/session-runtime.ts`
- Sidecar `ai-sdk` 执行与工具：`sidecar/src/runtimes/ai-sdk/index.ts`、`sidecar/src/tools/adapters/ai-sdk.ts`、`sidecar/src/tools/adapters/ai-sdk-tool-search.ts`、`sidecar/src/policy/tool-search.ts`、`sidecar/src/tools/builtin/core-files/bash.ts`、`sidecar/src/tools/middleware/file-checkpoint.ts`、`sidecar/src/shared/verification-budget.ts`、`sidecar/src/context/strategies.ts`、`sidecar/src/context/tool-message-pairing.ts`
- 定价与提示词中心：`lib/usage/pricing.ts`、`lib/prompts/catalog.ts`、`lib/agent/prompts/ai-sdk.ts`
- 回放基准：`scripts/bench/coding-replay/run.mjs`、`scripts/bench/coding-replay/tasks.json`
- 外部参考：`microsoft/FreeHand` (`v0.1.5`)、`arXiv:2612.02442v2`
