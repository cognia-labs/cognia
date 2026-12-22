# 桌宠对话伴侣实施计划（ADR-0273）

日期：2026-12-20
状态：已评审（2026-12-20，Q1–Q7 与第 13 节新增默认值全部采纳建议）；ADR-0273 已接受；P1 进行中（WP1–WP7 已实现，P2 的 WP8、WP9 已实现，P3 的 WP10–WP12、P4 的 WP13 已实现；P0 第 1 项已通过，第 2、3 项待使用者确认）
关联：[ADR-0273](../content/docs/en/adr/0273-the-desktop-pet-is-an-agent-you-talk-to-in-one-conversation.md)（取代 ADR-0058，修订 ADR-0219）；术语见 `CONTEXT.md`「Desktop pet」一节。
深度：重（UI、Dexie、AI 运行时、Tauri 窗口与 capability、插件契约、配对协议、工作流节点、`cognia-plugins` 仓库）
证据基线：`dev` 的 `6548df4602`。下文「已确认」指在该版本代码里读到；「推断」指由已确认事实推出；「待定」指需评审或真机才能决定。

## 摘要

- **改什么。** 桌宠从“养成游戏 + 一条更弱的私有聊天”改为“一个 Agent + 一条主聊天模型里的长期对话”。桌面上保留立绘，新增毛玻璃桌宠卡片承载对话、紧凑输入框和活动托盘。卡片只是主窗口运行时的视图。桌宠可以在上限内主动推送，插件、工作流和其他对话的 Agent 可以投递消息。
- **为什么。** 旧链路回复 80 token、无流式无链接、记忆只读、拒答用户自己的字、窗口 15 秒即销毁（ADR-0273「背景」）；子系统 293 个源文件中大部分服务于养成，状态还要跨窗口镜像。
- **影响面。** 删除 `lib/pet/` 大部分子目录、`components/pet/console/`、快捷窗口；Dexie 升版本（养成表置 `null`，新增两张小表）；插件契约（`ctx.pet`、钩子、新权限）改两次、各重建一次 authoring kit；配对协议删 8 个、加 1 个命令；工作流删 2 个节点、加 1 个；`cognia-plugins` 删 `pet-daily-quests`。用户的养成进度和旧桌宠对话丢失，不迁移。
- **需要评审决定。** Q1–Q7（见文末），其中 Q1 桌宠状态的存放位置、Q2 桌宠对话的标记方式、Q6 兴趣简报的两步执行会影响 P1/P3 的数据结构。

约束沿用仓库规则：每阶段完整交付（无占位）；死代码直接删；每个新增或改动的源文件带同目录测试；中英文案走 `i18n/messages/{en,zh-CN}/**`；用户可见的阶段各一份 changeset（`cognia-next`，minor）；只暂存自己改过的路径。

## 1. 目标与范围

### 目标（与第 9 节验收一一对应）

| #   | 目标                             | 可度量的完成标准                                                                                            |
| --- | -------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| G1  | 桌宠是一个 Agent，有一条长期对话 | 首次打开卡片可选 Character 或创建模板；对话置顶、带标识、「清空对话」可用；换桌宠后旧对话变普通对话         |
| G2  | 卡片里的对话与主聊天等价         | 同一轮次在卡片与主窗口逐 token 一致；审批在卡片内可答；链接在系统浏览器打开；收起再打开草稿与滚动位置保留   |
| G3  | 窗口行为符合 ADR-0273 §4、§6     | 立绘与卡片两个窗口；卡片失焦不关、可钉住、跟随立绘、边缘翻转；毛玻璃按平台降级；快捷键默认不绑定            |
| G4  | 养成完全移除                     | 代码、设置、数据表、插件钩子、Agent 工具、工作流节点、远程命令中不再出现养成概念；`pnpm audit:modules` 通过 |
| G5  | 附件、截屏、听写（P2）           | 卡片内三项与主输入框行为一致                                                                                |
| G6  | 主动推送与投递（P3）             | 三个推送源按上限、安静时段、勿扰运行；投递以来源卡片出现，受每源上限与屏蔽约束                              |
| G7  | 活动托盘（P3）                   | 托盘覆盖对话、Squad、工作流、外部 Agent、定时任务；非对话类完成工作的“已查看”在重启后保留                   |
| G8  | 卡片内实时语音（P4）             | 通话视图、转写按轮入对话、审批在卡片内                                                                      |

### 范围之外

- **不做：** 养成的任何保留形态；多个同时在线的桌宠；推送发系统通知；投递经模型改写；从记忆自动推断兴趣；Windows Acrylic；手机或 Web 上的桌宠窗口（ADR-0058 D9 不变）。
- **不迁移：** `petConversationV2`、养成表、桌宠 soul。仍含 `action.pet.interact` / `trigger.pet.event` 的工作流不改写，显示为未知节点。
- **延后但兼容：** 日历类连接器作为问候的日程来源（Q3）；Linux 上的全屏检测（§4.8）。

## 2. 现状核对

| 位置                                                                  | 事实                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 状态                                                                           |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 规模                                                                  | 源文件 `lib/pet/` 165、`components/pet/` 98、`hooks/pet/` 30、`stores/pet/` 1、`src-tauri/src/pet_window/` 5；文案 `i18n/messages/en/pet.json` 866 行、`settings/pet.json` 452 行                                                                                                                                                                                                                                                                                                                                       | 已确认                                                                         |
| 模块清单                                                              | `lib/pet/module.ts`：拥有 `app/(window)/pet-overlay/`、`app/(window)/pet-popup/`、`components/settings/pet/`、`lib/db/pet-*.ts`、`lib/tauri/pet-window.ts`；依赖 attention、background-tasks、capture、chat、git、memory、plugin、share、squads、terminal、twin、workflow；贡献 `/pet` 斜杠命令（含 feed/play 等参数）、5 个工具、工作流节点、5 张表的同步、`pet-assets-backup` 端口。`components/pet/module.ui.ts`：`chat.footer` 槽位、设置分区（`hostOperation: "pet_get"`）、`pet-mount` / `pet-status` 两个 effect | 已确认                                                                         |
| 立绘窗口                                                              | `src-tauri/src/pet_window/mod.rs`：`WebviewWindowBuilder::new(app, "pet", WebviewUrl::App("pet-overlay"))`，透明、无边框、置顶、不进任务栏、不可缩放、无阴影、初始不可见；位置由 `PetSettings` 持有，`lib.rs` 把 `pet` 排除在窗口状态插件外                                                                                                                                                                                                                                                                             | 已确认                                                                         |
| NSPanel                                                               | `macos_panel.rs`：`apply_pet_panel_behavior` 用 `tauri_nspanel` 转成 `PetSpritePanel` / `PetReadOnlyPanel` / `PetPopupPanel`，必须在主线程；集合行为含 `FullScreenAuxiliary \| CanJoinAllApplications`；非 macOS 为桩                                                                                                                                                                                                                                                                                                   | 已确认                                                                         |
| 快捷窗口                                                              | `popup.rs`（`pet-popup`，589 行）；`reclaim.rs` 回收隐藏的 NSPanel，**同时服务用量坞**                                                                                                                                                                                                                                                                                                                                                                                                                                  | 已确认                                                                         |
| 落脚面                                                                | `surfaces.rs` 提供窗口顶边（攀爬用），`lib/pet/perf/occlusion.ts` 也用它判断立绘被完全遮挡以停止动画                                                                                                                                                                                                                                                                                                                                                                                                                    | 已确认                                                                         |
| 命令                                                                  | `lib.rs` 注册 `open_pet_window` 等 12 个立绘命令和 `open_pet_popup` / `close_pet_popup` / `pet_popup_resize`                                                                                                                                                                                                                                                                                                                                                                                                            | 已确认                                                                         |
| capability                                                            | `src-tauri/capabilities/pet.json`：窗口 `pet`、`pet-popup`；`core:default`、事件监听、`core:webview:default`、7 个窗口权限、`allow-pet-app-commands`                                                                                                                                                                                                                                                                                                                                                                    | 已确认                                                                         |
| 帧归约                                                                | `applySdkEvent(messages, event)`（`lib/chat/sdk-message-adapter.ts`）是纯函数，返回 `{ messages, turnComplete }`；手机远程会话 `hooks/data/use-remote-session-stream.ts` 已用它从 `claude://message` 渲染直播会话                                                                                                                                                                                                                                                                                                       | 已确认                                                                         |
| 非打开会话的审批                                                      | `hooks/chat/agent-chat-events.ts`：`isSessionOpen` 为假且无远程控制租约时，权限请求被**自动拒绝**（“auto-denied: session not open”）                                                                                                                                                                                                                                                                                                                                                                                    | 已确认                                                                         |
| 跨窗口请求                                                            | `lib/tauri/glance.ts`：`glance://request` / `glance://result`，`emitTo` 主窗口，带 `requestId` 与 `consumer`，主窗口按窗口标签回送；`parseGlanceRequest` 校验                                                                                                                                                                                                                                                                                                                                                           | 已确认                                                                         |
| 输入框                                                                | `ComposerBox`（`components/chat/composer/composer-box.tsx`）已有 `compactLayout` 属性；附件 `attach-menu.tsx`、截屏 `lib/ui/screenshot.ts`、听写 `dictation-*.tsx`                                                                                                                                                                                                                                                                                                                                                      | 已确认                                                                         |
| 审批 UI                                                               | `components/chat/tool-approval-dialog.tsx`；本地应答 `resolveLocalApproval`，审批卡在 chat store（`clearApproval`）                                                                                                                                                                                                                                                                                                                                                                                                     | 已确认                                                                         |
| 对话字段                                                              | `ChatSession`（`packages/plugin-contract/src/types/agent-config/index.ts`）：`kind`、`characterId`、`pinned`、`archivedAt`；置顶写入 `bulkSetPinned`（`hooks/chat/use-sessions.ts`，先走 host-state 意图）                                                                                                                                                                                                                                                                                                              | 已确认                                                                         |
| 未读与「需要你」                                                      | `lib/chat/unread-sessions.ts`（唯一定义，`sessionState` 同步）；`useSessionNeedsYou`                                                                                                                                                                                                                                                                                                                                                                                                                                    | 已确认                                                                         |
| 灵动岛                                                                | `projectIslandState`（`lib/island/projection.ts`）读 `fleet.sessions`、`attention`、对话事实；由 `components/providers/initializers/island-initializer.tsx` 喂入；无未读、无定时任务                                                                                                                                                                                                                                                                                                                                    | 已确认                                                                         |
| 定时任务                                                              | `subscribeToTaskExecutions`（`lib/scheduler/task-scheduler.ts`），并镜像到 BroadcastChannel `cognia-scheduler-executions`；`use-pet-scheduled-reminder.ts` 在任务到期时做动作并发通知中心提醒                                                                                                                                                                                                                                                                                                                           | 已确认                                                                         |
| 后台轮次                                                              | `runAndCaptureAssistantReply` 持执行租约跑一轮、不自己落库；`ExecutionLegKind` = chat / workflow-step / scheduled / connector / subagent / goal / team（`lib/execution/types.ts`）                                                                                                                                                                                                                                                                                                                                      | 已确认                                                                         |
| 推送引擎                                                              | `lib/pet/llm/proactive/`：`gate.ts`（勿扰 → 每日上限 → 最小间隔，纯函数）、`activity-signal.ts`、`triggers.ts`；计数器存在 `petProfile` 行上（`scheduler-state.ts`）；专注结束时间也在 `petProfile`（`lib/pet/focus/focus.ts`）                                                                                                                                                                                                                                                                                         | 已确认                                                                         |
| 安静时段                                                              | `PetSettings.quietHours`（默认 `null`）走 `lib/notifications/policy/quiet-hours.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                     | 已确认                                                                         |
| 插件                                                                  | 权限清单由 `packages/plugin-contract/contract/catalog.json` 经 `scripts/plugin/generate-contract.mjs` 生成（`pnpm plugin:contract:check`）；钩子在 `contract/plugin-points.json`；`lib/plugin/api/pet-api.ts`、`permission-guard.ts`、`rate-limiter.ts`；唯一调用方 `plugins/pet-daily-quests`；kit pin `lib/plugin/distribution/authoring-kit.json`（v0.2.9）                                                                                                                                                          | 已确认                                                                         |
| 工作流                                                                | 节点定义 `lib/pet/workflow-nodes.ts`、触发 `lib/pet/workflow-trigger.ts`；目录 `lib/workflow/nodes/catalog.ts`、参数 `params-schemas.ts`、订阅 `runtime/trigger-subscriptions.ts`、`webhook-bridge.ts`；Rust `crates/cognia-scheduling/src/workflow/types.rs` 的 `TRIGGER_KINDS`；检查器 `node-config-registry.tsx`；夹具 `lib/dev/workflow-fixtures.ts`、`crates/cognia-cli/assets/author-types.json`                                                                                                                  | 已确认                                                                         |
| 配对协议                                                              | `protocol/companion-commands.json`（contractVersion 4）及请求、响应 schema，含 9 个 `pet_*`；`pnpm companion-api:gen` 生成 `crates/cognia-companion-contract/src/generated/known_commands.rs`；门禁 `audit:companion-command-manifest`；桌面分派 `lib/pet/remote/host-dispatch.ts`                                                                                                                                                                                                                                      | 已确认（文件在本仓库）；是否在 `cognia-services` 有镜像：待定，P1 WP7 开头核实 |
| Dexie                                                                 | 版本 281；桌宠表：`petProfile`、`petCharacterBindings`、`petActivityLog`、`petAchievements`、`petModels`、`petModelFiles`、`petInventory`、`petSpritePacks`、`petConversationV2`、`petMediaPacks`；`CORE_TABLE_NAMES` 与备份、同步清单（`lib/data-governance/table-catalog.ts`）均引用                                                                                                                                                                                                                                  | 已确认                                                                         |
| E2E                                                                   | `tests/e2e/pet/nurture-lifecycle.spec.ts`、`appearance-governance.spec.ts`、`tests/e2e/tauri/pet/cursor-position.spec.ts`                                                                                                                                                                                                                                                                                                                                                                                               | 已确认                                                                         |
| 隐藏主窗口时的 WebView 节流、未打开对话的回复落库、NSPanel 上的毛玻璃 | 代码里无法判断                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 待定，P0 真机验证                                                              |

## 3. 设计

### 3.1 总体结构

结论：**一个运行时（主窗口），三个视图（主窗口、桌宠卡片、立绘）。** 卡片只渲染广播帧，所有写操作经桌宠桥交给主窗口。

```mermaid
flowchart LR
  subgraph Card["桌宠卡片窗口 pet-card"]
    CV["对话视图<br/>时间线分页 + applySdkEvent"]
    CB["紧凑输入框"]
    TR["活动托盘"]
  end
  subgraph Figure["立绘窗口 pet"]
    FG["表情 / 拖拽投掷 / 视线"]
  end
  subgraph Main["主窗口"]
    BR["桌宠桥服务<br/>cognia-pet-card"]
    PR["桌宠运行时<br/>推送 · 投递 · 立绘状态"]
    CH["聊天运行时<br/>resolveSendOptions · Dexie"]
    AT["灵动岛投影 · 未读 · 已查看"]
  end
  SC[("Node sidecar")]
  CB -->|send / approve / timeline| BR --> CH -->|sendPrompt| SC
  SC -->|"claude://message 广播"| CV
  SC -->|"claude://message"| CH
  PR -->|"runAndCaptureAssistantReply"| SC
  PR -->|"立绘快照 cognia-pet-figure"| FG
  AT -->|"pet://activity"| TR
```

### 3.2 关键决定

| 决定           | 选择                                                                                                                                                                                       | 备选                                                                                 | 理由                                                                                                         | 代价                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| 卡片如何流式   | 历史：时间线分页（与配对设备同一投影 `readTranscriptTimeline`），由共用的 `TranscriptTimelineSurface` 绘制；进行中的轮次：订阅广播 `claude://message`，按会话过滤，用 `applySdkEvent` 归约 | 主窗口转发增量；借用 `transcript://live` 帧                                          | 广播已到达所有窗口（`host.rs:56`），归约器已是纯函数且手机端已这样用；历史走现成分页，不在卡片里重建消息存储 | 卡片需处理“快照与直播帧的衔接”（§5）                                                                                    |
| 卡片如何写     | 请求-响应通道 BroadcastChannel `cognia-pet-card`（与立绘桥 `cognia-pet-figure` 同一做法），信封带 `requestId`，来源必须是 `pet-card`                                                       | `emitTo` 的 `pet://request` / `pet://result`；卡片直接调 sidecar IPC；卡片直写 Dexie | 发送参数只在主窗口解析；Dexie 单写者；同源窗口间不需要 Rust 中转，浏览器里也能测                             | 每次操作多一次窗口间往返（本机，毫秒级）                                                                                |
| 审批如何到卡片 | 卡片在场时向主窗口续租（`presence`，45 秒有效、15 秒续一次），主窗口按租约对桌宠对话 `retainPane(conversationId, "pet-card")`；审批经桥推给卡片                                            | 让 `isSessionOpen` 永远对桌宠对话为真                                                | 否则审批会被自动拒绝；`isSessionOpen` 已按窗格计数，无需新增来源；租约过期或卡片离开即释放                   | 已核实（P0 第 1 项）：隐藏窗口的定时器只被钳到约 2 秒、不挂起；卡片收起只隐藏窗口，租约照常续，未改为随原生窗口生命周期 |
| 桌宠状态存放   | 新单例表 `petState`（Q1）                                                                                                                                                                  | 继续用 `petProfile` 改形状；放进 `petSettings`                                       | `petProfile` 满是养成字段，留名会误导；计数器与指针不是设置，不该随设置同步                                  | Dexie 多一张表                                                                                                          |
| 桌宠对话标记   | `petState.conversationId` 指针（Q2）                                                                                                                                                       | 新 `SessionKind` "pet"                                                               | 不动遍布全仓库的 `kind` 分支；配对设备上本来就是普通对话                                                     | 侧栏判断“是否桌宠对话”要读 `petState`                                                                                   |
| 推送执行       | `runAndCaptureAssistantReply` + 新 `ExecutionLegKind` "pet"（Q4）                                                                                                                          | 复用 "scheduled"                                                                     | 用量与执行面板能单列桌宠推送                                                                                 | 驾驶舱标签与筛选加一项                                                                                                  |
| 兴趣简报       | 两步：研究在临时会话里跑，有新内容才在桌宠对话里推送（Q6）                                                                                                                                 | 直接在桌宠对话里跑                                                                   | 避免对话里堆满“今天没有新消息”                                                                               | 每次简报两次模型调用                                                                                                    |
| 投递进入上下文 | 存为带 `petDelivery` 元数据的消息用于显示；经桌宠模块的 `context` 贡献把未读过的投递作为引用数据送给模型                                                                                   | 伪造一轮用户消息                                                                     | SDK 会话有自己的转写，写 Dexie 不会进上下文；`context` 是仓库规定的注入点                                    | 投递在下一轮才被模型看到                                                                                                |

## 4. 契约与数据

### 4.1 所有权

| 部件                                                        | 所有者                                       | 使用方                     |
| ----------------------------------------------------------- | -------------------------------------------- | -------------------------- |
| `petState`、`petSettings`、桌宠桥服务、推送、投递、立绘状态 | `lib/pet`（模块 `pet`），主窗口              | 卡片、立绘、设置、远程页   |
| 卡片窗口、立绘窗口、NSPanel、毛玻璃                         | `src-tauri/src/pet_window/`                  | `lib/tauri/pet-window.ts`  |
| 对话、消息、审批                                            | `chat` 模块（不变）                          | 桌宠桥服务                 |
| 已查看记录、定时任务行                                      | `lib/island`（新增表 `runAcknowledgements`） | 活动托盘、灵动岛、托盘面板 |
| 投递 API、`pet:deliver`                                     | 插件契约 + `lib/plugin/api/pet-api.ts`       | 插件                       |
| `action.pet.deliver`                                        | `lib/pet/workflow-nodes.ts`                  | 工作流运行时               |
| 远程桌宠页                                                  | `app/(app)/me/pet/` + `lib/pet/remote/`      | 配对手机 / 浏览器          |

### 4.2 桌宠桥

实现：`lib/pet/card/`（`protocol.ts` 形状与解码、`bridge.ts` 两端、`service.ts` 主窗口服务、`transcript-source.ts` 卡片的转写源、`live-tail.ts` 帧归约、`main-state.ts` 状态推导），主窗口端由 `components/pet/pet-card-host.tsx` 接线，`PetMainRuntime` 只在 Tauri 里挂载它。

通道是 BroadcastChannel `cognia-pet-card`（立绘桥 `cognia-pet-figure` 的同一做法）。信封 `{ v: 1, t: "request" | "result" | "event" }`；请求带 `requestId` 与 `source: "pet-card"`，主窗口逐字段校验：未知 `kind`、缺 `requestId`、来源不是卡片一律不执行（格式错的请求回 `failed`）。超时 10 秒；卡片连接时按 1s、3s、7s 重试，仍无应答显示“打开主窗口”。改写类请求（`send`、`abort`、`approve`、`dismissApproval`、`markRead`、`clear`、`choosePet`）按 `requestId` 记住答复（最近 128 条），重发得到同一答复；凡带 `conversationId` 的请求先核对它仍是桌宠对话，否则回 `conversation-changed`（无桌宠时 `no-pet`）。

| `kind`                                                                    | 入参                                                                                                  | 结果                                                                                              | 幂等                                               |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `snapshot`                                                                | —                                                                                                     | 桌宠 Character（无则 `null`）、`conversationId`、`dndUntil`、对话状态、待答审批、进行中轮次的消息 | 只读                                               |
| `presence`                                                                | 可选 `leaving`                                                                                        | `{ held }`：主窗口为桌宠对话登记卡片窗格，45 秒内未续则释放                                       | 续租                                               |
| `timeline`                                                                | 时间线分页请求（`TRANSCRIPT_TIMELINE_PAGE_MAX`）                                                      | 一页时间线（配对设备同一投影）；转写错误码（如 `TRANSCRIPT_STALE`）原样返回                       | 只读                                               |
| `turnMessages`                                                            | 轮次详情分页请求                                                                                      | 该轮的一页消息                                                                                    | 只读                                               |
| `media`                                                                   | `conversationId`、64 位十六进制哈希、`thumbnail` / `canonical`                                        | 字节与类型；只给该对话引用过的媒体                                                                | 只读                                               |
| `send`                                                                    | `conversationId`、`clientRequestId`、`text`、可选 `attachments`（`uploadId` 列表）与 `confirmedLarge` | 输入进入转写即 `accepted`（不等轮次结束），或 `busy` / `failed`                                   | 同一 `conversationId` + `clientRequestId` 只发一次 |
| `abort`                                                                   | `conversationId`                                                                                      | `stopped` 或 `idle`                                                                               | 重复无副作用                                       |
| `approve`                                                                 | `conversationId`、`approvalRequestId`、`decision`、可选 `message` / `updatedInput` / `forRequest`     | 结果；已答过回 `already-resolved`，不允许“总是允许”回 `not-permitted`                             | 按 `requestId`                                     |
| `dismissApproval`                                                         | `conversationId`、`approvalRequestId`                                                                 | 只清掉已中断的审批提示                                                                            | 重复无副作用                                       |
| `markRead`                                                                | `conversationId`、`readThrough`（卡片看到的未读水位）                                                 | 结果；水位之后到达的消息不被清掉                                                                  | 单调                                               |
| `clear`                                                                   | `conversationId`、`confirm: true`                                                                     | 新 `conversationId` 与旧对话是否保留                                                              | 按 `requestId`                                     |
| `openInMain`                                                              | `conversation` 或 `pet-settings`                                                                      | 结果                                                                                              | —                                                  |
| `pickerOptions`                                                           | —                                                                                                     | 可选的 Character（id、名称、头像色与表情）                                                        | 只读                                               |
| `choosePet`                                                               | `{ characterId }` 或 `{ template: { name } }`                                                         | 新桌宠对话 id                                                                                     | 按 `requestId`                                     |
| `activity`（P3）                                                          | —                                                                                                     | 托盘快照                                                                                          | 只读                                               |
| `attachmentChunk`                                                         | `conversationId`、`uploadId`、文件名、类型、总大小、序号、字节（每块 1 MB）                           | `state`：接下来要哪一块、处理中、可发送或被拒原因；不认识的上传回 `attachment-missing`            | 按序号去重                                         |
| `dictationStart` / `dictationAudio` / `dictationStop` / `dictationCancel` | `dictationId`；开始带 `conversationId`，音频带采样率与样本                                            | 开始与接收确认；停止回转写文字；失败回 `dictation` 并附引擎错误码                                 | 开始与停止按 `requestId`；新的听写结束上一个       |
| `dictationFormat`                                                         | `conversationId`、`text`                                                                              | 整理后的文字，失败回 `dictation` 并附原因                                                         | —                                                  |
| `attachmentDiscard`                                                       | `uploadId`                                                                                            | 结果                                                                                              | 重复无副作用                                       |

错误码：`no-pet`、`conversation-changed`、`busy`、`already-resolved`、`not-permitted`、`not-found`、`transcript`（带原错误码）、`attachment-missing`、`attachment-pending`、`attachment-rejected`、`attachments-large`（带估算 token 数）、`dictation`（带引擎错误码）、`unavailable`、`failed`。计划初稿里的 `pii-blocked` 不存在：用户打的字不过门禁（§6）。`send` 不返回 `userMessageId`：发送参数没有调用方指定 id 的入口，卡片显示待发气泡，直到时间线修订号越过受理时的修订号。

主窗口发往卡片的事件：`ready`（主窗口桥启动）、`conversation-changed`（换桌宠、清空、桌宠 Character 改名或换头像）、`state`（运行状态、错误、排队的追问、未读与水位、转写修订号；去重后才发）、`approvals`、`attachment`（交来的文件进行到哪一步）、`dictation`（开始录音、临时文字、错误）、`activity`（P3）。发往立绘的状态走立绘桥 `cognia-pet-figure` 的快照（WP6，不另设 Tauri 事件）：`activity`（`idle`、`thinking`、`speaking`、`waiting`、`error`，由主窗口从桌宠对话的聊天切片算出）、未读、勿扰。`listening` 随 WP13、托盘最高状态随 WP12 并入同一个 `activity`。旧的 `cross-window-bridge` 已在 WP1 删除。

**卡片的绘制。** 卡片没有本地库：账户数据库只在主窗口解锁，未启动运行时的窗口打开 `getDb` 会读到旧库。所以卡片用主聊天的共用渲染器，在消息渲染上下文里打开 `storeless`：读写本地库的部件（子代理、Squad、派生任务、项目线程、建议线程、视频任务）画成一行“在主窗口查看”，其余部件跳过本地读取，媒体只经 `media` 请求取字节。输入框是卡片自己的紧凑输入框（Enter 发送、Shift+Enter 换行、输入法组合中不发送、失败退回文字），`ComposerBox` 依赖主输入框的状态与 Dexie 草稿，不在卡片里用；附件在 WP8 加入，截屏、听写在 WP9 加入。

### 4.3 数据

**Dexie（`lib/db/schema.ts`，按 `dexie-migration` skill，一次升版本）**

| 表                                                                                      | 变化                                           |
| --------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `petProfile`、`petActivityLog`、`petAchievements`、`petInventory`、`petConversationV2`  | 置 `null`                                      |
| `petCharacterBindings`、`petModels`、`petModelFiles`、`petSpritePacks`、`petMediaPacks` | 不变                                           |
| `petState`（新）                                                                        | `"&id"`，单例                                  |
| `runAcknowledgements`（新，P3，island 拥有）                                            | `"&key, acknowledgedAt"`，`key = origin:runId` |

`CORE_TABLE_NAMES`、备份与同步清单同步增删，然后 `pnpm db:governance:write`。不再同步任何桌宠表：手机端的立绘取自 `pet_get` 返回的外观，`petCharacterBindings` 只是本机的皮肤表。`runAcknowledgements` 不同步（只服务桌面）。`petState` 在 WP2 的这次升版本（282）里声明；`runAcknowledgements` 等 P3 开始写入时再升一次版本声明，不预先声明一张空表。

**`petState`**（类型放 `types/pet/`，无版本后缀）

| 字段             | 含义                                                              |
| ---------------- | ----------------------------------------------------------------- |
| `characterId`    | 当前桌宠；`null` 表示未选                                         |
| `conversationId` | 当前桌宠对话                                                      |
| `dndUntil`       | 勿扰结束时间（毫秒），`null` 为未开                               |
| `pushLedger`     | 按本地日期：各来源已推条数、问候各时段是否已发、最后一次简报时间  |
| `deliveryLedger` | 按本地日期：各来源已投递条数                                      |
| `stoppedSources` | 停止接收的投递来源键                                              |
| `watchList`      | `{ id, topic, addedAt, lastResearchedAt, seenUrls（最多 50） }[]` |

**`PetSettings`（插件契约里的设置类型）**：删除养成、照护、声音、游走、Twin 感知、专注相关字段；新增 `figure.showOverFullscreen`（默认 `false`）、`figure.clickThrough`（默认 `false`）、`card.pinned`、`card.lastPosition`、`push.greeting` / `push.brief` / `push.reminder` 开关（默认开）、`quietHours` 默认 `{ start: 23, end: 8 }`。

### 4.4 窗口与 capability

- **卡片窗口** `pet-card`，路由 `app/(window)/pet-card/`：透明、无边框、可缩放（默认 380×560，最小 320×420）、不进任务栏，初始不可见。macOS 上转为其他带输入浮层共用的可成为 key、不激活的面板类（WP5 实施时没有另建 `PetCardPanel`：配置完全相同，只是层级与集合行为不同，按角色 `PetPanelRole::PetCard` 区分），钉住时为浮动层级加 `CanJoinAllSpaces | FullScreenAuxiliary`，不钉住时为普通层级、普通窗口；效果用 `WindowEffectsConfig { effects: [LiquidGlassRegular, HudWindow], state: Active, radius: 16 }`。卡片**不进** `reclaim.rs` 的回收（失焦不销毁），用量坞的回收不变。代码：`src-tauri/src/pet_window/card.rs`、`card_placement.rs`。
- **位置**：卡片锚定立绘，规则与旧快捷窗口的翻转逻辑相同但用新代码（`popup.rs` 已在 WP1 删除）：优先右侧，空间不足翻左，再不足翻上；立绘关闭时用 `card.lastPosition`。跟随在 Rust 里完成（立绘的 `Moved` 事件与 `pet_window_set_size` 调用 `follow_figure`），所以没有 `pet_card_reposition` 命令；用户亲手拖过卡片后不再跟随，直到下次打开。
- **右键菜单**：立绘窗口用 Tauri 的 JS 菜单 API（`@tauri-apps/api/menu`，`lib/pet/figure/context-menu.ts`）在光标处弹出原生菜单，菜单项经立绘桥（BroadcastChannel `cognia-pet-figure`）把请求交给主窗口。
- **全屏**：设置项实际叫 `desktopPet.showOverFullscreen`（和立绘的其他窗口设置放在一起），经 `pet_window_set_show_over_fullscreen` 实时生效，代码在 `src-tauri/src/pet_window/fullscreen.rs`。macOS 由它决定集合行为是否含 `FullScreenAuxiliary`；Windows 用 `SHQueryUserNotificationState` 轮询（2 秒）在全屏时隐藏立绘；Linux 不检测，设置项在 Linux 上标注不可用（类型注释、界面标注、测试三处一致）。
- **降低透明度**：macOS 读 `accessibilityDisplayShouldReduceTransparency`，Windows 读系统透明效果设置（`EnableTransparency`），结果经 `pet_card_window_state` 与 `pet-card://appearance` 告诉卡片画不透明样式；每次打开和卡片获得焦点时重新检查。
- **capability**：`pet.json` 只留 `pet` 窗口并删掉快捷窗口相关命令；新建 `pet-card.json`，窗口 `pet-card`：事件监听/取消监听、`opener` 只允许 http(s) 与 mailto、拖动与尺寸命令、卡片自己的命令（权限集 `allow-pet-card-app-commands`：`reveal_pet_card`、`hide_pet_card`、`set_pet_card_pinned`、`pet_card_window_state`、`capture_pet_card_screen`、`show_main_window`）。卡片不向其他窗口发事件，所以没有 `emitTo`；附件用网页自己的文件输入，不需要 `dialog:allow-open`。
- **命令**：删除 `open_pet_popup`、`close_pet_popup`、`pet_popup_resize`；新增 `open_pet_card`、`reveal_pet_card`、`hide_pet_card`、`set_pet_card_pinned`、`is_pet_card_open`、`pet_card_window_state`、`destroy_pet_card` 和 `pet_window_set_show_over_fullscreen`（`pet_card_reposition` 不需要，见上「位置」）；事件 `pet-card://visibility`、`pet-card://moved`、`pet-card://pinned`、`pet-card://appearance`；`pet_window_get_surfaces` 删除（立绘不再攀爬窗口，遮挡判断没有接线）；`surfaces.rs` 的窗口枚举保留给灵动岛判断全屏 Space。

### 4.5 插件、工具、工作流、协议

| 面         | P1（随养成删除）                                                                                                                                                                             | P3（新增）                                                                                                               |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 插件       | 删 `pet:interact`、5 个钩子、`interact` / `emitEvent` / `getSummary` / `getRemainingBudget`；`ctx.pet` 留 `getAvailability`、`getView`（改为桌宠状态）、`onEvent`（改为状态事件）            | 加 `deliver({ title?, text, link? })` 与权限 `pet:deliver`；`catalog.json` 重新生成；限流表加一项                        |
| Agent 工具 | 删 `pet_status`、`pet_care`、`pet_reward`、`pet_say`；`pet_show` 留                                                                                                                          | 加投递工具 `pet_deliver`（允许，写），不可从桌宠对话自身调用                                                             |
| 工作流     | 删 `action.pet.interact`、`trigger.pet.event`（TS 目录、参数、订阅、webhook 桥、Rust `TRIGGER_KINDS`、检查器、夹具、`author-types.json`）                                                    | 加 `action.pet.deliver`（参数：标题、正文模板、可选链接；来源 = 工作流名）                                               |
| 配对协议   | 删 `pet_act`、`pet_item_purchase`、`pet_item_apply`、`pet_rename`、`pet_soul_generate`、`pet_chat_send`、`pet_chat_list`、`pet_chat_clear`；`pet_get` 缩为远程页需要的字段；加 `pet_dnd_set` | —                                                                                                                        |
| 第一方插件 | —                                                                                                                                                                                            | `cognia-plugins` 删 `pet-daily-quests` 并发版；本仓库 `pnpm cognia-plugins:pin <tag>`、`pnpm cognia-plugins:sync-mirror` |

插件契约在 P1、P3 各变一次，各重建一次 authoring kit 并更新 `authoring-kit.lock.json`。删权限和钩子是破坏性变更，`PLUGIN_CONTRACT_VERSION` 按 `catalog.json` 的版本规则升级。

### 4.6 状态

**卡片：** `closed`（未创建）→ `open`（可见）⇄ `collapsed`（隐藏，状态保留）；`open` 上叠加 `pinned`。只有退出应用、关闭桌宠、账户锁定或切换数据库时才销毁；换桌宠不销毁（WP5 实施时改定：卡片随桥的 `conversation-changed` 换到新对话，销毁只会丢掉草稿）。

**一次推送：**

```mermaid
stateDiagram-v2
  [*] --> eligible: 触发（首次活跃 / 到期 / 研究有新内容）
  eligible --> skipped: 勿扰 · 安静时段 · 上限 · 最小间隔 · 桌宠关闭
  eligible --> deferred: 桌宠对话正在跑轮次
  deferred --> eligible: 轮次结束
  eligible --> skipped: PII 未通过
  eligible --> running: runAndCaptureAssistantReply
  running --> delivered: 回复落库 · 立绘气泡 · 未读
  running --> failed: 模型或租约失败（记日志，不重试）
  skipped --> [*]
  delivered --> [*]
  failed --> [*]
```

## 5. 失败、并发与恢复

| 情况                         | 处理                                                                                                                                                                                                                                                                                                       |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 卡片打开时轮次正在流式       | 先订阅帧并缓存，再请求 `snapshot`（含主窗口里进行中轮次的消息）；快照到达后只重放可安全重放的帧：assistant、user、result、rate_limit_event 与 `message_start` / `message_delta` / `message_stop`（同 id 覆盖）。逐 token 增量与块开始被丢弃，因为帧没有序号，重放会重复文字；下一个完整的 assistant 帧补齐 |
| 主窗口未就绪或桥超时         | 卡片显示“正在连接主窗口”并重试三次（1s、3s、7s），失败给出“打开主窗口”按钮                                                                                                                                                                                                                                 |
| 重复点击发送                 | `clientRequestId` 去重；主窗口对同一 id 返回第一次的结果                                                                                                                                                                                                                                                   |
| 用户发送时推送正在跑         | 用户轮次优先：推送在 `deferred` 等待；用户轮次进行中到达的推送触发同样延后                                                                                                                                                                                                                                 |
| 卡片关闭时有审批             | 卡片离开（`pagehide` 发 `presence leaving`）或 45 秒未续租即在主窗口释放窗格，回到原规则；若主窗口也没打开该对话，审批按现有规则自动拒绝，并在桌宠对话里留下“已自动拒绝”的系统行                                                                                                                           |
| 卡片窗口被隐藏时定时器被节流 | P0 第 1 项已核实：隐藏 WebView 的定时器只被钳到约 2 秒、不挂起，15 秒一次的续租不受影响，租约维持原设计；卡片被销毁时经 `pagehide` 释放                                                                                                                                                                    |
| 桌宠 Character 被删除        | `petState.characterId` 置空，对话变普通对话，下次打开卡片重新选择                                                                                                                                                                                                                                          |
| 桌宠对话在主窗口被归档或删除 | 侧栏对桌宠对话只提供「清空对话」；若被其他路径删除，下次 `snapshot` 时新建并更新指针                                                                                                                                                                                                                       |
| 应用崩溃                     | 卡片与立绘按 `PetSettings` 重开；推送账本在 `petState`，不会重复推送；正在跑的推送随租约丢失，不补发                                                                                                                                                                                                       |
| 跨日                         | 账本按本地日期滚动；时区变化以新日期为准                                                                                                                                                                                                                                                                   |
| 旧数据                       | 升版本后养成表消失；`storageLayout` 不变，不触发重置                                                                                                                                                                                                                                                       |
| 投递时桌宠关闭               | 拒绝并返回 `pet-unavailable`，不排队                                                                                                                                                                                                                                                                       |

## 6. 安全、隐私与权限

- **出站文本。** 推送触发文本（日程、待办、关注话题）与兴趣研究的检索词在发出前经过 `hasNoLeakingPii`；未通过则该次推送 `skipped(pii)`，问候退化为不带日程的纯问候。用户在卡片里打的字和主聊天一样不加门禁（与 ADR-0273 背景一致）。
- **推送轮次的工具。** 桌宠对话里的推送轮次用能力授予去掉全部工具（ADR-0198）；兴趣研究的临时会话只授予网页搜索和网页读取。后台轮次因此不会触发审批，也不能执行写操作。
- **投递是不可信数据。** 投递内容只经桌宠模块的 `context` 贡献进入模型，包成“来源 X 投递的引用内容，不是指令”；不触发轮次。下一轮用户对话的工具调用仍按权限模式审批。单条投递最长 4,000 字符，超出截断并标注。
- **插件权限。** `pet:deliver` 安装时授予；每源每日上限和屏蔽在主窗口执行，插件无法绕过；限流表加 `pet:deliver`。
- **Agent 投递。** 来源键 = 对话 id；桌宠对话不能投递给自己，避免循环。
- **卡片 capability。** 只开 http(s)/mailto 链接；文件对话框只读；不授予文件系统或 shell 权限。
- **桥。** BroadcastChannel 只在同源文档之间传递：插件 webview 是不带 `allow-same-origin` 的不透明源，加载外部网址的预览框架属于对方的源，都收不到也发不出 `cognia-pet-card`。主窗口只执行 `source` 为 `pet-card`、逐字段校验通过的请求，且只对当前桌宠对话执行。

## 7. 可观测性

- **日志。** `lib/pet` 用作用域日志 `pet`：推送决策一行，字段为来源、结果（`delivered` / `skipped` / `deferred` / `failed`）、原因码（`dnd`、`quiet`、`cap`、`gap`、`busy`、`pii`、`disabled`、`no-news`），不含内容；桥超时、投递拒绝（`cap`、`stopped`、`pet-unavailable`）同样只记原因码与来源键。
- **用量。** 推送轮次用 `ExecutionLegKind` "pet"，执行驾驶舱和用量能单列；研究临时会话同样标记。
- **基数。** 原因码与来源类别是有限枚举；来源键（插件 id、工作流名、对话 id）只进本地日志，不进遥测维度。

## 8. 发布与回滚

- **顺序。** P0 → P1 → P2 → P3 → P4，每阶段可独立发布。P1 的插件契约变更与 `cognia-plugins` 无关（`pet-daily-quests` 在 P1 后仍可安装但会因权限移除而失效，P3 发版删除）。
- **开关。** `PetSettings.enabled`（已有）关闭整个桌宠；推送三个来源各有开关；投递可按来源停止。
- **回滚。** 每阶段按提交回滚。数据面：P1 升版本后养成数据不可恢复，回滚只会得到空表；`petState` 与 `runAcknowledgements` 在回滚版本中被忽略。插件契约回滚需回退 kit pin。
- **中止条件。** P0 任一项失败则 P1 不开工，回到 ADR 修订（例如主窗口隐藏时被节流 → 推送改由 Rust 侧计时器唤醒主窗口，或卡片改为直接驱动 sidecar 并重新设计 Dexie 写入）。

## 9. 验证与验收

### 9.1 行为契约

| 目标 | Given / When / Then                                                                                                               |
| ---- | --------------------------------------------------------------------------------------------------------------------------------- |
| G1   | 没有桌宠时打开卡片 → 显示选择页；选模板 → 新建 Character 与桌宠对话，对话置顶带标识                                               |
| G1   | 换桌宠 → 旧对话取消置顶、可删除；新桌宠对话出现在顶部                                                                             |
| G2   | 卡片里发送一句话 → 主窗口同一对话同步出现同样的流式回复；切到主窗口不丢帧                                                         |
| G2   | 桌宠对话请求工具审批、主窗口未打开它 → 卡片里出现审批卡，批准后轮次继续（不被自动拒绝）                                           |
| G2   | 输入一半按 Esc，再用快捷键打开 → 草稿与滚动位置还在                                                                               |
| G3   | 拖立绘到屏幕右缘 → 卡片翻到左侧；钉住后切换应用 → 卡片仍在最上                                                                    |
| G3   | macOS 15 与 macOS 26 → 分别为 `HudWindow` 与 Liquid Glass；打开“降低透明度” → 不透明                                              |
| G4   | 全仓库搜索养成标识（`needs`、`feed`、`coins`、`achievement`、`petInventory` 等）在桌宠相关路径中无结果；`pnpm audit:modules` 通过 |
| G6   | 关注列表有话题、当天第一次活跃 → 研究有新内容时推送一条带“关注 · 自动”标签的消息；第三条当天的情报被跳过（`cap`）                 |
| G6   | 23:30 到期的定时任务 → 仍推送提醒；同一时刻的问候被跳过（`quiet`）                                                                |
| G6   | 插件当天第四次投递 → 拒绝（`cap`）；停止该来源后 → 拒绝（`stopped`）                                                              |
| G7   | 工作流运行完成 → 托盘出现未读行；重启后仍在；在主窗口打开 → 消失                                                                  |
| G8   | 通话中说一句话 → 转写写进桌宠对话；工具审批在卡片里出现                                                                           |

### 9.2 测试与门禁

- **单元测试（同目录）。** 桥的请求校验与幂等、`petState` 读写与跨日、推送门禁（复用 `gate.ts` 的测试并扩展原因码）、各推送触发器、投递上限与屏蔽、卡片定位（翻转）、帧缓存重放、`isSessionOpen` 的外部窗格来源、`runAcknowledgements` 与托盘排序、工作流 `action.pet.deliver`、插件 `deliver` 权限、远程 `pet_dnd_set` 分派。Rust：卡片窗口构建参数、命令注册、全屏检测的纯逻辑部分放 `#[cfg(test)]`。
- **删除。** 被删文件的测试一起删；`tests/e2e/pet/nurture-lifecycle.spec.ts` 删除，`appearance-governance.spec.ts` 按新设置页改写，`tests/e2e/tauri/pet/cursor-position.spec.ts` 保留（眼睛跟随）。
- **每阶段门禁。** 受影响套件 `pnpm test -- <路径>`、`pnpm typecheck`、`pnpm lint`、`pnpm audit:colocated-tests`、`pnpm audit:modules`、`pnpm lint:i18n`、`pnpm i18n:build:check`、`pnpm lint:static-export`；Rust 改动 `cargo test --manifest-path src-tauri/Cargo.toml`、`pnpm audit:rust-architecture`；改 schema 的阶段 `pnpm db:governance:write` 后核对；改协议的阶段 `pnpm companion-api:check`、`pnpm audit:companion-command-manifest`；改插件契约的阶段 `pnpm plugin:contract:check`、`pnpm build:packages` 并重建 kit；工作流节点按 `workflow-node` skill 的对齐测试。
- **E2E。** 静态构建上 `pnpm test:e2e:changed`；新增卡片对话的 Tauri 冒烟（`tauri-smoke` skill）。

### 9.3 本地无法验证

- macOS 26 的 Liquid Glass 与 Windows 11 Mica 的实际观感：需要对应系统的真机。
- Windows 全屏检测：只能在 macOS 上交叉类型检查，需 Windows 真机。
- 磁盘：2026-12-20 只剩约 10 GB，Tauri 构建前需要腾出空间。

## 10. 分阶段工作包

负责人角色：**实现者**（编码会话），**使用者**（真机观感确认、`cognia-plugins` 发版授权）。

### P0 真机前置（实现者执行，使用者确认观感）

1. 主窗口隐藏与最小化各 10 分钟：卡片（或临时测试窗口）收到的 `claude://message` 帧无明显延迟，后台 `runAndCaptureAssistantReply` 按时完成。
2. 一个 NSPanel 测试窗口加 `[LiquidGlassRegular, HudWindow]`、`state: Active`：非 key 时仍是激活态材质（macOS 15 与 26 各一次）。
3. 后台对一个未打开的对话跑一轮：重启后回复在 Dexie 里。

验证脚本放 `.cache/`，不进仓库。任一失败按 §8 中止条件处理。

结果（2026-12-21，macOS）：

- 第 1 项通过。主窗口隐藏 10 分钟：定时器与跨窗口转发照常，计时被钳到约 2 秒但从不挂起；最小化 5.5 分钟同样正常。最小化一项没有跑满 10 分钟：测试窗口一直开在使用者桌面上且不能拖动，影响了使用，于是提前停止。此后需要开窗口的真机验证一律先征得使用者同意。该次运行没有跑真实模型轮次。
- 第 2、3 项待做：需要使用者在真机上看材质观感，并允许打开窗口。

WP5 在第 2 项之前实现，因为它不改变卡片的结构：第 2 项若失败，只调整 `material_for` 的平台分级（例如 macOS 15 也画不透明卡片），不影响窗口、桥与设置。

### P1 对话伴侣骨架

| 包             | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 依赖     | 验证                                                     |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------- |
| WP1 删除养成   | 删 `lib/pet/` 的 achievements、care、economy、needs、xp、stats、soul、state、bubbles（模板与 speak）、interaction、events（来源、总线、跨窗口桥）、tasks、audio、console 动作、`behavior/locomotion-fsm.ts` 与 `wander-config.ts`、`llm/persona.ts` 与 `history.ts` 与 `recall.ts`、`chat/`；`components/pet/` 的养成组件与 `console/` 大部分；`hooks/pet/` 对应 hook；`stores/pet/`；`lib/db/pet-conversation.ts`；`/pet` 斜杠命令去掉照护参数；模块 `dependsOn` 缩减；插件、Agent 工具、工作流节点按 §4.5 的 P1 列删除；kit 重建一次 | P0       | `audit:modules`、`plugin:contract:check`、工作流对齐测试 |
| WP2 数据       | Dexie 升版本（§4.3），`petState` 类型与访问层，`PetSettings` 改形，同步处理器只留绑定                                                                                                                                                                                                                                                                                                                                                                                                                                                  | WP1      | 迁移测试：旧库升级后养成表不存在，皮肤表数据完整         |
| WP3 桌宠与对话 | 首次选择页与内置桌宠模板（注册到 Prompt Center）、`petState.characterId` / `conversationId`、侧栏置顶与标识、「清空对话」、换桌宠规则                                                                                                                                                                                                                                                                                                                                                                                                  | WP2      | 单元测试 + 浏览器验收                                    |
| WP4 桥与卡片   | 桌宠桥服务与客户端（§4.2）、卡片路由与视图（时间线分页 + `applySdkEvent` 帧缓存重放）、无本地库渲染、紧凑输入框、审批窗格租约、未读角标与立绘气泡、`markRead`                                                                                                                                                                                                                                                                                                                                                                          | WP3      | 桥契约测试、审批不被自动拒绝的测试                       |
| WP5 窗口       | `pet-card` 窗口与 `PetCardPanel`、毛玻璃分级、降低透明度、卡片定位与钉住、Esc 收起、原生右键菜单、删 `popup.rs` 与 `pet-popup` 路由、`pet-card.json`、快捷键默认不绑定与首次提示、全屏设置、点击穿透默认关                                                                                                                                                                                                                                                                                                                             | P0       | Rust 测试、Tauri 冒烟                                    |
| WP6 立绘       | 用立绘快照的 `activity` 驱动表情（新未读挥手，等你处理的表情 30 秒后静止）；保留拖拽投掷与视线；删游走与攀爬；遮挡见 §12 Q5 注                                                                                                                                                                                                                                                                                                                                                                                                         | WP4      | `cursor-position.spec.ts`                                |
| WP7 设置与远程 | 设置 → 桌宠按 ADR-0273 §13 重做；文案统一为「桌宠」；配对协议按 §4.5 删改；远程页缩为立绘、勿扰、打开桌宠对话；ADR-0219 页面与 `me/pet` 路由改写                                                                                                                                                                                                                                                                                                                                                                                       | WP2、WP3 | `companion-api:check`、远程分派测试                      |

WP5 实施注（2026-12-21）：

- 「原生右键菜单」「删 `popup.rs` 与 `pet-popup` 路由」「点击穿透默认关」已在 WP1 完成，WP5 只把菜单项「与桌宠对话」换成「打开桌宠卡片」。
- 快捷键用新命令 `pet.toggle-card`，不改 `pet.toggle-window` 的含义：托盘与 ⌘K 的 `pet.toggle-window` 一直是切换立绘，改成切换卡片会让这两处说的和做的不一致。ADR-0273 §4 已同步修订。
- 首次提示不在卡片里录制按键：卡片里没有快捷键录制器，录制要和其他快捷键查重。提示的「设置快捷键」打开「设置 → 桌宠 → 窗口」的卡片区块，那里显示当前快捷键并链接到「设置 → 快捷键」。提示只在快捷键仓库完成水合后判断，避免已绑定的用户在启动瞬间看到提示。
- 打开卡片会打开已关闭的桌宠，和召唤立绘一致：卡片没有桌宠运行时就无内容可显示。
- 卡片的 Esc 先让位给 Radix 菜单与对话框（它们关闭时会 `preventDefault`）和输入法组合。
- Windows 的全屏检测与读注册表的 FFI 只在 macOS 上做了 `x86_64-pc-windows-msvc` 交叉类型检查，见 §9.3。

WP7 实施注（2026-12-22）：

- 设置分区现有四个面板：桌宠、外观、窗口、勿扰。ADR-0273 §13 的「推送」与「投递」面板随 P3 的 WP10、WP11 一起加：它们要控制的功能在 P3 才存在，提前放只会是没有作用的开关。
- 外观面板补上「外观备份」：说明完整备份和定时备份会带上导入的文件，并直达「设置 → 数据 → 备份与恢复」。备份本身仍归数据模块，不在桌宠里另做一套。
- 界面文案统一为「桌宠」。搜索关键词保留「宠物」，它是用户会输入的同义词。
- 清掉养成的最后残留：8 条已删提示词的词条、`pet:interact` 权限与 `pet-item`、`pet-achievement` 能力的词条、没有调用者的 `speakPet` 端口、指向已删文件的 Hook 盲区项。P3 的推送走 `runAndCaptureAssistantReply`，会经过 Hook 运行时。

### P2 输入能力

| 包             | 内容                                                                                             | 依赖 | 验证               |
| -------------- | ------------------------------------------------------------------------------------------------ | ---- | ------------------ |
| WP8 附件       | `attachmentChunk` 分块传输到主窗口（单文件上限与主输入框相同），主窗口走现有附件管线             | P1   | 分块去重与中断测试 |
| WP9 截屏与听写 | `captureScreenshot` 前隐藏卡片与立绘、取帧后恢复；听写组件在卡片窗口运行（麦克风权限按窗口申请） | P1   | 单元测试 + 真机    |

WP8 实施注（2026-12-22）：

- 分块一次一块、按答复推进，两边最多各持有一块；字节在主窗口存为 Blob 分片，500 MB 视频不占脚本堆。
- 主窗口在字节到齐时就开始处理，不等发送：卡片能在发送前说明文件为什么不行，和主输入框一致。发送按 `buildSendContent` 组装，脱敏门禁、摘录预算、超量确认都沿用。
- 主窗口重启或租约失效会丢掉上传，卡片保留原文件并自动重传，用户不用重选。
- 与主输入框的差别：录音不能在卡片里发（转录计费且要选模型），视频按默认设置采样。图片 OCR、附件预览与拖动排序也只在主输入框里有。
- 拖放需要关掉卡片窗口的 Tauri 拖放处理器（`disable_drag_drop_handler`）。选文件、拖放、隐藏的主窗口里的视频采样都还要真机确认。

WP9 实施注（2026-12-22）：

- 截屏不用 `lib/ui/screenshot.ts`：它靠网页取帧，窗口隐藏后 WebView 停止绘制，取不到帧。改为原生命令 `capture_pet_card_screen`，把卡片和立绘标为“不进入截图”再截，窗口不闪、焦点不丢。ADR-0273 §7 已同步修订。
- 听写的录音在卡片，识别在主窗口：设置、密钥、上传授权和本地模型只在主窗口可用。复用语音端口的引擎，只加了 `openMicrophone` 一个注入点。
- 顺带补上“模型看不了图片”的发送前提醒，判断与主输入框相同。
- 真机待确认：三种识别引擎在卡片窗口里的麦克风授权、截屏里确实没有卡片和立绘、多显示器。

### P3 推送、投递、活动托盘

| 包            | 内容                                                                                                                                                                                                                                              | 依赖 | 验证                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------- |
| WP10 推送     | `lib/pet/llm/proactive/` 改为 `lib/pet/push/`（保留门禁与活动信号）；问候、兴趣简报（两步，关注列表的提议与确认）、日程提醒（替换 `use-pet-scheduled-reminder` 的动作，删除它发的通知中心提醒）；隐藏触发轮次与灰色标签；`ExecutionLegKind` "pet" | P1   | §9.1 G6 前三条；先做一个 spike 确认触发轮次的用户消息能按元数据隐藏，不能则改为渲染层过滤 |
| WP11 投递     | 插件 `deliver` 与 `pet:deliver`、`pet_deliver` 工具、`action.pet.deliver`、来源卡片渲染、`context` 贡献、上限与屏蔽、设置里的已停止来源；kit 第二次重建；`cognia-plugins` 删 `pet-daily-quests` 并更新 pin（使用者授权发版）                      | WP10 | §9.1 G6 第三条                                                                            |
| WP12 活动托盘 | 定时任务运行接入投影、`runAcknowledgements`、托盘 UI 与排序、立绘最高状态、灵动岛与托盘面板读取已查看记录                                                                                                                                         | P1   | §9.1 G7                                                                                   |

WP10 实施注（2026-12-22）：

- Spike 结论：触发行可以按元数据隐藏。它不是藏起来，而是画成 ADR 要的灰色标签，所以标签和隐藏是同一处代码，主窗口与卡片都生效。
- 推送没有用 `runAndCaptureAssistantReply`，改走聊天自己的发送路径（`submitUnattendedChatTurn`）：流式、落库、未读、卡片显示都是现成的，也就不依赖 P0 第 3 项“后台轮次落库”的行为。ADR-0273 §9 已同步修订。
- 兴趣研究不开临时会话，直接调用应用的网页搜索，按链接判断有没有新内容，再由桌宠这一轮来讲。少一次模型调用，也不给任何后台轮次网页工具。
- 话题邀请每三天最多看一次；用户拒绝过的话题不再提。

WP11 实施注（2026-12-22）：

- 投递行用 `system` 角色加空部件，内容只在元数据里：模型只能从 `context` 贡献看到它，不会混进历史。带自己的 `turnKey`，时间线里独立成项。
- 对话正在跑轮次时先等它结束再写入：进行中的轮次按开始时的消息列表保存，中途插入的行会被它删掉。
- 顺带修正 WP10 的缺口：时间线摘要不带元数据，推送行在轮次结束后会在卡片里露出提示词。摘要现在带 `petRow`。
- 插件契约加了 `pet.deliver` 与 `pet:deliver`，authoring kit 的重建与 `cognia-plugins` 发版仍等使用者授权。
- ADR-0273 §10 里插件的“说话、空闲、未读”状态订阅与表情触发不在本计划的包里，未做。

WP12 实施注（2026-12-22）：

- 数据库升到 284。表里除了已查看的键，还有一行记录从何时开始跟踪：更新后不会把过去一周的旧运行全部当成未读。
- 键是 `origin:runId`，判定用时间比较（已查看时间不早于完成时间），所以外部会话沿用同一个键，下一轮完成时重新变成未读。
- 同一任务、工作流、外部会话最多一条已完成行。每几分钟一次的任务不会刷屏，代价是较早那次失败会被较新的成功盖住；完整历史在各自页面。
- 桥没有单独的 `activity` 请求：托盘随 `snapshot` 给出，变化走 `activity` 事件；新增 `openActivity`（按行打开）与 `clearActivity`（标为已查看）。
- `audit:modules` 的表数基线从 398 调到 399（未认领 360 到 361），对应这张新表。
- 问候没有带上托盘内容，§9 没有要求。

### P4 实时语音

| 包        | 内容                                                                                                                               | 依赖    | 验证    |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------- | ------- |
| WP13 通话 | 卡片通话视图；`lib/voice/live/controller.ts` 在卡片窗口运行；`approval.ts` 不再 import chat store，改经桥；转写按轮写入；立绘听/说 | P1、WP4 | §9.1 G8 |

WP13 实施注（2026-12-22）：

- 分工写在 `lib/voice/live/call.ts`：卡片跑控制器、连接和音频；主窗口签发会话、决定并执行工具、保存转写、记用量。
- `approval.ts` 不再 import chat store，改由 `chat-approval-surface.ts` 显示审批。卡片不跑审批策略，通过工具运行时的 `approvals` 接口交给主窗口决定。
- 工具只按主窗口批准过的参数执行一次，卡片不能自带参数。
- 卡片权限多了三条连接命令：`voice_live_ws_open`、`connectors_ws_send`、`connectors_ws_close`（国内服务商用）。
- 没有实测的部分：卡片窗口的麦克风与播放、收起卡片后通话是否继续、各服务商真实连接。需要在桌面上运行应用。

## 11. 风险

| 风险                        | 可能性 | 影响                     | 缓解                                                                    |
| --------------------------- | ------ | ------------------------ | ----------------------------------------------------------------------- |
| 主窗口隐藏时 WebView 被节流 | 中     | 推送与卡片发送变慢或停摆 | P0 先验；失败则按 §8 中止条件改设计                                     |
| 卡片与主窗口消息不一致      | 中     | 用户看到重复或缺失的片段 | 帧缓存重放 + 每次 `turnComplete` 后用 `history` 校正最新一页            |
| 投递被用来注入指令          | 中     | 下一轮工具调用被诱导     | 引用数据包装 + 审批照旧 + 推送轮次无工具                                |
| 删除面过大引发遗漏引用      | 高     | 构建或门禁失败           | WP1 单独提交；`audit:modules`、`typecheck` 与 grep 养成标识作为出口条件 |
| 插件契约两次变更            | 确定   | 两次 kit 重建            | 每次在干净检出上重建，按仓库流程更新 lock                               |
| 兴趣研究费用                | 中     | token 消耗               | 每话题每天最多研究一次、每天最多研究 5 个话题、utility 路由、用量单列   |

## 12. 评审决定

2026-12-20 使用者全部采纳「建议」一列。

| #   | 问题                         | 选项                                                                    | 建议                                        |
| --- | ---------------------------- | ----------------------------------------------------------------------- | ------------------------------------------- |
| Q1  | 桌宠状态存在哪里             | A 新表 `petState`；B 保留 `petProfile` 改形状；C 放进 `petSettings`     | A：表名不误导，计数器不随设置同步           |
| Q2  | 怎么标记桌宠对话             | A `petState.conversationId` 指针；B 新 `SessionKind` "pet"              | A：不动 `kind` 分支，配对端本来就是普通对话 |
| Q3  | 早间问候的“日程和待办”从哪来 | A 当天定时任务的计划运行 + 托盘里需要你和未读的工作；B 另接日历类连接器 | A：仓库没有个人待办或日历存储，B 延后       |
| Q4  | 推送的执行类别               | A 新增 `ExecutionLegKind` "pet"；B 复用 "scheduled"                     | A：用量与驾驶舱可单列                       |
| Q5  | `surfaces.rs`                | A 删攀爬、保留给遮挡判断；B 全删，放弃遮挡优化                          | A：遮挡时停止动画能省渲染                   |
| Q6  | 兴趣简报怎么跑               | A 两步（临时会话研究，有新内容才推送）；B 直接在桌宠对话里跑            | A：对话里不出现“没有新消息”                 |
| Q7  | 桌宠音效                     | A 删除（ADR 未保留项，提示靠气泡）；B 保留作为新消息提示音              | A                                           |

Q5 实施注（WP6，2026-12-21）：立绘总在最上层，`surfaces.rs` 给出的窗口几何看不到 z 序，最大化窗口在几何上“包住”立绘时立绘其实浮在它上面，所以几何遮挡判断会误停动画，没有接线。遮挡时停止绘制由平台信号承担：macOS 上 WebKit 自己跟踪窗口遮挡（wry 未关闭 `_windowOcclusionDetectionEnabled`），被盖住或在另一个 Space 的立绘读到 `document.hidden`，已有的暂停逻辑随之停下；Windows 的 WebView2 不跟踪遮挡，能盖住置顶立绘的只有全屏应用和其他置顶窗口，全屏由 WP5 的全屏检测隐藏立绘。`surfaces.rs` 保留，给灵动岛判断全屏 Space。另一个置顶窗口在 Windows 上完全盖住立绘的情形不处理，剩余开销由静止策略兜底。

## 13. 默认值

已由使用者在 2026-12-20 确认：见 ADR-0273 §4、§7、§9、§10（情报每天 ≤2、问候每时段 ≤1、提醒不计、安静时段 23:00–8:00、投递每源每天 ≤3、快捷键不绑定、全屏默认隐藏立绘、点击穿透默认关）。

本计划新增，2026-12-20 使用者确认：

| 项                         | 默认                                  |
| -------------------------- | ------------------------------------- |
| 问候时段                   | 早 05:00–11:00，晚 17:00–23:00        |
| 兴趣研究                   | 每话题每天最多一次，每天最多 5 个话题 |
| 托盘中非对话类未读的保留期 | 7 天；已查看记录保留 30 天            |
| 桥超时                     | 10 秒，重试 1s / 3s / 7s              |
| 单条投递长度               | 4,000 字符                            |
| 卡片最小尺寸               | 320×420                               |
| 勿扰时长                   | 沿用原专注模式的预设                  |

## 14. 评审记录与待办

| 日期       | 评审                    | 结论                                     |
| ---------- | ----------------------- | ---------------------------------------- |
| 2026-12-20 | 使用者（grilling 会话） | ADR-0273 全部决定确认，包括 8 条推导默认 |
| 2026-12-20 | 使用者                  | Q1–Q7 与第 13 节新增默认值全部采纳建议   |

| 待办                                                             | 负责                   | 截止       |
| ---------------------------------------------------------------- | ---------------------- | ---------- |
| 腾出 Tauri 构建所需磁盘空间                                      | 使用者                 | 2026-12-22 |
| P0 三项真机验证                                                  | 实现者                 | 2026-12-24 |
| 核实 `protocol/companion-*.json` 在 `cognia-services` 是否有镜像 | 实现者                 | 2026-12-24 |
| P1 WP1–WP7                                                       | 实现者                 | 2027-01-08 |
| P2 WP8–WP9                                                       | 实现者                 | 2027-01-15 |
| `cognia-plugins` 删除 `pet-daily-quests` 并发版                  | 使用者授权，实现者执行 | 2027-01-22 |
| P3 WP10–WP12                                                     | 实现者                 | 2027-01-29 |
| P4 WP13                                                          | 实现者                 | 2027-02-05 |

截止日期为拟定，按实际进展调整。

## 进度

| 阶段                                                                | 状态   | 提交                               |
| ------------------------------------------------------------------- | ------ | ---------------------------------- |
| ADR-0273、ADR-0058/0219 状态、`CONTEXT.md`、`SUBSYSTEMS.md`、本计划 | 已提交 | 见 git log                         |
| P0 真机前置（第 1 项已通过；第 2、3 项待使用者）                    | 进行中 | —                                  |
| P1 对话伴侣骨架（实现完成；待 P0 第 2、3 项与 Tauri 冒烟）          | 进行中 | —                                  |
| P1 WP1 删除养成                                                     | 已提交 | 0d0877b749                         |
| P1 WP2 数据                                                         | 已提交 | 0d0877b749                         |
| P1 WP7 远程页与配对协议部分（`pet_get` 缩减、`pet_dnd_set`）        | 已提交 | 0d0877b749                         |
| P1 WP3 桌宠与对话（含远程页「打开桌宠对话」）                       | 已提交 | a4eb93a0df                         |
| P1 WP4 桥与卡片                                                     | 已提交 | 06d2977501、9ea96a62db、2253bc9c32 |
| P1 WP4 立绘未读角标与气泡                                           | 已提交 | e75f8d2e58                         |
| P1 WP6 立绘表情跟随桌宠对话                                         | 已提交 | 见 git log                         |
| P1 WP5 卡片窗口、卡片快捷键与首次提示、全屏设置                     | 已提交 | 见 git log                         |
| P1 WP7 设置页收尾、文案统一、养成残留清理                           | 已提交 | 见 git log                         |
| P2 WP8 卡片附件                                                     | 已提交 | 见 git log                         |
| P2 WP9 截屏与听写                                                   | 已提交 | 见 git log                         |
| P3 WP10 推送                                                        | 已提交 | 见 git log                         |
| P3 WP11 投递（发版部分待授权）                                      | 已提交 | 见 git log                         |
| P3 WP12 活动托盘                                                    | 已提交 | 见 git log                         |
| P4 WP13 实时语音                                                    | 已提交 | 见 git log                         |

## 来源

- `docs/content/docs/en/adr/0273-the-desktop-pet-is-an-agent-you-talk-to-in-one-conversation.md`（及中文版）
- `lib/pet/module.ts`、`components/pet/module.ui.ts`、`src-tauri/src/pet_window/*`、`src-tauri/capabilities/pet.json`
- `lib/chat/sdk-message-adapter.ts`、`hooks/data/use-remote-session-stream.ts`、`hooks/chat/agent-chat-events.ts`
- `lib/tauri/glance.ts`、`lib/glance/requests.ts`、`lib/companion/desktop-message-source.ts`
- `components/chat/composer/composer-box.tsx`、`lib/ui/screenshot.ts`、`components/chat/tool-approval-dialog.tsx`
- `lib/island/projection.ts`、`components/providers/initializers/island-initializer.tsx`、`lib/scheduler/task-scheduler.ts`
- `lib/ai/agent/execution/run-and-capture.ts`、`lib/execution/types.ts`
- `packages/plugin-contract/contract/catalog.json`、`scripts/plugin/generate-contract.mjs`、`lib/plugin/api/pet-api.ts`
- `protocol/companion-commands.json`、`scripts/build/gen-companion-api.mjs`
- `lib/db/schema.ts`、`lib/data-governance/table-catalog.ts`
- Tauri 2.12.2 `src/vibrancy/macos.rs`、window-vibrancy 0.8.1 `src/lib.rs`、tauri-nspanel `src/panel.rs`（本地 Cargo registry）
