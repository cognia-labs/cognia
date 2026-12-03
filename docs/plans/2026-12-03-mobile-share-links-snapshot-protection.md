# 移动端系统分享、HTTPS 应用链接与敏感页快照保护方案

| 项目     | 内容                                                                                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态     | WP3、WP1 Android、WP2 Android 已实现（2026-12-04）；WP1 iOS 与 WP2 iOS 等 Team ID                                                                 |
| 日期     | 2026-12-03                                                                                                                                        |
| 范围     | Android 与 iOS 原生壳（`mobile/`）、分享落地页 `app/(app)/share-target/`、深链解析与路由、敏感页面的原生快照遮挡                                  |
| 来源     | [2026-12-03 移动端原生能力审计](../evidence/2026-12-03-mobile-native-capabilities-audit.md) F5、F6、F23（修复轮次中排期，不在本轮实现）           |
| 相关     | ADR-0014、ADR-0015（Capacitor 移动壳）、ADR-0037（公开分享）、ADR-0170（Relay）、F18/F22 已落地的相机回执与分享去重（`5baa683853`、`24b0d95349`） |
| 评审角色 | 移动壳（Android / iOS）、分享与聊天输入、cognia-services（应用链接关联文件）、发布与签名                                                          |

> **执行摘要**
>
> - **F6 系统分享**：Android 在现有纯文本分享之外接收图片、视频和文件（`ACTION_SEND` / `ACTION_SEND_MULTIPLE`）；iOS 新增 Share Extension。两端都在原生侧把内容流式复制进应用自己的存储，Web 侧通过一个小插件按 `shareId` 领取，放进草稿后再释放。复用 F18 的“草稿落库后才确认”和 F22 的“已完成分享不重放”。
> - **F5 应用链接**：为一个第一方 HTTPS 域名配置 Android App Links（`autoVerify`）和 iOS Universal Links（Associated Domains），先覆盖配对邀请和公开分享两类链接。关联文件由 cognia-services 托管，合同先落那边，再在这里升级版本锁。
> - **F23 快照保护**：Web 侧用一个引用计数的 `useSensitiveScreen()` 标记展示秘密的页面。Android 设置 `FLAG_SECURE`；iOS 在应用失去活跃时盖一层遮罩。浏览器与桌面明确不生效，并在类型、界面和测试三处注明。
> - **决策（2026-12-03）**：Q1 应用链接用分享服务所在的源；Q2 App Group 用 `group.com.cognia.mobile`，Team ID 在 iOS 部分开工时提供；Q3 Android 敏感页禁止截图，保留页面上的复制与导出。

## 1. 现状

### 系统分享（F6）

- Android 清单只声明了 `ACTION_SEND` + `text/plain`（[`AndroidManifest.xml`](../../mobile/android/app/src/main/AndroidManifest.xml)）。[`MainActivity.java`](../../mobile/android/app/src/main/java/com/cognia/mobile/MainActivity.java) 把 `EXTRA_TEXT` 改写成 `cognia://share?text=…&shareId=<uuid>`，交给 Capacitor App 插件的 `appUrlOpen`。
- Web 侧由 [`lib/navigation/cognia-deeplink.ts`](../../lib/navigation/cognia-deeplink.ts) 解析为 `share_target`，[`app/(app)/share-target/page.tsx`](<../../app/(app)/share-target/page.tsx>) 在发起时的账号与 Host 范围内建会话、入队（`enqueueOnceInScope`，键 `share-<shareId>`），[`lib/capacitor/share-intent.ts`](../../lib/capacitor/share-intent.ts) 记录已完成的分享，防止 Activity 重建时重放。
- iOS 没有 Share Extension，`mobile/ios/App/App/` 只有主应用目标。
- 聊天输入已有附件管线：[`composer-attachment.ts`](../../components/mobile/chat/composer-attachment.ts) 的 `onUnreadable`（F19）和 [`chat-drafts.ts`](../../lib/db/chat-drafts.ts) 的 `waitForDraftAttachments`（F18）。

### 应用链接（F5）

- 两端只注册了自定义 scheme：`cognia` 和 `cn.cognia.app`（Android 两个 `autoVerify="false"` 的 `VIEW` 过滤器，iOS `CFBundleURLSchemes`）。iOS 授权文件 [`App.entitlements`](../../mobile/ios/App/App/App.entitlements) 只有 `aps-environment`。
- iOS [`AppDelegate.swift`](../../mobile/ios/App/App/AppDelegate.swift) 已把 `application(_:continue:restorationHandler:)` 转给 `ApplicationDelegateProxy`，Universal Link 到达后会作为 `appUrlOpen` 交给 [`lib/capacitor/deeplink.ts`](../../lib/capacitor/deeplink.ts)。缺的是授权、关联文件和 HTTPS 路由解析。
- 对外链接的现有形态：配对邀请 `<webOrigin>/pair#payload=cgnp3|…`（[`lib/qr/pair-link.ts`](../../lib/qr/pair-link.ts)，片段不发往服务器）；公开分享走 `DEFAULT_SHARE_URL`（[`lib/share/default-endpoint.ts`](../../lib/share/default-endpoint.ts)）。会话链接是私有导航，只对自己的 Host 有意义，本方案不纳入。
- Host 自己服务的 Web 客户端地址因 Host 而异（局域网地址、隧道），无法为它们做域名验证。应用链接只能落在一个固定的第一方域名上。

### 快照保护（F23）

- 两端都没有任何快照或截屏保护（`FLAG_SECURE`、`setRecentsScreenshotEnabled`、iOS 失活遮罩均无）。
- 手机上展示或输入秘密的页面：账号同步恢复密钥（[`components/account/sync/recovery-key-setup.tsx`](../../components/account/sync/recovery-key-setup.tsx)、`recovery-key-form.tsx`、`first-device-setup.tsx`）、移动备份口令（[`components/mobile/backup/mobile-backup-section.tsx`](../../components/mobile/backup/mobile-backup-section.tsx)）、Provider 与搜索服务密钥（`/me/providers`、[`search-provider-key-list.tsx`](../../components/mobile/me/search-provider-key-list.tsx)）、账号解锁（[`account-lock-screen.tsx`](../../components/account/account-lock-screen.tsx)）、配对页的邀请内容（`/pair`）。
- 已有原生插件写法可以照搬：Android [`CogniaDeviceServicesPlugin.java`](../../mobile/android/app/src/main/java/com/cognia/mobile/CogniaDeviceServicesPlugin.java)，iOS [`CogniaAppHandoff.swift`](../../mobile/ios/App/App/CogniaAppHandoff.swift)。

## 2. WP1 · 系统分享接收图片与文件（F6）

### 设计

- **一份清单，两端同形**：原生侧为每次分享生成 `shareId`，把每个条目写成 `{ name, mimeType, size, path }`，文字和链接仍走现有 `text` / `url`。清单和文件放在应用私有目录 `share-intake/<shareId>/`（Android 用 `cacheDir`，iOS 用 App Group 容器）。
- **领取插件 `CogniaShareIntake`**：`take({ shareId })` 返回清单，`release({ shareId })` 删除目录，`pending()` 列出尚未领取的分享（iOS 用，见下）。Web 侧用 `Capacitor.convertFileSrc(path)` + `fetch` 读成 `File`，交给现有附件管线。
- **确认时机**：沿用 F18 的规则。附件进入草稿（`waitForDraftAttachments` 返回）后才 `release` 并 `markShareFinished`。中途被回收时，下次启动从 `pending()` 恢复，`enqueueOnceInScope` 的键保证不会重复入队。
- **范围不漂移**：领取发生在分享页已经捕获的账号与 Host 范围内（F29 的做法），范围变化时不领取，提示后保留在 `pending()` 里。

### Android

- 清单增加 `ACTION_SEND` 与 `ACTION_SEND_MULTIPLE`，MIME 为 `image/*`、`video/*`、`application/*`、`text/*`（保留 `text/plain` 的文字分支）。
- `MainActivity` 读 `EXTRA_STREAM` 与 `ClipData`，在持有临时读权限期间于后台线程流式复制。上限跟随输入框（2026-12-04 决定）：最多 6 个文件、每个 ≤10 MiB，与 `COMPOSER_MAX_ATTACHMENTS` / `COMPOSER_MAX_ATTACHMENT_BYTES` 一致，草稿也只保存这个大小以内的文件；超出的条目在清单里标 `skipped`（`too_large` / `too_many` / `unreadable`），分享页说明原因。文件名经 `OpenableColumns.DISPLAY_NAME` 取得并净化，磁盘上用固定名 `item-<n>`。只读其他应用提供的 `content://`，拒绝 `file://` 和本应用自己的 provider。深链只带 `shareId` 和 `files=1`。

### iOS

- 新增 `CogniaShareExtension` 目标，主应用与扩展共用 App Group（Q2）。扩展用 `NSItemProvider` 按 `public.image`、`public.movie`、`public.file-url`、`public.url`、`public.plain-text` 加载，写入 App Group 容器和清单后结束。
- 公开 API 不允许 Share Extension 直接打开宿主应用（`NSExtensionContext.open(_:completionHandler:)` 只在少数扩展点可用），所以扩展完成时只提示“已保存到 Cognia，打开 Cognia 继续”。宿主应用在启动和回到前台时调用 `pending()`，有待领取的分享就打开分享页。
- 扩展进程内存受限（Apple 未公开具体上限），一律按文件 URL 流式复制，不把内容读进内存。

### 测试

- Jest：`share-intent` 扩展到文件清单；分享页在范围变化、领取失败、部分条目不可读（复用 `onUnreadable`）、重复启动时的行为；深链解析拒绝在 URL 里携带文件路径。
- 原生：Android 插桩测试覆盖单个和多个 `content://`、超限、文件名净化；iOS 扩展的单元测试覆盖清单写入与清理。
- 真机：见第 5 节矩阵。

## 3. WP2 · HTTPS 应用链接（F5）

### 设计

- **域名（Q1，已定）**：用分享服务所在的源（`DEFAULT_SHARE_URL`），在它上面托管 `/.well-known/assetlinks.json` 和 `/.well-known/apple-app-site-association`。它已经是第一方服务，由 cognia-services 部署，不用多开一个服务。
- **覆盖的链接**：`/pair#payload=…`（邀请；片段不发往服务器，保持现有的秘密不落日志的性质）和公开分享查看路径。路径清单在关联文件和 Android 过滤器里逐条写明，不用通配整个域名。
- **合同先行**：关联文件的生成和托管属于 cognia-services。先在那边加端点和测试，再在这里升级 `integrations/cognia-services.json` 版本锁（`pnpm cognia-services:check`）。
- **App 未安装时**：同一个 HTTPS 地址打开 Web 页面，`/pair` 本来就能在浏览器里兑换邀请，分享查看页本来就是公开页面。

### 改动

- Android：新增 `android:autoVerify="true"` 的 `VIEW` 过滤器（`https` + 域名 + 路径前缀）。`assetlinks.json` 的证书指纹取发布签名证书，与发布流程已有的 `ANDROID_SIGNING_CERT_SHA256` 一致；发布预检增加一致性检查。
- iOS：`App.entitlements` 增加 `com.apple.developer.associated-domains` 的 `applinks:<域名>`；AASA 的 `appIDs` 用 `<TeamID>.com.cognia.mobile`（Q2）。
- Web：`lib/navigation/cognia-deeplink.ts` 接受这两类 HTTPS 地址并映射到已有的 `pair_qr` 与分享查看路由；其余 HTTPS 地址不认领，交回系统浏览器。

### 风险与待验证

- 没有 Google 服务的 Android 设备（例如 HMS 机型）上，App Links 的域名验证是否完成需要真机确认。未验证时系统会走浏览器或选择器，Web 页面上保留“在 App 中打开”（`cognia://`）作为回退。
- Apple 通过自己的 CDN 拉取 AASA，域名需要对它可达。

### 测试

- Jest：HTTPS 地址解析（认领、拒绝、片段中的邀请、查询中的邀请按现有规则只读不产出）。
- 发布脚本：`assetlinks.json` 指纹与发布证书一致，否则失败。
- 真机：`adb shell pm get-app-links com.cognia.mobile` 显示 `verified`；iOS 从备忘录、信息和 Safari 点链接直接进入 App。

## 4. WP3 · 敏感页快照保护（F23）

### 设计

- **一个标记，引用计数**：`useSensitiveScreen()`（或 `<SensitiveScreen>` 边界）在挂载时登记、卸载时注销，计数大于零即为敏感状态。回到前台时按当前计数重新同步，防止原生状态与页面不一致。
- **原生插件 `CogniaPrivacy.setSensitive({ on })`**：Android 在 Activity 窗口上设置或清除 `WindowManager.LayoutParams.FLAG_SECURE`（Q3 已定：截屏、录屏和最近任务缩略图都为空白；恢复密钥等通过页面上已有的复制与导出保存）。iOS 在 `applicationWillResignActive` 时、敏感状态下盖一层品牌遮罩，`applicationDidBecomeActive` 时移除（壳没有 Scene Delegate，用 AppDelegate 回调）。
- **覆盖页面**：第 1 节列出的恢复密钥、备份口令、密钥列表与编辑、账号解锁、配对页邀请内容。新页面展示秘密时同样包一层。
- **刻意不生效（三处标注）**：浏览器与 Tauri 下插件不存在，`setSensitive` 为空操作。类型注释写明，相关设置说明里标注“仅手机生效”，并有测试固定这一点。
- 社区插件（如 `@capacitor-community/privacy-screen`）是全局开关，并且需要先确认与 Capacitor 8 兼容。按页面切换的需求更适合在树内实现，评审时再比较。

### 测试

- Jest：引用计数（嵌套、快速切换、卸载、回到前台重新同步）；每个覆盖页面挂载时登记；浏览器与 Tauri 下为空操作。
- 原生：Android 插桩测试检查窗口标志；iOS 单元测试检查遮罩的加入与移除。
- 真机：最近任务里看到空白或遮罩；Android 截屏被系统拒绝；页面上的复制与导出仍可用。

## 5. 设备验收矩阵

| 场景                                  | iPhone | GMS Android | HMS Android         |
| ------------------------------------- | ------ | ----------- | ------------------- |
| 分享单张图片、多张图片、PDF、超限文件 | ✓      | ✓           | ✓                   |
| 分享后系统回收进程再打开              | ✓      | ✓           | ✓                   |
| 分享时切换账号或 Host                 | ✓      | ✓           | ✓                   |
| 点邀请链接（已安装 / 未安装）         | ✓      | ✓           | ✓（验证状态待确认） |
| 点公开分享链接                        | ✓      | ✓           | ✓                   |
| 恢复密钥页进最近任务 / 截屏           | ✓      | ✓           | ✓                   |

## 6. 决策记录（2026-12-03）

- **Q1 应用链接域名**：用分享服务所在的源。少一个部署；代价是链接与分享服务共用生命周期。
- **Q2 Apple 标识**：App Group 用 `group.com.cognia.mobile`。Team ID 不在仓库里，WP1 的 iOS 部分和 WP2 开工时由维护者提供。
- **Q3 截图策略**：Android 敏感页用 `FLAG_SECURE` 禁止截图与录屏，保留页面上现有的复制与导出入口。

## 7. 顺序与回退

1. WP3 最独立，先做；回退方式是去掉标记，原生插件保持空操作。
2. WP1 的 Android 部分可以与 WP3 并行；iOS 部分等 Team ID。
3. WP2 等 Team ID，并先在 cognia-services 落合同。回退方式是移除授权和过滤器，自定义 scheme 一直保留。

每个工作包随附 changeset（用户可见），原生改动随附真机验收记录，写回审计账本对应条目。

## 8. 进度

- **WP3（2026-12-04）**：`lib/capacitor/privacy-screen.ts`（引用计数、串行发送、回到前台重发）、`hooks/use-sensitive-screen.ts`、原生 `CogniaPrivacyPlugin.java` 与 `CogniaPrivacy.swift`（`CogniaPrivacyShield` 由 AppDelegate 驱动），第 1 节所列页面全部接入，配对页只在持有邀请的步骤生效。设置 → 安全新增“敏感页面”一行，按平台说明效果，浏览器与桌面标注不生效。已验证：Jest、原生接线测试 `mobile/scripts/privacy-screen-native-policy.test.mjs`、Android 主代码与插桩测试编译通过、Swift 对 Capacitor 8.6.0 类型检查通过。未验证：插桩测试运行与 iOS 遮罩的真机效果（没有连接设备）。
- **WP1 Android（2026-12-04）**：`CogniaShareIntakeStore`（纯 Java：命名、上限、复制、清单）、`CogniaShareIntake`（读取分享 URI，后台复制）、`CogniaShareIntakePlugin`（`take` / `release` / `pending`）；Web 侧 `lib/capacitor/share-intake.ts`，分享页把文字与文件写进所选对话的草稿（新对话先读文件再建会话），草稿写入后才 `release`，范围变化时什么都不写、保留副本；启动时 `pending()` 里未完成的分享重新打开分享页，已完成但未释放的顺手释放。已验证：Jest、JVM 测试 8 项、原生接线测试、Android 编译。未验证：`content://` 适配层只做了编译，真机矩阵未跑（没有连接设备）。
- **WP2 Android（2026-12-04）**：cognia-services 的分享 Worker 新增第二条路由 `share.cognia.cn/.well-known/assetlinks.json`（`services/share-server/worker/src/app-links.ts`），声明由密钥 `SHARE_ANDROID_CERT_SHA256` 生成：未配置返回 404，格式错误返回 500，不会发布一份什么都验证不了的声明。自托管的 Rust 分享服务不提供它：它没有自己的 App 可以担保，官方 App 也只认领 `share.cognia.cn`。这边：`AndroidManifest.xml` 新增唯一一个 `autoVerify="true"` 过滤器，逐条列出 `/pair`、`/pair/`、`/share/view`、`/share/view/`；`lib/navigation/cognia-deeplink.ts` 只认领本构建默认分享服务（`defaultShareBaseUrl`）上的这几条路径，邀请从片段（或查询）取，分享链接成为新路由 `open_share_view`，未认领的 HTTPS 链接在 `raw` 里去掉片段，免得密钥或邀请进日志。分享链接打开的是应用内的副本 `/share/import`，而不是公开的 `/share/view`：后者在应用运行时之外，跳过去会拆掉正在运行的应用；副本带 `source=app-link` 标记时从链接所在的分享服务读取（`lib/capacitor/share-view-link.ts`），即使用户把自己的分享指向了别的服务器也能打开官方链接。发布：`android-release.mjs app-links` 在构建前请求线上声明，没有列出 `com.cognia.mobile` 与发布证书就让发布失败（`release.yml` 新增一步，`workflow-contract.test.mjs` 固定其顺序）。`mobile/scripts/android-app-links.test.mjs` 固定过滤器形状、主机与默认分享服务一致，并在设置 `COGNIA_SERVICES_ROOT` 时核对 Worker 的包名与路由。已验证：Jest、node 测试（含对本地 cognia-services 检出的合同测试）、Worker 的 vitest 与类型检查、Gradle 清单合并。未完成：cognia-services 提交尚未推送，因此没有升级版本锁；Worker 未部署、密钥未设置，在那之前下一次 Android 发布会被新检查拦下；真机 `pm get-app-links` 验证未跑。
- **本机 iOS 构建前提**：`mobile/ios/App/Pods/`（不入库）在这台机器上仍是 `@capacitor/ios` 8.5.2 时生成的，Podfile 与 Podfile.lock 已是 8.6.0，直接 `xcodebuild` 会因找不到资源失败。真机验收构建前先在 `mobile/ios/App` 重新 `pod install`。
