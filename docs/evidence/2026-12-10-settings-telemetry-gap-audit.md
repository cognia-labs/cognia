# Cognia 设置区域埋点复查

- Status: verifying
- Lane: standard
- Created: 2026-12-10
- Updated: 2026-12-10
- Reviewed: `dev` 工作区，基线 `fb987c5115`，含当时的并行工作区状态

## Original request

> 帮我复查现在的设置区域埋点的缺口，从用户视角和产品视角，看看差什么功能，或者存在什么问题，并且对照业内的优秀实践

## Problem frame

用户需要找得到设置，知道改动是否生效，并能控制、核对遥测。产品需要识别用户在查找、配置、验证或恢复的哪一步受阻，并判断应修导航、表单、运行时还是同步。本轮沿宽屏 `/settings` 和紧凑布局 `/me` 追到事件目录、运行时过滤、本地事件库和导出器，抽样检查 Provider、设置文件和数据维护。对照项目已有 [设置与同步审计](2026-11-18-settings-and-sync-gap-audit.md)、[性能遥测审计 UI12](2026-11-23-performance-observability-load-audit.md#L343)、[ADR-0074](../content/docs/en/adr/0074-otel-native-telemetry.md) 和 [ADR-0129](../content/docs/en/adr/0129-unified-global-search.md)。

现有基础包括默认关闭行为遥测、分开的本地和远程目的地、分类和采样、标量与 PII 检查、本地 JSON/CSV 导出和清除、传输健康检查、PostHog 测试事件。已有 `app.screen.viewed`、通用搜索打开与选择、遥测偏好变更、PWA 安装生命周期和部分领域诊断。Provider 诊断、工程链路追踪与设置产品事件的用途各自不同。前者可排障，设置漏斗还需要入口、尝试及终态的共同定义。

## Knowledge

| ID  | Statement                                                                                        | State    | Basis                                                               | Depends on |
| --- | ------------------------------------------------------------------------------------------------ | -------- | ------------------------------------------------------------------- | ---------- |
| G1  | 从用户任务和产品决策复查设置埋点，按证据给出优先级和行业对照。                                   | Agreed   | 2026-12-10 用户请求。                                               | -          |
| C1  | 复查采用合成数据和本地测试，保持运行代码和共享工作区已有改动。                                   | Observed | 2026-12-10 已有并行改动，用户请求为审计。                           | G1         |
| O1  | 行为遥测默认关闭，具体数据还经过分类、采样、目的地和 PII 检查。                                  | Verified | 2026-12-10 源码及现有遥测测试。                                     | C1         |
| O2  | 宽屏设置分区被投影为同一个 pathname，紧凑子页可保留不同路径。                                    | Verified | 2026-12-10 路由投影探针与初始化器调用点，F06。                      | O1         |
| O3  | Logs 保存撤回本地优先，Data 分区重置仍等待事件投递。                                             | Verified | 2026-12-10 现有 Logs 回归与 Data 重置的挂起导出器探针，F01。        | O1         |
| O4  | Settings Profile 可往返启用状态和远程目的地，导入 UI 直接保存。                                  | Verified | 2026-12-10 合成文件往返、运行时配置探针和 UI 调用链，F02。          | O1         |
| O5  | 紧凑设置搜索对 `telemetry` 和 `遥测` 均无结果。                                                  | Verified | 2026-12-10 用全部目录项和真实英中文案运行匹配器，F04。              | C1         |
| O6  | 本地事件在没有后续写入时可超期导出。                                                             | Verified | 2026-12-10 隔离 Dexie 时钟探针，F03。                               | O1         |
| O7  | 同一采样键在不同事件名下可有不同决定，已登记事件在运行时能携带额外标量。                         | Verified | 2026-12-10 固定 salt 的实际分发器探针和额外属性探针，F11、F12。     | O1         |
| O8  | 复查在真实操作和合成环境中确认撤回后继续投递、Profile 入口恢复权限、旧草稿回写及跨窗口旧目的地。 | Verified | 2026-12-10 两路独立源码审查与 V7、V8 隔离探针。                     | O1,O3,O4   |
| O9  | 搜索近期历史没有账号隔离，测试面板及启动衡量存在反例。                                           | Verified | 2026-12-10 V8、V9 隔离探针，A05、A07、A08。                         | O1,O2      |
| O10 | 在本机关闭目的地后、保存目的地失败，重新初始化会恢复旧的目的地。                                 | Verified | 2026-12-10 TLC 最短路径与实际 Logs、存储及 PostHog 出口回放，SC01。 | O1,O8      |
| Q1  | 发布构建配置、真实接收率、三壳用户行为频次，以及线上面板是否已有运营约定。                       | Open     | 本轮只访问当前工作区和公开资料。                                    | O1         |

## 用户视角

**F01 · P1 · 重置 Data 时，撤回受遥测投递影响。** Data 分区确认后，实际按钮会先等待 `telemetry.preference.changed` 投递再关闭运行时。用挂起的导出器确认等待期间遥测依旧开启、重置未调用、确认按钮禁用。释放投递才继续。历史 UI12 的 Logs 保存路径已局部修复，当前 Logs 回归通过。关闭应即时阻止新采集并丢弃待发批次，同时独立报告持久化状态。 [Data 重置](../../components/settings/common/section-reset-button.tsx#L49) · [Logs 保存](../../hooks/logging/use-log-settings-draft.ts#L570)

**F02 · P1 · 导入普通 Settings Profile 可以改变遥测同意。** 文件往返探针保留 `telemetryEnabled`、`behaviorTelemetry.enabled` 和 `destinations.remote`。UI 验证文件后立即保存，设置水合器再应用该策略。若目标端已有适用的远程导出器，新事件可从此具备发送条件。实际生产投递未测。将同意从普通配置文件的自动应用中移出，并验证旧文件、手改文件、已配置远程目的地和两种初始开关状态。这里也有独立的产品功能缺口，导入前缺少应用范围与改动预览。 [导入器](../../lib/settings/profile-transfer.ts#L287) · [导入 UI](../../components/settings/actions/settings-actions-menu.tsx#L84) · [策略水合](../../components/providers/settings-hydrator.tsx#L90)

**F03 · P1 · 本地保留天数依赖后续采集。** 本地存储只在追加事件时按天清理。设置为 1 天后推进合成时钟 2 天且不再追加，导出依旧包含原事件。用户关闭遥测、关闭本地写入或长期空闲时都可能缺下一次清理触发。手动清理已存在。应在读取和导出边界阻止过期数据，并给实际清理安排可验证的触发。 [存储与导出](../../lib/db/behavior-events.ts#L12) · [设置文案与导出](../../components/settings/logs/panels/telemetry-panel.tsx#L269)

**F04 · P2 · 紧凑布局的遥测入口难找，简版开关文案与运行规则有差异。** `/me` 首页只搜条目名称和关键词，英中文案探针中两个遥测词都无结果，日志可搜到。详细控制实际位于 `/me/logs`，快捷开关位于偏好与安全和维护。移动端文案说“发送匿名诊断数据”，默认只写本地，行为事件与工程诊断各有控制。PostHog 隐私说明还称产品事件与 AI trace 共用安装标识，当前 renderer 代码为二者使用不同标识。搜索直达、用途、当前有效目的地和标识说明应对应实际设置。 [移动目录](../../components/mobile/me/me-entries.ts#L842) · [移动文案](../../i18n/messages/zh-CN/mobile/settingsPanel.json#L19) · [隐私说明](../../i18n/messages/zh-CN/logging.json#L745) · [产品安装标识](../../lib/logging/observability-runtime.ts#L66)

**F05 · P2 · 可核对性停在导出文件和汇总测试状态。** 已有本地 JSON/CSV 导出、清空和 Logs 传输健康。遥测面板缺少逐事件预览和逐目的地测试结论。`trackEventDelivery` 返回被跳过原因及成功、失败目的地，但面板把分类关闭、未保存、接收端拒绝等压成 `blocked`。代码要求每个已启用 PostHog 项目接受，成功文案写“至少一个”。建议直接呈现已保存策略、事件类别、字段与目的地，复用接收结果并区分部分成功、超时和未授权。 [面板](../../components/settings/logs/panels/telemetry-panel.tsx#L420) · [分发结果](../../lib/telemetry/events/track-event.ts#L297) · [传输健康](../../components/settings/logs/panels/overview-panel.tsx#L171)

## 产品视角

| Finding                 | 当前证据和影响                                                                                                                                                                                                                                                                                                                                                                                 | 首批验收信号                                                                                                                          |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| F06 · P2 · 到达         | desktop 变更 `?section=`，屏幕事件仅监听 pathname。紧凑多有独立 pathname，但两端没有共同 section ID、入口来源或分区真正可用的信号。路由投影探针已确认。 [宽屏路由](../../components/settings/settings-shell.tsx#L427) · [屏幕事件](../../components/providers/initializers/telemetry-session-initializer.tsx#L48)                                                                              | Browser、Tauri、Capacitor 同概念设置使用同一规范 ID。区分侧栏、搜索、快捷入口、深链及无法到达，分区处于可交互状态后才记成功。         |
| F07 · P2 · 查找         | 全局搜索已记录打开和结果种类，结果在动作执行前记为 activated。侧栏过滤和 `/me` 内搜索未进入同一口径，控件焦点未命中会在重试结束后清掉参数。产品无法估计零结果、搜索退出、跳转后定位失败。 [全局搜索选择](../../hooks/global-search/use-global-search-actions.ts#L511) · [移动搜索](../../app/%28app%29/me/page.tsx#L116) · [定位](../../hooks/settings/use-setting-focus.ts#L42)               | 第一次稳定结果、零结果、选择、最终定位和耗时。搜索输入留在本机，结果数用分桶，控件 ID 使用允许名单。                                  |
| F08 · P2 · 配置生效     | 设置仓库入口能知道本地保存是否完成，尚无经查证的通用设置任务终态。两处快捷遥测开关先应用本地偏好，再触发异步保存且未处理其失败。与 Logs 的保存失败处理不同，单看偏好事件会高估落盘成功。 [设置持久化](../../stores/settings/settings-store.ts#L1058) · [移动开关](../../app/%28app%29/me/preferences/page.tsx#L215) · [维护开关](../../components/settings/data/tabs/maintenance-tab.tsx#L698) | 用任务定义有效状态，分别报告本地保存、需重启、Host 已应用或同步待确认。失败反馈和重试来自实际失败边界。                               |
| F09 · P2 · 关键配置任务 | 快速添加 Provider 有选预设、测试和保存，测试可跳过，当前代码缺可连接的产品任务终态。Provider 已有本地诊断样本，但诊断不能回答首次设置后是否完成可用连接。 [快速添加](../../components/settings/provider/quick-add-provider-dialog.tsx#L143) · [Provider 本地诊断](../../lib/provider-diagnostics/store.ts#L27)                                                                                 | 首先覆盖添加并验证 Provider。测试是否尝试、授权错误、网络错误、配置阻塞、保存结果分别计算。首次可用可通过受控验证或真实首次调用定义。 |
| F10 · P2 · 变更和恢复   | Settings Profile、已修改项、分区重置已经有用户操作，没有统一的导入结果、跳过项分桶、撤销或恢复任务信号。配置同步和连接诊断的来源与成功语义也需保持独立。 [Profile 操作](../../components/settings/actions/settings-actions-menu.tsx#L72) · [已修改项](../../components/settings/actions/changed-settings-dialog.tsx#L47) · [同步旧审计](2026-11-18-settings-and-sync-gap-audit.md)             | 先覆盖预览、应用成功/失败和恢复结果。后续同步分别观察启用、排队、确认与冲突恢复，保留本地和跨端状态。                                 |
| F11 · P2 · 统计口径     | 现有采样每个事件重新抽样，传同一 key 时仍加事件名前缀。探针发现同一 key 的两个事件一个保留一个丢弃。分流还受同意、类别、目的地和可用性影响。PostHog 使用安装粒度标识。 [采样](../../lib/telemetry/events/track-event.ts#L304) · [标识](../../lib/logging/observability-runtime.ts#L66)                                                                                                         | 选择按任务一致采样，或在授权有效时发单一终态摘要。报表写明观察样本和分母，区分 shell、版本、合法性和投递覆盖。                        |
| F12 · P2 · 事件契约     | 已有 TypeScript 事件目录和 PII gate。运行时只做通用标量、字段名与长度检查。用现有事件名传额外合成字段实际仍进入本地 sink。当前缺少设置任务逐事件字段允许名单的证明。 [标量检查](../../lib/telemetry/events/track-event.ts#L237) · [分发门控](../../lib/telemetry/events/track-event.ts#L304)                                                                                                   | 针对新增设置 events，登记目的、负责人、允许字段、触发时机、分母和删除策略。自动验证禁用、失败、重复、未知属性及敏感自由文本。         |

建议首批用三个漏斗回答明确问题。发现效率用「有稳定结果的搜索尝试 → 可见控件」，基础指标为零结果率、定位成功率和定位耗时 P50/P90。配置用「发起 Provider 配置 → 确认可用」，按可跳过的测试、保存失败、连通性失败和退出细分。安全和恢复用「确认撤回 → 本机阻止新事件、待发送清理、持久化确认」，由本机与隔离接收器验收；已撤回用户的远程行为事件不能作为该指标的分母。实际数值目标从首轮基线和可用性任务试测确定。

## 行业对照

- Google HEART 从目标映射到信号和指标。设置最适合 Task Success，以完成、耗时和错误为主，并用任务试测判断为什么失败。 [Google Research HEART](https://research.google/pubs/measuring-the-user-experience-on-a-large-scale-user-centered-metrics-for-web-applications/)
- VS Code Settings Editor 支持控件搜索、`@modified`、设置直链和单项恢复。Cognia 宽屏已有类似能力，主要差距在紧凑入口和跳转后定位。VS Code 同时提供按事件查看遥测的命令，Settings Sync 也可查看本地和远程备份记录。 [Settings Editor](https://code.visualstudio.com/docs/configure/settings) · [Show Telemetry](https://code.visualstudio.com/docs/configure/telemetry) · [Settings Sync](https://code.visualstudio.com/docs/configure/settings-sync)
- Firefox 明示技术与交互数据用途、提供各平台关闭入口，并清楚说明先前数据的删除承诺。对 Cognia 可借鉴的是入口可找、同意与目的地透明、退出和历史清理边界清楚。具体删除规则取决于 Cognia 的托管、BYO 与本地各自责任。 [Firefox 收集与退出说明](https://support.mozilla.org/en-US/kb/technical-and-interaction-data)
- Amplitude 的 tracking plan 定义字段、来源与治理流程，并用入库验证和有序漏斗检查掉队。Google Analytics 也明确提醒搜索框和表单可能包含 PII。设置域可以沿用现有导出器，优先加有限枚举、分桶、短期操作标识和任务抽样。原始搜索词、设置旧值和新值、密钥、路径、URL、文件名、自由文本和异常正文不进入设置事件。 [Amplitude Tracking Plan](https://amplitude.com/docs/get-started/quickstart-for-data-teams) · [Amplitude Funnel](https://www.amplitude.com/docs/analytics/charts/funnel-analysis/funnel-analysis-build) · [Google Analytics 数据最小化](https://support.google.com/analytics/answer/6366371)

## 对抗性复查

2026-12-10，两位独立 reviewer 分别审查同意与数据生命周期、用户路径与产品事件。主审用 3 组隔离 Jest 探针交叉核对，使用合成配置、注入的接收器和模拟浏览器事件。遵照用户选择跳过跨模型复核。两路独立审查有交集的反例按一项记录。

### 收紧初审结论

- **F01 保留 P1。** 通过真实 OTLP 行为导出器注入挂起的 sender。点击 Data 分区重置确认后，独立发起的屏幕事件仍抵达合成接收器。释放挂起投递后，新事件因关闭而被拒绝。这限定在 Data 分区。全局 Reset All 直接重置持久化设置，Logs 主开关保存对本窗口先应用关闭，两条路径都没有同一个等待。PostHog 有单次请求超时和重试上限，不能把合成的 OTLP 永久挂起外推到所有目的地。 [Data 分区](../../components/settings/common/section-reset-button.tsx#L49) · [Reset All](../../components/settings/actions/settings-actions-menu.tsx#L113) · [Logs 保存](../../hooks/logging/use-log-settings-draft.ts#L574) · [PostHog 请求限时](../../lib/telemetry/posthog-product.ts#L427)
- **F02 保留 P1，增强到 Settings Actions 文件入口。** 用真实导入组件确认启用策略进入 save，合成持久化回调应用同一 patch。预先配置的 OTLP 导出器从拒绝该事件变为发送到合成接收器。默认目的地开关仍关闭，文件不会创建 PostHog 项目或补齐接收端。源码还显示全量备份在包含设置并接受传入值时可恢复该策略。普通账号同步只共享旧 `telemetryEnabled`，不会传输 canonical `behaviorTelemetry`。Headless 仅在原始旧行缺 canonical 字段时采用旧标志，回退仍关闭远程。 [导入 UI](../../components/settings/actions/settings-actions-menu.tsx#L84) · [设置默认值](../../lib/telemetry/events/settings.ts#L34) · [传输默认值](../../lib/logging/bootstrap.ts#L160) · [备份恢复](../../lib/data/apply-package.ts#L820) · [同步字段分类](../../packages/agent-config-types/src/settings-sync.ts#L177) · [Headless 回退](../../lib/headless/runtimes/behavior-telemetry.ts#L179)
- **F03 保留本地留存结论。** 污染样本是超期本地记录。中央定时清理通过表治理目录选择目标，`behaviorEvents` 被登记为写入方处理，中央定时清理不会补上这一分支。主动导出与清除是既有用户操作。此证据不涉及远程留存或自动对外发送。运行中的清理触发与关闭应用期间的留存应分别约定。 [治理目录](../../lib/data-governance/table-catalog.ts#L2227) · [定时清理目标](../../lib/storage/retention.ts#L456) · [事件存储](../../lib/db/behavior-events.ts#L23)
- **F06–F12 保留任务缺口，避免误读已有信号。** 紧凑路由仍可分别识别访问，浏览器 About 安装有 `appinstalled` 成功信号。Provider 诊断和 Sync 表级结果有自己的边界，设置大盘仍缺与配置任务关联的终态。采样问题只影响低于 100% 且要拼接不同事件名的漏斗，同一事件名下的测量更新可以继续复用既有行为。F12 确认逐事件字段允许名单缺口。PostHog 另外过滤内容类字段名，所有行为分发仍过 PII 检查。额外合成字段的证据不能外推成已发生私密数据发送。 [PWA 安装](../../components/providers/initializers/pwa-lifecycle-initializer.tsx#L130) · [采样与 PII](../../lib/telemetry/events/track-event.ts#L297) · [PostHog 属性投影](../../lib/telemetry/posthog-product.ts#L167)

### 新反例

| ID  | 优先级      | 反例与影响                                                                                                                                                                                                                                                                                                                                                                                                                     | 证据                                                                                                                                                                                                                                                                                                                                                                      |
| --- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A01 | P1          | **无关的 Logs 保存可以恢复已撤回的同意。** 先开 Logs 草稿，应用关闭策略，再仅改日志级别并保存。真实 hook 将旧 `enabled: true` 和远端选项写回。页面级入口可使用同一 SettingsShell 里的 Reset All，Logs 草稿仍挂载。该入口为源码连线，探针直接从 canonical 策略切换处注入。                                                                                                                                                      | [草稿初始化](../../hooks/logging/use-log-settings-draft.ts#L374) · [整份策略写回](../../hooks/logging/use-log-settings-draft.ts#L570) · [共享页头](../../app/%28app%29/settings/page.tsx#L7)                                                                                                                                                                              |
| A02 | P1          | **撤回一个 PostHog 目的地后，另一窗口可能继续向旧项目发送新事件。** 用实际 Logger bootstrap、真实 PostHog exporter、模拟浏览器 peer storage event 和 mock fetch。对端关闭 BYO Product Analytics 且主开关保持开，当前窗口即使刷新同一 canonical 策略仍发出 1 次请求。另一个对照显示关闭主开关的 storage event 本身也不会更新已水合的 runtime；收到 canonical 刷新时才丢弃待发并挡住新入队。当前窗口直接操作和跨窗口的时序不同。 | [Logger 只启动一次](../../components/providers/logger-provider.tsx#L19) · [目的地持久化](../../lib/logging/bootstrap.ts#L678) · [主策略异步刷新](../../stores/settings/follow-stored-settings.ts#L57)                                                                                                                                                                     |
| A03 | P1 条件性   | **启用保存尚未完成时，可以用先前配置的远端导出。** 挂起策略保存，合成接收器已收到事件；保存随后失败并回滚，已送达的事件无法撤回。用户点击了保存，本项判断依据是运行时策略先切换、目的地后切换，导致已接收的事件与保存结果可能不一致。若同时选择新目的地，源码顺序还允许在切换前使用旧导出器。                                                                                                                                  | [本地先切换](../../hooks/logging/use-log-settings-draft.ts#L570) · [最后应用传输](../../hooks/logging/use-log-settings-draft.ts#L641)                                                                                                                                                                                                                                     |
| A04 | P2          | **关闭单一分类会挡住新事件，早先排队的同类事件仍能发送。** 使用真实 PostHog 批队列，关闭 App 类别后立即再发一次，得到 `category-disabled`。推进计时器，关闭前的事件仍发送一次。是否要清除在手批次需要明确产品语义。主开关和 OTLP 远端撤回仍有现成清理逻辑。                                                                                                                                                                    | [策略监听](../../lib/telemetry/events/track-event.ts#L105) · [库存批次](../../lib/telemetry/posthog-product.ts#L318)                                                                                                                                                                                                                                                      |
| A05 | P2          | **PostHog 测试能误报失败，也能测到旧目的地。** Managed 与 BYO 指向同一项目，运行时合并为一个 exporter；UI 仍要求两个 ID，合成接收器接受一次，面板显示 blocked。另一探针确认刚保存后再编辑，`changedCount > 0` 可与 `status: saved` 并存。测试按钮仅挡 `dirty`，保存中和这一窗口都缺有效配置对照。该按钮也经通用分发器，其他已授权目的地可能收到测试事件。                                                                      | [面板期待值](../../components/settings/logs/panels/telemetry-panel.tsx#L123) · [重叠项目归并](../../lib/logging/bootstrap.ts#L1238) · [草稿状态](../../hooks/logging/use-log-settings-draft.ts#L427)                                                                                                                                                                      |
| A06 | P2          | **“已选择”有具体的定位失败路径。** 桌面查找器的遥测结果指向 `section=data&focus=telemetry`，实际开关藏在 Maintenance 且缺对应锚点。紧凑两处 palette host 丢弃 `focus`，桌面 host 保留。普通移动首页搜索按钮走 controlled open，打开事件却依赖请求种子。因此，搜索漏斗可能少记一批打开，同时把部分未定位的选择记为激活。                                                                                                        | [遥测条目](../../components/settings/finder/control-registry.ts#L270) · [Maintenance](../../components/settings/data/data-section.tsx#L49) · [移动 Host](../../components/mobile/shell/mobile-global-search-host.tsx#L24) · [普通移动入口](../../components/app-shell-mobile.tsx#L895) · [搜索埋点](../../components/global-search/global-search-dialog-content.tsx#L217) |
| A07 | P1 本地隐私 | **搜索输入留在本机仍有账号边界问题。** 通过真实账号存储生命周期模拟 A → 清理 → B，合成设置搜索词仍可读。全局查找器也会将结果标题和副标题写入同源 `localStorage`，消息搜索副标题可包含片段，空结果页直接渲染。此处为本地账号隔离问题，行为分析事件只携带结果类别。工程日志的结果 ID 是另一条数据通路，生产远程情况待单独验证。                                                                                                  | [历史存储](../../lib/global-search/recents.ts#L86) · [消息片段](../../lib/global-search/providers/messages.ts#L110) · [实际账号清理入口](../../stores/account/account-store.ts#L2365) · [展示](../../components/global-search/global-search-empty-state.tsx#L37)                                                                                                          |
| A08 | P2          | **首发使用的产品分母有缺口。** 无同意时首次启动仍写本地 stamp，随后首次成功收集的 launch 是 `firstLaunch: false`。因此不能直接用该属性估算新安装的设置激活率。路由投影也只对白名单之外的前两段做形状验证，未知但合规的合成路径原样保留；应以设置的稳定 ID 构建覆盖报表。真实坏路径的发行可达性待验。                                                                                                                           | [启动标志顺序](../../lib/telemetry/app-session.ts#L27) · [路径投影](../../lib/telemetry/reportable-route.ts#L23)                                                                                                                                                                                                                                                          |

首批修复的排序更新为 **统一撤回与持久化语义 → 隔离本地搜索历史并完善目的地诊断 → 补设置任务漏斗**。第一批验收需要覆盖单窗口和双窗口，避免只证明当前界面开关已经变化。用于分析的新任务摘要应在授权有效时产生，撤回效果由本机或隔离接收器验证。

## 状态图复查

2026-12-10 使用 `statechart` 和 TLC 2.19 检查 Consent、Operations、Measurement 三个有限模型。分别遍历 39、19、17 个状态，20 条显式规则中 16 条出现最短反例。A05 的误报与旧目标复现为两条规则。3 个模型的死锁检查和 4 条显式对照规则通过。使用原有 Jest 入口逐路径回放。8 个套件、24 个回放和对照通过。

**SC01 · 条件性 P1 · 目的地撤回写盘失败后重新启动会恢复旧出口。** 最短路径为本机关闭 BYO → 传输存储写入失败 → 日志运行时重新初始化 → 新事件发往旧项目。用实际 Logs hook 注入目的地存储键的 `QuotaExceededError`，获得界面保存失败、当前窗口无可用目的地、旧持久化选项仍开。调用实际 `bootstrapLogger` 后，PostHog 导出器向旧地址的模拟接收器发出请求。成功重试保存后再初始化，发送被挡住。当前证据使用合成接收器及同进程重新引导，真实设备重启和发生率是现场验收项。 [保存钩子](../../hooks/logging/use-log-settings-draft.ts#L641) · [运行时先更新](../../lib/logging/bootstrap.ts#L1457) · [Bootstrap 读盘](../../lib/logging/bootstrap.ts#L1358)

模型复核覆盖 F01、F02、F03、F06、F11、F12 及 A01–A08。把「开始撤回、当前窗口应用、保存成功、其他窗口应用、重启后生效」分别记录，能区分 F01、A02 与 SC01 的失败路径。F04、F05、F07、F08、F09、F10 的广义覆盖仍依赖原源码审查。本地留存和分区浏览的复现保持各自条件。分类关闭是否弃置已经授权时排队的旧批次属于待明确的产品语义。模型不代表发布包、生产收包、真实账号切换或多窗口传播时长。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                      |
| ------------ | ------ | ---------------------------------------------------------------- |
| scale        | medium | 设置入口、查找、配置动作、遥测及本地存储分属不同模块。           |
| technical    | medium | 本地故障可隔离复现。统一漏斗要先定任务终态、采样维度和数据契约。 |
| coupling     | high   | 遥测同意与持久化、Profile 导入、Exporter、窗口和 shell 相连。    |
| requirement  | medium | 审计范围明确。生产指标口径和目标还需要首轮基线。                 |
| verification | high   | 本地运行时与产品代码可证实。发布构建与真实接收需现场验证。       |
| risk         | high   | 导入开启、撤回等待、过期留存涉及用户数据控制。                   |

## Risks

| ID  | Risk (impact)                                          | Severity | Source                            | Claim                                        | Refuted by                                                       |
| --- | ------------------------------------------------------ | -------- | --------------------------------- | -------------------------------------------- | ---------------------------------------------------------------- |
| R1  | 撤回与文件转移改变采集权限。                           | high     | 历史 UI12、当前重置及 Profile。   | F01、F02 影响权限边界。                      | 挂起投递时重置仍立即生效，已启用 Profile 在目标端等待独立确认。  |
| R2  | 留存和去向对用户不可核对。                             | high     | 事件库、隐私文案及面板。          | 本地可超期导出，测试状态不能指出目的地根因。 | 无新增事件仍及时清理，面板显示正在使用的策略与逐目的地结果。     |
| R3  | 任务信号与报表丢失关键信息。                           | medium   | 路由、目录、采样及 Google HEART。 | 设置访问、搜索、完成之间缺一致归因。         | 三壳隔离流产出相同语义并通过已知样本漏斗回放。                   |
| R4  | 推测被误用为生产现状。                                 | medium   | 当前检查范围及导出门控。          | 发布环境与生产分布仍未知。                   | 查看授权环境分目的地实收及发布版本覆盖。                         |
| R5  | 并发修改或过期草稿使明确撤回失效。                     | high     | 独立路径审查与实际 exporter。     | A01、A02、A03 可改变正在使用的权限或目的地。 | 两窗口撤回时旧目的地被释放，旧草稿无权恢复，保存失败收不到事件。 |
| R6  | 共用设备的搜索内容可能跨账号显示。                     | high     | 独立产品审查和账号生命周期探针。  | A07 的近期项由同源存储跨账号重用。           | A 记录后切到 B，B 读不到 A 的查询、标题和片段。                  |
| R7  | 运行态撤回与持久化脱节，日志重新加载后恢复旧远程项目。 | high     | TLC Consent 与真实故障注入。      | SC01 依赖传输配置写盘失败且主开关仍开。      | 故障后重复初始化，新事件仍被挡住，修复后成功保存时保持同样结论。 |

## Verification obligations

| ID  | Risk              | Method                                                                  | Independence | Evidence                                                                                                                                                                 | Coverage                                                                       | Status  |
| --- | ----------------- | ----------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ | ------- |
| V1  | R1                | 挂起导出器并点击实际 Data 重置，再解除挂起。                            | tool         | 临时 Jest 探针通过。等待时 runtime 为 enabled、reset 0 次，释放后 disabled、reset 1 次。Logs 保存回归通过。                                                              | React 组件与真实分发器。使用本地无网络导出器。                                 | passed  |
| V2  | R1                | 在默认关闭的运行时往返启用远程的合成 Profile，核对 UI 保存和水合路径。  | tool         | 临时 Jest 探针通过。导入 patch 和应用后 runtime 均为 enabled 与 remote。                                                                                                 | 真实序列化、解析、运行时配置。端到端入口由源码复核，无远程请求。               | passed  |
| V3  | R2                | 模拟本地保留 1 天，经过 2 天无新写入后导出。再核对 UI 语义。            | tool         | 临时 Dexie 测试仍导出 1 条超期事件。面板与文案差异见 F04、F05。                                                                                                          | macOS 上隔离数据库，合成事件和时钟。                                           | passed  |
| V4  | R3                | 核对路径、搜索和关键任务，注入不同事件名采样与额外属性。                | tool         | 临时探针确认路由折叠、双语零匹配、跨事件采样分裂、额外字段通过，共 4 项。                                                                                                | 组件源码、真实目录和分发器。探针覆盖选定路径。                                 | passed  |
| V5  | R3                | 跑现有设置与遥测测试，检查影响范围和历史修复。                          | tool         | 运行 `pnpm test --runInBand --runTestsByPath` 选中 13 个套件。12 套通过，216/217 通过。移动偏好生物识别断言期待 `accountId`，当前给 `localAccountId`。该用例与遥测无关。 | 现有 Jest 覆盖，本轮未改动运行代码和测试。                                     | failed  |
| V6  | R1,R2,R3,R4       | 发布配置核对、三壳收包和用户任务试测。                                  | real-env     | 当前证据为本地合成数据与源码。                                                                                                                                           | 未读取线上看板、真实项目或实际用户使用数据。                                   | planned |
| V7  | R1,R5             | 用真实重置、Settings Actions 文件、Logs 草稿 hook 及合成接收器重放。    | tool         | 4 项确认。重置等待时额外屏幕事件送达，导入 patch 可打开既有 OTLP，旧草稿重启政策，挂起后失败的保存仍曾送达。                                                             | 真实路径组件和分发器。Profile 持久化及远端接收注入，未上生产。                 | passed  |
| V8  | R2,R5             | 注入 peer storage event、切分类并推进批处理、归并同项目，检查 UI 状态。 | tool         | 5 项确认。主开关等待 canonical 生效，BYO 仍发、旧分类批次仍发、同项目被误报、改动可与 saved 并存。                                                                       | 模拟 peer 和事件时钟，真实 bootstrap 与 PostHog 序列化。没有运行双窗口发行包。 | passed  |
| V9  | R3,R6             | 测账号清理前后、本机开关切换的启动记录、投影未知路径。                  | tool         | 3 项确认。A → clear → B 后同源搜索词保留，关态首次启动的标志被消耗，符合形式的未知路径保留。                                                                             | 使用真实账号存储生命周期函数，未执行两账号登录 UI。                            | passed  |
| V10 | R1,R2,R3,R5,R6    | 重跑隔离复查涉及的现有设置、权限、出口、历史和保留相关套件。            | tool         | `pnpm test --runInBand --runTestsByPath`，11 个套件和 189 个测试全部通过。                                                                                               | 独立于 12 个临时探针。本轮未重新运行 V5 的移动生物识别用例。                   | passed  |
| V11 | R5,R6             | 运行双窗口、切账号和发行包实际入口验证。                                | real-env     | 当前只有合成账号生命周期与 peer storage 事件。                                                                                                                           | 等待用隔离账号和接收器执行。                                                   | planned |
| V12 | R1,R2,R3,R5,R6,R7 | TLC 检查三个状态模型，逐路径通过实际组件及合成接收器回放。              | tool         | 75 个有限模型状态，16 条最短反例，8 个 Jest 套件和 24 个回放或对照通过。SC01 回放了同进程日志重新初始化。                                                                | 合成时钟、故障和接收端。现有的账号与跨端发布验证仍需进行。                     | passed  |

## Decisions

| ID  | Date       | Decision                                                                                                       | Action   | Based on                | Reversal trigger                                                                 |
| --- | ---------- | -------------------------------------------------------------------------------------------------------------- | -------- | ----------------------- | -------------------------------------------------------------------------------- |
| D1  | 2026-12-10 | 完成诊断并交付优先级。建议先闭合同意与留存，再覆盖查找与 Provider 首次配置。                                   | diagnose | G1,O1,O2,O3,O4,O5,O6,O7 | 发布验证证明走不同入口，或发现可复用且可测的设置任务契约。                       |
| D2  | 2026-12-10 | 保留三个初审高优先级，新增并发撤回、保存中外送和本地账号隔离问题。后续实现先核对权限生效与真实接收再扩展漏斗。 | diagnose | O1,O3,O4,O6,O8,O9       | 真实目标架构显示额外的撤回传播或账号隔离，或者现场验证发现更高优先级的实收风险。 |
| D3  | 2026-12-10 | 将 SC01 加入优先修复项，验收明确区分本机关闭、保存结果和重启后的实际权限。                                     | diagnose | O1,O8,O10               | 发行构建采用不同持久化或重启策略，且故障回放证明旧目的地不可再次启用。           |

## Residual risks

| ID  | Residual                                                                         | From  | Why still open                                                           | Next action                                                                | Status |
| --- | -------------------------------------------------------------------------------- | ----- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------- | ------ |
| X1  | 三壳实收、配对 Host、线上覆盖与实际用户影响未知。                                | V6,Q1 | 源码和合成用例可以确认路径缺口，真实发送取决于构建、同意、队列与目的地。 | 用隔离接收器实测三壳及已配置远程目的地，再从已授权数据建立基线。           | open   |
| X2  | 移动偏好生物识别套件保留一条失败。                                               | V5    | 现有断言与实际字段名不一致，属于独立的生物识别路径。                     | 在生物识别任务中核对注册契约和断言。                                       | open   |
| X3  | 实际双窗口撤回传播时间、原生上 sender 行为、账号切换后的界面和用户影响范围未知。 | V11   | 当前证据为模拟浏览器 peer、合成账号清理及模拟接收。                      | 用双窗口和隔离账号验证，先用 mock 或回环目的地观察撤回后的新事件及旧队列。 | open   |

## Outcome

| ID  | Signal                                                     | How / when measured             | Result                                                                 | Status  |
| --- | ---------------------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------- | ------- |
| M1  | 设置用户路径和产品决策的覆盖缺口有可追溯证据和行业对照。   | 2026-12-10 当前工作区。         | F01–F12，7 个临时探针通过，另有现有套件结果与公开原始来源。            | met     |
| M3  | 用独立审查和故障注入检验初审，并给出可归因的新反例。       | 2026-12-10 对抗性复查。         | 两路只读 reviewer、12 个通过的隔离探针和 189 个现有通过测试，A01–A08。 | met     |
| M4  | 使用可执行状态模型复查逻辑并逐条回放反例。                 | 2026-12-10 状态图与 Jest 复查。 | 16 条最短反例，24 个回放和对照通过。                                   | met     |
| M2  | 用户能立即撤回、排查和核对收集，产品可以区分关键任务卡点。 | 后续修复和隔离三壳验收。        | 待修复和建立基线。                                                     | pending |
