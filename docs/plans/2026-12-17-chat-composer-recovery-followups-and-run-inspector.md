# 聊天输入框融合状态层、后续提示词与右侧执行 Trace 统一计划

日期：2026-12-17  
基线核对：`d8fdfc6879`  
原型参考：`.cache/prototypes/cognia-chat-final-prototype.html`（已通过双端 Desktop + Mobile 390px 视觉核对与两轮独立 `reviewer` subagent 复查）  
外部架构对照：DeepSeek Harness（`@deepseek-ai/dsh-client-ui-slots` + `dsh-client-ui-conversation`）与 Claude Code Official Mods（`ui.render` / `AbovePromptList` / `Pane` 自适应 `placement` / `next-steps`）。

---

## 0. 对照 DSH 与 Claude Code Mods 的核心架构校准

对照 **DeepSeek Harness（DSH）** 与 **Claude Code Mods** 的一线实现，发现此前草案虽然在视觉上已经收敛，但在**扩展模型、焦点路由与遮挡仲裁**上仍有 5 处结构性短板，本版计划统一升级如下：

| 维度                             | DSH / Claude Code Mods 的成熟设计                                                                                                                                                                                                                                                                                                                                                             | 此前草案的隐性短板                                                                                                                                        | 本版修订方案                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 输入框内部槽位模型**        | **DSH** 将输入区拆成显式基数（`chain` / `single` / `list` / `hoc`）的语义席位：`conversation.composer`（`chain` 临时接管，底层保留原 composer 不重挂载）、`conversation.input.placeholder`（`chain` 空框占位/幽灵提示）、`conversation.input.activity`（`single` 展开式活动，如录音波形临时占满行并在卸载时释放）、`conversation.input.dock`（队列/任务停靠）、`input.left` / `input.right`。 | 仅靠零散布尔开关（`fusedTop` / `showHintCarousel` / `ghostCardOpen`）和 3 个硬编码角标位 `["end-1","end-7","end-13"]` 拼装，新加 `ghost` 或插件极易打架。 | 建立清晰的三条优先级链 + 受控内部席位：① **接管链**（`DecisionDock > RecoveryConfirm > AskUser`，底层永不重挂载）；② **空框占位链**（`FollowUp Ghost > HintCarousel > Plan/Default`，彻底消灭布尔冲突）；③ 补齐 `chat.input.deck`、`chat.input.draft.actions`、`chat.input.attach` 与 `chat.input.activity`（单占位可扩展活动区）。                                                                                                                 |
| **2. 输入框上方多条堆叠治理**    | **Claude Code Mods** 将所有输入框上方条目统一收进 **`AbovePromptList`**：① 任意权限审批/对话框/接管激活时**整组自动隐藏**；② 多插件行堆叠时提供**一键折叠总开关**（缩成一行 `▸ plugin panel hidden`）。                                                                                                                                                                                       | 仅让 `FollowUpSuggestions` 在 `recoveryRequired` 时折叠，多个 `chat.input.above` 插件条与状态带在审批/中断时仍可能继续堆高。                              | 把输入框上方非阻断条收束进统一 `AbovePrompt` 治理区：**任意阻断态（审批 / 确认 / 对话框）下整组退让**；多插件条堆叠时提供统一收起微条，防止插件把输入区撑成摩天大楼。                                                                                                                                                                                                                                                                               |
| **3. 点击工具/核对的响应式落点** | **Claude Code Mods** 的 `Pane` 按容器宽度自适应 `placement`：`≥ 800px` 为 `'dock'`（贴右侧栏），`< 800px` 为 `'inline'`（输入区上方限高 12 行滚动）。                                                                                                                                                                                                                                         | 把「右侧栏 vs 就地展开」只做成静态开关，还要手动跨 5 层组件透传 `hasSessionDock` 布尔值。                                                                 | **采用 DSH 的 `ConversationFocus` 声明式焦点路由 + Claude Code 自适应 `placement`**：定义 `ConversationFocus`（`tool-call` / `run-trace` / `session-usage`），由挂载了右侧栏的宿主向轻量 store 声明「接受哪些 focus kind」。点击工具时：`auto`（默认）下宽屏且宿主接受 → `dock`，手机 → `sheet`（现有 `ContextWorkbenchMobileDrawer`），窄屏/无 dock 宿主（Workflow / AgentBuilder）自动落 `inline`；**彻底消除 5 层 `hasSessionDock` prop 透传！** |
| **4. 续跑语义与对话污染**        | **DSH** 的 `conversationContinuation`（`▷`）提交空续跑请求（`source.kind: 'retry'`），**绝不向对话流插入假的用户中文消息气泡**，也不破坏 KV Cache；仅对有副作用不确定性的中断才要求人工确认。                                                                                                                                                                                                 | Cognia 现有 `useComposerResume` 会插入一条可见的假用户消息气泡（`resumePrompt`），与 `runResumeInterrupted`（`skipUserAppend: true`）行为割裂。           | 统一续跑路径优先走静默协议续跑（`skipUserAppend: true` + `closeParkedAgentTurnRun`），不再往聊天记录里塞重复的假用户气泡；无工具副作用的普通停止/断网支持 `▷` 一键直续，`mayRepeat` 强制走原地安全确认。                                                                                                                                                                                                                                            |
| **5. 后续建议的智能节流**        | **Claude Code `next-steps`** 在运行中、后台子 Agent 未结束、审批/表单打开、或回复过短时**直接跳过模型调用**；且发送或新轮开始时立刻清空。                                                                                                                                                                                                                                                     | 此前仅在 `recoveryRequired` 时延迟，子 Agent 后台跑着或回复只有「准备就绪」4 个字时仍在烧辅助模型 token。                                                 | `useFollowUpSuggestions` 增补低噪声门控：存在活跃后台子 Agent、存在待决审批/中断恢复、或末条助手回复极短（纯确认词/无实质内容）时跳过自动请求，降低 token 消耗与干扰。                                                                                                                                                                                                                                                                              |

---

## 1. 背景与确认的设计决定

针对当前聊天界面中存在的四个割裂与冗余问题：

1. **中断恢复弹窗割裂**：`WorkSubmissionNotice` 目前以粉色 `<Alert variant="destructive">` 固定钉在 `chat-surface-stage` 最顶部（scroll 区域外），滚屏后横切在历史消息上方，且与右下角发送按钮的 `▷`（`useComposerResume`）形成**两个重复续跑入口**——点击 `▷` 还会绕过 `observed-tool-activity` 的副作用二次确认并漏掉 `closeParkedAgentTurnRun()`。
2. **后续输入提示词杂乱**：`FollowUpSuggestions` 把 25–45 字长中文硬塞进 `rounded-pill` 换行胶囊，漏用 `--composer-notice-inset` 导致左轴与下方 `Last run` / `+` 按钮错位；移动端未控高度容易臃肿；`recoveryRequired` 未解决时仍会触发计费 LLM 请求并与恢复条争夺注意力。
3. **空闲态 `Last run` 常驻且运行态台阶割裂**：`RunPanel` 在任何工具轮结束后常驻 2 行 `Last run` 灰条在输入框上方，与右侧已有 `run-context` / `session-usage` 面板信息重复；运行中又通过 `ComposerRunStatusStrip` 画成内缩“文件夹标签帽”，与 `ComposerFusedWrapper` 形成两套几何语言，展开抽屉还会把流式消息顶跳。
4. **已有 Trace / 用量能力未与输入框打通**：`AgentTraceTree`（`components/logging/agent-trace-tree.tsx`）、`SessionUsagePanel`（`session-usage`）、`RunContextPanel`（`run-context`）与移动端 `ContextWorkbenchMobileDrawer` 均已存在，但输入框无法直达右侧排查。

经多轮 HTML 原型对比与 `reviewer` subagent 代码侧审查，确认目标方案如下：

| 项                      | 最终决定                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **输入壳几何**          | **统一全宽融合壳（`ComposerFusedWrapper`）**：正常态为单卡；运行中、工具审批、中断恢复全部作为全宽顶带融在输入框外框内（`1px` 内部分隔线，零内缩台阶，零宽度跳动），遵循每套 `composerSkin` 圆角。                                                                                                                                                                                                                                       |
| **中断恢复 & `▷` 统一** | `WorkSubmissionNotice` 移入 `ComposerFusedWrapper` 单行顶带（桌面 `38px` / 手机 `44px`），不提供假 `[×]` 关闭按钮（续跑或发新消息后自动消除）。统一 `▷` 为唯一续跑按钮（优先级 `work-recovery` > `chat-continuation`）；当 `mayRepeat === true` 时，点 `▷` 或空框提交将顶带**原地切换**为安全确认条（`role="alert"`，焦点落到「取消」，手机端允许 2 行换行绝不截断警告，禁止连续双按 `Enter` 误确认）。                                  |
| **后续输入提示词**      | 桌面采用 **F1 无表头极轻纵向行**（对齐 `--composer-notice-inset`，填入编辑为主，保留 `directSend` 差异化视觉，`×` 在首行右侧，保留 `unavailable`/`error` 条）；手机采用 **M1 `1+2` 折叠单行**（默认 1 行 `44px` 触控目标 + `+2 ▾` 按需展开，无 `<kbd>`）。快捷键保留纯 `↑/↓` 给 `useInputHistory`，改用 `Alt+]` / `Alt+[` 切换建议、`Tab`/`→` 填入、`Esc` 关闭。`recoveryRequired` 期间延迟预测（不浪费 LLM 计费），仅显示按需加载入口。 |
| **运行中条 & `TTFT`**   | 移除默认常驻的空闲 `Last run`（默认只在运行中 / 有排队 / 有进行中任务 / 有 IM 活动时显示）；运行中顶带展示 `● Working · 18s · 2 tools · <tool> ↗`，右侧条件展示 `TTFT`（仅本机发起且实测 `> 0` 时显示，重连流不伪造）+ `tok/s`（尊重 `RunStatusBarSettings` 开关）。点击工具名 / `核对 ↗` 直接打开右侧面板（手机走现有 `ContextWorkbenchMobileDrawer`），仅 **Steer 队列**（保留改 / 排序 / 插队确认 / 定位 / 移除）留在输入框上层内联。 |
| **右侧面板复用**        | **不重复造面板，不把用量塞进 `run-context`**：给现有 `RunContextPanel`（`run-context`）新增 `Trace` 页签（复用 `AgentTraceTree` + 实时 `deriveRunRecord` / `ToolCallView` / `SubagentTree` + `/logs ↗`）；`$0.00` 与 `0.9%` 保留现有两个 popover（守住 `CHROME_BUDGET.composerToolbar = 9`），仅在 popover 内补「查看完整用量 ↗」跳现有 `session-usage` 面板。                                                                           |

---

## 2. 代码侧现状核对与风险矩阵

以下事实均在当前仓库核对确认：

| 风险等级 | 风险点与代码证据                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 化解方案                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **高**   | **模块边界门禁（`pnpm audit:modules` G3）**：`scripts/gates/module-ownership.json` 中 `logging.api` 仅含 `hooks/logging/use-theme-colors.ts`（L628），`chat.api` 不含 `lib/chat/run-record.ts`、`tool-call-view.tsx`、`subagent-tree.tsx`（L176–220）。`context-workbench` 直接引用它们会触发 G3 失败。_(已核实：`work-submission` 与 `chat` 同属 `kernel`，`composer.tsx` 引用 `useWorkSubmissionStatus` 合法；`context-workbench` 属 `module`，可合法引用 `logging` 与 `chat` 的 `api` 且不触发 `baseline-growth.json` 增长)_。 | 在 `scripts/gates/module-ownership.json` 中将上述叶子文件加入 `logging.api` / `chat.api`，核实 `agent-trace-tree.tsx` 不反向依赖 `context-workbench`（防环），并跑 `pnpm audit:modules` 验证。                                                                                                                                                                                                                                                                                                  |
| **高**   | **无 `ArtifactWorkspaceDock` 的次级宿主与 5 层 prop 透传**：`ChatPane` 被 **5** 处挂载——主桌面（`ChatPaneGroup`）、主手机（`AppShellMobile`）、`ResourceWorkbenchChatPanel`、**Workflow 编辑器侧栏**（`chat-tab.tsx:31`）、**Agent Builder**（`agent-builder-chat.tsx:19`）。后两处没有 `ArtifactWorkspaceDock`，直接调 `revealSessionPanel` 会静默失效；而手工穿透 5 层传 `hasSessionDock` 又会污染中间组件签名。                                                                                                                | 借鉴 **DSH `ConversationFocus`**：新建轻量 `lib/chat/conversation-focus.ts`（或并入 `artifact-dock-layout-store`），由 `ArtifactWorkspaceDock` 挂载时注册可接受的 focus kind（`tool-call` / `run-trace` / `session-usage`），卸载时注销。调用方（`RunPanel` / `WorkSubmissionNotice` / `SessionCostBadge` / `ContextUsageIndicator`）直接读 `canInspect(kind)` 并按容器宽度自适应 `placement`（`≥ 800px` 且有接收者 → `dock`，手机 → `sheet`，否则自动落 `inline`），**零 5 层 prop 透传**。    |
| **高**   | **`ComposerBox` 重挂载、`ComposerGhostCard` 冲突、双层毛玻璃与键入渲染隔离**：`composer.tsx:1534` 要求 `ComposerBox` 不能重挂载；`composer-box.tsx:513` 写了 `ghostCardOpen = !fusedTop && ...`；`composer-box.tsx:538` 自身带 `data-tonality="translucent"`；`chat-view.tsx:1254` 用 `[data-ctxbar-scope]` 挂 `<WelcomeNoticeStripSlot>`；`composer.render-isolation.test.tsx` 严格要求 8 次键入对 toolbar/popover 0 重渲染、10 次父级重渲染对 `ComposerBox` 0 重渲染。                                                          | 1）`ComposerFusedWrapper` 始终保持**单一不变外层 DOM 结构**，永不切换 `div.contents ↔ div`；2）拆分 `fusedTop`（纯几何）与 `suppressGhostCard`（仅 `decisionDeck` 打开时为 true）；3）有融合上层时由外层 `ComposerFusedWrapper` 统一承载 `data-tonality="translucent"`、`ComposerBox` 去除自身重复毛玻璃，并核对 `[data-ctxbar-scope]` 空态提示条对齐；4）所有插件槽 `context` 必须 `useMemo` 稳定引用（禁止传每键变化的新对象或 `textValue`），`WorkSubmissionNotice` 留在独立 `memo` 叶子内。 |
| **高**   | **`ghost` 建议模式与既有输入框叠加层/快捷键冲突**：`composer-box.tsx:501–506, 795` 在空输入框挂 `<ComposerHintCarousel>`；`composer-box.tsx:664–799` 与 `composer-ghost-text.tsx:58–86` 对字体/行高/右侧 `padEndClass`/`compactLayout` 有精确对齐契约；`composer-keydown.ts:322` 在 macOS 下 `Option+]` 产生 `‘`、IME 产生 `】`，必须用 `e.code` 匹配。                                                                                                                                                                           | `ghost` 建议覆盖层与 `showHintCarousel` 互斥、在 `isComposing \|\| preview?.on \|\| disabled` 时隐藏，复用 `TEXTAREA_TYPOGRAPHY` / `OVERLAY_FONT_SIZE` / `OVERLAY_MONO_CLASS` / `padEndClass` / `compactLayout`（桌面单行 `h-9`、紧凑最多 2 行防撑高）；`Alt+]` / `Alt+[` 统一匹配 `e.code === "BracketRight" \| "BracketLeft"` 且仅在 `!completionTrigger` 且无活跃 `ghost` 候选时生效。                                                                                                       |
| **高**   | **`CHROME_BUDGET.composerToolbar = 9` 门禁与底栏 popover**：`lib/ui/chrome-budget.ts:174` 与 `bottom-toolbar.test.tsx` 卡死底栏控件上限为 9；`$0.00`（`SessionCostBadgeLive`）与 `0.9%`（`ContextUsageIndicator`）各自承载独立 popover（含一键压缩上下文）。_(注：原型底部简化的单按钮仅供示意，真实代码以本计划保留双 popover 为准)_。                                                                                                                                                                                           | 不在底栏增加第 10 个按钮、不破坏两个既有 popover；通过 `composer.tsx → bottom-toolbar.tsx → session-cost-badge-live.tsx / context-usage-indicator.tsx` 透传 `hasSessionDock`，仅在 popover 底部增加「查看完整用量 ↗」跳 `SESSION_USAGE_PANEL_ID`（关闭态不占 `countControls`）。                                                                                                                                                                                                                |
| **高**   | **`WorkSubmissionNotice` 多状态、`subagent` 无输入框态与既有测试断言**：`work-submission-notice.tsx` 除 `mayRepeat` 外还有 15 个完整性错误码（`destructive`、`!mayRepeat`）、`blocked`、`queued`、`BootReplayPausedNotice`、`sourceKind !== "chat"`；`chat-view.tsx:1219` 对 `subagent` 令 `composerCore = null`；`chat-view.test.tsx:665–686` 断言 `WorkSubmissionNotice` 在 `chat-surface-stage` 顶部；`run-panel.test.tsx:247–309` 断言空闲态默认显示 `run-panel-replay-summary`。                                             | 用统一 hook `useUnifiedComposerResume` 做优先级联合判定（`work-recovery` > `chat-continuation`）；按状态准确分流文案与 tone；仅当 `▷` 实际可用时才显示「点 `▷` 续跑」；`composerCore === null` 时保留底栏外降级挂载；同步迁移 `chat-view.test.tsx:665` 与 `run-panel.test.tsx:247`（补 `showWhenIdle: true/false` 双测；已核实 `tests/e2e/` 无对应 testid 耦合）。                                                                                                                              |
| **高**   | **`Required<RunStatusBarSettings>` 强类型联动与 `authoring-kit.json` pin**：`lib/chat/run-bar-defaults.ts:15` 与 `lib/chat/run-bar-metrics.ts:25` 使用 `Required<RunStatusBarSettings>`；且 `scripts/build/plugin-artifact-contract.mjs:193–249` 会对 `packages/plugin-contract/src` 下**全部非测试 `.ts/.tsx/.json`** 计算 `sdkSourceSha256`（`composerAssistance` 与 `runStatusBar` 在 `settings-sync.ts:128,147` 均为 `desktop-only`，不走云同步）。                                                                           | 凡改动 `RunStatusBarSettings` 必须同步改 `run-bar-defaults.ts`、`run-bar-metrics.ts`、`run-status-bar-card.tsx` 及其测试；凡改动 `packages/plugin-contract/src/**`（含新增设置字段或新增输入框内部插件点位）须按 `AGENTS.md` 同步处理 `authoring-kit.json` pin，不静默破坏契约校验。                                                                                                                                                                                                            |
| **中**   | **`RunPanel` 5 项存量功能防回归**：`run-panel.tsx` 现有 `run-panel-stuck-queue`、空闲 `TaskProgressChip`、`subagentChip`、IM `ConversationActivityNotice`（`activityInComposer`）、完整 Steer 队列（`@dnd-kit` 拖拽/行内编辑/跳消息/`steerInterruptConfirmed`）、以及 `runtimeStrip`/`HistoryWaitStrip`（`chat-view.tsx:888`）。                                                                                                                                                                                                  | 全部完整保留，只收口空闲态 `replay`（`Last run`）与外置内缩帽几何，不做功能阉割。                                                                                                                                                                                                                                                                                                                                                                                                               |
| **中**   | **`TTFT` 口径与多编排器**：`setSessionStatus` 分散在 5 个编排器中，且 `ChatSessionGates` 存在远端中途重连。                                                                                                                                                                                                                                                                                                                                                                                                                       | 在 `chat-store` 写消息分片的统一边界处、仅对**本机发起**且 `runTiming.startedAt != null && firstTokenAt == null && !reattached` 的轮次记录一次 `firstTokenAt`；无值时 UI 彻底不渲染。                                                                                                                                                                                                                                                                                                           |
| **中**   | **`DockRevealIntent` 子页签定位**：`stores/artifact/artifact-dock-layout-store.ts:41` 当前仅有 `{ panelId, mode }`，`RunContextPanel` 是非受控 `<Tabs defaultValue="working-set">`。                                                                                                                                                                                                                                                                                                                                              | 扩展 `DockRevealIntent` 增加可选 `{ subTab?: string; focusSpanId?: string }`（向后兼容），`RunContextPanel` 消费一次并切至 `trace` 高亮目标 span。                                                                                                                                                                                                                                                                                                                                              |

---

## 3. 提示展示模式、点击行为配置与主题/皮肤兼容规范

> 注意区分两个正交维度：**颜色主题**（Nord / Catppuccin / Sakura / VSCode VSIX / 自定义主题）与**形状风格包**（Soft / Studio / Sharp）已由 `lib/appearance/` 统一承接，本设计只消费语义 CSS 变量与 `composerCardRadiusPx(skin, compactLayout)`，不另造颜色主题；以下讨论的是**提示的位置/呈现样式与点击后的交互表现**是否提供模式切换。

### 3.1 哪些维度值得做成可配置模式，哪些坚持单一最优解

| 维度                                    | 设置项归属                                                                                                                 | 推荐选项                                                                                                                                                                                                                                                                                                                                                                                      | 工程判定与理由                                                                                                                                                                                                       |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **后续提示词展示形态**                  | `composerAssistance.suggestions.presentation`（新增可选字段）                                                              | 1. **`list`（默认）**：桌面极轻纵向行 F1 / 手机 M1 `1+2` 折叠单行<br>2. **`ghost`**：输入框内联幽灵预览 + 单行 `1 2 3` 切换条（零纵向增高）<br>3. **`cards`**：桌面紧凑 3 列短卡（2 行截断；手机自动回落 M1）                                                                                                                                                                                 | **值得提供。** 极客键盘流（爱 `ghost` 零占高）与中文长句阅读流（爱 `list` 一眼扫全）需求真实分化；三者共用同一 `useFollowUpSuggestions` 数据源与键盘钩子，纯渲染层分支，无状态机分裂。                               |
| **后续提示词点击表现**                  | `composerAssistance.suggestions.acceptance`（**已存在**，`packages/plugin-contract/src/types/agent-config/index.ts:4634`） | **`"draft"`（默认 · 填入编辑，`↳ 填入`）** / **`"send"`（点击直接发送，`↑ 发送`）**                                                                                                                                                                                                                                                                                                           | **复用既有设置，不重复新建。** 本次补齐视觉差异（图标 + 尾标胶囊），避免 `send` 模式下误触直接发出；`Tab` / `→` 在两种模式下保持「填入编辑」语义不变。                                                               |
| **运行中/中断态点击工具或「核对」表现** | `runStatusBar.inspectBehavior`（新增可选字段）                                                                             | 1. **`auto`（默认，借鉴 Claude Code `Pane` 自适应 `placement`）**：宽屏（`≥ 800px`）且 `canInspect("run-trace")` 为真 → 打开右侧 `run-context → Trace`；手机 → `ContextWorkbenchMobileDrawer`；窄窗/无 dock 宿主（Workflow / AgentBuilder）自动落 `inline`<br>2. **`dock`**：有 dock 时强制右侧栏<br>3. **`inline`**：始终在融合上层就地展开（不切走右侧正在查看的 Artifact / Canvas / Diff） | **自适应优先 + 可覆盖，零死点且零死代码。** 默认按容器宽度与宿主能力自动选择最优落点，同时满足「右侧正在看代码不想被切走」的高频场景。                                                                               |
| **空闲态 `Last run` 可见性**            | `runStatusBar.showWhenIdle`（新增可选字段）                                                                                | **`false`（默认 · 空闲隐藏，详情进右侧面板）** / **`true`（空闲常驻单行 `Last run`）**                                                                                                                                                                                                                                                                                                        | **低成本兼顾习惯差异。** 仅控制 `RunPanel` 的 `replay` 门控开关。                                                                                                                                                    |
| **中断恢复提示位置与安全确认**          | **不做多模式**（单一路径）                                                                                                 | 固定为全宽融合上层单行条 + `▷` 统一续跑 + `mayRepeat` 原地安全确认                                                                                                                                                                                                                                                                                                                            | **明确拒绝过度设计。** 中断恢复是低频安全关键路径（涉及工具重复执行风险）；做成「顶部弹窗 / 时间线 / 底部融合」三套模式会让 `ChatView` / `Composer` 维护三套状态机与无障碍焦点流，属于典型的 90% 复杂度换 10% 收益。 |

### 3.2 与既有外观系统（Style Pack × Composer Skin × Wallpaper）的契约要求

- **Style Pack（`Soft` / `Studio` / `Sharp`，ADR-0148）**：
  - 徽章与轻按钮一律用 `rounded-pill`（禁止硬编码 `rounded-full`），确保 `Studio` 落回 `8px`、`Sharp` 落回 `0px`；
  - `Sharp` 下 `elevationMax: 0` 会抑制全部 `shadow-*`，因此融合壳、F1 高亮行和确认条必须靠语义边框（`border-border` / `ring-warning/40`）而非纯阴影表达层级。
- **6 套 Composer Skin（`classic` / `airy` / `dense` / `full` / `focus` / `sharp`）**：
  - `ComposerFusedWrapper` 统一读取 `composerCardRadiusPx(skin, compactLayout)`，并将 `skin.mono` 透传到融合上层条；
  - F1 与 `chat.input.above` 统一读取 `composerNoticeVars` 计算出的 `--composer-notice-inset`，保证 6 套皮肤下左轴全部与 `+` 按钮对齐。
- **壁纸通透（`body[data-bg-enabled="true"]`）**：
  - `ComposerFusedWrapper` 统一承载 `data-tonality="translucent"`，避免上层状态条与输入框各自毛玻璃产生接缝；
  - 壁纸开启时，F1 列表包裹一层轻量半透明背板，确保浅色/复杂壁纸下文字依然满足 WCAG AA 对比度。

---

## 4. 插件扩展点（Plugin Extension Points）全景核查与补全设计

核对了 `packages/plugin-contract/src/lib/plugin/contracts/plugin-points.ts`、`components/chat/composer.tsx`、`components/chat/composer/composer-box.tsx`、`components/chat/composer/attach-menu.tsx`、`components/chat/composer/bottom-toolbar.tsx`、`components/chat/chat-view.tsx` 与 `components/context-workbench/context-workbench.tsx`：

### 4.1 既有外部点位盘点与修补（零新契约、不触发 authoring-kit 变更）

| 区域                | 既有已实现点位（过 `audit:slots`）                                                                                                                                                          | 当前实现核查结果                                                                                                                                                                                      | 本次补全 / 保留方案                                                                                                                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **输入框上方/下方** | `chat.input.above`（`composer.tsx:1210`）<br>`chat.input.below`（`composer.tsx:1428`）<br>`chat.footer`（`chat-view.tsx:1369`）                                                             | **缺口 P1**：`chat.input.above` 与 `chat.input.below` 未传 `context` bag；且 `chat.input.above` 仅用 `px-1` 未对齐 `--composer-notice-inset`。                                                        | 传入 **`useMemo` 稳定引用**的只读 `context={{ sessionId, status, isCompact, hasPendingRecovery }}`（绝不传每键变化的 `textValue`，守住 `composer.render-isolation.test.tsx`），并将 `chat.input.above` 对齐 `--composer-notice-inset`。 |
| **输入框底栏**      | `chat.input.actions`（row, limit=3）<br>`chat.input.menu`（row, limit=3）<br>`chat.input.effort`（row, limit=1 替换位）                                                                     | **缺口 P2**：`chat.input.actions` 与 `chat.input.menu` 未传 `context`。                                                                                                                               | 同样传入 `useMemo` 稳定的 `{ sessionId, status, isCompact }`，维持既有折叠梯队不变。                                                                                                                                                    |
| **工具调用行**      | `chat.tool-call.actions`（`message-renderer.tsx:2220`，context: `{ toolName: tp.type, toolState: tp.state, toolInput: tp.input, messageId, sessionId }`）                                   | **缺口 P3**：只挂在消息流中，未挂在右侧 Trace 里的 `<ToolCallView>`。_(注意：历史 `agentTraces` 原始 span 没有 `ToolUIPart`/`messageId`/结构化 `toolInput`，不能直接硬挂 `chat.tool-call.actions`)_。 | **仅对右侧 Trace 中带完整 `ToolUIPart` + `messageId` 的实时 `<ToolCallView>` 复用挂载 `chat.tool-call.actions`**（`audit:slots` 只检查绑定文件存在 ≥1 挂载，不要求改 `plugin-points.ts:551`）；历史原始 span 不传残缺 context。         |
| **右侧工作台**      | `sidebar.right.top` / `sidebar.right.bottom`（panel）<br>`panel.header` / `panel.footer`（row，context: `{ resource, activePanelId }`）<br>`contextPanelRegistry`（插件可注册完整右侧面板） | **缺口 P4**：`RunContextPanel` 的子页签状态在组件内部，`ContextWorkbench` 读不到 `activeSubTab`。                                                                                                     | 两种选择：轻量扩展 `contextWorkbenchStore` 记录 `activeSubTabByPanel[panelId]` 透传给 `panel.header`/`panel.footer`（同步更新 `context-workbench.tsx`），或暂不透传 `activeSubTab`（等真实插件需要时再加）。                            |

### 4.2 输入框「内部」自定义与插件点位补全（解决内部完全封闭的问题）

审查 `components/chat/composer/composer-box.tsx` 后发现：**所有既有插件点位都在 `ComposerBox` 外部**；输入框内部目前完全硬编码（左侧仅 `attach-menu` + 硬编码 `recorder` 判定 + `bridges`，文本框右上角仅硬编码 `["end-1", "end-7", "end-13"]` 三个内置图标，融合上层仅内置 `RunStatusBar`/`WorkSubmissionNotice`/`SessionDecisionDock`）。

为让输入框内部真正支持插件扩展且**不破坏键入渲染隔离、移动端宽度与 `CHROME_BUDGET`**，设计 3 个克制、边界清晰的内部点位（归入 **Slice 5**，与 `packages/plugin-contract` 契约更新 + authoring-kit pin 同步一并交付）：

| 内部区域                                                                 | 新增 canonical 点位                           | Form Factor & 约束                                                                                                                                                                               | 为什么必须放在输入框内部 & 防炸保护                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 融合上层带（`ComposerFusedWrapper` 内）**                           | `chat.input.deck`                             | `block`（融合壳内单行/紧凑条，`empty:hidden`，位于 `SessionDecisionDock` 之下、`ComposerBox` 之上）                                                                                              | 插件要展示与当前输入强绑定的上下文/守卫条（如 DLP 实时检测、Figma 选中画框、关联工单）时，如果只能放外面的 `chat.input.above` 会再次制造「割裂浮条」。放进融合壳可无缝共享圆角、边框与 `data-tonality`。context 仅传 `useMemo` 的 `{ sessionId, status, isCompact, hasDraft }`（**布尔 `hasDraft`，不传逐字 `textValue`**，0 键入重渲染）。 |
| **2. 文本框尾部草稿操作（`ComposerBox` 内）**                            | `chat.input.draft.actions`                    | `icon`（`size-6`，**仅在 `hasDraft === true` 时渲染**，行内上限 `limit=2`、超出进 `⋯` 避免挤占文本框 `padEndClass`）                                                                             | 与内置 `enhance`（润色）、`saveAsTemplate`（存模板）并排，承接草稿级插件能力（翻译草稿、Prompt 规范检查、SQL 格式化、脱敏改写）；通过命令式 `ctx.composer.getDraft() / setDraft()` 读写草稿，**零逐字 prop 刷新**。                                                                                                                         |
| **3. `+` 附件菜单内（`ComposerAttachMenu` / `ComposerPlusMenu`）**       | `chat.input.attach`                           | `row`（菜单条目，桌面与手机 `+` 菜单双端复用，**常驻 chrome 成本 = 0**）                                                                                                                         | 承接外部上下文挂载类插件（附带 Notion 文档、Figma 节点、Linear Issue、录屏/抓包），同时把左侧 `+` 与 `🎤` 旁的狭小空间保留给高优先级原生控件（**不在 `+` 旁开无界常驻图标槽**，防止 390px 手机挤爆）。                                                                                                                                      |
| **4. 输入框内可扩展活动位（借鉴 DSH `conversation.input.activity`）**    | `chat.input.activity`                         | `single`（单占位可扩展条；带 `onActiveChange(active)` 回调，激活时临时展开占满输入工具行并折叠周围辅助控件，卸载时自动释放）                                                                     | 承接语音实时波形、屏幕录制倒计时、交互式取景等「正在占用输入动作」的原生与插件活动，避免这些态在输入框内硬塞一堆挤占宽度的固定按钮。                                                                                                                                                                                                        |
| **5. 上方 `AbovePrompt` 堆叠治理（借鉴 Claude Code `AbovePromptList`）** | 治理现有 `chat.input.above` + 芯片带 + 建议区 | 统一容器规则：① 任意阻断接管（审批 / 中断确认 / 对话框）激活时自动隐藏非关键上方条；② 当 `chat.input.above` 插件行 ≥ 2 行时显示单行折叠开关（`▸ plugin panel hidden`），避免插件失控撑高聊天区。 | 与 `chat.input.above` 完全向后兼容，不引入新 canonical slot。                                                                                                                                                                                                                                                                               |

> **关于 `packages/plugin-contract` 与 authoring-kit pin 的精确核查**：
>
> - `scripts/build/plugin-artifact-contract.mjs:193–249`（`readHostAuthoringAbi`）会对 `packages/plugin-contract/src` 下所有非测试 `.ts/.tsx/.json` 计算 `sdkSourceSha256`。
> - `packages/agent-config-types/src/settings-sync.ts:128, 147` 将 `composerAssistance` 与 `runStatusBar` 均标记为 `desktop-only`（不走跨设备云同步），因此将新 UI 偏好放 `AppSettings` 还是 `useUIStore` 的真实区别在于：**本地设置导出/备份 + 统一设置入口** vs **免触发 `authoring-kit.json` pin 重建**。
> - 如果决定同期交付 **Slice 5（3 个输入框内部插件点位）**，反正已需更新 `packages/plugin-contract` 并重建一次 `authoring-kit.json`，此时将 `suggestions.presentation` / `runStatusBar.inspectBehavior` / `showWhenIdle` / `showTtft` **一并放进 `AppSettings` 一次性合入**最为干净（只做一次 authoring-kit pin 同步）。

---

## 5. 分阶段实施计划（5 个独立可验证 Slice）

> 通用硬约束：每 Slice 遵循 `AGENTS.md`——双语 i18n 改 `i18n/messages/{en,zh-CN}/**` 后跑 `pnpm i18n:build && pnpm i18n:build:check && pnpm lint:i18n`；所有新建/修改源码配同目录 `*.test.ts(x)` 并过 `pnpm audit:colocated-tests`；不触碰共享工作树中其他会话的文件；面向用户的完整变更附 `.changeset/*.md`。

### Slice 1：后续输入提示词升级（`list` / `ghost` / `cards` + 手机 M1 + `Alt+]`/`[` + 中断延迟预测）

**目标**：替换杂乱的多行换行胶囊，支持 3 种呈现模式与既有 `draft`/`send` 视觉区分，彻底消除与 `useInputHistory` 的快捷键冲突，并在 `recoveryRequired` 期间避免浪费预测 LLM 调用。

- **改动文件**：
  - `components/chat/follow-up-suggestions.tsx`（及 `.test.tsx`、`.stories.tsx`）：
    - 桌面支持 `presentation`: `list`（默认，无表头极轻纵向行，对齐 `--composer-notice-inset`，`×` 在首行右侧）、`cards`（紧凑 3 列短卡）、`ghost`（顶部单行 `1 2 3` 轻切换条，内容绘入空输入框）；`directSend === true` 时用 `↑ 发送` 视觉区分；完整保留 `unavailable` / `error` 提示条；增加 `deferred` 态（按需触发按钮，不预先发请求）。
    - 手机（`compactLayout || touchInput`）：`list` / `cards` 统一落为 `M1` 单行 `1+2` 折叠行（默认 1 行 `min-h-11` + `+2 ▾` 展开 + `×`，隐藏所有 `<kbd>`）。
  - `components/chat/composer/composer-box.tsx`（及 `.test.tsx`）：
    - 支持 `ghost` 模式空输入框内联预览：与 `showHintCarousel` 互斥、在 `isComposing || preview?.on || disabled` 时隐藏，复用 `TEXTAREA_TYPOGRAPHY` / `OVERLAY_FONT_SIZE` / `OVERLAY_MONO_CLASS` / `padEndClass` / `compactLayout`（桌面单行 `h-9`，紧凑最多 2 行防撑高）。
  - `components/chat/composer/composer-keydown.ts`（及 `.test.ts`）：
    - 保持纯 `ArrowUp` / `ArrowDown` 归 `useInputHistory`；在 `!completionTrigger` 且无活跃 `ghost` 补全候选时，用 `e.altKey && !e.ctrlKey && !e.metaKey && (e.code === "BracketRight" || e.code === "BracketLeft")` 切换 `selectedSuggestionIndex`（兼容 macOS `Option+]` 与 IME）；`Tab` / `ArrowRight` 采纳当前选中项；`Esc` 隐藏。
  - `components/chat/composer/hooks/use-composer-suggestions.ts`（及 `.test.ts`）+ `hooks/chat/use-follow-up-suggestions.ts`（及 `.test.ts`）：
    - 借鉴 Claude Code `next-steps`：在 `recoveryRequired`、存在活跃审批/接管、存在运行中的后台子 Agent、或末条助手回复极短（纯确认词）时跳过/延迟自动请求（不烧辅助模型 token）；用户点按需加载后立即启用。
    - 将输入框上方非阻断条（`chat.input.above`、芯片带、状态带、`FollowUpSuggestions`）收束进统一 `AbovePrompt` 治理区：阻断接管激活时整组自动隐藏；多插件行堆叠时提供一键折叠微条。
  - `components/settings/chat/composer-assistance-card.tsx`（及 `.test.tsx`、`.stories.tsx`）：
    - 新增「提示词呈现形态（列表 / 内联幽灵 / 短卡）」选择器，与既有 `acceptance`（填入编辑 / 直接发送）并列。
  - `i18n/messages/{en,zh-CN}/chat.json`、`settings.json`（+ `pnpm i18n:build`）。
- **验证**：
  - `pnpm test -- components/chat/follow-up-suggestions.test.tsx components/chat/composer/composer-box.test.tsx components/chat/composer/composer-keydown.test.ts components/chat/composer/hooks/use-composer-suggestions.test.ts components/settings/chat/composer-assistance-card.test.tsx components/chat/composer.test.tsx components/chat/composer.render-isolation.test.tsx`

---

### Slice 2：融合输入壳重构 + `WorkSubmissionNotice` 单行停靠 + `▷` 唯一续跑入口闭环

**目标**：根治顶部粉色弹窗割裂与双续跑按钮冲突，封堵点 `▷` 绕过 `mayRepeat` 确认及漏关挂起 `ExecutionRun` 的漏洞。

- **改动文件**：
  - `components/chat/composer/hooks/use-unified-composer-resume.ts`（新建 + `.test.ts`）：
    - 合并 `useWorkSubmissionStatus(sessionId)` 与 `useComposerResume`：优先级 `work-recovery`（`recoveryRequired && sourceKind === "chat" && onResumeInterrupted`）> `chat-continuation`（`canContinueChat`）。
    - 暴露 `{ mode, mayRepeat, confirming, requestResume, confirmResume, cancelConfirm }`；保证空框提交走 `runComposerSubmit`（遵守 `sendOnEnter`），`mayRepeat` 首次触发只切 `confirming = true` 并把焦点移至「取消」，绝不响应连续双按 `Enter`。
  - `components/chat/work-submission-notice.tsx`（及 `.test.tsx`）：
    - 重构为紧凑单行融合条（桌面 `38px` / 手机 `44px`），不提供假 `[×]` 关闭按钮：
      - `recoveryRequired + mayRepeat`：琥珀色 `warning` 图标与浅底，中性正文；提供 `核对 ↗`（`inspectBehavior === "dock"` 且有 dock 时打开右侧 Trace，否则就地展开）。原地确认态带 `role="alert" aria-live="assertive"`，手机端自然换行不截断。
      - `recoveryRequired + !mayRepeat`（15 个完整性/日志错误码）：克制 `destructive` 浅底 + 准确原因文案 + 详情入口。
      - `blocked` / `queued`：单行静默 `info` 条；`BootReplayPausedNotice` 完整保留（保持其导出兼容）。
  - `components/chat/composer.tsx` + `components/chat/composer/composer-box.tsx`（及对应测试）：
    - `ComposerFusedWrapper` 改为**单一稳定外层结构**（消除 `ComposerBox` 重挂载风险），按 `composerCardRadiusPx(skin, compactLayout)` 适配全部 6 套 skin；有融合上层时由外层统一承载 `data-tonality="translucent"`，避免 `ComposerBox` 双层毛玻璃；核对 `[data-ctxbar-scope]` 空态 `WelcomeNoticeStripSlot` 贴边对齐。
    - 拆分 `fusedTop`（圆角与上分隔线）与 `suppressGhostCard`（仅 `decisionDeck` 打开时抑制 `ComposerGhostCard`）。
    - 为 `chat.input.above` / `chat.input.below` 传入 `useMemo` 稳定的只读 `context`，并将 `chat.input.above` 对齐 `--composer-notice-inset`。
  - `components/chat/chat-view.tsx`（及 `chat-view.test.tsx`（含迁移 L665 位置断言）、`chat-view.focus.test.tsx`）：
    - 将 `<WorkSubmissionNotice>` 从顶部 `chat-surface-stage` 移入 `Composer` 融合上层（`activeSession.kind === "subagent"` 无 composer 时保留降级挂载）。
    - 将 `handleResumeInterrupted` 传入 `Composer` 供 `useUnifiedComposerResume` 统一调用。
  - `i18n/messages/{en,zh-CN}/chat.json`（+ `pnpm i18n:build`）。
- **验证**：
  - `pnpm test -- components/chat/work-submission-notice.test.tsx components/chat/composer/hooks/use-unified-composer-resume.test.ts components/chat/composer/composer-box.test.tsx components/chat/composer.render-isolation.test.tsx components/chat/chat-view.test.tsx components/chat/chat-view.focus.test.tsx`

---

### Slice 3：`RunPanel` 全宽融合 + 默认隐藏空闲 `Last run` + `inspectBehavior` + 条件显示 `TTFT`

**目标**：消灭运行态的内缩“文件夹帽”台阶与空闲态多余 `Last run` 灰条，同时完整保留排队/任务/子 Agent/IM 审计能力，并补齐本机流式 `TTFT` 测量与 `dock`/`inline` 点击表现切换。

- **改动文件**：
  - `lib/chat/run-status.ts`（及 `.test.ts`）+ `stores/chat/chat-store.ts`（及 `.test.ts`）：
    - `RunTiming` 增加可选 `firstTokenAt?: number | null` 与 `reattached?: boolean`；在统一流式写入边界对本机发起轮次首块有效内容打标一次，重连流标 `reattached: true` 不计 `TTFT`。新增 `formatTtftMs(ms)`。
  - `lib/chat/run-bar-defaults.ts` + `lib/chat/run-bar-metrics.ts`（及 `.test.ts`）+ `components/settings/conversation/run-status-bar-card.tsx`（及 `.test.tsx`）：
    - 同步补齐 `Required<RunStatusBarSettings>` 全部新字段的默认值、解析器与设置页开关：`showWhenIdle`（默认 `false`）、`showTtft`（默认 `true`）、`inspectBehavior`（`"auto" | "dock" | "inline"`，默认 `"auto"`：宽屏有 dock 走右侧栏，手机走抽屉，窄屏/无 dock 自动落内联）。
  - `components/chat/run-panel.tsx`（及 `run-panel.test.tsx`（同步更新 L247–309 默认不展示空闲 replay 并补 `showWhenIdle: true` 用例）、`run-panel.drag.test.tsx`、`run-status-bar.test.tsx`）+ 删除不再需要的 `components/chat/composer/composer-run-status-strip.tsx`（及 `.test.tsx`）：
    - 改为全宽融合上层条，与审批/中断共用同一 `ComposerFusedWrapper` 外框；`runtimeStrip` / `HistoryWaitStrip` 同宽对齐。
    - 运行中点击工具名 `<tool>`：`inspectBehavior === "dock"` 且有 dock 时回调 `onInspectTool` 打开右侧 `run-context → Trace`；`inspectBehavior === "inline"` 或无 dock 时在融合上层就地展开轻量轨迹。
    - 完整保留 `run-panel-stuck-queue`、空闲 `TaskProgressChip`、`subagentChip`、IM `ConversationActivityNotice`、以及全功能 Steer 队列（拖拽排序 / 行内改写 / 定位 / `steerInterruptConfirmed`）。
  - `i18n/messages/{en,zh-CN}/chat.json`、`settings.json`（+ `pnpm i18n:build`）。
- **验证**：
  - `pnpm test -- lib/chat/run-status.test.ts lib/chat/run-bar-metrics.test.ts stores/chat/chat-store.test.ts components/chat/run-panel.test.tsx components/chat/run-panel.drag.test.tsx components/chat/run-status-bar.test.tsx components/settings/conversation/run-status-bar-card.test.tsx`

---

### Slice 4：右侧 `RunContextPanel` 接入 `Trace` 页签 + `DockRevealIntent` 定位 + 底栏用量直达与外置点位 `context` 补全

**目标**：在不重复建设面板的前提下，把运行中工具点击、中断 `核对 ↗`、以及底栏用量 popover 全部接到现有右侧栏与手机 `ContextWorkbenchMobileDrawer`。

- **改动文件**：
  - `scripts/gates/module-ownership.json`：
    - `logging.api` 增加 `components/logging/agent-trace-tree.tsx`；
    - `chat.api` 增加 `lib/chat/run-record.ts`、`components/chat/message-parts/tool-call-view.tsx`、`components/chat/message-parts/subagent-tree.tsx`。
  - `stores/artifact/artifact-dock-layout-store.ts`（及 `.test.ts`）+ `lib/artifacts/reveal.ts`（及 `.test.ts`）+ `components/artifacts/artifact-workspace-dock.tsx`：
    - 借鉴 DSH `ConversationFocus`：在 dock store 中维护 `acceptedFocusKinds`（`ArtifactWorkspaceDock` 挂载时注册 `["run-trace", "tool-call", "session-usage"]`，卸载时注销），暴露 `canInspectFocus(kind)` 与 `inspectConversationFocus(sessionId, focus)`；`DockRevealIntent` 增加可选 `{ subTab?: string; focusSpanId?: string }` 消费后清空——**无需修改 5 个 `ChatPane` 宿主手动透传 `hasSessionDock`**！
  - `components/context-workbench/panels/run-context-panel.tsx`（及 `.test.tsx`）：
    - `<Tabs>` 受控化（消费 `revealIntent.subTab`），新增 **`Trace`** 页签：实时态展示 `deriveRunRecord`（`<ToolCallView>` + `<SubagentTree>` + 复用 `chat.tool-call.actions` 仅限带真实 `ToolUIPart` 的实时项）+ `TTFT`/耗时/工具数，同时挂载复用 `<AgentTraceTree>`（`queryBySession(sessionId)` 最新 `traceId`，高亮 `focusSpanId`）+ `/logs ↗` 链接。
  - `components/chat/composer/bottom-toolbar.tsx` + `components/chat/session-cost-badge.tsx` + `components/chat/context-usage-indicator.tsx`（及 `.test.tsx`）：
    - 直接订阅 `canInspectFocus("session-usage")`，在 `$0.00` 与 `0.9%` 的既有 popover 底部增加「查看完整用量 ↗」调用 `inspectConversationFocus(sessionId, { kind: "session-usage" })`（守住 `CHROME_BUDGET.composerToolbar = 9`，且零中间层 prop 污染）。
    - 为 `chat.input.actions` 与 `chat.input.menu` 传入 `useMemo` 稳定的 `{ sessionId, status, isCompact }` context。
  - `i18n/messages/{en,zh-CN}/context-workbench.json`、`chat.json`（+ `pnpm i18n:build`）。
- **验证**：
  - `pnpm test -- components/context-workbench/panels/run-context-panel.test.tsx components/artifacts/chat-dock-panels.test.tsx components/artifacts/artifact-dock.test.tsx components/chat/composer/bottom-toolbar.test.tsx components/chat/session-cost-badge.test.tsx components/chat/context-usage-indicator.test.tsx`

---

### Slice 5（契约扩展）：输入框内部插件扩展点（`chat.input.deck` / `chat.input.draft.actions` / `chat.input.attach` / `chat.input.activity`）

**目标**：对标 DSH 的语义席位模型打破 `ComposerBox` 内部硬编码限制，让插件无割裂地扩展输入框融合上层、草稿尾部操作、`+` 菜单与可扩展活动位，且 0 键入重渲染。

- **改动文件**：
  - `packages/plugin-contract/src/lib/plugin/contracts/plugin-points.ts`（及 `plugin-points.test.ts`）：
    - 注册 `chat.input.deck`（`block`）、`chat.input.draft.actions`（`icon`）、`chat.input.attach`（`row`）、`chat.input.activity`（`row`, `single` 可扩展活动位）4 个 canonical 点位、formFactor 与 binding。
  - `components/chat/composer.tsx` + `components/chat/composer/composer-box.tsx` + `components/chat/composer/attach-menu.tsx` + `components/mobile/chat/composer-plus-menu.tsx`（及对应测试）：
    - `ComposerFusedWrapper` 内挂载 `<PluginExtensionSlot point="chat.input.deck" context={memoDeckCtx} className="empty:hidden" />`（仅传布尔 `hasDraft`，不传 `textValue`）；
    - `ComposerBox` 尾部角标组挂载 `<PluginExtensionSlotWithOverflow point="chat.input.draft.actions" limit={2} context={memoDraftCtx} />`（仅 `hasDraft === true` 时显示，计入 `padEndClass` 上限保护）；
    - `ComposerBox` 工具区预留 `chat.input.activity` 单占位可扩展席位（激活时展开覆盖辅助按钮、卸载自动恢复）；
    - `ComposerAttachMenu` 与 `ComposerPlusMenu` 内挂载 `chat.input.attach` 菜单分组。
  - `docs/content/docs/{en,zh}/plugin-dev/extension-points-v2.mdx` 同步文档 + 跑 `pnpm audit:slots` + 按 `AGENTS.md` 同步重建并更新 `authoring-kit` pin。
- **验证**：
  - `pnpm audit:slots && pnpm test -- packages/plugin-contract/src/lib/plugin/contracts/plugin-points.test.ts components/plugins/plugin-extension-slot.test.tsx components/chat/composer/composer-box.test.tsx components/chat/composer.render-isolation.test.tsx`

---

## 6. 全量收口验收门禁

四个 Slice 全部完成后统一跑以下门禁与人工验证，并补写一份 `.changeset/*.md`（`cognia-next`，`minor`）：

```bash
pnpm i18n:build:check
pnpm lint:i18n
pnpm audit:modules
pnpm audit:colocated-tests
pnpm lint:static-export
pnpm typecheck
pnpm test:changed
```

人工/浏览器抽查清单：

1. 桌面端与手机端（390px）正常态 / 运行中 / 工具中断 / 校验异常 / 离线等待 5 种状态与深浅色切换；
2. 4 种 composer skin（`classic` / `sharp` / `dense` / `airy`）圆角与融合边线对齐；
3. 桌面端空框 `↑` 召回历史输入、`⌥]` 切 F1、`Tab` 填入、`Esc` 关闭；中断态点 `▷` 或空框 `Enter` 聚焦「取消」且二次 `Enter` 不误触发；
4. 运行中打字入队（Steer 队列改/插队/删）与点工具名打开右侧 `run-context → Trace` / 手机抽屉；
5. Workflow 编辑器侧栏与 Agent Builder 中点击工具/核对正常降级，无死点；
6. 确认删除 `.cache/prototypes/` 临时原型（或留作参考，`.cache/` 已 gitignore）。

---

## 7. 待确认的 3 个实现口径（拍板后即按 Slice 1→5 执行）

1. **交互模式与内部插件点位范围**：
   - 交互偏好：`suggestions.presentation`（`list` / `ghost` / `cards`）、`runStatusBar.inspectBehavior`（`auto` 默认 / `dock` / `inline`）、`runStatusBar.showWhenIdle`（默认 `false`）+ 复用现有 `suggestions.acceptance`（`draft` / `send`），中断恢复保持单一融合路径 + 静默续跑；
   - 输入框内部插件点位（Slice 5）：是否一并纳入本期（`chat.input.deck`、`chat.input.draft.actions`、`chat.input.attach`、`chat.input.activity`）？
2. **契约落点与 authoring-kit 同步**：若同期做 Slice 5 或把新偏好写进 `packages/plugin-contract` 的 `AppSettings`，须在合入后重建/更新 `authoring-kit.json` pin；如果本期希望零 `packages/plugin-contract` 变动，则先做 Slice 1–4（新 UI 偏好暂存 `useUIStore`，暂缓 Slice 5）？
3. **底栏 `$0.00` / `0.9%`**：确认保留两个现有 popover（守住 `CHROME_BUDGET.composerToolbar = 9` 与一键压缩上下文），在 popover 内提供「查看完整用量 ↗」跳右侧 `session-usage`？
