# Evidence ledger: Cognia 多智能体协作对照

- Status: verifying
- Lane: standard
- Created: 2026-12-22
- Updated: 2026-12-22
- Related: [对照与改进方案](../plans/2026-12-22-multi-agent-delivery-gaps.md)

## Original request

> 结合 Cognia 当前的代码，逐项对照这篇文档，看看我们已经有哪些能力，还缺哪些，给出具体的改进方案

> 再复查一下，然后看看现在的链路之类的是否存在问题

## Knowledge

| ID  | Statement                                                    | State        | Basis                                                                                                                                      | Depends on |
| --- | ------------------------------------------------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| G1  | 将原文逐节映射到可定位的实现、缺口和验收条件                 | Agreed       | 用户需求，2026-12-22                                                                                                                       | -          |
| O1  | 对照来源共 14 节和 4 张画板                                  | Verified     | 2026-12-22 飞书文档《多智能体团队协作实践》修订 226，读取正文和画板                                                                        | -          |
| C1  | 本地工作树有并行变更，不能用单一提交代替当前实现             | Verified     | 2026-12-22 本地 dev，HEAD `0c523f17518ce71e843f1f6ab0bbd39f6d5ff377`，含运行时、派发和存储桥接修改                                         | -          |
| O2  | 评审修订后下游只读到首稿，隔离并写另有评审策略分歧           | Verified     | 2026-12-22 V3、V4，模拟模型与工作区的生命周期调用                                                                                          | C1         |
| O3  | 恢复后的依赖文本因来源未验证被隐去                           | Verified     | 2026-12-22 V5，恢复函数加实际模型输入捕获                                                                                                  | C1         |
| O4  | 波次增加但结果为空时没有触发停滞判断                         | Verified     | 2026-12-22 V6，真实波次与检查器，模拟成功返回                                                                                              | C1         |
| O5  | 桥接重装后只收到第 1 与第 3 个事件                           | Verified     | 2026-12-22 V7，进程内桥接实验                                                                                                              | C1         |
| O6  | 所查交付入口按产物版本校验，未发现绑定文档的反馈版本统一拦截 | Observed     | 2026-12-22 V8，Host、文档提供方、交付插件 v0.2.9                                                                                           | C1         |
| H1  | 在任务集可比时，例外驱动的协调能减少等待                     | Hypothesized | 原文 04–06，未以 Cognia 的实测数据验证                                                                                                     | O1         |
| G2  | 复查当前端到端链路及首轮结论                                 | Agreed       | 用户后续要求，2026-12-22                                                                                                                   | G1         |
| C2  | 复查时 HEAD 已变化，仍有并发未提交代码                       | Verified     | 2026-12-22 本地 dev，HEAD `b613703e3985c21c777c6ffe5e5cc1b17658b000`。复查前后核对运行时、派发、工作节点、生命周期、事件桥及注册表文件摘要 | -          |
| O7  | 未获停止证明仍释放 Issue 占用，冷启动对账也可提前结算        | Verified     | 2026-12-22 V11、V12，真实状态机和 Dexie 测试库                                                                                             | C2         |
| O8  | 跨任务选取、返修仓库与分波集成发生错配                       | Verified     | 2026-12-22 V10、V13、V14，模拟执行器和工作区                                                                                               | C2         |
| O9  | 暂存、调度中止和旧卡行为可在控制时序下复现                   | Verified     | 2026-12-22 V15–V17，进程内实验及模拟 SCM                                                                                                   | C2         |

## Problem frame

首轮以 G1 为验收范围，复查按 G2 增加真实调用链和时序组合。对 O1 的各节分别核对现有代码与可观测行为，集中验证可能使成功状态与有效交付不一致的路径。方案给出改动边界与独立验收。未改动运行时、真实测试、租户配置或外部工作流，未验证 H1。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                |
| ------------ | ------ | ---------------------------------------------------------- |
| scale        | medium | 14 节覆盖不同团队形态和两类业务                            |
| technical    | high   | 同时依赖任务状态、评审版本、授权来源与可恢复的投递         |
| coupling     | high   | Host、Issue、Squad、插件和外部会话跨模块                   |
| requirement  | medium | 对照范围已知，自动回复与发布权限未定                       |
| verification | high   | 单测可构造反例，真实重启、跨端授权和外部副作用需要独立环境 |
| risk         | high   | 误用早期成果、错过唤醒或沿用旧批准均可能影响交付           |

## Risks

| ID  | Risk (impact)                  | Severity | Source                         | Claim                                    | Refuted by                                   |
| --- | ------------------------------ | -------- | ------------------------------ | ---------------------------------------- | -------------------------------------------- |
| R1  | 既有测试失败被误读成运行时故障 | medium   | Jest 基线                      | 用隔离副本区分测试环境与实现             | 修正环境后仍出现同一失败                     |
| R2  | 评审与使用版本不一致           | high     | 原文 08、10 和节点调用链       | 依赖只消费获批版，强制评审可执行         | B 收首稿或强制评审没有评审者                 |
| R3  | 新会话误以为已接手             | high     | 原文 09 和来源校验             | 获权输入可恢复，缺来源的必要依赖会阻断   | 下游带占位符仍完成                           |
| R4  | 活跃但无产出                   | medium   | 原文 07 和波次约束             | 无结果的连续波次触发核查                 | 新 ID 反复增长且判断器不被调用               |
| R5  | 合法唤醒遗漏                   | high     | 原文 05、09 和桥接队列         | 未投递项可找回                           | 安装新桥后事件消失                           |
| R6  | 误判验收范围保护已具备         | high     | 原文 11–13 和 ADR-0264         | 报告区分已查版本条件和未测远端行为       | 声称已在真实租户复现旧卡误批或所有入口均安全 |
| R7  | 任务越过运行范围或过早解除占用 | high     | Issue 适配器和独立复核         | 停止获确认后才可再次领取，仅运行本单任务 | 第二次认领成功或新单重跑旧单                 |
| R8  | 集成状态未反映到交付结算       | high     | ADR-0227、ADR-0264             | 所有必要步骤完成才报告交付成功           | 最后一波未集成或待批仍显示完成               |
| R9  | 旧动作与当前操作意图不一致     | high     | 堆叠合并、Issue 卡片及调度中止 | 审阅快照和实际动作一致                   | 点击前版本改变或取消后仍派发                 |

## Verification obligations

| ID  | Risk               | Method                                      | Independence | Evidence                                                         | Coverage                                                  | Status |
| --- | ------------------ | ------------------------------------------- | ------------ | ---------------------------------------------------------------- | --------------------------------------------------------- | ------ |
| V1  | R1                 | 既有 Jest 合并执行                          | tool         | 下方命令，58/60 套、1373/1375 项通过，退出 1                     | 选定的调用链，非全仓                                      | failed |
| V2  | R1                 | 两个临时副本作对照                          | tool         | 两套共 40 项通过，退出 0                                         | 仅改预期、补 mock 和测试数据库                            | passed |
| V3  | R2                 | 驳回后批准，捕获依赖提示词                  | tool         | A 的首稿可见，修订稿不可见，运行 completed                       | 模拟模型，真实节点与共享内存                              | failed |
| V4  | R2                 | 隔离写与显式开关组合                        | tool         | 关闭时失败，A 显示完成，评审 0 次。开启时通过，评审 2 次         | 两个不同文件归属，A → B                                   | failed |
| V5  | R3                 | 准备恢复和跳过恢复对照                      | tool         | 恢复写回 PRIOR-ALDER，下游收到 Withheld，仍 completed            | 模拟已完成行，无来源，不代表所有恢复均失败                | failed |
| V6  | R4                 | 四个新 ID 串成四波                          | tool         | 已完成 1、2、3、4，停滞均 0，judge 0 次                          | 工作函数不写结果，阈值 2                                  | failed |
| V7  | R5                 | 控制发布时序和重装桥接                      | tool         | 发布列表为 one、three，遗漏 two                                  | 直接发事件，不涉及物理断电与整库恢复                      | failed |
| V8  | R6                 | 独立追踪授权入口并核对源码                  | subagent     | 见方案 E 与下方版本判断位置                                      | 文档读写、计划、交付决定、Issue 完成与合并入口的静态检查  | passed |
| V9  | R1, R2, R3, R4, R5 | 72 套现有测试及首轮 7 个诊断复跑            | tool         | 1876/1878 项通过，原有 2 项失败。首轮 5 个偏差再现               | 复查工作树，未跑全仓                                      | failed |
| V10 | R7                 | 真实 Issue adapter → 启动 → 生命周期 → 轮询 | tool         | OBS-scope，4 项中跨单与 Ultracode 两项未达预期                   | 模拟就绪检查、模型与工作区                                | failed |
| V11 | R7                 | 注入子执行停止拒绝，再次认领                | tool         | OBS-durable-stop，2 项中未确认时仍认领成功                       | 真实控制器、注册表与 Dexie，模拟子执行者                  | failed |
| V12 | R3, R7             | 变更任务加载顺序，连续对账两次              | tool         | OBS-startup，2 项中先轮询者终态错误                              | 实际存储行，人工控制内存可见顺序                          | failed |
| V13 | R2, R7             | 非主仓库返修                                | tool         | OBS-Ownership，2 项均未达预期                                    | 检查工作区请求，无真实文件写入                            | failed |
| V14 | R8                 | 两波集成、唯一 ID 对照及任务结算矩阵        | tool         | OBS-merge 5 项中 3 项、OBS-status 7 项中 5 项未达严格交付预期    | 注入集成结果和轮询组合，review 语义见下方                 | failed |
| V15 | R5, R9             | 跨单暂存、并发追加和中止                    | tool         | OBS-hold、OBS-holdRace、OBS-abort 共 5 项，3 项未达预期          | 真实调度筛选与门控，受控时序                              | failed |
| V16 | R9                 | 变更 head 的时间点                          | tool         | OBS-stack，3 项中只有批准前改变仍被接受                          | 真实交付图，模拟 SCM                                      | failed |
| V17 | R9                 | IM 旧卡与派发中取消                         | tool         | OBS-imcard、OBS-imdispatch 共 4 项，2 项未满足建议的用户反馈约束 | 回调处理与测试数据库，无远端 IM 写入                      | failed |
| V18 | R7, R8             | 独立核查实际调用者及反例                    | subagent     | 追踪适配器、启动、控制与结算，核对 ADR-0132 第 92 行             | 排除把正常 review 当作故障，区分共享团队和指定 Issue 运行 | passed |

## Decisions

| ID  | Date       | Decision                                               | Action     | Based on       | Reversal trigger                         |
| --- | ---------- | ------------------------------------------------------ | ---------- | -------------- | ---------------------------------------- |
| D1  | 2026-12-22 | 先查评审发布和来源，保留个人可见性限制                 | diagnose   | G1, O2, O3     | 新调用链已同时保证获批版和有效来源       |
| D2  | 2026-12-22 | 分开检验投递与实际进展                                 | experiment | G1, O4, O5     | 已有持久收件或业务里程碑可直接复用       |
| D3  | 2026-12-22 | 以同一 SHA 新增意见为试点前验收场景                    | experiment | G1, O1, O6     | 新证据表明范围变化已能在所有最终入口拦截 |
| D4  | 2026-12-22 | 复查后把跨单执行、停止证明和分波集成前置，单列旧卡语义 | diagnose   | G2, O7, O8, O9 | 实施后重跑控制组及实际环境交付样本       |

## Residual risks

| ID  | Residual                             | From                        | Why still open                         | Next action                                      | Status |
| --- | ------------------------------------ | --------------------------- | -------------------------------------- | ------------------------------------------------ | ------ |
| X1  | 真实测试仍有两项失败                 | V1                          | 修改只存在于隔离对照副本               | 按下面说明修正式测试后重跑                       | open   |
| X2  | 交接与评审行为未修复                 | V3, V4, V5                  | 此次只做诊断                           | 按 A、B 增加回归，做带来源的正向和拒绝场景       | open   |
| X3  | 缺进度证据与重启投递验证             | V6, V7                      | 没有真实进程崩溃与长任务样本           | 按 C、D 注入故障并记录误报                       | open   |
| X4  | 真实旧卡、跨端、租户行为和效率未验证 | R6, H1                      | 静态对照和模拟环境不足以验证           | 按 E、G 在授权环境测试并做同题对照               | open   |
| X5  | 首轮偏差与新发现仍需修复             | V9, V10, V11, V12, V13, V14 | 诊断故障注入未覆盖真实设备、进程和仓库 | 先补停止、任务归属、恢复、评审和集成的跨模块回归 | open   |
| X6  | 规则并发与确认语义需真实场景验证     | V15, V16, V17               | 未连接真实 IM、GitHub 或平台调度服务   | 验证投递幂等、旧卡重确认和变更快照               | open   |

## Outcome

| ID  | Signal                               | How / when measured                     | Result                                              | Status  |
| --- | ------------------------------------ | --------------------------------------- | --------------------------------------------------- | ------- |
| M1  | 对照完整且有可复查证据               | 2026-12-22 按原文编号核对               | 14 节映射、7 组改进、5 个受控反例与 2 个对照        | met     |
| M2  | 实施后真实场景的交接正确性和等待成本 | 后续按方案 A–G 测量                     | 未在当前任务实施                                    | pending |
| M3  | 复核当前调用链、验证反例并修订优先级 | 2026-12-22 两轮运行同一套 41 项受控诊断 | 两轮均 25 项未达诊断预期，16 项通过。偏差按链路归类 | met     |

## 第二轮复查方法与原始观察

### 测试范围

2026-12-22 复查先运行下节 60 套的同一条命令，并在末尾追加以下测试。合计 72 套中的 70 套通过，1876 项通过、2 项失败，退出 1。原始失败仍是下面列举的两项。此数字不含诊断脚本。

```sh
lib/squads/{agent-team-runtime,squad-readiness,teammate/dispatch-teammate,teammate/teammate-character,squad/squad-lifecycle-runner,squad/watch-squad-run,durable/durable-control.squad,durable/durable-runtime,durable/team-recovery,durable/retry-squad-child}.test.ts \
lib/issues/run/{running,install}.test.ts
```

另做 11 个临时测试文件，共 41 项诊断，含初审 7 项。相同用例从本地副本再运行一次，均有 25 项未达到保护性预期，16 项通过。状态组合、对照与同一缺陷的不同变体不能逐个算作独立缺陷。部分断言描述建议加强的交付规则，不能直接当成现有契约。已撤出全部临时测试文件，未改动受测源码与既有套件。

本机复现材料位于 `.cache/agent-recheck.jXgt4Sur/`。`existing.log` 是 72 套基线，`revalidated.log` 是诊断合并执行，`confirmed/replay.log` 是复跑。若本地缓存仍在，可在仓库根执行 `rtk proxy zsh .cache/agent-recheck.jXgt4Sur/confirmed/replay.zsh`。脚本临时建立同目录测试链接，已有文件会阻止运行，退出只清理由它建立的链接。脚本包含预期失败断言。缓存不随仓库分发，下面给出独立构造步骤。

### 按实验名复核

| 用例组                      | 构造、对照与受测边界                                                                                                                                                                                                    | 观察                                                                                                                                                                                                                                             |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OBS-scope                   | 从 [生命周期测试夹具](../../lib/squads/agent-team-runtime.test.ts#L340)启动，调用真实适配器与 `startSquadRun`，只注入已就绪、测试依赖与模型。用不同文本标识旧单、当前描述与补充要求。                                   | 普通单和强制普通图各派发 1 次且带完整描述。保留另一单的 failed 任务后派发 2 次，旧任务改 completed。Ultracode always 的 3 次模型调用均未含描述和 brief，轮询报 `team run ended (completed) before the task ran`。                                |
| OBS-durable-stop            | 复用[控制器夹具](../../lib/squads/durable/durable-control.squad.test.ts#L348)，创建真实活跃 IssueRun 和 Squad 子行。通过 `cancelIssueRun` 调用默认团队适配器。仅令 `terminateChild` 写入已取消或抛 `stop_unconfirmed`。 | 证实停止组两边均取消。未确认组 Squad 为 needs_input，IssueRun 为 cancelled 且缺停止待确认标记，两组均可再次 `claimIssueRun`。仅证明 Issue 占用已释放，未实际启动第二个远端进程。                                                                 |
| OBS-startup                 | 写团队任务和运行到测试 Dexie，分别在第一次 `reconcileIssueRuns` 之前和之后将任务载入内存，再次对账。                                                                                                                    | 先加载时仍 running。后加载时首次报 `team task no longer exists`，第二次轮询数为 0。未测实际冷启动发生频率。                                                                                                                                      |
| OBS-Ownership               | 双可写仓库。任务指定 `other` 和 `src/z.ts`，要求修改一次后批准，记录两次 `openDispatch` 参数。                                                                                                                          | 单写目标为 other → primary。隔离并写第二次未获准，报 `Isolated parallel writers require explicit file ownership`。                                                                                                                               |
| OBS-merge                   | A → B，开启进度账本及 merge-all。用原生工作区替身注入发布成功、待批、阻断结果。记录每次集成时已派发的业务任务。对照只在测试合成器中让节点 ID 随波次不同，另跑单波。                                                     | 三种原 ID 组合均只在 A 后调用一次，B 执行后没有再次集成，运行行均 completed。不同 ID 后在 A 和 B 后各调用一次。单波对照在 A、B 都执行后才调用一次。未实际执行 Git 合并。                                                                         |
| OBS-status                  | 参考[适配器轮询测试](../../lib/issues/run/agent-team-adapter.test.ts#L434)，固定 parentRunId、executionRunId 和 squadRunId，替换任务与运行状态组合。                                                                    | completed × running、needs_input、failed 均未读 Squad 便报成功。review × failed、cancelled 也报成功。review × completed 和 in_progress × running 两组符合预期。普通任务交给人复核本身符合 ADR-0132，严格断言用于辨别交付型运行是否还需要等整队。 |
| OBS-hold                    | A 无法追加指令并等待 B。编译 issue-finished，运行真实桥接、调度来源过滤与 gate，注入规则查询及执行计数。先 B 完成，再 A 结算。                                                                                          | 正常订阅与桥接通配订阅均未执行。直接把 A 结算交给 gate 会返回 `wakeupRelease: true`。                                                                                                                                                            |
| OBS-holdRace / OBS-abort    | 用受控时序模拟两条并发输入，在 X 的适配器 start 期间通过真实 gate 追加 Y，使用调度数据表的读取和清空。另在 `listRunOptions` 返回前中止执行信号。                                                                        | X 的输入不含 Y，暂存行长度 1 → 2 → 0。正常仅 X 时正确清空。中止与不中止均派发一次并消费一次性规则。此处是取消调度，区别于用户停止 Issue。                                                                                                        |
| OBS-stack                   | 在[交付图测试](../../lib/squads/delivery/delivery-graph.test.ts#L46)的双层图中，分别于批准前后改变第一层 head。测试 SCM 返回可合并、CI 通过和已审阅。                                                                   | 未漂移时调用 2 次模拟合并。批准后变化调用 0 次。批准前变化直接采纳新 head 并调用 2 次。未证明 GitHub 上发生过非预期合并。                                                                                                                        |
| OBS-imcard / OBS-imdispatch | 沿用[IM 回调测试](../../lib/issues/im/callback-handler.test.ts#L187)，绑定 Done 动作后增加 hold，再以授权用户触发。另在适配器 start 内调用 `cancelIssueRun`。                                                           | hold 被清除且记录 `completion_overridden`。取消组回复与正常派发相同。未绕过[来信用户规则](../../lib/connectors/bus.ts#L5026)，本实验从已准入回调开始。                                                                                           |

以上结果只在隔离测试数据库和受控输入下成立。真实飞书评论、真实用户身份、外部模型、生产仓库、原生崩溃、跨 Host 和完整构建未执行。

## 初审基线和定位

在项目根目录的 zsh 执行下列命令。测试使用实测时的工作树。命令涉及的源文件如果已有并发更新，需重新核对行号与结果。原始日志位于本机临时缓存 `.cache/agent-comparison.3jzDvPUN/`，不随文档分发。以下记录可独立复查。

```sh
rtk proxy pnpm test --runInBand --runTestsByPath \
  lib/squads/{squad/start-squad-run,agent-team-runtime.durable,bootstrap,definition-contract,synthesize-workflow,team-wave-runner,ledger/progress-ledger,ledger/progress-ledger-checkpoint,workflow-nodes/index,gates/task-review-policy,gates/message-guard,durable/replan-checkpoint,durable/durable-control,durable/recover-squad-runs,teammate/teammate-pool,memory/shared-memory-orchestrator,workspace/integrate-team-run,delivery/delivery-graph,pr-feedback/runtime}.test.ts \
  packages/agent-orchestration/src/{coordinator,replay}.test.ts \
  lib/db/{agent-team-runtime,issue-events,issue-runs}.test.ts \
  lib/issues/{service,run/agent-team-adapter,wakeups/bridge,wakeups/executor,wakeups/gate,wakeups/service,im/callback-handler,notify}.test.ts \
  lib/project-coordinator/{report,host-controller,thread-runtime,pause}.test.ts \
  lib/background-tasks/wake-policy.test.ts \
  lib/connectors/hitl/plan-approval.test.ts \
  lib/lark-docs/comments.test.ts \
  lib/execution/delivery-decision.test.ts \
  lib/scm/pull-request.test.ts \
  plugins/agentic-delivery/src/{plan,advance}.test.ts \
  lib/squads/{auto/dispatch-executor,auto/auto-orchestrate,auto/run-executor,auto/handoff,room-handoff/decide,room-handoff/runtime-reconcile,room-handoff/settle,squad/build-start-input,gates/budget-guard,durable/durable-dispatch,ledger/review-evidence}.test.ts \
  lib/execution/{delegation-handoff,delegation,delivery-decision-answer}.test.ts \
  lib/issues/run/registry.test.ts \
  lib/lark-docs/provider.test.ts \
  packages/agent-orchestration/src/evidence.test.ts
```

`combined.log` 的两处失败如下。保留原文件不变，在同目录临时副本中逐项验证，`diagnose3.log` 为 40/40。此对照只支持测试预期或环境滞后的判断，不能推出产品没有其他问题。

1. [Issue 适配测试](../../lib/issues/run/agent-team-adapter.test.ts#L924)实际多出 `executionOrigin: "person"`，与[交互启动](../../lib/squads/squad/build-start-input.ts#L239)相符。显式加此期望，保留原精确断言。另检查[调度来源映射](../../lib/issues/run/agent-team-adapter.ts#L230)，不能统一改成用户触发。
2. [持久化测试](../../lib/squads/agent-team-runtime.durable.test.ts#L43)的模块替身缺少[真实导出](../../lib/db/agent-team-runtime.ts#L720)。[运行时](../../lib/squads/agent-team-runtime.ts#L1098)报 `TypeError: aggregateAgentTeamRunUsage is not a function`。给该模块替身补 `aggregateAgentTeamRunUsage: async () => ({ totalTokens: 0 })` 后暴露 `getDb() called on the server`。再用 `createDbTestFixture()` 注册 `beforeAll(initialize)`、`beforeEach(restore)`、`afterAll(dispose)` 后通过。

V8 可从[评论读取](../../lib/lark-docs/comments.ts#L258)、[计划摘要](../../plugins/agentic-delivery/src/plan.ts#L56)、[审批修订](../../lib/execution/delivery-decision.ts#L122)、[验收完成](../../lib/issues/service.ts#L377)、[合并审批选择](../../lib/scm/pull-request.ts#L518)、[堆叠合并](../../lib/squads/delivery/delivery-graph.ts#L261)核查。未发现同一产物下按新评论统一失效的调用链，未尝试点击真实确认卡。

## 初审七项诊断的复现方式

在隔离工作副本中创建两份临时测试，按下述片段运行。实测 `acceptance.log` 为 5 项未达诊断预期、2 项通过，退出 1。这些断言用于发现差异。正式回归应分别验证权限和业务规则，特别是 V5 的无来源样本必须保持内容隐去并阻止虚假完成，不能通过放开读取让该断言变绿。

```sh
rtk proxy pnpm test --runInBand --runTestsByPath \
  lib/squads/lark-comparison-01a29bc4.test.ts \
  lib/squads/lark-review-01a29bc4.test.ts
```

<details>
<summary>V3–V5 · 评审、修订、恢复与两组对照</summary>

复制 [agent-team-runtime.test.ts](../../lib/squads/agent-team-runtime.test.ts#L513) 从开头到 `afterAll(dbFixture.dispose)` 的夹具部分，实测为前 513 行，写入 `lib/squads/lark-review-01a29bc4.test.ts`，再追加以下内容。沿用夹具的模拟执行器和工作区，证据要求均关闭，只验证流程与输入传递。

```ts
it.each([false, true])(
  "observes forced review in isolated-parallel, explicit taskReview %s",
  async (enabled) => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "result",
      usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
    })
    const team: AgentTeam = {
      ...baseTeam,
      config: { ...baseTeam.config, writeMode: "isolated-parallel", taskReview: { enabled } },
    }
    const deps = buildDeps(
      team,
      [task("a"), task("b", ["a"])].map((t) => ({
        ...t,
        metadata: { repositoryId: "primary", fileOwnership: [t.id + ".ts"] },
      })),
      [lead, worker("w1")]
    )
    const review = jest.fn(async () => ({ verdict: "approved" as const, feedback: "ok" }))
    const result = await runTeamLifecycle(team.id, { ...deps, runLeadReview: review })
    console.log(
      "forced review observation",
      JSON.stringify({
        enabled,
        status: result.status,
        reason: result.reason,
        tasks: deps._taskStatuses,
        reviews: review.mock.calls.length,
      })
    )
    expect(result.status).toBe("completed")
    expect(review).toHaveBeenCalledTimes(2)
  }
)
it("observes the result reaching B after A is revised", async () => {
  const team = { ...baseTeam, config: { ...baseTeam.config, taskReview: { enabled: true } } }
  const replies = ["ORIGINAL-CEDAR", "APPROVED-MAPLE", "DOWNSTREAM-OAK"]
  const prompts: string[] = []
  ;(executeAgent as jest.Mock).mockImplementation(async (prompt: string) => {
    prompts.push(prompt)
    return {
      channel: "text",
      text: replies.shift(),
      usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
    }
  })
  const deps = buildDeps(team, [task("source"), task("consumer", ["source"])], [lead, worker("w1")])
  const seen: string[] = []
  const result = await runTeamLifecycle(team.id, {
    ...deps,
    runLeadReview: async ({ workerOutput }) => {
      seen.push(workerOutput)
      return workerOutput === "ORIGINAL-CEDAR"
        ? { verdict: "changes_requested", feedback: "fix it" }
        : { verdict: "approved", feedback: "ok" }
    },
  })
  const original = prompts[2]?.includes("ORIGINAL-CEDAR")
  const revised = prompts[2]?.includes("APPROVED-MAPLE")
  console.log(
    "revised observation",
    JSON.stringify({
      status: result.status,
      reason: result.reason,
      seen,
      original,
      revised,
      value: useAgentTeamStore.getState().sharedMemory[team.id]?.["task:source"]?.value,
    })
  )
  expect(result.status).toBe("completed")
  expect(seen).toEqual(["ORIGINAL-CEDAR", "APPROVED-MAPLE", "DOWNSTREAM-OAK"])
  expect([original, revised]).toEqual([false, true])
})
it.each([false, true])(
  "reads a completed dependency after prepareSquadResume=%s",
  async (prepared) => {
    const source = { ...task("cold-source"), status: "completed" as const, result: "PRIOR-ALDER" }
    const deps = buildDeps(
      baseTeam,
      [source, task("cold-consumer", ["cold-source"])],
      [lead, worker("w1")]
    )
    const prompts: string[] = []
    ;(executeAgent as jest.Mock).mockImplementation(async (prompt: string) => {
      prompts.push(prompt)
      return {
        channel: "text",
        text: "finished",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      }
    })
    expect(
      useAgentTeamStore.getState().sharedMemory[baseTeam.id]?.["task:cold-source"]
    ).toBeUndefined()
    useAgentTeamStore.getState().upsertTeam(baseTeam)
    useAgentTeamStore.getState().upsertTask(source)
    expect(useAgentTeamStore.getState().tasks[source.id].result).toBe(source.result)
    if (prepared) {
      const { prepareSquadResume } = await import("./squad/squad-lifecycle-runner")
      await prepareSquadResume(baseTeam.id)
    }
    const memory = useAgentTeamStore.getState().sharedMemory[baseTeam.id]?.["task:cold-source"]
    const result = await runTeamLifecycle(baseTeam.id, deps)
    console.log(
      "memory observation",
      JSON.stringify({
        prepared,
        key: memory?.key,
        value: memory?.value,
        withheld: prompts[0]?.includes("[Withheld:"),
      })
    )
    console.log(
      "cold observation",
      JSON.stringify({
        status: result.status,
        reason: result.reason,
        count: prompts.length,
        gotResult: prompts[0]?.includes(source.result),
      })
    )
    expect(result.status).toBe("completed")
    expect(prompts).toHaveLength(1)
    expect(prompts[0].includes(source.result)).toBe(prepared)
  }
)
```

</details>

<details>
<summary>V6、V7 · 波次与唤醒桥接</summary>

将下方完整片段保存为 `lib/squads/lark-comparison-01a29bc4.test.ts`。第一个实验固定波次返回成功，第二个实验只验证桥接器可观察的发布顺序。

```ts
import { runTeamWaves } from "./team-wave-runner"
import { createLedgerCheckpoint } from "./ledger/progress-ledger-checkpoint"
import { continueDecision } from "./gates/replan-schema"
import type { TeamRunContext } from "./team-run-context"
import type { AgentTeamTask } from "@cognia/plugin-contract/types/agent/agent-team"
import { installIssueWakeupBridge } from "@/lib/issues/wakeups/bridge"
import { emitIssueEvent } from "@/lib/issues/event-bus"
import type { Issue, IssueEvent } from "@cognia/plugin-contract/types/issues/index"

it("observes real checkpoints across four waves with no recorded result", async () => {
  const addEvent = jest.fn()
  const judge = jest.fn()
  const ctx = {
    runId: "probe",
    teamId: "probe",
    team: {
      id: "probe",
      name: "probe",
      config: { progressLedger: { enabled: true, stallThreshold: 2 } },
    },
    storeWriter: { addEvent },
    notifier: { notify: jest.fn() },
  } as unknown as TeamRunContext
  const tasks = ["a", "b", "c", "d"].map(
    (id, i, ids) =>
      ({
        id,
        teamId: "probe",
        title: "repeat",
        description: "repeat",
        dependencies: i ? [ids[i - 1]] : [],
        status: "pending",
        tags: [],
        order: i,
      }) as AgentTeamTask
  )
  const result = await runTeamWaves({
    teamCtx: ctx,
    tasks,
    initialConcurrency: 1,
    signal: new AbortController().signal,
    runWave: async () => ({ runId: "probe", status: "succeeded" }),
    checkpoint: createLedgerCheckpoint({
      ctx,
      judge,
      replan: async ({ remaining }) => ({
        remaining,
        finish: false,
        decision: continueDecision("observe"),
      }),
    }),
  })
  if (result.error) throw new Error(result.error.message)
  expect(result).toMatchObject({ status: "succeeded", waves: 4 })
  const readings = addEvent.mock.calls.map(([e]) => [
    e.data.completedCount,
    e.data.stallCount,
    e.data.reason,
  ])
  console.log("wave observations", JSON.stringify(readings), "judge", judge.mock.calls.length)
  expect(judge).toHaveBeenCalled()
})

it("observes publication after a bridge is disposed while the first entry is blocked", async () => {
  const ids: string[] = []
  let unlock!: () => void
  let entered!: () => void
  const barrier = new Promise<void>((resolve) => {
    unlock = resolve
  })
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const deps = {
    listenedSources: async () => new Set(["issue:probe"]),
    publish: async (data: { eventId?: string }) => {
      ids.push(String(data.eventId))
      entered()
      await barrier
    },
    getIssue: async () =>
      ({ id: "probe", status: "in_progress", statusCategory: "started" }) as Issue,
    listRuns: async () => [],
    pauseWakeupsForIssue: async () => {},
    ensureChildrenDoneWakeup: async () => {},
  }
  const event = (id: string) =>
    ({
      id,
      issueId: "probe",
      kind: "status_changed",
      ts: 10,
      payload: { kind: "status_changed", from: "todo", to: "in_progress", by: { kind: "human" } },
    }) as IssueEvent
  const stop = installIssueWakeupBridge({ deps })
  emitIssueEvent(event("one"))
  await started
  emitIssueEvent(event("two"))
  stop()
  unlock()
  const stopAgain = installIssueWakeupBridge({ deps })
  try {
    emitIssueEvent(event("three"))
    await new Promise((resolve) => setTimeout(resolve, 20))
    console.log("bridge publications", JSON.stringify(ids))
    expect(ids).toEqual(["one", "two", "three"])
  } finally {
    stopAgain()
  }
})
```

</details>
