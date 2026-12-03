---
title: "0035 — Rust 性能仪表盘"
description: "提供类似 Task Manager 的性能面板，由 Rust 性能子系统支持，包括实时进程树、Tokio 运行时采样与可选启用的跨区热点注册表，用于查找后端性能热点。"
---

## 状态

已接受（2026-05-26）。2026-08-13 的实现已由下述 capability 驱动的 lease 与 Capture 模型取代；原有本地命令只保留一个版本作为兼容适配器。

## 背景

该应用已经具备丰富的可观察性，涵盖*相关*关注点——统一日志（`lib/logging/`+`src-tauri/src/logging/`）、坠机报告（`src-tauri/src/crash/`）、连接器心跳、Anthropic使用追踪、**前端**性能计时（`lib/perf/`——W3C标记、PerfHud、React.Profiler），以及`dial9-tokio-telemetry`飞行记录器将二进制异步追踪写入`<data_dir>/cognia/traces/`。

缺少的是*实时、Rust-运行时*视图：Rust进程树目前使用的CPU/memory量、Tokio 运行时负载如何，以及哪些后端操作较慢。这ADR增加了这种视角。

## 决策

新增Rust子系统`src-tauri/src/perf/`，并设有专用Task-Manager-style `/performance`线路（公会-铁路条入）。

### 三层数据

1. **进程树**（`perf/process.rs`）——`sysinfo`（已存在的`0.33`函数，`system`特征）采样当前PID及每个后代（parent-PID行走），分类为`main` / `sidecar`（节点`claude-host.mjs`）/ `child`。CPU既有原始报告，也有0–100标准的归一化;盘I/O是从采样区间推导出来的bytes/sec。重复使用`crash::system_info::gather()`主机快照。
2. **异步运行时**（`perf/runtime.rs`）——Tokio `RuntimeMetrics` `Handle::current().metrics()`（全套接口可用，因为`.cargo/config.toml`为Dial9设置了`--cfg tokio_unstable`）。总干线为**Worker忙碌%**，通过将单调每节Worker繁忙时长与前一个样本微分计算得出。
3. **Span热点**（`perf/registry.rs` + `perf/span.rs`）——一个选择加入的流程全局指标注册库。每个带仪器的带显示的区间名称会累计计数/错误/总/最小/最大值，并加上一个固定的**log-bucket直方图**，用于近似p50/p95（无依赖、固定大小——由小型策划命名集限制的内存）。乐器编制为`crate::perf::guard("name")`（RAII，唱片发布）/ `timed(name, fut)` / `record(name, elapsed, ok)`，种子设在策划边界（`claude.send`、`ocr.extract`、`vector.query`、`connector.ws_send`等），因为Tauri没有通用的命令中间件。

### 采样器与 传输

`perf/sampler.rs`将三层合成一个`PerfSample`，并以`perf://sample`~1 Hz频率发射。循环是**ref计数**的：面板安装时由`perf_start_sampling`启动，卸载时由`perf_stop_sampling`停止——这样面板关闭时不会有采样开销（Windows任务管理器使用的相同型号）。一个有界环（`RING_CAP = 120`）填充了刚打开面板的滚动图形。命令：`perf_snapshot`、`perf_start_sampling`、`perf_set_interval`、`perf_stop_sampling`、`perf_hotspots`、`perf_reset_hotspots`、`perf_system_details`、`perf_list_traces`、`perf_open_trace_dir`。

### 前端

- 数据层：`lib/perf/backend/{types,commands,format}.ts`;实时hook `hooks/perf/use-perf-stream.ts`（开始→回填→订阅→滚动窗口;暂停时UI冻结而不停止后端）。
- UI：`components/performance/` — `performance-dashboard.tsx`（四个标签页：概览图表·工艺 ·热点 ·异步运行时）、`perf-graph-card`、`perf-metric-tile`、`perf-overview-tab`、`perf-process-table`、`perf-hotspots-table`、`perf-runtime-tab`、`perf-toolbar`。重新绘制+`useThemeColors`，匹配`components/logging/log-stats-dashboard.tsx`。
- `app/(app)/performance/page.tsx`号线;行会铁路辅助参赛;i18N `performance.*` （EN + zh-CN）。仅桌面：web/mobile渲染一个无效的解释器。

### 明确已拒绝

- **正在进行CPU采样分析器/火焰图。** 在Windows上，基于信号的采样器（`pprof-rs`）不可用，存在safety/overhead风险。相反，该小组接口现有的 dial9 飞行记录器追踪文件（开放文件夹功能）进行离线分析，并依赖 span 热点表进行实时归因。

## 后果

- 新的逐操作可视化使得后端热点无需外部分析器即可被发现;跨度层是选择加入的，因此随着更多边界的安装，覆盖范围会逐步增长。
- 注册表和process/runtime采样器是运行时中立的，因此`cognia-server`（无头）可以之后无需重做地公开它们;只有`app.emit`采样器是通过桌面应用门关的。
- 全频录音包括两个`Instant::now()`呼叫加上一个微小的互斥体段——仅用于粗边界，绝不用于内环。

## 2026-08-13 capability 与证据升级

`/performance` 不再是仅桌面可用的采样器视图，而是区分两类来源的诊断工作区：本地 Renderer document 与选中的 execution host。每个来源都发布带版本的 descriptor、capability、build/profile 标记、独立时钟原点和明确连接状态。因此 Web 与移动端离线时仍可使用 Renderer 指标和加密 Capture；Rust/Tauri 与 Node/headless 的 host 区域仅在选中主机声明支持时出现。不支持的指标保持缺失，不会写成零。

采样所有权由 `PerfLease` 表达。可见 live consumer 或显式 Capture 才会打开并续租；正常隐藏或卸载立即关闭。只有远端设备异常断开时，需求才可保留固定 15 秒 TTL。主机接纳的最小 cadence 为 500 ms，每个设备最多一个 live 和一个 capture lease，每台主机最多 16 个；物理采样器按已接纳的最快 cadence 运行，再按 lease 分别降采样。Frame 携带不可变的 target/routing、source/session/sequence、请求与实际间隔、单调时间、missed ticks 及 reset/discontinuity 标志。事件订阅先于 open/snapshot。系统拒绝旧 routing generation 的迟到 frame，并将 sequence 丢失记录为持久化 gap。

Capture 是 target database 中的证据，并由账户级配额协调。目标 schema v160 保存结构行、AES-GCM chunk、附件与 gap；账户注册库 v2 保存保守配额 reservation 与加密且不可变的命名预算档案。性能域密钥与 evaluation artifact 分离；AAD 绑定账户、目标数据库、Capture、ordinal 和 content type，并在 WebCrypto 之后及目标 transaction 内再次检查账户安全 generation。明文只含结构 ID、状态、时间、大小、capability bits 和摘要；source/build/environment、数值数据、名称与预算快照均保持加密。

`.cognia-perf` v1 是唯一全保真可移植格式。导入会在写入前校验路径、重复项、entry 数量、MIME、大小、hash、schema 与 P-256 签名，并通过第二遍不可见的 `importing` transaction 最终变为 `ready`。默认导出复用 crash redaction 并增加性能字段伪名化，同时排除 trace bytes。原始导出要求账户已解锁，并进行绑定 Capture 摘要和明确附件选择的二次确认。导入证据获得新的本地 ID，同时保留不可变的原始摘要、scope 和 trust provenance。

信息架构调整为 Overview、Diagnose、Resources 与 Captures；既有 process、managed、hotspot、runtime、system 和 `perf.panel` plugin surface 全部保留并归入其中。显式 Capture 可跨导航继续，并可从桌面状态栏或移动端安全区壳层控制。比较对每个有效 interval 只取一个值，并始终展示 median、type-7 p95、MAD、绝对差和百分比差。预算 verdict 还要求至少 10 个有效 interval、90% 覆盖率、definition/unit/source/schema/cadence 匹配、连续 incarnation、选中的不可变预算以及默认一致的环境；环境不一致只能通过明确记录的接受动作覆盖。

正常 production build 保留轻量 Renderer instrumentation，但不启用 React profiling。`pnpm build:profile` 运行 `next build --profile`，将带标记的静态产物移动到 `out-profile/`；Tauri 始终只消费 `out/`，并在打包 preflight 中拒绝 profiling 标记。

## 2026-10-03 指标目录、路由与证据界面

上一节的工作区已经实现，但其中三处要么无法到达，要么与事实不符：

- **路由被拦截。** surface contract 仍为 `standalone: "hidden"`，并以 sidecar operation 限制 companion；rail 入口为 `desktopOnly`。Web 端，以及从 Capture 提示条链接到此页的手机，看到的都是"需要配对桌面"，而不是 Renderer 指标。现在 contract 为 `standalone: "full"`、`companion: "full"`、`offline: "local"`，rail 入口在所有壳层显示。
- **不支持的指标被画成零。** 概览从手头的历史中读取五个固定的进程/Tokio 字段，而这些字段在 Renderer 或 Node 来源上恒为结构性零值。现在 `lib/perf/metric-catalog.ts` 是唯一的可绘制指标清单，每个指标声明所需 capability、单位、方向，以及带版本的提取函数；未测量的区间返回 `null`（即缺口，绝不写成零）。概览 rail 按来源分组，依据各来源声明的 capability 构建。Renderer collector 只声明当前引擎实际能测量的项，新增帧率、长任务阻塞占比与 JS 堆内存，并会补录采样开始前已写入的 measure。
- **比较与预算绕过了自身规则。** 比较对任意两个 Capture 读取主进程 CPU，从未调用 `assessCaptureComparisonEligibility`；预算服务与 `evaluateBudget` 也没有调用方。现在由 `lib/perf/capture-analysis.ts` 把解密后的帧、解密后的元数据信封与指标目录接到这些规则上。Captures 页提供：可选择指标、基线明确的比较，并列出全部不可比原因；不可变预算的创建；以及捕获检查——仅在规则允许时才给出通过/警告/失败。

交互动线：

- 标签页、Resources 分区与概览指标写入 URL（`lib/perf/dashboard-url.ts`，使用 `replaceState`）。Capture 提示条直达 Captures，状态栏磁贴直达对应指标。
- 数据源卡片从概览移至诊断；概览只保留一行提示，且仅在租约出现问题或存在缺口时显示。
- 仅限主机的分区不再显示为禁用标签页，而是说明原因：无主机、连接中、被占用，或当前运行时不上报。
- 诊断页优先展示当前运行时能测量的内容：span 热点，以及 Renderer 耗时（聊天轮次与 React 提交的 User Timing）。
- 工具栏原来的"重置热点"实际只清空图表历史，现更名为"清空图表"；累计 span 统计的重置改为热点表上需要确认的操作。
- 删除 Capture 需要确认。状态、停止原因、信任状态与错误码均已翻译。

## 2026-11-23 录制语义与可比较的证据

一次性能与可观测性审计（`docs/evidence/2026-11-23-performance-observability-load-audit.md`，计划见 `docs/plans/2026-11-23-performance-evidence-correction.md`）发现，Capture 会丢失它本该记录的证据。以下规则取代此前的做法。

- **所有延迟共用一份分桶表。** `protocol/perf-histogram-buckets.json` 定义固定的指数边界（相对误差约 5%，范围 1 µs 到 4 小时，最后是一个溢出桶）。热点（`crates/cognia-instrument`）与 Renderer（`lib/perf/histogram.ts`）都读取这份契约。帧中存放桶计数（`distributions`），不再存每秒一个的 p95。分位数从所有区间合并后的直方图读取，不再对 p95 再求 p95；落在溢出桶的分位数显示为"至少"其下界。原来的 2 的幂次分桶在 33.55 秒处截断，20、60、120 秒的样本都显示为 33.55 秒。
- **录制合并源帧，而不是抽样。** 间隔为 2 秒的 Capture 会把每个间隔内的 1 秒源帧合并：计数求和、峰值保留、直方图合并，帧上记录 `sourceFrameCount`。原来每 n 帧保留一帧，恰好丢掉了包含峰值的帧。数据源把每一帧送达每个租约。序号出现缺口时，先写出已有的部分窗口。
- **停止时保留已接收的内容。** 停止时先不再接收新帧，写出部分窗口，排空写队列，最后才关闭会话。最后一次写入遇到配额错误时，Capture 记为 `failed`，停止原因为 `quota-exceeded`，不再记为 0 帧的 `ready`。
- **导出的 Capture 保留分母。** 导出包写入录制窗口和期望的区间数，导入时直接沿用。原来按首尾帧重建窗口，100 个区间收到 10 个会变成 10 个收到 10 个。
- **环境身份不含构建。** 当运行壳、操作系统及其版本、架构、CPU 型号、核心数和总内存都相同时，两个 Capture 才可比较。应用构建只是标签，不属于身份。已用内存、导航耗时和错误不再改变身份。Renderer 的运行时类型写明所在的壳（`browser`、`tauri-webview`、`capacitor-webview`）。
- **统一的 CPU 口径。** Node 主机沿用 Rust 采样器的口径：raw CPU 是占单核的比例（8 核机器上两核满载为 200），normalized CPU 是占整机的比例（25）。进程实例由 PID 和启动时间确定，时钟漂移不再产生新的实例。Node 主机不再声明它从未测量过的 system-memory utilization。
- **聊天轮次按阶段记录。** Renderer collector 会清理已读取的 `workflow-ai:chat:*` measure，并把聊天轮次的每个阶段记成每帧的分布（见 ADR-0127 的 2026-11-23 修订）。重新订阅时只读取游标之后结束的 measure。
- **Schema 2。** `metricSchemaVersion` 为 2。旧 Capture 的覆盖率显示为未知，不与新 Capture 比较；不做数据迁移。

桌面端 Rust 采样器中"每一帧送达每个租约"的那一半在 `src-tauri` 恢复编译后另行提交，见 4640585481。

## 2026-11-27 测量了但没有事件

用真实浏览器检验上述规则时（台账 V9、X12）发现：一份 13 个区间、其中 6 个有长任务的 Capture，在"最长任务"上只有 6/13 个有效区间。另外 7 个区间其实测量过，只是没有长任务。凡是只在发生事件时才有值的指标都是如此：最长任务，以及资源、交互、操作和聊天阶段的延迟。两份安静、健康的 Capture 在这些指标上永远达不到 90% 覆盖率。

- **"未测量"与"没有事件"分开。** 这类指标在目录中用 `measuredBy` 指明一个观测值：区间只要监听过这类事件就带有它。长任务用长任务计数，资源、交互、操作用各自的计数，聊天阶段用 user-timing 计数。带有该观测值但没有事件的区间是有效区间：计入覆盖率，但不产生样本。没有该观测值的区间才是未测量。
- **统计只基于样本。** 对分布类指标，样本是一个事件；对按区间取值的指标，样本是一个有值的区间。统计只读样本，没有事件的区间从不当作 0。最长任务是有长任务的区间里最长的那个；长任务出现得多频繁，看长任务计数。
- **第二道门槛：10 个样本。** 覆盖率本身已不能说明数据足够，所以比较和预算还要求每份 Capture 至少有 10 个样本（`minimum-samples`，与 `minimum-valid-intervals`、`minimum-coverage` 并列）。比较表在事件类指标的有效区间旁边显示样本数。

指标的定义版本不变：`extract` 读取的内容没有变化，变化的只是哪些区间算作已测量。
