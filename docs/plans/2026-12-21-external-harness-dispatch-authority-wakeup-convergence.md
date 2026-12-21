# 外部 Harness（Codex / Pi / OpenCode / External Claude Code）多 Agent 派发、权限收口、MCP 过滤代理与后台唤醒根治技术方案

- **状态**：Implemented & Verified（Phase 1–4 全部落地，单测与各项门禁均已通过；并已完成独立 `reviewer` 对抗审查与全部 13 项实锤问题修复）
- **日期**：2026-12-21
- **基线提交**：`dev` @ `f18db456e8`
- **深度等级**：Heavy（横跨 Next.js 前端 Hooks、共享 TS 内核、Node Sidecar MCP Tool Host 与上游代理、外部 Agent 协议适配器、Dexie/WorkSubmission 账本、Host Brain 无头运行时、Squads 多智能体编排与安全/权限边界）
- **关联 ADR**：
  - [ADR-0125 Durable work submission](../content/docs/en/adr/0125-durable-work-submission.md)（源码注释中亦写作 `ADR-0123`）
  - [ADR-0198 A run's capabilities are granted, not patched](../content/docs/en/adr/0198-a-runs-capabilities-are-granted-not-patched.md)
  - [ADR-0217 Agent integrations are packages behind host ports](../content/docs/en/adr/0217-agent-integrations-are-packages-behind-host-ports.md)
  - [ADR-0224 An always-on host is a peer the user brings](../content/docs/en/adr/0224-an-always-on-host-is-a-peer-the-user-brings.md)
  - [ADR-0227 Agent changes integrate through one host queue](../content/docs/en/adr/0227-agent-changes-integrate-through-one-host-queue.md)
  - [ADR-0243 A run acts for someone and says who](../content/docs/en/adr/0243-a-run-acts-for-someone-and-says-who.md)
  - [ADR-0248 A person is never queued behind automated work](../content/docs/en/adr/0248-a-person-is-never-queued-behind-automated-work.md)
  - [ADR-0249 A background job's completion reaches the agent](../content/docs/en/adr/0249-a-background-jobs-completion-reaches-the-agent.md)
  - [ADR-0250 The runtime is a headless kernel the desktop embeds](../content/docs/en/adr/0250-the-runtime-is-a-headless-kernel-the-desktop-embeds.md)
  - [ADR-0252 A room talks, a Squad works, a delegation promises](../content/docs/en/adr/0252-a-room-talks-a-squad-works-a-delegation-promises.md)
  - [ADR-0268 Daily coding drives the official harnesses through one converged loop](../content/docs/en/adr/0268-daily-coding-drives-official-harnesses-through-one-converged-loop.md)
- **安全与隐私影响**：High（涉及 `RunAuthorityV1` 跨引擎收窄、外部协议 fail-closed 能力协商、自动化回合无用户手势授权、Host 侧 MCP Tool Host 审批桥、工作区 worktree 隔离与出站 PII / 个人可见性门禁）

> **证据分级约定**：文中事实严格区分四类标记——**Confirmed**（已在 2026-12-21 当前仓库源码、测试与 `git log` 中经 4 轮独立只读对抗复核确认）、**Inferred**（由 Confirmed 事实直接推导的运行时后果）、**Proposed**（本次设计的目标架构与接口契约）、**Open**（开工前需确认的窄实施参数）。

---

## 执行摘要（Executive Summary）

- **要解决什么**：彻底根治外部 Harness（Codex、Pi、OpenCode、外部 ACP Claude Code、A2A 等）在 Cognia 中暴露的 4 组结构性断口——**4A（后台任务完成唤醒）**、**4B（`launchChildRun` 跨引擎权限/能力授权）**、**4C（Squad `team_delegate` 外部派发隔离与回流）**、**雷 7（受限 MCP Server 直接抛错阻断外部会话启动）**，并打通 **Host 侧外部会话与 Squad 外部 Teammate 的 Cognia MCP Tool Host + 上游 MCP 过滤代理**。
- **为什么是结构性根因，而非零散 Bug**：4 个独立对抗式 `reviewer` subagent 交叉核查证实，上述问题源于 Cognia 长期并存的两套未收敛执行世界——**Host 权威账本世界（`builtin` sidecar）**与**客户端驱动/直连外挂世界（`external` / `host`）**——加上 ADR-0198 / 0243 / 0252 / 0268 迭代在接缝处遗留的半成品。复核期间除证实核心断口外，还新挖出 **5 个比原问题清单更致命的真实缺陷**：
  1. **【P0 · 4A】桌面端外部会话后台唤醒今天即 100% 失败**（`agent-chat-send.ts:3556–3559` 跳过 `acceptChatTurn`，`L3724–3731` 又硬要求 `durableReceipt`），且 `deviceLane` 不同步 `host` 外部配置导致 **Host Brain 反而错用 `builtin` sidecar 唤醒配对外部会话**；
  2. **【Critical · 4B】`LaunchChildRunInput.authority` 在 `squad` / `external` / `agent` 三路上对被启动的子运行自身全部静默失效**（`squad` 丢参、`external` 的 `enforceExternalRunAuthority` 只读 `inheritedAuthority` 跳过子行、`agent` 被 `resolveSendOptions` 覆盖）；
  3. **【P1 · 4C】A2A `waiting` 状态下 `action.team.delegate` 把未完成的 `active` 委派当成功放行（空 `result`）**，且 `continueParkedExternalJob` 恢复后永不回写 `useAgentTeamStore.delegations`，导致结果永久丢失、静默期 `whenDelegationSettles` 永久挂死；
  4. **【P1 安全 · 雷 7 伴生 Bug A】`resolvedMcpServerMapToAcpConfigs` 漏检 `disallowedMcpToolPatterns`**，导致配置了通配符禁用（如 `delete_*`）且能力缓存为空/过期时，桌面外部会话**静默放行未受限的 MCP Server（fail-open 安全绕过）**；
  5. **【P1 阻断 · 雷 7 伴生 Bug B】配对客户端只要启用了任意一个本地 MCP Server，发往配对 Host 外部配置的对话就会直接炸掉**（`agent-chat-external-turn.ts:1220, 1760` 在检查 `hostSelection` 前把客户端本地 MCP 塞进了 `executeOnRemoteHostAgent` → `remote-execute.ts:361` 必抛错）。
- **已拍板的 4 项架构决策（D1–D4）与雷 7 收敛方案**：
  - **D1（4A）**：桌面端 + Host Brain 统一外部自动回合驱动（扩展 `FrozenExecutionContext.externalDispatch` 实现外部幂等账本，新增 `HostExternalTurnRunner`，复用 `ChatSession.remoteExternalOwners` 零 Dexie 迁移消除 `deviceLane` 错轨，并将 `agent-chat-send-options` 纯逻辑下沉至 `lib/chat/`）。
  - **D2（4B）**：先修通 `LaunchChildRunInput.authority` 四目标对子运行自身的强制生效，再将 `launchChildRun` 的 `grants` 改为**子字段级 + 目标协议感知**的动态 fail-closed 映射（复用 `externalAuthorityOptions`，不采用静态白名单）。
  - **D3（4C）**：做实 `team_delegate` 全链路闭环（活跃 Squad 走 `durableEnvironment` / `workspaceController` 独立 worktree + `integrateTeamRun`，无活跃 Squad 的 workflow 走独立任务 worktree；补 `team_delegation_status` / `team_collect_delegation` + durable task comment + `coordinator.steer` 回流 + UI 展示 `result`；打通 parked external job 反向回写 `settleTeamDelegation`）。
  - **D4（工具面 + 雷 7 根治）**：聊天端保持 ADR-0268 默认 `coreFiles` 去重，在 **Host 侧 `remote-run-service.ts`** 与 **Squad 外部 Teammate（`runExternalBacked`）** 全量挂载 Host 本地 Cognia MCP Tool Host；同时**直接扩展既有 `sidecar/src/mcp/servers/tool-host.ts` + `sidecar/src/mcp/client/tools.ts`**，将带任意工具过滤/审批规则的上游 MCP Server 统一挂载为 `/mcp/<encodedServerName>` 本地过滤代理（过滤 `tools/list` + 四轴策略拦截 `tools/call` + `permission_request` 审批路由 + 上游凭据不出 Host sidecar），并立刻堵死 Bug A 与 Bug B。
- **影响面与分期策略**：拆分为 **4 个可独立验证、可独立回滚的 Phase**（Phase 1 内核权限 4B + 雷 7 紧急止血 Bug A/B → Phase 2 唤醒与 Host Tool Host + MCP 过滤代理 4A/雷 7 → Phase 3 Squad 委派闭环与外部 Teammate 4C → Phase 4 全量门禁与 Changeset 收口）。文末 `Q1–Q4` 仅涉及 4 个窄实施参数。

---

## 一、现状与对抗式复核事实台账（Confirmed / Falsified）

在制定方案前，我们对原始 4A / 4B / 4C / 雷 7 问题清单及初版分析做了 4 路独立只读对抗审查。下表严格区分「证实」「证伪/纠偏」与「新挖出的致命缺陷」，防止带着错误前提设计修法：

| 归属     | 核查事项                                                                                                                                                                                              | 复核判定                        | 精确源码证据（Confirmed）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **4A**   | Host Brain `host-delivery-lane.ts` 与 `runtime-brain.ts` 硬锁 `kind === "builtin"`、动态反引 `hooks/chat/agent-chat-send-options`、写死 `sidecar-client.sendPrompt`                                   | **Confirmed**                   | `lib/background-tasks/host-delivery-lane.ts:112, 202, 224–253, 272–277`；`lib/background-tasks/runtime-brain.ts:56, 77–96`（仅监听 `onClaudeMessage` 的 `session_ended`）。                                                                                                                                                                                                                                                                                                                                    |
| **4A**   | **【新发现 · P0】** 桌面端 Renderer 外部会话的 `backgroundDelivery` 今天即 100% 失败，且外部回合结束从不触发后台结果 drain                                                                            | **Confirmed**                   | `hooks/chat/agent-chat-send.ts:3556–3559`（`routedExternalAgentId` 强制 `durableReceipt = null`）直接撞上 `L3724–3731`（`refuseTurn("background_delivery_durable_acceptance_unavailable")`），永远到不了 `L4441`；`hooks/chat/agent-chat-external-turn.ts:2122–2150` 结束后只调 `driveInSessionPlanAfterTurn` 与 `drainSteerVia`，漏调 `maybeDrainBackgroundResults`。                                                                                                                                         |
| **4A**   | **【新发现 · P0】** 配对客户端在 Host 上跑 `kind: "host"` 外部配置时，Host Brain **错用 `builtin` sidecar 唤醒**而非拒跑                                                                              | **Confirmed**                   | `lib/sync/handlers/sessions.ts:65–76, 99–106`（`deviceLane`）与 `lib/agent/session-runtime-choice.ts:54–63` 规定非 builtin `runtimeRef` 不同步到 Host，Host 本地 `sessions` 行仍保持 `kind: "builtin"`；而 Host 实际已把归属存在 `ChatSession.remoteExternalOwners`（`remote-run-service.ts:769, 832–881`），只是 `host-delivery-lane` 未读它。                                                                                                                                                                |
| **4A**   | 默认 Claude Code 受 `isBuiltinRuntime` 阻断；`squad-handoff` 卡在 `host-delivery-lane`                                                                                                                | **Falsified（纠偏）**           | 默认 Claude Code 走 `builtin`（`claude-agent-sdk`，`lib/ai/agent/runtime-catalog/types.ts:12–21`）；真正中招的是 **Codex（ADR-0268 一等引擎）、Pi、OpenCode、外部 ACP Claude Code 及 `host` 配置**。`squad-handoff` 走 `roomLane`/`imRoomLane`（`lib/background-tasks/result-delivery.ts:302–307`），不经 `host-delivery-lane`。                                                                                                                                                                               |
| **4A**   | 桌面及配对 Host 外部会话默认都能通过 MCP 调 `Bash(run_in_background)` 和 `Monitor`                                                                                                                    | **Falsified（纠偏）**           | `sidecar/src/mcp/servers/tool-bridge.ts` 仅属 CLI/TUI；桌面真实走 `RendererToolHost`（`sidecar/src/mcp/servers/tool-host.ts`），默认经 `deduplicateExternalBridgeBuiltins`（`lib/ai/agent/external/capability/bridge-dedup.ts:12–38`）剥除 `coreFiles`（含 `Bash` 与 `Monitor`），默认仅暴露 `dispatch_agent`（开嵌套时）。配对 Host（`remote-execute.ts:361–364`）目前**零 MCP tool host**。                                                                                                                  |
| **4B**   | `HONOURED_GRANT_FIELDS` 对 `external`、`squad` 与 caller `engine` 均为 `[]`，传任何 grant 即拒跑 `grant_not_honoured`                                                                                 | **Confirmed**                   | `lib/execution/launch-child-run.ts:223–238, 504–508`（由 `launch-child-run.test.ts:480–488` 锁定）；全仓 **8 个生产调用点（7 文件）均未传 `grants` 或 `authority`**，其中 6 处经 `{ kind: "agent", engine }` 绕过 `target.kind === "external"`。                                                                                                                                                                                                                                                               |
| **4B**   | **【新发现 · Critical】** `LaunchChildRunInput.authority` 在 `squad`/`external`/`agent` 三路上对子运行自身全部失效                                                                                    | **Confirmed**                   | ① `squad`：`launch-child-run.ts:526–564` 算出 `resolved.authority` 后未传给 `port.start(...)`（`SquadLaunchInput`/`StartSquadRunInput` 均无此字段）；② `external`：`enforceExternalRunAuthority`（`lib/ai/agent/external/policy/run-authority.ts:279–301`）仅翻译 `resolved.inheritedAuthority`（仅祖先，明确排除子行自己的 `run.authority`）；③ `agent`：`resolveSendOptions → enforceRunAuthorityOnSendOptions`（`lib/execution/run-authority.ts:147–153, 378–406`）将子行 `authority` 覆写为 `localGrant`。 |
| **4B**   | 原清单建议把 `cwd`/`sandbox` 写入静态 `HONOURED_GRANT_FIELDS.external`；初版分析称 `decide.ts:120` 漏传 room grant                                                                                    | **Falsified（纠偏）**           | `AgentCapabilityGrantV1`（13 字段，`agent-capability-grant.ts:75–135`）不含 `cwd`/`sandbox`；静态白名单会破坏各外部协议的 fail-closed 能力差异；Room 在代码中无 capability grant 模型（ADR-0243 3A 明确 room 成员为无父级根 run）。                                                                                                                                                                                                                                                                            |
| **4C**   | `team_delegate(external)` 裸传 `team.config.workingDir`、多仓下为 `undefined`、无 collect 工具、发完丢弃 `completionPromise`、零运行时回流、`sourceTaskId` 错传 `runId`                               | **Confirmed**                   | `delegation-orchestrator.ts:299–310`；`collaboration-tools.ts:68–84, 877–925, 1220–1255`；`dispatch-context-registry.ts:98–103` 无 `taskId` 与工作区句柄；`useAgentTeamStore.delegations` 纯内存不持久化（`store.ts:25–44`, `dexie-bridge.ts:60–64`）；`DelegationsPanel` 不渲染 `row.result`；`actions.slice.ts:1505` 漏设 `timeout.completedAt`。                                                                                                                                                            |
| **4C**   | 外部运行时 teammate 可调 `team_delegate`；`waiting` 被当 `failed` 且波及 Claude Code/Codex/Pi/OpenCode                                                                                                | **Falsified（纠偏）**           | `registerTeamDispatchContext` 仅在 `runToolEnabled`（`dispatch-teammate.ts:416`）调用，外部 teammate 根本拿不到 `team_*` 工具。`delegationStatusFor`（`L338`）的 `return "failed"` 是死代码（commit `ef27cda88a` 为 TS 完备性所加，被 `L434` 提前返回拦截）；且全仓仅 **A2A（`packages/agent-a2a/src/client.ts:551–561`）** 发送 `taskPause` 触发 `waiting`。                                                                                                                                                  |
| **4C**   | **【新发现 · P1】** A2A `waiting` 触发三大断链：`action.team.delegate` 假成功、恢复后 `result` 永久丢失、`whenDelegationSettles` 永久死锁                                                             | **Confirmed**                   | `delegation-orchestrator.ts:434–438` 提前返回 `status: "active"` → `lib/squads/workflow-nodes/team-ops.ts:361–389` 只拦 `failed`/`timeout` 放行空结果；`continueParkedExternalJob` / `cancelParkedExternalJob`（`launch-child-run.ts:861–1040`）永不调用 `settleTeamDelegation`；静默期 `whenDelegationSettles`（`L240–261`）永不 resolve；单测 0 覆盖。                                                                                                                                                       |
| **雷 7** | 只要挂载的 MCP Server 存在任意 `disallowedTools`、`toolPermissionRules` 或 `mcpToolAllowlist`，`resolveAcpMcpServers` / `resolvedMcpServerMapToAcpConfigs` 即直接抛错阻断整轮外部对话/子代理/Teammate | **Confirmed**                   | `lib/ai/agent/external/runtimes/acp/resolve-acp-mcp-servers.ts:86–92, 118–123, 140–172`（commit `13677d18fe` 临时 fail-closed 止血）；波及全部 3 处生产调用点：`agent-chat-external-turn.ts:1220`、`dispatch-teammate.ts:892`、`plugin/agent-sdk/dispatch.ts:587`。由于 `build-options.ts:3730–3816` 默认挂入工作区全部已启用 MCP Server，禁用单个工具即炸掉整个工作区的全部外部聊天。                                                                                                                         |
| **雷 7** | 「内置工作区/模式预设会自动触发该报错」                                                                                                                                                               | **Partially Falsified（纠偏）** | 内置模式预设（`defaultToolSet`）、Restricted Mode（`lib/workspace/restricted-tools.ts:40–43`）、内置 MCP 预设（`lib/mcp/presets.ts`）与 Managed MCP `toolRiskRules` 均**不**触发；真实触发源为用户在 MCP 设置禁用工具或配 `"ask"` 规则、Custom Mode 配置 `mcpTools` 白名单、或 Character/Grant/Ceiling 写入 `mcp__<server>__*` 禁令。                                                                                                                                                                          |
| **雷 7** | **【新发现 · P1 安全 Bug A】** `resolvedMcpServerMapToAcpConfigs` 漏检 `disallowedMcpToolPatterns`，存在 fail-open 静默绕过                                                                           | **Confirmed**                   | `build-options.ts:3793–3800` 在能力缓存为空/过期时将未展开的 glob 存在 `opts.disallowedMcpToolPatterns`；`ResolvedMcpRestrictions`（`resolve-acp-mcp-servers.ts:140–155`）根本未检查该字段，导致 `disallowedToolPatterns: ["delete_*"]` 被静默未受限转发给外部 CLI。                                                                                                                                                                                                                                           |
| **雷 7** | **【新发现 · P1 阻断 Bug B】** 配对 Host 外部对话在客户端启用了任意本地 MCP Server 时必崩溃                                                                                                           | **Confirmed**                   | `hooks/chat/agent-chat-external-turn.ts:1220` 未区分 `hostSelection` 即解析客户端本地 MCP，`L1760` 透传给 `executeOnRemoteHostAgent` → `remote-execute.ts:361–364` 无条件抛错 `"Paired-host agents cannot attach this device's MCP servers"`。                                                                                                                                                                                                                                                                 |

---

## 二、统一根因分析（SCQA）

- **Situation（背景）**：Cognia 通过 ADR-0268 将 **Claude Code（Agent SDK）** 与 **Codex（app-server）** 确立为并列一等编码引擎，同时通过 ADR-0217/0224/0249/0252 建设了 Host Brain 后台自动唤醒、统一子运行启动器 `launchChildRun` 与 Squad 多智能体协作编排。
- **Complication（矛盾）**：四处看似孤立的外部 Harness 故障（4A 唤醒失败、4B 权限拒跑/失效、4C 委派裸奔无回流、雷 7 带规则 MCP 炸对话）本质上来自**四条尚未弥合的架构裂缝**：
  1. **会话所有权分裂（4A 根因）**：`builtin` 会话由 Host 持有完整回合生命周期（`workSubmissions` + `terminal-events.ts` + `session_ended`）；而外部会话在桌面端跳过 `workSubmissions`、在 Host Brain 只有纯客户端驱动的无状态 RPC 流（`remote-run-service.ts` 不写 `messages`、不持账本、无 MCP Tool Host），再加上 `deviceLane` 局部化 `runtimeRef`，造成桌面硬拒、Host 无引擎且错轨。
  2. **三套权限模型叠层与两代契约断缝（4B 根因）**：`AgentCapabilityGrantV1`（ADR-0198，面向 `resolveSendOptions`）、`RunAuthorityV1`（ADR-0243，跨引擎收窄上限）与 `AgentPermissionCeiling`（旧外部/Squad 限权）并存。`launchChildRun` 先按 ADR-0252 把 `external`/`squad` 的 `grants` 锁死为 `[]`，后按 ADR-0243 挂上 `input.authority` 却只在祖先继承维度接通，漏掉了子运行自身的三路强制执行。
  3. **委派生命周期停在 ADR-0252 收敛半程（4C 根因）**：`useAgentTeamStore.delegations` 是未持久化的旧内存表，接上 `launchChildRun` 后缺少从 `executionRuns` / parked A2A 恢复回写到 `TeamDelegationRecord` 的反向结算桥；`team_delegate` 经信息不全的 `TeamDispatchContext` 侧向逃出 Squad durable runtime（绕开 `durableEnvironment` worktree、`integrateTeamRun`、`coordinator.steer`），同时还要兼顾无活跃 Squad run 的 `action.team.delegate` 工作流节点，且外部 teammate 根本无法拿到 `team_*` 工具。
  4. **外部 MCP 直连转发缺少 Host 侧策略代理（雷 7 根因）**：ACP `session/new` 的 `mcpServers` 协议本身不承载按工具过滤或审批规则，Cognia 又把上游 MCP 配置与密钥直接拼给外部 CLI 进程（`resolve-acp-mcp-servers.ts`），导致只要存在任意工具策略就只能“一刀切抛错阻断”，同时漏掉 `disallowedMcpToolPatterns` 形成 fail-open 漏洞、漏掉 `hostSelection` 隔离导致配对 Host 必崩——而其实 `sidecar/src/mcp/servers/tool-host.ts` 与 `sidecar/src/mcp/client/tools.ts` **已经分别建好了本地认证 HTTP MCP 服务、沙箱反向桥、交互审批回路与完整四轴策略引擎，只是从未拼到一起代理上游 MCP**。
- **Question（核心问题）**：如何在不破坏 ADR-0198/0243 fail-closed 安全不变量、不破坏 ADR-0250 模块分层与 ADR-0268 精简原则的前提下，复用既有底座一次性补齐外部 Harness 的跨引擎权限、自主回合唤醒、Host MCP Tool Host 与上游过滤代理、以及 Squad 协作闭环？
- **Answer（根治策略）**：按依赖自底向上分三层收口——**先立内核权威并紧急止血雷 7 的 Bug A/B（Phase 1：4B + 雷 7 止血）**，**再通单会话执行与 Host MCP Tool Host + 上游过滤代理（Phase 2：4A + 雷 7 根治）**，**最后合拢多 Agent 团队协作闭环（Phase 3：4C + External Teammate Tool Host）**。

---

## 三、目标、可量化验收与非目标

### 3.1 目标与验收映射（1:1）

| 目标 ID                  | 目标描述                                                                                                              | 可量化验收标准（Acceptance）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **G1（4B）**             | `LaunchChildRunInput.authority` 在四类目标上对**被启动子运行自身**强制生效                                            | 单测矩阵证明传入 `authority`（`permissionMode`/`permissionProfile`/`tools.deny`/`mcpServers.only`/`maxTurns`）后，`agent`、`twin`、`external`（Codex/Pi/OpenCode/ACP/A2A）、`squad` 均对子运行本身生效或按协议 fail-closed 返回 `unsupported_authority`，0 静默丢失。                                                                                                                                                                                                                                                                                     |
| **G2（4B）**             | `launchChildRun` 的 `grants` 对 `external` / `squad` 按子字段与目标协议动态校验落地                                   | 传入可落地字段（如 `instructions`/`model`/`effort` + 目标协议支持的收窄项）成功透传并生效；传入不支持协议/子字段（如 `tools.add` 或 A2A 的 `permissionProfile`）在写 `executionRuns` 前返回 `grant_not_honoured` / `unsupported_authority`。                                                                                                                                                                                                                                                                                                              |
| **G3（4A）**             | 桌面端外部 Harness 会话（Codex / Pi / OpenCode / External Claude Code / Host 配置）正常接收后台任务唤醒               | 外部会话收到 `backgroundDelivery`（`subagent`/`shell-job`/`monitor`）时通过外部幂等接纳成功触发 `runExternalAgentTurn`，`backgroundTasks` 标记 `delivered`；外部回合结束自动触发 `maybeDrainBackgroundResults(sessionId, { turnSettled: true })`；绝不触发 builtin outbox 误重放。                                                                                                                                                                                                                                                                        |
| **G4（4A）**             | Host Brain 可自主唤醒本地 `external` 与托管 `host` 外部会话，且绝不因 `deviceLane` 错用 `builtin`                     | Host Brain 在无客户端打开时通过 `HostExternalTurnRunner` 写用户/助手消息行、结算幂等账本并触发 drain；当 `ChatSession.remoteExternalOwners` 表明会话由托管外部配置持有时，优先唤醒对应外部配置（配置缺失时 fail-closed 返回 `false`，绝不落回 `builtin`）。                                                                                                                                                                                                                                                                                               |
| **G5（分层）**           | 消除 `lib → hooks/chat/agent-chat-send-options.ts` 全部 4 处反向依赖                                                  | `host-delivery-lane.ts`、`host-state-service.ts`、`sidecar-client.ts`、`run-and-capture.ts` 均不再导入 `hooks/`；`pnpm audit:modules` 通过且 G2 基线净缩减。                                                                                                                                                                                                                                                                                                                                                                                              |
| **G6（工具面）**         | 配对 Host 外部会话与 Squad 外部 Teammate 均可使用 Host 本地 Cognia MCP Tool Host                                      | ① `remote-run-service.ts` 挂载 Host 本地 `tool-host`（默认尊重 ADR-0268 去重，审批走 `registerDecision`）；② `runExternalBacked` 在开启 `teamCollaboration` 时向 MCP 兼容外部 Teammate 暴露 `team_*` 工具并绑定 `TeamDispatchContext`。                                                                                                                                                                                                                                                                                                                   |
| **G7（4C）**             | `team_delegate` 具备 worktree 隔离、查询/回流闭环、结果展示与 A2A `waiting` 终态同步                                  | ① 活跃 Squad 委派走 `durableEnvironment`/`workspaceController` 独立 worktree + `integrateTeamRun`，无活跃 Squad 的 `action.team.delegate` 走独立任务 worktree 且支持 `config.repositories`；② 新增 `team_delegation_status`/`team_collect_delegation`，完成时写 durable task comment 并 `coordinator.steer` 活跃父 teammate；③ `DelegationsPanel` 渲染 `result`；④ A2A `waiting` 恢复/取消必回写 `settleTeamDelegation`，`action.team.delegate` 不再假成功，`whenDelegationSettles` 不再死锁。                                                            |
| **G8（雷 7 + Bug A/B）** | 带任意工具过滤/审批规则的 MCP Server 通过 Host `tool-host` 代理安全接入外部 Harness，且堵死 glob 绕过与配对 Host 崩溃 | ① `ResolvedMcpRestrictions` 立刻补检 `disallowedMcpToolPatterns`（堵死 Bug A）；`hostSelection` 分支不再附带客户端本地 MCP（修好 Bug B）；② `sidecar/src/mcp/servers/tool-host.ts` 复用 `sidecar/src/mcp/client/tools.ts` 挂载 `/mcp/<encodedServerName>`，过滤 `tools/list` 并对 `tools/call` 执行四轴策略（`disallowedTools` + `disallowedMcpToolPatterns` + `mcpToolAllowlist` + `toolPermissionRules`/`permissionRuleset`）与 `permission_request` 审批路由；③ 上游密钥不出 Host sidecar，且不破坏 ADR-0243 3C `personal` 回合第三方 MCP 剥离不变量。 |

### 3.2 明确非目标（Non-Goals）与延后项

- **不把普通交互式外部发消息整体迁入 `HostStateService`**（那是 ADR-0250 2a 的更大改造，会触及全部配对客户端实时流与审批协议；本方案仅建设 Host 侧外部自动回合驱动，与未来 2a 兼容演进）。
- **不在本方案中一次性删除全仓 `AgentPermissionCeiling`**（保留 `runExternalSubagent` 与 `dispatchTeammate` 现有运行路径稳定，仅在 `launchChildRun` 与 `startSquadRun` 边界对齐 `RunAuthorityV1`；淘汰旧 ceiling 留作后续专项重构）。
- **不放开聊天端对外部 Harness 的默认 `coreFiles`（`Bash`/`Monitor`）灌入**（继续遵守 ADR-0268 精简原则，用户需用时通过既有 `externalAgentBridgeFullBuiltins` 开关显式开启）。
- **不把 `RoomRunner`（角色群聊房间）改造成支持外部 Harness 成员**（房间成员继续由内置 sidecar 驱动，不在本次 4A/4B/4C 范围内）。
- **不为非 A2A 协议伪造 `taskPause` / `waiting` 状态**（仅修通既有 A2A `waiting` 协议的完整持久化与结算闭环）。

---

## 四、优化前后核心架构对比（Before vs After）

### 4.1 整体执行与唤醒架构对比

#### 优化前（现状）：双轨断裂、权限漏网、委派侧逃

```mermaid
flowchart TB
    subgraph Wakeup["4A 后台唤醒断口"]
        BG["backgroundTasks 结算\n(subagent / shell-job / monitor)"]
        D_SEND["Desktop agent-chat-send.ts\nexternal 跳过 acceptChatTurn\n-> L3724 100% 硬拒!"]
        H_LANE["Host host-delivery-lane.ts\n硬锁 kind==='builtin'\n+ deviceLane 致 host 配置错醒 builtin!"]
        R_SVC["Host remote-run-service.ts\n无 messages 落库 / 无 MCP Tool Host"]
    end

    subgraph Auth["4B 权限与授权断口"]
        LCR["launchChildRun\nHONOURED_GRANT_FIELDS:\nexternal=[], squad=[]"]
        AUTH["input.authority (RunAuthorityV1)\nsquad: 丢弃!\nexternal: 仅读 inheritedAuthority!\nagent: 被 resolveSendOptions 覆盖!"]
    end

    subgraph Squad["4C Squad 外部委派断口"]
        TD["team_delegate (仅 builtin teammate)\nsourceTaskId 错传 runId\n丢弃 completionPromise"]
        DO["delegation-orchestrator.ts\n裸传 team.config.workingDir (无 worktree)\n纯内存 delegations 表 / 无回流"]
        WAIT["A2A waiting -> 提前返回 active\naction.team.delegate 假成功\ncontinueParkedExternalJob 不回写!"]
    end

    BG --> D_SEND
    BG --> H_LANE
    H_LANE -.->|"不感知"| R_SVC
    TD --> DO
    DO --> LCR
    LCR --> AUTH
    LCR --> WAIT
```

> **图 1 结论**：现状中外部 Harness 在唤醒账本、跨引擎子运行权限和 Squad 委派三条主干上各自断链，导致桌面端硬拒、Host 端错轨或静默失败、子运行安全参数形同虚设、Squad 外部委派裸改主目录且结果无法回流。

#### 优化后（目标架构）：统一内核收口 + 外部账本闭环 + 全端 MCP Tool Host

```mermaid
flowchart TB
    subgraph Kernel["Phase 1: 4B 统一子运行内核 (launchChildRun)"]
        LCR2["launchChildRun({ target, authority, grants })"]
        AUTH2["RunAuthorityV1 四路对子运行自身强制生效\nagent(meet) | twin | external(own+inherited) | squad(冻结)"]
        GR2["子字段 + 目标协议 fail-closed 映射\nexternal: externalAuthorityOptions + model/effort/instructions\nsquad: executionConstraints 冻结"]
        LCR2 --> AUTH2
        LCR2 --> GR2
    end

    subgraph Wake2["Phase 2: 4A 统一唤醒 + Host MCP Tool Host"]
        BG2["backgroundTasks (ADR-0249)"]
        LIB_OPT["lib/chat/send-options (下沉纯逻辑，零 hooks 倒挂)"]
        LEDGER["workSubmissions\nFrozenExecutionContext:\n  sendOptions (builtin) | externalDispatch (external/host)"]
        D_EXT["Desktop agent-chat-send + external-turn\n外部幂等 receipt + 回合结束 maybeDrain"]
        H_RES["resolveHostSessionRuntime(session)\n本地 external / remoteExternalOwners / builtin 防错轨"]
        H_EXT["HostExternalTurnRunner\n写 messages + 结算账本 + 发 turn-end 信号"]
        R_MCP["Host remote-run-service.ts\n挂载 Host 本地 MCP Tool Host + registerDecision 审批桥"]

        BG2 --> D_EXT
        BG2 --> H_RES
        H_RES -->|"external / host"| H_EXT
        D_EXT --> LEDGER
        H_EXT --> LEDGER
        H_EXT --> LIB_OPT
        R_MCP -->|"可调 dispatch_agent / 插件工具"| BG2
    end

    subgraph Squad2["Phase 3: 4C Squad 委派闭环 + 外部 Teammate"]
        CTX2["TeamDispatchContext\n(+ taskId + 活跃运行工作区/协调器句柄)"]
        EXT_TM["外部 Teammate (Codex/Pi/OpenCode)\n挂载 Host MCP Tool Host -> 可调 team_*"]
        DO2["delegation-orchestrator.ts\n活跃 Squad: durableEnvironment 独立 worktree -> integrateTeamRun\n独立 workflow: 任务级 worktree + repositories fallback"]
        FLOW2["完成回流闭环\n写 task comment + 持久化 result + UI 展示\n活跃父 teammate -> coordinator.steer\n新增 team_delegation_status / collect"]
        WAIT2["A2A waiting 反向结算桥\ncontinue/cancelParkedExternalJob -> settleTeamDelegation"]

        EXT_TM --> CTX2
        CTX2 --> DO2
        DO2 --> LCR2
        LCR2 --> WAIT2
        WAIT2 --> FLOW2
    end
```

> **图 2 结论**：通过统一的 `RunAuthorityV1` 子运行强制校验、支持 `externalDispatch` 的幂等工作账本、Host 侧外部自动回合驱动与本地 MCP Tool Host，以及带工作区隔离与反向结算桥的 Squad 委派编排，Builtin 与 External Harness 在安全、唤醒和团队协作上达成能力闭环。

---

### 4.2 关键时序与状态机

#### 图 3：Host Brain 外部/托管外部会话后台自动唤醒时序（4A）

```mermaid
sequenceDiagram
    participant Sup as Job Supervisor / Subagent
    participant Del as result-delivery.ts
    participant Lane as host-delivery-lane.ts
    participant Res as resolveHostSessionRuntime
    participant Ledger as workSubmissions (ADR-0125)
    participant Runner as HostExternalTurnRunner
    participant Mgr as ExternalAgentManager
    participant Brain as runtime-brain.ts

    Sup->>Del: onBackgroundJobSettled / onBackgroundRunSettled
    Del->>Lane: isReachable(sessionId) & isIdle(sessionId)
    Lane->>Res: resolveHostSessionRuntime(session)
    alt Host 本地 external 或 remoteExternalOwners 命中有效 host config
        Res-->>Lane: { kind: "external" | "host", agentId/configId, externalSessionId }
        Lane-->>Del: reachable = true
    else host config 已删/不可达（防错轨）
        Res-->>Lane: { kind: "unreachable", reason }
        Lane-->>Del: reachable = false (绝不回退 builtin!)
    end
    Del->>Lane: send(framedText, sessionId, deliveryId, personalRunIds)
    Lane->>Ledger: acceptChatTurn(runId=deliveryId, writeTranscript=writeUserRow)
    Note over Ledger: 同一 Dexie 事务落 user row + workSubmissions<br/>context 绑定 externalDispatch（非 builtin sendOptions）
    Ledger-->>Lane: WorkReceiptV1 (幂等)
    Lane-->>Del: true (标记 backgroundTasks delivered)
    Lane->>Runner: startAcceptedExternalTurn(receipt, target, visibleText)
    Runner->>Mgr: mountHostConfigAgent(若为 host) + execute(agentId, visibleText, { sessionId: externalSessionId, ... })
    Mgr-->>Runner: ExternalAgentResult (finalResponse, sessionId, tokenUsage)
    Runner->>Runner: persist assistant message + update engineSession/remoteExternalOwners + book usage
    Runner->>Ledger: settleWorkSubmission(completed/failed)
    Runner->>Brain: emitExternalTurnEnded(sessionId)
    Brain->>Del: afterTurnSettles -> maybeDrainBackgroundResults(sessionId, { turnSettled: true })
```

> **图 3 结论**：外部自动唤醒遵循与 Builtin 相同的「先入账本确认、再异步执行、终态结算后驱动 drain」契约，且经由 `resolveHostSessionRuntime` 彻底杜绝错轨唤醒与 builtin outbox 误重放。

#### 图 4：Squad 外部委派（含 A2A `waiting`）生命周期状态机（4C）

```mermaid
stateDiagram-v2
    [*] --> awaiting_approval: quiet hours / manual gate\n(写 squadParkedDelegations)
    [*] --> active: 立即派发\n(申请独立 worktree lease)
    awaiting_approval --> active: approveDelegation()\n(claimParkedDelegation 成功)
    awaiting_approval --> failed: DELEGATION_RUN_LOST /\nTAKEN_ELSEWHERE / cycle refusal
    awaiting_approval --> cancelled: cancelDelegation()

    active --> waiting_external: A2A 返回 taskPause\n(executionRuns=waiting + 写 interrupt\n保持 worktree lease 与 settlement 订阅!)
    active --> completed: outcome.completed\n(settle worktree + 回流 + 写 comment)
    active --> failed: outcome.failed (non-timeout)
    active --> timeout: outcome.failed (timedOut=true)\n(补齐 completedAt!)
    active --> cancelled: cancelDelegation() / stopRunTree

    waiting_external --> waiting_external: continueParkedExternalJob 再次返回 taskPause
    waiting_external --> completed: continueParkedExternalJob 完成\n(反向回调 settleTeamDelegation + 保留 result!)
    waiting_external --> failed: continueParkedExternalJob 失败\n(反向回调 settleTeamDelegation)
    waiting_external --> cancelled: cancelParkedExternalJob / deny / stop\n(反向回调 settleTeamDelegation + abort worktree)

    completed --> [*]
    failed --> [*]
    timeout --> [*]
    cancelled --> [*]
```

> **图 4 结论**：通过把 `waiting_external` 作为 `active` 下的显式受管阶段（挂接反向结算回调并保持 worktree lease 直到真正终态），彻底消灭 `action.team.delegate` 假成功、恢复后 `result` 丢失以及 `whenDelegationSettles` 永久死锁。

---

### 4.3 十维度优化前后对照表

| #   | 维度                                  | 优化前（现状）                                                                                       | 优化后（目标）                                                                                                                                                                     |
| --- | ------------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **桌面端外部会话唤醒**                | `agent-chat-send.ts:3724` 100% 硬拒报错；`agent-chat-external-turn.ts` 不 drain                      | 外部幂等 `workSubmissions` 接纳成功进入 `runExternalAgentTurn`，回合结束自动 drain                                                                                                 |
| 2   | **Host Brain 外部会话唤醒**           | `host-delivery-lane.ts` 硬拒 `external`；对配对 `host` 配置因 `deviceLane` **错用 `builtin` 唤醒**   | `resolveHostSessionRuntime` 精准识别 `external` / `host` / 不可达；`HostExternalTurnRunner` 完整落库结算并驱动 drain                                                               |
| 3   | **模块分层依赖**                      | 4 个 `lib/` 文件反向动态导入 `hooks/chat/agent-chat-send-options.ts`                                 | 纯选项与 transcript runtime 准备下沉到 `lib/chat/`，清除 4 条 `lib → hooks` 倒挂                                                                                                   |
| 4   | **`LaunchChildRunInput.authority`**   | `squad` 丢弃、`external` 忽略子行、`agent` 被覆写（三路全失效）                                      | 四类目标全部对被启动子运行自身强制约束，与父级取 `meetRunAuthority`                                                                                                                |
| 5   | **`launchChildRun` `grants` 映射**    | `external`/`squad` 写死 `[]`，传任意字段即拒跑                                                       | 子字段级 + 协议感知动态 fail-closed 映射（复用 `externalAuthorityOptions` + 透传选型字段 + `squad` 冻结）                                                                          |
| 6   | **配对 Host 外部会话工具面**          | `remote-run-service.ts` 零 MCP Tool Host，`remote-execute.ts:361` 抛错                               | Host 侧本地挂载 `tool-host`（默认 ADR-0268 去重，审批走 `registerDecision`，零反向隧道）                                                                                           |
| 7   | **Squad 外部 Teammate 协作**          | `runExternalBacked` 拿不到 `team_*` 工具，不能发消息/认领任务/委派                                   | 挂载 Host MCP Tool Host + `registerTeamDispatchContext`，Codex/Pi/OpenCode 完整参与团队协作                                                                                        |
| 8   | **`team_delegate` 工作区隔离**        | 裸写 `team.config.workingDir`，多仓为 `undefined`，绕过合并队列                                      | 活跃 Squad 走 `durableEnvironment`/`workspaceController` 独立 worktree + `integrateTeamRun`；独立 workflow 走任务级 worktree + `repositories` fallback                             |
| 9   | **`team_delegate` 结果回流与可见性**  | 发完即丢、无 collect 工具、`sourceTaskId` 错传 `runId`、`DelegationsPanel` 不显 `result`             | 补 `team_delegation_status`/`team_collect_delegation` + durable task comment + `coordinator.steer` 回流 + 正确 `taskId` + UI 展示 `result`                                         |
| 10  | **A2A `waiting` 委派终态**            | `L338` 死代码 + `L434` 提前返回 `active` → workflow 假成功、`result` 丢失、延迟审批死锁              | 删死代码 + parked job 终态反向回调 `settleTeamDelegation` + workflow 真正等待或显式挂起                                                                                            |
| 11  | **受限 MCP 接入外部 Harness（雷 7）** | 任意工具规则直接抛错炸对话；漏检 `disallowedMcpToolPatterns`（fail-open）；配对 Host 带本地 MCP 必崩 | 复用 `sidecar/src/mcp/servers/tool-host.ts` + `client/tools.ts` 提供 `/mcp/<name>` 过滤代理（`tools/list` 过滤 + `tools/call` 四轴策略 + 审批桥 + 密钥不外泄），堵死 Bug A & Bug B |

---

## 五、已拍板决策与备选方案拒斥记录（D1–D4）

| 决策 ID | 议题                | 拍板选型                                                                                                                                          | 被拒斥备选方案                                                                                                                                             | 选择理由与权衡                                                                                                                                                                                           |
| ------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D1**  | 4A 外部唤醒架构     | **桌面 + Host Brain 统一外部自动回合**（扩展 `FrozenExecutionContext.externalDispatch` + `HostExternalTurnRunner` + 复用 `remoteExternalOwners`） | 备选 A：整体把普通外部发消息迁入 `HostStateService`；<br>备选 B：仅修桌面端，Host Brain 保持 fail-closed                                                   | 备选 A 需重写配对流式审批与客户端协议，风险过大；备选 B 无法满足无头 Host / 关窗后唤醒 Codex/Pi/OpenCode 的核心诉求。D1 在不改交互式远端协议前提下，以零 Dexie 迁移同时治好桌面、Host Brain 与错轨问题。 |
| **D2**  | 4B 权限契约收敛     | **修通 `input.authority` 三路失效 + 协议级子字段 `grants` 动态映射**                                                                              | 备选 A：静态往 `HONOURED_GRANT_FIELDS` 填字段；<br>备选 B：保持 `grants` 仅限 builtin，只修 `authority`；<br>备选 C：同时全仓淘汰 `AgentPermissionCeiling` | 备选 A 会对 `a2a`/`acp` 破坏 fail-closed；备选 B 让调用方无法用统一 ADR-0198 grant 驱动外部子运行；备选 C 改动面过大与当前聚焦冲突。D2 既堵死安全漏洞，又按协议诚实落地 ADR-0198。                       |
| **D3**  | 4C Squad 委派闭环   | **保留并做实 `team_delegate` 全链路闭环**（双调用方 worktree + collect + `coordinator.steer` + `waiting` 反向结算）                               | 备选 A：废弃 `team_delegate` 收敛到 `dispatch_agent`；<br>备选 B：仅做隔离 + 主动 `collect`，不做自动回流                                                  | 备选 A 会破坏已有 `action.team.delegate` 工作流节点与 `DelegationsPanel` 契约；备选 B 迫使模型空耗回合轮询。D3 补全所有闭环且兼容活跃 Squad 与无活跃 Squad 两种调用形态。                                |
| **D4**  | 外部 Harness 工具面 | **全量打通：Host 侧外部会话与 Squad 外部 Teammate 均挂载 Host 本地 MCP Tool Host**（聊天端保持 ADR-0268 默认 `coreFiles` 去重）                   | 备选 A：仅给外部 Teammate 挂，配对 Host 不挂；<br>备选 B：维持现状不扩大工具面                                                                             | 仅在 Host 本地挂载 sidecar `tool-host` 无需客户端反向隧道即可让配对手机/浏览器驱动 Host 侧 Codex/Pi 调用 `dispatch_agent` 与插件工具，同时让多 Harness Squad 混合编队真正可用。                          |

---

## 六、详细实现契约与数据模型（Proposed）

### 6.1 Phase 1 契约：4B 内核 `launchChildRun` 权限与协议级 Grant

#### 1. `LaunchChildRunInput.authority` 四目标强制生效契约

- **`squad` 透传链**：
  - `types/modules/ports/squad-launch.ts`：`SquadLaunchInput` 增加 `authority?: RunAuthorityV1`。
  - `lib/execution/launch-child-run.ts:553–562`：向 `port.start(...)` 传入 `...(resolved.authority ? { authority: resolved.authority } : {})`。
  - `lib/squads/ports/squad-launch.ts` → `lib/squads/squad/build-start-input.ts` → `lib/squads/squad/start-squad-run.ts`（`StartSquadRunInput`）→ `lib/squads/squad/squad-run-records.ts`（`SquadRunSeed`）：新增 `authority?: RunAuthorityV1`。
  - `createSquadRunRecords`（`squad-run-records.ts:276–284`）调用 `resolveRunAuthority` 时，将 `requested` 设为 `meetRunAuthority(executionRun.authority, seed.authority)`（而非仅读 `executionRun.authority`），保证本次显式收窄被持久化到 `execution:team:<runId>.authority`，从而约束该 Squad 内全部 teammate 与 remote worker。
- **`external` 子运行自身强制约束**：
  - `lib/ai/agent/external/policy/run-authority.ts`：
    - 保留 `enforceExternalRunAuthority` 对祖先 `inheritedAuthority` 的既有行为（不破坏 `run-authority.test.ts:159–196` 对普通聊天回合的约束）；
    - 新增显式辅助函数 `applyChildExternalAuthority(authority: RunAuthorityV1, options, engine, serverNamesById)`（或为 `enforceExternalRunAuthority` 增加 `includeOwnAuthority?: boolean` 选项），由 `launchChildRun` 的 `startExternalEngine` 显式传入 `resolved.authority`！
  - **关键时序**：在 `launchChildRun` **写 `executionRuns` 行之前**，先读取目标外部配置（`manager.getAgent(target.agentId)?.config`，或未注册时拒绝 `engine_unavailable`），用 `externalAuthorityOptions(effectiveAuthority, {}, engineConfig)` 做**前置校验**；若目标协议无法强制执行（如 A2A 不支持 `permissionProfile` / `maxTurns`，ACP 不支持原生 `tools.deny`），直接返回 `{ started: false, reason: "unsupported_authority", detail }`，**零脏数据写入**。
- **`agent` / `twin` 防止 `resolveSendOptions` 覆盖**：
  - `lib/execution/run-authority.ts:147–153` 与 `enforceRunAuthorityOnSendOptions`（`L378–406`）：当 `run` 行由 `CHILD_RUN_LAUNCHER_MARK` 创建且已有持久化的 `run.authority` 时，preparation 不得用空的 `{ schemaVersion: 1, caps: "explicit-v1" }` 覆盖它，必须与 `run.authority` 取 `meetRunAuthority`，并将合并结果同步应用到 `applyRunAuthorityToSendOptions`（而不是仅用 `resolved.inheritedAuthority`）。

#### 2. `AgentCapabilityGrantV1` 13 字段 × 目标协议映射矩阵

将 `lib/execution/launch-child-run.ts:212–238` 升级为**子字段级折叠 + 校验器** `resolveChildGrants(target, grants, context)`（先经 `foldCapabilityGrants` 合并多层 grants）：

| `AgentCapabilityGrantV1` 字段 / 子字段  | `agent` / `twin` | `external` 落地方式与协议门禁                                                                                                                                                                                                               | `squad` 落地方式与冻结门禁                                                                                     |
| --------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `instructions`                          | 全支持           | **支持**：按顺序追加到 `target.systemPrompt`（经个人可见性/PII 校验）                                                                                                                                                                       | **支持**：冻结为 Squad 级 `executionConstraints.grantInstructions`，注入每个 teammate system prompt            |
| `model`                                 | 全支持           | **支持**：透传 `ExternalAgentManager.execute` 的 `model` 选项                                                                                                                                                                               | **拒绝（fail-closed）**（Squad 多角色各有模型选择，不强行覆盖全队单模型）                                      |
| `effort`                                | 全支持           | **支持**：透传 `ExternalAgentManager.execute` 的 `reasoningEffort`                                                                                                                                                                          | **支持**：冻结进 `executionConstraints.grantEffort` 作为 teammate 默认 effort（成员未显式指定或受限时生效）    |
| `provider`                              | 全支持           | **拒绝（fail-closed）**（外部进程凭据与网关路由需显式 `cogniaModel` 绑定，不可由裸 `provider` 静默忽略）                                                                                                                                    | **拒绝（fail-closed）**                                                                                        |
| `permissionMode`                        | 全支持           | **支持（收窄）**：编译入 `RunAuthorityV1.permissionMode` → `adaptPermissionMode(mode, protocol)`                                                                                                                                            | **支持（收窄）**：并入 `RunAuthorityV1.permissionMode` + `permissionCeiling.permissionMode`                    |
| `permissionProfile`                     | 全支持           | **按协议支持（收窄）**：并入 `RunAuthorityV1.permissionProfile` → 仅 `acp`/`codex-app-server`/`codex-siwc-app-server`/`pi-rpc`/`opencode`/`opencode-v2`/`openclaude-cli` 且 `mode==="default"` 且无 `autoApprovePatterns`，否则 fail-closed | **支持（收窄）**：并入 `RunAuthorityV1.permissionProfile` 冻结在 Squad run row，由各 teammate 执行时按协议校验 |
| `tools.deny` / `tools.restrictTo`       | 全支持           | **按协议支持（收窄）**：并入 `RunAuthorityV1.tools.{deny,allow}` → 原生工具仅 `pi-rpc`/`opencode`/`opencode-v2`（无参数规则）及 `codex-app-server`（Shell 类禁令），投影工具全协议生效；其余 fail-closed                                    | **支持（收窄）**：并入 `RunAuthorityV1.tools` + `permissionCeiling` 冻结                                       |
| `tools.add`                             | 全支持           | **拒绝（fail-closed）**（外部 Harness 无法凭空添加不存在的原生工具）                                                                                                                                                                        | **拒绝（fail-closed）**                                                                                        |
| `mcpServers.only` / `mcpServers.remove` | 全支持           | **按协议支持（收窄）**：`only` 并入 `RunAuthorityV1.mcpServers.only`（仅 `codex-app-server`/`codex-siwc-app-server`/`pi-rpc` 能禁环境自发现 MCP）；`remove` 无 `only` 时仅可收窄已知列表，无法禁用环境自发现则 fail-closed                  | **支持（收窄）**：`only` 并入 `RunAuthorityV1.mcpServers.only` 冻结；纯 `remove` 无完整解析时 fail-closed      |
| `mcpServers.add`                        | 全支持           | **拒绝（fail-closed）**（除非明确通过 MCP 解析并投影，Phase 1 不隐式开启外部 MCP）                                                                                                                                                          | **拒绝（fail-closed）**                                                                                        |
| `skills.only` / `skills.restrictTo`     | 全支持           | **按协议支持（收窄）**：并入 `RunAuthorityV1.skills.only`（仅 `pi-rpc` 支持原生收窄，其余 fail-closed）                                                                                                                                     | **支持（收窄）**：并入 `RunAuthorityV1.skills.only` 冻结                                                       |
| `skills.add` / `skills.remove`          | 全支持           | **拒绝（fail-closed）**                                                                                                                                                                                                                     | **拒绝（fail-closed）**                                                                                        |
| `subagents.only`                        | 全支持           | **按协议支持（收窄）**：并入 `RunAuthorityV1.subagents.only`（仅 `pi-rpc`/`codex-app-server`/`codex-siwc-app-server`）                                                                                                                      | **支持（收窄）**：并入 `RunAuthorityV1.subagents.only` 冻结                                                    |
| `maxTurns`                              | 全支持           | **按协议支持（收窄）**：并入 `RunAuthorityV1.maxTurns`（仅 11 个 `COUNTABLE` 协议，经 `externalAuthorityStepGuard` 计数强停）                                                                                                               | **支持（收窄）**：并入 `RunAuthorityV1.maxTurns` 冻结（约束各 teammate 步数上限）                              |
| `maxBudgetUsd`                          | 全支持           | **支持（收窄）**：接入子运行的 run budget ledger（`declareRunBudget`）并由 `ExternalAgentManager.beginExternalBudget` 计量                                                                                                                  | **支持（收窄）**：写入子 Squad `executionRuns` 的 run budget 账本                                              |
| `knowledgeBases.add`                    | 全支持           | **拒绝（fail-closed）**                                                                                                                                                                                                                     | **拒绝（fail-closed）**                                                                                        |

> **安全铁律**：所有拒绝均发生在写 `executionRuns` 之前；不接受任何「能跑但悄悄忽略某子字段」的半落实。

---

### 6.2 Phase 2 契约：4A 外部唤醒统一 + 分层下沉

#### 1. 下沉 `hooks/chat/agent-chat-send-options.ts`（零反向依赖）

- 新建 `lib/chat/send-options.ts`（或拆分 `lib/chat/build-chat-send-options.ts` 与 `lib/chat/transcript/prepare-runtime-send.ts`，遵循 `lib/chat` 模块 manifest 的 `api` 导出列表）：
  - 迁入 `buildSendOptions`、`prepareTranscriptRuntimeSend`、`preparePersonalSteer`、`assertPersonalContextReaders` 等零 React 依赖函数；
  - `hooks/chat/agent-chat-send-options.ts` 改为纯重导出薄壳（供现有 `hooks/` 测试与调用点平滑过渡）；
  - 更新 `lib/background-tasks/host-delivery-lane.ts`、`lib/sync/host-state-service.ts`、`lib/ai/agent/execution/sidecar-client.ts`、`lib/ai/agent/execution/run-and-capture.ts` 直接导入 `lib/chat/*`，并同步缩减 `scripts/gates/convergence/inventories/lib-ui-imports.json`。

#### 2. 扩展 `WorkSubmission` 外部幂等接纳契约（零 Dexie 迁移）

- 位置：`lib/work-submission/service.ts`（`FrozenExecutionContext`）与 `lib/work-submission/stored-chat-dispatch.ts`。
- `FrozenExecutionContext`（存在 `executionContextBundles` 加密 JSON 中，**不改 Dexie 表结构**）新增可选字段：
  ```ts
  export interface FrozenExternalDispatchContext {
    kind: "external" | "host"
    /** local external agentId (kind="external") 或 host configId (kind="host") */
    targetId: string
    externalSessionId?: string
    /** kind="host" 时绑定的配置修订版本 */
    configRevision?: string
    workingDirectory?: string
    model?: string
    reasoningEffort?: string
    systemPrompt?: string
    /** 标记为后台自动回合，禁止 outbox 当普通 builtin sendOptions 重放 */
    automatedTurnProducer?: "background-result"
  }
  ```
- **防 Outbox 误重放不变量**（`lib/work-submission/stored-chat-dispatch.ts:47–70`）：
  - `parseFrozenContext` 识别到 `context.externalDispatch` 时，**绝对不调用 `sidecar-client.sendPrompt`**；
  - 在 Host Brain 上，若提交尚未 `dispatched`（崩溃发生在 accept 与 dispatch 之间的安全窗口），可委派注入的 `dispatchExternal(row, input, context.externalDispatch)`（走 `HostExternalTurnRunner`）；若已 `dispatched` 或在桌面客户端无外部重放器，返回 `{ status: "recovery_required", errorCode: "external_turn_recovery_required" }`（因外部 Agent 不可盲目幂等重放，与 `dispatch-retry.ts:32` 一致）。

#### 3. 桌面端外部会话唤醒修复

- **`hooks/chat/agent-chat-send.ts:3556–3559`**：
  - 仅在 `routedExternalAgentId && callOptions?.backgroundDelivery` 时（或为外部后台投递显式调用 `acceptChatTurn`）创建外部 `WorkSubmission` 收据，并在进入 `runExternalAgentTurn` 前调用 `bindChatTurnContext({ runId, context: { externalDispatch: ... } })` + `markChatTurnStarted(runId)`；
  - `runExternalAgentTurn`（`hooks/chat/agent-chat-external-turn.ts`）在终态（completed / failed / controlLost / aborted）通过 `settleChatTurnForSession(sessionId, ...)` 结算该 submission，避免留下开放 submission 阻塞后续 `hasOpenTurn` 判断。
  - 普通用户手动发的外部消息若暂不改主路径，不影响现有 `agent-chat-send` 测试，且彻底解除 `L3724` 对 `backgroundDelivery` 的硬拒；同时在 `L3556` 对 `participantBinding` 保持原有逻辑不变。
- **`hooks/chat/agent-chat-external-turn.ts:2122–2150`**：
  - 在 `externalTurnCompleted` 且 `!dispatchedNextStep` 时，先执行 `drainSteerVia(sessionId, ownedContinuationRef)`（保证 ADR-0248/0252 §5「用户消息优先」）；紧接着当没有启动新的 steer 回合时调用 `maybeDrainBackgroundResults(sessionId, { turnSettled: true })`（与 `hooks/chat/agent-chat-events.ts:994` 完全对称）。

#### 4. Host Brain 会话归属解析（消除 `deviceLane` 错轨）与 `HostExternalTurnRunner`

- **新增 `resolveHostSessionRuntime(session: ChatSession)`（`lib/background-tasks/host-session-runtime.ts`）**：
  1. 读取 `const ref = sessionRuntimeRef(session)`：
     - 若 `ref.kind === "external"`：检查本机 `ExternalAgentManager`（及 `useExternalAgentStore`）中 `ref.agentId` 是否可执行 → 可执行返回 `{ kind: "external", agentId: ref.agentId, externalSessionId: externalLink(session.engineSession)?.nativeId }`；否则返回 `{ kind: "unreachable", reason: "external_agent_unavailable" }`。
     - 若 `ref.kind === "host"`：检查本 Host `external-agent-config-store` 是否持有 `ref.configId` 且可挂载 → 返回 `{ kind: "host", configId: ref.configId, externalSessionId: ... }`；否则 `{ kind: "unreachable" }`。
  2. 若 `ref.kind === "builtin"`，**必须检查 `session.remoteExternalOwners` 防 `deviceLane` 错轨**：
     - 取出 `remoteExternalOwners` 中 `updatedAt` 最新的条目 `${agentId}:${externalSessionId}`（其中 `agentId` 对应 `mountHostConfigAgent` 的 `host-config:<configId>` 或直接 `configId`）；
     - 对比最近一条 builtin 助手回复时间戳（若会话后来被人在 builtin 轨道续聊，则 builtin 胜出）；
     - 若最新所有者仍是 Host 外部配置：查配置库确认该配置存在且就绪 → 返回 `{ kind: "host", configId, externalSessionId, revision }`；若配置已删/停用 → 返回 `{ kind: "unreachable", reason: "host_external_config_unavailable" }`（**绝不静默回落到 `builtin` sidecar**！）。
  3. 其余情况返回 `{ kind: "builtin" }`。
- **新增 `HostExternalTurnRunner`（`lib/background-tasks/host-external-turn.ts`）**：
  - 与 `host-delivery-lane.ts` 共用 `acceptChatTurn`（写 `background-result` 用户消息行 + `workSubmissions` 幂等键 `deliveryId`）与 `preparePersonalDerivedHistory`；
  - 派发阶段：
    1. 按 `resolveHostSessionRuntime` 结果：若为 `host` 配置则调 `admitExternalAgentRun` + `mountHostConfigAgent` 获取受管 `agentId`（结束后 `releaseExternalAgentRun`）；若为本地 `external` 则直接用 `getExternalAgentManager()`；
    2. 按 D4 挂载 Host 本地 Cognia MCP Tool Host（见 §6.3）；
    3. 调用 `ExternalAgentManager.execute(agentId, visibleText, bindPersonalEgressOptions({ sessionId: externalSessionId, workingDirectory, permissionMode: resolvedSessionMode /* 沿用会话经 RunAuthorityV1 钳制的模式，绝不带 LOCAL_PERSON_RUN */, onPermissionRequest: unattendedApprovalHandler /* 4 层持久权限栈：toolRules -> Auto-Review -> createUnattendedPark(30m + run://approval-pending 推送) -> needs_approval */, ... }, { sessionId, executionRunId: receipt.runId }))`；
    4. 收集完整回复文本、`tokenUsage` 与新的 `result.sessionId`，经 `commitMessageDelta` 原子写入带 `providerId: "external"` 与 `externalAgent` 元数据的 assistant `UIMessage`，更新 `session.engineSession` 与 `remoteExternalOwners`，调用 `recordExternalAgentUsage` 记账；
    5. 调用 `settleWorkSubmission` 结算账本（成功/失败均释放租约），并触发回调 `onExternalTurnSettled(sessionId)` 通知 `runtime-brain.ts` 执行 `afterTurnSettles → maybeDrainBackgroundResults(sessionId, { turnSettled: true })`（同时在 `remote-run-service.ts` 远端交互式外部回合结束时也发射该内部通知，使交互回合结束后能立即 drain 排队后台结果）。
- **`lib/background-tasks/host-delivery-lane.ts` & `runtime-brain.ts` 更新**：
  - 用 `resolveRuntime: (session) => Promise<HostSessionRuntimeResolution>` 替换 `isBuiltinRuntime`；
  - `isReachable` 对 `builtin`、`external`、`host` 返回 `true`，对归档会话或 `unreachable` 返回 `false`；
  - `runtime-brain.ts` 同时监听 `onClaudeMessage`（builtin）和 `onHostExternalTurnEnded`（external/host）两个回合结束源。

---

### 6.3 Phase 2 & 3 契约：Host 侧外部会话、外部 Teammate 的 MCP Tool Host 挂载与上游 MCP 过滤代理（D4 + 雷 7）

#### 1. 复用既有双底座（禁止另起炉灶，Working Rule 1）

不新建第二套独立 MCP proxy 进程！仓库内 `sidecar/src/mcp/` 已经具备所需的全部两半能力，直接拼装扩展即可：

- **服务端底座 — `sidecar/src/mcp/servers/tool-host.ts`**（`createToolHostManager`）：已实现本机认证 loopback `127.0.0.1:0` Streamable HTTP MCP 服务（`Bearer <token>`、`Host` 校验、拒 `Origin`）、按会话 `Lease` 生命周期管理、PreToolUse/PostToolUse 钩子、**`permission_request` 交互审批往返**、PII/注入防护，以及**原生沙箱/容器/microVM 反向 TCP 桥**（`sandbox.toolHost.open/register/renew/close`）。
- **上游客户端与四轴策略底座 — `sidecar/src/mcp/client/tools.ts`**：已实现 `@modelcontextprotocol/sdk` 官方 `Client`（支持 `stdio` / `http` Streamable / `sse`）、出站 SSRF 守卫（`createMcpEgressGuard` + `validateRemoteUrl`）、并发限流与熔断、以及**与 AI SDK 完全一致的四轴策略引擎**（`mcpToolAllowlistDenies`、`mcpToolGlobDenies`、`resolveForToolCall` 覆盖 `disallowedTools` + `disallowedMcpToolPatterns` + `mcpToolAllowlist` + `toolPermissionRules` + `permissionRuleset`）。
- **调用桥与去重底座**：`lib/ai/agent/external/session/renderer-tool-host.ts`（`createRendererToolHost`）+ `lib/ai/agent/external/capability/bridge-dedup.ts`（`deduplicateExternalBridgeBuiltins`）。

> **为什么不用 `sidecar/src/mcp/relay/index.ts`？** 该 relay 只做裸 stdio 转发，既不做 `tools/list` 过滤与 `tools/call` 策略/审批拦截，还通过 `COGNIA_MCP_RELAY_CONFIG` 环境变量把上游密钥暴露给子进程配置。走 `tool-host.ts` 后，上游密钥/OAuth 凭据**永远留在 Host sidecar 内**，外部 CLI 只拿到一次性会话 Bearer Token。

#### 2. 雷 7 紧急止血（Phase 1 优先合并，零依赖）

1. **堵死 Fail-Open Bug A**（`lib/ai/agent/external/runtimes/acp/resolve-acp-mcp-servers.ts:140–155`）：
   - `ResolvedMcpRestrictions` 新增 `disallowedMcpToolPatterns?: Record<string, readonly string[]>`；
   - `restrictedServerNames` 增加 `Object.hasOwn(restrictions.disallowedMcpToolPatterns ?? {}, name)`（非空数组即判为受限），彻底堵死能力缓存为空时 glob 禁令被静默放行的漏洞。
2. **修好配对 Host 崩溃 Bug B**（`hooks/chat/agent-chat-external-turn.ts:1218–1225, 1760`）：
   - 当 `hostSelection` 为真（配对 Host 外部会话）时，**跳过**客户端侧 `resolvedMcpServerMapToAcpConfigs(sendOptions.mcpServers, sendOptions)`，绝不向 `executeOnRemoteHostAgent` 传递客户端本地 MCP（由下方 Host 侧 `remote-run-service.ts` 自主装配 Host 自己的 MCP Server）。

#### 3. 上游 MCP 本地过滤代理契约（根治雷 7，扩展 `tool-host.ts`）

- **路由与 Lease 级上游连接池**：
  - `sidecar/src/mcp/servers/tool-host.ts` 除保留既有的 `/cognia-tools` 与 `/cognia-plugin-tools` 外，为受策略约束的（或由 Host 代理的）上游 MCP Server 挂载 `/mcp/<encodeURIComponent(serverName)>`（同用该 `Lease` 的一次性 `Bearer <token>` 鉴权）。
  - **禁止按次 HTTP POST 现拉现建上游连接**（Trap 5）：上游 `@modelcontextprotocol/sdk` `Client` 实例池化在 `Lease` 上（按需连接、复用传输、在 `destroy(lease)` 中统一关闭子进程与连接）。
- **`tools/list` 过滤 + `tools/call` 四轴策略与审批**：
  - `tools/list`：拉取上游工具目录后，直接调用 `sidecar/src/mcp/client/tools.ts` 的 `mcpToolAllowlistDenies`、`mcpToolGlobDenies`、`disallowedTools` 与硬 `deny` 规则，**从返回列表中物理剔除被禁工具**，让外部 Harness 看不到也调不到；并对工具描述执行 `assertSafeToolDefinitions`。
  - `tools/call`：再次服务端强制复核全部四轴规则（防止模型绕过 `tools/list` 硬拼工具名调用）：
    - 命中 `deny` / 不在 allowlist / 命中 glob → 返回标准 MCP `isError: true` 拒绝（绝不触达上游）；
    - 命中 `toolPermissionRules`（`"ask"`）或 `permissionRuleset`（带参数匹配 `"ask"`）→ 复用 `tool-host.ts` 既有 `permission_request` 往返协议路由到桌面 UI 或 `remote-run-service.ts` 的 `registerDecision`（超时严格 fail-closed 拒绝）；
    - 放行后执行 PreToolUse 钩子 → 调上游 `client.callTool` → 返回结果经出站 PII/content-safety 门禁 + PostToolUse 钩子后回传。
  - **非 Tool MCP 能力透传**：当上游声明支持时，按需转发 `resources/list`、`resources/read`、`resources/templates/list`、`prompts/list`、`prompts/get`（全部经 PII + content-safety 门禁）；`elicitation/create` 复用 `client/tools.ts` 的 Host 决策桥。
- **6 个必须硬防的代码库陷阱（Confirmed Traps）**：
  1. **【安全红线 · ADR-0243 3C】严禁把代理上游 MCP 塞进 `isToolHostMcpServer()`**：
     - `lib/ai/agent/external/manager.ts:1209–1212` 在含 `personal` 标记的回合里靠 `isToolHostMcpServer` 剥离所有第三方 MCP Server。
     - **契约**：`TOOL_HOST_SERVER_NAMES` 严格保持 `Set(["cognia-tools", "cognia-plugin-tools"])`；`RendererToolHost.start()` 返回结构拆分为 `{ mcpServers, proxiedMcpServers, catalogFingerprint, sandboxToolHostLeaseId }`（或显式字段区分内置 vs 代理上游），确保 `personal` 回合仍然自动剥离所有第三方上游 MCP（哪怕经过本地代理）！
  2. **ACP 出站 PII 门禁 Bearer 掩码**（`packages/agent-acp/src/client.ts:4741–4786` & `renderer-tool-host.ts:532–550`）：
     - 代理的 `/mcp/<name>` 端点在 `RendererToolHost` 启动成功后必须登记进 `localMcpCredentials`（使 `isTrustedLocalMcpCredential` 返回 `true`），否则 ACP 的 `outboundGate` 会把 loopback `Authorization: Bearer <token>` 当泄露凭据拦截 `session/new`。
  3. **沙箱 `sendOptions` 裁剪与受信任工作区 MCP 桥接（Q4 已定稿）**（`renderer-tool-host.ts:512–522`）：
     - 沙箱/远端场景下 `renderer-tool-host.ts` 当前会把 `sendOptions` 裁剪掉 `mcpServers`/`mcpToolAllowlist`/`disallowedMcpToolPatterns`/`toolPermissionRules`。按 Q4 决策，扩展时对所有**已启用且受工作区信任的 MCP Server（含远程 `http`/`sse` 与本机 `stdio`）** 均保留策略字段并经 `tool-host.ts` + `sandbox.toolHost` 反向桥代理进沙箱，同时保留 `tools/list` 过滤、`tools/call` 四轴拦截与上游密钥不出 Host sidecar 的隔离保证。
  4. **仅支持 `stdio`（`mcpCapabilities.http === false`）的外部 ACP Agent**（`packages/agent-acp/src/client.ts:1052, 2502`）：
     - `codex-app-server`、`opencode-v2`、`pi-rpc`、`dsh-sdk` 及 `http: true` 的 ACP Agent 均直接接受 `type: "http"` + `headers` 代理端点；
     - 对声明 `mcpCapabilities.http === false` 的纯 `stdio` ACP Agent（或完全不接收 `mcpServers` 的 `codebuff`/`continue`），保持 fail-closed 拒跑（或后续按需提供仅持一次性会话 Token 的薄 `stdio→127.0.0.1` 转发器，绝不暴露上游密钥）。
  5. **三处调用点统一切换**：
     - 桌面对话（`agent-chat-external-turn.ts:1218`）、Squad 外部 Teammate（`dispatch-teammate.ts:892`）、外部 Subagent（`plugin/agent-sdk/dispatch.ts:587`）均统一经 `resolveExternalMcpServers`：无策略限制且允许直连的走直连或统一代理；凡携带任意 `disallowedTools` / `disallowedMcpToolPatterns` / `mcpToolAllowlist` / `toolPermissionRules` / `permissionRuleset` 的服务器，**不再抛错炸对话**，而是交由 `tool-host.ts` 代理挂载（若目标协议完全不支持 MCP 代理则诚实 fail-closed）。
  6. **与 4B 的协同收益**：所有经 `tool-host.ts` 代理的上游 MCP Server 天然具备按工具强制拦截能力，`launchChildRun` 的 `AgentCapabilityGrantV1` / `RunAuthorityV1` 对 MCP 工具的 `tools.deny` / `tools.restrictTo` / `mcpToolAllowlist` 约束从此可在全协议上真实落地。

#### 4. `remote-run-service.ts`（配对 Host 外部会话）挂载契约

- **条件**：目标配置对应协议具备 MCP 能力（`mcpLevel === "native" || "equivalent"`），且 `request` 未显式禁用工具（`toolSurface !== "none"`）。
- **工具面与 Host MCP 装配**：在 Host 侧根据 `request.chatSessionId` 的 `ChatSession` + Host `AppSettings` 经下沉后的 `lib/chat/send-options.ts` 构建投影用 `SendOptions`：
  - 内置工具遵循 ADR-0268 精简原则（默认套用 `deduplicateExternalBridgeBuiltins`，尊重 `externalAgentBridgeFullBuiltins` 开关，暴露 `dispatch_agent` 与插件工具）；
  - Host 侧已启用且授权给该工作区的上游 MCP Server（含带工具限制规则的服务器）一并经本机 `tool-host.ts` 代理挂载（解决 Bug B，彻底无需客户端反向隧道）。
- **审批桥**：`toolHost.start({ ..., onPermissionRequest })` 将来自 `cognia-tools`、`cognia-plugin-tools` 与 `/mcp/<name>` 上游代理的权限询问统一转为 `permission_request` 帧，走 `remote-run-service.ts` 既有 `registerDecision(run, event)` 路由到配对客户端的 `PendingDecisionSurface`（超时 `DECISION_TIMEOUT_MS = 120_000ms` 严格 fail-closed 拒绝）。
- **生命周期**：绑定到单次 `remote-run`（或支持 `backgroundTurns` 的外部会话），在 `finally` 中必调 `toolHost.pause()` / `close()` 释放 loopback 端口、上游连接池与租约；继续保持 `remote-execute.ts:361` 拒绝客户端私自塞入客户端本地 `mcpServers`。

#### 5. `dispatch-teammate.ts` `runExternalBacked`（Squad 外部 Teammate）挂载契约

- **条件**：`settings?.selfInvokeTools?.teamCollaboration === true`（或团队级显式启用）且外部协议具备 MCP 能力（`mcpLevel === "native" || "equivalent"`）。
- **身份与会话绑定**：
  - 为该外部 teammate 回合分配稳定的 team dispatch session id（例如 `team:${teamCtx.runId}:${teammate.id}:${args.taskId}`）；
  - 调用 `registerTeamDispatchContext(dispatchSessionId, { teamId: teamCtx.teamId, teammateId: teammate.id, teammateName: teammate.name, runId: teamCtx.runId, taskId: args.taskId, executionRoot })`；
  - 用该 `dispatchSessionId` 与 `kind: "team"` 构造受 `RunAuthorityV1` / `permissionCeiling` 约束的投影 `SendOptions`（开放 `teamToolFamily`，关闭重复 `coreFiles`，并将 `resolvedCaps.mcpServerIds` 中带工具限制规则的上游 MCP 一并走 `tool-host.ts` 代理挂载），合并进 `context.custom.mcpServers` 传给 `manager.execute`；
  - `onPermissionRequest` 接入 Squad 的无人值守/运行权限策略（遵守 `permissionCeiling` 与 `RunAuthorityV1`）；
  - 回合结束在 `finally` 内必定注销 `unregisterTeamDispatchContext(dispatchSessionId)` 并 `close()` tool host（连带释放上游 MCP 连接池）。
- **不具备 MCP 能力的外部协议**（如 A2A / 无 MCP CLI）：保持优雅跳过，在系统提示与 trace metadata 中诚实标记 `teamCollaborationUnavailable: "protocol_no_mcp"`，不伪造工具。

---

### 6.4 Phase 3 契约：4C `team_delegate` 隔离、回流与 `waiting` 闭环

#### 1. `TeamDispatchContext` 扩展与 `sourceTaskId` 修复

- 文件：`lib/ai/agent/execution/delegation/dispatch-context-registry.ts`
  ```ts
  export interface TeamDispatchContext {
    teamId: string
    teammateId: string
    teammateName: string
    runId?: string
    /** 当前 teammate 正在执行的任务板 Task ID（修复 sourceTaskId 错传 runId） */
    taskId?: string
    /** 当前 teammate 的隔离工作区路径 */
    executionRoot?: string
  }
  ```
- 新增运行期内存注册表 `lib/squads/squad/active-run-registry.ts`（按 `runId` 持有当前活跃 Squad run 的 `durableEnvironment` / `workspaceController` / `repositories` 只读句柄，run 结束自动注销），避免在 `TeamDispatchContext` 塞入重量级对象或泄漏跨 run 引用。
- `lib/squads/collaboration-tools.ts:1234` 改为：
  `sourceTaskId: caller.taskId ?? caller.runId ?? \`adhoc:${caller.teammateId}\``，同时把 `sourceTeammateId: caller.teammateId`与`sourceRunId: caller.runId`写入`delegation.metadata` 供回流定位。

#### 2. 双调用方 Worktree 隔离契约

- **统一主仓库解析 helper** `resolveSquadPrimaryWorkingDir(team)`:
  `team.config?.repositories?.find((r) => r.role === "primary")?.path ?? team.config?.repositories?.[0]?.path ?? team.config?.workingDir`（修复多仓 Squad 返回 `undefined` 的 Bug）。
- **Caller 1：活跃 Squad 内发起的委派**（`sourceRunId` 命中 `active-run-registry`）：
  - 对 `kind === "external"` 与可写 `kind === "background"`，在 `runDelegation` 调用 `launchChildRun` 前，通过活跃 Squad run 的 `durableEnvironment.adapter.openChild(...)`（或 fallback `workspaceController.openDispatch(...)`）以 `taskId = delegationId` 申请独立 worktree lease，将 `lease.executionRoot` 作为 `workingDirectory` / `cwd` 传入 `launchChildRun`；
  - 终态结算时：
    - `completed` → 调用 `lease.settle("ready")` 并记录 candidate 到 `workspaceController.recordChildResult(...)`，纳入该 Squad run 的 ADR-0227 `integrateTeamRun` 审校与合并队列；
    - `failed` / `timeout` / `cancelled` → 调用 `lease.abort()`（释放并清理脏 worktree）；
    - `waiting`（A2A）→ **保持 lease 存活并绑定到 parked external delegation 句柄**，直至 `continueParkedExternalJob` / `cancelParkedExternalJob` 最终结算时再 `settle()` / `abort()`！
- **Caller 2：无活跃 Squad run 的独立工作流委派**（`action.team.delegate`）：
  - 若 `primaryWorkingDir` 存在且为 git 仓库，调用 `acquireWorkspaceBundle`（`lib/task-workspace/client.ts`）为本次委派创建独立任务级 worktree（owner = `executionRunId`），将 worktree 路径作为 `workingDirectory` 传给外部 Agent；终态由 `runDelegation`（或 parked 结算回调）完成變更捕获与清理，绝不直接裸写主 checkout。若目标目录非 git 仓库或未配置目录，则显式记录 observation 并降级或按策略处理（见 Q3）。

#### 3. 新增查询/回收工具与完成回流闭环

- `lib/squads/collaboration-tools.ts`（`TEAM_TOOL_NAMES`）新增 2 个工具：
  1. `team_delegation_status({ delegationId? })`：查询指定委派（或本团队全部委派）经 `projectDelegation(record, executionRun)` 投影后的最新状态（含 `runStatus: "waiting" | ...`、耗时、错误摘要、是否已可回收）。
  2. `team_collect_delegation({ delegationId })`：获取委派的完整结果文本（若仍在运行返回当前状态提示；若为 `waiting` 返回中断原因与 interruptId 提示；输出经 `visibleTeamToolResult` 个人可见性投影）。
- **`settleTeamDelegation` 完成回流**：
  1. **修复 `timeout` 时间戳**：`stores/squads/agent-team-store/slices/actions.slice.ts:1505` 把 `"timeout"` 加入设置 `completedAt` 的终态集合。
  2. **Durable Task Comment**：若 `record.sourceTaskId` 是团队任务板上的真实 taskId，将经 PII 门禁（`redactTeamTextForPersistence`）截断/脱敏后的委派结果摘要写入 `addTaskComment`（持久化在 `agentTeamTasks`，刷新不丢）。
  3. **活跃父 Teammate 实时回流**：通过 `record.metadata?.sourceRunId` 与 `sourceTeammateId` 查找 `listAgentTeamChildRuns(sourceRunId)` 中该 teammate 尚未结算的活跃 child run，若存在则走与 `deliverPeerMessage` 相同的 `getDurableTeamCoordinator().steer(child.id, framedDelegationResult)` 实时注入（经 PII 门禁，明确用数据围栏包裹防 prompt injection）。
  4. **父回合已结束时的兜底回流**：若父 teammate 回合已结算但 `sourceRunId` 仍在运行，向 Squad lead 的活跃 child run 或 durable run observation/board 写入可感知的委派完成通知（供 lead 下一轮 replan 消费），不再静默蒸发。
  5. **UI 可见性**：`components/squads/delegations-panel.tsx` 在已完成行上渲染可展开/折叠的 `row.result`（及 `waiting` 状态对应的“等待输入/审批”跳转提示），新增双语 i18n key（`i18n/messages/{en,zh-CN}/**`）。

#### 4. A2A `waiting` 反向结算桥（彻底消除三连 Bug）

- **删除死代码**：移除 `lib/squads/delegation-orchestrator.ts:338` 的 `if (outcome.status === "waiting") return "failed"`，将 `delegationStatusFor` 参数类型收窄为 `Exclude<ChildRunOutcome, { status: "waiting" }>`，由编译期保证无遗漏。
- **建立双向结算桥**：
  - 在 `lib/execution/launch-child-run.ts` 新增轻量的 parked external settlement 通知机制（`onParkedExternalJobSettled(listener)`，或在 `continueParkedExternalJob` / `cancelParkedExternalJob` 的 `finalize()` 内通过注册表/port 派发 `{ executionRunId, childId, outcome }`，与现有 `loadPort("background-runs")?.settleWaiting(...)` 完全对称）；
  - `delegation-orchestrator.ts` 在 `runDelegation` 收到 `outcome.status === "waiting"` 时：
    1. 在内存中保留 `delegationId ↔ executionRunId` 映射与未释放的 worktree lease；
    2. **不提前 resolve `completionPromise`！** 改为返回一个挂接在该 `executionRunId` 终态结算（或 `cancelDelegation`）上的 Promise；
    3. 当 Run Control 触发 `continueParkedExternalJob`（完成/失败）或 `cancelParkedExternalJob`（取消）时，反向回调触发 `settleTeamDelegation(delegationId, finalStatus, outcome.text ?? outcome.error)` + 结算/中止 worktree lease + 触发 `onTeamDelegationComplete` + resolve `completionPromise`（同时让静默期的 `whenDelegationSettles` 正常 resolve）！
  - **进程重启恢复兼容**：重启后 `useAgentTeamStore.delegations`（若选 Q1 方案 A 持久化）或 `executionRuns` 重建映射；若 `action.team.delegate` 正在等待一个 `waiting` A2A 任务且收到 `ctx.signal` 中止，正常传播 abort 而不再把 `status: "active"` 当成成功输出。

---

## 七、故障模式、并发、恢复与多端兼容性矩阵

| 场景 / 故障域                                                                                              | 现状行为                                                                                     | 目标架构处理与恢复保证                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **桌面端外部回合中收到后台结果**                                                                           | `backgroundDelivery` 触发直接报错；回合结束不 drain                                          | 流式期间 `isIdle=false` 排队；外部回合结束先 `drainSteerVia`（人优先），再 `maybeDrainBackgroundResults` 合并投递。                                                                                      |
| **Host Brain 唤醒外部会话时进程崩溃（accept 后、execute 前）**                                             | 无外部唤醒路径                                                                               | `workSubmissions` 事务已落 user row 与 `externalDispatch` context；重启后 `outbox-runner` 识别 `externalDispatch` 走 `HostExternalTurnRunner` 或停在 `recovery_required`（不走 builtin `sendPrompt`）。  |
| **Host Brain 唤醒外部会话时进程崩溃（execute 已发出后）**                                                  | 无外部唤醒路径                                                                               | `markWorkSubmissionStarted` 已写 `dispatched`；恢复扫描按非幂等规则停为 `recovery_required`，绝不重复触发外部有副作用动作。                                                                              |
| **桌面窗口与 Host Brain 同时收到同一 `jobs://exited`**                                                     | 靠 `claimBackgroundJobDelivery` 互斥，但 Host 若选错 builtin 会错轨                          | 仍由 supervisor `claimBackgroundJobDelivery` 保证全局单消费者；Host 侧先经 `resolveHostSessionRuntime` 判定归属，错配或配置缺失时先返 `isReachable=false`，**在 claim 之前退出**，把机会留给可达客户端。 |
| **配对客户端断网时 Host MCP Tool Host 弹出权限请求**                                                       | 无 MCP Tool Host                                                                             | `registerDecision` 等待 `DECISION_TIMEOUT_MS`（120s）后严格 fail-closed 拒绝，释放工具调用与租约，不挂死外部进程。                                                                                       |
| **并发两个 `team_delegate(external)` 写同一仓库**                                                          | 共享同一 `workingDir`，互相踩踏文件与 git index                                              | 每个委派获取独立 worktree lease（按 `delegationId` 隔离），写完按 `integrateTeamRun` 串行审校/合并。                                                                                                     |
| **A2A 委派处于 `waiting` 时用户取消整个 Squad 或点停止**                                                   | `runControllers` 已在 `waiting` 时被删，取消后状态割裂                                       | `cancelDelegation` 走 `stopRunTree(childRunId)` → 命中 `registerParkedExternalStop` → `cancelParkedExternalJob` → 反向回调释放 worktree lease 并结算 `delegation=cancelled`。                            |
| **三端与静态导出兼容（Desktop Tauri / Web / Mobile Capacitor）**                                           | 正常                                                                                         | 所有新增 `lib/` 代码不引入 Node-only 模块到前端静态包（必要时经动态 import 或 `NODE_ONLY_MODULES`）；Mobile/Web 仅展示 `DelegationsPanel` 投影与审批卡片，不尝试本地 spawn 外部进程。                    |
| **上游 MCP Server 带 `disallowedTools`/`disallowedToolPatterns`/`toolPermissionRules`/`mcpToolAllowlist`** | `resolve-acp-mcp-servers.ts` 直接抛错炸对话（且 `disallowedMcpToolPatterns` 漏检 fail-open） | 经 `sidecar/src/mcp/servers/tool-host.ts` 挂载 `/mcp/<name>` 代理：`tools/list` 物理过滤、`tools/call` 四轴拦截与审批桥路由；纯 stdio 且 `http:false` 的 ACP Agent 诚实 fail-closed。                    |
| **配对客户端本地启用了 MCP Server，向配对 Host 外部配置发消息**                                            | `agent-chat-external-turn.ts:1220, 1760` 透传本地 MCP → `remote-execute.ts:361` 必崩         | 客户端在 `hostSelection` 分支跳过本地 MCP 投影；Host 侧 `remote-run-service.ts` 本地装配并代理 Host 自己的工作区 MCP。                                                                                   |
| **旧版配对客户端连新版 Host**                                                                              | 正常                                                                                         | `remote-run-service.ts` 的 Host 本地 MCP Tool Host 复用既有 `permission_request` 帧格式，无需修改客户端 wire protocol；旧客户端直接渲染标准权限卡片即可交互。                                            |

---

## 八、安全、隐私与信任边界

1. **自动化唤醒的 4 层持久权限模型（ADR-0224 A7 / ADR-0239 / ADR-0243 / ADR-0248 / ADR-0268）**：
   - 后台自动回合**绝不携带 `LOCAL_PERSON_RUN` 手势授权**（不绕过 ADR-0239 出站策略，也不静默提权），但**绝不粗暴使用 `dontAsk` 秒拒导致持久任务中断**；
   - `HostExternalTurnRunner` 直接复用 Cognia 已有的 4 层持久无人值守栈：
     1. **会话模式 + 权威上限**：沿用会话经 `RunAuthorityV1` / `UnattendedPermissionProfileV1` 钳制后的模式（默认 coding 线程为 `acceptEdits`；受限 profile 遵循 `workspace: "sandbox"`、`outbound/secrets/hostConfig: "ask"`）；
     2. **工作区/沙箱自治 + 记忆规则 + Auto-Review 分类器**：命中已记忆 `toolRules`、沙箱内常规工作区操作、以及经 `runAutoModeForTool`（`rules` / `rules+model`）判定的低危操作自动放行；
     3. **持久挂起 + 跨端推送（`createUnattendedPark`）**：真正需要人工拍板的高危/出站/凭据操作，在 `agent-turn` `executionRuns` 上挂起 30 分钟 TTL（`UNATTENDED_PARK_TTL_MS`，且经 `holdExecutionClockFor` 暂停超时计时）的 `tool_approval` interrupt，经 `run://approval-pending` 推送唤醒配对手机或桌面 Cockpit；用户批准后原位无缝恢复执行；
     4. **体面降级（`createUnattendedPermissionResponder`）**：仅在 30 分钟超时无人响应或用户明确拒绝时，返回清晰提示并将运行标为 `needs_approval`（而非硬崩丢失上下文）。
2. **跨引擎 Fail-Closed 权限不变量（ADR-0198 / ADR-0243）**：
   - 任何协议无法原生强制执行的 `RunAuthorityV1` 或 `AgentCapabilityGrantV1` 收窄子字段，必须在写 `executionRuns` 与启动外部进程前明确拒跑（`unsupported_authority` / `grant_not_honoured`），绝不「记一条 warn 后放行」。
3. **出站 PII 与个人可见性门禁（Working Rule & `packages/redact`）**：
   - `HostExternalTurnRunner` 在送入 `ExternalAgentManager.execute` 前必须走 `preparePersonalDerivedHistory`（含双检竞态保护，与 `host-delivery-lane.ts:154–156` 一致）与 `bindPersonalEgressOptions`；
   - `team_delegate` 回流写 `addTaskComment` 与 `coordinator.steer` 前必经 `redactTeamTextForPersistence` / `hasNoLeakingPiiDeep`，且委派输出在注入父 teammate 时使用不可信数据围栏（参照 `completion-delivery.ts` 的 `fenceUntrusted`）防间接 Prompt Injection；
   - `team_collect_delegation` / `team_delegation_status` 输出必经 `visibleTeamToolResult`。
4. **工作区路径与凭证隔离**：
   - `Host` 侧 `createRendererToolHost` 仅绑定 `127.0.0.1` loopback + `Authorization` 一次性租约凭据（经 `isTrustedLocalMcpCredential` 校验），随回合 `finally` 必关闭；
   - **上游 MCP 凭据不出 Host + ADR-0243 3C 个人回合隔离**：经 `tool-host.ts` 代理的上游 MCP Server 的 API Key / OAuth Bearer Header 永远保留在 Host sidecar 内存中，不传入外部 CLI 进程环境；且代理上游端点与 `isToolHostMcpServer()` 严格区分，保证带 `personal` 标记的回合依然剥离所有第三方上游 MCP；
   - **沙箱边界（Q4 已拍板）**：容器/microVM 内外部 Agent 可经 `sandbox.toolHost` 访问全部受信任工作区 MCP（含本机 `stdio` 与远程 `http`/`sse`），所有调用仍强制经过 `tool-host.ts` 四轴策略过滤、PII 门禁与审批桥，且上游凭据绝不进入沙箱或外部 CLI 进程；
   - 独立 worktree lease 在 `failed` / `timeout` / `cancelled` / 异常退出时必调 `abort()` 清理，防止遗留孤儿 worktree 占用磁盘或泄露未审校修改。

---

## 九、可观测性与运维诊断

| 信号类型                | 名称 / 错误码                                                                                                                                          | 维度（严格低基数，禁止写入 prompt/result 原文）                                                                                   | 告警阈值与运维动作                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| **Trace Span**          | `invoke_agent`（既有 `launch-child-run.ts`）+ `host.external_wake`（新增）                                                                             | `targetKind`, `protocol`, `surface`, `outcome`, `authorityRefusal`, `grantRefusal`                                                | `grant_not_honoured` / `unsupported_authority` 突增 → 检查调用方是否向不支持协议（如 A2A）下发收窄字段。                              |
| **Structured Log**      | `background.host_runtime_resolved` / `background.host_external_wake_failed` / `squad.delegation_worktree_aborted` / `squad.delegation_waiting_settled` | `sessionId`, `delegationId`, `executionRunId`, `runtimeKind` (`builtin`/`external`/`host`/`unreachable`), `protocol`, `errorCode` | `runtimeKind=unreachable` 持续出现 → 检查 Host 侧外部配置是否被删或进程未就绪；`worktree_aborted` 失败 → 运维检查孤儿 worktree 清理。 |
| **Diagnostics Code**    | `external_turn_recovery_required`、`host_external_config_unavailable`、`team_collaboration_no_mcp`                                                     | `source: "background-delivery" \| "external-agent" \| "squad"`                                                                    | 在聊天会话/DelegationsPanel 显示可操作提示（重新选择运行时或重跑），不静默吞错。                                                      |
| **Audit / Observation** | `executionRuns` observation：`launcher_authority_applied`、`delegation_worktree_opened`、`delegation_waiting_resumed`                                  | `runId`, `operation`, `protocol`, `branch`                                                                                        | 支持事后在 Runs 详情页完整审计每次外部子运行的权威上限、隔离分支与恢复链路。                                                          |

---

## 十、分阶段实施计划、门禁验证与回滚边界

> 注：所有代码修改遵循 `AGENTS.md` 硬规则——Co-located 单元测试（Rule 3）、双语 i18n（Rule 4）、并发工作树路径精确提交（Rule 8）、禁止 `--no-verify`、用户可见变更附带 `.changeset/*.md`（Rule 6）。

| 阶段                                                                       | 工作包（Work Packages）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 负责角色                   | 窄验证命令（每步必跑）                                                                                                                                                                                                                                                                                 | 退出与回滚边界                                                                                                                                                  |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1：4B 内核收口 + 雷 7 紧急止血**                                   | WP1.1 修复 `LaunchChildRunInput.authority` 在 `squad`/`external`/`agent`/`twin` 四路对子运行自身生效<br>WP1.2 实现 `resolveChildGrants` 子字段 + 协议级 fail-closed 映射并接入 `startExternalEngine` / `startSquadRun`<br>WP1.3 **雷 7 止血**：`ResolvedMcpRestrictions` 补检 `disallowedMcpToolPatterns`（堵死 Bug A）；`agent-chat-external-turn.ts` 对 `hostSelection` 跳过客户端本地 MCP 转发（修好 Bug B）<br>WP1.4 补齐多协议矩阵与 Bug A/B 回归单测                                                                                                                                                                                                                                                                                                                                                         | Kernel / Execution Owner   | `pnpm test -- lib/execution/launch-child-run.test.ts lib/execution/run-authority.test.ts lib/ai/agent/external/policy/run-authority.test.ts lib/ai/agent/external/runtimes/acp/resolve-acp-mcp-servers.test.ts lib/squads/ports/squad-launch.test.ts lib/squads/squad/start-squad-run.test.ts`         | 纯内核代码，无 schema 变更；任一单测或协议 fail-closed 矩阵失败即中止；单 Phase PR 可整体回退。                                                                 |
| **Phase 2：4A 唤醒统一 + Host Tool Host 与上游 MCP 过滤代理（雷 7 根治）** | WP2.1 下沉 `agent-chat-send-options` 纯逻辑至 `lib/chat/` 并更新 4 处 `lib → hooks` 倒挂<br>WP2.2 扩展 `FrozenExecutionContext.externalDispatch` + 修复桌面端 `agent-chat-send.ts` 误杀与 `agent-chat-external-turn.ts` turn-end drain<br>WP2.3 实现 `resolveHostSessionRuntime`（防 `deviceLane` 错轨）+ `HostExternalTurnRunner` + 接入 `host-delivery-lane.ts` / `runtime-brain.ts`<br>WP2.4 **雷 7 根治**：扩展 `sidecar/src/mcp/servers/tool-host.ts` + `client/tools.ts` 实现 Lease 级 `/mcp/<name>` 上游过滤代理（`tools/list` 过滤 + `tools/call` 四轴拦截与审批桥 + `resources`/`prompts` 门禁 + 守住 ADR-0243 3C 与 `localMcpCredentials`）并接入桌面/Subagent/Teammate 三处调用点<br>WP2.5 为 `remote-run-service.ts` 挂载 Host 本地 MCP Tool Host（含 Host 上游 MCP 代理）与 `registerDecision` 审批桥 | Runtime / Brain Owner      | `pnpm test -- lib/background-tasks/ lib/work-submission/ hooks/chat/use-agent-chat.test.ts lib/ai/agent/external/session/renderer-tool-host.test.ts lib/ai/agent/external/runtimes/remote/remote-run-service.test.ts`<br>`pnpm audit:modules`<br>`pnpm sidecar:test && pnpm sidecar:typecheck`         | 零 Dexie schema 变更；`externalDispatch` 字段向后兼容旧记录；若上游代理或 Host Tool Host 出现兼容异常可独立回退至 Phase 1 的 fail-closed 保护而不影响唤醒修复。 |
| **Phase 3：4C Squad 委派闭环 + 外部 Teammate**                             | WP3.1 扩展 `TeamDispatchContext`（`taskId`）+ `active-run-registry` + 修复 `sourceTaskId` 与 `config.repositories` fallback<br>WP3.2 接入双调用方 worktree 隔离（活跃 Squad 走 `durableEnvironment`/`workspaceController` → `integrateTeamRun`；独立 workflow 走任务级 worktree）<br>WP3.3 `runExternalBacked` 挂载 Host MCP Tool Host + `registerTeamDispatchContext` 开放 `team_*`<br>WP3.4 新增 `team_delegation_status` / `team_collect_delegation` + `addTaskComment` + `coordinator.steer` 回流 + `DelegationsPanel` 展示 `result` + `timeout.completedAt` +（按 Q1 决定）持久化<br>WP3.5 删 `L338` 死代码 + 打通 parked external job 反向回写 `settleTeamDelegation` + 修复 `action.team.delegate` A2A `waiting` 假成功 + 补齐 `waiting` 单测                                                               | Squads / Multi-Agent Owner | `pnpm test -- lib/squads/delegation-orchestrator.test.ts lib/squads/collaboration-tools.test.ts lib/squads/teammate/dispatch-teammate.test.ts lib/squads/workflow-nodes/team-ops.test.ts components/squads/delegations-panel.test.tsx`<br>`pnpm i18n:build && pnpm i18n:build:check && pnpm lint:i18n` | 若 Q1 选择新增 Dexie 表，严格走 `dexie-migration` skill 且单独隔离迁移 commit；其余逻辑可按 WP 独立回退。                                                       |
| **Phase 4：全量门禁与对抗复核**                                            | WP4.1 跑全量仓库门禁与构建<br>WP4.2 补齐 `.changeset/*.md`（`cognia-next`, `minor` 或 `patch`）<br>WP4.3 启动独立 `reviewer` subagent 对每个 Phase diff 做最终 correctness / security / regression 复查                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Release / QA Owner         | `pnpm typecheck`<br>`pnpm test:changed`<br>`pnpm lint`<br>`pnpm lint:static-export`<br>`pnpm audit:colocated-tests`<br>`pnpm audit:modules`<br>`pnpm sidecar:typecheck && pnpm sidecar:test`<br>`pnpm i18n:build:check && pnpm lint:i18n`                                                              | 真实桌面/Tauri 外部 CLI 进程实机联调（需本地安装 `codex`/`pi` 二进制）标为本机手工 smoke 验证项，不伪造离线通过。                                               |

---

## 十一、实施细节决策记录（Q1–Q4）

核心架构 D1–D4 以及 Q1、Q3、Q4 已确认；Q2 经深度调研 Cognia 现有体系与业内实践后修订为 4 层持久无人值守方案待确认：

| ID     | 议题                                                                                  | 结论 / 方案                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 状态       |
| ------ | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| **Q1** | **Phase 3**：`TeamDelegationRecord` 及其 `result` 持久化                              | **选定 A：新增 Dexie `squadDelegations` 表**（遵循 `dexie-migration` 升版 + `CORE_TABLE_NAMES` + `pnpm db:governance:write` + PII 脱敏），刷新/重启后 `DelegationsPanel`、`team_collect_delegation` 与 A2A `waiting` 恢复映射全部保留。                                                                                                                                                                                                                                                                                                                                                                                                                              | **Locked** |
| **Q2** | **Phase 2**：`HostExternalTurnRunner` 无人值守外部唤醒权限决策                        | **选定：复用 Cognia 既有 4 层持久权限栈（30 分钟挂起 TTL + 推送手机/桌面审批）**：① 沿用会话经 `RunAuthorityV1`/`UnattendedPermissionProfileV1` 钳制后的模式（不带 `LOCAL_PERSON_RUN`，不绕过 ADR-0239 出站门禁）；② 沙箱内自治 + `toolRules` + Auto-Review 分类器（`runAutoModeForTool`）自动放行常规开发/测试；③ 跨边界/出站/高危 `permission_request` 接入 **`createUnattendedPark`（30 分钟持久 `tool_approval` interrupt + `holdExecutionClockFor` + `run://approval-pending` 推送手机/桌面审批，批准后原位续跑）**；④ 超时/拒绝由 `createUnattendedPermissionResponder` 记 `needs_approval` 体面收尾（并同步补齐 `externalAuthorityOptions` 的 `park` 接线）。 | **Locked** |
| **Q3** | **Phase 3**：无活跃 Squad run 的 `action.team.delegate(external)` 遇到非 git 目录     | **选定 B：退回原目录但强制只读 `plan` 模式**（除非显式传 `allowUnisolatedDir: true`），兼顾纯文档调研类 workflow 与防裸写安全。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | **Locked** |
| **Q4** | **Phase 2（雷 7）**：沙箱内外部 Agent 经 `tool-host.ts` 代理上游 MCP 的边界与代理范围 | **选定：对支持 HTTP MCP 的外部 Harness，所有 Cognia 托管上游 MCP（无论有无工具限制规则，含受信任工作区本机 `stdio` 与远程 `http`/`sse`）统一经 `tool-host.ts` `/mcp/<name>` 代理**（上游密钥/OAuth 永不出 Host sidecar，统一享受 Pre/PostToolUse 钩子、四轴策略、PII 门禁与 `sandbox.toolHost` 桥接）。                                                                                                                                                                                                                                                                                                                                                              | **Locked** |
| **Q5** | **Phase 3（4C）**：`action.team.delegate(awaitCompletion=true)` 遇 A2A `waiting` 行为 | **选定：真正阻塞等待人工恢复/取消（响应 `ctx.signal` 取消）拿到最终终态与 `result` 后再继续 workflow**（失败/取消/超时抛错）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | **Locked** |

---

## 十二、评审记录与待办台账

### 评审记录

| 评审维度                                             | 评审角色                             | 状态                       | 备注                                         |
| ---------------------------------------------------- | ------------------------------------ | -------------------------- | -------------------------------------------- |
| 事实核查与对抗审计（4A / 4B / 4C / 雷 7）            | 4 × Independent `reviewer` Subagents | **Completed (2026-12-21)** | 已完成四路源码 + `git log` 证伪复核并写入§一 |
| 核心架构方向拍板（D1–D4 + 雷 7 复用 `tool-host.ts`） | User / Architecture Owner            | **Approved (2026-12-21)**  | 核心方向锁定                                 |
| 窄实施参数确认（Q1–Q4）                              | User / Architecture Owner            | **Pending**                | 确认后即可直接启动 Phase 1                   |

### 跟进 TODO

| 编号 | 事项                                                                                                                                                        | 负责角色                   | 目标日期（ISO） |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | --------------- |
| T1   | 确认 Q1–Q4 窄实施参数                                                                                                                                       | Architecture Owner         | 2026-12-22      |
| T2   | 实施并验证 Phase 1（4B：`launchChildRun` authority 三路修复 + 协议级 grants 映射 + 雷 7 Bug A/B 止血）                                                      | Kernel / Execution Owner   | 2026-12-24      |
| T3   | 实施并验证 Phase 2（4A：`send-options` 下沉 + 桌面唤醒 + `HostExternalTurnRunner` + `tool-host.ts` 上游 MCP 过滤代理 + `remote-run-service` MCP Tool Host） | Runtime / Brain Owner      | 2026-12-28      |
| T4   | 实施并验证 Phase 3（4C：worktree 隔离 + 外部 Teammate 协作工具 + collect/steer 回流 + A2A `waiting` 反向结算）                                              | Squads / Multi-Agent Owner | 2027-01-03      |
| T5   | 完成 Phase 4 全量门禁、Changeset 与独立 `reviewer` 终审                                                                                                     | Release / QA Owner         | 2027-01-05      |

---

## 十三、源码证据索引（Sources）

- **4A 后台唤醒、桌面发送链、Host Brain 与会话归属**：
  - `lib/background-tasks/host-delivery-lane.ts`
  - `lib/background-tasks/runtime-brain.ts`
  - `lib/background-tasks/result-delivery.ts`
  - `lib/background-tasks/room-delivery-lane.ts`
  - `lib/background-tasks/squad-handoff-outbox.ts`
  - `hooks/chat/background-result-runtime.ts`
  - `hooks/chat/use-agent-chat-controller.ts`
  - `hooks/chat/agent-chat-send.ts`
  - `hooks/chat/agent-chat-external-turn.ts`
  - `hooks/chat/agent-chat-events.ts`
  - `hooks/chat/agent-chat-send-options.ts`
  - `lib/sync/host-state-service.ts`
  - `lib/sync/handlers/sessions.ts`
  - `lib/agent/session-runtime-choice.ts`
  - `lib/ai/agent/runtime-catalog/types.ts`
  - `lib/work-submission/service.ts`
  - `lib/work-submission/chat-adapter.ts`
  - `lib/work-submission/stored-chat-dispatch.ts`
  - `lib/work-submission/outbox-runner.ts`
  - `lib/headless/runtimes/initializers.ts`
  - `lib/ai/agent/execution/permissions/unattended-park.ts`
  - `lib/ai/agent/execution/permissions/unattended-responder.ts`
  - `lib/ai/agent/execution/permissions/auto-mode-runner.ts`
  - `packages/plugin-contract/src/types/agent-config/unattended-permission.ts`
  - `lib/headless/person-agent/runner.ts`
  - `lib/execution/run-approval-push.ts`
  - `scripts/gates/convergence/inventories/lib-ui-imports.json`
- **4A & D4 & 雷 7 外部 MCP Tool Host、上游过滤代理与配对 Host 远端执行**：
  - `lib/ai/agent/external/runtimes/acp/resolve-acp-mcp-servers.ts`
  - `lib/ai/agent/external/session/renderer-tool-host.ts`
  - `lib/ai/agent/external/capability/bridge-dedup.ts`
  - `lib/ai/agent/external/runtimes/remote/remote-execute.ts`
  - `lib/ai/agent/external/runtimes/remote/remote-run-service.ts`
  - `lib/claude/build-options.ts`
  - `lib/mcp/tool-rules.ts`
  - `lib/mcp/mode-selection.ts`
  - `sidecar/src/mcp/servers/tool-host.ts`
  - `sidecar/src/mcp/client/tools.ts`
  - `sidecar/src/tools/builtin/registry.ts`
  - `packages/agent-acp/src/client.ts`
  - `crates/cognia-companion-rpc/src/sidecar_runtime.rs`
- **4B 子运行启动器、RunAuthority 与 Capability Grant**：
  - `lib/execution/launch-child-run.ts`
  - `lib/execution/launch-child-run.test.ts`
  - `lib/execution/run-authority.ts`
  - `lib/ai/agent/external/policy/run-authority.ts`
  - `lib/ai/agent/external/policy/run-authority.test.ts`
  - `lib/ai/agent/external/manager.ts`
  - `packages/plugin-contract/src/types/agent-config/agent-capability-grant.ts`
  - `packages/plugin-contract/src/types/execution/acting-identity.ts`
  - `packages/plugin-contract/src/types/agent/permission-ceiling.ts`
  - `types/modules/ports/squad-launch.ts`
  - `lib/squads/ports/squad-launch.ts`
  - `lib/squads/squad/start-squad-run.ts`
  - `lib/squads/squad/squad-run-records.ts`
  - `lib/plugin/agent-sdk/dispatch.ts`
  - `lib/squads/room-handoff/decide.ts`
- **4C Squad 委派、工作区隔离、外部 Teammate 与 A2A `waiting`**：
  - `lib/squads/delegation-orchestrator.ts`
  - `lib/squads/delegation-orchestrator.test.ts`
  - `lib/squads/delegation-view.ts`
  - `lib/squads/collaboration-tools.ts`
  - `lib/squads/teammate/dispatch-teammate.ts`
  - `lib/squads/workspace/registry-controller.ts`
  - `lib/squads/workflow-nodes/team-ops.ts`
  - `lib/squads/definition-contract.ts`
  - `lib/ai/agent/execution/delegation/dispatch-context-registry.ts`
  - `lib/execution/control-handlers.ts`
  - `stores/squads/agent-team-store/store.ts`
  - `stores/squads/agent-team-store/dexie-bridge.ts`
  - `stores/squads/agent-team-store/slices/actions.slice.ts`
  - `components/squads/delegations-panel.tsx`
  - `packages/agent-a2a/src/client.ts`
