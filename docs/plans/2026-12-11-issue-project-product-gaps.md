# Issue 与 Project 产品缺口实施计划（G01–G14）

日期：2026-12-11
关联：ADR-0132（Issue Tracker）、ADR-0264（Agentic Delivery）、ADR-0204（Project 协调）、ADR-0149（身份平面）、[审计账本](../evidence/2026-12-01-issue-project-product-gap-audit.md)

## 背景与决定

2026-12-11 的两轮审计列出 8 项 P1、2 项 P2 执行问题和 14 项产品缺口。执行问题已在同日修复，见审计账本。对于 G01–G14，使用者决定先出实施计划，本轮不改产品代码，之后按本计划逐组实现。

约束沿用仓库规则：

- 每组完整交付，包括数据模型、桌面与窄屏界面、双语 i18n、配对端与同步，并附带测试。不做占位实现。
- Dexie 每组最多升级一次 `CURRENT_SCHEMA_VERSION`（2026-12-11 为 275，实施时以常量为准），同时登记 `lib/data-governance/table-catalog.ts`。本地数据不迁移，需要 `upgrade()` 回填时先请使用者决定。
- `packages/plugin-contract/src/types/issues` 每次改动都会使 authoring kit pin 失效。每组合入后需要重建 kit 并更新 pin。
- 新类型和契约不带版本后缀，只保留最新形状。

## 现状核对

以下都在 2026-12-11 的源码中核对过。

| ID  | 缺口                               | 代码事实                                                                                                                                                                                                                                                                                                                                          |
| --- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G01 | 负责人与执行者共用 `assignee`      | `Issue.assignee` 是唯一的 `IssueActor`，取值为 `human`、`agent` 或 `team`（`packages/plugin-contract/src/types/issues/index.ts` 的 `IssueActorKind`）。运行适配器从 assignee 推出执行者（`lib/issues/run/agent-task-adapter.ts`、`agent-team-adapter.ts`），交给 Agent 后人类负责人就丢了。委派只记为 `assignee_changed` 事件，没有专门的委派历史 |
| G02 | 交付记录分散                       | `issueEvents` 是追加式活动表，已有 run、artifact、验收和完成覆盖等事件。计划、待审批、重试和检查记录则分别在 IssueRun（`lib/db/issue-runs.ts`）、交付决定（`lib/execution/delivery-decision.ts`）和插件记录里。详情面板只把它们分区展示（`components/issues/issue-detail-panel.tsx`）                                                             |
| G03 | Project 缺运行风险视图             | 完成率由本地 Issue 计数得出（`components/issues/projects/project-console.tsx`）。普通运行无论成功还是失败，结算后都进入 `in_review`（`settleIssueRunAndIssue`）。Project 页没有失败、待决定、待 CI、待合并、停止未确认等信号                                                                                                                      |
| G04 | 项目汇报缺历史                     | `IssueProject` 只有当前状态和日期，没有项目级事件表或更新表。目标日期改了也不留痕                                                                                                                                                                                                                                                                 |
| G05 | Cycle 与 milestone 共用字段        | `Issue.cycleId` 只有一个，`IssueCycle.kind` 取值为 `cycle` 或 `milestone`。`issues` 表只对 `cycleId` 建了索引                                                                                                                                                                                                                                     |
| G06 | 跨项目规划不足                     | 没有项目间依赖、项目时间线、迭代结转和周期快照，代码中搜不到相关实现                                                                                                                                                                                                                                                                              |
| G07 | 缺命名、共享视图                   | `stores/issues/issue-view-store.ts` 把四个内置视图的显示偏好存在 localStorage（`cognia-issue-view`），不能命名、共享或绑定到 Project。项目汇总也不说明计入了哪些来源                                                                                                                                                                              |
| G08 | Triage 队列不完整                  | `IssueTriageState` 只有 `pending` 一个值，没有对应索引。缺拒绝原因、延后、持久的重复关系和归并。AI 重复候选只用于提示                                                                                                                                                                                                                             |
| G09 | Project 缺可恢复归档               | `deleteIssueProject`（`lib/db/issue-projects.ts`）会在一个事务里删掉 Issue、事件和运行，只留编号墓碑                                                                                                                                                                                                                                              |
| G10 | 状态表达有限                       | Issue 和 Project 的状态都是固定集合。`IssueStatusCategory` 预留了加自定义列的余地，但运行中、待处理、验收通过、PR 已合并、已发布这些状态没有统一表达                                                                                                                                                                                              |
| G11 | Coordinator 线程不关联 Issue       | `CreateThreadInput`（`lib/project-coordinator/thread-session.ts`）只有 Workspace 和 brief，没有 Issue ID                                                                                                                                                                                                                                          |
| G12 | 移动端 Project 与 Cycle 以浏览为主 | `components/mobile/issues/projects-mobile-body.tsx` 和 `cycles-mobile-body.tsx` 只读。`issue-mobile-actions.tsx` 通过命令队列支持阶段、状态、负责人和评论                                                                                                                                                                                         |
| G13 | 内置 Tracker 覆盖有限              | `lib/issues/boot.ts` 只注册 GitHub、飞书任务和多维表格三个同步 provider（`registerIssueSyncProvider`），另有插件 provider 扩展点                                                                                                                                                                                                                  |
| G14 | 外部 Agent 不能从 Issue 直接委派   | `IssueActorKind` 明确拒绝外部 Agent ID。外部实例只能先配进 Squad，再走 `agent-team` 适配器。外部执行入口已有（`lib/scheduler/executors/index.ts` 的外部 Agent 执行器、`lib/ai/agent/external/integrations/register.ts`）                                                                                                                          |

## 分组与顺序

每组的前一项都是后一项的前提。组与组之间按风险和依赖排序。

| 组               | 内容                          | 依赖                         |
| ---------------- | ----------------------------- | ---------------------------- |
| 0 数据安全       | G09 归档                      | 无                           |
| A 委派与执行可见 | G01 → G14 → G11，G02          | G14 依赖 G01                 |
| B 项目风险与状态 | G03 + G10（共用一套派生状态） | G02 的读模型                 |
| C 规划与汇报     | G05 → G06，G04，G07           | G06 依赖 G05                 |
| D 分诊与覆盖     | G08，G12，G13                 | G12 覆盖前面各组新增的写操作 |

## 组 0：Project 归档（G09）

- **模型。** `IssueProject.archivedAt?: number`。列表默认隐藏已归档项目，无需索引，因为项目数量少，内存过滤即可。
- **行为。** 已归档项目及其 Issue 只读：`canMoveIssue`、仓储写入和运行准入（`lib/issues/run/registry.ts`，与项目关闭同一层）都拒绝写入，wakeup 不再派发。可以恢复。硬删除只从归档里发起，并二次确认。
- **界面。** Project 控制台和检查器提供归档、恢复入口，加一个「已归档」筛选。窄屏同样提供。全局搜索默认排除已归档项目，可以显式包含。
- **同步。** 外部同步绑定在归档期间暂停，恢复后继续。
- **验收。** 归档后 Issue、事件和运行都保留，编号链接仍能打开原 Issue。派发被拒，恢复后可以正常派发。只有从归档删除时才级联。

## 组 A：委派与执行可见

### G01 负责人与执行者分离

- **模型。** `Issue.assignee` 只表示人类负责人（`kind: "human"`）。新增 `Issue.delegate?: IssueActor`，取值为 `agent`、`team` 或 `external-agent`（见 G14）。新增索引 `delegateKind`、`delegateId`、`[delegateKind+delegateId]`，需要升级 schema。
- **事件。** 新增 `delegated` 与 `delegation_cleared` 事件，记录前后执行者和操作人，构成委派历史。
- **运行。** 适配器从 `delegate` 解析执行者，`listIssueRunOptions` 和 `canRun` 也随之调整。自动派发与 wakeup 只看 `delegate`。
- **投影。** 协作平面（`types/issues/collab.ts`）、IM 卡片（`lib/issues/notify.ts`）、GitHub 同步（GitHub assignee 只映射人类负责人）和插件 API（`lib/plugin/api/issues-api.ts`）都要同步更新。改动 plugin-contract 后重建 kit。
- **界面。** 详情、列表、看板、批量操作分别显示负责人和执行者，可以按执行者筛选和分组。窄屏与配对端提供同样的写操作。
- **待决定 D1。** 现有 `assignee` 为 Agent 或 Team 的 Issue 是否回填到 `delegate`。回填需要 `upgrade()`，按规则要先问。不回填的话，这些 Issue 需要重新委派。

### G14 外部 Agent 直接委派

- **模型。** `IssueActorKind` 增加 `external-agent`，`id` 为外部实例 ID。plugin-contract 文档改为说明怎么解析，不再写「拒绝」。
- **适配器。** 新增 IssueRun 适配器 `external-agent`（`lib/issues/run/`），通过现有的外部 Agent Scheduler 入口执行，带上 Issue 的 Workspace ID、执行根和工作区 bundle。这条路径要包含 P1-06 修复的同类检查。
- **预检。** 开始前列出目标仓库、根目录、base、Host、凭证和能力（`protocol/agent-capabilities.json`），不可用时给出原因并拒绝。确认视图复用 P1-08 的目标根选择。
- **控制与回写。** 取消走外部会话停止，未确认的停止沿用 `stopUnconfirmed` 语义。能力契约声明支持实时输入时才提供 steer。结果、会话链接和产物回写到 IssueRun，再进入 G02 的活动记录。
- **验收。** 用可控外部引擎测试替身跑通派发、取消失败、重启恢复和回写。另外对 Codex、Claude Code 各做一次真实 Host 冒烟。

### G11 Coordinator 线程关联 Issue

- **模型。** `CreateThreadInput.issueId?` 写入线程状态，Issue 侧建立反查，不新建表，走线程状态里的索引字段。
- **入口。** Issue 详情里可以「在协调线程中处理」，线程页显示关联的 Issue。Coordinator 的 agent tools 接受 Issue 编号。
- **待决定 D2。** 协调线程是否算一次 IssueRun，即是否占用运行锁、计入 G03 的信号。建议算，新增 `coordinator-thread` 适配器，这样与其它执行互斥。

### G02 Issue 统一活动记录

- **读模型。** 新增 `lib/issues/activity/`，按时间和 runId 合并 `issueEvents`、IssueRun 生命周期、交付决定（计划审批、验收和过期）、PR 链接与检查结果，不新建表。
- **补事件。** 重试、停止未确认和人工接管已有字段，需要补成追加事件，保证时间线完整。插件经 Host API 写入的交付标记也进入同一条时间线。
- **界面。** 详情面板改为一条可筛选的时间线（全部、执行、决定、讨论），每条可以跳到会话、PR 或决定。窄屏同样提供。
- **验收。** 用同一个 Issue 跑一遍计划、批准、执行、失败重试、PR、验收和完成，时间线顺序与各来源的记录一致，没有重复。

## 组 B：项目风险与状态（G03 + G10）

- **派生状态。** 新增纯函数 `lib/issues/delivery-state.ts`，从最近一次 IssueRun、`stopUnconfirmed`、completion hold、交付决定、PR 检查（`lib/issues/pull-requests.ts`）、blocker 和项目状态推出每个 Issue 的交付状态：运行中、执行失败、待人决定、待 CI、待合并、受阻、已交付、停止未确认。
- **Project 视图。** Project 详情增加风险汇总，按上述状态计数并能点进对应的 Issue 列表。完成率旁注明计入的来源，包括本地、GitHub 镜像和协作。不新建表。
- **G10 状态表达。** Issue 卡片和列表显示派生的交付状态徽标，`in_review` 区分「运行成功」和「运行失败」。
- **待决定 D3。** 是否进一步支持按 Project 自定义状态列和迁移规则（类似 Jira 的前置条件与校验）。建议先只上线派生状态，看实际使用后再定。
- **验收。** 构造每种状态的 Issue，检查 Project 计数和下钻列表都正确。运行失败的 Issue 在 `in_review` 中能和运行成功的区分开。

## 组 C：规划与汇报

### G05 Cycle 与 milestone 分离

- **模型。** 新增 `Issue.milestoneId?` 并建索引，需要升级 schema。`cycleId` 只能指向 `kind: "cycle"`，`milestoneId` 只能指向 `kind: "milestone"`，在仓储层校验，延续现有的跨项目范围校验（`lib/db/issues.ts`、`lib/db/issue-cycles.ts`）。
- **同步。** GitHub milestone 映射到 `milestoneId`。飞书的映射在实现时逐个 provider 核对。
- **待决定 D4。** 现有 `cycleId` 指向 milestone 的 Issue 是否回填到 `milestoneId`。回填需要 `upgrade()`。
- **验收。** 同一个 Issue 同时属于本周迭代和发布里程碑，删除、移动项目和改范围后两种归属都正确。

### G06 跨项目规划

- **项目依赖。** `IssueProject.blockedByProjects?: string[]`（multiEntry 索引），做环检查，复用 Issue blocker 的环检查思路。
- **时间线。** 按项目日期、里程碑和依赖画时间线视图，桌面优先，窄屏提供列表形式。
- **迭代结转。** Cycle 结束时把未完成的 Issue 结转到下一个 Cycle，并记事件。结转由 Scheduler 任务完成，在模块清单的 `taskExecutors` 中登记。
- **快照。** 新表 `issueCycleSnapshots`，在 Cycle 结束和每天记录一次范围、完成量与在制品，供燃尽图和历史使用。
- **验收。** 依赖成环时被拒。结转后可以追溯每个 Issue 的来源 Cycle。快照在 Cycle 结束后仍能复现当时的数字。

### G04 项目更新与健康度历史

- **模型。** 新表 `issueProjectUpdates`（`&id, issueProjectId, createdAt`），保存健康度（正常、有风险、偏离）、正文、作者和当时的指标快照（来自组 B）。新表 `issueProjectEvents` 记录目标日期、状态和负责人的变更。
- **提醒。** 负责人可以设置定期更新提醒，通过 Scheduler 任务和通知中心送达，遵守静默时段（`lib/notifications/policy/quiet-hours.ts`）。
- **界面。** Project 增加「更新」页签，概览显示最新健康度，历史保留当时的信息。
- **验收。** 改目标日期后留下事件。多次更新后历史完整，每条快照与当时的数据一致。

### G07 命名与共享视图

- **模型。** 新表 `issueSavedViews`（`&id, projectId, issueProjectId, ownerId, updatedAt`），保存筛选、分组、排序和显示字段。`cognia-issue-view` 继续只存个人显示偏好。
- **共享。** 视图可以设为 Workspace 内共享。Workspace 接入协作平面时随之共享，权限沿用 ADR-0149。
- **绑定。** 视图可以挂到 Project 的页签上，例如「待人工验收」「阻塞」「我负责的本周交付」。内置的视图模板基于组 B 的派生状态。
- **待决定 D5。** 共享范围是只限本机 Workspace，还是同时进入协作平面。

## 组 D：分诊与覆盖

### G08 Triage 队列

- **模型。** `IssueTriageState` 扩展为 `pending`、`declined`、`snoozed`。新增 `triageReason?`、`snoozedUntil?`，并给 `triage` 建索引，需要升级 schema。持久重复关系用 `duplicateOf?: string`，同时加 `duplicate_marked` 事件。
- **行为。** 拒绝要填原因，Issue 转为 canceled。延后到期后经 Scheduler 任务回到队列。标为重复时把评论、外部链接和订阅转到主 Issue，被归并的 Issue 关闭并指向主 Issue。AI 重复候选可以一键标为重复。
- **界面。** 独立的分诊队列页，按 Workspace 或 Project 过滤，支持键盘操作，窄屏同样可用。
- **验收。** 接受、拒绝、延后、标重复和归并各走一遍。归并后链接、评论和同步绑定都正确。

### G12 移动端写操作

- 用配对命令队列（模块清单的 `hostWriteCommands`）补齐：Project 状态、负责人、日期、暂停与恢复、归档，Issue 的 Cycle 和里程碑归属，验收决定（批准或拒绝 completion hold），以及前面各组新增的委派和分诊动作。
- 统一显示待发送、已应用、需要刷新和失败四种反馈，以 Host 为准。
- 验收在真机上跑：配对手机断网后排队，恢复后应用，冲突时提示刷新。

### G13 Linear 与 Jira

- 实现为同步 provider，满足 `IssueSyncProvider`（`lib/issues/sync/types.ts`），覆盖拉取、分页、回写、冲突、离开确认和速率限制。
- 映射：状态到 `IssueStatusCategory`，人类负责人，标签，Cycle/Sprint 到 Cycle，里程碑/Version 到 milestone（依赖 G05）。
- 凭证走现有的认证连接与钥匙串，必要时经 PII 闸门。
- 两家 API 的细节（Linear GraphQL、Jira Cloud REST、OAuth 范围、webhook 与轮询、速率限制）在实现时查当期的官方文档，不凭记忆。
- **待决定 D6。** 作为内置 provider 还是 cognia-plugins 里的插件 provider。插件方式要走插件发布流程，内置方式会增加 Host 体积和维护面。

## 跨组事项

- **测试。** 每个新文件附带同目录测试。E2E 扩展 `tests/e2e/issues/issue-state-flow.spec.ts`，覆盖归档、委派、时间线、风险视图和分诊。真机和真实 provider 冒烟单独记录。
- **文档。** 每组完成后更新 ADR-0132 的修订记录和双语子系统文档。
- **插件。** 改到 plugin-contract 的组，合入后重建 authoring kit。交付插件需要读取新字段时（例如 delegate），改动要先进 cognia-plugins 并发布新版本，再在 Host pin。

## 待决定汇总

| ID  | 问题                                                 | 建议                                                 |
| --- | ---------------------------------------------------- | ---------------------------------------------------- |
| D1  | 现有 Agent/Team assignee 是否回填到 `delegate`       | 回填。一次性 `upgrade()`，避免已委派的工作丢失执行者 |
| D2  | 协调线程是否算 IssueRun                              | 算。占用运行锁，计入风险信号                         |
| D3  | 是否做按 Project 自定义状态与迁移规则                | 先只做派生状态                                       |
| D4  | 指向 milestone 的 `cycleId` 是否回填到 `milestoneId` | 回填                                                 |
| D5  | 共享视图的范围                                       | 随 Workspace 进入协作平面                            |
| D6  | Linear/Jira 做成内置还是插件                         | 插件 provider                                        |
