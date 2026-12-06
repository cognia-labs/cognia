# Cognia 移动端原生能力审计

- Status: verifying
- Lane: deep
- Created: 2026-12-03
- Updated: 2026-12-03
- Related: [ADR-0014](../content/docs/en/adr/0014-capacitor-mobile-shell.md)、[ADR-0015](../content/docs/en/adr/0015-mobile-v2-completion.md)、[移动端 TLS 边界](../../mobile/docs/tls-trust-setup.md)
- Baseline: `9bd3e4aedc40e9be18bfb41c5a67a2a047d265cb`。下列原生入口、桥接及资产测试路径在审计开始时没有工作区差异。

## Original request

> 帮我分析一下移动端的相关的原生功能的问题，或者存在什么问题，并且对照业内的优秀实践

## Knowledge

| ID  | Statement                                                                                                                                     | State    | Basis                                                                                                                     | Depends on |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------- | ---------- |
| O1  | Capacitor 8 包装 Next 静态导出。Android 最低 API 24、目标 API 36，iOS 最低 16.0，启用 iPhone 和 iPad。                                        | Observed | 2026-12-03，两个原生工程、`mobile/package.json` 和 ADR-0014。                                                             | -          |
| O2  | 自签名 Host 的动态 SPKI pin 需要原生能力证明。当前壳缺少该实现，配对只有这条 LAN 路径时，调用会拒绝。                                         | Verified | 2026-12-03，移动壳源码、TLS 说明及 `pinned-fetch` / companion transport Jest。真实 Host 未运行。                          | O1         |
| O3  | mDNS 权限探测返回 `granted` 后，原生浏览回调里的错误被丢弃。扫描页的设置入口依赖权限探测返回 `denied`。                                       | Verified | 2026-12-03，注入 iOS 风格的错误回调后复现，正常结果对照仍可解析。真机弹窗未验证。                                         | O1         |
| O4  | 消费端只识别自定义 scheme。Android 系统分享入口收文本和 URL，iOS 项目只有 App target。                                                        | Verified | 2026-12-03，Manifest、entitlements、Xcode target、MainActivity 和 URL 解析器。用相同意图的 HTTPS / 自定义 scheme 做对照。 | O1         |
| O5  | 单选相册遇到 `limited` 会重新调用权限 API，多选直接打开 picker。Android Manifest 还声明了广泛读取媒体权限。                                   | Verified | 2026-12-03，在实际 wrapper 中注入 `limited` 复现差异。Play 上架与实际提示未验证。                                         | O1         |
| O6  | 推送有 APNs、FCM、HMS 接入、权限请求、token 变化订阅与重连补报。手机同步有前台、网络变化和恢复入口，需要手机硬件的远程步骤由打开的 App 执行。 | Observed | 2026-12-03，boot provider、原生 AppDelegate、Android push 插件、companion sync 和 remote-step server。                    | O1         |
| O7  | 定向 Jest 870 项通过。移动脚本 204 项中 2 项因图标计数断言失败。iOS 经隔离重装 Pods 后通过 Debug simulator 编译和签名核验。                   | Verified | 2026-12-03，Jest、Node test、Xcode 和 codesign 输出。                                                                     | O1         |
| O8  | Android OCR 插件声明 `jcenter()`。本机默认 Gradle 运行在配置阶段遇到 ASM POM 的 TLS 握手失败。                                                | Verified | 2026-12-03，安装的插件 8.1.1 的构建脚本和 Gradle 输出。                                                                   | O1         |
| H1  | 局域网配对失败可能出现在设备发现或 TLS 阶段。成功发现设备后，仍可能因 TLS 校验能力无法建立直连。                                              | Verified | 2026-12-03，O2 和 O3 分别用独立路径验证，支持两个条件独立存在。                                                           | O2, O3     |
| G1  | 查清移动端原生入口的缺口、用户影响和平台实践，并给出有验证边界的优先级。                                                                      | Agreed   | 用户请求，2026-12-03。                                                                                                    | -          |
| C1  | 任务范围为审计。仓库内交付证据记录，原生运行链路仅限隔离验证。                                                                                | Observed | 用户请求及现有共享工作区，2026-12-03。                                                                                    | -          |
| Q1  | 真机上的 WLAN 拒绝、三种推送渠道送达、通知点击、进程重建和账号切换分别表现如何？                                                              | Open     | 本轮没有连接 Android 或 iOS 真机，未执行真实配对和供应商送达。                                                            | O2, O3, O6 |
| O9  | 延迟退出、生物识别后切换、迟到照片和通知投影存在跨账号写入。                                                                                  | Verified | 2026-12-03，当前生产 hook、组件、切换控制器及 Dexie 合成数据探针。                                                        | O1         |
| O10 | 当前系统通知权限可能与移动通知缓存不一致。恢复相机结果也存在独立的入队和确认步骤。                                                            | Verified | 2026-12-03，合成权限状态双向变化和相机确认前故障注入。                                                                    | O1, O6     |
| O11 | Android 恢复可进入设备凭据缺失且无恢复入口的 UI。V1 配对、WebView 源校验与标准 tagged APK 配置有额外边界。                                    | Verified | 2026-12-03，AccountGate、真实存储适配、打包校验探针及版本化工作流。                                                       | O1         |

## Problem frame

以首次配对、锁屏或进程被回收后恢复、通过系统入口导入内容、应用升级后继续使用为用户旅程。以实际原生入口为起点，追到 Capacitor 回调、共享前端和 Host，按用户影响与证据给出优先级。重点回答 G1，Q1 跟随验收矩阵。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                                      |
| ------------ | ------ | -------------------------------------------------------------------------------- |
| scale        | high   | 涉及两个原生壳、共享运行时、Host 路由和三个推送供应商。                          |
| technical    | high   | 权限拒绝与空结果、配对身份、进程重建和推送冷启动在不同层处理。                   |
| coupling     | high   | 同一链接可进入账号登录、配对、聊天、审批和系统分享路径。                         |
| requirement  | medium | 用户要求风险分析与实践对照。纯内网支持和后台执行承诺取决于产品定义。             |
| verification | high   | 原生编译与模拟器只能提供部分证据。权限、渠道送达和已签名升级需要真机及对应配置。 |
| risk         | high   | 首配失败、通知丢失或误定位、用户输入丢失、发布构建不稳定会直接阻断核心旅程。     |

## Risks

| ID  | Risk (impact)                                                                  | Severity | Source                                 | Claim                                                                                                   | Refuted by                                                              |
| --- | ------------------------------------------------------------------------------ | -------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| R1  | 纯 LAN 自签名配对无法通信，用户同网仍依赖 Relay 或公网信任路由。               | high     | ADR-0014、O2                           | 当前代码在缺少原生证明时，会在出站前拒绝需要 pin 的请求。                                               | 发包测到缺少证明仍发送请求，或本壳提供经验证的原生证明。                |
| R2  | 用户拒绝本地网络后只遇到重扫，难以恢复。                                       | high     | 发现流程、O3                           | 带错误的 watch 回调无法让扫描页进入已拒绝权限的分支。                                                   | 同一路径能把拒绝传给该页面并显示系统设置入口。                          |
| R3  | Android 与 iOS 系统分享能力不对称，共享的 HTTPS 邀请没有系统关联入口。         | medium   | 原生声明、解析器、O4                   | 自定义 scheme 和 Android 文本分享可进入共用路由，目前主工程未提供 iOS 分享扩展和 Cognia 的 HTTPS 关联。 | 找到绑定域的原生配置及消费该 URL 的入口，或可正常注册的扩展 target。    |
| R4  | 低权限媒体访问被额外预检阻挡或产生不必要请求。                                 | medium   | O5                                     | `limited` 单选重调权限 API，多选无此预检。                                                              | 两条实际 wrapper 在同一权限输入上都直接运行 picker。                    |
| R5  | 推送已显示但冷启动定位或业务恢复失败，或者用户误以为锁屏后手机任务会持续执行。 | high     | O6、Push setup、模拟 E2E               | JS 测试可以确认回调消费。手机任务依赖活跃运行时，真实送达及恢复由设备验证。                             | 同一发布候选有真实的 APNs / FCM / HMS 生命周期证据和可恢复任务结果。    |
| R6  | 原生构建及资产 gate 成功条件不可重现。                                         | high     | O7、O8                                 | 本树能重现固定计数回归。本地默认 Android 配置可被第三方仓库解析阻断。                                   | 在同一基线重跑默认检查无失败，并能证明依赖从声明仓库重复解析。          |
| R7  | 绑定 SDK 37 后，Android 局域网发现及直连可能失效。                             | medium   | Android 官方 SDK 37 文档、O1           | 当前 target 36，SDK 37 权限变化需要迁移验证。                                                           | 新 target 运行系统选择器或授权路径后，发现、解析、直连均通过。          |
| R8  | 账号或 Host 切换后，旧操作可能修改新作用域或吞掉新 Host 的启动。               | high     | O9、第二轮故障注入                     | 异步操作和回调应该绑定发起时的账号、Host 和生命周期。                                                   | A 的回调删除 B 的配对、把记录或照片放进 B，或 B 的控制器未启动。        |
| R9  | 系统权限更改后状态未收敛，旧账号或被撤销设备仍可能收到推送。                   | high     | O6、O10、原生回调和 Host 扇出          | 授权、显示偏好、供应商注册和 Host 投递都要对齐有效作用域。                                              | 旧权限判断仍被使用，或失效设备仍在投递候选中。                          |
| R10 | OS 回调已消费，用户输入或认证尚未完成持久化。                                  | high     | O10、相机和 OAuth 调用边界             | 恢复重试只提交一次，无法恢复时提供可见的重试或丢弃入口。                                                | 已处理输入被重复入队、恢复回执丢失或失败被静默吞掉。                    |
| R11 | 升级或系统迁移后既有数据、配对及通知能力不可恢复。                             | high     | O11、Android Auto Backup、签名打包入口 | 发布包应保留预期存储源和渠道配置，旧数据可升级或显式恢复。                                              | 同应用 ID 更换 WebView 源仍通过校验，或恢复后只剩不可解锁的本地工作区。 |

## Verification obligations

| ID  | Risk                   | Method                                                                                   | Independence | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                        | Coverage                                                                                          | Status  |
| --- | ---------------------- | ---------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------- |
| V1  | R1, R2, R3, R4, R5     | 运行现有 Capacitor、配对和推送的定向 Jest。                                              | tool         | `pnpm test --runInBand lib/capacitor/ lib/push/push-notifications.test.ts lib/notifications/inbound-push.test.ts lib/notifications/device-channel-gate.test.ts lib/tauri/pinned-fetch.test.ts lib/tauri/transport-companion.test.ts lib/connectivity/mdns-discovery.test.ts lib/connectivity/mdns-permission.test.ts lib/connectivity/mdns-browse.test.ts components/providers/companion-boot-provider.test.tsx`，44 suites、870 tests passed。 | JS / jsdom、桥接 mock、路由和传输逻辑。                                                           | passed  |
| V2  | R2, R3, R4             | 从生产 wrapper 入口注入 mDNS permission 错误、链接协议与相册限权，并加正常路径作为对照。 | tool         | `node --import tsx` 脚本实际导入 permission、discovery、cognia-deeplink、camera 四个模块，3 组断言通过，输出 `.cache/mobile-native-audit-probes.log`。初次探针缺 Node localStorage，补内存实现后通过。                                                                                                                                                                                                                                          | 回调进入桥接后的可观察结果。附加 iOS 插件错误分支通过本地 Swift 源码核对。                        | passed  |
| V3  | R6                     | 运行 `pnpm scripts:test:mobile`。                                                        | tool         | 204 项执行，202 pass、2 fail。两处固定数量断言观测到 82 个图标、66 个可裁剪 PNG，预期 81、65。                                                                                                                                                                                                                                                                                                                                                  | Node 构建脚本、发布配置、资产契约和原生源码策略。                                                 | failed  |
| V4  | R6                     | iOS Debug simulator 编译并核对签名。                                                     | tool         | 共享工作区首次编译报旧 Pods 引用的 `ZeroConfPlugin.h`、`VoiceRecorderPlugin.h` 缺失。隔离副本 `pod install` 后，以 `ARCHS=x86_64 ONLY_ACTIVE_ARCH=YES CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=-` 编译成功，`codesign --verify --deep --strict` 成功，模拟 entitlement 为 `FAKETEAMID.com.cognia.mobile`。                                                                                                                                   | 原生目标编译及模拟器签名，携带已有 Web 资源。                                                     | passed  |
| V5  | R6                     | Android `:app:testDebugUnitTest`。                                                       | tool         | 默认构建使用 Homebrew JDK 21 / Android SDK，OCR 插件的 ASM 依赖经 JCenter 重定向后出现 `Remote host terminated the handshake`。离线重试缺同一依赖。隔离 init script 指到 Maven Central 后，Gradle 又在获取 `kotlin-util-io:2.4.10` 时遇到 TLS 握手错误。日志 `.cache/mobile-native-audit-gradle*.log`。                                                                                                                                         | 本机默认 Gradle 解析和 JVM 测试入口。                                                             | failed  |
| V6  | R1, R2, R3, R4, R5, R7 | 使用 iPhone、GMS Android、HMS Android 和配对 Host 跑下文设备矩阵。                       | real-env     | `adb devices -l` 没有设备，`xcrun devicectl` 确认没有连接的 iOS 设备。本轮没有触发真实推送发送。                                                                                                                                                                                                                                                                                                                                                | 正确与错误 SPKI、首次授权或撤销、实际系统分享、Play/TestFlight 构建、三供应商生命周期与系统回收。 | blocked |
| V7  | R8, R9, R10, R11       | 重跑已有切换、退出、配对存储、通知、相机、启动和入队测试。                               | tool         | `pnpm test --runInBand` 指定路径，10 suites、324 tests passed。另有升级审查 4 suites、281 tests passed，和发布、版本、HMS 70 项 Node tests passed。部分 Jest 路径重叠。                                                                                                                                                                                                                                                                         | 当前现有回归覆盖，命令及范围见下。                                                                | passed  |
| V8  | R8, R9, R10            | 延迟完成、外部权限变化、切换和确认前故障注入。                                           | tool         | `pnpm exec jest --config .cache/mobile-native-adversarial/jest.config.mjs --runInBand`，4 suites、8 probes passed。断言锁定现有异常，报告下文列明对照。                                                                                                                                                                                                                                                                                         | 业务层用合成数据。实际 Dexie 通过 fake-indexeddb 执行。                                           | passed  |
| V9  | R8, R9, R10, R11       | 独立复核和反例探针，核对旧路径、账号切换、Android 桥接和升级前状态。                     | tool         | Me 退出 2 Jest cases passed。另确认 Provider OAuth 两个边界、相册 URI 失败、FCM 点击回调、分享重放和切换、V1 配对读取、WebView 源校验和设备恢复 UI，具体命令见下。                                                                                                                                                                                                                                                                              | 运行原生桥接形状及应用层源码。远端发送、系统数据迁移和设备回收未执行。                            | passed  |
| V10 | R8, R9, R10, R11       | 签名 N-1 到 N 的覆盖安装、Android 系统迁移、真机 OS 回收和授权变更。                     | real-env     | Android ADB 无连接设备，`xcrun devicectl` 无连接 iOS 设备。当前无同版本设备证据。                                                                                                                                                                                                                                                                                                                                                               | 真机现场允许重现并收集原生日志的验证事项。                                                        | blocked |

## Decisions

| ID  | Date       | Decision                                                                                                       | Action   | Based on           | Reversal trigger                                              |
| --- | ---------- | -------------------------------------------------------------------------------------------------------------- | -------- | ------------------ | ------------------------------------------------------------- |
| D1  | 2026-12-03 | 首轮修复优先针对 LAN 的发现错误和信任路由。发布验收将 iOS、GMS、HMS 制作成可重复旅程。                         | diagnose | O2, O3, O6, O7, O8 | 产品明确纯内网无需支持，或当前签名候选给出相反的端到端证据。  |
| D2  | 2026-12-03 | 维持共享 Web UI / 原生适配结构。把设备和生命周期问题定位到具体桥接、配置或缺失的 OS 入口。                     | diagnose | O1, O4, O5, O6     | 真实数据表明核心流程持续受 WebView 性能和平台能力的共同限制。 |
| D3  | 2026-12-03 | 第二轮使用合成账号和故障注入，分别检验权限往返、进程重建、切换与升级。按当前证据标注可复现和待真机验证的结果。 | diagnose | O9, O10, O11       | 同版本签名设备证据显示 OS 阻止该回调或业务已有独立补偿路径。  |

## Residual risks

| ID  | Residual                                                    | From   | Why still open                                                                        | Next action                                                                       | Status |
| --- | ----------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------ |
| X1  | 真实 Host 和平台权限行为未验收。                            | V6, Q1 | 拒绝、撤销、发现成功但 TLS 不可用的时间线需要真机。                                   | 用二维码首次配对、同网无公网、错 pin、Relay 可用各跑一次，记录 transport 与错误。 | open   |
| X2  | 真实 OS 分享、媒体访问、进程回收、推送和版本升级未验收。    | V6     | 本轮使用 JS 注入、工程配置与构建。真实 APNs / FCM / HMS 送达未测。                    | 用签名候选在三种设备跑通知与权限矩阵。                                            | open   |
| X3  | 移动资产计数 gate 仍失败。                                  | V3     | 审计发现当前资产和固定断言的差异。                                                    | 根据 manifest 验证资源存在、分类与裁剪，独立保留真实容量预算断言。                | open   |
| X4  | 默认 Android 测试入口被传递依赖解析阻断。                   | V5     | OCR 插件直接声明已退出的 JCenter，当前工具链访问 Maven Central 也出现 TLS 握手错误。  | 升级或修补依赖仓库声明，保留 clean build 检查。                                   | open   |
| X5  | OS 调度和真实供应商行为，以及签名版本更新仍未跑通设备验收。 | V10    | 合成回调可证明应用层后果，不能量化 OEM 通知重投、系统备份恢复、快照或分发轨实际行为。 | 按第二轮设备矩阵执行，分开记录 Android Activity 重建、系统进程回收与强制停止。    | open   |

## Outcome

| ID  | Signal                                                     | How / when measured                                  | Result                                 | Status  |
| --- | ---------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------- | ------- |
| M1  | 产出可定位、可复核、有平台实践对照的移动原生审计。         | 审计完成时核对原生入口、测试及平台文档。             | 本记录给出复现证据、优先级与验收条件。 | met     |
| M2  | 真机上的配对、通知及系统入口达到可重复验收条件。           | 修复后用两代 iOS、GMS / HMS Android 和签名候选验证。 | 等待设备和对应发布测试环境。           | pending |
| M3  | 新增反例有源码定位、探针证据或待验证条件，并保留两轮记录。 | 当前 HEAD 逐条核对，账本检查通过。                   | 第二轮见附录。                         | met     |

## 能力清单

| 旅程                 | 当前路径                                                                              | 审计状态                                                                              |
| -------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 连 Host、局域网发现  | 二维码、mDNS、配对信任、隧道或已配对 Relay。                                          | F1、F2。                                                                              |
| 登录、外链与接续     | 自定义 scheme、冷启动 launch URL 重放、应用内导航、Feishu / RustDesk 原生 handoff。   | 自定义 scheme 已接线，F5。                                                            |
| 推送和提醒           | APNs、FCM、HMS、本地通知、系统权限与通知中心。默认本地通知采用非精确调度。            | F3、F4。                                                                              |
| 系统分享、文件和照片 | 系统发送、Android 文本接收、文件桥接、照片 picker、相机结果恢复。                     | F6、F7。                                                                              |
| 身份与凭据           | Keychain / Keystore、可配置生物识别门控、Android 敏感存储备份排除。                   | 保留现有分层，F8。                                                                    |
| 设备能力             | 扫码、OCR、语音、前台定位、触觉、网络、键盘、状态栏和导航栏有对应 bridge 或原生声明。 | 自动化主要覆盖合约。Android 16 手势返回、系统栏与 IME 的组合、iPad 分屏需要设备验证。 |
| 诊断和发布           | Android ACRA、iOS MetricKit / KSCrash、发布产物校验。                                 | F9、F10。                                                                             |

## 问题和业内实践对照

### F1　P1 · 纯内网 Host 直连限制已确认

`pinnedFetch` 在真正发出 LAN 请求前校验原生 SPKI 能力。当前发布工程使用 stock CapacitorHttp。缺少原生校验时，已配对 Relay 是有条件的替代路径。没有 Relay 所需配置时，transport 返回 `native_spki_pinning_unavailable` 并将 RPC 标记不可用。现有配置注释仍容易让人理解为每请求 pin 已实现。

对照实践是明确每条路由的信任根。若产品承诺纯内网，应在原生 HTTP 和事件连接上分别用已认证的配对身份校验证书，并覆盖错误指纹和证书轮换。若产品定位允许依赖 Relay，应在配对状态里明确显示路径和恢复动作。证据：[TLS 文档](../../mobile/docs/tls-trust-setup.md)、[原生能力拒绝](../../lib/tauri/pinned-fetch.ts#L385)、[无 Relay 分支](../../lib/tauri/transport-companion.ts#L2063)、[Capacitor HTTP](https://capacitorjs.com/docs/apis/http)。

### F2　P1 · 本地网络拒绝退化成空列表

真实 Zeroconf 没有 `requestPermissions`。预检把 `UNIMPLEMENTED` 映射为 `granted`。iOS Zeroconf 从 `didNotSearch` 返回错误，业务 watch 回调直接丢掉错误。扫描页只有 `permission === "denied"` 会打开设置入口。因此在原生层发生此类错误后，用户可能看到零结果和重扫。修复应同时改错误契约及 UI，区分系统禁止、扫描失败、真正没有发现 Host。SDK 37 迁移时验证 Android 的系统选择器或局域网授权及撤销。当前 Android target 36。

证据：[预检](../../lib/connectivity/mdns-permission.ts#L47)、[浏览错误分支](../../lib/connectivity/mdns-discovery.ts#L99)、[扫描页](../../components/mobile/connection-state-sheets/mobile-server-scan-sheet.tsx#L157)、[Apple TN3179](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy)、[Android 局域网权限](https://developer.android.com/privacy-and-security/local-network-permission)。

### F3　P1 · 推送闭环缺少设备级证据

已有显式授权、注册和重连补报，还有同条通知只纳入通知中心的抑制逻辑。当前浏览器 E2E 在注入的 Capacitor 对象发模拟回调。重要验收是已签名候选在首次授权、拒绝后重开、token 轮换、切账号或解绑、系统回收后点击时，通知归属和跳转仍正确。需要 iOS、GMS、HMS 分开记录。参照 Firebase 的注册时效管理做供应商回执关联与失效清理，并验证服务端业务记录可被重新拉取。APNs 发布脚本校验 production entitlement，因此 Debug 签名声明不能用来判定发行包配置错误。

证据：[token 补报](../../components/providers/companion-boot-provider.tsx#L283)、[点击路由](../../components/providers/companion-boot-provider.tsx#L779)、[模拟 E2E](../../tests/e2e/mobile/push-notifications.spec.ts#L16)、[发行 entitlement](../../mobile/scripts/ios-release.mjs#L477)、[Firebase 注册管理](https://firebase.google.com/docs/cloud-messaging/manage-tokens)、[Capacitor Push](https://capacitorjs.com/docs/apis/push-notifications)。

### F4　P2 · 手机后台执行是明确的能力边界

移动同步主要跟随前台、网络状态、恢复事件。扫码、相机、定位等远程步骤需要 App 处于可操作状态。iOS 的 `fetch` 和 `remote-notification` 声明本身不会提供一个持续的 WebView 执行器。在产品上应把可靠的长时工作放在 Host，手机负责展示、确认和恢复。若要求原生后台重试，Android 用 WorkManager，iOS 用 BGTaskScheduler 做系统调度的有限刷新，并记录任务可恢复状态。现有本地通知默认使用非精确调度，保持普通提醒和需要准时的用户闹钟之间的边界。

证据：[移动同步](../../lib/sync/companion-sync.ts#L1497)、[远程步骤](../../lib/companion/remote-step-server.ts#L9)、[iOS 背景声明](../../mobile/ios/App/App/Info.plist#L78)、[本地提醒默认值](../../lib/capacitor/local-notifications.ts#L156)、[Apple 后台调度](https://developer.apple.com/documentation/backgroundtasks/choosing-background-strategies-for-your-app)、[Android WorkManager](https://developer.android.com/develop/background-work/background-tasks/persistent)。

### F5　P2 · Cognia 缺少验证域名的 HTTPS App Link

iOS 已有 AppDelegate 的继续活动桥接，现有 entitlements 没有 Associated Domains。Android 只接收两个自定义 scheme。共享解析器会拒绝 `https:`。公开邀请、会话和审批链接适合由自有 HTTPS 域承载，验证 iOS Universal Links 与 Android App Links，并提供浏览器落点。OAuth 迁移要保留外部浏览器、已有的 PKCE/state 校验以及供应商需要的回调兼容。

证据：[Android Manifest](../../mobile/android/app/src/main/AndroidManifest.xml#L36)、[iOS entitlements](../../mobile/ios/App/App/App.entitlements#L4)、[路由解析](../../lib/navigation/cognia-deeplink.ts#L94)、[Apple Associated Domains](https://developer.apple.com/documentation/xcode/supporting-associated-domains)、[Android App Links](https://developer.android.com/training/app-links)、[RFC 8252](https://www.rfc-editor.org/rfc/rfc8252)。

修复状态（2026-12-04）：Android 已实现，见 `321f38ce93`、cognia-services `8dccf4d` 和版本锁 `ac8ba88bec`，按[方案](../plans/2026-12-03-mobile-share-links-snapshot-protection.md) WP2。`share.cognia.cn` 的 `/pair` 和 `/share/view` 由唯一一个 `autoVerify` 过滤器逐条认领，解析器只认领本构建默认分享服务上的这两条路径。`/.well-known/assetlinks.json` 由分享 Worker 按密钥 `SHARE_ANDROID_CERT_SHA256` 提供，发布在构建前检查线上声明。会话和审批链接不纳入，因为它们只对自己的 Host 有意义。OAuth 回调不变。未完成：Worker 部署与密钥设置，iOS Universal Links（等 Team ID），真机 `pm get-app-links` 验证（含 HMS 机型）。

### F6　P2 · 系统分享接收覆盖文本，缺 iOS 扩展和文件入口

Android 的 `ACTION_SEND` 会在冷启动和热启动重写为内部路由，但只接收 `text/plain`。iOS 项目只有 App target，安装应用后无法在系统分享面板选择 Cognia 的原生 Share Extension。已有应用内转发和 PWA 分享入口各有独立路径。遵循苹果 Share Extension、Android `ACTION_SEND` / `ACTION_SEND_MULTIPLE` 的系统接口，按实际支持的 MIME 类型接收用户选定内容。文件路线需要用系统授予的 URI 访问权完成受控复制，按用户确认导入。

证据：[Android 接收声明](../../mobile/android/app/src/main/AndroidManifest.xml#L52)、[MainActivity](../../mobile/android/app/src/main/java/com/cognia/mobile/MainActivity.java#L13)、[iOS target](../../mobile/ios/App/App.xcodeproj/project.pbxproj#L114)、[Apple Share Extension](https://developer.apple.com/library/archive/documentation/General/Conceptual/ExtensibilityPG/Share.html)、[Android 接收分享](https://developer.android.com/training/sharing/receive)。

修复状态（2026-12-04）：Android 已实现，见 `492dd40c8e`，按[方案](../plans/2026-12-03-mobile-share-links-snapshot-protection.md) WP1。`ACTION_SEND` / `ACTION_SEND_MULTIPLE` 接收文本、图片、视频和文件，原生侧在发送方授权仍有效时把内容复制进应用缓存。上限跟随输入框，最多 6 个、每个 10 MiB，超出的列为跳过并注明原因。分享页把内容写进所选对话的草稿之后才释放副本，App 在选择对话前被关掉，下次启动会重新打开分享页。未完成：iOS Share Extension（等 Team ID），`content://` 读取层和插桩测试未在真机运行。

### F7　P2 · 相册授权策略与当前 picker 路径有可核查差异

Android 聊天相册走 `pickMultiplePhotos`，已经直接使用系统 picker。单选 wrapper 的 `photos` 分支遇到 `limited` 会重新请求，探针确认额外调用。本轮巡检的聊天入口使用多选，单选问题属于 wrapper 的边界。Android Manifest 声明 `READ_MEDIA_IMAGES` 和 `READ_MEDIA_VIDEO`。应用若只做用户选图，应优先系统 picker。移除广泛权限前须逐项核对保存至相册、备份或其他批量访问的真实依赖和合并后清单。相机返回恢复已有 root initializer 和目标账号/会话范围保护，设备验收应强制回收进程后检查结果仅投递一次。

证据：[单选](../../lib/capacitor/camera.ts#L181)、[多选](../../lib/capacitor/camera.ts#L288)、[恢复逻辑](../../lib/capacitor/camera-recovery.ts#L68)、[Android 权限清单](../../mobile/android/app/src/main/AndroidManifest.xml#L119)、[Android Photo Picker](https://developer.android.com/training/data-storage/shared/photo-picker)、[Apple Photos Picker](https://developer.apple.com/documentation/PhotoKit/selecting-photos-and-videos-in-ios)、[Capacitor Camera](https://capacitorjs.com/docs/apis/camera)。

### F8　P2 · 生物识别交互与密钥级保护应按操作定义

当前 OS 安全存储和敏感操作弹窗是独立层。已有区分未录入、锁定、插件异常的分支，Android 显式排除与本机 Keystore 绑定的密文。通用 guard 默认允许未录入时继续，属于策略选择。若产品把某条操作承诺为强验证，例如对长期关键密钥的取用，可用 Keychain access control 或 Android Keystore auth-bound key 绑定本次授权，对可恢复凭据另行设计恢复策略。此处未观察到凭据泄露。

证据：[Guard 策略](../../hooks/use-biometric-guard.ts#L29)、[凭据桥](../../lib/credentials/keyring-store.ts#L72)、[Android 备份排除](../../mobile/android/app/src/main/res/xml/data_extraction_rules.xml#L2)、[Apple Keychain 用户在场](https://developer.apple.com/documentation/localauthentication/accessing-keychain-items-with-face-id-or-touch-id)。

### F9　P1 · 确认存在打包 gate 回归和 Android 构建依赖风险

资产测试继续写死旧计数，两处失败都与新增一个 WebP 图标相符。现有集合通过清单生成，适合以实际清单验证每个选用资源和裁剪产物，另用独立断言校验容量预算。Android OCR 的固定版本传递引入仍声明 `jcenter()` 的构建脚本，默认构建实测卡在经其重定向的依赖解析。隔离重试证实当前工具链直连 Maven Central 仍可能遇到 TLS 握手错误。建议固定可维护的依赖来源，给构建另设干净缓存门禁。

证据：[资产清点测试](../../mobile/scripts/mobile-assets.test.mjs#L167)、[移动依赖](../../mobile/package.json)、[Gradle 的 JCenter 说明](https://blog.gradle.org/portal-jcenter-impact)。

### F10　P1 · 原生发布验收须和 JS 模拟、编译分开

Android PR 有 native build，iOS native build 是定时或手动运行。浏览器 Playwright 的 Pixel 和 iPhone profile 可验证共享 UI，无法验证 OS 和真实供应商。现有本地诊断和签名产物检查值得保留。建议用少量关键旅程构成 release gate，记录同版本 APK/IPA、设备、应用前后台与推送提供方。Android 16 强制 edge-to-edge，手势返回和输入法组合要用真机验收。

证据：[原生 CI](../../.github/workflows/test.yml#L653)、[浏览器移动 profiles](../../playwright.config.ts#L184)、[Android 核心质量指南](https://developer.android.com/docs/quality-guidelines/core-app-quality)、[Android 16 行为变化](https://developer.android.com/about/versions/16/behavior-changes-16)。

## 设备验收矩阵

| 环境                                        | 最小场景                                                                                    | 通过条件                                                                        |
| ------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| iPhone、Android GMS、Android HMS，真实 Host | 同网首次配对、无公网、正常与错误指纹、Relay 可用和不可用、Wi-Fi 切蜂窝。                    | 状态和路由可解释，错指纹被拒绝，合法路径可恢复。                                |
| iPhone 真机、目标 SDK 37 测试构建           | 授权、拒绝、系统设置撤销后回到扫描页。                                                      | 拒绝、找不到 Host、TLS 错误各有正确提示和恢复入口。                             |
| APNs、FCM、HMS                              | 前台、后台、进程回收后点通知、token 刷新、退出和重新绑定。                                  | 消息可重新查询，点击定位同一用户和目标会话或审批，真实回执与 token 状态可对照。 |
| 两平台和 iPad                               | 手机照片授权受限、拒绝、系统照片选择、拍照后回收原进程、系统分享冷/热启动、键盘和手势返回。 | 授权最小化，结果可恢复且只消费一次，布局及返回路径一致。                        |
| 签名发布候选                                | 由前一版本升级、重启后确认凭据和草稿，检查最终 Manifest / entitlements。                    | 配对和本地数据有明确的升级结果，权限和渠道与候选配置匹配。                      |

## 第二轮对抗性审计 · 2026-12-03

基线 `a2ee28e43dd3384de7b0503f831f1c222e3ddbf7`。本轮查看权限撤销、系统回收进程、切换账号或 Host、覆盖安装和系统迁移。探针用合成账号、图片、回调与测试数据，覆盖当前实现的反例。系统级时序仍列在设备验收矩阵。仓内复核完成，按用户选择结束于本轮。

### 切账号与切 Host

**F11 · P1 · 迟到的 Me 退出操作删除新账号配对。已复现。** 用账号 A 发起退出并挂起生物识别，卸载 A 界面并切到 B，之后令认证成功。实际退出 hook 和存储适配器删除了 B 的配对记录与凭据、跳到 `/pair`，A 的记录仍在。同账号退出对照则只删 A。退出需捕获准确的账号与 Host，授权返回后复核身份及版本，并使清理与导航使用同一作用域。 [Me 退出](../../hooks/companion/use-companion-sign-out.ts#L51) · [活动存储](../../lib/tauri/companion-storage.ts#L127)

**F12 · P1 · Provider OAuth 完成时绑定了当前账号，丢失发起账号。已复现。** 合成授权从 A 发起，验证和换码等待期间切到 B，真实设置写入方法的探针记录 A 写入 0 次、B 收到测试凭据。另一次让设置保存失败，OAuth 待处理状态已清除，旧凭据仍在，错误没有进入该按钮的错误状态。待处理授权应绑定发起账号，保存成功后再确认消费。 [OAuth 回调](../../components/settings/provider/oauth-login-button.tsx#L103) · [设置作用域](../../lib/db/settings.ts#L670)

**F13 · P1 · Twin 原生拍照的普通返回可在切换后写入新账号队列。已复现。** 在 A 的 Twin 面板打开相机，卸载面板、切到 B 后返回测试图片。真实面板和队列把包含 A 的 Twin ID 的图片操作写入 B 的 Dexie 队列，A 队列为空。现有相机恢复订阅已有 `isCurrent` 检查，普通返回路径依赖默认允许的回调。把相同的作用域保护用在两条返回路径。 [Twin 入队及回调](../../components/mobile/discover/twin-sources-panel.tsx#L180) · [队列作用域](../../lib/db/mobile-outbound-queue.ts#L331)

**F14 · P1 · 已进入处理的旧通知可以在账号切换后落入新账号。已复现。** 在 A 的通知投影处挂起，再切到 B，放行后真实 `notify` 和 Dexie 将合成的脱敏记录写入 B，A 查不到该条。原生推送 Observer 另有来源归属问题，现有点击路径直接按 payload 的会话及路由导航，没有验证它所属的绑定。探针证明错库记录，旧推送的真实到达和点击归属还需设备测试。 [投影后持久化](../../lib/notifications/notify.ts#L308) · [动态数据库](../../lib/db/notifications.ts#L27) · [点击入口](../../components/providers/companion-boot-provider.tsx#L779)

**F15 · P1 · 手机退出和 Host 端撤销没有贯穿推送投递。源码确认。** Me 退出清除本地配对，切换停止旧监听。Host 有 `revoke_push_token` RPC，手机生产退出路径没有调用。另一条独立路径中，传统配对撤销或暂停会关闭通信租约，非人员分区事件的通知扇出仍可从留存 token 中选中这台已离线设备。人员分区扇出已做有效绑定过滤。修复需在发送侧按当前有效绑定过滤，并退出或重新登记时解除旧绑定，结合供应商回执清理已卸载或失效的安装。 [撤销 RPC](../../crates/cognia-companion-rpc/src/rpc/data_sync.rs#L361) · [撤销设备租约](../../crates/cognia-companion/src/device_lifecycle.rs#L228) · [桌面事件扇出](../../src-tauri/src/companion_api/commands.rs#L774) · [人员分区对照](../../crates/cognia-companion/src/person_partition.rs#L203) · [Apple APNs 设备注册](https://developer.apple.com/documentation/usernotifications/registering-your-app-with-apns)

**F16 · P1 · 旧 Host 重启挂起时，新控制器会借用旧 Promise。已复现。** A 已进入 start 后，卸载 A、注册 B 并请求启动。B 拿到 A 的 Promise，A 结束后 B 的 start 调用仍是 0。下一次显式重启才启动 B。按控制器实例或换代隔离 pending work，并确保新实例获得一次自己的启动。 [控制器和重启共享状态](../../lib/companion/mobile-host-binding-lifecycle.ts#L7)

### 撤销权限与进程重建

**F17 · P2 · 通知权限判断缓存不会跟随系统设置往返刷新。已复现。** 注入系统端权限从允许变拒绝，第二条通知仍走 native schedule；反向改成允许，下一条仍被挡住。手动刷新或应用内授权事件可以恢复。实际系统撤销时 OS 仍管理展示，本地反例证明的是 App 的过期判定和调度行为。恢复前台时主动复核权限和相关通知渠道。 [权限缓存](../../lib/notifications/runtime.ts#L58) · [权限 UI](../../hooks/notifications/use-notification-permission.ts#L34) · [Android 通知权限](https://developer.android.com/develop/ui/compose/notifications/notification-permission)

**F18 · P1 · 恢复照片的确认和数据写入分处不同存储。Twin 重放已复现，聊天丢失窗口由源码确认。** Twin 恢复回调已提交队列时模拟中断，恢复回执还在。重新挂载后，同张测试图片得到两条队列记录和两个不同的幂等键。聊天恢复有另一种顺序，内存接受附件后回执即删，草稿经异步和防抖保存。在确认和草稿持久化之间回收可丢失恢复输入。用稳定回执 ID 绑定持久化和确认，设备验收覆盖提交前后各一个中断点。 [回执确认](../../lib/capacitor/camera-recovery.ts#L169) · [队列幂等键](../../lib/db/mobile-outbound-queue.ts#L430) · [聊天确认返回](../../components/chat/composer/hooks/use-composer-camera-recovery.ts#L40) · [异步草稿](../../components/chat/composer/hooks/use-composer-draft-lifecycle.ts#L471) · [Capacitor App 恢复事件](https://capacitorjs.com/docs/apis/app)

**F19 · P2 · 恢复相册的一张 URI 失效会阻塞整批并静默重试。已复现。** 给恢复多选结果一张 HTTP 200 和一张 HTTP 404，真实附件读取和恢复处理得到零张已暂存、回执仍在且没有反馈。重新挂载再次读取两张，同为 200 的对照正常暂存并清除回执。按单项反馈不可读资源并保留可读项，或让用户明确重选。 [相册附件读取](../../components/mobile/chat/composer-attachment.ts#L78) · [恢复吞错](../../lib/capacitor/camera-recovery.ts#L173)

**F20 · P2 · 云登录被回收后，冷启动拿到回调却无法恢复尝试。路由探针和源码确认。** 有效形状的 Logto / OIDC 回调能被解析，冷启动 router 无动作。等待者、PKCE verifier 和 state 在原调用栈或 driver 实例。当前 Feishu pickup 也依赖运行中的尝试。要么用受保护的短期凭据保存并一次性匹配尝试，要么在收到孤立回调时引导重新登录。探针同时验证正常分享冷路由可运行。 [PKCE 生命周期](../../packages/plugin-contract/src/lib/plugin/auth/auth-pkce-flow.ts#L65) · [移动等待者](../../lib/logto/capacitor-drivers.ts#L103) · [冷启动路由](../../lib/capacitor/deeplink-router.ts#L60) · [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252)

**F21 · P2 · Android FCM 点击恢复可跳页却不补通知中心。已复现桥接形状。** 使用当前 Android 原生插件 `handleOnNewIntent` 的仅 ID 与 data 形状，实际 JS 桥及入站处理完成导航回调，通知中心写入 0。重复同一合成回调，Observer 被调用两次。带顶层 title 的对照会入通知中心。应保留稳定的原生及业务事件 ID，恢复缺 title 的有效通知并对同一次点击去重。此结果不代表 Android 会重复分发真实点击。 [点击桥接](../../lib/push/push-notifications.ts#L414) · [通知标题与观察者](../../lib/notifications/inbound-push.ts#L25)

**F22 · P2 · Android Activity 重建可能重新打开已处理的一次系统分享。已复现 Web 回放，待真机。** `MainActivity.onCreate` 会处理或保留原始 launch intent，Capacitor 桥按启动 intent 重放，Web 去重 Set 只活在本次启动。探针把同一原始启动输入交给两次新 JS 生命周期，观测到两次导航。一次启动中的 live + launch 对照只导航一次。分享业务没有持久化交付 ID，重新确认会建立另一条队列记录。用同一 Android task 的原始 intent 做 Activity 重建实验，避免把用户主动第二次分享误判为重复。 [原生分享入口](../../mobile/android/app/src/main/java/com/cognia/mobile/MainActivity.java#L13) · [启动去重](../../components/providers/companion-boot-provider.tsx#L811) · [分享确认](../../app/share-target/page.tsx#L132)

**F23 · P2 · 退到后台时，敏感页面缺少原生任务切换预览保护。源码边界，待真机。** iOS 后台回调没有遮挡视图，Android 主 Activity 未配置 Recents 屏蔽。恢复密钥等在 WebView 里有明文显示入口。因此应在两端设备检查敏感页面进入任务切换器时的系统快照，并按敏感页面使用平台能力，避免影响普通页面截图。 [iOS 后台回调](../../mobile/ios/App/App/AppDelegate.swift#L22) · [Android Activity](../../mobile/android/app/src/main/java/com/cognia/mobile/MainActivity.java#L10) · [明文恢复密钥 UI](../../components/account/account-gate.tsx#L199) · [Apple 任务快照](https://developer.apple.com/library/archive/qa/qa1838/_index.html) · [Android Recents API](<https://developer.android.com/reference/android/app/Activity.html#setRecentsScreenshotEnabled(boolean)>)

修复状态（2026-12-04）：已实现，见 `b42c6e2e9a`，按[方案](../plans/2026-12-03-mobile-share-links-snapshot-protection.md) WP3。`useSensitiveScreen()` 以引用计数标记展示秘密的页面，Android 设置 `FLAG_SECURE`，iOS 在失去活跃时盖一层遮罩，回到前台按当前计数重新同步。设置 → 安全说明各平台效果，浏览器和桌面标注不生效。页面上的复制与导出保留。未完成：两端真机检查任务切换器快照和截图。

### 升级、换机恢复与签名候选

**F24 · P1 · Android 系统恢复不对称时，设备工作区无法进入已有恢复界面。已复现 UI。** 备份规则排除设备绑定的 `cap_sec.xml`。在账户登记和 Vault 已恢复、设备凭据缺失的合成状态，实际 `AccountGate` 只提供打开工作区并再次调用相同解锁，通用恢复入口不可达。密码型账号对照可以进入恢复入口。按系统恢复数据的实际状态提供恢复、导入备份或明确的重建分支。 [Android 备份规则](../../mobile/android/app/src/main/res/xml/data_extraction_rules.xml#L2) · [凭据缺失分支](../../stores/account/account-store.ts#L1141) · [锁定 UI](../../components/account/account-gate.tsx#L387) · [Android Auto Backup](https://developer.android.com/identity/data/autobackup)

**F25 · P2 · V1 配对记录在首次读取被先删，直接升级需要重新配对。已复现存储。** V1 旧清单和活动指针确实由历史实现写入。当前读取先删除两项，再查 V2，只有 V1 的夹具得到空目录，旧 JWT 留存但不可用于 DPoP。历史提交明确切换到 DPoP，哪些 V1 构建曾分发仍待确认。迁移可保留公开 Host 记录并提示重新授权，避免误用旧凭据。若明确停止支持，发布说明和入口应给出恢复路径。 [读取与删除顺序](../../lib/companion/credential-book/stores.ts#L297) · [验证后清理约定](../content/docs/en/adr/0097-cross-device-settings-contract-and-companion-reach.md#L316)

**F26 · P1 · 离线发布校验允许改变 WebView 存储源。已复现打包校验。** 同一应用 ID 下，变更 `server.hostname`、`androidScheme` 或 `iosScheme` 的测试配置仍能通过 Android/iOS 共用校验。两端原生桥会根据这些值确定 WebView 源，旧 IndexedDB 和 localStorage 不会自动出现在新源。当前配置保持既有值，本项是发布门禁缺口。用已发行包的值约束候选配置，有意更改时带迁移验证。 [共用校验](../../mobile/scripts/android-artifact.mjs#L128) · [iOS 打包调用](../../mobile/scripts/ios-release.mjs#L491) · [项目的存储源说明](../../mobile/README.md#L99)

**F27 · P1 · 标准 Android tagged APK 工作流缺 FCM/HMS 客户端配置。源码确认。** 干净 checkout 的 workflow 配置签名后直接构建，仓库未跟踪两份配置，构建准备未注入。Gradle 缺 `agconnect-services.json` 会构建禁用 HMS 的变体，FCM 补丁在没有 Firebase app 时拒绝 `register`。如果标准包承诺推送，应按分发轨配置并验证最终 APK 的能力。允许无推送的轨可在制品信息里明确标记。没有对已发布 APK 或真实供应商作验证。 [tag release](../../.github/workflows/release.yml#L79) · [HMS Gradle 配置](../../mobile/android/app/build.gradle#L3) · [FCM 拒绝分支](../../patches/@capacitor__push-notifications@8.1.3.patch#L17)

**F28 · P2 · Android 提醒元数据恢复后可能显示开启，系统闹钟仍未注册。源码边界，待真机。** 通知插件在载入时尝试重建保存的提醒，系统通知权限被拒会使安排失败。UI 根据 native pending 记录还原开关，pending 来自保存的元数据。稍后授权的应用事件会刷新权限缓存和 Push 注册，代码上没有重建此前失败的闹钟。验收应分别检查应用开关、系统调度和实际触发。 [Android 备份规则](../../mobile/android/app/src/main/res/xml/data_extraction_rules.xml#L2) · [备份提醒 UI](../../components/mobile/backup/mobile-backup-section.tsx#L148) · [授权后处理](../../components/providers/companion-boot-provider.tsx#L715)

### 追加核对的共享入口

**F29 · P1 · 系统分享的新会话在旧 Host 创建，发送进入新 Host 队列。已复现。** 暂停实际 `onSendToNew` 的会话创建结果，切换 Host 后再返回。合成探针记录 Host A 创建会话，Host B 的队列取得该会话 ID 与分享内容。创建、入队或存草稿、跳转应该共享同一可失效的作用域。探针观测到错误排队，没有提交远端发送。 [分享确认](../../app/share-target/page.tsx#L151) · [固定作用域入队](../../lib/db/mobile-outbound-queue.ts#L364)

**F30 · P1 · 移动备份在生物识别后读取新账号数据库。已复现 UI 后果。** 从 A 的移动备份页输入测试口令并点击导出，延迟授权，卸载旧页面并切到 B。实际组件继续执行导出，在构建包的调用处观测到活动数据库已是 B，同时加密仍收到 A 页面输入的口令。探针拦截了打包、加密和文件保存，未读取或输出真实账号数据。生产构建函数此时从活动库取数据。现有 `useFullBackup` 已提供捕获数据库、异步后核对的对照实现。 [移动备份入口](../../app/me/backup/page.tsx#L12) · [授权后导出](../../components/mobile/backup/mobile-backup-section.tsx#L108) · [备份取库](../../lib/data/build-package.ts#L76) · [作用域保护对照](../../hooks/data/use-full-backup.ts#L47)

### 第二轮复核结果

| 验证               | 结果与范围                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 既有 Jest 定向套件 | 10 套、324 项通过，覆盖 camera recovery、deep links、通知 runtime 和 bridge、Host binding、credential book、AccountGate、退出及手机出站队列。命令与输出在 `.cache/mobile-native-adversarial/focused.log`。独立升级复核 4 套、281 项通过，其中有重叠路径。发布、版本和 HMS 策略 Node suites 另有 70 项通过，输出在 `.cache/mobile-native-adversarial/release.log`。 |
| 主控故障注入       | `pnpm exec jest --config .cache/mobile-native-adversarial/jest.config.mjs --runInBand` 运行四套、八项，包含两种权限变化、延迟通知错库、恢复照片后重复入队、无等待者的冷启动登录回调、Host 启动丢失、普通 Twin 相机结果进入错队列、移动备份延迟授权后读取错账号。                                                                                                   |
| Me 退出独立验证    | `pnpm test --config .cache/mobile-native-adversarial-agent-accounts/jest.config.mjs --runInBand --runTestsByPath .cache/mobile-native-adversarial-agent-accounts/sign-out.probe.test.tsx`。两个案例，同账号对照和延迟完成后误删新配对。                                                                                                                            |
| 另外的独立探针     | `node .cache/mobile-native-adversarial-agent-recreation/provider-oauth-scope.cjs` 验证错账号保存和保存失败后的回执清除。`node .cache/mobile-native-adversarial-agent-recreation/share-intent-lifecycle.cjs` 验证同次分享在两个新启动回放、切换后队列归属。合成 Camera 混合 URI 与 FCM 点击形状另行跑过实际 wrapper。                                               |
| 升级夹具           | `node --import tsx .cache/mobile-native-adversarial-agent-upgrade/storage-upgrade-probe.mjs` 检查 V1 数据与存储源校验。 `node .cache/mobile-native-adversarial-agent-upgrade/recovery-gate-probe.mjs` 检查设备工作区恢复入口。                                                                                                                                     |

### 第二轮设备验收矩阵

| 旅程                     | 操作                                                                                                                                                    | 观测目标                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 权限往返                 | 保持 App 进程，进入系统设置撤销通知、相机、麦克风和局域网权限，再恢复权限并回到 App。Android 加测关闭单一通知渠道。                                     | 状态和恢复入口跟随变化，原生可用性及真实通知计划重新核对。                                      |
| 系统回收                 | Android 保持相机或 picker Activity 在前台，回收 Cognia 进程再返回。分别在接收结果前、持久化提交后和确认后中断。iOS 在外部登录及 app switcher 分别验收。 | 恢复输入只消费一次，路径不可用时可重试，登录孤立回调有反馈，敏感快照符合策略。                  |
| A 到 B、Host 1 到 Host 2 | 旧退出、通知、Provider OAuth 和相机操作挂起，切换后才完成。Host 暂停或撤销前后，使用测试账号验证 APNs、FCM 和 HMS 的后续事件。                          | 无错账号写入或删除，新 Host 一次启动，旧绑定和失效设备不再收到新业务推送。                      |
| 签名 N-1 到 N            | 保留原 App 和数据覆盖安装，另用两台设备分别模拟系统备份恢复与设备迁移。携带账号、配对、草稿、已计划提醒。                                               | 核对 WebView 源、凭据和数据可打开性。旧认证需要重配时路径清晰。核验实际制品渠道配置和提醒投递。 |
