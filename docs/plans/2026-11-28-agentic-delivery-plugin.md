# Agentic Delivery 插件：先修安全断点，桌面跑通，再上常驻 Host

> 取代 [2026-11-10 Agentic Delivery 插件实施计划](2026-11-10-agentic-delivery-plugin.md)。旧文件只保留作 39 项问题的来源和映射对照；其中的 Host 交接协议、六步迁移、角色表与 DDL、核心自定义状态注册表、released 画像、回告闭环和对抗式安全模型不再执行。

日期：2026-11-28（Asia/Shanghai）。状态：**Draft，评审完成，[ADR-0264](../content/docs/en/adr/0264-a-delivery-plugin-drives-the-stages-and-the-host-keeps-acceptance.md) 已起草，未开始实施**。源码基线：`5390dac652`（共享工作区，含其他会话未提交的改动）。证据：[联动审计台账](../evidence/2026-11-09-issue-project-workbench-linkage-audit.md)、[参考核对](../research/2026-11-09-agentic-engineering-reference-check.md)。

## 摘要

把「Issue → 澄清 → 计划审批 → Agent 执行 → 确定性验证 → PR → 人工验收并合并」做成一个可选的第一方插件，用它证明公共 SDK 足以让第三方写出同类应用。插件负责阶段表、阶段推进、交付记录和界面；执行、持久等待、人工决定、修订绑定的验证和 PR 发布留在现有核心 owner，只补通用能力，不新建任务系统、审批表或调度器。

阶段由插件的 Bot handler 推进，长期所有者是一个 delegation 根；验证绑定 AgentChangeset head；PR 由 changeset 的发布操作经共用的 `openPullRequestOnce` 创建。Issue 的六列不变，交付阶段是插件自己的维度，核心只加一条守卫：自动化写入方没有验收回执，不能把受交付管理的 Issue 移到 `done`。

现有链路上的 13 项安全缺陷不等本计划，已另开会话立即修复。首版按五个纵向切片推进：桌面本地跑通编码链路，搬到常驻 Host，加 IM 受理和非代码 Artifact 模板，加 CI／评审返工循环，最后做插件生命周期的排空与归档。

## 1. 为什么重写

### 1.1 前提

| 前提     | 内容                               | 对旧计划的影响                                                         |
| -------- | ---------------------------------- | ---------------------------------------------------------------------- |
| 实施主体 | 一人调度 agent 会话                | 删角色表和 DDL；工作项按「一个会话能独立提交」切                       |
| 用户     | 单人加本人的配对设备               | 删评审者角色、多评审者仲裁和成员分区；「跨端竞争」只指同一人的多台设备 |
| 数据     | 开发期，本地数据可重置，不做兼容   | 删回填、影子比较、旧客户端兼容窗口、请求里的 schema 版本字段           |
| 威胁模型 | 闸门防遗漏和误操作，不防恶意调用方 | 删对抗式调用方模型；外部文本仍不能改验证规则或授权                     |
| 节奏     | 纵向切片，每片有可运行的结果       | 不再先冻结全部公共契约；契约只补当前切片用到的部分                     |

前四条与 [变更链重写](2026-11-11-change-lifecycle-stopgap-and-history.md) 的前提一致。

### 1.2 自 11-10 以来代码的变化

| 变化                                                                                                                                                                                                                                 | 对本计划的影响                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| 运行树权限由核心统一派生（`83c47b10f0`，`lib/execution/run-authority.ts`），每棵运行树一个预算台账（`e6eca39d21`）                                                                                                                   | 旧计划「父节点和权限由根派生」已部分具备，不再单独设计                                |
| 插件 Bot handler 在执行上下文里运行（`lib/bot/runtime/executors/handler.ts`），其中通过 `ctx.agent.run` / `runStreamed` 发起的运行自动挂父节点（`lib/plugin/agent-sdk/run.ts`）                                                      | 引擎子运行的挂接有现成路径；`ctx.bots.enqueue`、`ctx.agent.runCharacterTurn` 仍不挂父 |
| Bot 运行时修完 B01–B30：步骤幂等键、配置钉住、事件等待统一匹配、预算超限失败、Squad 子运行执行器                                                                                                                                     | Bot 作为阶段载体的风险明显下降                                                        |
| 中断绑定到子尝试及其派发纪元，跨进程 CAS 认领决定（`ede1cc48a1`）                                                                                                                                                                    | 重复和陈旧决定已有拒绝机制，可直接复用                                                |
| 桌面切到 Host 时把 Host 的 Issue 拉进按 Host 分开的本地库（`lib/companion/host-orchestration.ts`、`lib/sync/companion-sync.ts`），写入走已有的 `issue_apply_action` / `issue_create` 命令（`lib/companion/desktop-write-source.ts`） | Host 模式不需要新的 Issue 来源；缺期望修订号和交付／运行命令                          |
| AgentChangeset 的检查与集成可在远端 Host 运行（`b896d9ee22`、`dc88746004`）；11-13 复核发现的 P01–P09 已于 11-14 修复（prune、archive 删除活跃根见 `4ab415a796`），真实双 Host 验收仍待做                                            | 验证可以建在 changeset 上                                                             |
| 去掉对旧 peer 和旧本地数据的兼容（`458ed51c6a`）                                                                                                                                                                                     | 与本计划「不做迁移兼容」一致                                                          |

旧计划和 11-10 评审中有两处事实需要更正：

- 重启时只会把已过截止时间的待决中断置为过期，并不是全部；`human_handoff` 到期后标为逾期，不算过期（`lib/execution/run-control.ts`）。真正的限制是 Bot 的 `waitForApproval` 最长 7 天，到期即按拒绝处理。
- 「桌面读不到 Host 的 Issue」不成立，见上表。

### 1.3 仍然成立的判断

- `maybeSettleDelegation`（`lib/execution/delegation-bridge.ts`）没有改动：当前子尝试全部完成就结算根，所以仍需要「完成义务」。
- 插件停用不会排空或停止该插件在跑的 Bot 运行；ADR-0258 的替换契约也没有覆盖这一点。
- 在契约目录 `packages/plugin-contract/contract/catalog.json` 里，`bots`、`issues`、`agent`、`team`、`artifact`、`connectors` 都没有标 `headless`，执行模式是 `shadow`；只有 `workflow` 和 `plans` 标了 headless 且为 `active`。插件 API 里也没有 changeset、delegation 或中断相关的命名空间。
- ADR-0250 §9 的插件 host／UI 两层契约仍是 Proposed，manifest 只有一个 `main`，契约版本仍是 1.7.0。
- PR 创建仍分散在五条路径上，其中只有 `github-delivery-adapter` 和 `pr-feedback/publish` 会在响应丢失后回查。出站授权的 GitHub 类别默认是 shadow。

## 2. 评审决定（2026-11-28）

| ID  | 决定                                                                                                                                                                                                                                                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D01 | 现有链路上的 13 项安全缺陷（旧计划 WP1：B01–B07、B09–B11、N01–N03）拆出来单独修，不等本计划；已于 2026-11-28 修复（`533574db63`、`9d8bfd9b42`、`16e886703e`、`280ac7d8e4`，删除工作区的同类问题 X18 见 `57ba50e2a7`）                                                                                                                                                     |
| D02 | 做成插件，是为了证明公共 SDK 足以让第三方写出同类应用；新增的公共契约必须通用，不能是交付专用 API                                                                                                                                                                                                                                                                         |
| D03 | 首版不做 Host 交接。交付在创建时绑定执行 Host，之后不迁移；也不因断线自动切换执行者                                                                                                                                                                                                                                                                                       |
| D04 | 不做回填、影子比较和旧客户端兼容。只保留两条：每个 Issue 交付周期只有一个自动化所有者；旧推进链路等调用方归零后再删                                                                                                                                                                                                                                                       |
| D05 | 完成画像只做 `pr-reviewed`、`merged`、`artifact-accepted`。`released`、诊断／支持来源受理、回告提出者放二期                                                                                                                                                                                                                                                               |
| D06 | 单人加本人的配对设备；不做评审者角色和多评审者仲裁                                                                                                                                                                                                                                                                                                                        |
| D07 | 按纵向切片推进，不设角色表和日期                                                                                                                                                                                                                                                                                                                                          |
| D08 | Issue 六列和 `statusCategory` 不变；交付阶段是插件维度。核心加一条守卫：自动化写入方没有验收回执，不能把受交付管理的 Issue 移到 `done`；人手动拖动仍允许，但记为带理由的越权                                                                                                                                                                                              |
| D09 | 阶段由插件的 Bot handler 推进，长期所有者是 delegation 根（核心补完成义务）。模板是插件自己的声明式阶段表，用词与 Playbook 对齐，但不走 Playbook 编译器                                                                                                                                                                                                                   |
| D10 | Host 模式复用伴随同步镜像和 Issue 写命令，补期望修订号，新增交付与运行控制命令；不新建 Issue 来源，也不把 `issues` 加进账号同步                                                                                                                                                                                                                                           |
| D11 | AgentTask 和 Squad 都经同一条先查后建、失败再查的路径创建 PR。2026-11-30 细化：`github-delivery-adapter` 绑定 Squad 的堆叠交付图，不能单独调用，因此改用安全修复抽出的共用 `openPullRequestOnce`（`lib/github/pull-request-create.ts`），见 ADR-0264 §6。Issue Loop 的盲目重发随安全修复改掉；stack、review、pr-feedback 三条路径的收敛另起任务；不强制出站授权为 enforce |
| D12 | 确定性验证和发布绑定 AgentChangeset head；每个交付独占一个隔离工作区。原定作为前置的 prune、archive 删除活跃根两项已于 11-14 修复（`4ab415a796`）                                                                                                                                                                                                                         |
| D13 | 引擎用 AgentTask 和 Squad。交付发起的 Squad 只产出 changeset，关闭内置的 PR 交付和 PR 反馈，成员与交付在同一 Host                                                                                                                                                                                                                                                         |
| D14 | 入口是本地 Issue，加上本人在 IM 里的指令；外部 tracker 同步来的事件不自动受理                                                                                                                                                                                                                                                                                             |
| D15 | 首版就做非代码模板：产物是应用内带修订号的 Artifact，验收绑定修订号                                                                                                                                                                                                                                                                                                       |
| D16 | 新增「交付决定」中断类型：到期只标逾期，不按拒绝处理，也没有 7 天上限；Bot 以事件等待方式等决定的回执                                                                                                                                                                                                                                                                     |
| D17 | 安全前提按开发期处理；请求不带 schema 版本字段，但保留期望修订号和幂等键；PR 评论、Issue 正文等外部文本不能改验证规则或授权                                                                                                                                                                                                                                               |
| D18 | 切片顺序：① 桌面本地编码链路 ② 常驻 Host ③ IM 受理和 Artifact 模板 ④ CI／评审返工 ⑤ 插件生命周期                                                                                                                                                                                                                                                                          |

## 3. 范围

首版要做的：

- 编码模板，引擎为 AgentTask 或 Squad，画像为 `pr-reviewed` 或 `merged`。
- Artifact 模板，画像为 `artifact-accepted`。
- 桌面本地和常驻 Host 两种执行方式。
- 本地 Issue 和本人 IM 指令两种入口。
- 人工决定：澄清、计划审批、验收、退回修改、接管与交还、恢复。
- CI 和评审反馈回到同一个 PR，修复次数持久计数。
- 插件停用、升级、卸载时排空进行中的交付并归档。

首版不做的：

- Host 交接，以及跨 Host 的计算委派。
- 自定义 Issue／IssueProject 状态。
- `released` 画像和发布证据集成。
- 诊断、支持、事故来源的受理，以及回告提出者。
- 外部 tracker 事件的自动受理。
- 多成员审批和角色。
- 数据迁移和兼容窗口。
- Coordinator 线程的交付绑定。
- 把 GitHub Issue Loop 作为交付引擎。
- 其余三条 PR 路径的收敛。

## 4. 归属

| 部分         | 归属                                                                | 职责                                                                                                |
| ------------ | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 阶段表与推进 | 插件 `plugins/agentic-delivery/`                                    | 模板（阶段、条件、需要的决定与检查）、Bot handler、交付记录（插件命名空间表）、界面                 |
| Issue 与守卫 | Issues owner（`lib/issues/`、`lib/db/`）                            | 六列不变；加 `done` 守卫；IssueRun 关联 ExecutionRun；写命令加期望修订号                            |
| 长期所有权   | 执行 owner（`lib/execution/`）                                      | delegation 根、完成义务、停止级联、自动化控制状态                                                   |
| 人工决定     | 执行／HITL owner                                                    | 交付决定中断类型、逾期语义、早到决定、事件回执                                                      |
| 引擎         | AgentTask、Squad owner                                              | 在隔离工作区执行，报告结束原因，响应停止；Squad 关闭内置 PR 交付与反馈，成员同 Host                 |
| 验证         | AgentChangeset owner（`lib/scm/`、`crates/cognia-task-workspace/`） | capture、绑定 head 的检查、读取结果                                                                 |
| PR           | SCM／GitHub owner（`lib/scm/`、`lib/github/`）                      | changeset 的发布与合并；经 `openPullRequestOnce` 先查后建、失败再查；PR head 与 changeset head 一致 |
| Artifact     | Artifact owner（`lib/artifacts/`）                                  | 修订号、版本列表、读取                                                                              |
| 公共 SDK     | 插件／SDK owner（`packages/plugin-contract/`、`lib/plugin/api/`）   | 以上能力的公共入口、headless 声明、打包测试                                                         |

插件不直接导入宿主私有模块，不写核心表。每个核心改动先查现有 owner，没有对应能力才新增（CLAUDE.md 规则 1）。

## 5. 状态与阶段

| 维度       | 权威                          | 说明                                                                                      |
| ---------- | ----------------------------- | ----------------------------------------------------------------------------------------- |
| Issue 状态 | Issues 服务                   | 六列和四个 `statusCategory` 不变；运行期间 `in_progress` 仍由 runtime 拥有（ADR-0132 §8） |
| 交付阶段   | 插件交付记录                  | 阶段 ID、模板修订、输入修订、证据引用；在卡片和详情上显示为阶段标记                       |
| 执行状态   | `ExecutionRun`                | 复用现有八个状态；IssueRun 仍是派发投影，并新增与 ExecutionRun 的关联                     |
| 自动化控制 | delegation 根上的持久控制记录 | 继续、暂停、停止、人工接管；与某次尝试是否结束无关                                        |

`done` 守卫放在 Issues 服务边界，对 UI、Agent、插件、同步和 Workflow 一视同仁：自动化写入方移动受交付管理的 Issue 到 `done` 时，必须带当前周期的验收回执；人手动移动允许，但记一条带理由的越权事件。插件停用或卸载后，守卫照样生效。重新打开已完成的 Issue 会开始新的交付周期，上一周期的迟到事件只作历史记录。

## 6. 主链路

| 步骤 | 内容                                                                                                         | 失败出口                                           | 切片 |
| ---- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- | ---- |
| P01  | 受理：选中本地 Issue 启动交付；或本人 IM 指令创建 Issue 并启动。来源事件去重                                 | 非本人或重复指令拒绝                               | ①③   |
| P02  | 就绪检查：仓库绑定、模板、引擎可用、预算、IssueProject 未暂停；缺信息就发起澄清                              | 澄清未答时停在原地                                 | ①    |
| P03  | 计划：Agent 产出计划，保存计划修订和摘要，发起计划审批                                                       | 退回修改回到 P03；拒绝则结束周期                   | ①    |
| P04  | 派发：认领一次，建隔离工作区，绑定 IssueRun、ExecutionRun、引擎尝试；派发途中的取消要停掉迟到的引擎尝试      | 取消、删除时不产生新尝试                           | ①    |
| P05  | 执行：AgentTask 或 Squad 运行；记录结束原因                                                                  | 达到轮数或预算上限、运行出错都算未完成，不进入发布 | ①    |
| P06  | 验证：capture changeset，按模板跑绑定 head 的检查                                                            | 检查失败退回 P05 修改，或交给人恢复                | ①    |
| P07  | PR：changeset 发布操作推送 head 并经 `openPullRequestOnce` 先查后建，PR head 必须等于已验证的 changeset head | 结果未知时先回查，确认后才重试                     | ①    |
| P08  | 验收：人基于 PR head 和检查结果验收或退回；画像为 `merged` 时由人点击合并并记录                              | 退回则带意见回到 P05；head 变化使旧验收失效        | ①    |
| P09  | 反馈：CI 失败和评审意见回到同一周期同一 PR，修复次数持久计数，重启不清零                                     | 超过上限交给人                                     | ④    |

Artifact 模板（切片 ③）把 P05–P08 换成：Agent 写 Artifact 得到修订号，模板定义的结构检查绑定该修订，人工验收绑定修订号，修订变化使旧验收失效，画像为 `artifact-accepted`。

## 7. 人工决定

交付里的澄清、计划审批、验收、接管与交还、恢复，都使用新增的「交付决定」中断类型，挂在交付的执行树上，规则如下：

- 先持久化，再展示卡片或回调。
- 绑定决定所针对的修订或摘要；修订一变，旧决定失效。
- 第一个有效决定生效；同一人多台设备上的重复点击看到的是已生效的结果。
- 到期只标逾期并提醒，不按拒绝处理，也不自动批准；没有 7 天上限。重启后照样有效。
- 在 IM 里提前到达的决定也能被接受（依赖安全修复中的 B07）。
- Bot handler 通过事件等待拿到决定回执，不用 `waitForApproval`。

接管后自动化进入「人工接管」状态，Agent 不再被派发；交还时重新检查工作区修订和授权，再决定下一阶段。工具审批维持现有的短时效。

## 8. 执行与所有权

固定拓扑：delegation 根 → 推进阶段的 Bot 运行 → 引擎子运行（AgentTask 尝试或 Squad 运行）。完成义务在根创建时一并建立；子尝试完成不能关闭它，只有满足所选画像的回执才能关闭。缺插件代码或阶段之间崩溃时，义务保持打开且可见。根上的停止会级联到所有后代。

每个交付只有一个执行 Host，也就是该交付数据的权威，在创建时绑定：

| 方式             | 执行者                       | 客户端行为                                                                             |
| ---------------- | ---------------------------- | -------------------------------------------------------------------------------------- |
| 桌面本地         | 桌面 runtime                 | 关页面不影响执行；退出应用会停止执行，重启后对账，能恢复的恢复，否则标为需恢复         |
| 常驻 Host        | Host 的 brain 与插件 runtime | 桌面和手机只读镜像，写入一律发命令；陈旧修订的写入被拒绝；桌面退出不影响 Host 上的执行 |
| 配对浏览器／手机 | 所连接的桌面或 Host          | 配置、观察、做决定；离线时命令显示为待发送，不会在本地兜底执行                         |

## 9. 公共 SDK 缺口

以下按切片补齐，只做当前切片用到的部分。每项先在 `lib/plugin/api/` 和对应 owner 里核对是否已有等价能力。

| 能力                    | 现状                                                                                                   | 需要                                                                                                              | 切片 |
| ----------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- | ---- |
| Bot 在 headless 上运行  | 目录未标 headless；GitHub Comment Bot 的 manifest 却声明了 headless 支持                               | 实测后改目录声明和执行模式                                                                                        | ②    |
| Issue 运行              | `ctx.issues` 只有增删改查、评论、标签和同步注册                                                        | 启动、读取、取消 Issue 运行（引擎 `agent-task` / `agent-team`），带期望修订号；自动挂执行上下文父节点             | ①    |
| delegation 根与完成义务 | 无插件入口；根只由 `/delegate` 和 room 交接创建                                                        | 创建或关联根、声明完成义务、提交回执、读取控制状态                                                                | ①    |
| 交付决定                | 无插件入口                                                                                             | 创建、读取、等待交付决定中断                                                                                      | ①    |
| changeset               | 无插件入口；`ctx.workspace` 的 `snapshot`／`publish` 服务 Bot 工作区，与 changeset 无关（V4）          | capture、按模板跑检查、读取结果，均绑定 head                                                                      | ①    |
| PR 发布                 | 只有 Squad 堆叠交付和 Issue Loop 会开 PR；没有从 changeset 开 PR 的路径                                | changeset 发布（推送 head、`openPullRequestOnce`、核对 head）与合并（要求绑定同一 head 的验收决定），返回操作回执 | ①    |
| Squad 运行              | `ctx.team.start` 等方法存在，未标 headless，且不挂父节点                                               | 从执行上下文挂父节点；可关闭内置 PR 交付与反馈；成员同 Host                                                       | ①②   |
| Artifact 修订           | `ctx.artifact` 有 `getArtifact`、`listVersions`，未标 headless                                         | 按修订读取并绑定验收                                                                                              | ③    |
| IM 入口                 | Bot 的 `connector-inbound` 触发源（`lib/bot/sources/connector-inbound.ts`）和 `/delegate` 指令都已存在 | 选定其中一条作为唯一入口，只接受本人绑定的身份                                                                    | ③    |

SDK catalog、schema、生成的绑定和打包的 authoring kit 要一起改。每个切片都用不带仓库别名的打包插件验收；改动之后重建 kit 并提升 pin。不得为了赶进度临时使用私有导入。

## 10. 切片

### S0 前置（可并行）

- 13 项安全缺陷：已修复（D01）。台账里剩下的 X19（轮询失败计时只在内存）、X20（Coordinator 线程自动解决）、X21（Issue Loop 的 PR 描述）不涉及交付引擎，不阻塞本计划。
- 变更链 prune、archive 删除活跃工作区根：已于 11-14 修复（D12）。
- 在切片 ② 之前完成 §12 的 V1–V3 实测。

### S1 桌面本地编码链路

范围：P01（本地 Issue）到 P08；引擎 AgentTask 和 Squad；画像 `pr-reviewed` 和 `merged`；`done` 守卫；IssueRun 与 ExecutionRun 关联；完成义务；交付决定；自动化控制里的暂停和停止；插件 UI 包括阶段标记、交付详情和待决事项。设计依据见 [ADR-0264](../content/docs/en/adr/0264-a-delivery-plugin-drives-the-stages-and-the-host-keeps-acceptance.md)。

工作项按「一个会话能独立提交」切分。每项先写会失败的同位测试，再改代码；改到哪个 owner，就同步改它的测试、i18n 和文档。W1–W5 互不依赖、改的是不同 owner，可以分到并行会话；W6 起按依赖顺序做。

| ID  | 内容                                                                                                                                                                                                                                                                                                                                                                                                           | 主要位置                                                                                                                                    | 依赖            |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| W1  | 完成保留与 `done` 守卫：Issue 加不建索引的 `completionHold`；保留打开时，非人写入方移到 `done` 返回 `acceptance-required`，除非当前周期有匹配的 `deliverable_accepted`；人移动时追加 `completion_overridden`，看板、检查器、右键菜单和批量操作先问理由（可不填），IM、手机和斜杠命令直接记录、不带理由；`acceptIssueDeliverable` 改为接收决定者；同步遇到拒绝时和 runtime-owned 一样跳过；给 ADR-0132 加修订注 | `lib/issues/state-machine.ts`、`lib/db/issues.ts`、`lib/db/issue-runs.ts`、`lib/issues/sync/apply.ts`、`components/issues/`、Issue 契约类型 | 无              |
| W2  | delegation 完成义务：`acceptDelegation` 可在同一事务里写入义务；义务打开时 `maybeSettleDelegation` 不因子运行完成而结算；`closeCompletionObligation` 检查修订号并记录回执；给 ADR-0252 加修订注                                                                                                                                                                                                                | `lib/execution/delegation.ts`、`lib/execution/delegation-bridge.ts`、执行运行契约类型                                                       | 无              |
| W3  | 交付决定中断：`delivery_decision` 类型及载荷；启动恢复按 `human_handoff` 的方式标逾期、不过期；批准、要求修改、拒绝三种结果经现有 CAS 认领；对象修订变化时按过时拒绝；落定后发出插件命名空间的 Bot 事件                                                                                                                                                                                                        | 执行运行契约类型、`lib/execution/run-control.ts`、`lib/execution/delegation-handoff.ts`、`lib/bot/`                                         | 无              |
| W4  | AgentTask 结束原因：尝试记录结束原因，用 `agentResultUnfinished` 判断；达到轮数或预算上限、出错都不算成功                                                                                                                                                                                                                                                                                                      | `lib/scheduler/executors/index.ts`、`types/agent/agent-task.ts`、`lib/agent-tasks/`                                                         | 无              |
| W5  | changeset 发布与合并：发布要求 head 上检查合格，用 Host 凭据推送 head，经 `openPullRequestOnce` 开 PR，核对 PR head，回执记在 changeset 上，经 ADR-0239 planner 记录；合并要求绑定同一 head 的已批准验收决定，重读 PR，head 或 base 变了就拒绝；把 delivery adapter 合并前的复核抽成共用函数                                                                                                                   | `lib/scm/`、`lib/github/pull-request-create.ts`、`lib/squads/delivery/github-delivery-adapter.ts`、`lib/policy/action-review/`              | 合并部分依赖 W3 |
| W6  | Issue 运行挂入运行树：`startIssueRun` 接受父运行和隔离工作区；`IssueRun` 记录 `executionRunId`；`agent-task` 路径作为子执行运行，在 Git worktree 任务工作区里运行（AgentTask 载荷带 `executionContext`）；先确认定时执行是否已有执行运行行，没有就补；结束后能对该工作区捕获 changeset                                                                                                                         | `lib/issues/run/`、`lib/db/issue-runs.ts`、`lib/agent-tasks/runtime.ts`、`lib/scheduler/executors/index.ts`、`lib/task-workspace/`          | W2、W4          |
| W7  | Squad 作为交付引擎：父运行作为 `authorityParentRunId` 传入；成员强制同 Host；关闭这次运行的堆叠交付。先做一个小验证，确定 Squad 多个 worktree 的结果怎样汇成交付工作区里的一个 changeset（让 `integrateTeamRun` 的集成目标指向交付分支，或在 Squad 结束后由交付捕获）                                                                                                                                          | `lib/issues/run/agent-team-adapter.ts`、`lib/squads/squad/start-squad-run.ts`、`lib/squads/workspace/integrate-team-run.ts`                 | W6              |
| W8  | 插件公共命名空间：`ctx.issues` 加运行和完成保留的方法；新增宿主自有的执行根、交付决定、changeset 命名空间；改 catalog、契约类型、宿主实现、SDK 导出、`LAYER_RULES`、API 矩阵和生成镜像；重建并重新固定 authoring kit。先声明桌面、Web、移动端                                                                                                                                                                  | `packages/plugin-contract/`、`lib/plugin/api/`、`lib/plugin/core/context.ts`、`packages/plugin-sdk/`、`scripts/gates/convergence/`          | W1–W3、W5、W6   |
| W9  | 插件包与阶段处理器：`plugins/agentic-delivery/`，manifest 由 `src/index.ts` 生成（参照 `plugins/github-comment-bot/`）；编码模板的阶段表；Bot handler 用 `run.step` 推进 P01–P08，每个阶段前读根的控制状态，用 `waitForEvent` 等交付决定；交付记录放插件表；就绪检查包括 IssueProject 是否暂停                                                                                                                 | `plugins/agentic-delivery/`                                                                                                                 | W8              |
| W10 | 插件界面与阶段标记：rail 视图里的交付列表、详情时间线、待决事项（批准、要求修改、拒绝、恢复）和合并按钮；Issue 卡片和详情上的阶段标记，优先用现有插件槽位，没有就加一个通用槽位；中英双语                                                                                                                                                                                                                      | `plugins/agentic-delivery/src/ui/`、`components/issues/`                                                                                    | W9              |
| W11 | 切片一验收：不带仓库别名的打包插件装到桌面；A01（桌面）、A03–A09、A15；真实桌面加真实模型跑通一次完整链路；E2E；修好导出标记和 E2E 治理例外（旧计划 V01、V05）                                                                                                                                                                                                                                                 | `tests/e2e/`、证据台账                                                                                                                      | W1–W10          |

出口：A01（桌面）、A03–A09、A15 通过。

### S2 常驻 Host

范围：同一条链路在常驻 Host 上运行；Bot 和 Issue 运行能力补齐 headless；Issue 写命令加期望修订号；新增交付与运行控制命令；桌面和手机走镜像加命令。

出口：A01（Host）、A02、A10 通过；真实 Host 上跑通一次完整链路。

### S3 IM 受理和 Artifact 模板

范围：本人 IM 指令受理（P01），IM 卡片上做决定，Artifact 模板和 `artifact-accepted` 画像。

出口：A05 的 IM 部分、A11、A12 通过。

### S4 返工循环

范围：CI 和评审反馈回到同一 PR，修复次数持久计数；工作区保留到验收或显式过期；卡住检测；接管与交还。

出口：A13 通过；旧计划的 O25、O29 在交付路径上不再出现。

### S5 插件生命周期

范围：停用、升级、卸载前先排空或明确停止进行中的交付；扩展 ADR-0258 的替换契约，让它覆盖 Bot 运行和交付决定；归档插件表，插件不在时历史仍可读、核心控制仍可用。

出口：A14 通过。

## 11. 验收

| ID  | 场景与预期                                                                                                                 | 切片 |
| --- | -------------------------------------------------------------------------------------------------------------------------- | ---- |
| A01 | 不带仓库别名的打包插件分别装到桌面和 Host，设置、受理、执行都能用                                                          | ①②   |
| A02 | 交付在 Host 上运行时退出桌面，执行继续；桌面本地交付重启后对账，不重复派发                                                 | ①②   |
| A03 | 派发途中取消、删除、暂停，再来一个迟到唤醒：子尝试被停止或显示为停止中，不产生新尝试                                       | ①    |
| A04 | 在派发、子尝试完成、capture、检查、PR、决定前后各制造一次崩溃：完成义务保持打开，重启后恢复或显示需恢复                    | ①    |
| A05 | 决定在等待者挂上之前到达、在重启后到达、从本人两台设备同时到达、在修订变化之后到达、在逾期之后到达：只有第一个有效决定生效 | ①③   |
| A06 | 结束原因为轮数或预算上限、检查失败、head 已变、批准已过时：不建 PR，也不能验收                                             | ①    |
| A07 | PR 远端已创建但响应丢失：重试时回查到已有 PR，只有一条关联和一条确认的操作回执                                             | ①    |
| A08 | 自动化写入方在没有回执时把 Issue 移到 `done` 被拒绝；人手动移动成功并记为越权                                              | ①    |
| A09 | Squad 引擎走同一套阶段：成员与交付同 Host，不触发 Squad 内置的 PR 交付                                                     | ①    |
| A10 | Host 模式下用陈旧修订写入被拒绝，并提示刷新；离线时命令保持待发送                                                          | ②    |
| A11 | 本人 IM 指令只建一个 Issue 并启动交付；重复消息去重；非本人的指令被拒绝                                                    | ③    |
| A12 | Artifact 验收绑定修订号；验收后再修改，旧验收失效                                                                          | ③    |
| A13 | CI 和评审反馈在重启、新提交、隔天之后仍回到同一 PR；修复计数不因重启或新运行清零                                           | ④    |
| A14 | 交付进行中时停用、升级、卸载插件：排空或明确停止，历史可读，`done` 守卫仍有效                                              | ⑤    |
| A15 | 加载、空、离线、出错、需恢复各状态都能用键盘操作，配对手机上可用；i18n 和静态导出检查通过                                  | ①–③  |

测试遵守仓库规则：每个改动都有同位测试；竞态用事件屏障和确定性时钟，不用随意 sleep；集成测试走真实的 reducer 和服务，不用 mock 替代不变量。假引擎测试保留，但不能代替真实引擎验收。

## 12. 待实测的事实

以下只读过代码、没有实际运行，在对应切片开始前先验证：

| ID  | 待验证                                                                                                                                                                                                                                                                           | 影响 |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| V1  | 插件 Bot 能否在 headless brain 上运行（`bot-delivery-runner` 注册在 brain；目录未声明 headless）                                                                                                                                                                                 | ②    |
| V2  | 桌面切到 Host 后 Issue 镜像能否真的拉下来（`lib/sync/companion-sync.ts` 头部注释说 Tauri 同步是空操作，与调用链矛盾）                                                                                                                                                            | ②    |
| V3  | Bot 的 `waitForEvent` 是否有时长上限，重启后能否继续等待。读代码的结论：截止时间按步骤首次进入加调用方的 `timeoutMs` 计算，`lib/bot/runtime/step.ts` 和 `lib/plugin/api/bots-api.ts` 都没有上限；重启后的行为仍需实测                                                            | ①    |
| V4  | 插件拿不到 changeset 时，`ctx.workspace` 的 `snapshot` / `publish` 与 AgentChangeset 是什么关系。已查明：两者无关，`ctx.workspace` 服务 Bot 工作区，`publish` 只建提交和分支、不开 PR（`lib/plugin/api/workspace-api.ts`、`lib/plugin/workspace/bot-run.ts`），所以需要 W5 和 W8 | ①    |
| V5  | IM 入口选 `/delegate` 还是 Bot 的 `connector-inbound`；`/delegate` 已经会创建 delegation 根                                                                                                                                                                                      | ③    |

## 13. 旧计划不再执行的部分

- §3 的 Host 交接协议（prepare → fence → import → activate → finalize）、封存快照和所有权纪元（D03）。
- §4.1 的核心状态定义注册表、兼容投影、同步映射，以及对人也生效的统一转换守卫（D08）。
- §5 的 `released` 画像、HP-10 和 HP-11 的发布证据与回告，以及 AC-16、AC-17（D05）。
- §7 里请求带 schema 版本、调用方身份一律不认等对抗式要求（D17）。现有的运行树权限派生继续有效。
- §10 里「策略只能从可信修订读取，Agent 改策略需要另行授权」这条，收窄为「验证规则来自插件配置，不读仓库文件」。
- §11.2 的七步迁移和回滚（D04）。
- §14 的十个工作包、责任角色和 DDL（D07）。
- §16 的 Q1–Q6：都已由 D01–D18 取代。

## 14. 39 项问题的去向

| ID            | 去向                                                                  |
| ------------- | --------------------------------------------------------------------- |
| B01–B07       | 安全修复会话（D01）                                                   |
| B08           | `done` 守卫（D08），由 A08 验收                                       |
| B09–B11       | 安全修复会话（D01）                                                   |
| F01           | 不做（D08）；如果只需要改名称和颜色，另行立项                         |
| F02           | 插件阶段表里的条件和所需决定（S1），不作为 Issue 状态规则             |
| F03           | IssueProject 暂停时拒绝新交付，自动化控制挂在根上（S1）               |
| F04           | `done` 守卫（S1）                                                     |
| F05           | 计划审批和验收的退回与重提（S1）                                      |
| F06           | IssueRun 与 ExecutionRun 关联（S1）                                   |
| F07           | 二期：涉及 collab 联邦，超出单人范围                                  |
| F08           | 不做：交付不使用 Coordinator 线程                                     |
| F09           | S3：IM 入口与 delegation 根                                           |
| F10           | 交付工作区保留（S1、S4）；旧 Issue Loop 不作为交付引擎                |
| F11           | IM 原线程路由放 S3；回告提出者放二期                                  |
| F12           | 运行树权限已由核心统一（`83c47b10f0`），S1 验证                       |
| F13           | 不做：交付不依赖 Coordinator 的观察器                                 |
| F14           | 不做：GitHub Issue Loop 不作为交付引擎                                |
| F15           | S4：接管与交还                                                        |
| V01、V02、V05 | S1 出口前修好导出标记、kit ABI 与 pin，以及 E2E 治理例外              |
| V03、V04      | S1 和 S2 用真实引擎、真实 Host 验收                                   |
| N01–N03       | 安全修复会话（D01）                                                   |
| N04           | changeset 验证绑定 head（S1）                                         |
| N05           | 持久的修复上限（S4）                                                  |
| N06           | S1 做准入：每个 Issue 只有一个活跃交付，项目暂停时拦截；S4 做卡住检测 |
| N07、N08      | 二期（D05）                                                           |
