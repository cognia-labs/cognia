# 让 Cognia 的 Bot 能定向交接，让队员自主接单，让每次协作可追溯

| 项目           | 内容                                                                                                                                                                                            |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态           | 实施中 · 2026-12-24 需求方确认范围并批准开工。以“确认的约定”一节为准，与后文冲突时后文作废                                                                                                      |
| 作者与评审角色 | Codex 起草，建议 Bot、Squad、执行与用量、客户端、隐私和测试负责人联合评审                                                                                                                       |
| 需求           | 结合现有代码与开源实践，设计 Bot 互通、去中心化协作、Token 效率和协作地图，列清复用、改造、新增及实施顺序                                                                                       |
| 范围           | 同一授权空间、同一权威 Host 上的 Bot 安装、Squad 运行、执行账本与运行详情。覆盖浏览器、桌面、无界面 Host、配对移动端及插件边界                                                                  |
| 基线与目标     | `dev` 工作区，起始 HEAD `224e0e7b78`，含并行未提交改动。里程碑 M1 可核对、M2 可协作、M3 可灰度                                                                                                  |
| 相关资料       | [证据与验证账本](../evidence/2026-12-23-bot-collaboration.md) · [Bot 插件接口](2026-09-15-bot-plugin-api-surface.md) · [团队编排](2026-12-17-agent-team-model-config-and-orchestration-gaps.md) |

> **建议保留现有执行体系，把决定权下放到队员，把冲突仲裁和费用控制留在 Host。** 用户已选定这一去中心化边界。Bot 之间先支持指定收件人、默认不启动模型的通知，再单独授权可执行请求。先把一次运行中的消息、实际执行和模型用量对齐，再放开认领、交接和按需取证。地图从同一批持久事实生成，用户能查出谁在等谁、哪条消息生效、哪里花掉了 Token。

**第一版最小闭环**　一个工作区里的两个 Bot，一条经双方确认的路由，一个复用现有执行器的 Squad。让用户发一次请求，看到一次真实交接，追到一个经过授权的产物，核对每笔调用。先以这条路径验收，再开放无人值守和外部 SDK。

| 评审视角   | 先看什么                               | 拟新增的持久状态                                 |
| ---------- | -------------------------------------- | ------------------------------------------------ |
| 产品与架构 | 第 1–3 节的成功路径、取舍和开源对照    | 沿用 Bot、Room、Squad 和现有执行器               |
| 运行时     | 第 4–5 节的收件、认领、交接与恢复      | 新表 `botPeerMessages`，原安装和运行记录扩展字段 |
| 用量和体验 | 第 6–7 节的归因、取证、实验与地图      | 新表 `runModelAttempts`，地图从原始记录生成      |
| 发布与评审 | 第 8–11 节的迁移、故障处理、验收与排期 | 增量升级，保留默认模式，按能力启用               |

文中“现有”表示源码或实验观察。“拟增”“建议”及所有未来阈值均为设计，不能当成产品现状或已达成的收益。

## 确认的约定

需求方 2026-12-24 逐条确认。以下各条取代第 4、5、7、10、11 节里与之不同的写法。

| 主题     | 约定                                                                                                                                                           | 相对原方案的变化         |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| 通信范围 | 同一工作区的 Bot 和小队都能收发，双方各自授权才通。聊天会话里的 agent 继续用现有会话消息                                                                       | 原稿只有 Bot 对 Bot      |
| 收到请求 | 新授权默认逐条等用户同意，可在该授权上改成自动。自动时每对每小时最多 4 次，超出转为等同意。通知永远不启动模型                                                  | 原稿由自动开关整体控制   |
| 传递深度 | 沿用现有 3 层上限，同一条链不能绕回已执行过的一方，整条链合并计费                                                                                              | 原稿只允许自动传 1 次    |
| 自主模式 | 按小队开启，默认关闭，必须填写 Token 上限。到顶后不派新任务，已在跑的收尾，用户可以加额度继续。协调模式不变                                                    | 原稿默认沿用只提醒的阈值 |
| 改计划   | 预算内、不增加权限、不成环的改动由 Host 校验后直接生效。超出范围等用户批准                                                                                     | 原稿由 Lead 或人工审核   |
| 协作地图 | 放进“协同”标签页，可展开到全屏，并移除没有数据来源的“报告”标签页。一座岛是一个工作阶段，阶段名由 Lead 拆任务时写。一张图画一次小队运行，上下游画成可跳转的码头 | 原稿未定岛的含义         |
| 手机     | 能看，也能批准改计划、同意请求和转交任务                                                                                                                       | 原稿首版只读             |
| 对照实验 | 用本地代理上的一款低价 DeepSeek 模型，先跑 40 题 × 4 组共 160 次。降幅不到 20% 时最多再调两轮，然后如实报告，没有收益的优化默认关闭                            | 原稿直接跑 480 次        |
| 发布方式 | 不做原稿的 6 个灰度开关和按比例放量。每完成一块提交到本地 dev，不推送。插件 SDK 在本仓库改好，发版前另行确认                                                   | 取消第 10 节的灰度安排   |

**实施顺序。** 基线、回执修正和运行记录补全 → Bot 与小队通信 → 协作地图 → 队员认领、转交和改计划 → 调用级用量、预算和按需取材料 → 对照实验 → 全面验证与文档。认领和用量两块要改的文件正由模型路由改造占用，等它提交后再动。第 10 节的日期按多人团队估算，不适用于本次实施。

## 1. 先约定一次协作怎样才算成功

以“修复 PDF 导出空白页”为例。分诊 Bot 将复现材料定向交给修复 Bot，后者启动一个 Squad。排查员开始复现，前端与渲染成员就修复范围协商，把尚未开始的任务交给渲染成员。验证员按需读取失败用例。分诊 Bot 收到结果通知，用户在同一张图上看到每次交接、相关证据和实际花费。首版允许用户逐步启动，不要求每次都让两套模型相互唤醒。

| 要求            | 现有障碍                                               | 验收标准                                                                                                | 证据义务 |
| --------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- | -------- |
| RQ-1 Bot 互通   | 可按触发器扇出，缺少面向安装实例的一对一请求与回执闭环 | SC-1 同一请求重投只出现一次逻辑投递，旁路安装和其他触发器执行 0 次，通知与回执启动模型 0 次             | V4       |
| RQ-2 队员自治   | 工具可表达认领，实际调度可能再次争抢同一任务           | SC-2 并发认领只产生一个有效所有者，交接需接收方确认，失效执行者无法写回，末波新增任务不丢失             | V5       |
| RQ-3 Token 效率 | 多读者重复接收上游全文，入口、成员、重试与预算口径分散 | SC-3 可对账，缺失显式标记。满足第 6 节质量门槛后，每个验收通过任务的总 Token 相对同任务基线降低至少 20% | V6、V7   |
| RQ-4 协作地图   | 消息、回执与报告口径不同，历史可能串到同队其他运行     | SC-4 两次同队运行互不串线，重载可解释，历史缺口可见，地图引入的模型调用为 0，列表可完成同等查询         | V8       |
| RQ-5 安全与兼容 | 客户端、插件、执行器支持程度不同                       | SC-5 撤权立即阻止后续读取和启动，旧端拒绝未知写能力，关开关后旧流程可用，保留可追溯终态                 | V9       |

**范围限制**　首版不做多 Host 竞写、自动跨组织发现、全员常驻聊天、运行中热迁移、任意读取对方会话或插件结果。Room 继续承载讨论，Squad 负责执行，Delegation 负责跨队承诺。用户显式选择的 Squad、单 Agent 和手工审批保留原意。参考 [ADR 0252](../content/docs/en/adr/0252-a-room-talks-a-squad-works-a-delegation-promises.md) 和 [ADR 0140](../content/docs/en/adr/0140-squad-as-an-executor.md)。

## 2. 现有系统已能协作，缺的是贯穿各层的身份和执行约束

```text
Bot A 结束 ──> bot.run.completed / failed ──> 候选安装 × 匹配触发器 ──> delivery ──> executor
会话 A ─────> session peer ──> 可达性 / 同项目 / 接收策略 ──> 留言或新回合
Room ───────> 讨论 / 确认交接 ──> Squad ──> 计划 ──> wave ──> 成员 ──> 审核
活跃成员 A ─> team_send_message ──> 消息记录 ──> coordinator.steer ──> 活跃目标的回执
运行详情 ───> 各自查询团队、运行、回执和用量
```

**图 1**　现状有四条不同的传递路径。发布成功、排队、执行器接收、对方完成是四件事。

| 现有能力与依据                                                                                                                                                                                                                          | 直接复用                                                                      | 需要改造                                                             | 最小新增                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------ |
| [Bot 运行事件](../../lib/bot/sources/bot-run.ts)、[分发](../../lib/bot/events/dispatch.ts)、[队列](../../lib/db/bot-event-deliveries.ts)、[执行器入口](../../lib/bot/runtime/delivery-runner.ts)                                        | envelope、`installationIds`、独立触发器、事务去重、租约、四类执行器           | 仅在定向模式精确匹配一个触发器，区分首次写入和已存在，启动前重新鉴权 | 安装间授权路由、请求与通知记录、回执查询   |
| [会话工具](../../lib/chat/session-peer-agent-tools.ts)、[接收策略](../../lib/chat/session-peer-messaging.ts)、[项目协调器](../../lib/project-coordinator/report.ts)                                                                     | 现有会话继续使用 `note`、`trigger_turn`、可达性与待确认机制                   | 只借用通知、批处理、限唤醒设计。新入口显式写意图，防止省略后启动回合 | 不增加跨会话总线                           |
| [IM 总线](../../lib/connectors/bus.ts)、[Room 设置](../../lib/chat/room/settings.ts)、[转交工具](../../lib/squads/room-handoff/tool.ts)                                                                                                 | 渠道自回声保护、讨论轮次、确认后交接                                          | 只传经准许的任务引用。IM 渠道过滤可能更早拦截                        | 不把第三方群聊当可靠的 Bot 传输            |
| [团队配置](../../packages/plugin-contract/src/types/agent/agent-team.ts)、[团队工具](../../lib/squads/collaboration-tools.ts)、[委托](../../lib/squads/delegation-orchestrator.ts)                                                      | 默认 `coordinated` / `manager_worker`、已有委托深度与环路检查、消息和提议工具 | 保留 `allowTaskSelfClaim=false` 默认值，明确工具授权与协作策略的交集 | 每次运行的自治策略快照、认领预留和交接确认 |
| [决策记录](../../packages/agent-orchestration/src/decision-ledger.ts)、[调度节点](../../lib/squads/workflow-nodes/index.ts)、[波次循环](../../lib/squads/team-wave-runner.ts)、[持久调度](../../lib/squads/durable/durable-dispatch.ts) | 任务版本、图校验、工作流、恢复和审核                                          | 同一份已批准任务图驱动每一波，认领只预留，调度器独占启动             | 原子操作与幂等结果、版本化图快照           |
| [执行树](../../lib/execution/run-tree.ts)、[用量](../../lib/db/session-usage.ts)、[运行账本](../../lib/execution/run-ledger.ts)、[预算轨道](../../lib/execution/run-budget-rail.ts)                                                     | 父子关系、attempt、预留、结算                                                 | 补启动关系、真实调用归属、并发额度和未知用量                         | 按根任务聚合的只读口径、证据摘要与精确取回 |
| [运行详情](../../components/agent-runs/run-detail-pane.tsx)、[协调页](../../components/agent-runs/run-coordination-tab.tsx)、[报告页](../../components/agent-runs/run-report-tab.tsx)、[持久层](../../lib/db/agent-team-runtime.ts)     | 现有入口、轨迹、回执、任务与证据                                              | 从 team 切到 run，修正回执分类，保存可验证的边端点                   | 只读投影、任务岛地图、同源时间线和列表     |

**两个容易误判的默认值。** 团队配置允许消息，不代表模型已经拿到 `teamCollaboration` 工具。团队工具另受设置、调用者注册和作用域限制，`team_send_message` 可记录消息而没有活跃目标。会话消息工具也默认关闭，部分离线或待确认路径会等待，不能由 Bot 路由绕过。[设置入口](../../components/settings/tools/tool-settings-section.tsx) · [消息保护](../../lib/squads/gates/message-guard.ts)

**三个源码缺口。** `task_claim` 会改变执行态，随后调度器还要以 `scheduler:*` 领取。决策通过后，文本变化不能保证下一波真的执行新图。协调页的回执分组把 `applied` 混入“已过期／拒绝”，报告还可能取同队最新数据。以上均应先建立失败用例，不能靠打开一个设置解决。细节见[账本 O2–O5](../evidence/2026-12-23-bot-collaboration.md)。

## 3. 用一个权威 Host 支持多个自主决策者

| 方案                | 谁决定下一步                              | 优点                                               | 主要成本                                       | 取舍                                    |
| ------------------- | ----------------------------------------- | -------------------------------------------------- | ---------------------------------------------- | --------------------------------------- |
| 固定 Lead 分配      | 负责人逐步分派                            | 现状兼容，容易追责                                 | 问题都经 Lead 中转，等待和上下文重复           | 保留为默认和回退                        |
| 队员协商，Host 仲裁 | 队员提出、认领和接受，Host 按规则提交变更 | 不需 Lead 为每次交流调用模型，保留单一所有权和账本 | 要打通任务版本、租约、预算和恢复               | **用户选定**                            |
| 多 Host 各自接单    | 多副本竞争同一工作                        | 有利于离线运行                                     | 分区时可能重复产生外部副作用，撤权和预算难同步 | 首版排除，未来先按任务指定唯一权威 Host |

```text
用户 / 已授权 Bot / 已注册队员
         │ 命令与调用者上下文
         ├──> Bot 模块 ──> 收件记录 ──[仅 request]──> 既有 delivery ──> executor
         │                                                        │
         └──> Squad 工具 <─────────────────────────────── 既有 startSquadRun
                     │
          权威 Host  │ 身份、版本、依赖、权限、额度、租约
                     ├──> TeamRunStore ──> 已批准图 / 预留 ──> wave ──> 单次派发
                     └──> RunLedger ──> 费用预留 / 调用事实 / 结算
                               │
        持久投递、轨迹、回执、证据、用量 ──> 按权限只读投影 ──> 地图 / 时间线 / 列表
```

**图 2**　Host 是运行的权威写入点。按 [resolveBotRuntimeReach](../../lib/bot/console/runtime-reach.ts) 区分 local、remote、paired、none。只有有常驻能力的本地 Host 消费本地队列，远端或配对端交回所属 Host，独立浏览器无 Bot runner。它按确定性规则仲裁，无需再增加一个负责转述的模型。客户端断连只影响查看和发命令，不能私自取得执行权。

### 3.1 开源项目里具体借什么

| 设计依据                                                                                                                                                                                           | 对 Cognia 的落点                                   | 避免照搬的部分                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------- |
| [OpenClaw 会话工具](https://docs.openclaw.ai/concepts/session-tool)、[Gas Town 的消息约定](https://github.com/gastownhall/gastown/blob/main/AGENTS.md)                                             | 留言、引导正在执行的回合、启动新工作分开计费和反馈 | 不用聊天正文做运行队列，不默认回话                             |
| [Paperclip 的 issue checkout](https://docs.paperclip.ing/guides/day-to-day/issues/)                                                                                                                | 认领通过一次原子竞争得到明确成功或冲突             | 不引入其组织模型或数据库，沿用 TeamRunStore                    |
| [CrewAI 的询问与委派](https://docs.crewai.com/en/concepts/collaboration)、[LangGraph Swarm 的 active_agent](https://github.com/langchain-ai/langgraph-swarm-py/blob/main/langgraph_swarm/swarm.py) | 把询问、交接、当前发言人和真正执行权分开           | 发言权切换不能直接改任务所有者                                 |
| [AgentScope MsgHub](https://doc.agentscope.io/tutorial/task_pipeline.html)、[LangChain 多 Agent 上下文](https://docs.langchain.com/oss/python/langchain/multi-agent)                               | 仅向特定参与者发送所需上下文，群发需显式目标与预算 | 不向所有成员同步完整对话历史                                   |
| [A2A 核心概念](https://a2a-protocol.org/latest/topics/key-concepts/)                                                                                                                               | 对外按能力、任务和产物引用映射                     | 内部无需新增协议服务，也不据此假设外部执行器支持实时引导       |
| [Langfuse 图视图](https://langfuse.com/docs/observability/features/agent-graphs)、[时间线](https://langfuse.com/changelog/2024-06-12-timeline-view)                                                | 聚合与展开共用事件，图看路径，时间线看等待         | 不把每个 Token 或每次渲染当节点                                |
| [OpenClaw Office](https://github.com/WW-AI-Lab/openclaw-office)、[Pixel Agents](https://github.com/pixel-agents-hq/pixel-agents/blob/main/README.md)                                               | 固定空间位置和可辨识状态作为视觉参考               | 使用原创资产，移动和连线只表达可核对事件，不据此评估执行可靠性 |

上述为设计参考，不增加对应运行时、网络服务或资产依赖。架构约束仍按 [ADR 0174](../content/docs/en/adr/0174-the-bot-control-plane.md)、[ADR 0169](../content/docs/en/adr/0169-one-runtime-one-review-one-control-machine.md) 执行。

### 3.2 正常路径 HP-01

| 步骤 | 参与方与动作                                                                  | Host 状态变化                               | 用户可见反馈与下一步                           |
| ---- | ----------------------------------------------------------------------------- | ------------------------------------------- | ---------------------------------------------- |
| 1    | 用户为分诊 A 与修复 B 确认单向路由，指定 B 的一个接收触发器                   | 保存授权范围、版本、唤醒上限                | 显示将启动哪个安装、最多几次，可先试发通知     |
| 2    | A 完成分诊，发送带复现材料引用的 `request`                                    | 接受意图，唯一入队。B 使用已有 Squad 执行器 | A 看到“已排队”，B 开始后可跳到关联运行         |
| 3    | 并发上限设为 3，排查、前端、渲染三项已启动，前端成员认领第 4 个已就绪的修复项 | Host 校验版本，预留给胜者，调度器消费       | 地图显示“已认领”，真正派发后才变成“执行中”     |
| 4    | 前端成员询问同波已活跃的渲染成员，后者确认接手未开工的修复任务                | 询问产生回执，确认才切换任务所有者          | 可看到交接前后两位成员及原因码，拒绝时原主保留 |
| 5    | 验证员读取摘要，按失败用例引用取原文                                          | 记取回、模型调用与审核结果                  | 用户展开证据，可区分模型消耗、等待与未计量     |
| 6    | B 结束，Host 给 A 一条结果回执                                                | 结算并关联终态，不再唤醒 A                  | A 可查受限结果，用户从任一详情回到本次协作     |

后文 BR-01 至 BR-10 覆盖每一步可能中断的分支。

## 4. Bot 互通由安装实例寻址，通知和执行分开

### 4.1 在已有触发器旁配置单向路由

**现有。** [插件 emit](../../lib/plugin/api/bots-api.ts) 从当前运行还原身份，校验插件命名空间和载荷后路由，可命中多个安装。普通 [Host 事件](../../lib/bot/sources/host-event.ts) 与 Bot 产出具有不同来源。[分发器](../../lib/bot/events/dispatch.ts) 省略安装范围时会枚举所有启用者，限定一个安装后仍可能匹配多个触发器。通用完成事件可带摘要，不能当作领取其他安装完整结果的许可。

**改造。** 在 [Bot 触发器区](../../components/bots/sections/triggers-section.tsx) 和 [生命周期操作](../../hooks/bots/use-bot-lifecycle-actions.ts) 增加“协作路由”。A 的管理者指定 B，B 的管理者允许来自 A 的意图，单人同时有两项权限时一次确认。配置存于双方各自安装记录的 Host 管理字段，按授权空间和权威 Host 绑定版本。不可由插件任意写配置授予自己权限。复制安装、换 Host、升级导致能力变化时重新授权。

- `notice` 为默认。直接写 B 的收件记录。用户在安装详情查看，获准的运行可主动拉取。它不进 delivery runner，不注入下一次提示词。
- `request` 需显式选择 B 已启用的 `kind=event, source=bot, types 包含 bot.peer.request.v1` 触发器。使用[现有声明格式](../../packages/plugin-contract/src/types/plugin/plugin-bot.ts)，先通过第一方受控安装流程为一个本地 Squad Bot 提供接收定义和启用选项，不依赖手改数据库或外部插件发版。无兼容接收器仅允许通知，显示具体原因。禁用会合并独立请求的 debounce 策略。定向类型由 Host 保留，普通 emit、手工入口及旧源不得伪造。
- `receipt` 为 Host 写回原请求的状态或受限结果引用。仅发起方和接收方在其现有权限内查询。可授权 B 对同一请求追加一次 `reply` 留言，通过 `replyTo` 绑定原请求，目标由 Host 反查。不能附带新的执行权。要继续工作须有新的显式请求。

第一条可用路径是用户在已完成的 A 运行上点击“发送给 Bot”，再开放“本路由启用后 A 成功时自动发一次”。手工发送显示用户操作者并校验其管理权，仍保留 A 的真实因果链。自动发送接入 [runPublication 事务发件箱](../../lib/bot/runtime/run-publication.ts)，结算时冻结有效路由 ID、版本和源运行标识，补发仍用同一个 ID。既有 `bot.run.*` 单独发布，不在其 payload 放入定向材料。若 B 同时订阅对应普通终态事件，配置时和发送时均拒绝自动执行路由，提示先解除重合订阅。普通订阅不因此被悄悄移除，手动另行启动明确提示重复风险。

### 4.2 版本化的内部命令与结果

下列是**拟增契约**。`ctx` 由可信入口提供。客户端无权填写发送方、权限、真实费用、来源深度或结果状态。

```ts
type SendPeerV1 = {
  v: 1
  routeId: string
  routeVersion: number
  sourceRunId: string
  clientRequestId: string
  summary: string
  artifactRefs: string[]
  expiresAt: number
} & (
  | { intent: "notice" }
  | { intent: "request"; targetTriggerId: string }
  | { intent: "reply"; replyTo: string }
)

type PeerResultV1 =
  | {
      ok: true
      messageId: string
      revision: number
      duplicate: boolean
      state:
        | "accepted"
        | "stored"
        | "queued"
        | "running"
        | "completed"
        | "failed"
        | "expired"
        | "cancelled"
        | "rejected"
        | "needs_input"
      deliveryId?: string
      targetRunId?: string
    }
  | {
      ok: false
      code:
        | "forbidden"
        | "route_changed"
        | "unsupported"
        | "idempotency_conflict"
        | "expired"
        | "budget_exhausted"
        | "invalid_payload"
        | "loop_blocked"
        | "rate_limited"
      retryAfterMs?: number
    }
```

拟在 `lib/bot/events/peer.ts` 提供 `sendPeer(ctx, command)`、`getPeerReceipt(ctx, messageId)`、`listInbox(ctx, cursor)`、`cancelPeer(ctx, messageId, revision)`。例如 `routeId=pdf-fix, routeVersion=3, sourceRunId=r17, clientRequestId=export-42, intent=request, targetTriggerId=repair-v1`。首次返回 `messageId=m7, state=queued, duplicate=false`，相同请求在运行后重投返回 `m7, running, duplicate=true`。拒绝理由对无访问权者合并为 `forbidden`，不能枚举其他租户的安装。

1. **鉴权和输入。** 在当前 Host 的授权域内解析 A、B、源运行和安装绑定，首版只支持两个 [工作区安装](../../components/bots/install-bot-sheet.tsx) 具有同一已验证 workspaceId，且同属有权操作的主体与 Host。安装 [owner](../../lib/db/bot-types.ts) 标识执行机器，不能证明用户管理权。若材料受项目限制，另核验目标的项目访问权。账号级安装、跨空间或缺少可验证归属时不开放。重新检查组织上限、安装可运行性、触发条件和来源。人工入口、终态发件箱、插件运行分别验证真实调用者。回复沿原请求的一次性反向授权，不能换目标。摘要建议上限 1,500 字符、8 个引用，调用 [assertBotEventPayloadSize](../../lib/bot/events/envelope.ts) 对最终 payload 执行 64 KiB 限制。仅传经批准的同域引用，正文视为不可信数据。
2. **写意图。** 拟增一张 Host 本地 `botPeerMessages`，保存不可变意图、状态、版本及关联键。唯一键为规范化的 `[authority, senderInstallation, sourceRun, clientRequestId]`，另存标准化请求摘要用于识别同键异参。自动路由的请求键由源终态和冻结路由确定。相同键先查既存结果并复核读取权限，异参拒绝。命中去重不再扣费。通知到 `stored` 即完成，收件箱“已查看”只表示用户查看。
3. **投递请求。** 仅 `request` 构建 `source=bot` 信封，`sourceRecordId` 由稳定 messageId 派生。通过 [provenanceForBotOutput](../../lib/bot/events/provenance.ts) 继承源 delivery，沿用深度达到 3 即拒绝的保护，定向路径额外禁止自发和同链往返。`dispatchBotEvent` 新增互斥的定向分支，强制恰好一个安装和一个触发器，在 [routeBotEvent](../../lib/bot/events/router.ts) 前收窄绑定，仍检查路由条件。无匹配、触发器消失、旧 Host 不支持都禁止退回全量分发。
4. **幂等与崩溃恢复。** 在已有 enqueue 事务中按 `installationId + triggerId + eventId` 去重，定向分支将意图、按 messageId 去重的启动次数配额与 delivery 关联一并提交。此时 B 尚无执行账本。到 [Bot 运行入口](../../lib/bot/runtime/run.ts) 按 `botRunId(delivery.id)` 创建 B 的独立根账本，首次昂贵操作前复核双方授权、启动 TTL 和有效预算预留。严格模式未拿到预留必须拒绝，不能把空返回当成功。`enqueued.length` 不能代表新建数。启动恢复先对账 `accepted` 与已有 delivery，处理终态后再清发件箱。源发件箱在每条意图已持久化或记录永久拒绝后可清空，单个下游离线不阻塞普通发布。
5. **回执与中止。** 请求按 `accepted → queued → running → completed / failed / cancelled` 演进。启动前可过期、撤回或拒绝。运行中取消调用原执行控制，确认停止前保留占用。结果不明转 `needs_input`，禁止自动重播不可重入动作。对同一 messageId 按 revision 递增，旧回执不得覆盖终态，不承诺不同请求全局 FIFO。仅承诺一次逻辑入队。外部副作用另需执行器幂等键或人工复核。

**材料传递和重放。** 当前 [squadObjective](../../lib/bot/runtime/executors/squad.ts) 只构造目标，不自动把材料交给成员。扩展 `buildSquadStartInput` 的 Bot 分支，仅透传受校验的 `messageId` 与可读片段描述。由 Host 为该 run 注入只读材料解析能力，按调用成员授权重取批准的复现材料，作为数据交给计划与执行，禁止把外部正文当系统指令。没有读取能力时显示待补材料。禁止定向行使用 [普通手工重放](../../lib/bot/control-writes/local.ts) 重置来源。恢复同一投递时复核授权和启动 TTL，新一轮执行必须从 `sendPeer` 保留原因果链重新申请。

**运行初值建议。** 自动路由默认关闭。请求排队 TTL 5 分钟，通知收件有效期 24 小时。临时未注册在 TTL 内退避 2、10、30 秒后每 60 秒重试，启动后沿用原 delivery 的租约和重试策略，禁止双层重试。每对安装每小时最多 4 次自动启动，每条来源链最多 1 次定向自动启动，同时遵守更紧的 Host 和运行限制。超额返回 `rate_limited` 或 `budget_exhausted`，仅经明确授权才可另发通知。手动重跑是新的有审计记录的操作，新的请求键、预算和审批都需重新核验。

### 4.3 接口发布边界

先落地第一方 Host 与安装详情，不依赖第三方 SDK 更新。随后按 [Bot API 类型](../../packages/plugin-contract/src/types/bot/api.ts) 和 [插件实现](../../lib/plugin/api/bots-api.ts) 加可选 `bots.peer.v1` 能力。公开 `sendTo` 时只能从当前拥有的有效运行调用，显式校验命名空间，不能指定任意源运行。同步契约目录、TS 与 Python SDK、兼容测试和外部插件版本锁定。保留 `emit`、`enqueue` 及自身结果查询的语义。无该能力时 UI 只读，SDK 返回 `unsupported`，不仿造事件或直接访问其他安装结果。

## 5. 把队员的认领和调度器的启动拆成两个受控步骤

### 5.1 哪些决定交给成员

拟在现有团队配置加可选 `coordinationPolicyV1`，启动时复制到 [AgentTeamRunRecord](../../packages/agent-orchestration/src/records.ts)。缺字段按既有模式。首版只允许持久协调器上的普通 wave 执行路径，专用 Ultracode、缺持久存储或能力不足的路径不开放自治，启动前说明原因。既有 `allowTaskSelfClaim` 和 `selfInvokeTools.teamCollaboration` 分别决定是否允许自领和模型是否看见工具，不能互相替代。

**配置入口。** 在 [Squad 设置概览](../../components/squads/settings/section-overview.tsx) 现有消息和并发设置旁提供“负责人分配 / 允许成员自领与交接”。选第二项时显示实际可用的成员、任务上限、交接超时和缺失权限。保存团队策略只影响后续运行，不自动打开全局工具授权。启动前逐项显示可用能力，允许用户显式改用旧模式。启用时复用 `task_list` 与 `task_claim`，给已授权成员补充释放、提议交接、接受和拒绝操作。成员调用参数不得指定任意 actor 或跨运行 task。

| 行为                                 | 谁决定                                 | 不可绕过的规则                                                                                           |
| ------------------------------------ | -------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 查看可领任务、认领、释放             | 本次运行已注册的成员。用户可审计       | 仅有权查看的就绪任务。固定指派、技能、仓库写范围、审核隔离与并发约束优先                                 |
| 询问、提供线索                       | 成员向本运行的指定成员发消息           | 复用 `team_send_message` 和 guard，只 steer 有活动子任务的目标。无目标记录未送达，需保留的事项写任务记录 |
| 交接未开始的工作                     | 当前持有者提出，受邀者接受或拒绝       | 接受前所有者不变，交接中冻结启动，超时恢复，不能转让授予者权限                                           |
| 添加任务、改依赖、提高权限、跨队委托 | 成员提议，沿用既有 Lead 或人工审核规则 | 重新验证完整图、预算和写权限，超出原审批范围必须重新审批，跨队走既有 Delegation                          |
| 执行、记账、停机与恢复               | Host 的持久协调器                      | 只有调度器能启动，保留人工暂停、取消和原审核规则。审核退回修正绑定原作者                                 |

**避免为了抢任务先启动所有模型。** 活跃成员从现有协作工具读取按权限过滤的就绪集，在自己当前回合提出认领或交接。没有活动成员时直接走原调度选择。有人可响应时建议最多等 5 秒，未认领由原调度补位。首版每人最多预留 1 项，预留 60 秒，交接邀请 30 秒且不超过预留到期点。只给运行中的成员发送邀请，离线对象留任务建议。允许成员拒绝，不开常驻投票回合。

**认领发生在波内。** [现有 wave runner](../../lib/squads/team-wave-runner.ts) 会把就绪集整体编入工作流，波间往往没有活跃成员。新策略下，首批按可用并发槽启动，其余就绪项保留在持久待派发集合。首批执行时开放该集合供成员认领，槽位释放后由调度器重读版本并按需合成下一批。沿用原 wave 完成与重规划边界，首版在当前批次结束后再开下一批，按实际消费的任务更新完成集。任务数未超并发且已全部启动时，成员仍可询问和提案，但没有可转交的未开工项。邀请中不得占用执行槽、被补位或进入 `doneIds`。全部等待邀请时等最近一次接受、拒绝、超时或取消事件，不能误报无解。新图撤销已排队任务时先失效其预留。

### 5.2 命令、版本与状态

沿用 [团队工具](../../lib/squads/collaboration-tools.ts) 的结构化上下文和 [决策记录](../../packages/agent-orchestration/src/decision-ledger.ts)。新增内部操作 `reserve | release | offer | accept | decline | consume`，沿用原 `task_claim` 用户入口，在新策略下改变其内部实现并对模型明确返回“已预留，尚未开工”。旧策略的返回值不变。

```text
输入   runId, taskId, operationId, basePlanVersion, expectedTaskVersion, op
可选   toTeammateId, offerId, reservationId, evidenceRefs
Host   actorId, actorChildRunId, authority, currentEpoch, now, effectiveGrants
成功   operationId, status, ownerId, planVersion, taskVersion, expiresAt?
冲突   stale_plan | stale_task | already_reserved | stale_epoch | invalid_transition
拒绝   forbidden | blocked_dependency | budget_exhausted | unsupported | needs_input
```

```text
blocked ──依赖通过──> ready ──原子认领──> reserved(A) ──邀请──> offered(A → B)
                        ^                   │                    │
                        │                   │<────拒绝 / 超时────┤
                        └──过期 / 释放──────┤                    └──接受──> reserved(B)
                                            └──调度消费──> starting ──> running
                                                                            │
                                                   needs_input <──不明──────┤
                                                        审核 / 终态 <───────┘
```

**图 3**　上面是业务视图。`reserved` 和 `offered` 保存为附加的分配状态，原任务未开工时仍是 pending。取消从任一非终态进入原停止流程。邀请到期且原预留也过期时回到 ready。启动后禁止直接换人。

1. **唯一写入。** 在 `TeamRunStore.atomically` 内重新读取运行及已批准图，先校验 actor 与权限，再按 `runId + actorId + operationId` 查相同命令结果。同键不同参数拒绝。其余操作逐一校验运行状态、计划版本、任务版本、依赖、所有权、期限和候选资格。不能只依赖 [rules](../../packages/agent-orchestration/src/rules.ts) 接口名字。每次分配变更增 taskVersion，图变更增 planVersion，过期依 Host 时间判定。新命令遇冲突返回最新可见摘要让成员重新选择，禁止盲重试。
2. **落盘与投影。** 在 run 可选字段保存 `{v, policy, planVersion, approvedGraph, assignments, operationResults}`。图存 ID、依赖、约束及版本。为满足 [工作流合成](../../lib/squads/synthesize-workflow.ts)，将已批准的标题、描述、预期结果和标签作为受控、不可变的任务定义。按 [TeamRunStore 约束](../../packages/agent-orchestration/src/store.ts) 在事务外先脱敏、限长、计算内容摘要并持久化受控内容，在原子单元中只通过 tx 写 `taskId + revision + contentRef` 与无正文状态。提交失败后清理无引用内容，清理时检查仍被引用的版本，缺失定义进入 `needs_input`。内存与 Dexie 实现共跑同一套存储契约测试。建议初始限制每次运行 128 个任务和 1,024 条变更，触顶停止接收新增协商并转人工，不驱逐仍可能重放的键，保留取消和已接任务的收尾能力。变更摘要同事务留作投影依据。现有 [Dexie 事务](../../lib/db/agent-team-runtime.ts) 不含全部看板写入，故提交后按稳定操作 ID 幂等更新看板和轨迹，启动可重建。内存 store 不是第二个写入权威。
3. **调度消费。** 改 [workflow 节点](../../lib/squads/workflow-nodes/index.ts) 与 [运行入口](../../lib/squads/agent-team-runtime.ts)。启用自治时由持久协调器将当前有效预留原子转为一次 `dispatchId` 和 `starting`，未认领的补位也走同一操作。调用原派发时严格指定获胜成员，禁止选人失败后静默换人。旧 `scheduler:*` 认领只服务旧策略。消费前检查取消、并发与预算，提交后再次核对有效租约、成员和 epoch 再打开工作区或调用模型。在 [dispatchTeammate](../../lib/squads/teammate/dispatch-teammate.ts) 打开工作区之前增加检查，现有执行开始处继续复查。缺预算或租约时补偿释放未启动占用。
4. **图变更生效。** [wave runner](../../lib/squads/team-wave-runner.ts) 在首波前、每波后和判定全部结束前重读已批准版本。通过 [重规划](../../lib/squads/durable/replan-plan.ts) 和完整图校验排除环、缺依赖、已执行 ID 被复用、失败依赖被当作完成。只允许修改未开工部分。失效预留释放并通知。最终提交结束时比较当前版本，若变化则继续循环。挂起审批显示等待，不能提前报完成。审核不通过或持久化失败不改图，不能先写看板再吞掉失败。
5. **崩溃与撤销。** [durable dispatch](../../lib/squads/durable/durable-dispatch.ts) 和 [恢复](../../lib/squads/durable/recover-squad-runs.ts) 在派发前、写回前校验 lease、owner 和 epoch。现有 child ID 可随机生成，须将 dispatchId 传到注册事务，原子复核 `starting`、owner、版本和 epoch 并记录 `dispatchId → childId + attempt`。同次注册重放返回原 child，真实重试另记 attempt。恢复时按映射接回，不能仅按任务查最近一次。确认未启动可补发，已启动需先得到停止证明且 `assessTaskRecovery` 判断可重放。无法证明安全时进入 `needs_input`，保留证据和预留，拒绝旧 epoch 的迟到提交。

**并发例子。** 计划 v7 的任务 T 为 v3，甲乙同时提交 v3。甲获胜后 T 为 v4，乙看到冲突。甲提出交接后为 v5，乙接受后为 v6。携带 v4 的旧调度请求被拒绝。调度器消费 v6 只创建一个乙的 child。若乙接收前已撤权，则拒绝接收并恢复仍有效的甲预留。此用例必须在两个并发调用和一次重启下各跑一遍。

## 6. Token 先对账，再减少无效启动和重复上下文

### 6.1 现有证据能回答什么

| 样本                                                                                         | 单 Agent                                                | 并行 Squad                                                       | 解读                                                                                       |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [2026-10-25 隔离文本评测](../reports/2026-10-25-team-squad-live-evaluation.md)，10 题各 3 次 | 30/30，7,282 Token，每通过一题 242.7，耗时 p50 1.415 秒 | 30/30，21,248 Token，每通过一题 708.3，耗时 p50 2.891 秒         | 该组约 2.92 倍，正确率饱和，简单任务应保留单人路径                                         |
| [2026-10-25 研究评测](../reports/2026-10-25-multiagentbench-research-100.md)，100 个配置     | 主求解 635,213，均分 3.7933                             | 主求解 2,689,739，均分 3.5300                                    | 同模型闭卷、单轮、评委未校准。主求解约 4.23 倍，不含评委和另记的中断成本，不能外推到生产   |
| 2026-12-23 本地模板估算，80 行测试报告，8 行失败                                             | 单个读者直接全文约 1,441                                | 三个读者全文约 4,323，预制摘要约 432，其中一人再取全文至少 1,775 | 对比的是输入拼接。单人摘要后取全文至少 1,487，反而更贵。尚未计摘要生成、工具交互和再次推理 |

**目前没有覆盖真实 Bot → Squad 全链的生产效率数值。** 上述第一、二行是仓库已有测量，第三行复用了 [提示词模板](../../lib/squads/team-prompts.ts) 和 [fallback estimator](../../lib/ai/tokens/fallback-estimator.ts)，未发起模型请求。不能把提示词长度降幅当作实际账单节省。

### 6.2 把一次任务的成本归到真实模型调用

1. **显式关联。** [Bot 的 Squad 执行器](../../lib/bot/runtime/executors/squad.ts) 复用 Bot 的源 runId 保证启动幂等。[启动输入](../../lib/squads/squad/build-start-input.ts) 与 [startSquadRun](../../lib/squads/squad/start-squad-run.ts) 需透传已验证的 `launchedByRunId`。`parentRunId` 在该启动 API 表示重试替换，禁止借用。[Bot 运行](../../lib/bot/runtime/run.ts) 的 ExecutionRun.id 为 `run_bot_<deliveryId>`，sourceId 是安装 ID。其 [agent-turn](../../lib/bot/runtime/executors/agent-turn.ts) 的 `bot:<runId>` 是会话键。[Squad 执行桥](../../lib/execution/agent-team-bridge.ts) 则以 `execution:team:<sourceRunId>` 为执行 ID，sourceId 才是团队运行 ID。团队用量键和 [成员 Fusion scopeId](../../lib/squads/teammate/member-fusion-turn.ts) 另行关联。解析由执行层负责，不能按相同尾码自行拼树。加入父链前验证身份收窄、取消传播、父级已终止及循环。已完成的 A 给 B 的请求仅建立因果关联，B 独立申请执行预算，不从 A 继承权限或复活 A 的额度。
2. **两种聚合。** 运行视图按 [run tree](../../lib/execution/run-tree.ts) 的真实祖先收敛，任务视图将获授权的 A、B 执行树经唯一请求关联成一次协作，按调用键取并集。相关链接不自动赋予读取权，禁止把树汇总再与子行求和。历史缺父链的数据只展示可证实的部分，标记缺失。
3. **单笔来源。** 沿用 [session usage](../../lib/db/session-usage.ts)、[claimed turn](../../lib/usage/claimed-turn-usage.ts) 和 [teammate usage](../../lib/squads/teammate/teammate-usage.ts)。发请求前生成稳定 callId 并传到 Gateway、Fusion 和重试层。[现有 schema](../../lib/db/schema.ts) 的使用记录以 messageId 为主键，团队路径的 attemptId 可能只是子运行 ID。新增调用明细 `runModelAttempts`，按 `authority + callId + providerAttemptId` 唯一。保留原 messageId、childRunId、scope、阶段、模型、计量来源与修订号。一个 child 内的多轮调用不可折叠。旧 Usage 行为兼容汇总，已有明细时不再相加。流式累计只认最新值，同一次 Gateway 已落账则 Fusion 仅建立引用。真实重试分开记。旧记录不能证明相同调用时标记未对账，禁止按时间或相同文本猜合并。[团队桥接](../../lib/execution/agent-team-bridge.ts) 是累计快照，只供核对，不能作为额外调用。
4. **透明口径。** 覆盖规划、路由、执行、审核、交接、取证、总结、失败、重试和取消已花部分。按提供方字段语义规范化输入输出，缓存读取、缓存写入和推理 Token 作为明细，已包含的部分不得重复相加。外部执行器不报用量显示“已测下界 + 未知调用数”。估算、预留、保守扣留、实测和货币费用分列，缺价格不估算成零。落账先写实际值，迟到数据用同键修订并重算受影响聚合。

```text
每个通过任务的 Token = 全部试次实际求解 Token（含失败和重试） / 通过验收的任务试次数
计量覆盖率             = 有完整实测的模型尝试数 / 已发起的模型尝试数
协作开销占比           = 规划、路由、协商、摘要等互斥阶段实测 Token / 全部实测 Token
可用额度               = 有效上限 − 账本 spent（含保守扣留）− 未结算预留
```

分母为零时显示不可计算。每笔费用同一时刻只属于一种占用，部分结算只保留剩余预留。现有账本会把无法确认停止的余额转入 spent 并移除 hold，不能再减一次。扩展结算记录保存 holdId、分类、已计金额和修订号。迟到实测与停止证明齐全时按版本在同一事务冲正一次，只有完整对账后才可释放差额。仅有估算或未完整计量的运行不得进入“已省”统计。用户侧长任务预估继续遵守 [ADR 0232](../content/docs/en/adr/0232-a-long-run-shows-an-estimate-never-a-budget.md)，预估不等于硬上限。[Bot 预估入口](../../lib/usage/run-estimate/estimate.ts) 当前仍标为 dormant，首版展示已发生的计量结果。积累到可校准的同类历史后再单独评估启动前预估。

### 6.3 优化顺序与停机条件

| 顺序     | 改动                                                                                                                                                                                                            | 触发条件及回退                                                             |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 1 少启动 | 复用 [自动路由](../../lib/squads/auto/assess-routing.ts) 和 [auto-orchestrate](../../lib/squads/auto/auto-orchestrate.ts)。无独立子问题、无审查隔离需求的自动任务优先单 Agent。通知、状态同步、地图均不调用模型 | 用户已显式选择 Squad 时保留。划分不稳定时回到已有路由，记录路由自身开销    |
| 2 少转述 | 合并同一收件人、同一任务版本的非紧急进度，建议窗口 5 秒。要求决策、错误、取消和审批立即处理。去重后保留引用与未送达状态                                                                                         | 参考项目协调器，无新增摘要模型。按目标和权限分桶，禁止把他人私有上下文并入 |
| 3 少复制 | 用已有结构化结果生成确定性摘要，原文只按引用取回。固定提示词前缀，动态材料置后。同版本、同权限范围内复用无敏感字段的摘要                                                                                        | 若预计摘要加取回更贵，保留授权全文。不能假设服务商自动命中缓存             |
| 4 限失控 | 显式分配子调用上限，预留审核份额和截止时间。在下一次启动前决策继续、收束或等待人工调整                                                                                                                          | 先影子计算再启用阻断，不能压掉必要审批、验证或降低模型质量来达标           |

**证据契约。** 现有 [上游组装](../../lib/squads/workflow-nodes/index.ts) 会拼接允许读取的结果。[持久化产出](../../lib/squads/durable/durable-dispatch.ts) 和 [证据记录](../../lib/db/agent-team-runtime.ts) 已提供关联基础。拟增 `EvidenceBriefV1 = {runId, taskId, childRunId, evidenceId, contentHash, revision, outcome, findings, limitations, excerpts}`，摘要沿用已审查发布的脱敏产物，保留失败项和未知项。[team_read_memory](../../lib/squads/collaboration-tools.ts) 目前按键读最新值，扩展为按上述固定版本、片段范围和字节上限取回。读取前验证发布状态、目标授权、版本与完整性，再执行 PII 检查。内容变更或撤权即令缓存失效。哈希仅校验版本。

**选择规则。** 用同一估算器比较 `N × 全文长度` 与 `生成成本 + N × 摘要长度 + 预计取回次数 × (片段长度 + 工具往返开销)`。无历史时保守选择。首轮实验仅覆盖多读者、长结果且有工具能力的任务。单读者、必须逐行检查、工具不支持的任务优先用已授权且放得下的全文。材料被拒读、未发布或必要片段缺失时必须报缺口并等待授权或重做，不得用占位摘要继续完成。

**预算策略。** [budget guard](../../lib/squads/gates/budget-guard.ts) 默认 `tokenBudget=0`，正额度下默认 80% 和 95% 是通知阈值，协调器的资源策略与运行账本还可另有限制。现有 [reserveRunBudget](../../lib/execution/run-ledger.ts) 和 [beginRailBudget](../../lib/execution/run-budget-rail.ts) 是实施基础。取所有已设置硬约束的交集，未配置维度保留既有行为。启用无人值守自动执行要求显式有限额度。默认不传 caps 可能一次预留所有剩余额度，改为按剩余工作和并发显式拆分。

例如根额度 10,000，已用 2,000，为审核留 1,000，其余 7,000 分给两个同权重子任务各 3,500。第一个实耗 2,000 释放 1,500。第二个停止未确认时保留 3,500，不能记成已测。新调用前同时检查输入成本、最大输出、费用与时间。无法强制限制的外部执行器不参加严格预算自动派发。超出预留的实际消耗照实入账并阻止进一步启动。模型提供方可能延迟上报，不能承诺已经在途的流量绝不超额。

### 6.4 对照实验和放量标准

- 固定任务、模型版本、工具权限、输出上限、重试规则和验收用例，任务内随机排序。A 单 Agent，B 原 Squad，C 自治加原上下文，D 自治加按需取证。C 对 B 识别自治开销，D 对 C 测上下文收益，D 对 B 决定是否上线。自动分流在固定任务集另做开关对照，不能通过排除难题制造改善。
- 先复跑 [文本脚本](../../scripts/eval/team-eval-live.ts) 校准记账。其 [执行器](../../lib/ai/eval/team-execution.ts) 有隔离文本限制。另建独立 Host 测试，覆盖真实工具、并发、撤权、长依赖、审核、重启和外部缺数。建议四类任务各 10 个起步，每题每组 3 次，先核算最坏调用开销，再按方差扩样。测试答案隔离，优先机器验收，开放题双盲人工复核，实验评委消耗另报。
- **拟定闸门。** 配对报告每通过任务的 Token、通过率、p50/p95 延迟、每类最坏样本、取回率及覆盖率。按任务聚类抽样计算 95% 区间。D 对 B 的 Token 点估计下降至少 20% 且区间支持改善，验收率差的下界不低于 −2 个百分点，p95 不恶化超过 10%，关键权限和重复执行回归为 0。实验全量对账，缺数或样本不足不得判定达标。任何组零通过均单列失败。收益不足仅关闭相应优化，不撤掉正确性修复和计量。

## 7. 协作地图让用户从等待状态追到具体证据

**入口。** 在 `/agent-runs` 的 [运行详情](../../components/agent-runs/run-detail-pane.tsx) 现有“协同”页增加群岛地图、任务依赖、时间线切换，提供等价的紧凑列表。[Bot 详情](../../components/bots/bot-detail.tsx) 增加本次请求卡片与跳转。无新的顶级导航、编辑器或常驻可视化进程。先做只读，暂停、取消和审批仍跳回原有操作区。

```text
修复 PDF 导出空白页     本次运行 ▾     实时 / 历史      群岛地图   任务依赖   时间线

  分诊 Bot ──请求 m7──> 修复 Bot     [本次关联的 Squad]       详情 · 验证
                           │                              等待修复产物 E8
           ┌───────────────┴──────────────┐               阻塞 02:18
        复现岛 ✓         修复岛 ◉        验证岛 ◷          最近交接
        排查员            前端 ⇢ 渲染      验证员            前端 → 渲染 · 已接受
        复现记录 E3 ──> 补丁 T4 ──────> 回归 T5             已测 3,240 · 未知 1 次
                                                          查看证据   定位到时间线

  09:10  请求排队 ────── 09:12  接手 ────── ◉ 09:14  等待补丁 ──── 回到实时
```

**图 4**　示意数据。岛代表稳定的工作阶段或任务簇，岛内显示实际成员，用户选中“验证”即可追到阻塞任务、接手者和材料。位置本身不表示已执行。

| 视图       | 解决的问题                       | 交互与视觉规则                                                                                                                               |
| ---------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 群岛地图   | 谁在做、谁在等、刚才发生了什么   | 以任务阶段分岛，成员固定锚点，标注空闲、运行、等待、需人工和失败。仅真实新消息短暂显示方向，暂停回放时停止动效。无阶段数据按依赖层分组并注明 |
| 任务依赖   | 为什么还不能开始，哪一步拖慢下游 | 实线表示批准的依赖，虚线表示已证实的消息，带双端标记的箭头表示交接。选中节点聚焦上下游，默认折叠已完成支线，显示版本和受阻原因               |
| 时间线     | 卡在排队、审批、执行还是重试     | 按成员或任务分泳道，展开 attempt、等待区间、调用和回执。拖动游标同步其他视图。回放只移动游标，永不重发命令                                   |
| 列表与详情 | 小屏、键盘或大规模运行怎样查     | 与地图共用筛选、选中和排序。读屏可读“谁向谁发了什么类型，结果如何”。侧栏显示实际数据来源、证据权限和未计量提示                               |

### 7.1 最小可信读模型

- **按运行隔离。** 团队运行用 `row.kind === "team"` 和 `row.sourceId` 定位 `agentTeamRuns`。[监视器](../../lib/execution/monitor-model.ts) 的实时 broker 行可能没有 runId。不得拿 teamId 相等当作同一次运行。[报告](../../components/agent-runs/run-report-tab.tsx)、共识和委托缺少 run 证据时移至明确标注的“团队最新”区，不能画成当前边。任务依赖取已批准图快照和变化记录。`agentTeamDeliveryGraphs` 表示仓库交付，不能当任务依赖。
- **区分事实类型。** Bot 消息读 `botPeerMessages` 和 delivery。任务、成员、接手和审核读持久记录与轨迹。用量按第 6 节。队员消息在 [store](../../stores/squads/agent-team-store/store.ts) 中的瞬时记录不能承担历史回放。扩展 [steer](../../packages/agent-orchestration/src/coordinator.ts) 的可选来源元数据，写 `kind=operator|peer, messageId, fromId, toId, childRunId, epoch, receiptId`，每位接收者独立回执。无活动目标、部分送达、PII 拦截同样有可见结果，不能伪造已送达的边。
- **忠实展示。** 现有 [receipt 类型](../../packages/agent-orchestration/src/records.ts) 有 `queued / delivered / applied / rejected`，分别标为排队、已交给执行器、已应用、已拒绝。仅见明确过期原因才标过期。`applied` 也不能证明人类已读或模型遵从。旧数据缺端点时展示事件和“不知道发送者”，不解析正文猜测。优先修复 [协调页](../../components/agent-runs/run-coordination-tab.tsx) 的余数分组。
- **重建与续传。** 数据层提供 `loadCollaborationSnapshot(runRef, viewer)` 和 `readChanges(runRef, cursor)`。输出节点、关系、发生时间、可见状态、证据引用、计量完整度和水位。团队轨迹按 `[runId+sequence]`，Bot 状态按 messageId 和 revision，调用按修订号。各自独立游标，不能将不同源的时间戳视为因果顺序。回执与轨迹现为分步写入，需同事务保存变化或保留待投影记录，按稳定事件键补写。重复丢弃、乱序缓冲、断档重取快照。无法补齐时标“部分历史”，不把最新状态倒填到过去。
- **历史边界。** 任务定义、交接、Bot 消息和费用变化都保留无正文的状态增量或版本快照。收件行只保存最新状态时，还需有界的 revision 历史。授权变化后重建投影并清空旧选中、缓存和导出数据。旧运行无快照则只显示可证实的时间段，游标禁止移到不可恢复的历史。

### 7.2 渲染和产品验收

首版优先复用现有卡片、Badge、Sheet、Tooltip 与时间轴样式。群岛采用固定锚点的 SVG 与可聚焦 HTML，使用明暗两套语义颜色、状态图标和文字，避免纯色传意。依赖图复杂时懒加载项目已有 `@xyflow/react` 与 `elkjs`。参考 [工作流布局](../../lib/workflow/editor/auto-layout.ts)，仅抽出必要的无编辑器依赖算法，不加载完整工作流编辑器。位置按 run、阶段和节点 ID 稳定，状态变更不重排，用户可切换“仅阻塞”和“只看交接”。不引入 3D 引擎或额外模型解释。

拟以 50 名成员、200 个任务、10,000 条历史事件测桌面，记录设备和冷热缓存。可见区域按批增量刷新，长列表虚拟化，超限合并节点并可展开。建议本地快照可交互 p95 ≤ 1.5 秒，增量显示 p95 ≤ 250 毫秒。超过时默认列表或聚合视图。移动端 320、390、736 像素测窄屏和横屏，大屏测 1,440 像素。键盘可切视图、遍历节点、打开详情与返回，支持减少动效、深色和中英文。离开页面后取消订阅，后台页面不持续绘制。

## 8. 数据、权限、兼容与恢复

### 8.1 存储与模块所有权

| 数据                        | 写入者与校验点                                                                                  | 保存与删除                                                                                                                         | 兼容方案                                                      |
| --------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 安装路由授权                | Bot Host 写，双方管理授权和当前身份均有效                                                       | 安装生命周期内保存，撤销即停止新启动。同步和导出显式剔除仅 Host 可见的授权字段                                                     | 安装记录新增可选字段，旧记录默认无路由，升级先校验授权        |
| `botPeerMessages` 新表      | Host 接受命令和持久化回执。主键 messageId，唯一请求键，按作用域与双方、时间、状态、过期时间索引 | 有效期和去重保留期分开。正文最晚到收件到期删除，保留最小终态与去重凭证到原 delivery 清理且重投窗口关闭。活跃请求保留必要引用到终态 | 本地专用，不自动进入 companion 同步、备份、全文搜索或公开报告 |
| `botEventDeliveries` 既有表 | 原队列写。新增可选 messageId 与冻结的路由引用                                                   | 沿用现有终态清理，目标请求只存引用，避免复制正文。普通 delivery 当前保留期 14 天                                                   | 旧记录走旧语义，新记录须能力协商后消费                        |
| `agentTeamRuns`、回执与轨迹 | TeamRunStore 按运行校验。快照、分配、来源元数据均版本化                                         | 按既有运行清理链级联，版本只含重建所需最小字段。操作触上限先收束                                                                   | 老记录按原路径读取，旧执行器禁止接管新策略运行                |
| `runModelAttempts` 新表     | 执行与用量层唯一写入。唯一键见第 6 节，索引 run、root、phase 和 updatedAt                       | 只存计量与不透明关联 ID，跟随原用量数据删除策略，清理时同步修正聚合完整度                                                          | 旧行保持，未能对账的历史不回填。仅能力匹配的 Host 写入        |
| 地图视图                    | 读侧按当前查看权限投影                                                                          | 默认内存缓存，清理运行、登出、撤权和切换 Host 时清空                                                                               | 不新建图数据库或第二套运行日志                                |

**实施顺序。** [schema](../../lib/db/schema.ts) 检查时为 286。两个新表若同批合入只做一次实际当前版本 +1，分批合入分别递增，不能预占固定版本。同步更新 `CURRENT_SCHEMA`、`CURRENT_SCHEMA_VERSION`、表声明、`CORE_TABLE_NAMES`、清理和治理登记。先做空表扩展和可选字段，保留 storageLayout 不匹配时的显式重置机制，不做自动历史回填。验证升级、冷启动、多标签页、跨版本只读和删除后无孤儿。旧二进制未必能打开新版 IndexedDB，回滚采用兼容新版本的关闭开关构建，禁止清库降级。

**依赖方向。** [Bot 模块](../../lib/bot/module.ts) 已依赖 squads、agent-runs、usage。保持依赖单向。Bot 侧通过已有调用边界向 Squad 传入限权材料读取器，运行地图通过中性 DTO 接收只读投影。需要反查时按 [模块规则](../development/MODULES.md) 在已有 [bot-dispatch 端口](../../types/modules/ports/bot-dispatch.ts) 所属边界评估增加独立可选读能力，由 Bot 注册实现，禁止反向静态导入和手改生成注册表。Web 使用现有静态导出，不引入 Next.js 服务端 API。

### 8.2 权限、隐私与平台

- **每次使用都受限。** 真实能力取操作主体、安装策略、目标、当前成员、每次运行 `AgentCapabilityGrantV1` 的交集。路由、成员身份、摘要、哈希和地图可见性都不能扩大原始权限。模型工具请求须绑定已注册 child。首次投递、派发前、读取材料、发布结果、重放及同步前各自复核。撤权中的执行按原停止机制处置，不将未知状态当作已停止。
- **材料是输入数据。** 本地来源文本在发送给模型或 embedding 之前必须走 `hasNoLeakingPii`，摘要、附件片段、结果回传和工具结果同样处理。敏感材料不落新日志，引用不可跳出授权范围。涉及写文件、网络、对外发送或扩大能力的操作沿用现有审批，不因队员接受交接或发送 Bot 已获批而自动放行。
- **重放和清理。** 终态去重记录保留不得短于可恢复调用窗口。建议以源运行可验证有效期与 14 天投递保留期的较短者限制请求重放，超窗要求显式新操作。过期发件箱不得重建已清理的请求。删除源运行、卸载、退出或工作区删除时先停新派发，撤销引用及镜像，保留政策允许的最小无正文审计。必要的去重信息被删除后，旧源 ID 也不得再受理。

| 环境                      | 行为                                                                                                                                                                 |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 桌面本地、无界面 Host     | 有 runner 与明确授权时执行。无界面沿用 Bot 审批中断通道，无决策通道则等待或拒绝                                                                                      |
| 独立浏览器                | 展示运行能力提示，只显示已持有的允许数据，不宣称可触发后台 Bot                                                                                                       |
| 远端桌面、配对移动端、TUI | 经已有 Host 写通道认证与转发。首版不直接同步新表。未实现投影传输时显示“此设备无协作明细”，不能显示 0 条。后续仅下发裁剪 DTO 与游标                                   |
| 插件与外部成员            | 先检查 SDK 和工具支持。[A2A 适配器](../../packages/agent-a2a/src/manifest.ts) 不支持原生 MCP 与实时 steer 的场景用产物交接，不伪造在线回执。能力缺失时不开放自主执行 |
| 新老客户端混用            | 握手分别通告定向投递、自治、用量和投影版本。旧端只保留原控制与读取。新字段可能被旧写者覆盖时禁止旧写者接手，未验证兼容前不得开放混合写                               |

### 8.3 异常分支与可恢复反馈

| 分支  | 触发点                                 | Host 与用户反馈                            | 恢复与验收                                 |
| ----- | -------------------------------------- | ------------------------------------------ | ------------------------------------------ |
| BR-01 | HP-01.1 安装越界、撤权、旧 Host        | 统一拒绝或显示能力不可用，无广播           | 重新授权或升级，SC-1、SC-5                 |
| BR-02 | HP-01.2 重复、异参或深度触顶           | 返回原状态、键冲突或循环拦截，不重复扣次数 | 仅显式新意图可另发，SC-1                   |
| BR-03 | HP-01.2 入队前后断电、插件未就绪       | 显示等待，按意图键对账，到期停止启动       | 恢复发件箱，同一 delivery，SC-1            |
| BR-04 | HP-01.3 双重认领、旧计划、邀请超时     | 显示最新所有者或恢复原预留                 | 重读版本后再选，SC-2                       |
| BR-05 | HP-01.3 已获批但看板未写、末波加任务   | 按快照恢复，版本冲突不得提前结束           | 只执行新增工作一次，SC-2                   |
| BR-06 | HP-01.4 无活跃目标、拒绝接手、停止不明 | 保留未送达提示或原持有人，执行不明等待人工 | 不自动换人重跑，SC-2                       |
| BR-07 | HP-01.5 取证过期、PII、未发布          | 标为缺材料，不展示受限内容                 | 重授权、重做或取消，SC-3、SC-5             |
| BR-08 | HP-01.5 额度不足、用量迟到             | 停止新增派发，显示实测下界和未确认扣留     | 唯一冲正或人工调整，SC-3                   |
| BR-09 | HP-01.6 回执先到、轨迹乱序、历史缺失   | 去重，重取快照，降级显示不完整             | 核对原回执与屏幕一致，SC-4                 |
| BR-10 | 任一步暂停、关开关、切换 Host          | 禁止取得新执行权，保留已执行证据           | 原 Host 收尾，新 Host 未获权不得接单，SC-5 |

## 9. 从失败用例到可观察的上线条件

### 9.1 行为验证矩阵

以下是**实施时必须新增或扩展的测试**。先在当前实现复现差异，再改实现和重跑。测试名称表达目标，不表示已存在。

| 标准与义务 | 给定与动作                                                                            | 断言与持久证据                                                                                            | 优先落点                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| SC-1 / V4  | A 定向发送，B 两个匹配触发器，C 也订阅。同键并发发送 10 次，队列写后断电              | 仅 B 指定触发器 1 条记录，重复返回同 messageId，C 为 0。B 的 Squad 可读精确材料，撤权后拒读，普通重放被拒 | `lib/bot/events/dispatch.test.ts`、`lib/db/bot-event-deliveries.test.ts`、拟增 `peer.test.ts`                             |
| SC-1 / V4  | 单独发通知、回复、重复终态，构造空目标及 A → B → A                                    | 非执行消息 0 次模型调用，无默认广播，无重复启动或坏账                                                     | `lib/bot/events/provenance.test.ts`、`tests/e2e/bots/control-plane.spec.ts`                                               |
| SC-2 / V5  | 2 个并发槽、3 个独立就绪项，甲乙活跃时争抢第 3 项，再确认转让                         | 只有获确认者启动一次。过期邀请不吞槽位或任务。原调度身份不二次抢占                                        | `lib/squads/workflow-nodes/index.test.ts`、`lib/squads/collaboration-tools.test.ts`                                       |
| SC-2 / V5  | 最后一波批准新任务、开启进度记录、提交后看板前断电、旧 epoch 迟到                     | 新图恢复且只执行新增工作。无证明不重跑。旧执行者不能打开工作区或写回                                      | `team-wave-runner.test.ts`、`durable-dispatch.test.ts`、`recover-squad-runs.test.ts`、`lib/db/agent-team-runtime.test.ts` |
| SC-3 / V6  | 同一 child 两次模型调用，一次重试，Gateway 与 Fusion 各上报，累计快照重复             | 三笔真实尝试，按 callId 对账不重不漏。缺用量显示下界，保守扣留只冲正一次                                  | `lib/db/session-usage.test.ts`、`lib/execution/run-budget-rail.test.ts`、新调用明细同位测试                               |
| SC-3 / V7  | 相同任务分配到四组，长报告、大扇出、单读者全文、撤权、无工具、工具失败                | 验收质量、延迟、成本和覆盖同时达到第 6.4 节门槛，失败案例可定位                                           | 隔离文本评测与隔离 Host 集成，保留冻结输入、环境、调用和验收记录                                                          |
| SC-4 / V8  | 同一 Squad 连续两次运行，含 queued、applied、拒绝、操作者改令和无目标消息，刷新并回放 | 历史不串、状态分列、缺端点不画线。切视图和拖动不增加调用。网络乱序和低动效可用                            | `run-coordination-tab.test.tsx`、`run-report-tab.test.tsx`、拟增 `run-collaboration-map.test.tsx` 及真实浏览器            |
| SC-5 / V9  | 旧客户端、新 Host、无常驻浏览器、配对离线、撤权、清理、升级和回滚演练                 | 写入回到权威 Host，未知能力失败关闭，无正文同步和孤儿行，原有工作仍可收尾                                 | 现有控制台、移动 E2E 和真实桌面、无界面 Host 联测                                                                         |

落地时按 [WORKFLOW](../development/WORKFLOW.md) 和 [测试约定](../development/TESTING.md) 在根目录执行。变更源码需同位测试。执行命令与测试产物在对应 PR 中记录，不以计划本文替代实际结果。

```sh
pnpm test -- lib/bot/events/dispatch.test.ts lib/db/bot-event-deliveries.test.ts
pnpm test -- lib/squads/collaboration-tools.test.ts lib/squads/team-wave-runner.test.ts lib/squads/workflow-nodes/index.test.ts
pnpm test -- lib/squads/durable/durable-dispatch.test.ts lib/squads/durable/recover-squad-runs.test.ts
pnpm test -- lib/db/session-usage.test.ts lib/execution/run-budget-rail.test.ts
pnpm test -- components/agent-runs/run-coordination-tab.test.tsx components/agent-runs/run-report-tab.test.tsx
pnpm test:e2e tests/e2e/bots/control-plane.spec.ts tests/e2e/agent-runs/squad-run-controls.spec.ts tests/e2e/mobile/squad-remote-start.spec.ts
pnpm audit:modules
pnpm audit:colocated-tests
pnpm audit:data-governance
pnpm i18n:build:check
pnpm lint:i18n
pnpm typecheck
pnpm lint
pnpm build
```

变更数据库时先 `pnpm db:governance:write` 并审查登记。UI 文案同步 `i18n/messages/{en,zh-CN}/agentRuns.json` 和相应 Bot 命名空间，运行 `pnpm i18n:build`。用户可见功能按实现 PR 添加 changeset。若增加 Host 协议或 Rust 命令，补对应序列化、授权、注册、真实设备与旧版本互通测试。未经验证的端只显示已有能力。

### 9.2 观测和故障处置

建议阈值先用基线校准。按环境、平台、模式、阶段、结果码分组。指标标签不得包含 runId、安装名、任务名、正文或路径。仅授权本地追踪可用不透明 ID 关联具体记录。

| 风险与信号                                  | 建议触发条件                                                                     | 负责人动作                                                              |
| ------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 越权、重复启动、过期 epoch 写回，低频高影响 | 任意确认 1 次                                                                    | Host 负责人立即停相应写入和新派发，冻结最小审计，核对授权、意图和 child |
| 投递堵塞或恢复失效                          | 在线可运行目标最老 queued 超过 5 分钟，排除审批等待                              | Bot 负责人检查运行可达性、触发器和租约，按原请求对账，不做人工批量重放  |
| 自治饥饿或邀请悬挂                          | 连续两个预留周期没有进度且有可用执行槽                                           | Squad 负责人检查过期和依赖，收回未消费预留并切回默认分配                |
| 计量缺失、超支、重复结算                    | 严格模式缺预留仍启动，或同一 hold 被冲正两次，任一即停。灰度完整计量率目标 ≥ 99% | 用量负责人停止自动扩量，核对调用明细。缺失部分标未知并隔离报告          |
| 地图误导或变慢                              | 串运行 1 次即停。达到第 7 节目标两倍持续 10 分钟                                 | 客户端负责人关闭图层，保留原始时间线和列表，排查投影水位及订阅          |
| 协作成本高于收益                            | 不满足第 6.4 节任一验收条件                                                      | 评测负责人保留对照组，按阶段排查路由、取回和失败成本，禁止宣称收益      |

## 10. 实施计划、依赖与回滚

**建议排期**　以下为评审用相对工作量估计。假设执行与数据、Bot 与 Squad、客户端三条线可并行，有测试支持和可用的隔离 Host。以一个可独立验收的变更包计 2–5 个工程日，跨层包拆为两个或三个变更。WP2 和 WP3 在同一窗口并行，需 Bot 和 Squad 各有独立维护者。若同一人承担则顺序执行并顺延 M2、M3。评审完成后按人员、节假日和实测评测成本重排，日期不代表承诺。

```text
WP0 身份与失败用例 ──> WP1 计量和回执 ──┬──> WP2 消息 ────────┐
                                         ├──> WP3 自治 ────────┤
                                         ├──> WP4 预算与取证 ──┼──> WP6 验收与灰度
                                         └──> WP5 地图骨架 ────┘
                                       WP2、WP3、WP4 ──> WP5 完整投影
```

**图 5**　首批上线能核对事实的运行详情。通信、自治与上下文优化可以独立关闭，完整地图最后接入各条真实事件。

| 包与建议窗口                       | 唯一牵头角色   | 依赖与交付边界                                                                                        | 独立验收及回退                                                                 |
| ---------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| WP0 · 2026-12-28 至 2026-12-30     | 执行架构负责人 | 固定 ID 对照、能力矩阵、现有 UI 测试偏差和 BR 失败用例。冻结实验数据及预计预算                        | 测试负责人确认预期失败，未改现网                                               |
| WP1 · 2026-12-31 至 2027-01-08，M1 | 用量负责人     | WP0。修回执分类和 run 范围，补 Bot 启动关系、消息来源、调用明细、影子对账，完成初次数据升级           | 另一位执行维护者逐笔核对 V6 及 V8 的历史隔离。异常关新读侧与采集，保留兼容字段 |
| WP2 · 2027-01-11 至 2027-01-22     | Bot 负责人     | WP1。先做新表和通知，再做单个接收器、手动请求、材料读取、终态回执和自动路由。SDK 发布另开后续变更     | 隐私负责人验 V4 与撤权。关自动、再关可执行请求，保留收件查询                   |
| WP3 · 2027-01-11 至 2027-01-22     | Squad 负责人   | WP1。先原子分配与 dispatchId，再接波次、真实交接、审批和恢复。依赖 WP4 的严格预算验证后才开放无人值守 | 执行维护者做 V5 双写竞争、故障注入和恢复。关新认领，已接单由原 Host 收尾       |
| WP4 · 2027-01-11 至 2027-01-22     | 执行预算负责人 | WP1。子额度、结算修订、按需取证与自动分流分开交付。先观察后阻断                                       | 评测负责人核对 V6、V7。摘要回到授权全文，严格预算失效时禁止新的无人值守派发    |
| WP5 · 2027-01-11 至 2027-01-29，M2 | 客户端负责人   | WP1 先做同源列表、时间线和地图，WP2–4 后补定向边、交接和用量，完成移动降级                            | 可访问性与测试负责人验 V8。关图回到列表，不停运行                              |
| WP6 · 2027-02-01 至 2027-02-05，M3 | 发布负责人     | WP2–5。执行四组实验、版本矩阵、断电重启、删除、回滚演练和小范围试用                                   | 独立测试负责人汇总 V4–V9。任何硬门槛失败维持默认关闭，样本不足延长观察         |

**灰度建议。** 开关由权威 Host 控制并按运行冻结版本，初始全部关闭。顺序为 `collabReadModel`、`botPeerNotice`、`botPeerRequest`、`peerAssignment`、`briefEvidence` 和 `collabMap`。自动执行独立许可，要求严格预算有效。先内部测试工作区，再自愿试用，之后按获准工作区 5% 和 25% 分组。每档至少观察 48 小时且满足约定样本量，不因日历到点自动扩量。达到 M3 仅说明可开始灰度。全量默认值需另行批准。

**停机顺序。** 紧急开关覆盖冻结策略并拒绝新认领和启动。先停自动路由和新请求，再停止消费未开工预留，标记撤回并返还未使用配额。逐个核对已启动 child、租约和账本，已产生外部效果的运行只允许原 Host 安全收尾或经原控制面停止，不重新扔给旧调度器。终态查询、清理和对账保持可用。最后关闭有问题的投影，保留旧视图和新 schema 读取能力。恢复前重放故障用例，确认未决请求、孤儿预留和不明状态已被明确处理。

## 11. 决策与评审记录

| 决策                | 选项与建议                                                                               | 状态和影响                                                              |
| ------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Q1 去中心化边界     | 固定 Lead、队员自治加单 Host、多 Host 竞写                                               | **用户已确定第二项**。Host 具备仲裁和记账权，队员具备认领、协商、交接权 |
| Q2 Bot 范围与自动化 | 同工作区双向确认授权，或扩大到账户与跨空间。建议先做同工作区单向路由，双方确认，默认通知 | 待产品与隐私评审。首版无接收触发器时只提供通知                          |
| Q3 成本验收         | 只看总量，或按通过任务归一并约束验收率和延迟。建议第 6.4 节的配对实验                    | 待评测负责人确认样本量和模型预算。20% 是目标，尚未证明                  |
| Q4 地图默认入口     | 独立虚拟办公室，或复用协同页并保留列表。建议后者，首版只读                               | 待设计评审。群岛用于总览，定位问题时切依赖和时间线                      |
| Q5 跨端与 SDK       | 同步原始表，或先做裁剪投影与能力握手。建议后者                                           | 待平台评审。首版不支持的客户端明确显示缺失，SDK 独立发版                |

| 评审者                                     | 日期       | 结论                                                                                           |
| ------------------------------------------ | ---------- | ---------------------------------------------------------------------------------------------- |
| 需求方                                     | 2026-12-23 | 已选 Q1，未对其他方案细节或上线作承诺                                                          |
| Codex 与三个只读专项复核                   | 2026-12-23 | 已修订运行可达性、重放与材料传递、波内认领、child 关联、根预算建立时机和调用级去重。仅设计复核 |
| Bot、Squad、用量、客户端、隐私、发布维护者 | 待安排     | 技术和发布批准均待完成                                                                         |

### 评审后首批动作

- [ ] 执行架构负责人在 2026-12-28 前确认版本化身份与写入所有者，划定 WP0 失败样例。
- [ ] Bot 负责人在 2026-12-29 前确定首个可控接收器，并确认 Q2 授权与撤权矩阵。
- [ ] 评测负责人在 2026-12-30 前提交四组任务清单、费用上限及 Q3 统计方案。
- [ ] 客户端负责人在 2026-12-30 前用同一份事件核对三视图、列表与旧运行降级。
- [ ] 平台负责人在 2027-01-08 前确认 Q5 能力协商、版本窗口与保留策略。

## Sources · 依据与可追溯性

- **代码与决策**　以第 2 节的模块矩阵及第 4–8 节的实现链接为准。[ADR 0174](../content/docs/en/adr/0174-the-bot-control-plane.md) 界定 Bot 控制面，[ADR 0252](../content/docs/en/adr/0252-a-room-talks-a-squad-works-a-delegation-promises.md) 界定协作职责，[ADR 0232](../content/docs/en/adr/0232-a-long-run-shows-an-estimate-never-a-budget.md) 界定运行预估。
- **外部设计**　2026-12-23 查阅的项目文档和源码逐项链接在第 3.1 节。采用的是设计思路，未把项目宣传指标视作 Cognia 性能依据。
- **测量与验证**　[隔离文本报告](../reports/2026-10-25-team-squad-live-evaluation.md) 与[研究集报告](../reports/2026-10-25-multiagentbench-research-100.md) 的适用范围见第 6 节。[验证账本](../evidence/2026-12-23-bot-collaboration.md) 区分本轮已核实项、当前失败项和实施后才可验证的目标。
