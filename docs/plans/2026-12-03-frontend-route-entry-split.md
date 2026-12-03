# 前端路由入口分层与性能预算方案

| 项目     | 内容                                                                                                                                                                     |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 状态     | 实施中：Q1–Q4 已决定；WP2、WP3、WP4 已于 2026-12-03 落地（见 §12）；WP0 等生产构建，Q5 待评审                                                                            |
| 日期     | 2026-12-03                                                                                                                                                               |
| 范围     | App Router 布局结构、公开页面（分享、状态、两个 OAuth 回调）、样式入口、语言包加载、CI 包体报告、Playwright 旅程测量                                                     |
| 来源     | [2026-12-01 前端加载与包体积审计](../evidence/2026-12-01-frontend-loading-and-bundle-audit.md) 第 11、12、15、16、18、20、35 项（2026-12-03 修复轮次中按决定推迟的部分） |
| 相关     | ADR-0027（PWA）、ADR-0037（公开分享）、ADR-0068（C3 启动能力）、ADR-0211（状态页）、ADR-0250 §14（模块与壳层）、ADR-0259（Web Vitals 只报告 p75）                        |
| 前置提交 | `0b4558bfdd`（边缘缓存合同、离线外壳预缓存）、`42b4361c92`（公开文档门、字典预载）、`6f9f71f6ea`（构建身份、按路由的包体报告）                                           |
| 评审角色 | 前端运行时、分享子系统、i18n 维护、CI 与发布、部署（状态站）                                                                                                             |
| 证据状态 | 源码结构已在当前 `dev` 复核；产物字节为 2026-11-08 导出与 2026-12-01 公网样本的历史值，WP0 在当前构建上重测                                                              |

> **执行摘要**
>
> - **改动**：把根布局收窄为只含 `<html>`、启动脚本和构建身份的精简服务端布局；现有全部应用路由移入 `app/(app)/`，由它挂 `AppRuntime` 与 `PlatformShell`；分享查看页、状态页和两个 OAuth 回调移入 `app/(public)/`，只挂主题、本地化和自己的样式表。在同一份按路由的包体报告上加预算文件，再加一套在静态导出上跑的旅程计时。
> - **原因**：根布局静态引用 `AppRuntime`（103 条导入）和平台外壳，所以每个导出页面都带着整套应用客户端图。2026-11-08 的导出里，七条路由（含 404）共享 251 个 JS 文件，占首页直接引用 gzip 的 97.4%。公网无效分享页冷访下载 228 个脚本、5.92 MiB；状态页下载 267 个脚本、6.41 MiB。这一项不改，第 12、16、18 项都只能做表面优化。
> - **影响**：URL 与导出文件名不变，Tauri 和 Capacitor 照常读 `out/`。改动集中在目录移动（58 个路由目录、340 个受控文件）、模块分类器对布局组的识别、约 44 处路径引用，以及公开组的 404 与自托管分享导入的行为。没有数据迁移，回退方式是还原提交。
> - **决策**：Q1–Q4 已于 2026-12-03 定下（均采用建议项）：自托管导入软跳到 `/share/import`；原生壳的 404 按需加载平台外壳；预算先提示两周再转阻断；应用内字典分段看旅程计时再定。仍待评审的是 Q5：用新 ADR 还是修订 ADR-0068 记录这次结构变化。

## 1. 公开页面不该为应用运行时付费，验收要按路由和旅程来做

### 背景

- **现状**：Cognia 只有一份静态导出。根布局 [`app/layout.tsx`](../../app/layout.tsx) 把每条路由交给客户端组件 `AppRuntime`，后者再按路由选择完整运行时、轻量窗口外壳、公开文档外壳或访客外壳。
- **问题**：分支是在运行时做的，打包器只能看到静态导入。凡是根布局能静态到达的模块，都会进入每个页面的初始脚本和内联 Flight 客户端引用表。公开页面就算不挂载运行时，也照样下载和解析它。
- **要回答的问题**：怎样让分享、状态和回调页面只带自己需要的代码、样式和文案，同时不改变应用路由的启动顺序和 URL。另外，怎样让 CI 能发现某一条路由或某一条旅程的回归。
- **答案**：在 App Router 结构上分层（精简根布局加两个路由组），让打包器按路由组生成独立的客户端图。样式和语言包沿用同一条分界线。另在已有的按路由报告上加预算，再加旅程计时。

### 目标

基线是审计记录的历史值。目标暂按方法估算，WP0 在当前构建上重测后写入预算文件，届时可调整数值，不调整方法。

| 编号 | 目标                                                          | 基线（来源）                                                                                   | 目标                                                                                                  | 验收证据                                                  |
| ---- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| G1   | 公开页面不含应用运行时的静态闭包                              | `/share/view` 初始 267 个 JS、6.23 MiB gzip（2026-11-08 导出）                                 | 闭包门禁为 0 条违规；`/share/view`、`/status`、两个回调的初始 JS gzip 写入预算，预估在基线的 25% 以内 | 公开入口闭包门禁（§4.1）＋ `bundle-size.json` 的 `routes` |
| G2   | 状态站只带状态页自己的资产                                    | 公网冷访 267 个 JS、6.41 MiB 编码（2026-12-01）                                                | `status-asset-manifest.json` 的 JS 总量写入预算，不再包含应用运行时 chunk                             | `build-status-site.mjs` 输出清单＋闭包门禁                |
| G3   | 分享页暖返回不再有长任务                                      | 最长任务 172–204 ms（公网，Chrome 147，2026-12-01）                                            | 不降速时 3 次中位数 ≤ 100 ms；在 §4.4 的降速条件下比 WP0 基线至少降低 50%                             | 旅程计时 `share-warm`（§4.4）                             |
| G4   | 分享页内联 Flight 不再重复整张 chunk 表                       | 约 1.10 MiB 解码；98 条记录重复同一组 211 个映射                                               | 写入预算，预估 ≤ 150 KiB                                                                              | 包体报告新增的 `inlineFlightBytes`                        |
| G5   | 公开页面只带自己的样式；应用样式移出专属功能的 CSS            | 首页 CSS 两份，合计 794 KiB 原始、101 KiB gzip                                                 | 公开组 CSS gzip 写入预算，预估 ≤ 30 KiB；应用组 CSS 的数值以 WP0 构成测量为准                         | 报告的 `initialCssGzip`                                   |
| G6   | 公开页面只加载自己的文案；Web 字典不带 CLI 和文档站的命名空间 | 访客分享加载完整字典，en 0.94 MiB gzip；16 个命名空间（27 KiB gzip）只有 CLI、文档站或无人使用 | 分享页的作用域字典不超过完整字典的 10%；Web 字典去掉这 16 个命名空间                                  | 作用域测试（§4.3）＋ `i18n:build:check`                   |
| G7   | CI 能拦住单一路由的回归，旅程有计时                           | 只有整包报告，现已补上按路由测量（`6f9f71f6ea`）                                               | 预算文件覆盖公开组与应用组的代表路由；5 条旅程每夜出计时，超出基线中位数 20% 时标红                   | `report.yml` 的报告评论＋旅程产物                         |
| G8   | 应用路由不退化                                                | 已解锁聊天的输入框可交互时间，WP0 测定                                                         | 结构改动后回退不超过 5%                                                                               | 旅程计时 `chat-unlocked`                                  |

### 范围与非目标

- ✅ 范围内：
  - 路由组分层；
  - 公开组的布局、样式和文案作用域；
  - 模块分类器支持布局组；
  - 包体报告加预算、内联 Flight 测量和公开入口闭包门禁；
  - 旅程计时套件；
  - 自托管分享导入入口（按 Q1 的结论）；
  - 404 行为（按 Q2 的结论）。
- ⏭️ 推迟（与本方案兼容）：
  - Tauri 小窗口路由（`/pet-overlay`、`/island`、`/tray-panel` 等）移入第三个 `(window)` 组。它们和公开组的情况相同，但读本地磁盘，收益要用桌面冷启动来衡量，放到下一轮。
  - 应用组内部的延迟加载（§4.5）。依赖 WP0 的 Analyzer 结果，本方案只定方法和门槛。
  - 应用内字典分成核心和延后两段（Q4）。依赖旅程计时证明字典等待仍在关键路径上。
- ❌ 不做：
  - 用户侧 Web Vitals 的 SLO 和告警。ADR-0259 已定为只报告 p75 与良好占比，本方案只用实验室计时。
  - 为公开页面单独做一个 Next 应用或另一份构建。理由见 §3 的方案 C。
  - 修改 `output: "export"`、`trailingSlash` 或任何 URL。

## 2. 共享成本来自根布局的静态客户端边界

### 证据

| 结论                                                                                                                                                                              | 状态               | 来源                                                                                                                                          | 核验方式                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| 根布局静态引用 `AppRuntime`、`PlatformShell`、`SurfaceAvailabilityBoundary` 和 `globals.css`                                                                                      | 已确认             | [`app/layout.tsx`](../../app/layout.tsx)                                                                                                      | 读源码                                          |
| `AppRuntime` 有 103 条静态导入（全部初始化器、宿主组件和 Provider），按路由在运行时选分支                                                                                         | 已确认             | [`components/runtime/app-runtime.tsx`](../../components/runtime/app-runtime.tsx)                                                              | `rg -c '^import'`                               |
| 公开文档（状态页、两个回调）在运行时走 `PublicDocumentLocaleGate`，不读设置；分享访客走 `AccountGate` 的 `guestView`                                                              | 已确认             | [`lightweight-route-shell.tsx`](../../components/runtime/lightweight-route-shell.tsx)、ADR-0037                                               | 读源码                                          |
| 七条路由共享 251 个 JS，占首页 gzip 的 97.4%；首页 CSS 794 KiB 原始、101 KiB gzip                                                                                                 | 已确认（历史产物） | 审计账本「路由 JavaScript 和浏览器证据」                                                                                                      | 2026-11-08 导出，WP0 重测                       |
| 分享页 HTML 约 1.18 MB 解码，其中 111 条 Flight 客户端引用约 1.04 MB，98 条重复同一组 211 个 chunk                                                                                | 已确认（历史产物） | 审计账本「公网分享热访有 CPU 负担」                                                                                                           | 公网样本，WP0 在本地导出复测                    |
| 第 16、18 项的主因是根布局的客户端引用表和脚本求值；Flight 和求值各占多少毫秒尚未分摊                                                                                             | 推断               | 同上；账本写明需要 CPU trace                                                                                                                  | WP0 采 trace                                    |
| Next 16.4.5 的路由组不改 URL；只有在多个根布局之间导航才会整页加载；`global-not-found` 仍是实验特性                                                                               | 已确认             | Next.js 16.4.5 文档：route-groups、layout、not-found                                                                                          | context7，2026-12-03                            |
| 模块分类器用路由组括号里的名字当子系统名：`app/(app)/settings/…` 会被归到子系统 `app`                                                                                             | 已确认             | [`scripts/gates/lib/subsystems.mjs`](../../scripts/gates/lib/subsystems.mjs) 及测试「route groups name the subsystem inside the parentheses」 | 读源码和测试                                    |
| 根 `not-found.tsx` 有意画在桌面外壳里（标题栏、侧栏、状态栏）                                                                                                                     | 已确认             | [`app/not-found.tsx`](../../app/not-found.tsx) 文件头注释                                                                                     | 读源码                                          |
| 自托管部署的登录用户在 `/share/view` 走完整运行时，可以把分享导入自己的账户                                                                                                       | 已确认             | ADR-0037「The anonymous visitor」；`AccountGate guestView` 注释                                                                               | 读源码与 ADR                                    |
| 完整字典：en 3,648,847 B / 990,376 B gzip，zh-CN 3,556,049 B / 1,067,893 B gzip；218 个顶层命名空间，`settings` 占 617 KiB 原始、197 KiB gzip                                     | 已确认             | `i18n/messages/{en,zh-CN}.json`                                                                                                               | `gzip -c \| wc -c` 与 Node 统计                 |
| 4,956 处 `useTranslations("<ns>")` 字面量调用，80 处无命名空间调用，8 处非字面量调用                                                                                              | 已确认             | `app`、`components`、`hooks`、`lib`（不含测试）                                                                                               | `rg -o` 计数                                    |
| 16 个命名空间在应用代码里没有引用：`cli*` 由 CLI TUI 读取，`docsSite`、`themeToggle`、`localeSwitcher` 由文档站读取，`a2uiGenerator`、`routingFallback`、`tauriDemo` 未找到使用者 | 已确认             | `cli/src/tui/i18n.tsx`、`docs/components/*`                                                                                                   | `rg` 逐个查找                                   |
| `globals.css` 源文件 228,935 B、5,919 行、48 个 `@keyframes`，含移动启动屏、灵动岛、配对雷达、浏览器进度等功能专属样式，并全局导入 KaTeX CSS                                      | 已确认             | [`app/globals.css`](../../app/globals.css)                                                                                                    | 读源码                                          |
| xyflow（6 处）、xterm（2 处）、react-grid-layout（1 处）的 CSS 由组件导入；首页两份 CSS 的具体来源尚未确定                                                                        | 已确认 / 待定      | `rg 'import ".*\.css"'`                                                                                                                       | WP0 用构建产物定位                              |
| 包体报告已能按路由测量首屏 JS 和 CSS、共享集合和预缓存，并拒绝比较不同变体的构建                                                                                                  | 已确认             | [`scripts/ci/report/bundle.mjs`](../../scripts/ci/report/bundle.mjs)（`measureRoutes`、`initialAssets`、`diffRoutes`、`sameBuildKind`）       | `node --test scripts/ci/report/bundle.test.mjs` |

### 当前结构

```mermaid
flowchart TD
  Root["app/layout.tsx（服务端）"] --> AR["AppRuntime（客户端，103 条导入）"]
  Root --> PS["PlatformShell（客户端）"]
  AR -->|运行时分支| Full["完整运行时：账户、设置、插件、初始化器"]
  AR -->|运行时分支| Pub["公开文档门：/status、OAuth 回调"]
  AR -->|运行时分支| Guest["访客外壳：/share/view"]
  AR -->|运行时分支| Win["轻量窗口：/pet-overlay 等"]
  Bundler["webpack 静态图"] -.->|看不到运行时分支| AR
  Bundler -.-> Every["每个导出页面：同一组 251 个初始 JS ＋ 同一张客户端引用表"]
```

> 图 1：分支在运行时，打包图在构建时，所以公开页面挂载得少，下载的却和应用页面一样多。

### 必须保持的约束

- URL、导出文件名（`status.html`、`share/view.html` 等）和 `trailingSlash: false` 不变。分享链接、状态 Worker 和 Pages worker 都依赖它们。
- 启动恢复内联脚本和 `BOOT_SCRIPT` 在所有路由的 `<head>` 中照常最先执行，构建身份 `<meta name="cognia-build">` 照常写在每个页面（`assert-tauri-frontend.mjs` 读取它）。
- 应用路由的门禁顺序不变：账户、恢复、云登录、引导、壳层。`AppRuntime` 内部不改。
- 公开页面不打开应用数据库或账户库。分享页「匿名访客」E2E 已有这条断言。
- 第 21 项的修复保留：公开文档不等设置、只加载自己的文案作用域。

## 3. 推荐精简根布局加路由组：由打包器保证分界，应用路由不多一次往返

### 方案对比

| 方案 | 做法                                                                                                          | 好处                                                                                                                              | 代价与风险                                                                                        | 结论                         |
| ---- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------- |
| A    | 精简的共享根布局，下设 `app/(app)/layout.tsx`（挂 `AppRuntime`、`PlatformShell`）和 `app/(public)/layout.tsx` | 每个路由组一张独立的客户端图，打包器保证分界；同一个根布局下跨组导航仍是软导航；公开组可以有自己的样式表；应用路由的 chunk 图不变 | 移动 58 个路由目录；分类器要识别布局组；路径引用要批量更新；共享工作区里冲突面大                  | ✅ 推荐                      |
| A′   | 去掉顶层布局，两个路由组各自做根布局                                                                          | 公开组连根布局都独立                                                                                                              | 跨组导航变成整页加载（例如回调完成后回到 `/`）；404 必须用实验性的 `global-not-found`             | 否：多出的约束换来的收益太小 |
| B    | 根布局按路径名用 `dynamic()` 加载 `AppRuntime` 和 `PlatformShell`                                             | 不移动目录                                                                                                                        | 应用路由多一次串行 chunk 请求；启动门禁顺序和预渲染 HTML 都改变；分界由运行时判断，没有构建期保证 | 否                           |
| C    | 为公开页面单独做一个 Next 应用或另一份静态导出                                                                | 隔离最彻底                                                                                                                        | 两套构建、身份、预缓存和部署；组件和文案重复维护；状态站和分享站的流水线都要重做                  | 否                           |
| D    | 只把 `AppRuntime` 内部的宿主组件改为延迟加载                                                                  | 所有路由都受益                                                                                                                    | 公开页面仍然带着运行时核心和全部 Provider，第 16 项基本不变                                       | 作为 §4.5 的补充，不替代 A   |

### 目标结构

```mermaid
flowchart TD
  Root["app/layout.tsx：html、启动脚本、构建身份、theme.css"] --> AppG["app/(app)/layout.tsx：AppRuntime ＋ PlatformShell ＋ globals.css"]
  Root --> PubG["app/(public)/layout.tsx：ThemeProvider ＋ PublicDocumentLocaleGate ＋ public.css"]
  AppG --> AppRoutes["/、/settings、/workflows……（其余 54 个目录）"]
  PubG --> PubRoutes["/share/view、/status、/logto/callback、/plugin-auth/callback"]
  Gate["公开入口闭包门禁"] -.->|禁止到达| AR2["components/runtime/app-runtime.tsx、components/shell/**"]
  PubRoutes -.-> Gate
```

> 图 2：运行时分界变成目录分界，再由一个门禁守住「公开入口到不了应用运行时」。

### 关键决策与理由

| 决策               | 选择                                                                                              | 理由                                                                                   | 代价                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 分界机制           | 路由组下的嵌套布局，共享一个精简根布局                                                            | 打包器按布局树生成客户端引用，分界在构建期确定；共享根布局保证软导航，也不需要实验特性 | 目录移动一次性完成                                                                        |
| 公开组包含哪些路由 | `/share/view`、`/status`、`/logto/callback`、`/plugin-auth/callback`                              | 这四条已经不读设置或可以不读设置，第 21 项已为三条建好公开文档门                       | `/share/view` 的自托管导入要另找入口（Q1）                                                |
| 根布局保留什么     | `<html>`/`<body>`、启动恢复脚本、`BOOT_SCRIPT`、构建身份元数据、`WebVitalsReporter`、主题变量 CSS | 这些在所有页面都必须最先生效，体积小                                                   | `WebVitalsReporter` 是客户端组件，但只依赖 `next/web-vitals` 和一个 store，由闭包门禁核对 |
| 守住分界           | 新增源码级闭包门禁，复用 `scripts/gates/convergence/counter.mjs` 的导入解析                       | 不依赖构建产物，PR 内秒级完成；比 Next 内部的客户端引用清单格式稳定                    | 动态 `import()` 不算违规（它们就是加载边界），门禁需要写明这条                            |
| 路由移动方式       | 一次原子提交：`git mv`、路径更新、分类器修改一起提交                                              | 中间状态无法通过模块门禁和测试                                                         | 要选在共享工作区比较空闲的时段，并提前通知                                                |

## 4. 各项设计

### 4.1 路由组与布局契约（第 11、12、16、18 项）

**目录布局**

```text
app/
  layout.tsx            精简根布局（服务端组件）
  theme.css             从 globals.css 拆出的主题变量和基础层，两个组都依赖它
  not-found.tsx         按 Q2 处理
  global-error.tsx      不变（自带 html 和样式）
  manifest.ts favicon.ico apple-icon.png sw.ts   留在根下（见下文）
  (app)/
    layout.tsx          AppRuntime ＋ PlatformShell ＋ SurfaceAvailabilityBoundary ＋ globals.css
    loading.tsx error.tsx page.tsx route-body*.tsx …（原样移入）
    settings/ workflows/ share-target/ _platform/ … （其余 54 个目录）
    (mobile-onboard)/   原样移入，嵌套路由组
  (public)/
    layout.tsx          ThemeProvider ＋ PublicDocumentLocaleGate ＋ FullMessagesGate（作用域字典）＋ TooltipProvider ＋ public.css
    error.tsx           复用 ErrorPage，在本组的本地化门之内渲染
    share/view/  status/  logto/callback/  plugin-auth/callback/
```

`manifest.ts`、`favicon.ico`、`apple-icon.png` 是 Next 的元数据约定文件，必须留在 `app/` 根下；`sw.ts` 是 `next.config.ts` 里 Serwist 配置指定的入口，路径不动最省事。WP3 逐个确认其余文件可以移动；不能移动的留在根下，并写进闭包门禁的豁免说明。

**布局契约**

- 精简根布局只做 §3 表中列出的事。任何客户端组件进入根布局，都要先通过闭包门禁。
- `(app)/layout.tsx` 的渲染结果要与现在的根布局主体完全一致，即 `AppRuntime shell={<PlatformShell>…}` 包着 children。`AppRuntime` 里的公开文档分支和访客分支在迁移后不会再被命中，按删除死代码的规则处理：
  - 公开文档分支（`publicDocumentShell`、`isPublicDocumentRoute`）移到公开组布局；
  - 访客分支 `guestView` 的去留由 Q1 决定；
  - `LightweightRouteShell` 只保留小窗口路由，直到 `(window)` 组落地。
- `(public)/layout.tsx` 复用现有组件：`PublicDocumentLocaleGate`、`FullMessagesGate`（作用域字典）、`ShareGuestShell`（分享页自己的页面布局），不新增 Provider。
- 公开组不挂 `SettingsHydrator`、`AccountStoreInitializer` 或任何初始化器，因此不会打开 Dexie。

**公开入口闭包门禁**（新增 `scripts/gates/check-public-entry-closure.mjs` 及同目录测试）

- 输入：`app/layout.tsx`、`app/(public)/**` 下的 `layout`、`page`、`loading`、`error`、`not-found` 文件。
- 规则：沿静态 `import`、`export … from` 和 `require` 解析（复用 `convergence/counter.mjs` 的 `createContext`、`importsIn`、`resolveModule`）。闭包内不得出现 `components/runtime/app-runtime.tsx`、`components/shell/**`、`components/providers/initializers/**`（`web-vitals-reporter.tsx` 除外）、`stores/settings/**`、`lib/db/**`。动态 `import()` 不展开。
- 输出：违规时打印完整导入链，与审计里的追踪格式一致。
- 接入：放进 `package.json` 的 gate 脚本组，与 `audit:modules` 一起在 PR 运行。

**模块分类器**：在 [`subsystems.mjs`](../../scripts/gates/lib/subsystems.mjs) 里把 `(app)` 和 `(public)` 声明为布局组，分类时跳过它们，取下一段作为子系统（`app/(app)/settings/page.tsx` 仍归 `settings`）。`(mobile-onboard)` 这类具名路由组保持现有规则。测试同时覆盖两种组。

**路径引用**：16 个文件使用 `@/app/…` 导入，28 个脚本、测试或 CI 文件写了 `app/…` 路径，WP3 全部更新，并删掉指向旧位置的说明。

**作用**：

- 第 16 项：公开页面的客户端引用表只剩本组模块。
- 第 18 项：暖返回时需要求值的脚本大幅减少。
- 第 12 项：状态站沿用 `build-status-site.mjs` 的闭包复制，自然只拿到状态页自己的资产。
- 三项的数值都由 §4.4 的预算和旅程计时验收。

### 4.2 公开入口的样式表（第 15 项）

- **拆主题层**：把 `globals.css` 里的 `@theme`、`@custom-variant dark` 和主题变量的基础层拆到 `app/theme.css`，由根布局导入。两个组共享同一套 oklch 变量，自定义主题的 `BOOT_SCRIPT` 照常生效。
- **公开组单独的 Tailwind 入口**：`app/(public)/public.css` 用 `@import "tailwindcss" source(none)` 关闭自动扫描，再用 `@source` 只列公开组实际用到的目录：`app/(public)`、`components/share`、`components/status`、`components/ui`，以及第 4.1 节闭包门禁算出的其余目录。门禁同时核对 `@source` 是否覆盖了闭包内全部 `.tsx` 文件所在的目录，避免漏扫后样式缺失。
- **应用组移走专属功能的 CSS**：WP0 先按来源拆分构成（Tailwind 工具类、`globals.css` 手写部分、KaTeX、shadcn、typeset、组件导入的 CSS），再动手：
  - KaTeX CSS 改由数学渲染组件导入，随它的 chunk 加载；
  - 灵动岛、配对雷达、浏览器进度等只在某个组件里用的 `@keyframes` 和规则，搬到组件同目录的 CSS 文件，由该组件导入；
  - 启动屏（`mboot-*`、`boot-*`）留在全局，因为它们必须在任何 chunk 之前可用。
- **CSS 顺序**：组件导入的 CSS 由 Next 按 chunk 拆分，加载顺序可能和全局文件不同。搬出去的规则只能用组件自己的类名，不得覆盖全局选择器。WP5 的视觉检查覆盖搬动过的每个组件（已有的 Storybook 质量选择加 Playwright 截图）。

### 4.3 语言包分域（第 20 项）

- **公开组作用域**：在 `i18n/route-messages.ts` 的 `ROUTE_SCOPES` 里加 `publicShare`，与已有的 `publicStatus`、`logtoCallback`、`pluginAuthCallback` 并列，加载分享查看页和 `components/share/**` 用到的命名空间。
- **作用域完整性测试**：新增 `i18n/route-scope-coverage.test.ts`。对每个作用域，沿 §4.1 门禁的导入闭包收集 `useTranslations("<ns>")` 和 `getTranslations` 的字面量命名空间，断言都在该作用域内；闭包里出现无命名空间或非字面量调用时，测试失败。这样新增文案不会在公开页面上显示成键名。
- **Web 字典去掉非 Web 命名空间**（2026-12-03 决定延后，见 §12）：
  - 实测与原设想不符：`cliHandoff` 有 Web 使用者，文档站读的是聚合字典里的 `docsSite`，`a2uiGenerator` 由 `lib/a2ui/app-generator/localization.ts` 直接读分片源。真正只属于 CLI 的 `cliFiles`、`cliHostState`、`cliUi*` 约 25 KB gzip，占完整字典的 2.7%。
  - 与 Q4 用同一标准：WP7 显示已解锁冷启动的字典门可见时长超过 200 ms 时再做。做的时候要选定是提交一对 Web 聚合文件，还是构建时生成。
  - 无人使用的 `themeToggle`、`localeSwitcher`、`routingFallback`、`tauriDemo` 已删除（0769811a8e）。
- **应用内分段（Q4，按条件进行）**：`42b4361c92` 已让完整字典和账户、设置屏并行下载。只有旅程计时显示已解锁冷启动仍在等字典，才进入第二段，否则不做。第二段的做法：
  - 按旅程探针记录的命名空间分成核心和延后两段；
  - 先消除 80 处无命名空间的 `useTranslations()` 调用，否则任何组件都可能访问到延后段；
  - 设置这类大命名空间（`settings` 占 197 KiB gzip）由路由级的门等待。

### 4.4 预算与旅程验收（第 35 项）

**静态预算**（WP1 已实现）：`scripts/ci/report/budgets.json` 由 `bundle.mjs` 读取，判定结果写进 `bundle-size.json` 的 `budget` 字段，`render.mjs` 把它写进报告评论的「Budgets」小节。

```json
{
  "mode": "warn",
  "build": { "variant": "web", "e2e": false },
  "routes": {
    "/share/view": { "jsGzipBytes": null, "cssGzipBytes": null, "inlineFlightBytes": null },
    "/": { "jsGzipBytes": null, "cssGzipBytes": null, "inlineFlightBytes": null }
  },
  "precache": { "entries": null, "totalBytes": null }
}
```

- **覆盖范围**：公开组全部四条路由，应用组取 `/`、`/settings`、`/workflows`，避免每加一条路由都要改预算。测试要求 `app/(public)` 下的每个页面都有预算行。
- **数值来源**：`null` 表示尚未校准，照常测量、写进报告，但永不判定超标；WP0 用当前构建的测量值加 10% 余量填入。不用 0 占位，因为 0 会让每条路由都报超标。
- **字段定义**（与测量结果的键同名）：
  - `jsGzipBytes` 和 `cssGzipBytes` 沿用 `initialAssets` 的定义：页面 HTML 直接引用的脚本（不含 `noModule`）和样式，逐文件 gzip 默认级别。
  - `inlineFlightBytes` 是新增字段：HTML 中 `self.__next_f.push` 的数据块按 UTF-8、二进制块按 base64 解码后的总字节数；引导项和表单状态项不计。
  - `precache` 读 `verifyExportPrecache` 的 `entries` 和 `totalBytes`。
- **判定**：
  - 超出预算时，`mode: "warn"` 在报告里列出超出多少，`mode: "enforce"` 让 `Measure bundle size` 步骤失败（转换时机见 Q3）；
  - 预算所列的路由或预缓存在导出里不存在时也算超标，避免预算悄悄过期；
  - 构建变体与 `build` 不同（Capacitor 导出、E2E 导出）时整个跳过；
  - 预算文件没列的路由只测量，不判定；
  - 未知指标名直接报错，拼写错误不会让预算悄悄失效。

**旅程计时**：新增 `tests/e2e/performance/journeys.perf.spec.ts`，作为单独的 Playwright 项目 `perf`，只在 Chromium 下跑静态导出（`PLAYWRIGHT_STATIC=1`）。每条旅程跑 3 次取中位数，产物写入 `perf-journeys.json` 并上传。

| 旅程                | 起点                                   | 终点（可观察）                               | 记录                               |
| ------------------- | -------------------------------------- | -------------------------------------------- | ---------------------------------- |
| `share-cold`        | 新上下文打开无效分享链接               | 「This link is no longer available」标题可见 | 终点时间、最长任务、初始脚本数     |
| `share-warm`        | 同一上下文先跳到空白页，再返回         | 同上                                         | 终点时间、最长任务                 |
| `status-cold`       | 新上下文打开 `/status`（使用状态夹具） | 状态摘要可见                                 | 终点时间、最长任务                 |
| `chat-unlocked`     | 已建账户并解锁，打开 `/`               | 输入框可编辑且能提交（Anthropic mock）       | 终点时间、最长任务、字典门可见时长 |
| `soft-nav-settings` | 从聊天点进设置                         | 设置首屏可交互                               | 导航耗时                           |

- **测量方式**：
  - 最长任务用 `PerformanceObserver('longtask')`；
  - 字典门可见时长用 `FullMessagesGate` 的 fallback 出现和消失时间；
  - 计时用 CDP 固定 CPU 降速（4x）和网络条件（10 Mbps、40 ms），与审计的限速样本一致。
- **运行时机**：计时有噪声，不进 PR 门禁。新增每夜工作流 `perf-journeys.yml`，与上一次成功运行的中位数比较，超出 20% 时在报告中标红，并保留 30 天产物。
- **账户和夹具**：沿用现有 E2E 账户种子和 Anthropic mock（`tests/e2e/web/standalone-chat.spec.ts` 的做法），不引入真实 Provider。

### 4.5 应用组的共享集合（第 11 项的应用路由部分，按条件进行）

- **前提**：路由组拆分对应用路由的初始图没有影响。这部分只在 WP0 的 Analyzer 显示 `AppRuntime` 或 `PlatformShell` 的静态闭包里有大块、且通常不渲染的宿主时进行。候选是平时渲染为 null、收到请求才显示的组件，例如插件模态根、外发确认、问题报告和团队门禁弹窗。
- **做法**：
  - 每个候选拆成两部分：常驻的请求监听（体积很小）和按需 `dynamic()` 加载的界面；
  - 已有的启动能力注册（`lib/boot/capabilities.ts`）能表达依赖时直接复用，不再新造机制。
- **验收**：`/` 的 `initialJsGzip` 下降，`chat-unlocked` 不退化（G8）。逐个宿主地改，每次只改一个边界，收益不混在一起。

## 5. 失败、兼容与恢复

| 情况                                        | 如何发现                                                    | 行为                                              | 恢复                                             | 测试                                                                 |
| ------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------- |
| 迁移后导出文件名变化                        | WP3 对比迁移前后 `out/**/*.html` 列表                       | 列表必须完全相同                                  | 修正路由组位置                                   | 新增 `scripts/build/export-routes.test.mjs` 固定公开路由的导出文件名 |
| 公开页面误引入应用模块                      | 闭包门禁                                                    | PR 失败并打印导入链                               | 改为动态导入，或移出闭包                         | 门禁自测（正例、反例）                                               |
| 公开页面文案缺失                            | 作用域完整性测试；运行时 next-intl 显示键名                 | PR 失败                                           | 把命名空间加进作用域                             | `route-scope-coverage.test.ts`                                       |
| 公开样式漏扫                                | `@source` 覆盖检查；截图对比                                | PR 失败或截图差异                                 | 补 `@source` 目录                                | `public-share-quality.spec.ts` 截图、状态页截图                      |
| 自托管登录用户在 `/share/view` 失去导入能力 | 现有导入 E2E                                                | 按 Q1 的结论提供入口                              | 见 Q1                                            | 改写 `tests/e2e/share/` 的导入用例                                   |
| 原生壳中访问未知路由                        | Tauri 壳打开未知深链                                        | 按 Q2 的结论                                      | 见 Q2                                            | `tests/e2e/tauri/` 加 404 用例（Q2 选 a 时）                         |
| 旧 HTML 引用旧 chunk                        | 边缘合同（`0b4558bfdd`）：文档重新验证，缺失文件返回 404    | 新 HTML 引用新 chunk；内容寻址的旧 chunk 不受影响 | 无需处理                                         | `web-edge-contract.test.mjs`                                         |
| 状态站资产清单变化                          | `build-status-site.mjs` 输出的 `status-asset-manifest.json` | 文件变少                                          | 状态 Worker 按清单部署                           | 状态站构建的现有测试，加 G2 预算                                     |
| 共享工作区并发编辑 `app/`                   | 移动前用 `git status -- app` 检查他人的未提交改动           | 有冲突时推迟移动                                  | 移动脚本可重放（目录映射表），在新的 HEAD 上重跑 | WP3 交付可重放的移动脚本                                             |
| 预算误报（测量抖动）                        | 静态预算是确定的字节数，不会抖动；旅程计时有噪声            | 计时只标红、不阻断                                | 调整基线                                         | 旅程计时只进每夜任务                                                 |

各宿主没有数据或协议变化：Web、Tauri 和 Capacitor 读同一份 `out/`，URL 和文件名不变，没有旧客户端兼容问题。

## 6. 安全与隐私

| 边界                   | 控制                                                                            | 证据                                                             |
| ---------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 公网访客（分享、状态） | 公开组不挂账户和设置初始化器，不打开 IndexedDB；能力只会比现在少                | 分享页「匿名访客」E2E 已断言没有账户库，WP3 为状态页补同样的断言 |
| OAuth 回调             | 回调页的校验逻辑（`readValidatedLogtoCallback` 等）不改，只换布局               | 现有 `page.test.tsx`                                             |
| 自托管导入（Q1）       | 导入仍在应用组内、账户已解锁时进行，分享密钥只在 URL 片段里传递，不进服务器日志 | 导入 E2E                                                         |

本方案不新增外发请求、密钥或模型调用，PII 门不涉及。

## 7. 可观测性

| 信号                                                                                   | 维度                                 | 阈值                       | 处理                                   |
| -------------------------------------------------------------------------------------- | ------------------------------------ | -------------------------- | -------------------------------------- |
| `bundle-size.json` 的 `routes[*].initialJsGzip`、`initialCssGzip`、`inlineFlightBytes` | 路由（有限集合）、构建变体           | `budgets.json`             | 报告评论标红；`enforce` 模式下 CI 失败 |
| `bundle-size.json` 的 `precache`                                                       | 条目数、字节数                       | `budgets.json`             | 同上                                   |
| `perf-journeys.json`                                                                   | 旅程名（5 个）、指标名               | 超出上次成功运行中位数 20% | 每夜报告标红，由前端性能负责人排查     |
| Web Vitals p75                                                                         | 路由、版本（第 33、34 项已修好归属） | 不设阈值（ADR-0259）       | 只用于对照实验室结论                   |

所有维度都是固定的有限集合，不含用户内容。

## 8. 分阶段上线与回退

| 阶段           | 前提                                      | 改动                                                                                  | 验证                                                          | 中止与回退                               |
| -------------- | ----------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------- |
| 0 基线         | 有空间的 CI 运行器（`build` 作业）        | 只做测量：Analyzer、CSS 构成、Flight 字节、暖返回 CPU trace，写回审计账本             | 数字可以复现，并绑定构建身份                                  | 不涉及                                   |
| 1 预算与计时   | 阶段 0                                    | `budgets.json`（`warn`）、`inlineFlightBytes`、旅程套件、每夜工作流                   | 报告评论出现路由表和预算结果                                  | 还原提交                                 |
| 2 分类器与门禁 | 无                                        | 分类器识别布局组；闭包门禁先以 `app/layout.tsx` 为入口运行，只报告                    | `node --test scripts/gates/lib/subsystems.test.mjs`、门禁自测 | 还原提交                                 |
| 3 路由组拆分   | 阶段 2；Q1、Q2 已决定；共享工作区空闲     | 一次原子提交                                                                          | §9 全部检查；导出文件列表不变                                 | 还原这一个提交即可完整回退，没有数据写入 |
| 4 样式与字典   | 阶段 3                                    | `public.css`、主题层、搬出功能 CSS；`publicShare` 作用域；Web 字典去掉非 Web 命名空间 | 截图、作用域测试、`i18n:build:check`                          | 逐个还原                                 |
| 5 转为阻断     | 阶段 1 运行满 Q3 规定的期限，期间没有误报 | `mode: "enforce"`                                                                     | 故意超预算的 PR 应失败                                        | 改回 `warn`                              |
| 6 按条件进行   | 阶段 0 和阶段 1 的数据                    | §4.5 宿主延迟加载；Q4 字典分段                                                        | G8 不退化                                                     | 逐个还原                                 |

阶段 3 不加功能开关：路由组决定的是打包器的静态图，运行时开关改变不了它。回退靠还原提交，因为没有数据写入，回退没有副作用。

## 9. 验证与验收

### 行为契约

```text
Given 一份 NEXT_PUBLIC_E2E 关闭的生产静态导出
When  读取 /share/view、/status、/logto/callback、/plugin-auth/callback 的 HTML
Then  初始脚本和内联 Flight 中不出现 AppRuntime 静态闭包里的任何 chunk
And   各项字节数不超过 budgets.json

Given 一个从没打开过 Cognia 的浏览器
When  打开公网分享链接，然后跳到空白页再返回
Then  分享正文或错误标题可见，且不降速时暖返回的最长任务中位数不超过 100 ms
And   浏览器里没有任何 Cognia 的 IndexedDB 数据库

Given 一个已建账户并解锁的会话
When  打开 / 并从聊天软导航进设置
Then  输入框可交互的时间和设置首屏时间都不比阶段 0 基线差 5% 以上
```

### 测试矩阵

| 层级 | 契约                                            | 命令                                                                                                                                                                     | 要求                      |
| ---- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------- |
| 门禁 | 公开入口闭包                                    | `node scripts/gates/check-public-entry-closure.mjs`（WP2 加入 `package.json`）                                                                                           | 0 条违规                  |
| 门禁 | 布局组分类                                      | `node --test scripts/gates/lib/subsystems.test.mjs`、`pnpm audit:modules`                                                                                                | 通过；没有新增基线条目    |
| 单元 | 作用域完整性、导出文件名、预算判定、Flight 测量 | `pnpm test -- i18n/route-scope-coverage.test.ts`、`node --test scripts/build/export-routes.test.mjs scripts/ci/report/bundle.test.mjs scripts/ci/report/render.test.mjs` | 通过                      |
| 单元 | 公开布局与迁移后的应用布局                      | `app/(public)/layout.test.tsx`、`app/(app)/layout.test.tsx`（同目录）                                                                                                    | 通过                      |
| i18n | 字典生成与键一致性                              | `pnpm i18n:build:check`、`pnpm lint:i18n`                                                                                                                                | 通过                      |
| E2E  | 分享访客、自托管导入、状态页、回调              | `pnpm test:e2e:build && pnpm test:e2e:static -- tests/e2e/share tests/e2e/web/pwa-install.spec.ts`                                                                       | 通过                      |
| E2E  | 旅程计时                                        | `PLAYWRIGHT_STATIC=1 pnpm exec playwright test --project=perf`                                                                                                           | 产出 `perf-journeys.json` |
| 构建 | 静态导出、预缓存、Tauri 前端身份                | `pnpm build`（触发 `postbuild` 的预缓存校验）、`pnpm tauri:frontend:check`                                                                                               | 通过                      |
| 构建 | 状态站                                          | `node scripts/build/build-status-site.mjs --no-crawl --dest <tmp>`                                                                                                       | 清单只含状态页资产        |
| 原生 | Tauri 主窗口、小窗口、深链；Capacitor 启动      | `pnpm tauri dev` 手动冒烟；`pnpm mobile:sync` 后真机冒烟                                                                                                                 | 与迁移前行为一致          |

### 本地无法验证的部分

- 生产构建需要较大的磁盘空间，阶段 0 和阶段 3 的字节数以 CI `build` 作业的产物为准。
- Tauri 和 Capacitor 的真机冒烟要在桌面和手机上手动完成。
- 公网分享站和状态站的实际部署要分别重新发布后，用审计的公网脚本复测（G1–G4）。

## 10. 工作包、依赖与风险

### 工作包

| 包  | 交付                                                                                                      | 依赖        | 负责角色   | 验证                                             | 回退         |
| --- | --------------------------------------------------------------------------------------------------------- | ----------- | ---------- | ------------------------------------------------ | ------------ |
| WP0 | 当前构建的基线：Analyzer 最大共享块的导入来源、CSS 构成、Flight 字节、暖返回 CPU trace，写回审计账本      | 无          | 前端性能   | 数字绑定构建身份，可复现                         | 不涉及       |
| WP1 | `budgets.json`、`inlineFlightBytes`、报告渲染、`warn` 模式接入 CI                                         | WP0         | CI 与发布  | `bundle.test.mjs`、`render.test.mjs`；报告评论   | 还原         |
| WP2 | 分类器识别布局组；公开入口闭包门禁                                                                        | 无          | 前端运行时 | 门禁自测、`audit:modules`                        | 还原         |
| WP3 | 路由组拆分：精简根布局、`(app)`、`(public)`、路径更新、`AppRuntime` 死分支清理、404 按 Q2、导出文件名测试 | WP2；Q1、Q2 | 前端运行时 | §9 全部                                          | 还原单个提交 |
| WP4 | 自托管分享导入入口（按 Q1）                                                                               | WP3         | 分享子系统 | 导入 E2E；ADR-0037 中英文更新                    | 还原         |
| WP5 | `theme.css`、`public.css`、功能 CSS 搬迁、KaTeX 按需                                                      | WP3、WP0    | 前端运行时 | 截图、`@source` 覆盖检查、G5 预算                | 逐个还原     |
| WP6 | `publicShare` 作用域、作用域完整性测试、Web 字典去掉非 Web 命名空间、删除无人使用的命名空间               | WP3         | i18n 维护  | `i18n:build:check`、作用域测试、CLI 与文档站构建 | 还原         |
| WP7 | 旅程计时套件和每夜工作流                                                                                  | WP0         | CI 与发布  | 首次产物与 WP0 基线对得上                        | 停用工作流   |
| WP8 | 宿主延迟加载（§4.5），逐个边界进行                                                                        | WP0、WP7    | 前端运行时 | `/` 的 `initialJsGzip` 下降，G8 不退化           | 逐个还原     |
| WP9 | 应用内字典分段（Q4 同意后才进行）                                                                         | WP7 的数据  | i18n 维护  | `chat-unlocked` 的字典门时长下降                 | 还原         |

### 风险与缓解

| 风险                                                            | 可能性/影响 | 缓解                                                       | 触发条件/负责角色                    |
| --------------------------------------------------------------- | ----------- | ---------------------------------------------------------- | ------------------------------------ |
| 原子移动与其他会话的改动冲突                                    | 高/中       | 移动脚本按目录映射表可重放；移动前检查 `git status -- app` | 有他人的未提交改动时推迟；前端运行时 |
| Next 的约定文件（`sw.ts`、`manifest.ts`、图标）不能放进路由组   | 中/低       | WP3 逐个确认；不能移动的留在根下并写入门禁豁免             | 构建报错；前端运行时                 |
| 公开页面通过共享组件间接引入运行时                              | 中/中       | 闭包门禁打印导入链；在组件层拆出纯展示部分                 | 门禁失败；分享子系统                 |
| 分享载荷视图（Markdown、代码高亮、数学）本身较重，G1 达不到预估 | 中/中       | 预算按实测设定；重型渲染器沿用现有的动态加载               | WP3 后的实测；前端性能               |
| 搬出的 CSS 改变层叠顺序                                         | 中/低       | 只搬只用组件自己类名的规则；截图覆盖                       | 截图差异；前端运行时                 |

## 11. 待决策与评审记录

### 待决策

- **Q1：自托管部署中，已登录用户在 `/share/view` 的导入入口放在哪里？**
  - 背景：`/share/view` 移入公开组后，不再带完整运行时。ADR-0037 规定，自托管时登录用户打开分享可以导入到自己的账户。
  - 选项：
    - (a) 公开页检测到同源且有本地账户时，显示「在 Cognia 中打开」，软导航到应用组的新路由 `/share/import`，原样带上 `?c=` 和 `#k=`；
    - (b) 公开组在检测到本地账户后，动态加载完整运行时；
    - (c) 取消自托管导入。
  - **已决定 (a)**（2026-12-03）。理由：同一个根布局下跨组导航是软导航，体验接近现在；运行时仍然只在应用组；分界也保持确定。(b) 会把运行时重新带回公开组的可达图；(c) 去掉了一项已有能力。
- **Q2：原生壳（Tauri 无边框窗口）里，未知路由的 404 是否保留应用外壳？**
  - 背景：精简根布局下的 `not-found.tsx` 没有标题栏。无边框窗口没有标题栏就没有拖动和关闭按钮。
  - 选项：
    - (a) Web 上用公开文档样式的 404；原生壳中动态加载 `PlatformShell` 包住 `ErrorPage`；
    - (b) 所有平台都用精简 404，加一个「返回首页」按钮；
    - (c) 用 A′ 的 `global-not-found`。
  - **已决定 (a)**（2026-12-03）。理由：原生壳的窗口控件不能丢；Web 访客的 404 也不必下载整个应用。(c) 依赖实验特性，而且会带来整页加载。
- **Q3：预算何时从提示转为阻断？**
  - 选项：
    - (a) 提示模式运行两周，期间没有误报就转为阻断；
    - (b) 一上线就阻断；
    - (c) 一直只提示。
  - **已决定 (a)**（2026-12-03）。理由：静态字节本身不抖动，但预算余量需要一段时间校准。只提示的预算很快会被忽略。
- **Q4：是否把应用内字典分成核心和延后两段？**
  - 选项：
    - (a) WP7 显示 `chat-unlocked` 的字典门可见时长超过 200 ms 再做；
    - (b) 现在就做；
    - (c) 不做。
  - **已决定 (a)**（2026-12-03），阈值为字典门可见时长 200 ms。理由：预载已经让字典和账户屏并行下载；分段要先消除 80 处无命名空间调用，代价明确，收益还没被证实。
- **Q5：用新 ADR 记录这次结构变化，还是修订 ADR-0068？**
  - **建议新建 ADR-0265（前端路由入口分层）**：它改变了根布局的职责和 ADR-0250 的壳层位置，并修订了 ADR-0037 的访客分支。ADR-0068 的 C3 只涉及启动能力，范围不同。

### 评审记录

| 评审角色       | 结论   | 日期 | 条件/待办   |
| -------------- | ------ | ---- | ----------- |
| 前端运行时     | 待评审 |      |             |
| 分享子系统     | 待评审 |      | Q1          |
| i18n 维护      | 待评审 |      | Q4          |
| CI 与发布      | 待评审 |      | Q3          |
| 部署（状态站） | 待评审 |      | G2 验收方式 |

### 待办

- [ ] 在 CI `build` 作业产物上完成 WP0 基线并写回审计账本 — 负责：前端性能 · 截止：2026-12-10
- [x] Q1–Q4 已决定（2026-12-03）
- [ ] 评审 Q5（新 ADR 或修订 ADR-0068）并记录结论 — 负责：前端运行时 · 截止：2026-12-12
- [x] WP1 预算机制以提示模式接入 CI（2026-12-03，见 §12）
- [ ] WP0 之后用实测值加 10% 填入 `budgets.json` 的上限 — 负责：前端性能 · 截止：WP0 后一周
- [ ] 校准后提示模式运行两周，没有误报就把 `mode` 改为 `enforce`（Q3） — 负责：CI 与发布 · 截止：校准后两周
- [x] WP2 分类器与闭包门禁（2026-12-03，见 §12）
- [x] WP3 路由组拆分（2026-12-03，见 §12）；ADR-0265 随 Q5 的结论再写，ADR-0037 已补充 — 负责：前端运行时 · 截止：2026-12-24
- [x] WP4 自托管分享导入入口 `/share/import`（2026-12-03）
- [ ] WP7 旅程计时首次每夜运行（2026-12-03 决定：等能在本地或 CI 产物上构建静态导出后再做，与 WP0 同批） — 负责：CI 与发布 · 截止：2026-12-24
- [ ] WP5 样式入口拆分（同上，等 WP0 的样式构成数据和截图对比条件） — 负责：前端运行时 · 截止：WP0 后两周
- [ ] Web 字典去掉 CLI 命名空间：WP7 显示字典门超过 200 ms 时再做（2026-12-03 决定） — 负责：i18n 维护

## 12. 实施记录（2026-12-03）

WP2、WP3、WP4 已落地。以下是与 §4 的出入，以及实施时测得的新证据（源码层静态闭包，生产字节仍待 WP0）。

- **只拆路由组不够，分享页还要拆载荷。** 初次闭包探测时，`/share/view` 经 `payload-view` 仍能静态到达 1,371 个文件。WP4 把载荷渲染器改为与 envelope 并行的动态加载，并把端点读取移到不读设置和钥匙串的 `lib/share/default-endpoint.ts`，公开分享页的静态闭包降到 16 个文件。状态页切掉 `lib/tauri` 传输边后从 208 降到 57，两个回调分别降到 20 和 1。
- **`publicShare` 作用域提前到 WP3 交付**（原属 WP6）。公开分享页只带 `share` 文案；载荷就绪后挂在 `FullMessagesGate fullCatalog` 之下，完整字典与 envelope 并行预载。为此把 `components/providers/full-messages-gate.tsx` 列为 `initializers` 壳层的 `api`，分享模块可以直接引用。WP6 剩下的是作用域完整性测试、Web 字典去掉非 Web 命名空间和删除无人使用的命名空间。
- **门禁**：`pnpm audit:public-entry`（`scripts/gates/check-public-entry-closure.mjs`，已登记到 `check:all`）检查根布局、根 404、`global-error` 和 `app/(public)` 下的每个路由文件。`import()` 视为加载边界，`require` 视为静态导入。
- **404 按 Q2**：根 `app/not-found.tsx` 在 Web 上用 `PublicFrame`，在 Tauri 和 Capacitor 中动态加载 `app/(app)/app-frame.tsx`。应用路由里的 `notFound()` 落到 `app/(app)/not-found.tsx`，运行时保持挂载。公开组有自己的 `error.tsx`。未匹配地址没有文案作用域，因此 Web 404 仍加载完整字典，字典到达前不显示内容；可在 WP6 加 `errorPage` 作用域。
- **留在根下的文件**：`layout.tsx`、`not-found.tsx`、`global-error.tsx`、`globals.css`、`typeset.css`、`manifest.ts`、`sw.ts` 和图标。私有目录 `app/_platform/` 不参与路由，也留在根下，其中九个 `@/app/_platform/…` 引用不用改。
- **删除的死代码**：`AccountGate` 的 `guestView` 和「不解锁，直接阅读」、`ShareGuestShell`、`isShareViewerRoute`（以及云登录、引导两道门禁对它的豁免）、`LightweightRouteShell` 的 `publicDocumentShell`，以及文案键 `account.gate.shareGuestHint` 和 `account.gate.shareGuestAction`。
- **模块分类**：布局组 `(app)`、`(public)` 对分类器透明，功能组（如 `(mobile-onboard)`）保留组名。新增的几个框架文件（`app/(app)/{app-frame,layout}`、`app/(public)/{public-frame,layout}`、根 `not-found`）在 `module-ownership.json` 里归 `shell`，不增加 `subsystems` 行数。
- **WP8 的新候选**：10 MB 的 `ide-manifest-validator.generated.cjs` 仍在应用组的静态闭包里，一条链经插件存储，一条经 A2UI 右键菜单到 `hooks-system`。
- **WP1**：`bundle.mjs` 新增 `inlineFlightBytes`、`parseBudgets`、`checkBudgets`，CLI 支持 `--budgets`；`render.mjs` 新增「Budgets」小节。上限全部为 `null`（尚未校准）：类型注释、报告文案（「have no limit yet」）和测试三处都标明它只报告、不判定（规则 7）。
- **WP6（部分）**：
  - `i18n/route-scope-coverage.test.ts` 已落地：对 `app/(public)` 下的每个页面，用闭包门禁的 `--closure` 输出收集根布局、公开布局、公开错误边界和页面本身的静态闭包里的 `useTranslations` / `getTranslations` 命名空间，要求两种语言的作用域都包含；无命名空间或非字面量的调用直接失败。变异检查（去掉 `errorPage`）四个页面全部失败。
  - 测试首先抓到一个真实缺陷：公开组的错误边界渲染 `ErrorPage`，它读 `errorPage` 和 `notFound`，而四个公开作用域都没有，出错时会显示键名。现在每个作用域都带上这两个命名空间（约 1 KB gzip）。
  - 删除无人使用的 `themeToggle`、`localeSwitcher`（营销站迁出后遗留，fd8b356ede）、`routingFallback`、`tauriDemo` 的分片源和聚合键。
  - 与 §4.3 不符的事实：`cliHandoff` 有 Web 使用者（`hooks/chat/use-cli-session-handoff.ts`），必须留在 Web 字典；`a2uiGenerator` 由 `lib/a2ui/app-generator/localization.ts` 直接读分片源，不是死代码；文档站读的是聚合字典里的 `docsSite`，不是分片源。真正只属于 CLI 的命名空间（`cliFiles`、`cliHostState`、`cliUi*`）合计约 25 KB gzip，占完整字典 917 KB 的 2.7%。
- **排期决定（2026-12-03）**：WP5 和 WP7 都要在静态导出上验证（截图对比、实跑 Playwright），本机磁盘不足以做生产构建，两项和 WP0 一起等可构建的环境；Web 字典去掉 CLI 命名空间延后到 WP7 有数据之后。
- **尚未验证**：生产构建与导出文件名（`status.html`、`share/view.html`）、静态导出 E2E、状态站构建、原生壳 404 的实机表现。本地磁盘不足，WP0 和这些项都等 CI 产物。

## 来源

- 审计账本：[`docs/evidence/2026-12-01-frontend-loading-and-bundle-audit.md`](../evidence/2026-12-01-frontend-loading-and-bundle-audit.md)（路由 JS、冷暖访问、Flight、CSS、字典体积）
- 根布局与运行时：[`app/layout.tsx`](../../app/layout.tsx)、[`components/runtime/app-runtime.tsx`](../../components/runtime/app-runtime.tsx)、[`components/runtime/lightweight-route-shell.tsx`](../../components/runtime/lightweight-route-shell.tsx)、[`app/not-found.tsx`](../../app/not-found.tsx)
- 本地化：[`i18n/messages.ts`](../../i18n/messages.ts)、[`i18n/route-messages.ts`](../../i18n/route-messages.ts)、[`components/providers/full-messages-gate.tsx`](../../components/providers/full-messages-gate.tsx)、[`cli/src/tui/i18n.tsx`](../../cli/src/tui/i18n.tsx)
- 样式：[`app/globals.css`](../../app/globals.css)、[`app/typeset.css`](../../app/typeset.css)
- 报告与门禁：[`scripts/ci/report/bundle.mjs`](../../scripts/ci/report/bundle.mjs)、[`scripts/ci/report/render.mjs`](../../scripts/ci/report/render.mjs)、[`scripts/build/sw-precache-policy.mjs`](../../scripts/build/sw-precache-policy.mjs)、[`scripts/gates/lib/subsystems.mjs`](../../scripts/gates/lib/subsystems.mjs)、[`scripts/gates/convergence/counter.mjs`](../../scripts/gates/convergence/counter.mjs)、[`scripts/build/build-status-site.mjs`](../../scripts/build/build-status-site.mjs)
- ADR：ADR-0027、ADR-0037、ADR-0068、ADR-0211、ADR-0250、ADR-0259（`docs/content/docs/{en,zh}/adr/`）
- Next.js 16.4.5 文档（2026-12-03 查阅）：[Route Groups](https://github.com/vercel/next.js/blob/v16.4.5/docs/01-app/03-api-reference/03-file-conventions/route-groups.mdx)、[Layout（多个根布局）](https://github.com/vercel/next.js/blob/v16.4.5/docs/01-app/03-api-reference/03-file-conventions/layout.mdx)、[not-found / global-not-found](https://github.com/vercel/next.js/blob/v16.4.5/docs/01-app/03-api-reference/03-file-conventions/not-found.mdx)
