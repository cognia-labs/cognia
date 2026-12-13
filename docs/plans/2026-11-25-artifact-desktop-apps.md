# Cognia Artifact 应用技术方案

| 项目     | 内容                                                                                                                                                                                                                                                                                                     |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态     | 评审决定已定（2026-11-26 拷问）。TypeScript 侧已于 2026-11-28 在 `c3e4463e52` 合入（模块 `beta`）；原生侧（`crates/cognia-desktop-entries`、`crates/cognia-artifact-apps`、`artifact_app_*` 命令）自 2026-12-13 起按「原生侧实施」一节分阶段构建，完成之前所有构建默认关闭（`lib/artifact-app/flag.ts`） |
| 日期     | 2026-11-25 初稿，2026-11-26 按拷问结论改写                                                                                                                                                                                                                                                               |
| 决策记录 | [ADR-0261](../content/docs/zh/adr/0261-an-artifact-app-runs-a-published-revision-in-a-window-the-cognia-host-owns.md)                                                                                                                                                                                    |
| 依据     | Claude Artifact Apps 功能分析、Cognia 现状调查、对抗审查、2026-11-26 拷问                                                                                                                                                                                                                                |
| 代码基线 | Cognia `dev`，HEAD `17f84d2a9c`。现有工作区含并行改动                                                                                                                                                                                                                                                    |
| 范围     | S0–S4（macOS 先行的预览版）。S5 原生与 Agent 能力、S6 分发与治理各自另立方案                                                                                                                                                                                                                             |
| 评审角色 | Artifact、Desktop Host、Account & Data、Security、Release QA                                                                                                                                                                                                                                             |

## 原生侧实施（2026-12-13）

TypeScript 侧合入之后，原生侧按下列决定和阶段构建。本节优先于下文中与之冲突的旧描述。

**决定**

| 编号 | 问题                   | 决定                                                                                                                                                                                                                                                                                                                                                                                           |
| ---- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1   | macOS 外壳的可执行文件 | 一个很小的 Mach-O 启动器（C，仅用 CoreFoundation/CoreServices），复制进每个外壳 `.app`：从自身 Info.plist 读 `CogniaArtifactAppInstallId`（只接受小写 UUID），用 `LSOpenFromURLSpec` 按 bundle id `com.cognia.desktop` 打开 `cognia://artifact-app/<installId>`，不 exec、忽略 argv。S0 实测：中位 78 ms，shell 脚本 163 ms（[证据](../evidence/2026-12-13-artifact-app-macos-shim-spike.md)） |
| D2   | 签名                   | 不是启动的必要条件，但保留：创建、改名、换图标时经可注入的 `Signer` 做一次 `codesign -s -`（实测 13–35 ms），让 `codesign --verify` 可作完整性检查；签名失败不致命；签过的包不就地修改，而是暂存、签名、原子替换                                                                                                                                                                               |
| D3   | 冷启动竞态             | 只用 URL，不传参（S0 实测冷启动时 URL 先于 `didFinishLaunching` 到达，8/8）：Rust 在 `.run()` 回调里于 `Ready` 之前捕获 `RunEvent::Opened` 进启动队列，setup 里再读一次 `get_current()` 兜底并按 installId 去重；setup 设「从应用入口启动」的启动原因，主窗口保持隐藏并取消 8 秒强制显示，只有锁屏需要输入时才显示                                                                             |
| D4   | 应用窗口的存储         | **隔离，用 `incognito(true)`**（2026-12-14 选定）：非持久存储，关窗即清空，磁盘上不留 WebView 数据，卸载无需额外清理，Windows 上对应 InPrivate；S0 在系统 WebKit 实测 localStorage 和 IndexedDB 完全隔开，`tauri://` 页面和 IPC 正常。应用数据只经 Rust 租约转给主窗口读写                                                                                                                     |
| D5   | Windows 适配器         | **现在就建**（`.lnk` + AppUserModelID），带单测，开关保持关闭，真机验收通过之后才打开（符合 ADR §6）                                                                                                                                                                                                                                                                                           |
| D6   | 「dev 构建」的含义     | 原生探针报告的 **Rust debug 构建**（`debug_assertions`），覆盖 `pnpm tauri dev` 和 `tauri build --debug` 打出的包；用户可见的 changeset 等到 release 构建打开时再写                                                                                                                                                                                                                            |
| D7   | 运行上限               | 最多 4 个应用窗口、20 个安装、16 条启动队列（2 分钟过期）、桥接请求 5 秒超时；写进类型常量并由测试固定                                                                                                                                                                                                                                                                                         |

**与原方案的出入**

- 端口名以代码为准：`artifact-installs`（原文为 `artifact-install-guard`）。
- 主窗口的关窗处理已移到 `src-tauri/src/startup/shell.rs` 的 `CloseRequested` 分支。
- 「运行目标切换」在桌面端只会随账户锁定或切换发生，原生侧按账户会话处理。
- 安装回执需要账户 ID，而当前的创建请求没有带：P4 在命令参数里补上。
- `fs_atomic` 总会写备份文件，回执需要一个不写备份的原子写入变体。
- 桌面端解锁会把运行目标记为 `local-host`，此前 `inStandaloneTarget()` 只认「没有目标」，桌面端安装必然失败；已在 `561d447fa0` 修复。

**阶段**

| 阶段 | 内容                                                                                                                                                                                                                                                                                                                                                             | 验证                                                                              |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| P0   | S0 macOS 实验：手工外壳、Spotlight 与应用列表、Dock、EDR 下执行、签名、数据存储隔离、srcdoc 里的 meta CSP                                                                                                                                                                                                                                                        | `docs/evidence/` 下的证据记录                                                     |
| P1   | TypeScript 前置：修 `inStandaloneTarget()`，订正 ADR 和本方案                                                                                                                                                                                                                                                                                                    | Jest、typecheck                                                                   |
| P2   | `crates/cognia-desktop-entries`（platform 层，不依赖 tauri）：受管根目录、安全命名、拒绝符号链接和路径穿越、归属标记、带高水位和墓碑的回执及各阶段崩溃恢复、纯 Rust `.icns`、可注入 `Signer` 的 macOS 外壳写入、按账户清理                                                                                                                                       | `cargo test -p`、`audit:rust-architecture`、`audit:colocated-tests`               |
| P3   | 启动器二进制与暂存脚本，macOS 配置里的 externalBin                                                                                                                                                                                                                                                                                                               | 打包后的启动器能打开 `cognia://artifact-app/<id>`                                 |
| P4   | `crates/cognia-artifact-apps`（domain 层，命令在 `tauri-host` 之后）：定位、队列、租约、桥接（截止时间、最多 8 个在途请求、最近 128 个 ID 去重）、授权状态机；`native.ts` 的四个命令，加上 launch、launch_respond、host_respond、shell_bootstrap、shell_storage、shell_ready、entries_purge_account、host_info，每个命令校验调用方是主窗口还是持有租约的应用窗口 | `cargo test -p … --features tauri-host`                                           |
| P5   | `src-tauri` 装配：`artifact_app_window` 模块、注册命令、`artifact-app-*` 窗口的 capability、拦截 deep link（含冷启动的 `get_current`）、账户会话钩子、隐藏与退出策略、隐藏冷启动                                                                                                                                                                                 | `cargo test --manifest-path src-tauri/Cargo.toml`、`audit:rust-architecture`      |
| P6   | TypeScript 外壳与启动宿主：窗口角色、路由、外壳和桥接后端、仅主窗口的启动宿主、`native.launch` 与打开入口、入口状态界面、删除账户时清理、中英 i18n                                                                                                                                                                                                               | Jest、typecheck、`audit:modules`、`lint:i18n`、`lint:static-export`、静态导出 E2E |
| P7   | macOS 打包冒烟与故障矩阵：A1–A6、每个边界的故障注入、一次宿主升级                                                                                                                                                                                                                                                                                                | 写入 `acceptance.realSmoke`                                                       |
| P8   | macOS 的 Rust debug 构建打开开关（D6），同步类型文档、不可用标签和 `flag.test.ts`                                                                                                                                                                                                                                                                                | Jest                                                                              |
| P9   | Windows 适配器（D5），开关关闭                                                                                                                                                                                                                                                                                                                                   | 单测                                                                              |

## 1. 交付可安装的本地 Artifact 应用

- **Artifact 应用**（Artifact App）是安装在本机的已保存 Artifact：有带独立图标的系统入口和独立窗口，运行的是用户确认过的不可变**发布记录**，数据跨版本保留。
- 用户在 Cognia 里继续编辑源，或者让 Agent 修改源，都不会影响正在运行的版本。只有显式「发布到桌面」之后，下次打开才会切到新版本。
- 工作台和应用窗口共用内置的 Artifact iframe 运行时。窗口、唤起、账户校验和租约由 Rust 宿主负责。账户数据库只有已解锁的主窗口才能访问，因为账户密钥只在主 WebView 里。
- 首发范围是自包含 HTML，以及当前 React JSX 预览运行时支持的依赖。先用 HTML 走通完整的内测闭环，再在 macOS 上通过 React JSX 验收，开放预览版。
- macOS 是发布门槛。Windows 适配器同期实现，在真机验收通过之前保持关闭。

| 产品承诺      | 预览版验收                                                                                                                                                                                         |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1 安装与启动 | macOS：`~/Applications/Cognia Apps/` 中的应用可以从启动台、Spotlight、Finder 或 Dock 冷启动和热启动。Windows（开关打开后）：可以从开始菜单启动，任务栏单独分组。两个平台重复点击都只聚焦同一个窗口 |
| A2 持续编辑   | 编辑或 Agent 修改后，运行版本保持不变，待审或被拒绝的修改不会生效。已安装的 Artifact 在审阅界面提供「应用修改并发布到桌面」。发布后，下次打开时运行新版                                            |
| A3 数据持久化 | 关窗、重启、宿主升级、回滚（仅代码，或代码连同数据）以及从备份恢复后重新安装，待办数据都可读。其他应用和其他账户读不到这些数据                                                                     |
| A4 隔离运行   | 应用脚本运行在不透明源的 iframe 里，只能使用有限的存储接口。锁定账户、切换账户、切换运行目标、卸载或宿主退出后，应用都会停止                                                                       |
| A5 安全的删除 | 卸载可以重复执行，旧入口立即失效，原 Artifact 仍可编辑。删除被安装引用的源时，会先征求用户意见，后台清理不会动它                                                                                   |
| A6 可用性     | 中英两种语言下，都能用键盘完成安装、打开、发布、回滚、修复入口、导出和卸载。离线时，只要本地账户已解锁，就能运行本机已发布的应用                                                                   |

不在本轮范围：多文件构建、外部代码加载、后台常驻、通知等系统权限、模型／MCP／App Actions、云端分发与应用市场、macOS 独立 Dock 身份（app shim）、Linux 入口。SVG、文档、表格以及未持久化的流式预览，继续走现有的 Artifact 入口。

## 2. 复用内置运行时，保留编辑界面的职责

| 能力                           | 已有证据                                                                                                                                                                               | 扩展方式                                                                                                                                                                                                                                                                                                                      |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Artifact 源、历史和 Agent 续改 | ID 全局唯一，`projectId` 可选，项目只影响可见性。Dexie 是权威存储，Agent 提案走 diff 审阅                                                                                              | 源和编辑仍由 `artifact` 模块负责。新增的发布记录也归 `artifact`，通过其 `api` 提供发布、读取和保留策略，发布入口允许调用方在同一事务内追加写入。 [Agent 工具](../../lib/artifacts/agent-tools.ts#L53) · [可见性](../../stores/artifact/artifact-store.ts#L527) · [持久化](../../lib/artifacts/dexie-bridge.ts#L461)           |
| HTML／React 沙箱               | 交互式 HTML 使用 `sandbox="allow-scripts"`，运行在不透明源里，CSP 为 `connect-src 'none'`。`ArtifactPreview` 还负责插件 renderer、元素选取、捕获和健康记录。提示词里没有任何持久化说明 | 从中提取共享的内置 iframe 层、加载／错误状态和存储接口（内存后端或桥接后端）。工作台保留编辑器、注释、捕获、健康记录和插件 renderer。 [预览 iframe](../../components/artifacts/artifact-preview.tsx#L1139) · [沙箱 CSP](../../lib/artifacts/preview-utils.ts#L290) · [运行授权](../../lib/artifacts/interactive-grant.ts#L20) |
| 独立窗口                       | 已有 `WebviewWindowBuilder`、窗口角色和窄 ACL。未知标签默认当作 `main`，普通路由会加载完整的 `AppRuntime`                                                                              | 照 Recorder 窗口的标签、固定路由和 ACL 做法，新增一个 Artifact 应用角色。外壳只加载 locale、主题和启动状态。 [Recorder 窗口](../../src-tauri/src/recorder_window/mod.rs#L44) · [窗口角色](../../lib/platform/window-role.ts#L112) · [轻量路由](../../components/runtime/lightweight-route-shell.tsx#L5)                       |
| 打开入口                       | Deep link 注册了 `cognia`、`cn.cognia.app`，冷启动和热启动都覆盖。仓库里没有文件关联、Shell Link 或 AppUserModelID 的代码                                                              | 在 Rust 的事件入口统一规范化 `cognia://artifact-app/<installId>`，所有入口共用一次调度。系统入口由新 crate 实现。 [scheme](../../src-tauri/tauri.conf.json#L117) · [原生唤起](../../src-tauri/src/startup/shell.rs#L26) · [单实例](../../src-tauri/src/lib.rs#L348)                                                           |
| 账户、密钥与关窗               | 内容密钥只在主 WebView 的内存里，同一时刻只有一个激活的库和密钥。关闭行为是 `Ask`／`Tray`／`Quit` 三选一                                                                               | 应用数据经 Rust 租约转发给主窗口里的窄数据处理器。有应用窗口开着时，关主窗口只隐藏。 [密钥单例](../../lib/accounts/content-cipher.ts#L282) · [库激活](../../lib/db/schema.ts#L2518) · [关闭行为](../../src-tauri/src/startup/shell.rs#L207) · [账户会话](../../src-tauri/src/account_auth/mod.rs#L257)                        |
| 备份与治理                     | `artifacts`／`artifactVersions` 是可移植备份表，不在账户同步范围内                                                                                                                     | 发布记录、应用数据和快照登记为可移植表，安装实例登记为设备本地表。 [备份绑定](../../lib/data-governance/table-catalog.ts#L499) · [备份流](../../lib/data/build-stream.ts#L145)                                                                                                                                                |
| A2UI、MCP Apps、Sites          | A2UI 有持久化的 app 定义。MCP Apps 有来源检验和交互授权。Sites 有包摘要（zip 字节 SHA-256）和版本留存                                                                                  | 本轮不接入。以后 Sites 可以从同一份发布记录发布。摘要计算复用 `lib/utils/hash.ts`。 [Sites 包](../../lib/sites/artifact-package.ts#L42)                                                                                                                                                                                       |

聊天 Dock、`ArtifactPanelContent`、A2UI Workspace 和 MCP App Card 仍然是原来的产品入口。安装和发布放在 Artifact 工具栏的「更多」菜单里；汇总管理是 `artifact-app` 的设置分区，桌面菜单的「Artifact 应用」直接跳到这里。确认弹窗、空态、错误提示和 UI primitives 都复用现有组件。

## 3. Rust 管窗口，主窗口管数据

```mermaid
flowchart LR
  OS["启动台 / Spotlight / Dock / 开始菜单"] --> Entry["系统入口 · cognia://artifact-app/&lt;id&gt;"]
  Entry --> Host["Tauri Host · 启动队列、租约、窗口"]
  Workbench["主窗口 · 编辑、审阅、发布、管理"] <-->|"限定请求"| Host
  Workbench <--> Vault["账户 Dexie · 源、发布记录、安装、数据、快照"]
  Host <--> Receipt["cognia-desktop-entries · 入口与归属收据"]
  Host <-->|"专用 ACL 与消息"| Shell["应用窗口 · 受信静态外壳"]
  Shell <-->|"专用 MessagePort"| Frame["Artifact · 不透明 iframe"]
```

### 模块与 crate

| 单元                            | 负责                                                                                                                                                                                                                                                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `artifact` 模块（扩展）         | `artifactPublications` 表，以及发布、读取和保留策略的 `api`（可传入同一事务内追加写入的回调）。删除路径和 `artifact_delete` 的审批文案，通过 `requires: "artifact-installs?"` 询问安装保护。存储接口在提示词里的说明                                                                                                           |
| `artifact-app` 模块（新增）     | `lib/artifact-app/module.ts`：`dependsOn: ["artifact"]`，提供 `artifact-installs` 端口；tables 为 `artifactAppInstalls`、`artifactAppData`、`artifactAppDataSnapshots`；声明设置分区、`context` 贡献（安装状态和数据结构摘要）以及 UI slots（工具栏菜单项、审阅界面合并按钮）。`components/artifact-app/` 放外壳页面和管理界面 |
| 会话清理、项目级联              | 通过可选端口 `artifact-installs?` 跳过或拦截已安装的源。没有提供方时行为不变                                                                                                                                                                                                                                                   |
| `crates/cognia-desktop-entries` | platform 层。受管系统入口的创建、校验、替换和删除，归属收据，macOS 外壳 `.app` 生成与 ad-hoc 签名，Windows `.lnk` 和 AppUserModelID 及 Relaunch 属性，`.icns`／`.ico` 写入。完全不了解 Artifact                                                                                                                                |
| `crates/cognia-artifact-apps`   | 启动队列、运行租约、授权状态机和桥接请求去重。`tauri-host` 特性下放命令和 AppHandle 适配                                                                                                                                                                                                                                       |
| `src-tauri`                     | 只新增 `artifact_app_window` 窗口构造模块（形式同 `recorder_window`），登记到 `scripts/gates/rust-architecture.json` 的 appShell 列表；主窗口关闭处理里加入「有应用窗口时只隐藏」                                                                                                                                              |

### 边界

| 边界            | 设计                                                                                                                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 静态页面        | 固定的 `/artifact-app` 静态导出，窗口标签形如 `artifact-app-<opaque-id>`。窗口标识、路由判定和 ACL 一起注册。在 Web、移动端或角色不对的窗口里打开，只显示不可用状态                                                                                                |
| 主窗口 → Rust   | 先用 Rust 注入的真实 `WebviewWindow` 校验 `main`，再校验账户解锁代次和数据库 epoch。安装、发布、回滚、移除都由主窗口发起。账户或目标变化时，取消所有待处理操作                                                                                                     |
| Rust → 应用窗口 | 启动流程绑定窗口标签和内存租约，只允许 bootstrap、受限的应用请求和关闭事件三类调用。启动资料按租约从内存取回，URL 里不出现源码、账户或凭据                                                                                                                         |
| 外壳 → iframe   | 使用共享的 Artifact 运行时，`sandbox="allow-scripts"`。握手由受信脚本建立专用的 `MessagePort`，父窗口校验 `event.source`、当前 frame generation 和消息结构。每次重建都关闭旧 port                                                                                  |
| iframe 存储接口 | 提供 `cognia.storage.get/set/delete`（异步），以及同步的 `localStorage` 兼容层：启动时预载全部数据（不超过 1 MiB）；`setItem`／`removeItem`／`clear` 同步更新本地副本，并立即通过 port 投递；配额在本地检查，超出时抛 `QuotaExceededError`。`indexedDB` 仍然不可用 |
| 外壳 → 数据     | 外壳通过专用命令提交请求，Rust 根据当前窗口的租约解析 scope，转发给主窗口里的窄数据处理器。主窗口使用捕获的数据库 scope 校验并提交，响应回来时再校验一次租约。请求负载里没有 `installId`、账户或授权字段                                                           |
| 预览存储        | 工作台预览提供同样的接口，后端是内存存储，每次挂载从空开始。已安装的 Artifact 在发布确认时可以「在应用数据副本上试运行」：拷贝一份真实数据到内存，写入不回写                                                                                                       |

应用窗口禁止通用 Tauri invoke、插件命令、文件、shell、HTTP 能力，以及下载和弹窗。外壳需要收窄自己的 `frame-src` 和导航策略，阻止 iframe 导航到 HTTPS、loopback 和主应用文档。S0 负责验证这些限制能与 `srcdoc`、资源 bootstrap 和 Tauri IPC 同时工作。 [Tauri Capabilities](https://v2.tauri.app/security/capabilities/)

### 窗口与进程

- 从应用入口冷启动时，主窗口在后台初始化并提供数据，但不显示。账户需要解锁时显示现有的锁屏，解锁后再打开排队中的应用。
- 只要有应用窗口开着，关闭主窗口就只是隐藏，既不询问也不退出。进程由应用入口冷启动、且主窗口从未显示过时，关闭最后一个应用窗口就退出 Cognia。其余情况沿用现有的 `Ask`／`Tray`／`Quit`。托盘或菜单里的「退出 Cognia」会结束所有应用窗口。关闭单个应用窗口，只结束这个窗口和它的租约。
- 只有本机（standalone）运行目标提供安装。主窗口切换到其他目标时，所有应用窗口关闭，租约作废。之后点击入口，会提示「切回本机后可用」，并提供一键切回。

| 备选路线                   | 取舍                                                                                                             |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| PWA 或新标签页             | 适合普通 Web 预览。现有 PWA 清单面向整个产品，临时标签页绑定的是内容快照，逐应用的授权和安装生命周期仍需重新实现 |
| 套用聊天 Dock 或插件窗口   | 能很快看到效果，但会把会话、编辑和插件渲染的关系一起带进来，权限面也难以验证                                     |
| 每个 Artifact 独立原生工程 | 分发和进程生命周期真正独立，但签名、更新、权限和平台构建的成本会随应用数量增长                                   |
| 共享 Cognia 宿主           | **采用。** 一套账户、运行时和编辑版本。代价是应用依赖宿主可用，宿主退出时应用窗口一起结束                        |

## 4. 记录与生命周期

| 记录                      | 字段与约束                                                                                                                                                                                                                             | 所有权及生命周期                                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Artifact 源               | 现有 `artifactId`、可选 `projectId`、`version`、内容                                                                                                                                                                                   | `artifact` 模块，原样读写                                                                                                               |
| `ArtifactPublication`     | `publicationId`、`artifactId`、`sourceVersion`、`kind`（`html` \| `react`）、可执行内容、`digest`、`hostBuild`、`createdAt`                                                                                                            | 归 `artifact` 模块，不可变，可移植备份。保留当前版、回退候选（最后一个达到 ready 的版本），以及被活跃租约引用的版本，其余由发布事务清理 |
| `ArtifactAppInstall`      | 随机 `installId`、`artifactId`、`projectId`（有则记录）、`publicationId`、`readyPublicationId`（本机最后一个达到 ready 的发布记录）、`fallbackPublicationId`、`state`、`operationGeneration`、显示名、图标（色块参数或上传图片的引用） | 归 `artifact-app`，设备本地。以 `artifactId` 唯一，每台设备每个源最多一个活跃实例。卸载后重装会生成新的 `installId`                     |
| `ArtifactAppData`         | 联合键 `[artifactId, key]`、JSON `value`、`updatedAt`                                                                                                                                                                                  | 归 `artifact-app`，可移植备份。发布记录切换时 key 不变。事务内校验总量（1 MiB）和写入顺序。卸载时清空，卸载前可以先导出                 |
| `ArtifactAppDataSnapshot` | 联合键 `[artifactId, publicationId]`、整份数据、`takenAt`                                                                                                                                                                              | 归 `artifact-app`，可移植备份。在新发布记录第一次写入前生成；对应的发布记录被移出保留范围时删除                                         |
| `EntryReceipt`（Rust）    | `installId`、不可复用的账户实例标识、受管根目录下的相对入口标识、`operationGeneration`、`stage`                                                                                                                                        | `cognia-desktop-entries` 的恢复日志，使用原子替换写入。只记录入口管理所需的信息，不确认任何授权。没有版本字段                           |
| `RunLease`（Rust 内存）   | `installId`、`publicationId`、真实窗口标签、账户会话代次、运行目标、租约 generation                                                                                                                                                    | `cognia-artifact-apps`。窗口销毁、账户锁定或切换、目标切换、卸载或宿主退出时作废。每个安装实例最多一个运行窗口                          |

所有记录、存储协议、导出文件和收据都不带格式、ABI 或 schema 版本字段。`digest` 对固定顺序的 UTF-8 清单字段和内容做带长度前缀的编码，再取 SHA-256。`hostBuild` 只用于诊断。宿主升级后，如果旧发布记录不兼容，启动握手会超时失败，应用进入错误态，用户可以选择回退候选或重新发布。

存储协议有三个方法：`storage.get`、`storage.set`、`storage.delete`。请求对象包含 `requestId`、`method`、`params`；响应包含 `requestId`、`ok`，以及 `result` 或类型化的 `error.code`。错误码有 `invalid_request`、`scope_revoked`、`quota_exceeded`、`timeout`。时间按毫秒时间戳记录，配额按 UTF-8 字节计算。方法、key、对象形状、JSON 深度、大小和并发限制，都在宿主入口校验。写入按 `requestId` 和租约去重，当前租约保留最近 128 条请求的在途或终态记录，重复的 ID 复用同一个结果。记录被淘汰或者换了租约，导致结果未知时，通过读取确认。状态反馈通过 i18n 解析稳定的错误码。诊断信息不含应用源码和数据内容。

### 安装状态和恢复

```mermaid
stateDiagram-v2
  [*] --> Installing: 用户确认且发布记录已提交
  Installing --> Installed: 系统入口已核验
  Installing --> Removing: 取消或源不可用
  Installed --> Disabled: 源因保护之外的原因不可访问
  Disabled --> Installed: 核对原身份并重新发布
  Installed --> Removing: 用户卸载、确认删除源或删除账户
  Disabled --> Removing: 用户移除
  Removing --> Removed: 入口清理和数据策略已落实
  Removed --> [*]
```

「可重新安装」不是安装状态。如果某个源在本机有发布记录或应用数据、但没有安装实例（比如刚从备份恢复），设置分区会把它列出来，并提供「重新安装」。

原生操作按 `installId` 串行执行。两个持久化域靠同一个操作代次收敛，每次重试都要检查账户 scope、撤销标记和代次。

1. **安装**。用户确认名称、图标和来源。主窗口复用 Artifact 的提交队列等待持久化完成，读取已确认的精确源内容，然后通过 `artifact` 的发布入口，在同一事务里写入发布记录和 `Installing`。Rust 写入准备收据，在 `~/Applications/Cognia Apps/` 原子创建外壳 `.app`（Windows 上是开始菜单 `.lnk`），再回报就绪。Dexie 提交 `Installed` 之后才展示成功。创建失败时，UI 提供重试或删除待安装项。崩溃后，原生收据和账户记录按操作代次接着完成。
2. **启动**。入口交付 `installId`，Rust 在事件入口解析并暂存，合并短时间内的重复请求。校验收据的撤销状态和就绪代次之后，由主窗口校验安装状态、运行目标、源可访问性、scope 和摘要。Rust 创建一个隐藏窗口，受信外壳握手成功后才显示。内置运行时发出有效的 ready 之后，如果这份发布记录仍是当前指针，主窗口就把 `readyPublicationId` 更新为它。重复点击只聚焦已有窗口。当前版本缺失、校验失败或启动超时时，在可诊断的状态下结束租约，并允许用户选择回退候选。单次失败不改动发布指针。
3. **发布**。用户编辑源或让 Agent 修改。「发布到桌面」展示精确内容和与当前运行版本的差异；已安装时，可以先「在应用数据副本上试运行」。已安装的 Artifact 在审阅界面提供「应用修改并发布到桌面」，它先完成现有的「应用修改」，再用同一次确认走发布流程。发布事务在同一个账户库内读取源，校验预期的源摘要和前任指针，一次写入发布记录并切换指针；并发修改时返回 `source_changed` 或 `revision_conflict`。旧窗口继续使用已绑定的版本。切换时，如果前任等于 `readyPublicationId`，就把它保留为 `fallbackPublicationId`；否则沿用原来的回退候选。
4. **首次写入快照**。某个发布记录第一次发起写请求时，主窗口在同一事务里先把整份数据写成 `ArtifactAppDataSnapshot`，再提交这次写入。
5. **回滚**。回滚指向回退候选，用户选择「仅回退代码」或「代码和数据都回到切换前」。后者用该版本切换前的快照替换当前数据，替换前再对当前数据拍一份快照，因此回滚本身也可以撤销。
6. **源删除保护**。用户手动删除 Artifact，或删除包含它的会话或项目时，删除路径通过 `artifact-installs` 发现安装引用，提示「该内容已安装为 Artifact 应用」，让用户选「一起卸载」或「取消」。Agent 调用 `artifact_delete` 时，现有审批弹窗写明安装关系；批准后先卸载，再删除。后台清理会跳过被引用的源。其他原因导致的不可访问（比如数据损坏、账户重置），让实例进入 `Disabled`，并关闭窗口。 [项目级联](../../lib/db/project-scope.ts#L104) · [会话清理](../../lib/db/sessions.ts#L1108) · [删除工具](../../lib/artifacts/module.ts#L83)
7. **卸载**。用户可以先把数据导出成 JSON，导出使用宿主的保存对话框。显式导入时，再次校验结构和额度。确认卸载后，原生侧先标记为不可启动，撤销租约，取消排队中的请求，账户事务再进入 `Removing`。Rust 只删除能证明属于该实例的受管入口。清理失败时继续拒绝启动，保留 `Removing` 状态和重试入口。最后清除安装记录、数据和快照。发布记录随源保留，源和编辑历史不受影响。
8. **换号、锁定与切换目标**。锁定一开始就停止发放租约，让短事务提交或中止，关闭应用窗口，然后才完成切换。Host 用会话代次拒绝旧请求，主窗口用数据库 epoch 拒绝写进错误的分区。切换运行目标的处理方式相同。账户删除或重置时，根据持久收据补做入口清理；被复制出去的失效入口，打开后显示需要修复或移除。 [账户锁定顺序](../../stores/account/account-store.ts#L2032) · [账户文件清理入口](../../lib/tauri/account-app-data.ts#L34)
9. **备份恢复**。可移植备份包含发布记录、应用数据和快照，不含安装实例和收据。恢复后，相关的源在设置分区里显示为「可重新安装」；重新安装后，凭 `artifactId` 接上原来的数据。数据转移跟随 artifacts 域。

本机收据和账户数据库之间，只通过 `installId` 和操作代次关联。恢复时如果缺少权威的安装记录，就拒绝启动；如果缺少入口，就提示「修复入口」。晚到的安装回执不能覆盖更高代次的卸载。磁盘操作只在受控根目录内进行，使用受控文件名、原子替换和可验证的归属，拒绝符号链接、目录穿越，也不会覆盖同名的用户文件。

### Agent 上下文

- Artifact 提示词和 `artifact_create`／`artifact_update` 的说明里，始终写明 `cognia.storage` 的用法、`localStorage` 兼容层和 1 MiB 上限，并标明 `cognia.storage` 为首选。
- Agent 编辑一个已安装的 Artifact 时，`artifact-app` 的 `context` 贡献注入两部分信息：「已安装为 Artifact 应用、正在运行的发布记录」，以及当前每个 key 的名称和值的类型结构（只有类型，不含值）。这部分内容经过 PII 门，并登记在 `contextSources["artifact-app.installed"]` 下。

## 5. 系统入口按平台实现

| 平台                  | 本轮入口                                                                                                                                                                                                                                | 验收风险与后续                                                                                                                                                                                                                                                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS                 | 在 `~/Applications/Cognia Apps/<显示名>.app` 本地生成一个外壳，内含 Info.plist、启动脚本或复制来的极小 launcher，以及 `.icns`。整个外壳做 ad-hoc 签名，不带隔离属性。它只负责打开 `cognia://artifact-app/<installId>`，然后退出         | S0 需要验证：启动台和 Spotlight 能否收录；固定到 Dock 后能否启动；Cognia 已退出时能否冷启动；主包重命名或升级之后外壳是否仍能唤起；企业 EDR 下外壳能否执行；被复制出去的外壳失效后是否有提示。应用运行时 Dock 上显示的是 Cognia；独立 Dock 身份（app shim）是后续里程碑。 [Tauri macOS 签名](https://v2.tauri.app/distribute/sign/macos/) |
| Windows               | 用 Shell Link API 在当前用户的开始菜单里创建 `.lnk`，带应用图标和一个受控启动参数，并写入 `System.AppUserModel.ID = Cognia.App.<installId>`。应用窗口用 `SHGetPropertyStoreForWindow` 设置同一个 ID，再加上 Relaunch 命令、显示名和图标 | 适配器和单测随本轮交付，开关默认关闭。真机验收覆盖 WebView2、开始菜单、任务栏单独分组和固定、重复启动、首次安装和常规升级。 [Shell Links](https://learn.microsoft.com/en-us/windows/win32/shell/links) · [AppUserModelID](https://learn.microsoft.com/en-us/windows/win32/shell/appids)                                                   |
| Linux、Web、Capacitor | 保留现有的编辑、预览和导出路径，不显示安装控件                                                                                                                                                                                          | Linux 以后按系统入口协议和发行版打包另行验收                                                                                                                                                                                                                                                                                              |

应用内的「打开」按钮和 `cognia://artifact-app/<installId>` 调用同一条 Rust 解析、授权和聚焦链路。ID 只是定位符；冷启动和热启动事件、路由参数、外壳里的启动参数，都当作外部输入来校验。密钥、源 ID、源文件路径和账户身份都不随入口分发。入口的桌面显示名，是用户确认过、愿意在本机桌面上公开的数据。图标默认用名称首字或 emoji 在本地渲染成色块，也可以换成用户上传的图片；`.icns` 和 `.ico` 都在本地生成。 [Tauri Deep Linking](https://v2.tauri.app/plugin/deep-linking/#desktop)

## 6. 权限

本轮应用只能获得两项能力：已批准的内置 iframe，以及本应用的数据存储。应用 CSP 禁止直接出网、外部脚本、表单提交和跨窗口导航，脚本消息白名单只处理明确列出的方法。安装确认相当于允许执行这份快照里的脚本；每次发布都会对新的执行字节再确认一次。现有 HTML 预览的临时授权保持原有语义。

S5（另立方案）的方向不变：先用通知验证「授权跟随发布摘要、新摘要重新询问、撤销即清理」这一闭环，再扩展到快捷键、托盘、模型、MCP 和 App Actions。这些能力各自有出站、计费、PII 和审批门槛。Windows 上按应用区分的 AppUserModelID，会让通知自动归属到对应的应用。

## 7. 兼容、容量与诊断

### 数据与兼容

- 新增四张账户表：`artifactPublications`、`artifactAppInstalls`、`artifactAppData`、`artifactAppDataSnapshots`。实施时按 `dexie-migration` 技能读取 `CURRENT_SCHEMA_VERSION`，注册下一个未用的版本，加入 `CORE_TABLE_NAMES`，然后运行 `pnpm db:governance:write`。不写任何回填。发布记录、数据和快照进入 `PORTABLE_BACKUP_BINDINGS`；安装实例登记为 `device-local`。四张表都不参与账户同步和 companion 同步。内容保护按表目录的规则执行，名称里含 `Artifact` 的表会被加密。
- 原生收据单独存储，原子替换写入。旧客户端看不到这些入口；新客户端遇到无法识别的收据，就停用对应入口并提示修复。发版回滚时优先发一个保留 schema 和清理能力的向前修补版。
- 宿主升级后，本轮所有 HTML 和 React 发布记录都纳入包级回归测试。不兼容的发布记录表现为启动失败，可以使用回退候选或重新发布。

### 内测预算与观测

下面的数值是验证起点，S0 会按打包实测再复核。

| 指标／约束 | 初始目标                                                                                                                                      | 处理动作                                                                                                                        |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 打包后启动 | 以主窗口已初始化为基线，热启动到可交互 p95 ≤ 2 秒。冷启动拆成 `hostReady` 和 `appReady` 两段计时，不计人工解锁的时间；应用额外阶段 p95 ≤ 3 秒 | 同一台机器每项至少采样 30 次，记录原始数据。分开观测账号就绪、读取校验、窗口创建和 iframe ready。启动 10 秒后进入错误态，可重试 |
| 隐藏主窗口 | 主窗口隐藏时，数据请求 p95 ≤ 100 ms                                                                                                           | S0 实测 WKWebView 隐藏窗口的节流情况；不达标就调整窗口的 occlusion 和后台策略，再复测                                           |
| 安装与运行 | 单设备同时最多 4 个应用窗口，单账户最多 20 个活跃安装。未解锁时启动请求最多排队 16 个不同的安装，最长等待 2 分钟                              | 重复点击会被合并。容量不足时给出可操作的提示。请求过期后需要重新打开。退出时清空内存中的请求                                    |
| 内容与存储 | 单个发布记录 ≤ 1 MiB；每个应用的数据 ≤ 1 MiB，单个 value ≤ 64 KiB，key ≤ 128 UTF-8 字节；每个窗口最多 8 个并发桥接请求                        | 剩余额度低时，沿用现有 UI 的提示方式。超限时拒绝新的提交，已确认的数据保持一致。请求一般 5 秒截止，同一租约内可以按请求 ID 重查 |
| 原生副作用 | 安装、修复、卸载分别记录完成、失败和恢复的次数。只要出现一次跨账户读取、未经授权的调用、卸载后复活或不可恢复的数据丢失，就立即停发            | 停止发放租约和创建入口，执行恢复检查，发向前修补版后重新验收                                                                    |

结构化事件：`artifact_app_install`、`artifact_app_launch`、`artifact_app_publish`、`artifact_app_rollback`、`artifact_app_remove`。指标维度只有 `platform`、`runtimeKind`、`stage`、`resultCode`。日志只记录受控的错误码和临时关联 ID。源码、标题、项目路径、链接参数、数据值和 key 名一律不写入遥测。设置分区展示本机状态、当前发布记录、最近失败和回退候选。按上述上限估算，每个应用稳定占用约 3 个发布记录、1 MiB 数据和最多 3 份快照，合计约 7 MiB；20 个应用约 140 MiB，另外还有数据库开销。

## 8. 分阶段交付与验收

| 工作包                    | 责任角色        | 交付与依赖                                                                                                                                                                                                                                                                  | 合入／验收门槛                                                                                                                                             |
| ------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S0 macOS 平台与 CSP 样件  | Desktop Release | 打包版固定页面，验证：外壳 `.app` 能被启动台和 Spotlight 收录、能固定到 Dock、在 EDR 下能执行；冷启动和热启动路径；独立窗口；打包后的 CSP 与 `tauri://` 来源；主窗口隐藏时的数据延迟；窗口失去响应时能否从宿主撤销。Windows 仅做适配器技术验证（可以在任意 Windows 环境上） | 输出可复核的 macOS 记录：包版本、架构、系统版本、EDR 状态。任何一项不达标，都要先改方案，再进入 S1                                                         |
| S1 共享渲染与存储接口     | Artifact UI     | 提取共享的内置 iframe 层和存储接口（内存后端、桥接后端、`localStorage` 兼容层），在提示词里写明存储用法                                                                                                                                                                     | 聊天、Canvas、Dock 现有的行为测试全部通过。插件 renderer、捕获和编辑控制的归属不变。预览里的存储调用不再抛异常，刷新后清空                                 |
| S2 账户数据与发布         | Artifact Data   | 发布记录和 `artifact` 的 api、四张表与治理登记、发布、合并按钮、首次写入快照、两种回滚、副本试运行、`artifact-installs` 端口及删除保护（含 `artifact_delete` 审批文案）、备份纳入和「可重新安装」、`context` 贡献                                                           | 覆盖事务失败、并发发布、快照和回滚的可逆性、删除保护各条路径、备份往返，以及锁定、A→B→A、账户重置等代次测试。`pnpm audit:modules` 通过                     |
| S3 启动与卸载             | Desktop Host    | 两个 crate、窗口构造、专用 ACL、启动队列、租约、收据、macOS 外壳生成与清理、Windows 适配器（开关关闭）、关窗规则和切换目标规则                                                                                                                                              | 在 macOS 上验证：真实入口、修复、重复启动、故障注入、退出、回收，旧入口失效，以及一次宿主升级。Windows 适配器单测通过。`pnpm audit:rust-architecture` 通过 |
| S4 HTML 内测与 React 预览 | Product QA      | 串通安装界面、Agent 续改、设置分区、中英 i18n、HTML 待办内测和 React JSX 发布目标                                                                                                                                                                                           | macOS 上 A1–A6 全部通过后开放预览版。支持文档写明宿主依赖、离线行为和系统入口的边界。Windows 真机验收通过后，再单独打开 Windows 开关                       |

### 用打包行为验收产品承诺

| 证据           | 必测行为                                                                                                                                                                                                                      |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 单元与集成     | 严格解析恶意或过期的入口；受信外壳拒绝错误的 frame、窗口和租约；安装与卸载竞争、数据库失败、最新写入被替换、切换账户、切换目标、超出额度；`localStorage` 兼容层的同步语义和配额；快照与回滚；删除保护；预览仍能拾取元素和捕获 |
| 静态导出 E2E   | 导出的固定路由在没有 Next 服务器时能渲染；Web 和移动端点击仍然打开原预览，不显示安装控件；中英两种语言下，安装、发布、回滚、修复和卸载都可用                                                                                  |
| 打包版运行 E2E | HTML 和 React 都走实际的共享 iframe 和 bootstrap，资源来自打包目录，网络访问和通用 IPC 被拒绝；启动错误可见；跨版本数据、两种回滚、备份恢复后重新安装；沙箱拒绝外部脚本，也读不到父窗口的数据                                 |
| macOS OS 验收  | 从启动台、Spotlight、Dock 唤起；账户锁定时点击两个应用，解锁后各打开一次；主窗口隐藏时再次聚焦；Cognia 已退出时冷启动；升级真实安装包；系统文件清理失败后恢复；失效外壳的提示；删除源时的提示；卸载后仍能打开源编辑器         |
| 故障矩阵       | 在账本提交、入口写入、账户锁定、窗口响应、快照写入、卸载清理这几个边界注入中断。重启后能通过设置分区修复或移除，并确认副作用只发生一次                                                                                        |

使用现有的 `pnpm test`、`pnpm typecheck`、`pnpm lint`、`pnpm lint:static-export`、`pnpm build`。涉及 UI 文案时，运行 `pnpm i18n:build`、`pnpm i18n:build:check`、`pnpm lint:i18n`。还要运行 `pnpm audit:modules`、`pnpm audit:rust-architecture`、`pnpm audit:colocated-tests` 和 `pnpm db:governance:write`。生产资源先跑 `pnpm test:e2e:build`，再用 `pnpm test:e2e:static` 验证。Rust 运行两个新 crate 的 `cargo test`，以及 `cargo test -p cognia-next`。macOS 用实际打包的 WKWebView 应用，通过原生 smoke 和系统界面验收；Windows 开关打开前，可以复用 `pnpm test:e2e:tauri` 的 WebView2 CDP fixture。验收报告要写明：是否驱动了实际的宿主 loader、用的是哪个包、做了哪些系统操作。用户可见的变更要附 changeset（`cognia-next`，minor）。 [已有 Tauri Artifact E2E](../../tests/e2e/tauri/artifacts/react-preview.spec.ts)

### 放量和回退

1. **默认关闭**。窗口角色、ACL、持久化和安装功能都先合入代码，但开关关闭时不创建原生入口，旧的 Artifact 路径照常工作。macOS 和 Windows 各有独立的开关。
2. **内测**。先在 macOS 上打开 HTML，再打开 React。验收记录要附上包版本、架构、WebView 版本、系统版本和 EDR 状态。任何一条安全不变量失败，立即关闭运行和安装，但保留已提交的用户数据、导出和卸载能力。
3. **预览版**。macOS 通过 A1–A6 之后扩大范围。Windows 真机验收通过后，再单独打开。
4. **回退**。关闭运行开关后，撤销所有租约，拒绝新的启动，但保留导出、修复和移除入口。数据问题走向前修补和备份恢复的流程；禁止删除未知记录，也不能用半安装状态掩盖失败。恢复之后，重跑故障验收才能重新打开开关。

## 9. 评审决定（2026-11-26 拷问）

| #   | 决议           | 结论                                                                             |
| --- | -------------- | -------------------------------------------------------------------------------- |
| 1   | 命名           | Artifact 应用 / Artifact App，模块 `artifact-app`                                |
| 2   | macOS 入口     | `~/Applications/Cognia Apps/` 外壳 `.app`；独立 Dock 身份后续再做                |
| 3   | Windows 任务栏 | 首发就有按安装区分的 AppUserModelID 和独立分组                                   |
| 4   | 平台门槛       | macOS 先行；Windows 开关关闭，等真机验收                                         |
| 5   | 更新生效       | 显式发布，下次打开生效；已安装时审阅界面提供合并按钮                             |
| 6   | 回滚数据       | 首次写入前拍快照，回滚可选「仅代码」或「代码和数据」                             |
| 7   | 存储接口       | `cognia.storage` 加同步的 `localStorage` 兼容层                                  |
| 8   | 预览存储       | 内存存储，发布前可以在数据副本上试运行                                           |
| 9   | 版本归属       | 发布记录归 Artifact 源（`artifact` 模块）                                        |
| 10  | 版本字段       | 全部去掉，只留 `hostBuild` 用于诊断                                              |
| 11  | 源删除         | 已安装的源受保护：手动删除先提示，后台清理跳过                                   |
| 12  | Agent 删除     | `artifact_delete` 的审批写明安装关系，批准后先卸载再删除                         |
| 13  | 备份           | 发布记录、数据和快照进入可移植备份，不同步；恢复后可重新安装                     |
| 14  | 数据主键       | `[artifactId, key]`                                                              |
| 15  | 运行目标       | 只能在本机目标安装；切换目标时关闭应用窗口                                       |
| 16  | Rust 落点      | `cognia-desktop-entries` 加 `cognia-artifact-apps`，src-tauri 只放窗口构造       |
| 17  | 关闭行为       | 有应用窗口时关主窗口只隐藏；冷启动且主窗口从未显示过时，关最后一个应用窗口即退出 |
| 18  | 模块归属       | 发布记录归 `artifact`，安装、数据和快照归 `artifact-app`                         |
| 19  | Agent 上下文   | 提示词说明存储接口；已安装时注入 key 名和值类型，经 PII 门                       |
| 20  | 安装资格       | 无项目的 Artifact 也可以直接安装                                                 |
| 21  | 图标           | 首字或 emoji 色块，或上传图片                                                    |
| 22  | 管理入口       | 设置分区加工具栏「更多」菜单                                                     |
| 23  | 范围           | 本方案只覆盖 S0–S4；S5、S6 各自另立方案并单独拷问                                |
| 24  | 推导：迁移     | 发布记录和数据在数据转移中跟随 artifacts 域                                      |
| 25  | 推导：保留     | 保留当前版、回退候选和被租约引用的版本，各带一份快照                             |
| 26  | 推导：S0       | S0 额外验证外壳在 EDR 下能否执行，以及主窗口隐藏时的数据延迟                     |

现状调查曾在 `1b98a16c32` 跑过 11 个 Jest 套件共 323 项；对抗审查在 `f031dae896` 重跑了 6 个套件共 148 项，两次都通过。拷问期间，在 `17f84d2a9c` 上核对了 ADR-0261 背景一节列出的代码事实。

### 来源

- Anthropic 官方介绍了独立图标、独立窗口、随源更新、分级授权和卸载等行为。本方案有意偏离「随源更新」，改为显式发布。 [发布公告](https://claude.com/resources/articles/install-as-app) · [安装与权限说明](https://support.claude.com/en/articles/18516354-install-an-artifact-as-an-app)
- Cognia 的复用边界与工程约束。 [ADR-0261](../content/docs/zh/adr/0261-an-artifact-app-runs-a-published-revision-in-a-window-the-cognia-host-owns.md) · [ADR-0158 Artifact 与 Canvas](../content/docs/en/adr/0158-artifacts-and-canvas.md) · [ADR-0250 内嵌运行时](../content/docs/en/adr/0250-the-runtime-is-a-headless-kernel-the-desktop-embeds.md) · [ADR-0196 Rust 分层](../content/docs/en/adr/0196-a-library-crate-links-tauri-only-when-asked.md) · [ADR-0251 Sites](../content/docs/en/adr/0251-sites-is-an-optional-app-published-through-the-users-cloudflare-account.md)
