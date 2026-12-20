# Cognia 全仓库逐模块重复代码实现审计报告（2026-12-19）

> **性质**：只读全量源码级审计（Tier-1 全量 TypeScript Compiler API AST + Rust 词法/结构扫描 + Banded MinHash LSH 近似克隆检测 + 语义概念聚类；Tier-2 跨模块与热点模块人工源码核验及误报剔除），**未修改任何生产源码**。
> **覆盖范围**：全仓库 **531 个逻辑模块**、**16,244 个生产源码文件**（排除测试、Story、生成产物、Vendored 及冻结上游镜像），**逐个模块 100% 检查、零省略、零简化**。

---

## 一、扫描范围与 100% 模块覆盖证明

| 域 / 工作区                                                                                                        | 逻辑模块数 |         已检查模块数 |                          生产源码文件数 | 详细分册                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------ | ---------: | -------------------: | --------------------------------------: | ---------------------------------------------------------------------------------------------------------------------------- |
| 全仓横切系统性重复（安全边界 / 公共工具 / 协议类型 / 跨工作区走廊）                                                |   横切汇总 |         **全量核验** |                          跨 16,244 文件 | [`01-cross-cutting-systemic-duplicates.md`](./01-cross-cutting-systemic-duplicates.md)                                       |
| 二轮深度穿透（函数内块克隆 / 嵌套方法 / 语义平行重实现 / Hooks&Stores / 移动vs桌面）                               |   深度穿透 |         **全量核验** | 677 TS块 + 111 Rust块 + 10,111 嵌套方法 | [`06-deep-scan-blocks-nested-hooks-mobile-semantic.md`](./06-deep-scan-blocks-nested-hooks-mobile-semantic.md)               |
| 三轮穿透与治理剧本（Tauri IPC 包装 / Zod Schema / 桌面 UI 交叉 / Dexie 绕行 / CI / 16 PR 路线图）                  | 穿透与治理 |         **全量核验** |    67 IPC + 327 Zod + 50 桌面UI + 18 CI | [`07-round3-contracts-ipc-zod-ui-and-remediation-playbook.md`](./07-round3-contracts-ipc-zod-ui-and-remediation-playbook.md) |
| 前端业务模块（`app/` ∪ `components/` ∪ `hooks/` ∪ `lib/` ∪ `stores/` ∪ `types/`，按 `check-modules.mjs` 官方归属） |        259 | **259 / 259 (100%)** |                                  11,415 | [`02-frontend-modules.md`](./02-frontend-modules.md)                                                                         |
| 共享工作区包（`packages/*`，含 54 TS/JS 包 + 4 原生/配置包）                                                       |         58 |   **58 / 58 (100%)** |                                   1,791 | [`03-packages.md`](./03-packages.md)                                                                                         |
| Rust 工作区 Crates（`crates/*`，72 Rust Crate + 6 非 Rust 插件模板）                                               |         78 |   **78 / 78 (100%)** |                                   1,313 | [`04-rust-crates-and-tauri.md`](./04-rust-crates-and-tauri.md)                                                               |
| Tauri 桌面外壳（`src-tauri/src/*`，34 子目录 + 33 根文件）                                                         |         67 |   **67 / 67 (100%)** |                                     148 | [`04-rust-crates-and-tauri.md`](./04-rust-crates-and-tauri.md)                                                               |
| Node Sidecar（`sidecar/src/*` 12 层 + 5 子包 + 启动器）                                                            |         18 |   **18 / 18 (100%)** |                                     444 | [`05-sidecar-cli-services-mobile-sdk-docs-scripts.md`](./05-sidecar-cli-services-mobile-sdk-docs-scripts.md)                 |
| CLI & TUI（`cli/src/*` 23 子目录 + root）                                                                          |         24 |   **24 / 24 (100%)** |                                     693 | [`05-sidecar-cli-services-mobile-sdk-docs-scripts.md`](./05-sidecar-cli-services-mobile-sdk-docs-scripts.md)                 |
| 独立服务（`services/workspace-runtime`, `services/devtunnel-helper`）                                              |          2 |     **2 / 2 (100%)** |                                      22 | [`05-sidecar-cli-services-mobile-sdk-docs-scripts.md`](./05-sidecar-cli-services-mobile-sdk-docs-scripts.md)                 |
| 移动端原生与脚本（`mobile/{ios,android,scripts}`）                                                                 |          3 |     **3 / 3 (100%)** |        35（5 Swift + 17 Java + 13 MJS） | [`05-sidecar-cli-services-mobile-sdk-docs-scripts.md`](./05-sidecar-cli-services-mobile-sdk-docs-scripts.md)                 |
| 插件 SDK（`plugin-sdk/{python,wit}`）                                                                              |          2 |     **2 / 2 (100%)** |                 22（21 Python + 1 WIT） | [`05-sidecar-cli-services-mobile-sdk-docs-scripts.md`](./05-sidecar-cli-services-mobile-sdk-docs-scripts.md)                 |
| 文档站应用（`docs/{app,components,lib}`）                                                                          |          3 |     **3 / 3 (100%)** |                                      46 | [`05-sidecar-cli-services-mobile-sdk-docs-scripts.md`](./05-sidecar-cli-services-mobile-sdk-docs-scripts.md)                 |
| 仓库自动化脚本（`scripts/*`）                                                                                      |         17 |   **17 / 17 (100%)** |                                     315 | [`05-sidecar-cli-services-mobile-sdk-docs-scripts.md`](./05-sidecar-cli-services-mobile-sdk-docs-scripts.md)                 |
| **全仓合计**                                                                                                       |    **531** | **531 / 531 (100%)** |                              **16,244** | **8 份文档（本总览 + 7 分册）**                                                                                              |

> **排除与严格去噪说明**：
>
> - 已排除：`components/ui/`、`components/ai-elements/`（vendored）、`plugins/`（冻结上游镜像）、`vendor/`、`*.test.*` / `*.spec.*` / `*.stories.*` / `*.d.ts` / Rust `#[cfg(test)]` 模块、`lib/modules/generated/`、`components/modules/generated/`、`generated/`、`docs/.source/`、`sidecar/{cognia-mcp,a2ui-mcp}.mjs`（打包产物）、`packages/plugin-contract/contract/ide-manifest-validator.generated.cjs`（生成验证器）、`packages/agent-host-darwin-arm64/bin/`（本地未跟踪暂存产物）、`crates/cognia-plugin-template/src/bindings.rs`（`wit-bindgen` 生成绑定）、以及全部 715 个纯 `export * from` / `export { ... } from` re-export 兼容转发垫片。
> - 已剔除噪声：5–6 行监听器 `Set.add/delete` 订阅模板（`subscribe*`）、测试依赖注入桩（`__set*ForTests`）、以及 Rust 全局 `LazyLock<Mutex<HashMap<...>>>` 静态声明。

---

## 二、总体发现：五大系统性重复实现根源

全仓 AST 与人工核验共识别出 **390 组精确克隆（Type-1）**、**139 组变量重命名结构克隆（Type-2）**、**1,915 对近似克隆（Type-3，Jaccard ≥ 0.72）**、**256 组跨/同模块重复类型定义**、**44 组重复数据查找表**（TS/JS 侧），以及 **140 组精确克隆**、**10 组结构克隆**、**224 对近似克隆**、**42 组重复 Struct**（Rust 侧）。核心问题高度集中在五个架构根源：

### 1. 安全策略与风控逻辑的多份手工副本（最高漂移风险 — P0）

1. **SSRF / 内网与回环地址判定绕过 `@cognia/network-guard`（16+ 处独立实现）**：
   - 规范所有者：`packages/network-guard/src/host.ts`（显式声明为全仓唯一 SSRF 判定源）。
   - 绕过重实现：`lib/mcp/policy.ts:120-127`（`parseIpv4` / `isPrivateHostname`）、`sidecar/src/platform/net/egress-guard.ts:18-26`（`parseIpv4` / `isPrivateOrReservedHost`）、`sidecar/src/platform/net/ip.ts:18`（**同目录下第二套 `parseIpv4`**）、`lib/network/proxy-config.ts:105`、`lib/integrations/webhook-url.ts:19-34`、`lib/twin/ingest/url-fetcher.ts:69`、`lib/connectivity/{local-ip,loopback-hostname}.ts`、`lib/browser/protocol.ts:331,395`、`lib/ai/eval/provider-locality.ts:3`、`lib/external-services/openapi/compiler.ts:323`、`lib/placement/machine-bound.ts:173`、`packages/provider-core/src/providers/catalog-runtime-resolver.ts:109`、`packages/companion-client/src/browser-enrollment-payload.ts:131`、`cli/src/x/gateway-connect.ts:140`、`services/workspace-runtime/src/browser-service.mjs:632`。
2. **PII / 密钥 / 银行卡 Luhn 校验 4 套并行实现（已发生漂移）**：
   - 规范所有者：`packages/redact/src/index.ts:135,138,433,879,889`（`BANK_CARD_CANDIDATE_RE`, `JWT_RE`, `luhn`, `isTextLikeMediaType`）。
   - 手工复制：`lib/gateway/runtime-bridge.ts:65-105,264`（整套密钥/SSN/身份证/IP/银行卡正则 + `passesLuhnDigits` + `isTextLikeMediaType`）、`lib/integrations/action-runner.ts:290-340`（另一套已与 gateway 漂移的密钥/PII 正则 + `passesLuhn` + `isPaymentCardDigits`）、`hooks/builtin/pii-safety-guard.mjs:54`（`luhnValid`）、`lib/security/redact-credentials.ts:34`（`JWT_PATTERN`）。
3. **受保护凭证路径黑名单 4 进程手工镜像（曾发生线上漂移）**：
   - `crates/cognia-exec-sandbox/src/protected.rs` ↔ `sidecar/src/platform/fs/secret-paths.ts:18-59` ↔ `packages/plugin-sdk/src/api/cli-tool.ts:101-139` ↔ `cli/src/agent/tool-host/policy.ts`。其中 `secret-paths.ts` 注释已明确记录历史上 CLI 独有 `.cognia` 而 sidecar 独有 `.gpg`/`.config/gcloud` 的安全漂移。
4. **Shell 权限解析与交互命令分类器无门禁手工镜像（已漂移）**：
   - `lib/ai/agent/execution/permissions/interactive-command.ts`（366 行）↔ `sidecar/src/policy/shell/interactive.ts`（442 行，8 张数据表与 9 个核心分类函数重复，已发生行数与逻辑漂移）。
   - `packages/plugin-contract/src/lib/claude/permissions/{command-parse,ruleset}.ts` ↔ `sidecar/src/policy/shell/segments.ts` & `sidecar/src/policy/permission/resolver.ts`（`splitTopLevel`, `extractSubstitutions`, `matchParen`, `readAnsiCQuote`, `globToRegExp`, `matchGlob`, `cachedRegex` 全量手工搬运；而同目录的 `gh-command.generated.ts` 已有代码生成脚本，说明此路径本可统一生成）。
5. **Rust 侧安全常量与密码学原语重复**：
   - `FORBIDDEN_EXTERNAL_URL_SCHEMES`（125 tokens）在 `crates/cognia-cli/src/commands/lint/rules.rs:974` 与 `crates/cognia-plugin-runtime/src/api_bridge.rs:2296` 逐字重复。
   - `constant_time_eq` 在 `crates/cognia-companion/src/middleware.rs:168` 与 `crates/cognia-ops-controller/src/agent_gateway.rs:223` 重复手写（尽管 workspace 已引入 `subtle` crate）。
   - 危险环境变量清洗正则 `DANGEROUS_ENV` / `INJECTED_ENV` 在 `cli/src/runtime/external/launch-environment.ts:25` 与 `sidecar/src/platform/process/exec.ts:56` 重复。

### 2. 已有规范基础设施被大规模绕过（TS & Rust 基础工具泛滥 — P1）

| 工具能力                                                | 仓库已有规范所有者                                                             | 实测重复实现规模                                                                                                |
| ------------------------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Base64 / Base64Url 编解码                               | `packages/plugin-contract/src/lib/share/encoding.ts` / `lib/share/encoding.ts` | **85 处实现横跨 49 个模块**（`decodeBase64` x21, `bytesToBase64` x17, `base64ToBytes` x15 等）                  |
| 错误文本提取                                            | `@cognia/diagnostics` / `lib/error/` / `sidecar/src/shared/errors.ts`          | **105 处实现横跨 55 个模块**（`messageOf` x33, `errorMessage` x31, `errorText` x22, `toErrorMessage` x5 等）    |
| Plain Object / Record 类型守卫                          | 无统一基础导出                                                                 | **244 处实现**（`isRecord` x113 横跨 51 模块，`record` x53，`object` x32，`isPlainObject` x22，`asRecord` x21） |
| 字节大小格式化                                          | 无统一基础导出（`lib/storage/` 内部竟有 2 份）                                 | **26 处实现横跨 20 个模块**（`formatBytes` / `formatFileSize` / `formatByteSize` / `humanSize`）                |
| 时长格式化                                              | `lib/utils/index.ts:22`（`formatDurationShort`）                               | **28 处实现横跨 23 个模块**（`formatDuration` / `formatElapsed` / `formatDurationMs` / `formatLatency`）        |
| 相对时间 / 时间戳格式化                                 | `packages/time/src/relative.ts`（`formatRelative`）                            | **20+ 处独立实现**（`formatRelativeTime` / `formatTimestamp` / `relativeTime`）                                 |
| SHA-256 哈希与 WebCrypto 封装                           | `lib/utils/hash.ts`（`sha256*`）                                               | **18+ 处 `sha256Hex`** + **7 处 `getSubtle`** + **5 处 `toBufferSource`** + **5 处 `randomBytes`**              |
| Canonical / Stable JSON                                 | `lib/utils/stable-json.ts`（`stableJson`）                                     | **14+ 处**（`canonicalJson` / `stableStringify` / `stableKey` / `valueKey` / `stableValue`）                    |
| `withTimeout` / `Semaphore` / `extractJson` / `backoff` | `packages/primitives/src/*`（`@cognia/primitives`）                            | **7 处手写 `withTimeout`** + **3 处 `Semaphore`** + **1 处 `extractJson`** + **6+ 处 `backoff*`**               |
| Tauri 环境判定（`__TAURI_INTERNALS__`）                 | `lib/platform/detect.ts`（`isTauri`）                                          | **10+ 处直接检测或重定义 `isTauri()`**（含 3 个 `packages/*/runtime-adapters.ts`）                              |
| HTML/XML/CSV 转义                                       | 无统一基础导出                                                                 | **10 处 `escapeHtml`/`escapeXml`** + **4 处 `csvEscape`/`escapeCsv`**                                           |
| Rust 原子文件写入                                       | `crates/cognia-core/src/fs_atomic.rs`                                          | **10 处手写 `atomic_write` / `write_atomically` 横跨 9 个 Crate** + `private_file` 重复                         |
| Rust Unix 时间戳（`now_ms` / `unix_time_secs`）         | 无统一 foundation helper                                                       | **48 处实现横跨 28 个 Rust Crate/模块**                                                                         |
| Rust SHA-256 / 回环检测 / SQLite Checkpoint             | `crates/cognia-core` / `crates/cognia-net`                                     | **14 处 `sha256*`** + **9 处 `is_loopback*`** + **8 处 `checkpoint_truncate`**                                  |

### 3. 包提取遗留与跨层协议类型“影子拷贝”（P1）

在将 `lib/` 与 `types/` 抽离至 `packages/*`、并将桌面逻辑抽离至 `crates/*` 与 `sidecar/` 的演进中，留下了大量**双份甚至三份完整类型/表/注册表定义**：

- **文档类型 3 份副本**：`types/document/document.ts`（~500 行完整复制）↔ `packages/document/src/types.ts` ↔ `packages/document/src/parsers/{markdown,office,pdf,html,csv,code}-parser.ts`（解析器内部再次内联定义同名接口）。
- **Protocol Adapter 300 行类型复制**：`packages/plugin-contract/src/types/plugin/plugin-protocol-adapter.ts` ↔ `packages/provider-core/src/providers/protocol-adapter-registry.ts`（17 个 `OpenAiCompatibleVariant*` / `CodeAdapter*` 接口逐字复制）。
- **RAG / Provider-Routing / Vector / Document 运行时适配器三向重复**：`DEFAULT_MODEL_CONTEXT_LIMITS`（47 行表）与 `getModelContextLimits`（21 行）在 `provider-routing` 与 `rag` 逐字重复；`StorageBackendReadiness*` 与 `updateStorageBackendReadiness` 在 `rag` 与 `vector` 重复；`getDocumentLogger`/`getRAGLogger` 与 `isTauri` 在 `document`/`rag`/`provider-core`/`vector` 重复。
- **`plugin-contract` ↔ `plugin-sdk` / `agent-trace` / `provider-routing` / `components/a2ui`**：`plugin-points.ts` 74 行扩展点表复制到 `plugin-sdk/src/extensions/index.ts`；33 字段 `AgentTraceSpan` 双份镜像；`ToolRouteRecord` 双份镜像；17 个 `A2UI*Component` 接口在组件文件中重复声明。
- **跨进程线缆镜像（Frontend ↔ Sidecar / CLI / Rust）**：`AiSdkStreamPart`/`AiStreamEvent`（35 字段）+ `mergeMessageMetadata`；`vscode-ext-host` ↔ `lib/plugin/vscode-shim` 7 组线缆类型；`cli/src/agent/console-encoding.ts` ↔ `sidecar/src/platform/process/console-decode.ts` 整套 Windows 控制台编码表；`cli/src/mcp/oauth-callback-server.ts` ↔ `sidecar/src/mcp/oauth/callback.ts`；`cognia-exec-sandbox` ↔ `cognia-sandbox-runner` 整套 Windows 进程句柄/管道/请求响应 DTO。

### 4. 同类适配器与插件/节点家族的模块内复制粘贴（P1–P2）

- **`connectors`（全前端最高分，score=370）**：`lib/skills/built-in/lark/{base,sheets,task,wiki,doc}.ts` 将 51–60 行的 `mk()` 工厂复制 **5 次**；`lib/connectors/adapters/lark/{mermaid-diagram,workflow-dag-image}.ts` 重复整套 SVG→PNG 光栅化与 XML 转义；`hitl/workflow-{approval,fanout}-handler.ts` 重复 `pushOutboundText` 与回调处理；5 个 IM 适配器的 `capability.ts` 与 2 个 `transport-webhook.ts` 大段雷同。
- **`mcp`（52 文件含 18 对模块内近似克隆）**：`lib/mcp/config-adapters/{claude-code,claude-desktop,cline,cognia,cursor,gemini,roo-code,vscode,windsurf}.ts` 9 个 JSON 配置适配器高度重复 `parse()` 与 `project()`。
- **`vscode-compat`**：`lib/plugin/vscode-shim/*-handlers.ts` 跨 10 个 handler 文件复制 `owned()`（10 份）、`object()`（6 份）、`requiredString()`（6 份）、`requirePermission()`（3 份）。
- **`workflow`**：`executor-support.ts` 重复 7 个等价 `clamp*Limit`；5 个节点目录重复 `str()`/`int()`；`workspacePrimaryRoot`、`affectedNodeIdsFromOps`、`originalTriggerOf`/`triggerFromRun` 等在多处逐字重复。
- **`packages/agent-*` 外部智能体适配器家族**：`agent-crush` ↔ `agent-rovo` ↔ `agent-codebuff` ↔ `agent-continue` ↔ `agent-aider` 重复 `disconnect`/`persist`/`closeSession`/`resumeSession`/`instructions`/`fromConfig`/`endpoint`/`rejectUnsupported`；`agent-opencode` 内部 `client.ts`（v1）与 `v2-client.ts`（v2）重复 `EventQueue` 与 `getSessionOperationCapabilities`。
- **Rust 多后端重复**：`cognia-codeserver`（`process.rs` ↔ `remote.rs` ↔ `relay.rs` 6 组大段精确克隆）、`cognia-automation`（`atspi/mod.rs` ↔ `ax/mod.rs` 8 组精确/近似克隆）、`cognia-scheduling`（`linux/macos/windows.rs` `task_from_input` 与 `get_trigger_capabilities` 3 份副本）、`cognia-vector`（5 个向量后端 `translate_filter` / `truncate` / `delete_collection` / `health_check` 高度重复）、`src-tauri/src/` 浮动面板（`fleet/island_window` ↔ `usage_dock` ↔ `tray/panel` ↔ `chat_copilot`）与 `browser/embedded.rs` 7 个近似 IPC 命令壳。

### 5. UI 组件、移动端/桌面端双写与二轮深度块/语义重复（P0–P2）

- **二轮深度扫描新增高危发现与已实测 Bug（详见[分册 06](./06-deep-scan-blocks-nested-hooks-mobile-semantic.md)）**：
  - **P0 真实漏修 Bug**：`hooks/chat/use-sdk-session-capabilities.ts` 复制自 `hooks/chat/use-sdk-context-usage.ts`（74% 包含度），后者已改用 `useSessionStatus(sessionId)` 并补充 `hostSessionControls` 避免非 Claude 宿主每轮 503，前者遗漏。
  - **P1 语义级双轨漂移**：`lib/session-import/adapters/oh-my-pi.ts`（1,119L，OMP `18.22.2`）与 `packages/agent-omp/src/history.ts`（757L，OMP `18.6.1`）双轨解析同一 OMP JSONL DAG 格式（已差 16 个次版本）；`lib/data/importers/{chatgpt,claude,gemini}-import.ts` 与 `lib/retrieval/ingest/importers/chat-export/{chatgpt,claude,gemini}.ts` 三厂商双套导入器且 Gemini 已分叉；`lib/{twin,knowledge-base,project-knowledge}/ingest/persist.ts` 三轨并行 ~830 行持久化管线。
  - **P1 函数内超大块克隆与嵌套闭包克隆**：`crates/cognia-gateway/src/server.rs` 同文件内 3 套上游转发/账本/重试循环共 ~350 行重复（单块最长 125 行）；`crates/cognia-companion-rpc/src/rpc.rs` 与 6 个子模块重复 ~290 行 RPC 命令白名单；`crates/cognia-bootstrap-agent/src/{config,tools}.rs` 重复 22 项危险环境变量黑名单；`cli/src/agent/rpc/runtime-service.ts` 与 `packages/agent/src/rpc/protocol.ts` 重复 68 行 RPC 方法表；`packages/router-fusion/src/workflows/{delegate,panel}.ts` 精确复制 35 行嵌套函数 `callForJson`。
- **高价值重复 UI 组件与移动/桌面双写**：106 行 `ItemMultiSelect`（`components/agents/editor/character-editor.tsx` ↔ `components/settings/presets/editor-sections/tools-section.tsx`）、28 行 `UsageRow`（`components/mobile/me/account-card.tsx` ↔ `components/settings/account/account-overview-section.tsx`）、16 行 `JsonPrimitive`（`components/logging/log-detail-panel.tsx` ↔ `components/shared/json-tree.tsx`）、5 个完全同构的 Settings `*Nav` 组件、8 个 IM 渠道配置弹窗表单的大段重复区块、3 个重复 `ToggleRow` 卡片、3 个重复 Sandbox 卡片、4 个重复 `useIsClient` Hook、6 个重复 `toErrorMessage`；以及 **31 对移动端/桌面端高重叠视图**（如 `app/(app)/me/scheduler/page.tsx` ↔ `app/(app)/scheduler/route-body.tsx` ~130 行拷贝、`components/mobile/shell/mobile-channel-list.tsx` ↔ `components/desktop/channel-list.tsx` 174 共享稀有行、`components/mobile/notifications/notification-feed-mobile.tsx` ↔ `components/notifications/notification-center.tsx` 54.4% 包含度、`components/mobile/automation/mobile-consent-sheet.tsx` ↔ `components/automation/consent-overlay.tsx` 53.5% 包含度）。
- **CLI 与脚本重复**：`cli/src/` 中 `defaultFs` 重复 7 次（异步 4 份 + 同步 3 份）、`defaultReadFile`/`readIfPresent` 重复 9 次；`scripts/` 中 `parseArgs` 精确复制 10 次、`diffAgainstBaseline` / `readBaseline` / `writeBaseline` 在门禁脚本间复制；`plugin-sdk/python` 中 `_require` 复制 7 次；`mobile/android` 中 `writeAtomically` 复制 2 次且已出现 fsync 语义漂移。

---

## 三、明确区分：刻意保留 / 已受门禁保护的镜像（非意外拷贝）

以下重复经源码核验属于**有明确架构边界、已由代码生成或一致性测试锁死**的副本，记录备查但不应盲目删除：

1. **`sidecar/src/policy/shell/gh-command.generated.ts` ↔ `packages/plugin-contract/src/lib/claude/permissions/gh-command.ts`**：由 `scripts/build/gen-sidecar-gh-command.mjs` 自动生成（ADR-0197 隔离约束）。
2. **`lib/ai/chat/usage-normalize.ts` ↔ `sidecar/src/providers/usage-normalize.ts`**：因 sidecar 无法导入 `lib/` 而保留，已由 `lib/ai/chat/usage-normalize.parity.test.ts` 双端矩阵测试锁死。
3. **`packages/web-search/src/generation-seam.ts` ↔ `packages/provider-embedding/src/generation-seam.ts`**：因 `web-search` 保持零内部包依赖而显式保留结构副本，已由 `generation-seam.test.ts` 锁定一致。
4. **WIT 合约镜像**（`src-tauri/wit/cognia-plugin.wit`、`plugin-sdk/wit/`、`packages/plugin-sdk/wit/`、`crates/cognia-plugin-template/wit/world.wit`）：由 `scripts/gates/check-plugin-sdk-wit.mjs` 与 `scripts/sync/sync-plugin-sdk-wit.mjs` 统一门禁同步。
5. **`crates/cognia-plugin-runtime/frozen/v0_1/since_v0_1.rs` ↔ `src/wasm/wit/since_v0_2.rs`**：刻意冻结的 v0.1 WASM 插件 ABI 兼容层。
6. **`src-tauri/src/companion_api/commands.rs:503`（`companion_unrevoke_device`）**：历史插件 API 名称保留别名（但可改为直接委托给 `companion_resume_device`）。
7. **`app/(app)/*/page.tsx` 与 `route-body.tsx` 壳文件、`app/(public)/error.tsx` ↔ `app/(app)/error.tsx`**：Next.js 静态导出与 `audit:public-entry` 运行时隔离边界要求。

---

## 四、治理优先级建议矩阵

> 完整 16 个可独立交付 PR 的架构合规改造剧本（含精确目标真源、涉及文件与 ADR-0250 / ADR-0196 / ADR-0197 验证门禁）见 **[分册 07 §五](./07-round3-contracts-ipc-zod-ui-and-remediation-playbook.md#五架构合规治理路线图16-个可独立交付-pr-剧本)**。

| 优先级                   | 治理主题                                                  | 代表位置与收益                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **P0（防安全漂移）**     | 收敛 SSRF / PII / 受保护路径 / Shell 策略 / Rust 安全常量 | 统一走 `@cognia/network-guard`、`@cognia/redact`；将 `interactive.ts` / `segments.ts` / `secret-paths.ts` 纳入类似 `gen-sidecar-gh-command.mjs` 的代码生成或 JSON 单源门禁；Rust 侧共享 `FORBIDDEN_EXTERNAL_URL_SCHEMES` 与 `subtle::ConstantTimeEq`。                                                                                                                                     |
| **P1（高维护成本）**     | 清理包提取遗留重复类型与跨包 `runtime-adapters`           | 合并 `types/document/document.ts` 与 `packages/document` 三向重复；消除 `provider-core` 对 `plugin-protocol-adapter.ts` 的 300 行拷贝；合并 `rag`/`provider-routing`/`vector`/`document` 公共上下文窗口与就绪态表。                                                                                                                                                                        |
| **P1（基础工具去重）**   | 统一 TS & Rust 高频基础原语                               | 在 `@cognia/primitives` / `lib/utils` 补齐 `base64`、`formatBytes`、`errorMessage`、`isRecord`、`escapeHtml`/`csvEscape` 并收敛 85+105+244+26 处副本；Rust 侧在 `cognia-core` 统一 `now_ms`/`unix_secs`、`sha256_hex`、`checkpoint_truncate`，并迁移 10 处手写 `atomic_write` 至 `cognia_core::fs_atomic`。                                                                                |
| **P2（模块内重构）**     | 抽离家族适配器公共基座                                    | `lark` 5 个技能的 `mk()` 移入 `_helpers.ts`；`lib/mcp/config-adapters` 抽取通用 JSON MCP 适配器工厂；`vscode-shim/*-handlers.ts` 抽取公共 handler 校验器；`cognia-codeserver` 合并 `process.rs`/`remote.rs`/`relay.rs`；`cognia-automation` 合并 `atspi`/`ax` Enigo 键位映射；`cognia-vector` 合并后端公共方法；`src-tauri` 抽取浮动窗口几何/监视器/配置模块与 `embedded.rs` 命令 helper。 |
| **P3（工程与 UI 整洁）** | 合并重复 UI 组件、CLI `defaultFs` 与脚本 `parseArgs`      | 抽取共享 `ItemMultiSelect`、`UsageRow`、`SettingsSubNav`、`useIsClient`、`JsonPrimitive`；统一 `cli/src/` 同步/异步 `defaultFs`；在 `scripts/` 抽取公共 `parseArgs` 与 baseline diff helper；合并 `plugin-sdk/python` `_require` 与 `mobile/android` `writeAtomically`。                                                                                                                   |
