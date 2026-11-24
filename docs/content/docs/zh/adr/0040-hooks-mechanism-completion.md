---
title: ADR-0040 — Hooks 机制完善
description: "为 Claude Agent SDK、Codex、OpenCode 与外部 Agent 定义统一、根据可用能力选择行为的生命周期 Hook 架构，覆盖原生处理器、失败策略、PII 门禁、递归限制和规范审计事件。"
---

# ADR-0040 — Hooks 机制完善

**状态：** 已接受（2026-06-01），修订于 2026-08-06、2026-08-21、2026-09-17、2026-11-24 **研究记录：** `docs/research/hooks-agent-fleet-gap-analysis-2026-08-06.md`

## 背景

Cognia 历史上有两套部分重叠的系统：

- TypeScript 进程内的产品/插件 Hook；
- 从 `settings.json` 加载、兼容 Claude Code 的生命周期 Hook。

生命周期实现又分散在 Rust 兼容运行时、Node sidecar 的 SDK 事件和各外部 Agent 适配器中。这造成部分内置事件重复执行、事件目录静态且不完整、处理器支持不一致，以及出站数据保护和审计不完整。

2026-08-06 的复核依据上游一手资料，检查了固定版本 Claude Agent SDK `0.3.220`、本机 Codex `0.145.0` 和 OpenCode SDK `1.17.13`。Claude 暴露 31 个 Hook 事件；本机 Codex schema 证明 11 个。仅凭 provider 名称或版本字符串，不能证明运行时能力。

## 决策

### 一个语义核心，每条运行时路径只有一个执行者

所有原生事件先归一化为 Cognia 的规范 Hook envelope。匹配、决策、策略、脱敏、诊断和审计共用一套语义契约，但每条运行时路径只有一个执行者：

| 运行时路径 | 执行者 | 原因 |
| --- | --- | --- |
| 内置 Claude Agent SDK | Node sidecar 中的 SDK 原生 Hooks | SDK 提供完整事件与决策契约；Rust 不得预执行同一事件。 |
| Rust 兼容/外部桥接 | 通过类型化命令调用 Rust Hook 运行时 | 外部适配器已解析 provider 协议，并复用统一的设置与信任边界。 |
| 产品/插件 Hooks | 现有 TypeScript 分发 | 它仍是独立的进程内扩展 API，不是第二套生命周期执行器。 |

内置 `UserPromptSubmit` 的 Rust 重复预执行已移除；SDK 原生 callback 是内置生命周期的唯一执行者。

### 能力协商

静态 provider manifest 只是安全上限，不代表运行时已经证明支持。有效能力取以下三者交集：

1. Cognia 审计过的事件和处理器目录；
2. 已安装运行时探测到的 schema 或 SDK surface；
3. 所选 runtime adapter 已实现的控制能力。

固定版本 Claude SDK 的 31 个事件为：

`PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`PostToolBatch`、`Notification`、`UserPromptSubmit`、`UserPromptExpansion`、`SessionStart`、`SessionEnd`、`Stop`、`StopFailure`、`SubagentStart`、`SubagentStop`、`PreCompact`、`PostCompact`、`PermissionRequest`、`PermissionDenied`、`Setup`、`TeammateIdle`、`TaskCreated`、`TaskCompleted`、`Elicitation`、`ElicitationResult`、`ConfigChange`、`WorktreeCreate`、`WorktreeRemove`、`InstructionsLoaded`、`CwdChanged`、`FileChanged`、`DirectoryAdded`、`MessageDisplay`。

Codex 安装会调用 `codex app-server generate-json-schema`，提取 `HookEventName`，并与 Cognia 审计过的 11 事件上限求交集。探测失败时不猜测，而是降级为没有可安装的 Codex 事件。

### 处理器契约

规范处理器类型为：

- `command`：本地子进程，从 stdin 读取事件 JSON；
- `http`：出站 HTTP POST；旧 `webhook` 继续作为读取兼容别名；
- `mcp_tool`：调用一个已声明的 MCP 工具；
- `prompt`：一次模型驱动的 Hook 判断；
- `agent`：有边界的模型驱动 Agent 任务。

设置页只展示有效运行时支持的可选项。未支持的类型必须给出明确原因，不能静默显示为可用。

### 失败与安全策略

用户自定义 Hook 在超时、进程失败、网络失败或原生 adapter 不可用时 fail-open，并产生可见诊断。`policyClass: "managed"` 的受管 Hook 在相同条件下 fail-closed。

任何 `http`、`webhook`、`mcp_tool`、`prompt` 或 `agent` 处理器接收本地文本前，Cognia 都会先对序列化 payload 脱敏，再执行深层残余 PII 检查。若仍检测到敏感内容，则阻止出站调用。

项目/本地范围设置仍必须通过 Rust 强制的可信工作区门禁。工作区不受信任或尚未同步时，只加载用户范围 Hook。

### 模型驱动处理器

原生处理器通过固定版本 Claude Agent SDK adapter 执行，并满足：

- prompt 注入 `<hook-origin depth="1" />`；
- 使用 `settingSources: []` 且不注册嵌套 Hooks，从结构上阻止递归；
- turn 上限：`prompt` 为 1、`mcp_tool` 为 2、`agent` 为 3；
- 共享 Hook budget governor（每个执行上下文默认上限 USD 0.25）；
- 工具收窄：`prompt` 不允许工具，`mcp_tool` 只允许指定 MCP 工具。

深度大于等于 1 时拒绝执行。预算耗尽时直接阻断，不启动未计费的模型 turn。

### 规范审计

每个匹配的处理器都会发出结构化规范 Hook 审计事件，至少包含：

- Hook id 与事件；
- provider 与处理器类型；
- 策略类别与结果；
- 延迟；
- 出站数据是否脱敏；
- 阻断原因或警告。

SDK 规范事件映射器将其持久化为 `kind: "hook"`、`phase: "completed"` 的事件。日志和 UI 提示只是投影，不是审计事实来源。

## 后果

- Settings.json hook现在可以跨越内置代理和三个外部代理发射;PreToolUse可以屏蔽所有路径上的工具。
- Project/local hook可用，但安全地被工作区信任封锁，Rust强制执行。
- 没有Dexie模式更改（信任表已经存在）。
- 局限性：外部代理工具在无`permission_request`的情况下自动执行只能被观察（通过`tool_use_start`），不能被阻挡——这是协议边界，需要文档记录而非绕过。

## 补充记录（2026-08-06）——版本化能力与执行归属

对于内置 Claude Agent SDK 运行轨，上述原始注入模型已被取代。Sidecar 现在负责 SDK 原生 hook 分发，因为只有该层能完整保留 SDK 按事件区分的输入、输出、并发和中止语义。Rust 仍负责外部 Agent 与兼容性命令的执行。每个事件实例只能有一个所有者；Rust host 不得先执行 `UserPromptSubmit`，再将同一 hook 注入 SDK。

Hook 支持被定义为版本化能力矩阵，而不是单一的全局事件或 handler 列表。固定版本的 Claude Agent SDK 与其 31 个公开事件做一致性校验。Codex 和 OpenCode adapter 只发布从已安装 runtime/client 中验证过的能力。TypeScript、Rust、CLI、Settings 和 Fleet 共享事件标识与一致性门禁，但保留每个 provider 特有的 matcher、超时、并发、阻断和输出语义。

不支持的 handler 和输出必须生成明确诊断，而不能静默忽略。旧的 `webhook` 设置仍可作为 Cognia HTTP handler 的兼容形式读取。所有出站 HTTP/模型/MCP 路径都必须经过共享 PII 门禁；持久化 trace 只保留脱敏后的输入、决策、耗时和错误。

- 内置生命周期 Hook 不再重复执行。
- 事件与处理器选项由运行时证据决定，不再依赖 provider 名称猜测。
- Claude 当前五种处理器均通过有预算、有审计的路径执行。
- 用户定制保持 fail-open，集中管理的策略保持 fail-closed。
- 出站 Hook 无法绕过 PII 门禁。
- 外部适配器保留各自协议入口，但汇聚到相同语义决策和信任规则。
- 旧设置中的 `webhook` 继续兼容；新配置统一写入 `http`。

## 一手资料

- [Claude Code Hooks 参考](https://code.claude.com/docs/en/hooks)
- [Claude Code 受管设置](https://code.claude.com/docs/en/managed-settings)
- [Claude Agent SDK TypeScript](https://github.com/anthropics/claude-agent-sdk-typescript)
- [Codex 高级配置：Hooks](https://developers.openai.com/codex/config-advanced/#hooks)
- [OpenAI Codex](https://github.com/openai/codex)
- [OpenCode](https://github.com/anomalyco/opencode)

## 修订 —— Agent 作用域、插件贡献与三 rail 对齐（2026-08-21）

本次为 ADR-0040 的扩展而非替代。起因是五个缺陷与一项能力缺口。

### 问题

1. **没有任何 agent 身份能到达 hook。** `AgentHookContext.agentId` 声明了却从未发送：`fireAgentHook` 不传它，`run_agent_hook` 没有对应参数，CLI firer 直接把上下文命名为 `_ctx`。队友轮次、计划步骤、连接器自动回复与普通聊天产生的载荷完全无法区分。SDK 自带的 `agent_type` / `agent_id` 只在 SDK-Task 子代理内部填充，无法承载 cognia 侧身份。
2. **插件无法贡献 lifecycle hook。** 没有 hooks 插件 API、没有 hook 注册表，`BUILTIN_HOOKS` 是硬编码数组。
3. **三套 matcher 实现互不一致。** sidecar 与 Rust 用非锚定正则；CLI 只按逗号切分并对回退正则加锚，于是作者写的 `"^Notebook"` 在桌面命中、在 CLI 静默落空。
4. **CLI 从来没有拿到过 SDK-native hooks。** `cli/src/runtime/protocol.ts` 把 `claude_send` 直接映射到 sidecar stdin，绕过 `src-tauri/src/claude/commands.rs` 的宿主注入，而 CLI 自己也从不注入 `sendOptions.hooks`。它唯一的引擎是简化版 `hook-runner.ts`，只接进 TUI 且从不解析 hook 的 stdout ——所以默认开启的 `auto-context-loader` 在该 rail 上静默失效，CLI 子代理与 headless 运行完全失明。
5. **八个 handler 字段类型里有、三个 runner 都没实现** —— `args`、`if`、`statusMessage`、`once`、`async`、`asyncRewake`、`shell`、`allowedEnvVars`。

### 决策

- **Agent 身份 = 封闭枚举 + 自由引用。** `HookAgentKind` 以 `agent_kind` 抵达 hook，`agent_ref` 承载具体 id。封闭是为了让 `agents` 选择器有一个可校验、可在设置面板枚举的域。
- **`HookGroup.agents` 是与 `matcher` 正交的第二个选择器。** `matcher` 按工具收窄，`agents` 按产生者收窄，两者取与，且对所有事件（含无 matcher 的事件）生效。缺省匹配全部，因此既有配置行为不变；**存在**选择器时永不匹配无身份的轮次，这是守卫类 hook 的安全方向。这是对同一份 settings.json 的 cognia 私有扩展，真正的 Claude Code 会忽略该键并因此无条件执行该组，设置面板已就地标注。
- **matcher 语义以 sidecar 为准**，因为它是内置 agent 所在的 rail，也是用户既有 Claude Code 配置的书写依据。`hooks/matcher-conformance.json` 由三个 runner 各自的测试断言，任何一侧漂移都会在该侧失败。
- **CLI 采用注入而非重写。** 它一次性解析合并后的配置（`cli/src/hooks/resolve-hooks-config.ts`）并注入 `sendOptions.hooks`，于是 CLI 轮次（含子代理与 headless）真正跑在 SDK-native 引擎上。只要存在可注入的分组，`hook-runner.ts` 即退场，且该判断源自同一次读取，二者不可能失步。
- **插件通过 `{ type: "plugin", pluginId, hookId }` handler 贡献。** 传输通道**不是** `host_rpc`：`answer_host_rpc` 是刻意的终点帧，在 Rust 内应答、从不转发给渲染端，且只分派 `jobs.*` 与 agent-session-store 方法。这也正是插件 `onPreCompact` 自诞生起就是死的原因 —— 它调用了一个从未注册的 `preCompact` 方法。本次改为镜像 `plugin_tool_exec` 往返：sidecar 发出 `plugin_hook_exec`，Rust 默认分支经 `SIDECAR_EVENT` 转发，渲染端应答，`claude_plugin_hook_response` 写回 stdin。`onPreCompact` 现已改走同一通道并真正生效。
- **该 handler 有两道独立的门。** 写进 `settings.json` 是用户授权；插件声明的 `hooks:chat-intercept` 是插件授权 —— 仅当绑定到可拒绝轮次的事件（`PreToolUse`、`UserPromptSubmit`）时才要求。其余一律 fail OPEN：插件缺失、已禁用、无该 hook、权限被拒、超时与抛错都归为 warning，绝不阻塞。
- **插件 hook 只有一个注册表。** `lib/plugin/registries/hook-registry.ts` 取代了「class 私有 Map + Zustand」这对同写异读、且启用判断不同的存储 —— 此前已禁用的插件仍会收到一半的 hook。启用状态从插件 store 读取而非镜像，因为缓存副本正是二者漂移的成因。
- **触发点：属于真正遗漏的补齐，不属于的诚实标注。** `lib/agent/plan/turn-driver.ts` 补上了兄弟 goal driver 早就有的 firer seam（阻塞会让计划**暂停**而非失败）；队友派发与 cognia 自己派发的子代理现在携带身份，后者并合成 SDK 仅为自家 Task 子代理发出的 `SubagentStart`/`SubagentStop`。桌面宠物主动消息、注意力雷达与纯文本降级通道 `runCompletionRail` **不覆盖** —— 它们使用渲染端 `LlmClient`，接入等于再造第四条 rail —— Hooks 设置面板已明确列出。
- **能力表恢复诚实。** `prompt` / `agent` / `mcp_tool` 在 sidecar 上确实可执行（`hook-native-executor.mjs`，带成本闸门与深度 1 递归上限），此前长期被报成不支持；而 CLI 自带的 runner 确实仅支持 command。
- **八个未实现的 handler 字段选择标注而非实现** —— 类型上标为休眠、配置真的携带时在表单中提示、并由一条 grep 各 runner 的测试钉住，将来任一 runner 真正消费它时会强制更新该清单。
- **`hook_audit` 落地到 traces。** sidecar 一直为每个命中的 handler 发出审计，adapter 却直接丢弃，导致「我的 hook 为什么没触发」在产品里无处可查。现在它会在既有 `/logs` → Traces 面板上产生 span。加了 `agents` 之后一个分组有两种落空方式，这一点更重要。
- **两份 `BUILTIN_HOOKS` 被互相钉住。** `hooks/builtin-hooks.lockstep.json` 由 TS 与 Rust 两侧测试断言；由于 `builtinHookOverrides` 按 id 索引，id 漂移还会让用户在某个 shell 上的启用/禁用选择变成孤儿。

## 修订 —— 工具级载荷携带 `tool_provenance`（2026-09-17）

工具级 hook 载荷（`PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`PermissionRequest`、`PermissionDenied`）现在携带 `tool_provenance`：`{ kind, source, declared_by }`，命名声明该工具的来源面与声明产物 —— `builtin`（`source: "cognia"`，`declared_by: "builtin-tools-data.json"`）、`plugin`（`source` = 从会话 `pluginTools` 清单解析出的插件 id，`declared_by` = 该插件的 `plugin.json` 路径）、`mcp`（`source` = server 名，`declared_by` = 声明它的配置文件 /`"settings"` / `plugin:<id>` 定位符）、`agent`（外部 agent 自有工具面上的裸名，`source` = 该 agent id；`declared_by` 缺席 —— agent 自己的配置不在我们手里）。该字段只含元数据 ——不含参数或密钥 —— 且当事件没有可解析的工具名时整个字段省略，hook 脚本必须容忍其缺席。

provenance 由拥有工具面的那一层解析，绝不由 Rust 解析：sidecar 在载荷序列化之前把它注入 `identifiedInput`（`sidecar/dispatch/tool-provenance.mjs`，与 `lib/claude/hooks/tool-provenance.ts` 互为镜像），数据来源为 `sendOptions.pluginTools`（每条目的 `manifestPath`）与 `sendOptions.mcpDeclaredBy`（`resolveSendOptions` 构建的按 server 定位表）；外部 agent 桥则把它附在原有经 `run_agent_hook` 发送的 `payload` 上。Rust 运行时保持纯透传 —— 它没有 registry 访问权，`fields` flatten 会原样保留该字段（由 `hooks/types.rs` 内 `#[cfg(test)]` 测试钉住）。

随附的 `tool-provenance-guard` 内置 hook（注册于两份 `BUILTIN_HOOKS` 目录与 lockstep 表，默认关闭）是该字段的第一个消费者：`COGNIA_DENY_TOOL_PROVENANCE` 选择器 `kind` / `kind:source` / `kind:source:declared`（对 `declared_by` 做子串匹配）可拒绝匹配的调用，满足 parity 计划"至少一个内置 hook 脚本消费该字段"的验收项。

## 修订 —— 受管作用域、Host 信任与统一失败契约（2026-11-24）

本次修订源于 2026-11-24 的缺口审计（F01–F36，`docs/evidence/2026-11-24-agent-hooks-gap-audit.md`）及其修复计划（`docs/plans/2026-11-24-agent-hooks-remediation.md`）。它取代前文关于失败策略、由 Rust 执行的可信工作区门禁、经模型执行 `mcp_tool` 以及 CLI 仅支持 command 的表述。计划按批次落地，本节记录各批次共同遵循的契约。

### 问题

1. **`policyClass: "managed"` 没有受管来源。** 任何作用域都能写它，包括项目文件。只有 sidecar 认这个字段，Rust 和 CLI 都忽略它。「集中管理的策略保持 fail-closed」描述的是一个并不存在的东西。
2. **作用域合并会整块替换。** Rust 浅合并会整体换掉 `hooks` 键，可信项目因此能让用户的 guard 消失。CLI 在任何信任检查之前就合并了项目层的 `builtinHookOverrides`。一个坏文件、一个坏插件 manifest 或一个坏事件条目，都会清空其他所有来源（F04、F13、F28）。
3. **信任分散在三份存储里，路径规范化也各不相同。** 三份分别是 renderer 的 Dexie 行、靠「发出即不管」推送维持的 Rust 进程镜像，以及 CLI 的 `~/.cognia/trusted-folders.json`。撤销可能丢失。headless Host 从不写入镜像，而它的交互发送又因为 `!isTauri()` 被当作网页而绕过了 Restricted Mode。重新信任一个目录，会清掉存在同一行里的配置和环境审批。CLI 不执行 Restricted Mode，配对端既读不到也无法授予 Host 的信任。
4. **几个 runner 互不一致。** sidecar、Rust 与 CLI 的失败处理、执行顺序和短路规则各不相同（F03、F10）。AI SDK 运行时忽略了 Rust 注入的 hooks（F14），CLI 的外部 Agent 则完全收不到 hooks（F05）。
5. **模型类 handler 没有边界。** `mcp_tool` hook 让一个嵌套模型去调用工具，并且挂上了全部已合并的 MCP server（F21）。Hook 的花费是一个没有预留的内存计数器，并行 handler 会超卖，配置的 timeout 也未生效（F22）。
6. **两个内置条目行为有误。** 默认开启的 `auto-context-loader` 会返回未受信项目的文本，首轮还可能返回两次，并且与指令加载器重复。`cost-quota-guard` 读取的 `tokensUsed` 没有任何生产者设置，所以永远放行（F01、F06）。

### 决策

- **受管作用域。** Cognia 读取 Claude Code 的受管设置：`managed-settings.json` 及同目录下的 `managed-settings.d/*.json`（macOS `/Library/Application Support/ClaudeCode/`、Linux `/etc/claude-code/`、Windows `C:\Program Files\ClaudeCode\`）。它的优先级最高，任何下层作用域都不能关闭其中的 hook，每个 runner 都按 fail-closed 执行。当前用户可写的文件不算受管，按用户作用域读取并给出诊断。`allowManagedHooksOnly` 与 `disableAllHooks` 沿用 Claude Code 的锁定语义：取最严格的值，且 `disableAllHooks` 不能卸载受管 hook。MDM 配置描述文件、HKLM 和服务端下发不在本次范围内。
- **`policyClass` 由来源推导，`failClosed` 由用户选择。** `policyClass` 不再从配置读取：受管作用域的条目和内置保护型 guard（PII、命令鉴权）为 `managed`，其余都是 `user`。用户作用域的 handler 可以写 `failClosed: true`，主动选择 fail-closed；项目或本地作用域写了这个键会被忽略并给出诊断。
- **按事件叠加合并。** 所有可信作用域的 handler 都会执行，按 (type、command 或 URL、matcher) 去重，与 Claude Code 读取这些文件的方式一致。下层作用域只能新增。`builtinHookOverrides` 只有在用户作用域里才能关闭内置条目，项目和本地作用域只能开启。每个来源独立加载、独立失败：坏文件、坏插件 manifest 或坏事件条目只丢弃该项本身并给出诊断，不影响同级。
- **所有 runner 共用一份失败契约。** managed 与 `failClosed` handler 在超时、启动失败、退出码不是 0 或 2、输出无效、或适配器不可用时一律阻断，每种阻断都带有可区分的理由：达到上限、数据未知、凭据被拒、检查失败或超时。用户 handler 在退出 2 或明确 deny 时阻断，其他失败只记为警告，回合继续。同一事件命中的 handler 并行执行，再按 deny > ask > allow 合并，任何 runner 都不短路。只带 `updatedInput`、没有决定的结果保持「未决定」，不会变成 `allow`（F20）。超时时，POSIX 结束整个进程组，Windows 结束整棵进程树；取消后不再接收迟到的输出。
- **Host 持有单一信任文件，在决策时读取。** `~/.cognia/trusted-folders.json` 是唯一的信任权威，同一台机器上的桌面和 CLI 共用；多用户 Host 按人分区各持一份。键是规范化路径（realpath），以 git 仓库根为准，子目录和 worktree 继承信任。Rust（hooks、sidecar 注入、worktree hooks）、renderer（Restricted Mode，经 Host 命令）和 CLI 都在做决定时读取这份文件。删除 Rust 镜像、`set_trusted_workspaces` 和 Dexie 中的信任标记。配置、环境和验收审批迁到各自的 Dexie 表，旧表直接删除、不做回填，因此用户需要重新信任一次。撤销在运行中回合的下一次工具调用时生效（工具门会重新读取文件，按 mtime 缓存），也在下一次 hook 派发时生效。headless Host 和 CLI 执行同一份 Restricted Mode 拒绝表。配对端通过 Host RPC 读取信任状态并申请授予，授予需要 Host 所有者权限。项目来源的 hooks、脚本和设置在未受信目录中一律不执行。指令文本（`AGENTS.md`、`CLAUDE.md`、`.cognia/instructions/`）不在信任边界之内，这与 Restricted Mode 现有的定义一致。
- **统一的 TypeScript 内核。** 匹配、合并、失败契约、command/HTTP handler 和结果映射从 `sidecar/src/hooks/` 移到 `packages/hooks-kernel`。这个包不含 `@/` 导入，并提供编译后的 `dist`，以满足 sidecar 的 `link:` 规则。sidecar 的 Claude SDK 与 AI SDK 运行时、CLI（内置路径、fallback firer、外部 Agent）都使用它。Hook 类型统一到 `packages/plugin-contract`。Rust 的 `cognia-hooks` 为非 Node 调用方保留，用 `hooks/matcher-conformance.json` 加一份失败契约夹具与内核保持一致。
- **覆盖范围以唯一的能力表为准。** 每个适配器在 manifest 里逐事件声明 hook 能力：observe、deny、ask、rewrite、inject，或附带原因的 unavailable。现有生成器把它写入 `protocol/agent-capabilities.json`，设置页、CLI `/hooks`、Fleet 和外部 Agent 能力都读取这一份。运行时探测结果按实例覆盖，并标为「探测」。AI SDK 运行时执行 `UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PostToolUseFailure`（`gate` 与 `mcpGate` 两处都接）、`Stop`、`StopFailure`、`SessionStart`、`SessionEnd` 和 `PreCompact`。受管 hook 无法执行时拒绝启动会话，并写明是哪条 guard、哪个 Agent。用户 guard 落在只能观察的入口时只做标注，不拒绝。Host 提供规范的 `tool_kind`，使内置 guard 能跨运行时匹配。
- **模型类 handler。** `mcp_tool` 不经模型，直接调用声明的那一个工具，只连接它所在的 server。`prompt` 只跑一轮，不带任何工具和 MCP server。`agent` 保留嵌套 query，其工具和 MCP 范围继承父运行的限制，PreToolUse 会拒绝不属于该 handler 类型的工具。每个模型类 handler 在发起 query 前从所在回合的运行预算中预留自己的上限，结束后按实际花费结算；未确认停止的按整笔预留计费。回合没有预算时，仍先预留 0.25 USD 的上限。配置的 timeout 就是 query 的截止时间。
- **内置条目。** 删除 `auto-context-loader`（两个条目）和 `cost-quota-guard`，额度交给 ADR-0243 的运行账本。保留 `pii-safety-guard`（prompt 与 tool）、`tool-provenance-guard` 和 `command-auth-gate`。内置脚本只从安装包的 `hooks/builtin/` 资源目录解析，该目录以 Tauri 目录映射声明，并由一道门禁校验。删除进程 cwd 回退，源码目录回退只保留在 debug 构建中。
- **设置写入。** 由唯一的 Host patch 命令写入 `hooks.<event>` 或 `builtinHookOverrides.<id>`，写入时携带期望的内容 revision，并持有进程锁和文件锁。不相交的字段自动合并，同一字段冲突时拒绝写入，读取失败时禁止写入。`fs_atomic` 为每次写入使用独立的临时文件，并保留原文件权限。
- **不保留兼容层。** 新语义直接取代旧语义。settings.json 的字段形状不变，因此不需要迁移。契约改动（`failClosed`、推导出的 `policyClass`、统一的 hook 类型、Workflow 的 run 与 attempt 身份）合并为一次 authoring kit 重新固定。

### 后果

- 项目再也不能移除或削弱用户或受管的 guard；在任何 shell 上，未受信目录里都不会执行项目来源的内容。
- 受管 hook 在每个 runner 上的执行方式相同，无法执行的地方会拒绝启动会话。
- AI SDK 运行时上的会话和 CLI 外部 Agent 都会执行设置型 hooks。
- 信任存储迁移后，用户需要重新信任一次自己的目录，并重新批准工作区配置和环境。
- 插件作者要等下一次 authoring kit 重新固定后，才能看到新的契约字段。
