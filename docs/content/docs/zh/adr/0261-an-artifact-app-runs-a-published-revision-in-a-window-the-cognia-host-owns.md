---
title: "0261 — Artifact 应用在 Cognia 宿主拥有的窗口里运行已发布版本"
description: "已保存的 HTML 或 React Artifact 可以安装为桌面上的 Artifact 应用：它有带独立图标的系统入口和独立窗口，数据在更新之后仍然保留。应用运行的是源的不可变发布记录，只有用户发布时才会生成。数据以 Artifact ID 为键存在账户数据库里，应用只能通过一座窄的存储桥访问。窗口、唤起和账户校验由 Cognia 宿主负责。账户锁定、运行目标切换或卸载后，应用随即停止。删除一个已安装的源时，会先征求用户意见。"
---

# ADR 0261 — Artifact 应用在 Cognia 宿主拥有的窗口里运行已发布版本

**状态：** 已接受——部分实现（2026-12-13）：TypeScript 侧（发布记录、安装实例、应用数据和快照、删除保护、设置分区和应用菜单）已在 `c3e4463e52` 合入；原生侧（§6：`crates/cognia-desktop-entries`、`crates/cognia-artifact-apps`、应用窗口）正在构建，在它完成之前，所有构建都关闭安装（`lib/artifact-app/flag.ts`）。
**日期：** 2026-11-26

**相关：**
- [ADR-0158](./0158-artifacts-and-canvas)：Artifact 源、版本、Agent 提案和预览运行时。本 ADR 在它旁边新增发布记录，不改动其中任何部分。
- [ADR-0250](./0250-the-runtime-is-a-headless-kernel-the-desktop-embeds)：§14 的模块归属、端口和 manifest 贡献。新模块 `artifact-app` 遵循这些规则。
- [ADR-0196](./0196-a-library-crate-links-tauri-only-when-asked)：Rust 分层。两个新 crate 遵循这套分层。
- [ADR-0001](./0001-backup-schema-v3)：可移植备份。发布记录和应用数据会纳入其中。
- [ADR-0251](./0251-sites-is-an-optional-app-published-through-the-users-cloudflare-account)：Sites。以后可以直接复用同一份发布记录来发布。

**证据：** 方案 `docs/plans/2026-11-25-artifact-desktop-apps.md`（已按 2026-11-26 的拷问结论改写）。下文的代码事实均在 `dev` 的 `17f84d2a9c` 上核对过。

## 背景

用户经常让 Agent 做些小工具，比如待办、记录表、计算器，得到的是一个 HTML 或 React Artifact。想再用，就得回到那段对话里去找。每天都在用的工具，应该像普通应用一样从系统里直接打开，数据要能保留，Agent 改了源之后还能继续更新。

现状如下。

- Artifact 是账户数据库里的行（`lib/artifacts/dexie-bridge.ts`）。这个库用账户内容密钥加密，而密钥只存在主 WebView 的 JS 内存里，并且同一时刻只能激活一个数据库和一份密钥（`lib/accounts/content-cipher.ts:282-299`、`lib/db/schema.ts:2518`）。每个运行目标都有自己的数据库，远端 Host 上产生的 Artifact 不会镜像到本机。
- Artifact ID 全局唯一。`projectId` 是可选字段，项目只影响可见性（`stores/artifact/artifact-store.ts:527-563`）。
- 交互式 HTML 在 `sandbox="allow-scripts"` 的不透明源框架中运行（`components/artifacts/artifact-preview.tsx:1139`），CSP 设为 `connect-src 'none'`（`lib/artifacts/preview-utils.ts:290`）。在这样的框架里访问 `localStorage` 或 `indexedDB` 会抛异常。目前没有任何 Artifact 提示词提到持久化。运行授权保存在内存里，只在一次预览挂载期间有效（`lib/artifacts/interactive-grant.ts`）。
- 主窗口的关闭按钮遵循 `Ask`／`Tray`／`Quit` 设置，选 `Quit` 会结束进程（`src-tauri/src/window_behavior.rs:36-46`，以及 `src-tauri/src/startup/shell.rs:207-239` 的 `CloseRequested` 处理）。
- Deep link 注册了 `cognia` 和 `cn.cognia.app` 两个 scheme（`src-tauri/tauri.conf.json:117-120`）。仓库里没有任何文件关联、Shell Link 或 AppUserModelID 的代码。
- `artifacts` 和 `artifactVersions` 属于可移植备份表（`lib/data-governance/table-catalog.ts:499-500`），不在账户同步范围内。
- `artifact_delete` 已经是 `consent: "ask"` 的工具（`lib/artifacts/module.ts:83`）。

## 决定

### 1. 记录、所有者，以及模块之间如何衔接

- **Artifact 源**：保持不变，仍归 `artifact` 模块，ID、版本、Agent 提案和 diff 审阅都照旧。
- **发布记录**（`artifactPublications`，归 `artifact` 模块）：用户确认后生成的源的不可变快照。字段为 `publicationId`、`artifactId`、`sourceVersion`、`kind`（`html` | `react`）、可执行内容、`digest`（对清单字段和内容做带长度前缀的编码后取 SHA-256）、`hostBuild` 和 `createdAt`。`hostBuild` 只用于诊断溯源，不拦截任何操作。发布记录属于源而不属于安装，所以卸载后重装不会丢失历史，以后 Sites 和分享也能直接用这份记录发布。发布、读取和保留策略由 `artifact` 模块通过 `api` 对外提供。
- **安装实例**（`artifactAppInstalls`，归新模块 `artifact-app`）：每台设备上每个源最多一个。字段为随机的 `installId`、`artifactId`、当前的 `publicationId`、`readyPublicationId`（本机上最后一个达到运行就绪状态的发布记录）、`fallbackPublicationId`、`state`、`operationGeneration`，以及显示名和图标。安装实例只存在本设备，重装会生成新的 `installId`。
- **应用数据**（`artifactAppData`，归 `artifact-app`）：以 `[artifactId, key]` 为键，而不是以安装为键，这样从备份恢复后重新安装就能接上原来的数据。卸载时清空，卸载前可以先导出。
- **数据快照**（`artifactAppDataSnapshots`，归 `artifact-app`）：以 `[artifactId, publicationId]` 为键，保存该发布记录第一次写入之前的整份数据（见 §3）。发布记录移出保留范围时，对应的快照一并删除。

`artifact` 模块不导入 `artifact-app`。发布通过 `artifact` 的 `api` 入口完成：它写入发布记录，并允许调用方在同一个 Dexie 事务里追加自己的写入，`artifact-app` 就是借此原子地切换安装指针。删除保护（§7）是 `artifact-app` 提供的端口 `artifact-installs`，`artifact` 模块、会话清理和项目级联都以 `requires: "artifact-installs?"` 来询问它；没有提供方时，不做任何保护。工具栏菜单项和审阅界面里的合并按钮，作为 `artifact-app` 的 UI slot 贡献接入。如果工具栏或审阅界面目前还没有 canonical extension point，就新增一个。

以上记录，连同存储协议、导出文件和原生收据，都不带格式、ABI 或 schema 版本字段，只存在当前这一种形状。如果宿主升级后某个旧发布记录跑不起来，启动握手会在截止时间内失败，应用进入错误态，用户可以重新发布。

### 2. 显式发布，下次打开时生效

接受 Agent 提案或直接编辑源，都不会改变应用正在运行的内容。「发布到桌面」会展示将要发布的确切内容，以及它与当前运行版本的差异。发布事务先校验预期的源摘要和前任指针，再在同一个事务里写入发布记录并切换安装实例的指针。遇到并发修改时返回 `source_changed` 或 `revision_conflict`。Artifact 已安装时，Agent 审阅界面会多出「应用修改并发布到桌面」，一次确认完成这两步。已经打开的窗口继续使用启动时绑定的发布记录。

保留以下三类发布记录：当前版本、最后一个达到运行就绪状态的版本（即回退候选），以及仍被活跃租约引用的版本。

### 3. 回滚可以连同数据一起回滚

新发布记录第一次写入数据之前，宿主先给应用数据拍一次快照，每个保留的发布记录对应一份。数据上限是 1 MiB，所以快照的成本很低。回滚时，用户可以选「仅回退代码」，也可以选「代码和数据都回到切换前」。

### 4. 应用有好用的存储，预览不碰真实数据

在应用框架里，受信外壳提供异步的 `cognia.storage.get/set/delete`，以及一个同步的 `localStorage` 兼容层。兼容层在 bootstrap 时一次性预载全部数据（不超过 1 MiB），每次写入都会立即交给受信外壳。配额在本地检查，超出时抛 `QuotaExceededError`。提示词里把 `cognia.storage` 列为首选。

聊天或 Dock 预览提供同样的接口，但背后是内存存储，每次挂载都从空白开始。如果该 Artifact 已经安装，发布确认界面还可以「在应用数据副本上试运行」：拷一份真实数据给新内容用，副本不会回写。

### 5. 窗口、唤起和账户校验由宿主负责

- 固定的静态路由 `/artifact-app` 只渲染一个最小的受信外壳（locale、主题、启动状态）。它所在的窗口标签形如 `artifact-app-<opaque-id>`，使用单独的窄 ACL。这个窗口没有通用 invoke、插件命令，也没有文件、shell、HTTP、下载或弹窗能力。在 Web、移动端或角色不对的窗口里打开该路由，只会显示不可用状态。
- 内容运行在从 `ArtifactPreview` 中提取出来的共享内置 iframe 运行时里（`sandbox="allow-scripts"`，不透明源）。它和外壳之间只有一条专用的 `MessagePort`，外壳会校验消息来源和 frame generation。
- 数据请求的路径是：外壳 → Rust（根据窗口的运行租约解析 scope）→ 主窗口里的窄数据处理器，返回时再校验一次租约。之所以必须经过主窗口，是因为账户密钥只在主 WebView 里。请求负载里不出现安装实例、账户或授权字段。
- 运行租约保存在 Rust 内存里，绑定 `installId`、`publicationId`、窗口标签、账户会话代次和运行目标。每个安装实例最多只有一个窗口。窗口销毁、账户锁定或切换、运行目标切换、卸载或宿主退出时，租约即作废。
- 只要还有应用窗口开着，关闭主窗口就只是隐藏它，既不询问也不退出。如果进程是由应用入口冷启动的，并且主窗口从未显示过，那么关闭最后一个应用窗口时 Cognia 会退出。其他情况沿用现有的关闭行为。

### 6. 系统入口按平台实现，完整的 Dock 身份留到以后

- **macOS：** 在 `~/Applications/Cognia Apps/` 下本地生成一个极小的 `.app`，使用 ad-hoc 签名。它只负责打开 `cognia://artifact-app/<installId>`，然后退出。这个 `.app` 会出现在启动台和 Spotlight 里，也可以固定到 Dock 的应用区。应用运行时，Dock 上显示的是 Cognia 的图标。拥有独立进程和独立 Dock 身份的 app shim 作为后续单独的里程碑。
- **Windows：** 开始菜单里的 `.lnk` 和应用窗口共用每个安装各自的 AppUserModelID（`Cognia.App.<installId>`），并附带 Relaunch 属性。这样应用在任务栏上单独分组、显示自己的图标，也可以固定。
- 两种入口都只携带一个定位符。冷启动、热启动、应用内的「打开」以及 `cognia://artifact-app/<id>`，走的都是同一条 Rust 解析、授权、聚焦链路。重复点击会聚焦已有窗口。
- Rust 代码按职责拆分。`crates/cognia-desktop-entries` 负责创建、校验和删除受管的系统入口，并保存它们的归属收据，完全不了解 Artifact。`crates/cognia-artifact-apps` 负责启动队列、租约和授权状态机，它的命令放在 `tauri-host` 特性之后。`src-tauri` 只新增一个窗口构造模块，形式与 `recorder_window` 相同。
- macOS 是发布门槛。Windows 适配器随版本实现并通过单测，但放在一个默认关闭的开关后面，在真机上验收通过之后才打开。
- 图标可以是本地渲染的首字或 emoji 色块，也可以是用户上传的图片。`.icns` 和 `.ico` 都在本地生成。

### 7. 已安装的源受保护

手动删除一个被安装实例引用的 Artifact、会话或项目时，先提示「该内容已安装为应用」，让用户选「一起卸载」或「取消」。后台清理会跳过已安装的源。被安装实例引用的 Artifact 调用现有的 `artifact_delete` 时，审批弹窗会写明这一点；用户批准后，先卸载应用，再删除 Artifact。如果源因为其他原因变得不可访问，安装实例进入停用状态并关闭窗口，用户可以重新发布或移除它。

### 8. 只在本机目标安装

只有在本机（standalone）运行目标下才提供安装。主窗口切换到其他目标时，应用窗口会关闭，入口改为提示切回本机。我们否决了为应用另开第二个数据库和密钥的做法，因为它会打破单一密钥的设计。

### 9. 进入备份，但不同步

发布记录和应用数据进入可移植备份，在数据转移时跟随 artifacts 域一起迁移。恢复之后，它们以「可重新安装」的状态出现：数据都在，只需要在本机重新创建系统入口。安装实例、收据和租约都只存在本设备，账户同步不同步其中任何一项。

### 10. Agent 知道自己在改的是什么

Artifact 提示词里始终写明存储接口。Agent 编辑一个已安装的 Artifact 时，`artifact-app` 会通过 `context` 贡献告诉它该 Artifact 已安装，并列出当前的 key 名和值类型。贡献里从不包含值本身，发送前还要经过 PII 门。

### 11. 资格、管理入口与范围

本机目标下任何已保存的 HTML 或 React Artifact，无论有没有所属项目，都可以安装。管理入口有两处：一是 `artifact-app` 的设置分区，可以查看状态和发布记录，进行回滚、修复入口、导出和卸载；二是 Artifact 工具栏的「更多」菜单。桌面菜单项直接跳到该设置分区。本 ADR 只覆盖方案中的 S0–S4 阶段。原生能力（通知、快捷键、托盘、模型、MCP、App Actions）和分发（多文件构建、分享、更新频道、跨设备交付）各自需要单独的 ADR 或方案。

## 影响

- Artifact 应用依赖 Cognia。冷启动时要先在后台启动主 WebView，应用才能读到数据。S0 会测量这条路径，并确认隐藏的 WebView 在提供数据时是否被节流。
- 两个平台的差异是有意为之。Windows 首发就有独立的任务栏身份；macOS 能进入应用列表，但应用运行时 Dock 上显示的是 Cognia。
- 新增四张账户表，意味着要升级 Dexie 版本并补充数据治理条目。发布记录、应用数据和数据快照可移植，安装实例只存在本设备。
- 删除内容不再总是一步完成：已安装的源会多出一次选择。所有删除路径都必须遵守这一点，包括会话清理、项目级联删除和 Agent 工具。
- 如果某次 Cognia 升级让旧发布记录跑不起来，表现为启动失败，而不是拒绝加载。补救办法是使用回退版本或重新发布。

## 否决的备选

- **`.cogniaapp` 文档加文件关联（方案初稿）**：它永远不会出现在应用列表里，拖到 Dock 时只能放在文档区。
- **拥有独立 Dock 身份的完整 app shim**：这是正确的终态，但首发成本太高。这一项是推迟，不是放弃。
- **发布记录归安装实例**：重装时会丢失历史，也没法分享发布记录。
- **数据以安装为键**：从备份恢复后，数据会变成孤儿。
- **自动跟随源**：会把编辑到一半的内容推进运行态。审阅界面的合并按钮已经解决了大部分操作负担。
- **只回退代码**：会让旧版本去读被新版本改写过的数据。
- **只提供异步存储**：生成的代码一旦使用 `localStorage`，就会在不透明源框架里抛异常。
- **预览直接写真实数据**：草稿代码可能破坏已安装应用的数据。
- **源删除后静默停用**：用户不会把删掉一段对话和失去一个应用联系起来。
- **数据只存在本设备**：磁盘一坏，数据就没了。
- **允许任意目标安装，或者另开第二个数据库句柄**：都会打破单一激活密钥的设计。
- **版本字段**：只存在当前这一种形状。
- **只用一个 Rust crate**：会把通用的系统入口管理和 Artifact 专属策略混在一起。
- **要求先归属项目**：Artifact ID 本来就是全局唯一的。

## 实施记录

尚未开始。阶段划分、验收标准和故障矩阵见方案文档。
