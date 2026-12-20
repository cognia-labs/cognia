# Cognia 网络信息获取与系统信息获取全景审计与优化计划

| 项目     | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态     | 已实施，2026-12-18（Phase 0–3 全部落地并通过测试与门禁）                                                                                                                                                                                                                                                                                                                                                                                                    |
| 适用端   | Tauri 桌面端 · Web 静态导出 · Capacitor 移动端 · Node/Headless 主机 · Sidecar Agent                                                                                                                                                                                                                                                                                                                                                                         |
| 覆盖范围 | 网络信息获取（代理发现/连通性测试/公网与局域网 IP/实时网速与延迟/在线与计费态）与系统信息获取（OS/硬件/存储/GPU/电源/构建/权限/诊断导出/Agent 工具）共 **10 大界面**与 **8 条采集链路**                                                                                                                                                                                                                                                                     |
| 关联 ADR | [ADR-0035 Rust 性能面板](../content/docs/en/adr/0035-rust-performance-dashboard.md) · [ADR-0056 移动端设置对齐](../content/docs/en/adr/0056-mobile-settings-parity.md) · [ADR-0067 src-tauri 拆包](../content/docs/en/adr/0067-src-tauri-crate-decomposition-and-build-speed.md) · [ADR-0196 Rust 分层架构](../content/docs/en/adr/0196-rust-layered-crate-architecture.md) · [ADR-0250 模块清单](../content/docs/en/adr/0250-modular-host-architecture.md) |
| 关联计划 | [网络出口与代理通道计划](2026-11-14-network-egress-and-proxylane-plan.md)                                                                                                                                                                                                                                                                                                                                                                                   |
| 交互原型 | [同屏前后对照入口](net-sys-info-prototype/index.html) · [现状全量复刻原型](net-sys-info-prototype/cognia-net-sys-current-replica.html) · [优化后交互原型](net-sys-info-prototype/cognia-net-sys-redesign-prototype.html)                                                                                                                                                                                                                                    |
| 评审文档 | 全景诊断、前后对比与交互原型评审稿（未随仓库发布，以本文与本地交互原型为准）                                                                                                                                                                                                                                                                                                                                                                                |

> **核心目标：建立一套跨壳统一、隐私安全、低延迟自愈的「网络信息」与「系统信息」采集底座，消除 8 套并行模型与 7 处割裂卡片之间的口径漂移，并一次性关闭 24 项已验证缺口（N1–N12、S1–S12）。**
>
> - **先止血（P0）**：修复默认连通性测试必红（N1）、关于页 Web/移动端系统卡坍缩成「区域设置：不可用」（S1）、桌面调试复制丢失版本号（S2）、性能面板误屏蔽 Node 主机系统页（S3）、IP 页首屏白屏 15s 无骨架（N4）与手机 `/me/network` 被未配对拦截（N7）。
> - **再统一（P1）**：沉淀 `NetworkSnapshotV1` 与 `SystemProfileV1` 两套跨端契约；补齐 OS 系统代理与 TUN 识别、多源 IP 兜底与直连/代理双路对比、磁盘/GPU/电池/Swap/Uptime 硬件采集，以及统一脱敏诊断导出器。
> - **后赋能（P2）**：打通桌面/Web/移动端全壳网络指示与设备信息体验，升级 Agent `system_info` 并新增脱敏 `network_info` 只读工具，补全支持报告与 E2E 门禁。

---

## 1. 现状全景：10 大界面与 8 条割裂链路

当前 Cognia 已经具备相当丰富的网络与系统信息能力，但这些能力是在不同阶段按页面就地拼装出来的，缺少统一事实源与跨壳降级策略。

```mermaid
flowchart LR
  subgraph NET_SRC["网络采集源（割裂）"]
    N_IP["ipinfo.io 单源直连<br/>lib/network/ip-info.ts"]
    N_DET["4款客户端+7端口探测<br/>cognia-net/proxy_config/detect.rs"]
    N_METER["物理网卡计数+HEAD探测<br/>cognia-net/net_meter.rs"]
    N_CAP["Capacitor Network<br/>lib/capacitor/network.ts"]
    N_RAW["20+ 处裸 navigator.onLine"]
    N_LAN["WebRTC ICE / local-ip-address"]
  end

  subgraph SYS_SRC["系统采集源（8套模型）"]
    S_RUST["Rust sysinfo::System<br/>crash/system_info.rs"]
    S_NODE["Node node:os + os-release<br/>lib/perf/node-system-details.ts"]
    S_POS["Tauri plugin-os<br/>lib/tauri/os.ts"]
    S_CAP["Capacitor Device<br/>lib/capacitor/device.ts"]
    S_META["app-facts + local-runtime"]
    S_SIDE["Sidecar system_info 工具"]
  end

  subgraph UI["10 大前端与 Agent 消费面"]
    U1["设置 → 网络代理 (4 Tab)"]
    U2["状态栏 → 网络速率/延迟"]
    U3["移动端 /me/network"]
    U4["服务商引导 Banner"]
    U5["设置 → 关于 (系统诊断卡)"]
    U6["设置 → 桌面偏好 (系统卡)"]
    U7["移动端 /me/device-info"]
    U8["性能面板 → 资源 → 系统"]
    U9["设备管理 → Host 系统"]
    U10["错误页诊断卡 / 支持报告 / Agent"]
  end

  N_IP --> U1 & U4
  N_DET --> U1
  N_METER --> U2
  N_CAP --> U3 & U10
  N_RAW -.->|口径不一| U7 & U10
  S_RUST --> U8 & U9
  S_NODE --> U9
  S_NODE -.->|被 rustHost 误拦| U8
  S_POS --> U5 & U6
  S_CAP --> U7
  S_META --> U5 & U10
  S_SIDE --> U10
```

### 1.1 现有 10 大界面资产清单

| #   | 归属 | 路由 / 挂载位置                                  | 主源码文件                                                                                         | 当前依赖的数据源                                       | 核心问题 ID                 |
| --- | ---- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | --------------------------- |
| 1   | 网络 | `/settings?section=network`（通用/检测/测试/IP） | `components/settings/network/network-section.tsx` + `tabs/*.tsx`                                   | `proxy_*` Tauri IPC + `fetchIpInfo`                    | N1, N2, N3, N4, N5, N6, N10 |
| 2   | 网络 | 桌面底部状态栏网络段 + Popover                   | `components/desktop/status-bar-network.tsx` + `hooks/use-network-meter.ts`                         | `network_interface_counters` + `network_latency_probe` | N6, N8, N11                 |
| 3   | 网络 | 移动端 `/me/network`                             | `app/(app)/me/network/page.tsx` + `rendezvous-card.tsx`                                            | `lib/capacitor/network.ts` + `settingsStore`           | N7, N9                      |
| 4   | 网络 | 服务商引导与状态栏连接中心                       | `components/settings/provider/provider-onboarding-banner.tsx`、`status-bar-connectivity.tsx`       | `fetchIpInfo` + `useNetworkStatus`                     | N3, N9                      |
| 5   | 系统 | `/settings?section=about` & `/me/about`          | `components/settings/about/system-diagnostics-card.tsx`、`version-build-card.tsx`                  | `getOsInfo()` (`plugin-os`) + `app-metadata.ts`        | S1, S4, S5, S9              |
| 6   | 系统 | `/settings?section=desktop`（系统区块）          | `components/settings/desktop-section.tsx`                                                          | `getOsInfo()` + `appDataDir()`                         | S2, S4, S9                  |
| 7   | 系统 | 移动端 `/me/device-info`                         | `components/mobile/me/device-info-card.tsx`                                                        | `@capacitor/device` + `navigator` + `biometric/notif`  | S4, S10                     |
| 8   | 系统 | `/performance?tab=resources&resource=system`     | `components/performance/perf-system-tab.tsx`、`performance-dashboard.tsx`                          | `perf_system_details`（Rust `sysinfo`）                | S3, S7, S8                  |
| 9   | 系统 | `/devices` → Host 详情 → 系统                    | `components/devices/host-system/host-system-section.tsx`                                           | `perf_system_details`（Rust / Node Host）              | S7, S8                      |
| 10  | 系统 | 全局错误页 / 支持报告 / Agent 工具               | `error-diagnostics-card.tsx`、`lib/support-report/sections.ts`、`sidecar/.../environment/index.ts` | `local-runtime.ts` + `app-facts.ts` + Node `os`        | N12, S4, S6, S9, S11, S12   |

---

## 2. 已验证缺口清单（共 24 项：N1–N12 / S1–S12）

> 以下每条均已逐行核对源码，不存在臆断。

### 2.1 网络信息获取缺口（N1–N12）

| ID      | 级别        | 问题标题                                                         | 源码证据                                                                                                                                                                                                    | Before（现状）                                                                                                                                                                                                | After（优化目标）                                                                                                                                                                                                                        |
| ------- | ----------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **N1**  | **P0 Bug**  | 连通性测试默认 URL 必红                                          | `test-tab.tsx:23` 默认 `https://api.anthropic.com/v1/messages`；`proxy_config/commands.rs:212,217` 仅将 `2xx/3xx` 判 `ok`                                                                                   | 无鉴权 GET 返回 405/401，即便代理 100% 正常也报红「失败」                                                                                                                                                     | 区分**网络可达（任意 HTTP 响应）**与**业务成功（2xx/3xx）**，预置常用目标（Anthropic / OpenAI / GitHub / Cloudflare）并支持一键批量测速                                                                                                  |
| **N2**  | **P0 缺口** | 代理自动检测不读 OS 系统代理，且桌面端启动即清空环境变量         | `cognia-net/src/proxy_config/{detect.rs,clients.rs}` 仅含 4 客户端 + 7 端口；`src-tauri/src/lib.rs:325` 启动即清空 `HTTP(S)_PROXY`（而 `mod.rs:673-766` 的 `from_environment` 仅用于 `cognia-server`/沙箱） | 桌面端零读取 macOS `scutil`/SystemConfiguration、Windows 注册表、Linux `gsettings`、PAC；启动前未快照继承的 `HTTP(S)_PROXY`；漏检 Surge / Sing-box / ClashX Pro / Shadowrocket / Proxyman / Charles / Hiddify | 新增 `sysproxy` 读取器 + 启动早期快照继承环境变量（复用 `ProxyConfig::from_environment`）+ 扩展客户端表至 10+ 主流代理软件，区分「系统代理」「环境变量」「客户端配置」「进程」「端口」5 层证据来源                                       |
| **N3**  | **P0 缺口** | 公网 IP 查询单点强耦合 `ipinfo.io`、无兜底无缓存                 | `lib/network/ip-info.ts:22` 硬编码单一无 Key URL；`provider-onboarding-banner.tsx:84` 重复直调（仅失败时回退时区）                                                                                          | 共享 VPN/代理出口高频触发 429 或国内超时直接失败；每次切 Tab 与打开服务商页都重复打外网                                                                                                                       | 构建**多源自适应 IP 提供链**（`ipinfo.io` → `cloudflare /cdn-cgi/trace` → `ip.sb` → `ipapi.co` / 国内可选回退），加 **60s TTL 内存缓存 + in-flight 请求去重 + 代理 revision 变更自动失效**                                               |
| **N4**  | **P1 Bug**  | IP Tab 首屏无加载态，慢网白屏 15s                                | `tabs/ip-info-tab.tsx:33-34,52-60` `useEffect` 未设置 `loading=true`                                                                                                                                        | 初次进入 IP Tab 卡片区域完全空白，直到超时 15s 才报错                                                                                                                                                         | 使用统一状态机（`idle / loading / ready / degraded / error`），首屏立即展示骨架屏与「正在通过代理/直连查询…」提示，并支持随时取消                                                                                                        |
| **N5**  | **P1 缺口** | 缺少直连 vs 代理对比、双栈、LAN IP 与 DNS                        | `tabs/ip-info-tab.tsx:120-135` 仅单路渲染 `ipinfo.io` 字段                                                                                                                                                  | 无法确认代理是否真生效（出口是否变化）；看不到 IPv4/IPv6、局域网 IP、DNS 服务器、默认网关；无一键复制                                                                                                         | IP Tab 升级为**网络信息总览**：顶部「直连 vs 代理出口」双卡对照 + IPv4/IPv6 双栈标签 + 本机网卡/LAN IP/DNS/网关区块 + 一键复制（默认可脱敏）                                                                                             |
| **N6**  | **P1 缺口** | TUN / VPN 透明代理完全不可见                                     | `net_meter.rs:63-85` 静默跳过 `utun/tun/wg/tailscale`；`detect.rs:469-509` 无接口感知                                                                                                                       | 开启 Clash TUN / WireGuard / Tailscale 后，自动检测提示「未找到代理」，用户误以为代理未生效                                                                                                                   | `cognia-net` 在保持物理网卡流量不双计的前提下，单独返回 `virtualTunnels[]`（活跃 TUN/VPN 列表）；检测页与状态栏明确显示「检测到 TUN/VPN 透明路由（如 `utun4` / Tailscale）」                                                             |
| **N7**  | **P1 缺口** | 移动端 `/me/network` 被 `<PairedOnly>` 封死且能力单薄            | `app/(app)/me/network/page.tsx:107` 整页包在 `<PairedOnly>` 内                                                                                                                                              | 未配对或配对失败急需查网的用户打不开网络页；仅显示在线/类型与静态 STUN/TURN 计数                                                                                                                              | 解除 `<PairedOnly>` 对本机网络状态与诊断的封锁（仅主机镜像配置标「需配对」）；新增公网/LAN IP、中继与主机实时 RTT 探测、计费/省流量标识与一键导出网络诊断                                                                                |
| **N8**  | **P1 缺口** | 状态栏网速/延迟桌面独占，缺少 DNS/TCP/TLS 分段耗时               | `status-bar-network.tsx:49-52` 仅 Tauri 渲染；`net_meter.rs:193,362` 仅合并 `connectMs`                                                                                                                     | Web 与移动端无实时网速/RTT 指示（仅有 `StatusBarConnectivity` 连接态）；桌面端只知「建连慢」，不知卡在 DNS、TCP 还是 TLS 握手                                                                                 | 桌面端基于原生 socket/timing 拆出 `dnsMs / tcpMs / tlsMs / ttfbMs` 分段条；Web/移动端提供轻量 `NetworkQualityChip`（在线态 + 有效链路类型 + 活跃 Host/中继 RTT）                                                                         |
| **N9**  | **P1 缺口** | 27 处非测试源码散落裸 `navigator.onLine`，存在假在线盲区         | `shared-session-panel.tsx`, `use-account-sync-poller.ts`, `device-info-card.tsx` 等 27 个非测试文件                                                                                                         | 局域网断外网、代理失效、休眠唤醒时 `navigator.onLine` 仍返回 `true`，导致静默超时卡死                                                                                                                         | 收口到单一 `useNetworkSnapshot()` / `networkStateStore`，结合事件订阅 + 轻量级可达性确认（`online-verified / online-degraded / offline` 三态），并复用 `lib/appearance/daily-wallpaper/network-cost.ts` 的 `isLikelyMeteredConnection()` |
| **N10** | **P2 Bug**  | Quick Clash 挂载快速探测硬编码 9090，漏检 Clash Verge Rev (9097) | `detect.rs:259-264` `identify_clash()` 硬编码 `127.0.0.1:9090` 且忽略 401；`zh-CN/settings/network.json:37` 文案写死 `9090`（注：完整 `probe_all` 已支持 9097）                                             | 挂载时的快速识别横幅对 Clash Verge Rev（默认 9097 + secret）完全静默                                                                                                                                          | `identify_clash()` 复用 `probe_all` 的控制器集合（9090 / 9097 / 配置端口），文案参数化端口并支持展示「需密钥但已运行」                                                                                                                   |
| **N11** | **P2 缺口** | 网卡计数器缺失元信息（IP / MAC / 速率 / 类型 / 上下线）          | `net_meter.rs:36-43` `InterfaceCounters` 只有 `name/rxBytes/txBytes`                                                                                                                                        | 状态栏只打印 `en0, en1` 代号，普通用户看不懂哪个是 Wi-Fi/有线、分配了什么 IP                                                                                                                                  | 扩展 `NetworkInterfaceDetail`（`name`, `displayName`, `kind: wifi\|ethernet\|cellular\|vpn\|loopback`, `up`, `ipv4[]`, `ipv6[]`, `mac`, `rxBps`, `txBps`, `rxTotal`, `txTotal`）                                                         |
| **N12** | **P2 缺口** | Agent 无 `network_info` 工具，支持报告缺网络诊断段               | `sidecar/.../environment/index.ts:242` 无网络工具；`support-report/sections.ts:177-187` 无网络段                                                                                                            | Agent 排障时被迫执行平台各异的 `bash ifconfig/curl`；支持报告看不出代理/DNS/连通性问题                                                                                                                        | 新增低风险只读 `network_info` 工具（默认脱敏出口 IP/代理凭据）并在 `support-report/sections.ts` 注册 `network` 诊断段                                                                                                                    |

### 2.2 系统信息获取缺口（S1–S12）

| ID      | 级别        | 问题标题                                                                             | 源码证据                                                                                                                                                                                                    | Before（现状）                                                                                                                                                  | After（优化目标）                                                                                                                                                                                                                                             |
| ------- | ----------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **S1**  | **P0 Bug**  | 「关于 → 系统」的 OS 区块在 Web / 移动端坍缩成单行「区域设置：不可用」               | `system-diagnostics-card.tsx:143-160` 仅读 Tauri `getOsInfo()`                                                                                                                                              | 浏览器与手机打开「关于」，系统卡的 OS 区块只剩一行「区域设置：不可用」（下方仅余崩溃日志不可用与复制按钮）                                                      | 接入统一 `useSystemProfile()`：Desktop 走 Rust `SystemProfile`，Mobile 融合 `@capacitor/device` + `navigator`，Web 融合 `detectOsFamily()` + `parseEngine()` + 屏幕/核心/内存/语言/时区，三端均完整有值                                                       |
| **S2**  | **P0 Bug**  | 「桌面偏好 → 系统」重复造轮子且复制调试信息丢失版本号                                | `desktop-section.tsx:213` `` `App: Cognia ${typeof window !== "undefined" ? "" : ""}` ``                                                                                                                    | 复制结果是 `App: Cognia `（空版本！），并与「关于」卡片重复维护两套字段与复制逻辑                                                                               | 删除重复采集逻辑，复用统一 `<SystemSummaryCompact />` 与 `formatUnifiedDiagnostics()`；「桌面偏好」聚焦桌面专属能力（数据目录/通知测试/Rust IPC Ping），详情直链「关于」或「性能 → 系统」                                                                     |
| **S3**  | **P0 Bug**  | 性能面板「资源 → 系统」错误拦截 Node / Headless 主机，且默认调用仅限 Tauri           | `performance-dashboard.tsx:158,384` 以 `rustHost` 门控；`perf-system-tab.tsx:55` 默认调 `perfSystemDetails()`（`commands.ts:87` 非 Tauri 返 `null`）                                                        | 连接 Node/Docker 远端主机时，性能面板系统页显示「所选主机的运行时不上报此项」；即使去掉 `rustHost`，Web/移动连远端主机仍会因 `perfSystemDetails` 返 `null` 失败 | 在 Rust `sampler.rs` 与 `NodePerformanceHost` (`node-host.ts`) **同步新增声明** `host.system-details` 能力，并将 `PerfSystemTab` 切换为 `perfReadSystemDetails()`；无主机时 Web 降级展示本机卡                                                                |
| **S4**  | **P0 缺口** | 8 套独立系统模型 + 7 处 UI + 4 种剪贴板格式严重分裂                                  | `SystemDetails`, `nodeSystemDetails`, `OsInfo`, `DeviceDetails`, `DiagnosticsFacts`, `LocalRuntimeDiagnostics`, `RendererEnvironmentSnapshot`, Sidecar `system_info`                                        | 字段名、单位（MiB/MB/GB，3 处各自手写 `formatBytes`）、脱敏口径、加载态在各页面彼此打架                                                                         | 在 `lib/system-info/` 沉淀单一契约 **`SystemProfileV1`** + 平台适配器（Tauri / Node / Capacitor / Web）+ 统一格式化器 `formatUnifiedDiagnostics()`                                                                                                            |
| **S5**  | **P1 Bug**  | Capacitor 原生构建号在「关于」页永远显示失败                                         | `lib/app-metadata.ts:138-150` 裸 `import("@capacitor/app")`（与已被修复的 `version-row.tsx:20-25` 不一致）                                                                                                  | 静态导出 WebView 中裸动态 import 必然抛错，`row-native-build` 永远不显示                                                                                        | 改为直接复用 `lib/capacitor/app.ts` 的 `getAppInfo()`（通过 `window.Capacitor.Plugins.App` 解析）                                                                                                                                                             |
| **S6**  | **P1 Bug**  | 性能环境指纹仍读冻结 `navigator.platform`                                            | `lib/perf/environment-identity.ts:105` `platform: navigator.platform \|\| null`                                                                                                                             | Apple Silicon Mac 与 iPad 均被记为 `MacIntel`，Android 记为 `Linux armv8l`                                                                                      | 改为调用 `detectOsFamily()` + `navigator.userAgentData?.architecture`（若支持），与全库 OS 规范保持一致                                                                                                                                                       |
| **S7**  | **P1 缺口** | `SystemDetails` 缺失磁盘容量、GPU/加速器、桌面电池/供电、Swap 与 Uptime              | `crash/system_info.rs:10-26` 与 `node-system-details.ts:63-88` 仅含 OS/CPU/RAM（注：磁盘探针仅散落在 `cognia-cli`/`cognia-automation` 的 `fs2` 与移动 `device.ts`，Uptime 仅在 Sidecar）                    | 桌面/主机 `SystemDetails` 看不到数据盘剩余、GPU 型号与显存、笔记本电池电量与供电态（`cognia-power` 仅管防休眠）、Swap 与系统 Uptime                             | Rust 侧复用 `fs2` / `sysinfo` 补齐 Disk + Swap + Uptime，并补充平台轻量 GPU 与电池/AC 采集（macOS IOKit / Windows Win32 / Linux `/sys`）；Node 侧补 `fs.statfs` 磁盘与 `os.uptime()` / `os.loadavg()`                                                         |
| **S8**  | **P1 缺口** | `PerfSystemTab` 的已用内存静态冻结且缺使用率可视化                                   | `perf-system-tab.tsx:55-76,152-157` 挂载读一次不再更新（注：`/devices` 的 `HostSystemSection` 有手动刷新，但也无实时同步与进度条）                                                                          | 打开性能面板几分钟后，系统页「已用内存」与概览页实时曲线矛盾；无刷新、无进度条                                                                                  | 静态硬件信息缓存一次，动态资源（内存/Swap/磁盘/电池/Uptime）支持**手动刷新 + 跟随 `usePerfStream` 更新**，配语义化用量条与一键复制                                                                                                                            |
| **S9**  | **P1 缺口** | 隐私脱敏口径不统一，多处剪贴板、支持报告与 Agent 工具直出主机名与用户名路径          | `system-diagnostics-card.tsx:99-100`, `desktop-section.tsx:218`, `support-report/build.ts:43-49`, Sidecar `environment/index.ts:168-174`；`packages/redact/src/index.ts:75-94` **不脱敏主机名与家目录路径** | `crash_privacy.rs` 已严格脱敏 `hostname` 和家目录；但 UI 复制、Tauri 支持报告和 Agent `system_info` 仍会直出原始主机名、`/Users/<name>` 与 `userInfoUsername`   | 显式将 `crash_privacy.rs` 的主机名 / 家目录 / 用户名脱敏规则移植为共享 `redactDiagnostics()`（并叠加 `packages/redact` PII 校验），默认全链路脱敏；UI 提供显式勾选原始值                                                                                      |
| **S10** | **P1 缺口** | 移动端 `/me/device-info` 缺复制诊断、缺实时网络类型、缺更多已封装权限                | `device-info-card.tsx:152,310-427` 静态读 `navigator.onLine`；无复制按钮；仅展示 2 项权限（而 `lib/capacitor/` 已有 `camera`/`geolocation`/`microphone`）                                                   | 手机用户报障只能手动截图；网络行仅显示「在线/离线」且断网后不刷新；缺相机、定位、麦克风权限汇总                                                                 | 接入 `useNetworkStatus()` 实时展示「在线 · Wi-Fi / 蜂窝」；顶部新增「复制脱敏诊断」按钮；为 `microphone.ts` 补只读 `checkMicrophonePermission()`，统一展示生物识别/通知/相机/定位/麦克风 5 项权限，并提供 iOS 局域网设置快捷跳转（因 iOS 14+ 无系统查询 API） |
| **S11** | **P2 Bug**  | 错误页系统诊断卡在 Web/移动端两项永远为 `—`，且移动端被误标为「浏览器」              | `error-diagnostics-card.tsx:96-102` 读 `diagnostics.appVersion/osVersion` 且用 `isTauri ? Desktop : Browser`；`local-runtime.ts:81-95` `readWebEnv()` 未赋值                                                | 浏览器/手机错误页「应用版本」「操作系统版本」始终为 `—`；Capacitor 手机运行环境被错标为「浏览器」                                                               | `readWebEnv()` 补齐 `APP_VERSION`、UA 解析的 `osVersion`、`engine` 与 `viewport`，并在移动端区分显示「移动应用 (Capacitor)」且合并 `@capacitor/device` 快照                                                                                                   |
| **S12** | **P2 缺口** | Agent `system_info` 缺 Linux 发行版、缺磁盘/GPU/Python·Docker 工具链、且仅限 Sidecar | `sidecar/src/tools/builtin/environment/index.ts:118-190`（注：`nodeVersion` 与 `git --version` 已有，缺发行版/磁盘/GPU/python/docker）                                                                      | Linux 仅报内核号不报发行版；不知磁盘剩多少、有没有 GPU/Docker/Python；暴露原始 `username`/`homedir`                                                             | 复用 `parseOsRelease` 解析发行版；保留现有 `node`/`git`，增报 `diskFreeBytes`/`diskTotalBytes`、可选 `gpu` 与 `python`/`docker` 工具链，并强制默认脱敏                                                                                                        |

---

## 3. 目标统一架构设计

### 3.1 双底座收敛架构

```mermaid
flowchart TB
  subgraph COLLECT["采集适配层（按壳自动路由）"]
    C_RUST["Rust 原生采集<br/>cognia-net (sysproxy / interfaces / net_meter / detect)<br/>cognia-observability (system_info v2: disk/gpu/power/swap)"]
    C_NODE["Node / Headless 采集<br/>lib/perf/node-system-details.ts (os-release / statfs / uptime / loadavg)<br/>sidecar network/system tools"]
    C_CAP["Capacitor 移动采集<br/>lib/capacitor/device.ts + network.ts + app.ts + permissions"]
    C_WEB["Web 浏览器采集<br/>lib/platform/os.ts + navigator.connection + userAgentData + screen"]
  end

  subgraph CORE["统一领域层（Single Source of Truth）"]
    NET_STORE["NetworkSnapshotV1 + useNetworkSnapshot()<br/>lib/network/snapshot/"]
    SYS_STORE["SystemProfileV1 + useSystemProfile()<br/>lib/system-info/"]
    REDACT["统一脱敏与导出引擎<br/>formatUnifiedDiagnostics({ redact: true })<br/>复用 packages/redact + crash_privacy 口径"]
  end

  subgraph SURFACES["全端一致消费面"]
    S_NET["设置→网络（4 Tab 升级）<br/>状态栏网络芯片（全端）<br/>手机 /me/network（未配对可用）"]
    S_SYS["关于→系统（全端）<br/>桌面偏好（精简去重）<br/>手机 /me/device-info（全权限+复制）"]
    S_PERF["性能→资源→系统（Rust+Node+Web）<br/>设备→Host 系统（动态资源+磁盘/Uptime）"]
    S_DIAG["错误页诊断卡 / 支持报告 / 崩溃包<br/>Agent system_info v2 + network_info"]
  end

  C_RUST & C_NODE & C_CAP & C_WEB --> NET_STORE & SYS_STORE
  NET_STORE & SYS_STORE --> REDACT
  NET_STORE --> S_NET & S_DIAG
  SYS_STORE --> S_SYS & S_PERF & S_DIAG
  REDACT --> S_SYS & S_DIAG
```

### 3.2 核心数据契约设计

#### A. `NetworkSnapshotV1`（`lib/network/snapshot/types.ts`）

```ts
export type ReachabilityState = "online-verified" | "online-degraded" | "offline" | "unknown"
export type InterfaceKind =
  "wifi" | "ethernet" | "cellular" | "vpn-tun" | "loopback" | "virtual" | "other"

export interface NetworkInterfaceDetail {
  name: string
  displayName?: string
  kind: InterfaceKind
  up: boolean
  isDefault?: boolean
  ipv4: string[]
  ipv6: string[]
  mac?: string
  rxBytes: number
  txBytes: number
  rxBps?: number | null
  txBps?: number | null
}

export interface SystemProxySnapshot {
  source: "macos-scutil" | "windows-registry" | "linux-gsettings" | "env" | "none"
  enabled: boolean
  http?: { host: string; port: number }
  https?: { host: string; port: number }
  socks?: { host: string; port: number }
  pacUrl?: string
  bypass: string[]
}

export interface DualRouteIpSnapshot {
  direct?: IpInfoResult & { provider: string; fetchedAt: number }
  proxied?: IpInfoResult & { provider: string; fetchedAt: number; routeLabel: string }
  ipv6?: string | null
}

export interface SegmentedLatencySample {
  ok: boolean
  httpStatus: number | null
  reachability: "reachable" | "auth-or-method-rejected" | "http-error" | "transport-failed"
  totalMs: number
  dnsMs?: number | null
  tcpMs?: number | null
  tlsMs?: number | null
  ttfbMs?: number | null
  route: ProxyRouteSummary | null
  error?: string | null
  atMs: number
}

export interface NetworkSnapshotV1 {
  schemaVersion: 1
  capturedAt: number
  reachability: ReachabilityState
  connectionType: "wifi" | "ethernet" | "cellular" | "none" | "unknown"
  effectiveType?: "slow-2g" | "2g" | "3g" | "4g"
  metered: boolean
  saveData: boolean
  systemProxy?: SystemProxySnapshot
  activeTunnels: Array<{ name: string; kind: "tun" | "wireguard" | "tailscale" | "vpn" }>
  interfaces: NetworkInterfaceDetail[]
  dnsServers: string[]
  defaultGateway?: string | null
  egress: DualRouteIpSnapshot
}
```

#### B. `SystemProfileV1`（`lib/system-info/types.ts`）

```ts
export interface DiskSummary {
  mountPoint: string
  name?: string
  fsType?: string
  totalBytes: number
  availableBytes: number
  isDataDirDisk?: boolean
}

export interface GpuSummary {
  name: string
  vendor?: string
  vramBytes?: number | null
  backend?: "metal" | "cuda" | "vulkan" | "dx12" | "webgl" | "unknown"
}

export interface PowerSummary {
  onAcPower: boolean | null
  batteryLevel: number | null // 0..1
  charging: boolean | null
  keepAwakeActive?: boolean
}

export interface SystemProfileV1 {
  schemaVersion: 1
  capturedAt: number
  shell: "tauri" | "capacitor-ios" | "capacitor-android" | "web" | "node-headless"
  host: {
    os: string
    osFamily: OsFamily
    osVersion: string | null
    kernelVersion: string | null
    arch: string
    hostname: string | null
    locale: string | null
    timezone: string | null
    uptimeSec: number | null
    isVirtual?: boolean
  }
  hardware: {
    manufacturer?: string | null
    model?: string | null
    cpu: string | null
    logicalCores: number | null
    physicalCores?: number | null
    totalMemoryBytes: number | null
    usedMemoryBytes: number | null
    swapTotalBytes?: number | null
    swapUsedBytes?: number | null
    disks: DiskSummary[]
    gpus: GpuSummary[]
    power: PowerSummary | null
    screen?: { width: number; height: number; dpr?: number } | null
  }
  runtime: {
    appName: string
    appVersion: string
    releaseChannel: ReleaseChannel
    nativeBuild: string | null
    gitCommit: string | null
    buildTime: string | null
    profile: string
    tauriVersion: string | null
    reactVersion: string
    engine: string | null
    webViewVersion: string | null
    webViewOutdated?: boolean
    nodeVersion?: string | null
    enabledFeatures: string[]
    dataDir: string | null
  }
}
```

### 3.3 隐私脱敏分级规范（解决 S9 / N12）

| 字段                    | 默认脱敏模式（一键复制 / 支持报告 / Agent 工具）                      | 显式「包含原始值」模式（仅人工勾选后本地复制） |
| ----------------------- | --------------------------------------------------------------------- | ---------------------------------------------- |
| `hostname`              | `[REDACTED_HOST]`                                                     | 原始主机名                                     |
| `dataDir` / `homedir`   | `/Users/[USER]/...` 或 `~/Library/...`                                | 原始绝对路径                                   |
| `userInfoUsername`      | `[REDACTED_USER]`                                                     | 不对 Agent 暴露                                |
| 公网出口 IP             | `203.0.xxx.xxx`（保留 ASN/地区供排障）                                | 完整 IP                                        |
| 局域网 IP / MAC         | 保留 RFC1918 网段形态（如 `192.168.x.x`），MAC 抹除                   | 完整局域网 IP                                  |
| 代理凭据（用户名/密码） | **永远严禁输出**（所有模式均只报 `credentialConfigured: true/false`） | **永远严禁输出**                               |

---

## 4. 逐界面优化前后对比（10 大界面）

| 界面                                                           | 优化前（Before）                                                                                                    | 优化后（After）                                                                                                                                            | 关闭缺口                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| **1. 设置 → 网络 → 通用**                                      | 仅展示代理表单 + Agent 引擎生效范围；看不到系统代理/TUN 状态                                                        | 顶部增加**当前实际生效链路摘要条**（系统代理 / TUN / Cognia 策略一目了然），新增「跟随系统代理」一键同步按钮                                               | N2, N6                        |
| **2. 设置 → 网络 → 自动检测**                                  | 仅查 4 款软件 + 7 端口；Clash Verge Rev 9097 漏掉快速横幅；TUN 完全隐身                                             | 顶部新增**系统代理卡 + 活跃 TUN/VPN 提示条**；支持 10+ 代理客户端与多端口控制器识别；清晰区分 5 类发现来源                                                 | N2, N6, N10                   |
| **3. 设置 → 网络 → 连通性测试**                                | 默认 `api.anthropic.com/v1/messages` 返回 405 直接判红；单次仅总延迟                                                | 预置常用目标快捷芯片（Anthropic / OpenAI / GitHub / Relay）+ 一键全测；**401/405 明确标绿「网络可达（需鉴权）」**；展示 DNS / TCP / TLS / TTFB 分段耗时条  | N1, N8                        |
| **4. 设置 → 网络 → IP（升级为「网络详情」）**                  | 单源 `ipinfo.io` 无缓存；首屏白屏 15s 无骨架；仅单路 IP；无 LAN/DNS/复制                                            | 多源自动兜底 + 60s 缓存 + 骨架屏；**直连 vs 代理出口双卡对比** + IPv4/IPv6；下方新增本机物理/VPN 网卡、LAN IP、DNS、网关与脱敏复制                         | N3, N4, N5, N11               |
| **5. 底部状态栏网络段**                                        | 仅桌面 Tauri 可见；仅总建连耗时；只列网卡代号                                                                       | 桌面 Popover 增加 **DNS/TCP/TLS/TTFB 微条、TUN 状态标签与网卡 IP/类型明细**；Web 与移动端新增轻量网络质量芯片                                              | N6, N8, N11                   |
| **6. 移动端 `/me/network`**                                    | `<PairedOnly>` 拦住未配对用户；只有在线+类型+静态 STUN/TURN 计数                                                    | 未配对也能查看本机连通态、公网/LAN IP、计费/省流量状态并**实测到中继/主机的 RTT**；主机镜像配置明确标「已配对后同步」                                      | N7, N9                        |
| **7. 设置 → 关于（版本与系统）**                               | Web/移动端整张系统卡只剩「区域设置：不可用」；移动端构建号永远不显示；复制泄主机名/路径                             | 三端统一消费 `useSystemProfile()`（Desktop / Mobile / Web 均完整有值）；修复 `getNativeBuildNumber()`；新增**内存/磁盘微条 + 默认脱敏复制切换**            | S1, S4, S5, S9                |
| **8. 设置 → 桌面偏好（系统区块）**                             | 与「关于」重复展示 OS；`copyDebug` 输出 `App: Cognia ` 缺版本号                                                     | 改为精简摘要 + 跳转「关于 / 性能系统页」链接，保留桌面专属操作（数据目录、测试通知、Ping Rust），彻底修复复制调试文本并统一脱敏格式                        | S2, S4, S9                    |
| **9. 移动端 `/me/device-info`**                                | 网络行静态读 `navigator.onLine` 不刷新；无复制诊断；仅 2 项权限                                                     | 实时显示「在线 · Wi-Fi / 蜂窝 / 计费」；顶部加一键脱敏复制；硬件区补可视化存储/电量条；权限区补全相机/麦克风/局域网状态                                    | S4, S10                       |
| **10. 性能 → 资源 → 系统 & 设备 → Host 系统 & 错误页 & Agent** | Node 主机被 `rustHost` 拦住；内存冻结无刷新；缺磁盘/GPU/电池/Uptime；错误页 Web 版两行 `—`；Agent 缺 `network_info` | Node 主机开放系统页 + Web 降级本机卡；补齐磁盘/GPU/电池/Swap/Uptime 与实时刷新/进度条；错误页全字段有值；升级 `system_info` + 新增脱敏 `network_info` 工具 | S3, S6, S7, S8, S11, S12, N12 |

---

## 5. 分阶段实施路线图

### Phase 0：高优止血修复（预计 1–2 天，零架构破坏）

| 任务                                                        | 目标文件                                                                                                                                                                                               | 解决缺口    | 验收标准                                                                                                                                                                     |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0-1 修复连通性测试语义与默认目标                           | `src-tauri/src/proxy_config/commands.rs`, `components/settings/network/tabs/test-tab.tsx`                                                                                                              | N1          | 代理正常时测试 `api.anthropic.com/v1/messages` 返回 `reachable` 而非红错；单测覆盖 200/302/401/405/超时                                                                      |
| P0-2 修复 IP Tab 首屏骨架与多源兜底缓存                     | `lib/network/ip-info.ts`, `components/settings/network/tabs/ip-info-tab.tsx`                                                                                                                           | N3, N4      | 首屏立显 Skeleton；`ipinfo.io` 返回 429/超时时自动切备用源；60s 内重复调用命中缓存                                                                                           |
| P0-3 解除移动端 `/me/network` 的 `<PairedOnly>` 封锁        | `app/(app)/me/network/page.tsx`                                                                                                                                                                        | N7          | 未配对态正常渲染本机连接态与中继探测，仅主机同步区展示配对引导                                                                                                               |
| P0-4 修复「关于」Web/移动端系统卡 & 构建号 & 桌面复制版本号 | `components/settings/about/system-diagnostics-card.tsx`, `lib/app-metadata.ts`, `components/settings/desktop-section.tsx`                                                                              | S1, S2, S5  | Web/Mobile 「关于」正确渲染 OS/引擎/语言/屏幕；Capacitor 正确显示 build；桌面调试复制包含完整 `APP_VERSION`                                                                  |
| P0-5 修复性能面板 Node 主机拦截、环境指纹与错误页空值       | `components/performance/{performance-dashboard,perf-system-tab}.tsx`, `crates/cognia-observability/src/perf/sampler.rs`, `lib/perf/{node-host,environment-identity}.ts`, `lib/native/local-runtime.ts` | S3, S6, S11 | Rust 与 Node 主机均声明 `host.system-details` 且 `PerfSystemTab` 改调 `perfReadSystemDetails()`；环境指纹不再出现 `MacIntel`；Web/移动错误页版本号、OS 与运行环境非 `—`/误标 |

### Phase 1：统一采集底座与 Rust/Node 原生补齐（预计 3–5 天）

| 任务                                                                   | 目标文件                                                                                                                           | 解决缺口    | 验收标准                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1-1 OS 系统代理 + 启动前快照 ENV + TUN/VPN 识别 + 扩展代理客户端表    | `crates/cognia-net/src/proxy_config/{sysproxy.rs, clients.rs, detect.rs}`, `src-tauri/src/lib.rs`                                  | N2, N6, N10 | macOS / Windows / Linux 分别可读取系统代理；桌面启动在 `install_uninitialized_proxy_environment` 之前快照继承 ENV 并复用 `ProxyConfig::from_environment`；识别 10+ 代理软件与 9097 快速控制器；返回活跃 `activeTunnels[]` |
| P1-2 网卡详情与分段延迟探测                                            | `crates/cognia-net/src/net_meter.rs`, `src-tauri/src/proxy_config/commands.rs`                                                     | N8, N11     | `network_interface_details` 返回 IPv4/IPv6/类型/上下线/速率；`network_latency_probe` 返回 `dnsMs/tcpMs/tlsMs/ttfbMs`                                                                                                      |
| P1-3 Rust & Node `SystemDetails` v2 扩展（磁盘/GPU/电池/Swap/Uptime）  | `crates/cognia-observability/src/crash/system_info.rs`, `lib/perf/node-system-details.ts`, `packages/plugin-contract/.../types.ts` | S7          | 桌面端与 Node 主机均可返回磁盘、Swap、Uptime；桌面端返回 GPU 与电池/供电状态（缺失优雅返回 `null`）                                                                                                                       |
| P1-4 沉淀 `lib/network/snapshot/`、`lib/system-info/` 与统一脱敏导出器 | `lib/network/snapshot/*`, `lib/system-info/*`                                                                                      | S4, S9, N9  | 唯一 `useNetworkSnapshot()`（复用 `network-cost.ts`）与 `useSystemProfile()`；统一 `formatUnifiedDiagnostics({ redact })` 显式移植 `crash_privacy.rs` 主机名/家目录/用户名规则并叠加 `packages/redact` PII 单测           |

### Phase 2：全端 10 大界面体验重构与去重（预计 3–4 天）

| 任务                                                                        | 目标文件                                                                                                              | 解决缺口            | 验收标准                                                                                        |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------- |
| P2-1 设置 → 网络 4 Tab 全面升级（含双路 IP 对比 + 网卡/DNS/TUN + 分段测速） | `components/settings/network/**`                                                                                      | N1–N6, N8, N10, N11 | 全部新增文案写入 `i18n/messages/{en,zh-CN}/settings/network.json`，通过 `pnpm lint:i18n`        |
| P2-2 状态栏网络芯片全端化 + 移动端 `/me/network` 升级                       | `components/desktop/status-bar-network.tsx`, `components/shell/`, `app/(app)/me/network/page.tsx`                     | N7, N8              | Web/Mobile 可见轻量网络质量指示；手机网络页可测中继/主机 RTT 与查看公网/LAN IP                  |
| P2-3 「关于」「桌面偏好」「移动端设备信息」统一收敛                         | `components/settings/about/*`, `components/settings/desktop-section.tsx`, `components/mobile/me/device-info-card.tsx` | S1, S2, S4, S9, S10 | 剪贴板复制格式全端一致且默认脱敏；手机 `/me/device-info` 实时网络类型 + 5 项权限状态 + 复制按钮 |
| P2-4 性能「资源 → 系统」与设备「Host 系统」动态化升级                       | `components/performance/perf-system-tab.tsx`, `components/devices/host-system/host-system-section.tsx`                | S3, S7, S8          | 内存/磁盘可视化用量条、手动刷新、动态内存与概览页一致、Web 降级展示本机卡                       |

### Phase 3：Agent 工具、支持报告与自动化门禁（预计 2 天）

| 任务                                                                  | 目标文件                                                                                 | 解决缺口     | 验收标准                                                                                                                                                                                                                       |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P3-1 升级 `system_info` 并新增只读脱敏 `network_info` Agent 工具      | `sidecar/src/tools/builtin/environment/index.ts`, `lib/settings/builtin-tools-data.json` | N12, S9, S12 | 返回 Linux 发行版/磁盘/GPU/代理与连通性摘要，严禁泄露原始用户名/凭据；更新 `tool-surface.golden.txt`                                                                                                                           |
| P3-2 注册支持报告 `network` 诊断段 & 清理 20+ 处裸 `navigator.onLine` | `lib/support-report/sections.ts`, 各同步/重连模块                                        | N9, N12      | 支持报告默认含脱敏网络与系统段；所有在线判定统一经 `lib/network/snapshot/`                                                                                                                                                     |
| P3-3 测试、静态门禁与真机冒烟                                         | 共置 `*.test.ts(x)` + Rust `#[cfg(test)]` + Playwright E2E                               | 全部         | 通过 `pnpm test:changed`、`cargo test -p cognia-net -p cognia-observability`、`pnpm audit:colocated-tests`、`pnpm audit:modules`、`pnpm audit:rust-architecture`、`pnpm lint:i18n`、`pnpm lint:static-export` 与 `tauri-smoke` |

---

## 6. 风险与约束核查

- **静态导出安全**：`next.config.ts` 保留 `output: "export"`；所有 Node-only 采集（`node:os` / `node:fs/promises`）继续通过动态懒加载隔离在 `lib/perf/node-system-details.ts`；新增任何浏览器不安全依赖必须在 `NODE_ONLY_MODULES` 中声明。
- **Rust 分层架构（ADR-0196）**：系统代理读取、网卡详情与分段延迟全部放入 `crates/cognia-net/`；磁盘/GPU/电池采集放入 `crates/cognia-observability/`（或低层 crate）；`src-tauri/src/` 仅保留极薄的 `#[tauri::command]` 壳。
- **隐私与 PII 红线**：任何进入 LLM 上下文（`system_info` / `network_info` 工具）或默认复制/支持报告的数据必须经 `hasNoLeakingPii` / `redactDiagnostics` 校验，代理密码永远留在系统 Keyring，不得以任何形式回传前端。
- **零性能回退**：硬件静态项（OS/CPU 型号/GPU）进程内缓存；状态栏网卡采样维持在页面不可见时自动暂停；IP 多源查询在开关关闭（`ipLookupEnabled = false`）时严格零外呼。

---

## 7. 待评审拍板问题（Q1–Q4）

| 编号   | 决策点                                             | 推荐方案                                                                                                                                 | 备选方案                                                                             |
| ------ | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| **Q1** | IP 查询多源兜底的默认顺序与隐私策略                | 优先 `ipinfo.io` → `cloudflare /cdn-cgi/trace` → `ip.sb`，并在设置中明确列出候选提供方名称，开关关闭时 100% 零外呼                       | 仅自建 Cognia 诊断端点返回调用方 IP（零第三方依赖，但需 `cognia-services` 配合上线） |
| **Q2** | 代理模式是否新增「跟随系统代理（System）」独立选项 | **推荐新增**为第 4 种模式（关闭 / 跟随系统 / 自动检测 / 手动），桌面端启动与网络切换时自动热更新                                         | 保持 3 种模式，仅在「自动检测」里将系统代理作为第一候选手动点「应用」                |
| **Q3** | 一键复制诊断信息的默认脱敏策略                     | **默认脱敏**（隐藏主机名、用户目录名、公网 IP 后两段），在复制按钮旁提供「包含原始主机名与路径」二次勾选项                               | 维持默认明文复制，仅在上传云端支持报告时脱敏                                         |
| **Q4** | GPU 与电池采集的跨平台依赖策略                     | 使用零重型依赖的轻量系统查询（macOS `IOKit`/Metal，Windows Win32/DXGI，Linux `/sys`），采集失败优雅降级为 `null`，不引入大型第三方二进制 | 仅在 `sysinfo` 原生覆盖范围内展示（放弃桌面 GPU 与电池信息）                         |
