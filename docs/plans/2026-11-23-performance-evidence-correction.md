# Cognia 性能证据校正实施计划

| 项目     | 内容                                                                                                                                           |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态     | 实施中，2026-11-23：B1–B12 均已提交（B5–B7 为 dbf8586a05、abf6b1fd2e、f22b43e045）；逐项结果见台账“2026-11-23 实施记录”                        |
| 来源     | [性能面板、遥测与压测审计](../evidence/2026-11-23-performance-observability-load-audit.md)（F01–F19、A01–A16）· ADR-0035 · ADR-0074 · ADR-0127 |
| 决策过程 | 2026-11-23 两轮追问，所有决定由用户确认，见下文“决策基线”                                                                                      |
| 基线     | `dev` HEAD 236f1a52cd。计划涉及的源文件在编写时没有其他会话的未提交改动（`protocol/external-agent-runtimes.json` 除外，与本计划无关）          |

本计划修正现有代码给出的错误结论，并修正性能门禁本身的有效性问题。完成后，录制、面板、上报和门禁给出的数字可以作为判断回归的依据。正式 SLO、现场聚合和持续容量压测要建立在这些数字之上，因此另行设计（见“不在本轮范围”）。

---

## 决策基线

| ID  | 决定                                                                                                                                                                                                               | 覆盖                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------- |
| P1  | 本轮只修校正类问题和门禁有效性。F13 的现场聚合与 SLO 告警、F17 的开放到达压测、F19 的容量流水线延后。                                                                                                              | 全部                    |
| P2  | 升级 `metricSchemaVersion`。旧录制和旧导出包仍可打开，但覆盖率显示“未知”，且与新录制不可比较。不写转换代码。                                                                                                       | F02 F04 A05             |
| P3  | Renderer 保持 1 秒采样，录制端把源帧合并成请求间隔的一帧：计数求和，峰值取最大，分布合并。帧上记录 `sourceFrameCount`，按源帧判断缺帧。                                                                            | F02                     |
| P4  | 环境身份由真实运行壳、OS 与版本、架构、CPU 型号与核数、总内存、Host 类型组成。构建号和 commit 只作标签，不阻止比较。实时已用内存、导航耗时和错误移出身份。                                                         | F04                     |
| P5  | TS 与 Rust 共用一份固定指数分桶契约。帧中存桶计数，分析时先合并桶再求分位数。落在溢出桶的分位数显示为“≥ 下界”。                                                                                                    | F06 A06                 |
| P6  | 关闭通用 Trace 时丢弃队列并中止在途请求。切换目的地时丢弃旧队列，计为 drop（`destination-changed`）。每个队列绑定自己的目的地指纹。                                                                                | F09                     |
| P7  | 在 sidecar 内热切换遥测：TracerProvider 常驻，挂可替换的 span processor。配置和凭据通过 sidecar 的进程级消息下发，不重启进程，不经过 argv 或环境变量。                                                             | F12                     |
| P8  | 修好 Rust 原生 OTLP 导出器的构造，增加独立的 Metrics 端点配置。桌面发行包仍默认关闭 `otel-export`，并按 Rule 7 在类型、UI、测试三处标明。                                                                          | F10                     |
| P9  | 基础 compose 的 observability profile 声明 `metrics_operator_token`，文件路径设为必填，附生成本地 token 的脚本。                                                                                                   | F11                     |
| P10 | 修门禁脚本和测试本身。没有产出样本直接失败，只缺基线时标“不可评估”但不阻断。不录 Linux 基线，不新增 PR 性能阻断。                                                                                                  | F14–F16 F18 A11 A13 A15 |
| P11 | Gateway 基准保留闭环，作为代理开销基线。每个请求校验结果，按类别记录失败。`ttft_ms` 改为解析后的首个正文 delta，首字节另记 `ttfb_ms`。                                                                             | F17（部分） A12         |
| P12 | Trace ID 改为十六进制，用标准 OTLP 解码器做回归。                                                                                                                                                                  | A01                     |
| P13 | 首响应 = 提交到首段可见正文（正文提交后的下一次 rAF），工具事件不算。准入、派发、首 chunk、流结束、落盘作为阶段拆解，录制保存各阶段分布。                                                                          | F01                     |
| P14 | 旅程 SLI 以一个逻辑 turn、一个终态为单位。pending、超时未完成、取消、错误、成功、无数据各自独立显示。延迟未知的样本不进延迟分布，计入错误分母。                                                                    | F07 A08 A02             |
| P15 | 部分拒收计入 drop，不重试整批，状态 degraded。Tauri IPC 透传响应体和 `Retry-After`。同一时刻只有一个 drain。                                                                                                       | F08 A03                 |
| P16 | 停止时先排空写队列再关闭 Session，终态只写一次，配额失败在重新打开列表后仍可见。                                                                                                                                   | F03 A04                 |
| P17 | CPU 统一用 Rust 口径：raw 是单核百分比，可以超过 100；normalized 等于 raw 除以核数。PID 只在真实重启时更换 incarnation。Node 不声明给不出数值的指标。                                                              | F05                     |
| P18 | 长区间自动加宽时间桶，速率按实际桶宽计算，KPI 和图表使用同一范围。                                                                                                                                                 | A09                     |
| P19 | Host 饱和原因拆开记录（容量拒绝与依赖不可用分开），HTTP 接受与业务完成分别建延迟直方图。旧 `cognia_rpc_calls_total` / `cognia_rpc_errors_total` 直接删除。指标原地改，不双写，因为仓内没有面板或告警规则引用它们。 | A10 A16                 |
| P20 | Web Vitals 删除 FID，接收软导航（沿用现有同意类别和事件名，新增 `navigation_kind`、`visit_id`），按测量 ID 固定采样决策。                                                                                          | A07 A14                 |
| P21 | ADR-0035、0074、0127 各追加一个 2026-11-23 修订段（中英文都改），台账逐项记录结论。按子系统分批提交，用户可见的批次各带一个 patch changeset。新类型和契约不带版本后缀。                                            | 文档                    |

---

## 车道与批次

批次按文件归属切分，同一车道内按顺序执行，不同车道之间不共享文件。

| 车道          | 批次（按顺序） | 共享文件说明                                                                               |
| ------------- | -------------- | ------------------------------------------------------------------------------------------ |
| P 录制与聊天  | B1 → B2 → B3   | B2、B3 依赖 B1 的分桶契约；B3 改变的聊天打点名会被 B10 的聊天基准读取                      |
| T 遥测导出    | B5 → B6 → B7   | 三批都改 `crates/cognia-observability/src/telemetry.rs`，B5、B6 都改 `tauri-fetch-shim.ts` |
| O Trace 聚合  | B4             | 独立                                                                                       |
| V Web Vitals  | B8             | 独立（`track-event.ts` 只在这里改）                                                        |
| H Host 与部署 | B9             | 独立                                                                                       |
| G 门禁与基准  | B10 → B11      | B10 的聊天基准部分要等 B3 完成；IDE、SDK 部分可以先做                                      |
| 收尾          | B12            | 等所有批次完成                                                                             |

### B1 · 共享分桶契约（F06、A06）

- 新增 `protocol/perf-histogram-buckets.json`：固定指数边界，相对误差约 5%，范围从 1 µs 到 4 小时；最后一个是溢出桶，记下界。沿用 `protocol/*.json` 的既有惯例：Rust 用 `include_str!` 读取，TS 用 JSON import。
- 新增 `lib/perf/histogram.ts`（含 co-located 测试）：记录、合并、求分位数；溢出桶返回 `{ value: lowerBound, atLeast: true }`。
- `crates/cognia-instrument/src/registry.rs`：`Histogram` 改用契约边界（原来的 25 个 2 的幂次桶在 33.55 秒处截断），P95 落入溢出桶时 UI 数据带 `atLeast` 标记；`max` 保留。
- 测试：两端各自读取同一份契约，并断言边界长度一致、首尾值一致；用 20、60、120 秒样本做回归，三组 P95 必须互不相同；用 900 个 1 ms 样本加 1 个 1000 ms 样本，验证先合并再求分位数后得到 1 ms。
- 不带 changeset（内部契约，用户可见的效果随 B2 一起交付）。

### B2 · 录制正确性（F02、F03、F04、F05、F06 第二部分、A04、A05）

- `lib/perf/capture-controller.ts`：去掉 `queueFrame` 中按节拍丢帧的逻辑，改为把源帧合并到请求间隔的聚合器里（计数求和、峰值取最大、直方图合并），记 `sourceFrameCount`。缺帧按源帧序号判断。`stop()` 的顺序改为：先停止接收新帧，再排空写队列，最后关闭 Session。
- `lib/perf/capture-service.ts`：终态只写一次。末尾写入遇到配额错误时，记录写成 `failed` 并保存原因（`performance-account-quota-exceeded`），不再在报错的同时写成 `ready`。环境 hash 按 P4 重新定义。
- `lib/perf/capture-portability.ts` 与 `capture-analysis.ts`：导出 manifest 写入录制窗口和源帧期望数；导入时直接使用这些值，不再按首尾帧重建窗口。没有这些字段的旧包，覆盖率显示“未知”，并标为与新录制不可比较（P2）。
- `lib/perf/renderer-collector.ts`：运行壳按真实环境填写（browser、tauri、capacitor）。只清理已消费的 `chat:*` Measure，重新订阅时只读游标之后的条目，避免反复全量扫描。
- `lib/perf/node-host.ts`、`node-system-details.ts`、`metric-catalog.ts`：CPU 按 P17 统一；incarnation 只在 PID 或进程启动时间变化时更换；不声明 system-memory utilization。以 Rust 侧 `src-tauri/src/perf/process.rs` 为参照，不改 Rust 口径。
- 升级 `metricSchemaVersion`。
- 测试：沿用台账中的反例，并全部改为正向断言：
  - 1/10/1/10/1 长任务按 2 秒合并后，峰值 10 仍在，缺帧 0；
  - 同一 JS turn 内提交并停止，帧数为 1；
  - 停止时遇到配额错误，记录为 `failed` 并保留原因；
  - 100 秒窗口只收到 10 帧，导出再导入后分母仍是 100；
  - 已用内存加 1 字节，身份不变；
  - 8 核机器上两核等效占用，raw 为 200、normalized 为 25；
  - 时钟偏差不产生新的 incarnation。
- i18n：新增“覆盖率未知”“与旧录制不可比较”“停止时配额已满”等文案，en 和 zh-CN 两套都加，然后运行 `pnpm i18n:build`。
- changeset：patch，说明“性能录制保留峰值、停止不丢帧、同机录制可比较”。

### B3 · 聊天计时边界（F01）

- `lib/perf/chat-turn-performance.ts`：阶段分为 submit → admitted → dispatched → first-chunk → first-visible-text → stream-end → persisted。`markFirstResponse` 改成 `markFirstVisibleText`，只由正文 part 触发，工具事件不触发；时刻取正文提交后的下一次 `requestAnimationFrame`。`response-stream` 截止于 stream-end，持久化单独记为 `persisted`。
- `hooks/chat/agent-chat-send.ts`：在提交入口打 submit，不再从准入后开始计时。
- `hooks/chat/agent-chat-events.ts`：首个正文 delta 在这里记 first-chunk；首段可见正文由渲染侧在 rAF 回调里打点。
- 录制：每个阶段记录到 B1 的直方图，不再只存 User Timing 的条目数。
- 测试：工具调用先于正文到达时，首响应时间以正文为准；30 ms 的持久化不计入 response-stream；一次 turn 的各阶段时间单调不减。
- changeset：patch，说明“聊天首响应改为首段可见正文”。ADR-0127 的修订放在 B12 一起写。

### B4 · Trace 聚合与旅程分母（F07、A08、A09、A02 聚合侧）

- `lib/observability/aggregate-series.ts`：增加以 turn 为单位的统计。每个逻辑 turn 取根 span 的终态，状态分为 succeeded、failed、cancelled、pending、incomplete。请求率、错误率、延迟改用 turn 作分母；模型和工具 span 只用于下钻。`latencyKnown=false` 的样本不进延迟分布，但计入错误分母。
- `lib/observability/percentiles.ts`：没有样本时返回 `null`，不再返回 0；headline 与图表都显示“无数据”。只有 pending 或 incomplete 的窗口不判为正常。
- `lib/observability/time-range.ts`：桶数超过上限时自动加宽桶；速率除以实际桶宽（尾桶按实际长度计算）；KPI 与图表使用同一时间范围。
- `hooks/observability/use-observability-data.ts` 以及显示 headline 的组件：展示新状态，截断时显式提示。
- 测试：重放台账中 A08 和 A09 的反例；增加一组用例，验证一个 turn 带 3 个子 span 时只计 1 个分母。
- i18n：pending、incomplete、无数据、已截断等状态文案。
- changeset：patch。

### B5 · 通用 OTLP 导出（A01、A02 导出侧、A03、F08、F09）

- `packages/agent-trace/src/span-to-otlp.ts`：`traceId`、`spanId`、`parentSpanId` 改成十六进制。删除断言 Base64 的旧测试。`latencyKnown` 写入允许导出的属性名单。
- 标准解码器回归：TS 测试把序列化结果与提交到仓库的 `protocol/fixtures/otlp-trace-request.json` 比对；`crates/cognia-observability` 增加一个 dev-dependency 测试，用 `opentelemetry-proto` 0.33.1（`with-serde`）解码同一份 fixture，断言 span 树、父子关系和 ID 字节长度为 16/8/8。开始前先确认这个 crate 能在本机离线编译。
- `lib/logging/transports/otlp-http-transport.ts` 与 `otlp-log-transport.ts`：
  - 解析 `partialSuccess`，拒收条数计入 drop，状态显示 degraded，不重试整批；永久失败和临时失败分开计数，并保留最近一次成功时间。
  - 同一时刻只运行一个 drain：push 只设置一个“需要 flush”的标记，不再每次 push 都追加一个 Promise。
  - 每个队列绑定目的地指纹。关闭时丢弃队列并 abort 在途请求；切换目的地时丢弃旧队列，drop 原因记为 `destination-changed`（P6）。
- `lib/logging/bootstrap.ts`：关闭开关后调用 discard，不再调用会 flush 的 close。
- `lib/logging/transports/tauri-fetch-shim.ts` 与 `crates/cognia-observability/src/telemetry.rs`：原生 POST 返回 status、响应体（截断到上限）和 `Retry-After`。
- 测试：mock 返回部分拒收时状态为 degraded；关闭后 mock fetch 收到 0 次请求；切换目的地后旧数据 0 条发往新地址；一次突发 10,000 条只产生 1 个 drain，drop 守恒。
- changeset：patch，说明“遥测关闭或切换目的地后不再发送旧数据，部分拒收可见”。

### B6 · Sidecar 遥测热切换（F12）

- `sidecar/src/platform/telemetry/index.ts`：NodeSDK 只启动一次，TracerProvider 上挂一个可替换的 processor。新增 `reconfigureTelemetry(config)`：启用或切换时换上新的 exporter，关闭时换成 noop 并丢弃待发 span。Langfuse 目的地走同一条路径。
- `sidecar/src/host/router.ts`：新增进程级消息 `{ type: "telemetry", config }`，不挂在现有的 per-session `control` 通道上，响应 `telemetry_applied`。凭据只通过这条消息传递，不经过 argv 或环境变量。
- `crates/cognia-observability/src/telemetry.rs` 的 `telemetry_configure_sidecar`，以及 `crates/cognia-sidecar` 的 supervisor：配置变化时向运行中的 sidecar 下发消息；sidecar 未运行时，下次启动后立即补发。
- `tauri-fetch-shim.ts`：删除 `claude_restart_sidecar` 调用。`lib/native/local-runtime.ts` 和 `lib/desktop/menu-actions.ts` 中的重启与遥测无关，不改。
- 测试：sidecar 单测覆盖启用、切换、关闭三种情况，确认 processor 被替换，关闭后 exporter 收到 0 条；Rust 单测确认配置变化时发出消息，而不是请求重启。
- 实机：tauri dev 下用 aiden 代理的真实模型跑长流，过程中开关遥测、切换目的地，对话正常完成（见“验证”）。
- 遵循 ADR-0197：sidecar 改动必须通过 `pnpm sidecar:typecheck`、`pnpm audit:sidecar-architecture` 和定向 `pnpm sidecar:test`。
- changeset：patch，说明“修改遥测设置不再中断进行中的对话”。

### B7 · Rust 原生 OTLP（F10）

- `crates/cognia-observability/src/telemetry.rs` 的 `native_otel`：先用 `cognia-server --features otel-export` 对本地 Collector 复现。根据结果二选一：
  - 让 exporter 和 batch/periodic worker 跑在已有的 Tokio runtime 上；
  - 换用 blocking client，与审计中成功的对照配置一致。

  以服务端实测送达为准。

- 增加独立的 Metrics 端点：IPC 参数增加 `metricsEndpoint`，不再由 Trace URL 推导；设置 UI 增加对应输入框（`components/settings/` 下的遥测卡片）。
- 桌面发行包仍关闭 `otel-export`（P8），按 Rule 7 在三处标明：
  - 类型注释写明该能力仅在启用 feature 的构建中存在；
  - UI 显示“当前构建未包含原生导出”，控件不可操作；
  - 测试断言 feature 关闭时 IPC 返回 not-built。
- 测试：Rust 单测覆盖 Metrics 端点独立解析；对本地回环接收端的集成测试断言 Trace 和 Metrics 各收到至少一条（放在 feature 开启的测试里）。
- i18n：Metrics 端点、未包含原生导出。
- changeset：patch。

### B8 · Web Vitals（A07、A14）

- `lib/perf/web-vitals.ts`：从 `WEB_VITAL_NAMES` 和支持表中删除 FID。不再拒收 soft-navigation：软导航样本带独立的 `visit_id` 和路由模板快照，与硬导航分开存储和显示。
- `components/providers/initializers/web-vitals-reporter.tsx`：同时订阅硬导航与软导航（Next 16.4.5 的 `reportSoftNavs`）。
- `lib/telemetry/events/track-event.ts`：按测量 ID 固定采样决策，同一次访问后续的更新沿用第一次的决定；远端按 ID 取最新值。
- `lib/telemetry/events/catalog.ts`：Web Vitals 事件增加 `navigation_kind`、`visit_id` 属性，同意类别不变。
- 测试：50 ms 硬导航加 5000 ms 软导航，两条都记录；CLS 从 0.01 更新到 0.9，在 50% 采样下远端要么两次都收到，要么都收不到；FID 不再出现在支持列表里。
- changeset：patch。

### B9 · Host 指标与部署（A10、A16、F11）

- `crates/cognia-companion/src/api.rs` 与 `metrics.rs`：
  - 饱和拆成 `reason` 标签：capacity（in-flight 或队列已满），以及 dependency-unavailable（契约或存储不可用）；只有 capacity 计入饱和。
  - 延迟直方图增加 `phase` 标签：accepted（HTTP 202）与 completed（业务完成）分开，快速失败单独记录 outcome。
- 删除 `cognia_rpc_calls_total`、`cognia_rpc_errors_total`，以及 `crates/cognia-companion/src/workflow_api.rs`、`crates/cognia-companion-rpc/src/rpc.rs` 中对它们的记账调用。
- `deploy/compose/docker-compose.yml`：observability profile 的 Prometheus 声明 `metrics_operator_token`，路径用 `${METRICS_OPERATOR_TOKEN_FILE:?…}` 设为必填；新增本地生成 token 的脚本，并在 `deploy/compose/README.md` 中说明。
- 实施时改为共享 token 文件：Compose 在过滤 profile 之前解析整个文件，`:?` 必填会让所有 profile 都无法启动（v5.3.1 实测）。基础 cognia-server 也未读取 token，因此改为两者挂载同一目录 `${COGNIA_OPERATOR_SECRETS_DIR:-./secrets}`，由 `deploy/compose/metrics-operator-token.sh` 生成文件（用户 2026-11-23 确认）。
- 测试：Rust 单测覆盖 503 依赖不可用不计饱和、202 与完成分属不同 phase、旧计数器名称不再出现在 `/metrics` 输出中；运行 `docker compose … --profile server --profile observability config`，缺少该变量时报错，提供后 secret 已挂载。
- changeset：patch（面向运维的指标变更）。

### B10 · 门禁有效性（F14、F15、F16、A11、A13、F18、A15）

- Pro IDE：
  - `lib/plugin/ide/real-code-server.e2e.test.ts`：计时从各 profile 的用例开始时算起，不再从 describe 注册时开始。产物按 profile 分文件，写入 profile、平台、code-server 版本和样本数。relay 取样同时校验两侧的 status 和响应负载，负差值按原样保留，不截为 0。
  - `scripts/gates/check-pro-ide-perf.mjs`：增加与平台无关的绝对上限，冷启动 ≤ 60,000 ms、空闲 RSS ≤ 2,048 MiB，约为 macOS 基线的 10 倍和 3 倍，评审时可以调整。缺少样本直接失败；只缺基线时输出“不可评估”，不阻断。读取按 profile 分开的产物。
- 聊天与侧栏：
  - `tests/e2e/mobile/chat-render-perf.spec.ts` 与 `lib/dev/chat-perf-fixtures.ts`：结果带数据集身份和实际工作量（字节数、代码块数）。工作量低于 tier 规定的最小值时测试失败，不再沿用原阈值放行。Long Tasks 不支持时记为 unsupported，不记 0。结果写明 CI 触发模式。
  - `tests/e2e/web/sidebar-history-performance.spec.ts`：输出样本数和数据集身份，不新增预算（P10）。
- SDK 预算：`packages/plugin-sdk/scripts/check-performance-budget.mjs`：拒绝空候选；依赖闭包改用模块图遍历，计入只有副作用的 `import "x"`。
- 测试：`node --test` 覆盖 600 秒冷启动在 linux-x64 上失败；100 次快速 503 时 relay 门禁失败；`CHAT_PERF_CODE_LINES=0` 时用例失败；空候选失败；730,135 字节的副作用闭包被完整计入。
- 内部改动，不带 changeset。

### B11 · Gateway 基准（A12、F17 的 ttft 部分）

- `crates/cognia-gateway/benches/gateway_e2e.rs`：
  - `observe` 不再 panic。非 200、空流、缺少终止事件（`[DONE]` 或 `message_stop`）、流内 error 事件各自记为一种 outcome。
  - 吞吐只计有效完成。
  - `ttft_ms` 取解析后的首个正文 delta，`ttfb_ms` 记首字节。
  - 报告输出各 outcome 的样本数。
- 解析和校验函数放在 bench 内，带 `#[cfg(test)]` 测试，用 `cargo test --bench gateway_e2e` 运行：坏流不计入吞吐；429 计为 outcome，本批其余结果保留。
- 闭环设计不变；开放到达随 F19 另行设计（P11）。
- 内部改动，不带 changeset。

### B12 · 文档与台账

- ADR-0035（录制语义、源帧合并、环境身份、共享分桶、schema 版本）、ADR-0074（十六进制 ID、部分拒收、队列隔离、sidecar 热切换、独立 Metrics 端点、Rust 导出器构造）、ADR-0127（聊天阶段边界、门禁工作量身份）：在 `docs/content/docs/{en,zh}/adr/` 下各追加 2026-11-23 修订段，然后运行 `pnpm docs:build`。
- 证据台账：每一项写结论、修复提交和验证结果；V5 中本轮完成的部分标为 passed；F13、F17 开放到达、F19 记为残余风险并写明下一步。
- 实施完成后，另外提出一个独立会话，专门做容量与 SLO 设计（F13、F17、F19）。

---

## 验证

| 层级       | 内容                                                                                                                                                                                           | 对应批次 |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| 单元       | 各批次的 co-located 测试，只跑相关套件（`pnpm test -- <paths>`、`pnpm sidecar:test`、`cargo test -p <crate>`），不跑全量                                                                       | 全部     |
| 标准解码器 | 通过 `opentelemetry-proto` 解码 TS 序列化产生的 fixture                                                                                                                                        | B5       |
| 配置       | `docker compose config`：缺变量时报错，提供变量时 secret 已挂载                                                                                                                                | B9       |
| 实机 1     | 启动 colima，拉取 digest 固定的 OTel Collector 镜像，用于两项验证：<br>① 浏览器 Trace/Logs 与 `cognia-server` 原生 Trace/Metrics 实际被接收；<br>② 本地 stub 返回部分拒收时，面板显示 degraded | B5 B7    |
| 实机 2     | `pnpm tauri dev` 下用 aiden 代理的真实模型跑长流（按 `tauri-smoke` skill 操作），过程中开关遥测、切换目的地，确认对话正常完成，关闭后 Collector 不再收到数据                                   | B5 B6    |
| 实机 3     | dev server 下用 Playwright 实测（按 dev-ui-seeding 方法）：2 秒间隔录制保留峰值、停止不丢帧、导出再导入后分母不变、软导航样本被记录                                                            | B2 B8    |

提交前的门禁：

- `pnpm typecheck`、`pnpm lint`
- `pnpm audit:colocated-tests`、`pnpm audit:modules`、`pnpm audit:rust-architecture`、`pnpm audit:sidecar-architecture`
- `pnpm lint:i18n`、`pnpm i18n:build:check`
- `pnpm sidecar:typecheck`
- 涉及的 crate：`cargo clippy` 和 `cargo test`
- 提交前跑一次 `preflight`

## 不在本轮范围

| 项目                                    | 原因                                 | 去向                |
| --------------------------------------- | ------------------------------------ | ------------------- |
| F13 现场 CWV 聚合、旅程 SLO 告警        | 需要现场样本、所有者和服务仓的聚合端 | 容量与 SLO 设计会话 |
| F17 开放到达、F19 容量流水线            | 需要 staging、代表性负载和服务仓     | 容量与 SLO 设计会话 |
| Linux 基线与 PR 性能阻断                | 共享 runner 噪声大，需要固定 runner  | 与容量设计一起决定  |
| 桌面发行包开启 `otel-export`            | 会推翻 ADR-0074 的取舍               | 需要另行评估        |
| 现场分布、生产容量（V5、V6 的剩余部分） | 依赖发布包、真机和 staging           | 台账残余风险 X1、X2 |

## 风险

- **工作树共享**：编写时目标文件是干净的；实施时每批提交前用 `git diff --cached --name-only` 核对，只提交本批路径（Rule 8）。
- **`opentelemetry-proto` 离线可用性**：如果本机无法离线编译 `with-serde`，B5 的解码回归改用审计缓存里已经验证过的 `otlp-decoder` 工程，把它整理成 `crates/cognia-observability` 的测试 fixture，并在台账中注明。
- **sidecar 消息通道**：B6 新增的进程级消息必须在 sidecar 尚未完成初始化时也能被接收；supervisor 负责在启动后补发，并用测试覆盖“先配置、后启动”的顺序。
- **指标原地改名**：仓外运维的自建面板会失效。在 changeset 和 `deploy/compose/README.md` 中列出改名对照。
