# Cognia 工作流系统审查

- Status: verifying
- Lane: deep
- Created: 2026-11-18
- Updated: 2026-12-10
- Related: ADR-0011、ADR-0017、ADR-0061、ADR-0081、ADR-0136、ADR-0239、ADR-0250、ADR-0254

## 2026-12-10 工作流埋点复查

本轮按 Standard 审查本地 `dev` 的 `fb987c5115`。用户问的是工作流区域从用户与产品视角还差什么，以及业内做法。用户侧检查建图、试跑、正式运行、等待、故障定位、恢复与运营。产品侧检查首次价值、正式运行质量、复用和失败归因。决策依据为源码、可重跑的合成反例和官方文档。生产事件量、实际漏报率与用户行为分布待现场核对。

### 现状

- **运行诊断**已有版本和来源、排队回执、状态与步骤时间线、分支图、输入输出、重试和用量。运行详情支持用原版、当前部署或从失败步骤重跑。本机支持将历史数据带入隔离编辑器复现，并能显示日志截断、清理与离线快照状态。上轮的等待重试误报已在当前实现分支处理，等待等状态会跳转至新运行。见 [运行详情](../../components/workflow/runs/run-detail.tsx#L316)、[来源和血缘](../../components/workflow/runs/run-detail.tsx#L474)、[复现入口](../../components/workflow/runs/run-repro-dialog.tsx#L45)。
- **已有运营入口**包括库的近七日概览、单流程 Runs、审批待办、Scheduler 的注册健康与 missed-run、终态通知和死信。下一步适合把入口接起来并让异常能下钻。见 [Library 统计](../../lib/db/workflow-stats.ts#L44)、[Runs](../../components/workflow/runs/run-list.tsx#L110)、[审批视图](../../components/workflow/approvals/approvals-ops-view.tsx)、[调度来源](../../lib/scheduler/sources/workflow-source.ts#L249)、[跨端终态事件](../../lib/workflow/runtime/companion-run-events.ts#L78)。
- **产品事件**的 Workflow 分类目前只有四种。开始有 `runId` 和触发类型，成功有 `runId` 和耗时，失败可带错误码，取消生产调用只带 `runId`。通用 `app.screen.viewed` 可识别工作流路由，编辑器也会上报 `app.view.ready` 的打开耗时和就绪结果。两者都没有实例、模板或建图行动结果。行为遥测默认关闭，出口受授权和目的地配置控制。PostHog 以匿名 installation ID 发事件，适合在合格上报样本内按安装实例分析。见 [catalog](../../lib/telemetry/events/catalog.ts#L172)、[路由上报](../../lib/telemetry/app-session.ts#L57)、[编辑器就绪](../../app/(app)/workflows/editor/page.tsx#L59)、[授权](../../lib/telemetry/events/settings.ts#L35)、[上报身份](../../lib/telemetry/posthog-product.ts#L303)。

### 已复现的口径问题

| ID | 优先级 | 当前行为和影响 | 验收条件 |
| --- | --- | --- | --- |
| WT-01 | P1 | 有效异地 lease 只写 `cancelRequestedAt`，但两次请求就能为同一仍为 `running` 的 run 发两次 `cancelled`。已持久的 pending 调度失败可以没有对应的产品失败事件。见 [取消](../../lib/workflow/runtime/cancel-run.ts#L38)、[未启动终止](../../lib/workflow/runtime/run-queue.ts#L143)。 | 取消请求和取消终态各有语义。可重复请求、竞争终态、超时、未派发、恢复和 lease 转移均按权威状态对账。每个逻辑 run 只计一个终态。 |
| WT-02 | P1 | 等待后恢复的同一 run 在合成案例发两次 `started`。持久的运行跨越 60 秒，成功事件耗时为 0 毫秒，因为重新创建 logger 后从本次执行计时。编辑器草稿预览还能发送同形的成功事件。校验和准入异常也可能发 `started` 后紧接 `failed`。见 [编排开始](../../lib/workflow/runtime/orchestrator.ts#L618)、[准入异常](../../lib/workflow/runtime/orchestrator.ts#L439)、[logger](../../lib/workflow/runtime/event-log.ts#L272)。 | 逻辑 run 与执行 attempt 可区分。按已发布生产、草稿、子流程、重试等范围分析。端到端、排队、执行、等待分别计算，恢复后保留原始起点。 |
| WT-03 | P1 | 同一 run 可以独立采掉开始、保留成功。运行事件的 IndexedDB 事务失败时，产品事件可以已发给内存目的地。当前数值会受采样、授权和投递影响。产品事件携带 `runId` 仅支持做关联，现有实现没有按业务状态边缘去重。见 [采样](../../lib/telemetry/events/track-event.ts#L310)、[写入顺序](../../lib/workflow/runtime/event-log.ts#L277)。 | 按要分析的 run 或 cohort 采用一致采样与明确授权覆盖。用稳定事件身份做幂等。在受控环境对账持久状态与到达的事件，覆盖 DB 拒绝、进程重启和重复投递。 |
| WT-04 | P1 | 一次成功加一次等待，Runs 就显示 50% 成功率并显示零失败。库的七日成功率同样把非终态放入分母。Runs 无筛选时总计覆盖全历史，平均耗时和触发类型候选却取可见页。只改 limit 可使同一批数据的平均从 100 变成 500 毫秒，并让较旧的 Cron 类型出现。库还把未发布草稿计入「活跃工作流」，昨天开始且今天失败的 run 不计入「今日失败」。见 [Runs 查询](../../lib/db/workflows.ts#L778)、[七日统计](../../lib/db/workflow-stats.ts#L44)。 | 给成功、失败、取消、进行中各自计数，明示分母、窗口与生产范围。同一范围的统计和筛选候选不随翻页改变。按完成时间核对单列的「今日失败」，或明确标为「今日开始且已失败」。按已发布且启用定义「活跃」，或将现有统计标为「工作流总数」。 |

### 用户与产品缺口

| ID | 视角 | 缺口和优先交付 |
| --- | --- | --- |
| WT-05 | 用户，P1 | **没有 run 时也得查得到。** 现在单流程历史能查已有运行，Scheduler 可查部分定时问题。需要在工作流入口从最近一次触发看到已接收、去重、被拒、派发失败、排队、Host 不可用或已执行，并显示下一次计划与最近成功。先接已有 Cron 记录和 Webhook 准入回执，加入关联 ID。首验「Webhook 被拒或 Cron 未派发」也有原因可查，再验正常路径能下钻到 run。见 [Webhook 回执](../../lib/workflow/runtime/webhook-admission.ts#L78)、[准入状态](../../lib/workflow/runtime/execution-authority.ts#L374)、[Runs 路由](../../app/(app)/workflows/runs/route-body.tsx)。 |
| WT-06 | 用户，P2 | **找得到单条运行，还需要跨流程排障。** 现有列表按 workflowId、状态、时间和触发过滤，文本匹配 run ID 和触发类型。建议增加跨流程异常视图，按环境或运行位置、发布版本、失败阶段与原因筛选，下钻到步骤、关联运行、审批或重试，并显示分段耗时的 p50/p95。详情已有审批和成本相关数据，可复用。配对端详情当前禁用正式重跑，应在有完整权限和安全预检的 Host 入口完成恢复。见 [筛选契约](../../lib/workflow/runs/run-list-filter.ts#L12)、[配对端限制](../../components/workflow/runs/run-detail.tsx#L254)。 |
| WT-07 | 用户，P2 | **安全共享诊断。** 复现对话框可先脱敏，详情和列表 JSON 下载仍直接序列化行和事件，CSV 直接读错误消息。给予默认脱敏的支持包，保留原因码、版本、状态和日志完整性，显式标识含内容的导出。用合成账号、输入、输出、快照节点参数与错误文本检查产物。此处确认的是序列化边界，下载属于显式本地动作，生产包中具体内容需单独测试。见 [JSON/CSV 生成](../../lib/workflow/runs/run-export.ts#L31)、[详情下载](../../lib/workflow/runs/run-export.ts#L93)、[复现默认设置](../../components/workflow/runs/run-repro-dialog.tsx#L62)。 |
| WT-08 | 产品，P1 | **首个价值与复用漏斗缺失。** 当前数据能看到访问和少量运行边缘，难量化从进入、模板采用或自建、校验/保存、首次有效试跑、发布、首次正式产出到复用的流失。手动工作流与计划自动化应分别选择激活候选，例如「首个保存流程产出可用结果」与「首次真实触发并成功产出」。先采这些结果和失败分类，再验证激活与后续复用的关系。建议按入口、模板或自建、运行面做分组。连接同一创建旅程可考虑经审核的短期匿名 ID。见 [现有 catalog](../../lib/telemetry/events/catalog.ts#L172)。 |
| WT-09 | 产品与工程，P2 | **质量与成本缺少归因。** 本地 run 有触发、版本、`traceId` 和血缘，现有产品事件没有携带 admit/start/step/wait/resume/retry 的关联语义。需要按可枚举的入口、错误阶段、错误类别和节点族聚合，衡量生产终态成功率、触发受理率、P95 排队/执行/等待、恢复成功率、每个成功产出的费用。工程上以 sample trace 串联触发→准入→执行 Host→关键步骤，重试和异步交接保留关联。ID 用于事件/trace 查询，指标标签只用有限枚举。见 [durable run 字段](../../packages/plugin-contract/src/types/workflow/visual.ts#L1197)、[编排 trace ID](../../lib/workflow/runtime/orchestrator.ts#L282)、[OTLP LogRecord 构造](../../lib/telemetry/events/track-event.ts#L267)。 |

### 业内对照与建议口径

- **n8n** 的 Insights 单列生产执行和失败率，生产总执行排除手动与子流程，另有按流程可下钻的指标，平均运行时间明示包含等待。其执行诊断可把数据带回编辑器，失败时可按历史或当前版本重跑。Cognia 已有复现和版本重跑，优先补生产范围、等待分段和跨流程下钻。 [Insights](https://docs.n8n.io/administer/observe-and-log/track-usage-with-insights/) · [全部执行](https://docs.n8n.io/workflows/executions/all-executions/) · [在编辑器复现](https://docs.n8n.io/workflows/executions/debug/)
- **Zapier** 的 Classic Zap History 支持跨 Zap 按时间、名称、应用、目录、所有者及状态筛选，也能追查版本和 replay，并区分错误、等待干预、有意停止和自动重试。Cognia 可优先提供按版本、触发阶段和原因定位的异常视图。 [Zap History](https://help.zapier.com/hc/en-us/articles/8496291148685-View-and-manage-your-Zap-history) · [错误状态与排障](https://help.zapier.com/hc/en-us/articles/8496037690637-How-to-troubleshoot-errors-in-Zaps)
- **Temporal / OpenTelemetry** 使用可检索的状态、时间等字段找到执行，再借助上下文追踪跨组件因果。OpenTelemetry 建议用稳定 `error.type` 统一 span 与耗时指标的失败归因，并优先减少数据采集。Cognia 可复用现有 run ID 与 trace ID，用户内容留在受控诊断场景，产品事件保留枚举和数值即可。 [Temporal Visibility](https://docs.temporal.io/develop/typescript/platform/observability) · [上下文传播](https://opentelemetry.io/docs/concepts/context-propagation/) · [错误约定](https://opentelemetry.io/docs/specs/semconv/general/recording-errors/) · [敏感数据处理](https://opentelemetry.io/docs/security/handling-sensitive-data/)
- **Amplitude** 建议用可验证的首个价值结果定义激活，再测转化时间与留存关联。建议 Cognia 分开报告作者首次价值与自动化首次价值。首版可看首次价值中位耗时、七日首次价值率和激活后七日再次成功率。后台计划重复触发的复用量单列，参与上报的匿名安装实例是当前可用分母。 [激活定义和验证](https://amplitude.com/docs/data%2Fdata-assistant-user-solutions%2Factivation-event-audit) · [漏斗时间口径](https://amplitude.com/docs/analytics/charts/funnel-analysis/funnel-analysis-interpret)

优先恢复数据可信度，再接工作流触发诊断和首个价值漏斗，之后扩展运营总览和跨端 trace。首批可同时建立三个口径。执行成功率用生产成功数除以成功加执行失败，单列取消与未完结；触发受理率用已受理的唯一 occurrence 除以可观测唯一 occurrence，明确去重、主动跳过和拒绝；首次价值率按合格的新安装 cohort 计算，避免把测试预览、重复恢复、子流程完成直接当作激活。

### 验证边界

- 12 个既有 Jest 套件 161 项通过，覆盖运行列表/详情/复现/导出、事件日志、取消、队列、lease、采样和出口。8 个额外 Jest 探针均复现表中的当前行为。使用真实编排、统计查询、行为遥测入口和 fake-indexeddb，出口为内存，无远程上报。探针保留在本地 `.cache/evidence/workflow-telemetry-2026-12-10/workflow-telemetry.audit.test.ts`。重跑时临时复制到 `lib/workflow/runtime/`，通过 `pnpm test --runInBand --runTestsByPath` 运行。探针断言的是现状，修复时换成目标行为断言。
- 待补的自动化合同包括 Library 和 Runs 页分母与分页一致性、真实触发失败从事件入口下钻、Browser 与配对 Host 对账。已有 Browser 用例验证历史到详情和时间线重载，两者均未断言遥测。Chromium 定向运行退出 1，两例均在 `beforeEach` 的 `page.goto("/")` 超时 60 秒，开发服务器停在 `Compiling / ...`，没有进入工作流断言。随后改用 eager 启动配置预热首页，HTTP 请求 100 秒内仍无响应，预热命令退出 28。保留了两例的 trace、video 和两次服务日志。E2E 治理检查退出 0，12 项已登记债务。实际采集覆盖、真实 Tauri/Capacitor/Headless 配对、Scheduler/Webhook 生产投递、线上漏斗和数据偏差留作现场验证。

## 2026-12-10 工作流埋点对抗性审查

复查基线 `fb987c5115`。审查合同是同一逻辑运行的触发、准入、执行尝试、终态和产品事件能对账，用户可识别历史完整性，事件遵守目的地授权。三个独立审查分别检查执行链、用户与产品表面、采集出口。主会话重读命中的生产分支，用合成夹具复测反例。用户选择本轮独立审查，无额外跨模型复核。

### 新增发现

| ID | 优先级 | 反例和影响 | 修复验收 |
| --- | --- | --- | --- |
| WTA-01 | P1 · 合成出口复现 | **合格 PostHog 配置可在发送前丢整批。** 19、20、47 字符的合成公开 `phc_` token 都通过验证。19 字符触发一次模拟传输，20 和 47 字符均在本机报 `PostHog payload rejected by privacy gate`，传输回调为零。请求封套的 `api_key` 命中通用凭据规则。Renderer 与 Brain 共用 sender。见 [公开令牌契约](../../docs/content/docs/en/adr/0074-otel-native-telemetry.md#L68)、[sender](../../lib/telemetry/posthog-product.ts#L385)、[凭据规则](../../packages/redact/src/index.ts#L204)。 | 用当前真实扫描器测试与正式配置同形的合成 token。仅把严格验证的公开协议凭证与待扫描事件 body 分开，继续拒绝事件属性里的敏感字段、异常文本和私有凭证。 |
| WTA-02 | P1 · 合成出口复现 | **关闭 Workflow 分类时，退避中的旧批次仍会重试。** 模拟首次 POST 返回 503 后关闭 Workflow，第二次传输回调仍收到同一 UUID，新事件已被挡住。总开关与 Brain 远程授权撤回两组对照都阻止了重试。见 [策略订阅](../../lib/telemetry/events/track-event.ts#L105)、[重试](../../lib/telemetry/posthog-product.ts#L410)。 | 关分类后，尚未发出的 Workflow 事件在排队、重试、分包各阶段失效。混合批中仍授权的类别继续交付。覆盖 managed、BYO、Brain 和在途取消。 |
| WTA-03 | P2 · 合成出口复现 | **Brain 的 host/token 可来自不同配置对。** 只配置 Brain host、只给默认公开配置 token，启用远程授权后，两项交叉拼接进入同一次模拟传输。ADR 记的是成对回退。关闭远程授权时传输回调为零。见 [目的地解析](../../lib/headless/runtimes/behavior-telemetry.ts#L128)、[ADR 配置说明](../../docs/content/docs/en/adr/0074-otel-native-telemetry.md#L75)。 | 用完整的 Brain 配置对，或明确选用完整的默认配置对。部分配置应显示具体错误。用双方只填一个字段的夹具验证出口、授权、状态和日志。 |
| WTA-04 | P1 · 编排与 DB 复现 | **草稿排队回执与持久状态冲突。** 草稿入口返回 `pending`，但写入 `running + queuedAt`。队列只查 `pending`，原活动槽释放后，该行仍不进队列，也没有开始事件，并会占用活动容量。见 [草稿排队分支](../../lib/workflow/runtime/orchestrator.ts#L423)、[队列发现和提升](../../lib/workflow/runtime/run-queue.ts#L80)。 | 并发限额为 1 时从正常草稿入口发起 A、B。B 在 A 结束前呈现已排队且无节点执行，A 结束后 B 自动开始一次。对账 UI、DB、事件和槽位。 |
| WTA-05 | P1 · 编排与 DB 复现 | **正式运行的幂等重投可提前解除排队。** A 占满槽位，B 正常排队。以同一 key 重投 B，仍复用同一个 run ID，却把 B 当作启动前崩溃进行恢复。B 在 A 仍为 `running` 时已执行成功并写开始和完成事件。见 [正式排队](../../lib/workflow/runtime/execution-authority.ts#L548)、[重投恢复](../../lib/workflow/runtime/execution-authority.ts#L827)、[有既存行时的容量检查](../../lib/workflow/runtime/orchestrator.ts#L423)。 | 同 key 重投应返回同一排队状态，保留 FIFO，B 在容量释放前零节点执行。另验已受理但未进队列的真崩溃恢复。 |
| WTA-06 | P1 · 组件、DB 与导出复现 | **运行日志明明缺失，详情和导出会当成完整。** 本机同一条 Dexie collection 先调用 `limit(2000)` 再 `count()`，2,001 条的真实总数被算成 2,000。无缺失提示或加载按钮，首段只显示 1.5K token、估算 $0.020，遗漏第 2,001 条中的 $0.080。配对模拟 Host 返回已清理 47 条的终态行和零条事件，详情无提示，实际 JSON 标 `completeness: complete`。预算还可把已清理事件的空输入汇总为 $0。见 [本机读取](../../components/workflow/runs/run-detail.tsx#L84)、[完整性分支](../../components/workflow/runs/run-detail.tsx#L170)、[费用汇总](../../components/workflow/runs/run-detail.tsx#L281)、[预算汇总](../../lib/workflow/runs/budget-summary.ts#L49)。 | 2,001 条事件显示截断且能取齐。已清理和离线状态保留到 UI 和导出。单次总费用用已保存的完整汇总，部分或不可用时明确标记。 |
| WTA-07 | P1 · 调度映射和汇总复现 | **Scheduler 14 天看板的样本范围受来源与数量影响。** 一次 Cron 成功加一次草稿失败可得 50%。200 条较新的成功可遮掉窗口内较早的失败，低频计划详情也可找不到记录。看板聚合还直接读取未按当前项目范围过滤的 recent runs。见 [Workflow 来源](../../lib/scheduler/sources/workflow-source.ts#L278)、[读取上限](../../hooks/scheduler/use-unified-recent-runs.ts#L26)、[看板聚合](../../app/(app)/scheduler/route-body.tsx#L239)。 | 用明确的阶段、当前作用域和时间窗口先筛选再聚合，显示是否只看最新样本。200 条以上的窗口、跨工作区草稿和低频计划都有对照。 |
| WTA-08 | P2 · Scheduler 归属复现 | **计划详情漏掉自己的 Run now。** 该动作写 `trigger.manual` 且把 trigger ID 放进 payload。映射只把顶层 ID 存在的 Cron 归给计划，计划详情按计划 ID 过滤。探针得到 Cron 的 `workflow:wf:cron` 和手动运行的 `workflow:wf`。见 [Run now](../../lib/scheduler/sources/workflow-source.ts#L263)、[归属映射](../../lib/scheduler/sources/run-mappers.ts#L52)、[详情筛选](../../app/(app)/scheduler/route-body.tsx#L323)。 | 同一计划的 Run now 和到点触发均可被该计划查到，使用独立来源维度区分两者。 |
| WTA-09 | P2 · DB 复现，刷新为源码确认 | **Library 缓存可串到另一个 Host 数据目标。** 同一进程从 Host A 切到空的 Host B，一秒后仍读出 A 的 1 次运行，超过 TTL 并重新查询才读到 0。Library 组件只在挂载查询一次，30 秒 TTL 不会自动刷新界面。Runs 的最近时间窗也绑定页面挂载时刻。见 [全局缓存](../../lib/db/workflow-stats.ts#L29)、[库挂载读取](../../components/workflow/library/library-stat-bar.tsx#L21)、[Runs 时间锚点](../../components/workflow/runs/run-list.tsx#L147)。 | 缓存按数据库与激活 epoch 隔离。保持页面打开时，新终态和跨时间窗口边界能更新对应数字。 |
| WTA-10 | P2 · 行为出口与身份解析复现 | **首次可观测用户有系统性缺口。** 首次启动关闭遥测仍会消耗 `firstLaunch`，后来首次获准发送时是 `false`。Settings 和旧 ADR 还写产品与 AI 遥测共享 ID，运行时代码实际刻意分别生成。浏览器阻止持久化时产品 ID 可轮换。见 [首启标识](../../lib/telemetry/app-session.ts#L27)、[授权](../../lib/telemetry/events/track-event.ts#L304)、[身份解析](../../lib/logging/observability-runtime.ts#L66)、[设置提示](../../i18n/messages/en/logging.json#L745)。 | 采用「首次满足授权条件并观察到的工作流访问」作为可描述的 cohort，早于观测的历史保留未知。设置与 ADR 如实说明 ID 的隔离和覆盖条件。 |
| WTA-11 | P2 · 源码与本地合成导出 | **表面名称需要说明覆盖边界。** Settings → Workflows → Audit 只查询工具名以 workflow 开头的 MCP 审计记录，空状态描述的是将来的运行、步骤、凭据和触发审计。当前默认 JSON 下载保留触发载荷、节点参数和步骤输出，CSV 保留原错误文本，探针只创建本地 Blob。另一个可观察边界是 PostHog 设置页的测试事件在采样率为零时仍会发给已启用本地和通用 OTLP 目的地。见 [Workflow Audit](../../components/settings/workflows/tabs/audit-tab.tsx#L25)、[下载](../../lib/workflow/runs/run-export.ts#L63)、[投递探针及通用 fan-out](../../lib/telemetry/events/track-event.ts#L310)。 | 明示审计实际来源、完整性与导出内容范围。支持包使用脱敏默认值。若投递测试意在验证 PostHog，明确限制目的地或让界面显示实际触达的全部目的地。 |
| WTA-12 | P1 · 受控 lease 竞争复现 | **旧执行者可在新 owner 已成功后重复记账，并向调用方返回旧输出。** 在旧 executor heartbeat 前注入接管方已提交的成功行与事件，再放行旧 executor。DB 保留接管方结果，旧 executor 返回自己的 `{}`，追加第二个 `run_completed`。终态分支先于 lease fence 返回，成功路径只看状态。正式流程的 fan-out 位于同一成功路径，跨 Host 实际双发待验。见 [终态与 fence 顺序](../../lib/workflow/runtime/orchestrator.ts#L538)、[成功收尾](../../lib/workflow/runtime/orchestrator.ts#L1580)。 | 状态提交需要区分本次赢得写入、已被另一 owner 终止、旧 lease 被拦截。只允许赢得状态切换的执行者发终态与 downstream，重读返回权威输出。 |
| WTA-13 | P1 · 正式准入与配额复现 | **已取消的 App 排队 run 继续占用 App 并发额度。** 本机正式排队的 App run 被取消后，`workflowRuns` 为 `cancelled`、任务容量为 0/0，但其 `workflowInvocations` 仍为 `admitted`。配额为 1 时，新 key 被拒绝 `concurrency_exhausted`。见 [正式排队无 driver](../../lib/workflow/runtime/execution-authority.ts#L593)、[取消只改运行行](../../lib/workflow/runtime/cancel-run.ts#L38)、[App 配额](../../lib/workflow/apps/quota-service.ts#L49)。 | 在正式端到端路径中取消未开始的 run，原 invocation 与 run 同步终结并释放配额。覆盖用户取消、未派发失败、重复请求和重启。 |

### 对上轮结论的裁定

- **WT-01 / WT-02 成立，状态不对称比原报告更严重。** 异地取消请求能重复发「已取消」。直接传入已 abort 的 caller signal 可持久终止为 `cancelled`，只发开始事件。无效新草稿则会发 `started` 与 `failed`，但没有任何 `workflowRuns` 行。已有 admission receipt、主运行行、日志与插件生命周期的语义分别保留。当前四个产品事件不宜直接当作生产执行结果。见 [校验早退](../../lib/workflow/runtime/orchestrator.ts#L236)、[终态收尾](../../lib/workflow/runtime/orchestrator.ts#L523)。
- **WT-03 成立，验收需更细。** 已复现采样切断 start/completed。当前通用 sampler 给 key 加事件名且用进程随机 salt，直接传同一个 run ID 仍不能保证跨事件、跨进程同一采样决定。事件日志事务失败时可已投递到模拟目的地，与主运行行是否先提交是不同问题。若要按错误分类扩展产品字段，应验收枚举及默认未知桶。合成任意 `errorCode` 文本能通过当前泛型字符串校验和字段名规则，尚未定位到真实 producer 传这一类原文。见 [sampler](../../lib/telemetry/events/track-event.ts#L68)、[采样 key](../../lib/telemetry/events/track-event.ts#L313)、[属性筛选](../../lib/telemetry/posthog-product.ts#L82)。
- **WT-05 / WT-06 收窄。** 已有 Settings → Workflows → Runs 跨流程最近 50 条、`/agent-runs` 类型、状态和来源过滤、Job Center 执行监视。需要在现有入口补发布版本、运行位置、错误阶段和可验证的触发归属。已知 Workflow 的签名/准入拒绝与未知路由的匿名平台统计应各用适当归属，防止把未知路由生造为某个用户工作流的失败。见 [跨流程 Runs](../../components/settings/workflows/tabs/runs-tab.tsx#L32)、[Agent Runs](../../app/(app)/agent-runs/page.tsx#L38)、[Webhook 入口](../../crates/cognia-scheduling/src/workflow/triggers/webhook_router.rs#L745)。
- **WT-08 / WT-09 调整目标和复用点。** 落地首个可观测 cohort 后才谈激活率。Settings → Subscription → Usage 已能按 Workflow 来源聚合，分支决策也已有治理条目。可复用数据来做单次、按版本及阶段的归因。运行状态 `succeeded` 只可作为首次价值的候选代理，审查未验证用户是否消费了产物。见 [Usage 来源](../../components/settings/subscription/tabs/usage-tab.tsx#L846)、[分支治理记录](../../lib/governance/producers/workflow.ts#L75)。

优先批次一处理已接受配置的可达性、撤权与目的地隔离。批次二修队列与权威状态，保证同一 occurrence 和 run 能对账。批次三修 Scheduler 范围、历史完整性和费用显示，再接首个价值漏斗。当前只做审查，修复与真实验收另行执行。

### 验证

- 主会话定向 Jest 7 个套件、103 项通过，含 5 个反例断言。独立现有套件用于回归交叉，编排与统计用 fake-indexeddb，配对历史用模拟 Host，导出读实际 Blob。
- 额外的 queue 套件 6 项通过，覆盖两条排队异常、两种取消计数、lease 竞争、App 配额。4 组 Scheduler/产品探针，两份真实源码与内存/模拟传输的 Node 探针。未使用真实 token 或账号。探针与命令在本地 `.cache/evidence/workflow-telemetry-2026-12-10/adversarial/`。调度与产品探针用 `pnpm exec tsx <目录>/product/product-probes.ts`，两份出口探针分别用 `node <目录>/data/behavior-probe.cjs` 和 `node <目录>/data/workflow-probe.cjs`。队列用 `pnpm test -- --config <目录>/queue/jest.config.mjs --runInBand`。仓库内新建 Jest 缓存曾报 `ENOSPC`，复用独立审查的原缓存重跑退出 0。主会话两个临时 Jest 文件重跑方法同上轮，分别放到 `components/workflow/runs/` 和 `lib/workflow/runtime/`。
- 正式 PostHog、三端壳、配对真实流程、生产流量与故障发生频率待验证。两次 Chromium 启动失败仍见上轮 V21。只读审查没有重跑全仓类型或构建。

## 2026-12-10 工作流状态机复查

基线为 `fb987c5115`。三个有限 TLA+ 模型分别覆盖排队与执行归属、产品事件采集投递、日志与 Scheduler 读取模型。TLC 对现状探索 74 个状态和 103 条迁移。26 条业务不变量中 22 条有最短反例、4 条成立。同一缺陷可破坏多条规则。守卫对照探索 70 个状态和 99 条迁移，26 条均成立。正式代码未变。模型为有限回放，终止状态存在自环，普通死锁检查不覆盖生产队列的前进性。

**WTA-14 · P1 · App 人工等待的并发口径随执行位置变化。** 首次本机请求的工作流 run 进入 `waiting`，逻辑容量仍占一个 active，`driveInvocation` 已把调用账本写为 `completed`。工作流并发设为 2，App 并发设为 1，换幂等键的第二个请求可被受理并成功，原 run 仍在等待。跨 Host 对照中，模拟 Host 返回 `waiting`，来源 Host 留下账本 `running`，第二个请求被拒绝 `concurrency_exhausted`。这与 WTA-13 的已取消仍占额度形成两种独立的账本漂移。建议确认等待计入 App 配额的契约，并令本机及跨 Host 使用同一规则，再按终态释放额度。见 [本机账本](../../lib/workflow/runtime/execution-authority.ts#L763)、[跨 Host 账本](../../lib/workflow/apps/app-run-placement.ts#L602)、[配额计数](../../lib/workflow/apps/quota-service.ts#L49)。

其他反例归并到原编号。执行模型复核 WT-01/02、WTA-04/05/12/13。投递模型复核 WT-02/03、WTA-01/02/03/10。读取模型复核 WT-04、WTA-06/07/08/09。草稿与正式成功无法用现有事件形状分组，模型计算的是假如直接将该事件汇总为生产成功会产生的误计。首次授权后首个可观察访问和已完成执行成功率用的是候选产品口径。UI 能力建设、成本真实数据、生产投递和真实双进程竞争留在各自的验收中。

执行 7 项隔离 Jest 探针、跨 Host 等待 1 项定向探针、历史和遥测 13 项重放检查通过。两种授权和采样方向及 Scheduler 四组产品探针也完成重跑。实验在浏览器组件夹具、合成数据库、受控租约及模拟传输执行。模型、Mermaid、每条规则的编号最短路径、重生成命令和日志保存于本次 Codex 可视化目录下的 `workflow-statecharts/`。

## 2026-12-02 工作流功能、UI/UX 与性能复查

基线为 `c9157b4f8e3c5dfb87f496062db279d192a9a889`。本轮聚焦 Visual Workflows 的建图、预览、发布、投递、运行诊断和历史管理。下面的发现是当前基线的增量。旧审查的 26 项已有修复记录，按真实进程、配对和外部投递验收追踪其剩余风险。 完成时复核到 `5b8abe129c`。期间的并行提交包含 Chat Composer 工作流会话工具栏调整，审查的 Visual Workflows 编辑器、准入、运行历史和存储源文件没有版本变动。

### 已有能力

| 用户阶段   | 当前能力                                                                                            |
| ---------- | --------------------------------------------------------------------------------------------------- |
| 搭建与试跑 | 画布、模板、分组、快捷键、问题定位、Copilot 提案、单步和局部试跑、输入输出与 pin 数据               |
| 发布与复用 | 不可变版本、生产部署指针、版本历史与回滚、类型化接口、子流程依赖锁、Skill/Playbook 联动             |
| 触发与运行 | 本机和配对 Host 放置、Cron/事件/Webhook、幂等准入、人机等待、重试、取消协议、运行回放、Workflow App |
| 诊断与治理 | Run 图、步骤重试/循环轨迹、Token 和费用、死信、交接、Workflow App 发布质量门、Eval 工作流目标       |

当前源码确认启动恢复按持久行重建触发和发布绑定，草稿预览不向正式完成订阅扇出。后续 Scheduler 提交补了注册健康、补跑结果和 missed-run 策略（`1ff7b95842`、`91345118cc`）。当前 editor 已有按帧订阅隔离、非受控相机、拖动历史合并、按图规模调整渲染。依据见 `lib/workflow/runtime/resume-controller.ts`、`lib/workflow/runtime/orchestrator.ts:160`、`components/workflow/editor/flow-canvas.tsx:154` 和 `lib/workflow/editor/performance-tier.ts`。

### 缺陷与 UI/UX

P1 表示可能丢失工作或运行态。P2 表示错误反馈、入口歧义、联动或规模化体验问题。组件探针使用合成数据。

| ID     | 优先级与证据           | 发现与验收                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------ | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R02-01 | P1，组件与 DB 探针复现 | **清空历史可删除运行中的记录和事件，立即释放并发槽。** 限额 1 时，运行中的合成记录本来阻止准入，用户确认 Clear History 后记录与事件消失，容量检查成功。单删、批量和清空均无终态保护。启动恢复要求原运行行和事件，因而如果删除后仍无运行行，启动扫描会跳过。实际运行重叠和原生恢复仍需惰性执行器与真实进程验收。修复验收覆盖 running、pending、waiting、paused，取消结束后方可清除。见 `components/workflow/runs/run-list.tsx:164`、`lib/db/workflows.ts:575`、`lib/workflow/runtime/run-admission.ts:22`、`lib/workflow/runtime/resume-controller.ts:197`。                                                 |
| R02-02 | P1，组件探针复现       | **自动排版结果可覆盖期间的编辑。** 桌面操作捕获整个节点/边快照，异步布局完成后，用旧节点数组调用 `setNodes`。用可控布局 Promise 暂停排版，复现新加节点在结果返回时消失。改参数、删节点和连边是同一旧快照写入的源码推导。移动端目前对最新节点集合应用坐标，仍需验证过期坐标。见 `components/workflow/editor/canvas.tsx:810` 和 `components/mobile/workflow/editor/mobile-editor-topbar.tsx:171`。                                                                                                                                                                                                            |
| R02-03 | P2，组件探针复现       | **等待审批被报成失败，重试后没有跳转到新运行。** Run Detail 的重试只给 succeeded 走成功分支，其余统一失败。注入 `waiting` 复现错误提示及无跳转。历史列表和桌面画布有同型分支，属于源码证据。应从准入开始展示 runId，按排队、正在运行、审批/输入等待、取消和终态给消息与定位。见 `components/workflow/runs/run-detail.tsx:204`、`components/workflow/runs/run-list.tsx:167`、`components/workflow/editor/canvas.tsx:579`、`lib/workflow/runtime/orchestrator.ts:1312`。                                                                                                                                      |
| R02-04 | P2，DB 探针复现        | **批量删除漏写同步墓碑。** 同一库中单删产生 `workflowRuns` 墓碑，批删没有，清空也有墓碑。配对端旧行能否长期残留需按真实同步周期验证。验收覆盖单删、批删、清空及离线重连。见 `lib/db/workflows.ts:575` 和 `lib/data-governance/table-catalog.ts:1000`。                                                                                                                                                                                                                                                                                                                                                      |
| R02-05 | P2，源码确认           | **同一个 Run 字样在不同入口执行的东西不同。** 桌面编辑器工具栏展示 Saved/Unsaved 和 Run，实际运行草稿并使用 pin。工作流库有发布指针时走部署和 Host 放置，否则走本机草稿。库的成功提示会合并启动与交接，未提供同移动端 started 状态一样的 runId 链接。建议明确标注草稿预览和运行已发布版本，显示 Host、版本和凭据预检结果，并让受理结果可点开。验收用发布 v1、编辑 v2 的同一流程从不同入口发起。见 `components/workflow/editor/toolbar.tsx:162`、`components/workflow/editor/canvas.tsx:579`、`components/workflow/library/workflow-run-dialog.tsx:89`、`components/mobile/workflow/use-library-run.ts:33`。 |

### 性能

| ID     | 证据                            | 发现与验收                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------ | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R02-06 | Chromium 隔离微基准             | **运行列表只在渲染时截取 50 条。** `toArray` 先读取全部运行行及其快照，随后做筛选和统计。10,000 条样本的全读及默认统计为 198.4 ms，直接读取同索引首 50 条为 1.7 ms。建议用索引分页和轻量列表数据，保持筛选、统计、导出覆盖实际匹配集。见 `components/workflow/runs/run-list.tsx:102`、`:127`。                                                                                                                             |
| R02-07 | Chromium 隔离微基准             | **准入在写事务里遍历该流程的所有历史运行。** 当前按 workflowId 找行后 JS 过滤活跃状态。10,000 条样本耗时 223.7 ms，用现有 `[workflowId+status]` 对四个活跃状态计数的对照为 0.4 ms。两个查询在数据中都返回 1。验收需保留同一事务的并发原子性，验证正式运行、预览、同一运行恢复和旧数据。见 `lib/workflow/runtime/run-admission.ts:17`、`lib/workflow/runtime/execution-authority.ts:502`、`lib/db/schema.ts:522`。          |
| R02-08 | 源码确认，耗时未测              | **详情页对子运行的查询跨全库，长日志仍会线性增长。** 每次详情页读整个 `workflowRuns` 再按 parentRunId 查子运行。单次运行在本地读全部事件，配对读取分页但持续累积到前端。建议为 lineage、摘要和事件分页分别定读取范围，三者分别做基准。现有事件尾部合并写入和配对分页可复用。见 `components/workflow/runs/run-detail.tsx:67`、`:190`、`hooks/workflow/use-host-run-events.ts:86`、`lib/workflow/runtime/event-log.ts:102`。 |
| R02-09 | Chromium 隔离微基准，反证有范围 | **稀疏图未显示自动排版是首要性能瓶颈。** 100/300/500 节点的已预热 ELK 中位数分别为 13.5/25.8/40.8 ms，未观测到至少 50 ms 的主线程 Long Task。当前使用 `elk.bundled.js` 默认实例。先修排版与编辑的竞态，另用密集图、慢设备和真实画布测拖动帧、提交耗时和布局阻塞，再决定 Worker 投入。见 `lib/workflow/editor/auto-layout.ts:56`。                                                                                          |

微基准为 Apple M4 Pro 与 Playwright Chromium `158.0.8127.18`，隔离 origin、真实 IndexedDB/Dexie，人工构造运行行每条约 4 KiB 字符串快照，1 次预热、6 次采样取中位数，交替对照执行顺序。布局是 10 条互不相交的分层链，每档 1 次预热加 4 次采样，使用仓库 `autoLayout`。不包含整页渲染、首开、真实 provider、真实 Host I/O、Tauri/移动端、真实产品流量分布。建议在真实生命周期分开量 trigger→admission、admission→first step、步骤执行与持久化。运行列表对照仅测首屏读取，完整筛选和统计功能需要另做查询和验收。

| 单流程运行记录 | 全读与统计 | 首 50 行读取 | 当前容量查询 | 活跃状态索引对照 |
| -------------- | ---------: | -----------: | -----------: | ---------------: |
| 1,000          |    27.0 ms |       1.6 ms |      27.6 ms |           0.6 ms |
| 5,000          |   112.8 ms |       1.5 ms |     125.3 ms |           0.6 ms |
| 10,000         |   198.4 ms |       1.7 ms |     223.7 ms |           0.4 ms |

### 功能缺口与业内对照

| 建议能力                   | Cognia 已有与缺口                                                                                                                                                                                                                 | 可借鉴实践                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 从失败运行进入编辑并复现   | 已有 Run Trace、Last Run、pin、局部运行和正式重跑。缺从某条历史用例直接选取输入、确认脱敏并打开隔离预览的连接，建议复用现有 pin，并展示源运行、原版本及当前草稿的区别。                                                           | n8n 从历史执行复制测试数据并 pin，Dify 能改变量后只跑下游。[n8n Debug executions](https://docs.n8n.io/build/understand-workflows/understand-executions/debug-executions.md) · [Dify Variable Inspector](https://docs.dify.ai/en/cloud/use-dify/debug/variable-inspect)                                                                                                    |
| 工作流发布前验证与环境晋升 | 通用发布已有图校验、版本、依赖锁、回滚，Workflow App 已有版本级质量门，Eval 可指定工作流版本。通用发布仍直设 production，缺工作流级 staging、环境绑定和生产晋升入口。先把候选版本、目标 Host 凭据与样例测试结果展示在发布决策中。 | GitHub Actions 将环境审批、分支、变量/密钥与发布绑定。n8n 用样例和期望输出衡量模型或提示词变更。[GitHub deployment environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments) · [n8n workflow evaluations](https://docs.n8n.io/build/integrate-ai/test-and-improve-ai-workflows/understand-why-to-test.md)            |
| 过载决策和运行收据         | 已有持久准入、工作流限额、远端移交队列与 Scheduler 补跑策略。当前本地准入满载返回拒绝，常规发布设置缺显式的按工作流排队或拒绝策略。建议统一可见的 admission/queue/host/terminal 信息，按需提供有界队列与出队取消。                | Prefect 在部署层明确 `ENQUEUE` / `CANCEL_NEW`，等待并发槽是可见状态。[Prefect deployments](https://www.prefect.io/docs/v3/concepts/deployments#concurrency-limiting)                                                                                                                                                                                                      |
| 可恢复历史与生命周期策略   | 已有 60 天过期的已完成步骤事件清理、手动清除、运行快照和导出。新鲜/已裁剪的日志需给可识别的状态，保留策略应避免误删活动运行、等待审批和用于恢复的数据。可提供按成功/失败、元数据/详细输入输出分层的工作流策略。                   | n8n 允许分别选择成功、失败、手动日志留存和 pruning。Temporal 从事件历史重建运行状态，外部 Activity 重试使用稳定操作身份做幂等。[n8n execution data](https://docs.n8n.io/deploy/host-n8n/configure-n8n/scaling/manage-execution-data.md) · [Temporal Tasks](https://docs.temporal.io/tasks) · [Temporal Activity Definition](https://docs.temporal.io/activity-definition) |
| 画布的性能回归基准         | 已有视口裁剪、相机与订阅隔离。补以稀疏/密集图、打开 Inspector、选中、拖动、缩放、布局的 Chromium/WebView 采样。                                                                                                                   | React Flow 建议窄订阅、稳定 props，并说明可见元素渲染本身有开销，适合结合规模测量。[React Flow Performance](https://reactflow.dev/learn/advanced-use/performance) · [React Flow API](https://reactflow.dev/api-reference/react-flow#onlyrendervisibleelements)                                                                                                            |

### 排期与验证边界

1. **先保住运行态和编辑态。** 保护活动记录，统一删除、取消和墓碑语义。排版应用前比对编辑版本或只对当前匹配节点合并坐标。用取消/审批/重启、排版期间连续编辑的反例验收。
2. **统一运行入口与反馈。** 区分预览和发布，受理时展示 runId、版本、Host；将“等待人处理”接到已有待办与运行详情。用 v1/v2 和 approval/wait/cancel 矩阵验证。
3. **把历史读取和准入成本从已结束运行数中拆开。** 先使用既有容量索引，并为 Runs 首页和详情页做有界查询。采集 1,000/5,000/10,000 记录下的 p50、p95 和结果等价性。
4. **扩展可复现调试与发布。** 先打通历史样例到编辑器及候选版本 Eval，再按团队发布需求加入 staging 和过载队列策略。使用账户隔离和模拟副作用的端到端样例验收。

- Jest 定向回归通过，8 套件、336 项。4 项组件/DB 反例通过，断言的是当前问题可触发。探针与基准脚本在本地 `.cache/workflow-audit/`。
- 标准 Chromium E2E 的 dev preflight 因 `Plugin artifact contract: Host authoring kit ABI; regenerate and validate the kit before updating its pin mismatch` 停止。以直接 Next dev 诊断，首个用例在进入首页的 beforeEach 超时（1 失败、4 未运行），后续单独请求才返回 HTTP 200。没有取得可用的完整编辑器浏览器验收。
- 仍需真实 Tauri 强杀恢复、双 Host 配对同步、移动设备、真实负载分布、密图渲染以及外部投递。本轮依据是现有定向测试、隔离探针、当前源码和主来源，未改变产品代码。

## 2026-12-02 工作流对抗性审查

本轮新增 13 项，其中 11 项有隔离反例或测量、2 项有源码证据。验证基线为 `5b8abe129c`。审查期间更新到 `ba57c46458`，对应提交属于 Team Files，所查工作流实现没有变动。复查从此前的 26 项和 R02-01 至 R02-09 中去重。对同一问题保留用户可观察的不同结果，例如已发生租约转移时，旧执行器既可能写错运行终态，也可能持久取消新执行器仍需使用的审批。

### 运行、调度与发布

| ID     | 优先级与证据                   | 反例、边界与回归验收                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ADV-01 | P1，运行器与存储探针           | **租约已经转移，旧执行器仍能提交终态并抹掉新租约。** 用惰性步骤暂停旧执行器，调用真实 `claimRunLease`，以过期后的时刻让另一个 owner 接管。在旧执行器收到下一次心跳前放行，旧进程返回 succeeded，新 lease 消失。既有回归主动触发失租回调，覆盖的是较晚的窗口。验收要在同一事务中核对当前 owner/代次，避免旧执行器提交状态和发布完成事件。真实并行进程未验。见 `lib/workflow/runtime/orchestrator.ts:424`、`:1280`、`lib/workflow/runtime/run-lease.ts:51`。                     |
| ADV-02 | P1，运行器与审批存储探针       | **租约移交会把仍待处理的审批取消。** 通过真实运行器建立审批，给新 owner 接管并触发旧 owner 的失租回调。运行行仍是 running、无取消标记，审批变为 cancelled，随后批准返回 `already-decided`。等待层把任何本地 abort 都持久化为用户取消。验收让旧 owner 退出等待，保持同一审批可由新 owner 继续。见 `lib/workflow/runtime/orchestrator.ts:519`、`lib/workflow/nodes/actions/approval.ts:122`、`lib/workflow/runtime/waitpoint-repository.ts:98`。                                 |
| ADV-03 | P1，Cron 和存储探针            | **Cron 补跑先推进游标，暂时准入失败会吞掉后续时隙。** 在 `bounded-all` 的 3 个补跑时隙中，让第一个 dispatch 抛错。已持久化的补跑摘要含全部 3 个时隙，读取新记录再跑对账时实际尝试 0 次。实时触发桥接路径同样先更新游标再串行派发，属于源码证据。验收用准入失败、进程退出、取消补跑和恢复后再次对账检查逐时隙受理。见 `lib/workflow/runtime/cron-catchup.ts:389`、`:539`、`lib/workflow/runtime/trigger-bridge.ts:102`。                                                        |
| ADV-04 | P1，真实应用发布与版本存储探针 | **版本管理允许删除仍被线上 Workflow App 锁定的子流程版本。** 真正发布父 App 并将子流程从 v1 发布到 v2，父 release 保持 v1 锁。子流程版本页判定 v1 可删，删除后原本可解析的锁抛出 `points to an invalid version`。版本详情只检索当前子流程的 App release，漏掉其他工作流的锁。验收覆盖直接、嵌套锁和并发发布/删除。实际外部 App 请求未发出。见 `lib/workflow/versioning/version-workbench.ts:74`、`:158`、`lib/db/workflow-apps.ts:514`、`lib/db/workflow-deployments.ts:110`。 |
| ADV-05 | P1，源码确认                   | **取消得到确认后，忽略信号的节点仍可能写入。** 取消先落终态，步骤包装层收到 abort 后立即结束，底层 Promise 可继续。内置 Twin 粘贴导入在哈希、建 source、建 job 之间无取消检查。只验证了该调用链，还需在 hash 或仓储边界阻塞后调用真实取消，再释放，检查是否仍建 source/job。见 `lib/workflow/runtime/cancel-run.ts:37`、`lib/workflow/runtime/step-executor.ts:479`、`:592`、`lib/workflow/nodes/integrations/index.ts:157`。                                                  |

### 编辑、运行历史与性能

| ID     | 优先级与证据                    | 反例、边界与回归验收                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADV-06 | P1，两个编辑器 store 与 DB 探针 | **并行编辑会互相覆盖，两边仍显示已保存。** 两个 store 从同版打开，A 改标题并保存，B 仅增节点后保存。最终保留节点，标题回到最初值，两边的 dirty 均为 false。原先的 editRevision 仅防止同一个 store 在保存期间继续编辑。验收应对数据库版本做条件写入或冲突合并。见 `lib/workflow/editor/persist-workflow.ts:49`、`lib/workflow/publish/publication-lifecycle.ts:414`。                                                                                                                                                                                                      |
| ADV-07 | P2，真实保存与历史 store 探针   | **保存后撤销，画布变了却还是 Saved，Save 按钮禁用。** 保存新增节点，再调用和桌面/移动端相同的 zundo 接口。画布节点消失，数据库仍有节点，dirty 保持 false。验收覆盖保存→撤销/重做→保存/重开，并验证发布使用所见快照。见 `lib/workflow/editor/store.ts:1962`、`components/workflow/editor/canvas.tsx:728`、`components/workflow/editor/toolbar.tsx:261`。                                                                                                                                                                                                                   |
| ADV-08 | P1，桌面组件与实际删除探针      | **清空确认框在切换工作流后，可以清空另一个工作流。** 对 A 打开确认框，保持组件实例，把 route prop 切到 B 后确认。B 的记录被删除，A 保留。路由未按 workflowId 重挂载，确认时取当前 prop。移动端同型分支为源码证据。验收应绑定确认目标或随路由变更撤销确认，并清理跨流程选择状态。见 `app/workflows/runs/page.tsx:16`、`components/workflow/runs/run-list.tsx:191`、`components/mobile/workflow/mobile-runs-list.tsx:99`。                                                                                                                                                  |
| ADV-09 | P1，库导入组件与存储探针        | **导入父子流程包后，新父流程仍指向原子流程 ID。** 实际库导入显示创建两条新记录，依赖清单仍指向原 ID。隔离账户中该 ID 不存在。源账户中如果原流程仍在，新流程存在调用原对象的风险。验收分别在有/无原流程环境导入，处理包内 ID 重映射和包外引用。见 `components/workflow/library/workflow-library.tsx:162`、`lib/db/workflows.ts:124`、`lib/workflow/versioning/version-snapshot.ts:53`。                                                                                                                                                                                    |
| ADV-10 | P2，事件交错探针                | **并发运行的 Last Run 会串错误和耗时。** 两个 run 执行同一个节点，A 失败后 B 成功。B 单独回放显示 90 ms、无错误，交错后 B 显示 0 ms，并把 A 的错误标成 B 已处理。起点和错误缓存在 stepId 下共用。验收按 run、节点、attempt/iteration 隔离。见 `lib/workflow/runtime/last-run-summary.ts:68`。                                                                                                                                                                                                                                                                             |
| ADV-11 | P2，配对详情组件和模拟 RPC 探针 | **Host 明确返回找不到，详情仍显示本地缓存成功，并导出空日志。** 在真实组件注入已成功的本地镜像和 Host `run:null`；组件显示缓存结果，导出函数收到空事件。断连、分页未读完的动作也缺完整性提示，属源码证据。应区分 authoritative missing、离线快照和部分日志，导出带完整性标记或等完整。见 `components/workflow/runs/run-detail.tsx:77`、`:271`、`hooks/workflow/use-host-run-events.ts:86`。                                                                                                                                                                               |
| ADV-12 | P2，查询计数与源码              | **打开画布就有按运行数增长的串行历史查询。** 查询探针用 12 次运行观测到 13 次 `toArray`。Last Run 每次 live query 拉完整运行行，对每个 run 单独 await 查询事件，再全量排序。用量聚合还会按摘要所指的不同 run 重复遍历全量事件。这条路径在编辑器挂载时开启，和先前测量的 Runs 列表是两条入口。移动 Runs 同时存在全账户读后按工作流筛的独立放大。验收测编辑器首开和新事件追加的 DB 调用数、读行数和 p50/p95。见 `components/workflow/editor/canvas.tsx:169`、`lib/workflow/runtime/last-run-summary.ts:129`、`:183`、`components/mobile/workflow/mobile-runs-list.tsx:53`。 |
| ADV-13 | P2，源码确认                    | **Restore to draft 直接覆盖草稿，且清空画布撤销栈。** 版本行的按钮没有按 dirty 提示或确认，恢复先写数据库，再让编辑器 load，并清历史。当前发布指针显式保留。验收覆盖已保存草稿、未保存编辑、恢复写入期间新编辑、撤销或旧草稿恢复。见 `components/workflow/editor/right-sidebar/settings/workflow-publish-section.tsx:147`、`:330`、`components/workflow/editor/right-sidebar/settings-tab.tsx:443`、`lib/workflow/editor/store.ts:1437`。                                                                                                                                 |

### 优先级与反证

1. **先保护运行事实与破坏性操作。** 租约代次要约束事件/终态写入，失租、取消和暂停审批的语义要分明。Cron 每个应补时隙在游标推进前要有可恢复记录。版本删除检查入站依赖。清空确认绑定打开时的工作流。
2. **其次保护草稿与可移植性。** 优先处理独立编辑器写冲突、Undo 与持久化基线不一致、导入依赖重映射。恢复历史版本应显式处理当前草稿。
3. **最后补诊断正确性与有界读取。** Last Run 的事件和费用先按运行维度绑定，配对详情公开来源、时间和日志完整性，再做增量索引和分页。

现有的心跳失租测试、直接 App release 版本保护、无本地镜像时的 Host not found 测试均通过。新反例分别覆盖它们之外的时序、引用方向和数据分支。独立审查贡献了 Cron 丢时隙、历史确认错目标、缓存显示、失租和取消时序线索。Jest 合并运行 14 套件、81 项通过，含 71 项已有回归和 10 项反例。随后的查询计数探针新增 1 项通过。探针使用假 IndexedDB、受控时序、组件与模拟 RPC。验证未覆盖真实两执行进程、真实配对、生产 Cron 和外部动作取消。无新增 Chromium 产品 E2E，上一轮的 ABI 启动问题仍列为 X10。

重跑脚本位于本机 `.cache/workflow-audit/adversarial/`。将对应探针临时复制到其被测源码所在目录并使用 `pnpm test --runInBand --runTestsByPath <其路径>`。断言是当前反例，未来修复时应将对应产品期望反向写入正式回归。

## Original request

> 帮我审查现在的工作流系统，看看差什么功能，或者存在什么问题，以及和其他模块的联动之类的是否存在问题，并且对照业内的优秀实践

## 审查结论

**对抗复核后保留原 18 项编号，新增 8 项，合计 26 项（16 P1、10 P2）。** WF-18 由 P2 升为 P1，已复现来源下线会阻断订阅者自己的手动运行。重点收窄了 Webhook 成功响应的含义、loopback 监听的产品边界、Scheduler 独立放置规则，以及 Agent Plan 按草稿运行的历史契约。详细裁定和被排除的推断见「逐项对抗复核」。

**应先修复运行契约，再扩节点和触发类型。** 工作流已经拥有编辑、不可变发布、复用、运行历史、人工等待和 Host 执行。高影响问题集中在三个边界：恢复后是否继续同一次运行，生产事件是否由同一个已发布版本决定，调用方是否拿到了可追踪的实际运行。

- **恢复**。故障注入复现了 Cron 运行在恢复时改走 Manual 分支，以及同一触发下恢复时执行了原先未选中的分支。
- **发布与触发**。合成验证复现了草稿事件过滤器改变生产匹配、完整预览发出 completion 事件，以及发布旧保存版本和保存丢失 dirty 标记。
- **模块联动**。Scheduler、Mobile、Webhook、Agent Plan、Approval 各有明确断点。Chromium 抽查了建图、保存和手工运行。原生重启、配对投递和真实审批仍需验收。

P1 表示可能执行错误分支或版本、漏跑、误触发生产、错误处理人工决策，或对关键入口给出错误成功信号。P2 表示局部 UX、运营和管理缺口，或适用范围更窄的路径差异。分级按主路径影响评估，缺陷发生频率与线上影响未测量。

## 已具备的能力与边界

| 领域              | 当前实现                                                                                                                                                                                          | 审查边界                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 编辑与调试        | React Flow 画布、节点搜索、表达式、版本化节点、Run from here、单节点运行、pin 数据、Copilot 提案                                                                                                  | 桌面全量预览与 Mobile 部分运行存在不同路由                                 |
| 正式发布与复用    | 不可变版本、production 部署指针、撤销发布、回滚、输入 Schema、子工作流依赖锁、知识库修订绑定、三种正式重跑模式                                                                                    | 路由选择、准入与发布必须消费同一版本，且重启应保留该绑定                   |
| 执行与历史        | TS 编排 DAG，支持分支、循环、并行、错误支路、重试、超时和取消。Dexie 记录运行及事件，Rust 提供原生触发、运行镜像及 waitpoint IPC。Headless 也挂载触发桥和恢复控制器                               | 运行历史含冻结定义和步骤输出，恢复仍缺判路和正式准入元数据                 |
| 触发与通知        | 手动、Cron、Webhook、文件、Chat、IM、Issue、Plan、Memory、Pet、工作流完成等有对应入口。普通 Webhook 已有同 Host held-open 动态应答                                                                | 原生触发投影与 TS 订阅的版本来源不同。配对和不同 Host 的回复归属需单独验证 |
| 应用化            | Workflow App 有发布、公开表单/API、认证与配额、结果分享、反馈及质量门槛。CLI、MCP 与 typed agent tool 有正式入口，专用 HTTP API 已可回传准入 runId 与状态                                         | 本次抽查准入、异步 placement 与结果可追踪性                                |
| Agent、插件、数据 | Workflow Copilot 通过会话端口和提案编辑。插件有作者 API、节点注册和事件 Hook。Agent Team、Artifact、Connector、Knowledge、Goal 等节点以模块贡献装配。Playbook 有 Skill `flow.yaml` 派生只读工作流 | 这些贡献存在。逐节点的真 provider、凭据、权限及行为一致性留给验收矩阵      |

入口与依据见 `lib/workflow/module.ts`、`lib/workflow/nodes/module-nodes.ts`、`lib/workflow/runtime/execution-authority.ts`、`lib/workflow/publish/publication-lifecycle.ts`、`lib/plugin/api/workflow-author-api.ts`、`lib/playbooks/derived-workflow.ts`、`lib/headless/runtimes/initializers.ts`。没有按早期子系统文档中的固定节点数判定功能完整性。Headless 的 `window` guard 已查到 Serve 启动先安装 shim。见 `cli/src/serve/serve-command.ts:162` 和 `lib/headless/node-indexeddb.ts:67`。

## 缺陷与跨模块断点

### 执行、恢复与隔离

| ID    | 优先级与证据          | 用户可见行为、原因及复测条件                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WF-01 | P1 · 已复现           | **启动恢复丢失原触发、版本和来源。** Boot replay 用 `trigger.manual` 和 `{resumedFrom}` 代替原始触发，直接调编排器。合成正式 Cron run 恢复后走了 Manual 分支，触发 ID、输入、定时时刻、来源及版本/部署绑定丢失。Run 标为 succeeded，invocation 仍为 running。对 IM 进度、入站风险判定、失败续跑和依赖锁的影响属于源码推导。复测应比对首次准入和恢复的 trigger envelope、绑定、run/invocation 终态。见 `lib/workflow/runtime/resume-controller.ts:66`、`:95`，`orchestrator.ts:241`、`:301`、`:646`，`execution-authority.ts:719`。                                                                                                                                                                                                                                                             |
| WF-02 | P1 · 已复现           | **重放分支缓存缺少路由决定。** 成功快照只保存输出，cache hit 没有 decision，新编排清空 skipped 并仅在新 result 携带 decision 时裁剪边。保留原触发并继续同一 run，恢复后原先未选分支也产生 step_completed。复测覆盖 branch/switch、条件失败分支、并行 join 与循环中的子分支。见 `lib/workflow/runtime/idempotency.ts:27`、`step-executor.ts:197`、`orchestrator.ts:552`、`:873`。                                                                                                                                                                                                                                                                                                                                                                                                               |
| WF-03 | P1 · 已复现           | **完整 Preview/Test 启动已发布下游。** Canvas 使用 `honorPinData` 调用原始运行，completion 仅排除 catch 和部分运行。合成预览向 fanout 调用一次。第二个独立实验预先发布 A、B，以测试 marker 预览 A，订阅其完成的 B 产生成功运行并绑定生产版本。Bot 消费属于源码范围。正向对照是正常运行时 startStepId/restrictToStepIds 已抑制。重启路径不传这些参数，仍需专门验收。见 `components/workflow/editor/canvas.tsx:528`，`lib/workflow/runtime/orchestrator.ts:165`、`:1237`，`workflow-completion-fanout.ts:110`、`:157`。                                                                                                                                                                                                                                                                          |
| WF-04 | P1 · 已复现调度边界   | **超时后尝试可重叠。** 超时请求 abort 后直接 reject。通用重试依据错误和 executor 配置启动下一 attempt，只有 Team Task Dispatch 有额外停止确认分支。使用忽略 AbortSignal 的合成 executor，第一条仍在执行时第二条成功，峰值同时执行数为 2。外部重复发生取决于各节点、provider 的取消与幂等能力。复测应覆盖 `runId + nodeId + iteration` 操作键、结果未知和停止确认。见 `lib/workflow/runtime/step-executor.ts:402`、`:419`、`:513`。 生产范围限于允许重试、停止或远端提交结果未知的节点。显式 retryable:false 的 executor 和 AbortError 不走自动重试。io.http 传递 AbortSignal，但调用方取消无法撤销已完成的远端操作。用合成 executor 观测到重叠，真实重复写入待验。 io.http 将所有 HTTP 方法的 5xx 归为可重试，实际是否重复由下游提交和幂等约束决定。见 `lib/workflow/nodes/data/flow.ts:438`。 |
| WF-05 | P1 · 合成存储边界复现 | **人工决定与截止时间在恢复后发生冲突。** 审批与风险门计算截止时间后先行拒绝，尚未读取可能已在截止前持久化的决定。原生 pending SQL 的查询/决定依赖状态，截止期判断的层次不同。复测应覆盖按时批准后重启、超期无人回应、同时决策、取消和过期投递，并确认终态只提交一次。见 `lib/workflow/nodes/actions/approval.ts:100`、`:119`，`lib/workflow/runtime/risk-gate.ts:159`、`:177`、`waitpoint-repository.ts:33`，`crates/cognia-scheduling/src/workflow/run_mirror.rs:403`。 既有 CAS 保证先到者胜出，缺口是判断时机。只有决定已持久化且步骤尚未完成，重入时才会重判。超期未答时的 pending 清理属于另一断面。                                                                                                                                                                                      |

### 发布、触发与入口一致性

| ID    | 优先级与证据                        | 用户可见行为、原因及复测条件                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WF-06 | P1 · 已复现                         | **草稿事件条件改变生产路由。** TS 订阅索引读 `workflows` 草稿并按节点 params 匹配，正式准入 pin 已发布版本时只复核触发节点的 ID、类型和启用。实验先发布 Chat 条件 `live-session`，再只保存草稿 `draft-session`。生产旧条件匹配 0，新草稿条件匹配 1 并实际执行旧发布版本。IM、Issue、Plan、Memory、完成链用同一匹配面，未逐项做真实投递。原生 Cron/Webhook 有部署版本投影。复测包含发布、废弃、回滚、修改草稿和多 Host。见 `lib/workflow/runtime/trigger-subscriptions.ts:57`、`:265`，`execution-authority.ts:138`、`:345`，`reconcile-trigger-registrations.ts:22`。                                                                                                                                                                                                                                                                                                                                                                                                   |
| WF-07 | P1 · 源码证实                       | **Scheduler 快捷新增和暂停的状态源与发布脱节。** 快捷新增写入草稿及 native 投影，_active_ 版本缺同 ID 会拒绝准入。暂停/恢复也从草稿改投影，启动对账用发布版本重建可使已暂停 Cron 重新注册。Scheduler 从 `workflowTriggers` 列表读取，常规发布走 native/health 投影，未填同一列表，常规触发可能不可见。复测用已发布 Cron，分别从画布与 Scheduler 增删、暂停并重启。见 `components/scheduler/dialogs/quick-workflow-trigger-dialog.tsx:163`，`lib/scheduler/sources/workflow-source.ts:154`、`:208`，`lib/workflow/runtime/webhook-bridge.ts:226`。 Scheduler 独立 task 模型有自己的放置与重试。此项聚焦 Scheduler 的 Workflow 来源列表、暂停和快捷创建。                                                                                                                                                                                                                                                                                                                 |
| WF-08 | P1 · 源码证实                       | **普通 Webhook 可在未准入时返回成功；改名后旧 URL 仍可能留存。** 普通路由 emit 后返回静态响应，动态响应超时回退到静态响应。没有带 runId 的持久化受理凭证，TS admission 不成立也可能只写日志。更名时 reconcile 对比 ID/类型，Rust upsert 写新路径而不移除该触发的旧路径，unregister 只移除第一个。独立的 integration ingress 已实现先入持久化 spool 再返回 202，Host event bus 也有有限重放。复测包含拒绝准入、重复投递、改名和注销后的路由状态。见 `crates/cognia-scheduling/src/workflow/triggers/webhook_router.rs:293`、`:548`、`:835`，`lib/workflow/runtime/webhook-bridge.ts:143`，`trigger-bridge.ts:110`。 2xx 的当前含义是已提交给运行时，缺陷在于普通 ingress 缺可核验的持久接收或准入结果。旧路由结论局限于同一 daemon；重启清空内存表，下线的部署仍由准入层拒绝新运行。                                                                                                                                                                                     |
| WF-09 | P2 · 源码证实                       | **Webhook 部署与双 Host 动态应答缺少闭环。** Loopback 临时端口符合本地 ingress 边界，稳定外部地址有独立部署需求。Ingress Host 持有响应 waiter，远端仅收到 correlation ID，响应 IPC 查询执行 Host 的 waiter；`delivered:false` 仍可成为普通步骤输出。真实超时回退属已有协议；具体缺陷是远端可运行但无法回复原 ingress。复测区分同 Host 慢响应与远端即时响应。见 `src-tauri/src/startup/services.rs:136`、`crates/cognia-companion-rpc/src/headless.rs:234`、`webhook_router.rs:810`、`lib/workflow/runtime/placed-trigger.ts:153`、`lib/workflow/nodes/data/flow.ts:587`、`crates/cognia-scheduling/src/workflow/commands.rs:235`。                                                                                                                                                                                                                                                                                                                                      |
| WF-10 | P1 · 核心路径已复现，跨设备源码证实 | **Mobile 创建、编辑和执行形成两套生命周期。** 创建及保存写本地 Dexie，同步 handler 为 Host→client pull，任务队列没有 workflow create/update 类型。顶部 Run 保存后只发 workflowId，Host 走已发布准入，已发布 v1 加本地 v2 会跑 v1。实际 trigger bridge 对未部署流程正常返回，runs 和 invocations 都是 0。Host 包装返回 null，队列可标 sent。独立 Mobile 也会入队，runner 仅配对形态激活。复测需要独立和配对分别跑 create→save→publish 或 preview→run，展示版本、Host、runId 和失败原因。见 `components/mobile/workflow/editor/mobile-editor-topbar.tsx:134`、`:154`，`lib/sync/handlers/workflows.ts:8`，`lib/db/mobile-outbound-types.ts:54`，`lib/companion/desktop-write-source.ts:2529`，`lib/queue/outbound-queue.ts:415`、`:457`。 来自 Host 的下一次定义 upsert 会覆盖同 ID 本地定义，当前同步 handler 没有合并或冲突 UI。无版本变化的 Host 不会凭空产生一条新 delta。队列 sent 表示 RPC 已返回，run 结果还需回执或历史确认。见 `lib/sync/handlers/base.ts:196`。 |
| WF-11 | P1 · 已复现保存与发布语义           | **保存误清新编辑的 dirty 标记，发布可取旧图或发布参数错误图。** 保存捕获快照后等待落库，完成后无条件清 dirty。探针的持久名为 `Snapshot captured`，界面名为 `Edit during save`，dirty 为 false。发布按钮按 ID 读已保存图，既无 dirty guard，发布校验也仅做 graph envelope。另一探针中编辑器报告 1 条参数错误，production 随后变 active，并部署旧保存名称。复测要在延迟保存期间继续编辑、直接发布，并核对部署 digest 与校验结果。见 `lib/workflow/editor/persist-workflow.ts:35`、`store.ts:1407`，`components/workflow/editor/right-sidebar/settings/workflow-publish-section.tsx:78`，`lib/workflow/publish/publication-lifecycle.ts:162`。                                                                                                                                                                                                                                                                                                                             |
| WF-12 | P1 · 源码证实                       | **Agent Plan 的子工作流执行走可编辑草稿。** Plan 的 `sub_workflow` 用工作流 ID 查 draft 并直接 `runWorkflow`。原生 `flow.subworkflow` 以及 typed agent tool 有 formal authority 和版本锁机制。同一种业务流程被 Plan 和已发布工作流调用时可能使用不同版本及身份。复测应保证 Plan、Agent/Tool 和 graph 子流程能区分已发布调用与显式预览，回传 runId、父子关联和等待态。见 `lib/agent/plan/step-dispatch.ts:232`、`lib/workflow/runtime/execution-authority.ts:153`、`lib/workflow/publish/run-workflow-typed-tool.ts`。 ADR-0045 原本明确采用嵌套 runWorkflow，复核结论是当前审批只保存 workflowId，批准之后仍可能读取新版草稿。具体入口为 /plan from-workflow 与 Plan Composer；子 run 返回 needsHuman 对应 waiting 时，这段调用抛出普通错误。常规审批节点在 executor 中等待，不直接走该分支。见 `lib/slash-commands/actions/plan.ts:394`、`lib/agent/plan/workflow-conversion.ts:124`。                                                                                 |
| WF-13 | P2 · 源码证实                       | **Workflow App 异步 HTTP 未接工作流 Run Policy。** ADR-0136 把 async HTTP 列入范围，App release API 经 app-execution 在当前 Host 直接准入。当前编辑器承诺主要面向工作流原生 fire-and-forget；这里是 ADR/实现口径差异，P2。通用 Scheduler task 已有自己的放置策略，排除其本地 executor 本身构成缺陷的判断。同步 Skill、MCP、agent-tool、子工作流按 ADR 与调用者同 Host。见 ADR-0136:182、`lib/workflow/apps/app-api-service.ts:53`、`app-execution.ts:92`、`lib/scheduler/executors/workflow-executor.ts:22`。                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

### 操作与可见性

| ID    | 优先级与证据                | 用户可见行为、原因及复测条件                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| WF-14 | P2 · 源码证实及合成通知检查 | **审批和人工输入的通知链接已过期。** Href 仍是 `/workflows/{id}/runs/{runId}`，真实静态路由为 `/workflows/run?id=…&runId=…`。Human Input companion 通知以 `isTauri()` 为入口 guard，Headless 可用的共享 publisher 没被调用。其他卡片、直接 RPC 和手动读取可独立工作。复测沿 Notify→Run→Waitpoint 深链，观察 Headless 到 Companion 的请求与解决通知。见 `lib/workflow/runtime/approval-notify.ts:82`、`human-input-notify.ts:48`、`:59`、`:78`，`companion-run-events.ts:25`，`app/workflows/run/page.tsx:4`。 桌面和移动通知消费原 href；修正路由后仍需决定 humanInput query 如何定位。当前已有直接 RPC，不能泛化为无法从移动端处理。 复核也发现 Human Input 的 request、resolved、pending 三个事件没有 Companion 目录项，socket 目录默认拒绝未登记事件。列表首次打开仍可直接拉取。见 `crates/cognia-companion-bus/src/event_channels.rs:1039`。 |
| WF-15 | P2 · 源码证实               | **Mobile 单节点运行命令没有消费方。** 长按菜单 Run from here/Run only 写入 editor store 标记，当前只有 desktop canvas 消费。Mobile 使用不同 route body，菜单关闭但运行未开始。复测检查按钮触发事件、runId、实际执行范围。见 `components/mobile/workflow/editor/mobile-canvas-action-sheet.tsx:84`、`mobile-workflow-editor.tsx:388`，`components/workflow/editor/canvas.tsx:698`、`:758`。 共享 Inspector 的 Run Step 也只写同一 store 请求，已核对原生移动路由只挂载 MobileWorkflowEditor。                                                                                                                                                                                                                                                                                                                                                     |
| WF-16 | P2 · 源码及仓储检查         | **撤销发布后版本历史从编辑器消失。** 历史、详情、导出和恢复入口在 published 条件下渲染。撤销发布保留 versions，探针中撤销后 deployment disabled 且版本 1 条，编辑器失去访问入口。复测要求下线状态下仍可查、导出、恢复草稿，恢复生产另有独立操作。见 `components/workflow/editor/right-sidebar/settings/workflow-publish-section.tsx:211`、`:291`、`:353`，`lib/workflow/publish/publication-lifecycle.ts:293`。 版本行仍可由仓储读取，结论仅指下线后的编辑器入口。                                                                                                                                                                                                                                                                                                                                                                               |
| WF-17 | P2 · 源码证实               | **Playbook 派生图的刷新依赖从 Skills 打开。** 编译后存入工作流库，专用 `?playbook=` opener 根据源和子 Playbook 内容 hash 刷新。工作流库直接运行和普通 `?id=` 读取现存派生行。编辑源 Skill 后，直接入口可以继续读取旧图，直到专用入口刷新。复测先改子 Playbook，再分别从 Skill、库、原书签打开与运行，比较实际内容 hash。见 ADR-0254 和 `lib/playbooks/derived-workflow.ts:99`、`components/workflow/editor/playbook-workflow-opener.tsx:61`、`app/workflows/editor/page.tsx:41`、`components/workflow/library/workflow-run-dialog.tsx:69`。 根与被调用 Playbook 的 hash 已正常纳入编译；缺口在普通库和 ID 入口没有使用这一刷新路径。                                                                                                                                                                                                             |
| WF-18 | P1 · 已独立复现并升档       | **完成事件过滤条件被当成调用依赖，来源下线会阻断无关运行。** 创建 A 与订阅 A 完成的 B，二者发布后 B 的手动入口成功。撤销 A 后再次手动启动 B，实际返回 dependency-not-deployed。真实调用依赖与事件身份应分开；禁用节点或不选用的 AI Ensemble target 也需从同一 manifest 提取规则复核。见 `lib/workflow/versioning/version-snapshot.ts:42`、`lib/workflow/runtime/execution-authority.ts:160`、`trigger-subscriptions.ts:291`。                                                                                                                                                                                                                                                                                                                                                                                                                    |

## 对抗复核新增发现

| ID    | 优先级与证据                          | 结论及边界                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WF-19 | P1 · 已复现 TS 重启逻辑               | **旧租约可以让启动恢复漏跑，单个长运行会阻塞后续恢复。** TTL 默认 30 秒，启动遇到另一个 executor 的未过期 lease 返回已有 running，统计为 failed，启动扫描没有订阅租约到期。合成时钟跨过 TTL 后，显式再次扫描才成功。另一探针令第一条恢复运行阻塞，证实第二条独立运行直到第一条返回才开始。正常关机会尝试释放租约，故障窗口针对强制退出等保留租约场景。见 `lib/workflow/runtime/run-lease.ts:20`、`orchestrator.ts:228`、`resume-controller.ts:57` 和 `components/providers/workflow-runtime-provider.tsx:213`。                                                                                                                                                                                                  |
| WF-20 | P1 · 已复现准入边界                   | **已受理运行存在 mirror 写入前的恢复空档。** API/应用在 Dexie 原子记录 invocation 和 pending run 后即可给出 run ID；Boot 只枚举 Rust mirror，首次镜像写入更晚。探针在 onAdmitted 中模拟驱动丢失，启动扫描找不到该 pending；相同幂等请求重投可继续同一 run，但 triggerOriginAt 被 startedAt 替换。实际崩溃与 HTTP 响应送达未同时注入。见 `lib/workflow/runtime/execution-authority.ts:465`、`:521`、`:743`、`orchestrator.ts:398`、`lib/workflow/apps/public-app-service.ts:383`。                                                                                                                                                                                                                                |
| WF-21 | P2 · 源码证实                         | **File Watch 将固定在本机也当成其他 Host。** Placement 明确承认 pinned local 或与实际 localHostRef 相同的 ref；文件注册仅按 mode 拒绝全部 pinned，因此连正确目标 Host 对账时也跳过。现有测试仅覆盖远端和 auto。此项限于 File Watch 加 pinned 的配置组合，真实文件系统事件待验证。见 `lib/workflow/runtime/webhook-bridge.ts:213`、`:268`、`placed-trigger.ts:175`、`webhook-bridge.test.ts:381`。                                                                                                                                                                                                                                                                                                                |
| WF-22 | P2 · 源码证实                         | **自动触发丢失来源，影响风险门交互模式。** Native/Headless 触发监听转发时未填 triggeredBy，编排器默认为 ui；启用风险门且无显式上游审批时，本地后台运行走等待批准，带 API 来源的远端 handoff 则按无人值守拒绝。范围是分类、运行状态及可观测性，其他出站保护和审批规则仍需各自验证。见 `lib/workflow/runtime/trigger-bridge.ts:38`、`:99`、`risk-gate.ts:89`、`:119`、`lib/companion/desktop-write-source.ts:2577`。                                                                                                                                                                                                                                                                                               |
| WF-23 | P2 · 源码证实                         | **移动端远端运行详情缺步骤数据，找不到 run 时一直显示骨架。** Companion 有运行摘要同步，当前 Run Detail 仅读本地 workflowRunEvents，没有远端步骤投影。详情隐私边界合理，产品缺口是缺少受控远端读取或明确的「仅摘要」状态。未知 run 的 Dexie get 返回 undefined，也会被 loading 分支吞掉。见 `lib/sync/companion-sync.ts:201`、`components/workflow/runs/run-detail.tsx:54`、`:83`。                                                                                                                                                                                                                                                                                                                              |
| WF-24 | P2 · 源码证实                         | **Plan 导出的可编辑工作流仍依赖原计划。** /plan to-workflow 保存画布，节点保留 planId/stepId，执行时重新加载并回写源计划。导出后的工作流即使有不可变发布定义，源计划变更或删除仍影响运行，多个重复执行也共享步骤状态。源计划状态回写是当前实现选择；需要在独立导出与计划视图之间明确产品合同。见 `lib/slash-commands/actions/plan.ts:374`、`lib/agent/plan/workflow-conversion.ts:56`、`lib/workflow/nodes/plans/index.ts:359`。                                                                                                                                                                                                                                                                                 |
| WF-25 | P1 · 循环审批已复现，隐式门控已核源码 | **风险门把结构上的审批祖先当作有效批准，循环体与逐项审批缺语义。** 祖先判断只查节点类型，缺该节点本次执行及决策检查。循环体在独立执行驱动中直调 runStep，主调度器的自动门只覆盖其调度的节点。审批 ID 仅含 run/step，循环内不同迭代的显式审批没有独立 ID。隔离测试执行两轮，仅提交一次批准，两个迭代均记录同一个 approvalId 和 approved。后续验收覆盖批准、拒绝、未执行和循环四种状态。结论覆盖工作流自身的门控及逐项审批，出站权限仍适用各自的独立守卫。见 `lib/workflow/runtime/risk-gate.ts:96`、`orchestrator.ts:786`、`loop-container.ts:500`、`lib/workflow/nodes/actions/approval.ts:59`。                                                                                                                 |
| WF-26 | P1 · 同一准入库已复现                 | **同一 Cron occurrence 的本地与转发调用身份不同，可能重复准入。** 前提为两个 workflow runtime 都持有并注册相同 active 部署，目标固定到其中一台，且两次请求分别通过容量限制。本机 native 调用按 trigger.cron，另一台转发后目标按 host:<发起端>，invocation 去重键包含 caller。在同一准入库用真实本地触发和 handoff 的实际 API 下游，复投同一 local caller 后运行仍为 1，改用转发 caller 且保留相同 occurrence key 后出现第 2 个 runId。真实双 Host 的共同注册和投递仍需验收。复测用双 Host 已发布相同版本、同一时间槽、惰性计数器，核对 run 数和承载 Host。见 `lib/workflow/runtime/webhook-bridge.ts:240`、`placed-trigger.ts:115`、`execution-authority.ts:121`、`lib/companion/desktop-write-source.ts:2577`。 |

## 逐项对抗复核

一轮分三路独立审查。评审只收到所属代码范围与行为契约。下表说明对原 18 项结论的裁定和证据边界。跨模型审查作为可选环节提出，本轮证据来自仓库内独立审查及本地探针。源码复核以 `f6b7354c51ac` 的当前工作树为准。

| 原条目 | 裁定                                                                                                                  | 优先级理由                                                         |
| ------ | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 01     | 保留。重跑启动探针复现元数据和分支变化，trace 保留。pending 幂等重投另有恢复路线                                      | P1，正式恢复改变执行内容及终态                                     |
| 02     | 保留。原探针与独立缓存探针均显示既有非终态恢复后执行额外分支，正常新运行的路由正确                                    | P1，可执行原先已排除的业务分支                                     |
| 03     | 保留并限完整草稿运行。模拟 fanout 断言与上一轮真实下游 TS 实验分别说明两层                                            | P1，可激活生产下游                                                 |
| 04     | 保留并限可重试且停止/提交结果未知。显式禁止重试的节点是反例                                                           | P1，非幂等动作在此条件下有高影响                                   |
| 05     | 保留。两组持久化审批探针均观察到已批准与超时拒绝并存。独立探针也验证没有等待者时超期决定仍能写入，后续写入由 CAS 拒绝 | P1，恢复时采用与持久记录不一致的人工裁决                           |
| 06     | 保留。重跑真实 Dexie、发布和 admission 探针，草稿条件命中已发布版本                                                   | P1，既可能漏触发，也可能误触发                                     |
| 07     | 保留。原生投影、Scheduler 列表与启动对账分别核实                                                                      | P1，错误新增或恢复已暂停的定时动作                                 |
| 08     | 保留并限定普通 ingress 及进程存续期。排除集成 spool 和已下线后的执行推断                                              | P1，成功信号无法保证可追踪受理，同 daemon 残留路径可触发仍启用版本 |
| 09     | 收窄。loopback 属部署边界，动态响应超时有回退。缺陷是没有跨 Host 回原接收方                                           | P2，启用动态响应且选到远端方可触发                                 |
| 10     | 保留。区分本地草稿、Host 正式版本和队列运输结果。补上 pull 覆盖和独立 mobile 条件                                     | P1，用户可保存后跑错版或得不到运行                                 |
| 11     | 保留。收窄「清掉编辑」为活图保留、dirty 清掉且落库缺后续编辑；发布仅捕获保存图                                        | P1，保存/发布状态误导，后果包括错版                                |
| 12     | 保留并重述依据。ADR-0045 允许原始嵌套执行，实际风险是审批后仍读可变目标，waiting 转普通失败                           | P1，审批、实际执行内容和子状态不一致                               |
| 13     | 收窄。排除通用 Scheduler 自己的放置策略造成的误报，保留 App 异步 HTTP 的 ADR 差异                                     | P2，异步 App 特定入口，默认 colocate 等价                          |
| 14     | 保留。旧 href 复现，详情路由与两端消费核实。Headless 帧的验证限本地函数                                               | P2，直接 RPC 仍能独立加载待办                                      |
| 15     | 保留。确认长按与 Inspector 生产入口，只有桌面消费 state requests                                                      | P2，局部编辑命令空操作                                             |
| 16     | 保留。收窄为编辑器不可访问历史，版本本身仍存                                                                          | P2，运营可用性下降，无历史丢失证据                                 |
| 17     | 保留。根/子流程 hash 正常，只有专用 opener 刷新导致直接入口陈旧                                                       | P2，范围限派生图，源码复核                                         |
| 18     | 升档。新增正向基线与撤销发布后的手动调用反例                                                                          | P1，来源下线可以阻断完全无关的正式手动入口                         |

## 功能缺口与业界实践

| 主题                 | 已有基础与差距                                                                                                                                                                                                                                | 对标后适合 Cognia 的验收目标                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 持久执行与副作用     | 已有事件、租约、waitpoint、步骤重试。路由决定、触发上下文及外部结果未知态缺少统一恢复语义                                                                                                                                                     | 先持久化不可变准入快照和路由决策。作用相同的重试沿用稳定操作键。有副作用且结果未知的步骤进入对账/人工处理。Temporal 用 Activity 隔离非确定操作，明确 Activity 可能多次尝试，并建议下游幂等。LangGraph 用 checkpointer 保存中断状态，并明确重入执行的副作用约束。[Temporal Activity Definition](https://docs.temporal.io/activity-definition) · [LangGraph Interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)                                                                                     |
| 调试与发布隔离       | 版本、回滚、pin 数据、失败步重跑已有。缺预览到生产的明确隔离，发布工作台默认仅 production                                                                                                                                                     | 为草稿预览、已保存测试、已发布运行展示版本和副作用级别。结合运行数据复现与独立测试凭据。有环境管理需求后再加入 staging→production 的推广记录、审批、回滚与凭据映射。n8n 支持历史数据载入编辑器，并有 Git-backed 环境功能，具体能力受版本和计划限制。[n8n Debug executions](https://docs.n8n.io/build/understand-workflows/understand-executions/debug-executions) · [n8n Environments](https://docs.n8n.io/administer/use-source-control-and-environments)                                                            |
| 可运营的投递         | Run Gantt、step 日志、Dead Letter 和部分预算告警已有。跨入口缺统一 ingress receipt，未受理事件和发布投影漂移难从 run history 查起                                                                                                             | 统一事件 ID、版本、Host、queue/admission/terminal 状态和 DLQ 原因。明确过期、重复、容量拒绝、重投递及谁能重试。GitHub Webhooks 推荐快速应答后异步处理，以 delivery ID 识别投递并支持补投。GitHub Actions 把并发组和排队/取消规则作为显式配置。[GitHub Webhook Best Practices](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks) · [GitHub Actions Concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency) |
| 原生 Cron 补跑与重叠 | 已带时区、scheduledFor 和 occurrence 去重。原生 Cron 的重新注册从当前时刻计算，未见持久游标重建停机期间的时间槽。通用 Scheduler 自己持有 retry/overlap 等机制。见 `crates/cognia-scheduling/src/workflow/triggers/cron_daemon.rs:215`、`:273` | 保持两入口语义可解释。提供显式的跳过、合并或受限补跑策略，以及错过/已去重/正在运行等可见状态。Temporal 的 Schedule 指标能区分超过补跑窗口、缓冲溢出和已成功启动。[Temporal Schedule Metrics](https://docs.temporal.io/references/service-metrics#schedule-metrics)                                                                                                                                                                                                                                                    |
| 人在环路与故障处理   | 具备 approval、risk gate、human input、移动端列表和 Run Detail。截止/恢复、通知到实例与操作权限的联动需补全，统一的工作流审批运营视图、SLA 升级与委派策略应单独定需求                                                                         | 对齐工作区和角色的可处置待办、服务时限、审批审计、超期终态和实例定位。Camunda 提供用户任务的指派、到期/跟进配置及可修复、可重试的 incident。[Camunda User Tasks](https://docs.camunda.io/docs/components/modeler/bpmn/user-tasks/) · [Camunda Incidents](https://docs.camunda.io/docs/components/concepts/incidents/)                                                                                                                                                                                                 |
| 复用与联动           | 子流程锁、typed input/output、插件契约、Agent/Skill/Playbook 入口及 trace/lineage 已有。版本选择和父子/等待语义随入口变化                                                                                                                     | 在同一 callable workflow 契约表达接口、部署版本、调用来源、父子 ID、工作区和有效权限。母子跳转应连到实际 run。n8n 的子流程显式映射输入，并支持父子 execution 双向跳转。[n8n Sub-workflows](https://docs.n8n.io/build/flow-logic/break-workflows-into-smaller-parts)                                                                                                                                                                                                                                                   |
| 生产数据与凭据治理   | 已有 keyring resolver、出站守卫、风险审批及部分留存清理。节点 I/O 历史需有工作流级可配置脱敏/留存与跨 Host 凭据可用性检查                                                                                                                     | 验收覆盖触发数据、步骤 I/O、错误、导出、日志及回放权限，区分生产和测试执行。依赖发布报告列出目标 Host 能力、绑定/模型和凭据引用可用性。n8n 支持配置保存哪些执行以及生产执行数据脱敏。[n8n Workflow Settings](https://docs.n8n.io/build/manage-workflows/configure-workflow-settings)                                                                                                                                                                                                                                  |

## 建议修复顺序与验收

1. **固定运行与恢复契约。** 先处理 WF-01 至 WF-05、WF-19、WF-20 和 WF-25。持久化完整准入、分支决定、步骤结果及外部操作身份；划清预览、审批、未知结果和正式运行终态。验收以原生强制重启与故障注入比对两次执行的版本、触发、步骤集合和终态。
2. **统一发布、触发与 Host 分派。** 处理 WF-06 至 WF-13、WF-18、WF-21、WF-22、WF-26。以已发布版本驱动订阅和注册，Router、Scheduler、Mobile、Agent Plan 通过统一准入或明确的预览路径运行，把拒绝返回到发起端。验收以发布 v1→编辑 v2→触发→发布/回滚→重启和双 Host placement 矩阵。
3. **补运营及可见性。** 处理 WF-14 至 WF-17、WF-23、WF-24，提供有效的运行和审批深链、明确版本与 Host、可追踪投递及下线历史。跨环境推广、审批 SLA、多模块回归夹具、生产数据留存属于后续能力，优先级按真实使用场景决定。

## 验证记录

- 工作区以初始 HEAD `93b7406a3c11005eea8209f8c8950a6e57e66864` 定位，同时存在并行改动。Jest 使用当前工作树。核对了相关改动，`event-log.ts` 与 `step-executor.ts` 的并行差异是 usage 记账，不涉及探针命中的恢复、路由和重试分支。源码取证优先实际调用点，旧文档中“动态应答仍待实现”未沿用。
- 交付复核时 HEAD 为 `f6b7354c51ac`。两次快照之间新增一项 QQ 适配器及头像处理提交。主发现的工作流、调度、发布、审批与配对调用位置经路径 diff 核对。QQ 真实消息投递保留在环境待验项。
- 现有 Jest 抽样 8 suites、227 tests 全通过。命令为 `rtk proxy pnpm test -- --runInBand --runTestsByPath` 加 `lib/workflow/runtime/` 下的 `orchestrator.test.ts`、`resume-controller.test.ts`、`execution-authority.test.ts`、`trigger-bridge.test.ts`、`workflow-completion-fanout.test.ts`、`step-executor.test.ts`，以及 `lib/workflow/publish/publication-lifecycle.test.ts`、`lib/scheduler/sources/workflow-source.test.ts`。成功覆盖准入、发布、现有流程执行与若干故障分支，缺少上述组合条件。
- WF-02、03、04 的三条预期契约断言均失败且命中目标差异。由 `.cache/workflow-system-gap-audit/add-orchestrator-probes.mjs` 从现有夹具生成，执行 `rtk proxy pnpm test --selectProjects node --runInBand --testMatch '**/.cache/workflow-system-gap-audit/orchestrator-probes.test.ts' --testPathIgnorePatterns /node_modules/ --runTestsByPath .cache/workflow-system-gap-audit/orchestrator-probes.test.ts -t 'audit evidence'`。使用合成节点与隔离 DB，completion 仅观测调用，超时仅观测内存 attempt。
- WF-01 使用 `.cache/workflow-audit-recovery/recovery-probe.test.ts`，Jest node 项目使用相同的 `--testMatch` 和 `--testPathIgnorePatterns` 覆盖。原生返回行用 fixture 提供，正式 cron 恢复预期断言失败，实际 manual 分支与 invocation 状态见 WF-01。
- WF-06 使用仓库真实 DB/release/update/liveQuery/admission 路径和 fake-indexeddb。命令 `rtk proxy pnpm test -- --config .cache/workflow-trigger-audit-2026-11-18/jest.config.mjs --runInBand --runTestsByPath .cache/workflow-trigger-audit-2026-11-18/event-subscription.probe.ts`，1 test 通过并证实所观察差异。WF-11、16 使用 `NODE_ENV=test pnpm exec tsx` 和 fake-indexeddb，分别记录编辑状态和部署版本数据。
- WF-05、14 使用同一配置运行 `.cache/workflow-trigger-audit-2026-11-18/approval-notification.probe.ts`，2 tests 通过并证实所观察差异。在截止前 500 ms 持久化 approved，截止后重入得到 rejected/timeout，存储仍为 approved。通知探针以非 Tauri 分支验证没有 companion 事件，并校验旧 href。
- 独立的 `NODE_ENV=test pnpm exec tsx` 加 fake-indexeddb 实验还覆盖 WF-03 的已发布下游、WF-10 的未部署 trigger bridge 和 WF-18 的来源依赖拒绝。实验使用惰性流程及本地数据。
- 浏览器使用审查目录中的 Chromium Headless Shell，在 `127.0.0.1:3137` 启动 `NEXT_PUBLIC_E2E=1` 的 Next dev。默认开发 profile 下四条既有 Playwright 用例卡在 fixture 等待 plugin runtime。改用 `NEXT_PUBLIC_COGNIA_BOOT_PROFILE=eager` 后四条都进入用例体，在打开编辑器时停在账号初始化并最终失败。服务器同期记录 Dexie `blocked` 和 `DatabaseClosedError`。用例为 `editor-save-reopen.spec.ts`、`editor-run-manual-trigger.spec.ts`、`engine/branch-routing.spec.ts` 两分支，单 worker。Trace、截图和视频在 `.cache/workflow-system-gap-audit/playwright-eager/`。
- 独立 Chromium smoke `.cache/workflow-system-gap-audit/browser-smoke.mjs` 在新浏览器上下文从库创建→改名→保存→点击 Run，实际观察到 `succeeded` 运行和触发节点的 `step_completed`。完整导航重开后显示 `Create local account`，25 秒没恢复画布，脚本退出 1。该现象在本地开发账号/浏览器条件下独立于 reset 夹具观察到，保存重开和生产静态包仍待复核。
- `rtk proxy pnpm audit:e2e-governance` 退出 0，已有追踪债务 14 项，零额外告警。当前 `tests/e2e/mobile/workflow-surface.spec.ts:17` 标题含 manual trigger，断言止于库和编辑器，就绪后没有点击 Run 或检查 Host 收到。现有恢复单测也有只对终态 run 重入的样例，终态守卫会提前返回，不能覆盖非终态的缓存和判路。建议在修复时更新这些测试，并补真实 Host/设备的运行回执、强制重启和版本绑定验收。

### 对抗复核验证

- 复跑原 8 个 Jest 套件，227 项通过。对原契约的四条证伪断言按预期失败，分别是 Cron 恢复保持原准入信息、分支恢复不执行排除分支、完整预览不发出 completion 和超时后不重叠执行。输出保留在 `.cache/workflow-system-gap-audit/doubt-recovery.log`。
- 事件过滤和审批通知原始探针复跑 2 套件、3 项通过，断言的是观察到的问题。独立恢复评审还用惰性节点、真实 Dexie API 和 fake-indexeddb 验证了分支、预览输出、恢复绑定、旧租约、两类审批期限行为、非合作 executor 超时及循环审批，8 项通过。见 `.cache/workflow-system-gap-audit/doubt-triggers.log` 与 `.cache/workflow-adversarial-recovery/recovery.test.ts`。
- 新增隔离探针 `.cache/workflow-system-gap-audit/doubt-restart-lease.test.ts` 和 `doubt-admission.test.ts`，两套件共 5 项通过，验证外部 lease、串行恢复堵塞、镜像前准入空档与重投时间、来源下线阻断普通手动调用，以及同一目标库下两类 caller 使同一 Cron occurrence 获得两个 runId。命令为 `rtk proxy pnpm test --selectProjects node --runInBand --testMatch '**/.cache/workflow-system-gap-audit/doubt-*.test.ts' --testPathIgnorePatterns /node_modules/ --runTestsByPath <probe-path>`，每次指定一个文件。
- 本轮复用首次浏览器证据。WF-21 至 WF-24 的新增证据来自源码。WF-25 有循环审批的隔离复现，WF-26 的双 Host 投递前提有源码证据，重复受理在单库边界复现。新探针模拟了写镜像前驱动丢失、旧进程租约和时钟，真实操作系统强制退出、双 Host 实际 tick、网络重传、移动真机及站外操作未执行。

## 修复记录（2026-11-20 至 2026-11-21）

按 audit-fix 流程逐项复核后修复。提交为 `8ce8648bbb`（运行、编辑发布、触发与放置、配对手机）、`3374d020a1`（Plan 与 Playbook）、`c87f0de0b4`（删除 `workflowTriggers` 表，Dexie v260）和 `bd512e3355`（manifest 测试）。

| ID    | 结论                 | 处理                                                                                                                            |
| ----- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| WF-01 | 属实                 | 启动恢复以持久运行行为准，保留原触发、起始时刻、绑定和草稿范围；正式运行经 invocation 继续并一起结束                            |
| WF-02 | 属实                 | 步骤完成事件记录所选路由（decision、已处理失败的 route、精确缓存键），回放不再执行被排除的分支；race 落败方按记录的胜者预先跳过 |
| WF-03 | 属实                 | 无正式绑定的预览运行不再发出 completion fanout                                                                                  |
| WF-04 | 属实                 | 超时后若尝试未确认停止，以 `step_outcome_unknown` 失败，不再重试叠加                                                            |
| WF-05 | 属实                 | 截止前持久化的决定在截止后仍然有效，超期回答返回 `expired`（TS 与 Rust 镜像两侧）                                               |
| WF-06 | 属实                 | 事件索引改由已发布版本构建，随发布、下线和回滚更新                                                                              |
| WF-07 | 属实                 | Scheduler 列表来自已发布版本并标出待发布的草稿；暂停改为运行时覆盖；快捷新增只改草稿                                            |
| WF-08 | 属实                 | 普通 Webhook 在准入后才返回 2xx 并带 run/handoff id；拒绝返回 4xx/503；改路径时注销旧路径                                       |
| WF-09 | 属实（用户决定）     | 持有应答的运行留在接收 Host；发布时把远端固定作为错误诊断                                                                       |
| WF-10 | 属实（用户决定）     | 配对手机的保存和新建写到 Host，Run 为 Host 草稿预览并返回 runId                                                                 |
| WF-11 | 属实                 | 保存期间的编辑保留未保存标记；发布先保存并拒绝 Problems 面板中的错误                                                            |
| WF-12 | 属实（用户决定）     | Plan 审批锁定已发布版本，执行按锁定版本准入；子运行 `waiting` 暂停 Plan                                                         |
| WF-13 | 属实（用户选择根治） | App 异步 HTTP 按 Run Policy 跨 Host 放置；服务端 Host 一次完成鉴权、配额与幂等，状态、事件和取消代理到执行 Host                 |
| WF-14 | 属实                 | 通知链接指向现有运行详情；人工输入事件进入 Companion 目录与推送                                                                 |
| WF-15 | 属实（用户决定）     | 手机「从此处运行」「仅运行此节点」与 Inspector 单步走 Host 草稿预览                                                             |
| WF-16 | 属实                 | 撤销发布后版本历史仍可见                                                                                                        |
| WF-17 | 属实                 | 打开或运行 Playbook 派生图的每个入口都经 `fresh-workflows` 端口读取最新编译                                                     |
| WF-18 | 属实                 | 依赖清单只收子工作流调用，完成订阅来源不再算依赖                                                                                |
| WF-19 | 属实                 | 恢复并发派发，不阻塞启动；仍被持有的租约在到期后重查                                                                            |
| WF-20 | 属实                 | 执行运行的 Host 扫描自己的 pending/running 行；重投保留原触发时间                                                               |
| WF-21 | 属实                 | 固定到 `local` 或本机的 File Watch 正常注册                                                                                     |
| WF-22 | 属实                 | 新增来源 `"trigger"`，所有自动入口与转发都携带它                                                                                |
| WF-23 | 属实                 | 远端运行详情分页读取 Host 事件，查无运行时显示未找到                                                                            |
| WF-24 | 属实（用户决定）     | `/plan to-workflow` 导出独立普通节点，不再读写源计划                                                                            |
| WF-25 | 属实                 | 风险门只认本次执行范围内实际批准的审批，循环逐轮询问且门控循环体                                                                |
| WF-26 | 属实                 | 触发时隙的调用身份不含调用方，跨 Host 同一时隙只准入一次                                                                        |

修复中另外发现并修复的同类问题：嵌套循环缓存键、`ai.ensemble` 未使用锁定版本、工作流级 branch/continue 失败未持久化路由、needsHuman 被循环失败策略吞掉、草稿部分运行恢复为整图、`draftScope` 进入 Companion 同步、崩溃后 Plan 运行永远停在 executing、触发 handoff 把非 UUID 的时隙键当作传输 Idempotency-Key（所有 Host 都以 400 拒绝）。

## Knowledge

| ID  | Statement                                                                             | State       | Basis                                                                    | Depends on |
| --- | ------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------ | ---------- |
| O1  | 审查的当前工作树 HEAD 起点为 `93b7406a3c11005eea8209f8c8950a6e57e66864`，存在并行改动 | Observed    | 2026-11-18，Git HEAD 与按路径状态、diff                                  | -          |
| O2  | 产线入口存在版本与结果不一致                                                          | Verified    | 2026-11-18，WF-06、11 合成测试，其他入口读源码                           | O1         |
| O3  | 当前恢复会改变运行元数据和分支选择                                                    | Verified    | 2026-11-18，WF-01、02 对合成数据故障注入                                 | O1         |
| O4  | Full Preview 会发布 completion，超时后可重复启动仍未停止的 executor                   | Verified    | 2026-11-18，WF-03、04 的编排器探针                                       | O1         |
| O5  | 旧租约、镜像前准入空档、完成订阅依赖、循环审批和跨 caller 去重均有反例                | Verified    | 2026-11-18，WF-18、19、20、25、26 对抗探针                               | O1         |
| H1  | 主要故障来自相同职责在入口之间使用不同版本或状态                                      | Verified    | 适用于验证记录列出的入口，2026-11-18                                     | O2,O3,O4   |
| H2  | Headless 未安装 window 导致 TS 订阅初始化跳过                                         | Invalidated | Serve 先调用 `installFakeIndexedDb`，运行时 shim 设置 window，2026-11-18 | O1         |
| G1  | 明确功能、缺口、缺陷、跨模块断点和业界对标                                            | Agreed      | 用户委托                                                                 | -          |
| C1  | 验证使用合成数据与本地主机，外部真实账户和动作保持原状                                | Observed    | 本次审查条件，2026-11-18                                                 | G1         |
| O6  | 26 项修复与 8 个同类问题已提交到 dev                                                  | Observed    | 2026-11-21，`8ce8648bbb`、`3374d020a1`、`c87f0de0b4`、`bd512e3355`       | O1         |
| O7  | 当前基线为 c9157b4f8e，复查聚焦 Visual Workflows                                      | Observed    | 2026-12-02 Git、拥有模块和组件入口                                       | -          |
| O8  | 活动态可被清空，历史批删缺墓碑                                                        | Verified    | 2026-12-02 R02-01/04，组件与 fake-indexeddb 探针                         | O7         |
| O9  | 桌面布局可丢新增节点，重试等待被报失败                                                | Verified    | 2026-12-02 R02-02/03，受控 Promise 与组件探针                            | O7         |
| O10 | 历史和准入读放大，稀疏图布局未见 Long Task                                            | Verified    | 2026-12-02 R02-06/07/09，合成 Chromium 微基准                            | O7         |
| O11 | 通用发布仍以 production 为目标                                                        | Observed    | 2026-12-02，publication-lifecycle.ts 与 Workflow App gate                | O7         |
| C2  | 本轮评估使用隔离数据与只读审查                                                        | Observed    | 2026-12-02 原请求、探针与 Git diff                                       | -          |
| O12 | 旧 owner 可覆写新租约并持久取消待审批                                                 | Verified    | 2026-12-02，ADV-01/02 受控 lease 与真实运行器                            | O7         |
| O13 | 补跑游标和版本删除可丢已计划/被引用资源                                               | Verified    | 2026-12-02，ADV-03/04 Dexie 与真实 App 发布                              | O7         |
| O14 | 编辑、确认、导入和 Last Run 在边界上失配                                              | Verified    | 2026-12-02，ADV-06 至 ADV-11 的组件/存储/事件反例                        | O7         |
| O15 | 取消后的底层写入、移动详情读放大及草稿恢复覆盖                                        | Observed    | 2026-12-02，ADV-05/12 移动端/13 源码路径                                 | O7         |
| G2 | 给出工作流埋点在用户诊断与产品决策上的缺口、反例、优先级和业内参照 | Agreed | 用户请求，2026-12-10 | - |
| O16 | Workflow 产品 catalog 仍为四类生命周期事件，编辑器打开另有通用就绪事件 | Observed | 2026-12-10，源码调用和出口，V20 | - |
| O17 | 取消请求、恢复、草稿、采样和持久化可让事件计数或耗时与持久状态失配 | Verified | 2026-12-10，内存目的地和 fake-indexeddb，V19 | O16 |
| O18 | Runs 的分母包含等待，未筛选统计受分页影响，库的活跃与今日失败标签也有反例 | Verified | 2026-12-10，实际 IndexedDB 查询和固定夹具，V19 | - |
| O19 | 首次价值缺业务结果事件，跨流程诊断与触发异常下钻范围有限 | Observed | 2026-12-10，catalog、Workflow Runs、Scheduler 和准入源码，V20 | O16 |
| Q1 | 参与上报的安装覆盖率与生产数据偏差有多大 | Open | 2026-12-10，需有授权的遥测目的地与生产对账，V22 | O16 |
| G3 | 独立证伪上轮结论，给出遗漏、过度判断和修复顺序 | Agreed | 用户请求，2026-12-10 | G2 |
| O20 | PostHog 配置通过后令牌可被请求体扫描拦截，分类关闭后旧批还可重试，Brain 两项配置能交叉 | Verified | 2026-12-10，原始 sender 与扫描器，模拟出口，V24 | O16 |
| O21 | 草稿排队、正式重投、竞争终态及 App 额度存在可复现的持久状态和调用结果分歧 | Verified | 2026-12-10，编排、真实准入和 DB，V23/V24 | O17 |
| O22 | 本机长日志及配对清理日志都可能被显示为完整，部分日志可低报费用 | Verified | 2026-12-10，组件、真实 Dexie API、模拟 Host 和 Blob，V23 | - |
| O23 | Scheduler 时间窗和归属有反例，库缓存跨 Host 数据目标，干净首启标记与首次可上报时机分离 | Verified | 2026-12-10，统计查询及纯产品映射，V23/V24 | O18 |
| O24 | Settings、Agent Runs、Job Center 已有跨流程入口，Usage 和治理已有部分可复用信号 | Observed | 2026-12-10，挂载入口和消费链，V25 | - |
| G4 | 用状态机复查可疑迁移并回放最短反例 | Agreed | 用户请求，2026-12-10 | G3 |
| O25 | 本机 App 的 waiting 提前释放 invocation 配额，跨 Host 的 waiting 继续占额 | Verified | 2026-12-10，本机正式 runner 配额探针与模拟跨 Host 回报，V28 | O21 |
| O26 | 22 条规则有有限反例，覆盖执行归属、投递和展示，守卫对照满足同一组规则 | Verified | 2026-12-10，三套 TLA+ / TLC 状态图与报告，V27 | O20,O21,O22,O23 |

## Problem frame

从编辑、发布、触发、执行、人工等待到恢复和运营，以预期的版本、结果与后续动作是否一致为判断标准。审查产出可供排期的静态和动态证据（G1、C1）。

## Complexity profile

2026-12-02 更新。审查是文档与隔离验证，后续实现的 scale 为中、technical 为中、coupling 为高、requirement 为中、verification 为高、risk 为高。单机索引已有。跨 Shell 取消、墓碑和恢复要用真实设备验证，团队环境晋升和队列的产品选择还需确定。

| Dimension    | Rating | Why / what would resolve it                                       |
| ------------ | ------ | ----------------------------------------------------------------- |
| scale        | high   | 涉及画布、TS 编排、触发投影、Rust、App API 与跨设备分派           |
| technical    | high   | 准入快照、版本锁、路由决定、租约和 waitpoint 的恢复语义相互影响   |
| coupling     | high   | 同一流程被 Chat/IM、Scheduler、Mobile、Agent、App、CLI 和插件消费 |
| requirement  | medium | 审查目标清楚。实际业务对 SLA、重复投递及发布流程的偏好需另定      |
| verification | high   | Jest 可验证特定语义，双 Host、真机和真实外部投递需独立环境        |
| risk         | high   | 可能错版、漏跑、重复动作、审批状态错乱和成功误报                  |

2026-12-10 埋点复查为 Standard。审查规模中，覆盖产品事件、编排与 UI 统计。技术复杂度中，逻辑 run、attempt 和不同阶段已有部分本地数据。耦合高，同一口径跨浏览器、Tauri、Capacitor、Headless 与 Scheduler。需求清楚，激活指标作为候选待产品实证。运行语义可本地验证，跨端归因和采集代表性要求实机与数据访问。错报影响运营决策，新增字段涉及同意和内容边界。

## Risks

| ID  | Risk (impact)                             | Severity | Source                                        | Claim                                    | Refuted by                               |
| --- | ----------------------------------------- | -------- | --------------------------------------------- | ---------------------------------------- | ---------------------------------------- |
| R1  | 恢复后运行身份、上下文或判路丢失          | high     | ADR-0061、故障注入                            | 同一 run 恢复时保留正式触发和路线        | 恢复走错根或执行原未选分支               |
| R2  | 草稿影响生产和下游                        | high     | ADR-0081、ADR-0239                            | 生产路由锁在发布版本，预览信号隔离       | 草稿改变生产匹配或测试产生生产事件       |
| R3  | 调度、Webhook 或异步调用虚报受理          | high     | ADR-0011、投递故障模型                        | 投递、准入、终态各有可追踪记录           | 成功响应无运行或持久待办                 |
| R4  | Mobile、Scheduler、Agent 与工作流发生错版 | high     | ADR-0034、跨入口独立复核                      | 用户操作、执行版本和 Host 一致且可见     | Saved/Delivered 时实际图或受理不一致     |
| R5  | 外部副作用复发或审批结果被更改            | high     | Temporal Activity、Camunda Incident、故障注入 | 已完成的决定和已持久化副作用有恢复凭据   | 第二次动作与第一次重叠，或批准被恢复改写 |
| R6  | 清除活动运行或覆盖编辑                    | high     | R02-01/02 回放、ADR-0011                      | 活动态与布局期间的编辑都保留             | 删除容量凭据或丢节点                     |
| R7  | 历史导致准入与界面随积累变慢              | high     | R02-06/07，Chromium 测量                      | 首页与容量读取受业务范围约束             | 拿 10,000 条已结束运行复测               |
| R8  | 用户对版本、Host 与等待状态误判           | medium   | R02-03/05、ADR-0061                           | 一次运行的受理与状态可追踪               | 等审批报失败、启动无定位                 |
| R9  | 租约转移后终态、审批或外部动作失真        | high     | ADV-01/02/05，ADR-0061                        | 恢复 owner、审批和运行终态一致           | 转移后原 owner 写终态或作废审批          |
| R10 | 调度、版本治理丢失活跃引用或事件          | high     | ADV-03/04，ADR-0081                           | 每个应补时隙有受理记录，运行依赖均可解析 | 暂态失败跨过时隙，线上 release 锁悬空    |
| R11 | 破坏性操作跨目标，草稿或诊断数据被替换    | high     | ADV-06 至 ADV-13                              | 确认、版本和来源绑定实际对象             | 确认 A 删 B 或 B 带 A 的错误             |
| R12 | 运行边缘与查询出现重复、缺失或分母漂移 | high | WT-01 至 WT-04 | 同一 run 可还原唯一终态，统计随业务范围变化 | 重复取消、恢复双开始、跨页改变总体值 |
| R13 | 用户查不到未生成 run 的触发故障，产品难量化首个价值 | medium | WT-05、WT-06、WT-08、WT-09 | 从触发回执能定位结果，漏斗阶段有可关联的业务事件 | 有接收却查不到 outcome，或以预览作为正式产出 |
| R14 | 支持资料和后续遥测带出用户内容 | medium | WT-07、PostHog 与 OTLP 出口 | 支持包默认脱敏，遥测按目的地和授权走最小字段 | 合成输入、图参数、错误原文或提示词出现在默认分享产物 |
| R15 | PostHog 发送失败、授权撤回后重试或发送至非预期配置对 | high | WTA-01 至 WTA-03 | 公开 token 可发送，已关类别不可再重试，目的地配置成对 | 本机误拦、关闭分类后触发回调、混合配置送到其他 origin |
| R16 | 并发与配额、终态及发布后效果失真 | high | WTA-04、WTA-05、WTA-12、WTA-13 | 排队保 FIFO，唯一 owner 提交终态，取消释放配额 | 幂等重投提前执行、重复成功、终态仍占额度 |
| R17 | 不完整历史和样本被当作全量，或 Host/队列归属错误 | high | WTA-06 至 WTA-11 | 展示标注完整性，统计用真实范围并按授权定义 cohort | 第 2001 条不可达、清理日志被标完整、其他 Host 数字被复用 |
| R18 | 本机或跨 Host 的等待配额策略不一致 | high | WTA-14 | 相同 App 配额在两种执行位置对同一非终态给出一致结果 | 本机 waiting 释放名额，跨 Host waiting 保留名额 |

## Verification obligations

| ID  | Risk           | Method                                   | Independence   | Evidence                                                                                              | Coverage                                              | Status  |
| --- | -------------- | ---------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------- |
| V1  | R1,R2,R4,R5    | 本地 Jest 与隔离故障注入                 | tool           | 现有 8 suites / 227 tests 通过。合成检查证实 WF-01 至 WF-06 的反例及 WF-10、11、14、16、18 的指定断面 | 惰性流程、模拟 IPC 边界、真实状态逻辑、fake-indexeddb | failed  |
| V2  | R2,R3,R4,R5    | 独立源码复核及反向追踪                   | fresh-reviewer | 三路独立源审查，表中每项入口与下游对应源码                                                            | 发布/编辑路径、触发/运营、运行恢复                    | passed  |
| V3  | R2,R4          | Chromium 浏览器路径抽样                  | tool           | 现有 4 用例均未通过账号/持久化边界。独立 smoke 创建、保存和手动运行成功，完整导航重开停在账号创建     | 本地开发浏览器，未覆盖静态导出和 Native               | failed  |
| V4  | R1,R3,R4,R5    | 原生重启、配对、真实 provider 与投递验收 | real-env       | 本地合成环境，Windows WebView2、独立真机和真实投递环境未验证                                          | Tauri、Headless↔Companion、Mobile 与真实外部动作      | blocked |
| V5  | R1,R2,R3,R4,R5 | 逐项对抗复核及隔离重放                   | tool           | 反例和对照用例见「对抗复核验证」，原 227 项通过                                                       | TS、fake-indexeddb、模拟 native mirror 和时钟         | failed  |
| V6  | R1,R2,R3,R4,R5 | 修复后的回归 Jest 与类型检查             | tool           | 三个提交涉及的 126 个测试套件中 3359 项通过，6 项失败均为既有问题；`pnpm typecheck` 中本次文件零错误  | TS、fake-indexeddb、模拟 IPC 与 transport             | passed  |
| V7  | R1,R3,R5       | Rust crate 测试                          | tool           | cognia-scheduling、cognia-companion-bus 全通过；cognia-companion-rpc 511 通过，1 项为既有失败         | 不含 cognia-companion crate 与 src-tauri 编译         | passed  |
| V8  | R3,R4          | cognia-companion 测试与 src-tauri 编译   | tool           | 磁盘不足 3 GB，未运行                                                                                 | ws_bridge 主题列表与 output_registry                  | blocked |
| V9  | R6,R8          | 组件反例与运行存储 round trip            | tool           | 4 个反例复现，8 套件 336 个定向回归通过                                                               | jsdom、fake-indexeddb，部分运行状态注入               | failed  |
| V10 | R7             | 隔离 Chromium 规模趋势                   | tool           | 历史读取和容量扫描随样本数上升，稀疏布局样本无 Long Task                                              | 1,000 至 10,000 行，100 至 500 节点                   | failed  |
| V11 | R6,R8          | 当前 Chromium 编辑与运行主路径           | tool           | 标准 preflight ABI pin 不匹配，直接 Next dev 首例 beforeEach 超时                                     | Chromium dev，静态导出未验                            | blocked |
| V12 | R1,R6,R7,R8    | 真实进程和产品负载验证                   | real-env       | 本轮仅有隔离数据、源码、组件探针                                                                      | 原生、配对、慢设备、密图和线上负载                    | blocked |
| V13 | R3,R4,R8       | 入口、部署和参考实践交叉检查             | self           | 查到版本分歧、落地路径与当前主来源                                                                    | 预览、library、生产发布、容量及运营                   | passed  |
| V14 | R9,R10,R11     | 独立源码审查和受控反例                   | fresh-reviewer | 三个方向发现候选，父会话复核断言与范围                                                                | 运行/Ingress/历史，不接入外部系统                     | passed  |
| V15 | R9,R10,R11     | 合并运行现有回归及合成反例               | tool           | 14 套件 81 项通过，10 项异常行为可复现                                                                | Jest、Dexie、模拟时钟/owner 与 RPC                    | failed  |
| V16 | R9,R11         | 取消与草稿恢复路径源码复核               | self           | ADV-05/13 命中实现分支                                                                                | 源码，保留实测边界                                    | passed  |
| V17 | R7,R9,R10,R11  | 真环境、正式 Browser E2E 和新性能基准    | real-env       | 本轮未执行双进程/配对/正式 E2E，画布 p95 未测                                                         | 原生、真实 Cron、设备和外部动作                       | blocked |
| V18 | R7             | 画布 Last Run 查询数量测量               | tool           | 12 次运行，13 次 toArray，ADV-12                                                                      | Jest、Dexie 查询计数，未测耗时                        | passed  |
| V19 | R12 | 重跑现有 Jest 与合成反例 | tool | 12 套件 161 项通过，另 8 个隔离探针均复现当前行为 | 真实 TS 编排与 Dexie API，fake-indexeddb，内存目的地，受控时钟和故障 | passed |
| V20 | R12,R13,R14 | 追踪入口、事件、出口与 UI，核对官方实践 | self | WT-01 至 WT-09 各有源码与验收，复核 n8n、Zapier、Temporal、OpenTelemetry、Amplitude 官方资料 | 本地 dev 快照和 2026-12-10 公开文档，确认实现边界和功能差距 | passed |
| V21 | R13 | 在 Chromium 验证历史到详情与重载 | tool | 列出两例，定向执行退出 1，两例均在首次导航超时，eager 预热首页 100 秒无响应，治理检查通过 | Chromium dev 与合成夹具，应用路径断言未到达 | blocked |
| V22 | R12,R13,R14 | 真实端到端事件对账与分享包检查 | real-env | 需要受控上传目标与配对租约场景，未测正式三端及生产事件 | 真机、真实 Headless、触发投递与合格上报样本 | planned |
| V23 | R12,R16,R17 | 主会话 Jest 运行与组件反例 | tool | 7 套件 103 项通过，含 5 条新反例。验证真实编排、加密目标切换、页面和 Blob | fake-indexeddb、模拟 Host 与遥测出口 | passed |
| V24 | R15,R16,R17 | 独立审查的队列、产品和投递探针及主会话重跑 | tool | 队列 6 项通过，4 组产品探针和 2 份 Node 脚本退出 0 | 受控 lease、队列和额度，合成配置和统计，无实际外部发送 | passed |
| V25 | R13,R15,R17 | 三路新上下文审查与主会话反向追踪 | fresh-reviewer | 结论写入 WTA-01 至 WTA-13，旧范围裁定含已有入口和真实失败边界 | 当前可见源、ADR 与设置文本 | passed |
| V26 | R15,R16,R17 | 真实采集目的地、设备、投递、授权切换和现场频率 | real-env | 本轮使用受控数据和模拟出口，真实效果待验 | 实际 PostHog、配对 Host、三端、生产 Scheduler 及 Webhook | planned |
| V27 | R12,R15,R16,R17,R18 | 三个现状 TLA+ 模型及同规则候选守卫对照 | tool | 现状 74 状态、103 迁移、22 条规则有反例，候选 70 状态、99 迁移、26 条明确业务规则均通过 | 有限迁移和确定的合成输入，终止自环 | passed |
| V28 | R12,R15,R16,R17,R18 | 用代码重放最短反例并验证等待额度分歧 | tool | 执行 7 项、跨 Host 控制 1 项、历史和遥测 13 项；Node 出口与 Scheduler 探针亦通过 | fake-indexeddb、模拟 transport、受控并发与 Blob，无真实账号或出口 | passed |

## Decisions

| ID  | Date       | Decision                                                                               | Action    | Based on    | Reversal trigger                             |
| --- | ---------- | -------------------------------------------------------------------------------------- | --------- | ----------- | -------------------------------------------- |
| D1  | 2026-11-18 | 通过源码与无外部动作的样例解释跨层失配并提出优先级                                     | diagnose  | G1,C1       | 需要针对实际账户和设备复核或进入实施         |
| D2  | 2026-11-18 | 建议交付顺序先保留运行语义，再统一发布和入口状态，最后补运营能力                       | diagnose  | O2,O3,O4    | 新证据推翻反例，或实际业务影响要求调整优先级 |
| D3  | 2026-11-18 | WF-18 升至 P1，新增 WF-19 至 WF-26，按证据收窄 Webhook、Scheduler 与 Plan 外推         | diagnose  | O5          | 源码契约或复测结果变化                       |
| D4  | 2026-11-20 | 用户决定：手机为 Host 草稿预览、Plan 锁定已发布版本、Plan 独立导出、动态应答留在接收端 | implement | O6          | 产品要求改变                                 |
| D5  | 2026-11-20 | 用户选择根治 WF-13：App 异步运行跨 Host 放置，服务端 Host 保留鉴权、配额和幂等         | implement | O6          | 双 Host 验收失败                             |
| D6  | 2026-11-20 | 删除无人读写的 `workflowTriggers` 表（Dexie v260）                                     | implement | O6          | 发现仍有读取方                               |
| D7  | 2026-12-02 | 先保护活动运行和编辑，再统一准入反馈与有界历史读取                                     | diagnose  | O8,O9,O10   | 真 Host 案例或运行分布改变优先级             |
| D8  | 2026-12-02 | 稀疏图证据支持优先查数据路径，Worker 投入待密图基准                                    | diagnose  | O10         | 密集图或慢设备测出布局阻塞                   |
| D9  | 2026-12-02 | 用已有 Eval 与 pin 连接工作流发布和历史复现                                            | diagnose  | O7,O11      | 生产环境晋升或审计需求明确                   |
| D10 | 2026-12-02 | 先修复 lease fence、Cron 受理记账、引用保护和确认目标                                  | diagnose  | O12,O13,O14 | 真实故障证据改变排期                         |
| D11 | 2026-12-02 | 保留三个源码候选的实测义务                                                             | diagnose  | O15         | 取消时序、负载或 UI 流程反证                 |
| D12 | 2026-12-10 | 优先修逻辑运行、准入与终态的记账和展示口径，再交付触发诊断与首次价值漏斗 | diagnose | O17,O18,O19 | 若真实路径已由另一个权威出口提供完整可对账数据，则调整接入来源 |
| D13 | 2026-12-10 | 先处理遥测出口与撤权，再保证准入、终态、队列和配额能对账，最后上线产品统计 | diagnose | O20,O21,O22,O23,O24 | 实机及生产数据的影响规模或正式授权规则会调整优先顺序 |
| D14 | 2026-12-10 | 保留当前规则的状态机验收，实施前明确等待是否占用 App 配额并统一本机和跨 Host 投影 | diagnose | O25,O26 | 若产品明确按执行位置采用不同等待策略，则保留差异并修正文案与报表 |

## Residual risks

| ID  | Residual                                                                                                    | From | Why still open                                                                                                                                           | Next action                                                | Status |
| --- | ----------------------------------------------------------------------------------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------ |
| X1  | 恢复、预览、超时、事件草稿路由及保存属性存在可复现反例                                                      | V1   | 已修复，反例转为正式回归（V6）                                                                                                                           | 真实入口验收见 X3、X4                                      | closed |
| X2  | 浏览器保存重开与分支用例仍缺证据                                                                            | V3   | 开发账号在整页重开后回到创建页面                                                                                                                         | 在独立静态 E2E 产物复查账号与 Dexie 重开，再跑四个现有用例 | open   |
| X3  | 原生进程死亡、实时配对同步、Cron/公开 Webhook 投递、实际审批与 provider 行为                                | V4   | 合成探针的存储、执行和传输条件有限                                                                                                                       | 使用隔离账户、真实配对设备和惰性/有幂等键的外部操作验收    | open   |
| X4  | 恢复排队与孤立 pending 修复、跨 Host occurrence 去重、审批图行为、手机状态尚待对应端验收                    | V5   | 隔离反例无法覆盖实际启动、传输和设备                                                                                                                     | 用原生强制退出、双 Host 同一时隙、真机和独立审批记录验证   | open   |
| X5  | cognia-companion crate 测试与 src-tauri 的 output_registry 编译未运行                                       | V8   | 磁盘不足                                                                                                                                                 | 释放空间后运行 `cargo test -p cognia-companion` 与桌面构建 | open   |
| X6  | WF-13 跨 Host App 运行只有假 transport 测试；`auto` 只比对目标的活跃部署；Headless 服务端没有远端 Host 名单 | V6   | 需要两台真实 Host                                                                                                                                        | 双 Host 验收异步 App 运行、状态代理、取消和配额回写        | open   |
| X7  | plugin-contract 类型变化使 authoring kit pin 失效                                                           | V6   | 已按 §26 重建 kit 8a2f6779e269（Host pin 96e52b1ebd，`authoring-kits` 2024c6d），cognia-plugins lock 6e8b450；下载校验、typecheck 与 76 个前端包构建通过 | 无                                                         | closed |
| X8  | 活动态、批删同步、排版与等待反馈尚待修复                                                                    | V9   | 合成反例已复现                                                                                                                                           | 加终态保护、墓碑及受版本保护的排版                         | open   |
| X9  | 历史读取和容量放大、密图体验待实测                                                                          | V10  | 微基准有范围，详情和真实慢机未测                                                                                                                         | 有界查询和真实工作流 p50/p95 A/B                           | open   |
| X10 | 当前基线的 Chromium 完整主路径缺验证                                                                        | V11  | ABI pin 阻断且备用 dev 冷启动超时                                                                                                                        | 校验 kit，通过标准 dev 或新静态产物验证                    | open   |
| X11 | 真实强杀、配对、审批与真实负载未验                                                                          | V12  | 隔离环境没有待验真实运行条件                                                                                                                             | 以惰性动作验证原生恢复、双 Host 和设备                     | open   |
| X12 | 11 项隔离复现或测量仍待修复                                                                                 | V15  | 当前行为复现                                                                                                                                             | 以 ADV 预期写回归并修复                                    | open   |
| X13 | 真进程、配对、取消后的写入和编辑器历史性能待实测                                                            | V17  | 上轮 E2E 阻塞，且探针在隔离环境                                                                                                                          | 用双 owner、真实设备和 bounded 样本验证                    | open   |
| X14 | 浏览器运行尚无历史导航证据 | V21 | 开发服务器首次编译未在两个用例的 60 秒窗口内完成 | 准备新鲜静态 E2E 产物并复跑两例 | open |
| X15 | 真实运行、产品上传代表性及默认脱敏包未核验 | V22 | 当前样本是本地惰性运行与内存遥测出口 | 在受控采集目的地按 run 和 occurrence 对账三端与 Headless，并检验默认导出 | open |
| X16 | 真实目的地、设备与并发下的频率及影响未知 | V26 | 目前验证了路径和反例，使用测试数据及模拟出口 | 用隔离账户和合成工作流从三端与 Host 对账，核对生产采集规模 | open |

## Outcome

| ID  | Signal                                   | How / when measured                              | Result                                                        | Status  |
| --- | ---------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------- | ------- |
| M1  | 缺口、缺陷、联动、业界实践四项可用于排期 | 按需求核对能力盘点、发现、来源、优先级和复测条件 | 复核后 26 项发现，其中 16 P1、10 P2。逐项裁定和验证边界已记录 | met     |
| M2  | 原始反例在真实 Shell 与设备上不再复现    | 原生强制重启、真机配对和双 Host 投递             | 未测量                                                        | pending |
| M3  | 当前缺口、UI/UX、性能和业内对照可排期    | 审阅可复现反例、源码与官方证据                   | 5 项体验/正确性、4 项性能及缺口矩阵                           | met     |
| M4  | 真实设备生命周期与性能趋势得到验证       | 原生恢复、配对与真实图 p95                       | 待测，见 V11/V12                                              | pending |
| M5  | 找到并证实新增工作流反例                 | 与上轮去重并用隔离场景复核                       | 13 项新增，其中 11 项可复现或测量                             | met     |
| M6  | 真实环境重现并验收关键运行契约           | 双进程、原生 Cron 和配对重连                     | 待测，见 V17                                                  | pending |
| M7 | 埋点差距可被复测与排期 | 核对用户任务、产品指标、证据和参照 | 九项发现，含四组可复现口径问题和五项功能缺口 | met |
| M8 | 真实运行与看板口径对账，激活候选可验证 | 上线后在合格样本验证首个价值与复用，按实际终态/受理记录查漏重 | 尚待实施和采集 | pending |
| M9 | 经独立反证后明确边界、优先级和旧结论的取舍 | 三路审查与可重复探针复核 | 记录 13 组新增发现与四项旧结论裁定 | met |
| M10 | 状态机能复查原有逻辑并发现可重放的新分歧 | 三个模型的 TLC 输出与调用方、DB、配额回放 | 确认 WTA-14 本机与跨 Host 的等待额度语义不同 | met |
