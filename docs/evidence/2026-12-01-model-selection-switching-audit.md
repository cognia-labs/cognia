# Evidence ledger: Cognia 模型选择与切换审计

- Status: verifying
- Lane: standard
- Created: 2026-12-01
- Updated: 2026-12-01
- Related: [ADR-0043](../content/docs/en/adr/0043-llm-provider-execution.md), [ADR-0090](../content/docs/en/adr/0090-unified-agent-execution-and-gateway-compatibility.md), [ADR-0188](../content/docs/en/adr/0188-a-routed-turn-spends-only-what-its-ledger-reserved.md)

<!--
Edit by hand; keep the table shapes, because `ledger.mjs check` parses them.
Status: exploring | building | verifying | closed
Lane:   standard | deep
IDs are unique across the whole file. Depends-on / Risk / From cells take
comma-separated IDs. Use "-" for an empty cell.
-->

## Original request

> 帮我分析一下现在的模型选择和模型切换的缺口，看看差什么功能，或者存在什么问题，并且对照业内的优秀实践

## Knowledge

<!--
Prefix → kind: O observation · H hypothesis · G goal/outcome · C constraint
· A assumption · Q open question.
State (O/H/A/C): Observed | Hypothesized | Verified | Contested | Unknown | Invalidated
State (G):       Proposed | Agreed | Revised
State (Q):       Open | Answered
Basis: where it comes from + scope + date, e.g. "sidecar log 2026-10-21, macOS only".
-->

| ID  | Statement                                                                                                     | State    | Basis                                                                       | Depends on |
| --- | ------------------------------------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------- | ---------- |
| O1  | 审计基线是本地 `dev`，HEAD `5df92af7e9`，包含当时的工作区改动。                                               | Observed | `git status`、`git rev-parse`，2026-12-01。                                 | -          |
| G1  | 找出当前模型选择与切换中的错误和体验缺口，以官方资料为参照给出顺序。                                          | Agreed   | 用户原始请求，2026-12-01。                                                  | -          |
| O2  | 普通 Auto 对无合格候选的回退可违反仅本地策略，且该无计划回退没有持久化的路由解释。                            | Verified | 2026-12-01，V1 的本地 resolver 探针，普通 Auto 路径。                       | O1         |
| O3  | 普通 Auto 给带图片的 turn 选出目录标明无视觉能力的模型。                                                      | Verified | 2026-12-01，V1 的本地 resolver 探针，普通 Auto 路径。                       | O1         |
| O4  | 同一未固定会话模型的 Character 配置下，picker 显示 Sonnet，开启全局默认 Auto 后发送解析选了 Opus。            | Verified | 2026-12-01，V1 的 renderer 组件与 resolver 探针，无真实网络。               | O1         |
| O5  | 欢迎页选择会写全局默认，普通对话有会话级固定模型和 Auto；现有重试入口沿用当前解析规则或原来的 `@agent` 路由。 | Observed | 2026-12-01，ModelPicker 和 runRegenerate 主链路。                           | O1         |
| O6  | 跨 provider 重建有历史回填，AI SDK 和原生 SDK 使用的历史表示不同。                                            | Observed | 2026-12-01，prepareTranscriptRuntimeSend、renderBranchSeed、现有 Jest。     | O1         |
| O7  | 已有生命周期、上下文窗口和能力检索，普通聊天菜单缺少固定常用模型、单轮指定模型重试和手动两模型并排对照。      | Observed | 2026-12-01，ModelSelect、消息操作、Provider comparison 和 Router + Fusion。 | O1         |
| O8  | 第二轮复现跨会话选模、网关任务回切、Host 原生回切及设置写入错误。                                             | Verified | 2026-12-01，V5 的本地组件、会话控制和 RPC 参数探针。                        | O1         |
| O9  | 独立浏览器与 desktop/Host retry 路径分别发生策略不一致和执行绑定过期。                                        | Verified | 2026-12-01，V5 的模拟 provider 和 IPC。                                     | O1         |
| O10 | Host 确认的时间点和外部 Agent 分支历史回填有额外缺口。                                                        | Observed | 2026-12-01，V6 的独立读码复核。                                             | O1         |

## Problem frame

以会话 composer 到请求选路、运行时切换、回复和重试为轴，检查用户选择、下一次执行与历史回复能否对上（G1）。覆盖内置、外部 Agent、独立浏览器和 Host 路径上影响契约的分支。审计交付以可追溯证据和优先级为准，产品修复和真实账号压测另立任务。

## Complexity profile

<!-- Rating: low | medium | high | unknown. "unknown" is a valid answer; say what
would resolve it. Never sum these into a score. -->

| Dimension    | Rating | Why / what would resolve it                                                       |
| ------------ | ------ | --------------------------------------------------------------------------------- |
| scale        | medium | 需要穿过 composer、会话存储、发信选项、路由、运行时和消息归因。                   |
| technical    | medium | 支持同 provider 热切和跨 provider 重建，依赖不同协议的历史表示。                  |
| coupling     | high   | 单机、独立浏览器、配对 Host、组织成员和外部 Agent 共享部分 UI 和选择协议。        |
| requirement  | medium | 审计目标明确。全局 Auto 是否覆盖角色、welcome 选模是否改默认属于产品语义选择。    |
| verification | high   | 本地能测 resolver 和组件；真实跨 provider 续聊、Hosted 模型和手机壳依赖实机环境。 |
| risk         | high   | 模型路由会改变历史和附件的接收方以及成本，运行时重建可能改变上下文。              |

## Risks

<!-- ID prefix R. Severity: low | medium | high. Source: how the risk was found (catalog,
ADR-NNNN, git history, lens:STRIDE, reviewer, incident memory, …). Claim: the
property the design promises. Refuted by: the observation that would prove the
claim false. -->

| ID  | Risk (impact)                              | Severity | Source                                   | Claim                                        | Refuted by                                                                 |
| --- | ------------------------------------------ | -------- | ---------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------- |
| R1  | Auto 候选耗尽时违反数据出口约束。          | high     | ADR-0043、ADR-0188、设置项语义。         | Auto 的最终选择仍满足数据策略。              | 打开仅本地且没有本地候选，解析结果仍是云 provider。                        |
| R2  | 用户看到的模型、附件能力和实际执行不一致。 | high     | ADR-0090、现有 composer 与路由历史。     | 选中态与发送共享优先级及能力事实。           | 同一会话两处输出不同，或带图 turn 的候选可明确不具备视觉。                 |
| R3  | 切换和重试的作用域不透明，回复归因缺信息。 | medium   | ADR-0043、Claude 和 ChatGPT 的交互文档。 | 用户能区分下回合选择、默认值和单条回复归因。 | 切换连带改默认，或可解析的 fallback 未呈现在消息路由信息。                 |
| R4  | 重建或换运行时后上下文发生变化。           | medium   | ADR-0090、运行时历史回填实现。           | 用户能知道会使用哪种续聊状态。               | 不同后端的上下文交接语义有差异，界面无相关说明，或实机对话无法依预期续接。 |
| R5  | 选模写到其他会话或覆盖已接受的选择。       | high     | 独立审查，ADR-0090。                     | 写入绑定会话、运行时与确认结果。             | 在 B 选模型时原生命令仍发到 A，或保存目录时覆盖新模型。                    |
| R6  | 重试越过用户约束，或复用已失效的执行绑定。 | high     | ADR-0043、ADR-0188、独立审查。           | 重试遵守同一策略，并对新目标重新解析执行。   | 禁用回退仍发向第二候选，或新 provider 仍携带旧 SDK 运行时。                |

## Verification obligations

<!-- ID prefix V. Risk: the R id(s) this obligation discharges.
Independence: self | subagent | fresh-reviewer | tool | other-model | human | real-env
Status: planned | passed | failed | blocked | waived
Evidence: command + result excerpt, commit, or artifact path — not "should pass".
Coverage: which conditions the evidence covers (and which it does not). -->

| ID  | Risk           | Method                                                          | Independence   | Evidence                                                                                                                                      | Coverage                                                                     | Status  |
| --- | -------------- | --------------------------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------- |
| V1  | R1, R2         | 检查真实路由实现的发信选项，并独立渲染 ModelPicker 观察选中态。 | tool           | 复用 Jest fixtures 的 4 个观察断言全部通过。复现步骤和输出见下文。                                                                            | 普通 Auto 的 resolver、消息路由元数据投影及 jsdom 选模控件，均为合成输入。   | passed  |
| V2  | R2, R3, R4     | 跑相关仓库测试并核对 UI、重试和历史回填调用点。                 | tool           | `pnpm test --silent --runInBand --runTestsByPath …`，10 个套件和 981 个测试全部通过。文件列表见下文。                                         | Jest 和源码；覆盖选择持久化、不同运行通道、历史回填和重试组件。              | passed  |
| V3  | R3             | 阅读一手行业资料。                                              | self           | Claude Help Center、ChatGPT Release Notes、Open WebUI 官方文档与 OpenRouter 官方文档。                                                        | 模型菜单、重试、发现与候选控制，按 2026-12-01 资料。                         | passed  |
| V4  | R1, R2, R3, R4 | 浏览器、Tauri、Capacitor 和配对 Host 的真实 provider 回归。     | real-env       | 尚未发起真实 provider 测试。                                                                                                                  | 真实发送、跨 provider 续聊、Hosted 权限、手机表现。                          | planned |
| V5  | R2, R4, R5, R6 | 复用八份既有 Jest fixture 构造 12 个观察断言。                  | tool           | 三批均通过，每批 3 个套件，分别 6、3、3 个断言。详情见第二轮。                                                                                | fake stream、组件、状态 resolver、模拟 vault 和 Host RPC，无真实网络和清理。 | passed  |
| V6  | R1, R4, R5, R6 | 两份独立只读审查和主会话源代码回查。                            | fresh-reviewer | 复核选择落盘、原生会话身份、重试、历史重放及预设/账号作用域。                                                                                 | 核对到实际消费者，Host 延迟与真实分支行为仍待验收。                          | passed  |
| V7  | R2, R4, R5, R6 | 第二轮既有 Jest 基线及失败单测复跑。                            | tool           | 主批 6/7 套件通过，410/411 断言通过，独立浏览器工具名称排序失败，单跑同样失败。独立补查另有 5 个套件 121 个通过，以及两套件筛选的 13 个通过。 | 当前工作区工具台实现有并行改动，基线失败归因未做 bisect。                    | failed  |

## Decisions

<!-- ID prefix D. Based on: only the IDs this decision ASSUMES still hold (if one is
later Invalidated, the decision reopens). Name ruled-out hypotheses in the
Decision text, not here.
Action: implement | spike | diagnose | experiment | harden | escalate | scope-down | stop | ship
Reversal trigger: the new evidence that would reopen this decision. -->

| ID  | Date       | Decision                                                                           | Action   | Based on    | Reversal trigger                                      |
| --- | ---------- | ---------------------------------------------------------------------------------- | -------- | ----------- | ----------------------------------------------------- |
| D1  | 2026-12-01 | 对当前检出进行诊断，先验证能影响优先级的路由与显示问题。                           | diagnose | G1          | 用户将目标改为修复或指定其他基线。                    |
| D2  | 2026-12-01 | 将仅本地回退列为最高优先级，随后处理附件能力和 UI 与执行的模型语义。               | stop     | O2, O3, O4  | 选路入口变化或实机证据改变影响范围时重新核对。        |
| D3  | 2026-12-01 | 先处理回退约束与会话隔离，按任务身份修复网关保留与清理，再处理切换确认和表单覆盖。 | stop     | O8, O9, O10 | 真实 Host、SDK 或续聊测试对故障影响给出新证据时重开。 |

## Residual risks

<!-- ID prefix X. From: the R / V / H / M ids this residual comes from.
What is still not known or not verified after this round. No invented
percentages. Status: open | accepted | closed. "accepted" needs the user. -->

| ID  | Residual                                                   | From       | Why still open                                                                    | Next action                                                                                                  | Status |
| --- | ---------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------ |
| X1  | 实机和真实 provider 行为仍待验证。                         | V4         | 本轮观察点终止在发信选项和消息元数据，真实云请求、账户能力和手机/Host UI 未采样。 | 修复验收时以可观测的测试 provider、模拟 endpoint 和实机脚本覆盖。                                            | open   |
| X2  | 切换后历史保真和模型归因会随 runtime 或上游报告能力变化。  | R3, R4     | 本轮证明存在不同历史表示与归因缺口，影响频率和可恢复程度仍需样本。                | 测同 provider、跨 provider、原生与 Cognia 模式往返，分别加入长历史、工具输出和附件。                         | open   |
| X3  | 工具名称顺序断言在当前工作区失败。                         | V7         | 预期 web_search 在前，实际顺序相反，单例可复现。                                  | 在工具名改动所属任务中核对顺序契约。                                                                         | open   |
| X4  | 网关任务真实清理后果、切换瞬间及 Host 状态传播待实机验证。 | V4, R5, R6 | 观察终止于目标标识、回退参数和 mocked 调用。                                      | 使用隔离任务与可观测的测试 provider 验证 A→B→A、第五次换模型、Host 拒绝或迟延、跨 runtime retry 和分支续聊。 | open   |

## Outcome

<!-- ID prefix M. Signals that the ORIGINAL problem improved (validation, not verification).
Status: pending | met | not-met | not-measurable -->

| ID  | Signal                                         | How / when measured                          | Result                                                       | Status |
| --- | ---------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------ | ------ |
| M1  | 用户可以据此确定先修哪些问题和后续补哪些功能。 | 核对编号发现、行业来源、建议顺序与验证范围。 | 确认三类可复现问题，记录产品缺口、实施优先级与实机验证范围。 | met    |

## 已有能力

- 内置模型选择器按 provider 分组，可按名称、模型 ID 和能力检索，显示上下文窗口，并给部分退役模型标注原因和替代项。外部 Agent 有独立的原生及 Cognia 模型选择，原生能力发现有加载、离线、重试和延迟到下一轮等状态。组织成员只看到 Host 提供的候选。 [共享选择器](../../components/shared/model-select.tsx#L365) · [目录合并](../../lib/ai/model-options.ts#L387) · [会话选择器](../../components/chat/composer/model-picker.tsx#L123)
- 选择写入有会话级等待，支持同 provider 热切、跨 provider 关闭运行时、Host 意图转发，以及外部 Agent 的独立选择持久化。sidecar 在向保留的运行时发送新轮次前还会检查是否要切换模型。 [选择等待](../../lib/chat/model-selection.ts#L19) · [会话与 Host 写入](../../components/chat/composer/model-picker.tsx#L598) · [sidecar](../../sidecar/src/host/sessions/lifecycle.ts#L313)
- Auto 已有难度分级、候选别名、策略、部分硬约束、软费用上限、健康和亲和信号、路由解释。Router + Fusion 另有默认关闭的受账本约束执行路径。 [路由引擎](../../packages/provider-routing/src/provider-routing-engine.ts#L239) · [消息解释](../../components/chat/routing-indicator.tsx#L20) · [ADR-0188](../content/docs/en/adr/0188-a-routed-turn-spends-only-what-its-ledger-reserved.md#L33)

## 缺口与优先级

| 优先级 | 发现                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 建议与验收                                                                                                                                                        |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0     | **仅本地的普通 Auto 可以解析出云 fallback。** 设置把仅本地描述为硬限制。主选路过滤云候选后，`RoutingNoCandidatesError` 分支有三种未重新验证的直接回退目标，分别是已解析的继承模型、指定 fallback provider 和应用默认。合成测试确认会话显式 Auto、仅本地和无合格候选同时出现时解析到 Anthropic Sonnet。它只有 `routingDecision`，缺少 `routingPlan`，故普通消息路由解释丢失。可选 Difficulty Judge 独立解析辅助模型并接收提示摘录，源码上没有同一 locality 参数，属应一并核查的出站边界。 [回退](../../lib/claude/build-options.ts#L2336) · [数据策略](../../packages/provider-routing/src/provider-routing-engine.ts#L928) · [元数据](../../lib/chat/message-run-metadata.ts#L178) · [可选 Judge](../../lib/ai/routing/runtime-deps.ts#L115) | 所有 Auto 出站选择复用硬约束校验，包括所谓默认 provider 和辅助模型。无合格候选时返回可理解的原因。用合成请求验证仅本地、允许/排除列表、无候选和受控 fallback。    |
| P1     | **图片参与普通 Auto 分类，却未进入发信路由的硬能力要求。** 观察到带图请求选中目录标明无视觉的 `deepseek-v4-flash`。已有已知无视觉模型的 composer 提示及 native video 降级，普通 Auto 仍需要按实际交付格式决定是否要求视觉。上下文预选估算也仅取当前提示文本，历史和系统补充未计入该阶段。 [附件 hints](../../lib/claude/build-options.ts#L2150) · [普通 Auto requirements](../../lib/claude/build-options.ts#L2174) · [图片提示](../../components/chat/composer/attachment-preview.tsx#L314) · [视频校验](../../hooks/chat/agent-chat-send.ts#L1706)                                                                                                                                                                                         | 基于实际请求的图片、历史与工具需求判断候选资格，证明同一张图片在合格模型上保留、没有合格候选时提供可见的换模型或 OCR 选择。对长会话验证输入预算含历史与输出预留。 |
| P1     | **默认 Auto 与角色模型的优先级在界面和发送端不一致。** picker 先把 Character 当作选择，再判断继承 Auto，发送端判定 Auto 时看 session 是否显式固定。另有一个源码发现，关闭 Auto 后保留的 `session.model = "auto"` 在 picker 显示时会跳过 Character 模型，而发送会继承它。 [picker](../../components/chat/composer/model-picker.tsx#L435) · [发送](../../lib/claude/build-options.ts#L2007) · [默认 Auto](../../lib/claude/build-options.ts#L2061)                                                                                                                                                                                                                                                                                             | 明定 Character 与全局 Auto 的优先级，由 picker、附件预检和发送共享解析。围绕普通会话、角色、预设、默认 Auto、显式固定、关闭及重开 Auto 逐项断言。                 |
| P1     | **回复归因难以回答“最终谁答了，为什么换”。** 普通完成记录取缓存的请求 provider/model。自动降级缺计划时没有路由卡；走 renderer retry 时有替换诊断，原始路由原因和最终尝试也没有统一的消息级视图。SDK 或聚合 provider 的实际返回身份需看是否上报。 [完成记录](../../hooks/chat/agent-chat-events.ts#L1582) · [重试诊断](../../lib/claude/routing-fallback.ts#L267) · [模型及路由展示](../../components/chat/message-shell.tsx#L294)                                                                                                                                                                                                                                                                                                            | 回复详情持久化请求选择、最终 provider/model、换用原因。能读到上游报告时显示报告值，只有发信选项时明确显示请求值。                                                 |
| P2     | **当前会话、下一条和应用默认的入口不对称。** 欢迎页普通选择写全局 model/provider，还可改变默认 Auto；已存在会话的 picker 写固定值或 Auto，未提供显式恢复继承的操作。重试没有单条用原模型或另选模型的入口，已有回复 sibling 机制可利用。 [欢迎页写入](../../components/chat/composer/model-picker.tsx#L584) · [Auto 写入](../../components/chat/composer/model-picker.tsx#L670) · [重试](../../hooks/chat/agent-chat-edit-regenerate.ts#L255)                                                                                                                                                                                                                                                                                                 | 将恢复继承、设为默认、下轮生效、单条重试的作用域显示清楚。验收一次性重试保留原回复和会话默认。                                                                    |
| P2     | **跨运行时的续聊含义缺少统一反馈。** AI SDK 重建能把历史转为模型消息，部分原生 SDK 重建使用限长的文本 seed，可能省略工具独占轮次。主选模入口在流式运行时禁用，部分外部 Agent 已说明选择何时生效，普通 provider 切换缺少对应的上下文说明。 [AI SDK 重建](../../hooks/chat/agent-chat-send-options.ts#L346) · [原生回填](../../hooks/chat/agent-chat-send-options.ts#L260) · [文本 seed](../../lib/chat/branch-session.ts#L124) · [picker 禁用](../../components/chat/composer/bottom-toolbar.tsx#L442)                                                                                                                                                                                                                                        | 只有切换会重建或降级上下文时给出提示，验证同 provider 热切和跨 provider 重建。测试长历史、工具结果、图片和外部 Agent 路线往返。                                   |
| P2     | **模型多时，用户从“找到模型”到“知道该选哪个”还要去设置。** 菜单有搜索与能力图标，缺少收藏及最近使用、可用性/能力筛选和候选账号状态。配置目录及实时发现并存，启用的 provider 在缺目录结果时有静态候选，目录存在与实际账号可调需要不同状态。设置已有比较功能；Router + Fusion 的 Panel 走独立规则和综合输出。普通聊天没有随手指定两个模型对同一个历史分支做并排比较。 [模型菜单](../../components/shared/model-select.tsx#L478) · [目录候选](../../lib/ai/model-options.ts#L399) · [Provider 比较](../../components/settings/provider/provider-comparison-view.tsx#L458) · [Panel](../../lib/router-fusion/chat/chat-fusion-turn.ts#L54)                                                                                                       | 优先加常用模型、按能力和可用性筛选、可操作的不可用原因。按实际需要补跨模型对照，复用对话分支及计费记录。                                                          |

## 行业对照

| 产品       | 已公开的实践                                                                                                                                                                                                                                                                                                  | Cognia 可直接借鉴的做法                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Claude     | 在发送键旁切模型和思考强度，明确下一条回复生效，说明角色或工作区可影响可用性。 [Claude Help Center](https://support.claude.com/en/articles/8664678-change-the-model-effort-and-thinking-settings)                                                                                                             | 明示本次变更生效点、继承来源与可用原因。                                                        |
| ChatGPT    | 官方发布记录包括 composer 选模及回复菜单指定 Thinking 或 Pro 重新生成。 [ChatGPT Release Notes](https://help.openai.com/en/articles/6825453-chatgpt-release-notes)                                                                                                                                            | 用回复 sibling 实现本条重试选模，保持新会话和下轮选择独立。                                     |
| Open WebUI | 聊天里可搜索和按标签筛选，允许在聊天选择器里单独设个人默认、固定常用模型及双模型并排回复。 [Open WebUI Models](https://docs.openwebui.com/features/workspace/models/)                                                                                                                                         | 给大量 BYOK、本地与网关模型明确的默认入口和快速发现路径。先实现常用与筛选，再验证对照使用场景。 |
| OpenRouter | 先按模型能力、provider 与治理规则缩小候选集，再考虑质量和成本。其官方资料区分模型与 provider 路由，并支持受约束的 fallback。 [Auto Router](https://openrouter.ai/blog/announcements/auto-and-auto-code-routers/) · [Provider routing](https://learn.openrouter.ai/courses/control-routing/provider-selection) | 用一套硬约束验证选路和 fallback，并向用户披露实际接收方。                                       |

## 可复核的本地观察

2026-12-01 使用当前工作区、Node 26.12.1、pnpm 11.18.0 与仓库 Jest 入口。选项探针复用 `lib/claude/build-options.test.ts` 的 Auto fixtures，组件探针复用 `components/chat/composer/model-picker.test.tsx` 的 Character fixture。运行 `pnpm test --silent --verbose=false --runInBand --runTestsByPath <两份临时测试> -t 'audit observation'`，最终 2 个套件、4 个观察断言通过，其余 665 个按名称跳过。临时文件用完清理。

1. 显式 `session.model = "auto"`、`dataPolicy.locality = "local-only"`，只给现有三个云 tier alias。调用真实 `resolveSendOptions`，得到 `anthropic / claude-sonnet-4-6`、`auto-no-candidates-fallback`、无 `routingPlan`。额外用 `buildRoutingRunMetadata` 确认没有路由解释数据。
2. 显式 Auto，唯一 tier alias 指向启用的 `deepseek / deepseek-v4-flash`，先断言当前目录 `supportsVision === false`，再以 `attachmentKinds: ["image"]` 调同一 resolver。返回 Auto plan，且 `selected` 仍为该模型。凭据为测试常量，测试停在选项构造。
3. 会话没有 model，Character 配置 `anthropic / claude-sonnet-4-6`，打开 `defaultSelection: "auto"` 并用现有 `HARD_PROMPT` 和三档映射，发送解析确认为 Auto，请求 `claude-opus-4-8`。
4. 渲染同样优先级设定的 picker，读到 `Claude Sonnet 4.6`。这两条观察对应同一条件下 UI 与发送的不同结果。

常规测试命令及覆盖文件

```sh
pnpm test --silent --runInBand --runTestsByPath \
  lib/claude/build-options.test.ts \
  components/chat/composer/model-picker.test.tsx \
  components/shared/model-select.test.tsx \
  lib/chat/model-selection.test.ts \
  components/chat/composer/hooks/use-composer-image-input.test.ts \
  hooks/chat/agent-chat-edit-regenerate.test.ts \
  packages/provider-routing/src/provider-routing-engine.test.ts \
  hooks/chat/agent-chat-send-options.test.ts \
  lib/chat/message-run-metadata.test.ts \
  lib/claude/routing-fallback.test.ts
```

返回 `10 passed, 10 total` suites 和 `981 passed, 981 total` tests。这些测试与观察探针提供当前本地行为证据。真实网络送达、跨壳体验和 provider 报告身份仍待专项验收。

## 第二轮对抗性审查

用户要求「做一次对抗性审查，发现更多的问题」，并选择只用仓库内审查。复核基线是同一检出的 `5df92af7e9` 及当前工作区。两位独立审查者分别核查选择写入和运行时续聊，从会话身份、异步确认、失效账号和分支回填找反例。以下 11 组发现中，9 组至少有一个本地观察断言，另两组有源码路径依据。上轮的首选耗尽回退、本轮的特殊错误重试和独立浏览器重试是不同路径。

### 回退策略与执行

- **A1 · P0 · 特殊错误回退绕开常规候选的硬筛选及重试上限。** 路由引擎只对普通候选执行硬筛选，并原样保留 mapping 的特殊 fallback 链。非 Router + Fusion 的 renderer retry 直接从该链选目标，早于普通 attempt controller。用模拟 transport 复现全局最大回退次数为零时，上下文长度错误仍会发起一次切换。源码还表明这一特殊链没有重新校验 locality 和 provider 排除规则。应在实际重试提交前对目标统一重验数据策略、能力和预算。 [计划生成](../../packages/provider-routing/src/provider-routing-engine.ts#L385) · [特殊链](../../packages/provider-routing/src/provider-routing-engine.ts#L516) · [重试](../../lib/claude/routing-fallback.ts#L374)
- **A2 · P1 · 独立浏览器没有执行与桌面一致的回退策略。** 合成测试中，全局关闭回退、首选返回 401、429 单类重试预算为零三种情形仍各调用第二候选。浏览器只用总候选预算和输出提交状态，桌面分支有关闭开关和错误分类。源码另显示 Claude 原生 SDK 的 fallback model 也独立赋值，应同时核对是否受同一开关限制。 [浏览器配置](../../lib/ai/chat/standalone-engine.ts#L233) · [浏览器错误处理](../../lib/ai/chat/standalone-engine.ts#L514) · [桌面开关](../../lib/claude/routing-fallback.ts#L341) · [SDK fallback](../../sidecar/src/runtimes/claude-agent-sdk/index.ts#L99)
- **A3 · P1 · 桌面跨 provider 重试保留旧 runtimeAdapter 和运行时会话期望。** 模拟 IPC 中，OpenAI 切到 Anthropic 后 provider/model 已更新，仍携带旧 `ai-sdk` 和旧 `expectedRuntimeSessionId`。sidecar 按冻结的 adapter 分发。普通 retry 会再走 transcript preparation，因而旧会话字段可能被后续处理改写，最终直达 sidecar 的字段需实测。adapter 未在该 preparation 中根据新 provider 重解。应重新构建执行绑定、凭据、运行时策略和上下文，避免只改路由表层字段。 [重试 options](../../lib/claude/routing-fallback.ts#L175) · [发信准备](../../lib/ai/agent/execution/sidecar-client.ts#L408) · [adapter 选择](../../sidecar/src/runtimes/index.ts#L49)

### 会话隔离与历史

- **A4 · P1 · 外部 Agent 选模可以写到上一个会话。** 同一 Agent 的 A→B 复用 Hook 实例，B 的发现未返回时，Hook 仍用 A 的原生会话 ID、模型列表和写入控制。合成组件测试验证从 B 触发选择会对 A 发模型命令。ModelPicker 以当前会话 B 为 key 保存选择，因此运行时写入与持久化的归属会分裂。应把可写模型面绑定到当前 conversation、agent、native session 和 Host 世代，确认所有身份后再写。 [发现状态](../../hooks/agent/use-external-agent-models.ts#L164) · [写入](../../hooks/agent/use-external-agent-models.ts#L374) · [保存](../../components/chat/composer/model-picker.tsx#L466)
- **A5 · P1 · 同一网关任务用模型编码区分会话链接，可能回切失败或误清理当前任务。** 本地 rebind 复用 task ID，但链接含 model binding。A→B→A 选中已过期的精确匹配并省略 rebind，Rust 的持久绑定检查会拒绝旧绑定。第五个不同绑定令同一任务的旧链接被淘汰，清理按 task ID 释放活跃运行时并删除该任务。两个前置条件都复现，实际释放与删除影响由源码推导，尚未实机触发。应按 task ID 保留和回收，选模时以任务当前绑定决定是否 rebind。 [会话链接淘汰](../../lib/ai/agent/external/session/session-models.ts#L242) · [选旧链接](../../lib/ai/agent/external/session/session-models.ts#L414) · [Rust 绑定检查](../../crates/cognia-sandboxd/src/gateway_task.rs#L511) · [清理调用](../../hooks/chat/agent-chat-external-turn.ts#L817) · [按 task ID 删除](../../lib/ai/agent/external/manager.ts#L2753)
- **A6 · P1 · 配对 Host 从 Cognia 切回原生时带错会话链接。** 模拟 Host RPC 收到 `cogniaModel: null` 与上一轮 gateway session ID，且没有 reset。Host manager 明确拒绝网关会话没有 Cognia 绑定的组合。需要按选择通道验证候选链接，原生续聊只用原生链接，否则走准备好的历史交接。 [Host 派发](../../hooks/chat/agent-chat-external-turn.ts#L1403) · [manager 拒绝条件](../../lib/ai/agent/external/manager.ts#L815)
- **A7 · P1 · 外部 Agent 的编辑重发和重生成缺少分支重建条件。** 内置 turn 会把 `branchTag` 和 `regenerateBranch` 带入重建条件。外部路径提前分流，外部 reset 没有这些条件，通常继续保留原生会话或网关任务，只补未看过的其他通道回复。旧回复还在运行时历史内时，新分支可能用到它。此项是源码发现，待验证不同 Agent 对分支的原生支持和实际模型输入。 [外部分流](../../hooks/chat/agent-chat-send.ts#L3831) · [内置重建](../../hooks/chat/agent-chat-send.ts#L4032) · [外部 reset](../../hooks/chat/agent-chat-external-turn.ts#L1002) · [外部续聊](../../hooks/chat/agent-chat-external-turn.ts#L1236)

### 确认与持久化

- **A8 · P1 · 配对 Host 选模等待的是入队，界面却按已保存处理。** 选模入队后即解除发送等待，配对所有者下一条可直接走 RPC，取的是仍未更新的本地镜像。Host 拒绝已有全局诊断，但乐观显示只在镜像出现精确的模型值时清理，拒绝后可能一直显示新模型。应使用已有的终态确认接缝，等待或显示 `pending`，拒绝后回到权威值。这是源码确认，尚未连真 Host 验证时间窗口。 [选模入队](../../components/chat/composer/model-picker.tsx#L598) · [发送读取](../../hooks/chat/agent-chat-send.ts#L1173) · [直发规则](../../hooks/chat/host-state-send-eligibility.ts#L67) · [Host 确认](../../lib/db/mobile-outbound-queue.ts#L299)
- **A9 · P1 · 只保存工作目录也能覆盖刚切换的模型。** 面板打开时读取 model，之后为保护用户正在编辑的字段而跳过重新水合。保存却无条件提交旧 model，模型更新遗漏 provider 字段，旧 model 会和另一个窗口刚选的新 provider 形成错配。用组件测试复现：编辑目录、接收新 provider/model、点击保存，写回旧 model 和新目录。应以实际改动字段形成 patch，preset 写入选择时以完整身份成组更新。 [表单初始化](../../components/chat/session-settings-sheet.tsx#L386) · [保存](../../components/chat/session-settings-sheet.tsx#L570)
- **A10 · P1 · 跨订阅 provider 后旧账号优先级高于新 provider 的默认账号。** picker 与 Host 只写 provider/model。模拟 vault 中，新 provider 有有效默认，却把上一家的账号 ID 传给新 provider 的 vault 查询，导致发送被拒绝。应将显式账号绑定到 provider 家族，在更换家族时重新选择或继承对应默认。当前测试确认 lookup 参数和 fail-closed 错误，没读取真实 vault。 [选择保存](../../components/chat/composer/model-picker.tsx#L609) · [Host 写入](../../lib/sync/host-state-store.ts#L1742) · [账号优先级](../../lib/ai/agent/execution/account-environment.ts#L59) · [账号查询](../../lib/ai/agent/execution/account-environment.ts#L146)
- **A11 · P1 · ACP 选模阶段接受了原生 Agent 明确没应用的选择。** 两次模拟回复均返回旧模型。第一次通过选模调用成功，下一条发送应用同一配置时则拒绝。picker 会在写入 RPC resolve 后持久化新值，应复用发送阶段的应用结果校验。 [选模](../../lib/ai/agent/external/manager.ts#L2134) · [发送校验](../../lib/ai/agent/external/manager.ts#L4293) · [本地持久化](../../components/chat/composer/model-picker.tsx#L501)

### 第二轮验证记录

以下探针复用对应既有 Jest fixture。三批均使用 `pnpm test --silent --verbose=false --runInBand --runTestsByPath <临时副本> -t 'adversarial observation'`，在本地观察已存在的行为。9 个临时测试副本均已清理。

| 批次 | 既有 fixture                                                                            | 检查                                                                                                              | 结果                |
| ---- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------- |
| 1    | `standalone-engine.test.ts`、`routing-fallback.test.ts`、`session-models.test.ts`       | 关闭 fallback、401、单类零预算仍回退，特殊链绕过总上限，跨 provider stale adapter，第五个网关链接淘汰同任务链接。 | 3 套件 6 个观察通过 |
| 2    | `use-external-agent-models.test.ts`、`use-agent-chat.test.ts`、`session-models.test.ts` | B 的 discovery pending 时写到 A、Host 原生回切携带旧网关链接、同任务 A→B→A 使用旧链接。                           | 3 套件 3 个观察通过 |
| 3    | `session-settings-sheet.test.tsx`、`account-environment.test.ts`、`manager.test.ts`     | 保存目录写回旧模型、跨 provider 使用旧账号、ACP 选模认可旧值但发送拒绝。                                          | 3 套件 3 个观察通过 |

主基线检查覆盖 `standalone-engine.test.ts`、`routing-fallback.test.ts`、`model-selection.test.ts`、`model-picker.test.tsx`、`agent-chat-send-options.test.ts`、`runtime-deps.test.ts`、`provider-routing-engine.test.ts`。结果为 6/7 套件和 410/411 断言通过。失败的是 `sanitizes tools a provider would reject without dropping them`，在工具名称顺序上预期 `web_search` 在前，单独重跑仍同样失败。其他两个独立审查批次分别为 121 个和 13 个现有断言通过。

建议先锁住特殊重试的数据策略和外部 Agent 的会话身份，再修同一网关任务的回切与清理，之后修两端确认及账号和表单的并发写入。下一轮验证应以失败注入覆盖 Host 入队拒绝、模型不可用、跨 SDK 尝试、网关同任务多次换模、两个窗口交错保存，以及重生成后追问旧回复中的独有信息。
