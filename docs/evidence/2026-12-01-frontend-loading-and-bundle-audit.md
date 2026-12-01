# Cognia Web 页面加载与包体积审计

- Status: verifying
- Lane: standard
- Created: 2026-12-01
- Updated: 2026-12-01
- Related: [历史包体积研究](../research/2026-10-20-web-bundle-size-optimization.md)、[性能可观测性审计](2026-11-23-performance-observability-load-audit.md)

<!--
Edit by hand; keep the table shapes, because `ledger.mjs check` parses them.
Status: exploring | building | verifying | closed
Lane:   standard | deep
IDs are unique across the whole file. Depends-on / Risk / From cells take
comma-separated IDs. Use "-" for an empty cell.
-->

## Original request

> 帮我分析一下前端页面的加载性能问题，以及包大小之类的，或者存在什么问题，并且对照业内的优秀实践

## Knowledge

<!--
Prefix → kind: O observation · H hypothesis · G goal/outcome · C constraint
· A assumption · Q open question.
State (O/H/A/C): Observed | Hypothesized | Verified | Contested | Unknown | Invalidated
State (G):       Proposed | Agreed | Revised
State (Q):       Open | Answered
Basis: where it comes from + scope + date, e.g. "sidecar log 2026-10-21, macOS only".
-->

| ID  | Statement                                                                    | State    | Basis                                                                                     | Depends on |
| --- | ---------------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------- | ---------- |
| O1  | 工作区包含并行改动，现成 Web 导出早于本次源码检查。                          | Observed | 2026-12-01，git 状态、next.config.ts、out 文件时间。                                      | -          |
| H1  | 历史构建的多路由共享 JavaScript 占首页 HTML 初始脚本 gzip 的 97.4%。         | Verified | 2026-12-01 解析 c58981fb0b 导出的 7 个 HTML。                                             | O1         |
| H2  | 大块 public 资源经 additionalPrecacheEntries 绕过 Webpack 资源的单文件上限。 | Verified | 2026-12-01，Serwist 9.5.13 的真实 transformManifest、实际 glob 和 3 MiB 对照资产。        | -          |
| O2  | 历史 out 包含页面引用与 worker 清单不匹配的文件集合。                        | Observed | 2026-12-01，同一目录内按 worker 清单查文件，Chromium 显式安装失败。                       | O1         |
| O3  | 公网匿名分享页冷访问下载约 5.92 MiB 编码后 JavaScript。                      | Observed | 2026-12-01，Chrome 147，公开路径 HTTP 200，三个独立浏览器上下文。                         | -          |
| O5  | 公网分享部署的 worker 清单引用了返回 404 的哈希脚本。                        | Observed | 2026-12-01，对公开 sw.js 及 8 个选定资源作同源 GET。                                      | -          |
| O4  | 生产启动默认申请全部 capability，设置就绪后主 UI 还等待单语言全量字典。      | Observed | 当前 lib/boot/capabilities.ts、FullLocaleGate、FullMessagesGate；关键源码哈希见审计缓存。 | -          |
| Q1  | 当前源码生成的正式发行包以及已配对、已解锁用户的桌面和移动体验。             | Open     | 本地 out 早于当前源码，CI API 没有返回 nextjs-build 或 bundle-size 产物。                 | -          |
| G1  | 定位前端冷加载与包体积的主要问题，获得可复核数据和行业对照。                 | Agreed   | 用户请求，2026-12-01。                                                                    | -          |
| O6  | Caddy 缺失静态脚本落到首页并带一年 immutable 响应。                          | Observed | Caddy 2.10.2 与合成静态站，2026-12-01。                                                   | -          |
| O7  | 公网分享热缓存仍存在长任务，Flight 客户端引用重复编码。                      | Observed | Chrome 147 的两组冷暖对照、独立 V8 coverage 与同部署 HTML，2026-12-01。                   | -          |
| O8  | 公网分享 CTA 回到本页，manifest URL 跳转到 viewer。                          | Observed | Chrome 147 无效链接页实际点击、同源 GET 与 Pages worker 对照，2026-12-01。                | -          |
| O9  | 轻量 route 的 locale 门依赖设置，主路由 shell 请求期间可留下空白。           | Observed | 源码核对与隔离 React 探针，2026-12-01。                                                   | -          |
| O10 | 现有 PR 过滤器选不中 PWA 测试，当前包体积比较可漏掉路由级增长。              | Observed | Playwright 测试发现与合成静态产物比较，2026-12-01。                                       | -          |

## Problem frame

<!-- One paragraph: the problem we are choosing to solve now, the outcome that
would show it is solved, and what is explicitly out of frame. Cite IDs. -->

先以浏览器 Web 主应用作为范围。通过现成生产静态导出、当前源码与已装依赖分别检查页面直接引用、浏览器实际请求、PWA 安装以及 CI 覆盖。M1 衡量本轮诊断能否按版本和口径提供可复核排序。

## Complexity profile

<!-- Rating: low | medium | high | unknown. "unknown" is a valid answer; say what
would resolve it. Never sum these into a score. -->

| Dimension    | Rating | Why / what would resolve it                          |
| ------------ | ------ | ---------------------------------------------------- |
| scale        | medium | 根布局、页面路由、构建产物和 Web PWA 四个边界。      |
| technical    | medium | 需要看浏览器、导出文件和依赖插件实际行为。           |
| coupling     | high   | 共享静态导出进入 Web/Tauri，Capacitor 使用独立变体。 |
| requirement  | low    | 目标为诊断和行业对照。                               |
| verification | high   | 发布包需绑定 revision，产品效果需生产和真机数据。    |
| risk         | low    | 诊断使用本地合成环境，输出报告和审计缓存。           |

## Risks

<!-- ID prefix R. Severity: low | medium | high. Source: how the risk was found (catalog,
ADR-NNNN, git history, lens:STRIDE, reviewer, incident memory, …). Claim: the
property the design promises. Refuted by: the observation that would prove the
claim false. -->

| ID  | Risk (impact)                                              | Severity | Source                                              | Claim                                                     | Refuted by                                          |
| --- | ---------------------------------------------------------- | -------- | --------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------- |
| R1  | 混淆构建版本、总产物、单页入口与后续请求。                 | high     | 历史体积研究、Next 静态导出约定。                   | 每项结果注明版本及计量边界。                              | 依赖或产物来源不一致。                              |
| R2  | 离线预缓存造成启动流量或缓存压力。                         | high     | Serwist 配置、ADR-0026。                            | 分开记录页面和安装流量，并检查插件输入路径。              | 同一产物的清单、安装请求与声明不符。                |
| R3  | 本地代理指标被误作生产用户体验，或根因由代码大小直接推断。 | high     | 既有可观测性审计、Web Vitals。                      | 浏览器实验、当前源码假设和现场门槛各有口径。              | 用本地时序宣称生产 p75，或把静态可达当执行成本。    |
| R4  | 静态路由回退把缺失的发布资源伪装成可长期缓存的成功响应。   | high     | 独立 release review、Caddy 路由配置。               | 对应路径只返回相符类型的文件或真实缺失状态。              | 缺失的 JS 收到 200 HTML 或缓存恢复后仍不可刷新。    |
| R5  | 轻量入口、深链、桌面/移动启动出现空白或错过业务终点。      | high     | 独立 startup review、Next dynamic 的默认 fallback。 | DOM 用可见终态验证，错误与超时恢复可达。                  | 晚到的设置或 shell 让终点空白，移动跳转吞入口参数。 |
| R6  | 发布和 PR 门禁可以在无对应证据时通过。                     | medium   | release review、镜像构建和 E2E 选择器。             | 字节和浏览器结果有同一 release 数据，关键部署语义被断言。 | 产物混用零差或 PWA 测试命中数是零。                 |

## Verification obligations

<!-- ID prefix V. Risk: the R id(s) this obligation discharges.
Independence: self | subagent | fresh-reviewer | tool | other-model | human | real-env
Status: planned | passed | failed | blocked | waived
Evidence: command + result excerpt, commit, or artifact path — not "should pass".
Coverage: which conditions the evidence covers (and which it does not). -->

| ID  | Risk       | Method                                                                         | Independence   | Evidence                                                                                                                                                           | Coverage                                               | Status  |
| --- | ---------- | ------------------------------------------------------------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ | ------- |
| V1  | R1         | 出具构建来源、路由、共享块和整包清点。                                         | tool           | inventory.mjs，7 个路由，共用 251 个 chunk；首页 255 个、5.64 MiB gzip。                                                                                           | 2026-11-08 out，页面和 worker 按各自证据识别。         | passed  |
| V2  | R2         | 计算实际安装清单及当前配置的 public 候选，以浏览器独立复核历史安装。           | tool           | 当前 713 个匹配资源、128.62 MiB；实际 Serwist 变换保留 13 个超 2 MiB public 项；旧 worker 在 Chromium 收到 404 后进入 redundant；公网抽样有 4 个清单脚本返回 404。 | 当前编译插件、历史 Web 导出和公网分享 worker。         | passed  |
| V3  | R1, R3     | Chromium 合成跑分，记录 FCP、LCP、可见状态、长任务与脚本传输。                 | real-env       | Chromium 18 次本地冷访问，3 次公网匿名分享，记录实际编码解码体积、FCP、LCP、长任务和终态。                                                                         | localhost 无 Host，公网分享路径无分享 ID、禁用 SW。    | passed  |
| V4  | R3         | 查当前生产构建、启动路径、指标上报与 CI，并核对官方实践。                      | tool           | 根导入静态遍历、Serwist 和启动路径逐段核对，CI 体积报告与 Workbox、Next.js、Web Vitals 对照。相关 Node 检查 11 项通过。                                            | 当前共享源码与安装依赖。                               | passed  |
| V5  | R1, R3     | 当前 checkout 的生产构建与真实目标设备、部署性能。                             | real-env       | 磁盘本轮约 1–4 GiB 可用，共享生产输出路径，缺可校验的同源构建与真实用户样本。                                                                                      | 当前发行版、CDN 与原生设备。                           | blocked |
| V6  | R3         | 重跑公网分享的冷→返回→重载，独立取 V8 coverage 和 Flight 引用列表。            | real-env       | 两组冷暖，四次暖加载不传输脚本响应体仍有 172–204 ms 最长任务；98 条 Flight 引用重复一张列表；独立样本覆盖率 46.77%。                                               | Chrome 147，公开无效链接，HTTP 缓存开启，SW 阻止。     | passed  |
| V7  | R2, R4     | 用当前 Compose 配置和真实 Caddy 模拟部署资源缺失、校验 Pages 实际路径。        | tool           | Caddy 2.10.2 漏失 JS 200 HTML + immutable，Chrome HTTP 缓存复验；公网 manifest 302、CTA 点击回到原页。                                                             | Compose 回环合成站和公网匿名页。                       | passed  |
| V8  | R1, R6     | 对同体积不同路由和构建变体的产物试跑比较，核对 PWA 选择器。                    | fresh-reviewer | 9,000→900,000 B 首屏 JS 增长在五项聚合中均为零；PWA 选择器得 0，完整得 5。                                                                                         | CI 工具函数、静态用例发现和工作流。                    | passed  |
| V9  | R3, R5     | 注入未完成设置/延迟启动 shell，验证实际渲染输出及手机深链。                    | fresh-reviewer | 实际组件进入空界面、主路由外层 fallback 未出现，带参数的移动首页被替换为 /workflows。                                                                              | React/Next 本地合成输入；Chromium 公网状态页独立样本。 | passed  |
| V10 | R4, R5, R6 | 同一生产发行版的 Compose/Pages 升级、Tauri 与 Capacitor 低端真机、配对与回访。 | real-env       | 本轮未运行，现有公开站版本和当前 checkout 尚未对齐。                                                                                                               | 应覆盖实际 CDN、Worker 激活、真实账户以及长历史。      | blocked |

## Decisions

<!-- ID prefix D. Based on: only the IDs this decision ASSUMES still hold (if one is
later Invalidated, the decision reopens). Name ruled-out hypotheses in the
Decision text, not here.
Action: implement | spike | diagnose | experiment | harden | escalate | scope-down | stop | ship
Reversal trigger: the new evidence that would reopen this decision. -->

| ID  | Date       | Decision                                                                                 | Action     | Based on            | Reversal trigger                                 |
| --- | ---------- | ---------------------------------------------------------------------------------------- | ---------- | ------------------- | ------------------------------------------------ |
| D1  | 2026-12-01 | 先对可识别的导出运行静态清点和 Chromium，再核对源码与已装构建依赖。                      | diagnose   | O1, G1              | 发现同源码的较新可校验生产导出。                 |
| D2  | 2026-12-01 | 公开分享部署补充现实网络与传输证据，记录内容哈希。优先查根依赖与预缓存。                 | diagnose   | H1, H2, O2, O3, O5  | 同版本 Analyzer 或实际 worker 清单缩小归因范围。 |
| D3  | 2026-12-01 | 以独立反例核对上轮结论。把 HTTP 缓存收益、主线程工作、报告覆盖度和宿主路由行为分开验证。 | experiment | O6, O7, O8, O9, O10 | 新发布版本的完整部署探针及三壳路径复现不同。     |

## Residual risks

<!-- ID prefix X. From: the R / V / H / M ids this residual comes from.
What is still not known or not verified after this round. No invented
percentages. Status: open | accepted | closed. "accepted" needs the user. -->

| ID  | Residual                                                           | From       | Why still open                                                                 | Next action                                                                  | Status |
| --- | ------------------------------------------------------------------ | ---------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- | ------ |
| X1  | 当前生产构建的逐包归因、路由预算与线上现场分布待测。               | V5         | 当前构建无对应产物，也无真实配对 Host、真机以及生产用户样本。                  | 用隔离 CI 产物做 Analyzer 和按版本标注的冷暖启动。按壳与设备读现场分布。     | open   |
| X2  | worker 文件错配的发布环节与发生范围待测。                          | O2, O5, V5 | 本地旧产物显式安装失败，公网抽查确认缺失文件，尚未运行公网安装及完整发布矩阵。 | 在发布包和真实部署上检查 manifest 所有 URL 的状态与 MIME，并做更新和冷安装。 | open   |
| X3  | 历史和现场数据仍分散在不同版本，PWA/Compose 发布与三壳接受度待测。 | V10        | 本轮未构建同来源发行版，也未接真实 Host、设备和用户数据。                      | 用带版本标识的发行包跑两版本部署和交互验收，加入真实使用分布。               | open   |

## Outcome

<!-- ID prefix M. Signals that the ORIGINAL problem improved (validation, not verification).
Status: pending | met | not-met | not-measurable -->

| ID  | Signal                                               | How / when measured                                  | Result                                                              | Status |
| --- | ---------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------- | ------ |
| M1  | 定位可查验的 Web 启动和产物问题。                    | 产物计量、Chromium、当前源码和官方资料交叉确认。     | 有共享 JS、公开分享冷加载、PWA 预缓存、启动串行门和预算的排查顺序。 | met    |
| M2  | 发现首轮未覆盖的、会改变修复优先级的加载与发布问题。 | 独立审查，加公网冷暖对照和 Caddy/启动/门禁合成反例。 | 发现跨版本缓存、热访主线程、轻量路由启动阻塞与 release 验证缺口。   | met    |

## 测量范围

- 当前源码在并行工作区读取，开始时 HEAD 为 `459a8563fe`，记录输入哈希时 HEAD 为 `3c236783f3`。`next.config.ts` 和 `app/sw.ts` 含本地改动。结论依据实际读到的源码及[输入哈希](../../.cache/frontend-loading-audit-2026-12-01/source-hashes.txt)。
- 本地 `out/index.html` 内嵌版本 `c58981fb0b`、构建时间 `2026-11-08T10:16:58.548Z`。本地文件盘点描述该目录，SW 与 HTML 文件组的版本一致性见下文。压缩列以每文件 gzip 默认级别、Brotli quality 5 离线计算。浏览器测试使用本地 gzip 静态服务、macOS 26.5.2 / M4 Pro / Chrome 147，无真实 Host。每次创建新浏览器上下文，首访测试屏蔽 SW。
- 公网分享观测来自 `2026-12-01` 的公开地址，以入口 chunk `app/layout-44d168ca3d5cd0a9.js` 标识。三个无状态浏览器上下文，正常网络，无限速，禁用 SW，仅允许同源 GET/HEAD。测试 URL 没有分享 ID，记录匿名访客错误态。[公开分享入口](https://share.cognia.cn/share/view)
- 没有覆盖工作区的生产输出、清理他人缓存或修改应用。GitHub API 按名查询 `nextjs-build` 与 `bundle-size` 均返回 0。完整当前构建需要有空间的隔离环境。已执行 Node 定向检查 11/11，通过的是现有源码约束和报告汇总测试。

## 路由 JavaScript 和浏览器证据

### 2026-11-08 静态导出的 HTML 直接引用

| 路由           | 现代 JS 文件 | 原始 MiB | gzip MiB | Brotli MiB |
| -------------- | -----------: | -------: | -------: | ---------: |
| `/`            |          255 |    22.01 |     5.64 |       5.19 |
| `/settings`    |          259 |    21.93 |     5.60 |       5.15 |
| `/plugins`     |          275 |    24.56 |     6.39 |       5.89 |
| `/workflows`   |          258 |    22.24 |     5.72 |       5.26 |
| `/performance` |          265 |    23.51 |     6.08 |       5.59 |
| `/share/view`  |          267 |    23.96 |     6.23 |       5.73 |
| `/404`         |          251 |    21.57 |     5.49 |       5.05 |
| 七路由交集     |          251 |    21.57 |     5.49 |       5.05 |

交集占首页直接引用的 gzip **97.4%**。首页 CSS 两个文件，合计 **793.94 KiB 原始、100.78 KiB gzip**。本地导出目录共 **481.00 MiB / 7,840 个文件**，其中 `_next/static` 下 JS **253.23 MiB / 3,275 个文件**，包括异步块。目录的大项还包括 icons 54.05 MiB、`_cognia` 35.87 MiB、Monaco 24.38 MiB、marketing 15.93 MiB、插件镜像 12.42 MiB 和 OCR 11.41 MiB。[产物清点](../../.cache/frontend-loading-audit-2026-12-01/inventory.json)

### Chromium 冷首访

| 样本                                  | 编码后 Next JS 中位数 | FCP 中位数 | LCP 中位数 | 最长任务中位数 | 最终页面     |
| ------------------------------------- | --------------------: | ---------: | ---------: | -------------: | ------------ |
| 本地首页                              |   5.89 MiB / 277 请求 |    0.528 s |    0.528 s |         332 ms | 创建账号     |
| 本地首页，10 Mbps、40 ms、4x CPU 降速 |   5.89 MiB / 277 请求 |    6.596 s |    6.596 s |        1115 ms | 创建账号     |
| 本地设置                              |   5.86 MiB / 282 请求 |    0.548 s |    0.548 s |         324 ms | 创建账号     |
| 本地插件                              |   6.64 MiB / 297 请求 |    0.632 s |    0.632 s |         396 ms | 创建账号     |
| 本地工作流                            |   5.97 MiB / 281 请求 |    0.548 s |    0.548 s |         344 ms | 创建账号     |
| 本地匿名分享                          |   7.45 MiB / 294 请求 |    0.608 s |    0.648 s |         199 ms | 无效分享提示 |
| 公网匿名分享                          |   5.92 MiB / 228 请求 |    4.232 s |    4.232 s |         244 ms | 无效分享提示 |

额外的本地合成账号流程完成了账号创建并显示恢复密钥确认页，未完成联机设置或进入已解锁工作台。[本地账号流程](../../.cache/frontend-loading-audit-2026-12-01/browser-workspace.json)

每行三个样本。历史产物限速首页的 LCP 原始值为 6.596 / 6.680 / 6.584 s，候选元素是创建本地账号的 H1。公网分享页 LCP 原始值 4.232 / 5.912 / 3.440 s，最终候选为页脚说明，TTFB 为 0.762 / 2.330 / 0.730 s。公网匿名页的解码 JS **21.01 MiB**，HTML 解码 **1.13 MiB**、编码约 **14 KiB**，其中约 **1.10 MiB** 原始字节出现在内联 Flight 片段中。浏览器成功加载该无效链接终态，测量时没有页面 JS 异常或脚本 4xx。一次 LCP 变化可受初始 Loader、字体、网络与最终页面共同影响，三个样本只能描述本机测试。[本地样本](../../.cache/frontend-loading-audit-2026-12-01/browser-pages.json) · [公网样本](../../.cache/frontend-loading-audit-2026-12-01/public-share-browser.json)

## 按优先级排序的发现与验证

### 1. 共享 Client 边界抬高轻量路由的启动成本

历史导出中，连 404 都引用了 251 个共同 JS 文件。匿名分享部署仍为显示一个错误提示下载 228 个 Next JS，约 5.92 MiB 编码体积。当前根布局将路由和 `PlatformShell` 交给客户端 `AppRuntime`。轻量路由能跳过运行时挂载，`AppRuntime` 仍在根布局静态进入客户端图。静态追踪看到两条适合先测的边界。

- `PlatformShell → DesktopAppShell → WebStatus → StatusBarZone → StatusBarNetwork → PerfSparkline → recharts`。状态栏小趋势线让完整图表库在共享 shell 源码中可达，适合对比轻量实现或仅在详情打开时导入。[根布局](../../app/layout.tsx#L102) · [状态栏](../../components/desktop/status-bar-network.tsx#L24) · [图表依赖](../../components/performance/perf-sparkline.tsx#L13)
- `AppRuntime → CanvasBridgeProvider → monaco-loader → @monaco-editor/react`。根模块求值时配置 Monaco，编辑器本体与 worker 在何时请求需要用 Analyzer 和瀑布复核，loader 策略须保留桌面 CSP 与离线能力。[桥接 Provider](../../components/providers/canvas-bridge-provider.tsx#L30) · [Loader 合同](../../lib/canvas/monaco-loader.ts#L3) · [静态导入链](../../.cache/frontend-loading-audit-2026-12-01/import-paths.jsonl)

优先用生产 Webpack Analyzer 复核两条路径是否进入路由入口，并沿最大共享块查其 importer。将按需挂载与按需下载同时验证。优先选择 `/share/view`、`/status` 等轻量入口作为拆分试点，同时复测有账号的聊天页、工具审批和桌面编辑器。静态导出仍允许在构建时渲染公开外壳并把交互组件留在较深的 Client 边界。[Next.js 客户端边界](https://nextjs.org/docs/app/getting-started/server-and-client-components#reducing-js-bundle-size) · [Next.js 包分析](https://nextjs.org/docs/app/guides/package-bundling) · [Next.js Lazy Loading](https://nextjs.org/docs/app/guides/lazy-loading) · [Next.js 静态导出](https://nextjs.org/docs/app/guides/static-exports)

### 2. PWA 的单文件限制没有约束 public 追加项

当前配置已排除 `plugins/` 和 `_cognia/`，其现有文件合计约 **47.90 MiB**。用安装版本的同一 glob 扫描当前 `public/`，还有 **713 项 / 128.62 MiB**，未计 Webpack 产物。主要是 icons **54.05 MiB**、Monaco **24.38 MiB**、marketing **15.93 MiB**、OCR **12.62 MiB**、fonts **11.70 MiB**。Serwist 把这批资源放进 `additionalPrecacheEntries`，在单文件限额之后追加。调用安装版本 `transformManifest` 的探针淘汰了 3 MiB Webpack 对照文件，保留了 **13 个逾 2 MiB 的实际 public 候选，共 49.26 MiB**。最大项是文档写入导出用的 Noto Sans SC TTF（9.67 MiB）。这些是本地构建输入字节，生产实际下载量取决于生成的 manifest、编码、缓存状态和安装成功与否。[配置](../../next.config.ts#L88) · [Serwist 追加逻辑](../../node_modules/@serwist/next/dist/index.mjs#L195) · [编译探针](../../.cache/frontend-loading-audit-2026-12-01/serwist-transform.json) · [字体用途](../../lib/files/document-writer/unicode-font.ts#L17)

保留离线回退和核心必需资源的显式列表，按用途将 OCR、编辑器 worker、导出字体和营销图转至有版本控制的按需缓存。用真实生成清单验证每项及总量、首次安装、更新、断网、数据节省模式和离线后首次打开对应功能的行为。对照 Chrome 建议先缓存少量关键资源，将非关键资源交给运行时缓存或明确的离线下载。[Workbox 预缓存实践](https://developer.chrome.com/docs/workbox/precaching-dos-and-donts) · [Cognia PWA ADR](../content/docs/en/adr/0027-mobile-offline-and-discovery.md#pwa-layer-section-a-of-the-plan)

### 3. 本地导出和公网分享都存在 worker 清单资源缺失

历史目录中的 worker 清单 **5,941 项，有 1,707 项在同目录缺失**，均位于 `_next/`，找到的资源共约 **212.46 MiB** 原始体积。自然访问时 `window.serwist.register` 未出现。独立浏览器上下文显式注册同一 `sw.js` 后，浏览器报告 `bad-precaching-response`（`/_next/static/css/d3fcbd538e9f006f.css` HTTP 404），worker 进入 `redundant`，缓存已有 881 项。这个结果证明该目录安装失败，当前构建的生成原因和影响范围仍待核验。[自然访问](../../.cache/frontend-loading-audit-2026-12-01/browser-pwa.json) · [显式注册](../../.cache/frontend-loading-audit-2026-12-01/browser-pwa-explicit.json)

同日公网 `/sw.js` 返回 HTTP 200、`Cache-Control: public, max-age=14400, must-revalidate`，包含 **3,100 项**。从清单开头抽样四个 `app/` JS 路径，四个均返回 **404、text/html**，另两个清单 CSS 与一个清单 JS 均返回 200；额外取一个页面入口 JS 作 200 对照。页面 228 个现代入口脚本中，62 个名字也在 worker 清单。抽样确认公开部署存在缺失清单资源，未启用或触发公网安装。清单交集仅用于检查一致性，缺失页面脚本也可能受刻意限额或选择策略影响。优先修复清单引用的 404，再缩小载荷。[公网 worker](https://share.cognia.cn/sw.js) · [同源 GET 样本](../../.cache/frontend-loading-audit-2026-12-01/share-manifest.json)

发布前检查 HTML、RSC、SW 和 hashed chunks 共属同一构建，对清单逐项检查存在性及 MIME，上传原子版本，验证从旧版到新版的迁移。Compose 已对哈希静态资源设置一年 immutable，并对直接命中的 HTML、SW 设置 no-store。需要用部署实际响应检查无扩展名页面和缺失静态资源，以及 Cloudflare Pages 与 Caddy 的行为差异。[Caddy 配置](../../deploy/compose/Caddyfile#L4) · [分享部署 Worker](../../public/_worker.js#L14)

### 4. 延迟拆块的收益受启动触发条件与字典依赖限制

首页已按平台动态拆 `AppShellMobile` / `DesktopChatWorkspace`。同时，`resolveBootProfile` 生产强制 `eager`，首次申请全部六种 capability。工作流、集成、知识代理等动态入口会在授权分支的初始化组件挂载时请求，哪部分属于首屏关键路径需要看对应已解锁瀑布。切换生产策略前应保留定时恢复、审批和集成的后台触发语义。[平台入口](../../app/route-body.tsx#L6) · [生产启动配置](../../lib/boot/capabilities.ts#L35) · [延迟初始化器](../../components/providers/initializers/deferred-boot-initializers.tsx#L94)

主运行时等待设置加载，再按 locale 异步载入完整字典，加载完成前显示 fallback。`/status` 已有自己的 namespace，普通路由和匿名分享走全量字典。源 JSON 的英文约 3.45 MiB / 0.93 MiB gzip，中文约 3.36 MiB / 1.01 MiB gzip，Next chunk 压缩后以构建结果为准。可以复用已有 scope 思路，先让聊天主流程与匿名分享只等待必需 namespace，按菜单、设置或功能继续加载其余 namespace。验证英中切换、插件附加消息、路由切换时状态保持和语言加载失败的重试。[设置与 LocaleGate](../../components/providers/locale-gate.tsx#L77) · [异步门](../../components/providers/full-messages-gate.tsx#L52) · [路由 scope](../../i18n/route-messages.ts#L42) · [字典 loader](../../i18n/messages.ts#L64)

### 5. 现有 CI 能看到整包趋势，首屏回归仍缺独立预算

`scripts/ci/report/bundle.mjs` 按扩展名计算总量和最大 JS 文件，GitHub Actions 上传 JSON。已有 Web Vitals Reporter，面板记录功能默认关闭并接入用户遥测配置。建议扩展现有 CI 产物，记录每个路由的初始 gzip JS/CSS、共同块增量、实际 PWA 清单大小和缺失文件。先在同一生产构建集成报告，再按用例建立确定性字节预算。定时性能测试加入已解锁首个可操作输入框、分享正文可见、软跳转可交互，原生端各自留基线。现场 Web Vitals 按设备、路由与版本读取 p75，外部参考线为 LCP ≤ 2.5 s、INP ≤ 200 ms、CLS ≤ 0.1。报告中的本机页面加载不测真实用户分布或 INP。[CI 统计器](../../scripts/ci/report/bundle.mjs#L54) · [上传路径](../../.github/workflows/test.yml#L981) · [Web Vitals Reporter](../../components/providers/initializers/web-vitals-reporter.tsx) · [现有可观测性审计](2026-11-23-performance-observability-load-audit.md) · [Web Vitals 阈值](https://web.dev/articles/vitals) · [Lighthouse CI 预算](https://github.com/GoogleChrome/lighthouse-ci/blob/main/docs/configuration.md#budgetsfile)

## 复查入口

```bash
node .cache/frontend-loading-audit-2026-12-01/inventory.mjs out > .cache/frontend-loading-audit-2026-12-01/inventory.json
node .cache/frontend-loading-audit-2026-12-01/browser.mjs out pages > .cache/frontend-loading-audit-2026-12-01/browser-pages.json
COGNIA_AUDIT_FORCE_SW=1 node .cache/frontend-loading-audit-2026-12-01/browser.mjs out pwa
node .cache/frontend-loading-audit-2026-12-01/public-share.mjs
node .cache/frontend-loading-audit-2026-12-01/share-manifest.mjs
node --test scripts/build/sw-precache-policy.test.mjs scripts/ci/report/bundle.test.mjs
node .agents/skills/evidence-driven-dev/scripts/ledger.mjs check docs/evidence/2026-12-01-frontend-loading-and-bundle-audit.md --final
```

新生产产物到位后，在足够空间的隔离 runner 中运行 `pnpm build:analyze`，同时保留 Webpack Analyzer、导出目录和构建 SHA。用同一个产物先校验 SW 清单，再采集可见终点、首次交互和软导航。对比实验每次变更一个边界，避免将根分包、字典分片、Worker 政策与缓存策略的收益混在一起。

## 2026-12-01 对抗性复查

两组独立审查分别查静态发布和启动实现。主审复核实际 Chromium 冷暖、HTML/Flight 结构、公网路由响应与 Caddy HTTP 缓存。公网分享样本仍以 `app/layout-44d168ca3d5cd0a9.js` 为身份标记。源文件来自并行 checkout，合成测试和线上测量绑定各自环境。

### P1 · Compose 缺失 chunk 可被浏览器当作长期缓存的 HTML

用仓库 Caddyfile 的实际匹配规则在 Caddy v2.10.2 启动合成静态站，只调整监听、文件根目录和本地 CA 路径。缺失的 `/_next/static/chunks/previous.js` 返回 **200、text/html、Cache-Control: public, max-age=31536000, immutable**，正文为首页。存在的 JS 返回正确 MIME。Chrome 再加一组顺序验证，第一次缺失后把正确 JS 写入服务端，同一浏览器默认 `fetch` 仍读到缓存里的旧 HTML，显式刷新缓存才得到 JS。Serwist 的预缓存默认接受小于 400 的响应，单查状态码或 worker 激活可能放过这类错误。应在真实部署路径验证旧版 chunk、MIME、缓存与负例。[缓存规则](../../deploy/compose/Caddyfile#L7) · [回退规则](../../deploy/compose/Caddyfile#L36) · [HTTP 回执](../../.cache/frontend-loading-audit-2026-12-01/adversarial/caddy-response-receipt.json) · [Chrome 反例](../../.cache/frontend-loading-audit-2026-12-01/adversarial/caddy-cache-browser.json) · [Caddy try_files](https://caddyserver.com/docs/caddyfile/directives/try_files)

同一 Caddy 复现中，`/`、`/settings`、`/settings.txt` 与 `/settings/__next._tree.txt` 无显式 Cache-Control，显式 `/settings.html` 是 no-store，带同名 RSC 目录的 `/settings/` 则返回 404。验收应覆盖无扩展名文档、RSC 和尾斜线三类请求，以可再验证的 HTML/RSC 策略配合内容寻址资源。[HTTP 回执](../../.cache/frontend-loading-audit-2026-12-01/adversarial/caddy-response-receipt.json) · [浏览器 HTTP 缓存](https://web.dev/articles/http-cache)

### P1 · 公网分享热访有 CPU 负担，Flight 内容重复

| Chrome 147 重复访问    | 错误标题首次出现，两次结果 | 最大主线程任务，两次结果 | Next JS 响应体传输                                  |
| ---------------------- | -------------------------- | ------------------------ | --------------------------------------------------- |
| 冷访问                 | 3.383 s / 5.039 s          | 233 ms / 234 ms          | 5.92 MiB 压缩 JS，加浏览器计量的响应开销约 5.99 MiB |
| 暖返回，同上下文新导航 | 0.634 s / 0.800 s          | 204 ms / 172 ms          | 228 个脚本均由浏览器缓存复用，新增传输 0 B          |
| 普通重载               | 0.557 s / 1.442 s          | 179 ms / 198 ms          | 228 个脚本均由浏览器缓存复用，新增传输 0 B          |

Chrome 保留 HTTP 缓存，阻止 SW，新浏览器上下文中执行冷→空白页→返回→普通重载。最长任务取导航后观测窗口内的 Long Task。公网匿名错误态独立采一次 V8 precise coverage，228 个脚本的观测代码范围有 **53.23% 未执行**。这是 UTF-16 范围采样且仅包含该旅程，功能开启后可能使用这些路径。页面约 1.18 MB 解码 HTML 中，111 条 Flight 客户端引用记录占约 **1.04 MB**。其中 **98 条**重复同一组 **211 个 id/路径配对**，给出了高解码体积、低传输体积同时出现的解释。当前结果不足以给长任务中的 Flight 和脚本求值分摊毫秒数，修复实验需 CPU trace 或前后对照。另一次暖返回发出 `__next._index.txt` 200 请求，解码约 1.01 MiB。优先检查为什么匿名页向自身重复请求分段 RSC，以及哪几个根 Client 入口共享同一张 chunk 表。[冷暖缓存原始记录](../../.cache/frontend-loading-audit-2026-12-01/adversarial/share-revisit.json) · [V8 证据](../../.cache/frontend-loading-audit-2026-12-01/adversarial/share-coverage.json) · [Chrome Coverage](https://developer.chrome.com/docs/devtools/coverage) · [长任务](https://web.dev/articles/optimize-long-tasks)

### P1 · 轻量状态和入口回调仍等待设置，首页 shell 可能空白

`/status` 和两种 OAuth 回调走 `LightweightRouteShell`，但该树挂 `SettingsHydrator` 并在 `FullMessagesGate` 之前等 `LightweightLocaleGate` 的 `ready && loaded`。普通设置读会走 IndexedDB，没有激活账户时可打开 legacy DB。2026-12-01 的隔离 React 探针注入未完成设置后，DOM 为空、语言请求数为 0。设置就绪后启动一次 scoped catalog 请求，DOM 继续等待字典。启动恢复脚本排除了这些轻量地址。OAuth 两个回调也走此门且未列入 scoped 字典映射，具有回调就绪依赖本地设置和全量字典的风险。当前线上状态页在一次正常 Chromium 样本中下载 **267 个 JS，6.41 MiB 编码、22.53 MiB 解码**，状态接口返回 200。此前构建的独立状态导出工具只裁剪资产闭包，无法裁掉入口仍声明的全局依赖。[Locale 门](../../components/providers/lightweight-locale-gate.tsx#L14) · [设置读取](../../lib/db/settings.ts#L416) · [恢复排除](../../lib/boot/startup-recovery.ts#L49) · [状态站导出](../../scripts/build/build-status-site.mjs#L381) · [公网状态页](https://status.cognia.cn/status/) · [Chrome 样本](../../.cache/frontend-loading-audit-2026-12-01/adversarial/public-status-browser.json)

首页的两个 `ssr:false` dynamic shell 都没有 loading 参数。Capacitor splash 则由配对进度与 4.5 秒上限驱动。隔离探针保持动态加载未完成，实际 Next loadable 内部以 null 处理，外层 Suspense fallback 未显示，只有模块完成后才出现合成输入器。应让壳切换保留有期限的可见占位，启动完成可由真实可交互的 composer 佐证。[首页动态入口](../../app/route-body.tsx#L6) · [Capacitor splash](../../components/mobile/splash/app-splash.tsx#L46) · [Next 内部实现](../../node_modules/next/dist/shared/lib/lazy-dynamic/loadable.js#L30)

### P1 · 发布验证可以全绿而实际 Web 路由或 PWA 有缺陷

PR Playwright 的四个标签发现过滤对 PWA 文件得到 **0 个测试**，全选得到 5 个。全量 E2E 使用的 Node 静态服务对不存在的 chunk 返回 404，并统一发 no-store，无法复现生产 Caddy 的 200 HTML immutable。标记为校验 Tauri 前端的命令只查 profiling marker，路径不存在也会输出 accepted。生产 Web 镜像按独立环境变量重新编译，镜像工作流不复用该 bundle receipt。合成对照在总文件数、大小和最大 JS 列表完全一致时，首页实际直接引用可从 **9,000 B 增至 900,000 B**，比较仍给出五项 0 差值。归因还需要传 Git SHA 入 Web 编译，Docker 上下文剔除 .git，OCI labels 只标到镜像。[PR 选择器](../../.github/workflows/test.yml#L1147) · [静态测试服务器](../../scripts/e2e/serve-out.mjs#L147) · [Tauri 校验](../../scripts/build/assert-tauri-frontend.mjs#L4) · [Web 镜像编译参数](../../deploy/compose/Dockerfile.web#L45) · [镜像工作流](../../.github/workflows/images.yml#L223) · [体积反例](../../.cache/frontend-loading-audit-2026-12-01/adversarial/bundle-variant-receipt.json)

### P2 · 公网分享 CTA 触发重复加载，manifest 也被路由拦截

匿名页上的“Make your own with Cognia”实际指向同域 `/`。Chromium 点击后请求 `/`，302 重定向回同一个 `/share/view`，重新走页面加载并再次展示无效链接。在同一部署尝试 GET `/manifest.webmanifest`，同样得到 302。Pages worker 的扩展名判定最多接受八个字符，带尾斜线的 `/pair/` 在本地 fixture 也被重定向并丢失查询参数。需要把匿名 CTA 和外部目标明确绑定，并用真实分享 host 验证 manifest 与深链路由。[CTA 源码](../../app/share/view/page.tsx#L143) · [Pages worker](../../public/_worker.js#L18) · [公网点击证据](../../.cache/frontend-loading-audit-2026-12-01/adversarial/public-link.json) · [本地路由对照](../../.cache/frontend-loading-audit-2026-12-01/adversarial/pages-worker-receipt.json)

### P2 · 移动默认跳转可能吞聊天深链，未读订阅存在全表读

移动 shell 默认落地判断只看 pathname 是否为 `/`，启动后可执行 `replace` 到首选标签页。实际组件合成探针用 `/?session=fixture&message=fixture2#fixture3` 和工作流默认标签，移动分支发出 `/workflows`，Web 对照未发替换。异步会话定位和 invite 操作存在被打断的边界，验收要测试冷启动、已在前台和内容慢回这三个时序。[首选标签跳转](../../components/mobile/shell/mobile-shell-wrapper.tsx#L75) · [聊天入口](../../app/page.tsx#L32)

`MobileShellWrapper` 在判定是否为移动 shell 之前调用未读 hooks。当前通用 PlatformShell 在桌面分支也挂该 wrapper，未读 live query 读取整个 sessionState 表，再在 JS 中过滤。即使结果是 0，也会随历史记录行数增长。调用实际读取函数并注入 10,000 条已读样本时，全部 10,000 条都被读取，结果为 0 未读，也没有需要批读的 session。真实 IndexedDB 的耗时和触发频率仍待测。[平台 Shell](../../components/shell/platform-shell.tsx#L34) · [未读读取](../../lib/chat/unread-sessions.ts#L164) · [全表查询](../../lib/db/session-state.ts#L15)

### P2 · 并发能力就绪和 Web Vitals 归属不一致

能力注册器的并发调用契约写明共享一个等待 Promise。独立合成反例留住 `plugin-runtime`，先请求 `integrations`，再调用 `markBootCapabilityReady('integrations')`。第一个请求继续等依赖，第二个同名请求立即 resolve，诊断把该项同时放在 ready 和 pending。上线能力按需加载前，应确保就绪的定义、等待者和诊断都覆盖依赖。当前已验证注册器反例，实际初始化顺序触发频率待测。[请求分支](../../lib/boot/capabilities.ts#L68) · [就绪标记](../../lib/boot/capabilities.ts#L98)

Web Vitals 仓内归属读取 `NEXT_PUBLIC_APP_VERSION`，构建配置未赋值。实际 store 的合成样本在未传该变量时标记 `unknown`。路由规范化把 `/status.html` 归为 `other`，而 `/status` 正常。建议把产物版本、Git SHA、构建变体绑定到发布收据，将静态导出和路径别名归一后再比较路由 p75。外部发布环境是否补齐版本维度待核验。[版本归属](../../lib/perf/web-vitals.ts#L158) · [路由归一](../../lib/telemetry/reportable-route.ts#L5) · [构建注入](../../next.config.ts#L401)

### 对修复顺序的修订

先让 Compose 和 Pages 产物满足同一发布版本的缺失状态、MIME、缓存和 PWA 激活合同，并把实际产物跑进 PR 和发布门禁。随后优先隔离公开分享、状态与回调的最小客户端入口，优化目标同时看冷启动传输、热访主线程和真实终态。已解锁聊天、移动深链与大历史库用独立旅程验收。公网回放没有触发 SW 安装，未取得生产已登录流程、Tauri、Capacitor 或真实用户 p75。

复查时运行 `node --test scripts/ci/report/bundle.test.mjs scripts/ci/report/build-report.test.mjs`，21 项全部通过。对 PWA 用例实际运行 Playwright `--list`，无过滤列出 5 项，使用 PR 的 `--grep '@smoke|@critical|@a11y|@visual'` 列出 0 项并退出 1。这验证了测试发现，PWA 用例本身未在本轮当前产物上执行。账本 `check --final` 和 Prettier 校验通过。
