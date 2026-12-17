# 分册 06：全部 470 对双语 i18n 错误文案与跨层契约一致性审计

> 覆盖 `i18n/messages/{en,zh-CN}/**` 全部 **470 对拆分 JSON 文件**（9,530 个错误相关词条）、`i18n/*.ts`（4 文件），以及 **Rust `CommandError`/`Problem` → Sidecar → TS `toDiagnostic` → `DiagnosticActions` → UI** 端到端契约一致性。

---

## 一、全量 i18n 扫描统计（470 对 JSON，9,530 个错误词条）

| 指标                                                        |                                 数值 | 核验结论                                                                        |
| ----------------------------------------------------------- | -----------------------------------: | ------------------------------------------------------------------------------- |
| 拆分文件数（`en` / `zh-CN`）                                |                            470 / 470 | 文件与键 100% 完整（缺文件 0、缺键 0，CI 门禁有效）                             |
| 错误/告警/诊断/提示相关词条总数                             |                                9,530 | —                                                                               |
| 含明确后续引导动词的词条                                    |                        3,301 (34.6%) | —                                                                               |
| 无后续引导的错误词条                                        |                    **6,229 (65.4%)** | 含状态标签及纯标题词条；大量 toast 标题+描述双无引导                            |
| 真实死胡同模糊错误消息（剔除 `status.failed` 等状态徽章后） |                               **85** | 如 `"Something went wrong"` / `"出错了"` / `"操作失败"` / `"That didn't work."` |
| 仅做原始技术消息插值的错误词条（如 `操作失败：{error}`）    |                              **494** | 直接拼入未翻译英文/底层异常字符串                                               |
| ICU 占位符差异（含复数差异）                                | 24（其中 **3 处真实缺陷/线上报错**） | 见下表详细核验                                                                  |
| 中文混入未翻译英文单词/短语（剔除占位符/域名/示例后）       |               **1** 实锤（`series`） | `artifactPreview.json :: chartFindings.extraSeriesDropped`                      |
| 向普通用户暴露内部框架/实现术语                             |                               **18** | 暴露 `Tauri`、`IndexedDB`、`WebView`、`sidecar`、`stderr`、`RPC`                |

---

## 二、已核实的高危 i18n 缺陷（含调用点证明）

### 1. P0 线上格式化错误 + 英文内容丢失：`settings/lspServers.json`

- **调用点**：`components/settings/lsp/lsp-edit-dialog.tsx:222`（`{t("hint.command")}`）与 `:233`（`{t("hint.args")}`）——**均以零参数调用**。
- **`i18n/messages/en/settings/lspServers.json`**：
  - `add.hint.command`: `"Absolute path or a path relative to your cognia install.  substitution is supported."`（`${workspaceFolder}` 被误吞，留下双空格 `"  substitution"`！）
  - `add.hint.args`: `"One argument per line.  substitution is supported."`（同上）
- **`i18n/messages/zh-CN/settings/lspServers.json`**：
  - `add.hint.command`: `"绝对路径或相对于 cognia 安装目录的路径。支持 ${workspaceFolder} 占位符。"`
  - `add.hint.args`: `"每行一个参数。支持 ${workspaceFolder} 占位符。"`
  - **后果**：ICU/next-intl 未转义的单层 `{workspaceFolder}` 会被解析为缺失的运行时变量，中文模式下打开 LSP 编辑弹窗触发 `FORMATTING_ERROR`（应转义为 `'${workspaceFolder}'` 或以参数传入）。

### 2. P2 中英文语义/占位符不对称与混杂英文

- `i18n/messages/{en,zh-CN}/mobile/twinProfile.json :: loadFailed`：英文 `"Couldn't load twin profile: {message}"` 暴露原始 `{message}`，中文 `"无法加载分身画像。"` 忽略 `{message}`（应统一为本地化原因+重试引导，不拼原始异常）。
- `i18n/messages/zh-CN/artifactPreview.json :: chartFindings.extraSeriesDropped`：`"饼图只绘制一条 series，因此「{series}」未绘制。"` —— 未翻译 `"series"`（应为“数据系列”）。
- `tasks.json :: update.completedMany`（`en` 用 `{more}`、`zh-CN` 用 `{total}`）：经核验调用点 `components/tasks/task-update-row.tsx:119` 同时传入了 `{ title, more, total }`，**不崩但脆弱**，后续维护易误删参数。

### 3. P2 面向终端用户暴露内部技术术语

- `externalAgent.json :: errors.tauriOnly`：`"External agent is only available in Tauri"` / `"外部 Agent 仅在 Tauri 中可用"` → 应改为“桌面端应用 / desktop app”。
- `logging.json :: crash.notes.clear` / `crash.notes.runtime` / `panel.agentTraceOtlp.collectorAuthHint`：直接面向用户提及 `"IndexedDB"`、`"Tauri"`、`"WebView"`。
- `settings/general.json :: debugModeHint` & `settings/diagnostics.json :: developer.debugModeHint`：提及 `"Tauri dev 控制台"`、`"sidecar 日志"`（开发者设置可接受，但建议配合直达“打开日志”按钮）。
- `inbox.json :: state.error.description`：`"复制堆栈贴到工单"` 偏研发口吻。

### 4. P2 死胡同模糊错误文案重灾区（85 条真实用户消息，剔除状态标签）

典型条目：

- `agentTeamsWorkspace/chat.json :: errorGeneric` → `"Something went wrong"` / `"出错了"`
- `contextWorkbench.json :: asides.actionError` → `"That didn't work."` / `"操作失败。"`
- `plugins/cogsets.json :: manager.actionFailed` → `"Something went wrong"` / `"操作失败"`
- `automation.json :: inspector.actionFailed` → `"Action failed"` / `"操作失败"`
- `automation.json :: accessRules.admit.updateFailed` → `"Update failed"` / `"更新失败"`
- `canvas.json :: executionFailed` / `executionFailedDefault` → `"Execution failed"` / `"执行失败"`
- `externalAgent.json :: settings.connectionFailed`、`ocr.json :: health.connectionFailed`、`plugins/auth.json :: connections.connectFailed` → 仅 `"连接失败"`，无排查方向
- `mobile/workflow.json :: editor.saveFailed` / `editor.importFailed`、`logging.json :: crash.toasts.exportFailed`、`memory.json :: external.toast.saveFailed` → 仅 `"保存失败"` / `"导出失败"`，无原因与重试建议。
- 引导覆盖率最低的业务词典（含提示词条占比）：`workflows/forms.json` (13%)、`plugins/devtools.json` (14%)、`workflows/runs.json` (16%)、`sites.json` (17%)、`scheduler.json` (19%)、`harnessEvolution.json` (21%)、`agentRuns.json` (21%)、`logging.json` (23%)、`performance.json` (23%)、`mobile/workflow.json` (23%)。

### 5. `diagnostics.json`（143 个诊断码）专项核验

- **整体质量全仓最高**：143 个诊断码 100% 具备中英文 `label` + `hint`，语言自然准确、非机翻。
- **12 个 `hint` 缺少明确下一步指引的诊断码**（多为只陈述事实）：`forbidden`（仅“你的账户无权访问该资源或模型”→ 建议补充“请检查账户权限或联系管理员/切换模型”）、`seedFailed`（仅“部分默认内容会缺失”→ 建议补充“请重启应用或查看日志”）、`sandboxUnavailable`、`extensionHandshakeFailed`、`unknown`、`teamFileInputsFailed` 等。

---

## 三、端到端跨层错误与引导契约断层图

```
[Rust Crates / src-tauri]
  ├─ 722 / 955 #[tauri::command] 返回 Result<_, String>  ──┐
  │   (丢弃 code / retryable / details)                    │
  ├─ 177 处 Axum 路由返回原始 (StatusCode, String/json)     ├─► [前端 lib/ & components/]
  │   (违背 ADR-0175 cognia_problem::Problem)              │     ├─ 1,749 处裸 toast.error (无 action, 98.76%)
  └─ 仅 40 个命令返回 CommandError + 290 处使用 Problem     │     ├─ 503 处直接暴露 raw err.message
           │                                               │     ├─ 122 处英文正则猜错误类型
           ▼                                               │     └─ 仅 1 处挂载 <DiagnosticCard> (chat-view.tsx)
[lib/diagnostics/to-diagnostic.ts]                         │           ├─ DiagnosticCard:123 漏映 wait-and-retry
  ├─ from-command-error.ts 漏映全部 14 个 Problem 码 ──────┘           ├─ chat-view 丢弃 16/22 种动作 handler
  └─ 非 hostRefusal 的 Problem (字段 detail) 跳过步骤 4                └─ DiagnosticNotifier 忽略 resolveSurface
                                                                          且把 raw diag.message 写进 toast body
```

### 各端独立运行时的同类断层

- **Sidecar → Host**：`providers/http-error-meta.ts` 提取 `httpStatus` / `retryAfterMs` / `code` 做得极佳，但缺少 `stdout EPIPE` 防护与 `SIGTERM`/`SIGINT` 退出，`vscode-ext-host/src/host.ts:385` 抛非 `Error`。
- **CLI → 用户/Agent**：`cli/src/cli/errors.ts` 的 `CliFailure`（`Error/Cause/Fix/Inspect`）设计极佳，但 `entry-runtime.ts:70` 和 `index.ts:276,310` 在 `--json` 模式下未输出 JSON 错误包，且非 TUI 命令缺少全局 `unhandledRejection` 守卫。
- **Mobile Native → JS**：`CogniaCrashPlugin` & `CogniaHuaweiPushPlugin` 带错误码，而 `CogniaPrivacy`、`CogniaShareIntake`、`CogniaAppHandoff` 仅传纯英文字符串给 `call.reject(...)`。
- **Services / Plugin-SDK**：`services/devtunnel-helper` 无结构化 `code`；`services/workspace-runtime` 的 `file-bridge.mjs` 退化为通用 `"runtime_error"`；`plugin-sdk/wit` 的 `process.exec` 违背 `"<CODE>: "` 前缀规范。
