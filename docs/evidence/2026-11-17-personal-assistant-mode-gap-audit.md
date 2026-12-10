# 个人助理模式缺口审计

- Status: verifying
- Lane: standard
- Created: 2026-11-17
- Updated: 2026-12-09
- Related: ADR-0117, ADR-0239, ADR-0243, ADR-0252, [Phase 2 实施计划](../plans/2026-11-22-personal-assistant-phase2-implementation.md)

## Original request

> 帮我分析一下现在的个人助理模式的缺口，看看差什么功能，或者存在什么问题，并且对照业内的优秀实践

> 继续研究相关模块，发现更多的问题

## Problem frame

本轮覆盖 Inbox 的 `assistant` 行为预设，以及身份、记忆、主动发现、长期执行、审批、交付和跨设备组成的持续助理体验。成功标准为当前能力清单、可复现问题、证据强度、行业对照和补全顺序。

源码中 `assistant` 写入 `autonomy: "act"`，engagement 跟随执行目标。持续工作能力另有 Scheduler、Bot、Goal、Delegation、Memory 和 Radar 入口。聊天自定义模式的 `personal` 分类提供默认提示词。将这些相关层纳入检查，是本轮采用的范围解释。[预设](../../lib/connectors/composition/im-mode-presets.ts#L50) · [分类提示词](../../stores/agent/custom-mode-store/helpers.ts#L158)

取证日期为 2026-11-17，时区 Asia/Shanghai。HEAD 为 `34e6103799`，工作区含并发未提交内容，包括 `lib/connectors/bus.ts` 和 `bus.runtime.test.ts`。结论描述本轮工作区。CodeGraph 返回 `Not initialized`，导航采用文本搜索和调用路径检查。本轮产品源码修改数为 0，临时探针测试执行后清理。

## Knowledge

| ID  | Statement                                                                                                                                                                                                                                          | State        | Basis                                                                                                          | Depends on |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------- | ---------- |
| G1  | 分析个人助理能力、缺口与问题，对照行业实践。                                                                                                                                                                                                       | Agreed       | 2026-11-17 用户请求。                                                                                          | -          |
| G2  | 继续研究相关模块并发现更多问题。                                                                                                                                                                                                                   | Agreed       | 2026-11-17 用户追加请求。                                                                                      | G1         |
| O1  | 四预设映射 autonomy/engagement，执行目标独立解析。                                                                                                                                                                                                 | Verified     | 2026-11-17 源码与 V1 的预设、effective-config、runtime、组件测试。                                             | -          |
| O2  | 活动自动回复进入 live-steer 后，切为 Silent/Draft 的后续消息仍可进入该运行。                                                                                                                                                                       | Verified     | 2026-11-17，V2 两个回归断言失败。真实 Bus/coordinator，终端 steer 使用替身。                                   | -          |
| O3  | Silent 下匹配 Workflow、Bot 和首次欢迎卡仍可触发。                                                                                                                                                                                                 | Verified     | 2026-11-17，V3 的 manual-store、fan-out 和 welcome audit 断言通过。                                            | -          |
| O4  | 收件人授权缺省为 shadow，各操作类别分别配置 enforce。                                                                                                                                                                                              | Verified     | 2026-11-17，policy.ts:79–108、plan-delivery.ts:383–397，V4 的相关用例。                                        | -          |
| O5  | Draft 对 Direct、Team、Workflow 依次确认回复、计划、启动请求。                                                                                                                                                                                     | Verified     | 2026-11-17，runtime 三个分支和 V1 的现有 runtime 测试。                                                        | -          |
| O6  | Radar 读取 memory/capture，接受建议后创建需验收 Goal。                                                                                                                                                                                             | Verified     | 2026-11-17，采集与 runner 调用链，V1/V4 的对应测试。                                                           | -          |
| O7  | 常驻 Host、事件调度、记忆治理、Delegation 恢复和交付版本机制已存在。                                                                                                                                                                               | Observed     | 2026-11-17，能力表列出的实现。V4 验证部分机制。                                                                | -          |
| O8  | 行业参考提供持续责任、云端调度、分级授权和恢复/投递状态管理。                                                                                                                                                                                      | Observed     | 2026-11-17 阅读 Sources 中的厂商官方文档。                                                                     | -          |
| O9  | 现有 22 suites / 736 tests 全通过。                                                                                                                                                                                                                | Verified     | V1 为 440，V4 为 296，两轮套件集合无重复。                                                                     | -          |
| O10 | 草稿批准复用原 deadletter job，状态转换竞争可覆盖拒绝或批准。                                                                                                                                                                                      | Verified     | 2026-11-17，V8，F13/F14，真实 DB 与 3 个行为断言。                                                             | -          |
| O11 | Radar 跨账户保存，记忆删除可跨 runtime target 提交。                                                                                                                                                                                               | Verified     | 2026-11-17，V11，F11/F12，真实加密 DB/Browser Vault。                                                          | -          |
| O12 | 完成统计可撤销暂停并丢计数，一次性重试在重启后失去调度。                                                                                                                                                                                           | Verified     | 2026-11-17，V10，F15/F16，公开 scheduler 入口和真实持久化。                                                    | -          |
| O13 | im-push 取消后仍 enqueue，投递后 audit 失败可产生不同身份的重试。                                                                                                                                                                                  | Verified     | 2026-11-17，V10，F17/F18，真实 executor，enqueue/audit 注入替身。                                              | -          |
| O14 | headless 合并通知的新 occurrence 不再广播。                                                                                                                                                                                                        | Verified     | 2026-11-17，V10，F19，真实 notification runtime 与 fixture transport。                                         | -          |
| O15 | outbound runner 停止后仍可新发，双实例恢复交错暴露可重试中间态。                                                                                                                                                                                   | Verified     | 2026-11-17，V9，F20/F21，真实 runner 与 fake adapter。                                                         | -          |
| O16 | Radar 取消后保存，旧报告接受与保留清理竞争会丢历史入口。                                                                                                                                                                                           | Verified     | 2026-11-17，V11，F22/F23，真实 executor/DB，模型和任务注册替身。                                               | -          |
| O17 | 本轮既有 16 suites / 525 tests 通过，19 个最终探针运行完成。                                                                                                                                                                                       | Verified     | 2026-11-17，V8–V12，追加研究的命令与日志。与首轮套件有重叠。                                                   | -          |
| H2  | Radar 来源删除、recall 可采纳性及手动/自动重叠需要进一步定义产品契约。                                                                                                                                                                             | Hypothesized | V11 的 3 项机制观察及当前调用方，尚无完整契约。                                                                | -          |
| A1  | 首批个人助理优先服务单一所有者的日程、消息、承诺及持续任务。                                                                                                                                                                                       | Hypothesized | 用于建议排序的产品假设，目标用户画像待确定。                                                                   | -          |
| Q1  | 用户实际启用的 Host、连接器、模型及权限类别。                                                                                                                                                                                                      | Open         | 本轮使用源码和本地测试数据库。                                                                                 | -          |
| O18 | F8 两项历史缺口（过期快照回退、审批卡失败吞错/无法重试）已在本地代码修复并通过回归与探针；F6/F7 工具名失配与 F9 旧心跳仍存在。                                                                                                                     | Verified     | 2026-12-09，HEAD `2ae5f097e2`，V19（22 套件 / 477 用例）与 V20（P3/P4/P5）。                                   | -          |
| O19 | 官方个人数据源 MCP 与 Lark 日历/任务写工具在 enforce 模式下绕过 ADR-0239 收件人授权与 ADR-0243 个人内容披露门禁。                                                                                                                                  | Verified     | 2026-12-09，源码 + 上游包文档核对 + V20 探针 P1（6 个工具全返回 null，对照组 send_email 被拦截）。             | -          |
| O20 | 个人数据源向导 3 个 MCP 预设的 env var/认证契约与 Outlook Radar 采集参数（todoTaskListId、calendarView）与真实上游失配。                                                                                                                           | Verified     | 2026-12-09，presets.ts / radar-signals.ts 对照上游官方 npm/GitHub 文档与 issue #704 / commit b34bb57。         | -          |
| O21 | Radar 切为 Daily 后仍受默认 intervalDays=3 与 RADAR_MIN_ITEMS=5 静默跳过，且提示词仍为 info-diet 诊断。                                                                                                                                            | Verified     | 2026-12-09，radar-runner.ts / radar-panel.tsx / prompts.ts + V20 探针 P2a/P2b。                                | -          |
| O22 | `/inbox/needs-me` 在配对薄客户端缺失 HITL/Radar/恢复 RPC 与表同步，且 `usePersonalResponsibilities` 切账户后滞留上一账户数据。                                                                                                                     | Verified     | 2026-12-09，needs-me-center.tsx / use-personal-responsibilities.ts / desktop-sync-source.ts + V20 探针 P6/P7。 | -          |
| H3  | 相比 2026 年末行业标杆（OpenAI Dots、Claude Cowork、Gemini Tasks、OpenClaw、Apple Intelligence），Cognia 仍缺统一入口与引导、Commitment 实体、零摩擦 OAuth/OS 原生桥、事件驱动简报投递、自然语言规则与活动审计、会议行动项闭环及后台分层成本治理。 | Hypothesized | 2026-12-09，源码全链路盘点与一手厂商文档对照，具体路线优先级需用户按目标用户画像拍板。                         | A1         |

## 当前已经具备的能力

| 用户任务             | 当前基础                                                                                                | 取证入口                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 从 IM 自动处理请求   | Direct、Team、Workflow 路由，持久入站记录、排队、恢复及去重                                             | [runtime](../../lib/connectors/runtime.ts#L1865) · [bus](../../lib/connectors/bus.ts#L1095)                                                   |
| 周期性或事件驱动工作 | 对话式 once/cron/interval/event 任务，Bot 的 interaction/event/schedule/poll/derivedState/manual 触发器 | [任务](../../lib/scheduler/conversational-task-authoring.ts#L158) · [Bot](../../packages/plugin-contract/src/types/plugin/plugin-bot.ts#L136) |
| 日历和任务操作       | 内置 Lark 日历读写、忙闲、会议室及任务工具                                                              | [日历](../../lib/skills/built-in/lark/calendar.ts#L137) · [注册](../../lib/skills/built-in/lark/index.ts#L19)                                 |
| 长期记忆与治理       | 调用方范围授权、纠错、删除、失效、批量操作及学习关闭后的清理                                            | [调用方权限](../../lib/memory/api/caller.ts#L18) · [治理](../../lib/memory/control-plane/manage.ts#L130)                                      |
| 主动发现并采取下一步 | Radar 报告、来源引用、接受/忽略建议、稳定任务 ID、创建需验收 Goal                                       | [报告](../../lib/radar/radar-runner.ts#L43) · [建议](../../lib/radar/suggestions.ts#L18)                                                      |
| 跟踪执行和交付       | Delegation 义务与替代 attempt、恢复状态、交付快照/digest/版本确认                                       | [Delegation](../../lib/execution/delegation.ts#L243) · [版本](../../lib/issues/deliverables.ts#L23)                                           |
| 人工决策             | Attention 聚合聊天工具审批、团队 gate、运行审批，Scheduler 提供关注项和 agenda                          | [Attention](../../lib/attention/project.ts#L70) · [Scheduler](../../app/scheduler/route-body.tsx#L283)                                        |
| 笔记本休眠后继续工作 | 自建常驻 Host、手机/桌面配对、按条目迁移和无人值守权限                                                  | [Host](../content/docs/zh/companion/always-on-host.mdx#L6) · [迁移](../../lib/remote-host/migration/service.ts#L365)                          |

建议复用这些实现，并用完整用户旅程检验连接效果。

## 发现与补全建议

P1 表示直接影响可控性、核心助理流程或持续交付，P2 表示重要语义和体验补全。排序采用 A1 的用户场景假设。

### F1 · P1 · 模式收紧被 live-steer 路径绕过

**本地复现。** 保持一条自动回复运行，设置 `activeRunDispatchMode: "steer"`，将同一会话切为 Silent 或 Draft，再发送普通消息。两种情况都记录了 `inbound_live_steered`。

入站已得到 `manual-store` 或 `draft-prepare`，但 `enqueueRouteHandlerTurn` 选择 live-steer 时主要检查队列深度、steer 配置、处理器和 PII。当前路由决策未约束注入。coordinator 检查 provider、注入防护及 admit，bootstrap 的 admit 执行 PII 检查。排队路径另有 dequeue 时的 autonomy 收紧。[bus](../../lib/connectors/bus.ts#L1744) · [排队重检](../../lib/connectors/bus.ts#L1937) · [coordinator](../../lib/connectors/live-steer.ts#L35) · [bootstrap](../../lib/connectors/bootstrap/install-connector-runtime.ts#L658)

Silent 后的新消息可能继续进入 Agent，Draft 内容可能进入既有自动回复。Web/手机切换模式时跳过 `agent_interrupt`，桌面 interrupt 为 best-effort。[切换组件](../../components/inbox/mode-switcher.tsx#L103)

**补全方向。** 将当前 autonomy、已接纳权限上限、运行归属及输入修订纳入 live-steer admission，明确定义模式收紧对活动运行及后续发送的处理。

**验收。** 覆盖 Assistant → Silent/Draft、工具/媒体撤权、终端注入失败、已有部分输出。拒绝后仍能从持久记录恢复。当前复现到 Bus/coordinator 边界，实际模型消费与外部投递待实机验证。

### F2 · P1 · 收件人授权默认处于 shadow

**源码和机制测试确认。** 缺失设置时返回 `shadow`，只有精确配置 `enforce` 才强制该类别的收件人授权。messaging、github、browser、integration 独立配置。投递规划的 shadow 分支可记录 draft/deny，同时返回允许发送的决定。[默认值](../../lib/policy/action-review/policy.ts#L79) · [投递分支](../../lib/policy/action-review/plan-delivery.ts#L383)

个人助理对外动作需要检查各类别的有效 enforcement。工具审批、个人数据/凭据保护和沙箱分别参与决策。用户实际账户开关属于 Q1。

**补全方向。** 提供个人助理授权配置引导，展示接收人、账号、用途、范围与强制模式。调整默认值前，通过影子记录评估兼容及迁移影响。

**验收。** 无授权第三方、原会话回复、已有授权、拒绝后换工具、无人值守及类别独立配置均产生预期结果，单次批准范围在后续调用中可核验。

### F3 · P2 · Silent 的作用范围需要可见

**本地复现。** 主响应为 `manual-store`，匹配 Workflow 和 Bot 仍收到 fan-out。首次欢迎卡开启时产生 `inbound.welcome_sent`。这是当前响应路径与自动化订阅的组合语义。[fan-out](../../lib/connectors/bus.ts#L1458) · [欢迎卡](../../lib/connectors/help/help-dispatch.ts#L182)

“只记录会话，由人来回答”的文案尚未表达这些独立动作的范围。[文案](../../i18n/messages/zh-CN/inbox.json#L613)

**补全方向。** 菜单展示仍启用的关联自动化，提供覆盖会话相关活动运行和订阅的暂停控制，并标出影响对象，说明欢迎卡策略。

追加复核确认独立自动化的 pause/resume/cancel 命令和 cutoff 已存在，F3 的后续工作应复用该控制并明确 Silent 的范围。[命令](../../lib/connectors/commands/dispatch.ts#L350) · [控制实现](../../lib/connectors/automation-control.ts#L17)

**验收。** 用户能预见主回复、欢迎/帮助通知、Bot 和 Workflow 的切换后行为，暂停结果可读回。

### F4 · P2 · Draft 的确认对象随目标变化

| 目标     | 实际确认对象     |
| -------- | ---------------- |
| Direct   | 完成的回复草稿   |
| Team     | 执行前的团队计划 |
| Workflow | 工作流启动请求   |

统一文案“写好回复，等你确认后再发”覆盖 Direct。Team/Workflow 的最终产物经过后续路径交付。[Team](../../lib/connectors/runtime.ts#L2134) · [Workflow](../../lib/connectors/runtime.ts#L2234) · [Direct](../../lib/connectors/runtime.ts#L3294) · [文案](../../i18n/messages/zh-CN/settings/connections.json#L513)

**补全方向。** 根据 target 命名确认动作，为需要最终发送审核的任务设置显式交付门槛。

**验收。** 计划、工具授权和最终发送审核分别指向准确对象，批准后的可执行动作可提前查看。

### F5 · P2 · 预设与目标绑定带来理解成本

Direct 禁用 `delegate`。绑定 Team 后，选择 Assistant 清除显式 engagement，目标仍派生为 background，反向映射仍可显示 Delegate。[禁用条件](../../lib/connectors/composition/im-mode-presets.ts#L80) · [目标派生](../../lib/connectors/composition/mode-projection.ts#L64) · [反向映射](../../lib/connectors/composition/im-mode-presets.ts#L67)

Direct 当前会创建 `agent-turn` ExecutionRun。预设文件关于其“没有 ExecutionRun”的旧注释需更新。独立单 Agent 后台委派入口及完整运行语义仍需补齐。

**补全方向。** 分开展示响应方式、执行目标、运行 Host 和后台状态。单 Agent 长任务可复用 Goal/Delegation 的跟踪机制。

**验收。** 模式切换反馈可解释，长任务能返回身份、进度、停止/恢复入口和结果。

### F6 · P1 · 主动发现的数据范围与结果触达偏局部

Radar 生产路径读取近期 memory/capture，默认 14 天、最多 60 项输入。runner 未传 extra，日历、邮件和外部任务变更尚未直接进入这条采集路径。[采集](../../lib/radar/collect.ts#L24) · [runner](../../lib/radar/radar-runner.ts#L58)

报告 UI 位于 Pet Console 扩展槽。新建周期报告任务默认 `onComplete: false`、错误通知开启。接受建议后创建的 Goal 开启完成通知并要求验收。[挂载](../../components/radar/module.ui.ts#L3) · [通知](../../lib/radar/radar-cron-bridge.ts#L46) · [Goal](../../lib/radar/suggestions.ts#L47)

**补全方向。** 用已有 Radar/Scheduler/连接器提供“今日安排、待回复、承诺到期、外部变化”简报，展示数据时效、来源、建议原因、下一步和投递目标。配置安静时间、合并频率及紧急程度。

**验收。** 覆盖日程变化、截止提醒、重复事件、来源过期、建议接受/忽略、结果触达、账号断连及恢复。

### F7 · P1 · 常用个人数据源缺少已确认的开箱即用路径

本轮已确认的内置个人事务工具集中于 Lark 日历和任务。在 `lib/skills/built-in`、`lib/integrations`、`components/settings`、`integrations` 和仓内插件检索中，未找到 Gmail、Outlook、Google Calendar 对应的一体化配置和业务操作入口。MCP、外部插件、浏览器及用户本地 Skill 可补充能力，安装和授权状态属于 Q1。

**补全方向。** 按目标用户选择 Lark、Google Workspace 或 Microsoft 365 的首条完整路径，展示读/写能力、账号、授权范围、撤权、时效和失败恢复，服务动作结果关联助理任务。

**验收。** 空配置起步，完成授权、搜索、草稿、确认、写入和服务端读回，覆盖过期凭据、分页、时区及重试去重。

### F8 · P2 · 跨渠道身份与续办需要产品化

会话选择主要依据 `conversationKey`，Lark 同一私聊的 thread 有显式选择规则。统一 principal seam 已存在，当前 vendor 中只有 Lark 贡献 principal registry 和 sign-in links。其他平台返回 legacy，随后仍受各自入站策略及执行/个人数据边界控制。[会话](../../lib/connectors/session-bindings.ts#L170) · [principal](../../lib/connectors/principal/resolve.ts) · [Lark](../../lib/connectors/adapters/lark/contribution.ts#L158)

**补全方向。** 提供经验证的个人身份绑定、工作/私人上下文选择，以及跨渠道选择继续已有任务的入口，复用任务 ID 和 run control。

**验收。** 同一人从桌面转到 IM/手机可明确续办，解绑后停止个人上下文访问，群聊与多用户保有各自权限范围。

### F9 · P1 · 常驻准备流程需要衔接助理入口

现有常驻 Host 支持自建服务、配对和迁移。选择 Assistant 主要写入行为轴和兼容 mode，全天候运行仍需准备运行端。Bot/任务页面已有运行端和能力检查。[Host](../content/docs/zh/companion/always-on-host.mdx#L6) · [模式写入](../../components/inbox/mode-switcher.tsx#L88) · [能力检查](../../lib/scheduler/host-support.ts#L200)

**补全方向。** 委托持续任务时整合已有 Host 状态，展示责任 Host、运行条件、凭据/工具依赖、待审批原因、下次触发和恢复入口。

**验收。** 真实演练笔记本休眠、Host 重启、断网、审批超时、DST、执行完成但投递失败及迁移，检查重复外部副作用。本轮真实部署和离线运行待验。

### F10 · P2 · 面向个人责任的统一业务视图仍可补齐

Attention 已聚合审批，Scheduler 已有 agenda 和关注项，Inbox、Goal、Delegation、交付版本与 Radar 各有入口。当前聚合以执行对象和技术状态为主，个人助理可继续汇总“今天要决定什么、答应我的事还差什么、已交付什么、因何受阻”。这是基于入口和调用链的产品整合判断。[Attention](../../lib/attention/project.ts#L70) · [Scheduler](../../app/scheduler/route-body.tsx#L283) · [Radar UI](../../components/radar/module.ui.ts#L3)

**补全方向。** 按责任/目标聚合既有记录，提供下一检查点、待决策、产物版本、验收状态和简短活动时间线，关联服务端写入结果及可用撤销入口。

**验收。** 同一任务可找到 IM、执行、审批、交付和最终确认，自然语言可指向准确任务进行纠正、暂停及重试。

## 追加研究 · 2026-11-17

用户追加请求为“继续研究相关模块，发现更多的问题”。本轮新增 F11–F23 共 13 项具体缺陷，另记录 3 项需要明确产品契约的机制观察。优先级按隔离、用户控制、交付与恢复的影响排序。

### F11 · P1 · Radar 在账户 A 生成的内容写入账户 B

在 A 开始生成，模型响应等待期间切换活动账户数据库到 B，再完成原响应。B 原有报告数为 0，随后收到含 A 项目事实的 verdict 和 source ID；切回 A 后仍有 5 条原记忆、报告数为 0。

runner 在生成前读取设置与输入，等待模型后保存时重新调用当前 `getDb()`。UI 的异步生成回调没有加入账户切换的 pending-write/runtime cleanup 栅栏。[UI 入口](../../components/radar/radar-panel.tsx#L96) · [生成与保存](../../lib/radar/radar-runner.ts#L68) · [当前数据库保存](../../lib/db/radar-reports.ts#L11)

应在开始时固定账户与持久化作用域，在生成和落库之间检查作用域仍有效，并使切换能够取消或等待这一操作。验收需覆盖切换、锁定、退出登录、模型迟到和回到原账户。

本轮使用真实加密数据库和 Browser Vault，IndexedDB 为 fake-indexeddb，模型为确定性替身。通过生产数据库切换函数复现，完整密码/UI 切换待实机验收。[独立审查与证据](../../.cache/personal-assistant-followup-memory/findings.md)

### F12 · P1 · 记忆删除可落入新选择的 runtime target

在本地 target A 发起删除，等待向量清理期间切到 target B。若 B 有同一 memory ID，完成后 B 的记录被删且写入删除审计，调用返回 `ok:true`；A 原记录仍在。

普通记忆控制台通过 `runMemoryCommand` 进入本地 manage，读取原记录后等待向量 I/O，再以当前数据库执行 canonical delete。默认 commit 直接调用回调，未固定原数据库或验证切换。[路由](../../lib/memory/control-plane/routed-manage.ts#L106) · [读取与删除](../../lib/memory/control-plane/manage.ts#L319) · [向量等待后的提交](../../lib/memory/control-plane/manage.ts#L390) · [canonical delete](../../lib/db/memories.ts#L778)

应把原账户/target 的写入身份贯穿向量和 canonical 操作。已有同步、导入或复制数据可能保留同 ID，这是误删新库记录的条件；新库无该 ID 时也可能返回成功而原库未删。

本轮实测为同账户两个加密 target，向量 adapter 使用 deferred 替身。完整 target 菜单操作和跨账号误删待验。[探针](../../.cache/personal-assistant-followup-memory/probe.test.ts)

### F13 · P1 · 被授权机制暂存的草稿批准后没有可发送任务

真实 `holdOutboundForAuthorization` 将原 job 置为 `deadlettered` 并创建待批草稿，预览保留原 idempotency key。批准入口按这个 key 查到原终态 job，跳过 enqueue，随后把草稿标成 approved。

本地观察为 `draft=approved`、`job=deadlettered`、`enqueueCalls=0`。同一结构也用于发送身份需要重新授权后生成的草稿。[原 job 与草稿原子暂存](../../lib/db/outbound-jobs.ts#L434) · [runner 生成预览](../../lib/connectors/outbound-runner.ts#L946) · [无状态过滤的查找](../../lib/connectors/inbox-writes/local.ts#L129) · [批准分支](../../lib/connectors/inbox-writes/local.ts#L340)

应区分“已成功接纳的批准重放”与“导致这份草稿的旧失败 job”，为批准创建可追踪的新 attempt，并原子绑定草稿决定和交付。验收包含授权暂存、身份重新连接、编辑后批准、重复批准及原 job 保留/清理。

真实 DB、hold 和批准入口已复现。gateway 使用既有测试替身，此次因分支跳过而调用数为 0。[结果](../../.cache/personal-assistant-followup.Y7c0X6/draft-probes.log)

### F14 · P1 · 草稿状态转换竞争会覆盖用户决定

同一状态机存在两个已复现交错。

- 审批读取 pending 后等待 enqueue，另一个控制端先完成 reject；审批继续后最终为 `approved`，并产生 1 个 outbound job。
- 过期清理读取待过期列表后，另一操作先提交 approve；清理继续使用旧快照 bulkPut，最终把 approved 改为 `expired`。

原因是批准/拒绝分离读取后无条件更新，过期清理也没有在提交时重读状态。[批准/拒绝](../../lib/connectors/inbox-writes/local.ts#L340) · [无条件转换](../../lib/db/connector-drafts.ts#L99) · [过期清理](../../lib/db/connector-drafts.ts#L120)

应以事务或 revision/CAS 定义决定的唯一获胜方，并使 job 接纳与状态变更共同提交。对带 `expiresAt` 的记录，清理不能覆盖后来决定。跨设备两次不同决定需返回冲突与最新状态。

两种交错均以真实 IndexedDB 状态操作复现，enqueue 和 bulkPut 前的等待用于控制异步窗口。[结果](../../.cache/personal-assistant-followup.Y7c0X6/draft-probes.log)

### F15 · P1 · 任务完成统计覆盖暂停状态，并丢失并发计数

两个公开 `runTaskNow` 都完成，但数据库只保存 `runCount=1, successCount=1`。另一探针在统计读取后执行公开 `pauseTask`，先确认数据库为 paused，完成回写后却变回 active。

`updateTaskStats` 读取整行，在内存增量，再写回合并后的旧任务行。后续 next-run 更新看到 active，可重新安排任务。[统计读写](../../lib/scheduler/task-scheduler.ts#L3480) · [完整行写回](../../lib/scheduler/task-scheduler.ts#L3517) · [DB 更新](../../lib/scheduler/scheduler-db.ts#L130) · [再次调度](../../lib/scheduler/task-scheduler.ts#L3560)

应事务化统计增量，只更新此操作拥有的字段，保持用户最新 status/config/trigger。验收包括暂停/禁用/编辑与任务完成交错，及并发成功/失败统计、maxRuns 和连续失败规则。

真实 scheduler、SchedulerDatabase 和公开控制接口已复现，原生 timer 再次触发待验。[独立探针](../../.cache/personal-assistant-followup-scheduler/scheduler-hunt-20261117-a/findings.md)

### F16 · P1 · 一次性任务已安排的 retry 在重启后失去调度

一次性任务在线执行失败并持久化 `retry-scheduled` 与 `retryScheduledAt`，重试定时器到期前停止并重建 scheduler。重启后 task 仍 active，failed execution 仍承诺 retry-scheduled，但没有 nextRunAt，新 driver 的 `arm` 次数为 0，running/scheduled count 均为 0。

claim 已消费一次性 slot，重试主要依赖内存 timeout。启动恢复处理 running/pending，未恢复这条 failed retry intent，原 once 时间又已过去。[claim](../../lib/scheduler/scheduler-db.ts#L209) · [重试 timer](../../lib/scheduler/task-scheduler.ts#L3168) · [停止清理](../../lib/scheduler/task-scheduler.ts#L1431) · [启动调度](../../lib/scheduler/task-scheduler.ts#L953) · [过去的一次性时间](../../lib/scheduler/task-scheduler.ts#L3634)

应持久化并恢复剩余重试意图，或明确结算为终态并通知用户。验收需从“已提交 retry intent、timer 未执行”的持久状态启动，并核对次数、预算及重复副作用。

本轮使用同进程中新 scheduler 实例模拟重启，真实 DB 和 driver arm 记录已验证，完整应用 crash/restart 待验。[结果](../../.cache/personal-assistant-followup-scheduler/scheduler-hunt-20261117-a/probe-output.log)

### F17 · P1 · 取消 im-push 后仍会提交新外发任务

executor 仅初始检查 signal，随后等待目标/配置读取，最后 enqueue 的 options 没有传 signal。在目标读取期间 abort 后再释放，实际观察为 `aborted=true, enqueues=1, result.success=true`。[executor](../../lib/connectors/scheduler/im-push-executor.ts#L112) · [外发接纳](../../lib/connectors/scheduler/im-push-executor.ts#L177)

应在异步准备后重查取消，并把同一 signal 传给已有取消支持的 delivery gateway。验收分别在目标读取、审批、持久接纳和 wire 发送前取消。

真实 executor 已运行，enqueue 使用替身，本轮证明到提交调用边界。[结果](../../.cache/personal-assistant-followup-scheduler/scheduler-hunt-20261117-a/probe-output.log)

### F18 · P1 · enqueue 后审计失败可触发另一投递身份的重试

im-push 已 enqueue，随后 `notify.im_pushed` 审计写入失败，整个 executor 返回 failed。默认投递 key 包含 execution ID，scheduler retry 会生成新 ID。探针再次按新 retry ID 执行，得到两个不同 key，首次 failed、第二次成功。[key 与 enqueue](../../lib/connectors/scheduler/im-push-executor.ts#L174) · [enqueue 后审计](../../lib/connectors/scheduler/im-push-executor.ts#L218) · [统一失败返回](../../lib/connectors/scheduler/im-push-executor.ts#L242) · [retry 生成新运行](../../lib/scheduler/task-scheduler.ts#L3193)

外发队列按 key 去重，两次不同身份可各自发送。应保留一次逻辑 occurrence/attempt chain 的投递身份，并把副作用已接纳与后续诊断写入失败分别结算。周期任务下一 occurrence 仍需新的投递身份。

本轮真实 executor 和故障注入已验证，retry ID 变化有调度器源码支持。完整 timer → retry → 平台发送链待验。[结果](../../.cache/personal-assistant-followup-scheduler/scheduler-hunt-20261117-a/findings.md)

### F19 · P1 · 周期任务后续结果不再广播到配对端

recurring task 使用固定通知 dedupeKey 合并中心记录。headless runtime 的已发布缓存按 record ID 去重，后续 occurrence 更新同一记录后命中缓存，广播被跳过。

两次内容为 Monday/Tuesday 的通知返回相同 ID，数据库已是 `count=2, body=Tuesday` 且标记 toast delivered，transport 只有 1 次广播、内容仍为 Monday。[周期 dedupe](../../lib/scheduler/notification-integration.ts#L63) · [合并记录](../../lib/notifications/notify.ts#L134) · [广播缓存](../../lib/notifications/runtime.ts#L150)

应按一次 notify fan-out 或记录版本去重，使同一记录的新发生仍能推到在线 companion。验收包括新 occurrence、归档前后、读取后再发生和 runtime 重启。

真实 notification core/runtime 已运行，DB/transport 沿用现有 fixture 的替身，真实手机与 relay 待验。[结果](../../.cache/personal-assistant-followup-scheduler/scheduler-hunt-20261117-a/probe-output.log)

### F20 · P1 · outbound runner 结束后仍可开始发送

signal 只约束 runner 主循环，已 detached 的 conversation lane 没有共同停止或等待。一个探针在插件处理等待时 abort，runner Promise 已返回后再释放，随后发生 1 次 send，job 最终 sent。另一个探针在平台 semaphore 接纳点 abort 并移除注册 adapter，已经捕获的 adapter 引用仍开始 send。[lane 派发](../../lib/connectors/outbound-runner.ts#L2139) · [最终检查](../../lib/connectors/outbound-runner.ts#L1609) · [平台发送](../../lib/connectors/outbound-runner.ts#L1694) · [退出清理](../../lib/connectors/outbound-runner.ts#L2212)

bootstrap 用 void 启动 runner，teardown abort 后移除 adapter 和释放运行归属，对该 runner 的 lane 没有 join。[启动](../../lib/connectors/bootstrap/install-connector-runtime.ts#L815) · [teardown](../../lib/connectors/bootstrap/install-connector-runtime.ts#L492)

应把 signal/ownership 检查传到最终提交点，使停止完成有可核验的含义，并等待或隔离在途 lane。验收需区分已经发到平台的请求与停止后才开始的新请求。

真实 runner、个人内容最后检查和队列已运行，最终平台为 fake adapter。[结果](../../.cache/personal-assistant-followup.Y7c0X6/outbound-probes-final.log)

### F21 · P2 · stale sending 恢复存在可被另一 runner 重试的中间状态

恢复先把 sending 改为 failed，返回后 runner 再按平台能力改为 delivery_unknown。两个 runner 交错时，第二个可在这个窗口把 failed 当成正常待发任务。

确定性双实例探针观察到一次新 send。第二个已送达后，第一个继续恢复又把最终状态写为 `delivery_unknown`，错误为 `stale_sending_delivery_unknown`。[中间 failed 写入](../../lib/db/outbound-jobs.ts#L734) · [随后 unknown 写入](../../lib/connectors/outbound-runner.ts#L2050) · [unknown 更新](../../lib/db/outbound-jobs.ts#L1099)

应在同一持久化决策中根据平台语义恢复到正确状态，并限制迟到恢复覆盖较新终态。双实例重叠是本项条件，常规 boot 的 Web Lock/运行租约提供上层互斥。本轮直接复现两个 runner 的共享 DB 交错，生产热重启/租约交接是否造成该窗口需集成验收。

该结果证明恢复期间可新增一次外发；原 sending 的真实远端结果在探针中保持未知。[结果](../../.cache/personal-assistant-followup.Y7c0X6/outbound-probes-final.log)

### F22 · P2 · Radar 取消后继续生成并写入报告

executor 将 AbortSignal 命名为 `_signal`，调用 runner 时没有传递。模型开始后 abort，再完成响应，executor 返回 success 并保存 1 份报告。外层 scheduler 的 abort race 可以先结束运行，底层 Promise 的副作用仍继续。[executor](../../lib/scheduler/executors/radar-report-executor.ts#L21) · [生成与保存](../../lib/radar/radar-runner.ts#L68) · [外层 abort race](../../lib/scheduler/task-scheduler.ts#L3460)

应贯穿模型请求、账户作用域和最终保存检查，并在取消/超时后准确结算。此路径还会延长 F11 的跨账户窗口。

模型使用 deferred 替身，实际 provider 是否及时停止计费尚未测试。已确认取消后的本地保存。[探针](../../.cache/personal-assistant-followup-memory/probe-results.log)

### F23 · P2 · 清理可删除刚接受并创建 Goal 的旧报告

旧版报告没有 suggestions 字段，UI 会合成可接受建议。保留清理先选到旧报告，随后接受建议原子创建 Goal，再完成旧快照的 bulkDelete，报告被删除但 Goal 仍在。[旧版建议兼容](../../lib/radar/suggestions.ts#L7) · [接受事务](../../lib/radar/suggestions.ts#L29) · [保留清理](../../lib/db/radar-reports.ts#L42)

这会丢失已经接受的决定、证据和任务历史入口。应在同一事务内按当前状态挑选并删除，或在清理前校验决定版本。验收覆盖旧格式报告及接受/清理的所有顺序。

本轮真实 DB、建议事务、任务序列化和删除已复现，task 注册使用替身。新格式含 pending 建议的报告已有保护，未把这项扩大到所有报告。[结果](../../.cache/personal-assistant-followup-memory/probe-results.log)

### 三项边界观察

以下机制均已本地观察，具体产品约定会影响是否需要改变。

- 删除生成中的全部 memory 来源后，迟到的派生报告仍可保存，建议仍可接受为 Goal。UI 会显示来源不可用，Goal 指令要求执行前复核当前来源。需要明确“忘记来源”是否还撤销生成中的派生结果或既有承诺。
- Radar corpus 会纳入正常 recall 排除的 expiresAt 过期、quarantined、conflict、未验证 procedural 和 staleness expired 行。5/5 测试记录进入 collect。Radar 的 owner 活动分析是否采用相同的 recall 可采纳规则，需要形成明确契约。本轮未据此证明跨 principal 泄漏。
- scheduled Radar 与手动 Run now 可重叠并各自保存报告。手动 force 会跳过间隔限制，需要明确是否复用在途结果或允许独立刷新。同 scheduler 的 slot claim/allowConcurrent 另有机制。

这些观察的完整输入、断言和限制保存在[独立审查](../../.cache/personal-assistant-followup-memory/findings.md)。

### 本轮验证与取舍

现有 **16 suites / 525 tests 全通过**，由 root 的 5 suites / 288、Scheduler 的 3 suites / 63、Memory/Radar 的 8 suites / 174 组成。该数字是本轮运行量，与首轮 736 项存在重叠。

最终探针共 **19 项**。其中 12 个“不应发生”行为断言失败，7 个观察性反例断言通过；按语义归纳为 13 项缺陷和 3 项边界观察。早期 outbound 恢复探针的 fault hook 未挂到 Jest mock，曾 timeout。修正测试 hook 后，两条恢复/停止断言及新增最终 wire 取消断言均以行为差异失败，结论采用 final 日志。

- [草稿 3 项探针与重放](../../.cache/personal-assistant-followup.Y7c0X6/reproduce-drafts.cjs) · [日志](../../.cache/personal-assistant-followup.Y7c0X6/draft-probes.log)
- [outbound 最终 3 项探针与重放](../../.cache/personal-assistant-followup.Y7c0X6/reproduce-outbound-final.cjs) · [最终日志](../../.cache/personal-assistant-followup.Y7c0X6/outbound-probes-final.log)
- [Scheduler 6 项探针与重放](../../.cache/personal-assistant-followup-scheduler/scheduler-hunt-20261117-a/run-probes.mjs) · [日志](../../.cache/personal-assistant-followup-scheduler/scheduler-hunt-20261117-a/probe-output.log)
- [Memory/Radar 7 项探针与重放](../../.cache/personal-assistant-followup-memory/run-probes.mjs) · [日志](../../.cache/personal-assistant-followup-memory/probe-results.log)
- [root 基线](../../.cache/personal-assistant-followup.Y7c0X6/baseline-root.log) · [Scheduler 基线](../../.cache/personal-assistant-followup-scheduler/scheduler-hunt-20261117-a/existing-suites.log) · [Memory 基线](../../.cache/personal-assistant-followup-memory/baseline-tests.log)

本轮按 evidence-driven-dev 的 fresh failure hunt，安排了独立的 Scheduler 与 Memory/Radar 只读审查。真实 IM、模型、Tauri/手机、双 Host 和 UI 仍有 V6 的实机验收义务。标准 pnpm 启动在测试前再次遇到既有 agent-config-types Node 导出阻塞，定向测试使用同一仓库 Jest wrapper。探针测试已清理，产品源码修改数为 0。

优先处理 F11/F12 的数据作用域，再处理 F13/F14/F15/F20 的用户控制与接纳一致性，随后处理 F16–F19 的持续交付。F21–F23 与对应恢复、取消和保留生命周期一起验证。

## 业内实践对照

以下为 2026-11-17 阅读的官方机制。具体可用性受账号、地区和 rollout 影响。

| 参考                    | 官方实践                                                                                 | Cognia 可吸收的做法                                                                                                                                                                                                                                      |
| ----------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenAI dots             | 持续承担目标，结合记忆和连接应用，查看活动并改变方向，主动研究后的动作继续遵守行动规则。 | 把责任、检查点、进度和用户决策串入持续对话，落实 F1/F2 的控制边界。[入门](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot) · [控制](https://help.openai.com/en/articles/20001529-dots-privacy-security-and-safety-faqs)       |
| ChatGPT Scheduled Tasks | 按时间、监测和受支持应用事件触发，检查账号、事件、条件、指令和待审批状态。               | 在已有 event trigger 上补齐数据源连接与用户可理解的检查面板。[说明](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt)                                                                                                             |
| Claude Cowork           | 周期任务使用连接工具及插件，形成独立工作会话，云端调度和本地资源访问有各自条件。         | 助理任务直接呈现 Host、输入依赖、产物和历史会话。[调度](https://support.claude.com/en/articles/13854387-schedule-recurring-tasks-in-claude-cowork) · [跨端](https://support.claude.com/en/articles/15520349-use-claude-cowork-on-web-desktop-and-mobile) |
| OpenClaw                | 持久调度和恢复关联精确运行身份，区分执行与投递，会话可隔离并显式连接同一人的身份。       | 验收投递结果、不确定副作用、重试去重及身份映射。[恢复](https://docs.openclaw.ai/automation/cron-jobs/how-it-works) · [会话](https://docs.openclaw.ai/concepts/session)                                                                                   |
| Gemini Tasks            | 按动作管理许可，支持单次、会话内或保存授权，并在连接应用中管理。                         | 展示当前授权的对象、期限与有效范围，检验拒绝后的全部入口。[授权](https://support.google.com/gemini/answer/18766567?hl=en)                                                                                                                                |
| Meta Muse               | 个人 Agent、专用云计算机、跨应用处理任务及长期目标，由用户控制访问权限。                 | 初始化时连接身份、数据源、运行端和首个可验收任务。[介绍](https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/)                                                                                                                          |

## 建议顺序与验收旅程

第一轮处理 F1–F4，明确模式切换、授权和确认对象。F2 缺省迁移需评估兼容影响。

第二轮选一个数据生态贯通 F6、F7、F9，以 F10 的既有聚合能力承接入口。首批场景为每日简报、会议准备和会后承诺跟踪。

第三轮扩展 F5、F8，完善长任务后台执行、跨渠道续办和持续责任管理。

| 用户旅程     | 验收结果                                                       |
| ------------ | -------------------------------------------------------------- |
| 早间简报     | 读取当前日程、待办和授权消息源，附时效/来源，按用户设置投递。  |
| 临时改会     | 识别冲突，展示修改对象，取得所需授权后写入并读回。             |
| 会后跟进     | 承诺关联责任人、截止时间和来源，跟踪完成/延期并按规则提醒。    |
| 长任务       | 返回跟踪身份，后台推进，可纠正/暂停/恢复，产物版本和验收关联。 |
| 手机续办     | 身份经验证，选择准确运行，审批/取消可读回，避免重复执行。      |
| 活动任务撤权 | 活动、排队、恢复、steer、工具及投递应用当前收紧后的权限。      |

试点记录首次配置成功率、首个有效任务用时、最终验收成功率、催办次数、建议接受率、重复执行/投递、审批等待、无授权动作和每个已验收任务成本。数值目标由真实用户试点确定。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                     |
| ------------ | ------ | --------------------------------------------------------------- |
| scale        | high   | 涉及 IM、任务、记忆、身份、Host、审批和产物，可按旅程独立立项。 |
| technical    | medium | 复用既有模块，未知集中于活动运行撤权和跨端集成。                |
| coupling     | high   | 入站、运行、外发和任务归属共同遵守权限契约。                    |
| requirement  | medium | assistant 预设与持续助理分属两层，用户画像待确认。              |
| verification | high   | 本地验证决策，真实消费、投递、睡眠和跨设备需实机。              |
| risk         | high   | 个人数据、凭据、外发和不确定副作用。                            |

## Risks

| ID  | Risk (impact)                                                                                          | Severity | Source                            | Claim                                                    | Refuted by                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------ | -------- | --------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| R1  | 模式收紧后继续消费输入或自动回复。                                                                     | high     | ADR-0252 与 live-steer 路径       | 当前模式约束新输入。                                     | Silent/Draft 输入进入旧自动运行。                                                              |
| R2  | 用户误认为收件人授权已强制执行。                                                                       | high     | ADR-0239、policy                  | 有效授权状态可确认。                                     | shadow 规划 draft/deny 后仍允许投递。                                                          |
| R3  | 名称导致对暂停或批准对象的误判。                                                                       | medium   | UI、运行分支                      | 用户能预见切换与确认的作用。                             | 同一标签的对象/范围随目标改变。                                                                |
| R4  | 把源码和本地测试视作全平台可用性。                                                                     | high     | 风险目录、Host 契约               | 持续助理完成跨端真实旅程。                               | 实机发生丢失、失控或重复副作用。                                                               |
| R5  | 历史分析或宣传导致错误补全方向。                                                                       | medium   | 当前工作区、官方说明              | 建议考虑当前已有能力。                                   | 当前调用链已经完整验收建议中的旅程。                                                           |
| R6  | 草稿审批、拒绝和过期竞争造成丢失交付或违背用户拒绝。                                                   | high     | Draft 状态机、ADR-0131            | 用户决定对应一致的草稿和投递状态。                       | 已批准无可发送 job，或拒绝被覆盖。                                                             |
| R7  | 取消、重启及并发投递造成重复外发或错误终态。                                                           | high     | 故障注入目录、outbound runner     | 中止和恢复保留可核验的交付结果。                         | 取消后发出新请求，或不确定副作用被自动重复。                                                   |
| R8  | 异步生成和账户/来源变化造成数据错归属或失效上下文被使用。                                              | high     | 账户隔离、记忆治理                | 输出保存到原账户且使用可采纳来源。                       | A 账户内容进入 B，或失效来源进入生成。                                                         |
| R9  | 个人数据源 MCP/Lark 写工具因命名漂移绕过外发与个人披露门禁，或向导配置与真实上游不兼容导致开箱即失败。 | high     | ADR-0239、ADR-0243、上游 MCP 契约 | 向导配置的读写工具在 enforce 下受控且可真实连通。        | Outlook/Google Calendar/Lark 写工具 `planOutboundToolCall === null`，或 env/参数与上游不匹配。 |
| R10 | 主动简报与统一待办在真实日常节奏（每日定时、少记忆新用户、薄客户端/移动端）下静默跳过或跨端操作失败。  | high     | Radar 调度链、移动端 Needs Me     | 每日简报按时生成、少记忆仍有紧急义务提醒、配对端可处置。 | Daily 第 2 天静默 skipped、4 项紧急义务被跳过、薄客户端点接受/审批失败。                       |
| R11 | 切账户后统一责任视图继续渲染旧账户的敏感待办条目。                                                     | high     | 账户隔离、Dexie liveQuery 边界    | 切换本地账户立即切到目标账户数据。                       | `activateAccountDatabase` 后 `usePersonalResponsibilities` 仍返回旧账户记录。                  |

## Verification obligations

| ID  | Risk                     | Method                                                                                                                                                                                                             | Independence   | Evidence                                                                                                                                                                                                                                                                                                                                                                                                          | Coverage                                                                           | Status  |
| --- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------- |
| V1  | R1, R3, R5               | 预设、路由、runtime、principal、控制、Radar、Attention 现有套件                                                                                                                                                    | tool           | 仓库 Jest 入口，10 suites / 440 tests 全通过。命令见下方。                                                                                                                                                                                                                                                                                                                                                        | macOS Node 26.12.1，本地 fixture/IndexedDB。                                       | passed  |
| V2  | R1                       | 切换 Silent/Draft 后发送 steer follow-up                                                                                                                                                                           | tool           | 两个“不得注入”回归断言均失败，出现 inbound_live_steered。[日志](../../.cache/personal-assistant-audit.3SaU1l/steer.log)                                                                                                                                                                                                                                                                                           | 真实 Bus/coordinator，终端 steer 替身。                                            | failed  |
| V3  | R3                       | Silent 的 fan-out 和欢迎卡探针                                                                                                                                                                                     | tool           | 1 个观察性用例通过，manual-store、Workflow/Bot 调用及 welcome audit。[日志](../../.cache/personal-assistant-audit.3SaU1l/fanout.log)                                                                                                                                                                                                                                                                              | 本地数据库、入队及审计。                                                           | passed  |
| V4  | R1, R2, R4, R5           | 队列、恢复、steer、授权、调度、Radar、会话、Delegation、交付套件                                                                                                                                                   | tool           | 12 suites / 296 tests 全通过。[日志](../../.cache/personal-assistant-audit.3SaU1l/baseline-extra.log)                                                                                                                                                                                                                                                                                                             | 机制级回归，各套件原有 fixture。                                                   | passed  |
| V5  | R5                       | 阅读当前官方文档并对照源码                                                                                                                                                                                         | self           | 行业矩阵与 Sources，查阅日期 2026-11-17。                                                                                                                                                                                                                                                                                                                                                                         | 公开机制，账号可用性各异。                                                         | passed  |
| V6  | R1, R2, R4               | 六条实机旅程和故障演练                                                                                                                                                                                             | real-env       | 本轮待执行。                                                                                                                                                                                                                                                                                                                                                                                                      | 真实 IM、模型、Host、手机、睡眠/重启及服务读回。                                   | planned |
| V7  | R4                       | 补充通过 pnpm test 启动两个定向套件                                                                                                                                                                                | tool           | pnpm 在执行测试前自动准备依赖，postinstall 的 build-sidecar-linked-packages 报两个 agent-config-types 子路径仍解析到 TS，退出 1。[日志](../../.cache/personal-assistant-audit.3SaU1l/pnpm-entry.log)                                                                                                                                                                                                              | 测试尚未启动，736 项通过结果来自直接调用仓库 wrapper。                             | blocked |
| V8  | R6                       | 授权拦截后批准、拒绝/审批并发和过期竞争探针                                                                                                                                                                        | tool           | 3 项行为断言均因实际不变量被破坏而失败。[日志](../../.cache/personal-assistant-followup.Y7c0X6/draft-probes.log)                                                                                                                                                                                                                                                                                                  | 真实 DB/hold/Inbox write，gateway 沿用测试替身。                                   | failed  |
| V9  | R7                       | outbound runner 取消及恢复边界探针                                                                                                                                                                                 | tool           | 最终 3 项行为断言均因停止后发送或恢复交错而失败。[日志](../../.cache/personal-assistant-followup.Y7c0X6/outbound-probes-final.log)                                                                                                                                                                                                                                                                                | 真实 runner；fake adapter；双实例恢复有前置条件。                                  | failed  |
| V10 | R7, R4                   | Scheduler 与通知独立故障路径审查                                                                                                                                                                                   | fresh-reviewer | 3 suites / 6 个行为断言失败，确认 5 根因。[审查](../../.cache/personal-assistant-followup-scheduler/scheduler-hunt-20261117-a/findings.md)                                                                                                                                                                                                                                                                        | 真实 scheduler/DB，IM enqueue 和 transport 使用替身。                              | failed  |
| V11 | R8                       | Radar/Memory 账户、来源和并发独立审查                                                                                                                                                                              | fresh-reviewer | 7 个观察性反例断言通过，确认 4 缺陷、3 契约边界观察。[审查](../../.cache/personal-assistant-followup-memory/findings.md)                                                                                                                                                                                                                                                                                          | 真实加密 DB/Browser Vault，模型/向量使用替身。观察性用例通过表示缺陷复现。         | failed  |
| V12 | R4, R5                   | 本轮相关现有套件回归                                                                                                                                                                                               | tool           | 16 suites / 525 tests 全通过，三组基线日志见追加研究。                                                                                                                                                                                                                                                                                                                                                            | macOS Node 26.12.1，Jest wrapper，机制层。                                         | passed  |
| V13 | R4, R5                   | 重跑 F1–F23 及 Radar 相关回归                                                                                                                                                                                      | tool           | 44 个套件中 43 通过，1,430 个通过、1 个旧 shadow 断言失败；显式 shadow 的临时对照用例通过。                                                                                                                                                                                                                                                                                                                       | 2026-11-23，本地 dev 工作区，标准 pnpm test。                                      | failed  |
| V14 | R2, R6, R8               | 复查遗留队列授权、拒绝与外发、数据源、续办及删除来源                                                                                                                                                               | tool           | 5 个行为观察探针均重现缺口，详见 2026-11-23 复查。                                                                                                                                                                                                                                                                                                                                                                | 本地 IndexedDB、模型结果与平台回执替身。                                           | failed  |
| V15 | R4, R5, R6               | 重跑上一轮 44 套件，另测 Inbox 远程写入、会话覆盖、Workflow 投递和新版记忆检索                                                                                                                                     | tool           | 51/51 套件、1,607/1,607 个用例通过，包含 F14 同事务回归和修正后的 shadow 夹具。[日志](../../.cache/personal-assistant-recheck-20261126.53S7x0/regressions-db9130906d.log)                                                                                                                                                                                                                                         | 2026-11-26，本地 dev `db9130906d` 工作区，标准 pnpm test。                         | passed  |
| V16 | R2, R4, R8               | 重跑仍相关的遗留队列授权、数据源自检、续办和来源删除观察探针                                                                                                                                                       | tool           | 4 个观察性断言通过，各自复现 F2、F7、F8 和 B1 当前缺口。[日志](../../.cache/personal-assistant-recheck-20261126.53S7x0/observations-db9130906d.log)                                                                                                                                                                                                                                                               | 本地 IndexedDB、合成数据、测试适配器及依赖替身。                                   | failed  |
| V17 | R4, R5, R6               | 重跑上轮 51 套件及修复新增的 7 套件                                                                                                                                                                                | tool           | 58 套件、1,738 个断言通过，Jest 打印汇总后未自行退出，终止本次 Jest 进程。[日志](../../.cache/personal-assistant-recheck-20261130.C7WsYm/regressions.log)                                                                                                                                                                                                                                                         | 本地 dev `e59fe49e12` 工作区。                                                     | failed  |
| V18 | R3, R4, R5               | 复核续办快照、审批卡投递失败、探测与采集一致性及健康记录时效                                                                                                                                                       | tool           | 4 个观察性用例复现当前缺口。[日志](../../.cache/personal-assistant-recheck-20261130.C7WsYm/observations-final.log)                                                                                                                                                                                                                                                                                                | 本地 IndexedDB、固定时钟和模拟工具/投递，无外部调用。                              | failed  |
| V19 | R2, R4, R5, R8           | 重跑 22 个个人助理核心回归套件（personal-sources / continuity / dispatch / readiness / health / needs-me / outbound / radar）                                                                                      | tool           | 22/22 套件、477/477 用例通过并正常退出 0。[日志1](../../.cache/personal-assistant-audit-20261209/baseline-17-suites.log) · [日志2](../../.cache/personal-assistant-audit-20261209/baseline-extra-6-suites.log)                                                                                                                                                                                                    | 2026-12-09，HEAD `2ae5f097e2` + 并发工作区，标准 pnpm test（未重跑全量 58 套件）。 | passed  |
| V20 | R3, R4, R9, R10, R11     | 8 项独立行为探针（P1 外发绕过、P2a/P2b Radar 静默跳过、P3 工具名失配、P4 旧心跳、P5 F8 复核、P6 切账户滞留、P7 薄客户端接受失败）                                                                                  | tool           | 8/8 观察性探针通过（P5 确认 F8 本地闭环；P1/P2a/P2b/P3/P4/P6/P7 复现 2 项残留 + 5 项新增实证缺陷）。[脚本](../../.cache/personal-assistant-audit-20261209/run-probes.mjs) · [日志](../../.cache/personal-assistant-audit-20261209/probes.log)                                                                                                                                                                     | 本地真实生产模块、fake-indexeddb、AccountContentCipher；无真实外部 OAuth/IM/真机。 | failed  |
| V21 | R2, R3, R4, R9, R10, R11 | 修复后全量个人助理回归、sidecar parity 与静态门禁（31 Jest 套件 + sidecar Node 测试 + tsc + sidecar tsc + eslint + prettier + i18n + colocated-tests）                                                             | tool           | 31/31 套件（689/689 用例）与 sidecar 19/19 用例全通过；主仓与 sidecar `tsc --noEmit` 0 错误；eslint 0 warning；i18n 构建/校验/key parity 0 漂移；colocated-tests 0 新增缺口。[日志](../../.cache/personal-assistant-audit-20261209/post-fix-31-suites.log)                                                                                                                                                        | 本地 macOS Node/jsdom/fake-indexeddb，无真实外部 OAuth/IM/真机。                   | passed  |
| V22 | R9, R10, R11             | 修复后独立行为验证探针（V-F24 外发拦截与宿/sidecar 一致、V-F6/F7 缓存工具名命中、V-F9 12h 旧心跳降级、V-F28 切账户清旧数据）                                                                                       | tool           | 4/4 修复后行为断言全通过。[脚本](../../.cache/personal-assistant-audit-20261209/verify-fixes.mjs) · [日志](../../.cache/personal-assistant-audit-20261209/verify-fixes.log)                                                                                                                                                                                                                                       | 本地真实生产模块、fake-indexeddb、AccountContentCipher；无真实外部 OAuth/IM/真机。 | passed  |
| V23 | R2, R3, R4, R9, R10, R11 | 两轮对抗性审查与 6 波次修复后全量回归与多语言门禁（38 Jest 套件 + sidecar 52 用例 + Rust cognia-sidecar 161 用例 + 主仓/sidecar tsc + eslint + prettier + i18n + colocated-tests + module/static-export 抽核）     | tool           | 38/38 Jest 套件（814/814 用例）、sidecar 52/52 用例、Rust `cargo test -p cognia-sidecar` 161/161 用例全通过；主仓与 sidecar `tsc --noEmit` 0 错误；eslint 0 warning；prettier 全部通过；i18n 构建/校验/排序/key parity 0 漂移；colocated-tests 0 新增缺口；check-modules 与 lint:static-export 在本次改动文件内 0 新增违规。[日志](../../.cache/personal-assistant-audit-20261209/post-adversarial-38-suites.log) | 本地 macOS Node/jsdom/fake-indexeddb/Rust 单测，无真实外部 OAuth/IM/真机。         | passed  |
| V24 | R9, R10, R11             | 修复后对抗行为探针（V-A1 服务器作用域隔离与宿/sidecar 一致、V-A2 收件人欺骗/走私 fail-closed、V-B1 路径防 JSON/密钥/PII、V-B3 故障与停机优先级、V-A5/A6 切号清中断与审批类型门槛、V-B4 远端外发收件人保留）        | tool           | 6/6 修复后行为断言全通过。[脚本](../../.cache/personal-assistant-audit-20261209/verify-adversarial-fixes.mjs) · [日志](../../.cache/personal-assistant-audit-20261209/verify-adversarial-fixes.log)                                                                                                                                                                                                               | 本地真实生产模块、fake-indexeddb、AccountContentCipher；无真实外部 OAuth/IM/真机。 | passed  |
| V25 | R2, R3, R4, R9, R10, R11 | 2026-12-10 第三轮反向核验 + Wave 7 终极加固回归与门禁（44 Jest 套件含 `@cognia/redact` 性能测试 + sidecar 53 用例 + Rust cognia-sidecar 162 用例 + 主仓/sidecar tsc + eslint + prettier + i18n + colocated-tests） | tool           | 44/44 Jest 套件（987/987 用例）、sidecar 53/53 用例、Rust 162/162 用例、6/6 对抗探针全通过；主仓（排除无关 staged `src-tauri/resources/`）与 sidecar tsc 0 错误；eslint 0 warning；i18n 构建/排序/key parity 0 漂移；colocated-tests 0 新增缺口。[日志](../../.cache/personal-assistant-audit-20261209/post-wave7-44-suites.log)                                                                                  | 本地 macOS Node/jsdom/fake-indexeddb/Rust 单测，无真实外部 OAuth/IM/真机。         | passed  |

### 命令与复现

V1 运行以下仓库命令。

```sh
node scripts/test/jest.mjs --runInBand --runTestsByPath \
  lib/connectors/composition/im-mode-presets.test.ts \
  lib/connectors/effective-config.test.ts \
  lib/connectors/bus.test.ts \
  lib/connectors/runtime.test.ts \
  lib/connectors/bus.principal.test.ts \
  lib/connectors/follow-up-control.test.ts \
  components/inbox/mode-switcher.test.tsx \
  lib/radar/suggestions.test.ts \
  lib/radar/radar-runner.test.ts \
  lib/attention/project.test.ts
```

使用 `pnpm test` 所指向的同一根仓库 wrapper。V4 完整路径位于日志末尾。

补充运行 `pnpm test --runInBand --runTestsByPath lib/connectors/composition/im-mode-presets.test.ts lib/policy/action-review/policy.test.ts` 在依赖准备阶段阻塞。`@cognia/agent-config-types/agent-capability-grant` 和 `@cognia/agent-config-types/agent-composition` 仍解析到源 `.ts`，postinstall 要求编译 JS 的 Node export。该轮测试未启动。此问题与模式审计独立，后续需修复 workspace 包构建与导出。本轮直接执行同一仓库 Jest wrapper 的结果独立记录于 V1/V4。

V2 复用 `bus.turn-queue.test.ts` fixture，注册真实 coordinator，以 deferred promise 保持首轮活动。coordinator 的终端 steer 返回 accepted。更新会话后调用真实 `dispatchInboundFull`，断言审计无 `inbound_live_steered`，两种模式均失败。

V3 复用 `bus.workflow-trigger.test.ts` fixture，设置 observe/human、欢迎卡开启及匹配 Workflow，验证主响应和独立订阅/通知的实际决策。

可重跑 [reproduce.cjs](../../.cache/personal-assistant-audit.3SaU1l/reproduce.cjs)。脚本生成唯一临时测试、只运行探针、保存日志并清理测试文件。缓存清理后上述证据文件可能失效，核心步骤和结果在本节保留。来源摘要见 [source-hashes.txt](../../.cache/personal-assistant-audit.3SaU1l/source-hashes.txt)。

现有测试合计 736 passed。观察性探针另有 1 passed，缺陷探针为 2 failed，复制 fixture 的既有用例因测试名过滤而 skipped。全量 lint/typecheck/build、覆盖率和真实 UI/E2E 的执行次数为 0。

## Decisions

| ID  | Date       | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Action    | Based on                                                           | Reversal trigger                                                                     |
| --- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| D1  | 2026-11-17 | Standard 分析，覆盖预设和持续助理相关模块。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | diagnose  | G1, O1                                                             | 用户限定另一对象或范围。                                                             |
| D2  | 2026-11-17 | 优先记录活动模式收紧及缺省授权。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | diagnose  | O2, O4                                                             | 真实入口有未发现的同步 fence，或部署构件实现不同。                                   |
| D3  | 2026-11-17 | 复用现有记忆、调度、恢复和交付，围绕用户旅程连接。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | diagnose  | O1, O5, O6, O7, O8                                                 | 对应旅程已真实验收，或用户画像改变。                                                 |
| D4  | 2026-11-17 | 继续检查草稿、投递、调度和记忆，增加独立故障路径审查。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | diagnose  | G2                                                                 | 候选问题被反证，或上层保证该不变量。                                                 |
| D5  | 2026-11-17 | 把 13 项实证缺陷列入 F11–F23，3 项契约观察继续保留为观察。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | diagnose  | O10, O11, O12, O13, O14, O15, O16, O17                             | 反证表明正常调用层已阻止对应交错，或拥有者补充当前契约。                             |
| D6  | 2026-11-22 | 完成 F1–F23 与 B1–B3 全量代码落地及本地回归验证：F2 采用无人值守/跨会话默认 enforce（同会话直接回复不误拦）并提供一键全量升级；F4 区分三类执行目标审批对象并限制仅 operator 批准；B1/B2/B3 落地来源删除重洗、治理过滤对齐及同账户单飞+强制重算；Phase 2 完成 `/inbox/needs-me`（F10）、宿主本人验证绑定码与私聊跨渠道 `/sessions all` + `/resume`（F8）、个人数据源配置与探测向导（F7）。                                                                                                                                                                                                                                                                                                                                                                       | implement | G1, G2, O1, O2, O4, O5, O6, O10, O11, O12, O13, O14, O15, O16, O17 | 实机演练（V6）发现外部平台或 OS 休眠唤醒差异时补充适配。                             |
| D7  | 2026-11-23 | 重开 F2、F5–F9、F14、B1 的完整关闭判断，具体边界见当日复查。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | diagnose  | G2                                                                 | 相应调用链补齐且行为回归、已有测试夹具复查通过。                                     |
| D8  | 2026-11-26 | F14 的本地新入队竞态和 X11 的夹具失败关闭。继续保留 F2、F5–F9、B1 与 V6 实机验收。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | diagnose  | G2                                                                 | 生产入口绕开草稿事务，或剩余缺口取得对应验证结果。                                   |
| D9  | 2026-11-30 | 保留 F2、B1、F5 的本地通过结论，重新打开 F6/F7、F8、F9 的完整关闭判断。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | diagnose  | G2                                                                 | 编号失效、迁移失败、工具名和过期心跳均有正确行为回归。                               |
| D10 | 2026-12-09 | 本轮保持只读审计（零产品源码改动）：确认 F8 本地闭环，维持 F6/F7 与 F9 打开，新增 5 项实证缺陷（F24–F28）与 7 项对照 2026 年末行业实践的战略能力缺口（F29–F35），待用户确认修复顺序与产品取舍后再立项实施。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | diagnose  | G1, G2, O18, O19, O20, O21, O22                                    | 外发治理/上游预设/Radar 跳过/薄客户端/切账户修复并补齐回归，或用户调整个人助理范围。 |
| D11 | 2026-12-09 | 按用户指令完成全部 7 项实证缺陷（F24、F25、F26、F27、F28 及残留 F6/F7、F9）的代码修复、同目录回归测试、i18n 与静态门禁验证；F27 的 Radar/恢复表远端同步与写 RPC 作为协议扩展项显式保留残余，其余 6 项在本地闭环，V6 实机验收与 F29–F35 战略演进继续保留。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | implement | G1, G2, O18, O19, O20, O21, O22                                    | 实机 V6 发现上游 MCP/OAuth 差异，或用户启动 F29–F35 产品能力演进。                   |
| D12 | 2026-12-09 | 采纳两轮只读 subagent 对抗性审查证据（首轮 4 个独立审查者检出 A1–A6、B1–B8、C1–C4 共 18 项真实缺陷；修复后复审 Parfit 与 Linnaeus 再检出 15 项深层绕过与状态边界问题），按 6 波次完成全部 33 项定点加固与回归闭环；有意保留非目标边界（`plan-tool-call.ts:454` ADR-0243 契约、`db.radarReports` 加密分级迁移、X16 伴侣同步表、X17 F29–F35 战略提案与 V6 实机验收）。                                                                                                                                                                                                                                                                                                                                                                                            | implement | G1, G2, O18, O19, O20, O21, O22                                    | 实机 V6 发现真实 Tauri/OAuth/IM 边界差异，或用户启动 X16/X17 演进。                  |
| D13 | 2026-12-10 | 经 4 名只读复查 subagent（Mendel/Pascal/Carver/Aquinas）与 3 名只读反向证伪 subagent（Hume/Darwin/Popper）交叉核验，剔除被证伪/不可破边界（保留 `delivery.success` 不覆盖 `heartbeat(down/stale)`、`redactText` 字符 1:1 契约、`PHONE_RE` 不误杀 GCP Project ID、RFC-5322 引号邮箱名与 `collect.ts` drop-on-leak 契约），实施 Wave 7 全面闭环（覆盖 Tauri stdio `runPersonalEgressOperation`/外层超时/共享 deadline/stderr 排空/预中止拦截、`mailTarget` 前置 CRLF 与 `calendarId` 递归、`NeedsMeCenter` 本地与远端 `origin` 路由与 `subscribeActiveRemoteTransport` 重连刷新、`@cognia/redact` + `collect.ts` + `credentials.ts` 隐私与凭据增强、热切库隔离、存量 Radar 任务自动升级补跑与 Force regenerate 竞态、以及 `PersonalSourcesTab` 本地化校验错误）。 | implement | G1, G2, O18, O19, O20, O21, O22                                    | 实机 V6 发现真实环境差异，或用户启动 X16/X17 演进。                                  |

## Residual risks

| ID  | Residual                                                                                                                                                                 | From                           | Why still open                                                                                                                                                                                                                                                                                | Next action                                                        | Status   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | -------- |
| X1  | live-steer 模式绕过及实际消费/发送影响。                                                                                                                                 | R1, V2                         | Bus/coordinator/follow-up/outbound 已完成同步收紧与回归验证；真实平台流式回退归入 V6。                                                                                                                                                                                                        | 随 V6 实机切换 Silent/Draft 演练确认。                             | open     |
| X2  | 实际 enforcement、连接器和 Host 状态未知。                                                                                                                               | R2, Q1                         | 已落地风险分层默认 enforce、shadow 横幅与个人数据源探测向导；生产账号实况待实机核验。                                                                                                                                                                                                         | 在目标桌面宿主打开 Outbound 与 Personal Sources 核验。             | open     |
| X3  | 跨端、断网和睡眠/重启结果待验。                                                                                                                                          | R4, V6                         | 本地单元与数据库交错回归已覆盖，真实 OS 休眠、手机配对及第三方 IM 投递需实机环境。                                                                                                                                                                                                            | 按下方 V6 实机验收清单逐项演练。                                   | open     |
| X4  | 建议顺序依赖用户画像。                                                                                                                                                   | A1                             | F1–F23 已全部落地，后续深化优先级取决于目标用户生态。                                                                                                                                                                                                                                         | 根据真实日常使用反馈迭代数据源深度。                               | accepted |
| X5  | pnpm 启动器在依赖准备阶段阻塞。                                                                                                                                          | R4, V7                         | 2026-11-22 复核 `build-sidecar-linked-packages.mjs` 已退出 0，导出阻塞已解除。                                                                                                                                                                                                                | 保持 CI 构建门禁监控。                                             | closed   |
| X6  | F13/F14 草稿接纳与状态竞争。                                                                                                                                             | R6, V8, V15                    | F13 已用新幂等键创建发送任务。F14 已将批准、过期校验和新外发入队放入同一事务。                                                                                                                                                                                                                | 随 V6 跨端审批确认。                                               | closed   |
| X7  | F15–F21 的暂停、重试、取消和通知缺陷仍存在。                                                                                                                             | R7, V9, V10                    | 已修复暂停保留、once 重试恢复、取消信号透传、稳定幂等键、周期通知广播与 runner 停止围栏；真实 crash 待 V6。                                                                                                                                                                                   | 随 V6 执行宿主重启与断网恢复演练。                                 | open     |
| X8  | F11/F12/F22/F23 的作用域和生命周期缺陷仍需修复。                                                                                                                         | R8, V11                        | 已完成数据库作用域围栏、路由目标重校验、取消透传与旧报告保留保护。                                                                                                                                                                                                                            | 已由单元与真实 IndexedDB 交错用例覆盖。                            | closed   |
| X9  | 3 项 Radar 机制观察的产品契约未定。                                                                                                                                      | H2, V11                        | 用户已拍板 B1/B2/B3 契约并完成源码与测试落地。                                                                                                                                                                                                                                                | 契约已固化。                                                       | closed   |
| X10 | F6/F7、F8、F9 本地行为缺口。                                                                                                                                             | R3, R4, R5, V18, V20, V21, V22 | 2026-12-09 修复：health-probe 持久化发现工具至 `mcpCapabilityCache`，radar-signals 优先按缓存归一化解析并支持分隔符回退；心跳与就绪状态增加 5 分钟 TTL（`DEFAULT_HEARTBEAT_STALE_MS`）。V21/V22 通过，真实平台待 V6。                                                                         | 随 V6 实机验收确认。                                               | closed   |
| X11 | 出站队列回归的旧 shadow 夹具。                                                                                                                                           | R4, V13, V15                   | 新夹具显式指定 shadow，正式套件已通过。                                                                                                                                                                                                                                                       | 2026-11-26 回归通过。                                              | closed   |
| X12 | 58 套件断言通过后 Jest 进程仍在运行。                                                                                                                                    | R4, V17                        | 标准 pnpm test 打印汇总和未退出提示，本次进程被终止（2026-12-09 22 个核心套件正常退出，尚未复跑全量 58 套件）。                                                                                                                                                                               | 核查 58 套件中仍存活的测试句柄。                                   | open     |
| X13 | F24：官方个人数据源 MCP 与 Lark 日历/任务写工具绕过 ADR-0239/ADR-0243 门禁。                                                                                             | R9, V20, V21, V22              | 已统一宿主 `normalizeToolId` 与 sidecar `explicitToolName` 的 `-`/`_` 归一化，将 Outlook/Google Calendar/Lark 真实写工具加入 `RISK_EXTERNAL_SEND_TOOL_IDS`，并扩展 `outbound-targets.ts` 解析 Graph 嵌套与日历对象参会人。V21/V22 通过。                                                      | 随 V6 实机验收第三方 MCP 写拦截。                                  | closed   |
| X14 | F25：个人数据源向导预设 env var、OAuth/Device Code 流程与 Outlook Radar 参数和真实上游失配。                                                                             | R9, V20, V21                   | 已对齐上游 env（`GMAIL_OAUTH_PATH`/`GOOGLE_OAUTH_CREDENTIALS`/`MS365_MCP_OAUTH_TOKEN`）与 CLI 登录指引；Outlook Radar 改用 `get-calendar-view`（带降级）及先调 `list-todo-task-lists` 再传 `todoTaskListId`。V21 通过，真实外部账号待 V6。                                                    | 随 V6 用真实 Gmail/Calendar/Outlook 账号跑通握手与采集。           | closed   |
| X15 | F26：Radar 每日简报受 `intervalDays=3` 与 `RADAR_MIN_ITEMS=5` 静默跳过，且提示词未转向助理简报。                                                                         | R10, V20, V21                  | 定时触发传入 `scheduled: true` 采用 5 分钟防重窗口（不再被默认 `intervalDays=3` 拦截），有 `obligation`/`external` 信号时豁免 5 条下限，升级简报优先提示词与中英文通知直跳 `/inbox/needs-me`，切 Daily 同步收敛 `intervalDays`。V21 通过。                                                    | 按需扩展 IM 私聊简报投递与安静时间（归入 F32）。                   | closed   |
| X16 | F27（部分残余）：`/inbox/needs-me` 的 Radar 建议与入站恢复任务尚未加入配对端同步表和远端写 RPC（F28 切账户滞留与 F27 HITL 远端 RPC + 移动角标 + 薄客户端防误点已闭环）。 | R10, R11, V20, V21, V22        | 已新增 `useActiveDatabaseEpoch` 修复 F28，补齐配对端 `execution_run_approval_list/respond` 转发、移动端 `needs-me` 计数角标，并在非 Host 端安全禁用本地 Radar/恢复按钮避免报错或误写本地空表；跨端同步 `radarReports`/`connectorInboundJobs` 涉及伴侣协议与 Rust 清单变更，单独留待协议切片。 | 如需手机直接操作 Radar 建议/入站恢复，立项补齐同步表与伴侣写命令。 | open     |
| X17 | F29–F35：统一入口、承诺实体、零摩擦 OAuth/OS 数据源、事件唤醒、自然语言规则、会议闭环与后台成本治理缺口。                                                                | R5, H3                         | 属跨子系统产品路线决策，尚未获得用户优先级与取舍确认。                                                                                                                                                                                                                                        | 由用户确认目标生态与阶段顺序后拆专项方案。                         | open     |

### V6 实机验收清单（待在真实 IM 与常驻宿主环境执行）

1. **运行中收紧模式（F1/F3）**：在飞书/Telegram 会话触发长回复，运行中切换为 `Silent` 或 `Draft`，确认在途流立即中止、无迟到自动外发，且 `/automation status|pause|resume` 与预期一致。
2. **外发收件人授权（F2/F7/F13/F14）**：在新配置账户下触发跨会话通知或 `send_email`/`send_mail`，确认默认拦截进入审批/暂存草稿，批准后生成新投递任务并成功送达一次。
3. **跨渠道本人身份续办（F8）**：在桌面端「联系人资料」生成一次性 `/bind` 码，在手机 IM 私聊发送 `/bind <code>` 绑定后运行 `/sessions all` 与 `/resume #1`，确认可接续桌面端会话，且群聊及外部联系人执行相同命令均被拒绝。
4. **个人责任中心与数据源向导（F7/F10）**：打开 `/inbox/needs-me` 核验待审草稿、HITL 审批、超时 SLA、受阻任务与 Radar 建议汇总及行内处理；在 `Settings -> Connections -> Personal sources` 点击「全部验证」核验 `lark-cli` 与 MCP 钥匙串凭据状态。
5. **休眠/重启与配对端通知（F15–F21）**：配置一次性失败重试任务与周期 Radar/提醒任务，重启桌面宿主并连接配对端，确认暂停态不回退、一次性重试恢复执行、周期通知后续轮次正常同步到配对端。

## 2026-11-23 复查

复查覆盖本地 `dev`（HEAD `3d261c9127`，本地 `origin/dev` 跟踪引用 `3a61f87f9d`）及当时磁盘上的代码。相关路径中 `lib/connectors/runtime.ts` 有并发未提交改动，F1 的 runtime 套件跑的是工作区版本。下文记录 F1–F23 和 B1–B3 当前状态，更新对 2026-11-22 关闭记录的判断。证据范围为源码和本地测试。

| 项目 | 复查结论 | 当前行为和证据                                                                                                                                                                                                                                                                                                                                                       |
| ---- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1   | 本地通过 | Silent/Draft 不再进入旧自动轮次的 live-steer，活动轮次的收紧和发送前检查有回归覆盖。[队列回归](../../lib/connectors/bus.turn-queue.test.ts#L821) · [运行中回归](../../lib/connectors/runtime.test.ts#L6690)                                                                                                                                                          |
| F2   | 部分修复 | 新规划的未配置无人值守和跨会话外发默认 enforce，同会话回复及显式 shadow 迁移语义保留。旧的 unplanned/旧 shadow 不准许计划在 runner 上仍按旧全局模式判断。脏数据探针中，同一任务重新规划为 draft，遗留 job 却未重新规划并调用 fake adapter 一次。[默认值](../../lib/policy/action-review/policy.ts#L100) · [runner](../../lib/connectors/outbound-runner.ts#L830)     |
| F3   | 本地通过 | Silent 会压制主动欢迎卡且不消耗欢迎去重键，UI 说明独立订阅的范围并提供独立控制。[欢迎卡回归](../../lib/connectors/help/help-dispatch.test.ts#L267) · [会话控制](../../components/inbox/conversation-control-groups.tsx#L196)                                                                                                                                         |
| F4   | 本地通过 | Direct 回复草稿、Team 计划和 Workflow 启动分别展示，Draft 下后两类限定由 operator 审批。[Team](../../lib/connectors/hitl/plan-approval.test.ts#L184) · [Workflow](../../lib/connectors/hitl/workflow-run-approval.test.ts#L178)                                                                                                                                      |
| F5   | 部分修复 | 选择后标签跳回的问题通过禁用不适用的预设并提示原因修正。Direct 独立后台 Delegate 仍明确不可选。[预设可用性](../../lib/connectors/composition/im-mode-presets.ts#L78)                                                                                                                                                                                                 |
| F6   | 部分修复 | Radar 增加本地待审草稿、SLA、受阻目标、失败任务与有建议才通知。计划中的外部日程、邮件和任务信号还没有采集调用链。[当前采集](../../lib/radar/collect.ts#L82) · [报告采集入口](../../lib/radar/radar-runner.ts#L204) · [二期契约](../plans/2026-11-22-personal-assistant-phase2-implementation.md)                                                                     |
| F7   | 部分修复 | 四类数据源向导、预设与凭据引用已接入。探针确认 Lark 只执行 `--version`，MCP 即使配置命令不存在且没有握手记录也会显示 Ready；账号、权限和只读工具未验证。[自检](../../lib/integrations/personal-sources/health-probe.ts#L57)                                                                                                                                          |
| F8   | 部分修复 | Host owner 私聊绑定和会话选择已接入。探针确认 `/resume #1` 会重新按最近活动排序，列表变化后选中了另一会话。续办实现改写 session 的绑定，活动 Goal/Team 的进度卡和审批迁移尚缺可验证调用路径。[列表](../../lib/connectors/commands/dispatch.ts#L623) · [续办](../../lib/connectors/commands/dispatch.ts#L783) · [重绑](../../lib/connectors/session-bindings.ts#L367) |
| F9   | 部分修复 | 就绪条显示宿主、适配器和待恢复计数。没有健康记录时 hook 返回 unknown，UI 对已启用适配器仍显示健康；缺少目标工具/凭据的逐项确认。[健康状态](../../lib/connectors/health/derive-history.ts#L144) · [就绪条](../../components/inbox/overrides/conversation-override-form.tsx#L1342)                                                                                     |
| F10  | 本地通过 | `/inbox/needs-me` 的五类聚合、桌面/手机入口与处置控件通过现有组件测试；配对端转发待实机验收。[入口](../../app/inbox/needs-me/route-body.tsx#L18) · [聚合](../../hooks/inbox/use-personal-responsibilities.ts#L155)                                                                                                                                                   |
| F11  | 本地通过 | Radar 固定数据库和 epoch，作用域切换取消或拒绝落库。[生成回归](../../lib/radar/radar-runner.test.ts#L111) · [落库回归](../../lib/db/radar-reports.test.ts#L105)                                                                                                                                                                                                      |
| F12  | 本地通过 | 本地记忆删除使用开始时取得的作用域，向量 I/O 与 canonical 提交有作用域校验。[路由](../../lib/memory/control-plane/routed-manage.ts#L106) · [删除提交](../../lib/memory/control-plane/manage.ts#L596)                                                                                                                                                                 |
| F13  | 本地通过 | 暂存的旧 deadletter job 不再被当作已批准的投递，批准使用新的 key 创建任务。[批准实现](../../lib/connectors/inbox-writes/local.ts#L394) · [回归](../../lib/connectors/inbox-writes/local.test.ts#L401)                                                                                                                                                                |
| F14  | 部分修复 | 状态转换和过期清理已加事务，拒绝状态可以保留。批准仍先暴露 pending job、再提交草稿状态，失败补偿会删 job。新探针在拒绝提交后用生产队列读/领用接口成功领用该 job，模拟发送回执后该 job 仍被补偿删除。没有实际 IM 发送。[批准顺序](../../lib/connectors/inbox-writes/local.ts#L418) · [失败补偿](../../lib/connectors/inbox-writes/local.ts#L445)                      |
| F15  | 本地通过 | 统计读写保持用户暂停态，并发完成各自计数，处理下一次计划时不重新挂载已暂停任务。[公开接口回归](../../lib/scheduler/task-scheduler.integration.test.ts#L822) · [重新挂载回归](../../lib/scheduler/task-scheduler.integration.test.ts#L1411)                                                                                                                           |
| F16  | 本地通过 | 一次性任务的 retry intent 持久化并重建定时器，覆盖 maxRuns 为 1 的情况。[重启回归](../../lib/scheduler/task-scheduler.integration.test.ts#L1444)                                                                                                                                                                                                                     |
| F17  | 本地通过 | 准备阶段后重查取消，并透传到交付入口。[发送接纳](../../lib/connectors/scheduler/im-push-executor.ts#L176)                                                                                                                                                                                                                                                            |
| F18  | 本地通过 | 重试继承原始执行 ID，enqueue 成功后的审计异常不再触发任务失败。[key 和审计](../../lib/connectors/scheduler/im-push-executor.ts#L176)                                                                                                                                                                                                                                 |
| F19  | 本地通过 | 配对广播和 IM 投递按通知 ID 与本次出现次数去重，后续合并通知仍会发送。[广播回归](../../lib/notifications/runtime.test.ts#L380) · [IM 回归](../../lib/connectors/notifications/im-deliver.test.ts#L274)                                                                                                                                                               |
| F20  | 本地通过 | runner 等待派发 lane 结束，平台发送前核对 abort、归属和 adapter，bootstrap teardown 等待 runner。[发送边界](../../lib/connectors/outbound-runner.ts#L1796) · [启动/停止回归](../../lib/connectors/bootstrap/install-connector-runtime.test.ts)                                                                                                                       |
| F21  | 本地通过 | 不可安全重试的 stale sending 在同次恢复写入直接进入 delivery_unknown，原 failed 中间态不再暴露。恢复回归通过，outbound DB 套件另有一个 shadow 测试夹具失配。[恢复调用](../../lib/connectors/outbound-runner.ts#L2297) · [持久层测试](../../lib/db/outbound-jobs.test.ts)                                                                                             |
| F22  | 本地通过 | executor 将 signal 传给 runner，调用方取消会中止模型等待并阻止该次保存。[取消回归](../../lib/radar/radar-runner.test.ts#L138)                                                                                                                                                                                                                                        |
| F23  | 本地通过 | 保留清理按数据库事务读写，旧报告合成的未决建议也受保护。[清理回归](../../lib/db/radar-reports.test.ts#L88)                                                                                                                                                                                                                                                           |
| B1   | 部分修复 | 来源全失效时丢弃报告，部分失效时移除引用并重映射索引。新探针确认 verdict 和只依赖被删来源的 action 原样保存，后者的 evidence 变为空数组。派生内容仍可能在删除后落库。[保存与清理](../../lib/db/radar-reports.ts#L98)                                                                                                                                                 |
| B2   | 本地通过 | Radar 对 memory 使用常规 recall 可采纳性过滤，覆盖过期、隔离、冲突和未审核 procedural。[采集回归](../../lib/radar/collect.test.ts)                                                                                                                                                                                                                                   |
| B3   | 本地通过 | 同数据库 epoch 的普通手动/定时调用复用在途生成，显式 fresh 会替代在途任务。[重叠回归](../../lib/radar/radar-runner.test.ts#L153)                                                                                                                                                                                                                                     |

F1–F23 有 16 项达到本地检查范围，7 项部分修复（F2、F5–F9、F14）。B1 部分修复，B2/B3 本地通过。该结果更新了 D6 中全量回归关闭的判断。

标准 `pnpm test --runInBand --runTestsByPath …` 可以到达 Jest，44 个相关套件中 43 通过，1,430 个用例通过、1 个失败。失败用例在 [outbound-jobs.test.ts](../../lib/db/outbound-jobs.test.ts#L307)，其收件人策略输入为未设置，却期待旧的 shadow 允许结果。仅在临时副本中指定显式 shadow 后，该用例通过。原测试保留，正式套件统计仍为一次失败。

运行了 6 个额外验证用例，其中 5 个通过对当前异常行为的断言确认残余问题（F2、F7、F8、F14、B1），另一个确认旧 shadow 测试夹具的失败原因。测试使用本地 DB 与合成输入，外发用 fake adapter 或模拟队列回执。真实 IM、第三方数据源授权与工具调用、手机配对、常驻 Host 进程重启仍待验收。

- [44 套件标准测试日志](../../.cache/personal-assistant-recheck-20261123.VtQSc5/regressions.log)
- [F7/F8/F14/B1 定向探针](../../.cache/personal-assistant-recheck-20261123.VtQSc5/probes.mjs) · [日志](../../.cache/personal-assistant-recheck-20261123.VtQSc5/probes.log)
- [F2 遗留外发和显式 shadow 探针](../../.cache/personal-assistant-recheck-20261123.VtQSc5/recipient-probes.mjs) · [日志](../../.cache/personal-assistant-recheck-20261123.VtQSc5/recipient-probes.log)

## 2026-11-26 复查

以本地 `dev` 工作区为基线，最终 HEAD 为 `db9130906d`。通过 `git ls-remote origin refs/heads/dev` 核实远端为 `3a61f87f9d`，是本地 HEAD 的祖先，本地领先 82 个提交。首轮在 `17f84d2a9c` 通过 47 套件。复查期间本地合入记忆检索迁移，随后在新 HEAD 重跑并增加了 4 个记忆/检索套件。下表涉及的审批、外发授权、Radar、续办、自检和就绪条源码与最终 HEAD 一致。广义回归也覆盖了有并发未提交改动的数据库、Scheduler 和通知依赖，测试统计对应此工作区。

| 项目 | 当前状态 | 依据                                                                                                                                                                                                                                                                                                                                                              |
| ---- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F14  | 本地通过 | `d4192dacbb`、`d843f760f6` 把 `draftApproval` 从批准入口透传到外发持久层。事务内检查当前状态和时钟，并同时写队列行和 `approvedJobId`。拒绝或过期先胜出时不创建可领用任务，成功批准时两条记录一起可见。[批准入口](../../lib/connectors/inbox-writes/local.ts#L486) · [事务](../../lib/db/outbound-jobs.ts#L299) · [回归](../../lib/db/outbound-jobs.test.ts#L1963) |
| X11  | 已修复   | 旧回执测试显式配置 `outboundAuthorization: "shadow"`，正式用例和同套件事务回归通过。[测试夹具](../../lib/db/outbound-jobs.test.ts#L307)                                                                                                                                                                                                                           |
| F2   | 仍存在   | 遗留 workflow 任务与新任务采用不同缺省策略。新规划返回草稿，未规划旧任务仍未重审并通过测试适配器完成投递。[runner](../../lib/connectors/outbound-runner.ts#L830)                                                                                                                                                                                                  |
| F5   | 功能待补 | Direct 仍禁用后台 Delegate。预设的禁用原因可见，独立后台委派及进度、停止、恢复入口仍缺失。[预设限制](../../lib/connectors/composition/im-mode-presets.ts#L80)                                                                                                                                                                                                     |
| F6   | 功能待补 | Radar 继续采集本地数据。新增提示文本脱敏覆盖，但生产采集入口仍无外部邮件、日历、任务只读接入和逐来源加入开关。[当前采集](../../lib/radar/radar-runner.ts#L203) · [二期契约](../plans/2026-11-22-personal-assistant-phase2-implementation.md#33-与-radar-采集管道的受控衔接)                                                                                       |
| F7   | 仍存在   | Lark 只有 CLI 版本检查。MCP 就绪取决于配置、可解析的凭据引用及历史审计，缺少握手、实际账号权限和所需只读工具检查。观察用例仍以不存在的命令得到 `Ready`。[健康探针](../../lib/integrations/personal-sources/health-probe.ts#L57)                                                                                                                                   |
| F8   | 仍存在   | 列表刷新重排后 `/resume #1` 仍可选中另一会话。续办改写目标会话绑定，仍缺少将运行中 Goal/Team 后续进度和审批迁移到当前私聊的链路。[续办](../../lib/connectors/commands/dispatch.ts#L783) · [重绑](../../lib/connectors/session-bindings.ts#L367)                                                                                                                   |
| F9   | 仍存在   | 健康状态 `unknown` 仍落入健康分支。现有界面测试只设置适配器和恢复任务，没有写入健康事件，仍明确断言 `enabled and healthy`。目标工具及凭据未逐项校验。[界面判断](../../components/inbox/overrides/conversation-override-form.tsx#L1350) · [现有测试](../../components/inbox/overrides/conversation-override-form.test.tsx#L1294)                                   |
| B1   | 仍存在   | 数据库探针仍复现部分来源移除后，报告保留派生结论和仅依赖已删来源的建议，其证据索引变为空。[报告持久化](../../lib/db/radar-reports.ts#L123)                                                                                                                                                                                                                        |

最新基线 51 个相关套件全部通过，共 1,607 个正式用例。额外 4 个观察用例均通过对当前缺口的断言。相较 2026-11-23，F14 与 X11 已有本地通过证据，仍有 7 项产品缺口。真实 IM、第三方账号授权及只读调用、手机配对、常驻 Host 休眠和重启仍列入 V6。

- [最新回归命令](../../.cache/personal-assistant-recheck-20261126.53S7x0/command-db9130906d.txt) · [最新回归日志](../../.cache/personal-assistant-recheck-20261126.53S7x0/regressions-db9130906d.log) · [首轮日志](../../.cache/personal-assistant-recheck-20261126.53S7x0/regressions.log)
- [观察用例重跑脚本](../../.cache/personal-assistant-recheck-20261126.53S7x0/observations.mjs) · [最新观察日志](../../.cache/personal-assistant-recheck-20261126.53S7x0/observations-db9130906d.log)

## 2026-11-28 剩余 7 项闭环修复

针对 2026-11-26 复查遗留的 7 项产品缺口（F2、B1、F7、F6、F8、F9、F5），已逐项完成根因修复、删除失效兼容分支，并补充本地回归测试：

| 项目 | 当前状态 | 修复与证据                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F2   | 本地通过 | `authorizeJob` 先解包 `rerouted` 授权并改用与 `planDelivery` 一致的 `resolveMessagingOutboundMode`：未配置 `outboundAuthorization` 时，无人值守/跨会话旧任务与非同会话回复默认强制重审进草稿，显式 `shadow` 与同会话回复保持放行（`fa2d5f1031`）。[队列授权](../../lib/connectors/outbound-runner.ts#L830) · [回归](../../lib/connectors/outbound-runner.test.ts#L451)                                                                                                                                             |
| B1   | 本地通过 | `saveRadarReport(..., { verifyLiveSources: true })` 发现任一引用 `memory`/`capture` 来源在落库前失效即拒绝提交返回 `null`，阻止由已删来源派生的结论和无支撑建议落库；`radar-runner` 最多自动基于存活来源重生成 1 轮（`fa2d5f1031`）。[报告持久化](../../lib/db/radar-reports.ts#L123) · [重生成](../../lib/radar/radar-runner.ts#L203)                                                                                                                                                                             |
| F7   | 本地通过 | 个人数据源自检扩充 `unreachable` / `missing_tools` 状态：Lark 校验 `--version`、`resolveLarkAuth({ identity: "user" })` 与只读日程/任务探针；MCP 解析钥匙串凭据后执行真实 `discoverMcpServerViaSidecar` 握手并核验 `requiredReadCapabilities`（`b6f62a00a1`）。[数据源自检](../../lib/integrations/personal-sources/health-probe.ts#L57) · [回归](../../lib/integrations/personal-sources/health-probe.test.ts)                                                                                                    |
| F6   | 本地通过 | 新增只读外部信号采集器 `radar-signals.ts`（Lark 日程/任务、Gmail 未读邮件、Google Calendar 日程/冲突、Outlook 日程/邮件/任务），走 `@cognia/redact` 脱敏、5s/来源超时且零原文副本落库，并在 Radar 与 Personal Sources 设置页提供逐数据源开关（`b6f62a00a1`、`77058d6683`）。[外部采集](../../lib/integrations/personal-sources/radar-signals.ts) · [回归](../../lib/integrations/personal-sources/radar-signals.test.ts)                                                                                           |
| F8   | 本地通过 | `/sessions all` 按 `(conversationKey, senderId)` 缓存带 TTL 的编号快照，`/resume #N` 严格按快照 ID 续办；续办后自动调用 `migrateSessionContinuityToPrivateDm` 将活动 Goal/Team `ExecutionRun` 绑定、实时 Goal driver 与待处理 `plan_approve`/`tool_approve` 审批卡迁往当前私聊，同时禁用旧渠道绑定（`2bd40b663e`）。[跨渠道迁移](../../lib/connectors/cross-channel-continuity.ts) · [续办命令](../../lib/connectors/commands/dispatch.ts) · [回归](../../lib/connectors/cross-channel-continuity.test.ts)         |
| F9   | 本地通过 | 新增 vendor-neutral 的 `evaluateDelegationReadiness`：`unknown` / `starting` 不再回落为「已启用且健康」，仅 `running` 心跳且无待重认证时显示健康，并逐项核验执行目标、内置技能/平台凭据与各已启用 MCP 服务的信任状态、钥匙串凭据、认证审计及工具探测缓存（`77058d6683`）。[就绪评估](../../lib/connectors/delegation-readiness.ts) · [就绪条](../../components/inbox/overrides/conversation-override-form.tsx) · [回归](../../components/inbox/overrides/conversation-override-form.test.tsx)                      |
| F5   | 本地通过 | 开放 `direct` 单 Agent 会话的后台 `delegate` 预设并删除旧拒绝代码；运行时在 `engagement: "background"` 下先创建持久 `delegation` 根任务并以子 `agent-turn` 承载执行，支持 `pause`/`resume`/`stop` 控制及 `ActiveDelegationsChip` 行内进度与暂停/恢复/停止操作（`2f5069617d`）。[预设](../../lib/connectors/composition/im-mode-presets.ts) · [运行时](../../lib/connectors/runtime.ts) · [控制处理](../../lib/execution/control-handlers.ts) · [进度与控制 UI](../../components/inbox/active-delegations-chip.tsx) |

V6 实机验收清单（真实 IM 平台、第三方 OAuth、手机配对与常驻 Host 休眠/重启）仍需在真机环境执行，保持 `open`。

## 2026-11-30 独立复查

本地 dev HEAD 为 `e59fe49e12`。通过 `git ls-remote` 核实远端 dev 为 `3a61f87f9d`，本地领先 152 个提交。七项直接实现与 HEAD 一致，测试使用含并发未提交改动的工作区。以下更新 2026-11-28 的完整关闭判断。

| 项目  | 状态     | 当日证据                                                                                                                                                                                                                                                                                                                              |
| ----- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F2    | 本地通过 | 未设置外发策略的遗留无人值守任务重审进入草稿。显式 shadow 和同会话策略仍有回归覆盖。[队列授权回归](../../lib/connectors/outbound-runner.test.ts#L451)                                                                                                                                                                                 |
| B1    | 本地通过 | 部分本地来源失效时整份报告拒绝落库，并用剩余输入最多重生成一次。[落库保护](../../lib/db/radar-reports.ts#L105) · [重生成回归](../../lib/radar/radar-runner.test.ts#L227)                                                                                                                                                              |
| F5    | 本地通过 | Direct 入口创建持久委派及子执行，完成状态可投影。暂停、恢复入队和停止转发有本地回归覆盖。[生产运行时回归](../../lib/connectors/runtime.test.ts#L6751) · [控制转发回归](../../lib/execution/control-handlers.test.ts#L272)                                                                                                             |
| F6/F7 | 部分修复 | 已接入逐来源外部采集和真实握手路径。自检把 `list_events` 和 `list-events` 视为同一能力，Radar 仍固定调用 `list-events`。模拟服务仅公开前者时，健康显示 Ready，采集静默返回空。[工具名匹配](../../lib/integrations/personal-sources/health-probe.ts#L93) · [固定调用名](../../lib/integrations/personal-sources/radar-signals.ts#L386) |
| F8    | 部分修复 | 有效快照内能锁定原会话。快照超过 15 分钟后按实时列表取同一序号，独立用例复现错选。审批卡入队失败被吞掉且仍累加迁移计数，已持久化的新私聊回调会让再次续办跳过卡片重发。[编号回退](../../lib/connectors/commands/dispatch.ts#L823) · [迁移去重与失败分支](../../lib/connectors/cross-channel-continuity.ts#L246)                        |
| F9    | 部分修复 | 无健康记录时已显示未知，并新增逐项检查。就绪条仍从 24 小时历史读取最新心跳，不校验心跳时效，12 小时前唯一一次 running 心跳仍显示健康。[历史窗口](../../hooks/connectors/use-adapter-health.ts#L98) · [就绪判定](../../lib/connectors/delegation-readiness.ts#L119)                                                                    |

真实 IM、第三方账号授权和工具调用、手机配对与常驻 Host 断网、休眠、重启仍待按 V6 验收。首次 58 个测试套件的断言全部通过，退出阶段挂起，单独记录为 X12。用 `--detectOpenHandles --forceExit` 复跑 12 个核心套件，631 个用例通过，命令退出 0，未定位首次运行挂起的句柄。

- [58 套件命令](../../.cache/personal-assistant-recheck-20261130.C7WsYm/command.txt) · [日志](../../.cache/personal-assistant-recheck-20261130.C7WsYm/regressions.log)
- [12 个核心套件复跑日志](../../.cache/personal-assistant-recheck-20261130.C7WsYm/focused.log)
- [4 个观察用例脚本](../../.cache/personal-assistant-recheck-20261130.C7WsYm/observations.mjs) · [日志](../../.cache/personal-assistant-recheck-20261130.C7WsYm/observations-final.log)

## 2026-12-09 深度复查、新增实证缺陷与行业对标缺口

基线为本地 `HEAD = 2ae5f097e2`（含并发工作区未提交改动；本轮产品源码与正式测试修改数为 0，仅更新本台账）。在复查 2026-11-30 遗留项基础上，本轮对照真实上游 MCP 文档与 2026 年末行业一手实践，覆盖个人数据源向导、ADR-0239/0243 外发治理、Radar 简报、`/inbox/needs-me` 跨端与多账户隔离、ADR-0268 官方引擎边界及端到端助理产品体验。

### 一、2026-11-30 遗留项最新复查

| 项目     | 2026-12-09 状态             | 实证依据                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F8       | 本地通过（升为闭环，待 V6） | `dispatch.ts:832-840`（W05）在快照超时后拒绝回退实时列表并返回 `snapshot_expired`；`cross-channel-continuity.ts:419-424,521-524,604-607`（D12-06）在 3 个审批卡入队分支均回滚新建回调并计数告警。探针 P5 与 `dispatch.test.ts`/`cross-channel-continuity.test.ts` 通过。注：`cross-channel-continuity.ts:436` 仍仅迁移 `tool_approval`/`plan_approval`，未覆盖 `ask_user`/`delivery_decision`/`human_handoff`/`bot_approval`。 |
| F6/F7    | 仍存在（且暴露 F24/F25）    | `health-probe.ts:93-119` 归一化 `-`/`_` 后报 Ready，`radar-signals.ts:365,388,419,428,437` 仍硬编码字面名并静默吞错。探针 P3 复现。                                                                                                                                                                                                                                                                                            |
| F9       | 仍存在                      | `use-adapter-health.ts:98` 查询 24h 窗口，`derive-history.ts:145-168` 与 `delegation-readiness.ts:119-131` 无心跳时效校验，12 小时前单条 running 心跳仍判 `ready`。探针 P4 复现。                                                                                                                                                                                                                                              |
| V6 / X12 | 待实机 / 保守保留           | 22 个个人助理核心套件（477 用例）全通过并正常退出 0；未复跑全量 58 套件（X12 保留），真实 IM/OAuth/配对/休眠重启（V6）仍未实机验收。                                                                                                                                                                                                                                                                                           |

### 二、新增实证缺陷（F24–F28，均经源码/上游文档核验与本地探针复现）

- **F24 · P0/P1 · 官方个人数据源 MCP 与 Lark 写工具绕过 ADR-0239 外发授权与 ADR-0243 个人内容披露门禁**：`lib/policy/risk/outbound-tools.ts:38-61` 的 `normalizeToolId` 未统一连字符与下划线，且 `OUTBOUND_TOOL_IDS` 仅列 `send_mail`/`reply_email`/`forward_email`/`send_calendar_invite`。核对 `presets.ts:58-94` 三个上游包文档：Outlook（`@softeria/ms-365-mcp-server`）实际为 `send-mail`/`reply-mail-message`/`reply-all-mail-message`/`forward-mail-message`/`send-draft-message`/`create-calendar-event` 等；Google Calendar（`@cocal/google-calendar-mcp`）实际为 `create-event`/`create-events`/`update-event`/`delete-event`/`respond-to-event`（`send_calendar_invite` 不存在）；Lark `lark_calendar_create_event`/`lark_task_assign` 亦未纳入 `OUTBOUND_TOOL_IDS`。探针 P1 证实 6 个真实写工具在全 `enforce` 模式下 `planOutboundToolCall` 均返回 `null`，同时绕过收件人授权与个人内容披露门禁（对照 `send_email` 正常拦截）。此外 `outbound-targets.ts:331-341` 尚未解析 Microsoft Graph 嵌套 `toRecipients` 与 Google Calendar 对象数组 `attendees`。
- **F25 · P1 · 个人数据源向导预设与 Outlook Radar 采集参数和真实上游失配**：`presets.ts:64,76,88` 写入的 `GMAIL_CLIENT_SECRET`、`GOOGLE_CALENDAR_CLIENT_SECRET`、`MS365_CLIENT_SECRET` 均非对应上游包读取的环境变量（Gmail 需 `gcp-oauth.keys.json` + 交互 `auth`；Google Calendar 需 `GOOGLE_OAUTH_CREDENTIALS` 路径 + 交互 `auth`；Outlook 需 `MS365_MCP_CLIENT_ID`/`MS365_MCP_CLIENT_SECRET`/`MS365_MCP_TENANT_ID` 或 Device Code `--login`），向导亦无交互 OAuth/Device Code 引导。同时 `radar-signals.ts:417-444` 调 `list-todo-tasks` 漏必填路径参数 `todoTaskListId`（上游 commit `b34bb57` / issue `#704`），调 `list-calendar-events` 传 `startDateTime/endDateTime` 而非 `get-calendar-view`，真实 Graph 环境下会漏采或静默 400 返回空。
- **F26 · P1 · Radar 每日简报受默认 `intervalDays=3` 与 `RADAR_MIN_ITEMS=5` 静默跳过，且提示词仍是「信息食谱诊断」**：`DEFAULT_RADAR_SETTINGS.intervalDays` 为 3，`RadarPanel` 切为 `daily` 不联动修改且 `radar-report-executor.ts:32` 不传 `force`，导致第 2、3 天静默返回 `{ success: true, output: { skipped: true } }`（探针 P2a）；少于 5 条输入时即使存在 4 项紧急本地义务（超时 SLA、待批草稿、受阻 Goal）仍静默跳过（探针 P2b）。`lib/radar/prompts.ts:27-44` 仍为知识信息食谱诊断 schema 而非早间行动简报；通知标题硬编码英文且 `sourceRef` 指向调度任务而非 `/inbox/needs-me` 或报告视图，且不支持投递到 IM 私聊或遵守安静时间。
- **F27 · P1 · `/inbox/needs-me`（F10）在配对移动端/薄客户端存在跨端裂脑**：`NeedsMeCenter` 已挂载至移动端 `mobile-inbox-body.tsx:233`，但 5 类待办中仅草稿与 SLA 走 `inbox-writes` 远端转发；HITL 审批直调本地 `respondRunApproval`（未复用已有 `execution_run_approval_list/respond` RPC），`radarReports` 与 `connectorInboundJobs` 未纳入 `desktop-sync-source.ts`，且点击接受 Radar 建议直调本地 `decideRadarSuggestion` 在非 Host 端因 `assertTaskTypeSupportedOnHost("goal")` 失败（探针 P7）；移动端 `needs-me` Tab 亦缺少计数徽标。
- **F28 · P1 · `usePersonalResponsibilities` 切账户后未重新订阅新库**：`hooks/inbox/use-personal-responsibilities.ts:352` 使用静态依赖 `useLiveQuery(..., ["personal-responsibilities-db"])`，未订阅 `onActiveDatabaseChange`（`usePendingDraftsQuery` 亦为静态 `[]`）。探针 P6 在真实加密库上复现：从 Account A 切到空账户 Account B 后，Hook 持续暴露 Account A 的 2 条敏感待办。

### 三、对照 2026 年末行业优秀实践的产品与架构能力缺口（F29–F35，提案性质，待用户排期）

对照 OpenAI Dots / ChatGPT Scheduled Tasks & MCP Events、Claude Cowork（桌面沙箱+云端周期任务+连接器+记忆）、Google Gemini Tasks（对话引导+Workspace 连接+远程浏览器兜底）、OpenClaw（本地网关+廉价心跳分层+隔离运行防假完成）与 Apple Intelligence（OS 原生 Spotlight/App Intents 零配置）：

- **F29 · 统一入口、Onboarding 与产品聚合缺口**：个人助理能力分散在 9+ 孤立表面（Radar 仍仅挂在桌宠 `pet.console.tab`，`lib/onboarding/steps.ts` 面向代码 CLI 扫描，`lib/glance/` 托盘面板未汇总 Needs Me/Radar），缺少一键式助理引导与统一主视口。
- **F30 · 缺少一等公民「承诺 / 跟进（Commitment）」实体**：现有记忆区分事实/偏好/检查点但无结构化承诺（责任方、相对方、截止日、等待外部回复状态、自动唤醒跟进），难以支撑跨对话持续担责。
- **F31 · 个人数据生态与 OS 原生桥接缺口**：无零配置 OAuth、无 macOS EventKit/Reminders/Mail/Notes/Contacts/Shortcuts 原生桥（`src-tauri/` 与 `plugins/` 均无），亦缺 Notion/Obsidian/Linear/Todoist 标准个人预设。
- **F32 · 事件驱动条件唤醒与多渠道简报投递缺口**：缺少「仅变化时打扰」的个人事件监测（如 MCP Events Webhook / VIP 来信 / 日程冲突触发）及按安静时间推送简报到 IM 私聊/手机推送与「多推/少推」反馈闭环。
- **F33 · 自然语言四级行为规则、活动总账与 ADR-0268 引擎协同契约**：缺面向普通用户的四级规则面板（直接做 / 明确说才做 / 先问我 / 交给我本人）、离席期间助理行为/撤销/费用总账，以及 ADR-0268 官方引擎（`pure` 模式跳过 Cognia 记忆与预设）与个人助理模式的协同说明。
- **F34 · 会议音频实时转写/行动项提取与移动端捕获缺口**：`recorder-controller` 为录屏而非双路会议转写+说话人分离+会后承诺入队；移动端缺 iOS Share Extension、标准 Android Release 缺 FCM/HMS 配置（见 2026-12-03 移动审计）及系统快捷/Widget 捕获入口。
- **F35 · 后台常驻成本分层治理与长任务追问迁移**：缺类似 OpenClaw 的常规检查/心跳默认路由廉价或本地小模型 + 每日预算上限策略，以及 `cross-channel-continuity` 对 `ask_user`/`delivery_decision`/`human_handoff`/`bot_approval` 中断的跨渠道迁移。

- [22 套件日志 1](../../.cache/personal-assistant-audit-20261209/baseline-17-suites.log) · [日志 2](../../.cache/personal-assistant-audit-20261209/baseline-extra-6-suites.log)
- [8 项探针脚本](../../.cache/personal-assistant-audit-20261209/run-probes.mjs) · [日志](../../.cache/personal-assistant-audit-20261209/probes.log)

## 2026-12-09 两轮对抗性审查与 6 波次加固闭环

在 D11 完成初版修复后，按用户要求引入两轮独立只读 subagent 对抗审查，全部发现均先逐项对照 ADR、Rust 白名单与上游 MCP 契约核实后再实施定点修改：

- **首轮对抗审查（4 个 subagent：Copernicus / Planck / Hypatia `pii-gate-auditor` / Bernoulli `i18n-reviewer`）检出 18 项真实缺陷（A1–A6 P0、B1–B8 P1、C1–C4 P2）**，通过 Wave 1–5 闭环：
  - **Wave 1（A1, A2, C4.1）**：通用工具名（`create_event` / `create_filter` / `create_subscription` 等）按个人数据源服务器作用域严格限定，避免误伤 Stripe/Jira/Linear 等无关 MCP；补充 Outlook 批处理/分享/邮件规则与 Lark 任务/会议室写工具；`outbound-targets.ts` 对 server-resolved 工具一律追加 `unknownTarget`，支持 MS Graph 大小写不敏感嵌套与逗号/分号拆分防走私。
  - **Wave 2（A3, A4[radar-signals], B1, B2, B5, B6, C4.2）**：在 `crates/cognia-sidecar/src/commands.rs`、`sidecar/src/mcp/client/discovery.ts`、`sidecar/src/host/feature-call/index.ts` 与 `lib/mcp/runtime-gateway.ts` 补齐 Tauri 桌面端 `mcp-call-tool` sidecar 桥接；`presets.ts` 校验路径值并清理历史废弃密钥；`radar-signals.ts` 无条件执行 `redactText(normalizeForRedaction(...))` 并对外部 ID 做 SHA-256 截断；`PersonalSourcesTab` 解耦本地读取与慢速探针并用 `dirtyIdsRef` 防止覆盖表单输入。
  - **Wave 3（A4, B7, B8, C2）**：`radar-report-executor.ts` 落实 ADR-0243 无正文固定通知（`fixed-notice` + 本地化 ICU 文案）及 `DatabaseScopeSnapshot` 隔离；`radar-cron-bridge.ts` 开启开机补跑（`runMissedOnStartup: true`）；`radar-runner.ts` 拦截空输出；`RadarPanel` 绑定 `useActiveDatabaseEpoch()`。
  - **Wave 4（B3, C3）**：`deriveCurrentState` 保证新故障优先于旧心跳且不把 `adapter.stopped` 改写为 `heartbeat_stale`；补齐 `heartbeat_stale` 中英文 i18n；`useAdapterHealth` 绑定 epoch、增加 60s 实时刷新并按分钟对齐查询下界消除 1s Dexie 抖动。
  - **Wave 5（A5, A6, B4, B8, C1）**：`attention-store.ts` 订阅 `onActiveDatabaseChange` 同步清空并重绑 `executionRunInterrupts`；`usePendingDraftsQuery` / `DraftApprovalPanel` / `usePersonalResponsibilities` 全部采用 epoch 标记消除切号首帧残影；`usePersonalResponsibilities` 改用模块级共享远端审批 store（按 `route:dbEpoch:activeHostId:companionTargetId` 隔离、丢弃乱序/卸载后响应、监听 `onTransportChange` 并保留 `outbound`/`risk`/`detail`）；`NeedsMeCenter` 针对 `route === "unavailable"` 禁用写操作、用 `isRunApprovalType` 仅对 `tool_approval`/`bot_approval` 显示内联审批按钮、内嵌 `<OutboundRecipients />`、本地化拒绝提示并将 `busyId` 升级为 `busyIds` 集合。
- **修复后二轮对抗复审（Parfit `pii-gate-auditor` + Linnaeus `explorer`）再检出 15 项深层缺陷**，通过 **Wave 6** 全部修复并补齐单测：
  - **Tauri MCP 网关（#1, #8, #9）**：`McpRuntimeGateway.invoke` 仅将 `stdio` 路由到 sidecar（保留 `http`/`sse` 原生 WebView 传输与 OAuth `refreshAuth` 重试）、改用 `this.authorize(input, true)` 强制执行逐工具 `deny`/非交互 `ask` 规则，并在 `callMcpToolViaSidecar` 中统一改用 `gatewayDenial` 透传 `grant`/`timeoutMs`/`skipAudit`。
  - **外发目标与 sidecar 观测（#2, #3, #4, #5, #10）**：`mailTarget` 拒绝 CRLF 注入与前缀多地址欺骗；Google Calendar / Outlook 日程创建检测非 `primary` 共享 `calendarId`；`reply_email` 与 `create_specific_calendar_event` 归入 `alwaysIncludeUnknown`；补入 `lark_task_add_to_tasklist` 堵住两步绕过；`explicitPolicyObserves` 计入纯 `scopedTools` 观测策略。
  - **PII / 健康状态 / 切号闭环（Parfit #1/#2 + health-probe + #6, #7, #11, #12, #13）**：`validatePersonalSourcePathValue` 经 `normalizeForRedaction` + 去零宽字符后拒绝引号 token、`.env` 赋值、单行 JSON 凭据片段及手机号 PII；`health-probe.ts` 对子进程错误详情做 `redactText` 脱敏；`deriveCurrentState` 保证 `adapter.stopped` 与恢复事件优先且无心跳流不因 23h 旧错永久降级；`useAdapterHealth` 对 `useLiveQuery` 加 `(dbEpoch, adapterId)` 隔离并将实时事件纳入当下 bucket；`attention-store.detach()` 清空模块级 `snapshot` 防止登出切号首帧泄漏；`DraftApprovalPanel` 切号时同步清空 `editing`/`editShown` 抽屉状态。

- [38 套件回归日志](../../.cache/personal-assistant-audit-20261209/post-adversarial-38-suites.log)
- [6 项对抗修复探针脚本](../../.cache/personal-assistant-audit-20261209/verify-adversarial-fixes.mjs) · [日志](../../.cache/personal-assistant-audit-20261209/verify-adversarial-fixes.log)

## Outcome

| ID  | Signal                                                                                                                   | How / when measured                                                                                                                                                                | Result                                                                                                                                                               | Status  |
| --- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| M1  | 给出能力、实证缺陷、缺口、行业对照和补全顺序。                                                                           | 2026-11-17 源码、736 项现有测试及 3 项探针。                                                                                                                                       | 已记录 F1–F10、证据边界与后续验收。                                                                                                                                  | met     |
| M2  | 实际任务成功率和可控性提高。                                                                                             | 后续修复与用户试点。                                                                                                                                                               | 本轮产物为审计报告，业务结果待测。                                                                                                                                   | pending |
| M3  | 发现原 F1–F10 之外的具体问题。                                                                                           | 2026-11-17，独立审查与 19 项最终探针。                                                                                                                                             | 新增 13 项实证缺陷、3 项机制观察，记录调用方和验收边界。                                                                                                             | met     |
| M4  | 对 F1–F23 及 B1–B3 给出当前复查状态。                                                                                    | 2026-11-23 的源码与测试。                                                                                                                                                          | 16 项历史问题本地通过，7 项部分修复；B1 部分修复，B2/B3 本地通过。                                                                                                   | met     |
| M5  | 复查尚未关闭的产品缺口和上轮测试失败。                                                                                   | 2026-11-26 的源码、51 套件及 4 个观察用例。                                                                                                                                        | F14 与 X11 本地通过，F2、F5–F9、B1 和 V6 继续跟踪。                                                                                                                  | met     |
| M6  | 闭环修复 F2、B1、F7、F6、F8、F9、F5 并验证回归与静态门禁。                                                               | 2026-11-28 的源码、25 套件（807 用例）、i18n/module/TS/colocated-test 门禁。                                                                                                       | 全部 7 项产品缺口在本地回归闭环，V6 实机验收保留待执行。                                                                                                             | met     |
| M7  | 基于最新本地代码独立复查原七项。                                                                                         | 2026-11-30 的 58 套件断言和 4 个观察用例。                                                                                                                                         | F2、B1、F5 本地通过，F6/F7、F8、F9 继续跟踪。                                                                                                                        | met     |
| M8  | 2026-12-09 复查遗留项、深挖新缺陷并对标 2026 年末行业优秀实践。                                                          | 2026-12-09 源码、22 套件（477 用例）、8 项行为探针与上游/厂商一手文档。                                                                                                            | 确认 F8 本地闭环、F6/F7 与 F9 仍打开；新增 F24–F28 实证缺陷与 F29–F35 能力缺口及分阶段路线。                                                                         | met     |
| M9  | 2026-12-09 修复全部 7 项实证缺陷（F6/F7、F9、F24–F28）并完成回归与静态门禁。                                             | 31 Jest 套件（689 用例）、sidecar 19 用例、4 项修复后探针、主仓/sidecar tsc、eslint、prettier、i18n 与 colocated-tests。                                                           | F6/F7、F9、F24、F25、F26、F28 本地全闭环，F27 完成 HITL 远端转发、移动角标与安全护栏（Radar/恢复同步表与写 RPC 留作 X16 残余）；V6 实机验收继续保留。                | met     |
| M10 | 2026-12-09 完成两轮只读 subagent 对抗性审查与 6 波次加固（A1–A6、B1–B8、C1–C4 及二轮 15 项深层缺陷）并通过全量本地门禁。 | 38 Jest 套件（814 用例）、sidecar 52 用例、Rust cognia-sidecar 161 用例、6 项对抗探针、主仓/sidecar tsc、eslint、prettier、i18n、colocated-tests、check-modules 与 static-export。 | 33 项对抗审查实证缺陷全部闭环且无新增静态门禁违规；明确保留 plan-tool-call.ts:454 既有契约、db.radarReports 加密迁移、X16 伴侣同步、X17 战略路线与 V6 实机验收边界。 | met     |
| M11 | 2026-12-10 经反向证伪交叉复查后完成 Wave 7 全量加固（含 3 项 Decision 隐私与凭据增强）并通过 44 套件回归与多语言门禁。   | 44 Jest 套件（987 用例，含 @cognia/redact 性能测试）、sidecar 53 用例、Rust 162 用例、6 项对抗探针、主仓/sidecar tsc、eslint、i18n 与 colocated-tests。                            | 所有已证实缺陷与 3 项 Decision 全部闭环，4 项高危回归陷阱均已提前规避并锁定回归用例；V6 实机验收与 X16/X17 继续作为独立边界跟踪。                                    | met     |

## Sources

- [OpenAI dots 入门](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot)
- [OpenAI dots 控制与隐私](https://help.openai.com/en/articles/20001529-dots-privacy-security-and-safety-faqs)
- [ChatGPT Scheduled Tasks](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt)
- [Claude Cowork 周期任务](https://support.claude.com/en/articles/13854387-schedule-recurring-tasks-in-claude-cowork)
- [Claude Cowork 跨端](https://support.claude.com/en/articles/15520349-use-claude-cowork-on-web-desktop-and-mobile)
- [OpenClaw 调度与恢复](https://docs.openclaw.ai/automation/cron-jobs/how-it-works)
- [OpenClaw 会话与身份](https://docs.openclaw.ai/concepts/session)
- [Gemini Tasks 授权](https://support.google.com/gemini/answer/18766567?hl=en)
- [Meta Muse](https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/)
- [OpenAI dots Tasks and Memory](https://learn.chatgpt.com/docs/dots/tasks-and-memory)
- [OpenAI dots Controls & Custom Rules](https://learn.chatgpt.com/docs/dots/controls)
- [Google Gemini Tasks & Workflows](https://support.google.com/gemini/answer/17094507?hl=en)
- [@cocal/google-calendar-mcp (npm)](https://www.npmjs.com/package/@cocal/google-calendar-mcp)
- [GongRzhe/Gmail-MCP-Server (GitHub)](https://github.com/GongRzhe/Gmail-MCP-Server)
- [Softeria/ms-365-mcp-server (GitHub)](https://github.com/Softeria/ms-365-mcp-server)
- [Softeria/ms-365-mcp-server PRESETS.md](https://github.com/Softeria/ms-365-mcp-server/blob/main/PRESETS.md)
- [Softeria/ms-365-mcp-server commit b34bb57 & issue #704](https://github.com/Softeria/ms-365-mcp-server/issues/704)
