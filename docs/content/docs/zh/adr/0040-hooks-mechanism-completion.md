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

- **受管作用域。** Cognia 读取 Claude Code 的受管设置：`managed-settings.json` 及同目录下的 `managed-settings.d/*.json`（macOS `/Library/Application Support/ClaudeCode/`、Linux `/etc/claude-code/`、Windows `C:\Program Files\ClaudeCode\`）。它的优先级最高，任何下层作用域都不能关闭其中的 hook，每个 runner 都按 fail-closed 执行。当前用户可写的文件，或能经由受管目录的上级目录（含该上级）之下任一目录替换的文件，不算受管，按用户作用域读取并给出诊断：否则以该用户身份运行的任何进程（包括 Agent 自己）都能把自己的条目声明为受管。受管文件无法解析时，`UserPromptSubmit` 与 `PreToolUse` 会被拦截，原因中写明文件路径，对应 Claude Code 拒绝启动；系统不允许读取的受管文件则跳过。`allowManagedHooksOnly` 与 `disableAllHooks` 沿用 Claude Code 的锁定语义：取最严格的值，且 `disableAllHooks` 不能卸载受管 hook。有一处刻意收紧：项目或本地作用域里的 `disableAllHooks` 会被忽略并给出诊断，因为这两个作用域只能新增（Claude Code 在这里会生效）。MDM 配置描述文件、HKLM 和服务端下发不在本次范围内。
- **`policyClass` 由来源推导，`failClosed` 由用户选择。** `policyClass` 不再从配置读取：受管作用域的条目和内置保护型 guard（PII、命令鉴权）为 `managed`，其余都是 `user`。用户作用域的 handler 可以写 `failClosed: true`，主动选择 fail-closed；项目或本地作用域写了这个键会被忽略并给出诊断。
- **按事件叠加合并。** 所有可信作用域的 handler 都会执行，顺序为受管、用户、项目、本地、插件、内置。设置文件按事件、matcher、agents、toolKinds 和完整 handler 配置去重，不区分对象键的顺序。请求头值仅在内存中参与比较。插件贡献的副本保留。下层作用域只能新增。`builtinHookOverrides` 只有在用户作用域里才能关闭内置条目，项目和本地作用域只能开启，受管作用域开启的内置条目保持开启。每个来源独立加载、独立失败：坏文件、坏插件 manifest 或坏事件条目只丢弃该项本身并给出诊断，不影响同级。每个分组都带有合并时赋予的 `source`，由它决定失败策略；Host 会替换调用方放进发送选项里的任何 `hooks` 值，因此文件和渲染层都无法自称某个来源。`hooks/source-merge-conformance.json` 同时约束 TypeScript 内核和 Rust `cognia-hooks` 的合并结果。
- **所有 runner 共用一份失败契约。** managed 与 `failClosed` handler 在超时、启动失败、退出码不是 0 或 2、输出无效、或适配器不可用时一律阻断，每种阻断都带有可区分的理由：达到上限、数据未知、凭据被拒、检查失败或超时。用户 handler 在退出 2 或明确 deny 时阻断，其他失败只记为警告，回合继续。同一事件命中的 handler 并行执行，再按 deny > ask > allow 合并，任何 runner 都不短路。只带 `updatedInput`、没有决定的结果保持「未决定」，不会变成 `allow`（F20）。超时时，POSIX 结束整个进程组，Windows 结束整棵进程树；取消后不再接收迟到的输出。
- **Host 持有单一信任文件，在决策时读取。** 唯一的信任权威是 `COGNIA_HOME`（默认 `~/.cognia`）下的 `trusted-folders.json`，形如 `{ "enforce": true, "folders": [...], "grants": {...} }`。每个条目带一个授予 ID，写入时生成，随条目一起删除，因此撤销后再次信任就是一次新的授予。每个写入方（桌面和 CLI）在读取、修改和发布期间都持有锁文件 `trusted-folders.json.lock`，一方确认过的决定不会被另一方覆盖。同一台机器上的桌面、CLI 和所有 Agent 运行共用这一份。键是真实路径（realpath）。一个目录被它自己、它的祖先或它所在的主仓库根覆盖：worktree 经 common dir 继承，submodule 是独立仓库，位于 home 目录或其上层的 `.git` 不予理会。文件无法解析或不是 JSON 对象时，所有目录都受限，写入也被拒绝，直到文件修好为止。`hooks/workspace-trust-conformance.json` 同时约束 Rust `cognia_hooks::trust` 和 CLI 的这些规则。`enforce` 取代应用设置 `workspaceTrust.enabled`：每个 runner 都读取它，设置页通过 Host 命令写入。`promptOnSwitch` 仍是应用设置，聊天信任门现在会按它执行。renderer 调用 `workspace_trust_{status,status_list,get,grant,revoke,set_enforce}` 时显式发往执行工作的 Host（`callHostAdmin("execution", …)`：选中的远程 Host，否则为本机），因为路由 transport 会拒绝目标不明确的 host-admin 调用。这六个命令都在 host-admin 平面上，需要 `host.admin`，因此配对的所有者设备可以读取并授予它所驱动的 Host 的信任。无法回答的 Host 一律视为受限，例如纯浏览器，或不具备所有者身份的设备。多用户 Host 仍只有这一份文件：按人分区的回合不带工具，按人分区的文件没有可约束的对象。删除 Rust 镜像、`set_trusted_workspaces`、该应用设置和 Dexie 信任表。配置、环境和验收审批迁到 `workspaceApprovals`（schema v265，访问层 `lib/workspace/approvals.ts`）。`trustedWorkspaces` 直接删除、不做回填，用户需要重新信任一次。审批只在 Host 信任该目录时才能写入，不受信时读取结果为空，并绑定到写入时的授予 ID：无论在何处、由哪个 runner 撤销信任，此后再次信任该目录都不会恢复旧审批。撤销在运行中回合的下一次工具调用时生效：在两个运行时以及强制的 PreToolUse hook 中，sidecar 都会在审批前后向 Host 询问 `cwd` 和每个附加目录（经 host RPC 的 `workspaceTrust.check`，由桌面 supervisor 和 CLI 分别回答），此后丢弃项目和本地 hook 分组。Rust 存储按 (mtime, length) 缓存文件，Host 不回答时一律受限。headless Host 和 CLI 执行同一份 Restricted Mode 拒绝表，即 `lib/workspace/restricted-mode.json` 加上会修改内容的内置工具。项目来源的 hooks、脚本和设置在未受信目录中一律不执行。指令文本（`AGENTS.md`、`CLAUDE.md`、`.cognia/instructions/`）不在信任边界之内，这与 Restricted Mode 现有的定义一致。编辑器 LSP 平面在本应用做出变更后立即重新读取，在别处（CLI 或其他设备）做出的变更 10 秒内生效（窗口重新获得焦点时立即生效），切换 Host 时也会重新读取；崩溃后的重启由它决定，目录已失去信任的服务器不会重新启动。
- **统一的 TypeScript 内核。** 匹配、合并、失败契约、command/HTTP handler 和结果映射从 `sidecar/src/hooks/` 移到 `packages/hooks-kernel`。这个包不含 `@/` 导入，并提供编译后的 `dist`，以满足 sidecar 的 `link:` 规则。sidecar 的 Claude SDK 与 AI SDK 运行时、CLI（内置路径、fallback firer、外部 Agent）都使用它。Hook 类型统一到 `packages/plugin-contract`。Rust 的 `cognia-hooks` 为非 Node 调用方保留，用 `hooks/matcher-conformance.json` 加一份失败契约夹具与内核保持一致。
- **覆盖范围以唯一的能力表为准。** 每个适配器在 manifest 里逐事件声明 hook 能力：observe、deny、ask、rewrite、inject，或附带原因的 unavailable。现有生成器把它写入 `protocol/agent-capabilities.json`，设置页、CLI `/hooks`、Fleet 和外部 Agent 能力都读取这一份。运行时探测结果按实例覆盖，并标为「探测」。AI SDK 运行时执行 `UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PostToolUseFailure`（`gate` 与 `mcpGate` 两处都接）、`Stop`、`StopFailure`、`SessionStart`、`SessionEnd` 和 `PreCompact`。受管 hook 无法执行时拒绝启动会话，并写明是哪条 guard、哪个 Agent。用户 guard 落在只能观察的入口时只做标注，不拒绝。Host 提供规范的 `tool_kind`，使内置 guard 能跨运行时匹配。
- **能力表的形状。** 每个入口（一种外部协议，或 Cognia 自己的运行时 `claude-agent-sdk`、`ai-sdk`）逐事件列出 hook 在那里能产生的效果（`observe`、`deny`、`ask`、`rewrite`、`inject`），没有效果时给出原因键。它还声明 `toolGate`：每次工具调用都经过可拒绝的接缝（`every-call`）；适配器可以被要求逐次询问（`forceable`）；只有 Agent 本来就会询问的调用才经过接缝（`approval-requests`）；或者完全没有（`none`）。另外写明由谁执行 hooks（`sdk`、`host`、`provider`）。行里没有列出的事件即没有接缝。协议行写在各适配器 manifest 里（`hostBridgeHookEffects`），Cognia 自己的写在 `lib/ai/agent/execution/hooks/entry-point-effects.ts`，生成器把两者写入 `protocol/agent-capabilities.json`。
- **外部 Agent 自己无法执行的受管 hook（D24）。** 连接时 Host 查询对该 Agent 生效的受管事件（桌面端用 `managed_hook_events`，CLI 用它的 hook plane）。每个事件都必须在该入口触发，guard 事件（`PreToolUse`、`UserPromptSubmit`、`PermissionRequest`）还必须能在那里拒绝。`forceable` 行上的受管 `PreToolUse` 会让 Agent 以 hook 检查模式启动：OpenClaude 不再自行批准调用，Pi 的扩展把 `allow` 换成 `check`，OpenCode V2 的规则把除 Cognia 自有工具以外的 `allow` 换成 `ask`。这类询问标记为 `hookCheck`，hooks 通过后由 Host 直接批准，不打扰任何人。只有以 hook 检查模式启动的 Agent 才能这样标记询问。`approval-requests` 或 `none` 行上的 Agent 在启动前被拒绝（`managed_hook_unenforceable`），并逐条写明事件和原因。Codebuff 被拒绝：它的 SDK 只询问本来就会询问的调用。Claude Code Agent 自己读取并执行受管设置，因此豁免。受管设置在连接时读取，修改从 Agent 下一次连接起生效。在宿主桥上，`UserPromptSubmit` 可以拒绝提示词，或给发给 Agent 的内容追加上下文。一次工具调用先执行 `PreToolUse`，再执行 `PermissionRequest`（会等待结果，可以拒绝）；hook 检查询问不问任何人，所以跳过 `PermissionRequest`。
- **替外部 Agent 运行的 Cognia 工具也执行设置型 hooks。** 向外部 Agent 提供 Cognia 工具的 tool host 像对待内置 Agent 的调用一样把关每次调用：桌面端是 sidecar 的 tool host（Host 把该目录的生效 hooks 注入租约），CLI 是它的 tool-host broker。`PreToolUse` 在插件 hooks 之后执行，可以拒绝、改写、代为批准普通询问或强制询问。`PostToolUse` 或 `PostToolUseFailure` 可以改写或补充结果，`PreToolUse` 追加的上下文随该次调用的结果交给 Agent。配对设备在自己机器上运行的租约不执行 Host 的 hooks。
- **能做决定的 plugin handler 需要拦截权限。** settings.json 中 `plugin` 类型的 handler，在其结果能改变运行的每个事件上都要求插件声明 `hooks:chat-intercept`：即 Claude Agent SDK 行中效果超出 `observe` 的事件，以及能力表没有列出的任何事件。此前只有 `PreToolUse` 和 `UserPromptSubmit` 有此要求。缺少权限时绑定被拒绝并给出可见原因，不会以观察方式运行。`ctx.hooks.requiresInterceptPermission` 按同一规则回答。
- **模型类 handler。** `mcp_tool` 不经模型，直接调用声明的那一个工具，只连接它所在的 server（`sidecar/src/mcp/client/call-tool.ts`，仍经过内容安全和 worker 准入）。`prompt` 只跑一轮，不带任何工具和 MCP server。`agent` 保留嵌套 query，其工具和 MCP 范围与父运行相同，PreToolUse 会拒绝该 handler `allowedTools` 之外的工具。每个模型类 handler 在发起 query 前预留自己的上限，结束后按实际花费结算；未确认停止的按整笔预留计费。一次预留拿走全部剩余额度，期间到达的兄弟 handler 等它结算后再读余额，不会读到同一份余额（`sidecar/src/shared/hold-pool.ts`）。预留来自两个池：hooks 的 0.25 USD 上限，以及回合的 token 预算，回合自身的模型请求也从后者计费。配置的 timeout 就是 query 的截止时间：默认 `prompt` 和 `mcp_tool` 为 30 s、`agent` 为 60 s，上限 600 s。
- **命令怎样运行由一张表规定。** `hooks/runner-conformance.json` 为 TypeScript 内核和 Rust runner 统一规定：事件的 matcher 读取哪个输入字段、超时（同步命令默认 5 s、上限 30 s；`async` 命令默认和上限都是 600 s）、工作目录，以及截止时间结束什么。Host 信任会话目录时命令在该目录运行，否则在用户主目录运行，仓库自带的配置因此不会借用户的 hook 执行；目录已不存在时命令不启动。命令自成进程组（POSIX）或进程树（Windows），超时、取消和 `async` 命令的截止时间都会结束整棵树，迟到的输出被丢弃。已取消的运行不会启动 plugin handler，正在等待的按 aborted 结束。Rust 的 matcher 改用 `fancy-regex`，lookahead 与反向引用的匹配和 JavaScript 一致。Rust runner 只有截止时间、没有取消；它的 `\d`、`\w` 匹配 Unicode，JavaScript 只匹配 ASCII。
- **Hook 返回的内容在被任何地方看到之前统一做一次个人数据检查。** 内核的 `piiSafeHookDecision` 在决策被记录、显示为聊天提示或返回之前执行，sidecar、CLI 和桌面外部 Agent 平面都经过它。block 理由、附加上下文或改写后的输入输出中只要检测到脱敏门禁不允许外发的数据，整次调用按门禁理由阻断，上下文和两种改写全部丢弃。warnings 逐条脱敏，日志只保留 warning 的固定短语，审计理由和异步失败报告同样先脱敏。
- **插件根目录按其外层引号写入。** 插件命令通过根目录 token 引用自己的文件。收集器按 shell 的引号规则扫描命令：在引号外把安装目录整体加引号，在作者的引号内按该引号转义。于是 `"${CLAUDE_PLUGIN_ROOT}/scripts/my hook.sh"` 仍是一个参数，目录里的空格、引号或 `$` 不会拆分参数、被展开或提前结束引号。`hooks/plugin-root-binding.json` 同时约束 CLI 和桌面的收集器。Windows 上 Rust runner 与 Node 的 `shell: true` 一样，把命令原文交给 `cmd.exe /d /s /c "<command>"`。Windows 根目录里的 `%` 原样写入，因为在加引号的 `cmd /c` 参数里没有办法让它保持字面。
- **生命周期事件由结算它的入口发出。** 外部 Agent 的会话只报告一次 `SessionStart`；`SessionEnd` 只在 Agent 自己报告、Host 关闭、删除或断开它，或者进程退出时发出。每轮以 `Stop` 结束，失败时改为 `StopFailure`，带 Claude 的 `error` 词表和 `error_details`；取消的回合两者都不发。每个 payload 都写明事件由 Agent 报告还是 Host 合成（`event_source`）；Agent 只通知 hooks 的事件在聊天提示里显示为仅观察。每个运行级 workflow hook 都在最后收到 `WorkflowHookRun`（`runId`、`attempt`、`source`，完成时另有 `outcome`）。`onWorkflowStart` 在执行器持有该运行后才发出，已结束或由别处持有的运行不发。恢复时复原的步骤报告 `source: "replay"`。执行器写下的每个终态都报告一次 `onWorkflowComplete`，取消也包括在内。Cognia 自己派出的子 Agent，无论走内置还是外部路径、是否抛错，都由 `SubagentStart` 和 `SubagentStop` 包住。手动 worktree 操作的 `WorktreeCreate` 与 `WorktreeRemove` 由 Host 自己的 `git_worktree_add` / `git_worktree_remove` 发出，桌面命令和配对端的 RPC 都调用它们，载荷与注册表相同（`base` 是 `WorkspaceBaseSpec`）。
- **工具种类。** `hooks/tool-kinds.json` 把各运行时的原生工具名、适配器声明的类别和 Cognia 自有的 `mcp__cognia-tools__` 工具映射到 ACP 的种类（`read`、`edit`、`delete`、`move`、`search`、`execute`、`think`、`fetch`、`other`）。声明的种类优先，除非它是 `other`；其次按原生名判定。内核和 Rust runner 执行同一组用例，工具事件带 `tool_kind`，组的 `toolKinds` 选择器与 `matcher` 并列，按种类收窄。`command-auth-gate` 选择 `execute`，因此守住每个 Agent 的 shell；用户 matcher 仍按原生名匹配。该表以 `hookToolKinds` 发布在 `protocol/agent-capabilities.json` 中。
- **Fleet 只支持 OpenCode 2。** 插件使用 OpenCode 2 的插件 API，安装为 `<config>/plugins/cognia-fleet.js`；在所有系统上 `<config>` 都是 `$OPENCODE_CONFIG_DIR`、`$XDG_CONFIG_HOME/opencode` 或 `~/.config/opencode`，OpenCode 2 无需修改配置即可加载。目标位置已有不是 Cognia 写的文件，或者 OpenCode 不是 2.x，都会拒绝安装；插件显式信任本地监听的证书。每条 prompt 用入队时确定的 OpenCode 消息 ID 投递。OpenCode 2 对同一会话里重复的 ID 只接收一次，且没有查询消息的方法，所以结果未知的投递用同一 ID 重发。每个租约有代次：任何租约的确认都会结算这条 prompt，较早租约的拒绝被忽略。无法确认投递或 ID 冲突的 prompt 在设置 → Fleet 中等待用户重发或丢弃。OpenCode 的表单无法通过插件 API 回答。
- **Fleet 的控制项跟随存活的实例。** OpenCode 的控制项按 Agent 与实例 pid 分别保存，两个 `opencode` 服务各自保留自己的控制项；一个实例 60 秒内没有轮询命令或发布公告，就失去控制项。Codex 的安装只有在转发脚本存在、与当前版本写出的内容一致且可执行时才显示为已安装。
- **Codex 的事件只有一张表。** `hooks/codex-hook-events.json` 列出 Codex 从 `hooks.json` 运行的 14 个事件，每项写明 Cognia 对应事件（`PreModelRequest`、`PostModelRequest`、`Interrupt` 没有对应）和 Fleet 的转发方式。Fleet 安装器、Hook 运行时清单和插件转换都读这张表。由于 Codex 的 schema 用 camelCase 拼写事件名，探测比较时忽略大小写。能力表在 `hookRuntimeVersions` 中记录它对应的 SDK 版本，设置页按能力表显示每个事件在各入口上的作用。
- **每条已配置条目都有稳定 id，每次触发都报告每一条。** 条目是某个事件的某个分组中的一个处理器。它的 id 是 `hk_` 加上规范 JSON 的 FNV-1a 64 位哈希，规范 JSON 包含事件、分组的来源、origin 与选择器，以及去掉 header 值的处理器。内核与 Rust 运行器同算，由 `hooks/entry-id-conformance.json` 固定。每次触发为每条条目报告一条记录：`unmatched` 及其选择器、`skipped` 及其原因，或 `ran`，并附带它的决定以及决定是否生效。是否生效由知道事件在何处运行的读取方按能力表中该入口的格判断。记录不含 Hook 输出，也不含 origin 路径，全部落为追踪 span。Rust 运行器逐个读取处理器，读不了的那个报告为 invalid，不再连带丢掉整个分组。
- **CLI 的 `/hooks` 面板列出实际运行的内容。** 它通过 CLI 运行器所用的同一个解析器读取 Hook（受管、用户、项目、本地、插件和内置），每条条目一行并以其 id 标识，同时说明每个事件在 CLI 所驱动 Agent 上的作用。
- **内置条目。** 删除 `auto-context-loader`（两个条目）和 `cost-quota-guard`，额度交给 ADR-0243 的运行账本。保留 `pii-safety-guard`（prompt 与 tool）、`tool-provenance-guard` 和 `command-auth-gate`。内置脚本只从安装包的 `hooks/builtin/` 资源目录解析，并由一道门禁校验。由于 Tauri 不能混用数组与映射两种资源写法，该目录以资源 glob `../hooks/builtin/*.mjs` 声明，打包后位于 `_up_/hooks/builtin`。删除进程 cwd 回退，源码目录回退只保留在 debug 构建中。内置脚本在 runner 自身的运行时上执行，即 sidecar 所用的 Node 或 CLI 二进制本身，从不使用 `PATH` 上找到的 `node`；探测 `node` 只用于诊断用户 hooks。
- **设置写入。** 由唯一的 Host 命令 `patch_claude_settings` 写入某个作用域文件中的 `hooks.<event>` 或 `builtinHookOverrides.<id>`。每个字段都携带调用方读到的值，因此 revision 按字段校验。Host 持有进程锁和 `~/.cognia/locks/` 下的文件锁，并重新读取文件：不相交的字段自动合并，读取后被改动过的字段会让整个 patch 被拒绝，无法按设置解析的文件一律不写。删除整份文档的写入命令，`env` 写入也使用同一组锁。编辑器、内置开关、Fleet 安装器和设置导入都按字段 patch；面板在读取成功前保持锁定，冲突时提供重新加载。`fs_atomic` 为每次写入使用独立的临时文件并保留原文件权限，同一进程内对同一文件的漂移检查到发布全程串行。
- **不保留兼容层。** 新语义直接取代旧语义。settings.json 的字段形状不变，因此不需要迁移。契约改动（`failClosed`、推导出的 `policyClass`、统一的 hook 类型、Workflow 的 run 与 attempt 身份）合并为一次 authoring kit 重新固定。

### 后果

- 项目再也不能移除或削弱用户或受管的 guard；在任何 shell 上，未受信目录里都不会执行项目来源的内容。
- 受管 hook 在每个 runner 上的执行方式相同，无法执行的地方会拒绝启动会话。
- AI SDK 运行时上的会话和 CLI 外部 Agent 都会执行设置型 hooks。
- 无法被要求执行受管 hook 的外部 Agent 在启动前就被拒绝。在设有受管 `PreToolUse` guard 的机器上，除 Claude Code、OpenClaude、Pi 和 OpenCode V2 以外的外部 Agent 都会被拒绝。
- 信任存储迁移后，用户需要重新信任一次自己的目录，并重新批准工作区配置和环境。
- 关闭信任强制对整个 Host 生效：包括 CLI 和每一次 Agent 运行，而不仅是桌面自己的发送。
- 纯浏览器或不具备所有者身份的配对设备会把所有目录都视为受限。
- 插件作者要等下一次 authoring kit 重新固定后，才能看到新的契约字段。
- `async` 命令 hook 到 600 s 会被结束；Claude Code 从不结束它们。
- 未受信目录中的命令 hook 在用户主目录运行，依赖相对路径的 hook 只在 Host 信任该目录时有效。
- 模型类 hook 在报告花费之前按预留计费，从不报告的停止会用掉全部剩余上限。
- workflow hook 多收到一个参数；Python 插件收到的是打包成数组的参数，会多出一个元素。
- 配对端添加或移除的 worktree 在 Host 上触发 hooks，载荷中的 `base` 取代 `base_ref`。
- Fleet 不再安装到 OpenCode 1。无法确认投递的 OpenCode prompt 会等待用户处理，而不是发送两次。
- 由较早版本写入的 Codex 安装在重新安装前显示为过期。
- 每次触发都会记录该事件的所有已配置条目（包括未匹配的），因此追踪量随已配置 Hook 的数量增长。
- 在 Host 的运行器上，读不了的处理器现在按其来源策略失败，受管来源的会阻断；以前整个分组会被静默跳过。
