# Cognia 现场 SLO 与容量压测实施计划

| 项目     | 内容                                                                                                                                                                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态     | 已设计，未实施（2026-11-23）                                                                                                                                                                         |
| 决策记录 | [ADR-0259](../content/docs/en/adr/0259-a-journey-is-judged-by-its-field-slo-and-capacity-by-an-open-arrival-rate.md)（中英文）                                                                       |
| 来源     | [性能面板、遥测与压测审计](../evidence/2026-11-23-performance-observability-load-audit.md) F13、F17、F19（残余 X2、X3、X4）· [校正计划](2026-11-23-performance-evidence-correction.md)“不在本轮范围” |
| 决策过程 | 2026-11-23 三轮追问，12 项决定均由用户确认，见“决策基线”                                                                                                                                             |
| 涉及仓库 | cognia-next（本仓）与 cognia-services（服务仓，固定版本 `e3a457ac64`）                                                                                                                               |

校正轮之后，单台设备和单个基准的数字已经可信。本计划在其上补三件事：现场数据的官方汇总与第一条旅程 SLO（F13），开放到达的 Gateway 基准（F17），以及 Host 的持续容量压测（F19）。

---

## 决策基线

| ID  | 决定                                                                                                                                                                                                               | 覆盖    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| S1  | 现场数据发往服务仓新建的 Cloudflare Worker（`services/perf-server/`），存 Workers Analytics Engine，按 `_sample_interval` 与客户端采样率加权求分位数；契约包 `@cognia/perf-contract` 放服务仓，app 通过 pin 使用。 | F13     |
| S2  | Host 侧聊天 turn 指标进 cognia-server 的 `/metrics`，属于运营方自己的服务指标；compose observability profile 增加规则和 Alertmanager。                                                                             | F13     |
| S3  | 第一条 SLO 是聊天 turn，告警只看应用可控部分：可用性不计 provider、凭据、配额类失败；时延 = 提交→派发 ≤ 500 ms 且 首块→首段可见 ≤ 100 ms；目标暂定 99% / 28 天，攒满 28 天现场数据后重定。                         | F13     |
| S4  | 告警由维护者接收：官方端工单级（1× / 3 天 + 6 小时）推飞书群机器人；寻呼级规则写好但默认关；窗口事件数不足时不评估。自托管由运营者配置 Alertmanager。                                                              | F13     |
| S5  | 同意：新增独立目的地开关“向 Cognia 发送性能数据”，默认关；仍受行为遥测总开关与事件类别约束；只发契约白名单事件。                                                                                                   | F13     |
| S6  | 分组维度：版本、运行壳、OS 家族、形态、路由模板、导航类型，加粗粒度设备档（CPU 3 档，内存 3 档且仅在浏览器提供时），缺失为 `unknown`。                                                                             | F13     |
| S7  | 运行器：Gateway 开放到达是 Rust 基准新目标，复用 `responses.rs`；Host 容量是新的 Node 运行器，复用 `@cognia/companion-client`、compose-smoke 配对流程和 fixture-model。两者共用场景与报告契约和共享分桶。          | F17 F19 |
| S8  | 运行位置：本地 colima 验证运行器与矩阵，数字不对外宣称；验收在维护者提供的专用 staging VM，发压端在另一台机器。                                                                                                    | F19     |
| S9  | 上报身份：独立随机 ID，每 28 天轮换，不与诊断安装密钥、PostHog distinct_id、账号或设备关联；Worker 按该 ID 和带密钥的 IP 哈希限流，校验白名单与取值范围。                                                          | F13     |
| S10 | 容量验收：不变量判定（漏发、测量一致、过载拒绝、恢复、长稳、弱网、公平）；容量数字先测后定，首次 staging 拐点被接受后，低于其 80% 算回归。                                                                         | F19     |
| S11 | 弱网用 Toxiproxy，放在发压端与 Host 之间，覆盖 HTTPS RPC 与 WebSocket；WebRTC/relay 的 UDP 路径不覆盖，记为残余风险。                                                                                              | F19     |
| S12 | 不进 PR 门禁也不阻断发布，结果写进证据台账；staging 有两轮稳定结果后再决定是否设门禁。                                                                                                                             | F17 F19 |

### 实施方式修正

S2 的追问选项写的是“Rust 从它转发的 HostState 帧派生 turn 指标”。阅读 `crates/cognia-companion/src/ws_bridge.rs` 后发现，`companion_host_state_publish` 只按 topic 转发 `host-state://action` 事件，Rust 不解析其内容；桌面 Host 的 HostState 也不经过这个桥。改为由运行 turn 的 brain 在 `turn.settled` 时调用一条仅限服务平面的命令 `host_turn_observe`，Rust 校验后记账。决定本身（指标进 `/metrics`、归运营方）不变，Rust 不必跟随 HostState 的事件结构。

### 设计中自行确定、评审时可调的数值

用户确认的是做法，下列具体数值由设计给出，实施前评审可以调整，调整后同步更新契约与 ADR-0259：

| 数值                               | 取值                      | 依据                                       |
| ---------------------------------- | ------------------------- | ------------------------------------------ |
| 运行无效：漏发比例                 | ≥ 1%                      | k6 dropped iterations 的用法               |
| 运行无效：发送滞后 p99             | > 50 ms                   | 低于 500 ms 时延阈值一个数量级             |
| 运行无效：运行器与 Host 指标不一致 | > 1%                      | 与漏发同一量级                             |
| 过载拒绝 p99                       | ≤ 250 ms                  | 拒绝应远快于派发阈值                       |
| 恢复时限                           | 5 分钟                    | 两个 Prometheus 抓取周期之上的最短可判窗口 |
| 长稳                               | 4 小时，RSS < 5%/小时     | 预热 30 分钟后计斜率                       |
| 阶梯每级保持                       | 5 分钟                    | 每级至少 10 次 30 秒抓取                   |
| SLO 窗口最少事件数                 | 长窗口 ≥ 200，短窗口 ≥ 50 | 99% 目标下单次失败不至于单独触发           |
| 报告分组最少样本                   | ≥ 100 次访问 / turn       | p75 的置信度                               |
| provider 校准样本                  | ≥ 50 个真实 turn          | 分布形状可辨识的最小量                     |

---

## 复用与无等价证明

在 2026-11-23 的 dev HEAD 上检索：

| 需要的能力               | 检索                                                                                                     | 结果与复用                                                                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 负载运行器               | `git grep -i -E 'k6\|locust\|artillery\|autocannon\|goose\|oha\|vegeta\|soak\|arrival[- ]rate'`          | 只有文档中的字样（如 2026-11-14 计划的“2 小时 soak”要求），没有运行器。                                                                      |
| 开放到达调度             | 同上，另查 `gateway_e2e.rs` 的负载循环                                                                   | 只有闭环批量（`JoinSet` 等全部完成）。                                                                                                       |
| 带延迟模型的 provider 桩 | `git grep -l 'text/event-stream' -- tests scripts`                                                       | `fixture-model.ts`、`tests/conformance/anthropic-server/`、`host-first-request.mjs`、Gateway 基准上游，均立即应答；扩展 `fixture-model.ts`。 |
| 响应分类                 | `crates/cognia-gateway/benches/support/responses.rs`                                                     | 直接复用 `Outcome`、`ResponseCheck`。                                                                                                        |
| 分桶                     | `protocol/perf-histogram-buckets.json`，`lib/perf/histogram.ts`，`crates/cognia-instrument`              | 报告与 Host 直方图之外的全部分布都用它。                                                                                                     |
| DPoP 设备会话            | `packages/companion-client/`                                                                             | Node 运行器直接使用，不再写一份。                                                                                                            |
| 配对、注入 provider 密钥 | `scripts/smoke/compose-smoke.mjs`（server、persons tier）                                                | 抽出共用模块。                                                                                                                               |
| provider 错误分类        | `packages/provider-types/src/error-class.ts`、`packages/provider-routing/src/error-classifier.ts`        | turn 失败类别建立在 `ProviderErrorClass` 之上。                                                                                              |
| 行为事件导出             | `lib/telemetry/events/track-event.ts`（`BehaviorEventExporter`）、`lib/telemetry/posthog-product.ts`     | 官方目的地实现为一个 exporter，Tauri 走 PostHog 已用的 Rust 出口。                                                                           |
| Worker + 契约包模式      | cognia-services `services/status-server/`、`packages/status-contract/`                                   | 目录、IP 哈希 secret、Access 鉴权的报告端点照此建设。                                                                                        |
| 遥测接收服务             | cognia-services `services/`（diagnostic、identity、logto-email、share、signaling、status、sync、update） | 没有遥测接收端，需要新建。                                                                                                                   |
| Host turn 结束点         | `lib/sync/host-state-service.ts` 的 `turn.settled`                                                       | 在此记录并上报。                                                                                                                             |

---

## 跨仓顺序

1. 服务仓先落契约（SV1）并合入 `main`。
2. 本仓同一次改动中升级 pin（FD1）：`integrations/cognia-services.json`、Cargo `rev`、各包 URL（新增 `perf-contract`）、两份 lockfile，运行 `pnpm cognia-services:fetch` 和 `node scripts/ci/check-cognia-services.mjs --services-root .cache/cognia-services`。
3. Worker 部署、Cloudflare 资源、飞书 webhook 与官方构建的 `NEXT_PUBLIC_COGNIA_PERF_URL` 都需要维护者显式操作（服务仓 AGENTS.md 规则 8），本计划只准备到可部署为止。

---

## 车道与批次

同一车道内按顺序执行，不同车道不共享文件。

| 车道         | 批次                                              | 依赖                                    |
| ------------ | ------------------------------------------------- | --------------------------------------- |
| SV 服务仓    | SV1 → SV2 → SV3 →（SV4 维护者部署）               | 无                                      |
| FD 现场上报  | FD1 → FD2 → FD3 → FD4 → FD5 → FD6                 | FD1 需要 SV1 已合入                     |
| HM Host 指标 | HM1 → HM2                                         | HM2 读取 SV1 的 SLO 表（经 FD1 的 pin） |
| LD 压测      | LD1 → LD2、LD3 → LD4 → LD5 → LD6 →（LD7 staging） | LD4 需要 HM1（指标交叉核对）            |
| 收尾         | DOC                                               | 全部                                    |

### SV1 · 契约包 `@cognia/perf-contract`（服务仓）

- 新增 `packages/perf-contract/`，独立 pnpm 根，与 `status-contract` 同样只发 TypeScript 源码。
- 内容：批次结构（≤ 250 条）、事件白名单（`app.web_vital`、`app.web_vital_visit`、`chat.turn.measured`）、维度枚举（S6）、取值范围、失败类别枚举、SLO 表（阈值、目标、窗口、每窗口最少事件数、燃烧率窗口、`paging: false`）、报告分组最少样本。
- 测试：样例批次通过校验；超范围、白名单外、超 250 条均被拒；SLO 表中寻呼级为关闭（Rule 7 的测试一环）。
- 更新服务仓 `docs/contracts.md` 的契约表。

### SV2 · Worker 接收（服务仓）

- 新增 `services/perf-server/`，Worker `cognia-perf`：`POST /v1/ingest`、`GET /v1/healthz`。
- 校验用 SV1；限流用 Cloudflare Workers Rate Limiting 绑定，按上报者 ID 与带密钥的 IP 哈希两个键（密钥作为 Worker secret，沿用 status Worker 的 `IP_BUCKET_SECRET` 做法）。
- 写入 Analytics Engine：index 取分组键（版本、壳、OS、形态），让低流量分组不被采样；doubles 存数值与 `clientSampleRate`；blobs 存维度。
- CORS 只放行 app 的 Web 与 Capacitor 来源；桌面走 Rust 出口，不需要 CORS。
- 测试：服务仓单元套件覆盖校验、限流键、写入映射（AE 写入用桩）；`pnpm typecheck`、`pnpm test`、`node scripts/check-docs.mjs`。
- README：路由、配置、secret 列表、首次部署步骤。

### SV3 · 报告、SLO 评估与告警（服务仓）

- Cron 每 5 分钟：经 Analytics Engine SQL API（账号 API token 作为 secret）查询各窗口好/坏计数，按 SV1 的燃烧率规则评估；告警状态存 D1，同一告警在其窗口内只发一次。
- 工单级推飞书群机器人 webhook（URL 与签名密钥为 secret）；寻呼级读取 `paging: false` 不发送，报告中显示为关闭。
- 每周摘要：各分组样本数、不同上报者数、支持率、p75、CWV 良好占比、两个 SLI 的达标率与剩余预算。
- `GET /v1/report`：受 Cloudflare Access 保护，返回同样内容的 JSON；低于最少样本的分组标“样本不足”。
- 测试：SQL 构造与评估逻辑用录制的 SQL API 响应做 fixture；窗口事件不足时不评估；重复评估不重复发送；寻呼级不发送。
- 真实 Analytics Engine 的分位数与加权语义在 SV4 部署后对合成数据集核对一次（见“验证”）。

### SV4 · 部署（维护者操作）

- 创建 AE 数据集与 D1、绑定 Rate Limiting、设置 secret、配置 `perf.cognia.cn` 与 Access 应用、部署 Worker。
- 在官方构建的 GitHub Environment 中设置 `NEXT_PUBLIC_COGNIA_PERF_URL`。
- Agent 不执行任何一步，只提供命令清单。

### FD1 · pin 升级与契约接入

- 按“跨仓顺序”第 2 步升级 pin；`lib/telemetry/perf-field/contract.ts` 重新导出 `@cognia/perf-contract`，方式与 `lib/status/*` 相同。
- `pnpm cognia-services:check` 通过。
- 内部改动，不带 changeset。

### FD2 · 上报者 ID 与维度

- `lib/telemetry/perf-field/reporter-id.ts`：随机 ID，存本地并记录创建时间，满 28 天更换；从不读取诊断安装身份或 PostHog ID。
- `lib/telemetry/perf-field/dimensions.ts`：由 `detectPlatform`、UA、`navigator.hardwareConcurrency`、`navigator.deviceMemory` 得出 S6 的枚举，缺失为 `unknown`；运行壳与 ADR-0035 的命名一致。
- 测试：28 天边界轮换；各壳与 UA 的枚举结果；没有 `deviceMemory` 时为 `unknown`；输出只含枚举值。

### FD3 · 官方目的地与同意开关

- `lib/telemetry/perf-field/exporter.ts`：实现 `BehaviorEventExporter`（id `cognia-perf`），只接受白名单事件，批量发送，`getHealth` 进入 Logs 总览；桌面经 `bootstrap.ts` 注入 PostHog 已用的 Rust 出口，Web 与移动端用 `fetch`（`keepalive`）。
- 开关放在 PostHog 目的地旁（`lib/logging/bootstrap.ts` 的 transport settings、`components/settings/logs/panels/telemetry-panel.tsx`）；实施前确认这些键的归属模块，读写经过该模块的 settings view。
- 未设置 `NEXT_PUBLIC_COGNIA_PERF_URL` 时：类型注释写明，UI 显示“当前构建不可用”且不可操作，测试断言此时不构造 exporter（Rule 7）。
- 关闭开关时丢弃待发队列并中止在途请求（沿用 P6 的处理）。
- i18n：开关名称、说明、当前构建不可用（en、zh-CN 拆分源，运行 `pnpm i18n:build`）。
- 测试：总开关、类别、目的地开关任一关闭都不发送；白名单外事件不进入批次；关闭后队列为空且 fetch 0 次；批次不超过 250 条。
- changeset：minor，“可选择向 Cognia 发送性能数据（默认关闭）”。

### FD4 · Web Vitals 按访问发送最终值

- exporter 按测量 ID 保留最新值，访问结束（`visibilitychange` 为 hidden、`pagehide`、下一个软导航的 visitId 出现）时发送该访问的最终值。
- `lib/perf/web-vitals.ts`：访问结束时产生 `app.web_vital_visit`（支持与实际测到的指标）；`lib/telemetry/events/catalog.ts` 增加该事件，类别 `app`。
- 现有本地存储、其他目的地和 A14 的采样键不变。
- 测试：CLS 0.01→0.9 只发送 0.9；软导航开始时上一访问被发送；隐藏后再次可见不重复发送；访问摘要的支持列表与引擎能力一致。

### FD5 · `chat.turn.measured` 与失败类别

- `lib/perf/turn-failure-class.ts`（纯函数，客户端与 brain 共用）：输入失败来源（provider 响应还是 Cognia 自身）、`classifyProviderErrorInfo` 的结果和 Gateway 错误码，输出 ADR-0259 §6 的类别。
- `lib/perf/chat-turn-performance.ts`：turn 结束时把各阶段时长、终态、类别、`hiddenBeforePaint`、运行通道交给一个回调，由它产生 `chat.turn.measured`（类别 `chat`）。
- 各运行通道在结束处传入失败信息：`hooks/chat/agent-chat-send.ts`（sidecar 与 router fusion）、`hooks/chat/agent-chat-events.ts`、`hooks/chat/agent-chat-external-turn.ts`、配对 Host 的 HostState 结算路径。
- 测试：类别映射表逐行覆盖；未知错误为 `unknown`；工具先到时首段可见以正文为准（沿用 B3 用例）；一个 turn 只产生一条记录；取消不带失败类别。
- 这些 hooks 文件当前有其他会话的未提交改动，提交时按 hunk 暂存（见“风险”）。

### FD6 · 面板中的送达与支持情况

- `components/performance/perf-web-vitals-panel.tsx`：每个指标最近一次上报在各目的地的结果（已送达、失败、被采样排除、未同意、当前构建不可用），来自 `trackEventDelivery` 的返回值；显示当前引擎能测量的指标。
- `lib/perf/web-vitals.ts`：store 记录送达结果，不再忽略。
- i18n：五种送达状态、支持情况说明。
- 测试：各送达状态的渲染；store 记录每个目的地的结果。
- changeset：patch，“性能面板显示 Web Vitals 的送达情况”。

### HM1 · Host turn 指标

- Rust（`crates/cognia-companion`）：新增 `host_turn_observe` 命令（仅服务平面，桌面经 `tauri-host` 下的 IPC），载荷是封闭结构（阶段时间、终态、类别、通道），超范围拒绝；`metrics.rs` 增加 `cognia_turns_total{rail,outcome,failure_class}` 与 `cognia_turn_phase_seconds{phase}`，分桶为短列表，所有 SLO 阈值都是边界。
- 命令目录与生成物：`gen-companion-api.mjs`（主机类别）、`protocol/headless-command-dispositions.json`、`gen-cli-api-index.mjs`，按既有流程重新生成。
- TS：`lib/sync/host-state-service.ts` 在 accepted、admitted、dispatched、首段正文、`turn.settled` 记录 brain 时钟时间，结束时调用该命令；失败类别用 FD5 的纯函数。
- 测试：Rust 单测覆盖计数与直方图输出、超范围拒绝、SLO 阈值都是分桶边界；TS 单测覆盖一个 turn 只上报一次、重启后孤儿 turn 结算时也上报。
- changeset：patch，“Host 指标增加聊天 turn 的结果与阶段时延”。

**状态（2026-11-24）：完成。** 与上文的出入与实现说明：

- 阶段多一段 `accepted_to_dispatched`：ADR §7 的 Host 时延 SLI 判的就是 accepted → dispatched ≤ 500 ms，原阶段列表只有它两侧的两段。分桶 `[0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300]` 秒，单测钉住 0.1 与 0.5 是边界。
- Rust 在 `crates/cognia-companion/src/metrics/turns.rs`：封闭结构（`deny_unknown_fields`，标签取值是闭集，失败的 turn 必须带类别、其他 turn 不能带，时长须在 0 到 7 天之间），整份报告要么全收要么全拒；服务平面经 diagnostics 分支返回 `validation_failed`（400）。所有合法的标签组合从启动起就以 0 输出。
- 协议里命令记为 `host.turn` + `record`（动词表没有 `observe`），命令名仍是 `host_turn_observe`，改名表指向 `host.turn.record`；资源树加 `host.turn`。`host_` 前缀已落在 system 类别，`headless-command-dispositions.json` 不需要改（仅服务平面的命令不在其中，与 `lark_metrics_record` 相同）。
- FD5 的纯函数提前到本批：`lib/perf/turn-failure-class.ts` 的 `turnFailureClass(source)` 按 §6 的表映射，`runtimeFailureSource(code, message)` 从运行时的 `failure` 事件判断来源（provider 腿的代码与兜底代码看消息；其他具名代码是 Cognia 自己的）。`network` 归 `unknown`（§6 未列）。FD5 只剩客户端接入。
- brain 侧观察器是 `lib/sync/host-turn-observer.ts`（进程单例，service 与 dispatcher 共用，可注入）。HostState 只在新提交且已应用的 mutation 上通知它（`turn.started`、`turn.settled`、`message.dropped`），重放与重复的提交不算，所以一个 turn、一次发送各只报一次。首段正文取第一个主循环 `text-delta`（子代理的不算）。
- 通道由 dispatcher 决定：先按 capability 报一个暂定通道（解析 agent 时被拒的发送仍记在成员通道上），选定运行时后再报一次，并给出 turn id（builtin 与 member-chat 用准备好的 `turnId`，member-agent 用 action id）。报不出 turn id 时按会话内的发送顺序匹配。本进程没有发起的 turn（桌面端自己发起的、上一个 Host 留下的）记为 `other`，没有阶段。
- 重启：上一个 owner 留下的运行中 turn 在恢复时报一次（`other`，failed/app；已确认停止的记 cancelled）；排在后面被丢弃的消息各报一次 failed；重启后重发的 turn 是一个新 turn，从重发时计时（没有 accepted）。
- 测试：`metrics/turns.rs` 单测 4 个；`lib/perf/turn-failure-class.test.ts`、`lib/sync/host-turn-observer.test.ts`；`host-state-service.test.ts` 新增 7 个（端到端计时与只报一次、失败类别与被拒发送、孤儿 turn、重启后两种结局、dispatcher 的通道与 turn id）。
- 未做：真实 Host 上拉取 `/metrics` 的核对（留给 LD4 的交叉核对）。

### HM2 · Prometheus 规则与 Alertmanager

- `scripts/build/gen-slo-rules.mjs`：从 `@cognia/perf-contract` 的 SLO 表生成 `deploy/compose/prometheus/rules/journeys.yml`（recording rules 与多窗口燃烧率告警），`--check` 检查一致。
- `deploy/compose/prometheus/prometheus.yml` 引用规则文件；observability profile 增加 Alertmanager（digest 固定）及 `deploy/compose/alertmanager/alertmanager.yml`：工单级路由到 `operator` 接收方（webhook URL 从 secret 文件读取，生成脚本与 README 说明），寻呼级路由到空接收方并在文件头标为关闭。
- 先确认 Alertmanager 在 secret 文件缺失时的行为；若拒绝启动，`operator` 接收方默认不带配置（丢弃），README 说明如何接入。
- 测试：生成器的 node 测试（阈值、窗口、最少事件数来自契约；寻呼级路由为空）；`promtool check rules`（容器内运行）；`docker compose --profile server --profile observability config`。
- changeset：patch（面向运维）。

### LD1 · 场景与报告契约、调度器

- `protocol/load/scenario.schema.json`、`protocol/load/report.schema.json`（JSON Schema，无版本后缀），样例场景 `protocol/load/scenarios/*.json`。
- Rust：`crates/cognia-gateway/benches/support/load_contract.rs`（serde）与 `support/arrival.rs`（按计划时间安排、槽位满则计漏发、记录发送滞后，分布用 `cognia-instrument` 的契约分桶直方图）。
- TS：`scripts/load/lib/contract.ts`（zod）与 `scripts/load/lib/arrival.ts`，语义与 Rust 一致。
- 测试：两端解析全部样例场景；假时钟下 100/s 持续 2 秒计划 200 次；槽位为 1、服务时间 50 ms 时漏发被计数且没有晚发；泊松过程均值；同一输入两端报告字段一致。

**状态（2026-11-23）：完成。** 与上文的出入：

- TS 读取器是 `scripts/load/lib/scenario.ts`，用 ajv（`ajv/dist/2020.js`，仓库已有依赖）直接按 JSON Schema 校验，不另写一份 zod 模型：schema 是唯一来源，两端都读它。Rust 端 serde 用 `deny_unknown_fields`，测试里再用 `jsonschema` 按同一 schema 校验样例与产出的报告。
- provider 配置的 schema（`protocol/load/provider-profile.schema.json`）与两个合成配置（`synthetic-chat`、`synthetic-fast`）提前到本批，因为 LD2 的上游桩要用；LD3 仍负责校准脚本、`fixture-model.ts` 与校准得到的配置。
- 样例场景三个：`gateway-quick`（`--quick` 用）、`gateway-step`（泊松阶梯 10→160/s）、`gateway-overload`（低于上限 → 200/s 过载 → 恢复，带上游故障与真实限流）。`protocol/load/load-contract.test.mjs` 检查每个场景的 `maxInFlight ≥ 峰值速率 × 超时`，这一条当场查出两个样例槽位不够。
- 随机数：TS 用 `packages/eval-core` 的 `createSeededRandom`，Rust 用 `StdRng`。恒定过程两端计划完全相同（两边测试钉同一组字面值：20→100/s 斜坡的到达时刻、`gateway-overload` 每阶段 300/12000/600 次）；泊松过程只在分布上一致。
- "两端报告字段一致"在本批的形式：Rust 产出的报告同时通过 Rust（`jsonschema`）与 TS（`validateReportShape`）校验。TS 端产出报告要等 LD4。
- 测试：`node scripts/test/node.mjs scripts/load/lib/*.test.ts protocol/load/*.test.mjs`（37 项）。

### LD2 · Gateway 开放到达基准（F17）

- 新增 `crates/cognia-gateway/benches/gateway_arrival.rs`，与 `gateway_e2e` 共用 `benches/support/`。
- 上游抽到 `support/upstream.rs`：按 provider 配置的首 token、token 间隔、输出长度分布流式输出，支持注入 429（带 `Retry-After`）、5xx、中途断流和停滞。
- Gateway 开启真实限流与并发限制器。
- 报告按 LD1 契约输出：结果计数、ttfb、ttft、ITL、完成时间、goodput。
- 测试：`cargo test -p cognia-gateway --bench gateway_arrival` 覆盖注入故障被正确分类、限流拒绝不中断阶段、goodput 只计满足阈值的完成；`--quick` 实跑一次。
- 内部改动，不带 changeset。

**状态（2026-11-23）：完成。** 与上文的出入与实现说明：

- `harness = false` 的 bench 不执行 `#[test]`，测试放在 `crates/cognia-gateway/tests/arrival_contract.rs`（16 项），用 `#[path]` 引入 `benches/support/`，与现有 `tests/benchmark_contract.rs` 同一做法。覆盖：样例与产出报告按 schema 校验；计划数学；槽位满即漏发、不晚发（暂停的 tokio 时钟）；故障份额与种子可重复；桩的每种故障；经 gateway 的每种故障在三条路径上都不计为完成；gateway 自己的两种拒绝按原因分类（每 key 并发上限 1、等待 0 → `rejected-capacity`；每分钟 1 次 → `rejected-rate-limit`）；goodput 阈值；生成器测到自己时报告无效并写明原因。
- 结果分类新增 `rejected-capacity`、`rejected-rate-limit`、`timeout`。上游自己的 429 经 gateway 是 502，记 `non-success-status`，不算 gateway 的拒绝。
- `gateway_e2e` 改为共用 `support/{client,gateway_fixture}.rs`。报告里 `path` 值从 `buffered-open-ai` 变为 `buffered-openai`（仓库内无读取旧值的代码），`rustProfile` 按实际构建报 `dev`/`release`，不再固定写 `release-bench`。
- 实跑（dev 构建，本机同机，只比较构建与限流配置，不是容量结论）：`--quick` 120/120 完成，有效，发送滞后 p99 2.6 ms。`gateway-overload` 12900 次计划、0 漏发、发送滞后 p99 2.6 ms，报告有效：过载阶段 10682 次 `rejected-capacity`、300 次 `rejected-rate-limit`，完成 1553 次，15 次断流记 `stream-error`（修下面第 2 条之前这 15 次被记为完成）。
- 实跑查出的问题，记入审计账本 X4：
  1. **翻译路由把中途断开的上游收尾成正常结束。** `/v1/messages`（OpenAI 上游翻译为 Anthropic）在上游中途断流时先由 `finish_upstream_sse_stream` 发出 `content_block_stop`、`stop_reason: end_turn` 的 `message_delta` 与 `message_stop`，之后才发 `event: error`，且错误文案写的是 "upstream stream stalled"（`src/server.rs`）。只读到 `message_stop` 的客户端会把截断的回答当作完整回答。已在 70df4a9bf6 修复：断流时以客户端格式自己的错误事件结束，不再写完成答案的结尾；同一提交还修了上游自报的流内错误被丢弃、直通路由断流被记为成功（账本 X9）。
  2. 基准自身的两个漏洞已在本批修掉：响应检查原先忽略终止事件之后的一切，把上面这种流记为完成（现在终止后的错误事件仍判 `stream-error`，`tests/benchmark_contract.rs` 有回归测试）；上游桩原先对非流式请求忽略断流与停滞（现在断流在一半时间处关连接，停滞直到运行结束）。
  3. 过载后的恢复阶段（10/s）仍有一半请求被限流：每分钟窗口把过载阶段被并发上限拒掉的请求也计入了，恢复要等窗口翻过去。这是限流的现有语义，不是缺陷；LD6 解读拐点与恢复时间时要考虑它。

### LD3 · provider 配置与校准

- `protocol/load/provider-profiles/<name>.json`：首 token、token 间隔、输出长度的分布（共享分桶）。
- `scripts/load/calibrate-provider.ts`：对 OpenAI 兼容端点跑 ≥ 50 个 turn，写出配置；本地用 aiden 代理（`http://127.0.0.1:8787/v1`，`ark-deepseek-v4.1-flash`）。
- `scripts/smoke/agents/fixture-model.ts` 增加 `latencyProfile` 与故障注入选项，现有冒烟用法不变；Rust 上游读取同一配置。
- 测试：配置往返；fixture 在给定配置下的首 token 分布与配置一致（假时钟）；未传配置时行为与现在相同。

**状态（2026-11-24）：完成。** 校准配置 `protocol/load/provider-profiles/ark-deepseek-v4-1-flash.json`：经 aiden 代理对 `ark-deepseek-v4.1-flash` 跑 50 个 turn，并发 1，0 失败。首正文 p50 2.1 s、p95 43.8 s、最大 67.4 s（大部分时间在推理）；相邻正文 delta 间隔 p50 4.7 ms、p95 82.6 ms（代理成批发正文，一个 delta 约 10 个 token）；每个回答的正文 delta p50 20、p95 78，provider 自报的 completion tokens p50 197。新增场景 `gateway-deepseek-flash` 使用它：翻译后的 Anthropic 路径，泊松到达 2→5→10→20/s，goodput 阈值高于 provider 自身的实测最大值，因此丢掉的 goodput 就是 gateway 增加的部分。LD1 的契约测试要求每个配置都被某个场景使用。该场景尚未实跑。与上文的出入与实现说明：

- 第一次校准用 `max_tokens` 1024，57 个 turn 里有 7 个没有样本，其中约 250 词的那条提示 5 次全失败：推理把预算用完、还没出正文，代理随后只发 `[DONE]`，既没有结束原因也没有 `length`；同一提示在 4096 时以 `stop` 正常结束（推理约 2,175 token）。这是预算造成的假象，丢掉这些 turn 会让配置偏向短回答，所以默认预算改为 4096，失败信息也分开写明"在 `[DONE]` 处结束但没有结束原因（调大 `--max-tokens`）"和"连接直接关闭"。gateway 把 `[DONE]` 当作回答结束，所以这类流经翻译路由仍会以 `end_turn` 结束：上游没说是截断，gateway 无从得知。

- 共用逻辑在 `scripts/load/lib/profile.ts`（纯函数，Jest 跑的 fixture 与 Node 跑的负载脚本都导入它）：按 Rust 桩 `plan_request` 的顺序抽样（故障、首 token、长度、逐个间隔），故障语义一致（429 带 `Retry-After`、500、半途断开、首段后停滞）；按共享分桶表 `protocol/perf-histogram-buckets.json` 分桶；写出与已提交配置同样排版的文件（每桶一行）。随机数用 `packages/eval-core` 的 mulberry32，每个请求一个生成器，所以与 Rust 只在分布上一致。
- 测量在 `scripts/load/lib/calibrate.ts`，命令行入口 `scripts/load/calibrate-provider.ts`（`--turns` 至少 50，默认并发 1，密钥从环境变量读，`source.endpoint` 去掉凭据与查询串）。一个 turn 从发出请求计时：首个正文 delta、相邻正文 delta 的间隔、正文 delta 个数，这正是桩回放的量（一个"token"即一个正文 delta）。推理 delta 计数但不算正文，所以推理时间计入首正文等待。失败的 turn（非 2xx、流内错误、无结束原因、无正文）记原因、不进样本；跑到成功数够为止，失败超过上限（默认 max(5, turns/5)）即放弃。
- `fixture-model.ts` 新增 `latencyProfile`、`faults`、`seed` 与可注入的 `sleep`：脚本文本按抽到的 delta 数切分，拼起来仍是原文；429/500 不消耗脚本里的 `reply`；断开前先等已写的 delta 刷出（否则 `destroy()` 会丢掉最后一段）。不传这些选项时行为不变。
- Rust 上游在 LD2 已经按名字读 `protocol/load/provider-profiles/<name>.json`，`tests/arrival_contract.rs` 按 schema 校验该目录下每个文件，所以新配置提交后由它校验。
- 测试：`scripts/load/lib/profile.test.ts`（抽样与 Rust 语义的字面值对照、2 万次抽样的分桶占比与故障占比、分桶、文件往返）、`calibrate.test.ts`（假时钟下的计时、各类失败、并发不多发、对 fixture 校准还原其每个 turn 的计划）、`scripts/smoke/agents/fixture-model.test.ts`（无配置不等待；按计划等待与切分；假时钟下 300 次首 token 分布与配置一致；四种故障）。`pnpm scripts:test:load` 51 项，smoke kit 的 Jest 29 项。
- 内部改动，不带 changeset。

### LD4 · Host 容量运行器（F19）

- `scripts/load/host-capacity/`：读取场景，以配对设备身份经 HostState `message.enqueue` 发送 turn，用自己的时钟记录准入、首段正文、结束；多人场景复用 persons tier 的数据准备。
- 从 `compose-smoke.mjs` 抽出配对、密钥注入、发送与等待结束的步骤到共用模块，compose-smoke 改为导入它（行为不变）。
- 每个阶段结束读取 Prometheus：运行器完成数对 `cognia_turns_total` 增量、429/503 对 `cognia_rpc_rejections_total{reason}`，差异超过 1% 判运行无效；同时记录 `cognia_rpc_in_flight`、`cognia_brain_rss_bytes`、`cognia_person_brain_*` 与 cAdvisor 的 CPU、内存。
- 输出 LD1 报告与 Markdown 摘要到 `.cache/load/<run-id>/`；发压端与被测同机时标 `colocated`。
- 测试：node 测试覆盖阶段编排、交叉核对判定、无效运行判定、公平统计（每人准入等待 p95 与 Jain 指数）；compose-smoke 的现有测试继续通过。

**状态（2026-11-24）：完成，尚未对真实 Host 实跑。** 与上文的出入与实现说明：

- 契约：场景新增 `host-chat-turn` 负载（`mode` owner/persons、`conversation` per-turn/per-sender、`promptBytes`、`model`、`senders` 发送组：组名、人数、权重），两个运行器各自拒绝对方的负载（Rust 读取端同步，`gateway_arrival` 遇到 Host 场景直接报错并指向本运行器）。报告新增 `host` 段，运行器为 `host-capacity` 时必填、否则禁止：服务端标识、每个发送者、公平统计、交叉核对窗口、拒绝统计（次数、无重试提示的次数、其他非 200 状态、拒绝耗时）、每阶段的 Host 仪表最大值、结算（重复结束、准入后丢失、超时后才结束、事件流重连与 resync）。窗口新增 `admissionWaitUs`，Host 的 `firstByteUs` 指 turn 在运行时上开始。新增场景 `host-quick`（owner，40 秒）、`host-step`（persons 8 人，泊松 0.5→16/s）、`host-fairness`（1 个权重 10 的重度用户对 8 个轻度用户，稳态速率待 LD6 测出拐点后再定）。
- `scripts/load/lib/report.ts`：TS 端的报告窗口语义，与 gateway bench 一致（共享分桶、分位数取桶中点并夹在观测极值内、溢出桶记 `atLeast`、goodput、生成器自测无效的判定文字与 Rust 相同）。
- 共用模块 `scripts/smoke/lib/host-device.mjs`：设备密钥、DPoP 证明、按 Owner 邀请或 OIDC bearer 注册、登录、到期前自动续签的会话、事件 socket 票据、person 分区 id、HostState 动作信封。compose-smoke 改为导入它，检查与报错文字不变（compose-smoke 18 项通过）。密钥注入在 persons 模式是 `org_model_credential_set`（`$COGNIA_LOAD_ORG_KEY` 与 `--org-owner`）。
- 运行器 `scripts/load/host-capacity/`：`run.ts`（命令行）、`orchestrate.ts`（开放到达、按节奏与每个阶段结束读取 `/metrics`、drain、交叉核对窗口）、`host-transport.ts`（配对、owner 的管理租约与同意流程、事件流、发送）、`turns.ts`（提交结果分类与事件归属）、`metrics.ts`（Prometheus 文本解析、cAdvisor 查询）、`verdict.ts`（交叉核对与公平统计）、`senders.ts`（按权重分配发送者，种子与到达序号决定，与抽取顺序无关）、`host-report.ts`（报告与 Markdown 摘要）。报告写入前按 schema 校验。
- 归属：`turn.started`/`turn.settled` 只指会话、不指哪次发送，所以按 Host 自己的 observer 的方式对应（先看 `message.dequeued`，否则取最早未结束的发送）；`message.dropped` 与未开始就失败的操作计为失败 turn，与 `cognia_turns_total` 一致。per-turn 会话把 `session.create` 与 `message.enqueue` 放在同一次提交里（enqueue 不要求匹配 revision）；per-sender 会话在运行前建好。首段正文取 `agent://message` 主循环 `text-delta` 或 `transcript://live` 中带正文的帧，同一 turn 只用先到的那一种。owner 的多台设备看到同一帧，按 `hostSeq` 去重。
- 交叉核对：两边都是累计计数，在基线、每个阶段结束、drain 结束各读一次，窗口取差值；运行器的计数在 Host 的应答到达时取。容差为较大一方的 1%，阶段窗口另允许 `--tolerance-absolute`（默认 3）个落在边界上的 turn，drain 与整次运行不放宽。读不到 Host 指标的窗口判为不一致，运行无效；运行前读不到指标直接拒绝运行。运行器所有 RPC 的拒绝都计入（Host 统计公共面的全部拒绝，不只是发送的）。
- provider：运行器不自己提供桩。persons Host 的端点来自其部署配置，owner Host 的 provider 端点无法经设备面设置（`app_settings_update` 白名单不含 provider 键，`provider_profiles_import` 只在服务面），所以桩由环境提供（LD5 的 compose profile），报告的 `providerStub` 由 `--provider-stub scenario|other` 声明，默认 `other`。
- 公平统计与每个发送者的数字只算评判阶段：预热时每个人都能被服务，说明不了公平。
- 测试：`pnpm scripts:test:load` 104 项（新增 host-capacity 31 项：指标解析与核对计数、交叉核对与 Jain 指数、发送者分配、提交分类与事件归属、离散事件时钟下的阶段编排与四种判定、传输层的 RPC、租约同意与续期、事件流重连与 resync、发送路径），`compose:smoke:runtime-environment:test` 24 项（含共用模块 6 项），`cargo test -p cognia-gateway --test arrival_contract` 16 项。
- 未做：对真实 Host 的实跑。本机没有构建好的 `cognia-server`，colima 未启动，磁盘约剩 3 GiB，owner 模式也缺可指向的 provider 桩，留给 LD5/LD6。以下几点只按代码与契约推断、未经实机确认：同一次提交里先建会话再入队；各条路径（builtin、member-chat、member-agent）的正文实际走哪个频道；`host_admin_lease_issue` 的 `expiresAt` 单位（按秒与毫秒都能读）。
- 内部改动，不带 changeset。

### LD5 · `load` compose profile

- `deploy/compose/compose.load.yaml`：Toxiproxy（digest 固定）在发压端与 Host 之间，cAdvisor，fixture-model 作为 provider 桩容器，Prometheus 增加两者的抓取。
- 运行器按场景的网络配置通过 Toxiproxy API 设置毒性（延迟、带宽、重置、超时）。
- 测试：`docker compose ... --profile load config` 可解析；网络配置到 Toxiproxy 请求的映射有单测。

**状态（2026-11-24）：完成，尚未实跑。** 与上文的出入与实现说明：

- 桩：不另做镜像。`scripts/load/provider-stub.ts` 在 cognia-server 镜像（自带 Node）里运行，仓库只读挂载到 `/repo`；它按 `LOAD_SCENARIO` 读取场景，用其 provider 配置、故障与种子启动 fixture-model，`/healthz` 回 204。本机访问不到 Docker Hub，Toxiproxy 与 cAdvisor 用 ghcr.io 的多架构镜像，按 digest 固定（`.env.example` 可覆盖）。
- Anthropic 线路：owner Host 的内置对话走 sidecar 的 Claude Agent SDK，provider 只能由 `ANTHROPIC_BASE_URL`/`ANTHROPIC_API_KEY` 指定。fixture-model 因此新增 Anthropic Messages：`/v1/messages` 流式与非流式、`count_tokens`、带 `anthropic-version` 时的 `/models`、Anthropic 形状的 429/500 错误体。流式时机与 OpenAI 线路共用一套计划（首段等待、段间隔、截断与卡住）。overlay 把 cognia-server 的 `ANTHROPIC_BASE_URL` 指向桩，并用假 key 覆盖 `.env` 里的真实 key。persons Host 叠加 `compose.load.persons.yaml`，挂载 `deploy/compose/load/persons-provider-profiles.json`（anthropic 传输，端点为桩），经 `cognia-server profiles import` 导入后重启。三个 Host 场景的模型改为 `anthropic/load-stub`。
- Prometheus：`prometheus.yml` 新增 `scrape_config_files: /etc/prometheus/scrape.d/*.yml`，overlay 挂载 `scrape.d/load.yml`（toxiproxy、cadvisor 两个 job，间隔 5 秒）。不叠加 overlay 时 glob 不匹配任何文件，行为不变。
- 网络契约：场景新增 `network.toxics`（`latency`/`bandwidth`/`reset`/`timeout`，带 `stream`、`toxicity`、可选 `stages`）。名称须唯一、所列阶段须存在；gateway 场景禁止带网络配置（bench 在进程内运行，没有网络可整形）。TS 与 Rust 读取端同步。新增场景 `host-weak-network`，评判阶段为基线、慢链路、重置、卡住、恢复。
- 运行器：`network.ts` 把毒性映射为 Toxiproxy 请求。给出 `--toxiproxy` 时，先 `populate` 代理并清掉残留毒性；配对、设备 RPC 与事件流走 `--proxy-url`，`/healthz` 与 `/metrics` 直连。第一阶段的毒性在基线读数前加上，之后每个阶段开始时只增删有变化的毒性，阶段结束时全部撤掉，所以 drain 测的是恢复；运行出错时同样清除。Toxiproxy 拒绝的变化记入 `host.network.problems`，并判运行无效。报告的 `host.network` 记录每个阶段生效的毒性，以及相对阶段开始的生效延迟。
- 弱网下的正确性（ADR §12）：应答丢失（传输错误）的发送仍被跟踪，但在 Host 事件指出其 action id 之前，不参与会话内的结束归属，之后的结束照常计数。交叉核对中，Host 的拒绝数最多可比运行器多出未应答的发送数（只放宽这一方向）。结算新增 `unansweredSends`、`unansweredEnded`，以及事件流重连后恢复订阅的耗时 `resumeUs`；摘要显示恢复耗时 p95。
- 测试：
  - `pnpm scripts:test:load` 122 项。新增的覆盖毒性映射、阶段切换、对假 Toxiproxy 的控制器与失败路径、应答丢失的归属与核对放宽、恢复耗时，另有桩 2 项与 compose 4 项。compose 测试在有 Docker CLI 时检查 `docker compose config` 的解析结果：镜像 digest、端口只发布在 loopback、桩的入口与挂载、Host 的 provider 环境变量、Prometheus 挂载、persons 叠加；并检查 Prometheus 配置、persons provider 配置与场景三者一致。
  - fixture-model Jest 13 项（新增 Anthropic 3 项）。
  - `cargo test -p cognia-gateway --test arrival_contract` 17 项。
  - `pnpm audit:deploy-suite` 通过。
- 未做：
  - 实跑：colima 未启动，也没有 `cognia-server` 构建。
  - `promtool check config`：本机未安装。glob 不匹配任何文件时 Prometheus v3.5 照常加载，这一点只按其源码确认。
  - WebRTC/UDP 路径不整形，按 ADR §11 记为残余风险。
- 内部改动，不带 changeset。

### LD6 · 本地矩阵

- 在 colima 上跑完整矩阵，验证运行器、交叉核对与报告；报告标 `colocated`，数字不对外宣称。
- 混合负载中的外部 Agent 桩依赖 amd64 运行器镜像，arm64 本机跳过并在报告中写明原因。
- 结果摘要写入证据台账。

### LD7 · staging 验收（等待 VM）

- 维护者提供专用 staging VM 与另一台发压机器后执行；首轮记录拐点与全部不变量结果。
- 结果写入证据台账，V6 与 X2 据此更新。

### DOC · 收尾

- 证据台账：每批的结论、提交与验证；X2、X3、X4 按实际结果更新。
- ADR-0259 中“评审可调”的数值若有改动，同步中英文。
- 改动 `docs/` 后运行 `pnpm docs:build`。

---

## 验证

| 层级      | 内容                                                                                             | 批次        |
| --------- | ------------------------------------------------------------------------------------------------ | ----------- |
| 单元      | 各批次的 co-located 测试，只跑相关套件；服务仓按单元运行 `pnpm test`、`pnpm typecheck`           | 全部        |
| 契约一致  | 两端解析同一批样例场景与报告；app 的 pin 检查                                                    | SV1 FD1 LD1 |
| Rust 基准 | `cargo test -p cognia-gateway --test arrival_contract --test benchmark_contract`，`--quick` 实跑 | LD2         |
| 配置      | `docker compose config`（observability、load），`promtool check rules`                           | HM2 LD5     |
| 真实 AE   | 部署后写入已知分布的合成数据，核对加权分位数与 SLO 计数                                          | SV4 之后    |
| 实机 1    | 浏览器与 `pnpm tauri dev` 下开启目的地，Worker（本地 wrangler dev）收到白名单事件；关闭后 0 条   | FD3–FD5     |
| 实机 2    | 本地 colima 跑完整矩阵                                                                           | LD6         |
| staging   | 专用 VM 上跑矩阵                                                                                 | LD7         |

提交前的门禁：`pnpm typecheck`、`pnpm lint`、`pnpm audit:colocated-tests`、`pnpm audit:modules`、`pnpm audit:rust-architecture`、`pnpm lint:i18n`、`pnpm i18n:build:check`、`pnpm cognia-services:check`、涉及 crate 的 `cargo clippy` 与 `cargo test`、命令目录生成物的 `--check`，提交前跑一次 `preflight`。

## 需要维护者提供或操作

| 事项                                                                                  | 用于    |
| ------------------------------------------------------------------------------------- | ------- |
| Cloudflare：AE 数据集、D1、Rate Limiting、secret、域名与 Access、Worker 部署          | SV4     |
| 飞书群机器人 webhook 与签名密钥                                                       | SV3 SV4 |
| 官方构建环境变量 `NEXT_PUBLIC_COGNIA_PERF_URL`                                        | SV4 FD3 |
| 专用 staging VM（目标部署同规格）与另一台发压机器                                     | LD7     |
| 磁盘空间：编写时本机仅剩约 400 MiB，Rust 构建、compose 与 docs:build 都需要先腾出空间 | 全部    |

## 不在本轮范围

| 项目                             | 原因                        |
| -------------------------------- | --------------------------- |
| 启动、打开长历史等其他旅程的 SLO | 先用聊天 turn 跑通整条链路  |
| Web Vitals 的 SLO 与告警         | 本轮只报告 p75 与良好占比   |
| 全体安装的覆盖率                 | 默认关闭，没有分母          |
| WebRTC/relay UDP 路径的弱网      | Toxiproxy 不代理 UDP        |
| PR 与发布门禁                    | S12，staging 两轮稳定后再议 |
| 桌面发行包开启 `otel-export`     | 与本计划无关，仍按 ADR-0074 |

## 风险

- **工作树共享。** `hooks/chat/agent-chat-*.ts`、i18n 聚合文件等目前有其他会话的未提交改动。FD5、FD3、FD6 提交时按 hunk 暂存，只提交本批内容（Rule 8）。
- **AE 语义只能在真实环境核对。** 本地没有 Analytics Engine SQL 的模拟，评估逻辑先用录制响应测试，部署后用合成数据集核对一次再开告警。
- **低流量误报。** 早期现场样本很少，靠每窗口最少事件数防误报；寻呼级保持关闭。
- **伪造与投毒。** 上报无签名，限流与取值范围只能限制影响；汇总只用于工程判断。
- **命令目录生成物。** 新命令会改动 companion 目录哈希和多份生成文件，按既有流程在提交前重新生成，避免与其他会话的生成物冲突。
- **校准偏差。** 经代理测得的 provider 分布包含代理本身的耗时；桩配置只代表这一 provider 与路径。
- **本机资源。** 多人 tier 需要 collab、Logto 与 gVisor，本机磁盘不足时 LD6 只能分段运行，未运行的部分在台账中写明。
