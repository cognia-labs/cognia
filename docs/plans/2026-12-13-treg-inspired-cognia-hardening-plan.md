# Cognia 工具执行、出站代理与能力路由加固实施计划（借鉴 Treg 架构复查）

日期：2026-12-13  
状态：Proposed（待评审确认后分阶段实施）  
前置调研与证据：

- Treg 一手源码与设计调研：`docs/research/2026-12-13-treg-latest-research.md`
- 3 路 Reviewer Subagent + Statechart 复查：`docs/research/2026-12-13-treg-cognia-statechart-audit.md`
- 既有 Code Mode 评估基线：`docs/research/2026-11-19-cognia-code-mode-readiness.md`

---

## 一、目标与明确不做的事（Scope & Non-Goals）

### 核心目标

在不推翻 Cognia 既有本地优先架构、不增加 Dexie Schema 迁移负担的前提下，分 4 个独立可交付阶段完成以下升级：

1. **安全基线收敛（P0-1）**：把仓内分裂的 4 条出站 HTTP 传输路径收束到同一组安全不变式（每跳 DNS-Pin SSRF 防护、显式重定向与自定义认证头剥离、响应体硬字节上限与总时长上限、复用既有凭证回显脱敏器）。
2. **大工具结果上下文升级（P0-2）**：消除 External MCP 与 AI SDK 执行期无上限旁路、消除 Compaction 截断 JSON 的不可恢复死端，落地跨桌面/Web/Mobile 一致的 **Session ResultArchive + JSON 路径大纲 + `read_tool_result` 按需字段投影**。
3. **外部服务路由智能化与治理矩阵闭环（P1）**：把仓内已有的健康/熔断状态机接到 `lib/external-services/routing.ts`，补齐 `2xx empty` / `2xx upstream_failed` 软失败分类与外部工具单次 `maxCostUsd` 预检；补齐 `8 入口 × 7 门禁` 跨层真相表测试与 `run_code` Stop/Kill-Switch 收敛。
4. **工具发现与生态顺手收益（P2）**：`ToolSearch` 按能力分组与可靠性分桶、MCP 错误恢复提示（`call_template` + 同能力替代）、`McpPreset` 声明式 OAuth 支持（可选收录 Treg 预设），以及 `cognia-cli` 正式 Ed25519 公钥治理。

### 明确不做（Non-Goals）

- **不引入**加密钱包支付（MPP / x402）或多租户转售资金账本（`CreditBlock` / `CallCharge`）。
- **不将 Cognia 服务端做成**代第三方 SaaS 托管终端用户 OAuth 审核的 Managed Auth 平台。
- **不用 QuickJS 替换** Cognia 现有的 OS 级沙箱（`crates/cognia-sidecar/src/code_sandbox.rs` 的 `sandbox-exec` / `bwrap` 隔离更彻底）。
- **不内嵌或再分发** `superdesigndev/treg` 服务端源码（其 Apache 2.0 Additional Terms 明确禁止用于向第三方提供托管/嵌入式服务）。
- **不改动 Dexie Schema**（全 4 个阶段均无需 bump `CURRENT_SCHEMA_VERSION`）。

---

## 二、总览路线图

| 阶段        |  优先级  | 主题                                                  | 触及层                                                                                                                                                             | 独立交付价值                                                                  | 依赖                           |
| ----------- | :------: | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------ |
| **Phase 1** | **P0-1** | 宿主出站代理安全状态机收敛                            | `crates/cognia-net`、`crates/cognia-plugin-runtime`、`src-tauri`、`packages/redact`、`lib/network`、`lib/integrations`、`lib/mcp`、`lib/external-services/openapi` | 堵住 7 处已实锤的出站安全/OOM 缺口，几乎全复用仓内原语                        | 无                             |
| **Phase 2** | **P0-2** | 大 JSON 统一归档、路径大纲与字段投影                  | `sidecar/src/shared/text`、`sidecar/src/tools/{state,middleware,builtin,adapters}`、`sidecar/src/mcp/client`、`sidecar/src/context`                                | 显著降低 MCP/API 大 JSON 烧 Token，彻底消除 Compaction 破 JSON 死端，三端统一 | 无（可与 Phase 1 并行）        |
| **Phase 3** |  **P1**  | 外部服务路由健康化 + 跨入口策略矩阵闭环               | `lib/external-services`、`lib/policy`、`sidecar/src/tools/builtin/run-code`、`scripts/gates`                                                                       | 连通 3 套孤立健康状态机，支持按有效命中瀑布流，防策略跨入口漏格               | Phase 1（共享软失败/预算边界） |
| **Phase 4** |  **P2**  | `ToolSearch` 分组与错误恢复 + OAuth Preset + CLI 公钥 | `sidecar/src/tools/adapters`、`lib/mcp`、`i18n/messages`、`crates/cognia-cli`、`lib/plugin/eval`                                                                   | 提升多 MCP 召回与自愈率，一键接入 OAuth MCP（含可选 Treg），激活 CLI 验签     | Phase 2 / 3（可选）            |

---

## 三、Phase 1（P0-1）：宿主出站代理安全状态机收敛

> **设计原则**：遵守 ADR-0196（Rust 新逻辑下沉到最低层 `foundation` crate `cognia-net`）、ADR-0250（`audit:modules` 跨模块禁私有导入，共享 TS 工具下沉到 `packages/`），并保留企业内网/本地自托管服务（如 GitHub Enterprise / 本地 Ollama / 明确开启 `allowPrivateNetwork` 的配置）的显式白名单通道，绝不静默放行、也不误伤合法内网配置。

### WP 1.1：统一 `crates/cognia-net` 的受保护 HTTP 传输状态机

- **现状问题**：`guarded_http.rs` 内 `send`（`block_private == true`）与 `send_with_checked_redirects` 分裂，导致：
  - `api_bridge.rs:1740-1825`（插件 `network:fetch` / `network:download`）走 `send_with_checked_redirects`：有 `authorize_hop` 和 `strip_credential_headers`，但**无 DNS Pin / 无私网拦截 / 无响应体上限 / `timeout_ms: None`**；
  - `proxy_http_request` 在 `block_private != true` 时走 `guarded_http.rs:469` 短路：无 DNS Pin、reqwest 默认跟 3xx 且不剥离非 Bearer 认证头、跳过外层 `tokio::time::timeout`（`commands.rs:551-557`）。
- **改造内容**：
  1. 在 `crates/cognia-net/src/guarded_http.rs` 新增统一的 **`send_guarded`** 配置结构与状态机（合并 `CheckedHost::resolve` 每跳 DNS 校验与 IP 钉住 + 可选 `authorize_hop` 回调 + 跨源 `strip_credential_headers` + 显式 `redirect` 策略 + `dns_timeout`），`send` 和 `send_with_checked_redirects` 收口为它的薄封装。
  2. 在 `crates/cognia-net/src/http_client.rs` 为 `HttpRequest` 增加 `max_response_bytes: Option<usize>` 与 `block_private: bool`（默认 `true`，仅显式配置允许内网时为 `false`），并将 `read_response(resp, max_bytes)` 复用 `http_download::read_bounded_response`，设置合理默认上限（如 `network:fetch` 默认 **16 MiB**、默认总超时 **30s**；`network:download` 默认 **64 MiB**、总超时 **120s**，可按 manifest/策略显式放宽）。
  3. 更新 `crates/cognia-plugin-runtime/src/api_bridge.rs`：`network:fetch` 和 `network:download` 均切换至统一的 DNS-pinned + hop-authorized + bounded-body + total-timeout 路径。
  4. 更新 `src-tauri/src/proxy_config/commands.rs`：所有 `proxy_http_request` 请求（无论 `block_private` 与否）统一包一层外层总 `tokio::time::timeout`；明确将 `block_private` 的默认值策略显式化，避免调用方漏传导致静默退化。
- **Co-located 单元测试**：
  - `crates/cognia-net/src/guarded_http.rs`（`#[cfg(test)]`）：DNS 解析到 `127.0.0.1` / `10.x` / `169.254.169.254` 被拒；同域/跨源 302 跳转重检 DNS + `authorize_hop` + 剥离 `X-Api-Key`/`X-Auth-Token`；超 `max_response_bytes` 立即中断流；慢速滴流响应触发外层总超时。
  - `crates/cognia-plugin-runtime/src/api_bridge.rs`（`#[cfg(test)]`）：`network:fetch` 与 `network:download` 的私网拒绝与响应体上限回归测试。

### WP 1.2：收紧 `ctx.integrations` 与 Web/Mobile `browserFetch` 边界

- **改造内容**：
  1. **`lib/integrations/action-runner.ts`（`defaultAuthenticatedRequest:1029-1034`）**：
     - 显式传 `redirect: "manual"`（与 `openapi/runtime.ts:123` 对齐，3xx 不自动透传凭证到未知源；若特定 connector 需要跟随同源重定向，由显式白名单策略处理）；
     - 显式传 `blockPrivateHosts: !isExplicitPrivateEnterpriseOrigin(accountOrigin)`（公共 SaaS 一律 `true`，仅用户显式配置的私网企业部署 origin 走受审豁免）；
     - 显式传 `maxResponseBytes`（默认 **8 MiB**，避免 64 MiB base64 IPC 打爆 WebView）与 `timeout`（默认 **30_000 ms**）。
  2. **`lib/network/proxy-fetch.ts`（`browserFetch:276-298`）**：
     - 不再丢弃 `maxResponseBytes`（去掉 `void _maxResponseBytes`）：当提供 `maxResponseBytes` 且 `response.body` 支持 `ReadableStream` 时，用有界流包装 `Response`（复用 `packages/web-search/src/bounded-response.ts` 逻辑或抽至 `@cognia/network-guard`），在 `Content-Length` 或累计分片超限时主动 `reader.cancel()` 并抛 `ResponseTooLargeError(maxResponseBytes)`，使 Web / Capacitor 与桌面行为一致。
     - 对 `blockPrivateHosts: true` 在 `browserFetch` 侧先运行 `@cognia/network-guard` 的 `evaluateFetchTarget` 拦截字面私网/元数据地址，并注释清楚浏览器层无法做 DNS Pin 的平台边界（不静默吞参）。
- **Co-located 单元测试**：
  - `lib/network/proxy-fetch.test.ts`：覆盖 `browserFetch` 流式分片超限抛出 `ResponseTooLargeError`、字面私网拒发、超时取消。
  - `lib/integrations/action-runner.test.ts`：验证 `defaultAuthenticatedRequest` 传入 `redirect: "manual"`、`blockPrivateHosts`、`maxResponseBytes` 以及 3xx 拒绝行为。

### WP 1.3：抽出共享凭证回显脱敏器并覆盖 `ctx.integrations` / MCP / OpenAPI

- **现状问题**：`lib/plugin/api/network-credentials.ts:88-291` 已经写了高质量的多编码回显脱敏器，但困在 `plugin` 模块内部，无法被 `integrations` / `mcp` / `external-services` 合法引用（`audit:modules` G3 禁止跨模块引私有文件）。
- **改造内容**：
  1. 在 **`packages/redact/src/credential-echo.ts`**（随 `@cognia/redact` 导出，构建后执行 `pnpm build:packages`）抽出无框架依赖的纯模块 `createCredentialEchoScrubber(secrets: Iterable<string>)`：
     - 保留 `network-credentials.ts` 既有的全部编码变体（raw、JSON 转义、`\/`、`\uXXXX`、`encodeURIComponent`、`encodeURI`、`URLSearchParams`、base64、base64url、大小写 `%XX`、最小长度 ≥8 阈值防误伤）；
     - 额外增加 **URL query token 专项清洗**（如 `access_token=...`、`api_key=...` 在 Meta Graph API `paging.next`/`previous` 中的脱敏）；
     - 提供 `scrubText`、`scrubHeaders`、`scrubJson`、`scrubBinary`、`scrubError` 五个幂等方法。
  2. `lib/plugin/api/network-credentials.ts` 改为调用 `@cognia/redact` 的共享实现（消除重复代码，保持行为 100% 兼容）。
  3. **`lib/integrations/action-runner.ts`**：在 `defaultAuthenticatedRequest` 拿到 `response` 和异常分支中，用当次注入的 `credential.accessToken`（及 `refreshToken` 如有）对 `responseHeaders`、错误体、JSON/文本响应体以及抛出的 `Error` 做回显脱敏后再返回。
  4. **`lib/mcp/transport.ts`**：对 HTTP/SSE MCP 静态注入的认证头密钥（`resolveMcpSecrets` 产物），在传输层错误与异常日志路径做回显脱敏。
  5. **`lib/external-services/openapi/compiler.ts` & `runtime.ts`**：
     - 在 `compiler.ts` 解析 `parametersSchema` 时自动剔除与 `securitySchemes` 重名的 header/cookie 参数以及 hop-by-hop / 转发控制头（`host`、`connection`、`transfer-encoding`、`te`、`x-forwarded-*`、`forwarded`、`via`、`cf-*`）；
     - 在 `runtime.ts` 运行期双重校验拒绝上述头及常见认证头（复用 `isCredentialHeader` 同口径：包含 `api-key`、`auth-token`、`authorization`、`proxy-authorization` 等）。
- **Co-located 单元测试**：
  - `packages/redact/src/credential-echo.test.ts`（含所有编码变体、Graph API `paging.next`、短字符串不误伤、`Error`/`DOMException`）。
  - `lib/integrations/action-runner.test.ts`（上游 4xx/5xx 与 2xx 回显 bearer/custom token 时被掩码）。
  - `lib/external-services/openapi/compiler.test.ts` & `runtime.test.ts`。

### Phase 1 验收门禁

```bash
pnpm build:packages
cargo test -p cognia-net
cargo test -p cognia-plugin-runtime
cargo test --manifest-path src-tauri/Cargo.toml proxy_config
pnpm test -- packages/redact/src/credential-echo.test.ts lib/plugin/api/network-credentials.test.ts lib/network/proxy-fetch.test.ts lib/integrations/action-runner.test.ts lib/external-services/openapi/
pnpm audit:rust-architecture && pnpm audit:modules && pnpm audit:network-egress && pnpm audit:colocated-tests
```

---

## 四、Phase 2（P0-2）：大 JSON 统一归档、路径大纲与按需字段投影

> **设计原则**：严格遵守 ADR-0197（`sidecar/src/` 分层、erasable `.ts`、相对路径拼写 `.ts`、`import type`）。纯算法放 `shared/`，状态放 `tools/state/`，避免任何 `claude-agent-sdk` ↔ `ai-sdk` 横向耦合；天然兼容桌面、Web、Mobile（归档 ID 逻辑不暴露也不依赖本地文件系统路径）。

### WP 2.1：纯算法层 `sidecar/src/shared/text/json-outline.ts`

借鉴 Treg `src/treg/jsonshape.py` 的防 DoS 工程约束，编写零外部依赖纯模块：

- **`buildJsonOutline(value: unknown, opts?)`**：
  - 按估算紧凑 UTF-8 字节数聚合所有路径（数组元素合并为 `[]`，特殊键名用 `["key"]` 记法，如 `items[].metadata.tags[]`、`["@graph"][]["og:title"]`）；
  - 硬约束防 DoS：最大递归深度 **4 层**、最多追踪 **4,096** 个 `(path, type)` 组合、最多遍历 **100,000** 节点、跳过长度 **>120** 字符的路径；
  - 输出根结构摘要（对象键数 / 数组长度 + 估算总字节）与按字节降序的 **Top 40 路径**，整段大纲严格控制在 **≤3 KiB**；超遍历上限时返回 `null` 优雅降级。
- **`projectJsonFields(value: unknown, opts: { fields?: string[]; maxItems?: number; offset?: number; maxChars?: number })`**：
  - 支持从大纲路径直接投影子集（例如 `fields: ["items[].id", "items[].name"]`）；
  - `maxItems`（`1..500`）限制任意数组保留条数，支持 `offset` + `maxChars` 字符级分页并输出 `nextOffset`；
  - 始终返回合法 JSON 或明确标注的分页片段，并附上实际裁剪统计。
- **Co-located 测试**：`sidecar/src/shared/text/json-outline.test.ts`（深嵌套、超大数组、循环/超节点数 DoS 防护、含特殊字符键名、多维数组 `matrix[][]`、CJK 多字节 UTF-8 预算、投影 + 分页往返）。

### WP 2.2：会话级统一 `ToolResultArchive`（`sidecar/src/tools/state/result-archive.ts`）

- 与既有 `bash-spill.ts`、`read-tracker.ts` 并列，位于 `sidecar/src/tools/state/`：
  - **作用域隔离**：每个 `sessionId` 独立实例（随 session 销毁清空），绝不跨会话/跨账号泄漏；
  - **容量与内存有界**：单条上限（如 8 MiB，超限记录 `retainedBytes`）、单会话总容量 LRU 上限（如 32 MiB / 最多 64 条）；桌面端大条目可选落会话隔离临时目录释放堆内存，Web/Mobile 保持有界内存存储；
  - **脱敏边界**：写入前遵循工具输出本身已完成的安全/凭证脱敏，绝不归档未脱敏私密凭证；
  - **ID 契约**：签发稳定不透明 `resultId`（如 `res_<short_id>`），记录 `{ resultId, toolName, createdAt, contentType: "json" | "text", totalChars, parsedHint }`。
- **Co-located 测试**：`sidecar/src/tools/state/result-archive.test.ts`（LRU 淘汰、单条超限、跨 session 隔离、销毁清理）。

### WP 2.3：统一执行期与 Compaction 期 Cap（补齐 External MCP & AI SDK 两条旁路）

- **改造 4 处衔接点**：
  1. **`sidecar/src/tools/middleware/result-cap.ts`**：升级 `capToolCallResult` 接受可选 `archive?: ToolResultArchive` + `toolName`：
     - 保持 `verification_batch` 专用裁剪（`capStructuredToolText`）和 `bash` 首行 recoverable ref（`keepRecoverableRefs`）不变；
     - 对其他超阈值文本：若检测到合法 JSON 对象/数组且提供 `archive`，存入归档并生成 **「元数据头（`resultId` / `totalChars` / `toolName`）+ `buildJsonOutline` 路径大纲 + 精简样本预览 + `read_tool_result` 调用提示」**；非 JSON 超长文本同样入档并返回首尾预览 + `resultId`。
  2. **`sidecar/src/mcp/client/tools.ts`（`collectServerTools:599-620`）**：在 `wrapMcpToolWithGate` 外层接入统一的执行期 `ResultCap + Archive`，彻底堵住 **External MCP 无上限直进上下文** 的旁路（GAP-B）。
  3. **`sidecar/src/tools/adapters/ai-sdk.ts`**：在 AI SDK 工具执行返回 `toModelOutput` 之前接入同一套执行期 `ResultCap + Archive`（GAP-A），两轨（Claude Agent SDK & AI SDK）对齐同一配置 `maxToolResultTokens`。
  4. **`sidecar/src/context/tool-result-cap.ts`（`capOutput:66-72`）**：Compaction 裁剪 `json` / `error-json` 时，先尝试保留既有 `resultId` 或生成 `buildJsonOutline`（`context/` 允许直接导入 `shared/`，符合 ADR-0197），避免直接把 JSON 截碎成毫无结构信息的非法文本死端。

### WP 2.4：新增内置只读工具 `read_tool_result`

- **位置**：`sidecar/src/tools/builtin/core-files/read-tool-result.ts`（或独立分类 `sidecar/src/tools/builtin/tool-results/`，仅依赖 `tools/kernel/` 与 `tools/state/`，满足 `sidecar-architecture.json` `withinLayer` 规则）。
- **参数 Schema**：
  - `resultId: string`（必填）
  - `fields?: string[]`（从大纲复制的路径列表，最多 20 条）
  - `maxItems?: number`（`1..500`，每个数组上限）
  - `offset?: number`（字符偏移，默认 `0`）
  - `maxChars?: number`（单页字符数，默认 `8000`，上限 `32000`）
- **安全与权限**：
  - 标记为 `readOnly` / `programmaticReadOnly: true`（未来也可无缝供 `run_code` 使用）；
  - 严格校验 `resultId` 属于当前会话；未命中或已淘汰返回清晰结构化提示（不抛未捕获异常）。
- **i18n 与工具注册**：若在 UI 工具设置面板展示该内置工具，同步在 `lib/settings/builtin-tools-data.json` 与 `i18n/messages/{en,zh-CN}/**` 增加文案并执行 `pnpm i18n:build && pnpm i18n:build:check`。

### Phase 2 验收门禁

```bash
pnpm sidecar:typecheck
pnpm audit:sidecar-architecture
pnpm sidecar:test
pnpm test -- sidecar/src/shared/text/json-outline.test.ts sidecar/src/tools/state/result-archive.test.ts sidecar/src/tools/middleware/result-cap.test.ts sidecar/src/context/tool-result-cap.test.ts
pnpm audit:colocated-tests && pnpm i18n:build:check && pnpm lint:i18n
```

---

## 五、Phase 3（P1）：外部服务路由健康化 & 跨入口策略矩阵闭环

### WP 3.1：把现有健康状态机连通到 `lib/external-services/routing.ts`

- **现状问题**：`routing.ts:26-79` 与仓内 3 套健康状态机（`ProviderHealth`、`BreakerRegistry`、`integrationAccounts.health`）完全失联。
- **改造内容**：
  1. 在 `lib/external-services/health-adapter.ts` 定义轻量的只读接口 `ExternalProviderHealthSnapshot`（`{ circuit: "closed" | "half-open" | "open"; accountHealth?: "healthy" | "degraded" | "revoked"; avgLatencyMs?: number; okRate?: number }`），并提供从 `ProviderHealth`、`BreakerRegistry`、`integrationAccounts.health` 聚合读取的适配器——**不造第 4 套熔断器**。
  2. 升级 `resolveCapabilityRoute`（向后兼容原签名，新增可选 `healthByProvider`）：
     - 自动跳过 `circuit === "open"` 或 `accountHealth === "revoked"` 的候选（除非是用户显式 `preferredProviderId` 且标注强制尝试）；
     - 同优先级或启用健康排序时，将 `healthy` + `closed` 排在 `degraded`/`half-open` 之前，并按 `okRate` / `avgLatencyMs` 微调顺序；
     - 返回值新增 `fallbackCandidates: Array<{ providerId: string; capabilityId: string }>`，供执行层瀑布流与错误恢复提示使用。

### WP 3.2：最小能力契约 + `2xx` 软失败分类 + 外部工具单次费用预检

- **改造内容**：
  1. 扩展 `types/external-service.ts` 中的 `ExternalCapability`（纯可选字段，保持存量插件零破坏）：
     - `resultClassifier?: "default" | { emptyPaths?: string[]; errorFlagPath?: string; errorMessagePath?: string }`（或注册可插拔纯函数分类器），将 `2xx` 响应显式分为 `hit` / `empty` / `upstream_failed`；
     - `preserveRaw?: boolean`（标准化多 Provider 能力时，约定最小公共 `output` + 原样保留 `raw`）；
     - `estimatedCostMicro?: number`（外部收费 API 预估单次微美元成本）。
  2. 在 `lib/external-services/waterfall.ts` 实现通用的**受控瀑布流执行器**：
     - 仅对 `risk === "read"` 且幂等的能力自动回退下一候选（写/破坏性操作绝不自动换 Provider 重试）；
     - 当上游返回 `429` / `5xx` / `empty` / `upstream_failed` 时，按健康序尝试下一候选，记录回退轨迹（`tried[]`），并在触发调用方声明的 `maxCostUsd` 预检上限时提前返回 typed refusal，不发出超预算请求。

### WP 3.3：跨入口统一「8 入口 × 7 门禁」真相表 + `run_code` Stop 收敛

- **改造内容**：
  1. **收口 `run_code` 中止与 Kill-Switch（衔接 `2026-11-19-cognia-code-mode-readiness.md` P1）**：
     - `sidecar/src/tools/builtin/run-code/supervisor.ts` 接入父回合 `AbortSignal` 与应用级 kill-switch（`lib/ai/code-mode/availability.ts`），收到取消时立刻关闭嵌套 broker 入场、取消在途嵌套调用、向进程组发送终止信号并 `await` 子进程退出终态（满足 ADR-0244 Stop proof）；
     - 替换每 25ms 同步 `ps` 轮询为异步非阻塞采样，消除批量超时抖动。
  2. **跨入口策略真相表（`lib/policy/call-control-matrix.ts` + `lib/policy/call-control-matrix.test.ts`）**：
     - 借鉴 Treg `application/call/controls.py`，用一张机器可读的 `Record<CallEntryId, Record<PolicyControlId, ControlCell>>` 显式列出：
       - **8 条入口**：`chat-builtin`、`chat-deferred`、`chat-external-mcp`、`run-code-nested`、`workflow-node`、`plan-step`、`unattended-connector`、`plugin-raw-http`；
       - **7 项门禁**：`pii-redaction`、`personal-egress`、`outbound-action-review`、`capability-grant`、`budget-ledger`、`kill-switch-abort`、`audit-receipt`；
       - 每个单元格必须声明 `{ status: "enforced", seam: string }` 或 `{ status: "exempted", reason: string }`（禁止空白或默认跳过）。
     - 配套合约测试逐格校验：① 每个 `enforced` 格对应的真实入口在受控夹具下确实会触发该门禁拒绝/拦截（包括补足 `check-llm-ledger-boundary.mjs:81-83` 无法静态证明的 `SendOptions.ledger` 运行时盖章检查）；② 在 `scripts/gates/` 登记轻量完整性门禁，新增入口或门禁必须同步填表。

### Phase 3 验收门禁

```bash
pnpm test -- lib/external-services/ lib/policy/call-control-matrix.test.ts
pnpm sidecar:test
pnpm audit:modules && pnpm audit:sidecar-architecture && pnpm audit:pii-boundaries && pnpm audit:llm-ledger-boundary && pnpm audit:colocated-tests
```

---

## 六、Phase 4（P2）：`ToolSearch` 能力分组、错误恢复与生态收尾

### WP 4.1：`ToolSearch` 按能力分组 + MCP 可靠性排序 + 结构化错误恢复

- **改造内容**：
  1. **`sidecar/src/tools/adapters/ai-sdk-tool-search.ts`**：
     - 扩展 `AiSdkToolSource` 支持可选 `capabilityId?: string` 与 `reliabilityHint?: { okRate?: number; avgLatencyMs?: number }`；
     - `searchCandidates` 在返回 Top-K 时，对共享同一 `capabilityId` 的多个 MCP/外部服务工具折叠为 **1 个能力组席位**，组内按 `reliabilityHint` 分桶排序（避免 5 个同类工具挤爆召回槽位）；
     - 把 `sidecar/src/mcp/client/tools.ts` 已采集的实时 `mcp_metrics`（按 `(server, toolName)` 滑动统计成功率与延迟）轻量化反馈到 `ToolSearch`（继续保留 Health UI 消费）。
  2. **`lib/mcp/runtime-gateway.ts` & `sidecar/src/mcp/client/tools.ts` & `sidecar/src/tools/adapters/ai-sdk.ts`**：
     - 扩展 `classifyError` 明确区分 `rate-limited (429)` 与 `upstream-5xx`；
     - 参数校验失败（且 `createToolCallRepair` 无法静默修复）时，从工具 `inputSchema` 生成精简 **`callTemplate` 必填字段骨架**附在错误文本里；
     - 上游 `429` / `5xx` 失败且同 `capabilityId` 存在其他健康工具时，在错误提示中列出最多 **2 个可用替代工具名**（不静默改调，由模型自主决策，复用 Treg `mcp-oauth.md` 纪律）。

### WP 4.2：`McpPreset` 声明式 OAuth 支持（含可选 Treg 预设）

- **现状问题**：`lib/mcp/presets.ts:11-28` 的 `McpPreset` 目前只支持静态 `url`/`header`/`env`/`arg-replace`，无声明式 OAuth 字段。
- **改造内容**：
  1. 扩展 `McpPreset` 增加可选 `auth?: { type: "oauth"; resourceUrl?: string; notesKey?: string }`，对接既有 `lib/mcp/oauth-tauri.ts` / `oauth-security.ts` 连接流程，使远程 OAuth MCP 服务可以像静态 Preset 一样一键引导授权。
  2. 在 `lib/mcp/presets.ts` 增加 **Treg** 可选预设（`https://treg.to/mcp/`，`auth: { type: "oauth" }`，标注为第三方商业数据工具目录、需用户在 Treg 完成 OAuth 与计费授权），让有需要的用户零配置接入 4,300+ 商业 API，同时保持默认关闭、零硬依赖。
  3. 补齐 `i18n/messages/{en,zh-CN}/**` 对应文案，运行 `pnpm i18n:build && pnpm i18n:build:check && pnpm lint:i18n`。

### WP 4.3：安全与质量顺手收尾

- **`crates/cognia-cli/src/engine/release_key.rs`**：建立正式发布 Ed25519 公钥注入与轮换机制（编译期环境变量注入或正式公钥入仓 + CI 门禁禁止 release 构建包含全零占位符 `AAAA...=`），让已实现的 `cognia release-verify` 真正生效；视 CLI 分发需求再决定是否补 `cognia update` 与镜像回退。
- **`lib/plugin/eval/eval-runner.ts`**：增加可选的 `--compare-baseline` 字段覆盖检查（借鉴 Treg `_fields_lost`）：对比新旧版本实跑输出中原本非空的字段是否在新版本变空，作为升级回归预警信号。

### Phase 4 验收门禁

```bash
pnpm test -- sidecar/src/tools/adapters/ai-sdk-tool-search.test.ts lib/mcp/ lib/plugin/eval/
pnpm sidecar:test && pnpm sidecar:typecheck
cargo test -p cognia-cli
pnpm i18n:build:check && pnpm lint:i18n && pnpm lint:static-export && pnpm typecheck && pnpm lint
```

---

## 七、发布、兼容性与变更治理

1. **分阶段小 PR 交付**：每个 Phase（甚至每个 WP）独立成 PR，互不阻塞；Phase 1 与 Phase 2 可并行推进。
2. **兼容性防误伤措施**：
   - Phase 1 的 `blockPrivateHosts: true` 必须尊重用户显式配置的私有企业部署 origin（`integrationApiBaseUrl` 私有地址、明确勾选 `allowPrivateNetwork` 的 MCP/插件规则），先打结构化诊断日志并给出清晰可操作的错误码（而非模糊网络错误）。
   - Phase 2 的 `ResultArchive + JsonOutline` 可先通过 feature flag（或默认阈值 e.g. `>16 KiB` JSON 触发）灰度，保留 `maxToolResultTokens <= 0` 禁用开关。
3. **Changeset 规范（Working Rule 6）**：
   - Phase 1（出站安全修复 → `patch`）、Phase 2（`read_tool_result` + 大结果大纲体验 → `minor`）、Phase 4（OAuth MCP Preset → `minor`）属于用户可感知变更，提交时运行 `pnpm changeset` 选择 `cognia-next` 附带 `.changeset/*.md`。
   - Phase 3 的纯内部矩阵测试若无用户可见改动，可不单独建 changeset。
4. **桌面真机冒烟**：Phase 1 改动涉及 `src-tauri/src/proxy_config/commands.rs` 与 `crates/cognia-plugin-runtime/`，合入前按 `tauri-smoke` 执行一次桌面壳实机验证（验证受管集成请求、插件 `network:fetch` 与跨源重定向行为）。
