---
title: "0271 — 插件工作区只展示记录下来的事实，并覆盖所有 Agent 宿主"
description: "插件工作区的图表读自一个没人回读的存储，权限审计一刷新就丢，Strict 姿态什么都没改，凭据存在明文配置里，README 图片按 URL 直接加载，Agent 宿主只认识 Pi。本决定把调用和权限检查记录进 Dexie，让 Strict 和凭据存储名副其实，通过逐字节校验的桌面读取器加载插件媒体，把 README 放进沙箱，把六个 Agent 宿主并入一个只读中心，并让 Cogpack 携带它们的扩展包。"
---

# ADR 0271 — 插件工作区只展示记录下来的事实，并覆盖所有 Agent 宿主

**状态：** 已接受，进行中（2026-12-18）。契约、存储、桌面命令以及概览页的媒体和 README 已完成；其余工作区视图按计划推进。
**日期：** 2026-12-18

**相关：**
- [ADR-0209](./0209-a-cogpack-pins-plugins-and-a-cogset-owns-what-runs)：Cogpack 与 Cogset。Cogpack 新增 Agent 扩展包（§9），插件设置的工作区作用域编辑的是工作区绑定的 Cogset（§7）。已修订。
- [ADR-0210](./0210-a-plugin-can-carry-a-pi-package)：Pi 仍是 Cognia 唯一会安装和启用扩展包的 Agent 宿主（§8）。
- [ADR-0196](./0196-a-library-crate-links-tauri-only-when-asked)：新增的桌面命令都放在 crate 里：媒体读取器和环境变量读取器在 `cognia-plugin-runtime`，Agent 扩展清点在 `cognia-agents`。
- [ADR-0250](./0250-the-runtime-is-a-headless-kernel-the-desktop-embeds)：模块清单（§14）。`chat` 模块把四个媒体渲染器导出给插件界面（§11）。
- [ADR-0155](./0155-plugins-reach-the-host-through-one-door)：连接测试就是一条普通的清单命令（§7）。
- [ADR-0126](./0126-plugin-subsystem-governance)：治理视图读取本文定义的审计日志和 Strict 预览（§4、§5）。

**依据：** 在 `dev` 的 `367688cd1d` 上读到的代码；计划 `docs/plans/2026-12-17-plugins-workspace-v2-redesign.md` 及其可点击原型。

## 背景

### 数据页没有数据

`lib/plugin/utils/analytics.ts` 在 `localStorage` 里维护一个 `PluginAnalyticsStore`。调用会写进去，却没有任何视图读回来，所以这一页没有真实的东西可画。它按设备存放、没有上限，同步和备份也看不到它。

### 审计只在内存里

权限守卫把最近 1,000 条决定放在内存环形缓冲里（`PermissionGuard.getAuditLog`）。一刷新就清空，也无法筛选或导出。

### Strict 只是个标签

`strict` 姿态只改了被拒请求的原因字符串。不声明域名的插件在两种姿态下都会被 `evaluateEgress` 拒绝，权限守卫也从不读取姿态。设置里的提示描述了一个并不存在的区别：它说在 `balanced` 下没有允许列表的插件可以无限制出网。

### 凭据放在明文配置里

文档说 `configSchema` 中标记 `secret: true` 的属性存放在系统钥匙串里。实际上它和插件的其余配置一起保存（`lib/plugin/core/config-secrets.ts`），因此会进入 Dexie、备份和每一份配置副本。也没有办法让字段指向环境变量，或在保存前先验证密钥。

### 媒体按 URL 加载

概览页把清单里的 `screenshots` 当作图片按 URL 显示。桌面端 CSP 只允许来自 `'self'`、`data:` 和 `blob:` 的图片，应用也没有注册资源协议，所以打包在插件里的图片在桌面端加载失败。README 图片在打开页面时直接从第三方加载，相对路径的 README 链接和图片都指向空处。清单也无法声明视频或音频。

### 只有一个 Agent 宿主

Agent 扩展包面板只处理 Pi（`lib/pi-packages/`）。Claude Code、Codex CLI、Gemini CLI、OpenCode 和 Cursor 各有自己的扩展包，可能与 Pi 的重叠，彼此之间也可能重叠，Cognia 却看不到它们。而 `lib/plugin/convert` 早已把这些宿主当作转换生态。

## 决定

### 1. 插件媒体经过逐字节校验的桌面读取器

`PluginManifest.media` 列出概览画廊：`{ type: "image" | "video" | "audio", src, poster?, caption?, alt?, theme? }`。`src` 和 `poster` 是打包内的相对路径或 HTTPS URL。`screenshots` 保留为只含图片的简单形式，画廊两者都展示，媒体在前，按路径去重（`collectPluginGalleryItems`，`lib/plugin/utils/manifest-media.ts`）。不安全的协议会被丢弃。说明文字最多 200 个字符，画廊最多 24 项。

在桌面端，插件媒体一律不按 URL 加载：

- **打包文件**由 `plugin_read_media_entry` 读取。它沿用 `plugin_read_entry_base64` 的不跟随链接的路径约束，根目录取运行时状态给出的插件目录，而不是调用方声称的目录。
- **远程文件**由 `plugin_fetch_remote_media` 通过 `cognia-net` 的固定公网 HTTPS 发送器获取。每一跳都必须是 HTTPS，并在连接前检查是否落在私有、回环、链路本地和唯一本地地址段。最多跟随 3 次重定向，不带 Cookie、不带 `Referer`，使用通用的 User-Agent。URL 最长 4,096 字节。
- **按字节判断内容类型**，从不依据文件名或服务器的 `Content-Type`。只接受一个封闭的图片、视频、音频格式集合。SVG 是唯一的文本格式：带脚本、事件处理器、内嵌 HTML 或实体声明的 SVG 会被拒绝，而且只会通过 `<img>` 显示。
- **大小上限：** 图片 8 MiB，视频或音频 32 MiB。
- **交付方式：** 字节以 base64 返回，通过 `blob:` URL 显示。CSP 只新增 `media-src 'self' blob:`。

远程媒体在用户主动要求之前绝不获取。概览页先画一个占位卡片，写明来源主机，提供“加载一次”和“在浏览器中打开”，所以打开插件页面不会访问任何第三方。错误带稳定的错误码（`PluginMediaError`），只有重试可能有用时才提供重试。Web 版没有读取器，直接使用原 URL。渲染端接口是 `readPluginMedia` / `fetchRemoteMedia`（`lib/plugin/bridge/plugin-media.ts`）和 `usePluginMedia`。

图片通过 `MessageImageCollectionProvider` 接入聊天的灯箱，视频和音频使用聊天的 `VideoBlock` 和 `AudioBlock`。

### 2. 除内置插件外，README 一律视为不可信

README 通过 `MarkdownRenderer` 渲染，对所有非内置插件开启 `untrusted`，并显示一条提示说明这一点。Mermaid 保持开启，数学公式关闭，阅读节奏为 `document`。README 跟随页面本身滚动，不再有内部滚动框。

`MarkdownRenderer` 新增 `documentAssets: { renderMedia, resolveHref? }`：

- **文档里的图片**交给 `renderMedia`，走 §1 的读取管线。桌面端的相对图片在插件根目录内解析；市场条目则对照仓库的原始文件解析。
- **相对链接**通过 `resolveHref` 解析为仓库的文件页面。
- **解析永远不会越过仓库根目录**，路径段都经过编码（`lib/plugin/utils/readme-assets.ts`）。
- **`documentAssetUrlTransform`**（`components/chat/markdown/rendering-policy.ts`）先做这次改写，再交给渲染器自己的 URL 策略，后者仍有最终决定权。

### 3. 遥测是 Dexie 里的按小时汇总

`pluginTelemetry`（Dexie v281）按插件、整点小时、通道和名称各存一行。通道是 `tool`、`api` 或 `command`。每行记录调用次数和失败次数，保存一组固定边界的延迟直方图外加一个溢出桶，以及该小时最后一次失败的错误码。

- **写入：** 记录器批量累积增量并合并进对应行，同一小时内的多个写入方会相加而不会互相覆盖。按定时器刷新，页面隐藏时也会刷新。
- **保留期：** 超过 30 天的行每天最多清理一次。连同数据一起卸载插件时，删除它的行。
- **读取：** 数据页只读这些行（`usePluginTelemetry(id, range)`），外加实时来源：速率限制桶、存储估算、定时运行健康度。
- **推荐：** `rankPluginRecommendations` 也读这些行（§10）。

`PluginAnalyticsStore` 及其 `localStorage` 键一并删除。命令每次运行只计一次，在实际执行它的路径上计入：清单命令在插件的 `onCommand` 处理时计入；插件自己注册的命令（`ctx.commands`、快捷键、VS Code 扩展命令）在契约注册表处经 `observeCommandExecutions` 计入。指向某个命令或斜杠命令的快捷操作或托盘项，在该目标实际运行处计入（其注册表条目标记为 `forwards`），因此一次点击只计一次；带内联 `run` 的则按其自身计入。被守卫拒绝的运行不计入；由另一个命令调起的命令按其自身的一次运行计入。

### 4. 权限审计持久化，并可导出

守卫的每个决定（`check`、`grant`、`deny`、`revoke`、`request`）写两份：

- 写入内存环形缓冲，作为即时视图；
- 批量写入 `pluginAuditLog`（Dexie v281），页面隐藏时也会写入。

账户数据库加密时，这些行同样静态加密。保留 90 天，最多 50,000 行。`queryPluginAuditLog` 和 `countPluginAuditLog` 可按插件、权限、动作和时间筛选；`exportPluginAuditLog` 导出 CSV 或 JSON。读取失败时从环形缓冲作答，并标明来源。连同数据一起卸载插件时，删除它的行。

### 5. Strict 名副其实

- **权限：** 在 `strict` 下，插件已声明、原本会静默执行的权限改为每次调用都要确认，除非用户为它保存过 `allow` 决定（`PermissionGuard.getEffectiveDefaultTier`、`isPostureConfirmed`）。守卫在每次检查时都读取姿态。
- **网络：** 在 `strict` 下，显式通配的 `allowedDomains: ["*"]`（以及 `*` 规则）什么都不放行。用户仍可以在插件的允许列表编辑器里添加具名域名（§7），这些域名照常放行。

  姿态只作用一次，作用在所有关卡共用的有效允许列表上：`ctx.network`、Rust 出网关卡、webview CSP 和提升后的宿主工具。切换姿态时，结果会重新下发给原生关卡；对于 CSP 在加载时就固定的插件，界面会提示重新加载。不声明域名的插件和从前一样，在两种姿态下都被拒绝。
- **预览：** 开启 Strict 之前，治理视图会展示将要发生的变化。它依据声明和已保存的决定计算，而不是依据运行中的守卫，所以已安装但未加载的插件同样计入（`computeStrictPostureImpact`）。预览列出将改为需确认的权限，以及通配出网将被停止的插件。
- **文案：** 设置提示改为准确描述上述行为。

**速率限制**可以按桶的键编辑。一个键的限额作用于所有插件在该键上的桶，所以配额在治理视图里编辑，而不是在单个插件的页面上。用户的覆盖值存放在插件策略存储中（`cognia.plugins.rate-limits`）。每个插件的实时桶状态可以订阅（`snapshot`、`subscribe`），供它的数据页使用。

### 6. 工作区布局

- **页头：** 遵循 `FeaturePageHeader` 的插槽顺序：先刷新，再是操作（带待更新数的“检查更新”、带成员数的 Cogset 切换器），最后是主操作“安装”菜单。
- **开发者工具：** 固定在导航底部，第二行显示 Cognia CLI 状态；CLI 状态标签不再放在页头。
- **插件库：** 行内显示钥匙图标和权限数量，包含敏感权限时显示为琥珀色。
- **概览：** 详情面板足够宽时，事实栏在阅读栏旁边保持吸顶。

### 7. 插件设置：两个作用域、凭据、连接测试、工具和域名

**作用域。** 插件设置有全局作用域。当打开的工作区绑定了一个包含该插件的 Cogset 时，还有工作区作用域，编辑的是该 Cogset 中这个插件的配置（`getPluginConfigScopes`、`savePluginConfig`、`resetPluginConfigField`）：

- 工作区配置为空时，重新继承全局配置。
- 在某个 Cogset 已应用时保存全局配置，会同时写入该 Cogset，结果里会写明是哪个 Cogset。
- 预期内的失败带稳定的 `PluginSettingsError` 错误码。

**凭据。** `secret: true` 的值是凭据：

- 在桌面端，宿主通过现有的密钥存储把它放进系统钥匙串（命名空间 `plugin-config`，键由账户、插件和字段组成），保存的配置里只留占位符 `$KEYCHAIN`。Dexie、同步、备份、Cogset 和 Cogpack 看到的永远只有这个占位符。
- 已保存配置里发现的明文密钥，会在第一次读取或保存时迁走。
- 没有钥匙串的构建（Web、手机、CLI）仍把它留在保存的配置里，设置页会说明这一点。
- 插件照旧通过 `ctx.config` 和 `ctx.configuration` 读到真实值。

**环境变量引用。** 值可以写成 `$ENV:NAME`，表示 Cognia 进程的一个环境变量：

- 只在用户亲手输入的位置解析。设置保存时把路径和变量名记在 `PluginRow.userOverrides` 里。清单默认值、插件自己写入的值或导入的配置，在用户批准之前都按字面量处理，所以插件无法自行决定读哪些变量。
- 在桌面端通过 `plugin_config_read_env` 解析：它只回答传入的可移植变量名，每次最多 64 个，从不列出整个环境。CLI 中同样可以解析。
- 在浏览器、手机和无界面多用户 Host 上从不解析，因为后者的环境属于它的运维方。
- 在 macOS 上，从访达打开的应用继承的是 launchd 的环境，而不是登录 shell 的环境。设置页对未设置的变量如实显示为未设置，不去猜测 shell。

**连接测试。** `PluginManifest.configTest: { command, timeoutMs? }` 指向插件自己的一条命令。设置页用未保存的值运行它，值放在 `PluginCommandContext.configCandidate` 里：用户没有重新输入的密钥会被读回，`$ENV` 引用会被解析。命令在中止信号下运行（默认 15 秒，范围 1–120 秒）。处理函数通过 `payload.ok` 作答；抛出错误算失败，正常结束且未表示异议算通过。命令不得持久化这份候选配置（`testPluginConfig`）。

**工具。** 每个 Agent 工具都显示估算的上下文开销，即对其名称、描述和输入 schema 做本地 token 估算的结果。每个工具都可以单独关闭：关闭的工具仍保持注册，但从下一轮起，Agent 工具列表不再包含它，派发器也会拒绝它。这一设置存为 `userOverrides.disabledTools`（`getPluginCapabilityBudget`、`setPluginToolEnabled`）。

**域名。** 用户可以给插件声明的允许列表添加域名，也可以移除已声明的域名（`getPluginNetworkAllowlist`、`updatePluginNetworkAllowlist`）。条目会被规范化：可以是主机名、URL（取其主机）或 `*`；端口、名称内部的通配符和格式错误的名称会被拒绝。移除全部域名即拒绝一切出网。webview 的 CSP 和 Node 插件的作用域在加载时固定，所以结果会说明何时需要重新加载。

`PluginRow.userOverrides` 不建索引，因此无需升级 schema。插件发现流程现在会保留行上由宿主管理的字段，不再在每次启动时重写它们。

### 8. 六个 Agent 宿主，一个只读中心

中心列出 Pi、Claude Code、Codex CLI、Gemini CLI、OpenCode 和 Cursor（`AGENT_PACKAGE_HOSTS`）。宿主 id 就是插件转换的生态 id，所以不需要映射表。

- **Pi** 保留自己的模型，是 Cognia 唯一会安装、更新和启用扩展包的宿主。
- **其余五个**由 `agent_extension_inventory(projectRoot)`（`crates/cognia-agents/src/extension_inventory/`）清点。它从各宿主存放设置文件的位置读取用户级和项目级设置，遵循各宿主的主目录覆盖设置，不写入任何东西。Cursor 只读取本地文件。

对这五个宿主，中心只提供读取范围内能做到的事：

- **预算：** 跨宿主的统一上下文预算（`computeAgentHostsBudget`）。
- **冲突：** 同一扩展包装在多个宿主上，以及同一宿主内的能力重叠（`detectHostConflicts`）。
- **转换：** 通过 `lib/plugin/convert` 做保真度评估和转换（`assessHostPackage`）。
- **在 Cognia 之外安装：** 给出宿主自己的命令，供复制（`hostNativeCommand`）。

在这些宿主上安装或启用扩展包，仍由宿主自己负责：设置文件归它们所有，再多一个写入方就会与它们产生竞争。

### 9. Cogpack 携带 Agent 扩展包

`CogpackManifest` 新增 `agentPackages[]`：

- **字段：** 每一项包含 `host`、`name`、`version?`、`scope`（`user` 或 `project`）和 `source`（`{ kind, spec, marketplace? }`）。
- **只导出可复现的来源：** 只有能重新获取的来源才会导出；本地路径不会导出。
- **版本：** `COGPACK_SCHEMA_VERSION` 变为 2。导出时写入能容纳其内容的最低 schema：不带 Agent 扩展包的 Cogpack 仍是 schema 1，旧版本照样能打开。导入读取 1 和 2，其他一律拒绝（`COGPACK_READABLE_SCHEMA_VERSIONS`）。
- **成员：** Cogpack 可以只带插件、只带 Agent 扩展包，或两者都带；空的 Cogpack 仍会被拒绝。只带 Agent 扩展包的 Cogpack 导入时不得创建 Cogset，因为激活一个空 Cogset 会关闭所有插件；这类包的安装记录因此不关联 Cogset。
- **导入计划：** Pi 的条目通过 Pi 变更路径安装到导入时指定的工作区（`workspaceRoot`）；其他宿主的条目列为手动步骤，并附上各自的原生命令。
- **命名：** 格式名称不变，类型名和界面文案里都不出现“v2”。

更新差异和传输安装也会读取 Agent 扩展包。

### 10. 发现页搜索所有来源

- **搜索：** 覆盖内置、工作区、精选以及所有已配置的市场来源。
- **收藏（已实现）：** 发现页的每张卡片和详情上都有星标。不同来源可能发布相同的插件 id，因此收藏以来源加插件 id 为键；收藏按账户存储（`plugin-marketplace-store`），切换账户不会带过去，删除账户时一并删除。
  - 收藏视图与搜索、来源和排行同时生效。
  - 收藏会保留插件的名称、描述和作者。来源不再列出该插件，或来源已被移除时，它仍留在视图中并标为不可用，直到用户移除。来源无法连接时如实说明，不会当作已下架。
  - 注册表和 Open VSX 分页返回结果，因此视图会就当前页面上找不到的插件逐个查询这两个来源，且仅在视图打开时查询。
- **推荐（已实现）：** `rankPluginRecommendations` 在本机依据最近 30 天的遥测（§3）计算，读取和得出的内容都不会发送出去。
  - 已安装的插件运行工具或命令满 5 次即视为常用。插件自己的 `ctx.*` 调用不计入，因为后台任务也会产生这类调用。运行次数计入它声明的每项能力。
  - 候选插件是页面已经取得的注册表条目。GitHub 目录和 Open VSX 不列出能力，因此不会推荐其中的插件。不使用工作区信号。
  - 每条推荐都说明理由：共有的能力、具备该能力的常用插件，以及该插件的运行次数。
  - 不推荐已安装的插件、当前平台无法运行的插件，以及标为“不感兴趣”的插件。“不感兴趣”按账户保存，可在提示消息中撤销，也可稍后在推荐区恢复。
  - 没有使用记录时不显示推荐区，只显示精选。得分相同时按插件 id 排序。
- **Cogpack 货架：** GitHub 的 `marketplace.json` 目录新增 `cogpacks` 数组，格式为 `{ name, description?, version?, url, sha256, publisherKey }`。`url` 是仓库内相对路径或 HTTPS 地址，`sha256` 固定文件字节，`publisherKey` 是 Cogpack 签名必须通过验证的公钥（ADR-0209）。发现页把这些 Cogpack 放在一个货架上展示，并通过常规的 Cogpack 导入流程安装；任何不匹配都会被拒绝。
- **推荐来源：** `cognia-labs/cognia-plugins@marketplace`。该分支存放构建好的插件包及其目录，因为从 GitHub 安装时不做构建，入口是 TypeScript 源码的插件会被拒绝。该分支由仓库的发布任务写入。尚未保存任何来源时，Discover 会直接给出一键添加；点击之前不发起任何请求。
- **注册表：** 可选。构建时用 `NEXT_PUBLIC_COGNIA_PLUGIN_REGISTRY_URL` 指定；未指定时，发现页不提供注册表来源及其排行，也不发出任何请求。
- **GitHub 插件的更新：** 从 GitHub 仓库安装的插件，会与该仓库已保存目录中列出的版本比较，并通过与注册表更新相同的暂存事务安装。GitHub 上的包没有签名，因此自动更新只提示、不安装。没有任何已保存目录列出的插件无法检查更新。
- **无法读取的来源：** 发现页会列出读取失败的 GitHub 来源及原因，此时不显示空状态。
- **发现首页：** `/discover` 的搜索覆盖那里的所有分类，以及已保存来源的目录。它只查找本次会话已持有的目录，因为输入搜索词不应消耗 GitHub 每小时的请求额度。尚未读取的来源会被列出，并提供读取按钮；读取失败的分类或来源会连同原因一起列出。插件注册表和 Open VSX 只在插件页搜索。

### 11. 模块边界

`components/chat/renderers/{image-block,video-block,audio-block,message-image-collection}.tsx` 加入 `scripts/gates/module-ownership.json` 中 `chat` 模块的 `api`，插件界面因此复用聊天的灯箱和播放器，而不是复制一份。

## 考虑过的方案

- **保留 `localStorage` 统计存储并据此画图。** 否决：它按设备存放、没有上限，同步和备份都覆盖不到，而且从来没人读它。
- **为插件文件注册资源协议。** 否决：它会为每个页面放宽 CSP，而且仍按文件名放行内容。逐字节校验的读取器能让 CSP 停留在 `blob:`。
- **自动加载 README 和画廊媒体。** 否决：打开插件页面就会访问第三方。
- **在全部六个宿主上安装和启用扩展包。** 否决：每个宿主都拥有自己的设置文件和更新流程。只做读取、比较和转换，再把宿主自己的命令交给用户。
- **单独的 Agent 包格式。** 否决：只为多一组成员就多出一种包类型。Cogpack 增加一个字段，并继续读取旧 schema。
- **Strict 只管权限。** 否决：这样的姿态仍然承诺了它做不到的网络加固。拒绝通配出网，是 `balanced` 尚未执行的唯一一条网络规则。
- **只通过 `ctx.configuration.getSecret` 提供密钥。** 否决：现有插件都通过 `ctx.config` 读配置。钥匙串占位符既保留了这条读取路径，又让真实值不出现在任何副本里。

## 影响

- **`packages/plugin-contract` 变更：** `PluginManifest.media`、`PluginManifest.configTest`、`PluginCommandContext.configCandidate`、`PluginUserOverrides`、配置校验中的 `$KEYCHAIN` / `$ENV:` 引用字符串、Cogpack schema 2、`AGENT_PACKAGE_HOSTS` 以及命令注册表的 `observeCommandExecutions`。作者工具包的固定版本因此失效，将随下一个 cognia-plugins 版本重建；该版本同时带上目录的 `cogpacks` 数组。
- **Dexie v281** 新增 `pluginTelemetry` 和 `pluginAuditLog`，两者都已登记在数据治理目录中。
- **新增桌面命令：** `plugin_read_media_entry`、`plugin_fetch_remote_media`、`plugin_config_read_env` 和 `agent_extension_inventory`。它们都是仅限客户端本地的命令，已登记在命令目录中，无界面 Host 会拒绝它们。
- **打包的 CSP** 新增 `media-src 'self' blob:`。
- **两个模块基线**各增加两条边，例外记录在 `scripts/gates/baseline-exceptions/` 下。
- **分阶段计划**见 `docs/plans/2026-12-17-plugins-workspace-v2-redesign.md`。
