---
title: "0259 — 旅程按现场 SLO 评判，Host 容量按开放到达率评判"
description: "现场性能数据（Web Vitals 与聊天 turn 阶段）在单独且默认关闭的同意下，发往 cognia-services 中的官方 Cloudflare Worker，按版本、运行壳、OS、形态和粗粒度设备档分组。聊天 turn 是第一条有 SLO 的旅程：可用性只计应用负责的失败，时延只计应用可控的阶段。Host 在 /metrics 中记录同一条旅程。压测按计划到达率发压，由共用一份场景契约和报告契约的两个运行器完成：Gateway 基准目标和 Node 版 Host 容量运行器。容量按不变量和实测拐点评判，在专用 staging VM 上运行，目前不进任何门禁。"
---

# ADR 0259 — 旅程按现场 SLO 评判，Host 容量按开放到达率评判

**状态：** 已接受
**日期：** 2026-11-23

**相关：**
- [ADR-0035](./0035-rust-performance-dashboard)：录制、共享分桶表 `protocol/perf-histogram-buckets.json`，以及本 ADR 沿用的环境身份。
- [ADR-0074](./0074-otel-native-telemetry)：行为遥测的同意、目的地模型和现场上报要经过的 PII 闸门。
- [ADR-0127](./0127-chat-render-transport-efficiency)：衡量这条旅程所用的聊天 turn 阶段（`CHAT_TURN_PHASES`）。
- [ADR-0059](./0059-cloud-deployment-headless-brain)：Host 的 `/metrics` 和 compose 的 observability profile。
- [ADR-0211](./0211-public-status-measures-the-relay-it-names)：cognia-services 中带契约包、由 app 固定版本的 Cloudflare Worker，本 ADR 照此建设。

**证据：** 审计 `docs/evidence/2026-11-23-performance-observability-load-audit.md`（发现 F13、F17、F19；残余风险 X2、X3、X4）。校正轮（计划 `docs/plans/2026-11-23-performance-evidence-correction.md`，决定 P1）把这三项延后。容量矩阵：`docs/evidence/2026-11-11-multi-session-user-concurrency-assessment.md`。计划：`docs/plans/2026-11-23-performance-slo-and-capacity.md`。

## 背景

2026-11-23 校正轮之后，单台设备或单个基准给出的数字可以信任：阶段有明确边界，分布先合并再求分位数，部分拒收可见，缺样本的门禁会失败。仍缺三样东西。

- **没有现场视图。** Web Vitals（`lib/perf/web-vitals.ts`，经 `lib/telemetry/events/track-event.ts` 以 `app.web_vital` 上报）和聊天 turn 阶段只存在于各台设备。官方构建没有配置托管 PostHog 项目，cognia-services 也没有遥测接收端，所以现场样本到不了任何人手里。没有东西按版本、运行壳或设备分组。Web Vitals 的 store 忽略送达结果。没有任何旅程有 SLO 或告警。
- **Host 上没有旅程。** `/metrics` 统计 RPC 请求、按原因的拒绝和按结果的延迟（`crates/cognia-companion/src/metrics.rs`），但没有统计聊天 turn 及其阶段。
- **没有按计划速率的负载。** `crates/cognia-gateway/benches/gateway_e2e.rs` 要等上一批完成才发下一批，上游也是立即应答。没有东西运行阶梯、突发、长稳、过载恢复、弱网或公平场景。2026-11-11 的评估写好了矩阵，但没有运行器。

在仓内搜索，没有负载运行器（k6、Locust、Artillery、autocannon、Goose），没有按时间预先规划到达、不等完成的调度器，也没有带延迟模型的 provider 桩。现有确定性 fixture（`scripts/smoke/agents/fixture-model.ts`、`tests/conformance/anthropic-server/`、Gateway 基准的上游）都是立即应答。已有的部分在下文复用：响应分类器 `benches/support/responses.rs`、共享分桶表、用于 DPoP 设备会话的 `@cognia/companion-client`、`scripts/smoke/compose-smoke.mjs` 的配对和数据准备步骤、`packages/provider-types` 的 provider 错误分类，以及 compose 的 observability profile。

## 决定

### 1. 现场性能数据发往 cognia-services 中的官方 Worker

cognia-services 新增单元 `services/perf-server/`，运行 Cloudflare Worker `cognia-perf`，写入一个 Workers Analytics Engine 数据集。新增包 `packages/perf-contract`（`@cognia/perf-contract`），存放双方必须一致的内容：批次结构、事件白名单、维度枚举、取值范围，以及 §6 的 SLO 定义。app 通过服务仓 pin（`integrations/cognia-services.json`）使用它，方式与 `@cognia/status-contract` 相同。契约变更先落在 cognia-services。

- 分位数用 `quantileExactWeighted(q)(value, weight)`，其中 `weight = _sample_interval / clientSampleRate`。客户端采样和 Analytics Engine 自己的采样都因此被还原。
- Analytics Engine 保留三个月数据，足以容纳 28 天的 SLO 窗口和两个月的历史。
- 每批最多 250 条记录，即 Analytics Engine 每次调用的写入上限。

### 2. 同意：单独的开关，默认关闭

目的地名为“向 Cognia 发送性能数据”，与 PostHog 目的地并列，默认关闭。它还需要行为遥测总开关和每个事件自己的类别，所以发送的内容永远不会超过用户在本地已允许的范围。它只接受契约白名单中的事件：一次访问的最终 Web Vitals、访问摘要和 `chat.turn.measured`。每条记录都经过 `trackEventDelivery` 的规范化和共享 PII 闸门。

只有构建设置了 `NEXT_PUBLIC_COGNIA_PERF_URL`，这个目的地才存在。未设置时，开关显示为“当前构建不可用”，类型中写明，并由测试固定（Rule 7）。无头 brain 不发送现场事件：它不渲染任何东西。

### 3. 轮换的上报者 ID，用限流代替签名

客户端生成一个随机的性能上报者 ID，只存在本地，每 28 天（即 SLO 窗口）更换一次。它从不与诊断安装密钥（`lib/diagnostic-service/installation-identity.ts`）、PostHog `distinct_id`、账号或设备 ID 关联。每组的不同上报者数用它统计。

Worker 按上报者 ID 和客户端 IP 的带密钥哈希限流，校验白名单和契约的取值范围，丢弃超出范围的记录。任何人都能伪造上报，限流和范围校验限制其危害。这些汇总只用于工程报告和告警，不进入用户能看到或付费的任何东西。

### 4. 记录的内容

- **Web Vitals：** 一次访问（页面加载，或一次软导航）中每个测量的最终值，在访问结束时发送：页面被隐藏或卸载，或下一次软导航开始。Analytics Engine 不能替换行，所以不逐次发送更新。A14 的按测量 ID 固定采样决策仍然适用。
- **访问摘要：** 每次访问一条，写明引擎支持哪些指标、实际测到哪些。支持率由它得出。
- **`chat.turn.measured`：** 每个结束的 turn 一条。包含终态（`succeeded`、`cancelled`、`failed`）、失败类别（§6）、`CHAT_TURN_PHASES` 各阶段时长、首段正文绘制前文档是否被隐藏，以及运行通道（本地 sidecar、外部 Agent、配对 Host、router fusion）。不发送 provider ID。
- **维度**，全部是封闭枚举：app 版本（开发构建为 `dev`）、运行壳（`browser`、`tauri-webview`、`capacitor-ios`、`capacitor-android`）、OS 家族、形态（`desktop`、`mobile`）、由 `navigator.hardwareConcurrency` 得出的 CPU 档（≤ 4、5–8、> 8）、引擎提供 `navigator.deviceMemory` 时的内存档（≤ 4、4–8、> 8 GiB）、路由模板（`toReportableRoute`）和导航类型。缺失值记为 `unknown`。粗粒度分档避免记录变成设备指纹。

### 5. 送达与覆盖可见

性能工作区的 Web Vitals 面板按每个指标的最近一次上报和每个目的地，显示结果：已送达、失败、被采样排除、未同意、当前构建不可用，数据来自 `trackEventDelivery` 的返回值。面板还显示当前引擎能测量哪些指标。

Worker 的报告按组给出：样本数、窗口内不同上报者数、各指标支持率、p75，以及 Core Web Vitals 在良好阈值内（LCP 2.5 s、INP 200 ms、CLS 0.1）的占比。样本数低于契约下限的组显示“样本不足”，不给分位数。所有安装中有多少在上报无法计算：目的地默认关闭，没有分母。报告会写明这一点。

### 6. 聊天 turn 是第一条有 SLO 的旅程

单位是一个逻辑 turn、一个终态（ADR-0127，P14）。

**失败类别。** turn 因 provider 响应失败时，类别取自 `ProviderErrorClass`（`packages/provider-types/src/error-class.ts`）：

| 类别 | 来源 | 是否消耗预算 |
| --- | --- | --- |
| `provider` | rate-limit、provider 超时、server-error、context-window-exceeded、content-policy | 否，单独报告 |
| `credential` | auth | 否，单独报告 |
| `quota` | Cognia 用量上限（`member_usage_cap_reached`） | 否，单独报告 |
| `app` | Cognia 自身引发的一切：准入拒绝、运行时崩溃、Host 传输、invalid-request | 是 |
| `unknown` | 未分类 | 是 |

**可用性 SLI：** 成功或被用户取消的 turn，除以已结束的 turn；不消耗预算的类别不计入。

**时延 SLI：** 提交 → 派发 ≤ 500 ms 且 首个 chunk → 首段可见正文 ≤ 100 ms 的 turn，除以收到正文的 turn。绘制前文档被隐藏的 turn 只按第一部分评判。

**目标：** 每个 SLI 在滚动 28 天内达到 99%。这个目标是暂定的，攒满 28 天现场数据后重新确定。

**提交 → 首段可见正文** 包含 provider 耗时，只报告，不计入预算。

**Web Vitals** 本轮只报告（p75 和良好占比），不设 SLO。

SLO 表放在 `@cognia/perf-contract`，列出阈值、目标、窗口、每个窗口的最少事件数和燃烧率窗口。Worker 和 Host 的 Prometheus 规则都读取它，因此只有一份定义。

### 7. Host 在 `/metrics` 中记录同一条旅程

Host brain 通过一条仅限服务平面的命令 `host_turn_observe`，把每个结束的 turn 报告给 Rust 前门。桌面 Host 通过 IPC 使用同一条命令。报告按 brain 的时钟测量：accepted、admitted、dispatched、首段正文、settled。Rust 记录：

- `cognia_turns_total{rail, outcome, failure_class}`；
- `cognia_turn_phase_seconds{phase}`，经典直方图，覆盖 accepted → admitted、admitted → dispatched、accepted → 首段正文、accepted → settled。分桶边界是一个短列表，所有 SLO 阈值都是其中的边界，由测试固定。

不加 person 或 session 标签。每人公平由压测运行器测量（§11），现有的 `cognia_person_brain_*` 仪表保持不变。Host SLO 使用同样的失败类别，时延 SLI 为 accepted → dispatched ≤ 500 ms。渲染发生在客户端，Host 看不到。

每个 turn 只计一次。报告携带 `reportId`：brain 从结束该 turn 的持久 HostState 变更（Host、channel、generation、序号）派生的 UUID，调用时同时作为幂等键发送。Rust 记住最近的报告 ID，重复的报告只确认、不再计数，因此重试的调用、经 RPC 与 IPC 各发一次的报告或重放的提交都不会多计。各阶段不可能出自同一时钟的报告会被拒收：排队等待加派发等待须等于 accepted → dispatched，各阶段须保持先后顺序。记录与输出共用一把锁，每次抓取中每个直方图的 `+Inf` 桶都等于其 `_count`。桌面 brain 即使正在跟随远端 Host，也通过 IPC 向本机 Host 报告。成员的 brain（`person-brain`）可以发送这一报告，不能发送服务平面的其他命令。

一个永不结束的 turn 永远不会被报告，所以卡住的 turn 在上述指标里看不见。同一条命令因此也接受 `{ "inFlight": … }`（代替 `{ "report": … }`，两者恰取其一），即一个 brain 此刻在途的发送：每个阶段有多少条、其中最早的一条已停留多久。阶段为 `accepted`（已提交、尚未 admitted）、`admitted`（派发中、turn 尚未开始）和 `dispatched`（turn 运行中、尚未 settled）。Rust 把各 brain 的合计输出为两个 gauge：

- `cognia_turns_in_flight{phase}`；
- `cognia_turns_in_flight_oldest_seconds{phase}`：最早一条在该阶段已停留的时长，两次快照之间仍持续增长，卡住的 turn 表现为不断上升的时长；阶段为空时为 0。

brain 每个进程随机生成一次 `reporterId`，并给快照编号。新快照替换该 brain 之前的快照，比已持有快照更旧的会被确认并忽略。某阶段的数量或最早一条发生变化时发送快照，持有在途发送期间至少每 30 s 发送一次，最后一条结束时再发送一次。brain 每 15 s 检查一次，空闲时不发送。60 s 未收到快照的 brain 会被移除，最多保留 1,024 个 brain。已退出的 brain 留下的 turn 由恢复流程结束，不算在途工作。这两个 gauge 只计入本 brain 的 HostState 服务 accepted 或 admitted 的发送，桌面端自己发起的运行不在其中。

compose 的 observability profile 增加由契约生成的 recording rules 和多窗口燃烧率告警规则（`--check` 保持一致），并增加 Alertmanager 服务。接收方由运营者选择。工单级规则路由到它。寻呼级规则随附发布，默认路由到空接收方，在规则文件头部标为关闭，并由测试固定。

### 8. 告警发给维护者，目前只开工单级

对于官方现场数据，Worker 的 Cron 每五分钟按多窗口燃烧率评估 SLO：

- **工单级：** 3 天内按 1× 速度消耗预算，并在 6 小时窗口确认。发送到飞书群机器人 webhook（Worker secret），由维护者负责。
- **寻呼级：** 1 小时 14.4×（5 分钟确认），以及 6 小时 6×（30 分钟确认）。在契约中定义，默认关闭（`paging: false`）。报告中显示为关闭，并由测试固定。
- 窗口内事件数低于契约下限时不评估，少量 turn 不会触发告警。
- 每周摘要发送到同一个 webhook。

自托管 Host 通过运营者自己的 Alertmanager 告警（§7）。

### 9. 按计划到达率发压

两个运行器共用一份场景契约（`protocol/load/scenario.schema.json`）和一份报告契约（`protocol/load/report.schema.json`）。

**场景。** 一个场景包含若干阶段（到达率和持续时间）、可选的爬坡、到达过程（恒定或泊松）、在途请求上限、负载组合、网络配置和 provider 桩配置。

**调度器。** 每次到达都按计划时间安排，不论之前的请求如何。没有空闲槽位的到达计为发压端漏发，绝不推迟发送。记录发送滞后（实际发送时间减去计划发送时间）。发压端漏发达到到达数的 1% 及以上，或发送滞后 p99 超过 50 ms 的运行无效：它测量的是发压端。

**报告。** 每个阶段记录：

- 计划、实发、漏发、准入和完成的数量；
- 结果计数，沿用 `benches/support/responses.rs` 的 `Outcome` 分类，另加容量拒绝、限流拒绝和超时；
- 基于 `protocol/perf-histogram-buckets.json` 的延迟分布：首字节时间、首段正文时间、token 间隔、完成时间和准入等待；
- goodput：每秒满足 SLO 阈值的完成数；
- 环境身份（ADR-0035）、commit，以及发压端是否与被测系统同机。

### 10. Gateway 增加按到达率的基准（F17）

`cognia-gateway` 新增基准目标 `gateway_arrival`，与 `gateway_e2e` 共用 `benches/support/`。它的上游是由 provider 配置驱动的慢速流式桩：首 token 时间、token 间隔和输出长度的分布。上游还能注入故障：带 `Retry-After` 的 429、5xx、流中途断开和停滞。Gateway 以真实的限流和并发限制器运行。

`gateway_e2e` 保持闭环，作为代理开销基线（P11）。

### 11. Node 运行器测量 Host 容量（F19）

`scripts/load/` 存放一个 Node 运行器。它复用：

- `@cognia/companion-client`，用于 DPoP 设备会话；
- `compose-smoke.mjs` 的配对和数据准备步骤，移入两者共用的模块；
- `scripts/smoke/agents/fixture-model.ts`，加上 §10 的 provider 配置后作为 provider 桩。

运行器以配对设备身份，通过 HostState `message.enqueue` 发送聊天 turn，并用自己的时钟计时。每个阶段结束后读取 Prometheus。它的完成数必须与 `cognia_turns_total` 的增量一致，它的 429 和 503 计数必须与 `cognia_rpc_rejections_total{reason}` 一致。差异超过 1% 则本次运行无效。

两侧都按状态码和稳定的问题代码归类拒绝，从不依据文字：`rate_limited`、429 上的 `*quota_exceeded` 代码，以及 brain bridge 已满时的 `host_overloaded`。两侧都用 `protocol/load/rpc-refusals.json` 这张表测试。如果连接在回答到达之前断开，可能只有 Host 计入了一次拒绝。每个这样的发送在所有原因合计中最多解释一次多出的拒绝；一旦 Host 事件表明 Host 已接收该发送，它就不能解释任何拒绝。

| 场景 | 形态 |
| --- | --- |
| 预热 | 低速率，5 分钟，不评判 |
| 阶梯 | 逐级提高到达率，每级保持 5 分钟，找出拐点 |
| 突发 | 从拐点的一半跳到三倍，保持 60 秒后回落 |
| 过载恢复 | 拐点的两倍保持 10 分钟，之后降到一半 |
| 长稳 | 拐点的 70% 保持 4 小时 |
| 弱网 | 运行器与 Host 之间接 Toxiproxy：延迟、带宽、连接重置、超时，覆盖 HTTPS RPC 和 WebSocket |
| 公平 | 多人 Host 上一人 10×、八人 1× |
| 混合负载 | 带工具调用的 turn 和外部 Agent 桩与普通聊天并行（运行器镜像仅支持 amd64） |

provider 配置用至少 50 个经维护者模型代理的真实 turn 校准。再以低速率跑一小段真实 provider，确认在该速率下桩与真实 provider 一致。

`load` compose profile 增加 Toxiproxy 和 cAdvisor，由 Prometheus 抓取两者。WebRTC relay 路径走 UDP，Toxiproxy 不代理 UDP，所以不在弱网场景内，记为残余风险。

### 12. 按不变量和实测拐点评判，在 staging 上运行，不进门禁

**不变量。** 每次有效运行都必须满足：

- **发压与测量：** 运行有效（§9），运行器与 Host 指标一致（§11）。
- **过载：** Host 只用带 `Retry-After` 的 429 或容量 503 拒绝，拒绝 p99 在 250 ms 内返回，每个已接受的 turn 恰好结束一次，回复不丢失、不重复。
- **恢复：** 过载结束后 5 分钟内，两个 SLI 都回到目标及以上。
- **长稳：** 30 分钟预热后，RSS 每小时增长低于 5%，打开的描述符和存活任务不增长，没有重启。
- **弱网：** 每台设备都能重连并恢复，帧不丢失、不重复。报告恢复所需时间。
- **公平：** 一人 10× 时，每个 1× 的人仍满足两个 SLI。报告每人准入等待和 Jain 指数。

**拐点。** 两个 SLI 都达标且发压端没有漏发的最高阶梯，即为拐点。它是实测的，不预先设定。第一次被接受的 staging 运行记录它。之后在同一环境身份下，拐点低于上次接受值的 80% 即为回归。

**运行位置。** 本地 colima 环境验证运行器和矩阵本身，报告标为同机，其数字不对外宣称。验收数字来自维护者提供的专用 staging VM：与目标部署同规格，不跑其他服务，发压端在另一台机器上。

**门禁。** 任何 pull request 或发布都不依赖这些运行。结果写入证据台账。在 staging 有两轮稳定结果后，再决定是否设门禁。

## 术语

- **旅程：** 从用户一侧测量、直到终态的一个用户操作；聊天 turn 是第一条。
- **现场数据：** 来自真实安装的测量，区别于基准和录制。
- **开放到达：** 下一个请求按时间规划、不等上一个请求完成的负载。
- **漏发：** 发压端计划了却没能发出的请求，它度量的是发压端。
- **拐点：** SLO 仍然成立的最高到达率。
- **goodput：** 每秒满足 SLO 阈值的完成数。

## 后果

- 官方现场数字只来自主动开启的用户，早期分组很小，很多会显示“样本不足”。全体覆盖率仍然未知。
- cognia-services 增加一个 Worker、一个数据集和一个契约包。每次契约变更 app 都需要升级 pin。Worker 由维护者显式操作部署，从不由 Agent 部署。
- `chat.turn.measured` 和 `host_turn_observe` 让失败类别成为 turn 结束路径的一部分。每个运行通道都必须给失败分类，未分类的失败消耗预算。
- compose 的 observability profile 增加 Alertmanager 和生成的规则。之前抓取 `/metrics` 的运营者会看到新的序列，没有改名的序列。
- 容量工作在有 staging VM 之前不会产生可以引用的数字。在那之前，运行器只是工具，不是证据。

## 被否决的方案

- **托管 PostHog 项目：** 第三方服务，国内访问不稳定，数据出境，且不支持多窗口燃烧率告警。
- **只做自托管汇总：** 官方构建将得不到任何现场信息。
- **默认开启上报：** 推翻 ADR-0074 中行为遥测默认关闭的决定。
- **复用诊断安装密钥给上报签名：** 能防伪造，但会让每条性能记录永久关联到该安装的崩溃报告，而且没有 Ed25519 的旧 WebView 无法上报。
- **两个运行器都用 k6：** 它的到达执行器适用，但 Cognia 的 DPoP 变体和响应分类器都要在 k6 JavaScript 里再写一份。`@cognia/companion-client` 正是为避免这种情况而建。
- **Gateway 也用同一个 Node 运行器：** 分类器要用 TypeScript 重写，而且 Gateway 只监听回环地址。
- **用现有云主机或 GitHub 托管 runner 做验收：** 共享、规格太小或噪声太大，而且发压端会与被测系统同机。
