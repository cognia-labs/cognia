# Evidence ledger: handoff task dispatch gap audit

- Status: verifying
- Lane: deep
- Created: 2026-11-17
- Updated: 2026-12-10
- Related: ADR-0064, ADR-0103, ADR-0137, ADR-0217, ADR-0243, ADR-0252; [probe runner](./2026-11-17-handoff-task-dispatch-gap-audit.probes.mjs); [implementation plan](../plans/2026-11-17-agent-handoff-and-task-dispatch.md)
- Snapshot: `dev@fb987c5115`, macOS arm64, with shared worktree changes. Earlier rounds retain their own baselines.

<!--
Edit by hand; keep the table shapes, because `ledger.mjs check` parses them.
Status: exploring | building | verifying | closed
Lane:   standard | deep
IDs are unique across the whole file. Depends-on / Risk / From cells take
comma-separated IDs. Use "-" for an empty cell.
-->

## Original request

> 帮我分析一下现在的Handoff和任务派发的缺口，看看对各种agent的支持情况，看看差什么功能，或者存在什么问题，并且对照业内的优秀实践

Follow-up, 2026-11-17:

> 哪现在对codex或者claude dekstop等桌面端的支持情况呢

Planning follow-up, 2026-11-17:

> 给出完整的计划

The follow-up requests a reviewable implementation plan, including the user's
multi-desktop client list. It does not authorize product implementation or live
session operations. Current plan source checks use working tree HEAD
`532674905e`; the earlier test runs retain their original snapshot scope.

2026-12-01 追加复查请求

> 帮我分析一下现在的委派、分发之类的缺口，还有比如说从IM委派之类的缺口，看看差什么功能，或者存在什么问题，并且对照业内的优秀实践

## Knowledge

<!--
Prefix → kind: O observation · H hypothesis · G goal/outcome · C constraint
· A assumption · Q open question.
State (O/H/A/C): Observed | Hypothesized | Verified | Contested | Unknown | Invalidated
State (G):       Proposed | Agreed | Revised
State (Q):       Open | Answered
Basis: where it comes from + scope + date, e.g. "sidecar log 2026-10-21, macOS only".
-->

| ID  | Statement                                                                                                                                                                              | State       | Basis                                                                                                                                                                                   | Depends on |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| G1  | Audit current Handoff, dispatch, agent support and industry practices; deliver prioritized evidence, without product implementation.                                                   | Agreed      | User request, 2026-11-17, Asia/Shanghai.                                                                                                                                                | -          |
| G2  | Produce a complete implementation plan covering dispatch defects and all supplied desktop clients, with dependencies, acceptance, migration and rollback.                              | Agreed      | User follow-up “给出完整的计划”, 2026-11-17; proposal artifact linked above.                                                                                                            | G1         |
| C1  | Preserve shared changes; do not send real work to providers or mutate user sessions.                                                                                                   | Verified    | Task scope and dirty checkout, 2026-11-17.                                                                                                                                              | -          |
| O1  | Handoff spans transcript export, Codex App snapshots, cross-host tickets, delegation and Squad child runs.                                                                             | Verified    | Current owning source under lib/chat, lib/thread-handoff, lib/execution and lib/squads, 2026-11-17.                                                                                     | -          |
| H1  | A broad integration catalog conceals different control, definition and continuation semantics.                                                                                         | Verified    | 41 catalog runtime entries / 44 presets; dispatch and continuation probes plus owning manifests, 2026-11-17.                                                                            | O1         |
| H2  | Some apparent missing features are intentionally safe contextual continuation or explicit protocol limits.                                                                             | Verified    | Contextual cross-host tickets; capability-gated native resume; inherited authority and deadline enforcement in the real manager, 2026-11-17.                                            | O1         |
| O2  | Renderer cancel lacks the CLI's root-owner fence; collect reads the result before personal-visibility filtering without a root-owner fence.                                            | Verified    | Isolated handler probes; real dispatch/cancel registries with executor and visibility collaborators mocked, 2026-11-17.                                                                 | O1         |
| O3  | External subagent dispatch drops toolsEnabled and child definition restrictions; some inherited canonical restrictions are independently defended downstream.                          | Verified    | Boundary probes and source trace through permission-ceiling.ts and run-authority.ts, 2026-11-17.                                                                                        | O1         |
| O4  | Foreground whole-attempt retry can repeat a tool-capable effect after a transient lost acknowledgement.                                                                                | Verified    | Deterministic injected-effect counter = 2; dispatch-run.ts only applies the non-idempotent guard to background runs, 2026-11-17.                                                        | O1         |
| O5  | Cross-host requirements can select the wrong deployment and omit historical tasks/plans/checkpoints and external runtime provenance.                                                   | Verified    | Three orchestrator probes with injected messages/deployments and source session state, 2026-11-17.                                                                                      | O1         |
| O6  | CLI subagent runner accepts externalPresetId but continues using the parent's backend.                                                                                                 | Verified    | Real CLI runner with capture collaborator replaced; discovery and child-config source traced, 2026-11-17.                                                                               | O1         |
| O7  | A2A paused task states become successful generic turn results; the child launcher maps successful external results to completed.                                                       | Verified    | Real A2A mapper plus BaseProtocolAdapter collector probes; child launcher source trace, 2026-11-17.                                                                                     | O1         |
| H3  | A missing Cognia Desktop adapter implies Claude has no official Desktop handoff entry point.                                                                                           | Invalidated | User-supplied primary link verified against the official Deep Link article and CLI/Desktop references, 2026-11-17. This inference is rejected; no implementation decision relies on it. | -          |
| O8  | Claude documents new-task Deep Links and native local CLI-to-Desktop session continuation, with different platform and authentication limits.                                          | Verified    | Official sources linked in the correction section; documentation verification only, 2026-11-17.                                                                                         | -          |
| O9  | Cognia has not wired these public Claude task/session entry points into its current handoff actions.                                                                                   | Verified    | Targeted source searches in native/chat/navigation, frontend actions, CLI agent code and integration packages, 2026-11-17; internal claude://message events excluded.                   | -          |
| O10 | Public desktop task drafts and eligible native continuation exist across more clients than Claude; Zed also documents importing configured agents' threads over ACP.                   | Verified    | Official Codex, Cursor, VS Code, Qoder and Zed sources read on 2026-11-17; detailed evidence matrix below.                                                                              | -          |
| O11 | Cognia's current desktop handoff wiring is narrower than those upstream contracts; MCP projection, file opening and hosted CLI execution are separate existing paths.                  | Verified    | Exact URL/flag searches plus current handoff actions, Codex bootstrap, editor.ts and MCP adapters, 2026-11-17.                                                                          | -          |
| O12 | Windsurf evidence is an unversioned user report; Cursor cloud links have account and unresolved reliability caveats; OpenCode has an open regression report and an unmerged closed PR. | Verified    | Original upstream issue/forum threads and GitHub REST snapshots read on 2026-11-17. These establish evidence limits, not local runtime acceptance.                                      | -          |
| Q1  | Which provider, native-shell and multi-host acceptance claims are reproducible without live accounts?                                                                                  | Answered    | Local source and isolated tests establish listed boundaries; real provider, native shell, paired-host and device acceptance remain outside this audit.                                  | -          |
| G3  | 核查当前委派、分发和 IM 发起缺口，对照产品和协议的官方实践。                                                                                                                           | Agreed      | 2026-12-01 用户请求。                                                                                                                                                                   | G1         |
| O13 | Direct 后台委派已接线，手动升级普通固定身份 run 可留下空委派。                                                                                                                         | Verified    | 2026-12-01，实际 handler、持久层和合成 IndexedDB 复现。                                                                                                                                 | -          |
| O14 | IM 派发先写会话与 responder，自动启动缺完整 session，简报草稿批准与 Squad 启动分离。                                                                                                   | Observed    | 2026-12-01，技能、启动契约、队列和审批源码。                                                                                                                                            | -          |
| O15 | 通用批准及拒绝可结束人工交接的 interrupt，但未执行清除人工接管。                                                                                                                       | Verified    | 2026-12-01，两个执行控制探针，assignee 写入为可观察替身。                                                                                                                               | -          |
| O16 | 续跑旧尝试和最终投递有不同状态来源，跨渠道迁移仍有部分提交路径。                                                                                                                       | Observed    | 2026-12-01，独立只读复核和 owning source。                                                                                                                                              | -          |
| O17 | 多个现有套件通过，两个套件的 14 个原始失败可由诊断夹具解释。                                                                                                                           | Verified    | 2026-12-01，原用例 467 通过、14 失败，夹具诊断 25 通过。                                                                                                                                | -          |
| O18 | 官方资料明确展示 IM 发起、身份和任务分离、线程绑定规划、持久执行及中断状态。                                                                                                           | Verified    | 2026-12-01，读取本次对照表中的官方来源。                                                                                                                                                | -          |
| G4  | 对当前委派、分发及从 IM 发起的链路做对抗性复查，补充上一轮遗漏。                                                                                                                       | Agreed      | 2026-12-01 用户追问。                                                                                                                                                                   | G3         |
| O19 | IM 控制标识、同卡决策和 issue 确认存在可复现的失效。                                                                                                                                   | Verified    | 2026-12-01，实际投影、控制、审批和 issue 回调的本地探针。                                                                                                                               | -          |
| O20 | Host 旧租约可覆盖新租约，合法的跨 Host 接受证明可在本地过期后被拒。                                                                                                                    | Verified    | 2026-12-01，两次领取和 handoff 状态机的 IndexedDB 探针。                                                                                                                                | -          |
| O21 | 当前已具备经 IM 确认建 Issue 和从 Issue 卡发起运行的路径。                                                                                                                             | Observed    | 2026-12-01，读到已接线的 issues.create、issue_action 和 startIssueRun。                                                                                                                 | -          |
| G5  | 研究 IM 委派长时间等待和其他极端情况，形成产品行为和故障验收矩阵。                                                                                                                     | Agreed      | 2026-12-01 用户追加请求。                                                                                                                                                               | G3, G4     |
| O22 | 长等待同时经过执行时钟、等待者、持久中断、投递能力和入站补偿边界。                                                                                                                     | Observed    | 2026-12-01，实际 Direct、Approval、History 和交付代码。                                                                                                                                 | -          |
| O23 | 启动前的 Workflow 审批回执可持久恢复，运行中提问和工具审批的续体仍依赖内存。                                                                                                           | Observed    | 2026-12-01，独立源码复核，核对收口、状态和恢复入口。                                                                                                                                    | -          |
| G6  | 从长等待验收表逆查竞态、跨端等待和多会话故障，找出新增缺陷。                                                                                                                           | Agreed      | 2026-12-01 用户要求做进一步对抗性审查。                                                                                                                                                 | G5         |
| O24 | 已取消等待、已停止 Goal 和被重领入站任务分别可产生晚到输出或错终态。                                                                                                                   | Verified    | 2026-12-01，实有等待、Goal、入站队列的合成探针。                                                                                                                                        | O22        |
| O25 | 跨端计划审批显示、Workflow 回执清理、永久错误和过期按钮分流有不一致。                                                                                                                  | Verified    | 2026-12-01，独立实际调用路径及 fake IndexedDB 探针。                                                                                                                                    | O23        |
| O26 | 跨会话积压、排队静音、通知期限和发件人转接均可导致出站结果错乱。                                                                                                                       | Verified    | 2026-12-01，独立真实 runner、假时钟或模拟传输验证。                                                                                                                                     | -          |
| G7  | 在当前 dev 上逐项复查 52 条编号问题与相邻能力缺口。                                                                                                                                    | Agreed      | 2026-12-02 用户要求复查。                                                                                                                                                               | G6         |
| O27 | 41 条原问题获本轮本地行为证据；其余 11 条仍由当前生产调用链支持；没有确认已修的编号项。                                                                                                | Verified    | 2026-12-02，HEAD 与远端 dev 均为 ada34cfab6；48 个观察性探针及仓库原用例。                                                                                                              | G7         |
| O28 | 最近的语音委派、账号同步租约、CLI 工具限制和 Issue 数据修复涉及相邻路径，未替代已审查问题的结算或路由入口。                                                                            | Observed    | 2026-12-02，对照提交 diff、生产调用者与定向探针。                                                                                                                                       | G7         |
| G8  | 复查当前 Handoff、任务派发及各类 Agent 的支持，给出缺口和行业对照。                                                                                                                    | Agreed      | 2026-12-10 用户请求，沿用同一审计。                                                                                                                                                     | G1         |
| O29 | 提交已修复多项旧问题，12 月 2 日的开放计数不能沿用。                                                                                                                                   | Verified    | 当前 DB、CLI、Renderer、A2A 和 IM 定向回归及相关提交。                                                                                                                                  | G8         |
| O30 | 跨 Host Codex offer 丢失可用于匹配目标引擎的来源信息。                                                                                                                                 | Verified    | 本地 offer 探针及目标 import 元数据，2026-12-10。                                                                                                                                       | G8         |
| O31 | 外部 child 可进入 waiting，却没有该 job 的停止句柄和协议答复入口。                                                                                                                     | Verified    | 本地停止探针及生产 interrupt 消费者追踪，2026-12-10。                                                                                                                                   | G8         |
| O32 | 已批准的 IM 草稿在 Squad 启动拒绝或异常后重试只返回原投递回执。                                                                                                                        | Verified    | 真实审批逻辑和 fake IndexedDB，注入两种启动结果，2026-12-10。                                                                                                                           | G8         |
| O33 | 安装目录含 41 个 runtime、44 个 preset，能力须按协议、版本及 Host 核对。                                                                                                               | Verified    | 实时目录计数、适配器注册与 capability manifest，2026-12-10。                                                                                                                            | G8         |
| O34 | 现有产品支持多个明确入口，尚缺跨入口一致的等待、控制和交付状态。                                                                                                                       | Observed    | 执行控制、IM 命令表、产品入口与行业协议源码对照，2026-12-10。                                                                                                                           | G8         |
| O35 | 人工交接已尝试暂停及停止子任务，控制失败时仍可确认接管。                                                                                                                               | Verified    | 真实 Handoff 与运行控制、本地失败注入，2026-12-10。                                                                                                                                     | G8         |
| G9  | 对现有 Handoff、任务派发和 Agent 支持结论做对抗性审查。                                                                                                                                | Agreed      | 2026-12-10 追加请求。                                                                                                                                                                   | G8         |
| C2  | 本轮不调用外部 Agent CLI。                                                                                                                                                             | Verified    | 用户明确约束，复审使用会话内审查与本地测试。                                                                                                                                            | G9         |
| O36 | Codex App 和跨 Host 的实际负载都会重新引入已清理上下文。                                                                                                                               | Verified    | ADV01，两条实际生产构造入口，独立审查与隔离测试。                                                                                                                                       | G9         |
| O37 | 目标导入、人工交接和交还已有独立提交的失败窗口。                                                                                                                                       | Verified    | ADV02–03，真实状态机、Fake IndexedDB 与注入失败。                                                                                                                                       | G9         |
| O38 | 旧引用会推广无关任务。A2A 等待身份和离线完成产物可在恢复中丢失。                                                                                                                       | Verified    | ADV04–06，本地命令、插件、协议适配器探针。                                                                                                                                              | G9         |
| O39 | HostState retry、手机恢复、IM 派发和控制存在额外静态失败路径。                                                                                                                         | Observed    | ADV07–11，独立源码审查与主会话交叉确认。                                                                                                                                                | G9         |

## Problem frame

Map each user-visible transfer and dispatch path to its real executor, authority,
context, lifecycle and result-delivery contract. Distinguish implemented source,
locally reproduced defects, intentional limitations and unverified live behavior.
This dated cross-cutting audit is separate from the open multi-agent convergence
implementation ledger and the narrower sidechat audit. No production fixes or
live account operations are requested (G1, C1). Success is a support matrix,
reproducible findings and prioritized recommendations with primary references.
The G2 follow-up adds a source-accurate implementation plan without changing that
product execution boundary.

<!-- One paragraph: the problem we are choosing to solve now, the outcome that
would show it is solved, and what is explicitly out of frame. Cite IDs. -->

## Complexity profile

<!-- Rating: low | medium | high | unknown. "unknown" is a valid answer; say what
would resolve it. Never sum these into a score. -->

| Dimension    | Rating | Why / what would resolve it                                                                          |
| ------------ | ------ | ---------------------------------------------------------------------------------------------------- |
| scale        | high   | Multiple renderer, CLI, sidecar, Rust and protocol paths.                                            |
| technical    | high   | Continuation fidelity, async ownership and external harness boundaries.                              |
| coupling     | high   | Run journal, permissions, providers, outbox, workspaces and host placement.                          |
| requirement  | low    | Analysis and comparison; implementation is outside scope.                                            |
| verification | high   | Local tests can falsify contracts; live agent and paired-host acceptance need separate environments. |
| risk         | medium | Read-only product audit; false support/security claims would mislead remediation.                    |

## Risks

<!-- ID prefix R. Severity: low | medium | high. Source: how the risk was found (catalog,
ADR-NNNN, git history, lens:STRIDE, reviewer, incident memory, …). Claim: the
property the design promises. Refuted by: the observation that would prove the
claim false. -->

| ID  | Risk (impact)                                                      | Severity | Source                                           | Claim                                                                 | Refuted by                                                                   |
| --- | ------------------------------------------------------------------ | -------- | ------------------------------------------------ | --------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| R1  | Incorrect agent support claims                                     | high     | Catalog and capability boundaries                | Registration is distinguished from execution and native continuation. | A listed route has no production caller or ignores required capabilities.    |
| R2  | Lost context, authority widening or duplicate side effects         | high     | STRIDE and failure-injection lens                | Findings trace real boundaries and safe failure behavior.             | A synthetic caller can cross ownership or a retry repeats an unsafe attempt. |
| R3  | Unsupported reliability claims                                     | medium   | Async lifecycle and recovery                     | Restart, cancel and delivery semantics are assessed separately.       | A process-local result vanishes or cancellation has no ownership fence.      |
| R4  | Misleading industry comparison                                     | medium   | Primary-source research                          | Comparisons identify applicable mechanisms and product scope.         | A framework feature is assumed to be a drop-in Cognia capability.            |
| R5  | IM 委派获得错误的目标、身份或控制面。                              | high     | ADR-0252、独立复核、run-control                  | 用户选择和授权限定到同一稳定任务和回报目的地。                        | 本人提升留下空任务，获准用户可选错任务，或接手人无法接管。                   |
| R6  | 完成、批准及派发回执与持久效果不一致。                             | high     | 队列与恢复源码，Slack Events、Temporal           | 恢复后每个效果可对账，运行和交付状态可区别。                          | 批准后不启动，回执丢失造成重复外部效果，或者续跑成功但父任务不收敛。         |
| R7  | 审批失效或错误确认使已取消工作再次开始，或重复建立同一任务。       | high     | Workflow、Issue、运行投影代码与独立复核          | 单一意图只产生一个持久决定和一个对应效果。                            | 已取消卡仍能启动，合法标识被替换，或者同时提交产生两条。                     |
| R8  | 跨 Host 在超时、重领或并发保存后丢失会话进度，或无法对账远端运行。 | high     | 租约、票据及量化状态机独立复核                   | 决定按有效租约和同一 transcript 版本落库，未知结果可恢复对账。        | 旧回执覆盖新领取，已接受目标永久冻结，或导入错误工作区。                     |
| R9  | 长等待使用户答复或撤销被误译、转路由或失去控制入口。               | high     | 独立复核、入站补偿、审批时钟与控制状态机         | 意图和待决请求按原任务、操作与期限关联，迟到或离线有明确反馈。        | 过夜回复启动新任务、停止只存历史、列表过期选择了新任务。                     |
| R10 | 人等待占住运行资源，或者转跨端后等待状态无法恢复。                 | high     | Direct capture、quiet-hours、持久中断与 Temporal | 可安全暂停的长等待释放运行槽，查得到等待原因、期限及恢复动作。        | 已过期卡延迟送达仍可见批准，重启后出现无活等待者的待办。                     |
| R11 | 已提交的取消、接受和终态被迟到处理覆盖。                           | high     | 执行运行、入站队列和卡片回执源码与独立复核       | 停止、过期检查和结果写入共用同一任务、代次与状态条件。                | 旧执行器终结新领取，或同一次复审显示相反决定。                               |
| R12 | 长积压影响其他会话，过期或已静音投递被送出。                       | high     | 出站 due window、发送信号量和通知保留机制        | 会话之间保持公平，到发送边界时检查当前通知期限、意图和控制状态。      | 一条未知回执堵住另一机器人，静音后早已排队的发送仍越过边界。                 |
| R13 | 摘要和快照交接丢失执行器身份。                                     | high     | ADR-0268 与跨 Host offer、import。               | 目标可识别源引擎，并由用户确认适配目标或降级。                        | Codex offer 与普通 Cognia offer 无法用引擎信息区分。                         |
| R14 | 已批准或已等待的任务失去后续操作。                                 | high     | A2A child 停止注册、IM 草稿审批。                | 状态可查询，后续动作可幂等执行并对账。                                | 已等待的 child 无法停止，或已批准的 brief 缺实际运行。                       |
| R15 | 历史可见性和已清理上下文在交接时失真。                             | high     | ADV01，实际快照与 seed。                         | 目标只使用当前允许带走的上下文。                                      | 同一合成旧消息仍进入目标快照或 seed。                                        |
| R16 | 跨阶段操作无一致的所有权或幂等收据。                               | high     | ADV02–11，状态机和派发入口。                     | 任意阶段失败后能按原任务复查并恢复。                                  | 冻结孤儿、重复接管、错误任务或无法控制。                                     |

## Verification obligations

<!-- ID prefix V. Risk: the R id(s) this obligation discharges.
Independence: self | subagent | fresh-reviewer | tool | other-model | human | real-env
Status: planned | passed | failed | blocked | waived
Evidence: command + result excerpt, commit, or artifact path — not "should pass".
Coverage: which conditions the evidence covers (and which it does not). -->

| ID  | Risk              | Method                                                                                                                                     | Independence   | Evidence                                                                                                                                                                                         | Coverage                                                                                                                                        | Status  |
| --- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| V1  | R1                | Trace source entry points, runtime catalog and capability negotiation.                                                                     | tool           | Catalog parsed: 41 runtime entries, 44 presets, 29 ACP runtime entries; register.ts and package manifests checked.                                                                               | Current working tree; registration and static semantics, no live certification.                                                                 | passed  |
| V2  | R2                | Run focused existing suites and account-free adversarial probes.                                                                           | tool           | Baseline: 258 passed, 2 failed / 7 suites; boundary suites: 184 passed / 8 suites; probes: 15 passed / 5 fixtures. Commands and limits below.                                                    | Synthetic inputs, real owning functions; collaborators explicitly replaced. Existing baseline has two authority failures.                       | passed  |
| V3  | R3                | Inspect run ownership, retry, cancel, outbox and recovery call paths.                                                                      | tool           | Renderer/CLI comparison, background recovery guards, job controls, manager authority/budget and A2A mapper/collector traced.                                                                     | Source and local fault injection; no real restart or paired-host acceptance.                                                                    | passed  |
| V4  | R4                | Read current primary documentation for handoffs, durable execution and agent protocols.                                                    | tool           | OpenAI Agents SDK, Claude Code, LangGraph, ACP v1 and A2A current official pages read; references below.                                                                                         | Comparison as of 2026-11-17; not an endorsement or adoption decision.                                                                           | passed  |
| V5  | R1, R2            | Validate ledger, probe syntax, formatting and scoped lint.                                                                                 | tool           | node --check passed; scoped ESLint exited 0; Prettier formatted both artifacts; ledger --final: 0 errors / 0 warnings.                                                                           | Only this task's audit files.                                                                                                                   | passed  |
| V6  | R1, R4            | Re-enter upstream capability discovery after the user's Claude Deep Link correction; distinguish the official contract from Cognia wiring. | tool           | Official Deep Link article dated 2026-06-30, CLI reference --desktop and Desktop local-session continuation sections read; targeted source search finds no corresponding handoff implementation. | Documentation/source review only; no App launch or native session transfer.                                                                     | passed  |
| V7  | R1, R4            | Verify the pasted multi-desktop list against primary docs, original reports, PR merge state and current owning Cognia modules.             | tool           | Official docs and their owning source checked; OpenCode #55106 open / #54187 closed and merged=false; Cursor full discussion read; Windsurf #283 and OpenChamber source inspected.               | Documentation and source acceptance only. Desktop/version/account acceptance remains X1.                                                        | passed  |
| V8  | R1, R4            | Validate the implementation proposal against current owners, local links, goal/acceptance/work-package coverage and ledger structure.      | tool           | Proposal has 7 valid local links, 6 goals, 16 acceptance IDs, 15 work packages, 8 phases and balanced code fences; runtime catalog recounted as 41/44/29; ledger --final: 0 errors / 0 warnings. | Documentation/source validation only. Prior test results were not rerun on the plan snapshot; no production implementation or client operation. | passed  |
| V9  | R1, R2, R5, R6    | 核对 IM 命令、连接器、委派及跨 Host 生产调用链，并独立复核失败路径。                                                                       | subagent       | 同 head 的命令、身份、审批、路由和交付源码交叉核对。                                                                                                                                             | 入口接线和源码级条件。                                                                                                                          | passed  |
| V10 | R5, R6            | 运行 IM、分发、卡片、handoff 和 A2A 现有测试。                                                                                             | tool           | 20 套件共 467 通过、14 失败。复制两个失败套件诊断夹具后，25 项均通过。                                                                                                                           | 现有回归和夹具差异，原套件失败仍开放。                                                                                                          | failed  |
| V11 | R2, R5            | 用真实命令、身份校验、运行状态和控制处理验证空委派及交接决策。                                                                             | tool           | 3 个合成探针通过，观察到预期缺口。                                                                                                                                                               | 本地 IndexedDB 与部分协作者替身。                                                                                                               | passed  |
| V12 | R3, R5, R6        | 受控飞书/Slack 租户及双客户端演练，含重投、审批失败、离线和 Host 重启。                                                                    | real-env       | 尚未操作真实租户或触发外部发送。                                                                                                                                                                 | 线上授权、交付与恢复行为。                                                                                                                      | planned |
| V13 | R4                | 用厂商及协议的当前官方资料复核比较项。                                                                                                     | tool           | 核对 OpenAI、GitHub、Linear、OpenClaw、Slack、飞书、Temporal 与 A2A。                                                                                                                            | 已公开契约。                                                                                                                                    | passed  |
| V14 | R5, R6, R7, R8    | 交叉复查 IM 投影、审批、分发队列、Handoff 和 Squad 结果的业务契约。                                                                        | subagent       | 两个独立只读 reviewer 的发现经实际入口、状态和反例复核。                                                                                                                                         | 源码可达性与故障条件。                                                                                                                          | passed  |
| V15 | R5, R6, R7, R8    | 用合成事件、时钟及本地 IndexedDB 验证新发现。                                                                                              | tool           | 8 个隔离探针套件、9 项通过。                                                                                                                                                                     | 8 个缺陷，包含执行边界及可控替身。                                                                                                              | passed  |
| V16 | R7, R8            | 回归运行已有审批、路由、呈现、Issue 及 Host/Session handoff 套件。                                                                         | tool           | 9 套件，8 套件 156 项通过，Workflow approval handler 原套件在模块初始化时报循环依赖错误。                                                                                                        | 定向现有回归。                                                                                                                                  | failed  |
| V17 | R5, R7, R8        | 从真实 IM 卡点击及跨 Host 断网恢复演练。                                                                                                   | real-env       | 仅本地源码与探针，尚未模拟真实租户和跨 Host 报文。                                                                                                                                               | 平台行为和用户可恢复性。                                                                                                                        | planned |
| V18 | R5, R7, R9, R10   | 独立复核等待、续体、卡片超期、断线补收和用户可回查路径。                                                                                   | subagent       | 确认 ask_user 语义、三个工具审批时钟、Telegram 回退和 Workflow 正例。                                                                                                                            | 源码和触发条件。                                                                                                                                | passed  |
| V19 | R9, R10           | 用合成时钟、投递替身和本地 DB 模拟超期、迟到与错会话。                                                                                     | tool           | 5 个隔离套件、6 项观察性断言通过。                                                                                                                                                               | 决策边界和已接线调用路径。                                                                                                                      | passed  |
| V20 | R9, R10           | 用真实 IM 租户、多个客户端和 Host，验证过夜、周末、离线停止和权限变更。                                                                    | real-env       | 本轮只做本地验证和平台文档对照。                                                                                                                                                                 | 原生投递、断网重启及跨端交互。                                                                                                                  | planned |
| V21 | R9, R10           | 运行定向已有回归。                                                                                                                         | tool           | 主轮 10 套件 380 项通过，独立复核的 5 套件 221 项通过，部分重叠。独立轮的额外 Workflow 套件仍因原测试初始化错误未执行。                                                                          | 当前仓内回归。                                                                                                                                  | failed  |
| V22 | R9, R10, R11, R12 | 独立复核持久审批、运行取消、入站重领、延迟队列与发件预检。                                                                                 | subagent       | 两位独立 reviewer 核对实际调用链，主轮核对 Goal、工作流节点和入站持久化。                                                                                                                        | 真实代码可达性及触发条件。                                                                                                                      | passed  |
| V23 | R11, R12          | 隔离注入停止、确认失败、过期清理、lease 竞争、积压和 mute 并运行现有回归。                                                                 | tool           | 主轮 9 个现有套件 375 项通过，主轮 6 个观察性探针及两组各 4 个独立探针均通过。                                                                                                                   | 本地持久层、模型或平台替身。                                                                                                                    | passed  |
| V24 | R9, R11, R12      | 在真实租户同步操作桌面和 IM、重启 Host、失联窗口及转接发件人。                                                                             | real-env       | 本轮未触发真实投递。                                                                                                                                                                             | 用户看到的状态、实际送达与恢复。                                                                                                                | planned |
| V25 | R2, R11, R12      | 在远端同基线复跑观察性探针和关键用例，逐条核对其余生产分支。                                                                               | tool           | 48 个探针通过。41 条有当前本地行为证据，另外 11 条有生产源码证据。见 2026-12-02 复查。                                                                                                           | 隔离持久层、受控时钟和平台边界；不覆盖真实 IM 或两 Host。                                                                                       | passed  |
| V26 | R2, R5, R7        | 定向运行相关仓库原 Jest 套件。                                                                                                             | tool           | 23 个套件，19 通过、4 失败，822 项通过、16 项失败。一个失败套件在模块初始化退出。                                                                                                                | 已有失败；真实平台验收见 V24。                                                                                                                  | failed  |
| V27 | R1, R5, R8        | 核对当前入口、目录、能力协商和近期修复提交。                                                                                               | tool           | 41/44；ef27cda88a、7aa2ea0aeb、56a29897ad、a47bf0ca21。                                                                                                                                          | 源码和配置层，没有逐预设实跑。                                                                                                                  | passed  |
| V28 | R13, R14          | 故障注入检查 Codex offer、A2A waiting、IM 草稿后续启动与人工接管。                                                                         | tool           | 4 套件、5 个观察性探针通过，缓存命令见本轮结尾。                                                                                                                                                 | 实际构造器、持久层及控制，provider 和 Squad launch 用替身。                                                                                     | passed  |
| V29 | R4, R9            | 读取行业官方文档并匹配到当前能力缺口。                                                                                                     | tool           | OpenAI Agents SDK、Claude、A2A、ACP、LangGraph、Linear，见本轮对照表。                                                                                                                           | 公开机制及产品边界。                                                                                                                            | passed  |
| V30 | R2, R5, R7, R8    | 原样运行定向 Jest 回归。                                                                                                                   | tool           | 42 套件，40 通过、2 失败，1160 项通过、13 项失败。                                                                                                                                               | 四批不重叠；SDK child authority 两项及 Bus axis routing 十一项。                                                                                | failed  |
| V31 | R8, R13, R14      | 真实桌面、移动、双 Host、A2A 服务和 IM 租户验收。                                                                                          | real-env       | 本轮只用本地源码、单测、模拟 IO 与官方资料。                                                                                                                                                     | 实机登录、断网、重启和真实回送。                                                                                                                | blocked |
| V32 | R13, R15, R16     | 会话内 fresh-context 反证并核对 owning source。                                                                                            | fresh-reviewer | 三份独立审查与主会话确认，见 ADV01–11。                                                                                                                                                          | 验证调用链。未证明线上时序及平台效果。                                                                                                          | passed  |
| V33 | R14, R15, R16     | 复跑上轮及新增故障注入。                                                                                                                   | tool           | 旧探针 5 项、新探针 9 项通过，均为复现。                                                                                                                                                         | 隔离数据库、adapter 替身与测试时序。                                                                                                            | passed  |
| V34 | R14, R15, R16     | 原样运行相邻回归套件。                                                                                                                     | tool           | 12 套件、275 项通过。                                                                                                                                                                            | Handoff、delegation、IM recovery 与 A2A。                                                                                                       | passed  |
| V35 | R15, R16          | 在真实双 Host、移动端与平台账号演练交接、撤回及乱序。                                                                                      | real-env       | 本轮使用源码、受控本地故障和现有回归。                                                                                                                                                           | 生产 HostState 换代、UI、租户和外部任务。                                                                                                       | blocked |

## Decisions

<!-- ID prefix D. Based on: only the IDs this decision ASSUMES still hold (if one is
later Invalidated, the decision reopens). Name ruled-out hypotheses in the
Decision text, not here.
Action: implement | spike | diagnose | experiment | harden | escalate | scope-down | stop | ship
Reversal trigger: the new evidence that would reopen this decision. -->

| ID  | Date       | Decision                                                                                                                                                                                                                                   | Action   | Based on                                              | Reversal trigger                                                                                |
| --- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| D1  | 2026-11-17 | Diagnose all transfer classes before recommending consolidation; compare by contract, not naming.                                                                                                                                          | diagnose | G1, C1, O1                                            | New owning source or contradictory reproduction.                                                |
| D2  | 2026-11-17 | Preserve canonical authority and budget protection in the assessment; do not report missing dispatch option fields as a universal bypass.                                                                                                  | diagnose | H2, O3                                                | A full manager reproduction defeats the inherited protection.                                   |
| D3  | 2026-11-17 | Recommend repairing owner fences, retry safety and definition fidelity before expanding the agent catalog. Product implementation is a separate increment.                                                                                 | diagnose | G1, O2, O3, O4, O5, O6, O7                            | New source or corrected reproduction changes a finding.                                         |
| D4  | 2026-11-17 | Correct the Desktop assessment and prefer official new-task links and eligible native session handoff before considering UI automation for those operations. Keep lifecycle control and generic transcript import separate.                | diagnose | G1, O8, O9                                            | Upstream contract changes or a production Cognia adapter is found.                              |
| D5  | 2026-11-17 | Extend the assessment to operation-specific client adapters; prioritize documented task-draft links, separately qualify native continuation, and keep issue-only links conditional. Reuse existing handoff/context modules.                | diagnose | G1, O8, O10, O11, O12                                 | A changed official contract or real-client conformance evidence changes an operation's support. |
| D6  | 2026-11-17 | Deliver a phased implementation proposal: preserve canonical run/ticket owners, repair evidenced boundaries first, and separately qualify draft delivery, native continuation, control and return. No product implementation is performed. | diagnose | G2, C1, O1, O2, O3, O4, O5, O6, O7, O8, O10, O11, O12 | Current source changes or client conformance evidence invalidate a proposed boundary.           |
| D7  | 2026-12-01 | 优先修复任务身份、卡片控制与可恢复交付，然后验证飞书单任务旅程。复用运行、审批和投递模型。                                                                                                                                                 | diagnose | G3, O13, O14, O15, O16, O18                           | 当前实现、实际租户验收或用户首选场景推翻所依赖的边界。                                          |
| D8  | 2026-12-01 | 将单次审批、稳定控制引用和 Host 回执对账加入试点验收，保留现成 Issue 发起与执行入口。                                                                                                                                                      | diagnose | G4, O19, O20, O21                                     | 当前运行或相关源码变动推翻相应探针，或真实租户表现不同。                                        |
| D9  | 2026-12-01 | 先把等待和晚到决策做成同一任务可查询、可重发、可拒绝的状态，再由接入能力决定采用哪种卡片或执行器。复用现有持久工作流审批作为正例。                                                                                                         | diagnose | G5, O22, O23                                          | 真实端到端证据改变故障边界或用户选择不同的长任务范围。                                          |
| D10 | 2026-12-01 | 将已确认停止、过期、传输失败和未知结果区别落账，对任务、回执和队列结算增加同代次条件。将跨会话公平和发前重检纳入 IM 试点。                                                                                                                 | diagnose | G6, O24, O25, O26                                     | 更新后的生产路径或真实租户故障注入推翻约束。                                                    |
| D11 | 2026-12-02 | 保留 52 条问题的开放状态与原优先级。以持久状态转换和取消、审批、投递边界作为修复验收起点。                                                                                                                                                 | diagnose | G7, O27, O28                                          | 修复提交应同时消除对应反例并通过正常路径回归。                                                  |
| D12 | 2026-12-10 | 以当前回归更新高影响旧问题。优先处理等待任务控制、IM 启动回执和引擎契约。                                                                                                                                                                  | diagnose | G8, O29, O30, O31, O32, O33, O35                      | 实际目标复用正确引擎，且停、答、重试和结果投递能按同一任务对账。                                |
| D13 | 2026-12-10 | 修订审计优先级，先处理上下文边界和所有权、重放，再补完整任务能力。                                                                                                                                                                         | diagnose | G9, O36, O37, O38, O39                                | 成功语义在目标、用户控制面及故障恢复三处对账。                                                  |

## Residual risks

<!-- ID prefix X. From: the R / V / H / M ids this residual comes from.
What is still not known or not verified after this round. No invented
percentages. Status: open | accepted | closed. "accepted" needs the user. -->

| ID  | Residual                                                                                                                                | From     | Why still open                                                                                                                  | Next action                                                                             | Status |
| --- | --------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------ |
| X1  | Real provider, native UI, mobile and two-host transfer acceptance is unmeasured.                                                        | R1, R3   | No live accounts or user sessions were exercised for this analysis.                                                             | Run a contract matrix per runtime/version/host using disposable workspaces.             | open   |
| X2  | Two baseline plugin dispatch tests fail with authority_unavailable.                                                                     | V2       | The current unchanged source and test fixture disagree about Host authority; source/regression cause was not fixed in an audit. | Repair and rerun the two named baseline tests without weakening authority checks.       | open   |
| X3  | Boundary probes replace executor/network/visibility collaborators, so they do not prove remote intrusion or live provider side effects. | R2, V2   | Intentionally account-free, isolated evidence.                                                                                  | Add end-to-end tests for parent ownership, child-only policy and lost acknowledgements. | open   |
| X4  | Final artifact syntax, lint, format and ledger checks completed.                                                                        | V5       | No remaining artifact-check blocker.                                                                                            | Re-run if either audit file changes.                                                    | closed |
| X5  | 两个原始回归套件仍有 14 个失败。                                                                                                        | V10      | 测试替身缺新导出或依赖旧授权默认。                                                                                              | 在有代码变更的阶段修复原夹具，覆盖默认草稿与显式授权。                                  | open   |
| X6  | 飞书和 Slack 的真实入口、审批及重启交付未验收。                                                                                         | V12      | 本轮验证限定在源码与隔离测试。                                                                                                  | 用受控租户和 Host 故障演练验证原话题、重复事件与交付结果。                              | open   |
| X7  | Workflow approval handler 原套件因循环初始化未执行。                                                                                    | V16, V21 | 原始 fixture 的 pass-through mock 触发 CONNECTOR_DELIVERY_DENIED_CODE 初始化错误。                                              | 解决原套件循环，重跑全部现有审批用例。                                                  | open   |
| X8  | 跨 Host、飞书真实卡片及消息顺序效果未实机验证。                                                                                         | V17      | 本轮只用本地合成输入和受控故障。                                                                                                | 两个测试 Host 和受控租户中执行表内的故障注入验收。                                      | open   |
| X9  | 真实 IM 的发卡过期、灰度权限、客户端晚到回调和网络故障尚未注入。                                                                        | V20      | 仅验证本地拥有的逻辑。                                                                                                          | 在受控租户跑长等待交互和状态对账矩阵。                                                  | open   |
| X10 | 本地模拟证明正常入口的竞态条件，真实 IM 投递、Host 竞态和平台 UI 尚未验收。                                                             | V24      | 测试使用假时钟、IndexedDB 及合成客户端，部分结果基于源码。                                                                      | 在受控租户和至少两个客户端重复长等待验收旅程。                                          | open   |
| X11 | 定向既有测试仍有 16 项失败和一次套件模块加载失败。                                                                                      | V26      | 四套件均有前轮同类失效记录，本轮原测试未改动。                                                                                  | 修复相应测试前置条件及循环依赖，结合针对性生产回归重新验证。                            | open   |
| X12 | SDK authority 两项、Connector 路由十一项原回归仍失败。                                                                                  | V30      | 与前轮同名失败重现，本轮未修改测试夹具。                                                                                        | 恢复两组原用例的有效回归覆盖。                                                          | open   |
| X13 | 逐预设的登录、真实双 Host 与 IM 产品旅程未验收。                                                                                        | V31      | 现有证据仅覆盖本地和文档。                                                                                                      | 使用测试租户和两设备验收，保留真实回执。                                                | open   |
| X14 | 真实 HostState 重启、手机按钮和 IM 租户行为未验收。                                                                                     | V35      | 当前部分交错只有调用链证据。                                                                                                    | 按 ADV07–11 验收，并保留两端回执。                                                      | open   |

## Outcome

<!-- ID prefix M. Signals that the ORIGINAL problem improved (validation, not verification).
Status: pending | met | not-met | not-measurable -->

| ID  | Signal                                                                               | How / when measured                                                    | Result                                                                                                                                  | Status |
| --- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| M1  | Evidence-backed support matrix, prioritized gaps and actionable industry comparison. | Current source trace, tests and primary-source comparison, 2026-11-17. | Delivered below; no product fixes or provider acceptance are claimed.                                                                   | met    |
| M2  | Complete, reviewable plan for dispatch repair and multi-desktop Handoff.             | G2 proposal structure/source/link checks, 2026-11-17.                  | Delivered in docs/plans/2026-11-17-agent-handoff-and-task-dispatch.md; rollout dates are conditional estimates, not product acceptance. | met    |
| M3  | 当前委派与 IM 发起问题可排序，并能给出首条可验收旅程。                               | 2026-12-01 源码、独立复核、合成复现及行业文档。                        | 复查、影响和建议已归档。运行缺陷和真实租户验证仍有开放项。                                                                              | met    |
| M4  | 对抗复查找到新问题，校正 IM 功能缺口，并给出可验证修复顺序。                         | 2026-12-01 独立复查、源码、回归和本地探针。                            | 14 项新发现，9 项有本地复现证据。                                                                                                       | met    |
| M5  | IM 过夜与其他极端情况有可验收的产品预期和优先级。                                    | 2026-12-01，独立复核、现有回归、合成时钟和行业文档。                   | 给出时间边界、明确发现及 16 个场景的验收约定。                                                                                          | met    |
| M6  | 对抗性复查发现新的长等待缺陷，更新持久审批与取消边界。                               | 2026-12-01 仓内定向回归、隔离探针及独立复核。                          | 13 项新发现，12 项有本地复现，覆盖取消、审批、入站恢复与出站。                                                                          | met    |
| M7  | 当前基线逐项标明旧问题的证据与状态。                                                 | 2026-12-02 同基线探针复跑、原套件及源码核对。                          | 52 条均有复查记录，暂无确认修复。                                                                                                       | met    |
| M8  | 提供当前能力矩阵、可信修复状态、优先缺口与行业对照。                                 | 2026-12-10，当前源码、定向回归、五个探针及官方文档。                   | 审计已交付。实机覆盖和原套件失败见残余风险。                                                                                            | met    |
| M9  | 找出反例，校正支持和修复结论，区分复现与静态证据。                                   | 当前基线，fresh review、本地探针与原回归。                             | 已交付 ADV01–11。真实环境仍见 X14。                                                                                                     | met    |

## 审计结论

当前的核心缺口是**同一项派发意图经过不同入口后，执行者、约束和任务状态不能完整保持一致**。
已经有相当完整的基础设施：统一 child-run launcher、`parentRunId`、delegation、Squad durable coordinator、
background outbox、能力清单、权限上限、预算账本、跨 Host ticket 与 source freeze。下一步应先补齐这些
边界上的一致性，再扩大 agent 名单。以下优先级是审计建议，未替用户接受风险。

证据分级：**复现**表示执行了拥有该行为的真实函数，但使用了隔离测试协作者；**源码确认**表示完成调用链核查；
**能力缺口**表示当前明确不提供或仅部分提供；**待验收**表示没有真实 provider / shell / device 证据。

## 当前 Handoff 与派发路径

| 路径                      | 已实现                                                                                                             | 主要边界                                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| App ↔ Cognia CLI          | JSONL transcript、富内容投影、media materialization、context budget/summary、幂等导入快照。                        | 不是通用第三方 agent 原生会话迁移；目标端重新建立执行上下文。                                   |
| Cognia ↔ Codex App        | 显式 desktop action、PII 检查、role-preserving snapshot、导出 receipt、内容寻址回流快照。                          | Codex 专用通路；回流是不可变历史分支。未在本轮启动真实 Codex App。                              |
| 跨 Host / 手机 Handoff    | offer → preflight → accept → source commit → target commit，source lock、digest、attachment manifest、TTL 与恢复。 | 当前构造的 continuation 明确为 contextual；目标本地 provider/workspace/credentials 必须匹配。   |
| `dispatch_agent`          | 单次/并行/background/collect/cancel/resume、深度与环检测、model override、run tree、日志与部分结果。               | 普通 child job 缺少 live steer；resume 是重新派发。Renderer/CLI 的 owner 与 executor 语义不同。 |
| Room → Squad / delegation | Room proposal、confirm/auto policy、T1 delegation、Squad child、统一结果回送。                                     | 是异步工作承诺与执行关系，不等于转移当前对话的执行控制。                                        |
| 外部 agent / A2A          | 注册协议 adapter、capability preflight、原生 session controls、host placement、权限与预算边界。                    | 能力取决于协议、agent、版本与运行环境；注册并不等于通过全流程验收。                             |

主要拥有者：`lib/chat/{export-handoff-to-cli,import-handoff-session,dispatch-to-codex-app,handoff-context}.ts`、
`lib/thread-handoff/`、`lib/execution/launch-child-run.ts`、`lib/ai/agent/execution/delegation/`、
`lib/squads/`、`cli/src/agent/subagent-{dispatch,runner}.ts`。ADR-0252 的统一方向已有实质实现，不能按旧目录或旧审计说它完全未接线。

## 各类 agent 支持矩阵

以下为**当前源码支持与声明的语义**，并非本轮逐个账号实测。41 个 runtime entries 对应 44 个 preset IDs；
同一产品的多个协议和别名会分别计数。A2A、plugin adapter 和手动 terminal 不能并入这个数量冒充新增原生 runtime。

| agent / 协议族                             | 派发与原生 continuation                                                                                                                                                                                                                                    | 尚缺或必须区分                                                                                                                     |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Cognia built-in / native SDK subagents     | 支持 built-in/plugin/template 子 agent，工具、model/provider、深度、部分结果；SDK 原生子 agent 另有 bridge。                                                                                                                                               | `dispatch_agent.resume` 只用旧 prompt + result 重新创建工作；普通 job 没有 live steer；CLI 与 renderer 不完全一致。                |
| Codex app-server                           | 注册 structured adapter；native resume、turn-boundary fork、turn cancel、逐工具审批。                                                                                                                                                                      | 不能推导出跨机器可原样迁移 app-server runtime；`codex` / `codex-acp` 是另一个 ACP 入口。                                           |
| Claude Code external / ACP                 | `claude-code` preset 走 `claude-agent-acp`；原生 session 能力按协商提供。                                                                                                                                                                                  | 不等于 built-in SDK 子 agent 的全部功能；不保证 Claude Code 原生 team、memory、worktree 参数都能由通用 dispatch 表达。             |
| ACP 族，共 29 runtime entries              | Codex ACP、Claude Code、Gemini CLI、Copilot CLI、Cursor、Kiro、Qwen、Kimi、Cline、Goose、Devin、Antigravity、Grok、MiniMax、Qoder、Auggie、Autohand、CodeBuddy、Command Code、Kilo、Mistral Vibe、MiMo、Hermes、oh-my-pi、Muse、Amp、ZCode、OpenCode ACP。 | 共用 adapter 不意味着每个 agent 都支持 load/resume/fork、图片、elicitation、steer 或相同的审批；需要能力协商及 preset refinement。 |
| OpenCode server / remote / V2              | 3 runtime entries；native resume/fork，cancel；V2 有额外 native steer 支持。                                                                                                                                                                               | V1 和 V2 的能力不同；原生 subagent 管理/模型控制等仍需按 profile 核验。                                                            |
| Pi RPC                                     | 单独 RPC adapter、relaunch-with-session、native fork/steer、Cognia extension 工具桥。                                                                                                                                                                      | 不可与 ACP/oh-my-pi 混称；manifest 不承诺 Pi RPC 原生 subagent/background-task 管理。                                              |
| DeepSeek Harness                           | `dsh-sdk` adapter，3 个 preset IDs；支持执行和 native subagent 事件。                                                                                                                                                                                      | 当前 adapter 的 resume/fork/steer 不支持，cancel 作用于进程，审批按 launch profile 固定。上游有某功能不等于本 adapter 已暴露。     |
| OpenClaude                                 | 独立 adapter；relaunch-with-session、逐工具审批。                                                                                                                                                                                                          | 不支持 fork；未在本轮做账号验收。                                                                                                  |
| Crush / Rovo Dev                           | 独立 HTTP adapters，声明 native resume、逐工具审批。                                                                                                                                                                                                       | 无 fork；manifest usage report 为 none，有限 token/dollar 预算下真实 manager 可能安全拒绝启动。                                    |
| Aider / Continue / Codebuff                | 独立 structured adapters；history-replay continuation。                                                                                                                                                                                                    | 不是 native resume；无 fork。Codebuff cancel 为 process，Aider 无逐工具审批，Continue profile-fixed。                              |
| A2A remote agent                           | adapter 确已注册；Agent Card、stream/poll/resubscribe、artifact、task/context ID、cancel；同一 live session 可补充 input/auth。                                                                                                                            | adapter resume/fork 不支持，disconnect 清内存；paused task 与 completed child 的映射存在下述缺口。                                 |
| 自定义 plugin protocol / Freebuff terminal | plugin 可注册 adapter；Freebuff 为用户操作的 terminal，ZCode 另有 terminal 入口。                                                                                                                                                                          | 普通 CLI/PTY、MCP 连接、历史 importer 均不能自动提供 structured dispatch、原生 resume 或 Host policy attestation。                 |

来源：`protocol/external-agent-runtimes.json`、`lib/agent-ecosystem/{capability-catalog,terminal-agents}.ts`、
`lib/ai/agent/external/integrations/register.ts` 与各 `packages/agent-*/src/manifest.ts`。
Browser/Capacitor 不在本地执行这些 CLI；配对 Host 可替客户端执行。`supportsExternalAgents()` 比
`runsExternalAgentProcessesLocally()` 的范围更广，不能把“浏览器没有本地进程”误报成“浏览器完全不能使用外部 agent”。

## 优先处理的问题

| ID  | 优先级 / 证据         | 问题、触发条件与影响                                                                                                                                                                                                                              | 修复方向 / 验收                                                                                                                                                                   |
| --- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F01 | P1 / 复现             | Renderer 的 `cancel` 只拿 run ID，不核验调用 session 所属 root。无关 session 提交另一个 live run 的 ID，可令其 signal aborted。CLI 同入口已有 owner fence。                                                                                       | 从 Host-held execution root 验证目标为本树成员，拒绝无关树；保留 UI 的显式全局管理权限，不能由模型借用。双 root 负例与同树 nested 正例。                                          |
| F02 | P1 / 复现 + 范围限制  | Renderer collect 在个人可见性过滤前，读取并消费其他 session 的 live/journal result；没有 CLI 的 root owner 参数。probe 中无关 session 得到非个人标记结果。                                                                                        | 先做 run owner/descendant 检查再 collect/markCollected，再执行 personal visibility。probe 的 visibility 是透传 mock，不声称绕过真实 personal disclosure，也不声称远程跨用户入侵。 |
| F03 | P1 / 故障注入         | `dispatch-run.ts:534` 只对 background 非幂等运行禁止整次重试。foreground 工具已经产生效果、随后收到可重试传输错误时，完整 attempt 再跑一次。probe 中 effects 从 1 变 2。                                                                          | 所有模式按 effect certainty 与 idempotency 判定重试；unknown outcome 不等于没执行。写入的 lost-ack 测试必须只有一个效果，允许停在待核实。                                         |
| F04 | P1 / 复现             | 外部 subagent 分支忽略 per-call `toolsEnabled:false`，也没有执行 built-in 分支的空工具禁用语义，并回报 `toolsAvailable:true`。                                                                                                                    | 在外部 engine edge 转成可证明的 deny-all；协议不能执行时显式 refusal。不可只修改返回的 boolean。                                                                                  |
| F05 | P1 / 复现 + 源码      | 外部 subagent 的 `def.disallowedTools`、`def.maxTurns` 没有成为 engine 约束；`def.tools` 只放顶层 `allowedTools`，未作为 hard `permissionCeiling`。真实 ceiling validator 遇到没有 ceiling 的此请求原样返回。                                     | 把子定义、per-call 与父约束求交，走现有 `externalAuthorityOptions` / `enforceExternalPermissionCeiling`，不可建第二套 validator。无法兑现的维度启动前拒绝。                       |
| F06 | P1 / 复现，能力一致性 | CLI discovery 保留 `externalPresetId`/config pin，但 `runCliSubagent` 仍继承父 `agentBackend`。指定 Codex 子 agent 的定义可实际在父 built-in/provider 上执行，无显式拒绝。                                                                        | CLI 复用可执行的外部 binding 路径，或在 manifest/dispatch 阶段明确拒绝；必须测实际 backend/config/account，不能只测 schema 里有 preset 字段。                                     |
| F07 | P2 / 复现             | `isDispatchAllowedByPolicy` 的 settings 读取异常被 `catch { return true }` 转为允许。已有拒绝规则在读取故障时不能作为边界。                                                                                                                       | settings unavailable 时 typed refusal；缺省未配置与读取失败分开。CLI 当前也不应用 renderer Dexie 的 subagent rules，须明确配置作用域。                                            |
| F08 | P2 / 复现             | Handoff 选择 deployment 时把明确 provider override 与 model match 写成同一个 `find` 的 OR。多个 provider 同名 model 时，列表中更早的错误 deployment/credential 成为目标 requirements。                                                            | 先精确匹配 override；仅在没有 override 时按 model 解析，歧义显式处理。probe 同时保留了正确 continuation override 和错误 requirements，证明内部不一致。                            |
| F09 | P2 / 复现             | 跨 Host envelope 重新构造为 header + turns，丢弃源 session 已有的历史 tasks/plans/checkpoints；目标 receiver 已能接 `historicalState`，但 source 没发送。                                                                                         | 传递允许的历史任务与证据状态，记录 conversion losses；不得把历史 approval 或任务记录解释为新的执行授权。                                                                          |
| F10 | P2 / 复现 + 集成推论  | A2A `input-required`/`auth-required` → `done success:true end_turn` → generic result success，paused task state 没带出。外部 child launcher 又把 success 映射为 completed。普通对话一轮结束合理，但 delegation 可把“还需补充资料”显示成工作完成。 | 区分 turn ended 与 task terminal；保留 taskId/contextId + paused reason，投影为可恢复 interrupt。mapper + real base collector 已复现；真实 delegation UI 仍需 E2E。               |

定位：F01–02 见 `lib/ai/agent/execution/delegation/dispatch-agent-handler.ts:61,78,97` 与
`lib/background-tasks/renderer-subagent-registry.ts`；CLI 正例在 `cli/src/agent/subagent-dispatch.ts:204`。
F03 见 `lib/ai/agent/execution/delegation/dispatch-run.ts:520`。
F04–05、F07 见 `lib/plugin/agent-sdk/dispatch.ts:247,432,506,548,610`。
F06 见 `cli/src/agent/{discover-agents.ts:154,subagent-runner.ts:156}`。
F08–09 见 `lib/thread-handoff/orchestrator.ts:161,182`。
F10 见 `packages/agent-a2a/src/client.ts:354`、`packages/agent-runtime-kit/src/base-adapter.ts:300`、
`lib/execution/launch-child-run.ts:306`。

## 功能缺口与正确保留的限制

1. **通用派发的多轮协作不完整。** `dispatch_agent` 可 collect/cancel，完成后 resume 用旧 prompt + result 重新派发。
   `control-handlers.ts:682` 的 job handler 只实现 stop/open_details；没有对 live child 的统一 send/steer/ask-parent。
   外部协议即使支持 steer/native resume，也不会自动穿过这个入口。建议把 native session handle、follow-up 与 contextual re-dispatch 分开显示。
2. **跨 agent / 跨 Host 的可携带任务包不足。** 当前缺少统一的目标/验收条件、未完成项、artifact refs、证据位置、
   历史状态、source runtime/version 与损失清单的组合。已有 context budgeting、summary 和 attachment manifest，应扩展这些模块。
   目前 external session 在 offer 中被标为 `cognia`（`sdkSessionId ? claude-code : cognia`），需要修正 provenance；
   这不意味着应该伪造跨 Host native resume。
3. **工作区隔离没有覆盖普通 dispatch。** 普通 child 默认用父 cwd，定义与 schema 没有 worktree/isolation 选项；
   Squad 已有 workspace isolation，适合复用。写入型并行工作需要独立 checkout、明确文件归属、patch handback 与冲突处理。
4. **目标能力与配置映射仍依赖本地 ID。** 跨 Host preflight 对 provider/deployment/credential/workspace refs 做精确匹配；
   独立配置但语义等价的 Host 缺少显式映射/选择流程。不能简单删掉 preflight，只应增加受审查的映射。
5. **派发结果仍偏文本。** Renderer fanout 把 `startDispatchRun` 结果统一作为 `ok:true` 文本交回，bridge 也返回 `result`；
   CLI 会在全部失败时返回 tool `error`。建议内部保留 typed status/error/retryability/artifacts，再投影给模型和 UI。
6. **`ask` 不是已实现的 subagent approval。** `subagent-dispatch-policy.ts` 明确把 ask 作为 reserved、v1 等同 allow；
   当前设置 UI 主要是 deny globs。它是缺失的产品能力，不能描述成现有 ask 审批被绕过。

必须保留的安全行为：不转移历史 allow；未知 native state 时降级 contextual；共享 session 拒绝走普通 Handoff；
unsupported rich content/attachments 明确拒绝；权限维度无法执行时 manager 安全拒绝；有限预算但没有可信 usage 的 native engine 可以拒绝。

## 反证与撤回的宽泛判断

- 边界 probe 证明 `_permissionCeiling` 的 deny/sandbox/MCP 部分没有传入外部分支，且定义 MCP server 未与此列表求交；
  但真实 manager 会从 Host-bound canonical run 读取祖先 authority，再执行 `externalAuthorityOptions`。
  因此结论收窄为**子定义或仅调用参数中的限制丢失，以及入口之间的契约不一致**，不宣称所有父权限都能绕过。
- 边界 probe 中 `_deadlineMs` 没有转换成外部 timeout，fake engine 可以超时后成功返回；真实 manager 的
  `beginExternalBudget` / `beginRailBudget` 会为 canonical run 的 deadline 生成 abort signal。
  因此不能用该 probe 宣称普通 `dispatch_agent` 没有超时限制。直接 API 的参数契约仍值得补齐，优先级低于 F01–F10。
- A2A 已实现 input/auth 同 live session 续传、resubscribe/poll 与 artifact，不能建议“从零接 A2A”；缺的是这些状态进入 durable delegation 后的持久化和控制语义。
- 对没有 native resume 的协议，context replay 是诚实的能力降级。问题是要把模式和损失说清楚，不是把能力表改成 native。

## 与业内实践对照

| 实践与一手依据                                                                                                                                                                                                                                                                                  | Cognia 已有基础                                                                             | 适合补齐的差距                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| OpenAI Agents SDK 区分 manager 的 agents-as-tools 与把对话控制交给 specialist 的 handoff；handoff 可通过 inputFilter 裁剪历史。见 [orchestration](https://openai.github.io/openai-agents-js/guides/multi-agent/) 与 [handoffs](https://openai.github.io/openai-agents-js/guides/handoffs/)。    | Room / Squad / delegation 分工，以及历史 context projection。                               | 对外区分“委托工作”“转移执行控制”“复制历史”；上下文策略显式化，并在 handoff 边界独立执行授权/PII policy。                           |
| Claude Code 的 subagents 提供明确的 tools、disallowedTools、model、maxTurns、memory 与 worktree isolation；前台/后台与续接各有语义。见 [subagents](https://code.claude.com/docs/en/sub-agents)。                                                                                                | 子 agent 定义、model/provider、tool ceiling、background/outbox；Squad workspace isolation。 | 外部与 CLI rail 的定义保真；普通 dispatch isolation、live follow-up、native resume 和 parent dialogue。不能照搬某个厂商所有字段。  |
| LangGraph 使用 checkpointer 持久化 thread state，并把重试边界与幂等效果分开；缺少 ack 时结果未知，不能视为未发生。见 [persistence](https://docs.langchain.com/oss/javascript/langgraph/persistence) 与 [fault tolerance](https://docs.langchain.com/oss/javascript/langgraph/fault-tolerance)。 | durable Squad、background recovery phase/effect classification、outbox、预算与 stop proof。 | 将 background 的效果不确定性规则用于 foreground；持久化足以恢复的任务状态、effect receipts 与幂等键，补 crash-after-effect 验收。  |
| ACP v1 要求先确认 loadSession 能力，再请求 session/load；不能因协议名称相同就假定可恢复。见 [session setup](https://agentclientprotocol.com/protocol/v1/session-setup)。                                                                                                                        | capability manifest、negotiated profile、guard 与 preset refinements。                      | 支持矩阵显示 exact protocol/version/host 的可用操作；Handoff target preflight 应显示 contextual/native/blocked 及损失。            |
| A2A 区分 task、context、message 和 artifact，并保留 input/auth required、任务订阅与幂等 cancel。见 [current specification](https://a2a-protocol.org/latest/specification/)。                                                                                                                    | A2A adapter 的 task/context、stream/poll/resubscribe、artifact 与 cancel。                  | 将 paused task 持久化为 delegation interrupt；恢复同 task，并区分“回合有回应”和“承诺已完成”。协议本身不保证发送效果 exactly-once。 |

这些是具体机制的对照，不是对产品整体能力的排名，也不是引入新 orchestration framework 的理由。

## 建议实施顺序与验收

| 批次 | 范围                                                                                | 完成条件                                                                                                                                                     |
| ---- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | F01–F05：owner、retry、external constraint fidelity。                               | 双 root 越界操作被拒；同树 nested 仍可控制；lost ack 不重复效果；每项 child restriction 在 engine 生效或启动前拒绝。                                         |
| 2    | F06–F10：CLI executor、policy read、provider selection、历史状态、A2A paused task。 | 相同定义跨入口选择相同 engine/config；故障不放宽 policy；跨 Host 带上允许的任务证据；A2A 问题保持等待状态而非完成。                                          |
| 3    | 通用 follow-up/native resume、上下文包与普通 child isolation。                      | 运行中可纠正/提问；重启后保留原生或明确 contextual 身份；隔离 checkout 可交回产物并处理冲突。                                                                |
| 4    | 按协议/版本/Host 建 conformance 验收矩阵。                                          | builtin、Codex、ACP、OpenCode、Pi、DSH、A2A 和 replay 类各至少覆盖成功、拒绝、cancel、restart、输入等待、lost ack、结果回送；Windows/Linux/mobile 单独取证。 |

## Desktop follow-up：Codex App 与 Claude Desktop

本节区分**桌面 App 本体**、Cognia 托管的 CLI/SDK runtime，以及“桌面客户端调用 Cognia MCP tools”。
前面的 41-runtime 统计不代表 41 个桌面 App 已被接管。补查日期：2026-11-17；仍然不操作用户正在运行的桌面 App。

| 产品 / 入口                          | 当前实际接入                                                                                                                                                                                          | 支持等级与限制                                                                                                                                                                                     |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex App：会话 Handoff              | Chat header / session actions → `dispatchSessionToCodexApp` → Tauri → `cognia-codex-app`；导入完整对话快照、验证 transcript/cwd、保存 receipt、打开 deep link；可手动回流 linked immutable snapshot。 | **已有专用 UI 与后端**。回流通过读取 Codex 历史导入，不是双向实时同步；本轮没有真实 App 验收。                                                                                                     |
| Codex App：任务控制                  | 已注册 runtime status、task list/read/create/send/interrupt/open、inventory；native command、companion RPC 与 generated CLI/API catalog 都存在。                                                      | **后端/API 能力已实现**。不能说“只能打开 App”。但 create/send/interrupt/list 的 TS wrappers 在 app 生产代码中未找到调用者，通用 child launcher 也没有 Codex App target；不能等同完整统一派发接线。 |
| Codex CLI app-server / ACP           | `ExternalAgentManager` 托管的独立 runtime，支持任务执行与相应 native session controls。                                                                                                               | **结构化执行已接入**，与控制用户正在打开的 Codex App 是两条实现路径。                                                                                                                              |
| Claude Desktop：MCP                  | `claude-desktop` config adapter 可导入/投影 stdio MCP 配置；External Bridge 有连接配置与 setup UI，另有 CC Switch provider/config 管理。                                                              | **配置与工具互通已实现**。方向主要是 Claude Desktop 调用 Cognia tools，不代表 Cognia 可以向 Desktop 新建/续发任务。                                                                                |
| Claude Desktop / Cowork：Cognia 接线 | 当前 frontend/launcher 中未找到官方 Deep Link 或 `claude --desktop` handoff adapter，也未找到 Desktop cancel/result-return 控制链。                                                                   | **官方已提供任务入口及符合条件的原生 CLI 会话接力，Cognia 尚未接入**。这与 CLI/SDK/ACP 的普通执行支持分开统计；详见下方更正。                                                                      |

源码依据：

- UI：`components/chat/chat-header.tsx`、`hooks/chat/use-session-desktop-handoffs.ts:115`、`lib/chat/dispatch-to-codex-app.ts:206,235`。
- Codex App control：`lib/native/codex-app-control.ts`、`src-tauri/src/codex_app_dispatch.rs:33`、`src-tauri/src/lib.rs:734`、
  `crates/cognia-codex-app/src/lib.rs:1530`、`crates/cognia-companion-rpc/src/rpc/codex_app.rs:123`。
- 远端 RPC 并非任意无权限访问：list 要求授权 workspace，read/send/interrupt 校验 thread cwd，输入路径另有检查。
- Claude Desktop：`lib/mcp/config-adapters/claude-desktop.ts:69`、`components/settings/external-bridge/panels/setup-panel.tsx:84`。

桌面端专项缺口：

1. **Codex App 控制链依赖内部 UI / CDP 与本地 rollout。** task-create/send 经过 renderer composer automation，
   task read 结合本地 rollout mirror；这与稳定的独立 `codex app-server` adapter 不同。App 升级后需要独立版本验收。
   `ensureCodexCdpRuntime` 默认允许自动 relaunch，可能重启 App；本次只读源码，没有调用该操作。
2. **平台和安装布局仍偏 macOS。** 当前默认 `/Applications/ChatGPT.app`、`Contents/MacOS/ChatGPT`、bundle ID
   `com.openai.codex`，由 bundled CLI layout discovery 配合使用。不能推导 Windows/Linux 桌面控制已经可用；
   本机其他安装名称也需要发现/配置与验收。见 `sidecar/codex-app-control/shared.ts:8`。
3. **控制命令存在，统一任务生命周期未补齐。** 需要把 App-owned thread/turn 关联到 Cognia run/delegation、
   持续进度、外部审批归属、停止回执与结果回送。当前 Handoff 完成表示快照导入成功，不表示外部任务执行完成。
4. **部分请求参数只到中间层。** Rust `CodexAppTaskSendRequest` 接收并验证 `model`、`effort`、`approvalPolicy`；
   `sidecar/codex-app-control/cli.ts` 的 `sendTask` 没有使用这些字段。`task-interrupt` 中 `turnId` 由 Rust 校验，
   sidecar 实际仅按 thread 调用 interrupt。这是源码确认的契约缺口，尚未在真实桌面验证用户影响，不能宣称精确 turn 控制或这些设置已生效。
5. **Claude Desktop 的 HTTP setup recipe 需要校准。** Setup panel 提供把 loopback HTTP URL 写入 `mcpServers` 的
   `claude-desktop-http` 示例，但 Cognia 自己的 Desktop adapter 明确只投影 stdio；当前 Claude 官方说明 remote connector
   从 Anthropic cloud 连接公共 HTTPS 服务，不能直接访问用户的 `127.0.0.1`。
   不能把这个示例视为已经验收的 Desktop HTTP 连接。应分别交付 local stdio 与 remote connector 的正确操作流程。
   一手依据：[Claude remote MCP 网络要求](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)。

补充验证：

```sh
pnpm_config_verify_deps_before_run=false pnpm test --runInBand \
  lib/native/codex-app-control.test.ts lib/chat/dispatch-to-codex-app.test.ts \
  lib/mcp/config-adapters/claude-desktop.test.ts \
  hooks/chat/use-session-desktop-handoffs.test.ts --silent
# 4 suites / 42 tests passed; transport, import and UI collaborators are isolated.
```

日志：`.cache/handoff-dispatch-audit-desktop.log`。这些 tests 验证调用与数据契约，没有实际创建、发送或中断桌面任务。
Rust 有 `live_installed_codex_import_preserves_snapshot_and_reuses_its_receipt`，默认 ignored，需要真实 App/bundled CLI，
且该 smoke 自身不提交 model turn。本轮也没有运行它。

## Claude 官方机制核验与审计更正

用户补充官方链接后，本轮重新进入 discovery（D4）。此前只核查 Cognia 当前接线，未核全 Claude 的上游桌面入口；
应将结论更正为：**Claude 官方已经支持任务入口和有条件的 CLI 会话接力，Cognia 尚未接线；通用会话导入、运行控制及自动回流仍是另一层能力。**
H3 被证伪；O8/O9 分别记录上游能力和本仓状态，后续判断不得把两者混为一谈。

| 层级               | 已核验的官方路径                                                                                          | Cognia 的适用方式                                                                                                                                       |
| ------------------ | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L1 Task Handoff    | `claude://code/new`、`claude://cowork/new` 预填任务；普通 chat/project 也有公开链接。                     | 增加目标客户端 action，携带经过权限/PII 处理的 brief 与本地 workspace；成功只能记录为已打开/已交接，不能记录为已执行。                                  |
| L2 Context Handoff | 新任务可以携带经整理的上下文，但 Deep Link 本身不是历史 session importer。                                | 复用现有 context projection/summary 与 loss reporting。Code 的 file 参数当前不生效，交接文件读取方案需要单独验收，不能把 file 填进去就认定已附件。      |
| L3 Session Handoff | 本地原生 Claude Code CLI session 可用 `/desktop` 或 `claude --desktop --resume <id>`，也可 `--continue`。 | 仅为能证明原生来源和 session ID、满足版本/平台/登录/占用条件的记录提供此 action；任意 Cognia conversation ID 或外来 transcript 不得代入 native resume。 |

官方 [Deep Link 文档](https://support.claude.com/en/articles/14729294-open-claude-desktop-with-a-link)
确标注 2026-06-30，覆盖 macOS/Windows/Linux。它是预填输入，用户仍需发送并确认 folder；`q` 约 14,000 字符后会被截断，
因此 Cognia 应在打开前处理超长内容，不依赖目标静默截断。Code 只使用首个 folder，file 仅接受但暂未实现；
Cowork 可重复传 folder/file。Code 的 `prompt` 是 `q` 别名。对原文未覆盖的行为仍需真实客户端验证。

官方 [CLI reference](https://code.claude.com/docs/en/cli-reference#cli-flags) 与
[Desktop 本地续接说明](https://code.claude.com/docs/en/desktop#coming-from-the-cli)
确认 `--desktop` 从 v2.1.285 起提供，只适用于 macOS / Windows x64 与 Claude subscription 登录；
API key 和文档列出的第三方 provider 不适用。`--resume` 需要真实 session ID；活跃终端或后台占用的 session 不能移交。
CLI flag 不接受附加新 prompt 或任意其他 flags，不能把 new-task 参数与 native resume 混用。
Desktop `/resume` 的本地 CLI 续接保留原会话；Linux Deep Link 可用不能推导 Linux `--desktop` 也可用。

当前已读官方文档未建立第三方任意 transcript 导入、持续向既有 Desktop Code/Cowork 会话发消息、
通用自动回流的公开协议。这里记录为**缺少已核实的公开契约**，不以文档未提及证明所有版本绝对不存在。
社区 `claude://resume?...` 不列入已验证能力。

实施建议也随之更新：先复用现有 handoff UI/context 模块增加官方 L1 adapter，再为有原生 provenance 的会话增加 L3；
L2 复用历史上下文导出。用独立能力字段表达 open/prepopulate/native-resume/send/interrupt/result-return，
避免把三个层级当成一条线性成熟度评分。没有为核验启动 App、发任务、迁移会话或改动产品源码。

本次修改仅为报告更正；运行 formatter 和 ledger --final，不重跑与文档修订无关的行为测试。

## 多桌面客户端补查：用户粘贴清单的逐项核验

输入：用户提供的多客户端 Handoff 清单（2026-11-17）。逐项核查官方文档、原始讨论和当前 Cognia 源码，
没有启动编辑器、发送任务、安装客户端或执行原生会话移交。结论是**应扩大客户端适配范围，同时按操作和证据等级分开标注**。

| 客户端                  | 上游核验结果                                                                                                                                                                                                      | 当前 Cognia 接线与判断                                                                                                                                                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex / ChatGPT Desktop | 官方文档提供 `codex://threads/new`、`prompt`、本地绝对 `path`、`originUrl` 和既有 thread 链接；CLI `/app` 可在 macOS/Windows 打开当前保存会话。                                                                   | 已有 snapshot handoff、已有 thread 打开和内部 bootstrap。`sidecar/codex-app-control/cdp-bootstrap.ts:96` 已构造 `codex://new?path=...&prompt=...`，不能记为完全没有 Deep Link。尚缺面向用户、独立于 CDP 自动发送的通用任务草稿入口和原生 CLI 续接 action。 |
| Claude Desktop          | 前节已核验公开 new-task Deep Links 与有限条件的 CLI → Desktop 原生续接。                                                                                                                                          | MCP/CLI 执行已有；官方 L1/L3 handoff action 尚未接入。                                                                                                                                                                                                     |
| Cursor                  | 官方 prompt Deeplink 文档确认 `cursor://anysphere.cursor-deeplink/prompt?text=...`，用户确认后发送；URL 编码后的总长度上限为 10,000 字符。                                                                        | 已有 `cursor-cli` ACP、MCP config adapter、CLI editor file/goto；未找到对应 desktop prompt handoff action。Cloud-agent open-by-ID 不应直接标成通用稳定支持，详见下方讨论反证。                                                                             |
| VS Code / Copilot       | `vscode://agents/new?prompt=...&workspace=...` 准备 Agents window 草稿；`workspace` 是编码后的 folder URI。1.146（2026-11-11）正式更新说明记录实验性 Copilot CLI `/code`，要求 CLI ≥1.0.107 并启用 experimental。 | MCP projection、TUI editor/file URI 等已有。未找到 agents/new 或 Copilot CLI → Desktop handoff adapter；不能把 Cognia 内部 vscode-shim、扩展宿主或 `copilot-cli` runtime 算作外部 VS Code 桌面接力。                                                       |
| Qoder IDE               | 官方 `/chat?text=...&mode=...&isNewChat=...` 支持预填；需登录与确认，`ask` 实际按 chat 处理，可选择新建或当前聊天。                                                                                               | 已有 Qoder ACP runtime；未找到 Qoder IDE Deep Link handoff action。IDE 与独立桌面 agent App 需要不同产品标识，不能互相推断。                                                                                                                               |
| Windsurf                | 原始 issue #283 有 `windsurf-next://cascade/newChat?...` 预填成功而 autoRun 不生效的用户报告，但版本字段仍是占位符。                                                                                              | 已有 MCP config adapter 和 TUI editor/file launch；未找到已验证的 Cascade task handoff。该 URL 只能列作候选兼容入口，不能承诺稳定跨平台或自动执行。                                                                                                        |
| OpenCode Desktop v2     | #55106 仍 open；2026-11-01 用户报告 macOS Desktop 2.2.5 丢弃 directory/prompt。#54187 已 closed，`merged=false`。当前 dev 的 deep-link helper 仍只提供 console auth-return 解析。                                 | Cognia 已有独立 V1/V2 service adapters。优先沿现有 server session 连接实现可靠操作，再验收 Desktop 能否定位该 service 的同一 session；API 成功不等于 Desktop 已选中会话。不能把 2.2.5 报告泛化成所有未来/当前构建必然失败。                                |
| OpenChamber             | 项目当前 source 有 `openchamber://session/<id>?message=...` builder/parser，文档描述 desktop pending-link 接收与窗口路由；还可携带 instance/host identity。                                                       | 是独立客户端，不能算作 OpenCode Desktop 的功能。Cognia 未找到专项接线；可作为额外 target，必须绑定同一个 OpenChamber/OpenCode instance，链接不是公共分享或任意历史导入。                                                                                   |
| Zed                     | 官方不仅提供 ACP hosting，还明确提供 Import Threads：从已配置 External Agents 列出并导入既有 sessions，去重后可打开继续；无 working directory 的 session 跳过。                                                   | 不应只记录为“支持 CLI 打开目录”。Cognia 与 Zed 都可能是 ACP client/host，不能把它们当成可直接互接的两个 ACP agent。应验证共同外部 agent 的 session store/list/load，或另行评估 Cognia 的 ACP server 面，不由已有 ACP client 实现自动获得。                 |

一手来源及需修正的细节：

1. **Codex task draft 与 native continuation 分开。**
   [官方 Deep Links](https://learn.chatgpt.com/docs/app/commands#deep-links) 中 `originUrl` 只匹配目标已有 workspace roots 的 Git remote，
   不是自动 clone 或跨机器路径映射；同时存在 path 时先解析 path。prompt 仅进入 composer，不自动提交。
   [官方 CLI slash commands](https://learn.chatgpt.com/docs/cli/slash-commands#continue-in-the-desktop-app-with-app) 记录 `/app` 打开同一保存会话。
   既有 thread ID 只有对正确目标存储/Host 可解析才有意义；来源错误或缺失时不能把任意 Cognia ID 当作原生 ID。
2. **VS Code 不能只看“链接打开了”。**
   [官方 CLI/URI 文档](https://code.visualstudio.com/docs/configure/command-line#prepare-a-new-agent-session-draft)
   说明已有 New Session draft 会被保留而不是被链接内容覆盖；workspace 参数需要 folder URI，不能直接塞裸路径。
   该网页偶发超时，已读取 [官方文档仓库源文件](https://github.com/microsoft/vscode-docs/blob/main/docs/configure/command-line.md) 核对。
   [1.146 release notes](https://code.visualstudio.com/updates/v1_146#continue-a-copilot-cli-session-in-vs-code-experimental)
   明确 `/code` 保留 conversation/model/effort/mode，但 CLI-only `--allow-tool` 和本次临时 approvals 不移交。
   不应以“保留部分权限”为由迁移临时授权。
3. **Cursor cloud 链接的原帖有后续反证。**
   [稳定 prompt 协议](https://cursor.com/docs/reference/deeplinks) 与
   [cloud-agent open-by-ID 讨论](https://forum.cursor.com/t/open-by-id-url-for-the-cloud-agent/159908) 的证据等级不同。
   后者早期回复给出 `background-agent?bcId=...`；2026-05-18 的后续回复明确说 shared Enterprise service-account runs
   不能靠链接让其他成员接续，建议使用将来接续者自己的账号。之后用户仍报告 same-account 链接失败。
   因此保留“同账号/同实例的条件候选，需实机验收”，不把早期回复截成稳定团队共享承诺。
4. **Qoder 的范围是 IDE。**
   [官方 Qoder IDE Deeplinks](https://docs.qoder.com/user-guide/deeplink) 可作为 L1 优先目标；
   Code/CLI/native session、独立 Qoder desktop agent App 的能力分别验证。
5. **Windsurf 是报告，OpenCode 是有日期的回归证据。**
   [Windsurf #283](https://github.com/Exafunction/codeium/issues/283) 的存在证明有人如此报告，不建立已审计的版本/平台契约。
   [OpenCode #55106](https://github.com/anomalyco/opencode/issues/55106) 的 2.2.5 复现来自用户；
   [PR #54187](https://github.com/anomalyco/opencode/pull/54187) 经 GitHub API 确认 closed/unmerged，自动清理评论不是技术拒绝，
   也不是已被替代实现修好的证据。只读了 [dev helper](https://github.com/anomalyco/opencode/blob/dev/packages/desktop/src/main/lifecycle/deep-link.ts)，
   未在本轮对完整上游桌面代码或最新安装包做全量运行验收。
6. **OpenChamber、Zed 有比清单更强的直接源码/文档依据。**
   [OpenChamber link source](https://github.com/openchamber/openchamber/blob/main/packages/ui/src/lib/sessionLinks.ts) 与
   [接收路由说明](https://github.com/openchamber/openchamber/blob/main/packages/ui/src/sync/DOCUMENTATION.md) 建立了 session/message 导航路径。
   [Zed Importing Threads](https://zed.dev/docs/ai/external-agents#importing-threads) 建立了从配置 agent 导入继续的公开能力；
   这不等于任意第三方 transcript 都能通过 URL 塞给 Zed。

对 Cognia 的实现含义：

- **复用现有模块，而不是另造一套 Handoff Manager。** 现有 `lib/chat/handoff-context.ts`、
  `lib/thread-handoff/{orchestrator,service,client}.ts`、session action hook 已分别拥有上下文、跨 Host ticket 与 UI。
  新客户端 adapter 负责准确编码 workspace/prompt/原生身份以及声明可用操作；不把 Deep Link 升格为所有工作状态的统一传输协议。
- **支持矩阵按操作和条件填写。** 至少分别描述 open-project、prefill-task、open-native-session、resume-native-session、
  send-live-input、interrupt、observe-result；附产品/版本/平台/账号/Host/store 与 evidence。
  L1/L2/L3 可作 UI 解释，但不是一个“越高就全包含”的单一等级。
- **交接成功的回执要分层。** OS 接受 URL 只能证明唤起请求已交给系统；已有草稿可能保留，目标可能打开错误账号或实例。
  没有 target acknowledgement 时保持未确认，不能写为任务已开始/已完成。原生 session ID 还必须绑定 owning runtime/Host/account。
- **编码与上下文预算按 target 计算。** Cursor 限制的是编码后整条 URL，Claude 文档描述 prompt 字符截断；
  VS Code 使用 folder URI，Codex 可以匹配已有 Git remote。复用现有 PII gate 与 context summary/loss reporting，
  不把 URI 字符串当成可携带任意文件、凭据或历史审批的通道。
- **建议分批。** 先补 Claude、Codex、VS Code、Cursor prompt、Qoder IDE 的公开 L1；
  独立补有来源证明的 Claude/Codex/Copilot CLI native handoff；
  OpenCode 沿已接入的 service API，Zed 验证共同 agent 的 ACP import/load，OpenChamber 单独管理 instance-aware navigation。
  Windsurf 与 Cursor cloud-ID 特殊场景进入条件兼容清单，取得实机证据再扩大承诺。

本节为分析扩展，没有新增产品 adapter。验证为官方页面/仓库源文件、GitHub issue/PR 当前状态与本仓源码交叉核对；
未新增无关行为测试，所有桌面端真实验收继续列在 X1。报告格式与 ledger --final 在修订后复核。

## 验证记录与限制

使用 Node v26.12.1、pnpm 11.18.0，未请求 coverage。只新增本 ledger 与复现 runner；fixtures/logs/config 均在 `.cache/`。

```sh
# pnpm 11 的依赖自动检查会先 install；本 checkout 的 sidecar postinstall 失败。
# 以下配置仅关闭重复自动 install，不关闭 Jest、assertion 或质量规则。
pnpm_config_verify_deps_before_run=false pnpm test --runInBand \
  lib/thread-handoff/service.test.ts lib/thread-handoff/orchestrator.test.ts \
  lib/ai/agent/execution/delegation/dispatch-agent-handler.test.ts \
  lib/ai/agent/execution/delegation/subagent-dispatch-policy.test.ts \
  lib/execution/launch-child-run.test.ts cli/src/agent/subagent-dispatch.test.ts \
  lib/plugin/agent-sdk/dispatch.test.ts --silent
# 7 suites: 6 passed / 1 failed; 258 tests passed / 2 failed.

pnpm_config_verify_deps_before_run=false pnpm test --runInBand \
  lib/chat/handoff-context.test.ts lib/chat/export-handoff-to-cli.test.ts \
  lib/chat/import-handoff-session.test.ts \
  lib/ai/agent/external/policy/permission-ceiling.test.ts \
  lib/ai/agent/external/policy/run-authority.test.ts \
  lib/execution/run-budget-rail.test.ts packages/agent-a2a/src/client.test.ts \
  cli/src/agent/subagent-runner.test.ts --silent
# 8 suites / 184 tests passed.

node docs/evidence/2026-11-17-handoff-task-dispatch-gap-audit.probes.mjs
# 5 copied fixtures; 15 audit probes passed; unrelated copied tests skipped.
```

两项 baseline failure 均在 `dispatchSubagentAsChildRun`：
`launches the dispatch as a child run under the run id it reports`、`names the parent and the conversation when the caller has them`，
错误为 `RunAuthorityError: authority_unavailable`。没有修改产品源码来让测试变绿。

首轮 pnpm 自动 install 的原始阻断：`@cognia/agent-config-types/agent-capability-grant` 与
`agent-composition` 解析到 `.ts` 源文件，bundled sidecar 的 linked-package gate 要求 compiled JS `node` export。
日志：`.cache/handoff-dispatch-audit-baseline.log`；实际测试日志：`.cache/handoff-dispatch-audit-jest.log`、
`.cache/handoff-dispatch-audit-boundaries.log`、`.cache/handoff-dispatch-audit/probes.log`。

CodeGraph 无索引，本轮使用 `rg` 与源码回退；未擅自初始化。Context7 quota 已用尽，因此外部对照改读官方网页。
未运行全仓 lint/typecheck/build、真实 provider、原生 UI、手机或两 Host 验收；本轮没有 UI 或产品源码改动。
ledger 保持 verifying，表示产品缺陷与真实环境验收仍开放，不影响本轮分析交付已经完成。

## 2026-12-01 委派、分发与 IM 发起复查

本轮以本地 `dev@459a8563fe49e26e7f694db556084e7d6beafe8b` 及共享工作区为基线。取证开始时，本地 HEAD 比本地保存的 `origin/dev` 引用多 181 个提交。分析覆盖 IM 发起、子运行分发、Host 放置、人工交接和续办。当前 checkout 含并发改动，涉及 CLI 子 Agent 的结论按实际读取的工作区标示。本文的 11 月结论保留其原取证时间。

### 当前能力和入口

| 用户动作               | 已接线能力                                                                                                                                                                             | 目前的边界                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 从 IM 开始后台工作     | Direct 上的 `/mode delegate` 已为新消息产生 durable delegation 和 `agent-turn`，进度绑定到来源会话。`/goal` 有自身的创建和控制。Team、Workflow 也可按会话路由，Room 可提议转交 Squad。 | `/delegate [标题]` 只提升正在执行的工作。`/team`、`/workflow` 改的是持久 responder。飞书选消息入口已经能导入文本到会话，选中消息后确认目标、环境、交付物并一次性创建任务的入口仍待补齐。 [Direct](../../lib/connectors/runtime.ts#L2469) · [命令](../../lib/connectors/commands/registry.ts#L67) · [消息导入](../../lib/connectors/adapters/lark/message-import.ts#L284) · [Room 转交](../../lib/squads/room-handoff/tool.ts#L144) |
| 派发给内部或外部 Agent | `launchChildRun`、`parentRunId` 和 `ExecutionRun` 支持子运行树，Squad 有准备度与审批，Host placement 能按 liveness、能力、工作区和容量拒绝或等待。                                     | 具体权限、原生恢复、取消证明取决于入口和执行器。IM 需要让用户看清实际选中的 Host、工作区和账户，以及失败原因和可用操作。 [架构](../content/docs/en/adr/0252-a-room-talks-a-squad-works-a-delegation-promises.md#3-one-launcher-one-stop) · [放置](../../lib/placement/select.ts#L46)                                                                                                                                               |
| 在 IM 查看进度或续办   | 已绑定的运行可投影卡片，飞书回调校验卡片来源、动作和修订，Slack 有独立 driver。Host owner 可在私聊 `/resume`，迁移活跃运行绑定和待审批项。                                             | 能力随平台和运行类型变化。`/tasks` 当前列的是定时任务。统一查询自己发起、受托、待审批、交付失败的委派，以及从失效卡片用稳定任务 ID 找回工作，仍需用户入口。 [卡片回调](../../lib/connectors/bus.ts#L3520) · [Slack](../../lib/connectors/run-presentation/slack-driver.ts) · [续办](../../lib/connectors/cross-channel-continuity.ts#L128) · [定时任务](../../lib/connectors/commands/schedule.ts#L168)                            |
| 跨 Host 接续同一对话   | 有票据、预检、源端冻结和目标提交。                                                                                                                                                     | 契约标明 `contextual`。应在入口明确目标 Host、携带状态和损失，并在目标实际预检后宣告可继续。 [票据](../../lib/thread-handoff/orchestrator.ts#L215)                                                                                                                                                                                                                                                                                 |

### 优先缺陷

下表优先级是本轮按影响和依赖给出的建议。复现使用本地 IndexedDB 及合成输入。源码发现已追踪到生产入口，实际租户影响仍需验收。

| ID     | 优先级与证据           | 当前问题                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 验收条件                                                                                                                                            |
| ------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| D12-01 | P1／本地复现           | 手动 `/delegate` 先创建并发布新委派，再尝试接入已有固定 `rootRunId` 的普通 IM run。同一请求者也会被 `identity_mismatch` 拒绝，已发布的委派仍为 `running`、无子项，第二次调用会回「已委派」。命令按会话最近活动选目标，未绑定引用消息或准确 run ID。命令异常后 Bus 还可能进入常规路由。 [命令](../../lib/connectors/commands/delegate.ts#L69) · [身份校验](../../lib/execution/run-authority.ts#L130) · [异常分支](../../lib/connectors/bus.ts#L1522)                                                                                                                                             | 以选定运行和其发起人或授权 operator 为边界。同人升级成功，身份或持久化拒绝后无空委派卡，无额外模型调用，重复请求复用同一结果。                      |
| D12-02 | P1／源码               | `im.dispatch_task` 自动启动 Squad 时传了 `sessionId`，没有传 `ChatSession` 或 initiator。`startTeamRunFromIM` 依赖 session 生成进度绑定与计划审批委托，部分已启动任务因此缺 IM 卡片和控制，需审批的运行还可能快速失败。工具返回 `started` 或拒绝原因，未保留 `runId`、准备度 blocker。 [调用](../../lib/skills/built-in/im/dispatch-task.ts#L241) · [启动契约](../../lib/connectors/team-dispatch.ts#L29) · [绑定和审批](../../lib/connectors/team-dispatch.ts#L119)                                                                                                                             | 同一批准派发携带精确来源、授权主体、目标和 run ID。等待审批时原话题可看到并处理正确的 run。缺权限、环境或审批通道前置可见。                         |
| D12-03 | P1／源码与定向测试     | `im.dispatch_task` 先建群、改 responder，随后才做简报 PII/投递检查。简报进草稿时停止自动启动，但常规 draft approval 当前只生成投递 job。它将成功入队标成 `sent`，整次操作重入会为建群和简报生成新随机键。 [写入顺序](../../lib/skills/built-in/im/dispatch-task.ts#L174) · [建群键](../../lib/skills/built-in/im/dispatch-task.ts#L124) · [草稿批准](../../lib/connectors/inbox-writes/local.ts#L486) · [队列结果](../../lib/connectors/delivery-gateway.ts#L183)                                                                                                                                | 审批明确覆盖建群、绑定、发简报与启动哪些动作。拒绝不遗留未批准变更。批准后在原任务继续，每一步可复查，每个外部效果按稳定键去重。                    |
| D12-04 | P1／本地控制复现及源码 | `/handoff <名字>` 只保存自由文本，简报走原绑定，交还仍走原 initiator/operator 权限。现有 handoff 代码建立等待项和更新会话 assignee，未等待已运行子任务停到安全点。另有两个探针复现通用批准、拒绝均消费 `human_handoff`，但未调用清除人工接管的方法。飞书卡片使用同一 `allowedActions`。 [命令](../../lib/connectors/commands/handoff.ts#L109) · [执行](../../lib/execution/delegation-handoff.ts#L267) · [投影](../../lib/execution/run-reducer.ts#L136) · [飞书按钮](../../lib/connectors/adapters/lark/run-presentation/driver.ts#L337) · [交还](../../lib/execution/control-handlers.ts#L600) | 已验证的接手人看到摘要并能接受和交还。卡片与文本都指向同一 handoff。接手状态只在安全暂停或明确标记待暂停后更新。                                    |
| D12-05 | P1／源码               | Direct 后台续跑在旧 child 写 `run.resumed`，入站重放建立独立 child，未写显式替代关系。结算仍可能把旧 child 当活动尝试。另一边界是运行先结算，最终答复稍后入队，首条或后续分段 enqueue 失败时已完成状态与交付状态可不同。 [恢复](../../lib/ai/agent/recovery/reconcile-crashed-runs.ts#L308) · [重放](../../lib/connectors/runtime.ts#L2439) · [结算](../../lib/execution/delegation-bridge.ts#L138) · [最终入队](../../lib/connectors/runtime.ts#L3637)                                                                                                                                          | 完整 drain replay 后，只有一个当前尝试。执行完成、产物可取、IM 投递成功各自可见。Host 中断及部分分段失败均能补投，不重复执行。                      |
| D12-06 | P1／源码               | `/resume` 已有带时限的列表快照，活跃 run 和审批迁移也已接线。迁移时先停旧运行绑定再写新的，部分审批 enqueue 错误被吞掉后仍计入已迁移。外层在 migration 抛错后仍可能回复续办成功。 [命令](../../lib/connectors/commands/dispatch.ts#L823) · [绑定](../../lib/connectors/cross-channel-continuity.ts#L183) · [审批投递](../../lib/connectors/cross-channel-continuity.ts#L327)                                                                                                                                                                                                                     | DM 投递或写入失败时能看到部分状态并从同一操作重试。新目的地准备就绪后切换旧目标，旧按钮和新按钮不能分别决定同一审批。快照失效后要求稳定 ID 或刷新。 |

### 通用分发复核

- Renderer `dispatch_agent` 的 `collect`、`cancel` 仍先按 supplied run ID 执行，CLI 有 root 归属语义。前景 attempt 的副作用重试保护仍只在 `p.background` 分支。11 月已有隔离反例，本轮复查入口源码。优先使 collect、cancel、resume 使用同一归属判定，并为前景 lost-ACK 加单次执行断言。 [Renderer](../../lib/ai/agent/execution/delegation/dispatch-agent-handler.ts#L61) · [CLI](../../cli/src/agent/subagent-dispatch.ts) · [重试](../../lib/ai/agent/execution/delegation/dispatch-run.ts#L529)
- 跨 Host 预检从 `find` 的 provider override 或 model-name 首个匹配选择 deployment，同名模型仍可把错误 provider 或凭据写进要求。继续运行的 fidelity 字段已区分上下文接续。 [预检要求](../../lib/thread-handoff/orchestrator.ts#L159)
- A2A 的 `input-required`、`auth-required` 当前转换为当前 turn 成功结束。外部 child launcher 把通用成功映射为 completed，仍有将「等待补资料或授权」显示为完成的边界。应带回 task/context ID、等待原因及按能力恢复。A2A mapper 单测通过，真实委派界面尚待贯通验证。 [A2A mapper](../../packages/agent-a2a/src/client.ts#L354) · [外部子运行](../../lib/execution/launch-child-run.ts#L327)
- 飞书话题目的地丢失、合法事件重复处理、历史补偿以及慢附件抢跑是扩量前的相邻风险。本轮引用并追踪与委派直接相关的边界，完整接口审计见既有记录。 [飞书 IM 审计](2026-12-01-feishu-im-audit.md#按影响排序的问题)

### 业内实践对照

| 参考                                       | 已文档化的做法                                                                                                               | 可应用到 Cognia 的部分                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex in Slack、GitHub Copilot cloud agent | 从 Slack 会话发起，带会话上下文并链接任务。Copilot 的协作任务展示 repo、分支、状态及 PR，并对发起和 steer 做仓库写权限校验。 | 从飞书消息或话题选定任务，确认可用上下文、环境和回报位置，快速返回可再次打开的任务链接。 [Codex](https://openai.com/index/codex-now-generally-available/) · [Copilot](https://docs.github.com/en/copilot/how-tos/copilot-integrations/integrate-cloud-agent-with-slack)                                                                  |
| Linear Agents                              | 人类仍是 issue assignee，Agent 可被独立委派。Agent Session 显示等待输入、活动、完成等状态，并保留外链。                      | 持久区分请求者、负责人、执行者、审批者及交付对象。支持按人和状态找回任务。 [分配和委派](https://linear.app/docs/assigning-issues) · [Agent Session](https://linear.app/developers/agent-interaction)                                                                                                                                     |
| OpenClaw                                   | 以账号、会话和话题做路由。子 Agent 独立话题绑定只开放给具备相应能力的通道，其他通道可跑一次并回报来源会话。                  | IM 能力按通道声明。飞书先保留精确的原话题目标，支持独立子话题的通道可另开执行空间。 [渠道路由](https://docs.openclaw.ai/concepts/provider-routing) · [子 Agent 会话](https://docs.openclaw.ai/tools/subagents/thread-bound-sessions)                                                                                                     |
| Slack Events、飞书回调、Temporal           | 平台对事件确认有短时限。Temporal 用持久历史恢复，要求外部 Activity 具备幂等设计以承受重试。                                  | 区分平台 ACK、任务已受理、启动、运行完成和结果已送达。在持久事件及副作用层分别去重，对未知效果做对账。 [Slack](https://docs.slack.dev/apis/events-api/) · [飞书](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/receive-and-handle-callbacks) · [Temporal](https://docs.temporal.io/activity-definition) |
| A2A                                        | 用独立的 task/context、状态、artifacts、查询和取消操作表达长任务，补输入与补授权是中断态。                                   | 在现有 `ExecutionRun` 及 interrupt 上保留同样的状态区别，按执行器透出支持的控制。 [规范](https://a2a-protocol.org/latest/specification/)                                                                                                                                                                                                 |

### 建议顺序和验收

1. **修复当前链路。** 先修 `/delegate` 升级、精确选中和权限，补 IM 派发的 run binding、稳定操作键和审批后的继续。统一交接动作与授权。验证双人双任务、同事件重投、批准重放、Host 中断和卡片失效，分别断言任务数、外部效果次数、控制范围及目标话题。
2. **飞书单任务试点。** 以消息或话题操作触发，一次确认来源范围、目标 Agent／Squad、执行环境和交付物。展示任务编号、来源链接、当前状态和有效控制动作；将待补充、待审批、完成待交付、已交付投影回原话题，并允许在 Cognia 跳转同一任务。首批使用已绑定项目的只读或产物草稿任务。目标选择优先使用项目和管理员显式绑定，无法确定时询问用户。
3. **补任务视图和跨端管理。** 用现有 `ExecutionRun`、run binding、interrupt、governed outbox 和 placement 承载查询、变更权限和审计。打通手机和桌面入口后，再扩到多 Host/外部 Agent 及规则自动分发。扩量前以受控飞书租户和 paired Host 证明离线、授权撤销、线程隔离和失败补偿。

复杂度按试点估计为跨 IM 适配器、Host 与客户端的中等规模，技术与耦合偏高，关键依赖是固定身份、持久交付与跨渠道权限。产品需求中的首选环境及允许的外部副作用仍待确定。真实租户、客户端和 Host 故障验证成本较高。建议顺序基于当前源码证据，尚未选定技术方案。

### 本轮验证

- 两轮仓库 Jest 合计 20 个套件，18 个通过、2 个失败，467 项通过、14 项失败。失败来自 `bus.axis-routing.test.ts` 的 11 项与 `dispatch-task.test.ts` 的 3 项。前者 mock 未导出 `normalizeForRedaction`，在路由前异常。后者空设置触发当前跨会话默认审批，测试预期直接出站。
- 在 `.cache/im-delegation-recheck-2026-12-01/` 单独复制两个测试夹具，前者保留真实新导出，后者为旧直接出站场景显式设置 `shadow`，25 项全部通过。仓库原用例的 14 项仍失败；差异确认用于排除夹具原因，不改变生产默认值。
- 另有 3 个合成探针通过，确认固定身份运行升级产生空委派，以及两种通用决策均能消费 `human_handoff` 而未走清除接管。使用真实命令、执行控制和数据库逻辑，以及 IndexedDB、会话定位或 assignee 写入替身。测试源存于上述 `.cache`，可用 `pnpm test --config .cache/im-delegation-recheck-2026-12-01/jest.config.ts --runInBand -t 'IM (delegation|handoff control) audit probe'` 重跑。
- 独立只读复核检查了目标归属、人工交接、恢复 attempt 和最终回执。真实飞书／Slack 租户、原生卡片点击、手机与 Host 断连重启尚待验收。本轮仅更新证据记录。

## 2026-12-01 对抗性复审

> 做一次对抗性审查，发现更多的问题

底线是同一用户意图只确认一次、精确控制同一任务，未知远端结果可继续对账。继续使用本地 `dev@459a8563fe`。两位独立 reviewer 分别审查 IM 交互和 Host/派发，取证期间没有对真实租户或其他机器发出操作。

**修正上一轮能力表。** 当前已有 IM Issue 产品路径。Agent 可以调用 `issues.create` 生成确认卡，经用户选择项目建 Issue，再从 Issue 卡选择支持的执行器并运行，保留来源消息。剩余缺口集中在从选中消息直接调用这条能力、通用任务控制，以及下表的去重和作用域。单 Squad 只允许一个活动运行属于明确约束。后续可改善 IM 用户遇到忙碌后的排队、拒绝和重试反馈。 [IM 建 Issue](../../lib/skills/built-in/issues/create.ts#L70) · [Issue 运行入口](../../lib/issues/im/callback-handler.ts#L275) · [Squad 约束](../../lib/squads/squad/start-squad-run.ts#L395)

### 新增问题与验证

| ID  | 优先级与证据             | 发现                                                                                                                                                                                                                                                                                                                                                                                                                    | 可判伪的修复验收                                                                                                |
| --- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| A01 | P1 · 本地复现＋调用链    | 飞书通用运行卡使用裁剪过的标识控制任务。普通 IM 工具审批的复合 interrupt ID 超过 96 字符后变成 `opaque-…`，飞书卡把它写入回调，Bus 用原始持久 ID 比较并判过期。带恢复后缀的 run ID 也可能超限。专用工具审批卡另有自己的标识路径。 [投影](../../lib/connectors/run-presentation/runner.ts#L182) · [卡片](../../lib/connectors/adapters/lark/run-presentation/driver.ts#L359) · [校验](../../lib/connectors/bus.ts#L3739) | 保留 PII 裁剪，使用绑定到真实 run、interrupt、受众和修订的控制引用。生产形态长 ID 可以批准/拒绝，错误目标被拒。 |
| A02 | P1 · 本地复现＋调用链    | 通用降级投递成功会记作 `degraded`，文本控制只查 `active`。同一条准确引用的 Stop，在 active 绑定成功，在 degraded 绑定不执行。通用卡也未展示已注册的文字操作提示。Slack 原生流声明不支持互动控制，是能力边界。 [投递状态](../../lib/connectors/run-presentation/runner.ts#L445) · [文本入口](../../lib/connectors/follow-up-control.ts#L189) · [通用卡](../../lib/connectors/activity/activity-to-a2ui.ts#L375)          | 已送达的降级卡可以通过该通道可用的明确入口操作。已失效的引用提示失效，能力不足的卡引导打开任务。                |
| A03 | P1 · 本地复现 · 配置条件 | Workflow 审批在 `audit` / `off` 模式按单个按钮写决策。同卡取消已结算后另一按钮仍可批准并实际生成一个 run。默认 `enforce` 会一起消费同卡按钮。 [非强制分支](../../lib/connectors/hitl/workflow-approval-handler.ts#L116) · [强制分支](../../lib/connectors/callback-authorization.ts#L140)                                                                                                                               | 所有配置都按同一个审批请求封账。授权是否只审计与决定是否已生效分别处理。                                        |
| A04 | P1 · 本地复现            | 同一 IM Issue 草稿的两次合法确认可并发创建两条 Issue。两次处理都能先读到 source proof，各自建 Issue，随后才清理同卡按钮。 [证明、创建和清理](../../lib/issues/im/callback-handler.ts#L354)                                                                                                                                                                                                                              | 并发确认或提交回执丢失，仍只创建一条 Issue，后续确认返回同一 ID 或已取消。                                      |
| A05 | P1 · 本地复现＋路由      | `im.dispatch_task` 回报已经绑定指定 Character，旧 Squad/Workflow 仍可优先，原有 `characterDisabled` 也未清除。探针验证实际写入与 resolver 结果。 [写入](../../lib/skills/built-in/im/dispatch-task.ts#L174) · [优先级](../../lib/connectors/runtime.ts#L2115)                                                                                                                                                           | 复用会话只改变已经在确认卡说明的路由，操作回执明确报告下一条消息实际由谁处理。                                  |
| A06 | P1 · 本地复现＋调用链    | IM 即时 Workflow 启动只传来源消息，不传可选 invocation key。相同来源被再次提交给真正的 launcher 时生成两个独立 run。标准入站去重仍在，这个结果没有证明普通平台重投会走到 launcher。 [生产调用](../../lib/connectors/runtime.ts#L2302) · [入参透传](../../lib/workflow/runtime/start-from-im.ts#L48)                                                                                                                     | 入站任务至 workflow admission 使用同一个持久键，模拟启动已落库而回执/入站关联失败后恢复，只有一个 run。         |
| A07 | P1 · 本地复现            | 旧 Host 派发租约失效并被新 runner 领取后，旧 runner 的迟到失败仍可终结新领取的任务。探针中后继 runner 成功返回，最终队列仍是失败。 [领取](../../lib/db/host-dispatch-queue.ts#L125) · [按 ID 结算](../../lib/placement/host-dispatch-runner.ts#L81)                                                                                                                                                                     | 每次领取都有防旧写 token，过期尝试的成功、失败和等待结果都不能覆盖后继者。                                      |
| A08 | P1 · 本地复现            | 目标在票据有效期内已接受，响应丢失后，源端本地过期清理解除源锁。此后合法接受证明被拒，目标会话仍是冻结态。使用一套 DB 模拟双方角色验证状态机。 [过期清理](../../lib/db/thread-handoff-tickets.ts#L106) · [接受证明校验](../../lib/thread-handoff/service.ts#L360)                                                                                                                                                       | 目标已接受但双方中间断网，TTL 后重连仍能恢复到同一次交接。源端解锁需要对方未接受或回滚证明。                    |
| A09 | P1 · 源码                | 跨 Host Handoff 先读 transcript、处理附件并算 digest，再冻结源。冻结事务未比较 transcript revision。消息可能在两步之间写入，目标接到较旧的快照，源之后变成只读。 [构造顺序](../../lib/thread-handoff/orchestrator.ts#L111) · [冻结事务](../../lib/thread-handoff/service.ts#L33)                                                                                                                                        | 在取快照到冻结之间插入消息，系统使用包含该消息的快照，或明确报冲突并安全重试。                                  |
| A10 | P1 · 源码                | 独立手机接收方预检所请求的工作区后，导入和接受调用未传项目绑定。导入可能按手机当前 UI 项目落库。Host RPC 接收路径有显式绑定。 [手机导入](../../lib/thread-handoff/standalone-receiver.ts#L79) · [项目默认](../../lib/chat/import-handoff-session.ts#L265) · [Host RPC](../../lib/thread-handoff/host-dispatch.ts#L174)                                                                                                  | 手机当前停在项目 A，交接要求项目 B，导入、历史和后续执行都落在 B，无法绑定时拒绝。                              |
| A11 | P1 · 源码                | 远端 Workflow App 已受理但源端没收到结果时，取消会终结源队列。重启可能失去取回运行 ID 的机会。即使迟到确认收到，取消 RPC 异常也只记日志。 [源端取消](../../lib/workflow/apps/app-run-placement.ts#L731) · [迟到确认](../../lib/workflow/runtime/schedule-handoff-delivery.ts#L180)                                                                                                                                      | 目标已启动、响应丢失时取消并重启，界面先显示待确认。恢复同一远端 run 身份并确认停止后再终结。                   |
| A12 | P1 · 独立本地复现        | Room → Squad 补投读报告时，一次临时查询错误会转为空对象，仍写入稳定 outbox 回执。由于已有回执，下一轮跳过，之后补写成功文本也仍返回旧回执。独立探针使用真实 reconcile 和 outbox，注入一次报告读取异常。 [补投](../../lib/squads/room-handoff/settle.ts#L183) · [去重](../../lib/db/background-tasks.ts#L204)                                                                                                            | 报告读取暂不可用不消耗正式交付键。恢复后同一 outbox 交付完整结果一次。                                          |
| A13 | P1 · 源码                | 跨渠道 `/resume` 成功补发审批卡时，工具卡可能保留整次请求的放行按钮却丢掉原收件人预览。计划卡重建为通用说明与固定 revision，原卡带计划、风险说明和实际 revision。 [补发](../../lib/connectors/cross-channel-continuity.ts#L288) · [工具原卡](../../lib/connectors/hitl/tool-approval.ts#L292) · [计划原卡](../../lib/connectors/hitl/plan-approval.ts#L202)                                                             | 新卡显示相同的目标、范围和版本。无法安全重建的审批只提供回到原审批详情的入口。                                  |
| A14 | P2 · 源码                | Retry 成功后更新旧运行快照但不增加 revision。IM 投影跳过 finished 和未增加 revision 的绑定，旧卡仍显示 Retry，回调也没有显示替代 run ID。 [重试处理](../../lib/execution/run-control.ts#L512) · [呈现观察](../../lib/connectors/run-presentation/runner.ts#L743)                                                                                                                                                        | 成功重试后旧卡显示已替换和新任务链接，再点 Retry 返回同一替代。                                                 |

### 结果与边界

- 修复次序先处理审批单次决定、issue 去重、稳定控制引用和 Host 租约结算。IM 扩量前验证来源工作区、跨端审批可见性，以及在交付和远端取消未知时的对账。入口可以直接接到已有 Issue 创建与运行能力。
- 8 个隔离套件共跑 9 个观察性探针，覆盖 A01–A08。A03 分别测试 `audit`、`off`。观察性断言通过表示缺陷条件被复现，不是产品已修。A05、A06 的用户端后果由执行边界和实际调用链共同支持。
- 独立 reviewer 使用真实投影、飞书卡片渲染、回调解析和 Bus，以合成 ID 复现 A01 的两种拒绝。另用实际 Room 补投和 outbox 加 fake IndexedDB 复现 A12。首次报告读取异常后写入空结果，第二次扫描跳过，后续含正确报告的 upsert 仍保留空结果。
- 另跑 9 个原有定向套件，8 个通过，共 156 项通过。原 Workflow 审批套件在模块加载时遇到 `Cannot access 'CONNECTOR_DELIVERY_DENIED_CODE' before initialization`。隔离版去掉该套件的 pass-through spy，使用实际投递网关跑完两条审批探针。测试期间没有发真实消息。
- 隔离夹具位于 `.cache/im-delegation-adversarial-2026-12-01/`。复跑用 `pnpm test --config .cache/im-delegation-adversarial-2026-12-01/jest.config.ts --runInBand -t 'adversarial delegation audit'`。飞书卡点击、真实客户端和多 Host 环境验收仍开放。用户选择交付本轮本地独立复核结果。

## 2026-12-01 IM 长等待与极端场景

> 关于IM需要考虑更多的极端的情况，比如说长时间等待或者其他各种情况，你研究一下

基线为本地 `dev@459a8563fe`。面向飞书、Slack、Telegram 等通道上的 IM 发起者、处理者和审批者，审查任务在过夜、断网、排队、切换会话、权限变化和结果迟到时是否仍能定位、管控和交付。现有支持、缺陷与建议验收分别注明。未连接实际租户。

### 当前的时钟与状态

| 时钟           | 当前路径与默认值                                                                                                                                                                                                | 对长等待的含义                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 模型和工具执行 | 普通 Direct capture 传入 15 分钟 wall clock、2 分钟流 idle。后者首事件后启动，在权限和工具等正常静默中暂停。当前 IM 入口未打开停计 wall clock 的参数。                                                          | 冷启动或卡住工具仍受 15 分钟限制；第 14 分钟才发起审批，活的 turn 可能只剩约 1 分钟。15 分钟是此类单轮预算，后台承诺、外部执行器和长工作流分别有自己的生命周期。 [IM capture](../../lib/connectors/runtime.ts#L2967) · [执行计时](../../lib/ai/agent/execution/run-and-capture.ts#L833)                                                                                                                                                               |
| 人的决定       | 工具审批和 `ask_user` 活等待默认 10 分钟，IM Squad 计划审批活等待 30 分钟。普通工具中断持久记录默认 30 分钟；工具按钮没有显式业务截止时间，通常落在通用绑定 TTL。                                               | 同一请求的 UI、模型、持久中断可以在不同时间认为它已过期；重启后尤其明显。这些数字也不能替代目标平台的回调可用时间。 [工具中断](../../lib/connectors/hitl/tool-approval.ts#L276) · [审批注册](../../lib/ai/agent/execution/hitl/approval-registry.ts#L219) · [提问注册](../../lib/connectors/hitl/ask-user-registry.ts#L25) · [计划审批](../../lib/connectors/hitl/plan-approval.ts#L231)                                                              |
| 工作承诺       | Workflow 启动审批默认 24 小时，决定写入后可恢复且不会因卡超期而清理。人工接手默认 24 小时 SLA，超期记逾期并保留 pending。                                                                                       | 仓内已经有适合长等待的正例。Workflow 的批准之后仍可保留原运行身份；人工一直没接完需要提醒或转派流程。 [Workflow 持久决定](../../lib/connectors/hitl/workflow-approval-handler.ts#L208) · [回执保护](../../lib/connectors/callback-binding-cleanup.ts#L78) · [人工交接 SLA](../../lib/execution/delegation-handoff.ts#L385)                                                                                                                            |
| 通道与恢复     | 文本 follow-up 约 10 分钟，跨会话编号快照 15 分钟。已激活未过期会话默认回补近 24 小时内、每会话至多 100 条可执行消息。入站部分终态历史保留 7 天，`recovery_required` 行按 30 天被清理，出站终态默认保留 14 天。 | 这些分别是控制、历史补收和诊断数据生命周期。测试 10 分钟、15 分钟、24 小时、72 小时和 30 天边界，才能验证同一任务是否还可查询和重新交付。 [文本动作](../../lib/connectors/run-presentation/follow-up-items.ts#L96) · [会话编号](../../lib/connectors/commands/dispatch.ts#L112) · [历史补收](../../lib/connectors/history-recovery.ts#L12) · [入站留存](../../lib/db/connector-inbound-jobs.ts#L718) · [出站留存](../../lib/db/outbound-jobs.ts#L125) |

### 专项发现

| ID  | 证据                 | 行为及影响                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W01 | 本地合成时钟＋调用链 | late permission 可以被执行时钟提前打断。探针确认 idle 仍暂停，wall clock 按原 deadline 到期。Host 重启后，仍在 30 分钟中的持久中断可以被列成待审批，但后台没有原内存 waiter；恢复态 Agent 卡也未提供同样的继续动作。旧按钮应引导回同一任务恢复或重新申请。 [计时](../../lib/ai/agent/execution/run-and-capture.ts#L849) · [中断恢复](../../lib/execution/run-control.ts#L389) · [卡动作](../../lib/execution/run-reducer.ts#L132) |
| W02 | 现有用例确认         | `ask_user` 在超期、运行被中止时，把结果交给模型的文本仍说用户主动关闭问题。审计和部分卡片区分超期，与模型收到的意图不一致。 [超期与取消](../../lib/connectors/hitl/ask-user-question.test.ts#L987) · [结果格式化入口](../../lib/connectors/hitl/ask-user-question.ts#L946)                                                                                                                                                        |
| W03 | 本地边界探针＋调用链 | 静默时段、限流或离线可能让审批卡尚未送达而等待已超期。发卡走一般出站队列，结算等发送回执至多 5 秒，拿不到消息 ID 就返回。迟到送达时可能继续显示按钮。测试注入迟到回执，未观察到自动补闭合。此发现涉及可见状态，不能据此认定迟到批准能执行。 [静默排队](../../lib/connectors/outbound-runner.ts#L1213) · [卡片结算](../../lib/connectors/hitl/approval-card-state.ts#L28)                                                          |
| W04 | 本地回补探针＋调用链 | Host 离线期间漏收的 `/goal stop` 补收时进历史，较旧普通请求也只存历史。引用旧卡的普通文字则可能进入常规路由。已过期的 topic 整体跳过回补。探针核对分类与转交，未调用模型。 [补偿条件](../../lib/connectors/history-recovery.ts#L49)                                                                                                                                                                                               |
| W05 | 本地命令探针         | `/sessions all` 编号在快照内固定，15 分钟后 `/resume #1` 回退到最新列表。列表重排时复现了接续了另一个会话。Host 重启导致内存快照丢失也落入相同分支。 [快照过期分支](../../lib/connectors/commands/dispatch.ts#L823)                                                                                                                                                                                                               |
| W06 | 独立源码复核         | Telegram ForceReply 把回复关联到存储的提示消息，该绑定使用通用 TTL。提问的内存 waiter 已超期时，Bus 的专用入口找不到它，仍可能交给通用回调处理器发起新的模型 turn。这里说的是绑定仍有效的晚到自由文本，专用按钮和实际模型启动还有各自条件。 [ForceReply 绑定](../../lib/connectors/adapters/telegram/index.ts#L787) · [提问识别](../../lib/connectors/bus.ts#L4202) · [通用回退](../../lib/connectors/bus.ts#L4648)               |
| W07 | 现有用例确认         | 一个长轮次可阻塞同一会话后续任务。100 个队位用满后，额外消息变成 `history_only` 并记诊断，当前分支没有任务级拒绝回执。等待中的普通任务有权限收紧保护，出队时长及是否仍值得执行仍需要业务规则。 [队列溢出](../../lib/connectors/bus.ts#L1834) · [现有行为用例](../../lib/connectors/bus.turn-queue.test.ts#L452) · [权限收紧](../../lib/connectors/bus.ts#L2055)                                                                   |
| W08 | 现有用例确认         | 30 天后仍待恢复的入站记录可被 sweep 删除。后台任务若继续显示可恢复，需要明确其对应的恢复材料是否保留；目前验证到删除行为，真实跨端任务卡对清理结果的反馈待验收。 [清理路径](../../lib/db/connector-inbound-jobs.ts#L744) · [回归用例](../../lib/db/connector-inbound-jobs.test.ts#L695)                                                                                                                                           |
| W09 | 本地合成时钟         | 工具审批内存注册没有绝对截止字段。合成时钟已跨过等待期限但 timer 尚未执行时，真实 registry 仍接受决定。真实 Host 休眠唤醒的事件顺序待验证。期限比较应随接受决定执行，且与任务、卡片和回执共享同一截止。 [等待注册和决策](../../lib/ai/agent/execution/hitl/approval-registry.ts#L219)                                                                                                                                             |

### 16 个验收场景

下表的预期是建议产品契约。带 W/A 编号的格子可追溯到当前已核实路径。其余是待故障注入或真实租户验证的场景，不能据此登记为现存缺陷。

| 场景                                   | 用户应该能看到或做到                                             | 故障注入及通过标准                                                                                                       |
| -------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| E01 · 冷启动或等待 Host                | 已受理、等待 Host、实际启动可区分。                              | Host 10 分钟不可用。任务只有一个 ID，可查询或取消，另一个会话仍可工作。                                                  |
| E02 · 长工具持续执行                   | 有最后进度或最后心跳、执行环境和处理下一步。                     | 60 分钟真实工作有心跳；另测卡死无心跳。区分卡住、预算耗尽和停不下来。                                                    |
| E03 · 人在 23:59 被询问                | 等待可见，当前步骤可安全挂起时释放执行槽。                       | 合成经过 10 分钟、隔夜、周末。其他任务不被饿死，仍可定位原待办。W01、W07。                                               |
| E04 · 询问迟到或被忽略                 | 超期、明确拒绝、主动跳过、运行终止各有独立结果。                 | 过期前后各 1 毫秒、Host 挂起再唤醒、跨时区/DST，不靠定时器回调先跑才保护截止。W02、W06、W09。                            |
| E05 · 按钮过期或消息被撤回             | 从旧引用看到状态和最新同任务入口。                               | 多端点击旧卡、编辑被拒或删除消息，旧选项不能作用于新修订，也不转成普通模型输入。W03、A01、A02、A14。                     |
| E06 · Host 重启时正待审批              | 查询仍显示待办或理由明确的恢复态，能重新申请。                   | 分别在显示前、显示后、用户同意已落库后重启。已持久接受的决定只应用一次；仅有卡片时重新建立等待，保留审核范围。W01、A03。 |
| E07 · 卡住的任务后面收到一批委派       | 需要给每个明示请求排队、拒绝或取消结果。                         | 100/101 及两会话合并高压，区分任务和普通聊天。控制及审批有独立处理额度。W07。                                            |
| E08 · 离线时先发任务，再取消           | 回连能查到哪些已收到，哪些取消仍要确认。                         | 排列创建、补充、取消、审批的乱序与重投。已观察到取消时不会按旧消息自动派发；缺证据时显示停止待确认。W04、A11。           |
| E09 · 群里两个人同时补充不同任务       | 针对明确任务、修订和发起人归属。                                 | 两个 task、相同文本、两条话题，晚到引用不能进入另一运行。W04、W05、W06。                                                 |
| E10 · 私聊、群和桌面之间移动           | 同一任务可打开；消息和权限作用域受目标约束。                     | 保留或撤销旧入口按明确策略。在新卡不可达时双方状态可恢复，批准依据完整。A13。                                            |
| E11 · 所有人离开或授权变更             | 等待有原因，能重新指定有权处理的人。                             | 申请后用户离群、Bot 发件权限被撤、凭据轮换、仓库权限收紧。恢复、批准和投递前再次检查，有变更时按新范围重新确认。         |
| E12 · 源消息编辑、撤回，附件 URL 过期  | 用户看得到不可继续的依据或补发材料入口。                         | 提交、待审批、执行和交付各点编辑/撤回；已确认版本有来源证据，撤回后是否可继续有明确定义。附件不可回取时保留其余进度。    |
| E13 · IM 可被动回复窗口消失            | 结果可在任务页取回，或可在重新取得合法联系后投递。               | 触发回复窗口失效、Bot 被移除、原话题封存或主群可见但话题不可用。不得自动改发到主群；跨渠道发送须有既定授权。             |
| E14 · 输出发了一半，或平台成功回包丢失 | 能区分产物已生成、部分送达、结果待对账、送达失败。               | 多段文本＋文件，分别在每个外部效果前后断开。补投使用稳定身份，不重跑任务或重复发已确认分段。A07、A11、A12。              |
| E15 · 30 天后回来继续                  | 任务仍可查；若检查点或凭据已清理，显示已过恢复期和可用替代操作。 | 清理前后检查任务入口、附件引用、出入站收据，清掉大对象后保留足够的摘要和动作状态。W08。                                  |
| E16 · 翻回旧列表、旧卡或消息引用       | 只对稳定 task ID 或有效选择做控制。                              | 列表重排、快照过期、分派重试和迁移后点击旧控制，告知轮次已变并给新入口，不应用到最近活动项。W05、A14。                   |

### 可借鉴的长等待设计

- **三类状态各自可见。** 执行可排队、运行、暂停或结束；人工决策可待回答、拒绝、超期或需要重新确认；交付可待发、部分送达、送达、失败或待对账。任务详情始终展示稳定 ID、等待原因、谁可处理、最后进展及可用动作。后台等待资源状态与提醒独立。Temporal 对应使用持久 timer 和独立的 Signal、Query 等操作。 [Temporal Timers](https://docs.temporal.io/develop/typescript/workflows/timers) · [Temporal Message Passing](https://docs.temporal.io/encyclopedia/workflow-message-passing)
- **晚到的动作对同一任务有明确答复。** 任务等待期限持久化，服务端按提交时间、角色、请求修订及目标比对，同一决定原子生效。需重问时签发新引用，旧引用只用于查状态。AWS 的 callback token 在任务超时时换代，heartbeat 另外用于失联检测。 [AWS callback token](https://docs.aws.amazon.com/step-functions/latest/dg/connect-to-resource.html) · [AWS heartbeat](https://docs.aws.amazon.com/step-functions/latest/apireference/API_SendTaskHeartbeat.html)
- **IM 卡片是入口和投影。** 平台确认、产品受理、执行完成、结果送达各有回执。按通道能力选择卡片、原话题文本或任务链接。飞书延迟更新 API 描述了短回调和稍后更新的分离；Slack 事件重投有窗口，因此平台补发无法担任任务恢复账本。 [飞书延迟更新](https://open.feishu.cn/document/server-docs/im-v1/message-card/delay-update-message-card) · [Slack Events API](https://docs.slack.dev/apis/events-api/)

### 建议首条验收旅程

先跑「晚上发起 → Agent 需要补资料 → 安全挂起 → Host 重启且跨过卡片 TTL → 次日旧卡提示并打开同一任务 → 有权人员重新确认 → 完成 → 原话题只收到一次结果」。再用同一旅程改成离线取消、审批人在等待期间撤权、原话题不可投递，确认所有分支可查询、所有外部动作依旧按原范围校验。实现的耦合主要在 IM 入站和出站、运行控制、任务持久状态与操作授权，真实客户端验收成本偏高。首批等待政策及提醒节奏留作产品决策。

### 本轮验证

- 主轮 10 个仓库原有 Jest 套件、380 项通过。独立复核另有 5 个套件、221 项通过，与主轮有重叠。独立复核额外运行的 Workflow 审批原套件仍因 `Cannot access 'CONNECTOR_DELIVERY_DENIED_CODE' before initialization` 未取得测试结果，见 X7。
- 5 个隔离套件、6 个观察性探针通过。覆盖长 turn 在权限等待中结束、绝对期限已过但计时器未执行、发卡回执迟到、错过离线停止、话题过期不回补，以及编号过期恢复到不同会话。用到假时钟、fake IndexedDB 和受控协作者。探针通过说明现有行为被观察到。
- 启动时基线为 `459a8563fe`。共享分支随后有其他提交，复核 `lib/connectors`、`lib/execution`、相关入站/出站表及 capture/审批 registry 与该基线一致。未连接真实租户，也未执行实机休眠或重启。
- 隔离夹具位置为 `.cache/im-long-wait-audit-2026-12-01/`。可用 `pnpm test --config .cache/im-long-wait-audit-2026-12-01/jest.config.ts --runInBand -t 'IM long-wait audit'` 重跑。

## 2026-12-01 IM 长等待对抗性复审

> 做一次对抗性审查，发现更多的的问题

本轮以本地 `dev@5dca542a4e` 开始。从长等待验收矩阵出发，查验停止后续状态、跨端相反决定、等待超时与终态竞争、大量排队及后台替代投递。取证期间共享分支推进至 `cae50aa2d5`，本轮核对的 Connector、通知、Goal、Squad gate、关联存储和 Workflow runtime 文件无差异。

### 取消、续办与入站任务

| ID  | 证据                     | 发现                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 验收                                                                                                          |
| --- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| L01 | P1 · 节点探针            | Workflow `waitReply` 有 timeout 和匹配事件两种结算，未监听 `ctx.signal`。发出 abort 之后仍订阅，匹配到晚回的消息后返回 `replied:true`。外层 Workflow 的已取消写入另有保护，本探针没有观测到后续节点继续运行。 [节点等待](../../lib/connectors/workflow-nodes.ts#L549) · [Workflow 取消](../../lib/workflow/runtime/cancel-run.ts#L32)                                                                                                                    | 取消马上释放 timer 和 listener，晚消息进正确的新等待或正常对话，已取消的节点无成功结果。                      |
| L02 | P1 · 运行边界探针＋源码  | `/goal stop` 更新目标并通知已登记的 aborter，但 IM headless driver 没有注册该控制器。一个等待中的 turn 迟到后，headless runner 先调用 `onTurn` 投递，再按 generation 拒绝更新。探针看到已停止的目标仍调用晚到输出协作者。未执行真实模型或外发工具。 [Goal 停止](../../lib/goal/runtime.ts#L641) · [headless 控制器](../../lib/scheduler/executors/goal-headless-runner.ts#L388) · [投递顺序](../../lib/scheduler/executors/goal-headless-runner.ts#L463) | 停止通知当前执行器；确认前显示待停止。晚到旧 generation 结果可保留审计，不经原发件路径发布。                  |
| L03 | P1 · 两个本地探针        | 状态和 driver 生命周期可分离。Goal 已应用命令，但确认消息 enqueue 抛错时，启动 driver 的代码没有运行。暂停后马上恢复时，旧 driver 仍占内存去重键，新的启动返回，旧 driver 退出后没有交接，目标可保持 active 而无 driver。 [命令顺序](../../lib/connectors/commands/goal.ts#L90) · [driver 去重](../../lib/connectors/commands/goal.ts#L213) · [driver 清理](../../lib/connectors/commands/goal.ts#L324)                                                  | 已接受的目标由持久驱动身份启动，确认独立补投。恢复等待旧 generation 停稳后接管，后续重复恢复复用同一 driver。 |
| L04 | P1 · 两个 IndexedDB 探针 | IM 入站租约与结算不关联。重领后旧尝试可按原 job ID 结算并清除新租约。另一时序是恢复扫描选中旧 running 行，紧接着该尝试已写 completed，但扫描后续写又把它变成 `recovery_required`。不同于上一轮跨 Host 调度队列，本轮验证的是 Connector 自己的入站任务表。 [领取与结算](../../lib/db/connector-inbound-jobs.ts#L461) · [恢复扫描](../../lib/db/connector-inbound-jobs.ts#L610)                                                                            | 补入相同 claim/generation，扫描和改写使用事务内状态比对。两种顺序各只留下正确的一次终态。                     |

### 审批回执、晚到按钮和出站

| ID  | 证据                        | 发现                                                                                                                                                                                                                                                                                                                                                                                                                               | 验收                                                                                     |
| --- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| L05 | P1 · 独立本地复现           | 已批准 Workflow 的固定版本要求不同输入，产生确定的 `input-schema-violation`。回执保持 pending，恢复轮询每 5 秒重新尝试，超过 24 小时卡片 TTL 后也继续保留。探针完成两次实际恢复，仍然没有 run 或错误回复。 [输入校验](../../lib/workflow/runtime/execution-authority.ts#L379) · [恢复循环](../../lib/connectors/hitl/workflow-approval-handler.ts#L263) · [恢复时钟](../../lib/connectors/hitl/workflow-approval-handler.ts#L321)  | 区分确定拒绝与可恢复故障；永久错误写一次终态与修正入口，瞬时错误保留稳定 ID 和有界重试。 |
| L06 | P1 · 独立本地复现           | 同一个 Squad 计划，桌面已经持久拒绝，IM waiter 仍维持可答。真实 gate 读到已决定后退出，未取消 IM delegate。之后 IM 点批准时 registry 返回已处理，并请求将卡片绘制成批准，但 durable state 仍是拒绝。 [评审退出](../../lib/squads/gates/squad-review-gate.ts#L325) · [独立等待](../../lib/squads/gates/squad-review-gate.ts#L419) · [卡片结算](../../lib/connectors/hitl/plan-approval.ts#L312)                                     | 所有端争抢同一个持久决定。输掉竞态的操作反馈已处理并显示相同结果，不写相反卡片。         |
| L07 | P1 · 独立竞态复现           | 回执过期清理扫描时能排除已接受项，但真正删除前没有重读。合法点击在 TTL 前完成授权，扫描后才提交决定时，新写入的 pending 回执可被旧清理名单删除。用合成时钟和提交插入点验证强制模式下删除后没有待恢复回执。 [授权时钟](../../lib/connectors/callback-authorization.ts#L433) · [扫描和删除](../../lib/connectors/callback-binding-cleanup.ts#L78)                                                                                    | 清理事务按当前状态与版本重判。已经接受且未结算的回执在任何排序下均保留。                 |
| L08 | P1 · 独立本地复现           | 飞书 Workflow 权威按钮 binding 到期后查不到，事件携带的通用 surface 仍被普通回调接受。使用真实卡片生成、飞书回调解析和 Bus，点击旧批准后返回通用 approve，提示「已允许」，派发一次普通模型回合入口，Workflow run 为零。模型入口使用替身。 [过期查找](../../lib/connectors/adapters/_shared/a2ui-mapper.ts#L453) · [通用回调](../../lib/connectors/bus.ts#L4648) · [提示](../../lib/connectors/adapters/lark/callback-toast.ts#L77) | 用可查的失效控制引用接收旧按钮。回复已过期和当前任务入口，禁止落入通用模型处理。         |
| L09 | P1 · 独立 runner 复现       | 全局扫描先截取 128 条任务，再去重为会话。一个会话头被暂缓、后面 128 条占满窗口时，同 runner 的另一机器人会话也得不到处理。探针经过至少三轮扫描，第二机器人未发送，挪走一条旧会话积压后立即发送。 [批量查询](../../lib/db/outbound-jobs.ts#L962) · [查找会话头](../../lib/connectors/outbound-runner.ts#L2384)                                                                                                                      | 仍保持单会话 FIFO，按会话头做公平选择。延迟或未知回执只阻塞所属会话。                    |
| L10 | P1 · 独立 runner 复现＋源码 | 通知 `validUntil` 参与首次计划，进入 Connector 投递准备时只传可发送时间，丢失自身期限。独立探针持久化带 `expiresAt` 的通知，将 runner 时钟推进到过期后 1 ms，模拟 adapter 仍被调用，任务变成 sent。 [路由准备](../../lib/notifications/api.ts#L274) · [发前检查](../../lib/connectors/outbound-runner.ts#L1055)                                                                                                                    | 时间上限随通知跨过准备、静默、限流、恢复和发送。到期后记 expired，不发迟到的提醒。       |
| L11 | P1 · 独立 runner 复现＋源码 | 发件人故障切换或负载均衡重建通知 job 时未传 `notificationOperationKey`。故障切换探针中，模拟备用 Bot 送出一次，回执投影忽略这次成功，同时将原通知记 failed。转接后原通知的撤销和订阅校验可被跳过，该路径由源码确认。 [转接重建](../../lib/connectors/outbound-runner.ts#L739) · [通知回执](../../lib/notifications/delivery/receipts.ts#L95)                                                                                       | 转接保持原通知身份、期限和订阅条件，使用最终尝试的回执结算。撤权后的替代不发送。         |
| L12 | P2 · 源码                   | Workflow 启动返回 `ok:false` 时 handler 可以单独发「无法启动」后正常完成，Bus 仍把原审批卡标记 processed。恢复回执也没有原卡片编辑路径。此问题是拒绝状态与审批卡表述不一致，区别于 L05 的异常后无限重试。 [启动拒绝](../../lib/connectors/hitl/workflow-approval-handler.ts#L222) · [卡片处理](../../lib/connectors/bus.ts#L3970)                                                                                                  | 卡片明确区分已接受处理、已启动、启动失败。重启后同一审批卡可补投最终状态。               |
| L13 | P1 · 独立 runner 复现       | Bot 静音检查发生在等待发送信号量之前。16 条发送占满并发、另有一条已领取但尚未调用 adapter 时静音，最后一条仍会发出。会话静音和刚进入免打扰时间使用相同的早期检查，目前仅实测 Bot 静音。 [静音检查](../../lib/connectors/outbound-runner.ts#L1173) · [发送前检查](../../lib/connectors/outbound-runner.ts#L1820)                                                                                                                    | 领取和进队列只代表等待，进平台调用前再次核对最近控制状态。已到平台的发送独立对账。       |

### 对上一轮结论的校正

Workflow 的持久回执确实能跨重启，在正常恢复时单次启动。L05、L07 表明还需要处理确定失败与清理竞争，否则同一持久机制既可能重复尝试，也可能把已接受的决定清掉。L01 的影响目前限定在节点 waiter 和节点结果，已取消的 run 本身还有终态 fence。L06 的相反卡片显示不会把已拒绝的持久评审改成批准。参见上一轮 W01、W06 和 E06–E08。

### 建议验收增补

1. **同一审批三方竞争。** 同时从桌面拒绝、从飞书批准和触发清理，所有端最终显示同一个决定，最多一个运行。另测固定 schema 永久拒绝，只给一次可处理失败。
2. **取消、恢复与末尾结果竞争。** 取消时 waiter 和 driver 可中断。重新创建或恢复后，旧 generation 不能发结果、写终态或吞掉启动。分别在确认失败、旧执行退出前、lease 重领和回执落库后注入故障。
3. **静默和拥堵隔离。** 一条会话累积 128 条投递且头未发送，另一会话仍可发。信号量等待中开静音，后来没进 wire 的消息待发。对带期限的通知演练重启、改发和撤销。

### 验证

- 主轮 9 个既有 Jest 套件、375 项通过。4 个隔离套件中 6 个观察性探针通过，覆盖 L01–L04，包括同一缺陷的两个交错。
- 独立复核分别用真实审批/清理代码和真实出站 runner，配合 fake IndexedDB、受控模型或平台替身。两组各 4 个探针复现 L05–L11、L13。总计 13 项新增发现，12 项有本地复现，L12 由源码确认。尚未执行真实 IM 发送、实机关停和双客户端业务演练。
- 主轮夹具位于 `.cache/im-long-wait-adversarial-2026-12-01/`，复跑用 `pnpm test --config .cache/im-long-wait-adversarial-2026-12-01/jest.config.ts --runInBand -t 'IM wait stress'`。按用户选择交付本轮本地结果。

## 2026-12-02 编号问题状态复查

> 做一次复查

审查基线为 `dev@ada34cfab67f220e0c2ab06729e7da4b3c670fbb`，`git ls-remote` 核对远端 `refs/heads/dev` 返回同一提交。保留共享工作区的其他工作。对照前轮基线与当前生产入口，复跑保留的诊断夹具，并在忽略的缓存中补跑真实出站 runner、Room 补投与 IndexedDB 的故障场景。

**52 条编号问题均保留。41 条有本轮本地行为证据，11 条由当前源码确认，0 条确认修复。** 本地行为证据包括原反例、定向故障探针和仓库中断言现状的既有用例。同一编号包含多条影响时，探针只证明实际覆盖的边界，其他影响沿用源码或待验收标记。

| 原编号        | 本轮有本地行为证据                                                                | 本轮源码确认                             |
| ------------- | --------------------------------------------------------------------------------- | ---------------------------------------- |
| F01–F10       | F01–F10（10 条）。A2A 证据在映射、收集和外部 child 的调用边界。                   | —                                        |
| D12-01–D12-06 | D12-01、D12-04（2 条）。                                                          | D12-02、D12-03、D12-05、D12-06（4 条）。 |
| A01–A14       | A01–A08、A12（9 条）。启动和回调探针覆盖到各自执行边界。                          | A09–A11、A13、A14（5 条）。              |
| W01–W09       | W01–W05、W07–W09（8 条）。其中 W02、W07、W08 由仓库原用例确认。                   | W06（1 条）。                            |
| L01–L13       | L01–L11、L13（12 条）。L11 的撤销或订阅变更影响、L13 的其他静默类型仍为源码边界。 | L12（1 条）。                            |

### 近期变更的影响

- `0db7dc1189` 新增账号同步执行租约。查到该管理器及测试，当前 Host 派发和 Connector 入站队列仍使用各自的结算路径。A07 的旧 Host 尝试与 L04 的旧入站尝试仍分别复现。 账号租约（`lib/account-sync/data/leases.ts`，2026-12-27 删除） · [Host 结算](../../lib/placement/host-dispatch-runner.ts#L81) · [入站结算](../../lib/db/connector-inbound-jobs.ts#L517)
- Live Voice 增加普通聊天流对委派父运行的挂接和取消。IM 的固定身份运行升格仍可留下空委派，IM Goal 停止后的晚到输出仍到达投递边界。 [聊天流挂接](../../lib/execution/direct-chat-run.ts#L54) · [IM 委派](../../lib/connectors/commands/delegate.ts#L69) · [Goal 晚到输出](../../lib/scheduler/executors/goal-headless-runner.ts#L463)
- `249e1b52f6` 给 CLI 子任务增加工具取交集等限制。外部 preset 是否被实际选择、Renderer 控制归属以及外部引擎边界选项仍分别复现。 [CLI 子任务工具限制](../../cli/src/agent/subagent-runner.ts#L149) · [Renderer 控制](../../lib/ai/agent/execution/delegation/dispatch-agent-handler.ts#L61)
- `b8b71c2680` 修了 Issue 数据层和其他链路。IM 确认仍在创建后清理按钮，并发重复创建仍复现。过期飞书审批的通用模型回退和 Workflow 启动失败后原卡标为 processed 也仍存在于当前回调处理。 [建 Issue 确认](../../lib/issues/im/callback-handler.ts#L354) · [审批卡结算](../../lib/connectors/bus.ts#L4007) · [通用回调](../../lib/connectors/bus.ts#L4693)
- 上轮的 IM 明确发起入口、统一任务回查、通用子任务控制和桌面客户端生命周期仍作为能力缺口。已有 Voice 委派、Issue 确认和执行能力可作为不同入口的现状证据。 [IM 入口](#当前能力和入口) · [通用能力](#功能缺口与正确保留的限制) · [桌面能力](#desktop-follow-upcodex-app-与-claude-desktop)

### 本轮验证

- **48 个观察性探针全部通过。** 基础分发 15，IM 发起与人工交接 3，首次对抗审查 9，长等待专项 6，长等待取消与入站 6，审批终态 4，出站极端场景 4，Room 补投 1。这里的通过表示再次观察到了缺陷条件。日志、审批、出站及 Room 探针在 `.cache/im-delegation-status-2026-12-02/`。
- **23 个仓库原套件，19 通过、4 失败。** 822 项通过、16 项失败。失败来自 SDK child-run authority（2）、Bus axis routing（11）、IM dispatch tool（3）。另有 Workflow approval handler 整套在初始化时退出，错误为 `Cannot access 'CONNECTOR_DELIVERY_DENIED_CODE' before initialization`。这些失败在早期审查中已有记录。
- 本轮只更新审查记录。真实 IM 租户、实机休眠或重启、跨客户端并发及双 Host 断网仍待验收。

## 2026-12-10 Handoff、任务派发与 Agent 支持复查

本轮以本地 `dev@fb987c5115` 和共享工作树为基线。安装目录、适配器源码、隔离回归和真实环境各有自己的证据范围。12 月 2 日的 52 条结论保留为历史快照。本轮复核高影响变更及相邻缺口，未逐条重新定级历史清单。

### 当前入口与语义

| 入口                          | 当前可用行为                                                                                                                            | 尚缺功能或边界                                                                                                                                                                                                                                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cognia App ↔ Cognia CLI       | 对话历史导入导出，包含富内容投影、附件和导入幂等。                                                                                      | 延续上下文时重新建立运行状态。原引擎的进程、工具调用和待审批操作没有随历史一起过去。 [CLI 导出](../../lib/chat/export-handoff-to-cli.ts) · [导入](../../lib/chat/import-handoff-session.ts)                                                                                                          |
| Cognia ↔ Codex App            | Tauri 提供打开和回流。源端检查可转移内容，建立保留角色的快照。回流生成内容寻址的历史分支，存在同一快照复用机制。                        | 双方继续编辑之后没有自动合并或同步待审批项。需要实机验证启动、回流及版本差异。 [会话菜单](../../hooks/chat/use-session-desktop-handoffs.ts#L165) · [Codex 快照](../../lib/chat/dispatch-to-codex-app.ts#L203)                                                                                        |
| Cognia Host ↔ 手机、云端 Host | 票据、目标预检、双端提交、源端冻结、结构化历史和附件。支持把目标绑定到检查过的工作区。                                                  | 当前为 `contextual` 续办。需要确认目标用哪个 Agent 和信任配置，也需要用户能看懂长时间悬而未决的票据状态。共享会话走独立所有权流程。 [构造](../../lib/thread-handoff/orchestrator.ts#L214) · [状态机](../../lib/thread-handoff/service.ts)                                                            |
| Chat、CLI、Squad、Room        | Cognia 委派支持单次、并行、后台、收集、取消和重新派发。Squad 有角色和子运行，Room 可确认后发给 Squad 并回送。                           | 普通 `job` 控制只提供停止与查看。原生 Agent 子任务、Cognia 子任务、Squad 的运行后追加输入能力不同。 `dispatch_agent.resume` 以已有 prompt 和结果新建运行。 [工具契约](../../lib/ai/agent/execution/delegation/dispatch-agent-tool.ts#L65) · [job 控制](../../lib/execution/control-handlers.ts#L811) |
| `spawn_task`、Task Workspace  | `spawn_task` 准备 Sidechat 中待启动的简报。托管 worktree 有变更应用、冲突、快照及撤回。                                                 | 代码交付和任务执行分别有状态。Sidechat 草稿、后台任务及跨机交接仍需明确对应到哪次执行、哪份变更。 [Sidechat](../../lib/tasks/spawn-task-core.ts#L99) · [工作区 Handoff](../../lib/task-workspace/handoff.ts#L48)                                                                                     |
| IM、Issue 和 Workflow         | 已支持 Direct 后台委派，`/delegate` 升格现有运行，`/handoff` 交给人员并交还，`/agent`、`/team`、`/goal`、Issue 卡和 Workflow 各有入口。 | `/delegate` 依赖已有运行，`/tasks` 查 Scheduler，`/resume` 面向会话。缺一个按任务发起并查回同一状态、等待项和交付回执的入口。 [命令表](../../lib/connectors/commands/registry.ts#L49) · [任务列表路由](../../lib/connectors/commands/dispatch.ts#L1304)                                              |

### Agent 支持矩阵

| Agent / 接入                                                                                                           | 当前源码支持                                                                                                                               | 缺口或验收边界                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cognia `ai-sdk`、Claude Agent SDK                                                                                      | Cognia 内置循环使用 `dispatch_agent`。Claude Code 官方引擎会话使用 native Task，并有增强和纯原生模式。                                     | 两套子任务管理语义不同。纯模式不应承诺 Cognia 工具和子任务控制。 [ADR-0268](../content/docs/en/adr/0268-daily-coding-drives-official-harnesses-through-one-converged-loop.md#L234)                                                                                                                                                                                                                  |
| Codex                                                                                                                  | 官方 app-server 优先，仍有 Codex ACP。app-server 提供会话续用、分支和 turn 控制。Codex App 导出和回流是另一条入口。                        | native 会话依赖目标实际拥有对应会话和版本支持。跨 Host 票据当前会丢 Codex 引擎标识。 [引擎选择](../content/docs/en/adr/0268-daily-coding-drives-official-harnesses-through-one-converged-loop.md#L241) · [能力表](../../protocol/agent-capabilities.json#L335)                                                                                                                                      |
| Claude Code CLI/ACP、Claude Desktop                                                                                    | `claude-code` 外部预设走 ACP，内置 SDK 是另一条执行路径。Claude Desktop 官方支持预填新任务链接及符合条件的 CLI → Desktop 同会话入口。      | 当前 Cognia 聊天菜单没有 Claude Desktop 操作。可以先提供预填草稿，再单独验收原生会话续接。 [适配目录](../../protocol/external-agent-runtimes.json) · [当前菜单](../../hooks/chat/use-session-desktop-handoffs.ts#L165) · [Claude Desktop Deep Link](https://support.claude.com/en/articles/14729294-open-claude-desktop-with-a-link) · [Claude Code 多端](https://code.claude.com/docs/en/overview) |
| OpenCode、Pi                                                                                                           | OpenCode 有 V1、V2 服务与 ACP 路径。Pi 有独立 RPC。能力表声明两者的原生 resume 入口，具体方法和行为按所选协议确定。                        | 当前桌面 Handoff 菜单没有相应 App 回流入口。Pi 协议层的原生子 Agent 能力不能从 RPC resume 推导，插件扩展另算。 [协议注册](../../lib/ai/agent/external/integrations/register.ts#L30) · [Pi 能力说明](../../packages/agent-pi/src/manifest.ts#L193)                                                                                                                                                   |
| 泛 ACP，包括 Gemini CLI、Antigravity、Copilot CLI、Cursor CLI、Kiro、Qwen、Goose、Cline、Factory Droid、Qoder、Kimi 等 | 29 条 runtime 目录记录。启动后根据 Host、安装与认证、握手能力，选择可用的 session 操作。                                                   | 运行预设存在只证明目录和适配入口。恢复、分支、逐工具审批及产品自身 Desktop UI 的接续需要逐项判定。 [目录](../../protocol/external-agent-runtimes.json) · [ACP 会话协商](https://agentclientprotocol.com/protocol/v1/session-setup#loading-sessions)                                                                                                                                                 |
| DeepSeek Harness、Aider、Continue、Rovo Dev、OpenClaude、Crush、Codebuff                                               | 有注册的专用 SDK、CLI 或 HTTP 适配器。能力表将 Aider、Continue 的 bridge 续办标为 equivalent，DeepSeek Harness 当前声明无 adapter resume。 | 原生 resume、文本重放、一次性执行和完整任务控制应在 UI 明示。启动和会话能力分别认证。 [协议注册](../../lib/ai/agent/external/integrations/register.ts#L41) · [能力表](../../protocol/agent-capabilities.json)                                                                                                                                                                                       |
| A2A                                                                                                                    | Agent Card、HTTP/SSE、远端任务取消、断流补查和账户级上下文持久化。会话恢复用已保存的 `taskId/contextId`，子任务能识别 waiting。            | 脱离原 turn 后的 job 级答复、授权和取消缺执行层接线。当前轮询和重订阅是有期限的，未见 push 通知接收链路。 [A2A 适配器接线](../../lib/ai/agent/external/integrations/a2a.ts#L24) · [A2A client](../../packages/agent-a2a/src/client.ts#L650)                                                                                                                                                         |

41 个 runtime 对应 44 个 preset，包含同产品的不同协议和别名。网络 A2A 与动态插件适配另由注册入口承载。CLI 子任务已按外部 preset 解析可运行后端，遇到不能在 CLI 解析的桌面配置 pin 会拒绝。 [CLI 外部子任务解析](../../cli/src/agent/subagent-runner.ts#L235)

### 优先缺口

| 优先级 | 当前发现                                                                                                                                                                                                                                                                                                                                   | 建议验收                                                                                                                                                                                                                                                                                                       |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1     | **等待中的 A2A 子任务失去控制。** 真实 launcher 在处理 `taskPause` 前已注销 stop 并解绑 abort。它写入 waiting interrupt 后返回。job handler 只支持有活 stop 句柄的取消，生产代码中没有把 `externalTaskPause` 下的用户答复转给原任务的消费者。探针观察到 job 为 waiting，`stopRunTree` 返回未停止。协议自己的取消和跨进程会话恢复已有实现。 | 使用同一持久任务引用关联执行 ID、endpoint、`taskId/contextId` 与代次。恢复后可在原任务中补充输入，批准、授权或取消能返回实际远端结果，重复操作只应用一次。认证走明确的上游授权入口。 [等待投影](../../lib/execution/launch-child-run.ts#L673) · [job 控制](../../lib/execution/control-handlers.ts#L811)       |
| P1     | **IM 已批准简报可能只发消息而未启动 Squad。** 审批、brief 入队成功后才执行 responder 绑定与启动。启动返回拒绝时结果被忽略，异常只写审计。两个探针均看到再次批准只回同一个 outbound job，未重试缺失的启动。                                                                                                                                 | 在任务状态中分别记录审批、brief 交付和 Squad admission。可恢复的启动失败按原派发幂等重试，配置或权限错误给具体阻塞原因。验收包括提交后重启、启动返回拒绝、启动抛错和回执丢失。 [审批实现](../../lib/connectors/inbox-writes/local.ts#L425) · [后续动作](../../lib/connectors/inbox-writes/local.ts#L560)       |
| P1     | **跨 Host 交接没有保留明确的引擎选择。** Codex probe 填入现有 `runtimeRef`、`engineMode` 和 `engineSession`，仍得到 `sourceRuntime: cognia`。只有 Claude SDK 的本机 native ID 有专门的来源标识。接收侧 import 只采用 provider/model 等已预检值，后续可能按目标默认引擎执行。                                                               | 保留可移植的引擎族、模式及所需能力，用目标 Host 的配置明确匹配。保持源端本地 ID 和许可边界，若目标只能做上下文续办，交接前显示实际引擎及差异。 [源构造](../../lib/thread-handoff/orchestrator.ts#L224) · [目标导入](../../lib/thread-handoff/standalone-receiver.ts#L70)                                       |
| P1     | **人工交接可在子任务未停时确认。** 当前逻辑会先尝试暂停，失败后尝试停止。停止无效或异常时仍创建人工交接、写 assignee。隔离探针制造无活句柄的 child，交接成功后 child 仍记为 running。真实远端执行是否继续，需要实机验证。                                                                                                                  | 子任务已暂停或确认停止后再回报人工接管成功。停不下来时保留待接管状态和原因，并验证旧执行器的晚到输出不会经过已易主的渠道送出。 [人工交接](../../lib/execution/delegation-handoff.ts#L295)                                                                                                                      |
| P2     | **同一个任务在各入口的控制能力不一致。** IM 有运行卡和单项命令，`/tasks` 只查计划调度。普通子任务不能通过通用 job 控制追加输入，`resume` 重派，原生 Codex/Claude 另有会话控制。                                                                                                                                                            | 复用现有 ExecutionRun 和 Delegation，增加以任务为单位的发现与可用动作提示。用户可看见负责人、执行者、当前 attempt、等待原因、结果是否送达和支持哪种继续方式。 [命令路由](../../lib/connectors/commands/dispatch.ts#L1304) · [重派实现](../../lib/ai/agent/execution/delegation/dispatch-agent-handler.ts#L317) |
| P2     | **桌面交接当前集中在 Codex App 和 Cognia CLI。** Claude Desktop 有正式任务草稿接口。其他编辑器的 CLI、ACP、文件打开与目标桌面任务能力需要分别验收。                                                                                                                                                                                        | 优先把目标能力明确为打开原任务、创建草稿、导入快照及原生继续。入口先选择 Claude Desktop 草稿，再基于真实支持扩展。 [现有菜单](../../hooks/chat/use-session-desktop-handoffs.ts#L165) · [Claude 官方链接](https://support.claude.com/en/articles/14729294-open-claude-desktop-with-a-link)                      |

### 关键历史结论的变化

- **F01–F09 的原始反例已有针对性修复。** Renderer 对 cancel、collect、resume 加执行树和会话归属控制；前后台工具型运行同样约束整次重试；外部子 Agent 工具、上限和读取策略失败已有处理；CLI 外部 preset 选择、同名模型下显式 provider 选择和结构化历史快照均有对应回归。F09 的历史内容修复与本轮的引擎标识缺失并存。 [委派修复](../../lib/ai/agent/execution/delegation/dispatch-agent-handler.test.ts#L796) · [权限和策略](../../lib/plugin/agent-sdk/dispatch.test.ts#L790) · [Handoff 回归](../../lib/thread-handoff/orchestrator.test.ts#L225)
- **F10 的误报完成已修，等待闭环仍开放。** 较早的 A2A 报告也需更新。当前可多次尝试重订阅、查询并用账户级存储在新进程恢复上下文。 [A2A 测试](../../packages/agent-a2a/src/client.test.ts#L1355) · [会话恢复测试](../../packages/agent-a2a/src/client.test.ts#L1534)
- **A07–A10 命中的跨 Host 本地状态机反例已有回归。** 当前对旧租约结算设防，接受证明可在本地 TTL 后完成交接，源端冻结校验 transcript 快照，手机接收使用预检项目。真实双 Host 失联和恢复仍待跑。 [租约](../../lib/db/host-dispatch-queue.test.ts#L326) · [晚到接受](../../lib/db/thread-handoff-tickets.test.ts#L158) · [手机项目](../../lib/thread-handoff/standalone-receiver.test.ts#L330)
- **IM 有实质改进。** `/delegate` 可以明确引用任务，原子创建委派并挂接子项。人工交接绑定可验证身份，通用 approve/deny 不再消费这类 interrupt。Team 入口补会话上下文与启动回执。草稿也已接线后续动作，其失败后的恢复是本轮新证据。 [委派](../../lib/connectors/commands/delegate.ts#L85) · [交接](../../lib/connectors/commands/handoff.ts#L152) · [控制](../../lib/execution/control-handlers.ts#L589) · [Team 启动](../../lib/connectors/team-dispatch.ts#L94)
- **配对外部 Agent 流控制的旧报告也有变化。** 短暂乱序会归位，永久缺帧会使完成结果标为不完整。需要 reset 而 Host 不支持时会拒绝 admission。远端恢复或重新补齐消息仍要按真实链路单独验收。 [序列与终态](../../lib/ai/agent/external/runtimes/remote/remote-run-client.test.ts#L903) · [不完整结果](../../lib/ai/agent/external/runtimes/remote/remote-execute.ts#L425) · [reset 拒绝](../../lib/ai/agent/external/runtimes/remote/remote-execute.test.ts#L235)

### 业内实践

| 官方实践                                                                                                                                                                                                                                                                                 | 对 Cognia 的可用借鉴                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| OpenAI Agents SDK 用 Handoff 转移对话控制，用 agents-as-tools 把结果交回原 Agent。Handoff 支持定义输入及筛选历史。 [Handoffs](https://openai.github.io/openai-agents-js/guides/handoffs/) · [Agent orchestration](https://openai.github.io/openai-agents-js/guides/agent-orchestration/) | UI 把「交给谁继续对话」「委派子任务等结果」「在另一端打开快照」写成具体动作。显式展示传过去的历史范围、文件和预期继续方式。 |
| ACP 通过握手声明会话加载能力。A2A 区分等待输入、授权和终态，以稳定任务 ID 查询、订阅、取消及取产物。 [ACP Session Setup](https://agentclientprotocol.com/protocol/v1/session-setup) · [A2A Specification](https://a2a-protocol.org/latest/specification/)                                | 以 Host、协议、版本和验证结果决定动作。将 A2A 的协议任务引用延伸到 Cognia 的任务控制和结果结算。                            |
| LangGraph 把中断和状态绑定到持久 thread，恢复时结合 checkpoint 重放与副作用隔离。 [Interrupts](https://docs.langchain.com/oss/javascript/langgraph/interrupts) · [Functional API](https://docs.langchain.com/oss/javascript/langgraph/functional-api)                                    | 审批、任务启动和通知分别记录可对账的结果。重启时只补缺失效果，用稳定键避免重复启动。                                        |
| Claude Code Agent Teams 有独立会话、共享任务表、依赖、直接消息和任务领取。团队本身也有恢复限制。Claude Code 另提供团队 Slack 发起及符合条件的终端到桌面续接。 [Agent Teams](https://code.claude.com/docs/en/agent-teams) · [跨端及 Slack](https://code.claude.com/docs/en/overview)      | 给 Squad 和后台任务展示领取、阻塞、预期产物和可用的追加输入渠道。以原 IM 线程追踪同一任务。                                 |
| Linear 保留人类 assignee，同时允许 Agent 受派。Agent Session 和 Activity 向用户展示运行、等待及结果。 [Assign and delegate](https://linear.app/docs/assigning-issues) · [Agent Session](https://linear.app/developers/agent-interaction)                                                 | 让负责人、实际执行 Agent、运行 attempt 和结果交付各有可查状态。IM、任务中心、手机和 Issue 卡使用同一任务引用。              |

### 实施顺序与验收范围

1. 收口 A2A 等待与 IM 审批后启动。优先复用 ExecutionRun、interrupt、outbox 和既有幂等键，让失败能按原任务重试并回查实际效果。
2. 补跨 Host 引擎匹配及可解释降级。用 Codex、Claude SDK、Pi 或 OpenCode 各验一条，覆盖目标缺配置、绑定不同工作区和离线重连。
3. 再扩各入口的任务发现、控制和桌面目标。首条完整产品旅程可用飞书线程发起任务，手机批准，Host 断线后恢复，原线程收到同一任务的结果和链接。桌面草稿与原生继续分别验收。

### 本轮验证

- 四批仓库原 Jest 套件合计 42 个，40 个通过、2 个失败。1,160 项通过、13 项失败。其中 Sidechat 派发、外部桥接和 Task Workspace Handoff 三套共 35 项通过。失败来自 SDK child-run authority 的 2 项 `authority_unavailable` 与 Connector Bus axis routing 的 11 项 `none` 路由。两类在历史台账已有记录。本轮未改原用例。
- 五个观察性探针通过，覆盖 Codex offer、A2A waiting stop、IM 启动拒绝、启动异常和人工交接时 child 未停。使用真实 offer/launcher/审批控制与隔离数据库，远端 agent 和 Squad 启动使用受控替身。用以下命令复跑本机缓存夹具。

  ```sh
  pnpm_config_verify_deps_before_run=false pnpm test --config .cache/handoff-dispatch-audit-2026-12-10/jest.config.ts --silent --runInBand -t 'December audit'
  ```

- 未启动真实 Codex App 或 Claude Desktop，未操作真实 IM 租户或远端账号，未在双 Host 或手机上执行切换。矩阵里的注册、协商和会话接口证据分别来自当前源码与上述限定范围。

## 2026-12-10 对抗性复审

基线为 `dev@e5c68f16dd`。与 `fb987c5115` 相比新增两次 Workbench 修复，Handoff、IM 派发、A2A 和执行控制的核心检查路径没有相应提交变化。本轮使用三个会话内独立审查视角及本地故障探针，未调用外部 Agent CLI。

### 本地复现

| ID    | 优先级 | 反例与影响                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADV01 | P1     | **已清理的对话重新进入目标上下文。** Codex App 检查用的 context projection 排除了 `contextCleared`，实际快照仍从原消息数组取文本及附件。跨 Host canonical 转换也复制这些 turn，并丢掉清理标记。两个独立探针用无敏感内容的旧消息确认实际 native 调用参数和跨 Host seed 仍包含该段内容。 [Codex 快照](../../lib/chat/dispatch-to-codex-app.ts#L80) · [跨 Host offer](../../lib/thread-handoff/orchestrator.ts#L262) · [canonical 投影](../../lib/session-import/codec-types.ts#L175)                                                       |
| ADV02 | P1     | **跨 Host 导入完成后进程退出，目标可能永久保留冻结副本。** 一次实际导入事务完成后，在写 `accepted` 前注入中断。TTL sweep 将目标 `preparing` 票据写成 `aborted`，已导入会话仍冻结。随后重试 abort 也不清理。该探针验证目标侧残留，没有模拟源端是否已解锁。 [接受事务](../../lib/thread-handoff/service.ts#L288) · [过期扫描](../../lib/db/thread-handoff-tickets.ts#L92) · [abort 重放](../../lib/thread-handoff/service.ts#L511)                                                                                                         |
| ADV03 | P1     | **人工交接缺一次性提交。** 两次并发交接分别写入 pending handoff，两次都返回成功并尝试交付和分配。另一探针在交还时注入路由写入失败，interrupt 已批准，重试无法补清 assignee。第三个探针发现 UI 提供的 Stop 返回 `accepted`，但任务和交接仍停留在 waiting/pending。 [交接](../../lib/execution/delegation-handoff.ts#L267) · [交还](../../lib/execution/delegation-handoff.ts#L387) · [结算](../../lib/execution/delegation-bridge.ts#L132)                                                                                                |
| ADV04 | P1     | **引用旧卡片能委派另一项工作。** `/delegate` 对显式 run ID 找不到时会拒绝，而引用消息匹配失败后继续按当前会话选取。隔离命令探针引用旧卡，观察到唯一的无关 live run 被选为推广目标。多条 binding 先按 run ID 去重也可能使真实引用变成未匹配。 [命令选择](../../lib/connectors/commands/delegate.ts#L82)                                                                                                                                                                                                                                   |
| ADV05 | P1     | **A2A 的等待修复在部分入口仍丢回执。** 模型调用外部子 Agent，适配器报告 `auth-required`，插件派发结果保留 `waiting`，但未传原因、任务 ID 和上下文 ID。真实结果转换只得到文本。源码另确认 launcher 据此默认生成普通提问，背景记录仍可能写 `done`。前一轮对 F10 的修复结论收窄为直接 external child 的 ExecutionRun 状态。 [插件结果](../../lib/plugin/agent-sdk/dispatch.ts#L664) · [结果转换](../../lib/ai/agent/execution/delegation/dispatch-error.ts#L145) · [后台投影](../../lib/background-tasks/renderer-subagent-registry.ts#L89) |
| ADV06 | P1     | **A2A 恢复会话时丢掉离线完成结果的定位。** 测试在新实例的 GetTask 返回原任务终态和产物，观察到会话可恢复、原 `taskId` 从本地持久引用移除，恢复结果及下一轮事件未包含原产物。远端仍可能留有产物。 [恢复处理](../../packages/agent-a2a/src/client.ts#L650) · [读取终态](../../packages/agent-a2a/src/client.ts#L756)                                                                                                                                                                                                                       |

### 源码确认与剩余验收

| ID    | 优先级 | 条件与影响                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADV07 | P1     | **远端 Host 接受重试可能陷入冲突，手机恢复也有错误分支。** HostState 导入复用 action ID，却重新生成 `createdAt`。首次导入成功但接受未写完时，同代次重试可能碰到 payload digest 冲突，换代次又面对已有 session。手机接受已写入后若源提交失败，界面仍优先用旧 prepared offer 重走接受，TTL 后失败，Decline 仍按“对端未接受”请求释放源端。两条均为当前源码路径，未操作实机。 [HostState 导入](../../lib/companion/desktop-write-source.ts#L984) · [同 ID 校验](../../lib/sync/host-state-store.ts#L738) · [会话存在检查](../../lib/sync/host-state-store.ts#L1137) · [手机按钮](../../components/thread-handoff/thread-handoff-inbound-prompt.tsx#L154) |
| ADV08 | P1     | **IM 派发重试只覆盖部分外部效果。** 简报有稳定投递键，草稿创建仍分配新 ID。已入队后每次重入都可能调用 Team 启动，启动层生成新 run ID。首次运行结束后重试可以再启动一次。若批准时编辑简报，队列收到新文本，后续 Squad goal 仍来自原草稿。新建群路径在简报草稿批准前已建群并邀请。 [草稿创建](../../lib/db/connector-drafts.ts#L96) · [派发启动](../../lib/skills/built-in/im/dispatch-task.ts#L329) · [run ID](../../lib/connectors/team-dispatch.ts#L124) · [审批后启动](../../lib/connectors/inbox-writes/local.ts#L560)                                                                                                                            |
| ADV09 | P1     | **IM 发起人的控制归属不完整。** `/delegate` 把命令发件人写入新委派发起人，命令入口暂未看到对被推广 run 的专门 owner 检查。Team 派发的 `initiatorUserId` 用于计划审批卡，run origin 和持久 ExecutionRun 没有对等的操作者绑定，普通发起人可能需要配置为 operator 才能执行控制。群聊权限行为待测试租户验收。 [推广写入](../../lib/execution/delegation.ts#L394) · [IM origin](../../lib/connectors/team-dispatch.ts#L114) · [Squad 持久行](../../lib/squads/squad/squad-run-records.ts#L222) · [控制授权](../../lib/execution/run-control.ts#L711)                                                                                                      |
| ADV10 | P1     | **离线恢复可能丢控制。** 已过期 topic 在游标达到期限后整段跳过，期限之后的安全指令根本不进入处理。已取到的控制若临时失败，Bus 仍结算 inbound job 并回 `executed`。上一轮已确认正常分支有恢复机制，这里是丢失窗口。 [恢复扫描](../../lib/connectors/history-recovery.ts#L120) · [命令异常](../../lib/connectors/bus.ts#L1873)                                                                                                                                                                                                                                                                                                                         |
| ADV11 | P1     | **同一失败 workflow 的两条重试入口未共用领取。** 直接重试子 run 与通过父委派重试分别以不同 run ID 加锁。两条路径都能先提交替代执行再记录 lineage，冲突检查可能在第二次启动之后才发生。静态交错成立，尚无实际执行次数探针。 [控制锁](../../lib/execution/run-control.ts#L923) · [直接重试](../../lib/execution/run-control.ts#L551) · [父委派重试](../../lib/execution/control-handlers.ts#L750)                                                                                                                                                                                                                                                      |

跨 Host 目标契约还需要把执行上下文区分清楚。独立手机接收丢弃源端 system prompt 和 character，HostState 路径把它们写入目标的活跃配置。目标需要验证本地映射、在交接前说明变化，并保存来源。源端目录可变时的 Git 回流锚定、A2A CancelTask 与迟到帧之间的竞态也有源码线索，暂列待复验。 [独立接收](../../lib/thread-handoff/standalone-receiver.ts#L85) · [HostState 接收](../../lib/sync/host-state-store.ts#L1672) · [Git 回流](../../lib/remote-host/code-supply/result-return.ts#L214) · [A2A 取消](../../packages/agent-a2a/src/client.ts#L1073)

### 对上一轮决策的校正

1. **先限定能传什么、谁持有任务。** 已清理上下文不得出现在新执行上下文。跨 Host 接受和人工接管需写入可恢复的所有权决定，过期和重试能对账。
2. **同一派发意图要贯穿每个副作用。** 稳定 ID 应覆盖草稿、群聊、实际执行与结果回送。旧卡、重复请求、回执丢失及父子入口同时重试都要进入验收。
3. **按可控任务生命周期标记支持。** 外部 Agent 能恢复会话是已具备的能力。产品层应进一步查得到原任务的等待、真实取消、离线终态和产物。完成这些验收再扩 Agent 目标与桌面入口。

### 复验记录

- 上轮保留的 5 个探针在当前基线复现。本轮新增 9 个观察性探针，7 个隔离套件均通过。通过表示观察到反例。运行了真实本地状态机、Fake IndexedDB、合成协议响应或 adapter 替身。未发真实 IM 消息、调用模型或启动外部 Agent 客户端。
- 本轮 12 个相邻仓库测试套件全部通过，共 275 项。覆盖 Handoff service、orchestrator、手机接收、Codex 快照与上下文、人工交接与结算、外部 child、IM delegate、Inbox draft、历史恢复及 A2A client。
- 缓存夹具可用以下命令复跑。

  ```sh
  pnpm_config_verify_deps_before_run=false pnpm test --config .cache/handoff-adversarial-2026-12-10/jest.config.ts --silent --runInBand -t 'adversarial audit'
  ```
