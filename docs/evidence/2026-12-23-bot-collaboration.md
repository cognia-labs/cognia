# Evidence ledger: Cognia Bot 协作技术方案

- Status: building
- Lane: standard
- Created: 2026-12-23
- Updated: 2026-12-24
- Related: [技术方案](../plans/2026-12-23-bot-collaboration.md)

## Original request

> 结合目前 Cognia 的代码和这些开源项目的设计，给我出一份完整的技术方案，涵盖 Bot 互相通信、去中心化协作、Token 效率优化和协作地图，尽量复用现有的能力，明确哪些需要改造、哪些需要新增，以及具体的实施计划

> 2026-12-24 追加：完整实现通信、自治协作、Token 优化和协作地图，按依赖顺序实施、验证并给出最终报告。逐条约定见方案“确认的约定”一节。

## Knowledge

| ID  | Statement                                                                                                                                                   | State        | Basis                                                                                                                                                | Depends on |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| G1  | 交付可评审、可拆分实施并可验收的技术方案                                                                                                                    | Agreed       | 用户原始要求，2026-12-23                                                                                                                             | -          |
| C1  | 队员自主认领、协商和交接，Host 统一仲裁与记账                                                                                                               | Verified     | 用户明确选择，2026-12-23                                                                                                                             | -          |
| O1  | Bot 现有安装过滤、触发器路由、出处保护和事务去重。静默通知不能直接复用执行队列                                                                              | Verified     | [分发](../../lib/bot/events/dispatch.ts)、[执行器](../../lib/bot/runtime/delivery-runner.ts)、[发布](../../lib/bot/runtime/run-publication.ts) 与 V1 | -          |
| O2  | 成员和调度器均可尝试领取任务。实际竞争是否导致失败还需要专门用例                                                                                            | Observed     | [工具](../../lib/squads/collaboration-tools.ts)、[调度节点](../../lib/squads/workflow-nodes/index.ts)                                                | -          |
| O3  | 现有波次会合成全部就绪任务。新增图的持久化与最后一波消费需一起调整                                                                                          | Observed     | [波次](../../lib/squads/team-wave-runner.ts)、[事务范围](../../lib/db/agent-team-runtime.ts)                                                         | O2         |
| O4  | 已有实测表明两个特定样本并行组主求解 Token 约为单 Agent 的 2.92 和 4.23 倍。无法证明当前生产效率                                                            | Verified     | [隔离文本](../reports/2026-10-25-team-squad-live-evaluation.md)、[闭卷研究](../reports/2026-10-25-multiagentbench-research-100.md)                   | -          |
| O5  | applied 在当前 UI 进入过期或拒绝计数。旧报告按团队保留最新结果                                                                                              | Verified     | [协调页](../../components/agent-runs/run-coordination-tab.tsx)、[报告页](../../components/agent-runs/run-report-tab.tsx) 与 V2                       | -          |
| O6  | 一个 child 并不等于一次模型尝试。无确认停止的余额在既有实现中转入 spent                                                                                     | Observed     | [用量](../../lib/db/session-usage.ts)、[账本](../../lib/execution/run-ledger.ts)                                                                     | -          |
| O7  | 独立浏览器没有后台 Bot runner。Squad 当前启动目标不会自动携带请求材料                                                                                       | Verified     | [可达性](../../lib/bot/console/runtime-reach.ts)、[Squad 执行器](../../lib/bot/runtime/executors/squad.ts)                                           | -          |
| H1  | 多读者场景按需取证可在质量约束下减少每个验收任务的总 Token                                                                                                  | Hypothesized | V2 只涉及提示词估算，V7 待实测                                                                                                                       | O4,O6      |
| H2  | 有界预留与独立派发可以防止双重启动，同时避免为协商唤醒空闲模型                                                                                              | Hypothesized | 方案第 5 节与 V5                                                                                                                                     | O2,O3,C1   |
| Q1  | 采用哪种去中心化边界                                                                                                                                        | Answered     | 用户选择单 Host 仲裁                                                                                                                                 | C1         |
| Q2  | 首版授权范围、样本规模与平台范围是否批准                                                                                                                    | Answered     | 需求方 2026-12-24 逐条确认，见方案“确认的约定”                                                                                                       | G1         |
| O8  | 成员先用 `task_claim` 领取会让任务失败：认领把任务置为 in_progress，调度器再以 `scheduler:*` 领取得到 already_active 并抛出不可重试错误。设置界面没有该开关 | Verified     | 2026-12-24 读 `lib/squads/workflow-nodes/index.ts` 与 `stores/squads/agent-team-store/slices/actions.slice.ts`                                       | O2         |
| O9  | 队员消息只在内存，最多 500 条。任务归属和状态变化没有按运行保存。`executionReport` 没有生产写入者，“报告”页恒为空                                           | Verified     | 2026-12-24 读 `partializeAgentTeamState`、`dexie-bridge.ts`、store 类型注释                                                                          | O5         |
| O10 | 委托若作为发起方的子运行会继承其身份和权限，所以请求必须是独立的根委托                                                                                      | Verified     | 2026-12-24 读 `createExecutionRun`，决定见 ADR-0278                                                                                                  |

## Problem frame

交付边界是 G1，架构已按 C1 收敛。方案要能说明收件、启动、付款与地图事件分别如何验证。生产收益、上线批准和客户端功能交付仍待实施。本轮只写提案和证据，不改变产品行为。取证基于 `dev` 的工作区，2026-12-23 起始 HEAD 为 `224e0e7b78`，有并行未提交内容。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                        |
| ------------ | ------ | -------------------------------------------------- |
| scale        | medium | 四个专题，一份设计和一份证据，无产品改动           |
| technical    | high   | 持久化仲裁、恢复和跨层结算需要真实执行证明         |
| coupling     | high   | Bot、Squad、执行、计量与客户端的 ID 和权限边界不同 |
| requirement  | low    | 用户明确选择权威 Host，其他默认值作为建议列出      |
| verification | high   | 文档可以检查，实际收益需配对样本和真实 Host        |
| risk         | medium | 本次无运行副作用，错误设计会导致后续越权或双重成本 |

## Risks

| ID  | Risk (impact)                                      | Severity | Source | Claim                                        | Refuted by                             |
| --- | -------------------------------------------------- | -------- | ------ | -------------------------------------------- | -------------------------------------- |
| R1  | 定向发送退化成群发、重启重复执行、撤权后仍取到材料 | high     | O1、O7 | 命中单一接收者，通知不启动，读取受控         | 其他触发器执行或无权读取得到正文       |
| R2  | 认领与派发相冲突、新图丢失、双写                   | high     | O2、O3 | 一个有效所有者，一次调度消费，恢复按已批准图 | 两个有效 child 同时写、末波任务丢失    |
| R3  | 费用重复计算、预算不实或牺牲质量                   | high     | O4、O6 | 独立调用归因，按通过任务验证                 | 账本不平、缺数当零、未达质量门槛       |
| R4  | 历史串线、误报拒绝、回放触发真实执行               | high     | O5     | 只读视图按本次运行还原事实                   | applied 误分、跨运行误连或新增模型调用 |
| R5  | 设计不可追溯或把拟议功能当作完成                   | medium   | G1     | 现状、建议与缺口分列，有可验证路径           | 断链、缺验收或报告未执行的收益         |
| R6  | 旧客户端误写和跨端越权                             | high     | O7     | 仅权威 Host 写入，旧端明确降级               | 旧端执行新指令、镜像绕过授权或无法回滚 |

## Verification obligations

| ID  | Risk     | Method                                         | Independence | Evidence                                                                                                                                                                                                   | Coverage                                                                                                                                                           | Status  |
| --- | -------- | ---------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| V1  | R1,R2,R3 | 对现有调用路径读源码并跑 8 组 Jest             | tool         | 8/8 suites，283/283 tests，见下方命令与 `baseline.log`                                                                                                                                                     | 旧行为基线，未覆盖新接口                                                                                                                                           | passed  |
| V2  | R3,R4    | 用现有模板和静态渲染独立复现现状               | tool         | `receipts.log` 复现 applied 误分，`token-probe.json` 三读者 4,323 与 432                                                                                                                                   | 探针复现成功。产品偏差仍在，无真实模型与交互证明                                                                                                                   | passed  |
| V3  | R5       | 三项代码专项复核与方案交叉检查                 | subagent     | 已吸收运行可达性、重放、材料、波内窗口、派发映射、预算池建立和真实模型尝试等修改                                                                                                                           | 仅设计复核，无维护者上线批准                                                                                                                                       | passed  |
| V4  | R1       | SC-1 定向和崩溃恢复                            | real-env     | 方案 9.1 的多触发器、同键并发、普通重放和撤权测试                                                                                                                                                          | 新方案未实施                                                                                                                                                       | planned |
| V5  | R2       | SC-2 争抢、交接、末波与恢复                    | real-env     | 方案 5.2、9.1 的两槽三项及新旧 epoch 用例                                                                                                                                                                  | 新方案未实施                                                                                                                                                       | planned |
| V6  | R3       | SC-3 真实调用对账、额度与迟到冲正              | real-env     | 方案 6.2、9.1 的三次调用与重复上报用例                                                                                                                                                                     | 新方案未实施                                                                                                                                                       | planned |
| V7  | R3       | SC-3 四组配对评测                              | real-env     | 方案 6.4 的质量、延迟、完整度与开销闸门                                                                                                                                                                    | 未进行真实模型评测                                                                                                                                                 | planned |
| V8  | R4       | SC-4 多运行、回执、回放和性能                  | real-env     | 方案 7、9.1 的历史隔离和屏幕矩阵                                                                                                                                                                           | 概念演示不能代替产品验证                                                                                                                                           | planned |
| V9  | R1,R6    | SC-5 撤权、升级与旧端回退                      | real-env     | 方案 8–10 的 Host 矩阵与停机演练                                                                                                                                                                           | 无真实版本混跑、设备或迁移验证                                                                                                                                     | planned |
| V10 | R4,R5    | 运行详情与 Room 基线测试                       | tool         | `ui-baseline.log` 共 4 组，3 组通过，133/134 tests 通过。Squad 预估测试读取不存在的 queries                                                                                                                | 既有测试契约偏差，不改原断言                                                                                                                                       | failed  |
| V11 | R5       | 文档构建和类型检查                             | tool         | `pnpm docs:build` 与 `pnpm --filter docs typecheck` 均返回 0                                                                                                                                               | 站点构建正常，内部计划不进入站点，另做文件检查                                                                                                                     | passed  |
| V12 | R4       | 运行记录、回执计数与 Bot 启动的小队归属        | tool         | 提交 `1f861b7738`，co-located Jest                                                                                                                                                                         | 计划、任务变化和成员消息写入运行事件，applied 单独计数。真实运行尚未核对                                                                                           | passed  |
| V13 | R1       | 定向消息的数据库级集成测试                     | tool         | `lib/bot/peer/*.test.ts`、`lib/db/peer-messages.test.ts`、`lib/execution/run-ledger.test.ts`，2026-12-24                                                                                                   | 双方授权、单一收件人、同键去重、审批、自动限额、过期、取消、重启续跑、预算借还、回环与深度、脱敏。用真实数据库和真实执行账本，模型调用为替身                       | passed  |
| V14 | R4       | 协作地图的投影、四种视图和答复区               | tool         | `lib/execution/atlas`、`components/agent-runs`、`hooks/agent-runs` 的 co-located Jest，2026-12-24                                                                                                          | 计划、尝试、消息和结果按记录还原，未上报的数量标为“至少”。运行记录为测试数据，尚未核对真实运行                                                                     | passed  |
| V15 | R4,R6    | 浏览器核对运行页、地图、答复区与协作连接卡片   | tool         | Playwright，1440、736、390、320 宽，中英文，明暗主题，全屏，减少动态效果，2026-12-24                                                                                                                       | 无页面横向溢出、无控制台错误，减少动态效果时没有动画在运行。运行记录按真实写入函数生成，未覆盖真机和真实模型                                                       | passed  |
| V16 | R2       | 认领、交接、计划变更的规则与生命周期测试       | tool         | `lib/squads/autonomy`、`lib/squads/agent-team-runtime.test.ts`、`lib/squads/workflow-nodes`、`lib/workflow/runtime/step-executor.test.ts`，2026-12-24                                                      | 同一时刻争抢只有一个认领成功、交接需对方确认、旧版本计划被拒绝、越界变更等待用户、到顶不再派发、未开始的认领在中断后保留。模型调用为替身，未断电                   | passed  |
| V17 | R2,R6    | 浏览器核对计划变更审批、交给指定成员和设置页   | tool         | Playwright，1440 与 390 宽，中英文，明暗主题，2026-12-24                                                                                                                                                   | 改派后看板即时变化，已开始的任务拒绝改派，自主模式缺少上限时有提示。小队记录为测试数据                                                                             | passed  |
| V18 | R3       | 逐次用量、上限和按需取材料的规则与生命周期测试 | tool         | `lib/usage`、`lib/squads/{teammate,durable,run-record,memory,gates,workflow-nodes}`、`lib/squads/agent-team-runtime.test.ts`、`lib/ai/agent/execution/model-call-frame.test.ts`、`lib/gateway`，2026-12-24 | 同一次调用重复上报只记一行，失败和停止的轮次保留用量，负责人的轮次计入上限，差额单独标出，无人值守到顶后进行中的轮次做完且不再派发。模型为替身，尚未与真实账单核对 | passed  |
| V19 | R3,R4    | 浏览器核对用量明细                             | tool         | Playwright，1440 与 390 宽，中英文，明暗主题，2026-12-24                                                                                                                                                   | 发现并修正手机上明细打开在屏幕之外的问题。用量记录为测试数据                                                                                                       | passed  |

### 本轮可复核步骤

两个内部 Markdown 文件另经 Prettier、账本规则和 Markdown 解析检查。逐条解析相对链接并确认目标文件存在，对行号链接检查文件范围，核查 SC-1 至 SC-5、BR-01 至 BR-10、WP0 至 WP6 齐全。文档目录未发布。

本地命令输出位于 `.cache/bot-collaboration-20261223/`。缓存不是交付依赖。V1 和 V10 使用仓库 Jest，按路径运行，不读测试缓存。

```sh
pnpm exec jest --no-cache --runInBand --runTestsByPath lib/bot/events/dispatch.test.ts lib/bot/events/provenance.test.ts lib/chat/session-peer-messaging.test.ts lib/squads/collaboration-tools.test.ts lib/squads/team-wave-runner.test.ts lib/squads/workflow-nodes/index.test.ts lib/db/session-usage.test.ts lib/execution/run-budget-rail.test.ts
pnpm exec jest --no-cache --runInBand --runTestsByPath components/agent-runs/run-coordination-tab.test.tsx components/agent-runs/run-report-tab.test.tsx components/squads/squad-detail-view.test.tsx lib/chat/room/runner.test.ts
```

- V2 回执探针使用当前中文资源与 `RunCoordinationTab`，固定 `kind=team, sourceId=demo`，将查询结果隔离成单条回执后静态渲染。`delivered` 为“已送达 1”，`queued` 为“排队中 1”，`applied` 和 `rejected` 都得到“已送达 0 已过期／拒绝 1”。测试替换了查询和无关面板，不能证明真实传输。
- V2 Token 探针以 `TEAMMATE_TASK_PROMPT`、`TEAMMATE_UPSTREAM_RESULTS_PROMPT` 及 `estimateFallbackTokens` 估算。构造 80 条集成测试记录，每 10 条有一条 503，摘要列出 8 个失败模块和证据模板。无依赖 75、全文 1,441、摘要 144，单独全文材料 1,343。三读者加一次原文为 432 + 1,343，未含模型和工具成本。另向默认预算保护器累计输入 820、180、100，默认额度 0 无通知，额度 1,000 有 warn 与 critical。重跑估算结果与前次输出一致。
- V10 失败原文 `TypeError: Cannot read properties of undefined (reading '0')`。[测试第 173 行](../../components/squads/squad-detail-view.test.tsx#L173) 访问 `queries[0]`，[实际调用](../../components/squads/squad-masthead.tsx#L165) 和 [Props](../../components/usage/run-estimate-hint.tsx#L22) 使用 `query`。本轮未改产品或测试。

## Decisions

| ID  | Date       | Decision                                                                      | Action     | Based on  | Reversal trigger                               |
| --- | ---------- | ----------------------------------------------------------------------------- | ---------- | --------- | ---------------------------------------------- |
| D1  | 2026-12-23 | 按单 Host 仲裁设计，成员认领通过预留进入派发                                  | spike      | C1,O2,O3  | 用户变更跨 Host 范围，或无法在派发前核实所有权 |
| D2  | 2026-12-23 | 静默收件与执行投递分离，扩展已有触发器和队列                                  | harden     | O1,O7     | 既有队列提供经验证的不启动收件能力             |
| D3  | 2026-12-23 | 先归因再做按需取证与受控实验                                                  | experiment | O4,O6     | 配对质量或成本未达门槛                         |
| D4  | 2026-12-23 | 地图只展示有证据的当前运行，先修分类                                          | diagnose   | O5        | 旧数据缺少来源时只展示有根据的局部状态         |
| D5  | 2026-12-24 | 按需求方确认的约定实施，先做不与模型路由改造重叠的部分                        | implement  | Q2,O8,O9  | 需求方调整范围                                 |
| D6  | 2026-12-24 | 请求是独立的根委托，启动时最多借走发起方剩余预算的一半，结束后退回            | implement  | O10       | 真实运行显示半数上限让合理的请求无法完成       |
| D7  | 2026-12-24 | 认领只决定由谁做，开工仍由调度器的原子步骤决定，不另建预留表                  | implement  | O2,O3,V16 | 出现跨 Host 调度，单进程看板不再是唯一写入点   |
| D8  | 2026-12-24 | 明细只解释 Token 去向，费用仍按轮记一次；不预留审核份额，也不按子任务拆分额度 | implement  | O4,V18    | 对比测试显示审核常因到顶而无法完成             |

## Residual risks

| ID  | Residual                         | From     | Why still open                             | Next action                              | Status |
| --- | -------------------------------- | -------- | ------------------------------------------ | ---------------------------------------- | ------ |
| X1  | 定向请求和跨端安全未获实施验证   | V4,V9    | 集成测试已通过，未用真实模型和配对设备走通 | WP2、WP6 真实 Host 和权限测试            | open   |
| X2  | 认领与恢复未做断电和真实模型验证 | H2,V16   | 规则与生命周期测试已通过，模型为替身       | 对比测试前先跑一次真实自主小队并中途重启 | open   |
| X3  | 缺真实生产开销、对账及节省证明   | H1,V6,V7 | 模板估算覆盖有限                           | 用真实模型逐笔对账并完成配对实验         | open   |
| X4  | 地图未用真实模型的运行核对       | V8       | 地图已接运行记录，验证用的是生成的记录     | 对比测试时用真实运行逐项核对             | open   |
| X5  | 原 Squad 预估测试契约不一致      | V10      | 现存失败超出本次文档改动                   | WP0 对齐测试与 Props 后重跑              | open   |

## Outcome

| ID  | Signal                                       | How / when measured              | Result                    | Status  |
| --- | -------------------------------------------- | -------------------------------- | ------------------------- | ------- |
| M1  | 用户所需四项设计、能力取舍和实施顺序均可查阅 | 2026-12-23 核对方案第 1 至 11 节 | 已形成评审稿，用户确认 Q1 | met     |
| M2  | 实际减少开销并提高可解释性                   | 实施后按 SC-1 至 SC-5 验证       | 尚无真实运行结果          | pending |
