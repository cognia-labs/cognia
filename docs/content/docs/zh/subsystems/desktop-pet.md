---
title: 桌宠
description: 由一个 Character 支撑的桌面立绘，它的一条桌宠对话置顶在对话列表最前，并显示在立绘旁的毛玻璃桌宠卡片里。两个窗口由主窗口供数，四套受治理渲染器、显式模型兼容性、拖拽与投掷、本地视线跟随、勿扰，以及给配对设备的精简远程页。
---

# 桌宠

<Status variant="beta">Beta · ADR-0273 · ADR-0219（经修订）· Dexie</Status>

<TLDR>
  ADR-0273 用一个由 Character（Agent）支撑的立绘取代了养成游戏。目前已交付的部分：养成、点击弹出窗口、桌宠控制台和旧的桌宠聊天都已删除。
  桌宠有两个 Tauri 窗口，都不持有自己的数据：透明置顶的立绘（label `pet`、角色 `overlay`、路由 `/pet-overlay`），和它旁边的毛玻璃桌宠卡片（label `pet-card`、角色 `pet-card`、路由 `/pet-card`）。
  只有主窗口打开账户数据库，由主窗口解析外观、勿扰和桌宠对话正在做什么，再经 `cognia-pet-figure` 这个 BroadcastChannel 交给立绘窗口：
  一轮对话进行时立绘在思考，回复流入时张嘴说话，等待批准或一轮失败时也有对应表情。
  右键弹出原生菜单。勿扰是 `petState` 行里的一个字段。桌宠是用户首次打开时选定的一个 Agent（已有的，或用内置桌宠模板新建的），
  在主聊天里有一条长期对话，带爪印标识置顶在每个对话列表的最前，它的「删除」是「清空对话」。轻点立绘打开桌宠卡片：它是主窗口聊天运行时的一个视图，显示并继续这条对话；它跟随立绘、收起而不关闭、可以钉在其他窗口上方，毛玻璃按平台降级。
  设置 → 桌宠有四个窗格，配对的手机或浏览器通过 `pet_get` 与 `pet_dnd_set` 看到桌面端的立绘、勿扰，并能打开桌宠对话。
  卡片里的铃铛列出别处需要你处理、未读和进行中的工作；电话按钮可以呼叫桌宠，通话在卡片里进行，并逐轮写入对话。
</TLDR>

<StatGrid>
  <Stat label="桌宠窗口" value="2" hint="pet · /pet-overlay 与 pet-card · /pet-card" />
  <Stat label="受治理渲染器" value="4" hint="svg · live2d · sprite-v2 · media" />
  <Stat label="桌宠数据表" value="7" hint="petState、角色绑定和五张资产表" />
  <Stat label="远程命令" value="2" hint="pet_get · pet_dnd_set" />
</StatGrid>

设计动机见 [ADR-0273](../adr/0273-the-desktop-pet-is-an-agent-you-talk-to-in-one-conversation)。它取代了
[ADR-0058](../adr/0058-desktop-pet-subsystem)（其中皮肤、渲染器、拖拽投掷、孵化导入和皮肤备份的决定仍然有效），并把
[ADR-0219](../adr/0219-pet-console-remote-care) 修订为一个精简的远程桌宠页。

## 已交付与计划中

ADR-0273 分阶段交付（计划：`docs/plans/2026-12-20-pet-conversation-companion.md`）。本页描述代码今天的行为。

| 方面 | 现在 | ADR-0273 的计划 |
| --- | --- | --- |
| 身份 | 首次打开时选择已有 Agent，或用内置桌宠模板新建；设置 → 桌宠 → 桌宠里可以更换 | 已完成（§1） |
| 对话 | 主聊天里的一条桌宠对话，置顶在列表最前，在轻点立绘打开的毛玻璃桌宠卡片里显示和继续 | 已完成（§2、§5），卡片里可以附加文件、截屏和听写（§7） |
| 窗口 | 立绘和它旁边的毛玻璃桌宠卡片：卡片跟随立绘、收起而不关闭、可钉住，毛玻璃按平台降级；立绘默认在全屏应用上方隐藏 | 已完成（§4、§6） |
| 右键 | 打开卡片、试用互动、控制勿扰、隐藏桌宠或打开设置 → 桌宠 | 已完成（§4） |
| 待办提醒 | 立绘的表情、未读角标和气泡跟随桌宠对话；卡片的活动托盘列出别处的工作，立绘显示其最高状态 | 已完成（§8） |
| 主动消息 | 问候、关注列表简报、日程提醒 | 已完成（§9） |
| 插件、工作流、Agent | 带 `deliver` 的 `ctx.pet`；Agent 工具 `pet_show` 与 `pet_deliver`；`action.pet.deliver` | 插件订阅桌宠状态（§10） |
| 语音 | 卡片内的实时语音，审批也在卡片里，立绘随通话听和说 | 已完成（§11） |
| 配对设备 | 远程页：立绘、勿扰，以及在配对聊天里打开桌宠对话的按钮 | 已完成（§12） |

## 两个窗口，由主窗口供数

```ts
type WindowRole =
  | "main" | "overlay" | "island" | "selection-toolbar" | "tray-panel"
  | "usage-dock" | "chat-copilot" | "recorder-controller" | "region-picker" | "pet-card" | "web"
```

同一份静态导出会启动成每一种角色；`getWindowRole()`（`lib/platform/window-role.ts`）从 Tauri webview label 解析出当前角色。立绘的 label `PET_WINDOW_LABEL`（`"pet"`）对应 `overlay`，卡片的 `PET_CARD_WINDOW_LABEL`（`"pet-card"`）对应 `pet-card`。`isSecondaryOverlayRole()` 与 `isMainAppWindow()` 是守卫：它们让仅限主窗口的工作（启动引导、迁移、单例、账户数据库读取）不在立绘窗口、卡片和其他浮层里执行。

```mermaid
flowchart LR
  subgraph MAIN["主窗口（账户数据库）"]
    MOUNT["PetMount<br/>设置 · 命令 · 窗口生命周期"]
    RT["PetMainRuntime<br/>usePetLook → 快照"]
    HOST["PetCardHost<br/>请求 · 状态 · 审批"]
    PUB["PetStatusPublisher<br/>pet.status 话题"]
    CPUB["PetConversationPublisher<br/>pet.conversation 话题"]
    DB[("petState · petCharacterBindings<br/>皮肤表")]
  end
  subgraph FIG["立绘窗口（label pet，角色 overlay）"]
    VIEW["PetOverlayView<br/>渲染 · 拖拽投掷 · 视线"]
    MENU["原生菜单"]
  end
  subgraph CARD["桌宠卡片窗口（label pet-card）"]
    CVIEW["PetCardView<br/>对话 · 输入框"]
  end
  DB --> RT
  DB --> PUB
  RT -- "快照（外观、dndUntil、activity、unread）" --> VIEW
  RT -- "仅当前皮肤的资源" --> VIEW
  VIEW -- "轻点：切换卡片" --> RT
  MENU -- "勿扰 · 打开设置 · 打开卡片" --> RT
  RT -- "open_pet_card" --> CVIEW
  CVIEW -- "请求（cognia-pet-card）" --> HOST
  HOST -- "快照 · 状态 · 审批" --> CVIEW
  PUB --> TRAY["托盘菜单"]
  PUB --> PLUG["ctx.pet"]
  DB --> CPUB
  CPUB --> LISTS["对话列表<br/>会话写入门禁"]
```

- **`PetMount`**（`components/pet/pet-mount.tsx`）由模块 effects 宿主挂载到每个窗口，但只在桌面主窗口里起作用。它读取桌宠设置，按 `resolvePetAvailability`（`lib/pet/access/availability.ts`）决定是否运行，持久化生成骨骼所用的账户种子，注册桌宠命令，并管理立绘窗口的生命周期：冷启动时的对账、尺寸、点击穿透以及是否显示在全屏应用上方的实时同步、桌宠经任何途径被关闭时的销毁，以及账户锁定或切换数据库时的销毁。这两种销毁同样销毁桌宠卡片（`destroyPetCard`）。Capacitor 构建使用返回 `null` 的变体（`pet-mount.mobile.tsx`）。
- **`PetMainRuntime`**（`components/pet/pet-main-runtime.tsx`）不渲染任何内容。它通过 `usePetLook` 解析外观，在立绘桥上发布 `PetFigureSnapshot`（外观、`dndUntil`、桌宠对话的 `activity` 与 `unread`），执行立绘发回的勿扰、打开设置和卡片请求（轻点切换卡片，菜单和未读气泡打开卡片，都聚焦它的输入框），让 `card.lastPosition` 与 `card.pinned` 跟随原生卡片（`startPetCardWindowSync`），在 Tauri 里挂载 `PetCardHost`，并启动三条资源桥。
- **立绘桥**（`lib/pet/figure/bridge.ts`，频道 `"cognia-pet-figure"`，消息带版本 `v: 1`）：主窗口发往立绘的是 `snapshot`（桌宠离开时为 null）；立绘发往主窗口的是连接时的 `request-snapshot`、`dnd`（带时长开始，或结束）、`open-settings` 和 `card`（`open` 或 `toggle`）。格式不对的消息直接丢弃。没有 `BroadcastChannel` 时两端都是空操作。在立绘窗口里，快照落在 `stores/pet/pet-store.ts`，旁边是一次性动作的队列。
- **资源桥**（`lib/pet/live2d/asset-bridge.ts`、`lib/pet/sprite-v2/asset-bridge.ts`、`lib/pet/media-packs/asset-bridge.ts`）只把当前选中皮肤的文件从主窗口投影到立绘窗口，全程在内存中，不共享账户密钥。媒体按当前片段请求。更换同一编号的素材时，预览和立绘都会刷新。设置面板分别报告两个窗口的加载失败。
- **`pet.status`**（`types/pet/topics.ts`）携带 `enabled`、`figureVisible` 和 `dndUntil`。`PetStatusPublisher`（`components/pet/pet-status-publisher.tsx`）只在打开了账户数据库的地方发布（桌面主窗口，或浏览器的单一上下文），勿扰结束的那一刻再发布一次，卸载时撤回。托盘菜单（`lib/tray/state-snapshot.ts`）和 `ctx.pet`（`lib/plugin/api/pet-api.ts`）读取这个话题，而不导入桌宠模块。
- **设置写入**经过 `updatePetSettings`（`lib/pet/settings-sync.ts`）。主窗口在 Web Lock 内重新读取已持久化的记录，再应用更新。立绘通过 `updateDesktopPetSettings` 提交偏好，通过 `savePetRestingPosition` 提交停靠位置。主窗口在同一把锁内核对原生坐标与代次，确认后才保存。立绘收到回执和展示设置快照。

## 桌宠和它的对话

桌宠是一个 Agent（Character），有一条长期对话，即主聊天模型里一条普通的 `ChatSession`。`petState` 保存两个指针 `characterId` 和 `conversationId`，只有 `lib/pet/conversation.ts` 会改动它们：

- **`ensurePetConversation()`** 是单飞的。没有桌宠时直接回答没有。桌宠的 Agent 已无法解析时释放桌宠。已有的对话会被取消归档并重新置顶；缺失时经 `startNewSession` 新建（在当前工作区，不切换界面，`programmaticCreator: "pet"`），改名为桌宠的名字、置顶，再以比较并交换写入 `petState`。如果期间桌宠换了，新建的那条会被删除并重试。
- **`choosePet(id)`** 拒绝无法解析的 Agent。换桌宠时先取消旧对话的置顶，旧对话留作普通对话（可删除、可归档），再确保新桌宠的对话存在。
- **`createPetFromTemplate(name)`** 用内置桌宠模板（`lib/pet/template.ts`）新建 Agent：人设是注册在 Prompt Center 的提示词 `agents.pet.template-persona`（`lib/pet/prompts.ts`），温暖、简短；记忆的所有操作和作用域都打开，并开启 `autoLearn`；头像是暖色底上的爪印。默认名字随语言本地化。
- **`clearPetConversation()`** 是桌宠对话的「删除」。它先把 `petState` 指向空，确保一条新的空对话，再取消旧对话的置顶并删除它。桌宠的记忆保留。删除被拒绝或失败时，桌宠照样换上新的空对话，旧对话作为普通对话留下，确认框会说明这一点（`previousConversationKept`）。

首次打开时还没有桌宠：轻点立绘会打开停在首次选择页的卡片（`components/pet/card/pet-card-picker.tsx`），⌘K「与桌宠对话」进入「设置 → 桌宠 → 桌宠」（`components/settings/pet/pet-pane.tsx`），其中的选择器（`components/pet/pet-picker.tsx`）提供模板，或经共用的 `CharacterPicker` 选择已有 Agent。有了桌宠后，⌘K「与桌宠对话」、设置 → 桌宠的「打开对话」和卡片的「在主窗口打开」走 `openPetConversation`（`lib/pet/open-conversation.ts`）：`PetMount` 显示主窗口，在对话所属的工作区聚焦它并导航到聊天。⌘K「与桌宠对话」（`pet.open-conversation`）不是可绑定的快捷键；卡片的快捷键是 `pet.toggle-card`。

`PetConversationPublisher`（`components/pet/pet-conversation-publisher.tsx`）在桌宠能运行的地方（桌面主窗口）发布 `pet.conversation` 话题（`types/pet/topics.ts`）：桌宠开启且其 Agent 存在时是对话 id，否则为 `null`。存储的 Agent 被删除时，它也负责释放桌宠。聊天模块读取这个话题，从不导入桌宠模块：

- **列表。** `buildConversationSections` 接受 `pinnedLeadId`，它在每个工作区都排在「已置顶」分区最前，先于任何手动排序。对话属于其他工作区时，`usePetConversationRows`（`hooks/chat/use-pet-conversation-rows.ts`）把它补进侧栏按工作区读取的列表；打开它会跟随到它所在的工作区。这一行用爪印代替图钉，不能拖动，也没有「上移 / 下移」；对话管理器里的行也带同样的爪印。
- **菜单。** `SessionRowMenuItems` 接受 `onClearConversation`：「清空对话」（带桌宠自己的确认框，`components/pet/pet-conversation-clear-dialog.tsx`）取代「删除」，菜单和 Delete 键都一样；置顶、排序、归档、文件夹和设备接力都不提供。被清空的对话正在显示时，聊天会跟到替换它的新对话。
- **写入门禁。** `useSessionWrite` 拒绝包含桌宠对话的删除、归档、取消置顶和移入文件夹，并用提示说明原因。包含它的批量写入整体拒绝。

桌宠关闭时话题为 `null`，这条对话就是一条普通的置顶对话。配对设备的聊天里，它同样是普通对话。

## 桌宠卡片：主窗口的一个视图

毛玻璃桌宠卡片是第二个窗口（角色 `pet-card`、label `PET_CARD_WINDOW_LABEL`、路由 `/pet-card`），它从不跑轮次，也从不打开账户数据库。
它画的和发的一切都走卡片桥；原生窗口本身见[卡片窗口](#卡片窗口)。

| 部分 | 位置 | 作用 |
| --- | --- | --- |
| 线上形状 | `lib/pet/card/protocol.ts` | 请求种类、事件、错误码、常量、严格的解码器 |
| 通道两端 | `lib/pet/card/bridge.ts` | 经 `cognia-pet-card` BroadcastChannel 的 `startMainCardBridge`（主窗口）与 `connectCardBridge`（卡片） |
| 主窗口服务 | `lib/pet/card/service.ts` | 对话范围核对、按请求 id 记住答复、发送去重、在场租约 |
| 实际接线 | `components/pet/pet-card-host.tsx` | 仅在 Tauri 里由 `PetMainRuntime` 挂载；经聊天运行时的桥作答并推送状态 |
| 卡片里的文件 | `lib/pet/card/uploads.ts`、`lib/pet/card/upload-client.ts` | 主窗口暂存交来的文件；卡片逐块上传 |
| 卡片会话 | `hooks/pet/use-pet-card-session.ts` | 连接、快照、帧缓存与重放、续租 |
| 卡片视图 | `components/pet/card/` | 连接中 / 连不上状态、首次选择桌宠、对话、紧凑输入框、钉住与收起、快捷键提示 |
| 原生窗口 | `src-tauri/src/pet_window/card.rs`、`lib/tauri/pet-card-window.ts` | 定位、跟随、钉住、毛玻璃、收起、事件 |
| 窗口状态 | `lib/pet/card/window.ts`、`hooks/pet/use-pet-card-window.ts` | 主窗口的打开、切换和设置同步；卡片自己的钉住、收起与 Esc |

**桥。** 每个请求带 `requestId` 和 `source: "pet-card"`；主窗口逐字段解码，格式错误的请求回 `failed`。请求 10 秒超时。
连接期间，卡片在 1、3、7 秒后重试，仍无应答就提供“打开主窗口”。会改动东西的请求（`send`、`abort`、`approve`、`dismissApproval`、
`markRead`、`clear`、`choosePet`）按 `requestId` 记住答复（最近 128 条），重发的请求得到第一次的答复。发送还按对话与
`clientRequestId` 去重，所以卡片可以重发一个答复丢失的发送。凡是指明对话的请求，若该对话已不是桌宠对话，回 `conversation-changed`
（没有桌宠时回 `no-pet`）。主窗口在它那端启动时推送 `ready`；桌宠、桌宠对话，或桌宠 Agent 的名字、头像变化时推送
`conversation-changed`；另有 `state`（运行状态、错误、排队的追问、未读数及其水位、转写修订号）、`approvals` 和 `attachment`（交来的文件进行到哪一步），都只在有变化时推送。

**历史与进行中的轮次。** 卡片经 `timeline` 和 `turnMessages` 按时间线分页读取历史，由 `readTranscriptTimeline` /
`readTranscriptTurnMessages`（`lib/companion/desktop-message-source.ts`）作答，这和配对设备读的是同一个投影；绘制用主聊天的
`TranscriptTimelineSurface` 和 `useTranscriptController`。进行中的轮次来自广播的 `claude://message` 帧，用 `applySdkEvent` 归约。
卡片先订阅、再请求快照，期间缓存帧（最多 2,000 条）。快照带着主窗口里进行中轮次的消息，之后只重放可安全重放的帧：
`assistant`、`user`、`result`、`rate_limit_event`，以及 `message_start` / `message_delta` / `message_stop` 这几个流事件
（`lib/pet/card/live-tail.ts`）。逐 token 的增量和块开始被丢弃，因为帧没有序号，重放会重复文字；下一个完整的 `assistant` 帧会补齐。
时间线读过这一轮之后，卡片丢弃自己的副本。

**审批能到卡片。** 未打开对话的权限请求会被自动拒绝（`hooks/chat/agent-chat-events.ts`）。卡片在场时每 15 秒续一次 `presence` 租约，
主窗口为桌宠对话持有一个窗格（`retainPane(conversationId, "pet-card")`），于是 `isSessionOpen` 为真。45 秒未续租即失效，卡片在
`pagehide` 时主动放弃。收起卡片只是隐藏窗口、不关闭它，所以卡片仍然在场并保有租约：审批照样能到卡片，立绘显示等待表情。
第一项真机验证（macOS，隐藏 10 分钟）表明隐藏窗口的 WebView 定时器照常运行，只被钳到约 2 秒、从不挂起，远在 15 秒续租间隔之内。
销毁卡片（关闭桌宠、账户锁定）经 `pagehide` 结束租约。

**无本地库渲染。** 账户数据库只在主窗口解锁，在没有启动运行时的窗口里调用 `getDb` 会打开另一个库。所以卡片在消息渲染上下文
（`lib/chat/message-render-context.ts`，经 `useStorelessRender` 读取）里打开 `storeless`。内容在数据库里的部件（子代理运行、Squad 运行、
派生任务、项目线程、建议的线程、视频任务）画成 `StorelessPartRow`：一行紧凑的提示，带“在主窗口打开”。分支标记、旁聊来源链接、
附件来源操作和“学到的记忆”标签不画；召回的记忆显示该轮落库时的摘录；计划卡片、图片工作台的锁、本轮改动卡片、保留副本的来源、
消息命令和平台头像都跳过各自的读取。媒体以 `localStore: false` 解析，每张图都经 `media` 请求取得，而 `media` 只给该对话引用过的媒体。
文件预览不取需要个人出站检查的内容。

**从卡片写入。** 输入框是卡片自己的（`pet-card-composer.tsx`）：Enter 发送，Shift+Enter 换行，输入法组合期间不发送，被拒的发送把文字退回。
发送经 `submitChatMessage`（`hooks/chat/chat-send-bridge.ts`），输入一进入转写就回 `accepted`，因此主聊天自己的插话或排队规则照常生效。
卡片把这条消息显示为待发，直到时间线修订号越过受理时的修订号。审批用主聊天的 `PendingDecisionSurface`。卡片被看到时，按它显示的水位把对话标为已读
（`markSessionRead(id, readThrough)`），之后到达的消息仍是未读。卡片菜单可在主窗口打开对话或设置 → 桌宠（主窗口隐藏时先把它带到前面），并提供带桌宠确认的「清空对话」。

**从卡片发文件。** 回形针、粘贴，或把文件拖到卡片上，都按主输入框的限制暂存（最多 6 个，每个 10 MB；在本机采样的视频 500 MB），提示语也相同
（`hooks/pet/use-pet-card-attachments.ts`）。卡片没有文档解析器、视频采样器和插件，所以把每个文件交给主窗口：`attachmentChunk` 每次 1 MB，
一次一块，每次答复都说明接下来要哪一块。重复的块不会加两次，答复丢失可以续传，主窗口已不持有的上传（`attachment-missing`）从头再来。
字节到齐后，`prepareOutboundAttachment`（`lib/chat/attachments/prepare-outbound.ts`）执行主输入框的检查、提取和视频采样，
并用 `attachment` 事件报告进度、`ready` 或被拒原因。

`send` 按顺序写明上传，可以不带文字。主窗口用 `buildSendContent` 组装消息，和主输入框是同一个调用，因此脱敏门禁和摘录预算同样生效。超过内联 token 上限时回
`attachments-large` 并附估算值；卡片显示主输入框的确认框，确认后带 `confirmedLarge` 重发。消息被受理之前，卡片一直保留文件。主窗口只在卡片的在场租约内、
且对话未变时持有上传，发送带走后即释放。

卡片不收录音：转录要计费，还要先选模型，只有主输入框提供。视频按默认设置采样，选帧和裁剪也只在主输入框里有。卡片窗口和主窗口一样关掉了 Tauri 自己的拖放处理，
页面才能收到拖入的文件；选文件用的是网页自己的文件输入，所以不需要对话框权限。

对话的模型看不了图片时，卡片会在发送前、在暂存的图片和视频旁边说明。判断用的是主输入框自己的检查（`useComposerImageInput`），由主窗口针对桌宠对话运行，随 `state` 发给卡片。

**截屏与听写。** 相机按钮经 `capture_pet_card_screen` 截取卡片所在的显示器。命令先把卡片和立绘标为“不进入截图”，等合成器生效后取帧，再清除标记，
所以两者都不会出现在图里，也不会闪烁，卡片保持焦点（Linux 没有这种标记，会短暂隐藏它们）。macOS 没有授予屏幕录制权限时直接拒绝，而不是返回一张空桌面的图。
截到的图和选取的文件一样暂存。

麦克风使用「设置 → 语音」里选的引擎。浏览器识别在卡片里运行。设备端和服务商引擎由卡片录音并串流（`lib/pet/card/dictation-client.ts`：`dictationStart`、
`dictationAudio`、`dictationStop`、`dictationCancel`），主窗口识别（`lib/pet/card/dictation-host.ts`）：用的是语音端口自己的引擎，只是从卡片取音频
（`openMicrophone`）。服务商密钥、上传授权和已下载的模型都不离开主窗口。文字写在光标处，听写结束前不能发送，自动整理在主窗口运行（`dictationFormat`）并可撤销。
Cognia 的所有窗口同一时间只有一处听写，实时语音优先。

## 桌宠主动说的话

桌宠打开时，`usePetPushes`（`hooks/pet/use-pet-pushes.ts`）在主窗口运行一个引擎（`lib/pet/push/engine.ts`）。它得知用户的输入、调度器开始一次计划运行和桌宠对话空闲，
每分钟看一次，每次最多发一条。提醒走单独的通道，慢搜索不会拖住它。

| 来源 | 时机 | 上限 |
| --- | --- | --- |
| 问候 | 05:00–11:00 与 17:00–23:00 内第一次活动。早上可能提到当天的定时任务和活动托盘里在等用户处理的事，晚上可能提到今天完成或失败的任务和明天的安排 | 每个时段一次 |
| 兴趣简报 | 对关注话题的网页搜索返回了没告诉过用户的页面，且 utility 模型认为其中有新消息（`news.ts`） | 每天两次；每天搜索五个话题，最久没查的优先 |
| 话题邀请 | utility 模型从桌宠 Character 可回忆的内容里挑出一个公开话题 | 每三天看一次 |
| 日程提醒 | 调度器开始了一次计划运行（`schedule`，或补跑的 `catch-up`），且任务开着「到期提醒」。一次补跑多个错过的时间只提醒一次 | 无 |

`petPushGate` 逐条判断：来源开关、勿扰（全停）、安静时段（默认 23:00–08:00，除提醒外全停）、上表的上限，以及两条非提醒之间至少十分钟。计数在
`petState.pushLedger`，话题在 `petState.watchList`（最多 20 个，每个记 50 个看过的链接和标题）与 `declinedTopics`。同一页面换种写法的地址、
同一标题出现在别的网站，都算看过。日志只记来源、结果和原因，不记内容。

搜索和询问模型都要时间，所以每条推送在真正发出前会按它准备时的那个对话再判断一次：期间开启勿扰、关掉来源、移除话题或换了桌宠，都不再发。
对话没有接下的内容（`busy`、`unavailable`、`refused`）当天保留，再次尝试时不重新搜索，也不再问模型。距下一条的间隔从发出时算起；当天的次数和看过的页面，
要等桌宠这一轮有了回答才写入。连续两次没有回答的推送就放弃。

一次推送就是桌宠对话里的普通一轮：`submitUnattendedChatTurn`（`hooks/chat/chat-send-bridge.ts`）走聊天自己的发送路径，所以照常流式、落库、计未读。不同之处有四点：
能力授予里没有任何工具、MCP 服务器、技能和子代理，因此不会要求审批，读到的网页也无法让它做事；Character 设了 `utility` 模型就用它；在执行面板里显示为「桌宠」；
从不加入或排在进行中的轮次后面，对话忙时延后，用户在它运行时发的话成为下一轮。提示词在提示词中心（`lib/pet/push/prompts.ts`），凡是由任务、话题、搜索结果或记忆拼成的文字，
都要通过 `hasNoLeakingPii`，否则不发。

存放提示词的那一行带 `metadata.petPush`（`lib/chat/pet-turns.ts`）和 `automatedTurn: pet`。转写把它画成一行灰色标签（`PetPushRow`），点它打开设置 → 桌宠 → 主动消息；
话题邀请也在这一行回答。这一行向 `pet-companion` 端口询问，在卡片里则走桥（`watchTopic`）。时间线摘要以 `petRow` 携带这个标记，所以结束的轮次在卡片和配对设备上也画成标签。

## 给桌宠的留言

插件（`ctx.pet.deliver`，权限 `pet:deliver`）、工作流（`action.pet.deliver`）和其他对话的 Agent（`pet_deliver`，随桌宠工具提供）可以在桌宠对话里留言。三者都经过
`deliver`（`lib/pet/delivery/live.ts`），`deliverToPet` 在一次 `petState` 写入里同时判断和计数。

| 拒绝原因 | 含义 |
| --- | --- |
| `pet-unavailable` | 没有桌宠，或已关闭 |
| `self` | 桌宠对话给自己投递 |
| `empty` | 没有文字 |
| `stopped` | 用户停止了这个来源 |
| `dnd`、`quiet` | 勿扰中，或处于桌宠主动消息的安静时段 |
| `cap` | 这个来源今天已投递三条 |
| `failed` | 没能保存 |

拒绝是一个答复而不是错误，也不会留到以后再送。来源键是 `<kind>:<id>`（插件、工作流或对话 id）。文字超过 4,000 字符会截断并注明；链接必须是 http 或 https。

留言是一条 `system` 行，内容在 `metadata.petDelivery`，只有一个空的 `pet-delivery` 部件，所以任何历史转换都不会把它当成说过的话。它有自己的 `turnKey`，不触发轮次，
更新会话预览（立绘气泡显示的就是它）并计未读。只在对话空闲时写入，因为进行中的轮次会按开始时的列表保存。轮次进行中到来的留言先回 `queued: true`，
等轮次结束时再判断一次。最终没有留下的（届时被拒，或没能保存）不计入来源当天的次数。转写把它画成纯文本卡片（`PetDeliveryCard`），
没有标记、图片或自带按钮；卡片菜单可以打开来源或停止它，设置 → 桌宠 → 投递里可以恢复。

模型只从桌宠的 `context` 贡献（`lib/pet/context.ts`）得知留言：最近五条，最多 8,000 字符，以 JSON 行给出，并说明是引用数据而不是指令。

## 活动托盘

卡片标题栏的铃铛（`components/pet/card/pet-card-activity.tsx`）按顺序列出需要你处理的、未读的和进行中的工作，覆盖对话、Squad、工作流、外部 Agent 和定时任务运行。桌宠自己的对话就是卡片本身，不会列出。点一行在主窗口打开它；未读行可以逐条或全部标为已查看。

- **数据来源。** `buildPetActivity`（`lib/pet/activity/tray.ts`）合并三个已有的结果：灵动岛投影、对话列表的「需要你」「进行中」（`useConversationAttention`，所以已暂缓的对话不会出现）和未读对话。`usePetActivity` 在主窗口跟随它们，卡片从快照和 `activity` 事件拿到结果。每组最多列 30 行，并说明还有多少。
- **重启后仍在的运行。** `lib/island/work.ts` 从保存运行记录的表给灵动岛投影供数：运行中和已完成的工作流运行、定时任务运行、没有对话的 Squad 运行，以及外部 Agent 完成的轮次（`fleetSessions.turnFinishedAt`）。应用自己的维护任务、嵌套运行和已取消的运行不列。每个工作流、任务和外部会话最多一条已完成行，即最近一次。
- **是否已查看。** 完成的工作最多保留七天未读，直到打开或标为已查看，这时把它的键（`workflow:<run>`、`scheduled:<run>`、`squad:<run>`、`external:<agent>:<session>`）写进 `runAcknowledgements`（Dexie v284，保留 30 天，不同步）。灵动岛、托盘面板和活动托盘读同一份投影。运行详情页（`RunDetailPane`、工作流运行页、定时任务的运行面板）也通过 `useAcknowledgeRun` 记录。有对话的定时任务运行会打开那条对话，读过对话就算已查看。在应用开始记录之前完成的工作不算未读。
- **打开。** 对话走 `focusSessionInItsWorkspace`；其他工作走灵动岛自己的校验（`runIslandRow`），期间变化了的行会被拒绝。终端里的 Agent 没有页面：聚焦它的终端，终端已不在时打开设置 → Agent Fleet。
- **立绘隐藏时。** 桌面上没有立绘时，桌宠对话有未读会在托盘图标上画一个点（`useTrayStore.unreadDot`）。

## 语音通话

卡片标题栏的电话按钮呼叫桌宠。它在实时语音打开时（设置 → 语音）显示；没有可用的部署时会说明缺什么。通话开始后卡片变成通话视图（`components/pet/card/pet-card-call.tsx`）：当前阶段、麦克风电平波形、最近几句话、静音、（选择该模式时）按住说话、挂断。输入框仍挂载在后面，草稿和附件通话后都还在。

- **两个窗口，一次通话。** 麦克风、扬声器、连接和 `LiveVoiceController` 在卡片里运行（`lib/voice/live/call-client.ts`）。主窗口持有卡片读不到的东西（`lib/voice/live/call-host.ts`）：实时语音设置、服务商密钥、对话上下文、工具、审批和转写。两边的约定在 `lib/voice/live/call.ts`，走卡片桥的 `call*` 请求和 `call` 事件。卡片拿到的是签发好的会话，不会拿到长期密钥。
- **部署。** 主窗口按优先顺序给出可用的部署，由卡片依次拨号，因为只有卡片能看到连接或麦克风失败。
- **谁在说话。** 通话指令是桌宠 Character 的系统提示词加上实时语音的说明，两者都经过脱敏门禁；最近的对话作为上下文。
- **工具调用。** 每一次都由主窗口按与主输入框通话相同的策略决定。需要询问时，审批停在桌宠对话里并显示在通话视图中，期间卡片暂停音频。工具只会按主窗口批准的参数运行一次。
- **转写。** 每说完一轮就通过实时语音的持久化写入。挂断时再整体提交一次，保存失败会提供重试。卡片消失时由主窗口结束通话并保留已说的内容。
- **同时只有一个。** 通话在两个窗口都占用实时语音焦点，所以朗读和听写会让路；主输入框正在通话时卡片不能呼叫。收起卡片不会暂停通话。

密钥要放在握手里的服务商使用宿主的连接：卡片可以调用 `voice_live_ws_open`（由宿主限定地址并注入密钥），不能调用通用的连接命令。

## 卡片窗口

`src-tauri/src/pet_window/card.rs` 负责原生窗口，`lib/tauri/pet-card-window.ts` 封装它的命令与事件，卡片自己的状态在
`PetSettings.card`（`PetCardSettings`：`pinned`、`lastPosition`、`shortcutOffered`）。

- **创建时隐藏，首帧后揭示。** 窗口透明、无边框、可缩放（默认 380×560，最小 320×420）、不进任务栏，创建时隐藏且不获得焦点。
  渲染端在首帧绘制后经 `reveal_pet_card` 揭示它，与立绘同一个协议，另有 8 秒兜底。macOS 上它转为其他带输入的浮层共用的
  可成为 key、不激活应用的面板，所以在卡片里打字不会激活应用。
- **在立绘旁边**（`src-tauri/src/pet_window/card_placement.rs`）：优先放在立绘身体的右侧，到屏幕边缘时放左侧，两侧都放不下时放上方；
  底边与立绘的脚平齐，离立绘 12 px，离工作区边缘 16 px；比显示器还大的卡片会缩到放得下，但不小于最小尺寸。立绘被拖动、投掷或改尺寸时卡片跟随
  （`follow_figure`，由立绘的 `Moved` 事件和 `pet_window_set_size` 调用）。用户亲手拖过卡片之后，它留在用户放的地方，直到下次打开。
  立绘关闭时，卡片在上次的位置打开（`card.lastPosition`，限制在那块显示器内），没有记录时在右下角。
- **失焦不隐藏。** Esc（除非被打开的菜单、对话框或输入法组合接走）、收起按钮和系统关闭都只隐藏窗口、不关闭它，草稿、滚动位置和桥的状态都保留。
  只有关闭桌宠、账户锁定或切换数据库时才销毁卡片。换桌宠不销毁窗口，卡片跟随 `conversation-changed`。
- **钉住**（界面上叫「置顶」）。钉住时卡片浮在其他窗口上方、出现在每个 Space 上、也在全屏应用上方（macOS 用浮动层级加 `CanJoinAllSpaces` 与
  `FullScreenAuxiliary`；其他平台为置顶且在所有工作区可见）；不钉住时是普通窗口。卡片标题栏的钉住按钮和「设置 → 桌宠 → 窗口」里的开关
  都调用 `set_pet_card_pinned`，它发出 `pet-card://pinned`，主窗口据此持久化 `card.pinned`。
- **毛玻璃按平台降级**（`PetCardMaterial`）。macOS 26 用 Liquid Glass，并在旁边写上 `HudWindow`，所以 macOS 15 及更早版本得到
  Tauri 自己的 `HudWindow` 降级；效果状态为 `Active`，卡片不是 key 时材质也保持激活。Windows 11（build 22000 起）用 Mica；
  Windows 10 和 Linux 是不透明卡片。系统要求降低透明度时（macOS 的 `accessibilityDisplayShouldReduceTransparency`、Windows 的透明效果设置），
  所有平台都画不透明卡片。卡片经 `pet_card_window_state` 和 `pet-card://appearance` 读取材质（每次打开和卡片获得焦点时重新检查），
  并画成相应样子（`data-material`）：毛玻璃上是半透明表面，否则是主题表面。
- **记住位置。** `pet-card://moved` 报告卡片停下的位置；`startPetCardWindowSync`（`lib/pet/card/window.ts`）在它静止 500 ms 后写入 `card.lastPosition`。
- **打开卡片会打开桌宠。** `openPetCardWindow` 先把已关闭的桌宠打开再打开卡片，和每一次召唤立绘一样。
- **快捷键。** `pet.toggle-card` 切换卡片并聚焦它的输入框，没有默认快捷键。在用户回答过一次之前，未绑定时打开的卡片会显示一行提示：
  「设置快捷键」打开「设置 → 桌宠 → 窗口」，那里的卡片区块显示当前快捷键并链接到「设置 → 快捷键」；「以后再说」则永久收起这条提示
  （`answerShortcutOffer`、`card.shortcutOffered`）。
- **capability。** `src-tauri/capabilities/pet-card.json` 只覆盖 `pet-card` 窗口：事件监听、拖动和尺寸命令、在系统浏览器打开链接
  （只允许 http、https 和 mailto），以及卡片自己的命令（`reveal_pet_card`、`hide_pet_card`、`set_pet_card_pinned`、`pet_card_window_state`、
  `show_main_window`）。打开和销毁卡片留在主窗口；立绘和卡片的 capability 都不授予它们。

## 揭示协议源自一个真实 bug

透明浮层窗口是「创建时隐藏、由渲染端揭示」，而不是由 Rust 显示。在 WebView 完成首帧提交之前显示一个 `transparent(true)` 窗口，在 Windows 上会得到一块不透明的黑矩形，直到某个操作强制重新合成，也就是「看不见 / 点一下才出现」那个 bug。`scheduleOverlayWindowReveal`（`lib/tauri/overlay-reveal.ts`）先等待两个动画帧（先布局，再提交后）才揭示，与主窗口的 `WindowShowInitializer` 契约一致。立绘的揭示在所有平台上都经过 Rust（`revealPetWindow`）：代数检查让落在打开与首帧之间的关闭胜过揭示。在 macOS 以外，渲染端随后把尺寸微调一个像素以强制重新合成。在 macOS 上，揭示改用一个微任务而不是两帧，因为隐藏的 NSPanel 在可见之前可能收不到动画帧。已有窗口在首帧绘制之前不会再次显示。立绘路由带有 `data-pet-overlay` 标记，因此在 React hydrate 之前背景就是透明的。

## 窗口管线

立绘窗口以不抢焦点的方式创建（`.focused(false)`；Windows 上为 `WS_EX_NOACTIVATE` / `WS_EX_TOOLWINDOW`；macOS 上为不激活的 NSPanel，见 `src-tauri/src/pet_window/macos_panel.rs`），桌宠不会抢走用户正在使用的应用的焦点，也不会出现在 Alt-Tab 中。系统关闭走与 UI 相同的关闭路径。它的 capability `src-tauri/capabilities/pet.json` 只覆盖 `pet` 窗口；卡片的见[卡片窗口](#卡片窗口)。

| 关注点 | 负责者 |
| --- | --- |
| 窗口位于哪个显示器 | `work_area_for` 用窗口中心点匹配 `available_monitors` 的桌面坐标矩形（`pet_window/mod.rs`） |
| 显示器或缩放变化 | `ScaleFactorChanged` 与跨显示器的 `Moved` 发出 `pet://work-area-changed` |
| 实时尺寸变化 | `pet_window_set_size`，以底部中心为锚点并限制在工作区内，从不显示隐藏的窗口 |
| CSS 到桌面单位的指针增量 | `resolveCssToDesktopScale` / `petBoxScreenRect`（`lib/pet/overlay-geometry.ts`） |
| 任一窗口的桌宠设置写入 | `lib/pet/settings-sync.ts` 中的 `updatePetSettings`、`updateDesktopPetSettings` 和 `savePetRestingPosition` |
| 立绘窗口读不到的皮肤文件 | 三条资源桥，只投影当前皮肤 |
| 右键菜单 | `showPetFigureMenu`（`lib/pet/figure/context-menu.ts`），基于 `@tauri-apps/api/menu`；`core:default` 已授权菜单命令 |
| 全屏应用 | `desktopPet.showOverFullscreen` 默认关，经 `pet_window_set_show_over_fullscreen` 实时生效（`src-tauri/src/pet_window/fullscreen.rs`）：macOS 上立绘的集合行为去掉 `FullScreenAuxiliary`，AppKit 便不把它放到全屏应用的 Space 上；Windows 上立绘打开期间每 2 秒读一次 `SHQueryUserNotificationState`，有全屏、演示模式或 Direct3D 独占应用时隐藏立绘，结束后恢复；Linux 不检测，设置里如实说明 |
| 窗口状态持久化 | 窗口状态插件跳过 `pet` 和 `pet-card`；它们的位置存在 `PetSettings` 里 |

点击弹出窗口、它的定位代码（`pet_window/popup.rs`）、它的路由和窗口角色都已删除，栖附命令 `pet_window_get_surfaces` 也已删除。`src-tauri/src/pet_window/surfaces.rs` 仍然枚举其他应用的可见窗口，因为灵动岛要用它区分全屏 Space 和最大化窗口（`src-tauri/src/fleet/island_space.rs`）；桌宠不再爬到窗口顶上。

## 唯一的外观解析器

`resolvePetFigureLook`（`lib/pet/figure/look.ts`）是立绘窗口、设置预览和配对手机远程页共用的「桌宠长什么样」的唯一答案，三处因此不会不一致：

- **骨骼**由账户种子生成（`lib/pet/bones/generate.ts`，经 `bones/prng.ts` 以 `bones/account-id.ts` 播种），同一账户的程序化外观保持稳定，不会每次启动重掷。
- **皮肤选择**来自用户在 `PetSettings` 里的全局选择。
- **桌宠 Agent 的绑定**（`petCharacterBindings`，以 `petState.characterId` 为键）在设了字段时覆盖前两者（`lib/pet/binding/resolve-bones.ts`、`lib/pet/binding/resolve-skin.ts`）。

`usePetLook`（`hooks/pet/use-pet-look.ts`，仅主窗口）实时读取 `petState` 和绑定，再把选择降级为实际能渲染的样子：没有运行时的 Live2D 模型、无效模型或已删除的精灵包，都会画成 SVG 吉祥物。各 Character 的绑定在「设置 → 桌宠 → 外观」里编辑，在该 Agent 是桌宠时装扮立绘。

## 立绘能做什么

`PetOverlayView`（`components/pet/pet-overlay-view.tsx`）在窗口内以底部对齐渲染立绘。

- **表情。** `PetMainRuntime` 将对话的 `PetFigureActivity` 传给立绘。审批优先于语音通话。生成回复时，根据助手消息的最新片段区分说话、思考、搜索、执行命令、编辑、测试和其他工具调用。对话空闲时，活动托盘可以显示 `needs-you`、`review` 或 `working`。`lib/pet/figure/activity.ts` 将活动映射到基础姿势，并把原始语义留给皮肤。减弱动效时仍显示相应姿势或状态标识，勿扰时显示睡姿。
- **动作。** 皮肤报告实际支持的反馈。每个 `PetOneShot` 或单步行走结束时调用一次 `onActionEnd`。行走使用 `locomotion.mode = "walking"`，此时 `oneShot` 为空。切换角色会清除旧队列。审批、错误和勿扰能打断新回复触发的挥手。
- **轻点。** SVG 关节、当前帧的透明度或模型实际绘制区域决定哪里可以点。头部对应 `love`，肚子对应 `tickle`，尾巴对应 `surprised`，身体对应 `petted`。缺少对应动作时，可以用已支持的 `petted`。轻点立绘仍然切换桌宠卡片。拖动或点击透明角落都不会切换卡片。
- **拖拽与投掷。** 释放速度取松手前 140 毫秒的样本，包含松手本身。停住再松手会放下立绘。甩出时按重力、反弹和摩擦计算轨迹。物理运动使用 CSS 像素，原生窗口使用桌面坐标单位，落地保留朝向。坐标样本携带代次，重置、调整尺寸或重开窗口后，旧手势随之失效。
- **原生菜单。** 右键可打开卡片、试用当前皮肤支持的互动、控制勿扰、隐藏桌宠或打开设置 → 桌宠。左右步行动作在原地播放，移动窗口可用键盘。
- **未读。** 立绘上方的气泡携带回复预览、对话编号和消息编号。点击后卡片定位到这条消息，卡片已打开时也能定位。可以用 × 关闭气泡，或等待约五秒自动收起。未读徽标保留到已读，勿扰期间仍然可见。立绘不可用时可由托盘显示未读点。
- **键盘。** 焦点落在立绘上时，Enter 或空格打开菜单，方向键挪动窗口（按住 Shift 挪得更远），限制在工作区内并持久化。`pet.move-*` 命令可以从已绑定的快捷键做同样的事。
- **视线。** `hooks/pet/use-pet-look-target.ts` 只在本地读取光标。只有支持且启用视线跟随的皮肤才会采样。隐藏、减少动效、勿扰或点击穿透时暂停采样。光标不动时只延长有效期，无需重新渲染。
- **勿扰**让立绘安静下来：没有待机动作，也没有视线跟随；但用户对它做的事（拖动、轻点的动作）照样显示。
- **渲染开销。** `lib/pet/animation/idle-quiescence.ts` 让无事可表的立绘静止：普通 `idle` 在 12 秒后（低功耗下 6 秒），等用户处理的状态（`waiting`、`review`、`error`，可能持续数小时）在 30 秒后（15 秒），并保留面部表情。会自行结束的状态（`thinking`、`greeting` 等）保持动作。之后 SVG 皮肤停在一帧静止画面上，Live2D 把 ticker 降到 12 fps。窗口隐藏时经 `pet://suspend` 与 `document.hidden` 暂停。被遮挡的情况：立绘总在最上层，只有另一个置顶窗口或全屏应用能盖住它。macOS 上 WebKit 自己跟踪窗口遮挡（wry 没有关闭 `_windowOcclusionDetectionEnabled`）：被盖住或位于另一个 Space 的立绘读到 `document.hidden` 并停止绘制。Windows 上的 WebView2 不会这样做；在那里立绘在全屏应用上方时隐藏（见窗口管线）。`src-tauri/src/pet_window/surfaces.rs` 给出的窗口几何看不到 z 序，所以没有接入基于几何的遮挡判断；这份窗口枚举留给灵动岛判断全屏 Space。

## 勿扰

`lib/pet/dnd.ts` 定义预设（30 分钟、1 小时、2 小时、4 小时）、单次切换的默认时长（60 分钟）和上限（12 小时）。`lib/pet/set-dnd.ts` 是 `petState.dndUntil` 的唯一写入者（开始、结束、切换，都在一个 Dexie 事务里决定，所以快速按两下不会开始两次），所有开关共用它：

- 立绘的原生菜单（选预设，或结束正在进行的勿扰），
- 命令 `pet.toggle-dnd` 和托盘项 `tray.pet-dnd`（勾选状态取自托盘快照，桌宠关闭时隐藏），
- `/pet dnd [30m | 1h | 2h | 4h | off]`，
- 设置 → 桌宠 → 勿扰，
- 配对的手机或浏览器经 `pet_dnd_set`。

勿扰取代了旧的专注模式，也会暂停主动推送和投递。

## 四套受治理渲染器

`packages/plugin-contract/src/types/pet/skin.ts` 为内置 **SVG**、**Live2D Cubism 3–5**、**Sprite v2** 和 **Media**（DSH WebM 视频包与 WebP/PNG 帧动画包）定义统一契约：类型化资源选择、能力矩阵、渲染模式、视线目标和结构化诊断。未知或已删除的选择会带诊断地归一化为 SVG；不会出现空白渲染，也不会静默进入永久降级。

`lib/pet/skin-runtime.ts` 是每个 WebView JavaScript realm 中唯一的昂贵资源所有者。它按 `configuration > interactive > thumbnail` 的优先级仲裁唯一的实时渲染器，为没拿到租约的预览保留中性快照，按资源缓存句柄与对象 URL，统计 renderer/WebGL/ticker/timer/URL/load/context-loss/fallback 资源，并在失效或销毁时释放。隐藏、挂起、减少动效和点击穿透暂停的界面都会停止更新回调。Live2D 正常上限 60 fps，低功耗为 30 fps，静默期为 12 fps（`components/pet/skins/live2d/live2d-canvas.tsx`）；SVG 皮肤在一段纯待机之后降为静止帧（`lib/pet/animation/idle-quiescence.ts`）。

`lib/pet/live2d/` 负责 Cubism 模型发现、manifest 解析、导入校验、插件注册、参数/情绪/视线映射、口型同步和 URL 替换。兼容性分为 `ready`、`degraded`、`invalid`：settings、moc 或必要纹理不可用时阻止激活；缺失可选的 motion、expression、sound、physics 或 pose 时，删除对应引用并明确报告。路径穿越、归一化后重复、大小写不明确、损坏图片、Cubism 2 和超限资源都会在持久化前被拒绝。官方 Hiyori 与 Haru 语料在 `test-fixtures/pet/live2d-public-corpus.json` 中固定 revision 和 SHA-256；模型二进制下载到 `.cache`，不进入仓库。

`lib/pet/sprite-v2/import.ts` 校验 Codex 图集契约：8 列 192×208 的单元格，v1 桌宠为九行状态（1536×1872），v2 桌宠再加两行视线方向（1536×2288），版本须与图集尺寸一致。没有 `pet.json` 的单张 1536×1872 图集（ChatGPT 导出的形式）按 v1 桌宠导入，以文件名命名。`lib/pet/sprite-v2/install.ts` 是唯一的安装路径，外观设置和孵化对话里的一键导入共用它。v2 图集最后两行提供顺时针 16 个视线方向，按 22.5° 量化，并带中心死区、迟滞和输入陈旧后回到 idle（`quantizeSpriteLookDirection`，`lib/pet/skin-governance.ts`）。

内置目录 `public/pets/catalog.json` 记录每套官方精灵图的摘要、姿势、时长、命中区域和静帧。精灵图与媒体皮肤都遵循低功耗设置，长时间等待时保持姿势。媒体循环复用已解码的帧和缩略图，按片段的帧时长安排下次绘制。

### 导入和试播外观

在**设置 → 桌宠 → 外观**中选择内置精灵 Nia 或 Luma。想要 Luma 的摸头、挠肚子和碰尾巴等不同反馈，可以在**视频 / 帧动画**中安装 Luma。精灵图版支持跟随指针。角色专属皮肤优先于默认皮肤。要使用默认皮肤，在角色外观里选择继承即可。SVG 的眼睛、帽子、体型和配色可以单独调整。

展开**动作试播**，选择状态或点播片段。可以查看实际播放的片段名、时长、静帧和触摸区域。动作支持情况会区分直接支持、使用替代动作、未提供和仅可手动点播。试播只影响预览，桌宠会话和动效偏好保持不变。

### 制作可直接导入的 ZIP

制作精灵图包时，把 `pet.json` 和它指定的图集放在同一个目录。制作帧动画包时，可以从 `public/pets/luma/luma.zip` 开始，也可以自行准备 `pet-manifest.json` 和同级的 `idle` 目录。在目录中放入两张 336 × 336 的透明 WebP 图像，分别命名为 `open.webp` 和 `closed.webp`。清单内容如下。

```json
{
  "version": 1,
  "source": "cognia",
  "displayName": "Sample",
  "width": 336,
  "height": 336,
  "clips": {
    "blink": {
      "kind": "frames",
      "frames": ["idle/open.webp", "idle/closed.webp", "idle/open.webp"],
      "frameMs": 180,
      "frameDurationsMs": [1800, 90, 400],
      "stillFrame": 0,
      "loop": true
    }
  },
  "states": { "idle": ["blink"] }
}
```

将清单和 `idle` 目录一起压缩，在**视频 / 帧动画**中选择**导入动画 ZIP**，直接选取压缩包。示例先睁眼 1.8 秒，闭眼 90 毫秒，再睁开眼睛。`stillFrame` 从 0 开始。要测试第二个动作，在 `clips` 中添加片段，再把它的编号放进 `searching` 或 `tickle` 等状态。每个状态对应一个列表，必须提供 `idle`。

- 帧路径相对于清单，支持 WebP 或 PNG。`frameDurationsMs` 需要为每一帧指定时长。
- `ambient` 列出待机小动作，`ambientWeights` 为每项指定权重。带文字的片段可以设置 `noMirror`。
- `hitZones.head`、`hitZones.belly` 和 `hitZones.tail` 按左、上、右、下填写 0 到 1 之间的相对边界。`interactionCooldownMs` 设置两次互动的间隔。
- 完整格式见 `lib/pet/media-packs/manifest.ts`。也可导入 DSH 帧清单或带 `config.jsonc` 的 DSH 视频包。WebM 在桌面端转换。安装只保留声明引用的媒体与受支持的设置，包内脚本不会注册渲染器。

导入归发起操作的账号所有。导入期间改选皮肤时，会保留较新的选择。删除前的确认框列出受影响的角色，确认后在同一事务清理匹配的引用。使用同一编号还原资产后，预览和立绘都会刷新。

角色可以继承默认皮肤，也可以单独指定 SVG、Live2D、精灵图或媒体包。读取旧记录时，`live2dModelId` 会被解释为 Live2D 选择。删除当前使用的资源后，无法再解析的外观会显示为 SVG。

## 让 Agent 孵化一只桌宠

外观设置里的「AI 外观孵化室」（`components/settings/pet/pet-sprite-pack-manager.tsx`）会预置一条对话（`lib/pet/hatch/seed-hatch-chat.ts`）来运行 `$hatch-pet` 技能；其提示词注册在 Prompt Center（`lib/pet/prompts.ts`）。当 Agent 完成任务并在最后一条回复中列出 `pet.json` 和图集时，`components/pet/hatch-import-offer.tsx` 通过 `chat.footer` 提供导入选项，沿用 `lib/pet/sprite-v2/install.ts` 安装。可以将结果用于当前角色或设为默认。入口仅在已完成的桌面端孵化对话中出现。

## 数据与备份

桌宠模块（`lib/pet/module.ts`）声明了七张在用的表。访问层在 `lib/db/pet.ts`、`lib/db/pet-models.ts`、`lib/db/pet-sprite-packs.ts` 和 `lib/db/pet-media-packs.ts`。

| 表 | 内容 |
| --- | --- |
| `petState` | 一行 `{ id: "pet", characterId, conversationId, dndUntil, updatedAt }`（`PetState`，`packages/plugin-contract/src/types/pet/state.ts`）：属于本设备、不应随设置同步的状态 |
| `petCharacterBindings` | 各 Character 的皮肤与骨骼覆盖（`PetCharacterBinding`） |
| `petModels`、`petModelFiles` | 导入的 Live2D 模型及其文件 |
| `petSpritePacks` | 导入的 Sprite v2 图集 |
| `petMediaPacks` | 媒体包元数据与片段清单 |
| `petMediaPackFiles` | 按包和目录分组、按需读取的媒体文件 |

偏好存放在 `AppSettings.petSettings`（`PetSettings`）：总开关、动效偏好、皮肤选择、低功耗、视线跟随，立绘窗口的 `desktopPet` 块（是否显示、点击穿透、尺寸、位置、是否显示在全屏应用上方），以及卡片的 `card` 块（是否钉住、上次位置、快捷键提示是否已回答）。

`CURRENT_SCHEMA` 把养成相关表和旧桌宠聊天（`petProfile`、`petActivityLog`、`petAchievements`、`petInventory`、`petConversationV2`）置为 `null`，数据不迁移。没有任何桌宠表镜像到配对设备：远程页读取的是实时的 `pet_get` 应答。

流式备份把 `petState`、`petCharacterBindings` 和 `petModels` 作为分段写入，并携带全部 Live2D 模型文件、Sprite 图集和媒体包（ADR-0058 D20）：每个资源一行 `petAssets` 描述，字节紧随其后写入 `petAssetChunks` 二进制段，经由 `pet-assets-backup` 端口（`lib/pet/backup/`）写入和恢复，内核的备份代码因此不导入桌宠模块。恢复时校验每个文件的 SHA-256，按导入规则校验资源，并在回执里列出桌宠引用但本机仍缺少的每个外观资源，附重新导入的链接（`lib/data/pet-assets-restore.ts`）。v3 JSON 包携带同样的行和 `petModels` 元数据，但不携带桌宠文件字节。

## 召唤桌宠

所有召唤路径都运行 `openDesktopPetWindow()`（`lib/pet/commands.ts`），它按保存的几何位置打开立绘，并把已关闭的桌宠打开：命令 `pet.toggle-window`（全局快捷键、托盘的 `tray.pet-toggle`、托盘的「所有命令」菜单）、⌘K「切换桌宠」、设置 → 桌宠的开关、`/pet show`，以及 Agent 工具 `pet_show`。关闭立绘（原生菜单的「隐藏」、切换命令、设置）会通过 `hideDesktopPetWindow` 持久化 `desktopPet.enabled = false`，但从不关闭桌宠本身；那是总开关的职责。

- **命令**（`lib/pet/command-ids.ts`）：`pet.toggle-window`，以及窗口动作 `pet.toggle-click-through`、`pet.toggle-dnd`、`pet.reset-position` 和 `pet.move-up` / `-down` / `-left` / `-right`。它们都可以在「设置 → 快捷键」中绑定，桌宠关闭时仍保持注册，所以已绑定的快捷键依然能召唤它。`pet.toggle-window` 切换立绘。`pet.toggle-card` 打开卡片并聚焦输入框，或收起卡片；卡片会提示为它设置快捷键（见[卡片窗口](#卡片窗口)）。两者都没有默认快捷键。`pet.open-conversation`（「与桌宠对话」）只是 ⌘K 命令，不能绑定快捷键。
- **托盘**（`lib/tray/defaults.ts`）：`tray.pet-toggle`、`tray.pet-disable-click-through`（点击穿透困住指针时的恢复手段）和 `tray.pet-dnd`。
- **斜杠命令** `/pet`（`lib/pet/slash-command.ts`）：`status`、`show`、`dnd [30m | 1h | 2h | 4h | off]`。在无法运行桌宠的宿主上，它如实说明。
- **Agent 工具** `pet_show`（`lib/pet/agent-tools.ts`）：目标 `figure` 唤出立绘（这是一次召唤，会打开桌宠），目标 `settings` 打开设置 → 桌宠，可指定窗格。它只在桌面端、用户打开桌宠工具后提供，运行前会征求同意。养成相关的工具已删除。
- **指向设置 → 桌宠的链接**由 `petSettingsHref`（`lib/pet/settings-panes.ts`）生成：立绘菜单、`pet_show`、标题栏、⌘K 和手机的「我的」标签都用它。

## 设置 → 桌宠

`components/settings/pet/pet-section.tsx` 是一个列表加详情的设置区。在桌面主窗口里，它在顶部放桌宠总开关，下面是一列窗格，当前窗格写在 URL 里：`/settings?section=pet&petPane=<pane>`。

| 窗格 | 内容 |
| --- | --- |
| `pet`（默认） | 桌宠是谁：首次打开时是选择器，之后是桌宠 Agent，以及「打开对话」「编辑 Agent」「更换桌宠」（旧对话留作普通对话）和「清空对话」；Agent 不存在时说明并提供选择器 |
| `appearance` | 皮肤（内置吉祥物、Live2D 模型、精灵包与媒体包、`$hatch-pet`）、Live2D 外观、低功耗、视线跟随和各 Character 的绑定，上方是与立绘完全一致的实时预览；说明哪些备份会带上导入的文件，并链接到「设置 → 数据 → 备份」 |
| `windows` | 立绘窗口（是否显示、点击穿透、尺寸、是否显示在全屏应用上方、重置位置）和桌宠卡片（是否钉住、快捷键）。仅桌面端；其他环境说明它们在哪里 |
| `dnd` | 开始一个预设，或结束正在进行的勿扰 |

`resolvePetSettingsMode`（`lib/pet/settings-mode.ts`，由 `hooks/pet/use-pet-settings-mode.ts` 提供输入）决定这个设置区呈现哪种形态：

- `local`：桌面应用主窗口，配置它自己的桌宠。
- `remote`：宿主列出了 `pet_get` 的配对手机或浏览器，或正在驱动这类宿主的桌面端。设置区显示远程窗格（`components/settings/pet/pet-remote-pane.tsx`）。
- `unavailable`，并给出补救办法：`unpaired`、`host-without-feature`、`host-pending` 或 `secondary-window`。

注意力雷达的报告及其采集设置原先放在已删除的桌宠控制台里，现在是雷达模块自己的设置区（`components/radar/radar-settings-section.tsx`）。

## 配对设备：远程桌宠页

在配对手机上，设置 → 桌宠位于 `/me/pet`（`petSettingsHref(pane, { phone: true })`），它在「我的」子页面外壳里渲染同一个设置区。只有当配对宿主声明了 `pet_get` 时，才会提供「我的」里的入口和这个设置区。远程窗格画出桌面端的立绘，说明立绘是否打开，提供勿扰；桌面端给出桌宠对话时，还能在配对聊天里打开它（`/?session=<id>`），在那里它是普通对话。

线路上只有两个命令，定义在 `protocol/companion-commands.json`（`lib/pet/remote/commands.ts`），桌面端由 `lib/pet/remote/host-dispatch.ts` 分派，`lib/companion/desktop-write-source.ts` 把它们整组委派过去：

| 命令 | 应答 |
| --- | --- |
| `pet_get` | `PetRemoteSnapshot`（`lib/pet/remote/types.ts`）：可用性（Node 后端为 `headless-host`）、手机上画出的立绘（是否打开，以及桌面端 SVG 外观的骨骼；皮肤文件留在桌面端）、以宿主时钟计的 `dndUntil`、用来换算时差的 `hostTime`，以及 `conversationId`（桌宠对话；没有桌宠或桌宠关闭时为 `null`） |
| `pet_dnd_set` | 以合法时长开始（最长 12 小时）或结束。已关闭的桌宠仍然接受；没有桌宠的宿主拒绝 |

`pet_dnd_set` 从不进入移动端的离线队列：稍后重放的勿扰请求会在错误的时刻开始一段安静期，所以配对设备要么实时调用，要么不调用。ADR-0219 中的照料、商店、改名、soul 和桌宠聊天命令都已删除。

## 插件

`ctx.pet` 是只读的：可用性、一个公开视图（`enabled`、`figureVisible`、`doNotDisturb`）和对变化的订阅，都需要 `pet` capability 与 `pet:read`，数据来自 `pet.status` 话题。养成钩子点、`pet:interact`、奖励、插件商店物品与成就，以及桌宠 UI 插槽都已删除。详见[桌宠 API](../plugin-dev/pet)。第一方插件 `pet-daily-quests` 已从产品的插件列表中移除；它在 `plugins/` 下的冻结镜像会保留到下一次 cognia-plugins 发版。

## 相关文档

<Cards>
  <Card title="ADR-0273" href="../adr/0273-the-desktop-pet-is-an-agent-you-talk-to-in-one-conversation" description="桌宠是一个在一条对话里交谈的 Agent" />
  <Card title="ADR-0219" href="../adr/0219-pet-console-remote-care" description="配对设备的远程桌宠页（经 ADR-0273 修订）" />
  <Card title="ADR-0058" href="../adr/0058-desktop-pet-subsystem" description="已被取代；其中皮肤、渲染器、拖拽投掷、孵化导入和备份的决定仍然有效" />
  <Card title="角色" href="../chat/characters" description="桌宠绑定所装饰的 Character" />
  <Card title="桌宠 API" href="../plugin-dev/pet" description="插件能读取的桌宠信息" />
</Cards>
