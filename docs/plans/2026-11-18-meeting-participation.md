# 会议参与技术方案：基于独立插件 `cognia-meetings` 收口飞书 AI 参会闭环，再扩展 Host 治理与其他平台

- 状态：**Proposed / 待评审（插件初版已落 `cognia-plugins/plugins/cognia-meetings`，待修 P0 阻塞与补齐 Host 治理后进入真实联调）**；深度：Heavy。
- 日期：2026-11-18，Asia/Shanghai（2026-12-11 经双仓源码核验与双独立 subagent 复查重写对齐）；负责人：Meeting DRI（角色，实施启动时指定唯一人员）。
- 需求：AI 参会与本人入会都需要，先做 AI；本方案覆盖现有插件修复、Host 窄治理扩展、实现步骤、风险、验收与回滚。
- 源码观察点：`cognia-next` `ab65586e80`（2026-12-11）+ `cognia-plugins` `3d92fd9`（2026-12-10，`plugins/cognia-meetings`）加本地共享工作区；实施前重查相关 owning source。
- 证据基线：[gap audit ledger](../evidence/2026-11-17-meeting-participation-gap-audit.md)、[飞书合同研究](../research/2026-11-18-feishu-meeting-contract-research.md)、[其他平台研究](../research/2026-11-18-meeting-provider-access-research.md)。本文件新增的修复、Host 合同与默认值均为提议。

## 1. 结论：保留独立插件 `cognia-meetings` 路线，先修 9 项 P0 联调阻塞，再补 Host 治理与无人值守

**以现有独立动态插件 `cognia-plugins/plugins/cognia-meetings` 作为会议产品唯一实现载体，不再在 `cognia-next` 主仓重复建设 `lib/meetings/` 核心模块与 5 张核心 Dexie 表。** 该插件已完成 UI（`MeetingsView`）、6 张受账号加密中间件自动保护的插件 Dexie 表、状态机、5 平台本人入会、VTT/SRT 导入、4 套无工具摘要镜头、问答、Workspace Artifact 导出与 7 个 Agent tools，且 `cognia-next` 已为其补齐 `ctx.auth.connections` 的 `principalKind`/`method` 过滤与 `ctx.ui.openExternalUrl` 能力。

但经双独立 subagent 对照飞书 `v1.0.98` 官方源码与 `cognia-next` 真实 Host 运行时复查，**当前版本尚无法打通真实飞书会议闭环**：存在 **9 项 P0 阻塞**（4 项飞书 wire 协议错误、首次连接 bot 触发 `ambiguous service` 崩溃、任意含 PII 转写导致 `ctx.ai.chat` 硬失败、在途 `join` 撤权丢 `meeting.id` 且误判 `failed`、健康检查吞错恒绿、并发 `stopSession`/轮询竞态）与 **8 项 P1 安全/治理缺口**（raw `request.POST` 架空 `sendText` 隔离、无跨账号 Host `SecurityStore` fence、撤权后既未清理派生数据又阻断远端 `leave` 等）。

**首期目标维持不变**：交付“用户明确授权 → 可见飞书应用机器人入会 → 拉取真实会中事件 → 持久加密转写 → 脱敏私有摘要 → 确认离会”的**有监督文字参会闭环**。由于飞书 `join` 无已证实幂等键或 TTL，且 `user_active_meeting` 仅能发现用户与机器人共同在场的会议，**“收到 join 响应”与“能安全无人值守”仍是两项独立验收**；恢复机制与 Host 跨账号 fence 未通过前，不得开放无人值守，保留 `join_unknown` / `leave_unconfirmed` 隔离并阻止新入会。[F1–F4]

按依赖顺序交付：

1. **P0（先修阻塞 + 真实合同实验）**：先修 `cognia-meetings` 与 `cognia-next` 的 9 项 P0 联调阻塞，再执行飞书一次性会议真实实验（E1–E4/E6）。
2. **P1（有监督飞书 AI 闭环 + P1 安全加固）**：收口 P1 安全/治理修复（`networkAccess.rules`、动作治理与 `sendText` 隔离、撤权清理、Host `SecurityStore` 跨账号 fence、i18n/UI/URL 加固），在 Desktop 允许清单内开放有监督试用。
3. **P2（恢复门禁通过后的无人值守）**：验证 E2/A13 孤儿恢复、Headless Brain 兼容/RSS 与 `SecurityStore` `/internal/_rpc` 上行通道、ADR-0245/0253/0258/0260 治理后开启定时无人值守。
4. **P3（本人入会加固与多端实测）**：在 `cognia-meetings` 现有 5 平台本人入口上修复幂等顺序与路径白名单，完成 macOS / Web / iOS / Android 实测。
5. **P4（其他平台内容流与产物）**：按实测契约扩展 Zoom RTMS、腾讯会议产物/管理、Teams Graph 与 Google Meet REST。
6. **P5（按需本地音频与交互式 AI）**：保留已修复的语音 B1/B2 回归守卫，接入 `audio-focus` 与 macOS Core Audio tap；AI 发言另立独立媒体合同。

当前没有任何真实入会、录音、发送、凭据变更或真环境模型调用验收证据。

## 2. 现状基线：`cognia-meetings` 初版已交付，但 9 项 P0 阻塞与 Host 治理缺口尚未关闭

### 2.1 双仓已核实能力与变化（2026-12-11）

| 当前事实                                                                                                                                                                                                                                                  | 证据与可信度                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 对设计的约束                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `cognia-meetings` 独立插件已实现主体代码（13 suites / 62 tests 过），`validatePluginManifest` 0 errors / 0 warnings                                                                                                                                       | `cognia-plugins/plugins/cognia-meetings/`（`f97abf7`、`3d92fd9`），单测与 `validatePluginManifest` 实测，Confirmed                                                                                                                                                                                                                                                                                                                                           | 以该插件为演进基线，**不再**在 `cognia-next` 另建 `lib/meetings/` 或新增核心 Dexie 表                                                    |
| 插件 6 张 `ctx.dexie` 表已自动享受加密与隔离：`policyForTable("<pluginId>:<table>")` 默认返回 `contentProtection: "encrypted-content"`、`syncPolicy: "none"`                                                                                              | [table catalog](../../lib/data-governance/table-catalog.ts)、[encrypted middleware](../../lib/db/encrypted-content-middleware.ts)、[dexie api](../../lib/plugin/api/dexie-api.ts)，Confirmed                                                                                                                                                                                                                                                                 | 正文与游标已受账号加密保护，无需迁入核心表；索引列禁放敏感正文/密码；paired 投影须走显式只读通道                                         |
| `cognia-next` 已落地 `ctx.auth.connections` 的 `principalKind`/`method` 过滤与 `ctx.ui.openExternalUrl` + `allowedExternalSchemes`                                                                                                                        | [connections api](../../lib/plugin/auth/connections-api.ts)、[open external url](../../lib/plugin/api/open-external-url.ts)、[auth api](../../packages/plugin-contract/src/lib/plugin/api/auth-api.ts)，Confirmed                                                                                                                                                                                                                                            | 复用既有插件 SDK 边界；但 `connections-api.ts` 交互建连路径漏了按 `principalKind`/`method` 消歧（见 B-P05）                              |
| `auth.feishu` 由内置 `lark` 与 `feishu-auth` 双提供方注册；`feishu-auth` bot `describe()` 必调 `tenant/query`（需 `tenant:tenant:readonly`）、自报 bot scopes、headless 标 `degraded`；且 `connections-api.ts` 要求 `service` 与 `providerId` 互斥（XOR） | [auth plugin](../../plugins/feishu-auth/plugin.json)、[oauth](../../plugins/feishu-auth/src/oauth.ts)、[lark host auth](../../lib/auth-providers/feishu/host-auth.ts)、[connections api](../../lib/plugin/auth/connections-api.ts)，Confirmed                                                                                                                                                                                                                | **禁止**同时传 `service` 与 `providerId`；须在 Host `connections-api.ts` 按 `principalKind`/`method` 消歧并申请 `tenant:tenant:readonly` |
| `action-runner.ts` 已补齐 `meeting_id/meeting_no/password` PII 扫描白名单；但未执行 `networkAccess.rules`，撤权/abort 丢响应体，`integrationActionJobs` 无自动清理                                                                                        | [action runner](../../lib/integrations/action-runner.ts)、[db integrations](../../lib/db/integrations.ts)、[access teardown](../../lib/external-services/access-teardown.ts)，Confirmed                                                                                                                                                                                                                                                                      | Host 侧须补晚到 `join`/`leave` 响应保留、`networkAccess.rules` 强制校验、job 清理与 Q3 teardown 协调                                     |
| Lark 内置能力表 49 条、VC 为 0；Jest T1（`larkActingPerson`）与 Voice B1/B2 均已修复，且新增 `audio-focus`                                                                                                                                                | [capabilities](../../lib/skills/built-in/lark/capabilities.ts)、[capture](../../lib/voice/live/capture.ts)、[controller](../../lib/voice/live/controller.ts)、[audio focus](../../lib/runtime/audio-focus.ts)，Confirmed                                                                                                                                                                                                                                     | 不放开通用 CLI 做生产 owner；P5/WP10 保留 B1/B2 回归守卫并接入 `audio-focus`                                                             |
| Rust `lark_ws.rs` 普通 IM 已升级持久后 ACK（`_cognia_ingest_ack_id`）；但 VC envelope 仍 `parseLarkEventEnvelope === null` → `ackOnce(true)` 丢弃；另有 `webhook_ingress.rs`                                                                              | [lark ws](../../crates/cognia-connectors/src/lark_ws.rs)、[lark dispatcher](../../lib/connectors/adapters/lark/index.ts)、[webhook ingress](../../crates/cognia-connectors/src/webhook_ingress.rs)，Confirmed                                                                                                                                                                                                                                                | 首期仍 polling；WP8 无需重造 WS ACK 协议，在 `ackOnce(true)` 前插 pre-IM typed VC 路由或复用 `webhook_ingress`                           |
| `SyncLease` 仍为 device-local；跨 Host 新增单账号 `ExecutionLeaseManager`（`strict` fail-closed，30s TTL）；`CURRENT_SCHEMA_VERSION = 275`                                                                                                                | [device lease](../../lib/db/sync-leases.ts)、[multi-Host leases](../../lib/account-sync/data/leases.ts)、[schema](../../lib/db/schema.ts)，Confirmed                                                                                                                                                                                                                                                                                                         | 跨本地账号仍须 Host `SecurityStore` fence；30s TTL 不能证明远端离会，禁止无核对自动接管                                                  |
| ADR-0245（`restricted` 配对设备）、ADR-0253（成员 standing）、ADR-0258（插件替换契约）与 ADR-0260（safe boot `heldPlugins`/`heldReplays`）均已落地                                                                                                        | [ADR-0245](../content/docs/en/adr/0245-a-paired-device-is-granted-workspaces-not-a-host.md)、[ADR-0253](../content/docs/en/adr/0253-a-members-standing-reaches-the-host-and-every-partition-effect-answers-to-it.md)、[ADR-0258](../content/docs/en/adr/0258-every-environment-replaces-a-plugin-package-under-one-contract.md)、[ADR-0260](../content/docs/en/adr/0260-a-crash-looping-host-boots-safe-and-skips-the-suspect-before-it-loads.md)，Confirmed | paired 会议操控拒 `restricted` 设备；停止/升级/安全启动/成员撤权均接既有契约                                                             |

### 2.2 双独立 subagent 复查确认的缺陷清单（进入真实联调与 P1 试用前必清）

| 编号      | 归属层       | 已确认缺陷与源码位置                                                                                                                                                                       | 实际影响与修复方向                                                                                                                                                                         |
| --------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **B-P01** | 插件（协议） | `cognia-meetings/src/feishu-api.ts:448-458`：`POST /open-apis/vc/v1/bots/join` 发送扁平 `{ meeting_no }`                                                                                   | 真实飞书必拒；改为 `{ join_type: 1, join_identify: { meeting_no } }`（精确 9 位） [F1]                                                                                                     |
| **B-P02** | 插件（协议） | `cognia-meetings/plugin.json:33,55`、`src/feishu-api.ts:575-607`：用复数 `/bots/messages` 与 `text`/`emoji_type`                                                                           | 真实飞书 404/参数错且被白名单拦；改为单数 `/open-apis/vc/v1/bots/message` + 统一 `content` [F6]                                                                                            |
| **B-P03** | 插件（协议） | `cognia-meetings/plugin.json:41,63`、`src/feishu-api.ts:535-566`：用 `/bots/user_active`、多传 `user_id_type`、漏读 `meeting_title`                                                        | 恢复与 lobby 回读全挂；改为 `/open-apis/vc/v1/bots/user_active_meeting`（仅 `user_id`）+ `meeting_title` [F4]                                                                              |
| **B-P04** | 插件（协议） | `cognia-meetings/src/feishu-api.ts:252-337`：`bots/events` 按扁平字段解析，未展开 `*_items[]`、`speaker.user_name`、`leave_reason`、`event_time` 与错误码 `10005`                          | 真实转写丢失 100%，散会/被踢永不触发；flat-map 嵌套数组并绑定 `bot.openId` 判 `leave_reason=2/3` [F3]                                                                                      |
| **B-P05** | Host + 插件  | `lib/plugin/auth/connections-api.ts:226,296-312` 要求 `service` XOR `providerId` 且交互选连未按 `principalKind`/`method` 过滤 provider；`feishu-connection.ts` 缺 `tenant:tenant:readonly` | 首次点「连接机器人」必抛 `ambiguous service` 或 `AUTH_TENANT_SCOPE_REQUIRED`；Host 按 `principalKind`/`method` 消歧，插件保持 `service: "auth.feishu"` 并补 `tenant:tenant:readonly`       |
| **B-P06** | Host + 插件  | `lib/integrations/action-runner.ts:1024-1047` 请求后重鉴权丢响应体；`runtime.ts:499-509` 对已 `dispatched` 的 `needs-grant`/`revision-conflict` 判 `provedNoRemoteEffect=true`             | 在途 `join` 撤权丢 `meeting.id` 且跳过隔离标 `failed`，遗留幽灵 bot 并放行重复入会                                                                                                         |
| **B-P07** | Host + 插件  | `lib/plugin/api/ai-provider-api.ts:251-258` 的 `ctx.ai.chat` 遇 PII 抛 `PluginPiiError`；`cognia-plugins` 无 `@cognia/redact` 依赖，`summary.ts`/`ask.ts` 送未脱敏转写                     | 真实会议含邮箱/手机/IP 即硬失败且折成 `unknown`；由 Host 在 Plugin AI API 暴露基于 `@cognia/redact` 的脱敏能力（如 `ctx.ai.redactForModel` / `piiPolicy: "redact"`），避免插件自写正则漂移 |
| **B-P08** | 插件（健康） | `feishu-api.ts:612-624` `getBotInfo()` 吞全部异常，`integration.ts:207-223` `checkMeetingHealth` 恒返 `healthy`                                                                            | 过期/撤权/断网仍显示健康；区分严格探活与 best-effort 展示名读取                                                                                                                            |
| **B-P09** | 插件（并发） | `runtime.ts:520-585` 并发 `stopSession` 连增 `generation` 抛未捕获 `revision-conflict` 并重复 `leave`；手动 `pollSessionOnce` 与后台 poller 竞态                                           | 会话级 stop 串行化/单飞锁 + poller 共享互斥                                                                                                                                                |
| **B-P11** | Host + 插件  | `action-runner.ts:853-868` 不校 `networkAccess.rules`；基本写授权含 `request.POST` 放行全站 POST；`integration.ts:199-205` `sendText` 绕过 `allowSendText`                                 | `sendText` 隔离在 Host 层失效；Host 强制校 `networkAccess.rules`、去掉过宽 `request.POST` 并统一走 governed actions                                                                        |
| **B-P12** | Host + 插件  | `runtime.ts:331,431` 放行 10–11 位纯数字密码且先 `markJoinDispatched`，但 `action-runner.ts:346,404-408` 按手机号拒发                                                                      | 请求未出站却关进 `join_unknown`；前置对齐 PIN 规则且不把 pre-send 拒绝当 `dispatched`                                                                                                      |
| **B-P13** | Host + 插件  | `derived-data-registry.ts` 无 `cognia-meetings:*` purger；`handleConnectionChanges` 不清数据且使会话死锁；`access-teardown.ts` 禁用账号阻断 `leave`                                        | 撤权后既留存敏感正文又无法退会、UI 隐藏恢复面板；补齐 purger、死锁态转移与 Q3 teardown 协调                                                                                                |
| **B-P14** | Host + 插件  | 无跨账号 `SecurityStore` fence；`deleteSessionCascade({ force: true })` 直接清表无 tombstone                                                                                               | 多账号或强删可绕过隔离重复入会；补 Host 级无正文 `SecurityStore` reservation 与最小 tombstone                                                                                              |
| **B-P15** | 插件（安全） | `summary.ts:122` 把远端不可信 `session.ref.topic` 拼在 `wrapUntrustedContent` 外部；`ask.ts` 未限 notes/待办字符预算                                                                       | Prompt injection 风险与上下文超限；`topic` 纳入不可信封装并设严格字符预算                                                                                                                  |
| **B-P16** | 插件（入口） | `openPersonalEntry` 先拉起 URL 后 `requestId` 去重；`providers.ts:152-215` 放行 `applink.feishu.cn`/`zoom.us`/`teams.microsoft.com` 任意路径                                               | 重试重复弹窗 + open-redirect 风险；先去重再拉起，收紧路径至官方入会前缀                                                                                                                    |
| **B-P17** | 插件（数据） | `reconcileSession` 3 条分支遗留 `pending` 操作；`pruneExpiredData` 删行未刷新 `session.coverage`/`artifact`；`commitPage` 空页也计 `rawBytes`；`integrationActionJobs` 零清理              | 审计卡死、UI 计数失真、空会轮询撞 50 MiB 上限、action job 永久堆积；逐项补事务同步与 job retention                                                                                         |
| **B-P18** | 插件（UI）   | `meetings-view.tsx:252-254` 缺失 `filter.bot`/`filter.personal`/`filter.imported` i18n key；WebVTT 命名 cue ID 被丢；导入相对时间戳错按 `Date.now()` 算 UTC                                | 界面裸露 key、导入字幕丢失或时间错乱；补齐双语 key 与解析修复                                                                                                                              |

### 2.3 四种产品模式与当前实现进度

| 模式                          | 用户期望与真实边界                                                                       | 当前进度（`cognia-meetings`）                             | 目标发布阶段                      |
| ----------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------- |
| `participant-bot` / AI 参会者 | 以可见应用身份独立到场，接收获准内容；文字发送另授权                                     | 插件框架已完成；**受 B-P01–B-P09 阻塞，未实测**           | P0 实验 → P1 有监督 → P2 无人值守 |
| `personal-entry` / 本人入会   | 打开官方入口并指导本人完成账号、设备与主持人准入；无可靠回执时只显示 `opened` / `guided` | 5 平台入口已实现；待修 B-P16 幂等/路径与多端实测          | P3                                |
| `content-stream` / 内容流     | 连接平台实时内容，可能无额外参会者且未必能发音频                                         | 仅能力矩阵占位，未实现                                    | Zoom RTMS P4a                     |
| `artifact-import` / 会后产物  | 导入或拉取逐字稿、录制元信息或纪要；不证明 AI 曾在会中                                   | 本地 VTT/SRT/文本导入已实现（待修 B-P18）；云端拉取未实现 | 本地导入 P1；云端产物 P1/P2/P4    |

本人系统音频采集是 `personal-entry` 的可选辅助能力，不是独立到场。AI 开口发言要求独立 send-audio 合同、打断/回声处理和授权；本地 TTS 不构成会议音频注入。首期不自动分享摘要、不替用户承诺行动、不结束整场会议、不自动开启 mic/camera、不使用 CUA 绕过准入。

## 3. 目标、可见结果与验收一一对应

| 目标                                | 用户可见结果                                                      | 验收                  |
| ----------------------------------- | ----------------------------------------------------------------- | --------------------- |
| G1 飞书 AI 文字参会真实闭环         | 准确区分请求入会、已在会、真实转写、脱敏摘要及离会结果            | A01–A04、A08–A10、A18 |
| G2 多账号、网络与外部动作有硬边界   | 准确绑定 `feishu-auth` bot、`open_id` 与执行 Host；不串账号不越权 | A05、A06、A11、A12    |
| G3 崩溃、撤权与并发竞态可安全恢复   | 未知远端结果可见且禁重复入会；停止/撤权具有两端证据               | A07、A13–A16          |
| G4 本人能安全进入目标会议与导入产物 | 官方入口精准防重定向；状态不夸大；设备与账号由本人掌控            | A19、A20              |
| G5 多平台复用而不虚报能力           | adapter 能力矩阵决定入口、模式和降级文案                          | A21、A22              |
| G6 插件与 Host 可长期发布与维护     | Desktop/Headless/Paired 边界、ADR 合规、迁移、RSS 与回滚可验证    | A17、A23–A26          |

## 4. 架构分工：独立插件承载业务与 UI，Host 只守安全、鉴权与跨账号边界

### 4.1 插件与 Host 职责边界

**沿用独立动态插件 `cognia-plugins/plugins/cognia-meetings`（遵循 [ADR-0246](../content/docs/en/adr/0246-a-business-plugin-reaches-a-service-through-a-granted-connection.md)），仅在 `cognia-next` 扩展通用、跨插件复用的 Host 安全/生命周期原语。** 这样既不膨胀核心静态导出包与核心 `CogniaDB` schema，又能把所有无法由前端插件自证的安全边界（跨账号互斥、网络路径白名单、撤权清理、晚到回执保留、配对设备 ACL）收拢到 Host 受信边界。

```mermaid
flowchart LR
  U[MeetingsView / Agent Tools / Schedule] --> R[cognia-meetings Plugin Runtime]
  R --> PD[(Plugin ctx.dexie: 6 encrypted tables)]
  R --> PS[Host ctx.secrets: transient PIN]
  R --> AR[Host Action Runner & networkAccess]
  AR --> HF[Host-enforced SecurityStore fence]
  AR --> CA[Host Auth Connection: feishu-auth bot]
  CA --> B[Host Credential & Network Broker]
  B --> F[Feishu VC APIs v1.0.98]
  F --> B
  R --> AI[Host ctx.ai: @cognia/redact + tool-free PII Gate]
  AI --> PD
  PD --> EX[Private Dossier / Workspace Artifact / Paired Bridge]
```

图中插件承载领域状态与 UI，但**跨账号准入栅栏、凭据、出站白名单、PII 门禁与撤权清理均由 Host 强制执行**；插件单次调用结束或卸载不等于远端机器人离会。

| 所有者                      | 代码位置（跨双仓分工）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 职责与复用理由                                                                                                                                                                                     |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Meeting Plugin DRI          | `cognia-plugins/plugins/cognia-meetings/`（`plugin.json`、`src/feishu-api.ts`、`feishu-connection.ts`、`integration.ts`、`runtime.ts`、`store.ts`、`summary.ts`、`ask.ts`、`providers.ts`、`ui/*`）                                                                                                                                                                                                                                                                                                        | 唯一会议业务/协议/UI 载体；修复 B-P01–B-P09 与插件侧 P1/P2，复用 6 张自动加密 `ctx.dexie` 表与现有插件安装/分发管道                                                                                |
| Host Auth & Action DRI      | `cognia-next`：[connections-api.ts](../../lib/plugin/auth/connections-api.ts)、[action-runner.ts](../../lib/integrations/action-runner.ts)、[db/integrations.ts](../../lib/db/integrations.ts)、[revoke-consumer-access.ts](../../lib/plugin/auth/revoke-consumer-access.ts)、[access-teardown.ts](../../lib/external-services/access-teardown.ts)、[derived-data-registry.ts](../../lib/external-services/derived-data-registry.ts)、[connection-manager.ts](../../lib/plugin/auth/connection-manager.ts) | 修复 `auth.feishu` 交互消歧、强制执行 `networkAccess.rules`、保留在途 `join`/`leave` 晚到响应、收敛 governed actions 与 `jobTargets`、`leave` 并发优先、`integrationActionJobs` 清理与 Q3 撤权协调 |
| Host Runtime & Security DRI | `cognia-next`：[security_store.rs](../../crates/cognia-companion-security/src/security_store.rs)、[data_sync.rs](../../crates/cognia-companion-rpc/src/rpc/data_sync.rs)、[serve-command.ts](../../cli/src/serve/serve-command.ts)、[startup-recovery.ts](../../cli/src/serve/startup-recovery.ts)、[contract.ts](../../lib/plugin/lifecycle/contract.ts)                                                                                                                                                  | 提供 Host 级无正文 `SecurityStore` admission fence（Desktop Tauri + Brain `/internal/_rpc`）、ADR-0245 paired ACL（拒 `restricted` 设备）、ADR-0253/0258/0260 生命周期钩子与 Brain RSS 治理        |
| Connector DRI               | `cognia-next`：[lark dispatcher](../../lib/connectors/adapters/lark/index.ts)，可选复用 [webhook_ingress.rs](../../crates/cognia-connectors/src/webhook_ingress.rs)                                                                                                                                                                                                                                                                                                                                        | 仅 P2 可选 push 增强：在 `ackOnce(true)` 前插 pre-IM typed VC 路由，复用已有 `_cognia_ingest_ack_id` 持久 ACK                                                                                      |
| Audio DRI                   | `cognia-next`：`lib/voice/live/`、[audio-focus.ts](../../lib/runtime/audio-focus.ts) 与最低层 native crate                                                                                                                                                                                                                                                                                                                                                                                                 | 仅 P5 可选本地辅助：保留 B1/B2 回归守卫、接入 `audio-focus`、实现 macOS Core Audio tap 独立授权与回声排除                                                                                          |

#### `action-runner` 与插件调用通道收敛（修复 B-P06 / B-P11 / B-P12）

当前 `cognia-meetings/src/runtime.ts:174` 直接调 `ctx.integrations.authenticatedRequest`（绕过自己在 `integration.ts` 注册的 5 个 actions），同时 `feishu-connection.ts` 在基本写授权中混入了 `feishu-meetings.request.POST`，导致 `sendText` 隔离失效且无法获得动作级审计与重试治理。WP1 必须完成三项收敛：

1. **读写分流 + 强制执行 `manifest.networkAccess.rules` + 取消过宽 `request.POST`**：`action-runner.ts` 的 `defaultAuthenticatedRequest` 在校验 `allowedOrigins` 后必须叠加校验 `manifest.networkAccess.rules`（精确到 HTTP method + path）；**低频写操作（`join`/`leave`/`sendText`）收敛到 `ctx.integrations.executeAction`**（获得持久审计、审批规划、`remoteWriteStartedAt` 与 `idempotency=none` 保护），**高频只读轮询（`fetchPage`/`inspectActive`，每 5 秒一次）继续走受 `networkAccess.rules` 与 read consumer grant 约束的 `authenticatedRequest`**，避免每小时向 `integrationActionJobs` 与 Brain 内存写入 720 条读任务行；基本入会授权**绝不包含** `sendText` 或通配 `request.POST`，`integration.ts` 的 `sendText` handler 同步校验 `allowSendText` 与独立 `vc:meeting.message:write` grant。
2. **Runner 级 outcome-preserving 晚到回执保留与 `jobTargets` 泛化**：
   - 当 `remoteWriteStartedAt !== null` 时，若在途发生撤权、connection revision 变更或取消，`authenticatedRequest` 不得在解析响应体前抛错丢弃 `join`/`leave` 回执，`runIntegrationActionJob` 不得因 `controller.signal.aborted` 丢弃已到达的 `output`；只阻断正文/正常投影，把最小远端 identity/outcome 交给调用方写入 cleanup journal。
   - `joining` 期间收到 `stop` 先给短 grace window 等在途 `join` 回执，避免人为制造 `join_unknown` 孤儿。
   - 泛化 `executeIntegrationAction`、`answerHold` 与 `planAuthenticatedRequest` 三处硬编码的 `githubJobTargets(job)`，为会议 write 新增独立 `meeting` target/category，不依赖 `integration` shadow 默认策略；`meetings.stop` 先 abort 本会话在途 read jobs，并为 `leave` 预留优先级/槽位，防止 `MAX_ACCOUNT_CONCURRENCY = 4` 满槽时跌回 30s `ACTION_DRAIN_INTERVAL_MS`。
3. **对齐 PIN 校验与 PII 门禁**：`cognia-meetings` 在调用 `markJoinDispatched` **之前**校验 9 位会议号与 PIN（并使 Host `MEETING_PIN_VALUE_RE` 与飞书真实密码形态对齐测试）；若 pre-send 本地门禁拒绝，绝不进入 `join_unknown`。

### 4.2 宿主运行时、Paired 与新 ADR 装配边界

| 宿主                      | 插件与 Host 装配现状与边界                                                                                                                                                  | 明确支持阶段                                                                                                                                                                           |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tauri desktop             | 单 owner WebView 加载 `cognia-meetings` 插件；`ctx.dexie` 自动加密；`ctx.ui.openExternalUrl` 走原生 `open_url`；经 `#[tauri::command]` 访 Host fence                        | P0 实验 / P1 有监督试用；睡眠或退出停止执行，不承诺无人常驻                                                                                                                            |
| always-on/headless Host   | `cli/src/serve/` 的 Node brain 经 [durability.ts](../../cli/src/serve/durability.ts) 将每笔 Dexie 事务同步落 SQLite；经 `/internal/_rpc/meeting_fence_*` 访 `SecurityStore` | P2 候选；**启用前须验证**：`feishu-auth`（`headless: "degraded"`）bot 刷新、`HostAuthSecrets`、`ctx.artifact` 无 UI 降级与 `fake-indexeddb` RSS 控制（1500 MiB 告警线）                |
| paired browser/mobile     | `plugin.json` 标 `degraded`（`confidential-exchange-unavailable`）；插件 Dexie 表默认 `syncPolicy: "none"` 且独立插件无 `module.ts`                                         | P1 仅 Desktop 本机操控（paired 标不可用）；WP4 新增窄 Host paired 插件桥接命令与脱敏读投影 RPC，按 **ADR-0245** 拒绝 `restricted` 设备，仅 Owner / `companion_device_promote` 设备可用 |
| standalone browser/mobile | 仅支持 `personal-entry` 官方入口与本地导入/已有只读查看                                                                                                                     | 不承载 bot client secret，不启动 AI attendance runtime                                                                                                                                 |

- **Host fence 的插件→Host 边界与双端传输（WP4）**：前端插件运行在 `@cognia/plugin-sdk` 沙箱内，**不能直接调用 Tauri `invoke` 或 `/internal/_rpc`，也不允许自报 `botDigest` 或 `ownerAccountId`**。因此 fence 由 **Host 在 `action-runner.ts` / 窄 `ctx.integrations` 准入 API 内部强制执行**：Host 自己从 `AuthConnectionRow`（`issuer + clientId + principalKind`）计算 canonical `botDigest`，绑定当前激活 Host 账号为 `ownerAccountId`，插件仅传 opaque `connectionRef` 与 `sessionId/generation`。底层 `crates/cognia-companion-security/src/security_store.rs` 在 Desktop 经窄权限 `#[tauri::command]`（object 返回、不持锁跨 await）接入；在 Headless Brain（`BridgeClient` WS 仅支持 server→brain `event` 与 brain→server `respond`）经 `serve-command.ts` 的 `CompanionTransport` 调用 `cognia-server` 的 `POST /internal/_rpc/meeting_fence_*`，由服务端从已鉴权 brain service token 强制绑定 `ownerAccountId`。
- **Paired 插件桥接与 ADR-0245（WP4）**：独立插件不具备核心模块的 `lib/<id>/module.ts`（无 `hostWriteCommands` / `syncHandlers`）。WP4 在 `protocol/companion-commands.json`、known-command catalog、[data_sync.rs](../../crates/cognia-companion-rpc/src/rpc/data_sync.rs) 与 [desktop-write-source.ts](../../lib/companion/desktop-write-source.ts) 新增窄会议 paired 桥接命令与脱敏读投影 RPC，路由至当前宿主已激活的 `cognia-meetings` runtime（读投影显式剥离 raw pages、cursor、密码与 cleanup authority），并在 Rust 层按 ADR-0245 强制拒绝 `restricted` 配对设备（仅 Owner 或经 `companion_device_promote` 提升的设备可调用）。
- **ADR-0258 / ADR-0260 / ADR-0253 生命周期集成（WP4）**：插件升级/回滚/卸载统一经 [lifecycle contract](../../lib/plugin/lifecycle/contract.ts)（`replacePluginPackage`）先 quiesce 活跃会话；ADR-0260 safe boot（`heldPlugins` / `heldReplays`）下仍须经 Host 暴露未确认远端会话告警与人工清理入口；多租户 `person-brain` 发生 ADR-0253 成员 standing 撤销或组织停用时立即停止正文处理并触发有界清理。

## 5. v1 合同、飞书真实 Wire 协议修正与状态恢复

### 5.1 领域模型与身份绑定（对齐现有 6 张插件表 + Host Fence）

`cognia-meetings` 已在 `src/types.ts` 与 `plugin.json` 中落地的 6 张加密插件表（`sessions`、`operations`、`sourceEvents`、`transcriptSegments`、`artifacts`、`schedules`）保留为业务数据载体，按以下约束补齐缺失不变量：

| 实体 / 边界                   | 既有实现与必需补齐的不变量                                                                                                                                                                                                                                             |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MeetingRef`                  | 保留 `provider / integrationId / accountId / connectionRef / connectionRevision / principalKind="bot" / issuer / number / instanceId`；**新增缓存 `botOpenId`（来自 `/open-apis/bot/v3/info`）**；飞书 `number` 严格限 **9 位数字**，绝不用 `number` 替代 `instanceId` |
| `MeetingSession`              | 保留 `attendance / capture / artifact / personalEvidence` 四态分离、`controlRevision` 与 `contentRevision` 分离、`generation`、`deadlineAt`、`coverage`；`connectionRef` 与 `issuer` 创建后不可换绑                                                                    |
| `ProviderCapabilities`        | 保留 `src/providers.ts` 逐项独立矩阵（`supported / unsupported / unverified`），绝不折叠为单一布尔值；`plugin.json` 的 `headless` 在 P2 验收前不得虚报无条件 `supported`                                                                                               |
| `MeetingPage` / `SourceEvent` | 保留 `incompleteProtocol`（`has_more=true && !page_token`）保护；**修正为按 `*_items[]` 展开并保留原始 event envelope**；无 finality 时保持 `unknown`                                                                                                                  |
| `TranscriptSegment`           | 保留 `speakerId / displayName / startTimeMs / endTimeMs / finality / bookmarked`；未知 speaker 保持 `unknown`；导入字幕区分相对偏移与绝对时间，不伪造 UTC 挂钟时间                                                                                                     |
| `MeetingArtifact`             | 保留 4 套无工具镜头（Summary / Action Items / Decisions & Risks / Follow-up Draft）、`citations`、`coverageSummary` 与 `privateOnly: true`；**发送给 `ctx.ai.chat` 前强制脱敏**                                                                                        |
| Host `SecurityStore` Fence    | **新增（WP4，不在插件 Dexie 内）**：存 canonical bot identity digest（由 Host 从 connection registry 计算）、`allowedOwnerAccountId`、`ownerHostId`、`sessionId/generation` 与 `unresolved` 标记，无正文、不随账号切换或强删释放                                       |

选连校验通过 `service: "auth.feishu"` + `principalKind: "bot"` + `method: "client-credentials"` 由修复后的 Host `connections-api.ts` 精确解析到 `feishu-auth`（**绝不**同时传 `service` 与 `providerId`，并移除 `feishu-connection.ts:169` 落回 user-OAuth 标识的误导 fallback），不把 `feishu-auth` 自报的 `AuthConnectionRow.scopes` 当作 VC 开通证明。单 app/bot 首期仍限单 Host 单活跃会话；P2 若接入同账号跨 Host 的 [ExecutionLeaseManager](../../lib/account-sync/data/leases.ts)（`strict`），其 30s TTL 到期仍**禁止**无核对自动接管。

### 5.2 飞书 `v1.0.98` 精确 Wire 协议修正表（WP0a 必改项）

以下均以官方 `v1.0.98` commit `ac81f5056ab88f37d581d25916f3dab85abfca76` 与本机 `lark-cli 1.0.98 --dry-run` 核验为准，必须同步修正 `cognia-meetings/plugin.json`、`src/feishu-api.ts` 及对应单测（禁止继续用自编 mock 掩盖协议差异）：

| 能力                | 插件当前实现（有误）                                                                       | 官方 `v1.0.98` 精确契约（修正目标）                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Bot 入会 (`join`)   | `POST /open-apis/vc/v1/bots/join`，扁平 `{ meeting_no, password?, ... }`                   | `POST /open-apis/vc/v1/bots/join`，嵌套 `{ join_type: 1, join_identify: { meeting_no }, password?, call_id?, action? }`；`meeting_no` 严限 `^\d{9}$`；HTTP 200 无 `meeting.id` 判 `join_unknown` [F1]                                                                                                                                                                                                                                                                                                  |
| Bot 离会 (`leave`)  | `POST /open-apis/vc/v1/bots/leave`，`{ meeting_id }`（**已正确**）                         | 保持 `POST /open-apis/vc/v1/bots/leave`，`{ meeting_id }`（仅机器人离会，非结束会议） [F2]                                                                                                                                                                                                                                                                                                                                                                                                             |
| 拉取事件 (`events`) | `GET /open-apis/vc/v1/bots/events`（参数正确），但按扁平 `payload.text` 解析               | 保持 `meeting_id / page_size(20-100) / page_token`（并补 `start_time`/`end_time` 供 E4 补拉验证）；**flat-map 嵌套数组**：`transcript_received_items[]`（`speaker.user_name` / `speaker.id` / `text` / `start_time_ms`）、`participant_left_items[]`（`leave_reason: 1=left, 2=meeting_ended, 3=kicked`）、`magic_share_started_items[]`（`share_doc`）、`chat_received_items[]`、`payload.meeting.end_time`；支持 `event_time` RFC3339/秒毫秒归一；识别错误码 `10005`（`bot is not in meeting`） [F3] |
| 共同在会查询        | `GET /open-apis/vc/v1/bots/user_active`，传 `user_id` + `user_id_type`，漏 `meeting_title` | **`GET /open-apis/vc/v1/bots/user_active_meeting`**，仅传 `user_id`（校验 `ou_` 前缀），读取 `meeting_title / topic / meeting_no / meeting_id` [F4]                                                                                                                                                                                                                                                                                                                                                    |
| 会中消息/表情       | `POST /open-apis/vc/v1/bots/messages`，分别用 `text` / `emoji_type`                        | **`POST /open-apis/vc/v1/bots/message`**（单数），统一 `{ meeting_id, msg_type: "text" \| "reaction", content, uuid? }`（`uuid` ≤ 128B） [F6]                                                                                                                                                                                                                                                                                                                                                          |
| Bot 身份与探活      | `getBotInfo()` 吞错，`checkMeetingHealth` 恒返 `healthy`；丢弃 `openId`                    | `GET /open-apis/bot/v3/info`：探活严格抛错上报 `degraded`/`needs-grant`；缓存 `open_id` 到 `MeetingRef.botOpenId` 供识别 `leave_reason=3`（自己被踢）                                                                                                                                                                                                                                                                                                                                                  |

### 5.3 状态机与副作用恢复（修正 B-P06 / B-P09 / B-P12）

```mermaid
stateDiagram-v2
  [*] --> prepared
  prepared --> joining: intent persisted and authorized
  prepared --> cancelled: cancelled before dispatch
  joining --> waiting: provider confirms lobby
  joining --> joined: trusted attendance evidence
  waiting --> joined: admitted evidence
  joining --> join_unknown: ambiguous result or post-dispatch error
  joining --> join_unknown: stop before outcome known
  waiting --> stopping: cancel or deadline
  joined --> stopping: stop or ended/kicked evidence
  join_unknown --> stopping: exact instance reconciled
  join_unknown --> needs_operator: cannot reconcile
  stopping --> left: remote absence confirmed
  stopping --> leave_unconfirmed: no remote proof
  leave_unconfirmed --> left: reconciliation proof
  leave_unconfirmed --> needs_operator: cleanup unavailable
  needs_operator --> left: verified external absence
  prepared --> failed: rejected before remote effect
  joining --> failed: pre-dispatch reject or provider proves no admission
  failed --> [*]
  cancelled --> [*]
  left --> [*]
```

关键修正不变量：

- **严格收紧 `provedNoRemoteEffect`（修复 B-P06 / B-P12）**：一旦 `markJoinDispatched()` 落盘并进入网络调用，只有 **Feishu 服务端明确返回的拒绝错误码**（如 `tenant-not-enabled 20017`、明确未入会拒绝码）才允许落 `failed`；任何超时、断连、5xx、Host `action-runner` 撤权/revision 异常或未知错误一律进入 **`join_unknown`**，绝不解除隔离。所有本地参数/PIN 校验必须在 `markJoinDispatched()` 之前完成。
- **并发 `stopSession` 与 poller 单飞锁（修复 B-P09）**：同一 `sessionId` 的 `stopSession` 共享单飞 Promise（后续并发调用复用/等待当前 stop 而不是再次递增 `generation` 引发 `revision-conflict` 与二次 `leaveBot`）；手动「立即轮询」与定时 poller 共享同一 `PollerHandle.running` 锁，禁止同 cursor 并发翻页。
- **连接变化不死锁（修复 B-P13）**：`handleConnectionChanges` 发现绑定连接断开/撤权/变更时，停止 poller 并置 `capture: "degraded"` 后，须将活跃 `joined`/`waiting` 会话显式转入 `leave_unconfirmed` 或 `needs_operator`（使 UI 恢复/人工确认面板立即可见），而不能永远卡在 `joined`。
- **`reconcileSession` 审计闭环（修复 B-P17）**：所有提前返回路径（手工 `meeting_id`、重试 `leave`、唯一 `user_active_meeting` 命中）均更新该次 `reconcile` operation 为终态（`succeeded` / `failed` / `unknown`），不遗留 `pending`。

```mermaid
sequenceDiagram
  participant UI as MeetingsView / Paired Client
  participant P as cognia-meetings Plugin
  participant DB as Plugin Encrypted Dexie
  participant AR as Host Action Runner & Broker
  participant FNC as Host SecurityStore Fence
  participant FS as Feishu VC API
  UI->>P: join(session, expectedControlRevision, requestId)
  P->>P: validate 9-digit number & PIN before dispatch
  P->>DB: commit intent + markJoinDispatched + generation
  P->>AR: execute join action (opaque connectionRef, idempotency=none)
  AR->>FNC: Host derives botDigest & ownerAccountId, atomic reserve
  AR->>FS: POST /vc/v1/bots/join {join_type:1, join_identify:{meeting_no}}
  FS-->>AR: 200 + meeting.id or error
  Note over AR,P: Mid-flight revoke/cancel still preserves minimal meeting.id for cleanup
  AR-->>P: outcome (meeting.id / error)
  P->>DB: persist instanceId immediately, then transition joined/waiting/join_unknown
  loop bounded polling (single-flight per session, governed read)
    P->>AR: authenticatedRequest GET /bots/events (networkAccess.rules)
    AR->>FS: GET /vc/v1/bots/events
    FS-->>AR: nested *_items[] + has_more + page_token
    P->>DB: CAS(generation) raw + segments + cursor (charge rawBytes only on new events)
  end
  UI->>P: stop(session) [single-flight]
  P->>DB: fence reads/models (bump generation), clear PIN, record cleanup
  P->>AR: priority leave action (bounded grace if join in flight)
  AR->>FS: POST /vc/v1/bots/leave {meeting_id}
  FS-->>AR: outcome + readback
  AR->>FNC: release only on verified remote absence/no-effect
  AR-->>P: left or leave_unconfirmed
  P->>DB: commit terminal left or leave_unconfirmed
```

## 6. 轮询、停止、撤权与调度治理

### 6.1 分页、脱敏模型调用与内容完整性

- **有界轮询与容量控制**：沿用 `DEFAULT_CONFIG` 建议值（5s poll、100 items/page、20 pages/round、5s 预算、50 MiB raw cap；均为 Proposed 控制值，WP0 按实测配额校准）。修复 `store.ts:482,608`：**仅对实际新写入的 `insertedEvents > 0` 计入 `rawBytes`**，避免静默会议空轮询刷爆 50 MiB 额度。
- **游标失效恢复**：保留 `has_more=true && !page_token` 的 `incompleteProtocol` 防护；WP0 E4 实测 `GET /bots/events` 的 `start_time`/`end_time` 参数，若服务端支持则在 `cursor-expired` 时从最后已知时间边界有界重放并去重，无法恢复的区间写 `contentGap`。
- **PII 脱敏前置与 Prompt Injection 隔离（修复 B-P07 / B-P15）**：
  - `summary.ts` 与 `ask.ts` 保持无工具调用（`ctx.ai.chat`）；**将 `session.ref.topic` 移入 `wrapUntrustedContent(...)` 内部**，并为 `ask.ts` 的 `session.notes` 与 `extractStructuredActionItems` 加上硬字符上限。
  - 由于 `cognia-next/lib/plugin/api/ai-provider-api.ts:251-258` 的 `assertNoLeakingPii` 遇敏感信息直接抛 `PluginPiiError` 阻断，且 `cognia-plugins` 不含 `@cognia/redact` 依赖（插件自写正则易与 Host 检测器漂移），WP0a 须在 `cognia-next` Plugin AI API 侧复用既有 `@cognia/redact` 引擎暴露 Host 托管脱敏能力（如 `ctx.ai.redactForModel(text)` 或显式 `piiPolicy: "redact"`，对齐 [plugin-pii-gate.ts](../../lib/plugin/api/plugin-pii-gate.ts) 的 `PluginEgressPiiPolicy` 与 [agent-config-api.ts](../../lib/plugin/api/agent-config-api.ts) 的 `redactForModel`），在摘要头注明已脱敏并保留 `assertNoLeakingPii` 作为最终无条件兜底；被 gate 拦截时展示明确双语提示而非 `unknown`。

### 6.2 停止、撤权与生命周期触发矩阵

| 触发                                      | 本地立即动作                                                                                   | 远端与用户反馈                                                                                                          |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 用户 stop / deadline                      | 单飞锁；增 `generation`；abort 本会话在途 read jobs、停 poll、取消 AI、清 PIN；写 cleanup 记录 | 优先调度 `leave`；若 `join` 仍在途先给短 grace window 等 `meeting.id`；readback 确认，否则 `leave_unconfirmed`          |
| 插件停用 / 升级卸载 / safe boot 隔离      | 经 ADR-0258 `replacePluginPackage` 先 quiesce；ADR-0260 `heldPlugins`/`heldReplays` 下禁新入会 | 活动会话先尝试离会；safe boot 或强制卸载无法清理时仍经 Host 暴露 `join_unknown`/`leave_unconfirmed` 与人工入口          |
| consumer grant 撤销                       | 立即屏蔽后续读取/投影/AI；触发 `derived-data-registry` 清除在线派生数据；会话转未确认可恢复态  | 默认不再调用远端；若采用 Q3 方案 A，须同步改 `revokeConsumerAccess` 与 `access-teardown.ts` 保留 stop-only `leave` 通道 |
| credential revoke / logout                | 先触发 `ConnectionManager.disconnect()` 的有界 fail-open pre-tombstone cleanup，再写 tombstone | 凭据已失效或超时仍允许用户立刻完成撤销，提示远端未确认并保留人工移除指引                                                |
| Host crash / 网络中断                     | 重启 `recoverOnStart()`：未派发 `joining` 取消并清 PIN；已派发 `joining` 必标 `join_unknown`   | 本地/跨 Host 30s lease 到期均**禁止**自动重入；未知状态阻止该 bot 新入会                                                |
| account lock / switch                     | teardown await 至有界截止，停 poll 并关闭旧 partition                                          | 未证实 cleanup 先落盘，Host `SecurityStore` fence 不释放；新账号不可见旧数据且无法复用该 bot                            |
| 成员 standing 撤销 / 组织停用（ADR-0253） | `person-brain` 立即停读正文与模型出站，写未确认 cleanup 标记                                   | 凭据有效且获权时尝试有界 `leave`，否则保留 `leave_unconfirmed` 通知管理员/主持人移除                                    |

### 6.3 定时参会（现有 `schedules` 表 → P2 Host Scheduler）

`cognia-meetings` 已实现本地 `schedules` 表、5 分钟提醒与 10 分钟迟到过期保护（`SCHEDULE_LATE_EXPIRY_MS`）。P1 仅作有监督提醒与一键发起；P2 无人值守沿 [ADR-0128](../content/docs/en/adr/0128-scheduler-host-neutral.md) 与 Host scheduler 集成：触发键 `(scheduleId, providerOccurrenceId, mode)`，绑定固定 Host、bot connection、时间窗与限时 mandate；循环会议按 occurrence 区分，取消/改期先 fence 旧 `generation`。

## 7. 存储、加密、保留与删除生命周期

### 7.1 插件加密表 + Host 无正文 Fence + Brain RSS 预算

- **插件 6 表（`cognia-meetings:*`）**：`sessions`、`operations`、`sourceEvents`、`transcriptSegments`、`artifacts`、`schedules`。已核实 [table-catalog.ts](../../lib/data-governance/table-catalog.ts) 对所有 `<pluginId>:<table>` 自动启用 `contentProtection: "encrypted-content"`、`syncPolicy: "none"`、`deleteCascade: { account: true, plugin: true }`。索引列禁止包含正文、密码或 cursor，查询避开 Dexie `.each()` 加密游标陷阱。
- **Host 级 `SecurityStore` Fence（WP4 新增）**：独立于账号 Dexie，存 `crates/cognia-companion-security/src/security_store.rs`；采用 `reserve → commitJoinIntent + markJoinDispatched → action` 顺序，任何断机保留 reservation，仅在证实远端 absence/no-effect 后释放。
- **`integrationActionJobs` 隔离清理与敏感 payload codec（WP1 新增）**：已确认 [db/integrations.ts](../../lib/db/integrations.ts) 的 `pruneIntegrationRetention()` 只清 `integrationEvents`（30d）与 `integrationAudit`（90d），**完全不清 `integrationActionJobs`**。收敛到 `executeIntegrationAction` 后，WP1 必须为会议 actions 增加短期 sealed PIN ref（不落明文 `password`）、加密/脱敏 `output` ref，以及按 action 隔离的 job retention 清理。
- **Headless Brain 持久化与 RSS 控制（P2 门禁）**：`cli/src/serve/durability.ts` 已保证每笔 Dexie 事务同步落 SQLite（无异步 debounce 丢事务窗口），但 `fake-indexeddb` 全量常驻 Node 堆（告警线 **1500 MiB**）。P2 启用 Brain 前，须将 `sourceEvents` 大体积 raw payload 外置（如 `binary-store` / 独立加密文件）或大幅缩短 Brain 端 raw 保留期（如会话结束且摘要完成后立即清理），防止多场 50 MiB 会话推爆 RSS。

### 7.2 保留、级联删除与撤权清理（修复 B-P13 / B-P14 / B-P17）

- **Proposed 默认保留期**：raw pages / read job payload 最长 24h（Brain 端按会话完成缩短）；逐字稿 7d；摘要 30d；不含正文的操作审计 30d；用户导出到 Workspace Artifact（`ctx.artifact`）的独立副本单独管理，默认不建 embeddings、不入全局记忆。
- **`pruneExpiredData` 一致性（修复 B-P17）**：在单事务内同时清理过期行并重算/同步更新所属 `MeetingSession` 的 `coverage.segmentCount`、`coverage.rawBytes` 与 `artifact` 状态，避免已清理会话仍显示 `artifact: "ready"`。
- **撤权清理（修复 B-P13）**：在 [derived-data-registry.ts](../../lib/external-services/derived-data-registry.ts) 注册 `cognia-meetings` purger（或通过 Host 撤权广播钩子）在 disconnect/revoke 时清除 `sourceEvents`、`transcriptSegments`、`artifacts` 与 `cursor`，保留无正文的最小 cleanup tombstone 直到远端离会确认。
- **强制删除与 Host Fence 独立性（修复 B-P14）**：`deleteSessionCascade({ force: true })` 删除本地正文与记录时须写入最小 tombstone（防止晚到事件/cursor 复活旧内容），并明确提示远端清理证据随之丢失；**Host `SecurityStore` fence 绝不因账号表为空或插件卸载而释放**，重新启用须出示远端 absence 或人工移除证明。

## 8. 权限、网络安全与内容隔离

- **权限交集与飞书最小 Scope（修复 B-P05）**：远端 scope、Host connection、consumer grant、运行 mandate、资源 ACL 取交集。使用 `feishu-auth` 建连时，bot 最小 scope 必须同时包含 **`vc:meeting.bot.join:write`** 与 **`tenant:tenant:readonly`**（`feishu-auth` `describe()` 必查 `/open-apis/tenant/v2/tenant/query`），并放行 `/open-apis/bot/v3/info`；文字发送额外使用 `vc:meeting.message:write` 与独立 consumer grant。
- **Host 级出站路径白名单与 `sendText` 硬隔离（修复 B-P11）**：`action-runner.ts` 对 `authenticatedRequest` 强制执行 `manifest.networkAccess.rules`（方法 + 精确路径，修正为 `/open-apis/vc/v1/bots/message` 与 `/open-apis/vc/v1/bots/user_active_meeting`）；撤销基本写授权里的 `feishu-meetings.request.POST`，`sendText` 仅在独立授权 + `allowSendText=true` 同时满足时放行。
- **不可信内容隔离与共享文档边界（修复 B-P15）**：转写、会议主题（`topic`）、聊天消息与共享文档线索均为不可信数据，统一置于 `wrapUntrustedContent` 内；摘要/问答/待办提取全程无工具调用且发送前脱敏 + 经 Host PII gate。`magic_share_started_items[]` 的 `share_doc` 仅记录线索与 `share_id`，读取原文须单独验证 Docx/Drive ACL。speaker 展示名不得作为权限身份。
- **密码与链接秘密**：PIN 仅存于 `ctx.secrets`（原生 OS Keyring / Web AES-GCM），入队/结束/取消/`recoverOnStart` 均立即销毁；含密码/token 的 URL query 参数在持久化前剥离，绝不入日志或 prompt。

## 9. 本人入会、导入产物与 UI/可访问性

`cognia-meetings` 已实现 Feishu/Lark、Zoom、Tencent Meeting、Teams、Google Meet 五平台官方入口（经 `ctx.ui.openExternalUrl` + `allowedExternalSchemes`）与 VTT/SRT/文本导入。P1/P3 须补齐以下确认缺口：

- **幂等与防重定向（修复 B-P16）**：`openPersonalEntry` 改为**先按 `requestId` 查重/落盘，再调用 `openValidatedExternalUrl`**；收紧 `src/providers.ts` 路径校验——`applink.feishu.cn` / `feishu://open` 仅放行 `/client/vc/join` 等明确会议路径，Zoom / Teams 仅放行官方入会路由，拒绝任意开放重定向路径。
- **证据分层**：继续严格区分 `opened`、`guided`、`user-confirmed` 与 `provider-confirmed`，外部客户端未回调时绝不宣称已入会；不自动开 mic/camera。
- **导入解析与 UI 质量（修复 B-P18 与 P2）**：支持 WebVTT 字母数字命名 cue ID；导入字幕区分相对偏移时间戳（`00:01:23`）与绝对时间；补齐 `filter.bot`、`filter.personal`、`filter.imported` 及操作/状态枚举的 `en` / `zh-CN` 双语 key；修复连接断开后对话框保留失效 `connectionRef`、删除会话时卸载触发 `updateNotes`、关闭创建对话框残留 `password` 状态等 UI 边界问题。
- **可访问性与移动端**：保持停止按钮键盘可达、状态变化适当 `aria-live`（不逐片朗读转写）、焦点管理与双语错误映射；mobile 验收区分 iOS/Android 与 paired/standalone。
- **P5 可选本地音频**：保留已修复的 B1/B2 回归测试并接入 [audio-focus.ts](../../lib/runtime/audio-focus.ts)；macOS Core Audio tap 单独申请 `NSAudioCaptureUsageDescription`、进程过滤、独立 mic 开关与自身 TTS 回声排除，不跨 OS 虚报支持。[P5–P6]

## 10. 其他平台扩展与架构方案取舍

### 10.1 后续平台接入矩阵（P4）

| 推荐顺序        | 接入路线与实现变化                                                             | 发布前必须取得的证据                                                                                                                             |
| --------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| P4a Zoom        | `content-stream`：RTMS 后端 adapter；自建或官方托管 RTMS；本人另走官方链接     | app/host/admin 准入、Developer Pack/审核、stop/reconnect、撤权与成本；无 participant、receive-only，不承诺 AI 发声 [P1]                          |
| P4b 腾讯会议    | 本人入口（插件已有）+ `tmeet`/REST 管理和会后产物；生产凭据由 Host broker 管理 | 官方 CLI 19 个管理/产物工具不含 join/leave/raw audio；先验账号 entitlement 与产物权限；live Bot 等明确 SDK/商务合同 [P4]                         |
| P4c Teams       | 优先 Graph transcripts/RSC 和本人入口（插件已有）；interactive AI 走官方 agent | tenant/admin、speaker/transcription policy、lobby；raw-media 官方不推荐 AI 且需 .NET/Azure Windows 独立 service，不能塞进 Tauri/Next bundle [P3] |
| P4d Google Meet | 官方 URI（插件已有）+ REST 会后产物；可见 AI 独立评估获准服务商                | Media API 2027-01-15 关闭，不作为新依赖；目标 tenant Bot 准入实测；平台 host-control 与服务商说明冲突未消除 [P2]                                 |

新增平台共用 `cognia-meetings` 的会话模型、UI、产物与 Host 治理；需要独立媒体 worker 的平台（Zoom RTMS / Teams）仅向 Host 上报受验签状态与流引用，凭据留在服务端受信边界，不进入静态导出 `app/`。

### 10.2 方案取舍与理由

| 方案                                                    | 价值与代价                                                                                                    | 决策                                 |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| **独立插件 `cognia-meetings` + `cognia-next` 窄治理缝** | 复用已交付插件与自动加密 `ctx.dexie`，零侵入核心 DB 与静态路由；安全/跨账号/paired 边界由 Host 统一兜底       | **推荐**                             |
| 在 `cognia-next` 主仓新建 `lib/meetings/` + 5 核心表    | 与已有 `cognia-meetings` 插件完全重复建设；增加核心 schema 迁移负担、静态包体积与主仓耦合                     | 不采用（已由插件路线取代）           |
| 放开全部 Lark VC CLI，Agent 自行轮询                    | spike 快；桌面限定、受 [runLarkCli](../../lib/skills/built-in/lark/_helpers.ts) 24,000 字符截断、缺恢复 owner | 只作 P0 人工对照实验，不做生产 owner |
| 直接采购通用 Meeting Bot                                | 覆盖部分欧美平台；官方支持表未证飞书/腾讯可用，且不消除准入/撤权/合规问题                                     | P4 按平台独立评估，不替代飞书 P0     |
| 直接接本地系统音频                                      | 适合本人辅助；依赖本人在场与 OS 授权，不是独立 AI 到场                                                        | P5 可选增强（接入 `audio-focus`）    |

## 11. 观测与资源预算

以下为 Proposed 试用预算，P0/P1 采样后由 Product DRI 与 SRE 确认：

| 指标 / 预算                                                              | 采样与告警                                                        | 操作                                                      |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------- | --------------------------------------------------------- |
| 单 app/bot 活动会话 1，单场最长 2h，lobby 5min                           | Host `SecurityStore` fence 与 deadline scan                       | 达限拒绝/请求停止，未清理前不扩并发                       |
| 本地 stop fence p95 ≤ 2s；远端离会确认健康网络 p95 ≤ 30s                 | intent、fence、leave、proof 分段计时；至少 20 次受控样本          | 超 30s 标 `leave_unconfirmed`，不排除未知样本美化成功率   |
| provider 事件产生到持久化 p95 ≤ 15s（仅有可靠 source time 样本）         | 同时报 source-time 缺失率、clock skew、receive-to-commit          | 超阈值分析 poll/backlog/配额；无 source time 不伪造延迟   |
| scripted transcript 唯一短语 recall ≥ 95%，speaker 可识别样本 ≥ 95% 正确 | P0 两人脚本至少 40 条唯一短语，另列 overlapping/unknown/late-join | 不达标降为不完整试用或改产物路线；不是通用 ASR 准确率承诺 |
| backlog 年龄 > 60s / read error 连续 5min                                | queue age、page count、cursor age、429、commit failure            | degraded 与 gap 通知；降频/停读，不无界堆积               |
| 单会有效 raw payload 上限 50MiB（空页不计）；Brain RSS < 1500MiB 告警线  | 计实际新增 bytes/items 与 `durability.ts` RSS 指标                | 达上限停采标 partial；Brain 端外置或即时裁剪 raw payload  |
| summary 每 `(session, kind, coverageRevision)` 最多一次自动触发          | tokens/cost、脱敏计数、PII gate decisions                         | 达预算仅提供逐字稿/手动重试                               |

metrics labels 限 `provider / mode / hostKind / operation / outcome / errorClass`，禁止将 `sessionId / meeting_no / tenant / speaker / 正文 / URL` 作 labels。拟定指标：`meeting_admission_total`、`meeting_active_sessions`、`meeting_remote_unknown_total`、`meeting_stop_fence_seconds`、`meeting_leave_confirmation_seconds`、`meeting_event_persist_seconds`、`meeting_backlog_age_seconds`、`meeting_gap_total`、`meeting_payload_bytes`、`meeting_summary_cost`。任何 `unknown > 0` 当日告警并禁用该 bot 新自动会话。

## 12. 验收标准（A01–A26）与双仓验证命令

以下均为 **待实施/待实测的验收标准**（当前 `cognia-meetings` 的 62 个 mock 单测不构成真环境验收）。

| ID  | 验收与通过条件                                                                                                                                                                                               | 证据 / 主要 owner                                | 阶段                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ | ---------------------------- |
| A01 | 真实飞书一次性会议中 bot 经 `feishu-auth`（含 `tenant:tenant:readonly`）与 `{ join_type: 1, join_identify }` 入会，绑定 `botOpenId`，`meeting.id` 与 roster 对齐；HTTP 200 无 `meeting.id` 判 `join_unknown` | provider trace + roster 截图/回执，QA            | P0/P1                        |
| A02 | 两人脚本含同名 speaker、中英混合、交叠、修订、静音、晚加入；真实 `transcript_received_items[]`（含 `speaker.user_name`）解析 recall ≥ 95%，`leave_reason=2/3` 准确识别散会/被踢                              | 脱敏脚本/转写对照与延迟数据，QA                  | P0/P1                        |
| A03 | page 重复/乱序、20–100 边界、`has_more`/token 四组合、空页不计 `rawBytes`、预算截断、`cursor-expired`（含 `start_time` 实测）与 `pruneExpiredData` 刷新 `coverage`/`artifact` 全部通过                       | `cognia-meetings` 存储/集成单测，Plugin DRI      | P1                           |
| A04 | 含真实邮箱/手机/IP 的转写与笔记经脱敏后顺利通过 `ctx.ai.chat` PII gate 生成 4 套镜头摘要/待办；引用 `[seg_...]` 可跳转，不含不存在的决定                                                                     | 含 PII 预置事实集 + 人工抽查，Product            | P1                           |
| A05 | 首次点「连接机器人」在内置 `lark` 与 `feishu-auth` 共存下无 `ambiguous service` 崩溃；bot/user、两账号、两 issuer、stale revision 均拒绝错配；`checkMeetingHealth` 过期/断网准确报 `degraded`                | Host auth + 插件连接边界测试，Security           | P1                           |
| A06 | `action-runner` 强制执行 `networkAccess.rules`；基本入会授权不含 `request.POST`/`sendText`；未授权 join/send/share 零出站；`integration.ts` `sendText` 同样受 `allowSendText` 门控                           | broker 捕获 + authority tests，Security          | P1/P2                        |
| A07 | 在途 `join` 遇崩溃/5xx/超时/撤权/revision 变更，已派发者绝不误判 `failed`，必入 `join_unknown` 且绝不自动重发；10–11 位数字 PIN 预检在 `markJoinDispatched` 前拦截不误触发 `join_unknown`                    | crash/fault injection tests，Plugin + Host       | P1                           |
| A08 | 没转写（含错误码 `10005`）/无共享文档权限时准确降级；不自动切 user/mic/provider、不循环发测试消息                                                                                                            | fixture + 真实权限不足验证，QA                   | P1                           |
| A09 | `MeetingsView`（无裸露 i18n key）可读写私有转写/摘要并跳转出处；删除后无残留且 `force` 删除留最小 tombstone；工作区导出独立管理                                                                              | 真实 Tauri UI + 存储断言，Plugin DRI             | P1                           |
| A10 | P1 完整真实飞书会议从授权到入会/真实转写/脱敏私有摘要/确认离会端到端跑通；留可读报告                                                                                                                         | Tauri real flow，QA                              | P1                           |
| A11 | 会议正文与远端 `session.ref.topic` 中的 prompt injection 均在 `wrapUntrustedContent` 内且零工具触发；`ctx.ai.chat` 与 HTTP broker PII gate 无条件生效                                                        | redaction/injection integration tests，Security  | P1                           |
| A12 | disconnect/revoke 后晚到 page/模型结果丢弃；`derived-data-registry` 清除插件在线派生数据，保留无正文 cleanup tombstone；`handleConnectionChanges` 转入可恢复态不死锁                                         | lifecycle/delete/revoke tests，Host + Plugin     | P1                           |
| A13 | 本人不入会时注入 `join` 远端生效后崩溃；必须发现**同一** bot 实例并安全清理（核验 `user_active_meeting` 局限）；无可行机制则 P2 fail                                                                         | 真实恢复实验 E2，Plugin + QA                     | P2 门禁                      |
| A14 | 并发 `stopSession`、手动与后台 poller 并发、在途 `join`/`leave` 撤权/abort（Host 不丢 `meeting.id`）、offline、SIGKILL、ADR-0253 standing 撤销均正确 fence 且满足 stop 预算                                  | fault & concurrency matrix，Host + Plugin        | P1/P2                        |
| A15 | 同机两本地账号、强删/切换/重启后均无法绕过 Host `SecurityStore` fence（Desktop Tauri 与 Brain `/internal/_rpc` 均绑定服务端 accountId）；跨 Host 30s lease TTL 到期无静默接管                                | durable fence + dual-account/Host tests，Runtime | P1 本机 / P2 跨 Host         |
| A16 | 恢复旧备份/断连重启/过期 mandate/取消 recurring occurrence 不重新 join/send；超时只补偿读取                                                                                                                  | scheduler + backup fault tests，Core/Data        | P2                           |
| A17 | Desktop / Headless Brain 启动/取消/teardown 单 owner；Brain 验证 `feishu-auth` bot 刷新、`ctx.artifact` 降级与 RSS < 1500MiB；paired 经 Rust 路由操控，Owner 可用、`restricted` 设备（ADR-0245）拒权         | dual-host + paired E2E，Runtime                  | P1 desktop / P2 brain+paired |
| A18 | 开关关闭与 safe boot（ADR-0260 `heldPlugins`/`heldReplays`）仍暴露未确认远端会话与人工清理入口；插件升级/回滚/卸载经 ADR-0258 `replacePluginPackage` 先 quiesce                                              | kill-switch/upgrade/safe-boot tests，Runtime     | P1                           |
| A19 | 5 平台本人入口覆盖正常打开、客户端缺失、密码剥离、过期链接；`openPersonalEntry` 先按 `requestId` 去重再拉起；无回调只显示 `opened`/`guided`                                                                  | macOS + Web/Mobile 矩阵，Plugin + QA             | P3                           |
| A20 | 非法 scheme/伪造域名/`applink` 与 `zoom`/`teams` 开放重定向路径全部拒绝；取消不开 mic/camera；`user-confirmed` 与 `provider-confirmed` 分开；WebVTT 命名 cue ID 与相对时间戳正确                             | parser + import + real UI tests，Plugin DRI      | P3                           |
| A21 | Zoom 无 participant/receive-only，Meet 不依赖关闭的 Media API，Teams/Tencent 显示实际能力；不支持不触发动作                                                                                                  | adapter contract + UI tests，Provider            | P4                           |
| A22 | 每个新平台各有真实准入/内容/停止/产物或本人入口报告；服务商 ACK 不等于 admitted                                                                                                                              | target-tenant smoke，Provider/QA                 | P4                           |
| A23 | 插件 6 表加密读写、`integrationActionJobs` 隔离清理、Brain SQLite 重启恢复、账户切换、导出/恢复与 `SecurityStore` 迁移均通过；禁止 schema 降级                                                               | migration/retention/RSS tests，Host + Plugin     | P1/P2                        |
| A24 | `cognia-meetings` 构建打包、`validatePluginManifest`、双语 i18n、Host 契约/companion 命令/Rust 架构门禁全部通过；无 runtime Next server 依赖                                                                 | 双仓 build + static export + parity gates        | 各阶段                       |
| A25 | 如启用 push，同应用 IM/VC/card 均经单 ingress；VC 在 `lark/index.ts` `ackOnce(true)` 前路由并沿 `_cognia_ingest_ack_id` 持久后 ACK（失败 500 重试）                                                          | wire-level E5 + IM/card regression，Connector    | P2 可选增强                  |
| A26 | 如启用本地音频/AI speech，保留 B1/B2 回归守卫并接入 `audio-focus`；分别验证真实系统音频/会议注入、回声与打断                                                                                                 | native device/provider matrix，Audio             | P5                           |

#### 双仓验证命令

- **`cognia-plugins` 仓（插件实现与打包）**：
  - `pnpm --dir ../cognia-plugins test cognia-meetings`
  - `pnpm --dir ../cognia-plugins build cognia-meetings`（产出 `packages-out/cognia-meetings-1.0.0.zip` 并在真实 `cognia-next` 中走插件安装与 `validatePluginManifest` 验收）
- **`cognia-next` 仓（Host 边界变更）**：
  - 定向单测：`pnpm test -- --runInBand <changed co-located suites>`
  - 静态与构建门禁：`pnpm typecheck`、`pnpm lint`、`pnpm build`、`pnpm lint:static-export`
  - 契约/数据/插件/网络/Rust 门禁（按改动面执行）：`pnpm audit:data-governance`、`pnpm plugin:contract:check`、`pnpm author-types:check`、`pnpm plugin:api-matrix:check`、`pnpm plugin:author-imports`、`pnpm audit:network-egress`、`pnpm companion-api:check`、`pnpm audit:command-parity`、`pnpm audit:rust-architecture`
  - i18n（若改动主仓文案）：`pnpm i18n:build`、`pnpm i18n:build:check`、`pnpm lint:i18n`
  - E2E：`pnpm test:e2e`（参考 [integrations-hub.spec.ts](../../tests/e2e/integrations-hub.spec.ts) 与 [integration-ingress.spec.ts](../../tests/e2e/tauri/integration-ingress.spec.ts)）

## 13. 风险按释放条件治理，无法证明的能力保持关闭

| 风险                                                        | 严重度 / 当前证据                               | 缓解与退出条件                                                                        | owner / 触发动作                              |
| ----------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------- |
| R1 目标租户未开放 bot/content 或真实转写不完整              | 高 / Open（且受 B-P01–B-P04 阻塞）              | 先修 WP0a 协议 Bug，再跑 P0 E1/E3；失败停 participant 或明确试用限制                  | Feishu / Plugin DRI / 不开 P1 试用            |
| R2 join 远端成功但本地丢 `meeting.id`，无法枚举 bot         | 严重 / B-P06 Confirmed + 合同限制 Confirmed     | 修 Host 晚到回执保留 + 插件 `provedNoRemoteEffect` + A13；不自动重发                  | Host + Plugin DRI / P2 阻断                   |
| R3 revoke/断网/standing 撤销后远端仍在会，无远端 TTL        | 严重 / B-P13 Confirmed                          | A12/A14、Q3 teardown 协调、主持人移除 runbook；全撤权如实提示未确认                   | Security/Runtime / 禁新 join，留 cleanup 状态 |
| R4 同 app 多本地账号或多 Host 共享远端 bot                  | 高 / B-P14 Confirmed（现仅账号内 Dexie 互斥）   | WP4 落 Host `SecurityStore` fence + 凭据部署隔离；禁 TTL 自动接管                     | Runtime DRI / 跨账号与 P2 阻断                |
| R5 第二 receiver 竞争及 VC `null -> ackOnce(true)` 静默丢弃 | 高 / VC 丢弃 Confirmed（WS 普通 IM 已持久 ACK） | P1 不依赖 push；A25 在 `ackOnce(true)` 前插 typed VC 路由与 IM 对照                   | Connector DRI / push 开关关闭                 |
| R6 会议正文/密码泄漏、raw `POST` 越权或 prompt injection    | 严重 / B-P07、B-P11、B-P15 Confirmed            | 强制 `networkAccess.rules`、删 `request.POST`、脱敏后再 `ctx.ai.chat`、`topic` 入围栏 | Security + Plugin DRI / P1 阻断               |
| R7 首次建连崩溃、Headless `degraded` 或 Brain RSS 失控      | 高 / B-P05 + 1500 MiB RSS 告警 Confirmed        | 修 `connections-api.ts` 消歧与 `tenant:tenant:readonly`；Brain 外置/裁剪 raw          | Host + Runtime DRI / P0 & P2 阻断             |
| R8 空轮询刷爆 50 MiB 配额、quota/backlog/摘要费用失控       | 中高 / B-P17 Confirmed + 配额 Open              | 仅对新事件计 `rawBytes`、§11 有界预算与背压                                           | Plugin + SRE DRI / 降频、partial、暂停新会话  |
| R9 平台政策/SDK 关停、服务商准入不符                        | 高 / Meet 2027-01-15 关闭等 Confirmed           | P4 每平台新鲜官方合同与目标租户验收，adapter 单独开关                                 | Provider DRI / 关闭该模式保留产物             |
| R10 语音回归、焦点冲突或设备/注入能力误报                   | 中高 / B1/B2 已修，系统音频与注入 Open          | A26 回归守卫 + `audio-focus`；不阻塞文字 P1，不提前开放 audio                         | Audio DRI / P5 阻断                           |
| R11 数据清理失真、`integrationActionJobs` 堆积或旧备份重放  | 严重 / B-P17 Confirmed                          | 修 `pruneExpiredData`、补 job 隔离清理、恢复非终态先隔离                              | Data + Host DRI / 停自动入场，保留只读数据    |
| R12 打开链接误报入会或开放重定向                            | 中 / B-P16 Confirmed                            | 修 `openPersonalEntry` 幂等顺序、收紧路径白名单、证据种类与 UI 分离                   | Plugin DRI / 降为 `opened`/`guided`           |

## 14. 工作包（WP0–WP10）、分阶段发布与回滚

### 14.1 跨双仓可交付工作包（标注已有基础与增量范围）

每个工作包仅一位 accountable owner；具体人员映射在 Q1 决策。

| WP                                   | 仓库归属                         | 唯一 owner         | 已有基础 / 本期增量交付与依赖                                                                                                                                                                                                                                                                                                                                                                                                                        | 独立验证 / 回滚                                                                                      |
| ------------------------------------ | -------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **WP0a 联调前 P0 阻塞修复**          | `cognia-plugins` + `cognia-next` | Meeting Plugin DRI | **无前置**；插件侧修 4 项飞书 `v1.0.98` 协议 Bug（B-P01–B-P04）、`checkMeetingHealth`（B-P08）、并发 `stopSession`/poller（B-P09）、post-dispatch `join_unknown`（B-P06）、补 `tenant:tenant:readonly` 与 `botOpenId`（保持 `service: "auth.feishu"`）；Host 侧同步修 `connections-api.ts` 按 `principalKind`/`method` 消歧、`action-runner.ts` 晚到 `join`/`leave` 响应保留，并在 Plugin AI API 暴露基于 `@cognia/redact` 的 Host 脱敏能力（B-P07） | `cognia-meetings` 真 `v1.0.98` 结构单测 + `cognia-next` 定向 Jest；回滚回旧插件 zip 与 Host 单点补丁 |
| **WP0b 飞书真实合同 spike**          | 实验（无核心改动）               | Feishu DRI         | 依 WP0a + Q1（一次性会议 + `vc:meeting.bot.join:write` + `tenant:tenant:readonly` + `/open-apis/bot/v3/info`）；安装新 zip 跑 E1–E4/E6，实测身份、嵌套转写、空 `meeting` 响应、`start_time` 补拉、停止/孤儿恢复                                                                                                                                                                                                                                      | 保存脱敏实验报告；失败停试用，确认测试 bot 已离会                                                    |
| **WP1 Host 动作治理与安全加固**      | `cognia-next`                    | Integration DRI    | 依 WP0b；`action-runner.ts` 强制执行 `networkAccess.rules`、独立 `meeting` target/category 与三处 `jobTargets` 泛化、`leave` 并发高优、敏感 payload codec/PIN 规则对齐、`integrationActionJobs` 隔离清理；协调 Q3 的 `revokeConsumerAccess` / `access-teardown` / `disconnect` / `derived-data-registry`                                                                                                                                             | A05/A06/A07/A11/A12/A23 单测与契约/egress 门禁；禁新会议写映射，保留受权 cleanup                     |
| **WP2 插件存储、状态与撤权收口**     | `cognia-plugins`                 | Meeting Plugin DRI | **已有 6 张加密 `ctx.dexie` 表与状态机**；依 WP1；写动作（`join`/`leave`/`sendText`）收敛至 governed `executeAction`（移除过宽 `request.POST`）、高频轮询保留受 `networkAccess.rules` 约束的只读 `authenticatedRequest`、修 `integration.ts` `sendText` 门控、修 `handleConnectionChanges` 死锁与撤权清理、修 `reconcileSession` `pending`、修 `pruneExpiredData` 同步刷新与空页 `rawBytes`、`force` 删除最小 tombstone                              | A03/A07/A12/A14 单测与插件打包；回退插件版本，不降 Dexie 版本                                        |
| **WP3 插件摘要安全与 UI/导入打磨**   | `cognia-plugins`                 | Meeting Plugin DRI | **已有 `MeetingsView`/4 镜头摘要/问答/导入/导出**；依 WP0a；`topic` 纳入 `wrapUntrustedContent`、`ask.ts` 字符预算、补齐 `filter.bot/personal/imported` 等双语 key、修 WebVTT 命名 cue ID 与相对时间戳、修对话框 `connectionRef`/PIN/笔记卸载竞态                                                                                                                                                                                                    | A04/A08/A09/A11/A20 单测 + 真实 Tauri UI 验收；降级为只读逐字稿                                      |
| **WP4 Host 跨账号 Fence 与生命周期** | `cognia-next`                    | Runtime DRI        | 依 WP1/WP2；在 Host 动作/集成层内强制执行 `SecurityStore` 无正文 reservation（Host 自算 `botDigest` 与绑定 `ownerAccountId`，Desktop 走 Tauri 命令、Brain 走 `/internal/_rpc`）、paired 会议桥接命令与脱敏读投影 RPC（ADR-0245 拒 `restricted` 设备）、ADR-0253 standing、ADR-0258 `replacePluginPackage` quiesce、ADR-0260 safe-boot 未确认会话告警、Brain raw 外置/RSS 控制与观测 runbook                                                          | A14/A15/A17/A18/A24 + Rust 权限/持久化测试；关闭 admission 保留受权 stop/reconcile                   |
| **WP5 飞书 P1 端到端闭环验收**       | 双仓联调                         | QA DRI             | 依 WP0b–WP4；在真实 Tauri Desktop 安装打包后的 `cognia-meetings` 完成 A01–A12、A14、A15 本机、A18、A23、A24 验收并沉淀观测基线                                                                                                                                                                                                                                                                                                                       | A10 真实会议报告与失败清单；不通过不得开放内部试用                                                   |
| **WP6 无人值守与定时调度（P2）**     | `cognia-plugins` + `cognia-next` | Core DRI           | **插件已有本地 `schedules` 表与提醒**；依 WP4/WP5 且 Q2/Q3 关闭；接 Host scheduler + 限时 mandate + occurrence 幂等 + Brain `feishu-auth` 刷新/`ctx.artifact` 降级实测；评估接 `ExecutionLeaseManager` `strict` 且禁 TTL 自动接管                                                                                                                                                                                                                    | A13–A17、A23 brain 全过；关闭 schedules/admission，保留记录与清理                                    |
| **WP7 本人入会加固与多端实测**       | `cognia-plugins`                 | Meeting Plugin DRI | **插件已有 5 平台入口**；修 `openPersonalEntry` 先去重后拉起、收紧 `applink`/`zoom`/`teams` 路径白名单；完成 macOS / Web / iOS / Android 实测                                                                                                                                                                                                                                                                                                        | A19/A20/A24；禁问题 scheme/provider，回退展示会议号                                                  |
| **WP8 Push 增强（可选）**            | `cognia-next`                    | Connector DRI      | 仅需要 lifecycle/artifact push 时启动，依 WP4；在 `lark/index.ts` `ackOnce(true)` 前插 pre-IM typed VC 路由（复用 `_cognia_ingest_ack_id` 与可选 `webhook_ingress.rs`）                                                                                                                                                                                                                                                                              | A25 + IM/card 回归；关闭 push 回 polling                                                             |
| **WP9 其他平台扩展（P4）**           | `cognia-plugins` + 可选 worker   | Provider DRI       | 依 WP1/WP4 与 Q5；优先 Zoom RTMS 内容流，随后腾讯会议产物/管理、Teams Graph、Google Meet REST                                                                                                                                                                                                                                                                                                                                                        | A21/A22，每平台独立开关与 worker drain                                                               |
| **WP10 本地与交互音频（P5）**        | `cognia-next` + `cognia-plugins` | Audio DRI          | 真实需求确认（Q6）后启动；保留已修 B1/B2 回归守卫并接入 `audio-focus`；再做 macOS Core Audio tap 或获准平台 send-audio                                                                                                                                                                                                                                                                                                                               | A26；停音轨/worker，保留文字与产物能力                                                               |

### 14.2 分阶段发布与回滚门禁

| 阶段              | 入口与范围                                                       | 出口 / 禁止发布条件                                                                      | 发布和回滚                                                                 |
| ----------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| P0 可行性         | 完成 WP0a + Q1 授权测试环境；执行 WP0b                           | 脱敏合同报告 + 真实嵌套转写可读 + 可可靠退会；灰度或内容不可用即中止                     | 仅实验配置，结束全部实例；不分发产品 zip                                   |
| P1 有监督飞书试用 | 完成 WP1–WP5；Tauri Desktop；单 app 单 Host 单会话；人为发起     | A01–A12、A14、A15 本机、A18、A23 desktop、A24 全部通过；任一 P0 缺陷或无法可靠清理即禁发 | allowlist 内部试用 → 小范围；回滚禁新 join、停 AI、保留 cleanup 与只读产物 |
| P2 无人值守       | P1 稳定；WP6；Brain durable/`feishu-auth`/RSS 实测；Q2/Q3 已关闭 | A13–A17、A23 brain 全过；无本人在场恢复失败则硬阻断                                      | 单 Host 少量指定会议起量；默认 off；任何 `unknown > 0` 暂停该 bot 自动入场 |
| P3 本人入口       | WP7 完成（可与 WP6 并行）                                        | A19/A20/A24 实测通过；`opened`/`guided` 与 `provider-confirmed` 严格分离                 | 按平台逐个启用，失败禁单个 parser 不影响 AI cleanup                        |
| P4 其他平台       | Q5 与 WP9；每平台/模式单独准入与成本边界                         | A21/A22 按平台通过                                                                       | Zoom RTMS → 腾讯产物 → Teams/Meet；媒体 service 支持 drain/stop            |
| P5 音频增强       | Q6 与 WP10；保留 B1/B2 回归并接 `audio-focus`                    | A26 与目标 OS/provider 实测通过                                                          | receive/send/local 独立开关；停音轨不影响远端清理                          |

发布顺序：先发布 `cognia-next` Host 侧修复（消歧、晚到回执、`networkAccess.rules`、`SecurityStore` fence 与撤权协调），再分发新版本 `cognia-meetings` zip，最后按 allowlist 开启。升级/回滚/卸载统一经 ADR-0258 `replacePluginPackage` 先 quiesce；真实 credential revoke 始终允许，不被退会无限阻塞。

## 15. 待决策项有推荐，但不视作已获批准

| ID                                       | 选项与推荐                                                                                                                                                                                            | 单一决策 owner / 建议 DDL | 未决影响                                     |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | -------------------------------------------- |
| Q1 目标 app/tenant、指定 Host 与责任人   | 推荐独立测试应用（同时开通 `vc:meeting.bot.join:write`、`tenant:tenant:readonly` 与 `/open-apis/bot/v3/info`）+ desktop P1，P2 切已验证 always-on Host；不复用生产 IM 凭据                            | Meeting DRI / 2026-12-15  | WP0b 真实实验不能开始；WP0a 代码修复可先启动 |
| Q2 无人在场的 readback/远端寿命          | A provider 支持精确查回/幂等/远端到期；B 只做有监督与产物。推荐先在 WP0b 验证 A，不成立采用 B                                                                                                         | Feishu DRI / 2026-12-18   | A13 不过则 P2 永不上线；不虚构 TTL           |
| Q3 stop-only cleanup 授权                | A 明示最小权限、仅已知 instance 的 `leave`（须同步改造 `revokeConsumerAccess`/`access-teardown`/`disconnect` 协调）；B 撤权即停全部调用，由主持人移除。推荐 A，须过安全评审；完整 token revoke 仍走 B | Security DRI / 2026-12-18 | 确定撤权 UX 与 WP1/WP2 实现，不得隐形保权    |
| Q4 默认 retention、脱敏展示与告知        | 推荐 raw 24h（Brain 端随会话裁剪）/ transcript 7d / summary 30d、私有无 embeddings、送 `ctx.ai.chat` 前默认脱敏并标注；也可零保留模式                                                                 | Product DRI / 2026-12-18  | P1 正式试用前定稿；值仍为 proposed           |
| Q5 后续平台和购买边界                    | 推荐 Zoom RTMS 内容流优先，腾讯产物随后，Teams/Meet 按准入；自建/托管 RTMS 分成本评估                                                                                                                 | Product DRI / 2026-12-23  | 不影响飞书 P1；影响 WP9 顺序与服务部署       |
| Q6 AI 是否需要语音、本人是否需要本地录制 | 推荐先文字参会与本人入口；需要时独立立项 local audio（接 `audio-focus`）/ sendAudio，分别授权验收                                                                                                     | Product DRI / 2026-12-23  | WP10 默认不启动，不把未实现音频写成首期支持  |

以上为建议评审截止日期，不是已承诺上线日期；未解决项必须在对应阶段入口显式阻断。

### 15.1 评审与待办记录

| 日期       | 评审角色                                                | 范围                                                                                                                                                                                                                                                                            | 状态                                                                        |
| ---------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 2026-11-18 | Author / repository evidence                            | 首版源码、官方合同与实现路径，形成初版 Proposed 文档                                                                                                                                                                                                                            | 文档审查，不代表实现或批准                                                  |
| 2026-11-18 | Fresh-context adversarial reviewer                      | 跨账号 fence、paired 可达性、stop 与 page commit 竞态、删除不释放 quarantine                                                                                                                                                                                                    | 3 项缺口修订关闭；非实现验收                                                |
| 2026-12-11 | Dual independent `reviewer` subagents + codebase verify | 纳入 `cognia-plugins/plugins/cognia-meetings`（`3d92fd9`）与 `cognia-next`（`ab65586e80`，+886 commits）双仓交叉核验；检出 9 项 P0 联调阻塞（4 项飞书 wire Bug + 3 项 Host 运行时阻塞 + 2 项并发/探活缺陷）与 8 项 P1 安全/治理缺口，并纠偏确认 `<pluginId>:<table>` 已自动加密 | 已重写对齐本方案至独立插件 + Host 窄治理路线；仍为 Proposed，未修改产品代码 |
| 待安排     | Feishu tenant administrator                             | bot 权限（含 `tenant:tenant:readonly`）/灰度、测试会议与告知                                                                                                                                                                                                                    | Pending，Q1 owner 召集                                                      |
| 待安排     | Security / Data / Runtime reviewers                     | `networkAccess.rules`、Q3 stop-only 授权、脱敏策略、`SecurityStore` fence 与 ADR-0245/0253/0258/0260 合规                                                                                                                                                                       | Pending，Meeting DRI 召集                                                   |
| 待安排     | Product / QA                                            | P1 范围、质量预算、后续平台优先级                                                                                                                                                                                                                                               | Pending，Meeting DRI 召集                                                   |

| TODO                                                                     | 唯一 owner         | 建议 DDL   | 可检验交付                                                                          |
| ------------------------------------------------------------------------ | ------------------ | ---------- | ----------------------------------------------------------------------------------- |
| 指定人员与测试 app/tenant/Host（含 `tenant:tenant:readonly`）            | Meeting DRI        | 2026-12-15 | Q1 决策记录与受权测试环境，不保存 secrets 到文档                                    |
| 执行 WP0a：修复插件 4 项 wire Bug + 并发/探活/脱敏 + Host 消歧与晚到回执 | Meeting Plugin DRI | 2026-12-16 | `cognia-meetings` 真 `v1.0.98` 结构单测全过 + `cognia-next` 定向 Jest 全过 + 新 zip |
| 执行 WP0b：真实飞书会议 E1–E4/E6 并判定 Q2                               | Feishu DRI         | 2026-12-18 | 脱敏实验报告与 Q2 结论；不满足条件硬阻断 P2                                         |
| 确认 Q3 stop-only 撤权合同与 Host teardown 方案                          | Security DRI       | 2026-12-18 | Q3 决策记录、权限 schema 与 Host teardown 安全评审                                  |
| 确认 Q4 默认保留、脱敏展示策略与质量评价脚本                             | Product DRI        | 2026-12-18 | Q4 决策记录、A02/A04 评价脚本与数据告知策略                                         |
| 按 WP1–WP7 拆分双仓实施任务并绑定验收 A IDs                              | Meeting DRI        | 2026-12-21 | 双仓排期与回滚 owner；仅在 WP0b 可行后排 P1 试用                                    |
| 确认 Q5 下一平台与 Q6 音频立项                                           | Product DRI        | 2026-12-23 | Q5/Q6 决策，WP9/WP10 独立范围与准入证据                                             |

## 16. Sources 与双仓证据索引

外部合同核验基准为 2026-11-18（实施前再次核验）；CLI 源码固定到官方 `v1.0.98` commit，不把 tag 名与本机二进制等同为供应链证明。

- F1：[Feishu bot join source](https://github.com/larksuite/cli/blob/ac81f5056ab88f37d581d25916f3dab85abfca76/shortcuts/vc/vc_meeting_join.go)；F2：[leave source](https://github.com/larksuite/cli/blob/ac81f5056ab88f37d581d25916f3dab85abfca76/shortcuts/vc/vc_meeting_leave.go)。
- F3：[events source / pagination](https://github.com/larksuite/cli/blob/ac81f5056ab88f37d581d25916f3dab85abfca76/shortcuts/vc/vc_meeting_events.go)；F4：[active visibility contract](https://github.com/larksuite/cli/blob/ac81f5056ab88f37d581d25916f3dab85abfca76/skills/lark-meeting/references/lark-vc-meeting-list-active.md)。
- F5：[VC event identities](https://github.com/larksuite/cli/blob/ac81f5056ab88f37d581d25916f3dab85abfca76/events/vc/register.go)；F6：[meeting text/reaction](https://github.com/larksuite/cli/blob/ac81f5056ab88f37d581d25916f3dab85abfca76/shortcuts/vc/vc_meeting_message_send.go)；F7：[Feishu long connection](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-)。
- P1：[Zoom bot → RTMS blueprint](https://developers.zoom.us/blueprints/migrate-bot-to-rtms/)；P2：[Meet release notes / Media API closure](https://developers.google.com/workspace/meet/release-notes)。
- P3：[Teams raw-media intended use](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/calls-and-meetings/real-time-media-concepts) 与 [hosting requirements](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/calls-and-meetings/requirements-considerations-application-hosted-media-bots)。
- P4：[Tencent official CLI](https://cloud.tencent.com/document/product/1095/133827)；P5：[Granola privacy model](https://www.granola.ai/security)；P6：[Apple Core Audio tap](https://developer.apple.com/documentation/coreaudio/capturing-system-audio-with-core-audio-taps.md)。
- P7：[Recall media output contract](https://docs.recall.ai/docs/stream-media)。
- 独立插件源码（同级仓库）：`cognia-plugins/plugins/cognia-meetings/`（`plugin.json`、`src/feishu-api.ts`、`src/feishu-connection.ts`、`src/integration.ts`、`src/runtime.ts`、`src/store.ts`、`src/state-machine.ts`、`src/summary.ts`、`src/ask.ts`、`src/providers.ts`、`src/transcript-import.ts`、`src/ui/*`）。
- 本地审计与研究：[主 ledger](../evidence/2026-11-17-meeting-participation-gap-audit.md)、[飞书研究](../research/2026-11-18-feishu-meeting-contract-research.md)、[跨平台研究](../research/2026-11-18-meeting-provider-access-research.md)。本方案不关闭其中真实 provider、native、恢复与语音残余风险。
