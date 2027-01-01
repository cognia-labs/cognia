---
title: "0264 — 交付插件推进阶段，宿主守住验收、完成与人工决定"
description: "Agentic Delivery（Issue → 澄清 → 计划审批 → Agent 执行 → 验证 → PR → 人工验收并合并）作为可选的第一方插件发布，只使用公共 SDK。插件拥有阶段表、阶段处理器和自己的记录。插件停用、缺失或出错时仍须成立的规则由宿主负责：等待验收的 Issue 不能被自动化写入方完成；带完成义务的 delegation 根不会因为子运行结束而结算；交付决定到期只标逾期、不会过期；引擎运行是交付根的子运行；PR 只为已验证的 changeset head 发布和合并。Issue 的六列保持不变。"
---

# ADR 0264 — 交付插件推进阶段，宿主守住验收、完成与人工决定

**状态：** 已接受，已实现（2026-12-13）：切片一，§1–§8 覆盖桌面、Web 与移动端；真实桌面上的端到端验收（计划 W11）尚未完成。
**日期：** 2026-11-30

**相关：**

- [ADR-0132](./0132-issue-tracker)：Issue tracker 及其 2026-11 状态流修订（§8）。下文 §2 给移到 `done` 加上验收保留，六列和运行锁不变。
- [ADR-0252](./0252-a-room-talks-a-squad-works-a-delegation-promises) 和 [ADR-0137](./0137-delegation-runtime)：delegation 根及其结算。§3 增加完成义务。
- [ADR-0174](./0174-the-bot-control-plane)：Bot 运行、持久步骤和事件等待承载插件的阶段处理器。
- [ADR-0227](./0227-agent-changes-integrate-through-one-host-queue) 和 [ADR-0255](./0255-runs-that-share-a-directory-keep-their-diffs-and-lose-undo)：AgentChangeset 的捕获、绑定 head 的检查与批准。§6 把 changeset head 发布为 PR。
- [ADR-0239](./0239-an-outbound-action-is-authorized-by-the-request)：出站授权记录这次发布。
- [ADR-0243](./0243-a-run-acts-for-someone-and-says-who)：运行树权限和预算，引擎运行从根继承。
- [ADR-0155](./0155-plugins-reach-the-host-through-one-door) 和 [ADR-0156](./0156-every-in-tree-plugin-is-a-third-party-plugin)：插件只经公共 SDK 访问宿主。
- [ADR-0250](./0250-the-runtime-is-a-headless-kernel-the-desktop-embeds)：撰写本 ADR 时，§9 的插件 host/UI 契约仍是提议；本 ADR 使用当前契约。
- [ADR-0254](./0254-a-playbook-is-a-skill-that-compiles-to-a-workflow)：阶段表借用 Playbook 的步骤用词，但不编译成工作流。

**证据：** 计划 `docs/plans/2026-11-28-agentic-delivery-plugin.md`（2026-11-28 评审的决定 D01–D18），以及审计 `docs/evidence/2026-11-09-issue-project-workbench-linkage-audit.md`。下文的代码事实在 `dev` 的 `e59fe49e12` 上核对。

## 背景

交付流程需要的几块能力各自存在，但没有连起来：

- **没有任何东西阻止自动化写入方完成 Issue。** `moveIssue`（`lib/db/issues.ts`）是唯一带守卫的状态写入，`canMoveIssue`（`lib/issues/state-machine.ts`）只检查联邦行和 `in_progress` 的运行锁。它的头注释说 `done` 由人决定，但没有强制。Agent 工具、插件、工作流、MCP 桥和同步都以 `by.kind === "agent"` 调用 `moveIssue`。`acceptIssueDeliverable`（`lib/db/issue-runs.ts`）会记一条 `deliverable_accepted` 事件，但没有人读它。
- **delegation 根在当前子运行都完成时就结算。** `maybeSettleDelegation`（`lib/execution/delegation-bridge.ts`）只在有待决中断时保持根打开。一个跨越多次短运行的长期承诺，会在第一次运行结束后被关闭。
- **长时间的人工决定会过期。** Bot 审批最长七天，到期按拒绝处理。启动时 `recoverPendingRunInterrupts`（`lib/execution/run-control.ts`）把所有过了截止时间的中断置为过期，只有 `human_handoff` 改为用 `run.degraded` 事件标记逾期。
- **引擎运行不在交付的运行树里。** `IssueRun` 没有指向 `ExecutionRun` 的关联。`agent-task` 适配器不创建执行运行，定时执行的尝试也不记录结束原因，所以达到轮数或预算上限的回合可能被记成完成。`agent-team` 适配器调用 `startSquadRun` 时不传父节点。
- **已验证的 changeset 不会变成 PR。** AgentChangeset 把评审、检查和批准绑定到 head SHA，但没有任何代码推送这个 head 或用它开 PR。Squad 的交付适配器只为 Squad 的堆叠交付图开 PR。先查后建的 `openPullRequestOnce`（`lib/github/pull-request-create.ts`）自 `280ac7d8e4` 起已是共用组件。
- **插件拿不到以上任何一项。** 在 `packages/plugin-contract/contract/catalog.json` 里，`ctx.issues` 没有运行相关的方法，也没有命名空间暴露执行根、中断或 changeset。`ctx.bots` 和 `ctx.issues` 都没有声明支持 headless。

## 决定

### 1. 插件拥有阶段，宿主拥有记录

`plugins/agentic-delivery/` 包含阶段表（阶段、条件、需要的决定和检查、完成画像）、一个用持久步骤逐阶段推进交付的 Bot 处理器、存放在插件表里的自有记录，以及界面。它不导入宿主内部模块，也不写核心表。

插件停用、缺失或出错时仍须成立的规则，都放在下面这些宿主 owner 里。宿主代码里不出现交付插件的名字；每项新增都是通用能力，其他插件也能使用。

**插件如何推进（2026-11-30）。** 一次 Bot 运行就是对一个交付推进一遍：每个阶段前读取根的状态（暂停就停住，结束就收尾），一直推进到交付需要等待或已结束，然后返回。交付由人启动（`start`），启动时创建带完成义务的根，并排入一次 `advance`；各次推进按交付串行，租约让第二个仍在运行的 run 不碰它。每个决定只按记录里按类型计数的键问一次，运行在 `waitForEvent` 里最多等六小时。答复到达时如果没有等待者，就由 `decided` 运行再排入一次 `advance`。`watch` 轮询负责唤醒没有通知插件的变化：引擎运行结束、根或项目恢复、合并、被扣留的发布、崩溃后丢失的运行。因此没有运行会挂起数天，Bot 投递 14 天的保留期也不会决定交付的去留。计划由不带工具的 Agent 单轮生成，引擎开始时工作区保持干净。完成时请 Issues owner 依据人记录的验收决定接受完成保留（`ctx.issues.acceptCompletion`），把 Issue 移到 `done`（不产生越权记录），最后用回执关闭完成义务。

**完成与验收的依据（2026-12-01）。** 一次验收只针对一个 head。验收问题写明它问的是哪个 head；changeset 换到别的 head 之后，关于旧 head 的问题无论是否已答复都不再算数：插件在新 head 上重新发问，宿主让旧的待答问题失效，任何人都无法再答复它。完成以宿主确认的状态为准，逐步推进，顺序保证每一步出问题时仍能问人：完成保留缺失就重新放置，验收满足保留，Issue 移到 `done`，最后才用回执关闭完成义务，根随之结算。发布许可（`changeset-publish`）只让工作可以送审，不回答其他问题：它不满足完成保留，不关闭完成义务，也不授权合并。宿主不认可验收时重新发问；Issue 没能移动时，趁根还能发问时问人；关闭义务一再与修订冲突时，等下一次 watch 再试；结算期间有人停止根，交付按“已停止”结束。只有完成义务关闭后，交付才显示“已完成”。`watch` 只在该交付没有排队或正在运行的 advance 时排入变化；某次 advance 进入死信却没有处理那次变化时，在下一个窗口（十个 watch 周期）再排入一次，并报告为“已推迟”而不是“已唤醒”。

**交付在哪里显示（2026-11-30）。** 插件的侧栏视图列出所有交付，等人处理的排在最前，每个交付显示计划、时间线、待回答的决定；`merged` 完成方式下还有合并按钮。合并由人点击发起：宿主只合并这个人验收过的那个 head。两个通用 Issue 插槽显示阶段标记：看板卡片和列表行上的 `issue.card.badges`，以及详情面板分诊行下方的 `issue.detail.panel`。插槽只传 Issue 的 id 和标签（`IssueSlotContext`）。

### 2. 等待验收的 Issue 只能由回执或人来完成

Issue 可以带一个**完成保留**：它所属的执行根、交付周期和要求的完成画像。Issues owner 在以验收要求启动运行时设置它，在该根结算时清除它。

保留打开期间，除人以外的任何写入方把 Issue 移到 `done` 都会被 `canMoveIssue` 拒绝（`acceptance-required`），除非当前周期已有匹配的 `deliverable_accepted` 回执。人仍然可以移动；这次移动会追加一条新的 `completion_overridden` 事件并记下理由，看板会先询问理由。回执由 `acceptIssueDeliverable` 写入，它改为接收作出决定的人，不再写死。

这只对带保留的 Issue 修订 ADR-0132 §8「对人宽松」的规则：人永远不会被拒绝，只会被要求给出理由。六列、`statusCategory` 和运行锁不变。重新打开已完成的 Issue 会开始新的周期，上一周期的事件保留为历史。

### 3. delegation 根可以带完成义务

`acceptDelegation` 可以在创建根的同一个事务里写入**完成义务**（运行行上一个不建索引的字段）。义务打开期间，`maybeSettleDelegation` 不会因为子运行都完成而结算根；子运行失败仍然走现有的 `run.recovery_required` 路径。义务只能通过 `closeCompletionObligation(runId, receipt)` 关闭，它检查根的修订号，并记录是哪张回执关闭了它。停止仍会取消根，并级联到所有子运行。

不带义务创建的根保持 ADR-0252 的行为。

### 4. 交付决定只会逾期，不会过期

新增中断类型 `delivery_decision`，携带决定种类（澄清、计划、验收、接管、恢复）、所针对的对象，以及该对象的修订号或摘要。它沿用 `human_handoff` 的模式：到了截止时间只追加一条 `run.degraded` 逾期事件，中断保持待决。它不会在启动时被置为过期，没有七天上限，也不会自行变成批准或拒绝。

决定在展示任何卡片之前就已持久化，由现有的 CAS（`claimExecutionRunInterrupt`）认领。结果是批准、要求修改（附文字）或拒绝。对象修订号已变化的决定被当作过时拒绝。决定落定后，宿主发出一个带插件命名空间的 Bot 事件，让挂起的阶段处理器通过 `waitForEvent` 恢复，而不是用 `waitForApproval`。

**人如何回答（2026-11-30）。** 所有界面都经运行控制关卡回答。`RunControlCommand.deliveryAnswer` 携带结果：批准随 `approve` 发送，要求修改（附文字）和拒绝随 `deny` 发送，不带答复的 `deny` 视为拒绝。关卡在认领中断前先检查答复是否与中断相符（要求修改必须说明改什么，结果必须与动作一致），因此授权、修订号核对、幂等和控制日志与其他审批完全一样；配对设备的 `execution_run_control` 也接受同一字段。运行驾驶舱为待回答的交付决定显示专用表单。插件视图不能代人回答，但可以调用 `ctx.deliveryDecisions.open(rootId, requestKey)`，请主窗口在平台外壳挂载的对话框里显示同一个表单；无处可显示时返回 `no_surface`。绕过关卡的 `decideDeliveryDecision` 路径已删除。

**验收同时绑定范围（2026-12-23）。** `subjectRevision` 只说明某人接受了哪份代码，不说明当时对他提过哪些要求。因此 Issue 带一个验收范围（`Issue.acceptanceScope.revision`），验收决定记录提问时的范围修订号（`DeliveryDecision.scope`）。在验收待答或已给出期间，有人评论 Issue 或改写标题、描述，就在保存该意见的同一事务里推进范围（`lib/db/issue-acceptance-scope.ts`）；从外部跟踪系统同步来的文本算人的意见，Agent 或插件写入的不算。此前的批准即使 head 未变也不再有效，宿主会用一个新决定再问一次，新决定的 `renews` 指向旧决定，旧决定留作历史。仍在等待的问题会移到新的修订号并重发卡片，旧卡片会被拒绝。已接受的交付物和已满足的保留也重新打开。

凡是依据验收行事的步骤都只问同一个判定 `standingAcceptance`（`lib/execution/acceptance-scope.ts`）：记录 changeset 批准、合并、关闭义务、满足保留、自动完成。调用方若仍引用已失效的决定，在本人重新批准之后，由续问的决定代为回答。合并前宿主还会读取 PR 的评论和评审：验收之后由仓库自己人写下的意见会使验收失效；读不到评论时不合并。Issue 完成之后才到的意见不撤销任何结果，验收也仍然不授权发布。

### 5. 引擎运行是交付根的子运行

`startIssueRun` 接受父运行和隔离工作区。生成的 `IssueRun` 记下它启动的执行运行（不建索引的 `executionRunId`）。`agent-task` 路径把尝试作为该父运行的子执行运行启动，运行在 Git worktree 任务工作区里，并记录结束原因；因轮数或预算上限结束，或者出错结束的回合，都不算成功。`agent-team` 路径把父运行作为 `authorityParentRunId` 传入，强制成员与交付的 Host 同处，并在这次运行中关闭 Squad 自己的堆叠交付。运行树权限和预算随后按 ADR-0243 生效。

**工作区是一个工作区包，Squad 把结果合进它（2026-11-30）。** 隔离工作区是交付所在 Host 上的一个工作区包（`{ bundleId }`）。它的主根是交付以具名分支取得的 Git worktree，因为受管 worktree 默认是游离 HEAD。adapter 声明自己加入运行树的哪些部分（`runTree`），并可以在认领前拒绝某个工作区（`checkRunTree`）。`agent-task` 的每次尝试都在该包的执行上下文里运行（`bundleExecutionContext`）。Squad 运行从交付 worktree 出发（`lib/squads/squad/delivery-run.ts`）。它冻结的配置把 Squad 唯一的可写仓库（或它的工作目录）换成这个 worktree，并强制 `merge-all` 隔离：每个成员从交付 worktree 的 `HEAD` 各开一个 worktree，主机集成队列把成员的 changeset 合进交付 worktree 所在的分支（`target: "base"`）。ultracode 关闭，因为 ultracode 运行从不在无人值守时集成。所有成员都留在 Squad 所在的 Host 上（`colocateTeammates`）。交付随后把自己的 worktree 捕获为一个 changeset，因为捕获读取的是 `HEAD` 和工作区内容。被审查者扣下的 changeset 留在队列里，不会合入。以下情况会在认领前拒绝：worktree 不存在（`workspace-unavailable`），有未提交的改动（`workspace-not-clean`；主机队列拒绝合入有改动的检出），或处于游离 HEAD（`workspace-detached`）。Squad 写入多个仓库或工作区包含多个根时也拒绝（`multi-repository`），Squad 不能写入任何仓库时同样拒绝（`team-cannot-write`）。一次交付只在一个仓库里进行：一个 changeset，一个 pull request。

### 6. PR 为已验证的 changeset head 发布和合并

SCM owner 在 AgentChangeset 上增加两个操作：

- **发布**要求 changeset 在其 head 上合格（要求的检查在该 SHA 上通过）。它用 Host 的凭据把 head 推到一个分支，经 `openPullRequestOnce` 开 PR，确认 PR 的 head 等于 changeset head，并把 PR 作为操作回执记在 changeset 上。响应丢失时先回查，确认后才重试。请求经 ADR-0239 的 planner 记录。changeset 上已有的 PR 在复用前会先回读：已关闭的由新 PR 接替；head 或 base 被他人改过的则拒绝发布，宿主从不覆盖别人的提交。对挂起发布的答复只适用于当时所问的 head、仓库和目标，不延及之后的任何内容。
- **合并**要求一个已批准、绑定同一 head 的验收类 `delivery_decision`。它重新读取 PR，head 或 base 有变就拒绝，然后合并，再次读取 PR 确认合并到了哪里，并记录合并回执。

Squad 交付适配器保留堆叠交付的职责。其余 PR 路径（`lib/stack/forge`、`lib/review`、`lib/squads/pr-feedback`）的收敛另行处理。

### 7. 插件经宿主自有的命名空间访问这些能力

`ctx.issues` 增加运行的启动、读取、取消，以及完成保留。新增几个宿主自有命名空间，分别暴露执行根（带义务创建、关闭义务、读取控制状态、停止）、交付决定（发起、读取）和 changeset（捕获、检查、读取、发布、合并）。它们和 `ctx.bots` 一样由插件宿主构建，因为对应的 owner 没有模块清单。名称和 schema 在第一个引入它们的工作项里冻结；请求携带幂等键和期望修订号，不带 schema 版本。

它们先声明支持桌面、Web 和移动端。headless 支持要在常驻 Host 上实际跑过之后才声明，与计划第二个切片需要的 `ctx.bots` 一起处理。

**命名空间的实际形态（2026-11-30）。** `ctx.executionRoots` 以插件自己的键（`plugin:<pluginId>:<key>`）创建执行根；插件在某个运行下被调用时，根是该运行的子运行，因此沿用它的身份，停止该运行也会停到根。它按根的修订号用回执关闭义务，停止根下整棵树，并在插件指定的分支上为根申请唯一的工作区 bundle。`ctx.issues.startRun` 以插件身份启动 `agent-task` 或 `agent-team`，`requestKey` 存在运行上：同一个键再次请求时，返回它启动过的那个运行，不论该运行处于什么状态。它的来源是 `plugin`，属于派生来源，所以处于分诊中的 Issue 会拒绝。它挂靠的父运行必须是插件自己仍在进行的根，或插件被调用时所在的运行；工作区必须属于那个根。`holdCompletion` 和 `releaseCompletion` 只作用于插件自己的根。`acceptCompletion` 用某人在该根上批准的验收决定满足根的完成保留：记录下来的决定就是回执，轨迹里记的是做决定的人，插件自己的说法不能代替它。`getProject` 读取 Issue 所属的项目，交付据此判断项目是否暂停。`ctx.deliveryDecisions` 只在插件自己的根上发起决定，答复只通知插件自己的 Bot 安装，事件类型必须在插件的命名空间内。`ctx.changesets` 捕获根的工作区：changeset 的 owner 就是根，之后每次调用都经由根证明归属，返回的视图不含本地路径。评审走宿主的评审关卡，但不启用评审 agent，那是由本人在自己发起的评审里开启的。批准只以“对该 head 作出接受决定的那个人”的身份记录（`approveChangesetFromAcceptance`）。发布按插件代码规划，合并需要再次核对接受决定。与其他命名空间不同，`ctx.changesets` 由 `scm` 模块的 `pluginApi` 贡献提供：内核不能依赖模块，因此 `scm` 补了清单（`lib/scm/module.ts`）。它与 Issue 同步、Squad 共用的 GitHub 仓库与凭据解析器，也从 `lib/squads/pr-feedback/resolvers.ts` 移到 `lib/github/repository-access.ts`，消除了 `scm → squads` 的循环依赖。

### 8. 每个交付只有一个执行 Host

交付在创建时绑定一个执行 Host，该 Host 也是这个交付数据的权威。Host 之间不交接，客户端断线也不会自动切换。在常驻 Host 上，桌面和手机读取现有的伴随同步镜像，写入则发送带期望修订号的 Host 命令。

## 后果

- 今天会把 Issue 移到 `done` 的自动化路径（Agent 工具、插件、工作流节点、MCP 桥、同步）遇到带保留的 Issue 时会被拒绝，需要处理 `acceptance-required`。不带保留的 Issue 行为不变。
- 交付的根可以跨越许多次短运行、保持打开好几天；界面需要说明它为什么还开着。
- 决定不会再因重启而消失；逾期的决定需要在待处理视图里有明显的位置。
- AgentTask 尝试有了结束原因，达到上限的回合在所有地方都不再被报告为成功，不只是在交付里。
- 每次契约变化后都要重建并重新固定插件 authoring kit。
- 这些都不需要 Dexie 版本升级：新字段不建索引，新的事件和中断类型都是现有字段的取值。以后若要加索引，按 `dexie-migration` 流程处理。

## 考虑过的其他方案

- **自定义 Issue 状态，加一套对所有写入方生效的转换引擎。** 否决：它推翻 ADR-0132 的固定列，牵动所有看板、同步和 IM 路径，而交付只需要一条关于 `done` 的规则。
- **用编译成工作流的 Playbook 承载阶段。** 暂不采用：撰写本 ADR 时 ADR-0254 仍是提议，它的 `squad:` 步骤处于休眠，插件也不能发布工作流。Bot 运行已经有持久步骤、钉住的配置和子运行。
- **使用 Squad 自己的审批和交付流水线。** 否决：AgentTask 和 Squad 会各走一套契约，而且 Squad 适配器不能在 Squad 运行之外开 PR。
- **人工决定继续使用 Bot 审批。** 否决：七天上限和到期即拒绝，与可能等待好几天的决定相矛盾。
- **Host 交接、数据迁移和对抗式调用方模型。** 不在本阶段范围内（计划 D03、D04、D17）。
