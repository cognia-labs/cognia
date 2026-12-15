# Cognia vs Treg 关键生命周期 Statechart 复查报告

日期：2026-12-13  
方法：基于 Harel Statechart（层级状态、正交区域、Guard 条件、迁移边、不变式与不可达/死端/旁路边审计），对前一轮 3 路 `reviewer` subagent 的源码证据做形式化状态机复查。

关联报告：`docs/research/2026-12-13-treg-latest-research.md`

---

## 总体发现：为什么用 Statechart 复查抓出了更本质的根因

上一轮逐点排查列出了多个表面独立的缺口（SSRF、非 Bearer 重定向、64 MiB/无上限响应、凭证回显未复用、外部 MCP 绕过 result-cap、路由不看健康度等）。用 **Statechart** 把完整生命周期画出来后，所有问题收敛为 **4 个清晰的结构性状态机缺陷**：

1. **状态机分裂（出站代理）**：`crates/cognia-net/src/guarded_http.rs` + `lib/network/proxy-fetch.ts` 实际存在 **4 条平行 HTTP 传输状态机**，每条各自缺了 1–3 个兄弟路径已经实现好的 Guard（DNS Pin / Hop Policy / Custom Cred Strip / Byte Cap / Total Timeout / Cred-Echo Scrub）。
2. **死端状态与执行期旁路（大工具结果）**：外部 MCP 与 AI SDK 执行期完全旁路了 `ExecuteTimeCap`；AI SDK 的大 JSON 拖到 Compaction 才被硬截断进入**不可恢复的 `CorruptTruncatedText` 死端**；`BashSpill` 的恢复边在 Web/Mobile 上**不可达**。
3. **正交区域失联（外部服务路由）**：`resolveCapabilityRoute` 与仓内 3 套健康熔断状态机（`ProviderHealth`、`BreakerRegistry`、`integrationAccounts.health`）处于**零事件耦合的正交孤岛**；且响应分类状态里没有 `2xx_Empty` / `2xx_SoftFail` 回到 `WaterfallNext` 的迁移边。
4. **中止/围栏状态不收敛（跨入口治理）**：`run_code` 子进程与父回合 `AbortSignal`/应用级 kill-switch 缺乏联动终止迁移，且 `check-llm-ledger-boundary` 静态检查无法在状态机入口证明 `SendOptions.ledger` 一定已盖章。

---

## Statechart 1：宿主出站凭证代理与响应生命周期

### 当前实际状态机（含真实旁路边 `[GAP]`）

```mermaid
stateDiagram-v2
    [*] --> PreFlight

    state PreFlight {
        [*] --> PersonalSinkCheck: assertPersonalSink (action-runner.ts:1182)
        PersonalSinkCheck --> OutboundPolicy: [pass] planAuthenticatedRequest (ADR-0239)
        OutboundPolicy --> OriginAllowlist: [allow] allowed.includes(origin) (action-runner.ts:931)
        OriginAllowlist --> CredentialBind: [pass] ConnectionManager / provider + revision lock
        CredentialBind --> PreSendFence: [pass] re-check owner/personal/revision/egress (action-runner.ts:1015-1028)
        PersonalSinkCheck --> Refused: [tainted/denied]
        OutboundPolicy --> Refused: [deny/park/ask]
        OriginAllowlist --> Refused: [origin not allowlisted]
        PreSendFence --> Refused: [revoked/fenced/aborted]
    }

    PreFlight --> TransportDispatch: [admitted]

    state TransportDispatch {
        [*] --> TrackA_Guarded: Desktop proxyFetch [block_private==true]
        [*] --> TrackB_DefaultProxy: Desktop proxyFetch [block_private!=true]\n(ctx.integrations 默认走此路径!)
        [*] --> TrackC_PluginBridge: Desktop Rust api_bridge\nnetwork:fetch / download
        [*] --> TrackD_BrowserFetch: Web & Mobile browserFetch

        state TrackA_Guarded {
            [*] --> DnsResolvePin: CheckedHost::resolve (guarded_http.rs:472)
            DnsResolvePin --> SendHopA: [public IP pinned]
            DnsResolvePin --> BlockedA: [private/loopback/metadata IP]
            SendHopA --> DnsResolvePin: [3xx & follow] re-resolve + strip_credential_headers
            SendHopA --> BodyCapA: [final status] read_bounded_response(max_bytes)
            note right of BodyCapA: 有总 tokio::time::timeout\n(commands.rs:551)
        }

        state TrackB_DefaultProxy {
            [*] --> ReqwestAutoSend: request.send() 短路 (guarded_http.rs:469)\n[GAP-1] 无 DNS Pin / 无私网拦截
            ReqwestAutoSend --> ReqwestAutoRedirect: [3xx 默认 follow]
            ReqwestAutoRedirect --> ReqwestAutoSend: [GAP-2] 不重检 OriginAllowlist\n不剥离非 Bearer 自定义认证头
            ReqwestAutoSend --> BodyCapB: read_bounded_response\n[GAP-3] 默认 64 MiB 且无总外层 timeout
        }

        state TrackC_PluginBridge {
            [*] --> StringHostCheck: guard_network_request + admit_host\n[GAP-4] 仅查字面域名与 169.254.169.254
            StringHostCheck --> CheckedRedirectLoop: send_with_checked_redirects (guarded_http.rs:633)
            CheckedRedirectLoop --> CheckedRedirectLoop: [3xx] strip_credential_headers + authorize_hop\n(仍无 DNS Pin / 无私网 IP 校验)
            CheckedRedirectLoop --> UnboundedBodyC: [GAP-5] read_response(resp, None)\n或 resp.bytes() 无字节上限且 timeout_ms=None
        }

        state TrackD_BrowserFetch {
            [*] --> RawBrowserFetch: fetch(input, requestInit)\n[GAP-6] 丢弃 _blockPrivateHosts\n丢弃 _maxResponseBytes (proxy-fetch.ts:282-286)
        }
    }

    TransportDispatch --> PostResponse

    state PostResponse {
        [*] --> PostFenceCheck: authorizeAccountConnection (action-runner.ts:1036,1055)
        PostFenceCheck --> AccountHealthUpdate: [401/403] health=degraded / [no refresh] retireHostConnection
        PostFenceCheck --> AccountHealthUpdate: [other] health=healthy
        AccountHealthUpdate --> EchoScrubGate

        state EchoScrubGate <<choice>>
        EchoScrubGate --> Scrubbed: [ctx.network] network-credentials.ts:88-291\n(全编码变体 + 错误对象脱敏)
        EchoScrubGate --> RawReturn: [GAP-7] ctx.integrations / MCP / OpenAPI\n原样返回 data/headers/error 无回显脱敏
    }

    PostResponse --> [*]
    Refused --> [*]
```

### 状态机不变式核查表（vs Treg `proxy-model.md`）

| 不变式                                         | Track A (`block_private=true`) |         Track B (`ctx.integrations` Desktop)         |          Track C (Rust Plugin `network:*`)           |    Track D (Web/Mobile `browserFetch`)     |                        Treg 参考模型                        |
| ---------------------------------------------- | :----------------------------: | :--------------------------------------------------: | :--------------------------------------------------: | :----------------------------------------: | :---------------------------------------------------------: |
| I1. 每跳 DNS 解析并钉住公网 IP（防 Rebinding） |               ✅               |              ❌ (`guarded_http.rs:469`)              |            ❌ (`http_client.rs:250-305`)             |       ❌ (浏览器限制，需文档化边界)        |               ✅ (`ssrf.py` 强制拨号已检 IP)                |
| I2. 每跳重检 Origin Allowlist 或禁止重定向     |    仅当 `redirect="manual"`    |       ❌ (`action-runner.ts:1029` 默认 follow)       |                 ✅ (`authorize_hop`)                 |                     ❌                     |             ✅ (单跳忠实中继，不替调用方跟跳转)             |
| I3. 跨源 3xx 剥离所有自定义认证头              |               ✅               |      ❌ (仅 reqwest 默认 Authorization/Cookie)       |           ✅ (`strip_credential_headers`)            |                 浏览器策略                 |              ✅ (全量剥离 `x-treg-*` 与边缘头)              |
| I4. 响应体硬字节上限 + 总时长上限              |     ✅ (`commands.rs:551`)     |   ⚠️ 64 MiB 且无外层总 timeout (`commands.rs:555`)   | ❌ (`read_response(resp, None)`, `timeout_ms: None`) |       ❌ (`void _maxResponseBytes`)        |       ✅ (`MAX_BODY_BYTES = 8 MiB`, 超限 502 不扣费)        |
| I5. 注入凭证回显脱敏（错误体/高危 2xx/头）     |         ❌ (传输层无)          |          ❌ (`action-runner.ts:1049-1055`)           |             仅 JS `ctx.network` 包装层有             | 仅 `ctx.network` 有；`ctx.integrations` ❌ | ✅ (`AnswerMask` 覆盖错误体 + `echoes_credential` + 归档读) |
| I6. `await` 前后连接版本/围栏一致性            |               —                | ✅ **强于 Treg** (`action-runner.ts:1015,1036,1055`) |                          —                           |          ✅ (`action-runner.ts`)           |                     无本地会话围栏概念                      |

---

## Statechart 2：工具执行、大结果截断、归档与恢复生命周期

### 当前实际状态机（含死端与旁路）

```mermaid
stateDiagram-v2
    [*] --> Dispatched

    state Dispatched {
        [*] --> AnthropicBuiltin: Claude SDK cognia-tools\n(sdk-mcp.ts:57,80)
        [*] --> AiSdkBuiltin: AI SDK built-in\n(adapters/ai-sdk.ts)
        [*] --> ExternalMcp: External MCP tools\n(mcp/client/tools.ts:599-620)
        [*] --> SpecialSpillTools: bash / verification_batch / web_fetch
    }

    AnthropicBuiltin --> ExecCap: wrapDefsWithResultCap (result-cap.ts:35)
    AiSdkBuiltin --> InContextUnbounded: [GAP-A] 执行期无统一 result-cap
    ExternalMcp --> InContextUnbounded: [GAP-B] collectServerTools 未包 result-cap

    SpecialSpillTools --> BashSpilled: [bash / verification_batch > limit]\nBashSpillStore (os.tmpdir)
    SpecialSpillTools --> WebFetchCached: [web_fetch]\nfetch-cache.ts (in-mem 5m TTL, 256Ki)

    state ExecCap {
        [*] --> CheckStruct
        CheckStruct --> VerificationBatchPrune: [kind=="verification_batch"]\ncapStructuredToolText (recoverable-ref.ts:88)
        CheckStruct --> HeadCutExec: [任意其他 JSON/文本 > maxChars]\nheadTruncate + keepRecoverableRefs
    }

    ExecCap --> InContextCapped
    BashSpilled --> InContextCapped: 首行携带 [full output: /tmp/...]
    WebFetchCached --> InContextCapped: 返回 snapshotId + nextOffset

    InContextUnbounded --> CompactionCap: [AI SDK 触发 Compaction]\ntool-result-cap.ts:66-72
    InContextCapped --> CompactionCap: [Compaction]

    state CompactionCap {
        [*] --> JsonDowngrade: [type=="json" && len>maxChars]\nJSON.stringify → headTruncate → type="text"
        JsonDowngrade --> CorruptTruncatedText: [DEAD END]\nJSON 结构永久破坏且无归档 ID
    }

    InContextCapped --> RecoveryRead: [bash ref & Desktop]\nread 工具读本地 /tmp 文件
    InContextCapped --> RecoveryWebFetch: [web_fetch snapshotId]\n按 offset 分页读文本
    InContextCapped --> RecoveryBlocked: [GAP-C: Web/Mobile 或 MCP/OpenAPI/集成大 JSON]\n无归档 ID / 无路径大纲 / 无字段投影边
    CorruptTruncatedText --> RecoveryBlocked
```

### 借鉴 Treg 后的目标状态机（消除死端与跨端断层）

```mermaid
stateDiagram-v2
    [*] --> ToolOutputArrived: Built-in / External MCP / Plugin / OpenAPI / Integration

    ToolOutputArrived --> InlineReturn: [bytes <= inlineBudget]
    ToolOutputArrived --> Archived: [bytes > inlineBudget]\n写入会话级 ResultArchive (桌面磁盘 / Web&Mobile 内存+IndexedDB)

    state Archived {
        [*] --> ClassifyPayload
        ClassifyPayload --> JsonOutlinePreview: [valid JSON]\nbuildJsonOutline (<=3 KiB, <=40 paths, <=4 depth, 按字节排序)
        ClassifyPayload --> TextHeadTailPreview: [plain text]\n保留首尾摘要 + resultId
    }

    Archived --> ModelReceivesPreview: 返回 { resultId, totalBytes, outline/preview, hint }
    ModelReceivesPreview --> ProjectedRead: Agent 调 read_tool_result(resultId, fields?, maxItems?, offset?, maxChars?)
    ProjectedRead --> ModelReceivesPreview: [有 nextOffset] 继续按需投影
    ProjectedRead --> [*]: [信息足够] 无需读完整 500 KB JSON
    InlineReturn --> [*]
```

---

## Statechart 3：外部服务多 Provider 能力路由与健康状态机

### 当前状态机：两个互相失联的正交区域

```mermaid
stateDiagram-v2
    state "区域 1：lib/external-services/routing.ts（实际路由）" as R1 {
        [*] --> FilterCandidates: 过滤 surface & !vendor-pending & !unavailableProviderIds
        FilterCandidates --> StaticSort: preferredProviderId 优先，其次静态 priority 降序\n[GAP-1] 不读取任何健康/熔断/延迟状态
        StaticSort --> PickFirst: 取首个注册了 operationId 的 provider
        PickFirst --> Unavailable: [无候选]
        PickFirst --> Resolved: [kind != browser 或 explicit preferred]
        PickFirst --> BrowserGate: [kind == browser]
        BrowserGate --> Unavailable: [fallbackPolicy == never]
        BrowserGate --> ConfirmRequired: [!browserFallbackConfirmed]
        BrowserGate --> Resolved: [browserFallbackConfirmed]
        Resolved --> Executed: 调用 provider
        Executed --> Done: [HTTP 2xx]\n[GAP-2] 2xx 空结果 / 2xx 业务报错无法回流瀑布流
        Executed --> Failed: [4xx/5xx/timeout]\n[GAP-3] 无通用自动回退下一候选边
    }

    --

    state "区域 2：仓内 3 套彼此隔离的健康状态机（未接入 routing.ts）" as R2 {
        state "ProviderHealth (web-search)" as PH {
            PH_Closed --> PH_Open: [consecutiveFailures >= threshold]
            PH_Open --> PH_HalfOpen: [cooldown elapsed]
            PH_HalfOpen --> PH_Closed: [probe ok]
            PH_HalfOpen --> PH_Open: [probe fail]
        }
        state "BreakerRegistry (plugin tools)" as BR {
            BR_Closed --> BR_Open: [minEvents & 100% fail]
            BR_Open --> BR_HalfOpen: [cooldown]
            BR_HalfOpen --> BR_Closed: [ok]
        }
        state "integrationAccounts.health (Dexie)" as IH {
            healthy --> degraded: [HTTP 401/403]
            degraded --> revoked: [retireHostConnection / owner changed]
            degraded --> healthy: [HTTP 2xx]
        }
    }
```

### 缺失迁移审计（对照 Treg `contracts.yaml` + `route.py`）

| 缺失迁移边                                        | 当前表现                                                  | 补齐方式                                                                                                                             |
| ------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `Circuit(Open) ──▶ FilterCandidates(skip)`        | 挂掉或 `revoked` 的外部 Provider 每次仍排在前面被先试一次 | `resolveCapabilityRoute` 接受统一 `ProviderHealthReader`（复用 `ProviderHealth` / `BreakerRegistry` / `integrationAccounts.health`） |
| `Executed(2xx & empty) ──▶ WaterfallNext`         | 上游返回 `200 {"items":[]}` 被当作成功结束                | 为多 Provider `ExternalCapability` 增加可选 `classifyResult(data) -> "hit"                                                           | "empty" | "upstream_failed"` |
| `Executed(429/5xx) ──▶ WaterfallNext`             | 无统一瀑布流回退，失败直接抛给模型且无替代建议            | 在能力执行层按健康排序顺延下一可用候选（仅对幂等/读操作自动回退），并把剩余候选挂进结构化错误 `alternatives`                         |
| `PreCall(estCost > maxCostUsd) ──▶ BudgetRefused` | 付费外部 API 无单次价格预检（仅有 LLM/Run 总预算）        | 为标注了成本估算的外部能力提供单次 `maxCostUsd` 预检，超限在发请求前拒绝                                                             |

---

## Statechart 4：跨入口治理控制与中止（Stop / Kill-Switch）正交状态机

### 3 个正交区域的收敛审计

```mermaid
stateDiagram-v2
    state "正交区域 A：入口与策略门禁矩阵" as PolicyRegion {
        [*] --> EntryClassify
        EntryClassify --> GateCheck: Chat / Deferred / run_code / Workflow / Plan / Connector / Companion / PluginHTTP
        GateCheck --> Admitted: [全适用门禁通过]
        GateCheck --> DeniedOrAsked: [任一门禁拒绝/挂起审批]
        note right of GateCheck
            当前 9+ 项门禁分散在各自模块：
            PII / PersonalEgress / ActionReview /
            AgentCapabilityGrantV1 / ExternalGrant /
            CallLedger / AppKillSwitch
            缺少 Treg controls.py 式单表逐格真调用测试
        end note
    }

    --

    state "正交区域 B：执行与嵌套生命周期" as ExecRegion {
        [*] --> Idle
        Idle --> Running: [Admitted]
        Running --> NestedBroker: [run_code 发起 IPC 工具调用]
        NestedBroker --> Running: [嵌套结果返回]
        Running --> Settled: [正常完成]
        Running --> Failed: [错误/超时]
    }

    --

    state "正交区域 C：中止 / 围栏 / 回收（收敛性关键！）" as AbortRegion {
        [*] --> Active
        Active --> AbortSignalled: [用户 Stop / 回合取消 / Kill-Switch]
        Active --> EgressFenced: [读入隐私内容触发 personal-egress]

        EgressFenced --> Quiescing: quiescePersonalEgress (2s 限时等待在途操作)
        Quiescing --> FencedSettled: [在途全部 settle & 无 unproven process]
        Quiescing --> WithheldError: [超时或存在 unproven process → 扣留隐私内容]

        AbortSignalled --> StopConverged: [普通内置工具 / proxyFetch]\n取消信号 + 释放槽位 + 终态确认
        AbortSignalled --> NonConvergent_RunCode: [GAP: run_code]\nsupervisor 未接回合 AbortSignal\n无应用 kill-switch / 未纳入 ADR-0244 Stop proof\n清理未等待进程组终态与在途嵌套请求取消
    }
```

### Statechart 4 揭示的关键对称性结论

- **Cognia 明显强于 Treg 的地方（必须保留并守住）**：
  - `personal-egress` 的 **Quiescence 围栏状态机**（`sidecar/src/policy/personal-egress.ts:124-150`）：先确认所有在途个人出口全部落盘且无未证实子进程，否则宁可扣留私密内容也不放行。
  - `action-runner.ts` 的 **三段式 Revision/Owner 复检**（发请求前、收响应头后、读响应体后均重新校验 `authorizeAccountConnection`），防止长耗时网络调用期间撤销的授权泄漏结果。
- **Cognia 真正需要收敛的 3 条非收敛边**：
  1. `run_code`：`AbortSignalled` / `AppKillSwitch` 必须同步关闭嵌套 broker 入场、取消在途嵌套请求、向进程组发终结信号并 `await` 退出终态（满足 ADR-0244 Stop proof）。
  2. `CallLedger` 静态门禁盲区：`scripts/gates/check-llm-ledger-boundary.mjs:81-83` 无法静态证明调用链上游一定给 `SendOptions.ledger` 盖了章，需要运行时矩阵合约测试兜底。
  3. 跨入口统一 `controls` 真相表：把现有 `ladder.pins.test.ts`、`contract-parity.test.ts` 与 `check-all.mjs` 之上补一层“**8 入口 × 7 门禁**”的显式矩阵表与真调用测试，确保新增入口（如未来外部 MCP 进 `run_code`）不会漏格。

---

## 复查后的行动优先级总结

1. **先做 Statechart 1 收敛（P0-1，改动小、安全收益最高）**：把 4 条出站 HTTP 路径统一收束到 4 条安全不变式（`blockPrivateHosts` 默认开 + `redirect` 策略显式化 + `strip_credential_headers` + `read_bounded_response` + 复用 `network-credentials.ts` 回显脱敏）。
2. **再做 Statechart 2 补齐（P0-2，Agent 体验与省 Token 收益最高）**：补齐外部 MCP & AI SDK 执行期上限，把硬截断 JSON 死端升级为跨端 `ResultArchive + buildJsonOutline + read_tool_result(fields, maxItems)`。
3. **接着按需做 Statechart 3（P1-3 路由接入已有健康状态机 + 2xx 空/软失败分类）与 Statechart 4（P1-4 `run_code` Stop 收敛 + 单表矩阵测试）**。
