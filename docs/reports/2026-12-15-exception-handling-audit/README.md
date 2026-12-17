# Cognia 全项目异常处理深度审计报告（2026-12-15）

> **性质**：只读全量源码级审计（Tier-1 全量 AST/语法树静态扫描 + Tier-2 逐模块人工源码核验与误报剔除），**未修改任何业务代码**。
> **覆盖范围**：全仓库 **15,799 个**业务源码文件 + **470 组**双语 i18n 拆分文件（`en` / `zh-CN`，共 **9,530** 个错误相关词条），覆盖全部 **540+ 个逻辑模块**，**零省略、零简化**。

---

## 一、扫描范围与覆盖完整性证明

| 域 / 工作区                                                              |                    逻辑模块数 |         已核验模块数 | 源码文件数（排除测试/Story/生成/Vendored） | 详细分册                                                                                     |
| ------------------------------------------------------------------------ | ----------------------------: | -------------------: | -----------------------------------------: | -------------------------------------------------------------------------------------------- |
| Core Error / Diagnostics / Recovery + `app/` 路由                        |    76（含 133 个 `page.tsx`） |   **76 / 76 (100%)** |                                        229 | [`01-core-architecture-and-app-routes.md`](./01-core-architecture-and-app-routes.md)         |
| 前端业务模块（`lib/*` ∪ `components/*` ∪ `hooks/*` ∪ `stores/*` + root） |                           254 | **254 / 254 (100%)** |                                     11,144 | [`02-frontend-modules-all-254.md`](./02-frontend-modules-all-254.md)                         |
| 共享工作区包（`packages/*`）                                             |                            58 |   **58 / 58 (100%)** |                                      1,793 | [`03-packages-all-58.md`](./03-packages-all-58.md)                                           |
| Rust 工作区 Crates（`crates/*`）                                         |    78（72 Rust + 6 模板资源） |   **78 / 78 (100%)** |                                      1,264 | [`04-rust-crates-and-tauri-all-113.md`](./04-rust-crates-and-tauri-all-113.md)               |
| Tauri 桌面外壳（`src-tauri/src/*`）                                      |   35（34 子目录 + 35 根文件） |   **35 / 35 (100%)** |                                        142 | [`04-rust-crates-and-tauri-all-113.md`](./04-rust-crates-and-tauri-all-113.md)               |
| Node Sidecar（`sidecar/src/*` + 启动器 + 5 子包）                        | 18（12 层 + 启动器 + 5 子包） |   **18 / 18 (100%)** |                                        485 | [`05-sidecar-cli-services-mobile-sdk-docs.md`](./05-sidecar-cli-services-mobile-sdk-docs.md) |
| CLI & TUI（`cli/src/*` + root）                                          |    26（24 子目录 + 2 根文件） |   **26 / 26 (100%)** |                                        687 | [`05-sidecar-cli-services-mobile-sdk-docs.md`](./05-sidecar-cli-services-mobile-sdk-docs.md) |
| 服务（`services/*`）                                                     |                             2 |     **2 / 2 (100%)** |                                         42 | [`05-sidecar-cli-services-mobile-sdk-docs.md`](./05-sidecar-cli-services-mobile-sdk-docs.md) |
| 移动端原生（`mobile/ios`, `mobile/android`, `mobile/scripts`）           |                             3 |     **3 / 3 (100%)** |            45（7 Swift + 25 Java + 13 JS） | [`05-sidecar-cli-services-mobile-sdk-docs.md`](./05-sidecar-cli-services-mobile-sdk-docs.md) |
| 插件 SDK（`plugin-sdk/python`, `plugin-sdk/wit`）                        |                             2 |     **2 / 2 (100%)** |                                         52 | [`05-sidecar-cli-services-mobile-sdk-docs.md`](./05-sidecar-cli-services-mobile-sdk-docs.md) |
| 文档站应用（`docs/{app,components,lib}`）                                |                             3 |     **3 / 3 (100%)** |                                         45 | [`05-sidecar-cli-services-mobile-sdk-docs.md`](./05-sidecar-cli-services-mobile-sdk-docs.md) |
| 国际化双语词典（`i18n/messages/{en,zh-CN}/**`）                          |                   470 对 JSON | **470 / 470 (100%)** |                             9,530 错误词条 | [`06-i18n-and-contract-parity.md`](./06-i18n-and-contract-parity.md)                         |

> **说明**：`components/ui/`、`components/ai-elements/`（vendored）、`plugins/`（冻结上游镜像 `cognia-plugins`）、`sidecar/cognia-mcp.mjs` 与 `sidecar/a2ui-mcp.mjs`（编译产物）、以及全部 `*.test.*` / `*.spec.*` / `*.stories.*` / Rust `#[cfg(test)]` 均已在统计与源码核验中严格剥离，确保零测试代码误报。

---

## 二、总体结论：全项目存在“设计极佳的孤岛 + 大面积绕行断层”

Cognia 已经设计了一套业内顶尖的规范化异常基础设施：

- **前端诊断体系**：`@cognia/diagnostics`（142 个结构化 `DiagnosticCode`，全量具备中英文 `label` + `hint` 与按优先级排序的 `DiagnosticAction`）、`lib/diagnostics/`（`toDiagnostic`、`surface-router`、`actions`、`notification-commands`）、`components/error/`（`DiagnosticCard`、`DiagnosticActions`、`DiagnosticNotifier`、`ErrorPage`、`DbUpgradeBlockedDialog`、`SettingsLoadFailedBanner`）。
- **启动/崩溃恢复体系**：`lib/recovery/`、`components/recovery/`（ADR-0260 安全模式、`SafeBootBanner`、`SecretStoreLockedNotice`）、`src-tauri/src/main.rs`（panic hook + 进程外崩溃监控）、`src-tauri/src/shutdown.rs`、`cli/src/tui/AppErrorBoundary.tsx`、`cli/src/cli/errors.ts`（`CliFailure` 的 `Error / Cause / Fix / Inspect` 契约）。
- **Rust 统一线缆错误**：`crates/cognia-problem`（ADR-0175 RFC 9457 `Problem`）、`crates/cognia-core/src/command_error.rs`（`CommandError`）。
- **安全 fail-closed 纪律**：核心安全模块（`packages/redact`、`content-safety`、`network-guard`、`security-findings`、`hooks-kernel`、`lib/security`、`lib/policy`、`lib/keyring`、`lib/host-secrets`、`sidecar/src/policy`）经源码逐一核验**全部 fail-closed**。

但全量扫描揭示了 **六大系统性断层**，横跨**实现、表达、后续引导**三个维度：

### 1. 架构断层：统一诊断管线几乎未被采用，且内部存在 4 处真实逻辑 Bug

- **采用率极低**：全仓 14,348 个 JS/TS 文件中，`<DiagnosticCard>` **仅在 1 处挂载**（`components/chat/chat-view.tsx:1194`），`dispatchDiagnostic` 仅 17 次，`toDiagnostic` 仅 36 次；而绕过诊断管线的裸 `toast.error` 高达 **1,771 次**（其中 **1,749 次无任何后续操作按钮，按钮覆盖率仅 1.24%**）。
- **核心管线内部 4 处已证实 Bug**：
  1. **`components/error/diagnostic-card.tsx:123` 隐藏倒计时重试按钮**：`DiagnosticCard` 用 `handlers[action.kind]` 判断 `hasActionRow`，漏掉了 `DiagnosticActions` 的 `wait-and-retry -> retry` 回退映射；当限流错误携带 `retryAfterMs` 且无技术详情时，整个按钮行被隐藏。
  2. **`components/chat/chat-view.tsx:1194-1231` 静默丢弃 16/22 种引导动作**：即便在唯一挂载 `DiagnosticCard` 的聊天页，也只注册了 6 个 handler；注册表明确规定的 `switch-to-builtin`（13 个错误码）、`retry-fallback-provider`（6 个）、`reconnect-external-agent`（5 个）、`copy-report` / `report-issue`（3 个，含 `unknown`）、`export-crash-log`（3 个）、`shorten-input`（2 个）、`locate-binary`、`reauth` 等全部因无 handler 被静默移除。
  3. **`lib/diagnostics/adapters/from-command-error.ts` 漏映全部 14 个标准 `cognia_problem::Problem` 错误码**：`rate_limited`、`payload_too_large`、`upgrade_required`、`server_draining`、`operation_interrupted`、`invalid_arguments`、`conflict` 等全部退化为 `"unknown"`；且原始 `Problem` 使用 `detail` 而非 `message`，若非 `hostRefusal` 编码还会跳过 `toDiagnostic` 的结构化分支落入文本正则。
  4. **`lib/diagnostics/notification-mapping.ts:96` + `components/error/diagnostic-notifier.tsx:58`**：通知映射直接把未翻译的原始技术文本 `diag.message` 写入 `NotificationRecord.body`（丢弃本地化 `hint`），随后 `lib/notifications/runtime.ts:311` 直接把 `body` 作为 toast `description` 展示给用户；同时 `DiagnosticNotifier` 调用了 `resolveSurface()` 却完全忽略 `decision.surface`（如 `persistent` 诊断判为 `badge` 仍触发 toast）。

### 2. 实现层面（Implementation）核心问题

- **Rust 生产 Panic / 死锁毒化崩溃风险（已剔除全部 `#[cfg(test)]`）**：
  - `src-tauri/src/webview_watchdog.rs`：**18 处生产 `.lock().unwrap()`** 位于恢复看门狗自身！任一线程 panic 毒化锁会直接击垮崩溃恢复机制。
  - `crates/cognia-sandboxd/src/serve.rs`：**12 处生产 `Mutex::lock().unwrap()`** + `CString::new(temporary).unwrap()`（`:331`）。
  - `crates/cognia-connectors`：**11 处生产 `lock().unwrap()`**（`lark_ws.rs`, `ws_client.rs`, `ws_server.rs`）+ `axum_app.rs` 6 处生产 `.unwrap()`。
  - `crates/cognia-net`：**7 处生产锁 `unwrap/expect`**（`http_client.rs:179,183`, `proxy_config/mod.rs:555,572,586,592,765`）。
  - `crates/cognia-exec-sandbox/src/net_proxy.rs:198,200`：**2 处生产 `panic!()`**（`port(&self)` 在 `Streams`/`Unix` 变体直接 panic）+ `src/mock.rs` 8 处锁 expect 未用 `#[cfg(test)]` 门控。
  - 运行时未校验外部/动态数据的 `.unwrap()`/`.expect()`：`cognia-automation`（`lume/driver.rs:469`, `lume/service.rs`）、`cognia-collab-server`（`scim.rs:130,297`, `team_files_store.rs:655-665`）、`cognia-gateway`（`route_ticket.rs:1118`, `gemini.rs:317,420`, `ollama.rs:455`）、`cognia-companion`（`acp/handler.rs:879`）、`cognia-codex-app`（`lib.rs:1027`）、`cognia-plugin-runtime`（`dev_reload.rs` 6 处 JSON unwrap）、`src-tauri/src/companion_api/commands.rs:149`、`proxy_config/stream.rs:283`、`tray/mod.rs:461`。
- **IPC 与 HTTP 线缆契约大面积失守**：
  - **722 / 955（75.6%）** `#[tauri::command]`（其中 `src-tauri/src/` 为 **456 / 527 = 86.5%**）仍返回纯英文 `Result<_, String>`，仅 40 个返回 `CommandError`（`cognia-file-share` 15/15 为标杆；`cognia-scheduling` 15/41 半迁移）。
  - **170+ 处 Axum HTTP 路由**返回原始 `(StatusCode, String/json)`，未遵循 ADR-0175 的 `cognia_problem::Problem`（重灾区：`cognia-connectors` 64、`cognia-companion-rpc` 39、`cognia-gateway` 18、`cognia-collab-server` 13、`cognia-codeserver` 9、`cognia-mcp-server` 9）。
- **高危静默吞错与安全/数据边界退化**：
  - `lib/external-bridge/handlers/workspace.ts:1185`：`resolveGrantedRoots(...).catch(() => [])` 在错误脱敏路径吞错，导致 `scrubHostPaths(raw, [])` **跳过宿主机路径脱敏**！
  - `lib/usage/cost-budget-gate.ts:127,152`：读设置异常时 **fail-open** 返回 `{}`/`false`，静默关闭费用预算门控！
  - `lib/accounts/unlock-throttle.ts:54,77,114`：`localStorage` 不可用/损坏时 **fail-open** 跳过本地暴力解锁节流。
  - `hooks/builtin/{pii-safety-guard,command-auth-gate,tool-provenance-guard}.mjs`：stdin JSON 异常时静默放行/默认空。
  - `lib/project-knowledge/wire-ingest.ts:131-148`：吞掉摄入失败后仍然推进 `snapshot`，导致失败文件永不再试。
  - `lib/bot/runtime/delivery-runner.ts:322`：空 `catch` 包裹整个投递 tick，队列持续失败彻底不可见。
  - `lib/loop/runtime.ts:235,259,277,319` 与 `lib/agent-tasks/runtime.ts:168-199`：吞掉调度器暂停/删除回滚失败，造成 DB 与定时任务状态撕裂或孤儿定时任务。
  - `lib/workflow/apps/public-app-service.ts:348,371`：批处理启动/恢复 `.catch(() => {})` 无日志。
  - `cli/src/api/transport.ts:496`：`authorizationHeaders(...).catch(() => null)` 将鉴权头故障静默降级为无认证请求。
  - `mobile/ios/App/App/CogniaCrashDiagnostics.swift:37-40,301,334,342`：`try?` 静默吞掉崩溃报告目录创建与 MetricKit/KSCrash 落盘失败。
- **进程级与渲染边界漏洞**：
  - `components/runtime/app-runtime.tsx`：45+ 个后台 Initializer 和全局弹窗宿主全部挂在 `app/(app)/layout.tsx` 下且**无任何 `ErrorBoundary` 隔离**，任一辅助模块渲染抛错会击穿 `app/(app)/error.tsx` 直接落入英文静态 `app/global-error.tsx`；`LightweightRouteShell`（次级 Tauri 窗口）缺失 `LoggerProvider`、`Toaster`、`DiagnosticNotifier`、`DbUpgradeBlockedDialog`、`SettingsLoadFailedBanner`；且 `startup-recovery.ts` 卸载与 `LoggerProvider` 挂载（在 `AccountGate` 内）之间存在全局异常捕获盲区。
  - `sidecar/src/host/index.ts` & `entry/a2ui-mcp.ts`：缺少 `process.stdout.on("error")` `EPIPE` 防护（父进程关闭管道时可能触发 `uncaughtException` 递归日志循环）及 `SIGTERM`/`SIGINT` 优雅退出。
  - `sidecar/vscode-ext-host/src/host.ts:385`：直接 `throw { ... }` 抛出非 `Error` 对象。
  - `cli/src/cli/entry.ts:127-130`：内置 hook 动态 import 无 `.catch()`；非 TUI CLI 命令缺少全局 `unhandledRejection` 守卫，且 `--json` 模式下致命错误/未知命令仍输出纯文本。
- **错误链断裂与序列化陷阱**：
  - **359 处 TS 重抛缺失 `{ cause }`**（尤以 `packages/web-search` 24 处适配器重抛最严重，直接破坏 `AbortError`/`OperationTimeoutError` 原型链，倒逼 `retry.ts` 用正则猜错误）+ **2,172 处 Rust `map_err(|_| ...)`** 丢弃根因。
  - **真 `JSON.stringify(err)` 漏洞**：`lib/ai/chat/sdk-event-mapper.ts:901`、`lib/chat/mentions/tool-output-text.ts:196`、`lib/connectors/adapters/lark/web/jssdk.ts:158,162,193`、`lib/browser/passwords.ts:129`、`hooks/sandbox/use-sandbox-snapshots.ts:88`、`packages/agent-opencode/src/client.ts:2686`、`cli/src/agent/transcript.ts:364`、`cli/src/tui/format/export.ts:55,63`。
  - **122 处英文正则/子串错误分类**：散落在 `lib/ai/agent/external/*`、`lib/provider-diagnostics/*`（`probe.ts:139` 将用户主动取消与超时混为一谈）、`lib/mcp/runtime-gateway.ts`、`lib/voice/live/reducer.ts`、`lib/capacitor/biometric.ts`、`lib/updates/coordinator.ts`、`lib/squads/teammate/teammate-pool.ts`、`packages/web-search/src/retry.ts` 等处。

### 3. 表达层面（Expression / i18n）核心问题

- **i18n 运行时真实故障**：
  - `i18n/messages/{en,zh-CN}/settings/lspServers.json`（`add.hint.command`, `add.hint.args`）配合 `components/settings/lsp/lsp-edit-dialog.tsx:222,233`（无参调用 `t(...)`）：英文丢失 `${workspaceFolder}` 变成双空格 `"  substitution"`，中文保留未转义 `${workspaceFolder}` 在 `next-intl` 中被当作缺失的 ICU 变量导致格式报错！
  - `i18n/messages/zh-CN/artifactPreview.json :: chartFindings.extraSeriesDropped` 混杂未翻译英文 `"series"`；`mobile/twinProfile.json :: loadFailed` 中英文占位符不对称。
- **UI 硬编码英文错误字面量（已核实）**：
  - `components/settings/provider/openrouter-key-management.tsx:125,162,181,196`（4 处 `"Failed to ... API key"`）
  - `components/settings/provider/openrouter-settings.tsx:136`（`"Failed to fetch credits"`）
  - `hooks/codeserver/use-code-server-pane.ts:230`（`CODESERVER_UNRESPONSIVE: ${payload.root}` 暴露全大写常量与本地路径）
  - `components/artifacts/artifact-preview.tsx:148,158`（`"Preview failed to render"`, `aria-label="Retry preview"`）
  - `components/canvas/canvas-error-boundary.tsx:106`（`componentStackLabel="Component Stack"`）
  - `lib/slash-commands/builtin.ts:302`（硬编码英文系统错误消息）
  - `lib/scheduler/notification-integration.ts:510-539`（硬编码英文通知模板）
- **错误语义错配**：`components/a2ui/app-detail-dialog.tsx:186`（`handleUnpublish` 复用 `t("publishFailed")`）；`components/workflow/library/workflow-create-dialog.tsx:67`（兜底用动词 `t("create")`）。
- **原始技术异常直接泄漏到用户界面**：
  - **503 处 `toast.error` + 165 处 `setError` + 6 处 JSX + 494 个仅插值 i18n 词条** 直接把原始英文 `err.message` / `String(err)` / Rust `String` / `ECONNREFUSED` / `ENOENT` / `SQLITE_*` 暴露给终端用户（重灾区：`settings` 184、`chat` 39、`mobile` 32、`workflow` 30、`skills` 26、`plugins` 20、`agent` 18、`issues` 16、`editor` 8、`terminal` 8、`inbox` 8、`discover` 7、`project-coordinator` 7）。
  - **19 处多条错误/字段/路径拼接塞进短时 Toast**：如 `settings`（6）、`artifacts`（4）、`plugins`（3）、`agents`、`harness`、`squads`、`twin`、`chat`、`context-workbench`。
  - **85 个真实死胡同模糊错误词条**（已排除状态标签如 `status.failed`），如 `"Something went wrong"` / `"出错了"` / `"操作失败"` / `"That didn't work."`；且 `externalAgent.json`、`logging.json`、`settings/general.json` 向普通用户直接暴露 `"Tauri"`、`"IndexedDB"`、`"WebView"`、`"sidecar"` 等内部框架术语。

### 4. 后续引导与恢复体验（Follow-up Guidance / Recovery UX）核心问题

- **98.76% 的错误 Toast 无可点击恢复动作**：1,749 处无 action vs 仅 22 处有 action。重灾区 `settings`（**0 / 526**）、`mobile`（**1 / 98**）、`chat`（**5 / 206**）、`workflow`（**3 / 66**）、`browser`（**1 / 58**）、`plugins`（**3 / 51**）、`agent`（**0 / 44**）、`skills`（**0 / 38**）、`devices`（**0 / 37**）、`shell`（**0 / 31**）、`workspace`（**0 / 29**）、`issues`（**0 / 27**）、`inbox`（**0 / 27**）、`a2ui`（**0 / 25**）。
- **错误后数据丢失 / 无法重试的 UX 事故**：
  - `components/capture/capture-bubble.tsx:58,64`：在 `persistCapture()` 完成**之前**就调用 `onClose()` 关闭气泡，持久化失败时气泡已消失且 toast 无重试按钮，用户输入直接丢失！
  - `components/modules/module-boundary.tsx:41`：模块槽位崩溃时静默返回 `null`，无占位错误提示也无重试按钮，功能“凭空消失”。
  - `docs/components/search-dialog.tsx:24-40`：静态索引加载失败时忽略 `query.error`，静默显示“无结果”。
- **表单校验/批量失败载体选型错误**：大量多字段校验错误（`custom-mode-settings.tsx:393`、`plugin-connector-config.tsx:107`、`twin-cron-card.tsx:81`、`harness-start-run-dialog.tsx:221`、`mcp-transfer-dialog.tsx:98`）未锚定到对应表单字段或结果面板，而是拼接后塞进 4 秒自动消失的 toast。
- **路由级错误隔离不足**：133 个 `page.tsx` 仅 2 个子路由（`/scheduler`, `/share-target`）有专属 `error.tsx`；核心复杂工作区（`/workflows`, `/browser`, `/settings`, `/plugins`, `/workspace`, `/canvas`, `/eval`, `/agents`, `/inbox`）崩溃时只能退回到通用 `app/(app)/error.tsx`，缺少领域级恢复动作（如“返回工作流列表”、“重置草稿”）。
- **跨端桥接缺少结构化错误码**：移动端 iOS/Android 的 `CogniaPrivacy`、`CogniaShareIntake`、`CogniaAppHandoff` 的 `call.reject(...)` 缺少错误码；`services/devtunnel-helper` NDJSON 协议缺少 `code`；`plugin-sdk/wit` 的 `process.exec` 违背 `"<CODE>: "` 前缀约定。

---

## 三、分优先级整改路线图（P0 → P3）

| 优先级                                          | 主题                                                    | 具体落地项                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P0（立即修复：崩溃/安全/数据丢失/线上报错）** | 1. 消除 Rust 恢复/守护进程锁毒化与生产 Panic            | `src-tauri/src/webview_watchdog.rs`（18 处）、`crates/cognia-sandboxd/src/serve.rs`（12 处）、`crates/cognia-connectors`（11 处 + `axum_app.rs`）、`crates/cognia-net`（7 处）、`crates/cognia-exec-sandbox/src/net_proxy.rs:198,200`                                                                                                                                                                             |
| **P0**                                          | 2. 修复安全/脱敏/门控/数据丢失漏洞                      | `lib/external-bridge/handlers/workspace.ts:1185`（脱敏失败 fail-closed）、`lib/usage/cost-budget-gate.ts:127,152`（fail-closed 或显式告警）、`components/capture/capture-bubble.tsx:58`（持久化成功后再关闭）、`cli/src/api/transport.ts:496`（勿静默降级无认证请求）                                                                                                                                             |
| **P0**                                          | 3. 修复线上 i18n 崩溃与核心诊断管线 Bug                 | 修复 `settings/lspServers.json` 中 `${workspaceFolder}` 转义与英文缺失；修复 `DiagnosticCard:123` `wait-and-retry` 按钮消失 Bug；`from-command-error.ts` 补齐 14 个 `Problem` 错误码并在 `toDiagnostic` 支持 `isProblem(err)`                                                                                                                                                                                     |
| **P0**                                          | 4. 修复进程级崩溃边界                                   | `sidecar/src/host/index.ts` 增加 `stdout` `EPIPE` 防护与 `SIGTERM`/`SIGINT` 退出；`sidecar/vscode-ext-host/src/host.ts:385` 改抛 `ResponseError`；`cli/src/cli/entry.ts:127` 补 `.catch()`；`AppRuntime` 为后台 Initializer 套 `ModuleBoundary`，补齐 `AccountGate` 前全局错误捕获盲区与次级窗口日志/Toast 宿                                                                                                     |
| **P1（核心体验：统一诊断与引导）**              | 5. 打通 `DiagnosticCard` 与全量 `DiagnosticAction`      | 在 `chat-view.tsx` 补齐 `switch-to-builtin` / `retry-fallback-provider` / `reconnect-external-agent` / `copy-report` / `report-issue` / `shorten-input` / `export-crash-log`；推广 `toDiagnostic` + `DiagnosticCard` 到 Settings、Workflow、Scheduler、Mobile、Agent、Plugins、Devices；修复 `notification-mapping.ts`（用本地化 `hint` 做摘要，技术原文放详情）及 `DiagnosticNotifier` 真正尊重 `resolveSurface` |
| **P1**                                          | 6. 消除硬编码与原始 `err.message` 泄漏                  | 清理 OpenRouter / CodeServer / ArtifactPreview / CanvasBoundary / SlashCommands / Scheduler 硬编码英文；为 `settings` / `mobile` / `chat` / `workflow` / `skills` / `plugins` / `issues` / `editor` / `terminal` 建立统一 `toastDiagnostic(err, ctx)` 封装（本地化标题 + 简短原因 + 首要恢复按钮）                                                                                                                |
| **P1**                                          | 7. 收口 Rust IPC 与 Axum HTTP 契约                      | 制定分批计划将 722 个 `Result<_, String>` Tauri 命令迁移至 `CommandError`（参考 `cognia-file-share` 15/15），将 170+ 个原始 Axum 错误元组迁移至 `cognia_problem::Problem`（优先 `cognia-connectors`, `cognia-companion-rpc`, `cognia-gateway`, `cognia-collab-server`）                                                                                                                                           |
| **P2（可维护性与可观测性）**                    | 8. 恢复错误因果链与清理 `JSON.stringify(err)`           | 全量替换为 `serializeError`（消除 8 处真 `JSON.stringify(err)` 漏洞）；补齐 `packages/web-search`（24 处）、`lib/plugin`（50 处）、`lib/workflow`（17 处）、`services/workspace-runtime`（9 处）、`cli/src`（24 处）的 `{ cause }`；清理 `provider-diagnostics` / `mcp` / `voice` / `updates` 等处脆弱正则分类                                                                                                    |
| **P2**                                          | 9. 消除高危静默吞错与补齐 CLI `--json` 一致性           | 为 `project-knowledge/wire-ingest.ts`、`bot/delivery-runner.ts`、`loop/runtime.ts`、`agent-tasks/runtime.ts`、`public-app-service.ts`、`CogniaCrashDiagnostics.swift`、`plugin-sdk/python/runtime.py` 补齐日志与重试/恢复机制；CLI 入口与未知命令统一遵循 `--json` 与 `CliFailure` 契约                                                                                                                           |
| **P3（长尾打磨）**                              | 10. 表单字段级报错、子路由 `error.tsx` 与 i18n 文案治理 | 将 19 处列表拼接 Toast 改为行内字段错误或结果面板；为核心复杂路由补齐专属 `error.tsx`；治理 85 个死胡同模糊错误文案及内部术语（Tauri/IndexedDB/WebView/sidecar）；统一 iOS/Android Capacitor `call.reject` 错误码与 `devtunnel-helper` / WIT v0.3 错误码                                                                                                                                                          |
