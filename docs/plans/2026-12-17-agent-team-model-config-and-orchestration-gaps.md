# AgentTeam (Squads) 多模型配置、协作与编排实施计划

**状态**　2026-12-17 已复查，待实施。复查对象为本地 `dev` 工作树（核对时 HEAD 为 `42f164886c`），包含尚未提交的修改和新增的 SSH 工作区代码。单独检出该提交不能复现全部结论。

**范围**　保留原 14 个 GAP 编号，分别核对配置入口、运行时调用、契约和现有测试。第 0、1 节记录现状，第 2–4 节列出约束、建议和待决事项，第 5 节区分本次实测与后续验收。

原始材料（全景调研与交互原型）未随仓库发布。本次未核验外部产品版本、原型或行业排名，以下判断以仓库实现为准。

## 0. 复查结论

14 项中，5 项在限定范围内属实，8 项部分属实，1 项原前提失效。

**先修用量采集、通道覆写和已知基线测试失败，再扩大配置入口。** 当前成员即使配置并命中了正确模型，Squad 也可能因 `readUsage` 字段形状不匹配丢掉整轮用量；仅靠能力目录指定外部预设时，最终通道还可能被 `channelFromSpec` 覆写回 `sidecar`。仅补齐计价时的模型候选，无法让预算、子任务记录和用量页恢复一致。另有三处会改变原排期。

- **取消 P1-1 的原实施假设。** [ADR-0268 §11](../content/docs/en/adr/0268-daily-coding-drives-official-harnesses-through-one-converged-loop.md) 已取代 [ADR-0230](../content/docs/en/adr/0230-best-of-n-attempts-share-a-frozen-base.md) 并删除 Best-of-N。恢复竞速功能需另行决策。
- **P1-4 从现有运行详情扩展。** 用户已经可以对指定子运行发送 Steer。两个拟新增的 Hook 事件也已有定义，待决的是在 Squad 中何时阻断、如何返工。
- **P2 只列增量。** Companion 已提供 Host 级 A2A Agent Card 路由，Remote Worker 已按兼容性和负载选机。轻量 SSH 工作区与跨 Host 派发是两条不同路径。

### 当前执行路径

| 入口                 | 实际行为                                                                                                                                                                                                                                       | 主要依据                                                                                                                                                                                                                                                                       |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Lead 规划、审阅      | `runLeadTurn` 调用 `buildLeadExecutionConfig` 和 `executeAgent`。Lead 自身配置优先，其次是应用默认值。换 Provider 且未指定模型时，不带入其他 Provider 的应用默认模型。未读取 Team 默认模型或成员执行绑定。                                     | [runtime deps](../../lib/squads/agent-team-runtime-deps.ts)、[lead-execution](../../lib/squads/squad/lead-execution.ts)                                                                                                                                                        |
| 内置工具执行         | `teammateToCharacter` 对模型依次取 `modelHint`、成员、基础 Agent、Team，对 Provider 依次取成员、基础 Agent、Team。两列独立取值。`resolveSendOptions` 还会处理会话、角色模型、应用默认值和路由，可能发生提交前回退。                            | [teammate-character](../../lib/squads/teammate/teammate-character.ts)、[build-options](../../lib/claude/build-options.ts)、[dispatch-teammate](../../lib/squads/teammate/dispatch-teammate.ts)                                                                                 |
| 内置文本执行         | `channelFromSpec` 可因显式 completion 或缺少可用 Host 返回 `text`。`runTextOnly` 传入的选模信息仅有可选的 `modelHint`。`runCompletionRail` 可读取应用设置。标准 Squad 启动还需通过 Host 就绪检查，不能把文本分支等同于所有 Web / Mobile 运行。 | [执行解析器](../../lib/ai/agent/execution/resolve-agent-execution-spec.ts)、[agent-executor](../../lib/ai/agent/agent-executor.ts)、[start-squad-run](../../lib/squads/squad/start-squad-run.ts)                                                                               |
| 外部成员             | `runExternalBacked` 传入原生模型 `teammate.config.model ?? modelHint`。`cogniaModel` 是独立的网关绑定，显式 `null` 选择原生模式，精确固定的外部配置可保留自身的网关绑定。请求的外部实例无法解析时派发报错。                                    | [外部实例解析](../../lib/squads/teammate/resolve-external-backing.ts)、[派发](../../lib/squads/teammate/dispatch-teammate.ts)、[外部管理器](../../lib/ai/agent/external/manager.ts)                                                                                            |
| 显式 Router + Fusion | 本地普通分支前尝试成员 Fusion。`auto` 保持原路径，另有 `direct`、`cascade`、`panel`、`delegate`。显式选择受总开关和熔断状态约束，`delegate` 另需项目工作区。单独关闭 `surfaces.agentsWorkflows` 不禁用显式模式。                               | [模式枚举](../../packages/plugin-contract/src/lib/router-fusion/gate/explicit-run.ts)、[explicit-run](../../lib/router-fusion/gate/explicit-run.ts)、[feature-gate](../../lib/router-fusion/gate/feature-gate.ts)、[成员适配](../../lib/squads/teammate/member-fusion-turn.ts) |
| Remote Worker        | 非 `colocate` 目标先走远端准入、选机、租约和交接。远端分支在本地 Fusion 和普通分支之前返回。关闭远端开关时，保存的远端目标会被拒绝。                                                                                                           | [派发](../../lib/squads/teammate/dispatch-teammate.ts)、[Worker 选择](../../lib/squads/workers/remote-worker-runtime.ts)                                                                                                                                                       |

**计数与默认值。** [Runtime 选择器](../../components/squads/runtime-options.ts) 当前共 40 个选项，包括 `claude` 和 39 个[内置可执行预设 ID](../../lib/ai/agent/external/config/presets.ts)。同一产品可有多个预设，列表不能证明所有协议都支持网关、MCP 或相同控制能力。[团队默认配置](../../packages/plugin-contract/src/types/agent/agent-team.ts) 的预算为 0，临界比例为 0.95，动作为 `notify`。只有配置了正预算且选择 `handoff_to_background` 时，[预算守卫](../../lib/squads/gates/budget-guard.ts) 才在临界点将并发降到 1、请求降档并暂停通知。[低成本提示](../../lib/ai/routing/cheap-model-hint.ts) 可能为空，此时内置工具分支在 `preferCheap` 下会去掉已有的 `effort`。不能保证全队在 95% 时切换模型。

## 1. 原 14 项逐项复查

### 1.1 P0 · 模型、绑定与用量

#### GAP-M1 · 部分属实，普通成员缺少直接选择 Provider 的入口

[成员弹窗](../../components/squads/teammate-config-dialog.tsx) 的 Provider 选择器只给 Lead 显示。内置 Provider 过滤 `enabled === false`，自定义列表没有同样的过滤。[CapabilitySection](../../components/settings/presets/editor-sections/capability-section.tsx) 的预设列表来自 [Anthropic 目录](../../lib/ai/providers/anthropic-model-options.ts)，下方同时允许手填模型 ID。手填不会设置 Provider。内置工具分支能读取成员已有的 `config.provider`，也能继承基础 Agent 或 Team 的配置。外部成员另有配置固定与网关选模入口。

#### GAP-M2 · 部分属实，本地绑定未完整传递，远端角色映射不完整

- [绑定解析器](../../lib/squads/teammate/execution-binding-resolver.ts) 支持 managed、member、run、team、app 的优先级。当前 `dispatchTeammate` 实际传入成员、Team 默认和可选的 `colocate` 约束。成员只有 `provider` 且没有 `execution` 时，兼容逻辑会生成同 ID 的固定部署。Host 目标与部署继承分别解析。
- [派发](../../lib/squads/teammate/dispatch-teammate.ts) 已使用冻结规格选择通道、裁剪能力并约束远端选机。`pool` 当前确定性取首个候选，未按部署健康轮换。`runToolEnabled` 和 `runTextOnly` 没有接收这份冻结规格，前者的 `resolveSendOptions` 另行构造发送规格，后者由 `executeAgent` 重新解析。
- `modelRole` 被映射到 `policy.modelBindingRef`。[统一解析器](../../lib/ai/agent/execution/resolve-agent-execution-spec.ts) 只构造 `modelBindings.primary = legacy.modelId ?? policy.modelBindingRef ?? "inherit"`。角色名可能被显式模型盖过，也可能直接成为候选模型值。[远端匹配](../../lib/squads/workers/remote-worker-runtime.ts) 会校验模型值，交接信封又固定写入 `primary`。[Worker](../../cli/src/worker/worker-connect.ts) 检查引用是否存在。只改信封无法补出 `fast` 或 `powerful` 对应的模型。
- [绑定编辑器](../../components/agent/team/teammate-execution-binding-field.tsx) 已有模式、角色、远端 Host 选择和委派预览。部署、凭据引用、候选 ID 仍为文本输入，做了去空白、分隔等处理，未在表单内按实际目录验证引用。

#### GAP-M3 · 部分属实，区分已写入但未执行与保存时遗漏

[PresetEditor](../../components/settings/presets/preset-editor.tsx) 会输出 `effort`、`permissionMode`、`workingDir`、`agentModeId`、`isDefault`、`isFavorite` 和 `icon`、`color`、`category`。成员弹窗的 `onSave` 没有把这些值交给[双向适配器](../../lib/squads/teammate/teammate-preset-adapter.ts)。当前 `TeammateConfig` 也没有独立的 `effort`、`permissionMode` 字段。运行时仍会处理已有的权限上限和应用级推理设置。

温度滑块直接调用 `updateTeammate`，重开弹窗会回读，[保存为模板](../../stores/squads/agent-team-store/slices/actions.slice.ts) 也会复制成员温度。本次未找到 Squad 将成员温度或 `defaultTemperature` 传给模型调用的路径。弹窗中的即时写入与预设表单的保存时写入需分别验收。

[执行设置](../../components/squads/settings/section-execution.tsx) 可编辑 `defaultExecution`，未提供 Team 的 `defaultProvider` / `defaultModel` 编辑器。[Masthead](../../components/squads/squad-masthead.tsx) 在允许发起运行时把两者作为预估查询参数，不显示本轮实际命中结果。`defaultApiKey` / `defaultBaseURL` 仍在团队契约中，未见派发读取。`defaultApiKey` 还出现在[模板敏感字段过滤测试](../../lib/templates/adapters.test.ts)中。

#### GAP-M4 · 属实，问题位于文本执行分支

`runTextOnly` 的 `executeAgent` 调用没有传成员、基础 Agent 或 Team 的 Provider 与 Model。普通调用可能按应用设置执行，发生降档时只收到模型提示。该路径也用于主动关闭工具的调用。桌面、Headless 和已配对 Host 可能走工具分支，标准启动在缺少权威 Host 时还可能被 [readiness](../../lib/squads/squad-readiness.ts) 拦下。

#### GAP-M5 · 属实，先有用量丢失，再有模型归因偏差

| 环节     | 复查结果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 用量读取 | [Sidecar 捕获](../../lib/ai/agent/execution/run-and-capture.ts) 返回 [UsageInfo](../../packages/plugin-contract/src/lib/claude/adapter.ts)，[文本执行器](../../lib/ai/agent/agent-executor.ts) 返回 `ExecuteAgentUsage`。两者使用 `inputTokens` 和 `outputTokens`。`dispatch-teammate.ts` 的 `readUsage` 只接受同时具备 `promptTokens`、`completionTokens`、`totalTokens` 的对象。缺失时跳过该轮的 Squad 预算累加、`recordTeamUsage` 和 Span 用量，[durable 子运行](../../lib/squads/durable/durable-dispatch.ts) 将缺省 Token 写为 0。 |
| 模型归因 | `accountingModel` 只取成员网关模型或 `modelHint`，`accountingProvider` 只取网关 Provider 或成员 Provider。两者在执行前确定。文本分支丢弃现有 `servedBy`，Sidecar 未返回成功尝试的模型，精确固定的外部配置也可能自带网关绑定。                                                                                                                                                                                                                                                                                                           |
| 成本落点 | `priceTokensForModel` 仅在有用量且[价格已知](../../lib/usage/pricing.ts)时向 durable 完成记录附加 `costUsd`。`recordTeamUsage` 的调用只传输入、输出和可选模型信息，[buildSurfaceRow](../../lib/db/session-usage.ts) 将未提供的金额转为 0。Span 使用预先取得的模型，缓存计数填 0。三处记录含义不同，不能据此推断真实账单为零。                                                                                                                                                                                                           |
| 其他通道 | 外部执行和成员 Fusion 已各自返回三项 Token 统计。Worker 对 `outcome.result.usage` 做类型断言，[AgentRunResultV1](../../packages/agent/src/types.ts) 未规定其结构。Fusion 可含多次模型调用，不能把总用量都按一个配置模型计价。                                                                                                                                                                                                                                                                                                           |

### 1.2 P1 · 协作与使用体验

#### GAP-C1 · 部分属实，缺少外部成员专用的团队工具入口

[团队工具](../../lib/squads/collaboration-tools.ts) 由 `teamToolFamily` 暴露。会话须为 `team`、开启应用设置 `selfInvokeTools.teamCollaboration`，且已有派发上下文。基础清单 11 项，自认领开启后增加 `task_list`、`task_claim`，有可查询的 Twin 时再增加 `twin_knowledge_search`，最多 14 项。部分工具还有调用条件，例如 `team_post_to_chat` 仅服务于绑定 IM 的运行。

`runToolEnabled` 注册派发上下文。`runExternalBacked` 已按团队项目通过 [resolveAcpMcpServers](../../lib/ai/agent/external/runtimes/acp/resolve-acp-mcp-servers.ts) 转交获准的 MCP 服务器，外部会话也有[控制适配器](../../lib/squads/teammate/child-controls.ts)。未见该分支将 `teamToolFamily` 作为具备成员身份的 MCP 工具集提供给外部实例。[现有编排代理](../../crates/cognia-mcp-server/src/orchestration_proxy.rs) 的 `team_run` 负责发起团队运行，不能代替成员发信、投票或认领。

#### GAP-M6 · 属实，Auto-Compose 缺少显式选模和最终通道校验

[提案](../../lib/squads/auto/types.ts)、[生成与校验](../../lib/squads/auto/compose-roster.ts)、[预览编辑](../../components/squads/auto-compose-roster-editor.tsx)和[落盘](../../lib/squads/auto/materialize.ts)支持职责、`twinId` 和六类目录能力，包括 `characterPackIds`、`externalAgentPresetIds`。没有按角色直接产出并保存 Provider、Model、`modelRole` 或 `runtime` 的字段链路。

还有一处需要回归的分歧。仅通过能力列表选择外部预设时，`wantsExternal` 会触发实例解析，但后续冻结规格仍传入原 `runtime`（缺省 `claude`）。`resolveRuntimeAdapter` 按该值判断是否外部，`channelFromSpec` 会覆盖先前的通道。不能用“解析到了外部实例”证明最终调用了该实例。

#### GAP-UX1 · 部分属实，易用性与默认行为需分开判断

[设置](../../components/squads/settings.tsx) 有 9 个同级折叠分区。[就绪检查](../../lib/squads/squad-readiness.ts) 列出 26 个可选阻断码，8 个通用、18 个与 SSH 相关，另有 8 类处理动作。[就绪卡片](../../components/squads/squad-readiness-card.tsx) 已有配置跳转、信任、确认初始化和重新检查等入口。用户实际遇到哪些阻断取决于运行环境，首次运行难度需通过使用观察验证。

- 进度账本及自主共识、委派默认关闭。`taskReview` 默认需显式开启，但[任务工作流](../../lib/squads/synthesize-workflow.ts) 对 `isolated-parallel` 也插入审阅节点。`riskGating` 默认开启。
- [Ultracode](../../lib/squads/ultracode/ultracode-trigger.ts) 有单次强制、关闭和按配置判断的路径。[六类阶段](../../lib/squads/ultracode/synthesize-ultracode.ts)可组合，启用不代表每次运行全部阶段。
- [Stacked Delivery](../../components/squads/settings/section-stacked-delivery.tsx) 涉及仓库发布同意。[团队运行时](../../lib/squads/agent-team-runtime.ts) 对 detached 环境提示先提升为分支才能进入 PR 反馈流程。`handoff_to_background` 是预算策略枚举值。

#### GAP-UX2 · 部分属实，已有子运行控制和 Hook 声明

[运行详情](../../components/agent-runs/run-detail-pane.tsx) 通过 [RunOperationsTab](../../components/agent-runs/run-operations-tab.tsx) 按指定 run 挂载 [DurableOperations](../../components/squads/durable-operations.tsx)。非终态子运行可单独 `steer(child.id, message)`，并区分已送达和排队。该面板仅在 `recovery_required`、`stop_unconfirmed`、`pause_unconfirmed` 时提供重试和终止控件。整队 [steerDurableRun](../../lib/squads/durable/durable-control.ts) 另行向子运行分发。未见覆盖任意活跃成员的双向会话抽屉和独立暂停入口。

[事件目录](../../lib/ai/agent/execution/hooks/event-catalog.ts) 已有 `TeammateIdle`、`TaskCompleted`。[运行时效果表](../../lib/ai/agent/execution/hooks/entry-point-effects.ts) 中 Claude Agent SDK 对两者标为 `observe`，AI SDK 未列出这两项。Squad 已发出 `onTeammateClaim` / `onTeammateRelease` 插件事件，并有 Lead 任务审阅。未找到由这两个生命周期事件统一阻断 Squad 完成并驱动返工的实现。

#### GAP-UX3 · 原前提失效，Best-of-N 已删除

[Host 数据库](../../crates/cognia-task-workspace/src/store.rs) 打开时删除两张旧表，[Dexie](../../lib/db/schema.ts) 自 v274 移除 `bestOfNRuns`。ADR-0268 记录了入口、命令、恢复逻辑及胜者保护的删除。[Judge Panel](../../lib/squads/patterns/judge-panel.ts) 仍可做评审，[工作区控制器](../../lib/squads/workspace/registry-controller.ts) 仍支持显式 `select`，[集成队列](../../lib/squads/workspace/integrate-team-run.ts) 服务 `merge-all`。普通任务图会为 `merge-all` 合成集成节点，detached 环境的 `select` 和 Ultracode 的 `merge-all` 需显式审阅提升。这些组件没有提供原 Best-of-N 的冻结基线、独立候选账本和胜者发布授权。

### 1.3 P2 · 隔离、互联与远端执行

| 编号与结论                      | 当前能力和边界                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GAP-S1** · Squad 范围属实     | `AgentTeamConfig.workspaceIsolation.backend` 只接受 `"local"`。`runExternalBacked` 在合并后有 `sandboxPolicy`，或成员、团队启用 `sandboxEnabled` 时拒绝执行。项目另有 [Host 放置](../../lib/sandbox/host-agent-placement.ts)和 [GitHub 工作区](../../lib/github/workspace.ts)使用的 [E2B 插件](../../plugins/e2b-sandbox/src/workspace-backend.ts)。尚未发现它们作为 Squad 的 `container` / `e2b` 后端承接这份策略。                                                                                                      |
| **GAP-P1** · 部分属实           | 已有 [A2A 客户端](../../packages/agent-a2a/src/client.ts)及 [Companion 服务端路由](../../crates/cognia-companion/src/server.rs)。`GET /.well-known/agent-card.json` 发布 [Cognia Host 卡片](../../crates/cognia-companion/src/a2a/mod.rs)，列出 `chat`，声明 `streaming: false`。受保护的 [POST /a2a](../../crates/cognia-companion/src/a2a/handler.rs) 支持 `message/send`、`tasks/get`、`tasks/cancel`。未见按 Squad / Specialist 选择性发布或从 Registry 动态导入为团队成员的链路。                                    |
| **GAP-R1** · 部分属实           | [功能开关](../../lib/ai/agent/execution/feature-flags.ts) `agentTeamRemoteDispatch` 默认关闭。每个子任务交接一个预绑定仓库引用。[选机](../../lib/squads/workers/remote-worker-runtime.ts) 已校验执行规格、凭据引用、工作区、沙箱与容量，[共享选择器](../../lib/placement/select.ts) 在 `auto` 下按活跃数最少、引用字典序排序。已有等待、特定离线固定目标的唤醒尝试和[按运行汇总子任务用量](../../packages/agent-orchestration/src/usage.ts)。未确认跨机缓存亲和、自动克隆或按 Host 完整对账。                             |
| **GAP-R2** · 属实，属于显式限制 | [轻量 SSH 工作区](../../lib/squads/workspace/ssh-workspace-controller.ts) 已支持远端成员工作树和[挂起后恢复](../../lib/squads/squad/ssh-squad-resume.ts)。就绪检查拦截显式外部 Runtime 或网关绑定，以及非 `auto` 的 Fusion。派发再检查最终外部通道及 Fusion 选择。`a2uiTemplateIds` 可保存、合并和[审计引用](../../lib/squads/capability-audit.ts)，团队成员执行不据此渲染，已有[界面提示](../../components/squads/settings/section-plugins.tsx)和[对应测试](../../components/squads/settings/section-plugins.test.tsx)。 |

## 2. 实施约束

1. **模块归属。** 按 [MODULES.md](../development/MODULES.md) 和 [Squads 清单](../../lib/squads/module.ts) 检查跨模块 API、依赖方向和声明。优先复用已存在的模型目录、工具宿主、审阅与集成路径。
2. **配置与权限。** 依照 ADR-0090、0198、0199，通过 `resolveCharacterById` / `listCharactersByIds` 读取有效 Agent。按轮能力作为 `capabilityGrants` 输入解析器。[AgentCapabilityGrantV1](../../packages/plugin-contract/src/types/agent-config/agent-capability-grant.ts) 支持 `provider`、`model`、`effort` 和只能收紧的 `permissionMode`，没有 `temperature`、部署或凭据字段。新增能力不要在解析后改写 `SendOptions`。
3. **数据与宿主。** 模型请求检查最终可见载荷的 PII，跨成员访问保留身份、可见性、ACL、审批和撤销校验。凭据只在执行 Host 解析。保持静态导出，不依赖 `app/api/`。新增 Rust 业务逻辑归属适当的 crate，遵循 ADR-0196。
4. **契约与发布。** [构建脚本](../../scripts/build/plugin-artifact-contract.mjs) 将 `packages/plugin-contract/src` 纳入 `sdkSourceSha256`。若修改受管契约，按仓库要求从干净检出重建 authoring kit，发布后同步外部锁定版本和本仓 pin。合并变更批次是降低成本的建议。
5. **测试与文案。** 遵照 [AGENTS.md](../../AGENTS.md) 的同目录测试范围和例外，Rust 补相应测试。界面文案写入两种语言的拆分源。面向用户的实现需 `cognia-next` changeset，文档复查不需要。保留有意休眠功能的类型说明、界面提示和测试。

## 3. 分阶段实施路线图

下列周期沿用原计划的估算，不代表已经立项或可独立上线。P0 的回归样例先行，模型选择和用量结果在各阶段共用。已删除的功能不计入当前工期。

| 编号         | 建议周期        | 关联项                         | 交付边界                                                                      |
| ------------ | --------------- | ------------------------------ | ----------------------------------------------------------------------------- |
| P0-0         | W1 前半（首位） | GAP-M5、GAP-M6、§5.1 已知失败  | 先修 `readUsage` 整轮丢用量、`wantsExternal` 通道覆写与 3 处基线测试失败      |
| P0-1         | W1              | GAP-M1、GAP-M3                 | 内置成员的 Provider 与模型联动，Team 默认值编辑与继承提示                     |
| P0-2         | W1              | GAP-M3                         | 表单字段往返、按执行能力应用参数或显式禁用（不硬扩 `AgentCapabilityGrantV1`） |
| P0-3         | W2              | GAP-M2                         | 部署、凭据和角色解析，候选策略及远端一致性                                    |
| P0-4         | W1–W2           | GAP-M4、GAP-M5                 | 统一文本选模、实际命中模型归因与多通道成本对账                                |
| P1-1         | 暂不排期        | GAP-UX3                        | 记录 ADR-0268 的删除决定，保留重新评估条件                                    |
| P1-2         | W3–W4           | GAP-UX1、GAP-M6                | 情景预设、就绪指引、Auto-Compose 按角色推荐选模                               |
| P1-3         | W4–W5           | GAP-C1                         | 优先评估复用 `RendererToolHost`，在支持的外部适配器上验证最小团队工具集       |
| P1-4         | W5              | GAP-UX2                        | 补齐成员操作入口，独立评估阻断式质量检查                                      |
| P2-1 至 P2-3 | W6–W10，待评估  | GAP-S1、GAP-P1、GAP-R1、GAP-R2 | 分别评估隔离后端、按对象发布、Worker 推广与 SSH 边界                          |

### P0 · 多模型配置与执行

#### P0-0 · 基线止血：用量采集、外部预设通道覆写与已知测试修复

- **修复 `readUsage` 整轮丢用量（最高优先级、零 UI / 零契约风险）。** 在 `dispatch-teammate.ts` 中兼容生产返回形状（Sidecar `UsageInfo` 与文本轨 `ExecuteAgentUsage` 的 `inputTokens`/`outputTokens` + 缓存与已报告成本字段），并补齐使用真实生产返回形状（而非仅 mock `promptTokens`）的回归测试，立即恢复预算守卫、durable 子运行、Trace 与用量表的真实计数。
- **修复 `wantsExternal` → `channelFromSpec` 通道覆写。** 该问题不仅影响 Auto-Compose，也会影响在 `TeammateConfigDialog` 的 `<ExternalPresetSection>` 中手工挂载外部预设（且 `runtime` 仍为默认 `claude`）的普通成员。在调用 `resolveAgentExecutionSpec` 前将实际解析出的外部预设身份（`resolveTeammatePresetId`）作为有效 `runtime` 喂给解析器，确保已解析的外部实例不会被覆盖回 `sidecar`。
- **对齐 §5.1 已知 3 处失败测试。** 核对并收口 `teammate-config-dialog.test.tsx`、`dispatch-teammate.test.ts` 与显式 Fusion 门控契约的一致性，并更新 `agent-execution-service.test.ts` 的未声明能力探针，确保后续每个 P0 PR 可干净通过 `pnpm test:changed`。

**验收**　生产形状 `UsageInfo` / `ExecuteAgentUsage` 进入 `dispatchTeammate` 后预算与 `durableDispatch` 正确入账；仅配 `externalAgentPresetIds` 的成员最终 `channel === "external"` 并真正执行外部适配器；46 个聚焦 Jest 套件全绿。

#### P0-1 · 内置成员与团队默认值

- 复用 [collectModelOptions、resolveDefaultModelForProvider](../../lib/ai/model-options.ts) 和 [ModelSelect](../../components/shared/model-select.tsx)。为通用预设编辑器提供可选的成员模式，保留手填模型 ID 和继承入口。内置和自定义 Provider 都过滤显式禁用项。
- 将 Provider、Model 作为一对处理。切换 Provider 时提示清除不匹配的旧值，未指定模型时取该 Provider 的默认值。区分显式绑定、继承、路由别名和自动选择。已有应用级设置、普通预设页和外部网关配置继续使用各自的语义。
- 在 `ExecutionSection` 增加 Team 默认值，标明适用对象。建议先保持 Lead 现有继承行为。若要让 Lead 也继承 Team，须一起调整规划、审阅和跨 Provider 测试。明确 `defaultExecution` 和模型默认值冲突时的有效选择。

**验收**　覆盖普通成员、Lead、外部预设、禁用的自定义 Provider、切换后清空和重新打开。运行前预估读取更新后的 Team 参数。执行验证以发送时和返回时的模型证据为准。

#### P0-2 · 表单与推理参数

- 对每个可编辑字段明确写入时机、取消行为和消费方。预设专用标记、工作目录、身份装饰等无成员语义的控件在成员模式下隐藏。保留即时更新时已写入的其他配置。
- 若决定支持 `effort`、`permissionMode`，同步修改 `TeammateConfig`、弹窗、双向适配器和对应执行输入。沿用现有权限类型和收紧规则。外部协议无法执行必要权限限制时仍须拒绝。
- 成员和 Team 已有温度字段。支持温度的文本路径可使用 `ExecuteAgentConfig.temperature`，保留显式 0。`AgentCapabilityGrantV1` 不包含 `temperature`，工具路径（如 Claude Agent SDK `query()`）须先核对 `modelParams` 与底层引擎透传能力；底层不透传时在工具轨 UI **显式禁用并展示引擎原因**，不为了透传温度硬扩 capability grant 或留下静默失效控件。预算降档的优先级需覆盖有、无低成本模型两种情况。

**验收**　保存、取消、重新打开、切换运行时和模板往返分别验证。测试断言发送端实际接收的参数及权限上限。不能执行的参数不显示成已生效。

#### P0-3 · 执行绑定与候选策略

1. 在冻结规格前区分角色名、具体模型和路由别名。根据 [DeploymentProfile](../../packages/provider-types/src/provider-profile.ts) 的 `modelRoles` 与可用模型解析角色。[迁移逻辑](../../packages/provider-types/src/profile-migration.ts) 可能只生成 `primary`。缺失档位、冲突配置或无效引用须在派发前给出可操作诊断。
2. 对齐本地工具与文本调用的解析输入，保留路由、权限和 Host 校验。`sendSpecFromResolved` 只做发送规格投影。成员的字符串 `credentialProfileRef` 与部署中的结构化 `CredentialReference` 需明确映射，不能假设存在同名字符串目录。
3. 在授权的候选集内实现按部署的轮换和冷却。区分成员池、部署池和 Worker 选机。仅在允许重试且尚无已提交副作用时切换，固定部署不得擅自改派。先验证角色映射，再让放置检查、[交接信封](../../packages/agent/src/handoff-envelope.ts)和 Worker 执行读取同一结果。
4. 保留当前 Host 选择和预览。引用选择器只列实际可见的安全标识，保存前和派发前分别验证。保留仅指定 Host 的继承配置以及运行要求同机执行的约束。

**验收**　测试成员覆盖、Team 继承、旧 Provider 迁移、固定快模型、空池、候选失效、429 冷却、提交后失败、远端离线和禁用。核对实际执行模型、角色和 Host，不能只断言交接参数。

#### P0-4 · 用量、文本选模与成本归因

1. 先以真实字段形状建立回归样例。区分 Sidecar 的 `UsageInfo`、文本执行器的 `ExecuteAgentUsage`、外部 `tokenUsage`、Fusion 汇总与 Worker 可选结果。评估复用 `sidecarUsage` 及 [usage-info](../../lib/usage/usage-info.ts)，保留已报告的缓存、币种和用量不完整标记。远端数据在边界验证。
2. 文本调用复用 P0-1、P0-3 的有效配置解析。覆盖成员、基础 Agent、Team、应用默认值和预算提示，避免独立取值拼出跨厂组合。测试时分别强制文本和工具分支。
3. 区分请求与实际响应。文本优先使用 `result.servedBy`，工具分支记录成功尝试的可验证结果，外部和远端读取实际返回的绑定及用量。Fusion 复用其运行账本，避免多次调用重复计费。配置值只能说明意图。
4. 对齐预算累加、`durableDispatch.complete`、`recordTeamUsage` 和 Trace。区分已报告金额、目录估价、已知免费和未知价格。没有实际模型或可定价证据时保留未知。用量页还需核对 `costKnown` / `costSource` 与按任务键写入时的重试语义。

**验收**　用同一组输入核对 Token、缓存、成本来源和实际模型。覆盖正常命中、提交前回退、仅缓存、未知价格、外部原生与网关、Worker 缺字段、Fusion 多调用及重复投递。金额不可确认时不得标成已知零成本。

### P1 · 协作与使用体验

#### P1-1 · Best-of-N 暂不排期

维持 ADR-0268。现有多视角评审可通过 Judge Panel 或 Router + Fusion Panel 验证。若产品需要同题多份独立代码结果、并排 Diff 和人工采纳，先重新评估需求与架构，单独定义冻结基线、隔离、预算、取消恢复、候选选择和发布授权。现有 [Host 集成队列](../content/docs/en/adr/0227-agent-changes-integrate-through-one-host-queue.md) 的检查与审批仍须遵守。当前验收不要求恢复旧命令、数据表或一键合入。

#### P1-2 · 可选情景预设与按角色选模

- 保留九个分区，试验轻量并行、精审交付、深度审查三种入口。分别突出并行与共享信息、任务审阅与停滞处理、Ultracode 阶段组合。预览差异后再应用，保留强制审阅、权限、风险下限和发布同意。Twin、PR 发布和自主委派均须显式选择。
- 按现有处理动作组织阻断信息，保留原始码、SSH 诊断和人工复查。用首次运行的具体任务验证引导效果，避免承诺所有问题可自动修复。
- 扩展 `ProposedTeammate`、`composeRoster`、`AutoComposeRosterEditor` 和 `materializeProposal`。仅从可用目录推荐角色档位或模型组合，排除密钥和私有端点。依赖 P0-0 已收口的外部预设通道一致性，在预览卡片上如实展示最终执行轨道。

**验收**　覆盖保持默认、手动修改后切换预设、无可用模型、过期推荐、Lead 特殊路径、外部预设与显式 Runtime 冲突。对照提案、落盘、最终通道和实际调用。

#### P1-3 · 外部成员协作工具

- 优先评估聊天外部执行已使用的 [RendererToolHost](../../lib/ai/agent/external/session/renderer-tool-host.ts)、[接入流程](../../hooks/chat/agent-chat-external-turn.ts)和现有 MCP 代理。先确认适配器的实际传输、协商结果、权限与会话复用限制，再决定是否需要 Rust 扩展。
- 在应用开关、团队配置、成员授权和运行时能力的交集内开放工具。复用 `runTeamTool` 的业务规则，补齐可信调用上下文。授权绑定到当前团队、成员、子运行和派发轮次，结束、取消、重试或换代时撤销。不可执行必要限制时拒绝，缺少可选能力时明确提示。

**验收**　选择实测支持的适配器验证收发消息、黑板 ACL、开关关闭及跨团队、旧轮次拒绝。投票、认领、委派等按 D3 授权分别验证。不能用预设数量替代兼容性证据。

#### P1-4 · 成员操作与质量检查

- 在已有运行详情上补成员定位、工具流和送达回执，按 `runId`、`childRunId` 与当前派发定位目标。复用 `sidecarSessionControl`、`externalSessionControl` 和 `remoteTurnControl`。分别说明排队、送达、暂停、取消与停止未确认的含义。
- 若需要阻断式质量检查，先明确它与 [Lead 审阅](../content/docs/en/adr/0071-blocking-lead-task-review.md)、任务完成和子运行结算的顺序。单纯注册已有事件或把任意非零退出码视为阻断都不足以实现该语义。需要可执行的拒绝结果、返工次数上限、超时和恢复机制。

**验收**　定向 Steer 不广播到同队其他子运行。能力不足时界面说明限制。检查失败不放行依赖，恢复时不重复结算，达到返工上限时留下可操作的终态。

### P2 · 隔离、互联与远端执行

#### P2-1 · Squad 工作区后端

分别评估本地容器与 E2B。在[环境适配层](../../lib/ai/agent/execution/local-tauri-environment.ts)核对工作树创建、访问范围、网络策略、凭据、变更回收和销毁。只有在目标运行时能证明执行了继承策略时才允许外部成员进入该后端。保留现有拒绝逻辑作为未支持路径的验收基线，禁止静默回到本机执行。

#### P2-2 · 按 Squad 或 Specialist 发布 A2A 能力

以 `cognia-companion` 当前的卡片和 RPC 为服务端起点，`packages/agent-a2a` 负责客户端接入。分别评估对象选择、最少公开信息、授权、撤销、任务归属和 Registry 导入。验证默认 Host 卡片不泄露团队私有信息，未授权请求被拒绝，撤销后不再可调用。对具体框架的互操作结论须有真实联调证据。

#### P2-3 · Remote Worker 推广条件与 SSH 边界

- **Worker。** 按 [ADR-0113](../content/docs/en/adr/0113-agent-team-multi-host-remote-dispatch.md) 验证两台真实 Worker 下的兼容性筛选、容量等待、离线唤醒尝试、租约恢复、角色一致性和跨机用量核对。将自动浅克隆、多仓映射、缓存亲和与分 Host 成本展示列为候选需求。开关默认值变更另行评估。
- **轻量 SSH。** 保留[工作区信任要求](../content/docs/en/adr/0082-remote-development-remote-host.md)、远端 Git 检查、已有挂起恢复以及外部成员和 Fusion 限制。若需要远端托管 CLI 或 Fusion，先验证执行位置、权限、工作树和恢复，不能只移除就绪检查。
- **A2UI。** 按 D4 决定是否改变当前休眠状态。SSH 与模板渲染可分别验收。

## 4. 待确认决策

| ID  | 待决事项                                    | 建议与验收影响                                                                                                                       |
| --- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | `defaultApiKey` / `defaultBaseURL` 兼容策略 | 不新增明文凭据写入。先盘点旧模板、导入导出与调用方，再选择标记废弃或版本化移除。保留敏感字段过滤回归，删除类型声明不会清除历史数据。 |
| D2  | 成员参数与契约发布                          | 先确认各运行时的能力矩阵，再决定扩展 `TeammateConfig` 还是隐藏不支持的参数。若改契约，尽量在同一兼容批次处理并校验 authoring kit。   |
| D3  | 外部工具范围                                | 建议首先验证按 ACL 读取黑板与定向发信。写黑板、投票、认领、委派及 IM 外发逐项授权，沿用现有任务、深度、审批和可见性限制。            |
| D4  | `a2uiTemplateIds` 的长期定位                | 当前可继续保留有标识、有测试的休眠状态。若接入结果卡片，需验证模板解析与渲染。若移除，需处理存量引用及兼容导入。                     |

## 5. 验证记录与后续门禁

### 5.1 本次复查（2026-12-17）

- **字段验证。** 在内存中提取当前源码的 `usageInfoFromUsageBlock`、`sidecarUsage`、`readUsage`。输入 10 个输入 Token、5 个输出 Token、3 个缓存读取 Token 和 0.01 USD，前两种生产形状分别交给 `readUsage` 都返回 `undefined`。将同一输入输出按 `{ promptTokens: 10, completionTokens: 5, totalTokens: 15 }` 传入则被接受。[派发测试](../../lib/squads/teammate/dispatch-teammate.test.ts) 中已有使用后一形状的模拟返回。此验证仅覆盖字段适配，不涉及真实扣费。
- **聚焦 Jest。** 合并复跑 46 个套件，43 个通过，2 个有失败用例，1 个在初始化时中止。已执行的 1,231 个用例中 1,229 个通过，2 个失败。范围包括成员配置与派发、模型解析、Fusion、协作、工作区、就绪检查、Worker、预算和用量。
- **已知失败。** [弹窗测试](../../components/squads/teammate-config-dialog.test.tsx) 预期 Panel 禁用，[派发测试](../../lib/squads/teammate/dispatch-teammate.test.ts) 预期跳过显式 Cascade，实际进入未设置返回值的模拟引擎。两者都使用总开关开启、`agentsWorkflows: false`，与[显式调用测试](../../lib/router-fusion/gate/explicit-run.test.ts)和[选项测试](../../components/router-fusion/fusion-action-field.test.tsx)确认的规则不一致。[执行服务测试](../../lib/ai/agent/execution/agent-execution-service.test.ts) 初始化时找不到 `claude-agent-sdk` 未声明的能力，报 `claude-agent-sdk now serves every capability — pick a new probe`。该套件未执行，不能据此判断真实引擎能力。
- **文档检查。** `pnpm docs:build` 通过。[文档集合](../source.config.ts) 读取 `content/docs`，不包含本计划。另行检查本文件格式、本地链接和 GAP 与路线图的对应关系。
- **验证边界。** 本次仅修订计划，未修改产品或测试。未运行真实模型、外部 CLI、桌面或移动端、SSH、双机 Worker、A2A 联调及 Rust 测试。上述现状和失败记录不代表已完成下列实施验收。

### 5.2 实施时按变更范围运行

先复现上述失败并核对相应契约。保留总开关关闭、显式模式、普通流量开关和熔断的独立测试。新增用量用例须使用生产返回形状。以下命令是后续实现的验证入口。

```bash
# Squad behavior and integration
pnpm test -- lib/squads/ components/squads/ components/agent/team/ components/agent-runs/run-operations-tab.test.tsx
pnpm test -- lib/ai/agent/agent-executor.test.ts lib/ai/agent/execution/ lib/router-fusion/gate/ lib/db/session-usage.test.ts lib/usage/ packages/agent-orchestration/src/usage.test.ts
pnpm test:changed
pnpm typecheck
pnpm audit:modules
pnpm audit:colocated-tests
pnpm lint:static-export
pnpm lint

# UI and localization
pnpm i18n:build
pnpm i18n:build:check
pnpm lint:i18n

# Package or plugin contract changes
pnpm build:packages
pnpm cognia-plugins:check

# Only for changes to the corresponding Rust crates
cargo test -p cognia-mcp-server --features tauri-host
cargo test -p cognia-companion --features tauri-host
pnpm audit:rust-architecture
```

真实环境验收需记录 Host 类型、运行时、配置来源、请求与响应模型、用量证据和失败原因。覆盖无预算、仅通知、显式降档、实际回退、外部工具授权与撤销、单成员控制及远端恢复。分别记录通过、失败和未验证项，不用模拟通过代替真实运行。
