# 分册 05：Sidecar（12 层 + 启动器 + 5 子包）、CLI/TUI（26 模块）、Services（2）、Mobile 原生、Plugin-SDK 与 Docs 站点审计

> **零省略声明**：覆盖除主前端与 Rust 之外的全仓库剩余全部运行时与客户端工作区。

---

## 一、Node Sidecar（`sidecar/` — 全部 12 层 + 启动器 + 5 子包）

### 1.1 根启动器（`sidecar/*.mjs`）

- **排除的编译产物**：`sidecar/cognia-mcp.mjs`（2.1MB bundle，含 1 处第三方 `throw ""`）与 `sidecar/a2ui-mcp.mjs`（259KB bundle）属构建产物，不计入自研代码缺陷。
- **自研启动器**（`agent-host.mjs`, `claude-host.mjs`, `cognia-tool-bridge.mjs`, `mcp-oauth-helper.mjs`, `mcp-stdio-relay.mjs`）：均无 `process.stdout.on("error")` `EPIPE` 防护。

### 1.2 `sidecar/src/` 全部 12 层逐层审计

| #   | Layer       | 文件数 | 已核实问题（实现 / 表达 / 引导）                                                                                                                                                                                                                                                                                                                                                         | 评级   |
| --- | ----------- | -----: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 1   | `entry`     |      3 | `agent-host.ts:39-44` 引擎加载失败仅 `console.error` + `process.exit(1)`，不向 stdout 发射结构化错误帧；`agent-host.ts` & `a2ui-mcp.ts` 均缺 `SIGTERM`/`SIGINT` 与 `stdout EPIPE` 守卫。`mcp-oauth-helper.ts` 规范输出 JSON 错误结果。                                                                                                                                                   | **高** |
| 2   | `host`      |     20 | **亮点**：`host/lifecycle.ts:11-38` 滑动窗口 `uncaughtException`/`unhandledRejection` 预算（60s 内 5 次超限退出交由 Rust 恢复）。**缺陷**：**P0/P1 缺失 `process.stdout.on("error")` `EPIPE` 防护**（Rust 提前关管时 `emit()` 抛 `EPIPE` 触发 `uncaughtException` 并递归写日志直到爆预算）、缺失 `SIGTERM`/`SIGINT` 优雅退出；`host/index.ts:806-817` 畸形 JSON 行仅打日志不回协议错帧。 | **高** |
| 3   | `providers` |     14 | **标杆**：`http-error-meta.ts` 安全提取 `httpStatus` / `retryAfterMs` / `code` / `resetAt`（兼容 Anthropic SDK & AI SDK），不拷贝原始响应体/敏感头。                                                                                                                                                                                                                                     | 优     |
| 4   | `runtimes`  |     40 | `runtimes/claude-agent-sdk/sdk-options.ts:458,475` 2 处缺 `{ cause }`；`ai-sdk/index.ts:2446` 正则已有 `httpStatus` 与 `classifyProviderError` 前置保护；`ai-sdk/messages.ts:19-21` 避免原始 provider 响应体泄漏。（2 处 `jsonErr` 经核验均先判 `Error`/`string` 且带 `try/catch`，为良性。）                                                                                            | 低     |
| 5   | `mcp`       |     20 | `mcp/relay/index.ts:227-228` 正确注册 `SIGTERM`/`SIGINT`；`client/discovery.ts:74` 先判 `-32601` 再回退正则；19 处关闭清理 `.catch`。                                                                                                                                                                                                                                                    | 优     |
| 6   | `policy`    |     29 | **全部验证 Fail-Closed**（含直接源码核验 `confinement/classify.ts`, `fence/admission.ts:107 -> deny()`, `shell/ast-scan.ts:65 -> regexFallback`, `pii/tool-output.ts`）。                                                                                                                                                                                                                | 优     |
| 7   | `services`  |     26 | `services/code-graph/store.ts:290,295` 抛 `CodeGraphUnavailableError` 缺 `{ cause }`；`lsp/resolver.ts:406` 先判 `-32601`；44 处静默/注释 catch 建议非销毁路径补 debug 日志。                                                                                                                                                                                                            | 中     |
| 8   | `tools`     |    101 | 4 处缺 `{ cause }`（`verification-batch.ts:364`, `git/run.ts:34,36`, `terminal-repl/index.ts:179`）；61 处静默 catch（多为 PTY/进程清理）。亮点：`git/run.ts:36` 与 `terminal-repl/index.ts:179` 错误消息附带明确补救指引（重启 sidecar / 修复 `node-pty` 权限）。                                                                                                                       | 中     |
| 9   | `platform`  |     28 | 进程组信号与平台探测容错，无 `noCause`/`jsonErr`。                                                                                                                                                                                                                                                                                                                                       | 洁净   |
| 10  | `hooks`     |     15 | 畸形负载保守追踪（fail-safe）、LSP 诊断不阻断工具结果。                                                                                                                                                                                                                                                                                                                                  | 优     |
| 11  | `context`   |      7 | JSON/token 估算安全回退，洁净。                                                                                                                                                                                                                                                                                                                                                          | 洁净   |
| 12  | `shared`    |     22 | 零 `noCause`/`jsonErr`/`console.error`，洁净。                                                                                                                                                                                                                                                                                                                                           | 洁净   |

### 1.3 Sidecar 5 个子包逐项审计

1. **`sidecar/vscode-ext-host/`（P1）**：`src/host.ts:385` **真实非 `Error` 抛出（`throw { ... }`）**，应改为 `jsonrpc.ResponseError`；`protocol-process-service.ts:261` 漏写 `new`（`throw Error(...)`）；LSP 服务层错误码规范。
2. **`sidecar/codeserver-agent-ext/`**：`src/jsonrpc.ts:86` 缺 `{ cause }`；桥接监听器隔离合理。
3. **`sidecar/codex-app-control/`**：`cdp-bootstrap.ts:145` & `relaunch-worker.ts:146` 渲染器探测回退 `null`。
4. **`sidecar/pi-extension/`**：`cognia-pi-extension.ts:275` 明确 **fail-closed** 契约并带 PII/密钥脱敏单测（优）。
5. **`sidecar/webclone/`**：`ssrf-guard.ts:71` fail-closed（优）；`fetcher.ts:76` URL 解析包装缺 `{ cause }`。

---

## 二、CLI & TUI（`cli/src/` — 全部 24 子目录 + 2 根文件）

### 2.1 入口与全局契约亮点/缺陷

- **亮点**：`cli/src/cli/errors.ts` 的 `CliFailure`（`Error / Details / Cause / Fix / Inspect / Diagnostics` + 退出码 `0/1/2`）是极佳的 CLI/Agent 引导设计；`entry-runtime.ts:89-99` 正确区分 CLI `EPIPE` 与协议层 `EPIPE`；TUI 拥有 `AppErrorBoundary.tsx`（支持 `r` 恢复会话与 `q` 退出）、`process-guards.ts`（限流崩溃日志写入 `~/.cognia/logs`）、`restoreTerminal()`。
- **核心缺陷**：
  1. **`cli/src/cli/entry.ts:127-130`**：`BUILTIN_HOOK_FLAG` 分支 `void import(...).then(...)` **无 `.catch()`** → 未处理 rejection。
  2. **非 TUI 命令缺少全局 `uncaughtException`/`unhandledRejection` 守卫**（仅 TUI `mount.tsx` 注册了），`run`/`serve`/`worker`/`api` 等命令的未捕获异步错直接打印 Node 原生堆栈。
  3. **`--json` 契约失守**：`entry-runtime.ts:70` 与 `index.ts:276,310-311` 在用户传 `--json` / `--output-format json` 时仍向 `stderr` 输出纯文本，破坏脚本/Agent 机器解析；老命令绕过 `CliFailure` 缺 `Fix`/`Inspect`。
  4. **TUI `restoreTerminal()`（`tui/mount.tsx:108-131`）**：未显式调用 `process.stdin.setRawMode(false)`；且 `process-guards.ts` 在 `uncaughtException` 后强行维持进程存活可能进入不一致状态。

### 2.2 `cli/src/` 全部 26 模块逐项审计表

| #   | 模块              | 文件数 | 已核实核心问题（含 `file:line`）                                                                                                                                                                                                                                   | 评级   |
| --- | ----------------- | -----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| 1   | `account-sync`    |      2 | `headless-sync.ts:157` 静默吞掉 `appendBackupHistory` 失败无日志。                                                                                                                                                                                                 | 低     |
| 2   | `agent`           |     79 | **`transcript.ts:364` `JSON.stringify(e)` Bug**；5 处缺 `{ cause }`（`external-agent-session.ts:1039`, `agent-definition-store.ts:113,131,344`, `working-set-file-store.ts:95`）；`tool-host/status.ts:167` 宽正则分类；`attachments/*` 吞掉解析/OCR 根因无日志。  | **高** |
| 3   | `api`             |      8 | **P0/P1 安全/实现**：`transport.ts:496` `authorizationHeaders(...).catch(() => null)` **把鉴权头失败静默降级为无认证请求**；`relay-transport.ts:211,222,227` 3 处 `/timed out/` 正则分类。                                                                         | **高** |
| 4   | `cli`             |     32 | 见 §2.1（`entry.ts:127` 缺 `.catch()`、缺非 TUI 全局守卫、`--json` 纯文本报错、`chat.ts:355` 模糊 `capture-failed` 无原因/修复指引）。（`chat.ts:260` `confirm()` 为 CLI 提示误报。）                                                                              | **高** |
| 5   | `config`          |     19 | 5 处缺 `{ cause }`（`load.ts:155,157`, `trusted-folders.ts:130,136,531`）；`agent-mode.ts:54,61` 读配置出错静默返空，掩盖损坏配置。                                                                                                                                | 中     |
| 6   | `db`              |      5 | 经源码全量复核 `bootstrap.ts`/`snapshot.ts`/`store-lock.ts`/`write-flush.ts`：**工程质量优良**——损坏快照自动隔离并抛清晰 `CliDbSnapshotError`，后台 flush 失败打 `log.error` 并保留 dirty 集合，锁心跳失败按丢失处理（fail-closed）。                              | 优     |
| 7   | `eval`            |      7 | `recording-proxy.ts` 跳过非 JSON SSE 心跳，合理。                                                                                                                                                                                                                  | 洁净   |
| 8   | `handoff`         |      3 | `client.ts:133` 缺 `{ cause }`（但文案明确指导用同一快照重试）。                                                                                                                                                                                                   | 低     |
| 9   | `hooks`           |      7 | `load-hooks.ts:66,73` 吞配置错返 `false`，损坏 hook 配置无告警。                                                                                                                                                                                                   | 低     |
| 10  | `host`            |      4 | `store.ts:196` `hosts.json` 损坏时静默回退 `EMPTY_HOSTS` 无告警。                                                                                                                                                                                                  | 低     |
| 11  | `mcp`             |     12 | `probe-mcp-server.ts:101,118` 2 处正则判 401/method-not-found；`load-mcp-config.ts:56,85` 吞解析错返空配置。                                                                                                                                                       | 中     |
| 12  | `plugin`          |     16 | `builtin-asset-fetcher.ts:137` 缺 `{ cause }`；17 处吞错（含 `dev-plugins.ts:33,40`）会静默跳过损坏本地插件。                                                                                                                                                      | 中     |
| 13  | `provider`        |      9 | 全量 AST 零问题。                                                                                                                                                                                                                                                  | 洁净   |
| 14  | `runtime`         |     36 | 5 处安装/回滚错缺 `{ cause }`（`external/dsh-installer.ts:347,1205,1390,1468`, `native-bridges.ts:273`）。                                                                                                                                                         | 中     |
| 15  | `serve`           |     24 | 临时文件清理与容错合理，整体洁净。                                                                                                                                                                                                                                 | 优     |
| 16  | `skill`           |      2 | `discover-skills.ts:55,62,71` 吞 FS 错返空，不可读技能目录静默消失。                                                                                                                                                                                               | 低     |
| 17  | `team`            |      1 | `desktop-client.ts:68` 探测失败返 `null`，低风险。                                                                                                                                                                                                                 | 洁净   |
| 18  | `team-files`      |      5 | 16 处静默 `.catch` 密度偏高、`connection.ts:88`/`local-files.ts:141,149` 返 `null` 无日志；`transfers.ts:438` 缺 `{ cause }`。                                                                                                                                     | 中     |
| 19  | `test-support`    |      — | 纯测试夹具目录（非运行期代码）。                                                                                                                                                                                                                                   | N/A    |
| 20  | `tui`             |    386 | **2 处 `JSON.stringify(e)` Bug**（`tui/format/export.ts:55,63`）；3 处错误文案正则（`tui/format/error-classify.ts:67,76,94`）；2 处缺 `{ cause }`（`exit-signals.ts:59`, `plan-controller.ts:183`）；见 §2.1 `setRawMode(false)` 与 `uncaughtException` 续跑风险。 | **高** |
| 21  | `twin`            |      1 | `context-client.ts:98` 不可用返 `null`，洁净。                                                                                                                                                                                                                     | 洁净   |
| 22  | `util`            |      4 | `disk.ts` 遍历容错，洁净。                                                                                                                                                                                                                                         | 洁净   |
| 23  | `worker`          |      8 | `daemon-service.ts:128` 匹配中英文系统 stderr（脆弱）；`worker-connect.ts:293` 用正则匹配 `HTTP 429/5xx` 判重试。                                                                                                                                                  | 中     |
| 24  | `x`               |     10 | 源码核验 `agent-launcher.ts:349,365` & `egress-proxy.ts:132` 共 3 处缺 `{ cause }`；`egress-tunnel.ts:106` 规范抛 `TunnelError("proxy-invalid")`。                                                                                                                 | 低     |
| 25  | `proxy-ledger.ts` |      1 | 账本解析异常安全旁路不阻断代理，但静默旁路隐藏记账失败。                                                                                                                                                                                                           | 低     |
| 26  | `version.ts`      |      1 | 纯常量，零问题。                                                                                                                                                                                                                                                   | 洁净   |

---

## 三、Services（`services/*` — 全部 2 个服务）

1. **`services/workspace-runtime`（20 文件，中-高）**：
   - `src/browser-errors.mjs:1-7` `RemoteBrowserError` 不支持 `{ cause }`，导致 `browser-service.mjs:613,1351,2326,2860,3142,4856` 等 **9 处重抛丢失 Playwright 堆栈与根因**。
   - `browser-service.mjs:3310-3315` 用 `String(error).toLowerCase().includes("timeout")` 判超时而非 `error?.name === "TimeoutError"`。
   - `file-bridge.mjs:42-85` & `main.mjs:28-41` 抛无 `.code` 的普通 `Error`，被 `runtime-server.mjs:460` 全部折叠为模糊的 `"runtime_error"`。
   - 70 处 `.catch` 多为清理/预热，建议为 `closeSession`/`handleConnectionClosed` 补 debug 日志。
2. **`services/devtunnel-helper`（1 文件 `index.mjs`，中）**：
   - `index.mjs:328-336` NDJSON 协议错误包 `{ id, ok: false, error: string }` **无机器可读 `code` 字段**，上游只能猜英文文本。
   - `index.mjs:196` 重抛缺 `{ cause: error }`。

---

## 四、移动端原生（`mobile/` — iOS Swift + Android Java + Scripts）

1. **`mobile/ios`（7 个 Swift 文件，中-高）**：
   - **`CogniaCrashDiagnostics.swift:37-40,301,334,342`**：使用 `_ = try?` 静默丢弃受保护目录创建与 MetricKit/KSCrash 崩溃落盘失败，**零 `os_log` 诊断**，崩溃采集静默失效不可感知。
   - **`CogniaPrivacy.swift:22` & `CogniaShareIntake.swift:21,27,52,58`**：`call.reject(...)` 传 `code = nil`，缺少结构化错误码（与崩溃插件不一致）。
   - `CogniaAppHandoff.swift:23`：`try! NSRegularExpression(...)` 静态字面量（低风险，建议改用 Swift `Regex` 或单测锁死）。
2. **`mobile/android`（25 个 Java 文件，中）**：
   - **`CogniaHuaweiPushPlugin.java:141,157`**：捕获 HMS `error` 后调用 `call.reject(..., "PUSH_REGISTRATION_FAILED")` **既未将 `error` 作为第 3 参数传入也未 `Log.w/e`**，彻底丢失华为推送 SDK 底层异常码与堆栈。
   - **`CogniaAppHandoffPlugin.java:86,101,107`、`CogniaPrivacyPlugin.java:29,34`、`CogniaShareIntakePlugin.java:42,58,85`**：`call.reject(...)` **缺失结构化错误码**（对比 `CogniaCrashPlugin` 7 处与 `CogniaHuaweiPushPlugin` 5 处均带规范错误码）。
3. **`mobile/scripts/`（13 个脚本，低）**：
   - `android-release.mjs:225` 重抛缺 `{ cause: error }`；其余均为有注释的清理/探针，CLI 提示具备可操作性（如 `android.mjs:616` 给出清理陈旧锁命令）。

---

## 五、Plugin SDK（`plugin-sdk/python` + `plugin-sdk/wit`）

1. **`plugin-sdk/python/`（51 个 `.py` 文件，低）**：
   - **`src/cognia/runtime.py:316-317`**：`push_config` 中 `except Exception: pass` 静默吞掉 `on_config_changed` 回调异常无任何告警/stderr 输出，插件作者难以调试配置变更监听故障。
   - 其余 2 处 `except: pass`（`ctx.py:306`, `types.py:85`）为标准 Python 惯用法，2 处 `raiseWithoutFrom` 经核验均为误报（`types.py:665` 已写 `from exc`）。
2. **`plugin-sdk/wit/cognia-plugin.wit`（中）**：
   - 全部可失败宿主调用返回 `result<T, string>`，v0.2.1 通过 `"<CODE>: <message>"` 8 个稳定前缀缓解；**但 `process.exec` 为兼容 v0.2.0 例外不保证前缀**（`:44`）。建议 v0.3.0 升级为结构化 WIT `record host-error { code, message, retryable }`。

---

## 六、文档站应用（`docs/{app,components,lib}` — 45 文件）

- **亮点**：`docs/app/not-found.tsx` + `not-found-content.tsx` 兼容静态导出的双语 404 引导；`docs/components/mermaid.tsx:31-56` 防孤儿 DOM 节点并用 `textContent` 安全渲染本地化图报错；`docs/lib/copy-markdown.ts:31` 明确返回 `"failed"` 驱动按钮反馈。
- **缺陷**：
  1. **`docs/components/search-dialog.tsx:24-40`**：未渲染 Fumadocs `useDocsSearch` 返回的 `query.error` —— 静态搜索索引（Orama）网络加载失败/404 时静默显示为空结果，无错误提示和重试引导。
  2. **`docs/app/` 无 `error.tsx`**：交互式客户端组件若渲染异常将退回空白/默认错误页，无本地化恢复链接。
