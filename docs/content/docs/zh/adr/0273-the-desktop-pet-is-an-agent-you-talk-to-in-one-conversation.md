---
title: "0273 — 桌宠是一个你在一条对话里交谈的 Agent"
description: "取代 ADR-0058，修订 ADR-0219。以前桌宠走的是一条更弱的平行聊天：右键快捷窗口里打字只得到 80 token 的单行回复，对话存在私有表里，历史被贴进 system prompt，记忆只读不写，用户自己打的字会被主聊天并不施加的 PII 门禁整条拒答，没有流式、没有链接，快捷窗口隐藏 15 秒后就被销毁。子系统的大部分代码是养成游戏，状态还要跨窗口镜像。现在桌宠是用户选定的一个 Agent，在主聊天模型里有一条长期对话。它有两个窗口：桌面上的立绘，以及显示这条对话的毛玻璃桌宠卡片，卡片里有紧凑输入框和活动托盘，列出需要你处理、未读和正在运行的工作。卡片只是主窗口运行时的视图，自己从不跑对话轮次。桌宠可以在上限、安静时段和勿扰的约束下主动发消息（附带当日日程的问候、关注列表的情报简报、日程提醒），插件、工作流和其他对话的 Agent 也可以把带来源标注的消息投递进它的对话。养成全部删除；皮肤、表情、拖拽投掷和眼睛跟随保留。"
---

# ADR 0273 — 桌宠是一个你在一条对话里交谈的 Agent

**状态：** 已接受（2026-12-20）。部分实现：P1 的 WP1、WP2 与 WP7 远程部分（删除养成、`petState`、立绘原生菜单、精简远程页），WP3（首次选择与内置模板、列表顶部置顶的桌宠对话、「清空对话」、换桌宠规则、远程页打开桌宠对话）、WP4（桌宠卡片的桥与视图；无本地库的消息渲染；立绘未读角标与气泡）、WP5（立绘旁的桌宠卡片窗口，含钉住、毛玻璃分级与收起，卡片快捷键及其提示，全屏设置）以及 WP6（立绘表情跟随桌宠对话）；计划见 `docs/plans/2026-12-20-pet-conversation-companion.md`（阶段 P1–P4）。
**日期：** 2026-12-20
**取代：** [ADR-0058](./0058-desktop-pet-subsystem)。其中关于皮肤、渲染器、拖拽投掷、hatch 导入和皮肤备份的记录仍然成立，仍有约束力的部分在下文重述。
**修订：** [ADR-0219](./0219-pet-console-remote-care)。远程照护改为精简的远程桌宠页（§12）。

**相关：**
- [ADR-0270](./0270-the-home-starts-a-new-task-and-every-entry-has-one-place)：「对话」「需要你」「未读」「实时区」这些用词。活动托盘（§8）是桌宠卡片里的实时区，建立在同样的信号上。
- [ADR-0199](./0199-an-agent-variant-follows-its-base)：桌宠通过 `resolveCharacterById` 读取，因此变体覆盖同样生效。
- [ADR-0198](./0198-a-runs-capabilities-are-granted-not-patched)：主动推送和投递用能力授予定制本次运行，从不改写已解析的发送参数。
- [ADR-0225](./0225-the-tray-panel-is-a-glance-surface-assembled-from-modules)：托盘面板。它的任务行获得 §8 的“已查看”记录。
- [ADR-0250](./0250-the-runtime-is-a-headless-kernel-the-desktop-embeds)：模块清单和类型化 topic。桌宠仍是一个模块；它的设置、Agent 工具、工作流节点和插件 API 都是清单贡献。
- [ADR-0075](./0075-voice-tts-subsystem)：语音。实时语音在 P4 移进桌宠卡片（§11）。
- [ADR-0236](./0236-built-in-prompts-are-owned-slots-behind-one-prompt-center)：桌宠的推送和模板提示词是注册在 Prompt Center 的提示词。

**依据：** 2026-12-20 的一次设计与拷问（grilling）会话，下文每个决定都在会上和用户逐项确认。代码事实读自 `dev` 的 `6548df4602`；平台事实读自本地 Cargo registry 里锁定版本的 Tauri 2.12.2、window-vibrancy 0.8.1 和 tauri-nspanel 源码。

## 背景

### 桌宠的聊天是一条更弱的平行聊天

桌宠在主聊天旁边有一条自己的对话链路，每一部分都更小：

- 在右键快捷窗口里打字调用的是气泡路径 `speakAsPet`（`hooks/pet/use-pet-speak.ts:273`）：80 个输出 token、单行、最多 200 字（`lib/pet/bubbles/speak.ts:13,108`）。设置 → 桌宠里的聊天页用的是 `respondAsPet`（400 token、1200 字，`:34,133`）。同一个问题从两个入口问，回复质量不同，两轮却写进同一份历史。
- 历史存在私有表 `petConversationV2`（最多 200 对），作为一节被贴进 system prompt（`lib/pet/llm/persona.ts:215`），而不是按轮发送。
- 记忆只读（取三条），从不写回，所以桌宠记不住你喜欢什么。
- `scanIsClean` 不通过时，桌宠会整条拒答用户自己打的字。主聊天的普通发送路径（`hooks/chat/agent-chat-send.ts`）并不拦用户输入；那里的门禁在 steer、会话对端、插件 agent 轮次和工具结果上。
- 没有流式、没有 Markdown、链接不能点、没有附件，回复用的是 utility 模型。

### 窗口装不下一场对话

- 快捷窗口隐藏 15 秒后被销毁（`src-tauri/src/pet_window/reclaim.rs`）。草稿存在 `PetTalkComposer` 的 state 里，面板重新挂载就丢了。
- 默认开启点击穿透且没有悬停解锁，右键也够不到穿透中的窗口，新用户只能从托盘菜单（`src-tauri/src/tray/mod.rs:420`）或设置里关掉。
- `src-tauri/capabilities/pet.json` 是唯一覆盖 `pet` 和 `pet-popup` 窗口的 capability。它的 `allow-pet-app-commands` 只有 12 个窗口和位置类命令，没有打开链接或选文件的命令。

### 子系统的大部分是养成游戏

`lib/pet/` 有 165 个源文件，`components/pet/` 98 个，`hooks/pet/` 30 个，大部分服务于养成：会衰减的需求值、六个照护按钮、金币、商店和道具、成就与图鉴、蛋与孵化、经验与等级、照护暂停、驱动反应的 16 个事件源、日志与洞察。控制器只在主窗口运行，所以每个视觉状态、气泡和一次性动作都要经 `BroadcastChannel` 镜像到桌宠窗口（`lib/pet/events/cross-window-bridge.ts`）。养成还向外延伸：`packages/plugin-contract/src/lib/plugin/contracts/plugin-points.ts:1051-1055` 里的五个插件钩子（`onPetLevelUp`、`onPetEvolved`、`onPetAchievementUnlocked`、`onPetUnwell`、`onPetInteract`），唯一调用方是第一方 `pet-daily-quests` 插件的 `ctx.pet` API，Agent 工具 `pet_status`、`pet_care`、`pet_reward`、`pet_say`、`pet_show`（`lib/pet/agent-tools.ts:51-57`），工作流节点 `action.pet.interact` 和 `trigger.pet.event`（`lib/pet/workflow-nodes.ts`、`lib/pet/workflow-trigger.ts`），以及九个远程照护命令（ADR-0219）。

### 平台已经提供的能力

- **流式帧到达所有窗口。** sidecar 的 `claude://message` 帧经 `AppHandle::emit` 发出（`src-tauri/src/claude/host.rs:56`），这是广播；`pet.json` 已经授予 `core:event:allow-listen`。
- **轮次在主窗口组装。** 桌面本地的轮次不经过 headless Host（`cli/src/serve`）。发送参数（凭证、工具、模块上下文：`resolveSendOptions`，`lib/claude/build-options.ts`）和 Dexie 写入都在主窗口完成，所以别的窗口要发送必须请主窗口代办。`lib/companion/desktop-message-source.ts` 已经为配对手机这样做（Rust 事件 → 主窗口 WebView → Dexie → 回传），并支持时间线分页。
- **后台轮次已经存在。** `runAndCaptureAssistantReply`（`lib/ai/agent/execution/run-and-capture.ts:305`）在一个会话里、持执行租约跑一轮。连接器自动回复、Squad 和插件 agent 轮次都在用。它自己不保存回复，靠渲染端对同一事件流的订阅落库。
- **长对话会自动压缩。** `resolveAutoCompaction`（`lib/usage/context-breakdown.ts:390`）在 SDK 阈值或内置比例处压缩。
- **注意力已有信号。** 对话未读只有一个定义（`lib/chat/unread-sessions.ts`），「需要你」有 `useSessionNeedsYou`（`hooks/chat/use-session-needs-you.ts`），灵动岛投影（`lib/island/projection.ts:505`）覆盖对话、Squad、工作流和外部 Agent，有 `blocked`（等权限、计划或输入）、`failed`、`working` 和停留 10 秒的 `done`。它没有未读状态，也不含定时任务。
- **毛玻璃是原生的。** Tauri 2.12.2 自带 `Effect::LiquidGlassRegular` / `LiquidGlassClear`，支持圆角、着色和交互；当效果列表同时给出传统材质时，在 macOS 15 及以下自动降级为 `NSVisualEffectView`（`src/vibrancy/macos.rs`）。Windows 11 的 Mica 只取壁纸色调，透不出背后的窗口；Acrylic 能透底，但 window-vibrancy 文档写明它在 Windows 10 1903+ 和 Windows 11 22000 上拖动、缩放时性能差。Linux 交给合成器。效果视图跟随窗口的激活状态，而非激活面板很少成为 key window。
- **其他也都在。** 截屏（`lib/ui/screenshot.ts`，`getDisplayMedia`）、桌宠已有的安静时段设置（走共享的 `lib/notifications/policy/quiet-hours.ts`）、未绑定按键的 `pet.toggle-window` 命令（`lib/pet/command-ids.ts:10`）、Character 的模型路由（`plan` / `execute` / `utility`）和带 `autoLearn` 的记忆策略（`packages/plugin-contract/src/types/agent-config/index.ts:7140-7168`），以及按 Character 的皮肤绑定（`PetCharacterBinding`）。

## 决定

### 1. 桌宠是一个 Agent

桌宠是一个 Character（Agent）。人设、模型路由、记忆策略、工具、MCP 服务器和技能都用 Character 自己的字段，通过 `resolveCharacterById` 读取。桌宠随机生成的 soul（物种、性格、稀有度）退役。同一时间只有一个当前桌宠，可在设置 → 桌宠里更换。第一次打开桌宠卡片时，让用户选一个现有 Character，或从内置桌宠模板创建一个：温和、简短、口语化，记忆 `autoLearn` 开启。每个 Character 通过 `PetCharacterBinding` 保留自己的皮肤。界面用词是「桌宠 / Pet」，因为 *Companion* 已经指配对设备、Browser Companion 和 companion API。现在的中文文案混用「宠物」（设置、托盘）和「桌宠」（速览、搜索），凡是指桌面宠物的文案统一改为「桌宠」。术语表见 `CONTEXT.md`。

### 2. 一条桌宠对话

每个桌宠在主聊天模型里有一条长期对话：一个绑定桌宠 Character 并标记为其桌宠对话的 `ChatSession`。它置顶在对话侧栏最上方，带桌宠标识，也可以在主窗口里继续聊。「删除」改为「清空对话」：确认后清空并重建，不能归档。用户换桌宠时，旧桌宠的对话变回普通对话：取消置顶，可删除、可归档。长历史依靠自动压缩。

桌宠对话和任何对话一样运行：主聊天的默认工具和权限模式，用户在 Character 里收窄时随之收窄；按 Character 的记忆策略读写记忆；用户发起的轮次用 Character 的 `execute` 路由。它的工具审批在桌宠卡片里弹出。

### 3. 养成全部删除

删除：需求值及衰减、照护按钮及冷却、金币、商店、道具与背包、成就与图鉴、蛋与孵化、经验与等级、照护暂停、事件源与反应、日志与洞察、自主游走、soul、旧的桌宠聊天（`speakAsPet` / `respondAsPet` 路径、`petConversationV2`）、专注模式本身、快捷菜单任务列表、跨窗口状态镜像，以及雷达和 Twin 接入桌宠的钩子。爬到其他窗口顶上的行为也一并删除；它背后的窗口枚举保留，因为灵动岛要用。原先放在桌宠控制台里的注意力雷达报告和采集设置，移到它自己的设置区。

保留：皮肤体系（SVG、Live2D、Sprite v2、媒体包）及其渲染器、表情和动画、`$hatch-pet` 导入和 Agent 任务启动入口、皮肤备份、按 Character 的皮肤绑定。

数据不迁移。养成相关表和 `petConversationV2` 在 `CURRENT_SCHEMA` 里置为 `null` 并升版本；皮肤相关表（`petCharacterBindings`、`petModels`、`petModelFiles`、`petSpritePacks`、`petMediaPacks`）保留。原先镜像到配对设备的五张表一张都不再镜像：远程桌宠页按桌面端 `pet_get` 应答里的外观（SVG 骨骼）画立绘（§12），`petCharacterBindings` 只作为本地皮肤表保留。

### 4. 两个窗口：立绘和桌宠卡片

- **立绘**沿用现有的透明置顶窗口。它保留跟随桌宠对话的表情（回复流式输出时说话、语音通话时听和说、有未读推送时给出提示）和活动托盘里的最高状态，以及拖拽投掷和眼睛跟随。点击穿透保留为选项，默认关闭。另有一个默认关闭的设置，决定全屏应用上是否显示立绘。
- **桌宠卡片**是新的毛玻璃窗口，在立绘旁展开，立绘被拖走时跟随，到屏幕边缘时翻到另一侧。立绘关闭时，卡片在上次的位置打开。失去焦点从不隐藏或销毁它。「钉住」让它保持在其他窗口之上并出现在所有桌面空间；不钉住时是普通窗口层级。Esc 或关闭按钮收起卡片，保留草稿和滚动位置。
- **删除快捷窗口**，连同 `pet-popup`、`popup.rs` 和它的定位逻辑。右键立绘打开系统原生菜单：打开卡片、勿扰、隐藏桌宠、设置。
- **全局快捷键** `pet.toggle-card` 默认不绑定。第一次打开卡片时提示设置一个。它切换卡片并聚焦输入框。`pet.toggle-window` 仍从托盘和 ⌘K 切换立绘。（2026-12-21 在 WP5 修订：卡片用单独的命令，托盘和 ⌘K 的立绘切换含义不变。）

### 5. 卡片是主窗口运行时的视图

桌宠卡片从不跑轮次，也从不写 Dexie。

- 它用广播的 `claude://message` 帧按会话过滤后渲染桌宠对话，归约器是 `applySdkEvent`（`lib/chat/sdk-message-adapter.ts`）：主聊天和手机的远程会话视图（`hooks/data/use-remote-session-stream.ts`）已经共用的纯函数。
- 卡片打开期间，在主窗口登记为桌宠对话的一个打开窗格，该对话的权限请求发给卡片。否则，未打开对话的权限请求会被自动拒绝（`hooks/chat/agent-chat-events.ts`）。
- 发送、读取历史分页和回答审批，都通过一条到主窗口的请求-响应桥完成，做法与 `lib/companion/desktop-message-source.ts` 相同。主窗口照常解析发送参数并落库。
- 它用主聊天共用的时间线与消息渲染器绘制消息，但处于无本地库模式：账户数据库只在主窗口解锁，读写它的消息部件改画一行紧凑的提示，点开在主窗口查看该对话。
- 卡片窗口有自己的 capability 文件，只包含它用到的：监听事件、在系统浏览器打开链接，以及它调用的窗口命令。附件用网页自己的文件输入，不需要权限。

这一设计依赖两个尚未在真机上验证的事实：主窗口隐藏或最小化时，WebView 仍跑得够快，能流式输出、能执行主动推送；对话未打开时，后台会话的回复仍能落库。两者都是 P1 的前置条件（§14）。

### 6. 毛玻璃按平台降级

| 平台 | 材质 |
|---|---|
| macOS 26 | Liquid Glass |
| macOS 15 及以下 | `HudWindow`，效果状态强制为 `Active` |
| Windows 11 | Mica |
| Windows 10、Linux | 不透明圆角卡片，使用主题表面色和阴影 |

效果列表总是在 Liquid Glass 旁同时给出 `HudWindow`，所以 macOS 的降级由 Tauri 自己完成。系统要求降低透明度时，所有平台都画不透明卡片。不使用 Acrylic。

### 7. 卡片里有什么

- 主输入框的紧凑版：`@` 上下文、`/` 命令、`$` 技能、附件、截屏和听写，没有模型、模式和推理强度选择（由 Character 决定）。
- 截到的图里没有卡片和立绘。（2026-12-22 在 WP9 修订：改为原生截屏，把两个窗口标为“不进入截图”，不再用 `lib/ui/screenshot.ts` 加隐藏窗口：隐藏的 WebView 会停止绘制它正在等的那一帧。）
- 流式 Markdown，链接在系统浏览器打开，历史按时间分组。
- 卡片收起时，新的回复、推送或投递会在立绘上方弹出一行气泡，随后淡出为未读角标。点击任一处打开卡片并定位到那条消息。默认不朗读，每条消息带播放按钮。

### 8. 活动托盘

卡片里的铃铛打开活动托盘：需要你处理的、未读的、正在运行的，按此顺序，覆盖对话、Squad、工作流、外部 Agent 和定时任务运行。它由现有信号拼成：灵动岛投影、「需要你」和对话未读。新增两样：

- **定时任务运行**加入投影。
- **非对话类已完成工作的“已查看”记录**（工作流运行、定时任务运行、外部 Agent）：在主窗口打开或手动清除之前一直显示为未读。已完成的对话本来就有未读状态，不需要新东西。灵动岛和托盘面板读取同一份记录。

点击一行，在主窗口打开对应工作。其他对话的审批在主窗口处理，那里有上下文；只有桌宠对话自己的审批在卡片里处理。

### 9. 主动推送

桌宠可以从三个来源在自己的对话里主动发消息，每个来源单独开关：

| 来源 | 规则 |
|---|---|
| 问候 | 早晚各一，在用户当天该时段第一次活跃时发，每个时段最多一次。早上说今天的日程和待办；晚上说今天完成了什么、明天有什么。没有日程数据时只问候。 |
| 兴趣简报 | 只搜**关注列表**里的话题。桌宠从记忆里注意到一个话题时，在对话里提议并询问；确认后加入列表，列表可在设置 → 桌宠里编辑。每天最多两条，且只在有新内容时发。 |
| 日程提醒 | 日程到期时用桌宠的口吻提醒，不计入上限。 |

安静时段使用桌宠已有的 `quietHours` 设置（共享求值器），默认改为 23:00–8:00；安静时段内只允许日程提醒。勿扰（原专注模式，沿用其时长预设）暂停所有推送、投递和立绘动作。推送只在应用内：不发系统通知，调度器保留它自己的通知。立绘隐藏时，托盘图标显示未读点。

一次推送是桌宠对话里的一轮，用 Character 的 `utility` 路由运行、没有任何工具，并打上标记，让执行面板把它单列为桌宠的。（2026-12-22 在 WP10 修订：走聊天自己的发送路径，不用 `runAndCaptureAssistantReply`，所以照常流式、落库、计未读。2026-12-24 修订：发出前会再判断一次，桌宠回答之后才算告诉过用户；找到的页面算不算新消息，先由一次小的 `utility` 判断决定，对话里不会出现「没有新消息」。）触发轮次不显示。回复上方有一行灰色标签（「早间问候 · 自动」「关注：某话题 · 自动」），点开即该来源的设置。触发文本来自本地数据（日程、待办、关注话题），发出前先经过 `hasNoLeakingPii`。应用关闭期间错过的推送不补发；日程提醒按调度器自己的补跑策略处理。

### 10. 投递

插件、工作流或其他对话的 Agent 可以往桌宠对话里放一条消息：

- **插件**：`ctx.pet` 只剩可用性、订阅桌宠状态（说话、空闲、有未读）和触发表情，外加 `deliver`，需要安装时授予的新权限 `pet:deliver`。五个养成钩子和 `pet:interact` 删除。
- **Agent**：`pet_status`、`pet_care`、`pet_reward` 删除；`pet_say` 改为不需要审批的投递工具；`pet_show` 保留。
- **工作流**：删除 `action.pet.interact` 和 `trigger.pet.event`，新增 `action.pet.deliver`。仍含旧节点的工作流不迁移，旧节点显示为未知节点，需手动替换。

投递以原文卡片展示，标明来源并可跳回来源，进入对话上下文，用户可以接着问桌宠。不经模型改写。每个来源每天最多三条；卡片菜单可以停止接收某个来源（在设置 → 桌宠里恢复）；安静时段和勿扰同样适用。第一方插件 `pet-daily-quests` 在 `cognia-plugins` 仓库删除，pin 随发版更新。

### 11. 卡片内的实时语音（P4）

通话时卡片切换为通话视图（波形、静音、挂断），立绘做听和说的动作。双方转写按轮写进桌宠对话，工具审批在卡片里弹出。复用通话控制器（`lib/voice/live/controller.ts`）。它的审批步骤不再直接 import chat store，改走 §5 的同一条桥；`LiveVoiceDialog` 也不再是唯一宿主。

### 12. 配对设备

ADR-0219 的远程控制台改为精简的远程桌宠页：立绘、勿扰开关，以及在配对聊天里打开桌宠对话的按钮（在那里它就是一条普通对话）。照护、商店、改名、soul 和桌宠聊天命令从 `protocol/companion-commands.json` 及其 schema 中删除；快照缩减为页面要画的内容，并新增一个勿扰命令。主动推送只在桌面端运行。

### 13. 设置 → 桌宠

保持列表加详情的结构（ADR-0058 D16），分为这些面板：桌宠（当前 Character、模板）、外观（皮肤、导入、备份）、窗口（立绘、全屏、点击穿透、卡片、快捷键）、推送（来源、关注列表、安静时段）、投递（已停止接收的来源）和勿扰。

### 14. 交付阶段

| 阶段 | 范围 |
|---|---|
| P1 | 桌宠 Character 与首次选择、桌宠对话、两个窗口、运行时桥、流式、未读角标、卡片内审批、毛玻璃、删除养成与数据、精简远程桌宠页（删除养成会在同一阶段移除远程照护命令） |
| P2 | 附件、截屏、听写 |
| P3 | 主动推送、关注列表、投递（插件 API、Agent 工具、工作流节点）、含定时任务和“已查看”记录的活动托盘 |
| P4 | 卡片内实时语音 |

P1 开工前先做三项真机验证：主窗口隐藏和最小化时，流式输出和后台轮次仍然正常；NSPanel 形态的桌宠卡片在效果状态 `Active` 下保持 Liquid Glass 及 `HudWindow` 降级；未打开的对话里，后台轮次的回复能落库。

## 考虑过的方案

- **改进桌宠自己的聊天并继续分开。** 否决：模型、记忆和门禁各不相同的两条聊天会持续分叉，桌宠永远用不上工具、记忆写回和主输入框。
- **跟随当前对话的 Character。** 否决：主窗口一切换对话，桌宠的身份和历史就跟着变。
- **养成保留为可选模块。** 否决：为一个桌宠已经不玩的游戏，继续维护状态机和跨窗口镜像。
- **一个窗口在胶囊和卡片之间变形。** 否决：`popup.rs` 记录的缩放与重定位竞争，正是快捷窗口当初独立成窗的原因。
- **Windows 用 Acrylic。** 否决：文档写明的拖动和缩放开销；改用 Mica 或不透明。
- **推送发系统通知。** 否决：调度器已经会通知，桌宠的消息是陪伴，不是警报。
- **不问用户、从记忆推断兴趣。** 否决：搜索会把话题发出去，所以每个话题都由用户确认。
- **用模型改写投递内容。** 否决：每条消息多一次调用，还可能改变来源的原意。

## 影响

- 桌宠子系统删掉大部分文件；`lib/pet/` 保留皮肤、绑定、hatch 导入、备份、立绘的物理和视线跟随、推送和投递。
- 插件契约变化（`ctx.pet`、钩子、新权限），authoring kit 需要重新打包并更新 pin；`cognia-plugins` 发布一个不含 `pet-daily-quests` 的版本。
- `protocol/companion-commands.json` 及其请求、响应 schema 变化；早于此改动的配对客户端将失去被删除的命令。
- 用户会失去桌宠的进度、背包、成就和旧的桌宠对话。这符合仓库“本地数据不迁移”的规则。
- 桌宠依赖主窗口存活，这与所有桌面轮次一致；P1 的验证决定主窗口隐藏时这一点是否成立。
- 主动推送消耗 utility 路由的 token，并在用量里单列。
